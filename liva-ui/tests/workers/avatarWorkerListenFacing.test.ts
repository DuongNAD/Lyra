/**
 * Đường worker với clip thật: đang nghe, chờ xác nhận thì mặt hướng về người dùng và dáng tay là dáng của
 * trạng thái (đang nghĩ chỉ đo tay), dù lúc vào còn dở một dáng chờ theo tâm trạng hay một cử chỉ rảnh (ngó quanh, vuốt tóc…).
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';

const state = vi.hoisted(() => ({
  clips: {} as Record<string, unknown>,
  nodes: new Map<string, unknown>(),
  face: {} as Record<string, number>,
  eyeYaw: 0,
  dt: 1 / 60,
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
    getContext = () => null;
    info = { render: {}, memory: {} };
    capabilities = { getMaxAnisotropy: () => 1 };
    shadowMap = {};
    outputColorSpace = '';
  }
  class MockClock {
    getDelta() {
      return state.dt;
    }
  }
  return { ...actual, WebGLRenderer: MockWebGLRenderer, Clock: MockClock };
});

// Chỉ `load` (tải model) là giả; `parse` vẫn thật để đọc clip .vrma.
vi.mock('three/examples/jsm/loaders/GLTFLoader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/examples/jsm/loaders/GLTFLoader.js')>();
  return {
    GLTFLoader: class extends actual.GLTFLoader {
      load(_url: string, onLoad: (gltf: never) => void) {
        const vrm = stubVrm();
        onLoad({ scene: vrm.scene, userData: { vrm } } as never);
      }
    },
  };
});

vi.mock('@pixiv/three-vrm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pixiv/three-vrm')>()),
  VRMLoaderPlugin: class {
    name = 'stub';
  },
  VRMUtils: { removeUnnecessaryVertices: vi.fn(), removeUnnecessaryJoints: vi.fn(), combineSkeletons: vi.fn(), rotateVRM0: vi.fn() },
}));

vi.mock('../../src/composables/mixamoClipLoader', () => ({
  DEFAULT_FULL_AVATAR_CLIP_PATHS: {},
  loadMixamoAnimationSet: vi.fn(async () => ({ clips: state.clips, failures: {} })),
}));

import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';

/** Đọc clip thì bỏ kênh mặt: mặt giả không có track biểu cảm. */
function stubVrm(withFace = true): VRM {
  const scene = new THREE.Group();
  state.nodes.clear();
  for (const bone of CONTROLLED_BONES) {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    if (bone === 'hips') node.position.set(0, 0.92, 0);
    scene.add(node);
    state.nodes.set(bone, node);
  }
  const get = (bone: string) => (state.nodes.get(bone) as THREE.Object3D | undefined) ?? null;
  return {
    scene,
    meta: { metaVersion: '1' },
    humanoid: { getNormalizedBoneNode: get, getRawBoneNode: get, normalizedRestPose: { hips: { position: [0, 0.92, 0] } } },
    expressionManager: !withFace ? undefined : {
      setValue: (name: string, weight: number) => {
        state.face[name] = weight;
      },
      getValue: (name: string) => state.face[name] ?? 0,
      getExpression: () => ({}),
      update: vi.fn(),
    },
    lookAt: {
      applier: {
        applyYawPitch: (yaw: number) => {
          state.eyeYaw = yaw;
        },
        lookAt: vi.fn(),
      },
    },
    springBoneManager: null,
    update: vi.fn(),
  } as unknown as VRM;
}

const node = (bone: string) => state.nodes.get(bone) as THREE.Object3D;

/** Cổ tay so với vai, hai bên. */
function wrists() {
  return (['left', 'right'] as const).map((side) => {
    const s = side === 'left' ? 1 : -1;
    const upper = node(`${side}UpperArm`).quaternion;
    const fore = upper.clone().multiply(node(`${side}LowerArm`).quaternion);
    return new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0)
      .applyQuaternion(upper)
      .add(new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.lower, 0, 0).applyQuaternion(fore));
  });
}

/** Lệch ngang đầu cộng mắt so với người dùng (độ). */
function gazeYawDeg() {
  const head = node('neck').quaternion.clone().multiply(node('head').quaternion);
  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(head);
  return Math.abs((Math.atan2(forward.x, forward.z) * 180) / Math.PI + state.eyeYaw);
}

