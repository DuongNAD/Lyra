/**
 * Lớp cảm xúc của avatar VRM: một cảm xúc tại một thời điểm, lên dần, giữ, rồi tự tắt.
 *
 * Trước đây worker gọi `expressionManager.setValue(expr, w)` một lần rồi bỏ đó, nên
 * mỗi lần `TRIGGER_MOTION` lại cộng thêm một biểu cảm và không cái nào về 0. Lớp này
 * giữ trọng số hiện tại của từng cảm xúc và ghi lại mỗi frame cho tới khi nó về 0,
 * rồi ghi 0 đúng một lần và thôi chạm vào biểu cảm đó — để vi biểu cảm, barge-in và
 * face tracking vẫn dùng chung các tên `happy`/`surprised`… như cũ.
 *
 * Dùng chung cho `workers/avatarWorker.ts` và bản dự phòng `composables/use3DModel.ts`.
 * Không phụ thuộc three.js: chỉ cần một `sink` có `setValue(name, weight)`.
 */

export const EMOTION_EXPRESSIONS = ['happy', 'sad', 'angry', 'surprised', 'relaxed'] as const;
export type EmotionExpression = (typeof EMOTION_EXPRESSIONS)[number];

/** 3 mức cường độ biểu cảm theo sắc thái câu nói (`KA17`). */
export const EMOTION_INTENSITY_LEVELS = ['mild', 'normal', 'strong'] as const;
export type EmotionIntensityLevel = (typeof EMOTION_INTENSITY_LEVELS)[number];

/** Cường độ mặc định khi LLM chèn thẻ cảm xúc (tương đương mức `normal`). */
export const DEFAULT_EMOTION_INTENSITY = 0.7;
/** Bảng cường độ chuẩn cho 3 mức khi không nói (nhẹ / vừa / mạnh). */
export const EMOTION_INTENSITY_BY_LEVEL: Readonly<Record<EmotionIntensityLevel, number>> =
  Object.freeze({
    mild: 0.42,
    normal: DEFAULT_EMOTION_INTENSITY,
    strong: 0.9,
  });
/** Thời gian giữ mặc định (giây), tính từ lúc đặt, gồm cả đoạn lên dần. */
export const DEFAULT_EMOTION_HOLD_S = 4;
/**
 * Trần cường độ khi avatar đang nói. Preset cảm xúc VRM thường đặt
 * `overrideMouth: "blend"`, tức khẩu hình bị nhân với (1 − trọng số cảm xúc):
 * happy 0,7 thì miệng chỉ còn mở 30 %. Giữ ≤ 0,45 để khẩu hình còn ≥ 55 %.
 */
export const SPEAKING_EMOTION_CAP = 0.45;

/**
 * Co tỉ lệ cường độ biểu cảm khi đang nói sao cho:
 * - Không vượt trần cứng `SPEAKING_EMOTION_CAP` (`0,45`, bảo toàn `>= 55%` biên độ khẩu hình `KA13`).
 * - Vẫn phân biệt rõ 3 mức `mild (0,21) < normal (0,35) < strong (0,45)` thay vì kẹp phẳng.
 */
export function scaleEmotionForSpeaking(intensity: number): number {
  const safe = clamp01(intensity);
  const scaled = safe * (SPEAKING_EMOTION_CAP / EMOTION_INTENSITY_BY_LEVEL.strong);
  return Math.min(SPEAKING_EMOTION_CAP, scaled);
}

/** Trả cường độ mục tiêu theo mức (`mild`/`normal`/`strong`) và trạng thái đang nói (`KA17`). */
export function resolveEmotionIntensity(
  level: EmotionIntensityLevel,
  speaking = false
): number {
  const base = EMOTION_INTENSITY_BY_LEVEL[level] ?? DEFAULT_EMOTION_INTENSITY;
  return speaking ? scaleEmotionForSpeaking(base) : base;
}

const RISE_TAU_S = 0.1;
const FALL_TAU_S = 0.3;
const SNAP_EPSILON = 0.002;
/** Đổi cảm xúc: mặt cũ rút nhanh cùng lúc tay cũ nhả, mặt mới chỉ lên khi mặt cũ đã dưới mức này. */
const SWITCH_TAU_S = 0.18;
const SWITCH_CLEAR = 0.12;

const emotionNames = new Set<string>(EMOTION_EXPRESSIONS);

