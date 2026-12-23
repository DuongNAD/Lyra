/**
 * Bộ điều phối hành vi: MỘT nơi trả lời "Lyra đang làm gì và vì sao".
 * Mọi cử chỉ, di chuyển và nét mặt tự phát đều xin phép `direct`. Hàm thuần, tất định: cùng bộ nhớ,
 * sự kiện và giờ thì ra cùng quyết định; ngẫu nhiên lấy từ hạt giống trong bộ nhớ.
 * Thiết kế: docs/04-ke-hoach/34-hanh-vi-va-tinh-cach-lyra.md.
 */
import { MOOD_GESTURE_RULES } from './avatarMood';
import { ambientGestures, gestureForUserMessage, isRecovery } from './avatarSituations';
import type { GroundWeather } from './groundWeather';
import personalities from './avatarPersonality.json';

export type DirectorState = 'drag' | 'pending' | 'listening' | 'speaking' | 'thinking' | 'greeting' | 'idle';
/** `app`: sự kiện của ứng dụng; `model`: thẻ điều khiển và cảm xúc trong câu; `idle`: lịch lúc rảnh. */
export type GestureSource = 'app' | 'model' | 'idle';
export const MOVE_REASONS = ['được-gọi', 'nhường-chỗ', 'đổi-màn', 'về-chỗ-cũ'] as const;
export type MoveReason = (typeof MOVE_REASONS)[number];
/** Thái độ với người dùng — khác cảm xúc của chính Lyra: bạn buồn thì Lyra dịu và lo, không buồn theo. */
export type Stance = 'normal' | 'concern' | 'apologetic';

export interface Personality {
  energy: number;
  warmth: number;
  playfulness: number;
  calm: number;
}

export interface DirectorSignals {
  dragging: boolean;
  pending: boolean;
  /** Đang có TIẾNG người dùng (VAD) — không phải micro đang mở. */
  listening: boolean;
  speaking: boolean;
  thinking: boolean;
  weather: GroundWeather | null;
  /** Màn ảo đang mở (V-1). */
  screen?: boolean;
}

export interface MoveRequest {
  x: number;
  y: number;
  reason: MoveReason;
  run?: boolean;
  /** Người dùng trực tiếp ra lệnh (bấm đúp, menu): đi ngay. */
  byUser?: boolean;
}

export type DirectorEvent =
  | { type: 'signals'; signals: Partial<DirectorSignals> }
  | { type: 'activity' }
  | { type: 'user_text'; text: string }
  | { type: 'emotion'; emotion: string }
  | { type: 'gesture'; name: string; source: GestureSource }
  | ({ type: 'move' } & MoveRequest)
  | { type: 'tick'; available: readonly string[] };

export interface LogEntry {
  at: number;
  state: DirectorState;
  ask: string;
  ok: boolean;
  why: string;
}

export interface Verdict {
  gesture?: string;
  emotion?: string;
  move?: MoveRequest;
}

export interface DirectorMemory {
  profile: Personality;
  signals: DirectorSignals;
  stance: Stance;
  /** Trước mốc này còn dư âm chuyện buồn: chưa vui lại. */
  negativeUntil: number;
  greetedUntil: number;
  lastActivity: number;
  nextIdleAt: number;
  recent: readonly string[];
  waitingMove: (MoveRequest & { until: number; notBefore?: number }) | null;
  seed: number;
  log: readonly LogEntry[];
}

export const LOG_LIMIT = 200;
export const AWAY_AFTER_MS = 10 * 60_000;
export const AWAY_GAP_S = [120, 180] as const;
export const GOOD_NEWS_LOCK_MS = 10_000;
const GREETING_MS = 10_000;
const MOVE_WAIT_MS = 30_000;
/** Về chỗ sau khi xem thẻ: đợi rảnh liền chừng này, để câu đáp kịp bắt đầu. */
export const RETURN_SETTLE_MS = 1500;
/** Sau một lượt nói chuyện, chờ chừng này rồi mới làm cử chỉ lúc rảnh. */
const SETTLE_MS = 8_000;

