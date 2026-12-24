import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HoloDecor from '../../src/components/HoloDecor.vue';
import type { HoloGesture } from '../../src/utils/holoScreen';

const make = (gesture: HoloGesture | null = null, state: 'loading' | 'done' | 'error' = 'loading') => mount(HoloDecor, {
  props: { state, side: 'left' as const, act: { gesture, seq: 1 }, reducedMotion: false },
});
const picked = (w: ReturnType<typeof make>) => w.findAll('.holo-decor__row').findIndex((r) => r.classes().includes('holo-decor__row--picked'));
const bars = (w: ReturnType<typeof make>) => w.findAll('.holo-decor__bar').map((b) => b.attributes('d')).join('|');

describe('HoloDecor', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('Lyra chạm: có gợn sáng, mỗi nhịp chạm chọn một hàng khác', async () => {
    const w = make('holo_touch');
    expect(w.findAll('.holo-decor__ripple')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(540);
    expect(picked(w)).toBe(-1);
    await vi.advanceTimersByTimeAsync(20);
    const first = picked(w);
    expect(first).toBeGreaterThanOrEqual(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(picked(w)).not.toBe(first);
    w.unmount();
  });

  it('Lyra vuốt thì sang trang khác; chỉ thì nối đầu ngón tới một hàng rồi thôi', async () => {
    const w = make();
    const old = bars(w);
    await w.setProps({ act: { gesture: 'holo_swipe', seq: 2 } });
    expect(w.find('.holo-decor__trail').exists()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bars(w)).not.toBe(old);
    await w.setProps({ act: { gesture: 'holo_point', seq: 3 } });
    await vi.advanceTimersByTimeAsync(500);
    expect(w.find('.holo-decor__link').exists()).toBe(true);
    expect(picked(w)).toBe(2);
    await vi.advanceTimersByTimeAsync(1_800);
    expect(w.find('.holo-decor__link').exists()).toBe(false);
    w.unmount();
  });

  it('đang làm thì ở lại, xong thì tự báo đóng; gỡ ra thì không còn hẹn giờ', async () => {
    const w = make();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.emitted('close')).toBeUndefined();
    await w.setProps({ state: 'done' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.emitted('close')).toHaveLength(1);
    await w.setProps({ state: 'error', act: { gesture: 'holo_point', seq: 5 } });
    w.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
