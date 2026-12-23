/**
 * Mặt tan chậm hơn tay: cử chỉ cảm xúc xong (tay đã hạ) thì mặt còn giữ một lớp nhẹ rồi mới tan.
 *
 * Chỉ đặt MỨC SÀN lên trọng số đã trộn (không bao giờ hạ trọng số nào). Chỉ gồm hình cười và mày,
 * không gồm miệng há, mắt nhắm hay khẩu hình. Dùng chung cho `workers/avatarWorker.ts` và
 * `composables/use3DModel.ts`.
 */
export const AFTERGLOW_KEYS = [
  'happy', 'relaxed', 'sad', 'surprised',
  'smile_soft', 'relaxed_mouth', 'brow_happy', 'brow_sad', 'brow_surprised',
] as const;
/** Phần của đỉnh được giữ lại, và trần của lớp nhẹ. */
export const AFTERGLOW_SCALE = 0.45;
export const AFTERGLOW_CAP = 0.35;
/** Giữ sau khi cử chỉ hết (tay hạ xong trước đó chừng 0,3 s, nên mặt còn khoảng 1,5 s sau tay). */
export const AFTERGLOW_HOLD_S = 1.2;
export const AFTERGLOW_FADE_S = 0.8;
/** Bị cử chỉ khác thay thì tan nhanh để không lẫn hai cảm xúc. */
export const AFTERGLOW_SWITCH_FADE_S = 0.3;

interface Tail {
  floors: Map<string, number>;
  elapsed: number;
  hold: number;
  fade: number;
}

export class ExpressionAfterglow {
  private gesture: string | null = null;
  private readonly peaks = new Map<string, number>();
  private tail: Tail | null = null;

  /** Còn mức sàn phải ghi. */
  isActive(): boolean {
    return this.peaks.size > 0 || this.tail !== null;
  }

  reset(): void {
    this.gesture = null;
    this.peaks.clear();
    this.tail = null;
  }

  private tailLevel(): number {
    if (!this.tail) return 0;
    const x = Math.min(1, Math.max(0, (this.tail.elapsed - this.tail.hold) / this.tail.fade));
    return 1 - x * x * (3 - 2 * x);
  }

  private floorOf(name: string): number {
    const own = Math.min(AFTERGLOW_CAP, (this.peaks.get(name) ?? 0) * AFTERGLOW_SCALE);
    return Math.max(own, (this.tail?.floors.get(name) ?? 0) * this.tailLevel());
  }

  /** Nâng `weights` lên mức sàn; trả tên các hình đang được giữ (để lớp khác không ghi đè). */
  apply(delta: number, gesture: string | null | undefined, weights: Record<string, number>): string[] {
    const next = gesture ?? null;
    if (this.tail) {
      this.tail.elapsed += Number.isFinite(delta) && delta > 0 ? delta : 0;
      if (this.tail.elapsed >= this.tail.hold + this.tail.fade) this.tail = null;
    }
    if (next !== this.gesture) {
      if (this.gesture !== null) {
        const floors = new Map<string, number>();
        for (const name of AFTERGLOW_KEYS) {
          const level = this.floorOf(name);
          if (level > 0) floors.set(name, level);
        }
        this.tail = floors.size === 0 ? null : {
          floors,
          elapsed: 0,
          hold: next === null ? AFTERGLOW_HOLD_S : 0,
          fade: next === null ? AFTERGLOW_FADE_S : AFTERGLOW_SWITCH_FADE_S,
        };
        this.peaks.clear();
      }
      this.gesture = next;
    }
    const held: string[] = [];
    for (const name of AFTERGLOW_KEYS) {
      const current = weights[name] ?? 0;
      if (this.gesture !== null && current > (this.peaks.get(name) ?? 0)) this.peaks.set(name, current);
      const floor = this.floorOf(name);
      if (floor > 0) {
        weights[name] = Math.max(current, floor);
        held.push(name);
      }
    }
    return held;
  }
}
