import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { VRM } from '@pixiv/three-vrm';
import {
  CONTROLLED_BONES,
  FINGER_BONES,
  HEAD_CLIP_BONES,
  useAvatarAnimation,
} from '../../src/composables/useAvatarAnimation';
import type { QuaternionTuple, RetargetedClip } from '../../src/composables/mixamoRetarget';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { use3DModel } from '../../src/composables/use3DModel';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

function axisAngle(axis: 'x' | 'y' | 'z', radians: number): QuaternionTuple {
  const half = radians / 2;
  const s = Math.sin(half);
  return [axis === 'x' ? s : 0, axis === 'y' ? s : 0, axis === 'z' ? s : 0, Math.cos(half)];
}

function makeFullVrm(restHipsY = 0.92, withMToon = true) {
  const scene = new THREE.Group();
  const nodes = new Map<string, THREE.Object3D>();
  for (const bone of CONTROLLED_BONES) {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    if (bone === 'hips') {
      node.position.set(0, restHipsY, 0);
    }
    scene.add(node);
    nodes.set(bone, node);
  }
  const mat = withMToon ? new THREE.MeshBasicMaterial() : new THREE.MeshStandardMaterial();
  if (withMToon) {
    (mat as unknown as { isMToonMaterial?: boolean }).isMToonMaterial = true;
  }
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.6, 0.3), mat));

  const applyYawPitch = vi.fn();
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (name: string) => nodes.get(name) ?? null,
      normalizedRestPose: {
        hips: { position: [0, restHipsY, 0] },
      },
    },
    lookAt: {
      yaw: 0,
      pitch: 0,
      target: undefined,
      applier: { applyYawPitch },
    },
    expressionManager: {
      setValue: vi.fn(),
      getValue: vi.fn(() => 0),
    },
    update: vi.fn(),
  } as unknown as VRM;

  return { vrm, nodes, applyYawPitch };
}

