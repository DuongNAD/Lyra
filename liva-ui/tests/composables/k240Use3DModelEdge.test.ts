import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { DANGLE_EXPRESSION_WEIGHTS } from '../../src/utils/avatarDangle';

const {
  loadMixamoAnimationSetMock,
  animationMocks,
  mockLoadGLTF,
  mockLoadFBX,
} = vi.hoisted(() => ({
  loadMixamoAnimationSetMock: vi.fn(),
  animationMocks: {
    state: 'idle',
    auxSample: null as null | {
      expressions: Record<string, number>;
      blink?: number;
      lookAt?: { yawDeg: number; pitchDeg: number };
    },
    setState: vi.fn(),
    setMotionWeight: vi.fn(),
    setStrideScale: vi.fn(),
    updateLocomotionStep: vi.fn(),
    setLocomotionAlpha: vi.fn(),
    playGesture: vi.fn(),
    setInspecting: vi.fn(),
    setThinking: vi.fn(),
    setListening: vi.fn(),
    setSpeaking: vi.fn(),
    update: vi.fn(),
    registerClip: vi.fn(),
    hasClip: vi.fn(() => false),
    isUpperBodyDrivenByClip: vi.fn(() => false),
    debugPose: vi.fn(() => ({})),
    reset: vi.fn(),
  },
  mockLoadGLTF: vi.fn(),
  mockLoadFBX: vi.fn(),
}));

vi.mock('../../src/composables/mixamoClipLoader', () => ({
  DEFAULT_MIXAMO_CLIP_PATHS: {},
  DEFAULT_FULL_AVATAR_CLIP_PATHS: {},
  loadMixamoAnimationSet: loadMixamoAnimationSetMock,
}));

vi.mock('../../src/composables/useAvatarAnimation', () => ({
  useAvatarAnimation: () => ({
    setState: (st: string) => {
      animationMocks.state = st;
      animationMocks.setState(st);
    },
    setMotionWeight: animationMocks.setMotionWeight,
    setStrideScale: animationMocks.setStrideScale,
    updateLocomotionStep: animationMocks.updateLocomotionStep,
    setLocomotionAlpha: animationMocks.setLocomotionAlpha,
    getState: () => animationMocks.state,
    getMotionWeight: () => 0,
    getStridePhase: () => 0,
    getThinkingWeight: () => 0,
    get motionWeight() {
      return 0;
    },
    get stridePhase() {
      return 0;
    },
    get thinkingWeight() {
      return 0;
    },
    playGesture: animationMocks.playGesture,
    setInspecting: animationMocks.setInspecting,
    setThinking: animationMocks.setThinking,
    setListening: animationMocks.setListening,
    setSpeaking: animationMocks.setSpeaking,
    getActiveAuxChannelsSample: () => animationMocks.auxSample,
    update: animationMocks.update,
    registerClip: animationMocks.registerClip,
    hasClip: animationMocks.hasClip,
    isUpperBodyDrivenByClip: animationMocks.isUpperBodyDrivenByClip,
    debugPose: animationMocks.debugPose,
    reset: animationMocks.reset,
  }),
}));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class MockWebGLRenderer {
    setSize = vi.fn();
    setPixelRatio = vi.fn();
    setClearColor = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    domElement = document.createElement('canvas');
    outputColorSpace = '';
  }
  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
  };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class MockGLTFLoader {
    register = vi.fn();
    load = mockLoadGLTF;
  },
}));

vi.mock('three/examples/jsm/loaders/FBXLoader.js', () => ({
  FBXLoader: class MockFBXLoader {
    load = mockLoadFBX;
  },
}));

vi.mock('@pixiv/three-vrm', () => ({
  VRMLoaderPlugin: vi.fn(),
  VRM: vi.fn(),
  VRMUtils: {
    removeUnnecessaryVertices: vi.fn(),
    removeUnnecessaryJoints: vi.fn(),
    combineSkeletons: vi.fn(),
    combineMorphs: vi.fn(),
    rotateVRM0: vi.fn(),
  },
}));

import { use3DModel } from '../../src/composables/use3DModel';

