/**
 * Giữ chỗ chạm của bàn tay khi một clip VRMA phát trên thân khác thân dựng clip.
 *
 * Clip chỉ mang góc khớp. Thân có vai thấp hơn hay tay ngắn hơn thì cùng góc đó làm tay che miệng dừng ở
 * cổ. Ở đây, một lần lúc nạp: tính chỗ chạm trên thân chuẩn so với mặt và ngực, đặt lại chỗ đó trên thân
 * đích rồi giải IK hai đoạn vai - khuỷu - cổ tay. Chỉnh theo kiểu cộng thêm vào tư thế sẵn có nên thân
 * đích giống thân chuẩn thì clip không đổi, và hướng khuỷu, hướng bàn tay được giữ.
 */
import * as THREE from 'three';
import { limitWristPose } from './avatarArmLimits';
import type { RetargetedClip } from '../composables/mixamoRetarget';

export type HandRig = Readonly<Record<string, readonly [number, number, number]>>;

/**
 * Khung của thân đã dùng để dựng và duyệt các clip `lyra_*` trong `AUTHORED_ON_REFERENCE`.
 * Nguồn gốc: vị trí xương lúc nghỉ (mét, VRM 1.0) đo từ `bellatrix-charakuru-mhjrt10-liva.vrm` (bản tay
 * dài, ngoài git, 23/12). Chỉ là số đo khớp: không chép lưới hay dữ liệu nào khác của model.
 * Khung ghi BÊN TRONG các tệp `.vrma` đó là của bản 0.2.5 cũ, tay ngắn hơn, nên không dùng được: tính
 * trên nó thì tay che miệng đã nằm dưới cằm sẵn.
 */
export const AUTHORING_RIG: HandRig = {
  hips: [0.003, 0.964, -0.016], spine: [0.003, 1.053, -0.01], chest: [0.003, 1.124, -0.01],
  upperChest: [0.003, 1.232, -0.022], neck: [0.003, 1.337, -0.029], head: [0.003, 1.405, -0.029],
  leftEye: [0.036, 1.455, 0.028], rightEye: [-0.036, 1.455, 0.028],
  leftShoulder: [0.061, 1.318, -0.035], leftUpperArm: [0.118, 1.318, -0.042], leftLowerArm: [0.358, 1.318, -0.042],
  leftHand: [0.589, 1.318, -0.042], leftMiddleProximal: [0.664, 1.326, -0.031],
  leftMiddleIntermediate: [0.688, 1.326, -0.031], leftMiddleDistal: [0.712, 1.326, -0.031],
  rightShoulder: [-0.054, 1.318, -0.035], rightUpperArm: [-0.112, 1.318, -0.042], rightLowerArm: [-0.352, 1.318, -0.042],
  rightHand: [-0.59, 1.318, -0.042], rightMiddleProximal: [-0.661, 1.328, -0.033],
  rightMiddleIntermediate: [-0.687, 1.328, -0.033], rightMiddleDistal: [-0.711, 1.328, -0.033],
  leftIndexProximal: [0.663, 1.327, -0.014], leftIndexIntermediate: [0.687, 1.327, -0.014], leftIndexDistal: [0.71, 1.327, -0.014],
  rightIndexProximal: [-0.663, 1.33, -0.015], rightIndexIntermediate: [-0.687, 1.33, -0.015], rightIndexDistal: [-0.709, 1.33, -0.015],
};
/** Clip dựng trên `AUTHORING_RIG`; clip khác dùng khung trong chính tệp của nó. */
export const AUTHORED_ON_REFERENCE: ReadonlySet<string> = new Set(`apologize chuckle come_closer confirm_ask
  console done fan_hot fix_sleeve greet_cup happy_v2 head_tilt_curious idle_annoyed idle_breathe idle_happy idle_sad
  jump_small laugh listen_attentive listen_tilt look_around nod_eager notify rain_catch relief run sad_comfort
  shake_no shift_weight shrug_dunno shy_bashful sleepy_idle small_stretch speak_explain_v2 startle step_back
  surprised_react talk_count talk_open talk_sincere think_curious thinking thinking_chin_rest tuck_hair wake_up walk
  warm_hands wave_bye wave_hello wave_small wave_soft welcome_back yawn bow_thanks
  holo_open holo_open_r holo_touch holo_touch_r holo_swipe
  holo_swipe_r holo_point holo_point_r holo_close holo_close_r`.split(/\s+/).map((name) => `lyra_${name}`)
  .concat('hands_on_hips'));

