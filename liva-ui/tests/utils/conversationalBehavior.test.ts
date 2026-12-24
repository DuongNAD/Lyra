import { describe, expect, it } from 'vitest';
import {
  CONVERSATIONAL_BEHAVIOR_CONFIG,
  computePcm16NormalizedRms,
  createConversationalBehaviorController,
  createSpeechPauseDetector,
} from '../../src/utils/conversationalBehavior';
import { createNaturalBlinkController } from '../../src/utils/avatarVrmaChannels';

function makeSeededRng(seedStart = 0x13579bdf): () => number {
  let s = seedStart >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe('K241 (KA5 Bước 2) — ConversationalBehaviorController & K212 contextual blink', () => {
  it('khớp đầy đủ bộ thông số khởi điểm có trích nguồn §2.1 & §2.2', () => {
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.eyeShare).toBe(0.6);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.headShare).toBe(0.4);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.clipYieldStartDeg).toBe(30);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.clipYieldFullDeg).toBe(90);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.interruptResetDurationS).toBeLessThanOrEqual(0.25);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.idle.eyeContactProbability).toBe(0.2);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.listening.pauseMinDurationMs).toBe(150);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.listening.backchannelCooldownS).toBe(2.5);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.ackEndS).toBe(0.5);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.poseClipThresholdS).toBe(2.0);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.speaking.turnHoldAvertProb).toBe(0.731);
    expect(CONVERSATIONAL_BEHAVIOR_CONFIG.speaking.endOfTurnNoAvertWindowS).toBe(2.4);
  });

  it('THINKING phân tầng độ trễ đúng 3 mức: 0–0,5 s ack → 0,5–2,0 s rời mắt nhận thức → >= 2,0 s bật clip nghĩ luân phiên', () => {
    const ctrl = createConversationalBehaviorController({ rng: makeSeededRng(42) });

    // Lượt nghĩ 1: kích từ LISTENING để kiểm luôn chớp phản hồi cuối lượt người nghe
    ctrl.setListening(true);
    ctrl.update(0.1);
    ctrl.setListening(false);
    ctrl.setThinking(true);

    // Mức 1 (0–0,5 s): xác nhận "đã nghe"
    const sAck = ctrl.update(0.2);
    expect(sAck.state).toBe('thinking');
    expect(sAck.thinkingTier).toBe('ack');
    // Liếc lên chếch ngay để thấy đã bắt đầu nghĩ.
    expect(sAck.isEyeContact).toBe(false);
    expect(sAck.gazeDirection).toBe('up');
    expect(sAck.thinkingPoseActive).toBe(false);
    expect(sAck.triggeredClip).toBeNull();
    expect(sAck.headPitchRad).toBeGreaterThan(0);
    expect(Math.abs(sAck.headRollRad)).toBeGreaterThan(0);
    // Chớp cuối lượt người nghe qua K212 trong [0,25..0,50 s]
    expect(sAck.contextualBlinkDelayS).not.toBeNull();
    expect(sAck.contextualBlinkDelayS!).toBeGreaterThanOrEqual(0.25);
    expect(sAck.contextualBlinkDelayS!).toBeLessThanOrEqual(0.5);

    // Mức 2 (0,5–2,0 s): rời mắt nhận thức, CHƯA bật clip thinking
    let sCog = sAck;
    for (let i = 0; i < 10; i += 1) {
      sCog = ctrl.update(0.1);
    }
    expect(sCog.thinkingTier).toBe('cognitive_aversion');
    expect(sCog.isEyeContact).toBe(false);
    expect(sCog.gazeDirection).not.toBe('center');
    expect(sCog.thinkingPoseActive).toBe(false);
    expect(sCog.triggeredClip).toBeNull();
    expect(Math.abs(sCog.eyeYawDeg) + Math.abs(sCog.eyePitchDeg)).toBeGreaterThan(2);

    // Mức 3 (>= 2,0 s): kích hoạt tư thế nghĩ ở đúng ngưỡng 2,0 s
    let poseTriggered: string | null = null;
    for (let i = 0; i < 12; i += 1) {
      const s = ctrl.update(0.1);
      if (s.triggeredClip) poseTriggered = s.triggeredClip;
    }
    expect(poseTriggered).toBe('thinking');
    const snap1 = ctrl.getSnapshot();
    expect(snap1.thinkingTier).toBe('pose_clip');
    expect(snap1.thinkingPoseActive).toBe(true);

    // Giữ thêm 6 s để kiểm nhánh luân chuyển liếc nhanh về người xem rồi rời mắt lại trong lúc nghĩ lâu
    let sawCenterGlance = false;
    for (let i = 0; i < 70; i += 1) {
      const s = ctrl.update(0.1);
      if (s.isEyeContact) sawCenterGlance = true;
    }
    expect(sawCenterGlance).toBe(true);

    // Lượt nghĩ 2 dài >= 2,0 s: luân phiên sang `think_curious`
    ctrl.setThinking(false);
    expect(ctrl.getSnapshot().thinkingPoseActive).toBe(false);
    ctrl.setThinking(true);
    let poseTriggered2: string | null = null;
    for (let i = 0; i < 25; i += 1) {
      const s = ctrl.update(0.1);
      if (s.triggeredClip) poseTriggered2 = s.triggeredClip;
    }
    expect(poseTriggered2).toBe('think_curious');
  });

  it('phân bố hướng rời mắt nhận thức ~55% lên / 45% ngang, không nhìn xuống, không vượt trần 20°/28°', () => {
    const rng = makeSeededRng(777);
    const counts = { up: 0, side: 0, down: 0 };
    const trials = 1200;

    for (let i = 0; i < trials; i += 1) {
      const ctrl = createConversationalBehaviorController({ rng });
      ctrl.setThinking(true);
      ctrl.update(0.25);
      ctrl.update(0.25);
      const sample = ctrl.update(0.2);
      if (sample.gazeDirection === 'up') counts.up += 1;
      else if (sample.gazeDirection === 'down') counts.down += 1;
      else if (sample.gazeDirection === 'side_left' || sample.gazeDirection === 'side_right') {
        counts.side += 1;
      }
      // 60% của 28° là 16,8°; 60% của 22° là 13,2°
      expect(Math.abs(sample.eyeYawDeg)).toBeLessThanOrEqual(28 * 0.6 + 0.1);
      expect(Math.abs(sample.eyePitchDeg)).toBeLessThanOrEqual(22 * 0.6 + 0.1);
    }

    expect(counts.up / trials).toBeGreaterThan(0.5);
    expect(counts.up / trials).toBeLessThan(0.6);
    expect(counts.side / trials).toBeGreaterThan(0.4);
    expect(counts.down).toBe(0);
  });

  it('LISTENING: giao mắt ~80%, đưa mắt về <= 200 ms, gật backchannel nod_small có cooldown 2,5 s và chớp cuối lượt', () => {
    const ctrl = createConversationalBehaviorController({ rng: makeSeededRng(101) });

    // Đang rời mắt ở THINKING rồi đột ngột sang LISTENING
    ctrl.setThinking(true);
    for (let i = 0; i < 12; i += 1) ctrl.update(0.1);
    ctrl.setThinking(false);
    ctrl.setListening(true);

    // Trong <= 200 ms mắt phải quay gần hết về trung tâm
    const s200 = ctrl.update(0.2);
    expect(s200.isEyeContact).toBe(true);
    expect(Math.abs(s200.eyeYawDeg)).toBeLessThan(1.0);
    expect(Math.abs(s200.eyePitchDeg)).toBeLessThan(1.0);

    // Ngừng quá ngắn (< 150 ms) → KHÔNG kích gật
    expect(ctrl.notifyUserSpeechPause(100)).toBe(false);
    expect(ctrl.update(0.05).triggeredClip).toBeNull();

    // Ngừng >= 150 ms → kích `nod_small`
    expect(ctrl.notifyUserSpeechPause(180)).toBe(true);
    expect(ctrl.update(0.05).triggeredClip).toBe('nod_small');

    // Trong cửa sổ cooldown 2,5 s → bị chặn
    expect(ctrl.notifyUserSpeechPause(200)).toBe(false);

    // Hết cooldown 2,5 s → kích lại được
    for (let i = 0; i < 26; i += 1) ctrl.update(0.1);
    expect(ctrl.notifyUserSpeechPause(200)).toBe(true);
    expect(ctrl.update(0.05).triggeredClip).toBe('nod_small');

    // Đo thống kê tỉ lệ giao mắt trong 300 s LISTENING
    let contactFrames = 0;
    const totalFrames = 3000;
    for (let i = 0; i < totalFrames; i += 1) {
      if (ctrl.update(0.1).isEyeContact) contactFrames += 1;
    }
    const contactRatio = contactFrames / totalFrames;
    expect(contactRatio).toBeGreaterThan(0.75);
    expect(contactRatio).toBeLessThan(0.92);

    // Rời LISTENING → IDLE phát yêu cầu chớp cuối lượt
    ctrl.setListening(false);
    const sEnd = ctrl.update(0.05);
    expect(sEnd.contextualBlinkDelayS).not.toBeNull();
    expect(sEnd.contextualBlinkDelayS!).toBeGreaterThanOrEqual(0.25);
    expect(sEnd.contextualBlinkDelayS!).toBeLessThanOrEqual(0.5);
  });

  it('SPEAKING: rời mắt giữ lượt đầu câu ~73,1%, nhìn lại camera 500 ms sau ngắt câu > 150 ms, và khóa giao mắt + chớp nhường lượt cuối câu', () => {
    // 1. Tỉ lệ rời mắt giữ lượt đầu câu ~73,1%
    const rng = makeSeededRng(2026);
    let avertedStarts = 0;
    const runs = 500;
    for (let i = 0; i < runs; i += 1) {
      const c = createConversationalBehaviorController({ rng });
      c.setSpeaking(true);
      const s = c.update(0.05);
      if (!s.isEyeContact) avertedStarts += 1;
    }
    const startAvertRate = avertedStarts / runs;
    expect(startAvertRate).toBeGreaterThan(0.67);
    expect(startAvertRate).toBeLessThan(0.79);

    // 2. Trong lúc nói: ranh giới câu mới > 150 ms kéo mắt về camera 500 ms; <= 150 ms bỏ qua
    const ctrl = createConversationalBehaviorController({ rng: () => 0.1 }); // luôn rời mắt đầu câu (< 0.731)
    ctrl.setSpeaking(true);
    expect(ctrl.update(0.1).isEyeContact).toBe(false);
    ctrl.notifySpeechSegmentBoundary(100);
    expect(ctrl.update(0.05).isEyeContact).toBe(false);
    ctrl.notifySpeechSegmentBoundary(220);
    expect(ctrl.update(0.05).isEyeContact).toBe(true);

    // 3. Cấm rời mắt trong 2,4 s cuối câu (remainingUtteranceS <= 2.4)
    const ctrl2 = createConversationalBehaviorController({ rng: makeSeededRng(99) });
    ctrl2.setSpeaking(true);
    const sLate = ctrl2.update(0.1, { remainingUtteranceS: 1.8 });
    expect(sLate.isEyeContact).toBe(true);

    // 4. notifyTurnYield() khóa nhìn về người xem + chớp cuối câu + giữ 1,5 s sau khi dứt tiếng
    ctrl2.notifyTurnYield();
    const sYield = ctrl2.update(0.05);
    expect(sYield.isEyeContact).toBe(true);
    expect(sYield.contextualBlinkDelayS).not.toBeNull();
    expect(ctrl2.getSnapshot().turnYieldLocked).toBe(true);

    ctrl2.setSpeaking(false);
    expect(ctrl2.getState()).toBe('idle');
    expect(ctrl2.isActiveTurn()).toBe(true);
    // Giữ nhìn thẳng trong 1,0 s đầu sau khi dứt tiếng
    for (let i = 0; i < 10; i += 1) {
      expect(ctrl2.update(0.1).isEyeContact).toBe(true);
    }

    // 5. Đo tỉ lệ giao mắt trung bình khi nói dài (~85%), mỗi lần liếc đi 0,5–1,2 s
    const ctrl3 = createConversationalBehaviorController({ rng: makeSeededRng(333) });
    ctrl3.setSpeaking(true);
    let speakContact = 0;
    const aways: number[] = [];
    let away = 0;
    for (let i = 0; i < 3000; i += 1) {
      if (ctrl3.update(0.1).isEyeContact) {
        speakContact += 1;
        if (away) aways.push(away * 0.1);
        away = 0;
      } else away += 1;
    }
    expect(Math.max(...aways.slice(1))).toBeLessThanOrEqual(1.35);
    expect(Math.min(...aways)).toBeGreaterThanOrEqual(0.45);
    const speakRatio = speakContact / 3000;
    expect(speakRatio).toBeGreaterThan(0.75);
    expect(speakRatio).toBeLessThan(0.92);
  });

  it('INTERRUPTED (barge-in): hủy ngay bộ đếm nghĩ & kéo mắt/đầu về người xem trong <= 250 ms', () => {
    const ctrl = createConversationalBehaviorController({ rng: makeSeededRng(55) });
    ctrl.setThinking(true);
    for (let i = 0; i < 25; i += 1) ctrl.update(0.1);
    expect(ctrl.getSnapshot().thinkingPoseActive).toBe(true);
    expect(ctrl.getSnapshot().isEyeContact).toBe(false);

    ctrl.onBargeIn();
    expect(ctrl.getState()).toBe('interrupted');
    expect(ctrl.getSnapshot().thinkingPoseActive).toBe(false);

    let s = ctrl.update(0.05);
    for (let i = 0; i < 4; i += 1) s = ctrl.update(0.05); // tổng 250 ms
    expect(Math.abs(s.eyeYawDeg)).toBeLessThan(0.5);
    expect(Math.abs(s.eyePitchDeg)).toBeLessThan(0.5);
    expect(Math.abs(s.headYawRad)).toBeLessThan(0.02);
    expect(Math.abs(s.headPitchRad)).toBeLessThan(0.02);
    // Hết thời gian reset interrupted → tự trở về idle
    expect(ctrl.getState()).toBe('idle');
  });

  it('IDLE duy trì tỉ lệ giao mắt ~20% để tránh nhìn chằm chằm', () => {
    const ctrl = createConversationalBehaviorController({ rng: makeSeededRng(888) });
    // Chạy 1 000 s IDLE (sau pha chào ban đầu)
    ctrl.update(2.0);
    let contactFrames = 0;
    const total = 10_000;
    for (let i = 0; i < total; i += 1) {
      if (ctrl.update(0.1).isEyeContact) contactFrames += 1;
    }
    const ratio = contactFrames / total;
    expect(ratio).toBeGreaterThan(0.12);
    expect(ratio).toBeLessThan(0.30);
  });

  it('phân bổ 60% mắt / 40% đầu khi có lookAt và chuyển 100% sang đầu khi hasEyeGaze=false; nhường clip VRMA theo smoothstep 30°–90°', () => {
    const ctrlEye = createConversationalBehaviorController({ rng: () => 0.5 }); // hướng ngang
    const ctrlHeadOnly = createConversationalBehaviorController({ rng: () => 0.5 });

    ctrlEye.setThinking(true);
    ctrlHeadOnly.setThinking(true);
    let sEye = ctrlEye.update(0.25);
    let sHeadOnly = ctrlHeadOnly.update(0.25, { hasEyeGaze: false });
    for (let i = 0; i < 20; i += 1) {
      sEye = ctrlEye.update(0.1, { hasEyeGaze: true });
      sHeadOnly = ctrlHeadOnly.update(0.1, { hasEyeGaze: false });
    }

    // Khi có xương mắt/applier: mắt nhận ~60%, đầu nhận ~40%
    const headDegWithEyes = (sEye.headYawRad * 180) / Math.PI;
    expect(Math.abs(sEye.eyeYawDeg)).toBeGreaterThan(Math.abs(headDegWithEyes));
    const ratio = Math.abs(sEye.eyeYawDeg) / (Math.abs(sEye.eyeYawDeg) + Math.abs(headDegWithEyes));
    expect(ratio).toBeCloseTo(0.6, 1);

    // Khi không có lookAt mắt: mắt = 0, đầu gánh 100% (~2,5x so với bản 40%)
    expect(sHeadOnly.eyeYawDeg).toBe(0);
    expect(sHeadOnly.eyePitchDeg).toBe(0);
    expect(Math.abs(sHeadOnly.headYawRad)).toBeGreaterThan(Math.abs(sEye.headYawRad) * 2.0);

    // Nhường quyền clip VRMA: 30° giữ nguyên, 60° giảm một nửa, 90° hoặc clipOwnsHeadOrLookAt=true về 0
    for (let i = 0; i < 15; i += 1) sEye = ctrlEye.update(0.1, { clipHeadAngleDeg: 60 });
    expect(sEye.authorityWeight).toBeCloseTo(0.5, 1);

    for (let i = 0; i < 15; i += 1) sEye = ctrlEye.update(0.1, { clipOwnsHeadOrLookAt: true });
    expect(sEye.authorityWeight).toBeLessThan(0.01);
    expect(Math.abs(sEye.eyeYawDeg)).toBeLessThan(0.1);
    expect(Math.abs(sEye.headYawRad)).toBeLessThan(0.01);

    // reset() đưa toàn bộ trạng thái về mặc định sạch
    ctrlEye.reset();
    expect(ctrlEye.getState()).toBe('idle');
    expect(ctrlEye.getSnapshot().authorityWeight).toBe(1);
  });

  it('K212 requestContextualBlink bảo toàn bất biến mở mí (đỉnh 1,0 → trả đúng 0) và chống dồn chớp', () => {
    const blink = createNaturalBlinkController({ rng: () => 0.99, initialDelayS: 10.0 });
    expect(blink.advance(0.1)).toBe(0);

    // Yêu cầu chớp sau 0,3 s (t = 0,4 s) và 1 yêu cầu trùng 0,05 s sau đó (bị chống dồn)
    const beforeCount = blink.getScheduledTimes().length;
    blink.requestContextualBlink(0.3);
    blink.requestContextualBlink(0.35);
    expect(blink.getScheduledTimes().length).toBe(beforeCount + 1);

    let peak = 0;
    for (let i = 0; i < 60; i += 1) {
      const w = blink.advance(0.01);
      if (w > peak) peak = w;
    }
    expect(peak).toBe(1);
    // Sau 0,6 s (vượt xa 0,3 + 0,24 s), mắt phải mở lại hoàn toàn về 0
    expect(blink.advance(0.05)).toBe(0);
  });

  it('createSpeechPauseDetector phát hiện khoảng ngừng >= 150 ms sau lời nói >= 250 ms, lọc nhiễu ngắn và tự nạp lại', () => {
    const detector = createSpeechPauseDetector();
    const loud = new Int16Array(320).fill(5000); // RMS ≈ 0.153
    const quiet = new Int16Array(320).fill(50); // RMS ≈ 0.0015

    expect(computePcm16NormalizedRms([])).toBe(0);
    expect(computePcm16NormalizedRms([Number.NaN, 0])).toBe(0);
    expect(computePcm16NormalizedRms(loud)).toBeGreaterThan(0.1);

    // Tiếng ồn thoáng 100 ms (< 250 ms) → KHÔNG kích pause
    expect(detector.feedPcm16(loud, 0).pauseDetected).toBe(false);
    expect(detector.feedPcm16(loud, 100).pauseDetected).toBe(false);
    expect(detector.feedPcm16(quiet, 120).pauseDetected).toBe(false);
    expect(detector.feedPcm16(quiet, 350).pauseDetected).toBe(false);

    // Nói thật >= 250 ms → ngừng 100 ms (chưa đủ 150 ms) → ngừng 180 ms (đủ → kích đúng 1 lần)
    detector.reset();
    expect(detector.feedPcm16(loud, 1000).pauseDetected).toBe(false);
    expect(detector.feedPcm16(loud, 1300).pauseDetected).toBe(false);
    expect(detector.feedPcm16(quiet, 1320).pauseDetected).toBe(false);
    expect(detector.feedPcm16(quiet, 1420).pauseDetected).toBe(false);
    const hit = detector.feedPcm16(quiet, 1500);
    expect(hit.pauseDetected).toBe(true);
    expect(hit.pauseDurationMs).toBeGreaterThanOrEqual(150);

    // Tiếp tục im lặng không phát trùng
    expect(detector.feedPcm16(quiet, 1700).pauseDetected).toBe(false);

    // Nói lại >= 250 ms rồi ngừng lại → nạp lại và bắt tiếp
    expect(detector.feedRms(0.2, 2000).pauseDetected).toBe(false);
    expect(detector.feedRms(0.2, 2300).pauseDetected).toBe(false);
    expect(detector.feedRms(0.005, 2350).pauseDetected).toBe(false);
    expect(detector.feedRms(0.005, 2550).pauseDetected).toBe(true);
  });
});
