/**
 * Đường worker: lớp mặt theo trạng thái chạy sau mọi lớp mặt khác trong khung của worker. Chỉ giả bộ nạp,
 * renderer và clip; tin nhắn vào như từ luồng chính.
 */
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ face: {} as Record<string, number> }));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class MockWebGLRenderer {
    setSize = vi.fn();
    setPixelRatio = vi.fn();
    setClearColor = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    getContext = () => null;
    info = { render: {}, memory: {} };
    capabilities = { getMaxAnisotropy: () => 1 };
    shadowMap = {};
    outputColorSpace = '';
  }
  class MockClock {
    getDelta() {
      return 1 / 60;
    }
  }
  return { ...actual, WebGLRenderer: MockWebGLRenderer, Clock: MockClock };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', async () => {
  const THREE = await import('three');
  return {
    GLTFLoader: class {
      register() {
        return this;
      }
      load(_url: string, onLoad: (gltf: unknown) => void) {
        const scene = new THREE.Group();
        const vrm = {
          scene,
          meta: { metaVersion: '1' },
          humanoid: { getNormalizedBoneNode: () => null, getRawBoneNode: () => null },
          expressionManager: {
            setValue: (name: string, weight: number) => {
              state.face[name] = weight;
            },
            getValue: (name: string) => state.face[name] ?? 0,
            getExpression: () => ({}),
            update: vi.fn(),
          },
          lookAt: null,
          springBoneManager: null,
          update: vi.fn(),
        };
        onLoad({ scene, userData: { vrm } });
      }
    },
  };
});

vi.mock('@pixiv/three-vrm', () => ({
  VRMLoaderPlugin: class {},
  VRMUtils: { removeUnnecessaryVertices: vi.fn(), removeUnnecessaryJoints: vi.fn(), combineSkeletons: vi.fn(), rotateVRM0: vi.fn() },
}));

vi.mock('../../src/composables/mixamoClipLoader', () => ({
  DEFAULT_FULL_AVATAR_CLIP_PATHS: {},
  loadMixamoAnimationSet: vi.fn(async () => ({ clips: {}, failures: {} })),
}));

const MOOD_KEYS = ['happy', 'sad', 'angry', 'surprised', 'happy_mouth_L', 'happy_mouth_R', 'happy_eye', 'brow_happy', 'brow_sad', 'brow_angry', 'sad_mouth', 'aa'];

describe('avatarWorker — mặt theo trạng thái', () => {
  it('đang nghe, nghĩ, chờ xác nhận thì mặt tâm trạng nhường trong 0,6 giây rồi trở lại', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    vi.stubGlobal('close', vi.fn());
    vi.stubGlobal('postMessage', vi.fn());
    const before = (globalThis as { onmessage?: unknown }).onmessage;
    await import('../../src/workers/avatarWorker');
    const onmessage = (globalThis as unknown as { onmessage: (e: MessageEvent) => unknown }).onmessage;
    const send = (data: object) => onmessage({ data } as MessageEvent);
    let now = performance.now();
    const run = (seconds: number) => {
      for (let i = 0; i < Math.round(seconds * 60); i += 1) {
        now += 1000 / 60 + 0.01;
        frames.shift()?.(now);
      }
    };
    const left = () => MOOD_KEYS.filter((k) => (state.face[k] ?? 0) >= 0.05);

    await send({ type: 'INIT', canvas: { addEventListener: vi.fn(), removeEventListener: vi.fn(), style: {} }, width: 300, height: 500, dpr: 1 });
    await send({ type: 'LOAD_MODEL', modelPath: 'models/avatar.vrm' });
    await send({ type: 'START_RENDER_LOOP' });
    run(1);

    for (const mood of ['happy', 'sad', 'angry', 'surprised']) {
      for (const [type, key] of [['SET_LISTENING', 'listening'], ['SET_THINKING', 'thinking'], ['SET_PENDING', 'active']]) {
        await send({ type: 'SET_EXPRESSION', emotion: mood, intensity: 1, holdMs: 30_000 });
        run(1.5);
        expect(state.face[mood], `${mood} trước ${type}`).toBeGreaterThan(0.3);
        await send({ type, [key]: true, active: true });
        run(0.6);
        expect(left(), `${mood} ${type}`).toEqual([]);
        await send({ type, [key]: false, active: false });
        run(1);
        expect(state.face[mood], `${mood} sau ${type}`).toBeGreaterThan(0.3);
      }
    }

    await send({ type: 'DISPOSE' });
    (globalThis as { onmessage?: unknown }).onmessage = before;
    vi.unstubAllGlobals();
  });
});
