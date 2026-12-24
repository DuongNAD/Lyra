import { Object3D, Quaternion, Vector3 } from "three";

export type LocomotionState = "idle" | "walk" | "run" | "jump" | "dangle";

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

export interface FootPlantFrame {
  state: LocomotionState;
  leftFoot: Point3;
  rightFoot: Point3;
  delta: number;
}

type FootSide = "left" | "right";

/** Vận tốc bù dọc cực đại của hông (m/s) — ở 60 Hz tương đương <= 0.00367 m/khung (< 4 mm). */
export const MAX_PELVIS_SPEED = 0.22;

/**
 * D64 (U33e): Giữ nhẹ trục X của bàn chân trụ trong pha chạy chạm đất (`run`).
 * - Chỉ neo `xAnchor` đúng thời điểm bàn chân chạm vùng sát sàn (không neo khi chân còn bay trên không),
 *   và nhả mượt về 0 bằng lò xo giảm chấn khi chân nhấc vào pha bay.
 * - Không đụng trục X của `walk` để bảo toàn tuyệt đối kết quả `pure_walk` (< 1 px).
 */
export const MAX_RUN_CORRECTION_X = 0.05;
export const MAX_PELVIS_SPEED_X = 0.85;
export const RUN_GROUNDED_X_THRESHOLD = 0.042;
const RUN_X_RELEASE_RESPONSE = 18;
const RUN_X_RELEASE_MAX_SPEED = 0.45;
const RUN_X_TELEPORT_RESET_M = 0.25;

const ZERO = (): Point3 => ({ x: 0, y: 0, z: 0 });

/**
 * Đo độ trượt ngang của bàn chân trụ giữa hai khung hình theo pixel màn hình.
 * Trả về 0 nếu đầu vào không hữu hạn.
 */
export function computeFootSlidePx(
  prevFootScreenX: number,
  currFootScreenX: number,
  viewportWidthPx = 1920,
): number {
  if (
    !Number.isFinite(prevFootScreenX) ||
    !Number.isFinite(currFootScreenX) ||
    !Number.isFinite(viewportWidthPx) ||
    viewportWidthPx <= 0
  ) {
    return 0;
  }
  return Math.abs(currFootScreenX - prevFootScreenX) * viewportWidthPx;
}

/**
 * Đo sai lệch giữa dịch chuyển gốc thực tế (`rootDeltaNorm`) và quãng đường
 * mà chu kỳ bước chân đi được (`phaseDeltaCycles * effectiveStrideNorm`), quy ra pixel.
 */
export function computeStrideMismatchPx(
  rootDeltaNorm: number,
  phaseDeltaCycles: number,
  effectiveStrideNorm: number,
  viewportWidthPx = 1920,
): number {
  if (
    !Number.isFinite(rootDeltaNorm) ||
    !Number.isFinite(phaseDeltaCycles) ||
    !Number.isFinite(effectiveStrideNorm) ||
    !Number.isFinite(viewportWidthPx) ||
    viewportWidthPx <= 0
  ) {
    return 0;
  }
  const footTravelNorm = phaseDeltaCycles * effectiveStrideNorm;
  return Math.abs(Math.abs(rootDeltaNorm) - Math.abs(footTravelNorm)) * viewportWidthPx;
}

export class FootPlantIK {
  private lockedSide: FootSide | null = null;
  private anchor: Point3 | null = null;
  private groundY: number | null = null;
  private runAnchorX: number | null = null;
  private lockTime = 0;
  private currentCorrection: Point3 = ZERO();
  private correctionVelocityX = 0;
  private correctionVelocityY = 0;
  private readonly liftThreshold: number;
  private readonly minimumLockSeconds: number;
  private readonly maximumCorrection: number;
  private readonly correctionResponse: number;
  private readonly maxPelvisSpeed: number;
  private readonly maxRunCorrectionX: number;
  private readonly maxPelvisSpeedX: number;
  private readonly runGroundedXThreshold: number;

  constructor(
    liftThreshold = 0.025,
    minimumLockSeconds = 0.12,
    maximumCorrection = 0.14,
    correctionResponse = 18,
    maxPelvisSpeed = MAX_PELVIS_SPEED,
    maxRunCorrectionX = MAX_RUN_CORRECTION_X,
    maxPelvisSpeedX = MAX_PELVIS_SPEED_X,
    runGroundedXThreshold = RUN_GROUNDED_X_THRESHOLD,
  ) {
    this.liftThreshold = liftThreshold;
    this.minimumLockSeconds = minimumLockSeconds;
    this.maximumCorrection = maximumCorrection;
    this.correctionResponse = correctionResponse;
    this.maxPelvisSpeed = maxPelvisSpeed;
    this.maxRunCorrectionX = maxRunCorrectionX;
    this.maxPelvisSpeedX = maxPelvisSpeedX;
    this.runGroundedXThreshold = runGroundedXThreshold;
  }

