/**
 * Giữ cẳng tay và tay áo ở ngoài thân và áo khoác trước ngực. Vỏ thân và độ dày tay áo đo từ lưới của từng
 * model (một lần); khung nào cẳng tay chui vào thì xoay khuỷu quanh đường vai - cổ tay, nên cổ tay và hướng
 * bàn tay (tức chỗ chạm) đứng yên. Clip không chui thì trả nguyên. Toạ độ: VRM 1.0, so với xương ngực trên.
 */
import * as THREE from 'three';
import type { HandRig } from './avatarHandRetarget';
import { ARM_LIMITS, CLOSE_HAND_CLIPS, wristAngles, type ArmSide, type ArmTrack } from './avatarArmLimits';

type Point = readonly [number, number, number];
export interface BodyShell {
  /** Bán kính xa nhất của thân + áo quanh trục dọc qua `axisZ`, theo (độ cao, góc). */
  radius: Float32Array;
  axisZ: number;
  bottom: number;
  /** Bán kính tay áo theo bốn đoạn từ khuỷu tới cổ tay. */
  sleeve: number[];
}

/** Ô của vỏ: cao 2 cm, rộng 10 độ, chỉ phía trước (±90 độ). */
const ROW = 0.02;
const ROWS = 40;
const SECTOR = 10;
const SECTORS = 18;
/** Được lún chừng này (vải chạm vải). */
const TOLERANCE = 0.004;
/** Đoạn cẳng tay đem kiểm, tính từ khuỷu: sát khuỷu thì tay áo vốn chạm sườn. */
const SAMPLES = [0.28, 0.38, 0.48, 0.58, 0.68, 0.78, 0.88];
const MAX_SWIVEL = 120;
const STEP = 5;
/** Khuỷu đổi nhanh nhất (độ/giây). */
const SWIVEL_RATE = 90;
const RAD = Math.PI / 180;

const cell = (shell: { axisZ: number; bottom: number }, x: number, y: number, z: number): number => {
  const row = Math.floor((y - shell.bottom) / ROW);
  const sector = Math.floor((Math.atan2(x, z - shell.axisZ) / RAD + 90) / SECTOR);
  return row < 0 || row >= ROWS || sector < 0 || sector >= SECTORS ? -1 : row * SECTORS + sector;
};

/**
 * Dựng vỏ từ các đỉnh đã đưa về toạ độ khung xương lúc nghỉ. `torso` là đỉnh thân và áo; `forearm` là đỉnh
 * cẳng tay kèm tay áo, mỗi đỉnh là (tỉ lệ 0..1 dọc cẳng tay, khoảng cách tới trục xương).
 */
export function buildBodyShell(
  torso: Iterable<Point>, forearm: Iterable<readonly [number, number]>, axisZ: number, bottom: number,
): BodyShell {
  const shell: BodyShell = { radius: new Float32Array(ROWS * SECTORS), axisZ, bottom, sleeve: [] };
  for (const [x, y, z] of torso) {
    const at = cell(shell, x, y, z);
    if (at >= 0) shell.radius[at] = Math.max(shell.radius[at], Math.hypot(x, z - axisZ));
  }
  // Ô trống giữa hai đỉnh của một tam giác lớn lấy theo ô bên cạnh, không thì tưởng là chỗ thoáng.
  const seen = shell.radius.slice();
  for (let row = 0; row < ROWS; row += 1) {
    for (let k = 0; k < SECTORS; k += 1) {
      const at = row * SECTORS + k;
      if (seen[at]) continue;
      const below = row ? seen[at - SECTORS] : 0;
      const above = row < ROWS - 1 ? seen[at + SECTORS] : 0;
      const before = k ? seen[at - 1] : 0;
      const after = k < SECTORS - 1 ? seen[at + 1] : 0;
      if ((below && above) || (before && after)) shell.radius[at] = Math.max(below, above, before, after);
    }
  }
  const parts: number[][] = [[], [], [], []];
  for (const [along, away] of forearm) parts[Math.min(3, Math.max(0, Math.floor(along * 4)))].push(away);
  // Phân vị 90: vạt cổ tay áo loe ra một phía không làm cả ống phình theo.
  shell.sleeve = parts.map((list) => list.sort((a, b) => a - b)[Math.floor(list.length * 0.9)] ?? 0.025);
  return shell;
}

