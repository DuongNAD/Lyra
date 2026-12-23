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
  return wristBelowShoulder(pose, side) > HANGING_M;
}

/** 0 là tay buông, 1 là tay giơ; quãng giữa 8 cm để đổi đường đi không nhảy. */
function raisedness(
  pose: Readonly<Partial<Record<string, readonly [number, number, number]>>>,
  side: 'left' | 'right',
): number {
  return smoother(Math.min(1, Math.max(0, (HANGING_M - wristBelowShoulder(pose, side)) / 0.08)));
}

/** 0 là cổ tay ở ngang vai trở ra sau (tay chắp lưng, chống hông), 1 là tay đưa ra trước hẳn. */
function frontness(
  pose: Readonly<Partial<Record<string, readonly [number, number, number]>>>,
  side: 'left' | 'right',
): number {
  return smoother(Math.min(1, Math.max(0, (wristFromShoulder(pose, side).z - 0.02) / 0.1)));
}

function wristBelowShoulder(
  pose: Readonly<Partial<Record<string, readonly [number, number, number]>>>,
  side: 'left' | 'right',
): number {
  return -wristFromShoulder(pose, side).y;
}

function wristFromShoulder(
  pose: Readonly<Partial<Record<string, readonly [number, number, number]>>>,
  side: 'left' | 'right',
): THREE.Vector3 {
  const s = side === 'left' ? 1 : -1;
  const at = (bone: string) => {
    const a = pose[bone] ?? [0, 0, 0];
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(a[0], a[1], a[2], 'XYZ'));
  };
  const upper = at(`${side}UpperArm`);
  const fore = upper.clone().multiply(at(`${side}LowerArm`));
  return new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0).applyQuaternion(upper)
    .add(new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.lower, 0, 0).applyQuaternion(fore));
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

type StateLayer = { pose: Readonly<Partial<Record<string, readonly [number, number, number]>>> | null; weight: number };

/** Hai dáng tay trộn thẳng theo `share` (0 là `a`, 1 là `b`), tăng giảm tốc mượt. */
function mixArms(a: StateLayer, b: StateLayer): StateLayer {
  if (!a.pose || a.weight <= 0) return b;
  if (!b.pose || b.weight <= 0) return a;
  const s = smoother(b.weight / (a.weight + b.weight));
  const pose: Record<string, Angles> = {};
  for (const bone of Object.keys({ ...a.pose, ...b.pose })) {
    if (!ARM_BONE_PATTERN.test(bone)) continue;
    const x = a.pose[bone] ?? [0, 0, 0];
    const y = b.pose[bone] ?? [0, 0, 0];
    qa.setFromEuler(e.set(x[0], x[1], x[2], 'XYZ'));
    qb.setFromEuler(e.set(y[0], y[1], y[2], 'XYZ'));
    e.setFromQuaternion(qa.slerp(qb, s), 'XYZ');
    pose[bone] = [e.x, e.y, e.z];
  }
  return { pose, weight: Math.min(1, a.weight + b.weight) };
}

/**
 * Tay của ba lớp trạng thái (nghĩ, nói, nghe) tính chung. Một lớp đơn lẻ thì đi đường của `phaseArms` từ dáng
 * buông. Đổi thẳng giữa nghĩ và nói/nghe thì xét từng tay: tay còn giơ ở dáng nói/nghe đi thẳng từ dáng này
 * sang dáng kia; tay buông ở đó đi đúng đường rời (vào) dáng nghĩ. Chồng hai đường lên nhau thì cẳng tay duỗi
 * ra khi cánh tay trên còn đang nâng, hai tay dang sang hai bên.
 */
