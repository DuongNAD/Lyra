import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
const listenMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

describe("K166 — useGateway.ts nhánh biên (voiceAudioSettings, preflight filter, memory CRUD, startup voice sync, teardown race)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.resetModules();
    window.history.replaceState({}, "", "/dashboard.html");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: invokeMock,
    };
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("voice:get_settings / voice:set_settings chuẩn hoá payload, áp mặc định an toàn và bỏ qua payload sai kiểu", async () => {
    const responses = new Map<string, unknown>();
    invokeMock.mockImplementation(async (_cmd: string, args: { command: string }) =>
      responses.get(args.command),
    );

    const mod = await import("../../src/composables/useGateway");
    const gw = mod.useGateway();

    // Payload rỗng / mảng / thiếu trường số bị bỏ qua, không tạo snapshot rác
    for (const invalid of [null, [], "bad", { speechRate: "1.0", volume: 0.8 }, { speechRate: 1.0 }]) {
      responses.set("voice:get_settings", invalid);
      gw.sendMsg("voice:get_settings");
      await flushPromises();
      expect(gw.voiceAudioSettings.value).toBeNull();
    }

    // Payload tối thiểu có speechRate & volume → điền mặc định khi thiếu trường phụ hoặc NaN/Infinity
    responses.set("voice:get_settings", {
      speechRate: 1.15,
      volume: 0.75,
      wakeSpeechFloor: Number.NaN,
      wakeModelThreshold: Number.POSITIVE_INFINITY,
      speechRateBackends: "not-array",
    });
    gw.sendMsg("voice:get_settings");
    await flushPromises();
    expect(gw.voiceAudioSettings.value).toEqual({
      speechRate: 1.15,
      volume: 0.75,
      inputDeviceId: "",
      wakeSpeechFloor: 0.015,
      wakeModelThreshold: 0.58,
      wakeMode: "asr_prefix",
      wakeUsesModel: false,
      envLocked: { speechRate: false, volume: false, wakeModelThreshold: false },
      speechRateBackends: ["piper", "kokoro", "vieneu"],
    });

    // Payload đầy đủ qua voice:set_settings
    responses.set("voice:set_settings", {
      speechRate: 0.9,
      volume: 0.5,
      inputDeviceId: "mic-usb-1",
      wakeSpeechFloor: 0.02,
      wakeModelThreshold: 0.65,
      wakeMode: "openwakeword",
      wakeUsesModel: true,
      envLocked: { speechRate: true, volume: false, wakeModelThreshold: true },
      speechRateBackends: ["vieneu", "piper"],
    });
    gw.sendMsg("voice:set_settings", { speechRate: 0.9 });
    await flushPromises();
    expect(gw.voiceAudioSettings.value).toEqual({
      speechRate: 0.9,
      volume: 0.5,
      inputDeviceId: "mic-usb-1",
      wakeSpeechFloor: 0.02,
      wakeModelThreshold: 0.65,
      wakeMode: "openwakeword",
      wakeUsesModel: true,
      envLocked: { speechRate: true, volume: false, wakeModelThreshold: true },
      speechRateBackends: ["vieneu", "piper"],
    });

    gw.destroy();
  });

  it("get_preflight_status lọc đúng mục hợp lệ và update_config gộp sâu trường memory", async () => {
    const responses = new Map<string, unknown>();
    invokeMock.mockImplementation(async (_cmd: string, args: { command: string }) =>
      responses.get(args.command),
    );

    const mod = await import("../../src/composables/useGateway");
    const gw = mod.useGateway();

    // Payload preflight sai định dạng bị bỏ qua
    responses.set("get_preflight_status", null);
    gw.sendMsg("get_preflight_status");
    await flushPromises();
    expect(gw.preflightReport.value).toBeNull();

    responses.set("get_preflight_status", { items: "invalid" });
    gw.sendMsg("get_preflight_status");
    await flushPromises();
    expect(gw.preflightReport.value).toBeNull();

    // Lọc item hỏng, giữ item hợp lệ (available: boolean hoặc null)
    responses.set("get_preflight_status", {
      items: [
        null,
        [],
        { name: "bad-type", available: "yes", status: "ok", consequence: "" },
        { name: "llm", available: true, status: "ready", consequence: "Chạy tốt" },
        { name: "camera", available: null, status: "unknown", consequence: "Chưa kiểm tra" },
      ],
    });
    gw.sendMsg("get_preflight_status");
    await flushPromises();
    expect(gw.preflightReport.value).toEqual({
      items: [
        { name: "llm", available: true, status: "ready", consequence: "Chạy tốt" },
        { name: "camera", available: null, status: "unknown", consequence: "Chưa kiểm tra" },
      ],
    });

    // update_config ghép sâu configData.memory khi lõi trả { success: true }
    responses.set("get_config", { memory: { maxFacts: 100, ttlDays: 30 } });
    gw.sendMsg("get_config");
    await flushPromises();

    responses.set("update_config", { success: true });
    await gw.updateConfig({ memory: { ttlDays: 60 } as never });
    expect(gw.configData.value.memory).toMatchObject({ maxFacts: 100, ttlDays: 60 });

    gw.destroy();
  });

  it("setMemoryFact, updateMemoryFact, deleteMemoryFact, previewProfileBlock và sendMsgAsync xử lý lỗi từ chối lõi", async () => {
    const mod = await import("../../src/composables/useGateway");
    const gw = mod.useGateway();
    const memUpdated = vi.fn();
    gw.onMemoryUpdated(memUpdated);

    // Nạp sẵn danh sách facts có cả factId và không có factId
    invokeMock.mockResolvedValueOnce({
      l0: [],
      l0_5: "",
      facts: [
        { factId: "f1", key: "city", value: "HN", memoryStrength: 1 },
        { factId: "f2", key: "pet", value: "Cat", memoryStrength: 1 },
        { key: "hobby", value: "Music", memoryStrength: 1 },
      ],
      events: [],
      vectors: [],
    });
    gw.sendMsg("get_memory_data");
    await flushPromises();

    // setMemoryFact & updateMemoryFact thành công → phát onMemoryUpdated
    invokeMock.mockResolvedValueOnce({ success: true });
    await gw.setMemoryFact({ key: "drink", value: "Tea" });
    invokeMock.mockResolvedValueOnce({ success: true });
    await gw.updateMemoryFact({ factId: "f1", value: "HCM" });
    expect(memUpdated).toHaveBeenCalledTimes(2);

    // sendMsgAsync từ chối với { success: false, error } và { ok: false, error: '   ' }
    invokeMock.mockResolvedValueOnce({ success: false, error: "Khoá bị khoá" });
    await expect(gw.setMemoryFact({ key: "x", value: "y" })).rejects.toThrow("Khoá bị khoá");

    invokeMock.mockResolvedValueOnce({ ok: false, error: "   " });
    await expect(gw.updateMemoryFact({ key: "x", value: "y" })).rejects.toThrow(
      "Lõi từ chối yêu cầu lưu.",
    );

    // deleteMemoryFact dryRun=true không xoá fact cục bộ
    invokeMock.mockResolvedValueOnce({ success: true, dryRun: true });
    await gw.deleteMemoryFact({ factId: "f1", dryRun: true });
    expect(gw.memoryData.value.facts).toHaveLength(3);

    // deleteMemoryFact theo factId xoá đúng f1, giữ lại f2 và hobby (không có factId → rơi vào return true dòng 489)
    invokeMock.mockResolvedValueOnce({ success: true, dryRun: false });
    await gw.deleteMemoryFact({ factId: "f1" });
    expect(gw.memoryData.value.facts.map((f) => f.key)).toEqual(["pet", "hobby"]);

    // deleteMemoryFact theo key xoá đúng hobby
    invokeMock.mockResolvedValueOnce({ success: true });
    await gw.deleteMemoryFact({ key: "hobby" });
    expect(gw.memoryData.value.facts.map((f) => f.key)).toEqual(["pet"]);

    // previewProfileBlock trả đúng cấu trúc ProfileBlockPreview
    const preview = {
      block: "[Hồ sơ]",
      entryCount: 1,
      truncatedEntries: 0,
      charCount: 7,
      maxChars: 1200,
      estimatedTokens: 3,
      blake3Hash: "abc123",
    };
    invokeMock.mockResolvedValueOnce(preview);
    await expect(gw.previewProfileBlock()).resolves.toEqual(preview);

    gw.destroy();
  });

  it("setVoiceLanguage từ chối mã không hỗ trợ; get_user_profile trên dashboard tự đồng bộ ngôn ngữ 1 lần và báo lỗi nếu lõi reject", async () => {
    invokeMock.mockImplementation(async (_cmd: string, args: { command: string }) => {
      if (args.command === "get_user_profile") return { name: "Dương", language: "en-US" };
      if (args.command === "voice:set_language") throw "voice-core-offline";
      return {};
    });

    const mod = await import("../../src/composables/useGateway");
    const gw = mod.useGateway();

    await expect(gw.setVoiceLanguage("xx-ZZ")).rejects.toThrow(
      "Ngôn ngữ giọng nói không được hỗ trợ",
    );

    // Dashboard principal tự chạy syncStartupVoiceLanguage đúng 1 lần khi get_user_profile trả về
    gw.sendMsg("get_user_profile");
    await flushPromises();
    expect(invokeMock).toHaveBeenCalledWith("native_ipc_call", {
      command: "voice:set_language",
      payload: { language: "en-US" },
    });

    // Gọi lần 2 không đồng bộ lại vì hasSyncedStartupVoiceLang=true
    const callCountAfterFirst = invokeMock.mock.calls.filter(
      (c) => (c[1] as { command: string })?.command === "voice:set_language",
    ).length;
    expect(callCountAfterFirst).toBe(1);
    gw.sendMsg("get_user_profile");
    await flushPromises();
    const callCountAfterSecond = invokeMock.mock.calls.filter(
      (c) => (c[1] as { command: string })?.command === "voice:set_language",
    ).length;
    expect(callCountAfterSecond).toBe(1);

    // Gọi thành công thủ công cập nhật lastSyncedVoiceLanguage
    invokeMock.mockResolvedValueOnce({ ok: true });
    await expect(gw.setVoiceLanguage("vi-VN")).resolves.toBe("vi-VN");
    expect(gw.lastSyncedVoiceLanguage.value).toBe("vi-VN");

    gw.destroy();
  });

  it("xử lý lỗi vision:ask, visionTimeout khi destroy, stream teardown race, lỗi unlisten và các hàm off* không tham số", async () => {
    let resolveDelayedStreamListen: ((fn: () => void) => void) | null = null;
    const delayedUnlisten = vi.fn();
    const throwingStreamUnlisten = vi.fn(() => {
      throw new Error("stream unlisten boom");
    });
    const throwingConsentUnlisten = vi.fn(() => {
      throw new Error("consent unlisten boom");
    });

    let listenCall = 0;
    listenMock.mockImplementation((channel: string) => {
      listenCall += 1;
      if (channel === "consent:changed") {
        // Lần 1 reject để phủ nhánh catch dòng 610; lần 2 trả unlisten sẽ throw lúc destroy
        if (listenCall === 1) return Promise.reject(new Error("event bus unavailable"));
        return Promise.resolve(throwingConsentUnlisten);
      }
      if (channel.startsWith("ipc-stream:") && !resolveDelayedStreamListen) {
        return new Promise<() => void>((resolve) => {
          resolveDelayedStreamListen = resolve;
        });
      }
      return Promise.resolve(throwingStreamUnlisten);
    });

    invokeMock.mockImplementation(async (_cmd: string, args: { command: string }) => {
      if (args.command === "vision:ask") throw new Error("vision failed");
      if (args.command === "ai_expert_suggestion") return null;
      return {};
    });

    const mod = await import("../../src/composables/useGateway");
    const gw = mod.useGateway();

    // init() lần 1: listen('consent:changed') reject nhưng không crash và vẫn kết nối
    gw.init();
    await flushPromises();
    expect(gw.isConnected.value).toBe(true);
    expect(gw.getRawWs()).toBeNull();

    // askVision lỗi Error và non-Error → điền visionError và tắt visionBusy
    gw.askVision("  có gì trên màn hình?  ");
    await flushPromises();
    expect(gw.visionBusy.value).toBe(false);
    expect(gw.visionError.value).toBe("vision failed");

    invokeMock.mockRejectedValueOnce("raw-vision-err");
    gw.askVision();
    await flushPromises();
    expect(gw.visionError.value).toBe("raw-vision-err");

    // Gọi askVision 2 lần liên tiếp (clearTimeout cũ) rồi destroy() khi visionTimeout đang chạy (dòng 838–841)
    invokeMock.mockImplementation((_cmd: string, args: { command: string }) => {
      if (args.command === "ai_expert_suggestion") return Promise.resolve(null);
      return new Promise(() => {});
    });
    gw.askVision("q1");
    gw.askVision("q2");

    // Bắt đầu 1 stream đang chờ listen() chưa resolve (để test race teardown dòng 687–693)
    gw.sendMsg("task_plan_chat", { taskId: "race", stream: true });

    // startScreenWatch idempotent khi watchStarting đã true, rồi stopScreenWatch
    gw.startScreenWatch();
    expect(gw.watchStarting.value).toBe(true);
    gw.startScreenWatch(); // return sớm dòng 931
    gw.stopScreenWatch();
    expect(gw.watchStarting.value).toBe(false);

    // Đăng ký & huỷ hàng loạt callback không tham số (dòng 960, 974, 987, 1000, 1013, 1026)
    const unsubSkill = gw.onSkillCheckResult(vi.fn());
    const unsubAll = gw.onAllSkillsCheckComplete(vi.fn());
    gw.onTaskPlanReply(vi.fn());
    gw.onMemoryResetResult(vi.fn());
    gw.onMemoryUpdated(vi.fn());
    gw.onExpertSuggestion(vi.fn());
    unsubSkill();
    unsubAll();
    gw.offTaskPlanReply();
    gw.offSkillCheckResult();
    gw.offAllSkillsCheckComplete();
    gw.offMemoryResetResult();
    gw.offMemoryUpdated();
    gw.offExpertSuggestion();

    // ai_expert_suggestion với res=null → fallback { goi_y_expert: true, do_kho: 'kho' }
    gw.sendMsg("ai_expert_suggestion");
    await flushPromises();
    expect(gw.expertSuggestion.value).toEqual({ goi_y_expert: true, do_kho: "kho" });

    // Hủy trong lúc stream đầu còn chờ listen() + visionTimeout đang đếm
    gw.destroy();
    // Khi listen() của stream giải quyết sau teardown → tự động unlisten() ngay (dòng 688–692)
    resolveDelayedStreamListen?.(delayedUnlisten);
    await flushPromises();
    expect(delayedUnlisten).toHaveBeenCalledTimes(1);

    // Advance 120s không còn visionTimeout bắn
    vi.advanceTimersByTime(120_000);
    expect(gw.visionError.value).toBe("");

    // init() lần 2 để gán consentChangedUnlisten ném lỗi + activeStreamUnlistens ném lỗi lúc destroy (dòng 850, 859)
    invokeMock.mockImplementation(() => new Promise(() => {}));
    gw.init();
    await flushPromises();
    gw.sendMsg("task_plan_chat", { taskId: "throw-destroy", stream: true });
    await flushPromises();

    expect(() => gw.destroy()).not.toThrow();
    expect(throwingStreamUnlisten).toHaveBeenCalledTimes(1);
    expect(throwingConsentUnlisten).toHaveBeenCalledTimes(1);
  });
});
