/**
 * Phần nối bộ điều phối vào engine, dùng chung cho `workers/avatarWorker.ts` và
 * `composables/use3DModel.ts`: giữ bộ nhớ, đổi quyết định thành động tác và nét mặt.
 */
import type { GestureName } from '../composables/useAvatarAnimation';
import {
  IDLE_GESTURES,
  createDirector,
  direct,
  familyOf,
  profileFor,
  stanceOf,
  styleOf,
  type DirectorEvent,
  type DirectorSignals,
  type GestureSource,
  type MoveRequest,
  type Verdict,
} from './avatarDirector';
import { releaseClashingGesture, type AvatarMood } from './avatarMood';

export interface DirectorHost {
  animation: {
    playGesture: (name: GestureName) => void;
    releaseGesture?: () => void;
    getActiveGesture?: () => GestureName | null;
    hasClip?: (key: never) => boolean;
    setGestureStyle?: (amplitude: number, speed: number) => void;
  };
  mood: AvatarMood;
  face: { set: (emotion: string, intensity?: number, holdS?: number) => void };
  /** Đang đi thì dừng hẳn rồi mới làm cử chỉ. */
  isWalking?: () => boolean;
  now?: () => number;
}

const TICK_S = 0.25;
/** Thời gian nhả cử chỉ cũ về dáng đứng trước khi vào cử chỉ khác nhóm. */
export const SETTLE_GESTURE_MS = 450;
const WAIT_GESTURE_MS = 6000;
/** Cử chỉ đáp lại lời người dùng: chữ tới lúc còn đang nghe hay nghĩ thì để dành tới khi đáp. */
const REPLY_CUES: ReadonlySet<string> = new Set(['console', 'apologize', 'relief', 'startle', 'chuckle']);
const HOLD_REPLY_MS = 15_000;
const WEATHER_GESTURES = ['yawn', 'rain_catch', 'warm_hands', 'fan_hot'];
const STANCE_FACE_S = 6;

export function createDirectorRuntime(host: DirectorHost) {
  const now = host.now ?? (() => Date.now());
  let memory = createDirector(profileFor(''), now(), now() >>> 0);
  let sinceTick = 0;
  let waiting: { name: GestureName; from: number; until: number } | null = null;

  let held: { name: GestureName; source: GestureSource; until: number } | null = null;
  const busyWithUser = () => memory.signals.listening || memory.signals.thinking;

  function gesture(name: GestureName, source: GestureSource = 'app'): boolean {
    const allowed = send({ type: 'gesture', name, source }).gesture as GestureName | undefined;
    if (allowed) play(allowed);
    else if (REPLY_CUES.has(name) && busyWithUser()) held = { name, source, until: now() + HOLD_REPLY_MS };
    return !!allowed;
  }

  function send(event: DirectorEvent): Verdict {
    const result = direct(memory, event, now());
    memory = result.memory;
    return result.verdict;
  }

  function play(name: GestureName) {
    const active = host.animation.getActiveGesture?.();
    const clash = !!active && familyOf(active) !== familyOf(name);
    if (clash) host.animation.releaseGesture?.();
    if (clash || host.isWalking?.()) {
      waiting = { name, from: now() + (clash ? SETTLE_GESTURE_MS : 0), until: now() + WAIT_GESTURE_MS };
      return;
    }
    waiting = null;
    host.animation.playGesture(name);
  }

  function expression(emotion: string, intensity?: number, holdS?: number) {
    const mapped = send({ type: 'emotion', emotion }).emotion ?? emotion;
    host.face.set(mapped, intensity, holdS);
    host.mood.set(mapped, holdS);
    releaseClashingGesture(host.mood, host.animation);
  }

  const has = (key: string) => host.animation.hasClip?.(key as never) === true;

  return {
    send,
    expression,
    memory: () => memory,
    signals: (signals: Partial<DirectorSignals>) => void send({ type: 'signals', signals }),
    setCharacter(modelPath: string) {
      memory = { ...memory, profile: profileFor(modelPath) };
      const style = styleOf(memory.profile);
      host.animation.setGestureStyle?.(style.amplitude, style.speed);
    },
    userText(text: string) {
      const { emotion } = send({ type: 'user_text', text });
      if (!emotion) return;
      host.face.set(emotion, 0.5, STANCE_FACE_S);
      host.mood.set(emotion, STANCE_FACE_S);
      releaseClashingGesture(host.mood, host.animation);
    },
    gesture,
    move: (request: MoveRequest): MoveRequest | null => send({ type: 'move', ...request }).move ?? null,
    /** Gọi mỗi khung; trả lệnh đi đã hoãn nay tới lúc thực hiện. */
    frame(deltaS: number): MoveRequest | null {
      if (waiting && now() >= waiting.from && !host.isWalking?.()) {
        const { name, until } = waiting;
        waiting = null;
        if (now() <= until) host.animation.playGesture(name);
      }
      if (held && !busyWithUser()) {
        const { name, source, until } = held;
        held = null;
        if (now() <= until) gesture(name, source);
      }
      sinceTick += deltaS;
      if (sinceTick < TICK_S) return null;
      sinceTick = 0;
      const busy = !!host.animation.getActiveGesture?.() || host.isWalking?.() === true;
      const available = busy
        ? []
        : host.mood.filterFidgets([...Object.keys(IDLE_GESTURES), ...WEATHER_GESTURES].filter(has) as GestureName[]);
      const verdict = send({ type: 'tick', available });
      if (verdict.gesture) play(verdict.gesture as GestureName);
      return verdict.move ?? null;
    },
    /** Tâm trạng cho các nhịp mặt nhỏ: đang lo cho bạn hay đang nhận lỗi thì không cười. */
    faceMood: () => (stanceOf(memory, now()) === 'normal' ? host.mood.lingering() : ('sad' as const)),
    restSmile: () => styleOf(memory.profile).smile,
    amplitude: () => styleOf(memory.profile).amplitude,
    stance: () => stanceOf(memory, now()),
  };
}

export type DirectorRuntime = ReturnType<typeof createDirectorRuntime>;
