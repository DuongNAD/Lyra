/**
 * avatarIdleLifeLayer.ts — Lớp thở bổ trợ, đổi tư thế rời rạc & cử động vặt không lặp (KA6)
 * ==========================================================================================
 * Xây trực tiếp trên lớp "sống" K210 (`avatarMotionSoftener.ts`) và bộ 20 clip sống động K217
 * (`avatarAnimationRegistry.ts`), KHÔNG làm trùng nhịp thở ngực/vai của K210:
 *
 * 1. **Lớp thở cộng thêm lên clip đang phát (`evaluateFourPhaseBreathWave` + `resolveActiveClipBreathScale`):**
 *    - K210 (`createAvatarAliveLayer`) vẫn là nguồn duy nhất cho mở ngực/vai (`1°`, `~4 s`) và
 *      mặt nạ xương tiếp xúc (`chin`/`hips`).
 *    - KA6 giữ lớp thở cộng thêm khi clip đang phát ở tỉ lệ dịu (`0,65×` lúc đang phát clip,
 *      `1,0×` lúc đứng rảnh, `0,0×` trên xương tiếp xúc) và bù phản ngược rất nhỏ ở cổ (`neck.x`)
 *      để đầu không gật theo nhịp thở (ghi chú 04 §1, dòng 37, 56, 58).
 *
 * 2. **Đổi tư thế đứng rời rạc có giữ (`createPostureShiftController`):**
 *    - 6 tư thế đứng tương quan dọc chuỗi xương `hips → spine → chest → upperChest → shoulders → neck/head`
 *      kèm dịch ngang hông nhẹ `±1,2–1,5 cm` (TalkingHead §1, ghi chú 04 dòng 39–41, 54–55).
 *    - Khoảng giữ ngẫu nhiên `5,5–14,0 s` (trong dải `5–30 s` của TalkingHead, khởi đầu `neutral`
 *      tối thiểu `5,0 s`), chuyển tiếp C² bằng `smootherstep` dài `1,4–2,0 s` (ghi chú 04 dòng 108).
 *    - Không lặp cùng tư thế liền kề, luân phiên trái/phải tự nhiên, và nhường mượt về `0` khi có
 *      clip/cử chỉ/di chuyển/nói/theo dõi mặt để không bao giờ giẫm lên clip đang phát.
 *
 * 3. **Lịch cử động vặt không lặp (`createIdleFidgetScheduler`):**
 *    - Chọn từ 8 clip rảnh thích hợp trong bộ K207/K217 (`public/animations/lyra/`), dùng túi xáo trộn
 *      có trọng số (fidget đặc trưng như `hands_on_hips`/`sleepy`/`shrug`/`wave_small` có trọng số thấp
 *      hơn theo cảnh báo Avalanche ở ghi chú 04 dòng 34, 61) kết hợp cửa sổ cấm lặp `recentWindow = 3`.
 *    - Tuyệt đối không chen ngang khi đang có clip, cử chỉ, di chuyển, nghe, nghĩ, nói hay cảm xúc;
 *      trả `contactPreset` tương ứng (`chin`/`hips`) để K210 không làm trượt tay.
 *
 * Thuần toán học TS, không phụ thuộc DOM — chạy đồng nhất trong OffscreenCanvas Worker và `use3DModel`.
 */

import type { LyraClipKey } from './avatarAnimationRegistry';
import {
  BREATH_CHEST_AMPLITUDE_DEG,
  DEG_TO_RAD,
  smootherstep,
  type ContactMaskPreset,
  type SoftenerEuler3,
} from './avatarMotionSoftener';

// ═══════════════════════════════════════════════════════════════════════
//  1. Thông số gốc từ ghi chú 04 (`04_chuyen_dong_co_the.md`)
// ═══════════════════════════════════════════════════════════════════════

/** Chu kỳ thở 4 pha kiểu TalkingHead (1,2 s hít + 0,5 s giữ + 1,0 s thở ra + 1,5 s nghỉ = 4,2 s). */
export const FOUR_PHASE_BREATH_TIMING_S = Object.freeze({
  inhale: 1.2,
  hold: 0.5,
  exhale: 1.0,
  rest: 1.5,
  total: 4.2,
});

/** Hệ số co dịu lớp thở cộng thêm khi một clip/cử chỉ đang phát (không giẫm biên độ clip). */
export const ACTIVE_CLIP_BREATH_SCALE = 0.65;

/** Tỉ lệ bù phản ngược trên `neck.x` so với biên độ thở ngực để giữ ánh nhìn ổn định. */
export const NECK_BREATH_COUNTER_RATIO = 0.22;

