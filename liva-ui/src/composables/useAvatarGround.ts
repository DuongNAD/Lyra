/**
 * Chọn nền dưới chân nhân vật: không có, theo ngày/đêm, hoặc theo thời tiết.
 *
 * Chỉ mức `weather` (người dùng tự bật) mới cho lõi gọi Open-Meteo định kỳ. Mức `basic` không ra mạng:
 * nó dùng giờ máy, và dùng lại kết quả nếu người dùng vừa tự hỏi Lyra về thời tiết.
 */
import { ref, type Ref } from 'vue';
import { normalizeGroundWeather, type GroundWeather } from '../utils/groundWeather';

export const GROUND_MODE_STORAGE_KEY = 'liva_avatar_ground';
export const GROUND_MODES = ['off', 'basic', 'weather'] as const;
export type GroundMode = (typeof GROUND_MODES)[number];

/** Nhịp hỏi lõi. Lõi tự giữ kết quả, chỉ ra mạng khoảng 25 phút một lần. */
export const GROUND_POLL_MS = 60_000;

export function normalizeGroundMode(raw: unknown): GroundMode {
  return GROUND_MODES.find((mode) => mode === raw) ?? 'basic';
}

export function readGroundMode(): GroundMode {
  try {
    return normalizeGroundMode(globalThis.localStorage?.getItem(GROUND_MODE_STORAGE_KEY));
  } catch {
    return 'basic';
  }
}

export function writeGroundMode(mode: GroundMode): void {
  try {
    globalThis.localStorage?.setItem(GROUND_MODE_STORAGE_KEY, mode);
  } catch {
    // Chế độ riêng tư hoặc hết chỗ lưu: chỉ mất lựa chọn, không ảnh hưởng nhân vật.
  }
}

/** Nền khi chưa biết thời tiết: trời quang, sáng hay tối theo giờ máy. */
export function groundFromClock(now: Date): GroundWeather {
  const hour = now.getHours();
  return { kind: 'clear', isDay: hour >= 6 && hour < 18 };
}

export interface AvatarGroundHandle {
  mode: Ref<GroundMode>;
  ground: Ref<GroundWeather | null>;
  start: () => void;
  stop: () => void;
}

/** `query(refresh)` hỏi lệnh `weather:current`; `refresh = false` tuyệt đối không ra mạng. */
export function useAvatarGround(query: (refresh: boolean) => Promise<unknown>): AvatarGroundHandle {
  const mode = ref<GroundMode>(readGroundMode());
  const initial = mode.value === 'off' ? null : groundFromClock(new Date());
  const ground = ref<GroundWeather | null>(initial);
  let timer: ReturnType<typeof setInterval> | null = null;
  let epoch = 0;

  const apply = (next: GroundWeather | null) => {
    const current = ground.value;
    if (
      current?.kind === next?.kind &&
      current?.isDay === next?.isDay &&
      current?.temperatureC === next?.temperatureC
    ) {
      return;
    }
    ground.value = next;
  };

  async function refresh() {
    const token = ++epoch;
    if (mode.value === 'off') {
      apply(null);
      return;
    }
    const answer = await query(mode.value === 'weather').catch(() => null);
    const known = normalizeGroundWeather(answer);
    if (token === epoch) apply(known ?? groundFromClock(new Date()));
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== GROUND_MODE_STORAGE_KEY) return;
    mode.value = normalizeGroundMode(event.newValue);
    void refresh();
  };

  return {
    mode,
    ground,
    start() {
      if (timer) return;
      globalThis.addEventListener?.('storage', onStorage as EventListener);
      timer = setInterval(() => void refresh(), GROUND_POLL_MS);
      void refresh();
    },
    stop() {
      epoch += 1;
      globalThis.removeEventListener?.('storage', onStorage as EventListener);
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
