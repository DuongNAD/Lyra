import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCupMicAudioConstraints,
  describeCupMicAecMode,
  hasHardwareAecCapability,
  type CupHardwareAecSource,
} from '../../src/cup/cupMicAecPolicy';
import { resolveCupLanguage, translateCup } from '../../src/cup/cupI18n';
import {
  CupFpsMonitor,
  installCupFpsMonitorIfEnabled,
} from '../../src/cup/cupFpsMonitor';
import {
  createCupMicCapture,
  drainPcmChunks,
  isSafeSameOriginWorkletUrl,
  resampleAndQuantizePcm16,
} from '../../src/cup/cupMicCapture';
import {
  CupMcpUiDelegate,
  parseCameraNoticeParams,
  type CupCameraNoticeState,
} from '../../src/cup/cupMcpDelegate';
import { useI18n } from '../../src/composables/useI18n';

describe('K240 — cup-main.ts bootstrap gắn monitor FPS có điều kiện và mount #app', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('vue');
    vi.doUnmock('../../src/cup/CupApp.vue');
    vi.doUnmock('../../src/cup/cupFpsMonitor');
    document.body.innerHTML = '';
  });

  it('gọi installCupFpsMonitorIfEnabled() rồi tạo và mount ứng dụng Vue vào #app', async () => {
    vi.resetModules();
    const mountMock = vi.fn();
    const createAppMock = vi.fn(() => ({ mount: mountMock }));
    const installFpsMock = vi.fn(() => null);
    const stubCupApp = { name: 'StubCupApp' };

    vi.doMock('vue', () => ({ createApp: createAppMock }));
    vi.doMock('../../src/cup/CupApp.vue', () => ({ default: stubCupApp }));
    vi.doMock('../../src/cup/cupFpsMonitor', () => ({
      installCupFpsMonitorIfEnabled: installFpsMock,
      isCupFpsHudEnabled: vi.fn(() => false),
    }));

    document.body.innerHTML = '<div id="app"></div>';
    await import('../../src/cup/cup-main');

    expect(installFpsMock).toHaveBeenCalledTimes(1);
    expect(createAppMock).toHaveBeenCalledWith(stubCupApp);
    expect(mountMock).toHaveBeenCalledWith('#app');
  });
});

describe('K240 — cupMicAecPolicy.ts fail-closed với đầu vào runtime bất thường', () => {
  it('từ chối đầu vào không phải boolean/mảng/object và vẫn giữ browser AEC dự phòng', () => {
    expect(hasHardwareAecCapability('hardware_aec' as unknown as CupHardwareAecSource)).toBe(false);
    expect(hasHardwareAecCapability(1 as unknown as CupHardwareAecSource)).toBe(false);
    expect(describeCupMicAecMode('hardware_aec' as unknown as CupHardwareAecSource)).toBe(
      'browser_aec_fallback',
    );
    expect(
      hasHardwareAecCapability({ hardware_aec: false, capabilities: ['hardware_aec'] }),
    ).toBe(false);

    const constraints = buildCupMicAudioConstraints({
      targetSampleRate: Number.NaN,
      hardwareAec: 'hardware_aec' as unknown as CupHardwareAecSource,
    });
    expect(constraints.sampleRate).toBe(16_000);
    expect(constraints.echoCancellation).toBe(true);
    expect(constraints.noiseSuppression).toBe(false);
    expect(constraints.autoGainControl).toBe(false);
  });
});

describe('K240 — cupI18n.ts ưu tiên ngôn ngữ và lùi về vi-VN với mã không hỗ trợ', () => {
  const { setPreviewLanguage } = useI18n();
  const originalSearch = window.location.search;
  const originalDocLang = document.documentElement.lang;

  afterEach(() => {
    setPreviewLanguage(null);
    window.history.replaceState({}, '', originalSearch || '/');
    document.documentElement.lang = originalDocLang;
  });

  it('lùi về vi-VN khi query ?lang và <html lang> chứa mã ngôn ngữ không hỗ trợ', () => {
    setPreviewLanguage(null);
    window.history.replaceState({}, '', '/?lang=ja-JP');
    document.documentElement.lang = 'fr-FR';

    expect(resolveCupLanguage()).toBe('vi-VN');
    expect(translateCup('cup_info_title')).toBe('Thông tin thiết bị');
    expect(translateCup('unknown_cup_key')).toBe('unknown_cup_key');
  });

  it('tôn trọng thứ tự ưu tiên previewLang > query ?lang > <html lang> > vi-VN và nội suy tham số', () => {
    window.history.replaceState({}, '', '/?lang=en-US');
    document.documentElement.lang = 'vi-VN';
    expect(resolveCupLanguage()).toBe('en-US');

    window.history.replaceState({}, '', '/?lang=de');
    document.documentElement.lang = 'en-GB';
    expect(resolveCupLanguage()).toBe('en-US');

    setPreviewLanguage('vi-VN');
    expect(resolveCupLanguage()).toBe('vi-VN');

    expect(translateCup('set_font_size_toast', { size: 'Large' }, 'en-US')).toContain('Large');
  });
});