/** Thời gian giữ & chuyển mượt đổi tư thế rời rạc (giây — ghi chú 04 §1 TalkingHead 5–30 s, 1–2 s). */
export const POSTURE_INITIAL_HOLD_MIN_S = 5.0;
export const POSTURE_INITIAL_HOLD_MAX_S = 9.0;
export const POSTURE_HOLD_MIN_S = 5.5;
export const POSTURE_HOLD_MAX_S = 14.0;
export const POSTURE_TRANSITION_MIN_S = 1.4;
export const POSTURE_TRANSITION_MAX_S = 2.0;

/** Thời gian nhường/hồi lớp đổi tư thế khi clip hoặc chuyển động chính chiếm quyền (giây). */
export const POSTURE_YIELD_OUT_S = 0.35;
export const POSTURE_YIELD_IN_S = 0.6;

/** Khoảng cách ngẫu nhiên giữa các cử động vặt lúc rảnh (giây — tránh vòng lặp nhận ra được trong 60 s). */
export const FIDGET_INITIAL_MIN_S = 8.0;
export const FIDGET_INITIAL_MAX_S = 14.0;
export const FIDGET_INTERVAL_MIN_S = 12.0;
export const FIDGET_INTERVAL_MAX_S = 24.0;
export const FIDGET_DEFAULT_RECENT_WINDOW = 3;

export type IdleLifeBoneName =
  | 'hips'
  | 'spine'
  | 'chest'
  | 'upperChest'
  | 'leftShoulder'
  | 'rightShoulder'
  | 'neck'
  | 'head';

export const IDLE_LIFE_BONES: readonly IdleLifeBoneName[] = Object.freeze([
  'hips',
  'spine',
  'chest',
  'upperChest',
  'leftShoulder',
  'rightShoulder',
  'neck',
  'head',
]);

export type PosturePresetId =
  | 'neutral'
  | 'weight_left'
  | 'weight_right'
  | 'relaxed_left'
  | 'relaxed_right'
  | 'attentive_poise';

export type PostureSide = 'center' | 'left' | 'right';

export interface PosturePreset {
  readonly id: PosturePresetId;
  readonly side: PostureSide;
  /** Dịch ngang hông (mét) để dồn trọng tâm thật trên chân trụ, không đung đưa quanh trục cứng. */
  readonly hipsOffsetX: number;
  /** Độ lệch Euler (rad) tương quan dọc chuỗi xương thân trên & đầu. */
  readonly bones: Readonly<Partial<Record<IdleLifeBoneName, SoftenerEuler3>>>;
}

/**
 * 6 tư thế đứng cân đối, biên độ nhỏ tự nhiên (mọi góc ≤ ~2°, hông dịch ≤ 1,5 cm)
 * để tạo cảm giác có trọng lượng mà không bao giờ gây xuyên tay/áo hay trượt chân.
 */
