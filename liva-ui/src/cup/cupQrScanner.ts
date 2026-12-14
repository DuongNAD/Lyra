/**
 * cupQrScanner.ts — Bộ điều khiển camera quét QR ghép đôi fail-closed (K251)
 * ===========================================================================
 * - Camera mặc định TẮT CỨNG 100% — chỉ mở khi được gọi tường minh `open(...)` sau `pairing_camera_open`.
 * - Quét tiết lưu `250 ms` (`4 Hz`) trên khung `480×480` trong Web Worker (`qrScanWorker.ts`, tải lười `jsqr`).
 * - Trần cứng `<= 120 000 ms`: tự tắt mọi `MediaStreamTrack` và chấm dứt Worker ngay khi:
 *   1) đọc hợp lệ 1 URI `liva-pair://v1?...` (tắt TRƯỚC khi gọi `onPairingQr`);
 *   2) hết hạn đếm ngược (`timeout`);
 *   3) `stop()` / `dispose()` do `pairing_camera_close`, `pairing_result`, `micMuted`, `shutterClosed`,
 *      rời khỏi `unpaired`, hoặc `pagehide`/unmount.
 * - Tuyệt đối không lưu khung hình, không ghi log nội dung QR/PIN.
 */

import {
  clampPairingCameraTtlMs,
  parsePairingQrUri,
  type PairingCameraSource,
  type PairingQrErrorCode,
  type ParsedPairingQr,
} from './cupPairQr';
import type {
  QrScanWorkerInMessage,
  QrScanWorkerOutMessage,
} from '../workers/qrScanWorker';

export const QR_SCAN_INTERVAL_MS = 250;
export const QR_CAPTURE_SIZE_PX = 480;
export const QR_COUNTDOWN_TICK_MS = 500;

export type CupQrScannerPhase = 'idle' | 'opening' | 'scanning' | 'no_camera' | 'error';

export interface CupQrScannerSnapshot {
  readonly active: boolean;
  readonly phase: CupQrScannerPhase;
  readonly source: PairingCameraSource | null;
  readonly remainingMs: number;
  readonly totalMs: number;
  readonly lastErrorCode: string | null;
}

export interface QrWorkerLike {
  postMessage(message: QrScanWorkerInMessage, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<QrScanWorkerOutMessage>) => void) | null;
  onerror: ((event: Event) => void) | null;
}

export interface CapturedRgbaFrame {
  readonly buffer: ArrayBuffer;
  readonly width: number;
  readonly height: number;
}

export interface CupQrScannerOptions {
  readonly onStateChange?: (snapshot: CupQrScannerSnapshot) => void;
  readonly onPairingQr: (parsed: ParsedPairingQr) => void;
  readonly onInvalidQr?: (errorCode: PairingQrErrorCode) => void;
  readonly onTimeout?: () => void;
  readonly onCameraUnavailable?: (reason: string) => void;
  readonly onError?: (code: string) => void;
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  readonly workerFactory?: () => QrWorkerLike;
  readonly captureFrame?: (
    video: HTMLVideoElement,
    sizePx: number,
  ) => CapturedRgbaFrame | null;
  readonly createVideoElement?: () => HTMLVideoElement;
  readonly now?: () => number;
  readonly scanIntervalMs?: number;
  readonly captureSizePx?: number;
}

export interface CupQrScannerOpenOptions {
  readonly ttlMs: number;
  readonly source: PairingCameraSource;
}

export interface CupQrScannerLike {
  getSnapshot(): CupQrScannerSnapshot;
  open(options: CupQrScannerOpenOptions): Promise<boolean>;
  stop(reason?: string): void;
  dispose(): void;
}

const NO_CAMERA_ERROR_NAMES = new Set([
  'NotFoundError',
  'DevicesNotFoundError',
  'OverconstrainedError',
]);

function stopAllTracks(stream: MediaStream | null): void {
  if (!stream) return;
  const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Bỏ qua lỗi từ track đã dừng
    }
  }
}

function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    const err = new Error('camera_not_supported');
    err.name = 'NotFoundError';
    return Promise.reject(err);
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

