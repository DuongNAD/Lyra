/**
 * Giới hạn khớp người cho cổ tay, cẳng tay và khuỷu, trên quaternion của xương chuẩn hoá VRM 1.0
 * (tư thế chữ T: tay trái chỉ +x, tay phải -x, lòng bàn tay úp, ngón cái về trước).
 *
 * `limitArmTracks` chạy một lần cho cả clip: chỗ nào vượt thì xoay khuỷu quanh đường vai - cổ tay, chuyển xoắn
 * sang cẳng tay, kẹp phần còn lại rồi giải lại hai đoạn để khớp gốc ngón (chỗ chạm) đứng yên.
 * `limitWristPose` kẹp một tư thế sau khi đã cộng mọi lớp lúc chạy.
 */
import * as THREE from 'three';

export const ARM_LIMITS = {
  /** Bẻ ngang cổ tay (độ). */
  side: 20,
  /** Gập hoặc ngửa cổ tay. */
  flex: 60,
  /** Gập cho động tác tay chạm đầu, tóc, tay áo. */
  flexClose: 75,
  /** Xoắn bàn tay so với cẳng tay. */
  handTwist: 25,
  /** Cẳng tay sấp hoặc ngửa so với thế giữa. */
  foreTwist: 85,
  elbow: 145,
} as const;

export const CLOSE_HAND_CLIPS: ReadonlySet<string> = new Set([
  'lyra_thinking_chin_rest', 'lyra_tuck_hair', 'lyra_fix_sleeve',
]);

export type ArmSide = 'left' | 'right';
export interface ArmLengths {
  upper: number;
  lower: number;
  /** Cổ tay tới khớp gốc ngón giữa. */
  hand: number;
}
export const DEFAULT_ARM_LENGTHS: ArmLengths = { upper: 0.24, lower: 0.231, hand: 0.075 };

