<script setup lang="ts">
/**
 * ConversationHistoryTab.vue — Màn lịch sử hội thoại, xoá 2 bước & xuất dữ liệu (K234 / K59 PR 4)
 * ===============================================================================================
 * - Danh sách cuộc hội thoại phân trang (`memory:list_conversations`), tìm kiếm theo tiêu đề, lọc kênh
 * - Xem chi tiết hội thoại theo thứ tự `seq` (`memory:get_conversation`), tải tin cũ hơn (`beforeSeq`),
 *   hiển thị fail-closed khi `locked === true` (tuyệt đối không hiện ciphertext `v2:...`)
 * - Ghim / bỏ ghim hội thoại (`memory:set_conversation_pinned`) để giữ khỏi tự động dọn
 * - Xoá 1 hội thoại 2 bước với xem trước thật (`memory:delete_conversation` `dryRun: true -> false`),
 *   không dùng `window.confirm`, báo trung thực nếu `wal_truncated === false`
 * - Xuất một hội thoại (mặc định Markdown, hoặc JSON) và xuất toàn bộ (mặc định JSON kèm facts, hoặc
 *   Markdown) qua `memory:export_data` → tải tệp cục bộ bằng Blob
 */

import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from '../../../composables/useI18n';
import { stripAvatarControlTags } from '../../../utils/avatarControlTags';
import {
  downloadExportedFile,
  isSafeDisplayText,
  useConversationHistory,
  type ConversationDeletionReport,
  type ConversationDetail,
  type ConversationMessage,
  type ConversationSummary,
  type ExportFormat,
  type HistoryEncryptionStatus,
} from '../../../composables/useConversationHistory';

const props = defineProps<{
  currentLang: string;
  isConnected: boolean;
}>();

const emit = defineEmits<{
  mutated: [];
}>();

const { t } = useI18n(() => props.currentLang);
const historyApi = useConversationHistory();

/** Câu trả lời lưu trong lõi còn nguyên thẻ điều khiển nhân vật (`[neutral]`…). */
function displayText(msg: ConversationMessage): string {
  const text = isSafeDisplayText(msg.content, msg.locked);
  return msg.role === 'assistant' ? stripAvatarControlTags(text).trim() : text;
}

// ── Trạng thái danh sách hội thoại ──
const conversations = ref<ConversationSummary[]>([]);
const hasMoreConversations = ref(false);
const nextCursorMs = ref<number | null>(null);
const encryptionStatus = ref<HistoryEncryptionStatus | null>(null);
const isLoadingList = ref(false);
const isLoadingMoreList = ref(false);
const listError = ref('');

const searchQuery = ref('');
const channelFilter = ref<string>('all');

// ── Trạng thái chi tiết hội thoại đang chọn ──
const selectedConversationId = ref<string | null>(null);
const selectedDetail = ref<ConversationDetail | null>(null);
const isLoadingDetail = ref(false);
const isLoadingOlderMessages = ref(false);
const detailError = ref('');
const isPinning = ref(false);

// ── Trạng thái xuất dữ liệu ──
const isExporting = ref(false);
const exportIncludeFacts = ref(true);
const actionNotice = ref('');
const actionWarning = ref('');
const actionError = ref('');

// ── Trạng thái xoá hội thoại 2 bước (dryRun: true -> dryRun: false) ──
const deleteTarget = ref<ConversationSummary | null>(null);
const deletePreview = ref<ConversationDeletionReport | null>(null);
const isLoadingDeletePreview = ref(false);
const isConfirmingDelete = ref(false);
const deleteModalError = ref('');

const filteredConversations = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return conversations.value;
  return conversations.value.filter((item) => {
    const title = item.titleLocked ? '' : (item.title || '').toLowerCase();
    return (
      title.includes(q) ||
      item.conversationId.toLowerCase().includes(q) ||
      item.channel.toLowerCase().includes(q)
    );
  });
});

const oldestLoadedSeq = computed<number | null>(() => {
  const msgs = selectedDetail.value?.messages ?? [];
  if (msgs.length === 0) return null;
  return msgs.reduce((min, msg) => (msg.seq < min ? msg.seq : min), msgs[0].seq);
});

