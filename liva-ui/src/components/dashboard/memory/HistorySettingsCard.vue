<script setup lang="ts">
/**
 * HistorySettingsCard.vue — Cấu hình lưu lịch sử, dọn tự động & xuất dữ liệu cá nhân (K234 / QD-K46-0712)
 * ======================================================================================================
 * - Bật/tắt `history.enabled` (mặc định `true`) và chọn mốc `history.retentionDays` (`7 | 30 | 90 | null`)
 *   qua `gateway.updateConfig({ history: { enabled, retentionDays } })` có rollback khi lõi trả lỗi.
 * - Dọn lịch sử quá hạn 2 bước (`memory:sweep_history_retention` `dryRun: true -> false`), chỉ xoá bản
 *   lịch sử hiển thị, giữ nguyên hội thoại đã ghim và ký ức RAG/facts (`QD-K46-0712`).
 * - Xuất toàn bộ dữ liệu cá nhân (`memory:export_data`, mặc định JSON kèm `facts`, hoặc Markdown).
 */

import { computed, ref, watch } from 'vue';
import type { LivaConfig } from 'liva-common';
import { useGateway } from '../../../composables/useGateway';
import { useI18n } from '../../../composables/useI18n';
import { useToast } from '../../../composables/useToast';
import {
  DEFAULT_HISTORY_ENABLED,
  DEFAULT_HISTORY_RETENTION_DAYS,
  downloadExportedFile,
  normalizeHistoryConfig,
  useConversationHistory,
  type ExportFormat,
  type HistoryRetentionSweepReport,
} from '../../../composables/useConversationHistory';

const gateway = useGateway();
const { t } = useI18n();
const toast = useToast();
const historyApi = useConversationHistory();

const historyEnabled = ref<boolean>(DEFAULT_HISTORY_ENABLED);
const retentionValue = ref<string>(String(DEFAULT_HISTORY_RETENTION_DAYS));
const isSavingHistory = ref(false);

let lastConfirmedEnabled = DEFAULT_HISTORY_ENABLED;
let lastConfirmedRetention = String(DEFAULT_HISTORY_RETENTION_DAYS);

const isSweeping = ref(false);
const sweepPreview = ref<HistoryRetentionSweepReport | null>(null);
const sweepNotice = ref('');
const sweepError = ref('');

const exportFormat = ref<ExportFormat>('json');
const exportIncludeFacts = ref(true);
const isExportingAll = ref(false);
const exportNotice = ref('');
const exportWarning = ref('');
const exportError = ref('');

