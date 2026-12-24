/**
 * avatarWorker.ts — Dedicated Web Worker for Three.js / VRM 3D Avatar Pipeline
 * =============================================================================
 * Runs Three.js WebGL2Renderer, @pixiv/three-vrm (v3.5.2), GLTFLoader,
 * 6-step humanoid additive pose loop, spring bone Verlet physics, and
 * clock-synchronized viseme lip-sync entirely off the Main UI thread.
 *
 * Guarantees steady 60 FPS isolated from DOM layout, token streaming, and GC pauses.
 */

import { createDirectorRuntime, defaultCalm } from '../utils/avatarDirectorRuntime';
import { applySkyGlance } from '../utils/avatarSky';
import { createAvatarWeatherFx, weatherBudget, type AvatarWeatherFx } from '../utils/avatarWeatherFx';
import type { GestureSource, MoveReason } from '../utils/avatarDirector';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, type VRM, VRMUtils } from '@pixiv/three-vrm';
import {
  EMOTION_EXPRESSIONS,
  applyVrmaChannelsToVrm,
  blendVrmaExpressions,
  createNaturalBlinkController,
  createSpringBoneDtStepper,
  resolveVrmaLookAt,
  type LipSyncExpressionName,
} from '../utils/avatarVrmaChannels';
import {
  createBlinkReopenTracker,
  type BlinkTelemetrySnapshot,
} from '../utils/blinkReopenTracker';
import {
  useAvatarAnimation,
  type AvatarAnimationApi,
  type AvatarClipState,
  type GestureName,
  type LocomotionState,
} from '../composables/useAvatarAnimation';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  loadMixamoAnimationSet,
  nextFrame,
} from '../composables/mixamoClipLoader';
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
import type { FaceExpressions } from '../composables/useFaceTracking';
import {
  lerp,
  MAX_SACCADE_AMPLITUDE_DEG,
  SACCADE_JUMP_DURATION_S,
  SACCADE_DRIFT_HALF_LIFE_S,
  randomSaccadeInterval,
  randomSaccadeDisplacement,
} from '../utils/avatarMath';
import {
  applyPhonemeVisemeToBands,
  DEFAULT_VISEME_ANTICIPATION_MS,
  TimelineQueue,
} from '../utils/phonemeLipSync';
import { limitMouthOpening } from '../utils/mouthOpening';
import type { VisemeCue } from '../utils/speakerFrame';
import {
  createAvatarFxaaComposer,
  type AvatarFxaaComposerHandle,
} from '../utils/avatarFxaaComposer';
import { EmotionLayer, holdBackClashing, StateFaceYield } from '../utils/avatarEmotionLayer';
import { createFaceLife } from '../utils/avatarFaceLife';
import { AFTERGLOW_CLASH_MIN, ExpressionAfterglow } from '../utils/avatarExpressionAfterglow';
import { AvatarMood, gestureEmotion, keepFaceWithGesture } from '../utils/avatarMood';
import { createScruff, footWorld } from '../utils/avatarScruff';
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
import { GROUND_FLOOR_Y, type GroundWeather } from '../utils/groundWeather';
import { useAvatarRimState, type AvatarRimState } from '../composables/useAvatarRimState';
import {
  useAvatarLocomotion,
  type LocomotionSnapshot,
} from '../composables/useAvatarLocomotion';
import {
  createFixedLocomotionStepper,
  FIXED_STEP_SECONDS,
} from '../composables/fixedLocomotionStep';
import {
  computeTargetFrameIntervalMs,
  createFramePacer,
  DEFAULT_AVATAR_RENDER_PROFILE,
  REST_MAX_FPS,
  type AvatarRenderProfileConfig,
} from '../cup/cupRenderProfile';
import { createAvatarMotionGate } from '../utils/avatarMotionGate';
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
import { shareImages, type SharedImages } from '../utils/avatarSharedTextures';
import { createOutfitScan, mirrorPose, OUTFIT_SCAN_SECONDS, OUTFIT_SCAN_STYLES, setClipping, texturesOf, type OutfitScan } from '../utils/avatarOutfitScan';
import {
  createConversationalBehaviorController,
  type ConversationalBehaviorSample,
  type ConversationalBehaviorSnapshot,
} from '../utils/conversationalBehavior';
import { createGazeController, hasEyeGaze, stepAvatarGaze } from '../utils/avatarGaze';

// ─────────────────────────────────────────────────────────────────────────────
// 1. Types & Message Protocol
// ─────────────────────────────────────────────────────────────────────────────

export interface ScreenBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AvatarWorkerInbound =
  | {
      type: 'INIT';
      canvas: OffscreenCanvas;
      width: number;
      height: number;
      dpr: number;
      modelPath?: string;
      timeOrigin?: number;
      renderProfile?: AvatarRenderProfileConfig;
      desktopStateLighting?: boolean;
      cameraFraming?: CupCameraFramingMode;
      cupCoolRim?: boolean;
      speechGesturesEnabled?: boolean;
      /** Luồng chính hỏi hộ: worker không có matchMedia. */
      reducedMotion?: boolean;
    }
  | { type: 'LOAD_MODEL'; modelPath: string }
  | { type: 'LOAD_ANIMATIONS'; paths?: Partial<Record<AvatarClipState, string>> }
  | { type: 'RESIZE'; width: number; height: number; dpr: number }
  | { type: 'VISIBILITY_CHANGE'; visible: boolean }
  | { type: 'SET_ECO_MODE'; eco: boolean; demoteLevel?: 'normal' | 'eco' | 'rest' | 'freeze' | 'preempted' }
  | { type: 'SET_FOOT_PLANT'; enabled: boolean }
  | { type: 'USER_TYPING' }
  | { type: 'SYNC_CLOCK'; clockOffset: number }
  | { type: 'SCHEDULE_CHUNK'; startTimeSec: number; durationSec: number }
  | { type: 'SET_VISEME_TIMELINE'; turnEpoch: number; cues: VisemeCue[] }
  | { type: 'AUDIO_RMS'; bands: Float32Array; opening?: number }
  | { type: 'STOP_AUDIO_LIP_SYNC' }
  | { type: 'FLUSH'; seq_id?: number }
  | { type: 'SET_LOCOMOTION'; state: LocomotionState; motionWeight?: number }
  | { type: 'LOCOMOTION_MOVE_TO'; x: number; y: number; run?: boolean; reason?: MoveReason; byUser?: boolean }
  | { type: 'LOCOMOTION_TELEPORT'; x: number; y: number }
  | { type: 'LOCOMOTION_JUMP' }
  | { type: 'LOCOMOTION_STOP' }
  | { type: 'SET_ROAM_RANGE'; range: { minX: number; maxX: number } | null }
  | { type: 'SET_SCREEN_POS'; nx: number; ny: number }
  | { type: 'SET_SCREEN_POSITION'; nx: number; ny: number }
  | { type: 'SET_SCALE'; scale: number }
  | { type: 'SET_GROUND'; weather: GroundWeather | null }
  | { type: 'SET_FACING'; direction: 1 | -1; turned: boolean }
  | { type: 'LOOK_AT'; yaw: number; pitch: number }
  | {
      type: 'LOOK_AT_SCREEN_POINT';
      nx: number;
      ny: number;
      windowOffset?: { x: number; y: number };
    }
  | { type: 'SET_DANGLE'; active: boolean; pointer?: { x: number; y: number } }
  | { type: 'SET_THINKING'; active: boolean }
  | { type: 'SET_LISTENING'; active: boolean }
  | { type: 'SET_SPEAKING'; active: boolean }
  | { type: 'SET_SPEECH_TEXT'; text: string; durationMs?: number; clause?: boolean }
  | { type: 'SET_SPEECH_GESTURES_ENABLED'; enabled: boolean }
  | { type: 'NOTIFY_USER_SPEECH_PAUSE'; pauseDurationMs?: number }
  | { type: 'NOTIFY_SPEECH_SEGMENT_BOUNDARY'; pauseDurationMs?: number }
  | { type: 'NOTIFY_TURN_YIELD' }
  | { type: 'SET_CONTACT_PRESET'; preset: ContactMaskPreset }
  | { type: 'PLAY_GESTURE'; name: GestureName; source?: GestureSource }
  | { type: 'SET_PENDING'; active: boolean }
  | { type: 'SET_SCREEN'; open: boolean }
  | { type: 'USER_TEXT'; text: string }
  | { type: 'SET_INSPECTING'; active: boolean }
  | { type: 'SET_EXPRESSION'; emotion: string; intensity?: number; holdMs?: number }
  | { type: 'SET_RIM_STATE'; state: AvatarRimState }
  | { type: 'SET_SACCADES_ENABLED'; enabled: boolean }
  | { type: 'TRIGGER_SACCADE'; targetYaw?: number; targetPitch?: number }
  | { type: 'UPDATE_EXPRESSIONS'; expressions: FaceExpressions }
  | { type: 'SET_FACE_TRACKING_ACTIVE'; active: boolean }
  | { type: 'SET_OFF_AXIS_PARALLAX'; payload: CupCameraParallaxPayload | null }
  | { type: 'SET_CAMERA_FRAMING'; mode: CupCameraFramingMode; coolRim?: boolean }
  | { type: 'START_AUTO_BLINK' }
  | { type: 'START_LIP_SYNC' }
  | { type: 'STOP_LIP_SYNC' }
  | { type: 'ON_BARGE_IN' }
  | { type: 'TRIGGER_MOTION' }
  | { type: 'START_RENDER_LOOP' }
  | { type: 'STOP_RENDER_LOOP' }
  | { type: 'DISPOSE' };

export type AvatarWorkerOutbound =
  | { type: 'READY'; format: 'vrm' | 'fbx'; hasClips: boolean }
  | { type: 'MODEL_LOADED'; format: 'vrm' | 'fbx'; hasClips: boolean }
  | { type: 'LOAD_PROGRESS'; progress: number }
  | {
      type: 'ANIMATIONS_LOADED';
      loaded: AvatarClipState[];
      failures: Partial<Record<AvatarClipState, string>>;
    }
  | { type: 'BOUNDS_UPDATED'; bounds: ScreenBoundsRect }
  | {
      type: 'SCREEN_POSITION';
      x: number;
      y: number;
      state: LocomotionState;
      facing: 1 | -1;
      airborne: boolean;
      speed: number;
      motion: number;
      stepDistance: number;
    }
  | {
      type: 'FPS_METRICS';
      currentFps: number;
      drawCalls: number;
      frameTimeMs: number;
      blink?: BlinkTelemetrySnapshot;
      cameraFraming?: CupCameraFramingSnapshot;
      conversational?: ConversationalBehaviorSnapshot;
    }
  | { type: 'CAMERA_FRAMING_UPDATED'; snapshot: CupCameraFramingSnapshot }
  | { type: 'GRAPHICS_LOST' }
  | { type: 'GRAPHICS_RESET' }
  | { type: 'ERROR'; message: string; stack?: string };

