/**
 * avatarGaze.ts — cách mắt cử động: mắt nhảy trước rồi giữ, đầu theo sau, mí trên theo hướng nhìn.
 * Góc tính bằng độ, theo quy ước của three-vrm: yaw dương = sang trái của nhân vật,
 * pitch dương = nhìn XUỐNG. (conversationalBehavior dùng pitch dương = lên, đổi dấu ở đây.)
 */
import type { VRM } from '@pixiv/three-vrm';
import type { ConversationalBehaviorSample } from './conversationalBehavior';
import { smootherstep } from './avatarMotionSoftener';

export const GAZE_CONFIG = {
  /** Thời lượng một cú nhảy mắt. */
  jumpS: 0.06,
  /** Đổi điểm nhìn nhỏ hơn mức này thì mắt giữ yên. */
  deadzoneDeg: 1.5,
  /** Đầu bù phần này khi nhìn theo con trỏ; hằng số thời gian 0,14 s → xong sau ~0,3 s. */
  headShare: 0.4,
  headTauS: 0.14,
  /** Face tracking giữ độ mượt cũ (lerp 1 - 0,001^dt). */
  trackingTauS: 0.145,
  eyeLimitDeg: 30,
  /** Model xương mắt thường khai inputMaxValue 90°, mắt gần như đứng im: 30° là hết biên độ model. */
  fullInputDeg: 30,
  blinkShiftDeg: 10,
  blinkShiftChance: 0.6,
  /** Mí trên hạ khi nhìn xuống (trọng số blink). */
  lidMax: 0.2,
  lidStartDeg: 3,
  lidFullDeg: 15,
  lidTauS: 0.05,
} as const;

const RAD2DEG = 180 / Math.PI;
const LOOK_NAMES = ['lookUp', 'lookDown', 'lookLeft', 'lookRight'] as const;

interface ApplierLike {
  expressions?: { getExpression?: (name: string) => { binds?: ArrayLike<unknown> } | null | undefined };
  humanoid?: { getRawBoneNode: (name: 'leftEye') => unknown };
  rangeMapHorizontalInner?: { inputMaxValue: number };
  rangeMapHorizontalOuter?: { inputMaxValue: number };
  rangeMapVerticalDown?: { inputMaxValue: number };
  rangeMapVerticalUp?: { inputMaxValue: number };
}

const applierOf = (vrm: VRM): ApplierLike | undefined => vrm.lookAt?.applier as unknown as ApplierLike | undefined;

const hasShape = (a: ApplierLike, name: string): boolean =>
  (a.expressions?.getExpression?.(name)?.binds?.length ?? 0) > 0;

/** Mắt có xoay được thật không. Applier biểu cảm mà preset look* rỗng thì không: đầu phải gánh hết. */
export function hasEyeGaze(vrm: VRM): boolean {
  const a = applierOf(vrm);
  if (!a) return false;
  if (a.expressions?.getExpression) return LOOK_NAMES.some((n) => hasShape(a, n));
  if (a.humanoid) return Boolean(a.humanoid.getRawBoneNode('leftEye'));
  return true;
}

/** Nới biên độ cho applier xương mắt; không vượt outputScale model đã khai nên không lộ thêm tròng trắng. */
export function tuneEyeRange(vrm: VRM): void {
  const a = applierOf(vrm);
  if (!a?.humanoid) return;
  for (const map of [a.rangeMapHorizontalInner, a.rangeMapHorizontalOuter, a.rangeMapVerticalDown, a.rangeMapVerticalUp]) {
    if (map) map.inputMaxValue = Math.min(map.inputMaxValue, GAZE_CONFIG.fullInputDeg);
  }
}

export interface GazeStepInput {
  /** Điểm nhìn tổng (mắt + đầu). */
  yawDeg: number;
  pitchDeg: number;
  /** Phần đầu/cổ đã quay sẵn (lớp hội thoại). */
  headYawDeg: number;
  headPitchDeg: number;
  /** Đầu tự bù theo điểm nhìn (con trỏ). */
  followHead: boolean;
  /** Face tracking: bám mượt như cũ, không nhảy. */
  tracking: boolean;
}

export interface GazeStepResult {
  /** Góc mắt trong hốc. */
  yawDeg: number;
  pitchDeg: number;
  /** Góc đầu/cổ cộng thêm do followHead. */
  headYawDeg: number;
  headPitchDeg: number;
  /** Vừa đổi điểm nhìn lớn: nên chớp. */
  blink: boolean;
}

