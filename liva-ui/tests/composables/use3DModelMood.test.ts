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
  it('đang buồn mà được lệnh vẫy tay thì không vẫy', async () => {
    const { model, run, animation } = await createEngine({ wave: 3, nod_small: 2 });
    model.setExpression('sad');
    model.playGesture('wave');
    run(0.3);
    expect(animation.getActiveGesture?.()).toBeNull();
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

  it('đổi sang cử chỉ khác nhóm: mặt mới chỉ vào khi cử chỉ mới bắt đầu', async () => {
    const clock = { at: new Date(2026, 11, 23, 10, 0, 0).getTime() };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.at);
    const { model, run, animation } = await createEngine({ apologize: 4, happy: 3 });
    const pass = (seconds: number) => {
      for (let i = 0; i < Math.round(seconds * 10); i += 1) {
        clock.at += 100;
        run(0.1); // mỗi khung của engine dài đúng 0,1 s
      }
    };
    model.playGesture('apologize');
    pass(1.5);
    model.setExpression('happy');
    model.playGesture('happy');
    pass(0.3);
    expect(animation.getActiveGesture?.()).not.toBe('happy');
    expect(state.face.happy ?? 0).toBeLessThan(0.15);
    pass(0.5);
    expect(animation.getActiveGesture?.()).toBe('happy');
    expect(state.face.happy).toBeGreaterThan(0.3);
  });

  it('đang mừng mà người dùng nói chuyện buồn thì tay nhả và mặt vui rút ngay', async () => {
    const { model, run, animation } = await createEngine({ happy: 6 });
    model.setExpression('happy');
    model.playGesture('happy');
    run(1.5);
    model.noteUserText?.('bạn tên gì'); // câu thường: giữ nguyên
    model.noteUserText?.('mai mình đi chơi, vui quá');
    run(0.2);
    expect(animation.getActiveGesture?.()).toBe('happy');
    expect(state.face.happy).toBeGreaterThan(0.5);
    model.noteUserText?.('hôm nay mình buồn quá');
    expect(animation.getActiveGesture?.()).toBeNull();
    run(0.2);
    expect(state.face.happy).toBeLessThan(0.3);
    run(0.1);
    expect(state.face.happy).toBeLessThan(0.15);
    model.playGesture('happy'); // tự phát trong lúc còn lo cho bạn: không được vui lại
    run(0.3);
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

  it('rảnh thì chỉ làm cử chỉ theo lịch của bộ điều phối, và không lúc nào dồn dập', async () => {
    const clock = { at: new Date(2026, 11, 23, 10, 0, 0).getTime() };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.at);
    const { model, run } = await createEngine({ shift_weight: 2, look_around: 2, wave_small: 2 });
    model.playGesture('wave_small');
    const tick = (seconds: number) => {
      for (let i = 0; i < seconds * 2; i += 1) {
        clock.at += 500;
        run(0.5);
      }
    };
    tick(20);
    expect(state.played).toEqual(['wave_small']);
    tick(60);
    const idle = state.played.slice(1);
    expect(idle.length).toBeGreaterThanOrEqual(1);
    expect(idle.length).toBeLessThanOrEqual(3);
    expect(idle).not.toContain('wave_small');
  });

  it('lời người dùng buồn làm mặt dịu lại và chặn vẫy vui', async () => {
    const { model, run, animation } = await createEngine({ wave: 3, wave_soft: 3 });
    model.noteUserText?.('hôm nay mình buồn quá');
    model.playGesture('wave');
    run(0.3);
    expect(animation.getActiveGesture?.()).toBeNull();
    expect(state.face.relaxed).toBeGreaterThan(0);
    expect(state.face.sad ?? 0).toBe(0);
  });
});
