import { afterEach, describe, expect, it, vi } from 'vitest';
import { BodyLinkCodecError, encodeEnvelope } from '../../src/cup/bodyLinkCodec';
import {
  CUP_SESSION_TOKEN_META_NAME,
  MockCupTransport,
  WebSocketCupTransport,
  isCupControlInbound,
  readCupSessionToken,
} from '../../src/cup/CupTransport';

class FakeSocket {
  binaryType = '';
  protocol = 'liva-cup-v1';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: unknown[] = [];
  closed = false;
  closeThrows = false;

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    if (this.closeThrows) {
      throw new Error('close failed');
    }
  }
}

describe('K137 CupTransport — nhánh biên token, schema, vòng đời WebSocket và MockCupTransport', () => {
  afterEach(() => {
    document.head.querySelectorAll(`meta[name="${CUP_SESSION_TOKEN_META_NAME}"]`).forEach((el) => el.remove());
  });

  it('readCupSessionToken xử lý gọi không tham số, doc không có meta, không có document và devToken toàn khoảng trắng', () => {
    expect(readCupSessionToken()).toBe('');

    const meta = document.createElement('meta');
    meta.setAttribute('name', CUP_SESSION_TOKEN_META_NAME);
    meta.setAttribute('content', '  abc-token-123  ');
    document.head.appendChild(meta);
    expect(readCupSessionToken()).toBe('abc-token-123');

    // Khi options.doc là null trong môi trường có document toàn cục, ?? sẽ fallback sang document
    expect(readCupSessionToken({ doc: null, isDev: true, devToken: 'dev-secret' })).toBe('abc-token-123');

    // Khi document không có thẻ meta -> fallback sang devToken nếu isDev=true và khác rỗng
    meta.remove();
    expect(readCupSessionToken({ isDev: true, devToken: '   ' })).toBe('');
    expect(readCupSessionToken({ isDev: true, devToken: ' dev-secret ' })).toBe('dev-secret');
    expect(readCupSessionToken({ isDev: false, devToken: 'dev-secret' })).toBe('');

    // Khi môi trường không có document (SSR/worker) -> bỏ qua nhánh if (doc)
    vi.stubGlobal('document', undefined);
    try {
      expect(readCupSessionToken({ isDev: true, devToken: 'ssr-tok' })).toBe('ssr-tok');
      expect(readCupSessionToken()).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('isCupControlInbound từ chối primitive/null và mic_muted không phải boolean', () => {
    expect(isCupControlInbound(null)).toBe(false);
    expect(isCupControlInbound(undefined)).toBe(false);
    expect(isCupControlInbound('status')).toBe(false);
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        mic_muted: 'true',
      })
    ).toBe(false);
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        mic_muted: false,
      })
    ).toBe(true);
  });

  it('WebSocketCupTransport mặc định từ chối connect khi thiếu token và sendFrame khi chưa kết nối', async () => {
    const transport = new WebSocketCupTransport();
    const errors: Error[] = [];
    transport.onError((err) => errors.push(err));

    expect(() =>
      transport.sendFrame(1, {
        type: 'presence',
        data: { state: 'present', source: 'manual', timestamp_ms: 10 },
      })
    ).toThrow(/chưa ở trạng thái connected/);

    await expect(transport.connect()).rejects.toThrow(/Thiếu token phiên/);
    expect(errors).toHaveLength(1);
  });

  it('WebSocketCupTransport bỏ qua connect lặp khi đã connected, xử lý JSON lỗi, Uint8Array, onerror sau open và onclose', async () => {
    const sockets: FakeSocket[] = [];
    const factory = vi.fn(() => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    });

    const transport = new WebSocketCupTransport({
      token: 'tok_abcdef',
      webSocketFactory: factory,
    });
    const errors: Error[] = [];
    const envelopes: number[] = [];
    const states: string[] = [];
    transport.onError((e) => errors.push(e));
    transport.onEnvelope((env) => envelopes.push(env.seq_id));
    transport.onStateChange((st) => states.push(st));

    const connectPromise = transport.connect();
    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0];
    ws1.onopen?.();
    await connectPromise;
    expect(transport.state).toBe('connected');

    // Gọi connect lần 2 khi đã connected -> trả ngay, không tạo socket mới
    await transport.connect();
    expect(factory).toHaveBeenCalledTimes(1);

    // Tin text JSON hỏng -> rơi vào catch và phát onError
    ws1.onmessage?.({ data: '{invalid-json' } as MessageEvent);
    expect(errors.length).toBe(1);

    // Tin binary kiểu Uint8Array hợp lệ -> giải mã và gọi onEnvelope
    const validFrame = encodeEnvelope(42, {
      type: 'state',
      data: { state: 'idle', turn_epoch: 1 },
    });
    ws1.onmessage?.({ data: validFrame } as MessageEvent);
    expect(envelopes).toEqual([42]);

    // Tin kiểu không hỗ trợ (số) -> bỏ qua im lặng không sinh thêm lỗi
    ws1.onmessage?.({ data: 12345 } as MessageEvent);
    expect(errors.length).toBe(1);

    // onerror sau khi đã settled -> phát lỗi nhưng không crash
    ws1.onerror?.();
    expect(errors.length).toBe(2);
    expect(errors[1].message).toContain('Lỗi kết nối WebSocket');

    // onclose sau khi đã settled -> chuyển về disconnected
    ws1.onclose?.();
    expect(transport.state).toBe('disconnected');
    expect(states).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('WebSocketCupTransport reject khi onclose xảy ra trước onopen và bỏ qua callback từ socket cũ', async () => {
    const sockets: FakeSocket[] = [];
    const transport = new WebSocketCupTransport({
      token: 'tok_123456',
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    // Kịch bản 1: đóng trước khi mở -> reject
    const p1 = transport.connect();
    const ws1 = sockets[0];
    ws1.onclose?.();
    await expect(p1).rejects.toThrow(/đã đóng trước khi hoàn tất mở/);
    expect(transport.state).toBe('disconnected');

    // Kịch bản 2: giữ bản sao handler của socket cũ rồi mở kết nối mới -> callback socket cũ phải bị bỏ qua
    const p2 = transport.connect();
    // LA08: connect() mới thay thế connect() cũ đang chờ -> lời hứa cũ phải reject thay vì treo mãi.
    const p2Outcome = expect(p2).rejects.toThrow(/disconnect/);
    const wsOld = sockets[1];
    const staleOnOpen = wsOld.onopen;
    const staleOnMessage = wsOld.onmessage;
    const staleOnClose = wsOld.onclose;

    const p3 = transport.connect();
    const wsNew = sockets[2];
    expect(wsOld.closed).toBe(true);

    const errors: Error[] = [];
    transport.onError((e) => errors.push(e));

    // Kích hoạt callback cũ trước khi socket mới mở -> không làm đổi trạng thái hay sinh lỗi
    staleOnOpen?.();
    staleOnMessage?.({ data: '{broken' } as MessageEvent);
    staleOnClose?.();
    expect(transport.state).toBe('connecting');
    expect(errors).toHaveLength(0);

    wsNew.onopen?.();
    await p3;
    expect(transport.state).toBe('connected');
    // p2 đã reject do disconnect huỷ socket cũ (LA08) — chờ kết quả khẳng định.
    await p2Outcome;
  });

  it('MockCupTransport ném lỗi khi sendControl lúc chưa connected và phát onError khi emitBinary gặp khung hỏng', () => {
    const mock = new MockCupTransport();
    expect(() => mock.sendControl({ type: 'get_status' })).toThrow(/MockCupTransport chưa connected/);

    const errors: Error[] = [];
    mock.onError((err) => errors.push(err));
    mock.emitBinary(new Uint8Array([0xff, 0x00, 0x01]));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BodyLinkCodecError);
  });
});