export const POSTURE_PRESETS: Readonly<Record<PosturePresetId, PosturePreset>> = Object.freeze({
  neutral: Object.freeze({
    id: 'neutral',
    side: 'center',
    hipsOffsetX: 0,
    bones: Object.freeze({}),
  }),
  weight_left: Object.freeze({
    id: 'weight_left',
    side: 'left',
    hipsOffsetX: -0.012,
    bones: Object.freeze({
      hips: [0.004, 0.024, 0.018] as const,
      spine: [0.008, -0.01, -0.014] as const,
      chest: [0.006, -0.008, -0.01] as const,
      upperChest: [0, -0.005, -0.006] as const,
      leftShoulder: [0, 0, -0.012] as const,
      rightShoulder: [0, 0, 0.018] as const,
      neck: [-0.005, 0.006, 0.008] as const,
      head: [-0.008, 0.011, 0.011] as const,
    }),
  }),
  weight_right: Object.freeze({
    id: 'weight_right',
    side: 'right',
    hipsOffsetX: 0.012,
    bones: Object.freeze({
      hips: [0.004, -0.024, -0.018] as const,
      spine: [0.008, 0.01, 0.014] as const,
      chest: [0.006, 0.008, 0.01] as const,
      upperChest: [0, 0.005, 0.006] as const,
      leftShoulder: [0, 0, -0.018] as const,
      rightShoulder: [0, 0, 0.012] as const,
      neck: [-0.005, -0.006, -0.008] as const,
      head: [-0.008, -0.011, -0.011] as const,
    }),
  }),
  relaxed_left: Object.freeze({
    id: 'relaxed_left',
    side: 'left',
    hipsOffsetX: -0.015,
    bones: Object.freeze({
      hips: [0.01, -0.03, 0.022] as const,
      spine: [0.012, 0.014, -0.016] as const,
      chest: [0.008, 0.01, -0.012] as const,
      upperChest: [0.004, 0.006, -0.006] as const,
      leftShoulder: [0.008, 0, -0.018] as const,
      rightShoulder: [-0.006, 0, 0.012] as const,
      neck: [-0.008, -0.008, 0.01] as const,
      head: [-0.01, -0.014, 0.014] as const,
    }),
  }),
  relaxed_right: Object.freeze({
    id: 'relaxed_right',
    side: 'right',
    hipsOffsetX: 0.015,
    bones: Object.freeze({
      hips: [0.01, 0.03, -0.022] as const,
      spine: [0.012, -0.014, 0.016] as const,
      chest: [0.008, -0.01, 0.012] as const,
      upperChest: [0.004, -0.006, 0.006] as const,
      leftShoulder: [-0.006, 0, -0.012] as const,
      rightShoulder: [0.008, 0, 0.018] as const,
      neck: [-0.008, 0.008, -0.01] as const,
      head: [-0.01, 0.014, -0.014] as const,
    }),
  }),
  attentive_poise: Object.freeze({
    id: 'attentive_poise',
    side: 'center',
    hipsOffsetX: 0,
    bones: Object.freeze({
      hips: [-0.008, 0, 0] as const,
      spine: [-0.012, 0, 0] as const,
      chest: [-0.01, 0, 0] as const,
      upperChest: [-0.006, 0, 0] as const,
      leftShoulder: [-0.006, 0, -0.008] as const,
      rightShoulder: [-0.006, 0, 0.008] as const,
      neck: [0.01, 0, 0] as const,
      head: [0.012, 0, 0] as const,
    }),
  }),
});

export const POSTURE_PRESET_IDS: readonly PosturePresetId[] = Object.freeze([
  'neutral',
  'weight_left',
  'weight_right',
  'relaxed_left',
  'relaxed_right',
  'attentive_poise',
]);

export interface IdleFidgetDefinition {
  readonly key: LyraClipKey;
  /** Trọng số trong túi xáo trộn (`2`: cử động nhỏ hàng ngày; `1`: đặc trưng/ít lặp hơn). */
  readonly weight: number;
  /** Gợi ý mặt nạ xương tiếp xúc K210 trong lúc clip này phát. */
  readonly contactPreset: ContactMaskPreset;
}

/**
 * Cử động vặt lúc rảnh (`public/animations/lyra/`): 5 biến thể đứng chờ cả người (trọng số cao) và 8 nhịp
 * nhỏ K207/K217.
 * Loại trừ các clip mang ngữ cảnh giao tiếp mạnh (`greet`, `explain`, `bow`, `shake_no`, `wave_bye`, `wave_hello`).
 */
export const KA6_IDLE_FIDGET_POOL: readonly IdleFidgetDefinition[] = Object.freeze([
  Object.freeze({ key: 'shift_weight', weight: 3, contactPreset: 'none' }),
  Object.freeze({ key: 'look_around', weight: 3, contactPreset: 'none' }),
  Object.freeze({ key: 'tuck_hair', weight: 2, contactPreset: 'chin' }),
  Object.freeze({ key: 'fix_sleeve', weight: 2, contactPreset: 'hips' }),
  Object.freeze({ key: 'small_stretch', weight: 1, contactPreset: 'none' }),
  Object.freeze({ key: 'tilt_curious', weight: 2, contactPreset: 'none' }),
  Object.freeze({ key: 'nod_small', weight: 2, contactPreset: 'none' }),
  Object.freeze({ key: 'think_curious', weight: 2, contactPreset: 'chin' }),
  Object.freeze({ key: 'shy', weight: 2, contactPreset: 'none' }),
  Object.freeze({ key: 'hands_on_hips', weight: 1, contactPreset: 'hips' }),
  Object.freeze({ key: 'sleepy', weight: 1, contactPreset: 'none' }),
  Object.freeze({ key: 'shrug', weight: 1, contactPreset: 'none' }),
  Object.freeze({ key: 'wave_small', weight: 1, contactPreset: 'none' }),
]);

const FIDGET_CONTACT_BY_KEY: Readonly<Partial<Record<string, ContactMaskPreset>>> = Object.freeze(
  Object.fromEntries(KA6_IDLE_FIDGET_POOL.map((d) => [d.key, d.contactPreset])),
);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function safeUnitRng(rng: () => number): number {
  const v = rng();
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(0.999999, Math.max(0, v));
}

