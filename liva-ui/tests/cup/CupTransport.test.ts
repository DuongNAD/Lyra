import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  encodeEnvelope,
  type BodyLinkEnvelope,
  type BodyLinkMessage,
} from '../../src/cup/bodyLinkCodec';
import {
  buildCupWebSocketProtocols,
  DEFAULT_CUP_BRIDGE_WS_URL,
  MockCupTransport,
  readCupSessionToken,
  validateLoopbackWsUrl,
  WEB_TO_LIVA_ALLOWED_FRAME_TYPES,
  WebSocketCupTransport,
  type CupControlInbound,
  type CupControlOutbound,
} from '../../src/cup/CupTransport';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly protocols: string[];
  protocol = 'liva-cup-v1';
  binaryType = 'blob';
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string, protocols: string[] = []) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.onclose?.(new Event('close') as unknown as CloseEvent);
  }

  triggerOpen(): void {
    this.onopen?.(new Event('open'));
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  triggerError(): void {
    this.onerror?.(new Event('error'));
  }
}

const ALLOWED_OUTBOUND_FRAMES: BodyLinkMessage[] = [
  { type: 'mic_in', data: { timestamp_ms: 1000, samples: [10, -10] } },
  { type: 'ack_playing', data: { turn_epoch: 2, played_seq_id: 4 } },
  {
    type: 'presence',
    data: { state: 'present', source: 'mmwave', confidence: 0.9, timestamp_ms: 1001 },
  },
];

const DISALLOWED_OUTBOUND_FRAMES: BodyLinkMessage[] = [
  // LA08: bridge Rust cấm trang web tự phát MCP_MESSAGE (kênh này do bridge chủ quản).
  { type: 'mcp_message', data: { payload: { jsonrpc: '2.0', method: 'ping' } } },
  {
    type: 'hello',
    data: {
      protocol_major: 1,
      protocol_minor: 0,
      device_id: 'cup-1',
      device_name: 'Cup',
      auth_token: 'secret',
      capabilities: [],
    },
  },
  {
    type: 'pair_start',
    data: {
      protocol_major: 1,
      device_id: 'cup-1',
      device_name: 'Cup',
      spake_msg_a: 'aa',
    },
  },
  { type: 'ping', data: { nonce: 1, timestamp_ms: 2 } },
  {
    type: 'speaker_out',
    data: { turn_epoch: 1, chunk_seq: 0, sample_rate: 24000, samples: [0] },
  },
  { type: 'flush', data: { min_turn_epoch: 1, reason: 'user_stop' } },
  { type: 'state', data: { state: 'idle', turn_epoch: 1 } },
  { type: 'viseme', data: { turn_epoch: 1, base_seq_id: 0, visemes: [{ v: 'nil', t_ms: 0 }] } },
];

