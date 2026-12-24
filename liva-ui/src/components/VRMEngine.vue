<script setup lang="ts">
/**
 * VRMEngine.vue — 3D Avatar Engine (Three.js + @pixiv/three-vrm)
 * ================================================================
 * Used on machines with discrete GPUs (NVIDIA/AMD/Apple M).
 * Lazy-loaded via defineAsyncComponent — 0 bytes when not used.
 *
 * Features:
 * - Transparent WebGL background (alpha: true)
 * - MToon shader lighting (HemisphereLight + DirectionalLight)
 * - Auto-blink, lip-sync, idle breathing
 * - Deep Dispose (VRAM cleanup on unmount/swap)
 * - Face Tracking: webcam → MediaPipe → VRM lookAt + expressions
 */
import type { MoveReason } from '../utils/avatarDirector';
import type { GestureName } from '../composables/useAvatarAnimation';
import { GROUND_FLOOR_Y, type GroundWeather } from '../utils/groundWeather';
import { computed, ref, onMounted, onUnmounted, watch, onActivated, onDeactivated } from 'vue';
import {
  useAvatarWorkerBridge,
  type AvatarDemoteLevel,
} from '../composables/useAvatarWorkerBridge';
import type { AvatarRenderProfileConfig } from '../cup/cupRenderProfile';
import type { CupCameraFramingMode } from '../cup/cupCameraFraming';
import { avatarRimState } from '../composables/useAvatarRimState';
import { resolveDesktopStateLightingEnabled } from '../utils/avatarStateLighting';
import { resolveSpeechGesturesEnabled } from '../utils/avatarSpeechGestureLayer';
import {
  useAvatarLocomotion,
  type LocomotionSnapshot,
  type MoveOptions,
} from '../composables/useAvatarLocomotion';
import {
  createFixedLocomotionStepper,
  FIXED_STEP_SECONDS,
} from '../composables/fixedLocomotionStep';
import { useFaceTracking } from '../composables/useFaceTracking';
import { useI18n } from '../composables/useI18n';
import type { MonitorDirection } from '../composables/useMonitorTravel';
import { resolveAvatarModelCandidates } from '../utils/avatarDefaultModel';
import { logger } from '../utils/logger';
import type { AvatarFailureKind } from './AvatarFallback.vue';

const canvas = ref<HTMLCanvasElement | null>(null);
const webcamVideo = ref<HTMLVideoElement | null>(null);
const isLoaded = ref(false);
const loadError = ref<string | null>(null);
const isCameraOn = ref(false);

/** Config model avatar — các key thay thế nhau tuỳ nguồn cấu hình (widget, settings, default) */
interface ModelConfig {
  filename?: string;
  vrmModel?: string;
  path?: string;
  mainModel?: string;
  preferBellatrix?: boolean;
}

const props = defineProps<{
  modelConfig?: ModelConfig;
  fullScreen?: boolean;
  /** Vị trí nhân vật trên màn hình, chuẩn hoá [0,1]; y tính theo chân. */
  screenPos?: { x: number; y: number };
  /** Cỡ nhân vật so với khung nhìn; 1.0 = cao ~64% chiều cao màn hình. */
  avatarScale?: number;
  /** Mảnh đất dưới chân theo thời tiết; bỏ trống hoặc `null` = chỉ có bóng chân. */
  ground?: GroundWeather | null;
  /** Vẽ vừa khung chứa thay vì cả cửa sổ (Cốc: khung hẹp hơn màn ngang nên vẽ theo cửa sổ bị lệch phải). */
  fitContainer?: boolean;
  /** Khoảng đi lại theo chiều ngang (phần bề rộng khung); bỏ trống = gần hết màn. */
  roamRange?: { minX: number; maxX: number };
  /** Hồ sơ hiển thị tuỳ chọn (vd. `pi` cho Cốc trên Raspberry Pi 5); bỏ trống = mặc định desktop. */
  renderProfile?: AvatarRenderProfileConfig;
  /** Cờ bật đèn viền/phụ đổi màu theo trạng thái cho bản máy bàn (KM3, mặc định tắt). */
  desktopStateLighting?: boolean;
  /** Cờ bật cử chỉ tay & vai theo nhịp lời nói (KA18: PC mặc định bật, Pi mặc định tắt tới K232). */
  speechGestures?: boolean;
  /**
   * Nơi nhân vật về sau khi được thả hoặc khi bấm đúp.
   * - `corner` (mặc định, widget desktop): ném theo quán tính về góc trái/phải màn hình.
   * - `home` (Cốc): đi bộ về lại `screenPos`; màn cốc hẹp, ra mép là khuất nửa người.
   */
  releaseTo?: 'corner' | 'home';
  /** Chế độ khung hình máy ảnh (`full` toàn thân hoặc `bust` bán thân thích ứng KA12). */
  cameraFraming?: CupCameraFramingMode;
  /** Bật đèn viền lạnh mức vừa cho trang Cốc PC khung bán thân (KA12, mặc định tắt ở desktop & Pi). */
  cupCoolRim?: boolean;
  /**
   * N96: nơi nhúng tự vẽ trạng thái thay thế (widget desktop). Bật thì engine ẩn canvas và
   * thông báo kỹ thuật khi hỏng; bỏ trống (trang Cốc) giữ nguyên hành vi cũ.
   */
  hostHandlesFailure?: boolean;
}>();

const emit = defineEmits<{
  (e: 'avatarFailure', kind: AvatarFailureKind | null): void;
  /** Nạp model hỏng; `displayed` là model còn trên màn (nếu có). */
  (e: 'modelLoadFailed', paths: { failed: string; displayed: string | null }): void;
  /** Đang kéo nhân vật mà con trỏ đã ra khỏi cửa sổ, tức là sang màn hình bên cạnh. */
  (e: 'dragOutside', direction: MonitorDirection): void;
  (e: 'userPlaced'): void;
}>();

