import { describe, expect, it } from 'vitest';
import { findOutfit, outfitSwipeStep, stepOutfit } from '../../src/cup/cupWardrobe';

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

  describe('chọn bộ theo lời bảo', () => {
    const items = [
      { ...outfit('goc'), ten: 'Đồ thường ngày', tenKhac: ['gốc', 'ban đầu', 'mặc định'] },
      { ...outfit('cy-racer'), ten: 'Đồ đua', tenKhac: ['tay đua'] },
      { ...outfit('cy-bomber'), ten: 'Áo khoác tím neon' },
      { ...outfit('cy-ao-khoac'), ten: 'Áo khoác đen', tenKhac: ['khoác dài'] },
      { ...outfit('cy-noel'), ten: 'Áo Noel', tenKhac: ['giáng sinh', 'nô en'] },
      { ...outfit('cy-parka'), ten: 'Parka trắng' },
    ];
    const pick = (request: string, worn = 0, previous?: number) =>
      findOutfit({ items, worn: items[worn], previous: previous === undefined ? undefined : items[previous] }, request)?.id
      ?? null;

    it.each([
      ['đồ noel đi', 'cy-noel'],
      ['bộ giáng sinh', 'cy-noel'],
      ['đồ nô en nhé', 'cy-noel'],
      ['áo noel có mũ đỏ', 'cy-noel'],
      ['sang bộ đồ đua', 'cy-racer'],
      ['áo khoác đen vào', 'cy-ao-khoac'],
      ['áo tím', 'cy-bomber'],
      ['về đồ thường ngày', 'goc'],
      ['về đồ bình thường', 'goc'],
      ['lại đồ ban đầu', 'goc'],
      ['cy-parka', 'cy-parka'],
      ['áo khoác đỏ', null],
      ['áo khoác dài', 'cy-ao-khoac'],
      ['áo dài', null],
      ['đồ bơi', null],
      ['váy đi', null],
    ])('"%s" → %s', (request, id) => {
      expect(pick(request)).toBe(id);
    });

    // Chữ bộ nghe Parakeet chép ra từ giọng đọc máy.
    it.each([
      ['đồ nơe đi', 'cy-noel'],
      ['đồ nôen đi', 'cy-noel'],
      ['sang đồ nôe nhé', 'cy-noel'],
      ['bộ nô l đi', 'cy-noel'],
      ['đồ Giánginh đi', 'cy-noel'],
      ['đồ Giáng xinh đi', 'cy-noel'],
      ['lại đồ thường ngài đi', 'goc'],
      ['áo khoác tím nen đi', 'cy-bomber'],
      ['đồ công sở', null],
      ['áo ngắn', null],
      ['áo xám', null],
    ])('nghe lệch "%s" → %s', (request, id) => {
      expect(pick(request)).toBe(id);
    });

    it('không tả bộ nào thì sang bộ kế; tả chung chung thì chọn bộ chưa mặc', () => {
      expect(pick('đồ đi', 1)).toBe('cy-bomber');
      expect(pick('bộ khác đi nhé', 5)).toBe('goc');
      expect(pick('áo khoác', 0)).toBe('cy-bomber');
      expect(pick('áo khoác khác', 2)).toBe('cy-ao-khoac');
    });

    it('"đồ cũ", "bộ lúc nãy" là bộ vừa mặc trước đó', () => {
      expect(pick('lại đồ cũ nhé', 4, 2)).toBe('cy-bomber');
      expect(pick('lại bộ lúc nãy', 4)).toBe('goc');
    });
  });
});
