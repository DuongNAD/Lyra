<script setup lang="ts">
import { ref, computed, watch, onActivated, onMounted, onDeactivated, onUnmounted } from 'vue';
import type { LivaConfig, ProfileMemoryMode } from 'liva-common';
import { useGateway } from '../../composables/useGateway';
import { useI18n } from '../../composables/useI18n';
import { useFontSize, type FontSizeLevel } from '../../composables/useFontSize';
import { readHoloEnabled, writeHoloEnabled } from '../../composables/useHoloScreen';
import { useToast } from '../../composables/useToast';
import { logger } from '../../utils/logger';
import { formatMemoryResetError } from '../../utils/memoryResetError';
// U20 bước 1 — công tắc đồng ý quan sát thụ động. Đặt ở Cài đặt vì đây là quyết
// định quyền riêng tư, không phải một tuỳ chọn tính năng.
import ObservationConsentPanel from './ObservationConsentPanel.vue';
import PrivacyNoticePanel from '../PrivacyNoticePanel.vue';
import HistorySettingsCard from './memory/HistorySettingsCard.vue';

// Track pending reset timeout for cleanup
let resetTimeout: ReturnType<typeof setTimeout> | null = null;

const gateway = useGateway();
const { t, currentLang } = useI18n();
const { fontSize, options: fontSizeOptions, initFontSize, setFontSize } = useFontSize();
const toast = useToast();

const selectFontSize = (level: FontSizeLevel) => {
    const applied = setFontSize(level);
    toast.success(t('set_font_size_toast', { size: t(applied.labelKey) }));
};
const isOpeningSetup = ref(false);
const isDesktopTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const openModelSetup = async () => {
    if (!isDesktopTauri() || isOpeningSetup.value) return;
    isOpeningSetup.value = true;
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('open_setup');
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error('[SettingsView]', 'Không mở được màn tải mô hình', detail);
        toast.error(
            currentLang.value === 'vi-VN'
                ? `Không mở được màn tải mô hình: ${detail}`
                : `Could not open model downloader: ${detail}`,
        );
    } finally {
        isOpeningSetup.value = false;
    }
};
const isGeoEnabled = ref(false);
const digestInterestsEnabled = ref(false);
const digestInterestsHour = ref(7);
const digestInterestsMinute = ref(0);
const digestInterestsDeliverUI = ref(true);
const digestInterestsDeliverTelegram = ref(true);
const digestInterestsDeliverZalo = ref(false);
const digestInterestsDeliverEmail = ref(false);

const digestFocusEnabled = ref(false);
const digestFocusHour = ref(8);
const digestFocusMinute = ref(0);
const digestFocusDeliverUI = ref(true);
const digestFocusDeliverTelegram = ref(true);
const digestFocusDeliverZalo = ref(false);
const digestFocusDeliverEmail = ref(false);
const digestFocusTopics = ref("");

const isSaving = ref(false);
let lastConfirmedGeo = false;

// K57 PR 4 / QD-MEMORY-0712: chế độ tự rút hồ sơ từ trò chuyện (mặc định `auto`)
const profileMemoryMode = ref<ProfileMemoryMode>('auto');
const autoExtractNoticeShown = ref(false);
const isSavingProfileMemory = ref(false);
let lastConfirmedProfileMode: ProfileMemoryMode = 'auto';
let lastConfirmedNoticeShown = false;

const showAutoExtractNotice = computed(
    () => profileMemoryMode.value === 'auto' && !autoExtractNoticeShown.value,
);

const normalizeProfileMode = (raw: unknown): ProfileMemoryMode => {
    if (raw === 'explicit_only' || raw === 'off' || raw === 'auto') {
        return raw;
    }
    return 'auto';
};

// K49 (BL-26 phần 1): Khởi động cùng Windows (mặc định tắt) & trạng thái phím tắt toàn cục Ctrl+Shift+S
interface GlobalShortcutStatus {
    shortcut: string;
    registered: boolean;
    error: string | null;
}

const isTauriDesktop = (): boolean =>
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const desktopRuntime = ref(isTauriDesktop());
const autostartEnabled = ref(false);
const autostartBusy = ref(false);
const globalShortcutStatus = ref<GlobalShortcutStatus | null>(null);
// K64 (N60): Thông báo hệ thống khi hẹn giờ/báo thức đổ chuông (mặc định bật)
const holoEnabled = ref(readHoloEnabled());
const onHoloChange = (event: Event) => {
    holoEnabled.value = (event.target as HTMLInputElement).checked;
    writeHoloEnabled(holoEnabled.value);
};
const timerNotifyEnabled = ref(true);
const timerNotifyBusy = ref(false);
let shortcutStatusUnlisten: (() => void) | null = null;
let settingsUnmounted = false;

const syncDesktopStartupAndHotkey = async () => {
    desktopRuntime.value = isTauriDesktop();
    if (!desktopRuntime.value) {
        autostartEnabled.value = false;
        globalShortcutStatus.value = null;
        timerNotifyEnabled.value = true;
        return;
    }

    try {
        const { isEnabled } = await import('@tauri-apps/plugin-autostart');
        const enabled = await isEnabled();
        if (!settingsUnmounted) {
            autostartEnabled.value = Boolean(enabled);
        }
    } catch (error) {
        logger.warn('[SettingsView]', 'Không đọc được trạng thái autostart:', error);
        if (!settingsUnmounted) {
            autostartEnabled.value = false;
        }
    }

    try {
        const { invoke } = await import('@tauri-apps/api/core');
        const status = await invoke<GlobalShortcutStatus>('get_global_shortcut_status');
        if (!settingsUnmounted && status) {
            globalShortcutStatus.value = status;
        }
    } catch (error) {
        logger.warn('[SettingsView]', 'Không đọc được trạng thái phím tắt toàn cục:', error);
    }

    try {
        const { invoke } = await import('@tauri-apps/api/core');
        const enabled = await invoke<boolean>('get_timer_notification_enabled');
        if (!settingsUnmounted && typeof enabled === 'boolean') {
            timerNotifyEnabled.value = enabled;
        }
    } catch (error) {
        logger.warn('[SettingsView]', 'Không đọc được trạng thái thông báo hẹn giờ:', error);
    }
};

const onTimerNotifyChange = async (event: Event) => {
    const input = event.target as HTMLInputElement | null;
    if (!input || !desktopRuntime.value || timerNotifyBusy.value) return;

    const targetEnabled = input.checked;
    const prevEnabled = timerNotifyEnabled.value;
    timerNotifyBusy.value = true;
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        const saved = await invoke<boolean>('set_timer_notification_enabled', {
            enabled: targetEnabled,
        });
        timerNotifyEnabled.value = typeof saved === 'boolean' ? saved : targetEnabled;
        toast.success(
            t(
                timerNotifyEnabled.value
                    ? 'set_timer_notify_enabled_toast'
                    : 'set_timer_notify_disabled_toast',
            ),
        );
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error('[SettingsView]', 'Cập nhật thông báo hẹn giờ thất bại:', detail);
        timerNotifyEnabled.value = prevEnabled;
        input.checked = prevEnabled;
        toast.error(t('set_timer_notify_err', { error: detail }));
    } finally {
        timerNotifyBusy.value = false;
    }
};