const failure = ref<AvatarFailureKind | null>(null);
const hideCanvas = computed(() => props.hostHandlesFailure && failure.value !== null);
/** Lỗi đồ hoạ không tự khỏi khi nạp được model, nên giữ suốt đời engine. */
let isRenderBroken = false;
/** Đã có model hiện trên canvas: từ đây lỗi chung chỉ ghi log, không ẩn nhân vật. */
let hasDisplayedModel = false;
/** Đang trong `initRenderer()`: lỗi báo đồng bộ lúc này là worker không khởi động được. */
let isStartingRenderer = false;
let loadSequence = 0;
/** Lượt nạp đang chạy; nạp lần lượt để lần bấm sau luôn thắng. */
let pendingLoad: Promise<void> | null = null;
/** Đường dẫn model đang hiện. */
let displayedPath: string | null = null;
/** `graphicsResetCount` lúc bắt đầu nạp model đang hiện; lệch nghĩa là ảnh của nó có thể đã mất. */
let displayedResetCount = 0;

function reportFailure(kind: AvatarFailureKind | null) {
  failure.value = isRenderBroken ? 'render' : kind;
  emit('avatarFailure', failure.value);
}

function reportRenderFailure() {
  isRenderBroken = true;
  reportFailure('render');
}

/** Phân loại lỗi mà bridge chuyển lên qua `onError`. */
function handleBridgeError(message: string) {
  // Thiếu/hỏng tệp model: chuỗi ứng viên tự xử lý.
  if (message.startsWith('LOAD_MODEL failed')) return;
  // Worker không khởi động được: bridge lùi ngay sang main thread, chờ kết quả bên đó.
  if (isStartingRenderer) return;
  if (message.startsWith('Worker INIT failed') || /creating WebGL2? context/i.test(message)) {
    reportRenderFailure();
  } else if (!hasDisplayedModel) {
    // Ở main thread, lỗi trước khi có model là renderer dự phòng không khởi tạo được.
    // Với worker thì chỉ là tạm thời: model nạp xong sẽ gỡ.
    if (isWorkerActive.value) reportFailure('render');
    else reportRenderFailure();
  }
}

const desktopStateLightingEnabled = resolveDesktopStateLightingEnabled({
  profile: props.renderProfile?.profile,
  explicit: props.desktopStateLighting,
});

const speechGesturesEnabled = resolveSpeechGesturesEnabled({
  profile: props.renderProfile?.profile,
  explicit: props.speechGestures,
});

// Global Mouse LookAt (eyes follow cursor across screen)
// Runs when face tracking is OFF (face tracking takes priority)
// Uses Web pointer events instead of Electron IPC

const {
  isWorkerActive,
  currentModelFormat,
  initRenderer,
  resize,
  setScreenPosition,
  setScale,
  setGround,
  setRoamRange,
  setFacing,
  lookAtScreenPoint,
  setInspecting,
  setThinking,
  setListening,
  setSpeaking,
  setSpeechText,
  setSpeechGesturesEnabled,
  notifyUserSpeechPause,
  notifySpeechSegmentBoundary,
  notifyTurnYield,
  stepLocomotion,
  locomotionMoveTo,
  locomotionTeleport,
  locomotionJump,
  locomotionStop,
  onLocomotionSnapshot,
  getLocomotionSnapshot,
  graphicsResetCount,
  graphicsLost,
  getBlinkTelemetry,
  getConversationalSnapshot,
  getLoadedClips,
  setDangleState,
  playGesture,
  setPending,
  setScreenOpen,
  noteUserText,
  requestMove,
  setMoveHandler,
  allowsJump,
  getScreenBounds,
  loadModel,
  loadAnimationClips,
  setFrameUpdate,
  startRenderLoop,
  stopRenderLoop,
  setVisibility,
  setRimState,
  setEcoMode,
  startAutoBlink,
  startLipSync,
  stopLipSync,
  startAudioDrivenLipSync,
  stopAudioDrivenLipSync,
  onBargeIn,
  triggerMotion,
  setExpression: showExpression,
  updateLookAt,
  setOffAxisParallax,
  setCameraFraming,
  getCameraFramingSnapshot,
  updateExpressions,
  setFaceTrackingActive,
  syncClock,
  scheduleChunk,
  setVisemeTimeline,
  flush,
  resetVisemes,
  dispose: disposeVRM,
} = useAvatarWorkerBridge({
  ...(props.renderProfile ? { renderProfile: props.renderProfile } : {}),
  ...(desktopStateLightingEnabled ? { desktopStateLighting: true } : {}),
  ...(props.cameraFraming ? { cameraFraming: props.cameraFraming } : {}),
  ...(props.cupCoolRim ? { cupCoolRim: true } : {}),
  speechGesturesEnabled,
  onError: (err: Error) => {
    logger.error('[VRMEngine]', 'Avatar worker error:', err.message, err);
    loadError.value = `Avatar worker error: ${err.message}`;
    handleBridgeError(err.message);
  },
});

const { faceData, isTracking, startTracking, stopTracking, captureFrame } = useFaceTracking();

// ═══════════════════════════════════════════════════════
//  Audio-Driven Lip-Sync (Real-time AnalyserNode)
// ═══════════════════════════════════════════════════════

/**
 * Start real-time audio-driven lip-sync.
 * Reads the analyser that the playback composable keeps in its output chain,
 * for per-frame RMS viseme mapping inside the render loop. The engine never
 * touches the audio graph itself — see startAudioDrivenLipSync().
 */
function startAudioLipSync(analyser: AnalyserNode) {
  startAudioDrivenLipSync(analyser);
}

