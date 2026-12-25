import { ref, shallowRef, triggerRef, watch, type Ref, onUnmounted } from 'vue';
import { logger } from '../utils/logger';
import { serializeVoiceFrame, OP_MIC_IN, OP_WAKE_PROBE } from '../utils/voiceFrame';
import {
  WAKE_FLOOR_STORAGE_KEY,
  clampWakeSpeechFloor,
  normalizeInputDeviceId,
  readStoredInputDeviceId,
  readStoredWakeByName,
  readStoredWakeSpeechFloor,
  resolveInputDeviceName,
  writeStoredInputDeviceId,
  writeStoredWakeSpeechFloor,
} from './useVoiceAudioSettings';
import {
  isMacWebView,
  NativeMicStartError,
  rmsToMeterLevel,
  startNativeMic,
  type NativeMic,
} from '../utils/nativeMic';

const MIC_FALLBACK_NOTICE =
  'Micro đã chọn không còn khả dụng; đã tự động chuyển về micro mặc định của hệ thống.';

export function wakeConfidencePercent(score: unknown): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '0.0%';
  return `${(Math.min(1, Math.max(0, score)) * 100).toFixed(1)}%`;
}

/**
 * Vì sao pipeline không lên được. Tách "môi trường không cho" (quyền mic bị chặn,
 * máy không có mic, webview thiếu getUserMedia) khỏi "hỏng thật": nhóm đầu là
 * trạng thái hợp lệ của một máy không mic hoặc một webview sandbox — không ném
 * lỗi, không log `error`, và UI báo bằng giọng khác.
 */
export type VoicePipelineErrorKind =
  | 'none'
  | 'permission'
  | 'no-device'
  | 'busy'
  | 'unsupported'
  | 'failure';

export type VoiceRoute = 'desktop' | 'cup';

export interface WakeProbeFeedback {
  outcome: 'idle' | 'accepted' | 'rejected';
  score: number | null;
  transcript: string;
}

export interface UseVoicePipelineOptions {
  /**
   * Bỏ qua cơ chế ngắt mic phần mềm (isWakeWordMuted & 400ms echo tail) khi
   * Native Core đã bật WASAPI Loopback AEC3.
   * Mặc định: true (Full-Duplex chuẩn Blueprint 2026).
   * Micro mở từ core (macOS) không theo tuỳ chọn này: AEC3 của core chỉ xử lý âm của lượt
   * nói, còn âm đi vào bộ đánh thức chưa khử vọng nên luôn phải chặn lúc loa phát.
   */
  bypassSoftwareMute?: boolean;
  /** Bản chép CUỐI của một lượt nói (không gọi cho bản tạm). Người nhận không được ghi log chữ. */
  onFinalTranscript?: (text: string) => void;
}

export interface UseVoicePipelineReturn {
  state: Ref<'OFF' | 'PASSIVE' | 'ACTIVE' | 'PROCESSING'>;
  volumeLevel: Ref<number>;
  /** Đang có TIẾNG người dùng (khác với micro đang mở): nhân vật chỉ "đang nghe" khi cờ này bật. */
  userSpeaking: Ref<boolean>;
  isReady: Ref<boolean>;
  startPipeline: (transport?: unknown) => Promise<void>;
  stopPipeline: () => Promise<void>;
  interrupt: () => Promise<void>;
  toggleVoice: () => void;
  onWakeWordDetected: (cb: () => void) => void;
  /** Transition ACTIVE → PROCESSING (AI is thinking). Resets timeout. */
  setProcessing: () => void;
  /** Transition ACTIVE/PROCESSING → PASSIVE (conversation turn done). Clears timeout. */
  setPassive: () => void;
  /** Reset the 15s inactivity timeout without changing state. Call on AI stream chunks. */
  keepAlive: () => void;
  wakeWordThreshold: Ref<number>;
  /** Kết quả xác minh gần nhất để diagnostics không im lặng khi core từ chối. */
  wakeProbeFeedback: Ref<WakeProbeFeedback>;
  /** ID micro đầu vào đã chọn (`''` = mặc định hệ thống, K88 / N61). */
  selectedInputDeviceId: Ref<string>;
  /** Thông báo rơi về micro mặc định khi micro đã chọn không còn khả dụng. */
  inputDeviceFallbackNotice: Ref<string>;
  /** Đổi micro đầu vào cho đường thoại desktop (giữ bất biến D22 khi `voiceRoute === 'cup'`). */
  setInputDevice: (deviceId: string | null, persist?: boolean) => Promise<void>;
  diagnosticsPanelRef: Ref<HTMLElement | null>;
  setWakeWordThreshold: (threshold: number, persist?: boolean) => void;
  /** Loa bắt đầu phát TTS — ngưng nạp mic cho bộ wake-word (chống tự nghe). */
  muteWakeWord: () => void;
  /** Loa dứt — mở lại sau đuôi vọng và xoá cửa sổ trượt đang lẫn tiếng loa. */
  unmuteWakeWord: () => void;
  /** Chặn bộ wake-word trong `ms` tới (âm hiệu ngắn tự phát, ví dụ chime). */
  muteWakeWordFor: (ms: number) => void;
  pipelineError: Ref<string>;
  /** Vì sao mic không dùng được — để UI phân biệt "chưa cấp quyền" với "hỏng". */
  pipelineErrorKind: Ref<VoicePipelineErrorKind>;
  activateWebSpeechFallback: () => void;
  deactivateWebSpeechFallback: () => void;
  webSpeechFallbackActive: Ref<boolean>;
  /** Tuyến thoại hiện hoạt (`desktop` hay `cup` từ sự kiện `voice:route_changed`, D22). */
  voiceRoute: Ref<VoiceRoute>;
  /** `device_id` của cốc đang giữ tuyến thoại (nếu `voiceRoute === 'cup'`). */
  cupRouteDeviceId: Ref<string | null>;
  /** Chuyển tuyến thoại: sang `cup` thì dừng hẳn track mic OS, về `desktop` thì thu lại. */
  setVoiceRoute: (route: VoiceRoute, deviceId?: string | null) => Promise<void>;
  /** Bật: luôn nghe để nhận tên gọi. Tắt: micro chỉ mở lúc trò chuyện. */
  setWakeByName: (enabled: boolean) => Promise<void>;
}

/** Nút micro đi qua PASSIVE trước khi sang ACTIVE, nên không nhả micro ngay lập tức. */
export const MIC_IDLE_RELEASE_MS = 1500;
/** Trần giữ phiên theo loa: lỡ mất tin "loa dứt" thì micro cũng không mở mãi. */
const SPEAKING_HOLD_MAX_MS = 5 * 60_000;

// Global worker to avoid reloading
let wakeWordWorker: Worker | null = null;
let isWorkerReady = false;
let workerInitPromise: Promise<boolean> | null = null;
let settleWorkerInit: ((ready: boolean) => void) | null = null;
let detectedCallback: (() => void) | null = null;

/**
 * Sàn RMS để LivaWakeWorker coi là "đang có người nói" — xem module docs của
 * worker. Khoá localStorage **mới**: giá trị của khoá cũ (`liva_wake_threshold`)
 * là confidence 0–1 của bộ MLP đã bỏ, mặc định 0.15. Đem 0.15 dùng làm sàn RMS
 * thì gần như không câu nói nào vượt nổi, tức bản vá này sẽ im lặng không bao
 * giờ đánh thức trên đúng những máy đã từng chỉnh núm đó.
 */