const SIDES = ['left', 'right'] as const;
type Side = (typeof SIDES)[number];
const PARENTS: Record<string, string> = {
  spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  leftEye: 'head', rightEye: 'head',
  ...Object.fromEntries(SIDES.flatMap((s) => [
    [`${s}Shoulder`, 'upperChest'], [`${s}UpperArm`, `${s}Shoulder`], [`${s}LowerArm`, `${s}UpperArm`],
    [`${s}Hand`, `${s}LowerArm`], [`${s}MiddleProximal`, `${s}Hand`],
    [`${s}MiddleIntermediate`, `${s}MiddleProximal`], [`${s}MiddleDistal`, `${s}MiddleIntermediate`],
    [`${s}IndexProximal`, `${s}Hand`], [`${s}IndexIntermediate`, `${s}IndexProximal`],
    [`${s}IndexDistal`, `${s}IndexIntermediate`],
  ])),
};
/** Cha đứng trước con. */
const BONES: readonly string[] = ['hips', ...Object.keys(PARENTS)];
const REQUIRED = ['hips', 'head', ...SIDES.flatMap((s) => [`${s}UpperArm`, `${s}LowerArm`, `${s}Hand`, `${s}MiddleProximal`])];

/** Khoảng cách (m, trên thân chuẩn) mà trong đó chỗ chạm được giữ trọn, và ngoài đó thì giữ nguyên góc khớp. */
const HEAD_NEAR = 0.13;
const HEAD_FAR = 0.24;
/** Sát mặt hơn mức này thì chỉ mặt quyết định, bỏ qua ngực. */
const HEAD_ONLY = 0.07;
const CHEST_NEAR = 0.12;
const CHEST_FAR = 0.23;
/** Clip màn ảo: mặt màn đứng yên trước thân, nên tay đưa ra trước thì giữ đúng chỗ đó trong không gian. */
const SCREEN_FROM_Z = 0.03;
const SCREEN_FULL_Z = 0.11;
/** Đầu ngón trỏ chỉ làm điểm chạm khi nó tới gần hơn hẳn ba chỗ kia chừng này. */
const INDEX_BIAS = 0.01;
/** Đầu ngón trỏ ấn thêm vào mặt chừng này: lưới má mỗi thân dày mỏng khác nhau vài mm quanh chỗ tính được. */
const INDEX_PRESS_M = 0.0046;
/** Hai bàn tay sát nhau dưới `PAIR_NEAR` thì giữ nguyên khoảng hở; nhả dần tới `PAIR_FAR`. */
const PAIR_NEAR = 0.07;
const PAIR_FAR = 0.1;
/** Hai lòng bàn tay ép thêm vào nhau chừng này: bàn tay mảnh hơn khung nguồn thì vẫn khép. */
const PAIR_PRESS_M = 0.0033;
/** Lòng bàn tay cách khuỷu tay kia dưới `SUPPORT_NEAR` là đang đỡ khuỷu; nhả dần tới `SUPPORT_FAR`. */
const SUPPORT_NEAR = 0.11;
const SUPPORT_FAR = 0.15;
/** Dưới ngưỡng này coi như không phải chỉnh. */
const MIN_SHIFT_M = 0.001;

const smooth = (from: number, to: number, value: number) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** Xương cha gần nhất mà khung có: `upperChest`, `shoulder` là xương tuỳ chọn. */
function parentOf(rig: HandRig, bone: string): string | undefined {
  let parent: string | undefined = PARENTS[bone];
  while (parent && !rig[parent]) parent = PARENTS[parent];
  return parent;
}

/** Dựng khung từ vị trí cục bộ lúc nghỉ (`normalizedRestPose` của three-vrm); `flip` cho VRM 0.x. */
export function buildHandRig(
  rest: Record<string, { position?: readonly number[] } | undefined>,
  flip = false,
): HandRig | null {
  if (!rest.hips?.position) return null;
  const sign = flip ? -1 : 1;
  const world: Record<string, [number, number, number]> = {};
  for (const bone of BONES) {
    const local = rest[bone]?.position;
    if (!local) continue;
    const parent = parentOf(world, bone);
    const base = parent ? world[parent] : [0, 0, 0];
    world[bone] = [base[0] + sign * local[0], base[1] + local[1], base[2] + sign * local[2]];
  }
  return world;
}

