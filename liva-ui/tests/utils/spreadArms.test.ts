import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { RetargetedClip } from '../../src/composables/mixamoRetarget';
import { AUTHORING_RIG, spreadArms } from '../../src/utils/avatarHandRetarget';

/** Clip một khung: bắp tay trái xoay `z` quanh trục trước sau (từ chữ T), khuỷu gập `elbowY`. */
function pose(z: number, elbowY = 0): RetargetedClip {
  const quat = (x: number, y: number, w: number) => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, w));
    return { times: [0], values: [q.x, q.y, q.z, q.w] };
  };
  return { name: 'x', duration: 1, tracks: { leftUpperArm: quat(0, 0, z), leftLowerArm: quat(0, elbowY, 0) } } as unknown as RetargetedClip;
}

/** Góc (rad) bắp tay đã xoay thêm so với clip gốc. */
function turned(before: RetargetedClip, radians: number) {
  const after = spreadArms(before, AUTHORING_RIG, radians);
  const at = (clip: RetargetedClip) => new THREE.Quaternion().fromArray(
    (clip.tracks as unknown as Record<string, { values: number[] }>).leftUpperArm.values, 0);
  const elbow = (clip: RetargetedClip) => new THREE.Vector3(1, 0, 0).applyQuaternion(at(clip));
  return { angle: elbow(before).angleTo(elbow(after)), before: elbow(before), after: elbow(after) };
}

describe('spreadArms', () => {
  it('tay buông: khuỷu ra xa thân đúng độ đã khai', () => {
    const { angle, before, after } = turned(pose(-1.35), 0.2);
    expect(angle).toBeCloseTo(0.2, 3);
    expect(after.x).toBeGreaterThan(before.x);
  });

  it('nhả hết khi tay giơ ngang vai và khi không khai', () => {
    expect(turned(pose(0), 0.2).angle).toBeCloseTo(0, 6);
    const clip = pose(-1.35);
    expect(spreadArms(clip, AUTHORING_RIG, 0)).toBe(clip);
  });

  it('chặn trần 0,35 rad', () => {
    expect(turned(pose(-1.35), 1.5).angle).toBeCloseTo(0.35, 3);
  });
});