  reset() {
    this.lockedSide = null;
    this.anchor = null;
    this.groundY = null;
    this.runAnchorX = null;
    this.lockTime = 0;
    this.currentCorrection = ZERO();
    this.correctionVelocityX = 0;
    this.correctionVelocityY = 0;
  }

  private dampAxis(
    current: number,
    velocity: number,
    target: number,
    omega: number,
    maxSpeed: number,
    safeDelta: number,
  ): { value: number; velocity: number } {
    const displacement = current - target;
    const temp = (velocity + omega * displacement) * safeDelta;
    const exp = Math.exp(-omega * safeDelta);
    let nextVelocity = (velocity - omega * temp) * exp;
    let nextValue = target + (displacement + temp) * exp;

    const maxStep = maxSpeed * safeDelta;
    const step = nextValue - current;
    if (Math.abs(step) > maxStep) {
      const sign = Math.sign(step);
      nextValue = current + sign * maxStep;
      nextVelocity = sign * maxSpeed;
    }

    if (Math.abs(nextValue - target) < 1e-6 && Math.abs(nextVelocity) < 1e-5) {
      nextValue = target;
      nextVelocity = 0;
    }

    return { value: nextValue, velocity: nextVelocity };
  }

  /**
   * Giảm chấn bậc 2 (critically damped spring) kết hợp giới hạn vận tốc tối đa
   * `maxPelvisSpeed` (trục Y) và `maxPelvisSpeedX` (trục X chỉ cho pha `run` chạm đất)
   * để tránh giật hông (pelvis pop) khi đổi chân trụ.
   */
  private dampCorrection(target: Point3, delta: number, xHolding = false): Point3 {
    const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
    if (safeDelta <= 0) {
      return { ...this.currentCorrection };
    }

    const nextY = this.dampAxis(
      this.currentCorrection.y,
      this.correctionVelocityY,
      target.y,
      this.correctionResponse,
      this.maxPelvisSpeed,
      safeDelta,
    );
    let nextX: { value: number; velocity: number };
    if (
      this.maxRunCorrectionX > 0 &&
      (target.x !== 0 || this.currentCorrection.x !== 0 || this.correctionVelocityX !== 0)
    ) {
      if (xHolding) {
        // Khi chân trụ đang bám sàn (`runAnchorX` nối liên tục từ `currentCorrection.x` nên không nhảy bậc):
        // bám thẳng `target.x` có giới hạn tốc độ `maxPelvisSpeedX` để triệt độ trễ pha ở cả 60–144 Hz.
        const maxStepX = this.maxPelvisSpeedX * safeDelta;
        const deltaX = target.x - this.currentCorrection.x;
        const clampedStepX = Math.min(Math.max(deltaX, -maxStepX), maxStepX);
        const value = this.currentCorrection.x + clampedStepX;
        const velocity = clampedStepX / safeDelta;
        nextX = { value, velocity };
      } else {
        // Khi chân nhấc vào pha bay hoặc đổi chân trụ: nhả mượt về 0 bằng lò xo giảm chấn.
        nextX = this.dampAxis(
          this.currentCorrection.x,
          this.correctionVelocityX,
          target.x,
          RUN_X_RELEASE_RESPONSE,
          Math.min(this.maxPelvisSpeedX, RUN_X_RELEASE_MAX_SPEED),
          safeDelta,
        );
      }
    } else {
      nextX = { value: 0, velocity: 0 };
    }

    this.correctionVelocityX = nextX.velocity;
    this.correctionVelocityY = nextY.velocity;
    this.currentCorrection = { x: nextX.value, y: nextY.value, z: 0 };
    return { ...this.currentCorrection };
  }

