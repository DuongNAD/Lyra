/**
 * cupTextLayer.ts — Quy tắc lớp chữ màn hình Cốc (K236 — bước 12)
 * ===============================================================
 * - Quy định kích thước tối thiểu (>= 51 px, mục tiêu 64 px) ở độ phân giải màn cốc 1080×2400.
 * - Ẩn nút cảm ứng ở hồ sơ Pi (DFR1262 không cảm ứng, K120).
 * - Phụ đề là tuỳ chọn và giữ mặc định TẮT (`false`), bật qua prop, `?subtitles=1` hoặc
 *   `<meta name="liva-cup-subtitles" content="1">`.
 * - Ưu tiên hiển thị trạng thái tắt mic tức thì (< 1 giây) trước mọi trạng thái nghe/nói/nghĩ.
 */
import type { BrainState } from './bodyLinkCodec';
import type { CupRenderProfileName } from './cupRenderProfile';
import { parseCupTimerDetail } from '../composables/useTimerNotifications';
import { isCupWeatherDetail } from './cupWeather';

/** Độ phân giải màn AMOLED dọc chuẩn của Cốc (DFR1262). */
export const CUP_DISPLAY_WIDTH_PX = 1080;
export const CUP_DISPLAY_HEIGHT_PX = 2400;

/** Trần dưới bắt buộc (51 px) và cỡ mục tiêu (64 px) cho chữ trạng thái & phụ đề trên Cốc. */
export const CUP_MIN_TEXT_PX = 51;
export const CUP_TARGET_TEXT_PX = 64;
export const CUP_SECONDARY_TEXT_PX = 52;

/** Tên phông tiếng Việt nhúng sẵn (SIL OFL 1.1). */
export const CUP_EMBEDDED_FONT_FAMILY = 'Be Vietnam Pro';

/** Tên thẻ `<meta>` cho phép bật phụ đề tuỳ chọn ở cấu hình tĩnh (mặc định tắt). */
export const CUP_SUBTITLES_META_NAME = 'liva-cup-subtitles';

/** Giới hạn ký tự phụ đề để không tràn xuống vùng mặt nhân vật. */
export const MAX_CUP_SUBTITLE_CHARS = 220;

export type CupTextLayerMode =
  | 'muted'
  | 'listening'
  | 'speaking'
  | 'thinking'
  | 'sleeping'
  | 'none';

export interface CupSubtitlesResolveOptions {
  /** Prop tường minh (thắng query và meta). */
  prop?: boolean;
  /** Chuỗi query để kiểm thử (mặc định đọc `window.location.search`). */
  search?: string;
  /** Nội dung `<meta name="liva-cup-subtitles">` (tuỳ chọn cho test). */
  metaContent?: string | null;
  /** Document để đọc thẻ meta (mặc định `document`). */
  doc?: Document | null;
}

export interface CupTextLayerStateInput {
  isMicMuted: boolean;
  isSleeping: boolean;
  listeningActive: boolean;
  isBrainSpeaking: boolean;
  brainState: BrainState | null;
  connectionConnected: boolean;
}

/**
 * Quyết định có hiển thị cụm nút cảm ứng dưới đáy (`cup-controls`) hay không.
 * - Hồ sơ `'pi'` (màn DFR1262 không cảm ứng, K120): luôn `false` (ẩn hoàn toàn).
 * - Hồ sơ `'default'` (mô phỏng desktop / dev): `true`.
 */
export function shouldShowCupTouchControls(profile: CupRenderProfileName): boolean {
  return profile !== 'pi';
}

/** Phân tích cờ bật/tắt phụ đề từ chuỗi query hoặc meta; giá trị lạ trả `null`. */
export function parseCupSubtitlesFlag(raw: string | null | undefined): boolean | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return null;
}

/**
 * Xác định phụ đề có được bật hay không.
 * - Giữ nguyên mặc định hiện tại: **`false` (tắt)**.
 * - Thứ tự ưu tiên: `prop` tường minh > query `?subtitles=` > `<meta name="liva-cup-subtitles">` > `false`.
 */
export function resolveCupSubtitlesEnabled(options: CupSubtitlesResolveOptions = {}): boolean {
  if (typeof options.prop === 'boolean') {
    return options.prop;
  }

  const search =
    options.search !== undefined
      ? options.search
      : typeof window !== 'undefined' && window.location
        ? window.location.search
        : '';

  if (search) {
    const params = new URLSearchParams(search);
    if (params.has('subtitles')) {
      const parsed = parseCupSubtitlesFlag(params.get('subtitles'));
      return parsed ?? false;
    }
  }

  let metaValue: string | null | undefined = options.metaContent;
  if (metaValue === undefined) {
    const doc = options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;
    metaValue =
      doc?.querySelector(`meta[name="${CUP_SUBTITLES_META_NAME}"]`)?.getAttribute('content') ?? null;
  }

  return parseCupSubtitlesFlag(metaValue) ?? false;
}

/**
 * Trích văn bản phụ đề an toàn từ trường `STATE.detail` của Body Link.
 * - Bỏ qua mọi chuỗi điều khiển hẹn giờ/báo thức (`parseCupTimerDetail`).
 * - Xoá phụ đề khi về `idle` / `interrupted` hoặc chuỗi trống.
 * - Chuẩn hoá khoảng trắng và cắt gọn trong `MAX_CUP_SUBTITLE_CHARS`.
 */
export function extractCupSubtitleFromStateDetail(
  state: BrainState,
  detail: string | null | undefined,
): string | null {
  if (state === 'idle' || state === 'interrupted') {
    return null;
  }
  if (typeof detail !== 'string') {
    return null;
  }
  // `cup_announce` là nhãn máy của lõi (âm báo), không phải lời để hiện.
  if (parseCupTimerDetail(detail) !== null || detail === 'cup_announce' || isCupWeatherDetail(detail)) {
    return null;
  }
  const normalized = detail.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= MAX_CUP_SUBTITLE_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_CUP_SUBTITLE_CHARS - 1).trimEnd()}…`;
}

/**
 * Tính cỡ chữ mục tiêu (px) theo chiều rộng khung cốc — khớp công thức CSS trong `cupFont.css`.
 * Ở độ phân giải chuẩn `1080×2400`: `computeCupFontSizePx(1080)` trả đúng `64` (>= 51 px).
 */
export function computeCupFontSizePx(
  frameWidthPx: number,
  targetPx: number = CUP_TARGET_TEXT_PX,
  minPreviewPx: number = 20,
): number {
  if (!Number.isFinite(frameWidthPx) || frameWidthPx <= 0) {
    return targetPx;
  }
  const scaled = Math.round((frameWidthPx * targetPx) / CUP_DISPLAY_WIDTH_PX);
  return Math.max(minPreviewPx, Math.min(targetPx, scaled));
}

/**
 * Xác định chế độ hiển thị chính trên lớp chữ Cốc.
 * Trạng thái tắt mic luôn có ưu tiên cao nhất để nhận ra trong < 1 giây.
 */
export function deriveCupTextLayerMode(input: CupTextLayerStateInput): CupTextLayerMode {
  if (input.isMicMuted) return 'muted';
  if (input.isSleeping) return 'sleeping';
  if (input.listeningActive) return 'listening';
  if (input.isBrainSpeaking) return 'speaking';
  if (input.connectionConnected && input.brainState === 'thinking') return 'thinking';
  return 'none';
}