const formatTimestamp = (ms: number | undefined | null): string => {
  if (!ms) return '—';
  const locale = props.currentLang === 'vi-VN' ? 'vi-VN' : 'en-US';
  return new Date(ms).toLocaleString(locale);
};

const channelLabel = (channel: string): string => {
  switch (channel) {
    case 'widget':
      return t('hist_channel_widget');
    case 'voice':
      return t('hist_channel_voice');
    case 'dashboard':
      return t('hist_channel_dashboard');
    case 'telegram':
      return t('hist_channel_telegram');
    default:
      return channel;
  }
};

const displayTitle = (conv: ConversationSummary): string => {
  if (conv.titleLocked) return t('hist_title_locked');
  const trimmed = (conv.title || '').trim();
  return trimmed || t('hist_untitled');
};

const clearFeedback = () => {
  actionNotice.value = '';
  actionWarning.value = '';
  actionError.value = '';
};

const loadConversations = async (append = false) => {
  if (append) {
    if (!hasMoreConversations.value || nextCursorMs.value === null || isLoadingMoreList.value) {
      return;
    }
    isLoadingMoreList.value = true;
  } else {
    isLoadingList.value = true;
  }
  listError.value = '';

  try {
    const page = await historyApi.listConversations({
      limit: 30,
      beforeUpdatedAtMs: append ? (nextCursorMs.value ?? undefined) : undefined,
      channel: channelFilter.value === 'all' ? undefined : channelFilter.value,
    });
    const incoming = Array.isArray(page?.conversations) ? page.conversations : [];
    if (append) {
      const seen = new Set(conversations.value.map((c) => c.conversationId));
      const merged = [...conversations.value];
      for (const item of incoming) {
        if (!seen.has(item.conversationId)) {
          seen.add(item.conversationId);
          merged.push(item);
        }
      }
      conversations.value = merged;
    } else {
      conversations.value = incoming;
    }
    hasMoreConversations.value = Boolean(page?.hasMore);
    nextCursorMs.value = typeof page?.nextCursorMs === 'number' ? page.nextCursorMs : null;
    if (typeof page?.encryptionStatus === 'string') {
      encryptionStatus.value = page.encryptionStatus;
    }
  } catch (err) {
    listError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isLoadingList.value = false;
    isLoadingMoreList.value = false;
  }
};

let selectRequestSeq = 0;

const selectConversation = async (conversationId: string) => {
  const reqSeq = ++selectRequestSeq;
  selectedConversationId.value = conversationId;
  detailError.value = '';
  isLoadingDetail.value = true;
  try {
    const detail = await historyApi.getConversation({ conversationId, limit: 50 });
    if (reqSeq !== selectRequestSeq) return;
    selectedDetail.value = detail;
  } catch (err) {
    if (reqSeq !== selectRequestSeq) return;
    detailError.value = err instanceof Error ? err.message : String(err);
    selectedDetail.value = null;
  } finally {
    if (reqSeq === selectRequestSeq) {
      isLoadingDetail.value = false;
    }
  }
};

const loadOlderMessages = async () => {
  if (
    !selectedDetail.value ||
    !selectedDetail.value.hasMore ||
    oldestLoadedSeq.value === null ||
    isLoadingOlderMessages.value
  ) {
    return;
  }
  isLoadingOlderMessages.value = true;
  detailError.value = '';
  try {
    const older = await historyApi.getConversation({
      conversationId: selectedDetail.value.conversation.conversationId,
      limit: 50,
      beforeSeq: oldestLoadedSeq.value,
    });
    const existingIds = new Set(selectedDetail.value.messages.map((m) => m.messageId));
    const prepended = older.messages.filter((m) => !existingIds.has(m.messageId));
    selectedDetail.value = {
      ...selectedDetail.value,
      messages: [...prepended, ...selectedDetail.value.messages],
      hasMore: Boolean(older.hasMore),
      lockedCount: selectedDetail.value.lockedCount + (older.lockedCount ?? 0),
    };
  } catch (err) {
    detailError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isLoadingOlderMessages.value = false;
  }
};

