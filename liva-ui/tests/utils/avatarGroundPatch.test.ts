import { describe, expect, it } from 'vitest';
import { createAvatarGroundPatch, GROUND_LOOKS } from '../../src/utils/avatarGroundPatch';
import { GROUND_WEATHER_KINDS, normalizeGroundWeather } from '../../src/utils/groundWeather';

const spot = (x: number, grounded = true) => ({ x, y: -0.4, z: 0, scale: 0.48, grounded });
const settle = (patch: ReturnType<typeof createAvatarGroundPatch>, x: number, seconds = 1.5) => {
  for (let i = 0; i < seconds * 60; i++) patch.track(1 / 60, spot(x));
};

describe('avatarGroundPatch', () => {
  it('hiện dưới chân khi đứng yên, đúng chỗ và đúng cỡ', () => {
    const patch = createAvatarGroundPatch({ kind: 'clear', isDay: true });
    expect(patch.group.visible).toBe(false);
    settle(patch, 0.8);
    // Đứng tiếp vẫn hiện trọn, không nhấp nháy xen kẽ từng khung hình.
    for (let i = 0; i < 5; i++) {
      patch.track(1 / 60, spot(0.8));
      expect(patch.visibility).toBe(1);
    }
    expect(patch.group.position.x).toBeCloseTo(0.8);
    expect(patch.group.position.y).toBeCloseTo(-0.4);
    expect(patch.group.scale.x).toBeCloseTo(0.48);
  });

  it('khi đi thì ở lại chỗ cũ rồi tắt, không trượt theo chân', () => {
    const patch = createAvatarGroundPatch({ kind: 'snow', isDay: true });
    settle(patch, 0);
    let x = 0;
    for (let i = 0; i < 60; i++) {
      x += 0.004;
      patch.track(1 / 60, spot(x));
      if (patch.visibility > 0.001) expect(patch.group.position.x).toBeCloseTo(0);
    }
    expect(patch.group.visible).toBe(false);
    settle(patch, x);
    expect(patch.visibility).toBe(1);
    expect(patch.group.position.x).toBeCloseTo(x);
  });

  it('tắt khi nhân vật nhảy hoặc bị nhấc lên', () => {
    const patch = createAvatarGroundPatch({ kind: 'clear', isDay: true });
    settle(patch, 0);
    for (let i = 0; i < 30; i++) patch.track(1 / 60, spot(0, false));
    expect(patch.group.visible).toBe(false);
  });

  it('dựng được mọi kiểu thời tiết, ngày và đêm, không sinh số hỏng', () => {
    const patch = createAvatarGroundPatch({ kind: 'clear', isDay: true });
    for (const kind of GROUND_WEATHER_KINDS) {
      expect(GROUND_LOOKS[kind]).toBeDefined();
      for (const isDay of [true, false]) {
        patch.setWeather({ kind, isDay });
        settle(patch, 0, 0.5);
        patch.group.traverse((object) => {
          const mesh = object as unknown as {
            geometry?: { getAttribute: (n: string) => { array: Float32Array } | undefined };
          };
          for (const name of ['position', 'color']) {
            const array = mesh.geometry?.getAttribute(name)?.array;
            if (array) expect(array.every((v) => Number.isFinite(v))).toBe(true);
          }
        });
      }
    }
    patch.dispose();
    expect(patch.group.children).toHaveLength(0);
  });

  it('không nhận dữ liệu thời tiết lạ', () => {
    expect(normalizeGroundWeather({ available: false })).toBeNull();
    expect(normalizeGroundWeather({ kind: 'lava', isDay: true })).toBeNull();
    expect(normalizeGroundWeather(null)).toBeNull();
    expect(normalizeGroundWeather({ kind: 'rain', isDay: false })).toEqual({
      kind: 'rain',
      isDay: false,
    });
  });
});
