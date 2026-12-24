/**
 * Thời tiết lõi gửi xuống Cốc trong `STATE.detail`: `weather:{"kind":…,"isDay":…,"temperatureC":…}`.
 * Chuỗi điều khiển, không bao giờ là phụ đề.
 */
import { GROUND_WEATHER_KINDS, type GroundWeather } from '../utils/groundWeather';

export const CUP_WEATHER_PREFIX = 'weather:';
/** Lõi coi thời tiết quá 2 giờ là không biết; Cốc cũng bỏ nền cũ sau chừng đó. */
export const CUP_WEATHER_TTL_MS = 2 * 60 * 60 * 1000;

export function isCupWeatherDetail(detail: string | null | undefined): boolean {
  return typeof detail === 'string' && detail.startsWith(CUP_WEATHER_PREFIX);
}

/** `null` khi không phải thời tiết hoặc sai kiểu; nhiệt độ sai kiểu thì chỉ bỏ riêng nhiệt độ. */
export function parseCupWeatherDetail(detail: string | null | undefined): GroundWeather | null {
  if (!isCupWeatherDetail(detail)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse((detail as string).slice(CUP_WEATHER_PREFIX.length));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const { kind, isDay, temperatureC } = raw as Record<string, unknown>;
  const known = GROUND_WEATHER_KINDS.find((k) => k === kind);
  if (!known || typeof isDay !== 'boolean') return null;
  const weather: GroundWeather = { kind: known, isDay };
  if (typeof temperatureC === 'number' && Number.isFinite(temperatureC)) {
    weather.temperatureC = Math.round(temperatureC);
  }
  return weather;
}
