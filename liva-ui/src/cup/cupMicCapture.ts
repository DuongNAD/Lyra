/**
 * cupMicCapture.ts — Thu micro PCM 16 kHz mono cho trang `cup.html` (K156 / K145-2)
 * =================================================================================
 * Thu âm từ `navigator.mediaDevices.getUserMedia` (WebAudio), ưu tiên chạy
 * `AudioWorkletNode` (`cup-mic-processor` trong `cupMicWorklet.ts`) trên luồng âm thanh
 * riêng với bộ lọc FIR chống chồng phổ (`StreamingPcm16Resampler`) để tránh giật khung
 * VRM và giữ nguyên CSP `script-src 'self'` (nạp từ tệp `.js` cùng nguồn, không dùng
 * `blob:` hay `data:`).
 *
 * Khi môi trường không hỗ trợ `AudioWorklet` (ví dụ môi trường test giả lập cũ hoặc
 * dev qua HTTP ngoài localhost), tự động lùi về nhánh dự phòng `ScriptProcessorNode`
 * dùng chung lõi `StreamingPcm16Resampler` và ghi `logger.warn` (phương án Q145-1 (A),
 * chờ chủ dự án xác nhận).
 */

import cupMicWorkletUrl from './cupMicWorklet.ts?worker&url';
import {
  buildCupMicAudioConstraints,
  type CupHardwareAecSource,
} from './cupMicAecPolicy';
import {
  CUP_MIC_RESAMPLER_CHUNK_SAMPLES,
  CUP_MIC_RESAMPLER_TARGET_RATE,
  StreamingPcm16Resampler,
  quantizePcm16Sample,
} from './cupMicResampler';
import {
  CUP_MIC_WORKLET_PROCESSOR_NAME,
  type CupMicWorkletControlMessage,
  type CupMicWorkletPcmMessage,
} from './cupMicWorklet';
import { logger } from '../utils/logger';

export const CUP_MIC_TARGET_SAMPLE_RATE = CUP_MIC_RESAMPLER_TARGET_RATE;
export const CUP_MIC_CHUNK_SAMPLES = CUP_MIC_RESAMPLER_CHUNK_SAMPLES; // 20 ms @ 16 kHz

export type CupMicCaptureEngine = 'audio-worklet' | 'script-processor-fallback';

export interface CupMicCaptureOptions {
  /** Nhận từng khung PCM 16 kHz mono (`samples.length === chunkSamples`). */
  onSamples: (samples: number[], timestampMs: number) => void;
  /** Báo lỗi không ném ra ngoài nếu thiết bị mic hoặc AudioContext thất bại. */
  onError?: (err: unknown) => void;
  /** Số mẫu mỗi khung gửi đi (mặc định 320 = 20 ms @ 16 kHz). */
  chunkSamples?: number;
  /** Tần số lấy mẫu đích (mặc định 16 000 Hz). */
  targetSampleRate?: number;
  /**
   * Nguồn capability `hardware_aec` từ `liva-cup-bridge` (#279) hoặc hàm đọc động
   * mỗi lần `start()` (ví dụ `() => bridgeStatus.value`).
   * Bỏ trống hoặc không rõ → fail-closed, giữ nguyên `echoCancellation: true`.
   */
  hardwareAec?: CupHardwareAecSource | (() => CupHardwareAecSource);
  /**
   * Đường dẫn tệp `.js` AudioWorklet tuỳ chọn (mặc định dùng bundle tĩnh Vite cùng nguồn
   * của `cupMicWorklet.ts`; phải vượt qua kiểm tra `isSafeSameOriginWorkletUrl`).
   */
  workletModuleUrl?: string;
}

export interface CupMicCaptureHandle {
  start(): Promise<boolean>;
  stop(): void;
  isCapturing(): boolean;
}

/**
 * Kiểm tra URL nạp `audioWorklet.addModule(...)` tuân thủ CSP `script-src 'self'`:
 * - Khác rỗng và không chứa khoảng trắng đầu/cuối ẩn.
 * - Tuyệt đối cấm `data:`, `blob:`, `javascript:`, `http://`, `https://` ngoài cùng nguồn
 *   khi chưa có kiểm tra (chỉ chấp nhận đường dẫn tương đối `./...`, `/...` hoặc cùng origin
 *   khi đang chạy trong trình duyệt).
 */
export function isSafeSameOriginWorkletUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('//')
  ) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    if (typeof globalThis.location?.origin === 'string' && globalThis.location.origin !== 'null') {
      try {
        return new URL(trimmed).origin === globalThis.location.origin;
      } catch {
        return false;
      }
    }
    return false;
  }
  return true;
}

/** Trả về URL bundle tĩnh cùng nguồn mặc định cho `cupMicWorklet.ts`. */
export function getCupMicWorkletUrl(): string {
  return cupMicWorkletUrl;
}

function isWorkletPcmMessage(raw: unknown): raw is CupMicWorkletPcmMessage {
  if (typeof raw !== 'object' || raw === null) return false;
  const candidate = raw as { type?: unknown; buffer?: unknown; sampleCount?: unknown };
  return (
    candidate.type === 'pcm' &&
    candidate.buffer instanceof ArrayBuffer &&
    typeof candidate.sampleCount === 'number' &&
    Number.isInteger(candidate.sampleCount) &&
    candidate.sampleCount > 0 &&
    candidate.buffer.byteLength >= candidate.sampleCount * Int16Array.BYTES_PER_ELEMENT
  );
}

/**
 * Nội suy tuyến tính về `targetSampleRate` (mặc định 16 kHz) và lượng tử hoá
 * sang PCM `i16` kẹp trong `[-32768, 32767]`.
 *
 * @deprecated Giữ lại để tương thích ngược với unit test cũ; đường thu mic thực tế
 * (cả `AudioWorklet` lẫn fallback) đều dùng `StreamingPcm16Resampler` có lọc FIR.
 */
export function resampleAndQuantizePcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number = CUP_MIC_TARGET_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0 || !Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    return new Int16Array(0);
  }
  const safeTarget =
    Number.isFinite(targetSampleRate) && targetSampleRate > 0
      ? targetSampleRate
      : CUP_MIC_TARGET_SAMPLE_RATE;

  if (Math.abs(inputSampleRate - safeTarget) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = quantizePcm16Sample(input[i]);
    }
    return out;
  }

  const ratio = inputSampleRate / safeTarget;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    out[i] = quantizePcm16Sample(s0 + (s1 - s0) * frac);
  }
  return out;
}

/** Cắt đủ các khung có kích thước `chunkSize`, giữ lại phần dư chưa đủ ở `pending`. */
export function drainPcmChunks(
  pending: number[],
  chunkSize: number = CUP_MIC_CHUNK_SAMPLES,
): number[][] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || pending.length < chunkSize) {
    return [];
  }
  const chunks: number[][] = [];
  while (pending.length >= chunkSize) {
    chunks.push(pending.splice(0, chunkSize));
  }
  return chunks;
}

const loadedWorkletContexts = new WeakSet<AudioContext>();

function supportsAudioWorklet(ctx: AudioContext): boolean {
  return (
    Boolean(ctx.audioWorklet) &&
    typeof ctx.audioWorklet.addModule === 'function' &&
    typeof globalThis.AudioWorkletNode === 'function'
  );
}