const togglePinSelected = async () => {
  const conv = selectedDetail.value?.conversation;
  if (!conv || isPinning.value) return;
  clearFeedback();
  isPinning.value = true;
  const nextPinned = !conv.pinned;
  try {
    const res = await historyApi.setConversationPinned(conv.conversationId, nextPinned);
    const applied = Boolean(res.pinned);
    if (selectedDetail.value) {
      selectedDetail.value = {
        ...selectedDetail.value,
        conversation: { ...selectedDetail.value.conversation, pinned: applied },
      };
    }
    conversations.value = conversations.value.map((item) =>
      item.conversationId === conv.conversationId ? { ...item, pinned: applied } : item,
    );
    actionNotice.value = applied ? t('hist_pinned_ok') : t('hist_unpinned_ok');
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isPinning.value = false;
  }
};

const requestDeleteConversation = async (conv: ConversationSummary) => {
  clearFeedback();
  deleteTarget.value = conv;
  deletePreview.value = null;
  deleteModalError.value = '';
  isLoadingDeletePreview.value = true;
  try {
    // Bắt buộc gọi xem trước dryRun: true trước khi mở nút Xoá vĩnh viễn (QD-K46-0712)
    deletePreview.value = await historyApi.deleteConversation(conv.conversationId, true);
  } catch (err) {
    deleteModalError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isLoadingDeletePreview.value = false;
  }
};

const cancelDeleteModal = () => {
  if (isConfirmingDelete.value) return;
  deleteTarget.value = null;
  deletePreview.value = null;
  deleteModalError.value = '';
};

const confirmDeleteConversation = async () => {
  if (!deleteTarget.value || !deletePreview.value || isConfirmingDelete.value) return;
  isConfirmingDelete.value = true;
  deleteModalError.value = '';
  const targetId = deleteTarget.value.conversationId;
  try {
    const report = await historyApi.deleteConversation(targetId, false);
    conversations.value = conversations.value.filter((item) => item.conversationId !== targetId);
    if (selectedConversationId.value === targetId) {
      selectedConversationId.value = null;
      selectedDetail.value = null;
    }
    deleteTarget.value = null;
    deletePreview.value = null;
    actionNotice.value = t('hist_delete_success', {
      messages: String(report.counts.conversation_messages ?? 0),
      facts: String(report.counts.facts ?? 0),
    });
    if (!report.wal_truncated) {
      actionWarning.value = t('hist_delete_wal_warning');
    }
    emit('mutated');
  } catch (err) {
    // Lỗi từ lõi: giữ nguyên hội thoại trên danh sách, báo lỗi tường minh
    deleteModalError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isConfirmingDelete.value = false;
  }
};

