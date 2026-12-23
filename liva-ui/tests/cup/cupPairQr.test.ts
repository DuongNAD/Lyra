import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { encodeQrMatrix } from '../../src/utils/qrSvg';
import {
  clampPairingArmTtlMs,
  clampPairingCameraTtlMs,
  evaluatePairingCameraGate,
  isPairingCameraCloseReason,
  isPairingCameraSource,
  MAX_PAIRING_CAMERA_TTL_MS,
  normalizePairingCode,
  normalizePairingFingerprint,
  normalizePairingHost,
  PAIRING_ARM_MAX_TTL_MS,
  parsePairingPort,
  parsePairingQrUri,
  redactPairingSecrets,
} from '../../src/cup/cupPairQr';
import {
  bindQrScanWorkerGlobal,
  createQrScanMessageHandler,
  loadJsQrDecoder,
  type QrScanWorkerInMessage,
  type QrScanWorkerOutMessage,
} from '../../src/workers/qrScanWorker';
import {
  CupQrScannerController,
  type CupQrScannerLike,
  type CupQrScannerOptions,
  type CupQrScannerSnapshot,
  type QrWorkerLike,
} from '../../src/cup/cupQrScanner';
import {
  assertCupControlOutboundValid,
  isCupControlInbound,
  MockCupTransport,
} from '../../src/cup/CupTransport';
import CupApp from '../../src/cup/CupApp.vue';
import { logger } from '../../src/utils/logger';

const VALID_FP = 'A1B2C3D4'.repeat(8);
const VALID_FP_LOWER = VALID_FP.toLowerCase();
const SAMPLE_PIN = '748291';
const SAMPLE_PIN_HYPHEN = '748-291';
const VALID_URI = `liva-pair://v1?host=192.168.1.25&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`;

function renderQrMatrixToRgba(text: string, scale = 4, quietZone = 4): {
  buffer: ArrayBuffer;
  width: number;
  height: number;
} {
  const { size, modules } = encodeQrMatrix(text);
  const fullModules = size + quietZone * 2;
  const dim = fullModules * scale;
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  rgba.fill(255);

  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!modules[r * size + c]) continue;
      const startY = (r + quietZone) * scale;
      const startX = (c + quietZone) * scale;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = ((startY + dy) * dim + (startX + dx)) * 4;
          rgba[offset] = 0;
          rgba[offset + 1] = 0;
          rgba[offset + 2] = 0;
          rgba[offset + 3] = 255;
        }
      }
    }
  }
  return { buffer: rgba.buffer, width: dim, height: dim };
}

function createFakeStream(): { stream: MediaStream; stopSpy: ReturnType<typeof vi.fn> } {
  const stopSpy = vi.fn();
  const track = { stop: stopSpy } as unknown as MediaStreamTrack;
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, stopSpy };
}

function createMockWorker(): QrWorkerLike & {
  postMessageSpy: ReturnType<typeof vi.fn>;
  terminateSpy: ReturnType<typeof vi.fn>;
  emitMessage: (msg: QrScanWorkerOutMessage) => void;
  emitError: () => void;
} {
  const postMessageSpy = vi.fn();
  const terminateSpy = vi.fn();
  const worker: QrWorkerLike & {
    postMessageSpy: ReturnType<typeof vi.fn>;
    terminateSpy: ReturnType<typeof vi.fn>;
    emitMessage: (msg: QrScanWorkerOutMessage) => void;
    emitError: () => void;
  } = {
    onmessage: null,
    onerror: null,
    postMessageSpy,
    terminateSpy,
    postMessage(message: QrScanWorkerInMessage, transfer?: Transferable[]) {
      postMessageSpy(message, transfer);
    },
    terminate() {
      terminateSpy();
    },
    emitMessage(msg: QrScanWorkerOutMessage) {
      worker.onmessage?.({ data: msg } as MessageEvent<QrScanWorkerOutMessage>);
    },
    emitError() {
      worker.onerror?.(new Event('error'));
    },
  };
  return worker;
}

const CupAppStubs = {
  VRMEngine: { template: '<div data-testid="vrm-stub" />' },
  CupStageBackdrop: { template: '<div data-testid="stage-stub" />' },
};