export function stateArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  out: P,
  rest: P,
  think: StateLayer,
  speak: StateLayer,
  listen: StateLayer,
): P {
  const chat = mixArms(listen, speak);
  // Hai lớp dở dang cộng đủ 1 vẫn phải ra dáng trộn: `phaseArms` ở đúng 1 trả `out`, mà `out` còn lớp nghe, nói
  // chồng lên dáng nghĩ, tay nhảy một khung.
  const along = (base: P, target: P, progress: number) => phaseArms(out, base, target, Math.min(progress, 1 - 1e-9));
  const thinking = think.pose !== null && think.weight > 0;
  const chatting = chat.pose !== null && chat.weight > 0;
  if (!thinking && !chatting) return out;
  const path = (layer: StateLayer, share: number) => {
    const total = Math.min(1, layer.weight);
    const bow = bowShape(smoother(total));
    return bowArms(along(rest, { ...rest, ...layer.pose }, total), bow * share, bow * (1 - share));
  };
  const chatOnly = path(chat, 0);
  if (!thinking) return chatOnly;
  if (!chatting) return path(think, 1);
  const direct = path(mixArms(think, chat), think.weight / (think.weight + chat.weight));
  const chatRest = along(rest, { ...rest, ...chat.pose }, chat.weight);
  // Đường rời dáng nghĩ lấy dáng nói/nghe làm chỗ đến, nên hết dáng nghĩ là khớp đúng dáng đó.
  const total = Math.min(1, think.weight);
  const solo = bowArms(
    // Không lấy `chatOnly`: vòng tay của nói/nghe tính cho đường đi từ đứng yên, cộng ở đây là hai tay dang ra.
    along(chatRest, { ...rest, ...think.pose }, total), bowShape(smoother(total)),
    bowShape(smoother(Math.min(1, chat.weight))) * (1 - smoother(Math.min(1, total * 3))),
  ) as unknown as Record<string, Angles>;
  const next: Record<string, Angles> = { ...(direct as unknown as Record<string, Angles>) };
  for (const side of ['left', 'right'] as const) {
    const keep = 1 - raisedness(chat.pose!, side);
    for (const bone of Object.keys(next)) {
      if (!bone.startsWith(side) || !ARM_BONE_PATTERN.test(bone)) continue;
      const a = next[bone];
      const b = solo[bone] ?? [0, 0, 0];
      qa.setFromEuler(e.set(a[0], a[1], a[2], 'XYZ'));
      qb.setFromEuler(e.set(b[0], b[1], b[2], 'XYZ'));
      e.setFromQuaternion(qa.slerp(qb, keep), 'XYZ');
      next[bone] = [e.x, e.y, e.z];
    }
  }
  return next as unknown as P;
}

/** Dáng trung gian của `armsFromHanging`: cánh tay trên đưa ra trước chừng này (độ), khuỷu gập tối đa chừng này. */
const DEG = Math.PI / 180;
const VIA_FORWARD_DEG = 6;
const VIA_FLEX_DEG = 92;
/** Gập từ chừng này trở lên thì W dang, xoay cánh tay đủ mức; đích gần buông thì W về sát tư thế buông. */
const VIA_FULL_AT_DEG = 75;
/** Cánh tay trên dang và xoay ngoài chừng này ở W, để bàn tay đi lên phía ngoài hông, không vào giữa thân. */
const VIA_ABDUCT_DEG = 10;
const VIA_TWIST_DEG = 40;
/** Thêm vào W khi hạ một tay đang giơ ra ngoài. */
const VIA_LOWER_ABDUCT_DEG = 4;
const VIA_LOWER_TWIST_DEG = 25;
/** Và bớt gập khuỷu chừng này: gập đủ thì cẳng tay chĩa ra trước, bàn tay quét ngang trước eo. */
const VIA_LOWER_UNBEND = 0.7;
/** Lúc nhả giữa chừng tay đi từ dáng bất kỳ (bàn tay hay ở gần giữa), nên W dang và xoay ngoài nhiều hơn. */
const VIA_RELEASE_ABDUCT_DEG = 20;
const VIA_RELEASE_TWIST_DEG = 45;
/** Phần độ gập khuỷu đang có được trừ khỏi góc gập của W; trừ hết thì ngón giữa lọt vùng thắt lưng. */
const VIA_BEND_DISCOUNT = 0.6;
/** Gập quá mức tay buông (dáng buồn đang đưa tay lên) thì phần dư trừ gấp đôi, không thì `sad_comfort` vọt lên ngang vai. */
const VIA_HANGING_BEND_DEG = 27;
const VIA_RAISED_DISCOUNT = 2;

