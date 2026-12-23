import registryJson from '../assets/avatar-animations.json';
import { hasOptionalAsset } from './optionalAssets';

export type AvatarAnimationKind = 'emotion' | 'state' | 'movement' | 'action';

export interface AvatarAnimationDefinition {
  id: number;
  key: string;
  kind: AvatarAnimationKind;
  clip: string | null;
  layer: 'face' | 'upper_body' | 'full_body' | 'movement';
  loop: boolean;
  durationMs: number;
  cooldownMs: number;
  modelSelectable: boolean;
  context: string;
  /** Thời gian crossfade vào riêng cho clip (giây, KA26 K210). */
  crossfadeInS?: number;
  /** Thời gian crossfade ra riêng cho clip (giây, KA26 K210). */
  crossfadeOutS?: number;
  /**
   * Clip ưu tiên nằm ngoài git (chuyển động mẫu Tripo ghép sẵn, `public/animations/tripo/`).
   * App thử nạp clip này trước; thiếu tệp hoặc tệp hỏng thì dùng `clip` như cũ.
   */
  preferredClip?: string;
  /**
   * Clip chỉ dành cho model có xương ngón tay (vd. nắm tay chống cằm). Model cũ không có xương ngón
   * không nắm tay lại được nên vẫn dùng `clip`.
   */
  fingerClip?: string;
}

/** 20 khoá clip sống động đợt đầu của Lyra tại `public/animations/lyra/` (K217). */
export const LYRA_K217_CLIP_KEYS = [
  'greet',
  'explain',
  'happy',
  'nod_yes',
  'nod_small',
  'nod_eager',
  'nod_agree',
  'shake_no',
  'tilt_curious',
  'shrug',
  'bow',
  'thinking',
  'think_curious',
  'listen',
  'shy',
  'sleepy',
  'hands_on_hips',
  'wave_hello',
  'wave_small',
  'wave_bye',
] as const;

/** 8 khoá clip trạng thái bản thử nghiệm của Lyra tại `public/animations/lyra/` (K219). */
export const LYRA_K219_STATE_CLIP_KEYS = [
  'idle_breathe',
  'talk_idle',
  'listen_nod',
  'surprised_react',
  'laugh',
  'sad_comfort',
  'sleep_in',
  'wake_up',
] as const;

/** 5 khoá clip di chuyển sống động của Lyra tại `public/animations/lyra/` (K221). */
export const LYRA_K221_LOCOMOTION_CLIP_KEYS = [
  'walk',
  'run',
  'jump',
  'come_closer',
  'step_back',
] as const;

/** 8 khoá clip theo tâm trạng và báo việc: ba vòng đứng chờ, chào nhỏ, xin lỗi, xong việc, báo tin, hỏi xác nhận. */
export const LYRA_R19_MOOD_CLIP_KEYS = [
  'idle_happy',
  'idle_sad',
  'idle_annoyed',
  'wave_soft',
  'apologize',
  'done',
  'notify',
  'confirm_ask',
] as const;

/** 18 cử chỉ đợt 23/12: đứng chờ, khi nói, khi nghe, phản ứng, thời tiết và đón người dùng. */
export const LYRA_R20_CLIP_KEYS = [
  'shift_weight',
  'tuck_hair',
  'fix_sleeve',
  'small_stretch',
  'look_around',
  'talk_open',
  'talk_count',
  'talk_sincere',
  'listen_tilt',
  'chuckle',
  'relief',
  'console',
  'rain_catch',
  'warm_hands',
  'fan_hot',
  'yawn',
  'welcome_back',
  'startle',
] as const;

/** Động tác với màn hình ảo (V-1); đuôi `_r` là màn ở bên tay trái nhân vật. */
export const LYRA_HOLO_CLIP_KEYS = [
  'holo_open',
  'holo_open_r',
  'holo_touch',
  'holo_touch_r',
  'holo_swipe',
  'holo_swipe_r',
  'holo_point',
  'holo_point_r',
  'holo_close',
  'holo_close_r',
] as const;

