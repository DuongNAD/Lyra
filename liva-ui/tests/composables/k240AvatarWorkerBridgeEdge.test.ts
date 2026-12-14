import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const { fallbackBehavior, fallbackMock, loggerErrorMock } = vi.hoisted(() => ({
  fallbackBehavior: {
    throwOnFactory: false,
  },
  fallbackMock: {
    currentModelFormat: { value: null as string | null },
    vrm: { value: null },
    scene: {},
    camera: {},
    renderer: null,
    initRenderer: vi.fn(),
    loadModel: vi.fn().mockResolvedValue(undefined),
    loadAnimationClips: vi.fn().mockResolvedValue({ loaded: ['idle'], failures: {} }),
    hasAnimationClip: vi.fn(() => true),
    resize: vi.fn(),
    setScreenPosition: vi.fn(),
    setScale: vi.fn(),
    setFacing: vi.fn(),
    setLocomotionState: vi.fn(),
    stepLocomotion: vi.fn(),
    setDangleState: vi.fn(),
    playGesture: vi.fn(),
    setInspecting: vi.fn(),
    setThinking: vi.fn(),
    setListening: vi.fn(),
    setSpeaking: vi.fn(),
    setExpression: vi.fn(),
    lookAtScreenPoint: vi.fn(() => ({ direction: 1 as const, yaw: 12, pitch: -4 })),
    getScreenPosition: vi.fn(() => ({ x: 0.3, y: 0.7 })),
    getScreenBounds: vi.fn(() => ({ x: 5, y: 10, width: 80, height: 120 })),
    setFrameUpdate: vi.fn(),
    startRenderLoop: vi.fn(),
    stopRenderLoop: vi.fn(),
    startAutoBlink: vi.fn(),
    startLipSync: vi.fn(),
    stopLipSync: vi.fn(),
    startAudioDrivenLipSync: vi.fn(),
    stopAudioDrivenLipSync: vi.fn(),
    onBargeIn: vi.fn(),
    triggerMotion: vi.fn(),
    updateLookAt: vi.fn(),
    updateExpressions: vi.fn(),
    setFaceTrackingActive: vi.fn(),
    getSaccadeOffset: vi.fn(() => ({ yaw: 0.1, pitch: -0.1 })),
    setSaccadesEnabled: vi.fn(),
    triggerSaccade: vi.fn(),
    getBlinkTelemetry: vi.fn(() => ({ totalBlinks: 7, lastBlinkAtMs: 1234 })),
    getLoadedClips: vi.fn(() => ['idle', 'wave']),
    dispose: vi.fn(),
  },
  loggerErrorMock: vi.fn(),
}));

vi.mock('../../src/composables/use3DModel', () => ({
  use3DModel: () => {
    if (fallbackBehavior.throwOnFactory) {
      throw new Error('use3DModel factory failed');
    }
    return fallbackMock;
  },
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: loggerErrorMock,
  },
}));

import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

function mountBridge(opts?: Parameters<typeof useAvatarWorkerBridge>[0]) {
  let api!: ReturnType<typeof useAvatarWorkerBridge>;
  const wrapper = mount({
    setup() {
      api = useAvatarWorkerBridge(opts);
      return () => null;
    },
  });
  return { wrapper, api };
}

