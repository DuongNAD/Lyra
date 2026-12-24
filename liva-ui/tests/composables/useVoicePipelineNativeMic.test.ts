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
    localStorage.setItem('liva_wake_by_name', '1');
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

  async function pipeline(options?: { bypassSoftwareMute?: boolean }) {
    const { useVoicePipeline } = await import('../../src/composables/useVoicePipeline');
    return useVoicePipeline(options);
  }

  function chooseMic(name: string) {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    localStorage.setItem('liva_voice_input_device_name', JSON.stringify({ id: 'abc', name }));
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

  it('tắt gọi tên: tiếng rảnh không vào bộ đánh thức, và micro lõi được nhả để "Hey Siri" dùng', async () => {
    localStorage.removeItem('liva_wake_by_name');
    const voice = await pipeline();
    await voice.startPipeline();
    const worker = FakeWorker.last;
    feed(new Float32Array(256).fill(0.5), new Float32Array(256).fill(0.5));
    expect(worker.postMessage.mock.calls.some(([m]) => m.type === 'audio')).toBe(false);
    expect(stopMic).not.toHaveBeenCalled();

    // Đồng hồ thật: `MIC_IDLE_RELEASE_MS` = 1,5 s.
    await vi.waitFor(() => expect(voice.state.value).toBe('OFF'), { timeout: 3000 });
    expect(stopMic).toHaveBeenCalledTimes(1);
  });

  it('nói liền sau tên: phần giữ lại gửi về lõi là âm thô, không phải bản đã khử ồn', async () => {
    let reply: (value: unknown) => void = () => {};
    invoke.mockImplementation((command: string) =>
      command === 'voice_wake_probe'
        ? new Promise((resolve) => (reply = resolve))
        : Promise.resolve(undefined)
    );
    try {
      const voice = await pipeline();
      voice.onWakeWordDetected(() => {});
      await voice.startPipeline();
      FakeWorker.last.onmessage?.({
        data: { type: 'candidate', audio: new Float32Array(256).buffer, ongoing: true },
      });
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('voice_wake_probe', expect.anything())
      );
      feed(new Float32Array(256).fill(0.5), new Float32Array(256).fill(0.25));
      reply({ matched: true, score: null, transcript: 'Hey Lyra' });
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('voice_mic_chunk', {
          seqId: 0,
          samples: Array(256).fill(0.5),
        })
      );
      expect(voice.state.value).toBe('ACTIVE');
      await voice.stopPipeline();
    } finally {
      invoke.mockReset().mockResolvedValue(undefined);
    }
  });

  it('có tiếng người dùng thì báo cho nhân vật; tiếng loa của Lyra thì không', async () => {
    const voice = await pipeline();
    await voice.startPipeline();
    voice.state.value = 'ACTIVE';
    const loud = new Float32Array(256).fill(0.1);
    const speak = () => {
      for (let i = 0; i < 6; i++) feed(loud, loud);
    };

    voice.muteWakeWord();
    speak();
    expect(voice.userSpeaking.value).toBe(false);

    voice.unmuteWakeWord();
    speak();
    expect(voice.userSpeaking.value).toBe(true);

    await voice.stopPipeline();
    expect(voice.userSpeaking.value).toBe(false);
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
    chooseMic('Micro USB');
    const { NativeMicStartError } = await import('../../src/utils/nativeMic');
    startNativeMic.mockRejectedValueOnce(new NativeMicStartError('no-device', ''));
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic.mock.calls.map(([name]) => name)).toEqual(['Micro USB', null]);
    expect(voice.isReady.value).toBe(true);
    expect(voice.inputDeviceFallbackNotice.value).not.toBe('');
  });

  it('micro mặc định cũng không mở được thì báo lỗi, không báo đã chuyển micro', async () => {
    chooseMic('Micro USB');
    const { NativeMicStartError } = await import('../../src/utils/nativeMic');
    startNativeMic
      .mockRejectedValueOnce(new NativeMicStartError('no-device', ''))
      .mockRejectedValueOnce(new NativeMicStartError('failure', 'Không mở được micro'));
    const voice = await pipeline();
    await expect(voice.startPipeline()).rejects.toThrow('Không mở được micro');
    expect(startNativeMic.mock.calls.map(([name]) => name)).toEqual(['Micro USB', null]);
    expect(voice.pipelineErrorKind.value).toBe('failure');
    expect(voice.pipelineError.value).toBe('Không mở được micro');
    expect(voice.inputDeviceFallbackNotice.value).toBe('');
    expect(voice.isReady.value).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('người dùng đã tắt thì lỗi mở micro đến muộn không hiện ra', async () => {
    chooseMic('Micro USB');
    const { NativeMicStartError } = await import('../../src/utils/nativeMic');
    const gone = new NativeMicStartError('no-device', '');
    // Lần 1 tắt trong lúc mở micro đã chọn, lần 2 tắt trong lúc thử micro mặc định.
    for (const failuresBeforeStop of [0, 1]) {
      startNativeMic.mockReset();
      if (failuresBeforeStop) startNativeMic.mockRejectedValueOnce(gone);
      let fail: (err: unknown) => void = () => {};
      startNativeMic.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      const voice = await pipeline();
      const starting = voice.startPipeline();
      await vi.waitFor(() =>
        expect(startNativeMic).toHaveBeenCalledTimes(failuresBeforeStop + 1)
      );
      await voice.stopPipeline();
      fail(gone);
      await starting;
      expect(startNativeMic).toHaveBeenCalledTimes(failuresBeforeStop + 1);
      expect(voice.pipelineError.value).toBe('');
      expect(voice.state.value).toBe('OFF');
    }
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('tên micro đã lưu bị hỏng thì tra lại tên', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    localStorage.setItem('liva_voice_input_device_name', '{hỏng');
    getUserMedia.mockResolvedValue({ getTracks: () => [{ label: 'Micro USB', stop: vi.fn() }] });
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic).toHaveBeenCalledWith('Micro USB', expect.any(Function));
    expect(JSON.parse(localStorage.getItem('liva_voice_input_device_name') ?? '')).toEqual({
      id: 'abc',
      name: 'Micro USB',
    });
  });

  it('không tra được tên micro đã chọn thì để WebView mở đúng micro đó', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic).not.toHaveBeenCalled();
    const lastCall = getUserMedia.mock.calls.find(([c]) => c.audio.echoCancellation);
    expect(lastCall?.[0].audio.deviceId).toEqual({ exact: 'abc' });
  });

  it('lựa chọn micro từ bản cũ chỉ có id: tra tên một lần rồi mở từ core', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    const stop = vi.fn();
    getUserMedia.mockResolvedValue({ getTracks: () => [{ label: 'Micro USB', stop }] });
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic.mock.calls.map(([name]) => name)).toEqual(['Micro USB']);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.calls[0][0].audio.echoCancellation).toBe(false);

    await voice.stopPipeline();
    await voice.startPipeline();
    expect(startNativeMic).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('danh sách thiết bị có sẵn tên thì không mở micro để tra', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    const enumerateDevices = vi
      .fn()
      .mockResolvedValue([{ kind: 'audioinput', deviceId: 'abc', label: 'Micro USB' }]);
    vi.stubGlobal('navigator', {
      userAgent: MAC_UA,
      mediaDevices: { getUserMedia, enumerateDevices },
    });
    const voice = await pipeline();
    await voice.startPipeline();
    expect(startNativeMic).toHaveBeenCalledWith('Micro USB', expect.any(Function));
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('dừng trong lúc tra tên thì đóng micro tra tên và không mở gì thêm', async () => {
    localStorage.setItem('liva_voice_input_device_id', 'abc');
    const stop = vi.fn();
    let open: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValue(new Promise((resolve) => (open = resolve)));
    const voice = await pipeline();
    const starting = voice.startPipeline();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await voice.stopPipeline();
    open({ getTracks: () => [{ label: 'Micro USB', stop }] });
    await starting;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(startNativeMic).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(voice.state.value).toBe('OFF');
  });

  it('loa đang phát thì không nạp bộ đánh thức, kể cả khi bypassSoftwareMute bật', async () => {
    const frame = new Float32Array(256).fill(0.2);
    const audioSent = () =>
      FakeWorker.last.postMessage.mock.calls.filter(([m]) => m.type === 'audio').length;
    const voice = await pipeline({ bypassSoftwareMute: true });
    // Loa phát từ trước khi micro mở.
    voice.muteWakeWord();
    await voice.startPipeline();
    feed(frame, frame);
    expect(audioSent()).toBe(0);

    const now = vi.spyOn(Date, 'now');
    const finishedAt = 1_000_000;
    now.mockReturnValue(finishedAt);
    voice.unmuteWakeWord();
    feed(frame, frame);
    expect(audioSent()).toBe(0);
    now.mockReturnValue(finishedAt + 500);
    feed(frame, frame);
    expect(audioSent()).toBe(1);
    now.mockRestore();
  });

  it('cốc chiếm tuyến thoại thì micro từ core đóng lại', async () => {
    const voice = await pipeline();
    await voice.startPipeline();
    await voice.setVoiceRoute('cup', 'cup-1');
    expect(stopMic).toHaveBeenCalledTimes(1);
    expect(voice.state.value).toBe('OFF');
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
