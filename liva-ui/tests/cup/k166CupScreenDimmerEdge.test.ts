import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CupScreenDimmerController,
  DEFAULT_AWAY_DEEP_DIM_MS,
  DEFAULT_AWAY_DIM_START_MS,
  DIM_LEVEL_BRIGHTNESS,
  type CupScreenDimSnapshot,
} from "../../src/cup/cupScreenDimmer";

describe("K166 — cupScreenDimmer.ts nhánh biên (constructor mặc định, delay 0, getPresence, idempotent away, wake & dispose)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("constructor mặc định không tham số dùng đúng ngưỡng 30s/60s và báo getPresence() chính xác", () => {
    const ctrl = new CupScreenDimmerController();
    expect(ctrl.getPresence()).toBe("unknown");
    expect(ctrl.getSnapshot()).toEqual({
      level: "bright",
      brightness: DIM_LEVEL_BRIGHTNESS.bright,
      isDimmed: false,
      reason: "active",
    });

    ctrl.updatePresence("away");
    expect(ctrl.getPresence()).toBe("away");

    vi.advanceTimersByTime(DEFAULT_AWAY_DIM_START_MS - 1);
    expect(ctrl.getSnapshot().level).toBe("bright");

    vi.advanceTimersByTime(1);
    expect(ctrl.getSnapshot()).toEqual({
      level: "dimming",
      brightness: DIM_LEVEL_BRIGHTNESS.dimming,
      isDimmed: true,
      reason: "away_prolonged",
    });

    vi.advanceTimersByTime(DEFAULT_AWAY_DEEP_DIM_MS - DEFAULT_AWAY_DIM_START_MS);
    expect(ctrl.getSnapshot()).toEqual({
      level: "dimmed",
      brightness: DIM_LEVEL_BRIGHTNESS.dimmed,
      isDimmed: true,
      reason: "away_prolonged",
    });

    // Chuyển về unknown (tắt theo dõi hiện diện) phải sáng lại ngay
    ctrl.updatePresence("unknown");
    expect(ctrl.getPresence()).toBe("unknown");
    expect(ctrl.getSnapshot().level).toBe("bright");

    ctrl.dispose();
  });

  it("dimStartDelayMs <= 0 chuyển ngay sang dimming (nếu deep > 0) hoặc thẳng dimmed (nếu deep <= 0)", () => {
    const eventsImmediateDimming: CupScreenDimSnapshot[] = [];
    const ctrlPartial = new CupScreenDimmerController({
      dimStartDelayMs: -100, // kẹp về 0
      deepDimDelayMs: 5_000,
      onChange: (snap) => eventsImmediateDimming.push(snap),
    });

    ctrlPartial.updatePresence("away");
    expect(ctrlPartial.getSnapshot().level).toBe("dimming");
    expect(eventsImmediateDimming.map((e) => e.level)).toEqual(["dimming"]);

    vi.advanceTimersByTime(5_000);
    expect(ctrlPartial.getSnapshot().level).toBe("dimmed");
    expect(eventsImmediateDimming.map((e) => e.level)).toEqual(["dimming", "dimmed"]);
    ctrlPartial.dispose();

    // Cả hai độ trễ <= 0: nhảy thẳng dimmed, không đặt thêm timer
    const eventsImmediateDeep: CupScreenDimSnapshot[] = [];
    const ctrlDeep = new CupScreenDimmerController({
      dimStartDelayMs: 0,
      deepDimDelayMs: -50, // kẹp về Math.max(startMs=0, -50) = 0
      onChange: (snap) => eventsImmediateDeep.push(snap),
    });

    ctrlDeep.updatePresence("away");
    expect(ctrlDeep.getSnapshot().level).toBe("dimmed");
    expect(eventsImmediateDeep).toHaveLength(1);

    vi.advanceTimersByTime(120_000);
    expect(eventsImmediateDeep).toHaveLength(1);
    ctrlDeep.dispose();
  });

  it("kẹp deepDimDelayMs >= dimStartDelayMs và xử lý lặp updatePresence('away') trước/sau dispose()", () => {
    const changes: string[] = [];
    const ctrl = new CupScreenDimmerController({
      dimStartDelayMs: 10_000,
      deepDimDelayMs: 4_000, // nhỏ hơn start → kẹp lên 10_000
      onChange: (snap) => changes.push(snap.level),
    });

    ctrl.updatePresence("away");
    vi.advanceTimersByTime(5_000);
    // Lặp lại away khi timer đang chạy → giữ lịch cũ, không reset đồng hồ
    ctrl.updatePresence("away");
    vi.advanceTimersByTime(5_000);
    // Đúng tổng 10_000ms: cả 2 timer bắn liên tiếp dimming → dimmed
    expect(changes).toEqual(["dimming", "dimmed"]);

    // Lặp lại away khi đã ở trạng thái dimmed (timers đều null nhưng level !== 'bright') → không đổi
    ctrl.updatePresence("away");
    expect(ctrl.getSnapshot().level).toBe("dimmed");
    expect(changes).toEqual(["dimming", "dimmed"]);

    // Trường hợp prev === 'away' nhưng đã dispose() lúc level vẫn đang 'bright':
    // gọi lại updatePresence('away') phải lên lịch tối mới thay vì bỏ qua
    const ctrl2 = new CupScreenDimmerController({
      dimStartDelayMs: 2_000,
      deepDimDelayMs: 4_000,
    });
    ctrl2.updatePresence("away");
    expect(ctrl2.getSnapshot().level).toBe("bright");
    ctrl2.dispose(); // xóa sạch timer trong khi presence vẫn là 'away' và level là 'bright'

    vi.advanceTimersByTime(10_000);
    expect(ctrl2.getSnapshot().level).toBe("bright");

    ctrl2.updatePresence("away");
    vi.advanceTimersByTime(2_000);
    expect(ctrl2.getSnapshot().level).toBe("dimming");
    vi.advanceTimersByTime(2_000);
    expect(ctrl2.getSnapshot().level).toBe("dimmed");

    ctrl.dispose();
    ctrl2.dispose();
  });

  it("wakeByInteraction() chỉ đặt lại bộ đếm khi đang away, không đặt bộ đếm khi present/unknown", () => {
    const changes: string[] = [];
    const ctrl = new CupScreenDimmerController({
      dimStartDelayMs: 1_000,
      deepDimDelayMs: 3_000,
      onChange: (snap) => changes.push(snap.level),
    });

    // Đang unknown: wakeByInteraction là no-op sáng, không tự tối về sau
    ctrl.wakeByInteraction();
    vi.advanceTimersByTime(10_000);
    expect(ctrl.getSnapshot().level).toBe("bright");
    expect(changes).toEqual([]);

    // Đang away và đã tối: tương tác đánh thức ngay về bright rồi đếm lại từ đầu
    ctrl.updatePresence("away");
    vi.advanceTimersByTime(3_000);
    expect(ctrl.getSnapshot().level).toBe("dimmed");

    ctrl.wakeByInteraction();
    expect(ctrl.getSnapshot().level).toBe("bright");

    vi.advanceTimersByTime(1_000);
    expect(ctrl.getSnapshot().level).toBe("dimming");

    // Có người quay lại → sáng ngay và huỷ hẳn chu kỳ tối
    ctrl.updatePresence("present");
    expect(ctrl.getPresence()).toBe("present");
    expect(ctrl.getSnapshot().level).toBe("bright");

    ctrl.wakeByInteraction();
    vi.advanceTimersByTime(10_000);
    expect(ctrl.getSnapshot().level).toBe("bright");

    ctrl.dispose();
  });
});
