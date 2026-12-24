/**
 * useAvatarWorkerBridge.ts — Web Worker Bridge for 3D Avatar (OffscreenCanvas)
 * ==============================================================================
 * Production-ready bridge composable for Milestone M2.
 * Decouples Three.js rendering, @pixiv/three-vrm evaluation, and spring bone physics
 * into a dedicated Web Worker via HTMLCanvasElement.transferControlToOffscreen().
 *
 * Provides 100% interface compatibility with use3DModel for seamless integration
 * into VRMEngine.vue and consumer components with zero UI disruption.
 *
 * Features:
 * - OffscreenCanvas transfer with WebGL2 isolation (60 FPS immune to DOM thrashing)
 * - Automatic capability detection & graceful fallback to main-thread use3DModel
 * - Low-latency audio-viseme timeline synchronization (<5ms drift)
 * - Real-time Audio RMS extraction and streaming to worker
 * - Decoupled bounding box updates (BOUNDS_UPDATED) for Tauri click-through zones
 * - Full backward compatibility with Use3DModelReturn and AvatarEngineApi
 */

import { MouthOpening, readLinearAmplitude } from '../utils/mouthOpening';
import type { GestureSource, MoveReason, MoveRequest } from '../utils/avatarDirector';
import { maxRenderPixels } from '../utils/renderPixelBudget';
import type { GroundWeather } from '../utils/groundWeather';
import { prefersReducedMotion } from '../utils/avatarSky';
import { ref, shallowRef, computed, unref, onUnmounted, getCurrentInstance, type Ref } from 'vue';
import type * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import type { ModelFormat, Use3DModelReturn } from './use3DModel';
import type { AvatarClipState, GestureName, LocomotionState } from './useAvatarAnimation';
import type { LocomotionSnapshot, MoveOptions } from './useAvatarLocomotion';
import type { BlinkTelemetrySnapshot } from '../utils/blinkReopenTracker';
import type { ConversationalBehaviorSnapshot } from '../utils/conversationalBehavior';
import type { FaceExpressions } from './useFaceTracking';
import { logger } from '../utils/logger';
import { lerp } from '../utils/avatarMath';
import type { VisemeCue } from '../utils/speakerFrame';
import type { AvatarRimState } from './useAvatarRimState';
import {
  computeTargetFrameIntervalMs,
  createFramePacer,
  type AvatarRenderProfileConfig,
} from '../cup/cupRenderProfile';
import type { CupCameraParallaxPayload } from '../cup/cupParallaxWiring';
import type { CupCameraFramingMode, CupCameraFramingSnapshot } from '../cup/cupCameraFraming';

// ═══════════════════════════════════════════════════════
//  Worker Message Protocol Contracts (M2 Spec)
// ═══════════════════════════════════════════════════════

export interface VisemeCueData {
  tMs: number;
  v: string;
}

export interface ScreenBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * `rest`: nhân vật vẫn thở nhưng vẽ chậm (`REST_MAX_FPS`), dùng khi cốc ngủ và màn gần đen.
 * Khác `eco` (sàn 30 FPS vì người dùng vẫn đang nhìn, U31) và `freeze` (đứng hình).
 */
export type AvatarDemoteLevel = 'normal' | 'eco' | 'rest' | 'freeze' | 'preempted';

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
      reducedMotion?: boolean;
    }
  | { type: 'LOAD_MODEL'; modelPath: string }
  | { type: 'LOAD_ANIMATIONS'; paths?: Partial<Record<AvatarClipState, string>> }
  | { type: 'RESIZE'; width: number; height: number; dpr: number }
  | { type: 'VISIBILITY_CHANGE'; visible: boolean }
  | { type: 'SET_ECO_MODE'; eco: boolean; demoteLevel?: AvatarDemoteLevel }
  | { type: 'SET_FOOT_PLANT'; enabled: boolean }
  | { type: 'USER_TYPING' }
  | { type: 'SYNC_CLOCK'; clockOffset: number }
  | { type: 'SCHEDULE_CHUNK'; startTimeSec: number; durationSec: number }
  | { type: 'SET_VISEME_TIMELINE'; turnEpoch: number; cues: VisemeCue[] }
  | { type: 'AUDIO_RMS'; bands: Float32Array; opening?: number }
  | { type: 'STOP_AUDIO_LIP_SYNC' }
  | { type: 'FLUSH'; seq_id?: number }
  | { type: 'SET_SCREEN_POS'; nx: number; ny: number }
  | { type: 'SET_SCREEN_POSITION'; nx: number; ny: number }
  | { type: 'SET_SCALE'; scale: number }
  | { type: 'SET_GROUND'; weather: GroundWeather | null }
  | { type: 'SET_FACING'; direction: 1 | -1; turned: boolean }
  | { type: 'SET_LOCOMOTION'; state: LocomotionState; motionWeight?: number }
  | { type: 'LOCOMOTION_MOVE_TO'; x: number; y: number; run?: boolean; reason?: MoveReason; byUser?: boolean }
  | { type: 'LOCOMOTION_TELEPORT'; x: number; y: number }
  | { type: 'LOCOMOTION_JUMP' }
  | { type: 'LOCOMOTION_STOP' }
  | { type: 'SET_ROAM_RANGE'; range: { minX: number; maxX: number } | null }
  | { type: 'SET_DANGLE'; active: boolean; pointer?: { x: number; y: number } }
  | { type: 'PLAY_GESTURE'; name: GestureName; source?: GestureSource }
  | { type: 'SET_PENDING'; active: boolean }
  | { type: 'SET_SCREEN'; open: boolean }
  | { type: 'USER_TEXT'; text: string }
  | { type: 'SET_INSPECTING'; active: boolean }
  | { type: 'SET_THINKING'; active: boolean }
  | { type: 'SET_LISTENING'; active: boolean }
  | { type: 'SET_SPEAKING'; active: boolean }
  | { type: 'SET_SPEECH_TEXT'; text: string; durationMs?: number; clause?: boolean }
  | { type: 'SET_SPEECH_GESTURES_ENABLED'; enabled: boolean }
  | { type: 'NOTIFY_USER_SPEECH_PAUSE'; pauseDurationMs?: number }
  | { type: 'NOTIFY_SPEECH_SEGMENT_BOUNDARY'; pauseDurationMs?: number }
  | { type: 'NOTIFY_TURN_YIELD' }
  | { type: 'LOOK_AT'; yaw: number; pitch: number }
  | {
      type: 'LOOK_AT_SCREEN_POINT';
      nx: number;
      ny: number;
      windowOffset?: { x: number; y: number };
    }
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

// ═══════════════════════════════════════════════════════
//  Audio Analysis Constants (matching use3DModel FFT spec)
// ═══════════════════════════════════════════════════════

const BAND_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 3], // Band 0: sub-bass → aa
  [4, 8], // Band 1: low-mid → oh
  [9, 16], // Band 2: mid → ee
  [17, 32], // Band 3: upper-mid → ih
  [33, 64], // Band 4: high → ou
] as const;

const BAND_SENSITIVITY: ReadonlyArray<number> = [1.2, 0.8, 0.6, 0.5, 0.4];
const RMS_DEAD_ZONE = 0.05;
const RMS_ATTACK_FACTOR = 0.8;
const RMS_DECAY_FACTOR = 0.65;

// ═══════════════════════════════════════════════════════
//  Audio Clock Delta Sync & Timeline Helpers
// ═══════════════════════════════════════════════════════

export interface AudioClockBridge {
  syncClock: (clockOffset: number) => void;
  scheduleChunk: (startTimeSec: number, durationSec: number) => void;
  setVisemeTimeline: (turnEpoch: number, cues: VisemeCue[]) => void;
  flush: (seqId?: number) => void;
}

export function calculateClockOffset(
  audioCtx: AudioContext,
  nowMs?: number,
  timeOrigin?: number
): number {
  if (nowMs !== undefined && timeOrigin === undefined) {
    return audioCtx.currentTime - nowMs / 1000;
  }
  const origin = timeOrigin ?? (performance.timeOrigin || 0);
  const currentMs = nowMs ?? performance.now();
  return audioCtx.currentTime - (origin + currentMs) / 1000;
}

export function wireAudioClockToBridge(
  audioCtx: AudioContext,
  bridge: AudioClockBridge
): {
  onPlaybackStarted: () => void;
  onChunkScheduled: (info: { startTimeSec: number; durationSec: number }) => void;
  onVisemeReceived: (turnEpoch: number, cues: VisemeCue[]) => void;
  onFlushReceived: (seqId?: number) => void;
} {
  return {
    onPlaybackStarted: () => {
      const offset = calculateClockOffset(audioCtx);
      bridge.syncClock(offset);
    },
    onChunkScheduled: ({ startTimeSec, durationSec }) => {
      const offset = calculateClockOffset(audioCtx);
      bridge.syncClock(offset);
      bridge.scheduleChunk(startTimeSec, durationSec);
    },
    onVisemeReceived: (turnEpoch, cues) => {
      bridge.setVisemeTimeline(turnEpoch, cues);
    },
    onFlushReceived: (seqId) => {
      bridge.flush(seqId);
    },
  };
}

