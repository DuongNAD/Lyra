import { describe, expect, it } from 'vitest';
import {
  BLINK_MAX_INTERVAL_S,
  BLINK_MIN_INTERVAL_S,
  BLINK_TOTAL_S,
  BREATH_CHEST_AMPLITUDE_DEG,
  BREATH_PERIOD_S,
  CONTACT_BONE_PRESETS,
  CROSSFADE_DURATION_S,
  DEG_TO_RAD,
  EYE_LEAD_HEAD_S,
  SACCADE_MAX_INTERVAL_S,
  SACCADE_MIN_INTERVAL_S,
  SWAY_MAX_DEG,
  applyAliveOffsetsToPose,
  createAvatarAliveLayer,
  createCrossfadeTracker,
  evaluateBlinkEnvelope,
  evaluateBreathWave,
  evaluateGestureEnvelope,
  resolveCrossfadeDuration,
  smootherstep,
} from '../../src/utils/avatarMotionSoftener';

function createSeededRng(seed = 13122026): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('avatarMotionSoftener — Phần 1: smootherstep & crossfade theo loại (K210)', () => {
  it('smootherstep bảo đảm biên 0/0.5/1, đơn điệu tăng và vận tốc + gia tốc bằng 0 ở hai đầu', () => {
    expect(smootherstep(-0.5)).toBe(0);
    expect(smootherstep(0)).toBe(0);
    expect(smootherstep(0.5)).toBeCloseTo(0.5, 10);
    expect(smootherstep(1)).toBe(1);
    expect(smootherstep(1.5)).toBe(1);
    expect(smootherstep(Number.NaN)).toBe(0);

    // Đạo hàm bậc 1 và bậc 2 gần 0 và 1 triệt tiêu (mềm hơn nội suy tuyến tính rõ rệt)
    const eps = 0.01;
    expect(smootherstep(eps)).toBeLessThan(0.0001); // tuyến tính là 0.01 (lớn gấp >100 lần!)
    expect(1 - smootherstep(1 - eps)).toBeLessThan(0.0001);

    let prev = -1;
    for (let i = 0; i <= 100; i++) {
      const val = smootherstep(i / 100);
      expect(val).toBeGreaterThanOrEqual(prev);
      prev = val;
    }
  });

  it('đặt đúng thời gian chuyển tiếp theo loại: cử chỉ vào 0.35s, ra 0.50s, đổi trạng thái 0.60s', () => {
    expect(CROSSFADE_DURATION_S.gestureIn).toBe(0.35);
    expect(CROSSFADE_DURATION_S.gestureOut).toBe(0.5);
    expect(CROSSFADE_DURATION_S.stateChange).toBe(0.6);

    expect(resolveCrossfadeDuration('gestureIn')).toBe(0.35);
    expect(resolveCrossfadeDuration('gestureOut')).toBe(0.5);
    expect(resolveCrossfadeDuration('stateChange')).toBe(0.6);
    expect(resolveCrossfadeDuration(0.45)).toBe(0.45);
    expect(resolveCrossfadeDuration(-1)).toBe(0.6);
    expect(resolveCrossfadeDuration(undefined)).toBe(0.6);

    const tracker = createCrossfadeTracker('stateChange');
    expect(tracker.isActive()).toBe(false);
    expect(tracker.getWeight()).toBe(1);

    tracker.start('stateChange');
    expect(tracker.getDuration()).toBe(0.6);
    expect(tracker.isActive()).toBe(true);
    expect(tracker.getWeight()).toBe(0);

    // Sau 0.06s (10%): tuyến tính = 0.10 nhưng smootherstep chỉ ≈ 0.00856 (khởi động rất êm)
    const w10 = tracker.advance(0.06);
    expect(tracker.getLinearProgress()).toBeCloseTo(0.1, 6);
    expect(w10).toBeCloseTo(smootherstep(0.1), 6);
    expect(w10).toBeLessThan(0.02);

    // Giữa hành trình 0.30s (50%): đúng 0.5
    expect(tracker.advance(0.24)).toBeCloseTo(0.5, 6);
    // Hết 0.60s: kết thúc mượt
    expect(tracker.advance(0.3)).toBe(1);
    expect(tracker.isActive()).toBe(false);

    // Kiểm tra reset() và cử chỉ vào 0.35s / ra 0.50s
    tracker.start('gestureIn');
    expect(tracker.getDuration()).toBe(0.35);
    tracker.advance(0.175);
    expect(tracker.getWeight()).toBeCloseTo(0.5, 6);
    tracker.reset();
    expect(tracker.isActive()).toBe(false);
    expect(tracker.getWeight()).toBe(1);
  });

  it('evaluateGestureEnvelope vào 0.35s, giữ 1 ở giữa, ra 0.50s và tự co khi clip ngắn', () => {
    // Clip 2.0s: vào [0..0.35], giữ [0.35..1.50], ra [1.50..2.00]
    expect(evaluateGestureEnvelope(0, 2.0)).toBe(0);
    expect(evaluateGestureEnvelope(0.175, 2.0)).toBeCloseTo(0.5, 6);
    expect(evaluateGestureEnvelope(0.035, 2.0)).toBeLessThan(0.02); // smootherstep đầu vào
    expect(evaluateGestureEnvelope(0.8, 2.0)).toBe(1);
    expect(evaluateGestureEnvelope(1.75, 2.0)).toBeCloseTo(0.5, 6);
    expect(evaluateGestureEnvelope(1.95, 2.0)).toBeLessThan(0.02); // smootherstep đầu ra
    expect(evaluateGestureEnvelope(2.0, 2.0)).toBe(0);

    // Clip rất ngắn 0.6s (< 0.35 + 0.50 = 0.85s): tự co tỉ lệ, đỉnh vẫn đạt ~1 không nhảy bậc
    const peakShort = evaluateGestureEnvelope(0.6 * (0.35 / 0.85), 0.6);
    expect(peakShort).toBeCloseTo(1, 5);
    expect(evaluateGestureEnvelope(-1, 2.0)).toBe(0);
    expect(evaluateGestureEnvelope(0.5, 0)).toBe(0);
  });
});

