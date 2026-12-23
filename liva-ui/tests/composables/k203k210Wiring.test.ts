import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  useAvatarAnimation,
  CONTROLLED_BONES,
  FINGER_BONES,
} from '../../src/composables/useAvatarAnimation';
import {
  computeAvatarArmRestPose,
  createDefaultAvatarArmRestPose,
  DEFAULT_ARM_REST_ANGLE,
  RELAXED_FINGER_POSE,
  type AvatarArmRestPose,
} from '../../src/utils/avatarArmRest';
import {
  CROSSFADE_DURATION_S,
  smootherstep,
} from '../../src/utils/avatarMotionSoftener';
import { use3DModel } from '../../src/composables/use3DModel';

function makeVRM() {
  const nodes = new Map<string, { rotation: { x: number; y: number; z: number } }>();
  const getNormalizedBoneNode = vi.fn((name: string) => {
    if (!nodes.has(name)) nodes.set(name, { rotation: { x: 0, y: 0, z: 0 } });
    return nodes.get(name)!;
  });
  return { vrm: { humanoid: { getNormalizedBoneNode } } as unknown as VRM, nodes };
}

function advance(anim: ReturnType<typeof useAvatarAnimation>, vrm: VRM, seconds: number) {
  for (let t = 0; t < seconds; t += 1 / 60) anim.update(vrm, 1 / 60);
}

/** Dựng VRM có đủ xương chuẩn hoá/gốc + lưới thân hẹp để đo góc buông tay thật lớn hơn 1.22 rad. */
function makeMeasurableSlimVrm() {
  const scene = new THREE.Group();
  const normalized = new Map<string, THREE.Object3D>();
  const raw = new Map<string, THREE.Object3D>();

  const hips = new THREE.Object3D();
  hips.position.set(0, 0.9, 0);
  scene.add(hips);
  raw.set('hips', hips);

  const lUA = new THREE.Object3D();
  lUA.position.set(0.15, 0.48, 0);
  const lLA = new THREE.Object3D();
  lLA.position.set(0.24, 0, 0);
  const lH = new THREE.Object3D();
  lH.position.set(0.22, 0, 0);
  hips.add(lUA);
  lUA.add(lLA);
  lLA.add(lH);

  const rUA = new THREE.Object3D();
  rUA.position.set(-0.15, 0.48, 0);
  const rLA = new THREE.Object3D();
  rLA.position.set(-0.24, 0, 0);
  const rH = new THREE.Object3D();
  rH.position.set(-0.22, 0, 0);
  hips.add(rUA);
  rUA.add(rLA);
  rLA.add(rH);

  raw.set('leftUpperArm', lUA);
  raw.set('leftLowerArm', lLA);
  raw.set('leftHand', lH);
  raw.set('rightUpperArm', rUA);
  raw.set('rightLowerArm', rLA);
  raw.set('rightHand', rH);

  for (const name of CONTROLLED_BONES) {
    const n = new THREE.Object3D();
    normalized.set(name, n);
  }

  // Thân mảnh bề rộng 0.16 m (nửa rộng 0.08 m < vai 0.15 m) -> buông tay sát người > 1.38 rad
  const torsoMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.16, 0.72, 0.14),
    new THREE.MeshBasicMaterial()
  );
  torsoMesh.position.set(0, 1.05, 0);
  scene.add(torsoMesh);

  const humanoid = {
    getNormalizedBoneNode: (name: VRMHumanBoneName) => normalized.get(name) ?? null,
    getRawBoneNode: (name: VRMHumanBoneName) => raw.get(name) ?? null,
    update: () => {
      for (const boneName of ['leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand'] as const) {
        const src = normalized.get(boneName);
        const dst = raw.get(boneName);
        if (src && dst) dst.rotation.copy(src.rotation);
      }
    },
  };

  const vrm = {
    scene,
    humanoid,
    expressionManager: { setValue: vi.fn(), getValue: vi.fn(() => 0) },
    lookAt: { applier: { applyYawPitch: vi.fn() } },
    update: vi.fn(),
  } as unknown as VRM;

  return { vrm, normalized };
}

