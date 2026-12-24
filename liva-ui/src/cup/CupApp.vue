<script setup lang="ts">
/**
 * CupApp.vue — Giao diện Web chạy trên màn hình dọc 1080×2400 của Cốc ("Lyra trong cốc")
 * ========================================================================================
 * - Phần 1 (`D9`): nền đen tuyệt đối (#000000), dùng lại `VRMEngine` & `useSpeakerPlayback`,
 *   nối các khung Body Link v1 (`VISEME`, `STATE`, `SPEAKER_OUT`, `FLUSH`), kết nối
 *   `liva-cup-bridge` theo hợp đồng localhost `QD-CUP-CLIENT`.
 * - Phần 2 (`D20`):
 *   - Hiển thị đủ trạng thái nối (`connecting`, `reconnecting`, `unpaired`, `connected`) và ghép đôi;
 *   - Mất kết nối với LIVA -> nhân vật "ngủ" (`relaxed`) và màn tối dần; tự tỉnh (`neutral`) khi nối lại;
 *   - Nút nói (bấm để nói, giữ >= 650 ms để tắt/mở mic) qua nút màn hình hoặc phím `Space`;
 *   - `PRESENCE` từ nhận diện mặt cục bộ (`useFaceTracking`) khử rung 500 ms có mặt / 15 000 ms vắng mặt,
 *     chỉ gửi sự kiện `presence` (`source: 'vision'`), không gửi hình ảnh.
 * - Phần 3 (`D27`):
 *   - Đèn báo "đang nghe" trên màn hình khi micro mở (`micMode === 'talking'`) hoặc nhận `STATE: listening`;
 *   - Màn hình tối dần nhiều nấc khi vắng người lâu theo `PRESENCE` và sáng lại ngay khi có người/chạm;
 *   - Trang thông tin nhỏ (IP, trạng thái ghép đôi, phiên bản) mở bằng cử chỉ vuốt/chạm 3 lần hoặc phím `I`/`F1`.
 */
import { computed, onMounted, onUnmounted, ref, unref, watch } from 'vue';
import {
  CUP_STATUS_PALETTE,
  formatRgbCssTuple,
  resolveCupStatusColor,
  type CupStatusPresetName,
} from 'liva-common';
import VRMEngine from '../components/VRMEngine.vue';
import { setAvatarRimState } from '../composables/useAvatarRimState';
import { attachFontSizeStorageSync, initFontSize } from '../composables/useFontSize';
import { calculateClockOffset } from '../composables/useAvatarWorkerBridge';
import { useFaceTracking, type UseFaceTrackingReturn } from '../composables/useFaceTracking';
import { useSpeakerPlayback } from '../composables/useSpeakerPlayback';
import type { VisemeCue } from '../utils/speakerFrame';
import { SpeakerEpochGate } from '../utils/speakerFrame';
import {
  noteChunkScheduled,
  resetVisemes,
  setVisemeClock,
  setVisemeTimeline,
} from '../utils/phonemeLipSync';
import { BELLATRIX_VRM_RELATIVE_PATH } from '../utils/avatarDefaultModel';
import { dressModel, useWardrobe, wardrobeFor, type Outfit } from '../utils/avatarWardrobe';
import { logger } from '../utils/logger';
import type { BodyLinkEnvelope, BrainState, PresenceData, PresenceState } from './bodyLinkCodec';
import {
  createCupBridgeReconnectController,
  fetchCupSessionToken,
  type CupBridgeReconnectController,
} from './cupBridgeReconnect';
import {
  DEFAULT_CUP_BRIDGE_WS_URL,
  MockCupTransport,
  readCupSessionToken,
  WebSocketCupTransport,
  type CupBridgeConnectionStatus,
  type CupConnectionState,
  type CupControlErrorInbound,
  type CupControlInbound,
  type CupControlMcpUiRequestInbound,
  type CupControlOfflineModeStatusInbound,
  type CupControlStatusInbound,
  type CupTransport,
} from './CupTransport';
import {
  encodeSpeakerPayloadFromBodyLink,
  mapBodyLinkVisemes,
  mapBrainStateToRimState,
} from './cupAudioBridge';
import { deriveCupUiState } from './cupConnectionState';
import CupInfoOverlay from './CupInfoOverlay.vue';
import {
  buildCupInfoSnapshot,
  CUP_APP_VERSION,
  CupInfoGestureDetector,
  deriveCupListeningIndicator,
  resolveInfoShortcutAction,
  type GesturePoint,
} from './cupInfoPanel';
import {
  OUTFIT_IDLE_CHANGE_MS,
  OUTFIT_KEEP_PICKED_MS,
  outfitSwipeStep,
  stepOutfit,
  type Closet,
} from './cupWardrobe';
import {
  CupMcpUiDelegate,
  DEFAULT_CAMERA_TOOL_ENABLED,
  getDefaultCameraNoticeMessage,
  type CapturedJpegFrame,
  type CupCameraNoticeState,
  type CupExpressionName,
} from './cupMcpDelegate';
import { CupPresenceTracker } from './cupPresence';
import {
  AMOLED_TRUE_BLACK_HEX,
  CupAmoledGuardController,
  type CupAmoledGuardSnapshot,
} from './cupAmoledGuard';
import { hasHardwareAecCapability } from './cupMicAecPolicy';
import { createCupMicCapture } from './cupMicCapture';
import {
  createCupOfflineCommandResultController,
  type CupOfflineCommandResultNotice,
} from './cupOfflineCommandResult';
import {
  resolveCupOfflineMicEnabled,
  shouldCaptureCupMic,
  type CupMicCaptureDecision,
} from './cupOfflineMicPolicy';
import { CupScreenDimmerController, type CupScreenDimSnapshot } from './cupScreenDimmer';
import { CupTalkButtonController, type CupMicMode } from './cupTalkButton';
import {
  REST_MAX_FPS,
  resolveCupRenderProfile,
  type AvatarRenderProfileConfig,
  type CupRenderProfileName,
} from './cupRenderProfile';
import {
  formatCupFpsHudLine,
  getCupFpsMonitor,
  isCupFpsHudEnabled,
  type CupFpsSnapshot,
} from './cupFpsMonitor';
import {
  evaluateCupModelDiagnostics,
  getCupModelDiagnosticsMonitor,
  type CupModelDiagnosticsRaw,
} from './cupModelDiagnostics';
import { useAvatarGround } from '../composables/useAvatarGround';
import { normalizeGroundWeather } from '../utils/groundWeather';
import { CUP_WEATHER_TTL_MS, parseCupWeatherDetail } from './cupWeather';
import type { GroundWeather } from '../utils/groundWeather';
import {
  formatCupFpsWindowProgressLine,
  formatCupFpsWindowSummaryLines,
  parseCupFpsWindowSeconds,
  type CupFpsWindowSnapshot,
} from './cupFpsWindow';
import { isCupStatusBarVisible, resolveCupUiMode } from './cupBorderless';
import {
  formatRemainingMs,
  parseCupTimerDetail,
  type CupTimerBannerState,
} from '../composables/useTimerNotifications';
import { cupEnUS, cupViVN, useI18n } from './cupI18n';
import './cupFont.css';
import CupTextLayer from './CupTextLayer.vue';
import {
  extractCupSubtitleFromStateDetail,
  resolveCupSubtitlesEnabled,
  shouldShowCupTouchControls,
} from './cupTextLayer';
import CupStageBackdrop from './CupStageBackdrop.vue';
import {
  computeCupStageDrift,
  deriveCupStageMode,
  type CupStageDriftSnapshot,
  type CupStageMode,
  type CupStageTelemetry,
} from './cupStageScene';
import {
  CupOffAxisParallaxController,
  DEFAULT_CUP_OFF_AXIS_CONFIG,
  type CupOffAxisConfig,
  type CupParallaxFrameOutput,
  type FaceDetectionFrame,
} from './cupOffAxisParallax';
import {
  createSpeechPauseDetector,
  type ConversationalBehaviorSnapshot,
} from '../utils/conversationalBehavior';
import {
  buildCameraParallaxPayload,
  extractParallaxDetectionFromFaceData,
  gazeRigToLookAtDegrees,
  resolveCupParallaxEnabled,
  type CupCameraParallaxPayload,
} from './cupParallaxWiring';
import {
  resolveCupCameraFraming,
  resolveCupCoolRimEnabled,
  type CupCameraFramingMode,
  type CupCameraFramingSnapshot,
  type CupCoolRimMode,
} from './cupCameraFraming';
import type { BlinkTelemetrySnapshot } from '../utils/blinkReopenTracker';
import { resolveLyraClipForEmotion } from '../utils/avatarAnimationRegistry';
import type { GestureName } from '../composables/useAvatarAnimation';
import {
  clampPairingArmTtlMs,
  evaluatePairingCameraGate,
  redactPairingSecrets,
  type PairingCameraCloseReason,
  type PairingCameraSource,
  type ParsedPairingQr,
} from './cupPairQr';
import {
  CupQrScannerController,
  type CupQrScannerLike,
  type CupQrScannerOptions,
  type CupQrScannerSnapshot,
} from './cupQrScanner';
import {
  shouldOpenPairFormOnKeyDown,
  type ValidatedPairFormPayload,
} from './cupPairForm';
import CupPairFormOverlay from './CupPairFormOverlay.vue';

const { t } = useI18n();

interface CupAvatarEngineApi {
  startAudioLipSync?: (analyser: AnalyserNode) => void;
  stopAudioLipSync?: () => void;
  onBargeIn?: () => void;
  setThinking?: (active: boolean) => void;
  setListening?: (active: boolean) => void;
  setSpeaking?: (active: boolean) => void;
  setSpeechText?: (text: string, durationMs?: number) => void;
  setSpeechGesturesEnabled?: (enabled: boolean) => void;
  notifyUserSpeechPause?: (pauseDurationMs?: number) => void;
  notifySpeechSegmentBoundary?: (pauseDurationMs?: number) => void;
  notifyTurnYield?: () => void;
  getConversationalSnapshot?: () => ConversationalBehaviorSnapshot | null;
  moveTo?: (x: number, y: number, options?: { run?: boolean }) => void;
  jump?: () => void;
  stopMoving?: () => void;
  playGesture?: (name: GestureName) => void;
  setExpression?: (emotion: string, intensity?: number, holdMs?: number) => void;
  setVisemeTimeline?: (turnEpoch: number, cues: VisemeCue[]) => void;
  scheduleChunk?: (startTimeSec: number, durationSec: number) => void;
  syncClock?: (clockOffset: number) => void;
  flush?: (seqId?: number) => void;
  resetVisemes?: () => void;
  isLoaded?: { value: boolean } | boolean;
  getBlinkTelemetry?: () => BlinkTelemetrySnapshot | null;
  getLoadedClips?: () => string[];
  updateLookAt?: (yaw: number, pitch: number) => void;
  setOffAxisParallax?: (payload: CupCameraParallaxPayload | null) => void;
  setCameraFraming?: (mode: CupCameraFramingMode, coolRim?: boolean) => void;
  getCameraFramingSnapshot?: () => CupCameraFramingSnapshot | null;
  setDangleState?: (active: boolean, pointer?: { x: number; y: number }) => void;
}

interface CupMockHarnessApi {
  changeOutfit: (step?: -1 | 1) => void;
  playGesture: (name: GestureName) => void;
  setExpression: (emotion: string, intensity?: number, holdMs?: number) => void;
  setListening: (active: boolean) => void;
  setThinking: (active: boolean) => void;
  setSpeaking: (active: boolean) => void;
  setSpeechText: (text: string, durationMs?: number) => void;
  setSpeechGesturesEnabled: (enabled: boolean) => void;
  setVisemeTimeline: (turnEpoch: number, cues: VisemeCue[]) => void;
  notifyUserSpeechPause: (pauseDurationMs?: number) => void;
  notifyTurnYield: () => void;
  onBargeIn: () => void;
  getConversationalSnapshot: () => ConversationalBehaviorSnapshot | null;
  moveTo: (x: number, y: number, options?: { run?: boolean }) => void;
  jump: () => void;
  stopMoving: () => void;
  getFpsSnapshot: () => CupFpsSnapshot | null;
  getBlinkTelemetry: () => BlinkTelemetrySnapshot | null;
  getLoadedClips: () => string[];
  isModelReady: () => boolean;
  setBrainState: (state: BrainState, detail?: string) => void;
  setSubtitle: (text: string | null) => void;
  setMicMuted: (muted: boolean, source?: 'hardware' | 'ui') => void;
  setStageModeOverride: (mode: CupStageMode | null) => void;
  setStageTimeMs: (elapsedMs: number | null) => CupStageDriftSnapshot | null;
  getStageTelemetry: () => CupStageTelemetry | null;
  getParallaxState: () => {
    enabled: boolean;
    output: CupParallaxFrameOutput | null;
  };
  setParallaxSyntheticFace: (
    face: { centerX: number; centerY: number; faceWidth?: number } | null,
    nowMs?: number,
  ) => CupParallaxFrameOutput | null;
  getCameraFramingSnapshot: () => CupCameraFramingSnapshot | null;
  setCameraFraming: (mode: CupCameraFramingMode, coolRim?: boolean) => void;
  setDangleState: (active: boolean, pointer?: { x: number; y: number }) => void;
  emitPairingCameraArm: (ttlMs?: number) => void;
  emitPairingCameraOpen: (ttlMs?: number, source?: PairingCameraSource) => void;
  emitPairingCameraClose: (reason?: PairingCameraCloseReason) => void;
  openPairForm: (notice?: string | null) => void;
  closePairForm: () => void;
}

/** Cỡ và khoảng đi của nhân vật trên bệ sáng của Cốc. */
const CUP_AVATAR_SCALE_LANDSCAPE = 1.22;
const CUP_AVATAR_SCALE_PORTRAIT = 1.08;
const CUP_ROAM_RANGE = { minX: 0.36, maxX: 0.64 };
const CUP_RING_POS = { x: 0.5, y: 0.96 };
const CUP_GROUND_POS = { x: 0.5, y: 0.925 };

