import { describe, expect, it } from 'vitest';
import {
  createBlinkReopenTracker,
  DEFAULT_BLINK_STUCK_CLOSED_MS,
} from '../../src/utils/blinkReopenTracker';

describe('BlinkReopenTracker (K218 — kiểm mắt mở lại sau chớp)', () => {
  it('ghi nhận chớp tự nhiên bình thường và xác nhận mắt mở lại hoàn toàn', () => {
    const tracker = createBlinkReopenTracker();

    // 1.0 s mắt mở
    for (let i = 0; i < 60; i++) tracker.sample(0, 16.67);
    // Đóng nhanh 75 ms -> giữ 35 ms -> mở 130 ms (đúng K212 naturalBlink)
    tracker.sample(0.45, 25);
    tracker.sample(0.85, 25);
    tracker.sample(1.0, 25);
    tracker.sample(1.0, 35);
    tracker.sample(0.55, 45);
    tracker.sample(0.18, 45);
    tracker.sample(0.0, 40);
    for (let i = 0; i < 30; i++) tracker.sample(0, 16.67);

    const snap = tracker.snapshot();
    expect(snap.closedCount).toBe(1);
    expect(snap.reopenedCount).toBe(1);
    expect(snap.currentWeight).toBe(0);
    expect(snap.peakWeight).toBe(1);
    expect(snap.isStuckClosed).toBe(false);
    expect(snap.maxConsecutiveClosedMs).toBeLessThan(200);
  });

  it('ghi nhận chính xác chớp đôi mở lại cả hai lần', () => {
    const tracker = createBlinkReopenTracker();

    for (let cycle = 0; cycle < 2; cycle++) {
      tracker.sample(0.0, 16.67);
      tracker.sample(0.92, 30);
      tracker.sample(1.0, 40);
      tracker.sample(0.3, 40);
      tracker.sample(0.0, 80);
    }

    const snap = tracker.snapshot();
    expect(snap.closedCount).toBe(2);
    expect(snap.reopenedCount).toBe(2);
    expect(snap.isStuckClosed).toBe(false);
  });

  it('phát hiện ngay lỗi mắt kẹt nhắm (PropertyMixer stuck-blink regression)', () => {
    const tracker = createBlinkReopenTracker();

    // Mắt nhắm lên 1.0 rồi kẹt nguyên > 800 ms không bao giờ mở lại
    for (let i = 0; i < 60; i++) {
      tracker.sample(1.0, 20);
    }

    const snap = tracker.snapshot();
    expect(snap.closedCount).toBe(1);
    expect(snap.reopenedCount).toBe(0);
    expect(snap.maxConsecutiveClosedMs).toBeGreaterThanOrEqual(DEFAULT_BLINK_STUCK_CLOSED_MS);
    expect(snap.isStuckClosed).toBe(true);
  });

  it('reset xóa sạch trạng thái và kẹp giá trị NaN/vượt biên an toàn', () => {
    const tracker = createBlinkReopenTracker();
    tracker.sample(Number.NaN, -10);
    tracker.sample(2.5, 50);
    tracker.sample(-0.5, 50);
    expect(tracker.snapshot().reopenedCount).toBe(1);
    expect(tracker.snapshot().peakWeight).toBe(1);

    tracker.reset();
    const after = tracker.snapshot();
    expect(after.sampleCount).toBe(0);
    expect(after.closedCount).toBe(0);
    expect(after.reopenedCount).toBe(0);
    expect(after.peakWeight).toBe(0);
    expect(after.isStuckClosed).toBe(false);
  });
});
