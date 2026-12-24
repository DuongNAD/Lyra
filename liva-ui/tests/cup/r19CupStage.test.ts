import { describe, expect, it, vi } from 'vitest';
import { useAvatarLocomotion } from '../../src/composables/useAvatarLocomotion';
import { renderCupStageFrame, createCupDustParticles, computeCupStageDrift } from '../../src/cup/cupStageScene';

describe('R19: đi dạo trên Cốc không ra khỏi bục', () => {
  it('giới hạn ngang giữ đích và vị trí trong khoảng, bỏ giới hạn thì về biên mặc định', () => {
    const loco = useAvatarLocomotion({ start: { x: 0.5, y: 0.96 } });
    loco.setRangeX({ minX: 0.36, maxX: 0.64 });
    loco.moveTo(0.9, 0.96);
    for (let i = 0; i < 2000; i++) loco.update(1 / 60);
    expect(loco.snapshot().x).toBeCloseTo(0.64, 2);
    loco.teleport(0.02, 0.96);
    expect(loco.snapshot().x).toBeCloseTo(0.36, 2);
    loco.setRangeX(null);
    loco.teleport(0.02, 0.96);
    expect(loco.snapshot().x).toBeCloseTo(0.06, 2);
  });
});

describe('R19: có mảnh đất thì ẩn bệ sáng', () => {
  const draw = (hidePedestal: boolean) => {
    const gradient = { addColorStop: vi.fn() };
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, k: string) =>
        (t[k] ??= k.startsWith('create') ? vi.fn(() => gradient) : vi.fn()),
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    renderCupStageFrame({
      ctx: ctx as unknown as CanvasRenderingContext2D,
      width: 540,
      height: 1200,
      elapsedMs: 0,
      mode: 'idle' as never,
      drift: computeCupStageDrift(0, 'idle' as never, null),
      particles: createCupDustParticles(0),
      hidePedestal,
    });
    return ctx as unknown as { stroke: ReturnType<typeof vi.fn> };
  };

  it('không vẽ vòng nào khi hidePedestal', () => {
    expect(draw(false).stroke).toBeDefined();
    expect(draw(false).stroke.mock.calls.length).toBeGreaterThan(0);
    expect(draw(true).stroke.mock.calls.length).toBe(0);
  });
});
