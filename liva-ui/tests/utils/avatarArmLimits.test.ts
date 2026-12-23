import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  ARM_LIMITS, elbowAngle, limitArmTracks, limitHumanoidArms, limitWristPose, softLimit, wristAngles,
} from '../../src/utils/avatarArmLimits';

const q = (x: number, y: number, z: number) =>
  new THREE.Quaternion().setFromEuler(new THREE.Euler((x * Math.PI) / 180, (y * Math.PI) / 180, (z * Math.PI) / 180));
const track = (value: THREE.Quaternion) => ({ times: [0, 1 / 30], values: [...value.toArray(), ...value.toArray()] });

describe('softLimit', () => {
  it('giữ nguyên tới 80% ngưỡng, sau đó tăng đều, liên tục và không vượt ngưỡng', () => {
    expect(softLimit(48, 60)).toBe(48);
    let last = 48;
    for (let v = 48.1; v <= 200; v += 0.1) {
      const out = softLimit(v, 60);
      expect(out).toBeGreaterThanOrEqual(last);
      expect(out - last).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(out).toBeLessThanOrEqual(60);
      last = out;
    }
    expect(softLimit(-200, 60)).toBeCloseTo(-60, 5);
  });
});

describe('limitArmTracks', () => {
  it('clip trong giới hạn: trả null, không đụng một bit', () => {
    expect(limitArmTracks('left', track(q(0, 0, -60)), track(q(0, -90, 0)), track(q(0, 0, 10)))).toBeNull();
  });
});

describe('limitWristPose (mỗi khung lúc chạy)', () => {
  it('trong giới hạn thì không sửa', () => {
    const lower = q(40, -100, 0);
    const hand = q(10, 0, 40);
    const before = [...lower.toArray(), ...hand.toArray()];
    expect(limitWristPose('left', lower, hand)).toBe(false);
    expect([...lower.toArray(), ...hand.toArray()]).toEqual(before);
  });

  it.each(['left', 'right'] as const)('tay %s vượt mọi ngưỡng: về đúng giới hạn, áp lại không trôi', (side) => {
    const lower = q(120, side === 'left' ? -160 : 160, 0);
    const hand = q(70, 50, 110);
    expect(limitWristPose(side, lower, hand)).toBe(true);
    const a = wristAngles(side, hand);
    expect(Math.abs(a.side)).toBeLessThanOrEqual(ARM_LIMITS.side + 1e-6);
    expect(Math.abs(a.flex)).toBeLessThanOrEqual(ARM_LIMITS.flexClose + 1e-6);
    expect(elbowAngle(side, lower)).toBeLessThanOrEqual(ARM_LIMITS.elbow + 1e-6);
    const once = [...lower.toArray(), ...hand.toArray()];
    limitWristPose(side, lower, hand);
    [...lower.toArray(), ...hand.toArray()].forEach((v, i) => expect(v).toBeCloseTo(once[i], 6));
  });

  it('không có bậc ở ngưỡng', () => {
    const at = (deg: number) => {
      const lower = q(0, -60, 0);
      const hand = q(0, 0, -deg);
      limitWristPose('left', lower, hand);
      return wristAngles('left', hand).flex;
    };
    expect(Math.abs(at(75.01) - at(74.99))).toBeLessThan(0.03);
  });

  it('trên xương của humanoid (kể cả VRM 0.x) và đo chi phí', () => {
    for (const metaVersion of ['1', '0']) {
      const nodes: Record<string, { quaternion: THREE.Quaternion }> = {};
      for (const side of ['left', 'right']) {
        nodes[`${side}LowerArm`] = { quaternion: q(0, -60, 0) };
        nodes[`${side}Hand`] = { quaternion: q(0, 80, 0) };
      }
      const vrm = { meta: { metaVersion }, humanoid: { getNormalizedBoneNode: (n: string) => nodes[n] } };
      limitHumanoidArms(vrm);
      expect(Math.abs(wristAngles('left', nodes.leftHand.quaternion).side)).toBeLessThanOrEqual(ARM_LIMITS.side + 1e-6);
      const start = performance.now();
      for (let i = 0; i < 2000; i += 1) limitHumanoidArms(vrm);
      // Trần rộng cho máy CI; trên máy dựng đo dưới 0,01 ms mỗi khung.
      expect((performance.now() - start) / 2000).toBeLessThan(0.5);
    }
    expect(() => limitHumanoidArms(null)).not.toThrow();
  });
});
