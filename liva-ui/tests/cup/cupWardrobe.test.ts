import { describe, expect, it } from 'vitest';
import { outfitSwipeStep, stepOutfit } from '../../src/cup/cupWardrobe';

const outfit = (id: string) => ({ id, ten: id, tep: `${id}.vrm`, nhanVat: 'lyra' });

describe('tủ đồ trên cốc', () => {
  it('vuốt ngang mới đổi bộ: trái là bộ kế, phải là bộ trước', () => {
    expect(outfitSwipeStep({ x: 300, y: 400 }, { x: 180, y: 410 })).toBe(1);
    expect(outfitSwipeStep({ x: 100, y: 400 }, { x: 240, y: 380 })).toBe(-1);
  });

  it('chạm, vuốt ngắn, vuốt chéo hay vuốt dọc thì không đổi', () => {
    expect(outfitSwipeStep({ x: 300, y: 400 }, { x: 300, y: 400 })).toBe(0);
    expect(outfitSwipeStep({ x: 300, y: 400 }, { x: 230, y: 400 })).toBe(0);
    expect(outfitSwipeStep({ x: 300, y: 100 }, { x: 180, y: 260 })).toBe(0);
    expect(outfitSwipeStep(null, { x: 0, y: 0 })).toBe(0);
  });

  it('đi vòng qua hai đầu danh sách', () => {
    const items = ['a', 'b', 'c'].map(outfit);
    expect(stepOutfit(items, items[2], 1).id).toBe('a');
    expect(stepOutfit(items, items[0], -1).id).toBe('c');
  });
});
