import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  BASE_UPPER_ARM_FORWARD_X,
  DEFAULT_ARM_REST_ANGLE,
  DEFAULT_ELBOW_BEND_RAD,
  MAX_ARM_REST_ANGLE,
  MAX_ELBOW_BEND_RAD,
  MAX_UPPER_ARM_FORWARD_X,
  MIN_ARM_REST_ANGLE,
  MIN_ELBOW_BEND_RAD,
  RELAXED_FINGER_BONES,
  RELAXED_FINGER_POSE,
  buildIdleArmRestOverlay,
  computeAvatarArmRestPose,
  createDefaultAvatarArmRestPose,
  relativeArmDownZ,
  skinnedPoint,
} from '../../src/utils/avatarArmRest';

interface SyntheticVrmSpec {
  /** Nửa bề rộng thân trên / eo (mét). */
  waistHalfWidth?: number;
  /** Nửa bề rộng hông / váy phía dưới (mét). */
  hipHalfWidth?: number;
  /** Bề dày trục Z của thân (mét). */
  torsoDepth?: number;
  /** Toạ độ Z của khớp vai (âm = vai hơi lùi sau hông như Bellatrix). */
  shoulderZ?: number;
  /** Gắn thêm lưới tóc rộng (`head`) và lưới cánh tay (`leftUpperArm`/`rightUpperArm`) đã skin để kiểm lọc xương. */
  includeArmAndHairSkinnedMeshes?: boolean;
  /** Không gắn lưới thân (kiểm dự phòng). */
  omitBodyMesh?: boolean;
  /** Bỏ thiếu một xương bắt buộc. */
  omitBone?: VRMHumanBoneName;
}

/**
 * Tạo VRM giả lập thuần Three.js có hệ xương chuẩn hoá → xương thô đồng bộ 1:1
 * (giống VRM 1.0 trong `@pixiv/three-vrm`) và lưới thân/váy tuỳ biến để kiểm thử không cần tệp `.vrm`.
 */
