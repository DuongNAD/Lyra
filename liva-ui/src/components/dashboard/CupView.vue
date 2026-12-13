<script setup lang="ts">
/**
 * CupView.vue — Quản lý & ghép đôi Cốc Lyra (Body Link v1)
 * =========================================================
 * Chỉ cửa sổ Dashboard được gọi nhóm lệnh `cup:*` (`cup:status`, `cup:pair_start`,
 * `cup:pair_cancel`, `cup:unpair`). Mã ghép đôi 6 số và URI QR chỉ hiển thị trong
 * phiên bộ nhớ hiện tại và không bao giờ được ghi vào log, console hay localStorage.
 */
import { computed, onActivated, onMounted, ref, watch } from 'vue';
import { useI18n } from '../../composables/useI18n';
import { renderQrSvg, type QrSvgRender } from '../../utils/qrSvg';
import {
  deriveCupMemoryPreset,
  deriveCupMicStatus,
  formatCountdown,
  shortFingerprint,
  useCup,
  type CupMemoryModePreset,
  type CupMicStatusKind,
  type PairedDeviceSummary,
} from './cup/useCup';
import CupOnboardingWizard from './cup/CupOnboardingWizard.vue';

const { t } = useI18n();
const {
  status,
  loading,
  error,
  actionError,
  busyAction,
  resetNotice,
  ticket,
  remainingSecs,
  memoryMode,
  memoryModeLoading,
  memoryModeError,
  memoryModeRemainingSecs,
  loadStatus,
  loadMemoryMode,
  setMemoryMode,
  subscribeStatusEvents,
  startPairing,
  cancelPairing,
  unpairDevice,
  unpairAll,
  resetTrustStore,
  clearResetNotice,
} = useCup();

const pairingHost = ref('');
const confirmUnpairAll = ref(false);
const confirmResetTrustStore = ref(false);
const showOnboarding = ref(false);
const onboardingDismissed = ref(false);

const isTrustStoreCorrupt = computed(
  () => Boolean(status.value && !status.value.running && status.value.startupErrorKind === 'trust_store_corrupt'),
);

const isOnboardingVisible = computed(
  () =>
    showOnboarding.value ||
    (!onboardingDismissed.value &&
      Boolean(status.value && !status.value.connected && status.value.pairedDevices.length === 0)),
);

const toggleOnboarding = () => {
  if (isOnboardingVisible.value) {
    showOnboarding.value = false;
    onboardingDismissed.value = true;
  } else {
    onboardingDismissed.value = false;
    showOnboarding.value = true;
  }
};

const onWizardPairStart = async (host: string) => {
  confirmUnpairAll.value = false;
  await startPairing(host);
};

const onWizardComplete = () => {
  showOnboarding.value = false;
  onboardingDismissed.value = true;
};

const statusTone = computed<'disabled' | 'error' | 'connected' | 'waiting'>(() => {
  if (!status.value || !status.value.enabled) return 'disabled';
  if (status.value.startupError || !status.value.running) return 'error';
  if (status.value.connected) return 'connected';
  return 'waiting';
});

const statusBadgeLabel = computed(() => {
  switch (statusTone.value) {
    case 'disabled':
      return t('cup_state_disabled');
    case 'error':
      return t('cup_state_error');
    case 'connected':
      return t('cup_state_connected');
    default:
      return t('cup_state_waiting');
  }
});

const micStatusKind = computed<CupMicStatusKind>(() => deriveCupMicStatus(status.value));

const micStatusLabel = computed(() => {
  switch (micStatusKind.value) {
    case 'muted':
      return t('cup_mic_muted');
    case 'listening':
      return t('cup_mic_listening');
    default:
      return t('cup_mic_unknown');
  }
});

const micStatusHint = computed(() => {
  if (micStatusKind.value === 'muted') {
    return t('cup_mic_muted_hint');
  }
  if (micStatusKind.value === 'unknown') {
    return status.value?.connected ? t('cup_mic_unknown_legacy_hint') : t('cup_mic_unknown_disconnected_hint');
  }
  return t('cup_mic_listening_hint');
});