export function isEmotionExpression(name: string): name is EmotionExpression {
  return emotionNames.has(name);
}

export interface ExpressionSink {
  setValue(name: string, weight: number): void;
}

export interface EmotionUpdateOptions {
  /** Không ghi gì (face tracking đang điều khiển mặt). Đồng hồ giữ vẫn chạy. */
  paused?: boolean;
  /** Avatar đang nói: hạ trần cường độ để khẩu hình còn đọc được. */
  speaking?: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export class EmotionLayer {
  private readonly weights = new Map<EmotionExpression, number>();
  /** Biểu cảm đã ghi khác 0 ở frame trước — cần một lần ghi 0 khi tắt. */
  private readonly written = new Set<EmotionExpression>();
  private target: EmotionExpression | null = null;
  private targetWeight = 0;
  private holdRemaining = 0;
  private sustained = false;
  private deferRemaining = 0;

  /**
   * Hiện `emotion` (lên dần, giữ `holdSeconds`, rồi tắt dần). `neutral` tắt dần
   * cảm xúc đang hiện. Đổi sang cảm xúc khác thì mặt cũ rút trước rồi mặt mới mới lên.
   * Trả `false` nếu tên không phải cảm xúc đã biết.
   */
  set(
    emotion: string,
    intensity: number = DEFAULT_EMOTION_INTENSITY,
    holdSeconds: number = DEFAULT_EMOTION_HOLD_S
  ): boolean {
    if (emotion === 'neutral') {
      this.release();
      return true;
    }
    if (!isEmotionExpression(emotion)) return false;
    this.target = emotion;
    this.targetWeight = clamp01(intensity);
    this.holdRemaining = Math.max(0, Number.isFinite(holdSeconds) ? holdSeconds : 0);
    this.sustained = true;
    return true;
  }

  /**
   * Phản ứng ngắn (bấm vào avatar, bắt đầu nghĩ). Bị bỏ qua khi một cảm xúc do
   * `set()` đặt vẫn còn trong thời gian giữ, để không đè lên cảm xúc LLM chọn.
   */
  pulse(emotion: string, intensity: number, holdSeconds: number): boolean {
    if (this.sustained && this.holdRemaining > 0) return false;
    if (!isEmotionExpression(emotion)) return false;
    this.target = emotion;
    this.targetWeight = clamp01(intensity);
    this.holdRemaining = Math.max(0, Number.isFinite(holdSeconds) ? holdSeconds : 0);
    this.sustained = false;
    return true;
  }

  /** Giữ mặt do `set()` đặt thêm ít nhất `seconds` (clip thân cùng cảm xúc còn chạy). */
  keepAlive(seconds: number): void {
    if (this.sustained && this.holdRemaining > 0) {
      this.holdRemaining = Math.max(this.holdRemaining, seconds);
    }
  }

  /** Chưa cho mặt mới lên trong `seconds` (cử chỉ đi cùng còn chờ tay cũ nhả). Mặt đang có giữ nguyên. */
  defer(seconds: number): void {
    this.deferRemaining = Math.max(this.deferRemaining, seconds);
  }

  /** Tắt dần cảm xúc đang hiện. */
  release(): void {
    this.holdRemaining = 0;
    this.targetWeight = 0;
    this.sustained = false;
  }

  /** Bỏ hết trạng thái ngay, không ghi gì (đổi mô hình, dispose). */
  reset(): void {
    this.weights.clear();
    this.written.clear();
    this.target = null;
    this.targetWeight = 0;
    this.holdRemaining = 0;
    this.sustained = false;
    this.deferRemaining = 0;
  }

  /** Còn cảm xúc đang lên, đang giữ hoặc đang tắt dần. */
  isActive(): boolean {
    return (this.target !== null && this.targetWeight > 0) || this.weights.size > 0;
  }

  /** Cảm xúc đang được đặt làm đích với cường độ trên `min`, không thì `null`. */
  getTarget(min = 0): EmotionExpression | null {
    return this.targetWeight > min ? this.target : null;
  }

  getWeight(name: string): number {
    return isEmotionExpression(name) ? (this.weights.get(name) ?? 0) : 0;
  }

  /** Đưa trọng số `name` tiến về `goal` một bước, trả trọng số mới. */
  private step(name: EmotionExpression, goal: number, dt: number, fallTau = FALL_TAU_S): number {
    const current = this.weights.get(name) ?? 0;
    if (current === 0 && goal === 0) return 0;
    const tau = goal > current ? RISE_TAU_S : fallTau;
    let next = current + (goal - current) * (1 - Math.exp(-dt / tau));
    if (Math.abs(next - goal) < SNAP_EPSILON) next = goal;
    if (next <= 0) {
      this.weights.delete(name);
      return 0;
    }
    this.weights.set(name, next);
    return next;
  }

  update(delta: number, sink: ExpressionSink | null, options: EmotionUpdateOptions = {}): void {
    const dt = Number.isFinite(delta) && delta > 0 ? delta : 0;

    if (this.holdRemaining > 0) {
      this.holdRemaining -= dt;
      if (this.holdRemaining <= 0) this.release();
    }

    const cap = options.speaking ? SPEAKING_EMOTION_CAP : 1;
    // Cảm xúc cũ tắt trước, cảm xúc đích lên sau: không lúc nào hai mặt trái nhau cùng rõ, và
    // tổng trọng số không quá 1 (preset cảm xúc thường dùng chung các shape key miệng/mí).
    const switching = this.target !== null && this.targetWeight > 0;
    let othersTotal = 0;
    let othersMax = 0;
    for (const name of EMOTION_EXPRESSIONS) {
      if (name === this.target) continue;
      const weight = this.step(name, 0, dt, switching ? SWITCH_TAU_S : FALL_TAU_S);
      othersTotal += weight;
      othersMax = Math.max(othersMax, weight);
    }
    const waiting = othersMax > SWITCH_CLEAR || this.deferRemaining > 0;
    this.deferRemaining = Math.max(0, this.deferRemaining - dt);
    if (this.target !== null) {
      const effectiveTarget = options.speaking
        ? scaleEmotionForSpeaking(this.targetWeight)
        : this.targetWeight;
      const goal = Math.min(
        effectiveTarget,
        cap,
        Math.max(0, 1 - othersTotal),
        waiting ? (this.weights.get(this.target) ?? 0) : 1,
      );
      this.step(this.target, goal, dt);
    }
    if (this.target !== null && this.targetWeight === 0 && !this.weights.has(this.target)) {
      this.target = null;
    }

    if (!sink) return;
    if (options.paused) {
      // Trả mặt cho face tracking: xoá một lần những gì lớp này đã ghi.
      for (const name of this.written) sink.setValue(name, 0);
      this.written.clear();
      return;
    }
    for (const [name, weight] of this.weights) {
      sink.setValue(name, weight);
      this.written.add(name);
    }
    for (const name of this.written) {
      if (!this.weights.has(name)) {
        sink.setValue(name, 0);
        this.written.delete(name);
      }
    }
  }
}

const CHEERFUL_FACE = ['happy', 'smile_soft', 'brow_happy', 'happy_eye'] as const;
const GLOOMY_FACE = ['sad', 'angry', 'brow_sad', 'brow_angry', 'sad_eye', 'sad_mouth', 'angry_eye'] as const;

/**
 * Chạy SAU mọi lớp ghi mặt (cảm xúc, clip, mày theo tâm trạng): mặt hợp cảm xúc mới bị giữ thấp
 * chừng nào mặt trái chiều của cảm xúc cũ còn rõ, nên không khung nào vừa cười vừa buồn.
 */
export function holdBackClashing(
  face: (ExpressionSink & { getValue?: (name: string) => number | null }) | null | undefined,
  emotion: EmotionExpression | null,
): void {
  if (!face?.getValue || (emotion !== 'happy' && emotion !== 'sad' && emotion !== 'angry')) return;
  const [next, old] = emotion === 'happy' ? [CHEERFUL_FACE, GLOOMY_FACE] : [GLOOMY_FACE, CHEERFUL_FACE];
  if (!old.some((name) => (face.getValue!(name) ?? 0) > SWITCH_CLEAR)) return;
  for (const name of next) {
    if ((face.getValue(name) ?? 0) > SWITCH_CLEAR) face.setValue(name, SWITCH_CLEAR);
  }
}

/** Thời gian mặt tâm trạng nhường cho trạng thái (và trở lại), giây. */
export const STATE_YIELD_S = 0.5;
/** Nét vui, buồn, giận, ngạc nhiên và các hình miệng mở: tắt khi Lyra đang nghe, nghĩ hay chờ xác nhận. */
export const STATE_YIELD_KEYS = [
  'happy', 'sad', 'angry', 'surprised', 'relaxed',
  'happy_mouth', 'happy_mouth_L', 'happy_mouth_R', 'happy_eye', 'blink_smile', 'brow_happy',
  'sad_mouth', 'sad_eye', 'brow_sad', 'angry_eye', 'brow_angry',
  'aa', 'ih', 'ou', 'ee', 'oh',
] as const;
/** Cười ngậm miệng là vẻ mặt nghỉ: chỉ hạ phần vượt quá mức nghỉ (`REST_FACE.smile_soft`). */
const YIELD_SMILE_SOFT_REST = 0.38;
/** Sau khi vào hoặc ra trạng thái, mặt đổi không quá một hết thang trong chừng này giây (clip đổi, mặt không giật). */
const YIELD_SLEW_S = 0.25;
/** Cửa sổ còn hãm sau lần vào hoặc ra: đủ để clip nghe, nghĩ tan xong. */
const YIELD_SETTLE_S = 1.2;
/** Khẩu hình không hãm: lời nói phải khớp ngay. */
const YIELD_SLEW_KEYS = [...STATE_YIELD_KEYS.filter((k) => !['aa', 'ih', 'ou', 'ee', 'oh'].includes(k)), 'smile_soft'];

export interface StateFaceTarget {
  getValue?(name: string): number | null | undefined;
  setValue(name: string, weight: number): void;
}

/**
 * Lớp cuối của mặt, chạy sau mọi lớp ghi biểu cảm: đang chú tâm (nghe, nghĩ, chờ xác nhận, không nói)
 * thì nét tâm trạng nhường hẳn trong {@link STATE_YIELD_S} giây và miệng khép. Tâm trạng không bị xoá:
 * hết trạng thái mà còn hạn thì mặt trở lại. `browRaise` là cái nhướng mày lúc vừa bắt đầu nghĩ.
 */
export class StateFaceYield {
  private level = 0;
  private raised = -1;
  private attentive = false;
  private settle = 0;
  private readonly shown = new Map<string, number>();