describe('K240 — useAvatarWorkerBridge.ts hành vi hàng chờ fallback, locomotion, telemetry & tiết lưu audio RMS', () => {
  const origWorker = globalThis.Worker;
  const origOffscreen = globalThis.OffscreenCanvas;
  const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.clearAllMocks();
    fallbackBehavior.throwOnFactory = false;
    fallbackMock.currentModelFormat.value = null;
  });

  afterEach(() => {
    globalThis.Worker = origWorker;
    globalThis.OffscreenCanvas = origOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
    vi.restoreAllMocks();
  });

  it('xếp hàng và chuyển tiếp stepLocomotion, setListening, setSpeaking, setExpression, lookAtScreenPoint và currentModelFormat khi fallback đang nạp', async () => {
    const { wrapper, api } = mountBridge({ forceFallback: true });

    // Trước khi fallback được kích nạp: setFrameUpdate(null) không kích hoạt nạp thừa
    api.setFrameUpdate(null);
    expect(fallbackMock.setFrameUpdate).not.toHaveBeenCalled();

    // Các lệnh locomotion chỉ dành cho worker trả no-op an toàn khi worker không chạy
    api.locomotionMoveTo(0.2, 0.3, { run: true });
    api.locomotionTeleport(1.5, -0.5);
    expect(api.getScreenPosition()).toEqual({ x: 1, y: 0 });
    api.locomotionJump();
    api.locomotionStop();
    api.locomotionSetWander(true);

    // Gọi các thao tác khi fallback chưa nạp xong → được xếp vào pendingFallbackOps
    api.stepLocomotion(0.4, 1.2, false, 1 / 60);
    api.setListening(true);
    api.setSpeaking(true);
    api.currentModelFormat.value = 'vrm';
    const r1 = api.lookAtScreenPoint(0.8, 0.2);
    const r2 = api.lookAtScreenPoint(0.6, 0.4, { x: 0.1, y: 0.1 });
    expect(r1.direction).toBe(-1); // targetX=0.8 < avatarScreenX=1
    expect(r2.direction).toBe(-1);

    // Đợi dynamic import use3DModel hoàn tất và xả hàng chờ
    await vi.waitFor(() => {
      expect(fallbackMock.stepLocomotion).toHaveBeenCalledWith(0.4, 1.2, false, 1 / 60);
    });
    expect(fallbackMock.setListening).toHaveBeenCalledWith(true);
    expect(fallbackMock.setSpeaking).toHaveBeenCalledWith(true);
    expect(fallbackMock.currentModelFormat.value).toBe('vrm');
    expect(fallbackMock.lookAtScreenPoint).toHaveBeenCalledWith(0.8, 0.2);
    expect(fallbackMock.lookAtScreenPoint).toHaveBeenCalledWith(0.6, 0.4, { x: 0.1, y: 0.1 });

    // Sau khi fallback đã sẵn sàng: setExpression, getBlinkTelemetry, getLoadedClips uỷ quyền thẳng
    api.setExpression('happy', 0.9, 1500);
    expect(fallbackMock.setExpression).toHaveBeenCalledWith('happy', 0.9, 1500);
    expect(api.getBlinkTelemetry()).toEqual({ totalBlinks: 7, lastBlinkAtMs: 1234 });
    expect(api.getLoadedClips()).toEqual(['idle', 'wave']);

    wrapper.unmount();
  });

  it('xử lý lỗi khi lazy-load fallback thất bại: đặt lại promise, ghi error và gọi onError', async () => {
    fallbackBehavior.throwOnFactory = true;
    const onError = vi.fn();
    const { wrapper, api } = mountBridge({ forceFallback: true, onError });

    api.setListening(true);

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(api.error.value).toContain('use3DModel factory failed');
    expect(loggerErrorMock).toHaveBeenCalled();

    // Phục hồi factory ở lần thử sau chứng tỏ fallbackLoadPromise đã được reset sạch
    fallbackBehavior.throwOnFactory = false;
    api.setSpeaking(false);
    await vi.waitFor(() => {
      expect(fallbackMock.setSpeaking).toHaveBeenCalledWith(false);
    });

    wrapper.unmount();
  });

  it('gửi đúng gói tin worker cho setListening/setSpeaking/locomotion, quản lý bridgeRafId và tiết lưu audio RMS theo maxFps', async () => {
    const createdWorkers: Array<{
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: ErrorEvent) => void) | null;
    }> = [];

    class StubOffscreenCanvas {}
    globalThis.OffscreenCanvas = StubOffscreenCanvas as unknown as typeof OffscreenCanvas;
    HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
      () => new StubOffscreenCanvas() as unknown as OffscreenCanvas,
    );
    globalThis.Worker = vi.fn(function () {
      const w = {
        postMessage: vi.fn(),
        terminate: vi.fn(),
        onmessage: null,
        onerror: null,
      };
      createdWorkers.push(w);
      return w;
    }) as unknown as typeof Worker;

    const rafQueue: Array<FrameRequestCallback> = [];
    let rafSeq = 0;
    const cancelSpy = vi.fn();
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      rafSeq += 1;
      return rafSeq;
    });
    globalThis.cancelAnimationFrame = cancelSpy;

    const { wrapper, api } = mountBridge({
      renderProfile: { maxFps: 30, pixelRatioCap: 1.5, shadowsEnabled: false } as never,
    });
    const canvas = document.createElement('canvas');
    await api.initRenderer(canvas, 320, 480);
    expect(createdWorkers).toHaveLength(1);
    const worker = createdWorkers[0];

    api.setListening(true);
    api.setSpeaking(false);
    api.locomotionMoveTo(0.4, 0.6, { run: true });
    api.locomotionTeleport(0.5, 0.5);
    api.locomotionJump();
    api.locomotionStop();
    api.locomotionSetWander(false);

    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SET_LISTENING', active: true });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SET_SPEAKING', active: false });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'LOCOMOTION_MOVE_TO', x: 0.4, y: 0.6, run: true });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'LOCOMOTION_TELEPORT', x: 0.5, y: 0.5 });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'LOCOMOTION_JUMP' });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'LOCOMOTION_STOP' });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'LOCOMOTION_SET_WANDER', enabled: false });

    // Worker telemetry & loaded clips khi worker active
    expect(api.getBlinkTelemetry()).toBeNull();
    expect(api.getLoadedClips()).toEqual([]);

    // startRenderLoop / stopRenderLoop gắn và huỷ bridgeRafId khi có localFrameUpdate
    const frameCb = vi.fn();
    api.setFrameUpdate(frameCb);
    api.stopRenderLoop();
    expect(cancelSpy).toHaveBeenCalled();
    api.startRenderLoop();
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'START_RENDER_LOOP' });
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'STOP_RENDER_LOOP' });

    // Audio RMS throttling theo maxFps = 30 (~33.3ms): hai khung cách nhau 10ms bỏ qua khung 2, khung 3 sau 50ms phát tiếp
    const analyser = {
      frequencyBinCount: 65,
      getByteFrequencyData: vi.fn((arr: Uint8Array) => {
        arr.fill(200);
      }),
    } as unknown as AnalyserNode;
    const preCalls = worker.postMessage.mock.calls.filter(
      (c) => (c[0] as { type?: string })?.type === 'AUDIO_RMS',
    ).length;

    api.startAudioDrivenLipSync(analyser);
    // startAudioDrivenLipSync gọi runAudioAnalysisLoop() đồng bộ 1 lần ngay lúc khởi động
    const countAfterStart = worker.postMessage.mock.calls.filter(
      (c) => (c[0] as { type?: string })?.type === 'AUDIO_RMS',
    ).length;
    expect(countAfterStart - preCalls).toBe(1);

    const tick1 = rafQueue.pop()!;
    tick1(10_000);
    const countAfterTick1 = worker.postMessage.mock.calls.filter(
      (c) => (c[0] as { type?: string })?.type === 'AUDIO_RMS',
    ).length;
    const tick2 = rafQueue.pop()!;
    tick2(10_010); // +10ms < 33.3ms → bị tiết lưu, không phát thêm AUDIO_RMS
    const countAfterTick2 = worker.postMessage.mock.calls.filter(
      (c) => (c[0] as { type?: string })?.type === 'AUDIO_RMS',
    ).length;
    expect(countAfterTick2).toBe(countAfterTick1);

    const tick3 = rafQueue.pop()!;
    tick3(10_060); // +60ms >= 33.3ms → phát thêm đúng 1 gói AUDIO_RMS
    const countAfterTick3 = worker.postMessage.mock.calls.filter(
      (c) => (c[0] as { type?: string })?.type === 'AUDIO_RMS',
    ).length;
    expect(countAfterTick3).toBe(countAfterTick1 + 1);

    api.stopAudioDrivenLipSync();
    wrapper.unmount();
  });
});
