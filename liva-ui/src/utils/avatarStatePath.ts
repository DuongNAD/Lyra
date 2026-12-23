/**
 * Đường tay lúc đổi giữa đứng yên, nghĩ, nghe và nói.
 *
 * Trộn thẳng hai tư thế (slerp) kéo bàn tay đi ngang trước vùng dưới thắt lưng. Giữa đường, hai cánh tay được
 * xoay thêm cho vòng ra ngoài thân; ở hai đầu phần xoay thêm bằng 0 nên tư thế giữ không đổi. Phần này chỉ phụ
 * thuộc mức trộn đang có, nên đổi ý giữa chừng thì tay đi ngược đúng đường cũ, không nhảy.
 */
import * as THREE from 'three';
import { DEFAULT_ARM_LENGTHS } from './avatarArmLimits';
import { ARM_BONE_PATTERN } from './avatarArmFade';

type Angles = [number, number, number];
export type ArmBow = Readonly<Record<string, readonly [number, number, number]>>;

/** Xoay thêm (radian, Euler XYZ, nhân sau) ở mức trộn giữa đường. Bảng `think`: dáng nghĩ, tay đi xa nhất. */
export const STATE_ARM_BOW: { think: ArmBow; chat: ArmBow } = {
  think: {
    leftUpperArm: [-0.668, -0.24, 0.412], leftLowerArm: [-0.049, -0.633, 0.305],
    rightUpperArm: [-0.076, -0.044, -0.071], rightLowerArm: [0.073, 0.075, -0.7],
  },
  chat: {
    leftUpperArm: [-0.004, -0.002, -0.015], leftLowerArm: [0.047, -0.119, 0.296],
    rightUpperArm: [-0.142, 0.071, -0.4], rightLowerArm: [0.083, 0.45, -0.45],
  },
};

/** 0 ở hai đầu, 0,5 ở giữa đường. */
export const bowShape = (weight: number): number => (weight > 0 && weight < 1 ? 2 * weight * (1 - weight) : 0);

const q = new THREE.Quaternion();
const extra = new THREE.Quaternion();
const e = new THREE.Euler();

/** Trả tư thế đã vòng tay ra ngoài. `think` và `chat` là `bowShape` của mức trộn tương ứng. */
export function bowArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  pose: P,
  think: number,
  chat: number,
): P {
  if (think <= 0 && chat <= 0) return pose;
  const out: Record<string, Angles> = { ...(pose as unknown as Record<string, Angles>) };
  for (const bone of Object.keys(STATE_ARM_BOW.think)) {
    const a = STATE_ARM_BOW.think[bone];
    const b = STATE_ARM_BOW.chat[bone];
    const now = out[bone] ?? [0, 0, 0];
    q.setFromEuler(e.set(now[0], now[1], now[2], 'XYZ'));
    extra.setFromEuler(e.set(a[0] * think + b[0] * chat, a[1] * think + b[1] * chat, a[2] * think + b[2] * chat, 'XYZ'));
    e.setFromQuaternion(q.multiply(extra), 'XYZ');
    out[bone] = [e.x, e.y, e.z];
  }
  return out as unknown as P;
}

/**
 * Lệch pha khi trộn tay, tính trên tiến độ thẳng 0..1 của lớp. Khuỷu gập trước (xong ở `lowerEnd`), cánh tay
 * trên rời sườn sau (bắt đầu ở `upperStart`), tay phải đi sau tay trái `lag`. Lúc rút ra tiến độ chạy ngược:
 * tay phải rời cằm trước, cánh tay trên hạ xuống sát sườn rồi khuỷu mới duỗi.
 */
export const STATE_ARM_PHASE = { upperStart: 0.191, lowerEnd: 0.92, lag: 0.09 };

const smoother = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * x * (x * (x * 6 - 15) + 10));

/** Mức trộn của một xương tay ở tiến độ `progress`. Shoulder đi cùng cánh tay trên; cổ tay, ngón đi cùng khuỷu. */
export function armBlendWeight(progress: number, bone: string): number {
  const { upperStart, lowerEnd, lag } = STATE_ARM_PHASE;
  const right = bone.startsWith('right');
  const upper = /Shoulder|UpperArm/.test(bone);
  const from = (upper ? upperStart : 0) + (right ? lag : 0);
  const to = upper ? (right ? 1 : 1 - lag) : Math.min(1, lowerEnd + (right ? lag : 0));
  return smoother((progress - from) / Math.max(to - from, 1e-3));
}

