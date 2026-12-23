/**
 * Mặt tan chậm hơn tay: cử chỉ cảm xúc xong (tay đã hạ) thì mặt còn giữ một lớp nhẹ rồi mới tan.
 *
 * Chỉ đặt MỨC SÀN lên trọng số đã trộn (không bao giờ hạ trọng số nào). Chỉ gồm hình cười và mày,
 * không gồm hình miệng há riêng, mắt nhắm hay khẩu hình. Dùng chung cho `workers/avatarWorker.ts` và
 * `composables/use3DModel.ts`.
 */
import { SMILE_SOFT_SPEAKING_MAX } from './avatarVrmaChannels';

export const AFTERGLOW_KEYS = [
  'happy', 'relaxed', 'sad', 'surprised',
  'smile_soft', 'relaxed_mouth', 'brow_happy', 'brow_sad', 'brow_surprised',
] as const;
/** Phần của đỉnh được giữ lại, và trần của lớp nhẹ. */
export const AFTERGLOW_SCALE = 0.45;
export const AFTERGLOW_CAP = 0.35;
/** Model có `smile_soft` (cười ngậm miệng): giữ hình này thay cho `happy`, vốn còn hé miệng. */
export const AFTERGLOW_SOFT_SCALE = 0.75;
export const AFTERGLOW_SOFT_CAP = 0.6;
/** Giữ sau khi cử chỉ hết (tay hạ xong trước đó chừng 0,3 s, nên mặt còn khoảng 1,5 s sau tay). */
export const AFTERGLOW_HOLD_S = 1.2;
export const AFTERGLOW_FADE_S = 0.8;
/** Cảm xúc trái chiều tới (từ mức trần) thì mức sàn tan hết trong chừng này. */
export const AFTERGLOW_CLASH_FADE_S = 0.3;
/** Đích của lớp cảm xúc phải trên mức này mới coi là đang đổi cảm xúc. */
export const AFTERGLOW_CLASH_MIN = 0.15;

const SMILE_KEYS = ['happy', 'smile_soft', 'relaxed_mouth', 'brow_happy'];
const SAD_KEYS = ['sad', 'brow_sad'];
const SURPRISE_KEYS = ['surprised', 'brow_surprised'];

/** Hình không được giữ khi đang có các cảm xúc này (vừa buồn vừa cười là sai). */
function clashingKeys(emotions: readonly (string | null | undefined)[]): Set<string> {
  const out = new Set<string>();
  for (const emotion of emotions) {
    if (emotion === 'sad' || emotion === 'angry') for (const k of [...SMILE_KEYS, ...SURPRISE_KEYS]) out.add(k);
    if (emotion === 'happy') for (const k of SAD_KEYS) out.add(k);
  }
  return out;
}

export interface AfterglowCues {
  /** Cảm xúc hội thoại đang có (đích của lớp cảm xúc, tâm trạng): chặn cả mức sàn đang tạo. */
  emotions?: readonly (string | null | undefined)[];
  /** Cảm xúc của cử chỉ đang chạy: chỉ xoá mức sàn còn lại từ cử chỉ trước. */
  gestureEmotion?: string | null;
  /** Model có `smile_soft`: nụ cười còn lại là cười ngậm miệng. */
  softSmile?: boolean;
  speaking?: boolean;
}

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
    return Math.max(this.peaks.get(name) ?? 0, (this.tail?.floors.get(name) ?? 0) * this.tailLevel());
  }

  private static drain(levels: Map<string, number>, keys: Set<string>, step: number): void {
    for (const name of keys) {
      const left = (levels.get(name) ?? 0) - step;
      if (left > 0) levels.set(name, left);
      else levels.delete(name);
    }
  }

  /** Nâng `weights` lên mức sàn; trả tên các hình đang được giữ (để lớp khác không ghi đè). */
  apply(
    delta: number,
    gesture: string | null | undefined,
    weights: Record<string, number>,
    cues: AfterglowCues = {},
  ): string[] {
    const dt = Number.isFinite(delta) && delta > 0 ? delta : 0;
    const next = gesture ?? null;
    if (this.tail) {
      this.tail.elapsed += dt;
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
          hold: AFTERGLOW_HOLD_S,
          fade: AFTERGLOW_FADE_S,
        };
        this.peaks.clear();
      }
      this.gesture = next;
    }
    const blocked = clashingKeys(cues.emotions ?? []);
    const step = (AFTERGLOW_SOFT_CAP * dt) / AFTERGLOW_CLASH_FADE_S;
    ExpressionAfterglow.drain(this.peaks, blocked, step);
    if (this.tail) {
      const stale = new Set([...blocked, ...clashingKeys([cues.gestureEmotion])]);
      ExpressionAfterglow.drain(this.tail.floors, stale, step);
      if (this.tail.floors.size === 0) this.tail = null;
    }
    const held: string[] = [];
    for (const name of AFTERGLOW_KEYS) {
      const current = weights[name] ?? 0;
      const soft = cues.softSmile === true && name === 'smile_soft';
      if (this.gesture !== null && !blocked.has(name) && !(cues.softSmile && name === 'happy')) {
        const peak = soft
          ? Math.min(AFTERGLOW_SOFT_CAP, Math.max(current, weights.happy ?? 0) * AFTERGLOW_SOFT_SCALE)
          : Math.min(AFTERGLOW_CAP, current * AFTERGLOW_SCALE);
        if (peak > (this.peaks.get(name) ?? 0)) this.peaks.set(name, peak);
      }
      let floor = this.floorOf(name);
      // Cười ngậm miệng lên dần đúng phần `happy` rút đi, không chồng hai lớp.
      if (soft && floor > 0) {
        floor = Math.min(floor - (weights.happy ?? 0), cues.speaking ? SMILE_SOFT_SPEAKING_MAX : AFTERGLOW_SOFT_CAP);
        if (floor <= 0) held.push(name);
      }
      if (floor > 0) {
        weights[name] = Math.max(current, floor);
        held.push(name);
      }
    }
    return held;
  }
}