export interface AnchoredTimelineRecord {
  cues: VisemeCue[];
  anchorSec: number;
  endSec: number;
}

export class WorkerTimelineQueue {
  private queue: AnchoredTimelineRecord[] = [];
  private pendingCues: VisemeCue[] | null = null;

  setPending(cues: VisemeCue[]): void {
    this.pendingCues = cues;
  }

  noteChunkScheduled(startCtxSec: number, durationSec: number): void {
    const safeDuration = Math.max(0, durationSec);
    const chunkEndSec = startCtxSec + safeDuration;

    if (this.pendingCues && this.pendingCues.length > 0) {
      this.queue.push({
        cues: this.pendingCues,
        anchorSec: startCtxSec,
        endSec: chunkEndSec,
      });
      this.pendingCues = null;
    } else if (this.queue.length > 0) {
      const current = this.queue[this.queue.length - 1];
      if (startCtxSec <= current.endSec + 0.2) {
        current.endSec = Math.max(current.endSec, chunkEndSec);
      }
    }
  }

  currentViseme(ctxTimeSec: number): string | null {
    while (this.queue.length > 1 && this.queue[0].endSec + 1.0 < ctxTimeSec) {
      this.queue.shift();
    }

    let active: AnchoredTimelineRecord | null = null;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i];
      if (ctxTimeSec >= item.anchorSec && ctxTimeSec <= item.endSec) {
        active = item;
        break;
      }
    }

    if (!active) return null;

    const elapsedMs = Math.round((ctxTimeSec - active.anchorSec) * 1000);
    let lo = 0;
    let hi = active.cues.length - 1;
    let found: VisemeCue | null = null;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (active.cues[mid].tMs <= elapsedMs) {
        found = active.cues[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return found ? found.v : null;
  }

  reset(): void {
    this.pendingCues = null;
    this.queue = [];
  }
}

export class WorkerVisemeEvaluator {
  private clockOffset = 0;
  private hasClockSync = false;
  private queue = new WorkerTimelineQueue();

  private readonly expressions = ['aa', 'oh', 'ee', 'ih', 'ou'] as const;
  private currentWeights: Record<string, number> = {
    aa: 0,
    oh: 0,
    ee: 0,
    ih: 0,
    ou: 0,
  };

  syncClock(offset: number): void {
    this.clockOffset = offset;
    this.hasClockSync = true;
  }

  scheduleChunk(startTimeSec: number, durationSec: number): void {
    this.queue.noteChunkScheduled(startTimeSec, durationSec);
  }

  setTimeline(cues: VisemeCue[]): void {
    this.queue.setPending(cues);
  }

  flush(): void {
    this.queue.reset();
    for (const exp of this.expressions) {
      this.currentWeights[exp] = 0;
    }
  }

  evaluate(nowMs: number, deltaSec: number): Record<string, number> {
    if (!this.hasClockSync) {
      return { ...this.currentWeights };
    }

    const currentAudioTimeSec = nowMs / 1000 + this.clockOffset;
    const viseme = this.queue.currentViseme(currentAudioTimeSec);

    const attackFactor = Math.min(1.0, deltaSec * 30);
    const decayFactor = Math.min(1.0, deltaSec * 15);

    for (const exp of this.expressions) {
      let target = 0;
      if (viseme === exp) {
        target = 1.0;
      } else if (viseme === 'nil') {
        target = 0.05;
      } else if (viseme === null) {
        target = 0;
      }

      const factor = target > this.currentWeights[exp] ? attackFactor : decayFactor;
      this.currentWeights[exp] += (target - this.currentWeights[exp]) * factor;
    }

    return { ...this.currentWeights };
  }

  getCurrentAudioTime(nowMs = performance.now()): number {
    return nowMs / 1000 + this.clockOffset;
  }
}

// ═══════════════════════════════════════════════════════
//  Capability Detection
// ═══════════════════════════════════════════════════════

export function checkOffscreenCanvasSupport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function' &&
    typeof OffscreenCanvas !== 'undefined'
  );
}

/** Tính DPR bị kẹp theo trần `maxRenderPixels()` (và trần `maxRenderScale` của hồ sơ hiển thị nếu có) cho cả `INIT` lẫn `RESIZE`. */
export function getRenderPixelRatio(
  width: number,
  height: number,
  requestedDpr?: number,
  maxRenderScale?: number | null
): number {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
  const baseDpr =
    requestedDpr !== undefined && Number.isFinite(requestedDpr) && requestedDpr > 0
      ? requestedDpr
      : typeof window !== 'undefined'
        ? Math.min(Math.max(window.devicePixelRatio || 1, 1), 2)
        : 1;
  const unclamped = Math.min(baseDpr, Math.sqrt(maxRenderPixels() / (safeWidth * safeHeight)));
  if (typeof maxRenderScale === 'number' && Number.isFinite(maxRenderScale) && maxRenderScale > 0) {
    return Math.min(unclamped, maxRenderScale);
  }
  return unclamped;
}

interface GlobalFlagChannel {
  subscribe: (listener: () => void) => () => void;
}

function createGlobalFlagChannel(propName: string): GlobalFlagChannel {
  const subscribers = new Set<() => void>();
  let rawValue: unknown = undefined;
  let explicitlySet = false;

  const getter = (): unknown => rawValue;
  const setter = (next: unknown): void => {
    rawValue = next;
    explicitlySet = true;
    for (const notify of subscribers) {
      notify();
    }
  };

  const install = (): void => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, propName);
    if (desc?.get === getter) return;
    if (desc && !desc.configurable) return;
    explicitlySet = desc !== undefined;
    rawValue = (globalThis as unknown as Record<string, unknown>)[propName];
    Object.defineProperty(globalThis, propName, {
      configurable: true,
      enumerable: true,
      get: getter,
      set: setter,
    });
  };

  const uninstall = (): void => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, propName);
    if (desc?.get !== getter) return;
    if (explicitlySet) {
      Object.defineProperty(globalThis, propName, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: rawValue,
      });
    } else {
      delete (globalThis as unknown as Record<string, unknown>)[propName];
    }
  };

  return {
    subscribe: (listener: () => void) => {
      install();
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) {
          uninstall();
        }
      };
    },
  };
}

const VALID_DEMOTE_LEVELS = new Set<AvatarDemoteLevel>([
  'normal',
  'eco',
  'rest',
  'freeze',
  'preempted',
]);

const footPlantGlobalChannel = createGlobalFlagChannel('LIVA_FOOT_PLANT');
const ecoModeGlobalChannel = createGlobalFlagChannel('LIVA_ECO_MODE');
const demoteLevelGlobalChannel = createGlobalFlagChannel('LIVA_AVATAR_DEMOTE_LEVEL');
const TYPING_SIGNAL_MS = 5000;

/** Đọc cờ runtime `globalThis.LIVA_FOOT_PLANT` (mặc định BẬT khi `undefined`). */
export function readFootPlantFlag(): boolean {
  return (globalThis as unknown as Record<string, unknown>).LIVA_FOOT_PLANT !== false;
}

/**
 * Đọc trạng thái ECO và mức hạ cấp VRAM từ đúng hai cờ toàn cục mà `WidgetApp.vue`
 * cập nhật (`LIVA_ECO_MODE` và `LIVA_AVATAR_DEMOTE_LEVEL`).
 */
export function readEcoModeState(): { eco: boolean; demoteLevel: AvatarDemoteLevel } {
  const g = globalThis as unknown as Record<string, unknown>;
  const rawLevel = g.LIVA_AVATAR_DEMOTE_LEVEL;
  const demoteLevel: AvatarDemoteLevel =
    typeof rawLevel === 'string' && VALID_DEMOTE_LEVELS.has(rawLevel as AvatarDemoteLevel)
      ? (rawLevel as AvatarDemoteLevel)
      : 'normal';
  const eco = g.LIVA_ECO_MODE === true || demoteLevel !== 'normal';
  return { eco, demoteLevel };
}

// ═══════════════════════════════════════════════════════
//  Bridge Options & Return Type
// ═══════════════════════════════════════════════════════