  update(frame: FootPlantFrame): Point3 {
    if (frame.state !== "walk" && frame.state !== "run") {
      this.reset();
      return ZERO();
    }

    const safeDelta = Number.isFinite(frame.delta) && frame.delta > 0 ? frame.delta : 0;
    const candidate: FootSide = frame.leftFoot.y <= frame.rightFoot.y ? "left" : "right";
    const point = (side: FootSide) => (side === "left" ? frame.leftFoot : frame.rightFoot);
    const clamp = (value: number) =>
      Math.min(Math.max(value, -this.maximumCorrection), this.maximumCorrection);

    if (!this.lockedSide || !this.anchor || this.groundY === null) {
      const firstPoint = point(candidate);
      this.lockedSide = candidate;
      this.anchor = { ...firstPoint };
      this.groundY = firstPoint.y;
      this.lockTime = safeDelta;
      return this.dampCorrection(ZERO(), safeDelta);
    }

    this.lockTime += safeDelta;
    const lockedPoint = point(this.lockedSide);
    const candidatePoint = point(candidate);
    const minFootY = Math.min(frame.leftFoot.y, frame.rightFoot.y);
    // D56 (H4): Trong trạng thái `run`, cả hai bàn chân cùng rời sàn ở pha bay (flight phase).
    // Không kéo tụt `hips.y` xuống sàn để ép chân đang vung trên không cọ lê trên mặt sàn,
    // và không nâng `groundY` theo chân đang bay.
    const inRunFlightPhase =
      frame.state === "run" && minFootY > this.groundY + this.liftThreshold;
    const runAwareTargetY = (footY: number): number => {
      if (inRunFlightPhase) return 0;
      const raw = this.groundY! - footY;
      // Ở `run`, chỉ đẩy lên khi chân lún dưới sàn; không kéo tụt xuống khi chân đang nhấc khỏi sàn.
      return frame.state === "run" ? Math.max(0, raw) : raw;
    };

    const clampX = (value: number) =>
      Math.min(Math.max(value, -this.maxRunCorrectionX), this.maxRunCorrectionX);
    const computeRunTargetX = (foot: Point3): { targetX: number; holding: boolean } => {
      if (frame.state !== "run" || this.maxRunCorrectionX <= 0) {
        this.runAnchorX = null;
        return { targetX: 0, holding: false };
      }
      // Chỉ giữ X khi chân trụ thực sự nằm trong vùng chạm sàn (`<= runGroundedXThreshold`);
      // khi chân bay trên không thì xoá neo để nhả mượt về 0 và neo mới đúng lúc tiếp đất.
      const isGroundedForX = foot.y <= this.groundY! + this.runGroundedXThreshold;
      if (!isGroundedForX) {
        this.runAnchorX = null;
        return { targetX: 0, holding: false };
      }
      if (this.runAnchorX === null) {
        // Neo liên tục tại vị trí đang hiển thị của chân lúc chạm vùng sát sàn (không giật bậc).
        this.runAnchorX = foot.x + this.currentCorrection.x;
        return { targetX: clampX(this.currentCorrection.x), holding: true };
      }
      const raw = this.runAnchorX - foot.x;
      if (!Number.isFinite(raw) || Math.abs(raw) > RUN_X_TELEPORT_RESET_M) {
        this.runAnchorX = foot.x;
        return { targetX: 0, holding: false };
      }
      return { targetX: clampX(raw), holding: true };
    };

    if (
      candidate !== this.lockedSide &&
      this.lockTime >= this.minimumLockSeconds &&
      lockedPoint.y - candidatePoint.y > this.liftThreshold
    ) {
      // U33: giữ mặt phẳng tham chiếu `groundY` liên tục thay vì kéo đích đột ngột về ZERO(),
      // chỉ trượt nhẹ mặt phẳng sàn về chân mới khi chân mới thực sự gần sàn (không đang bay).
      this.lockedSide = candidate;
      this.anchor = { ...candidatePoint };
      this.runAnchorX = null;
      this.lockTime = 0;
      if (!inRunFlightPhase) {
        const planeBlend = 1 - Math.exp(-3 * safeDelta);
        this.groundY = this.groundY + (candidatePoint.y - this.groundY) * planeBlend;
      }
      const { targetX, holding } = computeRunTargetX(candidatePoint);
      return this.dampCorrection(
        {
          x: targetX,
          y: clamp(runAwareTargetY(candidatePoint.y)),
          z: 0,
        },
        safeDelta,
        holding,
      );
    }

    const { targetX, holding } = computeRunTargetX(lockedPoint);
    return this.dampCorrection(
      {
        x: targetX,
        y: clamp(runAwareTargetY(lockedPoint.y)),
        z: 0,
      },
      safeDelta,
      holding,
    );
  }
}

