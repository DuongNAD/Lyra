/**
 * ld12GatewayStream.test.ts — LD12-07 trên useGateway thật (Tauri IPC giả).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('liva-common', () => ({}));

const tauriInvokeSpy = vi.fn();
const tauriListenSpy = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => tauriInvokeSpy(...args),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => tauriListenSpy(...args),
}));

const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
};

describe('useGateway — LD12-07', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });
  afterEach(() => vi.useRealTimers());

  it('stream: invoke trả về mà không có gói done -> listener được gỡ sau khoảng ân hạn, không đợi 300s', async () => {
    const unlisten = vi.fn();
    tauriListenSpy.mockResolvedValue(unlisten);
    tauriInvokeSpy.mockResolvedValue({ success: true });
    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();
    gw.sendMsg('task_plan_chat', { taskId: 't', stream: true });
    await tick();
    expect(tauriListenSpy).toHaveBeenCalled();
    expect(unlisten).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unlisten).toHaveBeenCalledTimes(1);
    gw.destroy();
    expect(unlisten).toHaveBeenCalledTimes(1); // không gỡ hai lần
  });

  it('stream: gói done đến muộn sau khi invoke trả về vẫn được xử lý và gỡ đúng một lần', async () => {
    let cb: ((e: { payload: unknown }) => void) | null = null;
    const unlisten = vi.fn();
    tauriListenSpy.mockImplementation(async (_n: string, c: (e: { payload: unknown }) => void) => {
      cb = c;
      return unlisten;
    });
    tauriInvokeSpy.mockResolvedValue({ success: true });
    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();
    const reply = vi.fn();
    gw.onTaskPlanReply(reply);
    gw.sendMsg('task_plan_chat', { taskId: 't', stream: true });
    await tick();
    cb!({ payload: { token: 'cuối', done: true } });
    expect(reply).toHaveBeenCalledWith({ taskId: 't', message: 'cuối', done: true });
    expect(unlisten).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('sendMsgAsync consent:*: consent:changed đến giữa lúc gửi và lúc trả lời không bị phản hồi cũ đè', async () => {
    let consentCb: ((e: { payload: unknown }) => void) | null = null;
    tauriListenSpy.mockImplementation(async (name: string, c: (e: { payload: unknown }) => void) => {
      if (name === 'consent:changed') consentCb = c;
      return vi.fn();
    });
    let resolveGrant: (v: unknown) => void = () => {};
    tauriInvokeSpy.mockImplementation((_c: string, args?: { command?: string }) =>
      args?.command === 'consent:grant'
        ? new Promise((r) => { resolveGrant = r; })
        : Promise.resolve({ granted: false, active: false }),
    );
    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();
    gw.init();
    await tick();
    expect(consentCb).not.toBeNull();
    const p = gw.sendMsgAsync('consent:grant');
    await tick();
    consentCb!({ payload: { granted: true, active: true, pausedReason: null } });
    expect(gw.observationConsent.value.active).toBe(true);
    resolveGrant({ granted: true, active: false, pausedReason: null });
    await p;
    expect(gw.observationConsent.value.active).toBe(true);
    gw.destroy();
  });

  it('sendMsg: nạp @tauri-apps/api/core thất bại -> đi vào đường báo lỗi thay vì unhandled rejection', async () => {
    vi.doMock('@tauri-apps/api/core', () => {
      throw new Error('core load failed');
    });
    const { useGateway } = await import('../../src/composables/useGateway');
    const gw = useGateway();
    const cb = vi.fn();
    gw.onMemoryResetResult(cb);
    expect(gw.sendMsg('reset_memory', { dryRun: true })).toBe(true);
    await tick();
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });
});