const props = withDefaults(
  defineProps<{
    /** Cho phép tiêm transport trong test (mặc định tạo WebSocketCupTransport tới 127.0.0.1:9444/ws). */
    transport?: CupTransport;
    /** Token phiên tuỳ chọn khi nhúng trong test (ưu tiên `<meta name="liva-cup-token">` khi chạy thật). */
    token?: string;
    /** URL WebSocket cầu nối cục bộ (mặc định `ws://127.0.0.1:9444/ws`). */
    wsUrl?: string;
    /** Cho phép tiêm composable nhận diện mặt giả trong test (mặc định dùng `useFaceTracking`). */
    faceTracking?: UseFaceTrackingReturn;
    /** Độ trễ trước khi màn hình tối nhẹ sau khi `PRESENCE` vắng mặt (ms, tuỳ chỉnh trong test). */
    awayDimStartMs?: number;
    /** Độ trễ trước khi màn hình tối sâu sau khi `PRESENCE` vắng mặt (ms, tuỳ chỉnh trong test). */
    awayDeepDimMs?: number;
    /** Phiên bản hiển thị trong trang thông tin nhỏ. */
    appVersion?: string;
    /** Tắt cứng ở v1 (`false`, QD-BODYLINK Q7 & QD-D21-CUP-MCP); chỉ bật ở GĐ5 / test riêng tư. */
    cameraToolEnabled?: boolean;
    /** Trạng thái nắp che camera vật lý GĐ5 (nếu có cảm biến). */
    shutterClosed?: boolean;
    /** Cho phép tiêm hàm chụp đúng 1 khung ảnh khi kiểm thử GĐ5. */
    capturePhotoFrame?: (opts: { maxWidth: number; quality: number }) => Promise<CapturedJpegFrame | null>;
    /** Hồ sơ hiển thị (`'pi'` cho Raspberry Pi 5 hoặc `'default'`); mặc định đọc từ `?profile=` hoặc `<meta name="liva-cup-profile">`. */
    renderProfile?: CupRenderProfileName;
    /** Chu kỳ dịch điểm ảnh chống lưu ảnh AMOLED (ms, tuỳ chỉnh trong test). */
    amoledShiftIntervalMs?: number;
    /** Bán kính dịch điểm ảnh AMOLED (px, luôn bị kẹp trần `AMOLED_PIXEL_SHIFT_MAX_PX`). */
    amoledShiftRadiusPx?: number;
    /** Thời gian rảnh trước khi làm mờ phần tử tĩnh trên màn AMOLED (ms, tuỳ chỉnh trong test). */
    amoledStaticFadeIdleMs?: number;
    /** Bật/tắt dòng đo FPS góc màn hình (`?fps=1`, mặc định tắt — đọc `FPS_METRICS` thật từ worker). */
    fpsHud?: boolean;
    /** Cửa sổ đo FPS theo giây (`?fps=1&fpswin=600`, mặc định tắt — chốt bảng tổng kết cho K74). */
    fpsWindowSec?: number | null;
    /** Bật/tắt phụ đề tuỳ chọn trên màn Cốc (mặc định `null` → đọc `?subtitles=`/`<meta>`, rơi về `false`, K236). */
    subtitlesEnabled?: boolean | null;
    /** Cờ bật thị sai lệch trục theo vị trí người xem (KD16 / A8 — mặc định TẮT `false`, chỉ bật qua prop/`?parallax=1`/`<meta>`). */
    parallaxEnabled?: boolean | null;
    /** Tuỳ chỉnh cấu hình bộ điều khiển thị sai lệch trục (hiệu chuẩn / kiểm thử). */
    parallaxConfig?: Partial<CupOffAxisConfig>;
    /** Khung hình máy ảnh trang Cốc (`'bust'` bán thân / `'full'` toàn thân; mặc định theo hồ sơ KA12: PC=`'bust'`, Pi=`'full'`). */
    cameraFraming?: CupCameraFramingMode | null;
    /** Bật/tắt đèn viền lạnh mức vừa cho khung bán thân trên PC (KA12; đọc `?rim=cool|default`). */
    cupCoolRim?: boolean | CupCoolRimMode | null;
    /** Cho phép tiêm bộ quét QR giả trong test (mặc định tạo CupQrScannerController fail-closed). */
    qrScannerFactory?: (options: CupQrScannerOptions) => CupQrScannerLike;
    /** Bật/tắt thu khung `MIC_IN` khi cầu nối bật chế độ lệnh ngoại tuyến (N44 PR 2 / K280 — mặc định TẮT `false`). */
    offlineMicEnabled?: boolean | null;
  }>(),
  {
    // Vue tự ép prop boolean vắng mặt thành `false`. Để `undefined` thì khi `cup-main.ts` mount không
    // truyền prop, cờ `?fps=1` trên URL mới bật được dòng FPS (đo trên Pi 5 thật 09/12/2026, K74).
    fpsHud: undefined,
    subtitlesEnabled: null,
    parallaxEnabled: null,
    cameraFraming: null,
    cupCoolRim: null,
    offlineMicEnabled: null,
  },
);

const LOOPBACK_PREVIEW_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const frameRef = ref<HTMLElement | null>(null);
const engineRef = ref<CupAvatarEngineApi | null>(null);
const stageBackdropRef = ref<{
  setVirtualTimeMs: (elapsedMs: number | null) => CupStageDriftSnapshot;
  getTelemetry: () => CupStageTelemetry;
} | null>(null);
const presenceVideoRef = ref<HTMLVideoElement | null>(null);
const renderProfileConfig: AvatarRenderProfileConfig = resolveCupRenderProfile({
  profileProp: props.renderProfile,
});
const isPiProfile = renderProfileConfig.profile === 'pi';
const cameraFramingMode = computed<CupCameraFramingMode>(() =>
  resolveCupCameraFraming({
    profile: renderProfileConfig.profile,
    frameProp: props.cameraFraming,
  }),
);
const cupCoolRimEnabled = computed<boolean>(() =>
  resolveCupCoolRimEnabled({
    profile: renderProfileConfig.profile,
    framing: cameraFramingMode.value,
    rimProp: props.cupCoolRim,
  }),
);
const showTouchControls = shouldShowCupTouchControls(renderProfileConfig.profile);
const subtitlesEnabled = computed(() =>
  resolveCupSubtitlesEnabled({
    prop: typeof props.subtitlesEnabled === 'boolean' ? props.subtitlesEnabled : undefined,
  }),
);
const parallaxEnabled = computed(() =>
  resolveCupParallaxEnabled({
    prop: typeof props.parallaxEnabled === 'boolean' ? props.parallaxEnabled : undefined,
  }),
);
const offlineMicEnabled = computed(() =>
  resolveCupOfflineMicEnabled({
    prop: typeof props.offlineMicEnabled === 'boolean' ? props.offlineMicEnabled : undefined,
  }),
);
const offlineModeStatus = ref<CupControlOfflineModeStatusInbound | null>(null);
const offlineCommandResult = ref<CupOfflineCommandResultNotice | null>(null);
const offlineCommandResultController = createCupOfflineCommandResultController({
  onChange: (notice) => {
    offlineCommandResult.value = notice;
  },
});
const resolvedParallaxConfig: CupOffAxisConfig = {
  ...DEFAULT_CUP_OFF_AXIS_CONFIG,
  ...(props.parallaxConfig ?? {}),
  screen: { ...DEFAULT_CUP_OFF_AXIS_CONFIG.screen, ...(props.parallaxConfig?.screen ?? {}) },
  camera: { ...DEFAULT_CUP_OFF_AXIS_CONFIG.camera, ...(props.parallaxConfig?.camera ?? {}) },
  micArray: { ...DEFAULT_CUP_OFF_AXIS_CONFIG.micArray, ...(props.parallaxConfig?.micArray ?? {}) },
};
let parallaxController: CupOffAxisParallaxController | null = null;
let parallaxEverActivated = false;
const parallaxOutput = ref<CupParallaxFrameOutput | null>(null);
const subtitleText = ref<string | null>(null);
// Cỡ nhân vật trên Cốc: khoảng 65 % chiều cao khung ngang, 57 % khung dọc (app máy tính giữ 0.48).
const readCupAvatarScale = () =>
  typeof window !== 'undefined' && Math.min(window.innerHeight, 2400) > Math.min(window.innerWidth, 1080)
    ? CUP_AVATAR_SCALE_PORTRAIT
    : CUP_AVATAR_SCALE_LANDSCAPE;
const cupAvatarScale = ref(readCupAvatarScale());
const handleCupAvatarScale = () => {
  cupAvatarScale.value = readCupAvatarScale();
};

// Nền dưới chân theo thời tiết như app chính; Cốc chưa có lệnh hỏi thời tiết nên theo giờ máy.
// `?ground=off|clear|rain|snow|...` ép kiểu nền (off = bệ sáng).
const cupWeather = ref<GroundWeather | null>(null);
const { ground: liveGround, start: startCupGround, stop: stopCupGround } = useAvatarGround(async () => null);
const groundParam =
  typeof window !== 'undefined' ? new URLSearchParams(window.location?.search ?? '').get('ground') : null;
const forcedGround = groundParam ? normalizeGroundWeather({ kind: groundParam, isDay: true }) : null;
const cupGround = computed(() =>
  groundParam === 'off' ? null : (forcedGround ?? cupWeather.value ?? liveGround.value),
);
// Có mảnh đất thì nhấc chân lên để thành đất không bị mép dưới cắt ở cỡ nhân vật của Cốc.
const cupScreenPos = computed(() => (cupGround.value === null ? CUP_RING_POS : CUP_GROUND_POS));
onMounted(() => {
  window.addEventListener('resize', handleCupAvatarScale);
  startCupGround();
});
onUnmounted(() => {
  window.removeEventListener('resize', handleCupAvatarScale);
  stopCupGround();
});

const fpsHudEnabled = props.fpsHud !== undefined ? props.fpsHud : isCupFpsHudEnabled();
const resolvedFpsWindowSec =
  props.fpsWindowSec !== undefined
    ? props.fpsWindowSec !== null && Number.isFinite(props.fpsWindowSec) && props.fpsWindowSec >= 1
      ? Math.floor(props.fpsWindowSec)
      : null
    : parseCupFpsWindowSeconds();
if (fpsHudEnabled && resolvedFpsWindowSec !== null) {
  const existingWin = getCupFpsMonitor().getWindowSnapshot();
  if (!existingWin || existingWin.durationSec !== resolvedFpsWindowSec) {
    getCupFpsMonitor().configureWindow(resolvedFpsWindowSec);
  }
}
const fpsSnapshot = ref<CupFpsSnapshot | null>(
  fpsHudEnabled ? getCupFpsMonitor().getSnapshot() : null,
);
const fpsWindowSnapshot = ref<CupFpsWindowSnapshot | null>(
  fpsHudEnabled ? getCupFpsMonitor().getWindowSnapshot() : null,
);
const fpsHudText = computed(() => formatCupFpsHudLine(fpsSnapshot.value));
const fpsWindowProgressText = computed(() =>
  fpsWindowSnapshot.value ? formatCupFpsWindowProgressLine(fpsWindowSnapshot.value) : '',
);
const fpsWindowSummaryLines = computed(() =>
  fpsWindowSnapshot.value?.status === 'completed'
    ? formatCupFpsWindowSummaryLines(fpsWindowSnapshot.value)
    : [],
);
const modelDiagRaw = ref<CupModelDiagnosticsRaw>(
  fpsHudEnabled
    ? getCupModelDiagnosticsMonitor().getRawSnapshot()
    : { modelPath: null, lightRig: null, materialCounts: null },
);
const modelDiag = computed(() =>
  evaluateCupModelDiagnostics({
    ...modelDiagRaw.value,
    coolRimRequested: cupCoolRimEnabled.value,
  }),
);
const modelConfig = ref({
  filename: BELLATRIX_VRM_RELATIVE_PATH,
  path: BELLATRIX_VRM_RELATIVE_PATH,
  format: 'vrm',
});
// Trang phục: bảo bằng lời hoặc vuốt ngang để đổi bộ, để yên lâu thì tự đổi. Không có `tu-do.json` thì giữ nguyên một bộ.
const wardrobe = useWardrobe();
const wornModelConfig = computed(() =>
  dressModel(modelConfig.value, wardrobe.outfits.value, wardrobe.selection.value),
);
let previousOutfit: Outfit | undefined;
let outfitPickedAt = -Infinity;
function getCloset(): Closet | null {
  const closet = wardrobeFor(wardrobe.outfits.value, wardrobe.selection.value, modelConfig.value.filename);
  return closet && { ...closet, previous: previousOutfit };
}
function wearOutfit(next: Outfit): void {
  previousOutfit = getCloset()?.worn;
  wardrobe.select(next.nhanVat, next.id);
}
function pickOutfit(next: Outfit): void {
  outfitPickedAt = Date.now();
  wearOutfit(next);
}
function changeOutfit(step: -1 | 1, wear = pickOutfit): void {
  const closet = getCloset();
  if (closet) wear(stepOutfit(closet.items, closet.worn, step));
}
// Hồ sơ trình duyệt của cốc nằm trong RAM nên cầu nối nhớ hộ bộ đang mặc. Chỉ nhận bộ đã nhớ ở lần nối
// đầu; nối lại giữa chừng thì bộ trên màn mới hơn.
let bridgeRemembersOutfit = false;
function handleOutfitMemory(selection: Record<string, string>): void {
  if (!bridgeRemembersOutfit) {
    for (const [nhanVat, id] of Object.entries(selection)) wardrobe.select(nhanVat, id);
  }
  bridgeRemembersOutfit = true;
  sendOutfitMemory();
}
function sendOutfitMemory(): void {
  if (!bridgeRemembersOutfit || activeTransport.state !== 'connected') return;
  activeTransport.sendControl({ type: 'outfit_changed', selection: { ...wardrobe.selection.value } });
}
watch(wardrobe.selection, sendOutfitMemory);
function handleModelLoadFailed({ failed, displayed }: { failed: string; displayed: string | null }): void {
  wardrobe.revert(failed, displayed, modelConfig.value.filename);
}
const bridgeStatus = ref<CupControlStatusInbound | null>(null);
const bridgeError = ref<CupControlErrorInbound | null>(null);

const epochGate = new SpeakerEpochGate();
const MAX_PENDING_SPEAKER_ACKS = 256;
/** Chờ động tác ngủ và chuyển cảnh tối dần xong rồi mới hạ nhịp vẽ, để không thấy giật. */
const CUP_REST_DELAY_MS = 20_000;
const pendingSpeakerAcks: Array<{ turnEpoch: number; chunkSeq: number }> = [];
let outboundSeqId = 1;
const nextSeqId = (): number => {
  const id = outboundSeqId;
  outboundSeqId = (outboundSeqId + 1) >>> 0 || 1;
  return id;
};

