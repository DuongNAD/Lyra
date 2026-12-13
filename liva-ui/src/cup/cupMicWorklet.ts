/**
 * cupMicWorklet.ts — AudioWorkletProcessor thu & giảm mẫu micro cho Cốc Lyra (K150 / K145-1)
 * =========================================================================================
 * Tách logic thuần vào `CupMicWorkletCore` (kiểm thử được 100% trong Vitest/Node mà không
 * cần trình duyệt) và chỉ gọi `registerProcessor` khi đang chạy trong `AudioWorkletGlobalScope`.
 *
 * Giao thức MessagePort (tương thích CSP `script-src 'self'`, không cần SharedArrayBuffer):
 *   - Worklet -> Main: `{ type: 'pcm', buffer: ArrayBuffer, sampleCount: number }`
 *     (gửi kèm danh sách Transferable `[buffer]` — zero-copy, 640 byte mỗi 20 ms).
 *   - Main -> Worklet: `{ type: 'stop' }` (dừng processor, trả `false` ở lần `process` kế)
 *     hoặc `{ type: 'reset' }` (xoá trạng thái bộ lọc & bộ đệm dư).
 */

import {
  CUP_MIC_RESAMPLER_CHUNK_SAMPLES,
  CUP_MIC_RESAMPLER_TARGET_RATE,
  StreamingPcm16Resampler,
} from './cupMicResampler';

export const CUP_MIC_WORKLET_PROCESSOR_NAME = 'cup-mic-processor';

export interface CupMicWorkletProcessorOptions {
  targetSampleRate?: number;
  chunkSamples?: number;
}

export interface CupMicWorkletPcmMessage {
  type: 'pcm';
  buffer: ArrayBuffer;
  sampleCount: number;
}

export type CupMicWorkletControlMessage = { type: 'stop' } | { type: 'reset' };

export interface CupMicWorkletPortLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface AudioWorkletProcessorBaseLike {
  readonly port: CupMicWorkletPortLike;
}

export interface AudioWorkletProcessorCtorLike {
  new (options?: { processorOptions?: CupMicWorkletProcessorOptions }): AudioWorkletProcessorBaseLike;
}

export interface WorkletGlobalScopeLike {
  readonly sampleRate?: number;
  readonly AudioWorkletProcessor?: AudioWorkletProcessorCtorLike;
  readonly registerProcessor?: (
    name: string,
    processorCtor: AudioWorkletProcessorCtorLike,
  ) => void;
}

function isControlMessage(raw: unknown): raw is CupMicWorkletControlMessage {
  if (typeof raw !== 'object' || raw === null) return false;
  const candidate = raw as { type?: unknown };
  return candidate.type === 'stop' || candidate.type === 'reset';
}

/**
 * Lõi xử lý khung âm thanh thuần của `AudioWorkletProcessor`.
 * Nhận từng quantum `Float32Array` (128 mẫu) từ kênh mono 0, lọc chống chồng phổ +
 * giảm mẫu về 16 kHz PCM `i16`, và đẩy từng khung `320` mẫu qua `port.postMessage`.
 */
export class CupMicWorkletCore {
  private readonly port: CupMicWorkletPortLike;
  private readonly resampler: StreamingPcm16Resampler;
  private stopped: boolean;

  constructor(
    inputSampleRate: number,
    port: CupMicWorkletPortLike,
    options?: CupMicWorkletProcessorOptions,
  ) {
    this.port = port;
    this.stopped = false;
    this.resampler = new StreamingPcm16Resampler({
      inputSampleRate,
      targetSampleRate: options?.targetSampleRate ?? CUP_MIC_RESAMPLER_TARGET_RATE,
      chunkSamples: options?.chunkSamples ?? CUP_MIC_RESAMPLER_CHUNK_SAMPLES,
    });

    this.port.onmessage = (event: { data: unknown }) => {
      this.handleControlMessage(event.data);
    };
  }

  handleControlMessage(data: unknown): void {
    if (!isControlMessage(data)) return;
    if (data.type === 'stop') {
      this.stopped = true;
      this.resampler.reset();
      return;
    }
    this.resampler.reset();
  }

  isStopped(): boolean {
    return this.stopped;
  }

  getInputSampleRate(): number {
    return this.resampler.getInputSampleRate();
  }

  getTargetSampleRate(): number {
    return this.resampler.getTargetSampleRate();
  }

  getChunkSamples(): number {
    return this.resampler.getChunkSamples();
  }

  /**
   * Xử lý một render quantum từ WebAudio (`inputs[0][0]` = kênh mono).
   * Trả `false` ngay khi đã nhận lệnh `stop` để trình duyệt giải phóng node;
   * trả `true` để giữ processor sống.
   */
  process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean {
    if (this.stopped) {
      return false;
    }
    const channelData = inputs[0]?.[0];
    if (!channelData || channelData.length === 0) {
      return true;
    }

    const frames = this.resampler.pushFrames(channelData);
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      const msg: CupMicWorkletPcmMessage = {
        type: 'pcm',
        buffer: frame.buffer as ArrayBuffer,
        sampleCount: frame.length,
      };
      this.port.postMessage(msg, [msg.buffer]);
    }
    return true;
  }
}

/**
 * Đăng ký `cup-mic-processor` vào `AudioWorkletGlobalScope` nếu môi trường hỗ trợ.
 * An toàn khi gọi trong Node/jsdom (trả `false`, không ném ngoại lệ).
 */
export function registerCupMicWorkletProcessor(
  scope: WorkletGlobalScopeLike = globalThis as unknown as WorkletGlobalScopeLike,
): boolean {
  if (
    typeof scope.registerProcessor !== 'function' ||
    typeof scope.AudioWorkletProcessor !== 'function'
  ) {
    return false;
  }

  const BaseProcessor = scope.AudioWorkletProcessor;
  const fallbackRate =
    typeof scope.sampleRate === 'number' && Number.isFinite(scope.sampleRate) && scope.sampleRate > 0
      ? scope.sampleRate
      : CUP_MIC_RESAMPLER_TARGET_RATE;

  class CupMicAudioWorkletProcessor extends BaseProcessor {
    private readonly core: CupMicWorkletCore;

    constructor(options?: { processorOptions?: CupMicWorkletProcessorOptions }) {
      super(options);
      const liveRate =
        typeof scope.sampleRate === 'number' &&
        Number.isFinite(scope.sampleRate) &&
        scope.sampleRate > 0
          ? scope.sampleRate
          : fallbackRate;
      this.core = new CupMicWorkletCore(liveRate, this.port, options?.processorOptions);
    }

    process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean {
      return this.core.process(inputs);
    }
  }

  scope.registerProcessor(CUP_MIC_WORKLET_PROCESSOR_NAME, CupMicAudioWorkletProcessor);
  return true;
}

// Tự đăng ký khi tệp được nạp qua `audioWorklet.addModule(...)`; trong Node/Vitest sẽ trả `false` an toàn.
registerCupMicWorkletProcessor();
