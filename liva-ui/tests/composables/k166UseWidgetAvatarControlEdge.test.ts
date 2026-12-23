import { defineComponent, nextTick, ref } from "vue";
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useWidgetAvatarControl,
  type AvatarEngineApi,
} from "../../src/composables/useWidgetAvatarControl";

function createMockEngine() {
  const api = {
    triggerMotion: vi.fn(),
    setExpression: vi.fn(),
    moveTo: vi.fn(),
    jump: vi.fn(),
    stopMoving: vi.fn(),
    setWander: vi.fn(),
    playGesture: vi.fn(),
    setThinking: vi.fn(),
  } satisfies AvatarEngineApi;
  return api;
}

function mountAvatarControlHarness(opts?: {
  initialThinking?: boolean;
  initialToolPresentation?: boolean;
  initialEngine?: AvatarEngineApi | null;
}) {
  const isThinking = ref(opts?.initialThinking ?? false);
  const toolPresentationActive = ref(opts?.initialToolPresentation ?? false);
  const engineRef = ref<AvatarEngineApi | null>(
    opts?.initialEngine === undefined ? createMockEngine() : opts.initialEngine,
  );
  let api!: ReturnType<typeof useWidgetAvatarControl>;

  const Host = defineComponent({
    setup() {
      api = useWidgetAvatarControl({
        isThinking,
        toolPresentationActive,
        engineRef,
      });
      return () => null;
    },
  });

  const wrapper = mount(Host);
  return { wrapper, api, isThinking, toolPresentationActive, engineRef };
}