const speaker = useSpeakerPlayback({
  channel: '[Cup]',
  preRollBufferSec: 0.04,
  useMasterGain: false,
  enableAnalyser: true,
  onChunkScheduled: ({ startTimeSec, durationSec }) => {
    noteChunkScheduled(startTimeSec, durationSec);
    engineRef.value?.scheduleChunk?.(startTimeSec, durationSec);
    while (pendingSpeakerAcks.length > 0 && !epochGate.accepts(pendingSpeakerAcks[0].turnEpoch)) {
      pendingSpeakerAcks.shift();
    }
    const ackTarget = pendingSpeakerAcks.shift();
    if (ackTarget && activeTransport.state === 'connected') {
      try {
        activeTransport.sendFrame(nextSeqId(), {
          type: 'ack_playing',
          data: {
            turn_epoch: ackTarget.turnEpoch,
            played_seq_id: ackTarget.chunkSeq,
          },
        });
      } catch (err) {
        logger.warn(
          '[Cup]',
          `Không gửi được ACK_PLAYING: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  },
  onPlaybackStarted: () => {
    setVisemeClock(() => speaker.getContext()?.currentTime ?? null);
    const ctx = speaker.getContext();
    if (ctx && engineRef.value?.syncClock) {
      engineRef.value.syncClock(calculateClockOffset(ctx));
    }
    const analyser = speaker.getAnalyser();
    if (analyser && engineRef.value?.startAudioLipSync) {
      engineRef.value.startAudioLipSync(analyser);
    }
  },
  onQueueDrained: () => {
    engineRef.value?.notifyTurnYield?.();
    engineRef.value?.stopAudioLipSync?.();
  },
});

interface ResolvedTransport {
  transport: CupTransport;
  demoMockStatus: CupControlStatusInbound | null;
  demoCameraNotice: boolean;
  wsUrl?: string;
  initialToken?: string;
  autoReconnect?: boolean;
}

function parseDemoMockStatus(params: URLSearchParams): CupControlStatusInbound {
  const raw = params.get('demoState') ?? 'connected';
  const valid: CupBridgeConnectionStatus[] = ['connected', 'reconnecting', 'unpaired', 'connecting', 'pairing'];
  const connection: CupBridgeConnectionStatus = valid.includes(raw as CupBridgeConnectionStatus)
    ? (raw as CupBridgeConnectionStatus)
    : 'connected';
  const paired = connection !== 'unpaired' && connection !== 'pairing';
  return {
    type: 'status',
    connection,
    paired,
    server_host: paired ? '192.168.1.25' : null,
    server_port: paired ? 9443 : null,
    attempt: connection === 'reconnecting' ? 3 : undefined,
    backoff_ms: connection === 'reconnecting' ? 4000 : undefined,
  };
}

function resolveDefaultTransport(): ResolvedTransport {
  if (props.transport) return { transport: props.transport, demoMockStatus: null, demoCameraNotice: false };

  const explicitToken = props.token?.trim() ?? '';
  const rawDevToken = import.meta.env.DEV
    ? (import.meta.env as Record<string, string | boolean | undefined>).VITE_LIVA_CUP_TOKEN
    : undefined;
  const token =
    explicitToken ||
    readCupSessionToken({
      isDev: import.meta.env.DEV,
      devToken: typeof rawDevToken === 'string' ? rawDevToken : undefined,
    });

  let wsUrl = props.wsUrl ?? DEFAULT_CUP_BRIDGE_WS_URL;
  let useMock = false;
  let demoMockStatus: CupControlStatusInbound | null = null;
  let demoCameraNotice = false;

  if (
    !props.wsUrl &&
    token &&
    typeof window !== 'undefined' &&
    window.location?.host &&
    window.location.port !== '' &&
    window.location.port !== '5173'
  ) {
    const isHttp = window.location.protocol === 'http:' || window.location.protocol === 'https:';
    const isLoopbackHost = LOOPBACK_PREVIEW_HOSTS.has(window.location.hostname.toLowerCase());
    if (isHttp && isLoopbackHost) {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${wsProto}//${window.location.host}/ws`;
    }
  }

  if (typeof window !== 'undefined' && window.location?.search) {
    const params = new URLSearchParams(window.location.search);
    if (import.meta.env.DEV && !props.wsUrl && params.get('ws')) {
      wsUrl = params.get('ws') ?? wsUrl;
    }
    const isLoopbackPreview = LOOPBACK_PREVIEW_HOSTS.has(window.location.hostname.toLowerCase());
    // Chỉ cho phép ?mock=1 khi đang chạy cục bộ và KHÔNG có token cầu nối thật (an toàn cho vite preview).
    if (params.get('mock') === '1' && !token && (import.meta.env.DEV || isLoopbackPreview)) {
      useMock = true;
      demoMockStatus = parseDemoMockStatus(params);
      demoCameraNotice = params.get('demoCameraNotice') === '1';
    }
  }

  if (useMock) {
    return { transport: new MockCupTransport(), demoMockStatus, demoCameraNotice };
  }
  return {
    transport: new WebSocketCupTransport({ url: wsUrl, token }),
    demoMockStatus: null,
    demoCameraNotice: false,
    wsUrl,
    initialToken: token,
    autoReconnect: true,
  };
}

const resolvedTransport = resolveDefaultTransport();
let activeTransport = resolvedTransport.transport;
let reconnectController: CupBridgeReconnectController | null = null;
let mockHarnessInstalled = false;
const transportState = ref<CupConnectionState>(activeTransport.state);
const hasEverConnected = ref(false);
const connectFailed = ref(false);

const uiState = computed(() =>
  deriveCupUiState(transportState.value, bridgeStatus.value, hasEverConnected.value, connectFailed.value),
);
const isSleeping = computed(() => uiState.value.isSleeping);

// ── Chế độ không viền (cupBorderless.ts): trên cốc thật không vẽ gì chạy dọc mép màn ──
const cupUiMode = resolveCupUiMode({ profile: renderProfileConfig.profile });
const isBorderless = cupUiMode === 'borderless';
const isStatusBarVisible = computed(() =>
  isCupStatusBarVisible({
    uiMode: cupUiMode,
    connectionState: uiState.value.connectionState,
    paired: uiState.value.paired,
  }),
);

// ── Nút nói (bấm để nói, giữ >= 650 ms để tắt/mở mic) & trạng thái khoá mic từ cầu nối (M34) ──
const micMode = ref<CupMicMode>('idle');
const isPressingTalk = ref(false);
const isBridgeMicMuted = computed(() => bridgeStatus.value?.mic_muted === true);
const effectiveMicMode = computed<CupMicMode>(() => (isBridgeMicMuted.value ? 'muted' : micMode.value));
const isMicMuted = computed(() => effectiveMicMode.value === 'muted');
const talkController = new CupTalkButtonController({
  onModeChange: (next) => {
    micMode.value = next;
  },
});

watch(isBridgeMicMuted, (muted) => {
  if (muted) {
    talkController.forceIdleIfTalking();
  }
});

const micButtonLabel = computed(() => {
  if (isBridgeMicMuted.value || micMode.value === 'muted') return t('cup_talk_muted');
  if (micMode.value === 'talking') return t('cup_talk_talking');
  return t('cup_talk_idle');
});

const micButtonHint = computed(() => {
  if (isBridgeMicMuted.value) return t('cup_talk_hint_hw_muted');
  if (micMode.value === 'muted') return t('cup_talk_hint_muted');
  if (micMode.value === 'talking') return t('cup_talk_hint_talking');
  return t('cup_talk_hint_idle');
});

function onTalkPressStart(): void {
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  if (isBridgeMicMuted.value) return;
  isPressingTalk.value = true;
  talkController.pressStart();
}

function onTalkPressEnd(): void {
  if (!isPressingTalk.value) return;
  isPressingTalk.value = false;
  talkController.pressEnd();
}

function onTalkPressCancel(): void {
  isPressingTalk.value = false;
  talkController.pressCancel();
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function handleWindowKeyDown(event: KeyboardEvent): void {
  if (isEditableElement(event.target)) return;
  amoledGuard.notifyInteraction();
  if (isPairFormOpen.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closePairForm();
    }
    return;
  }
  const infoAction = resolveInfoShortcutAction(event, isInfoOpen.value);
  if (infoAction === 'toggle') {
    event.preventDefault();
    toggleInfoPanel();
    return;
  }
  if (infoAction === 'close') {
    event.preventDefault();
    closeInfoPanel();
    return;
  }
  if (
    shouldOpenPairFormOnKeyDown(event, {
      isUnpaired: isCupUnpaired.value,
      isFormOpen: isPairFormOpen.value,
      isInfoOpen: isInfoOpen.value,
    })
  ) {
    event.preventDefault();
    const initialChar = event.key.length === 1 && /^[A-Za-z0-9.]$/.test(event.key) ? event.key : '';
    openPairForm(null, initialChar);
    return;
  }
  if (event.code !== 'Space' || event.repeat) return;
  event.preventDefault();
  onTalkPressStart();
}

function handleWindowKeyUp(event: KeyboardEvent): void {
  if (event.code !== 'Space' || isEditableElement(event.target)) return;
  event.preventDefault();
  onTalkPressEnd();
}

function handleWindowBlur(): void {
  onTalkPressCancel();
}

/** Gửi khung PCM 16 kHz (`MIC_IN`) khi ở đường online (đang bấm nói, kết nối PC) hoặc chế độ ngoại tuyến bật (K280). */
const speechPauseDetector = createSpeechPauseDetector();

const micCaptureDecision = computed<CupMicCaptureDecision>(() =>
  shouldCaptureCupMic({
    effectiveMicMode: effectiveMicMode.value,
    bridgeConnectionState: uiState.value.connectionState,
    transportState: transportState.value,
    isSleeping: isSleeping.value,
    offlineMicFlagEnabled: offlineMicEnabled.value,
    offlineModeStatus: offlineModeStatus.value,
  }),
);

function sendMicSamples(samples: number[], timestampMs: number = Date.now()): boolean {
  if (activeTransport.state !== 'connected') return false;
  const decision = micCaptureDecision.value;
  if (!decision.capture) return false;
  if (decision.mode === 'online' && (brainState.value === 'listening' || effectiveMicMode.value === 'talking')) {
    const pauseResult = speechPauseDetector.feedPcm16(samples, timestampMs);
    if (pauseResult.pauseDetected) {
      engineRef.value?.notifyUserSpeechPause?.(pauseResult.pauseDurationMs);
    }
  }
  try {
    activeTransport.sendFrame(nextSeqId(), {
      type: 'mic_in',
      data: { timestamp_ms: timestampMs, samples },
    });
    return true;
  } catch (err) {
    logger.warn('[Cup]', `Không gửi được khung MIC_IN: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

const isHardwareAecEnabled = computed(() => hasHardwareAecCapability(bridgeStatus.value));

const micCapture = createCupMicCapture({
  onSamples: (samples, timestampMs) => {
    sendMicSamples(samples, timestampMs);
  },
  onError: (err) => {
    logger.warn('[Cup]', `Lỗi thu micro cốc: ${err instanceof Error ? err.message : String(err)}`);
  },
  hardwareAec: () => bridgeStatus.value,
});

watch(
  [micCaptureDecision, isHardwareAecEnabled],
  ([decision, nextHwAec], [, prevHwAec]) => {
    if (decision.capture) {
      if (prevHwAec !== undefined && nextHwAec !== prevHwAec && micCapture.isCapturing?.()) {
        micCapture.stop();
      }
      void micCapture.start();
    } else {
      micCapture.stop();
    }
  },
  { flush: 'post' },
);

// ── Nhận diện hiện diện (`PRESENCE`, khử rung 500 ms / 15 000 ms, không gửi ảnh) ──
const faceTracking = props.faceTracking ?? useFaceTracking();
const presenceState = ref<PresenceState | 'unknown'>('unknown');
const isPresenceCameraOn = computed(() => Boolean(unref(faceTracking.isTracking)));

const presenceTracker = new CupPresenceTracker({
  onEmit: (payload: PresenceData) => {
    presenceState.value = payload.state;
    if (activeTransport.state !== 'connected' || uiState.value.connectionState !== 'connected') {
      return;
    }
    try {
      activeTransport.sendFrame(nextSeqId(), { type: 'presence', data: payload });
    } catch (err) {
      logger.warn('[Cup]', `Không gửi được sự kiện PRESENCE: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
});

const presenceLabel = computed(() => {
  if (!isPresenceCameraOn.value) return t('cup_presence_off');
  if (presenceState.value === 'present') return t('cup_presence_present');
  if (presenceState.value === 'away') return t('cup_presence_away');
  return t('cup_presence_watching');
});

async function togglePresenceCamera(): Promise<void> {
  amoledGuard.notifyInteraction();
  if (unref(faceTracking.isTracking)) {
    faceTracking.stopTracking();
    presenceTracker.reset();
    presenceState.value = 'unknown';
    return;
  }
  const videoEl = presenceVideoRef.value;
  if (!videoEl) return;
  await faceTracking.startTracking(videoEl);
}

watch(
  () => {
    const tracking = Boolean(unref(faceTracking.isTracking));
    const data = unref(faceTracking.faceData);
    return [tracking, Boolean(data?.isDetected), data?.confidence ?? 0] as const;
  },
  ([tracking, isDetected, confidence]) => {
    if (!tracking) return;
    presenceTracker.feed({ isDetected, confidence });
  },
);

function getOrCreateParallaxController(): CupOffAxisParallaxController {
  if (!parallaxController) {
    parallaxController = new CupOffAxisParallaxController(resolvedParallaxConfig);
  }
  return parallaxController;
}

/**
 * Cập nhật một nhịp thị sai lệch trục (KD16 / A8).
 * Khi cờ mặc định TẮT (`parallaxEnabled === false`), không gửi lệnh sang Worker (chỉ reset nếu trước đó đã bật).
 */
function stepParallaxFrame(options?: {
  readonly nowMs?: number;
  readonly detection?: FaceDetectionFrame | null;
  readonly consentOverride?: boolean;
}): CupParallaxFrameOutput | null {
  if (!parallaxEnabled.value) {
    if (parallaxEverActivated) {
      parallaxController?.reset();
      parallaxOutput.value = null;
      engineRef.value?.setOffAxisParallax?.(null);
      parallaxEverActivated = false;
    }
    return null;
  }

  const nowMs = options?.nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const consentGranted =
    typeof options?.consentOverride === 'boolean'
      ? options.consentOverride && !isSleeping.value
      : isPresenceCameraOn.value && !isSleeping.value;
  const shutterClosed = Boolean(props.shutterClosed);
  const detection =
    options?.detection !== undefined
      ? options.detection
      : consentGranted && !shutterClosed
        ? extractParallaxDetectionFromFaceData(
            unref(faceTracking.faceData),
            nowMs,
            resolvedParallaxConfig.camera,
            resolvedParallaxConfig.averageFaceWidthMm,
            resolvedParallaxConfig.assumedViewerDistanceMm,
          )
        : null;

  const ctrl = getOrCreateParallaxController();
  const out = ctrl.update({
    nowMs,
    privacy: { consentGranted, shutterClosed },
    detection,
    lyraSpeaking: isBrainSpeaking.value,
    parallaxEnabled: true,
  });
  parallaxEverActivated = true;
  parallaxOutput.value = out;

  const payload = buildCameraParallaxPayload(out, resolvedParallaxConfig);
  engineRef.value?.setOffAxisParallax?.(payload);
  if (out.cameraIndicatorActive) {
    const { yawDeg, pitchDeg } = gazeRigToLookAtDegrees(out.gazeRig);
    engineRef.value?.updateLookAt?.(yawDeg, pitchDeg);
  } else {
    engineRef.value?.updateLookAt?.(0, 0);
  }
  return out;
}

let hasQueuedAudio = false;
const activeExpression = ref<CupExpressionName>('neutral');
const cameraNotice = ref<CupCameraNoticeState>({
  visible: false,
  phase: 'idle',
  message: '',
});
const cameraNoticeText = computed(() => {
  const msg = cameraNotice.value.message;
  if (
    msg === cupViVN.cup_camera_notice_preparing ||
    msg === cupEnUS.cup_camera_notice_preparing
  ) {
    return t('cup_camera_notice_preparing');
  }
  if (
    msg === cupViVN.cup_camera_notice_capturing ||
    msg === cupEnUS.cup_camera_notice_capturing
  ) {
    return t('cup_camera_notice_capturing');
  }
  return msg;
});

// ── Uỷ quyền MCP từ `liva-cup-bridge` (`QD-D21-CUP-MCP` Phương án C) ──────────
const mcpDelegate = new CupMcpUiDelegate({
  cameraToolEnabled: props.cameraToolEnabled ?? DEFAULT_CAMERA_TOOL_ENABLED,
  applyExpression: (emotion, intensity, holdMs) => {
    activeExpression.value = emotion;
    engineRef.value?.setExpression?.(emotion, intensity, holdMs);
    const clip = resolveLyraClipForEmotion(emotion);
    if (clip) {
      engineRef.value?.playGesture?.(clip);
    }
  },
  getUiState: () => ({
    sleeping: isSleeping.value,
    connectionState: uiState.value.connectionState,
    paired: uiState.value.paired,
    presenceState: presenceState.value,
    activeExpression: activeExpression.value,
    cameraNoticeVisible: cameraNotice.value.visible,
    shutterClosed: props.shutterClosed ?? false,
  }),
  wardrobe: { closet: getCloset, wear: pickOutfit },
  onCameraNoticeChange: (next) => {
    cameraNotice.value = next;
  },
  captureFrame: props.capturePhotoFrame,
});

async function handleMcpUiRequest(request: CupControlMcpUiRequestInbound): Promise<void> {
  const response = await mcpDelegate.handleRequest(request);
  if (!isMounted || activeTransport.state !== 'connected') return;
  try {
    activeTransport.sendControl(response);
  } catch (err) {
    logger.warn(
      '[Cup]',
      `Không gửi được mcp_ui_response (${request.req_id}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Phần 3 (D27): Đèn báo "đang nghe", tối màn theo PRESENCE & trang thông tin nhỏ ──
const brainState = ref<BrainState | null>(null);
const cupTimerOverlay = ref<Exclude<CupTimerBannerState, { mode: 'clear' }> | null>(null);
const dismissCupTimerOverlay = () => {
  cupTimerOverlay.value = null;
};
const listeningIndicator = computed(() =>
  deriveCupListeningIndicator({
    micMode: effectiveMicMode.value,
    brainState: brainState.value,
    isSleeping: isSleeping.value,
    connectionState: uiState.value.connectionState,
  }),
);
const isBrainThinking = computed(
  () =>
    !isSleeping.value &&
    uiState.value.connectionState === 'connected' &&
    brainState.value === 'thinking',
);
const isBrainSpeaking = computed(
  () =>
    !isSleeping.value &&
    uiState.value.connectionState === 'connected' &&
    brainState.value === 'speaking',
);

watch(
  () => {
    const data = unref(faceTracking.faceData);
    return [
      parallaxEnabled.value,
      isPresenceCameraOn.value,
      isSleeping.value,
      Boolean(props.shutterClosed),
      isBrainSpeaking.value,
      Boolean(data?.isDetected),
      data?.faceBox?.centerX ?? -1,
      data?.faceBox?.centerY ?? -1,
      data?.faceBox?.faceWidth ?? -1,
    ] as const;
  },
  ([enabled]) => {
    if (!enabled && !parallaxEverActivated) return;
    stepParallaxFrame();
  },
);
const micMutedLabel = computed(() => t('cup_mic_muted_label'));
const micMutedDetail = computed(() => {
  if (isBridgeMicMuted.value) return t('cup_mic_muted_hw');
  return isPiProfile ? t('cup_mic_muted_ui_pi') : t('cup_mic_muted_ui');
});
const speakingLabel = computed(() => t('cup_speaking_label'));
const speakingDetail = computed(() => t('cup_speaking_detail'));
const sleepText = computed(() => t('cup_sleep_text'));
const presenceDimHint = computed(() =>
  isPiProfile ? t('cup_presence_dim_hint_pi') : t('cup_presence_dim_hint'),
);
const isCupErrorState = computed(
  () =>
    !isSleeping.value &&
    (Boolean(bridgeError.value) || uiState.value.connectionState === 'unpaired'),
);

/**
 * Tông màu trạng thái thống nhất (K223) đọc từ nguồn duy nhất `packages/liva-common/status-colors.json`.
 * Ưu tiên: tắt mic > ngủ > lỗi > đang nghe > đang nghĩ > đang nói > rảnh.
 */
const activeCupStatus = computed<CupStatusPresetName>(() => {
  if (isMicMuted.value) return 'muted';
  if (isSleeping.value) return 'sleep';
  if (isCupErrorState.value) return 'alert';
  if (listeningIndicator.value.active) return 'listening';
  if (isBrainThinking.value) return 'thinking';
  if (isBrainSpeaking.value) return 'speaking';
  return 'idle';
});

const outfitTimer = setInterval(() => {
  if (activeCupStatus.value !== 'idle' || isInfoOpen.value) return;
  if (Date.now() - outfitPickedAt >= OUTFIT_KEEP_PICKED_MS) changeOutfit(1, wearOutfit);
}, OUTFIT_IDLE_CHANGE_MS);
onUnmounted(() => clearInterval(outfitTimer));

const activeStatusColor = computed(() => resolveCupStatusColor(activeCupStatus.value));

const CUP_PALETTE_CSS_VARS: Readonly<Record<string, string>> = {
  '--cup-idle-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.idle.rgb),
  '--cup-idle-hex': CUP_STATUS_PALETTE.states.idle.hex ?? '#6EB4FF',
  '--cup-listening-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.listening.rgb),
  '--cup-listening-hex': CUP_STATUS_PALETTE.states.listening.hex ?? '#28DCB4',
  '--cup-thinking-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.thinking.rgb),
  '--cup-thinking-hex': CUP_STATUS_PALETTE.states.thinking.hex ?? '#A06EFF',
  '--cup-speaking-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.speaking.rgb),
  '--cup-speaking-hex': CUP_STATUS_PALETTE.states.speaking.hex ?? '#3CC8FF',
  '--cup-muted-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.muted.rgb),
  '--cup-muted-hex': CUP_STATUS_PALETTE.states.muted.hex ?? '#DC1428',
  '--cup-alert-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.alert.rgb),
  '--cup-alert-hex': CUP_STATUS_PALETTE.states.alert.hex ?? '#FF4614',
  '--cup-sleep-rgb': formatRgbCssTuple(CUP_STATUS_PALETTE.states.sleep.rgb),
  '--cup-sleep-hex': CUP_STATUS_PALETTE.states.sleep.hex ?? '#3C4B82',
};

const screenDimmer = new CupScreenDimmerController({
  dimStartDelayMs: props.awayDimStartMs,
  deepDimDelayMs: props.awayDeepDimMs,
  onChange: (next) => {
    dimSnapshot.value = next;
  },
});
const dimSnapshot = ref<CupScreenDimSnapshot>(screenDimmer.getSnapshot());
const isPresenceDimmed = computed(() => dimSnapshot.value.isDimmed && !isSleeping.value);

// ── Chống lưu ảnh AMOLED (D49): dịch điểm ảnh vòng tròn + mờ phần tử tĩnh khi rảnh ──
const amoledGuard = new CupAmoledGuardController({
  shiftIntervalMs: props.amoledShiftIntervalMs,
  shiftRadiusPx: props.amoledShiftRadiusPx,
  staticFadeIdleMs: props.amoledStaticFadeIdleMs,
  autoStart: false,
  onChange: (next) => {
    amoledSnapshot.value = next;
  },
});
const amoledSnapshot = ref<CupAmoledGuardSnapshot>(amoledGuard.getSnapshot());
const stageModeOverride = ref<CupStageMode | null>(null);
const stageMode = computed<CupStageMode>(() =>
  deriveCupStageMode({
    isSleeping: isSleeping.value,
    presenceState: presenceState.value,
    dimLevel: dimSnapshot.value.level,
    overrideMode: stageModeOverride.value,
  }),
);
const stageDrift = ref<CupStageDriftSnapshot>(
  computeCupStageDrift(0, stageMode.value, amoledSnapshot.value),
);
function handleStageDriftChange(next: CupStageDriftSnapshot): void {
  stageDrift.value = next;
}
const stageAvatarDriftStyle = computed<Record<string, string>>(() => ({
  transform: `translate3d(calc(var(--cup-stage-unit, 1px) * ${stageDrift.value.driftX}), calc(var(--cup-stage-unit, 1px) * ${stageDrift.value.driftY}), 0)`,
  opacity: String(stageDrift.value.avatarOpacity),
}));
const amoledFrameStyle = computed<Record<string, string>>(() => ({
  ...CUP_PALETTE_CSS_VARS,
  transform: `translate3d(${amoledSnapshot.value.shiftX}px, ${amoledSnapshot.value.shiftY}px, 0)`,
  '--cup-amoled-static-opacity': String(amoledSnapshot.value.staticElementsOpacity),
  '--cup-status-rgb': formatRgbCssTuple(activeStatusColor.value.rgb),
  '--cup-status-hex': activeStatusColor.value.hex ?? '#6EB4FF',
  '--cup-stage-hud-x': `${stageDrift.value.hudShiftX}px`,
  '--cup-stage-hud-y': `${stageDrift.value.hudShiftY}px`,
  '--cup-stage-hud-breath': String(stageDrift.value.hudBreathFactor),
}));

function wakeScreen(): void {
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
}

watch(presenceState, (next) => {
  screenDimmer.updatePresence(next);
});

watch(
  () => listeningIndicator.value.active || brainState.value === 'speaking',
  (active) => {
    if (active) {
      screenDimmer.wakeByInteraction();
      amoledGuard.notifyStateChange();
    }
  },
);

watch(
  () => [
    uiState.value.connectionState,
    uiState.value.paired,
    effectiveMicMode.value,
    brainState.value,
    isSleeping.value,
  ],
  () => {
    amoledGuard.notifyStateChange();
  },
);

const isInfoOpen = ref(false);
const infoGesture = new CupInfoGestureDetector();
const cupHostDisplay = computed(() => {
  if (typeof window !== 'undefined' && window.location?.host) {
    return window.location.host;
  }
  return '127.0.0.1:9444';
});
const infoSnapshot = computed(() =>
  buildCupInfoSnapshot({
    bridgeStatus: bridgeStatus.value,
    uiState: uiState.value,
    cupHost: cupHostDisplay.value,
    appVersion: props.appVersion ?? CUP_APP_VERSION,
  }),
);

function openInfoPanel(): void {
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  isInfoOpen.value = true;
}

function closeInfoPanel(): void {
  isInfoOpen.value = false;
}

function toggleInfoPanel(): void {
  if (isInfoOpen.value) {
    closeInfoPanel();
  } else {
    openInfoPanel();
  }
}

function getFrameRelativePoint(event: PointerEvent): { x: number; y: number } {
  const rect = frameRef.value?.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    return { x: event.clientX, y: event.clientY };
  }
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

let swipeStart: GesturePoint | null = null;

function handleFramePointerDown(event: PointerEvent): void {
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  swipeStart = getFrameRelativePoint(event);
  infoGesture.beginSwipe(swipeStart);
}

function handleFramePointerUp(event: PointerEvent): void {
  const end = getFrameRelativePoint(event);
  const step = isInfoOpen.value || isSleeping.value ? 0 : outfitSwipeStep(swipeStart, end);
  swipeStart = null;
  if (step) changeOutfit(step);
  const action = infoGesture.endSwipe(end, isInfoOpen.value);
  if (action === 'open') {
    openInfoPanel();
  } else if (action === 'close') {
    closeInfoPanel();
  }
}

function handleFramePointerCancel(): void {
  swipeStart = null;
  infoGesture.cancelSwipe();
}

function handleStatusBarTap(): void {
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  if (infoGesture.recordTopTap() === 'toggle') {
    toggleInfoPanel();
  }
}

// ── Ngủ / tự tỉnh khi mất hoặc phục hồi kết nối LIVA (GĐ5) ───────────────────
watch(isSleeping, (sleeping, wasSleeping) => {
  if (sleeping) {
    micCapture.stop();
    brainState.value = null;
    subtitleText.value = null;
    talkController.forceIdleIfTalking();
    pendingSpeakerAcks.length = 0;
    if (hasQueuedAudio) {
      speaker.flush();
      hasQueuedAudio = false;
    }
    resetVisemes();
    setAvatarRimState('idle');
    engineRef.value?.setThinking?.(false);
    engineRef.value?.setListening?.(false);
    engineRef.value?.setSpeaking?.(false);
    activeExpression.value = 'relaxed';
    engineRef.value?.setExpression?.('relaxed');
    engineRef.value?.playGesture?.('sleep_in');
  } else if (wasSleeping) {
    activeExpression.value = 'neutral';
    engineRef.value?.setExpression?.('neutral');
    engineRef.value?.playGesture?.('wake_up');
  }
});

// ── Vẽ chậm khi ngủ ──────────────────────────────────────────────────────────
// Lúc ngủ màn gần đen và không ai trò chuyện, nhưng nhân vật và nền hạt vẫn vẽ hết nhịp: Pi 5 bận ~60 % GPU
// suốt thời gian chờ LIVA. Đợi động tác `sleep_in` chạy xong rồi mới hạ; tỉnh thì trả nhịp đủ ngay lập tức.
const isStageResting = ref(false);
let restTimer: ReturnType<typeof setTimeout> | null = null;
function setStageResting(resting: boolean): void {
  if (restTimer !== null) {
    clearTimeout(restTimer);
    restTimer = null;
  }
  isStageResting.value = resting;
  // Cờ chung này tới được cả hai đường vẽ: worker (qua useAvatarWorkerBridge) lẫn luồng chính (use3DModel).
  (globalThis as unknown as Record<string, unknown>).LIVA_AVATAR_DEMOTE_LEVEL = resting
    ? 'rest'
    : 'normal';
}
watch(
  isSleeping,
  (sleeping) => {
    if (!sleeping) {
      if (isStageResting.value || restTimer !== null) setStageResting(false);
      return;
    }
    if (restTimer === null && !isStageResting.value) {
      restTimer = setTimeout(() => setStageResting(true), CUP_REST_DELAY_MS);
    }
  },
  { immediate: true },
);
onUnmounted(() => {
  if (isStageResting.value || restTimer !== null) setStageResting(false);
});

// ── Ghép đôi không chạm K251: camera tắt cứng lúc unpaired, chỉ mở sau pairing_camera_open ──
const isCupUnpaired = computed(
  () => uiState.value.connectionState === 'unpaired' && !uiState.value.paired,
);
const pairingArmActive = ref(false);
const pairingArmRemainingSec = ref(0);
let pairingArmTimer: ReturnType<typeof setTimeout> | null = null;
let pairingArmTickTimer: ReturnType<typeof setInterval> | null = null;
let pairingArmDeadlineMs = 0;

const pairingCameraState = ref<CupQrScannerSnapshot>({
  active: false,
  phase: 'idle',
  source: null,
  remainingMs: 0,
  totalMs: 0,
  lastErrorCode: null,
});
const pairingCameraRemainingSec = computed(() =>
  Math.max(1, Math.ceil(pairingCameraState.value.remainingMs / 1000)),
);
const pairingBannerMessage = ref<{ kind: 'info' | 'error'; text: string } | null>(null);
const isPairFormOpen = ref(false);
const pairFormSubmitting = ref(false);
const pairFormNotice = ref<string | null>(null);
const pairFormError = ref<string | null>(null);
const pairFormInitialChar = ref('');

function clearPairingArmTimers(): void {
  if (pairingArmTimer !== null) {
    clearTimeout(pairingArmTimer);
    pairingArmTimer = null;
  }
  if (pairingArmTickTimer !== null) {
    clearInterval(pairingArmTickTimer);
    pairingArmTickTimer = null;
  }
  pairingArmActive.value = false;
  pairingArmRemainingSec.value = 0;
}

function sendPairingCameraCancel(): void {
  if (activeTransport.state !== 'connected') return;
  try {
    activeTransport.sendControl({ type: 'pairing_camera_cancel' });
  } catch (err) {
    logger.warn(
      '[Cup]',
      `Không gửi được pairing_camera_cancel: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function openPairForm(notice: string | null = null, initialChar = ''): void {
  if (!isCupUnpaired.value) return;
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  pairFormNotice.value = notice;
  pairFormError.value = null;
  pairFormSubmitting.value = false;
  pairFormInitialChar.value = initialChar;
  isPairFormOpen.value = true;
}

function closePairForm(): void {
  isPairFormOpen.value = false;
  pairFormSubmitting.value = false;
  pairFormNotice.value = null;
  pairFormError.value = null;
  pairFormInitialChar.value = '';
}

function handlePairingQrDetected(parsed: ParsedPairingQr): void {
  clearPairingArmTimers();
  pairingBannerMessage.value = { kind: 'info', text: t('cup_pair_submitting') };
  if (activeTransport.state === 'connected') {
    try {
      activeTransport.sendControl({
        type: 'pair_submit',
        host: parsed.host,
        port: parsed.port,
        code: parsed.code,
        server_fp: parsed.serverFp,
      });
    } catch {
      pairingBannerMessage.value = { kind: 'error', text: t('cup_pair_failed') };
    }
    sendPairingCameraCancel();
  }
}

const qrScannerOptions: CupQrScannerOptions = {
  onStateChange: (next) => {
    pairingCameraState.value = next;
  },
  onPairingQr: handlePairingQrDetected,
  onInvalidQr: () => {
    pairingBannerMessage.value = { kind: 'error', text: t('cup_pair_camera_invalid_qr') };
  },
  onTimeout: () => {
    pairingBannerMessage.value = { kind: 'info', text: t('cup_pair_camera_timeout') };
    sendPairingCameraCancel();
  },
  onCameraUnavailable: () => {
    pairingBannerMessage.value = { kind: 'error', text: t('cup_pair_camera_no_device') };
    sendPairingCameraCancel();
    if (isCupUnpaired.value) {
      openPairForm(t('cup_pair_camera_no_device'));
    }
  },
  onError: () => {
    pairingBannerMessage.value = { kind: 'error', text: t('cup_pair_camera_error') };
    sendPairingCameraCancel();
  },
};

const qrScanner: CupQrScannerLike = props.qrScannerFactory
  ? props.qrScannerFactory(qrScannerOptions)
  : new CupQrScannerController(qrScannerOptions);

function closePairingCameraAndArm(reason: string, notifyBridge = false): void {
  const wasActive = pairingCameraState.value.active || pairingArmActive.value;
  clearPairingArmTimers();
  qrScanner.stop(reason);
  if (notifyBridge && wasActive) {
    sendPairingCameraCancel();
  }
}

function handlePairingCameraArm(ttlMs: number): void {
  const gate = evaluatePairingCameraGate({
    connectionState: uiState.value.connectionState,
    paired: uiState.value.paired,
    micMuted: isMicMuted.value,
    shutterClosed: Boolean(props.shutterClosed),
    ttlMs: clampPairingArmTtlMs(ttlMs),
  });
  if (!gate.allowed) {
    clearPairingArmTimers();
    return;
  }
  const armTtlMs = clampPairingArmTtlMs(ttlMs);
  clearPairingArmTimers();
  pairingBannerMessage.value = null;
  pairingArmActive.value = true;
  pairingArmDeadlineMs = Date.now() + armTtlMs;
  pairingArmRemainingSec.value = Math.max(1, Math.ceil(armTtlMs / 1000));
  pairingArmTickTimer = setInterval(() => {
    const left = Math.max(0, pairingArmDeadlineMs - Date.now());
    pairingArmRemainingSec.value = Math.max(1, Math.ceil(left / 1000));
  }, 500);
  pairingArmTimer = setTimeout(() => {
    clearPairingArmTimers();
  }, armTtlMs);
}

function handlePairingCameraOpen(ttlMs: number, source: PairingCameraSource): void {
  const gate = evaluatePairingCameraGate({
    connectionState: uiState.value.connectionState,
    paired: uiState.value.paired,
    micMuted: isMicMuted.value,
    shutterClosed: Boolean(props.shutterClosed),
    ttlMs,
  });
  if (!gate.allowed) {
    closePairingCameraAndArm(`rejected_${gate.reason}`);
    sendPairingCameraCancel();
    return;
  }
  clearPairingArmTimers();
  pairingBannerMessage.value = null;
  screenDimmer.wakeByInteraction();
  amoledGuard.notifyInteraction();
  void qrScanner.open({ ttlMs: gate.ttlMs, source });
}

function handlePairFormSubmit(payload: ValidatedPairFormPayload): void {
  if (!isCupUnpaired.value) {
    closePairForm();
    return;
  }
  closePairingCameraAndArm('form_submit', true);
  pairFormSubmitting.value = true;
  pairFormError.value = null;
  pairingBannerMessage.value = { kind: 'info', text: t('cup_pair_submitting') };
  if (activeTransport.state !== 'connected') {
    pairFormSubmitting.value = false;
    pairFormError.value = t('cup_pair_failed');
    return;
  }
  try {
    activeTransport.sendControl({
      type: 'pair_submit',
      host: payload.host,
      port: payload.port,
      code: payload.code,
    });
  } catch {
    pairFormSubmitting.value = false;
    pairFormError.value = t('cup_pair_failed');
  }
}

function handleWindowPageHide(): void {
  closePairingCameraAndArm('pagehide');
}

watch(
  () => [
    uiState.value.connectionState,
    uiState.value.paired,
    isMicMuted.value,
    Boolean(props.shutterClosed),
  ] as const,
  ([conn, paired, muted, shutter]) => {
    if (conn !== 'unpaired' || paired) {
      closePairingCameraAndArm('left_unpaired');
      closePairForm();
      if (paired) {
        pairingBannerMessage.value = null;
      }
      return;
    }
    if (muted) {
      closePairingCameraAndArm('mic_muted', true);
      return;
    }
    if (shutter) {
      closePairingCameraAndArm('shutter_closed', true);
    }
  },
);

const unsubscribers: Array<() => void> = [];
let isMounted = false;
let prevHtmlBg: string | null = null;
let prevBodyBg: string | null = null;

function handleControl(message: CupControlInbound): void {
  switch (message.type) {
    case 'status':
      bridgeStatus.value = message;
      bridgeError.value = null;
      if (message.connection === 'connected') {
        hasEverConnected.value = true;
        offlineModeStatus.value = null;
      }
      if (message.connection !== 'unpaired' || message.paired) {
        closePairingCameraAndArm('status_change');
        closePairForm();
        if (message.paired) {
          pairingBannerMessage.value = null;
        }
      } else if (message.mic_muted === true) {
        closePairingCameraAndArm('mic_muted');
      }
      break;
    case 'error':
      bridgeError.value = message;
      logger.warn('[Cup]', `Bridge control error (${message.code}): ${redactPairingSecrets(message.message)}`);
      break;
    case 'pairing_result':
      closePairingCameraAndArm('pairing_result');
      pairFormSubmitting.value = false;
      if (message.ok) {
        closePairForm();
        pairingBannerMessage.value = null;
        logger.info('[Cup]', `Ghép đôi thành công (${message.device_id ?? 'cup'})`);
      } else {
        const safeMsg = redactPairingSecrets(message.message ?? '');
        pairingBannerMessage.value = { kind: 'error', text: t('cup_pair_failed') };
        if (isPairFormOpen.value) {
          pairFormError.value = t('cup_pair_failed');
        }
        logger.warn(
          '[Cup]',
          `Ghép đôi thất bại (${message.error_code ?? 'unknown'}): ${safeMsg}`,
        );
      }
      break;
    case 'pairing_camera_arm':
      handlePairingCameraArm(message.ttl_ms);
      break;
    case 'pairing_camera_open':
      handlePairingCameraOpen(message.ttl_ms, message.source);
      break;
    case 'pairing_camera_close':
      closePairingCameraAndArm(message.reason);
      break;
    case 'offline_mode_status':
      offlineModeStatus.value = message;
      break;
    case 'offline_command_result':
      offlineCommandResultController.handleInbound(message);
      break;
    case 'outfit_memory':
      handleOutfitMemory(message.selection);
      break;
    case 'mcp_ui_request':
      void handleMcpUiRequest(message);
      break;
    default:
      break;
  }
}

// Thời tiết lõi gửi; chưa có hoặc đã cũ (mất lõi) thì `cupGround` về theo giờ máy.
let cupWeatherExpiry: ReturnType<typeof setTimeout> | null = null;
function applyCupWeather(weather: GroundWeather): void {
  cupWeather.value = weather;
  if (cupWeatherExpiry) clearTimeout(cupWeatherExpiry);
  cupWeatherExpiry = setTimeout(() => {
    cupWeather.value = null;
  }, CUP_WEATHER_TTL_MS);
}
onUnmounted(() => {
  if (cupWeatherExpiry) clearTimeout(cupWeatherExpiry);
});

function handleEnvelope(envelope: BodyLinkEnvelope): void {
  const { message } = envelope;

  switch (message.type) {
    case 'viseme': {
      if (!epochGate.accepts(message.data.turn_epoch)) return;
      const cues = mapBodyLinkVisemes(message.data.visemes);
      setVisemeTimeline(cues);
      engineRef.value?.setVisemeTimeline?.(message.data.turn_epoch, cues);
      break;
    }

    case 'state': {
      const { state, detail, emotion, turn_epoch } = message.data;
      if (emotion !== undefined) {
        // Đi chung đường media nên có thể tới sau `idle`: chỉ đổi mặt (và dáng theo tâm trạng).
        if (emotion && epochGate.accepts(turn_epoch)) engineRef.value?.setExpression?.(emotion);
        break;
      }
      // Lõi nhắc lại thời tiết khi trạng thái không đổi: chỉ cập nhật nền, không đụng phụ đề hay động tác.
      const weather = parseCupWeatherDetail(detail);
      if (weather && state === brainState.value) {
        applyCupWeather(weather);
        break;
      }
      brainState.value = state;
      setAvatarRimState(mapBrainStateToRimState(state));
      engineRef.value?.setThinking?.(state === 'thinking');
      engineRef.value?.setListening?.(state === 'listening');
      engineRef.value?.setSpeaking?.(state === 'speaking');
      if (weather) applyCupWeather(weather);
      const parsedTimer = parseCupTimerDetail(detail);
      if (parsedTimer) {
        cupTimerOverlay.value = parsedTimer.mode === 'clear' ? null : parsedTimer;
      } else {
        subtitleText.value = extractCupSubtitleFromStateDetail(state, detail);
        if (state === 'speaking' && subtitleText.value) {
          engineRef.value?.setSpeechText?.(subtitleText.value);
        }
      }
      if (state === 'interrupted') {
        pendingSpeakerAcks.length = 0;
        speaker.flush();
        resetVisemes();
        engineRef.value?.setSpeaking?.(false);
        engineRef.value?.flush?.();
        engineRef.value?.onBargeIn?.();
      }
      if (state !== 'listening') {
        speechPauseDetector.reset();
      }
      break;
    }

    case 'speaker_out': {
      if (!epochGate.accepts(message.data.turn_epoch)) return;
      if (message.data.samples.length === 0 || message.data.sample_rate <= 0) return;
      const payload = encodeSpeakerPayloadFromBodyLink(message.data);
      if (pendingSpeakerAcks.length >= MAX_PENDING_SPEAKER_ACKS) {
        pendingSpeakerAcks.shift();
      }
      pendingSpeakerAcks.push({
        turnEpoch: message.data.turn_epoch,
        chunkSeq: message.data.chunk_seq,
      });
      hasQueuedAudio = true;
      void speaker.enqueueSpeakerPayload(payload);
      break;
    }

    case 'flush': {
      epochGate.observeFlush(message.data.min_turn_epoch);
      pendingSpeakerAcks.length = 0;
      subtitleText.value = null;
      resetVisemes();
      hasQueuedAudio = false;
      speaker.flush();
      engineRef.value?.setSpeaking?.(false);
      engineRef.value?.flush?.();
      if (message.data.reason === 'barge_in') {
        engineRef.value?.onBargeIn?.();
      }
      break;
    }

    default:
      break;
  }
}

onMounted(() => {
  isMounted = true;
  initFontSize();
  unsubscribers.push(attachFontSizeStorageSync());
  amoledGuard.start();
  if (renderProfileConfig.profile === 'pi' && typeof document !== 'undefined') {
    prevHtmlBg = document.documentElement.style.backgroundColor;
    document.documentElement.style.backgroundColor = AMOLED_TRUE_BLACK_HEX;
    if (document.body) {
      prevBodyBg = document.body.style.backgroundColor;
      document.body.style.backgroundColor = AMOLED_TRUE_BLACK_HEX;
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('keyup', handleWindowKeyUp);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('pagehide', handleWindowPageHide);
  }
  if (fpsHudEnabled) {
    unsubscribers.push(
      getCupFpsMonitor().subscribe((snap) => {
        fpsSnapshot.value = snap;
      }),
      getCupFpsMonitor().subscribeWindow((winSnap) => {
        fpsWindowSnapshot.value = winSnap;
      }),
      getCupModelDiagnosticsMonitor().subscribe((diagSnap) => {
        modelDiagRaw.value = diagSnap;
      }),
    );
  }
  reconnectController = createCupBridgeReconnectController({
    initialTransport: activeTransport,
    initialToken: resolvedTransport.initialToken ?? '',
    autoReconnect: resolvedTransport.autoReconnect === true,
    createTransport: (nextToken) =>
      new WebSocketCupTransport({
        url: resolvedTransport.wsUrl ?? DEFAULT_CUP_BRIDGE_WS_URL,
        token: nextToken,
      }),
    refreshToken: (signal) => fetchCupSessionToken({ signal }),
    onEnvelope: handleEnvelope,
    onControl: handleControl,
    onStateChange: (next) => {
      transportState.value = next;
      if (next === 'connected') {
        hasEverConnected.value = true;
        connectFailed.value = false;
      } else {
        offlineModeStatus.value = null;
      }
    },
    onError: (err) => {
      logger.warn('[Cup]', `Transport error: ${err.message}`);
    },
    onTransportReplaced: (next) => {
      activeTransport = next;
    },
    onWarn: (message) => {
      logger.warn('[Cup]', message);
    },
    onConnected: (connectedTransport) => {
      if (!isMounted) return;
      activeTransport = connectedTransport;
      transportState.value = connectedTransport.state;
      connectedTransport.sendControl({ type: 'get_status' });
      if (
        !mockHarnessInstalled &&
        resolvedTransport.demoMockStatus &&
        connectedTransport instanceof MockCupTransport
      ) {
        mockHarnessInstalled = true;
        connectedTransport.emitControl(resolvedTransport.demoMockStatus);
        if (typeof window !== 'undefined') {
          const mockApi: CupMockHarnessApi = {
            changeOutfit: (step = 1) => changeOutfit(step),
            playGesture: (name) => engineRef.value?.playGesture?.(name),
            setExpression: (emotion, intensity, holdMs) =>
              engineRef.value?.setExpression?.(emotion, intensity, holdMs),
            setListening: (active) => engineRef.value?.setListening?.(active),
            setThinking: (active) => engineRef.value?.setThinking?.(active),
            setSpeaking: (active) => engineRef.value?.setSpeaking?.(active),
            setSpeechText: (text, durationMs) => engineRef.value?.setSpeechText?.(text, durationMs),
            setSpeechGesturesEnabled: (enabled) => engineRef.value?.setSpeechGesturesEnabled?.(enabled),
            setVisemeTimeline: (turnEpoch, cues) => {
              setVisemeTimeline(cues);
              engineRef.value?.setVisemeTimeline?.(turnEpoch, cues);
            },
            notifyUserSpeechPause: (pauseDurationMs) =>
              engineRef.value?.notifyUserSpeechPause?.(pauseDurationMs),
            notifyTurnYield: () => engineRef.value?.notifyTurnYield?.(),
            onBargeIn: () => engineRef.value?.onBargeIn?.(),
            getConversationalSnapshot: () =>
              engineRef.value?.getConversationalSnapshot?.() ?? null,
            moveTo: (x, y, options) => engineRef.value?.moveTo?.(x, y, options),
            jump: () => engineRef.value?.jump?.(),
            stopMoving: () => engineRef.value?.stopMoving?.(),
            getFpsSnapshot: () => getCupFpsMonitor().getSnapshot(),
            getBlinkTelemetry: () => engineRef.value?.getBlinkTelemetry?.() ?? null,
            getLoadedClips: () => engineRef.value?.getLoadedClips?.() ?? [],
            isModelReady: () => {
              const loaded = engineRef.value?.isLoaded;
              return typeof loaded === 'boolean' ? loaded : Boolean(loaded?.value);
            },
            setBrainState: (state, detail) => {
              connectedTransport.emitEnvelope(nextSeqId(), {
                type: 'state',
                data: { state, turn_epoch: 1, ...(detail !== undefined ? { detail } : {}) },
              });
            },
            setSubtitle: (text) => {
              subtitleText.value =
                typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
            },
            setMicMuted: (muted, source = 'hardware') => {
              if (source === 'hardware') {
                connectedTransport.emitControl({
                  type: 'status',
                  connection: bridgeStatus.value?.connection ?? 'connected',
                  paired: bridgeStatus.value?.paired ?? true,
                  mic_muted: muted,
                  ...(bridgeStatus.value?.hardware_aec !== undefined
                    ? { hardware_aec: bridgeStatus.value.hardware_aec }
                    : {}),
                  ...(bridgeStatus.value?.capabilities !== undefined
                    ? { capabilities: bridgeStatus.value.capabilities }
                    : {}),
                });
              } else {
                micMode.value = muted ? 'muted' : 'idle';
              }
            },
            setStageModeOverride: (mode) => {
              stageModeOverride.value = mode;
            },
            setStageTimeMs: (elapsedMs) => stageBackdropRef.value?.setVirtualTimeMs(elapsedMs) ?? null,
            getStageTelemetry: () => stageBackdropRef.value?.getTelemetry() ?? null,
            getParallaxState: () => ({
              enabled: parallaxEnabled.value,
              output: parallaxOutput.value,
            }),
            setParallaxSyntheticFace: (face, nowMs) => {
              if (!parallaxEnabled.value) return null;
              const ts = nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
              const detection: FaceDetectionFrame = face
                ? extractParallaxDetectionFromFaceData(
                    {
                      isDetected: true,
                      head: { yaw: 0, pitch: 0, roll: 0 },
                      expressions: {
                        happy: 0,
                        sad: 0,
                        surprised: 0,
                        angry: 0,
                        blink: 0,
                        blinkLeft: 0,
                        blinkRight: 0,
                        mouthOpen: 0,
                        browUpLeft: 0,
                        browUpRight: 0,
                      },
                      confidence: 0.99,
                      faceBox: {
                        centerX: face.centerX,
                        centerY: face.centerY,
                        faceWidth: face.faceWidth ?? 0.22,
                      },
                    },
                    ts,
                    resolvedParallaxConfig.camera,
                    resolvedParallaxConfig.averageFaceWidthMm,
                    resolvedParallaxConfig.assumedViewerDistanceMm,
                  )
                : { timestampMs: ts, faces: [] };
              return stepParallaxFrame({ nowMs: ts, detection, consentOverride: face !== null });
            },
            getCameraFramingSnapshot: () => engineRef.value?.getCameraFramingSnapshot?.() ?? null,
            setCameraFraming: (mode, coolRim) => engineRef.value?.setCameraFraming?.(mode, coolRim),
            setDangleState: (active, pointer) => engineRef.value?.setDangleState?.(active, pointer),
            emitPairingCameraArm: (ttlMs = 5_000) => {
              connectedTransport.emitControl({ type: 'pairing_camera_arm', ttl_ms: ttlMs });
            },
            emitPairingCameraOpen: (ttlMs = 120_000, source: PairingCameraSource = 'wake_double_clap') => {
              connectedTransport.emitControl({ type: 'pairing_camera_open', ttl_ms: ttlMs, source });
            },
            emitPairingCameraClose: (reason: PairingCameraCloseReason = 'cancelled') => {
              connectedTransport.emitControl({ type: 'pairing_camera_close', reason });
            },
            openPairForm: (notice = null) => {
              openPairForm(notice);
            },
            closePairForm: () => {
              closePairForm();
            },
          };
          (window as unknown as { __LIVA_CUP_MOCK__?: CupMockHarnessApi }).__LIVA_CUP_MOCK__ =
            mockApi;
        }
        if (resolvedTransport.demoCameraNotice) {
          connectedTransport.emitControl({
            type: 'mcp_ui_request',
            req_id: 'demo-camera-notice',
            action: 'camera_notice',
            params: {
              visible: true,
              phase: 'capturing',
              message: getDefaultCameraNoticeMessage('capturing'),
            },
          });
        }
      }
    },
    onConnectFailed: (err) => {
      if (isMounted) {
        connectFailed.value = true;
        transportState.value = activeTransport.state;
      }
      logger.warn('[Cup]', `Không thể kết nối liva-cup-bridge: ${err.message}`);
    },
  });
  void reconnectController.start();
});

onUnmounted(() => {
  isMounted = false;
  if (typeof window !== 'undefined') {
    delete (window as unknown as { __LIVA_CUP_MOCK__?: CupMockHarnessApi }).__LIVA_CUP_MOCK__;
    window.removeEventListener('keydown', handleWindowKeyDown);
    window.removeEventListener('keyup', handleWindowKeyUp);
    window.removeEventListener('blur', handleWindowBlur);
    window.removeEventListener('pagehide', handleWindowPageHide);
  }
  closePairingCameraAndArm('unmount');
  qrScanner.dispose();
  while (unsubscribers.length > 0) {
    const unsub = unsubscribers.pop();
    unsub?.();
  }
  micCapture.stop();
  micCapture.dispose?.();
  offlineCommandResultController.dispose();
  pendingSpeakerAcks.length = 0;
  talkController.dispose();
  presenceTracker.dispose();
  screenDimmer.dispose();
  amoledGuard.dispose();
  if (parallaxEverActivated) {
    parallaxController?.reset();
    parallaxOutput.value = null;
    parallaxEverActivated = false;
  }
  if (renderProfileConfig.profile === 'pi' && typeof document !== 'undefined') {
    if (prevHtmlBg !== null) {
      document.documentElement.style.backgroundColor = prevHtmlBg;
      prevHtmlBg = null;
    }
    if (document.body && prevBodyBg !== null) {
      document.body.style.backgroundColor = prevBodyBg;
      prevBodyBg = null;
    }
  }
  infoGesture.reset();
  mcpDelegate.dispose();
  if (unref(faceTracking.isTracking)) {
    faceTracking.stopTracking();
  }
  reconnectController?.dispose();
  reconnectController = null;
  activeTransport.disconnect();
  resetVisemes();
  speaker.close();
  setAvatarRimState('idle');
});

defineExpose({
  get transport() {
    return activeTransport;
  },
  handleEnvelope,
  bridgeStatus,
  bridgeError,
  uiState,
  isSleeping,
  micMode,
  isBridgeMicMuted,
  isMicMuted,
  presenceState,
  isPresenceCameraOn,
  activeExpression,
  cameraNotice,
  mcpDelegate,
  sendMicSamples,
  togglePresenceCamera,
  brainState,
  isBrainThinking,
  isBrainSpeaking,
  activeCupStatus,
  activeStatusColor,
  listeningIndicator,
  dimSnapshot,
  isPresenceDimmed,
  amoledSnapshot,
  stageMode,
  stageDrift,
  isInfoOpen,
  infoSnapshot,
  openInfoPanel,
  closeInfoPanel,
  toggleInfoPanel,
  wakeScreen,
  renderProfile: renderProfileConfig,
  cameraFramingMode,
  cupCoolRimEnabled,
  showTouchControls,
  subtitlesEnabled,
  subtitleText,
  parallaxEnabled,
  parallaxOutput,
  stepParallaxFrame,
  fpsHudEnabled,
  fpsSnapshot,
  fpsWindowSnapshot,
  modelDiag,
  pairingArmActive,
  pairingCameraState,
  pairingBannerMessage,
  isPairFormOpen,
  openPairForm,
  closePairForm,
});
</script>

<template>
  <main
    class="cup-stage"
    :class="{ 'cup-stage--pi': renderProfileConfig.disableBackdropBlur }"
    data-testid="cup-stage"
    :data-render-profile="renderProfileConfig.profile"
    :data-true-black="String(renderProfileConfig.profile === 'pi')"
    :data-ui-mode="cupUiMode"
  >
    <div
      ref="frameRef"
      class="cup-frame"
      :class="{
        'cup-frame--sleeping': isSleeping,
        'cup-frame--listening': listeningIndicator.active,
        'cup-frame--thinking': isBrainThinking && !listeningIndicator.active && !isMicMuted,
        'cup-frame--speaking': isBrainSpeaking,
        'cup-frame--muted': isMicMuted,
        'cup-frame--alert': isCupErrorState && !isMicMuted,
        'cup-frame--status-active': activeCupStatus !== 'idle' && activeCupStatus !== 'sleep',
        'cup-frame--presence-dimming': !isSleeping && dimSnapshot.level === 'dimming',
        'cup-frame--presence-dimmed': !isSleeping && dimSnapshot.level === 'dimmed',
        'cup-frame--static-faded': amoledSnapshot.staticElementsFaded,
        'cup-frame--borderless': isBorderless,
      }"
      :style="amoledFrameStyle"
      data-testid="cup-frame"
      :data-sleeping="String(isSleeping)"
      :data-listening="String(listeningIndicator.active)"
      :data-thinking="String(isBrainThinking)"
      :data-speaking="String(isBrainSpeaking)"
      :data-brain-state="brainState ?? 'idle'"
      :data-status-tone="activeCupStatus"
      :data-status-hex="activeStatusColor.hex ?? ''"
      :data-dim-level="dimSnapshot.level"
      :data-amoled-shift="`${amoledSnapshot.shiftX},${amoledSnapshot.shiftY}`"
      :data-amoled-static-faded="String(amoledSnapshot.staticElementsFaded)"
      :data-stage-mode="stageMode"
      :data-stage-drift="`${stageDrift.driftX},${stageDrift.driftY}`"
      :data-parallax-enabled="String(parallaxEnabled)"
      :data-parallax-suppression="parallaxOutput?.parallaxSuppressionReason ?? 'disabled_by_user'"
      :data-camera-framing="cameraFramingMode"
      :data-cup-cool-rim="String(cupCoolRimEnabled)"
      @pointerdown="handleFramePointerDown"
      @pointerup="handleFramePointerUp"
      @pointercancel="handleFramePointerCancel"
    >
      <CupStageBackdrop
        ref="stageBackdropRef"
        :mode="stageMode"
        :is-pi-profile="renderProfileConfig.profile === 'pi'"
        :max-fps="isStageResting ? REST_MAX_FPS : renderProfileConfig.maxFps"
        :amoled-snapshot="amoledSnapshot"
        :hide-pedestal="cupGround !== null"
        @drift-change="handleStageDriftChange"
      />

      <!-- K223: Bệ phát sáng dưới chân nhân vật đồng tông với viền sáng & LED đế -->
      <div
        v-show="cupGround === null"
        class="cup-pedestal-glow"
        :class="[`cup-pedestal-glow--${activeCupStatus}`]"
        data-testid="cup-pedestal-glow"
        :data-status-tone="activeCupStatus"
        aria-hidden="true"
      />

      <div class="cup-avatar-layer">
        <div
          class="cup-avatar-drift"
          data-testid="cup-avatar-drift"
          :data-drift-radius="String(stageDrift.driftRadiusPx)"
          :style="stageAvatarDriftStyle"
        >
          <VRMEngine
            ref="engineRef"
            :model-config="wornModelConfig"
            :full-screen="true"
            :screen-pos="cupScreenPos"
            :fit-container="true"
            :avatar-scale="cupAvatarScale"
            :roam-range="CUP_ROAM_RANGE"
            :ground="cupGround"
            :render-profile="renderProfileConfig"
            release-to="home"
            :camera-framing="cameraFramingMode"
            :cup-cool-rim="cupCoolRimEnabled"
            @model-load-failed="handleModelLoadFailed"
          />
        </div>
      </div>

      <!-- Thanh trạng thái nối & ghép đôi (D20; chạm 3 lần để mở trang thông tin D27) -->
      <header
        class="cup-status-bar"
        :class="{ 'cup-status-bar--hidden': !isStatusBarVisible }"
        data-testid="cup-status-bar"
        :data-visible="String(isStatusBarVisible)"
        :data-ui-state="uiState.connectionState"
        :data-paired="String(uiState.paired)"
        :data-sleeping="String(isSleeping)"
        @click="handleStatusBarTap"
      >
        <span class="cup-pill" :class="`cup-pill--${uiState.connectionState}`" data-testid="cup-connection-pill">
          <span class="cup-dot" />
          {{ uiState.connectionLabel }}
          <span v-if="uiState.reconnectDetail" class="cup-pill-sub">({{ uiState.reconnectDetail }})</span>
        </span>
        <span class="cup-pill cup-pill--paired" :class="{ 'cup-pill--unpaired-tag': !uiState.paired }" data-testid="cup-paired-pill">
          {{ uiState.pairedLabel }}
        </span>
      </header>

      <!-- Dòng số liệu FPS & chẩn đoán model góc màn hình (chỉ hiện khi bật ?fps=1; KA74 / KA91) -->
      <div v-if="fpsHudEnabled" class="cup-diag-stack" data-testid="cup-diag-stack">
        <div
          class="cup-fps-hud"
          :class="{ 'cup-fps-hud--summary': fpsWindowSnapshot?.status === 'completed' }"
          data-testid="cup-fps-hud"
          role="status"
          aria-live="off"
        >
          <template v-if="fpsWindowSnapshot?.status === 'completed'">
            <div class="cup-fps-summary" data-testid="cup-fps-window-summary">
              <div
                v-for="(line, idx) in fpsWindowSummaryLines"
                :key="idx"
                :class="idx === 0 ? 'cup-fps-summary-title' : 'cup-fps-summary-row'"
              >
                {{ line }}
              </div>
            </div>
          </template>
          <template v-else-if="fpsWindowSnapshot">
            <div>{{ fpsHudText }}</div>
            <div class="cup-fps-window-progress" data-testid="cup-fps-window-progress">
              {{ fpsWindowProgressText }}
            </div>
          </template>
          <template v-else>
            {{ fpsHudText }}
          </template>
        </div>

        <div
          class="cup-model-diag-hud"
          :class="{
            'cup-model-diag-hud--fallback': modelDiag.isFallback,
            'cup-model-diag-hud--unknown': modelDiag.status === 'unknown',
          }"
          data-testid="cup-model-diag-hud"
          :data-model-status="modelDiag.status"
          role="status"
          aria-live="polite"
        >
          <div data-testid="cup-model-diag-path">{{ modelDiag.modelLine }}</div>
          <div
            v-if="modelDiag.warningLine"
            class="cup-model-diag-warning"
            data-testid="cup-model-diag-warning"
            role="alert"
          >
            {{ modelDiag.warningLine }}
          </div>
          <div class="cup-model-diag-lighting" data-testid="cup-model-diag-lighting">
            {{ modelDiag.lightingLine }}
          </div>
        </div>
      </div>

      <!-- Lớp chữ trạng thái, cảnh báo tắt mic tức thì và phụ đề tuỳ chọn (K236, đồng tông K223) -->
      <CupTextLayer
        :is-pi-profile="isPiProfile"
        :is-mic-muted="isMicMuted"
        :is-bridge-mic-muted="isBridgeMicMuted"
        :mic-muted-label="micMutedLabel"
        :mic-muted-detail="micMutedDetail"
        :listening-indicator="listeningIndicator"
        :is-brain-speaking="isBrainSpeaking"
        :speaking-label="speakingLabel"
        :speaking-detail="speakingDetail"
        :brain-state="brainState"
        :connection-connected="uiState.connectionState === 'connected'"
        :is-sleeping="isSleeping"
        :sleep-text="sleepText"
        :is-presence-dimmed="isPresenceDimmed"
        :dim-snapshot="dimSnapshot"
        :presence-dim-hint="presenceDimHint"
        :subtitles-enabled="subtitlesEnabled"
        :subtitle-text="subtitleText"
        :offline-command-result="offlineCommandResult"
      />

      <!-- K27 (BL-02): Đếm ngược / báo thức trên màn Cốc qua trường `STATE.detail` có sẵn -->
      <button
        v-if="cupTimerOverlay"
        type="button"
        class="cup-timer-overlay"
        :class="`cup-timer-overlay--${cupTimerOverlay.mode}`"
        data-testid="cup-timer-overlay"
        :data-timer-mode="cupTimerOverlay.mode"
        :data-timer-id="cupTimerOverlay.id"
        role="alert"
        aria-live="assertive"
        @click="dismissCupTimerOverlay"
      >
        <span class="cup-timer-label">
          {{
            cupTimerOverlay.mode === 'fired'
              ? cupTimerOverlay.kind === 'alarm'
                ? t('cup_timer_alarm')
                : t('cup_timer_fired')
              : t('cup_timer_countdown')
          }}: {{ cupTimerOverlay.label }}
        </span>
        <span v-if="cupTimerOverlay.mode === 'countdown'" class="cup-timer-clock" data-testid="cup-timer-clock">
          {{ formatRemainingMs(cupTimerOverlay.remainingMs) }}
        </span>
      </button>

      <!-- Biểu ngữ cảnh báo riêng tư khi camera sắp/đang chụp theo yêu cầu MCP (QD-D21-CUP-MCP) -->
      <div
        v-if="cameraNotice.visible"
        class="cup-camera-notice"
        data-testid="cup-camera-notice"
        :data-phase="cameraNotice.phase"
        role="alert"
        aria-live="assertive"
      >
        <span class="cup-camera-notice-dot" aria-hidden="true" />
        <span class="cup-camera-notice-text">{{ cameraNoticeText }}</span>
      </div>

      <!-- K251: Biểu ngữ chờ vỗ tay 5 giây sau từ đánh thức lúc unpaired (camera vẫn tắt cứng) -->
      <div
        v-if="pairingArmActive && !pairingCameraState.active"
        class="cup-pairing-arm-banner"
        data-testid="cup-pairing-arm-banner"
        role="status"
        aria-live="polite"
      >
        <span class="cup-pairing-arm-dot" aria-hidden="true" />
        <span class="cup-pairing-arm-text">
          {{ t('cup_pair_arm_banner', { seconds: pairingArmRemainingSec }) }}
        </span>
      </div>

      <!-- K251: Biểu ngữ riêng tư cỡ lớn khi camera đang bật quét mã QR ghép đôi (tuyệt đối giữ opacity 1) -->
      <div
        v-if="pairingCameraState.active"
        class="cup-pairing-camera-banner"
        data-testid="cup-pairing-camera-banner"
        :data-phase="pairingCameraState.phase"
        :data-source="pairingCameraState.source ?? ''"
        role="alert"
        aria-live="assertive"
      >
        <div class="cup-pairing-camera-head">
          <span class="cup-pairing-camera-dot" aria-hidden="true" />
          <span class="cup-pairing-camera-title">
            {{ t('cup_pair_camera_banner', { seconds: pairingCameraRemainingSec }) }}
          </span>
        </div>
        <span class="cup-pairing-camera-subhint">
          {{ t('cup_pair_camera_subhint') }}
        </span>
      </div>

      <!-- K251: Thông báo trạng thái ghép đôi an toàn (0 PIN / 0 URI) -->
      <div
        v-if="pairingBannerMessage && !isPairFormOpen"
        class="cup-pairing-feedback"
        :class="`cup-pairing-feedback--${pairingBannerMessage.kind}`"
        data-testid="cup-pairing-feedback"
        role="status"
        aria-live="polite"
      >
        {{ pairingBannerMessage.text }}
      </div>

      <!-- K251 Câu 1(a): Đường dự phòng B — form bàn phím USB ẩn mặc định -->
      <CupPairFormOverlay
        v-if="isPairFormOpen"
        :submitting="pairFormSubmitting"
        :notice="pairFormNotice"
        :error-message="pairFormError"
        :initial-host-char="pairFormInitialChar"
        @submit="handlePairFormSubmit"
        @close="closePairForm"
      />

      <!-- Trang thông tin nhỏ: IP, ghép đôi, phiên bản (mở bằng cử chỉ hoặc phím I / F1, D27) -->
      <CupInfoOverlay
        v-if="isInfoOpen"
        :info="infoSnapshot"
        @close="closeInfoPanel"
      />

      <!-- Cụm điều khiển đáy: nút nói / giữ tắt mic + nhận diện hiện diện cục bộ (ẩn ở hồ sơ Pi vì DFR1262 không cảm ứng, K120/K236) -->
      <footer v-if="showTouchControls" class="cup-controls" data-testid="cup-controls">
        <button
          type="button"
          class="cup-presence-btn"
          :class="{ 'cup-presence-btn--active': isPresenceCameraOn }"
          data-testid="cup-presence-toggle"
          :data-presence="presenceState"
          :aria-pressed="isPresenceCameraOn"
          @click="togglePresenceCamera"
        >
          <span class="cup-presence-dot" :class="`cup-presence-dot--${presenceState}`" />
          <span data-testid="cup-presence-pill">{{ presenceLabel }}</span>
        </button>

        <button
          type="button"
          class="cup-talk-btn"
          :class="[`cup-talk-btn--${effectiveMicMode}`, { 'cup-talk-btn--pressing': isPressingTalk }]"
          data-testid="cup-talk-button"
          :data-mic-mode="effectiveMicMode"
          :aria-pressed="effectiveMicMode === 'talking'"
          @pointerdown.prevent="onTalkPressStart"
          @pointerup="onTalkPressEnd"
          @pointercancel="onTalkPressCancel"
          @pointerleave="onTalkPressCancel"
        >
          <span class="cup-talk-label">{{ micButtonLabel }}</span>
          <span class="cup-talk-hint">{{ micButtonHint }}</span>
        </button>
      </footer>

      <video
        ref="presenceVideoRef"
        class="cup-presence-video"
        muted
        playsinline
        aria-hidden="true"
      />

      <div
        v-if="bridgeStatus"
        class="cup-status-indicator"
        :class="{ 'cup-status-indicator--sr': !showTouchControls }"
        data-testid="cup-bridge-status"
        :data-connection="bridgeStatus.connection"
        :data-paired="String(bridgeStatus.paired)"
      >
        {{ bridgeStatus.connection }}
      </div>
    </div>
  </main>
</template>

<style scoped>
.cup-stage {
  width: 100vw;
  height: 100vh;
  margin: 0;
  padding: 0;
  background: #000000;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.cup-frame {
  width: min(100vw, 1080px);
  height: min(100vh, 2400px);
  aspect-ratio: 9 / 20;
  background: #000000;
  position: relative;
  overflow: hidden;
  will-change: transform;
  --cup-stage-unit: calc(min(100vw, 1080px, calc(100vh * 0.45)) / 1080);
  font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
}

.cup-avatar-layer {
  position: absolute;
  inset: 0;
  z-index: 2;
  opacity: 1;
  filter: none;
  transition: opacity 1.8s ease, filter 1.8s ease;
}

.cup-avatar-drift {
  position: absolute;
  inset: 0;
  will-change: transform, opacity;
}

.cup-frame--sleeping .cup-avatar-layer {
  opacity: 0.22;
  filter: brightness(0.35) saturate(0.45);
}

.cup-frame--presence-dimming .cup-avatar-layer {
  opacity: 0.56;
  filter: brightness(0.55);
  transition: opacity 2.2s ease, filter 2.2s ease;
}

.cup-frame--presence-dimmed .cup-avatar-layer {
  opacity: 0.2;
  filter: brightness(0.24) saturate(0.6);
  transition: opacity 2.4s ease, filter 2.4s ease;
}

/* K223: Bệ phát sáng dưới chân nhân vật đồng tông từ bảng màu nguồn duy nhất */
/* Khung vẽ 3D theo khung cốc, không theo cửa sổ (nếu không, màn ngang lệch phải). */
.cup-avatar-drift :deep(.vrm-container.full-screen) {
  width: 100%;
  height: 100%;
}

/* Đồng tâm với vòng sáng vẽ trên canvas sân khấu (cupStageScene: 94,6 % chiều cao). */
.cup-pedestal-glow {
  position: absolute;
  left: 50%;
  top: 94.6%;
  width: min(76%, 360px);
  height: 54px;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: radial-gradient(
    ellipse at center,
    rgba(var(--cup-status-rgb, 110, 180, 255), 0.42) 0%,
    rgba(var(--cup-status-rgb, 110, 180, 255), 0.16) 48%,
    rgba(var(--cup-status-rgb, 110, 180, 255), 0) 76%
  );
  border: 1px solid rgba(var(--cup-status-rgb, 110, 180, 255), 0.48);
  box-shadow: 0 0 28px rgba(var(--cup-status-rgb, 110, 180, 255), 0.36);
  pointer-events: none;
  z-index: 2;
  transition: background 0.25s ease, border-color 0.25s ease, box-shadow 0.25s ease, opacity 0.4s ease;
}

.cup-pedestal-glow--idle {
  opacity: 0.55;
}

.cup-pedestal-glow--sleep {
  opacity: 0.28;
}

.cup-frame--listening,
.cup-frame--thinking,
.cup-frame--speaking,
.cup-frame--muted,
.cup-frame--alert {
  box-shadow:
    inset 0 0 0 2px rgba(var(--cup-status-rgb, 110, 180, 255), 0.78),
    inset 0 0 38px rgba(var(--cup-status-rgb, 110, 180, 255), 0.3);
}

.cup-status-bar {
  position: absolute;
  top: 20px;
  left: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  z-index: 10;
  pointer-events: auto;
  user-select: none;
}

.cup-diag-stack {
  position: absolute;
  top: 62px;
  right: 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  z-index: 12;
  pointer-events: none;
  user-select: none;
}

.cup-fps-hud {
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.45);
  color: #e2e8f0;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.3;
  letter-spacing: 0.01em;
  pointer-events: none;
  user-select: none;
  white-space: nowrap;
}

.cup-model-diag-hud {
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.45);
  color: #cbd5e1;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.35;
  letter-spacing: 0.01em;
  text-align: right;
  max-width: min(92vw, 520px);
  word-break: break-word;
}

.cup-model-diag-hud--unknown {
  color: #94a3b8;
}

.cup-model-diag-hud--fallback {
  background: rgba(69, 26, 3, 0.92);
  border: 1px solid rgba(251, 191, 36, 0.92);
  color: #fef3c7;
}

.cup-model-diag-warning {
  color: #fde68a;
  font-weight: 700;
}

.cup-model-diag-lighting {
  color: #94a3b8;
}

.cup-fps-hud--summary {
  padding: 10px 14px;
  background: rgba(0, 0, 0, 0.92);
  border: 2px solid rgba(52, 211, 153, 0.85);
  color: #f8fafc;
  font-size: 13px;
  line-height: 1.45;
}

.cup-fps-window-progress {
  margin-top: 2px;
  color: #93c5fd;
  font-size: 11px;
}

.cup-fps-summary-title {
  color: #6ee7b7;
  font-weight: 700;
  margin-bottom: 4px;
}

.cup-fps-summary-row {
  color: #f8fafc;
}

.cup-listening-banner {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.2);
  border: 1px solid rgba(var(--cup-listening-rgb, 40, 220, 180), 0.82);
  box-shadow: 0 0 22px rgba(var(--cup-listening-rgb, 40, 220, 180), 0.45);
  color: #ecfdf5;
  z-index: 14;
  pointer-events: none;
}

.cup-thinking-banner {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.22);
  border: 1px solid rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.85);
  box-shadow: 0 0 22px rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.45);
  color: #f5f3ff;
  z-index: 14;
  pointer-events: none;
  white-space: nowrap;
}