/** Tạo bộ thu mic loopback-safe cho `CupApp.vue`. */
export function createCupMicCapture(options: CupMicCaptureOptions): CupMicCaptureHandle {
  const chunkSize = options.chunkSamples ?? CUP_MIC_CHUNK_SAMPLES;
  const targetSampleRate = options.targetSampleRate ?? CUP_MIC_TARGET_SAMPLE_RATE;

  let active = false;
  let startGeneration = 0;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let fallbackResampler: StreamingPcm16Resampler | null = null;
  let muteGainNode: GainNode | null = null;

  function cleanupResources(): void {
    if (workletNode) {
      const node = workletNode;
      workletNode = null;
      try {
        const stopMsg: CupMicWorkletControlMessage = { type: 'stop' };
        node.port.postMessage(stopMsg);
      } catch {
        // Bỏ qua nếu port đã đóng
      }
      try {
        node.port.onmessage = null;
        if (typeof node.port.close === 'function') {
          node.port.close();
        }
      } catch {
        // Bỏ qua
      }
      try {
        node.disconnect();
      } catch {
        // Bỏ qua lỗi disconnect khi node đã tháo
      }
    }
    if (processorNode) {
      processorNode.onaudioprocess = null;
      try {
        processorNode.disconnect();
      } catch {
        // Bỏ qua lỗi disconnect khi node đã tháo
      }
      processorNode = null;
    }
    if (fallbackResampler) {
      fallbackResampler.reset();
      fallbackResampler = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Bỏ qua
      }
      sourceNode = null;
    }
    if (muteGainNode) {
      try {
        muteGainNode.disconnect();
      } catch {
        // Bỏ qua
      }
      muteGainNode = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Bỏ qua
        }
      }
      stream = null;
    }
    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      if (typeof ctxToClose.close === 'function') {
        void ctxToClose.close().catch(() => {});
      }
    }
  }

  return {
    isCapturing(): boolean {
      return active;
    },

    async start(): Promise<boolean> {
      if (active) return true;
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return false;
      }

      const myGen = ++startGeneration;
      active = true;

      try {
        const hardwareAecSource =
          typeof options.hardwareAec === 'function'
            ? options.hardwareAec()
            : options.hardwareAec;
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: buildCupMicAudioConstraints({
            targetSampleRate,
            hardwareAec: hardwareAecSource,
          }),
        });

        if (!active || myGen !== startGeneration) {
          for (const track of mediaStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Bỏ qua
            }
          }
          return false;
        }
        stream = mediaStream;

        const AudioContextCls =
          globalThis.AudioContext ||
          (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextCls) {
          throw new Error('AudioContext không khả dụng');
        }

        const ctx = new AudioContextCls();
        audioCtx = ctx;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          await ctx.resume();
        }
        if (!active || myGen !== startGeneration) {
          cleanupResources();
          return false;
        }

        const src = ctx.createMediaStreamSource(mediaStream);
        const muteGain = ctx.createGain();
        muteGain.gain.value = 0;

        if (supportsAudioWorklet(ctx)) {
          const moduleUrl = options.workletModuleUrl ?? getCupMicWorkletUrl();
          if (!isSafeSameOriginWorkletUrl(moduleUrl)) {
            throw new Error(
              `URL AudioWorklet không hợp lệ theo CSP script-src 'self': ${moduleUrl}`,
            );
          }

          if (!loadedWorkletContexts.has(ctx)) {
            await ctx.audioWorklet.addModule(moduleUrl);
            loadedWorkletContexts.add(ctx);
          }

          // Chống race khi stop() được gọi trong lúc đang chờ addModule(...)
          if (!active || myGen !== startGeneration) {
            cleanupResources();
            return false;
          }

          const node = new globalThis.AudioWorkletNode(ctx, CUP_MIC_WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: {
              targetSampleRate,
              chunkSamples: chunkSize,
            },
          });

          node.port.onmessage = (ev: MessageEvent) => {
            if (!active) return;
            const data: unknown = ev.data;
            if (!isWorkletPcmMessage(data)) return;
            const pcm16 = new Int16Array(data.buffer, 0, data.sampleCount);
            options.onSamples(Array.from(pcm16), Date.now());
          };

          src.connect(node);
          node.connect(muteGain);
          muteGain.connect(ctx.destination);

          sourceNode = src;
          workletNode = node;
          muteGainNode = muteGain;
          return true;
        }

        // Nhánh dự phòng Q145-1 (A) khi môi trường thiếu AudioWorklet (chờ chủ dự án xác nhận):
        // dùng chung lõi StreamingPcm16Resampler để vẫn chống chồng phổ và không rơi mẫu.
        logger.warn(
          'CupMic',
          'AudioWorklet không khả dụng; lùi về ScriptProcessorNode dùng StreamingPcm16Resampler (Q145-1 chờ chủ dự án xác nhận).',
        );

        const resampler = new StreamingPcm16Resampler({
          inputSampleRate: ctx.sampleRate,
          targetSampleRate,
          chunkSamples: chunkSize,
        });
        const proc = ctx.createScriptProcessor(1024, 1, 1);

        proc.onaudioprocess = (ev: AudioProcessingEvent) => {
          if (!active) return;
          const channelData = ev.inputBuffer.getChannelData(0);
          const readyFrames = resampler.pushFrames(channelData);
          if (readyFrames.length === 0) return;
          const now = Date.now();
          for (let i = 0; i < readyFrames.length; i += 1) {
            options.onSamples(Array.from(readyFrames[i]), now);
          }
        };

        src.connect(proc);
        proc.connect(muteGain);
        muteGain.connect(ctx.destination);

        sourceNode = src;
        processorNode = proc;
        fallbackResampler = resampler;
        muteGainNode = muteGain;
        return true;
      } catch (err) {
        active = false;
        cleanupResources();
        options.onError?.(err);
        return false;
      }
    },

    stop(): void {
      startGeneration += 1;
      active = false;
      cleanupResources();
    },
  };
}
