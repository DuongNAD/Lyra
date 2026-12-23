/**
 * Quanh nhân vật đang có gì rơi, và cái ngẩng nhìn trời. Hàm thuần, không kéo three.js.
 * Luật: hứng mưa lúc nào cũng phải có mưa hoặc tuyết — trời không có thì thêm cơn mưa tạm quanh
 * nhân vật; thời tiết đã lưu và lời Lyra nói về thời tiết không đổi.
 */
import type { VRM } from '@pixiv/three-vrm';
import type { GroundWeather } from './groundWeather';

export type SkyKind = 'rain' | 'storm' | 'snow';

export interface Sky {
  kind: SkyKind | null;
  /** Đang diễn hứng mưa: mưa/tuyết phải hiện kể cả khi không có đất. */
  forced: boolean;
  /** Mưa/bão/tuyết thật đang có; `null` là không (hạt nếu có là do động tác). */
  real: SkyKind | null;
  gesture: string | null;
}

export function skyFor(weather: GroundWeather | null, gesture: string | null): Sky {
  const real =
    weather?.kind === 'rain' || weather?.kind === 'storm' || weather?.kind === 'snow' ? weather.kind : null;
  const forced = gesture === 'rain_catch';
  return { kind: real ?? (forced ? 'rain' : null), forced, gesture, real };
}

/** Phần góc ngẩng chia cho cổ (còn lại cho đầu) để gáy không gãy một khớp. */
const NECK_SHARE = 0.45;

/** Cộng góc ngẩng và góc nghiêng (radian) vào cổ và đầu; gọi sau khi animation đã đặt tư thế của khung. */
export function applySkyGlance(vrm: VRM, pitch: number, roll = 0): void {
  if (!(pitch > 0) && !(roll > 0)) return;
  // Trục X của VRM0 quay ngược so với VRM1.
  const forward = vrm.meta?.metaVersion === '0' ? -1 : 1;
  for (const [bone, share] of [['neck', NECK_SHARE], ['head', 1 - NECK_SHARE]] as const) {
    const node = vrm.humanoid?.getNormalizedBoneNode(bone);
    if (!node) continue;
    node.rotation.x -= forward * pitch * share;
    node.rotation.z += forward * roll * share;
  }
}

/** Người dùng bật "giảm chuyển động". Worker không hỏi được nên luồng chính hỏi hộ. */
export function prefersReducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}