describe('K251 cupPairQr.ts — kiểm định URI, chốt fail-closed và che bí mật', () => {
  it('phân tích hợp lệ URI chuẩn XXXXXX và XXX-XXX, chuẩn hoá fp về chữ thường', () => {
    const res1 = parsePairingQrUri(VALID_URI);
    expect(res1).toEqual({
      ok: true,
      value: {
        host: '192.168.1.25',
        port: 9443,
        serverFp: VALID_FP_LOWER,
        code: SAMPLE_PIN,
      },
    });

    const uriHyphen = `LIVA-PAIR://v1/?host=lyra-pc.local&port=1&fp=${VALID_FP_LOWER}&code=${SAMPLE_PIN_HYPHEN}`;
    const res2 = parsePairingQrUri(uriHyphen);
    expect(res2).toEqual({
      ok: true,
      value: {
        host: 'lyra-pc.local',
        port: 1,
        serverFp: VALID_FP_LOWER,
        code: SAMPLE_PIN,
      },
    });

    expect(parsePairingPort(65535)).toBe(65535);
    expect(parsePairingPort(0)).toBeNull();
    expect(parsePairingPort(65536)).toBeNull();
    expect(parsePairingPort('9443')).toBe(9443);
    expect(parsePairingPort({} as unknown as string)).toBeNull();
    expect(normalizePairingHost(null as unknown as string)).toBeNull();
    expect(normalizePairingFingerprint(null as unknown as string)).toBeNull();
    expect(normalizePairingCode(null as unknown as string)).toBeNull();
  });

  it('LD28-02: chấp nhận IPv6 có/không ngoặc vuông nhưng trả địa chỉ không ngoặc để bridge IpAddr parse được, từ chối giả mạo host:port', () => {
    expect(normalizePairingHost('[::1]')).toBe('::1');
    expect(normalizePairingHost('[fe80::1]')).toBe('fe80::1');
    expect(normalizePairingHost('[2001:db8::1]')).toBe('2001:db8::1');
    expect(normalizePairingHost('::1')).toBe('::1');
    expect(normalizePairingHost('fd00::1')).toBe('fd00::1');
    expect(normalizePairingHost('[fd00::1]')).toBe('fd00::1');

    const ipv6Uri = `liva-pair://v1?host=[fd00::1]&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`;
    const parsedIpv6 = parsePairingQrUri(ipv6Uri);
    expect(parsedIpv6).toEqual({
      ok: true,
      value: {
        host: 'fd00::1',
        port: 9443,
        serverFp: VALID_FP_LOWER,
        code: SAMPLE_PIN,
      },
    });
    if (parsedIpv6.ok) {
      expect(isIP(parsedIpv6.value.host)).toBe(6);
      expect(parsedIpv6.value.host).not.toContain('[');
      expect(parsedIpv6.value.host).not.toContain(']');
    }

    // Từ chối mọi chuỗi host:port giả mạo hoặc IPv6 sai cú pháp
    expect(normalizePairingHost('192.168.1.25:9999')).toBeNull();
    expect(normalizePairingHost('evil.local:80')).toBeNull();
    expect(normalizePairingHost('[::1]:9443')).toBeNull();
    expect(normalizePairingHost('[not-ipv6]')).toBeNull();
    expect(normalizePairingHost('[:::1]')).toBeNull();
    expect(normalizePairingHost('[::1')).toBeNull();
    expect(normalizePairingHost('::1]')).toBeNull();
  });

  it('từ chối mọi URI sai định dạng mà không phản hồi mã PIN hay chuỗi URI thô', () => {
    const badCases: Array<[unknown, string]> = [
      [null, 'empty'],
      ['   ', 'empty'],
      [`liva-pair://v1?host=${'a'.repeat(520)}`, 'too_long'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}\n`, 'invalid_uri'],
      ['plain-text-without-scheme', 'unsupported_scheme'],
      [`https://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'unsupported_scheme'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}#frag`, 'invalid_uri'],
      ['liva-pair://v1', 'invalid_uri'],
      [`liva-pair://user@v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_uri'],
      [`liva-pair://v2?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'unsupported_version'],
      ['liva-pair://v1?', 'invalid_uri'],
      [`liva-pair://v1?host=192.168.1.1&&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_uri'],
      [`liva-pair://v1?host&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_uri'],
      [`liva-pair://v1?host=%ZZ&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_uri'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}&extra=1`, 'unexpected_param'],
      [`liva-pair://v1?host=192.168.1.1&host=10.0.0.1&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_uri'],
      [`liva-pair://v1?port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'missing_host'],
      [`liva-pair://v1?host=-bad..host&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_host'],
      [`liva-pair://v1?host=bad!host&port=9443&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_host'],
      [`liva-pair://v1?host=192.168.1.1&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'missing_port'],
      [`liva-pair://v1?host=192.168.1.1&port=70000&fp=${VALID_FP}&code=${SAMPLE_PIN}`, 'invalid_port'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&code=${SAMPLE_PIN}`, 'missing_fp'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=deadbeef&code=${SAMPLE_PIN}`, 'invalid_fp'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}`, 'missing_code'],
      [`liva-pair://v1?host=192.168.1.1&port=9443&fp=${VALID_FP}&code=12ab56`, 'invalid_code'],
    ];

    for (const [input, expectedCode] of badCases) {
      const res = parsePairingQrUri(input as string);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe(expectedCode);
        expect(res.errorCode).not.toContain(SAMPLE_PIN);
        expect(res.errorCode).not.toContain('liva-pair://');
      }
    }
  });

  it('kẹp cứng TTL <= 120s, kiểm chốt fail-closed và che sạch PIN/URI trong redactPairingSecrets', () => {
    expect(clampPairingCameraTtlMs(240_000)).toBe(MAX_PAIRING_CAMERA_TTL_MS);
    expect(clampPairingCameraTtlMs(45_000.9)).toBe(45_000);
    expect(clampPairingCameraTtlMs(0)).toBe(0);
    expect(clampPairingCameraTtlMs(-5)).toBe(0);
    expect(clampPairingCameraTtlMs(Number.NaN)).toBe(0);

    expect(clampPairingArmTtlMs(30_000)).toBe(PAIRING_ARM_MAX_TTL_MS);
    expect(clampPairingArmTtlMs(5_000)).toBe(5_000);
    expect(clampPairingArmTtlMs(0)).toBe(0);

    expect(isPairingCameraSource('wake_double_clap')).toBe(true);
    expect(isPairingCameraSource('wrist_button')).toBe(true);
    expect(isPairingCameraSource('remote_lan')).toBe(false);

    for (const reason of ['timeout', 'paired', 'mic_muted', 'cancelled', 'unarmed']) {
      expect(isPairingCameraCloseReason(reason)).toBe(true);
    }
    expect(isPairingCameraCloseReason('unknown')).toBe(false);

    expect(
      evaluatePairingCameraGate({
        connectionState: 'unpaired',
        paired: false,
        micMuted: false,
        shutterClosed: false,
        ttlMs: 180_000,
      }),
    ).toEqual({ allowed: true, ttlMs: 120_000 });

    expect(
      evaluatePairingCameraGate({
        connectionState: 'unpaired',
        paired: true,
        micMuted: false,
        shutterClosed: false,
        ttlMs: 60_000,
      }),
    ).toEqual({ allowed: false, reason: 'already_paired' });

    expect(
      evaluatePairingCameraGate({
        connectionState: 'connected',
        paired: false,
        micMuted: false,
        shutterClosed: false,
        ttlMs: 60_000,
      }),
    ).toEqual({ allowed: false, reason: 'not_unpaired' });

    expect(
      evaluatePairingCameraGate({
        connectionState: 'unpaired',
        paired: false,
        micMuted: true,
        shutterClosed: false,
        ttlMs: 60_000,
      }),
    ).toEqual({ allowed: false, reason: 'mic_muted' });

    expect(
      evaluatePairingCameraGate({
        connectionState: 'unpaired',
        paired: false,
        micMuted: false,
        shutterClosed: true,
        ttlMs: 60_000,
      }),
    ).toEqual({ allowed: false, reason: 'shutter_closed' });

    expect(
      evaluatePairingCameraGate({
        connectionState: 'unpaired',
        paired: false,
        micMuted: false,
        shutterClosed: false,
        ttlMs: 0,
      }),
    ).toEqual({ allowed: false, reason: 'invalid_ttl' });

    const redacted = redactPairingSecrets(
      `ERR ${VALID_URI} pin=${SAMPLE_PIN} alt=${SAMPLE_PIN_HYPHEN} code=111-222`,
      [SAMPLE_PIN, '111-222', null, 'ab'],
    );
    expect(redacted).not.toContain(SAMPLE_PIN);
    expect(redacted).not.toContain(SAMPLE_PIN_HYPHEN);
    expect(redacted).not.toContain('111222');
    expect(redacted).not.toContain('111-222');
    expect(redacted).not.toContain('liva-pair://');
  });
});

describe('K251 qrScanWorker.ts — giải mã QR thật từ qrSvg.ts bằng jsqr tải lười', () => {
  it('giải mã chính xác round-trip mã QR liva-pair://v1 sinh bởi qrSvg.ts', async () => {
    const sent: QrScanWorkerOutMessage[] = [];
    const closeSpy = vi.fn();
    const handler = createQrScanMessageHandler({
      postMessage: (msg) => sent.push(msg),
      close: closeSpy,
    });

    const frame = renderQrMatrixToRgba(VALID_URI, 4, 4);
    await handler({
      data: {
        type: 'SCAN_FRAME',
        frameId: 1,
        buffer: frame.buffer,
        width: frame.width,
        height: frame.height,
      },
    } as MessageEvent<QrScanWorkerInMessage>);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ type: 'QR_RESULT', frameId: 1, raw: VALID_URI });

    const parsed = parsePairingQrUri((sent[0] as { raw: string }).raw);
    expect(parsed).toEqual({
      ok: true,
      value: {
        host: '192.168.1.25',
        port: 9443,
        serverFp: VALID_FP_LOWER,
        code: SAMPLE_PIN,
      },
    });

    // Khung trắng không chứa QR trả raw: null
    const blank = new Uint8ClampedArray(32 * 32 * 4).fill(255);
    await handler({
      data: { type: 'SCAN_FRAME', frameId: 2, buffer: blank.buffer, width: 32, height: 32 },
    } as MessageEvent<QrScanWorkerInMessage>);
    expect(sent[1]).toEqual({ type: 'QR_RESULT', frameId: 2, raw: null });

    // DISPOSE gọi close() và chặn các tin nhắn về sau
    await handler({ data: { type: 'DISPOSE' } } as MessageEvent<QrScanWorkerInMessage>);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    await handler({
      data: { type: 'SCAN_FRAME', frameId: 3, buffer: new ArrayBuffer(16), width: 2, height: 2 },
    } as MessageEvent<QrScanWorkerInMessage>);
    expect(sent).toHaveLength(2);
  });

  it('xử lý các nhánh lỗi invalid_frame, decoder_unavailable, decode_failed và loadJsQrDecoder', async () => {
    const decoder = await loadJsQrDecoder();
    expect(typeof decoder).toBe('function');

    const sent: QrScanWorkerOutMessage[] = [];
    const handlerFailLoad = createQrScanMessageHandler(
      { postMessage: (msg) => sent.push(msg), close: vi.fn() },
      { loadDecoder: () => Promise.reject(new Error('load_err')) },
    );

    await handlerFailLoad({
      data: { type: 'SCAN_FRAME', frameId: 1, buffer: new ArrayBuffer(4), width: 10, height: 10 },
    } as MessageEvent<QrScanWorkerInMessage>);
    expect(sent[0]).toEqual({ type: 'QR_ERROR', frameId: 1, code: 'invalid_frame' });

    await handlerFailLoad({
      data: { type: 'SCAN_FRAME', frameId: 2, buffer: new ArrayBuffer(16), width: 2, height: 2 },
    } as MessageEvent<QrScanWorkerInMessage>);
    expect(sent[1]).toEqual({ type: 'QR_ERROR', frameId: 2, code: 'decoder_unavailable' });

    const handlerThrow = createQrScanMessageHandler(
      { postMessage: (msg) => sent.push(msg), close: vi.fn() },
      {
        loadDecoder: async () => () => {
          throw new Error('decode_boom');
        },
      },
    );
    await handlerThrow({
      data: { type: 'SCAN_FRAME', frameId: 3, buffer: new ArrayBuffer(16), width: 2, height: 2 },
    } as MessageEvent<QrScanWorkerInMessage>);
    expect(sent[2]).toEqual({ type: 'QR_ERROR', frameId: 3, code: 'decode_failed' });

    // Bỏ qua thông điệp rỗng hoặc loại không xác định
    await handlerThrow({ data: null } as unknown as MessageEvent<QrScanWorkerInMessage>);
    await handlerThrow({ data: { type: 'UNKNOWN' } } as unknown as MessageEvent<QrScanWorkerInMessage>);
    expect(sent).toHaveLength(3);

    // bindQrScanWorkerGlobal: trả false ngoài WorkerGlobalScope và gắn onmessage đúng trong Worker scope giả
    expect(bindQrScanWorkerGlobal({})).toBe(false);
    const posted: QrScanWorkerOutMessage[] = [];
    const closed = vi.fn();
    const fakeScope = {
      WorkerGlobalScope: class {},
      onmessage: null as ((e: MessageEvent<QrScanWorkerInMessage>) => void) | null,
      postMessage(msg: QrScanWorkerOutMessage) {
        posted.push(msg);
      },
      close() {
        closed();
      },
    };
    expect(
      bindQrScanWorkerGlobal(fakeScope, {
        loadDecoder: async () => () => ({ data: VALID_URI }),
      }),
    ).toBe(true);
    fakeScope.onmessage?.({
      data: { type: 'SCAN_FRAME', frameId: 9, buffer: new ArrayBuffer(16), width: 2, height: 2 },
    } as MessageEvent<QrScanWorkerInMessage>);
    await Promise.resolve();
    await Promise.resolve();
    expect(posted).toEqual([{ type: 'QR_RESULT', frameId: 9, raw: VALID_URI }]);
    fakeScope.onmessage?.({ data: { type: 'DISPOSE' } } as MessageEvent<QrScanWorkerInMessage>);
    await Promise.resolve();
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe('K251 CupQrScannerController — vòng đời camera fail-closed', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tắt cứng mặc định, dừng track + worker TRƯỚC onPairingQr khi bắt được QR hợp lệ', async () => {
    const { stream, stopSpy } = createFakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    const worker = createMockWorker();
    const workerFactory = vi.fn(() => worker);
    const callOrder: string[] = [];

    stopSpy.mockImplementation(() => callOrder.push('track.stop'));
    worker.terminateSpy.mockImplementation(() => callOrder.push('worker.terminate'));

    const onPairingQr = vi.fn(() => callOrder.push('onPairingQr'));
    const onInvalidQr = vi.fn();

    const scanner = new CupQrScannerController({
      onPairingQr,
      onInvalidQr,
      getUserMedia,
      workerFactory,
      captureFrame: () => ({ buffer: new ArrayBuffer(16), width: 2, height: 2 }),
      createVideoElement: () => ({ play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() } as unknown as HTMLVideoElement),
    });

    // Mặc định 0 gọi getUserMedia, 0 tạo Worker
    expect(scanner.getSnapshot().active).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(workerFactory).not.toHaveBeenCalled();

    const opened = await scanner.open({ ttlMs: 300_000, source: 'wake_double_clap' });
    expect(opened).toBe(true);
    expect(scanner.getSnapshot().totalMs).toBe(MAX_PAIRING_CAMERA_TTL_MS);
    expect(getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({ audio: false }),
    );
    expect(worker.postMessageSpy).toHaveBeenCalledTimes(1);

    // QR rác không đóng camera và báo onInvalidQr
    worker.emitMessage({ type: 'QR_RESULT', frameId: 1, raw: 'https://example.com' });
    expect(onInvalidQr).toHaveBeenCalledWith('unsupported_scheme');
    expect(scanner.getSnapshot().active).toBe(true);

    // QR hợp lệ -> tắt camera & terminate worker TRƯỚC khi gọi onPairingQr
    worker.emitMessage({ type: 'QR_RESULT', frameId: 2, raw: VALID_URI });
    expect(scanner.getSnapshot().active).toBe(false);
    expect(onPairingQr).toHaveBeenCalledWith({
      host: '192.168.1.25',
      port: 9443,
      serverFp: VALID_FP_LOWER,
      code: SAMPLE_PIN,
    });
    expect(callOrder.indexOf('track.stop')).toBeLessThan(callOrder.indexOf('onPairingQr'));
    expect(callOrder.indexOf('worker.terminate')).toBeLessThan(callOrder.indexOf('onPairingQr'));
  });

  it('tự tắt sau 120s timeout, chống race khi stop() lúc getUserMedia đang chờ, và báo no_camera', async () => {
    let nowMs = 1_000;
    const { stream, stopSpy } = createFakeStream();
    const worker = createMockWorker();
    const onTimeout = vi.fn();
    const onError = vi.fn();

    const scanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onTimeout,
      onError,
      now: () => nowMs,
      getUserMedia: vi.fn().mockResolvedValue(stream),
      workerFactory: () => worker,
      captureFrame: () => null,
      createVideoElement: () => ({ play: vi.fn().mockRejectedValue(new Error('autoplay')), pause: vi.fn() } as unknown as HTMLVideoElement),
    });

    expect(await scanner.open({ ttlMs: 0, source: 'wake_double_clap' })).toBe(false);

    expect(await scanner.open({ ttlMs: 2_000, source: 'wrist_button' })).toBe(true);
    worker.emitMessage({ type: 'QR_ERROR', frameId: 1, code: 'decode_failed' });
    expect(onError).toHaveBeenCalledWith('decode_failed');
    worker.emitError();
    expect(onError).toHaveBeenCalledWith('worker_runtime_error');

    nowMs += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(scanner.getSnapshot().remainingMs).toBeLessThanOrEqual(1_000);

    nowMs += 1_100;
    vi.advanceTimersByTime(1_100);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(scanner.getSnapshot().active).toBe(false);

    // Race guard: stop() trước khi getUserMedia resolve -> tự gọi track.stop() ngay khi stream về
    let resolveDelayed!: (s: MediaStream) => void;
    const delayed = new Promise<MediaStream>((resolvePromise) => {
      resolveDelayed = resolvePromise;
    });
    const delayedPair = createFakeStream();
    const raceScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      getUserMedia: () => delayed,
      workerFactory: () => createMockWorker(),
    });
    const openPromise = raceScanner.open({ ttlMs: 10_000, source: 'wake_double_clap' });
    raceScanner.stop('cancelled');
    resolveDelayed(delayedPair.stream);
    expect(await openPromise).toBe(false);
    expect(delayedPair.stopSpy).toHaveBeenCalledTimes(1);
    expect(raceScanner.getSnapshot().active).toBe(false);

    // Không có camera -> phase no_camera + onCameraUnavailable
    const onCameraUnavailable = vi.fn();
    const noCamErr = new Error('no cam');
    noCamErr.name = 'NotFoundError';
    const noCamScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onCameraUnavailable,
      getUserMedia: () => Promise.reject(noCamErr),
    });
    expect(await noCamScanner.open({ ttlMs: 10_000, source: 'wake_double_clap' })).toBe(false);
    expect(noCamScanner.getSnapshot().phase).toBe('no_camera');
    expect(onCameraUnavailable).toHaveBeenCalledWith('NotFoundError');

    // Lỗi quyền -> phase error + onError
    const permErr = new Error('denied');
    permErr.name = 'NotAllowedError';
    const permOnError = vi.fn();
    const permScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onError: permOnError,
      getUserMedia: () => Promise.reject(permErr),
    });
    expect(await permScanner.open({ ttlMs: 10_000, source: 'wake_double_clap' })).toBe(false);
    expect(permScanner.getSnapshot().phase).toBe('error');
    expect(permOnError).toHaveBeenCalledWith('NotAllowedError');

    // Lỗi khởi tạo Worker -> giải phóng stream ngay + báo worker_init_failed
    const wfStream = createFakeStream();
    const wfOnError = vi.fn();
    const wfScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onError: wfOnError,
      getUserMedia: () => Promise.resolve(wfStream.stream),
      workerFactory: () => {
        throw new Error('worker_boom');
      },
      createVideoElement: () => ({ play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() } as unknown as HTMLVideoElement),
    });
    expect(await wfScanner.open({ ttlMs: 10_000, source: 'wake_double_clap' })).toBe(false);
    expect(wfStream.stopSpy).toHaveBeenCalledTimes(1);
    expect(wfOnError).toHaveBeenCalledWith('worker_init_failed');
    wfScanner.dispose();
  });

  it('LD28-04: deadlineTimer bao phủ getUserMedia/video.play() và watchdog tự giải kẹt workerInFlight', async () => {
    // 1. getUserMedia treo vĩnh viễn -> phải hết hạn đúng ttlMs, không kẹt ở phase 'opening'
    const onTimeoutGum = vi.fn();
    let resolveLateStream!: (s: MediaStream) => void;
    const lateStream = createFakeStream();
    const gumHangingScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onTimeout: onTimeoutGum,
      getUserMedia: () =>
        new Promise<MediaStream>((resolvePromise) => {
          resolveLateStream = resolvePromise;
        }),
      workerFactory: () => createMockWorker(),
    });

    const gumOpenPromise = gumHangingScanner.open({ ttlMs: 1_000, source: 'wake_double_clap' });
    expect(gumHangingScanner.getSnapshot().phase).toBe('opening');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onTimeoutGum).toHaveBeenCalledTimes(1);
    expect(gumHangingScanner.getSnapshot().phase).toBe('idle');
    expect(gumHangingScanner.getSnapshot().active).toBe(false);
    expect(await gumOpenPromise).toBe(false);
    // Nếu driver trả stream muộn sau timeout, track vẫn phải bị dừng ngay (fail-closed)
    resolveLateStream(lateStream.stream);
    await Promise.resolve();
    expect(lateStream.stopSpy).toHaveBeenCalledTimes(1);

    // 2. video.play() treo vĩnh viễn -> hết hạn đúng ttlMs và giải phóng stream
    const onTimeoutPlay = vi.fn();
    const playStream = createFakeStream();
    const playHangingScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onTimeout: onTimeoutPlay,
      getUserMedia: () => Promise.resolve(playStream.stream),
      createVideoElement: () =>
        ({
          play: () => new Promise<void>(() => {}),
          pause: vi.fn(),
        }) as unknown as HTMLVideoElement,
      workerFactory: () => createMockWorker(),
    });

    const playOpenPromise = playHangingScanner.open({ ttlMs: 1_000, source: 'wrist_button' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onTimeoutPlay).toHaveBeenCalledTimes(1);
    expect(playStream.stopSpy).toHaveBeenCalledTimes(1);
    expect(playHangingScanner.getSnapshot().phase).toBe('idle');
    expect(await playOpenPromise).toBe(false);

    // 3. Worker treo im lặng trên khung 1 (không onmessage/onerror) -> watchdog phải giải kẹt để bơm khung 2
    const stalledStream = createFakeStream();
    const stalledWorker = createMockWorker();
    const watchdogScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      getUserMedia: () => Promise.resolve(stalledStream.stream),
      workerFactory: () => stalledWorker,
      captureFrame: () => ({ buffer: new ArrayBuffer(16), width: 2, height: 2 }),
      createVideoElement: () =>
        ({ play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() }) as unknown as HTMLVideoElement,
      scanIntervalMs: 250,
    });

    expect(await watchdogScanner.open({ ttlMs: 15_000, source: 'wake_double_clap' })).toBe(true);
    expect(stalledWorker.postMessageSpy).toHaveBeenCalledTimes(1);
    // Worker im lặng không phản hồi -> sau watchdog (2s) + nhịp quét (250ms) phải gửi tiếp khung mới
    await vi.advanceTimersByTimeAsync(2_500);
    expect(stalledWorker.postMessageSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    watchdogScanner.dispose();
  });

  it('phủ đường mặc định captureVideoFrame, defaultGetUserMedia, defaultWorkerFactory, in-flight throttle và cleanup khi throw', async () => {
    const drawImage = vi.fn();
    const clearRect = vi.fn();
    const getImageData = vi.fn(() => ({
      data: new Uint8ClampedArray(16).fill(128),
    }));
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
      clearRect,
      getImageData,
    } as unknown as CanvasRenderingContext2D);

    const stopThrow = vi.fn(() => {
      throw new Error('track_err');
    });
    const stream = { getTracks: () => [{ stop: stopThrow }] } as unknown as MediaStream;
    const prevMediaDevices = navigator.mediaDevices;
    const gumSpy = vi.fn().mockResolvedValue(stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: gumSpy },
    });

    const createdWorkers: Array<ReturnType<typeof createMockWorker>> = [];
    const prevWorker = globalThis.Worker;
    globalThis.Worker = vi.fn(function MockWorkerCtor() {
      const w = createMockWorker();
      createdWorkers.push(w);
      return w;
    }) as unknown as typeof Worker;

    const scanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      createVideoElement: () =>
        ({
          videoWidth: 640,
          videoHeight: 480,
          play: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(() => {
            throw new Error('pause_err');
          }),
        }) as unknown as HTMLVideoElement,
    });

    expect(await scanner.open({ ttlMs: 10_000, source: 'wake_double_clap' })).toBe(true);
    expect(gumSpy).toHaveBeenCalledTimes(1);
    expect(createdWorkers).toHaveLength(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(createdWorkers[0].postMessageSpy).toHaveBeenCalledTimes(1);

    // Khi worker còn đang bận (chưa trả lời), tick 250ms kế tiếp KHÔNG gửi chồng khung
    vi.advanceTimersByTime(250);
    expect(createdWorkers[0].postMessageSpy).toHaveBeenCalledTimes(1);

    // Worker trả lời null -> gỡ inFlight, tick kế tiếp postMessage lỗi cũng không làm kẹt cờ
    createdWorkers[0].emitMessage({ type: 'QR_RESULT', frameId: 1, raw: null });
    createdWorkers[0].postMessageSpy.mockImplementationOnce(() => {
      throw new Error('post_err');
    });
    vi.advanceTimersByTime(250);
    expect(createdWorkers[0].postMessageSpy).toHaveBeenCalledTimes(2);

    // stop() dọn canvas + worker (kể cả khi postMessage/terminate throw) và idempotent lần 2
    createdWorkers[0].postMessageSpy.mockImplementation(() => {
      throw new Error('dispose_err');
    });
    createdWorkers[0].terminateSpy.mockImplementation(() => {
      throw new Error('term_err');
    });
    scanner.stop('done');
    scanner.stop('done_again');
    expect(clearRect).toHaveBeenCalled();

    // Không có navigator.mediaDevices -> báo NotFoundError / no_camera
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
    const noDevCb = vi.fn();
    const noDevScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onCameraUnavailable: noDevCb,
    });
    expect(await noDevScanner.open({ ttlMs: 5_000, source: 'wake_double_clap' })).toBe(false);
    expect(noDevCb).toHaveBeenCalledWith('NotFoundError');

    // Race khi stop() xảy ra trong lúc video.play() đang chờ
    let resolvePlay!: () => void;
    const playPair = createFakeStream();
    const playRaceScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      getUserMedia: () => Promise.resolve(playPair.stream),
      workerFactory: () => createMockWorker(),
      createVideoElement: () =>
        ({
          videoWidth: 0,
          videoHeight: 0,
          play: () =>
            new Promise<void>((r) => {
              resolvePlay = r;
            }),
          pause: vi.fn(),
        }) as unknown as HTMLVideoElement,
    });
    const p = playRaceScanner.open({ ttlMs: 5_000, source: 'wake_double_clap' });
    await Promise.resolve();
    playRaceScanner.stop('cancelled_mid_play');
    resolvePlay();
    expect(await p).toBe(false);
    expect(playPair.stopSpy).toHaveBeenCalledTimes(1);

    // Đồng hồ đã quá deadline ngay khi hoàn tất mở -> tự timeout ngay lập tức
    let clock = 1_000;
    const onExpired = vi.fn();
    const expiredPair = createFakeStream();
    const expiredScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onTimeout: onExpired,
      now: () => {
        clock += 5_000;
        return clock;
      },
      getUserMedia: () => Promise.resolve(expiredPair.stream),
      workerFactory: () => createMockWorker(),
      createVideoElement: () =>
        ({ videoWidth: 0, videoHeight: 0, play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() }) as unknown as HTMLVideoElement,
    });
    expect(await expiredScanner.open({ ttlMs: 1_000, source: 'wake_double_clap' })).toBe(false);
    expect(onExpired).toHaveBeenCalledTimes(1);

    // Canvas getContext trả null -> captureVideoFrame trả null an toàn (không ném lỗi)
    ctxSpy.mockReturnValue(null);
    const nullCtxPair = createFakeStream();
    const nullCtxWorker = createMockWorker();
    const nullCtxScanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      getUserMedia: () => Promise.resolve(nullCtxPair.stream),
      workerFactory: () => nullCtxWorker,
      createVideoElement: () =>
        ({
          videoWidth: 320,
          videoHeight: 240,
          play: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
        }) as unknown as HTMLVideoElement,
    });
    expect(await nullCtxScanner.open({ ttlMs: 5_000, source: 'wake_double_clap' })).toBe(true);
    expect(nullCtxWorker.postMessageSpy).not.toHaveBeenCalled();
    nullCtxScanner.dispose();

    globalThis.Worker = prevWorker;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: prevMediaDevices,
    });
    ctxSpy.mockRestore();
  });
});