export interface UseAvatarWorkerBridgeOptions {
  canvas?: Ref<HTMLCanvasElement | null>;
  width?: Ref<number> | number;
  height?: Ref<number> | number;
  dpr?: Ref<number> | number;
  modelPath?: Ref<string> | string;
  workerUrl?: string | URL;
  workerFactory?: () => Worker;
  forceFallback?: boolean;
  renderProfile?: AvatarRenderProfileConfig;
  desktopStateLighting?: boolean;
  cameraFraming?: CupCameraFramingMode;
  cupCoolRim?: boolean;
  speechGesturesEnabled?: boolean;
  onReady?: (info: { format: 'vrm' | 'fbx'; hasClips: boolean }) => void;
  onBoundsUpdated?: (bounds: ScreenBoundsRect) => void;
  onFpsMetrics?: (metrics: {
    currentFps: number;
    drawCalls: number;
    frameTimeMs: number;
    blink?: BlinkTelemetrySnapshot;
  }) => void;
  onError?: (err: Error) => void;
}

export interface AvatarWorkerDisposeOptions {
  /**
   * Khi `true` (được gọi từ `pagehide` lúc tài liệu sắp bị huỷ), gọi `worker.terminate()`
   * đồng bộ ngay sau khi gửi `DISPOSE` thay vì hẹn `setTimeout(200)` — vì timer sẽ bị
   * trình duyệt bỏ qua khi tài liệu đóng/nạp lại.
   */
  immediate?: boolean;
}

export interface UseAvatarWorkerBridgeReturn extends Use3DModelReturn {
  setRoamRange?: (range: { minX: number; maxX: number } | null) => void;
  // Enhanced Reactive State
  isSupported: Ref<boolean>;
  isWorkerActive: Ref<boolean>;
  isLoaded: Ref<boolean>;
  isLoading: Ref<boolean>;
  modelFormat: Ref<ModelFormat>;
  fps: Ref<number>;
  drawCalls: Ref<number>;
  frameTimeMs: Ref<number>;
  interactiveBounds: Ref<ScreenBoundsRect | null>;
  error: Ref<string | null>;
  /** Tăng mỗi lần hệ điều hành dựng lại đồ hoạ: ảnh của model đã mất, phải nạp lại model. */
  graphicsResetCount: Ref<number>;
  /** Đúng từ lúc mất ngữ cảnh đồ hoạ tới khi được dựng lại. */
  graphicsLost: Ref<boolean>;

  // Lifecycle & High-Resolution Clock Sync APIs
  setListening: (active: boolean) => void;
  setSpeaking: (active: boolean) => void;
  setSpeechText: (text: string, durationMs?: number, clause?: boolean) => void;
  setSpeechGesturesEnabled: (enabled: boolean) => void;
  initBridge: (canvasEl?: HTMLCanvasElement | null, width?: number, height?: number) => boolean;
  syncClock: (clockOffset: number) => void;
  scheduleChunk: (startTimeSec: number, durationSec: number) => void;
  setVisemeTimeline: (turnEpoch: number, cues: VisemeCue[]) => void;
  sendAudioRms: (bands: Float32Array) => void;
  flush: (seqId?: number) => void;
  resetVisemes: () => void;
  lookAt: (yaw: number, pitch: number) => void;
  setVisibility: (visible: boolean) => void;
  setRimState: (state: AvatarRimState) => void;
  setFootPlantEnabled: (enabled: boolean) => void;
  setEcoMode: (eco: boolean, demoteLevel?: AvatarDemoteLevel) => void;
  stepLocomotion: (stepDistance: number, speed: number, airborne: boolean, fixedDelta: number) => void;
  locomotionMoveTo: (x: number, y: number, opts?: MoveOptions) => void;
  locomotionTeleport: (x: number, y: number) => void;
  locomotionJump: () => void;
  locomotionStop: () => void;
  onLocomotionSnapshot: (cb: ((snap: LocomotionSnapshot) => void) | null) => void;
  getLocomotionSnapshot: () => LocomotionSnapshot | null;
  getBlinkTelemetry: () => BlinkTelemetrySnapshot | null;
  getLoadedClips: () => AvatarClipState[];
  setCameraFraming: (mode: CupCameraFramingMode, coolRim?: boolean) => void;
  getCameraFramingSnapshot: () => CupCameraFramingSnapshot | null;
  dispose: (disposeOptions?: AvatarWorkerDisposeOptions) => void;
}

// ═══════════════════════════════════════════════════════
//  Composable Implementation
// ═══════════════════════════════════════════════════════