describe("K166 — useWidgetAvatarControl.ts nhánh biên (action timer, pending queue, cooldown, watcher, cleanup)", () => {
  beforeEach(() => {
    // Mặc định đứng yên; các ca dưới đây kiểm nhánh người dùng đã bật tự đi lại.
    localStorage.setItem("liva_avatar_wander", "on");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T12:00:00Z"));
  });

  it("chưa bật thì không bao giờ cho tự đi lại", () => {
    localStorage.removeItem("liva_avatar_wander");
    const { engineRef, api, wrapper } = mountAvatarControlHarness();
    api.restoreWanderWhenIdle();
    expect((engineRef.value!.setWander as ReturnType<typeof vi.fn>).mock.calls).toEqual([[false]]);
    wrapper.unmount();
  });

  afterEach(() => {
    localStorage.removeItem("liva_avatar_wander");
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("executeAvatarAction chạy đủ 5 hành động, tạm tắt wander và khôi phục wander đúng hạn timer", () => {
    const engine = createMockEngine();
    const { wrapper, api } = mountAvatarControlHarness({ initialEngine: engine });

    api.executeAvatarAction("wave");
    expect(engine.stopMoving).toHaveBeenCalledTimes(1);
    expect(engine.setWander).toHaveBeenLastCalledWith(false);
    expect(engine.playGesture).toHaveBeenCalledWith("wave");

    // Chưa hết 1.600ms → chưa bật lại wander
    vi.advanceTimersByTime(1_599);
    expect(engine.setWander).not.toHaveBeenCalledWith(true);

    // Đúng 1.600ms → hết hành động, restoreWanderWhenIdle() bật lại wander
    vi.advanceTimersByTime(1);
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    // Hành động thứ 2 (nod 900ms) bị đè bởi jump (1.000ms) trước khi hết giờ → hủy timer cũ
    engine.setWander.mockClear();
    api.executeAvatarAction("nod");
    expect(engine.playGesture).toHaveBeenCalledWith("nod");
    vi.advanceTimersByTime(500);
    api.executeAvatarAction("jump");
    expect(engine.jump).toHaveBeenCalledTimes(1);

    // Sau 400ms nữa (tổng 900ms từ nod) vẫn chưa được khôi phục vì timer nod đã bị hủy
    vi.advanceTimersByTime(400);
    expect(engine.setWander).not.toHaveBeenCalledWith(true);

    // Đủ 1.000ms từ jump → khôi phục wander
    vi.advanceTimersByTime(600);
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    // come_closer & step_back dùng registryDurationMs tuỳ chọn và gọi đúng toạ độ
    engine.setWander.mockClear();
    api.executeAvatarAction("come_closer", 250);
    expect(engine.moveTo).toHaveBeenLastCalledWith(0.55, 0.9, { run: false });
    vi.advanceTimersByTime(250);
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    engine.setWander.mockClear();
    api.executeAvatarAction("step_back", 300);
    expect(engine.moveTo).toHaveBeenLastCalledWith(0.88, 1, { run: false });
    vi.advanceTimersByTime(300);
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    wrapper.unmount();
  });

  it("executeRegisteredAvatarAnimation lọc modelSelectable, chạy emotion/action và giữ đúng cooldown", () => {
    const engine = createMockEngine();
    const { wrapper, api } = mountAvatarControlHarness({ initialEngine: engine });

    // ID không tồn tại và ID hệ thống modelSelectable=false (101 = idle, 105 = thinking) đều bị bỏ qua
    api.executeRegisteredAvatarAnimation(999_999);
    api.executeRegisteredAvatarAnimation(101);
    api.executeRegisteredAvatarAnimation(105);
    expect(engine.setExpression).not.toHaveBeenCalled();
    expect(engine.playGesture).not.toHaveBeenCalled();
    expect(engine.jump).not.toHaveBeenCalled();

    // ID 1 = happy (kind: 'emotion', cooldownMs: 1200)
    api.executeRegisteredAvatarAnimation(1);
    expect(engine.setExpression).toHaveBeenCalledTimes(1);
    expect(engine.setExpression).toHaveBeenLastCalledWith("happy");

    // Gọi lại trong cooldown (sau 500ms < 1200ms) → bị chặn
    vi.advanceTimersByTime(500);
    api.executeRegisteredAvatarAnimation(1);
    expect(engine.setExpression).toHaveBeenCalledTimes(1);

    // Hết cooldown (thêm 700ms = đúng 1200ms, `cooldown > now` là false) → chạy lại được
    vi.advanceTimersByTime(700);
    api.executeRegisteredAvatarAnimation(1);
    expect(engine.setExpression).toHaveBeenCalledTimes(2);

    // ID 202 = nod (kind: 'action', durationMs: 900, cooldownMs: 1800)
    api.executeRegisteredAvatarAnimation(202);
    expect(engine.playGesture).toHaveBeenCalledWith("nod");
    vi.advanceTimersByTime(900);
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    wrapper.unmount();
  });

  it("hoãn animation vào hàng chờ khi isThinking=true rồi xả khi thinking kết thúc, nhưng giữ kín nếu toolPresentationActive=true", async () => {
    const engine = createMockEngine();
    const { wrapper, api, isThinking, toolPresentationActive } =
      mountAvatarControlHarness({ initialEngine: engine });

    // Bắt đầu suy nghĩ: bật setThinking(true), stopMoving, tắt wander
    isThinking.value = true;
    await nextTick();
    expect(engine.setThinking).toHaveBeenLastCalledWith(true);
    // Không triggerMotion lúc nghĩ: nó loé mặt vui ngay sau khi người dùng kể chuyện buồn.
    expect(engine.triggerMotion).not.toHaveBeenCalled();
    expect(engine.stopMoving).toHaveBeenCalled();
    expect(engine.setWander).toHaveBeenLastCalledWith(false);

    // Đăng ký animation trong lúc đang suy nghĩ → hoãn lại (pending), chưa chạy ngay
    api.executeRegisteredAvatarAnimation(1); // happy
    expect(engine.setExpression).not.toHaveBeenCalled();

    // Kết thúc suy nghĩ khi không trình bày tool → xả pending animation và bật lại wander
    engine.setWander.mockClear();
    isThinking.value = false;
    await nextTick();
    expect(engine.setThinking).toHaveBeenLastCalledWith(false);
    expect(engine.setExpression).toHaveBeenCalledTimes(1);
    expect(engine.setExpression).toHaveBeenLastCalledWith("happy");
    expect(engine.setWander).toHaveBeenLastCalledWith(true);

    // Trường hợp toolPresentationActive=true: hoãn animation và KHÔNG xả khi isThinking kết thúc
    engine.setExpression.mockClear();
    engine.setWander.mockClear();
    toolPresentationActive.value = true;
    isThinking.value = true;
    await nextTick();

    api.executeRegisteredAvatarAnimation(2); // sad
    expect(engine.setExpression).not.toHaveBeenCalled();

    isThinking.value = false;
    await nextTick();
    expect(engine.setExpression).not.toHaveBeenCalled();
    expect(engine.setWander).not.toHaveBeenCalledWith(true);

    // restoreWanderWhenIdle cũng không bật wander khi toolPresentationActive=true
    api.restoreWanderWhenIdle();
    expect(engine.setWander).not.toHaveBeenCalledWith(true);

    wrapper.unmount();
  });

  it("đồng bộ thinking/wander khi engineRef gắn sau và hủy sạch action timer khi unmount", async () => {
    const { wrapper, api, isThinking, engineRef } = mountAvatarControlHarness({
      initialThinking: true,
      initialEngine: null,
    });

    // Gắn engine mới trong lúc isThinking=true → setThinking(true), setWander(false)
    const engineA = createMockEngine();
    engineRef.value = engineA;
    await nextTick();
    expect(engineA.setThinking).toHaveBeenCalledWith(true);
    expect(engineA.setWander).toHaveBeenCalledWith(false);

    // Gỡ engine về null không ném lỗi
    engineRef.value = null;
    await nextTick();

    // Chuyển hết suy nghĩ rồi gắn engine mới → setThinking(false), setWander(true)
    isThinking.value = false;
    await nextTick();
    const engineB = createMockEngine();
    engineRef.value = engineB;
    await nextTick();
    expect(engineB.setThinking).toHaveBeenCalledWith(false);
    expect(engineB.setWander).toHaveBeenCalledWith(true);

    // Bắt đầu action rồi unmount trước khi hết hạn → timer bị dọn, không gọi thêm setWander(true)
    engineB.setWander.mockClear();
    api.executeAvatarAction("wave", 2_000);
    expect(engineB.setWander).toHaveBeenLastCalledWith(false);
    engineB.setWander.mockClear();

    wrapper.unmount();
    vi.advanceTimersByTime(5_000);
    expect(engineB.setWander).not.toHaveBeenCalled();
  });
});
