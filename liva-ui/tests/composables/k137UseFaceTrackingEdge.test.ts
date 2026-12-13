import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger';

const mockGetUserMedia = vi.fn();
const mockDetectForVideo = vi.fn();
const mockCreateFromOptions = vi.fn();
const mockForVisionTasks = vi.fn();

vi.mock('@mediapipe/tasks-vision', () => ({
  FaceLandmarker: {
    createFromOptions: (...args: unknown[]) => mockCreateFromOptions(...args),
  },
  FilesetResolver: {
    forVisionTasks: (...args: unknown[]) => mockForVisionTasks(...args),
  },
}));

import {
  defaultFaceData,
  extractExpressions,
  useFaceTracking,
  type FaceTrackingData,
} from '../../src/composables/useFaceTracking';

interface FakeWorkerInstance {
  onmessage: ((e: MessageEvent<{ type?: string; data?: FaceTrackingData; error?: string }>) => void) | null;
  onerror: ((err: { message: string }) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}

function makeMockVideo(readyState = 4): HTMLVideoElement {
  return {
    srcObject: null,
    muted: false,
    readyState,
    play: vi.fn().mockResolvedValue(undefined),
  } as unknown as HTMLVideoElement;
}

function makeMockStream() {
  const stop = vi.fn();
  const stream = {
    getTracks: () => [{ stop }],
  } as unknown as MediaStream;
  return { stream, stop };
}

describe('K137 useFaceTracking — nhánh Web Worker, lỗi khung và vòng lặp rAF', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let cancelRafSpy: ReturnType<typeof vi.fn>;
  let perfNow = 100;

  beforeEach(() => {
    rafQueue = [];
    nextRafId = 1;
    perfNow = 100;

    mockGetUserMedia.mockReset();
    mockDetectForVideo.mockReset();
    mockCreateFromOptions.mockReset();
    mockForVisionTasks.mockReset();

    mockForVisionTasks.mockResolvedValue({});
    mockCreateFromOptions.mockResolvedValue({
      detectForVideo: (...args: unknown[]) => mockDetectForVideo(...args),
    });

    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: mockGetUserMedia } },
      writable: true,
      configurable: true,
    });

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    cancelRafSpy = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);
    vi.spyOn(performance, 'now').mockImplementation(() => perfNow);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('extractExpressions trả mặc định khi mảng rỗng/null và tách smile chính xác', () => {
    expect(extractExpressions([])).toEqual(defaultFaceData().expressions);
    expect(extractExpressions(null as unknown as Array<{ categoryName: string; score: number }>)).toEqual(
      defaultFaceData().expressions
    );
    const expr = extractExpressions([
      { categoryName: 'mouthSmileLeft', score: 0.8 },
      { categoryName: 'mouthSmileRight', score: 0.4 },
    ]);
    expect(expr.happy).toBeCloseTo(0.6, 5);
    expect(expr.sad).toBe(0);
  });

  it('chạy đường Web Worker: init, detect, tránh chồng khung khi busy, xử lý result/error/null và onerror', async () => {
    const workers: FakeWorkerInstance[] = [];
    class FakeWorker {
      onmessage: FakeWorkerInstance['onmessage'] = null;
      onerror: FakeWorkerInstance['onerror'] = null;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
    }

    const bitmap1 = { close: vi.fn() };
    let resolveBitmap1: ((b: typeof bitmap1) => void) | null = null;
    const createImageBitmapMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBitmap1 = resolve;
        })
    );
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { stream } = makeMockStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const videoEl = makeMockVideo(4);

    const tracking = useFaceTracking();
    await tracking.startTracking(videoEl);

    // Gọi lại startTracking khi đang tracking phải bỏ qua hoàn toàn
    await tracking.startTracking(videoEl);
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
    expect(mockCreateFromOptions).not.toHaveBeenCalled();

    expect(workers).toHaveLength(1);
    const worker = workers[0];
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'init' });
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

    // Khi workerBusy === true, tick kế tiếp với timestamp mới phải bị bỏ qua
    perfNow = 133;
    rafQueue.shift()?.cb(perfNow);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

    // Hoàn tất tạo bitmap đầu tiên -> gửi sang worker kèm transfer list
    resolveBitmap1!(bitmap1);
    await Promise.resolve();
    expect(worker.postMessage).toHaveBeenCalledWith(
      { type: 'detect', bitmap: bitmap1, timestamp: 100 },
      [bitmap1]
    );

    // Nhận message null -> bỏ qua an toàn và mở busy
    worker.onmessage?.({ data: null } as unknown as MessageEvent<{
      type?: string;
      data?: FaceTrackingData;
      error?: string;
    }>);

    // Nhận message result -> cập nhật faceData
    const expectedFace: FaceTrackingData = {
      isDetected: true,
      head: { yaw: 12, pitch: -5, roll: 3 },
      expressions: { ...defaultFaceData().expressions, happy: 0.9 },
      confidence: 0.99,
    };
    worker.onmessage?.({ data: { type: 'result', data: expectedFace } } as MessageEvent<{
      type?: string;
      data?: FaceTrackingData;
      error?: string;
    }>);
    expect(tracking.faceData.value).toEqual(expectedFace);

    // Nhận message error -> gọi logger.warn
    worker.onmessage?.({ data: { type: 'error', error: 'wasm init failed' } } as MessageEvent<{
      type?: string;
      data?: FaceTrackingData;
      error?: string;
    }>);
    expect(warnSpy).toHaveBeenCalledWith('[FaceTracking]', 'Worker error:', 'wasm init failed');

    // Nhận message khác (type = 'ready') -> không làm đổi faceData và không cảnh báo thêm
    worker.onmessage?.({ data: { type: 'ready' } } as MessageEvent<{
      type?: string;
      data?: FaceTrackingData;
      error?: string;
    }>);
    expect(tracking.faceData.value).toEqual(expectedFace);

    // Sự kiện worker.onerror -> ghi cảnh báo và giải phóng busy
    worker.onerror?.({ message: 'runtime crash' });
    expect(warnSpy).toHaveBeenCalledWith('[FaceTracking]', 'Worker runtime error:', 'runtime crash');

    tracking.stopTracking();
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'dispose' });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('đóng bitmap khi stopTracking chạy lúc createImageBitmap đang treo và hồi phục khi createImageBitmap reject', async () => {
    const workers: FakeWorkerInstance[] = [];
    class FakeWorker {
      onmessage: FakeWorkerInstance['onmessage'] = null;
      onerror: FakeWorkerInstance['onerror'] = null;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
    }

    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: { close?: ReturnType<typeof vi.fn> }) => void;
    let resolveThird!: (value: Record<string, unknown>) => void;
    let callIdx = 0;

    const createImageBitmapMock = vi.fn().mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((_res, rej) => {
          rejectFirst = rej;
        });
      }
      if (callIdx === 2) {
        return new Promise((res) => {
          resolveSecond = res;
        });
      }
      return new Promise((res) => {
        resolveThird = res;
      });
    });

    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);
    mockGetUserMedia.mockResolvedValue(makeMockStream().stream);

    const tracking = useFaceTracking();
    await tracking.startTracking(makeMockVideo(4));

    // Lần 1 reject -> workerBusy phải về false để lần 2 chạy được
    rejectFirst(new Error('frame dropped'));
    await Promise.resolve();
    await Promise.resolve();

    perfNow = 200;
    rafQueue.shift()?.cb(perfNow);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2);

    // Dừng tracking trước khi bitmap lần 2 resolve -> phải gọi bitmap.close()
    tracking.stopTracking();
    const lateBitmap = { close: vi.fn() };
    resolveSecond(lateBitmap);
    await Promise.resolve();
    expect(lateBitmap.close).toHaveBeenCalledTimes(1);
    expect(workers[0].postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'detect' }),
      expect.anything()
    );

    // Lần 3: bitmap không có hàm close khi resolve sau stopTracking -> không ném lỗi
    await tracking.startTracking(makeMockVideo(4));
    tracking.stopTracking();
    resolveThird({});
    await Promise.resolve();
    expect(createImageBitmapMock).toHaveBeenCalledTimes(3);
  });

  it('fallback về MediaPipe khi khởi tạo Worker ném lỗi, bỏ qua readyState < 2, timestamp trùng và huỷ rAF khi dừng', async () => {
    class ThrowingWorker {
      constructor() {
        throw new Error('worker blocked by CSP');
      }
    }
    vi.stubGlobal('Worker', ThrowingWorker);
    vi.stubGlobal('createImageBitmap', vi.fn());

    mockGetUserMedia.mockResolvedValue(makeMockStream().stream);
    mockDetectForVideo.mockReturnValue({ faceLandmarks: [], faceBlendshapes: [] });

    const videoEl = makeMockVideo(1); // readyState < 2
    const tracking = useFaceTracking();
    await tracking.startTracking(videoEl);

    // Vì Worker lỗi nên phải fallback sang MediaPipe
    expect(mockCreateFromOptions).toHaveBeenCalledTimes(1);
    // readyState < 2 nên detectForVideo chưa được gọi
    expect(mockDetectForVideo).not.toHaveBeenCalled();

    // Bật readyState = 4 -> chạy detectForVideo lần 1 (prev.isDetected === false, không face)
    Object.defineProperty(videoEl, 'readyState', { value: 4, configurable: true });
    perfNow = 250;
    rafQueue.shift()?.cb(perfNow);
    expect(mockDetectForVideo).toHaveBeenCalledTimes(1);
    expect(tracking.faceData.value.isDetected).toBe(false);

    // Cùng timestamp perfNow = 250 -> bỏ qua khung trùng
    rafQueue.shift()?.cb(perfNow);
    expect(mockDetectForVideo).toHaveBeenCalledTimes(1);

    // Đặt trực tiếp isTracking = false khi vẫn còn rAF trong hàng đợi -> nhánh cancelAnimationFrame ở đầu detectLoop
    tracking.isTracking.value = false;
    const pendingRaf = rafQueue.shift();
    expect(pendingRaf).toBeDefined();
    pendingRaf?.cb(300);
    expect(cancelRafSpy).toHaveBeenCalled();

    tracking.stopTracking();
  });

  it('xử lý an toàn khi getUserMedia reject bằng chuỗi không phải Error và khi faceLandmarker null', async () => {
    vi.stubGlobal('Worker', undefined);
    const errSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    mockGetUserMedia.mockRejectedValueOnce('camera denied raw string');
    const tracking = useFaceTracking();
    await tracking.startTracking(makeMockVideo(4));
    expect(tracking.isTracking.value).toBe(false);
    expect(tracking.isCameraReady.value).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(
      '[FaceTracking]',
      'Camera/MediaPipe init failed:',
      'camera denied raw string'
    );

    // Khi FaceLandmarker.createFromOptions trả null -> detectLoop thoát an toàn không ném lỗi
    mockCreateFromOptions.mockResolvedValueOnce(null);
    mockGetUserMedia.mockResolvedValueOnce(makeMockStream().stream);
    await tracking.startTracking(makeMockVideo(4));
    expect(tracking.isTracking.value).toBe(true);
    tracking.stopTracking();
  });
});
