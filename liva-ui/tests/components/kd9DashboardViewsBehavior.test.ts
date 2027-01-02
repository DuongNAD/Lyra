import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref, nextTick } from 'vue';
import type { MemoryFactItem } from '../../src/composables/useGateway';

const { toastMock, gatewayMock, setPreviewLanguageMock } = vi.hoisted(() => ({
  toastMock: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  setPreviewLanguageMock: vi.fn(),
  gatewayMock: {
    isConnected: null as unknown,
    init: vi.fn(),
    userProfile: null as unknown,
    memoryData: null as unknown,
    lastSyncedVoiceLanguage: null as unknown,
    sendMsg: vi.fn(),
    saveUserProfile: vi.fn(),
    setVoiceLanguage: vi.fn(),
  },
}));

const isConnectedRef = ref(false);
const userProfileRef = ref<Record<string, unknown> | null>(null);
const memoryDataRef = ref<{ facts: MemoryFactItem[] }>({ facts: [] });
const lastSyncedVoiceLanguageRef = ref<string | null>(null);

gatewayMock.isConnected = isConnectedRef;
gatewayMock.userProfile = userProfileRef;
gatewayMock.memoryData = memoryDataRef;
gatewayMock.lastSyncedVoiceLanguage = lastSyncedVoiceLanguageRef;

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => gatewayMock,
}));

vi.mock('../../src/composables/useToast', () => ({
  useToast: () => toastMock,
}));

vi.mock('../../src/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.error ? `${key}:${String(params.error)}` : key,
    setPreviewLanguage: setPreviewLanguageMock,
  }),
}));

import OnboardingForm from '../../src/components/dashboard/OnboardingForm.vue';
import UserProfile from '../../src/components/dashboard/UserProfile.vue';
import ObsidianVaultView from '../../src/components/dashboard/ObsidianVaultView.vue';
import BiAnalyticsView from '../../src/components/dashboard/BiAnalyticsView.vue';