const qa = new THREE.Quaternion();
const qb = new THREE.Quaternion();

/** Ghi đè các xương tay của `out` bằng mức trộn lệch pha giữa `base` và `target`. */
export function phaseArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  out: P,
  base: P,
  target: P,
  progress: number,
): P {
  if (progress <= 0 || progress >= 1) return out;
  const next: Record<string, Angles> = { ...(out as unknown as Record<string, Angles>) };
  for (const bone of Object.keys(next)) {
    if (!ARM_BONE_PATTERN.test(bone)) continue;
    const a = base[bone] ?? [0, 0, 0];
    const b = target[bone] ?? [0, 0, 0];
    qa.setFromEuler(e.set(a[0], a[1], a[2], 'XYZ'));
    qb.setFromEuler(e.set(b[0], b[1], b[2], 'XYZ'));
    e.setFromQuaternion(qa.slerp(qb, armBlendWeight(progress, bone)), 'XYZ');
    next[bone] = [e.x, e.y, e.z];
  }
  return next as unknown as P;
}

/** Cổ tay thấp hơn vai ngần này (mét) là tay đang buông; tay buông dài 0,47 m, tay giơ ngang ngực khoảng 0,2 m. */
const HANGING_M = 0.33;

export function isArmHanging(
  pose: Readonly<Partial<Record<string, readonly [number, number, number]>>>,
  side: 'left' | 'right',
): boolean {
  const s = side === 'left' ? 1 : -1;
  const at = (bone: string) => {
    const a = pose[bone] ?? [0, 0, 0];
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(a[0], a[1], a[2], 'XYZ'));
  };
  const upper = at(`${side}UpperArm`);
  const fore = upper.clone().multiply(at(`${side}LowerArm`));
  const y = new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0).applyQuaternion(upper).y
    + new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.lower, 0, 0).applyQuaternion(fore).y;
  return y < -HANGING_M;
}

/**
 * Tay giữa dáng của cử chỉ (`progress` 0) và dáng trạng thái đang giữ (1). Bên tay đang buông trong cử chỉ
 * đi theo đường đổi trạng thái (khuỷu gập trước, vòng ngoài hông); bên đang giơ thì đi thẳng, hạ xuống rồi
 * mới lên lại là một nhịp thừa.
 */
export function gestureStateArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  out: P,
  gesture: P,
  state: P,
  progress: number,
  kind: 'think' | 'chat',
): P {
  const p = Math.min(1, Math.max(0, progress));
  const s = smoother(p);
  const mixed: Record<string, Angles> = {};
  for (const bone of Object.keys({ ...gesture, ...state })) {
    if (!ARM_BONE_PATTERN.test(bone)) continue;
    const a = gesture[bone] ?? [0, 0, 0];
    const b = state[bone] ?? [0, 0, 0];
    qa.setFromEuler(e.set(a[0], a[1], a[2], 'XYZ'));
    qb.setFromEuler(e.set(b[0], b[1], b[2], 'XYZ'));
    e.setFromQuaternion(qa.slerp(qb, s), 'XYZ');
    mixed[bone] = [e.x, e.y, e.z];
  }
  // Đường của `avatarStatePath` tính từ dáng buông (0) lên dáng trạng thái (1): đúng chiều `progress` ở đây.
  const path = bowArms(
    phaseArms(mixed as unknown as P, gesture, state, p),
    kind === 'think' ? bowShape(s) : 0,
    kind === 'chat' ? bowShape(s) : 0,
  ) as unknown as Record<string, Angles>;
  const next: Record<string, Angles> = { ...(out as unknown as Record<string, Angles>) };
  for (const side of ['left', 'right'] as const) {
    const from = isArmHanging(gesture, side) ? path : mixed;
    for (const bone of Object.keys(mixed)) if (bone.startsWith(side)) next[bone] = from[bone];
  }
  return next as unknown as P;
}
