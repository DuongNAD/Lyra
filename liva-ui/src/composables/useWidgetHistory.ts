/**
 * useWidgetHistory.ts — Nạp lại lịch sử hội thoại từ SQLite & phân trang khi mở lại Widget (K282 PR 3b)
 * ======================================================================================================
 * - Tôn trọng cờ `history.enabled` từ `config_data`/`config_updated` (mặc định `true`; khi `false` tuyệt
 *   đối không gọi `memory:list_conversations` hay `memory:get_conversation`).
 * - Thay giới hạn cứng `messages.slice(-15)` trong `WidgetApp.vue` bằng kích thước trang có cấu hình
 *   (`WIDGET_HISTORY_DEFAULT_PAGE_SIZE = 30`, tuỳ chỉnh qua `history.widgetPageSize`) + nút tải tin cũ
 *   hơn theo con trỏ `beforeSeq` (`memory:get_conversation`).
 * - Giữ nguyên tắc fail-closed cho tin bị khoá (`locked === true`): chỉ hiện chuỗi giữ chỗ i18n,
 *   tuyệt đối không lộ ciphertext `v2:...`.
 */

import { computed, ref, triggerRef, type ShallowRef } from 'vue';
import { stripAvatarControlTags } from '../utils/avatarControlTags';
import {
  DEFAULT_HISTORY_ENABLED,
  isSafeDisplayText,
  normalizeHistoryConfig,
  type ConversationDetail,
  type ConversationMessage,
  type ConversationPage,
} from './useConversationHistory';

export const WIDGET_HISTORY_DEFAULT_PAGE_SIZE = 30;
export const WIDGET_HISTORY_MIN_PAGE_SIZE = 5;
export const WIDGET_HISTORY_MAX_PAGE_SIZE = 200;

export interface WidgetChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  action?: 'open_setup';
  thinking?: string;
  thinkingStartTime?: number;
  thinkingEndTime?: number;
  isThinkingActive?: boolean;
  seq?: number;
  persisted?: boolean;
  locked?: boolean;
}

export interface UseWidgetHistoryOptions {
  messages: ShallowRef<WidgetChatMessage[]>;
  sendMsg: (event: string, payload?: Record<string, unknown>) => void;
  t: (key: string) => string;
  onInitialLoaded?: () => void;
  onBeforePrependOlder?: () => number;
  onAfterPrependOlder?: (prevScrollHeight: number) => void;
}

/** Đọc kích thước trang hiển thị của widget từ khối `history` (mặc định 30, kẹp trong [5, 200]). */
export function resolveWidgetHistoryPageSize(rawHistoryConfig: unknown): number {
  if (!rawHistoryConfig || typeof rawHistoryConfig !== 'object') {
    return WIDGET_HISTORY_DEFAULT_PAGE_SIZE;
  }
  const obj = rawHistoryConfig as Record<string, unknown>;
  const raw = 'widgetPageSize' in obj ? obj.widgetPageSize : obj.widget_page_size;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return WIDGET_HISTORY_DEFAULT_PAGE_SIZE;
  }
  const rounded = Math.trunc(raw);
  return Math.min(Math.max(rounded, WIDGET_HISTORY_MIN_PAGE_SIZE), WIDGET_HISTORY_MAX_PAGE_SIZE);
}

/** Chuyển tin nhắn trả về từ `memory:get_conversation` sang cấu trúc hiển thị fail-closed của widget. */
export function mapStoredMessagesToWidgetMessages(
  stored: readonly ConversationMessage[] | undefined,
  lockedPlaceholder: string,
): WidgetChatMessage[] {
  if (!Array.isArray(stored) || stored.length === 0) {
    return [];
  }
  const out: WidgetChatMessage[] = [];
  for (const entry of stored) {
    if (!entry || (entry.role !== 'user' && entry.role !== 'assistant')) continue;
    const locked = Boolean(entry.locked);
    // Lõi lưu nguyên câu trả lời, kể cả thẻ điều khiển nhân vật như `[neutral]`.
    const content = isSafeDisplayText(entry.content, locked);
    const safeText = locked
      ? lockedPlaceholder
      : (entry.role === 'assistant' ? stripAvatarControlTags(content) : content).trim();
    if (!safeText) continue;
    const seq = typeof entry.seq === 'number' && Number.isFinite(entry.seq) ? entry.seq : undefined;
    const id =
      typeof entry.messageId === 'string' && entry.messageId.trim()
        ? entry.messageId.trim()
        : `hist-${seq ?? out.length}`;
    out.push({
      id,
      role: entry.role,
      text: safeText,
      seq,
      persisted: true,
      locked,
    });
  }
  return out;
}