describe('KD9 — Hành vi OnboardingForm.vue', () => {
  const originalLangDesc = Object.getOwnPropertyDescriptor(window.navigator, 'language');

  beforeEach(() => {
    vi.clearAllMocks();
    gatewayMock.saveUserProfile.mockResolvedValue(undefined);
    gatewayMock.setVoiceLanguage.mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'language', {
      configurable: true,
      get: () => 'en-GB',
    });
  });

  afterEach(() => {
    if (originalLangDesc) {
      Object.defineProperty(window.navigator, 'language', originalLangDesc);
    }
    vi.restoreAllMocks();
  });

  it('chỉ bắt buộc tên gọi (KD38), bỏ trống năm sinh & quốc tịch vẫn lưu sạch, kiểm lỗi lưu, lỗi đồng bộ giọng và hoàn tất', async () => {
    const wrapper = mount(OnboardingForm);
    await nextTick();

    // Locale en-GB -> tự chuẩn hoá sang en-US và để trống nationality
    expect((wrapper.find('#language').element as HTMLSelectElement).value).toBe('en-US');
    expect((wrapper.find('#nationality').element as HTMLInputElement).value).toBe('');
    expect(setPreviewLanguageMock).toHaveBeenCalledWith('en-US');

    // 1. Thiếu tên -> báo ob_name_err
    await wrapper.find('form').trigger('submit.prevent');
    expect(wrapper.find('.error-msg').text()).toBe('ob_name_err');

    // 2. Có tên, bỏ trống năm sinh & quốc tịch -> không báo lỗi và lưu không có 0 / "undefined"
    await wrapper.find('#name').setValue('An');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('.error-msg').exists()).toBe(false);
    expect(gatewayMock.saveUserProfile).toHaveBeenCalledTimes(1);
    const firstPayload = gatewayMock.saveUserProfile.mock.calls[0][0] as Record<string, unknown>;
    expect(firstPayload.name).toBe('An');
    expect('birthYear' in firstPayload).toBe(false);
    expect('nationality' in firstPayload).toBe(false);
    expect(JSON.stringify(firstPayload)).not.toContain('undefined');
    expect(wrapper.emitted('complete')).toHaveLength(1);

    // 3. Điền thêm năm sinh, quốc tịch, preferences & hobbies, giả lập saveUserProfile lỗi (cả Error lẫn chuỗi)
    await wrapper.find('#birthYear').setValue('1999');
    await wrapper.find('#nationality').setValue('Vietnam');
    await wrapper.find('#preferences').setValue('Concise');
    await wrapper.find('#hobbies').setValue('Reading');

    gatewayMock.saveUserProfile.mockRejectedValueOnce(new Error('disk full'));
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('.error-msg').text()).toBe('ob_save_err:disk full');

    gatewayMock.saveUserProfile.mockRejectedValueOnce('raw_failure');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('.error-msg').text()).toBe('ob_save_err:raw_failure');

    // 4. Đổi ngôn ngữ trực tiếp -> đồng bộ voice thất bại hiện toast lỗi
    gatewayMock.setVoiceLanguage.mockRejectedValueOnce(new Error('ipc down'));
    await wrapper.find('#language').setValue('vi-VN');
    await flushPromises();
    expect(toastMock.error).toHaveBeenCalledWith('pr_voice_lang_err:ipc down');

    // 5. Lưu thành công nhưng setVoiceLanguage lỗi chuỗi -> báo lỗi & toast
    gatewayMock.saveUserProfile.mockResolvedValueOnce(undefined);
    gatewayMock.setVoiceLanguage.mockRejectedValueOnce('voice_offline');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('.error-msg').text()).toBe('pr_voice_lang_err:voice_offline');
    expect(toastMock.error).toHaveBeenCalledWith('pr_voice_lang_err:voice_offline');

    // 6. Submit lại thành công -> phát thêm sự kiện complete và xoá preview language
    gatewayMock.saveUserProfile.mockResolvedValueOnce(undefined);
    gatewayMock.setVoiceLanguage.mockResolvedValueOnce(undefined);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.emitted('complete')).toHaveLength(2);
    expect(setPreviewLanguageMock).toHaveBeenLastCalledWith(null);
  });

  it('nút bỏ qua phát skip và xoá preview language', async () => {
    const wrapper = mount(OnboardingForm);
    await nextTick();
    await wrapper.find('[data-testid="onboarding-skip-btn"]').trigger('click');
    expect(wrapper.emitted('skip')).toHaveLength(1);
    expect(setPreviewLanguageMock).toHaveBeenLastCalledWith(null);
  });
});