  update(delta: number, attentive: boolean, face: StateFaceTarget | null | undefined, browRaise = 0): void {
    const dt = Number.isFinite(delta) && delta > 0 ? delta : 0;
    const step = dt / STATE_YIELD_S;
    this.level = Math.min(1, Math.max(0, this.level + (attentive ? step : -step)));
    if (attentive !== this.attentive) {
      this.attentive = attentive;
      this.settle = YIELD_SETTLE_S;
    }
    if (!face?.getValue) return;
    const keep = 1 - this.level * this.level * (3 - 2 * this.level);
    if (keep < 1) {
      for (const name of STATE_YIELD_KEYS) {
        const value = face.getValue(name) ?? 0;
        if (value > 0) face.setValue(name, value * keep);
      }
      const smile = face.getValue('smile_soft') ?? 0;
      if (smile > YIELD_SMILE_SOFT_REST) {
        face.setValue('smile_soft', YIELD_SMILE_SOFT_REST + (smile - YIELD_SMILE_SOFT_REST) * keep);
      }
    }
    // Clip nghe, nghĩ giành hoặc trả một hình thì giá trị đổi cả nấc trong một khung: hãm lại.
    const slewing = this.settle > 0;
    this.settle = Math.max(0, this.settle - dt);
    const maxStep = dt / YIELD_SLEW_S;
    for (const name of YIELD_SLEW_KEYS) {
      const goal = face.getValue(name) ?? 0;
      const last = this.shown.get(name);
      const value = slewing && last !== undefined ? last + Math.min(maxStep, Math.max(-maxStep, goal - last)) : goal;
      if (value !== goal) face.setValue(name, value);
      this.shown.set(name, value);
    }
    // Không lớp nào ghi lại `brow_surprised` thì giá trị cũ là của chính lớp này, không tính làm nền.
    const current = face.getValue('brow_surprised') ?? 0;
    const base = Math.abs(current - this.raised) < 1e-6 ? 0 : current;
    const lift = browRaise > 0.005 ? browRaise : 0;
    if (lift > base) {
      face.setValue('brow_surprised', lift);
      this.raised = lift;
    } else {
      if (this.raised >= 0 && base !== current) face.setValue('brow_surprised', 0);
      this.raised = -1;
    }
  }
}