beforeAll(async () => {
  const paths = getLyraClipPaths() as Record<string, string>;
  const keys = new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS,
    'listen', 'idle_happy', 'idle_sad', 'idle_annoyed']);
  for (const key of keys) {
    const file = paths[key];
    if (!file) continue;
    const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    state.clips[key] = await parseVrmaBuffer(buffer, stubVrm(false), file);
  }
});

const MOODS = ['happy', 'sad', 'angry', 'surprised', 'relaxed'];
const RUNNING = [null, 'look_around', 'tuck_hair', 'small_stretch', 'hands_on_hips'];
const MARKS = [0.6, 1, 2, 3.5];

describe.each([60, 30])('avatarWorker — hướng về người dùng (%i khung/giây)', (fps) => {
  it.each([['SET_LISTENING', 'đang nghe'], ['SET_PENDING', 'đang chờ xác nhận'], ['SET_THINKING', 'đang nghĩ']])('%s (%s)', async (type) => {
    state.dt = 1 / fps;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    vi.stubGlobal('close', vi.fn());
    vi.stubGlobal('postMessage', vi.fn());
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const before = (globalThis as { onmessage?: unknown }).onmessage;
    vi.resetModules();
    await import('../../src/workers/avatarWorker');
    const onmessage = (globalThis as unknown as { onmessage: (e: MessageEvent) => unknown }).onmessage;
    const send = (data: object) => onmessage({ data } as MessageEvent);
    let now = performance.now();
    const run = (seconds: number) => {
      for (let i = 0; i < Math.round(seconds * fps); i += 1) {
        now += 1000 / fps + 0.01;
        clock += 1000 / fps;
        frames.shift()?.(now);
      }
    };
    await send({ type: 'INIT', canvas: { addEventListener: vi.fn(), removeEventListener: vi.fn(), style: {} }, width: 300, height: 500, dpr: 1 });
    await send({ type: 'LOAD_MODEL', modelPath: 'models/avatar.vrm' });
    await send({ type: 'LOAD_ANIMATIONS' });
    await send({ type: 'START_RENDER_LOOP' });

    const attend = async (mood: string, gesture: string | null, wait: number) => {
      await send({ type: 'SET_EXPRESSION', emotion: 'neutral' });
      run(5);
      await send({ type: 'SET_EXPRESSION', emotion: mood, intensity: 1, holdMs: 30_000 });
      run(wait);
      if (gesture) {
        await send({ type: 'PLAY_GESTURE', name: gesture, source: 'app' });
        run(0.8);
      }
      await send({ type, active: true });
      let at = 0;
      const samples = MARKS.map((t) => {
        run(t - at);
        at = t;
        return { t, yaw: gazeYawDeg(), arms: wrists() };
      });
      await send({ type, active: false });
      run(3);
      return samples;
    };

    const bad: string[] = [];
    // Mốc: vào trạng thái từ đứng yên trung tính.
    const plain = await attend('neutral', null, 2);
    for (const mood of MOODS) {
      for (const gesture of RUNNING) {
        const got = await attend(mood, gesture, 2);
        got.forEach((s, i) => {
          // Nghĩ thì cố ý nhìn lên, nhìn sang: chỉ đo tay.
          if (type !== 'SET_THINKING' && s.yaw > 12) bad.push(`${mood} ${gesture ?? 'dáng chờ'} ${s.t}s: mặt lệch ${s.yaw.toFixed(0)}°`);
          const off = Math.max(...s.arms.map((w, k) => w.distanceTo(plain[i].arms[k])));
          // Tay đang giơ cao (cử chỉ vặt vừa nhả) hạ theo đường của nó, mất gần 1 giây: dáng tay đo từ 1 giây.
          // Chờ xác nhận không có dáng tay riêng, lại thêm dáng chờ theo tâm trạng rút 1,3 giây: đo từ 2 giây.
          if (s.t >= { SET_LISTENING: 1, SET_PENDING: 2, SET_THINKING: 3.5 }[type]! && off > 0.08) bad.push(`${mood} ${gesture ?? 'dáng chờ'} ${s.t}s: tay lệch ${off.toFixed(2)} m`);
        });
      }
    }
    await send({ type: 'DISPOSE' });
    (globalThis as { onmessage?: unknown }).onmessage = before;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(bad).toEqual([]);
  }, 120_000);
});