describe('P2-2 — Nối dây K203 (avatarArmRest) & K210 (avatarMotionSoftener)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('K203: setArmRestPose áp góc buông tay sát người hơn 1.22, thả lỏng 30 ngón khi idle và giữ độ lệch vung tay khi đi', () => {
    const anim = useAvatarAnimation();
    const { vrm, nodes } = makeVRM();

    const slimPose: AvatarArmRestPose = {
      ...createDefaultAvatarArmRestPose({ includeFingers: true }),
      armDownAngle: 1.44,
      leftUpperArmZ: -1.44,
      rightUpperArmZ: 1.44,
      upperArmForwardX: -0.09,
      elbowBendY: 0.14,
      handInwardZ: -0.04,
      leftUpperArm: [-0.09, 0, -1.44],
      rightUpperArm: [-0.09, 0, 1.44],
      leftLowerArm: [0, -0.14, 0],
      rightLowerArm: [0, 0.14, 0],
      leftHand: [0, 0, -0.04],
      rightHand: [0, 0, 0.04],
      fallbackUsed: false,
    };

    anim.setArmRestPose?.(slimPose);
    advance(anim, vrm, 0.2);

    // 1. Khi đứng yên: tay sát người hơn hẳn mốc cứng 1.22 cũ
    expect(nodes.get('leftUpperArm')!.rotation.z).toBeCloseTo(-1.44, 4);
    expect(nodes.get('rightUpperArm')!.rotation.z).toBeCloseTo(1.44, 4);
    expect(Math.abs(nodes.get('leftUpperArm')!.rotation.z)).toBeGreaterThan(DEFAULT_ARM_REST_ANGLE + 0.15);
    expect(nodes.get('leftLowerArm')!.rotation.y).toBeCloseTo(-0.14, 4);
    expect(nodes.get('rightLowerArm')!.rotation.y).toBeCloseTo(0.14, 4);
    expect(nodes.get('leftHand')!.rotation.z).toBeCloseTo(-0.04, 4);

    // 2. Đủ 30 xương ngón tay ở trạng thái cong nhẹ thả lỏng
    for (const finger of FINGER_BONES) {
      const expected = RELAXED_FINGER_POSE[finger];
      expect(nodes.get(finger)!.rotation.z).toBeCloseTo(expected[2], 4);
    }

    // 3. Khi đi bộ (intensity = 0.72): giữ đúng độ lệch tương đối `0.22 * 0.72` so với `armDownAngle`
    anim.setState('walk');
    anim.setMotionWeight(1);
    advance(anim, vrm, 0.7);
    const expectedWalkArmMag = 1.44 - 0.22 * 0.72;
    expect(nodes.get('leftUpperArm')!.rotation.z).toBeCloseTo(-expectedWalkArmMag, 4);
    expect(nodes.get('rightUpperArm')!.rotation.z).toBeCloseTo(expectedWalkArmMag, 4);

    // 4. Vẫy tay xong trở về đúng góc `1.44`, không rơi ngược về 1.22
    anim.setState('idle');
    advance(anim, vrm, 0.7);
    anim.playGesture('wave');
    advance(anim, vrm, 0.6);
    expect(nodes.get('rightUpperArm')!.rotation.z).toBeLessThan(-1.0);
    advance(anim, vrm, 1.2);
    expect(nodes.get('rightUpperArm')!.rotation.z).toBeCloseTo(1.44, 3);
  });

  it('K203: computeAvatarArmRestPose an toàn với VRM giả thiếu getRawBoneNode và đo được góc > 1.22 trên thân mảnh', () => {
    const partialVrm = {
      scene: new THREE.Group(),
      humanoid: { getNormalizedBoneNode: () => null },
    } as unknown as VRM;
    const fallback = computeAvatarArmRestPose(partialVrm);
    expect(fallback.fallbackUsed).toBe(true);
    expect(fallback.armDownAngle).toBeCloseTo(DEFAULT_ARM_REST_ANGLE, 4);

    const { vrm } = makeMeasurableSlimVrm();
    const measured = computeAvatarArmRestPose(vrm);
    expect(measured.fallbackUsed).toBe(false);
    expect(measured.armDownAngle).toBeGreaterThan(1.35);
    expect(measured.armDownAngle).toBeLessThanOrEqual(1.48);
  });

  it('K210: crossfade đổi trạng thái dùng đúng smootherstep C² trên 0.60 s (vận tốc đầu/cuối ≈ 0, chưa xong ở 0.28 s)', () => {
    const anim = useAvatarAnimation({ blendspace: false });
    const { vrm, nodes } = makeVRM();
    const angle = 1.0;
    const half = angle / 2;
    anim.registerClip('idle', {
      name: 'idle-const',
      duration: 1,
      tracks: {
        leftUpperLeg: { times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] },
      },
    });
    anim.registerClip('walk', {
      name: 'walk-const',
      duration: 1,
      tracks: {
        leftUpperLeg: {
          times: [0, 1],
          values: [Math.sin(half), 0, 0, Math.cos(half), Math.sin(half), 0, 0, Math.cos(half)],
        },
      },
    });

    advance(anim, vrm, 0.1);
    anim.setState('walk');

    // Lấy mẫu từng bước 0.05 s dọc theo 0.60 s
    const samples: number[] = [];
    for (let i = 1; i <= 12; i += 1) {
      anim.update(vrm, 0.05);
      samples.push(nodes.get('leftUpperLeg')!.rotation.x);
    }

    // Tại t = 0.05 s (u = 1/12): smootherstep(1/12) ≈ 0.0051, NHỎ HƠN RẤT NHIỀU so với tuyến tính 1/12 ≈ 0.0833
    expect(samples[0]).toBeCloseTo(smootherstep(0.05 / CROSSFADE_DURATION_S.stateChange), 4);
    expect(samples[0]).toBeLessThan(0.015);

    // Tại t = 0.30 s (giữa 0.60 s, đã vượt mốc 0.28 s cũ): vẫn ở đúng 0.50 (chưa xong ở 0.28 s!)
    expect(samples[5]).toBeCloseTo(0.5, 4);

    // Đạo hàm bước đầu & bước cuối gần bằng 0, nhỏ hơn nhiều lần so với bước giữa
    const startDelta = samples[0];
    const midDelta = samples[6] - samples[5];
    const endDelta = samples[11] - samples[10];
    expect(startDelta).toBeLessThan(midDelta * 0.1);
    expect(endDelta).toBeLessThan(midDelta * 0.1);

    // Tại t = 0.60 s: chạm đúng đích 1.0
    expect(samples[11]).toBeCloseTo(1.0, 4);
  });

  it('K210: cử chỉ clip VRMA pha trộn mềm vào (0.35 s) và ra (0.50 s) bằng evaluateGestureEnvelope thay vì nhảy bậc', () => {
    const anim = useAvatarAnimation();
    const { vrm, nodes } = makeVRM();
    const targetAngle = -1.2;
    const half = targetAngle / 2;
    anim.registerClip('wave', {
      name: 'wave-const',
      // Đủ dài cho đường tay 1,1 m: clip ngắn hơn thì tay chỉ đi một phần (avatarArmFade).
      duration: 5,
      tracks: {
        rightUpperArm: {
          times: [0, 5],
          values: [0, 0, Math.sin(half), Math.cos(half), 0, 0, Math.sin(half), Math.cos(half)],
        },
      },
    });

    advance(anim, vrm, 0.1);
    const restZ = nodes.get('rightUpperArm')!.rotation.z;
    anim.playGesture('wave');

    // Khung đầu (t = 0.035 s = 10% fadeIn 0.35 s): trọng số smootherstep(0.1) ≈ 0.00856 -> không nhảy bậc ngay về -1.2
    anim.update(vrm, 0.035);
    const earlyZ = nodes.get('rightUpperArm')!.rotation.z;
    expect(Math.abs(earlyZ - restZ)).toBeLessThan(0.1);

    // Giữa cử chỉ (t = 2.5 s): plateau weight = 1 -> đạt đúng -1.2
    advance(anim, vrm, 2.465);
    expect(nodes.get('rightUpperArm')!.rotation.z).toBeCloseTo(targetAngle, 2);

    // Gần cuối cử chỉ (t = 4.95 s): đã rút gần hết về restZ
    advance(anim, vrm, 2.45);
    const lateZ = nodes.get('rightUpperArm')!.rotation.z;
    expect(Math.abs(lateZ - restZ)).toBeLessThan(0.15);
  });

  it('K210: lớp "sống" trong use3DModel tạo thở ngực 1° trên chest/upperChest và tự tắt hoàn toàn khi contactPreset là chin/hips', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(THREE.Clock.prototype, 'getDelta').mockReturnValue(0.1);

    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const { vrm, normalized } = makeMeasurableSlimVrm();
    const model = use3DModel();
    model.vrm.value = vrm;
    model.setLocomotionState('idle', 0);
    model.startRenderLoop();

    const step = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        fakeNow += 100;
        const cb = rafQueue.pop();
        cb?.(fakeNow);
      }
    };

    // Sau 1.7 s (gần đỉnh hít vào 42% của chu kỳ 4 s): chest & upperChest mở ngực rõ rệt (~1° tổng)
    step(16);
    const chestInhale = normalized.get('chest')!.rotation.x;
    const upperChestInhale = normalized.get('upperChest')!.rotation.x;
    expect(chestInhale).toBeLessThan(-0.008);
    expect(upperChestInhale).toBeLessThan(-0.004);
    expect(Math.abs(chestInhale + upperChestInhale)).toBeLessThanOrEqual((1.05 * Math.PI) / 180);

    // Bật mặt nạ tiếp xúc 'chin' (hoặc setThinking(true)): toàn bộ chest/upperChest/spine/shoulder khoá = 0
    model.setAliveContactPreset?.('chin');
    // Mặt nạ rút dần trong CONTACT_FADE_S (khung 100 ms).
    step(5);
    expect(normalized.get('chest')!.rotation.x).toBe(0);
    expect(normalized.get('upperChest')!.rotation.x).toBe(0);
    expect(normalized.get('spine')!.rotation.x).toBe(0);
    expect(normalized.get('leftShoulder')!.rotation.z).toBe(0);

    // Đổi sang mặt nạ 'hips': khoá spine & vai nhưng vẫn giữ thở ngực trên chest/upperChest
    model.setAliveContactPreset?.('hips');
    step(2);
    expect(normalized.get('spine')!.rotation.x).toBe(0);
    expect(normalized.get('leftShoulder')!.rotation.z).toBe(0);
    expect(normalized.get('chest')!.rotation.x).toBeLessThan(-0.004);

    model.stopRenderLoop();
    model.dispose();
  });

  it('K203: loadModel trên use3DModel tự động đo computeAvatarArmRestPose và áp góc buông tay > 1.35 rad + 30 ngón thả lỏng', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(THREE.Clock.prototype, 'getDelta').mockReturnValue(0.05);

    const { vrm, normalized } = makeMeasurableSlimVrm();
    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: vrm.scene, userData: { vrm } } as never);
    });

    const model = use3DModel();
    await model.loadModel('/models/vrm/slim-test.vrm');
    model.setLocomotionState('idle', 0);
    model.startRenderLoop();

    expect(normalized.get('leftUpperArm')!.rotation.z).toBeLessThan(-1.35);
    expect(normalized.get('rightUpperArm')!.rotation.z).toBeGreaterThan(1.35);
    expect(normalized.get('leftIndexProximal')!.rotation.z).toBeCloseTo(
      RELAXED_FINGER_POSE.leftIndexProximal[2],
      4
    );

    model.stopRenderLoop();
    model.dispose();
  });
});