const LIFECYCLE = new Set(['sleep_in', 'wake_up']);
const GREETINGS = new Set(['welcome_back', 'wave', 'wave_hello', 'wave_soft', 'greet']);
const ALLOWED: Partial<Record<DirectorState, ReadonlySet<string>>> = {
  drag: new Set(),
  pending: new Set(['confirm_ask', 'notify']),
  listening: new Set(['nod', 'nod_small', 'nod_agree', 'tilt_curious', 'listen', 'listen_tilt', 'listen_nod']),
  thinking: new Set(['thinking', 'done', 'apologize', 'notify', 'confirm_ask',
    ...['open', 'touch', 'swipe', 'point', 'close'].flatMap((n) => [`holo_${n}`, `holo_${n}_r`])]),
};

/** Cử chỉ được diễn khi đang nghĩ; cử chỉ khác còn đang chạy thì phải nhả. */
export const fitsThinking = (name: string): boolean => LIFECYCLE.has(name) || ALLOWED.thinking!.has(name);

/**
 * Cử chỉ nhỏ lúc rảnh và nhóm tính cách của nó. Không đưa clip mở miệng vào đây khi không có lý do:
 * `tilt_curious` (preset `surprised`) làm Lyra đang đứng yên bỗng há miệng.
 */
export const IDLE_GESTURES: Readonly<Record<string, readonly (keyof Personality)[]>> = {
  shift_weight: ['calm'],
  look_around: ['calm', 'energy'],
  tuck_hair: ['calm', 'warmth'],
  nod_small: ['warmth'],
  think_curious: ['calm'],
  shy: ['warmth', 'playfulness'],
  shrug: ['playfulness'],
  small_stretch: ['energy', 'playfulness'],
  hands_on_hips: ['energy'],
  fix_sleeve: ['calm'],
};

export function profileFor(modelPath: string): Personality {
  return /taygeta/i.test(modelPath) ? personalities.taygeta : personalities.bellatrix;
}