function createRichMockVrm() {
  const exprValues: Record<string, number> = {};
  const sceneGroup = new THREE.Group();
  const texDispose = vi.fn();
  const matDispose = vi.fn();
  const skeletonDispose = vi.fn();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 1.6, 0.3),
    Object.assign(new THREE.MeshBasicMaterial(), {
      map: { isTexture: true, dispose: texDispose },
      dispose: matDispose,
    }),
  );
  (mesh as unknown as { skeleton?: { dispose: () => void } }).skeleton = {
    dispose: skeletonDispose,
  };
  sceneGroup.add(mesh);

  const lookAtTarget = new THREE.Object3D();
  const applyYawPitch = vi.fn();

  const vrm = {
    meta: { metaVersion: '1' },
    scene: sceneGroup,
    update: vi.fn(),
    humanoid: {
      getNormalizedBoneNode: vi.fn(() => null),
    },
    expressionManager: {
      setValue: vi.fn((k: string, v: number) => {
        exprValues[k] = v;
      }),
      getValue: vi.fn((k: string) => exprValues[k] ?? 0),
      update: vi.fn(),
    },
    lookAt: {
      target: lookAtTarget,
      applier: {
        lookAt: vi.fn(),
        applyYawPitch,
      },
    },
  };

  return { vrm, exprValues, texDispose, matDispose, skeletonDispose, applyYawPitch };
}

