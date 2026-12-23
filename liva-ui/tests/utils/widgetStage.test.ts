import { describe, expect, it } from 'vitest';
import { chatShiftPx, createCardHome, createChatShift } from '../../src/utils/widgetStage';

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

describe('createChatShift', () => {
  function rig() {
    const update = createChatShift();
    let now = 0;
    return (x: number, over: Partial<Parameters<typeof update>[0]> = {}) =>
      update({ avatar: { x, width: 175 }, viewportWidth: 1280, open: true, typing: false, dragging: false, now: (now += 150), ...over });
  }

  it('vừa mở thì tính ngay, kể cả đang gõ; đóng thì về 0', () => {
    const at = rig();
    expect(at(1001, { typing: true })).toBe(chatShiftPx({ x: 1001, width: 175 }, 1280));
    expect(at(1001, { open: false })).toBe(0);
  });

  it('nhân vật đi ngang qua khung: không đổi cho tới khi dừng', () => {
    const at = rig();
    const start = at(1001);
    for (let x = 978; x >= 380; x -= 23) expect(at(x)).toBe(start);
    // Đo dồn cùng một lúc không được coi là đứng yên.
    expect(at(357)).toBe(start);
    expect(at(357, { now: 0 })).toBe(start);
    expect(at(357)).toBe(start);
    expect(at(357)).toBe(0);
  });

  it('đang gõ hay đang bị kéo thì không dời', () => {
    const at = rig();
    const start = at(1001);
    for (let i = 0; i < 4; i++) expect(at(700, { typing: true })).toBe(start);
    for (let i = 0; i < 4; i++) expect(at(700, { dragging: true })).toBe(start);
    at(700);
    at(700);
    expect(at(700)).toBe(chatShiftPx({ x: 700, width: 175 }, 1280));
  });

  it('nhún người khi đứng yên, nhảy qua lại hai bậc 16 px: khung không rung', () => {
    const at = rig();
    const start = at(1001);
    const xs = [999, 1002, 998, 1001];
    expect(new Set(xs.map((x) => chatShiftPx({ x, width: 175 }, 1280))).size).toBeGreaterThan(1);
    const seen = new Set(Array.from({ length: 24 }, (_, i) => at(xs[i % 4])));
    expect(seen.size).toBe(1);
    expect(Math.abs([...seen][0] - start)).toBeLessThanOrEqual(16);
  });
});
