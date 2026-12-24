import { ref, type Ref, shallowRef, onUnmounted } from 'vue';
import { logger } from '../utils/logger';
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  OP_SPEAKER_OUT,
  OP_FLUSH,
  OP_VISME,
  VOICE_FRAME_HEADER_SIZE,
  parseSpeakerPayload,
} from '../utils/speakerFrame';
import type { IPlatformAdapter } from '../platform/IPlatformAdapter';
import type { GatewayMessage, GatewayPayload, MessageDraft } from '../types/gateway';

// Re-export MessageDraft for downstream compatibility
export type { MessageDraft } from '../types/gateway';

export type VoiceIpcEvent =
  | {
      type: 'Speaker' | 'speaker';
      data: {
        turn_epoch?: number;
        seq_id?: number;
        sample_rate?: number;
        samples: number[];
      };
    }
  | {
      type: 'Viseme' | 'viseme';
      data: {
        turn_epoch?: number;
        base_seq_id?: number;
        visemes: unknown[];
      };
    }
  | {
      type: 'Flush' | 'flush';
      data: {
        seq_id?: number;
      };
    }
  | {
      type: 'TextEvent' | 'text_event';
      data: {
        event: string;
        payload: unknown;
      };
    };

export interface UseWidgetTransportOptions {
  /** Platform adapter instance */
  platform: IPlatformAdapter | undefined;
  engineStatus: Ref<string>;
  allowWsReconnect?: boolean;
  onConnected: (transport: unknown) => void;
  onDisconnected: () => void;
  onJsonMessage: (data: GatewayMessage) => void;
  onSpeakerBinary: (payload: Uint8Array, turnEpoch: number, seqId?: number) => void;
  onFlushBinary: (turnEpoch: number) => void;
  /** Timeline phoneme->viseme preceding audio playback */
  onVisemeBinary?: (payload: Uint8Array) => void;
  /** K264 PR B: trả về lịch sử hội thoại hiện tại của widget trước lượt sắp gửi. */
  getChatHistory?: () => readonly WidgetChatHistoryEntry[];
  /** K282 PR 3b: trả về `conversationId` đang hoạt động của widget (nếu khác `"default"`). */
  getConversationId?: () => string | null | undefined;
}

/**
 * Một mảnh của `native_ipc_call_stream` cho `chat:completion`, đúng hình
 * `IpcTokenChunkRef` mà lõi tuần tự hoá (`liva-native-core/src/lib.rs`).
 * Mảnh cuối có `done: true` và chữ rỗng; lõi chỉ gửi nó khi lượt thành công.
 */
export interface IpcStreamChunk {
  id?: string;
  status?: string;
  data?: {
    token?: string;
    textChunk?: string;
    done?: boolean;
    isThought?: boolean;
  };
  /** Lõi chạy công cụ trong lượt: `tool_start`, `tool_result` đi cùng kênh, không có `data`. */
  event?: string;
  payload?: unknown;
}

/**
 * Trong Tauri, kết quả của một lệnh widget được đổi thành đúng tên sự kiện mà
 * gateway WebSocket cũ (xoá ở `f041c087`) từng đẩy, để các nhánh sẵn có của
 * `WidgetApp.vue#handleGatewayMessage` nhận được mà không phải viết lại:
 * thành công là `<lệnh>_response` (hai lệnh có tên riêng dưới đây), lỗi là
 * `<lệnh>_error` với `{ command, error }`.
 */
const RESPONSE_EVENT_ALIASES: Readonly<Record<string, string>> = {
  get_config: 'config_data',
  get_user_profile: 'user_profile',
};

export const responseEventFor = (command: string): string =>
  RESPONSE_EVENT_ALIASES[command] ?? `${command}_response`;

export const errorEventFor = (command: string): string => `${command}_error`;

/**
 * Giới hạn số lượt lịch sử phiên trước lượt hiện tại gửi trong `chat:completion`
 * (K264 / R8-3): khớp trần `LIVA_MAX_HISTORY_MESSAGES = 20` tin `user`/`assistant`
 * (`10` lượt hỏi–đáp) của lõi Rust (`liva-native-core/src/agent/state.rs`).
 */
export const WIDGET_MAX_HISTORY_TURNS = 10;
export const WIDGET_MAX_HISTORY_MESSAGES = WIDGET_MAX_HISTORY_TURNS * 2;

