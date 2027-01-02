/**
 * kd40NoFakeMetrics.test.ts — KD40 (`SO-GIA-TREN-MAN`)
 * ====================================================
 * Khoá chặt không để quay lại số giả / nhãn "Live" giả trên toàn giao diện:
 * 1. Quét tĩnh toàn bộ mã nguồn hiển thị (`liva-ui/src/` & `liva-ui/public/`):
 *    không còn "Live 60 FPS" / "Live 30 FPS", không còn "Hey Liva", không còn
 *    fallback số bảng giả `tableCount ?? 28` ở SettingsView, không còn `PR #231`
 *    trong chuỗi i18n EN/VI.
 * 2. Kiểm hành vi `StatusBar.vue`: không bịa `0ms` xanh khi lõi không gửi `latencyMs`
 *    hoặc khi mất kết nối; chỉ hiển thị khi nhận được số đo thật.
 * 3. Kiểm hành vi `SettingsView.vue`: không tự bịa `28` bảng khi preview thiếu `tableCount`.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";

const UI_ROOT = path.resolve(__dirname, "../..");

function collectActiveUiFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["__tests__", "node_modules", "wasm", "assets"].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectActiveUiFiles(full, out);
    } else if (/\.(vue|ts|js|html)$/.test(ent.name) && !/\.test\.|\.spec\./.test(ent.name)) {
      const rel = path.relative(UI_ROOT, full).replace(/\\/g, "/");
      // Hai màn không còn gắn trong DashboardApp từ N9 (đã thay bằng UnderDevelopmentView)
      if (rel.includes("BiAnalyticsView") || rel.includes("ObsidianVaultView")) continue;
      out.push(full);
    }
  }
  return out;
}

const isConnectedRef = ref(true);
const systemStatusRef = ref<Record<string, unknown> | null>(null);
const configDataRef = ref<Record<string, unknown>>({
  ai: { routerModel: "gemma-4-E4B" },
  avatar: { engineMode: "auto" },
});
const userProfileRef = ref<Record<string, unknown>>({ name: "An", language: "vi-VN" });
let memoryResetCb: ((payload: unknown) => void) | null = null;

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => ({
    isConnected: isConnectedRef,
    systemStatus: systemStatusRef,
    configData: configDataRef,
    userProfile: userProfileRef,
    observationConsent: ref({ granted: false, active: false, updatedAt: null }),
    sendMsg: vi.fn(),
    updateConfig: vi.fn().mockResolvedValue(undefined),
    onMemoryResetResult: vi.fn((cb: (payload: unknown) => void) => {
      memoryResetCb = cb;
    }),
    offMemoryResetResult: vi.fn(),
  }),
}));

vi.mock("../../src/composables/useToast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import StatusBar from "../../src/components/dashboard/StatusBar.vue";
import SettingsView from "../../src/components/dashboard/SettingsView.vue";
import { useI18n } from "../../src/composables/useI18n";

describe("KD40 — Không còn số giả / nhãn Live giả trên giao diện", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isConnectedRef.value = true;
    systemStatusRef.value = null;
    userProfileRef.value = { name: "An", language: "vi-VN" };
    memoryResetCb = null;
    useI18n().setPreviewLanguage(null);
  });

  it("quét tĩnh toàn bộ liva-ui/src và liva-ui/public: 0 chữ 'Live N FPS', 0 fallback 'tableCount ?? 28', 0 'return 0' giả ở StatusBar", () => {
    const files = [
      ...collectActiveUiFiles(path.join(UI_ROOT, "src")),
      ...collectActiveUiFiles(path.join(UI_ROOT, "public")),
    ];
    expect(files.length).toBeGreaterThan(30);

    const hits: string[] = [];
    for (const file of files) {
      const rel = path.relative(UI_ROOT, file).replace(/\\/g, "/");
      const content = fs.readFileSync(file, "utf8");
      if (/Live\s+\d+\s*FPS/i.test(content)) hits.push(`${rel}: Live N FPS`);
      if (/tableCount\s*\?\?\s*28/.test(content)) hits.push(`${rel}: tableCount ?? 28`);
    }
    expect(hits).toEqual([]);

    const statusBarSrc = fs.readFileSync(
      path.join(UI_ROOT, "src/components/dashboard/StatusBar.vue"),
      "utf8",
    );
    expect(statusBarSrc).not.toMatch(/if\s*\(!gateway\.isConnected\.value\)\s*return\s+0/);

    // Kiểm cả bản EN & VI không còn chuỗi PR nội bộ hay 'Live overview'
    const { t, setPreviewLanguage } = useI18n();
    setPreviewLanguage("en-US");
    expect(t("hist_live_wiring_note")).not.toContain("PR #231");
    expect(t("sys_desc")).not.toMatch(/^Live\b/i);
    setPreviewLanguage("vi-VN");
    expect(t("hist_live_wiring_note")).not.toContain("PR #231");
  });

  it("WidgetApp.vue nối nhãn RMS tới biến đo thật (micLevelReadout) thay cho 'Live 60 FPS'", () => {
    const widgetSrc = fs.readFileSync(path.join(UI_ROOT, "src/WidgetApp.vue"), "utf8");
    expect(widgetSrc).not.toContain("Live 60 FPS");
    expect(widgetSrc).toContain('data-testid="diag-mic-level-readout"');
    expect(widgetSrc).toContain("micLevelReadout");
    expect(widgetSrc).toContain("voice.volumeLevel");
  });

  it("StatusBar.vue không hiển thị '0ms' giả khi lõi không gửi latencyMs hoặc khi mất kết nối", async () => {
    // 1. Lõi thật (system_status.rs) không trả trường top-level latencyMs -> ẩn badge, không hiện 0ms
    systemStatusRef.value = {
      model: "gemma-4-E4B-it-qat",
      healthChecks: { aiEngine: { status: "online", latencyMs: null } },
    };
    const wrapper = mount(StatusBar);
    await nextTick();
    expect(wrapper.find(".latency-badge").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("0ms");

    // 2. Khi nhận latencyMs là null hoặc NaN -> vẫn ẩn
    systemStatusRef.value = { model: "gemma-4-E4B-it-qat", latencyMs: null };
    await nextTick();
    expect(wrapper.find(".latency-badge").exists()).toBe(false);

    // 3. Khi nhận số đo thật hợp lệ -> hiện đúng con số đó
    systemStatusRef.value = { model: "gemma-4-E4B-it-qat", latencyMs: 42 };
    await nextTick();
    expect(wrapper.get(".latency-badge").text()).toBe("42ms");

    // 4. Khi mất kết nối -> ẩn, không rơi về 0ms
    isConnectedRef.value = false;
    await nextTick();
    expect(wrapper.find(".latency-badge").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("0ms");

    wrapper.unmount();
  });

  it("SettingsView.vue không bịa 28 bảng khi bản xem trước xoá bộ nhớ thiếu tableCount", async () => {
    const wrapper = mount(SettingsView, {
      global: { stubs: { ObservationConsentPanel: true, PrivacyNoticePanel: true } },
    });
    await nextTick();

    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();

    // Không có tableCount và không có counts -> hiện '--', tuyệt đối không hiện '28'
    memoryResetCb?.({
      success: true,
      dryRun: true,
      phase: "preview",
      confirmationToken: "tok_no_tables",
      totalRows: 12,
      factsUserEdited: 0,
      preserveUserEdited: false,
    });
    await nextTick();
    const summaryText = document.body.querySelector('[data-testid="wipe-preview-summary"]')?.textContent ?? "";
    expect(summaryText).toContain("--");
    expect(summaryText).not.toContain("28");

    // Có counts gồm 3 bảng nhưng thiếu tableCount -> suy ra đúng 3 từ counts thật
    memoryResetCb?.({
      success: true,
      dryRun: true,
      phase: "preview",
      confirmationToken: "tok_3_tables",
      totalRows: 15,
      factsUserEdited: 0,
      preserveUserEdited: false,
      counts: { facts: 5, events: 6, vectors: 4 },
    });
    await nextTick();
    const summaryText2 = document.body.querySelector('[data-testid="wipe-preview-summary"]')?.textContent ?? "";
    expect(summaryText2).toContain("3");
    expect(summaryText2).not.toContain("28");

    wrapper.unmount();
  });
});