interface Attribute {
  count: number;
  getX(index: number): number;
  getY(index: number): number;
  getZ(index: number): number;
  getComponent(index: number, component: number): number;
}
interface SkinnedMeshLike {
  isSkinnedMesh?: boolean;
  geometry?: { attributes?: { position?: Attribute; skinIndex?: Attribute; skinWeight?: Attribute } };
  skeleton?: { bones: THREE.Object3D[]; boneInverses: { elements: ArrayLike<number> }[] };
  bindMatrix?: { elements: ArrayLike<number> };
}
/** Gốc của xương lúc gắn lưới: nghịch đảo của một phép quay kèm dời. */
const bindOrigin = ({ elements: e }: { elements: ArrayLike<number> }) => new THREE.Vector3(
  ...[0, 4, 8].map((c) => -(e[c] * e[12] + e[c + 1] * e[13] + e[c + 2] * e[14]) / (e[c] ** 2 + e[c + 1] ** 2 + e[c + 2] ** 2)) as [number, number, number],
);
interface Humanoid {
  getRawBoneNode?: (name: never) => THREE.Object3D | null | undefined;
}

const TORSO = ['spine', 'chest', 'upperChest', 'leftShoulder', 'rightShoulder'];
const shells = new WeakMap<object, BodyShell | null>();

/** Đo vỏ thân của một model từ lưới có da (bỏ qua khi không đọc được). Nhớ theo model. */
export function measureBodyShell(
  vrm: { scene?: THREE.Object3D; humanoid?: unknown; meta?: { metaVersion?: string } },
  rig: HandRig,
): BodyShell | null {
  const known = shells.get(vrm);
  if (known !== undefined) return known;
  const humanoid = vrm.humanoid as Humanoid | undefined;
  const names = [...TORSO, 'hips', 'neck', 'head', 'leftUpperArm', 'rightUpperArm',
    'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand'];
  const boneOf = new Map<THREE.Object3D, string>();
  for (const name of names) {
    const node = humanoid?.getRawBoneNode?.(name as never);
    if (node) boneOf.set(node, name);
  }
  const torsoBone = rig.upperChest ? 'upperChest' : 'chest';
  const sign = vrm.meta?.metaVersion === '0' ? -1 : 1;
  const torso: Point[] = [];
  const forearm: [number, number][] = [];
  vrm.scene?.traverse((object) => {
    const mesh = object as unknown as SkinnedMeshLike;
    const { position, skinIndex: index, skinWeight: weight } = mesh.geometry?.attributes ?? {};
    if (!mesh.isSkinnedMesh || !mesh.skeleton || !mesh.bindMatrix || !position || !index || !weight) return;
    const { bones, boneInverses } = mesh.skeleton;
    const bind = mesh.bindMatrix.elements;
    // Xương phụ (lò xo áo, ngực) tính theo xương người gần nhất phía trên; tóc dưới đầu nên bị loại.
    const human = bones.map((bone: THREE.Object3D) => {
      let node: THREE.Object3D | null = bone;
      while (node && !boneOf.has(node)) node = node.parent;
      return node ? boneOf.get(node)! : '';
    });
    const rest = (name: string) => {
      const i = bones.findIndex((bone: THREE.Object3D) => boneOf.get(bone) === name);
      return i < 0 ? null : bindOrigin(boneInverses[i]);
    };
    const hips = rest('hips');
    if (!hips) return;
    const arms = (['left', 'right'] as const).map((side) => [rest(`${side}LowerArm`), rest(`${side}Hand`)]);
    for (let i = 0; i < position.count; i += 1) {
      let slot = 0;
      for (let k = 1; k < 4; k += 1) if (weight.getComponent(i, k) > weight.getComponent(i, slot)) slot = k;
      const bone = human[index.getComponent(i, slot)];
      const side = bone === 'leftLowerArm' ? 0 : bone === 'rightLowerArm' ? 1 : -1;
      if (side < 0 && !TORSO.includes(bone)) continue;
      const [x, y, z] = [position.getX(i), position.getY(i), position.getZ(i)];
      const v = new THREE.Vector3(
        bind[0] * x + bind[4] * y + bind[8] * z + bind[12],
        bind[1] * x + bind[5] * y + bind[9] * z + bind[13],
        bind[2] * x + bind[6] * y + bind[10] * z + bind[14],
      );
      if (side < 0) {
        torso.push([sign * (v.x - hips.x) + rig.hips[0], v.y - hips.y + rig.hips[1], sign * (v.z - hips.z) + rig.hips[2]]);
        continue;
      }
      const [from, to] = arms[side];
      if (!from || !to) continue;
      const axis = to.clone().sub(from);
      const along = v.sub(from).dot(axis) / (axis.length() ** 2);
      if (along > 0 && along < 1) forearm.push([along, v.addScaledVector(axis, -along).length()]);
    }
  });
  const shell = torso.length
    ? buildBodyShell(torso, forearm, rig[torsoBone]?.[2] ?? 0, rig.hips[1])
    : null;
  shells.set(vrm, shell);
  return shell;
}