/** Động tác tại chỗ lúc rảnh (`utils/avatarIdleVariety.ts` chọn). Tiền tố `fidget_` vì `idle_*` là dáng đứng nền. */
export const LYRA_IDLE_FIDGET_KEYS = [
  'fidget_music',
  'fidget_music_neck',
  'fidget_blow_hair',
  'fidget_sway',
  'fidget_toe_tap',
  'fidget_butterfly',
  'fidget_neck_roll',
  'fidget_hum',
  'fidget_check_hand',
] as const;

/**
 * 66 khoá clip cử chỉ/trạng thái sống động của Lyra (20 K217 + 8 K219 + 2 hành động bước K221 + 8 tâm trạng + 18 đợt 23/12)
 * đóng gói tại `public/animations/lyra/`.
 */
export const LYRA_CLIP_KEYS = [
  ...LYRA_K217_CLIP_KEYS,
  ...LYRA_K219_STATE_CLIP_KEYS,
  'come_closer',
  'step_back',
  ...LYRA_R19_MOOD_CLIP_KEYS,
  ...LYRA_R20_CLIP_KEYS,
  ...LYRA_HOLO_CLIP_KEYS,
  ...LYRA_IDLE_FIDGET_KEYS,
] as const;

/** Toàn bộ 78 khoá clip VRMA nội bộ Lyra trong `public/animations/lyra/` (K217 + K219 + K221 + tâm trạng + đợt 23/12). */
export const ALL_LYRA_VRMA_CLIP_KEYS = [
  ...LYRA_CLIP_KEYS,
  'walk',
  'run',
  'jump',
] as const;

export type LyraClipKey = (typeof LYRA_CLIP_KEYS)[number];
export type AllLyraVrmaClipKey = (typeof ALL_LYRA_VRMA_CLIP_KEYS)[number];

const lyraClipKeySet = new Set<string>(LYRA_CLIP_KEYS);

export const AVATAR_ANIMATION_REGISTRY = registryJson as AvatarAnimationDefinition[];

const animationById = new Map(
  AVATAR_ANIMATION_REGISTRY.map((definition) => [definition.id, definition] as const)
);

const animationByKey = new Map(
  AVATAR_ANIMATION_REGISTRY.map((definition) => [definition.key, definition] as const)
);

export function getAvatarAnimation(id: number): AvatarAnimationDefinition | undefined {
  return animationById.get(id);
}

export function getAvatarAnimationByKey(key: string): AvatarAnimationDefinition | undefined {
  return animationByKey.get(key.trim().toLowerCase());
}

/**
 * Tra thời gian chuyển tiếp K210 vào/ra theo từng clip trong registry (KA26).
 * Khi clip không khai báo riêng (hoặc giá trị không dương), trả về ngưỡng mặc định truyền vào.
 */
export function resolveClipCrossfadeSeconds(
  key: string,
  defaultFadeInS: number,
  defaultFadeOutS: number,
): { fadeInS: number; fadeOutS: number } {
  const def = getAvatarAnimationByKey(key);
  const fadeInS =
    typeof def?.crossfadeInS === 'number' && Number.isFinite(def.crossfadeInS) && def.crossfadeInS > 0
      ? def.crossfadeInS
      : defaultFadeInS;
  const fadeOutS =
    typeof def?.crossfadeOutS === 'number' && Number.isFinite(def.crossfadeOutS) && def.crossfadeOutS > 0
      ? def.crossfadeOutS
      : defaultFadeOutS;
  return { fadeInS, fadeOutS };
}

export function isLyraClipKey(value: string): value is LyraClipKey {
  return lyraClipKeySet.has(value);
}

/**
 * Trả về bảng ánh xạ đầy đủ 56 khoá clip cử chỉ/trạng thái Lyra -> đường dẫn `/animations/lyra/*.vrma`
 * đọc trực tiếp từ `avatar-animations.json` (nguồn sự thật duy nhất).
 */
