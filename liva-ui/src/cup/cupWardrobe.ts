/**
 * Tủ đồ trên cốc: bảo bằng lời hoặc vuốt ngang để đổi bộ, và tự thay bộ khác khi để yên lâu.
 */
import type { Outfit } from '../utils/avatarWardrobe';
import type { GesturePoint } from './cupInfoPanel';

export const OUTFIT_SWIPE_MIN_PX = 90;
/** Rảnh lâu thì tự thay bộ khác một lần mỗi quãng này. */
export const OUTFIT_IDLE_CHANGE_MS = 30 * 60_000;
/** Người dùng tự chọn bộ thì giữ bộ đó chừng này rồi mới tự thay tiếp. */
export const OUTFIT_KEEP_PICKED_MS = 12 * 60 * 60_000;

/** Vuốt sang trái = bộ kế, sang phải = bộ trước, còn lại = 0. */
export function outfitSwipeStep(start: GesturePoint | null, end: GesturePoint): -1 | 0 | 1 {
  if (!start) return 0;
  const dx = end.x - start.x;
  if (Math.abs(dx) < OUTFIT_SWIPE_MIN_PX || Math.abs(dx) < 2 * Math.abs(end.y - start.y)) return 0;
  return dx < 0 ? 1 : -1;
}

export function stepOutfit(items: readonly Outfit[], worn: Outfit, step: -1 | 1): Outfit {
  return items[(items.indexOf(worn) + step + items.length) % items.length];
}

export interface Closet {
  items: readonly Outfit[];
  worn: Outfit;
  /** Bộ mặc ngay trước bộ này, cho câu "mặc lại bộ lúc nãy". */
  previous?: Outfit;
}

// Từ có mặt trong câu bảo nhưng không tả bộ nào.
const FILLER = new Set(
  ('đồ bộ áo quần trang phục mặc đổi thay lại thử cái chiếc luôn sang qua về thành cho tôi mình tớ anh em bạn '
    + 'cậu lyra laira xem một đi nhé nha nào với vào lên ơi ạ được không giúp ngay giờ màu đẹp của có nữa thôi đó '
    + 'ấy này kia hôm nay').split(' '),
);
const NEXT = new Set('khác mới kế tiếp theo'.split(' '));
const PREVIOUS = new Set('cũ trước lúc nãy hồi vừa'.split(' '));

const wordsOf = (text: string): string[] =>
  (text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !FILLER.has(word));

/** Bộ nghe hay chép tên bộ lệch một chữ: "nôen", "nơe" (Noel), "giánginh", "thường ngài". */
function soundsLike(heard: string[], name: string[]): boolean {
  const [a, b] = [heard, name].map((words) =>
    words.join('').normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd'),
  );
  if (b.length < 4) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

/**
 * Bộ ứng với lời bảo ("áo khoác đen đi", "bộ khác", "đồ lúc nãy"); `null` khi tủ không có bộ như vậy.
 * So từng từ thì giữ nguyên dấu ("áo dài" khác "áo đai"); không khớp mới so gần đúng cả cụm.
 */
export function findOutfit({ items, worn, previous }: Closet, request: string): Outfit | null {
  const asked = wordsOf(request);
  if (asked.every((word) => NEXT.has(word))) return stepOutfit(items, worn, 1);
  if (asked.every((word) => PREVIOUS.has(word))) return previous ?? items[0];

  const wanted = asked.filter((word) => !NEXT.has(word));
  const names = items.map((outfit) => new Set([outfit.id, outfit.ten].flatMap(wordsOf)));
  const ofOneOutfit = (word: string) => names.filter((name) => name.has(word)).length === 1;
  const scores = items.map((outfit, i) => {
    // Tên gọi khác phải được nói trọn cụm: "khoác dài" không khớp "áo dài".
    const alias = (outfit.tenKhac ?? [])
      .map(wordsOf)
      .find((words) => words.length > 0 && ` ${wanted.join(' ')} `.includes(` ${words.join(' ')} `));
    const hits = wanted.filter((word) => names[i].has(word) || alias?.includes(word));
    // Có từ lạ ("áo khoác đỏ") thì chỉ nhận khi còn một từ chỉ đúng một bộ ("Noel có mũ đỏ").
    return alias || hits.length === wanted.length || hits.some(ofOneOutfit) ? hits.length : 0;
  });
  const best = Math.max(...scores);
  if (best === 0) {
    const sounds = (outfit: Outfit) => [outfit.ten, ...(outfit.tenKhac ?? [])].some((name) => soundsLike(wanted, wordsOf(name)));
    return items.find(sounds) ?? null;
  }
  const found = items.filter((_, i) => scores[i] === best);
  return found.find((outfit) => outfit !== worn) ?? found[0];
}
