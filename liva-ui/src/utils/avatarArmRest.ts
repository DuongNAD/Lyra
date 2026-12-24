/**
 * avatarArmRest.ts — Tính tư thế buông tay tự nhiên riêng cho từng nhân vật VRM (K203)
 * ====================================================================================
 * Thay cho hằng số cố định `1.22 rad` (~70°) dùng chung cho mọi nhân vật trong `poseIdle`,
 * mô-đun này đo biên dạng 3D thực tế của thân/áo/hông/váy lúc nạp model (1 lần duy nhất)
 * và tìm góc buông tay lớn nhất trong `[1.20, 1.48] rad` sao cho cẳng tay và bàn tay cách
 * bề mặt thân/trang phục khoảng `1,0–1,5 cm` mà không xuyên lưới.
 *
 * Quy ước hệ toạ độ xương chuẩn hoá VRM 1.0 (`vrm.humanoid.getNormalizedBoneNode`, Euler XYZ):
 * - Nhân vật hướng `+Z`, đỉnh đầu `+Y`, bên trái nhân vật `+X`, bên phải `-X`.
 * - Hạ cánh tay: `leftUpperArm.z = -theta`, `rightUpperArm.z = +theta` (`theta ∈ [1.20, 1.48]`).
 * - Đưa cánh tay hơi ra trước (`+Z`): `upperArm.x < 0` (`-0.06..-0.12 rad`).
 * - Gập khuỷu tự nhiên ra trước (`+Z`): `leftLowerArm.y = -elbowBend`, `rightLowerArm.y = +elbowBend` (`0.10..0.15 rad`).
 * - Ngón tay thả lỏng hơi cong vào lòng bàn tay: `left*.z < 0`, `right*.z > 0` (ngón cái khép nhẹ theo `y`/`z`).
 *
 * Thuần Three.js, không phụ thuộc DOM và không cần mở rộng `three-shims.d.ts` —
 * chạy an toàn trên cả OffscreenCanvas Worker lẫn main thread.
 */
import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

/** Góc Euler (radian) theo thứ tự X, Y, Z. */
export type ArmRestEuler3 = readonly [number, number, number];

/** 30 xương ngón tay chuẩn VRM 1.0 (15 trái + 15 phải, đồng bộ với `FINGER_BONES` của K190/#327). */
export const RELAXED_FINGER_BONES = [
  'leftThumbMetacarpal', 'leftThumbProximal', 'leftThumbDistal',
  'leftIndexProximal', 'leftIndexIntermediate', 'leftIndexDistal',
  'leftMiddleProximal', 'leftMiddleIntermediate', 'leftMiddleDistal',
  'leftRingProximal', 'leftRingIntermediate', 'leftRingDistal',
  'leftLittleProximal', 'leftLittleIntermediate', 'leftLittleDistal',
  'rightThumbMetacarpal', 'rightThumbProximal', 'rightThumbDistal',
  'rightIndexProximal', 'rightIndexIntermediate', 'rightIndexDistal',
  'rightMiddleProximal', 'rightMiddleIntermediate', 'rightMiddleDistal',
  'rightRingProximal', 'rightRingIntermediate', 'rightRingDistal',
  'rightLittleProximal', 'rightLittleIntermediate', 'rightLittleDistal',
] as const;

export type RelaxedFingerBone = (typeof RELAXED_FINGER_BONES)[number];

/** Góc buông tay dự phòng khi VRM thiếu xương/lưới (giữ tương thích mốc cũ 1.22 rad). */
export const DEFAULT_ARM_REST_ANGLE = 1.22;

/** Biên dưới góc buông tay (~68.8° từ tư thế chữ T) cho trang phục rất xoè/phồng. */
export const MIN_ARM_REST_ANGLE = 1.2;

/** Biên trên góc buông tay (~84.8° từ tư thế chữ T) cho dáng người mảnh. */
export const MAX_ARM_REST_ANGLE = 1.48;

/** Khoảng hở mục tiêu giữa cẳng tay/bàn tay và bề mặt thân/áo/hông (1,1 cm — nằm trong 1,0–1,5 cm). */
export const DEFAULT_TARGET_CLEARANCE_M = 0.011;

/** Góc gập khuỷu nhẹ mặc định (rad) — nằm giữa khoảng tự nhiên 0,10–0,15 rad. */
export const DEFAULT_ELBOW_BEND_RAD = 0.13;
export const MIN_ELBOW_BEND_RAD = 0.1;
export const MAX_ELBOW_BEND_RAD = 0.15;

/** Góc hơi đưa cánh tay ra trước mặc định (rad, âm theo trục X đưa tay về phía `+Z`). */
export const BASE_UPPER_ARM_FORWARD_X = -0.06;
export const MAX_UPPER_ARM_FORWARD_X = -0.12;

/**
 * Tư thế 30 xương ngón tay thả lỏng hơi cong tự nhiên:
 * độ cong tăng dần từ ngón trỏ → giữa → áp út → út, ngón cái khép nhẹ hướng về lòng bàn tay.
 */
export const RELAXED_FINGER_POSE: Readonly<Record<RelaxedFingerBone, ArmRestEuler3>> = Object.freeze({
  leftThumbMetacarpal: [0, 0.12, -0.08],
  leftThumbProximal: [0, 0.1, -0.1],
  leftThumbDistal: [0, 0.08, -0.12],
  leftIndexProximal: [0, 0, -0.14],
  leftIndexIntermediate: [0, 0, -0.18],
  leftIndexDistal: [0, 0, -0.12],
  leftMiddleProximal: [0, 0, -0.18],
  leftMiddleIntermediate: [0, 0, -0.22],
  leftMiddleDistal: [0, 0, -0.14],
  leftRingProximal: [0, 0, -0.22],
  leftRingIntermediate: [0, 0, -0.26],
  leftRingDistal: [0, 0, -0.16],
  leftLittleProximal: [0, 0, -0.26],
  leftLittleIntermediate: [0, 0, -0.3],
  leftLittleDistal: [0, 0, -0.18],
  rightThumbMetacarpal: [0, -0.12, 0.08],
  rightThumbProximal: [0, -0.1, 0.1],
  rightThumbDistal: [0, -0.08, 0.12],
  rightIndexProximal: [0, 0, 0.14],
  rightIndexIntermediate: [0, 0, 0.18],
  rightIndexDistal: [0, 0, 0.12],
  rightMiddleProximal: [0, 0, 0.18],
  rightMiddleIntermediate: [0, 0, 0.22],
  rightMiddleDistal: [0, 0, 0.14],
  rightRingProximal: [0, 0, 0.22],
  rightRingIntermediate: [0, 0, 0.26],
  rightRingDistal: [0, 0, 0.16],
  rightLittleProximal: [0, 0, 0.26],
  rightLittleIntermediate: [0, 0, 0.3],
  rightLittleDistal: [0, 0, 0.18],
});

export interface AvatarArmRestOptions {
  /** Khoảng hở mục tiêu (mét), mặc định `0.011` (1,1 cm). */
  targetClearanceMeters?: number;
  /** Biên dưới góc buông tay (rad), mặc định `1.20`. */
  minAngle?: number;
  /** Biên trên góc buông tay (rad), mặc định `1.48`. */
  maxAngle?: number;
  /** Góc gập khuỷu nhẹ (rad), kẹp trong `[0.10, 0.15]`, mặc định `0.13`. */
  elbowBendRad?: number;
  /** Có điền tư thế 30 xương ngón tay thả lỏng không, mặc định `true`. */
  includeFingers?: boolean;
}