const onAutostartChange = async (event: Event) => {
    const input = event.target as HTMLInputElement | null;
    if (!input || !desktopRuntime.value || autostartBusy.value) return;

    const targetEnabled = input.checked;
    const prevEnabled = autostartEnabled.value;
    autostartBusy.value = true;
    try {
        const { enable, disable } = await import('@tauri-apps/plugin-autostart');
        if (targetEnabled) {
            await enable();
        } else {
            await disable();
        }
        autostartEnabled.value = targetEnabled;
        toast.success(
            t(targetEnabled ? 'set_autostart_enabled_toast' : 'set_autostart_disabled_toast'),
        );
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error('[SettingsView]', 'Cập nhật autostart thất bại:', detail);
        autostartEnabled.value = prevEnabled;
        input.checked = prevEnabled;
        toast.error(t('set_autostart_err', { error: detail }));
    } finally {
        autostartBusy.value = false;
    }
};

// K225: Memory Reset Two-Phase State (Pha 1 preview -> Pha 2 confirm phrase + token -> backup SHA-256 + wipe)
const showResetConfirm = ref(false);
const resetStep = ref<'preview' | 'confirm'>('preview');
const isLoadingResetPreview = ref(false);
const isResetting = ref(false);
const resetConfirmInput = ref('');
interface MemoryResetPreview {
    confirmationToken: string;
    expiresAtMs?: number;
    requiredPhrase?: string;
    preserveUserEdited: boolean;
    tableCount: number | null;
    totalRows: number;
    factsUserEdited: number;
    counts?: Record<string, number>;
}
interface MemoryResetResult {
    success: boolean;
    dryRun?: boolean;
    phase?: 'preview' | 'executed';
    error?: string;
    warning?: string;
    confirmationToken?: string;
    expiresAtMs?: number;
    requiredPhrase?: string;
    preserveUserEdited?: boolean;
    tableCount?: number;
    totalRows?: number;
    totalRowsDeleted?: number;
    factsUserEdited?: number;
    counts?: Record<string, number>;
    backupPath?: string;
    backupSha256?: string;
    backupBytes?: number;
    walTruncated?: boolean;
}
const resetPreview = ref<MemoryResetPreview | null>(null);
const resetResult = ref<MemoryResetResult | null>(null);

const requiredResetPhrase = computed(() =>
    currentLang.value === 'vi-VN' ? 'XOA TOAN BO' : 'DELETE ALL',
);
const isResetPhraseValid = computed(() => {
    const normalized = resetConfirmInput.value.trim().toUpperCase();
    return (
        normalized === 'XOA TOAN BO' ||
        normalized === 'XOÁ TOÀN BỘ' ||
        normalized === 'XÓA TOÀN BỘ' ||
        normalized === 'DELETE ALL'
    );
});
const canExecuteReset = computed(
    () =>
        !isResetting.value &&
        Boolean(resetPreview.value?.confirmationToken) &&
        isResetPhraseValid.value,
);
const previewNonEmptyTables = computed(() => {
    const counts = resetPreview.value?.counts;
    if (!counts) return [] as Array<{ table: string; count: number }>;
    return Object.entries(counts)
        .filter(([k, v]) => !k.startsWith('facts_user_edited') && typeof v === 'number' && v > 0)
        .map(([table, count]) => ({ table, count }));
});

const syncConfig = () => {
    const sys = gateway.configData.value?.system;
    isGeoEnabled.value = sys?.geolocationEnabled ?? false;
    lastConfirmedGeo = isGeoEnabled.value;
    digestInterestsEnabled.value = sys?.digestInterestsEnabled ?? false;
    digestInterestsHour.value = sys?.digestInterestsHour ?? 7;
    digestInterestsMinute.value = sys?.digestInterestsMinute ?? 0;
    digestInterestsDeliverUI.value = sys?.digestInterestsDeliverUI ?? true;
    digestInterestsDeliverTelegram.value = sys?.digestInterestsDeliverTelegram ?? true;
    digestInterestsDeliverZalo.value = sys?.digestInterestsDeliverZalo ?? false;
    digestInterestsDeliverEmail.value = sys?.digestInterestsDeliverEmail ?? false;

    digestFocusEnabled.value = sys?.digestFocusEnabled ?? false;
    digestFocusHour.value = sys?.digestFocusHour ?? 8;
    digestFocusMinute.value = sys?.digestFocusMinute ?? 0;
    digestFocusDeliverUI.value = sys?.digestFocusDeliverUI ?? true;
    digestFocusDeliverTelegram.value = sys?.digestFocusDeliverTelegram ?? true;
    digestFocusDeliverZalo.value = sys?.digestFocusDeliverZalo ?? false;
    digestFocusDeliverEmail.value = sys?.digestFocusDeliverEmail ?? false;
    digestFocusTopics.value = sys?.digestFocusTopics ?? "";

    const mem = gateway.configData.value?.memory;
    profileMemoryMode.value = normalizeProfileMode(mem?.profileMode);
    autoExtractNoticeShown.value = Boolean(mem?.autoExtractNoticeShown ?? false);
    lastConfirmedProfileMode = profileMemoryMode.value;
    lastConfirmedNoticeShown = autoExtractNoticeShown.value;
};

// ANTI-ZOMBIE RAM (Rule 4.8): Component trong <KeepAlive> phải sync dữ liệu khi quay lại tab
onMounted(() => {
    settingsUnmounted = false;
    initFontSize();
    // If config isn't loaded yet, request it
    if (!gateway.configData.value || Object.keys(gateway.configData.value).length === 0) {
        gateway.sendMsg('get_config');
    } else {
        syncConfig();
    }
    void syncDesktopStartupAndHotkey();

    if (isTauriDesktop()) {
        import('@tauri-apps/api/event')
            .then(({ listen }) =>
                listen<GlobalShortcutStatus>('liva:global-shortcut-status', (ev) => {
                    if (!settingsUnmounted && ev.payload) {
                        globalShortcutStatus.value = ev.payload;
                    }
                }),
            )
            .then((unlisten) => {
                if (settingsUnmounted) {
                    Promise.resolve()
                        .then(() => unlisten())
                        .catch((err) => {
                            logger.warn('[SettingsView] Failed to unlisten shortcut status:', err);
                        });
                    return;
                }
                shortcutStatusUnlisten = unlisten;
            })
            .catch((err) => {
                logger.warn('[SettingsView] Failed to listen liva:global-shortcut-status:', err);
            });
    }
});
onActivated(() => {
    syncConfig();
    void syncDesktopStartupAndHotkey();
});
onDeactivated(() => {
    // Cancel any pending reset timeout when tab is deactivated
    if (resetTimeout) {
        clearTimeout(resetTimeout);
        resetTimeout = null;
    }
    gateway.offMemoryResetResult(onMemoryResetResult);
    isLoadingResetPreview.value = false;
    isResetting.value = false;
});
onUnmounted(() => {
    settingsUnmounted = true;
    if (resetTimeout) {
        clearTimeout(resetTimeout);
        resetTimeout = null;
    }
    gateway.offMemoryResetResult(onMemoryResetResult);
    if (shortcutStatusUnlisten) {
        const unlisten = shortcutStatusUnlisten;
        shortcutStatusUnlisten = null;
        Promise.resolve()
            .then(() => unlisten())
            .catch((err) => {
                logger.warn('[SettingsView] Failed to unlisten shortcut status:', err);
            });
    }
});