function stopAudioLipSync() {
  stopAudioDrivenLipSync();
}

// ═══════════════════════════════════════════════════════
//  Global Mouse LookAt (Web Pointer Events)
// ═══════════════════════════════════════════════════════
let mouseNormX = 0;
let mouseNormY = 0;
let pointerGazeRafId: number | null = null;
let isThinkingActive = false;
let isListeningActive = false;
const POINTER_IDLE_MS = 4000;
let pointerIdleTimer: ReturnType<typeof setTimeout> | undefined;

function updatePointerGaze() {
  pointerGazeRafId = null;
  if (isCameraOn.value) return; // Face tracking takes priority
  if (inspectionPoint && !isListeningActive) return; // Screen inspection takes priority over mouse cursor
  if (isThinkingActive || isListeningActive) {
    // Đang nghe hoặc đang nghĩ: mắt nhìn thẳng về phía người dùng, không chạy theo con trỏ
    updateLookAt(0, 4);
    return;
  }
  // Map normalized -1..1 → VRM yaw/pitch degrees
  const yaw = mouseNormX * 25; // ±25° max
  const pitch = mouseNormY * 15; // ±15° max; pitch dương = nhìn xuống (quy ước three-vrm)
  updateLookAt(yaw, pitch);
}

function onPointerMove(e: PointerEvent) {
  // Normalize to -1..1 range across the full viewport
  mouseNormX = (e.clientX / window.innerWidth) * 2 - 1;
  mouseNormY = (e.clientY / window.innerHeight) * 2 - 1;
  if (pointerGazeRafId === null && typeof requestAnimationFrame === 'function') {
    pointerGazeRafId = requestAnimationFrame(updatePointerGaze);
  }
  clearTimeout(pointerIdleTimer);
  pointerIdleTimer = setTimeout(releasePointerGaze, POINTER_IDLE_MS);
}

/** Con trỏ đứng yên thì trả ánh nhìn cho lớp hành vi (rảnh tự đổi điểm nhìn). */
function releasePointerGaze() {
  if (!isCameraOn.value && !inspectionPoint) updateLookAt(0, 0);
}

function handleSetThinking(active: boolean) {
  isThinkingActive = active;
  setThinking(active);
  if (pointerGazeRafId === null && typeof requestAnimationFrame === 'function') {
    pointerGazeRafId = requestAnimationFrame(updatePointerGaze);
  }
}

function handleSetListening(active: boolean) {
  isListeningActive = active;
  setListening?.(active);
  if (inspectionPoint) setInspecting(!active);
  if (pointerGazeRafId === null && typeof requestAnimationFrame === 'function') {
    pointerGazeRafId = requestAnimationFrame(updatePointerGaze);
  }
}

function handleSetSpeaking(active: boolean) {
  setSpeaking?.(active);
}

function startMouseLookAt() {
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  updatePointerGaze();
}

function stopMouseLookAt() {
  window.removeEventListener('pointermove', onPointerMove);
  clearTimeout(pointerIdleTimer);
  if (pointerGazeRafId !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pointerGazeRafId);
    }
    pointerGazeRafId = null;
  }
}

// ═══════════════════════════════════════════════════════
//  LLM Emotion Tag → VRM Expression
//  Backend sends [happy], [sad], etc. in AI stream
// ═══════════════════════════════════════════════════════
/**
 * Set avatar expression from an LLM emotion tag (`happy`, `sad`, `angry`,
 * `surprised`, `relaxed`; `neutral` fades the current one out). The renderer
 * ramps it in, holds it ~4 s, then fades it out on its own (EmotionLayer).
 * Unknown names are ignored.
 */
function setExpression(emotion: string, intensity?: number, holdMs?: number) {
  if (intensity === undefined && holdMs === undefined) {
    showExpression(emotion);
  } else {
    showExpression(emotion, intensity, holdMs);
  }
}

// ═══════════════════════════════════════════════════════
//  Face Tracking → VRM linkage (watch reactive faceData)
// ═══════════════════════════════════════════════════════
let trackingRAF: number | null = null;

function faceTrackingLoop() {
  if (!isTracking.value) return;
  trackingRAF = requestAnimationFrame(faceTrackingLoop);

  const data = faceData.value;
  if (!data.isDetected) return;

  // Drive VRM lookAt (mirror: negate yaw so model looks at user)
  updateLookAt(-data.head.yaw, data.head.pitch);

  // Drive VRM expressions
  updateExpressions(data.expressions);
}

// ═══════════════════════════════════════════════════════
//  Camera Toggle
// ═══════════════════════════════════════════════════════
async function toggleCamera() {
  if (isCameraOn.value) {
    // Turn OFF
    stopTracking();
    setFaceTrackingActive(false);
    isCameraOn.value = false;
    if (trackingRAF !== null) {
      cancelAnimationFrame(trackingRAF);
      trackingRAF = null;
    }
  } else {
    // Turn ON
    if (!webcamVideo.value) return;
    await startTracking(webcamVideo.value);
    setFaceTrackingActive(true);
    isCameraOn.value = true;
    faceTrackingLoop();
  }
}

// ═══════════════════════════════════════════════════════
//  Frame Capture for AI Vision (public)
// ═══════════════════════════════════════════════════════
function captureFrameForAI(): string | null {
  return captureFrame();
}

const loadSelectedModel = (config: ModelConfig | undefined) => {
  const sequence = ++loadSequence;
  // Yêu cầu đã bị yêu cầu mới hơn thay thế khi còn xếp hàng thì bỏ qua.
  const run = async () => {
    if (sequence === loadSequence) await applyModel(config, sequence);
  };
  const next = pendingLoad ? pendingLoad.then(run) : run();
  pendingLoad = next;
  void next.finally(() => {
    if (pendingLoad === next) pendingLoad = null;
  });
  return next;
};

