/**
 * cupMicResampler.ts — Bộ lấy mẫu lại PCM 16 kHz có lọc chống chồng phổ (K150 / K145-1)
 * ====================================================================================
 * Module TypeScript thuần (0 phụ thuộc DOM/WebAudio) dùng chung được trong:
 *   - `AudioWorkletGlobalScope` (`cupMicWorklet.ts`),
 *   - nhánh dự phòng luồng chính (sẽ nối ở K145-2), và
 *   - kiểm thử Vitest (Node/jsdom).
 *
 * Khắc phục hai lỗi DSP của bộ nội suy tuyến tính cũ trong `cupMicCapture.ts`:
 *   1. Chồng phổ (aliasing): ở 48 kHz -> 16 kHz (3:1), nội suy tuyến tính suy biến
 *      thành nhặt thô 1/3 mẫu với độ suy giảm dải chặn 0 dB. Bộ lọc FIR thông thấp
 *      windowed-sinc (cửa sổ Blackman, 49 hệ số cho M=3, trễ nhóm 0,50 ms) dập
 *      thành phần >= 10 kHz trên 75 dB trong khi giữ phẳng dải thoại (<= 3,4 kHz).
 *   2. Rơi mẫu ở ranh giới quantum 128 mẫu (AudioWorklet) hoặc 1024 mẫu: lưu trạng
 *      thái bộ đệm đuôi + bộ đếm pha liên tục giữa các khối, 0 mẫu rơi, 0 đứt pha.
 */

export const CUP_MIC_RESAMPLER_TARGET_RATE = 16_000;
export const CUP_MIC_RESAMPLER_CHUNK_SAMPLES = 320; // 20 ms @ 16 kHz

/** Bán kính theo đơn vị chu kỳ mẫu đầu ra (8 -> 49 hệ số cho tỉ lệ 3:1, 33 cho 2:1, 97 cho 6:1). */
const FILTER_HALF_CYCLES = 8;
/** Tần số cắt chuẩn hoá theo tần số đầu ra (0,425 * 16 kHz = 6 800 Hz, nằm gọn dưới Nyquist 8 kHz). */
const CUTOFF_RATIO_OF_MIN_RATE = 0.425;
/** Sai số nhận diện tỉ lệ nguyên (32 kHz -> 2, 48 kHz -> 3, 96 kHz -> 6...). */
const INTEGER_RATIO_EPSILON = 1e-4;
/** Sai số nhận diện đường thẳng 1:1 (16 kHz -> 16 kHz). */
const PASSTHROUGH_RATE_EPSILON_HZ = 1;

export type ResamplerMode = 'passthrough' | 'integer-decimation' | 'arbitrary-sinc';

export interface StreamingResamplerOptions {
  inputSampleRate: number;
  targetSampleRate?: number;
  chunkSamples?: number;
}