// Lắng nghe thay đổi lỡ config bị update ngầm qua WebSocket
watch(() => gateway.configData.value?.system, (newVal) => {
    if (newVal) {
        if (newVal.geolocationEnabled !== undefined) {
            isGeoEnabled.value = newVal.geolocationEnabled;
            lastConfirmedGeo = newVal.geolocationEnabled;
        }
        if (newVal.digestInterestsEnabled !== undefined) digestInterestsEnabled.value = newVal.digestInterestsEnabled;
        if (newVal.digestInterestsHour !== undefined) digestInterestsHour.value = newVal.digestInterestsHour;
        if (newVal.digestInterestsMinute !== undefined) digestInterestsMinute.value = newVal.digestInterestsMinute;
        if (newVal.digestInterestsDeliverUI !== undefined) digestInterestsDeliverUI.value = newVal.digestInterestsDeliverUI;
        if (newVal.digestInterestsDeliverTelegram !== undefined) digestInterestsDeliverTelegram.value = newVal.digestInterestsDeliverTelegram;
        if (newVal.digestInterestsDeliverZalo !== undefined) digestInterestsDeliverZalo.value = newVal.digestInterestsDeliverZalo;
        if (newVal.digestInterestsDeliverEmail !== undefined) digestInterestsDeliverEmail.value = newVal.digestInterestsDeliverEmail;

        if (newVal.digestFocusEnabled !== undefined) digestFocusEnabled.value = newVal.digestFocusEnabled;
        if (newVal.digestFocusHour !== undefined) digestFocusHour.value = newVal.digestFocusHour;
        if (newVal.digestFocusMinute !== undefined) digestFocusMinute.value = newVal.digestFocusMinute;
        if (newVal.digestFocusDeliverUI !== undefined) digestFocusDeliverUI.value = newVal.digestFocusDeliverUI;
        if (newVal.digestFocusDeliverTelegram !== undefined) digestFocusDeliverTelegram.value = newVal.digestFocusDeliverTelegram;
        if (newVal.digestFocusDeliverZalo !== undefined) digestFocusDeliverZalo.value = newVal.digestFocusDeliverZalo;
        if (newVal.digestFocusDeliverEmail !== undefined) digestFocusDeliverEmail.value = newVal.digestFocusDeliverEmail;
        if (newVal.digestFocusTopics !== undefined) digestFocusTopics.value = newVal.digestFocusTopics;
    }
}, { deep: true });

watch(() => gateway.configData.value?.memory, (newMem) => {
    if (newMem) {
        if (newMem.profileMode !== undefined) {
            profileMemoryMode.value = normalizeProfileMode(newMem.profileMode);
            lastConfirmedProfileMode = profileMemoryMode.value;
        }
        if (newMem.autoExtractNoticeShown !== undefined) {
            autoExtractNoticeShown.value = Boolean(newMem.autoExtractNoticeShown);
            lastConfirmedNoticeShown = autoExtractNoticeShown.value;
        }
    }
}, { deep: true });

const saveProfileMemorySettings = async (markNoticeShown = true) => {
    isSavingProfileMemory.value = true;
    const nextNoticeShown = markNoticeShown ? true : autoExtractNoticeShown.value;
    try {
        const payload = {
            memory: {
                profileMode: profileMemoryMode.value,
                autoExtractNoticeShown: nextNoticeShown,
            },
        };
        logger.info('[SettingsView]', 'Saving profile memory settings', payload);
        await gateway.updateConfig(payload as unknown as Partial<LivaConfig>);
        autoExtractNoticeShown.value = nextNoticeShown;
        lastConfirmedProfileMode = profileMemoryMode.value;
        lastConfirmedNoticeShown = nextNoticeShown;
        toast.success(t('set_saved'));
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error('[SettingsView]', 'Cập nhật chế độ hồ sơ thất bại', detail);
        profileMemoryMode.value = lastConfirmedProfileMode;
        autoExtractNoticeShown.value = lastConfirmedNoticeShown;
        toast.error(t('set_save_err', { error: detail }));
    } finally {
        isSavingProfileMemory.value = false;
    }
};

const dismissAutoExtractNotice = async () => {
    await saveProfileMemorySettings(true);
};

const saveSettings = async () => {
    isSaving.value = true;
    try {
        const payload = {
            system: {
                geolocationEnabled: isGeoEnabled.value,
            }
        };

        logger.info('[SettingsView]', 'Saving settings', payload);
        await gateway.updateConfig(payload as unknown as Partial<LivaConfig>);
        lastConfirmedGeo = isGeoEnabled.value;
        toast.success(t('set_saved'));
        logger.info('[SettingsView]', 'Settings saved by core');
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error('[SettingsView]', 'Cập nhật config thất bại', detail);
        // Rollback state trên UI nếu lỗi
        isGeoEnabled.value = lastConfirmedGeo;
        toast.error(t('set_save_err', { error: detail }));
    } finally {
        isSaving.value = false;
    }
};

// K225: Memory Reset Two-Phase Confirmation
const clearResetWait = () => {
    gateway.offMemoryResetResult(onMemoryResetResult);
    if (resetTimeout) {
        clearTimeout(resetTimeout);
        resetTimeout = null;
    }
};

const startResetTimeout = () => {
    if (resetTimeout) {
        clearTimeout(resetTimeout);
        resetTimeout = null;
    }
    resetTimeout = setTimeout(() => {
        clearResetWait();
        if (isLoadingResetPreview.value || isResetting.value) {
            isLoadingResetPreview.value = false;
            isResetting.value = false;
            const timeoutRaw = t('set_wipe_timeout');
            const msg = timeoutRaw === 'set_wipe_timeout'
                ? (currentLang?.value === 'en-US'
                    ? 'Timeout — no response received from Lyra Core.'
                    : 'Timeout — không nhận được phản hồi từ Lyra Core.')
                : timeoutRaw;
            resetResult.value = { success: false, error: msg };
            toast.error(msg);
        }
    }, 15000);
};

// Gateway trả callback kiểu unknown, nên ép về MemoryResetResult ngay tại điểm dùng
const onMemoryResetResult = (payload: unknown) => {
    const raw = (payload ?? {}) as MemoryResetResult;
    const res: MemoryResetResult =
        raw.success === false && raw.error
            ? { ...raw, error: formatMemoryResetError(raw.error) }
            : raw;
    clearResetWait();

    // Pha 1 (dryRun: true): lưu kết quả xem trước và mã xác nhận một lần
    if (res.dryRun === true || res.phase === 'preview') {
        isLoadingResetPreview.value = false;
        if (res.success && res.confirmationToken) {
            const realTableCount =
                typeof res.tableCount === 'number' && Number.isFinite(res.tableCount)
                    ? res.tableCount
                    : res.counts
                        ? Object.keys(res.counts).length
                        : null;
            resetPreview.value = {
                confirmationToken: res.confirmationToken,
                expiresAtMs: res.expiresAtMs,
                requiredPhrase: res.requiredPhrase,
                preserveUserEdited: Boolean(res.preserveUserEdited),
                tableCount: realTableCount,
                totalRows: res.totalRows ?? 0,
                factsUserEdited: res.factsUserEdited ?? 0,
                counts: res.counts,
            };
        } else {
            const errMsg = res.error || (currentLang?.value === 'en-US'
                ? 'Could not load preview statistics from core.'
                : 'Không lấy được số liệu xem trước từ lõi.');
            resetResult.value = { success: false, error: errMsg };
            toast.error(t('set_wipe_error', { error: errMsg }));
        }
        return;
    }

    // Pha 2 (thực thi xoá sau sao lưu SHA-256) hoặc lỗi trực tiếp từ lõi
    isLoadingResetPreview.value = false;
    isResetting.value = false;
    resetResult.value = res;
    if (res.success) {
        toast.success(t('set_wipe_success'));
    } else if (res.error) {
        toast.error(t('set_wipe_error', { error: res.error }));
    }
};