// ── Bám sàn khi đứng ─────────────────────────────────────────────────────────
// Trộn góc khớp giữa hai tư thế đứng làm cổ chân trôi ngang. Lớp này neo bàn chân xuống sàn,
// giải IK hai khúc cho chân, và khi tư thế đích đặt chân chỗ khác thì nhấc từng chân bước sang.
// Số đo theo mét của model, co theo chiều dài chân (mốc 0,8 m).

const STEP_TRIGGER_M = 0.018;
const STEP_TRIGGER_YAW = 0.25;
const STEP_SECONDS = 0.42;
const STEP_LIFT_M = 0.04;
/** Clip chủ động nhấc chân cao hơn mức này thì chân theo clip; xuống dưới `LAND_M` thì neo lại. */
const FREE_M = 0.035;
const LAND_M = 0.025;
/** Sàn ước lượng được nhích lên chậm, để một lần lún của clip không làm chân bị coi là nhấc mãi. */
const FLOOR_RISE_M_PER_S = 0.01;
const SETTLED_M_PER_S = 0.05;
const RELEASE_SECONDS = 0.4;
/** Khớp chân sau IK không đổi nhanh hơn mức này: gần thẳng gối, lệch vài mm đã thành cả chục độ. */
const MAX_JOINT_RAD_PER_S = (11 * Math.PI * 60) / 180;

const ease = (t: number): number => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
};

interface Leg {
  upper: Object3D;
  lower: Object3D;
  foot: Object3D;
}

interface FootMemory {
  /** Vị trí (so với gốc `scene`, mét của model) và hướng thế giới của bàn chân đang hiển thị. */
  pos: Vector3;
  quat: Quaternion;
  from: Vector3;
  fromQuat: Quaternion;
  want: Vector3;
  floor: number;
  /** >= 0 là đang bước (giây đã trôi). */
  step: number;
  lift: number;
  duration: number;
  free: boolean;
  waited: number;
}

export interface StandingHumanoid {
  getNormalizedBoneNode(name: string): unknown;
}

export class StandingFootPlant {
  private feet: FootMemory[] | null = null;
  private saved: { node: Object3D; quat: Quaternion }[] = [];
  /** 1 = đang neo đủ; khi nhả giảm dần về 0 cùng độ lệch đã chốt. */
  private weight = 1;
  private offsets: Vector3[] = [];
  private shown = new Map<Object3D, Quaternion>();
  private hips: Object3D | null = null;
  private written = { pos: new Vector3(), rot: new Vector3() };
  /** Phần các lớp chạy sau (đổi tư thế đứng) cộng thêm vào hông ở khung trước. */
  private extra = { pos: new Vector3(), rot: new Vector3() };

  /** Độ cao cổ chân khi đứng (mét của model, so với gốc `scene`); `null` khi chưa đứng lần nào. */
  floorY: number | null = null;

  reset(): void {
    this.feet = null;
    this.weight = 1;
    this.shown.clear();
    this.hips = null;
    this.saved = [];
    this.extra.pos.set(0, 0, 0);
    this.extra.rot.set(0, 0, 0);
  }

  /** Gọi trước khi ghi tư thế mới: trả góc chân trước IK và đọc phần cộng thêm lên hông. */
  restore(): void {
    for (const { node, quat } of this.saved) node.quaternion.copy(quat);
    this.saved = [];
    const hips = this.hips;
    if (!hips) return;
    this.extra.pos.copy(hips.position).sub(this.written.pos);
    const { x, y, z } = hips.rotation;
    this.extra.rot.set(x, y, z).sub(this.written.rot);
    if (this.extra.pos.length() > 0.05) this.extra.pos.set(0, 0, 0);
    if (this.extra.rot.length() > 0.1) this.extra.rot.set(0, 0, 0);
  }

  /** Đi/chạy/nhảy: trả chân về tư thế của clip trong `RELEASE_SECONDS`. */
  release(scene: Object3D, humanoid: StandingHumanoid, delta: number): void {
    if (!this.feet) return;
    if (this.weight >= 1) this.offsets = this.feet.map((f) => f.pos.clone().sub(f.want));
    this.weight -= Number.isFinite(delta) && delta > 0 ? delta / RELEASE_SECONDS : 0;
    if (this.weight <= 0) this.reset();
    else this.apply(scene, humanoid, delta, true);
  }

