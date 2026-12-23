import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import {
  ambientGestures,
  gestureForSpokenSentence,
  gestureForUserMessage,
  isRecovery,
  startupGesture,
  WELCOME_BACK_AFTER_MS,
} from '../../src/utils/avatarSituations';
import {
  LISTEN_TILT_DELAY_MS,
  SPEECH_GESTURE_GAP_MS,
  useAvatarSituations,
} from '../../src/composables/useAvatarSituations';
import {
  getAvatarAnimationByKey,
  LYRA_R20_CLIP_KEYS,
  resolveLyraClipForIntent,
} from '../../src/utils/avatarAnimationRegistry';
import { AvatarMood, MOOD_GESTURE_RULES } from '../../src/utils/avatarMood';

describe('chọn cử chỉ theo tình huống', () => {
  it('đọc chữ có dấu, không nhầm "đó" với "dở"', () => {
    expect(gestureForUserMessage('Bạn giỏi quá!')).toBe('chuckle');
    expect(gestureForUserMessage('Hôm nay mình buồn quá')).toBe('console');
    expect(gestureForUserMessage('Sai rồi, làm lại đi')).toBe('apologize');
    expect(gestureForUserMessage('May quá, chạy được rồi')).toBe('relief');
    expect(gestureForUserMessage('Wow, thật á?')).toBe('startle');
    expect(gestureForUserMessage('Cái đó quá lớn')).toBeNull();
    expect(gestureForUserMessage('Mở giúp tệp báo cáo')).toBeNull();
  });

  it.each([
    ['Mình buồn cười quá', 'chuckle'],
    ['Buồn cười ghê haha', 'chuckle'],
    ['Mình buồn ngủ', null],
    ['Buồn ngủ quá đi', null],
    ['Em buồn nôn quá', null],
    ['Mình không buồn đâu', null],
    ['Không còn buồn quá nữa', null],
    ['Hết buồn quá rồi', null],
    ['Mình không thấy mệt quá', null],
    ['Chẳng buồn cười chút nào', null],
    ['Không hay quá', null],
    ['Cười muốn khóc luôn', null],
    ['Vui đến phát khóc', null],
    ['Mình buồn lắm', 'console'],
    ['Buồn quá à', 'console'],
    ['Mình muốn khóc', 'console'],
    ['Áp lực quá', 'console'],
    ['Không đúng rồi', 'apologize'],
  ])('câu dễ lẫn "%s" -> %s', (text, gesture) => {
    expect(gestureForUserMessage(text)).toBe(gesture);
  });

  it('câu đang nói: đếm ý, chân thành, giải thích', () => {
    expect(gestureForSpokenSentence('Đầu tiên, bạn mở cài đặt.')).toBe('talk_count');
    expect(gestureForSpokenSentence('Mình hiểu cảm giác đó.')).toBe('talk_sincere');
    expect(gestureForSpokenSentence('Nghĩa là máy đang bận.')).toBe('talk_open');
    expect(gestureForSpokenSentence('Đã mở tệp.')).toBeNull();
  });

  it('thời tiết và giờ', () => {
    expect(ambientGestures({ kind: 'rain', isDay: true, temperatureC: 26 }, 14)).toEqual(['rain_catch']);
    expect(ambientGestures({ kind: 'snow', isDay: true, temperatureC: 0 }, 10)).toEqual(['rain_catch', 'warm_hands']);
    expect(ambientGestures({ kind: 'clear', isDay: true, temperatureC: 14 }, 9)).toEqual(['warm_hands']);
    expect(ambientGestures({ kind: 'clear', isDay: true, temperatureC: 36 }, 13)).toEqual(['fan_hot']);
    expect(ambientGestures(null, 23)).toEqual(['yawn']);
    expect(ambientGestures({ kind: 'clear', isDay: true }, 10)).toEqual([]);
    expect(startupGesture(8)).toBe('welcome_back');
    expect(startupGesture(2)).toBe('yawn');
  });

  it('mỗi khoá mới có clip, ý định và được mọi luật tâm trạng nhận diện', () => {
    for (const key of LYRA_R20_CLIP_KEYS) {
      expect(getAvatarAnimationByKey(key)?.clip).toBe(`/animations/lyra/lyra_${key}.vrma`);
      expect(resolveLyraClipForIntent(key)).toBe(key);
    }
    for (const rules of Object.values(MOOD_GESTURE_RULES)) {
      for (const next of Object.values(rules)) {
        if (next) expect(getAvatarAnimationByKey(next) ?? next).toBeTruthy();
      }
    }
    const mood = new AvatarMood();
    mood.set('sad', 5);
    expect(mood.resolveGesture('chuckle')).toBeNull();
    expect(mood.resolveGesture('welcome_back')).toBe('wave_soft');
    expect(mood.resolveGesture('console')).toBe('console');
    expect(mood.resolveGesture('startle')).toBeNull();
    mood.set('happy', 5);
    expect(mood.resolveGesture('console')).toBeNull();
    expect(mood.resolveGesture('yawn')).toBeNull();
    mood.set('angry', 5);
    expect(mood.resolveGesture('rain_catch')).toBeNull();
    expect(mood.resolveGesture('tuck_hair')).toBeNull();
  });
});