.cup-thinking-led {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--cup-thinking-hex, #A06EFF);
  box-shadow:
    0 0 10px var(--cup-thinking-hex, #A06EFF),
    0 0 20px rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.9);
  animation: cup-led-pulse 1.2s ease-in-out infinite;
}

.cup-thinking-label {
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.cup-thinking-detail {
  font-size: 11px;
  color: rgba(237, 233, 254, 0.9);
}

.cup-mic-muted-banner {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-radius: 999px;
  background: rgba(var(--cup-muted-rgb, 220, 20, 40), 0.28);
  border: 1px solid rgba(var(--cup-muted-rgb, 220, 20, 40), 0.9);
  box-shadow: 0 0 24px rgba(var(--cup-muted-rgb, 220, 20, 40), 0.5);
  color: #fef2f2;
  z-index: 15;
  pointer-events: none;
  white-space: nowrap;
}

.cup-mic-muted-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--cup-muted-hex, #DC1428);
  box-shadow: 0 0 10px rgba(var(--cup-muted-rgb, 220, 20, 40), 0.9);
  flex-shrink: 0;
}

.cup-mic-muted-label {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.cup-mic-muted-detail {
  font-size: 11px;
  color: rgba(254, 226, 226, 0.9);
}

.cup-listening-banner--mic {
  background: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.28);
  border-color: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.95);
  box-shadow: 0 0 28px rgba(var(--cup-listening-rgb, 40, 220, 180), 0.65);
}

