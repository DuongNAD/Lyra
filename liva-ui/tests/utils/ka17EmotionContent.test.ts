import { defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AvatarControlTagStream,
  stripAvatarControlTags,
} from '../../src/utils/avatarControlTags';
import {
  DEFAULT_EMOTION_INTENSITY,
  EMOTION_INTENSITY_BY_LEVEL,
  EmotionLayer,
  SPEAKING_EMOTION_CAP,
  resolveEmotionIntensity,
  scaleEmotionForSpeaking,
} from '../../src/utils/avatarEmotionLayer';
import {
  classifyVietnameseSentenceEmotion,
  detectCuriosityIntent,
  extractCompletedSentences,
  inferEmotionIntensityForTag,
  isTechnicalFactualSentence,
  normalizeVietnameseForMatch,
} from '../../src/utils/avatarVietnameseSentiment';
import {
  AvatarEmotionScheduler,
  MIN_EMOTION_SWITCH_INTERVAL_MS,
  resolveEmotionClipKey,
  type EmotionDispatchEvent,
} from '../../src/utils/avatarEmotionScheduler';
import {
  useWidgetAvatarControl,
  type AvatarEngineApi,
} from '../../src/composables/useWidgetAvatarControl';

function makeSink() {
  const values = new Map<string, number>();
  return {
    values,
    setValue(name: string, weight: number) {
      values.set(name, weight);
    },
  };
}

function runFrames(
  layer: EmotionLayer,
  sink: ReturnType<typeof makeSink>,
  seconds: number,
  options: { speaking?: boolean; paused?: boolean } = {}
) {
  const dt = 1 / 60;
  const count = Math.round(seconds / dt);
  for (let i = 0; i < count; i += 1) {
    layer.update(dt, sink, options);
  }
}

describe('KA17 — Cường độ 3 mức (mild / normal / strong) và trần khi đang nói', () => {
  it('phân biệt rõ 3 mức mild < normal < strong cả khi đứng yên lẫn khi đang nói (<= SPEAKING_EMOTION_CAP)', () => {
    const idleMild = resolveEmotionIntensity('mild', false);
    const idleNormal = resolveEmotionIntensity('normal', false);
    const idleStrong = resolveEmotionIntensity('strong', false);
    expect(idleMild).toBe(EMOTION_INTENSITY_BY_LEVEL.mild);
    expect(idleNormal).toBe(DEFAULT_EMOTION_INTENSITY);
    expect(idleStrong).toBe(EMOTION_INTENSITY_BY_LEVEL.strong);
    expect(idleMild).toBeLessThan(idleNormal);
    expect(idleNormal).toBeLessThan(idleStrong);

    const speakMild = resolveEmotionIntensity('mild', true);
    const speakNormal = resolveEmotionIntensity('normal', true);
    const speakStrong = resolveEmotionIntensity('strong', true);
    expect(speakMild).toBeGreaterThan(0.15);
    expect(speakMild).toBeLessThan(speakNormal);
    expect(speakNormal).toBeLessThan(speakStrong);
    expect(speakStrong).toBeCloseTo(SPEAKING_EMOTION_CAP, 5);
    expect(scaleEmotionForSpeaking(1.5)).toBeCloseTo(SPEAKING_EMOTION_CAP, 5);
    expect(scaleEmotionForSpeaking(Number.NaN)).toBe(0);

    // Chạy thực tế qua EmotionLayer::update({ speaking: true }) -> 3 mức không bị dẹt thành 1 giá trị
    const reached: number[] = [];
    for (const level of ['mild', 'normal', 'strong'] as const) {
      const layer = new EmotionLayer();
      const sink = makeSink();
      layer.set('happy', resolveEmotionIntensity(level, false));
      runFrames(layer, sink, 1.0, { speaking: true });
      const w = sink.values.get('happy') ?? 0;
      expect(w).toBeLessThanOrEqual(SPEAKING_EMOTION_CAP + 0.001);
      reached.push(w);
    }
    expect(reached[0]).toBeLessThan(reached[1] - 0.08);
    expect(reached[1]).toBeLessThan(reached[2] - 0.05);
    expect(reached[2]).toBeCloseTo(SPEAKING_EMOTION_CAP, 2);
  });
});