const wakeWordThreshold = ref(readStoredWakeSpeechFloor());
const selectedInputDeviceId = ref(readStoredInputDeviceId());
const inputDeviceFallbackNotice = ref('');

// ═══════════════════════════════════════════════════════
//  Chống tự nghe (self-wake)
//  LivaWakeWorker chỉ nhìn 16 giá trị RMS energy (extractFeatures), nên nó không
//  phân biệt được "Hey Liva" với bất kỳ tiếng nói nào — giọng TTS của chính LIVA
//  vọng từ loa vào mic là đủ vượt ngưỡng. Mỗi lần vượt là một lần widget nhảy
//  sang ACTIVE, in "Dạ, Liva nghe đây..." và bắt đầu bắn khung mic lên core, tức
//  core có thể STT chính giọng LIVA thành một lượt người dùng giả.
//  `echoCancellation` của getUserMedia không phủ được đường ra của AudioContext
//  trong webview Tauri, nên phải tự chặn ở phía nạp dữ liệu.
// ═══════════════════════════════════════════════════════
/** Loa TTS đang phát; bật/tắt theo cặp onPlaybackStarted/onPlaybackFinished. */
let speakerActive = false;
/** Mốc chặn tuyệt đối: đuôi vọng sau khi loa dứt, và các âm hiệu ngắn tự phát. */
let wakeWordMutedUntil = 0;
/** Loa dứt rồi phòng vẫn còn tiếng vọng — giữ chặn thêm một nhịp. */
const WAKE_WORD_ECHO_TAIL_MS = 400;

/**
 * Dùng mốc thời gian thay vì refcount: một lần `unmute` bị bỏ sót sẽ tự hết hạn,
 * chứ không khoá chết bộ wake-word tới lần reload sau.
 */
function isWakeWordMuted(bypass = false): boolean {
  if (bypass) return false;
  return speakerActive || Date.now() < wakeWordMutedUntil;
}
const diagnosticsPanelRef = ref<HTMLElement | null>(null);
const pipelineError = ref('');
const pipelineErrorKind = ref<VoicePipelineErrorKind>('none');

interface MicFailure {
  kind: VoicePipelineErrorKind;
  message: string;
}

function nativeMicFailure(err: unknown): MicFailure {
  if (err instanceof NativeMicStartError) return { kind: err.kind, message: err.message };
  return classifyMicError(err);
}

/**
 * `getUserMedia` phân biệt các ca hỏng qua `name` của DOMException, không qua
 * `message` — `message` khác nhau theo từng trình duyệt và có ca rỗng hẳn, nên
 * dội thẳng nó ra màn hình thì người dùng đọc được đúng một chuỗi tiếng Anh cụt.
 */
