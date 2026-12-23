/** Đường worker: giảm chuyển động và "đang gõ" do luồng chính báo sang; đóng thì dọn con bướm. */
import { describe, expect, it, vi } from 'vitest';

const spy = vi.hoisted(() => ({
  host: null as null | { isCalm?: () => boolean },
  typed: vi.fn(),
  butterflyDispose: vi.fn(),
}));

vi.mock('../../src/utils/avatarDirectorRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/avatarDirectorRuntime')>();
  return {
    ...actual,
    createDirectorRuntime: (host: Parameters<typeof actual.createDirectorRuntime>[0]) => {
      spy.host = host;
      return { ...actual.createDirectorRuntime(host), typed: spy.typed };
    },
  };
});

vi.mock('../../src/utils/avatarButterfly', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/avatarButterfly')>();
  return { ...actual, createButterfly: () => ({ ...actual.createButterfly(), dispose: spy.butterflyDispose }) };
});

describe('avatarWorker — tín hiệu từ luồng chính', () => {
  it('giảm chuyển động thì diễn thưa; có gõ thì báo đạo diễn; DISPOSE dọn con bướm', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    vi.stubGlobal('close', vi.fn());
    vi.stubGlobal('postMessage', vi.fn());
    const before = (globalThis as { onmessage?: unknown }).onmessage;
    await import('../../src/workers/avatarWorker');
    const onmessage = (globalThis as unknown as { onmessage: (e: MessageEvent) => unknown }).onmessage;
    const send = (data: object) => onmessage({ data } as MessageEvent);

    expect(spy.host?.isCalm?.()).toBe(false);
    // jsdom không có WebGL nên INIT dừng giữa chừng; cờ được ghi trước đó.
    await send({ type: 'INIT', canvas: {}, width: 1, height: 1, dpr: 1, reducedMotion: true });
    expect(spy.host?.isCalm?.()).toBe(true);

    await send({ type: 'USER_TYPING' });
    expect(spy.typed).toHaveBeenCalledOnce();

    await send({ type: 'DISPOSE' });
    expect(spy.butterflyDispose).toHaveBeenCalledOnce();
    (globalThis as { onmessage?: unknown }).onmessage = before;
    vi.unstubAllGlobals();
  });
});