describe('CupTransport.ts', () => {
  it('(1) DEFAULT_CUP_BRIDGE_WS_URL là ws://127.0.0.1:9444/ws và chặn non-loopback hoặc ?token= trong URL', () => {
    expect(DEFAULT_CUP_BRIDGE_WS_URL).toBe('ws://127.0.0.1:9444/ws');
    expect(validateLoopbackWsUrl(DEFAULT_CUP_BRIDGE_WS_URL).pathname).toBe('/ws');
    expect(validateLoopbackWsUrl('ws://localhost:9444/ws').hostname).toBe('localhost');
    expect(validateLoopbackWsUrl('wss://[::1]:9444/ws').hostname).toBe('[::1]');

    expect(() => validateLoopbackWsUrl('ws://192.168.1.25:9444/ws')).toThrow();
    expect(() => validateLoopbackWsUrl('ws://example.com:9444/ws')).toThrow();
    expect(() => validateLoopbackWsUrl('http://127.0.0.1:9444/ws')).toThrow();
    expect(() => validateLoopbackWsUrl('not a url')).toThrow();
    expect(() => validateLoopbackWsUrl('ws://127.0.0.1:9444/ws?token=abc')).toThrow();
  });

  it('(2) WebSocketCupTransport mở ws://127.0.0.1:9444/ws qua subprotocol [liva-cup-v1, liva-token.<hex>], không đặt token trong URL hay gửi auth JSON', async () => {
    FakeWebSocket.instances = [];
    const transport = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });

    const receivedEnvelopes: BodyLinkEnvelope[] = [];
    const receivedControls: CupControlInbound[] = [];
    const errors: Error[] = [];
    const states: string[] = [];

    transport.onEnvelope((env) => receivedEnvelopes.push(env));
    transport.onControl((msg) => receivedControls.push(msg));
    transport.onError((err) => errors.push(err));
    transport.onStateChange((st) => states.push(st));

    const connectPromise = transport.connect();
    expect(states).toEqual(['connecting']);
    const ws = FakeWebSocket.instances[0];
    // Trang khai capability cho cầu nối ngay trên URL.
    expect(ws.url).toBe('ws://127.0.0.1:9444/ws?caps=emotion_v1&caps=outfit_v1');
    expect(ws.url).not.toContain('token');
    expect(ws.protocols).toEqual(['liva-cup-v1', 'liva-token.a1b2c3d4e5f6']);
    expect(ws.binaryType).toBe('arraybuffer');

    ws.triggerOpen();
    await connectPromise;

    expect(transport.state).toBe('connected');
    expect(states).toEqual(['connecting', 'connected']);
    // Không gửi { type: 'auth', token } khi mở
    expect(ws.sent).toHaveLength(0);

    // Khung binary STATE
    const stateFrame = encodeEnvelope(5, {
      type: 'state',
      data: { state: 'listening', turn_epoch: 2 },
    });
    ws.triggerMessage(stateFrame.buffer.slice(0));
    expect(receivedEnvelopes).toHaveLength(1);
    expect(receivedEnvelopes[0].frame_type).toBe('STATE');

    // Khung JSON control đúng schema
    ws.triggerMessage(
      JSON.stringify({
        type: 'status',
        connection: 'connected',
        paired: true,
        server_host: '192.168.1.10',
        server_port: 9443,
      })
    );
    ws.triggerMessage(
      JSON.stringify({
        type: 'pairing_result',
        ok: true,
        device_id: 'cup-1',
        server_fp: 'deadbeef',
      })
    );
    ws.triggerMessage(
      JSON.stringify({
        type: 'error',
        code: 'E_TEST',
        message: 'minor',
        fatal: false,
      })
    );
    ws.triggerMessage(
      JSON.stringify({
        type: 'mcp_ui_request',
        req_id: 'mcp-req-1',
        action: 'set_expression',
        params: { emotion: 'happy' },
      })
    );
    expect(receivedControls).toHaveLength(4);
    expect(receivedControls[0].type).toBe('status');
    expect(receivedControls[1].type).toBe('pairing_result');
    expect(receivedControls[2].type).toBe('error');
    expect(receivedControls[3].type).toBe('mcp_ui_request');

    // Control JSON sai schema -> phát lỗi (kể cả mcp_ui_request thiếu req_id / action lạ / params mảng)
    const errBeforeUnknown = errors.length;
    ws.triggerMessage(JSON.stringify({ type: 'bridge_status', connected_to_core: true }));
    ws.triggerMessage(JSON.stringify({ type: 'mcp_ui_request', req_id: '', action: 'set_expression' }));
    ws.triggerMessage(JSON.stringify({ type: 'mcp_ui_request', req_id: 'r1', action: 'exec_shell' }));
    ws.triggerMessage(JSON.stringify({ type: 'mcp_ui_request', req_id: 'r2', action: 'get_ui_status', params: [] }));
    expect(errors.length).toBe(errBeforeUnknown + 4);

    // Lỗi khung binary hỏng
    const errBeforeBadBin = errors.length;
    ws.triggerMessage(new Uint8Array([0x09, 0x01]).buffer);
    expect(errors.length).toBeGreaterThan(errBeforeBadBin);

    // Allowlist outbound binary trên WebSocketCupTransport
    for (const allowed of ALLOWED_OUTBOUND_FRAMES) {
      transport.sendFrame(7, allowed);
    }
    expect(ws.sent).toHaveLength(ALLOWED_OUTBOUND_FRAMES.length);
    for (const disallowed of DISALLOWED_OUTBOUND_FRAMES) {
      expect(() => transport.sendFrame(8, disallowed)).toThrow();
    }

    // Outbound control đúng schema (gồm mcp_ui_response cho QD-D21-CUP-MCP)
    const controlsOut: CupControlOutbound[] = [
      { type: 'get_status' },
      { type: 'pair_begin' },
      { type: 'pair_submit', host: '127.0.0.1', port: 9443, code: '123456' },
      { type: 'pair_cancel' },
      { type: 'unpair' },
      { type: 'reconnect' },
      { type: 'mcp_ui_response', req_id: 'mcp-req-1', ok: true, result: { applied: true } },
    ];
    for (const ctrl of controlsOut) {
      transport.sendControl(ctrl);
    }
    expect(ws.sent).toHaveLength(ALLOWED_OUTBOUND_FRAMES.length + controlsOut.length);
    expect(() =>
      transport.sendControl({ type: 'auth' } as unknown as CupControlOutbound)
    ).toThrow();
    expect(() =>
      transport.sendControl({ type: 'mcp_ui_response', req_id: '', ok: true })
    ).toThrow();
    expect(() =>
      transport.sendControl({
        type: 'mcp_ui_response',
        req_id: 'r1',
        ok: 'true',
      } as unknown as CupControlOutbound)
    ).toThrow();

    transport.disconnect();
    expect(ws.closed).toBe(true);
    expect(transport.state).toBe('disconnected');
    expect(() => transport.sendControl({ type: 'get_status' })).toThrow();
  });

  it('từ chối thiếu/rỗng/sai token và từ chối nếu server phản hồi lại subprotocol liva-token.', async () => {
    FakeWebSocket.instances = [];
    const missingTokenTransport = new WebSocketCupTransport({
      token: '',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const missingErrSpy = vi.fn();
    missingTokenTransport.onError(missingErrSpy);
    await expect(missingTokenTransport.connect()).rejects.toThrow();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(missingErrSpy).toHaveBeenCalledTimes(1);

    expect(() => buildCupWebSocketProtocols('bad token,comma')).toThrow();
    expect(buildCupWebSocketProtocols('  deadbeef  ')).toEqual([
      'liva-cup-v1',
      'liva-token.deadbeef',
    ]);

    // Server không được phép phản hồi lại subprotocol liva-token.<hex>
    const echoTransport = new WebSocketCupTransport({
      token: 'a1b2c3d4',
      webSocketFactory: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        ws.protocol = 'liva-token.a1b2c3d4';
        return ws as unknown as WebSocket;
      },
    });
    const p = echoTransport.connect();
    FakeWebSocket.instances[0].triggerOpen();
    await expect(p).rejects.toThrow();
    expect(FakeWebSocket.instances[0].closed).toBe(true);
    expect(echoTransport.state).toBe('disconnected');
  });

  it('WebSocketCupTransport từ chối Promise khi socket lỗi trước khi mở', async () => {
    FakeWebSocket.instances = [];
    const errorSpy = vi.fn();
    const transport = new WebSocketCupTransport({
      token: 'tok-abc-123',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    transport.onError(errorSpy);

    const p = transport.connect();
    FakeWebSocket.instances[0].triggerError();
    await expect(p).rejects.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('(3) readCupSessionToken đọc <meta name="liva-cup-token"> và không dùng devToken ở bản production', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'liva-cup-token');
    meta.setAttribute('content', '  deadbeef01234567  ');
    document.head.appendChild(meta);
    try {
      expect(readCupSessionToken({ doc: document, isDev: false, devToken: 'dev-ignored' })).toBe(
        'deadbeef01234567'
      );

      meta.setAttribute('content', '');
      expect(readCupSessionToken({ doc: document, isDev: false, devToken: 'dev-only-token' })).toBe(
        ''
      );
      expect(readCupSessionToken({ doc: document, isDev: true, devToken: 'dev-only-token' })).toBe(
        'dev-only-token'
      );
    } finally {
      meta.remove();
    }
  });

  it('(4) liva-ui/cup.html chứa thẻ <meta name="liva-cup-token" content="" /> rỗng (không có token mặc định)', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const cupHtmlPath = resolve(testDir, '../../cup.html');
    const html = readFileSync(cupHtmlPath, 'utf-8');
    expect(html).toMatch(/<meta\s+name="liva-cup-token"\s+content=""\s*\/?>/);
  });

  it('MockCupTransport thi hành allowlist outbound và hỗ trợ emitEnvelope/emitControl cho preview & test', async () => {
    const mock = new MockCupTransport();
    const seen: BodyLinkEnvelope[] = [];
    const controls: CupControlInbound[] = [];
    const unsubEnv = mock.onEnvelope((e) => seen.push(e));
    mock.onControl((c) => controls.push(c));

    expect(() =>
      mock.sendFrame(1, { type: 'ack_playing', data: { turn_epoch: 1, played_seq_id: 0 } })
    ).toThrow();

    await mock.connect();
    expect(mock.state).toBe('connected');

    mock.emitEnvelope(1, {
      type: 'state',
      data: { state: 'thinking', turn_epoch: 3 },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].message.type).toBe('state');

    unsubEnv();
    mock.emitEnvelope(2, { type: 'state', data: { state: 'idle', turn_epoch: 3 } });
    expect(seen).toHaveLength(1);

    mock.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
    });
    expect(controls).toEqual([
      { type: 'status', connection: 'connected', paired: true },
    ]);

    for (const allowed of ALLOWED_OUTBOUND_FRAMES) {
      mock.sendFrame(10, allowed);
    }
    expect(mock.sentFrames).toHaveLength(ALLOWED_OUTBOUND_FRAMES.length);
    for (const disallowed of DISALLOWED_OUTBOUND_FRAMES) {
      expect(() => mock.sendFrame(11, disallowed)).toThrow();
    }

    mock.sendControl({ type: 'get_status' });
    expect(mock.sentControls).toEqual([{ type: 'get_status' }]);
    expect(() =>
      mock.sendControl({ type: 'unknown_ctrl' } as unknown as CupControlOutbound)
    ).toThrow();

    mock.disconnect();
    expect(mock.state).toBe('disconnected');
  });

  it('(LA08a) bảng cho phép web → LIVA ở TS khớp is_allowed_web_to_liva trong protocol.rs của liva-cup-bridge', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const rust = readFileSync(
      resolve(here, '../../../crates/liva-cup-bridge/src/protocol.rs'),
      'utf8'
    );
    const fn = rust.match(/pub const fn is_allowed_web_to_liva[\s\S]*?matches!\(([\s\S]*?)\)\s*\}/);
    expect(fn).not.toBeNull();
    const rustTypes = [...fn![1].matchAll(/FrameType::(\w+)/g)].map((m) =>
      m[1].replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    );
    expect(rustTypes.length).toBeGreaterThan(0);
    expect([...WEB_TO_LIVA_ALLOWED_FRAME_TYPES].sort()).toEqual([...rustTypes].sort());
  });

  it('(LA08b) disconnect() giữa lúc connect() đang chờ làm lời hứa connect() reject, không treo mãi', async () => {
    FakeWebSocket.instances = [];
    const transport = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const connectPromise = transport.connect();
    const outcome = connectPromise.then(
      () => 'resolved',
      (err: Error) => `rejected:${err.message}`
    );
    transport.disconnect();
    const result = await Promise.race([
      outcome,
      new Promise<string>((r) => setTimeout(() => r('hung'), 200)),
    ]);
    expect(result).toMatch(/^rejected:.*disconnect/);
    expect(transport.state).toBe('disconnected');
  });

  it('(LC07) sau khi connect() thành công, abortPendingConnect về null và disconnect() không gọi closure cũ', async () => {
    FakeWebSocket.instances = [];
    const transport = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const internal = transport as unknown as {
      abortPendingConnect: ((err: Error) => void) | null;
    };
    const connectPromise = transport.connect();
    const origAbort = internal.abortPendingConnect;
    expect(origAbort).toBeTypeOf('function');
    const abortSpy = vi.fn((err: Error) => origAbort?.(err));
    internal.abortPendingConnect = abortSpy;

    FakeWebSocket.instances[0].triggerOpen();
    await connectPromise;

    expect(internal.abortPendingConnect).toBeNull();
    transport.disconnect();
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it('(LC07) mọi đường reject của connect() (onerror, onclose, token subprotocol) đều xoá abortPendingConnect về null', async () => {
    type InternalTransport = { abortPendingConnect: ((err: Error) => void) | null };

    // 1) onerror
    FakeWebSocket.instances = [];
    const tErr = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const pErr = tErr.connect();
    const origErr = (tErr as unknown as InternalTransport).abortPendingConnect;
    const errSpy = vi.fn((e: Error) => origErr?.(e));
    (tErr as unknown as InternalTransport).abortPendingConnect = errSpy;
    FakeWebSocket.instances[0].triggerError();
    await expect(pErr).rejects.toThrow();
    expect((tErr as unknown as InternalTransport).abortPendingConnect).toBeNull();
    tErr.disconnect();
    expect(errSpy).not.toHaveBeenCalled();

    // 2) onclose trước khi open
    FakeWebSocket.instances = [];
    const tClose = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const pClose = tClose.connect();
    const origClose = (tClose as unknown as InternalTransport).abortPendingConnect;
    const closeSpy = vi.fn((e: Error) => origClose?.(e));
    (tClose as unknown as InternalTransport).abortPendingConnect = closeSpy;
    FakeWebSocket.instances[0].close();
    await expect(pClose).rejects.toThrow();
    expect((tClose as unknown as InternalTransport).abortPendingConnect).toBeNull();
    tClose.disconnect();
    expect(closeSpy).not.toHaveBeenCalled();

    // 3) server phản hồi subprotocol chứa token
    FakeWebSocket.instances = [];
    const tEcho = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    const pEcho = tEcho.connect();
    const origEcho = (tEcho as unknown as InternalTransport).abortPendingConnect;
    const echoSpy = vi.fn((e: Error) => origEcho?.(e));
    (tEcho as unknown as InternalTransport).abortPendingConnect = echoSpy;
    FakeWebSocket.instances[0].protocol = 'liva-token.a1b2c3d4e5f6';
    FakeWebSocket.instances[0].triggerOpen();
    await expect(pEcho).rejects.toThrow(/subprotocol/);
    expect((tEcho as unknown as InternalTransport).abortPendingConnect).toBeNull();
    tEcho.disconnect();
    expect(echoSpy).not.toHaveBeenCalled();
  });

  it('(LG04-504-1) wsFactory ném lỗi đồng bộ hoặc ws.onerror không kèm onclose phải trả state về disconnected và bỏ qua onerror của socket cũ', async () => {
    // 1) wsFactory ném lỗi đồng bộ -> reject, state về 'disconnected', gọi error handler
    const throwErrorSpy = vi.fn();
    const tThrow = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: () => {
        throw new Error('wsFactory boom');
      },
    });
    tThrow.onError(throwErrorSpy);
    await expect(tThrow.connect()).rejects.toThrow('wsFactory boom');
    expect(tThrow.state).toBe('disconnected');
    expect(throwErrorSpy).toHaveBeenCalledTimes(1);

    // 2) ws.onerror khi đang connecting mà không phát onclose -> reject, state về 'disconnected', đóng socket
    FakeWebSocket.instances = [];
    const onErrSpy = vi.fn();
    const tErr = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    tErr.onError(onErrSpy);
    const pErr = tErr.connect();
    expect(tErr.state).toBe('connecting');
    const wsErr = FakeWebSocket.instances[0];
    wsErr.triggerError();
    await expect(pErr).rejects.toThrow();
    expect(tErr.state).toBe('disconnected');
    expect(wsErr.closed).toBe(true);
    expect(onErrSpy).toHaveBeenCalledTimes(1);

    // 3) onerror bị gọi muộn từ socket cũ (this.ws !== ws) phải bị bỏ qua
    FakeWebSocket.instances = [];
    const staleSpy = vi.fn();
    const tStale = new WebSocketCupTransport({
      url: DEFAULT_CUP_BRIDGE_WS_URL,
      token: 'a1b2c3d4e5f6',
      webSocketFactory: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    tStale.onError(staleSpy);
    const p1 = tStale.connect();
    const ws1 = FakeWebSocket.instances[0];
    const capturedOldOnError = ws1.onerror;
    const p2 = tStale.connect();
    await expect(p1).rejects.toThrow();
    const ws2 = FakeWebSocket.instances[1];
    ws2.triggerOpen();
    await p2;
    expect(tStale.state).toBe('connected');
    staleSpy.mockClear();

    capturedOldOnError?.(new Event('error'));
    expect(staleSpy).not.toHaveBeenCalled();
    expect(tStale.state).toBe('connected');
    tStale.disconnect();
  });
});