function createSyntheticVrm(spec: SyntheticVrmSpec = {}): VRM {
  const {
    waistHalfWidth = 0.12,
    hipHalfWidth = 0.14,
    torsoDepth = 0.16,
    shoulderZ = 0,
    includeArmAndHairSkinnedMeshes = false,
    omitBodyMesh = false,
    omitBone,
  } = spec;

  const scene = new THREE.Group();
  const skeletonRoot = new THREE.Group();
  scene.add(skeletonRoot);

  const hips = new THREE.Bone();
  hips.name = 'hips';
  hips.position.set(0, 0.88, 0);
  skeletonRoot.add(hips);

  const chest = new THREE.Bone();
  chest.name = 'chest';
  chest.position.set(0, 0.22, 0);
  hips.add(chest);

  const head = new THREE.Bone();
  head.name = 'head';
  head.position.set(0, 0.3, 0);
  chest.add(head);

  const buildArm = (sign: 1 | -1) => {
    const prefix = sign > 0 ? 'left' : 'right';
    const upper = new THREE.Bone();
    upper.name = `${prefix}UpperArm`;
    upper.position.set(sign * 0.105, 0.19, shoulderZ);
    chest.add(upper);

    const lower = new THREE.Bone();
    lower.name = `${prefix}LowerArm`;
    lower.position.set(sign * 0.22, 0, 0);
    upper.add(lower);

    const hand = new THREE.Bone();
    hand.name = `${prefix}Hand`;
    hand.position.set(sign * 0.21, 0, 0);
    lower.add(hand);

    const tip = new THREE.Bone();
    tip.name = `${prefix}MiddleDistal`;
    tip.position.set(sign * 0.09, 0, 0);
    hand.add(tip);

    return { upper, lower, hand, tip };
  };

  const left = buildArm(1);
  const right = buildArm(-1);

  const rawBones = new Map<VRMHumanBoneName, THREE.Bone>([
    ['hips', hips],
    ['chest', chest],
    ['head', head],
    ['leftUpperArm', left.upper],
    ['leftLowerArm', left.lower],
    ['leftHand', left.hand],
    ['leftMiddleDistal', left.tip],
    ['rightUpperArm', right.upper],
    ['rightLowerArm', right.lower],
    ['rightHand', right.hand],
    ['rightMiddleDistal', right.tip],
  ]);

  if (omitBone) {
    rawBones.delete(omitBone);
  }

  // Hệ xương chuẩn hoá tách riêng (mô phỏng VRMHumanoid.normalizedHumanBones → copy sang raw khi update())
  const normalizedBones = new Map<VRMHumanBoneName, THREE.Object3D>();
  for (const [name] of rawBones) {
    normalizedBones.set(name, new THREE.Object3D());
  }

  if (!omitBodyMesh) {
    // Phần thân trên / eo (y ∈ [0.98, 1.30])
    const upperTorso = new THREE.Mesh(
      new THREE.BoxGeometry(waistHalfWidth * 2, 0.32, torsoDepth, 4, 8, 4),
    );
    upperTorso.position.set(0, 1.14, 0);
    scene.add(upperTorso);

    // Phần hông / áo khoác / váy (y ∈ [0.68, 0.98]) — hình trụ cụt nở từ eo xuống gấu váy
    const lowerSkirt = new THREE.Mesh(
      new THREE.CylinderGeometry(waistHalfWidth, hipHalfWidth, 0.32, 24, 12),
    );
    lowerSkirt.position.set(0, 0.84, 0);
    scene.add(lowerSkirt);
  }

  if (includeArmAndHairSkinnedMeshes) {
    // Gắn SkinnedMesh chứa cả đỉnh cánh tay (bọc quanh arm bone) lẫn đỉnh tóc rất rộng (gắn xương head)
    const bones = [hips, chest, head, left.upper, left.lower, right.upper, right.lower];
    const skeleton = new THREE.Skeleton(bones);
    const geom = new THREE.BoxGeometry(0.7, 0.4, 0.3, 4, 4, 4);
    const count = geom.attributes.position.count;
    const skinIndices = new Uint16Array(count * 4);
    const skinWeights = new Float32Array(count * 4);
    const pos = geom.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < count; i++) {
      const y = pos.getY(i);
      // Nửa trên gắn vào head (tóc xoè rộng ±0.35 m), nửa dưới gắn vào cánh tay trái/phải
      const boneIdx = y >= 0 ? 2 : pos.getX(i) >= 0 ? 3 : 5;
      skinIndices[i * 4] = boneIdx;
      skinWeights[i * 4] = 1;
    }
    geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
    geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
    const skinned = new THREE.SkinnedMesh(geom);
    skinned.position.set(0, 1.05, 0);
    skinned.bind(skeleton);
    scene.add(skinned);
  }

  const humanoid = {
    getNormalizedBoneNode(name: VRMHumanBoneName) {
      return normalizedBones.get(name) ?? null;
    },
    getRawBoneNode(name: VRMHumanBoneName) {
      return rawBones.get(name) ?? null;
    },
    update() {
      for (const [name, norm] of normalizedBones) {
        const raw = rawBones.get(name);
        if (raw) {
          raw.rotation.copy(norm.rotation);
        }
      }
      scene.updateMatrixWorld(true);
    },
  };

  scene.updateMatrixWorld(true);
  return { scene, humanoid } as unknown as VRM;
}