const canStartPairing = computed(
  () => Boolean(status.value?.enabled && status.value?.running && !busyAction.value),
);

const qrRender = computed<QrSvgRender | null>(() => {
  if (!ticket.value?.qrUri) return null;
  try {
    return renderQrSvg(ticket.value.qrUri);
  } catch {
    return null;
  }
});

const countdownText = computed(() => formatCountdown(remainingSecs.value));

const activeMemoryPreset = computed<CupMemoryModePreset>(() =>
  deriveCupMemoryPreset(memoryMode.value),
);

const memoryModeCountdownText = computed(() =>
  memoryModeRemainingSecs.value !== null ? formatCountdown(memoryModeRemainingSecs.value) : '',
);

const isMemoryModeDisabled = computed(
  () =>
    Boolean(memoryMode.value.envLocked) ||
    memoryModeLoading.value ||
    busyAction.value === 'memory_mode',
);

const onSelectMemoryMode = async (preset: CupMemoryModePreset) => {
  if (isMemoryModeDisabled.value) return;
  await setMemoryMode(preset);
};

const onRefreshAll = () => {
  void loadStatus();
  void loadMemoryMode();
};

const pairedDevices = computed<PairedDeviceSummary[]>(() => status.value?.pairedDevices ?? []);

const formatPairedAt = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleString();
};

const onStartPairing = async () => {
  confirmUnpairAll.value = false;
  await startPairing(pairingHost.value);
};

const onCancelPairing = async () => {
  await cancelPairing();
};

const onUnpairSingle = async (deviceId: string) => {
  confirmUnpairAll.value = false;
  await unpairDevice(deviceId);
};

const onRequestUnpairAll = () => {
  confirmUnpairAll.value = true;
};

const onCancelUnpairAll = () => {
  confirmUnpairAll.value = false;
};

const onConfirmUnpairAll = async () => {
  const ok = await unpairAll();
  if (ok) confirmUnpairAll.value = false;
};

const onRequestResetTrustStore = () => {
  confirmUnpairAll.value = false;
  confirmResetTrustStore.value = true;
};

const onCancelResetTrustStore = () => {
  confirmResetTrustStore.value = false;
};

const onConfirmResetTrustStore = async () => {
  const res = await resetTrustStore();
  if (res) {
    confirmResetTrustStore.value = false;
  }
};

onMounted(() => {
  // Đăng ký lắng nghe sự kiện `cup:status` trước khi hỏi `cup:status` RPC để không bỏ lỡ chuyển đổi micMuted.
  void subscribeStatusEvents().finally(() => {
    void loadStatus();
    void loadMemoryMode();
  });
});

onActivated(() => {
  void loadStatus();
  void loadMemoryMode();
});

// Khi Cốc ngắt kết nối, đồng bộ lại chế độ bộ nhớ từ lõi (chế độ "tới khi ngắt kết nối" sẽ tự về Khách).
watch(
  () => status.value?.connected,
  (connected, prevConnected) => {
    if (prevConnected === true && connected === false) {
      void loadMemoryMode();
    }
  },
);
</script>

