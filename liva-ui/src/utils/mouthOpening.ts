/**
 * Độ mở miệng theo NHỊP tiếng nói.
 *
 * Năm dải phổ của lip-sync đọc theo thang dB nên với giọng to đều, dải trầm chạm trần và đứng yên
 * ở đó: đo trên giọng VieNeu thì 63% số khung có `aa` trên 0,85, miệng há gần hết cỡ suốt câu.
 * Ở đây lấy biên độ tuyến tính miền thời gian, so với đỉnh gần đây của chính giọng đang phát, nên
 * miệng khép lại giữa các tiếng và giọng to hay nhỏ đều cho độ mở như nhau. Phổ và timeline
 * phoneme vẫn quyết HÌNH miệng; lớp này chỉ quyết ĐỘ MỞ.
 */

/** Trần độ mở của kênh nguyên âm chủ đạo khi nói bình thường. */
export const MAX_SPEECH_MOUTH_OPEN = 0.55;

/** Đỉnh thấp nhất được dùng để chuẩn hoá: dưới mức này là tiếng nền, không phải tiếng nói. */
const MIN_PEAK = 0.03;
/** Dưới tỉ lệ này so với đỉnh thì coi như đang nghỉ giữa các tiếng. */
const CLOSE_RATIO = 0.12;
const ATTACK_MS = 35;
const RELEASE_MS = 70;
const PEAK_DECAY_MS = 2500;
/** Khung bị trễ (tab nền, máy bận) không được làm bộ lọc nhảy một bước quá dài. */
const MAX_STEP_MS = 100;

interface TimeDomainSource {
  fftSize: number;
  getFloatTimeDomainData?: (out: Float32Array<ArrayBuffer>) => void;
}

/** RMS tuyến tính của khung âm thanh hiện tại; `null` khi nguồn không cho đọc miền thời gian. */
export function readLinearAmplitude(
  source: TimeDomainSource,
  buffer: Float32Array<ArrayBuffer>,
): number | null {
  if (typeof source.getFloatTimeDomainData !== 'function' || buffer.length === 0) return null;
  source.getFloatTimeDomainData(buffer);
  let sumSq = 0;
  for (const sample of buffer) sumSq += sample * sample;
  const rms = Math.sqrt(sumSq / buffer.length);
  return Number.isFinite(rms) ? rms : null;
}

export class MouthOpening {
  private envelope = 0;
  private peak = MIN_PEAK;
  private lastMs: number | null = null;

  reset(): void {
    this.envelope = 0;
    this.peak = MIN_PEAK;
    this.lastMs = null;
  }

  /** Nhận biên độ của khung này, trả độ mở `[0, MAX_SPEECH_MOUTH_OPEN]`. */
  step(amplitude: number, nowMs: number): number {
    const amp = Number.isFinite(amplitude) ? Math.max(0, amplitude) : 0;
    const dt = this.lastMs === null ? 16 : Math.min(MAX_STEP_MS, Math.max(0, nowMs - this.lastMs));
    this.lastMs = nowMs;

    const tau = amp > this.envelope ? ATTACK_MS : RELEASE_MS;
    this.envelope += (amp - this.envelope) * (1 - Math.exp(-dt / tau));
    this.peak = Math.max(this.envelope, MIN_PEAK, this.peak * Math.exp(-dt / PEAK_DECAY_MS));

    const ratio = (this.envelope / this.peak - CLOSE_RATIO) / (1 - CLOSE_RATIO);
    return MAX_SPEECH_MOUTH_OPEN * Math.min(1, Math.max(0, ratio));
  }
}

/** Thu cả năm kênh theo cùng tỉ lệ để kênh lớn nhất không vượt `opening`; giữ nguyên hình miệng. */
export function limitMouthOpening(values: number[], opening: number): void {
  const largest = Math.max(0, ...values);
  if (largest <= opening) return;
  const scale = Math.max(0, opening) / largest;
  for (let i = 0; i < values.length; i++) values[i] *= scale;
}
