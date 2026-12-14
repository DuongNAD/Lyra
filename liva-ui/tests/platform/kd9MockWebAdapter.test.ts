import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockWebAdapter } from '../../src/platform/MockWebAdapter';

describe('KD9 — MockWebAdapter vòng đời cửa sổ, vault và IPC Cốc Lyra', () => {
  beforeEach(() => {
    document.body.className = '';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gắn lớp web-mock-mode, xử lý getWindowSize, toggleGhostMode, minimizeToTray, quitApp và onGatewayReady', async () => {
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const adapter = new MockWebAdapter();

    expect(adapter.platformName).toBe('web');
    expect(document.body.classList.contains('web-mock-mode')).toBe(true);

    const size = await adapter.getWindowSize();
    expect(size).toEqual({ width: window.innerWidth, height: window.innerHeight });

    await expect(adapter.toggleGhostMode(true)).resolves.toBeUndefined();
    await expect(adapter.minimizeToTray()).resolves.toBeUndefined();
    await adapter.quitApp();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const onReady = vi.fn();
    adapter.onGatewayReady(onReady);
    expect(onReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(onReady).toHaveBeenCalledWith(0, null);
  });

  it('quản lý vault secret giả lập và từ chối bí mật rỗng (fail-closed)', async () => {
    const adapter = new MockWebAdapter();

    await expect(adapter.hasVaultSecret('openai_key')).resolves.toBe(false);
    await expect(adapter.storeVaultSecret('openai_key', '')).rejects.toThrow(
      'vault secret must not be empty',
    );
    await adapter.storeVaultSecret('openai_key', 'mock-value');
    await expect(adapter.hasVaultSecret('openai_key')).resolves.toBe(true);

    await adapter.deleteVaultSecret('openai_key');
    await expect(adapter.hasVaultSecret('openai_key')).resolves.toBe(false);
  });

  it('xử lý voice_subscribe, lệnh lạ, và toàn bộ luồng ghép đôi / huỷ / gỡ / đặt lại Cốc', async () => {
    const adapter = new MockWebAdapter();

    await expect(adapter.invokeBackend('voice_subscribe')).resolves.toEqual({ success: true });
    await expect(adapter.invokeBackend('unknown_command')).resolves.toBeNull();
    await expect(
      adapter.invokeBackend('native_ipc_call', { command: 'custom:ping' }),
    ).resolves.toEqual({ success: true });
    // Thiếu args hoàn toàn -> nhánh fallback command='' & payload={}
    await expect(adapter.invokeBackend('native_ipc_call')).resolves.toEqual({ success: true });

    // 1. Trạng thái ban đầu: 1 thiết bị Cốc đã ghép đôi
    const initialStatus = (await adapter.invokeBackend('native_ipc_call', {
      command: 'cup:status',
    })) as Record<string, unknown>;
    expect(initialStatus.connected).toBe(true);
    expect(initialStatus.activeDeviceId).toBe('cup-pi-desk-01');
    expect(initialStatus.lastPresence).not.toBeNull();

    // 2. Mở phiên ghép đôi với host tuỳ chỉnh và host mặc định
    const pairCustom = (await adapter.invokeBackend('native_ipc_call', {
      command: 'cup:pair_start',
      payload: { host: ' 192.168.1.50 ' },
    })) as { qrUri: string; code: string };
    expect(pairCustom.qrUri).toContain('host=192.168.1.50');

    const pairDefault = (await adapter.invokeBackend('native_ipc_call', {
      command: 'cup:pair_start',
      payload: { host: '   ' },
    })) as { qrUri: string };
    expect(pairDefault.qrUri).toContain('host=127.0.0.1');

    // 3. Huỷ ghép đôi 2 lần: lần 1 wasOpen=true, lần 2 wasOpen=false
    await expect(
      adapter.invokeBackend('native_ipc_call', { command: 'cup:pair_cancel' }),
    ).resolves.toEqual({ cancelled: true, wasOpen: true });
    await expect(
      adapter.invokeBackend('native_ipc_call', { command: 'cup:pair_cancel' }),
    ).resolves.toEqual({ cancelled: true, wasOpen: false });

    // 4. Gỡ thiết bị không tồn tại -> unpaired=false; gỡ thiết bị đang khớp -> unpaired=true
    await expect(
      adapter.invokeBackend('native_ipc_call', {
        command: 'cup:unpair',
        payload: { deviceId: 'not-found' },
      }),
    ).resolves.toEqual({
      unpaired: false,
      removedDeviceIds: [],
      disconnectedActive: false,
    });

    await expect(
      adapter.invokeBackend('native_ipc_call', {
        command: 'cup:unpair',
        payload: { deviceId: 'cup-pi-desk-01' },
      }),
    ).resolves.toEqual({
      unpaired: true,
      removedDeviceIds: ['cup-pi-desk-01'],
      disconnectedActive: true,
    });

    // Sau khi gỡ hết -> cup:status trả activeDeviceId=null & lastPresence=null
    const emptyStatus = (await adapter.invokeBackend('native_ipc_call', {
      command: 'cup:status',
    })) as Record<string, unknown>;
    expect(emptyStatus.connected).toBe(false);
    expect(emptyStatus.activeDeviceId).toBeNull();
    expect(emptyStatus.activeDeviceName).toBeNull();
    expect(emptyStatus.lastPresence).toBeNull();

    // 5. cup:reset_trust_store fail-closed khi confirm !== true
    await expect(
      adapter.invokeBackend('native_ipc_call', {
        command: 'cup:reset_trust_store',
        payload: { confirm: false },
      }),
    ).rejects.toThrow('confirm=true');

    // Khi confirm=true -> reset thành công, xoá danh sách & đóng pairingOpen
    const adapter2 = new MockWebAdapter();
    await adapter2.invokeBackend('native_ipc_call', { command: 'cup:pair_start' });
    const resetRes = (await adapter2.invokeBackend('native_ipc_call', {
      command: 'cup:reset_trust_store',
      payload: { confirm: true },
    })) as Record<string, unknown>;
    expect(resetRes.reset).toBe(true);
    expect(resetRes.backupFileName).toBe('cup_trust.enc.bak-mock');
    expect(resetRes.requiresRepair).toBe(true);

    const statusAfterReset = (await adapter2.invokeBackend('native_ipc_call', {
      command: 'cup:status',
    })) as Record<string, unknown>;
    expect(statusAfterReset.pairingOpen).toBe(false);
    expect(statusAfterReset.connected).toBe(false);

    // 6. cup:unpair với all=true
    const adapter3 = new MockWebAdapter();
    await expect(
      adapter3.invokeBackend('native_ipc_call', {
        command: 'cup:unpair',
        payload: { all: true },
      }),
    ).resolves.toEqual({
      unpaired: true,
      removedDeviceIds: ['cup-pi-desk-01'],
      disconnectedActive: true,
    });
  });
});
