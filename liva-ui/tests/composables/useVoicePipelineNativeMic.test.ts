import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type OnFrame = (raw: Float32Array, clean: Float32Array) => void;
const startNativeMic = vi.fn();
const invoke = vi.fn().mockResolvedValue(undefined);
const getUserMedia = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
vi.mock('../../src/utils/nativeMic', async (original) => ({
  ...(await original<typeof import('../../src/utils/nativeMic')>()),
  startNativeMic: (...args: unknown[]) => startNativeMic(...args),
}));

class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  static last: FakeWorker;
  postMessage = vi.fn((message: { type: string }) => {
    if (message.type === 'init') {
      setTimeout(() => this.onmessage?.({ data: { type: 'ready', success: true } }), 0);
    }
  });
  terminate = vi.fn();
  constructor() {
    FakeWorker.last = this;
    setTimeout(() => this.onmessage?.({ data: { type: 'loaded' } }), 0);
  }
}

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

describe('useVoicePipeline với micro từ core (macOS)', () => {
  let stopMic: ReturnType<typeof vi.fn>;
  let feed: OnFrame;

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    stopMic = vi.fn().mockResolvedValue(undefined);
    startNativeMic.mockReset().mockImplementation(async (_name: unknown, onFrame: OnFrame) => {
      feed = onFrame;
      return { deviceName: 'Micrô MacBook Air', stop: stopMic };
    });
    invoke.mockClear();
    getUserMedia.mockReset().mockRejectedValue(Object.assign(new Error('x'), { name: 'NotFoundError' }));
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('navigator', { userAgent: MAC_UA, mediaDevices: { getUserMedia } });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.unstubAllGlobals();
  });

  async function pipeline() {
    const { useVoicePipeline } = await import('../../src/composables/useVoicePipeline');
    return useVoicePipeline();
  }

  it('không mở micro của WebView; âm thô đi tới core, âm sạch đi tới bộ đánh thức', async () => {
    const voice = await pipeline();
    await voice.startPipeline();
    expect(voice.isReady.value).toBe(true);
    expect(voice.state.value).toBe('PASSIVE');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(startNativeMic).toHaveBeenCalledWith(null, expect.any(Function));

    const raw = new Float32Array(256).fill(0.5);
    const clean = new Float32Array(256).fill(0.25);
    feed(raw, clean);
    const audio = FakeWorker.last.postMessage.mock.calls
      .map(([m]) => m as { type: string; data?: { audio: ArrayBuffer } })
      .find((m) => m.type === 'audio');
    expect(new Float32Array(audio?.data?.audio as ArrayBuffer)[0]).toBe(0.25);
    expect(voice.volumeLevel.value).toBeGreaterThan(0.5);

    voice.state.value = 'ACTIVE';
    feed(raw, clean);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('voice_mic_chunk', {
        seqId: 0,
        samples: Array.from(raw),
      })
    );

    await voice.stopPipeline();
    expect(stopMic).toHaveBeenCalledTimes(1);
  });

  it('core không hỗ trợ thì quay về getUserMedia như cũ', async () => {
    startNativeMic.mockResolvedValue(null);
    const voice = await pipeline();
    await voice.startPipeline();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('không phải macOS thì không hỏi core', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0', mediaDevices: { getUserMedia } });
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('thiếu quyền thì báo đúng loại lỗi, không thử mở micro khác', async () => {
    const { NativeMicStartError } = await import('../../src/utils/nativeMic');
    startNativeMic.mockRejectedValue(new NativeMicStartError('permission', 'Chưa cấp quyền'));
    const voice = await pipeline();
    await voice.startPipeline();
    expect(voice.pipelineErrorKind.value).toBe('permission');
    expect(voice.pipelineError.value).toBe('Chưa cấp quyền');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('micro đã chọn bị rút ra thì dùng micro mặc định và báo cho người dùng', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    localStorage.setItem(
      'liva_voice_input_device_name',
      JSON.stringify({ id: 'abc', name: 'Micro USB' })
    );
    const { NativeMicStartError } = await import('../../src/utils/nativeMic');
    startNativeMic.mockRejectedValueOnce(new NativeMicStartError('no-device', ''));
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic.mock.calls.map(([name]) => name)).toEqual(['Micro USB', null]);
    expect(voice.isReady.value).toBe(true);
    expect(voice.inputDeviceFallbackNotice.value).not.toBe('');
  });

  it('không biết tên micro đã chọn thì để WebView mở đúng micro đó', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic).not.toHaveBeenCalled();
    expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({ exact: 'abc' });
  });

  it('dừng trong lúc core đang mở thì micro vừa mở phải đóng lại', async () => {
    let open: (mic: unknown) => void = () => {};
    startNativeMic.mockReturnValue(new Promise((resolve) => (open = resolve)));
    const voice = await pipeline();
    const starting = voice.startPipeline();
    await vi.waitFor(() => expect(startNativeMic).toHaveBeenCalled());
    await voice.stopPipeline();
    open({ deviceName: 'x', stop: stopMic });
    await starting;
    expect(stopMic).toHaveBeenCalledTimes(1);
    expect(voice.state.value).toBe('OFF');
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
