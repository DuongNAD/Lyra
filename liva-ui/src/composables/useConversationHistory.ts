/**
 * useConversationHistory.ts — Hợp đồng IPC lịch sử hội thoại & xuất dữ liệu cá nhân (K234 / K59 PR 4)
 * ===================================================================================================
 * Khớp 1:1 với 6 lệnh lõi trong `liva-native-core/src/commands/memory.rs` (#230):
 *   - `memory:list_conversations`
 *   - `memory:get_conversation`
 *   - `memory:create_conversation`
 *   - `memory:set_conversation_pinned`
 *   - `memory:sweep_history_retention`
 *   - `memory:export_data`
 * và lệnh xoá 2 bước sẵn có `memory:delete_conversation` (`dryRun: true` mặc định).
 *
 * Lưu ý: ghi lượt chat tự động lúc đang trò chuyện thuộc `#231` (chờ `#41`); composable này phục vụ
 * xem, ghim, xoá, dọn và xuất dữ liệu sẵn có trên đĩa mà không chạm vùng `#41`.
 */

import { useGateway } from './useGateway';

export type ConversationChannel = 'widget' | 'voice' | 'dashboard' | 'telegram';
export type HistoryEncryptionStatus = 'custom_key' | 'default_key' | string;
export type ExportFormat = 'json' | 'markdown';
export type ExportScope = 'single' | 'all';

export interface HistoryConfig {
  enabled: boolean;
  retentionDays: number | null;
}

export interface ConversationSummary {
  conversationId: string;
  channel: string;
  title: string;
  titleLocked: boolean;
  messageCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  pinned: boolean;
}

export interface ConversationMessage {
  messageId: string;
  conversationId: string;
  seq: number;
  role: 'user' | 'assistant' | string;
  content: string;
  locked: boolean;
  sourceEventId?: string | null;
  modelId?: string | null;
  createdAtMs: number;
}

export interface ConversationPage {
  conversations: ConversationSummary[];
  hasMore: boolean;
  nextCursorMs: number | null;
  encryptionStatus?: HistoryEncryptionStatus;
}

export interface ConversationDetail {
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  hasMore: boolean;
  lockedCount: number;
}

export interface ConversationDeletionCounts {
  events: number;
  vectors_meta: number;
  vec_idx: number;
  vectors_fts: number;
  checkpoints: number;
  dlq: number;
  facts: number;
  fact_backups: number;
  l3_edges?: number;
  l3_nodes?: number;
  conversations?: number;
  conversation_messages?: number;
  fact_evidence?: number;
  facts_fts?: number;
  evidence_tombstoned?: number;
  facts_user_edited_preserved?: number;
}

export interface ConversationDeletionReport {
  request_id: string;
  scope_hash: string;
  dry_run: boolean;
  counts: ConversationDeletionCounts;
  wal_truncated: boolean;
}

export interface HistoryRetentionSweepReport {
  scopeHash: string;
  cutoffMs: number;
  batchLimit: number;
  dryRun: boolean;
  candidates: string[];
  deletedConversations: number;
  deletedMessages: number;
  skippedPinned: number;
  hasMore: boolean;
  walTruncated: boolean;
}

export interface ExportStats {
  conversations: number;
  messages: number;
  facts: number;
  skippedLocked: number;
}

export interface ExportOutput {
  schemaVersion: number;
  exportedAtIso: string;
  format: string;
  filenameSuggested: string;
  stats: ExportStats;
  content: string;
}

export interface ListConversationsParams {
  limit?: number;
  beforeUpdatedAtMs?: number;
  channel?: string;
}

export interface GetConversationParams {
  conversationId: string;
  limit?: number;
  beforeSeq?: number;
}

export interface ExportDataParams {
  scope: ExportScope;
  format?: ExportFormat;
  conversationId?: string;
  includeFacts?: boolean;
}

export interface SweepHistoryRetentionParams {
  maxAgeDays: number;
  batchLimit?: number;
  dryRun?: boolean;
}

export const DEFAULT_HISTORY_ENABLED = true;
export const DEFAULT_HISTORY_RETENTION_DAYS = 90;
export const ALLOWED_RETENTION_PRESETS: readonly (number | null)[] = [7, 30, 90, null];

/** Chuẩn hoá cấu hình `history` đọc từ `liva-config.json` (tương thích camelCase/snake_case). */
export function normalizeHistoryConfig(raw: unknown): HistoryConfig {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: DEFAULT_HISTORY_ENABLED,
      retentionDays: DEFAULT_HISTORY_RETENTION_DAYS,
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_HISTORY_ENABLED;
  const rawDays = 'retentionDays' in obj ? obj.retentionDays : obj.retention_days;
  let retentionDays: number | null = DEFAULT_HISTORY_RETENTION_DAYS;
  if (rawDays === null) {
    retentionDays = null;
  } else if (
    typeof rawDays === 'number' &&
    Number.isInteger(rawDays) &&
    rawDays >= 1 &&
    rawDays <= 36500
  ) {
    retentionDays = rawDays;
  }
  return { enabled, retentionDays };
}