export function getLyraClipPaths(): Record<LyraClipKey, string> {
  const out = {} as Record<LyraClipKey, string>;
  for (const key of LYRA_CLIP_KEYS) {
    const def = animationByKey.get(key);
    if (def?.clip) {
      out[key] = def.clip;
    }
  }
  return out;
}

/** Trả về bảng ánh xạ đủ 59 tệp `/animations/lyra/*.vrma` (gồm cả `walk`/`run`/`jump` K221). */
export function getAllLyraClipPaths(): Record<AllLyraVrmaClipKey, string> {
  const out = {} as Record<AllLyraVrmaClipKey, string>;
  for (const key of ALL_LYRA_VRMA_CLIP_KEYS) {
    const def = animationByKey.get(key);
    if (def?.clip) {
      out[key] = def.clip;
    }
  }
  return out;
}

/** Các xương ngón tối thiểu để nắm tay lại được. */
const FINGER_BONES = [
  'rightIndexProximal',
  'rightMiddleProximal',
  'leftIndexProximal',
  'leftMiddleProximal',
] as const;

/** `true` khi model có xương ngón tay ở cả hai bàn tay. */
export function modelHasFingerBones(vrm: {
  humanoid?: { getNormalizedBoneNode?: (bone: (typeof FINGER_BONES)[number]) => unknown } | null;
}): boolean {
  const humanoid = vrm.humanoid;
  if (typeof humanoid?.getNormalizedBoneNode !== 'function') return false;
  return FINGER_BONES.every((bone) => Boolean(humanoid.getNormalizedBoneNode?.(bone)));
}

/**
 * Bảng khoá -> clip ưu tiên ngoài git (`preferredClip`), chỉ gồm khoá có cả `clip` dự phòng.
 * Tệp không nằm trong repo (xem `public/animations/tripo/README.md`), nên mỗi đường dẫn ở đây
 * có thể thiếu; bộ nạp tự quay về `clip` khi thiếu.
 * `hasFingerBones`: model có xương ngón tay thì lấy thêm các `fingerClip` (nằm trong git).
 */
export function getPreferredClipPaths(
  options: { hasFingerBones?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const def of AVATAR_ANIMATION_REGISTRY) {
    if (!def.clip) continue;
    const local = def.preferredClip && hasOptionalAsset(def.preferredClip) ? def.preferredClip : undefined;
    const preferred = (options.hasFingerBones ? def.fingerClip : undefined) ?? local;
    if (preferred) out[def.key] = preferred;
  }
  return out;
}

/** Ánh xạ cảm xúc hội thoại hiện có -> khoá clip cơ thể sống động tương ứng (K217 + K219). */
export const EMOTION_TO_LYRA_CLIP: Readonly<Record<string, LyraClipKey>> = {
  happy: 'happy',
  sad: 'sad_comfort',
  angry: 'hands_on_hips',
  surprised: 'surprised_react',
  relaxed: 'sleepy',
};

