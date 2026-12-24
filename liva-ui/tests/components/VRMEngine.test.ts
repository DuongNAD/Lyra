import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';

const initRendererMock = vi.fn();
const loadModelMock = vi.fn().mockResolvedValue(true);
const loadAnimationClipsMock = vi.fn().mockResolvedValue({ loaded: [], failures: {} });
const startRenderLoopMock = vi.fn();
const stopRenderLoopMock = vi.fn();
const resizeMock = vi.fn();
const setFrameUpdateMock = vi.fn();
const startAutoBlinkMock = vi.fn();
const startLipSyncMock = vi.fn();
const stopLipSyncMock = vi.fn();
const startAudioDrivenLipSyncMock = vi.fn();
const stopAudioDrivenLipSyncMock = vi.fn();
const triggerMotionMock = vi.fn();
const setExpressionMock = vi.fn();
const updateLookAtMock = vi.fn();
const lookAtScreenPointMock = vi.fn();
const setInspectingMock = vi.fn();
const setThinkingMock = vi.fn();
const setFacingMock = vi.fn();
const setScreenPositionMock = vi.fn();
const setLocomotionStateMock = vi.fn();
const stepLocomotionMock = vi.fn();
const setDangleStateMock = vi.fn();
const updateExpressionsMock = vi.fn();
const setFaceTrackingActiveMock = vi.fn();
const playGestureMock = vi.fn();
const onBargeInMock = vi.fn();
const disposeVRMMock = vi.fn();

vi.mock('../../src/composables/use3DModel', () => ({
  use3DModel: () => ({
    currentModelFormat: ref('vrm'),
    initRenderer: initRendererMock,
    resize: resizeMock,
    loadModel: loadModelMock,
    loadAnimationClips: loadAnimationClipsMock,
    startRenderLoop: startRenderLoopMock,
    stopRenderLoop: stopRenderLoopMock,
    setFrameUpdate: setFrameUpdateMock,
    startAutoBlink: startAutoBlinkMock,
    startLipSync: startLipSyncMock,
    stopLipSync: stopLipSyncMock,
    startAudioDrivenLipSync: startAudioDrivenLipSyncMock,
    stopAudioDrivenLipSync: stopAudioDrivenLipSyncMock,
    onBargeIn: onBargeInMock,
    triggerMotion: triggerMotionMock,
    setExpression: setExpressionMock,
    updateLookAt: updateLookAtMock,
    lookAtScreenPoint: lookAtScreenPointMock,
    setInspecting: setInspectingMock,
    setThinking: setThinkingMock,
    setFacing: setFacingMock,
    setScreenPosition: setScreenPositionMock,
    setLocomotionState: setLocomotionStateMock,
    stepLocomotion: stepLocomotionMock,
    setDangleState: setDangleStateMock,
    updateExpressions: updateExpressionsMock,
    setFaceTrackingActive: setFaceTrackingActiveMock,
    playGesture: playGestureMock,
    dispose: disposeVRMMock,
    getScreenBounds: () => null,
  }),
}));

const faceDataRef = ref<any>({ isDetected: false, head: { yaw: 0, pitch: 0 }, expressions: {} });
const isTrackingRef = ref(false);
const startTrackingMock = vi.fn();
const stopTrackingMock = vi.fn();
const captureFrameMock = vi.fn();

vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({
    faceData: faceDataRef,
    isTracking: isTrackingRef,
    startTracking: startTrackingMock,
    stopTracking: stopTrackingMock,
    captureFrame: captureFrameMock,
  }),
}));

import VRMEngine from '../../src/components/VRMEngine.vue';
import { useWidgetWindow } from '../../src/composables/useWidgetWindow';