/** Cử chỉ cùng nhóm thì trộn thẳng; khác nhóm phải nhả về dáng đứng rồi mới vào cái mới. */
export function familyOf(name: string): 'vui' | 'trầm' | 'thường' {
  if (/^(wave|greet|happy|laugh|nod_eager|welcome_back|chuckle|done|rain_catch|startle|surprised_react)/.test(name)) return 'vui';
  return /^(console|sad_comfort|apologize)$/.test(name) ? 'trầm' : 'thường';
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Bellatrix là mốc đã được duyệt động tác: biên độ và tốc độ của nó đúng bằng 1. */
export function styleOf(p: Personality) {
  const base = personalities.bellatrix;
  const scale = (e: number) =>
    clamp(1 + e * (p.energy - base.energy) - (e === 0.5 ? 0.2 : 0.1) * (p.calm - base.calm), 0.85, 1.15);
  return {
    amplitude: scale(0.5),
    speed: scale(0.3),
    idleGapS: clamp(60 - 35 * p.energy, 25, 60),
    /** Nhân vào mức `smile_soft` lúc nghỉ; Bellatrix = 1. */
    smile: p.warmth / base.warmth,
    negativeLockMs: (30 + 30 * p.calm) * 1000,
  };
}

export function createDirector(profile: Personality, now: number, seed = 1): DirectorMemory {
  return {
    profile,
    signals: { dragging: false, pending: false, listening: false, speaking: false, thinking: false, weather: null },
    stance: 'normal',
    negativeUntil: 0,
    greetedUntil: 0,
    lastActivity: now,
    nextIdleAt: now + styleOf(profile).idleGapS * 1000,
    recent: [],
    waitingMove: null,
    seed,
    log: [],
  };
}

export function stateOf(m: DirectorMemory, now: number): DirectorState {
  const s = m.signals;
  if (s.dragging) return 'drag';
  if (s.pending) return 'pending';
  if (s.listening) return 'listening';
  if (s.speaking) return 'speaking';
  if (s.thinking) return 'thinking';
  return now < m.greetedUntil ? 'greeting' : 'idle';
}

export const stanceOf = (m: DirectorMemory, now: number): Stance =>
  now < m.negativeUntil ? m.stance : 'normal';

/** Bản hợp tâm trạng của một cử chỉ; `null` = bỏ. */
function fitMood(m: DirectorMemory, name: string, now: number): string | null {
  if (now >= m.negativeUntil) return name;
  const rule = (MOOD_GESTURE_RULES.sad as Record<string, string | null | undefined>)[name];
  return rule === undefined ? name : rule;
}

function random(m: DirectorMemory): [number, number] {
  const seed = (Math.imul(m.seed, 1664525) + 1013904223) >>> 0;
  return [seed / 2 ** 32, seed];
}

function record(m: DirectorMemory, now: number, ask: string, ok: boolean, why: string): DirectorMemory {
  const entry = { at: now, state: stateOf(m, now), ask, ok, why };
  return { ...m, log: [...m.log.slice(1 - LOG_LIMIT), entry] };
}

type Result = { memory: DirectorMemory; verdict: Verdict };
const nothing = (memory: DirectorMemory): Result => ({ memory, verdict: {} });

function onGesture(m: DirectorMemory, name: string, source: GestureSource, now: number): Result {
  const state = stateOf(m, now);
  const ask = `cử chỉ ${name} (${source})`;
  const deny = (why: string) => nothing(record(m, now, ask, false, why));
  const fitted = LIFECYCLE.has(name) ? name : fitMood(m, name, now);
  if (fitted === null) return deny('trái tâm trạng');
  if (state === 'drag') return deny('đang bị kéo');
  if (!LIFECYCLE.has(fitted) && ALLOWED[state] && !ALLOWED[state].has(fitted)) return deny(`không hợp lúc ${state}`);
  if (source === 'idle' && state !== 'idle') return deny('không rảnh');
  const greetedUntil = GREETINGS.has(fitted) ? now + GREETING_MS : m.greetedUntil;
  const why = fitted === name ? 'hợp trạng thái' : `đổi thành ${fitted} cho hợp tâm trạng`;
  return { memory: record({ ...m, greetedUntil }, now, ask, true, why), verdict: { gesture: fitted } };
}

function onMove(m: DirectorMemory, request: MoveRequest, now: number): Result {
  const ask = `đi tới ${request.x.toFixed(2)} (${request.reason})`;
  const state = stateOf(m, now);
  if (!MOVE_REASONS.includes(request.reason)) return nothing(record(m, now, ask, false, 'không có lý do'));
  if (state === 'drag') return nothing(record(m, now, ask, false, 'đang bị kéo'));
  // Về chỗ không bao giờ đi ngay và không hết hạn: chỉ người dùng tự dời mới huỷ được.
  if (!request.byUser && request.reason === 'về-chỗ-cũ') {
    const waitingMove = { ...request, until: Infinity, notBefore: now + RETURN_SETTLE_MS };
    return nothing(record({ ...m, waitingMove }, now, ask, false, 'đợi rảnh rồi về'));
  }
  if (!request.byUser && (state === 'listening' || state === 'speaking' || state === 'pending')) {
    const waitingMove = { ...request, until: now + MOVE_WAIT_MS };
    return nothing(record({ ...m, waitingMove }, now, ask, false, `hoãn vì đang ${state}`));
  }
  // Luôn đi bộ; chỉ chạy khi chính người dùng bảo chạy.
  const move = { ...request, run: request.byUser === true && request.run === true };
  return { memory: record({ ...m, waitingMove: null }, now, ask, true, request.reason), verdict: { move } };
}

function idleGapMs(m: DirectorMemory, roll: number, now: number): number {
  if (now - m.lastActivity >= AWAY_AFTER_MS) return (AWAY_GAP_S[0] + roll * (AWAY_GAP_S[1] - AWAY_GAP_S[0])) * 1000;
  return clamp(styleOf(m.profile).idleGapS * (0.85 + 0.3 * roll), 25, 60) * 1000;
}

function onTick(m: DirectorMemory, available: readonly string[], now: number): Result {
  const state = stateOf(m, now);
  const waiting = m.waitingMove;
  if (waiting) {
    if (now > waiting.until) return nothing({ ...m, waitingMove: null });
    const calm = state === 'idle' || state === 'greeting';
    if (waiting.notBefore === undefined) {
      if (calm || state === 'thinking') return onMove(m, waiting, now);
    } else if (calm && now >= waiting.notBefore) {
      return { memory: record({ ...m, waitingMove: null }, now, 'về chỗ', true, waiting.reason), verdict: { move: { ...waiting, run: false } } };
    }
  }
  if (state !== 'idle') return nothing({ ...m, nextIdleAt: Math.max(m.nextIdleAt, now + SETTLE_MS) });
  if (now < m.nextIdleAt) return nothing(m);
  const weather = ambientGestures(m.signals.weather, new Date(now).getHours()) as string[];
  const pool = [...new Set([...Object.keys(IDLE_GESTURES), ...weather])].filter(
    (name) => available.includes(name) && !m.recent.includes(name) && fitMood(m, name, now) === name
  );
  const weights = pool.map((name) =>
    weather.includes(name) ? 2 : (IDLE_GESTURES[name] ?? []).reduce((sum, axis) => sum + m.profile[axis], 0.2)
  );
  const [rollPick, seedPick] = random(m);
  const [rollGap, seed] = random({ ...m, seed: seedPick });
  let left = rollPick * weights.reduce((a, b) => a + b, 0);
  const name = pool.find((_, i) => (left -= weights[i]) <= 0) ?? pool[pool.length - 1];
  const next = { ...m, seed, nextIdleAt: now + idleGapMs(m, rollGap, now) };
  if (!name) return nothing(next);
  const why = weather.includes(name) ? 'theo trời và giờ' : 'rảnh, tới lịch';
  return {
    memory: record({ ...next, recent: [...m.recent, name].slice(-3) }, now, `cử chỉ ${name} (idle)`, true, why),
    verdict: { gesture: name },
  };
}

function onUserText(m: DirectorMemory, text: string, now: number): Result {
  const cue = gestureForUserMessage(text);
  const active = { ...m, lastActivity: now };
  if (cue === 'console' || cue === 'apologize') {
    const stance: Stance = cue === 'console' ? 'concern' : 'apologetic';
    const negativeUntil = now + styleOf(m.profile).negativeLockMs;
    const why = stance === 'concern' ? 'bạn buồn: dịu và lo cho bạn' : 'bị chê: nhận lỗi';
    return { memory: record({ ...active, stance, negativeUntil }, now, 'lời người dùng', true, why), verdict: { emotion: 'relaxed' } };
  }
  if ((cue === 'relief' || cue === 'chuckle' || isRecovery(text)) && now < m.negativeUntil) {
    const negativeUntil = Math.min(m.negativeUntil, now + GOOD_NEWS_LOCK_MS);
    return nothing(record({ ...active, negativeUntil }, now, 'lời người dùng', true, 'tin vui: sắp vui lại được'));
  }
  return nothing(active);
}

function onEmotion(m: DirectorMemory, emotion: string, now: number): Result {
  const stance = stanceOf(m, now);
  const ask = `cảm xúc ${emotion}`;
  let mapped = emotion;
  let why = 'giữ nguyên';
  if (stance !== 'normal' && (emotion === 'sad' || emotion === 'angry')) {
    mapped = 'relaxed';
    why = stance === 'concern' ? 'đồng cảm, không buồn theo' : 'nhận lỗi, không giận, không rũ';
  } else if (emotion === 'happy' && now < m.negativeUntil) {
    mapped = 'relaxed';
    why = 'còn dư âm chuyện buồn';
  }
  const own = mapped === 'sad' || mapped === 'angry';
  const next = own ? { ...m, stance: 'normal' as const, negativeUntil: now + styleOf(m.profile).negativeLockMs } : m;
  return { memory: record(next, now, ask, mapped === emotion, why), verdict: { emotion: mapped } };
}

export function direct(m: DirectorMemory, event: DirectorEvent, now: number): Result {
  switch (event.type) {
    case 'signals': {
      const signals = { ...m.signals, ...event.signals };
      const talked = signals.listening || signals.speaking || signals.dragging;
      // Người dùng cầm nhân vật lên: chỗ mới là chỗ họ thả, bỏ lệnh đi đang đợi.
      let waitingMove = signals.dragging ? null : m.waitingMove;
      // Đang bận hay vừa hết bận thì nhịp đợi về chỗ tính lại từ đầu.
      const busy = (s: DirectorSignals) => s.listening || s.speaking || s.thinking || s.pending;
      if (waitingMove?.notBefore !== undefined && (busy(m.signals) || busy(signals))) {
        waitingMove = { ...waitingMove, notBefore: now + RETURN_SETTLE_MS };
      }
      return nothing({ ...m, signals, waitingMove, lastActivity: talked ? now : m.lastActivity });
    }
    case 'activity':
      return nothing({ ...m, lastActivity: now });
    case 'user_text':
      return onUserText(m, event.text, now);
    case 'emotion':
      return onEmotion(m, event.emotion, now);
    case 'gesture':
      return onGesture(m, event.name, event.source, now);
    case 'move':
      return onMove(m, event, now);
    case 'tick':
      return onTick(m, event.available, now);
  }
}