/**
 * Kiểm tra fail-closed: chuỗi bắt đầu bằng `v2:` hoặc `v1:` có dạng ciphertext tuyệt đối không
 * được hiển thị trực tiếp ra giao diện khi bản ghi đã đánh dấu `locked`.
 */
export function isSafeDisplayText(content: string | undefined | null, locked: boolean): string {
  if (locked) return '';
  if (typeof content !== 'string') return '';
  return content;
}

/** Làm sạch tên tệp gợi ý từ lõi trước khi gán vào thuộc tính `<a download>`. */
export function sanitizeExportFilename(raw: string | undefined | null, format: string): string {
  const ext = format === 'markdown' ? 'md' : 'json';
  const fallback = `liva-export.${ext}`;
  if (typeof raw !== 'string') return fallback;
  const basename = raw.split(/[\\/]/).pop()?.trim() ?? '';
  const cleaned = basename.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

/**
 * Lưu nội dung UTF-8 trả về từ `memory:export_data` thành tệp cục bộ bằng Blob + `<a download>`.
 * Không mở quyền ghi đường dẫn đĩa tuỳ ý qua IPC Rust (`K46_PLAN.md` §4.4).
 */
export function downloadExportedFile(output: ExportOutput): string {
  const filename = sanitizeExportFilename(output.filenameSuggested, output.format);
  const mime =
    output.format === 'markdown'
      ? 'text/markdown;charset=utf-8'
      : 'application/json;charset=utf-8';
  const blob = new Blob([output.content], { type: mime });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    URL.revokeObjectURL(url);
  }
  return filename;
}

export function useConversationHistory() {
  const gateway = useGateway();

  const invokeIpc = async <T>(command: string, payload: Record<string, unknown>): Promise<T> => {
    if (typeof gateway.sendMsgAsync !== 'function') {
      throw new Error(`IPC channel is unavailable for '${command}'`);
    }
    return (await gateway.sendMsgAsync(command, payload)) as T;
  };

  const listConversations = async (
    params: ListConversationsParams = {},
  ): Promise<ConversationPage> => {
    const payload: Record<string, unknown> = {};
    if (typeof params.limit === 'number') payload.limit = params.limit;
    if (typeof params.beforeUpdatedAtMs === 'number') {
      payload.beforeUpdatedAtMs = params.beforeUpdatedAtMs;
    }
    if (params.channel && params.channel.trim() && params.channel !== 'all') {
      payload.channel = params.channel.trim();
    }
    return invokeIpc<ConversationPage>('memory:list_conversations', payload);
  };

  const getConversation = async (params: GetConversationParams): Promise<ConversationDetail> => {
    const payload: Record<string, unknown> = {
      conversationId: params.conversationId,
    };
    if (typeof params.limit === 'number') payload.limit = params.limit;
    if (typeof params.beforeSeq === 'number') payload.beforeSeq = params.beforeSeq;
    return invokeIpc<ConversationDetail>('memory:get_conversation', payload);
  };

  const createConversation = async (
    params: { title?: string; channel?: 'widget' | 'dashboard' | 'voice' } = {},
  ): Promise<{ conversationId: string; createdAtMs: number; channel: string; title: string }> => {
    const payload: Record<string, unknown> = {};
    if (params.title) payload.title = params.title;
    if (params.channel) payload.channel = params.channel;
    return invokeIpc('memory:create_conversation', payload);
  };

  const setConversationPinned = async (
    conversationId: string,
    pinned: boolean,
  ): Promise<{ conversationId: string; pinned: boolean; updated: boolean }> =>
    invokeIpc('memory:set_conversation_pinned', { conversationId, pinned });

  const deleteConversation = async (
    conversationId: string,
    dryRun = true,
  ): Promise<ConversationDeletionReport> =>
    invokeIpc<ConversationDeletionReport>('memory:delete_conversation', {
      conversationId,
      dryRun,
    });

  const sweepHistoryRetention = async (
    params: SweepHistoryRetentionParams,
  ): Promise<HistoryRetentionSweepReport> =>
    invokeIpc<HistoryRetentionSweepReport>('memory:sweep_history_retention', {
      maxAgeDays: params.maxAgeDays,
      batchLimit: params.batchLimit ?? 25,
      dryRun: params.dryRun ?? true,
    });

  const exportPersonalData = async (params: ExportDataParams): Promise<ExportOutput> => {
    const payload: Record<string, unknown> = {
      scope: params.scope,
    };
    if (params.format) payload.format = params.format;
    if (params.scope === 'single' && params.conversationId) {
      payload.conversationId = params.conversationId;
    }
    if (typeof params.includeFacts === 'boolean') {
      payload.includeFacts = params.includeFacts;
    }
    return invokeIpc<ExportOutput>('memory:export_data', payload);
  };

  return {
    listConversations,
    getConversation,
    createConversation,
    setConversationPinned,
    deleteConversation,
    sweepHistoryRetention,
    exportPersonalData,
  };
}
