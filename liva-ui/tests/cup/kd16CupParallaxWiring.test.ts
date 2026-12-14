import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import {
  defaultFaceData,
  estimateFaceBox,
  type FaceTrackingData,
  type UseFaceTrackingReturn,
} from '../../src/composables/useFaceTracking';
import {
  applyCameraProjectionWithParallax,
  buildCameraParallaxPayload,
  computeWorkerOffAxisCameraTransform,
  DEFAULT_AVATAR_CAMERA_POSITION,
  DEFAULT_AVATAR_CAMERA_TARGET,
  DEFAULT_CUP_PARALLAX_ENABLED,
  extractParallaxDetectionFromFaceData,
  gazeRigToLookAtDegrees,
  resolveCupParallaxEnabled,
  type CupCameraParallaxPayload,
  type OffAxisCameraLike,
} from '../../src/cup/cupParallaxWiring';
import {
  DEFAULT_CUP_OFF_AXIS_CONFIG,
  REV_6_2_SCREEN_GEOMETRY,
  type Vec3Mm,
} from '../../src/cup/cupOffAxisParallax';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

const engineParallaxCalls = vi.fn<(payload: CupCameraParallaxPayload | null) => void>();
const engineLookAtCalls = vi.fn<(yaw: number, pitch: number) => void>();

vi.mock('../../src/components/VRMEngine.vue', () => ({
  default: defineComponent({
    name: 'VRMEngineStub',
    setup(_props, { expose }) {
      expose({
        setExpression: vi.fn(),
        setThinking: vi.fn(),
        setListening: vi.fn(),
        setSpeaking: vi.fn(),
        playGesture: vi.fn(),
        setVisemeTimeline: vi.fn(),
        scheduleChunk: vi.fn(),
        syncClock: vi.fn(),
        flush: vi.fn(),
        resetVisemes: vi.fn(),
        startAudioLipSync: vi.fn(),
        stopAudioLipSync: vi.fn(),
        onBargeIn: vi.fn(),
        updateLookAt: (yaw: number, pitch: number) => engineLookAtCalls(yaw, pitch),
        setOffAxisParallax: (payload: CupCameraParallaxPayload | null) =>
          engineParallaxCalls(payload),
        isLoaded: ref(true),
      });
      return () => h('div', { 'data-testid': 'vrm-engine-stub' });
    },
  }),
}));

vi.mock('../../src/cup/CupStageBackdrop.vue', () => ({
  default: defineComponent({
    name: 'CupStageBackdropStub',
    setup(_props, { expose }) {
      expose({
        setVirtualTimeMs: vi.fn(),
        getTelemetry: vi.fn(),
      });
      return () => h('div', { 'data-testid': 'cup-stage-backdrop-stub' });
    },
  }),
}));

import CupApp from '../../src/cup/CupApp.vue';

function createMockFaceTracking() {
  const faceData = ref<FaceTrackingData>(defaultFaceData());
  const isTracking = ref(false);
  const isCameraReady = ref(false);
  const api: UseFaceTrackingReturn = {
    faceData,
    isTracking,
    isCameraReady,
    startTracking: vi.fn(async () => {
      isTracking.value = true;
      isCameraReady.value = true;
    }),
    stopTracking: vi.fn(() => {
      isTracking.value = false;
      isCameraReady.value = false;
      faceData.value = defaultFaceData();
    }),
    captureFrame: vi.fn(() => null),
  };
  return { api, faceData, isTracking };
}

/** Chiếu điểm 3D (hệ world Three.js) qua máy ảnh tại `camPos`, hướng −Z, trả về NDC. */
function projectWorldPoint(m: readonly number[], p: Vec3Mm, camPos: Vec3Mm) {
  const cx = p.x - camPos.x;
  const cy = p.y - camPos.y;
  const cz = p.z - camPos.z;
  const x = m[0] * cx + m[4] * cy + m[8] * cz + m[12];
  const y = m[1] * cx + m[5] * cy + m[9] * cz + m[13];
  const z = m[2] * cx + m[6] * cy + m[10] * cz + m[14];
  const w = m[3] * cx + m[7] * cy + m[11] * cz + m[15];
  return { x: x / w, y: y / w, z: z / w };
}