function classifyMicError(err: unknown): MicFailure {
  const name =
    typeof err === 'object' && err !== null && 'name' in err
      ? String((err as { name: unknown }).name)
      : '';

  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError': // tên cũ, còn gặp ở webview nhân Chromium cũ
      return {
        kind: 'permission',
        message: 'Micro chưa được cấp quyền, hoặc bị trình duyệt/hệ điều hành chặn.',
      };
    case 'SecurityError':
      return {
        kind: 'permission',
        message:
          'Trang không chạy trong ngữ cảnh bảo mật (https hoặc localhost) nên không xin được micro.',
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return { kind: 'no-device', message: 'Không tìm thấy thiết bị micro nào trên máy.' };
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        kind: 'no-device',
        message: 'Không micro nào đáp ứng được cấu hình thu (1 kênh, 16 kHz).',
      };
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return { kind: 'busy', message: 'Micro đang bị ứng dụng khác giữ nên không mở được.' };
    default:
      return { kind: 'failure', message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Hỏi trạng thái quyền trước khi gọi `getUserMedia`. Khi quyền đã bị từ chối thì
 * `getUserMedia` vẫn phải chạy tới nơi rồi mới ném — và mỗi lần chạy là một lần
 * trình duyệt (hoặc webview nhúng, ví dụ Browser pane của Claude Code) dựng banner
 * "trang này xin quyền micro". Hỏi trước thì bỏ hẳn được lần dựng banner đó.
 * Không nền tảng nào cũng có Permissions API cho 'microphone' — thiếu thì coi như
 * chưa biết và cứ thử như cũ.
 */
async function isMicPermissionDenied(): Promise<boolean> {
  try {
    const status = await navigator.permissions?.query({ name: 'microphone' as PermissionName });
    return status?.state === 'denied';
  } catch {
    return false;
  }
}

function initWorker(): Promise<boolean> {
  if (wakeWordWorker && isWorkerReady) {
    return Promise.resolve(true);
  }
  if (workerInitPromise) {
    return workerInitPromise;
  }

  workerInitPromise = new Promise((resolve) => {
    let settled = false;
    const complete = (ready: boolean) => {
      if (settled) return;
      settled = true;
      isWorkerReady = ready;
      settleWorkerInit = null;
      workerInitPromise = null;
      if (!ready && wakeWordWorker) {
        wakeWordWorker.terminate();
        wakeWordWorker = null;
      }
      resolve(ready);
    };
    settleWorkerInit = complete;
    wakeWordWorker = new Worker(new URL('../workers/LivaWakeWorker.ts', import.meta.url), {
      type: 'module',
    });

    wakeWordWorker.onmessage = (event) => {
      const { type, success } = event.data;

      if (type === '__log') {
        const { level, args } = event.data;
        const fn = logger[level as 'debug' | 'info' | 'warn' | 'error'] ?? logger.info;
        fn('[WakeWord]', ...args);
        return;
      }

      if (type === 'loaded') {
        const saved =
          typeof localStorage !== 'undefined' ? localStorage.getItem(WAKE_FLOOR_STORAGE_KEY) : null;
        // Khung mic dài 16 ms. Chờ lặng 480 ms mới coi là dứt câu: chờ 256 ms thì "Hey Laira, hôm nay…"
        // bị chặt ngay sau tên và mấy chữ đầu của câu hỏi rơi mất trong lúc core còn đang xác minh.
        const cut = { onsetFrames: 4, hangoverFrames: 30, prerollFrames: 16 };
        const initConfig = saved ? { speechFloor: clampWakeSpeechFloor(saved), ...cut } : cut;
        wakeWordWorker?.postMessage({ type: 'init', data: { config: initConfig } });
      } else if (type === 'ready') {
        complete(Boolean(success));
      } else if (type === 'candidate') {
        // Worker vừa cắt được một cụm ngắn. Nó KHÔNG biết cụm đó là gì — hỏi
        // core. UI chỉ chuyển ACTIVE khi core trả `wake_word_triggered`.
        sendWakeProbe(new Float32Array(event.data.audio), event.data.ongoing === true);
      } else if (type === 'thresholdChanged') {
        if (event.data.threshold !== undefined) {
          wakeWordThreshold.value = clampWakeSpeechFloor(event.data.threshold);
        }
      }
    };

    wakeWordWorker.onerror = (error) => {
      logger.error('[WakeWordWorker]', 'Worker error:', error);
      complete(false);
    };
  });
  return workerInitPromise;
}

function sendToWorker(type: string, data?: unknown, transfer?: Transferable[]) {
  if (wakeWordWorker) {
    wakeWordWorker.postMessage({ type, data }, transfer ?? []);
  }
}

/**
 * Cửa gửi `OP_WAKE_PROBE`. `initWorker`/`sendWakeProbe` ở phạm vi module (worker
 * là singleton, khớp thiết kế sẵn có) nhưng `wsRef` nằm trong composable, nên
 * composable đăng ký hàm gửi thật vào đây khi nó dựng xong.
 */
let wakeProbeSender: ((audio: Float32Array, stillTalking: boolean) => void) | null = null;

function sendWakeProbe(audio: Float32Array, stillTalking: boolean) {
  if (!wakeProbeSender) {
    logger.warn('[WakeWord]', 'Có cụm ứng viên nhưng chưa có kết nối core để xác minh — bỏ qua.');
    return;
  }
  wakeProbeSender(audio, stillTalking);
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  [index: number]: { transcript: string };
}
interface SpeechRecognitionEvent {
  resultIndex: number;
  results: {
    [index: number]: SpeechRecognitionResult;
  };
}
interface SpeechRecognitionErrorEvent {
  error: string;
}
interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: (event: SpeechRecognitionEvent) => void;
  onerror: (event: SpeechRecognitionErrorEvent) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
}

export function useVoicePipeline(options: UseVoicePipelineOptions = {}): UseVoicePipelineReturn {
  const bypassSoftwareMute = options.bypassSoftwareMute ?? false;
  const state = ref<'OFF' | 'PASSIVE' | 'ACTIVE' | 'PROCESSING'>('OFF');
  const volumeLevel = shallowRef<number>(0);
  const isReady = ref(false);
  const webSpeechFallbackActive = ref(false);
  const wakeProbeFeedback = ref<WakeProbeFeedback>({
    outcome: 'idle',
    score: null,
    transcript: '',
  });

  let mediaStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let processor: AudioWorkletNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  // N4 / QD-N4: trong Tauri, âm thanh mic & wake probe đi hoàn toàn qua Tauri IPC
  // (`voice_mic_chunk` / `voice_wake_probe`). `wsRef` chỉ dùng cho khung nhị phân
  // trong unit test ngoài Tauri (không bao giờ gửi khung nhị phân vào transportWrapper Tauri).
  const isTauriRuntime = (): boolean =>
    typeof window !== 'undefined' &&
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ !== undefined;

  let wsRef: WebSocket | null = null;

  type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  let tauriInvokePromise: Promise<TauriInvoke> | null = null;
  /** Nạp `invoke` một lần cho mỗi composable thay vì `import()` lại ở từng khung âm thanh. */
  function loadTauriInvoke(): Promise<TauriInvoke> {
    if (!tauriInvokePromise) {
      tauriInvokePromise = import('@tauri-apps/api/core')
        .then((mod) => mod.invoke as TauriInvoke)
        .catch((err: unknown) => {
          tauriInvokePromise = null; // lần sau thử lại, không dính lỗi nạp vĩnh viễn
          throw err;
        });
    }
    return tauriInvokePromise;
  }

  let recognition: SpeechRecognitionInstance | null = null;
  let recognitionShouldRun = false;
  let cleanupInteractionGuard: (() => void) | null = null;
  let startInFlight: Promise<void> | null = null;
  let lifecycleGeneration = 0;

  const SpeechRecognitionAPI = ((globalThis as unknown as Record<string, unknown>)
    .SpeechRecognition ||
    (globalThis as unknown as Record<string, unknown>).webkitSpeechRecognition) as
    | { new (): SpeechRecognitionInstance }
    | undefined;

  function activateWebSpeechFallback() {
    if (webSpeechFallbackActive.value) return;
    logger.warn('[VoicePipeline] Activating Web Speech API fallback.');
    webSpeechFallbackActive.value = true;
    recognitionShouldRun = true;

    if (!SpeechRecognitionAPI) {
      logger.warn('[VoicePipeline] Web Speech API is not supported in this browser.');
      return;
    }

    initSpeechRecognition();
  }

  function deactivateWebSpeechFallback() {
    if (!webSpeechFallbackActive.value) return;
    logger.info('[VoicePipeline] Deactivating Web Speech API fallback.');
    webSpeechFallbackActive.value = false;
    recognitionShouldRun = false;
    if (recognition) {
      try {
        recognition.stop();
      } catch {
        // ignore
      }
      recognition = null;
    }
  }

  function initSpeechRecognition() {
    if (recognition) {
      try {
        recognition.stop();
      } catch {
        // ignore
      }
    }

    try {
      if (!SpeechRecognitionAPI) return;
      recognition = new SpeechRecognitionAPI();
      recognition.lang = 'vi-VN';
      recognition.continuous = true;
      recognition.interimResults = false;

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        if (state.value !== 'ACTIVE' && state.value !== 'PROCESSING') {
          return;
        }

        const lastResultIndex = event.resultIndex;
        const result = event.results[lastResultIndex];
        if (result && result.isFinal) {
          const text = result[0].transcript.trim();
          if (text) {
            // Không ghi lời người dùng ra log, chỉ ghi độ dài.
            logger.info('[VoicePipeline] Web Speech transcript received, chars:', text.length);
            // Gọi trước khi gửi: gửi xong là Lyra vào trạng thái nghĩ, cử chỉ sẽ bị chặn.
            options.onFinalTranscript?.(text);
            if (wsRef && wsRef.readyState === WebSocket.OPEN) {
              wsRef.send(JSON.stringify({ event: 'user_voice_command', payload: { text } }));
            }
          }
        }
      };

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        logger.error('[VoicePipeline] Speech recognition error:', event.error);
      };

      recognition.onend = () => {
        logger.info('[VoicePipeline] Speech recognition ended.');
        if (recognitionShouldRun && (state.value === 'ACTIVE' || state.value === 'PROCESSING')) {
          logger.info('[VoicePipeline] Restarting Speech Recognition...');
          try {
            if (recognition) {
              recognition.start();
            }
          } catch (err) {
            logger.error('[VoicePipeline] Failed to restart Speech Recognition:', err);
          }
        }
      };

      if (state.value === 'ACTIVE' || state.value === 'PROCESSING') {
        recognition.start();
      }
    } catch (err) {
      logger.error('[VoicePipeline] Failed to initialize Speech Recognition:', err);
    }
  }

  watch(state, (newState) => {
    if (!webSpeechFallbackActive.value || !recognition) return;
    if (newState === 'ACTIVE' || newState === 'PROCESSING') {
      try {
        recognition.start();
      } catch {
        // ignore already started
      }
    } else {
      try {
        recognition.stop();
      } catch {
        // ignore
      }
    }
  });

  let nativeMic: NativeMic | null = null;
  const bypassesWakeWordMute = () => bypassSoftwareMute && nativeMic === null;
  let analyser: AnalyserNode | null = null;
  let volumeBuffer: Uint8Array | null = null;
  let volumeRAF: number | null = null;
  /** seqId cho khung OP_MIC_IN; core dùng nó để xếp thứ tự gói. Quấn vòng u32. */
  let micSeqId = 0;

  let activeTimeoutId: ReturnType<typeof setTimeout> | null = null;
  const SILENCE_THRESHOLD = 0.02;
  /**
   * Chỉ khung micro có tiếng (mỗi 16 ms, lúc loa không phát) được tính: 6 khung liền mới coi là
   * tiếng nói, im 1,2 s mới coi là dứt. `keepAlive` và đổi trạng thái không tính.
   */
  const VOICE_ONSET_FRAMES = 6;
  const VOICE_GAP_MS = 150;
  const VOICE_HANG_MS = 1200;
  const userSpeaking = shallowRef(false);
  let loudFrames = 0;
  let lastLoudAt = 0;
  let voiceEndTimer: ReturnType<typeof setTimeout> | null = null;

  function noteUserVoice() {
    const now = Date.now();
    loudFrames = now - lastLoudAt < VOICE_GAP_MS ? loudFrames + 1 : 1;
    lastLoudAt = now;
    if (loudFrames < VOICE_ONSET_FRAMES) return;
    userSpeaking.value = true;
    if (voiceEndTimer) clearTimeout(voiceEndTimer);
    voiceEndTimer = setTimeout(() => {
      userSpeaking.value = false;
    }, VOICE_HANG_MS);
  }

  /** seqId cho khung OP_WAKE_PROBE — đếm riêng với micSeqId. */
  let wakeProbeSeqId = 0;

  /**
   * Tiếng thu trong lúc core còn đang xác minh. Trúng tên thì đây là phần câu lệnh nói liền sau tên,
   * phải gửi trước khung mic kế tiếp, nếu không mấy chữ đầu rơi mất.
   */
  let heldFrames: Float32Array[] | null = null;
  const HELD_FRAMES_MAX = 625; // 10 s, khung 16 ms
  /** Đang gửi nốt phần tiếng giữ lại; khung mic mới xếp hàng sau nó. */
  let micBacklog: Float32Array[] | null = null;
  const BACKLOG_BATCH_FRAMES = 64; // ~1 s, dưới trần 32 768 mẫu của voice_mic_chunk

  function finishProbe(accepted: boolean) {
    const held = heldFrames;
    heldFrames = null;
    sendToWorker('probeResult', { accepted });
    // Đã sang ACTIVE bằng nút micro thì các khung này core có rồi.
    if (!accepted || state.value !== 'PASSIVE') return;
    detectedCallback?.();
    if (held?.length && (state.value as string) === 'ACTIVE') void sendBacklog(held);
  }

  /**
   * Gửi từng đoạn một, xong đoạn này mới gửi đoạn sau. Gọi dồn nhiều lệnh cùng lúc thì các lệnh giành
   * khoá của core không theo thứ tự (đo 60 khung: lần nào cũng đảo), tiếng thành vụn.
   */
  async function sendBacklog(frames: Float32Array[]) {
    micBacklog = frames;
    while (micBacklog === frames && frames.length && state.value !== 'PASSIVE') {
      const batch = frames.splice(0, BACKLOG_BATCH_FRAMES);
      const joined = new Float32Array(batch.reduce((total, frame) => total + frame.length, 0));
      let at = 0;
      for (const frame of batch) {
        joined.set(frame, at);
        at += frame.length;
      }
      await sendMicFrame(joined);
    }
    if (micBacklog === frames) micBacklog = null;
  }

  wakeProbeSender = (audio: Float32Array, stillTalking: boolean) => {
    heldFrames = [];
    const seqId = wakeProbeSeqId;
    wakeProbeSeqId = (wakeProbeSeqId + 1) >>> 0;

    if (isTauriRuntime()) {
      import('@tauri-apps/api/core')
        .then(({ invoke }) => {
          return invoke<{ matched: boolean; score: number; transcript: string }>(
            'voice_wake_probe',
            {
              seqId,
              samples: Array.from(audio),
              stillTalking,
            }
          );
        })
        .then((resp) => {
          if (!resp) {
            finishProbe(false);
            return;
          }
          if (resp.matched) {
            wakeProbeFeedback.value = {
              outcome: 'accepted',
              score:
                typeof resp.score === 'number' && Number.isFinite(resp.score) ? resp.score : null,
              transcript: (resp.transcript || '').trim(),
            };
            logger.info('[WakeWord]', 'Core xác nhận cụm đánh thức:', resp.transcript);
            if (diagnosticsPanelRef.value) {
              diagnosticsPanelRef.value.style.setProperty(
                '--confidence-level',
                wakeConfidencePercent(resp.score)
              );
            }
            finishProbe(true);
          } else {
            wakeProbeFeedback.value = {
              outcome: 'rejected',
              score:
                typeof resp.score === 'number' && Number.isFinite(resp.score) ? resp.score : null,
              transcript: (resp.transcript || '').trim(),
            };
            logger.info(
              '[WakeWord]',
              'Bỏ qua, không phải cụm đánh thức. Nghe ra:',
              resp.transcript || '(không ra chữ)'
            );
            finishProbe(false);
            if (diagnosticsPanelRef.value) {
              diagnosticsPanelRef.value.style.setProperty(
                '--confidence-level',
                wakeConfidencePercent(resp.score)
              );
            }
          }
        })
        .catch(() => finishProbe(false));
    } else if (wsRef && (wsRef as unknown as { readyState?: number }).readyState === 1) {
      // Chỉ dùng cho unit test giả lập WebSocket ngoài Tauri; không bao giờ chạy trong Tauri (N4).
      (wsRef as unknown as { send: (data: unknown) => void }).send(
        serializeVoiceFrame(
          OP_WAKE_PROBE,
          seqId,
          new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength)
        )
      );
    }
  };

  /**
   * Phán quyết đánh thức đến từ core, không phải từ trình duyệt. Gắn bằng
   * `addEventListener` chứ không phải `onmessage` — WidgetApp đã chiếm
   * `socket.onmessage`, gán đè sẽ làm câm toàn bộ luồng sự kiện của nó.
   */
  const onCoreMessage = (event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    let parsed: { event?: string; payload?: { transcript?: string; score?: number } };
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }

    if (parsed.event === 'wake_word_triggered') {
      wakeProbeFeedback.value = {
        outcome: 'accepted',
        score:
          typeof parsed.payload?.score === 'number' && Number.isFinite(parsed.payload.score)
            ? parsed.payload.score
            : null,
        transcript: parsed.payload?.transcript?.trim() ?? '',
      };
      logger.info('[WakeWord]', 'Core xác nhận cụm đánh thức:', parsed.payload?.transcript ?? '');
      if (diagnosticsPanelRef.value) {
        diagnosticsPanelRef.value.style.setProperty(
          '--confidence-level',
          wakeConfidencePercent(parsed.payload?.score)
        );
      }
      finishProbe(true);
    } else if (parsed.event === 'wake_probe_rejected') {
      wakeProbeFeedback.value = {
        outcome: 'rejected',
        score:
          typeof parsed.payload?.score === 'number' && Number.isFinite(parsed.payload.score)
            ? parsed.payload.score
            : null,
        transcript: parsed.payload?.transcript?.trim() ?? '',
      };
      // Không phải lỗi — đây là cổng đang làm đúng việc của nó. Nhưng phải log
      // ra transcript, vì "sao nó không thức" là câu hỏi không thể trả lời nếu
      // không biết core nghe ra cái gì.
      logger.info(
        '[WakeWord]',
        'Bỏ qua, không phải cụm đánh thức. Nghe ra:',
        parsed.payload?.transcript || '(không ra chữ)'
      );
      finishProbe(false);
      if (diagnosticsPanelRef.value) {
        diagnosticsPanelRef.value.style.setProperty(
          '--confidence-level',
          wakeConfidencePercent(parsed.payload?.score)
        );
      }
    }
  };

  /** Socket đang gắn `onCoreMessage`, để gỡ đúng cái đã gắn. */
  let coreMessageSocket: WebSocket | null = null;

  function attachCoreListener(ws: WebSocket) {
    if (coreMessageSocket === ws) return;
    detachCoreListener();
    // Socket giả trong test (và mọi adapter không đủ EventTarget) không có
    // addEventListener; thiếu nó chỉ mất phán quyết đánh thức, không được phép
    // làm hỏng cả việc dựng pipeline.
    if (typeof ws?.addEventListener !== 'function') {
      logger.warn(
        '[WakeWord]',
        'Socket không hỗ trợ addEventListener — bỏ qua kênh xác minh wake word.'
      );
      return;
    }
    ws.addEventListener('message', onCoreMessage);
    coreMessageSocket = ws;
  }

  function detachCoreListener() {
    if (typeof coreMessageSocket?.removeEventListener === 'function') {
      coreMessageSocket.removeEventListener('message', onCoreMessage);
    }
    coreMessageSocket = null;
  }

  function onWakeWordDetected(cb: () => void) {
    detectedCallback = () => {
      if (state.value === 'PASSIVE') {
        state.value = 'ACTIVE';
        resetActiveTimeout();
        cb();
      }
    };
  }

  // Tắt gọi tên thì rảnh là nhả micro: không nghe lén trong phòng, và macOS mới nhận "Hey Siri"
  // (nó bỏ qua câu gọi khi có app khác đang thu).
  const wakeByName = ref(readStoredWakeByName());
  let idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  let idleRelease: Promise<void> | null = null;

  watch(
    [state, wakeByName],
    () => {
      if (idleReleaseTimer) clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
      if (wakeByName.value || state.value !== 'PASSIVE') return;
      idleReleaseTimer = setTimeout(() => {
        idleReleaseTimer = null;
        const pending = releaseIdleMic()
          .catch((err: unknown) =>
            logger.warn('[VoicePipeline]', 'Failed to release idle microphone:', err)
          )
          .finally(() => {
            if (idleRelease === pending) idleRelease = null;
          });
        idleRelease = pending;
      }, MIC_IDLE_RELEASE_MS);
    },
    { flush: 'sync' }
  );

  async function releaseIdleMic(): Promise<void> {
    const stopping = stopPipelineInternal(false);
    const generation = lifecycleGeneration;
    await stopping;
    // Dừng pipeline kết thúc luôn worker cắt câu; dựng sẵn cái mới để lần bấm sau không phải chờ.
    if (generation === lifecycleGeneration) await initWorker();
  }

  async function setWakeByName(enabled: boolean): Promise<void> {
    wakeByName.value = enabled;
    if (enabled) await startPipeline(lastSocketRef ?? undefined);
  }

  let playbackSince: number | null = null;

  function resetActiveTimeout() {
    if (activeTimeoutId) clearTimeout(activeTimeoutId);
    activeTimeoutId = setTimeout(() => {
      // Chữ về hết từ lâu nhưng loa còn đọc: chưa hết lượt, người dùng vẫn phải ngắt lời được.
      if (playbackSince !== null && Date.now() - playbackSince < SPEAKING_HOLD_MAX_MS) {
        resetActiveTimeout();
        return;
      }
      if (state.value === 'ACTIVE' || state.value === 'PROCESSING') {
        logger.warn('[VoicePipeline] 15s timeout reached. Returning to PASSIVE.');
        state.value = 'PASSIVE';
      }
    }, 15000);
  }

  const voiceRoute = ref<VoiceRoute>('desktop');
  const cupRouteDeviceId = ref<string | null>(null);
  const isCupRoute = () => voiceRoute.value === 'cup';
  let resumeOnDesktopReturn = false;
  let lastSocketRef: unknown = null;

  async function sendMicFrame(samples: Float32Array): Promise<void> {
    const seqId = micSeqId;
    micSeqId = (micSeqId + 1) >>> 0;

    if (isTauriRuntime()) {
      await loadTauriInvoke()
        .then((invoke) => invoke('voice_mic_chunk', { seqId, samples: Array.from(samples) }))
        .catch(() => {});
    } else if (wsRef && (wsRef as unknown as { readyState?: number }).readyState === 1) {
      // Chỉ dùng cho unit test giả lập WebSocket ngoài Tauri; không bao giờ chạy trong Tauri (N4).
      (wsRef as unknown as { send: (data: unknown) => void }).send(
        serializeVoiceFrame(
          OP_MIC_IN,
          seqId,
          new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
        )
      );
    }
  }

  function startPipeline(ws?: unknown): Promise<void> {
    if (ws !== undefined) lastSocketRef = ws;
    if (voiceRoute.value === 'cup') {
      // Quyền riêng tư (D22): tuyệt đối không mở getUserMedia khi cốc đang giữ tuyến thoại;
      // ghi nhớ để tự thu lại ngay khi tuyến quay về desktop.
      resumeOnDesktopReturn = true;
      return Promise.resolve();
    }
    if (state.value !== 'OFF') return Promise.resolve();
    if (startInFlight) return startInFlight;

    const pending = startPipelineOnce(ws, lifecycleGeneration);
    startInFlight = pending;
    pending.then(
      () => {
        if (startInFlight === pending) startInFlight = null;
      },
      () => {
        if (startInFlight === pending) startInFlight = null;
      }
    );
    return pending;
  }

  /**
   * Xử lý một khung micro 16 ms. `raw` đi tới core (khử vọng cần âm chưa xử lý); `clean` dùng
   * để đo mức âm và cắt cụm đánh thức. Micro của WebView chỉ có một bản nên truyền hai lần.
   */
  function handleMicFrame(raw: Float32Array, clean: Float32Array): number {
    if (state.value === 'OFF') return 0;

    let sumSquares = 0;
    for (let i = 0; i < clean.length; i++) {
      sumSquares += clean[i] * clean[i];
    }
    const rms = Math.sqrt(sumSquares / clean.length);

    // 1. Nạp bộ cắt câu, CHỈ khi PASSIVE — tránh vòng lặp tự nghe và đỡ CPU.
    //    Cổng PASSIVE một mình là không đủ: khi người dùng *gõ* chat thì state
    //    ở PASSIVE suốt lúc LIVA đọc câu trả lời, nên tiếng loa vọng vào mic
    //    đi thẳng vào bộ cắt. isWakeWordMuted() là cổng thứ hai cho ca đó.
    //
    //    KHÔNG lọc theo `rms` ở đây. Bộ cắt câu nhận ra "đã dứt câu" bằng
    //    cách đếm các khung LIÊN TIẾP dưới sàn — chặn khung im lặng lại thì
    //    bộ đếm đó không bao giờ chạy, câu không bao giờ đóng, và không một
    //    cụm ứng viên nào được phát ra. Bản cũ lọc được vì nó suy luận trên
    //    từng khung độc lập, không có khái niệm biên câu.
    if (state.value === 'PASSIVE' && wakeByName.value && !isWakeWordMuted(bypassesWakeWordMute())) {
      // Sao chép rồi chuyển quyền sở hữu bản sao: `clean` có thể là buffer của
      // worklet, transfer thẳng nó sẽ tháo mất buffer khỏi nhánh OP_MIC_IN
      // bên dưới.
      const frame = new Float32Array(clean);
      sendToWorker('audio', { audio: frame.buffer }, [frame.buffer]);
      // Phần giữ lại sẽ gửi cho core, nên giữ bản thô như khung mic thường.
      if (heldFrames && heldFrames.length < HELD_FRAMES_MAX) {
        heldFrames.push(new Float32Array(raw));
      }
    }

    // 2. VALVE: Send mic chunks if ACTIVE or PROCESSING (Full-Duplex Barge-in)
    if (state.value === 'ACTIVE' || state.value === 'PROCESSING') {
      if (micBacklog) micBacklog.push(new Float32Array(raw));
      else void sendMicFrame(raw);

      if (rms >= SILENCE_THRESHOLD) {
        if (!speakerActive) noteUserVoice(); // loa đang phát: tiếng vọng của chính Lyra
        resetActiveTimeout(); // Keeps session alive while speaking
      }
    }
    return rms;
  }

  /** Mở micro từ core trên macOS. Trả `false` khi phải dùng micro của WebView. */
  async function openNativeMic(generation: number): Promise<boolean> {
    if (!isTauriRuntime() || !isMacWebView()) return false;
    const isStale = () => generation !== lifecycleGeneration || isCupRoute();
    const requestedDeviceId = normalizeInputDeviceId(selectedInputDeviceId.value);
    const deviceName = await resolveInputDeviceName(requestedDeviceId);
    if (isStale()) return true;
    // Biết người dùng chọn micro khác nhưng không biết tên: để WebView mở đúng cái đó.
    if (requestedDeviceId && !deviceName) return false;

    const open = (name: string | null) =>
      startNativeMic(name, (raw, clean) => {
        if (generation !== lifecycleGeneration) return;
        const rms = handleMicFrame(raw, clean);
        if (state.value !== 'OFF') showVolume(rmsToMeterLevel(rms));
      });

    let mic: NativeMic | null;
    let notice = '';
    try {
      mic = await open(deviceName || null);
    } catch (err: unknown) {
      if (isStale()) return true;
      const selectedMicGone =
        deviceName !== '' && err instanceof NativeMicStartError && err.kind === 'no-device';
      if (!selectedMicGone) throw err;
      logger.warn(
        '[VoicePipeline]',
        `Selected input device '${deviceName}' unavailable; falling back to OS default microphone`
      );
      try {
        mic = await open(null);
      } catch (fallbackErr: unknown) {
        if (isStale()) return true;
        throw fallbackErr;
      }
      notice = MIC_FALLBACK_NOTICE;
    }
    if (isStale()) {
      await mic?.stop();
      return true;
    }
    if (!mic) return false;
    nativeMic = mic;
    inputDeviceFallbackNotice.value = notice;
    return true;
  }

  async function startPipelineOnce(ws: unknown, generation: number) {
    // Bấm micro đúng lúc đang nhả: chờ nhả xong, không thì phần dọn dở tắt nhầm micro vừa mở.
    if (idleRelease) {
      await idleRelease;
      if (generation !== lifecycleGeneration) return;
    }
    wsRef = (ws as WebSocket) ?? null;
    if (!isTauriRuntime() && ws && typeof (ws as WebSocket).addEventListener === 'function') {
      attachCoreListener(ws as WebSocket);
    }
    pipelineError.value = '';
    pipelineErrorKind.value = 'none';
    wakeProbeFeedback.value = { outcome: 'idle', score: null, transcript: '' };

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      const errStr = 'Trình duyệt/webview này không mở được micro (thiếu getUserMedia).';
      logger.warn('[VoicePipeline]', 'Mic unavailable: unsupported —', errStr);
      pipelineError.value = errStr;
      pipelineErrorKind.value = 'unsupported';
      return;
    }

    if (await isMicPermissionDenied()) {
      if (generation !== lifecycleGeneration) return;
      const denied = classifyMicError({ name: 'NotAllowedError' });
      logger.warn('[VoicePipeline]', 'Mic unavailable: permission —', denied.message);
      pipelineError.value = denied.message;
      pipelineErrorKind.value = denied.kind;
      wsRef = null;
      return;
    }

    /** Đặt khi chính `getUserMedia` ném, để catch dưới không đoán nhầm lỗi của worklet. */
    let micFailure: MicFailure | null = null;

    try {
      const workerReady = await initWorker();
      if (generation !== lifecycleGeneration) return;
      if (!workerReady) {
        const errStr = 'Failed to initialize ONNX worker';
        logger.error('[VoicePipeline]', errStr);
        pipelineError.value = errStr;
        pipelineErrorKind.value = 'failure';
        return;
      }

      try {
        if (await openNativeMic(generation)) {
          if (generation !== lifecycleGeneration || isCupRoute()) {
            wsRef = null;
            return;
          }
          state.value = 'PASSIVE';
          isReady.value = true;
          logger.info('[VoicePipeline]', 'Started 24/7 Omni-Duplex Pipeline (native mic)');
          return;
        }
      } catch (err: unknown) {
        micFailure = nativeMicFailure(err);
        throw err;
      }
      if (generation !== lifecycleGeneration || isCupRoute()) {
        wsRef = null;
        return;
      }

      const requestedDeviceId = normalizeInputDeviceId(selectedInputDeviceId.value);
      const baseAudioConstraints: MediaTrackConstraints = {
        channelCount: 1,
        sampleRate: { ideal: 16000 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      try {
        const audioConstraints: MediaTrackConstraints = requestedDeviceId
          ? { ...baseAudioConstraints, deviceId: { exact: requestedDeviceId } }
          : baseAudioConstraints;
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
        });
        inputDeviceFallbackNotice.value = '';
      } catch (err: unknown) {
        const errName = (err as { name?: string } | null)?.name ?? '';
        const shouldFallbackToDefault =
          requestedDeviceId !== '' &&
          (errName === 'OverconstrainedError' || errName === 'NotFoundError');
        if (shouldFallbackToDefault) {
          logger.warn(
            '[VoicePipeline]',
            `Selected input device '${requestedDeviceId}' unavailable (${errName}); falling back to OS default microphone`
          );
          try {
            mediaStream = await navigator.mediaDevices.getUserMedia({
              audio: baseAudioConstraints,
            });
            if (generation !== lifecycleGeneration) {
              // Đã dừng/đổi tuyến trong lúc lần gọi thứ hai còn treo: dọn track ở đây,
              // không ghi thông báo hay xoá lựa chọn micro của người dùng cho một lần chạy đã bỏ.
              mediaStream.getTracks().forEach((track) => track.stop());
              mediaStream = null;
              return;
            }
            inputDeviceFallbackNotice.value = MIC_FALLBACK_NOTICE;
            try {
              const devices = await navigator.mediaDevices.enumerateDevices?.();
              const stillPresent = Array.isArray(devices)
                ? devices.some((d) => d.kind === 'audioinput' && d.deviceId === requestedDeviceId)
                : false;
              if (!stillPresent) {
                selectedInputDeviceId.value = '';
                writeStoredInputDeviceId('');
              }
            } catch {
              // Giữ nguyên lựa chọn nếu không đọc được danh sách thiết bị.
            }
          } catch (fallbackErr: unknown) {
            micFailure = classifyMicError(fallbackErr);
            throw fallbackErr;
          }
        } else {
          micFailure = classifyMicError(err);
          throw err; // catch ngoài lo phần dọn tài nguyên, ở một chỗ duy nhất
        }
      }

      if (generation !== lifecycleGeneration || isCupRoute()) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
        wsRef = null;
        return;
      }

      const AudioCtx =
        globalThis.AudioContext ||
        ((globalThis as unknown as Record<string, unknown>)
          .webkitAudioContext as typeof AudioContext);
      audioContext = new AudioCtx({ sampleRate: 16000 });
      source = audioContext.createMediaStreamSource(mediaStream);

      analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      volumeBuffer = new Uint8Array(analyser.frequencyBinCount);

      await audioContext.audioWorklet.addModule(
        new URL('../worklets/mic-capture.worklet.js', import.meta.url)
      );
      if (generation !== lifecycleGeneration || isCupRoute()) {
        await releaseAudioResources();
        wsRef = null;
        return;
      }
      processor = new AudioWorkletNode(audioContext, 'liva-mic-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          frameSize: 256, // 16 ms at 16 kHz (2 Web Audio render quanta)
        },
      });
      if (generation !== lifecycleGeneration || isCupRoute()) {
        await releaseAudioResources();
        wsRef = null;
        return;
      }

      processor.port.onmessage = (event: MessageEvent<Float32Array>) => {
        handleMicFrame(event.data, event.data);
      };

      source.connect(analyser);
      analyser.connect(processor);
      // Route microphone capture through a muted gain node to prevent acoustic feedback loop to speakers
      if (typeof audioContext.createGain === 'function') {
        const silentGain = audioContext.createGain();
        if (silentGain && silentGain.gain) {
          silentGain.gain.value = 0;
        }
        processor.connect(silentGain);
        if (audioContext.destination && typeof silentGain.connect === 'function') {
          silentGain.connect(audioContext.destination);
        }
      } else if (audioContext.destination) {
        processor.connect(audioContext.destination);
      }

      if (audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
      }

      // Clear any prior interaction guard
      if (cleanupInteractionGuard) {
        cleanupInteractionGuard();
      }

      // Autoplay / Interaction Guard: Resume AudioContext on user click or keydown
      const resumeContext = () => {
        if (audioContext && audioContext.state === 'suspended') {
          audioContext
            .resume()
            .then(() => {
              logger.info(
                '[VoicePipeline]',
                'AudioContext resumed successfully via user interaction.'
              );
              cleanup();
            })
            .catch((e) => logger.warn('[VoicePipeline]', 'Failed to resume AudioContext:', e));
        } else {
          cleanup();
        }
      };
      const cleanup = () => {
        globalThis.document?.removeEventListener('click', resumeContext);
        globalThis.document?.removeEventListener('keydown', resumeContext);
        cleanupInteractionGuard = null;
      };
      cleanupInteractionGuard = cleanup;
      globalThis.document?.addEventListener('click', resumeContext);
      globalThis.document?.addEventListener('keydown', resumeContext);

      if (generation !== lifecycleGeneration || isCupRoute()) {
        await releaseAudioResources();
        wsRef = null;
        return;
      }
      state.value = 'PASSIVE';
      isReady.value = true;
      monitorVolume();
      logger.info('[VoicePipeline]', 'Started 24/7 Omni-Duplex Pipeline');
    } catch (err: unknown) {
      const failure: MicFailure = micFailure ?? {
        kind: 'failure',
        message: err instanceof Error ? err.message : String(err),
      };

      await releaseAudioResources();
      wsRef = null;
      pipelineError.value = failure.message;
      pipelineErrorKind.value = failure.kind;
      state.value = 'OFF';
      isReady.value = false;

      if (failure.kind === 'failure') {
        logger.error('[VoicePipeline]', 'Failed to start:', failure.message);
        throw err;
      }

      // Máy không có mic, hoặc webview không cho mở mic, là trạng thái hợp lệ —
      // không phải sự cố cần ai đó bắt. Ném ở đây chỉ tạo ra một rejection mà mọi
      // call site đều phải nuốt, và một dòng đỏ trong console cho chuyện bình thường.
      logger.warn('[VoicePipeline]', `Mic unavailable: ${failure.kind} —`, failure.message);
    }
  }

  async function releaseAudioResources() {
    if (nativeMic) {
      const mic = nativeMic;
      nativeMic = null;
      await mic.stop();
    }

    if (processor) {
      processor.port.onmessage = null;
      processor.disconnect();
      processor = null;
    }

    if (analyser) {
      analyser.disconnect();
      analyser = null;
    }

    if (source) {
      source.disconnect();
      source = null;
    }

    if (audioContext) {
      const context = audioContext;
      audioContext = null;
      await context.close();
    }

    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }

    if (cleanupInteractionGuard) {
      cleanupInteractionGuard();
    }
    if (volumeRAF !== null) {
      cancelAnimationFrame(volumeRAF);
      volumeRAF = null;
    }
  }

  function showVolume(level: number) {
    // shallowRef: update value without deep reactive proxy overhead
    volumeLevel.value = level;
    triggerRef(volumeLevel);

    if (diagnosticsPanelRef.value) {
      diagnosticsPanelRef.value.style.setProperty('--rms-level', `${level * 100}%`);
    }
  }

  function monitorVolume() {
    if (state.value === 'OFF' || !analyser || !volumeBuffer) {
      if (volumeRAF !== null) {
        cancelAnimationFrame(volumeRAF);
        volumeRAF = null;
      }
      return;
    }

    analyser.getByteFrequencyData(volumeBuffer as unknown as Uint8Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < volumeBuffer.length; i++) {
      sum += volumeBuffer[i];
    }
    const avg = sum / volumeBuffer.length / 255;

    showVolume(avg);

    volumeRAF = requestAnimationFrame(monitorVolume);
  }

  async function stopPipelineInternal(clearResumeFlag: boolean) {
    lifecycleGeneration += 1;
    startInFlight = null;
    if (clearResumeFlag) {
      resumeOnDesktopReturn = false;
    }
    state.value = 'OFF';
    userSpeaking.value = false;
    if (voiceEndTimer) clearTimeout(voiceEndTimer);
    isReady.value = false;
    pipelineError.value = '';
    pipelineErrorKind.value = 'none';

    if (diagnosticsPanelRef.value) {
      diagnosticsPanelRef.value.style.setProperty('--rms-level', '0%');
      diagnosticsPanelRef.value.style.setProperty('--confidence-level', '0%');
    }

    if (activeTimeoutId) {
      clearTimeout(activeTimeoutId);
      activeTimeoutId = null;
    }

    // Trạng thái chặn tự-nghe là module-scope: pipeline mới không nên thừa hưởng
    // một lần mute còn treo của lần chạy trước.
    speakerActive = false;
    playbackSince = null;
    wakeWordMutedUntil = 0;
    heldFrames = null;
    micBacklog = null;

    await releaseAudioResources();

    if (wakeWordWorker) {
      settleWorkerInit?.(false);
      wakeWordWorker?.terminate();
      wakeWordWorker = null;
      isWorkerReady = false;
    }

    detachCoreListener();
    wsRef = null;
    logger.info('[VoicePipeline]', 'Stopped entirely');
  }

  async function stopPipeline() {
    // Dừng hẳn (người dùng tắt thoại / unmount): nhánh Web Speech dự phòng đi theo, nếu không
    // `recognition` còn sống và tự nối lại ở lần bật sau. stopPipelineInternal(false) (đổi mic,
    // đổi tuyến) cố ý KHÔNG tắt nó vì core mới là bên quyết định bật/tắt dự phòng.
    deactivateWebSpeechFallback();
    await stopPipelineInternal(true);
  }

  async function setVoiceRoute(route: VoiceRoute, deviceId: string | null = null): Promise<void> {
    if (route === 'cup') {
      const wasActiveOrStarting = state.value !== 'OFF' || startInFlight !== null;
      const savedSocket = wsRef ?? lastSocketRef;
      voiceRoute.value = 'cup';
      cupRouteDeviceId.value = deviceId ?? null;
      if (wasActiveOrStarting) {
        resumeOnDesktopReturn = true;
      }
      if (savedSocket !== null) {
        lastSocketRef = savedSocket;
      }
      if (webSpeechFallbackActive.value) {
        deactivateWebSpeechFallback();
      }
      if (wasActiveOrStarting || mediaStream !== null || audioContext !== null) {
        await stopPipelineInternal(false);
      }
      logger.info(
        '[VoicePipeline]',
        `Switched voice route to cup (${deviceId ?? 'unknown'}) — desktop mic tracks stopped`
      );
      return;
    }

    const wasCup = voiceRoute.value === 'cup';
    voiceRoute.value = 'desktop';
    cupRouteDeviceId.value = null;
    if (wasCup && resumeOnDesktopReturn) {
      resumeOnDesktopReturn = false;
      if (!wakeByName.value) return;
      logger.info('[VoicePipeline]', 'Voice route returned to desktop — resuming desktop microphone capture');
      await startPipeline(lastSocketRef ?? undefined);
    }
  }

  function toggleVoice() {
    if (state.value === 'PASSIVE') {
      state.value = 'ACTIVE';
      resetActiveTimeout();
    } else if (state.value === 'ACTIVE' || state.value === 'PROCESSING') {
      state.value = 'PASSIVE';
      if (activeTimeoutId) clearTimeout(activeTimeoutId);
    }
  }

  /**
   * [v26] Transition ACTIVE → PROCESSING when AI starts thinking.
   * Resets the inactivity timeout to keep the pipeline alive during AI processing.
   */
  function setProcessing() {
    if (state.value === 'ACTIVE') {
      state.value = 'PROCESSING';
      resetActiveTimeout();
    }
  }

  /**
   * [v26] Transition ACTIVE/PROCESSING → PASSIVE when the conversation turn is done.
   * Clears the inactivity timeout.
   */
  function setPassive() {
    if (state.value === 'PROCESSING' || state.value === 'ACTIVE') {
      state.value = 'PASSIVE';
      if (activeTimeoutId) {
        clearTimeout(activeTimeoutId);
        activeTimeoutId = null;
      }
    }
  }

  /**
   * [v26] Reset the 15s inactivity timeout without changing state.
   * Call this on AI stream chunks to keep the pipeline alive during long responses.
   */
  function keepAlive() {
    if (state.value === 'ACTIVE' || state.value === 'PROCESSING') {
      resetActiveTimeout();
    }
  }

  /** Loa bắt đầu phát TTS — ngưng nạp mic cho bộ wake-word. */
  function muteWakeWord() {
    // Luôn ghi nhận: micro từ core có thể mở giữa lúc loa đang phát.
    speakerActive = true;
    playbackSince ??= Date.now();
  }

  /**
   * Loa dứt — mở lại sau đuôi vọng. `reset` xoá cửa sổ trượt trong worker: nếu
   * giữ lại, lúc mở chắn nó sẽ suy luận trên đoạn ghép rời rạc (trước loa + sau
   * loa) và cái bậc năng lượng đó lại rất giống một cụm wake-word.
   */
  function unmuteWakeWord() {
    playbackSince = null;
    speakerActive = false;
    wakeWordMutedUntil = Date.now() + WAKE_WORD_ECHO_TAIL_MS;
    if (!bypassesWakeWordMute()) sendToWorker('reset');
  }

  /** Chặn bộ wake-word trong `ms` tới; chỉ nới dài, không bao giờ rút ngắn. */
  function muteWakeWordFor(ms: number) {
    wakeWordMutedUntil = Math.max(wakeWordMutedUntil, Date.now() + ms);
    if (!bypassesWakeWordMute()) sendToWorker('reset');
  }

  /**
   * Đổi micro đầu vào cho đường thoại desktop (K88 / N61).
   * Bất biến D22: khi Cốc đang giữ tuyến thoại (`voiceRoute === 'cup'`), chỉ lưu lựa chọn
   * và TUYỆT ĐỐI không tự khởi động lại `getUserMedia` trên máy tính.
   */
  async function setInputDevice(deviceId: string | null, persist = true): Promise<void> {
    const normalized = normalizeInputDeviceId(deviceId);
    const changed = normalized !== selectedInputDeviceId.value;
    selectedInputDeviceId.value = normalized;
    if (persist) {
      writeStoredInputDeviceId(normalized);
    }
    if (!changed || voiceRoute.value !== 'desktop') {
      return;
    }
    const wasRunning = state.value !== 'OFF' || startInFlight !== null;
    if (!wasRunning) {
      return;
    }
    const savedSocket = wsRef ?? lastSocketRef;
    await stopPipelineInternal(false);
    if (voiceRoute.value === 'desktop') {
      await startPipeline(savedSocket ?? undefined);
    }
  }

  /** Đặt sàn RMS của bộ cắt câu (clamp an toàn [0.004, 0.08]). */
  function setWakeWordThreshold(newThreshold: number, persist = true) {
    const clamped = clampWakeSpeechFloor(newThreshold);
    wakeWordThreshold.value = clamped;
    if (persist) {
      writeStoredWakeSpeechFloor(clamped);
    }
    sendToWorker('setThreshold', { threshold: clamped });
  }

  async function interrupt(): Promise<void> {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('voice_interrupt');
    } catch (err) {
      logger.warn('[VoicePipeline]', 'Failed to invoke voice_interrupt:', err);
    }
  }

  onUnmounted(() => {
    stopPipeline().catch((err) => {
      logger.error('[VoicePipeline] Unmount cleanup failed:', err);
    });
  });

  return {
    state,
    volumeLevel,
    userSpeaking,
    isReady,
    startPipeline,
    stopPipeline,
    interrupt,
    toggleVoice,
    onWakeWordDetected,
    setProcessing,
    setPassive,
    keepAlive,
    wakeWordThreshold,
    wakeProbeFeedback,
    selectedInputDeviceId,
    inputDeviceFallbackNotice,
    setInputDevice,
    diagnosticsPanelRef,
    setWakeWordThreshold,
    muteWakeWord,
    unmuteWakeWord,
    muteWakeWordFor,
    pipelineError,
    pipelineErrorKind,
    activateWebSpeechFallback,
    deactivateWebSpeechFallback,
    webSpeechFallbackActive,
    voiceRoute,
    cupRouteDeviceId,
    setVoiceRoute,
    setWakeByName,
  };
}

// [Optimization 2.3] Pre-Warm Wake Word Worker
// Khởi tạo Worker ngay khi module được load vào trình duyệt thay vì đợi user click mic
// Điều này giúp loại bỏ hoàn toàn độ trễ khởi động khi bật Voice Pipeline
if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
  initWorker().catch((err) => {
    logger.warn('[VoicePipeline] Pre-warming failed:', err);
  });
}