describe('KA17 — Lớp dự phòng phân loại cảm xúc tiếng Việt theo câu', () => {
  it('chuẩn hoá dấu, lọc phủ định, giữ thành ngữ tự phủ định và chặn câu kỹ thuật thuần', () => {
    expect(normalizeVietnameseForMatch('Đã rõ, không sao cả!')).toBe('da ro khong sao ca');
    expect(isTechnicalFactualSentence(normalizeVietnameseForMatch('TLS 1.3 dùng 1-RTT.'))).toBe(true);
    expect(isTechnicalFactualSentence('')).toBe(false);

    // Phủ định -> không bật cảm xúc sai
    expect(classifyVietnameseSentenceEmotion('Hôm nay tôi không vui lắm.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Tôi chẳng buồn chút nào.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Kết quả chưa bất ngờ gì cả.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Tôi không hề ngạc nhiên.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Ồ')).toBeNull();

    // Thành ngữ tự phủ định vẫn nhận đúng
    expect(classifyVietnameseSentenceEmotion('Không sao cả, tôi hiểu mà.')?.emotion).toBe('relaxed');
    expect(classifyVietnameseSentenceEmotion('Thật không tin nổi chuyện vừa xảy ra!')?.emotion).toBe('surprised');
    expect(classifyVietnameseSentenceEmotion('Hành động đó thật không thể chấp nhận.')?.emotion).toBe('angry');

    // Kỹ thuật thuần -> null, không bật biểu cảm giả
    expect(classifyVietnameseSentenceEmotion('TLS 1.3 giảm bắt tay xuống còn 1-RTT.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Lỗi mã HTTP 500 khi chạy API SQLite WAL rất mệt mỏi.')).toBeNull();
    expect(classifyVietnameseSentenceEmotion('Bằng 4.')).toBeNull();

    // Xin lỗi / chúc mừng vẫn kích kể cả khi nhắc tới kỹ thuật
    const x04 = classifyVietnameseSentenceEmotion('Tôi xin lỗi vì sự nhầm lẫn cấu hình TLS trước đó.');
    expect(x04?.emotion).toBe('sad');
    expect(x04?.level).toBe('mild');
    expect(x04?.intentClip).toBe('sad_comfort');

    const congrats = classifyVietnameseSentenceEmotion('Chúc mừng, bản vá Rust đã xanh hoàn toàn.');
    expect(congrats?.emotion).toBe('happy');
    expect(congrats?.level).toBe('strong');
    expect(congrats?.intentClip).toBe('laugh');
  });

  it('đạt >= 80% trên bộ 30 kịch bản tiếng Việt (6 nhóm) và nhận diện sắc thái tò mò', () => {
    const samples: ReadonlyArray<{ sentence: string; expected: ReadonlyArray<string | null> }> = [
      // Vui (5)
      { sentence: 'Chúc mừng, thật tuyệt vời khi hoàn thành đúng hạn.', expected: ['happy'] },
      { sentence: 'Tôi rất vui khi nghe tin vui này.', expected: ['happy'] },
      { sentence: 'Kết quả thật xuất sắc, đáng tự hào.', expected: ['happy'] },
      { sentence: 'Nghe buồn cười quá, vui quá trời luôn.', expected: ['happy'] },
      { sentence: 'Mừng quá, mọi thứ đã hoàn hảo rồi.', expected: ['happy'] },
      // Buồn / đồng cảm (5)
      { sentence: 'Nghe thật nặng nề, tôi hiểu cảm giác lúc này.', expected: ['sad'] },
      { sentence: 'Thành thật chia buồn với mất mát vừa rồi.', expected: ['sad'] },
      { sentence: 'Làm việc tới kiệt sức chắc chắn rất mệt mỏi.', expected: ['sad'] },
      { sentence: 'Thật đáng tiếc khi mọi việc gây thất vọng như vậy.', expected: ['sad'] },
      { sentence: 'Nghe chuyện này buồn quá, tôi rất tiếc.', expected: ['sad'] },
      // Ngạc nhiên (5)
      { sentence: 'Thật bất ngờ khi hiệu suất tăng nhanh như vậy.', expected: ['surprised'] },
      { sentence: 'Thật khó tin là lỗi đó ẩn kỹ đến thế.', expected: ['surprised'] },
      { sentence: 'Không ngờ trời đang nắng lại đổ mưa đá đột ngột.', expected: ['surprised'] },
      { sentence: 'Tôi rất ngạc nhiên trước phát hiện này.', expected: ['surprised'] },
      { sentence: 'Trời ơi, thật không tin nổi kết quả này.', expected: ['surprised'] },
      // Xin lỗi / trấn an (5)
      { sentence: 'Tôi xin lỗi vì sự nhầm lẫn trước.', expected: ['sad'] },
      { sentence: 'Không sao cả, cứ bình tĩnh xử lý từng bước.', expected: ['relaxed'] },
      { sentence: 'Tôi rất tiếc vì để xảy ra sự cố này.', expected: ['sad'] },
      { sentence: 'Hãy hít thở sâu và nghỉ một chút cho đỡ căng thẳng.', expected: ['relaxed'] },
      { sentence: 'Yên tâm, từ từ thôi rồi sẽ ổn.', expected: ['relaxed'] },
      // Kỹ thuật / sự thật thuần (5)
      { sentence: 'Điểm khác biệt chính là TLS 1.3 chỉ cần 1-RTT.', expected: [null] },
      { sentence: 'SQLite WAL cho phép nhiều luồng đọc song song khi ghi.', expected: [null] },
      { sentence: 'Bằng 4.', expected: [null] },
      { sentence: 'Hàm băm SHA-256 xuất ra chuỗi 64 ký tự thập lục phân.', expected: [null] },
      { sentence: 'Tham số fps mặc định trên Pi là 30 khung hình mỗi giây.', expected: [null] },
      // Chào hỏi / chúc ngủ ngon (5)
      { sentence: 'Chúc ngủ ngon và có một giấc ngủ sâu.', expected: ['relaxed'] },
      { sentence: 'Tôi đang nghe.', expected: [null] },
      { sentence: 'Đã rõ.', expected: [null] },
      { sentence: 'Không có gì.', expected: [null] },
      { sentence: 'Hãy thư giãn sau một ngày dài.', expected: ['relaxed'] },
    ];

    let matched = 0;
    for (const item of samples) {
      const got = classifyVietnameseSentenceEmotion(item.sentence)?.emotion ?? null;
      if (item.expected.includes(got)) matched += 1;
    }
    expect(matched).toBeGreaterThanOrEqual(27); // >= 90% (sàn thẻ KA17 >= 80% = 24/30)

    expect(detectCuriosityIntent('Thú vị đấy, để tôi xem nguyên nhân.')).toBe(true);
    expect(detectCuriosityIntent('Chào buổi sáng.')).toBe(false);
    expect(detectCuriosityIntent('Ừ')).toBe(false);
  });

  it('tách ranh giới câu chính xác mà không cắt nhầm số thập phân, phiên bản hay dấu ba chấm', () => {
    const res1 = extractCompletedSentences('Bản 0.2.3 chạy ở 1.5 giây. Câu thứ hai! Câu ba? Đang dở');
    expect(res1.sentences).toEqual(['Bản 0.2.3 chạy ở 1.5 giây.', 'Câu thứ hai!', 'Câu ba?']);
    expect(res1.remainder).toBe(' Đang dở');

    const res2 = extractCompletedSentences('Đợi chút... Xong rồi\nDòng mới');
    expect(res2.sentences).toEqual(['Đợi chút...', 'Xong rồi']);
    expect(res2.remainder).toBe('Dòng mới');
  });

  it('suy luận mức cường độ & clip K219 cho thẻ tường minh từ LLM', () => {
    expect(inferEmotionIntensityForTag('neutral', 'Bất kỳ câu nào.')).toEqual({ level: 'normal' });
    expect(inferEmotionIntensityForTag('happy', 'Chúc mừng, thật tuyệt vời!')).toEqual({
      level: 'strong',
      intentClip: 'laugh',
    });
    expect(inferEmotionIntensityForTag('sad', 'Tôi xin lỗi vì nhầm lẫn.')).toEqual({
      level: 'mild',
      intentClip: 'sad_comfort',
    });
    expect(inferEmotionIntensityForTag('surprised', 'Thật bất ngờ luôn.')).toEqual({
      level: 'strong',
      intentClip: 'surprised_react',
    });
    expect(resolveEmotionClipKey('happy', 'strong')).toBe('laugh');
    expect(resolveEmotionClipKey('happy', 'normal')).toBe('happy');
    expect(resolveEmotionClipKey('sad', 'normal')).toBe('sad_comfort');
    expect(resolveEmotionClipKey('surprised', 'normal')).toBe('surprised_react');
    expect(resolveEmotionClipKey('neutral', 'normal')).toBeNull();
  });
});

