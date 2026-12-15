import { ref } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OP_FLUSH,
  OP_SPEAKER_OUT,
  OP_VISME,
  VOICE_FRAME_HEADER_SIZE,
} from '../../src/utils/speakerFrame';
import { useWidgetTransport } from '../../src/composables/useWidgetTransport';
import type { GatewayMessage } from '../../src/types/gateway';

interface FakeSocket {
  url: string;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((ev: MessageEvent) => void | Promise<void>) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
}

function makeFrame(opcode: number, seqId: number, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(VOICE_FRAME_HEADER_SIZE + payload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, opcode);
  view.setUint32(1, seqId, true);
  view.setUint32(5, payload.byteLength, true);
  new Uint8Array(buf, VOICE_FRAME_HEADER_SIZE).set(payload);
  return buf;
}

describe('K240 — useWidgetTransport.ts xử lý khung nhị phân, JSON/INTERRUPT, lỗi và nối lại WebSocket', () => {
  const originalWebSocket = globalThis.WebSocket;
  let sockets: FakeSocket[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    globalThis.WebSocket = vi.fn(function (this: FakeSocket, url: string) {
      this.url = url;
      this.binaryType = '';
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.close = vi.fn();
      sockets.push(this);
    }) as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  function mountTransport(allowWsReconnect = true) {
    const engineStatus = ref('idle');
    const onConnected = vi.fn();
    const onDisconnected = vi.fn();
    const onJsonMessage = vi.fn<(m: GatewayMessage) => void>();
    const onSpeakerBinary = vi.fn();
    const onFlushBinary = vi.fn();
    const onVisemeBinary = vi.fn();

    let api!: ReturnType<typeof useWidgetTransport>;
    const wrapper = mount({
      setup() {
        api = useWidgetTransport({
          platform: undefined,
          engineStatus,
          allowWsReconnect,
          onConnected,
          onDisconnected,
          onJsonMessage,
          onSpeakerBinary,
          onFlushBinary,
          onVisemeBinary,
        });
        return () => null;
      },
    });
    return {
      wrapper,
      api,
      engineStatus,
      onConnected,
      onDisconnected,
      onJsonMessage,
      onSpeakerBinary,
      onFlushBinary,
      onVisemeBinary,
    };
  }

  it('phân tách đúng OP_FLUSH (đủ & thiếu header), OP_VISME, bỏ qua OP_SPEAKER lỗi và xử lý [INTERRUPT]/JSON', async () => {
    const ctx = mountTransport(false);
    await ctx.api.connectWebSocket();
    expect(sockets).toHaveLength(1);
    const sock = sockets[0];
    sock.onopen?.();
    expect(ctx.engineStatus.value).toBe('websocket-open');
    expect(ctx.onConnected).toHaveBeenCalledWith(sock);

    // 1. OP_FLUSH đủ header → truyền đúng turnEpoch từ byte 1..4
    const flushFull = makeFrame(OP_FLUSH, 42, new Uint8Array(0));
    await sock.onmessage?.({ data: flushFull } as MessageEvent);
    expect(ctx.onFlushBinary).toHaveBeenCalledWith(42);

    // 2. OP_FLUSH khung ngắn hơn VOICE_FRAME_HEADER_SIZE → fallback epoch 0
    const flushShort = new Uint8Array([OP_FLUSH, 1, 2]).buffer;
    await sock.onmessage?.({ data: flushShort } as MessageEvent);
    expect(ctx.onFlushBinary).toHaveBeenCalledWith(0);

    // 3. OP_VISME hợp lệ → đẩy đúng slice payload
    const visemePayload = new Uint8Array([1, 2, 3, 4]);
    await sock.onmessage?.({ data: makeFrame(OP_VISME, 7, visemePayload) } as MessageEvent);
    expect(ctx.onVisemeBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(ctx.onVisemeBinary.mock.calls[0][0] as Uint8Array)).toEqual([1, 2, 3, 4]);

    // 4. OP_SPEAKER payload không giải mã được → không gọi onSpeakerBinary
    await sock.onmessage?.({
      data: makeFrame(OP_SPEAKER_OUT, 9, new Uint8Array([0xff])),
    } as MessageEvent);
    expect(ctx.onSpeakerBinary).not.toHaveBeenCalled();

    // 5. Chuỗi [INTERRUPT] ánh xạ thành { event: 'interrupt' }
    await sock.onmessage?.({ data: '  [INTERRUPT]  ' } as MessageEvent);
    expect(ctx.onJsonMessage).toHaveBeenCalledWith({ event: 'interrupt' });

    // 6. JSON hợp lệ được chuyển tiếp; JSON lỗi cú pháp bị chặn an toàn không văng lỗi
    await sock.onmessage?.({ data: JSON.stringify({ event: 'ready', ok: true }) } as MessageEvent);
    expect(ctx.onJsonMessage).toHaveBeenCalledWith({ event: 'ready', ok: true });
    await sock.onmessage?.({ data: '{broken-json' } as MessageEvent);
    expect(ctx.onJsonMessage).toHaveBeenCalledTimes(2);

    // 7. Lỗi trong callback xử lý tin vẫn bị bắt an toàn bởi catch ngoài
    ctx.onJsonMessage.mockImplementationOnce(() => {
      throw new Error('handler boom');
    });
    await expect(
      sock.onmessage?.({ data: JSON.stringify({ event: 'boom' }) } as MessageEvent),
    ).resolves.toBeUndefined();

    // 8. onerror ghi cảnh báo không làm đổi trạng thái đột ngột
    expect(() => sock.onerror?.()).not.toThrow();

    ctx.wrapper.unmount();
  });

  it('tự lên lịch nối lại theo backoff khi onclose, bỏ qua socket cũ và huỷ timer sạch khi closeTransport()', async () => {
    const ctx = mountTransport(true);
    await ctx.api.connectWebSocket();
    const first = sockets[0];
    first.onopen?.();

    // Ngắt kết nối → lên lịch nối lại sau 500ms
    first.onclose?.();
    expect(ctx.engineStatus.value).toBe('websocket-disconnected');
    expect(ctx.onDisconnected).toHaveBeenCalledTimes(1);

    // Gọi lại onclose trên socket cũ đã bị thay thế → không tạo kết nối thừa
    first.onclose?.();
    expect(ctx.onDisconnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    const second = sockets[1];
    // onopen của socket cũ bị bỏ qua vì ws.value !== first
    first.onopen?.();
    expect(ctx.onConnected).toHaveBeenCalledTimes(1);

    // Đóng socket thứ 2 → hẹn timer backoff 1000ms rồi đóng hẳn bằng closeTransport()
    second.onclose?.();
    ctx.api.closeTransport();
    await vi.advanceTimersByTimeAsync(5000);
    // Không tạo socket thứ 3 vì closeTransport đã huỷ reconnectTimer và đặt isClosed = true
    expect(sockets).toHaveLength(2);

    ctx.wrapper.unmount();
  });

  it('đặt engineStatus = "error" khi khởi tạo WebSocket văng ngoại lệ', async () => {
    globalThis.WebSocket = vi.fn(function () {
      throw new Error('WS constructor denied');
    }) as unknown as typeof WebSocket;

    const ctx = mountTransport(false);
    await ctx.api.connectWebSocket();
    expect(ctx.engineStatus.value).toBe('error');
    ctx.wrapper.unmount();
  });
});
