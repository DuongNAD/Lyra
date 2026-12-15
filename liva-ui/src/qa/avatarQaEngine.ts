/**
 * avatarQaEngine.ts — Động cơ kiểm định avatar bằng số ở 30 Hz (KA22)
 * ===================================================================
 * Bước từng khung hình ở 30 Hz trên bộ xương chuẩn hoá VRM 1.0 (nạp từ `.vrm` thật
 * hoặc `SyntheticVrmRig`) × bộ 33 clip `.vrma` Lyra, tích hợp trực tiếp các lớp vận hành thật:
 *   - Chuyển clip mềm `K210` (`createCrossfadeTracker` + `createAvatarAliveLayer`);
 *   - Lớp sống `KA6` (`createIdleLifeLayer`: thở 4 pha + đổi tư thế đứng);
 *   - Chớp mắt & biểu cảm `K212`/`K218` (`createNaturalBlinkController`, `BlinkReopenTracker`,
 *     `blendVrmaExpressions`, `resolveVrmaLookAt`);
 *   - Khẩu hình `rms` & `phoneme` (`applyPhonemeVisemeToBands`, `TimelineQueue` với đoạn mẫu cố định);
 *   - Lò xo tóc & váy `VRMC_springBone-1.0` ở bước cố định 1/60 s (`VrmSpringSolver`, K211);
 *   - Micro-sway đầu dùng trực tiếp `simplex2D` (`openSimplexNoise.ts`) để bắt hồi quy `#274`.
 *
 * Thuần TypeScript + Three.js math — không gọi `fs`, không gọi `console`.
 */

import * as THREE from 'three';
import {
  AVATAR_QA_THRESHOLDS,
  INTENTIONAL_CONTACT_CLIPS,
  INTENTIONAL_EYES_CLOSED_CLIPS,
  NON_STANDING_CLIP_KEYS,
  QA_CHECK_DEFINITIONS,
  QA_CHECK_IDS,
  REQUIRED_CORE_HUMANOID_BONES,
  type AvatarQaReport,
  type QaCalibrationCaseResult,
  type QaCalibrationReport,
  type QaCheckId,
  type QaCheckResult,
  type QaClipReport,
  type QaIssue,
  type QaModelReport,
  type QaStatus,
} from './avatarQaThresholds';
import {
  VRM_BONE_PARENT_MAP,
  type LoadedVrmaClip,
  type VrmaQuatTrack,
  type VrmaScalarTrack,
  type VrmaVec3Track,
  type VrmRigData,
} from './glbRigLoader';
import { VrmSpringSolver, type BoneWorldTransform } from './vrmSpringSolver';
import { simplex2D as mainSimplex2D } from '../utils/openSimplexNoise';
import {
  CROSSFADE_DURATION_S,
  createAvatarAliveLayer,
  createCrossfadeTracker,
  type ContactMaskPreset,
} from '../utils/avatarMotionSoftener';
import { resolveClipCrossfadeSeconds } from '../utils/avatarAnimationRegistry';
import { createAvatarIdleLifeLayer, IDLE_LIFE_BONES } from '../utils/avatarIdleLifeLayer';
import {
  blendVrmaExpressions,
  createNaturalBlinkController,
  LIP_SYNC_EXPRESSIONS,
  type LipSyncExpressionName,
} from '../utils/avatarVrmaChannels';
import { BlinkReopenTracker } from '../utils/blinkReopenTracker';
import {
  applyPhonemeVisemeToBands,
  DEFAULT_VISEME_ANTICIPATION_MS,
  TimelineQueue,
} from '../utils/phonemeLipSync';
import type { VisemeCue } from '../utils/speakerFrame';

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

/** Thứ tự duyệt xương từ gốc đến ngọn để tính biến đổi thế giới chính xác trong 1 lượt. */
const TOPOLOGICAL_BONES: readonly string[] = Object.freeze([
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'head',
  'leftEye',
  'rightEye',
  'jaw',
  'leftShoulder',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightShoulder',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'leftToes',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
  'rightToes',
]);

const QA_GRADIENTS_2D: readonly number[] = Object.freeze([
  5, 2, 2, 5, -5, 2, -2, 5,
  5, -2, 2, -5, -5, -2, -2, -5,
]);

function buildQaPerm(seed: number): Int16Array {
  const perm = new Int16Array(256);
  const source = new Int16Array(256);
  for (let i = 0; i < 256; i += 1) source[i] = i;
  let s = Math.trunc(seed * 6364136223 + 1442695040);
  for (let i = 255; i >= 0; i -= 1) {
    s = (s * 25214903917 + 11) & 0xffffffffffff;
    let r = (s + 31) % (i + 1);
    if (r < 0) r += i + 1;
    perm[i] = source[r];
    source[r] = source[i];
  }
  return perm;
}

const QA_PERM = buildQaPerm(42);

function qaExtrapolate(xsb: number, ysb: number, dx: number, dy: number): number {
  const idx = (QA_PERM[(QA_PERM[xsb & 0xff] + ysb) & 0xff] % 8) * 2;
  return QA_GRADIENTS_2D[idx] * dx + QA_GRADIENTS_2D[idx + 1] * dy;
}

/**
 * Bản sao nguyên trạng `openSimplexNoise.ts#simplex2D` TRƯỚC PR #274
 * (hoán đổi STRETCH/SQUISH, thiếu đỉnh phụ ở biên tam giác, chia 6 thay vì 47 -> biên độ ~±7 và giật bậc 0).
 * Giữ độc lập để phép đối chứng (a) bền vững ngay cả sau khi PR #274 đã gộp vào `main`.
 */
export function simplex2DBuggyPrePr274(x: number, y: number): number {
  const BUGGY_STRETCH = (Math.sqrt(3) - 1) / 2;
  const BUGGY_SQUISH = (1 / Math.sqrt(3) - 1) / 2;
  const stretchOffset = (x + y) * BUGGY_STRETCH;
  const xs = x + stretchOffset;
  const ys = y + stretchOffset;
  const xsb = Math.floor(xs);
  const ysb = Math.floor(ys);
  const squishOffset = (xsb + ysb) * BUGGY_SQUISH;
  const dx0 = x - (xsb + squishOffset);
  const dy0 = y - (ysb + squishOffset);
  const xins = xs - xsb;
  const yins = ys - ysb;

  let value = 0;
  const attn0 = 2 - dx0 * dx0 - dy0 * dy0;
  if (attn0 > 0) {
    const attn0sq = attn0 * attn0;
    value += attn0sq * attn0sq * qaExtrapolate(xsb, ysb, dx0, dy0);
  }
  if (xins + yins <= 1) {
    const dx1 = dx0 - 1 - BUGGY_SQUISH;
    const dy1 = dy0 - BUGGY_SQUISH;
    const attn1 = 2 - dx1 * dx1 - dy1 * dy1;
    if (attn1 > 0) {
      const attn1sq = attn1 * attn1;
      value += attn1sq * attn1sq * qaExtrapolate(xsb + 1, ysb, dx1, dy1);
    }
    const dx2 = dx0 - BUGGY_SQUISH;
    const dy2 = dy0 - 1 - BUGGY_SQUISH;
    const attn2 = 2 - dx2 * dx2 - dy2 * dy2;
    if (attn2 > 0) {
      const attn2sq = attn2 * attn2;
      value += attn2sq * attn2sq * qaExtrapolate(xsb, ysb + 1, dx2, dy2);
    }
  } else {
    const dx1 = dx0 - 1 - 2 * BUGGY_SQUISH;
    const dy1 = dy0 - 1 - 2 * BUGGY_SQUISH;
    const attn1 = 2 - dx1 * dx1 - dy1 * dy1;
    if (attn1 > 0) {
      const attn1sq = attn1 * attn1;
      value += attn1sq * attn1sq * qaExtrapolate(xsb + 1, ysb + 1, dx1, dy1);
    }
    const dx2 = dx0 - BUGGY_SQUISH;
    const dy2 = dy0 - 1 - BUGGY_SQUISH;
    const attn2 = 2 - dx2 * dx2 - dy2 * dy2;
    if (attn2 > 0) {
      const attn2sq = attn2 * attn2;
      value += attn2sq * attn2sq * qaExtrapolate(xsb, ysb + 1, dx2, dy2);
    }
    const dx3 = dx0 - 1 - BUGGY_SQUISH;
    const dy3 = dy0 - BUGGY_SQUISH;
    const attn3 = 2 - dx3 * dx3 - dy3 * dy3;
    if (attn3 > 0) {
      const attn3sq = attn3 * attn3;
      value += attn3sq * attn3sq * qaExtrapolate(xsb + 1, ysb, dx3, dy3);
    }
  }
  return value / 6;
}

/**
 * Bản sửa OpenSimplex 2D chuẩn của PR #274 (chia NORM_2D = 47, đủ đỉnh phụ, liên tục C¹ trong [-1, 1]).
 * Chỉ dùng làm hàm đối chứng trong phép hiệu chuẩn (a) của KA22 — không thay thế `openSimplexNoise.ts`.
 */
export function simplex2DFixedPr274(x: number, y: number): number {
  const STRETCH_2D = (1 / Math.sqrt(3) - 1) / 2; // OpenSimplex stretch (-0.2113248654)
  const SQUISH_2D = (Math.sqrt(3) - 1) / 2; // OpenSimplex squish (+0.3660254038)
  const NORM_2D = 47;

  const extrapolate = qaExtrapolate;

  const stretchOffset = (x + y) * STRETCH_2D;
  const xs = x + stretchOffset;
  const ys = y + stretchOffset;
  let xsb = Math.floor(xs);
  let ysb = Math.floor(ys);
  const squishOffset = (xsb + ysb) * SQUISH_2D;
  let dx0 = x - (xsb + squishOffset);
  let dy0 = y - (ysb + squishOffset);
  const xins = xs - xsb;
  const yins = ys - ysb;
  const inSum = xins + yins;

  let value = 0;

  // (1,0) và (0,1) luôn tham gia
  const dx1 = dx0 - 1 - SQUISH_2D;
  const dy1 = dy0 - SQUISH_2D;
  let attn1 = 2 - dx1 * dx1 - dy1 * dy1;
  if (attn1 > 0) {
    attn1 *= attn1;
    value += attn1 * attn1 * extrapolate(xsb + 1, ysb, dx1, dy1);
  }
  const dx2 = dx0 - SQUISH_2D;
  const dy2 = dy0 - 1 - SQUISH_2D;
  let attn2 = 2 - dx2 * dx2 - dy2 * dy2;
  if (attn2 > 0) {
    attn2 *= attn2;
    value += attn2 * attn2 * extrapolate(xsb, ysb + 1, dx2, dy2);
  }

  let xsvExt: number;
  let ysvExt: number;
  let dxExt: number;
  let dyExt: number;

  if (inSum <= 1) {
    const zins = 1 - inSum;
    if (zins > xins || zins > yins) {
      if (xins > yins) {
        xsvExt = xsb + 1;
        ysvExt = ysb - 1;
        dxExt = dx0 - 1;
        dyExt = dy0 + 1;
      } else {
        xsvExt = xsb - 1;
        ysvExt = ysb + 1;
        dxExt = dx0 + 1;
        dyExt = dy0 - 1;
      }
    } else {
      xsvExt = xsb + 1;
      ysvExt = ysb + 1;
      dxExt = dx0 - 1 - 2 * SQUISH_2D;
      dyExt = dy0 - 1 - 2 * SQUISH_2D;
    }
  } else {
    const zins = 2 - inSum;
    if (zins < xins || zins < yins) {
      if (xins > yins) {
        xsvExt = xsb + 2;
        ysvExt = ysb;
        dxExt = dx0 - 2 - 2 * SQUISH_2D;
        dyExt = dy0 - 2 * SQUISH_2D;
      } else {
        xsvExt = xsb;
        ysvExt = ysb + 2;
        dxExt = dx0 - 2 * SQUISH_2D;
        dyExt = dy0 - 2 - 2 * SQUISH_2D;
      }
    } else {
      dxExt = dx0;
      dyExt = dy0;
      xsvExt = xsb;
      ysvExt = ysb;
    }
    xsb += 1;
    ysb += 1;
    dx0 = dx0 - 1 - 2 * SQUISH_2D;
    dy0 = dy0 - 1 - 2 * SQUISH_2D;
  }

  let attn0 = 2 - dx0 * dx0 - dy0 * dy0;
  if (attn0 > 0) {
    attn0 *= attn0;
    value += attn0 * attn0 * extrapolate(xsb, ysb, dx0, dy0);
  }
  let attnExt = 2 - dxExt * dxExt - dyExt * dyExt;
  if (attnExt > 0) {
    attnExt *= attnExt;
    value += attnExt * attnExt * extrapolate(xsvExt, ysvExt, dxExt, dyExt);
  }
  return value / NORM_2D;
}