.cup-listening-led {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--cup-listening-hex, #28DCB4);
  box-shadow:
    0 0 10px var(--cup-listening-hex, #28DCB4),
    0 0 20px rgba(var(--cup-listening-rgb, 40, 220, 180), 0.9);
  animation: cup-led-pulse 1.2s ease-in-out infinite;
}

.cup-listening-label {
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.cup-listening-detail {
  font-size: 11px;
  color: rgba(209, 250, 229, 0.9);
}

.cup-speaking-banner {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.22);
  border: 1px solid rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.85);
  box-shadow: 0 0 22px rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.45);
  color: #f0f9ff;
  z-index: 14;
  pointer-events: none;
  white-space: nowrap;
}

.cup-timer-overlay {
  position: absolute;
  top: 112px;
  left: 50%;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-radius: 999px;
  background: rgba(120, 53, 15, 0.92);
  border: 1px solid rgba(251, 191, 36, 0.9);
  box-shadow: 0 0 24px rgba(245, 158, 11, 0.55);
  color: #fef3c7;
  font-size: 13px;
  font-weight: 700;
  z-index: 18;
  cursor: pointer;
  white-space: nowrap;
}

.cup-timer-overlay--countdown {
  background: rgba(30, 58, 138, 0.9);
  border-color: rgba(96, 165, 250, 0.9);
  box-shadow: 0 0 20px rgba(59, 130, 246, 0.45);
  color: #eff6ff;
}

