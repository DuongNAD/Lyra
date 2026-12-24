import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it, vi } from 'vitest';
import { createOutfitScan, mirrorPose, OUTFIT_SCAN_SECONDS, OUTFIT_SCAN_STYLES, setClipping } from '../../src/utils/avatarOutfitScan';

function fakeVrm(hipsY: number, expressions: string[]) {
  const nodes = { hips: new THREE.Object3D(), head: new THREE.Object3D() };
  nodes.hips.position.set(0, hipsY, 0);
  const values = new Map(expressions.map((name) => [name, 0]));
  return {
    nodes,
    values,
    vrm: {
      humanoid: {
        normalizedHumanBones: nodes,
        normalizedRestPose: { hips: { position: [0, hipsY, 0] } },
        getNormalizedBoneNode: (name: 'hips' | 'head') => nodes[name],
      },
      expressionManager: {
        expressions: expressions.map((expressionName) => ({ expressionName })),
        getValue: (name: string) => values.get(name) ?? null,
        setValue: (name: string, value: number) => values.set(name, value),
      },
      lookAt: { yaw: 0, pitch: 0 },
    } as unknown as VRM,
  };
}

describe('hoạt cảnh thay đồ', () => {
  it('nhân vật mới chép tư thế, nét mặt và hướng nhìn; hông dời theo tỉ lệ chiều cao', () => {
    const from = fakeVrm(1, ['happy', 'chi_bo_cu']);
    const to = fakeVrm(0.5, ['happy', 'chi_bo_moi']);
    from.nodes.head.rotation.set(0.2, 0.3, 0);
    from.nodes.hips.position.set(0.1, 0.9, 0);
    from.values.set('happy', 0.7);
    from.vrm.lookAt!.yaw = 12;
    to.values.set('chi_bo_moi', 0.4);

    mirrorPose(from.vrm, to.vrm);

    expect(to.nodes.head.quaternion.angleTo(from.nodes.head.quaternion)).toBeCloseTo(0);
    expect(to.nodes.hips.position.x).toBeCloseTo(0.05);
    expect(to.nodes.hips.position.y).toBeCloseTo(0.45);
    expect(to.values.get('happy')).toBe(0.7);
    expect(to.values.get('chi_bo_moi')).toBe(0);
    expect(to.vrm.lookAt!.yaw).toBe(12);
  });

  it.each(OUTFIT_SCAN_STYLES.map((style, i) => [i, style] as const))(
    'kiểu quét %i: chưa quét thì bộ mới bị cắt sạch, nửa chừng thì mỗi bộ một phía, xong thì chỉ còn bộ mới',
    (_, style) => {
      const root = new THREE.Object3D();
      root.position.y = 0.5;
      root.scale.setScalar(0.5);
      const scan = createOutfitScan(root, style);
      const shows = (x: number, y: number) => {
        const point = new THREE.Vector3(x, 0.5 + y * 0.5, 0);
        return { moi: scan.keepNew.distanceToPoint(point) >= 0, cu: scan.keepOld.distanceToPoint(point) >= 0 };
      };
      // Mũi chân, đỉnh đầu, hai bên vai.
      const body = [[0, 0], [0, 1.6], [-0.3, 1.3], [0.3, 1.3]] as const;
      const seen = () => body.map(([x, y]) => shows(x, y));
      expect(seen().every(({ moi, cu }) => cu && !moi)).toBe(true);

      expect(scan.update(OUTFIT_SCAN_SECONDS / 2)).toBe(false);
      const [foot, head] = seen();
      expect(foot).toEqual(style.downward ? { moi: false, cu: true } : { moi: true, cu: false });
      expect(head).toEqual(style.downward ? { moi: true, cu: false } : { moi: false, cu: true });

      expect(scan.update(OUTFIT_SCAN_SECONDS / 2)).toBe(true);
      expect(seen().every(({ moi, cu }) => moi && !cu)).toBe(true);
      scan.dispose();
      expect(scan.keepNew.distanceToPoint(new THREE.Vector3(0, 5, 0))).toBeGreaterThan(0);
      expect(root.children).toHaveLength(0);
    },
  );

  it('gỡ mặt cắt lần lượt, nghỉ sau mỗi vật liệu', async () => {
    const root = new THREE.Object3D();
    const materials = [0, 1].map(() => new THREE.MeshBasicMaterial());
    for (const material of materials) root.add(new THREE.Mesh(new THREE.BufferGeometry(), material));
    const plane = new THREE.Plane();
    await setClipping(root, plane);
    expect(materials.every((m) => m.clippingPlanes?.[0] === plane)).toBe(true);
    const cleared: number[] = [];
    const pause = vi.fn(async () => { cleared.push(materials.filter((m) => !m.clippingPlanes).length); });
    await setClipping(root, null, pause);
    expect(cleared).toEqual([1, 2]);
  });
});