const workerScope = self as unknown as {
  postMessage(message: AvatarWorkerOutbound): void;
  onmessage: ((e: MessageEvent<AvatarWorkerInbound>) => void) | null;
  close(): void;
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. OpenSimplex 2D Noise (Inline Zero-Dep)
// ─────────────────────────────────────────────────────────────────────────────

// Bản chép của `utils/openSimplexNoise.ts` (OpenSimplex 2D của Kurt Spencer).
// Sửa ở đây thì sửa cả bên đó: kiểm thử ép hai bản cho cùng kết quả.
const STRETCH_2D = (1 / Math.sqrt(3) - 1) / 2;
const SQUISH_2D = (Math.sqrt(3) - 1) / 2;
const NORM_2D = 47;
const GRADIENTS_2D = [5, 2, 2, 5, -5, 2, -2, 5, 5, -2, 2, -5, -5, -2, -2, -5];

export function buildPerm(seed: number): Int16Array {
  const perm = new Int16Array(256);
  const source = new Int16Array(256);
  for (let i = 0; i < 256; i++) source[i] = i;
  seed = Math.trunc(seed * 6364136223 + 1442695040);
  for (let i = 255; i >= 0; i--) {
    seed = (seed * 25214903917 + 11) & 0xffffffffffff;
    let r = (seed + 31) % (i + 1);
    if (r < 0) r += i + 1;
    perm[i] = source[r];
    source[r] = source[i];
  }
  return perm;
}

const PERM = buildPerm(42);

export function extrapolate(xsb: number, ysb: number, dx: number, dy: number): number {
  const index = (PERM[(PERM[xsb & 0xff] + ysb) & 0xff] % 8) * 2;
  return GRADIENTS_2D[index] * dx + GRADIENTS_2D[index + 1] * dy;
}

export function simplex2D(x: number, y: number): number {
  // Đặt toạ độ vào lưới hình thoi (stretch), lấy gốc ô.
  const stretchOffset = (x + y) * STRETCH_2D;
  const xs = x + stretchOffset;
  const ys = y + stretchOffset;
  let xsb = Math.floor(xs);
  let ysb = Math.floor(ys);
  const squishOffset = (xsb + ysb) * SQUISH_2D;
  const xins = xs - xsb;
  const yins = ys - ysb;
  const inSum = xins + yins;
  let dx0 = x - (xsb + squishOffset);
  let dy0 = y - (ysb + squishOffset);

  let dxExt: number;
  let dyExt: number;
  let xsvExt: number;
  let ysvExt: number;
  let value = 0;

  // Contribution (1,0)
  const dx1 = dx0 - 1 - SQUISH_2D;
  const dy1 = dy0 - SQUISH_2D;
  let attn1 = 2 - dx1 * dx1 - dy1 * dy1;
  if (attn1 > 0) {
    attn1 *= attn1;
    value += attn1 * attn1 * extrapolate(xsb + 1, ysb, dx1, dy1);
  }

  // Contribution (0,1)
  const dx2 = dx0 - SQUISH_2D;
  const dy2 = dy0 - 1 - SQUISH_2D;
  let attn2 = 2 - dx2 * dx2 - dy2 * dy2;
  if (attn2 > 0) {
    attn2 *= attn2;
    value += attn2 * attn2 * extrapolate(xsb, ysb + 1, dx2, dy2);
  }

  if (inSum <= 1) {
    // Trong tam giác có đỉnh (0,0).
    const zins = 1 - inSum;
    if (zins > xins || zins > yins) {
      // (0,0) là một trong hai đỉnh gần nhất: đỉnh phụ nằm ngoài ô.
      if (xins > yins) {
        xsvExt = xsb + 1;
        ysvExt = ysb - 1;
        dxExt = dx0 - 1;
        dyExt = dy0 + 1;
      } else {
        xsvExt = xsb - 1;
        ysvExt = ysb + 1;
        dxExt = dx0 + 1;
        dyExt = dy0 - 1;
      }
    } else {
      // (1,0) và (0,1) là hai đỉnh gần nhất: đỉnh phụ là (1,1).
      xsvExt = xsb + 1;
      ysvExt = ysb + 1;
      dxExt = dx0 - 1 - 2 * SQUISH_2D;
      dyExt = dy0 - 1 - 2 * SQUISH_2D;
    }
  } else {
    // Trong tam giác có đỉnh (1,1).
    const zins = 2 - inSum;
    if (zins < xins || zins < yins) {
      // (1,1) là một trong hai đỉnh gần nhất: đỉnh phụ là (2,0) hoặc (0,2).
      if (xins > yins) {
        xsvExt = xsb + 2;
        ysvExt = ysb;
        dxExt = dx0 - 2 - 2 * SQUISH_2D;
        dyExt = dy0 - 2 * SQUISH_2D;
      } else {
        xsvExt = xsb;
        ysvExt = ysb + 2;
        dxExt = dx0 - 2 * SQUISH_2D;
        dyExt = dy0 - 2 - 2 * SQUISH_2D;
      }
    } else {
      // (1,0) và (0,1) là hai đỉnh gần nhất: đỉnh phụ là (0,0).
      dxExt = dx0;
      dyExt = dy0;
      xsvExt = xsb;
      ysvExt = ysb;
    }
    xsb += 1;
    ysb += 1;
    dx0 = dx0 - 1 - 2 * SQUISH_2D;
    dy0 = dy0 - 1 - 2 * SQUISH_2D;
  }

  // Contribution (0,0) hoặc (1,1)
  let attn0 = 2 - dx0 * dx0 - dy0 * dy0;
  if (attn0 > 0) {
    attn0 *= attn0;
    value += attn0 * attn0 * extrapolate(xsb, ysb, dx0, dy0);
  }

  // Đỉnh phụ
  let attnExt = 2 - dxExt * dxExt - dyExt * dyExt;
  if (attnExt > 0) {
    attnExt *= attnExt;
    value += attnExt * attnExt * extrapolate(xsvExt, ysvExt, dxExt, dyExt);
  }

  return value / NORM_2D;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Worker State & Three.js Hierarchy
// ─────────────────────────────────────────────────────────────────────────────

let renderer: THREE.WebGLRenderer | null = null;
let fxaaComposer: AvatarFxaaComposerHandle | null = null;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 400 / 700, 0.1, 20);
const avatarRoot = new THREE.Group();
scene.add(avatarRoot);

let vrm: VRM | null = null;
const animation: AvatarAnimationApi = useAvatarAnimation();
const timelineQueue = new TimelineQueue();

let viewportWidth = 400;
let viewportHeight = 700;
let devicePixelRatio = 1;
let animFrameId: number | null = null;
const clock = new THREE.Clock();
let isRunningRenderLoop = false;
let isDisposed = false;

// Positioning
let avatarScreenX = 0.5;
let avatarScreenY = 1.0;
let avatarScale = 0.45;
const MAX_TURN = 0.9;
let facingTarget = 0;
let facingCurrent = 0;
let dangleActive = false;
const scruff = createScruff();

// U33: locomotion do worker giữ; chỉ đi khi có lệnh kèm lý do.
const workerLocomotion = useAvatarLocomotion({
  start: { x: avatarScreenX, y: avatarScreenY },
});
const locomotionStepper = createFixedLocomotionStepper((fixedDelta) => {
  const snap = workerLocomotion.update(fixedDelta);
  animation.updateLocomotionStep?.(snap.stepDistance, snap.speed, snap.airborne, fixedDelta);
  return snap;
}, workerLocomotion.snapshot());
let workerLocomotionActive = false;
let workerInspecting = false;
const SCREEN_POS_EMIT_INTERVAL_MS = 40; // ~25 Hz khi đang di chuyển; 0 msg/s khi đứng yên
let lastScreenPosEmitTime = 0;
let lastEmittedScreenPos: { x: number; y: number; state: LocomotionState } | null = null;

function emitScreenPosition(
  snap: LocomotionSnapshot,
  pos: { x: number; y: number },
  nowMs: number,
  force = false
) {
  const changed =
    !lastEmittedScreenPos ||
    lastEmittedScreenPos.state !== snap.state ||
    Math.abs(lastEmittedScreenPos.x - pos.x) > 1e-4 ||
    Math.abs(lastEmittedScreenPos.y - pos.y) > 1e-4;
  if (!force && !changed) return;

  const stateChanged = !lastEmittedScreenPos || lastEmittedScreenPos.state !== snap.state;
  if (!force && !stateChanged && nowMs - lastScreenPosEmitTime < SCREEN_POS_EMIT_INTERVAL_MS) {
    return;
  }

  lastScreenPosEmitTime = nowMs;
  lastEmittedScreenPos = { x: pos.x, y: pos.y, state: snap.state };
  workerScope.postMessage({
    type: 'SCREEN_POSITION',
    x: pos.x,
    y: pos.y,
    state: snap.state,
    facing: snap.facing,
    airborne: snap.airborne,
    speed: snap.speed,
    motion: snap.motion,
    stepDistance: snap.stepDistance,
  });
}

// Shading & Contact Shadow
type GroundLevel = { isAirborne: boolean; groundWorldY: number };
let contactShadowMesh: THREE.Mesh | null = null;
let contactShadowMaterial: (THREE.MeshBasicMaterial & { opacity: number }) | null = null;
let groundScreenY: number | null = null;
let groundedAnkleOffsetY: number | null = null;
let shadowTrackedVrm: VRM | null = null;
const shadowLeftFootPos = new THREE.Vector3();
const shadowRightFootPos = new THREE.Vector3();
let avatarLights: AvatarLights | null = null;
let avatarLightRig: AvatarLightRig = 'pbr';
let cupCoolRimLights: CupCoolRimLights | null = null;
let cupCoolRimEnabled = false;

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

function createRadialShadowTexture(): THREE.Texture {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(128, 128);
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.createRadialGradient === 'function') {
      const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
      for (const [offset, color] of RADIAL_SHADOW_STOPS) {
        gradient.addColorStop(offset, color);
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 128, 128);
      const texture = new THREE.CanvasTexture(canvas as unknown as HTMLCanvasElement);
      texture.needsUpdate = true;
      return texture;
    }
  }
  return new THREE.Texture();
}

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
  if (!weather) {
    if (groundPatch) scene.remove(groundPatch.group);
    groundPatch?.dispose();
    groundPatch = null;
  } else if (groundPatch) {
    groundPatch.setWeather(weather);
  } else {
    groundPatch = createAvatarGroundPatch(weather, activeRenderProfile.profile === 'pi' ? PI_GROUND_BLADES : undefined);
    scene.add(groundPatch.group);
  }
}

let weatherFx: AvatarWeatherFx | null = null;

/** Mặt sàn và mảnh đất theo thời tiết; tách khỏi bóng chân vì hồ sơ `pi` tắt bóng nhưng vẫn cần đất. */
function trackGround(deltaSeconds: number): GroundLevel {
  const isAirborne = animation.getState() === 'jump' || dangleActive || scruff.airborne();
  if (!isAirborne || groundScreenY === null) {
    groundScreenY = avatarScreenY;
  }

  const view = getReferenceViewSize();
  const groundWorldY = DEFAULT_AVATAR_CAMERA_POSITION.y + view.height / 2 - groundScreenY * view.height;

  groundPatch?.track(deltaSeconds, {
    x: avatarRoot.position.x,
    y: groundWorldY,
    z: avatarRoot.position.z,
    scale: avatarScale,
    grounded: Boolean(vrm) && !isAirborne,
    landed: scruff.phase() === 'land',
  });
  return { isAirborne, groundWorldY };
}

