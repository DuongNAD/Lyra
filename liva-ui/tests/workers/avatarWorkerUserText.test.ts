/** Đường worker: câu người dùng buồn phải nhả cử chỉ vui ngay, không đợi sad_comfort. */
import { describe, expect, it, vi } from 'vitest';
import type { AvatarAnimationApi } from '../../src/composables/useAvatarAnimation';

const state = vi.hoisted(() => ({ animation: null as unknown }));

vi.mock('../../src/composables/useAvatarAnimation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/composables/useAvatarAnimation')>();
  return { ...actual, useAvatarAnimation: () => (state.animation = actual.useAvatarAnimation()) };
});

describe('avatarWorker — USER_TEXT buồn', () => {
  it('nhả cử chỉ vui đang chạy; câu thường thì giữ nguyên', async () => {
    const before = (globalThis as { onmessage?: unknown }).onmessage;
    await import('../../src/workers/avatarWorker');
    const onmessage = (globalThis as unknown as { onmessage: (e: MessageEvent) => unknown }).onmessage;
    const send = (data: object) => onmessage({ data } as MessageEvent);
    const animation = () => state.animation as AvatarAnimationApi;
    await send({ type: 'PLAY_GESTURE', name: 'happy' });
    expect(animation().getActiveGesture?.()).toBe('happy');
    await send({ type: 'USER_TEXT', text: 'bạn tên gì' });
    expect(animation().getActiveGesture?.()).toBe('happy');
    await send({ type: 'USER_TEXT', text: 'hôm nay mình buồn quá' });
    expect(animation().getActiveGesture?.()).toBeNull();
    (globalThis as { onmessage?: unknown }).onmessage = before;
  });
});