describe('K240 — use3DModel.ts điều khiển công khai, aux VRMA, barge-in, quay mặt, tải tiến độ và dọn GPU', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  let rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    animationMocks.state = 'idle';
    animationMocks.auxSample = null;
    rafQueue = [];
    let rafId = 0;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      rafId += 1;
      return rafId;
    });
    globalThis.cancelAnimationFrame = vi.fn();
    delete (globalThis as Record<string, unknown>).LIVA_AVATAR_DEMOTE_LEVEL;
    delete (globalThis as Record<string, unknown>).LIVA_ECO_MODE;

    // Cung cấp context 2D có createRadialGradient để test đường sinh texture bóng tròn thật
    HTMLCanvasElement.prototype.getContext = vi.fn((type: string) => {
      if (type === '2d') {
        return {
          createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
          fillStyle: '',
          fillRect: vi.fn(),
        } as unknown as CanvasRenderingContext2D;
      }
      return null;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
    HTMLCanvasElement.prototype.getContext = origGetContext;
    delete (globalThis as Record<string, unknown>).LIVA_AVATAR_DEMOTE_LEVEL;
    delete (globalThis as Record<string, unknown>).LIVA_ECO_MODE;
    vi.restoreAllMocks();
  });

  it('báo tiến độ tải VRM/FBX, xử lý lỗi FBX, trả rỗng khi gọi loadAnimationClips chưa có VRM và dọn texture/skeleton khi dispose()', async () => {
    const model = use3DModel();
    const canvas = document.createElement('canvas');
    model.initRenderer(canvas, 400, 600);

    // Chưa nạp VRM → loadAnimationClips trả danh sách rỗng an toàn
    expect(await model.loadAnimationClips()).toEqual({ loaded: [], failures: {} });
    expect(model.getLightRig()).not.toBeNull();
    expect(model.getLoadedClips()).toEqual([]);

    // Nạp VRM với callback onProgress
    const rich = createRichMockVrm();
    mockLoadGLTF.mockImplementationOnce((_path, onLoad, onProgress) => {
      onProgress?.({ loaded: 50, total: 100 } as ProgressEvent);
      onLoad({ userData: { vrm: rich.vrm }, scene: rich.vrm.scene });
    });
    const vrmProgress: number[] = [];
    await model.loadModel('/models/lyra.vrm', (pct) => vrmProgress.push(pct));
    expect(vrmProgress).toEqual([50]);

    // Nạp clip thành công cập nhật getLoadedClips()
    loadMixamoAnimationSetMock.mockResolvedValueOnce({
      clips: { idle: { name: 'idle', duration: 1, tracks: {} } },
      failures: {},
    });
    const loaded = await model.loadAnimationClips({ idle: '/idle.vrma' });
    expect(loaded.loaded).toEqual(['idle']);
    expect(model.getLoadedClips()).toEqual(['idle']);

    // Nạp FBX thất bại → reject rõ lỗi sau khi vẫn gọi onProgress
    mockLoadFBX.mockImplementationOnce((_path, _onLoad, onProgress, onError) => {
      onProgress?.({ loaded: 25, total: 100 } as ProgressEvent);
      onError?.(new Error('FBX corrupted'));
    });
    const fbxProgress: number[] = [];
    await expect(
      model.loadModel('/models/broken.fbx', (pct) => fbxProgress.push(pct)),
    ).rejects.toThrow('FBX corrupted');
    expect(fbxProgress).toEqual([25]);

    // dispose() giải phóng cả texture map, material lẫn skeleton trên scene VRM
    model.dispose();
    expect(rich.texDispose).toHaveBeenCalled();
    expect(rich.matDispose).toHaveBeenCalled();
    expect(rich.skeletonDispose).toHaveBeenCalled();
  });

  it('thực thi các hàm công khai (stepLocomotion, dangle on/off, gesture, inspecting, listening, speaking, contact preset, saccade ngẫu nhiên, telemetry)', async () => {
    const model = use3DModel();
    model.initRenderer(document.createElement('canvas'), 400, 600);

    const rich = createRichMockVrm();
    mockLoadGLTF.mockImplementationOnce((_path, onLoad) => {
      onLoad({ userData: { vrm: rich.vrm }, scene: rich.vrm.scene });
    });
    await model.loadModel('/models/lyra.vrm');

    model.stepLocomotion(0.25, 1.5, false, 1 / 60);
    expect(animationMocks.updateLocomotionStep).toHaveBeenCalledWith(0.25, 1.5, false, 1 / 60);

    // Dangle bật → đặt state dangle & biểu cảm ngạc nhiên dịu (#265 avatarDangle); tắt → phục hồi idle & xoá biểu cảm
    model.setDangleState(true, 120);
    expect(animationMocks.setState).toHaveBeenCalledWith('dangle');
    expect(rich.exprValues.surprised).toBeCloseTo(DANGLE_EXPRESSION_WEIGHTS.surprised, 5);
    expect(rich.exprValues.oh).toBeCloseTo(DANGLE_EXPRESSION_WEIGHTS.oh, 5);
    expect(rich.exprValues.aa).toBeCloseTo(DANGLE_EXPRESSION_WEIGHTS.aa, 5);

    model.setDangleState(false);
    expect(animationMocks.setState).toHaveBeenCalledWith('idle');
    expect(animationMocks.setMotionWeight).toHaveBeenLastCalledWith(0);
    expect(rich.exprValues.surprised).toBe(0);
    expect(rich.exprValues.oh).toBe(0);
    expect(rich.exprValues.aa).toBe(0);

    model.playGesture('wave');
    expect(animationMocks.playGesture).toHaveBeenCalledWith('wave');

    model.setInspecting(true);
    model.setInspecting(false);
    expect(animationMocks.setInspecting).toHaveBeenNthCalledWith(1, true);
    expect(animationMocks.setInspecting).toHaveBeenNthCalledWith(2, false);

    model.setListening(true);
    model.setListening(false);
    expect(animationMocks.setListening).toHaveBeenNthCalledWith(1, true);
    expect(animationMocks.setListening).toHaveBeenNthCalledWith(2, false);

    model.setSpeaking(true);
    model.setSpeaking(false);
    expect(animationMocks.setSpeaking).toHaveBeenNthCalledWith(1, true);
    expect(animationMocks.setSpeaking).toHaveBeenNthCalledWith(2, false);

    model.setAliveContactPreset('chin');
    model.setAliveContactPreset('none');
    model.triggerSaccade(); // không truyền tham số → nhánh sinh góc ngẫu nhiên
    expect(model.getBlinkTelemetry()).toBeDefined();

    // Face tracking mouthOpen <= 0.1 khép dần biểu cảm 'aa' thay vì đóng cứng
    rich.exprValues.aa = 0.6;
    model.setFaceTrackingActive(true);
    model.updateExpressions({
      eyeBlinkLeft: 0,
      eyeBlinkRight: 0,
      jawOpen: 0,
      mouthOpen: 0.02,
      mouthSmileLeft: 0,
      mouthSmileRight: 0,
      browInnerUp: 0,
      browDownLeft: 0,
      browDownRight: 0,
      cheekPuff: 0,
      mouthPucker: 0,
      mouthFrownLeft: 0,
      mouthFrownRight: 0,
      eyeWideLeft: 0,
      eyeWideRight: 0,
      eyeSquintLeft: 0,
      eyeSquintRight: 0,
    } as never);
    expect(rich.exprValues.aa).toBeLessThan(0.6);
    expect(rich.exprValues.aa).toBeGreaterThanOrEqual(0);

    model.dispose();
  });

  it('chạy vòng render: bỏ qua khung khi freeze, quay người kèm turn banking, cập nhật barge-in, lip-sync RMS và applyVrmaAuxChannels', async () => {
    const model = use3DModel();
    model.initRenderer(document.createElement('canvas'), 400, 600);

    const rich = createRichMockVrm();
    mockLoadGLTF.mockImplementationOnce((_path, onLoad) => {
      onLoad({ userData: { vrm: rich.vrm }, scene: rich.vrm.scene });
    });
    await model.loadModel('/models/lyra.vrm');

    const frameHook = vi.fn();
    model.setFrameUpdate(frameHook);
    model.setFacing(-1, false); // quay mượt để đi qua nhánh facingCurrent !== facingTarget & turn banking
    model.setExpression('happy', 0.7, 2000);

    const analyser = {
      fftSize: 256,
      smoothingTimeConstant: 0.4,
      frequencyBinCount: 128,
      getByteFrequencyData: vi.fn((arr: Uint8Array) => {
        arr.fill(180);
      }),
    } as unknown as AnalyserNode;
    model.startAudioDrivenLipSync(analyser);

    // Bắt đầu vòng lặp render (gọi đồng bộ khung đầu rồi đăng ký RAF; gọi lần 2 không tạo RAF thứ hai)
    model.startRenderLoop();
    const rafCountAfterStart = rafQueue.length;
    model.startRenderLoop();
    expect(rafQueue.length).toBe(rafCountAfterStart);
    frameHook.mockClear();

    const baseNow = performance.now() + 1000;

    // 1. Khi LIVA_AVATAR_DEMOTE_LEVEL = 'freeze', khung bị bỏ qua hoàn toàn
    (globalThis as Record<string, unknown>).LIVA_AVATAR_DEMOTE_LEVEL = 'freeze';
    rafQueue.shift()!(baseNow);
    expect(frameHook).not.toHaveBeenCalled();
    delete (globalThis as Record<string, unknown>).LIVA_AVATAR_DEMOTE_LEVEL;

    // 2. Chạy khung bình thường với kênh phụ VRMA + lookAt kiểu clip + barge-in
    animationMocks.auxSample = {
      expressions: { happy: 0.6 },
      blink: 0.2,
      lookAt: { yawDeg: 10, pitchDeg: -5 },
    };
    model.onBargeIn();
    // Khung đang barge-in: updateBargeIn chạy và updateAudioLipSync nhường cho barge-in
    rafQueue.shift()!(baseNow + 200);
    expect(frameHook).toHaveBeenCalledTimes(1);
    expect(rich.applyYawPitch).toHaveBeenCalled();

    // 3. Chạy nhiều khung liên tiếp để bargeInTimer tụt về 0 (reset surprised=0) và tắt aux VRMA sạch
    animationMocks.auxSample = null;
    const origGetDelta = THREE.Clock.prototype.getDelta;
    vi.spyOn(THREE.Clock.prototype, 'getDelta').mockReturnValue(0.1);
    for (let i = 0; i < 8; i += 1) {
      rafQueue.shift()!(baseNow + 400 + i * 100);
    }
    expect(rich.exprValues.surprised).toBe(0);

    // 4. Kiểm tra phản hồi sự kiện visibilitychange trên document
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));

    THREE.Clock.prototype.getDelta = origGetDelta;
    model.stopRenderLoop();
    model.dispose();
  });
});
