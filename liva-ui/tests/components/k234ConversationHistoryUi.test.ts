import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import type {
  ConversationDeletionReport,
  ConversationDetail,
  ConversationPage,
  ExportOutput,
  HistoryRetentionSweepReport,
} from '../../src/composables/useConversationHistory';

const isConnectedRef = ref(true);
const currentLangRef = ref('vi-VN');
const configDataRef = ref<Record<string, unknown>>({});
const memoryDataRef = ref({
  l0: [],
  l0_5: '',
  facts: [],
  events: [],
  vectors: [],
});

const sendMsgMock = vi.fn();
const sendMsgAsyncMock = vi.fn();
const updateConfigMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => ({
    isConnected: isConnectedRef,
    configData: configDataRef,
    memoryData: memoryDataRef,
    observationConsent: ref({ granted: false, active: false, updatedAt: null }),
    sendMsg: sendMsgMock,
    sendMsgAsync: (...args: unknown[]) => sendMsgAsyncMock(...args),
    updateConfig: (...args: unknown[]) => updateConfigMock(...args),
    onMemoryUpdated: vi.fn(),
    offMemoryUpdated: vi.fn(),
    onMemoryResetResult: vi.fn(),
    offMemoryResetResult: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useI18n', async () => {
  const actual = await vi.importActual<typeof import('../../src/composables/useI18n')>(
    '../../src/composables/useI18n',
  );
  return {
    useI18n: (langOverride?: () => string) => {
      const i18n = actual.useI18n(langOverride ?? (() => currentLangRef.value));
      return {
        ...i18n,
        currentLang: langOverride ? ref(langOverride()) : currentLangRef,
      };
    },
  };
});

vi.mock('../../src/composables/useToast', () => ({
  useToast: () => ({
    success: toastSuccessMock,
    error: toastErrorMock,
    info: vi.fn(),
  }),
}));

vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import MemoryViewer from '../../src/components/dashboard/MemoryViewer.vue';
import ConversationHistoryTab from '../../src/components/dashboard/memory/ConversationHistoryTab.vue';
import HistorySettingsCard from '../../src/components/dashboard/memory/HistorySettingsCard.vue';

const SAMPLE_PAGE_1: ConversationPage = {
  conversations: [
    {
      conversationId: 'conv-alpha',
      channel: 'widget',
      title: 'Lên kế hoạch cốc Lyra',
      titleLocked: false,
      messageCount: 4,
      createdAtMs: 1734150000000,
      updatedAtMs: 1734153600000,
      pinned: false,
    },
    {
      conversationId: 'conv-locked',
      channel: 'voice',
      title: 'v2:MUST_NOT_APPEAR_RAW_CIPHERTEXT',
      titleLocked: true,
      messageCount: 2,
      createdAtMs: 1734140000000,
      updatedAtMs: 1734143600000,
      pinned: true,
    },
  ],
  hasMore: true,
  nextCursorMs: 1734143600000,
  encryptionStatus: 'custom_key',
};

const SAMPLE_DETAIL_ALPHA: ConversationDetail = {
  conversation: SAMPLE_PAGE_1.conversations[0],
  messages: [
    {
      messageId: 'm-2',
      conversationId: 'conv-alpha',
      seq: 2,
      role: 'user',
      content: 'Hôm nay làm xong phần lịch sử chưa?',
      locked: false,
      createdAtMs: 1734153000000,
    },
    {
      messageId: 'm-3',
      conversationId: 'conv-alpha',
      seq: 3,
      role: 'assistant',
      content: 'Đã xong phần lõi IPC, giờ nối giao diện Dashboard.',
      locked: false,
      modelId: 'gemma-4-E4B-it.gguf',
      createdAtMs: 1734153600000,
    },
    {
      messageId: 'm-4',
      conversationId: 'conv-alpha',
      seq: 4,
      role: 'user',
      content: 'v2:SECRET_CIPHERTEXT_MUST_BE_HIDDEN',
      locked: true,
      createdAtMs: 1734153650000,
    },
  ],
  hasMore: true,
  lockedCount: 1,
};

const SAMPLE_DELETE_DRY_RUN: ConversationDeletionReport = {
  request_id: 'req-dry-1',
  scope_hash: 'sha256-abc',
  dry_run: true,
  counts: {
    events: 2,
    vectors_meta: 3,
    vec_idx: 3,
    vectors_fts: 3,
    checkpoints: 1,
    dlq: 0,
    facts: 2,
    fact_backups: 0,
    conversations: 1,
    conversation_messages: 4,
    facts_user_edited_preserved: 1,
  },
  wal_truncated: false,
};

