import { Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it } from 'vitest';
import { createAvatarMotionGate, MOTION_HOLD_S } from '../../src/utils/avatarMotionGate';

const body = () => {
  const nodes = new Map<string, Object3D>();
  const vrm = {
    humanoid: {
      getNormalizedBoneNode: (n: string) => {
        if (!nodes.has(n)) nodes.set(n, new Object3D());
        return nodes.get(n)!;
      },
    },
  } as unknown as VRM;
  return { vrm, bone: (n: string) => nodes.get(n)! };
};

/** Xoay một xương đều `degPerS` trong `seconds` giây ở `fps`, trả về trạng thái từng khung. */
function run(
  gate: ReturnType<typeof createAvatarMotionGate>,
  b: ReturnType<typeof body>,
  degPerS: number,
  seconds: number,
  fps = 30,
) {
  const seen: boolean[] = [];
  for (let i = 0; i < seconds * fps; i++) {
    b.bone('leftUpperLeg')?.rotateX((degPerS / fps) * (Math.PI / 180));
    gate.sample(b.vrm, 1 / fps);
    seen.push(gate.moving);
  }
  return seen;
}

describe('avatarMotionGate', () => {
  it('thở nhẹ thì coi là đứng im, đổi chân trụ thì không, ở cả 30 và 100 hình/giây', () => {
    for (const fps of [30, 100]) {
      const gate = createAvatarMotionGate();
      const b = body();
      gate.sample(b.vrm, 1 / fps);
      expect(run(gate, b, 3.3, 2, fps).some(Boolean)).toBe(false);
      expect(run(gate, b, 8, 1, fps).every(Boolean)).toBe(true);
    }
  });

  it('giữ thêm một quãng sau khi lắng, và dừng ngắn không làm bật tắt', () => {
    const gate = createAvatarMotionGate();
    const b = body();
    gate.sample(b.vrm, 1 / 30);
    run(gate, b, 20, 1);
    expect(run(gate, b, 0, MOTION_HOLD_S / 2).every(Boolean)).toBe(true);
    run(gate, b, 20, 0.2);
    expect(run(gate, b, 0, MOTION_HOLD_S / 2).every(Boolean)).toBe(true);
    expect(run(gate, b, 0, MOTION_HOLD_S).at(-1)).toBe(false);
  });

  it('đổi model hoặc chưa có model không bị tính là cử động', () => {
    const gate = createAvatarMotionGate();
    const a = body();
    gate.sample(a.vrm, 1 / 30);
    const other = body();
    other.vrm.humanoid!.getNormalizedBoneNode('head')!.rotateY(1);
    gate.sample(other.vrm, 1 / 30);
    gate.sample(null, 1 / 30);
    expect(gate.moving).toBe(false);
  });
});