const RAD = Math.PI / 180;
/** Kẹp mềm: giữ nguyên tới 80% ngưỡng, sau đó tiệm cận `max`. */
export function softLimit(value: number, max: number): number {
  const start = max * 0.8;
  const size = Math.abs(value);
  if (size <= start) return value;
  return Math.sign(value) * (start + (max - start) * Math.tanh((size - start) / (max - start)));
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const wrap = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;
const smooth = (from: number, to: number, value: number) => {
  const t = clamp((value - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
};

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const about = (axis: THREE.Vector3, deg: number) => new THREE.Quaternion().setFromAxisAngle(axis, deg * RAD);
const rx = (deg: number) => about(V(1, 0, 0), deg);
const inv = (q: THREE.Quaternion) => q.clone().invert();
const mul = (a: THREE.Quaternion, b: THREE.Quaternion) => a.clone().multiply(b);
/** Góc xoắn quanh trục tay (độ), trong (-180, 180]. */
const twistOf = (q: THREE.Quaternion) => wrap((2 * Math.atan2(q.x, q.w)) / RAD);

/** Bẻ ngang, gập (độ) và xoắn của bàn tay so với cẳng tay. */
export function wristAngles(side: ArmSide, hand: THREE.Quaternion) {
  const s = side === 'left' ? 1 : -1;
  const d = V(s, 0, 0).applyQuaternion(hand);
  return {
    side: Math.asin(clamp(d.z, -1, 1)) / RAD,
    flex: Math.atan2(-d.y, d.x * s) / RAD,
    twist: twistOf(hand),
  };
}

function wristQuat(side: ArmSide, sideDeg: number, flexDeg: number, twistDeg: number): THREE.Quaternion {
  const s = side === 'left' ? 1 : -1;
  const a = sideDeg * RAD;
  const f = flexDeg * RAD;
  const d = V(s * Math.cos(a) * Math.cos(f), -Math.cos(a) * Math.sin(f), Math.sin(a));
  return mul(new THREE.Quaternion().setFromUnitVectors(V(s, 0, 0), d), rx(twistDeg));
}

/** `limit` là kẹp mềm (lúc nạp) hay kẹp thẳng (lúc chạy). */
const limitedWrist = (side: ArmSide, hand: THREE.Quaternion, flexMax: number, limit = softLimit) => {
  const a = wristAngles(side, hand);
  return wristQuat(
    side,
    limit(a.side, ARM_LIMITS.side),
    limit(a.flex, flexMax),
    limit(a.twist, ARM_LIMITS.handTwist),
  );
};

const hardLimit = (value: number, max: number) => clamp(value, -max, max);

const wristExcess = (side: ArmSide, hand: THREE.Quaternion, flexMax: number) => {
  const a = wristAngles(side, hand);
  return [
    Math.max(0, Math.abs(a.side) - ARM_LIMITS.side),
    Math.max(0, Math.abs(a.flex) - flexMax),
    Math.max(0, Math.abs(a.twist) - ARM_LIMITS.handTwist),
  ];
};

/** Góc gập khuỷu (độ) của quay cục bộ cẳng tay, bỏ phần xoắn. */
export function elbowAngle(side: ArmSide, lower: THREE.Quaternion): number {
  const s = side === 'left' ? 1 : -1;
  const d = V(s, 0, 0).applyQuaternion(lower);
  return Math.acos(clamp(d.x * s, -1, 1)) / RAD;
}

/**
 * Kẹp một tư thế lúc chạy: xoắn thừa của bàn tay sang cẳng tay (hướng bàn tay giữ nguyên), rồi kẹp khuỷu,
 * cẳng tay và cổ tay. Kẹp thẳng đúng ở ngưỡng: liên tục, áp lại mỗi khung không trôi, và tư thế đã qua
 * kẹp mềm lúc nạp thì không bị nén lần hai. Sửa tại chỗ; trả `false` khi vốn đã trong giới hạn.
 */
export function limitWristPose(
  side: ArmSide,
  lower: THREE.Quaternion,
  hand: THREE.Quaternion,
  flexMax: number = ARM_LIMITS.flexClose,
): boolean {
  const fore = twistOf(lower);
  const bend = elbowAngle(side, lower);
  const excess = wristExcess(side, hand, flexMax);
  if (Math.abs(fore) <= ARM_LIMITS.foreTwist && bend <= ARM_LIMITS.elbow && excess.every((v) => v <= 0)) return false;
  const own = twistOf(hand);
  const target = hardLimit(wrap(fore + own - hardLimit(own, ARM_LIMITS.handTwist)), ARM_LIMITS.foreTwist);
  const world = mul(lower, hand);
  const swing = mul(lower, rx(-fore));
  lower.copy(mul(bend > ARM_LIMITS.elbow ? bent(side, swing, ARM_LIMITS.elbow) : swing, rx(target)));
  hand.copy(limitedWrist(side, mul(inv(lower), world), flexMax, hardLimit));
  return true;
}

export interface ArmTrack {
  times: number[];
  values: number[];
}

interface ArmFrame {
  /** Cánh tay trên đã xoay quanh trục của nó để khuỷu gần như bản lề thuần. */
  upper: THREE.Quaternion;
  /** Quay gập khuỷu (không xoắn). */
  swing: THREE.Quaternion;
  bend: number;
  fore: number;
  hand: THREE.Quaternion;
}

/** Cùng trục gập, góc khác. */
function bent(side: ArmSide, swing: THREE.Quaternion, bend: number): THREE.Quaternion {
  const size = Math.hypot(swing.x, swing.y, swing.z);
  // q và -q là một phép quay; lấy trục theo nửa w >= 0, không thì khuỷu gập ngược ra phía đối diện.
  const k = (swing.w < 0 ? -1 : 1) / size;
  const axis = size > 1e-5 ? V(swing.x * k, swing.y * k, swing.z * k) : V(0, side === 'left' ? -1 : 1, 0);
  return about(axis, bend);
}

/** Đổi tối đa mỗi khung khoá (độ) của phần xoay cánh tay trên, để da vai không lật. */
const ROLL_RATE = 6;

function readFrames(side: ArmSide, upper: ArmTrack, lower: ArmTrack, hand: ArmTrack): ArmFrame[] {
  const s = side === 'left' ? 1 : -1;
  const locals = lower.times.map((_, i) => new THREE.Quaternion().fromArray(lower.values, i * 4));
  const bends = locals.map((l) => elbowAngle(side, l));
  let last = 0;
  const rolls = locals.map((l, i) => {
    const d = V(s, 0, 0).applyQuaternion(l);
    if (bends[i] > 1) last += wrap(Math.atan2(-d.y, d.z) / RAD - last);
    return last;
  });
  // Khuỷu càng gập thì mặt gập càng rõ; khung gần thẳng mượn góc của khung bên cạnh.
  const weights = bends.map((bend) => smooth(8, 40, bend));
  const wanted = rolls.map((_, i) => {
    let sum = 0;
    let total = 0.05;
    for (let j = Math.max(0, i - 8); j <= Math.min(rolls.length - 1, i + 8); j += 1) {
      const w = weights[j] * (9 - Math.abs(i - j));
      sum += w * rolls[j];
      total += w;
    }
    return sum / total;
  });
  for (let i = 1; i < wanted.length; i += 1) wanted[i] = clamp(wanted[i], wanted[i - 1] - ROLL_RATE, wanted[i - 1] + ROLL_RATE);
  for (let i = wanted.length - 2; i >= 0; i -= 1) wanted[i] = clamp(wanted[i], wanted[i + 1] - ROLL_RATE, wanted[i + 1] + ROLL_RATE);
  return upper.times.map((_, i) => {
    const u = new THREE.Quaternion().fromArray(upper.values, i * 4);
    const h = new THREE.Quaternion().fromArray(hand.values, i * 4);
    // Xoay cả cánh tay trên lẫn cẳng tay: vị trí khớp không đổi.
    const local = mul(rx(-wanted[i]), locals[i]);
    const fore = twistOf(local);
    // Khuỷu gập quá mức thì mở ra trước, để chỗ tay cần giữ luôn là chỗ với tới được.
    const bend = Math.min(bends[i], ARM_LIMITS.elbow - 1);
    const swing = mul(local, rx(-fore));
    return { upper: mul(u, rx(wanted[i])), swing: bend < bends[i] ? bent(side, swing, bend) : swing, bend, fore, hand: h };
  });
}

interface Solved {
  upper: THREE.Quaternion;
  lower: THREE.Quaternion;
  hand: THREE.Quaternion;
}

/** Tư thế sau khi xoay khuỷu `swivel` độ, hướng bàn tay và vị trí cổ tay giữ nguyên. */
function swivelled(side: ArmSide, frame: ArmFrame, swivel: number, arm: ArmLengths) {
  const s = side === 'left' ? 1 : -1;
  const fore0 = mul(frame.upper, frame.swing);
  const wrist = V(s * arm.upper, 0, 0).applyQuaternion(frame.upper).add(V(s * arm.lower, 0, 0).applyQuaternion(fore0));
  const world = mul(mul(fore0, rx(frame.fore)), frame.hand);
  const spin = about(wrist.clone().normalize(), swivel);
  return { upper: mul(spin, frame.upper), wrist, world };
}

/** Cẳng tay đổi độ xoắn tối đa mỗi khung khoá (độ). */
const FORE_RATE = 25;

/** Chia độ xoắn tổng giữa cẳng tay và bàn tay, giữ chia cũ khi còn trong giới hạn. */
function splitTwist(foreArm: THREE.Quaternion, world: THREE.Quaternion, previous: number) {
  const total = previous + wrap(twistOf(mul(inv(foreArm), world)) - previous);
  const keep = clamp(total - previous, -ARM_LIMITS.handTwist + 2, ARM_LIMITS.handTwist - 2);
  // Qua mốc 180 độ thì tổng xoắn đổi dấu đột ngột: cẳng tay chỉ đuổi theo, không nhảy trong một khung.
  return clamp(softLimit(total - keep, ARM_LIMITS.foreTwist), previous - FORE_RATE, previous + FORE_RATE);
}

function cost(side: ArmSide, frame: ArmFrame, swivel: number, arm: ArmLengths, flexMax: number): number {
  const s = side === 'left' ? 1 : -1;
  const pose = swivelled(side, frame, swivel, arm);
  const foreArm = mul(pose.upper, frame.swing);
  const t = splitTwist(foreArm, pose.world, frame.fore);
  const hand = mul(inv(mul(foreArm, rx(t))), pose.world);
  const [a, b, c] = wristExcess(side, hand, flexMax);
  const elbowY = V(s * arm.upper, 0, 0).applyQuaternion(pose.upper).y;
  const baseY = V(s * arm.upper, 0, 0).applyQuaternion(frame.upper).y;
  const raise = Math.max(0, elbowY - baseY) * 100;
  return a * a + b * b + c * c + 0.02 * swivel * swivel + raise * raise;
}

const STEP = 5;
const STATES = Array.from({ length: 33 }, (_, i) => (i - 16) * STEP);

/** Quy hoạch động: chọn góc xoay khuỷu từng khung sao cho ít vượt giới hạn và không giật. */
function swivelPath(side: ArmSide, frames: ArmFrame[], arm: ArmLengths, flexMax: number): number[] {
  let total = STATES.map((v) => cost(side, frames[0], v, arm, flexMax) + v * v * 4);
  const back: number[][] = [];
  for (let i = 1; i < frames.length; i += 1) {
    const from: number[] = [];
    total = STATES.map((value, k) => {
      let best = k;
      let low = Infinity;
      for (let j = Math.max(0, k - 2); j <= Math.min(STATES.length - 1, k + 2); j += 1) {
        const move = total[j] + 6 * (value - STATES[j]) ** 2;
        if (move < low) [low, best] = [move, j];
      }
      from.push(best);
      return low + cost(side, frames[i], value, arm, flexMax);
    });
    back.push(from);
  }
  total = total.map((v, k) => v + STATES[k] * STATES[k] * 4);
  let k = total.indexOf(Math.min(...total));
  const path = [STATES[k]];
  for (let i = back.length - 1; i >= 0; i -= 1) {
    k = back[i][k];
    path.unshift(STATES[k]);
  }
  // Làm mượt bậc 5 độ của lưới.
  return path.map((_, i) => {
    const window = path.slice(Math.max(0, i - 4), i + 5);
    return window.reduce((sum, v) => sum + v, 0) / window.length;
  });
}

function solveFrame(
  side: ArmSide, frame: ArmFrame, swivel: number, arm: ArmLengths, flexMax: number, previous: number,
): Solved & { fore: number } {
  const s = side === 'left' ? 1 : -1;
  const pose = swivelled(side, frame, swivel, arm);
  const knuckle = V(s * arm.hand, 0, 0).applyQuaternion(pose.world).add(pose.wrist);
  let upper = pose.upper;
  let swing = frame.swing;
  let bend = Math.min(frame.bend, ARM_LIMITS.elbow);
  let world = pose.world;
  let fore = previous;
  let hand = new THREE.Quaternion();
  for (let pass = 0; pass < 6; pass += 1) {
    const foreArm = mul(upper, swing);
    fore = splitTwist(foreArm, world, previous);
    const frameQ = mul(foreArm, rx(fore));
    hand = limitedWrist(side, mul(inv(frameQ), world), flexMax);
    world = mul(frameQ, hand);
    // Đặt lại cổ tay để khớp gốc ngón đứng yên với hướng bàn tay mới.
    const goal = knuckle.clone().sub(V(s * arm.hand, 0, 0).applyQuaternion(world));
    const d = clamp(goal.length(), Math.abs(arm.upper - arm.lower) + 0.02, arm.upper + arm.lower - 1e-4);
    const cos = (d * d - arm.upper ** 2 - arm.lower ** 2) / (2 * arm.upper * arm.lower);
    bend = Math.min(ARM_LIMITS.elbow, Math.acos(clamp(cos, -1, 1)) / RAD);
    swing = bent(side, frame.swing, bend);
    const now = V(s * arm.upper, 0, 0).applyQuaternion(upper)
      .add(V(s * arm.lower, 0, 0).applyQuaternion(mul(upper, swing)));
    upper = new THREE.Quaternion().setFromUnitVectors(now.normalize(), goal.normalize()).multiply(upper);
  }
  const foreArm = mul(upper, swing);
  fore = splitTwist(foreArm, world, previous);
  const frameQ = mul(foreArm, rx(fore));
  hand = limitedWrist(side, mul(inv(frameQ), world), flexMax);
  return { upper, lower: mul(swing, rx(fore)), hand, fore };
}

/** `true` khi có khung nào vượt giới hạn. */
export function armExceeds(side: ArmSide, lower: ArmTrack, hand: ArmTrack, flexMax: number): boolean {
  return lower.times.some((_, i) => {
    const l = new THREE.Quaternion().fromArray(lower.values, i * 4);
    const h = new THREE.Quaternion().fromArray(hand.values, i * 4);
    return Math.abs(twistOf(l)) > ARM_LIMITS.foreTwist || elbowAngle(side, l) > ARM_LIMITS.elbow
      || wristExcess(side, h, flexMax).some((v) => v > 0);
  });
}

/**
 * Ba track của một tay, cùng mốc thời gian. Trả `null` khi clip đã trong giới hạn (không đổi byte nào).
 */
export function limitArmTracks(
  side: ArmSide,
  upper: ArmTrack,
  lower: ArmTrack,
  hand: ArmTrack,
  arm: ArmLengths = DEFAULT_ARM_LENGTHS,
  flexMax: number = ARM_LIMITS.flex,
): { upper: ArmTrack; lower: ArmTrack; hand: ArmTrack } | null {
  const count = upper.times.length;
  if (!count || lower.times.length !== count || hand.times.length !== count) return null;
  if (!armExceeds(side, lower, hand, flexMax)) return null;
  const frames = readFrames(side, upper, lower, hand);
  const path = swivelPath(side, frames, arm, flexMax);
  const out = { upper: [] as number[], lower: [] as number[], hand: [] as number[] };
  let previous = frames[0].fore;
  frames.forEach((frame, i) => {
    const solved = solveFrame(side, frame, path[i], arm, flexMax, clamp(previous, -84, 84));
    previous = solved.fore;
    for (const key of ['upper', 'lower', 'hand'] as const) {
      const q = solved[key];
      const last = out[key].length - 4;
      // Giữ cùng bán cầu với khung trước để nội suy không đi đường vòng.
      const dot = last < 0 ? 1 : q.x * out[key][last] + q.y * out[key][last + 1] + q.z * out[key][last + 2] + q.w * out[key][last + 3];
      const sign = dot < 0 ? -1 : 1;
      out[key].push(sign * q.x, sign * q.y, sign * q.z, sign * q.w);
    }
  });
  return {
    upper: { times: upper.times, values: out.upper },
    lower: { times: lower.times, values: out.lower },
    hand: { times: hand.times, values: out.hand },
  };
}

type Tracks = Partial<Record<string, ArmTrack>>;

/** VRM 0.x quay mặt ngược: cùng một tư thế thì quaternion bị lật X và Z. */
const flipValues = (values: number[]) => values.map((v, i) => (i % 2 === 0 ? -v : v));

/** Áp `limitArmTracks` cho cả hai tay của một clip; trả chính `tracks` khi không phải sửa. */
export function limitClipArms(
  tracks: Tracks,
  options: { clipName?: string; arm?: ArmLengths; vrm0?: boolean } = {},
): Tracks {
  const flexMax = CLOSE_HAND_CLIPS.has(options.clipName ?? '') ? ARM_LIMITS.flexClose : ARM_LIMITS.flex;
  const read = (track: ArmTrack) => (options.vrm0 ? { times: track.times, values: flipValues(track.values) } : track);
  let out = tracks;
  for (const side of ['left', 'right'] as const) {
    const names = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`];
    const found = names.map((name) => tracks[name]);
    if (found.some((track) => !track)) continue;
    const [upper, lower, hand] = (found as ArmTrack[]).map(read);
    const solved = limitArmTracks(side, upper, lower, hand, options.arm, flexMax);
    if (!solved) continue;
    out = {
      ...out,
      [names[0]]: read(solved.upper),
      [names[1]]: read(solved.lower),
      [names[2]]: read(solved.hand),
    };
  }
  return out;
}

interface HumanoidLike {
  getNormalizedBoneNode?: (name: never) => { quaternion?: THREE.Quaternion } | null | undefined;
}

/** Chặn cổ tay và cẳng tay trên xương chuẩn hoá, gọi sau mọi lớp cộng thêm và trước `vrm.update`. */
export function limitHumanoidArms(
  vrm: { humanoid?: unknown; meta?: { metaVersion?: string } } | null | undefined,
): void {
  const humanoid = vrm?.humanoid as HumanoidLike | undefined;
  if (!humanoid?.getNormalizedBoneNode) return;
  const flip = vrm?.meta?.metaVersion === '0';
  const turn = (q: THREE.Quaternion) => (flip ? q.set(-q.x, q.y, -q.z, q.w) : q);
  for (const side of ['left', 'right'] as const) {
    const lower = humanoid.getNormalizedBoneNode(`${side}LowerArm` as never)?.quaternion;
    const hand = humanoid.getNormalizedBoneNode(`${side}Hand` as never)?.quaternion;
    if (!lower || !hand) continue;
    const l = new THREE.Quaternion(lower.x, lower.y, lower.z, lower.w);
    const h = new THREE.Quaternion(hand.x, hand.y, hand.z, hand.w);
    if (!limitWristPose(side, turn(l), turn(h))) continue;
    turn(l);
    turn(h);
    lower.set(l.x, l.y, l.z, l.w);
    hand.set(h.x, h.y, h.z, h.w);
  }
}