function drawInRange(rng: () => number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + safeUnitRng(rng) * (hi - lo);
}

/**
 * Hàm sóng thở 4 pha trong `[0, 1]` theo thông số TalkingHead (ghi chú 04 §1):
 * hít `1,2 s` → giữ đỉnh `0,5 s` → thở ra `1,0 s` → nghỉ sau thở ra `1,5 s` (`4,2 s` / chu kỳ).
 */
export function evaluateFourPhaseBreathWave(phase01: number): number {
  if (!Number.isFinite(phase01)) return 0;
  const p = ((phase01 % 1) + 1) % 1;
  const { inhale, hold, exhale, total } = FOUR_PHASE_BREATH_TIMING_S;
  const inhaleEnd = inhale / total;
  const holdEnd = (inhale + hold) / total;
  const exhaleEnd = (inhale + hold + exhale) / total;

  if (p < inhaleEnd) {
    return smootherstep(p / inhaleEnd);
  }
  if (p < holdEnd) {
    return 1;
  }
  if (p < exhaleEnd) {
    return 1 - smootherstep((p - holdEnd) / (exhaleEnd - holdEnd));
  }
  return 0;
}

/**
 * Xác định mặt nạ xương tiếp xúc K210 tương ứng với cử chỉ/trạng thái hiện hành
 * để lớp thở và lớp đổi tư thế không làm trượt bàn tay đặt trên cằm hoặc hông.
 */
export function resolveIdleLifeContactPreset(
  thinkingWeight: number,
  activeGesture: string | null | undefined,
  manualPreset: ContactMaskPreset = 'none',
): ContactMaskPreset {
  if (Number.isFinite(thinkingWeight) && thinkingWeight > 0) {
    return 'chin';
  }
  if (activeGesture) {
    const mapped = FIDGET_CONTACT_BY_KEY[activeGesture];
    if (mapped && mapped !== 'none') {
      return mapped;
    }
    if (activeGesture === 'thinking') {
      return 'chin';
    }
  }
  return manualPreset;
}

/**
 * Phần góc quay đầu hội thoại còn được cộng khi cằm đang tì lên nắm tay (`preset` là `chin`).
 * Quay riêng đầu lúc này sẽ kéo cằm rời khỏi tay, nên hướng nhìn chuyển hết sang mắt.
 */
export function resolveContactHeadScale(preset: ContactMaskPreset, thinkingWeight: number): number {
  if (preset !== 'chin') return 1;
  return Number.isFinite(thinkingWeight) ? 1 - smootherstep(clamp01(thinkingWeight)) : 1;
}

// ═══════════════════════════════════════════════════════════════════════
//  2. Bộ điều khiển đổi tư thế rời rạc (`createPostureShiftController`)
// ═══════════════════════════════════════════════════════════════════════

export interface PostureShiftOptions {
  rng?: () => number;
  initialHoldMinS?: number;
  initialHoldMaxS?: number;
  holdMinS?: number;
  holdMaxS?: number;
  transitionMinS?: number;
  transitionMaxS?: number;
}

export interface PostureShiftUpdateInput {
  /** `true` khi nhân vật đang rảnh (idle, không di chuyển/nói/clip/theo dõi mặt). */
  isCalmIdle: boolean;
  /** `true` khi đang có clip hoặc cử chỉ thân trên/toàn thân hoạt động. */
  isClipPlaying: boolean;
  /** `true` khi đầu/cổ đang bị face tracking hoặc clip đầu chi phối. */
  isHeadDrivenByClip: boolean;
  /** Tập xương tiếp xúc K210 cần khoá = 0. */
  maskedBones?: ReadonlySet<string>;
}

export interface PostureShiftSample {
  readonly currentPreset: PosturePresetId;
  readonly targetPreset: PosturePresetId;
  readonly isTransitioning: boolean;
  /** Hệ số nhường clip/chuyển động trong `[0, 1]` (`0` = đã nhường hẳn, `1` = rảnh toàn phần). */
  readonly activeWeight: number;
  readonly hipsOffsetX: number;
  readonly boneOffsets: Partial<Record<IdleLifeBoneName, SoftenerEuler3>>;
  /** Tổng số lần chuyển tư thế đã bắt đầu (dùng để kiểm chứng). */
  readonly shiftCount: number;
}

