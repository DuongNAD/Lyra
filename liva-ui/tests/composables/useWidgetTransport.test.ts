import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  channels: [] as Array<{ onmessage: ((msg: unknown) => void) | null }>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  Channel: class {
    onmessage: ((message: unknown) => void) | null = null;
    constructor() {
      tauri.channels.push(this);
    }
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: tauri.listen,
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import { useWidgetTransport } from '../../src/composables/useWidgetTransport';
import { OP_SPEAKER_OUT, VOICE_FRAME_HEADER_SIZE, parseSpeakerPayload } from '../../src/utils/speakerFrame';
import type { IPlatformAdapter } from '../../src/platform/IPlatformAdapter';

describe('useWidgetTransport.ts — Speaker seq_id (QD-N23C-SEQID)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauri.channels.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('chuyển tool_start và tool_result của lượt gõ chữ cho widget, không tính là chữ trả lời', async () => {
    const received: Array<{ event: string; payload: unknown }> = [];
    let push: (payload: unknown) => void = () => {};
    tauri.listen.mockImplementation(async (_name: string, handler: (e: { payload: unknown }) => void) => {
      push = (payload) => handler({ payload });
      return vi.fn();
    });
    const platform = {
      platformName: 'tauri',
      invokeBackend: vi.fn(async (cmd: string) => {
        if (cmd !== 'native_ipc_call_stream') return null;
        push({ event: 'tool_start', payload: { tool: 'get_weather', label: 'Đang xem thời tiết…' } });
        push({ event: 'tool_result', payload: { tool: 'get_weather', ok: true, data: {} } });
        push({ data: { textChunk: '25,7 độ' } });
        return { text: '25,7 độ' };
      }),
    } as unknown as IPlatformAdapter;
    const transport = useWidgetTransport({
      platform,
      engineStatus: ref('booting'),
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      onJsonMessage: (message) => received.push(message as { event: string; payload: unknown }),
      onSpeakerBinary: vi.fn(),
      onFlushBinary: vi.fn(),
    });

    transport.sendMsg('user_voice_command', { text: 'Thời tiết Đà Nẵng' });
    await vi.waitFor(() => expect(received.at(-1)?.event).toBe('ai_thinking_end'));

    expect(received.map((m) => m.event)).toEqual([
      'ai_thinking_start',
      'tool_start',
      'tool_result',
      'ai_stream_start',
      'ai_stream_chunk',
      'ai_spoken_response',
      'ai_thinking_end',
    ]);
    expect(received[1].payload).toEqual({ tool: 'get_weather', label: 'Đang xem thời tiết…' });
  });

  it('Tauri Channel truyền đúng seq_id tuỳ chọn khi có và trả undefined khi lõi cũ không gửi seq_id', async () => {
    let capturedChannel: { onmessage: ((msg: unknown) => void) | null } | null = null;
    const platform = {
      platformName: 'tauri',
      invokeBackend: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'voice_subscribe' && args?.channel) {
          capturedChannel = args.channel as { onmessage: ((msg: unknown) => void) | null };
        }
        return null;
      }),
    } as unknown as IPlatformAdapter;

    const received: Array<{ payload: Uint8Array; turnEpoch: number; seqId: number | undefined }> = [];
    const transport = useWidgetTransport({
      platform,
      engineStatus: ref('booting'),
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      onJsonMessage: vi.fn(),
      onSpeakerBinary: (payload, turnEpoch, seqId) => {
        received.push({ payload, turnEpoch, seqId });
      },
      onFlushBinary: vi.fn(),
    });

    await transport.connectWebSocket();
    expect(capturedChannel).not.toBeNull();

    // Có seq_id từ lõi C19
    capturedChannel!.onmessage?.({
      type: 'Speaker',
      data: { turn_epoch: 5, seq_id: 17, sample_rate: 24000, samples: [0.5, -0.5] },
    });
    // Vắng seq_id (lõi cũ)
    capturedChannel!.onmessage?.({
      type: 'Speaker',
      data: { turn_epoch: 5, sample_rate: 24000, samples: [0.25] },
    });

    expect(received).toHaveLength(2);
    expect(received[0].turnEpoch).toBe(5);
    expect(received[0].seqId).toBe(17);
    const parsed0 = parseSpeakerPayload(received[0].payload);
    expect(parsed0?.turnEpoch).toBe(5);
    expect(parsed0?.sampleRate).toBe(24000);

    expect(received[1].turnEpoch).toBe(5);
    expect(received[1].seqId).toBeUndefined();

    transport.closeTransport();
  });

  it('WebSocket fallback đọc seq_id từ header VoiceFrame (getUint32(1, true))', async () => {
    let createdSocket: {
      binaryType: string;
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null;
      onclose: (() => void) | null;
      close: () => void;
    } | null = null;

    class MockWebSocket {
      binaryType = 'blob';
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        createdSocket = this;
      }
    }

    vi.stubGlobal('WebSocket', MockWebSocket);

    const received: Array<{ payload: Uint8Array; turnEpoch: number; seqId: number | undefined }> = [];
    const transport = useWidgetTransport({
      platform: undefined,
      engineStatus: ref('booting'),
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      onJsonMessage: vi.fn(),
      onSpeakerBinary: (payload, turnEpoch, seqId) => {
        received.push({ payload, turnEpoch, seqId });
      },
      onFlushBinary: vi.fn(),
    });

    await transport.connectWebSocket();
    expect(createdSocket).not.toBeNull();
    createdSocket!.onopen?.();

    // Dựng khung 9-byte VoiceFrame + 12-byte speaker payload ([turn_epoch=5, sample_rate=24000, 1 f32])
    const payloadSize = 12;
    const frameBuf = new ArrayBuffer(VOICE_FRAME_HEADER_SIZE + payloadSize);
    const view = new DataView(frameBuf);
    view.setUint8(0, OP_SPEAKER_OUT);
    view.setUint32(1, 99, true); // seq_id = 99
    view.setUint32(5, payloadSize, true);
    view.setUint32(VOICE_FRAME_HEADER_SIZE, 5, true); // turn_epoch = 5
    view.setUint32(VOICE_FRAME_HEADER_SIZE + 4, 24000, true);
    view.setFloat32(VOICE_FRAME_HEADER_SIZE + 8, 0.25, true);

    createdSocket!.onmessage?.({ data: frameBuf });

    expect(received).toHaveLength(1);
    expect(received[0].turnEpoch).toBe(5);
    expect(received[0].seqId).toBe(99);

    transport.closeTransport();
  });
});
