/**
 * Tâm trạng của avatar: MỘT cảm xúc mà mặt, động tác và cử động vặt cùng phải theo.
 *
 * `EmotionLayer` chỉ lo trọng số khuôn mặt, `useAvatarAnimation` chỉ lo thân; lớp này là chỗ
 * cả hai hỏi nhau để không còn cảnh mặt buồn mà tay vẫy vui. Không phụ thuộc three.js,
 * dùng chung cho `workers/avatarWorker.ts` và `composables/use3DModel.ts`.
 */
import type { GestureName } from '../composables/useAvatarAnimation';
import {
  DEFAULT_EMOTION_HOLD_S,
  isEmotionExpression,
  type EmotionExpression,
} from './avatarEmotionLayer';

/** Sau khi mặt tắt, cảm xúc vẫn còn "dư âm" chừng này giây. */
export const MOOD_AFTERGLOW_S = 12;
/** Mỗi khung giữ mặt thêm chừng này khi clip thân cùng cảm xúc còn chạy. */
const KEEP_ALIVE_S = 0.25;

/** `clap`, `dance_sway`, `cheer` là clip vui chưa có khoá trong registry nhưng vẫn gọi được theo tên. */
export type MoodGesture = GestureName | 'jump' | 'clap' | 'dance_sway' | 'cheer' | 'jump_small';
type MoodRules = Readonly<Partial<Record<MoodGesture, GestureName | null>>>;

/** Nhóm động tác vui: khi buồn/giận thì đổi sang bản nhẹ hoặc bỏ (`wave_bye` chỉ buồn mới đổi). */
const NO_CHEER: MoodRules = {
  wave: 'nod_small',
  wave_hello: 'nod_small',
  wave_small: 'nod_small',
  greet: 'nod_small',
  nod_eager: 'nod_small',
  done: 'nod_small',
  happy: null,
  laugh: null,
  clap: null,
  cheer: null,
  dance_sway: null,
  jump_small: null,
  idle_happy: null,
  fidget_music: null,
  fidget_music_neck: null,
  fidget_hum: null,
  fidget_butterfly: null,
  fidget_sway: null,
  fidget_toe_tap: null,
  jump: null,
  hands_on_hips: null,
  shrug: null,
  chuckle: null,
  rain_catch: null,
  startle: null,
  welcome_back: 'nod_small',
  wave_soft: 'nod_small',
};

/**
 * Luật theo cảm xúc: tên không có trong bảng thì được chạy; `null` = bỏ; tên khác = thay.
 * Không đưa vào đây các clip trạng thái hệ thống (`sleep_in`, `wake_up`, `listen`,
 * `listen_nod`, `talk_idle`, `thinking`, `idle_breathe`, `shake`, `shake_no`).
 */
export const MOOD_GESTURE_RULES: Readonly<Record<EmotionExpression, MoodRules>> = {
  sad: {
    ...NO_CHEER,
    // Buồn thì không vẫy, cả bản nhẹ: mặt buồn mà tay vẫy là hai cảm xúc trái nhau.
    wave: null,
    wave_hello: null,
    wave_small: null,
    greet: null,
    wave_soft: null,
    welcome_back: null,
    wave_bye: 'nod_small',
  },
  // Khoanh tay chính là động tác của giận nên không bị chặn.
  angry: {
    ...NO_CHEER,
    hands_on_hips: 'hands_on_hips',
    shy: null,
    sleepy: null,
    tuck_hair: null,
    small_stretch: null,
    console: null,
    relief: null,
    startle: null,
  },
  happy: {
    sad_comfort: null,
    sleepy: null,
    hands_on_hips: null,
    shrug: null,
    console: null,
    yawn: null,
  },
  surprised: { sleepy: null, sad_comfort: null, yawn: null, relief: null, small_stretch: null },
  relaxed: { surprised_react: null, hands_on_hips: null, jump: null, fan_hot: null, startle: null },
};

/** Clip thân mang cảm xúc nào — mặt được giữ chừng nào clip đó còn chạy. */
const GESTURE_EMOTION: Readonly<Partial<Record<GestureName, EmotionExpression>>> = {
  happy: 'happy',
  laugh: 'happy',
  done: 'happy',
  sad_comfort: 'sad',
  apologize: 'sad',
  surprised_react: 'surprised',
  sleepy: 'relaxed',
  hands_on_hips: 'angry',
  chuckle: 'happy',
  welcome_back: 'happy',
  console: 'sad',
  startle: 'surprised',
  relief: 'relaxed',
};

/** Cảm xúc mà clip thân mang, không có thì `null`. */
export function gestureEmotion(gesture: GestureName | null | undefined): EmotionExpression | null {
  return (gesture && GESTURE_EMOTION[gesture]) || null;
}

