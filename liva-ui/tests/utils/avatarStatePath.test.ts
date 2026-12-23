import { describe, expect, it } from 'vitest';
import { armBlendWeight, bowArms, bowShape, phaseArms, STATE_ARM_BOW } from '../../src/utils/avatarStatePath';

const POSE: Record<string, [number, number, number]> = {
  leftUpperArm: [0.1, 0, -1.2], rightUpperArm: [0.1, 0, 1.2], leftLowerArm: [0, -0.2, 0], hips: [0.05, 0, 0],
};

describe('vòng tay ra ngoài lúc đổi trạng thái', () => {
  it('bằng 0 ở hai đầu đường trộn, lớn nhất ở giữa', () => {
    expect([bowShape(-1), bowShape(0), bowShape(1), bowShape(2)]).toEqual([0, 0, 0, 0]);
    expect(bowShape(0.5)).toBe(0.5);
  });

  it('không đổi mức trộn thì trả nguyên tư thế', () => {
    expect(bowArms(POSE, 0, 0)).toBe(POSE);
  });

  it('chỉ xoay các xương tay trong bảng và liên tục theo mức trộn', () => {
    const out = bowArms(POSE, 0.5, 0);
    expect(out.hips).toEqual(POSE.hips);
    expect(out.leftUpperArm).not.toEqual(POSE.leftUpperArm);
    expect(Object.keys(out).sort()).toEqual([...new Set([...Object.keys(POSE), ...Object.keys(STATE_ARM_BOW.think)])].sort());
    const near = bowArms(POSE, 0.001, 0.001).leftUpperArm;
    near.forEach((v, i) => expect(v).toBeCloseTo(POSE.leftUpperArm[i], 2));
  });
});

describe('lệch pha khi trộn tay', () => {
  it('khuỷu đi trước cánh tay trên, tay trái đi trước tay phải, hai đầu khớp nhau', () => {
    for (const bone of ['leftUpperArm', 'leftLowerArm', 'rightUpperArm', 'rightLowerArm']) {
      expect([armBlendWeight(0, bone), armBlendWeight(1, bone)]).toEqual([0, 1]);
    }
    expect(armBlendWeight(0.4, 'leftLowerArm')).toBeGreaterThan(armBlendWeight(0.4, 'leftUpperArm'));
    expect(armBlendWeight(0.4, 'leftLowerArm')).toBeGreaterThan(armBlendWeight(0.4, 'rightLowerArm'));
  });

  it('chỉ ghi đè xương tay, ở hai đầu giữ nguyên', () => {
    const target = { ...POSE, leftUpperArm: [0, 0, 0] as [number, number, number], hips: [0.2, 0, 0] as [number, number, number] };
    expect(phaseArms(POSE, POSE, target, 0)).toBe(POSE);
    expect(phaseArms(POSE, POSE, target, 1)).toBe(POSE);
    const mid = phaseArms(POSE, POSE, target, 0.5);
    expect(mid.hips).toEqual(POSE.hips);
    expect(mid.leftUpperArm).not.toEqual(POSE.leftUpperArm);
  });
});