const qc = new THREE.Quaternion();
const qd = new THREE.Quaternion();
const qe = new THREE.Quaternion();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const AXIS_Y = new THREE.Vector3(0, 1, 0);

/** Nhớ chiều quaternion hai đầu của một lượt nhả, để đường đi không lật giữa chừng. */
export type ArmPathMemory = Map<string, { rest: THREE.Quaternion; to: THREE.Quaternion }>;

const negate = (q: THREE.Quaternion) => q.set(-q.x, -q.y, -q.z, -q.w);

/** Slerp giữ nguyên dấu hai đầu (không tự chọn đường ngắn). Ghi kết quả vào `from`. */
function slerpKept(from: THREE.Quaternion, to: THREE.Quaternion, t: number): THREE.Quaternion {
  const angle = Math.acos(Math.min(1, Math.max(-1, from.dot(to))));
  const sin = Math.sin(angle);
  if (sin < 1e-4) return from.slerp(to, t);
  const a = Math.sin((1 - t) * angle) / sin;
  const b = Math.sin(t * angle) / sin;
  return from.set(a * from.x + b * to.x, a * from.y + b * to.y, a * from.z + b * to.z, a * from.w + b * to.w).normalize();
}

/**
 * Đường giữa tay buông và dáng tay của cử chỉ, đi như người thật: cánh tay trên giữ sát sườn, khuỷu gập trước
 * cho cẳng tay chĩa ra trước (dáng trung gian W), rồi mới tới đích. Bézier bậc hai trên quaternion, chiều ra
 * chạy ngược đúng đường vào. `progress` 0 là đứng yên, 1 là đúng dáng `pose`. Chỉ đổi cánh tay trên và cẳng
 * tay; vai, cổ tay, ngón và tay vốn đang buông ở dáng đó giữ cách trộn thẳng trong `out`.
 */