export interface PostureShiftController {
  update: (deltaSeconds: number, input: PostureShiftUpdateInput) => PostureShiftSample;
  reset: () => void;
  getCurrentPreset: () => PosturePresetId;
}

export function createPostureShiftController(
  options: PostureShiftOptions = {},
): PostureShiftController {
  const rng = options.rng ?? (() => Math.random()); // NOSONAR
  const initialHoldMinS = options.initialHoldMinS ?? POSTURE_INITIAL_HOLD_MIN_S;
  const initialHoldMaxS = options.initialHoldMaxS ?? POSTURE_INITIAL_HOLD_MAX_S;
  const holdMinS = options.holdMinS ?? POSTURE_HOLD_MIN_S;
  const holdMaxS = options.holdMaxS ?? POSTURE_HOLD_MAX_S;
  const transitionMinS = options.transitionMinS ?? POSTURE_TRANSITION_MIN_S;
  const transitionMaxS = options.transitionMaxS ?? POSTURE_TRANSITION_MAX_S;

  let fromPreset: PosturePresetId = 'neutral';
  let toPreset: PosturePresetId = 'neutral';
  let holdRemainingS = drawInRange(rng, initialHoldMinS, initialHoldMaxS);
  let transitionDurationS = drawInRange(rng, transitionMinS, transitionMaxS);
  let transitionElapsedS = transitionDurationS; // bắt đầu ở trạng thái đứng giữ ổn định
  let yieldLinear = 1;
  let shiftCount = 0;

  function pickNextPreset(current: PosturePresetId): PosturePresetId {
    const curSide = POSTURE_PRESETS[current].side;
    // Không lặp cùng tư thế; nếu đang lệch trái/phải thì ưu tiên đổi sang bên đối diện hoặc trung tâm.
    const candidates = POSTURE_PRESET_IDS.filter((id) => {
      if (id === current) return false;
      if (curSide !== 'center' && POSTURE_PRESETS[id].side === curSide) return false;
      return true;
    });
    const pool = candidates.length > 0 ? candidates : POSTURE_PRESET_IDS.filter((id) => id !== current);
    const idx = Math.floor(safeUnitRng(rng) * pool.length);
    return pool[idx] ?? 'neutral';
  }

  function reset(): void {
    fromPreset = 'neutral';
    toPreset = 'neutral';
    holdRemainingS = drawInRange(rng, initialHoldMinS, initialHoldMaxS);
    transitionDurationS = drawInRange(rng, transitionMinS, transitionMaxS);
    transitionElapsedS = transitionDurationS;
    yieldLinear = 1;
    shiftCount = 0;
  }

  function update(deltaSeconds: number, input: PostureShiftUpdateInput): PostureShiftSample {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? Math.min(deltaSeconds, 0.1) : 0;
    const allowPosture = input.isCalmIdle && !input.isClipPlaying;

    if (allowPosture) {
      yieldLinear = Math.min(1, yieldLinear + dt / POSTURE_YIELD_IN_S);
    } else {
      yieldLinear = Math.max(0, yieldLinear - dt / POSTURE_YIELD_OUT_S);
    }
    const activeWeight = smootherstep(yieldLinear);

    if (allowPosture && dt > 0) {
      if (transitionElapsedS < transitionDurationS) {
        transitionElapsedS = Math.min(transitionDurationS, transitionElapsedS + dt);
        if (transitionElapsedS >= transitionDurationS) {
          fromPreset = toPreset;
          holdRemainingS = drawInRange(rng, holdMinS, holdMaxS);
        }
      } else {
        holdRemainingS -= dt;
        if (holdRemainingS <= 0) {
          fromPreset = toPreset;
          toPreset = pickNextPreset(toPreset);
          transitionDurationS = drawInRange(rng, transitionMinS, transitionMaxS);
          transitionElapsedS = 0;
          shiftCount += 1;
        }
      }
    }

    const isTransitioning = transitionElapsedS < transitionDurationS;
    const blendW = isTransitioning && transitionDurationS > 0
      ? smootherstep(transitionElapsedS / transitionDurationS)
      : 1;

    const pFrom = POSTURE_PRESETS[fromPreset];
    const pTo = POSTURE_PRESETS[toPreset];
    const masked = input.maskedBones;

    const hipsOffsetX =
      masked?.has('hips') || activeWeight <= 0
        ? 0
        : (pFrom.hipsOffsetX + (pTo.hipsOffsetX - pFrom.hipsOffsetX) * blendW) * activeWeight;

    const boneOffsets: Partial<Record<IdleLifeBoneName, SoftenerEuler3>> = {};
    if (activeWeight > 0) {
      for (const bone of IDLE_LIFE_BONES) {
        if (masked?.has(bone)) continue;
        if (input.isHeadDrivenByClip && (bone === 'neck' || bone === 'head')) continue;
        const a = pFrom.bones[bone];
        const b = pTo.bones[bone];
        if (!a && !b) continue;
        const ax = a?.[0] ?? 0;
        const ay = a?.[1] ?? 0;
        const az = a?.[2] ?? 0;
        const bx = b?.[0] ?? 0;
        const by = b?.[1] ?? 0;
        const bz = b?.[2] ?? 0;
        const rx = (ax + (bx - ax) * blendW) * activeWeight;
        const ry = (ay + (by - ay) * blendW) * activeWeight;
        const rz = (az + (bz - az) * blendW) * activeWeight;
        if (Math.abs(rx) > 1e-8 || Math.abs(ry) > 1e-8 || Math.abs(rz) > 1e-8) {
          boneOffsets[bone] = [rx, ry, rz];
        }
      }
    }

    return {
      currentPreset: isTransitioning ? fromPreset : toPreset,
      targetPreset: toPreset,
      isTransitioning,
      activeWeight,
      hipsOffsetX,
      boneOffsets,
      shiftCount,
    };
  }

  return {
    update,
    reset,
    getCurrentPreset: () => toPreset,
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  3. Bộ chọn cử động vặt không lặp (`createIdleFidgetScheduler`)
// ═══════════════════════════════════════════════════════════════════════

export interface IdleFidgetSchedulerOptions {
  rng?: () => number;
  pool?: readonly IdleFidgetDefinition[];
  /** Số lượt gần nhất tuyệt đối không được lặp lại (mặc định `3`). */
  recentWindow?: number;
  initialMinS?: number;
  initialMaxS?: number;
  intervalMinS?: number;
  intervalMaxS?: number;
}

export interface IdleFidgetScheduler {
  /** Chọn ngay cử động kế tiếp từ danh sách clip đang nạp, bảo đảm không lặp trong `recentWindow`. */
  pickNext: (availableClips: Iterable<LyraClipKey>) => LyraClipKey | null;
  /** Tiến đồng hồ chờ rảnh; trả khoá clip khi đến hạn & đủ điều kiện, ngược lại `null`. */
  update: (
    deltaSeconds: number,
    opts: { canTrigger: boolean; availableClips: Iterable<LyraClipKey> },
  ) => LyraClipKey | null;
  /** Gọi khi có tương tác/clip thật để đặt lại nhịp chờ, tránh fidget chen sát hội thoại. */
  notifyActivity: () => void;
  getRecentHistory: () => readonly LyraClipKey[];
  reset: () => void;
}

export function createIdleFidgetScheduler(
  options: IdleFidgetSchedulerOptions = {},
): IdleFidgetScheduler {
  const rng = options.rng ?? (() => Math.random()); // NOSONAR
  const pool = options.pool && options.pool.length > 0 ? options.pool : KA6_IDLE_FIDGET_POOL;
  const recentWindow =
    options.recentWindow !== undefined && Number.isFinite(options.recentWindow)
      ? Math.max(1, Math.floor(options.recentWindow))
      : FIDGET_DEFAULT_RECENT_WINDOW;
  const initialMinS = options.initialMinS ?? FIDGET_INITIAL_MIN_S;
  const initialMaxS = options.initialMaxS ?? FIDGET_INITIAL_MAX_S;
  const intervalMinS = options.intervalMinS ?? FIDGET_INTERVAL_MIN_S;
  const intervalMaxS = options.intervalMaxS ?? FIDGET_INTERVAL_MAX_S;

  let bag: LyraClipKey[] = [];
  let recentHistory: LyraClipKey[] = [];
  let countdownS = drawInRange(rng, initialMinS, initialMaxS);

  function buildShuffledWeightedBag(availableSet: ReadonlySet<LyraClipKey>): LyraClipKey[] {
    const items: LyraClipKey[] = [];
    for (const def of pool) {
      if (!availableSet.has(def.key)) continue;
      const copies = Math.max(1, Math.floor(def.weight));
      for (let i = 0; i < copies; i += 1) {
        items.push(def.key);
      }
    }
    // Fisher–Yates shuffle với RNG có thể gieo hạt
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(safeUnitRng(rng) * (i + 1));
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  function pickNext(availableClips: Iterable<LyraClipKey>): LyraClipKey | null {
    const availableSet = new Set<LyraClipKey>(availableClips);
    const uniqueEligible = pool.filter((d) => availableSet.has(d.key)).map((d) => d.key);
    if (uniqueEligible.length === 0) return null;

    const effectiveWindow = Math.min(recentWindow, Math.max(0, uniqueEligible.length - 1));
    const blocked = new Set<LyraClipKey>(
      effectiveWindow > 0 ? recentHistory.slice(-effectiveWindow) : [],
    );

    const findEligibleIndex = (list: readonly LyraClipKey[]): number =>
      list.findIndex((k) => availableSet.has(k) && !blocked.has(k));

    let idx = findEligibleIndex(bag);
    if (idx < 0) {
      bag = buildShuffledWeightedBag(availableSet);
      idx = findEligibleIndex(bag);
    }

    let chosen: LyraClipKey;
    if (idx >= 0) {
      chosen = bag.splice(idx, 1)[0];
    } else {
      // Dự phòng an toàn tuyệt đối nếu chỉ còn 1 clip duy nhất trong hệ thống
      chosen = uniqueEligible[0];
    }

    if (effectiveWindow > 0) {
      recentHistory.push(chosen);
      if (recentHistory.length > effectiveWindow) {
        recentHistory = recentHistory.slice(-effectiveWindow);
      }
    } else {
      recentHistory = [chosen];
    }
    return chosen;
  }

  function notifyActivity(): void {
    countdownS = drawInRange(rng, intervalMinS, intervalMaxS);
  }

  function reset(): void {
    bag = [];
    recentHistory = [];
    countdownS = drawInRange(rng, initialMinS, initialMaxS);
  }

  function update(
    deltaSeconds: number,
    opts: { canTrigger: boolean; availableClips: Iterable<LyraClipKey> },
  ): LyraClipKey | null {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? Math.min(deltaSeconds, 0.1) : 0;
    if (!opts.canTrigger || dt <= 0) {
      return null;
    }
    countdownS -= dt;
    if (countdownS > 0) {
      return null;
    }
    const picked = pickNext(opts.availableClips);
    countdownS = drawInRange(rng, intervalMinS, intervalMaxS);
    return picked;
  }

  return {
    pickNext,
    update,
    notifyActivity,
    getRecentHistory: () => [...recentHistory],
    reset,
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  4. Lớp tổng hợp KA6 chạy cùng K210 (`createAvatarIdleLifeLayer`)
// ═══════════════════════════════════════════════════════════════════════

export interface AvatarIdleLifeLayerOptions {
  rng?: () => number;
  posture?: PostureShiftOptions;
  fidget?: IdleFidgetSchedulerOptions;
  /** Tỉ lệ co lớp thở cộng thêm khi clip đang phát (`0..1`, mặc định `0.65`). */
  activeClipBreathScale?: number;
}

export interface AvatarIdleLifeUpdateInput {
  /** `true` khi nhân vật đứng yên rảnh rỗi (không di chuyển, không nói, không nghe/nghĩ/face-tracking/cảm xúc). */
  isCalmIdle: boolean;
  /** `true` khi đang có clip hoặc cử chỉ hoạt động. */
  isClipPlaying: boolean;
  /** `true` khi đầu/cổ đang thuộc quyền điều khiển của clip đầu hoặc face tracking. */
  isHeadDrivenByClip: boolean;
  /** Tập xương tiếp xúc hiện hành từ `aliveLayer.getMaskedBones()` (K210). */
  maskedBones?: ReadonlySet<string>;
  /** Danh sách clip rảnh K207/K217 đã nạp sẵn trong `animation`. */
  availableFidgets: Iterable<LyraClipKey>;
  /** Pha thở hiện hành `[0, 1]` từ K210 (nếu không truyền sẽ tự dùng chu kỳ 4 pha nội bộ). */
  breathPhase01?: number;
}

export interface AvatarIdleLifeSample {
  /** Hệ số nhân cho lớp thở K210 (`1,0` lúc rảnh, dịu dần về `0,65` khi đang phát clip). */
  readonly breathScale: number;
  /** Giá trị sóng thở 4 pha `[0, 1]` (TalkingHead 1,2 / 0,5 / 1,0 / 1,5 s). */
  readonly fourPhaseBreath01: number;
  /** Độ lệch cộng thêm (đổi tư thế rời rạc + bù phản ngược cổ theo nhịp thở), đã lọc xương tiếp xúc. */
  readonly boneOffsets: Partial<Record<IdleLifeBoneName, SoftenerEuler3>>;
  /** Dịch ngang hông (mét) của lớp đổi tư thế (bằng `0` khi có clip hoặc xương `hips` bị khoá). */
  readonly hipsOffsetX: number;
  /** Khoá clip fidget K207/K217 được kích hoạt ở khung này, hoặc `null`. */
  readonly triggeredFidget: LyraClipKey | null;
  readonly posture: PostureShiftSample;
}

export interface AvatarIdleLifeLayer {
  update: (deltaSeconds: number, input: AvatarIdleLifeUpdateInput) => AvatarIdleLifeSample;
  notifyActivity: () => void;
  getRecentFidgets: () => readonly LyraClipKey[];
  reset: () => void;
}

export function createAvatarIdleLifeLayer(
  options: AvatarIdleLifeLayerOptions = {},
): AvatarIdleLifeLayer {
  const rng = options.rng ?? (() => Math.random()); // NOSONAR
  const clipBreathScale = clamp01(options.activeClipBreathScale ?? ACTIVE_CLIP_BREATH_SCALE);
  const postureCtrl = createPostureShiftController({ rng, ...options.posture });
  const fidgetScheduler = createIdleFidgetScheduler({ rng, ...options.fidget });

  let breathClock = 0;
  let breathScaleLinear = 1; // 1 = rảnh (1.0×), 0 = đang phát clip (clipBreathScale)

  function reset(): void {
    breathClock = 0;
    breathScaleLinear = 1;
    postureCtrl.reset();
    fidgetScheduler.reset();
  }

  function update(
    deltaSeconds: number,
    input: AvatarIdleLifeUpdateInput,
  ): AvatarIdleLifeSample {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? Math.min(deltaSeconds, 0.1) : 0;
    breathClock += dt;

    // 1. Điều chỉnh mượt hệ số thở cộng thêm khi có/không có clip đang phát
    if (input.isClipPlaying) {
      breathScaleLinear = Math.max(0, breathScaleLinear - dt / POSTURE_YIELD_OUT_S);
    } else {
      breathScaleLinear = Math.min(1, breathScaleLinear + dt / POSTURE_YIELD_IN_S);
    }
    const breathScale =
      clipBreathScale + (1 - clipBreathScale) * smootherstep(breathScaleLinear);

    const fourPhaseBreath01 = evaluateFourPhaseBreathWave(
      input.breathPhase01 !== undefined
        ? input.breathPhase01
        : breathClock / FOUR_PHASE_BREATH_TIMING_S.total,
    );

    // 2. Đổi tư thế đứng rời rạc (nhường mượt khi có clip/di chuyển)
    const posture = postureCtrl.update(dt, {
      isCalmIdle: input.isCalmIdle,
      isClipPlaying: input.isClipPlaying,
      isHeadDrivenByClip: input.isHeadDrivenByClip,
      maskedBones: input.maskedBones,
    });

    // 3. Gom độ lệch xương: tư thế rời rạc + bù phản ngược cổ rất nhỏ theo nhịp thở 4 pha
    const boneOffsets: Partial<Record<IdleLifeBoneName, SoftenerEuler3>> = {
      ...posture.boneOffsets,
    };
    const neckMasked = Boolean(input.maskedBones?.has('neck'));
    if (!input.isHeadDrivenByClip && !neckMasked && fourPhaseBreath01 > 0 && breathScale > 0) {
      const neckCounterX =
        fourPhaseBreath01 *
        BREATH_CHEST_AMPLITUDE_DEG *
        DEG_TO_RAD *
        NECK_BREATH_COUNTER_RATIO *
        breathScale;
      if (Math.abs(neckCounterX) > 1e-8) {
        const cur = boneOffsets.neck ?? ([0, 0, 0] as const);
        boneOffsets.neck = [cur[0] + neckCounterX, cur[1], cur[2]];
      }
    }

    // 4. Lịch cử động vặt K207/K217 không lặp — tuyệt đối chỉ kích khi rảnh hoàn toàn
    const triggeredFidget = fidgetScheduler.update(dt, {
      canTrigger: input.isCalmIdle && !input.isClipPlaying,
      availableClips: input.availableFidgets,
    });

    return {
      breathScale,
      fourPhaseBreath01,
      boneOffsets,
      hipsOffsetX: posture.hipsOffsetX,
      triggeredFidget,
      posture,
    };
  }

  return {
    update,
    notifyActivity: () => fidgetScheduler.notifyActivity(),
    getRecentFidgets: () => fidgetScheduler.getRecentHistory(),
    reset,
  };
}
