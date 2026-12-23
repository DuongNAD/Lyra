import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import ToolPanel from "../../src/components/ToolPanel.vue";

describe("ToolPanel", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("declares its left-bottom overlay placement away from the default avatar", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "loading",
        payload: null,
      },
    });

    expect(wrapper.get(".tool-panel").attributes("data-placement")).toBe("left-bottom");
  });

  it("renders a dedicated weather result with location, icon, temperature and description", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "done",
        payload: {
          location: "Hà Nội",
          icon: "⛅",
          temperature: 31,
          description: "Có mây",
        },
      },
    });

    const weather = wrapper.get(".tool-panel__weather");
    expect(weather.text()).toContain("Hà Nội");
    expect(weather.text()).toContain("⛅");
    expect(weather.text()).toContain("31°C");
    expect(weather.text()).toContain("Có mây");
  });

  it("renders weather returned through the real MCP content envelope", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "done",
        payload: {
          content: [{ type: "text", text: "Hà Nội: 31°C, có mây, độ ẩm 70%." }],
          isError: false,
        },
      },
    });

    const weather = wrapper.get(".tool-panel__weather");
    expect(weather.text()).toContain("Hà Nội");
    expect(weather.text()).toContain("31°C");
    expect(weather.text()).toContain("có mây");
  });

  it("shows an animated waiting state while the tool is loading", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "loading",
        payload: null,
      },
    });

    expect(wrapper.get(".tool-panel__loading").text()).toContain("Đang xử lý");
    expect(wrapper.find(".tool-panel__spinner").exists()).toBe(true);
  });

  it("uses the human-readable label emitted with tool_start", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "loading",
        payload: { label: "Đang xem thời tiết…" },
      },
    });

    expect(wrapper.get(".tool-panel__loading").text()).toContain("Đang xem thời tiết…");
  });

  it("shows a clear error message instead of leaving the panel loading", () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "error",
        payload: { message: "Không lấy được thời tiết vì mất kết nối." },
      },
    });

    const error = wrapper.get(".tool-panel__error");
    expect(error.attributes("role")).toBe("alert");
    expect(error.text()).toContain("Không lấy được thời tiết vì mất kết nối.");
    expect(wrapper.find(".tool-panel__loading").exists()).toBe(false);
  });

  const card = (tool: string, payload: unknown) => mount(ToolPanel, { props: { tool, state: "done" as const, payload } })
    .get(".tool-panel__default");
  const envelope = (text: string) => ({ content: [{ type: "text", text }], isError: false });

  it("thẻ cũ không in JSON: chỉ nói một câu theo nhãn công cụ", () => {
    const note = card("read_markdown", { path: "notes/today.md", lines: 12 });
    expect(note.get("strong").text()).toBe("Ghi chú");
    expect(note.text()).toContain("Ghi chú: đã xong.");
    expect(note.text()).not.toContain("notes/today.md");
    const unknown = card("do_thing", envelope('[{"a":1}]'));
    expect(unknown.get("strong").text()).toBe("Công cụ");
    expect(unknown.text()).not.toMatch(/do_thing|content|"a"/);
  });

  it("thẻ cũ vẫn hiện kết quả chữ thường, không kèm vỏ JSON", () => {
    const note = card("read_markdown", envelope("Mua gạo và trứng."));
    expect(note.text()).toContain("Mua gạo và trứng.");
    expect(note.text()).not.toContain("content");
    expect(card("read_markdown", "Một dòng.").text()).toContain("Một dòng.");
    expect(card("read_markdown", null).text()).toContain("Không có dữ liệu trả về.");
  });

  it("thẻ cũ của hẹn giờ có tên hẹn và giờ còn lại", async () => {
    vi.useFakeTimers();
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "set_timer",
        state: "done" as const,
        payload: envelope(JSON.stringify({ id: "t1", label: "nấu cơm", fire_at_ms: Date.now() + 10_800_000 })),
      },
    });
    const body = wrapper.get(".tool-panel__default");
    expect(body.get("strong").text()).toBe("Hẹn giờ");
    expect(body.text()).toContain("nấu cơm");
    expect(body.text()).toContain("Còn 3:00:00");
    expect(body.text()).not.toMatch(/set_timer|fire_at_ms|\{/);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(body.text()).toContain("Còn 2:59:58");
  });

  it("thẻ cũ nói đã huỷ hẹn giờ nào", () => {
    const body = card("cancel_timer", envelope(JSON.stringify({ id: "t1", label: "tắt bếp", cancelled: true })));
    expect(body.text()).toContain("Đã huỷ hẹn giờ");
    expect(body.text()).toContain("tắt bếp");
    expect(body.text()).not.toMatch(/cancel_timer|\{/);
  });

  it("emits close when the user presses the close button", async () => {
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "loading",
        payload: null,
      },
    });

    await wrapper.get('button[aria-label="Đóng bảng công cụ"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("auto-closes ten seconds after entering the done state", async () => {
    vi.useFakeTimers();
    const wrapper = mount(ToolPanel, {
      props: {
        tool: "get_weather",
        state: "done",
        payload: { temperature: 31 },
      },
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(wrapper.emitted("close")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  const timerResult = (data: Record<string, unknown>) => ({
    content: [{ type: "text", text: JSON.stringify(data) }],
  });

  it("màn hẹn giờ vẽ nhãn, không tự đóng sau 10 giây, chỉ đóng khi quá hạn 5 giây", async () => {
    vi.useFakeTimers();
    const wrapper = mount(ToolPanel, {
      props: {
        variant: "holo" as const,
        tool: "set_timer",
        state: "done" as const,
        payload: timerResult({ id: "t1", label: "tắt bếp", fire_at_ms: Date.now() + 60_000 }),
      },
    });
    expect(wrapper.get(".holo-data__timer").text()).toContain("tắt bếp");
    expect(wrapper.get(".holo-data__timer strong").text()).toBe("01:00");
    await vi.advanceTimersByTimeAsync(64_000);
    expect(wrapper.emitted("close")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  const mountTimer = (variant: "holo" | "card", ms: number) => mount(ToolPanel, {
    props: {
      variant,
      tool: "set_timer",
      state: "done" as const,
      payload: timerResult({ id: "t1", label: "nấu cơm", fire_at_ms: Date.now() + ms }),
    },
  });

  it.each([
    ["holo", "hẹn đúng 5 phút ở lại tới khi quá hạn", 300_000, 305_000],
    ["holo", "hẹn trên 5 phút đóng sau 10 giây", 301_000, 10_000],
    ["holo", "hẹn 3 tiếng đóng sau 10 giây", 10_800_000, 10_000],
    ["card", "thẻ cũ có hẹn 1 phút vẫn đóng sau 10 giây", 60_000, 10_000],
    ["card", "thẻ cũ có hẹn 3 tiếng vẫn đóng sau 10 giây", 10_800_000, 10_000],
  ] as const)("%s: %s", async (variant, _name, ms, closesAt) => {
    vi.useFakeTimers();
    const wrapper = mountTimer(variant, ms);
    await vi.advanceTimersByTimeAsync(closesAt - 1);
    expect(wrapper.emitted("close")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("huỷ hẹn giờ: nói đã huỷ cái nào rồi đóng nhanh", async () => {
    vi.useFakeTimers();
    const wrapper = mount(ToolPanel, {
      props: {
        variant: "holo" as const,
        tool: "cancel_timer",
        state: "done" as const,
        payload: timerResult({ id: "t1", label: "tắt bếp", cancelled: true }),
      },
    });
    expect(wrapper.text()).toContain("Đã huỷ hẹn giờ");
    expect(wrapper.text()).toContain("tắt bếp");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it.each([["set_timer", "Chưa hẹn được"], ["cancel_timer", "Chưa huỷ được"]])(
    "lỗi của %s có tiêu đề đúng việc",
    (tool, heading) => {
      const wrapper = mount(ToolPanel, {
        props: { variant: "holo" as const, tool, state: "error" as const, payload: { message: "Lý do." } },
      });
      expect(wrapper.get(".holo-data__title").text()).toBe(heading);
      expect(wrapper.text()).toContain("Lý do.");
    },
  );
});