/** Vi biểu cảm / phản ứng bấm được phép theo cảm xúc đang hoặc vừa có. */
const MOOD_FACES: Readonly<Record<EmotionExpression, readonly string[]>> = {
  sad: ['relaxed'],
  angry: ['relaxed'],
  happy: ['happy', 'relaxed'],
  surprised: ['happy', 'surprised', 'relaxed'],
  relaxed: ['happy', 'relaxed'],
};

const REACTIONS = [
  { expression: 'happy', weight: 0.45 },
  { expression: 'surprised', weight: 0.3 },
  { expression: 'relaxed', weight: 0.25 },
] as const;

export class AvatarMood {
  private emotion: EmotionExpression | null = null;
  private holdRemaining = 0;
  private glowRemaining = 0;

  /** `neutral` xoá cả dư âm; tên lạ bị bỏ qua. */
  set(emotion: string, holdSeconds: number = DEFAULT_EMOTION_HOLD_S): void {
    if (emotion === 'neutral') {
      this.reset();
      return;
    }
    if (!isEmotionExpression(emotion)) return;
    this.emotion = emotion;
    this.holdRemaining = Math.max(0, Number.isFinite(holdSeconds) ? holdSeconds : 0);
    this.glowRemaining = MOOD_AFTERGLOW_S;
  }

  keepAlive(seconds: number): void {
    if (this.holdRemaining > 0) this.holdRemaining = Math.max(this.holdRemaining, seconds);
  }

  update(delta: number): void {
    let dt = Number.isFinite(delta) && delta > 0 ? delta : 0;
    const held = Math.min(dt, this.holdRemaining);
    this.holdRemaining -= held;
    dt -= held;
    if (this.holdRemaining > 0) return;
    this.glowRemaining = Math.max(0, this.glowRemaining - dt);
    if (this.glowRemaining === 0) this.emotion = null;
  }

  reset(): void {
    this.emotion = null;
    this.holdRemaining = 0;
    this.glowRemaining = 0;
  }

  /** Cảm xúc đang hiện trên mặt. */
  current(): EmotionExpression | null {
    return this.holdRemaining > 0 ? this.emotion : null;
  }

  /** Cảm xúc đang hiện hoặc còn dư âm. */
  lingering(): EmotionExpression | null {
    return this.emotion;
  }

  /** Động tác thực sự được chạy khi có lệnh `name`; `null` = bỏ. */
  resolveGesture<T extends MoodGesture>(
    name: T,
    emotion: EmotionExpression | null = this.current()
  ): T | GestureName | null {
    const rule = emotion ? MOOD_GESTURE_RULES[emotion][name] : undefined;
    return rule === undefined ? name : rule;
  }

  /** Cử động vặt còn hợp tâm trạng (tính cả dư âm; không thay thế, chỉ bỏ). */
  filterFidgets<T extends GestureName>(keys: readonly T[]): T[] {
    const mood = this.lingering();
    return keys.filter((key) => this.resolveGesture(key, mood) === key);
  }

  filterMicroExpressions<T extends string>(names: readonly T[]): T[] {
    const mood = this.lingering();
    return mood ? names.filter((name) => MOOD_FACES[mood].includes(name)) : [...names];
  }

  /** Phản ứng khi bấm vào nhân vật; đang/vừa buồn hoặc giận thì chỉ `relaxed` rất nhẹ. */
  pickReaction(rng: () => number = Math.random): {
    expression: EmotionExpression;
    intensity: number;
  } {
    const mood = this.lingering();
    const allowed = REACTIONS.filter(
      (r) => !mood || MOOD_FACES[mood].includes(r.expression)
    );
    let roll = rng() * allowed.reduce((sum, r) => sum + r.weight, 0);
    const picked = allowed.find((r) => (roll -= r.weight) <= 0) ?? allowed[allowed.length - 1];
    const low = mood === 'sad' || mood === 'angry';
    return { expression: picked.expression, intensity: (low ? 0.2 : 0.4) + rng() * (low ? 0.15 : 0.4) };
  }
}

interface MoodAnimation {
  getActiveGesture?: () => GestureName | null;
  releaseGesture?: () => void;
}

/** Gọi sau khi đặt cảm xúc: động tác đang chạy không còn hợp thì nhả êm. */
export function releaseClashingGesture(mood: AvatarMood, animation: MoodAnimation): void {
  const active = animation.getActiveGesture?.();
  if (active && mood.resolveGesture(active) !== active) animation.releaseGesture?.();
}

/** Gọi mỗi khung, trước khi cập nhật mặt: clip cùng cảm xúc còn chạy thì mặt chưa tắt. */
export function keepFaceWithGesture(
  mood: AvatarMood,
  face: { keepAlive: (seconds: number) => void },
  gesture: GestureName | null | undefined
): void {
  const emotion = gesture ? GESTURE_EMOTION[gesture] : undefined;
  if (!emotion || emotion !== mood.current()) return;
  mood.keepAlive(KEEP_ALIVE_S);
  face.keepAlive(KEEP_ALIVE_S);
}
