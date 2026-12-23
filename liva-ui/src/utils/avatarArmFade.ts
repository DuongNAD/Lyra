/**
 * Thời gian trộn tay của cử chỉ theo quãng bàn tay phải đi: trộn 0,15-0,35 s cho một quãng nửa mét
 * (đang khoanh tay mà gật đầu) làm bàn tay chạy 6-8 cm mỗi khung.
 */
import * as THREE from 'three';
import { DEFAULT_ARM_LENGTHS } from './avatarArmLimits';

/** Đỉnh tốc độ của smootherstep là 1,875/T; giữ phần do trộn dưới 2,2 cm mỗi khung 60 Hz, chừa 1,8 cm cho chính clip. */
export const ARM_FADE_S_PER_M = 1.875 / (60 * 0.022);
/** Nối cử chỉ: clip mở đầu từ tư thế buông và lên dáng trong khoảng 1 s; đích sớm hơn thì tay chúi giữa đường. */
export const ARM_CHAIN_MIN_S = 1.1;
/** Trần chung; cử chỉ thật đi xa nhất (1,36 m) cần ~1,7 s, thấp hơn là tay không tới được dáng của clip. */
export const ARM_FADE_MAX_S = 2;
/** Mỗi đầu không quá ngần này phần thời lượng, để còn đoạn giữ dáng. */
export const ARM_FADE_MAX_SHARE = 0.45;

/** Cử chỉ của đầu: tay không mang nghĩa nên được đi một phần đường, và nối thì tay cũ cứ buông về. */
export const isHeadGesture = (name: string): boolean => /^(nod|shake|tilt)/.test(name);

/** Trần riêng (mét mỗi khung 60 Hz): giật mình mà trộn chậm theo đường tay thì thành ì. */
const ARM_STEP_M: Readonly<Record<string, number>> = { startle: 0.15 };
export const armStepM = (name: string): number => ARM_STEP_M[name] ?? 1.875 / (60 * ARM_FADE_S_PER_M);

/** Đoạn đầu clip phát nhanh gấp đôi (giây): tay của `lyra_startle` mất 0,5 s mới lên tới, giật mình thì phải 0,3 s. */
const ATTACK_S: Readonly<Record<string, number>> = { startle: 0.25 };
export const gestureClipTime = (name: string, time: number): number => time + Math.min(time, ATTACK_S[name] ?? 0);

export const ARM_BONE_PATTERN = /Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little/;

type Angles = readonly [number, number, number];
type ArmPose = Readonly<Partial<Record<string, Angles>>>;

const quat = (angles?: Angles) =>
  new THREE.Quaternion().setFromEuler(new THREE.Euler(angles?.[0] ?? 0, angles?.[1] ?? 0, angles?.[2] ?? 0, 'XYZ'));

function handAt(side: 'left' | 'right', upper: THREE.Quaternion, lower: THREE.Quaternion): THREE.Vector3 {
  const s = side === 'left' ? 1 : -1;
  const fore = upper.clone().multiply(lower);
  return new THREE.Vector3(s * (DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand), 0, 0)
    .applyQuaternion(fore)
    .add(new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0).applyQuaternion(upper));
}

/** Đường bàn tay đi (mét, tính từ vai) khi trộn từ tư thế này sang tư thế kia; lấy tay đi xa hơn. */
export function armTravelM(from: ArmPose, to: ArmPose, steps = 6): number {
  let far = 0;
  for (const side of ['left', 'right'] as const) {
    const [u0, u1] = [quat(from[`${side}UpperArm`]), quat(to[`${side}UpperArm`])];
    const [l0, l1] = [quat(from[`${side}LowerArm`]), quat(to[`${side}LowerArm`])];
    let last = handAt(side, u0, l0);
    let length = 0;
    for (let i = 1; i <= steps; i += 1) {
      const next = handAt(side, u0.clone().slerp(u1, i / steps), l0.clone().slerp(l1, i / steps));
      length += next.distanceTo(last);
      last = next;
    }
    far = Math.max(far, length);
  }
  return far;
}

/** Không bao giờ ngắn hơn thời gian trộn đã khai cho clip. */
export function armFadeS(
  travelM: number,
  specS: number,
  durationS: number = Infinity,
  stepM?: number,
): number {
  const perM = stepM ? 1.875 / (60 * stepM) : ARM_FADE_S_PER_M;
  return Math.max(specS, Math.min(travelM * perM, ARM_FADE_MAX_S, durationS * ARM_FADE_MAX_SHARE));
}

/** Cử chỉ ngắn không kịp đưa tay đi hết đường thì chỉ đưa một phần: gật đầu lúc đang khoanh tay không quăng tay xuống. */
export function armShare(travelM: number, fadeS: number): number {
  return travelM > 0 ? Math.min(1, fadeS / (travelM * ARM_FADE_S_PER_M)) : 1;
}
