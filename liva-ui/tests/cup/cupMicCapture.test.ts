import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CUP_MIC_CHUNK_SAMPLES,
  createCupMicCapture,
  describeXvf3800MicSelectionError,
  drainPcmChunks,
  getCupMicWorkletUrl,
  isMonitorAudioSource,
  isSafeSameOriginWorkletUrl,
  matchesXvf3800MicLabel,
  resampleAndQuantizePcm16,
  selectXvf3800MicDevice,
} from '../../src/cup/cupMicCapture';
import { logger } from '../../src/utils/logger';

const MOCK_XVF_DEVICE_ID = 'xvf3800-usb-id';
const mockEnumerateXvf = () =>
  vi.fn().mockResolvedValue([
    { kind: 'audioinput', deviceId: 'default', label: 'Default - reSpeaker XVF3800' },
    { kind: 'audioinput', deviceId: 'communications', label: 'Communications - reSpeaker XVF3800' },
    { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array (2886:001a)' },
    { kind: 'audioinput', deviceId: 'webcam-id', label: 'HD Webcam USB' },
  ]);

describe('cupMicCapture.ts (M32 — thu & nén PCM 16 kHz cho cốc)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resampleAndQuantizePcm16 giữ nguyên tốc độ 16 kHz và kẹp biên độ [-32768, 32767]', () => {
    const input = new Float32Array([0, 0.5, -0.5, 1.8, -1.8, Number.NaN]);
    const out = resampleAndQuantizePcm16(input, 16_000, 16_000);
    expect(out).toBeInstanceOf(Int16Array);
    expect(out.length).toBe(6);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(Math.round(0.5 * 32767));
    expect(out[2]).toBe(Math.round(-0.5 * 32768));
    expect(out[3]).toBe(32767);
    expect(out[4]).toBe(-32768);
    expect(out[5]).toBe(0);
  });

  it('resampleAndQuantizePcm16 nội suy từ 48 kHz xuống 16 kHz đúng tỉ lệ 3:1', () => {
    const input = new Float32Array(960);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.4;
    }
    const out = resampleAndQuantizePcm16(input, 48_000, 16_000);
    expect(out.length).toBe(320);
    const maxAbs = out.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
    expect(maxAbs).toBeGreaterThan(10_000);
    expect(maxAbs).toBeLessThan(15_000);
  });

  it('drainPcmChunks cắt đủ khung 320 mẫu và giữ phần dư', () => {
    const buf = Array.from({ length: CUP_MIC_CHUNK_SAMPLES * 2 + 17 }, (_, i) => i);
    const chunks = drainPcmChunks(buf, CUP_MIC_CHUNK_SAMPLES);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(CUP_MIC_CHUNK_SAMPLES);
    expect(chunks[1]).toHaveLength(CUP_MIC_CHUNK_SAMPLES);
    expect(buf).toHaveLength(17);
  });

  it('createCupMicCapture trả false an toàn khi thiếu navigator.mediaDevices', async () => {
    vi.stubGlobal('navigator', {});
    const onSamples = vi.fn();
    const cap = createCupMicCapture({ onSamples });
    expect(await cap.start()).toBe(false);
    expect(cap.isCapturing()).toBe(false);
    expect(onSamples).not.toHaveBeenCalled();
  });

  it('createCupMicCapture thu khung 20 ms qua getUserMedia + AudioContext và dọn sạch khi stop()', async () => {
    const stopTrack = vi.fn();
    const disconnectProc = vi.fn();
    const disconnectSrc = vi.fn();
    const disconnectGain = vi.fn();
    const closeCtx = vi.fn().mockResolvedValue(undefined);
    const fakeProc: {
      onaudioprocess: ((ev: AudioProcessingEvent) => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    } = {
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: disconnectProc,
    };

    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: mockEnumerateXvf() } });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 48_000,
          state: 'suspended',
          resume: vi.fn().mockResolvedValue(undefined),
          close: closeCtx,
          destination: {},
          createMediaStreamSource: vi.fn(() => ({
            connect: vi.fn(),
            disconnect: disconnectSrc,
          })),
          createScriptProcessor: vi.fn(() => fakeProc),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: disconnectGain,
          })),
        };
      }),
    );

    const onSamples = vi.fn();
    const cap = createCupMicCapture({ onSamples });
    expect(await cap.start()).toBe(true);
    expect(cap.isCapturing()).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Phát 960 mẫu @ 48 kHz -> đúng 1 khung 320 mẫu @ 16 kHz
    const input = new Float32Array(960).fill(0.25);
    fakeProc.onaudioprocess?.({
      inputBuffer: { getChannelData: () => input },
    } as unknown as AudioProcessingEvent);

    expect(onSamples).toHaveBeenCalledTimes(1);
    expect(onSamples.mock.calls[0][0]).toHaveLength(320);

    cap.stop();
    expect(cap.isCapturing()).toBe(false);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(disconnectProc).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalledTimes(1);
  });

  it('createCupMicCapture tắt echoCancellation trình duyệt khi bridge quảng bá hardware_aec và giữ nguyên khi không rõ (K132)', async () => {
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: vi.fn() }],
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: mockEnumerateXvf() } });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 16_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          createMediaStreamSource: vi.fn(() => ({
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
          createScriptProcessor: vi.fn(() => ({
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    // 1. Không truyền hardwareAec → giữ hành vi cũ (echoCancellation: true) + khóa deviceId XVF3800
    const capDefault = createCupMicCapture({ onSamples: vi.fn() });
    expect(await capDefault.start()).toBe(true);
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: MOCK_XVF_DEVICE_ID },
      },
    });
    capDefault.stop();

    // 2. Getter động đổi trạng thái giữa các lượt start(): null → có hardware_aec → tắt hardware_aec
    let currentStatus: { hardware_aec?: boolean; capabilities?: string[] } | null = null;
    const capDynamic = createCupMicCapture({
      onSamples: vi.fn(),
      hardwareAec: () => currentStatus,
    });

    expect(await capDynamic.start()).toBe(true);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: MOCK_XVF_DEVICE_ID },
      },
    });
    capDynamic.stop();

    currentStatus = { capabilities: ['audio_s16le', 'hardware_aec'] };
    expect(await capDynamic.start()).toBe(true);
    expect(getUserMedia).toHaveBeenNthCalledWith(3, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: MOCK_XVF_DEVICE_ID },
      },
    });
    capDynamic.stop();

    currentStatus = { hardware_aec: false, capabilities: ['audio_s16le', 'hardware_aec'] };
    expect(await capDynamic.start()).toBe(true);
    expect(getUserMedia).toHaveBeenNthCalledWith(4, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: MOCK_XVF_DEVICE_ID },
      },
    });
    capDynamic.stop();
  });

  it('isSafeSameOriginWorkletUrl cho phép URL cùng nguồn và chặn tuyệt đối data:/blob:/cross-origin (K156)', () => {
    expect(isSafeSameOriginWorkletUrl('./assets/cupMicWorklet-abc.js')).toBe(true);
    expect(isSafeSameOriginWorkletUrl('/assets/cupMicWorklet.js')).toBe(true);
    expect(isSafeSameOriginWorkletUrl(getCupMicWorkletUrl())).toBe(true);

    expect(isSafeSameOriginWorkletUrl('')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('   ')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('blob:http://127.0.0.1:9444/uuid')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('data:application/javascript;base64,YWxlcnQoMSk=')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('//evil.example/worklet.js')).toBe(false);
    expect(isSafeSameOriginWorkletUrl('https://evil.example/worklet.js')).toBe(false);
  });

  it('LA13: isSafeSameOriginWorkletUrl từ chối `/\\host`, `/<tab>/host` và mọi dạng phân giải sang origin khác, vẫn nhận URL hợp lệ', () => {
    const origin = globalThis.location.origin;
    // Đối chứng: các dạng này thực sự trỏ sang origin khác theo trình phân giải URL.
    const evilOrigin = `${new URL(origin).protocol}//evil.com`;
    expect(new URL('/\\evil.com/x.js', origin).origin).toBe(evilOrigin);
    expect(new URL('/\t/evil.com/x.js', origin).origin).toBe(evilOrigin);

    const rejected = [
      '/\\evil.com/x.js',
      '\\\\evil.com\\x.js',
      '/\t/evil.com/x.js',
      '/\n/evil.com/x.js',
      '\t//evil.com/x.js',
      '//evil.com/x.js',
      './\\evil.com/x.js',
      '/assets/a\u0000.js',
      '/assets/a\u007f.js',
      `${origin}/\\evil.com/x.js`,
      'https://user:pw@evil.com/x.js',
      'https://evil.example/worklet.js',
      'http://localhost.evil.example/x.js',
    ];
    for (const u of rejected) {
      expect(isSafeSameOriginWorkletUrl(u), JSON.stringify(u)).toBe(false);
    }

    const accepted = [
      './a.js',
      '/assets/a.js',
      'assets/a.js',
      '  /assets/a.js  ',
      '../assets/a.js',
      '/assets/a.js?v=1',
      `${origin}/assets/a.js`,
    ];
    for (const u of accepted) {
      expect(isSafeSameOriginWorkletUrl(u), JSON.stringify(u)).toBe(true);
    }
  });

  it('createCupMicCapture ưu tiên AudioWorkletNode (0 lần gọi createScriptProcessor), nhận PCM 320 mẫu và dọn sạch khi stop() (K156)', async () => {
    const stopTrack = vi.fn();
    const closeCtx = vi.fn().mockResolvedValue(undefined);
    const addModule = vi.fn().mockResolvedValue(undefined);
    const createScriptProcessor = vi.fn();
    const srcConnect = vi.fn();
    const srcDisconnect = vi.fn();
    const gainConnect = vi.fn();
    const gainDisconnect = vi.fn();
    const workletConnect = vi.fn();
    const workletDisconnect = vi.fn();
    const portPostMessage = vi.fn();
    const portClose = vi.fn();

    interface FakePort {
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }
    let capturedPort: FakePort | null = null;
    const workletCtorSpy = vi.fn();

    class MockAudioWorkletNode {
      port: FakePort;
      connect = workletConnect;
      disconnect = workletDisconnect;
      constructor(ctx: unknown, name: string, opts?: unknown) {
        workletCtorSpy(ctx, name, opts);
        this.port = {
          onmessage: null,
          postMessage: portPostMessage,
          close: portClose,
        };
        capturedPort = this.port;
      }
    }

    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: mockEnumerateXvf() } });
    vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 48_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: closeCtx,
          destination: { kind: 'destination' },
          audioWorklet: { addModule },
          createMediaStreamSource: vi.fn(() => ({
            connect: srcConnect,
            disconnect: srcDisconnect,
          })),
          createScriptProcessor,
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: gainConnect,
            disconnect: gainDisconnect,
          })),
        };
      }),
    );

    const onSamples = vi.fn();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const cap = createCupMicCapture({ onSamples });
    expect(await cap.start()).toBe(true);
    expect(cap.isCapturing()).toBe(true);

    // 1. Đã nạp module AudioWorklet bằng URL an toàn cùng nguồn, 0 lần dùng ScriptProcessorNode
    expect(addModule).toHaveBeenCalledTimes(1);
    const loadedUrl = String(addModule.mock.calls[0][0]);
    expect(isSafeSameOriginWorkletUrl(loadedUrl)).toBe(true);
    expect(loadedUrl.startsWith('blob:')).toBe(false);
    expect(loadedUrl.startsWith('data:')).toBe(false);
    expect(createScriptProcessor).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    // 2. Tạo đúng processor 'cup-mic-processor' kèm processorOptions
    expect(workletCtorSpy).toHaveBeenCalledTimes(1);
    expect(workletCtorSpy.mock.calls[0][1]).toBe('cup-mic-processor');
    expect(workletCtorSpy.mock.calls[0][2]).toEqual({
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: 16_000,
        chunkSamples: 320,
      },
    });
    expect(srcConnect).toHaveBeenCalledTimes(1);
    expect(workletConnect).toHaveBeenCalledTimes(1);
    expect(gainConnect).toHaveBeenCalledTimes(1);

    // 3. Nhận khung ArrayBuffer 640 byte (320 mẫu i16) từ port và bỏ qua tin sai định dạng
    expect(capturedPort).not.toBeNull();
    capturedPort!.onmessage?.({ data: { type: 'unknown' } } as MessageEvent);
    capturedPort!.onmessage?.({
      data: { type: 'pcm', buffer: new ArrayBuffer(4), sampleCount: 320 },
    } as MessageEvent);
    expect(onSamples).not.toHaveBeenCalled();

    const frame = new Int16Array(320);
    for (let i = 0; i < 320; i += 1) {
      frame[i] = i - 160;
    }
    capturedPort!.onmessage?.({
      data: { type: 'pcm', buffer: frame.buffer, sampleCount: 320 },
    } as MessageEvent);
    expect(onSamples).toHaveBeenCalledTimes(1);
    expect(onSamples.mock.calls[0][0]).toHaveLength(320);
    expect(onSamples.mock.calls[0][0][0]).toBe(-160);
    expect(onSamples.mock.calls[0][0][319]).toBe(159);

    // 4. Dọn sạch: gửi { type: 'stop' }, đóng port, disconnect node, dừng track, đóng AudioContext
    cap.stop();
    expect(cap.isCapturing()).toBe(false);
    expect(portPostMessage).toHaveBeenCalledWith({ type: 'stop' });
    expect(capturedPort!.onmessage).toBeNull();
    expect(portClose).toHaveBeenCalledTimes(1);
    expect(workletDisconnect).toHaveBeenCalledTimes(1);
    expect(srcDisconnect).toHaveBeenCalledTimes(1);
    expect(gainDisconnect).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalledTimes(1);
  });

  it('createCupMicCapture chống race khi gọi stop() giữa lúc await audioWorklet.addModule() (K156)', async () => {
    const stopTrack = vi.fn();
    const closeCtx = vi.fn().mockResolvedValue(undefined);
    let resolveAddModule!: () => void;
    const addModule = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAddModule = resolve;
        }),
    );
    const workletCtorSpy = vi.fn();

    class MockAudioWorkletNode {
      constructor(...args: unknown[]) {
        workletCtorSpy(...args);
      }
    }

    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: mockEnumerateXvf(),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack }],
        }),
      },
    });
    vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 48_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: closeCtx,
          destination: {},
          audioWorklet: { addModule },
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const cap = createCupMicCapture({ onSamples: vi.fn() });
    const startPromise = cap.start();
    // Chờ tới lúc addModule đã được gọi nhưng chưa hoàn tất
    await vi.waitFor(() => {
      expect(addModule).toHaveBeenCalledTimes(1);
    });

    cap.stop();
    resolveAddModule();

    expect(await startPromise).toBe(false);
    expect(cap.isCapturing()).toBe(false);
    expect(workletCtorSpy).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalled();
  });

  it('LA12: start() cũ bị bỏ (stop() rồi start() lại) thức dậy muộn không được đóng AudioContext hay dừng track của start() mới', async () => {
    type FakeCtx = { close: ReturnType<typeof vi.fn>; resolveResume: () => void };
    const contexts: FakeCtx[] = [];
    const trackStops: Array<ReturnType<typeof vi.fn>> = [];
    const getUserMedia = vi.fn(async () => {
      const stop = vi.fn();
      trackStops.push(stop);
      return { getTracks: () => [{ stop }] };
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: mockEnumerateXvf() } });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        let resolveResume!: () => void;
        const resumed = new Promise<void>((resolve) => {
          resolveResume = resolve;
        });
        const close = vi.fn().mockResolvedValue(undefined);
        contexts.push({ close, resolveResume });
        return {
          sampleRate: 48_000,
          state: 'suspended',
          resume: vi.fn(() => resumed),
          close,
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() })),
          createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })),
        };
      }),
    );

    const cap = createCupMicCapture({ onSamples: vi.fn() });
    const start1 = cap.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(1));

    cap.stop();
    const start2 = cap.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(2));

    // start() #1 thức dậy trước, khi start() #2 vẫn đang chờ resume().
    contexts[0].resolveResume();
    expect(await start1).toBe(false);
    expect(contexts[1].close).not.toHaveBeenCalled();
    expect(trackStops[1]).not.toHaveBeenCalled();

    contexts[1].resolveResume();
    expect(await start2).toBe(true);
    expect(cap.isCapturing()).toBe(true);
    expect(contexts[1].close).not.toHaveBeenCalled();
    expect(trackStops[1]).not.toHaveBeenCalled();
    // Phần của start() #1 đã được stop() dọn đúng một lần, không bị dọn lại.
    expect(trackStops[0]).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);

    cap.stop();
    expect(trackStops[1]).toHaveBeenCalledTimes(1);
    expect(contexts[1].close).toHaveBeenCalledTimes(1);
  });

  it('LA12: start() cũ bị bỏ gặp lỗi muộn (resume() reject) thì trả false, không báo onError và không dọn tài nguyên của start() mới', async () => {
    type FakeCtx = {
      close: ReturnType<typeof vi.fn>;
      resolveResume: () => void;
      rejectResume: (err: Error) => void;
    };
    const contexts: FakeCtx[] = [];
    const trackStops: Array<ReturnType<typeof vi.fn>> = [];
    const getUserMedia = vi.fn(async () => {
      const stop = vi.fn();
      trackStops.push(stop);
      return { getTracks: () => [{ stop }] };
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: mockEnumerateXvf() } });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        let resolveResume!: () => void;
        let rejectResume!: (err: Error) => void;
        const resumed = new Promise<void>((resolve, reject) => {
          resolveResume = resolve;
          rejectResume = reject;
        });
        const close = vi.fn().mockResolvedValue(undefined);
        contexts.push({ close, resolveResume, rejectResume });
        return {
          sampleRate: 48_000,
          state: 'suspended',
          resume: vi.fn(() => resumed),
          close,
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() })),
          createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })),
        };
      }),
    );

    const onError = vi.fn();
    const cap = createCupMicCapture({ onSamples: vi.fn(), onError });
    const start1 = cap.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(1));

    cap.stop();
    const start2 = cap.start();
    await vi.waitFor(() => expect(contexts).toHaveLength(2));

    // start() #1 thức dậy bằng lỗi khi start() #2 vẫn đang chờ resume(): đi vào nhánh catch đã bị thay thế.
    contexts[0].rejectResume(new Error('resume hỏng muộn'));
    expect(await start1).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(contexts[1].close).not.toHaveBeenCalled();
    expect(trackStops[1]).not.toHaveBeenCalled();

    contexts[1].resolveResume();
    expect(await start2).toBe(true);
    expect(cap.isCapturing()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    cap.stop();
  });

  it('createCupMicCapture từ chối fail-closed URL blob:/data: thay vì lén chạy addModule hay lùi về ScriptProcessorNode (K156)', async () => {
    const stopTrack = vi.fn();
    const addModule = vi.fn();
    const createScriptProcessor = vi.fn();
    const onError = vi.fn();

    class MockAudioWorkletNode {}

    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: mockEnumerateXvf(),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack }],
        }),
      },
    });
    vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 48_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          audioWorklet: { addModule },
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor,
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const cap = createCupMicCapture({
      onSamples: vi.fn(),
      onError,
      workletModuleUrl: 'blob:http://127.0.0.1:9444/fake-worklet',
    });

    expect(await cap.start()).toBe(false);
    expect(cap.isCapturing()).toBe(false);
    expect(addModule).not.toHaveBeenCalled();
    expect(createScriptProcessor).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('nhánh dự phòng ScriptProcessorNode (Q145-1) ghi logger.warn và dùng StreamingPcm16Resampler lọc dập 12 kHz >= 45 dB (K156)', async () => {
    const fakeProc: {
      onaudioprocess: ((ev: AudioProcessingEvent) => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    } = {
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };

    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: mockEnumerateXvf(),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });
    vi.stubGlobal('AudioWorkletNode', undefined);
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 48_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => fakeProc),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const collected: number[] = [];
    const cap = createCupMicCapture({
      onSamples: (samples) => {
        collected.push(...samples);
      },
    });

    expect(await cap.start()).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Đẩy 4 khối 1024 mẫu (4096 mẫu @ 48 kHz) sóng sin 12 kHz biên độ 0.8 (nội suy cũ sẽ gập nguyên về 4 kHz ~26 214)
    let sampleIdx = 0;
    for (let blk = 0; blk < 4; blk += 1) {
      const buf = new Float32Array(1024);
      for (let i = 0; i < buf.length; i += 1) {
        buf[i] = 0.8 * Math.sin((2 * Math.PI * 12_000 * sampleIdx) / 48_000);
        sampleIdx += 1;
      }
      fakeProc.onaudioprocess?.({
        inputBuffer: { getChannelData: () => buf },
      } as unknown as AudioProcessingEvent);
    }

    // Bỏ qua 16 mẫu khởi động đầu (trễ nhóm FIR), đo biên độ đỉnh dải chặn: phải suy giảm >= 45 dB (< 147 so với 26 214)
    expect(collected.length).toBeGreaterThanOrEqual(960);
    let steadyPeak = 0;
    for (let i = 32; i < collected.length; i += 1) {
      steadyPeak = Math.max(steadyPeak, Math.abs(collected[i]));
    }
    const attenuationDb = 20 * Math.log10((0.8 * 32767) / Math.max(1, steadyPeak));
    expect(attenuationDb).toBeGreaterThanOrEqual(45);

    cap.stop();
  });

  it('KA84: matchesXvf3800MicLabel và selectXvf3800MicDevice lọc pseudo-device và fail-closed ở mọi ca lỗi', () => {
    expect(matchesXvf3800MicLabel('reSpeaker XVF3800 4-Mic Array')).toBe(true);
    expect(matchesXvf3800MicLabel('ReSpeaker USB Mic')).toBe(true);
    expect(matchesXvf3800MicLabel('HD Webcam USB')).toBe(false);

    // 1. Một XVF3800 thật + pseudo-device 'default' / 'communications' / rỗng -> chọn đúng id thật
    expect(
      selectXvf3800MicDevice([
        { kind: 'audiooutput', deviceId: 'spk-xvf', label: 'reSpeaker XVF3800 Speaker' },
        { kind: 'audioinput', deviceId: 'default', label: 'Default - reSpeaker XVF3800' },
        { kind: 'audioinput', deviceId: 'communications', label: 'Communications - reSpeaker XVF3800' },
        { kind: 'audioinput', deviceId: '', label: 'reSpeaker XVF3800' },
        { kind: 'audioinput', deviceId: 'xvf-real-1', label: 'reSpeaker XVF3800 4-Mic Array' },
        { kind: 'audioinput', deviceId: 'mic-other', label: 'Built-in Microphone' },
      ]),
    ).toEqual({
      ok: true,
      deviceId: 'xvf-real-1',
      label: 'reSpeaker XVF3800 4-Mic Array',
    });

    // 2. 0 XVF3800 -> not_found (tuyệt đối không trả 'default' hay mic khác)
    expect(
      selectXvf3800MicDevice([
        { kind: 'audioinput', deviceId: 'default', label: 'Default - Built-in Microphone' },
        { kind: 'audioinput', deviceId: 'mic-other', label: 'Built-in Microphone' },
      ]),
    ).toEqual({ ok: false, reason: 'not_found', count: 0 });

    // 3. 2 XVF3800 thật -> ambiguous
    expect(
      selectXvf3800MicDevice([
        { kind: 'audioinput', deviceId: 'xvf-1', label: 'reSpeaker XVF3800 #1' },
        { kind: 'audioinput', deviceId: 'xvf-2', label: 'reSpeaker XVF3800 #2' },
      ]),
    ).toEqual({ ok: false, reason: 'ambiguous', count: 2 });

    // 4. Toàn bộ nhãn rỗng -> no_labels
    expect(
      selectXvf3800MicDevice([
        { kind: 'audioinput', deviceId: 'default', label: '' },
        { kind: 'audioinput', deviceId: 'real-1', label: '' },
      ]),
    ).toEqual({ ok: false, reason: 'no_labels', count: 0 });

    // 5. Chỉ có pseudo-device dù có nhãn XVF3800 -> not_found (không bao giờ chọn 'default')
    expect(
      selectXvf3800MicDevice([
        { kind: 'audioinput', deviceId: 'default', label: 'Default - reSpeaker XVF3800' },
        { kind: 'audioinput', deviceId: 'communications', label: 'Communications - reSpeaker XVF3800' },
      ]),
    ).toEqual({ ok: false, reason: 'not_found', count: 0 });

    // 6. Không có audioinput nào -> not_found; kiểm câu báo lỗi no_labels
    expect(selectXvf3800MicDevice([])).toEqual({ ok: false, reason: 'not_found', count: 0 });
    expect(describeXvf3800MicSelectionError({ ok: false, reason: 'no_labels', count: 0 })).toContain(
      'chưa cấp quyền',
    );
  });

  it('KA84: không gọi getUserMedia khi không tìm thấy XVF3800 hoặc khi mơ hồ', async () => {
    const getUserMedia = vi.fn();
    const onError = vi.fn();
    const cases: Array<Array<{ kind: string; deviceId: string; label: string }>> = [
      [{ kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' }],
      [
        { kind: 'audioinput', deviceId: 'xvf-1', label: 'reSpeaker XVF3800 A' },
        { kind: 'audioinput', deviceId: 'xvf-2', label: 'reSpeaker XVF3800 B' },
      ],
    ];

    for (const devices of cases) {
      const enumerateDevices = vi.fn().mockResolvedValue(devices);
      vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices, getUserMedia } });
      const cap = createCupMicCapture({ onSamples: vi.fn(), onError });
      expect(await cap.start()).toBe(false);
      expect(cap.isCapturing()).toBe(false);
      cap.dispose?.();
    }
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('KA84: no_labels mở khoá nhãn bằng đúng 1 lần getUserMedia({ audio: true }), dừng track trước khi mở exact deviceId', async () => {
    const probeTrackStop = vi.fn();
    const mainTrackStop = vi.fn();
    const probeStream = { getTracks: () => [{ stop: probeTrackStop }] };
    const mainStream = { getTracks: () => [{ stop: mainTrackStop }] };
    let probeStoppedBeforeExactOpen = false;
    let callIdx = 0;

    const enumerateDevices = vi
      .fn()
      .mockResolvedValueOnce([{ kind: 'audioinput', deviceId: '', label: '' }])
      .mockResolvedValueOnce([
        { kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' },
        { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
      ]);
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      callIdx += 1;
      if (callIdx === 1) {
        expect(constraints).toEqual({ audio: true });
        return probeStream;
      }
      probeStoppedBeforeExactOpen = probeTrackStop.mock.calls.length === 1;
      return mainStream;
    });

    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices, getUserMedia } });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 16_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => ({
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const onSamples = vi.fn();
    const onError = vi.fn();
    const cap = createCupMicCapture({ onSamples, onError });
    expect(await cap.start()).toBe(true);
    expect(enumerateDevices).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(probeTrackStop).toHaveBeenCalledTimes(1);
    expect(probeStoppedBeforeExactOpen).toBe(true);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: MOCK_XVF_DEVICE_ID },
      },
    });
    expect(onSamples).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    cap.dispose?.();
    expect(mainTrackStop).toHaveBeenCalledTimes(1);
  });

  it('KA84: no_labels bị từ chối quyền hoặc mở khoá vẫn không thấy XVF3800 thì báo lỗi và không lặp', async () => {
    // 1. Từ chối quyền ở lần mở khoá
    const enumerateDenied = vi
      .fn()
      .mockResolvedValue([{ kind: 'audioinput', deviceId: '', label: '' }]);
    const getUserMediaDenied = vi.fn().mockRejectedValue(new Error('Permission denied'));
    const onErrorDenied = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: enumerateDenied, getUserMedia: getUserMediaDenied },
    });
    const capDenied = createCupMicCapture({ onSamples: vi.fn(), onError: onErrorDenied });
    expect(await capDenied.start()).toBe(false);
    expect(getUserMediaDenied).toHaveBeenCalledTimes(1);
    expect(onErrorDenied).toHaveBeenCalledTimes(1);
    expect(String(onErrorDenied.mock.calls[0][0])).toContain('quyền micro');
    capDenied.dispose?.();

    // 2. Mở khoá được nhưng danh sách vẫn không có XVF3800 -> dừng track, không mở mic khác, không lặp
    const probeStop = vi.fn();
    const enumerateMissing = vi
      .fn()
      .mockResolvedValueOnce([{ kind: 'audioinput', deviceId: '', label: '' }])
      .mockResolvedValueOnce([{ kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' }]);
    const getUserMediaMissing = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: probeStop }] });
    const onErrorMissing = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: enumerateMissing, getUserMedia: getUserMediaMissing },
    });
    const capMissing = createCupMicCapture({ onSamples: vi.fn(), onError: onErrorMissing });
    expect(await capMissing.start()).toBe(false);
    expect(getUserMediaMissing).toHaveBeenCalledTimes(1);
    expect(probeStop).toHaveBeenCalledTimes(1);
    expect(onErrorMissing).toHaveBeenCalledTimes(1);
    capMissing.dispose?.();
  });

  it('KA84: devicechange khi XVF3800 biến mất thì dừng thu; xuất hiện lại lúc đang tắt thì không tự bật mic', async () => {
    let devices: Array<{ kind: string; deviceId: string; label: string }> = [
      { kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' },
      { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    const listeners = new Set<() => void>();
    const stopTrack = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    });
    const enumerateDevices = vi.fn(async () => devices);
    const addEventListener = vi.fn((type: string, cb: () => void) => {
      if (type === 'devicechange') listeners.add(cb);
    });
    const removeEventListener = vi.fn((type: string, cb: () => void) => {
      if (type === 'devicechange') listeners.delete(cb);
    });

    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices, getUserMedia, addEventListener, removeEventListener },
    });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 16_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => ({
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const onError = vi.fn();
    const cap = createCupMicCapture({ onSamples: vi.fn(), onError });
    expect(addEventListener).toHaveBeenCalledWith('devicechange', expect.any(Function));

    // Khi đang tắt mic: XVF3800 biến mất rồi xuất hiện lại -> KHÔNG gọi getUserMedia, KHÔNG tự bật
    devices = [{ kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' }];
    listeners.forEach((cb) => cb());
    devices = [
      { kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' },
      { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    listeners.forEach((cb) => cb());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(cap.isCapturing()).toBe(false);

    // Đang thu từ XVF3800 -> XVF3800 biến mất -> dừng thu + báo lỗi; cắm lại -> không tự bật
    expect(await cap.start()).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    devices = [{ kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' }];
    listeners.forEach((cb) => cb());
    await vi.waitFor(() => {
      expect(cap.isCapturing()).toBe(false);
    });
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // XVF3800 xuất hiện lại sau khi đã dừng -> vẫn KHÔNG tự mở lại mic
    devices = [
      { kind: 'audioinput', deviceId: 'other', label: 'Generic USB Mic' },
      { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    listeners.forEach((cb) => cb());
    await Promise.resolve();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(cap.isCapturing()).toBe(false);

    cap.dispose?.();
    expect(removeEventListener).toHaveBeenCalledWith('devicechange', expect.any(Function));
  });

  it('KA84: bao phủ đủ nhánh lỗi và race của enumerateDevices / devicechange / no_labels', async () => {
    // 1. start() thiếu enumerateDevices -> fail-closed
    const onErrNoEnum = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    const capNoEnum = createCupMicCapture({ onSamples: vi.fn(), onError: onErrNoEnum });
    expect(await capNoEnum.start()).toBe(false);
    expect(onErrNoEnum).toHaveBeenCalledTimes(1);
    expect(String(onErrNoEnum.mock.calls[0][0])).toContain('enumerateDevices');
    capNoEnum.dispose?.();

    // 2. stop() giữa lúc chờ enumerateDevices lần 1
    let resolveEnum1!: (d: Array<{ kind: string; deviceId: string; label: string }>) => void;
    const enum1 = vi.fn(
      () =>
        new Promise<Array<{ kind: string; deviceId: string; label: string }>>((resolve) => {
          resolveEnum1 = resolve;
        }),
    );
    const gum1 = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: enum1, getUserMedia: gum1 } });
    const capRace1 = createCupMicCapture({ onSamples: vi.fn() });
    const p1 = capRace1.start();
    capRace1.stop();
    resolveEnum1([{ kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' }]);
    expect(await p1).toBe(false);
    expect(gum1).not.toHaveBeenCalled();
    capRace1.dispose?.();

    // 3. stop() giữa lúc chờ probe getUserMedia (no_labels) -> dừng track probe, không enumerate lần 2
    const probeStop2 = vi.fn();
    let resolveProbe!: (s: { getTracks: () => Array<{ stop: () => void }> }) => void;
    const enum2 = vi.fn().mockResolvedValue([{ kind: 'audioinput', deviceId: '', label: '' }]);
    const gum2 = vi.fn(
      () =>
        new Promise<{ getTracks: () => Array<{ stop: () => void }> }>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: enum2, getUserMedia: gum2 } });
    const capRace2 = createCupMicCapture({ onSamples: vi.fn() });
    const p2 = capRace2.start();
    await vi.waitFor(() => expect(gum2).toHaveBeenCalledTimes(1));
    capRace2.stop();
    resolveProbe({ getTracks: () => [{ stop: probeStop2 }] });
    expect(await p2).toBe(false);
    expect(probeStop2).toHaveBeenCalledTimes(1);
    expect(enum2).toHaveBeenCalledTimes(1);
    capRace2.dispose?.();

    // 4. stop() giữa lúc chờ enumerateDevices lần 2 sau probe
    const probeStop3 = vi.fn();
    let resolveEnum3!: (d: Array<{ kind: string; deviceId: string; label: string }>) => void;
    const enum3 = vi
      .fn()
      .mockResolvedValueOnce([{ kind: 'audioinput', deviceId: '', label: '' }])
      .mockImplementationOnce(
        () =>
          new Promise<Array<{ kind: string; deviceId: string; label: string }>>((resolve) => {
            resolveEnum3 = resolve;
          }),
      );
    const gum3 = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: probeStop3 }] });
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: enum3, getUserMedia: gum3 } });
    const capRace3 = createCupMicCapture({ onSamples: vi.fn() });
    const p3 = capRace3.start();
    await vi.waitFor(() => expect(enum3).toHaveBeenCalledTimes(2));
    capRace3.stop();
    resolveEnum3([{ kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' }]);
    expect(await p3).toBe(false);
    expect(probeStop3).toHaveBeenCalledTimes(1);
    expect(gum3).toHaveBeenCalledTimes(1);
    capRace3.dispose?.();

    // 5. devicechange: đổi deviceId khác, enumerateDevices lỗi, và mất enumerateDevices + đổi đối tượng mediaDevices
    const listeners = new Set<() => void>();
    const removeOld = vi.fn();
    let currentDevices: Array<{ kind: string; deviceId: string; label: string }> = [
      { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    let shouldRejectEnum = false;
    const mdA: Record<string, unknown> = {
      enumerateDevices: vi.fn(async () => {
        if (shouldRejectEnum) throw new Error('enum boom');
        return currentDevices;
      }),
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'devicechange') listeners.add(cb);
      }),
      removeEventListener: removeOld,
    };
    vi.stubGlobal('navigator', { mediaDevices: mdA });
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function MockAudioContext() {
        return {
          sampleRate: 16_000,
          state: 'running',
          resume: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          destination: {},
          createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
          createScriptProcessor: vi.fn(() => ({
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
          createGain: vi.fn(() => ({
            gain: { value: 1 },
            connect: vi.fn(),
            disconnect: vi.fn(),
          })),
        };
      }),
    );

    const onError = vi.fn();
    const capDc = createCupMicCapture({ onSamples: vi.fn(), onError });
    // Đổi deviceId sang thiết bị XVF khác -> dừng thu + báo thay đổi
    expect(await capDc.start()).toBe(true);
    currentDevices = [
      { kind: 'audioinput', deviceId: 'xvf-new-id', label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    listeners.forEach((cb) => cb());
    await vi.waitFor(() => expect(capDc.isCapturing()).toBe(false));
    expect(String(onError.mock.calls.at(-1)?.[0])).toContain('đã thay đổi');

    // enumerateDevices bị reject trong devicechange -> dừng thu + báo lỗi
    currentDevices = [
      { kind: 'audioinput', deviceId: MOCK_XVF_DEVICE_ID, label: 'reSpeaker XVF3800 4-Mic Array' },
    ];
    expect(await capDc.start()).toBe(true);
    shouldRejectEnum = true;
    listeners.forEach((cb) => cb());
    await vi.waitFor(() => expect(capDc.isCapturing()).toBe(false));
    expect(String(onError.mock.calls.at(-1)?.[0])).toContain('enum boom');

    // Đổi sang mediaDevices mới (gỡ listener cũ) rồi mất enumerateDevices khi devicechange
    shouldRejectEnum = false;
    const listenersB = new Set<() => void>();
    const mdB: Record<string, unknown> = {
      enumerateDevices: vi.fn(async () => currentDevices),
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'devicechange') listenersB.add(cb);
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('navigator', { mediaDevices: mdB });
    expect(await capDc.start()).toBe(true);
    expect(removeOld).toHaveBeenCalledWith('devicechange', expect.any(Function));
    delete mdB.enumerateDevices;
    listenersB.forEach((cb) => cb());
    expect(capDc.isCapturing()).toBe(false);
    expect(String(onError.mock.calls.at(-1)?.[0])).toContain('Không thể kiểm tra lại');
    capDc.dispose?.();
  });

  it('LC10 [an ninh]: loại nguồn .monitor / Monitor of / alsa_output khỏi nhận diện mic XVF3800', () => {
    expect(matchesXvf3800MicLabel('Monitor of reSpeaker XVF3800 4-Mic Array Analog Stereo')).toBe(false);
    expect(matchesXvf3800MicLabel('alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo.monitor')).toBe(
      false,
    );
    expect(matchesXvf3800MicLabel('reSpeaker XVF3800 4-Mic Array Mono')).toBe(true);

    // 1. Có cả nguồn monitor loa lẫn mic XVF3800 thật -> bỏ qua monitor, chọn đúng mic thật (không bị ambiguous)
    expect(
      selectXvf3800MicDevice([
        {
          kind: 'audioinput',
          deviceId: 'xvf-monitor-id',
          label: 'Monitor of reSpeaker XVF3800 4-Mic Array Analog Stereo',
        },
        {
          kind: 'audioinput',
          deviceId: 'alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo.monitor',
          label: 'reSpeaker XVF3800 4-Mic Array',
        },
        {
          kind: 'audioinput',
          deviceId: 'xvf-real-mic',
          label: 'reSpeaker XVF3800 4-Mic Array Mono',
        },
      ]),
    ).toEqual({
      ok: true,
      deviceId: 'xvf-real-mic',
      label: 'reSpeaker XVF3800 4-Mic Array Mono',
    });

    // 2. Chỉ có nguồn .monitor (không có mic thật) -> fail-closed not_found
    expect(
      selectXvf3800MicDevice([
        {
          kind: 'audioinput',
          deviceId: 'xvf-monitor-id',
          label: 'Monitor of reSpeaker XVF3800 4-Mic Array Analog Stereo',
        },
        {
          kind: 'audioinput',
          deviceId: 'alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo.monitor',
          label: 'reSpeaker XVF3800 4-Mic Array',
        },
      ]),
    ).toEqual({ ok: false, reason: 'not_found', count: 0 });
  });

  it('LG04-509-1: isMonitorAudioSource chặn cả deviceId có tiền tố backend chứa alsa_output. (vd. pipewire:alsa_output.*)', () => {
    const prefixedMonitorId = 'pipewire:alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo';
    expect(isMonitorAudioSource('reSpeaker XVF3800', prefixedMonitorId)).toBe(true);
    expect(isMonitorAudioSource('reSpeaker XVF3800', 'pulse:alsa_output.pci-0000_00_1f.3.analog-stereo')).toBe(true);
    expect(
      isMonitorAudioSource(
        'reSpeaker XVF3800',
        'pipewire:alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback',
      ),
    ).toBe(false);

    // Chỉ có thiết bị loopback có tiền tố pipewire: -> fail-closed not_found
    expect(
      selectXvf3800MicDevice([
        {
          kind: 'audioinput',
          deviceId: prefixedMonitorId,
          label: 'reSpeaker XVF3800',
        },
      ]),
    ).toEqual({ ok: false, reason: 'not_found', count: 0 });

    // Khi đi kèm micro XVF3800 thật -> loại thiết bị loopback có tiền tố, chọn đúng micro thật
    expect(
      selectXvf3800MicDevice([
        {
          kind: 'audioinput',
          deviceId: prefixedMonitorId,
          label: 'reSpeaker XVF3800',
        },
        {
          kind: 'audioinput',
          deviceId: 'pipewire:alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback',
          label: 'reSpeaker XVF3800 4-Mic Array Mono',
        },
      ]),
    ).toEqual({
      ok: true,
      deviceId: 'pipewire:alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback',
      label: 'reSpeaker XVF3800 4-Mic Array Mono',
    });
  });
});
