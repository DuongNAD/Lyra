/**
 * use3DModel.ts — Vue Composable for 3D Avatar (VRM + FBX)
 * ==========================================================
 * Handles: VRM and FBX model loading, auto-blink, lip-sync, lookAt, Deep Dispose.
 * Face Tracking: updateLookAt() + updateExpressions() for MediaPipe (VRM only).
 * Idle: OpenSimplex noise-based micro-sway + breathing.
 * FBX: Auto-scale/center via Box3, AnimationMixer for embedded clips.
 */
import { createDirectorRuntime } from '../utils/avatarDirectorRuntime';
import { applySkyGlance, prefersReducedMotion } from '../utils/avatarSky';
import { createAvatarWeatherFx, weatherBudget } from '../utils/avatarWeatherFx';
import type { GestureSource, MoveRequest } from '../utils/avatarDirector';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { VRMLoaderPlugin, VRM, VRMUtils } from '@pixiv/three-vrm';
import {
  createBlinkReopenTracker,
  type BlinkTelemetrySnapshot,
} from '../utils/blinkReopenTracker';
import {
  EMOTION_EXPRESSIONS,
  applyVrmaChannelsToVrm,
  blendVrmaExpressions,
  createNaturalBlinkController,
  createSpringBoneDtStepper,
  resolveVrmaLookAt,
  type LipSyncExpressionName,
} from '../utils/avatarVrmaChannels';
import { ref, shallowRef, type Ref, type ShallowRef } from 'vue';
import type { FaceExpressions } from './useFaceTracking';
import {
  applyCameraProjectionWithParallax,
  DEFAULT_AVATAR_CAMERA_FOV_DEG,
  DEFAULT_AVATAR_CAMERA_POSITION,
  type CupCameraParallaxPayload,
  type OffAxisCameraLike,
} from '../cup/cupParallaxWiring';
import {
  createAdaptiveCameraFramingController,
  type CupCameraFramingMode,
  type CupCameraFramingSnapshot,
} from '../cup/cupCameraFraming';
import {
  useAvatarAnimation,
  type AvatarAnimationApi,
  type AvatarClipState,
  type GestureName,
  type LocomotionState,
} from './useAvatarAnimation';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  DEFAULT_MIXAMO_CLIP_PATHS,
  loadMixamoAnimationSet,
} from './mixamoClipLoader';
import { maxRenderPixels } from '../utils/renderPixelBudget';
import { getPreferredClipPaths, modelHasFingerBones } from '../utils/avatarAnimationRegistry';
import {
  AVATAR_TONE_MAPPING,
  addAvatarLights,
  lightRigForModel,
  setAvatarLightRig,
  setCupCoolRimLights,
  type AvatarLightRig,
  type AvatarLights,
  type CupCoolRimLights,
} from '../utils/avatarLighting';
import {
  createDesktopStateLightController,
  resolveDesktopStateLightingEnabled,
} from '../utils/avatarStateLighting';
import { applyAvatarTexturePolicy } from '../utils/avatarTexturePolicy';
import { applySpringRadiusScale } from '../utils/avatarSpringScale';
import { captureFixedStepAlpha } from './fixedLocomotionStep';
import {
  createAvatarFxaaComposer,
  type AvatarFxaaComposerHandle,
} from '../utils/avatarFxaaComposer';
import {
  lerp,
  MAX_SACCADE_AMPLITUDE_DEG,
  SACCADE_JUMP_DURATION_S,
  SACCADE_DRIFT_HALF_LIFE_S,
  randomSaccadeInterval,
  randomSaccadeDisplacement,
} from '../utils/avatarMath';
import { logger } from '../utils/logger';
import {
  applyPhonemeVisemeToBands,
  currentVisemeFromClock,
  DEFAULT_VISEME_ANTICIPATION_MS,
} from '../utils/phonemeLipSync';
import { MouthOpening, limitMouthOpening, readLinearAmplitude } from '../utils/mouthOpening';
import { EmotionLayer, holdBackClashing, StateFaceYield } from '../utils/avatarEmotionLayer';
import { createFaceLife } from '../utils/avatarFaceLife';
import { AFTERGLOW_CLASH_MIN, ExpressionAfterglow } from '../utils/avatarExpressionAfterglow';
import { AvatarMood, gestureEmotion, keepFaceWithGesture } from '../utils/avatarMood';
import { createScruff, footWorld, type ScruffPointer } from '../utils/avatarScruff';
import { anchorFaceHairToHead } from '../utils/vrmHairAnchor';
import {
  BASE_SHADOW_OPACITY,
  RADIAL_SHADOW_STOPS,
  computeContactShadow,
} from '../utils/contactShadow';
import {
  createAvatarGroundPatch, PI_GROUND_BLADES,
  type AvatarGroundPatch,
} from '../utils/avatarGroundPatch';
import type { GroundWeather } from '../utils/groundWeather';
import { getAvatarRimState, setAvatarRimState, useAvatarRimState } from './useAvatarRimState';
import {
  computeTargetFrameIntervalMs,
  createFramePacer,
  DEFAULT_AVATAR_RENDER_PROFILE,
  REST_MAX_FPS,
  type AvatarRenderProfileConfig,
} from '../cup/cupRenderProfile';
import { createAvatarMotionGate } from '../utils/avatarMotionGate';
import { computeAvatarArmRestPose } from '../utils/avatarArmRest';
import {
  createAvatarAliveLayer,
  smootherstep,
  type ContactMaskPreset,
} from '../utils/avatarMotionSoftener';
import {
  createAvatarIdleLifeLayer,
  IDLE_LIFE_BONES,
  resolveContactHeadScale,
  resolveIdleLifeContactPreset,
  type IdleLifeBoneName,
} from '../utils/avatarIdleLifeLayer';
import {
  createAvatarSpeechGestureLayer,
  resolveSpeechGesturesEnabled,
  SPEECH_GESTURE_BONES,
  type SpeechGestureBoneName,
} from '../utils/avatarSpeechGestureLayer';
import { limitHumanoidArms } from '../utils/avatarArmLimits';
import { createButterfly } from '../utils/avatarButterfly';
import { createHairBlow } from '../utils/avatarHairBlow';
import type { VisemeCue } from '../utils/speakerFrame';
import {
  createConversationalBehaviorController,
  type ConversationalBehaviorSample,
  type ConversationalBehaviorSnapshot,
} from '../utils/conversationalBehavior';
import { createGazeController, hasEyeGaze, stepAvatarGaze } from '../utils/avatarGaze';

/**
 * Khoảng cách khung hình tối thiểu khi ECO Mode bật, tính bằng mili-giây.
 * 33 ms ≈ **30 FPS** — sàn của một nhân vật đang hiển thị. Xem U31(d).
 */
export const ECO_FRAME_INTERVAL_MS = 33;

export type ModelFormat = 'vrm' | 'fbx' | null;

export interface Use3DModelReturn {
  vrm: ShallowRef<VRM | null>;
  currentModelFormat: Ref<ModelFormat>;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer | null;
  loadModel: (path: string, onProgress?: (pct: number) => void) => Promise<void>;
  loadAnimationClips: (paths?: Partial<Record<AvatarClipState, string>>) => Promise<{
    loaded: AvatarClipState[];
    failures: Partial<Record<AvatarClipState, string>>;
  }>;
  hasAnimationClip: (state: AvatarClipState) => boolean;
  initRenderer: (canvas: HTMLCanvasElement, width: number, height: number) => void;
  resize: (width: number, height: number) => void;
  setScreenPosition: (nx: number, ny: number) => void;
  setScale: (scale: number) => void;
  /** Mảnh đất dưới chân theo thời tiết; `null` = chỉ còn bóng chân. */
  setGround: (weather: GroundWeather | null) => void;
  setFacing: (direction: 1 | -1, turned: boolean) => void;
  setLocomotionState: (state: LocomotionState, motionWeight?: number) => void;
  stepLocomotion?: (stepDistance: number, speed: number, airborne: boolean, fixedDelta: number) => void;
  setDangleState: (active: boolean, pointer?: ScruffPointer) => void;
  playGesture: (name: GestureName, source?: GestureSource) => void;
  setPending?: (active: boolean) => void;
  /** Màn ảo đang mở: Lyra chỉ thở, chớp mắt, liếc; không chạy động tác đứng yên. */
  setScreenOpen?: (open: boolean) => void;
  noteUserText?: (text: string) => void;
  requestMove?: (request: MoveRequest) => MoveRequest | null;
  setMoveHandler?: (handler: ((move: MoveRequest) => void) | null) => void;
  allowsJump: () => boolean;
  setInspecting: (active: boolean) => void;
  setThinking: (active: boolean) => void;
  setListening?: (active: boolean) => void;
  setSpeaking?: (active: boolean) => void;
  setSpeechText?: (text: string, durationMs?: number, clause?: boolean) => void;
  setSpeechGesturesEnabled?: (enabled: boolean) => void;
  setVisemeTimeline?: (turnEpoch: number, cues: VisemeCue[]) => void;
  notifyUserSpeechPause?: (pauseDurationMs?: number) => void;
  notifySpeechSegmentBoundary?: (pauseDurationMs?: number) => void;
  notifyTurnYield?: () => void;
  getConversationalSnapshot?: () => ConversationalBehaviorSnapshot | null;
  setAliveContactPreset?: (preset: ContactMaskPreset) => void;
  isHeadDrivenByClip?: () => boolean;
  getLightRig?: () => AvatarLightRig;
  getBlinkTelemetry?: () => BlinkTelemetrySnapshot | null;
  getLoadedClips?: () => AvatarClipState[];
  lookAtScreenPoint: (
    nx: number,
    ny: number,
    windowOffset?: { x: number; y: number }
  ) => {
    direction: 1 | -1;
    yaw: number;
    pitch: number;
  };
  getScreenPosition: () => { x: number; y: number };
  getScreenBounds: () => { x: number; y: number; width: number; height: number } | null;
  setFrameUpdate: (callback: ((delta: number) => void) | null) => void;
  startRenderLoop: () => void;
  stopRenderLoop: () => void;
  startAutoBlink: () => void;
  startLipSync: () => void;
  stopLipSync: () => void;
  /** Read lip-sync from an analyser owned and wired by the playback composable. */
  startAudioDrivenLipSync: (analyser: AnalyserNode) => void;
  stopAudioDrivenLipSync: () => void;
  onBargeIn: () => void;
  triggerMotion: () => void;
  /** Hiện một cảm xúc, giữ `holdMs` (mặc định 4 s) rồi tự tắt; `neutral` tắt dần. */
  setExpression: (emotion: string, intensity?: number, holdMs?: number) => void;
  updateLookAt: (yaw: number, pitch: number) => void;
  setOffAxisParallax?: (payload: CupCameraParallaxPayload | null) => void;
  setCameraFraming?: (mode: CupCameraFramingMode, coolRim?: boolean) => void;
  getCameraFramingSnapshot?: () => CupCameraFramingSnapshot | null;
  updateExpressions: (expressions: FaceExpressions) => void;
  setFaceTrackingActive: (active: boolean) => void;
  getSaccadeOffset: () => { yaw: number; pitch: number };
  setSaccadesEnabled: (enabled: boolean) => void;
  triggerSaccade: (targetYaw?: number, targetPitch?: number) => void;
  dispose: () => void;
}

/**
 * Deep Dispose — Giải phóng VRAM hoàn toàn
 * Gọi khi swap model hoặc unmount component.
 * Works for BOTH VRM and FBX scenes.
 */
function deepDispose(root: THREE.Object3D) {
  root.traverse((object) => {
    const obj = object as THREE.Object3D & {
      geometry?: { dispose: () => void };
      material?: THREE.Material | THREE.Material[];
      skeleton?: { dispose: () => void };
    };
    // Dispose geometry
    if (obj.geometry) {
      obj.geometry.dispose();
    }

    // Dispose materials + textures
    if (obj.material) {
      const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
      materials.forEach((mat) => {
        // Quét tất cả texture maps; MToon giữ chúng trong uniforms.
        const uniforms = (mat as { uniforms?: Record<string, { value?: unknown }> }).uniforms;
        [...Object.values(mat), ...Object.values(uniforms ?? {}).map((u) => u?.value)].forEach((val) => {
          if (
            val &&
            typeof val === 'object' &&
            'isTexture' in val &&
            typeof (val as { dispose?: () => void }).dispose === 'function'
          ) {
            (val as { dispose: () => void }).dispose();
          }
        });
        mat.dispose();
      });
    }

    // Dispose skeleton (FBX models often have these)
    if (object.skeleton) {
      object.skeleton.dispose();
    }
  });
}

/** Tạo texture gradient tròn mềm để làm bóng đổ chân thực dưới chân avatar trên desktop */
function createRadialShadowTexture(): THREE.Texture {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.createRadialGradient === 'function') {
      const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
      for (const [offset, color] of RADIAL_SHADOW_STOPS) {
        gradient.addColorStop(offset, color);
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 128, 128);
      const texture = new THREE.CanvasTexture(canvas);
      texture.needsUpdate = true;
      return texture;
    }
  }
  return new THREE.Texture();
}