describe('KD9 — Hành vi UserProfile.vue (nhãn nguồn, giới hạn 5 fact, lưu & đổi ngôn ngữ)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    userProfileRef.value = {
      name: 'Lan',
      birthYear: '2000',
      nationality: 'Việt Nam',
      language: 'vi-VN',
      hobbies: 'Cờ vua',
      preferences: 'Friendly',
    };
    memoryDataRef.value = {
      facts: [
        { factId: 'f1', key: 'k1', predicate: 'Tên', value: 'Lan', origin: 'user_edited' },
        { factId: 'f2', key: 'k2', value: 'Hà Nội', origin: 'inferred' },
        { key: 'k3', value: 'Sách', origin: 'imported' },
        { factId: 'f4', key: 'k4', value: 'Cà phê', origin: undefined },
        { factId: 'f5', key: 'k5', value: 'Âm nhạc', origin: 'explicit' },
        { factId: 'f6', key: 'k6', value: 'Bị cắt do trần 5', origin: 'explicit' },
        { factId: 'f7', key: 'k7', value: 'Đã khoá', locked: true },
        { factId: 'f8', key: 'k8', value: 'Ẩn khỏi prompt', inPromptProfile: false },
      ] as MemoryFactItem[],
    };
    lastSyncedVoiceLanguageRef.value = null;
    gatewayMock.saveUserProfile.mockResolvedValue(undefined);
    gatewayMock.setVoiceLanguage.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('hiển thị đủ 4 nhãn nguồn gốc, cắt tối đa 5 mục, chuyển sang tab memory và đồng bộ các trường input', async () => {
    const wrapper = mount(UserProfile);
    await nextTick();
    await nextTick();

    const items = wrapper.findAll('[data-testid="profile-remembered-item"]');
    expect(items).toHaveLength(5);
    const origins = wrapper.findAll('[data-testid="profile-remembered-origin"]').map((n) => n.text());
    expect(origins).toEqual([
      'mem_origin_user_edited',
      'mem_origin_inferred',
      'mem_origin_imported',
      'mem_origin_explicit',
      'mem_origin_explicit',
    ]);

    // Bấm quản lý bộ nhớ -> emit navigate('memory')
    await wrapper.find('[data-testid="btn-manage-memory-from-profile"]').trigger('click');
    expect(wrapper.emitted('navigate')?.[0]).toEqual(['memory']);

    // Chỉnh tất cả các trường form (kích v-model)
    await wrapper.find('#profileName').setValue('Lan Anh');
    await wrapper.find('#profileBirthYear').setValue('1998');
    await wrapper.find('#profileNationality').setValue('VN');
    await wrapper.find('#profileTone').setValue('Professional');
    await wrapper.find('#profileHobbies').setValue('Nhạc cổ điển');

    // Lưu thành công -> gọi setVoiceLanguage vì chưa đồng bộ, hiện pr_saved rồi tự ẩn sau 3s
    await wrapper.find('.save-bar button').trigger('click');
    await flushPromises();
    expect(gatewayMock.setVoiceLanguage).toHaveBeenCalledWith('vi-VN');
    expect(wrapper.find('.save-message').text()).toBe('pr_saved');
    vi.advanceTimersByTime(3000);
    await nextTick();
    expect(wrapper.find('.save-message').exists()).toBe(false);

    // Đổi ngôn ngữ trực tiếp -> khi saveUserProfile thất bại phải báo toast lỗi và không gọi setVoiceLanguage
    gatewayMock.setVoiceLanguage.mockClear();
    gatewayMock.saveUserProfile.mockRejectedValueOnce('save_failed_raw');
    await wrapper.find('#profileLanguage').setValue('en-US');
    await flushPromises();
    expect(toastMock.error).toHaveBeenCalledWith('pr_save_err:save_failed_raw');
    expect(gatewayMock.setVoiceLanguage).not.toHaveBeenCalled();

    // Lưu lại khi saveUserProfile lỗi chuỗi và khi setVoiceLanguage lỗi chuỗi
    gatewayMock.saveUserProfile.mockRejectedValueOnce('save_err_str');
    await wrapper.find('.save-bar button').trigger('click');
    await flushPromises();
    expect(wrapper.find('.save-message.is-error').text()).toBe('pr_save_err:save_err_str');

    gatewayMock.saveUserProfile.mockResolvedValueOnce(undefined);
    gatewayMock.setVoiceLanguage.mockRejectedValueOnce('voice_err_str');
    await wrapper.find('.save-bar button').trigger('click');
    await flushPromises();
    expect(wrapper.find('.save-message.is-error').text()).toBe('pr_voice_lang_err:voice_err_str');

    // Kiểm tra dọn timer khi unmount trong lúc saveTimer đang chạy
    gatewayMock.saveUserProfile.mockResolvedValueOnce(undefined);
    gatewayMock.setVoiceLanguage.mockResolvedValueOnce(undefined);
    await wrapper.find('.save-bar button').trigger('click');
    await flushPromises();
    wrapper.unmount();
  });
});