/** Bộ gây lỗi giả có chủ đích dùng cho phép hiệu chuẩn (b). */
export interface FaultInjectionConfig {
  readonly injectNanBone?: string;
  readonly injectElbowDeg?: number;
  readonly injectSelfPenetration?: boolean;
  readonly injectFootFloatM?: number;
  readonly injectTransitionJumpDeg?: number;
  readonly injectSpringStretchFactor?: number;
  readonly injectMouthSumScale?: number;
  readonly injectStuckBlink?: boolean;
  readonly injectMissingBone?: string;
}

export interface EvaluateClipOptions {
  readonly sampleRateHz?: number;
  /** Hàm nhiễu OpenSimplex 2D cho micro-sway đầu (mặc định dùng trực tiếp `openSimplexNoise.ts#simplex2D`). */
  readonly noiseFn?: (x: number, y: number) => number;
  readonly faultInjection?: FaultInjectionConfig;
}

function worstStatus(a: QaStatus, b: QaStatus): QaStatus {
  const rank: Record<QaStatus, number> = { skip: 0, pass: 1, warn: 2, fail: 3 };
  return rank[a] >= rank[b] ? a : b;
}

function findKeyframeInterval(times: readonly number[], t: number): { i0: number; i1: number; alpha: number } {
  const n = times.length;
  if (n <= 1 || t <= times[0]) return { i0: 0, i1: 0, alpha: 0 };
  if (t >= times[n - 1]) return { i0: n - 1, i1: n - 1, alpha: 0 };
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const span = times[hi] - times[lo];
  const alpha = span > 1e-9 ? (t - times[lo]) / span : 0;
  return { i0: lo, i1: hi, alpha };
}

function sampleQuatTrack(track: VrmaQuatTrack, t: number, out: THREE.Quaternion): THREE.Quaternion {
  const { i0, i1, alpha } = findKeyframeInterval(track.times, t);
  const q0 = new THREE.Quaternion(
    track.values[i0 * 4],
    track.values[i0 * 4 + 1],
    track.values[i0 * 4 + 2],
    track.values[i0 * 4 + 3],
  );
  if (i0 === i1 || alpha <= 0) {
    return out.copy(q0);
  }
  const q1 = new THREE.Quaternion(
    track.values[i1 * 4],
    track.values[i1 * 4 + 1],
    track.values[i1 * 4 + 2],
    track.values[i1 * 4 + 3],
  );
  return out.copy(q0).slerp(q1, alpha);
}

function sampleVec3Track(track: VrmaVec3Track, t: number, out: THREE.Vector3): THREE.Vector3 {
  const { i0, i1, alpha } = findKeyframeInterval(track.times, t);
  const x0 = track.values[i0 * 3];
  const y0 = track.values[i0 * 3 + 1];
  const z0 = track.values[i0 * 3 + 2];
  if (i0 === i1 || alpha <= 0) {
    return out.set(x0, y0, z0);
  }
  return out.set(
    x0 + (track.values[i1 * 3] - x0) * alpha,
    y0 + (track.values[i1 * 3 + 1] - y0) * alpha,
    z0 + (track.values[i1 * 3 + 2] - z0) * alpha,
  );
}

function sampleScalarTrack(track: VrmaScalarTrack, t: number): number {
  const { i0, i1, alpha } = findKeyframeInterval(track.times, t);
  const v0 = track.values[i0];
  if (i0 === i1 || alpha <= 0) return v0;
  return v0 + (track.values[i1] - v0) * alpha;
}

function quatAngleDeg(a: THREE.Quaternion, b: THREE.Quaternion): number {
  const dot = Math.min(1, Math.max(-1, Math.abs(a.dot(b))));
  return 2 * Math.acos(dot) * RAD_TO_DEG;
}

/** Khoảng cách ngắn nhất giữa hai đoạn thẳng 3D AB và CD (Ericson, Real-Time Collision Detection §5.1.9). */
export function segmentToSegmentDistance(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): number {
  const d1 = new THREE.Vector3().subVectors(q1, p1);
  const d2 = new THREE.Vector3().subVectors(q2, p2);
  const r = new THREE.Vector3().subVectors(p1, p2);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  const eps = 1e-10;

  let s = 0;
  let t = 0;
  if (a <= eps && e <= eps) {
    return p1.distanceTo(p2);
  }
  if (a <= eps) {
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1.dot(r);
    if (e <= eps) {
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const c1 = new THREE.Vector3().copy(p1).addScaledVector(d1, s);
  const c2 = new THREE.Vector3().copy(p2).addScaledVector(d2, t);
  return c1.distanceTo(c2);
}

/** Tính tỉ số năng lượng tần cao (`f >= cutoffHz`) trên phổ DFT của tín hiệu vận tốc góc 1D (30 Hz). */
export function computeHighFrequencyEnergyRatio(
  series: readonly number[],
  sampleRateHz: number,
  cutoffHz: number,
): number {
  const n = series.length;
  if (n < 8) return 0;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += series[i];
  mean /= n;

  let totalPower = 0;
  let highPower = 0;
  const maxK = Math.floor(n / 2);
  const twoPiOverN = (2 * Math.PI) / n;

  for (let k = 1; k <= maxK; k += 1) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i += 1) {
      const x = series[i] - mean;
      const angle = twoPiOverN * k * i;
      re += x * Math.cos(angle);
      im -= x * Math.sin(angle);
    }
    const power = re * re + im * im;
    totalPower += power;
    const freqHz = (k * sampleRateHz) / n;
    if (freqHz >= cutoffHz) {
      highPower += power;
    }
  }
  if (totalPower <= 1e-12) return 0;
  return highPower / totalPower;
}

/** Đoạn thoại mẫu cố định 3 s cho mục kiểm khẩu hình (`rms` & `phoneme`: âm mở, âm khép môi `/m,b,p/`, khoảng lặng). */
const SAMPLE_VISEME_CUES: readonly VisemeCue[] = Object.freeze([
  { tMs: 0, v: 'nil' }, // /m/ mở đầu "Mình..."
  { tMs: 200, v: 'aa' },
  { tMs: 450, v: 'ih' },
  { tMs: 700, v: 'nil' }, // /b/ khép môi
  { tMs: 900, v: 'ou' },
  { tMs: 1200, v: 'ee' },
  { tMs: 1500, v: 'oh' },
  { tMs: 1850, v: 'nil' }, // khoảng lặng mệnh đề
  { tMs: 2250, v: 'aa' },
  { tMs: 2600, v: 'nil' }, // kết câu im lặng
]);

function sampleSpeechRmsBands(tSec: number): { bands: number[]; isSilent: boolean } {
  const localT = tSec % 3.0;
  // Khoảng lặng 1.40..1.48 s (ngừng hơi ngắn giữa nguyên âm để kiểm lỗi sàn +0,25 KA13),
  // 1.85..2.20 s và 2.60..3.00 s
  if (
    (localT >= 1.4 && localT < 1.48) ||
    (localT >= 1.85 && localT < 2.2) ||
    localT >= 2.6
  ) {
    return { bands: [0, 0, 0, 0, 0], isSilent: true };
  }
  // Giả lập năng lượng 5 dải tần vừa phải (giống biên độ thực tế từ analyser)
  const env = 0.35 + 0.25 * Math.sin(localT * 9.5);
  return {
    bands: [
      Math.max(0, env * 0.65), // aa
      Math.max(0, env * 0.28), // ih
      Math.max(0, env * 0.22), // ou
      Math.max(0, env * 0.18), // ee
      Math.max(0, env * 0.16), // oh
    ],
    isSilent: false,
  };
}

function buildWorldTransforms(
  rig: VrmRigData,
  localQuats: ReadonlyMap<string, THREE.Quaternion>,
  hipsWorldPos: THREE.Vector3,
): Map<string, BoneWorldTransform> {
  const world = new Map<string, BoneWorldTransform>();
  const localOffset = new THREE.Vector3();

  for (const bone of TOPOLOGICAL_BONES) {
    const restPos = rig.boneRestWorldPos[bone];
    if (!restPos) continue;
    const localQ = localQuats.get(bone) ?? new THREE.Quaternion();

    if (bone === 'hips') {
      world.set(bone, {
        position: hipsWorldPos.clone(),
        quaternion: localQ.clone(),
      });
      continue;
    }

    let parentName = VRM_BONE_PARENT_MAP[bone] ?? null;
    while (parentName !== null && !world.has(parentName)) {
      parentName = VRM_BONE_PARENT_MAP[parentName] ?? null;
    }
    const parentWorld = parentName ? world.get(parentName) : undefined;
    const parentRest = parentName ? rig.boneRestWorldPos[parentName] : undefined;

    if (!parentWorld || !parentRest) {
      world.set(bone, {
        position: new THREE.Vector3(restPos[0], restPos[1], restPos[2]),
        quaternion: localQ.clone(),
      });
      continue;
    }

    localOffset.set(
      restPos[0] - parentRest[0],
      restPos[1] - parentRest[1],
      restPos[2] - parentRest[2],
    );
    const pos = localOffset
      .clone()
      .applyQuaternion(parentWorld.quaternion)
      .add(parentWorld.position);
    const quat = parentWorld.quaternion.clone().multiply(localQ);
    world.set(bone, { position: pos, quaternion: quat });
  }
  return world;
}

function pushCappedIssue(issues: QaIssue[], issue: QaIssue, limit = 12): void {
  if (issues.length < limit) {
    issues.push(issue);
  }
}

/**
 * Đánh giá đầy đủ 8 mục kiểm bằng số ở 30 Hz cho một cặp `(rig, clip)` (kèm chuyển tiếp từ `idleClip`).
 */