export interface AvatarArmRestPose {
  /** Góc buông cánh tay dương `theta ∈ [1.20, 1.48]` rad (thay cho hằng số `1.22` cũ). */
  armDownAngle: number;
  /** Góc quay trục Z của `leftUpperArm` (`-armDownAngle`). */
  leftUpperArmZ: number;
  /** Góc quay trục Z của `rightUpperArm` (`+armDownAngle`). */
  rightUpperArmZ: number;
  /** Góc đưa cánh tay hơi ra trước quanh trục X (giá trị âm trong `[-0.12, -0.06]`). */
  upperArmForwardX: number;
  /** Độ gập khuỷu nhẹ về phía trước (rad, trong `[0.10, 0.15]`). */
  elbowBendY: number;
  /** Độ thả cổ tay nhẹ vào phía đùi khi vùng đùi thon hơn hông (rad, `[-0.08, 0]`). */
  handInwardZ: number;
  /** Góc Euler đầy đủ cho `leftUpperArm` khi đứng yên. */
  leftUpperArm: ArmRestEuler3;
  /** Góc Euler đầy đủ cho `rightUpperArm` khi đứng yên. */
  rightUpperArm: ArmRestEuler3;
  /** Góc Euler đầy đủ cho `leftLowerArm` khi đứng yên. */
  leftLowerArm: ArmRestEuler3;
  /** Góc Euler đầy đủ cho `rightLowerArm` khi đứng yên. */
  rightLowerArm: ArmRestEuler3;
  /** Góc Euler đầy đủ cho `leftHand` khi đứng yên. */
  leftHand: ArmRestEuler3;
  /** Góc Euler đầy đủ cho `rightHand` khi đứng yên. */
  rightHand: ArmRestEuler3;
  /** Góc Euler thả lỏng hơi cong cho 30 xương ngón tay (rỗng nếu `includeFingers: false`). */
  fingers: Partial<Record<RelaxedFingerBone, ArmRestEuler3>>;
  /** Khoảng hở nhỏ nhất đo được dọc cẳng tay/bàn tay so với bề mặt thân/áo (mét). */
  minClearanceMeters: number;
  /** Khoảng hở nhỏ nhất đo được ở vùng bàn tay/đầu ngón (mét). */
  handClearanceMeters: number;
  /** `true` nếu trang phục quá rộng phải kẹp ở biên dưới `minAngle`. */
  clampedLow: boolean;
  /** `true` nếu thân mảnh đạt biên trên `maxAngle`. */
  clampedHigh: boolean;
  /** `true` nếu không đủ xương hoặc lưới thân để đo nên dùng giá trị dự phòng an toàn. */
  fallbackUsed: boolean;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface BufferAttrLike {
  count: number;
  getX(index: number): number;
  getY(index: number): number;
  getZ(index: number): number;
  getComponent?(index: number, component: number): number;
  array?: ArrayLike<number>;
  itemSize?: number;
}

interface IndexAttrLike {
  count: number;
  getX(index: number): number;
}

interface Matrix4Like {
  elements: ArrayLike<number>;
}

interface Object3DWithMatrix extends THREE.Object3D {
  matrixWorld?: Matrix4Like;
  isSkinnedMesh?: boolean;
  geometry?: {
    dispose: () => void;
    attributes?: {
      position?: BufferAttrLike;
      skinIndex?: BufferAttrLike;
      skinWeight?: BufferAttrLike;
    };
    index?: IndexAttrLike | null;
  };
  skeleton?: {
    dispose: () => void;
    bones?: THREE.Object3D[];
    boneInverses?: Matrix4Like[];
  };
  bindMatrix?: Matrix4Like;
}

interface TorsoEnvelope {
  posX: Float32Array;
  negX: Float32Array;
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
  ny: number;
  nz: number;
  invY: number;
  invZ: number;
  sampleCount: number;
}

const GRID_NY = 64;
const GRID_NZ = 40;
const GRID_Z_MIN = -0.35;
const GRID_Z_MAX = 0.35;
const BINARY_SEARCH_STEPS = 10;

const REQUIRED_BONES: readonly VRMHumanBoneName[] = [
  'leftUpperArm',
  'rightUpperArm',
  'leftLowerArm',
  'rightLowerArm',
  'leftHand',
  'rightHand',
];

const IDENTITY_MAT4: readonly number[] = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function collectSubtree(root: THREE.Object3D | null | undefined, out: Set<THREE.Object3D>): void {
  if (!root) return;
  root.traverse((obj) => out.add(obj));
}

function percentile(values: number[], q: number, fallback: number): number {
  if (values.length === 0) return fallback;
  values.sort((a, b) => a - b);
  const idx = Math.min(values.length - 1, Math.max(0, Math.floor(values.length * q)));
  return values[idx];
}

function setNodeRotation(node: THREE.Object3D, rx: number, ry: number, rz: number): void {
  node.rotation.x = rx;
  node.rotation.y = ry;
  node.rotation.z = rz;
}

/** Đọc thành phần thứ `k` của đỉnh `i` (tương thích cả BufferAttribute có hoặc không có `getComponent`). */
function attrComponent(attr: BufferAttrLike, index: number, component: number): number {
  if (typeof attr.getComponent === 'function') {
    return attr.getComponent(index, component);
  }
  if (attr.array && attr.itemSize) {
    return attr.array[index * attr.itemSize + component] ?? 0;
  }
  return 0;
}

/** Nhân hai ma trận 4×4 lưu theo cột (column-major giống Three.js `Matrix4.elements`). */
function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>, out = new Float64Array(16)): Float64Array {
  const a00 = a[0], a01 = a[4], a02 = a[8], a03 = a[12];
  const a10 = a[1], a11 = a[5], a12 = a[9], a13 = a[13];
  const a20 = a[2], a21 = a[6], a22 = a[10], a23 = a[14];
  const a30 = a[3], a31 = a[7], a32 = a[11], a33 = a[15];

  const b00 = b[0], b01 = b[4], b02 = b[8], b03 = b[12];
  const b10 = b[1], b11 = b[5], b12 = b[9], b13 = b[13];
  const b20 = b[2], b21 = b[6], b22 = b[10], b23 = b[14];
  const b30 = b[3], b31 = b[7], b32 = b[11], b33 = b[15];

  out[0] = a00 * b00 + a01 * b10 + a02 * b20 + a03 * b30;
  out[4] = a00 * b01 + a01 * b11 + a02 * b21 + a03 * b31;
  out[8] = a00 * b02 + a01 * b12 + a02 * b22 + a03 * b32;
  out[12] = a00 * b03 + a01 * b13 + a02 * b23 + a03 * b33;

  out[1] = a10 * b00 + a11 * b10 + a12 * b20 + a13 * b30;
  out[5] = a10 * b01 + a11 * b11 + a12 * b21 + a13 * b31;
  out[9] = a10 * b02 + a11 * b12 + a12 * b22 + a13 * b32;
  out[13] = a10 * b03 + a11 * b13 + a12 * b23 + a13 * b33;

  out[2] = a20 * b00 + a21 * b10 + a22 * b20 + a23 * b30;
  out[6] = a20 * b01 + a21 * b11 + a22 * b21 + a23 * b31;
  out[10] = a20 * b02 + a21 * b12 + a22 * b22 + a23 * b32;
  out[14] = a20 * b03 + a21 * b13 + a22 * b23 + a23 * b33;

  out[3] = a30 * b00 + a31 * b10 + a32 * b20 + a33 * b30;
  out[7] = a30 * b01 + a31 * b11 + a32 * b21 + a33 * b31;
  out[11] = a30 * b02 + a31 * b12 + a32 * b22 + a33 * b32;
  out[15] = a30 * b03 + a31 * b13 + a32 * b23 + a33 * b33;
  return out;
}

