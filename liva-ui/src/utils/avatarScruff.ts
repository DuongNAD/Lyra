/**
 * Xách gáy như xách mèo: con lắc quanh gáy, dáng co chân tay, nét mặt, rơi và đáp.
 * Dùng chung cho `workers/avatarWorker.ts` và `composables/use3DModel.ts`, gọi mỗi khung SAU mọi lớp
 * tư thế và biểu cảm, TRƯỚC lò xo tóc/áo. Hướng xương tính theo không gian của `avatarRoot`
 * (x sang phải màn hình, y lên, z về phía người xem) nên không phụ thuộc trục riêng của từng VRM.
 */
import { Matrix4, Quaternion, Vector3, type Object3D, type PerspectiveCamera } from 'three';

export interface ScruffPointer {
  /** Toạ độ con trỏ chuẩn hoá theo khung vẽ: 0..1, gốc góc trái trên. */
  x: number;
  y: number;
}

/* ── Con lắc ─────────────────────────────────────────────────────────── */
export const SCRUFF_STEP_S = 1 / 120; // bước cố định: kết quả không đổi theo FPS
export const SCRUFF_FREQ_HZ = 1.5; // một nhịp ~0,67 s, cỡ thú bông cầm tay
export const SCRUFF_DAMPING = 0.22; // mỗi nhịp còn ~1/4 biên độ: 2-3 nhịp, yên sau ~1,5 s
export const SCRUFF_GAIN = 3.3; // kéo 1 chiều cao màn/s rồi dừng thì văng ~20 độ
export const SCRUFF_MAX_RAD = (35 * Math.PI) / 180; // giật mạnh cũng không xoay vòng
export const SCRUFF_MAX_PITCH_RAD = 0.08; // trước-sau chỉ gợi ý
const VELOCITY_SMOOTH_S = 0.06; // lọc răng cưa của sự kiện chuột
const REST_RAD = 0.003;
/** Từng đốt trễ (giây) so với thân và văng rộng hơn (hệ số): càng ra ngoài càng trễ, càng rộng. */
export const SEGMENTS = {
  hips: [0.07, 1.08],
  head: [0.1, 1.15],
  thigh: [0.14, 1.2],
  shin: [0.22, 1.4],
  foot: [0.31, 1.65],
  upperArm: [0.08, 1.12],
  foreArm: [0.17, 1.3],
  hand: [0.26, 1.55],
} as const;
export const LIMB_MAX_RAD = (45 * Math.PI) / 180; // chân văng tối đa 45 độ
const HISTORY = 64; // đủ cho độ trễ dài nhất

/* ── Nhịp thời gian ──────────────────────────────────────────────────── */
export const PICKUP_S = 0.18; // gáy trượt về con trỏ, không dịch chuyển tức thời (lò xo tóc không nổ)
const RAISE_S = 0.25; // vào thế treo, nhanh dần
export const LOOK_AT_HAND_S = 1.5;
export const KICK_AT_S = 4; // ngọ nguậy lần đầu
export const KICK_S = 0.9; // co chân hai cái rồi rũ lại
export const WIGGLE_EVERY_S = 8; // sau đó cứ 6-10 giây một cái
const GAZE_EVERY_S = 4.2; // yên không quá 3 giây là lại ngước nhìn con trỏ
export const LAND_DOWN_S = 0.15; // chùng xuống nhanh khi chạm đất
export const LAND_S = LAND_DOWN_S + 0.5; // rồi đứng dậy trong nửa giây
const LAND_FLEX_RAD = 0.28; // cộng độ chùng sẵn của thế đứng: gối ~45 độ, hông hạ ~5 cm
const TOE_TIP_RAD = 0.42; // mũi chân chạm trước, gót hạ sau
const TOE_TIP_S = 0.07;
const FOOT_LENGTH = 0.11; // cổ chân tới mũi, đơn vị model
export const DIZZY_S = 1;
export const GRAVITY_MS2 = 9.81; // rơi tự do theo cỡ nhân vật (đơn vị model là mét), không theo cỡ màn
const SETTLE_S = 0.08; // góc và lệch ngang tắt khi đang rơi
const SOFT_DROP_SCREENS = 0.04; // thấp hơn thì chỉ đặt chân xuống
const SHAKE_SPEED = 0.8; // chiều cao màn/s mới tính là một lần giật
const SHAKE_WINDOW_S = 1.6;
const SHAKE_REVERSALS = 4;
const JUMP_SCREENS = 0.5; // con trỏ nhảy xa (đổi màn) thì đặt lại lò xo
/** Nhấc lên thì thân xoay nghiêng cho đường lưng cong chữ C lộ ra trước người dùng. */
export const SCRUFF_YAW_RAD = (24 * Math.PI) / 180;
const YAW_EASE_S = 0.16;
/** Phần khối lượng mỗi đoạn thân (xương đầu, xương cuối, tỉ lệ) để tính trọng tâm. */
export const MASSES: ReadonlyArray<readonly [string, string, number]> = [
  ['neck', 'head', 0.08],
  ['hips', 'neck', 0.43],
  ['leftUpperArm', 'leftLowerArm', 0.03], ['rightUpperArm', 'rightLowerArm', 0.03],
  ['leftLowerArm', 'leftHand', 0.025], ['rightLowerArm', 'rightHand', 0.025],
  ['leftUpperLeg', 'leftLowerLeg', 0.11], ['rightUpperLeg', 'rightLowerLeg', 0.11],
  ['leftLowerLeg', 'leftFoot', 0.07], ['rightLowerLeg', 'rightFoot', 0.07],
];
/** Lúc rơi/đáp, lò xo chỉ "thấy" thân đi tối đa chừng này (đơn vị model/giây): tóc, áo bốc nhẹ, không dựng ngược. */
export const FALL_SPRING_SPEED = 0.5;