interface VrmaJson {
  nodes?: { children?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  extensions?: { VRMC_vrm_animation?: { humanoid?: { humanBones?: Record<string, { node: number }> } } };
}

/** Khung xương lúc nghỉ ghi trong tệp `.vrma` (VRM 1.0), `null` khi tệp không mang khung. */
export function readVrmaRig(json: unknown): HandRig | null {
  const { nodes, extensions } = (json ?? {}) as VrmaJson;
  const bones = extensions?.VRMC_vrm_animation?.humanoid?.humanBones;
  if (!nodes || !bones) return null;
  const parents = new Map<number, number>();
  nodes.forEach((node, i) => node.children?.forEach((child) => parents.set(child, i)));
  const place = (index: number): THREE.Vector3 => {
    const at = new THREE.Vector3();
    for (let i: number | undefined = index; i !== undefined; i = parents.get(i)) {
      const { translation = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1] } = nodes[i] ?? {};
      at.set(at.x * scale[0], at.y * scale[1], at.z * scale[2])
        .applyQuaternion(new THREE.Quaternion().fromArray(rotation)).add(vec(translation));
    }
    return at;
  };
  const rig: Record<string, [number, number, number]> = {};
  for (const [bone, { node }] of Object.entries(bones)) {
    const at = place(node);
    rig[bone] = [at.x, at.y, at.z];
  }
  return rig.hips && rig.hips[1] > 0.001 ? rig : null;
}

const vec = (p: readonly number[]) => new THREE.Vector3(p[0], p[1], p[2]);
/** `@types/three` của dự án khai thiếu `crossVectors`. */
const cross = (a: THREE.Vector3, b: THREE.Vector3) =>
  new THREE.Vector3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);

interface Frame {
  q: Map<string, THREE.Quaternion>;
  p: Map<string, THREE.Vector3>;
}

function solveFrame(rig: HandRig, local: Map<string, THREE.Quaternion>): Frame {
  const frame: Frame = { q: new Map(), p: new Map() };
  for (const bone of BONES) {
    if (!rig[bone]) continue;
    const own = local.get(bone) ?? new THREE.Quaternion();
    const parent = parentOf(rig, bone);
    if (!parent) {
      frame.q.set(bone, own.clone());
      frame.p.set(bone, vec(rig[bone]));
      continue;
    }
    const parentQ = frame.q.get(parent)!;
    frame.q.set(bone, parentQ.clone().multiply(own));
    frame.p.set(bone, vec(rig[bone]).sub(vec(rig[parent])).applyQuaternion(parentQ).add(frame.p.get(parent)!));
  }
  return frame;
}

/** Giữa lòng bàn tay, khớp gốc ngón, đầu ngón giữa và (khung có ngón trỏ) đầu ngón trỏ: những chỗ có thể là chỗ chạm. */
function contacts(frame: Frame, side: Side): THREE.Vector3[] {
  const wrist = frame.p.get(`${side}Hand`)!;
  const knuckle = frame.p.get(`${side}MiddleProximal`)!;
  const distal = frame.p.get(`${side}MiddleDistal`) ?? knuckle;
  const joint = frame.p.get(`${side}MiddleIntermediate`) ?? knuckle;
  const tip = (end: THREE.Vector3, before: THREE.Vector3) => end.clone().add(end).sub(before);
  const points = [wrist.clone().lerp(knuckle, 0.6), knuckle, tip(distal, joint)];
  const index = frame.p.get(`${side}IndexDistal`);
  if (index) points.push(tip(index, frame.p.get(`${side}IndexIntermediate`) ?? knuckle));
  return points;
}

interface Anchors {
  face: THREE.Vector3;
  faceQ: THREE.Quaternion;
  ear: Record<Side, THREE.Vector3>;
  chest: THREE.Vector3;
  chestQ: THREE.Quaternion;
}

