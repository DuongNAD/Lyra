import { describe, expect, it } from 'vitest';
import { CONTACT_FADE_S, createBoneFade } from '../../src/utils/avatarBoneFade';
import { ARM_FADE_MAX_S, ARM_FADE_S_PER_M, armFadeS, armShare, armTravelM } from '../../src/utils/avatarArmFade';

describe('createBoneFade', () => {
  it('khung đầu nhận luôn mặt nạ, sau đó đổi dần và không khung nào nhảy quá 1/10', () => {
    const fade = createBoneFade();
    fade.step(1 / 60);
    expect(fade.weight('neck')).toBe(1);
    let last = 1;
    for (let i = 0; i < Math.ceil(CONTACT_FADE_S * 60) + 1; i += 1) {
      fade.step(1 / 60, new Set(['neck']));
      expect(last - fade.weight('neck')).toBeLessThan(0.1);
      last = fade.weight('neck');
    }
    expect(last).toBe(0);
    fade.step(1 / 60);
    expect(fade.weight('neck')).toBeGreaterThan(0);
    fade.reset();
    fade.step(1 / 60, new Set(['neck']));
    expect(fade.weight('neck')).toBe(0);
  });
});

describe('armFadeS', () => {
  it('tay đi xa thì trộn lâu hơn, có trần và không ngắn hơn thời gian khai', () => {
    const far = armTravelM({}, { leftUpperArm: [0, 0, -1.3], leftLowerArm: [0, -1.5, 0] });
    expect(far).toBeGreaterThan(0.4);
    expect(armFadeS(0, 0.25, 2)).toBe(0.25);
    expect(armFadeS(far, 0.15, 4)).toBeGreaterThan(0.4);
    expect(armFadeS(5, 0.15, 20)).toBe(ARM_FADE_MAX_S);
    expect(armFadeS(5, 0.15, 1)).toBeCloseTo(0.45);
  });
});

describe('armShare', () => {
  it('đủ thời gian thì đi hết đường, thiếu thì đi một phần', () => {
    expect(armShare(0, 0.3)).toBe(1);
    expect(armShare(0.2, 0.8)).toBe(1);
    expect(armShare(0.8, 0.4)).toBeCloseTo(0.4 / (0.8 * ARM_FADE_S_PER_M));
  });
});