.cup-timer-clock {
  font-variant-numeric: tabular-nums;
  font-size: 14px;
  letter-spacing: 0.04em;
}

.cup-speaking-led {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--cup-speaking-hex, #3CC8FF);
  box-shadow:
    0 0 10px var(--cup-speaking-hex, #3CC8FF),
    0 0 20px rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.9);
  animation: cup-led-pulse 1.2s ease-in-out infinite;
}

.cup-speaking-label {
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.cup-speaking-detail {
  font-size: 11px;
  color: rgba(224, 242, 254, 0.9);
}

@keyframes cup-led-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.84);
  }
}

.cup-presence-dim-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 0 20px 158px;
  pointer-events: none;
  z-index: 7;
  transition: background 2.2s ease;
}

.cup-presence-dim-overlay--dimming {
  background: rgba(0, 0, 0, 0.36);
}

.cup-presence-dim-overlay--dimmed {
  background: rgba(0, 0, 0, 0.74);
}

.cup-presence-dim-hint {
  font-size: 11.5px;
  color: rgba(203, 213, 225, 0.7);
  text-align: center;
  letter-spacing: 0.02em;
}

.cup-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.02em;
  color: rgba(240, 244, 255, 0.9);
  background: rgba(18, 22, 32, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.14);
  backdrop-filter: blur(8px);
}

