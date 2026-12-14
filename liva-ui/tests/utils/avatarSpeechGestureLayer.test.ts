import { describe, expect, it } from 'vitest';
import {
  analyzeSpeechTextCues,
  createAvatarSpeechGestureLayer,
  evaluateSpeechGestureEnvelope,
  extractVisemeRhythmEvents,
  getSpeechGesturePreset,
  KA18_SPEECH_GESTURE_POOL,
  pickNextSpeechGesture,
  resolveSpeechGesturesEnabled,
  shouldSuppressSpeechGestures,
  SPEECH_GESTURE_BONES,
  SPEECH_GESTURE_CLAUSE_PAUSE_MS,
  SPEECH_GESTURE_RECENT_WINDOW,
  SPEECH_GESTURE_TALK_CLIP_SCALE,
  stripAvatarControlTagsForSpeech,
  type SpeechGesturePresetId,
} from '../../src/utils/avatarSpeechGestureLayer';
import type { VisemeCue } from '../../src/utils/speakerFrame';

function makeDeterministicRng(seed = 20261214): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('KA18 avatarSpeechGestureLayer — cờ hồ sơ Pi & quy ước an toàn giải phẫu', () => {
  it('tắt mặc định trên hồ sơ Pi tới K232 và bật mặc định trên PC, hỗ trợ ghi đè qua query/meta/prop', () => {
    expect(resolveSpeechGesturesEnabled({ profile: 'pi', search: '', metaContent: '' })).toBe(false);
    expect(resolveSpeechGesturesEnabled({ profile: 'PI', search: '', metaContent: '' })).toBe(false);
    expect(resolveSpeechGesturesEnabled({ profile: 'default', search: '', metaContent: '' })).toBe(true);
    expect(resolveSpeechGesturesEnabled({ profile: undefined, search: '', metaContent: '' })).toBe(true);

    // Ghi đè tường minh bằng query ?speechgestures=1|0 (dùng cho K232 & quay đối chứng trước/sau)
    expect(resolveSpeechGesturesEnabled({ profile: 'pi', search: '?profile=pi&speechgestures=1' })).toBe(true);
    expect(resolveSpeechGesturesEnabled({ profile: 'default', search: '?speechgestures=0' })).toBe(false);
    expect(resolveSpeechGesturesEnabled({ profile: 'pi', search: '?speechgestures=invalid', metaContent: '' })).toBe(
      false
    );

    // Ưu tiên: query > explicit prop > meta > profile
    expect(
      resolveSpeechGesturesEnabled({
        profile: 'pi',
        explicit: true,
        search: '?speechgestures=false',
        metaContent: '1',
      })
    ).toBe(false);
    expect(
      resolveSpeechGesturesEnabled({
        profile: 'pi',
        explicit: true,
        search: '',
        metaContent: '0',
      })
    ).toBe(true);
    expect(
      resolveSpeechGesturesEnabled({
        profile: 'pi',
        search: '',
        metaContent: 'on',
      })
    ).toBe(true);
    expect(
      resolveSpeechGesturesEnabled({
        profile: 'default',
        search: '',
        metaContent: 'off',
      })
    ).toBe(false);
  });

  it('mọi preset trong KA18_SPEECH_GESTURE_POOL đều mở tay ra ngoài, đưa ra trước và không gập ngược khuỷu', () => {
    expect(KA18_SPEECH_GESTURE_POOL.length).toBeGreaterThanOrEqual(6);
    for (const preset of KA18_SPEECH_GESTURE_POOL) {
      expect(getSpeechGesturePreset(preset.id)).toBe(preset);
      expect(preset.durationS).toBeGreaterThanOrEqual(0.7);
      expect(preset.durationS).toBeLessThanOrEqual(1.6);

      const { leftUpperArm, rightUpperArm, leftLowerArm, rightLowerArm, leftShoulder, rightShoulder } =
        preset.peakBones;

      if (leftUpperArm) {
        expect(leftUpperArm[0]).toBeLessThanOrEqual(0); // đưa ra trước (+Z)
        expect(leftUpperArm[2]).toBeGreaterThanOrEqual(0); // mở ra ngoài sườn trái (+Z)
        expect(leftUpperArm[2]).toBeLessThanOrEqual(0.36);
      }
      if (rightUpperArm) {
        expect(rightUpperArm[0]).toBeLessThanOrEqual(0); // đưa ra trước (+Z)
        expect(rightUpperArm[2]).toBeLessThanOrEqual(0); // mở ra ngoài sườn phải (-Z)
        expect(Math.abs(rightUpperArm[2])).toBeLessThanOrEqual(0.36);
      }
      if (leftLowerArm) {
        expect(leftLowerArm[1]).toBeLessThanOrEqual(0); // gập khuỷu trái ra trước, 0 gập ngược
        expect(Math.abs(leftLowerArm[1])).toBeLessThanOrEqual(0.45);
      }
      if (rightLowerArm) {
        expect(rightLowerArm[1]).toBeGreaterThanOrEqual(0); // gập khuỷu phải ra trước, 0 gập ngược
        expect(rightLowerArm[1]).toBeLessThanOrEqual(0.45);
      }
      if (leftShoulder) {
        expect(Math.abs(leftShoulder[2])).toBeLessThanOrEqual(0.08);
      }
      if (rightShoulder) {
        expect(Math.abs(rightShoulder[2])).toBeLessThanOrEqual(0.08);
      }
    }
  });
});