const applyModel = async (config: ModelConfig | undefined, sequence: number) => {
  const resolved = resolveAvatarModelCandidates(config);
  const candidates = resolved.candidates;
  let activeModelPath: string | null = resolved.primaryPath;
  const resets = graphicsResetCount?.value ?? 0;
  if (activeModelPath && activeModelPath === displayedPath && resets === displayedResetCount) return;
  let loaded = false;

  try {
    logger.info('[VRMEngine]', 'Loading model', {
      source: resolved.reason,
      modelPath: activeModelPath,
      candidates,
      config,
    });
    if (candidates.length === 0) {
      throw new Error('No model path provided');
    }

    let lastError: unknown = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      activeModelPath = candidate;
      try {
        await loadModel(candidate);
        loaded = true;
        break;
      } catch (err: unknown) {
        lastError = err;
        if (i < candidates.length - 1) {
          logger.warn(
            '[VRMEngine]',
            `Model candidate "${candidate}" failed, falling back to "${candidates[i + 1]}"`,
            err
          );
        }
      }
    }
    if (!loaded) {
      throw lastError ?? new Error('No model path provided');
    }
    displayedPath = activeModelPath;
    displayedResetCount = resets;
    hasDisplayedModel = true;

    if (currentModelFormat.value === 'vrm') {
      const animations = await loadAnimationClips();
      logger.info('[VRMEngine]', 'Mixamo animation set resolved', {
        loaded: animations.loaded,
        missing: Object.keys(animations.failures),
      });
    }
    isLoaded.value = true;
    loadError.value = null;
    if (sequence === loadSequence) reportFailure(null);
    logger.info('[VRMEngine]', 'Model loaded successfully', {
      modelPath: activeModelPath,
      currentModelFormat: currentModelFormat.value,
    });
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e);
    logger.warn('[VRMEngine]', `Model "${activeModelPath}" load failed: ${errMsg}`, e);

    // Nạp hỏng không gỡ model cũ: còn model trên màn thì giữ, không coi là lỗi avatar.
    const isKeeping = hasDisplayedModel && resolved.primaryPath !== null;
    loadError.value = isKeeping ? null : `Model load failed: ${errMsg}`;
    // Model được giữ lại đã mất ảnh: nạp lại nó đúng một lần.
    if (isKeeping && displayedPath && displayedResetCount !== resets) {
      displayedResetCount = resets;
      try {
        await loadModel(displayedPath);
        if (currentModelFormat.value === 'vrm') await loadAnimationClips();
      } catch (reloadError: unknown) {
        logger.warn('[VRMEngine]', 'Reload after graphics reset failed', reloadError);
      }
    }
    if (sequence === loadSequence) {
      if (!isKeeping) {
        hasDisplayedModel = false;
        displayedPath = null;
        reportFailure('missing-model');
      }
      if (!loaded && resolved.primaryPath) {
        emit('modelLoadFailed', { failed: resolved.primaryPath, displayed: displayedPath });
      }
    }

    isLoaded.value = true;
  }
  // Lượt nạp bắt đầu sau lần khôi phục cuối đã xong: tắt dòng báo.
  if (!graphicsLost?.value && resets === (graphicsResetCount?.value ?? 0)) {
    showGraphicsNotice.value = false;
  }
};

const { t } = useI18n();
const showGraphicsNotice = ref(false);
/** Khôi phục nhanh hơn mức này thì không báo, khỏi nháy. */
const GRAPHICS_NOTICE_DELAY_MS = 2000;
let graphicsNoticeTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  () => graphicsLost?.value,
  (lost) => {
    clearTimeout(graphicsNoticeTimer);
    if (lost) {
      graphicsNoticeTimer = setTimeout(() => {
        showGraphicsNotice.value = true;
      }, GRAPHICS_NOTICE_DELAY_MS);
    }
  }
);
onUnmounted(() => clearTimeout(graphicsNoticeTimer));

watch(
  () => props.modelConfig,
  async (newConfig: ModelConfig | undefined) => {
    if (newConfig) {
      await loadSelectedModel(newConfig);
    }
  },
  { deep: true }
);

// Đồ hoạ vừa được hệ điều hành dựng lại: ảnh của model đã mất nên nạp lại đúng model đang hiện.
watch(
  () => graphicsResetCount?.value,
  () => {
    logger.warn('[VRMEngine]', 'Graphics reset by the system, reloading model');
    void loadSelectedModel(props.modelConfig);
  }
);

// ═══════════════════════════════════════════════════════
//  Kích thước khung vẽ + vị trí nhân vật
// ═══════════════════════════════════════════════════════

/** Khung vẽ: toàn màn hình theo mặc định, 400×700 khi bị ghim vào góc. */
function currentCanvasSize(): { width: number; height: number } {
  if (props.fullScreen === false) return { width: 400, height: 700 };
  // Cửa sổ có thể chưa có kích thước tại thời điểm mount — Tauri tạo cửa sổ rồi
  // mới hiện, và trình duyệt trả innerWidth = 0 khi khung chưa được dựng. Khi đó
  // canvas ra 0×0: avatar biến mất và getScreenBounds() trả null, nên vùng bắt
  // chuột không bao giờ được đăng ký. Rơi về kích thước container rồi mới tới
  // giá trị mặc định.
  const host = canvas.value?.parentElement;
  const width = (props.fitContainer && host?.clientWidth) || window.innerWidth || host?.clientWidth || 1280;
  const height = (props.fitContainer && host?.clientHeight) || window.innerHeight || host?.clientHeight || 720;
  return { width, height };
}

function handleResize() {
  const { width, height } = currentCanvasSize();
  resize(width, height);
}

