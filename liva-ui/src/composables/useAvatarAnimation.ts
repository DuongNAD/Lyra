/**
 * useAvatarAnimation.ts — Tư thế thân thể của avatar (U33: Blendspace 1D + pha theo quãng đường)
 * ==============================================================================================
 * Sinh tư thế đi/chạy/nhảy/vẫy bằng công thức (procedural) hoặc clip ngoài (Mixamo/VRMA)
 * và áp thẳng lên xương humanoid đã chuẩn hoá của VRM.
 *
 * U33:
 * - Một biến pha chuẩn hoá dùng chung `gaitPhase ∈ [0, 1)` tiến theo quãng đường dịch chuyển
 *   thực tế (`stepDist / effectiveStride`), dùng chung cho cả tư thế công thức lẫn clip
 *   `walk`/`run` đã đo độ lệch pha lúc `registerClip()` — không bao giờ reset pha khi chuyển
 *   `walk ↔ run`.
 * - Blendspace 1D theo vận tốc thực `v`:
 *   `[0, WALK_SPEED]` trộn `idle ↔ walk`, `[WALK_SPEED, RUN_SPEED]` trộn `walk ↔ run`.
 * - Giữ tương thích ngược 100% cho lời gọi `setState`/`setMotionWeight` (CupApp.vue & test cũ).
 */
import type { VRM } from "@pixiv/three-vrm";
import { Euler, Quaternion, Vector3 } from "three";
import {
  sampleVrmaChannels,
  type SampledVrmaChannels,
} from "../utils/avatarVrmaChannels";
import {
  sampleHipsPosition,
  sampleRetargetedClip,
  type RetargetedClip,
  CONTROLLED_BONES,
  FINGER_BONES,
  HEAD_CLIP_BONES,
  UPPER_BODY_CLIP_BONES,
  type ControlledBone,
  type Euler3,
  type Pose,
  type Vector3Tuple,
} from "./mixamoRetarget";
import { FootPlantIK, StandingFootPlant, WalkFootLock, type LocomotionState } from "./footPlantIK";
import {
  LYRA_CLIP_KEYS,
  resolveClipCrossfadeSeconds,
  type LyraClipKey,
} from "../utils/avatarAnimationRegistry";
import {
  buildIdleArmRestOverlay,
  createDefaultAvatarArmRestPose,
  DEFAULT_ARM_REST_ANGLE,
  relativeArmDownZ,
  type AvatarArmRestPose,
} from "../utils/avatarArmRest";
import {
  CROSSFADE_DURATION_S,
  evaluateGestureEnvelope,
  smootherstep,
} from "../utils/avatarMotionSoftener";
import { gestureStateArms, armsFromHanging, isArmHanging, type ArmPathMemory, stateArms, lineArms, easeOffHips } from "../utils/avatarStatePath";
import { ARM_BONE_PATTERN, ARM_CHAIN_MIN_S, ARM_FADE_MAX_S, ARM_FADE_MAX_SHARE, armFadeS, armShare, armStepM, armTravelM, gestureClipTime, isHeadGesture } from "../utils/avatarArmFade";

export type { LocomotionState, LyraClipKey };

export type GestureName = "wave" | "nod" | "shake" | LyraClipKey;

export type AvatarClipState =
  | LocomotionState
  | "wave"
  | "thinking"
  | "nod"
  | "head_shake"
  | "listen"
  | LyraClipKey;

/** Các trạng thái clip đầu/cổ ưu tiên clip thắng hơn look-at của người dùng (K190, K217, K219). */
export const HEAD_PRIORITY_CLIP_STATES: ReadonlySet<AvatarClipState> = new Set([
  "nod",
  "head_shake",
  "listen",
  ...LYRA_CLIP_KEYS.filter((key) => !key.startsWith("idle_")),
]);

const TRANSIENT_CLIP_BONES: ReadonlySet<ControlledBone> = new Set<ControlledBone>([
  ...HEAD_CLIP_BONES,
  ...FINGER_BONES,
]);

const LOWER_BODY_LOCOMOTION_BONES: ReadonlySet<ControlledBone> = new Set<ControlledBone>([
  "hips",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
]);

/** Các xương mà lớp này điều khiển (K190: 50 xương gồm thân/chi + cổ/đầu + 30 xương ngón tay). */
export {
  CONTROLLED_BONES,
  FINGER_BONES,
  HEAD_CLIP_BONES,
  UPPER_BODY_CLIP_BONES,
  type ControlledBone,
  type Euler3,
  type Pose,
};

/** Tần số bước mỗi giây cho từng trạng thái */
export const STRIDE_HZ: Record<LocomotionState, number> = {
  idle: 0,
  walk: 1.05,
  run: 1.8,
  jump: 0,
  dangle: 0,
};

/** Tốc độ tịnh tiến tiêu chuẩn (phần chiều rộng màn hình / giây) */
export const WALK_SPEED = 0.085;
export const RUN_SPEED = 0.24;

export const LOCOMOTION_SPEED: Record<LocomotionState, number> = {
  idle: 0,
  walk: WALK_SPEED,
  run: RUN_SPEED,
  jump: 0,
  dangle: 0,
};

/** Độ dài bước chuẩn hoá cho từng trạng thái (quãng đường di chuyển / chu kỳ bước) */
export const STRIDE_LENGTH: Record<LocomotionState, number> = {
  idle: 0,
  walk: WALK_SPEED / 1.05,
  run: RUN_SPEED / 1.8,
  jump: 0,
  dangle: 0,
};

/** H1 (D56): Tỉ lệ avatar & bề rộng khung nhìn tham chiếu (16:9, fov=30°, z=5.8) nơi STRIDE_LENGTH được hiệu chỉnh. */
export const REFERENCE_AVATAR_SCALE = 0.45;
export const REFERENCE_VIEW_WIDTH = 2 * 5.8 * Math.tan((30 * Math.PI) / 360) * (16 / 9);

/**
 * H1 (D56): Quy đổi hệ số độ dài bước theo `avatarScale` và bề rộng khung nhìn world `viewWidthWorld`
 * để tốc độ phát clip luôn khớp vận tốc gốc ở mọi tỉ lệ hiển thị.
 */
export function computeStrideScale(
  avatarScale: number,
  viewWidthWorld = REFERENCE_VIEW_WIDTH,
): number {
  if (
    !Number.isFinite(avatarScale) ||
    avatarScale <= 0 ||
    !Number.isFinite(viewWidthWorld) ||
    viewWidthWorld <= 0
  ) {
    return 1;
  }
  const raw = (avatarScale / REFERENCE_AVATAR_SCALE) * (REFERENCE_VIEW_WIDTH / viewWidthWorld);
  return Math.min(Math.max(raw, 0.1), 10);
}

/** Thời gian chuyển mượt giữa hai trạng thái (giây, K210 smootherstep C²). */
const CROSSFADE_SECONDS = CROSSFADE_DURATION_S.stateChange;
/** Vào cú nhảy phải nhanh hơn nhịp nhún lấy đà (0,25 s) thì mới thấy được cái nhún. */
const JUMP_FADE_IN_S = 0.14;

/** Dáng đứng chờ theo tâm trạng; cảm xúc không có trong bảng thì đứng bình thường. */
const MOOD_IDLE_CLIPS = {
  happy: "idle_happy",
  sad: "idle_sad",
  angry: "idle_annoyed",
} as const satisfies Record<string, AvatarClipState>;
/** Tay đi đường dài (buông → khoanh, chắp sau lưng) nên chuyển chậm. */
const MOOD_IDLE_FADE_S = 1.3;
/** Phần cúi/nghiêng đầu của clip còn giữ lại; phần còn lại để dành cho ánh nhìn. */
const MOOD_IDLE_HEAD_SHARE = 0.6;

export interface AvatarAnimationOptions {
  /**
   * Bật mặc định trong build sản phẩm (U33).
   * Tham số này chỉ để test đối chứng âm tái hiện hành vi reset `stateTime` cũ.
   */
  blendspace?: boolean;
}

export interface BlendspaceWeights {
  walkWeight: number;
  runWeight: number;
  effectiveStride: number;
}

/**
 * Foot-plant có đang bật không — công tắc A/B của mục U30.
 */
export function footPlantEnabled(): boolean {
  return (globalThis as unknown as Record<string, unknown>).LIVA_FOOT_PLANT !== false;
}

function smoothstep01(value: number): number {
  const clamped = Math.min(1, Math.max(0, value));
  return clamped * clamped * (3 - 2 * clamped);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * U33d: Nội suy pha bước chân chuẩn hoá trong `[0, 1)` theo `alpha ∈ [0, 1]`,
 * có xử lý quay vòng (pha đi từ `0.98 → 0.02` tiến qua `1.0 → 0.0`, không đi lùi).
 */
export function interpolateGaitPhase(
  prevPhase: number,
  currPhase: number,
  alpha: number,
): number {
  const safePrev = Number.isFinite(prevPhase) ? ((prevPhase % 1) + 1) % 1 : 0;
  const safeCurr = Number.isFinite(currPhase) ? ((currPhase % 1) + 1) % 1 : 0;
  const safeAlpha = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
  let delta = safeCurr - safePrev;
  if (delta < -0.5) delta += 1;
  else if (delta > 0.5) delta -= 1;
  return (((safePrev + delta * safeAlpha) % 1) + 1) % 1;
}

/**
 * Tính trọng số blendspace 1D và độ dài bước hiệu dụng theo vận tốc thực `speed`.
 */
export function computeBlendspaceWeights(speed: number, strideScale = 1): BlendspaceWeights {
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 0;
  const safeStrideScale =
    Number.isFinite(strideScale) && strideScale > 0
      ? Math.min(Math.max(strideScale, 0.1), 10)
      : 1;
  const walkWeight = safeSpeed <= WALK_SPEED ? smoothstep01(safeSpeed / WALK_SPEED) : 1;
  const runWeight = safeSpeed <= WALK_SPEED
    ? 0
    : smoothstep01((safeSpeed - WALK_SPEED) / (RUN_SPEED - WALK_SPEED));

  const effectiveStride = lerp(STRIDE_LENGTH.walk, STRIDE_LENGTH.run, runWeight) * safeStrideScale;
  return { walkWeight, runWeight, effectiveStride };
}

/**
 * Đo độ lệch pha chuẩn hoá `[0, 1)` của một clip `walk`/`run` để đồng bộ với quy ước
 * `gaitPhase = 0.25` tương ứng cực đại vung đùi trái ra trước (`leftUpperLeg.x` nhỏ nhất).
 * Clip hằng hoặc thiếu track `leftUpperLeg` trả về `0`.
 */
export function measureClipPhaseOffset(clip: RetargetedClip): number {
  if (!Number.isFinite(clip.duration) || clip.duration <= 0) return 0;
  const legTrack = clip.tracks.leftUpperLeg;
  if (!legTrack || legTrack.times.length < 2) return 0;

  const SAMPLES = 32;
  let minVal = Infinity;
  let maxVal = -Infinity;
  let minIdx = 0;

  for (let i = 0; i < SAMPLES; i++) {
    const t = (i / SAMPLES) * clip.duration;
    const pose = sampleRetargetedClip(clip, t, true);
    const x = pose.leftUpperLeg?.[0];
    if (x === undefined || !Number.isFinite(x)) continue;
    if (x < minVal) {
      minVal = x;
      minIdx = i;
    }
    if (x > maxVal) {
      maxVal = x;
    }
  }

  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || maxVal - minVal < 1e-4) {
    return 0;
  }

  const uPeak = minIdx / SAMPLES;
  return ((uPeak - 0.25) % 1 + 1) % 1;
}

