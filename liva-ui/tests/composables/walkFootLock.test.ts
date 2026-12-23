/** Đi: cổ chân trụ ghim đúng sàn, không trượt ngang; dừng thì nhả hết; nhịp bước tự khớp quãng chân. */
import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { WalkFootLock } from '../../src/composables/footPlantIK';

function rig() {
  const scene = new Object3D();
  const node = (parent: Object3D, x: number, y: number, z = 0) => {
    const o = new Object3D();
    o.position.set(x, y, z);
    parent.add(o);
    return o;
  };
  const hips = node(scene, 0, 0.9);
  const bones: Record<string, Object3D> = { hips };
  for (const [side, x] of [['left', 0.1], ['right', -0.1]] as const) {
    bones[`${side}UpperLeg`] = node(hips, x, 0);
    bones[`${side}LowerLeg`] = node(bones[`${side}UpperLeg`], 0, -0.4, 0.03);
    bones[`${side}Foot`] = node(bones[`${side}LowerLeg`], 0, -0.4, -0.03);
  }
  const humanoid = { getNormalizedBoneNode: (name: string) => bones[name] ?? null };
  const at = (name: string) => bones[name].getWorldPosition(new Vector3());
  /** Một khung "clip": góc đùi theo pha, chân trước thấp hơn. */
  const pose = (lowSide: 'left' | 'right', swing: number) => {
    hips.position.set(0, 0.9, 0);
    for (const b of Object.values(bones).filter((o) => o !== hips)) b.quaternion.identity();
    bones[`${lowSide}UpperLeg`].rotation.x = swing;
    bones[lowSide === 'left' ? 'rightUpperLeg' : 'leftUpperLeg'].rotation.x = 0.5;
    bones[lowSide === 'left' ? 'rightLowerLeg' : 'leftLowerLeg'].rotation.x = 0.8;
  };
  return { scene, humanoid, at, pose };
}

describe('WalkFootLock', () => {
  it('ghim chân trụ xuống sàn và giữ nguyên chỗ theo phương ngang khi gốc tiến lên', () => {
    const r = rig();
    const lock = new WalkFootLock();
    const xs: number[] = [];
    for (let i = 0; i < 10; i++) {
      r.scene.position.x = i * 0.01;
      r.pose('left', 0.2);
      lock.apply(r.scene, r.humanoid, 1 / 60, true, 0.12);
      r.scene.updateWorldMatrix(true, true);
      expect(r.at('leftFoot').y).toBeCloseTo(0.12, 3);
      xs.push(r.at('leftFoot').x);
    }
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.005);
  });

  it('dừng thì nhả hết phần lệch, rồi không đụng vào xương nữa', () => {
    const r = rig();
    const lock = new WalkFootLock();
    r.pose('left', 0.2);
    lock.apply(r.scene, r.humanoid, 1 / 60, true, 0.12);
    r.scene.position.x = 0.05;
    for (let i = 0; i < 180; i++) {
      r.pose('left', 0);
      lock.apply(r.scene, r.humanoid, 1 / 60, false, 0.12);
    }
    r.pose('left', 0);
    lock.apply(r.scene, r.humanoid, 1 / 60, false, 0.12);
    r.scene.updateWorldMatrix(true, true);
    expect(r.at('leftFoot').x).toBeCloseTo(0.15, 3);
  });

  it('chân clip lùi ít hơn gốc tiến thì độ dài bước co lại', () => {
    const r = rig();
    const lock = new WalkFootLock();
    let side: 'left' | 'right' = 'left';
    for (let step = 0; step < 4; step++) {
      for (let i = 0; i < 20; i++) {
        r.scene.position.x += 0.01;
        r.pose(side, 0.1);
        lock.apply(r.scene, r.humanoid, 1 / 60, true, null);
      }
      side = side === 'left' ? 'right' : 'left';
    }
    expect(lock.gain).toBeLessThan(1);
    lock.reset();
  });
});
