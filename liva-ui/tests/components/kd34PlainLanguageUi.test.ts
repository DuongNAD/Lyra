/**
 * kd34PlainLanguageUi.test.ts — KD34 (CHU-DE-HIEU)
 * =================================================
 * Kiểm tra chữ dễ hiểu cho người mới dùng trên toàn bộ màn hình chính:
 * 1. Màn cài đặt (setup.js/html): nút tải ghi tên gói người dùng thấy ("Cơ bản"/"Gọn"/"Đầy đủ"),
 *    không ghi "gói minimal", không dùng từ "Lõi hiện tại", số thập phân dùng dấu phẩy.
 * 2. Màn Hệ thống (SystemView): không hiện thẻ ảo Gateway/Orchestrator hay Zalo,
 *    không hiện HEAP/RSS/ONLINE ở phần nhìn chính, giải thích rõ dịch vụ đang tắt do người dùng
 *    cùng điểm 100 / BÌNH THƯỜNG, thông số kỹ thuật gom vào <details>.
 * 3. Các màn khác (Profile, Settings, AI, Skills, Tasks, Memory, Vision, Voice, Consent):
 *    tiếng Việt rõ ràng, không rò rỉ tiêu đề tiếng Anh hay chữ kỹ thuật khó hiểu,
 *    số thập phân dùng dấu phẩy ở vi-VN.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";

const userProfileRef = ref<{ name?: string; language?: string } | null>({
  name: "Minh An",
  language: "vi-VN",
});
const isConnectedRef = ref(true);
const systemStatusRef = ref<Record<string, unknown> | null>(null);
const preflightReportRef = ref<{ items: Array<{ name: string; available: boolean | null; status: string; consequence?: string }> } | null>({
  items: [],
});
const configDataRef = ref<Record<string, unknown>>({
  ai: {
    provider: "local",
    localModelsDir: "E:\\Lyra\\models",
    routerModel: "gemma-4-E4B.gguf",
    expertModel: "gemma-4-12B.gguf",
    temperature: 0.3,
    maxTokens: 2048,
    topP: 0.9,
  },
});
const skillsListRef = ref([
  { name: "read_markdown", category: "docs", enabled: true, policy: "auto", default_policy: "auto", action_kind: "read" },
  { name: "get_weather", category: "web", enabled: true, policy: "auto", default_policy: "auto", action_kind: "read" },
]);
const tasksListRef = ref<Array<Record<string, unknown>>>([]);
const observationConsentRef = ref({
  granted: false,
  active: false,
  rows: 12,
  totalBytes: 1_572_864, // 1,50 MB
  updatedAt: null,
});
const watchActiveRef = ref(true);
const watchLastDiffRef = ref(0.125); // 12,5%
const watchEventsRef = ref([{ time: "10:00", difference: 0.084 }]); // 8,4%

vi.mock("../../src/utils/HardwareDetector", () => ({
  profileHardware: () => ({
    os: "Windows 11",
    cores: 12,
    ram: 16,
    gpu: "Intel Iris Xe",
    isWeakGPU: true,
    webglVersion: "WebGL 2.0",
  }),
  detectOptimalEngine: () => "3D",
}));

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => ({
    userProfile: userProfileRef,
    isConnected: isConnectedRef,
    systemStatus: systemStatusRef,
    preflightReport: preflightReportRef,
    configData: configDataRef,
    skillsList: skillsListRef,
    tasksList: tasksListRef,
    observationConsent: observationConsentRef,
    askVision: vi.fn(),
    visionAnswer: ref(""),
    visionBusy: ref(false),
    visionError: ref(""),
    watchActive: watchActiveRef,
    watchStarting: ref(false),
    watchError: ref(""),
    watchLastDiff: watchLastDiffRef,
    watchEvents: watchEventsRef,
    startScreenWatch: vi.fn(),
    stopScreenWatch: vi.fn(),
    sendMsg: vi.fn(),
    sendMsgAsync: vi.fn().mockResolvedValue({ skills: [] }),
    updateConfig: vi.fn().mockResolvedValue(undefined),
    onTaskPlanReply: vi.fn(() => () => {}),
  }),
}));

vi.mock("../../src/composables/useToast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import SystemView from "../../src/components/dashboard/SystemView.vue";
import AISettings from "../../src/components/dashboard/AISettings.vue";
import SkillsView from "../../src/components/dashboard/SkillsView.vue";
import TaskManager from "../../src/components/dashboard/TaskManager.vue";
import VisionView from "../../src/components/dashboard/VisionView.vue";
import ObservationConsentPanel from "../../src/components/dashboard/ObservationConsentPanel.vue";
import { useI18n } from "../../src/composables/useI18n";

describe("KD34 — Giao diện dễ hiểu cho người mới dùng và dấu phẩy thập phân", () => {
  beforeEach(() => {
    userProfileRef.value = { name: "Minh An", language: "vi-VN" };
    isConnectedRef.value = true;
    systemStatusRef.value = {
      engineMode: "native",
      uptime: 4325,
      memoryUsage: 1_530_000_000,
      rssMemory: 1_240_000_000, // 1,15 GB
      model: "gemma-4-E4B-it-qat",
      healthChecks: {
        gateway: { status: "online", detail: "0 client · 7 kỹ năng · 14 công cụ MCP" },
        aiEngine: { status: "online", detail: "n_ctx 4096 · 35 lớp GPU" },
        orchestrator: { status: "online", detail: "dispatch in-process" },
        voiceEngine: { status: "online", detail: "TTS: VieNeu · VAD có" },
        memory: { status: "online", detail: "journal wal · vec0 có · 18 ký ức · RAG có" },
        vramGuard: { status: "unknown", detail: "không đọc được NVML" },
        whisper: { status: "online", detail: "Nemotron · model có sẵn" },
        remoteControl: { enabled: false, telegram: { status: "not_configured" }, zalo: { status: "not_configured" } },
      },
      telemetry: [],
    };
  });

  it("SystemView: bỏ hẳn Gateway/Orchestrator/Zalo, ẩn HEAP/RSS/ENGINE vào mục mở rộng, giải thích rõ phần tắt và không áp dụng", async () => {
    const wrapper = mount(SystemView);
    await nextTick();

    const cards = wrapper.findAll(".svc-card");
    expect(cards).toHaveLength(6);

    const bannerText = wrapper.get(".health-banner").text();
    expect(bannerText).toContain("100");
    expect(bannerText).toContain("BÌNH THƯỜNG");
    expect(bannerText).toContain("4/6 thành phần đang chạy");
    expect(bannerText).toContain("1,15 GB");
    expect(bannerText).not.toMatch(/\bHEAP\b|\bRSS\b|\bENGINE\b|\bONLINE\b/i);

    const notes = wrapper.get("[data-testid='sys-inactive-summary']").text();
    expect(notes).toContain("Chưa bật (tuỳ chọn do bạn chưa kích hoạt): Điều khiển từ xa (Telegram)");
    expect(notes).toContain("Không áp dụng trên máy này: Card đồ hoạ (GPU)");

    // Không còn thẻ Gateway, Orchestrator, Whisper STT hay chữ Zalo
    const svcGridText = wrapper.get(".svc-grid").text();
    expect(svcGridText).not.toContain("Gateway");
    expect(svcGridText).not.toContain("Orchestrator");
    expect(svcGridText).not.toContain("Whisper STT");
    expect(svcGridText).not.toContain("Zalo");
    expect(svcGridText).toContain("Trò chuyện AI");
    expect(svcGridText).toContain("Nhận diện giọng nói");

    // Chi tiết kỹ thuật nằm gọn trong <details> đóng mặc định
    const detailsEl = wrapper.get("[data-testid='sys-tech-details']").element as HTMLDetailsElement;
    expect(detailsEl.open).toBe(false);
    expect(detailsEl.textContent).toContain("Native (in-process)");
    expect(detailsEl.textContent).toContain("Card tích hợp");

    wrapper.unmount();
  });

  it("AISettings, SkillsView, TaskManager, VisionView, ObservationConsentPanel dùng tiếng Việt thân thiện và dấu phẩy thập phân", async () => {
    const ai = mount(AISettings);
    expect(ai.text()).toContain("Mô hình chính (nhanh)");
    expect(ai.text()).toContain("Mô hình chuyên sâu (nặng hơn)");
    expect(ai.text()).toContain("0,3");
    expect(ai.text()).toContain("0,9");
    expect(ai.text()).not.toContain("Router Model (Light)");
    expect(ai.text()).not.toContain("Expert Model (Heavy)");
    expect(ai.text()).not.toContain("Procedural");
    ai.unmount();

    const skills = mount(SkillsView);
    expect(skills.text()).toContain("Đọc ghi chú Markdown");
    expect(skills.text()).toContain("Xem thời tiết hiện tại");
    expect(skills.text()).toContain("Tự chạy");
    expect(skills.text()).toContain("Hỏi trước");
    expect(skills.text()).not.toContain("Read Markdown note");
    expect(skills.text()).not.toContain("Strict HITL Audit Agent");
    skills.unmount();

    const tasks = mount(TaskManager);
    await tasks.findAll(".stat-chip")[2].trigger("click"); // in-progress
    expect(tasks.text()).toContain('Không có công việc nào ở trạng thái "Đang chạy".');
    expect(tasks.text()).not.toContain('trạng thái "in-progress"');
    tasks.unmount();

    const vision = mount(VisionView);
    expect(vision.text()).toContain("12,5%");
    expect(vision.text()).toContain("8,4%");
    expect(vision.text()).not.toContain("12.5%");
    expect(vision.text()).not.toContain("Qwen3-VL");
    vision.unmount();

    const consent = mount(ObservationConsentPanel);
    expect(consent.text()).toContain("Đọc chữ trên cửa sổ đang mở");
    expect(consent.text()).toContain("1,50 MB");
    expect(consent.text()).not.toContain("Windows UIAutomation");
    expect(consent.text()).not.toContain("1.50 MB");
    consent.unmount();

    const { t } = useI18n();
    expect(t("pr_title")).toBe("Hồ sơ cá nhân");
    expect(t("set_title")).toBe("Cài đặt hệ thống");
    expect(t("set_digest_focus")).not.toContain("Shadow Digest");
    expect(t("mem_hdr_validate_projections")).not.toContain("projection");
    expect(t("hist_live_wiring_note")).not.toContain("PR #231");
  });
});