function updateContactShadow({ isAirborne, groundWorldY }: GroundLevel) {
  if (!contactShadowMesh) return;

  if (vrm !== shadowTrackedVrm) {
    shadowTrackedVrm = vrm;
    groundedAnkleOffsetY = null;
  }

  const leftFootNode = vrm?.humanoid?.getNormalizedBoneNode('leftFoot');
  const rightFootNode = vrm?.humanoid?.getNormalizedBoneNode('rightFoot');
  const hasFootBones =
    typeof leftFootNode?.getWorldPosition === 'function' &&
    typeof rightFootNode?.getWorldPosition === 'function';

  let footLift = 0;
  if (hasFootBones) {
    avatarRoot.updateMatrixWorld(true);
    leftFootNode.getWorldPosition(shadowLeftFootPos);
    rightFootNode.getWorldPosition(shadowRightFootPos);
    const footMinOffset = Math.min(shadowLeftFootPos.y, shadowRightFootPos.y) - avatarRoot.position.y;
    if (!isAirborne && groundedAnkleOffsetY === null) {
      groundedAnkleOffsetY = footMinOffset;
    }
    if (groundedAnkleOffsetY !== null) {
      footLift = Math.max(0, footMinOffset - groundedAnkleOffsetY);
    }
  } else {
    const halfStance = 0.1 * avatarScale;
    shadowLeftFootPos.set(avatarRoot.position.x - halfStance, avatarRoot.position.y, avatarRoot.position.z);
    shadowRightFootPos.set(avatarRoot.position.x + halfStance, avatarRoot.position.y, avatarRoot.position.z);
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

function ensureLighting() {
  if (avatarLights) return;
  avatarLights = addAvatarLights(scene, avatarLightRig);
}

// Projection math, KD16 off-axis parallax & KA12 adaptive camera framing
let activeOffAxisParallax: CupCameraParallaxPayload | null = null;
const adaptiveFraming = createAdaptiveCameraFramingController('full');
let lastAppliedFramingKey = '';
let lastEmittedFramingStateKey = '';
let lastEmittedFramingTime = 0;
const CAMERA_FRAMING_EMIT_INTERVAL_MS = 50;

function getReferenceViewSize(): { width: number; height: number } {
  const distance = Math.abs(DEFAULT_AVATAR_CAMERA_POSITION.z);
  const height = 2 * distance * Math.tan((DEFAULT_AVATAR_CAMERA_FOV_DEG * Math.PI) / 360);
  return { width: height * camera.aspect, height };
}

export function getViewSize(): { width: number; height: number } {
  const distance = activeOffAxisParallax?.active
    ? Math.abs(DEFAULT_AVATAR_CAMERA_POSITION.z)
    : Math.abs(camera.position.z);
  const height = 2 * distance * Math.tan((camera.fov * Math.PI) / 360);
  return { width: height * camera.aspect, height };
}

function framingPoseKey(snap: CupCameraFramingSnapshot): string {
  const p = snap.pose;
  return `${snap.configuredMode}:${p.fov.toFixed(3)}:${p.position.x.toFixed(4)},${p.position.y.toFixed(4)},${p.position.z.toFixed(4)}:${p.target.x.toFixed(4)},${p.target.y.toFixed(4)},${p.target.z.toFixed(4)}:${activeOffAxisParallax?.active ? 1 : 0}`;
}

function emitCameraFramingSnapshot(snap: CupCameraFramingSnapshot, nowMs: number, force = false) {
  const stateKey = `${snap.configuredMode}:${snap.activeFrame}:${snap.fullBodyRequested ? 1 : 0}:${snap.transitioning ? 1 : 0}:${snap.pullbackWeight.toFixed(3)}`;
  const stateChanged = stateKey !== lastEmittedFramingStateKey;
  if (!force && !stateChanged) return;
  if (
    !force &&
    snap.transitioning &&
    nowMs - lastEmittedFramingTime < CAMERA_FRAMING_EMIT_INTERVAL_MS &&
    lastEmittedFramingStateKey.startsWith(
      `${snap.configuredMode}:${snap.activeFrame}:${snap.fullBodyRequested ? 1 : 0}:1:`,
    )
  ) {
    return;
  }
  lastEmittedFramingStateKey = stateKey;
  lastEmittedFramingTime = nowMs;
  workerScope.postMessage({ type: 'CAMERA_FRAMING_UPDATED', snapshot: snap });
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

function resolveAdaptiveLocomotionState(): LocomotionState {
  if (workerLocomotionActive) {
    const snapState = workerLocomotion.snapshot().state;
    if (snapState !== 'idle') return snapState;
  }
  return animation.getState();
}

function syncAdaptiveFraming(deltaS: number, nowMs: number, forceEmit = false) {
  if (adaptiveFraming.getMode() !== 'bust') return;
  const snap = adaptiveFraming.update(deltaS, {
    locomotionState: resolveAdaptiveLocomotionState(),
    activeGesture: animation.getActiveGesture?.() ?? null,
    dangleActive,
    rootPosition: avatarRoot.position,
    avatarScale,
  });
  const nextKey = framingPoseKey(snap);
  if (nextKey !== lastAppliedFramingKey) {
    applyCameraProjection();
  }
  emitCameraFramingSnapshot(snap, nowMs, forceEmit);
}

export function applyScreenPosition() {
  const view = getReferenceViewSize();
  const worldX = (avatarScreenX - 0.5) * view.width;
  const topY = DEFAULT_AVATAR_CAMERA_POSITION.y + view.height / 2;
  const worldY = topY - avatarScreenY * view.height;
  avatarRoot.position.set(worldX, worldY, 0);
  avatarRoot.scale.set(avatarScale, avatarScale, avatarScale);
  applySpringRadiusScale(vrm, avatarScale);
  animation.setStrideScale?.(avatarScale, view.width);
  if (adaptiveFraming.getMode() === 'bust') {
    syncAdaptiveFraming(0, performance.now());
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Procedural & Blendshape States
// ─────────────────────────────────────────────────────────────────────────────

const UPPER_BODY_BONES = [
  'spine',
  'chest',
  'upperChest',
  'leftShoulder',
  'rightShoulder',
  'neck',
  'head',
] as const;

// Blink & K212 VRMA aux channels + spring bone dt stepper
let autoBlinkEnabled = true;
const naturalBlink = createNaturalBlinkController({ rng: () => Math.random(), varyDuration: true }); // NOSONAR
const blinkTracker = createBlinkReopenTracker();
let currentAutoBlinkWeight = 0;
let lastAutoBlinkWeight = 0;
let lastAppliedBlinkWeight = 0;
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

// Saccades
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

// Spring Look-At
let currentYaw = 0;
let currentPitch = 0;
let targetYaw = 0;
let targetPitch = 0;
let hasExternalLookAtTarget = false;
let faceTrackingActive = false;

// Idle & Personality (K210 lớp "sống" cộng thêm + KA6 đổi tư thế rời rạc & fidget không lặp + KA18 cử chỉ khi nói + K241 hành vi hội thoại)
const aliveLayer = createAvatarAliveLayer();
const idleLifeLayer = createAvatarIdleLifeLayer();
const speechGestureLayer = createAvatarSpeechGestureLayer();
const conversationalBehavior = createConversationalBehaviorController();
const gazeController = createGazeController();
let lastBehaviorSample: ConversationalBehaviorSample | null = null;
let lastThinkingPoseActive = false;
let aliveElapsed = 0;
let manualContactPreset: ContactMaskPreset = 'none';
const ALIVE_FADE_IN_S = 0.25;
const ALIVE_BREATH_BONES = ['chest', 'upperChest', 'leftShoulder', 'rightShoulder'] as const;
const ALIVE_HEAD_BONES = ['neck', 'head'] as const;
// Cảm xúc do LLM (SET_EXPRESSION) hoặc phản ứng ngắn (TRIGGER_MOTION): lên, giữ, tự tắt.
const emotionLayer = new EmotionLayer();
const stateFaceYield = new StateFaceYield();
const faceLife = createFaceLife();
// Tâm trạng chung của mặt, động tác, cử động vặt và vi biểu cảm.
const mood = new AvatarMood();
/** Luồng chính báo qua INIT. */
let userReducedMotion = false;
// Mọi cử chỉ, lệnh đi và nét mặt tự phát đều xin phép bộ điều phối (utils/avatarDirector.ts).
const director = createDirectorRuntime({
  animation,
  mood,
  face: emotionLayer,
  isWalking: () => ['walk', 'run', 'jump'].includes(workerLocomotion.snapshot().state),
  isCalm: () => userReducedMotion || defaultCalm(),
});
// Gió ngắn vào tóc mái khi Lyra thổi tóc (utils/avatarHairBlow.ts).
const hairBlow = createHairBlow();
const butterfly = createButterfly();
const TRIGGER_MOTION_HOLD_S = 0.6;
// Trạng thái viền sáng (rimListen / rimThink / rimSpeak) dùng lại logic từ useAvatarRimState.
const rimState = useAvatarRimState();
// KM3: đèn viền/phụ đổi theo trạng thái cho máy bàn (tắt mặc định, không chạy trên hồ sơ Pi).
const stateLightController = createDesktopStateLightController({ enabled: false });
let lastRenderDurationMs = 0;

// Audio & Lip-sync
let audioClockOffset = 0;
let isAudioActive = false;
let bargeInTimer = 0;
const BARGE_IN_DURATION_S = 0.35;
const BAND_EXPRESSIONS: ReadonlyArray<string> = ['aa', 'oh', 'ee', 'ih', 'ou'];
const smoothedBandRMS = new Float32Array(5);
let hasIncomingRms = false;
/** Độ mở miệng theo nhịp tiếng nói do bridge đo; `null` khi nguồn âm không cho đọc miền thời gian. */
let incomingOpening: number | null = null;
let proceduralLipSyncActive = false;
let proceduralLipTime = 0;

// Adaptive throttle & telemetry (KA25: dùng bộ đếm cố định cộng dồn có dung sai thay lastFrameTime = now)
const ECO_FRAME_INTERVAL_MS = computeTargetFrameIntervalMs(30);
const HIDDEN_FRAME_INTERVAL_MS = computeTargetFrameIntervalMs(15);
const REST_FRAME_INTERVAL_MS = computeTargetFrameIntervalMs(REST_MAX_FPS);
let activeRenderProfile: AvatarRenderProfileConfig = DEFAULT_AVATAR_RENDER_PROFILE;
let isWindowVisible = true;
let isEcoMode = false;
let demoteLevel: 'normal' | 'eco' | 'rest' | 'freeze' | 'preempted' = 'normal';
const renderFramePacer = createFramePacer();
let telemetryLastEmit = 0;
let telemetryFrames = 0;
let telemetryFrameTimeSum = 0;

let lastEmittedBounds: ScreenBoundsRect | null = null;
let lastBoundsCheckTime = 0;

// ─────────────────────────────────────────────────────────────────────────────
// 5. Pose Pipeline Steps (Deterministic 6-Step + Physics)
// ─────────────────────────────────────────────────────────────────────────────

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

/** Chạm đất rồi mới về dáng đứng: neo chân giữa không trung thì chân co lệch khi rơi. */
function endDangleState() {
  if (animation.getState() === 'dangle') {
    animation.setState('idle');
    animation.setMotionWeight(0);
  }
}

function updateScruff(delta: number) {
  if (!vrm || !scruff.busy()) return;
  const view = getReferenceViewSize();
  const { gaze, dropped } = scruff.update({
    vrm: vrm,
    root: avatarRoot,
    camera,
    delta,
    base: footWorld(view, DEFAULT_AVATAR_CAMERA_POSITION.y, avatarScreenX, avatarScreenY),
    view,
    playfulness: director.memory().profile.playfulness,
    speaking: isAudioActive || proceduralLipSyncActive,
  });
  if (gaze) {
    targetYaw = gaze.yaw;
    targetPitch = gaze.pitch;
  }
  if (!dangleActive && !scruff.airborne()) endDangleState();
  // Rơi thật thì đứng dậy xong chỉnh áo một lần
  if (dropped) director.gesture('fix_sleeve');
}

function updateLocomotionUpperBody(vrmInstance: VRM) {
  const humanoid = vrmInstance.humanoid;
  if (!humanoid) return;

  const rawMotionWeight = animation.getMotionWeight();
  const motionWeight =
    Number.isFinite(rawMotionWeight) && rawMotionWeight > 0 ? Math.min(1, rawMotionWeight) : 0;
  if (motionWeight <= 0 || dangleActive) return;

  const stridePhase = animation.getStridePhase();
  const currentState = animation.getState();
  const isRunning = currentState === 'run';
  const clipDrivesUpperBody = isUpperBodyDrivenByClip();

  const spine = humanoid.getNormalizedBoneNode('spine');
  if (spine) {
    if (!clipDrivesUpperBody) {
      spine.rotation.y += -Math.sin(stridePhase) * 0.08 * motionWeight;
      spine.rotation.x += (isRunning ? 0.2 : 0.06) * motionWeight;
    }
  }

  const head = humanoid.getNormalizedBoneNode('head');
  if (head) {
    if (!isHeadDrivenByClip()) {
      if (spine) {
        head.rotation.x += -spine.rotation.x * 0.6;
      }
      head.rotation.y += Math.sin(stridePhase * 0.5) * 0.03 * motionWeight;
    }
  }
}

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
  if (!vrm) return;
  const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
  aliveElapsed += safeDelta;
  const aliveScale = smootherstep(aliveElapsed / ALIVE_FADE_IN_S);

  const rawThinkingWeight =
    typeof animation.getThinkingWeight === 'function' ? animation.getThinkingWeight() : 0;
  const thinkingWeight =
    Number.isFinite(rawThinkingWeight) && rawThinkingWeight > 0
      ? Math.min(1, rawThinkingWeight)
      : 0;
  const rawListeningWeight =
    typeof animation.getListeningWeight === 'function' ? animation.getListeningWeight() : 0;
  const listeningWeight =
    Number.isFinite(rawListeningWeight) && rawListeningWeight > 0
      ? Math.min(1, rawListeningWeight)
      : 0;
  const rawSpeakingWeight =
    typeof animation.getSpeakingWeight === 'function' ? animation.getSpeakingWeight() : 0;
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
    workerInspecting;
  const isCalmIdle =
    // Đang đứng cạnh màn ảo thì không đổi tư thế; thở, chớp mắt, liếc vẫn chạy.
    !director.memory().signals.screen &&
    !isLocomotionOrDangle &&
    !isGesturePlaying &&
    thinkingWeight <= 0.01 &&
    listeningWeight <= 0.01 &&
    speakingWeight <= 0.01 &&
    !workerInspecting &&
    !isAudioActive &&
    !proceduralLipSyncActive &&
    !faceTrackingActive &&
    !emotionLayer.isActive() &&
    bargeInTimer <= 0 &&
    isWindowVisible &&
    demoteLevel !== 'freeze' &&
    demoteLevel !== 'preempted';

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
    applyAliveBoneOffset(vrm, bone, aliveSample.boneOffsets[bone], effectiveBreathScale);
  }

  // 2. Lắc lư nhẹ cột sống khi đứng yên (không đè lên xoay/nghiêng lúc đi, chạy hoặc bị xách)
  if (!isLocomotionOrDangle) {
    applyAliveBoneOffset(vrm, 'spine', aliveSample.boneOffsets.spine, aliveScale);
  }

  // 3. Lắc lư đầu/cổ tần thấp & nghiêng đầu suy nghĩ (nhường cho face tracking và clip đầu)
  if (!faceTrackingActive && !isHeadDrivenByClip()) {
    for (const bone of ALIVE_HEAD_BONES) {
      applyAliveBoneOffset(vrm, bone, aliveSample.boneOffsets[bone], aliveScale);
    }
    if (thinkingWeight > 0) {
      const head = vrm.humanoid?.getNormalizedBoneNode('head');
      if (head) {
        head.rotation.z += 0.1 * thinkingWeight;
        head.rotation.x += 0.04 * thinkingWeight;
        head.rotation.y += -0.03 * thinkingWeight;
      }
    }
  }

  // 4. KA6: Đổi tư thế đứng rời rạc (tương quan dọc chuỗi + dịch ngang hông) & bù phản ngược cổ
  for (const bone of IDLE_LIFE_BONES) {
    applyAliveBoneOffset(vrm, bone, lifeSample.boneOffsets[bone], aliveScale);
  }
  if (!isLocomotionOrDangle && Math.abs(lifeSample.hipsOffsetX) > 1e-8) {
    const hipsNode = vrm.humanoid?.getNormalizedBoneNode('hips');
    if (hipsNode?.position) {
      hipsNode.position.x += lifeSample.hipsOffsetX * aliveScale;
    }
  }


  // 6. KA18: Cử chỉ tay & vai theo nhịp lời nói (cộng lên KA6, tự tắt trên hồ sơ Pi/clip toàn thân/dangle)
  const speechSample = speechGestureLayer.update(safeDelta, {
    isSpeaking: speakingWeight > 0.01 || isAudioActive || proceduralLipSyncActive,
    isTalkClipActive: speakingWeight > 0.01,
    isDangling: dangleActive || currentState === 'dangle',
    isLocomotion:
      currentState === 'walk' || currentState === 'run' || currentState === 'jump',
    activeGestureKey: activeGesture,
    isInspecting: workerInspecting,
    maskedBones: aliveLayer.getMaskedBones(),
  });
  for (const bone of SPEECH_GESTURE_BONES) {
    applyAliveBoneOffset(vrm, bone, speechSample.boneOffsets[bone], aliveScale * director.amplitude());
  }

  // 7. K241 (KA5 Bước 2): Hành vi hội thoại bám lượt lời & che độ trễ (mắt 60% / đầu 40%, clip nghĩ >= 2 s, chớp qua K212)
  const clipAux = animation.getActiveAuxChannelsSample?.() ?? null;
  const gestureOwnsLookAt = Boolean(animation.isGestureActive?.() && clipAux?.clipOwnsLookAt);
  const headForAngle = vrm.humanoid?.getNormalizedBoneNode('head');
  const clipHeadAngleDeg = headForAngle
    ? (Math.hypot(headForAngle.rotation.x, headForAngle.rotation.y) * 180) / Math.PI
    : 0;
  const behaviorSample = conversationalBehavior.update(safeDelta, {
    clipOwnsHeadOrLookAt: faceTrackingActive || gestureOwnsLookAt,
    clipHeadAngleDeg,
    hasEyeGaze: hasEyeGaze(vrm),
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
    const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
    const neckNode = vrm.humanoid?.getNormalizedBoneNode('neck');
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

function resetLipSyncWeights() {
  currentLipSyncWeights.aa = 0;
  currentLipSyncWeights.ih = 0;
  currentLipSyncWeights.ou = 0;
  currentLipSyncWeights.ee = 0;
  currentLipSyncWeights.oh = 0;
}

function updateBlink(delta: number) {
  if (!autoBlinkEnabled || faceTrackingActive || !vrm?.expressionManager) return;
  const em = vrm.expressionManager;
  const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
  const autoWeight = Math.max(naturalBlink.advance(safeDelta), gazeController.lidWeight(vrm));
  currentAutoBlinkWeight = autoWeight;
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
  if (!vrm) return;
  const clipSample = animation.getActiveAuxChannelsSample?.() ?? null;
  // Clip vừa hết còn một khung nữa để trả hướng nhìn; sau đó chỉ còn phần giữ mặt, không đụng `lookAt`.
  const clipOwnsFrame = Boolean(clipSample) || wasClipAuxActive;
  if (!clipOwnsFrame && !faceAfterglow.isActive()) return;

  if (vrm.lookAt?.target && !wasClipAuxActive) {
    savedLookAtTarget = vrm.lookAt.target as THREE.Object3D;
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
    hasExpression: (name) => Boolean(vrm?.expressionManager?.getExpression?.(name)),
    speakingWeight: animation.getSpeakingWeight?.() ?? 0,
    mood: mood.lingering(),
    autoBlinkWeight: !faceTrackingActive && autoBlinkEnabled ? currentAutoBlinkWeight : 0,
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
    softSmile: Boolean(vrm.expressionManager?.getExpression?.('smile_soft')),
    speaking: (animation.getSpeakingWeight?.() ?? 0) > 0.01,
  });

  const target = clipOwnsFrame ? vrm : { expressionManager: vrm.expressionManager };
  applyVrmaChannelsToVrm(target as never, blended, lookAtDecision);
  lastAppliedBlinkWeight = blended.weights.blink ?? 0;
  if (lookAtDecision.mode === 'clip' && vrm.lookAt?.applier) {
    vrm.lookAt.applier.applyYawPitch(lookAtDecision.yawDeg, lookAtDecision.pitchDeg);
  }

  wasClipAuxActive = Boolean(clipSample);
  lastClipExprKeys = [...new Set([...Object.keys(clipSample?.expressions ?? {}), ...held])];
}

/** Mày, miệng cười lệch và vi biểu cảm, ghi sau cùng trên các biểu cảm tách riêng. */
function updateFaceLife(delta: number) {
  if (!vrm) return;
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
    vrm.expressionManager,
  );
  holdBackClashing(vrm.expressionManager, mood.lingering());
  // Đang nghe, nghĩ, chờ xác nhận thì mặt tâm trạng nhường; lớp này ghi sau mọi lớp mặt khác.
  const signals = director.memory().signals;
  const talking = signals.speaking || isAudioActive || proceduralLipSyncActive;
  stateFaceYield.update(
    delta,
    !talking && !faceTrackingActive && Boolean(signals.thinking || signals.listening || signals.pending),
    vrm?.expressionManager,
    talking ? 0 : (lastBehaviorSample?.browRaise ?? 0),
  );
}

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

function updateSpringLookAt(delta: number) {
  if (!vrm?.lookAt?.applier) return;
  const clipAux = animation.getActiveAuxChannelsSample?.() ?? null;
  const clipOwnsEyes = Boolean(animation.isGestureActive?.() && clipAux?.clipOwnsLookAt);
  const safeDelta = Number.isFinite(delta) && delta > 0 ? delta : 0;
  const clipDrivesHead = isHeadDrivenByClip();
  const behaviorDrivesTurn =
    !faceTrackingActive &&
    Boolean(lastBehaviorSample && lastBehaviorSample.authorityWeight > 0.01) &&
    conversationalBehavior.isActiveTurn();
  const eyes = stepAvatarGaze(gazeController, vrm, safeDelta, {
    faceTracking: faceTrackingActive,
    clipDrivesHead,
    behaviorDrivesTurn,
    externalTarget: hasExternalLookAtTarget,
    clipOwnsEyes,
    targetYaw,
    targetPitch,
    sample: lastBehaviorSample,
    headBusy: workerInspecting || Boolean(animation.isGestureActive?.()),
  });
  if (clipOwnsEyes) return;
  currentYaw = eyes.yawDeg;
  currentPitch = eyes.pitchDeg;
  if (eyes.blink) naturalBlink.requestContextualBlink(0);

  // Đang nghe, chờ xác nhận thì mắt không liếc chơi đi chỗ khác.
  const { listening, pending } = director.memory().signals;
  const glance = listening || pending ? 0 : faceLife.glanceDeg();
  const finalYaw = clipDrivesHead ? currentYaw : currentYaw + saccadeYaw + glance;
  const finalPitch = clipDrivesHead ? currentPitch : currentPitch + saccadePitch;
  vrm.lookAt.applier.applyYawPitch(finalYaw, finalPitch);
}

function updateAudioLipSync(delta: number) {
  if (bargeInTimer > 0 || !vrm?.expressionManager) return;
  const em = vrm.expressionManager;

  const epochNowSec = ((performance.timeOrigin || 0) + performance.now()) / 1000;
  const currentAudioTime = epochNowSec + audioClockOffset;
  const phonemeViseme = timelineQueue.currentViseme(
    currentAudioTime,
    DEFAULT_VISEME_ANTICIPATION_MS,
  );

  if (hasIncomingRms) {
    isAudioActive = true;
    const values: number[] = new Array(BAND_EXPRESSIONS.length);
    for (let band = 0; band < BAND_EXPRESSIONS.length; band++) {
      // Bridge đã áp BAND_SENSITIVITY và bộ lọc attack/decay trước khi gửi AUDIO_RMS;
      // không nhân BAND_SENSITIVITY lần thứ hai.
      values[band] = Math.max(0, Math.min(smoothedBandRMS[band], 1.0));
    }

    applyPhonemeVisemeToBands(values, BAND_EXPRESSIONS, phonemeViseme);
    if (incomingOpening !== null) limitMouthOpening(values, incomingOpening);

    for (let band = 0; band < BAND_EXPRESSIONS.length; band++) {
      const expr = BAND_EXPRESSIONS[band] as LipSyncExpressionName;
      currentLipSyncWeights[expr] = values[band];
      em.setValue(expr, values[band]);
    }
  } else if (phonemeViseme !== null) {
    isAudioActive = true;
    for (const expr of BAND_EXPRESSIONS) {
      const v = phonemeViseme === 'nil' ? 0 : expr === phonemeViseme ? 0.85 : 0;
      currentLipSyncWeights[expr as LipSyncExpressionName] = v;
      em.setValue(expr, v);
    }
  } else if (proceduralLipSyncActive) {
    isAudioActive = true;
    proceduralLipTime += delta;
    const speed = 8;
    const jaw = Math.max(
      0,
      Math.sin(proceduralLipTime * speed) * 0.5 +
        Math.sin(proceduralLipTime * speed * 1.7 + 0.5) * 0.25 +
        Math.sin(proceduralLipTime * speed * 0.6 + 1.2) * 0.15
    );
    const vowelPhase = (proceduralLipTime * speed * 0.5) % 4;
    currentLipSyncWeights.aa = jaw * 0.8;
    currentLipSyncWeights.ih = vowelPhase > 1 && vowelPhase < 2 ? jaw * 0.3 : 0;
    currentLipSyncWeights.ou = vowelPhase > 2 && vowelPhase < 3 ? jaw * 0.4 : 0;
    currentLipSyncWeights.ee = vowelPhase > 3 ? jaw * 0.3 : 0;
    currentLipSyncWeights.oh = 0;
    em.setValue('aa', currentLipSyncWeights.aa);
    em.setValue('ih', currentLipSyncWeights.ih);
    em.setValue('ou', currentLipSyncWeights.ou);
    em.setValue('ee', currentLipSyncWeights.ee);
  } else if (isAudioActive) {
    isAudioActive = false;
    for (const expr of BAND_EXPRESSIONS) {
      currentLipSyncWeights[expr as LipSyncExpressionName] = 0;
      em.setValue(expr, 0);
    }
  }
}

function updateEmotions(delta: number) {
  keepFaceWithGesture(mood, emotionLayer, animation.getActiveGesture?.());
  mood.update(delta);
  emotionLayer.update(delta, vrm?.expressionManager ?? null, {
    paused: faceTrackingActive,
    speaking: isAudioActive || proceduralLipSyncActive,
  });
}

function updateBargeIn(delta: number) {
  if (bargeInTimer <= 0 || !vrm?.expressionManager) return;
  bargeInTimer -= delta;
  const em = vrm.expressionManager;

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

// ─────────────────────────────────────────────────────────────────────────────
// 6. Interactive Screen Bounds Calculation
// ─────────────────────────────────────────────────────────────────────────────

export function computeScreenBounds(): ScreenBoundsRect | null {
  if (!vrm?.scene) return null;
  avatarRoot.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(vrm.scene);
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
    const px = (corner.x * 0.5 + 0.5) * viewportWidth;
    const py = (-corner.y * 0.5 + 0.5) * viewportHeight;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }

  const clampedMinX = Math.max(minX, 0);
  const clampedMinY = Math.max(minY, 0);
  const clampedMaxX = Math.min(maxX, viewportWidth);
  const clampedMaxY = Math.min(maxY, viewportHeight);
  if (clampedMaxX <= clampedMinX || clampedMaxY <= clampedMinY) return null;

  return {
    x: Math.round(clampedMinX),
    y: Math.round(clampedMinY),
    width: Math.round(clampedMaxX - clampedMinX),
    height: Math.round(clampedMaxY - clampedMinY),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Master Render Loop & Adaptive Throttle
// ─────────────────────────────────────────────────────────────────────────────

const motionGate = createAvatarMotionGate();

function renderLoop(now: number) {
  if (!isRunningRenderLoop || isDisposed) return;
  animFrameId = requestAnimationFrame(renderLoop);

  // Level 0: Freeze
  if (demoteLevel === 'freeze' || demoteLevel === 'preempted') return;

  // Adaptive throttle
  const isAvatarIdle =
    !dangleActive &&
    !scruff.busy() &&
    !isAudioActive &&
    !hasIncomingRms &&
    !proceduralLipSyncActive &&
    !rimState.isTransitioning() &&
    !stateLightController.isTransitioning() &&
    !faceTrackingActive &&
    (!workerLocomotionActive || workerLocomotion.snapshot().state === 'idle') &&
    animation.getState() === 'idle' &&
    animation.getMotionWeight() <= 0.01 &&
    (typeof animation.getThinkingWeight !== 'function' || animation.getThinkingWeight() <= 0.01) &&
    (typeof animation.getListeningWeight !== 'function' || animation.getListeningWeight() <= 0.01) &&
    (typeof animation.getSpeakingWeight !== 'function' || animation.getSpeakingWeight() <= 0.01) &&
    !(animation.isGestureActive?.()) &&
    !isHeadDrivenByClip() &&
    !outfitChange &&
    // Đang múa tay thì không phải đứng yên: hạ còn 30 hình/giây là tay đi gấp đôi mỗi hình.
    !animation.getActiveGesture?.() &&
    !adaptiveFraming.isTransitioning() &&
    facingCurrent === facingTarget &&
    !motionGate.moving;

  const profileFrameInterval = computeTargetFrameIntervalMs(activeRenderProfile.maxFps);
  const baseThrottleInterval = demoteLevel === 'rest'
    ? REST_FRAME_INTERVAL_MS
    : isEcoMode
      ? ECO_FRAME_INTERVAL_MS
      : !isWindowVisible
        ? HIDDEN_FRAME_INTERVAL_MS
        : isAvatarIdle && profileFrameInterval <= 0
          ? ECO_FRAME_INTERVAL_MS
          : 0;
  const throttleInterval = Math.max(baseThrottleInterval, profileFrameInterval);

  if (!renderFramePacer.shouldRun(now, throttleInterval)) {
    return;
  }

  const frameStart = performance.now();
  const rawDelta = clock.getDelta();
  const delta = Math.min(rawDelta, 0.1);

  // U33: Tích phân locomotion bước cố định 120 Hz ngay trong worker (đồng bộ 1:1 với animation)
  if (workerLocomotionActive && !dangleActive) {
    const stepped = locomotionStepper.advance(delta);
    animation.setLocomotionAlpha?.(stepped.alpha);
    const snap = stepped.latest;
    avatarScreenX = stepped.interpolated.x;
    avatarScreenY = stepped.interpolated.y;
    applyScreenPosition();
    if (!workerInspecting) {
      facingTarget = snap.state === 'walk' || snap.state === 'run' ? snap.facing * MAX_TURN : 0;
    }
    emitScreenPosition(snap, stepped.interpolated, now);
  }

  // Khi bị xách, góc thân do con lắc (avatarScruff) đặt; lúc khác trả về thẳng.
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

  // ── Unified 6-Step Humanoid Pose Execution Order ──
  if (vrm) {
    // Step 1: Rest pose reset (spine, chest, upperChest, shoulders, neck, head) before clip evaluation
    scruff.restore();
    resetUpperBodyRestPose(vrm);

    // Step 2: Base pose evaluation (retargeted clip + procedural fallback + FootPlantIK)
    animation.setIdleMood?.(director.idleMood());
    animation.update(vrm, delta);

    // Step 3: Locomotion upper-body procedural layer (motionWeight > 0; clip wins on spine)
    updateLocomotionUpperBody(vrm);

    // Step 4: Idle procedural layer (procedural spine breathing only when not clip-driven + head sway)
    updateIdle(delta);

    // Step 5: Facial blend shapes, eye saccades, spring look-at, micro-expressions, lip-sync
    updateBlink(delta);
    updateAudioLipSync(delta);
    updateEyeSaccades(delta);
    updateSpringLookAt(delta);
    const move = director.frame(delta);
    if (move) workerLocomotion.moveTo(move.x, move.y, { run: move.run });
    applySkyGlance(vrm, director.skyPitch(), director.skyRoll());
    updateEmotions(delta);
    updateBargeIn(delta);
    applyVrmaAuxChannels(delta);
    updateFaceLife(delta);
    updateScruff(delta);
    // Mí hạ theo hướng nhìn không tính là đang nhắm.
    blinkTracker.sample(lastAppliedBlinkWeight <= gazeController.lidWeight(vrm) ? 0 : lastAppliedBlinkWeight, delta * 1000);
    rimState.update(vrm.expressionManager, delta);
    stateLightController.update(
      avatarLights,
      avatarLightRig,
      rimState.getState(),
      delta,
      lastRenderDurationMs
    );

    // Cổ tay, cẳng tay không vượt giới hạn người sau mọi lớp cộng thêm.
    limitHumanoidArms(vrm);
    hairBlow.update(vrm, animation.getActiveGesture?.(), animation.getActiveAuxChannelsSample?.()?.expressions.ou, delta);
    butterfly.update(scene!, vrm, animation.getActiveGesture?.(), animation.getActiveAuxChannelsSample?.()?.expressions.ih, delta);

    // Step 6: VRM secondary animation / spring bone physics (K212 dt thật, không reset khi đổi clip)
    const nextClipVer = animation.getClipChangeVersion?.() ?? 0;
    if (nextClipVer !== lastClipChangeVersion) {
      lastClipChangeVersion = nextClipVer;
      springDtStepper.notifyClipChanged();
    }
    if (Number.isFinite(delta)) {
      const springStep = springDtStepper.sanitizeRealDt(delta);
      const maxPhysicsSubsteps = Math.max(1, Math.min(2, activeRenderProfile.maxPhysicsSubsteps));
      // Làm tròn, không làm tròn lên: dt thật dao động quanh 1/60 s, làm tròn lên thì ~nửa số khung chạy
      // hai nửa bước, nửa kia một bước. Lò xo three-vrm cộng quán tính mỗi bước (không nhân dt) nên đổi số
      // bước qua lại làm đuôi tóc, vạt áo rung ở tần số khung hình. Chỉ chia khi khung dài gấp đôi.
      const physicsSteps = Math.min(
        maxPhysicsSubsteps,
        Math.max(1, Math.round(springStep.dtS / (1 / 60)))
      );
      const physicsDelta = springStep.dtS / physicsSteps;
      for (let step = 0; step < physicsSteps; step += 1) {
        vrm.update(physicsDelta);
      }
    }
    updateOutfitChange(delta);
  }

  updateContactShadow(trackGround(delta));
  // Hồ sơ có trần riêng (Pi) vẽ theo trần đó, khỏi đo.
  if (profileFrameInterval <= 0) motionGate.sample(vrm, delta);
  weatherFx?.update(delta, { vrm, sky: director.sky(), lifted: scruff.busy(), scale: avatarScale, ground: groundPatch?.visibility ?? 0 });
  syncAdaptiveFraming(delta, now);

  // Step 7: Offscreen WebGL render
  if (renderer) {
    if (fxaaComposer) {
      fxaaComposer.render();
    } else {
      renderer.render(scene, camera);
    }
  }

  const frameDuration = performance.now() - frameStart;
  lastRenderDurationMs = frameDuration;
  telemetryFrames++;
  telemetryFrameTimeSum += frameDuration;

  // Throttled Screen Bounds emission (every 100ms; skipped when profile disables boundsPolling)
  if (activeRenderProfile.boundsPolling && now - lastBoundsCheckTime >= 100) {
    lastBoundsCheckTime = now;
    const currentBounds = computeScreenBounds();
    if (currentBounds) {
      const hasChanged =
        !lastEmittedBounds ||
        Math.abs(currentBounds.x - lastEmittedBounds.x) > 2 ||
        Math.abs(currentBounds.y - lastEmittedBounds.y) > 2 ||
        Math.abs(currentBounds.width - lastEmittedBounds.width) > 2 ||
        Math.abs(currentBounds.height - lastEmittedBounds.height) > 2;

      if (hasChanged) {
        lastEmittedBounds = currentBounds;
        workerScope.postMessage({
          type: 'BOUNDS_UPDATED',
          bounds: currentBounds,
        });
      }
    }
  }

  // FPS Telemetry emission (1 Hz)
  if (now - telemetryLastEmit >= 1000) {
    const elapsedSec = (now - telemetryLastEmit) / 1000;
    const currentFps = Math.round(telemetryFrames / elapsedSec);
    const avgFrameTimeMs = telemetryFrames > 0 ? telemetryFrameTimeSum / telemetryFrames : 0;
    const drawCalls =
      (renderer as unknown as { info?: { render?: { calls: number } } })?.info?.render?.calls ?? 0;

    workerScope.postMessage({
      type: 'FPS_METRICS',
      currentFps,
      drawCalls,
      frameTimeMs: Math.round(avgFrameTimeMs * 100) / 100,
      blink: blinkTracker.snapshot(),
      cameraFraming: adaptiveFraming.getSnapshot(),
      conversational: conversationalBehavior.getSnapshot(),
    });

    telemetryLastEmit = now;
    telemetryFrames = 0;
    telemetryFrameTimeSum = 0;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Model Loading & Deep Disposal
// ─────────────────────────────────────────────────────────────────────────────

/** Bộ động tác đã tính cho từng tệp nhân vật: tính một lần mất hơn 1 giây, mặc lại bộ cũ thì dùng luôn. */
const clipSets = new Map<string, Awaited<ReturnType<typeof loadMixamoAnimationSet>>>();
let shownModelPath = '';
/** Ảnh bề mặt của nhân vật đang đứng trên màn, cho bộ đồ kế tiếp dùng lại. */
let shownImages: Promise<SharedImages> = Promise.resolve(new Map());

/** Bộ mặc định: thử clip ưu tiên ngoài git trước (Tripo). */
async function defaultClipsFor(target: VRM, modelPath: string) {
  const known = clipSets.get(modelPath);
  if (known) return known;
  const loaded = await loadMixamoAnimationSet(
    target,
    DEFAULT_FULL_AVATAR_CLIP_PATHS,
    undefined,
    getPreferredClipPaths({ hasFingerBones: modelHasFingerBones(target) }) as Partial<Record<AvatarClipState, string>>,
  );
  // Còn clip nạp hỏng thì lần sau thử lại.
  if (Object.keys(loaded.failures).length === 0) clipSets.set(modelPath, loaded);
  return loaded;
}

interface OutfitChange {
  readonly incoming: VRM;
  readonly scan: OutfitScan;
  readonly done: () => void;
}
let outfitChange: OutfitChange | null = null;
/** Vòng quét đang có trong cảnh, kể cả lúc còn chuẩn bị. */
let outfitScan: OutfitScan | null = null;

/** Mặc xong thì khoe: vui, nhún nhảy, xem tay áo. Lần lượt để không lặp. */
const OUTFIT_REACTIONS: readonly GestureName[] = ['happy', 'fidget_sway', 'fidget_check_hand', 'hands_on_hips'];
let outfitsWorn = 0;

/** Dọn nhân vật vừa nạp. Mỗi `yield` là chỗ nghỉ được: đang đổi đồ thì cho vẽ một khung rồi mới làm tiếp. */
function* prepareSteps(loadedVRM: VRM, gltfScene: THREE.Object3D): Generator<void> {
  VRMUtils.removeUnnecessaryVertices(gltfScene);
  yield;
  VRMUtils.combineSkeletons(gltfScene);
  VRMUtils.rotateVRM0(loadedVRM);
  // Hộp bao của mesh gắn xương tính một lần nên lệch khi đầu cử động: cận cảnh bị mất mắt.
  const skins: SkinnedPart[] = [];
  loadedVRM.scene.traverse?.((o) => {
    o.frustumCulled = false;
    if ((o as unknown as SkinnedPart).isSkinnedMesh) skins.push(o as unknown as SkinnedPart);
  });
  if (loadedVRM.lookAt) {
    loadedVRM.lookAt.target = undefined;
  }
  // Lần vẽ đầu three duyệt từng đỉnh theo xương để có hình cầu bao, chỉ để xếp thứ tự vẽ: trên Pi một khung mất
  // 110 ms. Hình cầu của lưới lúc nghỉ là đủ.
  for (const skin of skins) {
    yield;
    skin.geometry.computeBoundingSphere();
    skin.boundingSphere = skin.geometry.boundingSphere?.clone() ?? null;
  }
}

interface SkinnedPart {
  readonly isSkinnedMesh?: boolean;
  readonly geometry: { computeBoundingSphere(): void; boundingSphere: { clone(): unknown } | null };
  boundingSphere: unknown;
}

function announceModel() {
  workerScope.postMessage({ type: 'READY', format: 'vrm', hasClips: false });
  workerScope.postMessage({ type: 'MODEL_LOADED', format: 'vrm', hasClips: false });
}

/** Đang có nhân vật trên màn và đang vẽ: đổi bằng vòng quét. Còn lại thì thay thẳng. */
function canScanOutfit(modelPath: string): boolean {
  return modelPath !== shownModelPath && Boolean(vrm && typeof renderer?.compileAsync === 'function') && isRunningRenderLoop && isWindowVisible
    && (demoteLevel === 'normal' || demoteLevel === 'eco') && !dangleActive && !scruff.busy() && !outfitChange;
}

/**
 * Đổi đồ có hoạt cảnh: chuẩn bị nhân vật mới trong lúc nhân vật cũ vẫn cử động (chia nhỏ việc nặng, mỗi khung
 * một ít), rồi mới quét. Trả về khi bộ mới đã thay hẳn.
 */
async function changeOutfit(incoming: VRM, gltf: { scene: THREE.Object3D }, modelPath: string): Promise<void> {
  const gltfScene = gltf.scene;
  const active = renderer as THREE.WebGLRenderer;
  // Cúi nhìn tay áo trong lúc bộ mới được chuẩn bị, để người vừa vuốt thấy nhân vật đáp lại ngay.
  director.gesture('fix_sleeve', 'idle');
  const steps = prepareSteps(incoming, gltfScene);
  while (!steps.next().done) await nextFrame();
  await nextFrame();
  incoming.scene.visible = false;
  avatarRoot.add(incoming.scene);
  applySpringRadiusScale(incoming, avatarScale);
  anchorFaceHairToHead(incoming);
  applyAvatarTexturePolicy(incoming.scene, active, activeRenderProfile);
  const worn = await shownImages;
  const images = await shareImages(gltf, worn);
  const onGpu = new Set(worn.values());
  for (const texture of texturesOf(incoming.scene)) {
    if (!onGpu.has(texture.source)) await nextFrame();
    if (isDisposed) {
      deepDispose(incoming.scene);
      return;
    }
    active.initTexture(texture);
    onGpu.add(texture.source);
  }
  const scan = outfitScan = createOutfitScan(avatarRoot, OUTFIT_SCAN_STYLES[outfitsWorn % OUTFIT_SCAN_STYLES.length]);
  active.localClippingEnabled = true;
  await active.compileAsync(incoming.scene, camera, scene);
  await setClipping(incoming.scene, scan.keepNew);
  await active.compileAsync(incoming.scene, camera, scene);
  await active.compileAsync(scan.group, camera, scene);
  // Lần vẽ đầu mới đẩy lưới lên GPU: cho vẽ từng mảnh một, còn đang bị cắt sạch nên chưa ai thấy.
  const hidden: THREE.Object3D[] = [];
  incoming.scene.traverse((part) => { if ((part as THREE.Mesh).isMesh && part.visible) hidden.push(part); });
  for (const part of hidden) part.visible = false;
  incoming.scene.visible = true;
  if (vrm) mirrorPose(vrm, incoming);
  incoming.update(0);
  for (const part of hidden) {
    part.visible = true;
    // Hộp bao three chỉ tính một lần cho mỗi mảnh; để tới lượt đo vùng bấm thì dồn hết vào một khung.
    if (activeRenderProfile?.boundsPolling) (part as THREE.Object3D & { computeBoundingBox?: () => void }).computeBoundingBox?.();
    await nextFrame();
  }
  const clips = await defaultClipsFor(incoming, modelPath);
  await nextFrame();
  const armRest = computeAvatarArmRestPose(incoming);
  await nextFrame();
  if (isDisposed || !vrm) {
    scan.dispose();
    deepDispose(incoming.scene);
    return;
  }
  await setClipping(vrm.scene, scan.keepOld, nextFrame);
  // Cửa sổ bị che hay mất ảnh giữa chừng thì vòng vẽ dừng: hết giờ vẫn đổi xong, không treo lượt nạp sau.
  await new Promise<void>((done) => {
    outfitChange = { incoming, scan, done };
    setTimeout(done, OUTFIT_SCAN_SECONDS * 1000 + 1500);
  });

  const old = vrm as VRM | null;
  outfitChange = null;
  vrm = incoming;
  shownModelPath = modelPath;
  shownImages = Promise.resolve(images);
  animation.setArmRestPose?.(armRest);
  for (const [state, clip] of Object.entries(clips.clips)) {
    if (clip) animation.registerClip(state as AvatarClipState, clip);
  }
  director.setCharacter(modelPath);
  applyLightRig(lightRigForModel(gltfScene));
  applyScreenPosition();
  if (old) avatarRoot.remove(old.scene);
  await nextFrame();
  scan.dispose();
  outfitScan = null;
  await setClipping(incoming.scene, null, nextFrame);
  if (old) deepDispose(old.scene);
  announceModel();
  director.gesture(OUTFIT_REACTIONS[outfitsWorn % OUTFIT_REACTIONS.length], 'idle');
  outfitsWorn += 1;
}

/** Nhân vật mới bám theo nhân vật cũ trong lúc quét. */
function updateOutfitChange(delta: number) {
  if (!outfitChange || !vrm) return;
  const { incoming, scan, done } = outfitChange;
  mirrorPose(vrm, incoming);
  incoming.update(delta);
  if (scan.update(delta)) done();
}

async function loadVRMModel(modelPath: string): Promise<void> {
  const loader = new GLTFLoader();
  loader.register(
    (parser) =>
      new VRMLoaderPlugin(parser, {
        autoUpdateHumanBones: true,
      })
  );

  return new Promise((resolve, reject) => {
    loader.load(
      modelPath,
      (gltf) => {
        const loadedVRM = gltf.userData.vrm as VRM;
        if (!loadedVRM) {
          const err = new Error('GLTF missing VRM payload');
          reject(err);
          return;
        }

        // KA24: Nếu DISPOSE đến trong lúc nạp VRM đang chờ mạng, giải phóng ngay và bỏ qua gắn vào scene.
        if (isDisposed) {
          deepDispose(loadedVRM.scene);
          resolve();
          return;
        }

        if (canScanOutfit(modelPath)) {
          changeOutfit(loadedVRM, gltf, modelPath).then(resolve, (error: unknown) => {
            // Chuẩn bị hỏng giữa chừng: bỏ bộ mới, nhân vật cũ vẫn trên màn.
            avatarRoot.remove(loadedVRM.scene);
            deepDispose(loadedVRM.scene);
            outfitScan?.dispose();
            outfitScan = null;
            if (vrm) void setClipping(vrm.scene, null);
            reject(error instanceof Error ? error : new Error(String(error)));
          });
          return;
        }

        if (vrm) {
          deepDispose(vrm.scene);
          avatarRoot.remove(vrm.scene);
          vrm = null;
        }
        // Không reset cảm xúc, tâm trạng và trạng thái nghe/nói: đổi trang phục phải giữ nguyên.

        Array.from(prepareSteps(loadedVRM, gltf.scene));
        naturalBlink.reset();
        blinkTracker.reset();
        currentAutoBlinkWeight = 0;
        lastAutoBlinkWeight = 0;
        lastAppliedBlinkWeight = 0;
        springDtStepper.resetClockForNewModel();
        lastClipChangeVersion = animation.getClipChangeVersion?.() ?? 0;
        wasClipAuxActive = false;
        lastClipExprKeys = [];
        faceAfterglow.reset();
        savedLookAtTarget = null;

        avatarRoot.add(loadedVRM.scene);
        vrm = loadedVRM;
        shownModelPath = modelPath;
        animation.setArmRestPose?.(computeAvatarArmRestPose(loadedVRM));
        aliveLayer.reset();
        idleLifeLayer.reset();
        speechGestureLayer.reset();
        director.setCharacter(modelPath);
        lastBehaviorSample = null;
        lastThinkingPoseActive = false;
        hasExternalLookAtTarget = false;
        aliveElapsed = 0;
        applyLightRig(lightRigForModel(gltf.scene));
        applyAvatarTexturePolicy(loadedVRM.scene, renderer, activeRenderProfile);
        shownImages = shareImages(gltf).catch(() => new Map());
        applyScreenPosition();
        // Tóc mái và các lọn trước mặt tính spring theo đầu, để không bị hất qua mắt khi bị kéo (xem vrmHairAnchor.ts).
        anchorFaceHairToHead(loadedVRM);

        announceModel();
        resolve();
      },
      (progressEvent) => {
        if (progressEvent.total > 0) {
          const pct = Math.round((progressEvent.loaded / progressEvent.total) * 100);
          workerScope.postMessage({ type: 'LOAD_PROGRESS', progress: pct });
        }
      },
      (err) => {
        // Không postMessage ERROR ở đây: caller (`case 'INIT'` hoặc `case 'LOAD_MODEL'`)
        // đã bắt rejection và gửi đúng 1 thông điệp ERROR. Gửi 2 lần sẽ khiến ERROR thứ 2
        // từ chối nhầm promise fallback `Liva.vrm` trên main thread (K190).
        const detail = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to load VRM: ${detail}`));
      }
    );
  });
}

export function deepDispose(root: THREE.Object3D) {
  root.traverse((object) => {
    const obj = object as THREE.Object3D & {
      geometry?: { dispose: () => void };
      material?: THREE.Material | THREE.Material[];
      skeleton?: { dispose: () => void };
    };
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        // MToon giữ texture trong uniforms, `Object.values(m)` không thấy.
        const uniforms = (m as { uniforms?: Record<string, { value?: unknown }> }).uniforms;
        [...Object.values(m), ...Object.values(uniforms ?? {}).map((u) => u?.value)].forEach((val) => {
          if (
            val &&
            typeof val === 'object' &&
            'isTexture' in val &&
            typeof (val as { dispose?: () => void }).dispose === 'function'
          ) {
            (val as { dispose: () => void }).dispose();
          }
        });
        m.dispose();
      });
    }
    if (obj.skeleton) obj.skeleton.dispose();
  });
}

function disposeAll() {
  if (isDisposed) return;
  isDisposed = true;
  isRunningRenderLoop = false;
  if (animFrameId !== null) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
  if (vrm) {
    deepDispose(vrm.scene);
    avatarRoot.remove(vrm.scene);
    vrm = null;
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
  rimState.reset();
  stateLightController.reset(avatarLights);
  cupCoolRimEnabled = false;
  syncCupCoolRimLights();
  adaptiveFraming.setMode('full');
  camera.fov = DEFAULT_AVATAR_CAMERA_FOV_DEG;
  lastAppliedFramingKey = '';
  lastEmittedFramingStateKey = '';
  lastEmittedFramingTime = 0;
  workerLocomotion.reset();
  locomotionStepper.snapTo(workerLocomotion.snapshot());
  workerLocomotionActive = false;
  workerInspecting = false;
  lastEmittedScreenPos = null;
  lastScreenPosEmitTime = 0;
  naturalBlink.reset();
  currentAutoBlinkWeight = 0;
  lastAutoBlinkWeight = 0;
  springDtStepper.resetClockForNewModel();
  lastClipChangeVersion = 0;
  wasClipAuxActive = false;
  lastClipExprKeys = [];
  faceAfterglow.reset();
  savedLookAtTarget = null;
  if (contactShadowMesh) {
    scene.remove(contactShadowMesh);
    contactShadowMesh.geometry.dispose();
    const mat = contactShadowMesh.material as THREE.MeshBasicMaterial;
    mat.map?.dispose();
    mat.dispose();
    contactShadowMesh = null;
    contactShadowMaterial = null;
  }
  setGround(null);
  weatherFx?.dispose();
  weatherFx = null;
  butterfly.dispose();
  groundScreenY = null;
  groundedAnkleOffsetY = null;
  shadowTrackedVrm = null;
  if (fxaaComposer) {
    fxaaComposer.dispose();
    fxaaComposer = null;
  }
  if (renderer) {
    renderer.dispose();
    // KA24: Đẩy sạch hàng đợi lệnh glDelete* sang tiến trình GPU trước khi ép mất ngữ cảnh WebGL.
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
  timelineQueue.reset();
  activeRenderProfile = DEFAULT_AVATAR_RENDER_PROFILE;
  renderFramePacer.reset();
  workerScope.close();
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. Inbound Message Router
// ─────────────────────────────────────────────────────────────────────────────

workerScope.onmessage = async (e: MessageEvent<AvatarWorkerInbound>) => {
  const msg = e.data;
  if (!msg) return;

  switch (msg.type) {
    case 'INIT': {
      try {
        isDisposed = false;
        const {
          canvas,
          width,
          height,
          dpr,
          modelPath,
          renderProfile,
          desktopStateLighting,
          cameraFraming,
          cupCoolRim,
          speechGesturesEnabled,
          reducedMotion,
        } = msg;
        activeRenderProfile = renderProfile ?? DEFAULT_AVATAR_RENDER_PROFILE;
        userReducedMotion = reducedMotion === true;
        weatherFx?.dispose();
        weatherFx = createAvatarWeatherFx(scene, {
          budget: weatherBudget(activeRenderProfile.profile, globalThis.navigator?.hardwareConcurrency),
          calm: reducedMotion === true,
        });
        adaptiveFraming.setMode(cameraFraming ?? 'full');
        cupCoolRimEnabled = cupCoolRim === true;
        stateLightController.setEnabled(
          resolveDesktopStateLightingEnabled({
            profile: activeRenderProfile.profile,
            explicit: desktopStateLighting === true,
          }),
          avatarLights
        );
        speechGestureLayer.setEnabled(
          resolveSpeechGesturesEnabled({
            profile: activeRenderProfile.profile,
            explicit: speechGesturesEnabled,
            search: '',
          })
        );
        viewportWidth = width;
        viewportHeight = height;
        devicePixelRatio = dpr;

        renderer = new THREE.WebGLRenderer({
          canvas: canvas as unknown as HTMLCanvasElement,
          alpha: true,
          antialias: activeRenderProfile.antialias,
        });
        // Tiến trình đồ hoạ của hệ điều hành chết thì ảnh `ImageBitmap` của model mất theo; three chỉ
        // dựng lại ngữ cảnh nên nhân vật thành bóng đen. Ẩn đi và báo main thread nạp lại model.
        canvas.addEventListener?.('webglcontextlost', () => {
          if (!isDisposed) workerScope.postMessage({ type: 'GRAPHICS_LOST' });
        });
        canvas.addEventListener?.('webglcontextrestored', () => {
          // Chưa có model vẫn phải báo: ảnh của lượt nạp đang chạy có thể đã mất.
          if (isDisposed) return;
          if (vrm) vrm.scene.visible = false;
          workerScope.postMessage({ type: 'GRAPHICS_RESET' });
        });
        renderer.setClearColor(0x000000, 0);
        renderer.setPixelRatio(devicePixelRatio);
        (renderer.setSize as (w: number, h: number, updateStyle?: boolean) => void)(
          viewportWidth,
          viewportHeight,
          false
        );
        (renderer as unknown as Record<string, unknown>).outputColorSpace = (
          THREE as unknown as { SRGBColorSpace: string }
        ).SRGBColorSpace;
        renderer.toneMapping = AVATAR_TONE_MAPPING;
        fxaaComposer?.dispose();
        fxaaComposer = createAvatarFxaaComposer(
          activeRenderProfile.fxaa === true,
          renderer,
          scene,
          camera,
          viewportWidth,
          viewportHeight,
          devicePixelRatio
        );

        camera.aspect = viewportWidth / viewportHeight;
        applyCameraProjection();

        ensureLighting();
        syncCupCoolRimLights();
        if (activeRenderProfile.contactShadow) {
          ensureContactShadow();
        }
        applyScreenPosition();
        if (adaptiveFraming.getMode() === 'bust') {
          syncAdaptiveFraming(0, performance.now(), true);
        } else {
          emitCameraFramingSnapshot(adaptiveFraming.getSnapshot(), performance.now(), true);
        }

        if (modelPath) {
          await loadVRMModel(modelPath);
        } else {
          workerScope.postMessage({ type: 'READY', format: 'vrm', hasClips: false });
        }

        if (isDisposed) break;

        // Start render loop
        isRunningRenderLoop = true;
        renderFramePacer.reset();
        const startNow = performance.now();
        telemetryLastEmit = startNow;
        renderLoop(startNow);
      } catch (err) {
        workerScope.postMessage({
          type: 'ERROR',
          message: `Worker INIT failed: ${err instanceof Error ? err.message : String(err)}`,
          stack: err instanceof Error ? err.stack : undefined,
        });
      }
      break;
    }

    case 'LOAD_MODEL': {
      try {
        await loadVRMModel(msg.modelPath);
      } catch (err) {
        if (vrm) vrm.scene.visible = true;
        workerScope.postMessage({
          type: 'ERROR',
          message: `LOAD_MODEL failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case 'LOAD_ANIMATIONS': {
      if (!vrm) {
        workerScope.postMessage({
          type: 'ANIMATIONS_LOADED',
          loaded: [],
          failures: { idle: 'VRM model not loaded yet' },
        });
        break;
      }
      try {
        const result = msg.paths
          ? await loadMixamoAnimationSet(vrm, msg.paths)
          : await defaultClipsFor(vrm, shownModelPath);
        const loadedKeys = Object.keys(result.clips) as AvatarClipState[];
        loadedKeys.forEach((key) => {
          const clip = result.clips[key];
          if (clip) {
            animation.registerClip(key, clip);
          }
        });
        workerScope.postMessage({
          type: 'ANIMATIONS_LOADED',
          loaded: loadedKeys,
          failures: result.failures,
        });
      } catch (animErr) {
        workerScope.postMessage({
          type: 'ANIMATIONS_LOADED',
          loaded: [],
          failures: {
            idle: animErr instanceof Error ? animErr.message : String(animErr),
          },
        });
      }
      break;
    }

    case 'RESIZE': {
      const { width, height, dpr } = msg;
      if (width <= 0 || height <= 0) return;
      viewportWidth = width;
      viewportHeight = height;
      devicePixelRatio = dpr;
      camera.aspect = width / height;
      applyCameraProjection();
      if (renderer) {
        renderer.setPixelRatio(dpr);
        (renderer.setSize as (w: number, h: number, updateStyle?: boolean) => void)(
          width,
          height,
          false
        );
        fxaaComposer?.resize(width, height, dpr);
      }
      applyScreenPosition();
      break;
    }

    case 'VISIBILITY_CHANGE': {
      isWindowVisible = msg.visible;
      break;
    }

    case 'SET_ECO_MODE': {
      isEcoMode = msg.eco;
      if (msg.demoteLevel) demoteLevel = msg.demoteLevel;
      break;
    }

    case 'SET_FOOT_PLANT': {
      (globalThis as unknown as Record<string, unknown>).LIVA_FOOT_PLANT = msg.enabled;
      break;
    }

    case 'SET_LOCOMOTION': {
      animation.setState(msg.state);
      if (typeof msg.motionWeight === 'number') {
        animation.setMotionWeight(msg.motionWeight);
      }
      break;
    }

    case 'LOCOMOTION_MOVE_TO': {
      workerLocomotionActive = true;
      const move = director.move({ x: msg.x, y: msg.y, run: msg.run, reason: msg.reason!, byUser: msg.byUser });
      if (move) workerLocomotion.moveTo(move.x, move.y, { run: move.run });
      break;
    }

    case 'LOCOMOTION_TELEPORT': {
      workerLocomotionActive = true;
      workerLocomotion.teleport(msg.x, msg.y);
      const snap = workerLocomotion.snapshot();
      locomotionStepper.snapTo(snap);
      avatarScreenX = snap.x;
      avatarScreenY = snap.y;
      applyScreenPosition();
      emitScreenPosition(snap, { x: snap.x, y: snap.y }, performance.now(), true);
      break;
    }

    case 'LOCOMOTION_JUMP': {
      workerLocomotionActive = true;
      if (mood.resolveGesture('jump')) workerLocomotion.jump();
      break;
    }

    case 'LOCOMOTION_STOP': {
      workerLocomotionActive = true;
      workerLocomotion.stop();
      const snap = workerLocomotion.snapshot();
      locomotionStepper.snapTo(snap);
      animation.updateLocomotionStep?.(0, 0, snap.airborne, FIXED_STEP_SECONDS);
      emitScreenPosition(snap, { x: snap.x, y: snap.y }, performance.now(), true);
      break;
    }

    case 'SET_SCREEN_POS':
    case 'SET_SCREEN_POSITION': {
      avatarScreenX = Math.min(Math.max(msg.nx, 0), 1);
      avatarScreenY = Math.min(Math.max(msg.ny, 0), 1);
      if (!workerLocomotionActive) {
        workerLocomotion.teleport(avatarScreenX, avatarScreenY);
        locomotionStepper.snapTo(workerLocomotion.snapshot());
      }
      applyScreenPosition();
      break;
    }

    case 'SET_SCALE': {
      avatarScale = Math.min(Math.max(msg.scale, 0.05), 4);
      applyScreenPosition();
      break;
    }

    case 'SET_ROAM_RANGE': {
      workerLocomotion.setRangeX(msg.range);
      break;
    }

    case 'SET_GROUND': {
      director.signals({ weather: msg.weather });
      setGround(msg.weather);
      workerLocomotion.setFloor(msg.weather ? GROUND_FLOOR_Y : 1);
      break;
    }

    case 'SET_FACING': {
      facingTarget = msg.turned ? msg.direction * MAX_TURN : 0;
      break;
    }

    case 'LOOK_AT': {
      targetYaw = msg.yaw;
      targetPitch = msg.pitch;
      hasExternalLookAtTarget = Math.abs(msg.yaw) > 0.01 || Math.abs(msg.pitch) > 0.01;
      break;
    }

    case 'SET_OFF_AXIS_PARALLAX': {
      activeOffAxisParallax = msg.payload?.active ? msg.payload : null;
      applyCameraProjection();
      break;
    }

    case 'SET_CAMERA_FRAMING': {
      adaptiveFraming.setMode(msg.mode);
      if (typeof msg.coolRim === 'boolean') {
        cupCoolRimEnabled = msg.coolRim;
        syncCupCoolRimLights();
      }
      if (adaptiveFraming.getMode() === 'bust') {
        syncAdaptiveFraming(0, performance.now(), true);
      } else {
        camera.fov = DEFAULT_AVATAR_CAMERA_FOV_DEG;
        applyCameraProjection();
        emitCameraFramingSnapshot(adaptiveFraming.getSnapshot(), performance.now(), true);
      }
      break;
    }

    case 'LOOK_AT_SCREEN_POINT': {
      director.pointer(msg.nx, msg.ny);
      const offsetX = msg.windowOffset?.x ?? 0;
      const offsetY = msg.windowOffset?.y ?? 0;
      const targetX = msg.windowOffset ? msg.nx - offsetX : Math.min(Math.max(msg.nx, 0), 1);
      const targetY = msg.windowOffset ? msg.ny - offsetY : Math.min(Math.max(msg.ny, 0), 1);
      const dx = targetX - avatarScreenX;
      const dy = targetY - avatarScreenY;
      const dir: 1 | -1 = dx >= 0 ? 1 : -1;
      facingTarget = dir * MAX_TURN;
      targetYaw = Math.round(Math.min(Math.max(dx * 90, -45), 45) * 1000) / 1000;
      targetPitch = Math.round(Math.min(Math.max(dy * 70, -35), 35) * 1000) / 1000;
      break;
    }

    case 'SET_DANGLE': {
      director.signals({ dragging: msg.active });
      dangleActive = msg.active;
      scruff.set(msg.active, msg.pointer);
      if (msg.active) {
        if (workerLocomotionActive) {
          workerLocomotion.stop();
          locomotionStepper.snapTo(workerLocomotion.snapshot());
        }
        animation.setMotionWeight(1);
        animation.setState('dangle');
      } else if (!scruff.airborne()) {
        endDangleState();
      }
      break;
    }

    case 'USER_TYPING': {
      director.typed();
      break;
    }

    case 'SET_THINKING': {
      director.signals({ thinking: msg.active });
      conversationalBehavior.setThinking(msg.active);
      if (msg.active) {
        hasExternalLookAtTarget = false;
      } else if (lastThinkingPoseActive) {
        lastThinkingPoseActive = false;
        animation.setThinking(false);
      } else {
        animation.setThinking(false);
      }
      if (msg.active && !faceTrackingActive) {
        targetYaw = 0;
        targetPitch = 0;
      }
      break;
    }

    case 'SET_LISTENING': {
      director.signals({ listening: msg.active });
      conversationalBehavior.setListening(msg.active);
      animation.setListening?.(msg.active);
      if (msg.active) {
        hasExternalLookAtTarget = false;
      }
      break;
    }

    case 'SET_SPEAKING': {
      director.signals({ speaking: msg.active });
      conversationalBehavior.setSpeaking(msg.active);
      animation.setSpeaking?.(msg.active);
      speechGestureLayer.notifySpeakingState(msg.active);
      if (msg.active) {
        hasExternalLookAtTarget = false;
      }
      break;
    }

    case 'SET_SPEECH_TEXT': {
      speechGestureLayer.notifySpeechText(msg.text, msg.durationMs, msg.clause);
      break;
    }

    case 'SET_SPEECH_GESTURES_ENABLED': {
      speechGestureLayer.setEnabled(msg.enabled);
      break;
    }

    case 'NOTIFY_USER_SPEECH_PAUSE': {
      conversationalBehavior.notifyUserSpeechPause(msg.pauseDurationMs);
      break;
    }

    case 'NOTIFY_SPEECH_SEGMENT_BOUNDARY': {
      conversationalBehavior.notifySpeechSegmentBoundary(msg.pauseDurationMs);
      break;
    }

    case 'NOTIFY_TURN_YIELD': {
      conversationalBehavior.notifyTurnYield();
      break;
    }

    case 'SET_CONTACT_PRESET': {
      manualContactPreset = msg.preset;
      aliveLayer.setContactPreset(msg.preset);
      break;
    }

    case 'SET_SCREEN': {
      director.signals({ screen: msg.open });
      break;
    }

    case 'SET_PENDING': {
      director.signals({ pending: msg.active });
      conversationalBehavior.setPending(msg.active);
      break;
    }

    case 'USER_TEXT': {
      director.userText(msg.text);
      break;
    }

    case 'PLAY_GESTURE': {
      director.gesture(msg.name, msg.source);
      break;
    }

    case 'SET_INSPECTING': {
      workerInspecting = msg.active;
      animation.setInspecting(msg.active);
      break;
    }

    case 'SET_EXPRESSION': {
      const holdS = msg.holdMs === undefined ? undefined : msg.holdMs / 1000;
      director.expression(msg.emotion, msg.intensity, holdS);
      break;
    }

    case 'SET_RIM_STATE': {
      rimState.setState(msg.state);
      break;
    }

    case 'SET_SACCADES_ENABLED': {
      saccadesEnabled = msg.enabled;
      if (!msg.enabled) {
        saccadeYaw = 0;
        saccadePitch = 0;
        saccadePhase = 'drift';
        saccadeTimer = 0;
      }
      break;
    }

    case 'TRIGGER_SACCADE': {
      saccadeTimer = 0;
      nextSaccadeInterval = randomSaccadeInterval();
      saccadePhase = 'jump';
      saccadePhaseTimer = 0;
      saccadeStartX = saccadeYaw;
      saccadeStartY = saccadePitch;
      if (msg.targetYaw !== undefined && msg.targetPitch !== undefined) {
        saccadeTargetX = Math.max(
          -MAX_SACCADE_AMPLITUDE_DEG,
          Math.min(MAX_SACCADE_AMPLITUDE_DEG, msg.targetYaw)
        );
        saccadeTargetY = Math.max(
          -MAX_SACCADE_AMPLITUDE_DEG,
          Math.min(MAX_SACCADE_AMPLITUDE_DEG, msg.targetPitch)
        );
      } else {
        const disp = randomSaccadeDisplacement(MAX_SACCADE_AMPLITUDE_DEG);
        saccadeTargetX = disp.yaw;
        saccadeTargetY = disp.pitch;
      }
      break;
    }

    case 'UPDATE_EXPRESSIONS': {
      if (!vrm?.expressionManager) break;
      const em = vrm.expressionManager;
      const expressions = msg.expressions;
      const smooth = 0.3;

      if (expressions.happy > 0.15) {
        const current = em.getValue('happy') ?? 0;
        em.setValue('happy', lerp(current, expressions.happy, smooth));
      } else {
        em.setValue('happy', lerp(em.getValue('happy') ?? 0, 0, smooth));
      }

      if (expressions.surprised > 0.2) {
        const current = em.getValue('surprised') ?? 0;
        em.setValue('surprised', lerp(current, expressions.surprised, smooth));
      } else {
        em.setValue('surprised', lerp(em.getValue('surprised') ?? 0, 0, smooth));
      }

      if (expressions.angry > 0.2) {
        const current = em.getValue('angry') ?? 0;
        em.setValue('angry', lerp(current, expressions.angry, smooth));
      } else {
        em.setValue('angry', lerp(em.getValue('angry') ?? 0, 0, smooth));
      }

      if (faceTrackingActive) {
        em.setValue('blink', expressions.blink);
      }

      if (expressions.mouthOpen > 0.1) {
        em.setValue('aa', expressions.mouthOpen * 0.8);
      } else {
        em.setValue('aa', lerp(em.getValue('aa') ?? 0, 0, smooth));
      }
      break;
    }

    case 'SET_FACE_TRACKING_ACTIVE': {
      faceTrackingActive = msg.active;
      if (msg.active) {
        currentAutoBlinkWeight = 0;
        lastAutoBlinkWeight = 0;
      } else {
        autoBlinkEnabled = true;
        naturalBlink.reset();
        if (vrm?.expressionManager) {
          const em = vrm.expressionManager;
          em.setValue('happy', 0);
          em.setValue('surprised', 0);
          em.setValue('angry', 0);
          em.setValue('aa', 0);
        }
        targetYaw = 0;
        targetPitch = 0;
      }
      break;
    }

    case 'START_AUTO_BLINK': {
      autoBlinkEnabled = true;
      naturalBlink.reset();
      currentAutoBlinkWeight = 0;
      lastAutoBlinkWeight = 0;
      break;
    }

    case 'START_LIP_SYNC': {
      if (proceduralLipSyncActive) break;
      proceduralLipSyncActive = true;
      proceduralLipTime = 0;
      break;
    }

    case 'STOP_LIP_SYNC': {
      proceduralLipSyncActive = false;
      proceduralLipTime = 0;
      if (!hasIncomingRms) {
        isAudioActive = false;
        resetLipSyncWeights();
      }
      if (vrm?.expressionManager) {
        const em = vrm.expressionManager;
        em.setValue('aa', 0);
        em.setValue('ih', 0);
        em.setValue('ou', 0);
        em.setValue('ee', 0);
      }
      break;
    }

    case 'ON_BARGE_IN': {
      proceduralLipSyncActive = false;
      timelineQueue.reset();
      speechGestureLayer.flush();
      hasIncomingRms = false;
      isAudioActive = false;
      smoothedBandRMS.fill(0);
      resetLipSyncWeights();
      bargeInTimer = BARGE_IN_DURATION_S;
      conversationalBehavior.onBargeIn();
      lastThinkingPoseActive = false;
      animation.setThinking(false);
      hasExternalLookAtTarget = false;
      targetYaw = 0;
      targetPitch = 0;
      if (vrm?.expressionManager) {
        vrm.expressionManager.setValue('surprised', 0.45);
        for (const expr of BAND_EXPRESSIONS) {
          vrm.expressionManager.setValue(expr, 0);
        }
      }
      break;
    }

    case 'TRIGGER_MOTION': {
      // Phản ứng ngắn rồi tự tắt; không đè lên cảm xúc SET_EXPRESSION còn đang giữ.
      const reaction = director.stance() === 'normal'
        ? mood.pickReaction()
        : { expression: 'relaxed' as const, intensity: 0.2 };
      emotionLayer.pulse(reaction.expression, reaction.intensity, TRIGGER_MOTION_HOLD_S);
      break;
    }

    case 'START_RENDER_LOOP': {
      if (!isRunningRenderLoop && !isDisposed) {
        isRunningRenderLoop = true;
        renderFramePacer.reset();
        renderLoop(performance.now());
      }
      break;
    }

    case 'STOP_RENDER_LOOP': {
      isRunningRenderLoop = false;
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
      break;
    }

    case 'SYNC_CLOCK': {
      audioClockOffset = msg.clockOffset;
      break;
    }

    case 'SCHEDULE_CHUNK': {
      timelineQueue.noteChunkScheduled(msg.startTimeSec, msg.durationSec);
      break;
    }

    case 'SET_VISEME_TIMELINE': {
      timelineQueue.setPending(msg.cues);
      speechGestureLayer.notifyVisemeTimeline(msg.cues);
      break;
    }

    case 'AUDIO_RMS': {
      hasIncomingRms = true;
      incomingOpening = typeof msg.opening === 'number' && Number.isFinite(msg.opening) ? msg.opening : null;
      let peakRms = 0;
      for (let i = 0; i < 5 && i < msg.bands.length; i++) {
        const raw = msg.bands[i];
        const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(raw, 1.0)) : 0;
        smoothedBandRMS[i] = clamped;
        if (clamped > peakRms) peakRms = clamped;
      }
      if (peakRms > 0) {
        speechGestureLayer.notifyAudioEnergy(peakRms);
      }
      break;
    }

    case 'STOP_AUDIO_LIP_SYNC': {
      hasIncomingRms = false;
      smoothedBandRMS.fill(0);
      speechGestureLayer.notifySpeakingState(false);
      if (!proceduralLipSyncActive) {
        isAudioActive = false;
        resetLipSyncWeights();
      }
      if (vrm?.expressionManager) {
        for (const expr of BAND_EXPRESSIONS) {
          vrm.expressionManager.setValue(expr, 0);
        }
      }
      break;
    }

    case 'FLUSH': {
      // FLUSH chỉ xoá hàng đợi viseme và đưa 5 band khẩu hình về 0 — KHÔNG kích giật mình barge-in.
      timelineQueue.reset();
      speechGestureLayer.flush();
      hasIncomingRms = false;
      smoothedBandRMS.fill(0);
      if (!proceduralLipSyncActive) {
        isAudioActive = false;
        resetLipSyncWeights();
      }
      if (vrm?.expressionManager) {
        for (const expr of BAND_EXPRESSIONS) {
          vrm.expressionManager.setValue(expr, 0);
        }
      }
      break;
    }

    case 'DISPOSE': {
      disposeAll();
      break;
    }
  }
};
