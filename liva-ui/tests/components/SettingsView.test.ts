import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";

const configDataRef = ref<Record<string, unknown>>({});
const sendMsgMock = vi.fn();
const updateConfigMock = vi.fn();

let memoryResetCb: ((payload: unknown) => void) | null = null;
const onMemoryResetResultMock = vi.fn((cb: (payload: unknown) => void) => {
  memoryResetCb = cb;
});
const offMemoryResetResultMock = vi.fn(() => {
  memoryResetCb = null;
});

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => ({
    configData: configDataRef,
    observationConsent: ref({ granted: false, active: false, updatedAt: null }),
    sendMsg: sendMsgMock,
    updateConfig: updateConfigMock,
    onMemoryResetResult: onMemoryResetResultMock,
    offMemoryResetResult: offMemoryResetResultMock,
  }),
}));

vi.mock("../../src/composables/useI18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.error ? `${key}:${params.error}` : key,
    currentLang: ref("vi-VN"),
  }),
}));

const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();
vi.mock("../../src/composables/useToast", () => ({
  useToast: () => ({
    success: toastSuccessMock,
    error: toastErrorMock,
    info: vi.fn(),
  }),
}));

vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import SettingsView from "../../src/components/dashboard/SettingsView.vue";

describe("SettingsView.vue — proactive digests, config sync, error rollback & memory reset modal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    memoryResetCb = null;
    configDataRef.value = {};
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("requests get_config when configData is empty on mount and syncs all system fields when configData updates", async () => {
    const wrapper = mount(SettingsView, {
      global: { stubs: { ObservationConsentPanel: true } },
    });

    expect(sendMsgMock).toHaveBeenCalledWith("get_config");
    expect(wrapper.find("#digestFocusHour").exists()).toBe(false);
    expect(wrapper.find("#digestInterestsHour").exists()).toBe(false);

    // Backend pushes full system config asynchronously
    configDataRef.value = {
      system: {
        geolocationEnabled: true,
        digestInterestsEnabled: true,
        digestInterestsHour: 9,
        digestInterestsMinute: 15,
        digestInterestsDeliverUI: false,
        digestInterestsDeliverTelegram: true,
        digestInterestsDeliverZalo: true,
        digestInterestsDeliverEmail: true,
        digestFocusEnabled: true,
        digestFocusHour: 19,
        digestFocusMinute: 45,
        digestFocusDeliverUI: true,
        digestFocusDeliverTelegram: false,
        digestFocusDeliverZalo: true,
        digestFocusDeliverEmail: true,
        digestFocusTopics: "Rust, Vue 3",
      },
    };
    await nextTick();

    expect((wrapper.get("#isGeoEnabled").element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get("#digestFocusHour").element as HTMLInputElement).value).toBe("19");
    expect((wrapper.get("#digestFocusMinute").element as HTMLInputElement).value).toBe("45");
    expect((wrapper.get("#digestFocusTopics").element as HTMLTextAreaElement).value).toBe("Rust, Vue 3");
    expect((wrapper.get("#digestInterestsHour").element as HTMLInputElement).value).toBe("9");
    expect((wrapper.get("#digestInterestsMinute").element as HTMLInputElement).value).toBe("15");
    expect((wrapper.get("#digestInterestsDeliverZalo").element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get("#digestInterestsDeliverEmail").element as HTMLInputElement).checked).toBe(true);

    wrapper.unmount();
  });

  it("disables unread digest controls without saving, and saves/rolls back active geolocationEnabled", async () => {
    configDataRef.value = {
      system: {
        geolocationEnabled: false,
        digestFocusEnabled: true,
        digestInterestsEnabled: true,
      },
    };
    const wrapper = mount(SettingsView, {
      global: { stubs: { ObservationConsentPanel: true } },
    });
    await nextTick();
    expect(sendMsgMock).not.toHaveBeenCalledWith("get_config");

    // All unread digest inputs must be disabled and must not trigger updateConfig
    const digestIds = [
      "#digestFocusEnabled",
      "#digestFocusHour",
      "#digestFocusMinute",
      "#digestFocusDeliverUI",
      "#digestFocusDeliverTelegram",
      "#digestFocusDeliverZalo",
      "#digestFocusDeliverEmail",
      "#digestFocusTopics",
      "#digestInterestsEnabled",
      "#digestInterestsHour",
      "#digestInterestsMinute",
      "#digestInterestsDeliverUI",
      "#digestInterestsDeliverTelegram",
      "#digestInterestsDeliverZalo",
      "#digestInterestsDeliverEmail",
    ];
    for (const sel of digestIds) {
      expect((wrapper.get(sel).element as HTMLInputElement).disabled).toBe(true);
    }
    expect(updateConfigMock).not.toHaveBeenCalled();

    // Active geolocation toggle saves only geolocationEnabled
    await wrapper.get("#isGeoEnabled").setValue(true);
    await nextTick();
    expect(updateConfigMock).toHaveBeenLastCalledWith({
      system: { geolocationEnabled: true },
    });
    expect(toastSuccessMock).toHaveBeenCalledWith("set_saved");

    // Error on updateConfig -> rolls back isGeoEnabled reactive state
    updateConfigMock.mockRejectedValueOnce(new Error("IPC write rejected"));
    await wrapper.get("#isGeoEnabled").setValue(false);
    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("set_save_err:IPC write rejected");
    });
    expect((wrapper.get("#isGeoEnabled").element as HTMLInputElement).checked).toBe(true);

    wrapper.unmount();
  });

  it("handles K225 two-phase memory reset modal: preview, phrase guard, backup receipt, errors, timeout, and KeepAlive cleanup", async () => {
    const show = ref(true);
    const Host = defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, {
            default: () =>
              show.value
                ? h(SettingsView)
                : null,
          });
      },
    });
    const wrapper = mount(Host, {
      global: { stubs: { ObservationConsentPanel: true, PrivacyNoticePanel: true } },
    });

    // 1. Open modal -> fires Phase 1 preview (dryRun: true), cancel closes cleanly
    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();
    expect(document.body.querySelector(".modal-overlay")).not.toBeNull();
    expect(sendMsgMock).toHaveBeenCalledWith("reset_memory", {
      dryRun: true,
      preserveUserEdited: false,
    });
    const nextBtnLoading = document.body.querySelector('[data-testid="btn-wipe-next-step"]') as HTMLButtonElement;
    expect(nextBtnLoading.disabled).toBe(true);
    (document.body.querySelector(".btn-cancel") as HTMLButtonElement).click();
    await nextTick();
    expect(document.body.querySelector(".modal-overlay")).toBeNull();

    // 2. Open modal -> Phase 1 preview arrives -> Step 2 rejects wrong phrase -> accepts XOA TOAN BO -> shows backupPath & SHA-256
    sendMsgMock.mockClear();
    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();
    memoryResetCb?.({
      success: true,
      dryRun: true,
      phase: "preview",
      confirmationToken: "rst_token_abc",
      tableCount: 28,
      totalRows: 42,
      factsUserEdited: 2,
      preserveUserEdited: false,
      counts: { facts: 5, events: 20, evidence_log: 17 },
    });
    await nextTick();
    expect(document.body.querySelector('[data-testid="wipe-preview-summary"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="wipe-user-edited-warn"]')).not.toBeNull();

    const nextBtnReady = document.body.querySelector('[data-testid="btn-wipe-next-step"]') as HTMLButtonElement;
    expect(nextBtnReady.disabled).toBe(false);
    nextBtnReady.click();
    await nextTick();

    const phraseInput = document.body.querySelector('[data-testid="wipe-confirm-phrase-input"]') as HTMLInputElement;
    const execBtn = document.body.querySelector('[data-testid="btn-wipe-execute"]') as HTMLButtonElement;
    expect(phraseInput).not.toBeNull();
    expect(execBtn.disabled).toBe(true);

    // Wrong phrase keeps execute button disabled
    phraseInput.value = "xoa tam";
    phraseInput.dispatchEvent(new Event("input"));
    await nextTick();
    expect(execBtn.disabled).toBe(true);

    // Correct phrase enables execute button and sends Phase 2 with token + phrase
    phraseInput.value = "XOA TOAN BO";
    phraseInput.dispatchEvent(new Event("input"));
    await nextTick();
    expect(execBtn.disabled).toBe(false);
    execBtn.click();
    await nextTick();
    expect(sendMsgMock).toHaveBeenLastCalledWith("reset_memory", {
      dryRun: false,
      confirmationToken: "rst_token_abc",
      confirmPhrase: "XOA TOAN BO",
      preserveUserEdited: false,
    });

    memoryResetCb?.({
      success: true,
      dryRun: false,
      phase: "executed",
      backupPath: "/tmp/backups/memory-pre-reset-20261214.sqlite.bak",
      backupSha256: "a".repeat(64),
      walTruncated: true,
    });
    await nextTick();
    expect(toastSuccessMock).toHaveBeenCalledWith("set_wipe_success");
    expect(document.body.querySelector('[data-testid="wipe-backup-path"]')?.textContent).toContain(
      "memory-pre-reset-20261214.sqlite.bak",
    );
    expect(document.body.querySelector('[data-testid="wipe-backup-sha256"]')?.textContent).toBe(
      "a".repeat(64),
    );
    expect(
      document.body.querySelector('[data-testid="wipe-backup-manual-delete-notice"]')?.textContent?.trim(),
    ).toBe("set_wipe_backup_manual_delete_notice");
    // Modal stays open so the user can record the backup path & SHA-256 until clicking Close
    await vi.advanceTimersByTimeAsync(2500);
    await nextTick();
    expect(document.body.querySelector(".modal-overlay")).not.toBeNull();
    (document.body.querySelector(".btn-cancel") as HTMLButtonElement).click();
    await nextTick();
    expect(document.body.querySelector(".modal-overlay")).toBeNull();

    // 3. Error response on Phase 2 -> toast + error banner
    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();
    memoryResetCb?.({
      success: true,
      dryRun: true,
      phase: "preview",
      confirmationToken: "rst_token_err",
      tableCount: 28,
      totalRows: 10,
      factsUserEdited: 0,
      preserveUserEdited: false,
    });
    await nextTick();
    (document.body.querySelector('[data-testid="btn-wipe-next-step"]') as HTMLButtonElement).click();
    await nextTick();
    const input2 = document.body.querySelector('[data-testid="wipe-confirm-phrase-input"]') as HTMLInputElement;
    input2.value = "DELETE ALL";
    input2.dispatchEvent(new Event("input"));
    await nextTick();
    (document.body.querySelector('[data-testid="btn-wipe-execute"]') as HTMLButtonElement).click();
    await nextTick();
    memoryResetCb?.({ success: false, error: "backup directory read-only" });
    await nextTick();
    expect(toastErrorMock).toHaveBeenCalledWith("set_wipe_error:backup directory read-only");
    expect(document.body.querySelector(".result-error")?.textContent).toContain(
      "backup directory read-only",
    );
    (document.body.querySelector(".btn-cancel") as HTMLButtonElement).click();
    await nextTick();

    // 4. Gateway 15s timeout fires if preview does not answer
    toastErrorMock.mockClear();
    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();
    await vi.advanceTimersByTimeAsync(15000);
    await nextTick();
    expect(offMemoryResetResultMock).toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith(expect.stringContaining("Timeout"));
    (document.body.querySelector(".btn-cancel") as HTMLButtonElement).click();
    await nextTick();

    // 5. Deactivate under KeepAlive BEFORE 15s timeout -> timer cancelled, no toast
    toastErrorMock.mockClear();
    await wrapper.get(".btn-danger").trigger("click");
    await nextTick();
    show.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(16000);
    expect(toastErrorMock).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it("K283: câu chữ VI và EN sau khi xóa nói rõ đường dẫn sao lưu, dữ liệu cũ vẫn còn và cần tự xóa tệp", async () => {
    const actualI18n = await vi.importActual<typeof import("../../src/composables/useI18n")>(
      "../../src/composables/useI18n",
    );
    const { setPreviewLanguage, t } = actualI18n.useI18n();

    setPreviewLanguage("vi-VN");
    expect(t("set_wipe_backup_path_label")).toContain("sao lưu");
    const viNotice = t("set_wipe_backup_manual_delete_notice");
    expect(viNotice).toContain("vẫn chứa toàn bộ dữ liệu cũ");
    expect(viNotice).toContain("tự xóa tệp sao lưu");
    expect(viNotice).toContain("xóa hẳn");

    setPreviewLanguage("en-US");
    expect(t("set_wipe_backup_path_label").toLowerCase()).toContain("backup file");
    const enNotice = t("set_wipe_backup_manual_delete_notice").toLowerCase();
    expect(enNotice).toContain("still contains all of your old data");
    expect(enNotice).toContain("delete that backup file yourself");
    expect(enNotice).toContain("erase");

    setPreviewLanguage("vi-VN");
  });
});