describe('K251 CupTransport — hợp đồng sự kiện JSON khớp PR 1 Rust', () => {
  it('chấp nhận đủ 3 sự kiện inbound mới và từ chối source/reason ngoài hợp đồng', () => {
    expect(isCupControlInbound({ type: 'pairing_camera_arm', ttl_ms: 5000 })).toBe(true);
    expect(isCupControlInbound({ type: 'pairing_camera_arm', ttl_ms: -1 })).toBe(false);
    expect(
      isCupControlInbound({ type: 'pairing_camera_open', ttl_ms: 120000, source: 'wake_double_clap' }),
    ).toBe(true);
    expect(
      isCupControlInbound({ type: 'pairing_camera_open', ttl_ms: 120000, source: 'wrist_button' }),
    ).toBe(true);
    expect(
      isCupControlInbound({ type: 'pairing_camera_open', ttl_ms: 120000, source: 'remote_lan' }),
    ).toBe(false);
    for (const reason of ['timeout', 'paired', 'mic_muted', 'cancelled', 'unarmed']) {
      expect(isCupControlInbound({ type: 'pairing_camera_close', reason })).toBe(true);
    }
    expect(isCupControlInbound({ type: 'pairing_camera_close', reason: 'unknown' })).toBe(false);
  });

  it('chấp nhận pairing_wake_detected / pairing_camera_cancel và chặn pair_submit sai không rò PIN', () => {
    expect(() => assertCupControlOutboundValid({ type: 'pairing_wake_detected' })).not.toThrow();
    expect(() => assertCupControlOutboundValid({ type: 'pairing_camera_cancel' })).not.toThrow();
    expect(() =>
      assertCupControlOutboundValid({
        type: 'pair_submit',
        host: '192.168.1.25',
        port: 9443,
        code: SAMPLE_PIN,
        server_fp: VALID_FP_LOWER,
      }),
    ).not.toThrow();

    expect(() =>
      assertCupControlOutboundValid({
        type: 'pair_submit',
        host: 'bad host',
        port: 9443,
        code: SAMPLE_PIN,
      }),
    ).toThrow(/host/i);

    expect(() =>
      assertCupControlOutboundValid({
        type: 'pair_submit',
        host: '192.168.1.25',
        port: 70000,
        code: SAMPLE_PIN,
      }),
    ).toThrow(/port/i);

    let thrownMessage = '';
    try {
      assertCupControlOutboundValid({
        type: 'pair_submit',
        host: '192.168.1.25',
        port: 9443,
        code: '98765',
      });
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain('6 chữ số');
    expect(thrownMessage).not.toContain('98765');
  });
});

describe('K251 CupApp.vue — tích hợp camera ghép đôi fail-closed & 0 log PIN/URI', () => {
  function createSpyScannerFactory() {
    let capturedOptions!: CupQrScannerOptions;
    let snapshot: CupQrScannerSnapshot = {
      active: false,
      phase: 'idle',
      source: null,
      remainingMs: 0,
      totalMs: 0,
      lastErrorCode: null,
    };
    const openSpy = vi.fn(async (opts: { ttlMs: number; source: 'wake_double_clap' | 'wrist_button' }) => {
      snapshot = {
        active: true,
        phase: 'scanning',
        source: opts.source,
        remainingMs: opts.ttlMs,
        totalMs: opts.ttlMs,
        lastErrorCode: null,
      };
      capturedOptions.onStateChange?.(snapshot);
      return true;
    });
    const stopSpy = vi.fn(() => {
      snapshot = {
        active: false,
        phase: 'idle',
        source: null,
        remainingMs: 0,
        totalMs: 0,
        lastErrorCode: null,
      };
      capturedOptions.onStateChange?.(snapshot);
    });
    const disposeSpy = vi.fn();

    const factory = (options: CupQrScannerOptions): CupQrScannerLike => {
      capturedOptions = options;
      return {
        getSnapshot: () => snapshot,
        open: openSpy,
        stop: stopSpy,
        dispose: disposeSpy,
      };
    };

    return {
      factory,
      openSpy,
      stopSpy,
      disposeSpy,
      getOptions: () => capturedOptions,
    };
  }

  it('camera tắt cứng khi unpaired, chỉ mở sau pairing_camera_open, gửi pair_submit có server_fp và không rò PIN', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const transport = new MockCupTransport();
    const spyScanner = createSpyScannerFactory();

    const wrapper = mount(CupApp, {
      props: {
        transport,
        qrScannerFactory: spyScanner.factory,
      },
      global: { stubs: CupAppStubs },
    });
    await flushPromises();

    transport.emitControl({
      type: 'status',
      connection: 'unpaired',
      paired: false,
      mic_muted: false,
    });
    await flushPromises();

    // BẤT BIẾN 1: unpaired -> camera tắt cứng 0 lần open, Form B ẩn mặc định
    expect(spyScanner.openSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="cup-pairing-camera-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    // Nhận pairing_camera_arm -> hiện banner chờ vỗ tay, camera vẫn TẮT
    transport.emitControl({ type: 'pairing_camera_arm', ttl_ms: 5000 });
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-arm-banner"]').exists()).toBe(true);
    expect(spyScanner.openSpy).not.toHaveBeenCalled();

    // Hết 5s cửa sổ chờ vỗ tay -> tự tắt banner arm
    vi.advanceTimersByTime(5_100);
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-arm-banner"]').exists()).toBe(false);

    // Nhận pairing_camera_arm lần 2 rồi mở camera
    transport.emitControl({ type: 'pairing_camera_arm', ttl_ms: 5000 });
    await flushPromises();

    // Nhận pairing_camera_open (> 120s bị kẹp về 120s) -> mở camera & hiện biểu ngữ riêng tư role="alert"
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 250_000,
      source: 'wake_double_clap',
    });
    await flushPromises();
    expect(spyScanner.openSpy).toHaveBeenCalledTimes(1);
    expect(spyScanner.openSpy).toHaveBeenCalledWith({
      ttlMs: 120_000,
      source: 'wake_double_clap',
    });
    const banner = wrapper.find('[data-testid="cup-pairing-camera-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.attributes('role')).toBe('alert');
    expect(wrapper.find('[data-testid="cup-pairing-arm-banner"]').exists()).toBe(false);

    // Đọc được QR hợp lệ -> gửi pair_submit có server_fp + pairing_camera_cancel, 0 log PIN/URI
    spyScanner.stopSpy();
    spyScanner.getOptions().onPairingQr({
      host: '192.168.1.25',
      port: 9443,
      serverFp: VALID_FP_LOWER,
      code: SAMPLE_PIN,
    });
    await flushPromises();

    expect(transport.sentControls).toContainEqual({
      type: 'pair_submit',
      host: '192.168.1.25',
      port: 9443,
      code: SAMPLE_PIN,
      server_fp: VALID_FP_LOWER,
    });
    expect(transport.sentControls).toContainEqual({ type: 'pairing_camera_cancel' });

    // Nhận pairing_result lỗi lỡ kèm PIN -> tự che PIN trước khi log
    transport.emitControl({
      type: 'pairing_result',
      ok: false,
      error_code: 'ErrPairLocked',
      message: `Bad code ${SAMPLE_PIN} in ${VALID_URI}`,
    });
    await flushPromises();

    const allLogs = [
      ...warnSpy.mock.calls.flat().map(String),
      ...infoSpy.mock.calls.flat().map(String),
    ].join('\n');
    expect(allLogs).not.toContain(SAMPLE_PIN);
    expect(allLogs).not.toContain('liva-pair://');
    expect(wrapper.text()).not.toContain(SAMPLE_PIN);
    expect(wrapper.text()).not.toContain('liva-pair://');

    // Khi máy không có camera -> tự mở Form B
    spyScanner.getOptions().onInvalidQr?.('invalid_fp');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-feedback"]').exists()).toBe(true);

    spyScanner.getOptions().onTimeout?.();
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-feedback"]').exists()).toBe(true);

    spyScanner.getOptions().onError?.('NotAllowedError');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-feedback"]').exists()).toBe(true);

    spyScanner.getOptions().onCameraUnavailable?.('NotFoundError');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(true);

    // Đóng qua Escape trên window khi Form B mở
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA' }));
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    // Đóng qua pagehide và unmount
    window.dispatchEvent(new Event('pagehide'));
    expect(spyScanner.stopSpy).toHaveBeenCalled();

    wrapper.unmount();
    expect(spyScanner.disposeSpy).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
    infoSpy.mockRestore();
    vi.useRealTimers();
  });

  it('từ chối pairing_camera_open khi shutterClosed, micMuted hoặc đã paired; và tắt ngay khi pairing_camera_close / shutterClosed bật', async () => {
    const transport = new MockCupTransport();
    const spyScanner = createSpyScannerFactory();

    const wrapper = mount(CupApp, {
      props: {
        transport,
        shutterClosed: true,
        qrScannerFactory: spyScanner.factory,
      },
      global: { stubs: CupAppStubs },
    });
    await flushPromises();

    transport.emitControl({
      type: 'status',
      connection: 'unpaired',
      paired: false,
      mic_muted: false,
    });
    await flushPromises();

    // shutterClosed=true -> từ chối mở camera
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 60_000,
      source: 'wake_double_clap',
    });
    await flushPromises();
    expect(spyScanner.openSpy).not.toHaveBeenCalled();

    // Mở nắp che nhưng mic_muted=true -> vẫn từ chối
    await wrapper.setProps({ shutterClosed: false });
    transport.emitControl({
      type: 'status',
      connection: 'unpaired',
      paired: false,
      mic_muted: true,
    });
    await flushPromises();
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 60_000,
      source: 'wake_double_clap',
    });
    await flushPromises();
    expect(spyScanner.openSpy).not.toHaveBeenCalled();

    // Đủ điều kiện -> mở camera; sau đó đóng nắp che -> tắt tức thì
    transport.emitControl({
      type: 'status',
      connection: 'unpaired',
      paired: false,
      mic_muted: false,
    });
    await flushPromises();
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 60_000,
      source: 'wrist_button',
    });
    await flushPromises();
    expect(spyScanner.openSpy).toHaveBeenCalledTimes(1);

    spyScanner.stopSpy.mockClear();
    await wrapper.setProps({ shutterClosed: true });
    await flushPromises();
    expect(spyScanner.stopSpy).toHaveBeenCalled();

    // Nhận pairing_camera_close -> gọi stop
    await wrapper.setProps({ shutterClosed: false });
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 60_000,
      source: 'wake_double_clap',
    });
    await flushPromises();
    spyScanner.stopSpy.mockClear();
    transport.emitControl({ type: 'pairing_camera_close', reason: 'timeout' });
    await flushPromises();
    expect(spyScanner.stopSpy).toHaveBeenCalled();

    // Khi đã paired/connected -> từ chối mở camera
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
    });
    await flushPromises();
    spyScanner.openSpy.mockClear();
    transport.emitControl({ type: 'pairing_camera_arm', ttl_ms: 5_000 });
    transport.emitControl({
      type: 'pairing_camera_open',
      ttl_ms: 60_000,
      source: 'wake_double_clap',
    });
    await flushPromises();
    expect(spyScanner.openSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="cup-pairing-arm-banner"]').exists()).toBe(false);

    // Khi sendControl ném lỗi (transport hỏng) -> không vỡ app, báo lỗi an toàn không rò PIN
    transport.emitControl({
      type: 'status',
      connection: 'unpaired',
      paired: false,
      mic_muted: false,
    });
    await flushPromises();
    const sendControlSpy = vi.spyOn(transport, 'sendControl').mockImplementation(() => {
      throw new Error('ws_broken');
    });
    spyScanner.getOptions().onPairingQr({
      host: '192.168.1.25',
      port: 9443,
      serverFp: VALID_FP_LOWER,
      code: SAMPLE_PIN,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-feedback"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(SAMPLE_PIN);
    sendControlSpy.mockRestore();

    wrapper.unmount();
  });

  it('phủ các helper K251 trong chế độ ?mock=1&demoState=unpaired', async () => {
    const prevHref = window.location.href;
    window.history.replaceState({}, '', '/cup.html?mock=1&demoState=unpaired');
    const spyScanner = createSpyScannerFactory();
    const wrapper = mount(CupApp, {
      props: { qrScannerFactory: spyScanner.factory },
      global: { stubs: CupAppStubs },
    });
    await flushPromises();

    const mockApi = (window as unknown as {
      __LIVA_CUP_MOCK__?: {
        emitPairingCameraArm: (ttlMs?: number) => void;
        emitPairingCameraOpen: (ttlMs?: number, source?: 'wake_double_clap' | 'wrist_button') => void;
        emitPairingCameraClose: (reason?: 'timeout' | 'paired' | 'mic_muted' | 'cancelled' | 'unarmed') => void;
        openPairForm: (notice?: string | null) => void;
        closePairForm: () => void;
      };
    }).__LIVA_CUP_MOCK__;
    expect(mockApi).toBeDefined();

    mockApi?.emitPairingCameraArm(4_000);
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pairing-arm-banner"]').exists()).toBe(true);

    mockApi?.emitPairingCameraOpen(30_000, 'wake_double_clap');
    await flushPromises();
    expect(spyScanner.openSpy).toHaveBeenCalledTimes(1);

    mockApi?.emitPairingCameraClose('cancelled');
    await flushPromises();
    expect(spyScanner.stopSpy).toHaveBeenCalled();

    mockApi?.openPairForm('Demo notice');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(true);

    mockApi?.closePairForm();
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    wrapper.unmount();
    window.history.replaceState({}, '', prevHref);
  });
});