/** Ghép lịch sử nạp lần đầu vào `messages` mà không làm mất tin người dùng vừa gửi trong lúc chờ IPC. */
export function mergeInitialHistoryMessages(
  currentMessages: readonly WidgetChatMessage[],
  incoming: readonly WidgetChatMessage[],
): WidgetChatMessage[] {
  if (incoming.length === 0) {
    return [...currentMessages];
  }
  const seen = new Set(incoming.map((m) => m.id));
  const liveTail = currentMessages.filter((m) => m.id !== 'init-welcome' && !seen.has(m.id));
  return [...incoming, ...liveTail];
}

/** Chèn trang tin cũ hơn lên đầu danh sách hiện tại, loại trùng `id` và bỏ lời chào `init-welcome`. */
export function prependOlderHistoryMessages(
  currentMessages: readonly WidgetChatMessage[],
  older: readonly WidgetChatMessage[],
): { merged: WidgetChatMessage[]; addedCount: number } {
  const existing = currentMessages.filter((m) => m.id !== 'init-welcome');
  const existingIds = new Set(existing.map((m) => m.id));
  const freshOlder = older.filter((m) => !existingIds.has(m.id));
  return {
    merged: [...freshOlder, ...existing],
    addedCount: freshOlder.length,
  };
}

type PendingHistoryMode = 'idle' | 'initial-list' | 'initial-detail' | 'older-detail';