/** Lượng tử hoá mẫu float `[-1, 1]` sang PCM `i16` kẹp trong `[-32768, 32767]`. */
export function quantizePcm16Sample(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const clamped = Math.max(-1, Math.min(1, raw));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Sinh dãy hệ số FIR thông thấp đối xứng (pha tuyến tính) dùng hàm sinc
 * nhân cửa sổ Blackman và chuẩn hoá tổng hệ số = 1 (độ lợi DC chính xác 0 dB).
 */
export function designBlackmanLowPassKernel(
  halfLength: number,
  normalizedCutoff: number,
): Float32Array {
  const safeHalf = Math.max(1, Math.floor(halfLength));
  const taps = 2 * safeHalf + 1;
  const cutoff = Math.max(0.01, Math.min(0.49, normalizedCutoff));
  const kernel = new Float32Array(taps);
  const denom = taps - 1;
  let sum = 0;

  for (let n = 0; n < taps; n += 1) {
    const x = n - safeHalf;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const phi = (2 * Math.PI * n) / denom;
    const blackman = 0.42 - 0.5 * Math.cos(phi) + 0.08 * Math.cos(2 * phi);
    const value = sinc * blackman;
    kernel[n] = value;
    sum += value;
  }

  if (sum !== 0) {
    for (let n = 0; n < taps; n += 1) {
      kernel[n] /= sum;
    }
  }
  return kernel;
}

/**
 * Bộ lấy mẫu lại có trạng thái từ `inputSampleRate` về `targetSampleRate` (mặc định 16 kHz)
 * kèm bộ đệm đóng khung PCM `Int16Array` cố định (`chunkSamples`, mặc định 320 = 20 ms).
 */
export class StreamingPcm16Resampler {
  private readonly inputSampleRate: number;
  private readonly targetSampleRate: number;
  private readonly chunkSamples: number;
  private readonly mode: ResamplerMode;

  // Nhánh giảm mẫu nguyên M (48 kHz -> 16 kHz với M = 3, 32 kHz -> M = 2, 96 kHz -> M = 6)
  private readonly decimationFactor: number;
  private readonly firKernel: Float32Array;
  private readonly historyLen: number;
  private intPhase: number;

  // Nhánh tỉ lệ bất kỳ (44,1 kHz -> 16 kHz, 22,05 kHz -> 16 kHz, hoặc nâng mẫu)
  private readonly ratio: number;
  private readonly sincHalfLen: number;
  private readonly sincCutoff: number;
  private fracCursor: number;

  // Bộ đệm ghép `[history | input]` dùng lại để tránh cấp phát rác trên đường audio
  private workBuf: Float32Array;

  // Bộ tích luỹ khung đầu ra cố định `chunkSamples`
  private chunkBuf: Int16Array;
  private chunkFill: number;

  constructor(options: StreamingResamplerOptions) {
    if (!Number.isFinite(options.inputSampleRate) || options.inputSampleRate <= 0) {
      throw new RangeError('inputSampleRate phải là số dương hữu hạn');
    }
    const targetRate = options.targetSampleRate ?? CUP_MIC_RESAMPLER_TARGET_RATE;
    if (!Number.isFinite(targetRate) || targetRate <= 0) {
      throw new RangeError('targetSampleRate phải là số dương hữu hạn');
    }
    const chunkSize = options.chunkSamples ?? CUP_MIC_RESAMPLER_CHUNK_SAMPLES;
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new RangeError('chunkSamples phải là số nguyên dương');
    }

    this.inputSampleRate = options.inputSampleRate;
    this.targetSampleRate = targetRate;
    this.chunkSamples = chunkSize;
    this.ratio = this.inputSampleRate / this.targetSampleRate;
    this.intPhase = 0;
    this.fracCursor = 0;
    this.chunkBuf = new Int16Array(this.chunkSamples);
    this.chunkFill = 0;

    if (Math.abs(this.inputSampleRate - this.targetSampleRate) < PASSTHROUGH_RATE_EPSILON_HZ) {
      this.mode = 'passthrough';
      this.decimationFactor = 1;
      this.firKernel = new Float32Array(0);
      this.sincHalfLen = 0;
      this.sincCutoff = 0.5;
      this.historyLen = 0;
      this.workBuf = new Float32Array(0);
      return;
    }

    const nearestInt = Math.round(this.ratio);
    if (nearestInt >= 2 && Math.abs(this.ratio - nearestInt) < INTEGER_RATIO_EPSILON) {
      this.mode = 'integer-decimation';
      this.decimationFactor = nearestInt;
      const halfLen = FILTER_HALF_CYCLES * nearestInt;
      this.firKernel = designBlackmanLowPassKernel(halfLen, CUTOFF_RATIO_OF_MIN_RATE / nearestInt);
      this.sincHalfLen = halfLen;
      this.sincCutoff = CUTOFF_RATIO_OF_MIN_RATE / nearestInt;
      this.historyLen = this.firKernel.length - 1;
      this.workBuf = new Float32Array(this.historyLen + 1024);
      return;
    }

    this.mode = 'arbitrary-sinc';
    this.decimationFactor = 1;
    this.firKernel = new Float32Array(0);
    const stretch = Math.max(1, this.ratio);
    this.sincHalfLen = Math.ceil(FILTER_HALF_CYCLES * stretch);
    this.sincCutoff = CUTOFF_RATIO_OF_MIN_RATE / stretch;
    this.historyLen = 2 * this.sincHalfLen;
    this.workBuf = new Float32Array(this.historyLen + 1024);
  }

  getMode(): ResamplerMode {
    return this.mode;
  }

  getInputSampleRate(): number {
    return this.inputSampleRate;
  }

  getTargetSampleRate(): number {
    return this.targetSampleRate;
  }

  getChunkSamples(): number {
    return this.chunkSamples;
  }

  getPendingSampleCount(): number {
    return this.chunkFill;
  }

  /** Trả về hệ số FIR đang dùng ở nhánh giảm mẫu nguyên (chỉ đọc để kiểm định). */
  getFirKernel(): Readonly<Float32Array> {
    return this.firKernel;
  }

  /** Xoá sạch trạng thái lọc, bộ đếm pha và phần dư chưa đủ khung. */
  reset(): void {
    this.intPhase = 0;
    this.fracCursor = 0;
    this.chunkFill = 0;
    this.workBuf.fill(0, 0, this.historyLen);
  }

  /**
   * Nạp một khối mẫu float đầu vào (ví dụ 128 mẫu của `AudioWorklet`) và trả về
   * mảng PCM `Int16Array` đã lọc + giảm mẫu ngay lập tức (không giữ lại phần dư khung).
   */
  processSamples(input: Float32Array): Int16Array {
    const inputLen = input.length;
    if (inputLen === 0) {
      return new Int16Array(0);
    }

    if (this.mode === 'passthrough') {
      const out = new Int16Array(inputLen);
      for (let i = 0; i < inputLen; i += 1) {
        out[i] = quantizePcm16Sample(input[i]);
      }
      return out;
    }

    this.prepareWorkBuffer(input);

    if (this.mode === 'integer-decimation') {
      const out = this.runIntegerDecimation(inputLen);
      this.shiftHistory(inputLen);
      return out;
    }

    const out = this.runArbitrarySinc(inputLen);
    this.shiftHistory(inputLen);
    return out;
  }

  /**
   * Nạp một khối mẫu float đầu vào, lấy mẫu lại và trả về danh sách các khung
   * `Int16Array` độc lập có đúng `chunkSamples` mẫu (sẵn sàng chuyển quyền sở hữu
   * qua `MessagePort.postMessage(..., [frame.buffer])`).
   */
  pushFrames(input: Float32Array): Int16Array[] {
    const pcm = this.processSamples(input);
    if (pcm.length === 0) {
      return [];
    }

    const frames: Int16Array[] = [];
    let readOffset = 0;
    while (readOffset < pcm.length) {
      const space = this.chunkSamples - this.chunkFill;
      const toCopy = Math.min(space, pcm.length - readOffset);
      this.chunkBuf.set(pcm.subarray(readOffset, readOffset + toCopy), this.chunkFill);
      this.chunkFill += toCopy;
      readOffset += toCopy;

      if (this.chunkFill === this.chunkSamples) {
        frames.push(this.chunkBuf);
        this.chunkBuf = new Int16Array(this.chunkSamples);
        this.chunkFill = 0;
      }
    }
    return frames;
  }

  private prepareWorkBuffer(input: Float32Array): void {
    const needed = this.historyLen + input.length;
    if (this.workBuf.length < needed) {
      const next = new Float32Array(needed);
      if (this.historyLen > 0) {
        next.set(this.workBuf.subarray(0, this.historyLen), 0);
      }
      this.workBuf = next;
    }
    for (let i = 0; i < input.length; i += 1) {
      const v = input[i];
      this.workBuf[this.historyLen + i] = Number.isFinite(v) ? v : 0;
    }
  }

  private shiftHistory(inputLen: number): void {
    if (this.historyLen > 0) {
      this.workBuf.copyWithin(0, inputLen, inputLen + this.historyLen);
    }
  }

  private runIntegerDecimation(inputLen: number): Int16Array {
    const factor = this.decimationFactor;
    const kernel = this.firKernel;
    const taps = kernel.length;
    const buf = this.workBuf;

    if (this.intPhase >= inputLen) {
      this.intPhase -= inputLen;
      return new Int16Array(0);
    }

    const outCount = Math.floor((inputLen - 1 - this.intPhase) / factor) + 1;
    const out = new Int16Array(outCount);
    let idx = this.intPhase;
    for (let o = 0; o < outCount; o += 1) {
      let acc = 0;
      for (let k = 0; k < taps; k += 1) {
        acc += kernel[k] * buf[idx + k];
      }
      out[o] = quantizePcm16Sample(acc);
      idx += factor;
    }
    this.intPhase = idx - inputLen;
    return out;
  }

  private runArbitrarySinc(inputLen: number): Int16Array {
    const ratio = this.ratio;
    const halfLen = this.sincHalfLen;
    const cutoff = this.sincCutoff;
    const buf = this.workBuf;
    const twoPiCutoff = 2 * Math.PI * cutoff;
    const invHalfLen = 1 / halfLen;

    const estimatedCount = Math.max(0, Math.ceil((inputLen - this.fracCursor) / ratio));
    const scratch = new Int16Array(estimatedCount);
    let written = 0;
    let cursor = this.fracCursor;

    while (cursor < inputLen) {
      const center = cursor + halfLen;
      const baseIdx = Math.floor(center);
      let acc = 0;
      let weightSum = 0;

      for (let offset = -halfLen; offset <= halfLen; offset += 1) {
        const sampleIdx = baseIdx + offset;
        const delta = sampleIdx - center;
        const u = delta * invHalfLen;
        if (u <= -1 || u >= 1) {
          continue;
        }
        const sinc =
          Math.abs(delta) < 1e-9 ? 2 * cutoff : Math.sin(twoPiCutoff * delta) / (Math.PI * delta);
        const angle = Math.PI * (u + 1);
        const blackman = 0.42 - 0.5 * Math.cos(angle) + 0.08 * Math.cos(2 * angle);
        const w = sinc * blackman;
        acc += w * buf[sampleIdx];
        weightSum += w;
      }

      const normalized = weightSum !== 0 ? acc / weightSum : 0;
      scratch[written] = quantizePcm16Sample(normalized);
      written += 1;
      cursor += ratio;
    }

    this.fracCursor = cursor - inputLen;
    return written === scratch.length ? scratch : scratch.slice(0, written);
  }
}
