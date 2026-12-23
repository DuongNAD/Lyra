import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it, vi } from 'vitest';
import {
  GAZE_CONFIG,
  createGazeController,
  hasEyeGaze,
  stepAvatarGaze,
  tuneEyeRange,
  type EngineGazeState,
  type GazeStepInput,
} from '../../src/utils/avatarGaze';
import { createNaturalBlinkController, evaluateNaturalBlinkShape } from '../../src/utils/avatarVrmaChannels';

const DT = 1 / 120;
const input = (over: Partial<GazeStepInput> = {}): GazeStepInput => ({
  yawDeg: 0,
  pitchDeg: 0,
  headYawDeg: 0,
  headPitchDeg: 0,
  followHead: false,
  tracking: false,
  ...over,
});
const run = (g: ReturnType<typeof createGazeController>, seconds: number, i: GazeStepInput) => {
  let out = g.step(DT, i);
  for (let t = DT * 1.5; t < seconds; t += DT) out = g.step(DT, i);
  return out;
};
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const boneVrm = (lookDownBinds = 0) => {
  const map = () => ({ inputMaxValue: 90, outputScale: 10 });
  return {
    lookAt: {
      applier: {
        humanoid: { getRawBoneNode: () => ({}) },
        expressions: undefined,
        rangeMapHorizontalInner: map(),
        rangeMapHorizontalOuter: map(),
        rangeMapVerticalDown: map(),
        rangeMapVerticalUp: map(),
        lookDownBinds,
      },
    },
  } as unknown as VRM;
};
const morphlessVrm = {
  lookAt: { applier: { expressions: { getExpression: () => ({ binds: [] }) } } },
} as unknown as VRM;

describe('avatarGaze — mắt nhảy trước, đầu theo sau', () => {
  it('mắt nhảy xong trong 40–80 ms rồi giữ; đầu bù dần 200–400 ms và mắt về gần giữa hốc', () => {
    expect(GAZE_CONFIG.jumpS).toBeGreaterThanOrEqual(0.04);
    expect(GAZE_CONFIG.jumpS).toBeLessThanOrEqual(0.08);
    const g = createGazeController(() => 0.99);
    const i = input({ yawDeg: 20, followHead: true });
    const early = run(g, 0.03, i);
    expect(early.yawDeg).toBeGreaterThan(2);
    expect(early.yawDeg).toBeLessThan(18);
    const jumped = run(g, 0.04, i);
    expect(jumped.yawDeg + jumped.headYawDeg).toBeCloseTo(20, 1);
    expect(jumped.headYawDeg).toBeLessThan(8 * 0.5);
    const settled = run(g, 0.35, i);
    expect(settled.headYawDeg).toBeGreaterThan(8 * 0.9);
    expect(settled.yawDeg).toBeCloseTo(20 - settled.headYawDeg, 5);
    expect(settled.yawDeg).toBeLessThan(jumped.yawDeg - 3);
  });

  it('đầu lớp hội thoại quay tới đâu mắt bù tới đó; đổi nhỏ hơn deadzone thì giữ yên', () => {
    const g = createGazeController(() => 0.99);
    run(g, 0.2, input({ yawDeg: 20 }));
    expect(run(g, 0.1, input({ yawDeg: 20, headYawDeg: 8 })).yawDeg).toBeCloseTo(12, 5);
    expect(run(g, 0.1, input({ yawDeg: 21 })).yawDeg).toBeCloseTo(20, 5);
  });

  it('đích chạy liên tục (con trỏ) vẫn bám kịp, không bị khởi động lại mỗi khung', () => {
    const g = createGazeController(() => 0.99);
    let out = g.step(DT, input());
    for (let k = 1; k <= 60; k += 1) out = g.step(DT, input({ yawDeg: k * 0.5 }));
    expect(out.yawDeg).toBeGreaterThan(30 - 0.5 * (GAZE_CONFIG.jumpS / DT) - 2);
  });

  it('kẹp góc mắt trong biên; face tracking bám mượt, không nhảy', () => {
    const g = createGazeController(() => 0.99);
    expect(run(g, 0.2, input({ yawDeg: 90, pitchDeg: -90 }))).toMatchObject({
      yawDeg: GAZE_CONFIG.eyeLimitDeg,
      pitchDeg: -GAZE_CONFIG.eyeLimitDeg,
    });
    const t = createGazeController(() => 0);
    const out = run(t, 0.06, input({ yawDeg: 20, tracking: true }));
    expect(out.yawDeg).toBeLessThan(10);
    expect(out.blink).toBe(false);
  });

  it('chớp kèm khi đổi điểm nhìn lớn (theo rng), đổi nhỏ thì không', () => {
    expect(createGazeController(() => 0).step(DT, input({ yawDeg: 20 })).blink).toBe(true);
    expect(createGazeController(() => 0.99).step(DT, input({ yawDeg: 20 })).blink).toBe(false);
    expect(createGazeController(() => 0).step(DT, input({ yawDeg: 6 })).blink).toBe(false);
  });

  it('mí hạ nhẹ khi nhìn xuống (≤ 0,25), không hạ khi nhìn lên hoặc model có hình lookDown', () => {
    const g = createGazeController(() => 0.99);
    run(g, 0.2, input({ pitchDeg: 25 }));
    expect(g.lidWeight(boneVrm())).toBeGreaterThan(0.1);
    expect(g.lidWeight(boneVrm())).toBeLessThanOrEqual(0.25);
    const own = { lookAt: { applier: { expressions: { getExpression: () => ({ binds: [1] }) } } } } as unknown as VRM;
    expect(g.lidWeight(own)).toBe(0);
    run(g, 0.2, input({ pitchDeg: -25 }));
    expect(g.lidWeight(boneVrm())).toBe(0);
  });

  it('nới đầu vào xương mắt còn 30°, giữ nguyên trần của model; model không có hình look* thì đầu gánh hết', () => {
    const vrm = boneVrm();
    tuneEyeRange(vrm);
    const map = (vrm.lookAt as unknown as { applier: { rangeMapHorizontalInner: object } }).applier;
    expect(map.rangeMapHorizontalInner).toEqual({ inputMaxValue: 30, outputScale: 10 });
    expect(hasEyeGaze(vrm)).toBe(true);
    expect(hasEyeGaze(morphlessVrm)).toBe(false);
    expect(hasEyeGaze({ lookAt: null } as unknown as VRM)).toBe(false);
  });
});

