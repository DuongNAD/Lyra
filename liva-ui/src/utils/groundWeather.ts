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
  /** Nhiệt độ lõi trả kèm (làm tròn độ); chỉ để chọn cử chỉ nóng/lạnh. */
  temperatureC?: number;
}

export function normalizeGroundWeather(raw: unknown): GroundWeather | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, isDay, temperatureC } = raw as {
    kind?: unknown;
    isDay?: unknown;
    temperatureC?: unknown;
  };
  const known = GROUND_WEATHER_KINDS.find((k) => k === kind);
  if (!known) return null;
  const weather: GroundWeather = { kind: known, isDay: isDay !== false };
  if (typeof temperatureC === 'number' && Number.isFinite(temperatureC)) {
    weather.temperatureC = Math.round(temperatureC);
  }
  return weather;
}