interface Pose {
  upper: THREE.Quaternion;
  lower: THREE.Quaternion;
  hand: THREE.Quaternion;
}
interface Arm {
  side: ArmSide;
  /** Gốc cánh tay trên trong hệ vỏ, theo vai của khung đó. */
  root: THREE.Vector3;
  shoulder: THREE.Quaternion;
  upper: number;
  lower: number;
}

const X = new THREE.Vector3(1, 0, 0);
const twist = (q: THREE.Quaternion) => {
  const deg = (2 * Math.atan2(q.x, q.w)) / RAD;
  return ((((deg + 180) % 360) + 360) % 360) - 180;
};

function joints(arm: Arm, pose: Pose) {
  const s = arm.side === 'left' ? 1 : -1;
  const world = arm.shoulder.clone().multiply(pose.upper);
  const elbow = new THREE.Vector3(s * arm.upper, 0, 0).applyQuaternion(world).add(arm.root);
  const wrist = new THREE.Vector3(s * arm.lower, 0, 0).applyQuaternion(world.multiply(pose.lower)).add(elbow);
  return { elbow, wrist };
}

/** Độ chui sâu nhất (m) của cẳng tay kèm tay áo vào vỏ phía trước. */
function depth(shell: BodyShell, arm: Arm, pose: Pose): number {
  const { elbow, wrist } = joints(arm, pose);
  const p = new THREE.Vector3();
  let deepest = 0;
  for (const t of SAMPLES) {
    p.lerpVectors(elbow, wrist, t);
    const at = cell(shell, p.x, p.y, p.z);
    if (at < 0 || !shell.radius[at]) continue;
    const reach = shell.radius[at] + shell.sleeve[Math.floor(t * 4)];
    deepest = Math.max(deepest, reach - Math.hypot(p.x, p.z - shell.axisZ));
  }
  return deepest;
}

/** Xoay khuỷu `angle` độ; cổ tay và hướng bàn tay giữ nguyên, xoắn thêm chuyển sang cẳng tay. */
function swivel(arm: Arm, pose: Pose, angle: number): Pose {
  if (!angle) return pose;
  const s = arm.side === 'left' ? 1 : -1;
  const reach = new THREE.Vector3(s * arm.upper, 0, 0).applyQuaternion(pose.upper)
    .add(new THREE.Vector3(s * arm.lower, 0, 0).applyQuaternion(pose.upper.clone().multiply(pose.lower)));
  const upper = new THREE.Quaternion().setFromAxisAngle(reach.normalize(), angle * RAD).multiply(pose.upper);
  const world = pose.upper.clone().multiply(pose.lower).multiply(pose.hand);
  const free = upper.clone().multiply(pose.lower).invert().multiply(world);
  const fore = twist(pose.lower);
  const wanted = Math.min(ARM_LIMITS.foreTwist, Math.max(-ARM_LIMITS.foreTwist, fore + twist(free) - twist(pose.hand)));
  const lower = pose.lower.clone().multiply(new THREE.Quaternion().setFromAxisAngle(X, (wanted - fore) * RAD));
  return { upper, lower, hand: upper.clone().multiply(lower).invert().multiply(world) };
}

/** Khớp còn trong giới hạn người và khuỷu không quặt ra sau lưng hay vểnh quá vai. */
function allowed(arm: Arm, before: Pose, after: Pose, flexMax: number): boolean {
  const was = wristAngles(arm.side, before.hand);
  const now = wristAngles(arm.side, after.hand);
  const over = (key: 'side' | 'flex' | 'twist', max: number) =>
    Math.abs(now[key]) > Math.max(max, Math.abs(was[key])) + 0.5;
  if (over('side', ARM_LIMITS.side) || over('flex', flexMax) || over('twist', ARM_LIMITS.handTwist)) return false;
  const old = joints(arm, before).elbow;
  const elbow = joints(arm, after).elbow;
  return elbow.z >= Math.min(old.z, arm.root.z - 0.08) && elbow.y <= Math.max(old.y, arm.root.y - 0.03);
}

/** Góc xoay nhỏ nhất theo chiều `direction` để hết chui; không hết được thì góc chui ít nhất. */
function needed(shell: BodyShell, arm: Arm, pose: Pose, direction: number, flexMax: number) {
  let best = { angle: 0, depth: depth(shell, arm, pose) };
  for (let size = STEP; size <= MAX_SWIVEL && best.depth > TOLERANCE; size += STEP) {
    const turned = swivel(arm, pose, direction * size);
    if (!allowed(arm, pose, turned, flexMax)) continue;
    const d = depth(shell, arm, turned);
    if (d < best.depth - 0.001) best = { angle: size, depth: d };
  }
  return best;
}

type Tracks = Partial<Record<string, ArmTrack>>;

