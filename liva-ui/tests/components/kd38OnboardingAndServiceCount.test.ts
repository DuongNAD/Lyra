/**
 * kd38OnboardingAndServiceCount.test.ts — KD38 (`MAN-CHAO-VA-SO-DEM`)
 * ===================================================================
 * 1. Màn chính (`DashboardApp.vue`) và màn Hệ thống (`SystemView.vue`) dùng chung
 *    một nguồn (`summarizeSystemServices`), luôn khớp cùng số đếm trên mọi kịch bản.
 * 2. Màn chào (`OnboardingForm.vue`) và Hồ sơ (`UserProfile.vue`) chỉ bắt buộc tên gọi;
 *    năm sinh và quốc tịch là tuỳ chọn; khi bỏ trống không bao giờ gửi số 0 hay "undefined".
 * 3. Đường `useGateway.saveUserProfile` cũng lọc sạch trường rỗng / 0 / "undefined".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import {
  buildCleanUserProfilePayload,
  sanitizeOptionalBirthYear,
  sanitizeOptionalText,
} from "../../src/utils/userProfile";
import { summarizeSystemServices, SYSTEM_SERVICE_COUNT } from "../../src/utils/systemServices";

vi.mock("url", async (importOriginal) => {
  const original = await importOriginal<typeof import("url")>();
  return {
    ...original,
    fileURLToPath: (url: string | URL) => {
      try {
        return original.fileURLToPath(url);
      } catch {
        return "C:\\dummy_path";
      }
    },
  };
});

vi.mock("/liva-logo.png", () => ({ default: "liva-logo.png" }));

const isConnectedRef = ref(true);
const userProfileRef = ref<Record<string, unknown> | null>({ name: "An", language: "vi-VN" });
const isProfileLoadingRef = ref(false);
const gpuSetupStatusRef = ref<string | null>(null);
const configDataRef = ref<Record<string, unknown>>({ ai: { provider: "local" } });
const systemStatusRef = ref<Record<string, unknown> | null>(null);
const preflightReportRef = ref<{ items: unknown[] } | null>({ items: [] });
const memoryDataRef = ref({ facts: [] });

const sendMsgMock = vi.fn();
const saveUserProfileMock = vi.fn();
const setVoiceLanguageMock = vi.fn();

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => ({
    isConnected: isConnectedRef,
    userProfile: userProfileRef,
    isProfileLoading: isProfileLoadingRef,
    gpuSetupStatus: gpuSetupStatusRef,
    configData: configDataRef,
    systemStatus: systemStatusRef,
    preflightReport: preflightReportRef,
    memoryData: memoryDataRef,
    lastSyncedVoiceLanguage: ref(null),
    init: vi.fn(),
    destroy: vi.fn(),
    sendMsg: sendMsgMock,
    saveUserProfile: saveUserProfileMock,
    setVoiceLanguage: setVoiceLanguageMock,
  }),
}));

vi.mock("../../src/utils/HardwareDetector", () => ({
  profileHardware: () => ({
    os: "Windows 11",
    cores: 8,
    ram: 16,
    gpu: "Intel UHD Graphics",
    isWeakGPU: true,
    webglVersion: "WebGL 2.0",
  }),
}));

vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import DashboardApp from "../../src/DashboardApp.vue";
import SystemView from "../../src/components/dashboard/SystemView.vue";
import OnboardingForm from "../../src/components/dashboard/OnboardingForm.vue";
import UserProfile from "../../src/components/dashboard/UserProfile.vue";

const dashboardStubs = {
  TitleBar: true,
  Sidebar: true,
  StatusBar: true,
  ToastContainer: true,
  OnboardingForm: true,
  AvatarGallery: { template: "<div />" },
  AISettings: true,
  ApiManagementView: true,
  VoiceManagementView: true,
  TaskManager: true,
  MemoryViewer: true,
  SkillsView: true,
  SystemView: true,
  VisionView: true,
  ReportsView: true,
  CupView: true,
  UserProfile: true,
  SettingsView: true,
  Transition: false,
};

describe("KD38 — Đồng bộ số đếm dịch vụ giữa DashboardApp và SystemView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isConnectedRef.value = true;
    userProfileRef.value = { name: "An", language: "vi-VN" };
    isProfileLoadingRef.value = false;
    gpuSetupStatusRef.value = null;
    systemStatusRef.value = null;
  });

  const scenarios: Array<{
    label: string;
    isConnected: boolean;
    healthChecks?: Record<string, unknown>;
    expectedOnline: number;
    expectedTotal: number;
  }> = [
    {
      label: "mất kết nối",
      isConnected: false,
      healthChecks: undefined,
      expectedOnline: 0,
      expectedTotal: SYSTEM_SERVICE_COUNT,
    },
    {
      label: "đã nối nhưng chưa có healthChecks",
      isConnected: true,
      healthChecks: undefined,
      expectedOnline: 0,
      expectedTotal: SYSTEM_SERVICE_COUNT,
    },
    {
      label: "5 thành phần chạy, Telegram chưa bật",
      isConnected: true,
      healthChecks: {
        aiEngine: { status: "online" },
        memory: { status: "online" },
        voiceEngine: { status: "online" },
        whisper: { status: "online" },
        vramGuard: { status: "online" },
        remoteControl: { enabled: false },
      },
      expectedOnline: 5,
      expectedTotal: 6,
    },
    {
      label: "6/6 khi Telegram bật online và AI đang busy",
      isConnected: true,
      healthChecks: {
        aiEngine: { status: "busy" },
        memory: { status: "online" },
        voiceEngine: { status: "online" },
        whisper: { status: "online" },
        vramGuard: { isYielded: false },
        remoteControl: { enabled: true, telegram: { status: "online" } },
      },
      expectedOnline: 6,
      expectedTotal: 6,
    },
    {
      label: "GPU nhường máy + máy không card/unknown + Telegram standby -> 3/6",
      isConnected: true,
      healthChecks: {
        aiEngine: { status: "online" },
        memory: { status: "online" },
        voiceEngine: { status: "busy" },
        whisper: { status: "unknown" },
        vramGuard: { isYielded: true },
        remoteControl: { enabled: true, telegram: { status: "offline" } },
      },
      expectedOnline: 3,
      expectedTotal: 6,
    },
  ];

  it.each(scenarios)(
    "cùng trả đúng $expectedOnline/$expectedTotal ở cả DashboardApp và SystemView: $label",
    async ({ isConnected, healthChecks, expectedOnline, expectedTotal }) => {
      isConnectedRef.value = isConnected;
      systemStatusRef.value = healthChecks ? { healthChecks } : {};

      const summary = summarizeSystemServices(healthChecks as never, isConnected);
      expect(summary.online).toBe(expectedOnline);
      expect(summary.total).toBe(expectedTotal);

      const dash = mount(DashboardApp, { global: { stubs: dashboardStubs } });
      const sys = mount(SystemView);
      await nextTick();

      const dashRatio = dash.get(".dashboard-sync-badge").text();
      const sysSub = sys.get(".h-sub").text();

      expect(dashRatio).toContain(`${expectedOnline}/${expectedTotal}`);
      expect(sysSub).toContain(`${expectedOnline}/${expectedTotal}`);
      expect(sys.findAll(".svc-card")).toHaveLength(expectedTotal);

      dash.unmount();
      sys.unmount();
    },
  );
});

describe("KD38 — Màn chào và Hồ sơ chỉ bắt buộc tên gọi, lưu sạch khi bỏ trống", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveUserProfileMock.mockResolvedValue(undefined);
    setVoiceLanguageMock.mockResolvedValue("vi-VN");
    userProfileRef.value = { name: "An", language: "vi-VN" };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("buildCleanUserProfilePayload loại bỏ năm sinh/quốc tịch rỗng, 0, undefined, null, NaN", () => {
    expect(sanitizeOptionalBirthYear("")).toBeUndefined();
    expect(sanitizeOptionalBirthYear("   ")).toBeUndefined();
    expect(sanitizeOptionalBirthYear(0)).toBeUndefined();
    expect(sanitizeOptionalBirthYear("0")).toBeUndefined();
    expect(sanitizeOptionalBirthYear(undefined)).toBeUndefined();
    expect(sanitizeOptionalBirthYear("undefined")).toBeUndefined();
    expect(sanitizeOptionalBirthYear(Number.NaN)).toBeUndefined();
    expect(sanitizeOptionalBirthYear(1998)).toBe("1998");
    expect(sanitizeOptionalBirthYear(" 2001 ")).toBe("2001");

    expect(sanitizeOptionalText("")).toBeUndefined();
    expect(sanitizeOptionalText("   ")).toBeUndefined();
    expect(sanitizeOptionalText("undefined")).toBeUndefined();
    expect(sanitizeOptionalText("null")).toBeUndefined();
    expect(sanitizeOptionalText("  Việt Nam  ")).toBe("Việt Nam");

    const clean = buildCleanUserProfilePayload({
      name: "  Minh  ",
      birthYear: "",
      nationality: "   ",
      language: "vi-VN",
      hobbies: "",
      preferences: "Friendly",
    });
    expect(clean).toEqual({
      name: "Minh",
      language: "vi-VN",
      hobbies: "",
      preferences: "Friendly",
    });
    expect("birthYear" in clean).toBe(false);
    expect("nationality" in clean).toBe(false);
    const serialized = JSON.stringify(clean);
    expect(serialized).not.toContain("undefined");
    expect(serialized).not.toMatch(/"birthYear"\s*:\s*0/);
  });

  it("OnboardingForm chỉ gắn dấu * ở tên gọi và cho vào khi chỉ nhập tên", async () => {
    const wrapper = mount(OnboardingForm);
    await nextTick();

    // Chỉ duy nhất nhãn Tên có dấu * bắt buộc
    expect(wrapper.findAll("label .required")).toHaveLength(1);
    expect(wrapper.get('label[for="name"]').find(".required").exists()).toBe(true);
    expect(wrapper.get('label[for="birthYear"]').find(".required").exists()).toBe(false);
    expect(wrapper.get('label[for="nationality"]').find(".required").exists()).toBe(false);

    // Mặc định năm sinh & quốc tịch đều trống
    expect((wrapper.get("#birthYear").element as HTMLInputElement).value).toBe("");
    expect((wrapper.get("#nationality").element as HTMLInputElement).value).toBe("");

    // Chỉ nhập tên -> submit thành công, không ghi 0 hay "undefined"
    await wrapper.get("#name").setValue("  Lan  ");
    await wrapper.get("form").trigger("submit.prevent");
    await flushPromises();

    expect(wrapper.find(".error-msg").exists()).toBe(false);
    expect(saveUserProfileMock).toHaveBeenCalledTimes(1);
    const saved = saveUserProfileMock.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.name).toBe("Lan");
    expect("birthYear" in saved).toBe(false);
    expect("nationality" in saved).toBe(false);
    expect(JSON.stringify(saved)).not.toContain("undefined");
    expect(wrapper.emitted("complete")).toHaveLength(1);

    wrapper.unmount();
  });

  it("UserProfile cho phép lưu khi năm sinh & quốc tịch trống, đồng thời làm sạch dữ liệu lỗi 0 / undefined cũ", async () => {
    userProfileRef.value = {
      name: "Bình",
      birthYear: 0,
      nationality: "undefined",
      language: "vi-VN",
      hobbies: "Đọc sách",
      preferences: "Concise",
    };

    const wrapper = mount(UserProfile);
    await nextTick();
    await nextTick();

    // Chỉ có 1 dấu * ở trường Tên
    expect(wrapper.findAll("label .required")).toHaveLength(1);
    expect((wrapper.get("#profileBirthYear").element as HTMLInputElement).value).toBe("");
    expect((wrapper.get("#profileNationality").element as HTMLInputElement).value).toBe("");

    // Nút Lưu vẫn bật khi chỉ có Tên
    const saveBtn = wrapper.get(".save-bar .btn-primary");
    expect((saveBtn.element as HTMLButtonElement).disabled).toBe(false);

    await saveBtn.trigger("click");
    await flushPromises();

    expect(saveUserProfileMock).toHaveBeenCalledTimes(1);
    const saved = saveUserProfileMock.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toEqual({
      name: "Bình",
      language: "vi-VN",
      hobbies: "Đọc sách",
      preferences: "Concise",
    });
    expect("birthYear" in saved).toBe(false);
    expect("nationality" in saved).toBe(false);

    wrapper.unmount();
  });
});
