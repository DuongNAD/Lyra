/**
 * Kiểu thời tiết cho mảnh đất dưới chân nhân vật.
 * Tách khỏi `avatarGroundPatch.ts` để cửa sổ widget dùng được mà không kéo theo three.js lúc khởi động.
 */
/** Có mảnh đất thì đứng cao hơn mép dưới màn hình một chút, không thì phần trước của đất bị cắt. */
export const GROUND_FLOOR_Y = 0.95;

export const GROUND_WEATHER_KINDS = ['clear', 'cloudy', 'fog', 'rain', 'snow', 'storm'] as const;
export type GroundWeatherKind = (typeof GROUND_WEATHER_KINDS)[number];

export interface GroundWeather {
  kind: GroundWeatherKind;
  isDay: boolean;
}

export function normalizeGroundWeather(raw: unknown): GroundWeather | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, isDay } = raw as { kind?: unknown; isDay?: unknown };
  const known = GROUND_WEATHER_KINDS.find((k) => k === kind);
  return known ? { kind: known, isDay: isDay !== false } : null;
}