function defaultWorkerFactory(): QrWorkerLike {
  return new Worker(new URL('../workers/qrScanWorker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as QrWorkerLike;
}

export class CupQrScannerController implements CupQrScannerLike {
  private readonly options: CupQrScannerOptions;
  private readonly now: () => number;
  private readonly scanIntervalMs: number;
  private readonly captureSizePx: number;

  private sessionSeq = 0;
  private frameSeq = 0;
  private workerInFlight = false;
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private scratchCanvas: HTMLCanvasElement | null = null;
  private worker: QrWorkerLike | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private deadlineAtMs = 0;

  private snapshot: CupQrScannerSnapshot = {
    active: false,
    phase: 'idle',
    source: null,
    remainingMs: 0,
    totalMs: 0,
    lastErrorCode: null,
  };

  constructor(options: CupQrScannerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.scanIntervalMs = options.scanIntervalMs ?? QR_SCAN_INTERVAL_MS;
    this.captureSizePx = options.captureSizePx ?? QR_CAPTURE_SIZE_PX;
  }

  getSnapshot(): CupQrScannerSnapshot {
    return this.snapshot;
  }

  private updateSnapshot(next: CupQrScannerSnapshot): void {
    this.snapshot = next;
    this.options.onStateChange?.(next);
  }

  private clearTimers(): void {
    if (this.scanTimer !== null) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (this.deadlineTimer !== null) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }

  private releaseMediaAndWorker(): void {
    this.clearTimers();
    this.workerInFlight = false;

    stopAllTracks(this.stream);
    this.stream = null;

    if (this.videoEl) {
      try {
        this.videoEl.pause?.();
      } catch {
        // Bỏ qua lỗi khi video chưa play
      }
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }

    if (this.scratchCanvas) {
      const ctx = this.scratchCanvas.getContext?.('2d');
      ctx?.clearRect(0, 0, this.scratchCanvas.width, this.scratchCanvas.height);
      this.scratchCanvas.width = 0;
      this.scratchCanvas.height = 0;
      this.scratchCanvas = null;
    }

    if (this.worker) {
      const activeWorker = this.worker;
      this.worker = null;
      activeWorker.onmessage = null;
      activeWorker.onerror = null;
      try {
        activeWorker.postMessage({ type: 'DISPOSE' });
      } catch {
        // Bỏ qua nếu worker đã dừng
      }
      try {
        activeWorker.terminate();
      } catch {
        // Bỏ qua lỗi terminate
      }
    }
  }

  private captureVideoFrame(): CapturedRgbaFrame | null {
    const video = this.videoEl;
    if (!video) return null;
    if (this.options.captureFrame) {
      return this.options.captureFrame(video, this.captureSizePx);
    }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;

    if (!this.scratchCanvas && typeof document !== 'undefined') {
      this.scratchCanvas = document.createElement('canvas');
    }
    const canvas = this.scratchCanvas;
    if (!canvas) return null;

    const side = Math.min(this.captureSizePx, Math.max(vw, vh));
    if (canvas.width !== side || canvas.height !== side) {
      canvas.width = side;
      canvas.height = side;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    // Cắt vuông trung tâm khung camera để tối ưu tỷ lệ điểm ảnh cho QR.
    const cropSide = Math.min(vw, vh);
    const sx = Math.floor((vw - cropSide) / 2);
    const sy = Math.floor((vh - cropSide) / 2);
    ctx.drawImage(video, sx, sy, cropSide, cropSide, 0, 0, side, side);
    const imgData = ctx.getImageData(0, 0, side, side);
    const copy = new Uint8ClampedArray(imgData.data.length);
    copy.set(imgData.data);
    return {
      buffer: copy.buffer,
      width: side,
      height: side,
    };
  }

  private pumpFrame(currentSession: number): void {
    if (currentSession !== this.sessionSeq || !this.worker || this.workerInFlight) {
      return;
    }
    const frame = this.captureVideoFrame();
    if (!frame) return;

    this.workerInFlight = true;
    this.frameSeq += 1;
    try {
      this.worker.postMessage(
        {
          type: 'SCAN_FRAME',
          frameId: this.frameSeq,
          buffer: frame.buffer,
          width: frame.width,
          height: frame.height,
        },
        [frame.buffer],
      );
    } catch {
      this.workerInFlight = false;
    }
  }

  async open(openOptions: CupQrScannerOpenOptions): Promise<boolean> {
    const clampedTtlMs = clampPairingCameraTtlMs(openOptions.ttlMs);
    if (clampedTtlMs <= 0) {
      this.stop('invalid_ttl');
      return false;
    }

    this.releaseMediaAndWorker();
    const mySession = ++this.sessionSeq;
    const startedAt = this.now();
    this.deadlineAtMs = startedAt + clampedTtlMs;

    this.updateSnapshot({
      active: true,
      phase: 'opening',
      source: openOptions.source,
      remainingMs: clampedTtlMs,
      totalMs: clampedTtlMs,
      lastErrorCode: null,
    });

    const acquireMedia = this.options.getUserMedia ?? defaultGetUserMedia;
    let stream: MediaStream;
    try {
      stream = await acquireMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
    } catch (err) {
      if (mySession !== this.sessionSeq) {
        return false;
      }
      const errName = err instanceof Error && err.name ? err.name : 'camera_error';
      const isNoCamera = NO_CAMERA_ERROR_NAMES.has(errName);
      this.updateSnapshot({
        active: false,
        phase: isNoCamera ? 'no_camera' : 'error',
        source: null,
        remainingMs: 0,
        totalMs: 0,
        lastErrorCode: errName,
      });
      if (isNoCamera) {
        this.options.onCameraUnavailable?.(errName);
      } else {
        this.options.onError?.(errName);
      }
      return false;
    }

    // Fail-closed race guard: nếu phiên đã bị stop/thay thế trong lúc chờ getUserMedia, tắt track ngay.
    if (mySession !== this.sessionSeq) {
      stopAllTracks(stream);
      return false;
    }

    this.stream = stream;

    const video =
      this.options.createVideoElement?.() ??
      (typeof document !== 'undefined' ? document.createElement('video') : null);
    if (video) {
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      this.videoEl = video;
      if (typeof video.play === 'function') {
        try {
          await video.play();
        } catch {
          // Một số môi trường jsdom/headless chưa cho play() tự động; vẫn tiếp tục nếu captureFrame đọc được.
        }
      }
    }

    if (mySession !== this.sessionSeq) {
      this.releaseMediaAndWorker();
      return false;
    }

    const createWorker = this.options.workerFactory ?? defaultWorkerFactory;
    let worker: QrWorkerLike;
    try {
      worker = createWorker();
    } catch {
      this.releaseMediaAndWorker();
      this.updateSnapshot({
        active: false,
        phase: 'error',
        source: null,
        remainingMs: 0,
        totalMs: 0,
        lastErrorCode: 'worker_init_failed',
      });
      this.options.onError?.('worker_init_failed');
      return false;
    }

    this.worker = worker;
    worker.onmessage = (event: MessageEvent<QrScanWorkerOutMessage>) => {
      if (mySession !== this.sessionSeq) return;
      this.workerInFlight = false;
      const msg = event?.data;
      if (!msg) return;

      if (msg.type === 'QR_ERROR') {
        this.options.onError?.(msg.code);
        return;
      }

      if (msg.type === 'QR_RESULT' && msg.raw !== null) {
        const parsed = parsePairingQrUri(msg.raw);
        if (parsed.ok) {
          // BẤT BIẾN: tắt toàn bộ track camera và worker TRƯỚC khi chuyển tiếp dữ liệu ghép đôi.
          this.stop('detected');
          this.options.onPairingQr(parsed.value);
        } else {
          this.options.onInvalidQr?.(parsed.errorCode);
        }
      }
    };
    worker.onerror = () => {
      if (mySession !== this.sessionSeq) return;
      this.workerInFlight = false;
      this.options.onError?.('worker_runtime_error');
    };

    const remainingAtStart = Math.max(0, this.deadlineAtMs - this.now());
    if (remainingAtStart <= 0) {
      this.stop('timeout');
      this.options.onTimeout?.();
      return false;
    }

    this.updateSnapshot({
      active: true,
      phase: 'scanning',
      source: openOptions.source,
      remainingMs: remainingAtStart,
      totalMs: clampedTtlMs,
      lastErrorCode: null,
    });

    this.deadlineTimer = setTimeout(() => {
      if (mySession !== this.sessionSeq) return;
      this.stop('timeout');
      this.options.onTimeout?.();
    }, remainingAtStart);

    this.countdownTimer = setInterval(() => {
      if (mySession !== this.sessionSeq) return;
      const left = Math.max(0, this.deadlineAtMs - this.now());
      this.updateSnapshot({
        ...this.snapshot,
        remainingMs: left,
      });
    }, QR_COUNTDOWN_TICK_MS);

    this.scanTimer = setInterval(() => {
      this.pumpFrame(mySession);
    }, this.scanIntervalMs);

    // Chạy ngay khung đầu tiên để giảm trễ khi người dùng đã giơ QR sẵn trước ống kính.
    this.pumpFrame(mySession);
    return true;
  }

  stop(reason?: string): void {
    void reason;
    this.sessionSeq += 1;
    this.releaseMediaAndWorker();
    if (
      this.snapshot.active ||
      this.snapshot.phase !== 'idle' ||
      this.snapshot.remainingMs !== 0 ||
      this.snapshot.source !== null
    ) {
      this.updateSnapshot({
        active: false,
        phase: 'idle',
        source: null,
        remainingMs: 0,
        totalMs: 0,
        lastErrorCode: null,
      });
    }
  }

  dispose(): void {
    this.stop('dispose');
  }
}