// Sự kiện `resize` của window không phát khi cửa sổ đi từ ẩn sang hiện, nên chỉ
// nghe mỗi nó là chưa đủ — theo dõi thẳng kích thước container.
let containerObserver: ResizeObserver | null = null;

function observeContainer() {
  if (typeof ResizeObserver === 'undefined') return; // jsdom trong test không có
  const element = canvas.value?.parentElement;
  if (!element) return;
  containerObserver = new ResizeObserver(() => handleResize());
  containerObserver.observe(element);
}

function unobserveContainer() {
  containerObserver?.disconnect();
  containerObserver = null;
}

// ═══════════════════════════════════════════════════════
//  Locomotion — LIVA đi lại trên màn hình
//  Lớp locomotion là nguồn sự thật DUY NHẤT về vị trí. Prop screenPos chỉ đặt
//  chỗ đứng ban đầu / dời chỗ tức thì; nếu cả hai cùng ghi mỗi khung hình thì
//  chúng sẽ giẫm lên nhau và nhân vật giật tại chỗ.
// ═══════════════════════════════════════════════════════
const locomotion = useAvatarLocomotion({
  start: { x: props.screenPos?.x ?? 0.85, y: props.screenPos?.y ?? 1 },
});
const fallbackStepper = createFixedLocomotionStepper((fixedDelta) => {
  const snap = locomotion.update(fixedDelta);
  stepLocomotion(snap.stepDistance, snap.speed, snap.airborne, fixedDelta);
  return snap;
}, locomotion.snapshot());

function moveToAvatar(x: number, y: number, options?: MoveOptions) {
  if (options?.byUser) emit('userPlaced');
  if (isWorkerActive.value) {
    locomotionMoveTo(x, y, options);
    return;
  }
  const request = { x, y, run: options?.run, reason: options?.reason as MoveReason, byUser: options?.byUser };
  const move = requestMove ? requestMove(request) : request;
  if (move) locomotion.moveTo(move.x, move.y, { run: move.run });
}

function teleportAvatar(x: number, y: number) {
  locomotion.teleport(x, y);
  const snap = locomotion.snapshot();
  fallbackStepper.snapTo(snap);
  if (isWorkerActive.value) {
    locomotionTeleport(x, y);
  } else {
    setScreenPosition(x, y);
    stepLocomotion(0, 0, snap.airborne, FIXED_STEP_SECONDS);
  }
}

function jumpAvatar() {
  if (isWorkerActive.value) {
    locomotionJump();
  } else if (allowsJump?.() ?? true) {
    locomotion.jump();
  }
}

function stopAvatarMoving() {
  locomotion.stop();
  const snap = locomotion.snapshot();
  fallbackStepper.snapTo(snap);
  if (isWorkerActive.value) {
    locomotionStop();
  } else {
    stepLocomotion(0, 0, snap.airborne, FIXED_STEP_SECONDS);
  }
}

function getAvatarLocomotionSnapshot(): LocomotionSnapshot {
  if (isWorkerActive.value) {
    return getLocomotionSnapshot() ?? locomotion.snapshot();
  }
  return locomotion.snapshot();
}

let inspectionPoint: { x: number; y: number } | null = null;

function inspectScreenPoint(x: number, y: number) {
  inspectionPoint = {
    x: Math.min(Math.max(x, 0), 1),
    y: Math.min(Math.max(y, 0), 1),
  };
  setInspecting(true);
  lookAtScreenPoint(inspectionPoint.x, inspectionPoint.y);
}

function clearInspection() {
  inspectionPoint = null;
  setInspecting(false);
  setFacing(1, false);
  updateLookAt(0, 0);
}

function syncInspectionForSnapshot(snap: LocomotionSnapshot) {
  if (inspectionPoint && snap.state === 'idle' && !isListeningActive) {
    setInspecting(true);
    lookAtScreenPoint(inspectionPoint.x, inspectionPoint.y);
  } else if (inspectionPoint) {
    setInspecting(false);
  }
}

function locomotionLoop(delta: number) {
  const stepped = fallbackStepper.advance(delta);
  const snap = stepped.latest;
  setScreenPosition(stepped.interpolated.x, stepped.interpolated.y);
  // U33b: không gọi `setLocomotionState` sau `fallbackStepper.advance` vì nó kéo
  // `drivenByFixedStep` về false, làm lệch nhánh blendspace và tiến `gaitPhase` hai lần/khung.
  // Đang nghe thì thôi ngó bảng, quay về phía người dùng (bộ quay thân tự làm mượt ~0,5 s).
  if (inspectionPoint && snap.state === 'idle' && !isListeningActive) {
    setInspecting(true);
    lookAtScreenPoint(inspectionPoint.x, inspectionPoint.y);
  } else {
    if (inspectionPoint) setInspecting(false);
    setFacing(snap.facing, snap.state === 'walk' || snap.state === 'run');
  }
}

function startLocomotion() {
  if (isWorkerActive.value) {
    // U33: worker tự chạy vòng tích phân 120 Hz; main thread chỉ gửi lệnh ý định.
    locomotionTeleport(props.screenPos?.x ?? 0.85, props.screenPos?.y ?? 1);
    onLocomotionSnapshot(syncInspectionForSnapshot);
    return;
  }
  setMoveHandler?.((move) => locomotion.moveTo(move.x, move.y, { run: move.run }));
  setFrameUpdate(locomotionLoop);
}

function stopLocomotion() {
  onLocomotionSnapshot(null);
  setFrameUpdate(null);
}

watch(
  () => props.screenPos,
  (pos) => {
    if (pos) {
      teleportAvatar(pos.x, pos.y);
    }
  },
  { deep: true, immediate: true }
);