function anchors(rig: HandRig, frame: Frame, headScale: number): Anchors {
  const head = frame.p.get('head')!;
  const faceQ = frame.q.get('head')!;
  const eyes = rig.leftEye && rig.rightEye
    ? vec(rig.leftEye).add(vec(rig.rightEye)).multiplyScalar(0.5)
    : vec(rig.head).add(new THREE.Vector3(0, 0.05, 0.057));
  const at = (x: number, y: number, z: number) =>
    new THREE.Vector3(x, y, z).multiplyScalar(headScale).add(eyes).sub(vec(rig.head)).applyQuaternion(faceQ).add(head);
  const torso = rig.upperChest ? 'upperChest' : rig.chest ? 'chest' : 'hips';
  const chestQ = frame.q.get(torso)!;
  const span = rig.head[1] - rig[torso][1];
  return {
    face: at(0, -0.055, 0.02),
    faceQ,
    ear: { left: at(0.08, -0.01, -0.05), right: at(-0.08, -0.01, -0.05) },
    // Ngang xương ức: cao hơn gốc ngực một phần cố định của khoảng ngực - đầu.
    chest: new THREE.Vector3(0, span * 0.25, 0.1).applyQuaternion(chestQ).add(frame.p.get(torso)!),
    chestQ,
  };
}

/** Cùng một thân (lệch dưới 5 mm mọi xương chung) thì clip đã đúng sẵn. */
function sameBody(a: HandRig, b: HandRig): boolean {
  return REQUIRED.every((bone) => vec(a[bone]).distanceTo(vec(b[bone])) < 0.005);
}

/** Cỡ đầu lấy theo khoảng cách hai mắt, kẹp để một rig mắt lạ không kéo tay đi xa. */
function headScaleOf(rig: HandRig): number {
  if (!rig.leftEye || !rig.rightEye) return 1;
  const ref = vec(AUTHORING_RIG.leftEye).distanceTo(vec(AUTHORING_RIG.rightEye));
  return Math.min(1.15, Math.max(0.85, vec(rig.leftEye).distanceTo(vec(rig.rightEye)) / ref));
}

/**
 * Hai lòng bàn tay áp nhau trên khung nguồn (chắp tay) thì dời chung một độ rồi đặt lại đúng khoảng hở cũ;
 * dời riêng từng tay theo mặt và ngực thì hai lòng bàn tay tách ra hay xuyên vào nhau. Xương bàn tay mỗi
 * thân xoè một kiểu, nên còn xoay bàn tay cho ngón chỉ cùng hướng như trên khung nguồn.
 * Trả về phép xoay (hệ thế giới) của hai bàn tay từng khung.
 */
function keepPair(frames: { from: Frame; to: Frame }[], left: THREE.Vector3[], right: THREE.Vector3[]) {
  return frames.map((f, i) => {
    const gap = contacts(f.from, 'left')[0].sub(contacts(f.from, 'right')[0]);
    const weight = 1 - smooth(PAIR_NEAR, PAIR_FAR, gap.length());
    if (!weight) return null;
    const [l, r] = SIDES.map((side) => {
      const along = (frame: Frame) => {
        const [, knuckle, tip] = contacts(frame, side);
        return (tip ?? knuckle).clone().sub(frame.p.get(`${side}Hand`)!).normalize();
      };
      const turn = new THREE.Quaternion().setFromUnitVectors(along(f.to), along(f.from));
      turn.slerp(new THREE.Quaternion(), 1 - weight);
      const wrist = f.to.p.get(`${side}Hand`)!;
      return { turn, palm: contacts(f.to, side)[0].sub(wrist).applyQuaternion(turn).add(wrist) };
    });
    const mid = l.palm.clone().add(r.palm).add(left[i]).add(right[i]).multiplyScalar(0.5);
    const half = gap.multiplyScalar(Math.max(0, 1 - PAIR_PRESS_M / (gap.length() || 1)) * 0.5);
    left[i].multiplyScalar(1 - weight).addScaledVector(mid.clone().add(half).sub(l.palm), weight);
    right[i].multiplyScalar(1 - weight).addScaledVector(mid.clone().sub(half).sub(r.palm), weight);
    return { left: l.turn, right: r.turn };
  });
}