describe('K240 — cupFpsMonitor.ts vòng đời cài đơn bản, cửa sổ hoàn tất và reset', () => {
  const originalWorker = globalThis.Worker;
  let activeUninstall: (() => void) | null = null;

  afterEach(() => {
    activeUninstall?.();
    activeUninstall = null;
    globalThis.Worker = originalWorker;
    delete (globalThis as Record<string, unknown>).__LIVA_CUP_FPS__;
    delete (globalThis as Record<string, unknown>).__LIVA_CUP_FPS_WINDOW__;
  });

  it('cài đơn bản lên globalThis với ?fps=1&fpswin=10, chống cài lặp, ghi log khi xong cửa sổ và khôi phục khi gỡ', () => {
    const listenersByWorker: Array<(ev: MessageEvent) => void> = [];
    class FakeWorker {
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (type === 'message') {
          listenersByWorker.push(cb);
        }
      }
    }
    globalThis.Worker = FakeWorker as unknown as typeof Worker;

    const monitor = new CupFpsMonitor();
    const logs: string[] = [];
    let tick = 1000;

    const uninstall1 = installCupFpsMonitorIfEnabled({
      search: '?fps=1&fpswin=10',
      monitor,
      log: (line) => logs.push(line),
      now: () => {
        tick += 5000;
        return tick;
      },
    });
    expect(uninstall1).not.toBeNull();
    activeUninstall = uninstall1;

    // Gọi lặp trên globalThis trả về đúng handle cũ, không bọc chồng thêm lớp Worker
    const uninstall2 = installCupFpsMonitorIfEnabled({
      search: '?fps=1&fpswin=10',
      monitor,
    });
    expect(uninstall2).toBe(uninstall1);

    const w = new globalThis.Worker('fake.js');
    expect(w).toBeInstanceOf(FakeWorker);
    expect(listenersByWorker).toHaveLength(1);

    const emit = listenersByWorker[0];
    // Thông điệp không phải FPS_METRICS bị bỏ qua an toàn
    emit({ data: { type: 'OTHER' } } as MessageEvent);
    expect(monitor.getSnapshot()).toBeNull();

    // Gửi 6 mẫu (vượt mốc cửa sổ 10s và vượt chu kỳ log mỗi 5 mẫu)
    for (let i = 0; i < 6; i += 1) {
      emit({
        data: {
          type: 'FPS_METRICS',
          currentFps: 50,
          frameTimeMs: 4.5,
          drawCalls: 12,
        },
      } as MessageEvent);
    }

    expect((globalThis as Record<string, unknown>).__LIVA_CUP_FPS__).not.toBeNull();
    expect(
      ((globalThis as Record<string, unknown>).__LIVA_CUP_FPS_WINDOW__ as { status: string }).status,
    ).toBe('completed');
    // Log cửa sổ hoàn tất và log định kỳ mẫu #1, #5
    expect(logs.some((l) => l.includes('#1'))).toBe(true);
    expect(logs.some((l) => l.includes('#5'))).toBe(true);
    expect(logs.some((l) => l.includes('10s') || l.includes('window') || l.includes('cửa sổ'))).toBe(true);

    // reset() thông báo null cho cả listener FPS lẫn listener cửa sổ
    const fpsEvents: Array<unknown> = [];
    const winEvents: Array<unknown> = [];
    const unsubFps = monitor.subscribe((s) => fpsEvents.push(s));
    const unsubWin = monitor.subscribeWindow((s) => winEvents.push(s));
    monitor.reset();
    expect(fpsEvents.at(-1)).toBeNull();
    expect(winEvents.at(-1)).toBeNull();
    unsubFps();
    unsubWin();

    // Gỡ cài khôi phục Worker gốc và cho phép cài lại về sau
    uninstall1!();
    activeUninstall = null;
    expect(globalThis.Worker).toBe(FakeWorker);
    expect('__LIVA_CUP_FPS__' in globalThis).toBe(false);

    const reinstall = installCupFpsMonitorIfEnabled({
      search: '?fps=1',
      monitor,
    });
    expect(reinstall).not.toBeNull();
    expect(reinstall).not.toBe(uninstall1);
    activeUninstall = reinstall;
  });

  it('không văng lỗi nếu Worker giả thiếu addEventListener hoặc chạy với mặc định log/now', () => {
    class MinimalWorker {}
    const target: { Worker?: unknown; __LIVA_CUP_FPS__?: unknown } = {
      Worker: MinimalWorker,
    };
    const monitor = new CupFpsMonitor();
    const uninstall = installCupFpsMonitorIfEnabled({
      search: '?fps=1',
      target: target as never,
      monitor,
    });
    expect(uninstall).not.toBeNull();
    const Wrapped = target.Worker as new (url: string) => object;
    expect(() => new Wrapped('stub.js')).not.toThrow();
    uninstall!();
    expect(target.Worker).toBe(MinimalWorker);
  });
});

