import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { HAIR_BLOW_GESTURE, createHairBlow } from '../../src/utils/avatarHairBlow';

/** Đầu ở gốc, mắt cao 6 cm: hai chuỗi mái giữa trán và một lọn thái dương. */
function makeVrm(pucker = false) {
  const scene = new THREE.Group();
  const head = new THREE.Object3D();
  scene.add(head);
  const joints: Array<{
    bone: THREE.Object3D;
    child: THREE.Object3D;
    settings: { gravityDir: THREE.Vector3; gravityPower: number; stiffness: number };
  }> = [];
  const chain = (x: number, y: number) => {
    let bone = new THREE.Object3D();
    bone.position.set(x, y, 0.02);
    head.add(bone);
    const own: typeof joints = [];
    for (let i = 0; i < 2; i++) {
      const child = new THREE.Object3D();
      child.position.set(x * 0.5, -0.04, 0.02);
      bone.add(child);
      own.push({ bone, child, settings: { gravityDir: new THREE.Vector3(0, -1, 0), gravityPower: 0.1, stiffness: 1 } });
      bone = child;
    }
    joints.push(...own);
    return own;
  };
  const inner = chain(0.01, 0.12);
  const outer = chain(-0.03, 0.12);
  const temple = chain(0.07, 0.09);
  const setValue = vi.fn();
  const vrm = {
    scene,
    springBoneManager: { joints },
    humanoid: { getRawBoneNode: (name: string) => (name === 'head' ? head : null) },
    expressionManager: { setValue, getExpression: (name: string) => (pucker && name === 'pucker' ? {} : null) },
  };
  return { vrm, inner, outer, temple, setValue };
}

const rest = (j: { settings: { gravityPower: number; gravityDir: THREE.Vector3 } }) =>
  j.settings.gravityPower === 0.1 && j.settings.gravityDir.equals(new THREE.Vector3(0, -1, 0));

describe('avatarHairBlow', () => {
  it('chỉ đẩy chuỗi mái giữa trán, rẽ theo phía của nó, lọn thái dương để yên', () => {
    const { vrm, inner, outer, temple } = makeVrm();
    const blow = createHairBlow();
    for (let i = 0; i < 40; i++) blow.update(vrm, HAIR_BLOW_GESTURE, 0.3, 1 / 60);
    expect(blow.active()).toBe(4);
    for (const joint of temple) expect(rest(joint)).toBe(true);
    expect(inner[0]!.settings.gravityDir.y).toBeGreaterThan(0);
    expect(inner[0]!.settings.gravityDir.x).toBeGreaterThan(0);
    expect(outer[0]!.settings.gravityDir.x).toBeLessThan(0);
  });

  it('ngọn chuỗi ngoài cùng thả trước khi hơi dứt hẳn', () => {
    const { vrm, outer } = makeVrm();
    const blow = createHairBlow();
    for (let i = 0; i < 40; i++) blow.update(vrm, HAIR_BLOW_GESTURE, 0.3, 1 / 60);
    for (let i = 0; i < 12; i++) blow.update(vrm, HAIR_BLOW_GESTURE, 0.2, 1 / 60);
    expect(outer[1]!.settings.gravityPower).toBeCloseTo(0.1);
    expect(rest(outer[0]!)).toBe(false);
  });

  it('hết hơi, đổi cử chỉ hay reset thì trả đúng giá trị cũ', () => {
    const { vrm, inner } = makeVrm();
    const blow = createHairBlow();
    blow.update(vrm, HAIR_BLOW_GESTURE, 0.3, 1 / 60);
    blow.update(vrm, HAIR_BLOW_GESTURE, 0.3, 0.2);
    expect(rest(inner[0]!)).toBe(false);
    for (let i = 0; i < 20; i++) blow.update(vrm, HAIR_BLOW_GESTURE, 0, 1 / 60);
    expect(rest(inner[0]!)).toBe(true);
    blow.update(vrm, HAIR_BLOW_GESTURE, 0.3, 1 / 60);
    blow.update(vrm, 'fidget_hum', 0.3, 1 / 60);
    expect(rest(inner[0]!)).toBe(true);
    blow.update(vrm, HAIR_BLOW_GESTURE, undefined, 1 / 60);
    blow.reset();
    expect(blow.active()).toBe(0);
  });

  it('model có pucker thì dùng pucker và tắt ou, không có thì ou nhỏ', () => {
    const with_ = makeVrm(true);
    createHairBlow().update(with_.vrm, HAIR_BLOW_GESTURE, 0.3);
    expect(with_.setValue).toHaveBeenCalledWith('pucker', 0.9);
    expect(with_.setValue).toHaveBeenCalledWith('ou', 0);
    const without = makeVrm();
    createHairBlow().update(without.vrm, HAIR_BLOW_GESTURE, 0.3);
    expect(without.setValue).toHaveBeenCalledWith('ou', 0.3);
    expect(without.setValue).not.toHaveBeenCalledWith('pucker', expect.anything());
  });

  it('không có đầu hay lò xo thì không làm gì', () => {
    const blow = createHairBlow();
    blow.update({ scene: new THREE.Group() }, HAIR_BLOW_GESTURE, 0.3);
    expect(blow.active()).toBe(0);
  });
});