<template>
  <div class="cup-view animate-fadeIn">
    <div class="page-header header-row">
      <div>
        <h1 class="section-title">☕ {{ t('cup_title') }}</h1>
        <p class="page-desc">{{ t('cup_desc') }}</p>
      </div>
      <div class="header-actions">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-test="cup-onboarding-toggle"
          @click="toggleOnboarding"
        >
          {{ isOnboardingVisible ? '✕ Ẩn hướng dẫn' : '🧭 Thiết lập lần đầu' }}
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-test="cup-refresh"
          :disabled="loading"
          @click="onRefreshAll"
        >
          {{ t('cup_refresh') }}
        </button>
      </div>
    </div>

    <CupOnboardingWizard
      v-if="isOnboardingVisible"
      :status="status"
      :loading="loading"
      :load-error="error"
      :action-error="actionError"
      :busy-action="busyAction"
      :ticket="ticket"
      :remaining-secs="remainingSecs"
      @refresh="loadStatus"
      @pair-start="onWizardPairStart"
      @pair-cancel="onCancelPairing"
      @complete="onWizardComplete"
    />

    <div v-if="error" class="cup-alert cup-alert-error" data-test="cup-error" role="alert">
      <span>{{ t('cup_load_error', { error }) }}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-test="cup-retry" @click="loadStatus">
        {{ t('cup_retry') }}
      </button>
    </div>

    <div v-if="actionError" class="cup-alert cup-alert-error" data-test="cup-action-error" role="alert">
      <span>{{ actionError }}</span>
    </div>

    <div v-if="loading && !status" class="cup-empty" data-test="cup-loading">
      {{ t('cup_loading') }}
    </div>

    <template v-else-if="status">
      <!-- 1. Khối trạng thái máy chủ Body Link -->
      <section class="card cup-card" data-test="cup-status-card">
        <div class="card-head">
          <h2 class="section-subtitle">{{ t('cup_status_heading') }}</h2>
          <span :class="['cup-badge', `badge-${statusTone}`]" data-test="cup-status-badge">
            {{ statusBadgeLabel }}
          </span>
        </div>

        <div
          v-if="isTrustStoreCorrupt"
          class="cup-alert cup-alert-error cup-trust-corrupt-box"
          data-test="cup-trust-corrupt-alert"
          role="alert"
        >
          <div class="cup-trust-corrupt-body">
            <strong>{{ t('cup_trust_corrupt_title') }}</strong>
            <p class="cup-trust-corrupt-desc">{{ t('cup_trust_corrupt_desc') }}</p>
            <p v-if="status.startupError" class="cup-trust-corrupt-detail" data-test="cup-startup-error">
              {{ status.startupError }}
            </p>
            <div v-if="!confirmResetTrustStore" class="cup-trust-corrupt-actions">
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-test="cup-reset-trust-store"
                :disabled="Boolean(busyAction)"
                @click="onRequestResetTrustStore"
              >
                {{ t('cup_reset_trust_btn') }}
              </button>
            </div>
            <div v-else class="cup-confirm-bar" data-test="cup-reset-trust-confirm">
              <span>{{ t('cup_reset_trust_confirm_prompt') }}</span>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-test="cup-reset-trust-confirm-yes"
                :disabled="busyAction === 'reset_trust_store'"
                @click="onConfirmResetTrustStore"
              >
                {{
                  busyAction === 'reset_trust_store'
                    ? t('cup_reset_trust_busy')
                    : t('cup_reset_trust_confirm_yes')
                }}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-test="cup-reset-trust-confirm-no"
                :disabled="busyAction === 'reset_trust_store'"
                @click="onCancelResetTrustStore"
              >
                {{ t('cup_confirm_no') }}
              </button>
            </div>
          </div>
        </div>

        <div
          v-else-if="status.startupError"
          class="cup-alert cup-alert-error"
          data-test="cup-startup-error"
          role="alert"
        >
          <span>{{ status.startupError }}</span>
        </div>

        <div
          v-if="resetNotice && status.running"
          class="cup-alert cup-alert-success"
          data-test="cup-reset-success-banner"
          role="status"
          aria-live="polite"
        >
          <span>
            {{
              resetNotice.backupFileName
                ? t('cup_reset_trust_success_with_backup', { file: resetNotice.backupFileName })
                : t('cup_reset_trust_success')
            }}
          </span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-test="cup-reset-success-dismiss"
            @click="clearResetNotice"
          >
            {{ t('cup_confirm_no') }}
          </button>
        </div>

        <!-- Biểu ngữ nổi bật khi Cốc đang tắt mic bằng nút trên đế (D48 / QD-BODYLINK-MUTED; tuyệt đối không có nút bật mic từ xa) -->
        <div
          v-if="micStatusKind === 'muted'"
          class="cup-alert cup-alert-mic-muted"
          data-test="cup-mic-muted-banner"
          role="status"
          aria-live="polite"
        >
          <span class="cup-mic-banner-content">
            <span class="cup-mic-icon" aria-hidden="true">🔇</span>
            <span>
              <strong>{{ t('cup_mic_muted_banner_title') }}</strong>
              — {{ t('cup_mic_muted_hint') }}
            </span>
          </span>
        </div>

        <p v-if="!status.enabled" class="cup-hint" data-test="cup-disabled-hint">
          {{ t('cup_disabled_hint') }}
        </p>

        <dl class="cup-meta-grid">
          <div class="cup-meta-item">
            <dt>{{ t('cup_bind_addr') }}</dt>
            <dd data-test="cup-bind-addr">{{ status.bindAddr || '—' }}</dd>
          </div>
          <div class="cup-meta-item">
            <dt>{{ t('cup_fingerprint') }}</dt>
            <dd class="mono" data-test="cup-server-fp">{{ shortFingerprint(status.serverFingerprint) }}</dd>
          </div>
          <div class="cup-meta-item">
            <dt>{{ t('cup_active_device') }}</dt>
            <dd data-test="cup-active-device">
              <template v-if="status.connected">
                {{ status.activeDeviceName || status.activeDeviceId }}
              </template>
              <template v-else>{{ t('cup_no_active_device') }}</template>
            </dd>
          </div>
          <div class="cup-meta-item" data-test="cup-mic-status-item">
            <dt>{{ t('cup_mic_status_label') }}</dt>
            <dd class="cup-mic-status-cell">
              <span
                :class="['cup-badge', `badge-mic-${micStatusKind}`]"
                data-test="cup-mic-status-badge"
                :data-mic-state="micStatusKind"
              >
                <span class="cup-mic-icon" aria-hidden="true">{{
                  micStatusKind === 'muted' ? '🔇' : micStatusKind === 'listening' ? '🎙️' : '❔'
                }}</span>
                {{ micStatusLabel }}
              </span>
              <span class="cup-mic-hint" data-test="cup-mic-status-hint">{{ micStatusHint }}</span>
            </dd>
          </div>
          <div v-if="status.lastPresence" class="cup-meta-item" data-test="cup-presence">
            <dt>{{ t('cup_presence') }}</dt>
            <dd>{{ status.lastPresence.state }} ({{ status.lastPresence.source }})</dd>
          </div>
        </dl>
      </section>

      <!-- 1b. Khối chế độ bộ nhớ Cốc Lyra (K181 / QD-COC-KHACH-1312: mặc định Khách, fail-closed) -->
      <section class="card cup-card" data-test="cup-memory-mode-card">
        <div class="card-head">
          <h2 class="section-subtitle">{{ t('cup_memory_mode_heading') }}</h2>
          <span
            :class="[
              'cup-badge',
              memoryMode.mode === 'owner' ? 'badge-memory-owner' : 'badge-memory-guest',
            ]"
            data-test="cup-memory-mode-badge"
            :data-memory-mode="memoryMode.mode"
          >
            {{
              memoryMode.mode === 'owner'
                ? t('cup_memory_mode_badge_owner')
                : t('cup_memory_mode_badge_guest')
            }}
          </span>
        </div>

        <p class="cup-hint" data-test="cup-memory-mode-privacy-note">
          {{ t('cup_memory_mode_privacy_note') }}
        </p>

        <div
          v-if="memoryModeError"
          class="cup-alert cup-alert-error"
          data-test="cup-memory-mode-error"
          role="alert"
        >
          <span>{{ t('cup_memory_mode_error', { error: memoryModeError }) }}</span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-test="cup-memory-mode-retry"
            :disabled="memoryModeLoading || busyAction === 'memory_mode'"
            @click="loadMemoryMode"
          >
            {{ t('cup_memory_mode_retry') }}
          </button>
        </div>

        <p
          v-if="memoryMode.envLocked"
          class="cup-hint cup-memory-env-note"
          data-test="cup-memory-mode-env-locked"
        >
          {{ t('cup_memory_mode_env_locked') }}
        </p>

        <div
          class="cup-memory-options"
          role="radiogroup"
          :aria-label="t('cup_memory_mode_group_aria')"
          data-test="cup-memory-mode-options"
        >
          <button
            type="button"
            role="radio"
            :aria-checked="activeMemoryPreset === 'guest'"
            :class="['cup-memory-opt', { 'is-active': activeMemoryPreset === 'guest' }]"
            data-test="cup-memory-mode-guest"
            :disabled="isMemoryModeDisabled"
            @click="onSelectMemoryMode('guest')"
          >
            <span class="cup-memory-opt-title">{{ t('cup_memory_mode_opt_guest') }}</span>
            <span class="cup-memory-opt-desc">{{ t('cup_memory_mode_opt_guest_desc') }}</span>
          </button>

          <button
            type="button"
            role="radio"
            :aria-checked="activeMemoryPreset === 'owner_30m'"
            :class="['cup-memory-opt', { 'is-active': activeMemoryPreset === 'owner_30m' }]"
            data-test="cup-memory-mode-owner-30m"
            :disabled="isMemoryModeDisabled"
            @click="onSelectMemoryMode('owner_30m')"
          >
            <span class="cup-memory-opt-title">{{ t('cup_memory_mode_opt_owner_30m') }}</span>
            <span class="cup-memory-opt-desc">{{ t('cup_memory_mode_opt_owner_30m_desc') }}</span>
          </button>

          <button
            type="button"
            role="radio"
            :aria-checked="activeMemoryPreset === 'owner_session'"
            :class="['cup-memory-opt', { 'is-active': activeMemoryPreset === 'owner_session' }]"
            data-test="cup-memory-mode-owner-session"
            :disabled="isMemoryModeDisabled"
            @click="onSelectMemoryMode('owner_session')"
          >
            <span class="cup-memory-opt-title">{{ t('cup_memory_mode_opt_owner_session') }}</span>
            <span class="cup-memory-opt-desc">{{ t('cup_memory_mode_opt_owner_session_desc') }}</span>
          </button>
        </div>

        <div
          v-if="busyAction === 'memory_mode'"
          class="cup-hint"
          data-test="cup-memory-mode-saving"
        >
          {{ t('cup_memory_mode_saving') }}
        </div>

        <div
          v-if="memoryMode.mode === 'owner' && memoryModeRemainingSecs !== null"
          class="cup-countdown"
          data-test="cup-memory-mode-ttl"
        >
          {{ t('cup_memory_mode_ttl_remaining', { time: memoryModeCountdownText }) }}
        </div>
      </section>

      <!-- 2. Khối ghép đôi (mã 6 chữ số + QR SVG + đếm ngược TTL 120s) -->
      <section class="card cup-card" data-test="cup-pairing-card">
        <div class="card-head">
          <div>
            <h2 class="section-subtitle">{{ t('cup_pairing_heading') }}</h2>
            <p class="cup-hint">{{ t('cup_pairing_desc') }}</p>
          </div>
        </div>

        <div v-if="!ticket" class="cup-pair-start">
          <label class="cup-host-label" for="cup-host-input">
            <span>{{ t('cup_host_label') }}</span>
            <input
              id="cup-host-input"
              v-model="pairingHost"
              type="text"
              class="input cup-host-input"
              data-test="cup-host-input"
              :placeholder="t('cup_host_placeholder')"
              :disabled="!canStartPairing"
            />
          </label>
          <button
            type="button"
            class="btn btn-primary"
            data-test="cup-pair-start"
            :disabled="!canStartPairing"
            @click="onStartPairing"
          >
            {{ busyAction === 'pair_start' ? t('cup_pair_starting') : t('cup_pair_start') }}
          </button>
        </div>

        <div v-else class="cup-ticket-panel" data-test="cup-ticket-panel">
          <div class="cup-qr-box" data-test="cup-qr-box">
            <svg
              v-if="qrRender"
              class="cup-qr-svg"
              data-test="cup-qr-svg"
              :viewBox="qrRender.viewBox"
              shape-rendering="crispEdges"
              role="img"
              :aria-label="t('cup_qr_aria')"
            >
              <rect width="100%" height="100%" fill="#ffffff" />
              <path :d="qrRender.path" fill="#0f172a" />
            </svg>
          </div>

          <div class="cup-ticket-details">
            <span class="cup-code-label">{{ t('cup_code_label') }}</span>
            <div class="cup-code-value mono" data-test="cup-pair-code">{{ ticket.code }}</div>

            <div class="cup-countdown" data-test="cup-countdown">
              {{ t('cup_expires_in', { time: countdownText }) }}
            </div>
            <p class="cup-security-note">{{ t('cup_single_attempt_note') }}</p>

            <div class="cup-ticket-actions">
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-test="cup-pair-cancel"
                :disabled="busyAction === 'pair_cancel'"
                @click="onCancelPairing"
              >
                {{ t('cup_pair_cancel') }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 3. Khối danh sách thiết bị đã ghép -->
      <section class="card cup-card" data-test="cup-devices-card">
        <div class="card-head">
          <h2 class="section-subtitle">
            {{ t('cup_devices_heading', { count: pairedDevices.length }) }}
          </h2>
          <div v-if="pairedDevices.length > 0" class="cup-devices-actions">
            <template v-if="!confirmUnpairAll">
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-test="cup-unpair-all"
                :disabled="Boolean(busyAction)"
                @click="onRequestUnpairAll"
              >
                {{ t('cup_unpair_all') }}
              </button>
            </template>
            <div v-else class="cup-confirm-bar" data-test="cup-unpair-all-confirm" role="alert">
              <span>{{ t('cup_unpair_all_prompt') }}</span>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-test="cup-unpair-all-confirm-yes"
                :disabled="busyAction === 'unpair:all'"
                @click="onConfirmUnpairAll"
              >
                {{ t('cup_confirm_yes') }}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-test="cup-unpair-all-confirm-no"
                :disabled="busyAction === 'unpair:all'"
                @click="onCancelUnpairAll"
              >
                {{ t('cup_confirm_no') }}
              </button>
            </div>
          </div>
        </div>

        <p v-if="pairedDevices.length === 0" class="cup-empty" data-test="cup-devices-empty">
          {{ t('cup_devices_empty') }}
        </p>

        <ul v-else class="cup-device-list">
          <li
            v-for="device in pairedDevices"
            :key="device.deviceId"
            class="cup-device-row"
            data-test="cup-device-row"
          >
            <div class="cup-device-info">
              <div class="cup-device-name-line">
                <strong>{{ device.deviceName || device.deviceId }}</strong>
                <span
                  v-if="status.connected && status.activeDeviceId === device.deviceId"
                  class="cup-badge badge-connected"
                  data-test="cup-device-active-badge"
                >
                  {{ t('cup_state_connected') }}
                </span>
              </div>
              <div class="cup-device-meta">
                <span class="mono">{{ device.deviceId }}</span>
                <span>·</span>
                <span class="mono">{{ shortFingerprint(device.clientCertFingerprint) }}</span>
                <span>·</span>
                <span>{{ formatPairedAt(device.pairedAtMs) }}</span>
              </div>
            </div>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              :data-test="`cup-unpair-${device.deviceId}`"
              :disabled="Boolean(busyAction)"
              @click="onUnpairSingle(device.deviceId)"
            >
              {{ t('cup_unpair_one') }}
            </button>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

<style scoped>
.cup-view {
  padding: var(--space-lg);
  height: 100%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.header-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-md);
}
.section-title {
  font-size: 22px;
  font-weight: 700;
}
.page-desc {
  color: var(--text-secondary);
  font-size: 13px;
  margin-top: 4px;
}
.cup-card {
  padding: var(--space-md);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-primary);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.section-subtitle {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.cup-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 3px 10px;
  border-radius: 999px;
}
.badge-connected {
  background: rgba(34, 197, 94, 0.16);
  color: #4ade80;
}
.badge-waiting {
  background: rgba(99, 102, 241, 0.18);
  color: #a5b4fc;
}
.badge-disabled {
  background: rgba(148, 163, 184, 0.18);
  color: var(--text-secondary);
}
.badge-error {
  background: rgba(239, 68, 68, 0.18);
  color: #f87171;
}
.cup-alert {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.cup-alert-error {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.4);
  color: #fca5a5;
}
.cup-alert-success {
  background: rgba(34, 197, 94, 0.14);
  border: 1px solid rgba(34, 197, 94, 0.4);
  color: #86efac;
}
.cup-trust-corrupt-box {
  align-items: flex-start;
}
.cup-trust-corrupt-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}
.cup-trust-corrupt-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}
.cup-trust-corrupt-detail {
  margin: 0;
  font-size: 11px;
  opacity: 0.85;
  word-break: break-word;
}
.cup-trust-corrupt-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.cup-alert-mic-muted {
  background: rgba(239, 68, 68, 0.14);
  border: 1px solid rgba(248, 113, 113, 0.5);
  color: #fecaca;
}
.cup-mic-banner-content {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.cup-mic-icon {
  margin-right: 4px;
}
.cup-mic-status-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.cup-mic-hint {
  font-size: 11px;
  color: var(--text-secondary);
}
.badge-mic-listening {
  background: rgba(34, 197, 94, 0.16);
  color: #4ade80;
}
.badge-mic-muted {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}
.badge-mic-unknown {
  background: rgba(148, 163, 184, 0.18);
  color: var(--text-secondary);
}
.badge-memory-guest {
  background: rgba(34, 197, 94, 0.16);
  color: #4ade80;
}
.badge-memory-owner {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.cup-memory-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}
.cup-memory-opt {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-secondary);
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.cup-memory-opt:hover:not(:disabled) {
  border-color: var(--accent-primary, #818cf8);
}
.cup-memory-opt.is-active {
  border-color: var(--accent-primary, #818cf8);
  background: rgba(99, 102, 241, 0.14);
}
.cup-memory-opt:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.cup-memory-opt-title {
  font-size: 13px;
  font-weight: 600;
}
.cup-memory-opt-desc {
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.4;
}
.cup-memory-env-note {
  color: #fbbf24;
}
.cup-hint {
  font-size: 12px;
  color: var(--text-secondary);
  margin: 0;
}
.cup-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 12px;
  margin: 0;
}
.cup-meta-item dt {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.4px;
  color: var(--text-muted);
}
.cup-meta-item dd {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--text-primary);
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.cup-pair-start {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}
.cup-host-label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 240px;
}
.cup-host-input {
  padding: 6px 10px;
  font-size: 13px;
}
.cup-ticket-panel {
  display: flex;
  gap: 20px;
  align-items: center;
  flex-wrap: wrap;
}
.cup-qr-box {
  width: 196px;
  height: 196px;
  padding: 8px;
  border-radius: var(--radius-md);
  background: #ffffff;
  border: 1px solid var(--border-default);
  flex-shrink: 0;
}
.cup-qr-svg {
  width: 100%;
  height: 100%;
  display: block;
}
.cup-ticket-details {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cup-code-label {
  font-size: 12px;
  color: var(--text-secondary);
}
.cup-code-value {
  font-size: 32px;
  font-weight: 700;
  letter-spacing: 4px;
  color: var(--text-primary);
}
.cup-countdown {
  font-size: 13px;
  font-weight: 600;
  color: #a5b4fc;
}
.cup-security-note {
  font-size: 12px;
  color: var(--text-secondary);
  margin: 0;
}
.cup-confirm-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: #fca5a5;
}
.cup-empty {
  color: var(--text-secondary);
  font-size: 13px;
  margin: 0;
}
.cup-device-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cup-device-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-secondary);
}
.cup-device-name-line {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cup-device-meta {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 4px;
}
</style>