watch(
  avatarRimState,
  (state) => {
    setRimState(state);
  },
  { immediate: true }
);

function syncInitialEcoMode() {
  if (typeof window === 'undefined') return;
  const win = window as typeof window & {
    LIVA_ECO_MODE?: boolean;
    LIVA_AVATAR_DEMOTE_LEVEL?: string;
  };
  const rawLevel = win.LIVA_AVATAR_DEMOTE_LEVEL;
  const demoteLevel: AvatarDemoteLevel | undefined =
    rawLevel === 'normal' ||
    rawLevel === 'eco' ||
    rawLevel === 'rest' ||
    rawLevel === 'freeze' ||
    rawLevel === 'preempted'
      ? rawLevel
      : undefined;
  if (win.LIVA_ECO_MODE || demoteLevel !== undefined) {
    setEcoMode(Boolean(win.LIVA_ECO_MODE), demoteLevel);
  }
}

watch(
  () => props.avatarScale,
  (scale) => {
    if (typeof scale === 'number') setScale(scale);
  },
  { immediate: true }
);

watch(
  () => props.roamRange,
  (range) => {
    locomotion.setRangeX(range ?? null);
    setRoamRange?.(range ?? null);
  },
  { immediate: true }
);

watch(
  () => props.ground,
  (ground, previous) => {
    if (!ground && !previous) return;
    setGround(ground ?? null);
    locomotion.setFloor(ground ? GROUND_FLOOR_Y : 1);
  },
  { immediate: true }
);

watch(
  () => [props.cameraFraming, props.cupCoolRim] as const,
  ([framing, coolRim]) => {
    if (framing !== undefined || coolRim !== undefined) {
      setCameraFraming(framing ?? 'full', coolRim);
    }
  }
);

// ═══════════════════════════════════════════════════════
//  Lifecycle
// ═══════════════════════════════════════════════════════
let isEngineInitializing = false;
let isEngineInitialized = false;

const initEngine = async () => {
  if (isEngineInitializing || isEngineInitialized) {
    logger.info(
      '[VRMEngine]',
      'Engine already initializing or initialized, skipping redundant mount'
    );
    return;
  }

  if (!canvas.value) {
    logger.error('[VRMEngine]', 'Canvas ref is null on mount');
    loadError.value = 'Canvas ref is null';
    reportRenderFailure();
    return;
  }

  isEngineInitializing = true;
  try {
    logger.info('[VRMEngine]', 'Engine initializing...', {
      width: canvas.value.width,
      height: canvas.value.height,
      modelConfig: props.modelConfig,
    });

    // 1. Init renderer with transparent background + lighting
    const { width: canvasWidth, height: canvasHeight } = currentCanvasSize();

    isStartingRenderer = true;
    try {
      initRenderer(canvas.value, canvasWidth, canvasHeight);
    } finally {
      isStartingRenderer = false;
    }
    syncInitialEcoMode();
    globalThis.addEventListener('resize', handleResize);
    observeContainer();
    logger.info('[VRMEngine]', 'Renderer initialized', { canvasWidth, canvasHeight });

    canvas.value.style.background = 'transparent';
    canvas.value.style.border = 'none';
    canvas.value.style.width = '100%';
    canvas.value.style.height = '100%';

    // 2. Load 3D model
    await loadSelectedModel(props.modelConfig);

    // 3. Start render loop
    startRenderLoop();

    // 4. Start auto-blink
    startAutoBlink();

    // 5. Start mouse LookAt
    startMouseLookAt();

    // 6. Start locomotion
    startLocomotion();

    isEngineInitialized = true;
  } catch (e: unknown) {
    logger.error('[VRMEngine]', 'Init failed:', e instanceof Error ? e.message : String(e), e);
    // Ép kiểu thuần biên dịch (bị xoá khi build) để giữ nguyên hành vi runtime cũ
    loadError.value = (e as Error).message;
    if (!hasDisplayedModel) reportRenderFailure();
  } finally {
    isEngineInitializing = false;
  }
};

// ═══════════════════════════════════════════════════════
//  Avatar Grab, Drag & Fling-to-Corner
// ═══════════════════════════════════════════════════════
const isAvatarDragging = ref(false);
let dragStartPos = { x: 0, y: 0 };
/** Cốc: đợi rơi và đáp xong mới đi về chỗ quen. */
const HOME_AFTER_DROP_MS = 2000;
let homeTimer: ReturnType<typeof setTimeout> | null = null;
let lastPointerX = 0;
function dockToCorner(corner: 'left' | 'right' | 'auto' = 'auto') {
  const current = getAvatarLocomotionSnapshot();
  const targetX =
    corner === 'left' ? 0.08 : corner === 'right' ? 0.9 : current.x < 0.5 ? 0.08 : 0.9;
  moveToAvatar(targetX, 1.0, { reason: 'được-gọi', byUser: true });
  triggerMotion();
}

function onAvatarPointerDown(e: PointerEvent) {
  if (e.button !== 0) return; // Chỉ nhận click chuột trái
  dragStartPos = { x: e.clientX, y: e.clientY };
  lastPointerX = e.clientX;
  isAvatarDragging.value = false;

  window.addEventListener('pointermove', onAvatarPointerMove);
  window.addEventListener('pointerup', onAvatarPointerUp);
  window.addEventListener('pointercancel', onAvatarPointerUp);
}

/** Con trỏ vượt mép cửa sổ về phía nào; mép là hết màn thì con trỏ bị chặn lại nên không bao giờ vượt. */
function pointerOutside(x: number, y: number): MonitorDirection | null {
  const slack = 2;
  if (x < -slack) return 'left';
  if (x > window.innerWidth + slack) return 'right';
  if (y < -slack) return 'up';
  if (y > window.innerHeight + slack) return 'down';
  return null;
}

