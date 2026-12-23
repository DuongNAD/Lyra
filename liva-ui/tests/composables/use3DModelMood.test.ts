/**
 * Mặt, động tác và cử động vặt phải cùng một cảm xúc — chạy qua engine thật
 * (`use3DModel` + `useAvatarAnimation`), chỉ giả renderer, bộ nạp và clip.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { use3DModel } from '../../src/composables/use3DModel';
import type { AvatarAnimationApi } from '../../src/composables/useAvatarAnimation';

const state = vi.hoisted(() => ({
  animation: null as unknown,
  clips: {} as Record<string, { name: string; duration: number; tracks: object }>,
  face: {} as Record<string, number>,
  played: [] as string[],
}));

vi.mock('../../src/composables/useAvatarAnimation', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/composables/useAvatarAnimation')>();
  return {
    ...actual,
    useAvatarAnimation: () => {
      const api = actual.useAvatarAnimation();
      const play = api.playGesture;
      api.playGesture = (name) => {
        state.played.push(name);
        play(name);
      };
      state.animation = api;
      return api;
    },
  };
});

vi.mock('../../src/composables/mixamoClipLoader', () => ({
  DEFAULT_MIXAMO_CLIP_PATHS: {},
  DEFAULT_FULL_AVATAR_CLIP_PATHS: {},
  loadMixamoAnimationSet: vi.fn(async () => ({ clips: state.clips, failures: {} })),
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
  class MockClock {
    getDelta() {
      return 0.1;
    }
  }
  return { ...actual, WebGLRenderer: MockWebGLRenderer, Clock: MockClock };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    register = vi.fn();
    load(_url: string, onLoad: (gltf: object) => void) {
      const scene = new THREE.Object3D();
      const vrm = {
        scene,
        update: vi.fn(),
        expressionManager: {
          setValue: (name: string, weight: number) => {
            state.face[name] = weight;
          },
          getValue: (name: string) => state.face[name] ?? 0,
          update: vi.fn(),
        },
        lookAt: { applier: { lookAt: vi.fn(), applyYawPitch: vi.fn() } },
      };
      onLoad({ scene, userData: { vrm } });
    }
  },
}));

vi.mock('@pixiv/three-vrm', () => ({
  VRMLoaderPlugin: vi.fn(),
  VRM: vi.fn(),
  VRMUtils: {
    removeUnnecessaryVertices: vi.fn(),
    combineSkeletons: vi.fn(),
    rotateVRM0: vi.fn(),
  },
}));

let dispose: (() => void) | null = null;

async function createEngine(clips: Record<string, number>) {
  state.face = {};
  state.played = [];
  state.clips = Object.fromEntries(
    Object.entries(clips).map(([name, duration]) => [name, { name, duration, tracks: {} }])
  );
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const model = use3DModel();
  model.initRenderer(document.createElement('canvas'));
  await model.loadModel('models/avatar.vrm');
  await model.loadAnimationClips();
  model.startRenderLoop();
  dispose = () => model.dispose();
  let now = 0;
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 10); i += 1) {
      now += 100;
      frames.shift()?.(now);
    }
  };
  return { model, run, animation: state.animation as AvatarAnimationApi };
}

afterEach(() => {
  dispose?.();
  dispose = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('use3DModel — mặt và thân cùng một cảm xúc', () => {
  it('đang buồn mà được lệnh vẫy tay thì chỉ chào nhỏ', async () => {
    const { model, run, animation } = await createEngine({ wave: 3, nod_small: 2 });
    model.setExpression('sad');
    model.playGesture('wave');
    run(0.3);
    expect(animation.getActiveGesture?.()).toBe('wave_soft');
    expect(model.allowsJump()).toBe(false);
  });

  it('đang vẫy tay mà chuyển sang buồn thì nhả động tác', async () => {
    const { model, run, animation } = await createEngine({ wave: 3 });
    model.playGesture('wave');
    run(1);
    expect(animation.getActiveGesture?.()).toBe('wave');
    model.setExpression('sad');
    expect(animation.getActiveGesture?.()).toBeNull();
  });

  it('mặt giữ tới khi clip cùng cảm xúc chạy xong rồi mới tắt', async () => {
    const { model, run } = await createEngine({ laugh: 6 });
    model.setExpression('happy');
    model.playGesture('laugh');
    run(5.5);
    expect(state.face.happy).toBeGreaterThan(0.6);
    run(3);
    expect(state.face.happy).toBe(0);
  });

  it('mặt buồn vừa tắt thì cử động vặt không vẫy tay, hết dư âm mới được', async () => {
    // rng = 0: lịch cử động vặt nổ sau đúng 8 s rảnh, tức trong khoảng dư âm.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { model, run } = await createEngine({ wave_small: 2 });
    model.setExpression('sad');
    run(16); // 4 s mặt buồn + 12 s dư âm
    expect(state.face.sad).toBe(0);
    expect(state.played).not.toContain('wave_small');
    run(30);
    expect(state.played).toContain('wave_small');
  });
});