describe('useAvatarSituations', () => {
  afterEach(() => vi.useRealTimers());

  function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 23, 10, 0, 0));
    const performed: string[] = [];
    const isListening = ref(false);
    const scope = effectScope();
    const api = scope.run(() =>
      useAvatarSituations({
        perform: (intent) => {
          performed.push(intent);
          return true;
        },
        isListening,
        isBusy: () => false,
        weather: ref({ kind: 'rain' as const, isDay: true }),
        rng: () => 0,
      })
    )!;
    return { api, performed, isListening, scope };
  }

  it('chào lúc mở, nghiêng đầu khi nghe lâu, hứng mưa lúc rảnh, dừng sạch', async () => {
    const { performed, isListening, scope } = setup();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(performed).toEqual(['welcome_back']);
    isListening.value = true;
    await nextTick();
    await vi.advanceTimersByTimeAsync(LISTEN_TILT_DELAY_MS);
    expect(performed).toContain('listen_tilt');
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(performed).toContain('rain_catch');
    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('đón người quay lại một lần, cử chỉ khi nói có giãn cách', async () => {
    const { api, performed, scope } = setup();
    api.onUserMessage('giỏi quá');
    vi.setSystemTime(Date.now() + WELCOME_BACK_AFTER_MS);
    api.onUserMessage('giỏi quá');
    api.onSpokenText('Nghĩa là thế này. Đầu tiên là vậy. ');
    vi.setSystemTime(Date.now() + SPEECH_GESTURE_GAP_MS);
    api.onSpokenText('Đầu tiên là mở máy. ');
    expect(performed).toEqual(['chuckle', 'welcome_back', 'talk_open', 'talk_count']);
    scope.stop();
  });
});

describe('phủ định và câu dễ lẫn', () => {
  it.each([
    ['mình không buồn đâu', null],
    ['mình không còn buồn nữa', null],
    ['buồn ngủ quá', null],
    ['hết buồn rồi', null],
    ['đỡ mệt rồi', null],
    ['mình chưa hết buồn', 'console'],
    ['vẫn chưa đỡ mệt', 'console'],
    ['câu đó không sai rồi còn gì', null],
    ['buồn cười ghê', 'chuckle'],
    ['mình buồn quá', 'console'],
  ])('%s → %s', (text, expected) => {
    expect(gestureForUserMessage(text)).toBe(expected);
  });
});

it.each([['hết buồn rồi', true], ['đỡ mệt rồi', true], ['mình chưa hết buồn', false], ['mình buồn quá', false]])(
  'tin đã đỡ: %s → %s',
  (text, expected) => expect(isRecovery(text)).toBe(expected),
);
