/**
 * avatarMotionSoftener.ts — Chuyển clip mềm (smootherstep) & lớp "sống" cộng thêm (K210)
 * ======================================================================================
 * Giải quyết cảm giác hoạt ảnh còn cứng nhắc ở phía app (song song với công cụ làm mềm
 * tệp VRMA `lam_tu_nhien.py`), gồm 2 phần tách gọn sẵn sàng nối vào `useAvatarAnimation.ts`
 * sau khi PR `#327` merge:
 *
 * 1. **Chuyển tiếp mềm (`smootherstep` bậc 5, liên tục C²):**
 *    - Thay nội suy tuyến tính `CROSSFADE_SECONDS = 0.28` bằng đường cong `6t⁵ − 15t⁴ + 10t³`
 *      (vận tốc và gia tốc đều bằng 0 tại hai đầu `t = 0` và `t = 1`).
 *    - Thời gian theo loại chuyển tiếp:
 *      - Cử chỉ vào (`gestureIn`): `0,35 s`
 *      - Cử chỉ ra (`gestureOut`): `0,50 s`
 *      - Đổi trạng thái (`stateChange`): `0,60 s`
 *
 * 2. **Lớp "sống" cộng thêm lên mọi clip (`createAvatarAliveLayer`):**
 *    - Thở: ngực `1°` (`~0,01745 rad`), chu kỳ `~4 s` (hít vào gọn hơn thở ra nhẹ).
 *    - Lắc lư rất nhẹ thân/đầu bằng nhiễu OpenSimplex tần thấp (`0,3–0,6°`).
 *    - Mắt liếc nhỏ (saccade) `1–3 s/lần` và mắt đi trước khi đầu quay `~80 ms`.
 *    - Chớp mắt ngẫu nhiên `2–6 s/lần`.
 *    - Tắt lớp này ở mọi xương đang có tiếp xúc (tay chạm cằm, tay chống hông, hoặc tập
 *      xương tuỳ chỉnh) để không làm trượt điểm chạm.
 *
 * Thuần toán học + `simplex2D`, không phụ thuộc DOM — chạy an toàn trong OffscreenCanvas Worker.
 */
import { createBoneFade } from './avatarBoneFade';
import { simplex2D } from './openSimplexNoise';

export type SoftenerEuler3 = readonly [number, number, number];

export const DEG_TO_RAD = Math.PI / 180;

// ═══════════════════════════════════════════════════════════════════════
//  1. Đường cong chuyển clip mềm (smootherstep C²) & thời gian theo loại
// ═══════════════════════════════════════════════════════════════════════

export type CrossfadeKind = 'gestureIn' | 'gestureOut' | 'stateChange';

/** Thời gian chuyển mượt chuẩn theo loại hoạt ảnh (giây). */
export const CROSSFADE_DURATION_S: Readonly<Record<CrossfadeKind, number>> = Object.freeze({
  gestureIn: 0.35,
  gestureOut: 0.5,
  stateChange: 0.6,
});

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function clampRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Đường cong `smootherstep` của Ken Perlin: `6t⁵ − 15t⁴ + 10t³`.
 * Bảo đảm `f(0) = 0`, `f(1) = 1`, `f'(0) = f'(1) = 0` và `f''(0) = f''(1) = 0`
 * (không giật vận tốc hay gia tốc khi bắt đầu và kết thúc chuyển clip).
 */