/** Nghịch đảo ma trận affine 4×4 (column-major). Trả về ma trận đơn vị nếu suy biến. */
function invertAffineMat4(m: ArrayLike<number>): Float64Array {
  const n11 = m[0], n21 = m[1], n31 = m[2], n41 = m[3];
  const n12 = m[4], n22 = m[5], n32 = m[6], n42 = m[7];
  const n13 = m[8], n23 = m[9], n33 = m[10], n43 = m[11];
  const n14 = m[12], n24 = m[13], n34 = m[14], n44 = m[15];

  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;

  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return Float64Array.from(IDENTITY_MAT4);
  }
  const invDet = 1 / det;
  const out = new Float64Array(16);

  out[0] = t11 * invDet;
  out[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * invDet;
  out[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * invDet;
  out[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * invDet;

  out[4] = t12 * invDet;
  out[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * invDet;
  out[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * invDet;
  out[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * invDet;

  out[8] = t13 * invDet;
  out[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * invDet;
  out[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * invDet;
  out[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * invDet;

  out[12] = t14 * invDet;
  out[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * invDet;
  out[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * invDet;
  out[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * invDet;
  return out;
}

function transformPoint(m: ArrayLike<number>, x: number, y: number, z: number, out: Vec3): Vec3 {
  out.x = m[0] * x + m[4] * y + m[8] * z + m[12];
  out.y = m[1] * x + m[5] * y + m[9] * z + m[13];
  out.z = m[2] * x + m[6] * y + m[10] * z + m[14];
  return out;
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function buildPoseObject(params: {
  armDownAngle: number;
  upperArmForwardX: number;
  elbowBendY: number;
  handInwardZ: number;
  includeFingers: boolean;
  minClearanceMeters: number;
  handClearanceMeters: number;
  clampedLow: boolean;
  clampedHigh: boolean;
  fallbackUsed: boolean;
}): AvatarArmRestPose {
  const {
    armDownAngle,
    upperArmForwardX,
    elbowBendY,
    handInwardZ,
    includeFingers,
    minClearanceMeters,
    handClearanceMeters,
    clampedLow,
    clampedHigh,
    fallbackUsed,
  } = params;

  const fingers: Partial<Record<RelaxedFingerBone, ArmRestEuler3>> = includeFingers
    ? { ...RELAXED_FINGER_POSE }
    : {};

  return {
    armDownAngle,
    leftUpperArmZ: -armDownAngle,
    rightUpperArmZ: armDownAngle,
    upperArmForwardX,
    elbowBendY,
    handInwardZ,
    leftUpperArm: [upperArmForwardX, 0, -armDownAngle],
    rightUpperArm: [upperArmForwardX, 0, armDownAngle],
    leftLowerArm: [0, -elbowBendY, 0],
    rightLowerArm: [0, elbowBendY, 0],
    leftHand: [0, 0, handInwardZ],
    rightHand: [0, 0, -handInwardZ],
    fingers,
    minClearanceMeters,
    handClearanceMeters,
    clampedLow,
    clampedHigh,
    fallbackUsed,
  };
}

/**
 * Trả về tư thế buông tay dự phòng an toàn (`1.22 rad`) có sẵn độ đưa tay ra trước,
 * gập khuỷu nhẹ và ngón tay thả lỏng.
 */
export function createDefaultAvatarArmRestPose(
  options: AvatarArmRestOptions = {},
): AvatarArmRestPose {
  const minAngle = clamp(finiteOr(options.minAngle, MIN_ARM_REST_ANGLE), 0.8, 1.55);
  const maxAngle = clamp(finiteOr(options.maxAngle, MAX_ARM_REST_ANGLE), minAngle, 1.55);
  const elbowBendY = clamp(
    finiteOr(options.elbowBendRad, DEFAULT_ELBOW_BEND_RAD),
    MIN_ELBOW_BEND_RAD,
    MAX_ELBOW_BEND_RAD,
  );
  const targetClearance = clamp(
    finiteOr(options.targetClearanceMeters, DEFAULT_TARGET_CLEARANCE_M),
    0.005,
    0.05,
  );
  const armDownAngle = clamp(DEFAULT_ARM_REST_ANGLE, minAngle, maxAngle);
  return buildPoseObject({
    armDownAngle,
    upperArmForwardX: BASE_UPPER_ARM_FORWARD_X,
    elbowBendY,
    handInwardZ: 0,
    includeFingers: options.includeFingers ?? true,
    minClearanceMeters: targetClearance,
    handClearanceMeters: targetClearance,
    clampedLow: false,
    clampedHigh: false,
    fallbackUsed: true,
  });
}

/**
 * Tạo ma trận chuẩn hoá đưa mọi toạ độ world của `vrm.scene` về không gian thẳng đứng
 * đơn vị mét (bỏ qua scale/vị trí/xoay của `avatarRoot` cha, nhưng giữ nguyên xoay `rotateVRM0`
 * của bản thân `vrm.scene`).
 */
function buildUprightSpaceMatrix(sceneRoot: THREE.Object3D): Float64Array {
  sceneRoot.updateMatrixWorld(true);
  let invParent: Float64Array = Float64Array.from(IDENTITY_MAT4);
  if (sceneRoot.parent) {
    sceneRoot.parent.updateMatrixWorld(true);
    const parentMat = (sceneRoot.parent as Object3DWithMatrix).matrixWorld?.elements;
    if (parentMat) {
      invParent = invertAffineMat4(parentMat);
    }
  }
  const uniformScale = Math.abs(sceneRoot.scale.y) > 1e-5 ? Math.abs(sceneRoot.scale.y) : 1;
  const invS = Math.abs(uniformScale - 1) > 1e-5 ? 1 / uniformScale : 1;
  const invScaleMat = [
    invS, 0, 0, 0,
    0, invS, 0, 0,
    0, 0, invS, 0,
    0, 0, 0, 1,
  ];
  const invTransMat = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    -sceneRoot.position.x, -sceneRoot.position.y, -sceneRoot.position.z, 1,
  ];
  const step1 = multiplyMat4(invScaleMat, invTransMat);
  return multiplyMat4(step1, invParent);
}

const WORLD_POS_SCRATCH = new THREE.Vector3();

function uprightPosition(
  node: THREE.Object3D,
  toUpright: ArrayLike<number>,
  target: Vec3 = { x: 0, y: 0, z: 0 },
): Vec3 {
  node.getWorldPosition(WORLD_POS_SCRATCH);
  return transformPoint(
    toUpright,
    WORLD_POS_SCRATCH.x,
    WORLD_POS_SCRATCH.y,
    WORLD_POS_SCRATCH.z,
    target,
  );
}

interface PosableMesh {
  readonly geometry: { attributes: { position: BufferAttrLike; skinIndex?: BufferAttrLike; skinWeight?: BufferAttrLike } };
  readonly skeleton?: { bones: { matrixWorld: Matrix4Like }[]; boneInverses: Matrix4Like[] };
  readonly bindMatrix: Matrix4Like;
  readonly bindMatrixInverse: Matrix4Like;
  readonly morphTargetInfluences?: readonly number[];
  getVertexPosition?(index: number, target: THREE.Vector3): THREE.Vector3;
}

/**
 * Vị trí đỉnh theo dáng xương hiện tại, trong toạ độ của lưới. Cùng phép tính với `SkinnedMesh.getVertexPosition`
 * nhưng nhân ma trận mỗi xương một lần thay vì mỗi đỉnh bốn lần. Lưới đang có nét mặt thì để three tính.
 */
export function skinnedPoint(mesh: PosableMesh): ((index: number, target: Vec3) => void) | null {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  if (!mesh.skeleton || !skinIndex || !skinWeight || mesh.morphTargetInfluences?.some((weight) => weight !== 0)) {
    if (!mesh.getVertexPosition) return null;
    const vertex = new THREE.Vector3();
    return (index, target) => {
      mesh.getVertexPosition?.(index, vertex);
      target.x = vertex.x;
      target.y = vertex.y;
      target.z = vertex.z;
    };
  }
  const { bones, boneInverses } = mesh.skeleton;
  const byBone = bones.map((bone, i) =>
    multiplyMat4(multiplyMat4(bone.matrixWorld.elements, boneInverses[i].elements), mesh.bindMatrix.elements));
  const back = mesh.bindMatrixInverse.elements;
  const moved: Vec3 = { x: 0, y: 0, z: 0 };
  return (index, target) => {
    const px = position.getX(index);
    const py = position.getY(index);
    const pz = position.getZ(index);
    let x = 0;
    let y = 0;
    let z = 0;
    for (let k = 0; k < 4; k++) {
      const weight = attrComponent(skinWeight, index, k);
      if (weight === 0) continue;
      transformPoint(byBone[attrComponent(skinIndex, index, k)], px, py, pz, moved);
      x += moved.x * weight;
      y += moved.y * weight;
      z += moved.z * weight;
    }
    transformPoint(back, x, y, z, target);
  };
}

/**
 * Dựng lưới bao bề mặt thân/áo/hông/váy theo `(y, z)` (loại bỏ đỉnh thuộc xương cánh tay và đầu/tóc).
 * Đỉnh dày được đóng dấu trực tiếp O(1); tam giác thô trải qua ≥ 2 ô được nội suy barycentric
 * để xử lý chuẩn xác cả lưới giả (BoxGeometry/CylinderGeometry) lẫn lưới VRM mật độ cao.
 */
function buildTorsoEnvelope(
  vrm: VRM,
  toUpright: ArrayLike<number>,
  armBonesAll: ReadonlySet<THREE.Object3D>,
  headBones: ReadonlySet<THREE.Object3D>,
  yMin: number,
  yMax: number,
  posed = false,
): TorsoEnvelope {
  const ny = GRID_NY;
  const nz = GRID_NZ;
  const zMin = GRID_Z_MIN;
  const zMax = GRID_Z_MAX;
  const posX = new Float32Array(ny * nz).fill(-Infinity);
  const negX = new Float32Array(ny * nz).fill(-Infinity);
  const dy = (yMax - yMin) / ny;
  const dz = (zMax - zMin) / nz;
  const invY = 1 / dy;
  const invZ = 1 / dz;

  let sampleCount = 0;
  const mat = new Float64Array(16);
  const a: Vec3 = { x: 0, y: 0, z: 0 };
  const b: Vec3 = { x: 0, y: 0, z: 0 };
  const c: Vec3 = { x: 0, y: 0, z: 0 };

  const recordPoint = (x: number, y: number, z: number) => {
    if (y < yMin || y >= yMax || z < zMin || z >= zMax) return;
    const iy = Math.floor((y - yMin) * invY);
    const iz = Math.floor((z - zMin) * invZ);
    const idx = iy * nz + iz;
    if (x > posX[idx]) posX[idx] = x;
    if (-x > negX[idx]) negX[idx] = -x;
    sampleCount++;
  };

  vrm.scene.traverse((rawObj) => {
    const obj = rawObj as Object3DWithMatrix;
    const pos = obj.geometry?.attributes?.position;
    if (!obj.isMesh || !pos) return;
    const index = obj.geometry?.index ?? null;
    const isSkinned = obj.isSkinnedMesh === true;
    const si = isSkinned ? obj.geometry?.attributes?.skinIndex : undefined;
    const sw = isSkinned ? obj.geometry?.attributes?.skinWeight : undefined;
    const bones = isSkinned ? obj.skeleton?.bones : undefined;
    const armFlags = bones ? bones.map((bn: THREE.Object3D) => armBonesAll.has(bn)) : null;
    const headFlags = bones ? bones.map((bn: THREE.Object3D) => headBones.has(bn)) : null;

    const excluded = new Uint8Array(pos.count);
    if (si && sw && armFlags && headFlags) {
      for (let i = 0; i < pos.count; i++) {
        let armW = 0;
        let headW = 0;
        for (let k = 0; k < 4; k++) {
          const w = attrComponent(sw, i, k);
          if (w > 0) {
            const bi = attrComponent(si, i, k);
            if (armFlags[bi]) armW += w;
            if (headFlags[bi]) headW += w;
          }
        }
        if (armW >= 0.25 || headW >= 0.35) excluded[i] = 1;
      }
    }

    const meshWorld = obj.matrixWorld?.elements ?? IDENTITY_MAT4;
    multiplyMat4(toUpright, meshWorld, mat);

    const skinned = posed && isSkinned ? skinnedPoint(obj as unknown as PosableMesh) : null;
    const point = (i: number, target: Vec3) => {
      if (!skinned) return transformPoint(mat, pos.getX(i), pos.getY(i), pos.getZ(i), target);
      skinned(i, target);
      return transformPoint(mat, target.x, target.y, target.z, target);
    };

    for (let i = 0; i < pos.count; i++) {
      if (excluded[i]) continue;
      point(i, a);
      recordPoint(a.x, a.y, a.z);
    }

    // Nội suy tam giác trải rộng (quan trọng cho lưới giả ít đỉnh và mảng váy lớn)
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    if (triCount > 0 && triCount <= 4000) {
      for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        if (excluded[i0] || excluded[i1] || excluded[i2]) continue;

        point(i0, a);
        point(i1, b);
        point(i2, c);

        const tMinY = Math.min(a.y, b.y, c.y);
        const tMaxY = Math.max(a.y, b.y, c.y);
        if (tMaxY < yMin || tMinY > yMax) continue;
        const tMinZ = Math.min(a.z, b.z, c.z);
        const tMaxZ = Math.max(a.z, b.z, c.z);
        if (tMaxZ < zMin || tMinZ > zMax) continue;

        const iy0 = Math.max(0, Math.floor((tMinY - yMin) * invY));
        const iy1 = Math.min(ny - 1, Math.floor((tMaxY - yMin) * invY));
        const iz0 = Math.max(0, Math.floor((tMinZ - zMin) * invZ));
        const iz1 = Math.min(nz - 1, Math.floor((tMaxZ - zMin) * invZ));
        if (iy1 - iy0 <= 1 && iz1 - iz0 <= 1) continue;

        const v0y = b.y - a.y;
        const v0z = b.z - a.z;
        const v1y = c.y - a.y;
        const v1z = c.z - a.z;
        const denom = v0y * v1z - v1y * v0z;
        if (Math.abs(denom) < 1e-10) continue;
        const invD = 1 / denom;

        for (let iy = iy0; iy <= iy1; iy++) {
          const cy = yMin + (iy + 0.5) * dy;
          const v2y = cy - a.y;
          for (let iz = iz0; iz <= iz1; iz++) {
            const cz = zMin + (iz + 0.5) * dz;
            const v2z = cz - a.z;
            const u = (v2y * v1z - v1y * v2z) * invD;
            if (u < -1e-4 || u > 1 + 1e-4) continue;
            const wv = (v0y * v2z - v2y * v0z) * invD;
            if (wv < -1e-4 || u + wv > 1 + 1e-4) continue;
            const xHit = a.x + u * (b.x - a.x) + wv * (c.x - a.x);
            const idx = iy * nz + iz;
            if (xHit > posX[idx]) posX[idx] = xHit;
            if (-xHit > negX[idx]) negX[idx] = -xHit;
            sampleCount++;
          }
        }
      }
    }
  });

  return { posX, negX, yMin, yMax, zMin, zMax, ny, nz, invY, invZ, sampleCount };
}

const FACE_CELL = 0.004;
const HAND_RISE_MAX = 0.06;
/** Lưới ô mặt trước phủ từ `-FACE_HALF` tới `FACE_HALF` ngang và `FACE_LOW`..`FACE_HIGH` dọc, tính từ xương đầu. */
const FACE_HALF = 0.12;
const FACE_LOW = -0.2;
const FACE_HIGH = 0.2;
const FACE_COLUMNS = Math.round((2 * FACE_HALF) / FACE_CELL) + 1;
const FACE_ROWS = Math.round((FACE_HIGH - FACE_LOW) / FACE_CELL) + 1;
/** Số đỉnh bàn tay nhiều nhất đem đo: lưới dày hơn thì lấy cách quãng, đủ để thấy chỗ sát mặt nhất. */
const HAND_POINTS_MAX = 4000;

/** Một lưới có da: đỉnh đã đưa về không gian gắn lưới, kèm xương chính của từng đỉnh. */
interface SkinPart {
  obj: Object3DWithMatrix;
  bones: THREE.Object3D[];
  inverses: Matrix4Like[];
  points: { at: Vec3; main: number; joints: number[]; weights: number[] }[];
}

/**
 * Đo khe (m) giữa bàn tay phải và mặt trước khuôn mặt ở dáng `pose` (quay cục bộ xương chuẩn hoá), tính
 * trên lưới thật, trong khung đầu: âm là tay lún vào mặt. Mặt đo lúc miệng khép, há miệng chỉ làm môi
 * lùi lại nên khe thật không nhỏ hơn số trả về. `null` khi model không đo được; `Infinity` khi tay không
 * nằm trước mặt. Tư thế xương được trả lại.
 *
 * `mouthY`: cao độ miệng tính từ xương đầu. `rise` là khoảng phải nâng bàn tay cho giữa bàn tay ngang
 * miệng (không hạ, tối đa `HAND_RISE_MAX`), và `gap` đo với bàn tay đã nâng chừng đó.
 */
export function measureMouthGap(
  vrm: VRM,
): ((pose: Record<string, THREE.Quaternion>, mouthY: number) => { gap: number; rise: number }) | null {
  const humanoid = vrm.humanoid;
  const headNode = humanoid?.getRawBoneNode?.('head');
  if (!vrm.scene || !headNode) return null;
  const head = new Set<THREE.Object3D>();
  const hand = new Set<THREE.Object3D>();
  const springs = new Set<THREE.Object3D>();
  collectSubtree(headNode, head);
  collectSubtree(humanoid.getRawBoneNode('rightHand'), hand);
  for (const joint of vrm.springBoneManager?.joints ?? []) collectSubtree(joint.bone, springs);
  const sign = vrm.meta?.metaVersion === '0' ? -1 : 1;
  const front = new Float32Array(FACE_COLUMNS * FACE_ROWS).fill(-Infinity);
  let faces = 0;
  let headRest: Float64Array | undefined;
  let headOf: ArrayLike<number> | undefined;
  const hands: SkinPart[] = [];
  let headInverse: ArrayLike<number> | undefined;
  vrm.scene.traverse((raw) => {
    const obj = raw as Object3DWithMatrix;
    const { position, skinIndex, skinWeight } = obj.geometry?.attributes ?? {};
    const bones = obj.skeleton?.bones;
    const inverses = obj.skeleton?.boneInverses;
    if (!obj.isSkinnedMesh || !position || !skinIndex || !skinWeight || !bones || !inverses) return;
    const own = inverses[bones.indexOf(headNode)]?.elements;
    if (own) headInverse = own;
    const bind = obj.bindMatrix?.elements ?? IDENTITY_MAT4;
    const part: SkinPart = { obj, bones, inverses, points: [] };
    if (own && own !== headOf) {
      headOf = own;
      headRest = invertAffineMat4(own);
    }
    const isFace = bones.map((bone) => !!own && head.has(bone) && !springs.has(bone));
    const isHand = bones.map((bone) => hand.has(bone));
    const at: Vec3 = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < position.count; i += 1) {
      let main = 0;
      let heaviest = -1;
      for (let k = 0; k < 4; k += 1) {
        const w = attrComponent(skinWeight, i, k);
        if (w > heaviest) {
          heaviest = w;
          main = attrComponent(skinIndex, i, k);
        }
      }
      if (!isFace[main] && !isHand[main]) continue;
      transformPoint(bind, position.getX(i), position.getY(i), position.getZ(i), at);
      if (isHand[main]) {
        const joints = [0, 1, 2, 3].map((k) => attrComponent(skinIndex, i, k));
        const weights = [0, 1, 2, 3].map((k) => attrComponent(skinWeight, i, k));
        part.points.push({ at: { ...at }, main, joints, weights });
        continue;
      }
      // Mặt: toạ độ tính từ xương đầu lúc gắn lưới. Ghi cả tám ô quanh, lúc đo chỉ đọc một ô.
      const column = Math.round(((at.x - headRest![12]) * sign + FACE_HALF) / FACE_CELL);
      const row = Math.round((at.y - headRest![13] - FACE_LOW) / FACE_CELL);
      const z = (at.z - headRest![14]) * sign;
      for (let c = Math.max(0, column - 1); c <= Math.min(FACE_COLUMNS - 1, column + 1); c += 1) {
        for (let r = Math.max(0, row - 1); r <= Math.min(FACE_ROWS - 1, row + 1); r += 1) {
          const cell = r * FACE_COLUMNS + c;
          if (z > front[cell]) front[cell] = z;
        }
      }
      faces += 1;
    }
    if (part.points.length) hands.push(part);
  });
  if (!faces || !hands.length || !headInverse) return null;
  const stride = Math.ceil(hands.reduce((sum, part) => sum + part.points.length, 0) / HAND_POINTS_MAX);
  for (const part of hands) part.points = part.points.filter((_, i) => i % stride === 0);
  const rest = invertAffineMat4(headInverse);
  const faceAt = (x: number, y: number) => {
    const column = Math.round((x + FACE_HALF) / FACE_CELL);
    const row = Math.round((y - FACE_LOW) / FACE_CELL);
    if (column < 0 || column >= FACE_COLUMNS || row < 0 || row >= FACE_ROWS) return -Infinity;
    return front[row * FACE_COLUMNS + column];
  };

  return (pose, mouthY) => {
    const saved = Object.entries(pose).flatMap(([name, q]) => {
      const node = humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
      if (!node) return [];
      const before = node.quaternion.clone();
      node.quaternion.copy(q);
      return [{ node, before }];
    });
    const apply = () => {
      humanoid.update();
      vrm.scene.updateMatrixWorld(true);
    };
    try {
      apply();
      // Đưa đỉnh đã tạo dáng về "đầu đứng yên": gắn-đầu * nghịch(đầu đang đứng) * xương * nghịch gắn.
      const world = (node: THREE.Object3D) => (node as Object3DWithMatrix).matrixWorld?.elements ?? IDENTITY_MAT4;
      const toHead = multiplyMat4(rest, invertAffineMat4(world(headNode)));
      const posed: Vec3[] = [];
      const p: Vec3 = { x: 0, y: 0, z: 0 };
      for (const part of hands) {
        const matrices = new Map<number, Float64Array>();
        const matrix = (joint: number) => {
          let m = matrices.get(joint);
          if (!m) {
            m = multiplyMat4(toHead, multiplyMat4(world(part.bones[joint]), part.inverses[joint].elements));
            matrices.set(joint, m);
          }
          return m;
        };
        for (const point of part.points) {
          let x = 0;
          let y = 0;
          let z = 0;
          point.joints.forEach((joint, k) => {
            const w = point.weights[k];
            if (!w) return;
            transformPoint(matrix(joint), point.at.x, point.at.y, point.at.z, p);
            x += w * p.x;
            y += w * p.y;
            z += w * p.z;
          });
          posed.push({ x: (x - rest[12]) * sign, y: y - rest[13], z: (z - rest[14]) * sign });
        }
      }
      const middle = posed.reduce((sum, at) => sum + at.y, 0) / posed.length;
      const rise = Math.min(HAND_RISE_MAX, Math.max(0, mouthY - middle));
      const gaps = posed.map((at) => at.z - faceAt(at.x, at.y + rise)).filter(Number.isFinite).sort((a, b) => a - b);
      // Bỏ vài đỉnh lẻ nhất.
      return { rise, gap: gaps.length ? gaps[Math.min(3, gaps.length - 1)] : Infinity };
    } finally {
      for (const { node, before } of saved) node.quaternion.copy(before);
      apply();
    }
  };
}

/**
 * Bề ngang thân (cả trang phục, không tính tay, đầu, đồ treo lò xo) quanh hông ở dáng `pose` (quay cục bộ
 * xương chuẩn hoá): `(bên, cao, trước-sau)` theo mét trong khung hông quy về toạ độ model lúc nghỉ, trả
 * khoảng cách từ mặt giữa thân ra mặt ngoài. `null` khi model không đo được. Tư thế xương được trả lại.
 */
export function measureHipSides(
  vrm: VRM,
  pose: Record<string, THREE.Quaternion> = {},
): ((sign: 1 | -1, y: number, z: number) => number) | null {
  const humanoid = vrm.humanoid;
  const hips = humanoid?.getRawBoneNode?.('hips');
  if (!vrm.scene || !hips) return null;
  const arms = new Set<THREE.Object3D>();
  const head = new Set<THREE.Object3D>();
  collectSubtree(humanoid.getRawBoneNode('leftUpperArm'), arms);
  collectSubtree(humanoid.getRawBoneNode('rightUpperArm'), arms);
  collectSubtree(humanoid.getRawBoneNode('head'), head);
  // Dây đeo, bao treo chạy bằng lò xo đung đưa theo trọng lực, không phải mặt hông để tì tay.
  for (const joint of vrm.springBoneManager?.joints ?? []) collectSubtree(joint.bone, arms);
  const toUpright = buildUprightSpaceMatrix(vrm.scene);
  const at = uprightPosition(hips, toUpright);

  const saved = Object.entries(pose).flatMap(([name, q]) => {
    const node = humanoid.getNormalizedBoneNode(name as VRMHumanBoneName);
    if (!node) return [];
    const before = node.quaternion.clone();
    node.quaternion.copy(q);
    return [{ node, before }];
  });
  const apply = () => {
    if (!saved.length) return;
    humanoid.update();
    vrm.scene.updateMatrixWorld(true);
  };
  try {
    apply();
    // Bỏ phần quay của hông: đo trong khung đi theo hông.
    const turn = pose.hips?.clone() ?? new THREE.Quaternion();
    if (vrm.meta?.metaVersion === '0') turn.set(-turn.x, turn.y, -turn.z, turn.w);
    const posed = uprightPosition(hips, toUpright);
    // v' = at + R⁻¹(v - posed), ma trận cột.
    const inverse = turn.invert();
    const [x, y, z] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(([i, j, k]) => new THREE.Vector3(i, j, k).applyQuaternion(inverse));
    const move = new THREE.Vector3(-posed.x, -posed.y, -posed.z).applyQuaternion(inverse);
    const unturn = [x.x, x.y, x.z, 0, y.x, y.y, y.z, 0, z.x, z.y, z.z, 0, at.x + move.x, at.y + move.y, at.z + move.z, 1];
    const envelope = buildTorsoEnvelope(
      vrm, multiplyMat4(unturn, toUpright), arms, head, at.y - 0.2, at.y + 0.3, saved.length > 0,
    );
    if (!envelope.sampleCount) return null;
    return (sign, y, z) => queryTorsoExtent(envelope, sign, y, z, 0.008);
  } finally {
    for (const { node, before } of saved) node.quaternion.copy(before);
    apply();
  }
}

function queryTorsoExtent(
  env: TorsoEnvelope,
  sign: 1 | -1,
  y: number,
  z: number,
  zRadius: number,
): number {
  const arr = sign > 0 ? env.posX : env.negX;
  const iyCenter = Math.floor((y - env.yMin) * env.invY);
  if (iyCenter < -1 || iyCenter > env.ny) return -Infinity;
  const iy0 = Math.max(0, iyCenter - 1);
  const iy1 = Math.min(env.ny - 1, iyCenter + 1);
  const iz0 = Math.max(0, Math.floor((z - zRadius - env.zMin) * env.invZ));
  const iz1 = Math.min(env.nz - 1, Math.floor((z + zRadius - env.zMin) * env.invZ));
  if (iz0 > iz1) return -Infinity;

  let best = -Infinity;
  for (let iy = iy0; iy <= iy1; iy++) {
    const row = iy * env.nz;
    for (let iz = iz0; iz <= iz1; iz++) {
      const val = arr[row + iz];
      if (val > best) best = val;
    }
  }
  return best;
}

/**
 * Đo bề dày mặt trong cẳng tay và bàn tay từ lưới da/ống tay thật (khi ở T-pose, mặt dưới `-Y`
 * của cánh tay sẽ xoay thành mặt hướng vào thân khi hạ tay). Kẹp theo ngưỡng giải phẫu thực tế
 * để không bị nếp vải phồng rỗng đẩy cánh tay giang quá xa.
 */
function measureInnerArmRadii(
  vrm: VRM,
  toUpright: ArrayLike<number>,
  forearmBones: ReadonlySet<THREE.Object3D>,
  leftShoulderY: number,
  rightShoulderY: number,
  elbowAbsX: number,
  handAbsX: number,
): { rForearm: number; rHand: number } {
  const forearmInners: number[] = [];
  const handInners: number[] = [];
  const mat = new Float64Array(16);
  const tmp: Vec3 = { x: 0, y: 0, z: 0 };

  vrm.scene.traverse((rawObj) => {
    const skinned = rawObj as Object3DWithMatrix;
    const pos = skinned.geometry?.attributes?.position;
    if (!skinned.isSkinnedMesh || !pos) return;
    const si = skinned.geometry?.attributes?.skinIndex;
    const sw = skinned.geometry?.attributes?.skinWeight;
    const bones = skinned.skeleton?.bones;
    if (!si || !sw || !bones) return;

    const flags = bones.map((bn: THREE.Object3D) => forearmBones.has(bn));
    const meshWorld = skinned.matrixWorld?.elements ?? IDENTITY_MAT4;
    multiplyMat4(toUpright, meshWorld, mat);

    for (let i = 0; i < pos.count; i++) {
      let fw = 0;
      for (let k = 0; k < 4; k++) {
        const w = attrComponent(sw, i, k);
        if (w > 0 && flags[attrComponent(si, i, k)]) fw += w;
      }
      if (fw < 0.75) continue;
      transformPoint(mat, pos.getX(i), pos.getY(i), pos.getZ(i), tmp);
      const refY = tmp.x >= 0 ? leftShoulderY : rightShoulderY;
      const inner = refY - tmp.y;
      if (inner <= 0) continue;
      const ax = Math.abs(tmp.x);
      if (ax >= elbowAbsX && ax < handAbsX) {
        forearmInners.push(inner);
      } else if (ax >= handAbsX) {
        handInners.push(inner);
      }
    }
  });

  const rForearm = clamp(percentile(forearmInners, 0.6, 0.024), 0.018, 0.028);
  const rHand = clamp(percentile(handInners, 0.7, 0.015), 0.013, 0.018);
  return { rForearm, rHand };
}

/**
 * Tính góc buông tay tối ưu riêng cho nhân vật VRM lúc nạp model.
 * Không làm thay đổi tư thế xương hiện có của `vrm` sau khi trả về.
 */
export function computeAvatarArmRestPose(
  vrm: VRM | null | undefined,
  options: AvatarArmRestOptions = {},
): AvatarArmRestPose {
  const minAngle = clamp(finiteOr(options.minAngle, MIN_ARM_REST_ANGLE), 0.8, 1.55);
  const maxAngle = clamp(finiteOr(options.maxAngle, MAX_ARM_REST_ANGLE), minAngle, 1.55);
  const elbowBendY = clamp(
    finiteOr(options.elbowBendRad, DEFAULT_ELBOW_BEND_RAD),
    MIN_ELBOW_BEND_RAD,
    MAX_ELBOW_BEND_RAD,
  );
  const targetClearance = clamp(
    finiteOr(options.targetClearanceMeters, DEFAULT_TARGET_CLEARANCE_M),
    0.005,
    0.05,
  );
  const includeFingers = options.includeFingers ?? true;

  const humanoid = vrm?.humanoid;
  if (
    !vrm?.scene ||
    !humanoid ||
    typeof humanoid.getNormalizedBoneNode !== 'function' ||
    typeof humanoid.getRawBoneNode !== 'function'
  ) {
    return createDefaultAvatarArmRestPose(options);
  }

  for (const boneName of REQUIRED_BONES) {
    if (!humanoid.getNormalizedBoneNode(boneName) || !humanoid.getRawBoneNode(boneName)) {
      return createDefaultAvatarArmRestPose(options);
    }
  }

  // Lưu lại tư thế gốc của các xương tay để khôi phục nguyên vẹn sau khi đo
  const savedRotations = new Map<VRMHumanBoneName, [number, number, number]>();
  for (const boneName of REQUIRED_BONES) {
    const node = humanoid.getNormalizedBoneNode(boneName);
    if (node) {
      savedRotations.set(boneName, [node.rotation.x, node.rotation.y, node.rotation.z]);
    }
  }

  const restoreBones = () => {
    for (const [boneName, rot] of savedRotations) {
      const node = humanoid.getNormalizedBoneNode(boneName);
      if (node) {
        setNodeRotation(node, rot[0], rot[1], rot[2]);
      }
    }
    humanoid.update();
    vrm.scene.updateMatrixWorld(true);
  };

  try {
    // Đưa các xương cánh tay về T-pose (0, 0, 0) để đo chuẩn biên dạng thân & cánh tay
    for (const boneName of REQUIRED_BONES) {
      const node = humanoid.getNormalizedBoneNode(boneName);
      if (node) setNodeRotation(node, 0, 0, 0);
    }
    humanoid.update();
    const toUpright = buildUprightSpaceMatrix(vrm.scene);

    const lUA = uprightPosition(humanoid.getRawBoneNode('leftUpperArm')!, toUpright);
    const lLA = uprightPosition(humanoid.getRawBoneNode('leftLowerArm')!, toUpright);
    const lH = uprightPosition(humanoid.getRawBoneNode('leftHand')!, toUpright);
    const rUA = uprightPosition(humanoid.getRawBoneNode('rightUpperArm')!, toUpright);

    const hipsRaw = humanoid.getRawBoneNode('hips');
    const hipsZ = hipsRaw ? uprightPosition(hipsRaw, toUpright).z : 0;

    const lTipRaw =
      humanoid.getRawBoneNode('leftMiddleDistal') ??
      humanoid.getRawBoneNode('leftMiddleProximal');
    const handLen = lTipRaw
      ? clamp(dist3(lH, uprightPosition(lTipRaw, toUpright)) + 0.02, 0.08, 0.16)
      : 0.11;
    const totalArmLen = dist3(lUA, lLA) + dist3(lLA, lH) + handLen;

    if (!Number.isFinite(totalArmLen) || totalArmLen < 0.15) {
      return createDefaultAvatarArmRestPose(options);
    }

    const armBonesAll = new Set<THREE.Object3D>();
    const headBones = new Set<THREE.Object3D>();
    const forearmBones = new Set<THREE.Object3D>();
    collectSubtree(humanoid.getRawBoneNode('leftUpperArm'), armBonesAll);
    collectSubtree(humanoid.getRawBoneNode('rightUpperArm'), armBonesAll);
    collectSubtree(humanoid.getRawBoneNode('leftLowerArm'), forearmBones);
    collectSubtree(humanoid.getRawBoneNode('rightLowerArm'), forearmBones);
    collectSubtree(humanoid.getRawBoneNode('head'), headBones);

    const yMin = Math.min(lUA.y, rUA.y) - totalArmLen - 0.05;
    const yMax = Math.max(lUA.y, rUA.y) + 0.02;
    const envelope = buildTorsoEnvelope(vrm, toUpright, armBonesAll, headBones, yMin, yMax);

    if (envelope.sampleCount === 0) {
      return createDefaultAvatarArmRestPose(options);
    }

    const { rForearm, rHand } = measureInnerArmRadii(
      vrm,
      toUpright,
      forearmBones,
      lUA.y,
      rUA.y,
      Math.abs(lLA.x),
      Math.abs(lH.x),
    );

    // Hơi đưa tay ra trước: cơ sở -0.06 rad, bù nhẹ nếu khớp vai lùi sau tâm hông (tối đa -0.12 rad)
    const avgShoulderZ = 0.5 * (lUA.z + rUA.z);
    const posteriorOffset = Math.max(0, hipsZ - avgShoulderZ);
    const upperArmForwardX = clamp(
      BASE_UPPER_ARM_FORWARD_X - posteriorOffset * 1.1,
      MAX_UPPER_ARM_FORWARD_X,
      BASE_UPPER_ARM_FORWARD_X,
    );

    const lUANode = humanoid.getNormalizedBoneNode('leftUpperArm')!;
    const rUANode = humanoid.getNormalizedBoneNode('rightUpperArm')!;
    const lLANode = humanoid.getNormalizedBoneNode('leftLowerArm')!;
    const rLANode = humanoid.getNormalizedBoneNode('rightLowerArm')!;
    const lHandNode = humanoid.getNormalizedBoneNode('leftHand')!;
    const rHandNode = humanoid.getNormalizedBoneNode('rightHand')!;

    const lLARaw = humanoid.getRawBoneNode('leftLowerArm')!;
    const lHandRaw = humanoid.getRawBoneNode('leftHand')!;
    const rLARaw = humanoid.getRawBoneNode('rightLowerArm')!;
    const rHandRaw = humanoid.getRawBoneNode('rightHand')!;

    const pEl: Vec3 = { x: 0, y: 0, z: 0 };
    const pHa: Vec3 = { x: 0, y: 0, z: 0 };
    const dir: Vec3 = { x: 0, y: -1, z: 0 };

    const evaluateClearance = (theta: number): { minAll: number; minHand: number } => {
      setNodeRotation(lUANode, upperArmForwardX, 0, -theta);
      setNodeRotation(rUANode, upperArmForwardX, 0, theta);
      setNodeRotation(lLANode, 0, -elbowBendY, 0);
      setNodeRotation(rLANode, 0, elbowBendY, 0);
      setNodeRotation(lHandNode, 0, 0, 0);
      setNodeRotation(rHandNode, 0, 0, 0);
      humanoid.update();
      vrm.scene.updateMatrixWorld(true);

      let minAll = Infinity;
      let minHand = Infinity;

      const sides: readonly [1 | -1, THREE.Object3D, THREE.Object3D][] = [
        [1, lLARaw, lHandRaw],
        [-1, rLARaw, rHandRaw],
      ];

      for (const [sign, elRaw, haRaw] of sides) {
        uprightPosition(elRaw, toUpright, pEl);
        uprightPosition(haRaw, toUpright, pHa);
        const dx = pHa.x - pEl.x;
        const dy = pHa.y - pEl.y;
        const dz = pHa.z - pEl.z;
        const segLen = Math.hypot(dx, dy, dz);
        if (segLen > 1e-5) {
          dir.x = dx / segLen;
          dir.y = dy / segLen;
          dir.z = dz / segLen;
        } else {
          dir.x = 0;
          dir.y = -1;
          dir.z = 0;
        }

        // 4 điểm kiểm tra dọc cẳng tay (25% → cổ tay)
        const forearmStations: readonly [number, number, number][] = [
          [0.25, rForearm, 0.014],
          [0.5, rForearm * 0.92, 0.014],
          [0.75, rForearm * 0.85, 0.013],
          [1.0, rForearm * 0.78, 0.012],
        ];
        for (const [t, radius, zRad] of forearmStations) {
          const sx = pEl.x + dx * t;
          const sy = pEl.y + dy * t;
          const sz = pEl.z + dz * t;
          const bodyX = queryTorsoExtent(envelope, sign, sy, sz, zRad);
          if (bodyX <= 0) continue;
          const clearance = sign * sx - radius - bodyX;
          if (clearance < minAll) minAll = clearance;
        }

        // 3 điểm kiểm tra dọc bàn tay → đầu ngón tay
        const handStations: readonly [number, number, number][] = [
          [0.35, rHand, 0.016],
          [0.7, rHand * 0.9, 0.014],
          [1.0, rHand * 0.8, 0.012],
        ];
        for (const [dFrac, radius, zRad] of handStations) {
          const dist = handLen * dFrac;
          const sx = pHa.x + dir.x * dist;
          const sy = pHa.y + dir.y * dist;
          const sz = pHa.z + dir.z * dist;
          const bodyX = queryTorsoExtent(envelope, sign, sy, sz, zRad);
          if (bodyX <= 0) continue;
          const clearance = sign * sx - radius - bodyX;
          if (clearance < minAll) minAll = clearance;
          if (clearance < minHand) minHand = clearance;
        }
      }

      return { minAll, minHand };
    };

    // Tìm nhị phân góc lớn nhất trong [minAngle, maxAngle] giữ khoảng hở >= targetClearance
    let bestTheta = minAngle;
    let clampedLow = false;
    let clampedHigh = false;

    const atMin = evaluateClearance(minAngle);
    if (!Number.isFinite(atMin.minAll)) {
      return createDefaultAvatarArmRestPose(options);
    }

    if (atMin.minAll < targetClearance) {
      bestTheta = minAngle;
      clampedLow = true;
    } else {
      const atMax = evaluateClearance(maxAngle);
      if (atMax.minAll >= targetClearance) {
        bestTheta = maxAngle;
        clampedHigh = true;
      } else {
        let lo = minAngle;
        let hi = maxAngle;
        for (let step = 0; step < BINARY_SEARCH_STEPS; step++) {
          const mid = (lo + hi) * 0.5;
          const probe = evaluateClearance(mid);
          if (probe.minAll >= targetClearance) {
            lo = mid;
            bestTheta = mid;
          } else {
            hi = mid;
          }
        }
      }
    }

    const finalEval = evaluateClearance(bestTheta);
    const minClearanceMeters = Number.isFinite(finalEval.minAll) ? finalEval.minAll : targetClearance;
    const handClearanceMeters = Number.isFinite(finalEval.minHand)
      ? finalEval.minHand
      : minClearanceMeters;

    // Nếu vùng đùi phía dưới hông thon hơn (bàn tay còn dư >= 2,5 cm), thả cổ tay nhẹ vào trong
    // để bàn tay buông thẳng tự nhiên cạnh đùi mà vẫn giữ khoảng hở an toàn.
    const handInwardZ =
      handClearanceMeters >= 0.025
        ? -Math.min(0.08, (handClearanceMeters - 0.02) * 1.4)
        : 0;

    return buildPoseObject({
      armDownAngle: bestTheta,
      upperArmForwardX,
      elbowBendY,
      handInwardZ,
      includeFingers,
      minClearanceMeters,
      handClearanceMeters,
      clampedLow,
      clampedHigh,
      fallbackUsed: false,
    });
  } finally {
    restoreBones();
  }
}

/**
 * Tạo đoạn `Pose` phần tay + bàn tay + 30 ngón tay cho tư thế đứng yên (`poseIdle`)
 * từ kết quả `AvatarArmRestPose` đã tính lúc nạp model.
 */
export function buildIdleArmRestOverlay(
  rest: AvatarArmRestPose,
  armIdleSwayX = 0,
): Record<string, ArmRestEuler3> {
  const safeSway = Number.isFinite(armIdleSwayX) ? armIdleSwayX : 0;
  return {
    ...rest.fingers,
    leftUpperArm: [rest.upperArmForwardX + safeSway, 0, rest.leftUpperArmZ],
    rightUpperArm: [rest.upperArmForwardX - safeSway, 0, rest.rightUpperArmZ],
    leftLowerArm: rest.leftLowerArm,
    rightLowerArm: rest.rightLowerArm,
    leftHand: rest.leftHand,
    rightHand: rest.rightHand,
  };
}

/**
 * Tính góc cánh tay tương đối so với góc buông tay riêng của nhân vật
 * (dùng cho các tư thế đi/chạy/nói/vẫy ở bước nối vào `useAvatarAnimation.ts`).
 * `liftRad > 0` nâng tay rời thân (giảm độ lớn góc buông).
 */
export function relativeArmDownZ(
  rest: Pick<AvatarArmRestPose, 'armDownAngle'>,
  side: 'left' | 'right',
  liftRad = 0,
): number {
  const base = Number.isFinite(rest.armDownAngle) ? rest.armDownAngle : DEFAULT_ARM_REST_ANGLE;
  const safeLift = Number.isFinite(liftRad) ? liftRad : 0;
  const magnitude = base - safeLift;
  return side === 'left' ? -magnitude : magnitude;
}