.cup-pill-sub {
  opacity: 0.72;
  font-size: 11px;
}

.cup-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #94a3b8;
}

.cup-pill--connected .cup-dot {
  background: #34d399;
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.75);
}

.cup-pill--connecting .cup-dot {
  background: #38bdf8;
}

.cup-pill--reconnecting .cup-dot {
  background: #f59e0b;
}

.cup-pill--unpaired .cup-dot,
.cup-pill--unpaired-tag {
  border-color: rgba(248, 113, 113, 0.35);
}

.cup-pill--unpaired .cup-dot {
  background: #f87171;
}

.cup-sleep-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: radial-gradient(circle at center, rgba(0, 0, 0, 0.25) 0%, rgba(0, 0, 0, 0.72) 100%);
  pointer-events: none;
  z-index: 8;
}

.cup-sleep-zzz {
  font-size: 28px;
  font-weight: 600;
  letter-spacing: 0.22em;
  color: rgba(var(--cup-sleep-rgb, 60, 75, 130), 0.95);
}

.cup-sleep-text {
  font-size: 13px;
  color: rgba(226, 232, 240, 0.76);
  letter-spacing: 0.03em;
}

.cup-controls {
  position: absolute;
  bottom: 42px;
  left: 16px;
  right: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  z-index: 12;
}

