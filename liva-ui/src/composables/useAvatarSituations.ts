/**
 * Nối tín hiệu của widget (nghe, người dùng nói, câu trả lời, thời tiết, giờ) vào cử chỉ.
 * Mọi cử chỉ đi qua `perform` (đã có cooldown, chặn khi đang nghĩ) và luật tâm trạng ở engine.
 */
import { onScopeDispose, watch, type Ref } from 'vue';
import {
  WELCOME_BACK_AFTER_MS,
  ambientGestures,
  gestureForSpokenSentence,
  gestureForUserMessage,
  startupGesture,
} from '../utils/avatarSituations';
import { extractCompletedSentences } from '../utils/avatarVietnameseSentiment';
import type { GroundWeather } from '../utils/groundWeather';

export const STARTUP_GREET_DELAY_MS = 6_000;
export const LISTEN_TILT_DELAY_MS = 2_600;
export const AMBIENT_MIN_MS = 4 * 60_000;
export const AMBIENT_MAX_MS = 9 * 60_000;
/** Giữa hai cử chỉ khi nói: nói nhiều mà tay đổi liên tục thì thành múa rối. */
export const SPEECH_GESTURE_GAP_MS = 9_000;

export interface UseAvatarSituationsOptions {
  perform: (intent: string) => boolean;
  isListening: Ref<boolean>;
  isBusy: () => boolean;
  weather: Ref<GroundWeather | null>;
  now?: () => number;
  rng?: () => number;
}

export function useAvatarSituations(options: UseAvatarSituationsOptions) {
  const now = options.now ?? (() => Date.now());
  const rng = options.rng ?? (() => Math.random()); // NOSONAR
  let lastActivity = now();
  let lastSpeechGesture = -Infinity;
  let sentenceBuffer = '';
  let listenTimer: ReturnType<typeof setTimeout> | null = null;
  let ambientTimer: ReturnType<typeof setTimeout> | null = null;
  const hour = () => new Date(now()).getHours();

  const clearListenTimer = () => {
    if (listenTimer) clearTimeout(listenTimer);
    listenTimer = null;
  };

  const startupTimer = setTimeout(() => {
    if (!options.isBusy()) options.perform(startupGesture(hour()));
  }, STARTUP_GREET_DELAY_MS);

  function scheduleAmbient() {
    ambientTimer = setTimeout(() => {
      scheduleAmbient();
      if (options.isBusy()) return;
      const pool = ambientGestures(options.weather.value, hour());
      if (pool.length) options.perform(pool[Math.floor(rng() * pool.length)]);
    }, AMBIENT_MIN_MS + rng() * (AMBIENT_MAX_MS - AMBIENT_MIN_MS));
  }
  scheduleAmbient();

  /** Đánh dấu người dùng vừa tương tác; `true` nếu đã đón họ quay lại. */
  function noteActivity(): boolean {
    const away = now() - lastActivity >= WELCOME_BACK_AFTER_MS;
    lastActivity = now();
    return away && options.perform('welcome_back');
  }

  watch(options.isListening, (listening) => {
    clearListenTimer();
    if (!listening || noteActivity()) return;
    listenTimer = setTimeout(() => {
      if (options.isListening.value) options.perform('listen_tilt');
    }, LISTEN_TILT_DELAY_MS);
  });

  function onUserMessage(text: string) {
    sentenceBuffer = '';
    if (noteActivity()) return;
    const gesture = gestureForUserMessage(text);
    if (gesture) options.perform(gesture);
  }

  function onSpokenText(chunk: string) {
    const { sentences, remainder } = extractCompletedSentences(sentenceBuffer + chunk);
    sentenceBuffer = remainder;
    for (const sentence of sentences) {
      if (now() - lastSpeechGesture < SPEECH_GESTURE_GAP_MS) return;
      const gesture = gestureForSpokenSentence(sentence);
      if (gesture && options.perform(gesture)) lastSpeechGesture = now();
    }
  }

  function dispose() {
    clearTimeout(startupTimer);
    if (ambientTimer) clearTimeout(ambientTimer);
    ambientTimer = null;
    clearListenTimer();
  }
  onScopeDispose(dispose);

  return { onUserMessage, onSpokenText, dispose };
}
