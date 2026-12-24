import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it, vi } from 'vitest';
import { createOutfitScan, mirrorPose, OUTFIT_SCAN_SECONDS, setClipping } from '../../src/utils/avatarOutfitScan';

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

  it('chưa quét thì bộ mới bị cắt sạch; quét từ dưới lên; xong thì không cắt gì', () => {
    const root = new THREE.Object3D();
    root.position.y = 0.5;
    root.scale.setScalar(0.5);
    const scan = createOutfitScan(root);
    const shows = (y: number) => ({
      moi: scan.keepBelow.distanceToPoint(new THREE.Vector3(0, y, 0)) >= 0,
      cu: scan.keepAbove.distanceToPoint(new THREE.Vector3(0, y, 0)) >= 0,
    });
    const foot = 0.52;
    const head = 1.25;
    expect([shows(foot), shows(head)]).toEqual([{ moi: false, cu: true }, { moi: false, cu: true }]);

    expect(scan.update(OUTFIT_SCAN_SECONDS / 2)).toBe(false);
    expect([shows(foot), shows(head)]).toEqual([{ moi: true, cu: false }, { moi: false, cu: true }]);

    expect(scan.update(OUTFIT_SCAN_SECONDS / 2)).toBe(true);
    expect([shows(foot), shows(head)]).toEqual([{ moi: true, cu: false }, { moi: true, cu: false }]);
    scan.dispose();
    expect(shows(5).moi).toBe(true);
    expect(root.children).toHaveLength(0);
  });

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