describe('avatarArmRest (K203)', () => {
  it('tính góc sát người hơn cho dáng mảnh và dừng sớm hơn cho áo phồng/váy xoè mà không xuyên', () => {
    const slim = createSyntheticVrm({ waistHalfWidth: 0.075, hipHalfWidth: 0.08 });
    const medium = createSyntheticVrm({ waistHalfWidth: 0.115, hipHalfWidth: 0.145 });
    // Váy xoè tương đương Liva/Deneb thật (bán kính gấu váy ~0,26 m)
    const flaredSkirt = createSyntheticVrm({ waistHalfWidth: 0.12, hipHalfWidth: 0.26 });

    const slimPose = computeAvatarArmRestPose(slim);
    const mediumPose = computeAvatarArmRestPose(medium);
    const skirtPose = computeAvatarArmRestPose(flaredSkirt);

    expect(slimPose.fallbackUsed).toBe(false);
    expect(mediumPose.fallbackUsed).toBe(false);
    expect(skirtPose.fallbackUsed).toBe(false);

    // Dáng mảnh đạt biên trên 1.48 rad; dáng vừa nằm giữa; váy xoè phải mở góc hơn để không xuyên
    expect(slimPose.armDownAngle).toBeCloseTo(MAX_ARM_REST_ANGLE, 3);
    expect(slimPose.clampedHigh).toBe(true);
    expect(mediumPose.armDownAngle).toBeGreaterThan(skirtPose.armDownAngle + 0.08);
    expect(mediumPose.armDownAngle).toBeLessThan(slimPose.armDownAngle);
    expect(skirtPose.armDownAngle).toBeGreaterThanOrEqual(MIN_ARM_REST_ANGLE);
    expect(skirtPose.armDownAngle).toBeLessThanOrEqual(MAX_ARM_REST_ANGLE);

    // Khoảng hở thực tế đạt mục tiêu >= 1,0 cm (không xuyên lưới) ở mọi dáng
    expect(slimPose.minClearanceMeters).toBeGreaterThanOrEqual(0.01);
    expect(mediumPose.minClearanceMeters).toBeGreaterThanOrEqual(0.01);
    expect(mediumPose.minClearanceMeters).toBeLessThanOrEqual(0.016);
    expect(skirtPose.minClearanceMeters).toBeGreaterThanOrEqual(0.01);
    expect(skirtPose.minClearanceMeters).toBeLessThanOrEqual(0.016);

    // Kiểm chứng hình học độc lập: dựng tư thế vừa trả về lên flaredSkirt và xác nhận đầu ngón không xuyên váy
    flaredSkirt.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.set(...skirtPose.leftUpperArm);
    flaredSkirt.humanoid.getNormalizedBoneNode('leftLowerArm')!.rotation.set(...skirtPose.leftLowerArm);
    flaredSkirt.humanoid.update();
    const handPos = new THREE.Vector3();
    flaredSkirt.humanoid.getRawBoneNode('leftHand')!.getWorldPosition(handPos);
    const tSkirt = Math.min(1, Math.max(0, (1.0 - handPos.y) / 0.32));
    const skirtRadiusAtHandY = 0.12 + (0.26 - 0.12) * tSkirt;
    const skirtXAtHandZ = Math.sqrt(Math.max(0, skirtRadiusAtHandY * skirtRadiusAtHandY - handPos.z * handPos.z));
    expect(handPos.x - 0.015 - skirtXAtHandZ).toBeGreaterThanOrEqual(0.008);
  });

  it('kẹp cứng ở biên dưới 1.20 rad khi trang phục quá rộng và đặt cờ clampedLow', () => {
    const wideDress = createSyntheticVrm({ waistHalfWidth: 0.22, hipHalfWidth: 0.36 });
    const pose = computeAvatarArmRestPose(wideDress);

    expect(pose.fallbackUsed).toBe(false);
    expect(pose.armDownAngle).toBe(MIN_ARM_REST_ANGLE);
    expect(pose.leftUpperArmZ).toBe(-MIN_ARM_REST_ANGLE);
    expect(pose.rightUpperArmZ).toBe(MIN_ARM_REST_ANGLE);
    expect(pose.clampedLow).toBe(true);
    expect(pose.clampedHigh).toBe(false);
  });

  it('loại trừ đỉnh cánh tay và đỉnh tóc/đầu khỏi va chạm thân để không tự chặn chính mình', () => {
    const slimWithHairAndArmSkin = createSyntheticVrm({
      waistHalfWidth: 0.075,
      hipHalfWidth: 0.08,
      includeArmAndHairSkinnedMeshes: true,
    });

    const pose = computeAvatarArmRestPose(slimWithHairAndArmSkin);
    expect(pose.fallbackUsed).toBe(false);
    expect(pose.armDownAngle).toBeCloseTo(MAX_ARM_REST_ANGLE, 3);
    expect(pose.clampedHigh).toBe(true);
  });

  it('áp dụng hơi đưa tay ra trước, gập khuỷu 0.10–0.15 rad và 30 xương ngón thả lỏng hơi cong', () => {
    const centered = createSyntheticVrm({ shoulderZ: 0 });
    const posterior = createSyntheticVrm({ shoulderZ: -0.055 });

    const pCentered = computeAvatarArmRestPose(centered);
    const pPosterior = computeAvatarArmRestPose(posterior);

    // Hơi đưa tay ra trước (x âm), vai lùi sau được bù thêm trong biên [-0.12, -0.06]
    expect(pCentered.upperArmForwardX).toBeCloseTo(BASE_UPPER_ARM_FORWARD_X, 5);
    expect(pPosterior.upperArmForwardX).toBeLessThan(pCentered.upperArmForwardX);
    expect(pPosterior.upperArmForwardX).toBeGreaterThanOrEqual(MAX_UPPER_ARM_FORWARD_X);

    // Khuỷu gập nhẹ về phía trước (leftLowerArm.y < 0, rightLowerArm.y > 0) trong [0.10, 0.15]
    expect(pCentered.elbowBendY).toBe(DEFAULT_ELBOW_BEND_RAD);
    expect(pCentered.elbowBendY).toBeGreaterThanOrEqual(MIN_ELBOW_BEND_RAD);
    expect(pCentered.elbowBendY).toBeLessThanOrEqual(MAX_ELBOW_BEND_RAD);
    expect(pCentered.leftLowerArm).toEqual([0, -DEFAULT_ELBOW_BEND_RAD, 0]);
    expect(pCentered.rightLowerArm).toEqual([0, DEFAULT_ELBOW_BEND_RAD, 0]);

    // Kẹp option elbowBendRad ngoài biên về [0.10, 0.15]
    expect(computeAvatarArmRestPose(centered, { elbowBendRad: 0.01 }).elbowBendY).toBe(
      MIN_ELBOW_BEND_RAD,
    );
    expect(computeAvatarArmRestPose(centered, { elbowBendRad: 0.5 }).elbowBendY).toBe(
      MAX_ELBOW_BEND_RAD,
    );

    // Đủ 30 xương ngón tay với chiều cong hướng vào lòng bàn tay và độ cong tăng dần Trỏ → Út
    expect(Object.keys(pCentered.fingers)).toHaveLength(RELAXED_FINGER_BONES.length);
    for (const bone of RELAXED_FINGER_BONES) {
      expect(pCentered.fingers[bone]).toEqual(RELAXED_FINGER_POSE[bone]);
    }
    expect(pCentered.fingers.leftIndexProximal![2]).toBeLessThan(0);
    expect(pCentered.fingers.rightIndexProximal![2]).toBeGreaterThan(0);
    expect(Math.abs(pCentered.fingers.leftIndexProximal![2])).toBeLessThan(
      Math.abs(pCentered.fingers.leftMiddleProximal![2]),
    );
    expect(Math.abs(pCentered.fingers.leftMiddleProximal![2])).toBeLessThan(
      Math.abs(pCentered.fingers.leftRingProximal![2]),
    );
    expect(Math.abs(pCentered.fingers.leftRingProximal![2])).toBeLessThan(
      Math.abs(pCentered.fingers.leftLittleProximal![2]),
    );

    // Tuỳ chọn tắt ngón tay
    const noFingers = computeAvatarArmRestPose(centered, { includeFingers: false });
    expect(Object.keys(noFingers.fingers)).toHaveLength(0);
  });

  it('bất biến trước scale/dịch chuyển/xoay của avatarRoot cha và không làm thay đổi tư thế xương hiện có', () => {
    const baseVrm = createSyntheticVrm({ waistHalfWidth: 0.115, hipHalfWidth: 0.155 });
    const basePose = computeAvatarArmRestPose(baseVrm);

    const wrappedVrm = createSyntheticVrm({ waistHalfWidth: 0.115, hipHalfWidth: 0.155 });
    const avatarRoot = new THREE.Group();
    avatarRoot.position.set(2.5, -0.7, 1.3);
    avatarRoot.rotation.set(0, 1.15, 0);
    avatarRoot.scale.setScalar(0.45);
    avatarRoot.add(wrappedVrm.scene);
    avatarRoot.updateMatrixWorld(true);

    // Đặt sẵn một tư thế tuỳ ý trước khi gọi computeAvatarArmRestPose để kiểm bảo toàn trạng thái
    wrappedVrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.set(0.25, -0.1, -0.9);
    wrappedVrm.humanoid.getNormalizedBoneNode('rightLowerArm')!.rotation.set(0.1, 0.3, 0.2);

    const wrappedPose = computeAvatarArmRestPose(wrappedVrm);
    expect(wrappedPose.armDownAngle).toBeCloseTo(basePose.armDownAngle, 4);
    expect(wrappedPose.upperArmForwardX).toBeCloseTo(basePose.upperArmForwardX, 4);

    // Xương phải được khôi phục nguyên trạng
    const restoredL = wrappedVrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation;
    const restoredR = wrappedVrm.humanoid.getNormalizedBoneNode('rightLowerArm')!.rotation;
    expect(restoredL.x).toBeCloseTo(0.25, 6);
    expect(restoredL.y).toBeCloseTo(-0.1, 6);
    expect(restoredL.z).toBeCloseTo(-0.9, 6);
    expect(restoredR.x).toBeCloseTo(0.1, 6);
    expect(restoredR.y).toBeCloseTo(0.3, 6);
    expect(restoredR.z).toBeCloseTo(0.2, 6);
  });

  it('lùi về mặc định 1.22 rad an toàn khi VRM rỗng, thiếu xương hoặc không có lưới thân', () => {
    for (const bad of [
      null,
      undefined,
      {} as unknown as VRM,
      createSyntheticVrm({ omitBone: 'leftHand' }),
      createSyntheticVrm({ omitBodyMesh: true }),
    ]) {
      const pose = computeAvatarArmRestPose(bad);
      expect(pose.fallbackUsed).toBe(true);
      expect(pose.armDownAngle).toBe(DEFAULT_ARM_REST_ANGLE);
      expect(pose.leftUpperArmZ).toBe(-DEFAULT_ARM_REST_ANGLE);
      expect(pose.rightUpperArmZ).toBe(DEFAULT_ARM_REST_ANGLE);
    }
  });

  it('cung cấp helper buildIdleArmRestOverlay và relativeArmDownZ chính xác cho bước nối useAvatarAnimation', () => {
    const rest = createDefaultAvatarArmRestPose();
    const customRest = { ...rest, armDownAngle: 1.36, leftUpperArmZ: -1.36, rightUpperArmZ: 1.36 };

    const overlay = buildIdleArmRestOverlay(customRest, 0.02);
    expect(overlay.leftUpperArm).toEqual([rest.upperArmForwardX + 0.02, 0, -1.36]);
    expect(overlay.rightUpperArm).toEqual([rest.upperArmForwardX - 0.02, 0, 1.36]);
    expect(overlay.leftLowerArm).toEqual(rest.leftLowerArm);
    expect(overlay.rightLowerArm).toEqual(rest.rightLowerArm);
    expect(overlay.leftIndexProximal).toEqual(RELAXED_FINGER_POSE.leftIndexProximal);

    // Tư thế đi/nói nâng tay tương đối theo góc riêng của nhân vật (không đóng cứng 1.22)
    expect(relativeArmDownZ(customRest, 'left', 0.22)).toBeCloseTo(-1.14, 6);
    expect(relativeArmDownZ(customRest, 'right', 0.22)).toBeCloseTo(1.14, 6);
    expect(relativeArmDownZ(customRest, 'left', Number.NaN)).toBeCloseTo(-1.36, 6);
    expect(relativeArmDownZ({ armDownAngle: Number.NaN }, 'right')).toBeCloseTo(
      DEFAULT_ARM_REST_ANGLE,
      6,
    );
    expect(buildIdleArmRestOverlay(customRest, Number.NaN).leftUpperArm).toEqual([
      rest.upperArmForwardX,
      0,
      -1.36,
    ]);
  });

  it('đo bề dày ống tay từ SkinnedMesh cẳng tay/bàn tay, lưới non-indexed và kích hoạt thả cổ tay khi đùi thon', () => {
    // Dáng kiểu Bellatrix: hông rộng (0.195 m ở y=0.94) nhưng phía dưới đùi thon (0.11 m ở y=0.76)
    const hourglass = createSyntheticVrm({
      waistHalfWidth: 0.11,
      hipHalfWidth: 0.195,
      omitBodyMesh: true,
    });

    // Lưới non-indexed (index = null) cho phần hông phồng ở y ∈ [0.89, 1.00]
    const hipGeom = new THREE.BoxGeometry(0.39, 0.11, 0.16).toNonIndexed();
    const hipMesh = new THREE.Mesh(hipGeom);
    hipMesh.position.set(0, 0.945, 0);
    hourglass.scene.add(hipMesh);

    // Phần đùi thon ở dưới (y ∈ [0.68, 0.88]) để bàn tay còn dư > 2,5 cm → handInwardZ < 0
    const thighMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.1, 0.2, 16, 4));
    thighMesh.position.set(0, 0.78, 0);
    hourglass.scene.add(thighMesh);

    // Gắn SkinnedMesh thật cho cẳng tay + bàn tay trái/phải để chạy qua measureInnerArmRadii
    const lLA = hourglass.humanoid.getRawBoneNode('leftLowerArm')!;
    const lH = hourglass.humanoid.getRawBoneNode('leftHand')!;
    const rLA = hourglass.humanoid.getRawBoneNode('rightLowerArm')!;
    const rH = hourglass.humanoid.getRawBoneNode('rightHand')!;
    const skeleton = new THREE.Skeleton([lLA as THREE.Bone, lH as THREE.Bone, rLA as THREE.Bone, rH as THREE.Bone]);

    const sleeveGeom = new THREE.BoxGeometry(0.3, 0.056, 0.056, 4, 2, 2);
    const pos = sleeveGeom.attributes.position as THREE.BufferAttribute;
    const si = new Uint16Array(pos.count * 4);
    const sw = new Float32Array(pos.count * 4);
    for (let i = 0; i < pos.count; i++) {
      // Dịch về quanh cẳng tay trái x ∈ [0.34, 0.64], y ≈ 1.29
      pos.setXYZ(i, pos.getX(i) + 0.49, pos.getY(i) + 1.29, pos.getZ(i));
      const isHand = pos.getX(i) >= 0.535;
      si[i * 4] = isHand ? 1 : 0;
      sw[i * 4] = 1;
    }
    sleeveGeom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    sleeveGeom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const sleeveSkinned = new THREE.SkinnedMesh(sleeveGeom);
    sleeveSkinned.bind(skeleton);
    hourglass.scene.add(sleeveSkinned);

    // Kiểm tra thêm scene có scale & position cục bộ khác mặc định + option không hữu hạn
    hourglass.scene.scale.setScalar(0.8);
    hourglass.scene.position.set(0.4, 0.1, -0.2);
    hourglass.scene.updateMatrixWorld(true);

    const pose = computeAvatarArmRestPose(hourglass, {
      minAngle: Number.NaN,
      maxAngle: MAX_ARM_REST_ANGLE,
      targetClearanceMeters: 0.012,
    });

    expect(pose.fallbackUsed).toBe(false);
    expect(pose.armDownAngle).toBeGreaterThanOrEqual(MIN_ARM_REST_ANGLE);
    expect(pose.armDownAngle).toBeLessThan(MAX_ARM_REST_ANGLE);
    expect(pose.handClearanceMeters).toBeGreaterThanOrEqual(0.025);
    expect(pose.handInwardZ).toBeLessThan(0);
    expect(pose.handInwardZ).toBeGreaterThanOrEqual(-0.08);
    expect(pose.leftHand).toEqual([0, 0, pose.handInwardZ]);
    expect(pose.rightHand).toEqual([0, 0, -pose.handInwardZ]);
  });
});