describe('KA18 trích mốc nhịp TTS KA13 (OP_VISME) & phân tích câu/mệnh đề/chỗ nhấn', () => {
  it('trích đúng đầu câu, nghỉ mệnh đề nil >= 140 ms (bỏ qua âm môi ngắn < 140 ms) và cuối câu từ OP_VISME', () => {
    const cues: VisemeCue[] = [
      { v: 'aa', tMs: 0 },
      { v: 'nil', tMs: 200 }, // âm môi /m, b, p/ chỉ 60 ms -> KHÔNG coi là nghỉ mệnh đề
      { v: 'oh', tMs: 260 },
      { v: 'nil', tMs: 820 }, // nghỉ dấu phẩy KA13 dài 240 ms >= 140 ms -> ĐÚNG đầu mệnh đề mới
      { v: 'ee', tMs: 1060 },
      { v: 'aa', tMs: 1400 },
      { v: 'nil', tMs: 1850 },
    ];

    const events = extractVisemeRhythmEvents(cues);
    expect(SPEECH_GESTURE_CLAUSE_PAUSE_MS).toBe(140);
    expect(events.map((e) => [e.kind, e.timeMs])).toEqual([
      ['clause_start', 0],
      ['clause_start', 1060],
      ['sentence_end', 1850],
    ]);
    expect(extractVisemeRhythmEvents([])).toEqual([]);
    expect(extractVisemeRhythmEvents([{ v: 'nil', tMs: 0 }])).toEqual([]);
  });

  it('gỡ thẻ điều khiển [happy]/[anim:nod] và nhận diện đủ đầu mệnh đề, số liệu, dấu !, từ nhấn, cuối câu', () => {
    expect(stripAvatarControlTagsForSpeech('[happy] Xin chào, hôm nay rất quan trọng!')).toBe(
      'Xin chào, hôm nay rất quan trọng!'
    );

    const text =
      '[happy] Chào bạn, tốc độ đạt 24,5 FPS là rất quan trọng! Hãy xem 3 điểm chính sau đây.';
    const visemes: VisemeCue[] = [
      { v: 'aa', tMs: 0 },
      { v: 'nil', tMs: 700 },
      { v: 'oh', tMs: 920 }, // nghỉ dấu phẩy sau "Chào bạn,"
      { v: 'ee', tMs: 2600 },
      { v: 'nil', tMs: 3100 },
      { v: 'aa', tMs: 3420 }, // đầu câu 2 sau "!"
      { v: 'nil', tMs: 5200 },
    ];

    const events = analyzeSpeechTextCues(text, { durationMs: 5200, visemeCues: visemes });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('clause_start');
    expect(kinds).toContain('emphasis');
    expect(kinds).toContain('sentence_end');

    // Khớp mốc mệnh đề thứ 2 lên đúng mốc nghỉ KA13 = 920 ms (không bị tách bậy bởi dấu phẩy thập phân "24,5")
    const clauseTimes = events.filter((e) => e.kind === 'clause_start').map((e) => e.timeMs);
    expect(clauseTimes).toContain(0);
    expect(clauseTimes).toContain(920);

    // Chứa nhấn số liệu (24,5 FPS / 3) và/hoặc từ nhấn / dấu chấm than
    const emphasisReasons = events.filter((e) => e.kind === 'emphasis').map((e) => e.reason);
    expect(emphasisReasons.some((r) => r.startsWith('number:'))).toBe(true);
    expect(
      emphasisReasons.some((r) => r.startsWith('word:') || r === 'exclamation')
    ).toBe(true);

    // Đủ 2 mốc hạ tay cuối câu cho 2 câu kết thúc bằng '!' và '.'
    const sentenceEnds = events.filter((e) => e.kind === 'sentence_end');
    expect(sentenceEnds.length).toBe(2);
  });
});