const handleResetDisconnected = () => {
    const disconnectedRaw = t('set_wipe_disconnected');
    onMemoryResetResult({
        success: false,
        error: disconnectedRaw === 'set_wipe_disconnected'
            ? (currentLang?.value === 'en-US'
                ? 'Not connected to Lyra Core. Please try again in the desktop app.'
                : 'Chưa kết nối tới Lyra Core. Vui lòng thử lại trong ứng dụng desktop.')
            : disconnectedRaw,
    });
};

const openResetConfirm = () => {
    clearResetWait();
    resetStep.value = 'preview';
    resetPreview.value = null;
    resetResult.value = null;
    resetConfirmInput.value = '';
    isResetting.value = false;
    isLoadingResetPreview.value = true;
    showResetConfirm.value = true;

    gateway.onMemoryResetResult(onMemoryResetResult);
    const sent = gateway.sendMsg('reset_memory', { dryRun: true, preserveUserEdited: false });
    if (sent === false) {
        handleResetDisconnected();
        return;
    }
    startResetTimeout();
};

const proceedToResetStep2 = () => {
    if (!resetPreview.value?.confirmationToken || isLoadingResetPreview.value) return;
    resetConfirmInput.value = '';
    resetStep.value = 'confirm';
};

const backToResetStep1 = () => {
    if (isResetting.value) return;
    resetStep.value = 'preview';
    resetConfirmInput.value = '';
};

const confirmReset = () => {
    if (!canExecuteReset.value || !resetPreview.value) return;
    isResetting.value = true;
    resetResult.value = null;

    gateway.onMemoryResetResult(onMemoryResetResult);
    const sent = gateway.sendMsg('reset_memory', {
        dryRun: false,
        confirmationToken: resetPreview.value.confirmationToken,
        confirmPhrase: resetConfirmInput.value.trim(),
        preserveUserEdited: resetPreview.value.preserveUserEdited,
    });
    if (sent === false) {
        handleResetDisconnected();
        return;
    }
    startResetTimeout();
};

const cancelReset = () => {
    clearResetWait();
    isLoadingResetPreview.value = false;
    isResetting.value = false;
    showResetConfirm.value = false;
    resetStep.value = 'preview';
    resetPreview.value = null;
    resetResult.value = null;
    resetConfirmInput.value = '';
};
</script>