  apply(scene: Object3D, humanoid: StandingHumanoid, delta: number, releasing = false): void {
    const bone = (name: string) => humanoid.getNormalizedBoneNode(name) as Object3D | null | undefined;
    const hips = bone("hips");
    const legs: Leg[] = [];
    for (const side of ["left", "right"]) {
      const upper = bone(`${side}UpperLeg`);
      const lower = bone(`${side}LowerLeg`);
      const foot = bone(`${side}Foot`);
      if (upper?.quaternion && lower?.quaternion && foot?.quaternion) legs.push({ upper, lower, foot });
    }
    if (!hips?.parent || legs.length !== 2 || typeof scene?.updateWorldMatrix !== "function") return;

    const dt = Number.isFinite(delta) && delta > 0 ? Math.min(delta, 0.1) : 0;
    const rot = hips.rotation;
    const clean = { pos: hips.position.clone(), rot: new Vector3(rot.x, rot.y, rot.z) };
    hips.position.add(this.extra.pos);
    rot.x += this.extra.rot.x;
    rot.y += this.extra.rot.y;
    rot.z += this.extra.rot.z;
    // Chỉ cập nhật chuỗi cha và khung xương dưới hông, không duyệt cả scene.
    hips.updateWorldMatrix(true, true);

    // Neo đi theo gốc nhân vật khi nó dịch chuyển nhưng không xoay theo: xoay người thì chân bước.
    const origin = scene.getWorldPosition(new Vector3());
    const sceneScale = scene.getWorldScale(new Vector3()).y || 1;
    const at = (node: Object3D) =>
      node.getWorldPosition(new Vector3()).sub(origin).divideScalar(sceneScale);

    const chains = legs.map((leg) => {
      const hip = at(leg.upper);
      const knee = at(leg.lower);
      const ankle = at(leg.foot);
      const quat = leg.foot.getWorldQuaternion(new Quaternion());
      return { leg, hip, knee, ankle, quat, a: hip.distanceTo(knee), b: knee.distanceTo(ankle) };
    });
    const size = (chains[0].a + chains[0].b) / 0.8;
    if (!(size > 0)) return;

    // Bắt đầu giữa bước thì một chân đang nhấc: sàn lấy theo chân thấp hơn.
    const floor = Math.min(chains[0].ankle.y, chains[1].ankle.y);
    this.feet ??= chains.map(({ ankle, quat }) => ({
      pos: ankle.clone(),
      quat: quat.clone(),
      from: ankle.clone(),
      fromQuat: quat.clone(),
      want: ankle.clone(),
      floor,
      step: -1,
      lift: 0,
      duration: STEP_SECONDS,
      free: false,
      waited: 0,
    }));

    if (releasing) {
      const keep = ease(this.weight);
      chains.forEach(({ ankle, quat }, i) => {
        const foot = this.feet![i];
        foot.pos.copy(ankle).addScaledVector(this.offsets[i], keep);
        foot.quat.slerpQuaternions(quat, foot.quat.clone(), keep);
      });
    } else {
      this.weight = 1;
      chains.forEach(({ ankle, quat }, i) => this.moveFoot(i, ankle, quat, size, dt));
      this.floorY = Math.min(this.feet[0].floor, this.feet[1].floor);
    }

    // Chân neo nằm ngoài tầm với thì hạ hông vừa đủ, không kéo chân lê theo.
    let drop = 0;
    chains.forEach(({ hip, ankle, a, b }, i) => {
      const target = this.feet![i].pos;
      const reach = Math.max(hip.distanceTo(ankle), 0.998 * (a + b));
      const flat = Math.hypot(hip.x - target.x, hip.z - target.z);
      if (hip.distanceTo(target) > reach) {
        // Kẹp `flat` để độ hạ liên tục cả khi chân neo ra ngoài tầm ngang.
        const near = Math.min(flat, 0.9 * reach);
        drop = Math.max(drop, hip.y - target.y - Math.sqrt(reach * reach - near * near));
      }
    });
    // Hạ quá sâu trông như khuỵu gối; phần thiếu để bước sau lo.
    drop = Math.min(drop, 0.05 * size);
    if (drop > 0) {
      const from = hips.getWorldPosition(new Vector3());
      const before = hips.parent.worldToLocal(from.clone());
      from.y -= drop * sceneScale;
      const shift = hips.parent.worldToLocal(from).sub(before);
      hips.position.add(shift);
      clean.pos.add(shift);
      hips.updateWorldMatrix(true, true);
    }

    const lateral = chains[0].hip.clone().sub(chains[1].hip).setY(0).normalize();
    chains.forEach(({ leg, a, b }, i) => {
      const memory = this.feet![i];
      for (const node of [leg.upper, leg.lower, leg.foot]) {
        this.saved.push({ node, quat: node.quaternion.clone() });
      }
      solveLeg(
        leg,
        memory.pos.clone().multiplyScalar(sceneScale).add(origin),
        lateral,
        a * sceneScale,
        b * sceneScale,
      );
      setWorldQuaternion(leg.foot, memory.quat.clone());
      for (const node of [leg.upper, leg.lower, leg.foot]) {
        const last = this.shown.get(node);
        const turned = last ? last.angleTo(node.quaternion) : 0;
        const max = MAX_JOINT_RAD_PER_S * dt;
        if (last && dt > 0 && turned > max) node.quaternion.slerpQuaternions(last, node.quaternion.clone(), max / turned);
        this.shown.set(node, node.quaternion.clone());
      }
    });

    this.hips = hips;
    this.written.pos.copy(clean.pos);
    this.written.rot.copy(clean.rot);
    hips.position.copy(clean.pos);
    rot.x = clean.rot.x;
    rot.y = clean.rot.y;
    rot.z = clean.rot.z;
  }