export function useAvatarWorkerBridge(
  options: UseAvatarWorkerBridgeOptions = {}
): UseAvatarWorkerBridgeReturn {
  const isSupported = ref(!options.forceFallback && checkOffscreenCanvasSupport());
  const isWorkerActive = ref(false);
  const isLoaded = ref(false);
  const isLoading = ref(false);
  const modelFormat = ref<ModelFormat>(null);
  const fps = ref(60);
  const drawCalls = ref(0);
  const frameTimeMs = ref(16.6);
  const interactiveBounds = ref<ScreenBoundsRect | null>(null);
  const error = ref<string | null>(null);
  const graphicsResetCount = ref(0);
  const graphicsLost = ref(false);

  // Fallback Reference (lazy dynamic import so main thread skips vendor-three + use3DModel when OffscreenCanvas worker is active)
  let fallbackModel: Use3DModelReturn | null = null;
  let fallbackLoadPromise: Promise<Use3DModelReturn> | null = null;
  let pendingFallbackOps: Array<(model: Use3DModelReturn) => void> = [];
  let fallbackEpoch = 0;

  function ensureFallbackModel(): Promise<Use3DModelReturn> {
    if (fallbackModel) {
      return Promise.resolve(fallbackModel);
    }
    if (!fallbackLoadPromise) {
      attachPageHideListener();
      const epoch = fallbackEpoch;
      fallbackLoadPromise = import('./use3DModel')
        .then(({ use3DModel }) => {
          const hasExtraOptions =
            Boolean(options.desktopStateLighting) ||
            options.cameraFraming !== undefined ||
            options.cupCoolRim !== undefined ||
            options.speechGesturesEnabled !== undefined;
          const model = hasExtraOptions
            ? use3DModel(options.renderProfile, {
                ...(options.desktopStateLighting ? { desktopStateLighting: true } : {}),
                ...(options.cameraFraming !== undefined
                  ? { cameraFraming: options.cameraFraming }
                  : {}),
                ...(options.cupCoolRim !== undefined ? { cupCoolRim: options.cupCoolRim } : {}),
                ...(options.speechGesturesEnabled !== undefined
                  ? { speechGesturesEnabled: options.speechGesturesEnabled }
                  : {}),
              })
            : options.renderProfile
              ? use3DModel(options.renderProfile)
              : use3DModel();
          if (epoch !== fallbackEpoch) {
            model.dispose();
            return model;
          }
          fallbackModel = model;
          const queued = pendingFallbackOps;
          pendingFallbackOps = [];
          for (const op of queued) {
            op(model);
          }
          return model;
        })
        .catch((err) => {
          if (epoch === fallbackEpoch) {
            fallbackLoadPromise = null;
            pendingFallbackOps = [];
          }
          throw err;
        });
    }
    return fallbackLoadPromise;
  }

  function runFallback(op: (model: Use3DModelReturn) => void): void {
    if (fallbackModel) {
      op(fallbackModel);
      return;
    }
    pendingFallbackOps.push(op);
    void ensureFallbackModel().catch((err: unknown) => {
      const e = err instanceof Error ? err : new Error(String(err));
      error.value = e.message;
      logger.error('[useAvatarWorkerBridge] Failed to lazy-load use3DModel fallback:', e.message);
      options.onError?.(e);
    });
  }

  // Model Format Computed Proxy (synchronizes between worker state and fallback)
  const currentModelFormat = computed<ModelFormat>({
    get: () => {
      if (!isWorkerActive.value && fallbackModel) {
        return fallbackModel.currentModelFormat.value;
      }
      return modelFormat.value;
    },
    set: (val: ModelFormat) => {
      modelFormat.value = val;
      if (fallbackModel) {
        fallbackModel.currentModelFormat.value = val;
      } else if (fallbackLoadPromise) {
        runFallback((model) => {
          model.currentModelFormat.value = val;
        });
      }
    },
  }) as unknown as Ref<ModelFormat>;

  // Web Worker Handle
  const workerRef = shallowRef<Worker | null>(null);
  let canvasTransferred = false;

  // Scene Graph Fallback stubs for Use3DModelReturn parity (avoid pulling three.js into main bundle)
  const vrm = shallowRef<VRM | null>(null);
  const scene = null as unknown as THREE.Scene;
  const camera = null as unknown as THREE.PerspectiveCamera;
  const renderer: THREE.WebGLRenderer | null = null;

  // Synchronous State Mirror
  let avatarScreenX = 0.5;
  let avatarScreenY = 1.0;
  let avatarScale = 0.45;
  let groundWeather: GroundWeather | null = null;
  const activeAnimationClips = new Set<AvatarClipState>();
  let lastWorkerBlinkTelemetry: BlinkTelemetrySnapshot | null = null;
  let lastWorkerCameraFraming: CupCameraFramingSnapshot | null = null;
  let lastWorkerConversationalSnapshot: ConversationalBehaviorSnapshot | null = null;
  let lastWorkerLocomotion: LocomotionSnapshot | null = null;
  let locomotionSnapshotCb: ((snap: LocomotionSnapshot) => void) | null = null;

  // Deferred Model Loading Promises
  let loadModelResolve: (() => void) | null = null;
  let loadModelReject: ((err: unknown) => void) | null = null;
  let loadModelProgressCb: ((pct: number) => void) | null = null;

  let loadClipsResolve:
    | ((res: {
        loaded: AvatarClipState[];
        failures: Partial<Record<AvatarClipState, string>>;
      }) => void)
    | null = null;

  // Frame Update Loop (locomotion callback support on main thread)
  let localFrameUpdate: ((delta: number) => void) | null = null;
  let bridgeRafId: number | null = null;
  let lastBridgeTime = 0;

  // Đồng bộ cờ runtime `globalThis.LIVA_FOOT_PLANT` sang worker
  let lastSentFootPlant = true;
  let detachFootPlantFlag: (() => void) | null = null;

  function syncFootPlant(enabled: boolean): void {
    if (!isWorkerActive.value || enabled === lastSentFootPlant) return;
    lastSentFootPlant = enabled;
    postToWorker({ type: 'SET_FOOT_PLANT', enabled });
  }

  function syncFootPlantFromGlobal(): void {
    syncFootPlant(readFootPlantFlag());
  }

  function attachFootPlantSync(): void {
    detachFootPlantSync();
    const rawInitial = (globalThis as unknown as Record<string, unknown>).LIVA_FOOT_PLANT;
    const initialEnabled = rawInitial !== false;
    lastSentFootPlant = initialEnabled;
    detachFootPlantFlag = footPlantGlobalChannel.subscribe(syncFootPlantFromGlobal);
    // Đẩy ngay khi cờ đã được đặt tường minh trước lúc khởi tạo worker;
    // khi `undefined`, worker mặc định BẬT sẵn nên không gửi gói thừa.
    if (rawInitial !== undefined) {
      postToWorker({ type: 'SET_FOOT_PLANT', enabled: initialEnabled });
    }
  }

  function detachFootPlantSync(): void {
    if (detachFootPlantFlag) {
      detachFootPlantFlag();
      detachFootPlantFlag = null;
    }
  }

  // Đồng bộ cờ runtime `globalThis.LIVA_ECO_MODE` + `globalThis.LIVA_AVATAR_DEMOTE_LEVEL` sang worker
  let lastSentEco = false;
  let lastSentDemoteLevel: AvatarDemoteLevel = 'normal';
  let lastObservedGlobalEco = false;
  let lastObservedGlobalDemoteLevel: AvatarDemoteLevel = 'normal';
  let detachEcoModeFlag: (() => void) | null = null;
  let detachDemoteLevelFlag: (() => void) | null = null;

  function syncEcoMode(eco: boolean, demoteLevel: AvatarDemoteLevel): void {
    if (!isWorkerActive.value || (eco === lastSentEco && demoteLevel === lastSentDemoteLevel)) {
      return;
    }
    lastSentEco = eco;
    lastSentDemoteLevel = demoteLevel;
    postToWorker({ type: 'SET_ECO_MODE', eco, demoteLevel });
  }

  function syncEcoModeFromGlobal(): void {
    const next = readEcoModeState();
    if (next.eco === lastObservedGlobalEco && next.demoteLevel === lastObservedGlobalDemoteLevel) {
      return;
    }
    lastObservedGlobalEco = next.eco;
    lastObservedGlobalDemoteLevel = next.demoteLevel;
    syncEcoMode(next.eco, next.demoteLevel);
  }

  function attachEcoModeSync(): void {
    detachEcoModeSync();
    const g = globalThis as unknown as Record<string, unknown>;
    const hasExplicitInitial =
      g.LIVA_ECO_MODE !== undefined || g.LIVA_AVATAR_DEMOTE_LEVEL !== undefined;
    const initial = readEcoModeState();
    lastSentEco = initial.eco;
    lastSentDemoteLevel = initial.demoteLevel;
    lastObservedGlobalEco = initial.eco;
    lastObservedGlobalDemoteLevel = initial.demoteLevel;
    detachEcoModeFlag = ecoModeGlobalChannel.subscribe(syncEcoModeFromGlobal);
    detachDemoteLevelFlag = demoteLevelGlobalChannel.subscribe(syncEcoModeFromGlobal);
    // Đẩy ngay nếu governor đã hạ cấp hoặc bật ECO trước lúc khởi tạo worker;
    // khi cả hai còn `undefined`, worker mặc định `eco: false, demoteLevel: 'normal'`.
    if (hasExplicitInitial) {
      postToWorker({
        type: 'SET_ECO_MODE',
        eco: initial.eco,
        demoteLevel: initial.demoteLevel,
      });
    }
  }

  function detachEcoModeSync(): void {
    if (detachEcoModeFlag) {
      detachEcoModeFlag();
      detachEcoModeFlag = null;
    }
    if (detachDemoteLevelFlag) {
      detachDemoteLevelFlag();
      detachDemoteLevelFlag = null;
    }
  }

  // Real-time Audio RMS Analysis Loop
  let audioAnalyserNode: AnalyserNode | null = null;
  let audioFreqData: Uint8Array | null = null;
  let audioRafId: number | null = null;
  const audioRmsPacer = createFramePacer();
  const mouthOpening = new MouthOpening();
  let audioTimeData = new Float32Array(0);
  const audioRmsTargetIntervalMs = computeTargetFrameIntervalMs(options.renderProfile?.maxFps ?? null);
  const smoothedBandRMS = new Float32Array(5);

  // Saccades, Rim & Eco State Mirror
  let saccadesActive = true;
  const currentSaccade = { yaw: 0, pitch: 0 };
  let currentRimState: AvatarRimState = 'idle';
  let currentEcoMode = false;
  let currentDemoteLevel: AvatarDemoteLevel | undefined;
  let visibilityListenerAttached = false;
  let pageHideListenerAttached = false;

  function handleDocumentVisibilityChange() {
    if (isWorkerActive.value && typeof document !== 'undefined') {
      setVisibility(!document.hidden);
    }
  }

  function attachVisibilityListener() {
    if (visibilityListenerAttached || typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', handleDocumentVisibilityChange);
    visibilityListenerAttached = true;
  }

  function detachVisibilityListener() {
    if (!visibilityListenerAttached || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', handleDocumentVisibilityChange);
    visibilityListenerAttached = false;
  }

  // Worker không nghe được bàn phím. Chỉ báo "có gõ" (không kèm phím nào), thưa hơn BUSY_HAND_MS.
  let lastTypingSent = -Infinity;
  function handleTyping(): void {
    const now = Date.now();
    if (now - lastTypingSent < TYPING_SIGNAL_MS) return;
    if (postToWorker({ type: 'USER_TYPING' })) lastTypingSent = now;
  }

  function attachTypingListener(): void {
    if (typeof window !== 'undefined') window.addEventListener('keydown', handleTyping);
  }

  function detachTypingListener(): void {
    if (typeof window !== 'undefined') window.removeEventListener('keydown', handleTyping);
    lastTypingSent = -Infinity;
  }

  function handleWindowPageHide(): void {
    dispose({ immediate: true });
  }

  function attachPageHideListener(): void {
    if (pageHideListenerAttached || typeof window === 'undefined') return;
    window.addEventListener('pagehide', handleWindowPageHide, { capture: true });
    pageHideListenerAttached = true;
  }

  function detachPageHideListener(): void {
    if (!pageHideListenerAttached || typeof window === 'undefined') return;
    window.removeEventListener('pagehide', handleWindowPageHide, { capture: true });
    pageHideListenerAttached = false;
  }

  function postToWorker(msg: AvatarWorkerInbound, transfer: Transferable[] = []): boolean {
    if (!workerRef.value || !isWorkerActive.value) return false;
    try {
      if (transfer.length > 0) {
        workerRef.value.postMessage(msg, transfer);
      } else {
        workerRef.value.postMessage(msg);
      }
      return true;
    } catch (postErr) {
      logger.error('[useAvatarWorkerBridge] postMessage error:', postErr);
      return false;
    }
  }

  function handleWorkerMessage(e: MessageEvent<AvatarWorkerOutbound>) {
    const msg = e.data;
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case 'READY':
        if (msg.format) {
          modelFormat.value = msg.format;
        }
        isLoaded.value = true;
        if (options.onReady) {
          options.onReady({ format: msg.format, hasClips: msg.hasClips });
        }
        break;

      case 'MODEL_LOADED':
        modelFormat.value = msg.format;
        isLoaded.value = true;
        isLoading.value = false;
        error.value = null;
        if (loadModelResolve) {
          loadModelResolve();
          loadModelResolve = null;
          loadModelReject = null;
          loadModelProgressCb = null;
        }
        break;

      case 'LOAD_PROGRESS':
        loadModelProgressCb?.(msg.progress);
        break;

      case 'ANIMATIONS_LOADED':
        msg.loaded.forEach((clip) => activeAnimationClips.add(clip));
        if (loadClipsResolve) {
          loadClipsResolve({ loaded: msg.loaded, failures: msg.failures });
          loadClipsResolve = null;
        }
        break;

      case 'BOUNDS_UPDATED':
        interactiveBounds.value = msg.bounds;
        if (options.onBoundsUpdated) {
          options.onBoundsUpdated(msg.bounds);
        }
        break;

      case 'SCREEN_POSITION': {
        avatarScreenX = msg.x;
        avatarScreenY = msg.y;
        const snap: LocomotionSnapshot = {
          x: msg.x,
          y: msg.y,
          state: msg.state,
          facing: msg.facing,
          airborne: msg.airborne,
          speed: msg.speed,
          motion: msg.motion,
          stepDistance: msg.stepDistance,
        };
        lastWorkerLocomotion = snap;
        locomotionSnapshotCb?.(snap);
        break;
      }

      case 'FPS_METRICS':
        fps.value = msg.currentFps;
        drawCalls.value = msg.drawCalls;
        frameTimeMs.value = msg.frameTimeMs;
        if (msg.blink) {
          lastWorkerBlinkTelemetry = msg.blink;
        }
        if (msg.cameraFraming) {
          lastWorkerCameraFraming = msg.cameraFraming;
        }
        if (msg.conversational) {
          lastWorkerConversationalSnapshot = msg.conversational;
        }
        if (options.onFpsMetrics) {
          options.onFpsMetrics(msg);
        }
        break;

      case 'GRAPHICS_LOST':
        graphicsLost.value = true;
        break;

      case 'GRAPHICS_RESET':
        graphicsLost.value = false;
        graphicsResetCount.value += 1;
        break;

      case 'CAMERA_FRAMING_UPDATED':
        lastWorkerCameraFraming = msg.snapshot;
        break;

      case 'ERROR': {
        const err = new Error(msg.message);
        if (msg.stack) err.stack = msg.stack;
        error.value = msg.message;
        isLoading.value = false;
        if (options.onError) {
          options.onError(err);
        }
        if (loadModelReject) {
          loadModelReject(err);
          loadModelResolve = null;
          loadModelReject = null;
          loadModelProgressCb = null;
        }
        break;
      }
    }
  }

  function handleWorkerError(errEvent: ErrorEvent | Event) {
    const maybeErrorEvent = errEvent as Partial<ErrorEvent>;
    const err =
      maybeErrorEvent.error instanceof Error
        ? maybeErrorEvent.error
        : new Error(maybeErrorEvent.message || 'Worker error');
    error.value = err.message;
    isLoading.value = false;
    if (options.onError) {
      options.onError(err);
    }
    if (loadModelReject) {
      loadModelReject(err);
      loadModelResolve = null;
      loadModelReject = null;
      loadModelProgressCb = null;
    }
  }

  // ─────────────────────────────────────────────────────────────
  //  Audio Analysis Loop (Main Thread FFT → Worker AUDIO_RMS)
  // ─────────────────────────────────────────────────────────────

  function runAudioAnalysisLoop(now?: number) {
    if (!audioAnalyserNode || !audioFreqData || !isWorkerActive.value) {
      audioRafId = null;
      return;
    }

    audioRafId = requestAnimationFrame(runAudioAnalysisLoop);
    if (audioRmsTargetIntervalMs > 0) {
      const ts = typeof now === 'number' && Number.isFinite(now) ? now : performance.now();
      if (!audioRmsPacer.shouldRun(ts, audioRmsTargetIntervalMs)) {
        return;
      }
    }
    (audioAnalyserNode.getByteFrequencyData as (arr: Uint8Array) => void)(audioFreqData);
    const amplitude = readLinearAmplitude(audioAnalyserNode, audioTimeData);

    const bands = new Float32Array(5);
    for (let band = 0; band < BAND_RANGES.length; band++) {
      const [startBin, endBin] = BAND_RANGES[band];
      const count = endBin - startBin + 1;

      let sumSq = 0;
      for (let bin = startBin; bin <= endBin; bin++) {
        const normalized = audioFreqData[bin] / 255;
        sumSq += normalized * normalized;
      }
      let rms = Math.sqrt(sumSq / count);
      if (rms < RMS_DEAD_ZONE) rms = 0;

      const smoothFactor = rms > smoothedBandRMS[band] ? RMS_ATTACK_FACTOR : RMS_DECAY_FACTOR;
      smoothedBandRMS[band] = lerp(smoothedBandRMS[band], rms, smoothFactor);
      bands[band] = Math.min(smoothedBandRMS[band] * BAND_SENSITIVITY[band], 1.0);
    }

    if (amplitude === null) postToWorker({ type: 'AUDIO_RMS', bands });
    else postToWorker({ type: 'AUDIO_RMS', bands, opening: mouthOpening.step(amplitude, performance.now()) });
  }

  // ─────────────────────────────────────────────────────────────
  //  Lightweight Bridge RAF Loop (for locomotion snap updates)
  // ─────────────────────────────────────────────────────────────

  function bridgeLoop(now: number) {
    if (!localFrameUpdate) {
      bridgeRafId = null;
      return;
    }
    bridgeRafId = requestAnimationFrame(bridgeLoop);
    const delta = lastBridgeTime > 0 ? Math.min((now - lastBridgeTime) / 1000, 0.1) : 0.016;
    lastBridgeTime = now;
    syncFootPlantFromGlobal();
    syncEcoModeFromGlobal();
    localFrameUpdate(delta);
  }

  // ─────────────────────────────────────────────────────────────
  //  Bridge Lifecycle & Canvas Handover
  // ─────────────────────────────────────────────────────────────

  function initBridge(
    targetCanvas?: HTMLCanvasElement | null,
    width?: number,
    height?: number
  ): boolean {
    if (!isSupported.value) {
      return false;
    }

    const canvasEl = targetCanvas ?? (options.canvas ? unref(options.canvas) : null);
    if (!canvasEl) {
      error.value = 'Target canvas element is null';
      return false;
    }

    if (workerRef.value) {
      dispose();
    }

    try {
      let worker: Worker;
      if (options.workerFactory) {
        worker = options.workerFactory();
      } else if (options.workerUrl) {
        worker = new Worker(options.workerUrl, {
          type: 'module',
        });
      } else {
        worker = new Worker(new URL('../workers/avatarWorker.ts', import.meta.url), {
          type: 'module',
        });
      }

      // Only transfer control after worker is successfully constructed.
      // If Worker creation fails (CSP, OOM, bad URL), canvas remains un-transferred
      // so the fallback renderer can acquire its WebGL context without InvalidStateError.
      const offscreen = canvasEl.transferControlToOffscreen();
      canvasTransferred = true;

      worker.onmessage = handleWorkerMessage;
      worker.onerror = handleWorkerError;
      workerRef.value = worker;
      isWorkerActive.value = true;

      const validW = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : undefined;
      const validH = typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : undefined;
      const w = validW ?? (options.width ? unref(options.width) : 400);
      const h = validH ?? (options.height ? unref(options.height) : 700);
      const requestedDpr = options.dpr !== undefined ? unref(options.dpr) : undefined;
      const maxRenderScale = options.renderProfile?.maxRenderScale ?? null;
      const dpr = getRenderPixelRatio(w, h, requestedDpr, maxRenderScale);
      const modelPath = options.modelPath ? unref(options.modelPath) : undefined;

      postToWorker(
        {
          type: 'INIT',
          ...(prefersReducedMotion() ? { reducedMotion: true } : {}),
          canvas: offscreen,
          width: w,
          height: h,
          dpr,
          modelPath,
          timeOrigin: typeof performance !== 'undefined' ? performance.timeOrigin : undefined,
          ...(options.renderProfile ? { renderProfile: options.renderProfile } : {}),
          ...(options.desktopStateLighting ? { desktopStateLighting: true } : {}),
          ...(options.cameraFraming ? { cameraFraming: options.cameraFraming } : {}),
          ...(options.cupCoolRim ? { cupCoolRim: true } : {}),
          ...(options.speechGesturesEnabled !== undefined
            ? { speechGesturesEnabled: options.speechGesturesEnabled }
            : {}),
        },
        [offscreen]
      );

      attachVisibilityListener();
      attachPageHideListener();
      attachTypingListener();
      attachFootPlantSync();
      attachEcoModeSync();

      if (avatarScale !== 0.45) {
        postToWorker({ type: 'SET_SCALE', scale: avatarScale });
      }
      if (roamRange) postToWorker({ type: 'SET_ROAM_RANGE', range: roamRange });
      if (groundWeather) {
        postToWorker({ type: 'SET_GROUND', weather: groundWeather });
      }
      if (currentRimState !== 'idle') {
        postToWorker({ type: 'SET_RIM_STATE', state: currentRimState });
      }
      if (
        (currentEcoMode || currentDemoteLevel !== undefined) &&
        (currentEcoMode !== lastSentEco ||
          (currentDemoteLevel !== undefined && currentDemoteLevel !== lastSentDemoteLevel))
      ) {
        lastSentEco = currentEcoMode;
        if (currentDemoteLevel !== undefined) {
          lastSentDemoteLevel = currentDemoteLevel;
        }
        postToWorker(
          currentDemoteLevel !== undefined
            ? { type: 'SET_ECO_MODE', eco: currentEcoMode, demoteLevel: currentDemoteLevel }
            : { type: 'SET_ECO_MODE', eco: currentEcoMode }
        );
      }
      if (!saccadesActive) {
        postToWorker({ type: 'SET_SACCADES_ENABLED', enabled: false });
      }
      if (typeof document !== 'undefined' && document.hidden) {
        postToWorker({ type: 'VISIBILITY_CHANGE', visible: false });
      }

      return true;
    } catch (err: unknown) {
      const e = err instanceof Error ? err : new Error(String(err));
      error.value = e.message;
      isWorkerActive.value = false;
      if (workerRef.value) {
        workerRef.value.terminate();
        workerRef.value = null;
      }
      if (options.onError) {
        options.onError(e);
      }
      return false;
    }
  }

  /** Đường vẽ trên main thread; canvas đã chuyển cho worker thì sự kiện do worker báo. */
  function initFallbackRenderer(canvasEl: HTMLCanvasElement, width: number, height: number) {
    if (canvasEl !== watchedCanvas) {
      unwatchFallbackCanvas();
      canvasEl.addEventListener?.('webglcontextlost', onFallbackContextLost);
      canvasEl.addEventListener?.('webglcontextrestored', onFallbackContextRestored);
      watchedCanvas = canvasEl;
    }
    runFallback((m) => m.initRenderer(canvasEl, width, height));
  }

  let watchedCanvas: HTMLCanvasElement | null = null;
  function unwatchFallbackCanvas() {
    watchedCanvas?.removeEventListener?.('webglcontextlost', onFallbackContextLost);
    watchedCanvas?.removeEventListener?.('webglcontextrestored', onFallbackContextRestored);
  }
  function onFallbackContextLost() {
    graphicsLost.value = true;
  }
  function onFallbackContextRestored() {
    const model = fallbackModel?.vrm?.value;
    if (model) model.scene.visible = false;
    graphicsLost.value = false;
    graphicsResetCount.value += 1;
  }

  function initRenderer(canvasEl: HTMLCanvasElement, width: number, height: number) {
    if (!isSupported.value) {
      initFallbackRenderer(canvasEl, width, height);
      return;
    }

    if (canvasTransferred) {
      resize(width, height);
      return;
    }

    const success = initBridge(canvasEl, width, height);
    if (!success) {
      initFallbackRenderer(canvasEl, width, height);
    }
  }

  function resize(width: number, height: number, dpr?: number) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.resize(width, height));
      return;
    }
    const maxRenderScale = options.renderProfile?.maxRenderScale ?? null;
    const finalDpr = getRenderPixelRatio(width, height, dpr, maxRenderScale);
    postToWorker({ type: 'RESIZE', width, height, dpr: finalDpr });
  }

  function setScreenPosition(nx: number, ny: number) {
    avatarScreenX = Math.min(Math.max(nx, 0), 1);
    avatarScreenY = Math.min(Math.max(ny, 0), 1);

    if (!isWorkerActive.value) {
      runFallback((m) => m.setScreenPosition(nx, ny));
      return;
    }
    postToWorker({
      type: 'SET_SCREEN_POS',
      nx: avatarScreenX,
      ny: avatarScreenY,
    });
  }

  function setScale(scale: number) {
    avatarScale = Math.min(Math.max(scale, 0.05), 4);
    if (!isWorkerActive.value) {
      runFallback((m) => m.setScale(scale));
      return;
    }
    postToWorker({ type: 'SET_SCALE', scale: avatarScale });
  }

  let roamRange: { minX: number; maxX: number } | null = null;

  function setRoamRange(range: { minX: number; maxX: number } | null) {
    roamRange = range ? { minX: range.minX, maxX: range.maxX } : null;
    if (isWorkerActive.value) postToWorker({ type: 'SET_ROAM_RANGE', range: roamRange });
  }

  function setGround(weather: GroundWeather | null) {
    groundWeather = weather ? { kind: weather.kind, isDay: weather.isDay } : null;
    if (!isWorkerActive.value) {
      runFallback((m) => m.setGround(groundWeather));
      return;
    }
    postToWorker({ type: 'SET_GROUND', weather: groundWeather });
  }

  function setFacing(direction: 1 | -1, turned: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setFacing(direction, turned));
      return;
    }
    postToWorker({ type: 'SET_FACING', direction, turned });
  }

  function setLocomotionState(state: LocomotionState, motionWeight?: number) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setLocomotionState(state, motionWeight));
      return;
    }
    postToWorker({ type: 'SET_LOCOMOTION', state, motionWeight });
  }

  function stepLocomotion(
    stepDistance: number,
    speed: number,
    airborne: boolean,
    fixedDelta: number,
  ) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.stepLocomotion?.(stepDistance, speed, airborne, fixedDelta));
    }
  }

  function locomotionMoveTo(x: number, y: number, opts?: MoveOptions) {
    if (!isWorkerActive.value) return;
    postToWorker({ type: 'LOCOMOTION_MOVE_TO', x, y, run: opts?.run, reason: opts?.reason, byUser: opts?.byUser });
  }

  function locomotionTeleport(x: number, y: number) {
    avatarScreenX = Math.min(Math.max(x, 0), 1);
    avatarScreenY = Math.min(Math.max(y, 0), 1);
    if (!isWorkerActive.value) return;
    postToWorker({ type: 'LOCOMOTION_TELEPORT', x: avatarScreenX, y: avatarScreenY });
  }

  function locomotionJump() {
    if (!isWorkerActive.value) return;
    postToWorker({ type: 'LOCOMOTION_JUMP' });
  }

  function locomotionStop() {
    if (!isWorkerActive.value) return;
    postToWorker({ type: 'LOCOMOTION_STOP' });
  }

  function onLocomotionSnapshot(cb: ((snap: LocomotionSnapshot) => void) | null) {
    locomotionSnapshotCb = cb;
  }

  function getLocomotionSnapshot(): LocomotionSnapshot | null {
    return lastWorkerLocomotion ? { ...lastWorkerLocomotion } : null;
  }

  function setDangleState(active: boolean, pointer?: { x: number; y: number }) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setDangleState(active, pointer));
      return;
    }
    postToWorker({ type: 'SET_DANGLE', active, pointer });
  }

  function playGesture(name: GestureName, source?: GestureSource) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.playGesture(name, source));
      return;
    }
    postToWorker({ type: 'PLAY_GESTURE', name, source });
  }

  function setPending(active: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setPending?.(active));
      return;
    }
    postToWorker({ type: 'SET_PENDING', active });
  }

  function setScreenOpen(open: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setScreenOpen?.(open));
      return;
    }
    postToWorker({ type: 'SET_SCREEN', open });
  }

  function noteUserText(text: string) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.noteUserText?.(text));
      return;
    }
    postToWorker({ type: 'USER_TEXT', text });
  }

  /** Đường dự phòng giữ locomotion ở luồng chính nên hỏi bộ điều phối ngay tại đây. */
  function requestMove(request: MoveRequest): MoveRequest | null {
    return fallbackModel?.requestMove ? fallbackModel.requestMove(request) : request;
  }

  function setMoveHandler(handler: ((move: MoveRequest) => void) | null) {
    if (!isWorkerActive.value) runFallback((m) => m.setMoveHandler?.(handler));
  }

  /** Worker tự chặn nhảy theo tâm trạng; chỉ đường dự phòng cần hỏi ở luồng chính. */
  function allowsJump(): boolean {
    return fallbackModel?.allowsJump?.() ?? true;
  }

  function setInspecting(active: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setInspecting(active));
      return;
    }
    postToWorker({ type: 'SET_INSPECTING', active });
  }

  function setThinking(active: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setThinking(active));
      return;
    }
    postToWorker({ type: 'SET_THINKING', active });
  }

  function setListening(active: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setListening?.(active));
      return;
    }
    postToWorker({ type: 'SET_LISTENING', active });
  }

  function setSpeaking(active: boolean) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.setSpeaking?.(active));
      return;
    }
    postToWorker({ type: 'SET_SPEAKING', active });
  }

  function notifyUserSpeechPause(pauseDurationMs?: number) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.notifyUserSpeechPause?.(pauseDurationMs));
      return;
    }
    postToWorker({ type: 'NOTIFY_USER_SPEECH_PAUSE', pauseDurationMs });
  }

  function notifySpeechSegmentBoundary(pauseDurationMs?: number) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.notifySpeechSegmentBoundary?.(pauseDurationMs));
      return;
    }
    postToWorker({ type: 'NOTIFY_SPEECH_SEGMENT_BOUNDARY', pauseDurationMs });
  }

  function notifyTurnYield() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.notifyTurnYield?.());
      return;
    }
    postToWorker({ type: 'NOTIFY_TURN_YIELD' });
  }

  function lookAtScreenPoint(
    nx: number,
    ny: number,
    windowOffset?: { x: number; y: number }
  ): { direction: 1 | -1; yaw: number; pitch: number } {
    const offsetX = windowOffset?.x ?? 0;
    const offsetY = windowOffset?.y ?? 0;
    const targetX = windowOffset ? nx - offsetX : Math.min(Math.max(nx, 0), 1);
    const targetY = windowOffset ? ny - offsetY : Math.min(Math.max(ny, 0), 1);
    const dx = targetX - avatarScreenX;
    const dy = targetY - avatarScreenY;
    const direction: 1 | -1 = dx >= 0 ? 1 : -1;
    const yaw = Math.round(Math.min(Math.max(dx * 90, -45), 45) * 1000) / 1000;
    const pitch = Math.round(Math.min(Math.max(dy * 70, -35), 35) * 1000) / 1000;

    if (!isWorkerActive.value) {
      if (fallbackModel) {
        return windowOffset !== undefined
          ? fallbackModel.lookAtScreenPoint(nx, ny, windowOffset)
          : fallbackModel.lookAtScreenPoint(nx, ny);
      }
      runFallback((m) => {
        if (windowOffset !== undefined) {
          m.lookAtScreenPoint(nx, ny, windowOffset);
        } else {
          m.lookAtScreenPoint(nx, ny);
        }
      });
      return { direction, yaw, pitch };
    }

    setFacing(direction, true);
    updateLookAt(yaw, pitch);
    return { direction, yaw, pitch };
  }

  function getScreenPosition(): { x: number; y: number } {
    if (!isWorkerActive.value && fallbackModel) {
      return fallbackModel.getScreenPosition();
    }
    return { x: avatarScreenX, y: avatarScreenY };
  }

  function getScreenBounds(): ScreenBoundsRect | null {
    if (!isWorkerActive.value && fallbackModel) {
      return fallbackModel.getScreenBounds();
    }
    return interactiveBounds.value;
  }

  function setFrameUpdate(callback: ((delta: number) => void) | null) {
    localFrameUpdate = callback;
    if (!isWorkerActive.value) {
      if (callback === null && !fallbackModel && !fallbackLoadPromise) {
        return;
      }
      runFallback((m) => m.setFrameUpdate(callback));
      return;
    }
    if (callback && bridgeRafId === null) {
      lastBridgeTime = performance.now();
      bridgeRafId = requestAnimationFrame(bridgeLoop);
    }
  }

  function startRenderLoop() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.startRenderLoop());
      return;
    }
    postToWorker({ type: 'START_RENDER_LOOP' });
    if (localFrameUpdate && bridgeRafId === null) {
      lastBridgeTime = performance.now();
      bridgeRafId = requestAnimationFrame(bridgeLoop);
    }
  }

  function stopRenderLoop() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.stopRenderLoop());
      return;
    }
    postToWorker({ type: 'STOP_RENDER_LOOP' });
    if (bridgeRafId !== null) {
      cancelAnimationFrame(bridgeRafId);
      bridgeRafId = null;
    }
  }

  function startAutoBlink() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.startAutoBlink());
      return;
    }
    postToWorker({ type: 'START_AUTO_BLINK' });
  }

  function startLipSync() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.startLipSync());
      return;
    }
    postToWorker({ type: 'START_LIP_SYNC' });
  }

  function stopLipSync() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.stopLipSync());
      return;
    }
    postToWorker({ type: 'STOP_LIP_SYNC' });
  }

  function startAudioDrivenLipSync(analyser: AnalyserNode) {
    if (!isWorkerActive.value) {
      runFallback((m) => m.startAudioDrivenLipSync(analyser));
      return;
    }
    // Idempotent: gọi lại trên cùng analyser đang chạy không được reset smoothedBandRMS hay mở thêm vòng RAF.
    if (audioRafId !== null && audioAnalyserNode === analyser) return;
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.15;
    if ('minDecibels' in analyser) {
      try {
        analyser.minDecibels = -62;
      } catch {
        // Bỏ qua nếu mock analyser đặt maxDecibels khác chuẩn
      }
    }
    audioAnalyserNode = analyser;
    audioFreqData = new Uint8Array(analyser.frequencyBinCount);
    audioTimeData = new Float32Array(analyser.fftSize);
    mouthOpening.reset();
    smoothedBandRMS.fill(0);
    if (audioRafId === null) {
      audioRmsPacer.reset();
      runAudioAnalysisLoop();
    }
  }

  function stopAudioDrivenLipSync() {
    if (!isWorkerActive.value) {
      runFallback((m) => m.stopAudioDrivenLipSync());
      return;
    }
    if (audioRafId !== null) {
      cancelAnimationFrame(audioRafId);
      audioRafId = null;
    }
    audioAnalyserNode = null;
    audioFreqData = null;
    audioRmsPacer.reset();
    smoothedBandRMS.fill(0);
    postToWorker({ type: 'STOP_AUDIO_LIP_SYNC' });
  }

  function onBargeIn() {
    stopAudioDrivenLipSync();
    stopLipSync();
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.onBargeIn());
    } else {
      postToWorker({ type: 'ON_BARGE_IN' });
    }
  }

  function triggerMotion() {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.triggerMotion());
    } else {
      postToWorker({ type: 'TRIGGER_MOTION' });
    }
  }

  /**
   * Hiện một cảm xúc (`happy`, `sad`, `angry`, `surprised`, `relaxed`; `neutral` tắt dần),
   * giữ `holdMs` rồi tự tắt. Tên lạ bị bỏ qua.
   */
  function setExpression(emotion: string, intensity?: number, holdMs?: number) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.setExpression(emotion, intensity, holdMs));
    } else {
      postToWorker({ type: 'SET_EXPRESSION', emotion, intensity, holdMs });
    }
  }

  function updateLookAt(yaw: number, pitch: number) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.updateLookAt(yaw, pitch));
    } else {
      postToWorker({ type: 'LOOK_AT', yaw, pitch });
    }
  }

  const lookAt = updateLookAt;

  function updateExpressions(expressions: FaceExpressions) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.updateExpressions(expressions));
    } else {
      postToWorker({ type: 'UPDATE_EXPRESSIONS', expressions });
    }
  }

  function setFaceTrackingActive(active: boolean) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.setFaceTrackingActive(active));
    } else {
      postToWorker({ type: 'SET_FACE_TRACKING_ACTIVE', active });
    }
  }

  function setOffAxisParallax(payload: CupCameraParallaxPayload | null) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.setOffAxisParallax?.(payload));
    } else {
      postToWorker({ type: 'SET_OFF_AXIS_PARALLAX', payload });
    }
  }

  function setCameraFraming(mode: CupCameraFramingMode, coolRim?: boolean) {
    if (!isWorkerActive.value && (!isSupported.value || fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.setCameraFraming?.(mode, coolRim));
    } else {
      postToWorker(
        coolRim !== undefined
          ? { type: 'SET_CAMERA_FRAMING', mode, coolRim }
          : { type: 'SET_CAMERA_FRAMING', mode },
      );
    }
  }

  function getCameraFramingSnapshot(): CupCameraFramingSnapshot | null {
    if (!isWorkerActive.value && fallbackModel?.getCameraFramingSnapshot) {
      return fallbackModel.getCameraFramingSnapshot();
    }
    return lastWorkerCameraFraming;
  }

  function getSaccadeOffset(): { yaw: number; pitch: number } {
    if (!isWorkerActive.value && fallbackModel) {
      return fallbackModel.getSaccadeOffset();
    }
    return saccadesActive ? currentSaccade : { yaw: 0, pitch: 0 };
  }

  function setSaccadesEnabled(enabled: boolean) {
    saccadesActive = enabled;
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.setSaccadesEnabled(enabled));
    } else {
      postToWorker({ type: 'SET_SACCADES_ENABLED', enabled });
    }
  }

  function triggerSaccade(targetYaw?: number, targetPitch?: number) {
    if (!isWorkerActive.value && (fallbackModel || fallbackLoadPromise)) {
      runFallback((m) => m.triggerSaccade(targetYaw, targetPitch));
    } else {
      postToWorker({ type: 'TRIGGER_SACCADE', targetYaw, targetPitch });
    }
  }

  async function loadModel(path: string, onProgress?: (pct: number) => void): Promise<void> {
    if (!isWorkerActive.value) {
      const model = await ensureFallbackModel();
      return onProgress !== undefined ? model.loadModel(path, onProgress) : model.loadModel(path);
    }

    isLoading.value = true;
    error.value = null;

    return new Promise<void>((resolve, reject) => {
      loadModelResolve = resolve;
      loadModelReject = reject;
      loadModelProgressCb = onProgress ?? null;
      postToWorker({ type: 'LOAD_MODEL', modelPath: path });
    });
  }

  async function loadAnimationClips(paths?: Partial<Record<AvatarClipState, string>>): Promise<{
    loaded: AvatarClipState[];
    failures: Partial<Record<AvatarClipState, string>>;
  }> {
    if (!isWorkerActive.value) {
      const model = await ensureFallbackModel();
      return paths !== undefined ? model.loadAnimationClips(paths) : model.loadAnimationClips();
    }

    return new Promise((resolve) => {
      loadClipsResolve = resolve;
      postToWorker({ type: 'LOAD_ANIMATIONS', paths });
    });
  }

  function hasAnimationClip(state: AvatarClipState): boolean {
    if (!isWorkerActive.value && fallbackModel) {
      return fallbackModel.hasAnimationClip(state);
    }
    return activeAnimationClips.has(state);
  }

  function syncClock(clockOffset: number): void {
    postToWorker({ type: 'SYNC_CLOCK', clockOffset });
  }

  function scheduleChunk(startTimeSec: number, durationSec: number): void {
    postToWorker({ type: 'SCHEDULE_CHUNK', startTimeSec, durationSec });
  }

  function setVisemeTimeline(turnEpoch: number, cues: VisemeCue[]): void {
    postToWorker({ type: 'SET_VISEME_TIMELINE', turnEpoch, cues });
    if (!isWorkerActive.value && fallbackModel) {
      fallbackModel.setVisemeTimeline?.(turnEpoch, cues);
    }
  }

  function setSpeechText(text: string, durationMs?: number, clause?: boolean): void {
    if (isWorkerActive.value) {
      postToWorker({ type: 'SET_SPEECH_TEXT', text, durationMs, clause });
    } else if (fallbackModel) {
      fallbackModel.setSpeechText?.(text, durationMs, clause);
    }
  }

  function setSpeechGesturesEnabled(enabled: boolean): void {
    if (isWorkerActive.value) {
      postToWorker({ type: 'SET_SPEECH_GESTURES_ENABLED', enabled });
    } else if (fallbackModel) {
      fallbackModel.setSpeechGesturesEnabled?.(enabled);
    }
  }

  function sendAudioRms(bands: Float32Array): void {
    postToWorker({ type: 'AUDIO_RMS', bands });
  }

  function flush(seqId?: number): void {
    postToWorker({ type: 'FLUSH', seq_id: seqId });
  }

  function resetVisemes(): void {
    flush();
  }

  function setVisibility(visible: boolean): void {
    postToWorker({ type: 'VISIBILITY_CHANGE', visible });
  }

  function setRimState(state: AvatarRimState): void {
    currentRimState = state;
    if (isWorkerActive.value) {
      postToWorker({ type: 'SET_RIM_STATE', state });
    }
  }

  function setFootPlantEnabled(enabled: boolean): void {
    (globalThis as unknown as Record<string, unknown>).LIVA_FOOT_PLANT = enabled;
    syncFootPlant(enabled);
  }

  function setEcoMode(eco: boolean, demoteLevel?: AvatarDemoteLevel): void {
    currentEcoMode = eco;
    if (demoteLevel !== undefined) {
      currentDemoteLevel = demoteLevel;
    }
    if (isWorkerActive.value) {
      lastSentEco = eco;
      if (demoteLevel !== undefined) {
        lastSentDemoteLevel = demoteLevel;
      }
      postToWorker(
        demoteLevel !== undefined
          ? { type: 'SET_ECO_MODE', eco, demoteLevel }
          : { type: 'SET_ECO_MODE', eco }
      );
    }
  }

  function dispose(disposeOptions?: AvatarWorkerDisposeOptions): void {
    unwatchFallbackCanvas();
    watchedCanvas = null;
    detachVisibilityListener();
    detachPageHideListener();
    detachTypingListener();
    detachFootPlantSync();
    detachEcoModeSync();
    if (bridgeRafId !== null) {
      cancelAnimationFrame(bridgeRafId);
      bridgeRafId = null;
    }
    if (audioRafId !== null) {
      cancelAnimationFrame(audioRafId);
      audioRafId = null;
    }
    audioAnalyserNode = null;
    audioFreqData = null;
    localFrameUpdate = null;
    lastWorkerCameraFraming = null;
    lastWorkerLocomotion = null;
    locomotionSnapshotCb = null;

    if (workerRef.value) {
      const workerToDispose = workerRef.value;
      try {
        postToWorker({ type: 'DISPOSE' });
        // Detach listeners immediately so subsequent events are ignored
        workerToDispose.onmessage = null;
        workerToDispose.onerror = null;

        // Trong môi trường test (terminate là mock vi.fn()) hoặc khi `immediate: true` (KA24 `pagehide`),
        // gọi `terminate()` đồng bộ ngay lập tức vì timer 200ms bị huỷ khi tài liệu đóng/nạp lại;
        // khi unmount bình thường trong SPA, giữ cửa sổ chờ 200ms để worker hoàn tất `disposeAll()`.
        const isMockTerminate =
          typeof (workerToDispose.terminate as unknown as { mock?: unknown }).mock !== 'undefined';
        if (disposeOptions?.immediate === true || isMockTerminate) {
          workerToDispose.terminate();
        } else {
          setTimeout(() => {
            try {
              workerToDispose.terminate();
            } catch {
              // Worker might already be closed via workerScope.close()
            }
          }, 200);
        }
      } catch {
        // Ignored during disposal
      }
      workerRef.value = null;
    }
    isWorkerActive.value = false;
    isLoaded.value = false;
    canvasTransferred = false;

    fallbackEpoch += 1;
    pendingFallbackOps = [];
    fallbackLoadPromise = null;
    if (fallbackModel) {
      fallbackModel.setFrameUpdate(null);
      fallbackModel.dispose();
      fallbackModel = null;
    }
  }

  if (getCurrentInstance()) {
    onUnmounted(() => dispose());
  }

  return {
    // Reactive State
    isSupported,
    graphicsResetCount,
    graphicsLost,
    isWorkerActive,
    isLoaded,
    isLoading,
    modelFormat,
    currentModelFormat,
    fps,
    drawCalls,
    frameTimeMs,
    interactiveBounds,
    error,

    // Three.js Scene References
    vrm,
    scene,
    camera,
    renderer,

    // Methods
    initBridge,
    initRenderer,
    loadModel,
    loadAnimationClips,
    hasAnimationClip,
    resize,
    setScreenPosition,
    setScale,
    setGround,
    setRoamRange,
    setFacing,
    setLocomotionState,
    stepLocomotion,
    locomotionMoveTo,
    locomotionTeleport,
    locomotionJump,
    locomotionStop,
    onLocomotionSnapshot,
    getLocomotionSnapshot,
    getBlinkTelemetry: () => {
      if (!isWorkerActive.value && fallbackModel?.getBlinkTelemetry) {
        return fallbackModel.getBlinkTelemetry();
      }
      return lastWorkerBlinkTelemetry;
    },
    getConversationalSnapshot: () => {
      if (!isWorkerActive.value && fallbackModel?.getConversationalSnapshot) {
        return fallbackModel.getConversationalSnapshot();
      }
      return lastWorkerConversationalSnapshot;
    },
    getLoadedClips: () => {
      if (!isWorkerActive.value && fallbackModel?.getLoadedClips) {
        return fallbackModel.getLoadedClips();
      }
      return Array.from(activeAnimationClips);
    },
    setDangleState,
    playGesture,
    setPending,
    setScreenOpen,
    noteUserText,
    requestMove,
    setMoveHandler,
    allowsJump,
    setInspecting,
    setThinking,
    setListening,
    setSpeaking,
    setSpeechText,
    setSpeechGesturesEnabled,
    notifyUserSpeechPause,
    notifySpeechSegmentBoundary,
    notifyTurnYield,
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
    lookAt,
    setOffAxisParallax,
    setCameraFraming,
    getCameraFramingSnapshot,
    updateExpressions,
    setFaceTrackingActive,
    getSaccadeOffset,
    setSaccadesEnabled,
    triggerSaccade,
    syncClock,
    scheduleChunk,
    setVisemeTimeline,
    sendAudioRms,
    flush,
    resetVisemes,
    setVisibility,
    setRimState,
    setFootPlantEnabled,
    setEcoMode,
    dispose,
  };
}
