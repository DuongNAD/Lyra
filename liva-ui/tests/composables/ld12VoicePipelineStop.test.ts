/**
 * ld12VoicePipelineStop.test.ts — LD12-12
 * =======================================
 * Hai lỗi vòng đời của `useVoicePipeline`, cả hai tái hiện được không cần phần cứng:
 * 1. `stopPipeline()` (và `onUnmounted`) không tắt nhánh Web Speech dự phòng:
 *    `webSpeechFallbackActive` vẫn true, `recognition` còn sống, lần bật pipeline sau
 *    nối lại nhận dạng giọng nói của trình duyệt dù người dùng đã tắt thoại.
 * 2. Nhánh `getUserMedia` dự phòng (mic đã chọn biến mất) không kiểm generation sau lần gọi thứ hai:
 *    pipeline đã bị dừng mà vẫn ghi thông báo "đã chuyển về micro mặc định" và xoá lựa chọn
 *    micro đã lưu của người dùng.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetUserMedia = vi.fn();
const mockEnumerateDevices = vi.fn();

class MockAudioWorkletNode {
  port = { onmessage: null as ((event: MessageEvent<Float32Array>) => void) | null };
  connect = vi.fn();
  disconnect = vi.fn();
}

const mockAudioContext = {
  audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
  createMediaStreamSource: vi.fn().mockReturnValue({ connect: vi.fn(), disconnect: vi.fn() }),
  createAnalyser: vi.fn().mockReturnValue({
    fftSize: 0,
    frequencyBinCount: 128,
    connect: vi.fn(),
    disconnect: vi.fn(),
    getByteFrequencyData: vi.fn(),
  }),
  destination: {},
  close: vi.fn().mockResolvedValue(undefined),
  sampleRate: 16000,
};

class MockWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  postMessage = vi.fn((message: { type?: string }) => {
    if (message.type === 'init') {
      setTimeout(() => this.onmessage?.({ data: { type: 'ready', success: true } }), 0);
    }
  });
  terminate = vi.fn();
  constructor() {
    setTimeout(() => this.onmessage?.({ data: { type: 'loaded' } }), 0);
  }
}

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>();
  return { ...actual, onUnmounted: vi.fn() };
});

import { nextTick } from 'vue';
import { useVoicePipeline } from '../../src/composables/useVoicePipeline';

function createMockStream() {
  const track = { stop: vi.fn() };
  return { track, stream: { getTracks: () => [track] } as unknown as MediaStream };
}

describe('LD12-12 — vòng đời useVoicePipeline', () => {
  const originalMediaDevices = navigator.mediaDevices;
  const globals = globalThis as unknown as Record<string, unknown>;
  let recognition: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onresult: unknown;
    onerror: unknown;
    onend: unknown;
  };

  beforeEach(() => {
    localStorage.clear();
    mockGetUserMedia.mockReset();
    mockEnumerateDevices.mockReset();
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: mockGetUserMedia, enumerateDevices: mockEnumerateDevices },
      writable: true,
      configurable: true,
    });
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          return mockAudioContext;
        }
      }
    );
    vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
    vi.stubGlobal('Worker', MockWorker);
    recognition = { start: vi.fn(), stop: vi.fn(), onresult: null, onerror: null, onend: null };
    globals.SpeechRecognition = class {
      constructor() {
        return recognition;
      }
    };
  });

  afterEach(() => {
    delete globals.SpeechRecognition;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: originalMediaDevices,
      writable: true,
      configurable: true,
    });
    vi.unstubAllGlobals();
  });

  it('stopPipeline tắt luôn Web Speech dự phòng và không để lần bật sau nối lại nó', async () => {
    mockGetUserMedia.mockResolvedValue(createMockStream().stream);
    const pipeline = useVoicePipeline();
    await pipeline.startPipeline();
    expect(pipeline.state.value).toBe('PASSIVE');

    pipeline.activateWebSpeechFallback();
    pipeline.state.value = 'ACTIVE';
    await nextTick();
    expect(recognition.start).toHaveBeenCalledTimes(1);
    expect(pipeline.webSpeechFallbackActive.value).toBe(true);

    await pipeline.stopPipeline();
    await nextTick();

    expect(pipeline.webSpeechFallbackActive.value).toBe(false);
    expect(recognition.stop).toHaveBeenCalled();

    // Bật lại thoại: nhánh dự phòng đã tắt thì nhận dạng của trình duyệt không được tự chạy lại.
    await pipeline.startPipeline();
    pipeline.state.value = 'ACTIVE';
    await nextTick();
    expect(recognition.start).toHaveBeenCalledTimes(1);

    await pipeline.stopPipeline();
  });

  it('nhánh getUserMedia dự phòng: stop trong lúc lần hai còn treo thì không ghi thông báo và không xoá mic đã chọn', async () => {
    const pipeline = useVoicePipeline();
    await pipeline.setInputDevice('usb-mic-gone');
    expect(pipeline.selectedInputDeviceId.value).toBe('usb-mic-gone');

    const late = createMockStream();
    let resolveSecond: (stream: MediaStream) => void = () => {};
    mockGetUserMedia
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'OverconstrainedError' }))
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveSecond = resolve;
          })
      );
    mockEnumerateDevices.mockResolvedValue([{ kind: 'audioinput', deviceId: 'builtin', label: 'B' }]);

    const starting = pipeline.startPipeline();
    await vi.waitFor(() => expect(mockGetUserMedia).toHaveBeenCalledTimes(2));

    await pipeline.stopPipeline();
    resolveSecond(late.stream);
    await starting;

    expect(late.track.stop).toHaveBeenCalled();
    expect(pipeline.state.value).toBe('OFF');
    expect(pipeline.inputDeviceFallbackNotice.value).toBe('');
    expect(pipeline.selectedInputDeviceId.value).toBe('usb-mic-gone');
    expect(localStorage.getItem('liva_voice_input_device_id')).toBe('usb-mic-gone');
  });
});