interface SpringTail {
  bone?: { name?: string };
  center?: Object3D | null;
  _currentTail?: Vector3;
  _prevTail?: Vector3;
}

/** Lúc xách đung đưa: cho tóc bay rộng hơn lúc rơi nhưng không gom thành túm ngang. */
export const HELD_SPRING_SPEED = 0.55;
/** Tay chỉ đung nhẹ quanh dáng treo để bàn tay không trôi xuống dưới thắt lưng. */
export const ARM_LAG_MAX_RAD = (9 * Math.PI) / 180;

/** 0,7..1,3 theo tên lọn (bỏ số đốt), để các lọn lệch pha nhau. */
export function lockPhase(name: string): number {
  let hash = 0;
  for (const c of name.replace(/[_.]?\d+$/, '')) hash = (hash * 31 + c.charCodeAt(0)) % 997;
  return 0.7 + 0.6 * ((hash * 0.618) % 1);
}

/** Dời cả đuôi lò xo theo phần quãng vượt ngưỡng, coi như thân chưa từng đi nhanh đến thế. */
export function followSprings(joints: Iterable<unknown>, moved: Vector3, limit: number): void {
  const length = moved.length();
  if (length <= limit * 0.7) return;
  const excess = new Vector3();
  for (const joint of joints as Iterable<SpringTail>) {
    // Lò xo có tâm riêng đã tính theo tâm ấy, không cần dời
    if (joint.center) continue;
    const own = limit * lockPhase(joint.bone?.name ?? '');
    if (length <= own) continue;
    excess.copy(moved).multiplyScalar(1 - own / length);
    joint._currentTail?.add(excess);
    joint._prevTail?.add(excess);
  }
}

/** Gáy nằm sau xương cổ một đoạn bằng chừng này lần khoảng cổ-đầu (chỗ cổ áo). */
export const NAPE_BACK = 0.45;

export interface PendulumState {
  angle: number;
  velocity: number;
  pitch: number;
  pitchVelocity: number;
}

export const createPendulum = (): PendulumState => ({ angle: 0, velocity: 0, pitch: 0, pitchVelocity: 0 });

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smooth = (t: number) => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};

/** Một bước con lắc; `ax`, `ay` là gia tốc con trỏ (chiều cao màn/s², x sang phải, y lên). */
export function stepPendulum(s: PendulumState, ax: number, ay: number, dt: number, damping = SCRUFF_DAMPING): void {
  const w = 2 * Math.PI * SCRUFF_FREQ_HZ;
  s.velocity += (-w * w * s.angle - 2 * damping * w * s.velocity - SCRUFF_GAIN * ax) * dt;
  s.angle += s.velocity * dt;
  if (Math.abs(s.angle) > SCRUFF_MAX_RAD) {
    s.angle = Math.sign(s.angle) * SCRUFF_MAX_RAD;
    if (s.velocity * s.angle > 0) s.velocity = 0;
  }
  s.pitchVelocity += (-w * w * s.pitch - 1.2 * w * s.pitchVelocity + 0.5 * ay) * dt;
  s.pitch = clamp(s.pitch + s.pitchVelocity * dt, -SCRUFF_MAX_PITCH_RAD, SCRUFF_MAX_PITCH_RAD);

  if (ax === 0 && Math.abs(s.angle) < REST_RAD && Math.abs(s.velocity) < REST_RAD * 8) s.angle = s.velocity = 0;
}

/** Ngọ nguậy: 0 ngoài cửa sổ, hai nhịp so le bên trong. */
export function kickAmount(heldS: number, side: 1 | -1): number {
  if (heldS < KICK_AT_S) return 0;
  const u = ((heldS - KICK_AT_S) % WIGGLE_EVERY_S) / KICK_S;
  if (u <= 0 || u >= 1) return 0;
  return Math.sin(u * Math.PI) * Math.sin(u * Math.PI * 4) * side;
}

export interface ScruffHumanoidHost {
  humanoid?: { getNormalizedBoneNode: (name: never) => Object3D | null } | null;
  expressionManager?: {
    setValue: (name: string, weight: number) => void;
    getValue?: (name: string) => number | null | undefined;
    getExpression?: (name: string) => unknown;
  } | null;
  springBoneManager?: { reset?: () => void; joints?: Iterable<unknown> } | null;
  scene?: Object3D | null;
}

export interface ScruffFrame {
  vrm: ScruffHumanoidHost;
  root: Object3D;
  camera: PerspectiveCamera;
  delta: number;
  /** Chân đứng ở đâu (world) nếu không bị xách: từ vị trí màn hình của locomotion. */
  base: { x: number; y: number };
  view: { width: number; height: number };
  /** 0..1 theo tính cách nhân vật. */
  playfulness: number;
  speaking: boolean;
}

export interface ScruffResult {
  /** Góc nhìn cần đặt (độ, pitch âm là ngước lên); `null` = không can thiệp. */
  gaze: { yaw: number; pitch: number } | null;
  /** Đúng một khung, khi đã đáp (và hết chóng mặt) sau một cú rơi thật. */
  dropped: boolean;
}