const runExport = async (scope: 'single' | 'all', format: ExportFormat) => {
  if (isExporting.value) return;
  if (scope === 'single' && !selectedConversationId.value) return;
  clearFeedback();
  isExporting.value = true;
  try {
    const output = await historyApi.exportPersonalData({
      scope,
      format,
      conversationId: scope === 'single' ? (selectedConversationId.value ?? undefined) : undefined,
      includeFacts: scope === 'all' ? exportIncludeFacts.value : false,
    });
    const filename = downloadExportedFile(output);
    actionNotice.value = t('hist_export_success', {
      filename,
      conversations: String(output.stats.conversations),
      messages: String(output.stats.messages),
      facts: String(output.stats.facts),
    });
    if (output.stats.skippedLocked > 0) {
      actionWarning.value = t('hist_export_locked_skipped', {
        count: String(output.stats.skippedLocked),
      });
    }
  } catch (err) {
    actionError.value = t('hist_export_error', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    isExporting.value = false;
  }
};

watch(channelFilter, () => {
  void loadConversations(false);
});

onMounted(() => {
  void loadConversations(false);
});
</script>

<template>
  <section class="history-tab" data-testid="conversation-history-tab">
    <!-- Thông báo trung thực về phạm vi lưu trữ & mã hoá (K234 + QD-K46-0712) -->
    <div
      v-if="encryptionStatus === 'default_key'"
      class="history-banner history-banner--warn"
      role="alert"
      data-testid="history-default-key-warning"
    >
      {{ t('hist_default_key_warn') }}
    </div>

    <div class="history-toolbar">
      <div class="history-filters">
        <input
          v-model="searchQuery"
          type="search"
          class="input history-search"
          data-testid="history-search-input"
          :placeholder="t('hist_search_placeholder')"
          :aria-label="t('hist_search_placeholder')"
        />
        <select
          v-model="channelFilter"
          class="input history-channel-select"
          data-testid="history-channel-filter"
          :aria-label="t('hist_channel_filter_label')"
        >
          <option value="all">{{ t('hist_channel_all') }}</option>
          <option value="widget">{{ t('hist_channel_widget') }}</option>
          <option value="voice">{{ t('hist_channel_voice') }}</option>
          <option value="dashboard">{{ t('hist_channel_dashboard') }}</option>
          <option value="telegram">{{ t('hist_channel_telegram') }}</option>
        </select>
        <button
          type="button"
          class="btn-secondary"
          data-testid="history-refresh-btn"
          :disabled="isLoadingList"
          @click="loadConversations(false)"
        >
          {{ isLoadingList ? t('hist_loading') : t('hist_refresh') }}
        </button>
      </div>

      <div class="history-export-all" data-testid="history-export-all-controls">
        <label class="history-facts-checkbox">
          <input
            v-model="exportIncludeFacts"
            type="checkbox"
            data-testid="history-export-include-facts"
          />
          <span>{{ t('hist_export_include_facts') }}</span>
        </label>
        <button
          type="button"
          class="btn-primary-sm"
          data-testid="history-export-all-json-btn"
          :disabled="isExporting"
          @click="runExport('all', 'json')"
        >
          {{ t('hist_export_all_json') }}
        </button>
        <button
          type="button"
          class="btn-secondary"
          data-testid="history-export-all-md-btn"
          :disabled="isExporting"
          @click="runExport('all', 'markdown')"
        >
          {{ t('hist_export_all_md') }}
        </button>
      </div>
    </div>

    <div
      v-if="actionNotice"
      class="history-banner history-banner--ok"
      role="status"
      data-testid="history-action-notice"
    >
      {{ actionNotice }}
    </div>
    <div
      v-if="actionWarning"
      class="history-banner history-banner--warn"
      role="alert"
      data-testid="history-action-warning"
    >
      {{ actionWarning }}
    </div>
    <div
      v-if="actionError || listError"
      class="history-banner history-banner--err"
      role="alert"
      data-testid="history-action-error"
    >
      {{ actionError || listError }}
    </div>

    <div class="history-layout">
      <!-- Cột trái: Danh sách hội thoại -->
      <aside class="history-list-pane" data-testid="history-list-pane">
        <div v-if="isLoadingList && conversations.length === 0" class="history-empty">
          {{ t('hist_loading') }}
        </div>

        <div v-else-if="filteredConversations.length === 0" class="history-empty" data-testid="history-empty-state">
          <p class="history-empty-title">{{ t('hist_empty_title') }}</p>
          <p class="history-empty-note">{{ t('hist_live_wiring_note') }}</p>
        </div>

        <ul v-else class="history-list" data-testid="history-list">
          <li
            v-for="conv in filteredConversations"
            :key="conv.conversationId"
            class="history-item"
            :class="{ 'history-item--active': selectedConversationId === conv.conversationId }"
          >
            <button
              type="button"
              class="history-item-btn"
              :data-testid="`history-item-${conv.conversationId}`"
              @click="selectConversation(conv.conversationId)"
            >
              <div class="history-item-top">
                <span class="history-item-title" :class="{ 'is-locked': conv.titleLocked }">
                  {{ displayTitle(conv) }}
                </span>
                <span
                  v-if="conv.pinned"
                  class="history-badge history-badge--pinned"
                  data-testid="history-pinned-badge"
                >
                  {{ t('hist_pinned_badge') }}
                </span>
              </div>
              <div class="history-item-meta">
                <span class="history-badge">{{ channelLabel(conv.channel) }}</span>
                <span>{{ t('hist_msg_count', { count: String(conv.messageCount) }) }}</span>
                <span class="history-item-time">{{ formatTimestamp(conv.updatedAtMs) }}</span>
              </div>
            </button>
          </li>
        </ul>

        <button
          v-if="hasMoreConversations"
          type="button"
          class="btn-secondary history-load-more"
          data-testid="history-load-more-btn"
          :disabled="isLoadingMoreList"
          @click="loadConversations(true)"
        >
          {{ isLoadingMoreList ? t('hist_loading') : t('hist_load_more') }}
        </button>
      </aside>

      <!-- Cột phải: Nội dung hội thoại đang chọn -->
      <div class="history-detail-pane" data-testid="history-detail-pane">
        <div v-if="isLoadingDetail" class="history-empty">
          {{ t('hist_loading') }}
        </div>

        <div v-else-if="detailError" class="history-banner history-banner--err" role="alert" data-testid="history-detail-error">
          {{ detailError }}
        </div>

        <div v-else-if="!selectedDetail" class="history-empty" data-testid="history-no-selection">
          <p>{{ t('hist_select_prompt') }}</p>
          <p class="history-empty-note">{{ t('hist_encryption_note') }}</p>
        </div>

        <template v-else>
          <header class="history-detail-header">
            <div class="history-detail-heading">
              <h3 class="history-detail-title" data-testid="history-detail-title">
                {{ displayTitle(selectedDetail.conversation) }}
              </h3>
              <div class="history-item-meta">
                <span class="history-badge">{{ channelLabel(selectedDetail.conversation.channel) }}</span>
                <span>{{ t('hist_msg_count', { count: String(selectedDetail.conversation.messageCount) }) }}</span>
                <span>{{ formatTimestamp(selectedDetail.conversation.updatedAtMs) }}</span>
              </div>
            </div>

            <div class="history-detail-actions">
              <button
                type="button"
                class="btn-secondary"
                data-testid="history-pin-btn"
                :disabled="isPinning"
                @click="togglePinSelected"
              >
                {{ selectedDetail.conversation.pinned ? t('hist_unpin_btn') : t('hist_pin_btn') }}
              </button>
              <button
                type="button"
                class="btn-secondary"
                data-testid="history-export-single-md-btn"
                :disabled="isExporting"
                @click="runExport('single', 'markdown')"
              >
                {{ t('hist_export_single_md') }}
              </button>
              <button
                type="button"
                class="btn-secondary"
                data-testid="history-export-single-json-btn"
                :disabled="isExporting"
                @click="runExport('single', 'json')"
              >
                {{ t('hist_export_single_json') }}
              </button>
              <button
                type="button"
                class="btn-danger-sm"
                data-testid="history-delete-btn"
                @click="requestDeleteConversation(selectedDetail.conversation)"
              >
                {{ t('hist_delete_btn') }}
              </button>
            </div>
          </header>

          <div
            v-if="selectedDetail.lockedCount > 0"
            class="history-banner history-banner--warn"
            role="status"
            data-testid="history-detail-locked-banner"
          >
            {{ t('hist_locked_messages_banner', { count: String(selectedDetail.lockedCount) }) }}
          </div>

          <button
            v-if="selectedDetail.hasMore"
            type="button"
            class="btn-secondary history-load-older"
            data-testid="history-load-older-btn"
            :disabled="isLoadingOlderMessages"
            @click="loadOlderMessages"
          >
            {{ isLoadingOlderMessages ? t('hist_loading') : t('hist_load_older') }}
          </button>

          <div class="history-messages" data-testid="history-messages-list">
            <div v-if="selectedDetail.messages.length === 0" class="history-empty">
              {{ t('hist_no_messages') }}
            </div>

            <article
              v-for="msg in selectedDetail.messages"
              :key="msg.messageId"
              class="history-msg"
              :class="[
                msg.role === 'user' ? 'history-msg--user' : 'history-msg--assistant',
                { 'history-msg--locked': msg.locked },
              ]"
              :data-testid="`history-msg-${msg.seq}`"
            >
              <div class="history-msg-header">
                <span class="history-msg-role">
                  {{ msg.role === 'user' ? t('hist_role_user') : t('hist_role_assistant') }}
                </span>
                <span v-if="msg.modelId" class="history-msg-model">{{ msg.modelId }}</span>
                <span class="history-msg-time">{{ formatTimestamp(msg.createdAtMs) }}</span>
              </div>
              <p v-if="msg.locked" class="history-msg-locked-text" data-testid="history-msg-locked">
                {{ t('hist_message_locked') }}
              </p>
              <p v-else class="history-msg-body">{{ displayText(msg) }}</p>
            </article>
          </div>
        </template>
      </div>
    </div>

    <!-- Hộp thoại xác nhận xoá 2 bước (dryRun: true xem trước -> dryRun: false xoá thật) -->
    <div
      v-if="deleteTarget"
      class="history-modal-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="t('hist_delete_modal_title')"
      data-testid="history-delete-modal"
      @click.self="cancelDeleteModal"
    >
      <div class="history-modal-card">
        <h3 class="history-modal-title">{{ t('hist_delete_modal_title') }}</h3>
        <p class="history-modal-target">{{ displayTitle(deleteTarget) }}</p>

        <div v-if="isLoadingDeletePreview" class="history-empty">
          {{ t('hist_delete_preview_loading') }}
        </div>

        <div
          v-else-if="deleteModalError"
          class="history-banner history-banner--err"
          role="alert"
          data-testid="history-delete-modal-error"
        >
          {{ deleteModalError }}
        </div>

        <div v-else-if="deletePreview" class="history-delete-summary" data-testid="history-delete-preview-counts">
          <p class="history-delete-warn">{{ t('hist_delete_preview_desc') }}</p>
          <ul class="history-delete-counts">
            <li>
              <span>{{ t('hist_count_messages') }}</span>
              <strong>{{ deletePreview.counts.conversation_messages ?? 0 }}</strong>
            </li>
            <li>
              <span>{{ t('hist_count_facts') }}</span>
              <strong>{{ deletePreview.counts.facts ?? 0 }}</strong>
            </li>
            <li>
              <span>{{ t('hist_count_vectors') }}</span>
              <strong>{{ deletePreview.counts.vectors_meta ?? 0 }}</strong>
            </li>
            <li>
              <span>{{ t('hist_count_events') }}</span>
              <strong>{{ deletePreview.counts.events ?? 0 }}</strong>
            </li>
            <li>
              <span>{{ t('hist_count_checkpoints') }}</span>
              <strong>{{ deletePreview.counts.checkpoints ?? 0 }}</strong>
            </li>
          </ul>
          <p
            v-if="(deletePreview.counts.facts_user_edited_preserved ?? 0) > 0"
            class="history-delete-preserved"
            data-testid="history-delete-preserved-note"
          >
            {{
              t('hist_delete_preserved_user_edited', {
                count: String(deletePreview.counts.facts_user_edited_preserved),
              })
            }}
          </p>
        </div>

        <div class="history-modal-actions">
          <button
            type="button"
            class="btn-secondary"
            data-testid="history-delete-cancel-btn"
            :disabled="isConfirmingDelete"
            @click="cancelDeleteModal"
          >
            {{ t('set_cancel') }}
          </button>
          <button
            type="button"
            class="btn-danger-sm"
            data-testid="history-delete-confirm-btn"
            :disabled="isLoadingDeletePreview || isConfirmingDelete || !deletePreview"
            @click="confirmDeleteConversation"
          >
            {{ isConfirmingDelete ? t('hist_deleting') : t('hist_delete_confirm_btn') }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.history-tab {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  margin-top: 1rem;
}

.history-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
}