<template>
  <div class="settings-view animate-fadeIn">
    <div class="page-header">
      <h1 class="section-title">{{ t('set_title') }}</h1>
      <p class="page-desc">{{ t('set_desc') }}</p>
    </div>

    <ObservationConsentPanel />

    <!-- K68 (N62 phần 2): Tuỳ chọn cỡ chữ 3 mức (Nhỏ / Mặc định / Lớn) qua biến CSS gốc & localStorage -->
    <div class="card settings-section animate-fadeIn" data-testid="font-size-setting-card">
        <h2 class="section-subtitle mb-2">{{ t('set_font_size_section') }}</h2>
        <div class="font-size-row">
            <div class="flex flex-col gap-1">
                <span id="fontSizeGroupLabel" class="font-medium">{{ t('set_font_size_label') }}</span>
                <p class="form-help text-xs">{{ t('set_font_size_desc') }}</p>
            </div>
            <div
                class="font-size-group"
                role="radiogroup"
                aria-labelledby="fontSizeGroupLabel"
                data-testid="font-size-radiogroup"
            >
                <button
                    v-for="opt in fontSizeOptions"
                    :key="opt.id"
                    type="button"
                    role="radio"
                    :aria-checked="fontSize === opt.id ? 'true' : 'false'"
                    :data-testid="`font-size-btn-${opt.id}`"
                    :class="['font-size-btn', { 'font-size-btn--active': fontSize === opt.id }]"
                    @click="selectFontSize(opt.id)"
                >
                    {{ t(opt.labelKey) }}
                </button>
            </div>
        </div>
    </div>

    <!-- K49 (BL-26 phần 1): Khởi động cùng Windows (mặc định tắt) & Phím tắt toàn cục Ctrl+Shift+S -->
    <div class="card settings-section animate-fadeIn" data-testid="desktop-startup-hotkey-card">
        <h2 class="section-subtitle mb-4">{{ t('set_desktop_section') }}</h2>

        <div class="flex flex-col gap-4">
            <div class="flex flex-col gap-1">
                <label class="toggle-label cursor-pointer" for="autostartEnabled">
                    <input
                        type="checkbox"
                        id="autostartEnabled"
                        name="autostartEnabled"
                        data-testid="autostart-toggle"
                        :checked="autostartEnabled"
                        :disabled="!desktopRuntime || autostartBusy"
                        @change="onAutostartChange"
                        class="form-checkbox h-5 w-5 disabled-opacity"
                    />
                    <span class="font-medium">{{ t('set_autostart_label') }}</span>
                    <span v-if="autostartBusy" class="saving-text">({{ t('set_saving') }})</span>
                </label>
                <p class="form-help text-xs ml-8">
                    {{ desktopRuntime ? t('set_autostart_desc') : t('set_autostart_desktop_only') }}
                </p>
            </div>

            <div class="flex flex-col gap-1" data-testid="holo-screen-row">
                <label class="toggle-label cursor-pointer" for="holoScreenEnabled">
                    <input
                        type="checkbox"
                        id="holoScreenEnabled"
                        name="holoScreenEnabled"
                        data-testid="holo-screen-toggle"
                        :checked="holoEnabled"
                        @change="onHoloChange"
                        class="form-checkbox h-5 w-5"
                    />
                    <span class="font-medium">{{ t('set_holo_label') }}</span>
                </label>
                <p class="form-help text-xs ml-8">{{ t('set_holo_desc') }}</p>
            </div>

            <!-- K64 (N60): Thông báo hệ thống khi hẹn giờ / báo thức đổ chuông (mặc định bật) -->
            <div class="hotkey-status-row flex flex-col gap-1" data-testid="timer-notify-row">
                <label class="toggle-label cursor-pointer" for="timerNotifyEnabled">
                    <input
                        type="checkbox"
                        id="timerNotifyEnabled"
                        name="timerNotifyEnabled"
                        data-testid="timer-notify-toggle"
                        :checked="timerNotifyEnabled"
                        :disabled="!desktopRuntime || timerNotifyBusy"
                        @change="onTimerNotifyChange"
                        class="form-checkbox h-5 w-5 disabled-opacity"
                    />
                    <span class="font-medium">{{ t('set_timer_notify_label') }}</span>
                    <span v-if="timerNotifyBusy" class="saving-text">({{ t('set_saving') }})</span>
                </label>
                <p class="form-help text-xs ml-8">
                    {{ desktopRuntime ? t('set_timer_notify_desc') : t('set_timer_notify_desktop_only') }}
                </p>
            </div>

            <div class="hotkey-status-row" data-testid="global-shortcut-status">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2">
                        <span class="font-medium text-sm">{{ t('set_hotkey_title') }}</span>
                        <kbd class="hotkey-kbd">{{ globalShortcutStatus?.shortcut ?? 'Ctrl+Shift+S' }}</kbd>
                    </div>
                    <span
                        v-if="globalShortcutStatus?.registered"
                        class="badge-hotkey-active"
                        data-testid="global-shortcut-active-badge"
                    >
                        {{ t('set_hotkey_active') }}
                    </span>
                </div>
                <p class="form-help text-xs mt-1">{{ t('set_hotkey_desc') }}</p>
                <p
                    v-if="globalShortcutStatus && !globalShortcutStatus.registered && globalShortcutStatus.error"
                    role="alert"
                    class="warning-text mt-2"
                    data-testid="global-shortcut-conflict-warning"
                >
                    {{ t('set_hotkey_conflict', { error: globalShortcutStatus.error }) }}
                </p>
            </div>
        </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
        <!-- Bản tin Quan tâm (Bên trái — chưa nối lõi, K34 / BL-18) -->
        <div class="card settings-section settings-section-inactive animate-fadeIn h-full mb-0" data-testid="digest-focus-card">
            <div class="section-header-row mb-2">
                <h2 class="section-subtitle mb-0">{{ t('set_digest_focus') }}</h2>
                <span class="badge-not-active" data-testid="digest-focus-not-active-badge">{{ t('not_active_badge') }}</span>
            </div>
            <p class="not-active-hint mb-3" data-testid="digest-focus-not-active-hint">{{ t('set_digest_not_active_hint') }}</p>
            <div class="flex flex-col gap-4">
                <label class="toggle-label toggle-disabled" for="digestFocusEnabled">
                    <input 
                        type="checkbox" 
                        id="digestFocusEnabled"
                        name="digestFocusEnabled"
                        :checked="digestFocusEnabled"
                        disabled
                        aria-disabled="true"
                        class="form-checkbox h-5 w-5 disabled-opacity"
                    />
                    <div class="flex flex-col">
                        <span class="font-medium">{{ t('set_digest_focus_en') }}</span>
                        <span class="text-xs text-gray-400">{{ t('set_digest_focus_desc') }}</span>
                    </div>
                </label>

                <div v-if="digestFocusEnabled" class="proactive-settings-panel animate-fadeIn">
                    <!-- Thời gian -->
                    <div class="flex items-center gap-2 mb-4">
                        <span class="text-sm font-medium">{{ t('set_schedule') }}</span>
                        <input type="number" id="digestFocusHour" name="digestFocusHour" :value="digestFocusHour" min="0" max="23" class="input time-input" disabled aria-disabled="true" />
                        <span class="text-sm">:</span>
                        <input type="number" id="digestFocusMinute" name="digestFocusMinute" :value="digestFocusMinute" min="0" max="59" step="5" class="input time-input" disabled aria-disabled="true" />
                    </div>

                    <!-- Phương thức nhận tin -->
                    <div class="mb-4">
                        <span class="text-sm font-medium block mb-2">{{ t('set_delivery') }}</span>
                        <div class="flex flex-wrap gap-4">
                            <label class="toggle-label toggle-disabled text-sm" for="digestFocusDeliverUI">
                                <input type="checkbox" id="digestFocusDeliverUI" name="digestFocusDeliverUI" :checked="digestFocusDeliverUI" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Lyra UI
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestFocusDeliverTelegram">
                                <input type="checkbox" id="digestFocusDeliverTelegram" name="digestFocusDeliverTelegram" :checked="digestFocusDeliverTelegram" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Telegram
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestFocusDeliverZalo">
                                <input type="checkbox" id="digestFocusDeliverZalo" name="digestFocusDeliverZalo" :checked="digestFocusDeliverZalo" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Zalo
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestFocusDeliverEmail">
                                <input type="checkbox" id="digestFocusDeliverEmail" name="digestFocusDeliverEmail" :checked="digestFocusDeliverEmail" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Email
                            </label>
                        </div>
                    </div>

                    <!-- Phân tách Nội dung -->
                    <div class="form-group mb-0">
                        <label class="form-label text-sm" for="digestFocusTopics">{{ t('set_topics') }}</label>
                        <textarea 
                            id="digestFocusTopics"
                            name="digestFocusTopics"
                            :value="digestFocusTopics"
                            disabled
                            aria-disabled="true"
                            class="input w-full h-16 text-sm resize-none" 
                            :placeholder="t('set_topics_ph')"></textarea>
                        <span class="form-help text-xs">{{ t('set_topics_desc') }}</span>
                    </div>
                </div>
            </div>
        </div>

        <!-- Bản tin Sở thích (Bên phải — chưa nối lõi, K34 / BL-18) -->
        <div class="card settings-section settings-section-inactive animate-fadeIn h-full mb-0" data-testid="digest-interests-card">
            <div class="section-header-row mb-2">
                <h2 class="section-subtitle mb-0">{{ t('set_digest_interest') }}</h2>
                <span class="badge-not-active" data-testid="digest-interests-not-active-badge">{{ t('not_active_badge') }}</span>
            </div>
            <p class="not-active-hint mb-3" data-testid="digest-interests-not-active-hint">{{ t('set_digest_not_active_hint') }}</p>
            
            <div class="flex flex-col gap-4">
                <label class="toggle-label toggle-disabled" for="digestInterestsEnabled">
                    <input 
                        type="checkbox" 
                        id="digestInterestsEnabled"
                        name="digestInterestsEnabled"
                        :checked="digestInterestsEnabled"
                        disabled
                        aria-disabled="true"
                        class="form-checkbox h-5 w-5 disabled-opacity"
                    />
                    <div class="flex flex-col">
                        <span class="font-medium">{{ t('set_digest_interest_en') }}</span>
                        <span class="text-xs text-gray-400">{{ t('set_digest_interest_desc') }}</span>
                    </div>
                </label>

                <div v-if="digestInterestsEnabled" class="proactive-settings-panel animate-fadeIn">
                    <!-- Thời gian -->
                    <div class="flex items-center gap-2 mb-4">
                        <span class="text-sm font-medium">{{ t('set_schedule') }}</span>
                        <input type="number" id="digestInterestsHour" name="digestInterestsHour" :value="digestInterestsHour" min="0" max="23" class="input time-input" disabled aria-disabled="true" />
                        <span class="text-sm">:</span>
                        <input type="number" id="digestInterestsMinute" name="digestInterestsMinute" :value="digestInterestsMinute" min="0" max="59" step="5" class="input time-input" disabled aria-disabled="true" />
                    </div>

                    <!-- Phương thức nhận tin -->
                    <div class="mb-4">
                        <span class="text-sm font-medium block mb-2">{{ t('set_delivery') }}</span>
                        <div class="flex flex-wrap gap-4">
                            <label class="toggle-label toggle-disabled text-sm" for="digestInterestsDeliverUI">
                                <input type="checkbox" id="digestInterestsDeliverUI" name="digestInterestsDeliverUI" :checked="digestInterestsDeliverUI" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Lyra UI
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestInterestsDeliverTelegram">
                                <input type="checkbox" id="digestInterestsDeliverTelegram" name="digestInterestsDeliverTelegram" :checked="digestInterestsDeliverTelegram" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Telegram
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestInterestsDeliverZalo">
                                <input type="checkbox" id="digestInterestsDeliverZalo" name="digestInterestsDeliverZalo" :checked="digestInterestsDeliverZalo" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Zalo
                            </label>
                            <label class="toggle-label toggle-disabled text-sm" for="digestInterestsDeliverEmail">
                                <input type="checkbox" id="digestInterestsDeliverEmail" name="digestInterestsDeliverEmail" :checked="digestInterestsDeliverEmail" disabled aria-disabled="true" class="form-checkbox h-4 w-4" />
                                Email
                            </label>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <!-- K36 (BL-32): Mở lại màn tải mô hình (chọn profile minimal/full) -->
    <div class="card settings-section animate-fadeIn" data-testid="model-setup-card">
        <div class="danger-item">
            <div class="danger-info">
                <h2 class="section-subtitle mb-1">
                    {{ currentLang === 'vi-VN' ? 'Gói mô hình AI (Setup)' : 'AI Model Packages (Setup)' }}
                </h2>
                <p class="text-xs text-gray-400">
                    {{
                        currentLang === 'vi-VN'
                            ? 'Mở lại màn tải mô hình để đổi gói (Cơ bản / Đầy đủ), kiểm tra tệp còn thiếu hoặc tải bổ sung.'
                            : 'Reopen the model downloader to switch packages (Basic / Full), check missing files, or download optional packages.'
                    }}
                </p>
            </div>
            <button
                id="openSetupBtn"
                data-testid="open-setup-btn"
                class="btn-primary"
                :disabled="isOpeningSetup || !isDesktopTauri()"
                @click="openModelSetup"
            >
                {{
                    currentLang === 'vi-VN'
                        ? (isOpeningSetup ? 'Đang mở...' : 'Mở màn tải mô hình')
                        : (isOpeningSetup ? 'Opening...' : 'Open model downloader')
                }}
            </button>
        </div>
    </div>

    <!-- K57 PR 4 (QD-MEMORY-0712): Chế độ tự rút hồ sơ từ trò chuyện -->
    <div class="card settings-section animate-fadeIn" data-testid="profile-memory-settings-card">
        <h2 class="section-subtitle mb-2">{{ t('set_profile_mem_title') }}</h2>
        <p class="text-xs text-gray-400 mb-3">{{ t('set_profile_mem_desc') }}</p>

        <div
            v-if="showAutoExtractNotice"
            class="profile-memory-notice mb-3"
            data-testid="profile-memory-first-notice"
        >
            <p class="profile-memory-notice-text">{{ t('set_profile_mem_first_notice') }}</p>
            <button
                type="button"
                class="btn-notice-ack"
                data-testid="btn-dismiss-profile-notice"
                :disabled="isSavingProfileMemory"
                @click="dismissAutoExtractNotice"
            >
                {{ t('set_profile_mem_notice_ack') }}
            </button>
        </div>

        <div class="profile-memory-mode-row">
            <label for="profileMemoryMode" class="font-medium">{{ t('set_profile_mem_mode_label') }}</label>
            <select
                id="profileMemoryMode"
                name="profileMemoryMode"
                data-testid="profile-memory-mode-select"
                v-model="profileMemoryMode"
                class="input profile-mode-select"
                :disabled="isSavingProfileMemory"
                @change="saveProfileMemorySettings(true)"
            >
                <option value="auto">{{ t('set_profile_mem_mode_auto') }}</option>
                <option value="explicit_only">{{ t('set_profile_mem_mode_explicit') }}</option>
                <option value="off">{{ t('set_profile_mem_mode_off') }}</option>
            </select>
            <span v-if="isSavingProfileMemory" class="saving-text">({{ t('set_saving') }})</span>
        </div>
    </div>

    <!-- K234 (K59 PR 4 / QD-K46-0712): Lịch sử hội thoại, thời hạn dọn & xuất dữ liệu cá nhân -->
    <HistorySettingsCard />

    <div class="card settings-section animate-fadeIn">
        <h2 class="section-subtitle mb-4">{{ t('set_privacy') }}</h2>
        
        <div class="flex flex-col gap-2">
            <label class="toggle-label cursor-pointer" for="isGeoEnabled">
                <input 
                    type="checkbox" 
                    id="isGeoEnabled"
                    name="isGeoEnabled"
                    v-model="isGeoEnabled" 
                    @change="saveSettings"
                    :disabled="isSaving"
                    class="form-checkbox h-5 w-5 disabled-opacity"
                />
                <span class="font-medium">{{ t('set_geo') }}</span>
                <span v-if="isSaving" class="saving-text">({{ t('set_saving') }})</span>
            </label>
            
            <p class="warning-text" v-html="t('set_geo_warn')"></p>
        </div>
    </div>

    <!-- K43 / R6-9: Thông báo quyền riêng tư (đường ra mạng, nơi lưu trữ, cách xoá dữ liệu) -->
    <PrivacyNoticePanel />

    <!-- [P5] Danger Zone — Memory Reset -->
    <div class="card danger-section animate-fadeIn">
        <h2 class="section-subtitle danger-title">{{ t('set_danger') }}</h2>

        <div class="danger-item">
            <div class="danger-info">
                <h3 class="danger-label">{{ t('set_wipe') }}</h3>
                <p class="danger-desc" v-html="t('set_wipe_desc')"></p>
            </div>
            <button 
                class="btn-danger" 
                @click="openResetConfirm"
                :disabled="isResetting"
            >
                {{ isResetting ? t('set_wiping') : t('set_btn_wipe') }}
            </button>
        </div>
    </div>

    <!-- K225 Two-Phase Confirmation Modal -->
    <Teleport to="body">
      <div v-if="showResetConfirm" class="modal-overlay" @click.self="cancelReset">
        <div class="modal-card modal-card--wide animate-fadeIn" data-testid="wipe-confirm-modal">
          <h3 class="modal-title">
            {{
              resetResult
                ? t('set_wipe_modal')
                : resetStep === 'preview'
                  ? t('set_wipe_step1_title')
                  : t('set_wipe_step2_title')
            }}
          </h3>

          <!-- Result message (Pha 2 xong hoặc lỗi) -->
          <div v-if="resetResult?.success" class="result-success" data-testid="wipe-result-success">
            <div>{{ t('set_wipe_success') }}</div>
            <div v-if="resetResult.backupPath" class="backup-receipt">
              <div class="backup-receipt-row">
                <span class="backup-receipt-label">{{ t('set_wipe_backup_path_label') }}</span>
                <code class="backup-receipt-code" data-testid="wipe-backup-path">{{ resetResult.backupPath }}</code>
              </div>
              <div v-if="resetResult.backupSha256" class="backup-receipt-row">
                <span class="backup-receipt-label">{{ t('set_wipe_backup_sha256_label') }}</span>
                <code class="backup-receipt-code" data-testid="wipe-backup-sha256">{{ resetResult.backupSha256 }}</code>
              </div>
              <p
                class="backup-receipt-manual-delete"
                data-testid="wipe-backup-manual-delete-notice"
              >
                {{ t('set_wipe_backup_manual_delete_notice') }}
              </p>
              <div v-if="resetResult.warning" class="backup-receipt-warn">
                {{ t('set_wipe_warning_prefix') }} {{ resetResult.warning }}
              </div>
            </div>
          </div>
          <div v-else-if="resetResult?.error" class="result-error" data-testid="wipe-result-error">
            {{ t('set_wipe_error', { error: resetResult.error }) }}
          </div>

          <!-- Pha 1: Xem trước số dòng thật trên 28 bảng -->
          <div v-else-if="resetStep === 'preview'" class="wipe-phase-body" data-testid="wipe-phase-1">
            <p class="modal-desc">{{ t('set_wipe_modal_desc') }}</p>
            <div v-if="isLoadingResetPreview" class="wipe-loading" data-testid="wipe-preview-loading">
              <span class="loading-dots">{{ t('set_wipe_loading_preview') }}</span>
            </div>
            <div v-else-if="resetPreview" class="wipe-preview-box" data-testid="wipe-preview-summary">
              <p class="wipe-preview-total">
                {{
                  t('set_wipe_preview_summary', {
                    rows: String(resetPreview.totalRows),
                    tables: resetPreview.tableCount === null ? '--' : String(resetPreview.tableCount),
                  })
                }}
              </p>
              <p
                v-if="resetPreview.factsUserEdited > 0"
                class="wipe-preview-warn"
                data-testid="wipe-user-edited-warn"
              >
                {{
                  t('set_wipe_preview_user_edited_warn', {
                    count: String(resetPreview.factsUserEdited),
                  })
                }}
              </p>
              <ul v-if="previewNonEmptyTables.length > 0" class="wipe-table-list">
                <li v-for="item in previewNonEmptyTables" :key="item.table">
                  <code>{{ item.table }}</code>: <strong>{{ item.count }}</strong>
                </li>
              </ul>
              <p class="wipe-backup-note">{{ t('set_wipe_backup_notice') }}</p>
            </div>
            <div class="modal-actions">
              <button class="btn-cancel" type="button" @click="cancelReset">
                {{ t('set_cancel') }}
              </button>
              <button
                class="btn-confirm-danger"
                type="button"
                data-testid="btn-wipe-next-step"
                :disabled="isLoadingResetPreview || !resetPreview?.confirmationToken"
                @click="proceedToResetStep2"
              >
                {{ t('set_wipe_continue_step2') }}
              </button>
            </div>
          </div>

          <!-- Pha 2: Yêu cầu gõ chính xác cụm xác nhận -->
          <div v-else class="wipe-phase-body" data-testid="wipe-phase-2">
            <p class="wipe-backup-note">{{ t('set_wipe_backup_notice') }}</p>
            <label class="wipe-phrase-label" for="wipeConfirmPhraseInput">
              {{ t('set_wipe_phrase_label', { phrase: requiredResetPhrase }) }}
            </label>
            <input
              id="wipeConfirmPhraseInput"
              v-model="resetConfirmInput"
              type="text"
              autocomplete="off"
              spellcheck="false"
              class="input wipe-phrase-input"
              data-testid="wipe-confirm-phrase-input"
              :placeholder="t('set_wipe_phrase_placeholder', { phrase: requiredResetPhrase })"
              :disabled="isResetting"
            />
            <div class="modal-actions">
              <button
                class="btn-cancel"
                type="button"
                data-testid="btn-wipe-back"
                :disabled="isResetting"
                @click="backToResetStep1"
              >
                {{ t('set_wipe_back_step1') }}
              </button>
              <button
                class="btn-confirm-danger"
                type="button"
                data-testid="btn-wipe-execute"
                :disabled="!canExecuteReset"
                @click="confirmReset"
              >
                <span v-if="isResetting" class="loading-dots">{{ t('set_wiping') }}</span>
                <span v-else>{{ t('set_confirm_wipe') }}</span>
              </button>
            </div>
          </div>

          <div v-if="resetResult" class="modal-actions">
            <button class="btn-cancel" type="button" @click="cancelReset">{{ t('set_close') }}</button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.settings-view {
  padding: var(--space-lg);
  color: var(--text-primary);
  height: 100%;
  overflow-y: auto;
}
.page-header {
  margin-bottom: var(--space-lg);
}
.section-title {
  font-size: 24px;
  font-weight: 700;
}
.page-desc {
  color: var(--text-secondary);
  font-size: 13px;
  margin-top: 4px;
}
.section-subtitle {
  font-size: 16px;
  font-weight: 600;
  margin-bottom: var(--space-md);
  color: var(--text-primary);
}
.settings-section {
  margin-bottom: var(--space-md);
}
.toggle-label {
    display: flex;
    align-items: center;
    gap: 12px;
}
.form-checkbox {
    width: 20px;
    height: 20px;
    accent-color: var(--accent-start);
}
.font-medium {
    font-weight: 500;
    font-size: 14px;
}
.saving-text {
    font-size: 13px;
    color: var(--text-muted);
    animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}