export function createGazeController(rng: () => number = Math.random) {
  let from = { y: 0, p: 0 };
  let to = { y: 0, p: 0 };
  let cur = { y: 0, p: 0 };
  let head = { y: 0, p: 0 };
  let jumpT: number = GAZE_CONFIG.jumpS;
  let lidPitch = 0;

  return {
    step(dtS: number, input: GazeStepInput): GazeStepResult {
      const dt = Number.isFinite(dtS) && dtS > 0 ? Math.min(dtS, 0.25) : 0;
      let blink = false;
      const share = input.followHead ? GAZE_CONFIG.headShare : 0;
      const a = 1 - Math.exp(-dt / GAZE_CONFIG.headTauS);
      head = { y: head.y + (input.yawDeg * share - head.y) * a, p: head.p + (input.pitchDeg * share - head.p) * a };

      if (input.tracking) {
        const k = 1 - Math.exp(-dt / GAZE_CONFIG.trackingTauS);
        cur = { y: cur.y + (input.yawDeg - cur.y) * k, p: cur.p + (input.pitchDeg - cur.p) * k };
        to = from = cur;
        jumpT = GAZE_CONFIG.jumpS;
      } else {
        if (Math.hypot(input.yawDeg - to.y, input.pitchDeg - to.p) > GAZE_CONFIG.deadzoneDeg) {
          // Đang nhảy thì chỉ đổi đích, không khởi động lại (con trỏ chạy liên tục vẫn tới nơi).
          if (jumpT >= GAZE_CONFIG.jumpS) {
            from = cur;
            jumpT = 0;
            blink =
              Math.hypot(input.yawDeg - cur.y, input.pitchDeg - cur.p) > GAZE_CONFIG.blinkShiftDeg &&
              rng() < GAZE_CONFIG.blinkShiftChance;
          }
          to = { y: input.yawDeg, p: input.pitchDeg };
        }
        jumpT = Math.min(jumpT + dt, GAZE_CONFIG.jumpS);
        const s = smootherstep(jumpT / GAZE_CONFIG.jumpS);
        cur = { y: from.y + (to.y - from.y) * s, p: from.p + (to.p - from.p) * s };
      }

      const clamp = (v: number) => Math.max(-GAZE_CONFIG.eyeLimitDeg, Math.min(GAZE_CONFIG.eyeLimitDeg, v));
      const yawDeg = clamp(cur.y - head.y - input.headYawDeg);
      const pitchDeg = clamp(cur.p - head.p - input.headPitchDeg);
      lidPitch += (pitchDeg - lidPitch) * (1 - Math.exp(-dt / GAZE_CONFIG.lidTauS));
      return { yawDeg, pitchDeg, headYawDeg: head.y, headPitchDeg: head.p, blink };
    },
    /** Trọng số blink để mí trên hạ theo mắt; 0 khi model đã có hình lookDown riêng. */
    lidWeight(vrm: VRM | null | undefined): number {
      const a = vrm ? applierOf(vrm) : undefined;
      if (!a || hasShape(a, 'lookDown')) return 0;
      const t = (lidPitch - GAZE_CONFIG.lidStartDeg) / (GAZE_CONFIG.lidFullDeg - GAZE_CONFIG.lidStartDeg);
      return Math.max(0, Math.min(1, t)) * GAZE_CONFIG.lidMax;
    },
  };
}

export type GazeController = ReturnType<typeof createGazeController>;

export interface EngineGazeState {
  faceTracking: boolean;
  clipDrivesHead: boolean;
  behaviorDrivesTurn: boolean;
  externalTarget: boolean;
  /** Clip đang tự lái mắt: phần đầu và mí của lớp này nhả dần về 0. */
  clipOwnsEyes: boolean;
  targetYaw: number;
  targetPitch: number;
  sample: ConversationalBehaviorSample | null;
  /** Đang soi màn hình hoặc diễn cử chỉ: không cho đầu chạy theo. */
  headBusy: boolean;
}

/** Nối chung cho cả hai engine: chọn điểm nhìn theo thứ tự ưu tiên, nhảy mắt, cộng phần đầu theo sau. */
export function stepAvatarGaze(gaze: GazeController, vrm: VRM, dtS: number, s: EngineGazeState): GazeStepResult {
  tuneEyeRange(vrm);
  const yields = s.clipDrivesHead || s.clipOwnsEyes;
  let yawDeg = yields ? 0 : s.targetYaw;
  let pitchDeg = yields ? 0 : s.targetPitch;
  let headYawDeg = 0;
  let headPitchDeg = 0;
  const b = s.sample;
  if (!s.clipOwnsEyes && !s.faceTracking && b && b.authorityWeight > 0.01) {
    const idle = !s.behaviorDrivesTurn && !s.clipDrivesHead && !s.externalTarget;
    if (s.behaviorDrivesTurn || idle) {
      yawDeg = (idle ? s.targetYaw : 0) + b.gazeYawDeg;
      pitchDeg = (idle ? s.targetPitch : 0) - b.gazePitchDeg;
      headYawDeg = b.headYawRad * RAD2DEG;
      headPitchDeg = b.headPitchRad * RAD2DEG;
    }
  }
  const out = gaze.step(dtS, {
    yawDeg,
    pitchDeg,
    headYawDeg,
    headPitchDeg,
    tracking: s.faceTracking,
    followHead: !s.faceTracking && !yields && !s.behaviorDrivesTurn && s.externalTarget && !s.headBusy,
  });
  for (const [name, share] of [['head', 0.7], ['neck', 0.3]] as const) {
    const bone = vrm.humanoid?.getNormalizedBoneNode(name);
    if (bone?.rotation) {
      bone.rotation.y += (out.headYawDeg / RAD2DEG) * share;
      bone.rotation.x += (out.headPitchDeg / RAD2DEG) * share;
    }
  }
  return out;
}