export function evaluateClipOnRig(
  rig: VrmRigData,
  clip: LoadedVrmaClip,
  idleClip: LoadedVrmaClip | null,
  options: EvaluateClipOptions = {},
): QaClipReport {
  const fps = options.sampleRateHz ?? AVATAR_QA_THRESHOLDS.sampleRateHz;
  const dt = 1 / fps;
  const noiseFn = options.noiseFn ?? mainSimplex2D;
  const fault = options.faultInjection;

  const issuesByCheck: Record<QaCheckId, QaIssue[]> = {
    nan_inf_bounds: [],
    joint_limits: [],
    self_penetration: [],
    foot_contact_skate: [],
    jitter_transition: [],
    spring_bones: [],
    face_lip_blink_lookat: [],
    coverage_loop: [],
  };

  // ── Mục 8: Kiểm phủ xương, độ dài và độ khớp vòng lặp ──
  const covThresh = AVATAR_QA_THRESHOLDS.coverage;
  let peakCoverageVal = 0;

  if (!Number.isFinite(clip.durationS) || clip.durationS < covThresh.minDurationS || clip.durationS > covThresh.maxDurationS) {
    peakCoverageVal = Math.max(peakCoverageVal, clip.durationS);
    pushCappedIssue(issuesByCheck.coverage_loop, {
      checkId: 'coverage_loop',
      severity: 'fail',
      timeS: 0,
      bone: 'clip',
      metric: 'durationS',
      value: Number(clip.durationS.toFixed(3)),
      unit: 's',
      threshold: covThresh.minDurationS,
      message: `Độ dài clip ${clip.durationS.toFixed(2)} s nằm ngoài khoảng hợp lý [${covThresh.minDurationS}, ${covThresh.maxDurationS}] s`,
      classification: 'clip_defect',
      source: QA_CHECK_DEFINITIONS.coverage_loop.source,
    });
  }

  for (const coreBone of REQUIRED_CORE_HUMANOID_BONES) {
    const missingFromRig = !rig.boneRestWorldPos[coreBone];
    const missingInjected = fault?.injectMissingBone === coreBone;
    const missingFromClip = !clip.boneRotations[coreBone];
    if (missingFromRig || missingInjected) {
      pushCappedIssue(issuesByCheck.coverage_loop, {
        checkId: 'coverage_loop',
        severity: 'fail',
        timeS: 0,
        bone: coreBone,
        metric: 'missing_bone',
        value: 1,
        unit: 'bone',
        threshold: 0,
        message: missingInjected
          ? `Thiếu xương cốt lõi "${coreBone}" (lỗi giả hiệu chuẩn)`
          : `Model "${rig.label}" thiếu xương cốt lõi "${coreBone}"`,
        classification: missingInjected ? 'injected_fault' : 'clip_defect',
        source: QA_CHECK_DEFINITIONS.coverage_loop.source,
      });
    } else if (missingFromClip && clip.key !== 'idle_breathe' && coreBone === 'hips') {
      pushCappedIssue(issuesByCheck.coverage_loop, {
        checkId: 'coverage_loop',
        severity: 'warn',
        timeS: 0,
        bone: coreBone,
        metric: 'clip_missing_track',
        value: 1,
        unit: 'track',
        threshold: 0,
        message: `Clip "${clip.key}" không có track rotation cho xương "${coreBone}"`,
        classification: 'advisory_note',
        source: QA_CHECK_DEFINITIONS.coverage_loop.source,
      });
    }
  }

  // Kiểm khớp vòng lặp cho clip `loop: true`
  if (clip.loop && clip.durationS > 0.05) {
    const qStart = new THREE.Quaternion();
    const qEnd = new THREE.Quaternion();
    let maxLoopAngle = 0;
    let worstLoopBone = 'hips';
    for (const [bName, track] of Object.entries(clip.boneRotations)) {
      if (track.times.length < 2) continue;
      sampleQuatTrack(track, 0, qStart);
      sampleQuatTrack(track, clip.durationS, qEnd);
      const ang = quatAngleDeg(qStart, qEnd);
      if (ang > maxLoopAngle) {
        maxLoopAngle = ang;
        worstLoopBone = bName;
      }
    }
    peakCoverageVal = Math.max(peakCoverageVal, maxLoopAngle);
    if (maxLoopAngle > covThresh.loopAngleFailDeg) {
      pushCappedIssue(issuesByCheck.coverage_loop, {
        checkId: 'coverage_loop',
        severity: 'fail',
        timeS: Number(clip.durationS.toFixed(3)),
        bone: worstLoopBone,
        metric: 'loop_end_angle_deg',
        value: Number(maxLoopAngle.toFixed(2)),
        unit: '°',
        threshold: covThresh.loopAngleFailDeg,
        message: `Clip lặp "${clip.key}" lệch góc khung đầu/cuối ${maxLoopAngle.toFixed(1)}° ở ${worstLoopBone}`,
        classification: 'clip_defect',
        source: QA_CHECK_DEFINITIONS.coverage_loop.source,
      });
    } else if (maxLoopAngle > covThresh.loopAngleWarnDeg) {
      pushCappedIssue(issuesByCheck.coverage_loop, {
        checkId: 'coverage_loop',
        severity: 'warn',
        timeS: Number(clip.durationS.toFixed(3)),
        bone: worstLoopBone,
        metric: 'loop_end_angle_deg',
        value: Number(maxLoopAngle.toFixed(2)),
        unit: '°',
        threshold: covThresh.loopAngleWarnDeg,
        message: `Clip lặp "${clip.key}" lệch nhẹ đầu/cuối ${maxLoopAngle.toFixed(1)}° ở ${worstLoopBone}`,
        classification: 'advisory_note',
        source: QA_CHECK_DEFINITIONS.coverage_loop.source,
      });
    }

    if (clip.hipsTranslation && clip.hipsTranslation.times.length >= 2) {
      const p0 = sampleVec3Track(clip.hipsTranslation, 0, new THREE.Vector3());
      const p1 = sampleVec3Track(clip.hipsTranslation, clip.durationS, new THREE.Vector3());
      const scaleY = rig.restHipsY / Math.max(1e-4, clip.restHipsY);
      const hDiff = p0.distanceTo(p1) * scaleY;
      if (hDiff > covThresh.loopHipsFailM) {
        pushCappedIssue(issuesByCheck.coverage_loop, {
          checkId: 'coverage_loop',
          severity: 'fail',
          timeS: Number(clip.durationS.toFixed(3)),
          bone: 'hips',
          metric: 'loop_hips_gap_m',
          value: Number(hDiff.toFixed(4)),
          unit: 'm',
          threshold: covThresh.loopHipsFailM,
          message: `Clip lặp "${clip.key}" lệch hông đầu/cuối ${(hDiff * 100).toFixed(2)} cm`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.coverage_loop.source,
        });
      }
    }
  }

  // ── Thiết lập mô phỏng 30 Hz: nối idle_breathe (0.4 s) -> crossfade K210/KA26 -> clip -> crossfade ra ──
  // Dùng đúng thời lượng crossfade theo từng clip trong `avatar-animations.json` (giống `useAvatarAnimation.ts`).
  const { fadeInS, fadeOutS } = resolveClipCrossfadeSeconds(
    clip.key,
    CROSSFADE_DURATION_S.gestureIn,
    CROSSFADE_DURATION_S.gestureOut,
  );
  const preIdleS = idleClip && idleClip.key !== clip.key ? 0.4 : 0;
  const playDurationS = Math.max(1.5, Math.min(clip.durationS, 8.0));
  const postIdleS = idleClip && idleClip.key !== clip.key ? Math.max(0.6, fadeOutS + 0.1) : 0;
  // Bảo đảm tối thiểu 4,5 s để luôn bao trọn ít nhất 1 chu kỳ chớp mắt K212 (initialDelay 0,9 s + 2,2–5,5 s)
  const totalSimS = Math.max(4.5, preIdleS + playDurationS + postIdleS);
  const totalFrames = Math.ceil(totalSimS * fps);

  const crossfade = createCrossfadeTracker(fadeInS);
  const contactPreset: ContactMaskPreset =
    INTENTIONAL_CONTACT_CLIPS[clip.key] === 'chin'
      ? 'chin'
      : INTENTIONAL_CONTACT_CLIPS[clip.key] === 'hips'
        ? 'hips'
        : 'none';
  const aliveLayer = createAvatarAliveLayer({
    rng: () => 0.42,
    contactPreset,
  });
  const idleLifeLayer = createAvatarIdleLifeLayer({ rng: () => 0.37 });
  const naturalBlink = createNaturalBlinkController({ initialDelayS: 0.7 });
  const blinkTracker = new BlinkReopenTracker();
  const timelineQueue = new TimelineQueue();
  timelineQueue.setPending([...SAMPLE_VISEME_CUES]);
  timelineQueue.noteChunkScheduled(0, totalSimS + 1.0);
  const springSolver = new VrmSpringSolver(rig);

  const isStandingClip = !NON_STANDING_CLIP_KEYS.has(clip.key);
  const hipsRestPos = new THREE.Vector3(
    rig.boneRestWorldPos.hips?.[0] ?? 0,
    rig.boneRestWorldPos.hips?.[1] ?? rig.restHipsY,
    rig.boneRestWorldPos.hips?.[2] ?? 0,
  );
  const scaleHipsClip = rig.restHipsY / Math.max(1e-4, clip.restHipsY);
  const scaleHipsIdle = idleClip ? rig.restHipsY / Math.max(1e-4, idleClip.restHipsY) : 1;

  // Các biến thống kê đỉnh cho 8 mục kiểm
  let peakNonFiniteOrBound = 0;
  let peakJointViolationDeg = 0;
  let peakPenetrationM = 0;
  let peakFootMetricCm = 0;
  let peakJitterDeg = 0;
  let peakSpringMetricPct = 0;
  let peakFaceMouthSum = 0;

  // Chuỗi góc nhiễu đầu (dùng trực tiếp `noiseFn` như `avatarWorker.ts` trước/sau #274)
  const headNoiseYawStepsDeg: number[] = [];
  let prevHeadNoiseYawRad = 0;
  let prevHeadNoisePitchRad = 0;
  let maxHeadNoiseStepDeg = 0;
  let maxHeadNoiseStepTimeS = 0;

  let prevBoneQuats: Map<string, THREE.Quaternion> | null = null;
  let prevLeftFootPos: THREE.Vector3 | null = null;
  let prevRightFootPos: THREE.Vector3 | null = null;
  let leftFootPlantedAnchor: THREE.Vector3 | null = null;
  let rightFootPlantedAnchor: THREE.Vector3 | null = null;

  let inTransitionIn = false;
  let inTransitionOut = false;
  let transitionInStartS = Number.POSITIVE_INFINITY;
  let transitionOutStartS = Number.POSITIVE_INFINITY;

  const qClip = new THREE.Quaternion();
  const qIdle = new THREE.Quaternion();
  const qEulerDelta = new THREE.Quaternion();
  const eulerTmp = new THREE.Euler(0, 0, 0, 'XYZ');
  const vClipHips = new THREE.Vector3();
  const vIdleHips = new THREE.Vector3();
  const uLeftArm = new THREE.Vector3(1, 0, 0);
  const uRightArm = new THREE.Vector3(-1, 0, 0);
  const uLegDown = new THREE.Vector3(0, -1, 0);
  const vRotated = new THREE.Vector3();

  const H = rig.restHeightM;
  const rTorso = H * AVATAR_QA_THRESHOLDS.penetration.torsoRadiusRatio;
  const rHead = H * AVATAR_QA_THRESHOLDS.penetration.headRadiusRatio;
  const rForearm = H * AVATAR_QA_THRESHOLDS.penetration.forearmRadiusRatio;
  const rHand = H * AVATAR_QA_THRESHOLDS.penetration.handRadiusRatio;
  const rThigh = H * AVATAR_QA_THRESHOLDS.penetration.thighRadiusRatio;

  for (let frame = 0; frame <= totalFrames; frame += 1) {
    const t = frame * dt;

    // 1. Điều khiển chuyển clip K210 (idle -> clip -> idle)
    let blendClipWeight = 1;
    let clipLocalT = t;
    if (preIdleS > 0 && idleClip) {
      if (t < preIdleS) {
        blendClipWeight = 0;
        clipLocalT = 0;
      } else if (t < preIdleS + playDurationS) {
        if (!inTransitionIn) {
          inTransitionIn = true;
          transitionInStartS = t;
          crossfade.start(fadeInS);
        }
        blendClipWeight = crossfade.advance(dt);
        clipLocalT = t - preIdleS;
      } else {
        if (!inTransitionOut) {
          inTransitionOut = true;
          transitionOutStartS = t;
          crossfade.start(fadeOutS);
        }
        blendClipWeight = 1 - crossfade.advance(dt);
        clipLocalT = playDurationS;
      }
    }

    const wrappedClipT =
      clip.durationS > 1e-4
        ? clip.loop
          ? clipLocalT % clip.durationS
          : Math.min(clipLocalT, clip.durationS)
        : 0;
    const wrappedIdleT =
      idleClip && idleClip.durationS > 1e-4 ? t % idleClip.durationS : 0;

    // 2. Lớp sống K210 + KA6
    const aliveSample = aliveLayer.update(dt, { suppressBlink: true });
    const lifeSample = idleLifeLayer.update(dt, {
      isCalmIdle: blendClipWeight < 0.05 && clip.key === 'idle_breathe',
      isClipPlaying: blendClipWeight >= 0.05,
      isHeadDrivenByClip: Boolean(clip.boneRotations.head) && blendClipWeight > 0.5,
      maskedBones: aliveLayer.getMaskedBones(),
      availableFidgets: [],
      breathPhase01: aliveSample.breathPhase,
    });

    // 3. Micro-sway đầu dùng trực tiếp `noiseFn` (đúng 4 đường và hệ số 0,005 + 0,002 rad của PR #274)
    const headNoiseYawRad =
      noiseFn(t * 0.5, 0) * 0.005 + noiseFn(t * 1.1, 1.7) * 0.002;
    const headNoisePitchRad =
      noiseFn(0, t * 0.43) * 0.004 + noiseFn(2.3, t * 0.9) * 0.002;
    if (frame > 0) {
      const stepDeg =
        Math.hypot(
          headNoiseYawRad - prevHeadNoiseYawRad,
          headNoisePitchRad - prevHeadNoisePitchRad,
        ) * RAD_TO_DEG;
      headNoiseYawStepsDeg.push((headNoiseYawRad - prevHeadNoiseYawRad) * RAD_TO_DEG);
      if (stepDeg > maxHeadNoiseStepDeg) {
        maxHeadNoiseStepDeg = stepDeg;
        maxHeadNoiseStepTimeS = t;
      }
    }
    prevHeadNoiseYawRad = headNoiseYawRad;
    prevHeadNoisePitchRad = headNoisePitchRad;

    // 4. Trộn quaternion toàn bộ xương + cộng lớp sống K210/KA6 + tiêm lỗi hiệu chuẩn (nếu có)
    const localQuats = new Map<string, THREE.Quaternion>();
    for (const bone of TOPOLOGICAL_BONES) {
      if (!rig.boneRestWorldPos[bone]) continue;

      const clipTrack = clip.boneRotations[bone];
      const idleTrack = idleClip?.boneRotations[bone];

      qClip.identity();
      qIdle.identity();
      if (clipTrack) sampleQuatTrack(clipTrack, wrappedClipT, qClip);
      if (idleTrack) sampleQuatTrack(idleTrack, wrappedIdleT, qIdle);

      const finalQ = new THREE.Quaternion();
      if (blendClipWeight <= 0) {
        finalQ.copy(qIdle);
      } else if (blendClipWeight >= 1 || !idleClip) {
        finalQ.copy(qClip);
      } else {
        finalQ.copy(qIdle).slerp(qClip, blendClipWeight);
      }

      // Cộng lớp sống K210 & KA6 (tôn trọng mặt nạ tiếp xúc)
      const aliveOff = aliveSample.boneOffsets[bone];
      if (aliveOff) {
        const s =
          bone === 'chest' || bone === 'upperChest' ? lifeSample.breathScale : 1.0;
        eulerTmp.set(aliveOff[0] * s, aliveOff[1] * s, aliveOff[2] * s);
        qEulerDelta.setFromEuler(eulerTmp);
        finalQ.multiply(qEulerDelta);
      }
      if (IDLE_LIFE_BONES.includes(bone as (typeof IDLE_LIFE_BONES)[number])) {
        const lifeOff = lifeSample.boneOffsets[bone as (typeof IDLE_LIFE_BONES)[number]];
        if (lifeOff) {
          eulerTmp.set(lifeOff[0], lifeOff[1], lifeOff[2]);
          qEulerDelta.setFromEuler(eulerTmp);
          finalQ.multiply(qEulerDelta);
        }
      }
      if (bone === 'head') {
        eulerTmp.set(headNoisePitchRad, headNoiseYawRad, 0);
        qEulerDelta.setFromEuler(eulerTmp);
        finalQ.multiply(qEulerDelta);
      }

      // Tiêm lỗi có chủ đích (chỉ cho hiệu chuẩn b)
      if (fault?.injectNanBone === bone && frame === Math.floor(totalFrames / 2)) {
        finalQ.set(Number.NaN, 0, 0, 1);
      }
      if (
        typeof fault?.injectElbowDeg === 'number' &&
        bone === 'leftLowerArm' &&
        frame === Math.floor(totalFrames / 2)
      ) {
        // Gập khuỷu trái quá giới hạn về phía trước (-Y là chiều gập trước của tay trái VRM 1.0):
        // xoay -200° tương đương +160° đâm ra sau (-Z) -> hyperextension 160° >> 15°
        eulerTmp.set(0, -fault.injectElbowDeg * DEG_TO_RAD, 0);
        finalQ.setFromEuler(eulerTmp);
      }
      if (
        fault?.injectSelfPenetration &&
        bone === 'leftUpperArm' &&
        frame === Math.floor(totalFrames / 2)
      ) {
        // Hạ cánh tay trái xuống sát thân rồi bẻ cẳng tay đâm xuyên ngang chính giữa trục ngực
        eulerTmp.set(0, 0, -1.2);
        finalQ.setFromEuler(eulerTmp);
      }
      if (
        fault?.injectSelfPenetration &&
        bone === 'leftLowerArm' &&
        frame === Math.floor(totalFrames / 2)
      ) {
        eulerTmp.set(0, 0, -1.9);
        finalQ.setFromEuler(eulerTmp);
      }
      if (
        typeof fault?.injectTransitionJumpDeg === 'number' &&
        bone === 'spine' &&
        frame === Math.max(2, Math.round(preIdleS * fps) + 1)
      ) {
        eulerTmp.set(0, fault.injectTransitionJumpDeg * DEG_TO_RAD, 0);
        qEulerDelta.setFromEuler(eulerTmp);
        finalQ.multiply(qEulerDelta);
      }

      localQuats.set(bone, finalQ);
    }

    // 5. Vị trí hông (hips) sau trộn + KA6 hipsOffsetX
    const hipsPos = hipsRestPos.clone();
    if (clip.hipsTranslation || idleClip?.hipsTranslation) {
      vClipHips.copy(hipsRestPos);
      vIdleHips.copy(hipsRestPos);
      if (clip.hipsTranslation) {
        sampleVec3Track(clip.hipsTranslation, wrappedClipT, vClipHips);
        vClipHips.multiplyScalar(scaleHipsClip);
      }
      if (idleClip?.hipsTranslation) {
        sampleVec3Track(idleClip.hipsTranslation, wrappedIdleT, vIdleHips);
        vIdleHips.multiplyScalar(scaleHipsIdle);
      }
      if (blendClipWeight <= 0) hipsPos.copy(vIdleHips);
      else if (blendClipWeight >= 1 || !idleClip) hipsPos.copy(vClipHips);
      else hipsPos.copy(vIdleHips).lerp(vClipHips, blendClipWeight);
    }
    hipsPos.x += lifeSample.hipsOffsetX;
    if (typeof fault?.injectFootFloatM === 'number' && frame >= 5 && frame <= 20) {
      hipsPos.y += fault.injectFootFloatM;
    }

    const worldTransforms = buildWorldTransforms(rig, localQuats, hipsPos);

    // ── Mục 1: Số hỏng & khung bao ──
    const bThresh = AVATAR_QA_THRESHOLDS.bounds;
    for (const [bName, tf] of worldTransforms.entries()) {
      const p = tf.position;
      const q = tf.quaternion;
      const allFinite =
        Number.isFinite(p.x) &&
        Number.isFinite(p.y) &&
        Number.isFinite(p.z) &&
        Number.isFinite(q.x) &&
        Number.isFinite(q.y) &&
        Number.isFinite(q.z) &&
        Number.isFinite(q.w);
      if (!allFinite) {
        peakNonFiniteOrBound = 999;
        pushCappedIssue(issuesByCheck.nan_inf_bounds, {
          checkId: 'nan_inf_bounds',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: bName,
          metric: 'non_finite',
          value: 1,
          unit: 'bool',
          threshold: 0,
          message: `Phát hiện NaN/Infinity trên xương "${bName}" tại t=${t.toFixed(2)}s`,
          classification: fault?.injectNanBone ? 'injected_fault' : 'clip_defect',
          source: QA_CHECK_DEFINITIONS.nan_inf_bounds.source,
        });
        continue;
      }
      const qNormErr = Math.abs(q.length() - 1);
      if (qNormErr > bThresh.maxQuatNormError) {
        peakNonFiniteOrBound = Math.max(peakNonFiniteOrBound, qNormErr);
        pushCappedIssue(issuesByCheck.nan_inf_bounds, {
          checkId: 'nan_inf_bounds',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: bName,
          metric: 'quat_norm_error',
          value: Number(qNormErr.toFixed(4)),
          unit: '',
          threshold: bThresh.maxQuatNormError,
          message: `Quaternion xương "${bName}" lệch chuẩn (${q.length().toFixed(4)})`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.nan_inf_bounds.source,
        });
      }
      const maxXZ = Math.max(Math.abs(p.x), Math.abs(p.z));
      if (maxXZ > bThresh.maxAbsXZ_M || p.y < bThresh.minY_M || p.y > bThresh.maxY_M) {
        const excess = Math.max(maxXZ, Math.abs(p.y));
        peakNonFiniteOrBound = Math.max(peakNonFiniteOrBound, excess);
        pushCappedIssue(issuesByCheck.nan_inf_bounds, {
          checkId: 'nan_inf_bounds',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: bName,
          metric: 'bounds_m',
          value: Number(excess.toFixed(3)),
          unit: 'm',
          threshold: bThresh.maxAbsXZ_M,
          message: `Xương "${bName}" văng ra ngoài khung bao (${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) m`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.nan_inf_bounds.source,
        });
      }
    }

    // ── Mục 2: Giới hạn khớp giải phẫu (bất biến gimbal lock bằng vector chiếu trục) ──
    const jThresh = AVATAR_QA_THRESHOLDS.jointsDeg;
    // Khuỷu tay trái & phải
    for (const [elbowBone, restDir] of [
      ['leftLowerArm', uLeftArm],
      ['rightLowerArm', uRightArm],
    ] as const) {
      const qElbow = localQuats.get(elbowBone);
      if (!qElbow || !Number.isFinite(qElbow.x)) continue;
      vRotated.copy(restDir).applyQuaternion(qElbow);
      const flexDeg = Math.acos(Math.min(1, Math.max(-1, vRotated.dot(restDir)))) * RAD_TO_DEG;
      // Gập ngược: cẳng tay bẻ ra phía sau (-Z)
      if (vRotated.z < 0) {
        const hyperDeg = Math.asin(Math.min(1, -vRotated.z)) * RAD_TO_DEG;
        const effectiveHyper = vRotated.dot(restDir) < 0 ? 180 - hyperDeg : hyperDeg;
        if (effectiveHyper > jThresh.elbowHyperextFail) {
          peakJointViolationDeg = Math.max(peakJointViolationDeg, effectiveHyper);
          pushCappedIssue(issuesByCheck.joint_limits, {
            checkId: 'joint_limits',
            severity: 'fail',
            timeS: Number(t.toFixed(3)),
            bone: elbowBone,
            metric: 'elbow_hyperextension_deg',
            value: Number(effectiveHyper.toFixed(1)),
            unit: '°',
            threshold: jThresh.elbowHyperextFail,
            message: `Khuỷu "${elbowBone}" gập ngược ${effectiveHyper.toFixed(1)}° (ngưỡng AAOS ≤ ${jThresh.elbowHyperextFail}°)`,
            classification: fault?.injectElbowDeg ? 'injected_fault' : 'clip_defect',
            source: QA_CHECK_DEFINITIONS.joint_limits.source,
          });
        } else if (effectiveHyper > jThresh.elbowHyperextWarn) {
          peakJointViolationDeg = Math.max(peakJointViolationDeg, effectiveHyper);
          pushCappedIssue(issuesByCheck.joint_limits, {
            checkId: 'joint_limits',
            severity: 'warn',
            timeS: Number(t.toFixed(3)),
            bone: elbowBone,
            metric: 'elbow_hyperextension_deg',
            value: Number(effectiveHyper.toFixed(1)),
            unit: '°',
            threshold: jThresh.elbowHyperextWarn,
            message: `Khuỷu "${elbowBone}" hơi duỗi quá ${effectiveHyper.toFixed(1)}°`,
            classification: 'advisory_note',
            source: QA_CHECK_DEFINITIONS.joint_limits.source,
          });
        }
      } else if (flexDeg > jThresh.elbowFlexFail) {
        peakJointViolationDeg = Math.max(peakJointViolationDeg, flexDeg);
        pushCappedIssue(issuesByCheck.joint_limits, {
          checkId: 'joint_limits',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: elbowBone,
          metric: 'elbow_flexion_deg',
          value: Number(flexDeg.toFixed(1)),
          unit: '°',
          threshold: jThresh.elbowFlexFail,
          message: `Khuỷu "${elbowBone}" gập quá giới hạn ${flexDeg.toFixed(1)}°`,
          classification: fault?.injectElbowDeg ? 'injected_fault' : 'clip_defect',
          source: QA_CHECK_DEFINITIONS.joint_limits.source,
        });
      }
    }

    // Gối trái & phải
    for (const kneeBone of ['leftLowerLeg', 'rightLowerLeg'] as const) {
      const qKnee = localQuats.get(kneeBone);
      if (!qKnee || !Number.isFinite(qKnee.x)) continue;
      vRotated.copy(uLegDown).applyQuaternion(qKnee);
      const flexDeg = Math.acos(Math.min(1, Math.max(-1, vRotated.dot(uLegDown)))) * RAD_TO_DEG;
      // Gập ngược đầu gối: cẳng chân bẻ ra phía trước (+Z)
      if (vRotated.z > 0) {
        const hyperDeg = Math.asin(Math.min(1, vRotated.z)) * RAD_TO_DEG;
        if (hyperDeg > jThresh.kneeHyperextFail) {
          peakJointViolationDeg = Math.max(peakJointViolationDeg, hyperDeg);
          pushCappedIssue(issuesByCheck.joint_limits, {
            checkId: 'joint_limits',
            severity: 'fail',
            timeS: Number(t.toFixed(3)),
            bone: kneeBone,
            metric: 'knee_hyperextension_deg',
            value: Number(hyperDeg.toFixed(1)),
            unit: '°',
            threshold: jThresh.kneeHyperextFail,
            message: `Gối "${kneeBone}" gập ngược ${hyperDeg.toFixed(1)}° ra phía trước`,
            classification: 'clip_defect',
            source: QA_CHECK_DEFINITIONS.joint_limits.source,
          });
        }
      } else if (flexDeg > jThresh.kneeFlexFail) {
        peakJointViolationDeg = Math.max(peakJointViolationDeg, flexDeg);
        pushCappedIssue(issuesByCheck.joint_limits, {
          checkId: 'joint_limits',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: kneeBone,
          metric: 'knee_flexion_deg',
          value: Number(flexDeg.toFixed(1)),
          unit: '°',
          threshold: jThresh.kneeFlexFail,
          message: `Gối "${kneeBone}" gập quá giới hạn ${flexDeg.toFixed(1)}°`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.joint_limits.source,
        });
      }
    }

    // Tổng cổ + đầu (cervical spine ROM)
    const qNeck = localQuats.get('neck');
    const qHead = localQuats.get('head');
    if (qNeck && qHead && Number.isFinite(qHead.x) && Number.isFinite(qNeck.x)) {
      const qCervical = qNeck.clone().multiply(qHead);
      eulerTmp.setFromQuaternion(qCervical, 'YXZ');
      const pitchDeg = Math.abs(eulerTmp.x) * RAD_TO_DEG;
      const yawDeg = Math.abs(eulerTmp.y) * RAD_TO_DEG;
      const rollDeg = Math.abs(eulerTmp.z) * RAD_TO_DEG;
      if (
        pitchDeg > jThresh.neckHeadPitchFail ||
        yawDeg > jThresh.neckHeadYawFail ||
        rollDeg > jThresh.neckHeadRollFail
      ) {
        const worst = Math.max(pitchDeg, yawDeg, rollDeg);
        peakJointViolationDeg = Math.max(peakJointViolationDeg, worst);
        pushCappedIssue(issuesByCheck.joint_limits, {
          checkId: 'joint_limits',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: 'neck+head',
          metric: 'cervical_rom_deg',
          value: Number(worst.toFixed(1)),
          unit: '°',
          threshold: jThresh.neckHeadYawFail,
          message: `Cổ+đầu vượt biên độ AAOS (pitch=${pitchDeg.toFixed(1)}°, yaw=${yawDeg.toFixed(1)}°, roll=${rollDeg.toFixed(1)}°)`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.joint_limits.source,
        });
      }
    }

    // Cổ tay & vai
    for (const wristBone of ['leftHand', 'rightHand'] as const) {
      const qW = localQuats.get(wristBone);
      if (!qW || !Number.isFinite(qW.x)) continue;
      eulerTmp.setFromQuaternion(qW, 'XYZ');
      const pitch = Math.abs(eulerTmp.z) * RAD_TO_DEG;
      const yaw = Math.abs(eulerTmp.y) * RAD_TO_DEG;
      if (pitch > jThresh.wristPitchFail || yaw > jThresh.wristYawFail) {
        const worst = Math.max(pitch, yaw);
        peakJointViolationDeg = Math.max(peakJointViolationDeg, worst);
        pushCappedIssue(issuesByCheck.joint_limits, {
          checkId: 'joint_limits',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: wristBone,
          metric: 'wrist_rom_deg',
          value: Number(worst.toFixed(1)),
          unit: '°',
          threshold: jThresh.wristPitchFail,
          message: `Cổ tay "${wristBone}" gập quá giới hạn (${worst.toFixed(1)}°)`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.joint_limits.source,
        });
      }
    }
    for (const shBone of ['leftUpperArm', 'rightUpperArm'] as const) {
      const qS = localQuats.get(shBone);
      if (!qS || !Number.isFinite(qS.x)) continue;
      const ang = quatAngleDeg(qS, new THREE.Quaternion());
      if (ang > jThresh.shoulderTotalFail) {
        peakJointViolationDeg = Math.max(peakJointViolationDeg, ang);
        pushCappedIssue(issuesByCheck.joint_limits, {
          checkId: 'joint_limits',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: shBone,
          metric: 'shoulder_rom_deg',
          value: Number(ang.toFixed(1)),
          unit: '°',
          threshold: jThresh.shoulderTotalFail,
          message: `Vai "${shBone}" xoay vượt biên độ (${ang.toFixed(1)}°)`,
          classification: 'clip_defect',
          source: QA_CHECK_DEFINITIONS.joint_limits.source,
        });
      }
    }

    // ── Mục 3: Xuyên thân bằng viên nang (cẳng tay/bàn tay ↔ thân/đầu, đùi trái ↔ đùi phải) ──
    const pThresh = AVATAR_QA_THRESHOLDS.penetration;
    const contactKind = INTENTIONAL_CONTACT_CLIPS[clip.key];
    const pHips = worldTransforms.get('hips')?.position;
    const pChest = worldTransforms.get('upperChest')?.position ?? worldTransforms.get('chest')?.position;
    const pHead = worldTransforms.get('head')?.position;
    const headTop = pHead ? pHead.clone().add(new THREE.Vector3(0, H * 0.08, 0)) : null;

    const checkCapsulePair = (
      label: string,
      a0: THREE.Vector3 | undefined,
      a1: THREE.Vector3 | undefined,
      ra: number,
      b0: THREE.Vector3 | undefined,
      b1: THREE.Vector3 | undefined,
      rb: number,
      allowSurfaceContact: boolean,
    ) => {
      if (!a0 || !a1 || !b0 || !b1) return;
      if (!Number.isFinite(a0.x) || !Number.isFinite(a1.x) || !Number.isFinite(b0.x) || !Number.isFinite(b1.x)) {
        return;
      }
      const dist = segmentToSegmentDistance(a0, a1, b0, b1);
      const depth = ra + rb - dist;
      const failLim = allowSurfaceContact ? pThresh.failDepthM + 0.02 : pThresh.failDepthM;
      const warnLim = allowSurfaceContact ? pThresh.warnDepthM + 0.015 : pThresh.warnDepthM;
      if (depth > peakPenetrationM) peakPenetrationM = depth;
      if (depth > failLim) {
        pushCappedIssue(issuesByCheck.self_penetration, {
          checkId: 'self_penetration',
          severity: 'fail',
          timeS: Number(t.toFixed(3)),
          bone: label,
          metric: 'penetration_depth_cm',
          value: Number((depth * 100).toFixed(2)),
          unit: 'cm',
          threshold: Number((failLim * 100).toFixed(2)),
          message: `Xuyên thân "${label}" sâu ${(depth * 100).toFixed(2)} cm (ngưỡng ≤ ${(failLim * 100).toFixed(1)} cm)`,
          classification: fault?.injectSelfPenetration ? 'injected_fault' : 'clip_defect',
          source: QA_CHECK_DEFINITIONS.self_penetration.source,
        });
      } else if (depth > warnLim) {
        pushCappedIssue(issuesByCheck.self_penetration, {
          checkId: 'self_penetration',
          severity: 'warn',
          timeS: Number(t.toFixed(3)),
          bone: label,
          metric: 'penetration_depth_cm',
          value: Number((depth * 100).toFixed(2)),
          unit: 'cm',
          threshold: Number((warnLim * 100).toFixed(2)),
          message: `Chạm sâu "${label}" ${(depth * 100).toFixed(2)} cm`,
          classification: 'advisory_note',
          source: QA_CHECK_DEFINITIONS.self_penetration.source,
        });
      }
    };

    const pLFore = worldTransforms.get('leftLowerArm')?.position;
    const pLHand = worldTransforms.get('leftHand')?.position;
    const pRFore = worldTransforms.get('rightLowerArm')?.position;
    const pRHand = worldTransforms.get('rightHand')?.position;

    checkCapsulePair(
      'leftForearm↔torso',
      pLFore,
      pLHand,
      rForearm,
      pHips,
      pChest,
      rTorso,
      contactKind === 'hips' || contactKind === 'chest',
    );
    checkCapsulePair(
      'rightForearm↔torso',
      pRFore,
      pRHand,
      rForearm,
      pHips,
      pChest,
      rTorso,
      contactKind === 'hips' || contactKind === 'chest',
    );
    if (pHead && headTop) {
      checkCapsulePair(
        'leftHand↔head',
        pLHand,
        pLHand,
        rHand,
        pHead,
        headTop,
        rHead,
        contactKind === 'chin',
      );
      checkCapsulePair(
        'rightHand↔head',
        pRHand,
        pRHand,
        rHand,
        pHead,
        headTop,
        rHead,
        contactKind === 'chin',
      );
    }
    checkCapsulePair(
      'leftThigh↔rightThigh',
      worldTransforms.get('leftUpperLeg')?.position,
      worldTransforms.get('leftLowerLeg')?.position,
      rThigh,
      worldTransforms.get('rightUpperLeg')?.position,
      worldTransforms.get('rightLowerLeg')?.position,
      rThigh,
      false,
    );

    // ── Mục 4: Chân chạm sàn (≤ 2 cm cho clip đứng) & trượt chân khi đang chống ──
    const fThresh = AVATAR_QA_THRESHOLDS.foot;
    const pLFoot = worldTransforms.get('leftFoot')?.position;
    const pRFoot = worldTransforms.get('rightFoot')?.position;
    if (pLFoot && pRFoot && Number.isFinite(pLFoot.y) && Number.isFinite(pRFoot.y)) {
      const lAbove = pLFoot.y - rig.restFloorY;
      const rAbove = pRFoot.y - rig.restFloorY;
      const minFootAbove = Math.min(lAbove, rAbove);

      if (isStandingClip) {
        const absGapCm = Math.abs(minFootAbove) * 100;
        if (absGapCm > peakFootMetricCm) peakFootMetricCm = absGapCm;
        if (minFootAbove > fThresh.standingFloorGapFailM) {
          pushCappedIssue(issuesByCheck.foot_contact_skate, {
            checkId: 'foot_contact_skate',
            severity: 'fail',
            timeS: Number(t.toFixed(3)),
            bone: lAbove <= rAbove ? 'leftFoot' : 'rightFoot',
            metric: 'foot_floor_gap_cm',
            value: Number((minFootAbove * 100).toFixed(2)),
            unit: 'cm',
            threshold: fThresh.standingFloorGapFailM * 100,
            message: `Chân lơ lửng ${(minFootAbove * 100).toFixed(2)} cm trên clip đứng "${clip.key}" (ngưỡng ≤ 2,0 cm)`,
            classification: fault?.injectFootFloatM ? 'injected_fault' : 'clip_defect',
            source: QA_CHECK_DEFINITIONS.foot_contact_skate.source,
          });
        } else if (minFootAbove < -fThresh.standingFloorSinkFailM) {
          pushCappedIssue(issuesByCheck.foot_contact_skate, {
            checkId: 'foot_contact_skate',
            severity: 'fail',
            timeS: Number(t.toFixed(3)),
            bone: lAbove <= rAbove ? 'leftFoot' : 'rightFoot',
            metric: 'foot_floor_sink_cm',
            value: Number((-minFootAbove * 100).toFixed(2)),
            unit: 'cm',
            threshold: fThresh.standingFloorSinkFailM * 100,
            message: `Chân lún dưới sàn ${(-minFootAbove * 100).toFixed(2)} cm trên clip đứng "${clip.key}"`,
            classification: 'clip_defect',
            source: QA_CHECK_DEFINITIONS.foot_contact_skate.source,
          });
        } else if (Math.abs(minFootAbove) > fThresh.standingFloorGapWarnM) {
          pushCappedIssue(issuesByCheck.foot_contact_skate, {
            checkId: 'foot_contact_skate',
            severity: 'warn',
            timeS: Number(t.toFixed(3)),
            bone: lAbove <= rAbove ? 'leftFoot' : 'rightFoot',
            metric: 'foot_floor_gap_cm',
            value: Number((minFootAbove * 100).toFixed(2)),
            unit: 'cm',
            threshold: fThresh.standingFloorGapWarnM * 100,
            message: `Chân hơi lệch sàn ${(minFootAbove * 100).toFixed(2)} cm`,
            classification: 'advisory_note',
            source: QA_CHECK_DEFINITIONS.foot_contact_skate.source,
          });
        }

        // Trượt chân ngang khi chân đang chống sàn trong thân clip đứng
        // (bỏ qua pha crossfade K210 giữa 2 thế đứng khác khoảng chân, và đo độ lệch thực
        // từ điểm neo chống thay vì cộng dồn rung động nhỏ qua lại nhiều giây)
        const inMainClipBody =
          preIdleS === 0 || (blendClipWeight >= 0.99 && t <= preIdleS + playDurationS);

        if (inMainClipBody && Math.abs(lAbove) <= fThresh.plantedHeightBandM) {
          if (!leftFootPlantedAnchor) leftFootPlantedAnchor = pLFoot.clone();
          const disp = Math.hypot(
            pLFoot.x - leftFootPlantedAnchor.x,
            pLFoot.z - leftFootPlantedAnchor.z,
          );
          const speed = prevLeftFootPos
            ? Math.hypot(pLFoot.x - prevLeftFootPos.x, pLFoot.z - prevLeftFootPos.z) / dt
            : 0;
          if (speed > fThresh.skateSpeedFailMps || disp > fThresh.skateDispFailM) {
            peakFootMetricCm = Math.max(peakFootMetricCm, disp * 100);
            pushCappedIssue(issuesByCheck.foot_contact_skate, {
              checkId: 'foot_contact_skate',
              severity: 'fail',
              timeS: Number(t.toFixed(3)),
              bone: 'leftFoot',
              metric: 'foot_skate_cm',
              value: Number((disp * 100).toFixed(2)),
              unit: 'cm',
              threshold: fThresh.skateDispFailM * 100,
              message: `Chân trái trượt khi đang chống (${(disp * 100).toFixed(2)} cm từ điểm neo, v=${speed.toFixed(2)} m/s)`,
              classification: 'clip_defect',
              source: QA_CHECK_DEFINITIONS.foot_contact_skate.source,
            });
          }
        } else {
          leftFootPlantedAnchor = null;
        }
        if (inMainClipBody && Math.abs(rAbove) <= fThresh.plantedHeightBandM) {
          if (!rightFootPlantedAnchor) rightFootPlantedAnchor = pRFoot.clone();
          const disp = Math.hypot(
            pRFoot.x - rightFootPlantedAnchor.x,
            pRFoot.z - rightFootPlantedAnchor.z,
          );
          const speed = prevRightFootPos
            ? Math.hypot(pRFoot.x - prevRightFootPos.x, pRFoot.z - prevRightFootPos.z) / dt
            : 0;
          if (speed > fThresh.skateSpeedFailMps || disp > fThresh.skateDispFailM) {
            peakFootMetricCm = Math.max(peakFootMetricCm, disp * 100);
            pushCappedIssue(issuesByCheck.foot_contact_skate, {
              checkId: 'foot_contact_skate',
              severity: 'fail',
              timeS: Number(t.toFixed(3)),
              bone: 'rightFoot',
              metric: 'foot_skate_cm',
              value: Number((disp * 100).toFixed(2)),
              unit: 'cm',
              threshold: fThresh.skateDispFailM * 100,
              message: `Chân phải trượt khi đang chống (${(disp * 100).toFixed(2)} cm từ điểm neo, v=${speed.toFixed(2)} m/s)`,
              classification: 'clip_defect',
              source: QA_CHECK_DEFINITIONS.foot_contact_skate.source,
            });
          }
        } else {
          rightFootPlantedAnchor = null;
        }
      }
      prevLeftFootPos = pLFoot.clone();
      prevRightFootPos = pRFoot.clone();
    }

    // ── Mục 5 (phần biên chuyển clip): kiểm bước nhảy vận tốc góc toàn xương ──
    const jtThresh = AVATAR_QA_THRESHOLDS.jitter;
    if (prevBoneQuats) {
      // KA30: biên chuyển K210 chỉ tính từ đúng khung bắt đầu crossfade vào/ra trở đi,
      // không tính ngược về trước biên khi clip đang chạy thuần (blendClipWeight = 0 hoặc 1).
      const nearTransition =
        preIdleS > 0 &&
        ((t >= transitionInStartS && t <= transitionInStartS + 0.12) ||
          (t >= transitionOutStartS && t <= transitionOutStartS + 0.12));
      for (const bone of REQUIRED_CORE_HUMANOID_BONES) {
        const curQ = localQuats.get(bone);
        const prevQ = prevBoneQuats.get(bone);
        if (!curQ || !prevQ || !Number.isFinite(curQ.x) || !Number.isFinite(prevQ.x)) continue;
        const stepDeg = quatAngleDeg(prevQ, curQ);
        if (nearTransition) {
          if (stepDeg > jtThresh.transitionStepFailDeg) {
            peakJitterDeg = Math.max(peakJitterDeg, stepDeg);
            pushCappedIssue(issuesByCheck.jitter_transition, {
              checkId: 'jitter_transition',
              severity: 'fail',
              timeS: Number(t.toFixed(3)),
              bone,
              metric: 'transition_step_deg',
              value: Number(stepDeg.toFixed(2)),
              unit: '°/frame',
              threshold: jtThresh.transitionStepFailDeg,
              message: `Nhảy góc đột ngột ${stepDeg.toFixed(1)}° tại biên chuyển clip K210 trên "${bone}"`,
              classification: fault?.injectTransitionJumpDeg ? 'injected_fault' : 'clip_defect',
              source: QA_CHECK_DEFINITIONS.jitter_transition.source,
            });
          } else if (stepDeg > jtThresh.transitionStepWarnDeg) {
            peakJitterDeg = Math.max(peakJitterDeg, stepDeg);
            pushCappedIssue(issuesByCheck.jitter_transition, {
              checkId: 'jitter_transition',
              severity: 'warn',
              timeS: Number(t.toFixed(3)),
              bone,
              metric: 'transition_step_deg',
              value: Number(stepDeg.toFixed(2)),
              unit: '°/frame',
              threshold: jtThresh.transitionStepWarnDeg,
              message: `Chuyển clip hơi gắt (${stepDeg.toFixed(1)}°) trên "${bone}"`,
              classification: 'advisory_note',
              source: QA_CHECK_DEFINITIONS.jitter_transition.source,
            });
          }
        } else if (stepDeg > jtThresh.clipAngleJumpFailDeg) {
          peakJitterDeg = Math.max(peakJitterDeg, stepDeg);
          pushCappedIssue(issuesByCheck.jitter_transition, {
            checkId: 'jitter_transition',
            severity: 'fail',
            timeS: Number(t.toFixed(3)),
            bone,
            metric: 'midclip_step_deg',
            value: Number(stepDeg.toFixed(2)),
            unit: '°/frame',
            threshold: jtThresh.clipAngleJumpFailDeg,
            message: `Nhảy góc giữa clip ${stepDeg.toFixed(1)}°/khung trên "${bone}"`,
            classification: 'clip_defect',
            source: QA_CHECK_DEFINITIONS.jitter_transition.source,
          });
        }
      }
    }
    prevBoneQuats = localQuats;

    // ── Mục 6: Lò xo tóc & váy (`VRMC_springBone-1.0`, 60 Hz fixed-step K211) ──
    const spStats = springSolver.step(
      dt,
      worldTransforms,
      AVATAR_QA_THRESHOLDS.springSubstepsPerFrame,
      fault?.injectSpringStretchFactor ?? 1.0,
    );
    const spThresh = AVATAR_QA_THRESHOLDS.spring;
    if (spStats.hasNonFinite) {
      peakSpringMetricPct = 999;
      pushCappedIssue(issuesByCheck.spring_bones, {
        checkId: 'spring_bones',
        severity: 'fail',
        timeS: Number(t.toFixed(3)),
        bone: spStats.maxStretchChain || 'springBone',
        metric: 'spring_non_finite',
        value: 1,
        unit: 'bool',
        threshold: 0,
        message: 'Lò xo tóc/váy sinh giá trị NaN/Infinity',
        classification: 'clip_defect',
        source: QA_CHECK_DEFINITIONS.spring_bones.source,
      });
    }
    if (spStats.maxStretchRatio * 100 > peakSpringMetricPct) {
      peakSpringMetricPct = spStats.maxStretchRatio * 100;
    }
    if (
      spStats.maxStretchRatio > spThresh.stretchRatioFail ||
      spStats.maxStretchAbsM > spThresh.stretchAbsFailM
    ) {
      pushCappedIssue(issuesByCheck.spring_bones, {
        checkId: 'spring_bones',
        severity: 'fail',
        timeS: Number(t.toFixed(3)),
        bone: spStats.maxStretchChain,
        metric: 'spring_stretch_pct',
        value: Number((spStats.maxStretchRatio * 100).toFixed(1)),
        unit: '%',
        threshold: spThresh.stretchRatioFail * 100,
        message: `Lò xo "${spStats.maxStretchChain}" dãn ${(spStats.maxStretchRatio * 100).toFixed(1)}% (${(spStats.maxStretchAbsM * 100).toFixed(2)} cm)`,
        classification: fault?.injectSpringStretchFactor ? 'injected_fault' : 'clip_defect',
        source: QA_CHECK_DEFINITIONS.spring_bones.source,
      });
    } else if (spStats.maxStretchRatio > spThresh.stretchRatioWarn) {
      pushCappedIssue(issuesByCheck.spring_bones, {
        checkId: 'spring_bones',
        severity: 'warn',
        timeS: Number(t.toFixed(3)),
        bone: spStats.maxStretchChain,
        metric: 'spring_stretch_pct',
        value: Number((spStats.maxStretchRatio * 100).toFixed(1)),
        unit: '%',
        threshold: spThresh.stretchRatioWarn * 100,
        message: `Lò xo "${spStats.maxStretchChain}" hơi dãn ${(spStats.maxStretchRatio * 100).toFixed(1)}%`,
        classification: 'advisory_note',
        source: QA_CHECK_DEFINITIONS.spring_bones.source,
      });
    }
    if (spStats.maxPenetrationM > spThresh.colliderPenetrationFailM) {
      pushCappedIssue(issuesByCheck.spring_bones, {
        checkId: 'spring_bones',
        severity: 'fail',
        timeS: Number(t.toFixed(3)),
        bone: `${spStats.maxPenetrationChain}→${spStats.maxPenetrationBone}`,
        metric: 'spring_collider_penetration_cm',
        value: Number((spStats.maxPenetrationM * 100).toFixed(2)),
        unit: 'cm',
        threshold: spThresh.colliderPenetrationFailM * 100,
        message: `Lò xo "${spStats.maxPenetrationChain}" xuyên vào collider "${spStats.maxPenetrationBone}" ${(spStats.maxPenetrationM * 100).toFixed(2)} cm`,
        classification: 'clip_defect',
        source: QA_CHECK_DEFINITIONS.spring_bones.source,
      });
    }

    // ── Mục 7: Mặt (khẩu hình `rms` + `phoneme`, mí chớp K212/K218, `lookAt`) ──
    const faceThresh = AVATAR_QA_THRESHOLDS.face;
    const autoBlinkW = fault?.injectStuckBlink ? 0.95 : naturalBlink.advance(dt);
    const clipExprs: Record<string, number> = {};
    for (const [eName, eTrack] of Object.entries(clip.expressions)) {
      clipExprs[eName] = sampleScalarTrack(eTrack, wrappedClipT) * blendClipWeight;
    }

    const { bands: rmsBands, isSilent } = sampleSpeechRmsBands(t);
    const phonemeBands = [...rmsBands];
    const viseme = timelineQueue.currentViseme(t % 3.0, DEFAULT_VISEME_ANTICIPATION_MS);
    applyPhonemeVisemeToBands(phonemeBands, LIP_SYNC_EXPRESSIONS, viseme);

    const mouthScale = fault?.injectMouthSumScale ?? 1.0;
    const lipWeightsRms: Record<LipSyncExpressionName, number> = {
      aa: rmsBands[0] * mouthScale,
      ih: rmsBands[1] * mouthScale,
      ou: rmsBands[2] * mouthScale,
      ee: rmsBands[3] * mouthScale,
      oh: rmsBands[4] * mouthScale,
    };
    const lipWeightsPhoneme: Record<LipSyncExpressionName, number> = {
      aa: phonemeBands[0] * mouthScale,
      ih: phonemeBands[1] * mouthScale,
      ou: phonemeBands[2] * mouthScale,
      ee: phonemeBands[3] * mouthScale,
      oh: phonemeBands[4] * mouthScale,
    };

    const blended = blendVrmaExpressions({
      clipSample: {
        clipWeight: blendClipWeight,
        expressions: clipExprs,
        lookAt: null,
        hasActiveExpressions: Object.keys(clipExprs).length > 0,
        clipOwnsBlink: (clipExprs.blink ?? 0) > 1e-3,
        clipOwnsLookAt: false,
      },
      lipSyncWeights: lipWeightsPhoneme,
      autoBlinkWeight: autoBlinkW,
    });

    const clipOwnsBlinkNow = (clipExprs.blink ?? 0) > 1e-3;
    const effectiveBlink = fault?.injectStuckBlink
      ? 0.95
      : INTENTIONAL_EYES_CLOSED_CLIPS.has(clip.key) && clipOwnsBlinkNow
        ? autoBlinkW
        : (blended.weights.blink ?? autoBlinkW);
    blinkTracker.sample(effectiveBlink, dt * 1000);

    const sumRms =
      lipWeightsRms.aa +
      lipWeightsRms.ih +
      lipWeightsRms.ou +
      lipWeightsRms.ee +
      lipWeightsRms.oh;
    const sumPhoneme =
      lipWeightsPhoneme.aa +
      lipWeightsPhoneme.ih +
      lipWeightsPhoneme.ou +
      lipWeightsPhoneme.ee +
      lipWeightsPhoneme.oh;
    const maxMouthSum = Math.max(sumRms, sumPhoneme);
    if (maxMouthSum > peakFaceMouthSum) peakFaceMouthSum = maxMouthSum;

    if (maxMouthSum > faceThresh.mouthSumFail) {
      pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
        checkId: 'face_lip_blink_lookat',
        severity: 'fail',
        timeS: Number(t.toFixed(3)),
        bone: 'mouth(aa+ih+ou+ee+oh)',
        metric: 'mouth_weight_sum',
        value: Number(maxMouthSum.toFixed(3)),
        unit: 'sum',
        threshold: faceThresh.mouthSumFail,
        message: `Tổng trọng số miệng vượt trần (${maxMouthSum.toFixed(2)} > ${faceThresh.mouthSumFail}, rms=${sumRms.toFixed(2)}, phoneme=${sumPhoneme.toFixed(2)})`,
        classification: fault?.injectMouthSumScale ? 'injected_fault' : 'real_main_bug',
        source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
      });
    } else if (maxMouthSum > faceThresh.mouthSumWarn) {
      pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
        checkId: 'face_lip_blink_lookat',
        severity: 'warn',
        timeS: Number(t.toFixed(3)),
        bone: 'mouth(aa+ih+ou+ee+oh)',
        metric: 'mouth_weight_sum',
        value: Number(maxMouthSum.toFixed(3)),
        unit: 'sum',
        threshold: faceThresh.mouthSumWarn,
        message: `Tổng trọng số miệng cao (${maxMouthSum.toFixed(2)} > ${faceThresh.mouthSumWarn})`,
        classification: 'advisory_note',
        source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
      });
    }

    if (isSilent && sumPhoneme > faceThresh.silenceMouthFail) {
      pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
        checkId: 'face_lip_blink_lookat',
        severity: 'warn',
        timeS: Number(t.toFixed(3)),
        bone: 'mouth(silence)',
        metric: 'silence_mouth_sum',
        value: Number(sumPhoneme.toFixed(3)),
        unit: 'sum',
        threshold: faceThresh.silenceMouthWarn,
        message: `Đường phoneme vẫn mở miệng khi im lặng (${sumPhoneme.toFixed(2)}, lỗi sàn +0,25 của KA13)`,
        classification: 'real_main_bug',
        source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
      });
    }

    // Kiểm `lookAt` (từ clip + saccade K210)
    let lookYawDeg = Math.abs(aliveSample.eyeYawRad) * RAD_TO_DEG;
    let lookPitchDeg = Math.abs(aliveSample.eyePitchRad) * RAD_TO_DEG;
    if (clip.lookAtRotation) {
      const qLook = sampleQuatTrack(clip.lookAtRotation, wrappedClipT, new THREE.Quaternion());
      eulerTmp.setFromQuaternion(qLook, 'YXZ');
      lookYawDeg = Math.max(lookYawDeg, Math.abs(eulerTmp.y) * RAD_TO_DEG);
      lookPitchDeg = Math.max(lookPitchDeg, Math.abs(eulerTmp.x) * RAD_TO_DEG);
    }
    const yawLimit = Math.max(faceThresh.lookAtMaxYawDeg, rig.lookAtLimits.maxHorizontalOuterDeg);
    const pitchLimit = Math.max(faceThresh.lookAtMaxPitchDeg, rig.lookAtLimits.maxVerticalUpDeg);
    if (lookYawDeg > yawLimit || lookPitchDeg > pitchLimit) {
      pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
        checkId: 'face_lip_blink_lookat',
        severity: 'fail',
        timeS: Number(t.toFixed(3)),
        bone: 'lookAt',
        metric: 'lookat_angle_deg',
        value: Number(Math.max(lookYawDeg, lookPitchDeg).toFixed(1)),
        unit: '°',
        threshold: Math.min(yawLimit, pitchLimit),
        message: `lookAt vượt giới hạn (yaw=${lookYawDeg.toFixed(1)}°, pitch=${lookPitchDeg.toFixed(1)}°)`,
        classification: 'clip_defect',
        source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
      });
    }
  }

  // ── Hậu kiểm Mục 5 (Rung tần cao trên micro-sway đầu — bắt hồi quy #274) ──
  const headHfRatio = computeHighFrequencyEnergyRatio(
    headNoiseYawStepsDeg,
    fps,
    AVATAR_QA_THRESHOLDS.jitter.highFreqCutoffHz,
  );
  peakJitterDeg = Math.max(peakJitterDeg, maxHeadNoiseStepDeg);
  if (
    maxHeadNoiseStepDeg > AVATAR_QA_THRESHOLDS.jitter.headNoiseStepFailDeg ||
    (headHfRatio > AVATAR_QA_THRESHOLDS.jitter.headNoiseHfRatioFail && maxHeadNoiseStepDeg > 0.2)
  ) {
    pushCappedIssue(issuesByCheck.jitter_transition, {
      checkId: 'jitter_transition',
      severity: 'fail',
      timeS: Number(maxHeadNoiseStepTimeS.toFixed(3)),
      bone: 'head(micro-sway)',
      metric: 'head_jitter_step_deg',
      value: Number(maxHeadNoiseStepDeg.toFixed(3)),
      unit: '°/frame',
      threshold: AVATAR_QA_THRESHOLDS.jitter.headNoiseStepFailDeg,
      message: `Rung/giật micro-sway đầu ${maxHeadNoiseStepDeg.toFixed(3)}°/khung (HF≥6Hz=${(headHfRatio * 100).toFixed(1)}%) — đúng triệu chứng lỗi simplex2D trước PR #274`,
      classification: 'real_main_bug',
      source: QA_CHECK_DEFINITIONS.jitter_transition.source,
    });
  } else if (maxHeadNoiseStepDeg > AVATAR_QA_THRESHOLDS.jitter.headNoiseStepWarnDeg) {
    pushCappedIssue(issuesByCheck.jitter_transition, {
      checkId: 'jitter_transition',
      severity: 'warn',
      timeS: Number(maxHeadNoiseStepTimeS.toFixed(3)),
      bone: 'head(micro-sway)',
      metric: 'head_jitter_step_deg',
      value: Number(maxHeadNoiseStepDeg.toFixed(3)),
      unit: '°/frame',
      threshold: AVATAR_QA_THRESHOLDS.jitter.headNoiseStepWarnDeg,
      message: `Micro-sway đầu hơi gợn ${maxHeadNoiseStepDeg.toFixed(3)}°/khung`,
      classification: 'advisory_note',
      source: QA_CHECK_DEFINITIONS.jitter_transition.source,
    });
  }

  // ── Hậu kiểm Mục 7: Mí khép đủ & mở lại sau chớp (K212/K218) ──
  const blinkSnap = blinkTracker.snapshot();
  if (blinkSnap.isStuckClosed) {
    pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
      checkId: 'face_lip_blink_lookat',
      severity: 'fail',
      timeS: Number(totalSimS.toFixed(2)),
      bone: 'eyelid(blink)',
      metric: 'blink_stuck_closed_ms',
      value: blinkSnap.maxConsecutiveClosedMs,
      unit: 'ms',
      threshold: AVATAR_QA_THRESHOLDS.face.blinkMaxConsecutiveClosedMs,
      message: `Mí mắt kẹt nhắm liên tục ${blinkSnap.maxConsecutiveClosedMs} ms (ngưỡng < 800 ms)`,
      classification: fault?.injectStuckBlink ? 'injected_fault' : 'clip_defect',
      source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
    });
  } else if (blinkSnap.closedCount === 0 || blinkSnap.reopenedCount < blinkSnap.closedCount) {
    pushCappedIssue(issuesByCheck.face_lip_blink_lookat, {
      checkId: 'face_lip_blink_lookat',
      severity: 'fail',
      timeS: Number(totalSimS.toFixed(2)),
      bone: 'eyelid(blink)',
      metric: 'blink_reopen_ratio',
      value: blinkSnap.reopenedCount,
      unit: 'blinks',
      threshold: Math.max(1, blinkSnap.closedCount),
      message: `Chớp mắt không đạt: nhắm=${blinkSnap.closedCount}, mở lại=${blinkSnap.reopenedCount}, đỉnh=${blinkSnap.peakWeight}`,
      classification: 'clip_defect',
      source: QA_CHECK_DEFINITIONS.face_lip_blink_lookat.source,
    });
  }

  // Tổng hợp 8 kết quả mục kiểm
  const peakMeta: Record<QaCheckId, { val: number; unit: string }> = {
    nan_inf_bounds: { val: Number(peakNonFiniteOrBound.toFixed(4)), unit: '' },
    joint_limits: { val: Number(peakJointViolationDeg.toFixed(1)), unit: '°' },
    self_penetration: { val: Number((peakPenetrationM * 100).toFixed(2)), unit: 'cm' },
    foot_contact_skate: { val: Number(peakFootMetricCm.toFixed(2)), unit: 'cm' },
    jitter_transition: { val: Number(peakJitterDeg.toFixed(3)), unit: '°/f' },
    spring_bones: { val: Number(peakSpringMetricPct.toFixed(1)), unit: '%' },
    face_lip_blink_lookat: { val: Number(peakFaceMouthSum.toFixed(2)), unit: 'sum' },
    coverage_loop: { val: Number(peakCoverageVal.toFixed(2)), unit: '°' },
  };

  const checks = {} as Record<QaCheckId, QaCheckResult>;
  let clipStatus: QaStatus = 'pass';
  let totalFail = 0;
  let totalWarn = 0;

  for (const id of QA_CHECK_IDS) {
    const list = issuesByCheck[id];
    const fails = list.filter((x) => x.severity === 'fail').length;
    const warns = list.filter((x) => x.severity === 'warn').length;
    const status: QaStatus = fails > 0 ? 'fail' : warns > 0 ? 'warn' : 'pass';
    clipStatus = worstStatus(clipStatus, status);
    totalFail += fails;
    totalWarn += warns;
    checks[id] = {
      id,
      status,
      summary:
        fails > 0
          ? `${fails} lỗi đỏ` + (warns > 0 ? `, ${warns} cảnh báo` : '')
          : warns > 0
            ? `${warns} cảnh báo vàng`
            : 'Đạt',
      peakMetric: peakMeta[id].val,
      peakUnit: peakMeta[id].unit,
      issues: list,
    };
  }

  return {
    clipKey: clip.key,
    clipPath: clip.path,
    loop: clip.loop,
    durationS: Number(clip.durationS.toFixed(3)),
    framesEvaluated: totalFrames + 1,
    status: clipStatus,
    checks,
    totalFail,
    totalWarn,
  };
}