const retentionDaysNumber = computed<number | null>(() => {
  if (retentionValue.value === 'never') return null;
  const parsed = Number.parseInt(retentionValue.value, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 36500 ? parsed : null;
});

const syncFromConfig = (rawConfig: unknown) => {
  const cfgObj = rawConfig as Record<string, unknown> | null | undefined;
  const norm = normalizeHistoryConfig(cfgObj?.history);
  historyEnabled.value = norm.enabled;
  retentionValue.value = norm.retentionDays === null ? 'never' : String(norm.retentionDays);
  lastConfirmedEnabled = historyEnabled.value;
  lastConfirmedRetention = retentionValue.value;
};

watch(
  () => gateway.configData.value,
  (val) => {
    syncFromConfig(val);
  },
  { immediate: true, deep: true },
);

const saveHistoryConfig = async () => {
  if (isSavingHistory.value || typeof gateway.updateConfig !== 'function') return;
  isSavingHistory.value = true;
  sweepPreview.value = null;
  sweepNotice.value = '';
  sweepError.value = '';
  const payload = {
    history: {
      enabled: historyEnabled.value,
      retentionDays: retentionDaysNumber.value,
    },
  };
  try {
    await gateway.updateConfig(payload as unknown as Partial<LivaConfig>);
    lastConfirmedEnabled = historyEnabled.value;
    lastConfirmedRetention = retentionValue.value;
    toast.success(t('set_saved'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    historyEnabled.value = lastConfirmedEnabled;
    retentionValue.value = lastConfirmedRetention;
    toast.error(t('set_save_err', { error: detail }));
  } finally {
    isSavingHistory.value = false;
  }
};

const requestSweepPreview = async () => {
  const days = retentionDaysNumber.value;
  if (days === null || isSweeping.value) return;
  isSweeping.value = true;
  sweepPreview.value = null;
  sweepNotice.value = '';
  sweepError.value = '';
  try {
    const preview = await historyApi.sweepHistoryRetention({
      maxAgeDays: days,
      batchLimit: 25,
      dryRun: true,
    });
    if (preview.candidates.length === 0) {
      sweepNotice.value = t('set_history_sweep_empty');
    } else {
      sweepPreview.value = preview;
    }
  } catch (err) {
    sweepError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isSweeping.value = false;
  }
};

const confirmSweepHistory = async () => {
  const days = retentionDaysNumber.value;
  if (days === null || !sweepPreview.value || isSweeping.value) return;
  isSweeping.value = true;
  sweepError.value = '';
  try {
    const report = await historyApi.sweepHistoryRetention({
      maxAgeDays: days,
      batchLimit: 25,
      dryRun: false,
    });
    sweepPreview.value = null;
    sweepNotice.value = t('set_history_sweep_done', {
      conversations: String(report.deletedConversations),
      messages: String(report.deletedMessages),
      skipped: String(report.skippedPinned),
    });
  } catch (err) {
    sweepError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isSweeping.value = false;
  }
};

const cancelSweepPreview = () => {
  sweepPreview.value = null;
};

const exportAllPersonalData = async () => {
  if (isExportingAll.value) return;
  isExportingAll.value = true;
  exportNotice.value = '';
  exportWarning.value = '';
  exportError.value = '';
  try {
    const output = await historyApi.exportPersonalData({
      scope: 'all',
      format: exportFormat.value,
      includeFacts: exportIncludeFacts.value,
    });
    const filename = downloadExportedFile(output);
    exportNotice.value = t('hist_export_success', {
      filename,
      conversations: String(output.stats.conversations),
      messages: String(output.stats.messages),
      facts: String(output.stats.facts),
    });
    if (output.stats.skippedLocked > 0) {
      exportWarning.value = t('hist_export_locked_skipped', {
        count: String(output.stats.skippedLocked),
      });
    }
    toast.success(exportNotice.value);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    exportError.value = t('hist_export_error', { error: detail });
    toast.error(exportError.value);
  } finally {
    isExportingAll.value = false;
  }
};
</script>

<template>
  <div class="card settings-section animate-fadeIn" data-testid="history-settings-card">
    <h2 class="section-subtitle mb-2">{{ t('set_history_title') }}</h2>
    <p class="text-xs text-gray-400 mb-3">{{ t('set_history_desc') }}</p>

    <div class="history-settings-stack">
      <label class="toggle-label cursor-pointer" for="historyEnabledToggle">
        <input
          id="historyEnabledToggle"
          v-model="historyEnabled"
          type="checkbox"
          data-testid="history-enabled-toggle"
          :disabled="isSavingHistory"
          class="form-checkbox h-5 w-5 disabled-opacity"
          @change="saveHistoryConfig"
        />
        <span class="font-medium">{{ t('set_history_enable_label') }}</span>
        <span v-if="isSavingHistory" class="saving-text">({{ t('set_saving') }})</span>
      </label>

      <div class="history-settings-row">
        <label for="historyRetentionSelect" class="font-medium">{{ t('set_history_retention_label') }}</label>
        <select
          id="historyRetentionSelect"
          v-model="retentionValue"
          data-testid="history-retention-select"
          class="input history-select"
          :disabled="isSavingHistory"
          @change="saveHistoryConfig"
        >
          <option value="7">{{ t('set_history_ret_7') }}</option>
          <option value="30">{{ t('set_history_ret_30') }}</option>
          <option value="90">{{ t('set_history_ret_90') }}</option>
          <option value="never">{{ t('set_history_ret_never') }}</option>
        </select>

        <button
          type="button"
          class="btn-history-secondary"
          data-testid="history-sweep-preview-btn"
          :disabled="retentionDaysNumber === null || isSweeping"
          @click="requestSweepPreview"
        >
          {{ t('set_history_sweep_btn') }}
        </button>
      </div>

      <p class="history-settings-note">{{ t('set_history_retention_note') }}</p>
      <p class="history-settings-note" data-testid="history-encryption-caption">
        {{ t('set_history_encryption_note') }}
      </p>

      <div
        v-if="sweepPreview"
        class="history-inline-confirm"
        role="region"
        data-testid="history-sweep-confirm-box"
      >
        <p class="history-confirm-text">
          {{
            t('set_history_sweep_preview', {
              count: String(sweepPreview.candidates.length),
              skipped: String(sweepPreview.skippedPinned),
            })
          }}
        </p>
        <div class="history-confirm-actions">
          <button
            type="button"
            class="btn-history-secondary"
            data-testid="history-sweep-cancel-btn"
            :disabled="isSweeping"
            @click="cancelSweepPreview"
          >
            {{ t('set_cancel') }}
          </button>
          <button
            type="button"
            class="btn-history-danger"
            data-testid="history-sweep-confirm-btn"
            :disabled="isSweeping"
            @click="confirmSweepHistory"
          >
            {{ t('set_history_sweep_confirm') }}
          </button>
        </div>
      </div>

      <p v-if="sweepNotice" class="history-feedback history-feedback--ok" data-testid="history-sweep-notice">
        {{ sweepNotice }}
      </p>
      <p v-if="sweepError" class="history-feedback history-feedback--err" role="alert" data-testid="history-sweep-error">
        {{ sweepError }}
      </p>

      <div class="history-export-divider">
        <h3 class="history-export-heading">{{ t('set_history_export_title') }}</h3>
        <div class="history-settings-row">
          <label for="historyExportFormat" class="sr-only">{{ t('set_history_export_format_label') }}</label>
          <select
            id="historyExportFormat"
            v-model="exportFormat"
            data-testid="settings-export-format-select"
            class="input history-select"
            :disabled="isExportingAll"
          >
            <option value="json">{{ t('set_history_export_format_json') }}</option>
            <option value="markdown">{{ t('set_history_export_format_md') }}</option>
          </select>

          <label class="toggle-label cursor-pointer" for="settingsExportIncludeFacts">
            <input
              id="settingsExportIncludeFacts"
              v-model="exportIncludeFacts"
              type="checkbox"
              data-testid="settings-export-include-facts"
              :disabled="isExportingAll"
              class="form-checkbox h-4 w-4"
            />
            <span>{{ t('hist_export_include_facts') }}</span>
          </label>

          <button
            type="button"
            class="btn-history-primary"
            data-testid="settings-export-all-btn"
            :disabled="isExportingAll"
            @click="exportAllPersonalData"
          >
            {{ t('set_history_export_btn') }}
          </button>
        </div>

        <p v-if="exportNotice" class="history-feedback history-feedback--ok" data-testid="settings-export-notice">
          {{ exportNotice }}
        </p>
        <p v-if="exportWarning" class="history-feedback history-feedback--warn" data-testid="settings-export-warning">
          {{ exportWarning }}
        </p>
        <p v-if="exportError" class="history-feedback history-feedback--err" role="alert" data-testid="settings-export-error">
          {{ exportError }}
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.history-settings-stack {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.history-settings-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
}

.history-select {
  width: auto;
  min-width: 220px;
  max-width: 100%;
}

.toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.88rem;
  color: var(--text-primary);
}

.history-settings-note {
  margin: 0;
  font-size: 0.78rem;
  color: var(--text-secondary);
  line-height: 1.45;
}

.history-inline-confirm {
  padding: 0.75rem;
  border-radius: 8px;
  border: 1px solid rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.08);
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.history-confirm-text {
  margin: 0;
  font-size: 0.84rem;
  color: #fcd34d;
}

.history-confirm-actions {
  display: flex;
  gap: 0.5rem;
}

.history-export-divider {
  margin-top: 0.35rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border-default);
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.history-export-heading {
  margin: 0;
  font-size: 0.92rem;
  font-weight: 600;
  color: var(--text-primary);
}

.btn-history-primary,
.btn-history-secondary,
.btn-history-danger {
  padding: 0.42rem 0.8rem;
  border-radius: 8px;
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--border-default);
}

.btn-history-primary {
  background: var(--accent-start, #6366f1);
  border-color: var(--accent-start, #6366f1);
  color: #ffffff;
}

.btn-history-secondary {
  background: rgba(255, 255, 255, 0.05);
  color: var(--text-primary);
}

.btn-history-danger {
  background: rgba(239, 68, 68, 0.16);
  border-color: rgba(239, 68, 68, 0.45);
  color: #fca5a5;
}

.btn-history-primary:disabled,
.btn-history-secondary:disabled,
.btn-history-danger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.history-feedback {
  margin: 0;
  font-size: 0.82rem;
}

.history-feedback--ok {
  color: #6ee7b7;
}

.history-feedback--warn {
  color: #fcd34d;
}

.history-feedback--err {
  color: #fca5a5;
}
</style>