export function use3DModel(
  renderProfile?: AvatarRenderProfileConfig,
  options?: {
    desktopStateLighting?: boolean;
    cameraFraming?: CupCameraFramingMode;
    cupCoolRim?: boolean;
    speechGesturesEnabled?: boolean;
  }
): Use3DModelReturn {
  const activeProfile: AvatarRenderProfileConfig = renderProfile ?? DEFAULT_AVATAR_RENDER_PROFILE;
  const stateLightController = createDesktopStateLightController({
    enabled: resolveDesktopStateLightingEnabled({
      profile: activeProfile.profile,
      explicit: options?.desktopStateLighting,
    }),
  });
  const speechGestureLayer = createAvatarSpeechGestureLayer({
    enabled: resolveSpeechGesturesEnabled({
      profile: activeProfile.profile,
      explicit: options?.speechGesturesEnabled,
    }),
  });
  let lastRenderDurationMs = 0;
  const profileTargetFrameIntervalMs = computeTargetFrameIntervalMs(activeProfile.maxFps);
  const vrm = shallowRef<VRM | null>(null);
  const currentModelFormat = ref<ModelFormat>(null);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 400 / 700, 0.1, 20);
  let renderer: THREE.WebGLRenderer | null = null;
  let fxaaComposer: AvatarFxaaComposerHandle | null = null;
  let animFrameId: number | null = null;
  const clock = new THREE.Clock();
  let frameUpdate: ((delta: number) => void) | null = null;

  // Contact Shadow Mesh (Soft radial shadow blob beneath the feet)
  type GroundLevel = { isAirborne: boolean; groundWorldY: number };
  let contactShadowMesh: THREE.Mesh | null = null;
  let contactShadowMaterial: (THREE.MeshBasicMaterial & { opacity: number }) | null = null;
  let shadowGroundScreenY: number | null = null;
  let shadowAnkleOffsetY: number | null = null;
  let shadowTrackedVrm: VRM | null = null;
  const shadowLeftFootPos = new THREE.Vector3();
  const shadowRightFootPos = new THREE.Vector3();

  function ensureContactShadow() {
    if (contactShadowMesh) return;
    const shadowGeo = new THREE.PlaneGeometry(1, 1);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: createRadialShadowTexture(),
      transparent: true,
      opacity: BASE_SHADOW_OPACITY,
      depthWrite: false,
    }) as THREE.MeshBasicMaterial & { opacity: number };
    contactShadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    contactShadowMesh.name = 'contactShadow';
    contactShadowMaterial = shadowMat;
    contactShadowMesh.rotation.x = -Math.PI / 2;
    contactShadowMesh.rotation.y = 0;
    contactShadowMesh.rotation.z = 0;
    contactShadowMesh.position.set(0, 0.002, 0);
    // Gắn vào scene (world) thay vì avatarRoot để bóng luôn nằm ngang, không nghiêng theo banking/quay
    scene.add(contactShadowMesh);
  }

  let groundPatch: AvatarGroundPatch | null = null;

  function setGround(weather: GroundWeather | null) {
    director.signals({ weather });
    if (!weather) {
      if (groundPatch) scene.remove(groundPatch.group);
      groundPatch?.dispose();
      groundPatch = null;
    } else if (groundPatch) {
      groundPatch.setWeather(weather);
    } else {
      groundPatch = createAvatarGroundPatch(weather, activeProfile.profile === 'pi' ? PI_GROUND_BLADES : undefined);
      scene.add(groundPatch.group);
    }
  }

  const weatherFx = createAvatarWeatherFx(scene, {
    budget: weatherBudget(activeProfile.profile, globalThis.navigator?.hardwareConcurrency),
    calm: prefersReducedMotion(),
  });

  /** Mặt sàn và mảnh đất theo thời tiết; tách khỏi bóng chân vì hồ sơ `pi` tắt bóng nhưng vẫn cần đất. */
  function trackGround(deltaSeconds: number): GroundLevel {
    const isAirborne = animation.getState() === 'jump' || dangleActive || scruff.airborne();
    if (!isAirborne || shadowGroundScreenY === null) {
      shadowGroundScreenY = avatarScreenY;
    }

    const view = getReferenceViewSize();
    const groundWorldY =
      DEFAULT_AVATAR_CAMERA_POSITION.y + view.height / 2 - shadowGroundScreenY * view.height;

    groundPatch?.track(deltaSeconds, {
      x: avatarRoot.position.x,
      y: groundWorldY,
      z: avatarRoot.position.z,
      scale: avatarScale,
      grounded: Boolean(vrm.value) && !isAirborne,
      landed: scruff.phase() === 'land',
    });
    return { isAirborne, groundWorldY };
  }

  function updateContactShadow({ isAirborne, groundWorldY }: GroundLevel) {
    if (!contactShadowMesh) return;

    const currentVrm = vrm.value;
    if (currentVrm !== shadowTrackedVrm) {
      shadowTrackedVrm = currentVrm;
      shadowAnkleOffsetY = null;
    }

    const leftFootNode = currentVrm?.humanoid?.getNormalizedBoneNode('leftFoot');
    const rightFootNode = currentVrm?.humanoid?.getNormalizedBoneNode('rightFoot');
    const hasFootBones =
      typeof leftFootNode?.getWorldPosition === 'function' &&
      typeof rightFootNode?.getWorldPosition === 'function';

    let footLift = 0;
    if (hasFootBones) {
      avatarRoot.updateMatrixWorld(true);
      leftFootNode.getWorldPosition(shadowLeftFootPos);
      rightFootNode.getWorldPosition(shadowRightFootPos);
      const footMinOffset =
        Math.min(shadowLeftFootPos.y, shadowRightFootPos.y) - avatarRoot.position.y;
      if (!isAirborne && shadowAnkleOffsetY === null) {
        shadowAnkleOffsetY = footMinOffset;
      }
      if (shadowAnkleOffsetY !== null) {
        footLift = Math.max(0, footMinOffset - shadowAnkleOffsetY);
      }
    } else {
      const halfStance = 0.1 * avatarScale;
      shadowLeftFootPos.set(
        avatarRoot.position.x - halfStance,
        avatarRoot.position.y,
        avatarRoot.position.z,
      );
      shadowRightFootPos.set(
        avatarRoot.position.x + halfStance,
        avatarRoot.position.y,
        avatarRoot.position.z,
      );
    }

    const height = Math.max(0, avatarRoot.position.y - groundWorldY + footLift);
    const shadow = computeContactShadow({
      leftFoot: shadowLeftFootPos,
      rightFoot: shadowRightFootPos,
      groundY: groundWorldY,
      height,
      scale: avatarScale,
    });

    contactShadowMesh.position.set(shadow.center.x, shadow.center.y, shadow.center.z);
    contactShadowMesh.rotation.x = -Math.PI / 2;
    contactShadowMesh.rotation.y = 0;
    contactShadowMesh.rotation.z = 0;
    contactShadowMesh.scale.set(shadow.width, shadow.depth, 1);
    if (contactShadowMaterial) {
      contactShadowMaterial.opacity = shadow.opacity;
    }
  }

  function getRenderPixelRatio(width: number, height: number): number {
    const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
    const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
    const deviceRatio = Math.max(window.devicePixelRatio || 1, 1);
    const unclamped = Math.min(deviceRatio, Math.sqrt(maxRenderPixels() / (safeWidth * safeHeight)));
    const scaleCap = activeProfile.maxRenderScale;
    if (typeof scaleCap === 'number' && Number.isFinite(scaleCap) && scaleCap > 0) {
      return Math.min(unclamped, scaleCap);
    }
    return unclamped;
  }

  // ═══════════════════════════════════════════
  //  Avatar Root — lớp dịch chuyển của nhân vật
  //  Model (VRM/FBX) được gắn VÀO group này thay vì thẳng vào scene.
  //  Lý do: autoScaleAndCenter() đã ghi một offset vào position của FBX để
  //  kéo chân về y=0; ghi đè position đó để di chuyển sẽ làm model lệch theo
  //  tâm hộp bao của chính nó. Dịch chuyển group giữ offset ấy nguyên vẹn,
  //  và đây cũng là root mà lớp locomotion sẽ điều khiển sau này.
  // ═══════════════════════════════════════════
  const avatarRoot = new THREE.Group();
  scene.add(avatarRoot);

  // Khung vẽ hiện tại (px) — cần cho resize và phép chiếu world→màn hình
  let viewportWidth = 400;
  let viewportHeight = 700;

  // Vị trí nhân vật trên màn hình, chuẩn hoá [0,1]; (0,0) = góc trái trên.
  // avatarScreenY là vị trí CHÂN, nên mặc định 1.0 = đứng ở đáy màn hình.
  let avatarScreenX = 0.5;
  let avatarScreenY = 1.0;

  // Cỡ nhân vật so với khung nhìn. Ở tỉ lệ 1.0 model cao ~64% chiều cao màn
  // hình — quá lớn cho một nhân vật thường trực trên desktop. 0.45 cho ra
  // ~29%, xấp xỉ cảm giác của khung 400×700 thu nhỏ trước đây.
  let avatarScale = 0.45;

  // Hướng nhìn. Không quay hẳn 90° khi đi ngang: nhân vật trên desktop nên vẫn
  // hơi hướng về phía người dùng, nên chỉ xoay tới MAX_TURN rồi thôi.
  const MAX_TURN = 0.9; // radian, ~52°
  let facingTarget = 0;
  let facingCurrent = 0;

  // Trạng thái bị xách gáy (scruff grab dangle) và chế độ soi
  let dangleActive = false;
  const scruff = createScruff();
  let inspecting = false;

  // Tư thế thân thể (đi/chạy/nhảy/vẫy) — xem useAvatarAnimation.ts
  const animation: AvatarAnimationApi = useAvatarAnimation();
  let moveHandler: ((move: MoveRequest) => void) | null = null;
  const rimState = useAvatarRimState();

  // FBX state
  let fbxModel: THREE.Group | null = null;
  let mixer: THREE.AnimationMixer | null = null;
  let debugProbe: THREE.Mesh | null = null;
  let avatarLights: AvatarLights | null = null;
  let avatarLightRig: AvatarLightRig = 'pbr';
  let cupCoolRimLights: CupCoolRimLights | null = null;
  let cupCoolRimEnabled = options?.cupCoolRim === true;

  function syncCupCoolRimLights() {
    cupCoolRimLights = setCupCoolRimLights(scene, cupCoolRimLights, cupCoolRimEnabled, avatarLightRig);
  }

  function applyLightRig(rig: AvatarLightRig) {
    avatarLightRig = rig;
    if (avatarLights) {
      setAvatarLightRig(avatarLights, rig);
    }
    syncCupCoolRimLights();
  }

  // Blink state & K212 VRMA aux channels + spring bone dt stepper
  const naturalBlink = createNaturalBlinkController({ rng: () => Math.random(), varyDuration: true }); // NOSONAR
  let currentAutoBlinkWeight = 0;
  let lastAutoBlinkWeight = 0;
  let lastAppliedBlinkWeight = 0;
  let isBlinking = false;
  const springDtStepper = createSpringBoneDtStepper();
  let lastClipChangeVersion = 0;
  let wasClipAuxActive = false;
  const faceAfterglow = new ExpressionAfterglow();
  let lastClipExprKeys: string[] = [];
  let savedLookAtTarget: THREE.Object3D | null = null;
  const currentLipSyncWeights: Record<LipSyncExpressionName, number> = {
    aa: 0,
    ih: 0,
    ou: 0,
    ee: 0,
    oh: 0,
  };

  // Lip-sync state (procedural fallback)
  let lipSyncActive = false;
  let lipTime = 0;
  let lipSyncRAF: number | null = null;

  // Audio-driven lip-sync state (RMS viseme mapping)
  let audioAnalyserNode: AnalyserNode | null = null;
  let audioAnalyserActive = false;
  let audioFreqData: Uint8Array | null = null;
  /** Smoothed RMS values for 5 frequency bands: [aa, oh, ee, ih, ou] */
  const smoothedBandRMS = new Float32Array(5);

  // Cảm xúc (setExpression) và phản ứng ngắn (triggerMotion): lên, giữ, tự tắt — cập nhật trong animate().
  const emotionLayer = new EmotionLayer();
  const stateFaceYield = new StateFaceYield();
  const faceLife = createFaceLife();
  // Tâm trạng chung của mặt, động tác, cử động vặt và vi biểu cảm.
  const mood = new AvatarMood();
  // Mọi cử chỉ, lệnh đi và nét mặt tự phát đều xin phép bộ điều phối (utils/avatarDirector.ts).
  const director = createDirectorRuntime({
    animation,
    mood,
    face: emotionLayer,
    isWalking: () => ['walk', 'run', 'jump'].includes(animation.getState()),
  });
  // Gió ngắn vào tóc mái khi Lyra thổi tóc (utils/avatarHairBlow.ts).
  const hairBlow = createHairBlow();
  const butterfly = createButterfly();
  const TRIGGER_MOTION_HOLD_S = 0.6;

  // Idle animation state (K210 lớp "sống" cộng thêm + KA6 đổi tư thế rời rạc & fidget không lặp + K241 hành vi hội thoại)
  const aliveLayer = createAvatarAliveLayer();
  const idleLifeLayer = createAvatarIdleLifeLayer();
  const conversationalBehavior = createConversationalBehaviorController();
  const gazeController = createGazeController();
  let lastBehaviorSample: ConversationalBehaviorSample | null = null;
  let lastThinkingPoseActive = false;
  let hasExternalLookAtTarget = false;
  const blinkTracker = createBlinkReopenTracker();
  const loadedClipSet = new Set<AvatarClipState>();
  let aliveElapsed = 0;
  let manualContactPreset: ContactMaskPreset = 'none';
  const ALIVE_FADE_IN_S = 0.25;
  const ALIVE_BREATH_BONES = ['chest', 'upperChest', 'leftShoulder', 'rightShoulder'] as const;
  const ALIVE_HEAD_BONES = ['neck', 'head'] as const;

  // Spring-damped LookAt state
  let currentYaw = 0;
  let currentPitch = 0;
  let targetYaw = 0;
  let targetPitch = 0;

  // Fixational eye micro-saccades state (2-4 Hz, ±0.85°)
  let saccadesEnabled = true;
  let saccadeTimer = 0;
  let nextSaccadeInterval = randomSaccadeInterval();
  let saccadePhase: 'jump' | 'drift' = 'drift';
  let saccadePhaseTimer = 0;
  let saccadeStartX = 0;
  let saccadeStartY = 0;
  let saccadeTargetX = 0;
  let saccadeTargetY = 0;
  let saccadeYaw = 0;
  let saccadePitch = 0;

  // Face tracking state — when active, disables auto-blink (real blinks take over)
  let faceTrackingActive = false;

  // ═══════════════════════════════════════════
  //  Renderer Init
  // ═══════════════════════════════════════════
  function initRenderer(canvas: HTMLCanvasElement, width: number, height: number) {
    if (renderer) {
      logger.info('[use3DModel]', 'Renderer already initialized, reusing existing WebGL context', { width, height });
      resize(width, height);
      return;
    }
    viewportWidth = width;
    viewportHeight = height;
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true, // Transparent background
      antialias: activeProfile.antialias,
    });
    const pixelRatio = getRenderPixelRatio(width, height);
    renderer.setClearColor(0x000000, 0); // Fully transparent
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height);
    (renderer as unknown as Record<string, unknown>).outputColorSpace = (
      THREE as unknown as { SRGBColorSpace: string }
    ).SRGBColorSpace;
    renderer.toneMapping = AVATAR_TONE_MAPPING;
    fxaaComposer?.dispose();
    fxaaComposer = createAvatarFxaaComposer(
      activeProfile.fxaa === true,
      renderer,
      scene,
      camera,
      width,
      height,
      pixelRatio
    );
    logger.info('[use3DModel]', 'Renderer created', {
      width,
      height,
      pixelRatio,
      hasWebGL2: !!(renderer as unknown as { capabilities?: { isWebGL2?: boolean } }).capabilities
        ?.isWebGL2,
    });

    if (!debugProbe) {
      const THREEAny = THREE as unknown as {
        BoxGeometry: new (w: number, h: number, d: number) => unknown;
        MeshBasicMaterial: new (params: unknown) => unknown;
        Mesh: new (g: unknown, m: unknown) => THREE.Mesh;
      };
      const geometry = new THREEAny.BoxGeometry(0.45, 0.45, 0.45);
      const material = new THREEAny.MeshBasicMaterial({ color: 0x66ccff, wireframe: false });
      debugProbe = new THREEAny.Mesh(geometry, material);
      debugProbe.position.set(0, 1.0, 0);
      scene.add(debugProbe);
      logger.info('[use3DModel]', 'Debug probe added to scene', {
        sceneChildren: (scene as unknown as { children: unknown[] }).children.length,
      });
    }

    // Camera position
    camera.aspect = width / height;
    camera.position.set(0, 1.05, 5.8);
    camera.lookAt(0, 1.0, 0);
    camera.updateProjectionMatrix();

    // Lighting — chọn bộ đèn theo vật liệu (MToon trung tính vs PBR cho Bellatrix/FBX)
    if (!avatarLights) {
      avatarLights = addAvatarLights(scene, avatarLightRig);
    }
    syncCupCoolRimLights();

    if (activeProfile.contactShadow) {
      ensureContactShadow();
    }
    applyScreenPosition();
    if (adaptiveFraming.getMode() === 'bust') {
      syncAdaptiveFraming(0);
    }

    // KA24: Giải phóng ngữ cảnh WebGL trực tiếp trên luồng chính khi trang rời/nạp lại (`pagehide`).
    if (typeof window !== 'undefined' && !pageHideHandler) {
      pageHideHandler = () => {
        dispose();
      };
      window.addEventListener('pagehide', pageHideHandler, { capture: true });
    }
  }

  // ═══════════════════════════════════════════
  //  Định vị nhân vật theo toạ độ màn hình
  // ═══════════════════════════════════════════

  let activeOffAxisParallax: CupCameraParallaxPayload | null = null;
  const adaptiveFraming = createAdaptiveCameraFramingController(options?.cameraFraming ?? 'full');
  let lastAppliedFramingKey = '';

  function getReferenceViewSize(): { width: number; height: number } {
    const distance = Math.abs(DEFAULT_AVATAR_CAMERA_POSITION.z);
    const height = 2 * distance * Math.tan((DEFAULT_AVATAR_CAMERA_FOV_DEG * Math.PI) / 360);
    return { width: height * camera.aspect, height };
  }

  function framingPoseKey(snap: CupCameraFramingSnapshot): string {
    const p = snap.pose;
    return `${snap.configuredMode}:${p.fov.toFixed(3)}:${p.position.x.toFixed(4)},${p.position.y.toFixed(4)},${p.position.z.toFixed(4)}:${p.target.x.toFixed(4)},${p.target.y.toFixed(4)},${p.target.z.toFixed(4)}:${activeOffAxisParallax?.active ? 1 : 0}`;
  }

  function applyCameraProjection() {
    const snap = adaptiveFraming.getSnapshot();
    const framingPose = snap.configuredMode === 'bust' ? snap.pose : null;
    applyCameraProjectionWithParallax(
      camera as unknown as OffAxisCameraLike,
      activeOffAxisParallax,
      framingPose ? getReferenceViewSize() : getViewSize(),
      framingPose,
    );
    lastAppliedFramingKey = framingPoseKey(snap);
  }

  function syncAdaptiveFraming(deltaS: number) {
    if (adaptiveFraming.getMode() !== 'bust') return;
    const snap = adaptiveFraming.update(deltaS, {
      locomotionState: animation.getState(),
      activeGesture: animation.getActiveGesture?.() ?? null,
      dangleActive,
      rootPosition: avatarRoot.position,
      avatarScale,
    });
    const nextKey = framingPoseKey(snap);
    if (nextKey !== lastAppliedFramingKey) {
      applyCameraProjection();
    }
  }

  function setCameraFraming(mode: CupCameraFramingMode, coolRim?: boolean) {
    adaptiveFraming.setMode(mode);
    if (typeof coolRim === 'boolean') {
      cupCoolRimEnabled = coolRim;
      syncCupCoolRimLights();
    }
    if (adaptiveFraming.getMode() === 'bust') {
      syncAdaptiveFraming(0);
    } else {
      camera.fov = DEFAULT_AVATAR_CAMERA_FOV_DEG;
      applyCameraProjection();
    }
  }

  function setOffAxisParallax(payload: CupCameraParallaxPayload | null) {
    activeOffAxisParallax = payload?.active ? payload : null;
    applyCameraProjection();
  }

  /**
   * Kích thước khung nhìn (đơn vị world) tại mặt phẳng z=0 — nơi nhân vật đứng.
   * Camera phối cảnh: chiều cao = 2·d·tan(fov/2); chiều rộng = chiều cao · aspect.
   */
  function getViewSize(): { width: number; height: number } {
    const distance = activeOffAxisParallax?.active
      ? Math.abs(DEFAULT_AVATAR_CAMERA_POSITION.z)
      : Math.abs(camera.position.z);
    const height = 2 * distance * Math.tan((camera.fov * Math.PI) / 360);
    return { width: height * camera.aspect, height };
  }

  /** Đưa avatarRoot về đúng vị trí world ứng với toạ độ màn hình đã đặt. */
  function applyScreenPosition() {
    const view = getReferenceViewSize();
    const worldX = (avatarScreenX - 0.5) * view.width;
    // Mép trên khung nhìn tham chiếu, rồi đi xuống theo tỉ lệ ny (giữ cố định khi đổi FOV KA12)
    const topY = DEFAULT_AVATAR_CAMERA_POSITION.y + view.height / 2;
    const worldY = topY - avatarScreenY * view.height;
    avatarRoot.position.set(worldX, worldY, 0);
    avatarRoot.scale.set(avatarScale, avatarScale, avatarScale);
    applySpringRadiusScale(vrm.value, avatarScale);
    animation.setStrideScale?.(avatarScale, view.width);
    if (adaptiveFraming.getMode() === 'bust') {
      syncAdaptiveFraming(0);
    }
  }

  /**
   * Đổi cỡ nhân vật so với khung nhìn (1.0 = cao ~64% màn hình).
   * Chân vẫn bám đúng avatarScreenY vì scale áp lên chính root đang đặt tại đó.
   */
  function setScale(scale: number) {
    avatarScale = Math.min(Math.max(scale, 0.05), 4);
    applyScreenPosition();
  }

  /**
   * Hướng nhân vật theo chiều đang đi.
   * @param direction 1 = sang phải màn hình, -1 = sang trái
   * @param turned true khi đang di chuyển; false thì quay lại nhìn người dùng
   */
  function setFacing(direction: 1 | -1, turned: boolean) {
    facingTarget = turned ? direction * MAX_TURN : 0;
  }

  function lookAtScreenPoint(
    nx: number,
    ny: number,
    windowOffset?: { x: number; y: number }
  ) {
    director.pointer(nx, ny);
    const offsetX = windowOffset?.x ?? 0;
    const offsetY = windowOffset?.y ?? 0;
    const targetX = windowOffset ? (nx - offsetX) : Math.min(Math.max(nx, 0), 1);
    const targetY = windowOffset ? (ny - offsetY) : Math.min(Math.max(ny, 0), 1);
    const dx = targetX - avatarScreenX;
    const dy = targetY - avatarScreenY;
    const direction: 1 | -1 = dx >= 0 ? 1 : -1;
    const yaw = Math.round(Math.min(Math.max(dx * 90, -45), 45) * 1000) / 1000;
    const pitch = Math.round(Math.min(Math.max(dy * 70, -35), 35) * 1000) / 1000;

    setFacing(direction, true);
    updateLookAt(yaw, pitch);
    return { direction, yaw, pitch };
  }

  /**
   * Đặt vị trí nhân vật theo toạ độ màn hình chuẩn hoá.
   * @param nx 0 = mép trái, 1 = mép phải
   * @param ny 0 = mép trên, 1 = mép dưới — tính theo CHÂN nhân vật
   */
  function setScreenPosition(nx: number, ny: number) {
    avatarScreenX = Math.min(Math.max(nx, 0), 1);
    avatarScreenY = Math.min(Math.max(ny, 0), 1);
    applyScreenPosition();
  }

  function getScreenPosition(): { x: number; y: number } {
    return { x: avatarScreenX, y: avatarScreenY };
  }

  /**
   * Hộp bao của nhân vật trên màn hình, tính bằng px của khung vẽ.
   * Chiếu 8 đỉnh hộp bao world qua camera rồi lấy min/max — cần cho việc
   * đăng ký vùng click (InteractiveZones) đúng bằng thân nhân vật, thay vì
   * để cả canvas toàn màn hình nuốt chuột của desktop.
   * Trả null khi chưa có model hoặc model nằm ngoài khung nhìn.
   */
  function getScreenBounds(): { x: number; y: number; width: number; height: number } | null {
    const root = vrm.value?.scene ?? fbxModel;
    if (!root) return null;

    // setFromObject đọc matrixWorld, mà matrixWorld chỉ được làm mới bên trong
    // renderer.render(). Vòng lặp render lại có thể đang bị chặn — ECO mode,
    // demote 'freeze', hoặc cửa sổ ẩn khiến rAF ngừng. Khi đó zone gửi sang Rust
    // sẽ đứng ở chỗ cũ trong lúc nhân vật đã dời đi. Tự cập nhật để phép đo
    // không phụ thuộc vào việc khung hình có được vẽ hay không.
    avatarRoot.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(root);
    if (!Number.isFinite(box.min.x) || !Number.isFinite(box.max.x)) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      corner.set(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z
      );
      corner.project(camera);
      // Clip space [-1,1] → px màn hình (trục y lật vì clip đi lên, màn hình đi xuống)
      const px = (corner.x * 0.5 + 0.5) * viewportWidth;
      const py = (-corner.y * 0.5 + 0.5) * viewportHeight;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }

    // Cắt về trong khung vẽ — vùng ngoài màn hình không có ý nghĩa hit-test
    const clampedMinX = Math.max(minX, 0);
    const clampedMinY = Math.max(minY, 0);
    const clampedMaxX = Math.min(maxX, viewportWidth);
    const clampedMaxY = Math.min(maxY, viewportHeight);
    if (clampedMaxX <= clampedMinX || clampedMaxY <= clampedMinY) return null;

    return {
      x: clampedMinX,
      y: clampedMinY,
      width: clampedMaxX - clampedMinX,
      height: clampedMaxY - clampedMinY,
    };
  }

  /**
   * Đổi kích thước khung vẽ. Giữ nguyên vị trí màn hình chuẩn hoá của nhân vật —
   * đổi độ phân giải không được làm nhân vật nhảy chỗ.
   */
  function resize(width: number, height: number) {
    if (width <= 0 || height <= 0) return;
    viewportWidth = width;
    viewportHeight = height;
    camera.aspect = width / height;
    applyCameraProjection();
    const nextDpr = getRenderPixelRatio(width, height);
    renderer?.setPixelRatio(nextDpr);
    renderer?.setSize(width, height);
    fxaaComposer?.resize(width, height, nextDpr);
    applyScreenPosition();
  }

  // ═══════════════════════════════════════════
  //  Model Loading
  // ═══════════════════════════════════════════
  /**
   * Dispose previous model (VRM or FBX) — prevents VRAM leak on swap.
   */
  function disposePreviousModel(keepMood = false) {
    if (!keepMood) {
      emotionLayer.reset();
      faceLife.reset();
      mood.reset();
    }
    aliveLayer.reset();
    idleLifeLayer.reset();
    speechGestureLayer.reset();
    if (!keepMood) conversationalBehavior.reset();
    lastBehaviorSample = null;
    lastThinkingPoseActive = false;
    hasExternalLookAtTarget = false;
    aliveElapsed = 0;
    manualContactPreset = 'none';
    animation.setArmRestPose?.(null);
    if (vrm.value) {
      deepDispose(vrm.value.scene);
      avatarRoot.remove(vrm.value.scene);
      vrm.value = null;
    }
    if (fbxModel) {
      deepDispose(fbxModel);
      avatarRoot.remove(fbxModel);
      fbxModel = null;
    }
    if (debugProbe) {
      scene.remove(debugProbe);
      debugProbe.geometry.dispose();
      const mat = debugProbe.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose());
      } else {
        mat.dispose();
      }
      debugProbe = null;
    }
    if (mixer) {
      mixer.stopAllAction();
      mixer = null;
    }
    currentModelFormat.value = null;
  }

  /**
   * Auto-scale and center any 3D object using its bounding box.
   * Handles arbitrary FBX scales (0.01, 1, 100) from Blender/Maya/Mixamo.
   */
  function autoScaleAndCenter(object: THREE.Object3D, targetHeight = 2.6) {
    const box = new THREE.Box3().setFromObject(object);
    const size = box.getSize(new THREE.Vector3());

    // Scale to target height so the avatar can better fill the screen
    const maxDim = Math.max(size.x, size.y, size.z);
    if (maxDim > 0) {
      const scale = targetHeight / maxDim;
      object.scale.multiplyScalar(scale);
    }

    // Re-center: move pivot so model stands at origin
    const boxAfter = new THREE.Box3().setFromObject(object);
    const centerAfter = boxAfter.getCenter(new THREE.Vector3());
    object.position.sub(centerAfter);
    // Place feet on ground (Y=0)
    const boxFinal = new THREE.Box3().setFromObject(object);
    object.position.y -= boxFinal.min.y;
  }

  async function loadModel(path: string, onProgress?: (pct: number) => void) {
    // Dispose previous model (VRM or FBX) — critical for memory
    logger.info('[use3DModel]', 'loadModel called', { path });

    const ext = path.split('.').pop()?.toLowerCase();
    logger.info('[use3DModel]', 'Resolved model extension', { ext, path });

    if (ext === 'fbx') {
      disposePreviousModel();
      await loadFBX(path, onProgress);
    } else {
      await loadVRM(path, onProgress);
    }
  }

  /** Load VRM model (original logic preserved) */
  function loadVRM(path: string, onProgress?: (pct: number) => void): Promise<void> {
    const loader = new GLTFLoader();
    loader.register(
      (parser: ConstructorParameters<typeof VRMLoaderPlugin>[0]) => new VRMLoaderPlugin(parser)
    );

    logger.info('[use3DModel]', 'Starting VRM load', { path });

    return new Promise<void>((resolve, reject) => {
      loader.load(
        path,
        (gltf: { userData: { vrm?: VRM }; scene: THREE.Object3D }) => {
          const loadedVRM = gltf.userData.vrm as VRM;
          if (!loadedVRM) {
            const err = new Error('Failed to load VRM from GLTF');
            logger.error('[use3DModel]', 'VRM parse result missing vrm payload', { path, gltf });
            reject(err);
            return;
          }

          VRMUtils.removeUnnecessaryVertices(gltf.scene);
          // U31(b): `combineSkeletons` thay `removeUnnecessaryJoints`.
          //
          // three-vrm 3.5.2 tự in cảnh báo cho hàm cũ: "removeUnnecessaryJoints
          // is deprecated. Use combineSkeletons instead. combineSkeletons
          // contributes more to the performance improvement. This function will
          // be removed in the next major version."
          //
          // Khác biệt thực chất: hàm cũ *tỉa* danh sách joint của TỪNG skeleton,
          // để lại đúng số skeleton như cũ. Hàm mới *gộp* chúng về một skeleton
          // dùng chung. Với Liva.vrm đó là **23 SkinnedMesh** (8 + 12 + 3
          // primitive) — three.js tách mỗi primitive glTF thành một mesh riêng,
          // nên số skeleton phải gánh là 23 chứ không phải 3 như đọc trong file.
          VRMUtils.combineSkeletons(gltf.scene);
          // CỐ Ý KHÔNG gọi `VRMUtils.combineMorphs(loadedVRM)` ở lượt này.
          //
          // Nó là tối ưu **tuỳ chọn** (model có 456 morph target), nhưng nó tái
          // cấu trúc chính đường morph đang dẫn chớp mắt, khẩu hình và biểu
          // cảm — thứ vừa được sửa ở U24. Kiểm chứng nó cần nhìn tận mắt, mà
          // `requestAnimationFrame` bị treo khi khung nhìn ẩn nên phiên này
          // không nhìn được. Khác với `combineSkeletons`: hàm kia là bản thay
          // thế do chính thư viện chỉ định cho một hàm đã deprecated, nên
          // không làm gì mới là lựa chọn tệ hơn.
          VRMUtils.rotateVRM0(loadedVRM);
          // Hộp bao của mesh gắn xương tính một lần nên lệch khi đầu cử động: cận cảnh bị mất mắt.
          loadedVRM.scene.traverse?.((o) => { o.frustumCulled = false; });
          // Chỉ gỡ model cũ khi model mới đã nạp xong; nạp hỏng thì model cũ còn nguyên.
          disposePreviousModel(true);
          naturalBlink.reset();
          blinkTracker.reset();
          loadedClipSet.clear();
          currentAutoBlinkWeight = 0;
          lastAutoBlinkWeight = 0;
          lastAppliedBlinkWeight = 0;
          isBlinking = false;
          springDtStepper.resetClockForNewModel();
          lastClipChangeVersion = animation.getClipChangeVersion?.() ?? 0;
          wasClipAuxActive = false;
          lastClipExprKeys = [];
          faceAfterglow.reset();
          savedLookAtTarget = null;

          if (loadedVRM.lookAt) {
            loadedVRM.lookAt.target = undefined;
          }

          avatarRoot.add(loadedVRM.scene);
          vrm.value = loadedVRM;
          currentModelFormat.value = 'vrm';
          animation.setArmRestPose?.(computeAvatarArmRestPose(loadedVRM));
          aliveLayer.reset();
          idleLifeLayer.reset();
          speechGestureLayer.reset();
          director.setCharacter(path);
          aliveElapsed = 0;
          applyLightRig(lightRigForModel(gltf.scene));
          applyAvatarTexturePolicy(loadedVRM.scene, renderer, activeProfile);
          applyScreenPosition();
          // Tóc mái và các lọn trước mặt tính spring theo đầu, để không bị hất qua mắt khi bị kéo (xem vrmHairAnchor.ts).
          const anchoredHair = anchorFaceHairToHead(loadedVRM);
          logger.info('[use3DModel]', 'Face hair anchored to head', { joints: anchoredHair.length });
          logger.info('[use3DModel]', 'VRM model added to scene', {
            path,
            lightRig: avatarLightRig,
            sceneChildren: (scene as unknown as { children: unknown[] }).children.length,
          });

          resolve();
        },
        (event: ProgressEvent<EventTarget>) => {
          if (onProgress && event.total > 0) {
            onProgress(Math.round((event.loaded / event.total) * 100));
          }
        },
        (error: unknown) => {
          logger.error(
            '[use3DModel]',
            'VRM load failed:',
            error instanceof Error ? error.message : String(error)
          );
          reject(error);
        }
      );
    });
  }

  async function loadAnimationClips(
    paths?: Partial<Record<AvatarClipState, string>>
  ) {
    const currentVrm = vrm.value;
    if (!currentVrm) return { loaded: [], failures: {} };

    // Bộ mặc định thì thử clip ưu tiên ngoài git trước (Tripo); đường dẫn do người gọi chỉ định thì giữ nguyên.
    const result = paths
      ? await loadMixamoAnimationSet(currentVrm, paths)
      : await loadMixamoAnimationSet(
        currentVrm,
        DEFAULT_FULL_AVATAR_CLIP_PATHS ?? DEFAULT_MIXAMO_CLIP_PATHS,
        undefined,
        getPreferredClipPaths({ hasFingerBones: modelHasFingerBones(currentVrm) }) as Partial<Record<AvatarClipState, string>>,
      );
    if (result.preferredUsed?.length) {
      logger.info('[use3DModel]', 'Preferred clips loaded', { states: result.preferredUsed });
    }
    const loaded = Object.keys(result.clips) as AvatarClipState[];
    for (const state of loaded) {
      const clip = result.clips[state];
      if (clip) {
        animation.registerClip(state, clip);
        loadedClipSet.add(state);
      }
    }
    return { loaded, failures: result.failures };
  }

  /** Load FBX model with auto-scale/center and optional AnimationMixer */
  function loadFBX(path: string, onProgress?: (pct: number) => void): Promise<void> {
    const loader = new FBXLoader();

    logger.info('[use3DModel]', 'Starting FBX load', { path });

    return new Promise<void>((resolve, reject) => {
      loader.load(
        path,
        (fbx: THREE.Group) => {
          try {
            logger.info('[use3DModel]', 'FBX raw model loaded', {
              path,
              animations: fbx.animations?.length ?? 0,
              children: (fbx as unknown as { children: unknown[] }).children.length,
            });
            // Auto-scale & center (handles 0.01x, 1x, 100x FBX scales)
            autoScaleAndCenter(fbx, 1.9);

            // Rotate FBX to face camera (Tripo3D exports face sideways)
            fbx.rotation.y = -Math.PI / 2;

            // Setup AnimationMixer if FBX has embedded animations
            if (fbx.animations && fbx.animations.length > 0) {
              mixer = new THREE.AnimationMixer(fbx);
              const idleClip = fbx.animations[0];
              const action = mixer.clipAction(idleClip);
              action.play();
              logger.info('[use3DModel]', 'FBX animation mixer started', {
                clips: fbx.animations.length,
              });
            }
            // If no animations, mixer stays null — safe, no crash

            avatarRoot.add(fbx);
            fbxModel = fbx;
            currentModelFormat.value = 'fbx';
            applyLightRig('pbr');
            applyAvatarTexturePolicy(fbx, renderer, activeProfile);
            applyScreenPosition();
            logger.info('[use3DModel]', 'FBX model added to scene', {
              path,
              sceneChildren: (scene as unknown as { children: unknown[] }).children.length,
            });

            resolve();
          } catch (e: unknown) {
            logger.error(
              '[use3DModel]',
              'FBX post-process failed:',
              e instanceof Error ? e.message : String(e),
              e
            );
            reject(e);
          }
        },
        (event: ProgressEvent<EventTarget>) => {
          if (onProgress && event.total > 0) {
            onProgress(Math.round((event.loaded / event.total) * 100));
          }
        },
        (error: unknown) => {
          logger.error(
            '[use3DModel]',
            'FBX load failed:',
            error instanceof Error ? error.message : String(error)
          );
          reject(error);
        }
      );
    });
  }

  // ═══════════════════════════════════════════
  //  Render Loop (with procedural idle + adaptive throttle)
  // ═══════════════════════════════════════════
  let isWindowVisible = true;
  let visibilityHandler: (() => void) | null = null;
  let pageHideHandler: (() => void) | null = null;
  const renderFramePacer = createFramePacer();
  const ecoTargetIntervalMs = computeTargetFrameIntervalMs(30);
  const hiddenTargetIntervalMs = computeTargetFrameIntervalMs(15);
  const motionGate = createAvatarMotionGate();
  const restTargetIntervalMs = computeTargetFrameIntervalMs(REST_MAX_FPS);

  function setFrameUpdate(callback: ((delta: number) => void) | null) {
    frameUpdate = callback;
  }

  function startRenderLoop() {
    if (animFrameId !== null) return;
    renderFramePacer.reset();

    // Adaptive throttle: reduce FPS when window hidden
    if (typeof document !== 'undefined' && !visibilityHandler) {
      // [Audit C-1] Store handler ref for cleanup in dispose()
      visibilityHandler = () => {
        isWindowVisible = !document.hidden;
      };
      document.addEventListener('visibilitychange', visibilityHandler);
    }

    function animate(now: number) {
      animFrameId = requestAnimationFrame(animate);

      // Adaptive throttle: ~15fps when hidden (66ms interval), >=30fps in ECO Mode
      // [Phase 3] Avatar freeze: 0fps when VRAM demote level is 'freeze' or 'preempted'
      const demoteLevel = (globalThis as unknown as Record<string, unknown>)
        .LIVA_AVATAR_DEMOTE_LEVEL as string | undefined;
      if (demoteLevel === 'freeze' || demoteLevel === 'preempted') return; // Skip frame entirely
      const isEcoMode = (globalThis as unknown as Record<string, unknown>).LIVA_ECO_MODE === true;
      // U31(d): ECO từng hạ xuống 200 ms — tức **5 FPS** — trên một nhân vật
      // NGƯỜI DÙNG ĐANG NHÌN. 5 FPS thì chắc chắn giật khi cô ấy còn di chuyển,
      // và ECO tồn tại để sống chung với workload nặng, tức đúng lúc người dùng
      // vẫn đang nhìn. Sàn nay là 30 FPS.
      //
      // Muốn tiết kiệm thêm thì hạ những thứ người dùng khó nhận ra — DPR,
      // antialias, tần suất spring bone — chứ đừng hạ frame rate. Xem mục U31
      // trong docs/03-danh-gia/05-nang-cap-toan-dien.md.
      //
      // Cửa sổ ẩn vẫn 66 ms: lúc đó không ai nhìn, và trình duyệt còn treo hẳn
      // requestAnimationFrame nên con số này phần lớn là lý thuyết.
      rimState.setState(getAvatarRimState());

      const isAvatarIdle =
        !dangleActive &&
        !scruff.busy() &&
        !lipSyncActive &&
        !audioAnalyserActive &&
        !faceTrackingActive &&
        !rimState.isTransitioning() &&
        !stateLightController.isTransitioning() &&
        animation.getState() === 'idle' &&
        (typeof animation.getMotionWeight !== 'function' || animation.getMotionWeight() <= 0.01) &&
        (typeof animation.getThinkingWeight !== 'function' || animation.getThinkingWeight() <= 0.01) &&
        (typeof animation.getListeningWeight !== 'function' || animation.getListeningWeight() <= 0.01) &&
        !isHeadDrivenByClip() &&
        // Đang múa tay thì không phải đứng yên: hạ còn 30 hình/giây là tay đi gấp đôi mỗi hình.
        !animation.getActiveGesture?.() &&
        !adaptiveFraming.isTransitioning() &&
        facingCurrent === facingTarget &&
        !motionGate.moving;
      const baseThrottleInterval = demoteLevel === 'rest'
        ? restTargetIntervalMs
        : isEcoMode
          ? ecoTargetIntervalMs
          : !isWindowVisible
            ? hiddenTargetIntervalMs
            : isAvatarIdle && profileTargetFrameIntervalMs <= 0
              ? ecoTargetIntervalMs // Cap idle rendering to ~30 FPS on desktop to save CPU/GPU
              : 0;
      const throttleInterval = Math.max(baseThrottleInterval, profileTargetFrameIntervalMs);
      if (!renderFramePacer.shouldRun(now, throttleInterval)) return;

      // Position, pose and mixer share this clock. Only cap very large wake-up jumps;
      // spring physics is sub-stepped separately below.
      const rawDelta = clock.getDelta();
      const delta = Math.min(rawDelta, 0.1);

      const onFrameUpdate = frameUpdate;
      if (onFrameUpdate) {
        captureFixedStepAlpha(
          () => onFrameUpdate(delta),
          (alpha) => animation.setLocomotionAlpha?.(alpha),
        );
      }

      // Quay người mượt về hướng đang đi. Khi bị xách, góc thân do con lắc (avatarScruff) đặt.
      if (scruff.busy()) {
        facingTarget = 0;
      } else {
        // Trên mặt sàn không nghiêng thân khi quay: nghiêng quanh gốc làm một bàn chân lún, một bàn hổng cả cm.
        avatarRoot.rotation.z = lerp(avatarRoot.rotation.z, 0, 1 - Math.pow(0.01, delta));
      }
      if (facingCurrent !== facingTarget) {
        facingCurrent = lerp(facingCurrent, facingTarget, 1 - Math.pow(0.005, delta));
        if (Math.abs(facingCurrent - facingTarget) < 0.001) facingCurrent = facingTarget;
        avatarRoot.rotation.y = facingCurrent;
      }

      if (vrm.value) {
        // ── 1. Rest pose reset (spine, chest, upperChest, shoulders, neck, head) trước khi nạp clip ──
        scruff.restore();
        resetUpperBodyRestPose(vrm.value);

        // ── 2. Base pose evaluation (retargeted clip thân trên + chi + FootPlantIK / fallback thủ tục) ──
        animation.setIdleMood?.(director.idleMood());
        animation.update(vrm.value, delta);

        // ── 3. Locomotion upper-body procedural layer (clip thắng trên spine; giữ cân bằng đầu) ──
        updateLocomotionUpperBody(vrm.value);

        // ── 4. Idle procedural layer (nhịp thở spine khi không có clip + OpenSimplex micro-sway đầu) ──
        updateIdle(delta);

        // ── 5. Gaze (lookAt), blink, and lip-sync facial blend shapes ──
        if (!faceTrackingActive) {
          updateBlink(delta);
        }

        // Lip-sync — audio-driven takes priority over procedural fallback
        if (audioAnalyserActive) {
          updateAudioLipSync();
        } else if (lipSyncActive) {
          updateProceduralLipSync(delta);
        }

        // Fixational eye micro-saccades (2-4 Hz, ±0.85°)
        updateEyeSaccades(delta);

        // Spring-damped lookAt
        updateSpringLookAt(delta);

        // Lịch rảnh và cử chỉ chờ tới lượt; lệnh đi đã hoãn thì trả về cho nơi giữ locomotion.
        const move = director.frame(delta);
        if (move) moveHandler?.(move);
        applySkyGlance(vrm.value, director.skyPitch(), director.skyRoll());

        // Emotion layer (setExpression / triggerMotion), yields to face tracking
        keepFaceWithGesture(mood, emotionLayer, animation.getActiveGesture?.());
        mood.update(delta);
        emotionLayer.update(delta, vrm.value.expressionManager ?? null, {
          paused: faceTrackingActive,
          speaking: lipSyncActive || audioAnalyserActive,
        });

        // Barge-in physical feedback (zero-mouth clamp + surprised expression flash)
        updateBargeIn(delta);

        // K212: Trộn kênh biểu cảm + lookAt của clip VRMA với cảm xúc hội thoại, lip-sync và nhịp chớp nền
        applyVrmaAuxChannels(delta);
        updateFaceLife(delta);
        updateScruff(delta);
        // Mí hạ theo hướng nhìn không tính là đang nhắm.
        blinkTracker.sample(lastAppliedBlinkWeight <= gazeController.lidWeight(vrm.value) ? 0 : lastAppliedBlinkWeight, delta * 1000);

        // Trạng thái viền sáng theo nghe / nghĩ / nói (no-op nếu model không có rim*)
        rimState.update(vrm.value.expressionManager, delta);
        // KM3: đèn viền/phụ đổi theo trạng thái cho bản máy bàn (tắt mặc định, no-op khi cờ tắt)
        stateLightController.update(
          avatarLights,
          avatarLightRig,
          rimState.getState(),
          delta,
          lastRenderDurationMs
        );

        // Cổ tay, cẳng tay không vượt giới hạn người sau mọi lớp cộng thêm.
        limitHumanoidArms(vrm.value);
        hairBlow.update(vrm.value, animation.getActiveGesture?.(), animation.getActiveAuxChannelsSample?.()?.expressions.ou, delta);
        butterfly.update(scene!, vrm.value, animation.getActiveGesture?.(), animation.getActiveAuxChannelsSample?.()?.expressions.ih, delta);

        // ── 6. VRM secondary animation / spring bone physics update (K212 dt thật, không reset khi đổi clip) ──
        const nextClipVer = animation.getClipChangeVersion?.() ?? 0;
        if (nextClipVer !== lastClipChangeVersion) {
          lastClipChangeVersion = nextClipVer;
          springDtStepper.notifyClipChanged();
        }
        if (Number.isFinite(delta)) {
          const springStep = springDtStepper.sanitizeRealDt(delta);
          const maxPhysicsSubsteps = Math.max(1, Math.min(2, activeProfile.maxPhysicsSubsteps));
          // Làm tròn, không làm tròn lên (cùng lý do với avatarWorker.ts): dt dao động quanh 1/60 s thì làm
          // tròn lên khiến khung lúc một bước lúc hai nửa bước, lò xo three-vrm rung đuôi tóc, vạt áo.
          const physicsSteps = Math.min(
            maxPhysicsSubsteps,
            Math.max(1, Math.round(springStep.dtS / (1 / 60)))
          );
          const physicsDelta = springStep.dtS / physicsSteps;
          for (let step = 0; step < physicsSteps; step += 1) {
            vrm.value.update(physicsDelta);
          }
        }
      }

      // FBX AnimationMixer update (runs independently of VRM)
      if (mixer) {
        mixer.update(delta);
      }

      updateContactShadow(trackGround(delta));
      if (profileTargetFrameIntervalMs <= 0) motionGate.sample(vrm.value, delta);
      weatherFx.update(delta, {
        vrm: vrm.value,
        sky: director.sky(),
        lifted: scruff.busy(),
        scale: avatarScale,
        ground: groundPatch?.visibility ?? 0,
      });
      syncAdaptiveFraming(delta);

      if (renderer) {
        const renderStartMs = performance.now();
        if (debugProbe) {
          debugProbe.rotation.x += delta * 0.8;
          debugProbe.rotation.y += delta * 1.2;
        }
        if (fxaaComposer) {
          fxaaComposer.render();
        } else {
          renderer.render(scene, camera);
        }
        lastRenderDurationMs = performance.now() - renderStartMs;
      }
    }
    animate(performance.now());
  }

  function stopRenderLoop() {
    if (animFrameId !== null) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }
    renderFramePacer.reset();
  }

  // ═══════════════════════════════════════════
  //  Upper-Body Humanoid Pose Layers (Slice A1 + U32)
  // ═══════════════════════════════════════════
  const UPPER_BODY_BONES = [
    'spine',
    'chest',
    'upperChest',
    'leftShoulder',
    'rightShoulder',
    'neck',
    'head',
  ] as const;

  function isUpperBodyDrivenByClip(): boolean {
    return (
      typeof animation.isUpperBodyDrivenByClip === 'function' &&
      animation.isUpperBodyDrivenByClip()
    );
  }

  function isHeadDrivenByClip(): boolean {
    return (
      typeof animation.isHeadDrivenByClip === 'function' &&
      animation.isHeadDrivenByClip()
    );
  }

  /** Đặt lại tư thế chuẩn trước animation.update() để tránh góc cũ đọng lại khi đổi trạng thái/clip */
  function resetUpperBodyRestPose(vrmInstance: VRM) {
    const humanoid = vrmInstance.humanoid;
    if (!humanoid) return;
    for (const bone of UPPER_BODY_BONES) {
      const node = humanoid.getNormalizedBoneNode(bone);
      if (node) {
        node.rotation.x = 0;
        node.rotation.y = 0;
        node.rotation.z = 0;
      }
    }
  }

  function updateScruff(delta: number) {
    if (!vrm.value || !scruff.busy()) return;
    const view = getReferenceViewSize();
    const { gaze, dropped } = scruff.update({
      vrm: vrm.value,
      root: avatarRoot,
      camera,
      delta,
      base: footWorld(view, DEFAULT_AVATAR_CAMERA_POSITION.y, avatarScreenX, avatarScreenY),
      view,
      playfulness: director.memory().profile.playfulness,
      speaking: lipSyncActive || audioAnalyserActive,
    });
    if (gaze) {
      targetYaw = gaze.yaw;
      targetPitch = gaze.pitch;
    }
    if (!dangleActive && !scruff.airborne()) endDangleState();
    // Rơi thật thì đứng dậy xong chỉnh áo một lần
    if (dropped) director.gesture('fix_sleeve');
  }

  /** Lớp chuyển động thân trên khi di chuyển (clip thắng trên spine; thủ tục giữ cân bằng đầu & fallback) */
  function updateLocomotionUpperBody(vrmInstance: VRM) {
    const humanoid = vrmInstance.humanoid;
    if (!humanoid) return;

    const rawMotionWeight =
      typeof animation.getMotionWeight === 'function'
        ? animation.getMotionWeight()
        : (animation.motionWeight ?? 0);
    const motionWeight =
      Number.isFinite(rawMotionWeight) && rawMotionWeight > 0
        ? Math.min(1, rawMotionWeight)
        : 0;
    const currentState = animation.getState();
    const isDangling = dangleActive || currentState === 'dangle';
    if (motionWeight <= 0 || isDangling) return;

    const rawStridePhase =
      typeof animation.getStridePhase === 'function'
        ? animation.getStridePhase()
        : (animation.stridePhase ?? 0);
    const stridePhase = Number.isFinite(rawStridePhase) ? rawStridePhase : 0;
    const isRunning = currentState === 'run';
    const clipDrivesUpperBody = isUpperBodyDrivenByClip();

    const spine = humanoid.getNormalizedBoneNode('spine');
    if (spine) {
      if (!clipDrivesUpperBody) {
        // Spine yaw counter-rotation: -Math.sin(stridePhase) * 0.08 * motionWeight
        spine.rotation.y += -Math.sin(stridePhase) * 0.08 * motionWeight;
        // Spine pitch forward lean: (isRunning ? 0.2 : 0.06) * motionWeight
        spine.rotation.x += (isRunning ? 0.2 : 0.06) * motionWeight;
      }
    }

    const head = humanoid.getNormalizedBoneNode('head');
    if (head) {
      if (!isHeadDrivenByClip()) {
        if (spine) {
          // Head pitch stabilization: levels gaze horizon during forward lean
          head.rotation.x += -spine.rotation.x * 0.6;
        }
        // Head yaw subtle balance: Math.sin(stridePhase * 0.5) * 0.03 * motionWeight
        head.rotation.y += Math.sin(stridePhase * 0.5) * 0.03 * motionWeight;
      }
    }
  }

  // ═══════════════════════════════════════════
  //  Procedural Idle — K210 Alive Layer + KA6 Posture Shift & Non-Repeating Fidgets
  // ═══════════════════════════════════════════
  function applyAliveBoneOffset(
    vrmInstance: VRM,
    boneName: IdleLifeBoneName | SpeechGestureBoneName,
    offset: readonly [number, number, number] | undefined,
    scale: number
  ) {
    if (!offset || scale <= 0) return;
    const node = vrmInstance.humanoid?.getNormalizedBoneNode(boneName);
    if (!node) return;
    node.rotation.x += offset[0] * scale;
    node.rotation.y += offset[1] * scale;
    node.rotation.z += offset[2] * scale;
  }

  function updateIdle(delta: number) {
    if (!vrm.value) return;
    const currentVrm = vrm.value;
    const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
    aliveElapsed += safeDelta;
    const aliveScale = smootherstep(aliveElapsed / ALIVE_FADE_IN_S);

    const rawThinkingWeight =
      typeof animation.getThinkingWeight === 'function'
        ? animation.getThinkingWeight()
        : (animation.thinkingWeight ?? 0);
    const thinkingWeight =
      Number.isFinite(rawThinkingWeight) && rawThinkingWeight > 0
        ? Math.min(1, rawThinkingWeight)
        : 0;
    const rawListeningWeight =
      typeof animation.getListeningWeight === 'function'
        ? animation.getListeningWeight()
        : (animation.listeningWeight ?? 0);
    const listeningWeight =
      Number.isFinite(rawListeningWeight) && rawListeningWeight > 0
        ? Math.min(1, rawListeningWeight)
        : 0;
    const rawSpeakingWeight =
      typeof animation.getSpeakingWeight === 'function'
        ? animation.getSpeakingWeight()
        : (animation.speakingWeight ?? 0);
    const speakingWeight =
      Number.isFinite(rawSpeakingWeight) && rawSpeakingWeight > 0
        ? Math.min(1, rawSpeakingWeight)
        : 0;

    const activeGesture = animation.getActiveGesture?.() ?? null;
    const isGesturePlaying = Boolean(animation.isGestureActive?.());
    const currentState = animation.getState();
    const isLocomotionOrDangle =
      dangleActive ||
      currentState === 'walk' ||
      currentState === 'run' ||
      currentState === 'jump' ||
      currentState === 'dangle';
    // Chỉ tính là đang phát clip khi có cử chỉ/thinking/listening/speaking/di chuyển/soi — không tính clip nền `idle`
    const isClipPlaying =
      isGesturePlaying ||
      thinkingWeight > 0.01 ||
      listeningWeight > 0.01 ||
      speakingWeight > 0.01 ||
      isLocomotionOrDangle ||
      inspecting;
    const isCalmIdle =
      // Đang đứng cạnh màn ảo thì không đổi tư thế; thở, chớp mắt, liếc vẫn chạy.
      !director.memory().signals.screen &&
      !isLocomotionOrDangle &&
      !isGesturePlaying &&
      thinkingWeight <= 0.01 &&
      listeningWeight <= 0.01 &&
      speakingWeight <= 0.01 &&
      !inspecting &&
      !lipSyncActive &&
      !audioAnalyserActive &&
      !faceTrackingActive &&
      !emotionLayer.isActive() &&
      bargeInTimer <= 0;

    // K210 + KA6: đồng bộ mặt nạ xương tiếp xúc trước khi cập nhật lớp "sống" & đổi tư thế
    const contactPreset: ContactMaskPreset = resolveIdleLifeContactPreset(
      thinkingWeight,
      activeGesture,
      manualContactPreset
    );
    aliveLayer.setContactPreset(contactPreset);
    const aliveSample = aliveLayer.update(safeDelta, { suppressBlink: true });

    const hasAnimationClip = (key: AvatarClipState): boolean =>
      typeof animation.hasClip === 'function' && animation.hasClip(key);
    const lifeSample = idleLifeLayer.update(safeDelta, {
      isCalmIdle,
      isClipPlaying,
      isHeadDrivenByClip: faceTrackingActive || isHeadDrivenByClip(),
      maskedBones: aliveLayer.getMaskedBones(),
      breathPhase01: aliveSample.breathPhase,
    });

    // 1. Nhịp thở ngực 1° / ~4 s cộng thêm lên cả clip đang phát (dịu theo breathScale, tự tắt trên xương tiếp xúc)
    const effectiveBreathScale = aliveScale * lifeSample.breathScale;
    for (const bone of ALIVE_BREATH_BONES) {
      applyAliveBoneOffset(currentVrm, bone, aliveSample.boneOffsets[bone], effectiveBreathScale);
    }

    // 2. Lắc lư nhẹ cột sống khi đứng yên (không đè lên xoay/nghiêng lúc đi, chạy hoặc bị xách)
    if (!isLocomotionOrDangle) {
      applyAliveBoneOffset(currentVrm, 'spine', aliveSample.boneOffsets.spine, aliveScale);
    }

    // 3. Lắc lư đầu/cổ tần thấp & nghiêng đầu suy nghĩ (nhường cho face tracking và clip đầu)
    if (!faceTrackingActive && !isHeadDrivenByClip()) {
      for (const bone of ALIVE_HEAD_BONES) {
        applyAliveBoneOffset(currentVrm, bone, aliveSample.boneOffsets[bone], aliveScale);
      }

      if (thinkingWeight > 0) {
        const head = currentVrm.humanoid?.getNormalizedBoneNode('head');
        if (head) {
          head.rotation.z += 0.10 * thinkingWeight; // Nghiêng đầu sang phải ~5.7°
          head.rotation.x += 0.04 * thinkingWeight; // Hơi ngước nhẹ ~2.3°
          head.rotation.y += -0.03 * thinkingWeight; // Xoay nhẹ góc tò mò
        }
      }
    }

    // 4. KA6: Đổi tư thế đứng rời rạc (tương quan dọc chuỗi + dịch ngang hông) & bù phản ngược cổ
    for (const bone of IDLE_LIFE_BONES) {
      applyAliveBoneOffset(currentVrm, bone, lifeSample.boneOffsets[bone], aliveScale);
    }
    if (!isLocomotionOrDangle && Math.abs(lifeSample.hipsOffsetX) > 1e-8) {
      const hipsNode = currentVrm.humanoid?.getNormalizedBoneNode('hips');
      if (hipsNode?.position) {
        hipsNode.position.x += lifeSample.hipsOffsetX * aliveScale;
      }
    }


    // 6. KA18: Cử chỉ tay & vai theo nhịp lời nói (cộng lên KA6, tự tắt trên hồ sơ Pi/clip toàn thân/dangle)
    const speechSample = speechGestureLayer.update(safeDelta, {
      isSpeaking: speakingWeight > 0.01 || audioAnalyserActive || lipSyncActive,
      isTalkClipActive: speakingWeight > 0.01,
      isDangling: dangleActive || currentState === 'dangle',
      isLocomotion:
        currentState === 'walk' || currentState === 'run' || currentState === 'jump',
      activeGestureKey: activeGesture,
      isInspecting: inspecting,
      maskedBones: aliveLayer.getMaskedBones(),
    });
    for (const bone of SPEECH_GESTURE_BONES) {
      applyAliveBoneOffset(currentVrm, bone, speechSample.boneOffsets[bone], aliveScale * director.amplitude());
    }

    // 7. K241 (KA5 Bước 2): Hành vi hội thoại bám lượt lời & che độ trễ (mắt 60% / đầu 40%, clip nghĩ >= 2 s, chớp qua K212)
    const clipAux = animation.getActiveAuxChannelsSample?.() ?? null;
    const gestureOwnsLookAt = Boolean(animation.isGestureActive?.() && clipAux?.clipOwnsLookAt);
    const headForAngle = currentVrm.humanoid?.getNormalizedBoneNode('head');
    const clipHeadAngleDeg = headForAngle
      ? (Math.hypot(headForAngle.rotation.x, headForAngle.rotation.y) * 180) / Math.PI
      : 0;
    const behaviorSample = conversationalBehavior.update(safeDelta, {
      clipOwnsHeadOrLookAt: faceTrackingActive || gestureOwnsLookAt,
      clipHeadAngleDeg,
      hasEyeGaze: hasEyeGaze(currentVrm),
    });
    lastBehaviorSample = behaviorSample;

    if (behaviorSample.thinkingPoseActive !== lastThinkingPoseActive) {
      lastThinkingPoseActive = behaviorSample.thinkingPoseActive;
      animation.setThinking(behaviorSample.thinkingPoseActive);
    }
    // Gật hay ngó nghĩ ngợi không được cắt ngang cử chỉ đang đáp lại người dùng.
    if (animation.isGestureActive?.()) {
      // giữ cử chỉ đang chạy
    } else if (behaviorSample.triggeredClip === 'nod_small' && hasAnimationClip('nod_small')) {
      director.gesture('nod_small');
    } else if (behaviorSample.triggeredClip === 'think_curious' && hasAnimationClip('think_curious')) {
      director.gesture('think_curious');
    }
    if (behaviorSample.contextualBlinkDelayS !== null) {
      naturalBlink.requestContextualBlink(behaviorSample.contextualBlinkDelayS);
    }
    if (
      !faceTrackingActive &&
      behaviorSample.authorityWeight > 0.01 &&
      (conversationalBehavior.isActiveTurn() || (!isHeadDrivenByClip() && !hasExternalLookAtTarget))
    ) {
      const contactHeadScale = resolveContactHeadScale(contactPreset, thinkingWeight);
      const headNode = currentVrm.humanoid?.getNormalizedBoneNode('head');
      const neckNode = currentVrm.humanoid?.getNormalizedBoneNode('neck');
      if (headNode) {
        headNode.rotation.x += behaviorSample.headPitchRad * 0.7 * contactHeadScale;
        headNode.rotation.y += behaviorSample.headYawRad * 0.7 * contactHeadScale;
        headNode.rotation.z += behaviorSample.headRollRad * 0.7 * contactHeadScale;
      }
      if (neckNode) {
        neckNode.rotation.x += behaviorSample.headPitchRad * 0.3 * contactHeadScale;
        neckNode.rotation.y += behaviorSample.headYawRad * 0.3 * contactHeadScale;
        neckNode.rotation.z += behaviorSample.headRollRad * 0.3 * contactHeadScale;
      }
    }
  }

  // ═══════════════════════════════════════════
  //  Organic Auto-Blink (K212 NaturalBlinkController 2.2–5.5 s, 12% double, 75/35/130 ms)
  // ═══════════════════════════════════════════
  function startAutoBlink() {
    naturalBlink.reset();
    currentAutoBlinkWeight = 0;
    lastAutoBlinkWeight = 0;
    isBlinking = false;
  }

  function updateBlink(delta: number) {
    if (!vrm.value?.expressionManager) return;
    const em = vrm.value.expressionManager;
    const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
    const autoWeight = Math.max(naturalBlink.advance(safeDelta), gazeController.lidWeight(vrm.value));
    currentAutoBlinkWeight = autoWeight;
    isBlinking = autoWeight > 0;

    // Không đọc getValue('blink'); khi clip VRMA không mang kênh phụ thì ghi thẳng autoWeight
    const hasClipAux = Boolean(animation.getActiveAuxChannelsSample?.());
    if (!hasClipAux && !wasClipAuxActive) {
      if (autoWeight > 0 || lastAutoBlinkWeight > 0) {
        em.setValue('blink', autoWeight);
      }
      lastAppliedBlinkWeight = autoWeight;
    }
    lastAutoBlinkWeight = autoWeight;
  }

  function applyVrmaAuxChannels(delta: number) {
    const currentVrm = vrm.value;
    if (!currentVrm) return;
    const clipSample = animation.getActiveAuxChannelsSample?.() ?? null;
    // Clip vừa hết còn một khung nữa để trả hướng nhìn; sau đó chỉ còn phần giữ mặt, không đụng `lookAt`.
    const clipOwnsFrame = Boolean(clipSample) || wasClipAuxActive;
    if (!clipOwnsFrame && !faceAfterglow.isActive()) return;

    if (currentVrm.lookAt?.target && !wasClipAuxActive) {
      savedLookAtTarget = currentVrm.lookAt.target as THREE.Object3D;
    }

    const chatEmotions: Record<string, number> = {};
    if (!faceTrackingActive) {
      for (const name of EMOTION_EXPRESSIONS) {
        const w = emotionLayer.getWeight(name);
        if (w > 0) chatEmotions[name] = w;
      }
      if (bargeInTimer > 0) {
        const progress = Math.max(0, bargeInTimer / BARGE_IN_DURATION_S);
        chatEmotions.surprised = Math.max(chatEmotions.surprised ?? 0, 0.45 * progress);
      }
    }

    const blended = blendVrmaExpressions({
      clipSample,
      chatEmotions,
      lipSyncWeights: currentLipSyncWeights,
      hasExpression: (name) => Boolean(currentVrm.expressionManager?.getExpression?.(name)),
      speakingWeight: animation.getSpeakingWeight?.() ?? 0,
      mood: mood.lingering(),
      autoBlinkWeight: !faceTrackingActive ? currentAutoBlinkWeight : 0,
      managedExpressions: lastClipExprKeys,
    });

    const gestureOwnsLookAt = Boolean(animation.isGestureActive?.() && clipSample?.clipOwnsLookAt);
    const lookAtDecision = resolveVrmaLookAt({
      clipSample: gestureOwnsLookAt ? clipSample : null,
      cameraTarget: savedLookAtTarget,
      fallbackGazeDeg: {
        yawDeg: currentYaw + saccadeYaw,
        pitchDeg: currentPitch + saccadePitch,
      },
    });

    // Mặt tan chậm hơn tay: cử chỉ xong còn giữ nụ cười, mày nhẹ rồi mới tan.
    if (faceTrackingActive || bargeInTimer > 0) faceAfterglow.reset();
    const gesture = animation.getActiveGesture?.();
    const held = faceAfterglow.apply(delta, gesture, blended.weights, {
      emotions: [emotionLayer.getTarget(AFTERGLOW_CLASH_MIN), mood.lingering()],
      gestureEmotion: gestureEmotion(gesture),
      softSmile: Boolean(currentVrm.expressionManager?.getExpression?.('smile_soft')),
      speaking: (animation.getSpeakingWeight?.() ?? 0) > 0.01,
    });

    const target = clipOwnsFrame ? currentVrm : { expressionManager: currentVrm.expressionManager };
    applyVrmaChannelsToVrm(target as never, blended, lookAtDecision);
    lastAppliedBlinkWeight = blended.weights.blink ?? 0;
    if (lookAtDecision.mode === 'clip' && currentVrm.lookAt?.applier) {
      currentVrm.lookAt.applier.applyYawPitch(lookAtDecision.yawDeg, lookAtDecision.pitchDeg);
    }

    wasClipAuxActive = Boolean(clipSample);
    lastClipExprKeys = [...new Set([...Object.keys(clipSample?.expressions ?? {}), ...held])];
  }

  /** Mày, miệng cười lệch và vi biểu cảm, ghi sau cùng trên các biểu cảm tách riêng. */
  function updateFaceLife(delta: number) {
    if (!vrm.value) return;
    faceLife.update(
      delta,
      {
        lidWeight: currentAutoBlinkWeight,
        mood: director.faceMood(),
        restSmile: director.restSmile(),
        happyWeight: emotionLayer.getWeight('happy'),
        speaking: (animation.getSpeakingWeight?.() ?? 0) > 0.01,
        listening: (animation.getListeningWeight?.() ?? 0) > 0.5,
        mouthOpen: Math.max(...Object.values(currentLipSyncWeights)),
        paused: faceTrackingActive || Boolean(animation.isGestureActive?.()),
        holdRest: !faceTrackingActive,
        owned: new Set(lastClipExprKeys),
      },
      vrm.value.expressionManager,
    );
    holdBackClashing(vrm.value.expressionManager, mood.lingering());
    // Đang nghe, nghĩ, chờ xác nhận thì mặt tâm trạng nhường; lớp này ghi sau mọi lớp mặt khác.
    const signals = director.memory().signals;
    const talking = signals.speaking || lipSyncActive || audioAnalyserActive;
    stateFaceYield.update(
      delta,
      !talking && !faceTrackingActive && Boolean(signals.thinking || signals.listening || signals.pending),
      vrm.value.expressionManager,
      talking ? 0 : (lastBehaviorSample?.browRaise ?? 0),
    );
  }

  // ═══════════════════════════════════════════
  //  Procedural Lip-Sync (Multi-Vowel + Noise)
  //  Fallback when no audio source is available
  // ═══════════════════════════════════════════
  function startLipSync() {
    if (lipSyncActive) return;
    lipSyncActive = true;
    lipTime = 0;
  }

  function updateProceduralLipSync(delta: number) {
    if (!vrm.value?.expressionManager || !lipSyncActive) return;
    const em = vrm.value.expressionManager;
    lipTime += delta;

    // Generate organic mouth movement via layered oscillation
    // This simulates natural speech patterns (NOT random rectangles)
    const speed = 8; // ~8 syllables/second

    // Primary jaw movement
    const jaw = Math.max(
      0,
      Math.sin(lipTime * speed) * 0.5 +
        Math.sin(lipTime * speed * 1.7 + 0.5) * 0.25 +
        Math.sin(lipTime * speed * 0.6 + 1.2) * 0.15
    );

    // Cycle through vowel shapes
    const vowelPhase = (lipTime * speed * 0.5) % 4;

    // 'aa' — open mouth (primary talking shape)
    currentLipSyncWeights.aa = jaw * 0.8;
    // 'ih' — slight smile shape (secondary)
    currentLipSyncWeights.ih = vowelPhase > 1 && vowelPhase < 2 ? jaw * 0.3 : 0;
    // 'ou' — rounded lips
    currentLipSyncWeights.ou = vowelPhase > 2 && vowelPhase < 3 ? jaw * 0.4 : 0;
    // 'ee' — wide mouth
    currentLipSyncWeights.ee = vowelPhase > 3 ? jaw * 0.3 : 0;
    currentLipSyncWeights.oh = 0;

    em.setValue('aa', currentLipSyncWeights.aa);
    em.setValue('ih', currentLipSyncWeights.ih);
    em.setValue('ou', currentLipSyncWeights.ou);
    em.setValue('ee', currentLipSyncWeights.ee);
  }

  function stopLipSync() {
    lipSyncActive = false;
    lipTime = 0;
    if (lipSyncRAF !== null) {
      cancelAnimationFrame(lipSyncRAF);
      lipSyncRAF = null;
    }
    currentLipSyncWeights.aa = 0;
    currentLipSyncWeights.ih = 0;
    currentLipSyncWeights.ou = 0;
    currentLipSyncWeights.ee = 0;
    currentLipSyncWeights.oh = 0;
    if (!vrm.value?.expressionManager) return;
    const em = vrm.value.expressionManager;
    // Smooth close (don't snap to 0)
    em.setValue('aa', 0);
    em.setValue('ih', 0);
    em.setValue('ou', 0);
    em.setValue('ee', 0);
  }

  // ═══════════════════════════════════════════
  //  Audio-Driven Lip-Sync (RMS Viseme Mapping)
  //  Real-time frequency analysis → VRM mouth expressions
  // ═══════════════════════════════════════════

  /**
   * Band layout for 128 frequency bins (fftSize=256, sampleRate≈44.1kHz):
   *   Band 0 (bins 0-3):   Sub-bass  → 'aa' (jaw open, speech fundamental 80-300Hz)
   *   Band 1 (bins 4-8):   Low-mid   → 'oh' (vowel formant F1, 300-800Hz)
   *   Band 2 (bins 9-16):  Mid       → 'ee' (vowel formant F2, 800-2kHz)
   *   Band 3 (bins 17-32): Upper-mid → 'ih' (consonant energy, 2-4kHz)
   *   Band 4 (bins 33-64): High      → 'ou' (sibilance, 4-8kHz)
   */
  const BAND_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0, 3], // Band 0: sub-bass → aa
    [4, 8], // Band 1: low-mid → oh
    [9, 16], // Band 2: mid → ee
    [17, 32], // Band 3: upper-mid → ih
    [33, 64], // Band 4: high → ou
  ] as const;

  /** Sensitivity scaling per band — lower frequencies need more amplification */
  const BAND_SENSITIVITY: ReadonlyArray<number> = [1.2, 0.8, 0.6, 0.5, 0.4];
  /** VRM expression names mapped to each band */
  const BAND_EXPRESSIONS: ReadonlyArray<string> = ['aa', 'oh', 'ee', 'ih', 'ou'];
  /** Dead zone threshold — below this, treat as silence to prevent jitter */
  const RMS_DEAD_ZONE = 0.05;
  const mouthOpening = new MouthOpening();
  let audioTimeData = new Float32Array(0);
  /** Asymmetric attack/decay filter coefficients for real-time acoustic envelope tracking (F7) */
  const RMS_ATTACK_FACTOR = 0.8; // Fast rise: opening mouth quickly (<15ms)
  const RMS_DECAY_FACTOR = 0.65; // KA13: xả nhanh về <0.05 trong khoảng lặng dấu phẩy (~200 ms) thay vì giữ mở 330 ms

  /**
   * Start real-time audio-driven lip-sync by reading an analyser that the
   * playback composable already keeps wired into its output chain
   * (`source → analyser → masterGain → destination`).
   *
   * This function does NOT build or connect any audio node. It used to create
   * its own analyser and hang it off the source in parallel, which sent the
   * same buffer to the destination twice and let ducked audio keep playing at
   * full volume through the second route. It also rebuilt the analyser on every
   * scheduled chunk — and chunks are scheduled ahead of playback, so the
   * analyser spent most of each utterance reading a source that had not started
   * yet, closing the mouth mid-sentence.
   *
   * The render loop picks up frequency data each frame via updateAudioLipSync().
   */
  function startAudioDrivenLipSync(analyser: AnalyserNode) {
    // Idempotent: re-arming on the same analyser mid-run must not reset the
    // smoothing state, or the mouth twitches at every re-arm.
    if (audioAnalyserActive && audioAnalyserNode === analyser) return;

    // BAND_RANGES above indexes bins of THIS fftSize — the two move together.
    analyser.fftSize = 256; // 128 frequency bins
    analyser.smoothingTimeConstant = 0.15; // KA13: xả gọn trong khoảng lặng 200 ms thay vì đuôi 330 ms ở 0.4
    if ('minDecibels' in analyser) {
      try {
        analyser.minDecibels = -62;
      } catch {
        // Bỏ qua nếu môi trường test mock đặt maxDecibels thấp hơn
      }
    }

    audioAnalyserNode = analyser;
    audioFreqData = new Uint8Array(analyser.frequencyBinCount); // 128 bins
    audioTimeData = new Float32Array(analyser.fftSize);
    mouthOpening.reset();
    audioAnalyserActive = true;

    // Zero out smoothed values for fresh start
    smoothedBandRMS.fill(0);

    logger.info('[use3DModel]', 'Audio-driven lip-sync started', {
      fftSize: analyser.fftSize,
      binCount: analyser.frequencyBinCount,
    });
  }

  /**
   * Per-frame audio lip-sync update — called from the render loop.
   * Reads frequency data, computes RMS per band, maps to VRM expressions.
   *
   * VC-8: khi có timeline phoneme đang hiệu lực (`OP_VISME` từ core) thì RMS
   * chỉ giữ vai trò BIÊN ĐỘ — HÌNH miệng do phoneme quyết: nhóm môi (m/b/p/f/v)
   * ép gần khép dù âm vẫn to (chỗ RMS không bao giờ phân biệt được), nguyên âm
   * tăng biểu cảm tương ứng và hạ các cái còn lại. Không có timeline ⇒ hành vi
   * RMS thuần cũ giữ nguyên.
   */
  function updateAudioLipSync() {
    if (bargeInTimer > 0) return;
    if (!audioAnalyserNode || !audioFreqData || !vrm.value?.expressionManager) return;
    const em = vrm.value.expressionManager;

    // Read current frequency spectrum
    audioAnalyserNode.getByteFrequencyData(audioFreqData as unknown as Uint8Array<ArrayBuffer>);
    const amplitude = readLinearAmplitude(audioAnalyserNode, audioTimeData);

    const viseme = currentVisemeFromClock(DEFAULT_VISEME_ANTICIPATION_MS);
    const values: number[] = new Array(BAND_EXPRESSIONS.length).fill(0);

    for (let band = 0; band < BAND_RANGES.length; band++) {
      const [startBin, endBin] = BAND_RANGES[band];
      const count = endBin - startBin + 1;

      // Compute RMS for this band: sqrt(sum(bin²) / count) / 255 → [0.0, 1.0]
      let sumSq = 0;
      for (let bin = startBin; bin <= endBin; bin++) {
        const normalized = audioFreqData[bin] / 255;
        sumSq += normalized * normalized;
      }
      let rms = Math.sqrt(sumSq / count);

      // Dead zone: suppress jitter during silence
      if (rms < RMS_DEAD_ZONE) rms = 0;

      // Asymmetric attack/decay filter (F7): fast attack on rising amplitude (0.8), smooth release on decay (0.25)
      const smoothFactor = rms > smoothedBandRMS[band] ? RMS_ATTACK_FACTOR : RMS_DECAY_FACTOR;
      smoothedBandRMS[band] = lerp(smoothedBandRMS[band], rms, smoothFactor);

      // Map to VRM expression with sensitivity scaling, clamped to [0, 1]
      values[band] = Math.min(smoothedBandRMS[band] * BAND_SENSITIVITY[band], 1.0);
    }

    applyPhonemeVisemeToBands(values, BAND_EXPRESSIONS, viseme);
    if (amplitude !== null) limitMouthOpening(values, mouthOpening.step(amplitude, performance.now()));

    for (let band = 0; band < BAND_EXPRESSIONS.length; band++) {
      const expr = BAND_EXPRESSIONS[band] as LipSyncExpressionName;
      currentLipSyncWeights[expr] = values[band];
      em.setValue(expr, values[band]);
    }
  }

  /**
   * Stop audio-driven lip-sync and zero all mouth expressions.
   *
   * Deliberately does NOT disconnect the analyser: it belongs to the playback
   * composable and carries the audio through to the speakers, so disconnecting
   * it here would cut playback entirely. We only drop our reference to it.
   */
  function stopAudioDrivenLipSync() {
    audioAnalyserNode = null;
    audioFreqData = null;
    audioAnalyserActive = false;
    smoothedBandRMS.fill(0);
    for (const expr of BAND_EXPRESSIONS) {
      currentLipSyncWeights[expr as LipSyncExpressionName] = 0;
    }

    // Zero all mouth expressions
    if (vrm.value?.expressionManager) {
      const em = vrm.value.expressionManager;
      for (const expr of BAND_EXPRESSIONS) {
        em.setValue(expr, 0);
      }
    }
  }

  // ═══════════════════════════════════════════
  //  Barge-In Physical Feedback
  // ═══════════════════════════════════════════
  let bargeInTimer = 0;
  const BARGE_IN_DURATION_S = 0.35;

  /**
   * Phản xạ thân thể khi người dùng cướp lời (Barge-in):
   * Lập tức ngậm miệng (zero visemes), quay mắt nhìn thẳng người dùng,
   * và nhướng mắt ngạc nhiên/chú ý trong ~350ms.
   */
  function onBargeIn() {
    stopAudioDrivenLipSync();
    stopLipSync();
    speechGestureLayer.flush();
    bargeInTimer = BARGE_IN_DURATION_S;
    conversationalBehavior.onBargeIn();
    lastThinkingPoseActive = false;
    animation.setThinking(false);
    hasExternalLookAtTarget = false;
    updateLookAt(0, 0);
    if (vrm.value?.expressionManager) {
      const em = vrm.value.expressionManager;
      em.setValue('surprised', 0.45);
      for (const expr of BAND_EXPRESSIONS) {
        em.setValue(expr, 0);
      }
    }
  }

  function updateBargeIn(delta: number) {
    if (bargeInTimer <= 0) return;
    bargeInTimer -= delta;
    if (vrm.value?.expressionManager) {
      const em = vrm.value.expressionManager;
      for (const expr of BAND_EXPRESSIONS) {
        em.setValue(expr, 0);
      }
      if (bargeInTimer <= 0) {
        bargeInTimer = 0;
        em.setValue('surprised', 0);
      } else {
        const progress = Math.max(0, bargeInTimer / BARGE_IN_DURATION_S);
        em.setValue('surprised', 0.45 * progress);
      }
    }
  }

  // ═══════════════════════════════════════════
  //  Trigger Motion & Emotions (EmotionLayer: ramp → hold → fade)
  // ═══════════════════════════════════════════
  function triggerMotion() {
    // Phản ứng ngắn rồi tự tắt; không đè lên cảm xúc setExpression còn đang giữ.
    const reaction = director.stance() === 'normal'
      ? mood.pickReaction()
      : { expression: 'relaxed' as const, intensity: 0.2 };
    emotionLayer.pulse(reaction.expression, reaction.intensity, TRIGGER_MOTION_HOLD_S);
  }

  function setExpression(emotion: string, intensity?: number, holdMs?: number) {
    const holdS = holdMs === undefined ? undefined : holdMs / 1000;
    director.expression(emotion, intensity, holdS);
  }

  // ═══════════════════════════════════════════
  //  Face Tracking — LookAt + Expressions
  // ═══════════════════════════════════════════

  /**
   * Drive VRM model eyes/head to follow user's face.
   * Uses spring-damped lerp for smooth, natural tracking.
   * @param yaw — horizontal angle in degrees (-45 to +45)
   * @param pitch — vertical angle in degrees (-35 to +35)
   */
  function updateLookAt(yaw: number, pitch: number) {
    // Set target — actual movement happens in updateSpringLookAt()
    targetYaw = yaw;
    targetPitch = pitch;
    hasExternalLookAtTarget = Math.abs(yaw) > 0.01 || Math.abs(pitch) > 0.01;
  }

  /**
   * Procedural fixational eye micro-saccades (2-4 Hz, ±0.85° / ±0.0148 rad).
   * Ballistic quick jump (~20-30ms) followed by fixational drift back toward primary gaze.
   * Anchored to base gaze vector with zero cumulative drift.
   */
  function updateEyeSaccades(delta: number) {
    if (!saccadesEnabled) {
      saccadeYaw = 0;
      saccadePitch = 0;
      return;
    }

    const safeDelta = Number.isFinite(delta) && delta > 0 ? Math.min(delta, 0.1) : 0;
    if (safeDelta === 0) return;

    saccadeTimer += safeDelta;
    saccadePhaseTimer += safeDelta;

    if (saccadeTimer >= nextSaccadeInterval) {
      saccadeTimer = 0;
      nextSaccadeInterval = randomSaccadeInterval();
      saccadePhase = 'jump';
      saccadePhaseTimer = 0;
      saccadeStartX = saccadeYaw;
      saccadeStartY = saccadePitch;
      const disp = randomSaccadeDisplacement(MAX_SACCADE_AMPLITUDE_DEG);
      saccadeTargetX = disp.yaw;
      saccadeTargetY = disp.pitch;
    }

    if (saccadePhase === 'jump') {
      const progress = Math.min(saccadePhaseTimer / SACCADE_JUMP_DURATION_S, 1.0);
      const ease = progress * progress * (3 - 2 * progress);
      saccadeYaw = saccadeStartX + (saccadeTargetX - saccadeStartX) * ease;
      saccadePitch = saccadeStartY + (saccadeTargetY - saccadeStartY) * ease;

      if (progress >= 1.0) {
        saccadePhase = 'drift';
        saccadePhaseTimer = 0;
        saccadeYaw = saccadeTargetX;
        saccadePitch = saccadeTargetY;
      }
    } else {
      const driftDecay = Math.exp(-safeDelta / SACCADE_DRIFT_HALF_LIFE_S);
      saccadeYaw *= driftDecay;
      saccadePitch *= driftDecay;
      if (Math.abs(saccadeYaw) < 0.0001) saccadeYaw = 0;
      if (Math.abs(saccadePitch) < 0.0001) saccadePitch = 0;
    }
  }

  /**
   * Spring-damped LookAt update — called every frame.
   * Prevents robotic snap-to-target by exponentially decaying toward target.
   */
  function updateSpringLookAt(delta: number) {
    if (!vrm.value?.lookAt) return;
    const clipAux = animation.getActiveAuxChannelsSample?.() ?? null;
    const clipOwnsEyes = Boolean(animation.isGestureActive?.() && clipAux?.clipOwnsLookAt);

    const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
    const clipDrivesHead = isHeadDrivenByClip();
    const behaviorDrivesTurn =
      !faceTrackingActive &&
      Boolean(lastBehaviorSample && lastBehaviorSample.authorityWeight > 0.01) &&
      conversationalBehavior.isActiveTurn();
    const eyes = stepAvatarGaze(gazeController, vrm.value, safeDelta, {
      faceTracking: faceTrackingActive,
      clipDrivesHead,
      behaviorDrivesTurn,
      externalTarget: hasExternalLookAtTarget,
      clipOwnsEyes,
      targetYaw,
      targetPitch,
      sample: lastBehaviorSample,
      headBusy: inspecting || Boolean(animation.isGestureActive?.()),
    });
    if (clipOwnsEyes) return;
    currentYaw = eyes.yawDeg;
    currentPitch = eyes.pitchDeg;
    if (eyes.blink) naturalBlink.requestContextualBlink(0);

    const la = vrm.value.lookAt;
    if (la.applier) {
      // Additive fixational micro-saccades on top of primary gaze vector (tạm nhường khi clip lái đầu)
      // Đang nghe, chờ xác nhận thì mắt không liếc chơi đi chỗ khác.
      const { listening, pending } = director.memory().signals;
      const glance = listening || pending ? 0 : faceLife.glanceDeg();
      const finalYaw = clipDrivesHead ? currentYaw : currentYaw + saccadeYaw + glance;
      const finalPitch = clipDrivesHead ? currentPitch : currentPitch + saccadePitch;
      la.applier.applyYawPitch(finalYaw, finalPitch);
    }
  }

  /**
   * Map face tracking blendshapes → VRM expressions.
   * Provides real-time facial mirroring (user smiles → model smiles).
   */
  function updateExpressions(expressions: FaceExpressions) {
    if (!vrm.value?.expressionManager) return;
    const em = vrm.value.expressionManager;

    // Map face expressions → VRM expression names
    // Smooth factor prevents jittery transitions
    const smooth = 0.3;

    // Happy → VRM 'happy'
    if (expressions.happy > 0.15) {
      const current = em.getValue('happy') ?? 0;
      em.setValue('happy', lerp(current, expressions.happy, smooth));
    } else {
      em.setValue('happy', lerp(em.getValue('happy') ?? 0, 0, smooth));
    }

    // Surprised → VRM 'surprised'
    if (expressions.surprised > 0.2) {
      const current = em.getValue('surprised') ?? 0;
      em.setValue('surprised', lerp(current, expressions.surprised, smooth));
    } else {
      em.setValue('surprised', lerp(em.getValue('surprised') ?? 0, 0, smooth));
    }

    // Angry → VRM 'angry'
    if (expressions.angry > 0.2) {
      const current = em.getValue('angry') ?? 0;
      em.setValue('angry', lerp(current, expressions.angry, smooth));
    } else {
      em.setValue('angry', lerp(em.getValue('angry') ?? 0, 0, smooth));
    }

    // Blink — override auto-blink when face tracking is active
    if (faceTrackingActive) {
      em.setValue('blink', expressions.blink);
    }

    // Mouth open (for talking detection)
    if (expressions.mouthOpen > 0.1) {
      em.setValue('aa', expressions.mouthOpen * 0.8);
    } else {
      em.setValue('aa', lerp(em.getValue('aa') ?? 0, 0, smooth));
    }
  }

  /**
   * Toggle face tracking mode.
   * When active: disables auto-blink (real blinks take over).
   * When inactive: re-enables auto-blink.
   */
  function setFaceTrackingActive(active: boolean) {
    faceTrackingActive = active;
    if (active) {
      // Disable auto-blink — real blinks from camera
      currentAutoBlinkWeight = 0;
      lastAutoBlinkWeight = 0;
      isBlinking = false;
    } else {
      // Re-enable auto-blink
      startAutoBlink();
      // Smoothly reset face-driven expressions (don't snap to 0)
      if (vrm.value?.expressionManager) {
        const em = vrm.value.expressionManager;
        em.setValue('happy', 0);
        em.setValue('surprised', 0);
        em.setValue('angry', 0);
        em.setValue('aa', 0);
      }
      // Reset lookAt targets
      targetYaw = 0;
      targetPitch = 0;
    }
  }

  // ═══════════════════════════════════════════
  //  Dispose — Full VRAM Cleanup
  // ═══════════════════════════════════════════
  function dispose() {
    director.dispose();
    butterfly.dispose();
    stopRenderLoop();
    stopLipSync();
    stopAudioDrivenLipSync();
    animation.reset();
    naturalBlink.reset();
    currentAutoBlinkWeight = 0;
    lastAutoBlinkWeight = 0;
    springDtStepper.resetClockForNewModel();
    lastClipChangeVersion = 0;
    wasClipAuxActive = false;
    lastClipExprKeys = [];
    faceAfterglow.reset();
    savedLookAtTarget = null;
    rimState.reset();
    stateLightController.reset(avatarLights);
    cupCoolRimEnabled = false;
    syncCupCoolRimLights();
    adaptiveFraming.setMode('full');
    camera.fov = DEFAULT_AVATAR_CAMERA_FOV_DEG;
    lastAppliedFramingKey = '';
    setAvatarRimState('idle');
    frameUpdate = null;
    facingTarget = 0;
    facingCurrent = 0;
    faceTrackingActive = false;
    saccadesEnabled = true;
    saccadeYaw = 0;
    saccadePitch = 0;
    saccadeTimer = 0;
    saccadePhase = 'drift';
    if (isBlinking) {
      isBlinking = false;
    }
    emotionLayer.reset();
    faceLife.reset();
    mood.reset();
    aliveLayer.reset();
    idleLifeLayer.reset();
    speechGestureLayer.reset();
    conversationalBehavior.reset();
    lastBehaviorSample = null;
    lastThinkingPoseActive = false;
    hasExternalLookAtTarget = false;
    aliveElapsed = 0;
    manualContactPreset = 'none';
    animation.setArmRestPose?.(null);

    // Dispose all models (VRM + FBX)
    disposePreviousModel();
    weatherFx.dispose();

    setGround(null);
    if (contactShadowMesh) {
      scene.remove(contactShadowMesh);
      contactShadowMesh.geometry.dispose();
      const mat = contactShadowMesh.material as THREE.MeshBasicMaterial;
      mat.map?.dispose();
      mat.dispose();
      contactShadowMesh = null;
      contactShadowMaterial = null;
    }
    shadowGroundScreenY = null;
    shadowAnkleOffsetY = null;
    shadowTrackedVrm = null;

    if (fxaaComposer) {
      fxaaComposer.dispose();
      fxaaComposer = null;
    }
    if (renderer) {
      renderer.dispose();
      // KA24: Đẩy sạch hàng đợi lệnh glDelete* trước khi ép mất ngữ cảnh WebGL.
      try {
        const gl = (
          renderer as unknown as { getContext?: () => { finish?: () => void } | null }
        ).getContext?.();
        gl?.finish?.();
      } catch {
        // Bỏ qua nếu ngữ cảnh WebGL đã mất trước đó
      }
      renderer.forceContextLoss();
      renderer = null;
    }
    // [Audit C-1] Clean up visibilitychange listener to prevent leak
    if (visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityHandler);
      visibilityHandler = null;
    }
    if (pageHideHandler && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', pageHideHandler, { capture: true });
      pageHideHandler = null;
    }
  }

  function setLocomotionState(state: LocomotionState, motionWeight = state === 'idle' ? 0 : 1) {
    animation.setMotionWeight(motionWeight);
    animation.setState(state);
  }

  function stepLocomotion(
    stepDistance: number,
    speed: number,
    airborne: boolean,
    fixedDelta: number,
  ) {
    animation.updateLocomotionStep?.(stepDistance, speed, airborne, fixedDelta);
  }

  function setDangleState(active: boolean, pointer?: ScruffPointer) {
    dangleActive = active;
    scruff.set(active, pointer);
    director.signals({ dragging: active });
    if (active) {
      animation.setMotionWeight(1);
      animation.setState('dangle');
    } else if (!scruff.airborne()) {
      endDangleState();
    }
  }

  /** Chạm đất rồi mới về dáng đứng: neo chân giữa không trung thì chân co lệch khi rơi. */
  function endDangleState() {
    if (animation.getState() === 'dangle') {
      animation.setState('idle');
      animation.setMotionWeight(0);
    }
  }

  function setThinking(active: boolean) {
    director.signals({ thinking: active });
    conversationalBehavior.setThinking(active);
    if (active) {
      hasExternalLookAtTarget = false;
      if (!faceTrackingActive) {
        // K241 tầng 1 (0–0,5 s): hướng mắt xác nhận "đã nghe" ngay trước khi sang rời mắt nhận thức
        targetYaw = 0;
        targetPitch = 0;
      }
    } else {
      lastThinkingPoseActive = false;
      animation.setThinking(false);
    }
  }

  return {
    vrm,
    currentModelFormat,
    scene,
    camera,
    renderer,
    loadModel,
    loadAnimationClips,
    hasAnimationClip: animation.hasClip,
    initRenderer,
    resize,
    setScreenPosition,
    setScale,
    setGround,
    setFacing,
    setLocomotionState,
    stepLocomotion,
    setDangleState,
    playGesture: (name: GestureName, source?: GestureSource) => {
      director.gesture(name, source);
    },
    setPending: (active: boolean) => {
      director.signals({ pending: active });
      conversationalBehavior.setPending(active);
    },
    setScreenOpen: (open: boolean) => director.signals({ screen: open }),
    noteUserText: (text: string) => director.userText(text),
    requestMove: director.move,
    setMoveHandler: (handler: ((move: MoveRequest) => void) | null) => {
      moveHandler = handler;
    },
    /** Đường dự phòng nhảy bằng locomotion ở luồng chính nên hỏi tâm trạng trước. */
    allowsJump: () => mood.resolveGesture('jump') !== null,
    setInspecting: (active: boolean) => {
      inspecting = active;
      animation.setInspecting(active);
    },
    setThinking,
    setListening: (active: boolean) => {
      director.signals({ listening: active });
      conversationalBehavior.setListening(active);
      if (active) {
        hasExternalLookAtTarget = false;
      }
      animation.setListening?.(active);
    },
    setSpeaking: (active: boolean) => {
      director.signals({ speaking: active });
      conversationalBehavior.setSpeaking(active);
      speechGestureLayer.notifySpeakingState(active);
      if (active) {
        hasExternalLookAtTarget = false;
      }
      animation.setSpeaking?.(active);
    },
    setSpeechText: (text: string, durationMs?: number, clause?: boolean) => {
      speechGestureLayer.notifySpeechText(text, durationMs, clause);
    },
    setSpeechGesturesEnabled: (enabled: boolean) => {
      speechGestureLayer.setEnabled(enabled);
    },
    setVisemeTimeline: (_turnEpoch: number, cues: VisemeCue[]) => {
      speechGestureLayer.notifyVisemeTimeline(cues);
    },
    notifyUserSpeechPause: (pauseDurationMs?: number) => {
      conversationalBehavior.notifyUserSpeechPause(pauseDurationMs);
    },
    notifySpeechSegmentBoundary: (pauseDurationMs?: number) => {
      conversationalBehavior.notifySpeechSegmentBoundary(pauseDurationMs);
    },
    notifyTurnYield: () => {
      conversationalBehavior.notifyTurnYield();
    },
    getConversationalSnapshot: () => conversationalBehavior.getSnapshot(),
    setAliveContactPreset: (preset: ContactMaskPreset) => {
      manualContactPreset = preset;
      aliveLayer.setContactPreset(preset);
    },
    isHeadDrivenByClip,
    getLightRig: () => avatarLightRig,
    getBlinkTelemetry: () => blinkTracker.snapshot(),
    getLoadedClips: () => Array.from(loadedClipSet),
    lookAtScreenPoint,
    getScreenPosition,
    getScreenBounds,
    setFrameUpdate,
    startRenderLoop,
    stopRenderLoop,
    startAutoBlink,
    startLipSync,
    stopLipSync,
    startAudioDrivenLipSync,
    stopAudioDrivenLipSync,
    onBargeIn,
    triggerMotion,
    setExpression,
    updateLookAt,
    setOffAxisParallax,
    setCameraFraming,
    getCameraFramingSnapshot: () => adaptiveFraming.getSnapshot(),
    updateExpressions,
    setFaceTrackingActive,
    getSaccadeOffset: () => ({ yaw: saccadeYaw, pitch: saccadePitch }),
    setSaccadesEnabled: (enabled: boolean) => {
      saccadesEnabled = enabled;
      if (!enabled) {
        saccadeYaw = 0;
        saccadePitch = 0;
        saccadePhase = 'drift';
        saccadeTimer = 0;
      }
    },
    triggerSaccade: (targetYaw?: number, targetPitch?: number) => {
      saccadeTimer = 0;
      nextSaccadeInterval = randomSaccadeInterval();
      saccadePhase = 'jump';
      saccadePhaseTimer = 0;
      saccadeStartX = saccadeYaw;
      saccadeStartY = saccadePitch;
      if (targetYaw !== undefined && targetPitch !== undefined) {
        saccadeTargetX = Math.max(-MAX_SACCADE_AMPLITUDE_DEG, Math.min(MAX_SACCADE_AMPLITUDE_DEG, targetYaw));
        saccadeTargetY = Math.max(-MAX_SACCADE_AMPLITUDE_DEG, Math.min(MAX_SACCADE_AMPLITUDE_DEG, targetPitch));
      } else {
        const disp = randomSaccadeDisplacement(MAX_SACCADE_AMPLITUDE_DEG);
        saccadeTargetX = disp.yaw;
        saccadeTargetY = disp.pitch;
      }
    },
    dispose,
  };
}

// Năm hàm thuần (lerp/easeOutQuad/easeInQuad/randomBlinkInterval/weightedRandom)
// nay ở `utils/avatarMath.ts` — xem import ở đầu file. Trước 06/08/2026 chúng có
// một bản sao giống hệt trong một composable mồ côi, và bộ test kiểm bản sao đó
// chứ không kiểm bản này. Chi tiết: mục U25 trong docs/03-danh-gia/05.