describe('avatarMotionSoftener — Phần 2: lớp "sống" cộng thêm (K210)', () => {
  it('tạo nhịp thở ngực tổng đúng ~1° với chu kỳ ~4s và mượt ở biên chu kỳ', () => {
    expect(BREATH_CHEST_AMPLITUDE_DEG).toBe(1.0);
    expect(BREATH_PERIOD_S).toBe(4.0);
    expect(evaluateBreathWave(0)).toBeCloseTo(-1, 6);
    expect(evaluateBreathWave(0.42)).toBeCloseTo(1, 6);
    expect(evaluateBreathWave(1)).toBeCloseTo(-1, 6);

    const layer = createAvatarAliveLayer({ rng: createSeededRng(7) });
    let minTotalChestRad = Infinity;
    let maxTotalChestRad = -Infinity;
    const dt = 1 / 60;
    for (let i = 0; i < Math.round(BREATH_PERIOD_S / dt); i++) {
      const sample = layer.update(dt);
      const chestX = sample.boneOffsets.chest?.[0] ?? 0;
      const upperX = sample.boneOffsets.upperChest?.[0] ?? 0;
      const totalMag = Math.abs(chestX + upperX);
      if (totalMag < minTotalChestRad) minTotalChestRad = totalMag;
      if (totalMag > maxTotalChestRad) maxTotalChestRad = totalMag;
    }

    // Biên độ dao động ngực trong 1 chu kỳ 4s ≈ 1.0° (0.01745 rad)
    const amplitudeDeg = (maxTotalChestRad - minTotalChestRad) / DEG_TO_RAD;
    expect(amplitudeDeg).toBeGreaterThan(0.95);
    expect(amplitudeDeg).toBeLessThanOrEqual(1.02);
  });

  it('lắc lư thân/đầu bằng nhiễu tần thấp nằm gọn trong 0.3–0.6° và không lặp cứng', () => {
    const layer = createAvatarAliveLayer({
      rng: createSeededRng(101),
      bodySwayDeg: 0.45,
      headSwayDeg: 0.55,
      breathChestDeg: 0, // cô lập riêng lắc lư
    });

    let maxSpineDeg = 0;
    let maxHeadCombinedDeg = 0;
    const spineSamples: number[] = [];
    for (let i = 0; i < 600; i++) {
      const s = layer.update(1 / 30); // 20 giây ở 30 fps
      const spRoll = Math.abs((s.boneOffsets.spine?.[2] ?? 0) / DEG_TO_RAD);
      const neckYaw = (s.boneOffsets.neck?.[1] ?? 0) / DEG_TO_RAD;
      const headYaw = (s.boneOffsets.head?.[1] ?? 0) / DEG_TO_RAD;
      if (spRoll > maxSpineDeg) maxSpineDeg = spRoll;
      const totalHeadYaw = Math.abs(neckYaw + headYaw);
      if (totalHeadYaw > maxHeadCombinedDeg) maxHeadCombinedDeg = totalHeadYaw;
      if (i % 30 === 0) spineSamples.push(s.boneOffsets.spine?.[2] ?? 0);
    }

    // Có chuyển động sống thực sự (> 0.1°) nhưng không bao giờ vượt 0.6°
    expect(maxSpineDeg).toBeGreaterThan(0.1);
    expect(maxSpineDeg).toBeLessThanOrEqual(SWAY_MAX_DEG + 1e-6);
    expect(maxHeadCombinedDeg).toBeGreaterThan(0.15);
    expect(maxHeadCombinedDeg).toBeLessThanOrEqual(SWAY_MAX_DEG + 1e-6);

    // Nhiễu OpenSimplex không đứng yên hằng số
    const uniqueRounded = new Set(spineSamples.map((v) => v.toFixed(5)));
    expect(uniqueRounded.size).toBeGreaterThan(8);
  });

  it('mắt liếc nhỏ (saccade) 1–3s/lần và mắt đi trước khi đầu quay ~80ms', () => {
    // 1) Kiểm tra tần suất saccade trong 30s (khoảng 10–30 lần cho chu kỳ 1–3s)
    const saccadeLayer = createAvatarAliveLayer({ rng: createSeededRng(42) });
    let saccadeStarts = 0;
    let prevActive = false;
    let lastStartTime = -1;
    const intervals: number[] = [];
    const dt = 0.01;
    for (let step = 1; step <= 3000; step++) {
      const s = saccadeLayer.update(dt);
      if (s.saccadeActive && !prevActive) {
        saccadeStarts++;
        const now = step * dt;
        if (lastStartTime >= 0) intervals.push(now - lastStartTime);
        lastStartTime = now;
      }
      prevActive = s.saccadeActive;
    }
    expect(saccadeStarts).toBeGreaterThanOrEqual(9);
    expect(saccadeStarts).toBeLessThanOrEqual(31);
    for (const iv of intervals) {
      expect(iv).toBeGreaterThanOrEqual(SACCADE_MIN_INTERVAL_S - 0.02);
      expect(iv).toBeLessThanOrEqual(SACCADE_MAX_INTERVAL_S + 0.02);
    }

    // 2) Kiểm tra mắt đi trước đầu đúng ~80 ms (EYE_LEAD_HEAD_S = 0.08s)
    const gazeLayer = createAvatarAliveLayer({
      rng: () => 0.99, // đẩy saccade ra xa 3s để đo sạch tín hiệu quay đầu
      eyeLeadHeadSeconds: EYE_LEAD_HEAD_S,
      breathChestDeg: 0,
    });
    gazeLayer.setHeadTurnTarget(0.25, -0.08);

    // Sau 40 ms (< 80 ms): mắt ĐÃ quay rõ rệt về +0.25, đầu VẪN bằng 0!
    const at40ms = gazeLayer.update(0.04);
    expect(at40ms.eyeYawRad).toBeGreaterThan(0.12);
    expect(at40ms.headTurnYawRad).toBe(0);

    // Sau 75 ms (vẫn < 80 ms): mắt đã tới gần đích, đầu vẫn đứng yên chờ đúng ngưỡng 80 ms
    const at75ms = gazeLayer.update(0.035);
    expect(at75ms.eyeYawRad).toBeCloseTo(0.25, 3);
    expect(at75ms.headTurnYawRad).toBe(0);

    // Sau 260 ms (> 80 ms): đầu đã quay theo rõ rệt và mắt bù ngược (VOR) giảm dần
    let latest = at75ms;
    for (let i = 0; i < 19; i++) latest = gazeLayer.update(0.01);
    expect(latest.headTurnYawRad).toBeGreaterThan(0.1);
    expect(latest.eyeYawRad).toBeLessThan(0.2);

    // Sau khi hoàn tất (> 450 ms): đầu đạt đích 0.25, độ lệch mắt về gần 0
    for (let i = 0; i < 30; i++) latest = gazeLayer.update(0.01);
    expect(latest.headTurnYawRad).toBeCloseTo(0.25, 4);
    expect(latest.headTurnPitchRad).toBeCloseTo(-0.08, 4);
    expect(Math.abs(latest.eyeYawRad)).toBeLessThan(0.005);
  });

  it('chớp mắt ngẫu nhiên trong khoảng 2–6s và tự tắt khi suppressBlink=true', () => {
    expect(evaluateBlinkEnvelope(0)).toBe(0);
    expect(evaluateBlinkEnvelope(0.06)).toBe(1);
    expect(evaluateBlinkEnvelope(BLINK_TOTAL_S)).toBe(0);

    const layer = createAvatarAliveLayer({ rng: createSeededRng(2026) });
    let blinkCount = 0;
    let inBlink = false;
    let lastBlinkStart = -1;
    const blinkIntervals: number[] = [];
    const dt = 0.01;
    for (let step = 1; step <= 4000; step++) {
      const s = layer.update(dt);
      if (s.blinkWeight > 0 && !inBlink) {
        blinkCount++;
        const now = step * dt;
        if (lastBlinkStart >= 0) blinkIntervals.push(now - lastBlinkStart - BLINK_TOTAL_S);
        lastBlinkStart = now;
        inBlink = true;
      } else if (s.blinkWeight === 0) {
        inBlink = false;
      }
    }
    expect(blinkCount).toBeGreaterThanOrEqual(6);
    expect(blinkCount).toBeLessThanOrEqual(20);
    for (const iv of blinkIntervals) {
      expect(iv).toBeGreaterThanOrEqual(BLINK_MIN_INTERVAL_S - 0.05);
      expect(iv).toBeLessThanOrEqual(BLINK_MAX_INTERVAL_S + 0.05);
    }

    // Khi clip sở hữu kênh blink (K212): suppressBlink=true luôn trả 0
    for (let i = 0; i < 800; i++) {
      expect(layer.update(0.01, { suppressBlink: true }).blinkWeight).toBe(0);
    }
  });

  it('tắt hẳn lớp sống trên xương có tiếp xúc (tay chạm cằm / chống hông) để không trượt điểm chạm', () => {
    const layer = createAvatarAliveLayer({
      rng: createSeededRng(99),
      contactPreset: 'chin',
    });

    // Chế độ tay chạm cằm: mọi xương trong CONTACT_BONE_PRESETS.chin bị tắt tuyệt đối
    expect(layer.getMaskedBones().has('head')).toBe(true);
    expect(layer.getMaskedBones().has('chest')).toBe(true);
    const chinSample = layer.update(1.2);
    for (const bone of CONTACT_BONE_PRESETS.chin) {
      expect(chinSample.boneOffsets[bone]).toBeUndefined();
    }

    // Chế độ tay chống hông: spine & tay khoá, nhưng chest/upperChest/head vẫn thở & sống nhẹ
    layer.setContactPreset('hips');
    const hipSample = layer.update(0.8);
    expect(hipSample.boneOffsets.spine).toBeUndefined();
    expect(hipSample.boneOffsets.leftShoulder).toBeUndefined();
    expect(hipSample.boneOffsets.chest).toBeDefined();
    expect(hipSample.boneOffsets.head).toBeDefined();

    // Kiểm tra applyAliveOffsetsToPose bảo toàn xương tiếp xúc chính xác tuyệt đối
    layer.setContactPreset('none');
    layer.setContactBones(['head']);
    const sampleWithHeadLocked = layer.update(0.5);
    expect(sampleWithHeadLocked.boneOffsets.head).toBeUndefined();

    const basePose = {
      chest: [0.05, 0, 0] as const,
      head: [0.1, -0.2, 0.03] as const,
      rightHand: [0.2, 0.3, -0.1] as const,
    };
    const merged = applyAliveOffsetsToPose(
      basePose,
      sampleWithHeadLocked,
      new Set(['rightHand']),
    );
    expect(merged.head).toEqual([0.1, -0.2, 0.03]); // khoá bởi layer
    expect(merged.rightHand).toEqual([0.2, 0.3, -0.1]); // khoá bổ sung
    expect(merged.chest[0]).not.toBe(0.05); // ngực vẫn cộng thở

    // Kiểm tra reset()
    layer.reset();
    const afterReset = layer.update(0);
    expect(afterReset.breathPhase).toBe(0);
    expect(afterReset.headTurnYawRad).toBe(0);
  });
});
