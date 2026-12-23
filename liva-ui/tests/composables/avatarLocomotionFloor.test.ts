import { describe, expect, it } from 'vitest';
import { useAvatarLocomotion } from '../../src/composables/useAvatarLocomotion';

const run = (loco: ReturnType<typeof useAvatarLocomotion>, seconds: number) => {
  for (let i = 0; i < seconds * 120; i++) loco.update(1 / 120);
};

describe('useAvatarLocomotion.setFloor', () => {
  it('nâng sàn thì đứng, về góc, đi dạo và nhảy đều dùng sàn mới', () => {
    const loco = useAvatarLocomotion({ start: { x: 0.85, y: 1 }, random: () => 0.5 });
    loco.setFloor(0.95);
    expect(loco.snapshot().y).toBeCloseTo(0.95);
    loco.moveTo(0.4, 1);
    run(loco, 12);
    expect(loco.snapshot()).toMatchObject({ state: 'idle' });
    expect(loco.snapshot().y).toBeCloseTo(0.95);
    loco.jump();
    run(loco, 1);
    expect(loco.snapshot().y).toBeCloseTo(0.95);
  });

  it('bỏ nền thì hạ về đáy màn hình; đang bị nhấc lên thì không bị kéo xuống', () => {
    const loco = useAvatarLocomotion({ start: { x: 0.5, y: 1 } });
    loco.setFloor(0.95);
    loco.setFloor(1);
    expect(loco.snapshot().y).toBeCloseTo(1);
    loco.teleport(0.5, 0.7);
    loco.setFloor(0.95);
    expect(loco.snapshot().y).toBeCloseTo(0.7);
  });
});