export interface AvatarAnimationApi {
  setState: (state: LocomotionState) => void;
  /** Tốc độ hiện tại / tốc độ cực đại, dùng để đồng bộ nhịp và độ rộng bước. */
  setMotionWeight: (weight: number) => void;
  /**
   * U33: đồng bộ 1:1 bước cố định locomotion vào pha bước & blendspace 1D.
   * `stepDistance` là quãng đường mặt phẳng thực sự đi được trong bước cố định `fixedDelta`.
   */
  updateLocomotionStep?: (
    stepDistance: number,
    speed: number,
    airborne: boolean,
    fixedDelta: number,
  ) => void;
  /** U33d: Truyền phần dư nội suy `alpha ∈ [0, 1]` từ bộ bước cố định 120 Hz để đồng bộ pha vẽ. */
  setLocomotionAlpha?: (alpha: number) => void;
  /** H1 (D56): Cập nhật hệ số độ dài bước theo `avatarScale` và bề rộng khung nhìn world. */
  setStrideScale?: (avatarScale: number, viewWidthWorld?: number) => void;
  getStrideScale?: () => number;
  getMotionWeight: () => number;
  getStridePhase: () => number;
  getGaitPhase?: () => number;
  /** U33d: Pha bước chân đã nội suy theo `alpha` đang dùng khi lấy mẫu clip/tư thế vẽ. */
  getRenderGaitPhase?: () => number;
  getBlendspaceWeights?: () => BlendspaceWeights;
  getClipPhaseOffset?: (state: "walk" | "run") => number;
  getThinkingWeight?: () => number;
  getListeningWeight?: () => number;
  getSpeakingWeight?: () => number;
  motionWeight?: number;
  stridePhase?: number;
  thinkingWeight?: number;
  listeningWeight?: number;
  speakingWeight?: number;
  getState: () => LocomotionState;
  playGesture: (name: GestureName) => void;
  /** Nhả êm cử chỉ đang phát (cảm xúc mới đến mà cử chỉ không còn hợp). */
  releaseGesture?: (armHoldS?: number) => void;
  setGestureStyle?: (amplitude: number, speed: number) => void;
  /** `true` khi đang phát một cử chỉ/clip tạm thời (K217 / KA6). */
  isGestureActive?: () => boolean;
  /** Khoá cử chỉ/clip đang phát hiện tại, hoặc `null` khi rảnh. */
  getActiveGesture?: () => GestureName | null;
  setInspecting: (active: boolean) => void;
  setThinking: (active: boolean) => void;
  setListening?: (active: boolean) => void;
  /** Dáng đứng chờ theo cảm xúc đang hoặc vừa có; `null` = đứng bình thường. */
  setIdleMood?: (emotion: string | null) => void;
  setSpeaking?: (active: boolean) => void;
  /** Áp tư thế cho khung hình hiện tại. Gọi từ vòng lặp render. */
  update: (vrm: VRM | null, delta: number) => void;
  /** K203: Đặt tư thế buông tay tự nhiên riêng cho model VRM hiện tại (đo 1 lần lúc nạp model). */
  setArmRestPose?: (pose: AvatarArmRestPose | null | undefined) => void;
  getArmRestPose?: () => AvatarArmRestPose;
  /** Đăng ký clip ngoài (Mixamo/VRMA) cho một trạng thái; ghi đè tư thế công thức. */
  registerClip: (state: AvatarClipState, clip: RetargetedClip) => void;
  hasClip: (state: AvatarClipState) => boolean;
  /** `true` khi tư thế đang áp có xương thân giữa (`spine`/`chest`/`upperChest`) đến từ clip. */
  isUpperBodyDrivenByClip: () => boolean;
  /** `true` khi tư thế đang áp có xương cổ/đầu (`neck`/`head`) đến từ clip (vd. nod/head_shake/listen). */
  isHeadDrivenByClip?: () => boolean;
  /** K212: Mẫu kênh biểu cảm & hướng nhìn (lookAt) của clip VRMA đang phát (theo trọng số hiện tại). */
  getActiveAuxChannelsSample?: () => SampledVrmaChannels | null;
  /** K212: Bộ đếm tăng mỗi khi clip đang phát thay đổi (để nuôi lò xo liên tục, không reset). */
  getClipChangeVersion?: () => number;
  /** Ảnh chụp tư thế đang áp — dùng để kiểm thử, không dùng khi chạy thật. */
  debugPose: () => Pose;
  reset: () => void;
}

// ═══════════════════════════════════════════
//  Các tư thế công thức
// ═══════════════════════════════════════════

/** Hằng số buông tay dự phòng (1.22 rad) trước khi có kết quả đo riêng từng VRM qua `setArmRestPose` (K203). */
export const ARM_DOWN_LEFT = -DEFAULT_ARM_REST_ANGLE;
export const ARM_DOWN_RIGHT = DEFAULT_ARM_REST_ANGLE;

function poseIdle(t: number, armRest: AvatarArmRestPose): Pose {
  const sway = Math.sin(t * 0.55) * 0.012;
  const armIdle = Math.sin(t * 0.42) * 0.02;
  const armOverlay = buildIdleArmRestOverlay(armRest, armIdle);
  if (armRest.handInwardZ === 0) {
    delete armOverlay.leftHand;
    delete armOverlay.rightHand;
  }
  return {
    ...armOverlay,
    hips: [0, 0, sway],
    leftUpperLeg: [0, 0, 0.02],
    rightUpperLeg: [0, 0, -0.02],
    leftLowerLeg: [0.02, 0, 0],
    rightLowerLeg: [0.02, 0, 0],
    leftFoot: [0, 0, 0],
    rightFoot: [0, 0, 0],
  };
}

function poseStride(phase: number, intensity: number, armRest: AvatarArmRestPose): Pose {
  const s = Math.sin(phase);
  const sOpposite = Math.sin(phase + Math.PI);

  const kneeLeft = (Math.max(0, -s) * 1.15 + 0.05) * intensity;
  const kneeRight = (Math.max(0, -sOpposite) * 1.15 + 0.05) * intensity;

  const footLeft = (s > 0 ? s * 0.22 : s * 0.28) * intensity;
  const footRight = (sOpposite > 0 ? sOpposite * 0.22 : sOpposite * 0.28) * intensity;

  const elbowLeft = -Math.max(0, -sOpposite) * 0.45 * intensity;
  const elbowRight = -Math.max(0, -s) * 0.45 * intensity;

  const lean = 0.22 * intensity;

  return {
    hips: [-lean, -s * 0.06 * intensity, s * 0.045 * intensity],
    leftUpperLeg: [-s * 0.72 * intensity, 0, 0.02],
    rightUpperLeg: [-sOpposite * 0.72 * intensity, 0, -0.02],
    leftLowerLeg: [kneeLeft, 0, 0],
    rightLowerLeg: [kneeRight, 0, 0],
    leftFoot: [footLeft, 0, 0],
    rightFoot: [footRight, 0, 0],
    leftUpperArm: [-sOpposite * 0.55 * intensity, 0, relativeArmDownZ(armRest, "left", 0.22 * intensity)],
    rightUpperArm: [-s * 0.55 * intensity, 0, relativeArmDownZ(armRest, "right", 0.22 * intensity)],
    leftLowerArm: [elbowLeft, 0, -0.22 - 0.4 * intensity],
    rightLowerArm: [elbowRight, 0, 0.22 + 0.4 * intensity],
  };
}

function poseJump(): Pose {
  return {
    hips: [-0.12, 0, 0],
    leftUpperLeg: [-0.62, 0, 0.12],
    rightUpperLeg: [-0.62, 0, -0.12],
    leftLowerLeg: [0.95, 0, 0],
    rightLowerLeg: [0.95, 0, 0],
    leftFoot: [-0.25, 0, 0],
    rightFoot: [-0.25, 0, 0],
    leftUpperArm: [-0.5, 0, -0.75],
    rightUpperArm: [-0.5, 0, 0.75],
    leftLowerArm: [0, 0, -0.35],
    rightLowerArm: [0, 0, 0.35],
  };
}

/**
 * Dáng bị nhấc gáy lên (kéo avatar bằng chuột hoặc chạm).
 *
 * Avatar thường được nhìn từ chính diện, nên dáng này phải đọc được từ phía trước:
 * - hai gối khép, cẳng chân đung đưa so le;
 * - tay buông gần sát người (z ±1,12, so với ±1,22 lúc đứng yên), hơi đưa ra trước.
 *
 * Bản cũ co gối ra trước (nhìn chính diện không thấy) và dang tay khoảng 37° dưới phương
 * ngang, nên trông như một ngôi sao cứng đơ. Chủ dự án xem trên Pi 5 ngày 09/12/2026 và
 * yêu cầu làm lại (`test_runs/lead_PI_K74_0912.md` trên hub, mục 8).
 */
function poseDangle(t: number): Pose {
  const legFlutter = Math.sin(t * 3.2) * 0.1;
  const legFlutterAlt = Math.sin(t * 3.2 + Math.PI) * 0.1;
  const armSwing = Math.sin(t * 2.4) * 0.05;
  const bodySway = Math.sin(t * 1.8) * 0.025;

  return {
    hips: [-0.06, 0, bodySway],
    leftUpperLeg: [-0.16 + legFlutter * 0.4, 0, -0.05],
    rightUpperLeg: [-0.16 + legFlutterAlt * 0.4, 0, 0.05],
    leftLowerLeg: [0.32 + legFlutter, 0, 0],
    rightLowerLeg: [0.32 + legFlutterAlt, 0, 0],
    leftFoot: [-0.35, 0, 0],
    rightFoot: [-0.35, 0, 0],
    leftUpperArm: [-0.22 + armSwing, 0, -1.12],
    rightUpperArm: [-0.22 - armSwing, 0, 1.12],
    leftLowerArm: [-0.45, 0, -0.12],
    rightLowerArm: [-0.45, 0, 0.12],
  };
}

function basePose(
  state: LocomotionState,
  t: number,
  phase: number,
  motionWeight: number,
  armRest: AvatarArmRestPose,
): Pose {
  const motionEnvelope = smoothstep01(motionWeight);
  switch (state) {
    case "walk":
      return poseStride(phase, 0.72 * motionEnvelope, armRest);
    case "run":
      return poseStride(phase, motionEnvelope, armRest);
    case "jump":
      return poseJump();
    case "dangle":
      return poseDangle(t);
    default:
      return poseIdle(t, armRest);
  }
}

