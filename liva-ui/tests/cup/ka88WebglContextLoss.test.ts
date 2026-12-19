import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attachWebglContextGuard,
  type WebglEventLike,
} from '../../src/utils/avatarWebglContext';

class FakeEventTarget {
  private readonly listeners = new Map<string, Array<(ev: WebglEventLike) => void>>();

  addEventListener(type: string, listener: (ev: WebglEventLike) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: (ev: WebglEventLike) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatch(type: string): { preventDefault: ReturnType<typeof vi.fn> } {
    const preventDefault = vi.fn();
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb({ preventDefault });
    }
    return { preventDefault };
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }
}

describe('KA88 (N85) — avatarWebglContext guard state machine', () => {
  it('đang vẽ -> mất (preventDefault, dừng, báo cảnh báo) -> khôi phục (chưa xoá cảnh báo) -> vẽ xong 1 khung -> xoá cảnh báo', () => {
    const canvas = new FakeEventTarget();
    const events: string[] = [];
    let alertVisible = false;

    const guard = attachWebglContextGuard(canvas, {
      onContextLost: (s) => {
        alertVisible = true;
        events.push(`lost:${s.lossCount}`);
      },
      onContextRestored: (s) => {
        events.push(`restored:${s.restoreCount}`);
      },
      onFirstFrameAfterRestore: (s) => {
        alertVisible = false;
        events.push(`firstFrame:${s.restoreCount}`);
      },
    });

    expect(canvas.listenerCount('webglcontextlost')).toBe(1);
    expect(canvas.listenerCount('webglcontextrestored')).toBe(1);

    // Khung vẽ bình thường khi chưa mất ngữ cảnh không phát onFirstFrameAfterRestore
    guard.markFrameRendered();
    expect(events).toEqual([]);

    // Mất ngữ cảnh
    const ev = canvas.dispatch('webglcontextlost');
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(guard.isContextLost()).toBe(true);
    expect(alertVisible).toBe(true);
    expect(events).toEqual(['lost:1']);

    // Không thể xoá cảnh báo khi vẫn đang lost
    guard.markFrameRendered();
    expect(alertVisible).toBe(true);

    // Khôi phục ngữ cảnh -> CHƯA xoá cảnh báo cho tới khi một khung vẽ hoàn tất
    canvas.dispatch('webglcontextrestored');
    expect(guard.isContextLost()).toBe(false);
    expect(guard.isAwaitingFirstRestoredFrame()).toBe(true);
    expect(alertVisible).toBe(true);
    expect(events).toEqual(['lost:1', 'restored:1']);

    // Vẽ thành công khung đầu tiên -> XÓA cảnh báo
    guard.markFrameRendered();
    expect(guard.isAwaitingFirstRestoredFrame()).toBe(false);
    expect(alertVisible).toBe(false);
    expect(events).toEqual(['lost:1', 'restored:1', 'firstFrame:1']);

    // Khung kế tiếp không phát lại
    guard.markFrameRendered();
    expect(events).toEqual(['lost:1', 'restored:1', 'firstFrame:1']);
  });

  it('mất lặp lại nhiều lần (kể cả mất liên tiếp trước khi khôi phục) đều nhất quán', () => {
    const canvas = new FakeEventTarget();
    const events: string[] = [];
    const guard = attachWebglContextGuard(canvas, {
      onContextLost: (s) => events.push(`lost:${s.lossCount}`),
      onContextRestored: (s) => events.push(`restored:${s.restoreCount}`),
      onFirstFrameAfterRestore: (s) => events.push(`frame:${s.restoreCount}`),
    });

    canvas.dispatch('webglcontextlost');
    canvas.dispatch('webglcontextlost');
    canvas.dispatch('webglcontextrestored');
    canvas.dispatch('webglcontextlost'); // mất lại trước khi kịp vẽ khung đầu
    guard.markFrameRendered(); // bị chặn vì đang lost
    canvas.dispatch('webglcontextrestored');
    guard.markFrameRendered();

    expect(events).toEqual([
      'lost:1',
      'lost:2',
      'restored:1',
      'lost:3',
      'restored:2',
      'frame:2',
    ]);
    expect(guard.getState()).toMatchObject({
      lossCount: 3,
      restoreCount: 2,
      contextLost: false,
      awaitingFirstRestoredFrame: false,
    });
  });

  it('detach() trong lúc đang mất tháo hết listener và bỏ qua mọi sự kiện muộn', () => {
    const canvas = new FakeEventTarget();
    const onLost = vi.fn();
    const onRestored = vi.fn();
    const onFrame = vi.fn();
    const guard = attachWebglContextGuard(canvas, {
      onContextLost: onLost,
      onContextRestored: onRestored,
      onFirstFrameAfterRestore: onFrame,
    });

    canvas.dispatch('webglcontextlost');
    expect(onLost).toHaveBeenCalledTimes(1);

    guard.detach();
    expect(canvas.listenerCount('webglcontextlost')).toBe(0);
    expect(canvas.listenerCount('webglcontextrestored')).toBe(0);

    // Sự kiện muộn (nếu trình duyệt đã xếp hàng trước khi tháo) vẫn bị bỏ qua
    canvas.dispatch('webglcontextrestored');
    guard.markFrameRendered();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();
  });

  it('cả avatarWorker.ts lẫn use3DModel.ts đều gắn guard chung và detach() TRƯỚC forceContextLoss()', () => {
    const workerSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/workers/avatarWorker.ts'),
      'utf8',
    );
    const composableSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/composables/use3DModel.ts'),
      'utf8',
    );

    for (const [label, src] of [
      ['avatarWorker.ts', workerSrc],
      ['use3DModel.ts', composableSrc],
    ] as const) {
      expect(src, label).toContain('attachWebglContextGuard(');
      expect(src, label).toContain('webglContextGuard?.markFrameRendered()');
      const detachIdx = src.lastIndexOf('webglContextGuard.detach()');
      const forceLossIdx = src.lastIndexOf('renderer.forceContextLoss()');
      expect(detachIdx, `${label} phải detach()`).toBeGreaterThan(-1);
      expect(forceLossIdx, `${label} phải có forceContextLoss()`).toBeGreaterThan(-1);
      expect(detachIdx, `${label} phải detach() TRƯỚC forceContextLoss()`).toBeLessThan(forceLossIdx);
    }
  });
});