export interface WidgetChatHistoryEntry {
  id?: string;
  role: string;
  text?: string;
  content?: string;
  action?: string;
  locked?: boolean;
}

export interface ChatCompletionMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Chuẩn hoá lịch sử phiên widget thành mảng tin nhắn kiểu OpenAI (`user`/`assistant`)
 * tối đa `maxMessages` tin gần nhất (mặc định 20 = 10 lượt):
 * - Bỏ mọi tin `system` (lõi tự ghép system prompt, không lặp);
 * - Bỏ lời chào giao diện `init-welcome`, tin rỗng và bóng báo lỗi chưa nạp model;
 * - Giữ nguyên thứ tự gốc `user`/`assistant`, cắt về tối đa `maxMessages` tin gần nhất
 *   và bảo đảm luôn mở đầu bằng vai `user`.
 */
export const normalizeChatHistory = (
  history: readonly WidgetChatHistoryEntry[] | undefined,
  maxMessages: number = WIDGET_MAX_HISTORY_MESSAGES,
): ChatCompletionMessage[] => {
  if (!Array.isArray(history) || history.length === 0 || maxMessages <= 0) {
    return [];
  }
  const cleaned: ChatCompletionMessage[] = [];
  for (const entry of history) {
    if (!entry || entry.id === 'init-welcome') continue;
    if (entry.action === 'open_setup') continue;
    if (entry.locked) continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    const raw = typeof entry.content === 'string' ? entry.content : entry.text;
    const content = typeof raw === 'string' ? raw.trim() : '';
    if (!content) continue;
    if (entry.role === 'assistant' && content === NO_MODEL_LOADED_FRIENDLY_VI) continue;
    cleaned.push({ role: entry.role, content });
  }

  let sliced = cleaned.length > maxMessages ? cleaned.slice(cleaned.length - maxMessages) : cleaned;
  while (sliced.length > 0 && sliced[0].role !== 'user') {
    sliced = sliced.slice(1);
  }
  return sliced;
};

/**
 * Payload thật của `chat:completion` (K264 PR B / R8-3): mảng `messages` kiểu OpenAI gồm
 * tối đa `WIDGET_MAX_HISTORY_TURNS` (10) lượt lịch sử gần nhất đúng thứ tự `user`/`assistant`
 * (không lặp tin `system`) nối tiếp bằng tin nhắn `user` hiện tại; không gửi cứng tham số sinh
 * để lõi đọc từ `LivaConfig` (K264 PR A).
 */
export const buildChatCompletionPayload = (
  text: string,
  history: readonly WidgetChatHistoryEntry[] = [],
  conversationId?: string | null,
): { messages: ChatCompletionMessage[]; stream: true; conversationId?: string } => {
  const payload: { messages: ChatCompletionMessage[]; stream: true; conversationId?: string } = {
    messages: [...normalizeChatHistory(history), { role: 'user', content: text }],
    stream: true,
  };
  const trimmedConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (trimmedConvId && trimmedConvId !== 'default') {
    payload.conversationId = trimmedConvId;
  }
  return payload;
};

/**
 * Cùng mốc với `useGateway.ts#TAURI_STREAM_SAFETY_TIMEOUT_MS`: nếu `invoke`
 * không bao giờ trả về thì sau 5 phút huỷ nghe để không rò listener.
 */
export const WIDGET_STREAM_SAFETY_TIMEOUT_MS = 300_000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** K35 (BL-19): khớp đúng chuỗi lõi `ERR_NO_MODEL` (`llm/engine.rs:26`) mà không đổi chuỗi lõi. */
export const isNoModelLoadedError = (raw: string): boolean => /\bNo model loaded\b/i.test(raw);

export const NO_MODEL_LOADED_FRIENDLY_VI =
  'Lyra chưa có mô hình AI nào sẵn sàng (đang nạp hoặc chưa tải model). Bạn hãy chờ giây lát hoặc mở màn tải model.';

function createVoiceChannel(): Channel<VoiceIpcEvent> {
  if (typeof window !== 'undefined' && !(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke: () => Promise.resolve(),
    };
  }
  return new Channel<VoiceIpcEvent>();
}

const noopVoiceIpcHandler = (): void => {};

function detachVoiceChannel(channel: Channel<VoiceIpcEvent> | null): void {
  if (!channel) return;
  channel.onmessage = noopVoiceIpcHandler;
  try {
    (channel as unknown as { cleanupCallback?: () => void }).cleanupCallback?.();
  } catch {
    // Ignore cleanup errors when Tauri internals are mocked or already torn down
  }
}

