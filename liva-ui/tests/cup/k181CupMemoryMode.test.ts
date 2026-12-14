import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import type { IPlatformAdapter } from '../../src/platform/IPlatformAdapter';
import type { CupStatus } from '../../src/components/dashboard/cup/useCup';

const invokeBackendMock = vi.fn();
const tauriEventHandlers = new Map<string, (ev: { payload: unknown }) => void>();
const unlistenMock = vi.fn();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: unknown }) => void) => {
    tauriEventHandlers.set(eventName, cb);
    return unlistenMock;
  }),
}));

const mockPlatform: IPlatformAdapter = {
  platformName: 'tauri',
  getWindowSize: async () => ({ width: 1200, height: 800 }),
  toggleGhostMode: async () => {},
  minimizeToTray: async () => {},
  quitApp: async () => {},
  onGatewayReady: () => {},
  invokeBackend: (...args: Parameters<IPlatformAdapter['invokeBackend']>) =>
    invokeBackendMock(...args),
  hasVaultSecret: async () => false,
  storeVaultSecret: async () => {},
  deleteVaultSecret: async () => {},
};

vi.mock('../../src/platform', () => ({
  detectPlatform: () => mockPlatform,
}));

import {
  CUP_MEMORY_OWNER_TTL_MINUTES,
  buildCupMemoryModePayload,
  createDefaultCupMemoryModeState,
  deriveCupMemoryPreset,
  normalizeCupMemoryMode,
} from '../../src/components/dashboard/cup/cupMemoryMode';
import { CUP_STATUS_EVENT } from '../../src/components/dashboard/cup/useCup';
import { useI18n } from '../../src/composables/useI18n';
import CupView from '../../src/components/dashboard/CupView.vue';

const makeStatus = (overrides: Partial<CupStatus> = {}): CupStatus => ({
  enabled: true,
  running: true,
  bindAddr: '192.168.1.25:9443',
  serverFingerprint: 'a'.repeat(64),
  connected: true,
  activeDeviceId: 'cup-pi-01',
  activeDeviceName: 'Desk Cup Pi',
  pairingOpen: false,
  pairedDevices: [
    {
      deviceId: 'cup-pi-01',
      deviceName: 'Desk Cup Pi',
      clientCertFingerprint: 'b'.repeat(64),
      pairedAtMs: 1764650000000,
    },
  ],
  lastPresence: null,
  startupError: null,
  statusSeq: 1,
  ...overrides,
});