describe('KA17 — Bộ điều phối chống nháy >= 1,5 s & hợp nhất 4 clip K219', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('chốt khoảng cách tối thiểu 1 500 ms giữa các lần đổi cảm xúc khác nhau và gộp về cảm xúc mới nhất', () => {
    expect(MIN_EMOTION_SWITCH_INTERVAL_MS).toBe(1_500);
    const events: Array<{ at: number; event: EmotionDispatchEvent }> = [];
    const t0 = Date.now();
    const scheduler = new AvatarEmotionScheduler({
      onApplyEmotion: (event) => events.push({ at: Date.now() - t0, event }),
    });

    // t = 0 ms: sad chạy ngay
    scheduler.scheduleEmotion({ emotion: 'sad', level: 'normal' });
    expect(events).toHaveLength(1);
    expect(events[0].event.emotion).toBe('sad');
    expect(scheduler.getCurrentEmotion()).toBe('sad');

    // t = 400 ms: happy đến quá sớm -> bị hoãn
    vi.advanceTimersByTime(400);
    scheduler.scheduleEmotion({ emotion: 'happy', level: 'strong' });
    expect(events).toHaveLength(1);
    expect(scheduler.hasPendingSwitch()).toBe(true);

    // t = 900 ms: relaxed đến đè lên pending (coalesce -> bỏ happy, giữ relaxed mới nhất)
    vi.advanceTimersByTime(500);
    scheduler.scheduleEmotion({ emotion: 'relaxed', level: 'normal' });
    expect(events).toHaveLength(1);

    // t = 1 499 ms: chưa đủ 1 500 ms -> vẫn chưa đổi
    vi.advanceTimersByTime(599);
    expect(events).toHaveLength(1);

    // t = 1 500 ms: đủ ngưỡng 1 500 ms -> phát relaxed đúng hạn
    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(2);
    expect(events[1].at - events[0].at).toBeGreaterThanOrEqual(MIN_EMOTION_SWITCH_INTERVAL_MS);
    expect(events[1].event.emotion).toBe('relaxed');
    expect(scheduler.hasPendingSwitch()).toBe(false);
  });

  it('lớp dự phòng tiếng Việt cứu câu [neutral]/không thẻ (X04) nhưng không bao giờ đè thẻ rõ của LLM', () => {
    const events: EmotionDispatchEvent[] = [];
    const intents: string[] = [];
    const scheduler = new AvatarEmotionScheduler({
      onApplyEmotion: (e) => events.push(e),
      onIntentClip: (k) => intents.push(k),
    });

    // 1. Trường hợp X04: LLM phát [neutral] cho câu xin lỗi -> dự phòng tiếng Việt cứu sang sad (mild) sau 1.5s
    scheduler.onControlTag({ type: 'emotion', value: 'neutral' });
    scheduler.onVisibleText('Tôi xin lỗi vì sự nhầm lẫn trước.');
    vi.advanceTimersByTime(MIN_EMOTION_SWITCH_INTERVAL_MS);
    expect(events.map((e) => e.emotion)).toEqual(['neutral', 'sad']);
    expect(events[1].explicit).toBe(false);
    expect(events[1].level).toBe('mild');
    expect(events[1].clipKey).toBe('sad_comfort');

    // 2. LLM đã phát thẻ rõ [relaxed] -> dù câu có "nặng nề", không bao giờ bị lớp dự phòng đè sang sad
    scheduler.reset();
    events.length = 0;
    scheduler.onControlTag({ type: 'emotion', value: 'relaxed' });
    scheduler.onVisibleText('Nghe thật nặng nề nhưng rồi sẽ ổn.');
    vi.advanceTimersByTime(2_000);
    expect(events.every((e) => e.emotion === 'relaxed')).toBe(true);

    // 3. Hành động [wave] ở câu chào không bị đè bởi cảm xúc phụ; câu tò mò kế tiếp bật think_curious
    scheduler.reset();
    events.length = 0;
    scheduler.onControlTag({ type: 'action', value: 'wave' });
    scheduler.onVisibleText('Chào buổi sáng, chúc ngủ ngon.');
    expect(events).toHaveLength(0);
    scheduler.onVisibleText('Thú vị đấy, để tôi xem chi tiết.');
    expect(intents).toEqual(['think_curious']);

    // 4. Khi tắt fallback (NC guard) thì X04 không kích hoạt cảm xúc dự phòng
    const noFallbackEvents: EmotionDispatchEvent[] = [];
    const noFallback = new AvatarEmotionScheduler({
      onApplyEmotion: (e) => noFallbackEvents.push(e),
      enableVietnameseFallback: false,
    });
    noFallback.onVisibleText('Tôi xin lỗi vì sự nhầm lẫn trước.');
    noFallback.flush();
    expect(noFallbackEvents).toHaveLength(0);
  });

  it('stream nhiều cảm xúc cắt giữa thẻ [re + laxed] không rò văn bản và reset() huỷ sạch hẹn giờ khi barge-in', () => {
    const tagStream = new AvatarControlTagStream();
    const events: EmotionDispatchEvent[] = [];
    const scheduler = new AvatarEmotionScheduler({
      onApplyEmotion: (e) => events.push(e),
    });

    const rawChunks = [
      '[sad] Nghe thật nặng nề. ',
      '[re',
      'laxed] Hãy nghỉ một chút.',
    ];
    let visible = '';
    for (const raw of rawChunks) {
      const parsed = tagStream.push(raw);
      visible += parsed.text;
      for (const c of parsed.controls) scheduler.onControlTag(c);
      scheduler.onVisibleText(parsed.text);
    }
    visible += tagStream.flush();
    scheduler.flush();

    expect(visible).toBe('Nghe thật nặng nề.  Hãy nghỉ một chút.');
    expect(stripAvatarControlTags(rawChunks.join(''))).toBe(visible);
    expect(visible).not.toMatch(/\[(sad|relaxed|happy|surprised|angry|neutral)\]/);

    // sad chạy ngay (normal), hoàn câu "Nghe thật nặng nề." nâng cường độ sad -> strong (không đổi cảm xúc),
    // còn relaxed chờ đủ 1 500 ms.
    const switches = events.filter((e) => !e.intensityRefinementOnly);
    expect(switches.map((e) => e.emotion)).toEqual(['sad']);
    expect(events.some((e) => e.emotion === 'sad' && e.level === 'strong' && e.intensityRefinementOnly)).toBe(true);
    expect(scheduler.hasPendingSwitch()).toBe(true);

    // Barge-in / lượt mới -> reset() huỷ sạch hẹn giờ pending, không bắn thêm sự kiện nào
    const countBeforeReset = events.length;
    scheduler.reset();
    vi.advanceTimersByTime(5_000);
    expect(events).toHaveLength(countBeforeReset);
    expect(scheduler.getCurrentEmotion()).toBeNull();
  });

  it('nối useWidgetAvatarControl truyền đủ intensity theo mức & 4 clip K219, tôn trọng isThinking và cooldown', () => {
    const engine: AvatarEngineApi = {
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      stopMoving: vi.fn(),
      setWander: vi.fn(),
      setThinking: vi.fn(),
    };
    const isThinking = ref(false);
    const toolPresentationActive = ref(false);
    const engineRef = ref<AvatarEngineApi | null>(engine);
    let api!: ReturnType<typeof useWidgetAvatarControl>;

    const Host = defineComponent({
      setup() {
        api = useWidgetAvatarControl({ isThinking, toolPresentationActive, engineRef });
        return () => null;
      },
    });
    const wrapper = mount(Host);

    // Câu chúc mừng có [happy] -> ban đầu áp happy (normal = 1 tham số tương thích ngược),
    // xong câu nâng lên strong (0.9) + bắn clip K219 `laugh`
    api.handleAvatarControl({ type: 'emotion', value: 'happy' });
    expect(engine.setExpression).toHaveBeenLastCalledWith('happy');
    api.feedAvatarSpokenText('Chúc mừng, thật tuyệt vời!');
    expect(engine.setExpression).toHaveBeenLastCalledWith('happy', EMOTION_INTENSITY_BY_LEVEL.strong, undefined);
    expect(engine.playGesture).toHaveBeenLastCalledWith('laugh', 'model');

    // Sang lượt mới: câu không thẻ mang sắc thái tò mò -> kích `think_curious`
    api.resetAvatarEmotionStream();
    api.feedAvatarSpokenText('Thú vị đấy, để tôi xem.');
    expect(engine.playGesture).toHaveBeenLastCalledWith('think_curious', 'model');

    // Khi đang suy nghĩ (isThinking=true): vẫn cập nhật nét mặt nhưng KHÔNG cắt ngang bằng clip cơ thể
    (engine.playGesture as ReturnType<typeof vi.fn>).mockClear();
    api.resetAvatarEmotionStream();
    isThinking.value = true;
    api.feedAvatarSpokenText('Thật bất ngờ khi phát hiện lỗi này!');
    expect(engine.setExpression).toHaveBeenLastCalledWith(
      'surprised',
      EMOTION_INTENSITY_BY_LEVEL.strong,
      undefined
    );
    expect(engine.playGesture).not.toHaveBeenCalled();

    // Tắt thinking + sang lượt mới -> kích `surprised_react`
    isThinking.value = false;
    api.resetAvatarEmotionStream();
    api.feedAvatarSpokenText('Thật bất ngờ khi phát hiện lỗi này!');
    expect(engine.playGesture).toHaveBeenLastCalledWith('surprised_react', 'model');

    // Sang lượt mới: lời xin lỗi không thẻ -> sad mild (0.42) + `sad_comfort`
    api.resetAvatarEmotionStream();
    api.feedAvatarSpokenText('Tôi xin lỗi vì sự nhầm lẫn trước.');
    expect(engine.setExpression).toHaveBeenLastCalledWith(
      'sad',
      EMOTION_INTENSITY_BY_LEVEL.mild,
      undefined
    );
    expect(engine.playGesture).toHaveBeenLastCalledWith('sad_comfort', 'model');

    wrapper.unmount();
  });
});