type Phase = 'idle' | 'held' | 'fall' | 'land' | 'dizzy';

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const;
const PARTS = ['Metacarpal', 'Proximal', 'Intermediate', 'Distal'] as const;
const X_AXIS = new Vector3(1, 0, 0);
const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);

/* Biến tạm dùng chung: không cấp phát mỗi khung. */
const qa = new Quaternion();
const qb = new Quaternion();
const qParent = new Quaternion();
const qRoot = new Quaternion();
const qScene = new Quaternion();
const va = new Vector3();
const vb = new Vector3();
const vc = new Vector3();
const vd = new Vector3();
const nape = new Vector3();
const ma = new Matrix4();
const mb = new Matrix4();

/** Ma trận trực chuẩn từ hướng xương và một hướng tham chiếu. */
function basis(out: Matrix4, dir: Vector3, ref: Vector3): Matrix4 {
  const x = va.copy(dir).normalize();
  const y = vb.copy(ref).addScaledVector(x, -ref.dot(x)).normalize();
  return out.makeBasis(x, y, vc.crossVectors(x, y));
}

export function createScruff() {
  let phase: Phase = 'idle';
  let pointer: ScruffPointer | null = null;
  let last: ScruffPointer | null = null;
  let pendulum = createPendulum();
  const history = new Float32Array(HISTORY);
  let cursor = 0;
  let yaw = 0;
  let tilt = 0;
  let side = 1;
  let stance: { dirs: (Vector3 | null)[]; ankle: number | null } | null = null;
  const lastHead = new Vector3();
  let accumulator = 0;
  let sim: ScruffPointer | null = null;
  let smoothVx = 0;
  let smoothVy = 0;
  let heldS = 0;
  let phaseS = 0;
  let clockS = 0;
  let weight = 0;
  const offset = new Vector3();
  /** Túm lại giữa lúc đang rơi/đáp: dáng đang có, để chuyển tiếp sang dáng treo thay vì về dáng đứng. */
  let carry: Map<Object3D, Quaternion> | null = null;
  let carryWeight = 0;
  /** Hông đang hạ bao nhiêu khi đáp. */
  let sunk = 0;
  /** Độ lệch lúc vừa túm (túm lại giữa lúc đang rơi thì không giật về sàn). */
  const from = new Vector3();
  let fallSpeed = 0;
  let fallScreens = 0;
  let crouch = 0;
  let reversals: number[] = [];
  let lastSwipe = 0;
  let dizzy = false;
  const saved = new Map<Object3D, Quaternion>();
  const written = new Set<string>();
  let face: ScruffHumanoidHost['expressionManager'] = null;

  function reset(): void {
    phase = 'idle';
    pointer = last = sim = null;
    pendulum = createPendulum();
    history.fill(0);
    yaw = tilt = 0;
    stance = null;
    carry = null;
    carryWeight = sunk = 0;
    side = 1;
    accumulator = smoothVx = smoothVy = heldS = phaseS = weight = fallSpeed = crouch = 0;
    offset.set(0, 0, 0);
    from.set(0, 0, 0);
    reversals = [];
    lastSwipe = 0;
    dizzy = false;
    clearFace();
  }

  function set(active: boolean, at?: ScruffPointer): void {
    if (active) {
      if (phase !== 'held') {
        // Gọi giữa hai khung nên xương còn nguyên dáng vừa vẽ
        carry = phase === 'idle' ? null : new Map([...saved.keys()].map((node) => [node, node.quaternion.clone()]));
        carryWeight = phase === 'idle' ? 0 : weight;
        phase = 'held';
        heldS = phaseS = 0;
        last = sim = null;
        reversals = [];
        dizzy = false;
        from.set(offset.x, offset.y - sunk, offset.z);
      }
      if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) pointer = { x: at.x, y: at.y };
    } else if (phase === 'held' && heldS === 0) {
      reset(); // chưa vẽ khung nào thì không có gì để rơi
    } else if (phase === 'held') {
      phase = 'fall';
      phaseS = 0;
      fallSpeed = 0;
      pointer = last = null;
    }
  }

  /** Trả các xương về giá trị trước khi lớp này ghi; gọi TRƯỚC lớp tư thế nền của khung kế. */
  function restore(): void {
    for (const [node, q] of saved) node.quaternion.copy(q);
    saved.clear();
  }

  function touch(node: Object3D): void {
    if (!saved.has(node)) saved.set(node, node.quaternion.clone());
  }

  function express(name: string, value: number): void {
    face?.setValue(name, value);
    written.add(name);
  }

  function clearFace(): void {
    for (const name of written) face?.setValue(name, 0);
    written.clear();
  }

  function simulate(f: ScruffFrame): void {
    const dt = clamp(f.delta, 0, 0.1);
    const to = pointer;
    let from = last ?? to;
    last = to ? { ...to } : null;
    const aspect = f.view.width / f.view.height;
    let swipe = to && from && dt > 0 ? ((to.x - from.x) * aspect) / dt : 0; // vận tốc cả khung, để đếm lắc
    if (to && from && Math.hypot((to.x - from.x) * aspect, to.y - from.y) > JUMP_SCREENS) {
      f.vrm.springBoneManager?.reset?.();
      swipe = smoothVx = smoothVy = 0;
      from = to;
      sim = { ...to };
    }
    if (Math.abs(swipe) > SHAKE_SPEED) {
      if (lastSwipe !== 0 && Math.sign(swipe) !== lastSwipe) reversals.push(clockS);
      lastSwipe = Math.sign(swipe);
    }
    reversals = reversals.filter((t) => clockS - t < SHAKE_WINDOW_S);
    if (reversals.length >= SHAKE_REVERSALS) dizzy = true;

    // Taygeta tinh nghịch hơn: tắt dần chậm hơn nên đung đưa lâu hơn
    const damping = SCRUFF_DAMPING * (1.2 - 0.5 * f.playfulness);
    if (from && !sim) sim = { ...from };
    let at = -accumulator; // mốc của bước kế tính từ đầu khung
    accumulator += dt;
    const blend = 1 - Math.exp(-SCRUFF_STEP_S / VELOCITY_SMOOTH_S);
    while (accumulator >= SCRUFF_STEP_S - 1e-9) {
      // Lấy vị trí con trỏ đúng mốc của bước (nội suy trong khung) nên FPS nào cũng ra cùng vận tốc
      at += SCRUFF_STEP_S;
      let vx = 0;
      let vy = 0;
      if (to && from && sim && dt > 0) {
        const u = clamp(at / dt, 0, 1);
        const x = from.x + (to.x - from.x) * u;
        const y = from.y + (to.y - from.y) * u;
        vx = ((x - sim.x) * aspect) / SCRUFF_STEP_S;
        vy = (sim.y - y) / SCRUFF_STEP_S;
        sim = { x, y };
      }
      const px = smoothVx;
      const py = smoothVy;
      smoothVx += (vx - smoothVx) * blend;
      smoothVy += (vy - smoothVy) * blend;
      if (Math.abs(smoothVx) < 1e-4) smoothVx = 0;
      if (Math.abs(smoothVy) < 1e-4) smoothVy = 0;
      stepPendulum(pendulum, (smoothVx - px) / SCRUFF_STEP_S, (smoothVy - py) / SCRUFF_STEP_S, SCRUFF_STEP_S, damping);
      cursor = (cursor + 1) % HISTORY;
      history[cursor] = pendulum.angle;
      accumulator -= SCRUFF_STEP_S;
    }
  }

  /* ── Tư thế ── */

  const bone = (f: ScruffFrame, name: string): Object3D | null => {
    const node = f.vrm.humanoid?.getNormalizedBoneNode(name as never);
    return node?.quaternion && typeof node.getWorldQuaternion === 'function' ? node : null;
  };

  /** Xoay thêm quanh một trục của avatarRoot. */
  function turn(node: Object3D | null, axis: Vector3, angle: number): void {
    if (!node?.parent || !angle) return;
    touch(node);
    node.parent.getWorldQuaternion(qParent);
    qa.setFromAxisAngle(vd.copy(axis).applyQuaternion(qRoot), angle);
    qb.copy(qParent).invert().multiply(qa).multiply(qParent);
    node.quaternion.premultiply(qb);
    node.updateWorldMatrix(false, true);
  }

  /**
   * Chĩa xương tới `dir`. `restRef`/`ref` giữ độ vặn: `restRef` theo tư thế chữ T (hệ world lúc
   * nhân vật nhìn thẳng), `ref` là hướng mong muốn trong hệ avatarRoot.
   */
  function aim(f: ScruffFrame, name: string, childName: string, dir: Vector3, restRef: Vector3, ref: Vector3, w = weight): void {
    const node = bone(f, name);
    const child = bone(f, childName);
    if (!node?.parent || !child || !f.vrm.scene) return;
    f.vrm.scene.getWorldQuaternion(qScene);
    const restDir = new Vector3().copy(child.position).applyQuaternion(qScene);
    if (restDir.lengthSq() < 1e-10) return;
    basis(ma, restDir, new Vector3().copy(restRef).applyQuaternion(qRoot));
    basis(mb, new Vector3().copy(dir).applyQuaternion(qRoot), new Vector3().copy(ref).applyQuaternion(qRoot));
    qa.setFromRotationMatrix(mb.multiply(ma.transpose())).multiply(qScene);
    node.parent.getWorldQuaternion(qParent).invert();
    touch(node);
    node.quaternion.slerp(qParent.multiply(qa), w);
    node.updateWorldMatrix(false, true);
  }

  function curlFingers(f: ScruffFrame, side: 'left' | 'right'): void {
    for (const [i, finger] of FINGERS.entries()) {
      for (const part of PARTS) {
        const node = bone(f, side + finger + part);
        if (!node || !f.vrm.scene) continue;
        const along = va.copy(node.children[0]?.position ?? node.position).normalize();
        f.vrm.scene.getWorldQuaternion(qScene).invert();
        const palm = vb.set(0, -1, 0).applyQuaternion(qRoot).applyQuaternion(qScene);
        const axis = vc.crossVectors(along, palm);
        if (axis.lengthSq() < 1e-8) continue;
        // Cong thả lỏng, ngón út cong hơn ngón trỏ; ngón cái gần như để yên
        const curl = finger === 'Thumb' ? 0.2 : part === 'Metacarpal' ? 0 : 0.3 + i * 0.07;
        touch(node);
        qa.setFromAxisAngle(axis.normalize(), curl);
        node.quaternion.slerp(qa, weight);
      }
    }
  }

  /**
   * Hướng tham chiếu giữ độ vặn cho xương đang cử động: lấy ở hướng nghỉ `rest` rồi xoay theo xương.
   * Chiếu thẳng một trục cố định lên xương thì khi xương gần song song trục ấy, độ vặn nhảy hàng chục độ.
   */
  const carried = (ref: Vector3, rest: Vector3, dir: Vector3): Vector3 =>
    ref.clone().addScaledVector(rest, -ref.dot(rest)).normalize().applyQuaternion(new Quaternion().setFromUnitVectors(rest, dir));

  /** Bàn tay rũ 55 độ so với cẳng tay. */
  const droop = (fore: Vector3): Vector3 => {
    const perp = new Vector3(0, -1, 0).addScaledVector(fore, fore.y).normalize();
    return fore.clone().multiplyScalar(Math.cos(55 * DEG)).addScaledVector(perp, Math.sin(55 * DEG));
  };

  const V = (x: number, y: number, z: number) => new Vector3(x, y, z).normalize();
  const FRONT = new Vector3(0, 0, 1);
  const PALM = new Vector3(0, -1, 0);
  const DEG = Math.PI / 180;

  /** Độ lệch thêm của một đốt so với thân (rad, quanh trục z): bản trễ của góc con lắc. */
  function lag(segment: keyof typeof SEGMENTS): number {
    const [delay, gain] = SEGMENTS[segment];
    const past = history[(cursor - Math.round(delay / SCRUFF_STEP_S) + HISTORY) % HISTORY]!;
    return clamp(past * gain, -LIMB_MAX_RAD, LIMB_MAX_RAD) - pendulum.angle;
  }

  /** Hướng xương trong mặt phẳng trước-sau: `forwardDeg` 0 là buông thẳng xuống, dương là đưa ra trước. */
  const hang = (side: number, out: number, forwardDeg: number, swing: number): Vector3 =>
    V(side * out, -Math.cos(forwardDeg * DEG), Math.sin(forwardDeg * DEG)).applyAxisAngle(Z_AXIS, swing);

  function limbs(f: ScruffFrame): void {
    const w = weight;
    const hips = lag('hips') * w;
    // Thở nhẹ và một nhún nhỏ lúc vừa rơi vào thế treo
    const breath = Math.sin(clockS * 1.7) * 1.2;
    const bounce = heldS > PICKUP_S ? Math.sin((heldS - PICKUP_S) * 13) * Math.exp((PICKUP_S - heldS) * 6) * 9 : 0;

    // Lưng chữ C: khung chậu cuộn dưới, ba đốt sống gập đều, đầu gục
    turn(bone(f, 'hips'), X_AXIS, -16 * DEG * w);
    turn(bone(f, 'hips'), Z_AXIS, hips);
    turn(bone(f, 'spine'), Z_AXIS, -hips);
    const upper = bone(f, 'upperChest');
    turn(bone(f, 'spine'), X_AXIS, (upper ? 12 : 18) * DEG * w);
    turn(bone(f, 'chest'), X_AXIS, ((upper ? 12 : 18) + breath) * DEG * w);
    turn(upper, X_AXIS, 12 * DEG * w);
    // Đầu quay bù phần thân đã xoay để mặt vẫn về phía người dùng, hơi nghiêng một bên
    turn(bone(f, 'neck'), Y_AXIS, -yaw * 0.35);
    turn(bone(f, 'head'), Y_AXIS, -yaw * 0.55);
    turn(bone(f, 'neck'), X_AXIS, -10 * DEG * w);
    turn(bone(f, 'head'), X_AXIS, -12 * DEG * w);
    turn(bone(f, 'head'), Z_AXIS, 9 * DEG * w + lag('head') * w);

    for (const side of ['left', 'right'] as const) {
      const root = bone(f, `${side}UpperArm`);
      const chest = bone(f, 'chest') ?? bone(f, 'spine');
      if (!root || !chest) continue;
      root.getWorldPosition(va);
      chest.getWorldPosition(vb);
      const s: 1 | -1 = va.sub(vb).applyQuaternion(qa.copy(qRoot).invert()).x >= 0 ? 1 : -1;

      // Vai bị cổ áo kéo nhô lên phía tai
      turn(bone(f, `${side}Shoulder`), Z_AXIS, 28 * DEG * s * w);

      const wiggle = kickAmount(heldS, s) * (0.7 + f.playfulness);
      const odd = s > 0 ? 1 : 0; // hai bên lệch nhau cho tự nhiên

      // Tay chân mèo: khuỷu gập ~85 độ, hai bàn tay ngang bụng trên, lệch nhau vài cm
      const sway = (segment: keyof typeof SEGMENTS) => clamp(lag(segment), -ARM_LAG_MAX_RAD, ARM_LAG_MAX_RAD);
      const arm = hang(s, 0.2, 30 + odd * 8 + breath, sway('upperArm'));
      const fore = hang(-s, 0.4, 112 + odd * 8 + wiggle * 12, sway('foreArm'));
      const hand = droop(fore).applyAxisAngle(Z_AXIS, sway('hand'));
      const foreRest = hang(-s, 0.4, 112 + odd * 8, 0);
      const palm = V(0, -0.5, -1);
      aim(f, `${side}UpperArm`, `${side}LowerArm`, arm, FRONT, fore);
      aim(f, `${side}LowerArm`, `${side}Hand`, fore, PALM, carried(palm, foreRest, fore));
      aim(f, `${side}Hand`, `${side}MiddleProximal`, hand, PALM, carried(palm, droop(foreRest), hand));
      curlFingers(f, side);

      // Co chân như mèo con: đùi gập cao, gối gập sâu, hai gối khép và cùng ngả sang một bên
      // Thân không có xương ngón chân (đời 0.2.5) skin gối kém, gập sâu là nhọn: bớt gối, bù đùi
      const stiffKnee = bone(f, `${side}Toes`) ? 0 : 1;
      const thigh = 66 + odd * 8 + stiffKnee * 8 + wiggle * 16 + bounce;
      const knee = 100 + odd * 6 - stiffKnee * 14 + wiggle * 24 + bounce * 1.5;
      const lean = 10 * DEG;
      const thighDir = hang(-s, 0.09, thigh, lag('thigh')).applyAxisAngle(Y_AXIS, lean);
      const thighRest = hang(-s, 0.09, 66 + odd * 8 + stiffKnee * 8, 0).applyAxisAngle(Y_AXIS, lean);
      // Cẳng chân bắt chéo nhẹ
      const shinDir = hang(-s, 0.13 + odd * 0.04, thigh - knee, lag('shin')).applyAxisAngle(Y_AXIS, lean);
      aim(f, `${side}UpperLeg`, `${side}LowerLeg`, thighDir, FRONT, carried(FRONT, thighRest, thighDir));
      aim(f, `${side}LowerLeg`, `${side}Foot`, shinDir, FRONT, FRONT);
      // Bàn chân buông, mũi chúc xuống
      aim(f, `${side}Foot`, `${side}Toes`, hang(-s, 0.1, 24 - odd * 8, lag('foot')), FRONT, FRONT);
    }
  }

  const LEGS = [
    ['leftUpperLeg', 'leftLowerLeg'], ['leftLowerLeg', 'leftFoot'], ['leftFoot', 'leftToes'],
    ['rightUpperLeg', 'rightLowerLeg'], ['rightLowerLeg', 'rightFoot'], ['rightFoot', 'rightToes'],
  ] as const;

  /** Độ cao cổ chân thấp nhất so với gốc nhân vật. */
  function ankleHeight(f: ScruffFrame): number | null {
    const left = bone(f, 'leftFoot');
    const right = bone(f, 'rightFoot');
    if (!left || !right) return null;
    f.root.updateWorldMatrix(true, true);
    return Math.min(left.getWorldPosition(va).y, right.getWorldPosition(vb).y) - f.root.position.y;
  }

  /** Nhớ thế đứng lúc vừa bị nhấc để đáp xuống đúng chỗ cũ, bàn chân không trượt. */
  function rememberStance(f: ScruffFrame): void {
    const dirs = LEGS.map(([from, to]) => {
      const a = bone(f, from);
      const b = bone(f, to);
      return a && b ? b.getWorldPosition(new Vector3()).sub(a.getWorldPosition(va)).normalize() : null;
    });
    stance = { dirs, ankle: ankleHeight(f) };
  }

  /** Đưa hai chân về thế đứng đã nhớ. */
  function standLegs(f: ScruffFrame, w: number): void {
    LEGS.forEach(([from, to], i) => {
      const dir = stance?.dirs[i];
      if (dir) aim(f, from, to, dir, FRONT, FRONT, w);
    });
  }

  /** Vừa chạm đất hai tay lệch nhau giữ thăng bằng: trái dang cao, phải đưa ra trước ngang eo. */
  function balance(f: ScruffFrame, armSide: number, w: number): void {
    for (const [side, s, out, fore] of [
      ['left', 1, V(0.75, -0.55, 0.15), V(0.65, -0.25, 0.55)],
      ['right', -1, V(0.3, -0.92, -0.05), V(0.4, -0.35, 0.7)],
    ] as const) {
      const x = s * armSide;
      aim(f, `${side}UpperArm`, `${side}LowerArm`, V(Math.abs(out.x) * x, out.y, out.z), FRONT, FRONT, w);
      aim(f, `${side}LowerArm`, `${side}Hand`, V(Math.abs(fore.x) * x, fore.y, fore.z), PALM, PALM, w);
    }
  }

  /** Chùng gối đối xứng quanh thế đứng. */
  function bend(f: ScruffFrame, angle: number): void {
    if (!angle) return;
    for (const side of ['left', 'right'] as const) {
      turn(bone(f, `${side}UpperLeg`), X_AXIS, -angle);
      turn(bone(f, `${side}LowerLeg`), X_AXIS, angle * 2);
      turn(bone(f, `${side}Foot`), X_AXIS, -angle);
    }
    turn(bone(f, 'spine'), X_AXIS, angle * 0.45);
  }

  function expressions(f: ScruffFrame, pout: number): void {
    face = f.vrm.expressionManager ?? null;
    if (!face) return;
    const has = (n: string) => Boolean(face?.getExpression?.(n));
    // Mắt mở tròn nhìn lên; lúc đầu ngơ ngác, sau phụng phịu
    if (has('surprised_eye') || has('brow_surprised')) {
      express('surprised_eye', 0.4 * weight);
      express('brow_surprised', 0.4 * (1 - pout) * weight);
    } else if (!f.speaking) {
      express('surprised', 0.25 * (1 - pout) * weight);
    }
    // Mày trong nhướn nhẹ, môi chúm phụng phịu rất nhẹ; đang nói thì không đụng miệng
    if (!f.speaking) {
      express('sad', 0.2 * pout * weight);
      express('ou', 0.18 * pout * weight);
    }
    const lids = phase === 'dizzy' ? 0.55 : 0;
    if (lids > 0.01) express('blink', Math.max(face.getValue?.('blink') ?? 0, lids));
    else if (written.delete('blink')) face.setValue('blink', 0);
  }

  /** Trọng tâm toàn thân (world) theo tư thế hiện tại. */
  function massCentre(f: ScruffFrame, out: Vector3): Vector3 | null {
    let total = 0;
    out.set(0, 0, 0);
    for (const [from, to, mass] of MASSES) {
      const a = bone(f, from);
      const b = bone(f, to);
      if (!a || !b) continue;
      a.getWorldPosition(va);
      b.getWorldPosition(vb);
      out.addScaledVector(va.add(vb), mass / 2);
      total += mass;
    }
    return total ? out.multiplyScalar(1 / total) : null;
  }

  /** Vị trí gáy (world) theo tư thế hiện tại. */
  function napePoint(f: ScruffFrame, out: Vector3): Vector3 | null {
    const neck = bone(f, 'neck') ?? bone(f, 'head');
    const head = bone(f, 'head');
    if (!neck || !head) return null;
    neck.getWorldPosition(out);
    head.getWorldPosition(va);
    const back = va.distanceTo(out) * NAPE_BACK;
    return out.add(vb.set(0, 0, -back).applyQuaternion(qRoot));
  }

  function update(f: ScruffFrame): ScruffResult {
    const result: ScruffResult = { gaze: null, dropped: false };
    if (phase === 'idle') return result;
    const dt = clamp(f.delta, 0, 0.1);
    clockS += dt;
    phaseS += dt;
    const root = f.root;
    const euler = root.rotation as { order?: string };
    // Ma trận Rx·Rz·Ry: xoay nghiêng thân trước, rồi con lắc trên mặt màn hình, rồi cân trọng tâm
    euler.order = 'XZY';
    root.getWorldQuaternion(qRoot);

    if (phase === 'held') {
      heldS += dt;
      if (heldS <= dt) yaw = root.rotation.y;
      if (!stance) rememberStance(f);
      simulate(f);
      // Xoay về phía đang kéo tới; chỉ đổi bên khi kéo dứt khoát
      if (Math.abs(smoothVx) > SHAKE_SPEED * 0.6) side = Math.sign(smoothVx);
      yaw += (side * SCRUFF_YAW_RAD - yaw) * (1 - Math.exp(-dt / YAW_EASE_S));
      // Rơi vào thế treo: nhanh dần
      weight = Math.min(1, heldS / RAISE_S) ** 2;
    } else {
      carry = null;
      const decay = Math.exp(-dt / SETTLE_S);
      pendulum.angle *= decay;
      pendulum.pitch *= decay;
      for (let i = 0; i < HISTORY; i += 1) history[i] *= decay;
      offset.x *= decay;
      offset.z *= decay;
      // Đang rơi vẫn giữ nửa dáng co chân tay; chạm đất mới nhả hẳn
      weight = Math.max(phase === 'fall' ? Math.min(weight, 0.45) : 0, weight - dt / 0.3);
      yaw *= decay;
      tilt *= decay;
    }

    if (phase === 'fall') {
      if (offset.y > 0) {
        fallSpeed += GRAVITY_MS2 * root.scale.y * dt;
        offset.y = Math.max(0, offset.y - fallSpeed * dt);
      } else {
        offset.y = Math.min(0, offset.y * Math.exp(-dt / SETTLE_S) + 1e-4);
      }
      if (offset.y === 0 || (offset.y < 0 && offset.y > -0.005)) {
        offset.y = 0;
        phase = 'land';
        phaseS = 0;
        crouch = fallScreens < SOFT_DROP_SCREENS ? 0.1 : LAND_FLEX_RAD;
        // Chạm đất thì thân thẳng ngay, bàn chân không xoay trượt trên sàn
        pendulum.angle = pendulum.pitch = yaw = tilt = 0;
      }
    }

    const pout = phase === 'held' ? smooth((heldS - LOOK_AT_HAND_S - 0.3) / 0.6) : 0;
    root.rotation.y = yaw;
    root.rotation.z = pendulum.angle;
    root.rotation.x = pendulum.pitch + tilt;
    root.updateWorldMatrix(true, true);
    root.getWorldQuaternion(qRoot);

    if (carry) {
      // Dựng đủ dáng treo rồi trộn từ dáng đang có sang; trọng số thấp thì sẽ sụt về dáng đứng
      const ramp = weight;
      weight = 1;
      limbs(f);
      weight = Math.max(carryWeight, ramp);
      // Cùng nhịp với trọng số dáng: trộn xong đúng lúc trọng số đủ 1
      const k = smooth(heldS / RAISE_S);
      for (const node of carry.keys()) touch(node);
      for (const [node, base] of saved) node.quaternion.slerpQuaternions(carry.get(node) ?? base, qa.copy(node.quaternion), k);
      root.updateWorldMatrix(false, true);
      if (k >= 1) carry = null;
    } else if (weight > 0) limbs(f);

    let drop = 0;
    if (phase === 'land') {
      const u = phaseS / LAND_S;
      // Chùng nhanh, đứng dậy chậm và mềm
      const k = phaseS < LAND_DOWN_S ? smooth(phaseS / LAND_DOWN_S) : 1 - smooth((phaseS - LAND_DOWN_S) / (LAND_S - LAND_DOWN_S));
      standLegs(f, 1 - smooth((u - 0.6) / 0.4));
      const arm = bone(f, 'leftUpperArm');
      if (arm && f.vrm.scene && crouch >= LAND_FLEX_RAD) {
        const armSide = Math.sign(va.copy(arm.position).applyQuaternion(f.vrm.scene.getWorldQuaternion(qScene)).x) || 1;
        balance(f, armSide, smooth(phaseS / 0.08) * (1 - smooth((u - 0.45) / 0.55)));
      }
      bend(f, crouch * k);
      // Mũi chân chạm trước: gót còn hơi nhấc, hạ nốt trong vài khung
      const tip = TOE_TIP_RAD * (1 - smooth(phaseS / TOE_TIP_S));
      if (tip > 0) {
        for (const foot of ['leftFoot', 'rightFoot']) turn(bone(f, foot), X_AXIS, tip);
      }
      // Hạ hông theo đúng cổ chân hiện tại nên không lún; mũi chúc thì gót còn kê cao
      const ankle = ankleHeight(f);
      if (ankle !== null && stance?.ankle != null) drop = ankle - stance.ankle - FOOT_LENGTH * root.scale.y * Math.sin(tip);
      // Vừa đứng dậy thì lắc đầu một cái cho tóc về chỗ
      const shakeHair = clamp((u - 0.45) / 0.55, 0, 1);
      if (fallScreens >= SOFT_DROP_SCREENS) turn(bone(f, 'head'), Y_AXIS, Math.sin(shakeHair * Math.PI * 4) * Math.sin(shakeHair * Math.PI) * 0.22);
      if (u >= 1) {
        phase = dizzy ? 'dizzy' : 'idle';
        phaseS = 0;
        result.dropped = !dizzy && fallScreens >= SOFT_DROP_SCREENS;
      }
    } else if (phase === 'dizzy') {
      const fade = Math.sin(Math.PI * clamp(phaseS / DIZZY_S, 0, 1));
      turn(bone(f, 'head'), Z_AXIS, Math.sin(phaseS * 9) * 0.12 * fade);
      turn(bone(f, 'head'), X_AXIS, Math.cos(phaseS * 9) * 0.07 * fade);
      if (phaseS >= DIZZY_S) {
        phase = 'idle';
        result.dropped = fallScreens >= SOFT_DROP_SCREENS;
      }
    }

    expressions(f, pout);

    sunk = drop;
    root.position.set(f.base.x, f.base.y - drop, 0);
    if (phase === 'held') {
      root.updateWorldMatrix(false, true);
      // Cân như vật treo thật: trọng tâm nằm ngay dưới gáy (chiều trước-sau)
      const centre = massCentre(f, vc);
      if (centre && napePoint(f, nape)) {
        const depth = centre.z - nape.z;
        const fall = nape.y - centre.y;
        tilt += Math.atan2(depth, fall) * smooth(heldS / PICKUP_S);
        tilt = clamp(tilt, -0.6, 0.6);
        root.rotation.x = pendulum.pitch + tilt;
        root.updateWorldMatrix(false, true);
      }
      const point = napePoint(f, nape);
      if (point && pointer) {
        const r = vc.copy(point).sub(root.position);
        f.camera.updateMatrixWorld();
        const ray = vd.set(pointer.x * 2 - 1, 1 - pointer.y * 2, 0.5).unproject(f.camera).sub(f.camera.position);
        const t = (r.z - f.camera.position.z) / ray.z;
        const target = ray.multiplyScalar(t).add(f.camera.position).sub(r);
        const k = smooth(heldS / PICKUP_S);
        offset.set(target.x - f.base.x, target.y - f.base.y, 0).sub(from).multiplyScalar(k).add(from);
      }
      root.position.x += offset.x;
      root.position.y += offset.y;
      fallScreens = Math.max(0, offset.y / f.view.height);
      result.gaze = heldS % GAZE_EVERY_S < LOOK_AT_HAND_S ? { yaw: 14, pitch: -30 } : { yaw: 0, pitch: -22 };
    } else {
      root.position.x += offset.x;
      root.position.y += offset.y;
      // Vừa đáp thì liếc người dùng
      result.gaze = phase === 'land' || phase === 'fall' ? { yaw: 0, pitch: 0 } : null;
    }
    root.updateWorldMatrix(false, true);
    // Rơi nhanh thì tóc và áo chỉ theo một phần, không bị bỏ lại dựng ngược
    const head = bone(f, 'head');
    if (head) {
      head.getWorldPosition(va);
      const joints = f.vrm.springBoneManager?.joints;
      const speed = phase === 'held' ? HELD_SPRING_SPEED : FALL_SPRING_SPEED;
      // Khung đầu chưa có vị trí cũ; lúc còn đang nhấc lên thì để lò xo tự theo
      if (joints && (phase !== 'held' || heldS > PICKUP_S) && phase !== 'idle') {
        followSprings(joints, vb.copy(va).sub(lastHead), speed * root.scale.y * dt);
      }
      lastHead.copy(va);
    }

    if (phase === 'idle') {
      root.rotation.x = root.rotation.y = root.rotation.z = 0;
      euler.order = 'XYZ';
      root.position.set(f.base.x, f.base.y, 0);
      reset();
    }
    return result;
  }

  return {
    set,
    update,
    restore,
    reset,
    napePoint,
    /** Đang bị xách, đang rơi hay đang đáp. */
    busy: () => phase !== 'idle',
    /** Chân đang rời đất: ẩn thảm cỏ và bóng tiếp xúc. */
    airborne: () => phase === 'held' || phase === 'fall',
    phase: () => phase,
    angle: () => pendulum.angle,
  };
}

export type Scruff = ReturnType<typeof createScruff>;

/** Vị trí bàn chân (world) ứng với toạ độ màn hình chuẩn hoá, theo khung nhìn tham chiếu. */
export function footWorld(view: { width: number; height: number }, cameraY: number, sx: number, sy: number) {
  return { x: (sx - 0.5) * view.width, y: cameraY + view.height / 2 - sy * view.height };
}