describe('K181 — cupMemoryMode.ts (hàm thuần & bất biến fail-closed)', () => {
  it('chuẩn hoá đúng guest/owner, hỗ trợ cả camelCase lẫn snake_case và luôn fail-closed về guest khi sai/hết hạn', () => {
    const now = 1_765_000_000_000;

    // 1. Payload sai kiểu -> trả null để caller xử lý lỗi + giữ guest
    expect(normalizeCupMemoryMode(null, now)).toBeNull();
    expect(normalizeCupMemoryMode('owner', now)).toBeNull();
    expect(normalizeCupMemoryMode([], now)).toBeNull();

    // 2. Giá trị mode lạ / rỗng / sai kiểu -> fail-closed về guest (TUYỆT ĐỐI không suy thành owner)
    expect(normalizeCupMemoryMode({ mode: 'admin' }, now)?.mode).toBe('guest');
    expect(normalizeCupMemoryMode({ mode: '' }, now)?.mode).toBe('guest');
    expect(normalizeCupMemoryMode({ mode: 123 }, now)?.mode).toBe('guest');
    expect(normalizeCupMemoryMode({}, now)?.mode).toBe('guest');

    // 3. Owner có TTL hết hạn (expiresAtMs <= now hoặc remainingSecs <= 0) -> fail-closed về guest
    expect(normalizeCupMemoryMode({ mode: 'owner', expiresAtMs: now - 1000 }, now)?.mode).toBe(
      'guest',
    );
    expect(normalizeCupMemoryMode({ mode: 'owner', remainingSecs: 0 }, now)?.mode).toBe('guest');
    expect(normalizeCupMemoryMode({ mode: 'owner', remaining_secs: -5 }, now)?.mode).toBe('guest');

    // 4. Owner 30 phút (snake_case từ Rust hoặc camelCase)
    const owner30 = normalizeCupMemoryMode(
      { mode: 'OWNER', ttl_minutes: 30, expires_at_ms: now + 1800_000, env_locked: false },
      now,
    );
    expect(owner30).toEqual({
      mode: 'owner',
      ttlMinutes: 30,
      expiresAtMs: now + 1800_000,
      remainingSecs: 1800,
      envLocked: false,
    });
    expect(deriveCupMemoryPreset(owner30)).toBe('owner_30m');

    // 5. Owner chỉ có ttlMinutes (chưa có expiresAtMs) vẫn suy ra hạn 30 phút
    const ownerTtlOnly = normalizeCupMemoryMode({ mode: 'owner', ttlMinutes: 30 }, now);
    expect(ownerTtlOnly?.remainingSecs).toBe(1800);
    expect(ownerTtlOnly?.expiresAtMs).toBe(now + 1800_000);

    // 6. Owner chỉ có remainingSecs
    const ownerRemOnly = normalizeCupMemoryMode({ mode: 'owner', remainingSecs: 95 }, now);
    expect(ownerRemOnly?.remainingSecs).toBe(95);
    expect(ownerRemOnly?.expiresAtMs).toBe(now + 95_000);
    expect(deriveCupMemoryPreset(ownerRemOnly)).toBe('owner_30m');

    // 7. Owner tới khi ngắt kết nối (không có TTL)
    const ownerSession = normalizeCupMemoryMode(
      { mode: 'owner', ttlMinutes: null, envLocked: true },
      now,
    );
    expect(ownerSession).toEqual({
      mode: 'owner',
      ttlMinutes: null,
      expiresAtMs: null,
      remainingSecs: null,
      envLocked: true,
    });
    expect(deriveCupMemoryPreset(ownerSession)).toBe('owner_session');

    // 8. buildCupMemoryModePayload & deriveCupMemoryPreset
    expect(buildCupMemoryModePayload('guest')).toEqual({ mode: 'guest', ttlMinutes: null });
    expect(buildCupMemoryModePayload('owner_30m')).toEqual({
      mode: 'owner',
      ttlMinutes: CUP_MEMORY_OWNER_TTL_MINUTES,
    });
    expect(buildCupMemoryModePayload('owner_session')).toEqual({ mode: 'owner', ttlMinutes: null });
    expect(deriveCupMemoryPreset(null)).toBe('guest');
    expect(deriveCupMemoryPreset(createDefaultCupMemoryModeState())).toBe('guest');
  });
});