describe('K240 — cupMicCapture.ts nhánh biên bảo mật URL, hủy giữa chừng và lỗi runtime', () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalWebkitAudioContext = (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext;
  const originalWorkletNode = globalThis.AudioWorkletNode;
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.AudioContext = originalAudioContext;
    (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext = originalWebkitAudioContext;
    globalThis.AudioWorkletNode = originalWorkletNode;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    });
  });

  it('kiểm tra isSafeSameOriginWorkletUrl với URL vỡ cú pháp và origin opaque "null"', () => {
    expect(isSafeSameOriginWorkletUrl('http://[::1')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('https://evil.example/worklet.js')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('/assets/cupMicWorklet.js')).toBe(true);
    expect(isSafeSameOriginWorkletUrl('blob:http://localhost/123')).toBe(false);

    const origOriginDesc = Object.getOwnPropertyDescriptor(window.location, 'origin');
    const origLoc = globalThis.location;
    try {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { origin: 'null' },
      });
      expect(isSafeSameOriginWorkletUrl('http://localhost/worklet.js')).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: origLoc,
      });
      if (origOriginDesc) {
        Object.defineProperty(window.location, 'origin', origOriginDesc);
      }
    }
  });

  it('resampleAndQuantizePcm16 và drainPcmChunks xử lý đầu vào rỗng / tần số hoặc cỡ khung không hợp lệ', () => {
    expect(resampleAndQuantizePcm16(new Float32Array(0), 48_000).length).toBe(0);
    expect(resampleAndQuantizePcm16(new Float32Array([0.5]), 0).length).toBe(0);
    expect(resampleAndQuantizePcm16(new Float32Array([0.5]), Number.NaN).length).toBe(0);

    // targetSampleRate <= 0 tự lùi về 16_000 Hz
    const down = resampleAndQuantizePcm16(new Float32Array(48).fill(0.5), 48_000, -1);
    expect(down.length).toBe(16);
    expect(down[0]).toBeGreaterThan(15_000);

    const pending = [1, 2, 3];
    expect(drainPcmChunks(pending, 0)).toEqual([]);
    expect(drainPcmChunks(pending, 1.5)).toEqual([]);
    expect(drainPcmChunks(pending, 4)).toEqual([]);
    expect(pending).toEqual([1, 2, 3]);
  });

  it('start() khi đang thu trả true ngay; stop() giữa chừng getUserMedia dừng track kể cả khi track.stop() lỗi', async () => {
    let resolveStream!: (s: MediaStream) => void;
    const stopThrows = vi.fn(() => {
      throw new Error('track already ended');
    });
    const fakeStream = { getTracks: () => [{ stop: stopThrows }] } as unknown as MediaStream;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audioinput', deviceId: 'xvf-id', label: 'reSpeaker XVF3800 4-Mic Array' },
        ]),
        getUserMedia: vi.fn(
          () =>
            new Promise<MediaStream>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
    });

    const mic = createCupMicCapture({ onSamples: vi.fn() });
    const startPromise = mic.start();
    // Gọi start() lần 2 trong lúc đã active → trả true không gọi lại getUserMedia
    expect(await mic.start()).toBe(true);
    await vi.waitFor(() => {
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    });

    mic.stop();
    resolveStream(fakeStream);
    expect(await startPromise).toBe(false);
    expect(stopThrows).toHaveBeenCalledTimes(1);
    expect(mic.isCapturing()).toBe(false);
  });

  it('báo lỗi onError khi thiếu AudioContext và huỷ sạch khi stop() diễn ra trong lúc chờ ctx.resume()', async () => {
    const trackStop = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audioinput', deviceId: 'xvf-id', label: 'reSpeaker XVF3800 4-Mic Array' },
        ]),
        getUserMedia: vi.fn().mockResolvedValue(fakeStream),
      },
    });

    // Trường hợp 1: thiếu cả AudioContext lẫn webkitAudioContext
    globalThis.AudioContext = undefined as unknown as typeof AudioContext;
    (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext = undefined;
    const onError = vi.fn();
    const mic1 = createCupMicCapture({ onSamples: vi.fn(), onError });
    expect(await mic1.start()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0][0])).toContain('AudioContext');
    expect(trackStop).toHaveBeenCalledTimes(1);

    // Trường hợp 2: stop() khi đang chờ ctx.resume() (ctx.close reject vẫn nuốt lỗi an toàn)
    let resolveResume!: () => void;
    const closeReject = vi.fn().mockRejectedValue(new Error('close failed'));
    class SuspendedAudioContext {
      state = 'suspended';
      resume = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveResume = resolve;
          }),
      );
      close = closeReject;
    }
    globalThis.AudioContext = SuspendedAudioContext as unknown as typeof AudioContext;

    const mic2 = createCupMicCapture({ onSamples: vi.fn() });
    const p2 = mic2.start();
    await vi.waitFor(() => {
      expect(resolveResume).toBeTypeOf('function');
    });
    mic2.stop();
    resolveResume();
    expect(await p2).toBe(false);
    expect(closeReject).toHaveBeenCalled();
  });

  it('bỏ qua bản tin worklet sai định dạng hoặc sau khi stop(), và ScriptProcessor fallback bỏ qua khung khi chưa đủ cỡ chunk hoặc đã stop()', async () => {
    const onSamples = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audioinput', deviceId: 'xvf-id', label: 'reSpeaker XVF3800 4-Mic Array' },
        ]),
        getUserMedia: vi.fn().mockResolvedValue(fakeStream),
      },
    });

    // Nhánh AudioWorklet: kiểm tra bỏ qua payload sai & payload sau stop()
    let portHandler: ((ev: MessageEvent) => void) | null = null;
    class WorkletCtx {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
      close = vi.fn().mockResolvedValue(undefined);
    }
    class FakeWorkletNode {
      port = {
        postMessage: vi.fn(),
        close: vi.fn(),
        set onmessage(fn: ((ev: MessageEvent) => void) | null) {
          if (fn) portHandler = fn;
        },
        get onmessage() {
          return portHandler;
        },
      };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    globalThis.AudioContext = WorkletCtx as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = FakeWorkletNode as unknown as typeof AudioWorkletNode;

    const micW = createCupMicCapture({
      onSamples,
      workletModuleUrl: '/assets/cupMicWorklet.js',
    });
    expect(await micW.start()).toBe(true);
    expect(portHandler).not.toBeNull();
    // Payload null / không hợp lệ bị bỏ qua
    portHandler!({ data: null } as MessageEvent);
    portHandler!({ data: { type: 'pcm', buffer: new ArrayBuffer(2), sampleCount: 5 } } as MessageEvent);
    expect(onSamples).not.toHaveBeenCalled();

    const savedHandler = portHandler!;
    micW.stop();
    // Thông điệp đến trễ sau khi stop() không đẩy mẫu
    const validBuf = new Int16Array([100, -100]).buffer;
    savedHandler({ data: { type: 'pcm', buffer: validBuf, sampleCount: 2 } } as MessageEvent);
    expect(onSamples).not.toHaveBeenCalled();

    // Nhánh ScriptProcessor fallback: khung ngắn hơn chunkSize không phát, và gọi sau stop() không phát
    let audioProcHandler: ((ev: AudioProcessingEvent) => void) | null = null;
    class FallbackCtx {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({
        set onaudioprocess(fn: ((ev: AudioProcessingEvent) => void) | null) {
          if (fn) audioProcHandler = fn;
        },
        get onaudioprocess() {
          return audioProcHandler;
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      close = vi.fn().mockResolvedValue(undefined);
    }
    globalThis.AudioContext = FallbackCtx as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = undefined as unknown as typeof AudioWorkletNode;

    const micF = createCupMicCapture({ onSamples, chunkSamples: 320 });
    expect(await micF.start()).toBe(true);
    const savedProc = audioProcHandler!;
    savedProc({
      inputBuffer: { getChannelData: () => new Float32Array(16) },
    } as unknown as AudioProcessingEvent);
    expect(onSamples).not.toHaveBeenCalled();

    micF.stop();
    savedProc({
      inputBuffer: { getChannelData: () => new Float32Array(640).fill(0.25) },
    } as unknown as AudioProcessingEvent);
    expect(onSamples).not.toHaveBeenCalled();
  });
});

