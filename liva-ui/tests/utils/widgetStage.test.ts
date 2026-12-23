import { describe, expect, it } from 'vitest';
import { chatShiftPx, createCardHome } from '../../src/utils/widgetStage';

/** Khung 400 px neo cách mép phải 16 px, lùi thêm `shift`. */
const barOf = (viewport: number, shift: number) => ({ left: viewport - 16 - shift - 400, right: viewport - 16 - shift });

describe('chatShiftPx', () => {
  it.each([
    [1280, 1001, 175],
    [1280, 1115, 165],
    [1920, 1502, 262],
    [1920, 1672, 248],
  ])('màn %i, nhân vật ở x=%i: khung lùi sang trái, không che', (viewport, x, width) => {
    const bar = barOf(viewport, chatShiftPx({ x, width }, viewport));
    expect(bar.right).toBeLessThanOrEqual(x - 8);
    expect(bar.right).toBeGreaterThan(x - 8 - 16);
    expect(bar.left).toBeGreaterThanOrEqual(16);
  });

  it.each([
    ['sát mép trái', { x: 0, width: 165 }, 1280],
    ['đứng giữa, không chạm khung', { x: 500, width: 200 }, 1280],
    ['bên trái không đủ chỗ cho khung', { x: 300, width: 200 }, 640],
    ['chưa có nhân vật', null, 1280],
  ])('%s: khung để yên', (_, avatar, viewport) => {
    expect(chatShiftPx(avatar, viewport)).toBe(0);
  });
});

describe('createCardHome', () => {
  it('thẻ thứ hai mở lúc đang đứng cạnh thẻ vẫn giữ chỗ gốc; người dùng dời thì quên', () => {
    const home = createCardHome();
    expect(home.back()).toBeNull();
    home.leave(0.85);
    home.leave(0.36);
    expect(home.back()).toBe(0.85);
    home.userPlaced();
    expect(home.back()).toBeNull();
    home.leave(0.2);
    expect(home.back()).toBe(0.2);
  });
});
