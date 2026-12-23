/**
 * Động tác lúc đứng yên: chọn làm gì và bao lâu một lần. Hàm thuần, tất định theo hạt giống và giờ
 * truyền vào. Chỉ `avatarDirectorRuntime.ts` gọi; luật trạng thái và tâm trạng vẫn do bộ điều phối
 * quyết (`source: 'idle'`). Thiết kế: docs/04-ke-hoach/34-hanh-vi-va-tinh-cach-lyra.md.
 */

export type IdleCharacter = 'lyra' | 'taygeta';

/** Clip `lyra_idle_*`; khoá không bắt đầu bằng `idle_` để lớp đứng yên không coi là dáng nền. */
export const IDLE_FIDGETS = [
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
/** Clip nhỏ sẵn có, xen vào cho đỡ liên tục diễn. */
export const IDLE_SMALL = ['shift_weight', 'look_around', 'small_stretch', 'fix_sleeve', 'tuck_hair'] as const;

/** Lúc người dùng đang bận tay: chỉ việc nhỏ, không vung tay rộng. */
const QUIET: ReadonlySet<string> = new Set([...IDLE_SMALL, 'fidget_blow_hair', 'fidget_check_hand']);
/** Đang buồn hoặc lo cho bạn thì không vui đùa. */
const CHEERFUL: ReadonlySet<string> = new Set(['fidget_music', 'fidget_music_neck', 'fidget_hum', 'fidget_butterfly']);
const FAVOURITES: Readonly<Record<IdleCharacter, ReadonlySet<string>>> = {
  lyra: new Set(['fidget_sway', 'fidget_hum', 'fidget_neck_roll']),
  taygeta: new Set(['fidget_music_neck', 'fidget_toe_tap', 'fidget_butterfly']),
};
const FAVOURITE_WEIGHT = 3;
export const IDLE_GAP_S = [14, 28] as const;
export const BUSY_GAP_FACTOR = 2;
export const CALM_GAP_FACTOR = 3;

export interface IdleVariety {
  nextAt: number;
  recent: readonly string[];
  seed: number;
}

export interface IdleContext {
  now: number;
  /** Khoá có clip trên model đang dùng. */
  available: readonly string[];
  character: IdleCharacter;
  sad: boolean;
  /** Người dùng đang gõ hoặc rê chuột. */
  busy: boolean;
  /** Máy yếu hoặc hệ điều hành bật "giảm chuyển động". */
  calm: boolean;
}

function random(seed: number): [number, number] {
  const next = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return [next / 2 ** 32, next];
}

function gapMs(roll: number, context: Pick<IdleContext, 'busy' | 'calm'>): number {
  const factor = context.calm ? CALM_GAP_FACTOR : context.busy ? BUSY_GAP_FACTOR : 1;
  return (IDLE_GAP_S[0] + roll * (IDLE_GAP_S[1] - IDLE_GAP_S[0])) * factor * 1000;
}

export function createIdleVariety(now: number, seed = 1): IdleVariety {
  const [roll, next] = random(seed);
  return { nextAt: now + gapMs(roll, { busy: false, calm: false }), recent: [], seed: next };
}

/** Dời lịch: vừa nói chuyện xong hoặc vừa có cử chỉ khác thì chưa diễn ngay. */
export function postpone(state: IdleVariety, until: number): IdleVariety {
  return until > state.nextAt ? { ...state, nextAt: until } : state;
}

function allowed(name: string, context: IdleContext): boolean {
  // Tai nghe đeo cổ (Taygeta) và đội đầu (còn lại) là hai clip khác nhau.
  if (name === 'fidget_music' && context.character === 'taygeta') return false;
  if (name === 'fidget_music_neck' && context.character !== 'taygeta') return false;
  if (context.sad && CHEERFUL.has(name)) return false;
  return !context.busy || QUIET.has(name);
}

/** Tới lịch thì chọn một động tác, không trùng ba cái gần nhất. */
export function pickIdle(state: IdleVariety, context: IdleContext): { state: IdleVariety; name: string | null } {
  if (context.now < state.nextAt) return { state, name: null };
  const pool = [...IDLE_FIDGETS, ...IDLE_SMALL].filter(
    (name) => context.available.includes(name) && !state.recent.includes(name) && allowed(name, context),
  );
  const weights = pool.map((name) => (FAVOURITES[context.character].has(name) ? FAVOURITE_WEIGHT : 1));
  const [rollPick, seedPick] = random(state.seed);
  const [rollGap, seed] = random(seedPick);
  let left = rollPick * weights.reduce((a, b) => a + b, 0);
  const name = pool.find((_, i) => (left -= weights[i]!) <= 0) ?? pool.at(-1) ?? null;
  const nextAt = context.now + gapMs(rollGap, context);
  return { state: { nextAt, seed, recent: name ? [...state.recent, name].slice(-3) : state.recent }, name };
}