export function useWidgetHistory(options: UseWidgetHistoryOptions) {
  const { messages, sendMsg, t } = options;

  const historyEnabled = ref<boolean>(DEFAULT_HISTORY_ENABLED);
  const pageSize = ref<number>(WIDGET_HISTORY_DEFAULT_PAGE_SIZE);
  const visibleLimit = ref<number>(WIDGET_HISTORY_DEFAULT_PAGE_SIZE);
  const activeConversationId = ref<string | null>(null);
  const hasMoreInDb = ref<boolean>(false);
  const isLoadingHistory = ref<boolean>(false);
  const isLoadingOlderHistory = ref<boolean>(false);

  let pendingMode: PendingHistoryMode = 'idle';
  let hasLoadedInitialForSession = false;

  const oldestLoadedSeq = computed<number | null>(() => {
    let minSeq: number | null = null;
    for (const msg of messages.value) {
      if (typeof msg.seq === 'number' && Number.isFinite(msg.seq)) {
        if (minSeq === null || msg.seq < minSeq) {
          minSeq = msg.seq;
        }
      }
    }
    return minSeq;
  });

  const visibleMessages = computed<WidgetChatMessage[]>(() => {
    const all = messages.value;
    if (all.length <= visibleLimit.value) return all;
    return all.slice(all.length - visibleLimit.value);
  });

  const hasOlderInMemory = computed<boolean>(() => messages.value.length > visibleLimit.value);

  const canLoadOlderMessages = computed<boolean>(
    () =>
      hasOlderInMemory.value ||
      (historyEnabled.value &&
        hasMoreInDb.value &&
        activeConversationId.value !== null &&
        oldestLoadedSeq.value !== null),
  );

  const hasConversationMessages = computed<boolean>(() =>
    messages.value.some((msg) => msg.id !== 'init-welcome'),
  );

  const requestInitialLoad = () => {
    if (!historyEnabled.value) return;
    pendingMode = 'initial-list';
    isLoadingHistory.value = true;
    sendMsg('memory:list_conversations', { limit: 1, channel: 'widget' });
  };

  const applyHistoryConfig = (rawConfig: unknown) => {
    const rawHistory = (rawConfig as Record<string, unknown> | null | undefined)?.history;
    const cfg = normalizeHistoryConfig(rawHistory);
    const nextPageSize = resolveWidgetHistoryPageSize(rawHistory);

    pageSize.value = nextPageSize;
    if (!hasLoadedInitialForSession) {
      visibleLimit.value = nextPageSize;
    } else if (visibleLimit.value < nextPageSize) {
      visibleLimit.value = nextPageSize;
    }

    const wasEnabled = historyEnabled.value;
    historyEnabled.value = cfg.enabled;
    if (!cfg.enabled) {
      pendingMode = 'idle';
      isLoadingHistory.value = false;
      isLoadingOlderHistory.value = false;
      hasMoreInDb.value = false;
      activeConversationId.value = null;
      hasLoadedInitialForSession = false;
      return;
    }

    if (!hasLoadedInitialForSession || !wasEnabled) {
      hasLoadedInitialForSession = true;
      requestInitialLoad();
    }
  };

  const loadOlderMessages = () => {
    if (isLoadingOlderHistory.value) return;
    if (hasOlderInMemory.value) {
      const prevHeight = options.onBeforePrependOlder?.() ?? 0;
      visibleLimit.value += pageSize.value;
      options.onAfterPrependOlder?.(prevHeight);
      return;
    }
    if (
      !historyEnabled.value ||
      !hasMoreInDb.value ||
      !activeConversationId.value ||
      oldestLoadedSeq.value === null
    ) {
      return;
    }
    pendingMode = 'older-detail';
    isLoadingOlderHistory.value = true;
    sendMsg('memory:get_conversation', {
      conversationId: activeConversationId.value,
      limit: pageSize.value,
      beforeSeq: oldestLoadedSeq.value,
    });
  };

  const startNewConversation = (createInDb: boolean) => {
    pendingMode = 'idle';
    isLoadingHistory.value = false;
    isLoadingOlderHistory.value = false;
    hasMoreInDb.value = false;
    activeConversationId.value = null;
    visibleLimit.value = pageSize.value;
    hasLoadedInitialForSession = true;
    if (createInDb && historyEnabled.value) {
      sendMsg('memory:create_conversation', { channel: 'widget' });
    }
  };

  const resetForReconnect = () => {
    pendingMode = 'idle';
    isLoadingHistory.value = false;
    isLoadingOlderHistory.value = false;
  };

  const handleGatewayEvent = (event: string, payload: unknown): boolean => {
    if (event === 'memory:list_conversations_response') {
      if (pendingMode !== 'initial-list' || !historyEnabled.value) return true;
      const page = payload as ConversationPage | null | undefined;
      const first = Array.isArray(page?.conversations) ? page.conversations[0] : undefined;
      const convId =
        first && typeof first.conversationId === 'string' ? first.conversationId.trim() : '';
      if (!convId) {
        pendingMode = 'idle';
        isLoadingHistory.value = false;
        hasMoreInDb.value = false;
        activeConversationId.value = null;
        return true;
      }
      activeConversationId.value = convId;
      pendingMode = 'initial-detail';
      sendMsg('memory:get_conversation', {
        conversationId: convId,
        limit: pageSize.value,
      });
      return true;
    }

    if (event === 'memory:get_conversation_response') {
      if ((pendingMode !== 'initial-detail' && pendingMode !== 'older-detail') || !historyEnabled.value) {
        return true;
      }
      const mode = pendingMode;
      pendingMode = 'idle';
      isLoadingHistory.value = false;
      isLoadingOlderHistory.value = false;

      const detail = payload as ConversationDetail | null | undefined;
      const mapped = mapStoredMessagesToWidgetMessages(detail?.messages, t('hist_message_locked'));
      hasMoreInDb.value = Boolean(detail?.hasMore);

      if (mode === 'initial-detail') {
        if (mapped.length > 0) {
          messages.value = mergeInitialHistoryMessages(messages.value, mapped);
          visibleLimit.value = Math.max(visibleLimit.value, mapped.length);
          triggerRef(messages);
          options.onInitialLoaded?.();
        }
      } else if (mapped.length > 0) {
        const prevHeight = options.onBeforePrependOlder?.() ?? 0;
        const { merged, addedCount } = prependOlderHistoryMessages(messages.value, mapped);
        messages.value = merged;
        visibleLimit.value = Math.max(visibleLimit.value + addedCount, merged.length);
        triggerRef(messages);
        options.onAfterPrependOlder?.(prevHeight);
      }
      return true;
    }

    if (event === 'memory:create_conversation_response') {
      if (!historyEnabled.value) return true;
      const convId = (payload as { conversationId?: unknown } | null | undefined)?.conversationId;
      if (typeof convId === 'string' && convId.trim()) {
        activeConversationId.value = convId.trim();
      }
      return true;
    }

    if (
      event === 'memory:list_conversations_error' ||
      event === 'memory:get_conversation_error' ||
      event === 'memory:create_conversation_error'
    ) {
      pendingMode = 'idle';
      isLoadingHistory.value = false;
      isLoadingOlderHistory.value = false;
      return true;
    }

    return false;
  };

  return {
    historyEnabled,
    pageSize,
    visibleLimit,
    activeConversationId,
    hasMoreInDb,
    isLoadingHistory,
    isLoadingOlderHistory,
    oldestLoadedSeq,
    visibleMessages,
    hasOlderInMemory,
    canLoadOlderMessages,
    hasConversationMessages,
    applyHistoryConfig,
    requestInitialLoad,
    loadOlderMessages,
    startNewConversation,
    resetForReconnect,
    handleGatewayEvent,
  };
}