function onAvatarPointerMove(e: PointerEvent) {
  const dx = e.clientX - dragStartPos.x;
  const dy = e.clientY - dragStartPos.y;
  const distance = Math.hypot(dx, dy);

  if (!isAvatarDragging.value && distance > 6) {
    isAvatarDragging.value = true;
    // Chỉ kéo thật mới huỷ lượt đi về chỗ cũ; chạm một cái thì vẫn về
    cancelHomeWalk();
  }

  if (isAvatarDragging.value) {
    lastPointerX = e.clientX;
    const outside = pointerOutside(e.clientX, e.clientY);
    if (outside) emit('dragOutside', outside);

    // Gáy bám con trỏ: engine tự chiếu điểm gáy thật (utils/avatarScruff)
    const rect = canvas.value?.getBoundingClientRect();
    const box = rect && rect.width > 0 && rect.height > 0
      ? rect
      : { left: 0, top: 0, width: window.innerWidth || 1280, height: window.innerHeight || 720 };
    setDangleState(true, { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height });

    // Locomotion giữ chỗ dưới sàn: thả ra là rơi xuống đúng chỗ này
    teleportAvatar(floorX(e.clientX), 1);
  }
}

const floorX = (clientX: number) => {
  const box = props.fitContainer ? canvas.value?.getBoundingClientRect() : undefined;
  const width = box?.width || window.innerWidth || 1280;
  return Math.min(Math.max((clientX - (box?.left ?? 0)) / width, 0.06), 0.94);
};

function cancelHomeWalk() {
  if (homeTimer !== null) clearTimeout(homeTimer);
  homeTimer = null;
}

function onAvatarPointerUp() {
  window.removeEventListener('pointermove', onAvatarPointerMove);
  window.removeEventListener('pointerup', onAvatarPointerUp);
  window.removeEventListener('pointercancel', onAvatarPointerUp);

  if (isAvatarDragging.value) {
    isAvatarDragging.value = false;
    setDangleState(false);
    if (props.releaseTo === 'home') {
      // Cốc: rơi xuống rồi đi bộ về chỗ đứng quen thuộc giữa màn
      homeTimer = setTimeout(() => {
        moveToAvatar(props.screenPos?.x ?? 0.5, props.screenPos?.y ?? 1.0, { reason: 'về-chỗ-cũ', byUser: true });
      }, HOME_AFTER_DROP_MS);
    } else {
      // Đứng đúng chỗ người dùng thả: engine cho rơi thẳng xuống sàn
      moveToAvatar(floorX(lastPointerX), 1.0, { reason: 'về-chỗ-cũ', byUser: true });
    }
  } else {
    // Click thông thường mà không kéo: kích hoạt tương tác
    triggerMotion();
  }
}

function onAvatarDoubleClick() {
  // Cốc giữ nhân vật ở giữa màn: bấm đúp chỉ là một lần tương tác, không né ra góc
  if (props.releaseTo === 'home') {
    triggerMotion();
    return;
  }
  // Click đúp: nhanh chóng né sang góc đối diện
  const current = getAvatarLocomotionSnapshot();
  const oppositeCorner = current.x < 0.5 ? 'right' : 'left';
  dockToCorner(oppositeCorner);
}

const cleanupEngine = () => {
  isEngineInitialized = false;
  isEngineInitializing = false;
  globalThis.removeEventListener('resize', handleResize);
  unobserveContainer();
  stopLocomotion();
  stopMouseLookAt();
  stopAudioLipSync();
  cancelHomeWalk();

  window.removeEventListener('pointermove', onAvatarPointerMove);
  window.removeEventListener('pointerup', onAvatarPointerUp);
  window.removeEventListener('pointercancel', onAvatarPointerUp);


  if (isCameraOn.value) {
    stopTracking();
    setFaceTrackingActive(false);
  }
  if (trackingRAF !== null) {
    cancelAnimationFrame(trackingRAF);
    trackingRAF = null;
  }

  // Deep Dispose: giải phóng VRAM hoàn toàn (Bao gồm renderer.forceContextLoss)
  disposeVRM();
};

/**
 * Gọi thử động tác bằng tay (từ DevTools):
 * window.dispatchEvent(new CustomEvent('liva:try-gesture', { detail: { gesture: 'rain_catch', weather: 'snow' } }))
 */
function onTryGesture(event: Event) {
  const { gesture, weather } =
    (event as CustomEvent<{ gesture?: GestureName; weather?: GroundWeather['kind'] }>).detail ?? {};
  if (weather) setGround({ kind: weather, isDay: true });
  if (gesture) playGesture(gesture);
}

onMounted(() => {
  window.addEventListener('liva:try-gesture', onTryGesture);
  initEngine();
});

onActivated(() => {
  // Resume render loop & listeners when returning from KeepAlive
  if (isEngineInitialized) {
    startRenderLoop();
    setVisibility(true);
    globalThis.addEventListener('resize', handleResize);
    startMouseLookAt();
  } else {
    initEngine();
  }
});

onDeactivated(() => {
  // Freeze rendering and detach listeners to reduce CPU/GPU usage to 0
  // WITHOUT terminating the worker or destroying OffscreenCanvas context,
  // preventing InvalidStateError on canvas re-transfer upon reactivation.
  stopRenderLoop();
  setVisibility(false);
  globalThis.removeEventListener('resize', handleResize);
  stopMouseLookAt();
  stopAudioLipSync();
});

onUnmounted(() => {
  window.removeEventListener('liva:try-gesture', onTryGesture);
  cleanupEngine();
});