describe('KD16 — Cờ mặc định TẮT & toán học nối cupOffAxisParallax', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/cup.html');
    document.head.querySelectorAll('meta[name="liva-cup-parallax"]').forEach((el) => el.remove());
  });

  it('resolveCupParallaxEnabled mặc định TẮT (false) và chỉ bật khi opt-in tường minh', () => {
    expect(DEFAULT_CUP_PARALLAX_ENABLED).toBe(false);
    expect(resolveCupParallaxEnabled()).toBe(false);
    expect(resolveCupParallaxEnabled({ search: '?profile=pi' })).toBe(false);
    expect(resolveCupParallaxEnabled({ search: '?parallax=yes' })).toBe(false);
    expect(resolveCupParallaxEnabled({ search: '?parallax=   ', metaContent: 'invalid' })).toBe(false);

    // Opt-in qua query, meta, prop
    expect(resolveCupParallaxEnabled({ search: '?parallax=1' })).toBe(true);
    expect(resolveCupParallaxEnabled({ search: '?parallax=true' })).toBe(true);
    expect(resolveCupParallaxEnabled({ search: '?parallax=ON' })).toBe(true);
    expect(resolveCupParallaxEnabled({ search: '', metaContent: '1' })).toBe(true);
    expect(resolveCupParallaxEnabled({ prop: true, search: '?parallax=0' })).toBe(true);

    // Thứ tự ưu tiên: prop > query > meta > default(false)
    expect(resolveCupParallaxEnabled({ prop: false, search: '?parallax=1', metaContent: '1' })).toBe(false);
    expect(resolveCupParallaxEnabled({ search: '?parallax=0', metaContent: '1' })).toBe(false);
    expect(resolveCupParallaxEnabled({ search: '?parallax=off', metaContent: 'true' })).toBe(false);

    // Đọc từ thẻ <meta> thật trong DOM
    const meta = document.createElement('meta');
    meta.name = 'liva-cup-parallax';
    meta.content = '1';
    document.head.appendChild(meta);
    expect(resolveCupParallaxEnabled()).toBe(true);
  });

  it('estimateFaceBox & extractParallaxDetectionFromFaceData chuyển mốc MediaPipe sang quan sát pinhole', () => {
    expect(estimateFaceBox([])).toBeUndefined();
    expect(estimateFaceBox([{ x: Number.NaN, y: 0.5 }])).toBeUndefined();
    expect(estimateFaceBox([{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }])).toBeUndefined();

    const box = estimateFaceBox([
      { x: 0.2, y: 0.3 },
      { x: 0.4, y: 0.7 },
      { x: Number.POSITIVE_INFINITY, y: 0.5 },
    ]);
    expect(box).toEqual({ centerX: 0.30000000000000004, centerY: 0.5, faceWidth: 0.2 });

    expect(extractParallaxDetectionFromFaceData(null, 100)).toEqual({ timestampMs: 100, faces: [] });
    expect(extractParallaxDetectionFromFaceData(defaultFaceData(), Number.NaN)).toEqual({
      timestampMs: 0,
      faces: [],
    });

    // Mặt ở bên trái khung ảnh (centerX=0.25) với invertHorizontal=true → người xem đứng bên PHẢI (+yawRad)
    const rightViewer = extractParallaxDetectionFromFaceData(
      { ...defaultFaceData(), isDetected: true, confidence: 0.95, faceBox: { centerX: 0.25, centerY: 0.5, faceWidth: 0.22 } },
      200,
    );
    expect(rightViewer.faces).toHaveLength(1);
    expect(rightViewer.faces[0].yawRad).toBeGreaterThan(0);

    // Thiếu faceBox → rơi an toàn về tâm (0.5, 0.5)
    const fallback = extractParallaxDetectionFromFaceData(
      { ...defaultFaceData(), isDetected: true, confidence: 0.9 },
      300,
    );
    expect(fallback.faces).toHaveLength(1);
    expect(fallback.faces[0].yawRad).toBeCloseTo(0, 6);
  });

  it('computeWorkerOffAxisCameraTransform bảo toàn hình học Kooima trong hệ toạ độ avatarWorker', () => {
    const aspect = 1080 / 2400;
    const near = 0.1;
    const far = 20;
    const viewHeight = 2 * DEFAULT_AVATAR_CAMERA_POSITION.z * Math.tan((30 * Math.PI) / 360);
    const viewWidth = viewHeight * aspect;

    // 1. Mắt chính giữa (0, 0, 600) → chiếu đối xứng trùng khớp PerspectiveCamera(30, aspect, 0.1, 20)
    const centered = computeWorkerOffAxisCameraTransform({
      viewWidth,
      viewHeight,
      near,
      far,
      effectiveEyeMm: { x: 0, y: 0, z: 600 },
      defaultViewerZMm: 600,
      screenHeightMm: REV_6_2_SCREEN_GEOMETRY.heightMm,
    });
    expect(centered.position).toEqual(DEFAULT_AVATAR_CAMERA_POSITION);
    expect(centered.projectionMatrix[8]).toBeCloseTo(0, 9);
    expect(centered.projectionMatrix[9]).toBeCloseTo(0, 9);
    expect(centered.projectionMatrix[5]).toBeCloseTo(1 / Math.tan((15 * Math.PI) / 180), 6);
    expect(centered.projectionMatrix[0]).toBeCloseTo(centered.projectionMatrix[5] / aspect, 6);

    // 2. Mắt lệch phải & gần hơn (180, 50, 500) → 4 góc màn hình tại z=0 vẫn ánh xạ đúng NDC ±1
    const shifted = computeWorkerOffAxisCameraTransform({
      viewWidth,
      viewHeight,
      near,
      far,
      effectiveEyeMm: { x: 180, y: 50, z: 500 },
      defaultViewerZMm: 600,
      screenHeightMm: REV_6_2_SCREEN_GEOMETRY.heightMm,
    });
    expect(shifted.position.x).toBeGreaterThan(0);
    expect(shifted.position.y).toBeGreaterThan(DEFAULT_AVATAR_CAMERA_POSITION.y);
    expect(shifted.position.z).toBeLessThan(DEFAULT_AVATAR_CAMERA_POSITION.z);
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const cornerWorld = {
        x: DEFAULT_AVATAR_CAMERA_POSITION.x + (sx * viewWidth) / 2,
        y: DEFAULT_AVATAR_CAMERA_POSITION.y + (sy * viewHeight) / 2,
        z: 0,
      };
      const ndc = projectWorldPoint(shifted.projectionMatrix, cornerWorld, shifted.position);
      expect(ndc.x).toBeCloseTo(sx, 5);
      expect(ndc.y).toBeCloseTo(sy, 5);
    }

    // 3. Điểm sau mặt kính (z = -0.3) dịch CÙNG chiều người xem (+X) và nằm trong khối nhìn
    const behindGlass = projectWorldPoint(
      shifted.projectionMatrix,
      { x: 0, y: DEFAULT_AVATAR_CAMERA_POSITION.y, z: -0.3 },
      shifted.position,
    );
    expect(behindGlass.x).toBeGreaterThan(0.1);
    expect(Math.abs(behindGlass.z)).toBeLessThan(1);

    // 4. Đầu vào NaN không sinh NaN ở đầu ra
    const safeNan = computeWorkerOffAxisCameraTransform({
      viewWidth: Number.NaN,
      viewHeight: Number.NaN,
      near: Number.NaN,
      far: Number.NaN,
      effectiveEyeMm: { x: Number.NaN, y: Number.NaN, z: Number.NaN },
      defaultViewerZMm: Number.NaN,
      screenHeightMm: Number.NaN,
    });
    expect(safeNan.projectionMatrix.every((v) => Number.isFinite(v))).toBe(true);
    expect(gazeRigToLookAtDegrees({ headYawRad: Number.NaN, headPitchRad: Math.PI / 18, eyeTextureOffsetU: 0, eyeTextureOffsetV: 0 })).toEqual({
      yawDeg: 0,
      pitchDeg: 10,
    });
    expect(
      buildCameraParallaxPayload({
        effectiveEyeMm: { x: 10, y: 0, z: 600 },
        gazeEyeMm: { x: 10, y: 0, z: 600 },
        cameraPositionScene: { x: 0.01, y: 0, z: 0.6 },
        projectionMatrix: new Array(16).fill(0),
        parallaxWeight: 0,
        gazeRig: { headYawRad: 0, headPitchRad: 0, eyeTextureOffsetU: 0, eyeTextureOffsetV: 0 },
        activeFaceId: null,
        cameraIndicatorActive: false,
        parallaxSuppressionReason: 'privacy_blocked',
      }).active,
    ).toBe(false);
  });
});