export function armsFromHanging<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  out: P,
  rest: P,
  pose: P,
  progress: number,
  soft = false,
  memory?: ArmPathMemory,
  hang?: P,
  lower: boolean | 'wide' = false,
): P {
  const t = smoother(Math.min(1, Math.max(0, progress)));
  const next: Record<string, Angles> = { ...(out as unknown as Record<string, Angles>) };
  const target = { ...rest, ...pose };
  for (const side of ['left', 'right'] as const) {
    if (isArmHanging(target, side)) continue;
    const s = side === 'left' ? 1 : -1;
    // Đích thấp hơn khuỷu thì W gập ít lại cho ngang đích, khỏi nhấc quá rồi hạ.
    const deep = (wristBelowShoulder(target, side) - DEFAULT_ARM_LENGTHS.upper) / DEFAULT_ARM_LENGTHS.lower;
    const want = Math.min(VIA_FLEX_DEG, Math.acos(Math.min(1, Math.max(-1, deep))) / DEG);
    const lr = (hang ?? rest)[`${side}LowerArm`] ?? [0, 0, 0];
    const bend = new THREE.Vector3(1, 0, 0).applyQuaternion(qa.setFromEuler(e.set(lr[0], lr[1], lr[2], 'XYZ'))).angleTo(AXIS_X) / DEG;
    // Trừ bớt độ gập tay đang có (tay buông gập sẵn ~25 độ, dáng buồn gập hơn), không thì W nhấc quá đích rồi hạ.
    const flex = Math.max(0, want - VIA_BEND_DISCOUNT * Math.min(bend, VIA_HANGING_BEND_DEG)
      - VIA_RAISED_DISCOUNT * Math.max(0, bend - VIA_HANGING_BEND_DEG));
    const k = Math.min(1, flex / VIA_FULL_AT_DEG);
    // Hạ tay đang ở ngoài (vẫy) thì giữ nó ngoài hông: W dang và xoay ngoài thêm, không quét ngang trước eo.
    const sideways = lower ? smoother(Math.min(1, Math.max(0, (s * wristFromShoulder(target, side).x - 0.05) / 0.15))) : 0;
    // 'wide': tay giơ cao ở gần giữa mà hạ xuống vẫn quét ngang eo (chuckle), ép W rộng cho riêng tay đó.
    const wide = lower === 'wide' ? smoother(Math.min(1, Math.max(0, (0.22 - wristBelowShoulder(target, side)) / 0.1))) : sideways;
    const abduct = memory ? VIA_RELEASE_ABDUCT_DEG : VIA_ABDUCT_DEG + wide * VIA_LOWER_ABDUCT_DEG;
    const twist = memory ? VIA_RELEASE_TWIST_DEG : VIA_TWIST_DEG + wide * VIA_LOWER_TWIST_DEG;
    for (const part of ['UpperArm', 'LowerArm'] as const) {
      const bone = `${side}${part}`;
      const a = rest[bone] ?? [0, 0, 0];
      const b = target[bone] ?? [0, 0, 0];
      qa.setFromEuler(e.set(a[0], a[1], a[2], 'XYZ'));
      qb.setFromEuler(e.set(b[0], b[1], b[2], 'XYZ'));
      if (part === 'UpperArm') qc.setFromAxisAngle(AXIS_X, -(k * VIA_FORWARD_DEG) * DEG);
      else qc.setFromAxisAngle(AXIS_Y, -s * (flex * (1 - VIA_LOWER_UNBEND * wide)) * DEG);
      const hb = hang ? (hang as Readonly<Partial<Record<string, readonly [number, number, number]>>>)[bone] ?? [0, 0, 0] : a;
      qc.multiply(qe.setFromEuler(e.set(hb[0], hb[1], hb[2], 'XYZ')));
      if (part === 'UpperArm') {
        qd.setFromAxisAngle(AXIS_Z, s * (k * abduct) * DEG);
        qc.premultiply(qd).multiply(qd.setFromAxisAngle(AXIS_X, -(k * twist) * DEG));
      }
      // Dáng nền đổi trong lúc nhả (tâm trạng đang vào) có thể làm hai đầu cách nhau quá nửa vòng: slerp
      // đường ngắn sẽ lật chiều và tay nhảy. Có `memory` thì giữ chiều đã chọn từ hình đầu.
      if (memory) {
        const kept = memory.get(bone);
        if (kept) {
          if (qc.dot(kept.rest) < 0) negate(qc);
          if (qa.dot(qc) < 0) negate(qa);
          if (qb.dot(kept.to) < 0) negate(qb);
          kept.rest.copy(qc);
        } else {
          if (qa.dot(qc) < 0) negate(qc);
          if (qc.dot(qb) < 0) negate(qb);
          memory.set(bone, { rest: qc.clone(), to: qb.clone() });
        }
        slerpKept(qd.copy(qc), qb, t);
        slerpKept(slerpKept(qa, qc, t), qd, t);
      } else {
        qd.copy(qc).slerp(qb, t);
        qa.slerp(qc, t).slerp(qd, t);
      }
      // `soft`: đích đổi theo từng hình (dáng đứng theo tâm trạng), nên pha dần theo độ giơ thay vì bật/tắt.
      if (soft) {
        const straight = (out as Readonly<Partial<Record<string, readonly [number, number, number]>>>)[bone] ?? [0, 0, 0];
        qa.slerp(qd.setFromEuler(e.set(straight[0], straight[1], straight[2], 'XYZ')), 1 - raisedness(target, side) * frontness(target, side));
      }
      e.setFromQuaternion(qa, 'XYZ');
      next[bone] = [e.x, e.y, e.z];
    }
  }
  return next as unknown as P;
}

const MAX_SPREAD_DEG = 28;
const CHEST_CLEAR = 0.35;
/** Cổ tay đích lệch vào giữa thân từ mức đầu thì bắt đầu tính là đi vào, từ mức sau là đi vào hẳn. */
const INWARD_FROM_M = 0.02;
const INWARD_FULL_M = 0.11;
const smoothstep = (x: number) => { const k = Math.min(1, Math.max(0, x)); return k * k * (3 - 2 * k); };
/** Độ cao cổ tay đích so với vai: tới mức đầu còn là ngang bụng, từ mức sau là lên ngực. */
const BELLY_TOP_Y = -0.14;
const CHEST_Y = -0.12;
/** Đích cao tới đây là lên mặt: tay đi lối trước như khi ngang bụng, không thì quệt qua vạt áo ngực. */
const FACE_Y = -0.02;
/** Lúc mới rời eo bàn tay tách ra ngoài chừng này rồi mới đi. */
const LEAVE_HIP = 0.025;

