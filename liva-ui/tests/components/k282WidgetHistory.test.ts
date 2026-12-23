/**
 * K282 PR 3b (N58-LICH-SU — Widget nạp lại lịch sử & phân trang):
 * - Mở lại WidgetApp sau đóng–mở nạp lại tin nhắn từ SQLite (`memory:list_conversations` + `memory:get_conversation`)
 *   thay vì mất trắng khi RAM bị xoá.
 * - Thay giới hạn cứng `messages.slice(-15)` bằng kích thước trang có cấu hình (`widgetPageSize`, mặc định 30)
 *   và nút tải tin cũ hơn theo con trỏ `beforeSeq`.
 * - Tôn trọng cờ `history.enabled`: tắt thì tuyệt đối không gọi IPC đọc/tạo lịch sử.
 * - Giữ nguyên tắc fail-closed cho tin nhắn `locked: true` (không lộ ciphertext `v2:...`, không bơm vào LLM).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import {
  WIDGET_HISTORY_DEFAULT_PAGE_SIZE,
  WIDGET_HISTORY_MAX_PAGE_SIZE,
  WIDGET_HISTORY_MIN_PAGE_SIZE,
  mapStoredMessagesToWidgetMessages,
  mergeInitialHistoryMessages,
  prependOlderHistoryMessages,
  resolveWidgetHistoryPageSize,
  useWidgetHistory,
  type WidgetChatMessage,
} from '../../src/composables/useWidgetHistory';
import {
  buildChatCompletionPayload,
  normalizeChatHistory,
  type ChatCompletionMessage,
} from '../../src/composables/useWidgetTransport';
import type { ConversationMessage } from '../../src/composables/useConversationHistory';

type StreamHandler = (event: { payload: unknown }) => void;

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, StreamHandler>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  Channel: class {
    onmessage: ((message: unknown) => void) | null = null;
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: tauri.listen,
}));

vi.mock('url', async (importOriginal) => {
  const original = await importOriginal<typeof import('url')>();
  return { ...original, fileURLToPath: () => 'C:\\dummy' };
});

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => ({
    userProfile: ref({ name: 'User', language: 'vi-VN' }),
    isConnected: ref(true),
    systemStatus: ref({}),
    configData: ref({}),
    sendMsg: vi.fn(),
    init: vi.fn(),
    saveUserProfile: vi.fn(),
    registerCallback: vi.fn(),
    unregisterCallback: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, currentLang: ref('vi-VN') }),
}));

vi.mock('../../src/composables/useVoicePipeline', () => ({
  useVoicePipeline: () => ({
    startPipeline: vi.fn().mockResolvedValue(undefined),
    stopPipeline: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    setPassive: vi.fn(),
    setProcessing: vi.fn(),
    keepAlive: vi.fn(),
    setLanguage: vi.fn(),
    setTtsVoice: vi.fn(),
    setWakeWordThreshold: vi.fn(),
    toggleVoice: vi.fn(),
    onWakeWordDetected: vi.fn(),
    muteWakeWord: vi.fn(),
    unmuteWakeWord: vi.fn(),
    muteWakeWordFor: vi.fn(),
    activateWebSpeechFallback: vi.fn(),
    deactivateWebSpeechFallback: vi.fn(),
    setVoiceRoute: vi.fn().mockResolvedValue(undefined),
    state: ref('OFF'),
    isReady: ref(true),
    pipelineState: ref('IDLE'),
    isSpeaking: ref(false),
    transcript: ref(''),
    aiResponse: ref(''),
    audioLevel: ref(0),
    volumeLevel: ref(0),
    wakeWordThreshold: ref(0.5),
    wakeProbeFeedback: ref({ outcome: 'idle', score: null, transcript: '' }),
    diagnosticsPanelRef: ref(null),
    isSupported: ref(true),
    pipelineError: ref(''),
    pipelineErrorKind: ref('none'),
    voiceRoute: ref<'desktop' | 'cup'>('desktop'),
    cupRouteDeviceId: ref<string | null>(null),
  }),
}));

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => ({
    stop: vi.fn(),
    flush: vi.fn(),
    close: vi.fn(),
    unblock: vi.fn(),
    isBlocked: vi.fn(() => false),
    isPlaying: vi.fn(() => false),
    hasActiveSources: vi.fn(() => false),
    setMasterVolume: vi.fn(),
    setUserVolume: vi.fn(),
    enqueueSpeakerPayload: vi.fn(),
    enqueueEncodedAudio: vi.fn().mockResolvedValue(undefined),
    getContext: vi.fn(() => ({ currentTime: 0 })),
    getAnalyser: vi.fn(() => null),
  }),
}));

vi.mock('../../src/composables/use3DModel', () => ({
  use3DModel: () => ({
    vrm: ref(null),
    currentModelFormat: ref(null),
    loadModel: vi.fn(),
    initRenderer: vi.fn(),
    startRenderLoop: vi.fn(),
    stopRenderLoop: vi.fn(),
    dispose: vi.fn(),
    updateLookAt: vi.fn(),
    updateExpressions: vi.fn(),
    setThinking: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({
    isActive: ref(false),
    startTracking: vi.fn(),
    stopTracking: vi.fn(),
    expressions: ref({}),
    lookAt: ref({ x: 0, y: 0, z: 0 }),
  }),
}));

const AvatarEngineStub = defineComponent({
  name: 'VRMEngine',
  setup(_, { expose }) {
    expose({
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      moveTo: vi.fn(),
      inspectScreenPoint: vi.fn(),
      clearInspection: vi.fn(),
      jump: vi.fn(),
      stopMoving: vi.fn(),
      setWander: vi.fn(),
      setThinking: vi.fn(),
      onBargeIn: vi.fn(),
      triggerMotion: vi.fn(),
      getScreenBounds: vi.fn(() => null),
      setVisemeTimeline: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'avatar-engine' });
  },
});

import WidgetApp from '../../src/WidgetApp.vue';
import { TauriAdapter } from '../../src/platform/TauriAdapter';

class TestTauriAdapter extends TauriAdapter {
  async invokeBackend(command: string, args?: Record<string, unknown>) {
    return tauri.invoke(command, args);
  }
}

interface StoredConversation {
  conversationId: string;
  channel: string;
  title: string;
  titleLocked: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  pinned: boolean;
  messages: ConversationMessage[];
}

interface StreamCallPayload {
  messages: ChatCompletionMessage[];
  stream: boolean;
  conversationId?: string;
}

interface StreamCall {
  reqId: string;
  payload: StreamCallPayload;
  resolve: (value: unknown) => void;
}

function makeMessages(convId: string, count: number): ConversationMessage[] {
  const list: ConversationMessage[] = [];
  for (let seq = 1; seq <= count; seq += 1) {
    const isUser = seq % 2 === 1;
    list.push({
      messageId: `${convId}-m-${seq}`,
      conversationId: convId,
      seq,
      role: isUser ? 'user' : 'assistant',
      content: `${isUser ? 'User' : 'Lyra'} turn #${seq}`,
      locked: false,
      createdAtMs: 1734200000000 + seq * 1000,
    });
  }
  return list;
}

describe('K282 PR 3b — hàm thuần và composable useWidgetHistory', () => {
  it('resolveWidgetHistoryPageSize chuẩn hoá camelCase/snake_case và kẹp trong [5, 200]', () => {
    expect(resolveWidgetHistoryPageSize(undefined)).toBe(WIDGET_HISTORY_DEFAULT_PAGE_SIZE);
    expect(resolveWidgetHistoryPageSize({ widgetPageSize: 'bad' })).toBe(WIDGET_HISTORY_DEFAULT_PAGE_SIZE);
    expect(resolveWidgetHistoryPageSize({ widgetPageSize: 1 })).toBe(WIDGET_HISTORY_MIN_PAGE_SIZE);
    expect(resolveWidgetHistoryPageSize({ widget_page_size: 999 })).toBe(WIDGET_HISTORY_MAX_PAGE_SIZE);
    expect(resolveWidgetHistoryPageSize({ widgetPageSize: 24.9 })).toBe(24);
  });

  it('ẩn thẻ điều khiển nhân vật trong câu trả lời cũ, giữ nguyên chữ người dùng gõ', () => {
    const row = (seq: number, role: 'user' | 'assistant', content: string): ConversationMessage => ({
      messageId: `t${seq}`,
      conversationId: 'c1',
      seq,
      role,
      content,
      locked: false,
      createdAtMs: seq,
    });
    const mapped = mapStoredMessagesToWidgetMessages(
      [
        row(1, 'user', '[neutral] là gì?'),
        row(2, 'assistant', '[neutral] Bằng 2. [happy] Đúng rồi [1].'),
        row(3, 'assistant', '[nod]'),
      ],
      '[LOCKED]',
    );
    expect(mapped.map((m) => m.text.replace(/\s+/g, ' '))).toEqual(['[neutral] là gì?', 'Bằng 2. Đúng rồi [1].']);
  });

  it('mapStoredMessagesToWidgetMessages lọc role lạ/rỗng, tạo id dự phòng và ẩn ciphertext locked fail-closed', () => {
    expect(mapStoredMessagesToWidgetMessages(undefined, '[LOCKED]')).toEqual([]);
    const mapped = mapStoredMessagesToWidgetMessages(
      [
        {
          messageId: 'm1',
          conversationId: 'c1',
          seq: 1,
          role: 'system',
          content: 'skip me',
          locked: false,
          createdAtMs: 1,
        },
        {
          messageId: 'm2',
          conversationId: 'c1',
          seq: 2,
          role: 'user',
          content: '   ',
          locked: false,
          createdAtMs: 2,
        },
        {
          messageId: '',
          conversationId: 'c1',
          seq: 3,
          role: 'user',
          content: 'Xin chào',
          locked: false,
          createdAtMs: 3,
        },
        {
          messageId: 'm4',
          conversationId: 'c1',
          seq: 4,
          role: 'assistant',
          content: 'v2:SECRET_CIPHERTEXT',
          locked: true,
          createdAtMs: 4,
        },
      ],
      '[LOCKED]',
    );
    expect(mapped).toEqual([
      { id: 'hist-3', role: 'user', text: 'Xin chào', seq: 3, persisted: true, locked: false },
      { id: 'm4', role: 'assistant', text: '[LOCKED]', seq: 4, persisted: true, locked: true },
    ]);
  });

  it('mergeInitialHistoryMessages và prependOlderHistoryMessages loại trùng và giữ tin mới gõ', () => {
    const welcome: WidgetChatMessage = { id: 'init-welcome', role: 'assistant', text: 'Chào' };
    const live: WidgetChatMessage = { id: 'live-1', role: 'user', text: 'Tin mới gõ' };
    const db1: WidgetChatMessage = { id: 'm1', role: 'user', text: 'Cũ 1', seq: 1 };
    const db2: WidgetChatMessage = { id: 'm2', role: 'assistant', text: 'Cũ 2', seq: 2 };

    expect(mergeInitialHistoryMessages([welcome], [])).toEqual([welcome]);
    expect(mergeInitialHistoryMessages([welcome, live], [db1, db2])).toEqual([db1, db2, live]);

    const prep = prependOlderHistoryMessages([welcome, db2], [db1, db2]);
    expect(prep.addedCount).toBe(1);
    expect(prep.merged).toEqual([db1, db2]);
  });

  it('normalizeChatHistory bỏ qua tin locked và buildChatCompletionPayload chỉ gắn conversationId khi khác default', () => {
    expect(
      normalizeChatHistory([
        { id: 'm1', role: 'user', text: 'Hợp lệ' },
        { id: 'm2', role: 'assistant', text: '[LOCKED]', locked: true },
      ]),
    ).toEqual([{ role: 'user', content: 'Hợp lệ' }]);

    expect(buildChatCompletionPayload('Hi', [], null)).toEqual({
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });
    expect(buildChatCompletionPayload('Hi', [], 'default')).toEqual({
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });
    expect(buildChatCompletionPayload('Hi', [], ' conv-99 ')).toEqual({
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
      conversationId: 'conv-99',
    });
  });

  it('useWidgetHistory xử lý đủ nhánh phân trang RAM, bỏ qua sự kiện trễ, lỗi IPC và reconnect', () => {
    const messages = shallowRef<WidgetChatMessage[]>([
      { id: 'init-welcome', role: 'assistant', text: 'Welcome' },
    ]);
    const sendMsg = vi.fn();
    const onBefore = vi.fn(() => 200);
    const onAfter = vi.fn();
    const history = useWidgetHistory({
      messages,
      sendMsg,
      t: (k) => k,
      onBeforePrependOlder: onBefore,
      onAfterPrependOlder: onAfter,
    });

    // Không liên quan -> trả false
    expect(history.handleGatewayEvent('other:event', {})).toBe(false);
    // Sự kiện trễ khi idle -> bỏ qua an toàn
    expect(history.handleGatewayEvent('memory:list_conversations_response', {})).toBe(true);
    expect(history.handleGatewayEvent('memory:get_conversation_response', {})).toBe(true);
    expect(history.handleGatewayEvent('memory:create_conversation_response', { conversationId: 'c-new' })).toBe(true);
    expect(history.activeConversationId.value).toBe('c-new');

    // Khi history.enabled = false: tắt sạch và bỏ qua create/list/get
    history.applyHistoryConfig({ history: { enabled: false, widgetPageSize: 5 } });
    expect(history.historyEnabled.value).toBe(false);
    history.requestInitialLoad();
    history.loadOlderMessages();
    history.startNewConversation(true);
    expect(history.handleGatewayEvent('memory:create_conversation_response', { conversationId: 'ignored' })).toBe(true);
    expect(history.activeConversationId.value).toBeNull();
    expect(sendMsg).not.toHaveBeenCalled();

    // Bật lại với pageSize=5, thêm 8 tin vào RAM -> visibleMessages kẹp 5, loadOlderMessages mở rộng RAM
    history.applyHistoryConfig({ history: { enabled: true, widgetPageSize: 5 } });
    expect(sendMsg).toHaveBeenCalledWith('memory:list_conversations', { limit: 1, channel: 'widget' });
    // Danh sách rỗng -> kết thúc sạch
    history.handleGatewayEvent('memory:list_conversations_response', { conversations: [] });
    expect(history.isLoadingHistory.value).toBe(false);

    // Cập nhật config tăng pageSize sau khi đã nạp lần đầu
    history.applyHistoryConfig({ history: { enabled: true, widgetPageSize: 6 } });
    expect(history.visibleLimit.value).toBe(6);

    const ramMsgs: WidgetChatMessage[] = Array.from({ length: 9 }, (_, i) => ({
      id: `ram-${i + 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `RAM ${i + 1}`,
    }));
    messages.value = ramMsgs;
    expect(history.visibleMessages.value).toHaveLength(6);
    expect(history.hasOlderInMemory.value).toBe(true);
    expect(history.canLoadOlderMessages.value).toBe(true);
    history.loadOlderMessages();
    expect(onBefore).toHaveBeenCalled();
    expect(onAfter).toHaveBeenCalledWith(200);
    expect(history.visibleMessages.value).toHaveLength(9);

    // Xử lý lỗi IPC & reconnect
    history.handleGatewayEvent('memory:get_conversation_error', { error: 'db locked' });
    history.resetForReconnect();
    expect(history.isLoadingHistory.value).toBe(false);
    expect(history.isLoadingOlderHistory.value).toBe(false);
  });
});

describe('K282 PR 3b — WidgetApp.vue đóng–mở nạp lại lịch sử từ DB, phân trang và tôn trọng history.enabled', () => {
  let wrapper: VueWrapper | null = null;
  let streamCalls: StreamCall[] = [];
  let mockConfig: Record<string, unknown> = {};
  let dbConversations: StoredConversation[] = [];
  let createdConvCounter = 0;

  const ipcCalls = (subCommand: string) =>
    tauri.invoke.mock.calls
      .filter(([cmd, args]) => cmd === 'native_ipc_call' && (args as { command?: string })?.command === subCommand)
      .map(([, args]) => (args as { payload?: Record<string, unknown> }).payload ?? {});

  const emitChunk = (reqId: string, textChunk: string, done = false) => {
    const handler = tauri.listeners.get(`ipc-stream:${reqId}`);
    if (!handler) throw new Error(`missing listener for ipc-stream:${reqId}`);
    handler({
      payload: {
        id: reqId,
        status: 'ok',
        data: { token: textChunk, textChunk, done, isThought: false },
      },
    });
  };

  async function mountWidget(): Promise<{ w: VueWrapper; vm: { isCollapsed: boolean } }> {
    wrapper = mount(WidgetApp, {
      global: {
        provide: { platform: new TestTauriAdapter() },
        stubs: {
          Live2DEngine: true,
          VRMEngine: AvatarEngineStub,
          VisionSensor: true,
          ResourceMeter: true,
        },
      },
    });
    await vi.waitFor(() => expect(ipcCalls('get_config').length).toBeGreaterThan(0));
    await flushPromises();
    await nextTick();
    const vm = wrapper.vm as unknown as { isCollapsed: boolean };
    vm.isCollapsed = false;
    await nextTick();
    return { w: wrapper, vm };
  }

  async function sendTurnAndPersist(w: VueWrapper, userText: string, replyText: string) {
    const expectedCount = streamCalls.length + 1;
    const input = w.get('input[type="text"]');
    await input.setValue(userText);
    await input.trigger('keyup.enter');
    await vi.waitFor(() => expect(streamCalls).toHaveLength(expectedCount));

    const call = streamCalls[expectedCount - 1];
    emitChunk(call.reqId, replyText, false);
    emitChunk(call.reqId, '', true);
    call.resolve({ text: replyText, done: true });

    // Giả lập lõi PR 3a (#231) ghi cặp tin nhắn vào SQLite nếu history.enabled !== false
    const histCfg = mockConfig.history as { enabled?: boolean } | undefined;
    if (histCfg?.enabled !== false) {
      const convId = call.payload.conversationId ?? 'default';
      let conv = dbConversations.find((c) => c.conversationId === convId);
      if (!conv) {
        conv = {
          conversationId: convId,
          channel: 'widget',
          title: userText.slice(0, 40),
          titleLocked: false,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
          pinned: false,
          messages: [],
        };
        dbConversations.unshift(conv);
      }
      const nextSeq = conv.messages.length + 1;
      conv.messages.push(
        {
          messageId: `${convId}-u-${nextSeq}`,
          conversationId: convId,
          seq: nextSeq,
          role: 'user',
          content: userText,
          locked: false,
          createdAtMs: Date.now(),
        },
        {
          messageId: `${convId}-a-${nextSeq + 1}`,
          conversationId: convId,
          seq: nextSeq + 1,
          role: 'assistant',
          content: replyText,
          locked: false,
          createdAtMs: Date.now() + 1,
        },
      );
      conv.updatedAtMs = Date.now() + 2;
    }

    await flushPromises();
    await nextTick();
    return call;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    streamCalls = [];
    mockConfig = { history: { enabled: true } };
    dbConversations = [];
    createdConvCounter = 0;
    tauri.listeners.clear();

    tauri.invoke.mockImplementation((cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'voice_subscribe') return Promise.resolve(null);
      if (cmd === 'native_ipc_call') {
        const sub = args.command as string;
        const payload = (args.payload ?? {}) as Record<string, unknown>;
        if (sub === 'get_config') return Promise.resolve(structuredClone(mockConfig));
        if (sub === 'get_avatar_models') return Promise.resolve({ models3d: [], models2d: [] });
        if (sub === 'get_user_profile') return Promise.resolve({ name: 'User', language: 'vi-VN' });
        if (sub === 'message:pending') return Promise.resolve({ drafts: [] });
        if (sub === 'memory:list_conversations') {
          const channel = typeof payload.channel === 'string' ? payload.channel : undefined;
          const limit = typeof payload.limit === 'number' ? payload.limit : 30;
          const filtered = dbConversations
            .filter((c) => !channel || c.channel === channel)
            .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
            .slice(0, limit)
            .map((c) => ({
              conversationId: c.conversationId,
              channel: c.channel,
              title: c.title,
              titleLocked: c.titleLocked,
              messageCount: c.messages.length,
              createdAtMs: c.createdAtMs,
              updatedAtMs: c.updatedAtMs,
              pinned: c.pinned,
            }));
          return Promise.resolve({
            conversations: filtered,
            hasMore: false,
            nextCursorMs: null,
            encryptionStatus: 'custom_key',
          });
        }
        if (sub === 'memory:get_conversation') {
          const convId = String(payload.conversationId ?? '');
          const limit = typeof payload.limit === 'number' ? payload.limit : 50;
          const beforeSeq = typeof payload.beforeSeq === 'number' ? payload.beforeSeq : undefined;
          const conv = dbConversations.find((c) => c.conversationId === convId);
          if (!conv) return Promise.reject(`Conversation '${convId}' not found`);
          const eligible =
            beforeSeq !== undefined
              ? conv.messages.filter((m) => m.seq < beforeSeq)
              : [...conv.messages];
          const slice = eligible.length > limit ? eligible.slice(eligible.length - limit) : eligible;
          const hasMore = eligible.length > slice.length;
          return Promise.resolve({
            conversation: {
              conversationId: conv.conversationId,
              channel: conv.channel,
              title: conv.title,
              titleLocked: conv.titleLocked,
              messageCount: conv.messages.length,
              createdAtMs: conv.createdAtMs,
              updatedAtMs: conv.updatedAtMs,
              pinned: conv.pinned,
            },
            messages: slice,
            hasMore,
            lockedCount: slice.filter((m) => m.locked).length,
          });
        }
        if (sub === 'memory:create_conversation') {
          createdConvCounter += 1;
          const newId = `conv-created-${createdConvCounter}`;
          const now = Date.now() + createdConvCounter * 10;
          dbConversations.unshift({
            conversationId: newId,
            channel: String(payload.channel ?? 'widget'),
            title: '',
            titleLocked: false,
            createdAtMs: now,
            updatedAtMs: now,
            pinned: false,
            messages: [],
          });
          return Promise.resolve({
            conversationId: newId,
            createdAtMs: now,
            channel: String(payload.channel ?? 'widget'),
            title: '',
          });
        }
        return Promise.resolve({});
      }
      if (cmd === 'native_ipc_call_stream') {
        return new Promise((resolve) => {
          streamCalls.push({
            reqId: args.reqId as string,
            payload: structuredClone(args.payload as StreamCallPayload),
            resolve,
          });
        });
      }
      return Promise.resolve(null);
    });

    tauri.listen.mockImplementation(async (name: string, handler: StreamHandler) => {
      tauri.listeners.set(name, handler);
      return vi.fn(() => {
        tauri.listeners.delete(name);
      });
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('đóng rồi mở lại WidgetApp giữ nguyên tin nhắn từ DB và nối tiếp ngữ cảnh cho lượt tiếp theo', async () => {
    // Phiên 1: gửi 1 lượt chat -> lưu vào DB giả lập
    const session1 = await mountWidget();
    await sendTurnAndPersist(
      session1.w,
      'Mã thử nghiệm phiên này là DELTA-42',
      'Mình đã ghi nhớ mã DELTA-42 rồi nhé!',
    );
    expect(session1.w.text()).toContain('DELTA-42');

    // Đóng hẳn widget (xoá sạch trạng thái RAM)
    session1.w.unmount();
    wrapper = null;
    tauri.invoke.mockClear();

    // Phiên 2: mở lại widget -> phải tự nạp từ SQLite
    const session2 = await mountWidget();
    await vi.waitFor(() => expect(ipcCalls('memory:get_conversation')).toHaveLength(1));
    await flushPromises();
    await nextTick();

    expect(ipcCalls('memory:list_conversations')).toEqual([{ limit: 1, channel: 'widget' }]);
    expect(ipcCalls('memory:get_conversation')).toEqual([
      { conversationId: 'default', limit: WIDGET_HISTORY_DEFAULT_PAGE_SIZE },
    ]);
    expect(session2.w.text()).toContain('Mã thử nghiệm phiên này là DELTA-42');
    expect(session2.w.text()).toContain('Mình đã ghi nhớ mã DELTA-42 rồi nhé!');

    // Lượt hỏi nối tiếp ở phiên 2 phải gửi kèm lịch sử vừa nạp từ DB lên chat:completion
    const followUp = await sendTurnAndPersist(
      session2.w,
      'Nhắc lại mã vừa nãy giúp mình',
      'Mã đó là DELTA-42.',
    );
    expect(followUp.payload.messages).toEqual([
      { role: 'user', content: 'Mã thử nghiệm phiên này là DELTA-42' },
      { role: 'assistant', content: 'Mình đã ghi nhớ mã DELTA-42 rồi nhé!' },
      { role: 'user', content: 'Nhắc lại mã vừa nãy giúp mình' },
    ]);
  });

  it('bỏ giới hạn cứng slice(-15): nạp 30 tin trang đầu và bấm Tải tin cũ hơn để xem đủ 35/35 tin theo đúng thứ tự seq', async () => {
    dbConversations.push({
      conversationId: 'conv-long-35',
      channel: 'widget',
      title: 'Hội thoại dài 35 tin',
      titleLocked: false,
      createdAtMs: 1734200000000,
      updatedAtMs: 1734200050000,
      pinned: false,
      messages: makeMessages('conv-long-35', 35),
    });

    const { w } = await mountWidget();
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(30));

    // Trang đầu đã hiển thị trọn 30 tin (> 15 của slice(-15) cũ!)
    const initialBubbles = w.findAll('.chat-bubble-user, .chat-bubble-ai').map((b) => b.text().trim());
    expect(initialBubbles[0]).toBe('Lyra turn #6');
    expect(initialBubbles[29]).toBe('User turn #35');
    expect(initialBubbles).not.toContain('User turn #1');

    // Có nút Tải tin cũ hơn
    const loadOlderBtn = w.get('[data-testid="widget-load-older-btn"]');
    await loadOlderBtn.trigger('click');
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(35));

    // Kiểm tra tham số beforeSeq = 6 gửi xuống lõi
    expect(ipcCalls('memory:get_conversation')).toEqual([
      { conversationId: 'conv-long-35', limit: 30 },
      { conversationId: 'conv-long-35', limit: 30, beforeSeq: 6 },
    ]);

    // Đủ 35 tin đúng thứ tự tăng dần từ #1 tới #35 và nút tải thêm ẩn đi vì hết trang
    const bubbles = w.findAll('.chat-bubble-user, .chat-bubble-ai');
    expect(bubbles[0].text()).toContain('User turn #1');
    expect(bubbles[34].text()).toContain('User turn #35');
    expect(w.find('[data-testid="widget-load-older-btn"]').exists()).toBe(false);
  });

  it('tôn trọng cấu hình kích thước trang history.widgetPageSize', async () => {
    mockConfig = { history: { enabled: true, widgetPageSize: 10 } };
    dbConversations.push({
      conversationId: 'conv-cfg-16',
      channel: 'widget',
      title: 'Cấu hình 10 tin/trang',
      titleLocked: false,
      createdAtMs: 1734200000000,
      updatedAtMs: 1734200050000,
      pinned: false,
      messages: makeMessages('conv-cfg-16', 16),
    });

    const { w } = await mountWidget();
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(10));
    expect(ipcCalls('memory:get_conversation')).toEqual([{ conversationId: 'conv-cfg-16', limit: 10 }]);

    await w.get('[data-testid="widget-load-older-btn"]').trigger('click');
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(16));
    expect(ipcCalls('memory:get_conversation')).toEqual([
      { conversationId: 'conv-cfg-16', limit: 10 },
      { conversationId: 'conv-cfg-16', limit: 10, beforeSeq: 7 },
    ]);
  });

  it('khi history.enabled === false tuyệt đối không nạp lịch sử từ DB và không tạo hội thoại mới', async () => {
    mockConfig = { history: { enabled: false } };
    dbConversations.push({
      conversationId: 'conv-private',
      channel: 'widget',
      title: 'Không được nạp',
      titleLocked: false,
      createdAtMs: 1734200000000,
      updatedAtMs: 1734200050000,
      pinned: false,
      messages: makeMessages('conv-private', 6),
    });

    const { w } = await mountWidget();
    await flushPromises();
    await nextTick();

    expect(ipcCalls('memory:list_conversations')).toHaveLength(0);
    expect(ipcCalls('memory:get_conversation')).toHaveLength(0);
    expect(w.text()).not.toContain('User turn #1');
    expect(w.find('[data-testid="widget-load-older-btn"]').exists()).toBe(false);

    await w.get('button[aria-label="wg_new_chat"]').trigger('click');
    await flushPromises();
    expect(ipcCalls('memory:create_conversation')).toHaveLength(0);
  });

  it('ẩn fail-closed tin nhắn locked (không lộ ciphertext v2:) và không gửi tin locked vào chat:completion', async () => {
    dbConversations.push({
      conversationId: 'conv-locked',
      channel: 'widget',
      title: 'Có tin khoá',
      titleLocked: false,
      createdAtMs: 1734200000000,
      updatedAtMs: 1734200050000,
      pinned: false,
      messages: [
        {
          messageId: 'm-ok-1',
          conversationId: 'conv-locked',
          seq: 1,
          role: 'user',
          content: 'Tin giải mã được',
          locked: false,
          createdAtMs: 1734200001000,
        },
        {
          messageId: 'm-locked-2',
          conversationId: 'conv-locked',
          seq: 2,
          role: 'assistant',
          content: 'v2:SECRET_CIPHERTEXT_MUST_NOT_LEAK',
          locked: true,
          createdAtMs: 1734200002000,
        },
      ],
    });

    const { w } = await mountWidget();
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(2));
    expect(w.text()).toContain('Tin giải mã được');
    expect(w.text()).toContain('hist_message_locked');
    expect(w.text()).not.toContain('v2:SECRET_CIPHERTEXT_MUST_NOT_LEAK');

    const call = await sendTurnAndPersist(w, 'Câu tiếp theo', 'Trả lời tiếp theo');
    expect(call.payload.conversationId).toBe('conv-locked');
    expect(call.payload.messages).toEqual([
      { role: 'user', content: 'Tin giải mã được' },
      { role: 'user', content: 'Câu tiếp theo' },
    ]);
  });

  it('bấm Cuộc trò chuyện mới tạo conversationId mới trong DB và đính kèm vào chat:completion tiếp theo', async () => {
    dbConversations.push({
      conversationId: 'conv-old',
      channel: 'widget',
      title: 'Cũ',
      titleLocked: false,
      createdAtMs: 1734200000000,
      updatedAtMs: 1734200050000,
      pinned: false,
      messages: makeMessages('conv-old', 4),
    });

    const { w } = await mountWidget();
    await vi.waitFor(() => expect(w.findAll('.chat-bubble-user, .chat-bubble-ai')).toHaveLength(4));

    await w.get('button[aria-label="wg_new_chat"]').trigger('click');
    await vi.waitFor(() => expect(ipcCalls('memory:create_conversation')).toHaveLength(1));
    await flushPromises();
    await nextTick();

    expect(w.text()).not.toContain('User turn #1');
    const call = await sendTurnAndPersist(w, 'Bắt đầu hội thoại mới', 'Chào hội thoại mới!');
    expect(call.payload).toEqual({
      messages: [{ role: 'user', content: 'Bắt đầu hội thoại mới' }],
      stream: true,
      conversationId: 'conv-created-1',
    });
  });
});
