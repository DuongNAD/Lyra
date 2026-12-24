import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BodyLinkEnvelope } from '../../src/cup/bodyLinkCodec';
import {
  CUP_DEFAULT_SLOW_BACKOFF_MS,
  CUP_TOKEN_PAGE_MAX_BYTES,
  computeCupReconnectDelayMs,
  createCupBridgeReconnectController,
  extractCupSessionTokenFromHtml,
  fetchCupSessionToken,
} from '../../src/cup/cupBridgeReconnect';
import type {
  CupConnectionState,
  CupControlInbound,
  CupControlOutbound,
  CupTransport,
  Unsubscribe,
} from '../../src/cup/CupTransport';
import { logger } from '../../src/utils/logger';
import CupApp from '../../src/cup/CupApp.vue';

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const TOKEN_BAD = 'z'.repeat(64);

const speakerMock = {
  flush: vi.fn(),
  stop: vi.fn(),
  close: vi.fn(),
  enqueueSpeakerPayload: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => null),
  getAnalyser: vi.fn(() => null),
};

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale'],
  setup(_, { expose }) {
    expose({
      startAudioLipSync: vi.fn(),
      stopAudioLipSync: vi.fn(),
      onBargeIn: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      setVisemeTimeline: vi.fn(),
      scheduleChunk: vi.fn(),
      syncClock: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'cup-vrm-engine' });
  },
});

/**
 * Fake transport giữ lại danh sách handler ngay cả sau `unsubscribe`/`disconnect`
 * khi `retainHandlersAfterDetach = true`, nhằm kiểm chứng trực tiếp guard thế hệ
 * (`generation`) bên trong `cupBridgeReconnect.ts` (NC bỏ chặn thế hệ cũ phải ĐỎ).
 */
class LeakyFakeTransport implements CupTransport {
  state: CupConnectionState = 'disconnected';
  connectBehavior: 'resolve' | 'reject' = 'resolve';
  connectCalls = 0;
  disconnectCalls = 0;
  sentControls: CupControlOutbound[] = [];
  readonly envHandlers: Array<(env: BodyLinkEnvelope) => void> = [];
  readonly ctrlHandlers: Array<(msg: CupControlInbound) => void> = [];
  readonly stateHandlers: Array<(s: CupConnectionState) => void> = [];
  readonly errHandlers: Array<(e: Error) => void> = [];
  constructor(readonly token: string, readonly retainHandlersAfterDetach = false) {}

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.emitState('connecting');
    if (this.connectBehavior === 'reject') {
      this.emitState('disconnected');
      throw new Error(`WS handshake rejected for ${this.token}`);
    }
    this.emitState('connected');
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    this.emitState('disconnected');
  }

  sendFrame(): void {}
  sendControl(message: CupControlOutbound): void {
    this.sentControls.push(message);
  }

  emitEnvelope(env: BodyLinkEnvelope): void {
    for (const cb of [...this.envHandlers]) cb(env);
  }
  emitControl(msg: CupControlInbound): void {
    for (const cb of [...this.ctrlHandlers]) cb(msg);
  }
  emitState(next: CupConnectionState): void {
    this.state = next;
    for (const cb of [...this.stateHandlers]) cb(next);
  }
  emitError(err: Error): void {
    for (const cb of [...this.errHandlers]) cb(err);
  }

  onEnvelope(cb: (env: BodyLinkEnvelope) => void): Unsubscribe {
    this.envHandlers.push(cb);
    return () => {
      if (this.retainHandlersAfterDetach) return;
      const idx = this.envHandlers.indexOf(cb);
      if (idx >= 0) this.envHandlers.splice(idx, 1);
    };
  }
  onControl(cb: (msg: CupControlInbound) => void): Unsubscribe {
    this.ctrlHandlers.push(cb);
    return () => {
      if (this.retainHandlersAfterDetach) return;
      const idx = this.ctrlHandlers.indexOf(cb);
      if (idx >= 0) this.ctrlHandlers.splice(idx, 1);
    };
  }
  onStateChange(cb: (s: CupConnectionState) => void): Unsubscribe {
    this.stateHandlers.push(cb);
    return () => {
      if (this.retainHandlersAfterDetach) return;
      const idx = this.stateHandlers.indexOf(cb);
      if (idx >= 0) this.stateHandlers.splice(idx, 1);
    };
  }
  onError(cb: (e: Error) => void): Unsubscribe {
    this.errHandlers.push(cb);
    return () => {
      if (this.retainHandlersAfterDetach) return;
      const idx = this.errHandlers.indexOf(cb);
      if (idx >= 0) this.errHandlers.splice(idx, 1);
    };
  }
}

