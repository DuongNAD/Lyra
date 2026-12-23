/**
 * statusColors.ts — Nguồn màu trạng thái duy nhất (SSOT) cho Cốc Lyra (K223)
 * =========================================================================
 * Nạp trực tiếp từ `packages/liva-common/status-colors.json` — cùng tệp JSON mà
 * `crates/liva-cup-bridge/src/wled.rs` nhúng bằng `include_str!` phía Rust.
 *
 * Bảo đảm viền sáng màn hình, bệ phát sáng dưới chân nhân vật và vòng LED WLED
 * cùng dùng đúng một giá trị RGB cho mỗi trạng thái, với độ sáng LED 10–30/255
 * khi màn đang hiển thị.
 */
import rawPalette from '../status-colors.json';

export type RgbTuple = readonly [number, number, number];

export type CupStatusPresetName =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'sleep'
  | 'alert'
  | 'muted'
  | 'off';

export type CupStatusAliasName =
  | 'listen'
  | 'think'
  | 'speak'
  | 'error'
  | 'interrupted';

export type CupStatusName = CupStatusPresetName | CupStatusAliasName;

export interface CupStatusColorSpec {
  readonly on: boolean;
  readonly rgb: RgbTuple | null;
  readonly hex: string | null;
  readonly ledBrightness: number;
  readonly wledFx: number | null;
  readonly wledFxName: string | null;
}

export interface CupStatusPalette {
  readonly version: number;
  readonly screenActiveLedBrightnessRange: {
    readonly min: number;
    readonly max: number;
  };
  readonly wledMaxBrightnessAbl: number;
  readonly presetOrder: readonly CupStatusPresetName[];
  readonly statusAliases: Readonly<Record<CupStatusAliasName, CupStatusPresetName>>;
  readonly states: Readonly<Record<CupStatusPresetName, CupStatusColorSpec>>;
}

export const CUP_STATUS_PALETTE: CupStatusPalette = rawPalette as unknown as CupStatusPalette;

export const CUP_STATUS_PRESETS: readonly CupStatusPresetName[] = CUP_STATUS_PALETTE.presetOrder;

export const SCREEN_ACTIVE_LED_BRIGHTNESS_MIN: number =
  CUP_STATUS_PALETTE.screenActiveLedBrightnessRange.min;

export const SCREEN_ACTIVE_LED_BRIGHTNESS_MAX: number =
  CUP_STATUS_PALETTE.screenActiveLedBrightnessRange.max;

/** Chuẩn hoá tên trạng thái (gồm cả alias `listen`/`think`/`speak`/`error`) về tên preset chuẩn. */
export function normalizeCupStatusName(name: string): CupStatusPresetName {
  const key = name.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CUP_STATUS_PALETTE.states, key)) {
    return key as CupStatusPresetName;
  }
  if (Object.prototype.hasOwnProperty.call(CUP_STATUS_PALETTE.statusAliases, key)) {
    return CUP_STATUS_PALETTE.statusAliases[key as CupStatusAliasName];
  }
  return 'idle';
}

/** Tra cấu hình màu & LED từ nguồn duy nhất cho một trạng thái (hoặc alias). */
export function resolveCupStatusColor(name: CupStatusName | string): CupStatusColorSpec {
  const canonical = normalizeCupStatusName(name);
  return CUP_STATUS_PALETTE.states[canonical];
}

/** Định dạng bộ `[R, G, B]` thành `"R, G, B"` dùng trong biến CSS `rgba(var(--cup-status-rgb), α)`. */
export function formatRgbCssTuple(rgb: RgbTuple | null): string {
  if (!rgb) return '0, 0, 0';
  return `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`;
}

/** Chuyển bộ `[R, G, B]` sang chuỗi `#RRGGBB` viết hoa để đối chiếu nhất quán. */
export function rgbTupleToHex(rgb: RgbTuple): string {
  const toHex = (n: number): string => {
    const clamped = Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : 0;
    return clamped.toString(16).padStart(2, '0');
  };
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`.toUpperCase();
}
