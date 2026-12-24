/** Dáng đứng chờ đi theo tâm trạng: mặt buồn thì vai, tay, đầu cũng buồn. */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it } from 'vitest';
import { useAvatarAnimation } from '../../src/composables/useAvatarAnimation';
import type { RetargetedClip } from '../../src/composables/mixamoRetarget';

const DT = 1 / 60;

function clip(bones: Record<string, [number, number, number]>): RetargetedClip {
  const tracks: Record<string, { times: Float32Array; values: Float32Array }> = {};
  for (const [bone, euler] of Object.entries(bones)) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(...euler)).toArray();
    tracks[bone] = { times: new Float32Array([0, 2]), values: new Float32Array([...q, ...q]) };
  }
  return { name: 'test', duration: 2, tracks } as unknown as RetargetedClip;
}

function setup() {
  const nodes = new Map<string, THREE.Object3D>();
  const node = (name: string) => {
    if (!nodes.has(name)) nodes.set(name, new THREE.Object3D());
    return nodes.get(name)!;
  };
  const vrm = { scene: new THREE.Object3D(), humanoid: { getNormalizedBoneNode: node } } as unknown as VRM;
  const animation = useAvatarAnimation();
  animation.registerClip('idle', clip({ leftUpperArm: [0, 0, 0.2] }));
  animation.registerClip('idle_sad', clip({ leftUpperArm: [0, 0, 1], neck: [0.2, 0, 0], head: [0.2, 0, 0] }));
  animation.registerClip('idle_annoyed', clip({ leftUpperArm: [0, 0, -0.6] }));
  const arm = () => node('leftUpperArm').rotation.z;
  const run = (seconds: number) => {
    let step = 0;
    for (let t = 0; t < seconds; t += DT) {
      const before = arm();
      animation.update(vrm, DT);
      if (t > 0) step = Math.max(step, Math.abs(arm() - before));
    }
    return step;
  };
  return { animation, node, arm, run };
}

describe('dáng đứng chờ theo tâm trạng', () => {
  it('không có tâm trạng, hoặc cảm xúc không có dáng riêng, thì đứng như cũ', () => {
    const { animation, arm, run } = setup();
    run(1);
    expect(arm()).toBeCloseTo(0.2, 3);
    animation.setIdleMood?.('surprised');
    run(3);
    expect(arm()).toBeCloseTo(0.2, 3);
  });

  it('buồn thì chuyển dần sang dáng buồn, cúi đầu nhưng vẫn nhường ánh nhìn, hết buồn thì về dáng thường', () => {
    const { animation, node, arm, run } = setup();
    run(0.5);
    animation.setIdleMood?.('sad');
    const step = run(3);
    expect(arm()).toBeCloseTo(1, 2);
    expect(THREE.MathUtils.radToDeg(step)).toBeLessThan(3);
    expect(node('neck').rotation.x).toBeCloseTo(0.24, 2);
    expect(animation.isHeadDrivenByClip?.()).toBe(false);
    animation.setIdleMood?.(null);
    run(3);
    expect(arm()).toBeCloseTo(0.2, 3);
    expect(node('neck').rotation.x).toBeCloseTo(0, 5);
  });

  it('đổi từ buồn sang bực thì đi qua dáng thường, không trộn thẳng hai dáng tay', () => {
    const { animation, arm, run } = setup();
    animation.setIdleMood?.('sad');
    run(3);
    animation.setIdleMood?.('angry');
    run(1.3);
    expect(arm()).toBeCloseTo(0.2, 1);
    run(2);
    expect(arm()).toBeCloseTo(-0.6, 2);
  });

  it('cả worker lẫn engine dự phòng đều đưa tâm trạng vào trước khi tính tư thế', () => {
    for (const f of ['src/workers/avatarWorker.ts', 'src/composables/use3DModel.ts']) {
      const src = readFileSync(resolve(__dirname, '../..', f), 'utf8');
      expect(src).toMatch(/setIdleMood\?\.\(director\.idleMood\(\)\);\s+animation\.update\(/);
    }
  });
});