/** Ánh xạ ý định / trạng thái hội thoại -> khoá clip sống động tương ứng (K217 + K219 + K221). */
export const INTENT_TO_LYRA_CLIP: Readonly<Record<string, LyraClipKey>> = {
  greet: 'greet',
  greeting: 'greet',
  hello: 'wave_hello',
  welcome: 'greet',
  wave: 'wave_hello',
  wave_hello: 'wave_hello',
  wave_small: 'wave_small',
  wave_bye: 'wave_bye',
  bye: 'wave_bye',
  goodbye: 'wave_bye',
  farewell: 'wave_bye',
  explain: 'explain',
  talk_idle: 'talk_idle',
  speaking: 'talk_idle',
  talking: 'talk_idle',
  idle_breathe: 'idle_breathe',
  happy: 'happy',
  celebrate: 'happy',
  laugh: 'laugh',
  giggle: 'laugh',
  haha: 'laugh',
  funny: 'laugh',
  surprised: 'surprised_react',
  surprised_react: 'surprised_react',
  wow: 'surprised_react',
  sad: 'sad_comfort',
  sad_comfort: 'sad_comfort',
  comfort: 'sad_comfort',
  empathy: 'sad_comfort',
  nod: 'nod_yes',
  nod_yes: 'nod_yes',
  yes: 'nod_yes',
  confirm: 'nod_yes',
  nod_small: 'nod_small',
  ack: 'nod_small',
  nod_eager: 'nod_eager',
  eager: 'nod_eager',
  nod_agree: 'nod_agree',
  agree: 'nod_agree',
  shake: 'shake_no',
  shake_no: 'shake_no',
  no: 'shake_no',
  disagree: 'shake_no',
  error: 'shake_no',
  tilt_curious: 'tilt_curious',
  curious: 'tilt_curious',
  question: 'tilt_curious',
  shrug: 'shrug',
  dunno: 'shrug',
  unsure: 'shrug',
  unknown: 'shrug',
  bow: 'bow',
  thanks: 'bow',
  thank_you: 'bow',
  thinking: 'thinking',
  think_curious: 'think_curious',
  ponder: 'think_curious',
  listen: 'listen',
  listen_nod: 'listen_nod',
  listening: 'listen_nod',
  shy: 'shy',
  bashful: 'shy',
  sleepy: 'sleepy',
  sleeping: 'sleep_in',
  sleep: 'sleep_in',
  sleep_in: 'sleep_in',
  goodnight: 'sleep_in',
  tired: 'sleepy',
  wake: 'wake_up',
  wake_up: 'wake_up',
  good_morning: 'wake_up',
  hands_on_hips: 'hands_on_hips',
  confident: 'hands_on_hips',
  come_closer: 'come_closer',
  closer: 'come_closer',
  step_back: 'step_back',
  back_up: 'step_back',
  apologize: 'apologize',
  sorry: 'apologize',
  done: 'done',
  task_done: 'done',
  notify: 'notify',
  reminder: 'notify',
  confirm_ask: 'confirm_ask',
  shift_weight: 'shift_weight',
  tuck_hair: 'tuck_hair',
  fix_sleeve: 'fix_sleeve',
  small_stretch: 'small_stretch',
  look_around: 'look_around',
  talk_open: 'talk_open',
  talk_count: 'talk_count',
  talk_sincere: 'talk_sincere',
  listen_tilt: 'listen_tilt',
  chuckle: 'chuckle',
  relief: 'relief',
  console: 'console',
  rain_catch: 'rain_catch',
  warm_hands: 'warm_hands',
  fan_hot: 'fan_hot',
  yawn: 'yawn',
  welcome_back: 'welcome_back',
  startle: 'startle',
  holo_open: 'holo_open',
  holo_open_r: 'holo_open_r',
  holo_touch: 'holo_touch',
  holo_touch_r: 'holo_touch_r',
  holo_swipe: 'holo_swipe',
  holo_swipe_r: 'holo_swipe_r',
  holo_point: 'holo_point',
  holo_point_r: 'holo_point_r',
  holo_close: 'holo_close',
  holo_close_r: 'holo_close_r',
  count: 'talk_count',
  sincere: 'talk_sincere',
  praise: 'chuckle',
  phew: 'relief',
};

export function resolveLyraClipForEmotion(emotion: string): LyraClipKey | null {
  const key = EMOTION_TO_LYRA_CLIP[emotion.trim().toLowerCase()];
  if (!key) return null;
  return animationByKey.get(key)?.clip ? key : null;
}

export function resolveLyraClipForIntent(intent: string): LyraClipKey | null {
  const key = INTENT_TO_LYRA_CLIP[intent.trim().toLowerCase()];
  if (!key) return null;
  return animationByKey.get(key)?.clip ? key : null;
}
