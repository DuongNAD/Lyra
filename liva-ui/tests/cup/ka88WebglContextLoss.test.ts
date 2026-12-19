import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rendererSpy = vi.hoisted(() => ({
  events: [] as string[],
  renderCount: 0,
  lastInstance: null as null | {
    setSize: ReturnType<typeof vi.fn>;
    setPixelRatio: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    forceContextLoss: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three');
  class SpyWebGLRenderer {
    domElement = {} as HTMLCanvasElement;
    toneMapping = 0;
    outputColorSpace = '';
    capabilities = { isWebGL2: true };
    info = { render: { calls: 0 } };
    setClearColor = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn(() => {
      rendererSpy.renderCount += 1;
      rendererSpy.events.push('render');
    });
    getContext = vi.fn(() => ({ finish: vi.fn() }));
    dispose = vi.fn(() => {
      rendererSpy.events.push('renderer.dispose');
    });
    forceContextLoss = vi.fn(() => {
      rendererSpy.events.push('renderer.forceContextLoss');
    });
    constructor() {
      rendererSpy.lastInstance = {
        setSize: this.setSize,
        setPixelRatio: this.setPixelRatio,
        render: this.render,
        dispose: this.dispose,
        forceContextLoss: this.forceContextLoss,
      };
    }
  }
  return { ...actual, WebGLRenderer: SpyWebGLRenderer };
});

import {
  attachWebglContextGuard,
  type WebglEventLike,
} from '../../src/utils/avatarWebglContext';
import { use3DModel } from '../../src/composables/use3DModel';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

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
    rendererSpy.events.push(`removeEventListener:${type}`);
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
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rendererSpy.events = [];
    rendererSpy.renderCount = 0;
    rendererSpy.lastInstance = null;
  });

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

    guard.markFrameRendered();
    expect(events).toEqual([]);

    const ev = canvas.dispatch('webglcontextlost');
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(guard.isContextLost()).toBe(true);
    expect(alertVisible).toBe(true);
    expect(events).toEqual(['lost:1']);

    guard.markFrameRendered();
    expect(alertVisible).toBe(true);

    canvas.dispatch('webglcontextrestored');
    expect(guard.isContextLost()).toBe(false);
    expect(guard.isAwaitingFirstRestoredFrame()).toBe(true);
    expect(alertVisible).toBe(true);
    expect(events).toEqual(['lost:1', 'restored:1']);

    guard.markFrameRendered();
    expect(guard.isAwaitingFirstRestoredFrame()).toBe(false);
    expect(alertVisible).toBe(false);
    expect(events).toEqual(['lost:1', 'restored:1', 'firstFrame:1']);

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
    canvas.dispatch('webglcontextlost');
    guard.markFrameRendered();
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

    canvas.dispatch('webglcontextrestored');
    guard.markFrameRendered();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();
  });

  it('use3DModel xử lý trọn vòng đời lost -> restored -> frame -> lost -> dispose (tháo listener trước forceContextLoss)', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const cancelRaf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    const canvas = new FakeEventTarget();
    const onLost = vi.fn();
    const onRestored = vi.fn();
    const model = use3DModel(undefined, {
      onWebglContextLost: onLost,
      onWebglContextRestored: onRestored,
    });

    model.initRenderer(canvas as unknown as HTMLCanvasElement, 400, 700);
    model.startRenderLoop();
    expect(rendererSpy.renderCount).toBe(1);

    // Mất ngữ cảnh: dừng rAF, bật cảnh báo
    const lostEv = canvas.dispatch('webglcontextlost');
    expect(lostEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(cancelRaf).toHaveBeenCalled();
    expect(model.webglContextLost?.value).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);

    // Khôi phục ngữ cảnh: chưa xoá cảnh báo cho tới khi render khung đầu
    const rendersBeforeRestore = rendererSpy.renderCount;
    canvas.dispatch('webglcontextrestored');
    expect(onRestored).toHaveBeenCalledTimes(1); // khung đầu render đồng bộ trong startRenderLoop()
    expect(rendererSpy.renderCount).toBeGreaterThan(rendersBeforeRestore);
    expect(model.webglContextLost?.value).toBe(false);

    // Mất lại rồi dispose trong lúc đang mất: tháo cả 2 listener TRƯỚC forceContextLoss()
    canvas.dispatch('webglcontextlost');
    expect(model.webglContextLost?.value).toBe(true);
    rendererSpy.events = [];
    model.dispose();

    const rmLost = rendererSpy.events.indexOf('removeEventListener:webglcontextlost');
    const rmRestored = rendererSpy.events.indexOf('removeEventListener:webglcontextrestored');
    const forceLoss = rendererSpy.events.indexOf('renderer.forceContextLoss');
    expect(rmLost).toBeGreaterThan(-1);
    expect(rmRestored).toBeGreaterThan(-1);
    expect(forceLoss).toBeGreaterThan(-1);
    expect(rmLost).toBeLessThan(forceLoss);
    expect(rmRestored).toBeLessThan(forceLoss);
  });

  it('useAvatarWorkerBridge cập nhật webglContextLost cho cả đường worker lẫn đường fallback', async () => {
    // 1. Đường worker
    let activeWorker: {
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: ((ev: ErrorEvent) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
      removeEventListener: ReturnType<typeof vi.fn>;
    } | null = null;
    vi.stubGlobal('OffscreenCanvas', class MockOffscreen {
      width = 400;
      height = 700;
      getContext() {
        return null;
      }
    });
    vi.stubGlobal('Worker', class DummyWorker {});
    const origProtoTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      return { width: 400, height: 700 } as unknown as OffscreenCanvas;
    };
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'transferControlToOffscreen', {
      value: () => ({ width: 400, height: 700 }) as unknown as OffscreenCanvas,
      configurable: true,
    });

    try {
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => {
          activeWorker = {
            onmessage: null,
            onerror: null,
            postMessage: vi.fn(),
            terminate: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          };
          return activeWorker as unknown as Worker;
        },
      });

      await bridge.initRenderer(canvas, 400, 700);
      expect(activeWorker).not.toBeNull();
      expect(bridge.webglContextLost.value).toBe(false);

      activeWorker!.onmessage?.({
        data: { type: 'WEBGL_CONTEXT_LOST', lossCount: 1, restoreCount: 0 },
      } as MessageEvent);
      expect(bridge.webglContextLost.value).toBe(true);

      activeWorker!.onmessage?.({
        data: { type: 'WEBGL_CONTEXT_RESTORED', lossCount: 1, restoreCount: 1 },
      } as MessageEvent);
      expect(bridge.webglContextLost.value).toBe(false);
      bridge.dispose();
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = origProtoTransfer;
    }

    // 2. Đường fallback (use3DModel)
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const fallbackCanvas = new FakeEventTarget();
    const fallbackBridge = useAvatarWorkerBridge({ forceFallback: true });
    await fallbackBridge.initRenderer(fallbackCanvas as unknown as HTMLCanvasElement, 400, 700);
    await vi.waitFor(() => {
      expect(fallbackCanvas.listenerCount('webglcontextlost')).toBe(1);
    });
    fallbackBridge.startRenderLoop();

    fallbackCanvas.dispatch('webglcontextlost');
    expect(fallbackBridge.webglContextLost.value).toBe(true);
    fallbackCanvas.dispatch('webglcontextrestored');
    expect(fallbackBridge.webglContextLost.value).toBe(false);
    fallbackBridge.dispose();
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