/**
 * Thực thi bộ 3 phép hiệu chuẩn bắt buộc của KA22:
 *   (a) Đối chứng PR #274: chạy với `openSimplexNoise.ts#simplex2D` (trước #274) vs `simplex2DFixedPr274` (sau #274);
 *   (b) 8 ca gây lỗi có chủ đích cho đúng 8 mục kiểm;
 *   (c) Tổng hợp ghi chú giải thích mọi cảnh báo đỏ/vàng trên `main`.
 */
export function runCalibrationSuite(
  rig: VrmRigData,
  idleClip: LoadedVrmaClip,
  mainModelReports: readonly QaModelReport[],
): QaCalibrationReport {
  // (a) Đối chứng #274: rung đầu trên `openSimplexNoise.ts` (trước #274) vs bản sửa PR #274
  // Chạy riêng 6 s micro-sway đầu để đo rõ bước nhảy đỉnh & năng lượng tần cao >= 6 Hz
  const measureNoiseHead = (fn: (x: number, y: number) => number) => {
    const fps = AVATAR_QA_THRESHOLDS.sampleRateHz;
    const dt = 1 / fps;
    const steps: number[] = [];
    let prevYaw = 0;
    let prevPitch = 0;
    let maxStepDeg = 0;
    for (let f = 0; f <= fps * 6; f += 1) {
      const t = f * dt;
      const yaw = fn(t * 0.5, 0) * 0.005 + fn(t * 1.1, 1.7) * 0.002;
      const pitch = fn(0, t * 0.43) * 0.004 + fn(2.3, t * 0.9) * 0.002;
      if (f > 0) {
        const s = Math.hypot(yaw - prevYaw, pitch - prevPitch) * RAD_TO_DEG;
        steps.push((yaw - prevYaw) * RAD_TO_DEG);
        if (s > maxStepDeg) maxStepDeg = s;
      }
      prevYaw = yaw;
      prevPitch = pitch;
    }
    const hf = computeHighFrequencyEnergyRatio(
      steps,
      fps,
      AVATAR_QA_THRESHOLDS.jitter.highFreqCutoffHz,
    );
    return { maxStepDeg, hf };
  };

  const beforeRep = evaluateClipOnRig(rig, idleClip, null, { noiseFn: simplex2DBuggyPrePr274 });
  const afterRep = evaluateClipOnRig(rig, idleClip, null, { noiseFn: simplex2DFixedPr274 });
  const liveMainRep = evaluateClipOnRig(rig, idleClip, null, { noiseFn: mainSimplex2D });
  const beforeStats = measureNoiseHead(simplex2DBuggyPrePr274);
  const afterStats = measureNoiseHead(simplex2DFixedPr274);
  const liveMainStats = measureNoiseHead(mainSimplex2D);

  const beforeStatus = beforeRep.checks.jitter_transition.status;
  const afterStatus = afterRep.checks.jitter_transition.status;
  const liveMainStatus = liveMainRep.checks.jitter_transition.status;
  const pr274Passed = beforeStatus === 'fail' && afterStatus === 'pass';

  // (b) 8 ca gây lỗi có chủ đích trên nền sạch (`simplex2DFixedPr274`)
  const faultSpecs: Array<{
    id: string;
    label: string;
    targetCheck: QaCheckId;
    fault: FaultInjectionConfig;
    useIdleTransition?: boolean;
  }> = [
    {
      id: 'fault_nan',
      label: 'Tiêm NaN vào xương đầu (head)',
      targetCheck: 'nan_inf_bounds',
      fault: { injectNanBone: 'head' },
    },
    {
      id: 'fault_elbow_200',
      label: 'Khuỷu tay trái xoay ngược 200°',
      targetCheck: 'joint_limits',
      fault: { injectElbowDeg: 200 },
    },
    {
      id: 'fault_self_penetration',
      label: 'Cẳng tay trái đâm xuyên thân trên',
      targetCheck: 'self_penetration',
      fault: { injectSelfPenetration: true },
    },
    {
      id: 'fault_foot_float',
      label: 'Nâng cả hai chân lơ lửng +12 cm trên clip đứng',
      targetCheck: 'foot_contact_skate',
      fault: { injectFootFloatM: 0.12 },
    },
    {
      id: 'fault_transition_jump',
      label: 'Nhảy góc đột ngột 35° tại biên chuyển clip',
      targetCheck: 'jitter_transition',
      fault: { injectTransitionJumpDeg: 35 },
      useIdleTransition: true,
    },
    {
      id: 'fault_spring_stretch',
      label: 'Dãn chuỗi lò xo tóc +50%',
      targetCheck: 'spring_bones',
      fault: { injectSpringStretchFactor: 1.5 },
    },
    {
      id: 'fault_mouth_and_blink',
      label: 'Phóng tổng miệng ×3,5 và khoá mí kẹt nhắm',
      targetCheck: 'face_lip_blink_lookat',
      fault: { injectMouthSumScale: 3.5, injectStuckBlink: true },
    },
    {
      id: 'fault_missing_bone',
      label: 'Bỏ xương cốt lõi leftLowerArm',
      targetCheck: 'coverage_loop',
      fault: { injectMissingBone: 'leftLowerArm' },
    },
  ];

  // Tạo một clip con giả có key khác `idle_breathe` để kích hoạt biên chuyển tiếp cho ca `fault_transition_jump`
  const transitionClip: LoadedVrmaClip = { ...idleClip, key: 'calibration_probe_clip' };
  const faultInjections: QaCalibrationCaseResult[] = faultSpecs.map((spec) => {
    const rep = evaluateClipOnRig(
      rig,
      spec.useIdleTransition ? transitionClip : idleClip,
      spec.useIdleTransition ? idleClip : null,
      {
        noiseFn: simplex2DFixedPr274,
        faultInjection: spec.fault,
      },
    );
    const check = rep.checks[spec.targetCheck];
    return {
      id: spec.id,
      label: spec.label,
      targetCheck: spec.targetCheck,
      passed: check.status === 'fail',
      detail: check.issues[0]?.message ?? `Trạng thái nhận được: ${check.status}`,
      measuredValue: check.peakMetric,
      unit: check.peakUnit,
    };
  });

  // (c) Tổng hợp & giải thích mọi cảnh báo đỏ/vàng quan sát trên `main`
  const mainFindingsNotes: string[] = [];
  const countsByCheck = new Map<
    QaCheckId,
    { fail: number; warn: number; clips: Set<string>; sampleMsg: string }
  >();
  for (const m of mainModelReports) {
    for (const c of m.clips) {
      for (const id of QA_CHECK_IDS) {
        const res = c.checks[id];
        if (res.status === 'fail' || res.status === 'warn') {
          const prev = countsByCheck.get(id) ?? {
            fail: 0,
            warn: 0,
            clips: new Set<string>(),
            sampleMsg: res.issues[0]?.message ?? res.summary,
          };
          if (res.status === 'fail') prev.fail += 1;
          else prev.warn += 1;
          prev.clips.add(c.clipKey);
          countsByCheck.set(id, prev);
        }
      }
    }
  }
  for (const [id, info] of countsByCheck.entries()) {
    const def = QA_CHECK_DEFINITIONS[id];
    const clipList = Array.from(info.clips);
    const clipTag =
      clipList.length <= 5
        ? `clip=[${clipList.join(', ')}]`
        : `clip=${clipList.length} (${clipList.slice(0, 4).join(', ')}…)`;
    let explanation = 'Cần xem chi tiết từng clip trong bảng ma trận.';
    if (id === 'jitter_transition' && liveMainStatus !== 'pass') {
      explanation =
        'LỖI THẬT TRÊN MAIN: openSimplexNoise.ts#simplex2D chưa gộp PR #274 (chia 6 thay vì 47, thiếu đỉnh phụ -> giật góc đầu). Sẽ tự động xanh hoàn toàn sau khi #274 gộp.';
    } else if (id === 'face_lip_blink_lookat') {
      explanation =
        'LỖI THẬT TRÊN MAIN: phonemeLipSync.ts#applyPhonemeVisemeToBands cộng cứng sàn +0,25 khiến miệng vẫn mở khi audio im lặng (đang giao cho thẻ KA13 của Mac).';
    } else if (id === 'foot_contact_skate') {
      explanation =
        'DỮ LIỆU CLIP VRMA THẬT TRÊN MAIN: chân dịch/trượt sát sàn > 4 cm trong thân clip (không phải lỗi ngưỡng — giữ để sửa clip hoặc thêm IK khoá chân ở đợt kế).';
    } else if (id === 'self_penetration') {
      explanation =
        'SAI KHÁC HÌNH HỌC MODEL × CLIP THẬT TRÊN MAIN: tay ăn sâu hơn biên nới tiếp xúc 5 cm trên đầu anime tỷ lệ lớn — giữ làm cảnh báo thật để rà soát pose tay-mặt.';
    } else if (id === 'joint_limits' || id === 'coverage_loop' || id === 'spring_bones') {
      explanation =
        'Cảnh báo dữ liệu thật trên main — đối chiếu bảng thời điểm & xương để quyết định sửa clip/rig.';
    }
    mainFindingsNotes.push(
      `[${def.label}] fail=${info.fail}, warn=${info.warn}, ${clipTag} — ${explanation} (Ví dụ: ${info.sampleMsg})`,
    );
  }
  if (mainFindingsNotes.length === 0) {
    mainFindingsNotes.push('Không có cảnh báo đỏ/vàng nào trên tập model × clip vừa chạy.');
  }

  return {
    pr274Contrast: {
      passed: pr274Passed,
      beforeStatus,
      afterStatus,
      liveMainStatus,
      beforeMaxStepDeg: Number(beforeStats.maxStepDeg.toFixed(3)),
      afterMaxStepDeg: Number(afterStats.maxStepDeg.toFixed(3)),
      liveMainMaxStepDeg: Number(liveMainStats.maxStepDeg.toFixed(3)),
      beforeHfRatio: Number(beforeStats.hf.toFixed(4)),
      afterHfRatio: Number(afterStats.hf.toFixed(4)),
      summary: pr274Passed
        ? `ĐẠT ĐỐI CHỨNG #274: trước #274 bị bắt ĐỎ (đỉnh giật ${beforeStats.maxStepDeg.toFixed(3)}°/khung, HF=${(beforeStats.hf * 100).toFixed(1)}%) → sau #274 sạch XANH (${afterStats.maxStepDeg.toFixed(3)}°/khung, HF=${(afterStats.hf * 100).toFixed(1)}%). Bản openSimplexNoise.ts hiện tại trên nhánh này: ${liveMainStatus.toUpperCase()} (${liveMainStats.maxStepDeg.toFixed(3)}°/khung).`
        : `KHÔNG ĐẠT ĐỐI CHỨNG #274: before=${beforeStatus} (${beforeStats.maxStepDeg.toFixed(3)}°), after=${afterStatus} (${afterStats.maxStepDeg.toFixed(3)}°).`,
    },
    faultInjections,
    allFaultsCaught: faultInjections.every((x) => x.passed),
    mainFindingsNotes,
  };
}