// ═══════════════════════════════════════════════════════
//  Public API (cho WidgetApp gọi qua ref)
// ═══════════════════════════════════════════════════════
defineExpose({
  triggerMotion,
  startLipSync,
  stopLipSync,
  startAudioLipSync,
  stopAudioLipSync,
  setExpression,
  toggleCamera,
  isCameraOn,
  captureFrameForAI,
  currentModelFormat,
  setScreenPosition,
  setScale,
  // Canvas đã ẩn thì không đăng ký vùng bắt chuột cho một nhân vật không nhìn thấy.
  getScreenBounds: () => (hideCanvas.value ? null : getScreenBounds()),
  // Locomotion — điều khiển LIVA đi lại
  moveTo: moveToAvatar,
  teleport: teleportAvatar,
  jump: jumpAvatar,
  stopMoving: stopAvatarMoving,
  locomotionSnapshot: getAvatarLocomotionSnapshot,
  isDragging: isAvatarDragging,
  dockToCorner,
  playGesture,
  setPending,
  setScreenOpen,
  noteUserText,
  setThinking: handleSetThinking,
  setListening: handleSetListening,
  setSpeaking: handleSetSpeaking,
  setSpeechText,
  setSpeechGesturesEnabled,
  notifyUserSpeechPause,
  notifySpeechSegmentBoundary,
  notifyTurnYield,
  onBargeIn,
  inspectScreenPoint,
  clearInspection,
  setVisemeTimeline,
  scheduleChunk,
  syncClock,
  flush,
  resetVisemes,
  setEcoMode,
  updateLookAt,
  setOffAxisParallax,
  setCameraFraming,
  getCameraFramingSnapshot,
  setDangleState,
  isLoaded,
  getBlinkTelemetry,
  getConversationalSnapshot,
  getLoadedClips,
});
</script>

<template>
  <div
    class="vrm-container"
    :class="{ 'full-screen': props.fullScreen !== false }"
    style="pointer-events: none"
  >
    <canvas
      ref="canvas"
      width="400"
      height="700"
      :style="{
        cursor: isAvatarDragging ? 'grabbing' : 'grab',
        position: 'relative',
        zIndex: 2,
        width: '100%',
        height: '100%',
        display: 'block',
        pointerEvents: hideCanvas ? 'none' : 'auto',
        visibility: hideCanvas ? 'hidden' : 'visible',
        touchAction: 'none',
      }"
      @pointerdown="onAvatarPointerDown"
      @dblclick="onAvatarDoubleClick"
    ></canvas>

    <!-- Hidden webcam video (no display, only for MediaPipe) -->
    <video ref="webcamVideo" class="webcam-hidden" playsinline muted></video>

    <!-- Camera toggle button.
         Ẩn ở chế độ toàn màn hình: nút không nằm trong InteractiveZones nên Rust
         luôn cho chuột xuyên qua — nó sẽ chỉ là một chấm không bấm được nổi giữa
         desktop. Ở chế độ này bật/tắt camera đi qua toggleCamera() đã expose. -->
    <button
      v-if="props.fullScreen === false"
      class="camera-toggle"
      :class="{ active: isCameraOn }"
      @click="toggleCamera"
      :title="isCameraOn ? 'Tắt Camera' : 'Bật Camera (Face Tracking)'"
    >
      {{ isCameraOn ? '👁️' : '👁️‍🗨️' }}
    </button>

    <!-- Camera indicator -->
    <div v-if="isCameraOn" class="camera-indicator">
      <span class="cam-dot"></span>
      <span class="cam-text">CAM</span>
    </div>

    <div
      v-if="showGraphicsNotice && !props.hostHandlesFailure"
      data-testid="vrm-graphics-lost"
      class="vrm-error"
      role="status"
    >{{ t('avatar_graphics_restoring') }}</div>

    <!-- Error indicator -->
    <div v-if="loadError && !props.hostHandlesFailure" class="vrm-error">⚠ {{ loadError }}</div>
  </div>
</template>

<style scoped>
.vrm-container {
  position: relative;
  width: 400px;
  height: 700px;
  transform: scale(0.45);
  transform-origin: bottom center;
  overflow: visible;
}

.vrm-container.full-screen {
  width: 100vw;
  height: 100vh;
  transform: none;
  transform-origin: center center;
  overflow: hidden;
}

/* Hidden webcam — NOT displayed, only used by MediaPipe */
.webcam-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
  overflow: hidden;
}

/* Camera toggle button */
.camera-toggle {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.2);
  background: rgba(0, 0, 0, 0.3);
  color: white;
  font-size: 16px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.3s ease;
  pointer-events: auto;
  backdrop-filter: blur(4px);
  z-index: 10;
}

.camera-toggle:hover {
  background: rgba(0, 0, 0, 0.5);
  border-color: rgba(255, 255, 255, 0.4);
  transform: scale(1.1);
}

.camera-toggle.active {
  background: rgba(0, 180, 0, 0.4);
  border-color: rgba(0, 255, 0, 0.6);
  box-shadow: 0 0 12px rgba(0, 255, 0, 0.3);
}

/* Camera indicator */
.camera-indicator {
  position: absolute;
  top: 14px;
  right: 56px;
  display: flex;
  align-items: center;
  gap: 4px;
  pointer-events: none;
  z-index: 10;
}

.cam-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #00ff00;
  box-shadow: 0 0 6px #00ff00;
  animation: camPulse 1.5s infinite;
}

.cam-text {
  font-size: 10px;
  font-weight: 700;
  color: rgba(0, 255, 0, 0.8);
  letter-spacing: 1px;
}

@keyframes camPulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.4;
  }
}

.vrm-error {
  position: absolute;
  bottom: 80px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(255, 50, 50, 0.8);
  color: white;
  padding: 4px 12px;
  border-radius: 8px;
  font-size: 11px;
  white-space: nowrap;
  pointer-events: none;
}
</style>
