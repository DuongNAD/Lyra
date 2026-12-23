/**
 * Mặt nạ xương đổi dần: cử chỉ chạm cằm hay clip giành đầu từng tắt lớp cộng thêm ngay trong một khung,
 * phần lệch đang cộng (dạng đứng ở tay, cổ) biến mất tức thì và tay nhảy vài cm rồi đứng đó.
 */
import { smootherstep } from './avatarMotionSoftener';

/** Bằng thời gian nhường của lớp đổi dáng đứng: ngắn hơn lúc tay vào chỗ chạm, đủ để mắt không thấy bật. */
export const CONTACT_FADE_S = 0.35;

export function createBoneFade(fadeS: number = CONTACT_FADE_S) {
  /** Mức đã khoá của từng xương: 0 = lớp cộng đủ, 1 = tắt hẳn. */
  const level = new Map<string, number>();
  let started = false;
  return {
    step(dt: number, masked?: ReadonlySet<string>): void {
      // Khung đầu tiên nhận luôn mặt nạ: chưa có gì trên màn hình để mà nhảy.
      const stride = started ? Math.max(0, dt) / fadeS : 1;
      started = started || dt > 0;
      for (const bone of masked ?? []) if (!level.has(bone)) level.set(bone, 0);
      for (const [bone, at] of level) {
        level.set(bone, masked?.has(bone) ? Math.min(1, at + stride) : Math.max(0, at - stride));
      }
    },
    weight: (bone: string): number => 1 - smootherstep(level.get(bone) ?? 0),
    reset(): void {
      level.clear();
      started = false;
    },
  };
}
