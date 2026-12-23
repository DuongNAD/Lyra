import { describe, expect, it } from 'vitest';
import {
  AFTERGLOW_CAP,
  AFTERGLOW_FADE_S,
  AFTERGLOW_HOLD_S,
  ExpressionAfterglow,
  type AfterglowCues,
} from '../../src/utils/avatarExpressionAfterglow';

const STEP = 0.05;

function run(
  glow: ExpressionAfterglow,
  seconds: number,
  gesture: string | null,
  value = 0,
  name = 'happy',
  cues: AfterglowCues = {},
) {
  let weights: Record<string, number> = {};
  for (let i = 0; i < Math.round(seconds / STEP); i += 1) {
    weights = { [name]: value };
    glow.apply(STEP, gesture, weights, cues);
  }
  return weights;
}

describe('ExpressionAfterglow', () => {
  it('giữ mặt nhẹ sau khi cử chỉ hết rồi tan hẳn', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    expect(run(glow, AFTERGLOW_HOLD_S - 0.1, null).happy).toBeCloseTo(AFTERGLOW_CAP, 2);
    const mid = run(glow, 0.1 + AFTERGLOW_FADE_S / 2, null).happy;
    expect(mid).toBeGreaterThan(0.05);
    expect(mid).toBeLessThan(AFTERGLOW_CAP);
    run(glow, AFTERGLOW_FADE_S, null);
    expect(glow.isActive()).toBe(false);
  });

  it('không hạ trọng số, mặt của clip tắt thì còn mức sàn ngay trong cử chỉ', () => {
    const glow = new ExpressionAfterglow();
    expect(run(glow, 1, 'laugh', 0.8).happy).toBe(0.8);
    expect(run(glow, 0.2, 'laugh', 0).happy).toBeCloseTo(AFTERGLOW_CAP, 5);
  });

  it('không giữ miệng há, mắt nhắm', () => {
    const glow = new ExpressionAfterglow();
    for (const name of ['aa', 'surprised_mouth', 'blink', 'relaxed_eye']) {
      run(glow, 1, 'laugh', 0.9, name);
      expect(run(glow, 0.2, null, 0, name)[name]).toBe(0);
    }
  });

  it('vui rồi buồn: nụ cười tan trong 0,3 s, không vừa buồn vừa cười', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    run(glow, 0.2, null);
    expect(run(glow, 0.35, null, 0, 'happy', { emotions: ['sad'] }).happy).toBe(0);
    expect(glow.isActive()).toBe(false);
  });

  it('buồn rồi vui: mày buồn tan trong 0,3 s', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'console', 0.8, 'brow_sad', { emotions: ['sad'], gestureEmotion: 'sad' });
    expect(run(glow, 0.2, null, 0, 'brow_sad').brow_sad).toBeCloseTo(AFTERGLOW_CAP, 2);
    expect(run(glow, 0.35, 'laugh', 0, 'brow_sad', { gestureEmotion: 'happy' }).brow_sad).toBe(0);
  });

  it('vui rồi vui: giữ nguyên, không tụt', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    expect(run(glow, 0.5, null, 0, 'happy', { emotions: ['happy'] }).happy).toBeCloseTo(AFTERGLOW_CAP, 2);
  });

  it('cử chỉ mới cùng chiều: nụ cười nối liền', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    expect(run(glow, 0.5, 'chuckle', 0, 'happy', { gestureEmotion: 'happy' }).happy).toBeCloseTo(AFTERGLOW_CAP, 2);
  });

  it('có smile_soft thì nụ cười còn lại là cười ngậm miệng, không giữ happy', () => {
    const glow = new ExpressionAfterglow();
    const cues = { softSmile: true };
    expect(run(glow, 1, 'laugh', 0.8, 'happy', cues).smile_soft ?? 0).toBe(0);
    const after = run(glow, 0.3, null, 0, 'happy', cues);
    expect(after.happy).toBe(0);
    expect(after.smile_soft).toBeCloseTo(0.6, 2);
  });

  it('reset bỏ ngay', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    glow.reset();
    expect(glow.isActive()).toBe(false);
    expect(run(glow, STEP, null).happy).toBe(0);
  });
});