.history-filters,
.history-export-all {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.history-search {
  width: 240px;
  min-width: 180px;
  max-width: 100%;
}

.history-channel-select {
  width: auto;
  min-width: 140px;
}

.history-facts-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.82rem;
  color: var(--text-secondary);
  cursor: pointer;
}

.history-banner {
  padding: 0.65rem 0.9rem;
  border-radius: 8px;
  font-size: 0.85rem;
  border: 1px solid var(--border-default);
}

.history-banner--ok {
  background: rgba(16, 185, 129, 0.12);
  border-color: rgba(16, 185, 129, 0.4);
  color: #6ee7b7;
}

.history-banner--warn {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.4);
  color: #fcd34d;
}

.history-banner--err {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.4);
  color: #fca5a5;
}

.history-layout {
  display: grid;
  grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
  gap: 1rem;
  min-height: 420px;
}

@media (max-width: 900px) {
  .history-layout {
    grid-template-columns: 1fr;
  }
}

.history-list-pane,
.history-detail-pane {
  background: var(--bg-surface, rgba(255, 255, 255, 0.03));
  border: 1px solid var(--border-default);
  border-radius: 12px;
  padding: 0.85rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.history-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  max-height: 520px;
  overflow-y: auto;
}

.history-item-btn {
  width: 100%;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 0.65rem 0.75rem;
  color: var(--text-primary);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.history-item-btn:hover {
  background: rgba(255, 255, 255, 0.05);
}

.history-item--active .history-item-btn {
  background: rgba(99, 102, 241, 0.14);
  border-color: var(--accent-start, #6366f1);
}

.history-item-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
}

.history-item-title {
  font-weight: 600;
  font-size: 0.9rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-item-title.is-locked {
  color: #fcd34d;
  font-style: italic;
}

.history-item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.75rem;
  color: var(--text-secondary);
}

.history-badge {
  padding: 0.12rem 0.5rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  font-size: 0.72rem;
  white-space: nowrap;
  flex-shrink: 0;
}

.history-badge--pinned {
  background: rgba(99, 102, 241, 0.25);
  color: #c7d2fe;
}

.history-detail-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.75rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--border-default);
}

