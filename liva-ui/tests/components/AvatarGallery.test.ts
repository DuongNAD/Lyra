import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref, nextTick } from "vue";

const { dialogOpenMock, detectOptimalEngineMock, loggerErrorMock, gatewayMock } = vi.hoisted(() => ({
  dialogOpenMock: vi.fn(),
  detectOptimalEngineMock: vi.fn(() => "3D"),
  loggerErrorMock: vi.fn(),
  gatewayMock: {
    configData: null as unknown,
    avatarModels3D: null as unknown,
    avatarModels2D: null as unknown,
    sendMsg: vi.fn(),
    updateConfig: vi.fn(),
  },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: dialogOpenMock,
}));

vi.mock("../../src/utils/HardwareDetector", () => ({
  detectOptimalEngine: detectOptimalEngineMock,
}));

vi.mock("../../src/utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: loggerErrorMock,
  },
}));

const configDataRef = ref<Record<string, unknown>>({});
const avatarModels3DRef = ref<Record<string, unknown>[]>([]);
const avatarModels2DRef = ref<Record<string, unknown>[]>([]);
gatewayMock.configData = configDataRef;
gatewayMock.avatarModels3D = avatarModels3DRef;
gatewayMock.avatarModels2D = avatarModels2DRef;

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => gatewayMock,
}));

let avNoticeFbxOverride: string | null = null;

vi.mock("../../src/composables/useI18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === "av_notice_fbx" && avNoticeFbxOverride !== null) {
        return avNoticeFbxOverride;
      }
      return params ? `${key}:${JSON.stringify(params)}` : key;
    },
  }),
}));

import { BELLATRIX_VRM_RELATIVE_PATH } from "../../src/utils/avatarDefaultModel";
import AvatarGallery from "../../src/components/dashboard/AvatarGallery.vue";