.cup-presence-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(15, 23, 42, 0.72);
  color: rgba(226, 232, 240, 0.85);
  font-size: 12px;
  cursor: pointer;
}

.cup-presence-btn--active {
  border-color: rgba(56, 189, 248, 0.55);
  color: #e0f2fe;
}

.cup-presence-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #64748b;
}

.cup-presence-dot--present {
  background: #34d399;
}

.cup-presence-dot--away {
  background: #fbbf24;
}

.cup-talk-btn {
  width: min(82%, 300px);
  padding: 12px 18px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(30, 41, 59, 0.82);
  color: #f8fafc;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
  transition: transform 0.12s ease, background 0.2s ease, border-color 0.2s ease;
}

.cup-talk-btn--pressing {
  transform: scale(0.97);
}

.cup-talk-btn--talking {
  background: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.26);
  border-color: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.88);
  box-shadow: 0 0 22px rgba(var(--cup-listening-rgb, 40, 220, 180), 0.35);
}

.cup-talk-btn--muted {
  background: rgba(var(--cup-muted-rgb, 220, 20, 40), 0.24);
  border-color: rgba(var(--cup-muted-rgb, 220, 20, 40), 0.85);
}

.cup-talk-label {
  font-size: 14px;
  font-weight: 600;
}

.cup-talk-hint {
  font-size: 11px;
  color: rgba(226, 232, 240, 0.72);
}

.cup-presence-video {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.cup-camera-notice {
  position: absolute;
  top: 64px;
  left: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 10px 16px;
  border-radius: 14px;
  background: rgba(153, 27, 27, 0.92);
  border: 1px solid rgba(252, 165, 165, 0.85);
  box-shadow: 0 0 24px rgba(239, 68, 68, 0.5);
  color: #fef2f2;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  z-index: 20;
  pointer-events: none;
}

.cup-camera-notice-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #fecaca;
  box-shadow: 0 0 10px #ffffff;
  flex-shrink: 0;
}

.cup-camera-notice-text {
  text-align: center;
}

.cup-pairing-arm-banner {
  position: absolute;
  top: 72px;
  left: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px 16px;
  border-radius: 14px;
  background: rgba(30, 58, 138, 0.94);
  border: 1px solid rgba(147, 197, 253, 0.9);
  color: #eff6ff;
  font-size: 14px;
  font-weight: 700;
  text-align: center;
  z-index: 21;
  pointer-events: none;
}

.cup-pairing-arm-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #93c5fd;
  flex-shrink: 0;
}

.cup-pairing-camera-banner {
  position: absolute;
  top: 72px;
  left: 14px;
  right: 14px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 16px 18px;
  border-radius: 16px;
  background: rgba(153, 27, 27, 0.96);
  border: 2px solid rgba(254, 202, 202, 0.95);
  box-shadow: 0 0 28px rgba(239, 68, 68, 0.58);
  color: #fef2f2;
  z-index: 22;
  pointer-events: none;
}

.cup-pairing-camera-head {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
}

.cup-pairing-camera-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 0 12px #fecaca;
  flex-shrink: 0;
}

.cup-pairing-camera-title {
  font-size: 16px;
  font-weight: 800;
  line-height: 1.3;
  text-align: center;
}

.cup-pairing-camera-subhint {
  font-size: 13px;
  font-weight: 500;
  color: #fee2e2;
  text-align: center;
}

.cup-pairing-feedback {
  position: absolute;
  top: 172px;
  left: 20px;
  right: 20px;
  padding: 10px 14px;
  border-radius: 12px;
  font-size: 12.5px;
  font-weight: 600;
  text-align: center;
  z-index: 21;
  pointer-events: none;
}

.cup-pairing-feedback--info {
  background: rgba(15, 23, 42, 0.92);
  border: 1px solid rgba(125, 211, 252, 0.7);
  color: #e0f2fe;
}

.cup-pairing-feedback--error {
  background: rgba(127, 29, 29, 0.92);
  border: 1px solid rgba(252, 165, 165, 0.8);
  color: #fee2e2;
}

.cup-status-indicator {
  position: absolute;
  bottom: 14px;
  left: 50%;
  transform: translate3d(calc(-50% + var(--cup-stage-hud-x, 0px)), var(--cup-stage-hud-y, 0px), 0);
  color: rgba(255, 255, 255, 0.45);
  font-family: monospace;
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  pointer-events: none;
  user-select: none;
  z-index: 10;
}

/* Hồ sơ hiển thị nhẹ cho Pi 5 (`?profile=pi`, D44): tắt backdrop-filter blur,
 * box-shadow phát sáng nhiều lớp và animation vô hạn trên nền WebGL. */
.cup-stage--pi .cup-pill,
.cup-stage--pi :deep(.cup-info-backdrop) {
  /* Thứ tự này có chủ đích: để `backdrop-filter` trước thì lúc dựng nó bị gộp mất, chỉ còn bản -webkit-,
   * và Chromium trên Pi vẫn làm mờ (thấy trên Pi 5 ngày 22/12/2026). */
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

.cup-stage--pi .cup-frame--listening,
.cup-stage--pi .cup-frame--thinking,
.cup-stage--pi .cup-frame--speaking,
.cup-stage--pi .cup-frame--muted,
.cup-stage--pi .cup-frame--alert,
.cup-stage--pi .cup-pedestal-glow,
.cup-stage--pi .cup-listening-banner,
.cup-stage--pi .cup-listening-banner--mic,
.cup-stage--pi .cup-listening-led,
.cup-stage--pi .cup-thinking-banner,
.cup-stage--pi .cup-thinking-led,
.cup-stage--pi .cup-speaking-banner,
.cup-stage--pi .cup-speaking-led,
.cup-stage--pi .cup-pill--connected .cup-dot,
.cup-stage--pi .cup-talk-btn--talking,
.cup-stage--pi .cup-camera-notice,
.cup-stage--pi .cup-camera-notice-dot,
.cup-stage--pi .cup-pairing-camera-banner,
.cup-stage--pi .cup-pairing-camera-dot {
  box-shadow: none;
}

.cup-stage--pi .cup-frame--listening,
.cup-stage--pi .cup-frame--thinking,
.cup-stage--pi .cup-frame--speaking,
.cup-stage--pi .cup-frame--muted,
.cup-stage--pi .cup-frame--alert {
  outline: 2px solid rgba(var(--cup-status-rgb, 110, 180, 255), 0.78);
  outline-offset: -2px;
}

.cup-stage--pi .cup-listening-led,
.cup-stage--pi .cup-thinking-led,
.cup-stage--pi .cup-speaking-led {
  animation: none;
}

.cup-stage--pi .cup-avatar-layer {
  filter: none;
  transition: opacity 0.25s linear;
}

/* Chống lưu ảnh AMOLED (D49): làm mờ phần tử giao diện tĩnh sau thời gian rảnh
 * (tuyệt đối giữ nguyên opacity 1 cho biểu ngữ cảnh báo riêng tư camera). */
.cup-status-bar,
.cup-controls,
.cup-status-indicator,
.cup-mic-muted-banner,
.cup-listening-banner,
.cup-thinking-banner,
.cup-speaking-banner {
  opacity: calc(var(--cup-amoled-static-opacity, 1) * var(--cup-stage-hud-breath, 1));
  transition: opacity 1.2s ease;
}

.cup-status-bar,
.cup-controls {
  transform: translate3d(var(--cup-stage-hud-x, 0px), var(--cup-stage-hud-y, 0px), 0);
}

.cup-stage--pi .cup-status-bar,
.cup-stage--pi .cup-controls,
.cup-stage--pi .cup-status-indicator,
.cup-stage--pi .cup-mic-muted-banner,
.cup-stage--pi .cup-listening-banner,
.cup-stage--pi .cup-thinking-banner,
.cup-stage--pi .cup-speaking-banner {
  transition: opacity 0.25s linear;
}

/* Nền đen thật #000000 ở hồ sơ pi để tắt hoàn toàn điểm ảnh nền trên màn AMOLED DFR1262. */
.cup-stage--pi,
.cup-stage--pi .cup-frame {
  background: #000000;
}

/* Giảm nền xám tĩnh của nút đáy trên màn AMOLED Pi để tránh lưu ảnh vùng phẳng (K237). */
.cup-stage--pi .cup-talk-btn,
.cup-stage--pi .cup-presence-btn {
  background: rgba(8, 12, 20, 0.78);
}

/* Chế độ không viền (`cupBorderless.ts`, mặc định ở hồ sơ pi): không vẽ gì chạy dọc mép màn
 * hay đóng thành hộp chữ nhật, để sau phim khói không lộ hình tấm màn. Đặt cuối khối style
 * và thêm `.cup-stage` phía trước để thắng luật viền `outline` của hồ sơ pi ở trên; dùng
 * `:deep(...)` cho các biểu ngữ bên trong component con `CupTextLayer.vue` (K236). */
.cup-stage .cup-frame--borderless.cup-frame--listening,
.cup-stage .cup-frame--borderless.cup-frame--thinking,
.cup-stage .cup-frame--borderless.cup-frame--speaking,
.cup-stage .cup-frame--borderless.cup-frame--muted,
.cup-stage .cup-frame--borderless.cup-frame--alert {
  box-shadow: none;
  outline: none;
}

.cup-stage .cup-frame--borderless .cup-controls,
.cup-stage .cup-frame--borderless .cup-status-indicator,
.cup-stage .cup-frame--borderless :deep(.cup-speaking-banner),
.cup-stage .cup-status-bar--hidden {
  display: none;
}

.cup-stage .cup-frame--borderless :deep(.cup-listening-banner),
.cup-stage .cup-frame--borderless :deep(.cup-thinking-banner),
.cup-stage .cup-frame--borderless :deep(.cup-mic-muted-banner) {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
}

/* Bỏ hộp đỏ thì giữ chữ và biểu tượng "Mic đang tắt" màu đỏ sáng để vẫn nhận ra ngay (< 1 s). */
.cup-stage .cup-frame--borderless :deep(.cup-mic-muted-banner),
.cup-stage .cup-frame--borderless :deep(.cup-mic-muted-label) {
  color: #fca5a5;
}
</style>
