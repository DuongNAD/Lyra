import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { BUTTERFLY_GESTURE, createButterfly } from '../../src/utils/avatarButterfly';

function makeVrm() {
  const scene = new THREE.Group();
  const bones: Record<string, THREE.Object3D> = {};
  const at = [['head', 0, 1.39, 0], ['rightIndexIntermediate', -0.2, 1.28, 0.22], ['rightIndexDistal', -0.2, 1.3, 0.23]] as const;
  for (const [name, x, y, z] of at) {
    const node = new THREE.Object3D();
    node.position.set(x, y, z);
    scene.add(node);
    bones[name] = node;
  }
  return { scene, humanoid: { getRawBoneNode: (name: string) => bones[name] ?? null } };
}

describe('avatarButterfly', () => {
  it('đậu đúng đầu ngón trỏ ở 40-65% clip, sải cánh 5-6 cm, một lưới một vật liệu', () => {
    const parent = new THREE.Group();
    const butterfly = createButterfly();
    const vrm = makeVrm();
    for (const percent of [0.4, 0.5, 0.65]) {
      butterfly.update(parent, vrm, BUTTERFLY_GESTURE, percent, 1 / 60);
      expect(butterfly.mesh()!.position.distanceTo(new THREE.Vector3(-0.2, 1.327, 0.24))).toBeLessThan(0.01);
    }
    expect(parent.children).toHaveLength(1);
    expect(Array.isArray(butterfly.mesh()!.material)).toBe(false);
    const geometry = butterfly.mesh()!.geometry;
    const vertices = geometry.getAttribute('position');
    let wing = 0;
    for (let i = 0; i < vertices.count; i++) {
      wing = Math.max(wing, Math.hypot(vertices.getX(i), vertices.getY(i), vertices.getZ(i)));
    }
    expect(wing * 2).toBeGreaterThan(0.05);
    expect(wing * 2).toBeLessThan(0.075);
  });

  it('hết động tác thì gỡ và giải phóng; gọi lại thì tạo mới', () => {
    const parent = new THREE.Group();
    const butterfly = createButterfly();
    const vrm = makeVrm();
    butterfly.update(parent, vrm, BUTTERFLY_GESTURE, 0.2, 1 / 60);
    const free = vi.spyOn(butterfly.mesh()!.geometry, 'dispose');
    butterfly.update(parent, vrm, 'fidget_hum', 0.2, 1 / 60);
    expect(free).toHaveBeenCalled();
    expect(parent.children).toHaveLength(0);
    butterfly.update(parent, vrm, BUTTERFLY_GESTURE, 0.95, 1 / 60);
    expect(butterfly.mesh()).toBeNull();
    butterfly.update(parent, vrm, BUTTERFLY_GESTURE, 0.8, 1 / 60);
    expect(butterfly.mesh()).not.toBeNull();
    butterfly.dispose();
    expect(butterfly.mesh()).toBeNull();
  });
});