describe('KD16 — Tích hợp CupApp.vue & useAvatarWorkerBridge (cờ mặc định TẮT, fail-closed)', () => {
  beforeEach(() => {
    engineParallaxCalls.mockClear();
    engineLookAtCalls.mockClear();
    window.history.replaceState({}, '', '/cup.html');
    document.head.querySelectorAll('meta[name="liva-cup-parallax"]').forEach((el) => el.remove());
  });

  afterEach(() => {
    delete (window as unknown as { __LIVA_CUP_MOCK__?: unknown }).__LIVA_CUP_MOCK__;
  });

  it('mặc định TẮT: CupApp không kích hoạt thị sai và không gửi bất kỳ lệnh máy ảnh nào sang engine', async () => {
    const transport = new MockCupTransport();
    const ft = createMockFaceTracking();
    const wrapper = mount(CupApp, {
      props: {
        transport,
        faceTracking: ft.api,
        parallaxConfig: { blendTauMs: 0 },
      },
    });
    await nextTick();
    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await nextTick();

    const frame = wrapper.get('[data-testid="cup-frame"]');
    expect(frame.attributes('data-parallax-enabled')).toBe('false');
    expect(frame.attributes('data-parallax-suppression')).toBe('disabled_by_user');

    // Bật camera hiện diện và có mặt lệch mạnh → vì cờ TẮT nên 0 lệnh thị sai gửi đi
    await (wrapper.vm as unknown as { togglePresenceCamera: () => Promise<void> }).togglePresenceCamera();
    ft.faceData.value = {
      ...defaultFaceData(),
      isDetected: true,
      confidence: 0.96,
      faceBox: { centerX: 0.2, centerY: 0.4, faceWidth: 0.22 },
    };
    await nextTick();

    expect(engineParallaxCalls).not.toHaveBeenCalled();
    expect(engineLookAtCalls).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('bật opt-in (?parallax=1 hoặc prop): fail-closed khi chưa bật camera / đóng nắp che / ngủ, và áp thị sai khi có consent + mặt', async () => {
    const transport = new MockCupTransport();
    const ft = createMockFaceTracking();
    const wrapper = mount(CupApp, {
      props: {
        transport,
        faceTracking: ft.api,
        parallaxEnabled: true,
        shutterClosed: false,
        parallaxConfig: { blendTauMs: 0 },
      },
    });
    await nextTick();
    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await nextTick();

    const vm = wrapper.vm as unknown as {
      togglePresenceCamera: () => Promise<void>;
      stepParallaxFrame: (opts?: { nowMs?: number }) => { parallaxSuppressionReason: string; parallaxWeight: number; effectiveEyeMm: Vec3Mm } | null;
    };

    // 1. Camera chưa bật → fail-closed privacy_blocked, payload.active=false
    const blockedOut = vm.stepParallaxFrame({ nowMs: 100 });
    expect(blockedOut?.parallaxSuppressionReason).toBe('privacy_blocked');
    expect(blockedOut?.parallaxWeight).toBe(0);
    expect(engineParallaxCalls).toHaveBeenLastCalledWith(
      expect.objectContaining({ active: false, parallaxWeight: 0 }),
    );
    expect(engineLookAtCalls).toHaveBeenLastCalledWith(0, 0);

    // 2. Bật camera hiện diện + phát hiện mặt lệch trái khung ảnh (người xem bên phải) → thị sai hoạt động
    await vm.togglePresenceCamera();
    ft.faceData.value = {
      ...defaultFaceData(),
      isDetected: true,
      confidence: 0.97,
      faceBox: { centerX: 0.22, centerY: 0.48, faceWidth: 0.24 },
    };
    await nextTick();

    const lastActivePayload = engineParallaxCalls.mock.calls.at(-1)?.[0];
    expect(lastActivePayload?.active).toBe(true);
    expect(lastActivePayload?.parallaxWeight).toBeCloseTo(
      DEFAULT_CUP_OFF_AXIS_CONFIG.parallaxStrength,
      4,
    );
    expect(lastActivePayload?.effectiveEyeMm.x).toBeGreaterThan(20);
    const lastLookAt = engineLookAtCalls.mock.calls.at(-1);
    expect(lastLookAt?.[0]).toBeGreaterThan(1);

    // 3. Đóng nắp che vật lý (shutterClosed=true) → fail-closed ngay lập tức
    await wrapper.setProps({ shutterClosed: true });
    await nextTick();
    expect(wrapper.get('[data-testid="cup-frame"]').attributes('data-parallax-suppression')).toBe(
      'privacy_blocked',
    );
    expect(engineParallaxCalls.mock.calls.at(-1)?.[0]?.active).toBe(false);
    expect(engineLookAtCalls).toHaveBeenLastCalledWith(0, 0);

    // 4. Mở nắp che lại rồi chuyển sang cờ TẮT → gửi null khôi phục máy ảnh gốc
    await wrapper.setProps({ shutterClosed: false });
    await nextTick();
    await wrapper.setProps({ parallaxEnabled: false });
    await nextTick();
    expect(engineParallaxCalls).toHaveBeenLastCalledWith(null);
    expect(wrapper.get('[data-testid="cup-frame"]').attributes('data-parallax-enabled')).toBe('false');

    wrapper.unmount();
  });

  it('chế độ ?mock=1&parallax=1 cung cấp __LIVA_CUP_MOCK__.setParallaxSyntheticFace để đo thị sai không cần webcam', async () => {
    window.history.replaceState({}, '', '/cup.html?mock=1&parallax=1');
    const wrapper = mount(CupApp, {
      props: {
        parallaxConfig: { blendTauMs: 0 },
      },
    });
    await nextTick();
    await new Promise((r) => setTimeout(r, 10));

    const mockApi = (
      window as unknown as {
        __LIVA_CUP_MOCK__?: {
          getParallaxState: () => { enabled: boolean; output: { effectiveEyeMm: Vec3Mm } | null };
          setParallaxSyntheticFace: (
            face: { centerX: number; centerY: number; faceWidth?: number } | null,
            nowMs?: number,
          ) => { parallaxWeight: number; effectiveEyeMm: Vec3Mm; parallaxSuppressionReason: string } | null;
        };
      }
    ).__LIVA_CUP_MOCK__;
    expect(mockApi).toBeDefined();
    expect(mockApi?.getParallaxState().enabled).toBe(true);

    const shifted = mockApi?.setParallaxSyntheticFace({ centerX: 0.25, centerY: 0.5, faceWidth: 0.22 }, 100);
    expect(shifted?.parallaxSuppressionReason).toBe('none');
    expect(shifted?.effectiveEyeMm.x).toBeGreaterThan(20);
    expect(engineParallaxCalls.mock.calls.at(-1)?.[0]?.active).toBe(true);

    const cleared = mockApi?.setParallaxSyntheticFace(null, 200);
    expect(cleared?.parallaxSuppressionReason).toBe('privacy_blocked');
    expect(engineParallaxCalls.mock.calls.at(-1)?.[0]?.active).toBe(false);

    wrapper.unmount();
  });

  it('useAvatarWorkerBridge.setOffAxisParallax đẩy đúng thông điệp SET_OFF_AXIS_PARALLAX sang Worker', () => {
    const posted: unknown[] = [];
    const fakeWorker = {
      postMessage: vi.fn((msg: unknown) => posted.push(msg)),
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
    };
    const origWorker = globalThis.Worker;
    const origOffscreen = globalThis.OffscreenCanvas;
    const origTransfer = (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen?: unknown }).transferControlToOffscreen;
    class DummyWorker {}
    class DummyOffscreenCanvas {}
    (globalThis as unknown as { Worker: unknown }).Worker = DummyWorker;
    (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = DummyOffscreenCanvas;
    (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen: unknown }).transferControlToOffscreen = vi.fn(() => ({}));

    try {
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => fakeWorker as unknown as Worker,
      });
      const fakeCanvas = {
        transferControlToOffscreen: vi.fn(() => ({})),
      } as unknown as HTMLCanvasElement;
      bridge.initRenderer(fakeCanvas, 1080, 2400);
      expect(bridge.isWorkerActive.value).toBe(true);
      posted.length = 0;

      const payload: CupCameraParallaxPayload = {
        active: true,
        effectiveEyeMm: { x: 120, y: 15, z: 540 },
        defaultViewerZMm: 600,
        screenHeightMm: 162.56,
        parallaxWeight: 0.65,
      };
      bridge.setOffAxisParallax(payload);
      bridge.setOffAxisParallax(null);

      expect(posted).toEqual([
        { type: 'SET_OFF_AXIS_PARALLAX', payload },
        { type: 'SET_OFF_AXIS_PARALLAX', payload: null },
      ]);

      // Kiểm tra trực tiếp applyCameraProjectionWithParallax áp ma trận và khôi phục máy ảnh gốc
      const camPos = vi.fn();
      const camLook = vi.fn();
      const camUpdate = vi.fn();
      const camQuatId = vi.fn();
      const camFromArray = vi.fn();
      const camInvInvert = vi.fn();
      const camInvCopy = vi.fn(() => ({ invert: camInvInvert }));
      const mockCam: OffAxisCameraLike = {
        aspect: 1080 / 2400,
        fov: 30,
        near: 0.1,
        far: 20,
        position: { set: camPos },
        lookAt: camLook,
        updateProjectionMatrix: camUpdate,
        quaternion: { identity: camQuatId },
        projectionMatrix: { fromArray: camFromArray },
        projectionMatrixInverse: { copy: camInvCopy },
      };
      applyCameraProjectionWithParallax(mockCam, payload, { width: 1.4, height: 3.1 });
      expect(camPos).toHaveBeenCalledTimes(1);
      expect(camQuatId).toHaveBeenCalledTimes(1);
      expect(camFromArray).toHaveBeenCalledTimes(1);
      expect(camInvCopy).toHaveBeenCalledTimes(1);
      expect(camInvInvert).toHaveBeenCalledTimes(1);

      applyCameraProjectionWithParallax(mockCam, null, { width: 1.4, height: 3.1 });
      expect(camPos).toHaveBeenLastCalledWith(
        DEFAULT_AVATAR_CAMERA_POSITION.x,
        DEFAULT_AVATAR_CAMERA_POSITION.y,
        DEFAULT_AVATAR_CAMERA_POSITION.z,
      );
      expect(camLook).toHaveBeenLastCalledWith(
        DEFAULT_AVATAR_CAMERA_TARGET.x,
        DEFAULT_AVATAR_CAMERA_TARGET.y,
        DEFAULT_AVATAR_CAMERA_TARGET.z,
      );
      expect(camUpdate).toHaveBeenCalledTimes(1);

      // Nhánh dự phòng quaternion.set khi không có identity()
      const camQuatSet = vi.fn();
      applyCameraProjectionWithParallax(
        { ...mockCam, near: undefined, far: undefined, quaternion: { set: camQuatSet }, projectionMatrixInverse: undefined },
        payload,
        { width: 1.4, height: 3.1 },
      );
      expect(camQuatSet).toHaveBeenCalledWith(0, 0, 0, 1);

      bridge.dispose();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
      (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = origOffscreen;
      if (origTransfer === undefined) {
        delete (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen?: unknown }).transferControlToOffscreen;
      } else {
        (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen: unknown }).transferControlToOffscreen = origTransfer;
      }
    }
  });
});
