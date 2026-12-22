/**
 * ld12Lifecycle.test.ts — LD12-07 / LD12-10 / LD12-11 / LD12-14
 * Vòng đời listener + timer ở useGateway, SettingsView, MemoryViewer, TaskManager, TauriAdapter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';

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
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));

// ─── Gateway giả có ngữ nghĩa Set thật: off() không đối số xoá HẾT, như useGateway ───
const memoryResetCbs = new Set<(p: unknown) => void>();
const memoryUpdatedCbs = new Set<() => void>();
const taskPlanCbs = new Set<(p: { taskId: string; message: string; done: boolean }) => void>();
const sendMsgMock = vi.fn((_e: string, _p?: unknown): boolean => true);
const offTaskPlanSpy = vi.fn();

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => ({
    isConnected: ref(true),
    configData: ref({}),
    memoryData: ref({ l0: [], l0_5: '', facts: [], events: [], vectors: [] }),
    tasksList: ref([]),
    userProfile: ref({ name: 'u', language: 'vi-VN' }),
    observationConsent: ref({ granted: false, active: false, updatedAt: null }),
    updateConfig: vi.fn(),
    sendMsg: sendMsgMock,
    onMemoryResetResult: (cb: (p: unknown) => void) => {
      memoryResetCbs.add(cb);
      return () => memoryResetCbs.delete(cb);
    },
    offMemoryResetResult: (cb?: (p: unknown) => void) => {
      if (cb) memoryResetCbs.delete(cb);
      else memoryResetCbs.clear();
    },
    onMemoryUpdated: (cb: () => void) => {
      memoryUpdatedCbs.add(cb);
      return () => memoryUpdatedCbs.delete(cb);
    },
    offMemoryUpdated: (cb?: () => void) => {
      if (cb) memoryUpdatedCbs.delete(cb);
      else memoryUpdatedCbs.clear();
    },
    onTaskPlanReply: (cb: (p: { taskId: string; message: string; done: boolean }) => void) => {
      taskPlanCbs.add(cb);
      offTaskPlanSpy.mockClear();
      return () => {
        offTaskPlanSpy();
        taskPlanCbs.delete(cb);
      };
    },
  }),
}));

vi.mock('../../src/composables/useI18n', () => ({
  useI18n: () => ({ t: (k: string) => k, currentLang: ref('vi-VN') }),
}));
vi.mock('../../src/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import SettingsView from '../../src/components/dashboard/SettingsView.vue';
import MemoryViewer from '../../src/components/dashboard/MemoryViewer.vue';
import TaskManager from '../../src/components/dashboard/TaskManager.vue';

const foreign = () => {};

describe('LD12-11 — off*() của một màn không được xoá listener của màn khác', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    memoryResetCbs.clear();
    memoryUpdatedCbs.clear();
    taskPlanCbs.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('SettingsView: unmount chỉ gỡ callback của chính nó', async () => {
    const wrapper = mount(SettingsView, { global: { stubs: { ObservationConsentPanel: true } } });
    memoryResetCbs.add(foreign);
    await wrapper.get('.btn-danger').trigger('click'); // mở bước xem trước reset -> onMemoryResetResult(own)
    await nextTick();
    expect(memoryResetCbs.size).toBe(2);
    wrapper.unmount();
    expect(memoryResetCbs.has(foreign)).toBe(true);
    expect(memoryResetCbs.size).toBe(1);
  });

  it('MemoryViewer: unmount gỡ callback của mình, giữ listener màn khác, huỷ hết timer', async () => {
    const Host = defineComponent({
      setup: () => () => h(KeepAlive, null, { default: () => h(MemoryViewer) }),
    });
    memoryUpdatedCbs.add(foreign);
    const wrapper = mount(Host);
    await nextTick();
    expect(memoryUpdatedCbs.size).toBe(2); // foreign + của MemoryViewer
    expect(vi.getTimerCount()).toBeGreaterThan(0); // timer 600ms của refreshMemory đang treo
    wrapper.unmount();
    expect(memoryUpdatedCbs.has(foreign)).toBe(true);
    expect(memoryUpdatedCbs.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('LD12-10 — TaskManager gỡ đăng ký và huỷ timer khi unmount', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    taskPlanCbs.clear();
  });
  afterEach(() => vi.useRealTimers());

  it('gọi hàm huỷ của onTaskPlanReply và không còn get_tasks trễ sau unmount', async () => {
    const wrapper = mount(TaskManager);
    expect(taskPlanCbs.size).toBe(1);
    const cb = [...taskPlanCbs][0];
    cb({ taskId: 't1', message: 'xong', done: true }); // hẹn timer 3s đóng khung chat
    sendMsgMock.mockClear();
    wrapper.unmount();
    expect(offTaskPlanSpy).toHaveBeenCalledTimes(1);
    expect(taskPlanCbs.size).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sendMsgMock).not.toHaveBeenCalledWith('get_tasks');
  });
});

describe('LD12-14 — TauriAdapter.onGatewayReady trả hàm huỷ đăng ký', () => {
  beforeEach(() => vi.clearAllMocks());

  it('gọi UnlistenFn của listen(); huỷ trước khi listen resolve thì gỡ ngay khi resolve', async () => {
    const { TauriAdapter } = await import('../../src/platform/TauriAdapter');
    const unlisten = vi.fn();
    tauriListenSpy.mockResolvedValueOnce(unlisten);
    const off = new TauriAdapter().onGatewayReady(() => {});
    await new Promise((r) => setTimeout(r, 0));
    off();
    expect(unlisten).toHaveBeenCalledTimes(1);

    const late = vi.fn();
    let resolveListen: (fn: () => void) => void = () => {};
    tauriListenSpy.mockReturnValueOnce(new Promise<() => void>((r) => { resolveListen = r; }));
    const off2 = new TauriAdapter().onGatewayReady(() => {});
    off2(); // huỷ khi listen còn chờ
    await new Promise((r) => setTimeout(r, 0));
    resolveListen(late);
    await new Promise((r) => setTimeout(r, 0));
    expect(late).toHaveBeenCalledTimes(1);
  });
});
