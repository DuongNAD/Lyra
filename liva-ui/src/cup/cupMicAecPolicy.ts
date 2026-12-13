/**
 * cupMicAecPolicy.ts — Chính sách tắt/bật AEC/NS/AGC trình duyệt theo `hardware_aec` (K132 / N42)
 * ===============================================================================================
 * Khi cầu nối `liva-cup-bridge` (#279) quảng bá capability `"hardware_aec"` (cả sink và source
 * mặc định là ReSpeaker XVF3800 có DSP khử vọng/khử ồn/AGC phần cứng), trình duyệt Chromium trên
 * Cốc PHẢI tắt `echoCancellation`, `noiseSuppression` và `autoGainControl` để tránh chồng hai–ba
 * lớp khử vọng (tài liệu 17 / R8-2).
 *
 * Nguyên tắc fail-closed:
 * - Chỉ tắt AEC trình duyệt khi nhận tín hiệu `hardware_aec` dương rõ ràng (`true` hoặc mảng
 *   `capabilities` chứa đúng chuỗi `"hardware_aec"`).
 * - Khi không có phần cứng, thiếu dữ liệu, `null`/`undefined` hoặc cấu trúc không rõ ràng → giữ
 *   nguyên hành vi cũ (`echoCancellation: true`, `noiseSuppression: false`, `autoGainControl: false`).
 */

/** Khớp hằng `CAPABILITY_HARDWARE_AEC` bên `crates/liva-cup-bridge/src/health.rs` (#279). */
export const CUP_CAPABILITY_HARDWARE_AEC = 'hardware_aec' as const;

export const DEFAULT_CUP_MIC_SAMPLE_RATE = 16_000;

/** Tập nguồn đầu vào hợp lệ mang thông tin capability `hardware_aec` từ cầu nối Cốc. */
export type CupHardwareAecSource =
  | boolean
  | null
  | undefined
  | readonly string[]
  | {
      readonly hardware_aec?: boolean | null;
      readonly capabilities?: readonly string[] | null;
    };

export type CupMicAecMode = 'hardware_aec_bypass_browser' | 'browser_aec_fallback';

export interface CupMicAudioConstraintsOptions {
  /** Tần số lấy mẫu đích (Hz, mặc định 16 000). */
  targetSampleRate?: number;
  /** Nguồn capability `hardware_aec` do cầu nối quảng bá (bỏ trống → fail-closed). */
  hardwareAec?: CupHardwareAecSource;
  /** Cho phép bật `noiseSuppression` khi KHÔNG có `hardware_aec` (mặc định `false` như cũ). */
  fallbackNoiseSuppression?: boolean;
  /** Cho phép bật `autoGainControl` khi KHÔNG có `hardware_aec` (mặc định `false` như cũ). */
  fallbackAutoGainControl?: boolean;
}

export interface CupMicAudioTrackConstraints {
  channelCount: 1;
  sampleRate: number;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

function capabilitiesContainHardwareAec(capabilities: unknown): boolean {
  if (!Array.isArray(capabilities)) return false;
  return capabilities.some(
    (entry) => typeof entry === 'string' && entry.trim() === CUP_CAPABILITY_HARDWARE_AEC,
  );
}

/**
 * Xác định phiên Cốc hiện tại có được bảo đảm khử vọng phần cứng (`hardware_aec`) hay không.
 *
 * Fail-closed:
 * - `true` → `true`
 * - `false` / `null` / `undefined` → `false`
 * - `string[]` → `true` khi và chỉ khi có phần tử khớp chính xác `"hardware_aec"` (sau `trim`)
 * - Object `{ hardware_aec?, capabilities? }`:
 *   - Nếu `hardware_aec` là `boolean` tường minh thì ưu tiên giá trị đó (`false` thắng mọi trường
 *     khác để fail-closed khi cầu nối tắt cứng `--hardware-aec off`).
 *   - Ngược lại kiểm tra mảng `capabilities`.
 */
export function hasHardwareAecCapability(source: CupHardwareAecSource): boolean {
  if (source === true) return true;
  if (source === false || source == null) return false;

  if (Array.isArray(source)) {
    return capabilitiesContainHardwareAec(source);
  }

  if (typeof source === 'object') {
    const record = source as {
      readonly hardware_aec?: unknown;
      readonly capabilities?: unknown;
    };
    if (typeof record.hardware_aec === 'boolean') {
      return record.hardware_aec;
    }
    return capabilitiesContainHardwareAec(record.capabilities);
  }

  return false;
}

/** Mô tả ngắn gọn chế độ khử vọng đang áp dụng cho log/chẩn đoán. */
export function describeCupMicAecMode(source: CupHardwareAecSource): CupMicAecMode {
  return hasHardwareAecCapability(source)
    ? 'hardware_aec_bypass_browser'
    : 'browser_aec_fallback';
}

/**
 * Tạo đối tượng ràng buộc `audio` cho `navigator.mediaDevices.getUserMedia`.
 *
 * - Khi `hardware_aec` bật: tắt cả 3 lớp DSP trình duyệt (`echoCancellation: false`,
 *   `noiseSuppression: false`, `autoGainControl: false`) để không chồng lớp lên XVF3800.
 * - Khi không có `hardware_aec` hoặc không rõ: giữ hành vi cũ (`echoCancellation: true`,
 *   `noiseSuppression: false`, `autoGainControl: false` trừ khi caller truyền tường minh).
 */
export function buildCupMicAudioConstraints(
  options: CupMicAudioConstraintsOptions = {},
): CupMicAudioTrackConstraints {
  const safeSampleRate =
    typeof options.targetSampleRate === 'number' &&
    Number.isFinite(options.targetSampleRate) &&
    options.targetSampleRate > 0
      ? options.targetSampleRate
      : DEFAULT_CUP_MIC_SAMPLE_RATE;

  if (hasHardwareAecCapability(options.hardwareAec)) {
    return {
      channelCount: 1,
      sampleRate: safeSampleRate,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
  }

  return {
    channelCount: 1,
    sampleRate: safeSampleRate,
    echoCancellation: true,
    noiseSuppression: options.fallbackNoiseSuppression === true,
    autoGainControl: options.fallbackAutoGainControl === true,
  };
}