describe('KD9 — Hành vi ObsidianVaultView.vue & BiAnalyticsView.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isConnectedRef.value = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ObsidianVaultView: tự init khi chưa nối, sắp xếp title/words, bật tắt YAML, bấm backlink, copy lỗi & tìm rỗng', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('clipboard denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const wrapper = mount(ObsidianVaultView);
    await nextTick();
    expect(gatewayMock.init).toHaveBeenCalledTimes(1);

    // Sắp xếp theo title (A-Z) và theo words (giảm dần)
    const sortSelect = wrapper.find('select');
    await sortSelect.setValue('title');
    const titlesAsc = wrapper.findAll('.note-item-card .font-semibold').map((el) => el.text());
    expect(titlesAsc[0].localeCompare(titlesAsc[titlesAsc.length - 1])).toBeLessThanOrEqual(0);

    await sortSelect.setValue('words');
    await nextTick();

    // Bật tắt YAML frontmatter
    const yamlBtn = wrapper.findAll('.reader-actions button').find((b) => b.text().includes('YAML'));
    expect(yamlBtn).toBeDefined();
    expect(wrapper.find('.frontmatter-card').exists()).toBe(true);
    await yamlBtn!.trigger('click');
    expect(wrapper.find('.frontmatter-card').exists()).toBe(false);
    expect(yamlBtn!.text()).toContain('Show YAML');

    // Copy lỗi clipboard -> gọi toast.error
    const copyBtn = wrapper.findAll('.reader-actions button').find((b) => b.text().includes('Copy'));
    await copyBtn!.trigger('click');
    await flushPromises();
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('clipboard denied'));

    // Bấm backlink không tồn tại -> toast.warning; bấm backlink có thật -> toast.info điều hướng
    const backlinkBtns = wrapper.findAll('.backlinks-card button.wikilink-pill');
    expect(backlinkBtns.length).toBeGreaterThanOrEqual(2);
    await backlinkBtns[0].trigger('click');
    expect(toastMock.warning).toHaveBeenCalledWith(expect.stringContaining('does not exist'));
    await backlinkBtns[1].trigger('click');
    expect(toastMock.info).toHaveBeenCalledWith(expect.stringContaining('Navigated to'));

    // Tạo ghi chú mới rồi tìm chuỗi không khớp -> hiện thông báo rỗng
    await wrapper.find('input[type="text"]').setValue('khong-ton-tai-xyz-999');
    expect(wrapper.text()).toContain('No notes found matching your search.');
  });

  it('BiAnalyticsView: tự init khi chưa nối, chọn khoảng 30d, hover biểu đồ/swarm, đổi bảng SQL và chỉnh query', async () => {
    const wrapper = mount(BiAnalyticsView);
    await nextTick();
    expect(gatewayMock.init).toHaveBeenCalledTimes(1);

    // Chuyển sang mốc 30d (W1..W4)
    const btn30d = wrapper.findAll('.time-btn').find((b) => b.text() === '30d');
    expect(btn30d).toBeDefined();
    await btn30d!.trigger('click');
    expect(wrapper.text()).toContain('48,900');
    expect(wrapper.text()).toContain('W4');

    // Hover & leave điểm trên biểu đồ SVG -> hiện rồi ẩn tooltip
    const firstPoint = wrapper.find('circle.chart-point');
    await firstPoint.trigger('mouseenter');
    expect(wrapper.find('.chart-tooltip').exists()).toBe(true);
    await firstPoint.trigger('mouseleave');
    expect(wrapper.find('.chart-tooltip').exists()).toBe(false);

    // Hover & leave hàng swarm -> thêm/gỡ lớp bg-tertiary
    const firstSwarm = wrapper.find('.swarm-row');
    await firstSwarm.trigger('mouseenter');
    expect(firstSwarm.classes()).toContain('bg-tertiary');
    await firstSwarm.trigger('mouseleave');
    expect(firstSwarm.classes()).not.toContain('bg-tertiary');

    // Chọn bảng khác trong SQL Explorer -> tự cập nhật sqlQuery
    const tableSelect = wrapper.find('.templates-bar select');
    await tableSelect.setValue('token_ledger');
    await tableSelect.trigger('change');
    expect((wrapper.find('.sql-textarea').element as HTMLTextAreaElement).value).toBe(
      'SELECT * FROM token_ledger LIMIT 10;',
    );

    // Sửa trực tiếp ô SQL textarea
    await wrapper.find('.sql-textarea').setValue('SELECT COUNT(*) FROM memory_nodes;');
    expect((wrapper.find('.sql-textarea').element as HTMLTextAreaElement).value).toBe(
      'SELECT COUNT(*) FROM memory_nodes;',
    );
  });
});