.warning-text {
    font-size: 12.5px;
    color: #d97706;
    margin-top: 8px;
    margin-left: 32px;
    max-width: 600px;
    line-height: 1.5;
    background: rgba(217, 119, 6, 0.05);
    padding: 10px;
    border-radius: var(--radius-sm);
    border-left: 3px solid #d97706;
}
.disabled-opacity {
    opacity: 0.5;
}
.settings-section-inactive {
    opacity: 0.8;
}
.section-header-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}
.badge-not-active {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: rgba(148, 163, 184, 0.16);
    color: var(--text-secondary);
    border: 1px solid var(--border-default);
}
.not-active-hint {
    font-size: 12px;
    color: var(--text-secondary);
    line-height: 1.45;
}
.toggle-disabled {
    cursor: not-allowed;
}
.proactive-settings-panel {
    margin-left: 32px;
    padding: 16px;
    background: var(--bg-inset);
    border: 1px solid var(--border-default);
    border-radius: var(--radius-md);
}
.time-input {
    width: 60px;
    padding: 6px;
    text-align: center;
    border-radius: var(--radius-sm);
    background: var(--bg-tertiary);
    border: 1px solid var(--border-default);
    color: var(--text-primary);
}
.info-text {
    font-size: 12.5px;
    color: #3b82f6;
    margin-top: 4px;
    max-width: 600px;
    line-height: 1.5;
    background: rgba(59, 130, 246, 0.05);
    padding: 10px;
    border-radius: var(--radius-sm);
    border-left: 3px solid #3b82f6;
}
.profile-memory-notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: rgba(59, 130, 246, 0.08);
    border-left: 3px solid #3b82f6;
    flex-wrap: wrap;
}
.profile-memory-notice-text {
    font-size: 12.5px;
    line-height: 1.5;
    color: var(--text-primary);
    margin: 0;
    flex: 1;
}
.btn-notice-ack {
    padding: 6px 12px;
    border-radius: var(--radius-sm);
    border: 1px solid rgba(59, 130, 246, 0.45);
    background: rgba(59, 130, 246, 0.16);
    color: var(--text-primary);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
}
.profile-memory-mode-row {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
}
.profile-mode-select {
    max-width: 380px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-default);
    color: var(--text-primary);
    border-radius: var(--radius-sm);
    padding: 8px 10px;
    font-size: 13.5px;
}