describe('K240 — cupMcpDelegate.ts nhánh lỗi tham số, thiếu nguồn chụp và DEFAULT_SLEEP', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('parseCameraNoticeParams từ chối phase/message/duration_ms sai và chấp nhận tham số hợp lệ', () => {
    const badPhase = parseCameraNoticeParams({ visible: true, phase: 'invalid_phase' });
    expect(badPhase.ok).toBe(false);

    const badMsg = parseCameraNoticeParams({ visible: true, message: 123 as unknown as string });
    expect(badMsg.ok).toBe(false);

    const good = parseCameraNoticeParams({
      visible: true,
      phase: 'capturing',
      message: '  Đang chụp thử  ',
      duration_ms: 5000,
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.value.phase).toBe('capturing');
      expect(good.value.message).toBe('Đang chụp thử');
      expect(good.value.durationMs).toBe(5000);
    }
  });

  it('trả INVALID_PARAMS và CAMERA_UNAVAILABLE đúng mã lỗi, và dọn timer biểu ngữ khi dispose()', async () => {
    vi.useFakeTimers();
    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 10,
      applyExpression: vi.fn(),
      getUiState: () => ({
        connectionState: 'connected',
        presence: 'present',
        avatarState: 'idle',
        micMuted: false,
        shutterClosed: false,
      }),
      onCameraNoticeChange: (n) => notices.push(n),
    });

    // Đặt camera_notice có duration_ms rồi dispose() để kiểm tra clearNoticeTimer()
    const noticeRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'r-notice',
      action: 'camera_notice',
      params: { visible: true, duration_ms: 5000 },
    });
    expect(noticeRes.ok).toBe(true);
    delegate.dispose();
    vi.advanceTimersByTime(6000);
    expect(notices).toHaveLength(1);

    // Tham số chụp ảnh không hợp lệ (max_width ngoài biên)
    const badRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'r-bad',
      action: 'capture_frame',
      params: { max_width: -5 },
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error_code).toBe('INVALID_PARAMS');
    }

    // Thiếu callback captureFrame → CAMERA_UNAVAILABLE
    const unavailRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'r-unavail',
      action: 'capture_frame',
      params: { max_width: 640, quality: 80 },
    });
    expect(unavailRes.ok).toBe(false);
    if (!unavailRes.ok) {
      expect(unavailRes.error_code).toBe('CAMERA_UNAVAILABLE');
    }

    // Kiểm tra DEFAULT_SLEEP thật chạy với fake timers khi có captureFrame
    const withCapture = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 50,
      applyExpression: vi.fn(),
      getUiState: () => ({
        connectionState: 'connected',
        presence: 'present',
        avatarState: 'idle',
        micMuted: false,
        shutterClosed: false,
      }),
      onCameraNoticeChange: vi.fn(),
      captureFrame: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          mimeType: 'image/jpeg',
          base64: 'AQIDBA==',
          bytes: 4,
          width: 320,
          height: 240,
        }),
    });
    const capPromise = withCapture.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'r-cap',
      action: 'capture_frame',
      params: { max_width: 320, quality: 75 },
    });
    await vi.advanceTimersByTimeAsync(60);
    const capRes = await capPromise;
    expect(capRes.ok).toBe(true);
  });
});