/** Trả chính `tracks` khi không tay nào chui vào thân (hoặc xoay cũng không đỡ). */
export function clearArmsFromShell(
  tracks: Tracks,
  rig: HandRig,
  shell: BodyShell,
  options: { clipName?: string; vrm0?: boolean } = {},
): Tracks {
  const flexMax = CLOSE_HAND_CLIPS.has(options.clipName ?? '') ? ARM_LIMITS.flexClose : ARM_LIMITS.flex;
  let out = tracks;
  for (const side of ['left', 'right'] as const) {
    const names = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`];
    const [upper, lower, hand] = names.map((name) => tracks[name]);
    const points = [`${side}Shoulder`, `${side}UpperArm`, `${side}LowerArm`, `${side}Hand`].map((n) => rig[n]);
    if (!upper || !lower || !hand || points.some((p) => !p)) continue;
    if (lower.times.length !== upper.times.length || hand.times.length !== upper.times.length) continue;
    const [clavicle, root, elbow, wrist] = points.map((p) => new THREE.Vector3(...p));
    const read = (track: ArmTrack, i: number) => {
      const q = new THREE.Quaternion().fromArray(track.values, i * 4);
      return options.vrm0 ? q.set(-q.x, q.y, -q.z, q.w) : q;
    };
    const shoulderTrack = tracks[`${side}Shoulder`];
    const frames = upper.times.map((time, i) => {
      let k = 0;
      while (shoulderTrack && k < shoulderTrack.times.length - 1 && shoulderTrack.times[k + 1] <= time) k += 1;
      const shoulder = shoulderTrack ? read(shoulderTrack, k) : new THREE.Quaternion();
      const arm: Arm = {
        side, shoulder,
        // Vỏ đo ở tư thế nghỉ, gắn với ngực trên: gốc tay chỉ còn đổi theo xương vai.
        root: root.clone().sub(clavicle).applyQuaternion(shoulder).add(clavicle),
        upper: elbow.distanceTo(root), lower: wrist.distanceTo(elbow),
      };
      return { arm, pose: { upper: read(upper, i), lower: read(lower, i), hand: read(hand, i) } };
    });
    if (!frames.some((f) => depth(shell, f.arm, f.pose) > TOLERANCE)) continue;
    // Một chiều cho cả clip để khuỷu không lật qua lật lại.
    const [a, b] = [1, -1].map((direction) => {
      const found = frames.map((f) => needed(shell, f.arm, f.pose, direction, flexMax));
      return { direction, found, left: found.reduce((sum, n) => sum + n.depth * n.depth, 0), turned: found.reduce((sum, n) => sum + n.angle, 0) };
    });
    const pick = b.left < a.left - 1e-5 || (b.left <= a.left + 1e-5 && b.turned < a.turned) ? b : a;
    if (!pick.turned) continue;
    const before = frames.map((f) => depth(shell, f.arm, f.pose));
    // Bao trên có độ dốc giới hạn: khuỷu bắt đầu xoay trước khi tới chỗ chui và trả về từ từ.
    const angles = pick.found.map((n) => n.angle);
    for (let i = 1; i < angles.length; i += 1) angles[i] = Math.max(angles[i], angles[i - 1] - SWIVEL_RATE * (upper.times[i] - upper.times[i - 1]));
    for (let i = angles.length - 2; i >= 0; i -= 1) angles[i] = Math.max(angles[i], angles[i + 1] - SWIVEL_RATE * (upper.times[i + 1] - upper.times[i]));
    const values = [upper, lower, hand].map((track) => [...track.values]);
    let worst = 0;
    frames.forEach((f, i) => {
      let angle = angles[i];
      let turned = swivel(f.arm, f.pose, pick.direction * angle);
      while (angle > 0 && !allowed(f.arm, f.pose, turned, flexMax)) {
        angle = Math.max(0, angle - STEP);
        turned = swivel(f.arm, f.pose, pick.direction * angle);
      }
      worst = Math.max(worst, depth(shell, f.arm, turned));
      if (!angle) return;
      [turned.upper, turned.lower, turned.hand].forEach((q, n) => {
        const before = i ? values[n].slice(i * 4 - 4, i * 4) : values[n].slice(0, 4);
        if (options.vrm0) q.set(-q.x, q.y, -q.z, q.w);
        // Cùng bán cầu với khung trước để nội suy không đi đường vòng.
        const sign = q.x * before[0] + q.y * before[1] + q.z * before[2] + q.w * before[3] < 0 ? -1 : 1;
        values[n].splice(i * 4, 4, sign * q.x, sign * q.y, sign * q.z, sign * q.w);
      });
    });
    // Góc trải sang khung bên cạnh mà làm chỗ sâu nhất tệ hơn thì thôi.
    if (worst > Math.max(...before) - 0.003) continue;
    out = { ...out };
    names.forEach((name, n) => { out[name] = { times: [upper, lower, hand][n].times, values: values[n] }; });
  }
  return out;
}