describe('stepAvatarGaze — thứ tự ưu tiên chung của hai engine', () => {
  const bone = () => ({ rotation: { x: 0, y: 0 } });
  const state = (over: Partial<EngineGazeState> = {}): EngineGazeState => ({
    faceTracking: false,
    clipDrivesHead: false,
    behaviorDrivesTurn: false,
    externalTarget: false,
    clipOwnsEyes: false,
    targetYaw: 0,
    targetPitch: 0,
    sample: null,
    headBusy: false,
    ...over,
  });
  const sample = {
    authorityWeight: 1,
    gazeYawDeg: 10,
    gazePitchDeg: 10,
    headYawRad: 0,
    headPitchRad: 0,
  } as EngineGazeState['sample'];
  const settle = (s: EngineGazeState) => {
    const head = bone();
    const vrm = { humanoid: { getNormalizedBoneNode: (n: string) => (n === 'head' ? head : null) } };
    const g = createGazeController(() => 0.99);
    const out = stepAvatarGaze(g, vrm as unknown as VRM, 0.2, s);
    return { out, head };
  };

  it('lớp hội thoại "lên" (pitch dương) thành mắt đi lên (pitch âm của three-vrm)', () => {
    const { out } = settle(state({ sample, behaviorDrivesTurn: true, targetYaw: -20, externalTarget: true }));
    expect(out.yawDeg).toBe(10);
    expect(out.pitchDeg).toBe(-10);
  });

  it('con trỏ thắng ánh nhìn rảnh và kéo đầu theo; soi màn hình / cử chỉ / clip đầu thì đầu đứng', () => {
    const pointer = state({ sample, externalTarget: true, targetYaw: -20 });
    const followed = settle(pointer);
    expect(followed.out.yawDeg + followed.out.headYawDeg).toBeCloseTo(-20, 5);
    expect(followed.head.rotation.y).toBeLessThan(0);
    expect(settle({ ...pointer, headBusy: true }).head.rotation.y).toBeCloseTo(0, 10);
    expect(settle({ ...pointer, clipDrivesHead: true }).out.yawDeg).toBeCloseTo(0, 10);
  });

  it('clip bắt đầu tự lái mắt: đầu và mí nhả dần về 0, không bật trong một khung', () => {
    const head = bone();
    const vrm = {
      humanoid: { getNormalizedBoneNode: (n: string) => (n === 'head' ? head : null) },
      lookAt: { applier: { humanoid: {} } },
    } as unknown as VRM;
    const g = createGazeController(() => 0.99);
    const step = (s: EngineGazeState) => {
      head.rotation.y = 0;
      stepAvatarGaze(g, vrm, 1 / 60, s);
      return head.rotation.y;
    };
    const pointer = state({ externalTarget: true, targetYaw: 25, targetPitch: 25 });
    let last = 0;
    for (let i = 0; i < 90; i += 1) last = step(pointer);
    expect(g.lidWeight(vrm)).toBeGreaterThan(0.05);
    const first = step({ ...pointer, clipOwnsEyes: true });
    expect(first).toBeGreaterThan(last * 0.8);
    for (let i = 0; i < 90; i += 1) last = step({ ...pointer, clipOwnsEyes: true });
    expect(last).toBeCloseTo(0, 3);
    expect(g.lidWeight(vrm)).toBe(0);
  });

  it('cả worker lẫn engine dự phòng đều nối vào bộ nhìn chung', () => {
    for (const f of ['src/workers/avatarWorker.ts', 'src/composables/use3DModel.ts']) {
      const src = readFileSync(resolve(__dirname, '../..', f), 'utf8');
      expect(src).toContain('stepAvatarGaze(gazeController');
      expect(src).toContain('hasEyeGaze: hasEyeGaze(');
      expect(src).toContain('gazeController.lidWeight(');
      expect(src).toContain('if (eyes.blink) naturalBlink.requestContextualBlink(0);');
    }
  });
});

describe('nhịp chớp mắt nền', () => {
  it('khép nhanh mở chậm, cách nhau 2–7 s, thỉnh thoảng chớp đôi', () => {
    expect(evaluateNaturalBlinkShape(0.075)).toBeGreaterThan(0.99);
    expect(evaluateNaturalBlinkShape(0.16)).toBeGreaterThan(0.5);
    const c = createNaturalBlinkController({ rng: seeded(7) });
    c.sampleAt(3000);
    const t = c.getScheduledTimes();
    const gaps = t.slice(1).map((v, i) => v - t[i]);
    const double = gaps.filter((g) => g < 1);
    const single = gaps.filter((g) => g >= 1);
    expect(double.length / single.length).toBeGreaterThan(0.05);
    expect(double.length / single.length).toBeLessThan(0.2);
    // Sau nhịp đôi, khoảng còn lại ngắn đi đúng bằng khe giữa hai nhịp (0,3 s).
    expect(Math.min(...single)).toBeGreaterThanOrEqual(1.9);
    expect(Math.max(...single)).toBeLessThanOrEqual(7);
    vi.restoreAllMocks();
  });
});