.history-detail-title {
  margin: 0 0 0.35rem;
  font-size: 1rem;
  color: var(--text-primary);
}

.history-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.history-messages {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  max-height: 460px;
  overflow-y: auto;
  padding-right: 0.25rem;
}

.history-msg {
  padding: 0.7rem 0.85rem;
  border-radius: 10px;
  border: 1px solid var(--border-default);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.history-msg--user {
  background: rgba(99, 102, 241, 0.12);
  align-self: flex-end;
  max-width: 88%;
}

.history-msg--assistant {
  background: rgba(255, 255, 255, 0.04);
  align-self: flex-start;
  max-width: 92%;
}

.history-msg--locked {
  border-color: rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.08);
}

.history-msg-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.74rem;
  color: var(--text-secondary);
}

.history-msg-role {
  font-weight: 600;
  color: var(--text-primary);
}

.history-msg-model {
  padding: 0.08rem 0.35rem;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.07);
}

.history-msg-body {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 0.88rem;
  line-height: 1.5;
  color: var(--text-primary);
}

.history-msg-locked-text {
  margin: 0;
  font-size: 0.84rem;
  font-style: italic;
  color: #fcd34d;
}

.history-empty {
  padding: 1.5rem 1rem;
  text-align: center;
  color: var(--text-secondary);
  font-size: 0.88rem;
}

