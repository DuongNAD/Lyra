/**
 * Tủ đồ trên cốc: vuốt ngang để đổi bộ, và tự thay bộ khác khi để yên lâu.
 */
import type { Outfit } from '../utils/avatarWardrobe';
import type { GesturePoint } from './cupInfoPanel';

export const OUTFIT_SWIPE_MIN_PX = 90;
/** Rảnh lâu thì tự thay bộ khác một lần mỗi quãng này. */
export const OUTFIT_IDLE_CHANGE_MS = 30 * 60_000;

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
