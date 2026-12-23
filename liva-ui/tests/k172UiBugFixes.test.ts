import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';

import {
  diagnoseCupNetwork,
  isPrivateLanBindAddr,
} from '../src/components/dashboard/cup/cupOnboarding';
import type { CupStatus } from '../src/components/dashboard/cup/useCup';
import {
  useWidgetAvatarControl,
  type AvatarEngineApi,
} from '../src/composables/useWidgetAvatarControl';
import { useI18n } from '../src/composables/useI18n';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => vi.fn()),
}));

function makeCupStatus(overrides: Partial<CupStatus> = {}): CupStatus {
  return {
    enabled: true,
    running: true,
    connected: false,
    bindAddr: '192.168.1.42:9443',
    startupError: null,
    pairedDevices: [],
    activePairing: null,
    lastPresence: null,
    ...overrides,
  };
}

async function flushAsyncIpc(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('K172 — Tái hiện và xác minh 4 lỗi UI phát hiện từ K166', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    useI18n().setPreviewLanguage(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  // ── Lỗi 1: useGateway.ts screen watch bị kẹt watchStarting = true ────────
  describe('Lỗi 1: useGateway.ts canh chừng màn hình (vision:capture -> add_region -> poll get_changed_regions)', () => {
    beforeEach(() => {
      vi.resetModules();
      vi.useFakeTimers();
      invokeMock.mockReset();
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    });

    it('hoàn tất chuỗi capture -> add_region -> poll get_changed_regions và không kẹt watchStarting khi lỗi', async () => {
      invokeMock.mockImplementation(async (_cmd: string, args: { command?: string }) => {
        if (args?.command === 'vision:capture') {
          return { width: 1920, height: 1080, format: 'png', data: 'AAAA', raw_bytes: 4, png_bytes: 4 };
        }
        if (args?.command === 'vision:add_region') {
          return { success: true };
        }
        if (args?.command === 'vision:get_changed_regions') {
          return [
            { region_id: 'ui-watch', name: 'Toàn màn hình', difference: 0.14, is_changed: true },
          ];
        }
        if (args?.command === 'vision:remove_region') {
          return { success: true };
        }
        return {};
      });

      const { useGateway } = await import('../src/composables/useGateway');
      const gw = useGateway();

      gw.startScreenWatch();
      expect(gw.watchStarting.value).toBe(true);
      await flushAsyncIpc();

      // Đã qua capture -> add_region -> bật watchActive, nhả watchStarting
      expect(invokeMock).toHaveBeenCalledWith('native_ipc_call', {
        command: 'vision:add_region',
        payload: {
          id: 'ui-watch',
          name: 'Toàn màn hình',
          x: 0,
          y: 0,
          width: 1920,
          height: 1080,
          threshold: 0.02,
        },
      });
      expect(gw.watchStarting.value).toBe(false);
      expect(gw.watchActive.value).toBe(true);
      expect(gw.watchError.value).toBe('');

      // Sau 3 giây tự poll vision:get_changed_regions và cập nhật watchLastDiff + watchEvents
      await vi.advanceTimersByTimeAsync(3000);
      await flushAsyncIpc();
      expect(gw.watchLastDiff.value).toBeCloseTo(0.14, 5);
      expect(gw.watchEvents.value).toHaveLength(1);
      expect(gw.watchEvents.value[0].difference).toBeCloseTo(0.14, 5);

      // Dừng canh chừng → gửi vision:remove_region và dừng poll
      gw.stopScreenWatch();
      await flushAsyncIpc();
      expect(gw.watchActive.value).toBe(false);
      expect(invokeMock).toHaveBeenCalledWith('native_ipc_call', {
        command: 'vision:remove_region',
        payload: { id: 'ui-watch' },
      });

      // Khi vision:capture thất bại → nhả watchStarting và ghi watchError
      invokeMock.mockRejectedValueOnce(new Error('Screen capture permission denied'));
      gw.startScreenWatch();
      expect(gw.watchStarting.value).toBe(true);
      await flushAsyncIpc();
      expect(gw.watchStarting.value).toBe(false);
      expect(gw.watchActive.value).toBe(false);
      expect(gw.watchError.value).toContain('Screen capture permission denied');

      gw.destroy();
    });
  });

  // ── Lỗi 2: cupOnboarding.ts RFC1918 octet & 0.0.0.0 / IP công cộng / null ──
  describe('Lỗi 2: cupOnboarding.ts chặn octet > 255 và không xếp 0.0.0.0 / IP công cộng / null là private_lan_ready/ok', () => {
    it('từ chối octet IPv4 > 255 và phân loại cảnh báo + hỗ trợ i18n vi/en cho 0.0.0.0, IP công cộng, null', () => {
      // Kiểm soát chặt octet 0..255 và cổng 1..65535
      expect(isPrivateLanBindAddr('192.168.999.1:9443')).toBe(false);
      expect(isPrivateLanBindAddr('10.256.0.1:9443')).toBe(false);
      expect(isPrivateLanBindAddr('192.168.1.1:99999')).toBe(false);
      expect(isPrivateLanBindAddr('192.168.1.42:9443')).toBe(true);
      expect(isPrivateLanBindAddr('10.0.0.5:9443')).toBe(true);
      expect(isPrivateLanBindAddr('172.31.255.254:9443')).toBe(true);

      // 0.0.0.0:9443 mở mọi giao diện -> cảnh báo riêng cho wildcard (custom_addr / warning / canProceed=false)
      const wildcardVi = diagnoseCupNetwork(makeCupStatus({ bindAddr: '0.0.0.0:9443' }));
      expect(wildcardVi.kind).toBe('custom_addr');
      expect(wildcardVi.severity).toBe('warning');
      expect(wildcardVi.canProceed).toBe(false);
      expect(wildcardVi.headline).toContain('0.0.0.0:9443');
      expect(wildcardVi.headline).toContain('mọi giao diện');
      expect(wildcardVi.fixSteps.length).toBeGreaterThan(0);

      // Kiểm chuỗi i18n tiếng Anh cho 0.0.0.0
      useI18n().setPreviewLanguage('en-US');
      const wildcardEn = diagnoseCupNetwork(makeCupStatus({ bindAddr: '0.0.0.0:9443' }));
      expect(wildcardEn.kind).toBe('custom_addr');
      expect(wildcardEn.severity).toBe('warning');
      expect(wildcardEn.headline).not.toBe(wildcardVi.headline);
      expect(wildcardEn.headline).toContain('0.0.0.0:9443');
      expect(wildcardEn.headline).toContain('all network interfaces');
      useI18n().setPreviewLanguage('vi-VN');

      // IP công cộng 8.8.8.8:9443 -> KHÔNG được là private_lan_ready / ok / canProceed=true
      const publicIp = diagnoseCupNetwork(makeCupStatus({ bindAddr: '8.8.8.8:9443' }));
      expect(publicIp.kind).toBe('custom_addr');
      expect(publicIp.severity).toBe('warning');
      expect(publicIp.canProceed).toBe(false);
      expect(publicIp.headline).toContain('RFC1918');
      expect(publicIp.fixSteps.length).toBeGreaterThan(0);

      // bindAddr = null -> unknown / warning / canProceed=false
      const missingAddr = diagnoseCupNetwork(makeCupStatus({ bindAddr: null }));
      expect(missingAddr.kind).toBe('unknown');
      expect(missingAddr.severity).toBe('warning');
      expect(missingAddr.canProceed).toBe(false);
      expect(missingAddr.fixSteps.length).toBeGreaterThan(0);

      // Octet sai 192.168.999.1:9443 cũng không lọt vào private_lan_ready
      const badOctet = diagnoseCupNetwork(makeCupStatus({ bindAddr: '192.168.999.1:9443' }));
      expect(badOctet.kind).toBe('custom_addr');
      expect(badOctet.severity).toBe('warning');
      expect(badOctet.canProceed).toBe(false);
    });
  });

  // ── Lỗi 3: useWidgetAvatarControl.ts thiếu watch(toolPresentationActive) ──
  describe('Lỗi 3: useWidgetAvatarControl.ts xả hoạt ảnh chờ và khôi phục wander khi toolPresentationActive tắt', () => {
    it('xả pendingAvatarAnimationId và bật lại wander ngay khi toolPresentationActive chuyển true -> false', async () => {
      const engine: AvatarEngineApi = {
        setExpression: vi.fn(),
        setWander: vi.fn(),
        stopMoving: vi.fn(),
        setThinking: vi.fn(),
        playGesture: vi.fn(),
      };
      localStorage.setItem('liva_avatar_wander', 'on');
      const isThinking = ref(false);
      const toolPresentationActive = ref(true);
      const engineRef = ref<AvatarEngineApi | null>(engine);

      let api!: ReturnType<typeof useWidgetAvatarControl>;
      const Host = defineComponent({
        setup() {
          api = useWidgetAvatarControl({ isThinking, toolPresentationActive, engineRef });
          return () => h('div');
        },
      });
      const wrapper = mount(Host);

      // Đăng ký animation #1 (happy) trong lúc đang trình bày tool -> phải hoãn
      api.executeRegisteredAvatarAnimation(1);
      expect(engine.setExpression).not.toHaveBeenCalled();

      // Kết thúc trình bày tool (trong khi isThinking vẫn false) -> phải xả ngay animation chờ & bật wander
      toolPresentationActive.value = false;
      await nextTick();

      expect(engine.setExpression).toHaveBeenCalledWith('happy');
      expect(engine.setWander).toHaveBeenLastCalledWith(true);

      wrapper.unmount();
    });
  });

  // ── Lỗi 4: useGateway.ts gỡ đăng ký callback kiểm skill chết sau N4/N9 ──
  describe('Lỗi 4: useGateway.ts không còn xuất 4 callback kiểm skill chết sau N4/N9', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('đã gỡ onSkillCheckResult / offSkillCheckResult / onAllSkillsCheckComplete / offAllSkillsCheckComplete', async () => {
      const { useGateway } = await import('../src/composables/useGateway');
      const gw = useGateway() as Record<string, unknown>;
      expect('onSkillCheckResult' in gw).toBe(false);
      expect('offSkillCheckResult' in gw).toBe(false);
      expect('onAllSkillsCheckComplete' in gw).toBe(false);
      expect('offAllSkillsCheckComplete' in gw).toBe(false);
    });
  });
});
