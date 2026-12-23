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
  stateOf,
  styleOf,
  type DirectorEvent,
  type DirectorSignals,
  type GestureSource,
  type MoveRequest,
  type Verdict,
} from './avatarDirector';
import { releaseClashingGesture, type AvatarMood } from './avatarMood';
import { skyFor } from './avatarSky';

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
/** Lúc rảnh không hứng mưa lại quá một lần trong khoảng này. */
export const RAIN_CATCH_GAP_MS = 10 * 60_000;
/** Trời đang mưa/tuyết thì thỉnh thoảng ngẩng nhìn: cách nhau 26–44 s, mỗi lần 3 s, ngẩng 0,3 rad. */
const GLANCE_GAP_S = [26, 18] as const;
const GLANCE_S = 3;
const GLANCE_EASE_S = 0.8;
const GLANCE_RAD = 0.3;
// Hứng tuyết thì nghiêng đầu ngắm bông, từ lúc hai tay đã đưa ra cho tới gần hết động tác.
const SNOW_GAZE_FROM_S = 2.2;
const SNOW_GAZE_TO_S = 5;
const SNOW_GAZE_RAD = 0.14;

export function createDirectorRuntime(host: DirectorHost) {
  const now = host.now ?? (() => Date.now());
  let memory = createDirector(profileFor(''), now(), now() >>> 0);
  let sinceTick = 0;
  let waiting: { name: GestureName; from: number; until: number } | null = null;

  let held: { name: GestureName; source: GestureSource; until: number } | null = null;
  let lastRainCatch = -Infinity;
  const glance = { wait: GLANCE_GAP_S[0] as number, left: 0, weight: 0, count: 0 };

  const snowGaze = { elapsed: 0, weight: 0 };

  function gazeAtSnow(deltaS: number) {
    const sky = skyFor(memory.signals.weather, host.animation.getActiveGesture?.() ?? null);
    snowGaze.elapsed = sky.gesture === 'rain_catch' ? snowGaze.elapsed + deltaS : 0;
    const on = sky.kind === 'snow' && snowGaze.elapsed > SNOW_GAZE_FROM_S && snowGaze.elapsed < SNOW_GAZE_TO_S;
    const step = deltaS / GLANCE_EASE_S;
    snowGaze.weight = on ? Math.min(1, snowGaze.weight + step) : Math.max(0, snowGaze.weight - step);
  }

  function start(name: GestureName) {
    if (name === 'rain_catch') lastRainCatch = now();
    host.animation.playGesture(name);
  }

  function lookAtSky(deltaS: number) {
    const sky = skyFor(memory.signals.weather, null).kind;
    const free =
      !!sky && stateOf(memory, now()) === 'idle' && !host.animation.getActiveGesture?.() && !host.isWalking?.();
    if (free) {
      if (glance.left > 0) glance.left -= deltaS;
      else if ((glance.wait -= deltaS) <= 0) {
        glance.count += 1;
        glance.left = GLANCE_S;
        glance.wait = GLANCE_GAP_S[0] + ((glance.count * 7) % GLANCE_GAP_S[1]);
      }
    } else glance.left = 0;
    const step = deltaS / GLANCE_EASE_S;
    glance.weight = free && glance.left > 0 ? Math.min(1, glance.weight + step) : Math.max(0, glance.weight - step);
  }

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
    start(name);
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
    signals(signals: Partial<DirectorSignals>) {
      send({ type: 'signals', signals });
      // Bị xách hay người dùng đang nói thì không để tay còn đang chạm màn đã tan.
      if ((signals.dragging || signals.listening) && host.animation.getActiveGesture?.()?.startsWith('holo_')) {
        host.animation.releaseGesture?.();
      }
    },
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
    /** Đang có gì rơi quanh nhân vật (xem `avatarSky.ts`). */
    sky: () => skyFor(memory.signals.weather, host.animation.getActiveGesture?.() ?? null),
    /** Góc ngẩng nhìn trời (radian) của khung này. */
    skyPitch: () => glance.weight * glance.weight * (3 - 2 * glance.weight) * GLANCE_RAD,
    /** Góc nghiêng đầu (radian) khi đang hứng tuyết. */
    skyRoll: () => snowGaze.weight * snowGaze.weight * (3 - 2 * snowGaze.weight) * SNOW_GAZE_RAD,
    move: (request: MoveRequest): MoveRequest | null => send({ type: 'move', ...request }).move ?? null,
    /** Gọi mỗi khung; trả lệnh đi đã hoãn nay tới lúc thực hiện. */
    frame(deltaS: number): MoveRequest | null {
      if (waiting && now() >= waiting.from && !host.isWalking?.()) {
        const { name, until } = waiting;
        waiting = null;
        if (now() <= until) start(name);
      }
      if (held && !busyWithUser()) {
        const { name, source, until } = held;
        held = null;
        if (now() <= until) gesture(name, source);
      }
      lookAtSky(deltaS);
      gazeAtSnow(deltaS);
      sinceTick += deltaS;
      if (sinceTick < TICK_S) return null;
      sinceTick = 0;
      const busy = !!host.animation.getActiveGesture?.() || host.isWalking?.() === true;
      const available = busy
        ? []
        : host.mood.filterFidgets(
            [...Object.keys(IDLE_GESTURES), ...WEATHER_GESTURES].filter(
              (key) => has(key) && (key !== 'rain_catch' || now() - lastRainCatch >= RAIN_CATCH_GAP_MS)
            ) as GestureName[]
          );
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
