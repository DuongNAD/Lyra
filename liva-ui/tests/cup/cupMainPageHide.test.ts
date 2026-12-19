/**
 * Kiểm thử điểm vào `cup-main.ts` (KA24): gắn `app.mount('#app')` và tự gọi
 * `app.unmount()` đúng một lần khi cửa sổ phát sự kiện `pagehide`.
 */
import { describe, expect, it, vi } from 'vitest';

const mountMock = vi.hoisted(() => vi.fn());
const unmountMock = vi.hoisted(() => vi.fn());
const createAppMock = vi.hoisted(() =>
  vi.fn(() => ({
    mount: mountMock,
    unmount: unmountMock,
  }))
);
const installFpsMock = vi.hoisted(() => vi.fn());
const isCupFpsHudEnabledMock = vi.hoisted(() => vi.fn(() => false));
const uninstallModelDiagMock = vi.hoisted(() => vi.fn());
const installModelDiagMock = vi.hoisted(() => vi.fn(() => uninstallModelDiagMock));

vi.mock('vue', () => ({
  createApp: createAppMock,
}));

vi.mock('../../src/cup/CupApp.vue', () => ({
  default: { name: 'MockCupApp' },
}));

vi.mock('../../src/cup/cupFpsMonitor', () => ({
  installCupFpsMonitorIfEnabled: installFpsMock,
  isCupFpsHudEnabled: isCupFpsHudEnabledMock,
}));

vi.mock('../../src/cup/cupModelDiagnostics', () => ({
  installCupModelDiagnosticsIfEnabled: installModelDiagMock,
}));

describe('cup-main.ts — vòng đời pagehide (KA24)', () => {
  it('khởi tạo CupApp, mount vào #app và tháo app đúng 1 lần khi nhận pagehide', async () => {
    vi.resetModules();
    await import('../../src/cup/cup-main');

    expect(installFpsMock).toHaveBeenCalledTimes(1);
    expect(installModelDiagMock).toHaveBeenCalledTimes(1);
    expect(createAppMock).toHaveBeenCalledTimes(1);
    expect(mountMock).toHaveBeenCalledWith('#app');
    expect(uninstallModelDiagMock).not.toHaveBeenCalled();
    expect(unmountMock).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pagehide'));

    expect(uninstallModelDiagMock).toHaveBeenCalledTimes(1);
    expect(unmountMock).toHaveBeenCalledTimes(1);
  });
});