describe("AvatarGallery.vue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    avNoticeFbxOverride = null;
    configDataRef.value = {
      avatar: { engineMode: "auto", activeType: "3d" },
      ui: { activeModel: { filename: "custom/hero.vrm" } },
    };
    avatarModels3DRef.value = [
      { name: "Hero", filename: "custom/hero.vrm", size: "12 MB", isActive: true, format: "vrm" },
      { filename: "flat-bot.fbx", format: "fbx" },
    ];
    avatarModels2DRef.value = [
      { name: "Hime", filename: "live2d/hime.json", size: "4 MB", isActive: false },
    ];
    detectOptimalEngineMock.mockReturnValue("3D");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("cấu hình mặc định của máy mới (auto, 2d, chưa có model 2D) vẫn hiện tủ đồ của nhân vật 3D", async () => {
    const bo = (id: string, tep: string) => ({ id, ten: id, tep, nhan_vat: "bellatrix" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: "liva-tu-do-v1",
      danhSachBo: [bo("trang", BELLATRIX_VRM_RELATIVE_PATH.split("/").pop()!), bo("dem-xanh", "dem-xanh.vrm")],
    }))));
    configDataRef.value = {};
    const wrapper = mount(AvatarGallery);
    // Cấu hình từ lõi tới sau khi trang đã mở.
    configDataRef.value = {
      avatar: { engineMode: "auto", activeType: "2d", activeModel: "", live2dModel: "", vrmModel: "" },
      ui: { avatarMode: "auto" },
    };
    await flushPromises();
    expect(wrapper.find(".wardrobe").exists()).toBe(true);
    wrapper.unmount();
    vi.unstubAllGlobals();
  });

  it("mounts, requests models/config, renders 3D models & active banner, and switches tabs/modes", async () => {
    const wrapper = mount(AvatarGallery);
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("get_avatar_models");
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("get_config");
    await nextTick();
    expect(wrapper.find(".loading-bar-container").exists()).toBe(true);

    vi.advanceTimersByTime(400);
    await nextTick();
    expect(wrapper.find(".loading-bar-container").exists()).toBe(false);

    // Sync via watchers when gateway updates
    avatarModels3DRef.value = [...avatarModels3DRef.value];
    avatarModels2DRef.value = [...avatarModels2DRef.value];
    await nextTick();

    expect(wrapper.find(".active-model-code").text()).toBe("custom/hero.vrm");
    expect(wrapper.text()).toContain("custom"); // resolveModelLabel folder branch
    expect(wrapper.text()).toContain("flat-bot.fbx");
    expect(wrapper.find(".badge-vrm").exists()).toBe(true);
    expect(wrapper.find(".badge-fbx").exists()).toBe(true);

    // Switch engine mode to auto when HardwareDetector returns '2D'
    detectOptimalEngineMock.mockReturnValue("2D");
    const engineButtons = wrapper.findAll(".engine-buttons button");
    await engineButtons[0].trigger("click");
    expect(gatewayMock.updateConfig).toHaveBeenCalledWith({
      avatar: { engineMode: "auto", activeType: "2d" },
      ui: { avatarMode: "auto" },
    });
    // In 2D tab, only user-provided 2D models (Hime) are shown — no hardcoded bundled Pio (K268)
    expect(wrapper.text()).toContain("live2d/hime.json");
    expect(wrapper.text()).not.toContain("pio/index.json");
    expect(wrapper.find(".badge-info").exists()).toBe(true);

    // Switch mode explicitly to 3D and 2D
    await engineButtons[1].trigger("click");
    expect(gatewayMock.updateConfig).toHaveBeenCalledWith({
      avatar: { engineMode: "2D", activeType: "2d" },
      ui: { avatarMode: "2D" },
    });
    await engineButtons[2].trigger("click");
    expect(gatewayMock.updateConfig).toHaveBeenCalledWith({
      avatar: { engineMode: "3D", activeType: "3d" },
      ui: { avatarMode: "3D" },
    });

    wrapper.unmount();
  });

  it("activates non-active user 2D model and allows deleting non-active models without hardcoded Pio", async () => {
    avatarModels2DRef.value = [
      { name: "Hime", filename: "custom/hime/index.json", format: "live2d" },
    ];
    configDataRef.value = { avatar: { engineMode: "2D", activeType: "2d" } };

    const wrapper = mount(AvatarGallery);
    avatarModels2DRef.value = [
      { name: "Hime", filename: "custom/hime/index.json", format: "live2d" },
    ];
    await nextTick();

    expect(wrapper.text()).not.toContain("pio/index.json");
    const himeCards = wrapper.findAll(".model-card").filter((c) => c.text().includes("custom/hime/index.json"));
    expect(himeCards).toHaveLength(1);
    expect(himeCards[0].find(".btn-danger").exists()).toBe(true);

    const selectBtn = wrapper.find(".model-actions .btn-primary");
    await selectBtn.trigger("click");
    expect(gatewayMock.updateConfig).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("handles triggerFolderPick: cancel, valid folder import, and dialog error", async () => {
    const wrapper = mount(AvatarGallery);
    const addCard = wrapper.find(".add-card");

    // 1. User cancels dialog
    dialogOpenMock.mockResolvedValueOnce(null);
    await addCard.trigger("click");
    await flushPromises();
    expect(gatewayMock.sendMsg).not.toHaveBeenCalledWith("import_avatar_folder", expect.anything());

    // 2. User selects folder
    dialogOpenMock.mockResolvedValueOnce("C:\\avatars\\pack");
    await addCard.trigger("click");
    await flushPromises();
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("import_avatar_folder", {
      folderPath: "C:\\avatars\\pack",
    });
    gatewayMock.sendMsg.mockClear();
    vi.advanceTimersByTime(1000);
    await nextTick();
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("get_avatar_models");
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("get_config");

    // 3. Dialog rejects
    dialogOpenMock.mockRejectedValueOnce(new Error("tauri unavailable"));
    await addCard.trigger("click");
    await flushPromises();
    expect(loggerErrorMock).toHaveBeenCalled();
    expect(wrapper.text()).toContain("Chức năng import folder cần chạy trong Tauri Desktop.");

    wrapper.unmount();
  });

  it("handles deleteModel confirm=false, confirm=true, and gateway throw", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const wrapper = mount(AvatarGallery);
    avatarModels3DRef.value = [
      { name: "Hero", filename: "custom/hero.vrm", isActive: true, format: "vrm" },
      { name: "Bot", filename: "flat-bot.fbx", isActive: false, format: "fbx" },
    ];
    await nextTick();

    const delBtn = wrapper.find(".model-actions .btn-danger");
    expect(delBtn.exists()).toBe(true);

    // 1. User cancels confirm
    confirmSpy.mockReturnValueOnce(false);
    await delBtn.trigger("click");
    expect(gatewayMock.sendMsg).not.toHaveBeenCalledWith("delete_avatar_model", expect.anything());

    // 2. User confirms delete
    confirmSpy.mockReturnValueOnce(true);
    gatewayMock.sendMsg.mockClear();
    await delBtn.trigger("click");
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("delete_avatar_model", { filename: "flat-bot.fbx" });
    vi.advanceTimersByTime(500);
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("get_avatar_models");

    // 3. sendMsg throws during delete
    confirmSpy.mockReturnValueOnce(true);
    gatewayMock.sendMsg.mockImplementationOnce(() => {
      throw new Error("delete failed");
    });
    await delBtn.trigger("click");
    expect(loggerErrorMock).toHaveBeenCalled();
    expect(wrapper.text()).toContain("Không thể xóa model.");

    wrapper.unmount();
  });

  it("opens VRoid Hub and Mixamo links in external window", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const wrapper = mount(AvatarGallery);
    const links = wrapper.findAll(".quick-links button");

    await links[0].trigger("click");
    await links[1].trigger("click");

    expect(openSpy).toHaveBeenCalledWith("https://hub.vroid.com/", "_blank", "noopener,noreferrer");
    expect(openSpy).toHaveBeenCalledWith("https://www.mixamo.com/", "_blank", "noopener,noreferrer");
    wrapper.unmount();
  });

  it("LD12-15: clears pending timers on unmount and renders av_notice_fbx without v-html", async () => {
    avNoticeFbxOverride = "<strong>FBX Notice:</strong> Safe text <img src=x onerror=alert(1)>";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const wrapper = mount(AvatarGallery);
    avatarModels3DRef.value = [
      { name: "Hero", filename: "custom/hero.vrm", isActive: true, format: "vrm" },
      { name: "Bot", filename: "flat-bot.fbx", isActive: false, format: "fbx" },
    ];
    await nextTick();

    // Không được render phần tử <img> từ chuỗi i18n (không dùng v-html)
    const notice = wrapper.find(".fbx-notice .notice-content");
    expect(notice.exists()).toBe(true);
    expect(notice.find("img").exists()).toBe(false);
    expect(notice.find("strong").text()).toBe("FBX Notice:");

    // Gọi deleteModel (lên lịch setTimeout 500ms) rồi unmount ngay lập tức
    gatewayMock.sendMsg.mockClear();
    const delBtn = wrapper.find(".model-actions .btn-danger");
    await delBtn.trigger("click");
    expect(gatewayMock.sendMsg).toHaveBeenCalledWith("delete_avatar_model", { filename: "flat-bot.fbx" });
    gatewayMock.sendMsg.mockClear();

    wrapper.unmount();
    vi.advanceTimersByTime(1_500);
    expect(gatewayMock.sendMsg).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
