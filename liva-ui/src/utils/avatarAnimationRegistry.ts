import registryJson from '../assets/avatar-animations.json';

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
}

/** 20 khoá clip sống động của Lyra đóng gói tại `public/animations/lyra/` (K217). */
export const LYRA_CLIP_KEYS = [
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

export type LyraClipKey = (typeof LYRA_CLIP_KEYS)[number];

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

export function isLyraClipKey(value: string): value is LyraClipKey {
  return lyraClipKeySet.has(value);
}

/**
 * Trả về bảng ánh xạ đầy đủ 20 khoá clip sống động -> đường dẫn `/animations/lyra/*.vrma`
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

/** Ánh xạ cảm xúc hội thoại hiện có -> khoá clip cơ thể sống động tương ứng (K217). */
export const EMOTION_TO_LYRA_CLIP: Readonly<Record<string, LyraClipKey>> = {
  happy: 'happy',
  sad: 'shy',
  angry: 'hands_on_hips',
  surprised: 'tilt_curious',
  relaxed: 'sleepy',
};

/** Ánh xạ ý định / trạng thái hội thoại -> khoá clip sống động tương ứng (K217). */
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
  speaking: 'explain',
  talking: 'explain',
  happy: 'happy',
  celebrate: 'happy',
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
  listening: 'listen',
  shy: 'shy',
  bashful: 'shy',
  sleepy: 'sleepy',
  sleeping: 'sleepy',
  tired: 'sleepy',
  hands_on_hips: 'hands_on_hips',
  confident: 'hands_on_hips',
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
