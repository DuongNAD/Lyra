/**
 * k235DeadButtonsAudit.test.ts — K235 (NUT-CHET-QUET)
 * ====================================================
 * Kiểm thử hành vi cho từng nút/lệnh đã sửa trong K235 (Mốc 5: "không có nút chết,
 * không báo thành công giả") và khóa hợp đồng chống hồi quy lệnh chết trong liva-ui/src.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { formatMemoryResetError } from '../../src/utils/memoryResetError';

const invokeMock = vi.fn();
const listenMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

describe('K235 — Canh chừng màn hình (VisionView / useGateway), lỗi reset_memory & task_plan_chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.resetModules();
    window.history.replaceState({}, '', '/dashboard.html');
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: invokeMock,
    };
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    window.history.replaceState({}, '', '/');
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('startScreenWatch nối trọn vision:capture -> vision:add_region -> poll vision:get_changed_regions và dừng sạch khi stopScreenWatch', async () => {
    invokeMock.mockImplementation(async (_cmd: string, args: { command: string }) => {
      if (args.command === 'vision:capture') {
        return { width: 1920, height: 1080, format: 'png', data: '' };
      }
      if (args.command === 'vision:add_region') {
        return { success: true };
      }
      if (args.command === 'vision:get_changed_regions') {
        return [{ region_id: 'ui-watch', name: 'Toàn màn hình', difference: 0.14, is_changed: true }];
      }
      if (args.command === 'vision:remove_region') {
        return { success: true };
      }
      return {};
    });

    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();

    gw.startScreenWatch();
    expect(gw.watchStarting.value).toBe(true);
    await flushPromises();

    // Sau capture + add_region, nút phải chuyển sang trạng thái đang canh chừng (không treo spinner mãi)
    expect(gw.watchStarting.value).toBe(false);
    expect(gw.watchActive.value).toBe(true);
    expect(gw.watchError.value).toBe('');
    expect(invokeMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'vision:add_region',
      payload: expect.objectContaining({
        id: 'ui-watch',
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      }),
    });

    // Đến nhịp 3s -> poll get_changed_regions và ghi nhận sự kiện đổi màn hình
    await vi.advanceTimersByTimeAsync(3000);
    await flushPromises();
    expect(gw.watchLastDiff.value).toBeCloseTo(0.14, 5);
    expect(gw.watchEvents.value.length).toBe(1);

    // Dừng canh chừng -> gỡ vùng và dừng poll
    gw.stopScreenWatch();
    await flushPromises();
    expect(gw.watchActive.value).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'vision:remove_region',
      payload: { id: 'ui-watch' },
    });

    gw.destroy();
  });

  it('startScreenWatch dừng ngay và báo watchError khi vision:capture / add_region / get_changed_regions lỗi hoặc thiếu kích thước', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Screen capture permission denied'));

    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();

    gw.startScreenWatch();
    await flushPromises();
    expect(gw.watchStarting.value).toBe(false);
    expect(gw.watchActive.value).toBe(false);
    expect(gw.watchError.value).toContain('Screen capture permission denied');

    // Trường hợp capture trả thiếu kích thước hợp lệ
    invokeMock.mockResolvedValueOnce({ format: 'png' });
    gw.startScreenWatch();
    await flushPromises();
    expect(gw.watchStarting.value).toBe(false);
    expect(gw.watchActive.value).toBe(false);
    expect(gw.watchError.value).toContain('kích thước khung');

    gw.destroy();
  });

  it('reset_memory & memory:delete_subject bị lõi từ chối báo lỗi ngay qua onMemoryResetResult (không treo 15s) và đổi lời báo lỗi cho rõ', async () => {
    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();
    const received: unknown[] = [];
    gw.onMemoryResetResult((payload) => received.push(payload));

    invokeMock.mockRejectedValueOnce(
      new Error('`reset_memory` chưa được cài đặt ở lõi. Xoá từng ký ức bằng `delete_memory_fact`.'),
    );
    gw.sendMsg('reset_memory', {});
    await flushPromises();

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      success: false,
      error: expect.stringContaining('chưa được bật ở lõi Lyra'),
    });
    expect((received[0] as { error: string }).error).toContain('Không gian Trí nhớ');

    // Lỗi bất ngờ ở memory:delete_subject cũng báo ngay
    invokeMock.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    gw.sendMsg('memory:delete_subject', { dryRun: false });
    await flushPromises();
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ success: false, error: 'SQLITE_BUSY' });

    // task_plan_chat lỗi cũng phát callback thay vì treo spinner mãi
    const planReplies: unknown[] = [];
    gw.onTaskPlanReply((p) => planReplies.push(p));
    invokeMock.mockRejectedValueOnce(new Error('LLM model not loaded'));
    gw.sendMsg('task_plan_chat', { taskId: 'task-99', message: 'Lập kế hoạch' });
    await flushPromises();
    expect(planReplies).toEqual([
      { taskId: 'task-99', message: 'LLM model not loaded', done: false },
    ]);

    gw.destroy();
  });

  it('formatMemoryResetError giữ nguyên lỗi khác và giải thích rõ ràng khi gặp reset_memory chưa cài đặt', () => {
    expect(formatMemoryResetError('`reset_memory` chưa được cài đặt ở lõi')).toContain(
      'Không gian Trí nhớ',
    );
    expect(formatMemoryResetError(new Error('database locked'))).toBe('database locked');
    expect(formatMemoryResetError('')).toContain('Lyra Core');
  });
});

describe('K235 — Không báo thành công giả ở VoiceManagementView, AvatarGallery, MemoryViewer, SkillsView, SettingsView & App.vue', () => {
  it('VoiceManagementView: saveVoice và selectProfile chỉ báo thành công sau khi lõi xác nhận; khi lỗi thì hoàn tác và báo lỗi', async () => {
    const sendMsgAsyncMock = vi.fn();
    const sendMsgMock = vi.fn().mockReturnValue(true);

    vi.resetModules();
    vi.doMock('../../src/composables/useGateway', () => ({
      useGateway: () => ({
        isConnected: ref(true),
        configData: ref({ voice: { activeProfile: 'vp-old', provider: 'hybrid', language: 'vi-VN', sampleRate: 16000 } }),
        voiceStatus: ref({ stt: 'ready', tts: 'ready' }),
        voiceProfiles: ref([
          { id: 'vp-old', name: 'Hoài My', language: 'vi-VN' },
          { id: 'vp-new', name: 'Nam Minh', language: 'vi-VN' },
        ]),
        vieneuVoices: ref([]),
        vieneuCurrent: ref(null),
        vieneuEnabled: ref(false),
        vieneuNotice: ref(''),
        voiceAudioSettings: ref(null),
        sendMsg: sendMsgMock,
        sendMsgAsync: sendMsgAsyncMock,
      }),
    }));
    vi.doMock('../../src/composables/useI18n', () => ({
      useI18n: () => ({
        t: (key: string, params?: Record<string, string>) =>
          params?.error ? `${key}:${params.error}` : params?.name ? `${key}:${params.name}` : key,
        currentLang: ref('vi-VN'),
      }),
    }));

    const { default: VoiceManagementView } = await import(
      '../../src/components/dashboard/VoiceManagementView.vue'
    );
    const wrapper = mount(VoiceManagementView);
    await flushPromises();

    // 1. saveVoice thất bại -> KHÔNG được hiện vm_toast_saved, phải hiện lỗi role=alert
    sendMsgAsyncMock.mockRejectedValueOnce(new Error('disk readonly'));
    await wrapper.findAll('button').find((b) => b.text().includes('vm_save_voice'))!.trigger('click');
    await flushPromises();
    const toastEl = wrapper.get('[data-testid="voice-status-toast"]');
    expect(toastEl.text()).toContain('vm_save_err:disk readonly');
    expect(toastEl.text()).not.toContain('vm_toast_saved');
    expect(toastEl.attributes('role')).toBe('alert');

    // 2. selectProfile thất bại -> KHÔNG giữ trạng thái active giả và phải hiện lỗi
    sendMsgAsyncMock.mockRejectedValueOnce(new Error('profile invalid'));
    const cards = wrapper.findAll('.profile-card');
    await cards[1].trigger('click');
    await flushPromises();
    expect(cards[0].classes()).toContain('active');
    expect(cards[1].classes()).not.toContain('active');
    expect(wrapper.get('[data-testid="voice-status-toast"]').text()).toContain(
      'vm_select_profile_err:profile invalid',
    );

    // 3. selectProfile thành công -> chuyển active thật và báo vm_toast_switched
    sendMsgAsyncMock.mockResolvedValueOnce({ success: true, activeProfile: 'vp-new' });
    await cards[1].trigger('click');
    await flushPromises();
    expect(cards[1].classes()).toContain('active');
    expect(wrapper.get('[data-testid="voice-status-toast"]').text()).toContain(
      'vm_toast_switched:Nam Minh',
    );

    wrapper.unmount();
    vi.doUnmock('../../src/composables/useGateway');
    vi.doUnmock('../../src/composables/useI18n');
  });

  it('SkillsView: chờ toggle_skill / toggle_all_skills xong mới tải lại và báo lỗi khi lõi từ chối', async () => {
    const callOrder: string[] = [];
    const sendMsgAsyncMock = vi.fn(async (cmd: string) => {
      callOrder.push(`async:${cmd}`);
      return { success: true };
    });
    const sendMsgMock = vi.fn((cmd: string) => {
      callOrder.push(`sync:${cmd}`);
      return true;
    });

    vi.resetModules();
    vi.doMock('../../src/composables/useGateway', () => ({
      useGateway: () => ({
        isConnected: ref(true),
        skillsList: ref([
          { name: 'read_markdown', description: 'Read', category: 'docs', enabled: true, policy: 'auto' },
        ]),
        sendMsg: sendMsgMock,
        sendMsgAsync: sendMsgAsyncMock,
        onSkillCheckResult: vi.fn(),
        offSkillCheckResult: vi.fn(),
        onAllSkillsCheckComplete: vi.fn(),
        offAllSkillsCheckComplete: vi.fn(),
      }),
    }));
    vi.doMock('../../src/composables/useI18n', () => ({
      useI18n: () => ({
        t: (key: string, params?: Record<string, string>) =>
          params?.error ? `${key}:${params.error}` : key,
        currentLang: ref('vi-VN'),
      }),
    }));
    vi.doMock('../../src/components/dashboard/skills/useSkillStore', () => ({
      useSkillStore: () => ({
        storeSkills: ref([]),
        loading: ref(false),
        error: ref(''),
        load: vi.fn(),
      }),
    }));

    const { default: SkillsView } = await import('../../src/components/dashboard/SkillsView.vue');
    const wrapper = mount(SkillsView);
    await flushPromises();
    callOrder.length = 0;

    // Thành công: async toggle_all_skills chạy xong TRƯỚC sync get_skills_list
    await wrapper.get('[data-testid="agent-profile-pkm_vault"]').trigger('click');
    await flushPromises();
    expect(callOrder).toEqual(['async:toggle_all_skills', 'sync:get_skills_list']);
    expect(wrapper.find('[data-testid="skills-action-error"]').exists()).toBe(false);

    // Thất bại: hoàn tác activeProfileId và hiện banner lỗi
    sendMsgAsyncMock.mockRejectedValueOnce(new Error('Unknown skill or tool: ghost_tool'));
    await wrapper.get('[data-testid="agent-profile-strict_hitl"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="skills-action-error"]').text()).toContain('ghost_tool');
    expect(wrapper.get('[data-testid="agent-profile-pkm_vault"]').classes()).toContain('active');
    expect(wrapper.get('[data-testid="agent-profile-strict_hitl"]').classes()).not.toContain('active');

    wrapper.unmount();
    vi.doUnmock('../../src/composables/useGateway');
    vi.doUnmock('../../src/composables/useI18n');
    vi.doUnmock('../../src/components/dashboard/skills/useSkillStore');
  });

  it('MemoryViewer: nút consolidate_memory báo lỗi thật khi lõi từ chối và dừng spinner ngay', async () => {
    const sendMsgAsyncMock = vi.fn().mockRejectedValueOnce(new Error('SQLite busy'));
    const sendMsgMock = vi.fn().mockReturnValue(true);

    vi.resetModules();
    vi.doMock('../../src/composables/useGateway', () => ({
      useGateway: () => ({
        isConnected: ref(true),
        memoryData: ref({ l0: [], l0_5: '', facts: [], events: [], vectors: [] }),
        sendMsg: sendMsgMock,
        sendMsgAsync: sendMsgAsyncMock,
        onMemoryUpdated: vi.fn(),
        offMemoryUpdated: vi.fn(),
      }),
    }));
    vi.doMock('../../src/composables/useI18n', () => ({
      useI18n: () => ({
        t: (key: string, params?: Record<string, string>) =>
          params?.error ? `${key}:${params.error}` : key,
        currentLang: ref('vi-VN'),
      }),
    }));

    const { default: MemoryViewer } = await import(
      '../../src/components/dashboard/MemoryViewer.vue'
    );
    const wrapper = mount(MemoryViewer);
    await flushPromises();

    const consolidateBtn = wrapper.findAll('.header-actions button')[0];
    await consolidateBtn.trigger('click');
    await flushPromises();

    expect(sendMsgAsyncMock).toHaveBeenCalledWith('consolidate_memory', { force: true });
    expect(wrapper.get('[data-testid="memory-consolidate-error"]').text()).toContain('SQLite busy');
    expect((consolidateBtn.element as HTMLButtonElement).disabled).toBe(false);

    wrapper.unmount();
    vi.doUnmock('../../src/composables/useGateway');
    vi.doUnmock('../../src/composables/useI18n');
  });

  it('SettingsView: giữ nguyên nút Danger Zone (luật K225) và báo lỗi ngay nếu mất kết nối (sendMsg=false)', async () => {
    const sendMsgMock = vi.fn().mockReturnValue(false);
    const toastErrorMock = vi.fn();
    let resetCb: ((p: unknown) => void) | null = null;

    vi.resetModules();
    vi.doMock('../../src/composables/useGateway', () => ({
      useGateway: () => ({
        configData: ref({}),
        observationConsent: ref({ granted: false, active: false, updatedAt: null }),
        sendMsg: sendMsgMock,
        updateConfig: vi.fn(),
        onMemoryResetResult: vi.fn((cb: (p: unknown) => void) => {
          resetCb = cb;
        }),
        offMemoryResetResult: vi.fn(() => {
          resetCb = null;
        }),
      }),
    }));
    vi.doMock('../../src/composables/useI18n', () => ({
      useI18n: () => ({
        t: (key: string, params?: Record<string, string>) =>
          params?.error ? `${key}:${params.error}` : key,
        currentLang: ref('vi-VN'),
      }),
    }));
    vi.doMock('../../src/composables/useToast', () => ({
      useToast: () => ({ success: vi.fn(), error: toastErrorMock, info: vi.fn() }),
    }));

    const { default: SettingsView } = await import(
      '../../src/components/dashboard/SettingsView.vue'
    );
    const wrapper = mount(SettingsView, {
      global: { stubs: { ObservationConsentPanel: true } },
    });

    // Nút Danger Zone vẫn hiển thị (không ẩn nút reset theo luật K225)
    // Pha 1 gửi ngay `reset_memory { dryRun: true }` khi mở hộp thoại -> nếu sendMsg trả false thì báo lỗi ngay lập tức, không đợi 15s
    const dangerBtn = wrapper.get('.btn-danger');
    expect(dangerBtn.isVisible()).toBe(true);
    await dangerBtn.trigger('click');
    await flushPromises();

    // Báo lỗi ngay lập tức khi sendMsg trả false, không phải đợi 15s
    expect(toastErrorMock).toHaveBeenCalledWith(expect.stringContaining('Lyra Core'));
    expect(resetCb).toBeNull();

    wrapper.unmount();
    document.body.innerHTML = '';
    vi.doUnmock('../../src/composables/useGateway');
    vi.doUnmock('../../src/composables/useI18n');
    vi.doUnmock('../../src/composables/useToast');
  });

  it('AvatarGallery: báo lỗi thật và hoàn tác khi updateConfig / import_avatar_folder / delete_avatar_model bị lõi từ chối', async () => {
    const updateConfigMock = vi.fn().mockRejectedValueOnce(new Error('config locked'));
    const sendMsgAsyncMock = vi.fn();
    const sendMsgMock = vi.fn().mockReturnValue(true);
    const dialogOpenMock = vi.fn().mockResolvedValueOnce('C:\\bad_folder');

    vi.resetModules();
    vi.doMock('@tauri-apps/plugin-dialog', () => ({ open: dialogOpenMock }));
    vi.doMock('../../src/utils/HardwareDetector', () => ({ detectOptimalEngine: () => '3D' }));
    const avatarModels3DRef = ref([
      { name: 'Hero', filename: 'hero.vrm', format: 'vrm', isActive: true },
      { name: 'Alt', filename: 'alt.vrm', format: 'vrm', isActive: false },
    ]);
    vi.doMock('../../src/composables/useGateway', () => ({
      useGateway: () => ({
        configData: ref({
          avatar: { engineMode: '3D', activeType: '3d' },
          ui: { activeModel: { filename: 'hero.vrm' } },
        }),
        avatarModels3D: avatarModels3DRef,
        avatarModels2D: ref([]),
        sendMsg: sendMsgMock,
        sendMsgAsync: sendMsgAsyncMock,
        updateConfig: updateConfigMock,
      }),
    }));
    vi.doMock('../../src/composables/useI18n', () => ({
      useI18n: () => ({ t: (k: string) => k, currentLang: ref('vi-VN') }),
    }));

    const { default: AvatarGallery } = await import(
      '../../src/components/dashboard/AvatarGallery.vue'
    );
    const wrapper = mount(AvatarGallery);
    avatarModels3DRef.value = [...avatarModels3DRef.value];
    await flushPromises();

    // 1. Kích hoạt model khác bị lõi từ chối -> báo lỗi và hoàn tác active về hero.vrm
    const cards = wrapper.findAll('.model-card');
    await cards[1].find('.model-actions .btn-primary').trigger('click');
    await flushPromises();
    expect(wrapper.find('.upload-error').text()).toContain('config locked');

    // 2. Nhập thư mục bị lõi từ chối -> hiện selectFolderError ngay
    sendMsgAsyncMock.mockRejectedValueOnce(new Error('No VRM found'));
    await wrapper.get('.add-card').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('No VRM found');

    // 3. Xoá model bị lõi từ chối -> hiện uploadError ngay
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    sendMsgAsyncMock.mockRejectedValueOnce(new Error('Permission denied'));
    await cards[1].find('.model-actions .btn-danger').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Permission denied');
    confirmSpy.mockRestore();

    wrapper.unmount();
    vi.doUnmock('@tauri-apps/plugin-dialog');
    vi.doUnmock('../../src/utils/HardwareDetector');
    vi.doUnmock('../../src/composables/useGateway');
    vi.doUnmock('../../src/composables/useI18n');
  });

  it('App.vue và mã nguồn liva-ui/src không còn gửi lệnh chết thẳng vào native_ipc_call', () => {
    const appVue = fs.readFileSync(path.resolve(__dirname, '../../src/App.vue'), 'utf8');
    expect(appVue).toContain('sendMsg("chat:completion"');
    expect(appVue).not.toContain('sendMsg("user_voice_command"');

    // Khóa tĩnh: các lệnh đã xác minh không có nhánh ở lõi không được xuất hiện trong sendMsg/sendMsgAsync
    const deadCommands = [
      'force_gc',
      'trigger_gitnexus_index',
      'reload_skills',
      'check_skill',
      'check_all_skills',
      'start_voice_training',
      'stop_voice_training',
      'save_env_config',
      'camera_frame',
    ];
    const srcRoot = path.resolve(__dirname, '../../src');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '__tests__') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, out);
        else if (/\.(ts|vue|js)$/.test(ent.name)) out.push(full);
      }
      return out;
    };
    for (const file of walk(srcRoot)) {
      const content = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const dead of deadCommands) {
        const callRe = new RegExp(`\\b(?:sendMsg|sendMsgAsync)\\s*\\(\\s*['"\`]${dead}['"\`]`);
        expect(callRe.test(content), `Phát hiện lệnh chết ${dead} tại ${file}`).toBe(false);
      }
    }
  });
});