const SAMPLE_DELETE_REAL: ConversationDeletionReport = {
  ...SAMPLE_DELETE_DRY_RUN,
  request_id: 'req-real-1',
  dry_run: false,
  wal_truncated: false,
};

describe('K234 — Giao diện Lịch sử hội thoại, Xoá 2 bước & Xuất dữ liệu cá nhân', () => {
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let anchorClickSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    isConnectedRef.value = true;
    currentLangRef.value = 'vi-VN';
    configDataRef.value = {
      history: { enabled: true, retentionDays: 90 },
    };
    createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-k234');
    revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('MemoryViewer mở tab Lịch sử, nạp danh sách, xem chi tiết, ẩn fail-closed ciphertext và tải tin cũ hơn', async () => {
    sendMsgAsyncMock.mockImplementation(async (cmd: string, payload: Record<string, unknown>) => {
      if (cmd === 'memory:list_conversations') {
        if (payload.beforeUpdatedAtMs === 1734143600000) {
          return {
            conversations: [
              {
                conversationId: 'conv-older',
                channel: 'dashboard',
                title: 'Hội thoại cũ hơn',
                titleLocked: false,
                messageCount: 1,
                createdAtMs: 1734100000000,
                updatedAtMs: 1734100500000,
                pinned: false,
              },
            ],
            hasMore: false,
            nextCursorMs: null,
          };
        }
        return SAMPLE_PAGE_1;
      }
      if (cmd === 'memory:get_conversation') {
        if (payload.beforeSeq === 2) {
          return {
            conversation: SAMPLE_PAGE_1.conversations[0],
            messages: [
              {
                messageId: 'm-1',
                conversationId: 'conv-alpha',
                seq: 1,
                role: 'user',
                content: 'Tin nhắn đầu tiên cũ hơn',
                locked: false,
                createdAtMs: 1734150000000,
              },
            ],
            hasMore: false,
            lockedCount: 0,
          };
        }
        return SAMPLE_DETAIL_ALPHA;
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(MemoryViewer);
    await wrapper.get('[data-testid="mem-tab-history"]').trigger('click');
    await flushPromises();

    // Danh sách 2 hội thoại; tiêu đề bị khoá tuyệt đối không lộ chuỗi v2:
    expect(wrapper.find('[data-testid="conversation-history-tab"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('Lên kế hoạch cốc Lyra');
    expect(wrapper.text()).not.toContain('v2:MUST_NOT_APPEAR_RAW_CIPHERTEXT');
    expect(wrapper.text()).toContain('Tiêu đề đang khoá');

    // Tải thêm trang 2 danh sách
    await wrapper.get('[data-testid="history-load-more-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Hội thoại cũ hơn');

    // Mở chi tiết hội thoại conv-alpha
    await wrapper.get('[data-testid="history-item-conv-alpha"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="history-detail-title"]').text()).toBe('Lên kế hoạch cốc Lyra');
    expect(wrapper.get('[data-testid="history-detail-locked-banner"]').text()).toContain('1 tin nhắn');
    expect(wrapper.text()).toContain('Hôm nay làm xong phần lịch sử chưa?');
    expect(wrapper.text()).toContain('gemma-4-E4B-it.gguf');
    expect(wrapper.text()).not.toContain('v2:SECRET_CIPHERTEXT_MUST_BE_HIDDEN');
    expect(wrapper.get('[data-testid="history-msg-locked"]').text()).toContain('Tin nhắn đang khoá');

    // Tải tin cũ hơn (beforeSeq: 2)
    await wrapper.get('[data-testid="history-load-older-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:get_conversation', {
      conversationId: 'conv-alpha',
      limit: 50,
      beforeSeq: 2,
    });
    expect(wrapper.text()).toContain('Tin nhắn đầu tiên cũ hơn');
  });

  it('xoá hội thoại 2 bước bắt buộc dryRun=true, hiện số lượng thật, giữ nguyên khi Huỷ, báo WAL khi wal_truncated=false và không xoá giả khi lõi lỗi', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    let failRealDelete = false;

    sendMsgAsyncMock.mockImplementation(async (cmd: string, payload: Record<string, unknown>) => {
      if (cmd === 'memory:list_conversations') return SAMPLE_PAGE_1;
      if (cmd === 'memory:get_conversation') return SAMPLE_DETAIL_ALPHA;
      if (cmd === 'memory:delete_conversation') {
        if (payload.dryRun === true) return SAMPLE_DELETE_DRY_RUN;
        if (failRealDelete) throw new Error('SQLite busy');
        return SAMPLE_DELETE_REAL;
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(ConversationHistoryTab, {
      props: { currentLang: 'vi-VN', isConnected: true },
    });
    await flushPromises();
    await wrapper.get('[data-testid="history-item-conv-alpha"]').trigger('click');
    await flushPromises();

    // Bước 1: bấm Xoá -> gọi dryRun: true, KHÔNG dùng window.confirm
    await wrapper.get('[data-testid="history-delete-btn"]').trigger('click');
    await flushPromises();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:delete_conversation', {
      conversationId: 'conv-alpha',
      dryRun: true,
    });
    expect(sendMsgAsyncMock).not.toHaveBeenCalledWith('memory:delete_conversation', {
      conversationId: 'conv-alpha',
      dryRun: false,
    });
    expect(wrapper.get('[data-testid="history-delete-preview-counts"]').text()).toContain('4');
    expect(wrapper.get('[data-testid="history-delete-preserved-note"]').text()).toContain('1');

    // Bấm Huỷ -> đóng modal, không gửi dryRun: false
    await wrapper.get('[data-testid="history-delete-cancel-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="history-delete-modal"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="history-item-conv-alpha"]').exists()).toBe(true);

    // Thử lỗi ở bước dryRun: false -> báo lỗi, KHÔNG xoá giả khỏi danh sách
    failRealDelete = true;
    await wrapper.get('[data-testid="history-delete-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="history-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="history-delete-modal-error"]').text()).toContain('SQLite busy');
    expect(wrapper.find('[data-testid="history-item-conv-alpha"]').exists()).toBe(true);

    // Xác nhận thành công -> gửi dryRun: false, gỡ khỏi danh sách, phát mutated & hiện cảnh báo WAL
    failRealDelete = false;
    await wrapper.get('[data-testid="history-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:delete_conversation', {
      conversationId: 'conv-alpha',
      dryRun: false,
    });
    expect(wrapper.find('[data-testid="history-item-conv-alpha"]').exists()).toBe(false);
    expect(wrapper.emitted('mutated')).toHaveLength(1);
    expect(wrapper.get('[data-testid="history-action-notice"]').text()).toContain('4 tin nhắn');
    expect(wrapper.get('[data-testid="history-action-warning"]').text()).toContain('WAL');
  });

  it('ghim/bỏ ghim và xuất dữ liệu JSON/Markdown (single & all) có kiểm tra skippedLocked và lỗi', async () => {
    const mockExportSingle: ExportOutput = {
      schemaVersion: 1,
      exportedAtIso: '2026-12-14T05:45:00Z',
      format: 'markdown',
      filenameSuggested: 'liva-export-conv-alpha.md',
      stats: { conversations: 1, messages: 3, facts: 0, skippedLocked: 1 },
      content: '# Lên kế hoạch cốc Lyra\n',
    };
    const mockExportAll: ExportOutput = {
      schemaVersion: 1,
      exportedAtIso: '2026-12-14T05:46:00Z',
      format: 'json',
      filenameSuggested: 'liva-export-all.json',
      stats: { conversations: 2, messages: 5, facts: 7, skippedLocked: 0 },
      content: '{"schemaVersion":1}',
    };

    sendMsgAsyncMock.mockImplementation(async (cmd: string, payload: Record<string, unknown>) => {
      if (cmd === 'memory:list_conversations') {
        return { ...SAMPLE_PAGE_1, encryptionStatus: 'default_key' };
      }
      if (cmd === 'memory:get_conversation') return SAMPLE_DETAIL_ALPHA;
      if (cmd === 'memory:set_conversation_pinned') {
        return { conversationId: payload.conversationId, pinned: payload.pinned, updated: true };
      }
      if (cmd === 'memory:export_data') {
        if (payload.scope === 'single' && payload.format === 'json') {
          throw new Error('Disk export denied');
        }
        return payload.scope === 'single' ? mockExportSingle : mockExportAll;
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(ConversationHistoryTab, {
      props: { currentLang: 'en-US', isConnected: true },
    });
    await flushPromises();

    // Cảnh báo trung thực khi lõi báo default_key + ngôn ngữ en-US
    expect(wrapper.get('[data-testid="history-default-key-warning"]').text()).toContain(
      'fallback development key',
    );

    await wrapper.get('[data-testid="history-item-conv-alpha"]').trigger('click');
    await flushPromises();

    // Ghim hội thoại
    await wrapper.get('[data-testid="history-pin-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:set_conversation_pinned', {
      conversationId: 'conv-alpha',
      pinned: true,
    });
    expect(wrapper.get('[data-testid="history-pin-btn"]').text()).toBe('Unpin');

    // Xuất đơn lẻ Markdown (có 1 mục khoá bị bỏ qua)
    await wrapper.get('[data-testid="history-export-single-md-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:export_data', {
      scope: 'single',
      format: 'markdown',
      conversationId: 'conv-alpha',
      includeFacts: false,
    });
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="history-action-warning"]').text()).toContain('1 locked item');

    // Xuất đơn lẻ JSON gặp lỗi -> báo lỗi rõ ràng
    await wrapper.get('[data-testid="history-export-single-json-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="history-action-error"]').text()).toContain('Disk export denied');

    // Xuất toàn bộ JSON kèm facts
    await wrapper.get('[data-testid="history-export-all-json-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:export_data', {
      scope: 'all',
      format: 'json',
      includeFacts: true,
    });
    expect(wrapper.get('[data-testid="history-action-notice"]').text()).toContain('liva-export-all.json');
  });

  it('lọc theo từ khoá tiêu đề và theo kênh gọi lại memory:list_conversations, hỗ trợ trạng thái rỗng', async () => {
    sendMsgAsyncMock.mockImplementation(async (cmd: string, payload: Record<string, unknown>) => {
      if (cmd === 'memory:list_conversations') {
        if (payload.channel === 'telegram') {
          return { conversations: [], hasMore: false, nextCursorMs: null };
        }
        return SAMPLE_PAGE_1;
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(ConversationHistoryTab, {
      props: { currentLang: 'vi-VN', isConnected: true },
    });
    await flushPromises();

    await wrapper.get('[data-testid="history-search-input"]').setValue('cốc Lyra');
    expect(wrapper.findAll('.history-item')).toHaveLength(1);

    await wrapper.get('[data-testid="history-search-input"]').setValue('');
    await wrapper.get('[data-testid="history-channel-filter"]').setValue('telegram');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:list_conversations', {
      limit: 30,
      channel: 'telegram',
    });
    expect(wrapper.get('[data-testid="history-empty-state"]').text()).toContain('đang được hoàn thiện');
  });

  it('HistorySettingsCard lưu/rollback history.*, dọn quá hạn 2 bước và xuất toàn bộ JSON/Markdown (VI & EN)', async () => {
    const sweepDry: HistoryRetentionSweepReport = {
      scopeHash: 'h-1',
      cutoffMs: 1700000000000,
      batchLimit: 25,
      dryRun: true,
      candidates: ['conv-old-1', 'conv-old-2'],
      deletedConversations: 0,
      deletedMessages: 0,
      skippedPinned: 1,
      hasMore: false,
      walTruncated: false,
    };
    const sweepReal: HistoryRetentionSweepReport = {
      ...sweepDry,
      dryRun: false,
      deletedConversations: 2,
      deletedMessages: 9,
      walTruncated: true,
    };
    const exportRes: ExportOutput = {
      schemaVersion: 1,
      exportedAtIso: '2026-12-14T05:50:00Z',
      format: 'markdown',
      filenameSuggested: 'liva-all.md',
      stats: { conversations: 3, messages: 12, facts: 4, skippedLocked: 0 },
      content: '# All\n',
    };

    updateConfigMock.mockResolvedValue({ success: true });
    sendMsgAsyncMock.mockImplementation(async (cmd: string, payload: Record<string, unknown>) => {
      if (cmd === 'memory:sweep_history_retention') {
        return payload.dryRun ? sweepDry : sweepReal;
      }
      if (cmd === 'memory:export_data') return exportRes;
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(HistorySettingsCard);
    await nextTick();

    // Dòng chú thích mã hoá nói đúng DPAPI / LIVA_ENCRYPTION_KEY (QD-K46-0712), không nói "khoá mặc định"
    const caption = wrapper.get('[data-testid="history-encryption-caption"]').text();
    expect(caption).toContain('DPAPI');
    expect(caption).not.toContain('khoá mặc định');

    // Đổi retentionDays sang 30 ngày -> updateConfig
    await wrapper.get('[data-testid="history-retention-select"]').setValue('30');
    await flushPromises();
    expect(updateConfigMock).toHaveBeenCalledWith({
      history: { enabled: true, retentionDays: 30 },
    });

    // Lỗi khi tắt history.enabled -> rollback checkbox về true
    updateConfigMock.mockRejectedValueOnce(new Error('write denied'));
    await wrapper.get('[data-testid="history-enabled-toggle"]').setValue(false);
    await flushPromises();
    expect((wrapper.get('[data-testid="history-enabled-toggle"]').element as HTMLInputElement).checked).toBe(
      true,
    );
    expect(toastErrorMock).toHaveBeenCalled();

    // Dọn quá hạn 2 bước: dryRun: true -> xác nhận dryRun: false
    await wrapper.get('[data-testid="history-sweep-preview-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenCalledWith('memory:sweep_history_retention', {
      maxAgeDays: 30,
      batchLimit: 25,
      dryRun: true,
    });
    expect(wrapper.get('[data-testid="history-sweep-confirm-box"]').text()).toContain('2 hội thoại');
    await wrapper.get('[data-testid="history-sweep-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:sweep_history_retention', {
      maxAgeDays: 30,
      batchLimit: 25,
      dryRun: false,
    });
    expect(wrapper.get('[data-testid="history-sweep-notice"]').text()).toContain('9 tin nhắn');

    // Đổi sang 'never' -> lưu retentionDays: null và vô hiệu hoá nút dọn
    await wrapper.get('[data-testid="history-retention-select"]').setValue('never');
    await flushPromises();
    expect(updateConfigMock).toHaveBeenLastCalledWith({
      history: { enabled: true, retentionDays: null },
    });
    expect(
      (wrapper.get('[data-testid="history-sweep-preview-btn"]').element as HTMLButtonElement).disabled,
    ).toBe(true);

    // Xuất toàn bộ định dạng Markdown bỏ facts
    await wrapper.get('[data-testid="settings-export-format-select"]').setValue('markdown');
    await wrapper.get('[data-testid="settings-export-include-facts"]').setValue(false);
    await wrapper.get('[data-testid="settings-export-all-btn"]').trigger('click');
    await flushPromises();
    expect(sendMsgAsyncMock).toHaveBeenLastCalledWith('memory:export_data', {
      scope: 'all',
      format: 'markdown',
      includeFacts: false,
    });
    expect(wrapper.get('[data-testid="settings-export-notice"]').text()).toContain('liva-all.md');
    expect(toastSuccessMock).toHaveBeenCalled();
  });

  it('LD12-16: selectConversation bỏ phản hồi cũ đến muộn không ghi đè hội thoại mới chọn', async () => {
    const DETAIL_LOCKED: ConversationDetail = {
      conversation: SAMPLE_PAGE_1.conversations[1],
      messages: [
        {
          messageId: 'm-locked-1',
          conversationId: 'conv-locked',
          seq: 1,
          role: 'user',
          content: 'Nội dung hội thoại thứ hai',
          locked: false,
          createdAtMs: 1734154000000,
        },
      ],
      hasMore: false,
      lockedCount: 0,
    };

    let resolveFirst!: (val: ConversationDetail) => void;
    let resolveSecond!: (val: ConversationDetail) => void;
    let callCount = 0;

    sendMsgAsyncMock.mockImplementation((cmd: string) => {
      if (cmd === 'memory:list_conversations') return Promise.resolve(SAMPLE_PAGE_1);
      if (cmd === 'memory:get_conversation') {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<ConversationDetail>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise<ConversationDetail>((resolve) => {
          resolveSecond = resolve;
        });
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const wrapper = mount(ConversationHistoryTab, {
      props: { currentLang: 'vi-VN', isConnected: true },
    });
    await flushPromises();

    // Bấm chọn conv-alpha trước, rồi bấm ngay conv-locked trước khi lời gọi đầu xong
    await wrapper.get('[data-testid="history-item-conv-alpha"]').trigger('click');
    await wrapper.get('[data-testid="history-item-conv-locked"]').trigger('click');

    // Phản hồi 2 (conv-locked) về trước, phản hồi 1 (conv-alpha) về muộn sau
    resolveSecond(DETAIL_LOCKED);
    await flushPromises();
    expect(wrapper.text()).toContain('Nội dung hội thoại thứ hai');

    resolveFirst(SAMPLE_DETAIL_ALPHA);
    await flushPromises();

    // Không được bị phản hồi cũ (conv-alpha) ghi đè
    expect(wrapper.text()).toContain('Nội dung hội thoại thứ hai');
    expect(wrapper.text()).not.toContain('Hôm nay làm xong phần lịch sử chưa?');
    wrapper.unmount();
  });
});
