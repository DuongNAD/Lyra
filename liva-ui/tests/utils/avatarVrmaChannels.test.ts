import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHAT_EMOTION_ADDITIVE_CAP,
  DEFAULT_LOOKAT_PROXY_NAME,
  LIP_SYNC_EXPRESSIONS,
  NATURAL_BLINK_CONFIG,
  applyVrmaChannelsToVrm,
  blendVrmaExpressions,
  createNaturalBlinkController,
  createSpringBoneDtStepper,
  evaluateNaturalBlinkShape,
  extractVrmaChannels,
  quaternionToLookAtDegrees,
  resolveVrmaLookAt,
  sampleLookAtTrackDegrees,
  sampleScalarTrack,
  sampleVrmaChannels,
  type VrmaClipLike,
} from "../../src/utils/avatarVrmaChannels";

function quatFromYawPitchDeg(yawDeg: number, pitchDeg: number): [number, number, number, number] {
  const hy = (yawDeg * Math.PI) / 360;
  const hx = (pitchDeg * Math.PI) / 360;
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  // Thứ tự Euler YXZ: q = qY * qX
  return [cy * sx, sy * cx, -sy * sx, cy * cx];
}

function makeRichVrmaClip(): VrmaClipLike {
  const q0 = quatFromYawPitchDeg(0, 0);
  const q1 = quatFromYawPitchDeg(30, -12);
  const q2 = quatFromYawPitchDeg(-24, 15);
  return {
    name: "lyra_speak_explain_v2",
    duration: 2.0,
    tracks: [
      { name: "Normalized_J_Bip_C_Hips.quaternion", times: [0, 2], values: [0, 0, 0, 1, 0, 0, 0, 1] },
      { name: "VRMExpression_happy.weight", times: [0, 1, 2], values: [0.1, 0.85, 0.2] },
      { name: "VRMExpression_relaxed.weight", times: [0, 1, 2], values: [0.2, 0.3, 0.2] },
      { name: "VRMExpression_surprised.weight", times: [0, 1, 2], values: [0, 0.25, 0] },
      { name: "VRMExpression_blink.weight", times: [0, 0.9, 1.0, 1.1, 2.0], values: [0, 0, 1.0, 0, 0] },
      { name: "VRMExpression_bustLift.weight", times: [0, 1, 2], values: [0, 0.6, 0] },
      {
        name: `${DEFAULT_LOOKAT_PROXY_NAME}.quaternion`,
        times: [0, 1, 2],
        values: [...q0, ...q1, ...q2],
      },
    ],
  };
}