export function useWidgetTransport(options: UseWidgetTransportOptions) {
  const ws = shallowRef<unknown | null>(null);
  const pendingDraft = ref<MessageDraft | null>(null);
  const draftBusy = ref(false);

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let activeVoiceChannel: Channel<VoiceIpcEvent> | null = null;
  let wsReconnectAttempt = 0;
  let isConnecting = false;
  let isClosed = false;

  /** Huỷ nghe của các luồng chat đang mở, gọi khi đóng transport. */
  const activeStreamStops = new Set<() => void>();

  const generateMsgId = () => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return `msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  };

  const callBackend = (command: string, args: Record<string, unknown>): Promise<unknown> =>
    options.platform?.invokeBackend
      ? options.platform.invokeBackend(command, args)
      : invoke(command, args);

  /** Đẩy một sự kiện kiểu gateway cũ vào `onJsonMessage`, trừ khi transport đã đóng. */
  const emitEvent = (event: string, payload: unknown = {}) => {
    if (isClosed) return;
    options.onJsonMessage({ event, payload } as GatewayMessage);
  };

  /**
   * Một lượt chat gõ chữ trong Tauri: `chat:completion` qua
   * `native_ipc_call_stream`, mỗi mảnh nghe ở `ipc-stream:<reqId>`.
   *
   * Thứ tự sự kiện giống gateway cũ để dùng lại các nhánh của widget:
   * `ai_thinking_start` → (mảnh chữ đầu tiên) `ai_stream_start` →
   * `ai_stream_chunk`… → `ai_spoken_response { text }` → `ai_thinking_end`.
   *
   * Giá trị trả về của `invoke` là nguồn sự thật cho câu trả lời cuối: vỏ chuyển
   * mảnh lên cửa sổ bằng một task riêng (`liva-desktop/src-tauri/src/lib.rs#native_ipc_call_stream`),
   * nên mảnh có thể tới sau khi `invoke` đã trả về. Mảnh tới muộn bị bỏ, vì
   * `ai_spoken_response` đã ghi đè bong bóng bằng chữ đầy đủ. Lỗi thì lõi không
   * gửi mảnh `done`, nên lỗi được hiện thành câu trả lời `⚠️ <lỗi>`.
   */
  const streamChatTurn = async (
    text: string,
    explicitHistory?: readonly WidgetChatHistoryEntry[],
  ) => {
    const historySnapshot = explicitHistory ?? options.getChatHistory?.() ?? [];
    const reqId = `widget_${generateMsgId()}`;
    let settled = false;
    let started = false;
    let streamedText = '';
    let unlisten: UnlistenFn | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;

    const stopListening = () => {
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
      activeStreamStops.delete(stopListening);
    };
    activeStreamStops.add(stopListening);

    emitEvent('ai_thinking_start');

    try {
      const off = await listen<IpcStreamChunk>(`ipc-stream:${reqId}`, (tauriEvent) => {
        if (settled) return;
        const toolEvent = tauriEvent.payload?.event;
        if (toolEvent === 'tool_start' || toolEvent === 'tool_result') {
          emitEvent(toolEvent, tauriEvent.payload.payload);
          return;
        }
        const chunk = tauriEvent.payload?.data;
        const piece = chunk?.textChunk ?? chunk?.token ?? '';
        if (!piece) return; // mảnh `done` mang chữ rỗng
        const isThought = chunk?.isThought === true;
        if (!started) {
          started = true;
          emitEvent('ai_stream_start');
        }
        if (!isThought) streamedText += piece;
        emitEvent('ai_stream_chunk', { textChunk: piece, isThought });
      });
      unlisten = off;
    } catch (err) {
      // Không nghe được thì vẫn gọi lệnh: câu trả lời cuối vẫn tới qua `invoke`.
      logger.warn('[WidgetTransport]', 'Failed to listen for chat stream:', err);
    }

    // Transport đóng trong lúc chờ `listen` (widget unmount): bỏ lượt này.
    if (isClosed) {
      stopListening();
      return;
    }

    if (unlisten) {
      safetyTimer = setTimeout(() => {
        safetyTimer = null;
        logger.warn(
          '[WidgetTransport]',
          `Chat stream ${reqId} still open after ${WIDGET_STREAM_SAFETY_TIMEOUT_MS}ms; unlistening`
        );
        stopListening();
      }, WIDGET_STREAM_SAFETY_TIMEOUT_MS);
    }

    try {
      const res = await callBackend('native_ipc_call_stream', {
        command: 'chat:completion',
        payload: buildChatCompletionPayload(
          text,
          historySnapshot,
          options.getConversationId?.(),
        ),
        reqId,
      });
      settled = true;
      stopListening();
      const finalText = (res as { text?: unknown } | null)?.text;
      emitEvent('ai_spoken_response', {
        text: typeof finalText === 'string' ? finalText : streamedText,
      });
    } catch (err) {
      settled = true;
      stopListening();
      logger.warn('[WidgetTransport]', 'chat:completion failed:', err);
      const rawErr = errorText(err);
      if (isNoModelLoadedError(rawErr)) {
        emitEvent('ai_spoken_response', {
          text: NO_MODEL_LOADED_FRIENDLY_VI,
          action: 'open_setup',
        });
      } else {
        emitEvent('ai_spoken_response', { text: rawErr });
      }
    }
    emitEvent('ai_thinking_end');
  };

  const sendMsg = (event: string, payload: Record<string, unknown> = {}) => {
    const isTauri = options.platform?.platformName === 'tauri';

    if (isTauri) {
      if (event === 'interrupt') {
        const invokeArgs = { epoch_id: (payload.epoch_id as number) ?? 0 };
        if (options.platform?.invokeBackend) {
          options.platform
            .invokeBackend('voice_interrupt', invokeArgs)
            .catch((err) => {
              logger.warn('[WidgetTransport]', 'Failed to invoke voice_interrupt:', err);
            });
        } else {
          invoke('voice_interrupt', invokeArgs).catch((err) => {
            logger.warn('[WidgetTransport]', 'Failed to invoke voice_interrupt:', err);
          });
        }
        return;
      }

      if (event === 'user_voice_command') {
        const explicitHistory = Array.isArray(payload.history)
          ? (payload.history as WidgetChatHistoryEntry[])
          : undefined;
        void streamChatTurn(String(payload.text ?? ''), explicitHistory);
        return;
      }

      // Hai đối số của `then`: lỗi trong nhánh xử lý kết quả không được biến
      // thành một sự kiện `<lệnh>_error` giả.
      callBackend('native_ipc_call', { command: event, payload }).then(
        (res) => emitEvent(responseEventFor(event), res),
        (err) => {
          logger.warn('[WidgetTransport]', `Failed to send IPC message ${event}:`, err);
          emitEvent(errorEventFor(event), { command: event, error: errorText(err) });
        }
      );
      return;
    }

    if (ws.value && typeof (ws.value as { send?: (d: string) => void }).send === 'function') {
      (ws.value as { send: (d: string) => void }).send(JSON.stringify({ event, payload }));
    }
  };

  const interrupt = (epochId = 0) => {
    sendMsg('interrupt', { epoch_id: epochId });
  };

  /** K31 (BL-10): yêu cầu lõi dừng sinh token LLM cho lượt chat gõ chữ đang chạy. */
  const cancelLlm = () => {
    sendMsg('llm:cancel', {});
  };

  /** K31 (BL-11): dừng khẩn một chiều hệ thống điều khiển máy tính (CUA). */
  const emergencyStopCua = () => {
    sendMsg('cua:emergency_stop', {});
  };

  const refreshPendingDraft = () => sendMsg('message:pending');

  const confirmDraft = () => {
    if (!pendingDraft.value || draftBusy.value) return;
    draftBusy.value = true;
    sendMsg('message:confirm', { draftId: pendingDraft.value.draft_id });
  };

  const cancelDraft = () => {
    if (!pendingDraft.value || draftBusy.value) return;
    draftBusy.value = true;
    sendMsg('message:cancel', { draftId: pendingDraft.value.draft_id });
  };

  const handleVoiceIpcEvent = (event: VoiceIpcEvent) => {
    if (isClosed) return;
    const eventType = (event.type || '').toLowerCase();
    if (eventType === 'speaker') {
      const data = event.data as {
        turn_epoch?: number;
        seq_id?: number;
        sample_rate?: number;
        samples?: number[];
      };
      const samples = data.samples || [];
      const sampleCount = samples.length;
      const turnEpoch = data.turn_epoch ?? 0;
      const seqId =
        typeof data.seq_id === 'number' &&
        Number.isInteger(data.seq_id) &&
        data.seq_id >= 0 &&
        data.seq_id <= 0xffffffff
          ? data.seq_id
          : undefined;
      const sampleRate = data.sample_rate ?? 24000;

      const buffer = new ArrayBuffer(8 + sampleCount * 4);
      const view = new DataView(buffer);
      view.setUint32(0, turnEpoch, true);
      view.setUint32(4, sampleRate, true);
      const f32View = new Float32Array(buffer, 8, sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        f32View[i] = samples[i];
      }
      options.onSpeakerBinary(new Uint8Array(buffer), turnEpoch, seqId);
    } else if (eventType === 'viseme') {
      const data = event.data as { turn_epoch?: number; base_seq_id?: number; visemes?: unknown[] };
      if (options.onVisemeBinary) {
        const jsonStr = JSON.stringify({
          turnEpoch: data.turn_epoch ?? 0,
          baseSeqId: data.base_seq_id ?? 0,
          cues: data.visemes ?? [],
        });
        options.onVisemeBinary(new TextEncoder().encode(jsonStr));
      }
    } else if (eventType === 'flush') {
      const data = event.data as { seq_id?: number };
      options.onFlushBinary(data.seq_id ?? 0);
    } else if (eventType === 'textevent' || eventType === 'text_event') {
      const data = event.data as { event: string; payload: unknown };
      options.onJsonMessage({
        event: data.event,
        payload: data.payload as unknown as GatewayPayload,
      } as GatewayMessage);
    }
  };

  const connectWebSocket = async () => {
    if (isConnecting || ws.value || isClosed) return;
    isConnecting = true;
    options.engineStatus.value = 'connecting';

    const isTauri = options.platform?.platformName === 'tauri';

    if (isTauri) {
      try {
        const channel = createVoiceChannel();
        activeVoiceChannel = channel;
        channel.onmessage = (event: VoiceIpcEvent) => {
          handleVoiceIpcEvent(event);
        };

        if (options.platform?.invokeBackend) {
          await options.platform.invokeBackend('voice_subscribe', { channel });
        } else {
          await invoke('voice_subscribe', { channel });
        }

        if (isClosed) {
          detachVoiceChannel(channel);
          if (activeVoiceChannel === channel) {
            activeVoiceChannel = null;
          }
          isConnecting = false;
          return;
        }

        // Transport wrapper with WebSocket-compatible interface for existing UI checks
        const transportWrapper = {
          channel,
          readyState: 1, // OPEN
          OPEN: 1,
          send: (data: string) => {
            try {
              const parsed = JSON.parse(data);
              sendMsg(parsed.event || parsed.command, parsed.payload || {});
            } catch (e) {
              logger.warn('[WidgetTransport]', 'Failed to parse send payload:', e);
            }
          },
          close: () => {
            closeTransport();
          },
        };

        ws.value = transportWrapper;
        options.engineStatus.value = 'ready';
        logger.info('[WidgetTransport]', 'Subscribed to VoiceCoordinator IPC channel successfully');
        options.onConnected(transportWrapper);
        isConnecting = false;
        return;
      } catch (err) {
        if (activeVoiceChannel) {
          detachVoiceChannel(activeVoiceChannel);
          activeVoiceChannel = null;
        }
        logger.warn('[WidgetTransport]', 'Failed to subscribe to voice channel via IPC:', err);
        // Fail-closed (N4 / QD-N4): trong Tauri không bao giờ rơi xuống WebSocket kể cả khi voice_subscribe lỗi.
        options.engineStatus.value = 'error';
        isConnecting = false;
        return;
      }
    }

    // Chỉ dành cho môi trường unit test Vitest (MockWebSocket, MODE === 'test');
    // bị loại khỏi bản build Vite và tuyệt đối không bao giờ chạy trong Tauri (N4 / QD-N4).
    if (!isTauri && import.meta.env?.MODE === 'test' && typeof WebSocket !== 'undefined') {
      try {
        const wsUrl = `ws://127.0.0.1:0/ws`;
        const socket = new WebSocket(wsUrl);
        ws.value = socket;
        socket.binaryType = 'arraybuffer';
        options.engineStatus.value = 'websocket-connecting';

        socket.onopen = () => {
          if (ws.value !== socket) return;
          wsReconnectAttempt = 0;
          logger.info('[WidgetTransport]', 'Connected via WebSocket mock fallback');
          options.engineStatus.value = 'websocket-open';
          options.onConnected(socket);
        };

        socket.onmessage = async (event: MessageEvent) => {
          try {
            let data: GatewayMessage | null = null;
            if (event.data instanceof ArrayBuffer) {
              const arrayBuffer = event.data;
              if (arrayBuffer.byteLength > 0) {
                const view = new DataView(arrayBuffer);
                const type = view.getUint8(0);
                if (type === OP_SPEAKER_OUT) {
                  if (arrayBuffer.byteLength >= VOICE_FRAME_HEADER_SIZE) {
                    const payloadSize = view.getUint32(5, true);
                    if (
                      payloadSize === arrayBuffer.byteLength - VOICE_FRAME_HEADER_SIZE &&
                      payloadSize > 0
                    ) {
                      const seqId = view.getUint32(1, true);
                      const payload = new Uint8Array(arrayBuffer, VOICE_FRAME_HEADER_SIZE, payloadSize);
                      const chunk = parseSpeakerPayload(payload);
                      if (!chunk) return;
                      options.onSpeakerBinary(payload, chunk.turnEpoch, seqId);
                      return;
                    }
                  }
                } else if (type === OP_FLUSH) {
                  if (arrayBuffer.byteLength >= VOICE_FRAME_HEADER_SIZE) {
                    options.onFlushBinary(view.getUint32(1, true));
                  } else {
                    options.onFlushBinary(0);
                  }
                  return;
                } else if (type === OP_VISME && options.onVisemeBinary) {
                  if (arrayBuffer.byteLength >= VOICE_FRAME_HEADER_SIZE) {
                    const payloadSize = view.getUint32(5, true);
                    if (
                      payloadSize > 0 &&
                      arrayBuffer.byteLength >= VOICE_FRAME_HEADER_SIZE + payloadSize
                    ) {
                      options.onVisemeBinary(
                        new Uint8Array(arrayBuffer, VOICE_FRAME_HEADER_SIZE, payloadSize)
                      );
                    }
                  }
                  return;
                }
              }
            } else if (typeof event.data === 'string') {
              if (event.data.trim() === '[INTERRUPT]') {
                options.onJsonMessage({ event: 'interrupt' } as unknown as GatewayMessage);
                return;
              }
              try {
                data = JSON.parse(event.data) as GatewayMessage;
              } catch (e) {
                logger.error('[WidgetTransport]', 'Lỗi phân giải JSON:', e);
                return;
              }
            }
            if (data) {
              options.onJsonMessage(data);
            }
          } catch (parseErr) {
            logger.warn('[WidgetTransport]', 'WebSocket message parse error:', parseErr);
          }
        };

        socket.onerror = () => {
          logger.warn('[WidgetTransport]', 'Socket error');
        };

        socket.onclose = () => {
          if (ws.value !== socket) return;
          ws.value = null;
          options.engineStatus.value = 'websocket-disconnected';
          options.onDisconnected();

          if (options.allowWsReconnect && !isClosed) {
            const delay = Math.min(500 * 2 ** wsReconnectAttempt, 5000);
            wsReconnectAttempt += 1;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              void connectWebSocket();
            }, delay);
          }
        };

        isConnecting = false;
        return;
      } catch (e) {
        logger.warn('[WidgetTransport]', 'Failed to create fallback WebSocket:', e);
      }
    }

    options.engineStatus.value = 'error';
    isConnecting = false;
  };

  const closeTransport = () => {
    isClosed = true;
    for (const stop of [...activeStreamStops]) stop();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeVoiceChannel) {
      detachVoiceChannel(activeVoiceChannel);
      activeVoiceChannel = null;
    }
    if (ws.value) {
      const socket = ws.value as { close?: () => void; channel?: Channel<VoiceIpcEvent> };
      ws.value = null;
      if (socket.channel) {
        detachVoiceChannel(socket.channel);
      }
      if (typeof socket.close === 'function') {
        socket.close();
      }
      options.engineStatus.value = 'closed';
      options.onDisconnected();
    }
  };

  onUnmounted(() => {
    closeTransport();
  });

  return {
    ws,
    pendingDraft,
    draftBusy,
    generateMsgId,
    sendMsg,
    interrupt,
    cancelLlm,
    emergencyStopCua,
    refreshPendingDraft,
    confirmDraft,
    cancelDraft,
    connectWebSocket,
    closeTransport,
  };
}