// ═══════════════════════════════════════════
//  Trộn tư thế
// ═══════════════════════════════════════════

const ZERO_VEC: Vector3Tuple = [0, 0, 0];

function lerpVec3(a: Vector3Tuple, b: Vector3Tuple, t: number): Vector3Tuple {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/** Trộn hai tư thế; xương chỉ có ở một bên vẫn được nội suy từ 0. */
const blendQa = new Quaternion();
const blendQb = new Quaternion();
const blendEa = new Euler();
const blendEb = new Euler();

/**
 * Trộn hai tư thế theo quaternion (slerp), không nội suy từng góc Euler.
 *
 * Vì sao: cùng một hướng xương có thể mang hai bộ góc Euler cách nhau rất xa (quanh ±180°, gần khoá
 * gimbal). Clip cẳng tay của `wave_hello` quay liên tục chỉ ~613°/s nhưng bộ góc Euler của nó lật
 * 109° giữa hai khung; nội suy từng góc lúc trộn vào làm cẳng tay giật 31,6° trong một khung
 * (~1900°/s). `shy` lật 360° lúc trộn ra, giật 29°. Slerp đi đường ngắn nhất nên không phụ thuộc
 * cách biểu diễn. Trọng số 0 hoặc 1 trả nguyên giá trị gốc để không đổi tư thế lúc không trộn.
 */
function blendPose(from: Pose, to: Pose, weight: number): Pose {
  const out: Record<string, Euler3> = {};
  const w = Number.isFinite(weight) ? weight : 0;
  for (const bone of CONTROLLED_BONES) {
    const a = from[bone];
    const b = to[bone];
    if (!a && !b) continue;
    const av = a ?? ([0, 0, 0] as const);
    const bv = b ?? ([0, 0, 0] as const);
    if (w <= 0) {
      out[bone] = [av[0], av[1], av[2]];
      continue;
    }
    if (w >= 1) {
      out[bone] = [bv[0], bv[1], bv[2]];
      continue;
    }
    if (av[0] === bv[0] && av[1] === bv[1] && av[2] === bv[2]) {
      out[bone] = [av[0], av[1], av[2]];
      continue;
    }
    blendQa.setFromEuler(blendEa.set(av[0], av[1], av[2], "XYZ"));
    blendQb.setFromEuler(blendEb.set(bv[0], bv[1], bv[2], "XYZ"));
    blendQa.slerp(blendQb, w);
    blendEa.setFromQuaternion(blendQa, "XYZ");
    out[bone] = [blendEa.x, blendEa.y, blendEa.z];
  }
  return out as Pose;
}

function applyGesture(
  pose: Pose,
  gesture: GestureName | null,
  progress: number,
  armRest: AvatarArmRestPose,
  durationSeconds = GESTURE_SECONDS,
): Pose {
  if (!gesture) return pose;

  const envelope = evaluateGestureEnvelope(
    progress * durationSeconds,
    durationSeconds,
    CROSSFADE_DURATION_S.gestureIn,
    CROSSFADE_DURATION_S.gestureOut,
  );

  if (gesture === "wave") {
    const swing = Math.sin(progress * Math.PI * 8) * 0.42 * envelope;
    const raised = -1.5;
    return {
      ...pose,
      rightUpperArm: [-0.35 * envelope, 0, raised * envelope + armRest.rightUpperArmZ * (1 - envelope)],
      rightLowerArm: [0, swing, 0.55 * envelope],
    };
  }

  if (gesture === "shake") {
    // K206: lắc đầu bằng cổ (40%) + đầu (60%) quanh trục Y, giữ nguyên xương hông (`hips === 0`).
    const shakeTotal = Math.sin(progress * Math.PI * 4) * 0.28 * envelope;
    const neck = pose.neck ?? ([0, 0, 0] as const);
    const head = pose.head ?? ([0, 0, 0] as const);
    return {
      ...pose,
      neck: [neck[0], neck[1] + shakeTotal * 0.4, neck[2]],
      head: [head[0], head[1] + shakeTotal * 0.6, head[2]],
    };
  }

  if (gesture === "nod") {
    // K206: gật đầu 2 nhịp bằng cổ (40%) + đầu (60%), góc +X cúi cằm ~13° (khớp lyra_nod_yes.vrma), giữ nguyên hông.
    const nodCycle = Math.sin(progress * Math.PI * 2);
    const nodTotal = nodCycle * nodCycle * 0.23 * envelope;
    const neck = pose.neck ?? ([0, 0, 0] as const);
    const head = pose.head ?? ([0, 0, 0] as const);
    return {
      ...pose,
      neck: [neck[0] + nodTotal * 0.4, neck[1], neck[2]],
      head: [head[0] + nodTotal * 0.6, head[1], head[2]],
    };
  }

  // Các clip Lyra K217 phát hoàn toàn qua file VRMA; nếu chưa nạp clip thì giữ nguyên tư thế nền an toàn.
  return pose;
}

function applyInspection(pose: Pose): Pose {
  const hips = pose.hips ?? ([0, 0, 0] as const);
  return {
    ...pose,
    hips: [Math.min(hips[0], -0.12), hips[1], hips[2]],
    rightUpperArm: [-0.92, 0, 0.38],
    rightLowerArm: [-0.18, 0, 0.2],
  };
}

function stripHeadBones(pose: Pose): Pose {
  if (!pose.neck && !pose.head) return pose;
  const next = { ...pose };
  delete next.neck;
  delete next.head;
  return next;
}

function gestureToClipState(name: GestureName): AvatarClipState {
  if (name === "shake") return "head_shake";
  return name;
}

const GESTURE_SECONDS = 1.6;

/** Tốc độ đổi tối đa của mức trộn đứng(0) - đi(1) - chạy(2) mỗi giây, để dừng hay đi không bật tư thế. */
const MAX_BLEND_PER_S = 3;
/** Nhịp bước tối đa (chu kỳ/giây) khi chạy nốt bước để đứng: chân chạy vung chậm lại. */
const SETTLE_CADENCE = 1;
/** Đà hãm lúc bắt đầu dừng: đổi mức trộn từ 0 lên tối đa trong chừng này giây. */
const SETTLE_EASE_S = 0.2;

/** Chồng clip lên tư thế; `legs` là phần chân clip còn được giữ (đang đi thì nhường chân cho bước đi). */
function overlayClip(base: Pose, clip: Pose, weight: number, legs: number): Pose {
  const full = blendPose(base, { ...base, ...clip }, weight);
  if (legs >= 1) return full;
  const lower = blendPose(base, full, legs);
  for (const bone of LOWER_BODY_LOCOMOTION_BONES) {
    if (full[bone]) full[bone] = lower[bone];
  }
  return full;
}

/** Quãng rút tay tối thiểu khi bỏ cử chỉ: đường vòng ngoài hông dài hơn đường thẳng. */
const RELEASE_ARM_S = 0.85;
/** Rời chống hông đi đường thẳng, đầu đường nhanh: cho dài hơn để mỗi khung cổ tay không quá 4 cm. */
const RELEASE_HIPS_S = 1.1;
/** Cử chỉ ngắn (đóng màn ảo 1,3 s) nối từ chống hông: cho quãng vào dài hơn, không thì cổ tay quá 4 cm mỗi khung. */
const HIPS_CHAIN_SHARE = 0.55;
/** Cử chỉ giơ tay gần giữa mà đường hạ thường vẫn quét ngang eo. */
const LOWER_WIDE: ReadonlySet<string> = new Set(['chuckle']);
/** Giữ tay chờ cử chỉ kế: tách khỏi eo trong chừng này giây. */
const EASE_OFF_HIPS_S = 0.25;
/** Tay đang buông lúc nhả trả về dáng đứng nhanh gấp ngần này lần tay đang giơ. */
const HANGING_RETURN = 4;

/** Trả tay về dáng trạng thái dài hơn quãng nối một chút: tay bên buông phải đi vòng ngoài hông. */
const STATE_RETURN_SHARE = 1.3;

/** Như `overlayClip`, riêng tay theo mức trộn của mình (dài hơn khi đường tay xa). */
function overlayGesture(base: Pose, clip: Pose, weight: number, armWeight: number, legs: number): Pose {
  const out = overlayClip(base, clip, weight, legs) as Record<string, Euler3>;
  const arms = blendPose(base, { ...base, ...clip }, armWeight) as Record<string, Euler3>;
  for (const bone of Object.keys(arms)) if (ARM_BONE_PATTERN.test(bone)) out[bone] = arms[bone];
  return out as Pose;
}

function armBonesOf(pose: Pose): Pose {
  return Object.fromEntries(Object.entries(pose).filter(([bone]) => ARM_BONE_PATTERN.test(bone))) as Pose;
}

/**
 * Nối cử chỉ: tay đi thẳng từ dáng đang có sang dáng của clip mới. Rút tay cũ về đứng yên cùng lúc
 * đưa tay mới vào thì giữa đường là dáng đứng yên, hai tay chúi xuống rồi mới lên lại.
 */
function chainArms(base: Pose, out: Pose, from: Pose, clip: Pose, amplitude: number, progress: number, straight: boolean): Pose {
  const target = blendPose(base, { ...base, ...clip }, amplitude);
  let arms = blendPose({ ...base, ...from }, target, smootherstep(progress));
  if (straight) arms = lineArms(arms, { ...base, ...from }, target, progress);
  return { ...out, ...armBonesOf(arms) };
}

function isGroundState(s: LocomotionState): s is "idle" | "walk" | "run" {
  return s === "idle" || s === "walk" || s === "run";
}

export function useAvatarAnimation(options: AvatarAnimationOptions = {}): AvatarAnimationApi {
  const useBlendspace = options.blendspace !== false;

  let state: LocomotionState = "idle";
  let previousState: LocomotionState = "idle";
  let crossfade = 1;
  let clock = 0;
  let gaitPhase = 0;
  let prevGaitPhase = 0;
  let locomotionAlpha = 1;
  let stridePhase = 0;
  let stateTime = 0;
  let previousStateTime = 0;
  let motionWeight = 1;

  let drivenByFixedStep = false;
  let strideScale = 1;
  let prevBlendWeights: BlendspaceWeights = computeBlendspaceWeights(0);
  let lastBlendWeights: BlendspaceWeights = computeBlendspaceWeights(0);
  let walkPhaseOffset = 0;
  let runPhaseOffset = 0;
  /** Mức trộn đang hiển thị (0..2) và nhịp bước gần nhất (chu kỳ/giây). */
  let shownBlend = 0;
  let cadence = 1;
  /** Gốc nhân vật có dịch chuyển kể từ khung vẽ trước không. */
  let movedSinceRender = false;
  let settleTime = 0;

  let gesture: GestureName | null = null;
  let gestureTime = 0;
  /** Tính cách của nhân vật: biên độ (chỉ giảm được, clip đã ở mức đầy) và tốc độ clip. */
  let gestureAmplitude = 1;
  let gestureSpeed = 1;
  let outgoingGesture: GestureName | null = null;
  let outgoingGestureTime = 0;
  let outgoingGestureWeight = 0;
  let outgoingGestureElapsed = 0;
  let inspecting = false;
  let thinking = false;
  let thinkingWeight = 0;
  let thinkingTime = 0;
  let listening = false;
  let listeningWeight = 0;
  let listeningTime = 0;
  let moodIdle: AvatarClipState | null = null;
  let moodIdleTarget: AvatarClipState | null = null;
  let moodIdleWeight = 0;
  let moodIdleTime = 0;
  let speaking = false;
  let speakingWeight = 0;
  let speakingTime = 0;
  let lastAuxChannelsSample: SampledVrmaChannels | null = null;
  let lastActiveClipKey = "";
  let clipChangeVersion = 0;

  let lastApplied: Pose = {};
  let upperBodyDrivenByClip = false;
  let headDrivenByClip = false;
  const activeTransientBones = new Set<ControlledBone>();
  const clips = new Map<AvatarClipState, RetargetedClip>();
  const footPlantIk = new FootPlantIK();
  const standingFeet = new StandingFootPlant();
  const walkFeet = new WalkFootLock();
  /** Đang trong một lượt chạy (kể cả lúc hãm về đi): clip chạy giữ cách bù cũ. */
  let ranSinceIdle = false;
  let footPlantVrm: VRM | null = null;
  let hipsRestPosition: Vector3Tuple | null = null;
  // K203: mặc định dự phòng an toàn 1.22 rad (chưa điền ngón tới khi nạp VRM đo thật qua setArmRestPose)
  let armRestPose: AvatarArmRestPose = createDefaultAvatarArmRestPose({ includeFingers: false });

  function setArmRestPose(next: AvatarArmRestPose | null | undefined) {
    armRestPose = next ?? createDefaultAvatarArmRestPose({ includeFingers: false });
  }

  function ensureHipsRestPosition(vrm: VRM, hipsNode: { position: { x: number; y: number; z: number } }): Vector3Tuple {
    if (footPlantVrm === vrm && hipsRestPosition) {
      return hipsRestPosition;
    }
    footPlantVrm = vrm;
    const humanoidWithRest = vrm.humanoid as unknown as {
      normalizedRestPose?: { hips?: { position?: readonly number[] } };
    };
    const restPos = humanoidWithRest?.normalizedRestPose?.hips?.position;
    if (
      Array.isArray(restPos) &&
      restPos.length >= 3 &&
      Number.isFinite(restPos[0]) &&
      Number.isFinite(restPos[1]) &&
      Number.isFinite(restPos[2])
    ) {
      hipsRestPosition = [restPos[0], restPos[1], restPos[2]];
    } else {
      hipsRestPosition = [hipsNode.position.x, hipsNode.position.y, hipsNode.position.z];
    }
    footPlantIk.reset();
    standingFeet.reset();
    return hipsRestPosition;
  }

  function getRenderGaitPhase(): number {
    return drivenByFixedStep
      ? interpolateGaitPhase(prevGaitPhase, gaitPhase, locomotionAlpha)
      : gaitPhase;
  }

  function setLocomotionAlpha(alpha: number) {
    locomotionAlpha = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
    if (drivenByFixedStep) {
      stridePhase = getRenderGaitPhase() * Math.PI * 2;
    }
  }

  function setState(next: LocomotionState) {
    drivenByFixedStep = false;
    prevGaitPhase = gaitPhase;
    prevBlendWeights = lastBlendWeights;
    locomotionAlpha = 1;
    if (next === state) return;
    previousState = state;
    previousStateTime = stateTime;
    state = next;
    stateTime = 0;
    crossfade = 0;
  }

  function setMotionWeight(weight: number) {
    const safe = Number.isFinite(weight) ? weight : 0;
    motionWeight = Math.min(1, Math.max(0, safe));
  }

  function setStrideScale(avatarScale: number, viewWidthWorld = REFERENCE_VIEW_WIDTH) {
    strideScale = computeStrideScale(avatarScale, viewWidthWorld);
  }

  function updateLocomotionStep(
    stepDistance: number,
    speed: number,
    airborne: boolean,
  ) {
    drivenByFixedStep = true;
    const safeStep = Number.isFinite(stepDistance) && stepDistance > 0 ? stepDistance : 0;
    const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 0;
    const weights = computeBlendspaceWeights(safeSpeed, strideScale);
    prevBlendWeights = lastBlendWeights;
    lastBlendWeights = weights;
    prevGaitPhase = gaitPhase;
    movedSinceRender ||= safeStep > 0;

    if (state === "dangle") return;

    const nextState: LocomotionState = airborne
      ? "jump"
      : safeSpeed <= 1e-4
        ? "idle"
        : weights.runWeight >= 0.5
          ? "run"
          : "walk";

    if (nextState !== state) {
      if (!useBlendspace || !isGroundState(nextState) || !isGroundState(state)) {
        previousState = state;
        previousStateTime = stateTime;
        state = nextState;
        stateTime = 0;
        crossfade = 0;
      } else {
        // Trong blendspace 1D, chuyển đổi giữa idle/walk/run diễn ra liên tục theo `actualSpeed`
        // trên cùng một `gaitPhase`, không reset pha hay nhảy thời gian clip.
        state = nextState;
      }
    }

    if (airborne) {
      motionWeight = 1;
    } else if (safeSpeed <= 1e-4) {
      motionWeight = 0;
    } else if (weights.runWeight >= 0.5) {
      motionWeight = Math.min(1, safeSpeed / RUN_SPEED);
    } else {
      motionWeight = Math.min(1, safeSpeed / WALK_SPEED);
    }

    // Đi: nhịp bước theo quãng chân clip thật đi được trên model này.
    const stride = weights.effectiveStride * (weights.runWeight < 0.5 ? walkFeet.gain : 1);
    if (!airborne && safeStep > 0 && stride > 0) {
      cadence = Math.min(2, Math.max(0.4, safeSpeed / stride));
      gaitPhase = (gaitPhase + safeStep / stride) % 1;
      stridePhase = getRenderGaitPhase() * Math.PI * 2;
    } else {
      stridePhase = gaitPhase * Math.PI * 2;
    }
  }

  function gestureEnvelopeAt(name: GestureName, time: number): number {
    const key = gestureToClipState(name);
    const clip = clips.get(key);
    if (!clip) return 0;
    const duration = Math.max(clip.duration, Number.EPSILON);
    const { fadeInS, fadeOutS } = resolveClipCrossfadeSeconds(
      key,
      CROSSFADE_DURATION_S.gestureIn,
      CROSSFADE_DURATION_S.gestureOut,
    );
    return evaluateGestureEnvelope(time, duration, fadeInS, fadeOutS);
  }

  /** Thời gian trộn tay của cử chỉ hiện tại và của cử chỉ đang rút; `null` = đo ở khung kế. */
  let gestureArmFade: { inS: number; outS: number; share: number } | null = null;
  let outgoingArmFadeS: number | null = null;
  let outgoingArmWeight = 0;
  /** Dáng tay lúc đổi cử chỉ, giữ tới khi cử chỉ mới vào đủ. */
  let armFrom: Pose | null = null;
  /** Tay đứng ở dáng này trong lúc rút (chờ cử chỉ kế, hoặc bỏ khi đang nối dở). */
  let outgoingHold: Pose | null = null;
  let outgoingHoldS = 0;
  /** Cử chỉ bị bỏ mà không có cử chỉ kế: dáng tay lúc bỏ và mốc bắt đầu rút (xem `releaseArms`). */
  let released: { from: Pose; atS: number; memory: ArmPathMemory; hang: Pose } | null = null;
  /** `armFrom` chụp lúc đang rời dáng chống hông. */
  let armFromHips = false;
  /** Cử chỉ hết giờ khi đang giữ dáng nghĩ/nghe: dáng tay lúc bắt đầu trả về và mốc thời gian đó. */
  let returnArms: { hold: Pose; fromS: number; kind: "think" | "chat" | "idle" } | null = null;

  function releaseGesture(armHoldS = 0) {
    // Đổi/bỏ cử chỉ khi cử chỉ cũ còn chạy: trước đây `gestureTime = 0` làm trọng số rơi từ ~1
    // xuống 0 trong một khung, tay giật về tư thế đứng rồi mới trộn lại. Giữ cử chỉ cũ chạy tiếp
    // như một lớp đang rút ra, nhả dần (trong lúc cử chỉ mới, nếu có, trộn vào).
    if (gesture) {
      const w = gestureEnvelopeAt(gesture, gestureTime);
      const arm = gestureArmFade && clips.has(gestureToClipState(gesture))
        ? evaluateGestureEnvelope(
            gestureTime,
            Math.max(clips.get(gestureToClipState(gesture))!.duration, Number.EPSILON),
            gestureArmFade.inS,
            gestureArmFade.outS,
          ) * gestureArmFade.share
        : w;
      // Đổi hai lần liền thì giữ lớp đang hiện rõ hơn: bỏ lớp nặng là tay nhảy đúng bằng phần của nó.
      // Tay đang đi đường vòng (lúc vào hay ra) thì lớp rút phải bắt đầu từ đúng dáng đang hiện.
      const entering = gestureArmFade !== null && gestureTime < gestureArmFade.inS;
      const freeze = armHoldS > 0 || armFrom !== null || returnArms !== null || entering;
      if (freeze || (Math.max(w, arm) > 0.01 && (!outgoingGesture || arm >= outgoingArmWeight))) {
        outgoingGesture = gesture;
        outgoingGestureTime = gestureTime;
        outgoingGestureWeight = w;
        outgoingGestureElapsed = 0;
        outgoingArmWeight = freeze ? 1 : arm;
        outgoingArmFadeS = null;
        outgoingHold = freeze ? armBonesOf(lastApplied) : null;
        outgoingHoldS = armHoldS;
      }
    } else if (released && outgoingGesture) {
      outgoingHold = armBonesOf(lastApplied);
      outgoingArmWeight = 1;
      outgoingArmFadeS = null;
      outgoingGestureWeight = 0;
      outgoingGestureElapsed = 0;
      outgoingHoldS = armHoldS;
    }
    gestureArmFade = null;
    armFrom = null;
    returnArms = null;
    released = null;
    gesture = null;
    gestureTime = 0;
  }

  function setGestureStyle(amplitude: number, speed: number) {
    gestureAmplitude = Math.min(1, amplitude);
    gestureSpeed = speed;
  }

  function playGesture(name: GestureName) {
    releaseGesture();
    gesture = name;
  }

  function setThinking(active: boolean) {
    if (active && !thinking) thinkingTime = 0;
    thinking = active;
  }

  function setListening(active: boolean) {
    if (active && !listening) listeningTime = 0;
    listening = active;
  }

  function setIdleMood(emotion: string | null) {
    const key = emotion ? MOOD_IDLE_CLIPS[emotion as keyof typeof MOOD_IDLE_CLIPS] : undefined;
    moodIdleTarget = key && clips.has(key) ? key : null;
  }

  /** Đổi dáng thì về dáng thường trước rồi mới sang dáng mới: hai dáng tay trộn thẳng sẽ cắt qua người. */
  function updateIdleMood(delta: number) {
    const step = delta / MOOD_IDLE_FADE_S;
    if (moodIdle === moodIdleTarget) {
      moodIdleWeight = moodIdle ? Math.min(1, moodIdleWeight + step) : 0;
    } else {
      moodIdleWeight = Math.max(0, moodIdleWeight - step);
      if (moodIdleWeight === 0) {
        moodIdle = moodIdleTarget;
        moodIdleTime = 0;
      }
    }
    // Dáng vui đang rút thì đứng ở tư thế đang có: clip chạy tiếp là giơ nắm tay, dang tay giữa lúc rút.
    // Dáng buồn, giận vẫn chạy: đường ra của chúng đã đo với clip đang chạy.
    if (moodIdle && (moodIdle === moodIdleTarget || moodIdle !== MOOD_IDLE_CLIPS.happy)) moodIdleTime += delta;
  }

  function setSpeaking(active: boolean) {
    if (active && !speaking) speakingTime = 0;
    speaking = active;
  }

  function registerClip(clipState: AvatarClipState, clip: RetargetedClip) {
    clips.set(clipState, clip);
    if (clipState === "walk") {
      walkPhaseOffset = measureClipPhaseOffset(clip);
    } else if (clipState === "run") {
      runPhaseOffset = measureClipPhaseOffset(clip);
    }
  }

  function hasActiveLocomotionClip(): boolean {
    if (clips.has(state)) return true;
    if (useBlendspace && (state === "walk" || state === "run")) {
      return (lastBlendWeights.walkWeight > 0 && clips.has("walk"))
        || (lastBlendWeights.runWeight > 0 && clips.has("run"));
    }
    return false;
  }

  function applyFootPlant(vrm: VRM, delta: number, hipsOffset: Vector3Tuple) {
    const humanoid = vrm.humanoid;
    const scene = vrm.scene;
    const hips = humanoid?.getNormalizedBoneNode("hips");
    const hasNonZeroOffset = hipsOffset[0] !== 0 || hipsOffset[1] !== 0 || hipsOffset[2] !== 0;

    if (!footPlantEnabled()) {
      footPlantIk.reset();
      // Trả `hips` về tư thế gốc (+ offset của clip nếu đang phát clip có hipsPosition)
      if (hips?.position && footPlantVrm === vrm && hipsRestPosition && (state !== "walk" && state !== "run" || hasActiveLocomotionClip())) {
        hips.position.set(
          hipsRestPosition[0] + hipsOffset[0],
          hipsRestPosition[1] + hipsOffset[1],
          hipsRestPosition[2] + hipsOffset[2],
        );
      }
      return;
    }

    if (!humanoid || !scene || !hasActiveLocomotionClip() || state !== "run") {
      footPlantIk.reset();
      if (hips?.position && footPlantVrm === vrm && hipsRestPosition && (state !== "walk" && state !== "run" || hasNonZeroOffset)) {
        hips.position.set(
          hipsRestPosition[0] + hipsOffset[0],
          hipsRestPosition[1] + hipsOffset[1],
          hipsRestPosition[2] + hipsOffset[2],
        );
      }
      return;
    }
    const leftFoot = humanoid.getNormalizedBoneNode("leftFoot");
    const rightFoot = humanoid.getNormalizedBoneNode("rightFoot");
    if (!hips?.parent || !leftFoot || !rightFoot) return;

    const rest = ensureHipsRestPosition(vrm, hips);
    const baseHipsPos: Vector3Tuple = [
      rest[0] + hipsOffset[0],
      rest[1] + hipsOffset[1],
      rest[2] + hipsOffset[2],
    ];
    hips.position.set(baseHipsPos[0], baseHipsPos[1], baseHipsPos[2]);
    scene.updateWorldMatrix(true, true);
    const leftWorld = leftFoot.getWorldPosition(new Vector3());
    const rightWorld = rightFoot.getWorldPosition(new Vector3());
    const correction = footPlantIk.update({
      state,
      leftFoot: leftWorld,
      rightFoot: rightWorld,
      delta,
    });
    if (correction.x === 0 && correction.y === 0 && correction.z === 0) return;

    const currentLocal = hips.parent.worldToLocal(leftWorld.clone());
    const correctedLocal = hips.parent.worldToLocal(
      leftWorld.clone().add(new Vector3(correction.x, correction.y, correction.z)),
    );
    correctedLocal.sub(currentLocal);
    hips.position.set(
      baseHipsPos[0] + correctedLocal.x,
      baseHipsPos[1] + correctedLocal.y,
      baseHipsPos[2] + correctedLocal.z,
    );
  }

  interface SampledPose {
    pose: Pose;
    hipsOffset: Vector3Tuple;
  }

  function sampleClipHipsAtTime(
    clip: RetargetedClip | undefined,
    time: number,
    loop: boolean,
    dropY = false,
  ): Vector3Tuple {
    if (!clip || clip.duration <= 0) return ZERO_VEC;
    const sampled = sampleHipsPosition(clip, time, loop);
    if (!sampled) return ZERO_VEC;
    // U32 / D16: bỏ trục Y của clip `jump` để tránh nhảy đúp với parabol `JUMP_HEIGHT` của `useAvatarLocomotion`.
    // Phần hạ thấp (nhún lấy đà, nhún khi đáp) vẫn giữ, nếu bỏ thì chân co lên khỏi mặt đất.
    return dropY ? [sampled[0], Math.min(sampled[1], 0), sampled[2]] : sampled;
  }

  function blendSampledPose(from: SampledPose, to: SampledPose, weight: number): SampledPose {
    return {
      pose: blendPose(from.pose, to.pose, weight),
      hipsOffset: lerpVec3(from.hipsOffset, to.hipsOffset, weight),
    };
  }

  function sampleClipAtPhase(
    clipState: "walk" | "run",
    renderPhase = getRenderGaitPhase(),
  ): SampledPose {
    const intensity = clipState === "run" ? 1 : 0.72;
    const procedural = poseStride(renderPhase * Math.PI * 2, intensity, armRestPose);
    const clip = clips.get(clipState);
    if (!clip || clip.duration <= 0) {
      return { pose: procedural, hipsOffset: ZERO_VEC };
    }
    const offset = clipState === "walk" ? walkPhaseOffset : runPhaseOffset;
    const syncedTime = ((renderPhase + offset) % 1) * clip.duration;
    return {
      pose: { ...procedural, ...stripHeadBones(sampleRetargetedClip(clip, syncedTime, true)) },
      hipsOffset: sampleClipHipsAtTime(clip, syncedTime, true),
    };
  }

  function sampleBaseIdlePose(time: number): SampledPose {
    const procedural = poseIdle(clock, armRestPose);
    const clip = clips.get("idle");
    if (!clip) {
      return { pose: procedural, hipsOffset: ZERO_VEC };
    }
    // Khi idle: tách neck/head khỏi clip để nhìn theo người dùng (lookAt) luôn thắng (K190).
    return {
      pose: { ...procedural, ...stripHeadBones(sampleRetargetedClip(clip, time, true)) },
      hipsOffset: sampleClipHipsAtTime(clip, time, true),
    };
  }

  function sampleIdlePose(time: number): SampledPose {
    const base = sampleBaseIdlePose(time);
    const clip = moodIdle && clips.get(moodIdle);
    if (!clip || moodIdleWeight <= 0) return base;
    const mood = {
      pose: { ...base.pose, ...stripHeadBones(sampleRetargetedClip(clip, moodIdleTime, true)) },
      hipsOffset: sampleClipHipsAtTime(clip, moodIdleTime, true),
    };
    const blended = blendSampledPose(base, mood, smootherstep(moodIdleWeight));
    // Vào và ra dáng tâm trạng theo cùng đường tay với cử chỉ, không cắt ngang trước quần. Dáng vui có lúc tay
    // ở sau lưng (trộn thẳng đã sạch) và lúc giơ nắm tay, nên chỉ đi đường vòng theo độ giơ.
    const happy = moodIdle === MOOD_IDLE_CLIPS.happy;
    return { ...blended, pose: armsFromHanging(blended.pose, base.pose, mood.pose, moodIdleWeight, happy) };
  }

  function evaluateGroundBlendspace(weights: BlendspaceWeights, idleTime: number): SampledPose {
    if (weights.runWeight > 0) {
      const runSample = sampleClipAtPhase("run");
      if (weights.runWeight >= 1) return runSample;
      const walkSample = sampleClipAtPhase("walk");
      return blendSampledPose(walkSample, runSample, weights.runWeight);
    }

    const idleSample = sampleIdlePose(idleTime);
    if (weights.walkWeight <= 0) return idleSample;
    const walkSample = sampleClipAtPhase("walk");
    if (weights.walkWeight >= 1) return walkSample;
    return blendSampledPose(idleSample, walkSample, weights.walkWeight);
  }

  /**
   * Trộn đứng/đi/chạy để hiển thị: bám mức mà vận tốc đòi hỏi nhưng có giới hạn tốc độ đổi.
   * Khi dừng giữa bước thì chạy nốt pha tới lúc hai chân gặp nhau rồi mới về dáng đứng.
   */
  function followBlend(delta: number): BlendspaceWeights {
    const blendOf = (w: BlendspaceWeights) => w.walkWeight + w.runWeight;
    const target = lerp(blendOf(prevBlendWeights), blendOf(lastBlendWeights), locomotionAlpha);
    const moved = movedSinceRender;
    movedSinceRender = false;
    let rate = MAX_BLEND_PER_S;
    const settling = state === "idle" && !moved && target <= 1e-4 && shownBlend > 0;
    settleTime = settling ? settleTime + delta : 0;
    if (settling) {
      rate *= Math.min(1, settleTime / SETTLE_EASE_S);
      const remaining = (0.5 - (gaitPhase % 0.5)) % 0.5;
      if (remaining > 1e-4) {
        const pace = Math.min(cadence, SETTLE_CADENCE);
        const advance = Math.min(remaining, pace * delta);
        gaitPhase = (gaitPhase + advance) % 1;
        prevGaitPhase = gaitPhase;
        rate = Math.min(rate, (shownBlend * pace) / remaining);
      }
    }
    // Tăng thì theo gia tốc thật của locomotion; chỉ lúc giảm mới có thể rơi thẳng về 0.
    shownBlend = Math.max(target, shownBlend - rate * delta);
    return {
      walkWeight: Math.min(1, shownBlend),
      runWeight: Math.max(0, shownBlend - 1),
      effectiveStride: lastBlendWeights.effectiveStride,
    };
  }

  function sampleActiveAuxChannels(): SampledVrmaChannels | null {
    // Ưu tiên khớp đúng thứ tự ghi đè trong update(): gesture -> listen -> thinking -> locomotion/idle
    if (gesture) {
      const gestureClip = clips.get(gestureToClipState(gesture));
      if (gestureClip?.auxChannels) {
        return sampleVrmaChannels(gestureClip.auxChannels, gestureTime, {
          loop: false,
          clipWeight: 1,
        });
      }
    }

    const listenClip = clips.get("listen") ?? clips.get("listen_nod");
    if (listenClip?.auxChannels && listeningWeight > 0) {
      return sampleVrmaChannels(listenClip.auxChannels, listeningTime, {
        loop: true,
        clipWeight: listeningWeight,
      });
    }

    const speakingClip = clips.get("talk_idle");
    if (speakingClip?.auxChannels && speakingWeight > 0) {
      return sampleVrmaChannels(speakingClip.auxChannels, speakingTime, {
        loop: true,
        clipWeight: speakingWeight,
      });
    }

    const thinkingClip = clips.get("thinking");
    if (thinkingClip?.auxChannels && (thinkingWeight > 0 || inspecting)) {
      const w = thinkingWeight > 0 ? thinkingWeight : 1;
      const t = thinkingWeight > 0 ? thinkingTime : clock;
      return sampleVrmaChannels(thinkingClip.auxChannels, t, {
        loop: true,
        clipWeight: w,
      });
    }

    const moodClip = state === "idle" && moodIdle ? clips.get(moodIdle) : undefined;
    if (moodClip?.auxChannels && moodIdleWeight > 0) {
      return sampleVrmaChannels(moodClip.auxChannels, moodIdleTime, {
        loop: true,
        clipWeight: crossfade * smootherstep(moodIdleWeight),
      });
    }

    const currentClip = clips.get(state);
    if (currentClip?.auxChannels) {
      const loop = state !== "jump";
      const t =
        state === "walk" || state === "run"
          ? ((getRenderGaitPhase() + (state === "walk" ? walkPhaseOffset : runPhaseOffset)) % 1) *
            currentClip.duration
          : stateTime;
      return sampleVrmaChannels(currentClip.auxChannels, t, {
        loop,
        clipWeight: crossfade,
      });
    }

    if (crossfade < 1) {
      const prevClip = clips.get(previousState);
      if (prevClip?.auxChannels) {
        const loop = previousState !== "jump";
        return sampleVrmaChannels(prevClip.auxChannels, previousStateTime, {
          loop,
          clipWeight: 1 - crossfade,
        });
      }
    }

    return null;
  }

  /**
   * Cúi/nghiêng đầu theo tâm trạng khi đứng chờ. Ghi thẳng vào cổ chứ không đưa vào `pose`:
   * có mặt trong `pose` là clip giành luôn đầu và nhân vật thôi nhìn người dùng.
   */
  function applyMoodIdleHead(humanoid: NonNullable<VRM["humanoid"]>) {
    const clip = state === "idle" && moodIdle ? clips.get(moodIdle) : undefined;
    if (!clip || moodIdleWeight <= 0 || headDrivenByClip) return;
    const neck = humanoid.getNormalizedBoneNode("neck");
    if (!neck) return;
    const sampled = sampleRetargetedClip(clip, moodIdleTime, true);
    const w = MOOD_IDLE_HEAD_SHARE * smootherstep(moodIdleWeight);
    const at = (axis: 0 | 1 | 2) => ((sampled.neck?.[axis] ?? 0) + (sampled.head?.[axis] ?? 0)) * w;
    neck.rotation.x = at(0);
    neck.rotation.y = at(1);
    neck.rotation.z = at(2);
    activeTransientBones.add("neck");
  }

  function update(vrm: VRM | null, delta: number) {
    const safeDelta = Number.isFinite(delta) && delta > 0 ? Math.min(delta, 1.0) : 0;
    clock += safeDelta;

    const currentPlaybackRate = state === "walk" || state === "run" ? motionWeight : 1;
    const previousPlaybackRate = previousState === "walk" || previousState === "run"
      ? motionWeight
      : 1;
    stateTime += safeDelta * currentPlaybackRate;
    previousStateTime += safeDelta * previousPlaybackRate;

    if (!drivenByFixedStep) {
      const isCurrentLocomotion = state === "walk" || state === "run";
      const isPrevLocomotion = previousState === "walk" || previousState === "run";

      const activeStrideLength = isCurrentLocomotion
        ? crossfade < 1 && isPrevLocomotion
          ? lerp(STRIDE_LENGTH[previousState], STRIDE_LENGTH[state], crossfade)
          : STRIDE_LENGTH[state]
        : crossfade < 1 && isPrevLocomotion
          ? STRIDE_LENGTH[previousState]
          : 0;

      const nominalSpeed = isCurrentLocomotion
        ? crossfade < 1 && isPrevLocomotion
          ? lerp(LOCOMOTION_SPEED[previousState], LOCOMOTION_SPEED[state], crossfade)
          : LOCOMOTION_SPEED[state]
        : crossfade < 1 && isPrevLocomotion
          ? (1 - crossfade) * LOCOMOTION_SPEED[previousState]
          : 0;

      const currentSpeed = nominalSpeed * motionWeight;
      lastBlendWeights = computeBlendspaceWeights(currentSpeed, strideScale);

      if (activeStrideLength > 0 && currentSpeed > 0 && safeDelta > 0) {
        const deltaDistance = currentSpeed * safeDelta;
        gaitPhase = (gaitPhase + deltaDistance / (activeStrideLength * strideScale)) % 1;
        stridePhase = gaitPhase * Math.PI * 2;
      }
    } else {
      stridePhase = getRenderGaitPhase() * Math.PI * 2;
    }

    updateIdleMood(safeDelta);

    if (crossfade < 1) {
      const fadeS = state === "jump" ? JUMP_FADE_IN_S : CROSSFADE_SECONDS;
      crossfade = Math.min(1, crossfade + safeDelta / fadeS);
    }
    const crossfadeWeight = smootherstep(crossfade);

    const thinkingTarget = thinking ? 1 : 0;
    // Tắt hết khi còn hai lớp dở dang: chia nhịp rút theo tỉ lệ. Tay tính theo tổng hai mức, mỗi lớp rút đủ nhịp
    // thì tổng tụt nhanh gấp đôi và tay giật.
    const stateSum = thinkingWeight + Math.min(1, listeningWeight + speakingWeight);
    const offShare = (weight: number) => (thinking || listening || speaking || stateSum <= weight ? 1 : weight / stateSum);
    // Dáng nghĩ khoanh tay và chống cằm: đường tay dài hơn các trạng thái khác nên có thời gian chuyển riêng.
    const thinkingFade = resolveClipCrossfadeSeconds("thinking", CROSSFADE_SECONDS, CROSSFADE_SECONDS);
    if (thinkingWeight < thinkingTarget) {
      thinkingWeight = Math.min(thinkingTarget, thinkingWeight + safeDelta / thinkingFade.fadeInS);
    } else if (thinkingWeight > thinkingTarget) {
      thinkingWeight = Math.max(thinkingTarget, thinkingWeight - (safeDelta / thinkingFade.fadeOutS) * offShare(thinkingWeight));
    }
    if (thinking || thinkingWeight > 0) thinkingTime += safeDelta;
    const smoothThinkingWeight = smootherstep(thinkingWeight);

    // Còn đang rời dáng nghĩ thì nghe và nói vào chậm theo: tay đi từ cằm xuống, 0,35 s là giật.
    // Sang dáng nghĩ thì nói/nghe rút đúng bằng quãng vào dáng, để tay đi thẳng chứ không buông rồi giơ lại.
    const chatFadeS = thinkingWeight > 0 && !thinking ? thinkingFade.fadeOutS
      : thinking && (listeningWeight > 0 || speakingWeight > 0) ? thinkingFade.fadeInS : CROSSFADE_SECONDS;

    const listeningTarget = listening ? 1 : 0;
    if (listeningWeight < listeningTarget) {
      listeningWeight = Math.min(listeningTarget, listeningWeight + safeDelta / chatFadeS);
    } else if (listeningWeight > listeningTarget) {
      listeningWeight = Math.max(listeningTarget, listeningWeight - (safeDelta / chatFadeS) * offShare(listeningWeight));
    }
    if (listening || listeningWeight > 0) listeningTime += safeDelta;
    const smoothListeningWeight = smootherstep(listeningWeight);

    const speakingTarget = speaking ? 1 : 0;
    if (speakingWeight < speakingTarget) {
      speakingWeight = Math.min(speakingTarget, speakingWeight + safeDelta / chatFadeS);
    } else if (speakingWeight > speakingTarget) {
      speakingWeight = Math.max(speakingTarget, speakingWeight - (safeDelta / chatFadeS) * offShare(speakingWeight));
    }
    if (speaking || speakingWeight > 0) speakingTime += safeDelta;
    const smoothSpeakingWeight = smootherstep(speakingWeight);

    const legacySampleForState = (poseState: LocomotionState, time: number): SampledPose => {
      const procedural = basePose(poseState, clock, stridePhase, motionWeight, armRestPose);
      const clip = clips.get(poseState);
      if (!clip) return { pose: procedural, hipsOffset: ZERO_VEC };
      const loop = poseState !== "jump";
      return {
        pose: { ...procedural, ...stripHeadBones(sampleRetargetedClip(clip, time, loop)) },
        hipsOffset: sampleClipHipsAtTime(clip, time, loop, poseState === "jump"),
      };
    };

    let sampled: SampledPose;
    if (!useBlendspace) {
      const target = legacySampleForState(state, stateTime);
      sampled = crossfade >= 1
        ? target
        : blendSampledPose(legacySampleForState(previousState, previousStateTime), target, crossfadeWeight);
    } else if (drivenByFixedStep && isGroundState(state) && (crossfade >= 1 || isGroundState(previousState))) {
      sampled = evaluateGroundBlendspace(followBlend(safeDelta), clock);
    } else {
      // Đổi bằng `setState`, hoặc đang trộn với nhảy/bị xách: theo crossfade, mức trộn bám thẳng đích.
      shownBlend = isGroundState(state)
        ? lastBlendWeights.walkWeight + lastBlendWeights.runWeight
        : 0;
      const phaseSyncedSample = (poseState: LocomotionState, time: number): SampledPose => {
        if (poseState === "walk" || poseState === "run") {
          // Vừa dừng thì `motionWeight` = 0, nhưng tư thế đang rút ra vẫn là tư thế đi/chạy.
          const speedForState = LOCOMOTION_SPEED[poseState] * (motionWeight || 1);
          const weights = computeBlendspaceWeights(speedForState, strideScale);
          if (poseState === "walk") {
            const walkSample = sampleClipAtPhase("walk");
            return weights.walkWeight >= 1
              ? walkSample
              : blendSampledPose(sampleIdlePose(time), walkSample, weights.walkWeight);
          }
          return evaluateGroundBlendspace(weights, time);
        }
        if (poseState === "idle") {
          return sampleIdlePose(time);
        }
        return legacySampleForState(poseState, time);
      };

      const target =
        drivenByFixedStep && isGroundState(state)
          ? evaluateGroundBlendspace(lastBlendWeights, clock)
          : phaseSyncedSample(state, stateTime);
      sampled = crossfade >= 1
        ? target
        : blendSampledPose(phaseSyncedSample(previousState, previousStateTime), target, crossfadeWeight);
    }

    let { pose, hipsOffset } = sampled;

    const restPose = pose;
    let thinkArms: Pose | null = null;
    let speakArms: Pose | null = null;
    let listenArms: Pose | null = null;
    const thinkingClip = clips.get("thinking");
    if (thinkingClip && smoothThinkingWeight > 0) {
      const thinkingPose = {
        ...pose,
        ...sampleRetargetedClip(thinkingClip, thinkingTime, true),
      };
      pose = blendPose(pose, thinkingPose, smoothThinkingWeight);
      thinkArms = thinkingPose;
      const thinkingHips = sampleHipsPosition(thinkingClip, thinkingTime, true);
      if (thinkingHips) {
        hipsOffset = lerpVec3(hipsOffset, thinkingHips, smoothThinkingWeight);
      }
    }

    const isMoving = state === "walk" || state === "run" || state === "jump";
    // Phần chân các clip chồng còn được giữ: đổi dần theo mức trộn, không cắt phắt khi bắt đầu đi.
    const legs =
      drivenByFixedStep && isGroundState(state)
        ? 1 - Math.min(1, shownBlend)
        : isMoving ? 0 : 1;

    const speakingClip = clips.get("talk_idle");
    if (speakingClip && smoothSpeakingWeight > 0) {
      const sampledSpeak = sampleRetargetedClip(speakingClip, speakingTime, true);
      speakArms = { ...pose, ...sampledSpeak };
      pose = overlayClip(pose, sampledSpeak, smoothSpeakingWeight, legs);
      const speakHips = sampleHipsPosition(speakingClip, speakingTime, true);
      if (speakHips) {
        hipsOffset = lerpVec3(hipsOffset, speakHips, smoothSpeakingWeight * legs);
      }
    }

    const listenClip = clips.get("listen") ?? clips.get("listen_nod");
    if (listenClip && smoothListeningWeight > 0) {
      const sampledListen = sampleRetargetedClip(listenClip, listeningTime, true);
      listenArms = { ...pose, ...sampledListen };
      pose = overlayClip(pose, sampledListen, smoothListeningWeight, legs);
      const listenHips = sampleHipsPosition(listenClip, listeningTime, true);
      if (listenHips) {
        hipsOffset = lerpVec3(hipsOffset, listenHips, smoothListeningWeight * legs);
      }
    }

    // Tay của ba lớp trạng thái tính chung một lần (xem `avatarStatePath`).
    pose = stateArms(
      pose,
      restPose,
      { pose: thinkArms, weight: thinkingWeight },
      { pose: speakArms, weight: speakingWeight },
      { pose: listenArms, weight: listeningWeight },
    );

    if (inspecting) {
      if (thinkingClip && thinkingWeight <= 0) {
        pose = { ...pose, ...sampleRetargetedClip(thinkingClip, clock, true) };
        const thinkingHips = sampleHipsPosition(thinkingClip, clock, true);
        if (thinkingHips) hipsOffset = thinkingHips;
      }
      pose = applyInspection(pose);
    }

    // Đo đường tay một lần lúc cử chỉ bắt đầu, từ dáng đang hiện trên màn hình.
    const startClip = gesture && !gestureArmFade ? clips.get(gestureToClipState(gesture)) : undefined;
    if (gesture && startClip) {
      const duration = Math.max(startClip.duration, Number.EPSILON);
      const spec = resolveClipCrossfadeSeconds(
        gestureToClipState(gesture),
        CROSSFADE_DURATION_S.gestureIn,
        CROSSFADE_DURATION_S.gestureOut,
      );
      const poseAt = (time: number) => ({ ...pose, ...sampleRetargetedClip(startClip, time, false) });
      const travelIn = Math.max(
        armTravelM(lastApplied, poseAt(spec.fadeInS * gestureSpeed)),
        armTravelM(lastApplied, poseAt(Math.min(duration * 0.45, ARM_FADE_MAX_S))),
      );
      const travelOut = armTravelM(poseAt(Math.max(0, duration - spec.fadeOutS)), pose);
      // Cử chỉ chạy nhanh/chậm thì đồng hồ clip cũng vậy: tính trên thời gian thật rồi nhân lại.
      const real = duration / gestureSpeed;
      const step = armStepM(gesture);
      const inS = armFadeS(travelIn, spec.fadeInS, real, step);
      const outS = armFadeS(travelOut, spec.fadeOutS, real, step);
      const head = isHeadGesture(gesture);
      const chained = Boolean(outgoingGesture) && !head;
      // Giật mình giữ nhịp của riêng nó.
      const enter = chained && gesture !== "startle"
        ? Math.max(inS, Math.min(ARM_CHAIN_MIN_S, real * (outgoingGesture === "hands_on_hips" ? HIPS_CHAIN_SHARE : ARM_FADE_MAX_SHARE)))
        : inS;
      gestureArmFade = {
        inS: enter * gestureSpeed,
        outS: outS * gestureSpeed,
        // Tay mang nghĩa phải tới đủ dáng của clip.
        share: head ? Math.min(armShare(travelIn, inS), armShare(travelOut, outS)) : 1,
      };
      armFrom = chained ? armBonesOf(lastApplied) : null;
      armFromHips = chained && outgoingGesture === "hands_on_hips";
      returnArms = null;
      if (outgoingGesture) {
        if (head) {
          outgoingHoldS = 0;
          outgoingArmFadeS = armFadeS(armTravelM(lastApplied, pose), inS);
        } else {
          outgoingArmWeight = 0;
          outgoingHold = null;
        }
      }
    }

    if (outgoingGesture) {
      outgoingArmFadeS ??= armFadeS(armTravelM(lastApplied, pose), CROSSFADE_DURATION_S.gestureOut);
      outgoingGestureTime += safeDelta;
      outgoingGestureElapsed += safeDelta;
      const outKey = gestureToClipState(outgoingGesture);
      const outClip = clips.get(outKey);
      const fadeS = gesture
        ? resolveClipCrossfadeSeconds(
            gestureToClipState(gesture),
            CROSSFADE_DURATION_S.gestureIn,
            CROSSFADE_DURATION_S.gestureOut,
          ).fadeInS
        : CROSSFADE_DURATION_S.gestureOut;
      const release = smootherstep(Math.min(1, outgoingGestureElapsed / Math.max(fadeS, 1e-3)));
      const outWeight = outgoingGestureWeight * (1 - release);
      const armRelease = smootherstep((outgoingGestureElapsed - outgoingHoldS) / Math.max(outgoingArmFadeS, 1e-3));
      const outArm = outgoingArmWeight * (1 - armRelease);
      // Bỏ hẳn cử chỉ lúc không có dáng trạng thái nào: tay đi đường rút riêng.
      const stateHeld = thinkingWeight > 0 || speakingWeight > 0 || listeningWeight > 0;
      // Còn đang giữ tay chờ cử chỉ kế thì chưa rút.
      // Rời dáng chống hông thì đường thẳng dùng cho cả khi sắp vào dáng trạng thái.
      if (!gesture && (!stateHeld || outgoingGesture === "hands_on_hips") && !isHeadGesture(outgoingGesture) && outgoingGestureElapsed >= outgoingHoldS) {
        released ??= { from: armBonesOf(lastApplied), atS: outgoingGestureElapsed, memory: new Map(), hang: armBonesOf(pose) };
      } else {
        released = null;
      }
      const left = released
        ? 1 - (outgoingGestureElapsed - released.atS) / Math.max(outgoingArmFadeS, outgoingGesture === "hands_on_hips" ? RELEASE_HIPS_S : RELEASE_ARM_S)
        : 0;
      if (!outClip || (Math.max(outWeight, outArm) <= 1e-3 && left <= 0)) {
        released = null;
        outgoingGesture = null;
        outgoingArmWeight = 0;
      } else {
        const outTime = gestureClipTime(outgoingGesture, outgoingGestureTime);
        const sampledOut = sampleRetargetedClip(outClip, outTime, false);
        const under = pose;
        const held = outgoingHold && outgoingGesture === "hands_on_hips"
          ? easeOffHips(outgoingHold, smootherstep(Math.min(1, outgoingGestureElapsed / EASE_OFF_HIPS_S)))
          : outgoingHold;
        pose = overlayGesture(pose, { ...sampledOut, ...held }, outWeight, outArm, legs);
        // Từ eo về thì đi thẳng: đường rút vòng ngoài hông làm hai tay xoè ra.
        if (released && left > 0) {
          pose = outgoingGesture === "hands_on_hips"
            ? { ...pose, ...armBonesOf(lineArms(pose, released.from, under, 1 - left)) }
            : armsFromHanging(pose, under, released.from, left, false, released.memory, released.hang);
        }
        if (released && left > 0) {
          // Tay vốn đang buông thì trả sớm về dáng đứng: tâm trạng buồn đưa tay ấy ngang bụng, còn trộn với dáng
          // buông thì tay đi ngang trước quần.
          const from = released.from;
          const early = Object.fromEntries(Object.entries(under).filter(([bone]) => ARM_BONE_PATTERN.test(bone)
            && isArmHanging(from, bone.startsWith('left') ? 'left' : 'right'))) as Pose;
          pose = blendPose(pose, { ...pose, ...early }, smootherstep(Math.min(1, (1 - left) * HANGING_RETURN)));
        }
        const outHips = sampleHipsPosition(outClip, outTime, false);
        if (outHips) hipsOffset = lerpVec3(hipsOffset, outHips, outWeight * legs);
      }
    }

    if (gesture) {
      gestureTime += safeDelta * gestureSpeed;
      const gestureClip = clips.get(gestureToClipState(gesture));
      const gestureDuration = Math.max(gestureClip?.duration ?? GESTURE_SECONDS, Number.EPSILON);
      const progress = gestureTime / gestureDuration;
      if (progress >= 1) {
        gesture = null;
      } else if (gestureClip) {
        const gestureClipKey = gestureToClipState(gesture);
        const { fadeInS, fadeOutS } = resolveClipCrossfadeSeconds(
          gestureClipKey,
          CROSSFADE_DURATION_S.gestureIn,
          CROSSFADE_DURATION_S.gestureOut,
        );
        const gestureWeight = evaluateGestureEnvelope(
          gestureTime,
          gestureDuration,
          fadeInS,
          fadeOutS,
        );
        const clipTime = gestureClipTime(gesture, gestureTime);
        const sampledGesture = sampleRetargetedClip(gestureClip, clipTime, false);
        const armWeight = evaluateGestureEnvelope(
          gestureTime,
          gestureDuration,
          gestureArmFade?.inS ?? fadeInS,
          gestureArmFade?.outS ?? fadeOutS,
        ) * (gestureArmFade?.share ?? 1);
        const base = pose;
        pose = overlayGesture(base, sampledGesture, gestureWeight * gestureAmplitude, armWeight * gestureAmplitude, legs);
        const enterS = gestureArmFade?.inS ?? fadeInS;
        if (armFrom && gestureTime < enterS) {
          // Đích là dáng của clip lúc trộn xong: clip mở đầu từ tư thế buông, bám theo từng hình thì tay lại chúi.
          const ahead = sampleRetargetedClip(gestureClip, gestureClipTime(gesture, enterS), false);
          pose = chainArms(base, pose, armFrom, ahead, gestureAmplitude, gestureTime / enterS, armFromHips);
        } else {
          armFrom = null;
          // Vào từ tay buông (không nối cử chỉ, không có dáng trạng thái): đi đường sát sườn.
          const idleArms = thinkingWeight <= 0 && speakingWeight <= 0 && listeningWeight <= 0;
          if (idleArms && !outgoingGesture && !isHeadGesture(gesture) && gestureTime < enterS) {
            const ahead = sampleRetargetedClip(gestureClip, gestureClipTime(gesture, enterS), false);
            const target = blendPose(base, { ...base, ...ahead }, gestureAmplitude);
            pose = armsFromHanging(pose, base, armBonesOf(target), gestureTime / enterS);
          }
        }
        // Đang giữ dáng tay của trạng thái thì cử chỉ trả tay về theo đường riêng của hai dáng tay.
        const kind = thinkingClip && thinkingWeight > 0 ? "think" : listenClip && listeningWeight > 0 ? "chat" : null;
        if (!(armFrom && gestureTime < enterS) && !isHeadGesture(gesture)) {
          // Trả về từ lúc clip còn ở dáng: đoạn cuối clip tự buông tay, trộn theo thì tay tụt rồi mới lên lại.
          const backS = Math.max(
            gestureArmFade?.outS ?? fadeOutS,
            Math.min(ARM_CHAIN_MIN_S * STATE_RETURN_SHARE * gestureSpeed, gestureDuration * ARM_FADE_MAX_SHARE),
          );
          if (!returnArms && gestureTime >= gestureDuration - backS) {
            returnArms = { hold: armBonesOf(lastApplied), fromS: gestureTime, kind: kind ?? "idle" };
          }
          if (returnArms) {
            const p = (gestureTime - returnArms.fromS) / Math.max(gestureDuration - returnArms.fromS, 1e-3);
            // Về đứng yên thì đi ngược đường vào; về dáng nghĩ, nghe thì theo đường giữa hai dáng tay.
            pose = returnArms.kind === "idle"
              ? armsFromHanging(pose, base, returnArms.hold, 1 - Math.min(1, p), false, undefined, undefined, LOWER_WIDE.has(gesture) ? "wide" : true)
              : gestureStateArms(pose, { ...base, ...returnArms.hold }, base, p, returnArms.kind);
          }
        }
        const gestureHips = sampleHipsPosition(gestureClip, clipTime, false);
        if (gestureHips) hipsOffset = lerpVec3(hipsOffset, gestureHips, gestureWeight * legs);
      } else {
        pose = applyGesture(pose, gesture, progress, armRestPose, gestureDuration);
      }
    }

    lastApplied = pose;
    upperBodyDrivenByClip = UPPER_BODY_CLIP_BONES.some((bone) => Boolean(pose[bone]));
    headDrivenByClip = HEAD_CLIP_BONES.some((bone) => Boolean(pose[bone]));

    // K212: Cập nhật mẫu kênh phụ (biểu cảm + lookAt) & bộ đếm đổi clip cho bộ lò xo dt thật
    const nextClipKey = `${gesture ?? ""}|${listening ? 1 : 0}|${speaking ? 1 : 0}|${thinking ? 1 : 0}|${state}|${moodIdle ?? ""}`;
    if (nextClipKey !== lastActiveClipKey) {
      if (lastActiveClipKey !== "") {
        clipChangeVersion += 1;
      }
      lastActiveClipKey = nextClipKey;
    }
    lastAuxChannelsSample = sampleActiveAuxChannels();

    const humanoid = vrm?.humanoid;
    if (!humanoid) return;
    standingFeet.restore();

    for (const bone of CONTROLLED_BONES) {
      const angles = pose[bone];
      if (!angles) {
        if (activeTransientBones.has(bone)) {
          const node = humanoid.getNormalizedBoneNode(bone);
          if (node) {
            node.rotation.x = 0;
            node.rotation.y = 0;
            node.rotation.z = 0;
          }
          activeTransientBones.delete(bone);
        }
        continue;
      }
      const node = humanoid.getNormalizedBoneNode(bone);
      if (!node) continue;
      node.rotation.x = angles[0];
      node.rotation.y = angles[1];
      node.rotation.z = angles[2];
      if (TRANSIENT_CLIP_BONES.has(bone)) {
        activeTransientBones.add(bone);
      }
    }

    applyMoodIdleHead(humanoid);

    // Vị trí trọng tâm hông: nếu đang ở chế độ clip (hoặc có hipsOffset từ clip) thì áp hipsOffset lên rest;
    // nếu không có clip thì giữ nhịp nhấp nhô trọng tâm thủ tục 2x theo chu kỳ bước.
    const hipsNode = humanoid.getNormalizedBoneNode("hips");
    const hasClipHipsOffset = hipsOffset[0] !== 0 || hipsOffset[1] !== 0 || hipsOffset[2] !== 0;
    if (hipsNode?.position) {
      if (hasActiveLocomotionClip() || hasClipHipsOffset) {
        const rest = ensureHipsRestPosition(vrm, hipsNode);
        hipsNode.position.set(
          rest[0] + hipsOffset[0],
          rest[1] + hipsOffset[1],
          rest[2] + hipsOffset[2],
        );
      } else {
        const rest = ensureHipsRestPosition(vrm, hipsNode);
        const isLocomotion = state === "walk" || state === "run";
        const motionEnvelope = smoothstep01(motionWeight);
        if (isLocomotion) {
          const pelvisBob = -Math.abs(Math.sin(stridePhase * 2)) * (state === "run" ? 0.035 : 0.02) * motionEnvelope;
          hipsNode.position.set(rest[0], rest[1] + pelvisBob, rest[2]);
        } else {
          hipsNode.position.set(rest[0], rest[1], rest[2]);
        }
      }
    }

    applyFootPlant(vrm, safeDelta, hipsOffset);
    // Đi: ghim cổ chân trụ xuống sàn đứng và neo ngang; dừng thì nhả dần trước khi dáng đứng neo lại.
    if (state === "idle") ranSinceIdle = false;
    else if (state === "run") ranSinceIdle = true;
    if (ranSinceIdle) walkFeet.unpin();
    if (footPlantEnabled()) walkFeet.apply(vrm.scene, humanoid, safeDelta, state === "walk" && !ranSinceIdle && clips.has("walk"), standingFeet.floorY);
    // Đứng hẳn (đã trộn xong từ đi/chạy/nhảy) mới neo chân.
    if (footPlantEnabled() && state === "idle" && (crossfade >= 1 || isGroundState(previousState))) {
      standingFeet.apply(vrm.scene, humanoid, safeDelta);
    } else {
      // Rời dáng đứng: nhả neo từ từ, nhả phắt thì gối gập cả chục độ trong một khung.
      standingFeet.release(vrm.scene, humanoid, safeDelta);
    }
  }

  function reset() {
    gestureArmFade = null;
    outgoingArmFadeS = null;
    outgoingArmWeight = 0;
    armFrom = null;
    outgoingHold = null;
    returnArms = null;
    released = null;
    state = "idle";
    previousState = "idle";
    crossfade = 1;
    clock = 0;
    gaitPhase = 0;
    prevGaitPhase = 0;
    locomotionAlpha = 1;
    stridePhase = 0;
    stateTime = 0;
    previousStateTime = 0;
    motionWeight = 1;
    drivenByFixedStep = false;
    strideScale = 1;
    prevBlendWeights = computeBlendspaceWeights(0);
    lastBlendWeights = computeBlendspaceWeights(0);
    shownBlend = 0;
    cadence = 1;
    movedSinceRender = false;
    settleTime = 0;
    gesture = null;
    gestureTime = 0;
    outgoingGesture = null;
    outgoingGestureTime = 0;
    outgoingGestureWeight = 0;
    outgoingGestureElapsed = 0;
    inspecting = false;
    thinking = false;
    thinkingWeight = 0;
    thinkingTime = 0;
    listening = false;
    listeningWeight = 0;
    listeningTime = 0;
    moodIdle = null;
    moodIdleTarget = null;
    moodIdleWeight = 0;
    moodIdleTime = 0;
    speaking = false;
    speakingWeight = 0;
    speakingTime = 0;
    walkFeet.reset();
    ranSinceIdle = false;
    footPlantIk.reset();
    standingFeet.reset();
    footPlantVrm = null;
    hipsRestPosition = null;
    lastApplied = {};
    upperBodyDrivenByClip = false;
    headDrivenByClip = false;
    lastAuxChannelsSample = null;
    lastActiveClipKey = "";
    clipChangeVersion = 0;
    activeTransientBones.clear();
  }

  return {
    setState,
    setMotionWeight,
    updateLocomotionStep,
    setLocomotionAlpha,
    setStrideScale,
    getStrideScale: () => strideScale,
    getMotionWeight: () => motionWeight,
    getStridePhase: () => stridePhase,
    getGaitPhase: () => gaitPhase,
    getRenderGaitPhase,
    getBlendspaceWeights: () => ({ ...lastBlendWeights }),
    getClipPhaseOffset: (s) => (s === "walk" ? walkPhaseOffset : runPhaseOffset),
    getThinkingWeight: () => smootherstep(thinkingWeight),
    getListeningWeight: () => smootherstep(listeningWeight),
    getSpeakingWeight: () => smootherstep(speakingWeight),
    get motionWeight() {
      return motionWeight;
    },
    get stridePhase() {
      return stridePhase;
    },
    get thinkingWeight() {
      return smootherstep(thinkingWeight);
    },
    get listeningWeight() {
      return smootherstep(listeningWeight);
    },
    get speakingWeight() {
      return smootherstep(speakingWeight);
    },
    getState: () => state,
    playGesture,
    releaseGesture,
    setGestureStyle,
    isGestureActive: () => gesture !== null,
    getActiveGesture: () => gesture,
    setInspecting: (active) => { inspecting = active; },
    setThinking,
    setListening,
    setIdleMood,
    setSpeaking,
    setArmRestPose,
    getArmRestPose: () => armRestPose,
    update,
    registerClip,
    hasClip: (s) => clips.has(s),
    isUpperBodyDrivenByClip: () => upperBodyDrivenByClip,
    isHeadDrivenByClip: () => headDrivenByClip,
    getActiveAuxChannelsSample: () => lastAuxChannelsSample,
    getClipChangeVersion: () => clipChangeVersion,
    debugPose: () => lastApplied,
    reset,
  };
}