/** Xoay khuỷu quanh trục vai-cổ tay (cổ tay đứng yên) góc nhỏ nhất đủ để cánh tay trên dang không quá `limit`. */
function tuckElbow(u: THREE.Quaternion, axis: THREE.Vector3, limit: number, spread: (q: THREE.Quaternion) => number): void {
  if (spread(u) <= limit) return;
  const turned = (deg: number) => new THREE.Quaternion().setFromAxisAngle(axis, deg * DEG).multiply(u);
  let best = 0;
  let least = spread(u);
  for (let deg = 3; deg <= 90; deg += 3) {
    for (const side of [deg, -deg]) {
      const now = spread(turned(side));
      if (now <= limit) {
        let inside = side;
        let outside = side - Math.sign(side) * 3;
        for (let i = 0; i < 6; i += 1) {
          const mid = (inside + outside) / 2;
          if (spread(turned(mid)) <= limit) inside = mid;
          else outside = mid;
        }
        u.copy(turned(inside));
        return;
      }
      if (now < least) {
        least = now;
        best = side;
      }
    }
  }
  u.copy(turned(best));
}

const spreadDeg = (s: number, q: THREE.Quaternion) => {
  const d = new THREE.Vector3(s, 0, 0).applyQuaternion(q);
  return Math.atan2(s * d.x, -d.y) / DEG;
};

/** Cổ tay (tính từ vai) của cánh tay trên `u` và cẳng tay `l`. */
function wristAt(s: number, u: THREE.Quaternion, l: THREE.Quaternion): THREE.Vector3 {
  return new THREE.Vector3(s * (DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand), 0, 0)
    .applyQuaternion(l)
    .add(new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0))
    .applyQuaternion(u);
}

/** Sửa `u`, `l` cho cổ tay tới `target`: gập khuỷu đủ tầm, xoay cả cánh tay, giữ độ dang không quá `limit`. */
function reachWrist(side: 'left' | 'right', u: THREE.Quaternion, l: THREE.Quaternion, target: THREE.Vector3, limit: number): void {
  const s = side === 'left' ? 1 : -1;
  const upper = DEFAULT_ARM_LENGTHS.upper;
  const fore = DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand;
  const along = new THREE.Vector3(s, 0, 0);
  const bent = along.clone().applyQuaternion(l);
  const hinge = new THREE.Vector3().crossVectors(along, bent);
  if (hinge.lengthSq() > 1e-8) {
    const cos = (target.lengthSq() - upper * upper - fore * fore) / (2 * upper * fore);
    const delta = Math.acos(Math.min(1, Math.max(-1, cos))) - along.angleTo(bent);
    l.premultiply(new THREE.Quaternion().setFromAxisAngle(hinge.normalize(), delta));
  }
  const toward = target.clone().normalize();
  u.premultiply(new THREE.Quaternion().setFromUnitVectors(wristAt(s, u, l).normalize(), toward));
  tuckElbow(u, toward, limit, (q) => spreadDeg(s, q));
}

/** Lúc còn giữ dáng chống hông để chờ cử chỉ kế: bàn tay tách khỏi eo, thân đổi tư thế thì không lún vào hông. */
export function easeOffHips<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(held: P, k: number): P {
  const next: Record<string, Angles> = { ...(held as unknown as Record<string, Angles>) };
  for (const side of ['left', 'right'] as const) {
    const s = side === 'left' ? 1 : -1;
    const read = (bone: string) => {
      const a = held[`${side}${bone}`] ?? [0, 0, 0];
      return new THREE.Quaternion().setFromEuler(new THREE.Euler(a[0], a[1], a[2], 'XYZ'));
    };
    const u = read('UpperArm');
    const l = read('LowerArm');
    const want = wristAt(s, u, l);
    want.x += s * LEAVE_HIP * k;
    reachWrist(side, u, l, want, spreadDeg(s, u));
    for (const [bone, q] of [['UpperArm', u], ['LowerArm', l]] as const) {
      e.setFromQuaternion(q, 'XYZ');
      next[`${side}${bone}`] = [e.x, e.y, e.z];
    }
  }
  return next as unknown as P;
}