describe('K190 — phát đầy đủ 30 xương ngón, cổ/đầu, dịch hông VRMA & phối hợp look-at', () => {
  const prevFootPlant = (globalThis as Record<string, unknown>).LIVA_FOOT_PLANT;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).LIVA_FOOT_PLANT = false;
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).LIVA_FOOT_PLANT = prevFootPlant;
    vi.restoreAllMocks();
  });

  it('phát đủ 30 xương ngón tay từ clip wave rồi trả gọn về 0 sau khi clip kết thúc', () => {
    expect(FINGER_BONES).toHaveLength(30);
    expect(HEAD_CLIP_BONES).toEqual(['neck', 'head']);

    const anim = useAvatarAnimation();
    const { vrm, nodes } = makeFullVrm();

    const tracks: RetargetedClip['tracks'] = {
      rightUpperArm: {
        times: [0, 0.5, 1.0],
        values: [...axisAngle('z', 0), ...axisAngle('z', -0.9), ...axisAngle('z', 0)],
      },
    };
    for (const finger of FINGER_BONES) {
      tracks[finger] = {
        times: [0, 0.5, 1.0],
        values: [...axisAngle('z', 0), ...axisAngle('z', 0.65), ...axisAngle('z', 0)],
      };
    }
    anim.registerClip('wave', { name: 'wave_fingers', duration: 1.0, tracks });

    anim.playGesture('wave');
    for (let i = 0; i < 30; i += 1) {
      anim.update(vrm, 1 / 60);
    }

    for (const finger of FINGER_BONES) {
      const rotZ = nodes.get(finger)!.rotation.z;
      expect(Math.abs(rotZ)).toBeGreaterThan(0.4);
    }

    // Chạy qua hết thời lượng clip (1.0 s): mọi ngón phải trở về tư thế nghỉ (0,0,0), không kẹt góc cũ
    for (let i = 0; i < 40; i += 1) {
      anim.update(vrm, 1 / 60);
    }
    for (const finger of FINGER_BONES) {
      const node = nodes.get(finger)!;
      expect(node.rotation.x).toBe(0);
      expect(node.rotation.y).toBe(0);
      expect(node.rotation.z).toBe(0);
    }
  });

  it('clip đầu (nod / head_shake / listen) thắng trên cổ/đầu; khi idle thì strip neck/head để look-at thắng', async () => {
    const loadRealVrma = async (file: string, vrm: VRM) => {
      const bytes = fs.readFileSync(
        path.resolve(__dirname, '../../public/animations/vrma', file)
      );
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return parseVrmaBuffer(buf, vrm, `/animations/vrma/${file}`);
    };

    const { vrm, nodes } = makeFullVrm();
    const anim = useAvatarAnimation();

    const nodClip = await loadRealVrma('nod.vrma', vrm);
    const shakeClip = await loadRealVrma('head_shake.vrma', vrm);
    const listenClip = await loadRealVrma('listen.vrma', vrm);

    // Đăng ký thêm idle clip có track head giả lập để chứng minh idle luôn nhường cho look-at
    anim.registerClip('idle', {
      name: 'idle_with_head',
      duration: 1.0,
      tracks: {
        spine: { times: [0, 1], values: [...axisAngle('x', 0.05), ...axisAngle('x', 0.05)] },
        head: { times: [0, 1], values: [...axisAngle('x', 0.5), ...axisAngle('x', 0.5)] },
        neck: { times: [0, 1], values: [...axisAngle('x', 0.3), ...axisAngle('x', 0.3)] },
      },
    });
    anim.registerClip('nod', nodClip);
    anim.registerClip('head_shake', shakeClip);
    anim.registerClip('listen', listenClip);

    // 1. Khi idle: clip không được chiếm neck/head -> isHeadDrivenByClip() === false
    anim.update(vrm, 0.2);
    expect(anim.isHeadDrivenByClip?.()).toBe(false);
    expect(anim.debugPose().head).toBeUndefined();
    expect(anim.debugPose().neck).toBeUndefined();

    // 2. Khi phát nod: clip lái head/neck từ nod.vrma -> isHeadDrivenByClip() === true
    anim.playGesture('nod');
    let maxNodHeadMag = 0;
    for (let i = 0; i < 45; i += 1) {
      anim.update(vrm, 1 / 60);
      if (anim.isHeadDrivenByClip?.()) {
        const h = nodes.get('head')!.rotation;
        maxNodHeadMag = Math.max(maxNodHeadMag, Math.hypot(h.x, h.y, h.z));
      }
    }
    expect(maxNodHeadMag).toBeGreaterThan(0.08);

    // 3. Khi phát head_shake (playGesture('shake')): clip lái head theo trục Y
    anim.playGesture('shake');
    let maxShakeYaw = 0;
    for (let i = 0; i < 60; i += 1) {
      anim.update(vrm, 1 / 60);
      if (anim.isHeadDrivenByClip?.()) {
        maxShakeYaw = Math.max(maxShakeYaw, Math.abs(nodes.get('head')!.rotation.y));
      }
    }
    expect(maxShakeYaw).toBeGreaterThan(0.08);

    // 4. Khi bật listen: clip listen.vrma thắng trên head/neck, tắt đi thì nhường lại
    anim.setListening?.(true);
    for (let i = 0; i < 30; i += 1) {
      anim.update(vrm, 1 / 60);
    }
    expect(anim.isHeadDrivenByClip?.()).toBe(true);
    expect(anim.getListeningWeight?.()).toBeGreaterThan(0.9);

    anim.setListening?.(false);
    for (let i = 0; i < 40; i += 1) {
      anim.update(vrm, 1 / 60);
    }
    expect(anim.isHeadDrivenByClip?.()).toBe(false);
  });

  it('đọc dịch hông (hips translation) từ walk.vrma để nhân vật bước đi không lơ lửng', async () => {
    const restY = 0.92;
    const { vrm, nodes } = makeFullVrm(restY);
    const bytes = fs.readFileSync(
      path.resolve(__dirname, '../../public/animations/vrma/walk.vrma')
    );
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const walkClip = await parseVrmaBuffer(buf, vrm, '/animations/vrma/walk.vrma');

    expect(walkClip.hipsPosition).toBeDefined();

    const anim = useAvatarAnimation();
    anim.registerClip('walk', walkClip);
    anim.setState('walk');
    anim.setMotionWeight(1);

    let minDeltaY = 0;
    for (let i = 0; i < 60; i += 1) {
      anim.update(vrm, 1 / 60);
      const dy = nodes.get('hips')!.position.y - restY;
      minDeltaY = Math.min(minDeltaY, dy);
    }

    // walk.vrma hạ trọng tâm hông ~3–5 cm mỗi bước; nếu bỏ qua hipsPosition thì dy = 0 (lơ lửng)
    expect(minDeltaY).toBeLessThan(-0.02);

    // Phát nod.vrma trong lúc đang đi: clip đầu thắng ở head/neck nhưng KHÔNG được đóng băng chân hay hipsPosition
    const nodBytes = fs.readFileSync(
      path.resolve(__dirname, '../../public/animations/vrma/nod.vrma')
    );
    const nodClip = await parseVrmaBuffer(
      new Uint8Array(nodBytes).buffer,
      vrm,
      '/animations/vrma/nod.vrma'
    );
    anim.registerClip('nod', nodClip);
    anim.playGesture('nod');
    let maxLegSwing = 0;
    let minHipsWhileNodding = 0;
    for (let i = 0; i < 30; i += 1) {
      anim.update(vrm, 1 / 60);
      maxLegSwing = Math.max(maxLegSwing, Math.abs(nodes.get('leftUpperLeg')!.rotation.x));
      minHipsWhileNodding = Math.min(minHipsWhileNodding, nodes.get('hips')!.position.y - restY);
    }
    expect(anim.isHeadDrivenByClip?.()).toBe(true);
    expect(maxLegSwing).toBeGreaterThan(0.1);
    expect(minHipsWhileNodding).toBeLessThan(-0.02);
  });

  it('phối hợp look-at trong use3DModel: khi idle look-at thắng, khi clip đầu (nod) phát thì clip thắng & look-at nhường về 0', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const nodBytes = fs.readFileSync(
      path.resolve(__dirname, '../../public/animations/vrma/nod.vrma')
    );
    const nodBuf = new Uint8Array(nodBytes).buffer;

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function (
      this: GLTFLoader,
      _url,
      onLoad,
      _onProg,
      onError
    ) {
      this.parse(nodBuf, '', onLoad, onError);
    });

    const model = use3DModel();
    const { vrm, nodes, applyYawPitch } = makeFullVrm(0.92, true);
    model.vrm.value = vrm;
    model.setSaccadesEnabled(false);

    const clipResult = await model.loadAnimationClips({ nod: '/animations/vrma/nod.vrma' });
    expect(clipResult.failures).toEqual({});
    expect(clipResult.loaded).toEqual(['nod']);

    const stepFrames = (count: number, dtMs = 50) => {
      for (let i = 0; i < count; i += 1) {
        fakeNow += dtMs;
        const cb = rafCallbacks.pop();
        cb?.(fakeNow);
      }
    };

    model.updateLookAt(24, -10);
    model.startRenderLoop();

    // 1. Khi idle: look-at theo người dùng thắng (mắt gánh 60% của 24°, đầu gánh phần còn lại), isHeadDrivenByClip() === false
    stepFrames(15, 50);
    const lastIdleYaw = applyYawPitch.mock.calls.at(-1)?.[0] ?? 0;
    expect(model.isHeadDrivenByClip?.()).toBe(false);
    expect(lastIdleYaw).toBeCloseTo(14.4, 0);

    // 2. Khi phát clip đầu nod.vrma: clip thắng trên đầu/cổ, look-at nhường về gần 0
    model.playGesture('nod');
    let sawClipDriven = false;
    let maxHeadPitch = 0;
    let minYawDuringNod = Infinity;
    for (let i = 0; i < 16; i += 1) {
      stepFrames(1, 50);
      if (model.isHeadDrivenByClip?.()) {
        sawClipDriven = true;
        maxHeadPitch = Math.max(maxHeadPitch, Math.abs(nodes.get('head')!.rotation.x));
        const yawNow = Math.abs(applyYawPitch.mock.calls.at(-1)?.[0] ?? 99);
        minYawDuringNod = Math.min(minYawDuringNod, yawNow);
      }
    }
    expect(sawClipDriven).toBe(true);
    expect(maxHeadPitch).toBeGreaterThan(0.05);
    expect(minYawDuringNod).toBeLessThan(2.5);

    // 3. Khi clip nod kết thúc: isHeadDrivenByClip() về false, look-at lại thắng về phía người dùng
    stepFrames(60, 50);
    expect(model.isHeadDrivenByClip?.()).toBe(false);
    const resumedYaw = applyYawPitch.mock.calls.at(-1)?.[0] ?? 0;
    expect(resumedYaw).toBeCloseTo(14.4, 0);

    model.dispose();
  });

  it('use3DModel tự chuyển bộ đèn toon ↔ pbr theo vật liệu model khi nạp VRM', async () => {
    const model = use3DModel();
    const canvas = document.createElement('canvas');
    // Mock WebGLRenderer constructor không chạy trong jsdom; dùng addAvatarLights trực tiếp qua loadModel
    const toonBundle = makeFullVrm(0.92, true);
    const pbrBundle = makeFullVrm(0.92, false);

    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, 'load')
      .mockImplementationOnce((_path, onLoad) => {
        onLoad({ scene: toonBundle.vrm.scene, userData: { vrm: toonBundle.vrm } } as never);
      })
      .mockImplementationOnce((_path, onLoad) => {
        onLoad({ scene: pbrBundle.vrm.scene, userData: { vrm: pbrBundle.vrm } } as never);
      });

    await model.loadModel('/models/vrm/Liva.vrm');
    expect(model.getLightRig?.()).toBe('toon');

    await model.loadModel('/models/vrm/bellatrix-0.2.3-mieng-to15.vrm');
    expect(model.getLightRig?.()).toBe('pbr');

    expect(canvas).toBeDefined();
    expect(loadSpy).toHaveBeenCalledTimes(2);
    model.dispose();
  });

  it('useAvatarWorkerBridge chuyển tiếp setListening tới worker qua SET_LISTENING', () => {
    const posted: unknown[] = [];
    const fakeWorker = {
      postMessage: vi.fn((msg: unknown) => posted.push(msg)),
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
    } as unknown as Worker;

    const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    const origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
    const origWorker = (globalThis as Record<string, unknown>).Worker;
    try {
      (globalThis as Record<string, unknown>).OffscreenCanvas = class {};
      (globalThis as Record<string, unknown>).Worker = class {};
      HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(() => ({}) as OffscreenCanvas);

      const bridge = useAvatarWorkerBridge({ workerFactory: () => fakeWorker });
      const canvas = document.createElement('canvas');
      bridge.initRenderer(canvas, 400, 700);
      bridge.setListening(true);
      bridge.setListening(false);

      expect(posted).toContainEqual({ type: 'SET_LISTENING', active: true });
      expect(posted).toContainEqual({ type: 'SET_LISTENING', active: false });
      bridge.dispose();
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
      (globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen;
      (globalThis as Record<string, unknown>).Worker = origWorker;
    }
  });
});