describe('K251 Câu 4(a) — Chromium Managed Policy loopback-only & install/uninstall.sh', () => {
  const REPO_ROOT = resolve(__dirname, '../../..');

  it('liva-cup-media.json chỉ cấp VideoCaptureAllowedUrls và AudioCaptureAllowedUrls cho http://127.0.0.1:9444 (0 wildcard)', () => {
    const raw = readFileSync(
      resolve(REPO_ROOT, 'deploy/cup/chromium-policies/liva-cup-media.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as {
      VideoCaptureAllowedUrls?: unknown;
      AudioCaptureAllowedUrls?: unknown;
      TranslateEnabled?: unknown;
    };
    expect(parsed).toEqual({
      VideoCaptureAllowedUrls: ['http://127.0.0.1:9444'],
      AudioCaptureAllowedUrls: ['http://127.0.0.1:9444'],
      // Chỉ tắt thêm thanh dịch trang của Chromium, không cấp quyền gì.
      TranslateEnabled: false,
    });
    expect(raw).not.toContain('*');
  });

  it('install.sh cài policy quyền 0644 và uninstall.sh gỡ sạch policy', () => {
    const installSh = readFileSync(resolve(REPO_ROOT, 'deploy/cup/install.sh'), 'utf8');
    const uninstallSh = readFileSync(resolve(REPO_ROOT, 'deploy/cup/uninstall.sh'), 'utf8');
    expect(installSh).toContain('/etc/chromium/policies/managed/liva-cup-media.json');
    expect(installSh).toMatch(/install -D -m 0644 "\$SCRIPT_DIR\/chromium-policies\/liva-cup-media\.json"/);
    expect(uninstallSh).toContain('/etc/chromium/policies/managed/liva-cup-media.json');
  });
});

describe('LD28-02 & LD28-04 — phủ nhánh IPv6 literal & race getUserMedia reject sau stop()', () => {
  it('normalizePairingHost kiểm định đầy đủ IPv6 chuẩn RFC-4291 gồm cả IPv4-mapped và các mẫu sai', () => {
    expect(normalizePairingHost('::ffff:192.168.1.25')).toBe('::ffff:192.168.1.25');
    expect(normalizePairingHost('[::ffff:192.168.1.25]')).toBe('::ffff:192.168.1.25');
    expect(normalizePairingHost('2001:db8:0:0:0:0:0:1')).toBe('2001:db8:0:0:0:0:0:1');
    expect(normalizePairingHost('2001::db8::1')).toBeNull();
    expect(normalizePairingHost('::ffff:192.168.1')).toBeNull();
    expect(normalizePairingHost('::ffff:192.168.1.256')).toBeNull();
    expect(normalizePairingHost('::ffff:01.2.3.4')).toBeNull();
    expect(normalizePairingHost('::ffff:192.168.1.1:1')).toBeNull();
    expect(normalizePairingHost('[gggg::1]')).toBeNull();
    expect(normalizePairingHost('1:2:3:4:5:6:7:8:9')).toBeNull();
    expect(normalizePairingHost('1:2:3:4:5:6:7')).toBeNull();
  });

  it('PR #567 B1: pair_submit qua IPC từ QR và Form B gửi host IPv6 không ngoặc parse được thành IpAddr', async () => {
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport },
      global: { stubs: CupAppStubs },
    });
    await flushPromises();

    transport.emitControl({ type: 'status', connection: 'unpaired', paired: false });
    await flushPromises();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', code: 'F2' }));
    await flushPromises();

    await wrapper.find('[data-testid="cup-pair-host-input"]').setValue('[fd00::1]');
    await wrapper.find('[data-testid="cup-pair-port-input"]').setValue('9443');
    await wrapper.find('[data-testid="cup-pair-code-input"]').setValue(SAMPLE_PIN);
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    await flushPromises();

    const submitMsg = transport.sentControls.find((m) => m.type === 'pair_submit');
    expect(submitMsg).toEqual({
      type: 'pair_submit',
      host: 'fd00::1',
      port: 9443,
      code: SAMPLE_PIN,
    });
    expect(submitMsg && submitMsg.type === 'pair_submit' ? isIP(submitMsg.host) : 0).toBe(6);
    wrapper.unmount();
  });

  it('PR #567 B2: mở phiên QR 2 trong lúc video.play() phiên 1 còn treo không xoá deadlineTimer hay cancelOpeningWait của phiên 2', async () => {
    vi.useFakeTimers();
    try {
      let resolvePlay1!: () => void;
      let resolveGum2!: (stream: MediaStream) => void;
      const stream1 = createFakeStream();
      const stream2 = createFakeStream();
      let gumCall = 0;
      const onTimeout = vi.fn();

      const scanner = new CupQrScannerController({
        onPairingQr: vi.fn(),
        onTimeout,
        getUserMedia: () => {
          gumCall += 1;
          if (gumCall === 1) {
            return Promise.resolve(stream1.stream);
          }
          return new Promise<MediaStream>((resolve) => {
            resolveGum2 = resolve;
          });
        },
        createVideoElement: () => {
          if (gumCall === 1) {
            return {
              play: () =>
                new Promise<void>((resolve) => {
                  resolvePlay1 = resolve;
                }),
              pause: vi.fn(),
            } as unknown as HTMLVideoElement;
          }
          return {
            play: vi.fn().mockResolvedValue(undefined),
            pause: vi.fn(),
          } as unknown as HTMLVideoElement;
        },
        workerFactory: () => createMockWorker(),
        captureFrame: () => null,
      });

      const open1 = scanner.open({ ttlMs: 5_000, source: 'wake_double_clap' });
      // Chờ phiên 1 lấy stream1 và dừng tại await video.play()
      await Promise.resolve();
      await Promise.resolve();

      // Mở phiên 2 với TTL 2000ms trong lúc phiên 1 vẫn treo tại video.play()
      const open2 = scanner.open({ ttlMs: 2_000, source: 'wrist_button' });

      // Phiên 1 kết thúc video.play() muộn -> nhánh cũ KHÔNG được đụng vào this.* của phiên 2
      resolvePlay1();
      expect(await open1).toBe(false);
      expect(stream1.stopSpy).toHaveBeenCalledTimes(1);

      // Phiên 2 hoàn tất getUserMedia -> phải mở thành công (true) và vẫn hết hạn đúng TTL 2000ms
      resolveGum2(stream2.stream);
      expect(await open2).toBe(true);
      expect(scanner.getSnapshot().phase).toBe('scanning');
      expect(scanner.getSnapshot().active).toBe(true);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(stream2.stopSpy).toHaveBeenCalledTimes(1);
      expect(scanner.getSnapshot().active).toBe(false);
      expect(scanner.getSnapshot().phase).toBe('idle');
      scanner.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('CupQrScannerController bỏ qua sạch khi getUserMedia reject sau khi stop() đã huỷ phiên', async () => {
    let rejectMedia!: (err: unknown) => void;
    const onError = vi.fn();
    const scanner = new CupQrScannerController({
      onPairingQr: vi.fn(),
      onError,
      getUserMedia: () =>
        new Promise<MediaStream>((_res, rej) => {
          rejectMedia = rej;
        }),
      workerFactory: () =>
        ({
          onmessage: null,
          onerror: null,
          postMessage: vi.fn(),
          terminate: vi.fn(),
        }) as unknown as Worker,
    });
    const openPromise = scanner.open({ ttlMs: 5_000, source: 'wake_double_clap' });
    scanner.stop('cancelled_before_reject');
    rejectMedia(new Error('late_camera_fail'));
    expect(await openPromise).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });
});
