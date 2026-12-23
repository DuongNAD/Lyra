import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import * as THREE from 'three';
import {
  CUP_BUST_CAMERA_DISTANCE_PER_SCALE,
  CUP_BUST_CAMERA_FOV_DEG,
  CUP_BUST_CAMERA_HEIGHT_PER_SCALE,
  CUP_COOL_RIM_DEFAULT_ENABLED,
  CUP_DEFAULT_FRAMING_BY_PROFILE,
  CUP_FRAMING_PULLBACK_IN_S,
  CUP_FRAMING_RETURN_DELAY_S,
  CUP_FRAMING_RETURN_S,
  CUP_FULL_CAMERA_FOV_DEG,
  FULL_BODY_PULLBACK_GESTURES,
  FULL_BODY_PULLBACK_LOCOMOTION_STATES,
  computeBustCameraPose,
  computeFullCameraPose,
  createAdaptiveCameraFramingController,
  parseCupCameraFramingMode,
  parseCupCoolRimMode,
  requiresFullBodyFraming,
  resolveCupCameraFraming,
  resolveCupCoolRimEnabled,
  type CupCameraFramingMode,
  type CupCameraFramingSnapshot,
} from '../../src/cup/cupCameraFraming';
import {
  applyCameraProjectionWithParallax,
  DEFAULT_AVATAR_CAMERA_FOV_DEG,
  DEFAULT_AVATAR_CAMERA_POSITION,
  DEFAULT_AVATAR_CAMERA_TARGET,
  type CupCameraParallaxPayload,
  type OffAxisCameraLike,
} from '../../src/cup/cupParallaxWiring';
import {
  CUP_COOL_RIM_LEFT_COLOR,
  CUP_COOL_RIM_LEFT_INTENSITY,
  CUP_COOL_RIM_RIGHT_COLOR,
  CUP_COOL_RIM_RIGHT_INTENSITY,
  PBR_RIM_INTENSITY,
  addAvatarLights,
  setCupCoolRimLights,
} from '../../src/utils/avatarLighting';
import { smootherstep } from '../../src/utils/avatarMotionSoftener';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';
import { use3DModel } from '../../src/composables/use3DModel';

const engineCameraFramingProps = vi.fn<
  (cameraFraming: CupCameraFramingMode | undefined, cupCoolRim: boolean | undefined) => void
>();
const engineSetCameraFraming = vi.fn<(mode: CupCameraFramingMode, coolRim?: boolean) => void>();
const engineSetDangleState = vi.fn<(active: boolean, velocityX?: number) => void>();
let engineMockFramingSnapshot: CupCameraFramingSnapshot | null = null;