/**
 * Rời dáng chống hông: cổ tay đi từ eo tới đích gần như đường thẳng, khuỷu gập theo. Trộn góc khớp thì tay đưa
 * ra trước ngang thắt lưng rồi mới lên. Vào giữa thân thì ra trước xong mới sang ngang.
 * Chỉ đổi cánh tay trên và cẳng tay.
 */
export function lineArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  out: P,
  from: P,
  to: P,
  progress: number,
): P {
  const t = smoother(Math.min(1, Math.max(0, progress)));
  const next: Record<string, Angles> = { ...(out as unknown as Record<string, Angles>) };
  for (const side of ['left', 'right'] as const) {
    const s = side === 'left' ? 1 : -1;
    const read = (pose: P, bone: string) => {
      const a = pose[`${side}${bone}`] ?? [0, 0, 0];
      return new THREE.Quaternion().setFromEuler(new THREE.Euler(a[0], a[1], a[2], 'XYZ'));
    };
    const [u0, l0, u1, l1] = [read(from, 'UpperArm'), read(from, 'LowerArm'), read(to, 'UpperArm'), read(to, 'LowerArm')];
    const a = wristAt(s, u0, l0);
    const b = wristAt(s, u1, l1);
    // Lên trước; ra xa giữa thân thì sang ngang sớm, vào giữa thì ra trước xong mới sang.
    const early = 1 - (1 - t) ** 4;
    // Tay đi vào phía giữa thân (0..1). Đích còn đổi trong lúc đi (dáng trạng thái đang vào) nên phải liên tục:
    // bật tắt theo một ngưỡng thì cổ tay nhảy đúng khung đích vượt ngưỡng.
    const inward = smoothstep((s * (a.x - b.x) - INWARD_FROM_M) / (INWARD_FULL_M - INWARD_FROM_M));
    const depth = t + (early - t) * inward;
    const want = a.clone().lerp(b, t);
    // Đích ngang ngực thì sang ngang luôn (thân ở cao hơn đã có đoạn vồng ra trước), ngang tầm bụng thì sang sau.
    const rise = smoothstep((b.y - BELLY_TOP_Y) / (CHEST_Y - BELLY_TOP_Y)) * smoothstep((FACE_Y - b.y) / (FACE_Y - CHEST_Y));
    want.x = a.x + (b.x - a.x) * (early + (t * t + (early - t * t) * rise - early) * inward);
    want.z = a.z + (b.z - a.z) * depth;
    want.x += s * LEAVE_HIP * Math.sin(Math.PI * Math.min(1, 2 * t)) ** 2;
    if (b.y > a.y) {
      want.y = a.y + (b.y - a.y) * early;
      // Lên tới ngực thì vồng ra trước một chút, không thì bàn tay đi xuyên ngực áo.
      want.z += (b.y - a.y) * CHEST_CLEAR * Math.sin(Math.PI * t) ** 2;
    }
    const spread = (q: THREE.Quaternion) => spreadDeg(s, q);
    // Cánh tay trên dang không quá mức đang có, khép dần về ngưỡng (đích rộng hơn thì theo đích).
    const from0 = spread(u0);
    const limit = from0 + (Math.max(MAX_SPREAD_DEG, spread(u1)) - from0) * t;
    // Vào giữa thân thì khuỷu cũng đi trước theo, không thì giữa cẳng tay cắt qua bụng.
    const u = u0.clone().slerp(u1, depth);
    const l = l0.clone().slerp(l1, depth);
    reachWrist(side, u, l, want, limit);
    for (const [bone, q] of [['UpperArm', u], ['LowerArm', l]] as const) {
      e.setFromQuaternion(q, 'XYZ');
      next[`${side}${bone}`] = [e.x, e.y, e.z];
    }
  }
  return next as unknown as P;
}
