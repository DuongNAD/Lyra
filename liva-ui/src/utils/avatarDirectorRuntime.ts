/**
 * Phần nối bộ điều phối vào engine, dùng chung cho `workers/avatarWorker.ts` và
 * `composables/use3DModel.ts`: giữ bộ nhớ, đổi quyết định thành động tác và nét mặt.
 */
import { isHeadGesture } from './avatarArmFade';
import type { GestureName } from '../composables/useAvatarAnimation';
import {
  AWAY_AFTER_MS,
  IDLE_GESTURES,
  createDirector,
  direct,
  familyOf,
  fitsThinking,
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
import { IDLE_FIDGETS, IDLE_SMALL, createIdleVariety, pickIdle, postpone } from './avatarIdleVariety';
import { releaseClashingGesture, type AvatarMood } from './avatarMood';
import { skyFor } from './avatarSky';

export interface DirectorHost {
  animation: {
    playGesture: (name: GestureName) => void;
    releaseGesture?: (armHoldS?: number) => void;
    getActiveGesture?: () => GestureName | null;
    hasClip?: (key: never) => boolean;
    setGestureStyle?: (amplitude: number, speed: number) => void;
  };
  mood: AvatarMood;
  face: {
    set: (emotion: string, intensity?: number, holdS?: number) => void;
    defer?: (seconds: number) => void;
  };
  /** Đang đi thì dừng hẳn rồi mới làm cử chỉ. */
  isWalking?: () => boolean;
  now?: () => number;
  /** Máy yếu hoặc "giảm chuyển động": diễn thưa đi. */
  isCalm?: () => boolean;
}

/** Máy từ 4 nhân trở xuống (Pi) hoặc người dùng bật giảm chuyển động. Worker không có `matchMedia`. */
export function defaultCalm(): boolean {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 8;
  return cores <= 4 || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}
/** Còn coi là đang gõ hay rê chuột trong chừng này sau lần cuối. */
const BUSY_HAND_MS = 12_000;
/** Sau lúc nói chuyện, chờ chừng này mới diễn. */
const AFTER_TALK_MS = 8_000;
/** Con trỏ dịch chừng này (tỉ lệ màn hình) mới tính là rê chuột. */
const POINTER_STEP = 0.004;

const TICK_S = 0.25;
/** Thời gian nhả cử chỉ cũ về dáng đứng trước khi vào cử chỉ khác nhóm. */
export const SETTLE_GESTURE_MS = 450;
const WAIT_GESTURE_MS = 6000;
/** Dài hơn quãng chờ một nhịp khung, để cử chỉ kế bắt đầu khi tay còn đứng. */
const ARM_WAIT_S = (SETTLE_GESTURE_MS + 150) / 1000;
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
      !!sky && !atScreen() && !sleeping && stateOf(memory, now()) === 'idle' && !host.animation.getActiveGesture?.() && !host.isWalking?.();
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

  let variety = createIdleVariety(now(), now() >>> 0);
  let character: 'lyra' | 'taygeta' = 'lyra';
  let handAt = -Infinity;
  let pointerAt: { x: number; y: number } | null = null;
  /** Cốc ngủ: không ngáp, hứng mưa, nhìn trời hay diễn động tác đứng yên tới `wake_up`. */
  let sleeping = false;
  const isCalm = host.isCalm ?? defaultCalm;

  /** Người dùng gọi tới: động tác lúc rảnh nhả ngay về dáng đứng. */
  function hush(): void {
    if (waiting?.name.startsWith('fidget_')) waiting = null;
    if (host.animation.getActiveGesture?.()?.startsWith('fidget_')) host.animation.releaseGesture?.();
  }

  function typed(): void {
    handAt = now();
    hush();
    send({ type: 'activity' });
  }
  globalThis.window?.addEventListener?.('keydown', typed);
  const busyWithUser = () => memory.signals.listening || memory.signals.thinking;

  /** Màn ảo đang mở thì Lyra chỉ thở, chớp mắt, liếc: không động tác rảnh, không ngước trời, không đi. */
  const atScreen = () => memory.signals.screen === true;
  const spare = (name: string) =>
    name.startsWith('fidget_') || [...IDLE_SMALL, ...WEATHER_GESTURES, ...Object.keys(IDLE_GESTURES)].includes(name as never);

  /**
   * Người dùng kể chuyện buồn hay chê: cử chỉ vui đang chạy hoặc đang đợi nhả ngay, không đợi
   * `sad_comfort`. "Vui" = cử chỉ mà bảng tâm trạng buồn chặn hoặc đổi; gật, nghiêng, nghĩ thì giữ.
   */
  function dropCheer(): void {
    const cheerful = (name: GestureName) => host.mood.resolveGesture(name, 'sad') !== name;
    if (waiting && cheerful(waiting.name)) waiting = null;
    const active = host.animation.getActiveGesture?.();
    if (active && cheerful(active)) host.animation.releaseGesture?.();
  }

  /**
   * Vào suy nghĩ: cử chỉ còn chạy dở hay đang đợi (vẫy, giơ tay, chống hông…) nhả ngay, không để hai tay
   * dang ra chen giữa đường vào dáng nghĩ. Gật, lắc, nghiêng đầu không đụng tay nên giữ.
   */
  function clearForThought(): void {
    const stays = (name: GestureName) => fitsThinking(name) || isHeadGesture(name);
    if (waiting && !stays(waiting.name)) waiting = null;
    const active = host.animation.getActiveGesture?.();
    if (active && !stays(active)) host.animation.releaseGesture?.();
  }

  /**
   * Bắt đầu nghe hay chờ xác nhận: cử chỉ còn chạy dở hay đang đợi mà không diễn được lúc này (ngó quanh,
   * vuốt tóc…) nhả ngay, để mặt hướng về người dùng và vào đúng dáng của trạng thái.
   */
  function dropUnfit(): void {
    const fits = (name: GestureName) =>
      direct(memory, { type: 'gesture', name, source: 'app' }, now()).verdict.gesture === name;
    if (waiting && !fits(waiting.name)) waiting = null;
    const active = host.animation.getActiveGesture?.();
    if (active && !fits(active)) host.animation.releaseGesture?.();
  }

  function gesture(name: GestureName, source: GestureSource = 'app'): boolean {
    if (atScreen() && (source === 'idle' || name.startsWith('fidget_'))) return false;
    const allowed = send({ type: 'gesture', name, source }).gesture as GestureName | undefined;
    if (allowed) {
      if (allowed === 'sleep_in' || allowed === 'wake_up') sleeping = allowed === 'sleep_in';
      play(allowed);
    }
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
    // Cử chỉ kế có dùng tay thì tay đứng chờ tại chỗ: buông về đứng yên rồi lại giơ lên là một nhịp chúi thừa.
    if (clash) {
      host.animation.releaseGesture?.(isHeadGesture(name) ? 0 : ARM_WAIT_S);
      // Mặt mới vào cùng lúc cử chỉ mới bắt đầu, không đi trước tay.
      host.face.defer?.(SETTLE_GESTURE_MS / 1000);
    }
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

  /** Lịch động tác đứng yên (utils/avatarIdleVariety.ts). */
  function idle(): void {
    const at = now();
    if (atScreen() || stateOf(memory, at) !== 'idle') {
      variety = postpone(variety, at + AFTER_TALK_MS);
      return;
    }
    if (sleeping || waiting || host.animation.getActiveGesture?.() || host.isWalking?.()) return;
    const picked = pickIdle(variety, {
      now: at,
      available: host.mood.filterFidgets([...IDLE_FIDGETS, ...IDLE_SMALL].filter(has) as GestureName[]),
      character,
      sad: stanceOf(memory, at) !== 'normal' || host.mood.lingering() === 'sad',
      busy: at - handAt < BUSY_HAND_MS,
      // Vắng người lâu cũng thưa đi như máy yếu.
      calm: isCalm() || at - memory.lastActivity >= AWAY_AFTER_MS,
    });
    variety = picked.state;
    if (picked.name) gesture(picked.name as GestureName, 'idle');
  }

  return {
    send,
    expression,
    memory: () => memory,
    signals: (signals: Partial<DirectorSignals>) => {
      if (signals.dragging || signals.listening || signals.speaking || signals.thinking || signals.pending) hush();
      send({ type: 'signals', signals });
      if (signals.thinking) clearForThought();
      if (signals.listening || signals.pending) dropUnfit();
      if (signals.screen) {
        hush();
        const active = host.animation.getActiveGesture?.();
        if (waiting && spare(waiting.name)) waiting = null;
        if (active && spare(active)) host.animation.releaseGesture?.();
      }
      // Bị xách thì không để tay còn đang chạm màn đã tan.
      if (signals.dragging && host.animation.getActiveGesture?.()?.startsWith('holo_')) {
        host.animation.releaseGesture?.();
      }
    },
    /** Vị trí con trỏ (tỉ lệ màn hình) mà engine đang nhìn theo. */
    pointer(x: number, y: number) {
      if (pointerAt && Math.hypot(x - pointerAt.x, y - pointerAt.y) >= POINTER_STEP) {
        handAt = now();
        send({ type: 'activity' });
      }
      pointerAt = { x, y };
    },
    /** Người dùng đang gõ (worker không nghe được bàn phím nên luồng chính báo sang). */
    typed,
    dispose: () => globalThis.window?.removeEventListener?.('keydown', typed),
    setCharacter(modelPath: string) {
      character = /taygeta/i.test(modelPath) ? 'taygeta' : 'lyra';
      memory = { ...memory, profile: profileFor(modelPath) };
      const style = styleOf(memory.profile);
      host.animation.setGestureStyle?.(style.amplitude, style.speed);
    },
    userText(text: string) {
      hush();
      const { emotion } = send({ type: 'user_text', text });
      if (!emotion) return;
      host.face.set(emotion, 0.5, STANCE_FACE_S);
      host.mood.set(emotion, STANCE_FACE_S);
      dropCheer();
    },
    gesture,
    /**
     * Tâm trạng cho dáng đứng chờ. Đang nghe, nghĩ, chờ xác nhận thì không: clip tâm trạng có dáng tay,
     * dáng đầu riêng, chen vào dáng của trạng thái.
     */
    idleMood: () => {
      const { listening, thinking, pending } = memory.signals;
      return listening || thinking || pending ? null : host.mood.lingering();
    },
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
      const busy = !!waiting || !!host.animation.getActiveGesture?.() || host.isWalking?.() === true;
      // Một lịch rảnh mỗi lượt: trời đi trước; model có clip `fidget_*` thì lịch đứng yên thay phần
      // cử chỉ rảnh của bộ điều phối, chỉ chạy khi trời không đòi gì.
      const varied = IDLE_FIDGETS.some(has);
      const own = varied ? WEATHER_GESTURES : [...Object.keys(IDLE_GESTURES), ...WEATHER_GESTURES];
      const available = busy || atScreen() || sleeping
        ? []
        : host.mood.filterFidgets(
            own.filter(
              (key) => has(key) && (key !== 'rain_catch' || now() - lastRainCatch >= RAIN_CATCH_GAP_MS)
            ) as GestureName[]
          );
      const verdict = send({ type: 'tick', available });
      if (verdict.gesture) {
        variety = postpone(variety, now() + AFTER_TALK_MS * 2);
        play(verdict.gesture as GestureName);
      } else if (varied) idle();
      return atScreen() ? null : (verdict.move ?? null);
    },
    /** Tâm trạng cho các nhịp mặt nhỏ: đang lo cho bạn hay đang nhận lỗi thì không cười. */
    faceMood: () => (stanceOf(memory, now()) === 'normal' ? host.mood.lingering() : ('sad' as const)),
    restSmile: () => styleOf(memory.profile).smile,
    amplitude: () => styleOf(memory.profile).amplitude,
    stance: () => stanceOf(memory, now()),
  };
}

export type DirectorRuntime = ReturnType<typeof createDirectorRuntime>;
