import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';

const loadMock = vi.hoisted(() => vi.fn());
const loadMixamoAnimationSetMock = vi.hoisted(() => vi.fn());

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
      loadMock(url, onLoad, onProgress, onError);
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

vi.mock('../../src/composables/mixamoClipLoader', () => ({
  DEFAULT_FULL_AVATAR_CLIP_PATHS: { idle: '/animations/idle.vrma' },
  loadMixamoAnimationSet: loadMixamoAnimationSetMock,
}));

import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

describe('avatarWorker.ts — đường lùi Bellatrix 404 → Liva.vrm không gửi trùng ERROR (K190)', () => {
  const originalWorker = globalThis.Worker;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const originalPostMessage = globalThis.postMessage;
  const originalOnMessage = (globalThis as { onmessage?: unknown }).onmessage;

  beforeEach(() => {
    vi.clearAllMocks();
    loadMixamoAnimationSetMock.mockResolvedValue({
      clips: {
        idle: new THREE.AnimationClip('idle', 1, []),
        wave: new THREE.AnimationClip('wave', 1, []),
      },
      failures: {},
    });
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
    globalThis.postMessage = originalPostMessage;
    (globalThis as { onmessage?: unknown }).onmessage = originalOnMessage;
  });

  it('khi Bellatrix 404 trong Worker thì chỉ gửi đúng 1 ERROR và fallback Liva.vrm + loadAnimationClips thành công', async () => {
    const outboundMessages: Array<{ type: string; message?: string }> = [];
    let workerInstance: {
      onmessage: ((ev: MessageEvent) => void) | null;
      listeners: Array<(ev: MessageEvent) => void>;
    } | null = null;

    // Nạp avatarWorker.ts với `self.postMessage` chuyển thẳng sang bridge mock worker.
    globalThis.postMessage = ((data: { type: string; message?: string }) => {
      outboundMessages.push(data);
      const ev = new MessageEvent('message', { data });
      // Dùng microtask giống kênh postMessage thật giữa Worker và Main thread
      queueMicrotask(() => {
        if (!workerInstance) return;
        workerInstance.onmessage?.(ev);
        for (const fn of workerInstance.listeners) fn(ev);
      });
    }) as typeof globalThis.postMessage;

    vi.resetModules();
    await import('../../src/workers/avatarWorker');
    const workerOnMessage = (globalThis as unknown as {
      onmessage: (ev: MessageEvent) => Promise<void>;
    }).onmessage;
    expect(workerOnMessage).toBeTypeOf('function');

    loadMock.mockImplementation(
      (
        url: string,
        onLoad: (gltf: unknown) => void,
        _onProgress: unknown,
        onError: (err: unknown) => void
      ) => {
        queueMicrotask(() => {
          if (url.includes('bellatrix-0.2.3-mieng-to15.vrm')) {
            onError(new Error('fetch for "/models/vrm/bellatrix-0.2.3-mieng-to15.vrm" responded with 404: Not Found'));
            return;
          }
          const scene = new THREE.Group();
          const mesh = new THREE.Mesh(
            new THREE.BoxGeometry(0.4, 1.5, 0.3),
            new THREE.MeshStandardMaterial()
          );
          scene.add(mesh);
          onLoad({
            scene,
            userData: {
              vrm: {
                scene,
                meta: { metaVersion: '1' },
                humanoid: { getNormalizedBoneNode: () => null },
                expressionManager: null,
                lookAt: null,
                springBoneManager: null,
                update: vi.fn(),
              },
            },
          });
        });
      }
    );

    class LiveBridgedWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      listeners: Array<(ev: MessageEvent) => void> = [];

      constructor() {
        workerInstance = this;
      }

      postMessage(data: unknown) {
        if ((data as { type?: string })?.type === 'INIT') {
          // Giả lập INIT xong không nạp model (giống VRMEngine.initEngine() gọi initRenderer trước)
          queueMicrotask(() => {
            const ev = new MessageEvent('message', {
              data: { type: 'READY', format: 'vrm', hasClips: false },
            });
            this.onmessage?.(ev);
            for (const fn of this.listeners) fn(ev);
          });
          return;
        }
        void workerOnMessage(new MessageEvent('message', { data }));
      }

      addEventListener(type: string, fn: (ev: MessageEvent) => void) {
        if (type === 'message') this.listeners.push(fn);
      }

      removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
        if (type === 'message') this.listeners = this.listeners.filter((l) => l !== fn);
      }

      terminate = vi.fn();
    }

    class FakeOffscreenCanvas {
      width = 400;
      height = 700;
      getContext = vi.fn(() => ({ getParameter: vi.fn(), getExtension: vi.fn() }));
    }

    globalThis.Worker = LiveBridgedWorker as unknown as typeof Worker;
    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const canvas = document.createElement('canvas');
    const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = (() =>
      new FakeOffscreenCanvas()) as unknown as typeof HTMLCanvasElement.prototype.transferControlToOffscreen;

    try {
      const bridge = useAvatarWorkerBridge();
      bridge.initRenderer(canvas);
      expect(bridge.isWorkerActive.value).toBe(true);
      await Promise.resolve();

      // Tái hiện chính xác vòng thử ứng viên của VRMEngine.vue
      const candidates = ['/models/vrm/bellatrix-0.2.3-mieng-to15.vrm', '/models/vrm/Liva.vrm'];
      let fallbackError: unknown = null;
      let loadedPath: string | null = null;

      for (const candidate of candidates) {
        try {
          await bridge.loadModel(candidate);
          loadedPath = candidate;
          break;
        } catch (err) {
          fallbackError = err;
        }
      }

      expect(fallbackError).toBeInstanceOf(Error);
      expect(loadedPath).toBe('/models/vrm/Liva.vrm');
      expect(bridge.isLoaded.value).toBe(true);
      expect(bridge.error.value).toBeNull();

      // Quan trọng (MISMATCH-1): chỉ đúng 1 thông điệp ERROR từ lần 404 đầu, không bao giờ 2
      const errorMsgs = outboundMessages.filter((m) => m.type === 'ERROR');
      expect(errorMsgs).toHaveLength(1);
      expect(errorMsgs[0]?.message).toContain('404');

      // Sau fallback thành công, loadAnimationClips phải nạp clip sạch
      const animResult = await bridge.loadAnimationClips();
      expect(animResult.loaded).toEqual(['idle', 'wave']);
      expect(animResult.failures).toEqual({});
      // Bộ mặc định: Worker gửi kèm bảng clip ưu tiên ngoài git (Tripo) lấy từ sổ đăng ký
      expect(loadMixamoAnimationSetMock).toHaveBeenLastCalledWith(
        expect.anything(),
        { idle: '/animations/idle.vrma' },
        undefined,
        expect.objectContaining({ laugh: '/animations/tripo/laugh_02.vrma' }),
      );
      // Đường dẫn do người gọi chỉ định: giữ nguyên, không thử clip ưu tiên
      await bridge.loadAnimationClips({ idle: '/animations/custom.vrma' });
      expect(loadMixamoAnimationSetMock).toHaveBeenLastCalledWith(expect.anything(), { idle: '/animations/custom.vrma' });
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
    }
  });
});
