/**
 * Đang nghe, đang nghĩ, đang chờ xác nhận thì mặt theo trạng thái, không theo tâm trạng, và miệng khép;
 * vừa bắt đầu nghĩ phải thấy ngay. Chạy qua engine thật (`use3DModel`), chỉ giả renderer, bộ nạp và clip.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { use3DModel } from '../../src/composables/use3DModel';
import { createConversationalBehaviorController } from '../../src/utils/conversationalBehavior';
import { StateFaceYield } from '../../src/utils/avatarEmotionLayer';

const state = vi.hoisted(() => ({
  animation: null as unknown,
  clips: {} as Record<string, { name: string; duration: number; tracks: object }>,
  face: {} as Record<string, number>,
  played: [] as string[],
  pending: [] as boolean[],
  dt: 1 / 60,
}));

vi.mock('../../src/utils/conversationalBehavior', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/conversationalBehavior')>();
  return {
    ...actual,
    createConversationalBehaviorController: (...args: Parameters<typeof actual.createConversationalBehaviorController>) => {
      const controller = actual.createConversationalBehaviorController(...args);
      const setPending = controller.setPending;
      controller.setPending = (active) => {
        state.pending.push(active);
        setPending(active);
      };
      return controller;
    },
  };
});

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
      return state.dt;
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

async function createEngine(fps: number) {
  state.dt = 1 / fps;
  state.face = {};
  state.played = [];
  state.clips = {};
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
    for (let i = 0; i < Math.round(seconds * fps); i += 1) {
      now += 1000 / fps + 0.01;
      frames.shift()?.(now);
    }
  };
  return { model, run };
}

afterEach(() => {
  dispose?.();
  dispose = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MOODS = ['happy', 'sad', 'angry', 'surprised'] as const;
const STATES = {
  'đang nghe': 'setListening',
  'đang nghĩ': 'setThinking',
  'đang chờ xác nhận': 'setPending',
} as const;

/** Hình tâm trạng và hình miệng mở còn lại (>= 0,05). */
const MOOD_KEYS = [
  'happy', 'sad', 'angry', 'surprised', 'relaxed',
  'happy_mouth', 'happy_mouth_L', 'happy_mouth_R', 'happy_eye', 'blink_smile', 'brow_happy',
  'sad_mouth', 'sad_eye', 'brow_sad', 'angry_eye', 'brow_angry',
  'aa', 'ih', 'ou', 'ee', 'oh',
];
const left = () =>
  MOOD_KEYS.filter((k) => (state.face[k] ?? 0) >= 0.05).map((k) => `${k}=${state.face[k].toFixed(2)}`);

describe.each([60, 30])('mặt theo trạng thái (%i khung/giây)', (fps) => {
  describe.each(Object.entries(STATES))('%s', (_label, method) => {
    it.each(MOODS)('tâm trạng %s nhường trong 0,6 giây rồi trở lại', async (mood) => {
      const { model, run } = await createEngine(fps);
      model.setExpression(mood, 1, 20_000);
      run(1.5);
      expect(state.face[mood]).toBeGreaterThan(0.3);
      model[method]?.(true);
      run(0.6);
      expect(left()).toEqual([]);
      for (let i = 0; i < 8; i += 1) {
        run(0.5);
        expect(left()).toEqual([]);
      }
      model[method]?.(false);
      run(1);
      expect(state.face[mood]).toBeGreaterThan(0.3);
    });
  });

  it.each(Object.entries(STATES))('%s: vào và ra không hình nào nhảy quá một nấc trong một khung', async (_label, method) => {
    for (const mood of MOODS) {
      const { model, run } = await createEngine(fps);
      model.setExpression(mood, 1, 20_000);
      run(1.5);
      let prev = { ...state.face };
      for (const on of [true, false]) {
        model[method]?.(on);
        for (let i = 0; i < Math.round(1 * fps); i += 1) {
          run(1 / fps);
          for (const key of [...MOOD_KEYS.slice(0, -5), 'smile_soft']) {
            const step = Math.abs((state.face[key] ?? 0) - (prev[key] ?? 0));
            expect(step, `${mood} ${key} ${on ? 'vào' : 'ra'} khung ${i}`).toBeLessThanOrEqual(4 / fps + 1e-6);
          }
          prev = { ...state.face };
        }
      }
      dispose?.();
      dispose = null;
    }
  });

  it('đang nói thì mặt tâm trạng giữ nguyên', async () => {
    const { model, run } = await createEngine(fps);
    model.setExpression('happy', 1, 20_000);
    run(1.5);
    model.setThinking?.(true);
    model.startLipSync?.();
    run(1);
    expect(state.face.happy).toBeGreaterThan(0.2);
  });

  it('vừa bắt đầu nghĩ: trong 0,3 giây mày đã nhướng', async () => {
    const { model, run } = await createEngine(fps);
    run(1);
    model.setThinking?.(true);
    run(0.3);
    expect(state.face.brow_surprised ?? 0).toBeGreaterThan(0.2);
    model.setThinking?.(false);
    run(2);
    expect(state.face.brow_surprised ?? 0).toBeLessThan(0.05);
  });

  it('vừa bắt đầu nghĩ: trong 0,3 giây mắt liếc lên chếch, đầu nghiêng 4 tới 6 độ', () => {
    for (let seed = 0; seed < 8; seed += 1) {
      let s = seed + 1;
      const behavior = createConversationalBehaviorController({ rng: () => ((s = (s * 48271) % 2147483647) / 2147483647) });
      behavior.setThinking(true);
      let sample = behavior.update(1 / fps);
      for (let i = 1; i < Math.round(0.3 * fps); i += 1) sample = behavior.update(1 / fps);
      expect(sample.gazePitchDeg).toBeGreaterThanOrEqual(12);
      expect(Math.abs(sample.gazeYawDeg)).toBeGreaterThanOrEqual(8);
      const rollDeg = (Math.abs(sample.headRollRad) * 180) / Math.PI;
      expect(rollDeg).toBeGreaterThanOrEqual(4);
      expect(rollDeg).toBeLessThanOrEqual(6);
      expect(sample.thinkingPoseActive).toBe(false);
    }
  });
});

describe('đường luồng chính', () => {
  it('setPending của engine tới được lớp ánh nhìn: chờ xác nhận thì không liếc đi', async () => {
    state.pending = [];
    const { model } = await createEngine(60);
    model.setPending?.(true);
    model.setPending?.(false);
    expect(state.pending).toEqual([true, false]);
  });
});

describe('StateFaceYield hãm mặt lúc đổi trạng thái', () => {
  const dt = 1 / 60;
  it.each([
    ['vào', false, 0, 1],
    ['ra', true, 1, 0],
  ])('lúc %s, clip giành hay trả một hình thì mặt đi từng nấc', (_label, attentive, from, to) => {
    const values: Record<string, number> = { blink_smile: from };
    const face = {
      getValue: (name: string) => values[name] ?? 0,
      setValue: (name: string, weight: number) => {
        values[name] = weight;
      },
    };
    const layer = new StateFaceYield();
    layer.update(dt, attentive, face);
    const before = values.blink_smile;
    values.blink_smile = to;
    layer.update(dt, !attentive, face);
    expect(Math.abs(values.blink_smile - before)).toBeLessThanOrEqual(4 * dt + 1e-6);
  });
});