  private moveFoot(index: number, ankle: Vector3, quat: Quaternion, size: number, dt: number): void {
    const feet = this.feet!;
    const foot = feet[index];
    const speed = dt > 0 ? Math.hypot(ankle.x - foot.want.x, ankle.z - foot.want.z) / dt : 0;
    const offset = foot.pos.clone().sub(foot.want);
    foot.want.copy(ankle);
    const other = feet[1 - index];
    // Chân kia đứng vững và thấp hơn hẳn thì chân này nhấc thật: sàn không nhích theo, không thì nhấc
    // vài giây là bị neo lại giữa động tác.
    const raised = foot.free && !other.free && ankle.y - other.floor > LAND_M * size;
    foot.floor = Math.min(ankle.y, foot.floor + (raised ? 0 : FLOOR_RISE_M_PER_S * size * dt));
    const height = ankle.y - foot.floor;
    const gap = Math.hypot(ankle.x - foot.pos.x, ankle.z - foot.pos.z);
    if (gap > 0.8 * size) {
      foot.pos.copy(ankle);
      foot.quat.copy(quat);
      foot.step = -1;
      return;
    }

    if (foot.step >= 0) {
      foot.step += dt;
      const p = Math.min(1, foot.step / foot.duration);
      // Đi ngang chỉ khi chân đã rời sàn: đầu và cuối bước nhấc/đặt thẳng đứng.
      const across = ease((p - 0.2) / 0.6);
      // Sắp chạm sàn thì chốt chỗ đặt; đích còn trôi để bước sau lo.
      if (p < 0.8) foot.pos.lerpVectors(foot.from, ankle, across);
      // sin² để lúc rời và chạm sàn không giật: gối đang thẳng rất nhạy với độ cao cổ chân.
      foot.pos.y = ankle.y + foot.lift * Math.sin(Math.PI * p) ** 2;
      if (p < 0.8) foot.quat.slerpQuaternions(foot.fromQuat, quat, across);
      if (p >= 1) {
        foot.step = -1;
        foot.waited = 0;
      }
      return;
    }

    if (height > FREE_M * size) foot.free = true;
    else if (height < LAND_M * size) foot.free = false;
    if (foot.free) {
      // Bám theo clip, chỉ phần lệch so với chỗ đã neo tắt dần (không trễ pha với cú đá nhanh).
      // Lệch xa thì thu về với tốc độ có trần, không quật chân trong một khung.
      const length = offset.length();
      const keep = Math.max(Math.exp(-14 * dt), length > 0 ? 1 - (size * dt) / length : 0);
      foot.pos.copy(ankle).addScaledVector(offset, keep);
      foot.pos.y = ankle.y;
      foot.quat.slerp(quat, 1 - keep);
      return;
    }

    foot.pos.y = ankle.y;
    const off = gap > STEP_TRIGGER_M * size || foot.quat.angleTo(quat) > STEP_TRIGGER_YAW;
    foot.waited = off ? foot.waited + dt : 0;
    if (!off || other.step >= 0 || other.free) return;
    // Cả hai cùng lệch thì chân lệch nhiều hơn bước trước.
    const otherGap = Math.hypot(other.want.x - other.pos.x, other.want.z - other.pos.z);
    if (otherGap > gap && otherGap > STEP_TRIGGER_M * size) return;
    // Đợi tư thế đích gần đứng lại rồi mới bước, tránh bước đuổi theo đích đang trôi.
    if (speed > SETTLED_M_PER_S * size && foot.waited < 0.5 && gap < 0.1 * size) return;
    foot.step = 0;
    // Bước ngắn thì nhấc thấp.
    foot.lift = Math.min(STEP_LIFT_M * size, 0.015 * size + 0.6 * gap);
    // Bước dài hoặc xoay nhiều thì lâu hơn, để chân không quật qua.
    foot.duration = STEP_SECONDS + 0.8 * (gap / size) + 0.3 * foot.quat.angleTo(quat);
    foot.from.copy(foot.pos);
    foot.fromQuat.copy(foot.quat);
  }
}