vi.mock('../../src/components/VRMEngine.vue', () => ({
  default: defineComponent({
    name: 'VRMEngineStub',
    props: {
      cameraFraming: { type: String, default: undefined },
      cupCoolRim: { type: Boolean, default: undefined },
    },
    setup(props, { expose }) {
      engineCameraFramingProps(
        props.cameraFraming as CupCameraFramingMode | undefined,
        props.cupCoolRim,
      );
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
        updateLookAt: vi.fn(),
        setOffAxisParallax: vi.fn(),
        setCameraFraming: (mode: CupCameraFramingMode, coolRim?: boolean) =>
          engineSetCameraFraming(mode, coolRim),
        getCameraFramingSnapshot: () => engineMockFramingSnapshot,
        setDangleState: (active: boolean, pointer?: { x: number; y: number }) =>
          engineSetDangleState(active, pointer),
        isLoaded: ref(true),
      });
      return () =>
        h('div', {
          'data-testid': 'vrm-engine-stub',
          'data-prop-framing': props.cameraFraming ?? '',
          'data-prop-cool-rim': String(Boolean(props.cupCoolRim)),
        });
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

function createFakeCamera(aspect = 810 / 1800) {
  const position = {
    x: DEFAULT_AVATAR_CAMERA_POSITION.x,
    y: DEFAULT_AVATAR_CAMERA_POSITION.y,
    z: DEFAULT_AVATAR_CAMERA_POSITION.z,
    set(x: number, y: number, z: number) {
      this.x = x;
      this.y = y;
      this.z = z;
    },
  };
  let lastLookAt: [number, number, number] | null = null;
  let updateProjectionCalls = 0;
  let projArray: number[] = [];
  let quatIdentityCalls = 0;
  let inverseInverted = false;
  const camera: OffAxisCameraLike = {
    aspect,
    fov: DEFAULT_AVATAR_CAMERA_FOV_DEG,
    near: 0.1,
    far: 20,
    position,
    lookAt(x: number, y: number, z: number) {
      lastLookAt = [x, y, z];
    },
    updateProjectionMatrix() {
      updateProjectionCalls += 1;
    },
    quaternion: {
      identity() {
        quatIdentityCalls += 1;
      },
    },
    projectionMatrix: {
      fromArray(arr: ArrayLike<number>) {
        projArray = Array.from(arr);
      },
    },
    projectionMatrixInverse: {
      copy() {
        return {
          invert() {
            inverseInverted = true;
          },
        };
      },
    },
  };
  return {
    camera,
    position,
    getLastLookAt: () => lastLookAt,
    getUpdateProjectionCalls: () => updateProjectionCalls,
    getProjArray: () => projArray,
    getQuatIdentityCalls: () => quatIdentityCalls,
    isInverseInverted: () => inverseInverted,
  };
}

describe('KA12 — cupCameraFraming (khung hình thích ứng bán thân FOV 22° + giữ nguyên Pi)', () => {
  beforeEach(() => {
    engineCameraFramingProps.mockClear();
    engineSetCameraFraming.mockClear();
    engineSetDangleState.mockClear();
    engineMockFramingSnapshot = null;
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
    document.querySelectorAll('meta[name="liva-cup-frame"], meta[name="liva-cup-rim"]').forEach((m) =>
      m.remove(),
    );
  });

  it('khoá hằng chọn khung duy nhất theo hồ sơ: PC mặc định bust (22°), Pi giữ nguyên full (30°)', () => {
    expect(CUP_DEFAULT_FRAMING_BY_PROFILE).toEqual({
      default: 'bust',
      pi: 'full',
    });
    expect(Object.isFrozen(CUP_DEFAULT_FRAMING_BY_PROFILE)).toBe(true);
    expect(CUP_BUST_CAMERA_FOV_DEG).toBe(22);
    expect(CUP_FULL_CAMERA_FOV_DEG).toBe(30);
    expect(CUP_FRAMING_RETURN_DELAY_S).toBeCloseTo(0.6, 6);

    // PC ('default') mặc định bán thân; Pi ('pi') giữ toàn thân
    expect(resolveCupCameraFraming({ profile: 'default', search: '', metaContent: null })).toBe('bust');
    expect(resolveCupCameraFraming({ profile: 'pi', search: '', metaContent: null })).toBe('full');

    // Phân giải chuỗi hợp lệ & lạ
    expect(parseCupCameraFramingMode('bust')).toBe('bust');
    expect(parseCupCameraFramingMode('BAN-THAN')).toBe('bust');
    expect(parseCupCameraFramingMode('full')).toBe('full');
    expect(parseCupCameraFramingMode('toan-than')).toBe('full');
    expect(parseCupCameraFramingMode('invalid')).toBeNull();
    expect(parseCupCameraFramingMode(null)).toBeNull();

    // Thứ tự ưu tiên: prop > ?frame= > <meta name="liva-cup-frame"> > mặc định theo hồ sơ
    expect(
      resolveCupCameraFraming({
        profile: 'default',
        frameProp: 'full',
        search: '?frame=bust',
        metaContent: 'bust',
      }),
    ).toBe('full');
    expect(
      resolveCupCameraFraming({
        profile: 'pi',
        search: '?frame=bust',
        metaContent: 'full',
      }),
    ).toBe('bust');
    expect(
      resolveCupCameraFraming({
        profile: 'default',
        search: '?frame=unknown',
        metaContent: 'full',
      }),
    ).toBe('full');

    // Đọc từ thẻ <meta> thật trong DOM khi không truyền metaContent
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'liva-cup-frame');
    meta.setAttribute('content', 'full');
    document.head.appendChild(meta);
    expect(resolveCupCameraFraming({ profile: 'default', search: '' })).toBe('full');
  });

  it('phân giải đèn viền lạnh mức vừa: bật mặc định ở PC bán thân, TẮT mặc định ở Pi và khung toàn thân', () => {
    expect(CUP_COOL_RIM_DEFAULT_ENABLED).toBe(true);
    expect(resolveCupCoolRimEnabled({ profile: 'default', framing: 'bust', search: '', metaContent: null })).toBe(
      true,
    );
    expect(resolveCupCoolRimEnabled({ profile: 'default', framing: 'full', search: '', metaContent: null })).toBe(
      false,
    );
    expect(resolveCupCoolRimEnabled({ profile: 'pi', framing: 'full', search: '', metaContent: null })).toBe(
      false,
    );
    expect(resolveCupCoolRimEnabled({ profile: 'pi', framing: 'bust', search: '', metaContent: null })).toBe(
      false,
    );

    // Ghi đè qua prop, ?rim=, <meta name="liva-cup-rim">
    expect(parseCupCoolRimMode('cool')).toBe('cool');
    expect(parseCupCoolRimMode('1')).toBe('cool');
    expect(parseCupCoolRimMode('default')).toBe('default');
    expect(parseCupCoolRimMode('327')).toBe('default');
    expect(parseCupCoolRimMode('off')).toBe('default');
    expect(parseCupCoolRimMode('nope')).toBeNull();
    expect(parseCupCoolRimMode(undefined)).toBeNull();

    expect(
      resolveCupCoolRimEnabled({ profile: 'default', framing: 'bust', rimProp: false, search: '?rim=cool' }),
    ).toBe(false);
    expect(
      resolveCupCoolRimEnabled({ profile: 'pi', framing: 'full', rimProp: 'cool' }),
    ).toBe(true);
    expect(
      resolveCupCoolRimEnabled({ profile: 'default', framing: 'bust', search: '?rim=default' }),
    ).toBe(false);
    expect(
      resolveCupCoolRimEnabled({ profile: 'default', framing: 'full', search: '?rim=cool' }),
    ).toBe(true);

    const meta = document.createElement('meta');
    meta.setAttribute('name', 'liva-cup-rim');
    meta.setAttribute('content', 'default');
    document.head.appendChild(meta);
    expect(resolveCupCoolRimEnabled({ profile: 'default', framing: 'bust', search: '' })).toBe(false);
  });

  it('nhận diện đúng đủ 5 clip di chuyển và trạng thái nhấc/thả, không kích nhầm khi đứng yên hay cử chỉ thường', () => {
    expect(FULL_BODY_PULLBACK_LOCOMOTION_STATES).toContain('walk');
    expect(FULL_BODY_PULLBACK_LOCOMOTION_STATES).toContain('run');
    expect(FULL_BODY_PULLBACK_LOCOMOTION_STATES).toContain('jump');
    expect(FULL_BODY_PULLBACK_LOCOMOTION_STATES).toContain('dangle');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('come_closer');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('step_back');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('lyra_walk');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('lyra_run');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('lyra_jump_small');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('lyra_come_closer');
    expect(FULL_BODY_PULLBACK_GESTURES).toContain('lyra_step_back');

    for (const state of ['walk', 'run', 'jump', 'dangle']) {
      expect(requiresFullBodyFraming({ locomotionState: state })).toBe(true);
    }
    for (const gesture of [
      'lyra_walk',
      'lyra_run',
      'lyra_jump_small',
      'lyra_come_closer',
      'lyra_step_back',
      'come_closer',
      'step_back',
    ]) {
      expect(requiresFullBodyFraming({ activeGesture: gesture })).toBe(true);
    }
    expect(requiresFullBodyFraming({ dangleActive: true })).toBe(true);

    expect(requiresFullBodyFraming()).toBe(false);
    expect(requiresFullBodyFraming({ locomotionState: 'idle', activeGesture: null, dangleActive: false })).toBe(
      false,
    );
    expect(requiresFullBodyFraming({ locomotionState: 'idle', activeGesture: 'nod_yes' })).toBe(false);
    expect(requiresFullBodyFraming({ locomotionState: 'idle', activeGesture: 'wave_hello' })).toBe(false);
  });

  it('chế độ bán thân lùi mượt ra toàn thân bằng smootherstep và giữ 0,6 s rồi mới thu về bán thân', () => {
    const rootPos = { x: 0, y: -0.38, z: 0 };
    const ctrl = createAdaptiveCameraFramingController('bust');

    // Khởi đầu ở bán thân FOV 22°, không transitioning
    const idleSnap = ctrl.update(0, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    expect(idleSnap.configuredMode).toBe('bust');
    expect(idleSnap.activeFrame).toBe('bust');
    expect(idleSnap.pullbackWeight).toBe(0);
    expect(idleSnap.transitioning).toBe(false);
    expect(idleSnap.pose.fov).toBeCloseTo(22, 6);
    expect(idleSnap.pose.position.z).toBeCloseTo(CUP_BUST_CAMERA_DISTANCE_PER_SCALE * 0.72, 6);
    expect(idleSnap.pose.position.y).toBeCloseTo(
      rootPos.y + CUP_BUST_CAMERA_HEIGHT_PER_SCALE * 0.72,
      6,
    );
    expect(idleSnap.pose.target.y).toBeCloseTo(idleSnap.pose.position.y, 6);

    // Kích hoạt đi bộ (`walk`) — kiểm tra chính xác đường cong smootherstep tại nửa hành trình
    const halfIn = ctrl.update(CUP_FRAMING_PULLBACK_IN_S * 0.5, {
      locomotionState: 'walk',
      rootPosition: rootPos,
      avatarScale: 0.72,
    });
    expect(halfIn.fullBodyRequested).toBe(true);
    expect(halfIn.transitioning).toBe(true);
    expect(halfIn.pullbackProgress).toBeCloseTo(0.5, 6);
    expect(halfIn.pullbackWeight).toBeCloseTo(smootherstep(0.5), 6);
    expect(halfIn.pose.fov).toBeCloseTo(22 + (30 - 22) * smootherstep(0.5), 5);

    // Kết thúc lùi ra toàn thân (sau phần còn lại của pullbackInDurationS)
    const fullOut = ctrl.update(CUP_FRAMING_PULLBACK_IN_S * 0.6, {
      locomotionState: 'walk',
      rootPosition: rootPos,
      avatarScale: 0.72,
    });
    expect(fullOut.activeFrame).toBe('full');
    expect(fullOut.pullbackWeight).toBe(1);
    expect(fullOut.transitioning).toBe(false);
    expect(fullOut.pose.fov).toBeCloseTo(30, 6);
    expect(fullOut.pose.position).toEqual(DEFAULT_AVATAR_CAMERA_POSITION);
    expect(fullOut.pose.target).toEqual(DEFAULT_AVATAR_CAMERA_TARGET);

    // Dừng đi bộ: trong suốt 0,5 s đầu (< 0,6 s) vẫn PHẢI giữ nguyên toàn thân (weight = 1)
    const holding1 = ctrl.update(0.25, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    const holding2 = ctrl.update(0.25, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    expect(holding1.pullbackWeight).toBe(1);
    expect(holding2.pullbackWeight).toBe(1);
    expect(holding2.transitioning).toBe(true);
    expect(holding2.returnDelayRemainingS).toBeCloseTo(0.1, 4);

    // Kích hoạt lại `come_closer` trong lúc đang chờ trễ -> reset đồng hồ trễ, giữ toàn thân
    const reTriggered = ctrl.update(0.05, {
      locomotionState: 'idle',
      activeGesture: 'come_closer',
      rootPosition: rootPos,
      avatarScale: 0.72,
    });
    expect(reTriggered.pullbackWeight).toBe(1);
    expect(reTriggered.returnDelayRemainingS).toBe(0);

    // Thả về idle và đi quá ngưỡng trễ 0,6 s (trong nhiều bước nhỏ <= 0,25 s)
    ctrl.update(0.25, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    ctrl.update(0.25, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    const justPastDelay = ctrl.update(0.2, {
      locomotionState: 'idle',
      rootPosition: rootPos,
      avatarScale: 0.72,
    });
    // 0.1 s vượt ngưỡng trễ đã bắt đầu thu mượt về bán thân theo smootherstep
    const expectedProgress = 1 - 0.1 / CUP_FRAMING_RETURN_S;
    expect(justPastDelay.returnDelayRemainingS).toBe(0);
    expect(justPastDelay.pullbackProgress).toBeCloseTo(expectedProgress, 5);
    expect(justPastDelay.pullbackWeight).toBeCloseTo(smootherstep(expectedProgress), 5);
    expect(justPastDelay.pose.fov).toBeLessThan(30);
    expect(justPastDelay.pose.fov).toBeGreaterThan(22);

    // Tiến thêm đủ CUP_FRAMING_RETURN_S -> trở về bán thân hoàn toàn
    for (let i = 0; i < 4; i += 1) {
      ctrl.update(0.2, { locomotionState: 'idle', rootPosition: rootPos, avatarScale: 0.72 });
    }
    const backToBust = ctrl.getSnapshot();
    expect(backToBust.activeFrame).toBe('bust');
    expect(backToBust.pullbackWeight).toBe(0);
    expect(backToBust.transitioning).toBe(false);
    expect(backToBust.pose.fov).toBeCloseTo(22, 6);
  });

  it('chế độ full (hồ sơ Pi / desktop) luôn giữ toàn thân FOV 30° dù đang chạy clip di chuyển hay nhấc/thả', () => {
    const ctrl = createAdaptiveCameraFramingController('full');
    expect(ctrl.getMode()).toBe('full');
    expect(ctrl.isTransitioning()).toBe(false);

    const duringWalk = ctrl.update(0.1, { locomotionState: 'walk', dangleActive: true, avatarScale: 0.72 });
    expect(duringWalk.configuredMode).toBe('full');
    expect(duringWalk.activeFrame).toBe('full');
    expect(duringWalk.pullbackWeight).toBe(1);
    expect(duringWalk.transitioning).toBe(false);
    expect(duringWalk.pose.fov).toBe(30);
    expect(duringWalk.pose.position).toEqual(DEFAULT_AVATAR_CAMERA_POSITION);

    // Đổi mode sang bust rồi reset & fallback tham số biên không hợp lệ
    ctrl.setMode('bust');
    expect(ctrl.getMode()).toBe('bust');
    ctrl.update(0.2, { dangleActive: true });
    expect(ctrl.getSnapshot().pullbackWeight).toBeGreaterThan(0);
    ctrl.reset();
    expect(ctrl.getSnapshot().pullbackWeight).toBe(0);

    const safePose = computeBustCameraPose({
      rootPosition: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NaN },
      avatarScale: -2,
      bustFovDeg: 0,
      bustDistancePerScale: -1,
      bustHeightPerScale: Number.NaN,
    });
    expect(safePose.fov).toBe(CUP_BUST_CAMERA_FOV_DEG);
    expect(Number.isFinite(safePose.position.z)).toBe(true);
    expect(computeFullCameraPose(-5).fov).toBe(CUP_FULL_CAMERA_FOV_DEG);
  });

  it('tương thích hoàn toàn với thị sai lệch trục KD16 cả khi BẬT và khi TẮT ở bán thân FOV 22° lẫn trung gian', () => {
    const bustPose = computeBustCameraPose({ rootPosition: { x: 0, y: -0.38, z: 0 }, avatarScale: 0.72 });
    const fake = createFakeCamera(810 / 1800);

    // 1. Thị sai TẮT ở bán thân -> FOV 22°, vị trí & lookAt khớp bustPose
    applyCameraProjectionWithParallax(fake.camera, null, { width: 1.4, height: 3.1 }, bustPose);
    expect(fake.camera.fov).toBeCloseTo(22, 6);
    expect(fake.position.z).toBeCloseTo(bustPose.position.z, 6);
    expect(fake.getLastLookAt()).toEqual([bustPose.target.x, bustPose.target.y, bustPose.target.z]);
    expect(fake.getUpdateProjectionCalls()).toBe(1);

    // 2. Thị sai BẬT ở đúng tâm mắt (0, 0, defaultViewerZMm) -> khớp liền mạch FOV 22° không giật
    const centeredPayload: CupCameraParallaxPayload = {
      active: true,
      effectiveEyeMm: { x: 0, y: 0, z: 600 },
      defaultViewerZMm: 600,
      screenHeightMm: 162.56,
      parallaxWeight: 1,
    };
    applyCameraProjectionWithParallax(fake.camera, centeredPayload, { width: 1.4, height: 3.1 }, bustPose);
    const centeredMat = fake.getProjArray();
    expect(centeredMat).toHaveLength(16);
    expect(centeredMat[8]).toBeCloseTo(0, 6);
    expect(centeredMat[9]).toBeCloseTo(0, 6);
    expect(centeredMat[5]).toBeCloseTo(1 / Math.tan((22 * Math.PI) / 360), 5);
    expect(fake.position.z).toBeCloseTo(bustPose.position.z, 6);
    expect(fake.getQuatIdentityCalls()).toBe(1);
    expect(fake.isInverseInverted()).toBe(true);

    // 3. Thị sai BẬT với mắt lệch sang phải & cao hơn -> dịch máy ảnh quanh bustPose và tạo ma trận lệch trục
    const shiftedPayload: CupCameraParallaxPayload = {
      active: true,
      effectiveEyeMm: { x: 85, y: 35, z: 540 },
      defaultViewerZMm: 600,
      screenHeightMm: 162.56,
      parallaxWeight: 0.9,
    };
    applyCameraProjectionWithParallax(fake.camera, shiftedPayload, { width: 1.4, height: 3.1 }, bustPose);
    const shiftedMat = fake.getProjArray();
    expect(fake.position.x).toBeGreaterThan(bustPose.position.x);
    expect(fake.position.y).toBeGreaterThan(bustPose.position.y);
    expect(fake.position.z).toBeLessThan(bustPose.position.z);
    expect(Math.abs(shiftedMat[8])).toBeGreaterThan(0.05);
    expect(Math.abs(shiftedMat[9])).toBeGreaterThan(0.01);

    // 4. Trong lúc chuyển mượt giữa bán thân (22°) và toàn thân (30°) khi thị sai vẫn BẬT -> m[5] khớp đúng FOV nội suy 26°
    const midPose = {
      position: { x: 0, y: 0.78, z: 4.18 },
      target: { x: 0, y: 0.76, z: 0 },
      fov: 26,
    };
    applyCameraProjectionWithParallax(fake.camera, centeredPayload, { width: 1.4, height: 3.1 }, midPose);
    expect(fake.getProjArray()[5]).toBeCloseTo(1 / Math.tan((26 * Math.PI) / 360), 5);
  });

  it('setCupCoolRimLights: 0 thêm đèn khi tắt, bật 2 đèn lạnh mức vừa trên PBR, tự ẩn trên Toon và giữ nguyên avatarPbrRim', () => {
    const scene = new THREE.Scene();
    const baseLights = addAvatarLights(scene, 'pbr');
    const initialCount = scene.children.length;

    // Khi tắt và chưa tạo -> không thêm đèn vào scene (0 overhead cho Pi & desktop)
    const none = setCupCoolRimLights(scene, null, false, 'pbr');
    expect(none).toBeNull();
    expect(scene.children.length).toBe(initialCount);

    // Bật trên PBR -> thêm 2 đèn lạnh mức vừa 1.8 / 1.5, giữ nguyên avatarPbrRim = 0.7
    const cool = setCupCoolRimLights(scene, null, true, 'pbr');
    expect(cool).not.toBeNull();
    expect(scene.children.length).toBe(initialCount + 2);
    expect(cool?.right.color.getHex()).toBe(CUP_COOL_RIM_RIGHT_COLOR);
    expect(cool?.right.intensity).toBeCloseTo(CUP_COOL_RIM_RIGHT_INTENSITY, 6);
    expect(cool?.right.visible).toBe(true);
    expect(cool?.left.color.getHex()).toBe(CUP_COOL_RIM_LEFT_COLOR);
    expect(cool?.left.intensity).toBeCloseTo(CUP_COOL_RIM_LEFT_INTENSITY, 6);
    expect(cool?.left.visible).toBe(true);
    const pbrRim = baseLights.pbr.find((l) => l.name === 'avatarPbrRim');
    expect(pbrRim?.intensity).toBeCloseTo(PBR_RIM_INTENSITY, 6);

    // Chuyển bộ đèn sang toon -> tự ẩn đèn viền lạnh
    setCupCoolRimLights(scene, cool, true, 'toon');
    expect(cool?.right.visible).toBe(false);
    expect(cool?.left.visible).toBe(false);

    // Tắt đèn viền lạnh trên PBR -> ẩn hẳn
    setCupCoolRimLights(scene, cool, false, 'pbr');
    expect(cool?.right.visible).toBe(false);
    expect(cool?.left.visible).toBe(false);
  });

  it('use3DModel hỗ trợ cameraFraming=bust, cupCoolRim, đổi chế độ động và khôi phục FOV 30° khi về full', () => {
    const model = use3DModel(undefined, { cameraFraming: 'bust', cupCoolRim: true });
    model.setScale(0.72);
    model.setScreenPosition(0.5, 0.96);

    const snap = model.getCameraFramingSnapshot?.();
    expect(snap?.configuredMode).toBe('bust');
    expect(snap?.pose.fov).toBeCloseTo(22, 6);
    expect(model.camera.fov).toBeCloseTo(22, 6);

    // Đổi động sang full & tắt đèn viền lạnh -> khôi phục FOV 30°
    model.setCameraFraming?.('full', false);
    expect(model.getCameraFramingSnapshot?.()?.configuredMode).toBe('full');
    expect(model.camera.fov).toBeCloseTo(30, 6);

    // Bật lại bust + coolRim -> scene có đúng 2 đèn viền lạnh
    model.setCameraFraming?.('bust', true);
    expect(model.camera.fov).toBeCloseTo(22, 6);
    const coolNames = model.scene.children
      .filter((c) => c.name.startsWith('avatarCupCoolRim'))
      .map((c) => c.name)
      .sort();
    expect(coolNames).toEqual(['avatarCupCoolRimLeft', 'avatarCupCoolRimRight']);

    model.dispose();
    expect(model.camera.fov).toBeCloseTo(30, 6);
  });

  it('useAvatarWorkerBridge gửi cameraFraming/cupCoolRim trong INIT, nhận CAMERA_FRAMING_UPDATED và truyền fallback', async () => {
    const origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
    const origWorker = (globalThis as Record<string, unknown>).Worker;
    const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    }

    const posted: unknown[] = [];
    const fakeWorker = {
      postMessage: vi.fn((msg: unknown) => posted.push(msg)),
      terminate: vi.fn(),
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
    } as unknown as Worker;

    (globalThis as Record<string, unknown>).OffscreenCanvas = MockOffscreenCanvas;
    (globalThis as Record<string, unknown>).Worker = class {};
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      return new MockOffscreenCanvas(this.width || 400, this.height || 700) as unknown as OffscreenCanvas;
    };

    try {
      const canvas = document.createElement('canvas');
      const bridge = useAvatarWorkerBridge({
        workerFactory: () => fakeWorker,
        cameraFraming: 'bust',
        cupCoolRim: true,
      });
      bridge.initRenderer(canvas, 810, 1800);

      const initMsg = posted.find(
        (m): m is Record<string, unknown> =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'INIT',
      );
      expect(initMsg?.cameraFraming).toBe('bust');
      expect(initMsg?.cupCoolRim).toBe(true);

      // Gửi SET_CAMERA_FRAMING từ main -> worker
      bridge.setCameraFraming('full', false);
      expect(posted).toContainEqual({ type: 'SET_CAMERA_FRAMING', mode: 'full', coolRim: false });
      bridge.setCameraFraming('bust');
      expect(posted).toContainEqual({ type: 'SET_CAMERA_FRAMING', mode: 'bust' });

      // Worker phát CAMERA_FRAMING_UPDATED & FPS_METRICS.cameraFraming -> getCameraFramingSnapshot() cập nhật
      const fakeSnap = createAdaptiveCameraFramingController('bust').getSnapshot();
      fakeWorker.onmessage?.({
        data: { type: 'CAMERA_FRAMING_UPDATED', snapshot: fakeSnap },
      } as MessageEvent);
      expect(bridge.getCameraFramingSnapshot()?.configuredMode).toBe('bust');

      const fullSnap = createAdaptiveCameraFramingController('full').getSnapshot();
      fakeWorker.onmessage?.({
        data: {
          type: 'FPS_METRICS',
          currentFps: 60,
          drawCalls: 12,
          frameTimeMs: 4.5,
          cameraFraming: fullSnap,
        },
      } as MessageEvent);
      expect(bridge.getCameraFramingSnapshot()?.configuredMode).toBe('full');

      bridge.dispose();

      // Kiểm tra fallback (forceFallback: true) nhận đủ cameraFraming & cupCoolRim
      const fallbackBridge = useAvatarWorkerBridge({
        forceFallback: true,
        cameraFraming: 'bust',
        cupCoolRim: true,
      });
      fallbackBridge.setCameraFraming('bust', true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(fallbackBridge.getCameraFramingSnapshot()?.configuredMode).toBe('bust');
      fallbackBridge.dispose();
    } finally {
      (globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen;
      (globalThis as Record<string, unknown>).Worker = origWorker;
      HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
    }
  });

  it('CupApp.vue: PC mặc định bán thân + viền lạnh, hồ sơ Pi giữ toàn thân + tắt viền lạnh, hỗ trợ ?frame= và mock API', async () => {
    // 1. Hồ sơ PC mặc định -> bust + coolRim = true
    const transportPc = new MockCupTransport();
    const wrapperPc = mount(CupApp, { props: { transport: transportPc } });
    await nextTick();
    expect(wrapperPc.find('[data-testid="cup-frame"]').attributes('data-camera-framing')).toBe('bust');
    expect(wrapperPc.find('[data-testid="cup-frame"]').attributes('data-cup-cool-rim')).toBe('true');
    expect(wrapperPc.find('[data-testid="vrm-engine-stub"]').attributes('data-prop-framing')).toBe('bust');
    expect(wrapperPc.find('[data-testid="vrm-engine-stub"]').attributes('data-prop-cool-rim')).toBe('true');
    wrapperPc.unmount();

    // 2. Hồ sơ Pi -> KHÔNG ĐỔI: giữ toàn thân (`full`) + tắt viền lạnh (`false`)
    const transportPi = new MockCupTransport();
    const wrapperPi = mount(CupApp, { props: { transport: transportPi, renderProfile: 'pi' } });
    await nextTick();
    expect(wrapperPi.find('[data-testid="cup-frame"]').attributes('data-camera-framing')).toBe('full');
    expect(wrapperPi.find('[data-testid="cup-frame"]').attributes('data-cup-cool-rim')).toBe('false');
    expect(wrapperPi.find('[data-testid="vrm-engine-stub"]').attributes('data-prop-framing')).toBe('full');
    expect(wrapperPi.find('[data-testid="vrm-engine-stub"]').attributes('data-prop-cool-rim')).toBe('false');
    wrapperPi.unmount();

    // 3. Ghi đè bằng query `?mock=1&profile=pc&frame=full&rim=default` & kiểm mock API
    window.history.replaceState({}, '', '/cup.html?mock=1&profile=pc&frame=full&rim=default');
    const wrapperQuery = mount(CupApp);
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(wrapperQuery.find('[data-testid="cup-frame"]').attributes('data-camera-framing')).toBe('full');
    expect(wrapperQuery.find('[data-testid="cup-frame"]').attributes('data-cup-cool-rim')).toBe('false');

    const mockApi = (
      window as unknown as {
        __LIVA_CUP_MOCK__?: {
          getCameraFramingSnapshot: () => CupCameraFramingSnapshot | null;
          setCameraFraming: (mode: CupCameraFramingMode, coolRim?: boolean) => void;
          setDangleState: (active: boolean, pointer?: { x: number; y: number }) => void;
        };
      }
    ).__LIVA_CUP_MOCK__;
    expect(mockApi).toBeDefined();
    engineMockFramingSnapshot = createAdaptiveCameraFramingController('bust').getSnapshot();
    expect(mockApi?.getCameraFramingSnapshot()?.configuredMode).toBe('bust');
    mockApi?.setCameraFraming('bust', true);
    expect(engineSetCameraFraming).toHaveBeenCalledWith('bust', true);
    mockApi?.setDangleState(true, { x: 0.5, y: 0.4 });
    expect(engineSetDangleState).toHaveBeenCalledWith(true, { x: 0.5, y: 0.4 });
    wrapperQuery.unmount();
  });
});
