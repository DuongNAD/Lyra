import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUP_CURSOR_HIDDEN_CLASS, installCupIdleCursor } from '../../src/cup/cupIdleCursor';

const hidden = (): boolean => document.documentElement.classList.contains(CUP_CURSOR_HIDDEN_CLASS);
const move = (movementX: number, movementY = 0): void => {
  const event = new MouseEvent('mousemove', { bubbles: true });
  Object.defineProperties(event, { movementX: { value: movementX }, movementY: { value: movementY } });
  document.dispatchEvent(event);
};

describe('ẩn con trỏ chuột trên màn cốc', () => {
  let uninstall: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    uninstall = installCupIdleCursor(3_000);
  });
  afterEach(() => {
    uninstall();
    vi.useRealTimers();
  });

  it('ẩn ngay khi mở, không cần chờ ai rê chuột', () => {
    expect(hidden()).toBe(true);
  });

  it('rê chuột thật thì hiện, đứng yên đủ lâu thì ẩn lại', () => {
    move(4);
    expect(hidden()).toBe(false);
    vi.advanceTimersByTime(2_000);
    move(0, 1);
    vi.advanceTimersByTime(2_999);
    expect(hidden()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(hidden()).toBe(true);
  });

  it('mousemove giả của Chromium khi khung hình đổi không làm con trỏ hiện ra', () => {
    move(0, 0);
    expect(hidden()).toBe(true);
  });

  it('bấm chuột cũng hiện con trỏ', () => {
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(hidden()).toBe(false);
  });

  it('gỡ xong thì không còn lắng nghe và không bỏ lại lớp ẩn', () => {
    uninstall();
    expect(hidden()).toBe(false);
    move(4);
    vi.advanceTimersByTime(10_000);
    expect(hidden()).toBe(false);
  });

  it('lớp ẩn thắng cả cursor: pointer của nút', () => {
    const css = readFileSync(resolve(__dirname, '../../src/cup/cupIdleCursor.css'), 'utf8');
    expect(css).toMatch(/html\.cup-cursor-hidden \*\s*\{\s*cursor: none !important;/);
  });
});