function setWorldQuaternion(node: Object3D, world: Quaternion): void {
  const parent = node.parent!.getWorldQuaternion(new Quaternion());
  node.quaternion.copy(parent.invert().multiply(world));
  node.updateWorldMatrix(false, true);
}

/**
 * IK hai khúc cho chân: chỉ gập/duỗi gối quanh trục ngang của nhân vật (khớp bản lề, không vặn),
 * rồi xoay cả chân từ hông cho cổ chân tới `target`.
 */
function solveLeg(leg: Leg, target: Vector3, lateral: Vector3, a: number, b: number): void {
  const hip = leg.upper.getWorldPosition(new Vector3());
  const thigh = leg.lower.getWorldPosition(new Vector3()).sub(hip);
  const shin = leg.foot.getWorldPosition(new Vector3()).sub(hip).sub(thigh);
  const distance = Math.min(hip.distanceTo(target), (a + b) * 0.9999);
  const cos = (distance * distance - a * a - b * b) / (2 * a * b);
  const flex = Math.acos(Math.min(1, Math.max(-1, cos))) - thigh.angleTo(shin);
  const turn = (node: Object3D, delta: Quaternion) =>
    setWorldQuaternion(node, delta.multiply(node.getWorldQuaternion(new Quaternion())));
  turn(leg.lower, new Quaternion().setFromAxisAngle(lateral, flex));
  const ankle = leg.foot.getWorldPosition(new Vector3()).sub(hip).normalize();
  turn(leg.upper, new Quaternion().setFromUnitVectors(ankle, target.clone().sub(hip).normalize()));
}

// ── Bám sàn khi đi ───────────────────────────────────────────────────────────
// Clip đi không biết model cao bao nhiêu và màn hình rộng bao nhiêu: cổ chân trụ lún vài cm và trượt cả
// chục cm. Lớp này ghim cổ chân thấp nhất vào sàn, neo bàn chân trụ theo phương ngang màn hình bằng IK,
// và đo nhịp bước thật của clip (`gain`) để gốc nhân vật không chạy nhanh hơn chân.

/** Chân kia phải thấp hơn chừng này mới đổi chân trụ. */
const SWAP_M = 0.004;
/** Chân nhấc thì phần lệch đã neo tắt theo nhịp này (1/s). */
const SWING_DECAY = 14;
const MAX_OFFSET_M = 0.18;
/** Vừa dừng, clip còn trộn về dáng đứng và hai chân còn bước thu lại: vẫn ghim sàn chừng này giây. */
const SETTLE_SECONDS = 0.6;

export class WalkFootLock {
  /** Quãng chân clip đi được so với quãng gốc nhân vật đi; nhân vào độ dài bước. */
  gain = 1;
  private offsets = [0, 0];
  private lift = 0;
  private settle = 0;
  private stance: { side: number; anchorX: number; footX: number; originX: number } | null = null;

  reset(): void {
    this.offsets = [0, 0];
    this.lift = 0;
    this.settle = 0;
    this.stance = null;
  }

  /** Chuyển sang chạy: thôi ghim sàn, phần đang ghim nhả dần. */
  unpin(): void {
    this.settle = 0;
  }