/* ═══ Danger Zone ═══ */
.danger-section {
    border: 1px solid rgba(239, 68, 68, 0.3);
    background: rgba(239, 68, 68, 0.03);
    margin-top: var(--space-md);
}
.danger-title {
    color: #ef4444;
}
.danger-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-md);
}
.danger-info {
    flex: 1;
}
.danger-label {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: 4px;
}
.danger-desc {
    font-size: 12.5px;
    color: var(--text-secondary);
    line-height: 1.5;
    max-width: 500px;
}
.btn-danger {
    padding: 8px 20px;
    background: rgba(239, 68, 68, 0.15);
    color: #ef4444;
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: var(--radius-sm);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s;
    white-space: nowrap;
}
.btn-danger:hover {
    background: rgba(239, 68, 68, 0.25);
    border-color: #ef4444;
}
.btn-danger:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

/* ═══ Modal ═══ */
.modal-overlay {
    position: fixed;
    top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(4px);
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
}
.modal-card {
    background: var(--bg-secondary, #1a1a2e);
    border: 1px solid var(--border-default, #333);
    border-radius: 16px;
    padding: 32px;
    max-width: 440px;
    width: 90%;
    text-align: center;
    box-shadow: var(--shadow-lg);
}
.modal-icon {
    font-size: 48px;
    margin-bottom: 16px;
}
.modal-title {
    font-size: 18px;
    font-weight: 700;
    color: var(--text-primary, #fff);
    margin-bottom: 12px;
}
.modal-desc {
    font-size: 13px;
    color: var(--text-secondary, #999);
    line-height: 1.6;
    margin-bottom: 24px;
}
.modal-actions {
    display: flex;
    gap: 12px;
    justify-content: center;
}
.btn-cancel {
    padding: 10px 24px;
    background: var(--bg-tertiary, #2a2a3e);
    color: var(--text-primary, #fff);
    border: 1px solid var(--border-default, #333);
    border-radius: var(--radius-sm, 8px);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s;
}
.btn-cancel:hover {
    background: var(--bg-hover, #333);
}
.btn-confirm-danger {
    padding: 10px 24px;
    background: #ef4444;
    color: #fff;
    border: none;
    border-radius: var(--radius-sm, 8px);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s;
}
.btn-confirm-danger:hover {
    background: #dc2626;
}
.btn-confirm-danger:disabled {
    opacity: 0.6;
    cursor: not-allowed;
}
.result-success {
    padding: 12px;
    background: rgba(34, 197, 94, 0.1);
    border: 1px solid rgba(34, 197, 94, 0.3);
    border-radius: var(--radius-sm, 8px);
    color: #22c55e;
    font-size: 14px;
    font-weight: 600;
    margin-bottom: 16px;
}
.result-error {
    padding: 12px;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: var(--radius-sm, 8px);
    color: #ef4444;
    font-size: 13px;
    margin-bottom: 16px;
}
.modal-card--wide {
    max-width: 520px;
}
.wipe-phase-body {
    text-align: left;
}
.wipe-loading {
    text-align: center;
    padding: 16px 0 20px;
    color: var(--text-secondary, #999);
    font-size: 13px;
}
.wipe-preview-box {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border-default, #333);
    border-radius: var(--radius-sm, 8px);
    padding: 12px 14px;
    margin-bottom: 18px;
}
.wipe-preview-total {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text-primary, #fff);
    margin-bottom: 8px;
}
.wipe-preview-warn {
    font-size: 12.5px;
    color: #f59e0b;
    margin-bottom: 8px;
    line-height: 1.5;
}
.wipe-table-list {
    list-style: none;
    padding: 0;
    margin: 0 0 10px;
    max-height: 120px;
    overflow-y: auto;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px 12px;
    font-size: 12px;
    color: var(--text-secondary, #cbd5e1);
}
.wipe-backup-note {
    font-size: 12px;
    color: var(--text-secondary, #94a3b8);
    line-height: 1.5;
    margin-bottom: 14px;
}
.wipe-phrase-label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-primary, #fff);
    margin-bottom: 8px;
}
.wipe-phrase-input {
    width: 100%;
    padding: 10px 12px;
    margin-bottom: 18px;
    font-family: monospace;
    font-size: 13px;
}
.backup-receipt {
    margin-top: 10px;
    text-align: left;
    font-weight: 400;
    font-size: 12px;
    color: var(--text-primary, #e2e8f0);
    display: flex;
    flex-direction: column;
    gap: 6px;
}
.backup-receipt-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.backup-receipt-label {
    font-size: 11px;
    color: var(--text-secondary, #94a3b8);
}
.backup-receipt-code {
    display: block;
    padding: 4px 6px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.25);
    word-break: break-all;
    font-size: 11px;
}
.backup-receipt-manual-delete {
    margin: 6px 0 0;
    padding: 8px 10px;
    border-radius: 6px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fbbf24;
    font-size: 12px;
    line-height: 1.5;
}
.backup-receipt-warn {
    color: #f59e0b;
    font-size: 12px;
    margin-top: 4px;
}
.loading-dots::after {
    content: '';
    animation: dots 1.5s infinite;
}
@keyframes dots {
    0% { content: ''; }
    25% { content: '.'; }
    50% { content: '..'; }
    75% { content: '...'; }
}
.hotkey-status-row {
    padding-top: var(--space-sm, 8px);
    border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.hotkey-kbd {
    display: inline-block;
    padding: 2px 8px;
    font-size: 12px;
    font-family: monospace;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.14);
}
.badge-hotkey-active {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(34, 197, 94, 0.15);
    border: 1px solid rgba(34, 197, 94, 0.35);
    color: #86efac;
}
.font-size-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}
.font-size-group {
    display: inline-flex;
    gap: 6px;
    padding: 4px;
    border-radius: var(--radius-sm, 8px);
    background: var(--bg-inset, rgba(0, 0, 0, 0.25));
    border: 1px solid var(--border-default, rgba(255, 255, 255, 0.08));
}
.font-size-btn {
    padding: 6px 14px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--text-secondary, #94a3b8);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.16s ease;
}
.font-size-btn:hover {
    color: var(--text-primary, #f1f5f9);
    background: var(--bg-hover, rgba(255, 255, 255, 0.06));
}
.font-size-btn:focus-visible {
    outline: 2px solid var(--accent-start, #a855f7);
    outline-offset: 2px;
}
.font-size-btn--active {
    background: var(--accent-gradient, linear-gradient(135deg, #a855f7, #6366f1));
    color: #ffffff;
    box-shadow: var(--shadow-sm, 0 1px 2px rgba(0, 0, 0, 0.4));
}
</style>
