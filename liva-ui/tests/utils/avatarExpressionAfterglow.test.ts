import { describe, expect, it } from 'vitest';
import {
  AFTERGLOW_CAP,
  AFTERGLOW_FADE_S,
  AFTERGLOW_HOLD_S,
  ExpressionAfterglow,
} from '../../src/utils/avatarExpressionAfterglow';

const STEP = 0.05;

function run(glow: ExpressionAfterglow, seconds: number, gesture: string | null, value = 0, name = 'happy') {
  let weights: Record<string, number> = {};
  for (let i = 0; i < Math.round(seconds / STEP); i += 1) {
    weights = { [name]: value };
    glow.apply(STEP, gesture, weights);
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

  it('cử chỉ mới thay thì mức sàn cũ tan nhanh, không nhảy bậc', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    expect(run(glow, STEP, 'sad').happy).toBeGreaterThan(AFTERGLOW_CAP * 0.9);
    expect(run(glow, 0.5, 'sad').happy).toBe(0);
  });

  it('reset bỏ ngay', () => {
    const glow = new ExpressionAfterglow();
    run(glow, 1, 'laugh', 0.8);
    glow.reset();
    expect(glow.isActive()).toBe(false);
    expect(run(glow, STEP, null).happy).toBe(0);
  });
});