describe('VRMEngine.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    faceDataRef.value = { isDetected: false, head: { yaw: 0, pitch: 0 }, expressions: {} };
    isTrackingRef.value = false;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('đang kéo mà con trỏ ra khỏi cửa sổ thì báo hướng màn hình bên cạnh, trong cửa sổ thì không', async () => {
    const wrapper = mount(VRMEngine, { props: { modelConfig: { filename: 'avatar.vrm' } } });
    await flushPromises();
    const fire = (target: EventTarget, type: string, clientX: number, clientY: number) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));
    fire(wrapper.find('canvas').element, 'pointerdown', 300, 300);
    fire(window, 'pointermove', 400, 300);
    expect(wrapper.emitted('dragOutside')).toBeUndefined();
    fire(window, 'pointermove', window.innerWidth + 40, 300);
    fire(window, 'pointermove', -40, 300);
    expect(wrapper.emitted('dragOutside')).toEqual([['right'], ['left']]);
    fire(window, 'pointerup', -40, 300);
    wrapper.unmount();
  });

  it('đang kéo nhân vật thì cả cửa sổ bắt chuột (đọc qua template ref thật)', async () => {
    const invokeBackend = vi.fn().mockResolvedValue(undefined);
    const engineRef = ref<any>(null);
    let updateZones: () => void = () => {};
    const Host = defineComponent({
      setup() {
        updateZones = useWidgetWindow({
          isCollapsed: ref(true),
          messagesLength: ref(0),
          toolPanel: ref(null),
          chatUIRef: ref(null),
          chatContainer: ref(null),
          miniIconsRef: ref(null),
          toolPanelZoneRef: ref(null),
          engineRef,
          platform: { invokeBackend } as any,
        }).updateInteractiveZones;
        return () => h(VRMEngine, { ref: engineRef, modelConfig: { filename: 'avatar.vrm' } });
      },
    });
    const wrapper = mount(Host);
    await flushPromises();
    const fire = (target: EventTarget, type: string, clientX: number) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY: 300 }));
    fire(wrapper.find('canvas').element, 'pointerdown', 300);
    fire(window, 'pointermove', 400);
    expect(engineRef.value.isDragging).toBe(true);
    updateZones();
    expect(invokeBackend).toHaveBeenLastCalledWith('update_interactive_zones', {
      zones: [{ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }],
    });
    fire(window, 'pointerup', 400);
    wrapper.unmount();
  });

  it('should mount and initialize the 3D engine and load the default model', async () => {
    const wrapper = mount(VRMEngine, {
      props: {
        modelConfig: { filename: 'avatar.vrm' },
      },
    });
    await flushPromises();

    expect(wrapper.exists()).toBe(true);
    expect(initRendererMock).toHaveBeenCalled();
    expect(loadModelMock).toHaveBeenCalledWith('/models/vrm/avatar.vrm');
    expect(loadAnimationClipsMock).toHaveBeenCalledTimes(1);
    expect(startRenderLoopMock).toHaveBeenCalled();
    expect(startAutoBlinkMock).toHaveBeenCalled();
  });

  it('drives locomotion from the renderer frame callback instead of a second RAF loop', async () => {
    mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    expect(setFrameUpdateMock).toHaveBeenCalledTimes(1);
    const update = setFrameUpdateMock.mock.calls[0][0] as (delta: number) => void;
    expect(update).toBeTypeOf('function');

    setScreenPositionMock.mockClear();
    stepLocomotionMock.mockClear();
    setLocomotionStateMock.mockClear();

    update(1 / 60);

    expect(setScreenPositionMock).toHaveBeenCalledTimes(1);
    // U33b: fallback locomotionLoop đẩy bước cố định 120 Hz qua stepLocomotion (2 bước cho 1/60s)
    // và KHÔNG gọi setLocomotionState để tránh kéo drivenByFixedStep về false.
    expect(stepLocomotionMock).toHaveBeenCalledTimes(2);
    expect(setLocomotionStateMock).not.toHaveBeenCalled();
  });

  it('should resolve absolute/url modelConfig path', async () => {
    mount(VRMEngine, {
      props: {
        modelConfig: { filename: 'http://example.com/avatar.vrm' },
      },
    });
    await flushPromises();
    expect(loadModelMock).toHaveBeenCalledWith('http://example.com/avatar.vrm');
  });

  it('should resolve windows absolute paths', async () => {
    mount(VRMEngine, {
      props: {
        modelConfig: { filename: 'C:\\models\\my-avatar.vrm' },
      },
    });
    await flushPromises();
    expect(loadModelMock).toHaveBeenCalledWith('file:///C:/models/my-avatar.vrm');
  });

  it('thử bellatrix-0.2.7.vrm trước rồi rơi về 0.2.6, 0.2.5, to15, k184 và Liva.vrm khi bật preferBellatrix nhưng thiếu tệp', async () => {
    loadModelMock
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockResolvedValueOnce(true);

    mount(VRMEngine, {
      props: {
        modelConfig: { filename: 'Liva.vrm', preferBellatrix: true },
      },
    });
    await flushPromises();

    expect(loadModelMock).toHaveBeenNthCalledWith(1, '/models/vrm/bellatrix-0.2.7.vrm');
    expect(loadModelMock).toHaveBeenNthCalledWith(2, '/models/vrm/bellatrix-0.2.6.vrm');
    expect(loadModelMock).toHaveBeenNthCalledWith(3, '/models/vrm/bellatrix-0.2.5-can-mat.vrm');
    expect(loadModelMock).toHaveBeenNthCalledWith(4, '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm');
    expect(loadModelMock).toHaveBeenNthCalledWith(5, '/models/vrm/bellatrix-0.2.0-k184.vrm');
    expect(loadModelMock).toHaveBeenNthCalledWith(6, '/models/vrm/Liva.vrm');
  });

  it('should expose start/stop lip sync APIs', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    wrapper.vm.startLipSync();
    expect(startLipSyncMock).toHaveBeenCalled();

    wrapper.vm.stopLipSync();
    expect(stopLipSyncMock).toHaveBeenCalled();
  });

  it('should expose audio lip sync APIs', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    // Engine chỉ ĐỌC analyser do useSpeakerPlayback sở hữu; nó không được nhận
    // AudioContext hay source, vì nhận là mở lại cửa cho việc tự nối đồ thị âm
    // thanh — đúng hai lỗi U24 (nhân đôi tiếng, analyser bám chunk chưa phát).
    const mockAnalyser = {} as AnalyserNode;

    wrapper.vm.startAudioLipSync(mockAnalyser);
    expect(startAudioDrivenLipSyncMock).toHaveBeenCalledWith(mockAnalyser);

    wrapper.vm.stopAudioLipSync();
    expect(stopAudioDrivenLipSyncMock).toHaveBeenCalled();
  });

  it('should expose onBargeIn and forward to use3DModel', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    wrapper.vm.onBargeIn();
    expect(onBargeInMock).toHaveBeenCalled();
  });

  it('should expose persistent inspection focus and clear it back to the user', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    wrapper.vm.inspectScreenPoint(0.2, 0.6);
    expect(setInspectingMock).toHaveBeenCalledWith(true);
    expect(lookAtScreenPointMock).toHaveBeenCalledWith(0.2, 0.6);

    wrapper.vm.clearInspection();
    expect(setInspectingMock).toHaveBeenCalledWith(false);
    expect(setFacingMock).toHaveBeenCalledWith(1, false);
    expect(updateLookAtMock).toHaveBeenCalledWith(0, 0);
  });

  it('should toggle camera face tracking', async () => {
    // Spy on requestAnimationFrame
    const spyRaf = vi.spyOn(window, 'requestAnimationFrame');

    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    // Initial state: camera off
    expect(wrapper.vm.isCameraOn).toBe(false);

    // Turn ON
    isTrackingRef.value = true;
    await wrapper.find('button.camera-toggle').trigger('click');
    expect(startTrackingMock).toHaveBeenCalled();
    expect(setFaceTrackingActiveMock).toHaveBeenCalledWith(true);
    expect(wrapper.vm.isCameraOn).toBe(true);

    // Face tracking loop execution
    faceDataRef.value = {
      isDetected: true,
      head: { yaw: 0.1, pitch: -0.2 },
      expressions: { blink: 0.5 },
    };

    // Trigger RAF callback
    const rafCallback = spyRaf.mock.calls[0]?.[0];
    if (rafCallback) {
      rafCallback(100);
      expect(updateLookAtMock).toHaveBeenCalledWith(-0.1, -0.2);
      expect(updateExpressionsMock).toHaveBeenCalledWith({ blink: 0.5 });
    }

    // Turn OFF
    isTrackingRef.value = false;
    await wrapper.find('button.camera-toggle').trigger('click');
    expect(stopTrackingMock).toHaveBeenCalled();
    expect(setFaceTrackingActiveMock).toHaveBeenCalledWith(false);
    expect(wrapper.vm.isCameraOn).toBe(false);

    spyRaf.mockRestore();
  });

  it('setExpression đưa đúng cảm xúc xuống renderer, không phải một chuyển động ngẫu nhiên', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();
    triggerMotionMock.mockClear();

    wrapper.vm.setExpression('sad');
    expect(setExpressionMock).toHaveBeenCalledWith('sad', undefined, undefined);

    wrapper.vm.setExpression('neutral');
    expect(setExpressionMock).toHaveBeenLastCalledWith('neutral', undefined, undefined);

    // Bản cũ bỏ qua tên cảm xúc và gọi triggerMotion (happy/surprised/relaxed ngẫu nhiên).
    expect(triggerMotionMock).not.toHaveBeenCalled();
  });

  it('should capture frame for AI', () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });

    wrapper.vm.captureFrameForAI();
    expect(captureFrameMock).toHaveBeenCalled();
  });

  it('gọi thử động tác bằng sự kiện liva:try-gesture, gỡ khi unmount', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();
    const tryGesture = (detail: Record<string, string>) =>
      window.dispatchEvent(new CustomEvent('liva:try-gesture', { detail }));

    // Các bài trước để lại thể hiện còn gắn, nên so số lần gọi trước và sau khi gỡ.
    tryGesture({ gesture: 'fan_hot' });
    const mounted = playGestureMock.mock.calls.length;
    expect(playGestureMock).toHaveBeenCalledWith('fan_hot', undefined);

    wrapper.unmount();
    playGestureMock.mockClear();
    tryGesture({ gesture: 'fan_hot' });
    expect(playGestureMock).toHaveBeenCalledTimes(mounted - 1);
  });

  it('should clean up on unmount', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    wrapper.unmount();
    expect(setFrameUpdateMock).toHaveBeenLastCalledWith(null);
    expect(disposeVRMMock).toHaveBeenCalled();
  });

  it('hỗ trợ tóm kéo avatar và quăng né sang góc màn hình (Avatar Grab & Fling)', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    const canvas = wrapper.find('canvas');

    // 1. Nhấn chuột và rê > 6px để bắt đầu kéo
    canvas.element.dispatchEvent(new PointerEvent('pointerdown', { clientX: 500, clientY: 500, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 520, clientY: 480 }));

    expect(setDangleStateMock).toHaveBeenCalledWith(true, { x: expect.any(Number), y: expect.any(Number) });

    // 2. Thả chuột để ném avatar về góc
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: 520, clientY: 480 }));
    expect(setDangleStateMock.mock.lastCall?.[0]).toBe(false);
    // Thả không gật đầu
    expect(playGestureMock).not.toHaveBeenCalled();

    // 3. Gọi dockToCorner() trực tiếp
    expect((wrapper.vm as any).dockToCorner).toBeDefined();
    (wrapper.vm as any).dockToCorner('left');
    (wrapper.vm as any).dockToCorner('right');
    expect(triggerMotionMock).toHaveBeenCalled();
  });

  it('cốc: chạm Lyra ngay sau khi thả không mất lượt đi về chỗ cũ, kéo lại thì huỷ', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' }, releaseTo: 'home', screenPos: { x: 0.5, y: 1 } },
    });
    await flushPromises();
    const canvas = wrapper.find('canvas').element;
    const fire = (target: EventTarget, type: string, clientX: number) =>
      target.dispatchEvent(new PointerEvent(type, { clientX, clientY: 400, button: 0 }));
    const drag = () => {
      fire(canvas, 'pointerdown', 500);
      fire(window, 'pointermove', 900);
      fire(window, 'pointerup', 900);
    };
    const tap = () => {
      fire(canvas, 'pointerdown', 900);
      fire(window, 'pointerup', 900);
    };
    const update = setFrameUpdateMock.mock.calls[0]![0] as (delta: number) => void;
    const walkHome = () => {
      vi.advanceTimersByTime(2000);
      for (let i = 0; i < 300; i += 1) update(1 / 60);
      return setScreenPositionMock.mock.lastCall![0] as number;
    };

    drag();
    tap();
    expect(walkHome()).toBeCloseTo(0.5, 1);

    // Kéo thật lần nữa trong lúc chờ thì lượt hẹn cũ bị huỷ: không đi trong lúc đang cầm
    drag();
    vi.advanceTimersByTime(1000);
    fire(canvas, 'pointerdown', 900);
    fire(window, 'pointermove', 200);
    expect(walkHome()).toBeLessThan(0.3);
    fire(window, 'pointerup', 200);
    wrapper.unmount();
  });

  it('hỗ trợ click đúp (dblclick) để né tức thời sang góc đối diện', async () => {
    const wrapper = mount(VRMEngine, {
      props: { modelConfig: { filename: 'avatar.vrm' } },
    });
    await flushPromises();

    const canvas = wrapper.find('canvas');
    await canvas.trigger('dblclick');
    expect(triggerMotionMock).toHaveBeenCalled();
  });

  it('con trỏ dưới màn hình → pitch dương (nhìn xuống); đứng yên 4 s thì trả ánh nhìn', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const wrapper = mount(VRMEngine, { props: { modelConfig: { filename: 'avatar.vrm' } } });
    await flushPromises();
    vi.useFakeTimers();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: window.innerWidth, clientY: window.innerHeight }));
    expect(updateLookAtMock).toHaveBeenLastCalledWith(25, 15);
    vi.advanceTimersByTime(4000);
    expect(updateLookAtMock).toHaveBeenLastCalledWith(0, 0);
    vi.useRealTimers();
    wrapper.unmount();
  });

  it('khôi phục pointermove gaze listener sau chu kỳ KeepAlive onDeactivated -> onActivated (Điểm 13)', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const active = ref(true);
    const Host = defineComponent({
      components: { KeepAlive, VRMEngine },
      setup() {
        return { active };
      },
      template: `<KeepAlive><VRMEngine v-if="active" :model-config="{ filename: 'avatar.vrm' }" /></KeepAlive>`,
    });

    const wrapper = mount(Host);
    await flushPromises();

    const pointerAddsAfterMount = addSpy.mock.calls.filter(([ev]) => ev === 'pointermove');
    expect(pointerAddsAfterMount.length).toBe(1);
    const pointerHandler = pointerAddsAfterMount[0][1];

    // 1. Khi bị ẩn qua KeepAlive (onDeactivated), tháo đúng listener pointermove
    active.value = false;
    await nextTick();
    expect(stopRenderLoopMock).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith('pointermove', pointerHandler);

    // 2. Khi quay lại qua KeepAlive (onActivated), startMouseLookAt() gắn lại listener & đồng bộ gaze
    const startLoopBefore = startRenderLoopMock.mock.calls.length;
    updateLookAtMock.mockClear();
    active.value = true;
    await nextTick();

    const pointerAddsAfterReactivate = addSpy.mock.calls.filter(([ev]) => ev === 'pointermove');
    expect(pointerAddsAfterReactivate.length).toBe(2);
    expect(pointerAddsAfterReactivate[1][1]).toBe(pointerHandler);
    expect(startRenderLoopMock.mock.calls.length).toBe(startLoopBefore + 1);
    expect(updateLookAtMock).toHaveBeenCalled();

    wrapper.unmount();
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('đường dự phòng: báo khi mất quá 2 giây, khôi phục thì nạp lại và tắt báo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wrapper = mount(VRMEngine, { props: { modelConfig: { filename: 'a.vrm' } } });
    await flushPromises();
    const canvas = wrapper.find('canvas').element;
    const before = loadModelMock.mock.calls.length;

    canvas.dispatchEvent(new Event('webglcontextlost'));
    await flushPromises();
    vi.advanceTimersByTime(2100);
    await flushPromises();
    expect(wrapper.find('[data-testid="vrm-graphics-lost"]').exists()).toBe(true);

    canvas.dispatchEvent(new Event('webglcontextrestored'));
    await flushPromises();
    expect(loadModelMock.mock.calls.length).toBe(before + 1);
    expect(wrapper.find('[data-testid="vrm-graphics-lost"]').exists()).toBe(false);
    wrapper.unmount();
    vi.useRealTimers();
  });

  describe('worker error surfacing', () => {
    function installWorkerEnv() {
      const origWorker = (globalThis as any).Worker;
      const origOffscreen = (globalThis as any).OffscreenCanvas;
      const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
      const workers: Array<{
        onmessage: ((ev: MessageEvent) => void) | null;
        onerror: ((ev: ErrorEvent) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        terminate: ReturnType<typeof vi.fn>;
      }> = [];

      class StubWorker {
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onerror: ((ev: ErrorEvent) => void) | null = null;
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
          workers.push(this);
        }
      }

      (globalThis as any).Worker = StubWorker;
      (globalThis as any).OffscreenCanvas = class StubOffscreenCanvas {};
      HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(() => ({} as any));

      return {
        workers,
        restore() {
          (globalThis as any).Worker = origWorker;
          (globalThis as any).OffscreenCanvas = origOffscreen;
          if (origTransfer) {
            HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
          } else {
            delete (HTMLCanvasElement.prototype as any).transferControlToOffscreen;
          }
        },
      };
    }

    it('đồ hoạ hệ thống khởi động lại thì nạp lại đúng model đang hiện', async () => {
      const env = installWorkerEnv();
      try {
        const wrapper = mount(VRMEngine, { props: { modelConfig: { filename: 'avatar.vrm' } } });
        const worker = env.workers[0];
        const send = async (data: unknown) => {
          worker.onmessage?.(new MessageEvent('message', { data }));
          await flushPromises();
        };
        const loads = () =>
          worker.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === 'LOAD_MODEL');
        await send({ type: 'MODEL_LOADED', format: 'vrm' });
        await send({ type: 'ANIMATIONS_LOADED', loaded: [], failures: {} });
        const before = loads().length;

        await send({ type: 'GRAPHICS_RESET' });
        expect(loads()).toHaveLength(before + 1);
        expect(loads().at(-1)).toEqual({ type: 'LOAD_MODEL', modelPath: '/models/vrm/avatar.vrm' });
        await send({ type: 'MODEL_LOADED', format: 'vrm' });
        await send({ type: 'ANIMATIONS_LOADED', loaded: [], failures: {} });
        expect(wrapper.find('.vrm-error').exists()).toBe(false);
        wrapper.unmount();
      } finally {
        env.restore();
      }
    });

    describe('mất ngữ cảnh đồ hoạ', () => {
      const A = '/models/vrm/a.vrm';
      const B = '/models/vrm/b.vrm';

      function start(extra: Record<string, unknown> = {}) {
        const env = installWorkerEnv();
        const wrapper = mount(VRMEngine, {
          props: { modelConfig: { filename: 'a.vrm' }, ...extra },
        });
        const worker = env.workers[0];
        const send = async (data: unknown) => {
          worker.onmessage?.(new MessageEvent('message', { data }));
          await flushPromises();
        };
        const loads = () =>
          worker.postMessage.mock.calls
            .map(([m]) => m)
            .filter((m) => m.type === 'LOAD_MODEL')
            .map((m) => m.modelPath as string);
        const finishLoad = async () => {
          await send({ type: 'MODEL_LOADED', format: 'vrm' });
          await send({ type: 'ANIMATIONS_LOADED', loaded: [], failures: {} });
        };
        const notice = () => wrapper.find('[data-testid="vrm-graphics-lost"]').exists();
        const tick = async (ms: number) => {
          vi.advanceTimersByTime(ms);
          await flushPromises();
        };
        const done = () => {
          wrapper.unmount();
          env.restore();
          vi.useRealTimers();
        };
        return { wrapper, send, loads, finishLoad, notice, tick, done };
      }

      it('khôi phục trong lần nạp đầu thì nạp lại đúng một lần', async () => {
        const t = start();
        await flushPromises();
        expect(t.loads()).toEqual([A]);
        await t.send({ type: 'GRAPHICS_RESET' });
        await t.finishLoad();
        expect(t.loads()).toEqual([A, A]);
        await t.finishLoad();
        expect(t.loads()).toEqual([A, A]);
        t.done();
      });

      it('khôi phục lúc đang đổi đồ thì nạp lại đúng bộ đang chọn, một lần', async () => {
        const t = start();
        await t.finishLoad();
        await t.wrapper.setProps({ modelConfig: { filename: 'b.vrm' } });
        await flushPromises();
        await t.send({ type: 'GRAPHICS_RESET' });
        await t.send({ type: 'GRAPHICS_RESET' });
        await t.finishLoad();
        expect(t.loads()).toEqual([A, B, B]);
        await t.finishLoad();
        expect(t.loads()).toEqual([A, B, B]);
        t.done();
      });

      it('đổi đồ hỏng sau khi khôi phục thì nạp lại bộ đang hiện, không lặp', async () => {
        const t = start();
        await t.finishLoad();
        await t.wrapper.setProps({ modelConfig: { filename: 'b.vrm' } });
        await flushPromises();
        await t.send({ type: 'GRAPHICS_RESET' });
        const fail = { type: 'ERROR', message: 'LOAD_MODEL failed: hỏng' };
        await t.send(fail);
        await t.send(fail);
        expect(t.loads().at(-1)).toBe(A);
        const count = t.loads().length;
        await t.finishLoad();
        expect(t.loads()).toHaveLength(count);
        expect(t.loads().filter((path) => path === A)).toHaveLength(2);
        t.done();
      });

      it('chỉ báo khi mất quá 2 giây và tắt khi nhân vật nạp lại xong', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const t = start();
        await t.finishLoad();

        await t.send({ type: 'GRAPHICS_LOST' });
        await t.tick(1900);
        expect(t.notice()).toBe(false);
        await t.send({ type: 'GRAPHICS_RESET' });
        await t.tick(5000);
        expect(t.notice()).toBe(false);
        await t.finishLoad();

        await t.send({ type: 'GRAPHICS_LOST' });
        await t.tick(2100);
        expect(t.notice()).toBe(true);
        await t.send({ type: 'GRAPHICS_RESET' });
        expect(t.notice()).toBe(true);
        await t.finishLoad();
        expect(t.notice()).toBe(false);
        t.done();
      });

      it('nơi nhúng tự xử lý hỏng thì không hiện dòng báo', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const t = start({ hostHandlesFailure: true });
        await t.finishLoad();
        await t.send({ type: 'GRAPHICS_LOST' });
        await t.tick(3000);
        expect(t.notice()).toBe(false);
        t.done();
      });
    });

    it('renders loadError when worker.onerror fires during initial load (plain Event)', async () => {
      const env = installWorkerEnv();
      try {
        const wrapper = mount(VRMEngine, {
          props: { modelConfig: { filename: 'avatar.vrm' } },
        });
        expect(env.workers.length).toBe(1);
        const worker = env.workers[0];

        worker.onerror?.(new Event('error') as ErrorEvent);
        await flushPromises();

        const errorBox = wrapper.find('.vrm-error');
        expect(errorBox.exists()).toBe(true);
        expect(errorBox.text().trim().length).toBeGreaterThan(0);
        wrapper.unmount();
      } finally {
        env.restore();
      }
    });

    it('surfaces loadError via bridge onError when worker.onerror fires after model load', async () => {
      const env = installWorkerEnv();
      try {
        const wrapper = mount(VRMEngine, {
          props: { modelConfig: { filename: 'avatar.vrm' } },
        });
        expect(env.workers.length).toBe(1);
        const worker = env.workers[0];

        worker.onmessage?.(new MessageEvent('message', { data: { type: 'MODEL_LOADED', format: 'vrm' } }));
        worker.onmessage?.(
          new MessageEvent('message', {
            data: { type: 'ANIMATIONS_LOADED', loaded: [], failures: {} },
          })
        );
        await flushPromises();
        expect(wrapper.find('.vrm-error').exists()).toBe(false);

        worker.onerror?.(new ErrorEvent('error', { message: 'Worker crashed' }));
        await flushPromises();

        const errorBox = wrapper.find('.vrm-error');
        expect(errorBox.exists()).toBe(true);
        expect(errorBox.text()).toContain('Avatar worker error: Worker crashed');
        wrapper.unmount();
      } finally {
        env.restore();
      }
    });
  });
});