/** Đưa cổ tay tới `goal`: đổi độ gập khuỷu rồi xoay cả tay từ vai. Ngoài tầm thì duỗi hết mức. */
function reach(shoulder: THREE.Vector3, elbow: THREE.Vector3, wrist: THREE.Vector3, goal: THREE.Vector3) {
  const upper = shoulder.clone().sub(elbow);
  const fore = wrist.clone().sub(elbow);
  const a = upper.length();
  const b = fore.length();
  const distance = Math.min((a + b) * 0.999, Math.max(Math.abs(a - b) + 0.001, goal.distanceTo(shoulder)));
  const wanted = Math.acos(Math.min(1, Math.max(-1, (a * a + b * b - distance * distance) / (2 * a * b))));
  const axis = cross(upper, fore);
  // Tay đang thẳng thì gập khuỷu ra phía sau lưng.
  if (axis.length() < 1e-5) axis.copy(cross(upper, new THREE.Vector3(0, 0, 1)));
  if (axis.length() < 1e-5) axis.set(0, 1, 0);
  const bend = new THREE.Quaternion().setFromAxisAngle(axis.normalize(), wanted - upper.angleTo(fore));
  const bent = fore.clone().applyQuaternion(bend).add(elbow).sub(shoulder).normalize();
  const swing = new THREE.Quaternion().setFromUnitVectors(bent, goal.clone().sub(shoulder).normalize());
  return { bend, swing };
}

/**
 * Một bàn tay đỡ khuỷu tay kia (chống cằm): khuỷu kia đi theo chỗ chạm của tay nó trên thân đích, nên bàn
 * tay đỡ phải tới đúng chỗ khuỷu mới, giữ nguyên khoảng hở của khung nguồn. Trả về bên đang đỡ.
 */
function keepSupport(frames: { from: Frame; to: Frame }[], shifts: Record<Side, THREE.Vector3[]>): Side | undefined {
  const [best] = SIDES.map((side) => {
    const other = side === 'left' ? 'right' : 'left';
    const gaps = frames.map((f) => contacts(f.from, side)[0].sub(f.from.p.get(`${other}LowerArm`)!));
    return { side, other, gaps, closest: Math.min(...gaps.map((g) => g.length())) } as const;
  }).sort((a, b) => a.closest - b.closest);
  if (!(best.closest < SUPPORT_NEAR)) return undefined;
  const { side, other, gaps } = best;
  frames.forEach((f, i) => {
    const weight = 1 - smooth(SUPPORT_NEAR, SUPPORT_FAR, gaps[i].length());
    if (!weight) return;
    const shoulder = f.to.p.get(`${other}UpperArm`)!;
    const wrist = f.to.p.get(`${other}Hand`)!;
    const elbow = f.to.p.get(`${other}LowerArm`)!.clone();
    if (shifts[other][i].length() > MIN_SHIFT_M) {
      const { swing } = reach(shoulder, elbow, wrist, wrist.clone().add(shifts[other][i]));
      elbow.sub(shoulder).applyQuaternion(swing).add(shoulder);
    }
    shifts[side][i].lerp(elbow.add(gaps[i]).sub(contacts(f.to, side)[0]), weight);
  });
  return side;
}

function sample(track: { times: number[]; values: number[] }, time: number) {
  const { times, values } = track;
  let i = 0;
  while (i < times.length - 1 && times[i + 1] <= time) i += 1;
  const out = new THREE.Quaternion().fromArray(values, i * 4);
  if (i < times.length - 1 && time > times[i]) {
    const next = new THREE.Quaternion().fromArray(values, (i + 1) * 4);
    out.slerp(next, (time - times[i]) / (times[i + 1] - times[i]));
  }
  return out;
}

export interface HandRetargetOptions {
  source?: HandRig;
  /** Góc dạng tay (rad) mà thân đích cần để tay buông không chìm vào đùi; bỏ trống thì không mở tay. */
  hangAngle?: number;
  /** VRM 0.x quay mặt ngược: track của clip đã bị lật X/Z. */
  vrm0?: boolean;
}

/**
 * Trả về chính `clip` khi không có khung nào phải chỉnh; nếu có thì trả bản sao, chỉ thay track
 * vai/khuỷu/cổ tay của bên cần chỉnh. `target` và `source` dùng hệ toạ độ VRM 1.0.
 */