describe('skinnedPoint', () => {
  it('ra đúng vị trí đỉnh như three, kể cả khi trọng số không tròn 1 và lưới bị xoay', () => {
    const bones = [new THREE.Bone(), new THREE.Bone(), new THREE.Bone()];
    bones[0].add(bones[1]);
    bones[1].add(bones[2]);
    bones[1].position.y = 0.4;
    bones[2].position.y = 0.3;
    const geometry = new THREE.BufferGeometry();
    const random = (seed: number) => Math.abs(Math.sin(seed * 12.9898) * 43758.5453) % 1;
    const count = 40;
    const fill = (size: number, value: (i: number) => number) => Array.from({ length: count * size }, (_, i) => value(i));
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(fill(3, (i) => random(i) - 0.5), 3));
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(fill(4, (i) => Math.floor(random(i + 500) * 3)), 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(fill(4, (i) => (i % 4 === 3 ? 0 : random(i + 900) * 0.4)), 4));
    const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
    const root = new THREE.Object3D();
    root.rotation.y = Math.PI;
    root.add(bones[0], mesh);
    root.updateMatrixWorld(true);
    mesh.bind(new THREE.Skeleton(bones));
    bones[1].rotation.set(0.5, 0.2, -0.3);
    bones[2].rotation.z = 1.1;
    root.position.set(0.3, 1, -2);
    root.updateMatrixWorld(true);

    const fast = skinnedPoint(mesh as unknown as Parameters<typeof skinnedPoint>[0]);
    const expected = new THREE.Vector3();
    const actual = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < count; i++) {
      mesh.getVertexPosition(i, expected);
      fast?.(i, actual);
      expect(Math.hypot(actual.x - expected.x, actual.y - expected.y, actual.z - expected.z)).toBeLessThan(1e-9);
    }
  });

  it('lưới đang có nét mặt thì dùng cách của three', () => {
    const getVertexPosition = vi.fn((_: number, target: THREE.Vector3) => target.set(1, 2, 3));
    const mesh = { geometry: { attributes: {} }, morphTargetInfluences: [0, 0.5], getVertexPosition };
    const actual = { x: 0, y: 0, z: 0 };
    skinnedPoint(mesh as unknown as Parameters<typeof skinnedPoint>[0])?.(0, actual);
    expect(actual).toEqual({ x: 1, y: 2, z: 3 });
  });
});