describe("K212 avatarVrmaChannels", () => {
  it("trích xuất đủ kênh biểu cảm (preset + custom), blink và lookAt từ AnimationClip VRMA", () => {
    const clip = makeRichVrmaClip();
    const channels = extractVrmaChannels(clip, {
      expressionManager: {
        getExpressionTrackName: (name) => `VRMExpression_${name}.weight`,
        expressionMap: { happy: {}, relaxed: {}, surprised: {}, blink: {}, bustLift: {} },
      },
    });

    expect(channels.duration).toBeCloseTo(2.0, 5);
    expect(channels.hasExpressionChannel).toBe(true);
    expect(channels.hasBlinkChannel).toBe(true);
    expect(channels.hasLookAtChannel).toBe(true);
    expect(Object.keys(channels.expressions)).toEqual(
      expect.arrayContaining(["happy", "relaxed", "surprised", "blink", "bustLift"]),
    );
    expect(channels.lookAt?.times).toEqual([0, 1, 2]);
  });

  it("chuyển quaternion sang (yawDeg, pitchDeg) khớp Euler YXZ của VRMLookAtQuaternionProxy và SLERP mượt", () => {
    const [qx, qy, qz, qw] = quatFromYawPitchDeg(42.5, -17.25);
    const deg = quaternionToLookAtDegrees(qx, qy, qz, qw);
    expect(deg.yawDeg).toBeCloseTo(42.5, 4);
    expect(deg.pitchDeg).toBeCloseTo(-17.25, 4);

    // Kiểm thử đổi dấu bán cầu (-q biểu diễn cùng phép quay, SLERP vẫn đi cung ngắn nhất)
    const qStart = quatFromYawPitchDeg(0, 0);
    const qPureYawNeg = quatFromYawPitchDeg(40, 0).map((v) => -v);
    const midPure = sampleLookAtTrackDegrees(
      { times: [0, 1], values: [...qStart, ...qPureYawNeg] },
      0.5,
      false,
    );
    expect(midPure.yawDeg).toBeCloseTo(20, 4);
    expect(midPure.pitchDeg).toBeCloseTo(0, 4);

    // Kiểm thử bất biến bán cầu với quay tổ hợp yaw + pitch
    const qComboPos = quatFromYawPitchDeg(40, 10);
    const qComboNeg = qComboPos.map((v) => -v);
    const midPos = sampleLookAtTrackDegrees({ times: [0, 1], values: [...qStart, ...qComboPos] }, 0.5);
    const midNeg = sampleLookAtTrackDegrees({ times: [0, 1], values: [...qStart, ...qComboNeg] }, 0.5);
    expect(midNeg.yawDeg).toBeCloseTo(midPos.yawDeg, 5);
    expect(midNeg.pitchDeg).toBeCloseTo(midPos.pitchDeg, 5);
    expect(midPos.yawDeg).toBeGreaterThan(19.5);
    expect(midPos.yawDeg).toBeLessThan(20.5);

    // Kiểm gimbal lock & quaternion suy biến (0,0,0,0) an toàn
    const zeroDeg = quaternionToLookAtDegrees(0, 0, 0, 0);
    expect(zeroDeg).toEqual({ yawDeg: 0, pitchDeg: 0 });
    const poleQ = quatFromYawPitchDeg(15, 90);
    const poleDeg = quaternionToLookAtDegrees(...poleQ);
    expect(Number.isFinite(poleDeg.yawDeg)).toBe(true);
    expect(poleDeg.pitchDeg).toBeCloseTo(90, 2);
  });

  it("trộn biểu cảm: clip là nền, cảm xúc hội thoại cộng thêm có trần 0,45 và khẩu hình thuần lip-sync", () => {
    const channels = extractVrmaChannels(makeRichVrmaClip());
    // Thêm cố tình track aa vào clip để kiểm chứng lip-sync luôn độc quyền
    channels.expressions.aa = { times: [0, 2], values: [0.9, 0.9] };

    const sample = sampleVrmaChannels(channels, 1.0, { clipWeight: 1.0 });
    const blended = blendVrmaExpressions({
      clipSample: sample,
      chatEmotions: {
        happy: 0.9, // bị chặn cộng tối đa 0,45 -> clamp(0,85 + 0,45) = 1,0
        sad: 0.9, // clip không có sad nhưng clip đang có lớp biểu cảm -> bị giới hạn 0,45
        aa: 0.8, // cảm xúc hội thoại không bao giờ được đè khẩu hình
      },
      lipSyncWeights: {
        aa: 0.62,
        oh: 0.18,
      },
      autoBlinkWeight: 0.95,
    });

    expect(blended.weights.happy).toBeCloseTo(1.0, 5);
    // Cảm xúc clip tự mang mà hội thoại không có thì nhường hẳn; kênh không phải cảm xúc giữ nguyên
    expect(blended.weights.relaxed).toBe(0);
    expect(blended.weights.surprised).toBe(0);
    expect(blended.weights.bustLift).toBeCloseTo(0.6, 5);
    // Cảm xúc hội thoại bị giới hạn khi clip mang kênh biểu cảm
    expect(blended.weights.sad).toBeCloseTo(DEFAULT_CHAT_EMOTION_ADDITIVE_CAP, 5);
    // Khẩu hình aa/ih/ou/ee/oh độc quyền thuộc lip-sync
    expect(blended.weights.aa).toBeCloseTo(0.62, 5);
    expect(blended.weights.oh).toBeCloseTo(0.18, 5);
    for (const v of ["ih", "ou", "ee"] as const) {
      expect(blended.weights[v]).toBe(0);
    }
    expect(LIP_SYNC_EXPRESSIONS).toHaveLength(5);
  });

  it("giữ nhịp chớp mắt nền và lấy max với kênh blink của clip (KHÔNG tắt khi clip có kênh blink)", () => {
    const rich = extractVrmaChannels(makeRichVrmaClip());
    // Tại t = 0.5s, clip blink = 0 nhưng nhịp chớp nền = 0.9 -> phải lấy max(0, 0.9) = 0.9 & autoBlinkEnabled = true!
    const sampleWithZeroClipBlink = sampleVrmaChannels(rich, 0.5, { clipWeight: 1.0 });
    const res1 = blendVrmaExpressions({
      clipSample: sampleWithZeroClipBlink,
      autoBlinkWeight: 0.9,
    });
    expect(res1.autoBlinkEnabled).toBe(true);
    expect(res1.weights.blink).toBeCloseTo(0.9, 5);

    // Tại t = 1.0s, clip blink = 1.0, nền = 0.2 -> lấy max(1.0, 0.2) = 1.0
    const samplePeakBlink = sampleVrmaChannels(rich, 1.0, { clipWeight: 1.0 });
    const resPeak = blendVrmaExpressions({
      clipSample: samplePeakBlink,
      autoBlinkWeight: 0.2,
    });
    expect(resPeak.autoBlinkEnabled).toBe(true);
    expect(resPeak.weights.blink).toBeCloseTo(1.0, 5);

    // Clip chỉ có xương (không có kênh blink và không có kênh biểu cảm)
    const bonesOnly = extractVrmaChannels({
      duration: 1.0,
      tracks: [{ name: "Normalized_J_Bip_C_Hips.quaternion", times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] }],
    });
    const sampleNoBlink = sampleVrmaChannels(bonesOnly, 0.5, { clipWeight: 1.0 });
    const res2 = blendVrmaExpressions({
      clipSample: sampleNoBlink,
      chatEmotions: { happy: 0.8 },
      autoBlinkWeight: 0.77,
    });
    expect(res2.autoBlinkEnabled).toBe(true);
    expect(res2.weights.blink).toBeCloseTo(0.77, 5);
    // Khi clip không có lớp biểu cảm, cảm xúc hội thoại đạt toàn dải [0, 1]
    expect(res2.weights.happy).toBeCloseTo(0.8, 5);
  });

  it("chớp xong mắt mở lại (K212 bổ sung: nhịp nền 2,2–5,5s / 75-35-130ms, tránh kẹt nhắm PropertyMixer)", () => {
    // 1. Kiểm tra hình dạng một nhịp chớp 75ms nhắm / 35ms giữ / 130ms mở (tổng 240ms)
    expect(evaluateNaturalBlinkShape(-0.01)).toBe(0);
    expect(evaluateNaturalBlinkShape(0)).toBe(0);
    expect(evaluateNaturalBlinkShape(0.0375)).toBeCloseTo(0.5, 4);
    expect(evaluateNaturalBlinkShape(0.075)).toBe(1);
    expect(evaluateNaturalBlinkShape(0.095)).toBe(1);
    expect(evaluateNaturalBlinkShape(0.11)).toBe(1);
    expect(evaluateNaturalBlinkShape(0.175)).toBeGreaterThan(0);
    expect(evaluateNaturalBlinkShape(0.175)).toBeLessThan(1);
    expect(evaluateNaturalBlinkShape(0.24)).toBeCloseTo(0, 5);
    expect(evaluateNaturalBlinkShape(0.30)).toBe(0);

    // 2. Kiểm tra thống kê nhịp nền 2,2–5,5 s (trung bình ~3,5 s, có chớp đôi 0,3 s)
    const blinkCtrl = createNaturalBlinkController({ initialDelayS: 0.9 });
    blinkCtrl.sampleAt(200);
    const times = blinkCtrl.getScheduledTimes();
    let doubleCount = 0;
    const mainGaps: number[] = [];
    for (let i = 1; i < times.length; i += 1) {
      const gap = times[i] - times[i - 1];
      if (Math.abs(gap - NATURAL_BLINK_CONFIG.doubleBlinkGapS) < 1e-4) {
        doubleCount += 1;
      } else {
        // Khoảng cách từ lần chớp chính trước (nếu trước đó là chớp đôi thì cộng thêm 0,3s)
        const prevIsDouble =
          i >= 2 && Math.abs(times[i - 1] - times[i - 2] - NATURAL_BLINK_CONFIG.doubleBlinkGapS) < 1e-4;
        mainGaps.push(prevIsDouble ? gap + NATURAL_BLINK_CONFIG.doubleBlinkGapS : gap);
      }
    }
    const meanGap = mainGaps.reduce((a, b) => a + b, 0) / mainGaps.length;
    expect(Math.min(...mainGaps)).toBeGreaterThanOrEqual(NATURAL_BLINK_CONFIG.minIntervalS - 1e-6);
    expect(Math.max(...mainGaps)).toBeLessThanOrEqual(NATURAL_BLINK_CONFIG.maxIntervalS + 1e-6);
    expect(meanGap).toBeGreaterThan(3.0);
    expect(meanGap).toBeLessThan(4.2);
    expect(doubleCount).toBeGreaterThan(0);

    // 3. Mô phỏng khung hình thực tế với clip có kênh blink toàn 0 (bẫy PropertyMixer)
    const zeroBlinkClip = extractVrmaChannels({
      name: "clip_no_bg_blink",
      duration: 5.0,
      tracks: [
        { name: "VRMExpression_happy.weight", times: [0, 5], values: [0.25, 0.25] },
        { name: "VRMExpression_blink.weight", times: [0, 5], values: [0, 0] },
      ],
    });
    const written: Record<string, number> = {};
    const mockVrm = {
      expressionManager: {
        setValue: (name: string, w: number) => {
          written[name] = w;
        },
      },
      lookAt: { target: null, yaw: 0, pitch: 0 },
    };

    const ctrl = createNaturalBlinkController({ initialDelayS: 0.9 });
    let sawFullClose = false;
    let openedAfterClose = false;
    const dt = 1 / 60;
    for (let frame = 0; frame < 180; frame += 1) {
      const t = frame * dt;
      const bgBlink = ctrl.sampleAt(t);
      const clipSample = sampleVrmaChannels(zeroBlinkClip, t, { loop: true, clipWeight: 1 });
      const blended = blendVrmaExpressions({ clipSample, autoBlinkWeight: bgBlink });
      applyVrmaChannelsToVrm(mockVrm, blended, resolveVrmaLookAt({ clipSample }));

      if (written.blink >= 0.99) sawFullClose = true;
      if (sawFullClose && t > 1.25 && written.blink === 0) {
        openedAfterClose = true;
      }
    }
    expect(sawFullClose).toBe(true);
    expect(openedAfterClose).toBe(true);
    // Đảm bảo ở cuối chu kỳ chớp, mắt đang mở hoàn toàn (không bao giờ kẹt nhắm!)
    expect(written.blink).toBe(0);
    ctrl.reset();
    expect(ctrl.advance(0.99)).toBe(1);
  });

  it("nhường lookAt cho clip (gỡ lookAt.target) khi clip có kênh lookAt và trả lại camera khi clip không có", () => {
    const cameraTarget = { id: "main-camera" };
    const rich = extractVrmaChannels(makeRichVrmaClip());

    // Khi clip có lookAt ở t = 1.0s (yaw=30°, pitch=-12°), clipWeight = 1.0
    const sampleFull = sampleVrmaChannels(rich, 1.0, { clipWeight: 1.0 });
    const decisionClip = resolveVrmaLookAt({
      clipSample: sampleFull,
      cameraTarget,
      fallbackGazeDeg: { yawDeg: 4, pitchDeg: 2 },
    });
    expect(decisionClip.mode).toBe("clip");
    expect(decisionClip.clearLookAtTarget).toBe(true);
    expect(decisionClip.target).toBeNull();
    expect(decisionClip.yawDeg).toBeCloseTo(30, 3);
    expect(decisionClip.pitchDeg).toBeCloseTo(-12, 3);

    // Crossfade ở clipWeight = 0.5 trộn mượt giữa fallback và lookAt clip
    const sampleHalf = sampleVrmaChannels(rich, 1.0, { clipWeight: 0.5 });
    const decisionHalf = resolveVrmaLookAt({
      clipSample: sampleHalf,
      cameraTarget,
      fallbackGazeDeg: { yawDeg: 0, pitchDeg: 0 },
    });
    expect(decisionHalf.mode).toBe("clip");
    expect(decisionHalf.yawDeg).toBeCloseTo(15, 3);
    expect(decisionHalf.pitchDeg).toBeCloseTo(-6, 3);

    // Áp lên đối tượng VRM giả lập để kiểm tra ghi đè lookAt.target và hạ overrideBlink "block" -> "blend"
    const setValue = vi.fn();
    const happyExpr: { overrideBlink?: "none" | "block" | "blend" } = { overrideBlink: "block" };
    const fakeVrm = {
      expressionManager: {
        setValue,
        getExpression: (name: string) => (name === "happy" ? happyExpr : null),
      },
      lookAt: { target: cameraTarget as unknown, yaw: 0, pitch: 0 },
    };
    const blended = blendVrmaExpressions({ clipSample: sampleFull, lipSyncWeights: { aa: 0.4 } });
    applyVrmaChannelsToVrm(fakeVrm, blended, decisionClip);
    expect(happyExpr.overrideBlink).toBe("blend");
    expect(fakeVrm.lookAt.target).toBeNull();
    expect(fakeVrm.lookAt.yaw).toBeCloseTo(30, 3);
    expect(fakeVrm.lookAt.pitch).toBeCloseTo(-12, 3);
    expect(setValue).toHaveBeenCalledWith("happy", expect.closeTo(0.85, 4));
    expect(setValue).toHaveBeenCalledWith("aa", expect.closeTo(0.4, 4));

    // Khi không có kênh lookAt: khôi phục camera làm target
    const decisionCam = resolveVrmaLookAt({
      clipSample: sampleVrmaChannels(null, 0.5),
      cameraTarget,
    });
    expect(decisionCam.mode).toBe("camera");
    expect(decisionCam.clearLookAtTarget).toBe(false);
    expect(decisionCam.target).toBe(cameraTarget);
    applyVrmaChannelsToVrm(fakeVrm, blended, decisionCam);
    expect(fakeVrm.lookAt.target).toBe(cameraTarget);
  });

  it("bộ bước lò xo chạy dt thật, chặn đỉnh ngủ tab và tuyệt đối không reset khi đổi clip", () => {
    const stepper = createSpringBoneDtStepper({ maxDtS: 0.1 });
    const r0 = stepper.advanceFromTimestampMs(1000);
    expect(r0.dtS).toBe(0);
    expect(r0.shouldResetSpringBones).toBe(false);

    const r1 = stepper.advanceFromTimestampMs(1016.6667);
    expect(r1.dtS).toBeCloseTo(1 / 60, 4);
    expect(r1.shouldResetSpringBones).toBe(false);

    // Đổi clip giữa chừng: KHÔNG reset lò xo, bước kế tiếp vẫn nối dt thật
    const ch = stepper.notifyClipChanged();
    expect(ch.shouldResetSpringBones).toBe(false);
    expect(ch.clipChangeCount).toBe(1);

    const r2 = stepper.advanceFromTimestampMs(1050);
    expect(r2.dtS).toBeCloseTo(0.0333333, 4);
    expect(r2.shouldResetSpringBones).toBe(false);
    expect(r2.clipChangeCount).toBe(1);

    // Tab ngủ 5 giây -> chặn ở 0,1s, không nổ lò xo và không reset
    const rSpike = stepper.advanceFromTimestampMs(6050);
    expect(rSpike.dtS).toBeCloseTo(0.1, 5);
    expect(rSpike.shouldResetSpringBones).toBe(false);

    // sanitizeRealDt an toàn với NaN/âm
    expect(stepper.sanitizeRealDt(Number.NaN).dtS).toBe(0);
    expect(stepper.sanitizeRealDt(-0.2).dtS).toBe(0);
    expect(stepper.sanitizeRealDt(0.025).dtS).toBeCloseTo(0.025, 5);
    stepper.resetClockForNewModel();
    expect(stepper.advanceFromTimestampMs(9000).clipChangeCount).toBe(0);
  });

  it("an toàn với track vòng lặp, dữ liệu NaN/rỗng và trọng số clip = 0", () => {
    expect(sampleScalarTrack({ times: [], values: [] }, 0.5)).toBe(0);
    expect(sampleScalarTrack({ times: [0], values: [0.7] }, 2.0)).toBeCloseTo(0.7, 5);
    // Vòng lặp loop=true tại t=2.5s trên track [0..2] -> t=0.5s
    expect(sampleScalarTrack({ times: [0, 1, 2], values: [0, 1, 0] }, 2.5, true)).toBeCloseTo(0.5, 5);
    expect(sampleScalarTrack({ times: [0, 1], values: [0.2, 0.8] }, -0.5, true)).toBeCloseTo(0.5, 5);

    // Track chứa NaN bị bỏ qua sạch, không làm hỏng trích xuất
    const dirty = extractVrmaChannels({
      duration: 1,
      tracks: [
        { name: "VRMExpression_happy.weight", times: [0, 1], values: [0.2, Number.NaN] },
        { name: `${DEFAULT_LOOKAT_PROXY_NAME}.quaternion`, times: [0], values: [0, Number.NaN, 0, 1] },
      ],
    });
    expect(dirty.hasExpressionChannel).toBe(false);
    expect(dirty.hasLookAtChannel).toBe(false);

    const zeroSample = sampleVrmaChannels(extractVrmaChannels(makeRichVrmaClip()), 1.0, {
      clipWeight: 0,
    });
    expect(zeroSample.clipOwnsBlink).toBe(false);
    expect(zeroSample.clipOwnsLookAt).toBe(false);
    expect(zeroSample.expressions).toEqual({});
  });
});

describe('cảm xúc hội thoại lấn cảm xúc riêng của clip', () => {
  const clipSample = {
    clipWeight: 1,
    expressions: { happy: 0.52, relaxed: 0.15 },
    lookAt: null,
    hasActiveExpressions: true,
    clipOwnsBlink: false,
    clipOwnsLookAt: false,
  };

  it('giận thì nụ cười trong clip khoanh tay tắt hẳn; không có cảm xúc hội thoại thì giữ nguyên', () => {
    const angry = blendVrmaExpressions({ clipSample, chatEmotions: { angry: 0.6 } }).weights;
    expect(angry.angry).toBeCloseTo(0.45);
    expect(angry.happy).toBe(0);
    expect(angry.relaxed).toBe(0);
    expect(blendVrmaExpressions({ clipSample }).weights.happy).toBeCloseTo(0.52);
  });

  it('nhường dần, không tắt trong một khung', () => {
    const { weights } = blendVrmaExpressions({ clipSample, chatEmotions: { sad: 0.1 } });
    expect(weights.happy).toBeCloseTo(0.26);
  });
});