export interface RunAvatarQaSuiteOptions {
  readonly sampleRateHz?: number;
  readonly runCalibration?: boolean;
  readonly gitCommit?: string;
  readonly noiseFn?: (x: number, y: number) => number;
}

/** Chạy toàn bộ ma trận `models × clips` và sinh `AvatarQaReport` hoàn chỉnh. */
export function runAvatarQaSuite(
  models: readonly VrmRigData[],
  clips: readonly LoadedVrmaClip[],
  options: RunAvatarQaSuiteOptions = {},
): AvatarQaReport {
  const startMs = Date.now();
  const sampleRateHz = options.sampleRateHz ?? AVATAR_QA_THRESHOLDS.sampleRateHz;
  const idleClip =
    clips.find((c) => c.key === 'idle_breathe') ??
    clips.find((c) => c.key === 'idle') ??
    clips[0] ??
    null;

  const modelReports: QaModelReport[] = [];
  let overallStatus: QaStatus = 'pass';

  for (const rig of models) {
    const clipReports: QaClipReport[] = [];
    let modelStatus: QaStatus = 'pass';
    let passClips = 0;
    let warnClips = 0;
    let failClips = 0;

    for (const clip of clips) {
      const rep = evaluateClipOnRig(rig, clip, idleClip, {
        sampleRateHz,
        noiseFn: options.noiseFn,
      });
      clipReports.push(rep);
      modelStatus = worstStatus(modelStatus, rep.status);
      if (rep.status === 'fail') failClips += 1;
      else if (rep.status === 'warn') warnClips += 1;
      else passClips += 1;
    }

    overallStatus = worstStatus(overallStatus, modelStatus);
    modelReports.push({
      modelId: rig.id,
      modelLabel: rig.label,
      modelPath: rig.path,
      vrmVersion: rig.vrmVersion,
      boneCount: rig.boneNames.length,
      springCount: rig.springs.length,
      colliderCount: rig.colliders.length,
      expressionCount: rig.expressions.length,
      restHeightM: Number(rig.restHeightM.toFixed(3)),
      status: modelStatus,
      clips: clipReports,
      summary: {
        totalClips: clipReports.length,
        passClips,
        warnClips,
        failClips,
      },
    });
  }

  let calibration: QaCalibrationReport | undefined;
  if (options.runCalibration !== false && models.length > 0 && idleClip) {
    calibration = runCalibrationSuite(models[0], idleClip, modelReports);
  }

  return {
    schemaVersion: 'ka22-v1',
    generatedAtIso: new Date().toISOString(),
    gitCommit: options.gitCommit,
    sampleRateHz,
    durationMs: Date.now() - startMs,
    overallStatus,
    thresholds: AVATAR_QA_THRESHOLDS,
    checkDefinitions: QA_CHECK_DEFINITIONS,
    models: modelReports,
    calibration,
  };
}