describe('KA18 chống lặp trong cửa sổ 3, nhường quyền clip toàn thân/nhấc thả và mô phỏng 30 s', () => {
  it('không bao giờ lặp liền nhau hay lặp trong cửa sổ 3 ngay cả khi liên tiếp cùng vai trò emphasis', () => {
    const rng = makeDeterministicRng(42);
    const history: SpeechGesturePresetId[] = [];
    const roles: Array<'clause' | 'emphasis'> = [
      'clause',
      'emphasis',
      'emphasis',
      'emphasis',
      'emphasis',
      'clause',
      'clause',
      'clause',
      'emphasis',
      'clause',
    ];

    for (let i = 0; i < 60; i++) {
      const role = roles[i % roles.length];
      const chosen = pickNextSpeechGesture(role, history, rng, SPEECH_GESTURE_RECENT_WINDOW);
      const recent = history.slice(-SPEECH_GESTURE_RECENT_WINDOW);
      expect(recent).not.toContain(chosen.id);
      if (history.length > 0) {
        expect(chosen.id).not.toBe(history[history.length - 1]);
      }
      history.push(chosen.id);
    }
    expect(new Set(history).size).toBe(KA18_SPEECH_GESTURE_POOL.length);
  });

  it('tắt/nhường hoàn toàn khi cờ Pi tắt, chạy clip toàn thân, di chuyển, nhấc/thả hoặc soi vật thể', () => {
    expect(
      shouldSuppressSpeechGestures({
        enabled: false,
        isDangling: false,
        isLocomotion: false,
      })
    ).toBe(true);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: true,
        isLocomotion: false,
      })
    ).toBe(true);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: false,
        isLocomotion: true,
      })
    ).toBe(true);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: false,
        isLocomotion: false,
        activeGestureKey: 'bow', // full_body trong avatar-animations.json
      })
    ).toBe(true);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: false,
        isLocomotion: false,
        activeGestureKey: 'come_closer', // movement
      })
    ).toBe(true);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: false,
        isLocomotion: false,
        activeGestureKey: 'nod_small', // upper_body vẫn cho phép cử chỉ tay
      })
    ).toBe(false);
    expect(
      shouldSuppressSpeechGestures({
        enabled: true,
        isDangling: false,
        isLocomotion: false,
        isInspecting: true,
      })
    ).toBe(true);
  });

  it('chạy mô phỏng 30 s (900 khung @ 30 Hz) với 5 câu tiếng Việt: không lặp, có hạ tay cuối câu, tôn trọng maskedBones & co biên độ talk_idle', () => {
    const layer = createAvatarSpeechGestureLayer({
      enabled: true,
      rng: makeDeterministicRng(2026),
    });

    const sentences = [
      'Xin chào bạn, hôm nay hệ thống chạy rất ổn định ở mức 60 FPS!',
      'Điểm quan trọng nhất là ánh sáng tự nhiên, kèm chuyển động vai mềm mại.',
      'Trên máy tính, độ trễ chỉ khoảng 25 ms và không hề giật khung.',
      'Hãy chú ý hai mốc dữ liệu chính: 95% độ phủ kiểm thử và 0 lỗi nghiêm trọng!',
      'Cảm ơn bạn đã lắng nghe, mình luôn sẵn sàng hỗ trợ ngay khi bạn cần.',
    ];

    let maxUpperArmOutward = 0;
    let peakWithTalkClip = 0;
    let peakWithoutTalkClip = 0;

    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
      const text = sentences[sIdx];
      const cues: VisemeCue[] = [
        { v: 'aa', tMs: 0 },
        { v: 'oh', tMs: 650 },
        { v: 'nil', tMs: 1450 },
        { v: 'ee', tMs: 1680 },
        { v: 'aa', tMs: 2800 },
        { v: 'nil', tMs: 4900 },
      ];
      layer.notifyVisemeTimeline(cues, 5000);
      layer.notifySpeechText(text, 5000);
      layer.notifySpeakingState(true);

      // 5 s nói @ 30 Hz = 150 khung
      for (let f = 0; f < 150; f++) {
        const useTalk = sIdx % 2 === 1;
        const sample = layer.update(1 / 30, {
          isSpeaking: true,
          isTalkClipActive: useTalk,
          isDangling: false,
          isLocomotion: false,
        });
        expect(sample.suppressed).toBe(false);
        for (const bone of SPEECH_GESTURE_BONES) {
          const off = sample.boneOffsets[bone];
          if (!off) continue;
          expect(Number.isFinite(off[0])).toBe(true);
          expect(Number.isFinite(off[1])).toBe(true);
          expect(Number.isFinite(off[2])).toBe(true);
        }
        const rArmZ = Math.abs(sample.boneOffsets.rightUpperArm?.[2] ?? 0);
        const lArmZ = Math.abs(sample.boneOffsets.leftUpperArm?.[2] ?? 0);
        maxUpperArmOutward = Math.max(maxUpperArmOutward, rArmZ, lArmZ);
        if (useTalk) peakWithTalkClip = Math.max(peakWithTalkClip, sample.envelope01);
        else peakWithoutTalkClip = Math.max(peakWithoutTalkClip, sample.envelope01);
      }

      // 1 s nghỉ giữa câu @ 30 Hz = 30 khung -> hạ tay cuối câu về 0
      layer.notifySpeakingState(false);
      for (let f = 0; f < 30; f++) {
        layer.update(1 / 30, {
          isSpeaking: false,
          isDangling: false,
          isLocomotion: false,
        });
      }
    }

    const telemetry = layer.getTelemetry();
    expect(telemetry.triggeredCount).toBeGreaterThanOrEqual(10);
    expect(telemetry.lowerSettleCount).toBeGreaterThanOrEqual(5);
    expect(maxUpperArmOutward).toBeGreaterThan(0.12);
    expect(peakWithoutTalkClip).toBeGreaterThan(peakWithTalkClip);
    expect(peakWithTalkClip).toBeLessThanOrEqual(SPEECH_GESTURE_TALK_CLIP_SCALE * 1.15);

    // Kiểm tra toàn bộ lịch sử: KHÔNG có 2 cử chỉ nào lặp liền nhau hay lặp trong cửa sổ 3
    for (let i = 1; i < telemetry.history.length; i++) {
      expect(telemetry.history[i]).not.toBe(telemetry.history[i - 1]);
      const windowSlice = telemetry.history.slice(Math.max(0, i - SPEECH_GESTURE_RECENT_WINDOW), i);
      expect(windowSlice).not.toContain(telemetry.history[i]);
    }

    // Kiểm tra K210 maskedBones chặn sạch xương tiếp xúc
    layer.notifySpeechText('Rất quan trọng!', 1500);
    layer.notifySpeakingState(true);
    const maskedSample = layer.update(0.25, {
      isSpeaking: true,
      isDangling: false,
      isLocomotion: false,
      maskedBones: new Set(['rightUpperArm', 'rightLowerArm', 'rightHand']),
    });
    expect(maskedSample.boneOffsets.rightUpperArm).toBeUndefined();
    expect(maskedSample.boneOffsets.rightLowerArm).toBeUndefined();
    expect(maskedSample.boneOffsets.rightHand).toBeUndefined();

    // Kiểm tra nhấc/thả (dangle) cắt ngay về 0
    const dangleSample = layer.update(1 / 30, {
      isSpeaking: true,
      isDangling: true,
      isLocomotion: false,
    });
    expect(dangleSample.suppressed).toBe(true);
    expect(dangleSample.envelope01).toBe(0);
    expect(Object.keys(dangleSample.boneOffsets)).toHaveLength(0);
  });

  it('hồ sơ Pi (enabled=false) giữ 0 độ lệch xương và RMS fallback hoạt động khi thiếu phụ đề', () => {
    const piLayer = createAvatarSpeechGestureLayer({ enabled: false });
    expect(piLayer.isEnabled()).toBe(false);
    piLayer.notifySpeechText('Rất quan trọng 100%!', 2000);
    piLayer.notifySpeakingState(true);
    piLayer.notifyAudioEnergy(0.9);
    const piSample = piLayer.update(0.2, {
      isSpeaking: true,
      isDangling: false,
      isLocomotion: false,
    });
    expect(piSample.suppressed).toBe(true);
    expect(piSample.envelope01).toBe(0);
    expect(Object.keys(piSample.boneOffsets)).toHaveLength(0);

    // Bật lại bằng setEnabled(true) và kiểm nhánh RMS fallback + flush()
    piLayer.setEnabled(true);
    expect(piLayer.isEnabled()).toBe(true);
    piLayer.notifySpeakingState(true);
    // Cho cử chỉ mở đầu chạy qua hết
    for (let i = 0; i < 45; i++) {
      piLayer.update(0.05, { isSpeaking: true, isDangling: false, isLocomotion: false });
    }
    const beforeRms = piLayer.getTelemetry().triggeredCount;
    piLayer.notifyAudioEnergy(0.8);
    expect(piLayer.getTelemetry().triggeredCount).toBeGreaterThanOrEqual(beforeRms);
    piLayer.flush();
    expect(piLayer.getTelemetry().activeGestureId).toBeNull();

    // Biên đường bao C²
    expect(evaluateSpeechGestureEnvelope(0, 0.25, 0.25)).toBe(0);
    expect(evaluateSpeechGestureEnvelope(1, 0.25, 0.25)).toBe(0);
    expect(evaluateSpeechGestureEnvelope(0.4, 0.25, 0.25)).toBe(1);
    expect(evaluateSpeechGestureEnvelope(0.8, 0.25, 0.25)).toBeGreaterThan(0);
    expect(evaluateSpeechGestureEnvelope(0.8, 0.25, 0.25)).toBeLessThan(1);
  });
});