.history-empty-title {
  margin: 0 0 0.4rem;
  font-weight: 600;
  color: var(--text-primary);
}

.history-empty-note {
  margin: 0.4rem auto 0;
  max-width: 46ch;
  font-size: 0.8rem;
  line-height: 1.45;
  color: var(--text-secondary);
}

.btn-primary-sm,
.btn-secondary,
.btn-danger-sm {
  padding: 0.42rem 0.75rem;
  border-radius: 8px;
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--border-default);
}

.btn-primary-sm {
  background: var(--accent-start, #6366f1);
  border-color: var(--accent-start, #6366f1);
  color: #ffffff;
}

.btn-secondary {
  background: rgba(255, 255, 255, 0.05);
  color: var(--text-primary);
}

.btn-danger-sm {
  background: rgba(239, 68, 68, 0.16);
  border-color: rgba(239, 68, 68, 0.45);
  color: #fca5a5;
}

.btn-primary-sm:disabled,
.btn-secondary:disabled,
.btn-danger-sm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.history-load-more,
.history-load-older {
  align-self: center;
}

.history-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.65);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 1rem;
}

.history-modal-card {
  width: min(460px, 100%);
  background: var(--bg-elevated, #181a24);
  border: 1px solid var(--border-default);
  border-radius: 12px;
  padding: 1.25rem;
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

.history-modal-title {
  margin: 0;
  font-size: 1.05rem;
  color: var(--text-primary);
}

.history-modal-target {
  margin: 0;
  font-weight: 600;
  color: var(--text-secondary);
}

.history-delete-warn {
  margin: 0 0 0.55rem;
  font-size: 0.85rem;
  color: var(--text-secondary);
}

.history-delete-counts {
  list-style: none;
  margin: 0;
  padding: 0.6rem 0.75rem;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.4rem 0.8rem;
  font-size: 0.84rem;
}

.history-delete-counts li {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
}

.history-delete-preserved {
  margin: 0.55rem 0 0;
  font-size: 0.8rem;
  color: #93c5fd;
}

.history-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.25rem;
}
</style>