describe('K181 — CupView.vue công tắc chế độ bộ nhớ Cốc (IPC, TTL, fail-closed, i18n vi/en)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauriEventHandlers.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T07:15:00.000Z'));
    useI18n().setPreviewLanguage('vi-VN');
  });

  afterEach(() => {
    useI18n().setPreviewLanguage(null);
    vi.useRealTimers();
  });

  it('mặc định hiển thị Chế độ khách + câu giải thích quyền riêng tư phòng chung và hỗ trợ chuyển Guest <-> Owner (30 phút / ngắt kết nối) kèm đếm ngược tự về Khách', async () => {
    let backendMode: Record<string, unknown> = { mode: 'guest', ttlMinutes: null, envLocked: false };

    invokeBackendMock.mockImplementation(
      async (_invoke: string, args?: { command?: string; payload?: Record<string, unknown> }) => {
        const cmd = args?.command;
        if (cmd === 'cup:status') return makeStatus();
        if (cmd === 'cup:get_memory_mode') return backendMode;
        if (cmd === 'cup:set_memory_mode') {
          const mode = args?.payload?.mode === 'owner' ? 'owner' : 'guest';
          const ttlMinutes =
            typeof args?.payload?.ttlMinutes === 'number' ? args.payload.ttlMinutes : null;
          backendMode = {
            mode,
            ttlMinutes,
            expiresAtMs: mode === 'owner' && ttlMinutes ? Date.now() + ttlMinutes * 60_000 : null,
            envLocked: false,
          };
          return backendMode;
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    );

    const wrapper = mount(CupView);
    await flushPromises();

    // 1. Mặc định là Khách (an toàn) và có câu giải thích quyền riêng tư phòng chung
    expect(invokeBackendMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'cup:get_memory_mode',
      payload: {},
    });
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-guest"]').attributes('aria-checked')).toBe(
      'true',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-privacy-note"]').text()).toContain('chế độ khách');
    expect(wrapper.find('[data-test="cup-memory-mode-ttl"]').exists()).toBe(false);

    // 2. Bật Chủ máy (30 phút) -> gọi cup:set_memory_mode { mode: 'owner', ttlMinutes: 30 }
    await wrapper.get('[data-test="cup-memory-mode-owner-30m"]').trigger('click');
    await flushPromises();

    expect(invokeBackendMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'cup:set_memory_mode',
      payload: { mode: 'owner', ttlMinutes: 30 },
    });
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'owner',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-owner-30m"]').attributes('aria-checked')).toBe(
      'true',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-ttl"]').text()).toContain('30:00');

    // Trôi 10 giây -> còn 29:50
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wrapper.get('[data-test="cup-memory-mode-ttl"]').text()).toContain('29:50');

    // Hết 30 phút -> tự quay về chế độ Khách (fail-closed)
    await vi.advanceTimersByTimeAsync(29 * 60_000 + 51_000);
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-guest"]').attributes('aria-checked')).toBe(
      'true',
    );
    expect(wrapper.find('[data-test="cup-memory-mode-ttl"]').exists()).toBe(false);

    // 3. Bật Chủ máy (tới khi ngắt kết nối) -> { mode: 'owner', ttlMinutes: null }
    await wrapper.get('[data-test="cup-memory-mode-owner-session"]').trigger('click');
    await flushPromises();
    expect(invokeBackendMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'cup:set_memory_mode',
      payload: { mode: 'owner', ttlMinutes: null },
    });
    expect(
      wrapper.get('[data-test="cup-memory-mode-owner-session"]').attributes('aria-checked'),
    ).toBe('true');
    expect(wrapper.find('[data-test="cup-memory-mode-ttl"]').exists()).toBe(false);

    // 4. Khi Cốc ngắt kết nối (cup:status connected: false), UI đồng bộ lại chế độ từ lõi
    backendMode = { mode: 'guest', ttlMinutes: null, envLocked: false };
    const emitCupStatus = tauriEventHandlers.get(CUP_STATUS_EVENT);
    expect(emitCupStatus).toBeDefined();
    emitCupStatus!({
      payload: makeStatus({ connected: false, activeDeviceId: null, statusSeq: 2 }),
    });
    await flushPromises();
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );

    // 5. Chuyển tay về Khách gửi đúng payload { mode: 'guest', ttlMinutes: null }
    await wrapper.get('[data-test="cup-memory-mode-guest"]').trigger('click');
    await flushPromises();
    expect(invokeBackendMock).toHaveBeenCalledWith('native_ipc_call', {
      command: 'cup:set_memory_mode',
      payload: { mode: 'guest', ttlMinutes: null },
    });

    wrapper.unmount();
  });

  it('fail-closed về Khách và hiện lỗi trung thực khi cup:get_memory_mode hoặc cup:set_memory_mode lỗi / trả sai định dạng', async () => {
    invokeBackendMock.mockImplementation(async (_invoke: string, args?: { command?: string }) => {
      if (args?.command === 'cup:status') return makeStatus();
      if (args?.command === 'cup:get_memory_mode') {
        throw new Error('Unknown cup command: cup:get_memory_mode');
      }
      if (args?.command === 'cup:set_memory_mode') {
        throw new Error('principal TauriWidget is not authorized');
      }
      throw new Error(`Unexpected IPC: ${args?.command}`);
    });

    const wrapper = mount(CupView);
    await flushPromises();

    // Fail-closed: lỗi đọc trạng thái vẫn giữ Guest và hiện cảnh báo rõ
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-error"]').text()).toContain(
      'Unknown cup command',
    );

    // Bấm bật Owner khi lõi từ chối -> KHÔNG đổi UI sang owner, hiện lỗi thật
    await wrapper.get('[data-test="cup-memory-mode-owner-30m"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-error"]').text()).toContain('not authorized');

    // Khi lõi trả về payload không hợp lệ (null) sau khi bấm thử lại -> vẫn fail-closed về guest + hiện lỗi
    invokeBackendMock.mockImplementation(async (_invoke: string, args?: { command?: string }) => {
      if (args?.command === 'cup:status') return makeStatus();
      if (args?.command === 'cup:get_memory_mode') return null;
      if (args?.command === 'cup:set_memory_mode') return 'bad-payload';
      return null;
    });
    await wrapper.get('[data-test="cup-memory-mode-retry"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );
    expect(wrapper.find('[data-test="cup-memory-mode-error"]').exists()).toBe(true);

    await wrapper.get('[data-test="cup-memory-mode-owner-session"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="cup-memory-mode-badge"]').attributes('data-memory-mode')).toBe(
      'guest',
    );

    wrapper.unmount();
  });

  it('khoá 3 nút chuyển khi envLocked=true và hiển thị đầy đủ song ngữ vi-VN / en-US', async () => {
    invokeBackendMock.mockImplementation(async (_invoke: string, args?: { command?: string }) => {
      if (args?.command === 'cup:status') return makeStatus();
      if (args?.command === 'cup:get_memory_mode') {
        return { mode: 'guest', ttlMinutes: null, envLocked: true };
      }
      return { mode: 'guest', ttlMinutes: null, envLocked: true };
    });

    const wrapper = mount(CupView);
    await flushPromises();

    expect(wrapper.find('[data-test="cup-memory-mode-env-locked"]').exists()).toBe(true);
    expect(
      (wrapper.get('[data-test="cup-memory-mode-guest"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (wrapper.get('[data-test="cup-memory-mode-owner-30m"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (wrapper.get('[data-test="cup-memory-mode-owner-session"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Chuyển ngôn ngữ sang en-US -> toàn bộ nhãn đổi sang tiếng Anh (không còn khoá thô hay chữ Việt)
    useI18n().setPreviewLanguage('en-US');
    await flushPromises();
    expect(wrapper.get('[data-test="cup-memory-mode-card"]').text()).toContain(
      'Cup Lyra Memory Mode',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-guest"]').text()).toContain(
      'Guest — recommended',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-owner-30m"]').text()).toContain(
      'Owner (30 minutes)',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-owner-session"]').text()).toContain(
      'Owner (until disconnect)',
    );
    expect(wrapper.get('[data-test="cup-memory-mode-env-locked"]').text()).toContain(
      'LIVA_CUP_MEMORY_MODE',
    );

    // Bất biến bảo mật D48 vẫn nguyên vẹn: không có nút mute/unmute
    const btns = wrapper
      .findAll('button')
      .map((b) => `${b.attributes('data-test') ?? ''} ${b.text()}`)
      .join('\n')
      .toLowerCase();
    expect(btns).not.toContain('unmute');
    expect(btns).not.toContain('mute');

    wrapper.unmount();
  });
});
