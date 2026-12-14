/**
 * Kiểm thử KA24: giải phóng WebGL + avatarWorker khi tài liệu nhận `pagehide`
 * (nạp lại trang / rời trang) mà không đổi hành vi lúc trang còn mở hay chỉ ẩn tab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';

const rendererCalls = vi.hoisted(() => ({
  order: [] as string[],
  finishShouldThrow: false,
  lastInstance: null as null | {
    dispose: ReturnType<typeof vi.fn>;
    forceContextLoss: ReturnType<typeof vi.fn>;
    finish: ReturnType<typeof vi.fn>;
  },
}));

const gltfLoadMock = vi.hoisted(() => vi.fn());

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
    render = vi.fn();
    finish = vi.fn(() => {
      rendererCalls.order.push('gl.finish');
      if (rendererCalls.finishShouldThrow) {
        throw new Error('context already lost');
      }
    });
    getContext = vi.fn(() => ({ finish: this.finish }));
    dispose = vi.fn(() => {
      rendererCalls.order.push('renderer.dispose');
    });
    forceContextLoss = vi.fn(() => {
      rendererCalls.order.push('renderer.forceContextLoss');
    });

    constructor() {
      rendererCalls.lastInstance = {
        dispose: this.dispose,
        forceContextLoss: this.forceContextLoss,
        finish: this.finish,
      };
    }
  }
  return {
    ...actual,
    WebGLRenderer: SpyWebGLRenderer,
  };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class MockGLTFLoader {
    register() {
      return this;
    }
    load(
      url: string,
      onLoad: (gltf: unknown) => void,
      onProgress?: (ev: ProgressEvent) => void,
      onError?: (err: unknown) => void
    ) {
      gltfLoadMock(url, onLoad, onProgress, onError);
    }
  },
}));

vi.mock('@pixiv/three-vrm', () => ({
  VRMLoaderPlugin: class MockVRMLoaderPlugin {},
  VRMUtils: {
    removeUnnecessaryVertices: vi.fn(),
    removeUnnecessaryJoints: vi.fn(),
    combineSkeletons: vi.fn(),
    rotateVRM0: vi.fn(),
  },
}));

import { installCupPageHideTeardown } from '../../src/cup/cupLifecycle';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';
import { use3DModel } from '../../src/composables/use3DModel';

function createPlainProductionWorker(orderLog: string[]) {
  const posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];
  let terminated = 0;

  // Chủ ý dùng hàm thường (KHÔNG dùng vi.fn()) cho `terminate` để đi đúng nhánh production
  // (`typeof terminate.mock === 'undefined'`), đảm bảo test bắt được lỗi nếu `pagehide`
  // còn lệ thuộc vào `setTimeout(..., 200)`.
  const worker = {
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onmessageerror: null as ((ev: MessageEvent) => void) | null,
    onerror: null as ((ev: ErrorEvent) => void) | null,
    postMessage(message: unknown, transfer?: Transferable[]) {
      posted.push({ message, transfer });
      const msgType = (message as { type?: string })?.type ?? 'UNKNOWN';
      orderLog.push(`postMessage:${msgType}`);
    },
    terminate() {
      terminated += 1;
      orderLog.push('worker.terminate');
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };

  return {
    worker: worker as unknown as Worker,
    posted,
    getTerminatedCount: () => terminated,
  };
}

function createTransferableCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'transferControlToOffscreen', {
    value: () => ({ width: 400, height: 700 }) as unknown as OffscreenCanvas,
    configurable: true,
  });
  return canvas;
}

describe('KA24 — giải phóng WebGL và avatarWorker khi pagehide', () => {
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const originalWorker = globalThis.Worker;
  const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
  const originalPostMessage = globalThis.postMessage;
  const originalOnMessage = (globalThis as { onmessage?: unknown }).onmessage;
  const originalClose = (globalThis as { close?: unknown }).close;

  beforeEach(() => {
    rendererCalls.order = [];
    rendererCalls.finishShouldThrow = false;
    rendererCalls.lastInstance = null;
    gltfLoadMock.mockReset();

    (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = class MockOffscreen {
      width = 400;
      height = 700;
      getContext() {
        return null;
      }
    };
    (globalThis as unknown as { Worker: unknown }).Worker = class DummyWorker {};
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      return { width: 400, height: 700 } as unknown as OffscreenCanvas;
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas =
      originalOffscreenCanvas;
    (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
    HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
    globalThis.postMessage = originalPostMessage;
    (globalThis as { onmessage?: unknown }).onmessage = originalOnMessage;
    (globalThis as { close?: unknown }).close = originalClose;
  });

  describe('installCupPageHideTeardown', () => {
    it('gọi onTeardown đúng 1 lần khi phát pagehide và tự gỡ bộ nghe', () => {
      const target = new EventTarget();
      const onTeardown = vi.fn();

      installCupPageHideTeardown(onTeardown, target);

      target.dispatchEvent(new Event('pagehide'));
      target.dispatchEvent(new Event('pagehide'));

      expect(onTeardown).toHaveBeenCalledTimes(1);

      // Kể cả khi target không gỡ listener, guard `active` vẫn chặn chạy lặp
      let savedListener: EventListener | null = null;
      const stubbornTarget = {
        addEventListener: (_t: 'pagehide', fn: EventListener) => {
          savedListener = fn;
        },
        removeEventListener: vi.fn(),
      };
      const onStubborn = vi.fn();
      installCupPageHideTeardown(onStubborn, stubbornTarget);
      savedListener?.(new Event('pagehide'));
      savedListener?.(new Event('pagehide'));
      expect(onStubborn).toHaveBeenCalledTimes(1);
    });

    it('hàm detach ngăn onTeardown chạy và an toàn khi gọi lặp', () => {
      const target = new EventTarget();
      const onTeardown = vi.fn();

      const detach = installCupPageHideTeardown(onTeardown, target);
      detach();
      detach();

      target.dispatchEvent(new Event('pagehide'));
      expect(onTeardown).not.toHaveBeenCalled();
    });

    it('an toàn khi target là null và hỗ trợ target mặc định window', () => {
      const detachNull = installCupPageHideTeardown(() => {}, null);
      expect(() => detachNull()).not.toThrow();

      const onWindowTeardown = vi.fn();
      const detachWin = installCupPageHideTeardown(onWindowTeardown);
      window.dispatchEvent(new Event('pagehide'));
      expect(onWindowTeardown).toHaveBeenCalledTimes(1);
      detachWin();
    });
  });

  describe('useAvatarWorkerBridge — đường huỷ pagehide', () => {
    it('gửi DISPOSE rồi gọi worker.terminate() đồng bộ ngay trên pagehide (không đợi 200ms)', () => {
      const order: string[] = [];
      const mockW = createPlainProductionWorker(order);
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => mockW.worker,
      });

      const canvas = createTransferableCanvas();
      expect(bridge.initBridge(canvas, 400, 700)).toBe(true);
      expect(bridge.isWorkerActive.value).toBe(true);
      order.length = 0;

      // Phát pagehide như trình duyệt lúc reload / page.goto
      window.dispatchEvent(new Event('pagehide'));

      // Phải gửi DISPOSE trước rồi gọi terminate() ngay trong cùng tick (đồng bộ)
      expect(order).toEqual(['postMessage:DISPOSE', 'worker.terminate']);
      expect(mockW.getTerminatedCount()).toBe(1);
      expect(bridge.isWorkerActive.value).toBe(false);
      expect(mockW.worker.onmessage).toBeNull();
      expect(mockW.worker.onerror).toBeNull();

      // Phát pagehide lần 2 không được gọi lại
      window.dispatchEvent(new Event('pagehide'));
      expect(mockW.getTerminatedCount()).toBe(1);
    });

    it('visibilitychange hidden/visible KHÔNG gửi DISPOSE và KHÔNG terminate worker', () => {
      const order: string[] = [];
      const mockW = createPlainProductionWorker(order);
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => mockW.worker,
      });

      const canvas = createTransferableCanvas();
      expect(bridge.initBridge(canvas, 400, 700)).toBe(true);
      order.length = 0;

      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));

      expect(order).toEqual(['postMessage:VISIBILITY_CHANGE', 'postMessage:VISIBILITY_CHANGE']);
      expect(mockW.getTerminatedCount()).toBe(0);
      expect(bridge.isWorkerActive.value).toBe(true);

      bridge.dispose({ immediate: true });
    });

    it('dispose() bình thường (SPA unmount) vẫn giữ cửa sổ chờ 200ms và gỡ bộ nghe pagehide', () => {
      vi.useFakeTimers();
      const order: string[] = [];
      const mockW = createPlainProductionWorker(order);
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => mockW.worker,
      });

      const canvas = createTransferableCanvas();
      expect(bridge.initBridge(canvas, 400, 700)).toBe(true);
      order.length = 0;

      bridge.dispose();

      expect(order).toEqual(['postMessage:DISPOSE']);
      expect(mockW.getTerminatedCount()).toBe(0);

      // Phát pagehide sau khi đã dispose bình thường không được terminate trùng
      window.dispatchEvent(new Event('pagehide'));
      expect(mockW.getTerminatedCount()).toBe(0);

      vi.advanceTimersByTime(200);
      expect(mockW.getTerminatedCount()).toBe(1);
    });

    it('nhánh fallback (use3DModel trên main thread) giải phóng WebGL đúng thứ tự khi pagehide', async () => {
      const bridge = useAvatarWorkerBridge({ forceFallback: true });
      const canvas = document.createElement('canvas');

      bridge.initRenderer(canvas, 400, 700);
      // Chờ dynamic import('./use3DModel') hoàn tất
      await vi.waitFor(() => {
        expect(rendererCalls.lastInstance).not.toBeNull();
      });

      rendererCalls.order.length = 0;
      window.dispatchEvent(new Event('pagehide'));

      expect(rendererCalls.order).toEqual([
        'renderer.dispose',
        'gl.finish',
        'renderer.forceContextLoss',
      ]);
      expect(rendererCalls.lastInstance?.dispose).toHaveBeenCalledTimes(1);
      expect(rendererCalls.lastInstance?.forceContextLoss).toHaveBeenCalledTimes(1);
    });
  });

  describe('use3DModel trực tiếp — pagehide và gl.finish an toàn', () => {
    it('tự gọi dispose() khi window phát pagehide và vẫn forceContextLoss nếu gl.finish ném lỗi', () => {
      rendererCalls.finishShouldThrow = true;
      const model = use3DModel();
      const canvas = document.createElement('canvas');

      model.initRenderer(canvas, 400, 700);
      rendererCalls.order.length = 0;

      window.dispatchEvent(new Event('pagehide'));

      expect(rendererCalls.order).toEqual([
        'renderer.dispose',
        'gl.finish',
        'renderer.forceContextLoss',
      ]);

      // Phát lần 2 không gọi lại vì listener đã được gỡ trong dispose()
      window.dispatchEvent(new Event('pagehide'));
      expect(rendererCalls.lastInstance?.forceContextLoss).toHaveBeenCalledTimes(1);
    });
  });

  describe('avatarWorker.ts — lệnh DISPOSE, gl.finish, chống lặp & chống race load VRM', () => {
    it('chạy renderer.dispose -> gl.finish -> forceContextLoss -> close đúng thứ tự và chặn render sau đó', async () => {
      const outbound: Array<{ type: string }> = [];
      const closeSpy = vi.fn(() => {
        rendererCalls.order.push('workerScope.close');
      });
      const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(77);
      const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

      globalThis.postMessage = ((data: { type: string }) => {
        outbound.push(data);
      }) as typeof globalThis.postMessage;
      (globalThis as { close?: unknown }).close = closeSpy;

      vi.resetModules();
      await import('../../src/workers/avatarWorker');
      const onMessage = (
        globalThis as unknown as { onmessage: (ev: MessageEvent) => Promise<void> }
      ).onmessage;

      await onMessage(
        new MessageEvent('message', {
          data: {
            type: 'INIT',
            canvas: { width: 400, height: 700 },
            width: 400,
            height: 700,
            dpr: 1,
          },
        })
      );

      expect(outbound.filter((m) => m.type === 'ERROR')).toEqual([]);
      expect(outbound.some((m) => m.type === 'READY')).toBe(true);
      const rafCallsBeforeDispose = rafSpy.mock.calls.length;
      rendererCalls.order.length = 0;

      await onMessage(new MessageEvent('message', { data: { type: 'DISPOSE' } }));

      expect(rendererCalls.order).toEqual([
        'renderer.dispose',
        'gl.finish',
        'renderer.forceContextLoss',
        'workerScope.close',
      ]);
      expect(cancelRafSpy).toHaveBeenCalledWith(77);

      // Gọi DISPOSE lần 2 là no-op (chống lặp)
      await onMessage(new MessageEvent('message', { data: { type: 'DISPOSE' } }));
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // START_RENDER_LOOP sau DISPOSE không được khởi động lại rAF
      await onMessage(new MessageEvent('message', { data: { type: 'START_RENDER_LOOP' } }));
      expect(rafSpy.mock.calls.length).toBe(rafCallsBeforeDispose);

      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    });

    it('nếu DISPOSE đến khi VRM đang tải dở thì deepDispose ngay và không chạy renderLoop', async () => {
      const closeSpy = vi.fn();
      const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(88);
      rendererCalls.finishShouldThrow = true;

      globalThis.postMessage = vi.fn() as unknown as typeof globalThis.postMessage;
      (globalThis as { close?: unknown }).close = closeSpy;

      let resolveGltfLoad: ((gltf: unknown) => void) | null = null;
      gltfLoadMock.mockImplementation((_url: string, onLoad: (gltf: unknown) => void) => {
        resolveGltfLoad = onLoad;
      });

      vi.resetModules();
      await import('../../src/workers/avatarWorker');
      const onMessage = (
        globalThis as unknown as { onmessage: (ev: MessageEvent) => Promise<void> }
      ).onmessage;

      const initPromise = onMessage(
        new MessageEvent('message', {
          data: {
            type: 'INIT',
            canvas: { width: 400, height: 700 },
            width: 400,
            height: 700,
            dpr: 1,
            modelPath: '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm',
          },
        })
      );

      // DISPOSE đến trong khi GLTFLoader chưa trả về
      await onMessage(new MessageEvent('message', { data: { type: 'DISPOSE' } }));
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(rendererCalls.lastInstance?.forceContextLoss).toHaveBeenCalledTimes(1);

      // GLTFLoader hoàn tất trễ sau khi worker đã dispose
      const geomDispose = vi.fn();
      const matDispose = vi.fn();
      const vrmScene = new THREE.Group();
      const fakeMesh = new THREE.Object3D() as THREE.Object3D & {
        geometry?: { dispose: () => void };
        material?: { dispose: () => void };
      };
      fakeMesh.geometry = { dispose: geomDispose };
      fakeMesh.material = { dispose: matDispose };
      vrmScene.add(fakeMesh);

      resolveGltfLoad?.({
        scene: vrmScene,
        userData: {
          vrm: {
            scene: vrmScene,
            meta: { metaVersion: '1' },
            humanoid: { getNormalizedBoneNode: () => null },
            expressionManager: null,
            lookAt: null,
            update: vi.fn(),
          },
        },
      });

      await initPromise;

      expect(geomDispose).toHaveBeenCalledTimes(1);
      expect(matDispose).toHaveBeenCalledTimes(1);
      // Không bao giờ khởi động renderLoop sau khi đã DISPOSE
      expect(rafSpy).not.toHaveBeenCalled();

      rafSpy.mockRestore();
    });
  });
});
