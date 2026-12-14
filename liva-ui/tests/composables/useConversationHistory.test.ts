import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMsgAsyncMock = vi.fn();
let gatewayImpl: Record<string, unknown> = {
  sendMsgAsync: (...args: unknown[]) => sendMsgAsyncMock(...args),
};

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => gatewayImpl,
}));

import {
  DEFAULT_HISTORY_ENABLED,
  DEFAULT_HISTORY_RETENTION_DAYS,
  downloadExportedFile,
  isSafeDisplayText,
  normalizeHistoryConfig,
  sanitizeExportFilename,
  useConversationHistory,
} from '../../src/composables/useConversationHistory';

describe('useConversationHistory — thuần helper & hợp đồng IPC (K234)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gatewayImpl = {
      sendMsgAsync: (...args: unknown[]) => sendMsgAsyncMock(...args),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizeHistoryConfig chuẩn hoá cả camelCase, snake_case, null và giá trị không hợp lệ', () => {
    expect(normalizeHistoryConfig(undefined)).toEqual({
      enabled: DEFAULT_HISTORY_ENABLED,
      retentionDays: DEFAULT_HISTORY_RETENTION_DAYS,
    });
    expect(normalizeHistoryConfig({ enabled: false, retentionDays: null })).toEqual({
      enabled: false,
      retentionDays: null,
    });
    expect(normalizeHistoryConfig({ enabled: true, retention_days: 30 })).toEqual({
      enabled: true,
      retentionDays: 30,
    });
    // Giá trị ngoài biên [1..36500] hoặc không phải số nguyên quay về mặc định 90
    expect(normalizeHistoryConfig({ enabled: 'yes', retentionDays: 0 })).toEqual({
      enabled: true,
      retentionDays: 90,
    });
    expect(normalizeHistoryConfig({ enabled: true, retentionDays: 99999 })).toEqual({
      enabled: true,
      retentionDays: 90,
    });
  });

  it('isSafeDisplayText fail-closed khi bản ghi locked (không trả ciphertext)', () => {
    expect(isSafeDisplayText('v2:salt:iv:tag:ct', true)).toBe('');
    expect(isSafeDisplayText('Xin chào Lyra', false)).toBe('Xin chào Lyra');
    expect(isSafeDisplayText(null, false)).toBe('');
  });

  it('sanitizeExportFilename loại bỏ path traversal và đặt đuôi dự phòng đúng định dạng', () => {
    expect(sanitizeExportFilename('liva-export-20261214.json', 'json')).toBe(
      'liva-export-20261214.json',
    );
    expect(sanitizeExportFilename('../../etc/passwd', 'markdown')).toBe('passwd');
    expect(sanitizeExportFilename('..\\..\\secret\\export?.md', 'markdown')).toBe('export_.md');
    expect(sanitizeExportFilename('..', 'markdown')).toBe('liva-export.md');
    expect(sanitizeExportFilename('', 'json')).toBe('liva-export.json');
  });

  it('downloadExportedFile tạo Blob đúng MIME, kích hoạt tải xuống và luôn thu hồi ObjectURL', () => {
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-export-url');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const name = downloadExportedFile({
      schemaVersion: 1,
      exportedAtIso: '2026-12-14T05:40:00Z',
      format: 'markdown',
      filenameSuggested: '../liva-export-conv1.md',
      stats: { conversations: 1, messages: 2, facts: 0, skippedLocked: 0 },
      content: '# Hội thoại\n',
    });

    expect(name).toBe('liva-export-conv1.md');
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    const blobArg = createObjectUrlSpy.mock.calls[0][0] as Blob;
    expect(blobArg.type).toContain('text/markdown');
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-export-url');
  });

  it('gửi đúng tên lệnh và payload cho 7 lệnh lịch sử/xoá/xuất và mặc định dryRun=true', async () => {
    sendMsgAsyncMock.mockResolvedValue({ ok: true });
    const api = useConversationHistory();

    await api.listConversations({ limit: 20, beforeUpdatedAtMs: 1700000000000, channel: 'widget' });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:list_conversations', {
      limit: 20,
      beforeUpdatedAtMs: 1700000000000,
      channel: 'widget',
    });

    await api.listConversations({ channel: 'all' });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:list_conversations', {});

    await api.getConversation({ conversationId: 'conv-1', limit: 50, beforeSeq: 12 });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:get_conversation', {
      conversationId: 'conv-1',
      limit: 50,
      beforeSeq: 12,
    });

    await api.createConversation({ title: 'Nháp mới', channel: 'dashboard' });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:create_conversation', {
      title: 'Nháp mới',
      channel: 'dashboard',
    });

    await api.setConversationPinned('conv-1', true);
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:set_conversation_pinned', {
      conversationId: 'conv-1',
      pinned: true,
    });

    // Fail-safe: deleteConversation và sweepHistoryRetention mặc định dryRun = true
    await api.deleteConversation('conv-1');
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:delete_conversation', {
      conversationId: 'conv-1',
      dryRun: true,
    });

    await api.sweepHistoryRetention({ maxAgeDays: 90 });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:sweep_history_retention', {
      maxAgeDays: 90,
      batchLimit: 25,
      dryRun: true,
    });

    await api.exportPersonalData({
      scope: 'single',
      format: 'markdown',
      conversationId: 'conv-1',
      includeFacts: false,
    });
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:export_data', {
      scope: 'single',
      format: 'markdown',
      conversationId: 'conv-1',
      includeFacts: false,
    });
  });

  it('báo lỗi rõ ràng khi gateway không có sendMsgAsync thay vì im lặng thành công giả', async () => {
    gatewayImpl = {};
    const api = useConversationHistory();
    await expect(api.listConversations()).rejects.toThrow(/IPC channel is unavailable/);
  });
});
