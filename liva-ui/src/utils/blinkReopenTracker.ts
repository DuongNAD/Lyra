/**
 * blinkReopenTracker.ts — Theo dõi nhịp chớp mắt thực tế sau bước trộn VRM (K218)
 * ===============================================================================
 * Đọc giá trị `blink` cuối cùng thực sự ghi vào `vrm.expressionManager` mỗi khung hình
 * (sau cả `updateBlink` lẫn `applyVrmaAuxChannels` của K212) để chứng minh:
 *   1. Mắt có chớp thật (`blink >= closedThreshold`);
 *   2. Sau mỗi lần chớp, mắt MỞ LẠI hoàn toàn (`blink <= openThreshold`),
 *      không bị kẹt nhắm (`maxConsecutiveClosedMs < stuckClosedMs`) như lỗi `PropertyMixer`.
 *
 * Thuần TypeScript — không phụ thuộc DOM/Three.js, chạy đồng nhất trong Web Worker,
 * luồng chính dự phòng (`use3DModel.ts`), và Vitest Node.
 */

export interface BlinkTelemetrySnapshot {
  /** Trọng số `blink` cuối cùng vừa ghi ở khung hình hiện tại (`[0..1]`). */
  readonly currentWeight: number;
  /** Đỉnh `blink` lớn nhất từng ghi nhận kể từ khi reset. */
  readonly peakWeight: number;
  /** Số lần mí mắt chạm ngưỡng nhắm (`>= closedThreshold`). */
  readonly closedCount: number;
  /** Số lần sau khi nhắm, mí mắt mở lại hoàn toàn (`<= openThreshold`). */
  readonly reopenedCount: number;
  /** Thời gian nhắm liên tục hiện tại (ms) khi `blink >= midClosedThreshold`. */
  readonly consecutiveClosedMs: number;
  /** Thời gian nhắm liên tục dài nhất từng xảy ra (ms). */
  readonly maxConsecutiveClosedMs: number;
  /** `true` nếu mắt từng kẹt nhắm vượt quá `stuckClosedMs` (mặc định 800 ms). */
  readonly isStuckClosed: boolean;
  /** Tổng số khung hình hợp lệ đã lấy mẫu. */
  readonly sampleCount: number;
}

export interface BlinkReopenTrackerOptions {
  /** Ngưỡng coi là đã nhắm mắt khi chớp (mặc định `0.7`). */
  readonly closedThreshold?: number;
  /** Ngưỡng coi là mắt đã mở lại hoàn toàn sau chớp (mặc định `0.05`). */
  readonly openThreshold?: number;
  /** Ngưỡng giữ đếm thời gian nhắm liên tục (mặc định `0.5`). */
  readonly midClosedThreshold?: number;
  /** Ngưỡng thời gian nhắm liên tục bị coi là kẹt nhắm (ms, mặc định `800`). */
  readonly stuckClosedMs?: number;
}

export const DEFAULT_BLINK_CLOSED_THRESHOLD = 0.7;
export const DEFAULT_BLINK_OPEN_THRESHOLD = 0.05;
export const DEFAULT_BLINK_MID_CLOSED_THRESHOLD = 0.5;
export const DEFAULT_BLINK_STUCK_CLOSED_MS = 800;

export class BlinkReopenTracker {
  private readonly closedThreshold: number;
  private readonly openThreshold: number;
  private readonly midClosedThreshold: number;
  private readonly stuckClosedMs: number;

  private currentWeight = 0;
  private peakWeight = 0;
  private closedCount = 0;
  private reopenedCount = 0;
  private awaitingReopen = false;
  private consecutiveClosedMs = 0;
  private maxConsecutiveClosedMs = 0;
  private sampleCount = 0;

  constructor(options: BlinkReopenTrackerOptions = {}) {
    this.closedThreshold = options.closedThreshold ?? DEFAULT_BLINK_CLOSED_THRESHOLD;
    this.openThreshold = options.openThreshold ?? DEFAULT_BLINK_OPEN_THRESHOLD;
    this.midClosedThreshold = options.midClosedThreshold ?? DEFAULT_BLINK_MID_CLOSED_THRESHOLD;
    this.stuckClosedMs = options.stuckClosedMs ?? DEFAULT_BLINK_STUCK_CLOSED_MS;
  }

  /** Ghi nhận một khung hình mới với trọng số `blink` thực tế và bước thời gian `dtMs`. */
  public sample(rawBlinkWeight: number, rawDtMs: number): void {
    const w = Number.isFinite(rawBlinkWeight) ? Math.max(0, Math.min(1, rawBlinkWeight)) : 0;
    const dtMs = Number.isFinite(rawDtMs) && rawDtMs > 0 ? Math.min(rawDtMs, 250) : 0;

    this.currentWeight = w;
    if (w > this.peakWeight) this.peakWeight = w;
    this.sampleCount += 1;

    if (!this.awaitingReopen && w >= this.closedThreshold) {
      this.closedCount += 1;
      this.awaitingReopen = true;
    } else if (this.awaitingReopen && w <= this.openThreshold) {
      this.reopenedCount += 1;
      this.awaitingReopen = false;
    }

    if (w >= this.midClosedThreshold) {
      this.consecutiveClosedMs += dtMs;
      if (this.consecutiveClosedMs > this.maxConsecutiveClosedMs) {
        this.maxConsecutiveClosedMs = this.consecutiveClosedMs;
      }
    } else {
      this.consecutiveClosedMs = 0;
    }
  }

  public snapshot(): BlinkTelemetrySnapshot {
    const roundedCurrent = Math.round(this.currentWeight * 1000) / 1000;
    const roundedPeak = Math.round(this.peakWeight * 1000) / 1000;
    const roundedConsecutive = Math.round(this.consecutiveClosedMs * 10) / 10;
    const roundedMax = Math.round(this.maxConsecutiveClosedMs * 10) / 10;
    const isStuckClosed =
      roundedMax >= this.stuckClosedMs ||
      (this.awaitingReopen && roundedConsecutive >= this.stuckClosedMs);

    return {
      currentWeight: roundedCurrent,
      peakWeight: roundedPeak,
      closedCount: this.closedCount,
      reopenedCount: this.reopenedCount,
      consecutiveClosedMs: roundedConsecutive,
      maxConsecutiveClosedMs: roundedMax,
      isStuckClosed,
      sampleCount: this.sampleCount,
    };
  }

  public reset(): void {
    this.currentWeight = 0;
    this.peakWeight = 0;
    this.closedCount = 0;
    this.reopenedCount = 0;
    this.awaitingReopen = false;
    this.consecutiveClosedMs = 0;
    this.maxConsecutiveClosedMs = 0;
    this.sampleCount = 0;
  }
}

export function createBlinkReopenTracker(
  options?: BlinkReopenTrackerOptions
): BlinkReopenTracker {
  return new BlinkReopenTracker(options);
}