export function retargetHandsToBody(clip: RetargetedClip, target: HandRig, options: HandRetargetOptions = {}): RetargetedClip {
  const source = options.source ?? AUTHORING_RIG;
  // Thân trùng khung nguồn, hoặc chính là thân dựng clip: góc khớp đã đúng.
  if (REQUIRED.some((bone) => !target[bone] || !source[bone])) return clip;
  if (sameBody(source, target) || sameBody(AUTHORING_RIG, target)) return clip;
  const tracks = clip.tracks as Record<string, { times: number[]; values: number[] } | undefined>;
  const flip = (q: THREE.Quaternion) => (options.vrm0 ? q.set(-q.x, q.y, -q.z, q.w) : q);
  const chain = BONES.filter((bone) => tracks[bone]?.times.length);
  const times = [...new Set(chain.flatMap((bone) => tracks[bone]!.times))].sort((a, b) => a - b);
  if (!times.length) return clip;

  const frames = times.map((time) => {
    const local = new Map(chain.map((bone) => [bone, flip(sample(tracks[bone]!, time))]));
    return { from: solveFrame(source, local), to: solveFrame(target, local) };
  });
  const headScale = headScaleOf(target);
  const widthScale = (target.leftUpperArm[0] - target.rightUpperArm[0])
    / (source.leftUpperArm[0] - source.rightUpperArm[0]);
  const sourceAnchors = frames.map((f) => anchors(source, f.from, 1));
  const targetAnchors = frames.map((f) => anchors(target, f.to, headScale));
  const out: typeof tracks = {};

  /** Chỗ chạm của mỗi tay và độ dời cổ tay từng khung. */
  const plans = SIDES.filter((side) => tracks[`${side}UpperArm`]).map((side) => {
    // Chỗ chạm cố định cho cả clip (đổi giữa chừng thì tay giật): chỗ nào tới gần mặt hay ngực nhất.
    const nearest = [Infinity, Infinity, Infinity, Infinity];
    frames.forEach((f, i) => {
      const a = sourceAnchors[i];
      contacts(f.from, side).forEach((c, k) => {
        if (k < contacts(f.to, side).length) {
          nearest[k] = Math.min(nearest[k], c.distanceTo(a.face), c.distanceTo(a.ear[side]), c.distanceTo(a.chest));
        }
      });
    });
    nearest[3] += INDEX_BIAS;
    const point = nearest.indexOf(Math.min(...nearest));
    const shifts = frames.map((f, i) => {
      const from = sourceAnchors[i];
      const to = targetAnchors[i];
      const c = contacts(f.from, side)[point];
      const current = contacts(f.to, side)[point];
      const headDistance = Math.min(c.distanceTo(from.face), c.distanceTo(from.ear[side]));
      const headWeight = 1 - smooth(HEAD_NEAR, HEAD_FAR, headDistance);
      // Tay trước miệng cũng nằm trong tầm ngực và sẽ bị kéo xuống, nên sát mặt thì bỏ ngực.
      const chestWeight = smooth(HEAD_ONLY, HEAD_NEAR, headDistance)
        * (1 - smooth(CHEST_NEAR, CHEST_FAR, c.distanceTo(from.chest)));
      const shift = new THREE.Vector3();
      if (clip.name.startsWith('lyra_holo_')) {
        const knuckle = contacts(f.from, side)[1];
        shift.copy(knuckle).sub(contacts(f.to, side)[1]).multiplyScalar(smooth(SCREEN_FROM_Z, SCREEN_FULL_Z, knuckle.z));
      } else if (headWeight + chestWeight > 0) {
        const onHead = c.clone().sub(from.face).applyQuaternion(from.faceQ.clone().invert())
          .multiplyScalar(headScale).applyQuaternion(to.faceQ).add(to.face);
        if (point === 3) onHead.add(new THREE.Vector3(0, 0, -INDEX_PRESS_M).applyQuaternion(to.faceQ));
        const rel = c.clone().sub(from.chest).applyQuaternion(from.chestQ.clone().invert());
        rel.x *= widthScale;
        const onChest = rel.applyQuaternion(to.chestQ).add(to.chest);
        shift.addScaledVector(onHead.sub(current), headWeight).addScaledVector(onChest.sub(current), chestWeight)
          .multiplyScalar(Math.max(headWeight, chestWeight) / (headWeight + chestWeight));
      }
      return shift;
    });
    return { side, shifts };
  });

  const turns = plans.length === 2 ? keepPair(frames, plans[0].shifts, plans[1].shifts) : [];
  const supporter = plans.length === 2 ? keepSupport(frames, { left: plans[0].shifts, right: plans[1].shifts }) : undefined;

  for (const { side, shifts } of plans) {
    const rotations: Record<string, number[]> = { UpperArm: [], LowerArm: [], Hand: [] };
    let changed = false;

    frames.forEach((f, i) => {
      const shift = shifts[i];
      const shoulder = f.to.p.get(`${side}UpperArm`)!;
      const elbow = f.to.p.get(`${side}LowerArm`)!;
      const wrist = f.to.p.get(`${side}Hand`)!;
      const goal = wrist.clone().add(shift);

      // Tay đang buông sát hơn góc an toàn của thân này thì mở ra.
      if (options.hangAngle !== undefined) {
        // Đo trong hệ của hông: đùi theo hông, không theo ngực.
        const hips = f.to.q.get('hips')!;
        const down = goal.clone().sub(shoulder).applyQuaternion(hips.clone().invert());
        const length = down.length() || 1;
        const outward = side === 'left' ? 1 : -1;
        const angle = Math.atan2(outward * down.x, -down.y);
        const need = options.hangAngle - angle;
        const hanging = smooth(0.8, 0.95, -down.y / length);
        if (need > 0 && hanging > 0) {
          const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(hips);
          goal.sub(shoulder).applyQuaternion(new THREE.Quaternion().setFromAxisAngle(axis, outward * need * hanging)).add(shoulder);
        }
      }

      let upper = f.to.q.get(`${side}UpperArm`)!;
      let lower = f.to.q.get(`${side}LowerArm`)!;
      const turn = turns[i]?.[side];
      if (turn) changed = true;
      if (goal.distanceTo(wrist) > MIN_SHIFT_M) {
        changed = true;
        const { bend, swing } = reach(shoulder, elbow, wrist, goal);
        upper = swing.clone().multiply(upper);
        lower = swing.clone().multiply(bend).multiply(lower);
      }
      const parent = f.to.q.get(parentOf(target, `${side}UpperArm`)!)!;
      const local = {
        UpperArm: parent.clone().invert().multiply(upper),
        LowerArm: upper.clone().invert().multiply(lower),
        // Bàn tay giữ hướng so với đầu và thân như trên thân chuẩn.
        Hand: lower.clone().invert().multiply(turn ? turn.clone().multiply(f.to.q.get(`${side}Hand`)!) : f.to.q.get(`${side}Hand`)!),
      };
      // Cẳng tay bên đỡ xoay theo khuỷu kia mà bàn tay giữ hướng cũ: phần xoắn thừa của cổ tay sang cẳng tay.
      if (side === supporter) limitWristPose(side, local.LowerArm, local.Hand);
      for (const [name, q] of Object.entries(local)) {
        flip(q);
        rotations[name].push(q.x, q.y, q.z, q.w);
      }
    });

    if (!changed) continue;
    for (const [name, values] of Object.entries(rotations)) out[`${side}${name}`] = { times, values };
  }

  // Chỉ ngón: thân có ngón trỏ cong sẵn lúc nghỉ (Taygeta) thì ngón chỉ vào màn bị quặp thêm chừng ấy.
  if (clip.name.startsWith('lyra_holo_')) {
    for (const side of SIDES) {
      const bones = ['Proximal', 'Intermediate', 'Distal'].map((n) => `${side}Index${n}`);
      if (bones.some((b) => !tracks[b]?.times.length || !source[b] || !target[b])) continue;
      const segment = (rig: HandRig, i: number) => vec(rig[bones[i + 1]]).sub(vec(rig[bones[i]])).normalize();
      // Đốt cuối không có xương đầu ngón nên bù như đốt giữa.
      const fix = [0, 1, 1].map((i) => new THREE.Quaternion().setFromUnitVectors(segment(target, i), segment(source, i)));
      bones.forEach((bone, i) => {
        const before = i ? fix[i - 1].clone().invert() : new THREE.Quaternion();
        const values = times.flatMap((time) => {
          const q = before.clone().multiply(flip(sample(tracks[bone]!, time))).multiply(fix[i]);
          flip(q);
          return [q.x, q.y, q.z, q.w];
        });
        out[bone] = { times, values };
      });
    }
  }

  if (!Object.keys(out).length) return clip;
  return { ...clip, tracks: { ...clip.tracks, ...out } as RetargetedClip['tracks'] };
}