function makeHtmlResponse(html: string, init?: { status?: number; redirected?: boolean; headers?: Record<string, string> }): Response {
  const bytes = new TextEncoder().encode(html);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const resp = new Response(stream, {
    status: init?.status ?? 200,
    headers: init?.headers,
  });
  if (init?.redirected) {
    Object.defineProperty(resp, 'redirected', { value: true });
  }
  return resp;
}

describe('KA85 (N84) — extractCupSessionTokenFromHtml & fetchCupSessionToken', () => {
  it('nhận đúng một thẻ meta 64 ký tự hex và truyền cache:no-store, redirect:error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeHtmlResponse(`<!doctype html><html><head><meta name="liva-cup-token" content="${TOKEN_B}"></head><body></body></html>`),
    );
    const token = await fetchCupSessionToken({ fetchImpl: fetchMock as unknown as typeof fetch });
    expect(token).toBe(TOKEN_B);
    expect(fetchMock).toHaveBeenCalledWith('/cup.html', expect.objectContaining({
      method: 'GET',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'same-origin',
    }));
  });

  it('từ chối hai thẻ meta, sai độ dài, không phải hex, thiếu thẻ, redirect, quá cỡ, trùng thuộc tính content (và không rò token)', async () => {
    const badHtmls = [
      `<html><head><meta name="liva-cup-token" content="${TOKEN_A}"><meta name="liva-cup-token" content="${TOKEN_B}"></head></html>`,
      `<html><head><meta name="liva-cup-token" content="abcd1234"></head></html>`,
      `<html><head><meta name="liva-cup-token" content="${TOKEN_BAD}"></head></html>`,
      `<html><head><title>No token</title></head></html>`,
      `<html><head><meta name="liva-cup-token" content="${TOKEN_A}" content="${TOKEN_B}"></head></html>`,
    ];
    for (const html of badHtmls) {
      let caughtMsg = '';
      try {
        extractCupSessionTokenFromHtml(html);
      } catch (err) {
        caughtMsg = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMsg.length).toBeGreaterThan(0);
      expect(caughtMsg).not.toContain(TOKEN_A);
      expect(caughtMsg).not.toContain(TOKEN_B);
      expect(caughtMsg).not.toContain(TOKEN_BAD);
    }

    // Redirected response
    await expect(
      fetchCupSessionToken({
        fetchImpl: vi.fn().mockResolvedValue(
          makeHtmlResponse(`<meta name="liva-cup-token" content="${TOKEN_B}">`, { redirected: true }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/chuyển hướng/i);

    // Header Content-Length quá cỡ
    await expect(
      fetchCupSessionToken({
        maxBytes: 128,
        fetchImpl: vi.fn().mockResolvedValue(
          makeHtmlResponse(`<meta name="liva-cup-token" content="${TOKEN_B}">`, {
            headers: { 'content-length': String(CUP_TOKEN_PAGE_MAX_BYTES + 10) },
          }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/kích thước/i);

    // Stream vượt giới hạn byte thực dù thiếu Content-Length
    const hugeHtml = `<meta name="liva-cup-token" content="${TOKEN_B}">${'x'.repeat(2048)}`;
    await expect(
      fetchCupSessionToken({
        maxBytes: 512,
        fetchImpl: vi.fn().mockResolvedValue(makeHtmlResponse(hugeHtml)) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/kích thước/i);
  });
});

describe('KA85 (N84) — createCupBridgeReconnectController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('backoff nhanh có trần rồi chuyển sang thử thưa 30s', () => {
    expect(computeCupReconnectDelayMs(0)).toBe(500);
    expect(computeCupReconnectDelayMs(1)).toBe(1000);
    expect(computeCupReconnectDelayMs(4)).toBe(8000);
    expect(computeCupReconnectDelayMs(5)).toBe(CUP_DEFAULT_SLOW_BACKOFF_MS);
    expect(computeCupReconnectDelayMs(20)).toBe(CUP_DEFAULT_SLOW_BACKOFF_MS);
  });

  it('đóng rồi nối lại cùng token khi bridge còn sống; đóng lặp không sinh nhiều vòng thử', async () => {
    const t0 = new LeakyFakeTransport(TOKEN_A);
    const refreshToken = vi.fn().mockResolvedValue(TOKEN_B);
    const onConnected = vi.fn();
    const ctrl = createCupBridgeReconnectController({
      initialTransport: t0,
      initialToken: TOKEN_A,
      autoReconnect: true,
      createTransport: (tok) => new LeakyFakeTransport(tok),
      refreshToken,
      fastBackoffMs: [500, 1000],
      slowBackoffMs: 5000,
      onEnvelope: vi.fn(),
      onControl: vi.fn(),
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onConnected,
    });

    await ctrl.start();
    expect(t0.connectCalls).toBe(1);
    expect(onConnected).toHaveBeenCalledTimes(1);

    // Đóng lặp nhiều lần trước khi timer đầu tiên nổ -> chỉ 1 vòng thử duy nhất
    t0.emitState('disconnected');
    t0.emitState('disconnected');
    t0.emitState('disconnected');
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(t0.connectCalls).toBe(2);
    expect(refreshToken).not.toHaveBeenCalled();
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(ctrl.isRetryScheduled()).toBe(false);
    ctrl.dispose();
  });

  it('bridge đổi token: làm mới token, dựng transport thế hệ mới, bỏ sự kiện thế hệ cũ và không log token', async () => {
    const t0 = new LeakyFakeTransport(TOKEN_A, true);
    const created: LeakyFakeTransport[] = [];
    const onControl = vi.fn();
    const onEnvelope = vi.fn();
    const onError = vi.fn();
    const onWarn = vi.fn();
    const onConnectFailed = vi.fn();
    const onConnected = vi.fn();
    const refreshToken = vi.fn().mockResolvedValue(TOKEN_B);

    const ctrl = createCupBridgeReconnectController({
      initialTransport: t0,
      initialToken: TOKEN_A,
      autoReconnect: true,
      createTransport: (tok) => {
        const next = new LeakyFakeTransport(tok, true);
        created.push(next);
        return next;
      },
      refreshToken,
      fastBackoffMs: [200, 400],
      slowBackoffMs: 2000,
      onEnvelope,
      onControl,
      onStateChange: vi.fn(),
      onError,
      onWarn,
      onConnectFailed,
      onConnected,
    });

    await ctrl.start();
    // Lần nối đầu thành công rồi bị rớt; lần thử token cũ thất bại (401 sau restart)
    t0.connectBehavior = 'reject';
    t0.emitState('disconnected');
    await vi.advanceTimersByTimeAsync(200);
    expect(onConnectFailed).toHaveBeenCalledTimes(1);
    expect(onConnectFailed.mock.calls[0][0].message).not.toContain(TOKEN_A);

    // Lượt sau phải gọi refreshToken -> dựng t1 thế hệ mới với TOKEN_B
    await vi.advanceTimersByTimeAsync(400);
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
    expect(created[0].token).toBe(TOKEN_B);
    expect(ctrl.getGeneration()).toBe(2);
    expect(onConnected).toHaveBeenCalledTimes(2);

    // Phát sự kiện muộn từ thế hệ cũ t0 (dù retainHandlersAfterDetach = true) -> PHẢI bị bỏ qua hoàn toàn
    t0.emitControl({ type: 'status', connection: 'unpaired', paired: false });
    t0.emitEnvelope({ seq_id: 99, message: { type: 'state', data: { state: 'listening', turn_epoch: 9 } } });
    t0.emitError(new Error(`stale error ${TOKEN_A}`));
    expect(onControl).not.toHaveBeenCalled();
    expect(onEnvelope).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Sự kiện từ thế hệ mới t1 phải đi qua bình thường
    created[0].emitControl({ type: 'status', connection: 'connected', paired: true });
    expect(onControl).toHaveBeenCalledTimes(1);

    // Không có cảnh báo/lỗi nào chứa token
    for (const call of onWarn.mock.calls) {
      expect(String(call[0])).not.toContain(TOKEN_A);
      expect(String(call[0])).not.toContain(TOKEN_B);
    }
    ctrl.dispose();
  });

  it('dispose() dừng timer chờ và bỏ qua refreshToken hoàn tất muộn', async () => {
    const t0 = new LeakyFakeTransport(TOKEN_A);
    t0.connectBehavior = 'reject';
    let resolveRefresh!: (tok: string) => void;
    const refreshToken = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const createTransport = vi.fn((tok: string) => new LeakyFakeTransport(tok));
    const ctrl = createCupBridgeReconnectController({
      initialTransport: t0,
      initialToken: TOKEN_A,
      autoReconnect: true,
      createTransport,
      refreshToken,
      fastBackoffMs: [100],
      onEnvelope: vi.fn(),
      onControl: vi.fn(),
      onStateChange: vi.fn(),
      onError: vi.fn(),
    });

    await ctrl.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshToken).toHaveBeenCalledTimes(1);

    ctrl.dispose();
    resolveRefresh(TOKEN_B);
    await Promise.resolve();
    await Promise.resolve();
    expect(createTransport).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CupApp.vue nối lại sau khi bridge đổi token KHÔNG tự mở mic và KHÔNG vào chế độ nói', async () => {
    const sockets: Array<{
      protocols: string[];
      protocol: string;
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeWebSocket {
      static readonly OPEN = 1;
      protocol = 'liva-cup-v1';
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(_url: string, public readonly protocols: string[]) {
        sockets.push(this);
      }
    }

    const getUserMedia = vi.fn();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: vi.fn().mockResolvedValue([]) } });
    vi.stubGlobal(
      'fetch',
      // Mỗi lần gọi một `Response` mới như trình duyệt: thân chỉ đọc được một lần, mà tủ đồ cũng gọi `fetch`.
      vi.fn().mockImplementation(async () =>
        makeHtmlResponse(`<html><head><meta name="liva-cup-token" content="${TOKEN_B}"></head></html>`),
      ),
    );
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const wrapper = mount(CupApp, {
      props: {
        wsUrl: 'ws://127.0.0.1:9444/ws',
        token: TOKEN_A,
      },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });

    await nextTick();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].protocols).toEqual(['liva-cup-v1', `liva-token.${TOKEN_A}`]);

    // Kết nối đầu tiên thành công
    sockets[0].onopen?.();
    await nextTick();

    // Bridge sập / khởi động lại đổi token
    sockets[0].onclose?.();
    await vi.advanceTimersByTimeAsync(500);
    // Socket thứ 2 thử lại với TOKEN_A -> bị từ chối khi handshake
    expect(sockets).toHaveLength(2);
    sockets[1].onclose?.();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    // Socket thứ 3 được dựng với TOKEN_B mới từ /cup.html
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    const lastSock = sockets[sockets.length - 1];
    expect(lastSock.protocols).toEqual(['liva-cup-v1', `liva-token.${TOKEN_B}`]);
    lastSock.onopen?.();
    await nextTick();

    // Khẳng định: không mở mic, micMode vẫn 'idle', không rò token trong log
    expect(getUserMedia).not.toHaveBeenCalled();
    expect((wrapper.vm as unknown as { micMode: string }).micMode).toBe('idle');
    for (const call of warnSpy.mock.calls) {
      const joined = call.map((x) => String(x)).join(' ');
      expect(joined).not.toContain(TOKEN_A);
      expect(joined).not.toContain(TOKEN_B);
    }

    wrapper.unmount();
  });

  it('LC09 [an ninh]: fetchCupSessionToken chặn URL khác nguồn dạng /\\evil, \\/evil, \\\\evil và ký tự điều khiển', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeHtmlResponse(`<html><head><meta name="liva-cup-token" content="${TOKEN_B}"></head></html>`),
    );
    const rejectedUrls = [
      '/\\evil.example/cup.html',
      '\\/evil.example/cup.html',
      '\\\\evil.example/cup.html',
      '/\t/evil.example/cup.html',
      '/\n/evil.example/cup.html',
      '\t//evil.example/cup.html',
      '//evil.example/cup.html',
      'https://evil.example/cup.html',
      '/cup.html\u0000',
    ];
    for (const url of rejectedUrls) {
      await expect(
        fetchCupSessionToken({ url, fetchImpl: fetchMock as unknown as typeof fetch }),
      ).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Đường dẫn cùng nguồn hợp lệ vẫn qua bình thường
    const okToken = await fetchCupSessionToken({
      url: '/cup.html?profile=pi',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(okToken).toBe(TOKEN_B);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('LC09 [an ninh]: onTransportReplaced ném lỗi không làm kẹt attemptInFlight và vẫn nối lại được lượt kế tiếp', async () => {
    const t0 = new LeakyFakeTransport(TOKEN_A);
    const created: LeakyFakeTransport[] = [];
    const onConnected = vi.fn();
    const onConnectFailed = vi.fn();
    let replaceCalls = 0;
    const onTransportReplaced = vi.fn(() => {
      replaceCalls += 1;
      if (replaceCalls === 1) {
        throw new Error('hook onTransportReplaced lỗi tạm thời');
      }
    });
    const refreshToken = vi.fn().mockResolvedValue(TOKEN_B);

    const ctrl = createCupBridgeReconnectController({
      initialTransport: t0,
      initialToken: TOKEN_A,
      autoReconnect: true,
      createTransport: (tok) => {
        const next = new LeakyFakeTransport(tok);
        created.push(next);
        return next;
      },
      refreshToken,
      fastBackoffMs: [100, 200, 400],
      slowBackoffMs: 2000,
      onEnvelope: vi.fn(),
      onControl: vi.fn(),
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onConnectFailed,
      onConnected,
      onTransportReplaced,
    });

    await ctrl.start();
    expect(onConnected).toHaveBeenCalledTimes(1);

    // Bridge khởi động lại đổi token -> lượt đầu thử token cũ thất bại để bật needsTokenRefresh
    t0.connectBehavior = 'reject';
    t0.emitState('disconnected');
    await vi.advanceTimersByTimeAsync(100);
    expect(onConnectFailed).toHaveBeenCalledTimes(1);

    // Lượt 2 làm mới token, onTransportReplaced ném lỗi: KHÔNG được kẹt attemptInFlight, phải hẹn lượt 3
    await vi.advanceTimersByTimeAsync(200);
    expect(onTransportReplaced).toHaveBeenCalledTimes(1);
    expect(onConnectFailed).toHaveBeenCalledTimes(2);
    expect(ctrl.isRetryScheduled()).toBe(true);

    // Lượt 3 chạy tiếp và kết nối thành công
    await vi.advanceTimersByTimeAsync(400);
    expect(onTransportReplaced).toHaveBeenCalledTimes(2);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(ctrl.isRetryScheduled()).toBe(false);
    expect(created).toHaveLength(2);
    ctrl.dispose();
  });

  it('LD28-03: fetchCupSessionToken hết hạn khi fetch/stream treo và không làm kẹt vòng reconnect (attemptInFlight)', async () => {
    // 1. fetch treo vô hạn (half-open TCP) -> phải tự hết hạn, không treo mãi
    let receivedSignal: AbortSignal | undefined;
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;

    const pendingFetch = fetchCupSessionToken({
      fetchImpl: hangingFetch,
      url: '/cup.html',
    });
    const fetchRejection = pendingFetch.then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(receivedSignal?.aborted).toBe(true);
    const errMsg = await fetchRejection;
    expect(errMsg).toMatch(/quá thời gian|timeout/i);

    // 2. stream reader.read() treo giữa chừng -> cũng phải tự hết hạn và huỷ reader
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const hangingStreamFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      redirected: false,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
          cancel: cancelSpy,
          releaseLock: vi.fn(),
        }),
      },
    })) as unknown as typeof fetch;

    const pendingStream = fetchCupSessionToken({
      fetchImpl: hangingStreamFetch,
      url: '/cup.html',
    });
    const streamRejection = pendingStream.then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(cancelSpy).toHaveBeenCalled();
    expect(await streamRejection).toMatch(/quá thời gian|timeout/i);

    // 3. Trong controller: lượt refreshToken treo không làm kẹt attemptInFlight, tự hẹn lại và nối thành công lượt kế
    const t0 = new LeakyFakeTransport(TOKEN_A);
    const created: LeakyFakeTransport[] = [];
    const onConnected = vi.fn();
    const onWarn = vi.fn();
    let refreshAttempt = 0;
    const htmlWithTokenB = `<html><head><meta name="liva-cup-token" content="${TOKEN_B}"></head></html>`;
    const flakyFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      refreshAttempt += 1;
      if (refreshAttempt === 1) {
        void init;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(
        new Response(htmlWithTokenB, { status: 200, headers: { 'content-type': 'text/html' } }),
      );
    }) as unknown as typeof fetch;

    const ctrl = createCupBridgeReconnectController({
      initialTransport: t0,
      initialToken: TOKEN_A,
      autoReconnect: true,
      createTransport: (tok) => {
        const next = new LeakyFakeTransport(tok);
        created.push(next);
        return next;
      },
      refreshToken: (signal) => fetchCupSessionToken({ fetchImpl: flakyFetch, signal }),
      fastBackoffMs: [100, 200, 300],
      slowBackoffMs: 2000,
      onEnvelope: vi.fn(),
      onControl: vi.fn(),
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onWarn,
      onConnected,
    });

    await ctrl.start();
    t0.connectBehavior = 'reject';
    t0.emitState('disconnected');
    // Lượt 1 thất bại bằng token cũ -> bật needsTokenRefresh
    await vi.advanceTimersByTimeAsync(100);
    // Lượt 2 gọi refreshToken bị treo -> hết timeout (10s) tự thoát attemptInFlight và hẹn lại lượt 3 (+300ms)
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(ctrl.isRetryScheduled()).toBe(true);

    // Lượt 3 làm mới thành công TOKEN_B và kết nối lại
    await vi.advanceTimersByTimeAsync(300);
    expect(created).toHaveLength(1);
    expect(created[0].token).toBe(TOKEN_B);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(ctrl.isRetryScheduled()).toBe(false);
    ctrl.dispose();
  });
});