  apply(scene: Object3D, humanoid: StandingHumanoid, delta: number, walking: boolean, floorY: number | null): void {
    if (!walking && this.lift === 0 && this.offsets[0] === 0 && this.offsets[1] === 0) return;
    const bone = (name: string) => humanoid.getNormalizedBoneNode(name) as Object3D | null | undefined;
    const hips = bone("hips");
    const legs: Leg[] = [];
    for (const side of ["left", "right"]) {
      const upper = bone(`${side}UpperLeg`);
      const lower = bone(`${side}LowerLeg`);
      const foot = bone(`${side}Foot`);
      if (upper?.quaternion && lower?.quaternion && foot?.quaternion) legs.push({ upper, lower, foot });
    }
    if (!hips?.parent || legs.length !== 2 || typeof scene?.updateWorldMatrix !== "function") return;
    // Chỉ cần chuỗi cha của hông và hai chân, không duyệt tóc áo.
    const refresh = () => {
      hips.updateWorldMatrix(true, false);
      for (const leg of legs) leg.upper.updateWorldMatrix(false, true);
    };
    refresh();
    const dt = Number.isFinite(delta) && delta > 0 ? Math.min(delta, 0.1) : 0;
    const origin = scene.getWorldPosition(new Vector3());
    const scale = scene.getWorldScale(new Vector3()).y || 1;
    const ankles = legs.map((leg) => leg.foot.getWorldPosition(new Vector3()));
    const quats = legs.map((leg) => leg.foot.getWorldQuaternion(new Quaternion()));
    const keep = Math.exp(-SWING_DECAY * dt);
    const low = ankles[0].y <= ankles[1].y ? 0 : 1;

    if (walking) {
      let side = this.stance?.side ?? low;
      if (ankles[side].y - ankles[low].y > SWAP_M * scale) side = low;
      if (this.stance?.side !== side) {
        this.measureStride(origin.x, ankles, scale);
        const anchorX = ankles[side].x + this.offsets[side] * scale;
        this.stance = { side, anchorX, footX: ankles[side].x - origin.x, originX: origin.x };
      }
      this.offsets[side] = Math.max(-MAX_OFFSET_M, Math.min(MAX_OFFSET_M, (this.stance.anchorX - ankles[side].x) / scale));
      this.offsets[1 - side] *= keep;
      this.settle = SETTLE_SECONDS;
    } else {
      this.stance = null;
      this.settle = Math.max(0, this.settle - dt);
      if (this.settle === 0) this.lift *= keep;
      this.offsets = this.offsets.map((o) => (Math.abs(o * keep) < 1e-4 ? 0 : o * keep));
      if (this.settle === 0 && Math.abs(this.lift) < 1e-4) this.lift = 0;
    }
    if (this.settle > 0 && floorY !== null) this.lift = (origin.y + floorY * scale - ankles[low].y) / scale;

    const targets = ankles.map((ankle, i) => ankle.clone().add(new Vector3(this.offsets[i], this.lift, 0).multiplyScalar(scale)));
    const hipY = hips.getWorldPosition(new Vector3()).y;
    // Hông theo độ ghim; chân trụ với không tới thì hạ thêm cho đủ.
    let drop = -this.lift * scale;
    legs.forEach((leg, i) => {
      const hip = leg.upper.getWorldPosition(new Vector3());
      const knee = leg.lower.getWorldPosition(new Vector3());
      const reach = 0.999 * (hip.distanceTo(knee) + knee.distanceTo(ankles[i]));
      const flat = Math.min(Math.hypot(hip.x - targets[i].x, hip.z - targets[i].z), 0.9 * reach);
      drop = Math.max(drop, hip.y - targets[i].y - Math.sqrt(reach * reach - flat * flat));
    });
    const from = hips.getWorldPosition(new Vector3());
    from.y = hipY - Math.min(drop, 0.12 * scale);
    hips.position.copy(hips.parent.worldToLocal(from));
    refresh();

    const lateral = legs[0].upper.getWorldPosition(new Vector3())
      .sub(legs[1].upper.getWorldPosition(new Vector3())).setY(0).normalize();
    legs.forEach((leg, i) => {
      const hip = leg.upper.getWorldPosition(new Vector3());
      const knee = leg.lower.getWorldPosition(new Vector3());
      const a = hip.distanceTo(knee);
      const b = knee.distanceTo(leg.foot.getWorldPosition(new Vector3()));
      solveLeg(leg, targets[i], lateral, a, b);
      setWorldQuaternion(leg.foot, quats[i]);
    });
  }

  /** Hết một lượt trụ: chân clip lùi được bao nhiêu so với gốc tiến bao nhiêu. */
  private measureStride(originX: number, ankles: Vector3[], scale: number): void {
    const s = this.stance;
    if (!s) return;
    const root = originX - s.originX;
    if (Math.abs(root) < 0.1 * scale) return;
    const foot = ankles[s.side].x - originX - s.footX;
    const ratio = -foot / root;
    if (ratio > 0) this.gain = Math.min(1.2, Math.max(0.35, this.gain * (0.5 + 0.5 * ratio)));
  }
}
