import { describe, expect, it } from 'vitest';
import { SPRING_REFERENCE_SCALE, applySpringRadiusScale } from '../../src/utils/avatarSpringScale';

function makeVrm() {
  const shared = { shape: { radius: 0.06 } };
  const own = { shape: { radius: 0.03 } };
  const joints = [
    { settings: { hitRadius: 0.02 }, colliderGroups: [{ colliders: [shared, own] }] },
    { settings: { hitRadius: 0.01 }, colliderGroups: [{ colliders: [shared] }] },
  ];
  return { vrm: { springBoneManager: { joints: new Set(joints) } }, shared, own, joints };
}

describe('avatarSpringScale — bán kính lò xo theo cỡ nhân vật', () => {
  it('nhân bán kính va chạm của khớp và vật chặn với cỡ, vật chặn dùng chung chỉ tính một lần', () => {
    const { vrm, shared, own, joints } = makeVrm();
    expect(applySpringRadiusScale(vrm, 0.45)).toBe(4);
    expect(shared.shape.radius).toBeCloseTo(0.027, 6);
    expect(own.shape.radius).toBeCloseTo(0.0135, 6);
    expect(joints[0].settings.hitRadius).toBeCloseTo(0.009, 6);
    expect(joints[1].settings.hitRadius).toBeCloseTo(0.0045, 6);
  });

  it('gọi lại nhiều lần không cộng dồn, về cỡ 1 thì trả đúng giá trị gốc', () => {
    const { vrm, shared, joints } = makeVrm();
    for (const s of [0.45, 0.45, 2, 0.1]) applySpringRadiusScale(vrm, s);
    expect(shared.shape.radius).toBeCloseTo(0.006, 6);
    applySpringRadiusScale(vrm, 1);
    expect(shared.shape.radius).toBe(0.06);
    expect(joints[0].settings.hitRadius).toBe(0.02);
  });

  it('độ cứng và trọng lực giữ nguyên ở cỡ mốc, đổi theo tỉ lệ ở cỡ khác, không cộng dồn', () => {
    const settings = { hitRadius: 0.02, stiffness: 1.5, gravityPower: 0.2 };
    const vrm = { springBoneManager: { joints: [{ settings }, { settings }] } };
    applySpringRadiusScale(vrm, SPRING_REFERENCE_SCALE);
    expect(settings.stiffness).toBeCloseTo(1.5, 9);
    expect(settings.gravityPower).toBeCloseTo(0.2, 9);
    for (const s of [1, 0.24, 0.24]) applySpringRadiusScale(vrm, s);
    expect(settings.stiffness).toBeCloseTo(0.75, 9);
    expect(settings.gravityPower).toBeCloseTo(0.1, 9);
    expect(settings.hitRadius).toBeCloseTo(0.0048, 9);
  });

  it('bỏ qua mô hình không có lò xo, vật chặn không có bán kính và cỡ không hợp lệ', () => {
    expect(applySpringRadiusScale(null, 1)).toBe(0);
    expect(applySpringRadiusScale({ springBoneManager: null }, 1)).toBe(0);
    const plane = { settings: {}, colliderGroups: [{ colliders: [{ shape: {} }, { shape: null }] }] };
    expect(applySpringRadiusScale({ springBoneManager: { joints: [plane] } }, 0.5)).toBe(0);
    const { vrm, shared } = makeVrm();
    expect(applySpringRadiusScale(vrm, 0)).toBe(0);
    expect(applySpringRadiusScale(vrm, Number.NaN)).toBe(0);
    expect(shared.shape.radius).toBe(0.06);
  });
});