export function smootherstep(value: number): number {
  const t = clamp01(value);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Tính bao trọng số vào/ra mềm cho một cử chỉ có thời lượng `durationSeconds`.
 * Nếu cử chỉ ngắn hơn `fadeInS + fadeOutS`, tự co tỉ lệ hai đầu để không bao giờ nhảy bậc.
 */
export function evaluateGestureEnvelope(
  elapsedSeconds: number,
  durationSeconds: number,
  fadeInSeconds: number = CROSSFADE_DURATION_S.gestureIn,
  fadeOutSeconds: number = CROSSFADE_DURATION_S.gestureOut,
): number {
  if (
    !Number.isFinite(elapsedSeconds) ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    elapsedSeconds <= 0 ||
    elapsedSeconds >= durationSeconds
  ) {
    return 0;
  }

  const rawIn = Number.isFinite(fadeInSeconds) && fadeInSeconds > 0 ? fadeInSeconds : 0;
  const rawOut = Number.isFinite(fadeOutSeconds) && fadeOutSeconds > 0 ? fadeOutSeconds : 0;
  const sum = rawIn + rawOut;
  const scale = sum > durationSeconds && sum > 0 ? durationSeconds / sum : 1;
  const effIn = rawIn * scale;
  const effOut = rawOut * scale;

  if (effIn > 0 && elapsedSeconds < effIn) {
    return smootherstep(elapsedSeconds / effIn);
  }
  const remaining = durationSeconds - elapsedSeconds;
  if (effOut > 0 && remaining < effOut) {
    return smootherstep(remaining / effOut);
  }
  return 1;
}

export interface CrossfadeTracker {
  /** Bắt đầu một chuyển tiếp mới theo loại chuẩn hoặc thời lượng tuỳ chỉnh (giây). */
  start: (kindOrDuration?: CrossfadeKind | number) => void;
  /** Tiến đồng hồ chuyển tiếp thêm `deltaSeconds` giây và trả về trọng số `smootherstep ∈ [0, 1]`. */
  advance: (deltaSeconds: number) => number;
  /** Tiến độ tuyến tính thô trong `[0, 1]`. */
  getLinearProgress: () => number;
  /** Trọng số trộn đã uốn mềm bằng `smootherstep` trong `[0, 1]`. */
  getWeight: () => number;
  /** Thời lượng chuyển tiếp đang áp dụng (giây). */
  getDuration: () => number;
  /** `true` khi chuyển tiếp đang diễn ra (`linearProgress < 1`). */
  isActive: () => boolean;
  /** Đưa về trạng thái đã hoàn tất (`weight = 1`). */
  reset: () => void;
}

export function resolveCrossfadeDuration(kindOrDuration?: CrossfadeKind | number): number {
  if (typeof kindOrDuration === 'number') {
    return Number.isFinite(kindOrDuration) && kindOrDuration > 0
      ? kindOrDuration
      : CROSSFADE_DURATION_S.stateChange;
  }
  if (kindOrDuration && kindOrDuration in CROSSFADE_DURATION_S) {
    return CROSSFADE_DURATION_S[kindOrDuration];
  }
  return CROSSFADE_DURATION_S.stateChange;
}

/**
 * Bộ theo dõi crossfade dùng `smootherstep` thay thế cho biến tuyến tính `crossfade`
 * và `CROSSFADE_SECONDS = 0.28` trong `useAvatarAnimation.ts`.
 */
export function createCrossfadeTracker(
  initialDuration: CrossfadeKind | number = 'stateChange',
): CrossfadeTracker {
  let duration = resolveCrossfadeDuration(initialDuration);
  let elapsed = duration;

  function start(kindOrDuration: CrossfadeKind | number = 'stateChange'): void {
    duration = resolveCrossfadeDuration(kindOrDuration);
    elapsed = 0;
  }

  function advance(deltaSeconds: number): number {
    if (Number.isFinite(deltaSeconds) && deltaSeconds > 0 && elapsed < duration) {
      elapsed = Math.min(duration, elapsed + deltaSeconds);
    }
    return getWeight();
  }

  function getLinearProgress(): number {
    if (duration <= 0) return 1;
    return clamp01(elapsed / duration);
  }

  function getWeight(): number {
    return smootherstep(getLinearProgress());
  }

  function reset(): void {
    elapsed = duration;
  }

  return {
    start,
    advance,
    getLinearProgress,
    getWeight,
    getDuration: () => duration,
    isActive: () => elapsed < duration,
    reset,
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  2. Lớp "sống" cộng thêm lên mọi clip (thở, lắc lư, saccade, chớp mắt)
// ═══════════════════════════════════════════════════════════════════════

/** Biên độ thở của ngực (độ) và chu kỳ thở chuẩn (giây). */
export const BREATH_CHEST_AMPLITUDE_DEG = 1.0;
export const BREATH_PERIOD_S = 4.0;

/** Giới hạn biên độ lắc lư nhiễu tần thấp của thân và đầu (độ). */
export const SWAY_MIN_DEG = 0.3;
export const SWAY_MAX_DEG = 0.6;

/** Chu kỳ mắt liếc nhỏ (saccade) và độ trễ đầu đi sau mắt (giây). */
export const SACCADE_MIN_INTERVAL_S = 1.0;
export const SACCADE_MAX_INTERVAL_S = 3.0;
export const SACCADE_JUMP_DURATION_S = 0.035;
export const EYE_LEAD_HEAD_S = 0.08;
export const HEAD_FOLLOW_DURATION_S = 0.36;
export const EYE_TURN_DURATION_S = 0.07;

/** Chu kỳ chớp mắt ngẫu nhiên và thời lượng một nhịp chớp (giây). */
export const BLINK_MIN_INTERVAL_S = 2.0;
export const BLINK_MAX_INTERVAL_S = 6.0;
export const BLINK_CLOSE_S = 0.055;
export const BLINK_HOLD_S = 0.02;
export const BLINK_OPEN_S = 0.11;
export const BLINK_TOTAL_S = BLINK_CLOSE_S + BLINK_HOLD_S + BLINK_OPEN_S;

export type ContactMaskPreset = 'none' | 'chin' | 'hips';

/**
 * Các tập xương tiếp xúc định sẵn cần tắt lớp "sống" để không làm trượt điểm chạm:
 * - `chin` (ví dụ `thinking` — tay chống cằm, tay khoanh đỡ khuỷu): khoá chuỗi thân trên–đầu–tay.
 * - `hips` (ví dụ `hands_on_hips` — tay chống hông): khoá hông–lưng dưới–chuỗi tay, vẫn giữ thở ngực trên & đầu nhẹ.
 */
export const CONTACT_BONE_PRESETS: Readonly<Record<ContactMaskPreset, readonly string[]>> =
  Object.freeze({
    none: [],
    chin: [
      'spine',
      'chest',
      'upperChest',
      'neck',
      'head',
      'leftShoulder',
      'rightShoulder',
      'leftUpperArm',
      'rightUpperArm',
      'leftLowerArm',
      'rightLowerArm',
      'leftHand',
      'rightHand',
    ],
    hips: [
      'hips',
      'spine',
      'leftShoulder',
      'rightShoulder',
      'leftUpperArm',
      'rightUpperArm',
      'leftLowerArm',
      'rightLowerArm',
      'leftHand',
      'rightHand',
    ],
  });

export interface AvatarAliveLayerOptions {
  /** Chu kỳ thở (giây), mặc định `4.0`. */
  breathPeriodSeconds?: number;
  /** Tổng biên độ thở của ngực (`chest + upperChest`, độ), mặc định `1.0°`. */
  breathChestDeg?: number;
  /** Biên độ lắc lư thân trên bằng nhiễu tần thấp (độ, kẹp trong `[0.3, 0.6]`), mặc định `0.42°`. */
  bodySwayDeg?: number;
  /** Biên độ lắc lư đầu/cổ bằng nhiễu tần thấp (độ, kẹp trong `[0.3, 0.6]`), mặc định `0.50°`. */
  headSwayDeg?: number;
  /** Độ trễ đầu quay sau mắt (giây), mặc định `0.08` (80 ms). */
  eyeLeadHeadSeconds?: number;
  /** Nguồn số ngẫu nhiên `[0, 1)` (truyền RNG giả định định cho Vitest/video). */
  rng?: () => number;
  /** Bộ lọc xương tiếp xúc ban đầu. */
  contactPreset?: ContactMaskPreset;
  /** Danh sách xương tiếp xúc bổ sung cần tắt hẳn cộng thêm. */
  contactBones?: Iterable<string>;
}

export interface AvatarAliveSample {
  /** Độ lệch góc Euler (rad) cộng thêm lên từng xương (bỏ qua mọi xương nằm trong danh sách tiếp xúc). */
  boneOffsets: Record<string, SoftenerEuler3>;
  /** Góc liếc ngang của mắt (rad, gồm cả saccade lẫn phần mắt đi trước đầu). */
  eyeYawRad: number;
  /** Góc liếc dọc của mắt (rad). */
  eyePitchRad: number;
  /** Góc quay đầu theo đích nhìn (rad, đã trễ `~80 ms` sau mắt). */
  headTurnYawRad: number;
  /** Góc ngẩng/cúi đầu theo đích nhìn (rad, đã trễ `~80 ms` sau mắt). */
  headTurnPitchRad: number;
  /** Trọng số chớp mắt trong `[0, 1]` (`0` khi `suppressBlink = true`). */
  blinkWeight: number;
  /** Pha thở chuẩn hoá `[0, 1]` để quan sát/kiểm thử. */
  breathPhase: number;
  /** `true` nếu đang ở giữa một nhịp saccade. */
  saccadeActive: boolean;
}

export interface AvatarAliveLayer {
  /** Tiến lớp "sống" thêm `deltaSeconds` giây và trả về các độ lệch cộng thêm của khung hiện tại. */
  update: (deltaSeconds: number, opts?: { suppressBlink?: boolean }) => AvatarAliveSample;
  /** Đặt đích quay đầu mới (rad) — mắt lập tức đi trước, đầu trễ `~80 ms` rồi mới xoay theo. */
  setHeadTurnTarget: (yawRad: number, pitchRad?: number) => void;
  /** Chọn preset khoá xương tiếp xúc (`none` | `chin` | `hips`). */
  setContactPreset: (preset: ContactMaskPreset) => void;
  /** Đặt danh sách xương tiếp xúc tuỳ chỉnh (cộng gộp với preset đang bật). */
  setContactBones: (bones: Iterable<string>) => void;
  /** Lấy tập xương đang bị tắt lớp "sống". */
  getMaskedBones: () => ReadonlySet<string>;
  /** Đưa trạng thái nội bộ về thời điểm `t = 0`. */
  reset: () => void;
}

/**
 * Tạo hàm sóng thở tự nhiên trong `[-1, 1]` với hít vào (~42% chu kỳ) gọn hơn thở ra (~58% chu kỳ),
 * liên tục mượt ở biên vòng lặp `phase = 0` và `phase = 1`.
 */
export function evaluateBreathWave(phase01: number): number {
  const p = ((phase01 % 1) + 1) % 1;
  const inhaleSplit = 0.42;
  if (p < inhaleSplit) {
    const u = p / inhaleSplit;
    return -Math.cos(Math.PI * u);
  }
  const u = (p - inhaleSplit) / (1 - inhaleSplit);
  return Math.cos(Math.PI * u);
}

/**
 * Đường cong chớp mắt trong `[0, 1]` từ thời gian đã trôi qua trong nhịp chớp (`0..BLINK_TOTAL_S`).
 */
export function evaluateBlinkEnvelope(elapsedInBlinkS: number): number {
  if (!Number.isFinite(elapsedInBlinkS) || elapsedInBlinkS <= 0 || elapsedInBlinkS >= BLINK_TOTAL_S) {
    return 0;
  }
  if (elapsedInBlinkS < BLINK_CLOSE_S) {
    const u = elapsedInBlinkS / BLINK_CLOSE_S;
    return u * (2 - u); // đóng mi nhanh, dịu ở đáy
  }
  if (elapsedInBlinkS < BLINK_CLOSE_S + BLINK_HOLD_S) {
    return 1;
  }
  const openElapsed = elapsedInBlinkS - BLINK_CLOSE_S - BLINK_HOLD_S;
  return 1 - smootherstep(openElapsed / BLINK_OPEN_S);
}

/**
 * Tạo thực thể lớp "sống" cộng thêm cho một nhân vật.
 */
export function createAvatarAliveLayer(options: AvatarAliveLayerOptions = {}): AvatarAliveLayer {
  const breathPeriod =
    options.breathPeriodSeconds !== undefined &&
    Number.isFinite(options.breathPeriodSeconds) &&
    options.breathPeriodSeconds >= 1.5
      ? options.breathPeriodSeconds
      : BREATH_PERIOD_S;
  const breathChestDeg = clampRange(
    options.breathChestDeg ?? BREATH_CHEST_AMPLITUDE_DEG,
    0,
    2.5,
  );
  const bodySwayDeg = clampRange(options.bodySwayDeg ?? 0.42, SWAY_MIN_DEG, SWAY_MAX_DEG);
  const headSwayDeg = clampRange(options.headSwayDeg ?? 0.5, SWAY_MIN_DEG, SWAY_MAX_DEG);
  const eyeLeadHeadS = clampRange(options.eyeLeadHeadSeconds ?? EYE_LEAD_HEAD_S, 0.02, 0.25);
  const rng = options.rng ?? (() => Math.random()); // NOSONAR

  const nextUnit = (): number => {
    const v = rng();
    if (!Number.isFinite(v)) return 0.5;
    return Math.min(0.999999, Math.max(0, v));
  };

  const drawSaccadeInterval = (): number =>
    SACCADE_MIN_INTERVAL_S + nextUnit() * (SACCADE_MAX_INTERVAL_S - SACCADE_MIN_INTERVAL_S);

  const drawBlinkInterval = (): number =>
    BLINK_MIN_INTERVAL_S + nextUnit() * (BLINK_MAX_INTERVAL_S - BLINK_MIN_INTERVAL_S);

  let preset: ContactMaskPreset = options.contactPreset ?? 'none';
  let customContactBones = new Set<string>(options.contactBones ?? []);
  let maskedBones = new Set<string>();
  const contactFade = createBoneFade();

  function rebuildMask(): void {
    maskedBones = new Set<string>([...CONTACT_BONE_PRESETS[preset], ...customContactBones]);
  }
  rebuildMask();

  let clock = 0;

  // Trạng thái saccade (1–3 s/lần)
  let saccadeTimer = drawSaccadeInterval();
  let saccadeElapsed = SACCADE_JUMP_DURATION_S;
  let saccadeStartYaw = 0;
  let saccadeStartPitch = 0;
  let saccadeTargetYaw = 0;
  let saccadeTargetPitch = 0;
  let saccadeCurYaw = 0;
  let saccadeCurPitch = 0;

  // Trạng thái mắt đi trước đầu (~80 ms)
  let headTurnTargetYaw = 0;
  let headTurnTargetPitch = 0;
  let headTurnStartYaw = 0;
  let headTurnStartPitch = 0;
  let headTurnCurYaw = 0;
  let headTurnCurPitch = 0;
  let headTurnElapsed = eyeLeadHeadS + HEAD_FOLLOW_DURATION_S;

  let eyeTurnStartYaw = 0;
  let eyeTurnStartPitch = 0;
  let eyeTurnCurYaw = 0;
  let eyeTurnCurPitch = 0;

  // Trạng thái chớp mắt (2–6 s/lần)
  let blinkTimer = drawBlinkInterval();
  let blinkElapsed = -1;

  function setHeadTurnTarget(yawRad: number, pitchRad = 0): void {
    const safeYaw = Number.isFinite(yawRad) ? clampRange(yawRad, -0.7, 0.7) : 0;
    const safePitch = Number.isFinite(pitchRad) ? clampRange(pitchRad, -0.45, 0.45) : 0;
    if (
      Math.abs(safeYaw - headTurnTargetYaw) < 1e-6 &&
      Math.abs(safePitch - headTurnTargetPitch) < 1e-6
    ) {
      return;
    }
    headTurnStartYaw = headTurnCurYaw;
    headTurnStartPitch = headTurnCurPitch;
    eyeTurnStartYaw = eyeTurnCurYaw;
    eyeTurnStartPitch = eyeTurnCurPitch;
    headTurnTargetYaw = safeYaw;
    headTurnTargetPitch = safePitch;
    headTurnElapsed = 0;
  }

  function reset(): void {
    contactFade.reset();
    clock = 0;
    saccadeTimer = drawSaccadeInterval();
    saccadeElapsed = SACCADE_JUMP_DURATION_S;
    saccadeStartYaw = 0;
    saccadeStartPitch = 0;
    saccadeTargetYaw = 0;
    saccadeTargetPitch = 0;
    saccadeCurYaw = 0;
    saccadeCurPitch = 0;

    headTurnTargetYaw = 0;
    headTurnTargetPitch = 0;
    headTurnStartYaw = 0;
    headTurnStartPitch = 0;
    headTurnCurYaw = 0;
    headTurnCurPitch = 0;
    headTurnElapsed = eyeLeadHeadS + HEAD_FOLLOW_DURATION_S;

    eyeTurnStartYaw = 0;
    eyeTurnStartPitch = 0;
    eyeTurnCurYaw = 0;
    eyeTurnCurPitch = 0;

    blinkTimer = drawBlinkInterval();
    blinkElapsed = -1;
  }

  function update(
    deltaSeconds: number,
    opts: { suppressBlink?: boolean } = {},
  ): AvatarAliveSample {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? Math.min(deltaSeconds, 0.1) : 0;
    clock += dt;

    // 1. Nhịp thở (ngực 1°, chu kỳ ~4 s)
    const breathPhase = (clock / breathPeriod) % 1;
    const breathWave = evaluateBreathWave(breathPhase); // [-1, 1]
    // Nửa biên độ peak-to-peak 1° (0 → 1° khi hít vào, tức biên độ 0.5° quanh tâm hoặc 0..+1° từ trạng thái thở ra)
    const breathAmount01 = (breathWave + 1) * 0.5; // [0, 1]
    const totalBreathRad = breathChestDeg * DEG_TO_RAD * breathAmount01;

    // 2. Lắc lư rất nhẹ thân/đầu bằng nhiễu OpenSimplex tần thấp (0,3–0,6°), uốn mềm bằng tanh để không bẹt đỉnh
    const softNoise = (x: number, y: number): number => Math.tanh(simplex2D(x, y) * 0.85);
    const bodySwayRad = bodySwayDeg * DEG_TO_RAD;
    const headSwayRad = headSwayDeg * DEG_TO_RAD;
    const spineRoll = softNoise(clock * 0.19, 1.37) * bodySwayRad;
    const spinePitch = softNoise(clock * 0.14, 4.91) * bodySwayRad * 0.65;
    const spineYaw = softNoise(clock * 0.11, 8.23) * bodySwayRad * 0.55;

    const headNoiseYaw = softNoise(clock * 0.23, 13.7) * headSwayRad;
    const headNoisePitch = softNoise(clock * 0.17, 19.4) * headSwayRad * 0.7;
    const headNoiseRoll = softNoise(clock * 0.21, 27.1) * headSwayRad * 0.6;

    // 3. Mắt liếc nhỏ (saccade) 1–3 s/lần
    saccadeTimer -= dt;
    if (saccadeTimer <= 0) {
      saccadeTimer = drawSaccadeInterval();
      saccadeStartYaw = saccadeCurYaw;
      saccadeStartPitch = saccadeCurPitch;
      const angle = nextUnit() * Math.PI * 2;
      const radiusDeg = 0.6 + nextUnit() * 2.4; // 0.6°..3.0° liếc nhẹ tự nhiên
      saccadeTargetYaw = Math.cos(angle) * radiusDeg * DEG_TO_RAD;
      saccadeTargetPitch = Math.sin(angle) * radiusDeg * 0.55 * DEG_TO_RAD;
      saccadeElapsed = 0;
    }

    let saccadeActive = false;
    if (saccadeElapsed < SACCADE_JUMP_DURATION_S) {
      saccadeElapsed = Math.min(SACCADE_JUMP_DURATION_S, saccadeElapsed + dt);
      const w = smootherstep(saccadeElapsed / SACCADE_JUMP_DURATION_S);
      saccadeCurYaw = saccadeStartYaw + (saccadeTargetYaw - saccadeStartYaw) * w;
      saccadeCurPitch = saccadeStartPitch + (saccadeTargetPitch - saccadeStartPitch) * w;
      saccadeActive = saccadeElapsed < SACCADE_JUMP_DURATION_S;
    } else {
      // Trôi hồi nhẹ rất chậm về vùng nhìn trung tâm
      const decay = Math.exp(-dt * 0.55);
      saccadeCurYaw *= decay;
      saccadeCurPitch *= decay;
    }

    // 4. Mắt đi trước khi đầu quay ~80 ms (VOR: khi đầu xoay tới đích, góc mắt lùi bù tương ứng)
    headTurnElapsed += dt;
    const eyeTurnW = smootherstep(headTurnElapsed / EYE_TURN_DURATION_S);
    const totalGazeYaw = eyeTurnStartYaw + (headTurnTargetYaw - eyeTurnStartYaw) * eyeTurnW;
    const totalGazePitch = eyeTurnStartPitch + (headTurnTargetPitch - eyeTurnStartPitch) * eyeTurnW;

    if (headTurnElapsed > eyeLeadHeadS) {
      const headFollowW = smootherstep((headTurnElapsed - eyeLeadHeadS) / HEAD_FOLLOW_DURATION_S);
      headTurnCurYaw = headTurnStartYaw + (headTurnTargetYaw - headTurnStartYaw) * headFollowW;
      headTurnCurPitch =
        headTurnStartPitch + (headTurnTargetPitch - headTurnStartPitch) * headFollowW;
    } else {
      headTurnCurYaw = headTurnStartYaw;
      headTurnCurPitch = headTurnStartPitch;
    }

    // Phần lệch mắt so với hướng đầu hiện tại (mắt đi trước đầu trong 80 ms đầu, rồi hoà êm khi đầu đuổi kịp)
    eyeTurnCurYaw = totalGazeYaw;
    eyeTurnCurPitch = totalGazePitch;
    const eyeLeadDeltaYaw = clampRange(totalGazeYaw - headTurnCurYaw, -0.35, 0.35);
    const eyeLeadDeltaPitch = clampRange(totalGazePitch - headTurnCurPitch, -0.25, 0.25);

    // 5. Chớp mắt ngẫu nhiên 2–6 s/lần
    let blinkWeight = 0;
    if (opts.suppressBlink) {
      blinkElapsed = -1;
    } else {
      if (blinkElapsed >= 0) {
        blinkElapsed += dt;
        if (blinkElapsed >= BLINK_TOTAL_S) {
          blinkElapsed = -1;
          blinkTimer = drawBlinkInterval();
          blinkWeight = 0;
        } else {
          blinkWeight = evaluateBlinkEnvelope(blinkElapsed);
        }
      } else {
        blinkTimer -= dt;
        if (blinkTimer <= 0) {
          blinkElapsed = 0;
          blinkWeight = evaluateBlinkEnvelope(0);
        }
      }
    }

    // 6. Gom độ lệch xương, tôn trọng tuyệt đối mặt nạ xương tiếp xúc
    const boneOffsets: Record<string, SoftenerEuler3> = {};
    contactFade.step(dt, maskedBones);
    const addBone = (bone: string, x: number, y: number, z: number) => {
      const w = contactFade.weight(bone);
      const [rx, ry, rz] = [x * w, y * w, z * w];
      if (Math.abs(rx) < 1e-8 && Math.abs(ry) < 1e-8 && Math.abs(rz) < 1e-8) return;
      boneOffsets[bone] = [rx, ry, rz];
    };

    // Thân giữa lắc lư tần thấp
    addBone('spine', spinePitch, spineYaw, spineRoll);
    // Ngực mở nhẹ khi hít vào: chest (65%) + upperChest (35%) = tổng đúng breathChestDeg (1.0°)
    addBone('chest', -totalBreathRad * 0.65, 0, 0);
    addBone('upperChest', -totalBreathRad * 0.35, 0, 0);
    // Vai nhích rất nhẹ theo nhịp thở (~0,18°)
    const shoulderLift = totalBreathRad * 0.18;
    addBone('leftShoulder', 0, 0, shoulderLift);
    addBone('rightShoulder', 0, 0, -shoulderLift);
    // Cổ & đầu: cộng lắc lư tần thấp + phản bù thở rất nhỏ + quay đầu trễ 80 ms sau mắt
    addBone(
      'neck',
      headNoisePitch * 0.35 + headTurnCurPitch * 0.35,
      headNoiseYaw * 0.35 + headTurnCurYaw * 0.35,
      headNoiseRoll * 0.35,
    );
    addBone(
      'head',
      headNoisePitch * 0.65 + totalBreathRad * 0.15 + headTurnCurPitch * 0.65,
      headNoiseYaw * 0.65 + headTurnCurYaw * 0.65,
      headNoiseRoll * 0.65,
    );

    return {
      boneOffsets,
      eyeYawRad: eyeLeadDeltaYaw + saccadeCurYaw,
      eyePitchRad: eyeLeadDeltaPitch + saccadeCurPitch,
      headTurnYawRad: headTurnCurYaw,
      headTurnPitchRad: headTurnCurPitch,
      blinkWeight,
      breathPhase,
      saccadeActive,
    };
  }

  return {
    update,
    setHeadTurnTarget,
    setContactPreset(nextPreset: ContactMaskPreset) {
      preset = nextPreset;
      rebuildMask();
    },
    setContactBones(bones: Iterable<string>) {
      customContactBones = new Set<string>(bones);
      rebuildMask();
    },
    getMaskedBones: () => maskedBones,
    reset,
  };
}

/**
 * Cộng độ lệch từ lớp "sống" lên một `Pose` nền (từ clip VRMA hoặc tư thế thủ tục)
 * mà không làm thay đổi đối tượng đầu vào và không bao giờ đụng vào xương đã bị tắt.
 */
export function applyAliveOffsetsToPose(
  basePose: Readonly<Record<string, SoftenerEuler3 | undefined>>,
  sample: Pick<AvatarAliveSample, 'boneOffsets'>,
  extraContactBones?: ReadonlySet<string>,
): Record<string, SoftenerEuler3> {
  const result: Record<string, SoftenerEuler3> = {};
  for (const [bone, angles] of Object.entries(basePose)) {
    if (angles) {
      result[bone] = [angles[0], angles[1], angles[2]];
    }
  }
  for (const [bone, delta] of Object.entries(sample.boneOffsets)) {
    if (extraContactBones?.has(bone)) continue;
    const prev = result[bone];
    if (prev) {
      result[bone] = [prev[0] + delta[0], prev[1] + delta[1], prev[2] + delta[2]];
    } else {
      result[bone] = [delta[0], delta[1], delta[2]];
    }
  }
  return result;
}
