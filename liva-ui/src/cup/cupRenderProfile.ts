/**
 * cupRenderProfile.ts — Hồ sơ hiển thị nhẹ cho Cốc Lyra trên Raspberry Pi 5 (D44)
 * ===============================================================================
 * `cup.html` chạy trong Chromium kiosk trên Raspberry Pi 5 ở màn hình dọc 1080×2400 (50 Hz).
 * Hồ sơ `pi` (`?profile=pi` hoặc `<meta name="liva-cup-profile" content="pi">`) áp các trần
 * tiết kiệm GPU/CPU mà KHÔNG làm đổi hành vi hồ sơ mặc định của desktop:
 * - Trần tỉ lệ điểm ảnh (`maxRenderScale = 0.75` → 810×1800 thay vì 966×2147, giảm ~29.7% pixel);
 *   Hỗ trợ thử nghiệm/tuỳ chọn cho hồ sơ `pi` qua `?aa=off|msaa|fxaa` (hoặc `<meta name="liva-cup-aa">`)
 *   và `?scale=0.75|0.85|1` (hoặc `<meta name="liva-cup-scale">`) cho K202; mặc định giữ nguyên
 *   `off` (`antialias = false`, `fxaa = false`) và `0.75` cho tới khi chốt số đo FPS thực trên Pi 5.
 * - Trần 30 FPS (`maxFps = 30`, cả lúc đang nói/khẩu hình lẫn vòng đọc FFT RMS).
 *   Lưu ý trên màn DFR1262 50 Hz (20 ms mỗi lần làm tươi): `computeMinFrameIntervalMs(30) = 33 ms`
 *   nên khung chỉ vẽ được cách một lần làm tươi (40 ms), cho ra thực tế **25 FPS ổn định**
 *   (ngưỡng nghiệm thu: **≥ 24 FPS ổn định**, p95 thời gian khung ≤ ~42 ms).
 *   **Không** hạ `CUP_PI_MAX_FPS` xuống 25: khoảng 40 ms sát nhịp 20 ms×2 của màn 50 Hz,
 *   dao động vsync nhỏ sẽ làm rớt khung xuống 16,7 FPS (60 ms);
 * - Tắt WebGL MSAA (`antialias = false`);
 * - Tắt bóng tiếp xúc dưới chân (`contactShadow = false`, vốn vô hình trên nền #000000 của Cốc);
 * - Giới hạn bước phụ vật lý spring-bone (`maxPhysicsSubsteps = 1`);
 * - Tắt quét hộp bao click-through 10 Hz (`boundsPolling = false`, chỉ cần cho cửa sổ desktop);
 * - Tắt `backdrop-filter: blur(...)` và glow bóng mờ tốn băng thông trên nền WebGL.
 */

export type CupRenderProfileName = 'default' | 'pi';
/** Chế độ khử răng cưa cho hồ sơ `pi` (K202: `off` mặc định, `msaa` bật WebGL MSAA, `fxaa` bật hậu kỳ FXAA). */
export type CupPiAntialiasMode = 'off' | 'msaa' | 'fxaa';

export const CUP_RENDER_PROFILE_META_NAME = 'liva-cup-profile';
export const CUP_RENDER_AA_META_NAME = 'liva-cup-aa';
export const CUP_RENDER_SCALE_META_NAME = 'liva-cup-scale';
export const CUP_PI_MAX_RENDER_SCALE = 0.75;
export const CUP_PI_ALLOWED_RENDER_SCALES: readonly number[] = Object.freeze([0.75, 0.85, 1]);
/** Mức lọc dị hướng (anisotropic filtering) cho desktop (KA7: đạt đỉnh nét như 16× trên khung chân dung). */
export const CUP_DESKTOP_TEXTURE_ANISOTROPY = 8;
/** Mức lọc dị hướng cho hồ sơ Pi 5 (KA7: giữ 97–98 % độ nét góc xiên với một nửa số lần lấy mẫu). */
export const CUP_PI_TEXTURE_ANISOTROPY = 4;
/**
 * Trần FPS cho hồ sơ `pi` (giữ ở `30` → khoảng tối thiểu `33 ms`).
 * Trên màn 50 Hz (20 ms/nhịp), khung chỉ vẽ được cách một nhịp nên thực tế đạt tối đa 25 FPS
 * (ngưỡng đạt: ≥ 24 FPS ổn định, p95 thời gian khung ≤ ~42 ms).
 * KHÔNG đổi sang `25`: khoảng 40 ms sát nhịp 20 ms×2, dao động thời gian nhỏ sẽ gây rơi khung.
 */
export const CUP_PI_MAX_FPS = 30;

export interface AvatarRenderProfileConfig {
  readonly profile: CupRenderProfileName;
  /** Trần tỉ lệ điểm ảnh (render scale / DPR). `null` = dùng mặc định desktop (`MAX_RENDER_PIXELS`). */
  readonly maxRenderScale: number | null;
  /** Trần FPS tối đa (kể cả khi đang nói). `null` = không ép trần khi hoạt động. */
  readonly maxFps: number | null;
  /** Bật/tắt WebGL antialias (MSAA). */
  readonly antialias: boolean;
  /** Bật/tắt hậu kỳ FXAA qua `EffectComposer` + `FXAAShader` (K202 Phần 2, mặc định `false`). */
  readonly fxaa: boolean;
  /** Bật/tắt mesh bóng tiếp xúc dưới chân avatar. */
  readonly contactShadow: boolean;
  /** Số bước phụ tối đa cho `vrm.update()` mỗi khung hình. */
  readonly maxPhysicsSubsteps: number;
  /** Bật/tắt quét `Box3.setFromObject` 10 Hz phục vụ click-through desktop. */
  readonly boundsPolling: boolean;
  /** Tắt `backdrop-filter: blur(...)` và glow `box-shadow` nặng trên trang Cốc. */
  readonly disableBackdropBlur: boolean;
  /** Bật mipmap trilinear (`LinearMipmapLinearFilter`) cho ảnh 2D của VRM (KA7). */
  readonly textureMipmaps: boolean;
  /** Mức lọc dị hướng mong muốn cho ảnh VRM, sẽ kẹp vào `renderer.capabilities.getMaxAnisotropy()` (KA7). */
  readonly textureAnisotropy: number;
}

export const DEFAULT_AVATAR_RENDER_PROFILE: Readonly<AvatarRenderProfileConfig> = Object.freeze({
  profile: 'default',
  maxRenderScale: null,
  maxFps: null,
  antialias: true,
  fxaa: false,
  contactShadow: true,
  maxPhysicsSubsteps: 2,
  boundsPolling: true,
  disableBackdropBlur: false,
  textureMipmaps: true,
  textureAnisotropy: CUP_DESKTOP_TEXTURE_ANISOTROPY,
});

export const PI_AVATAR_RENDER_PROFILE: Readonly<AvatarRenderProfileConfig> = Object.freeze({
  profile: 'pi',
  maxRenderScale: CUP_PI_MAX_RENDER_SCALE,
  maxFps: CUP_PI_MAX_FPS,
  antialias: false,
  fxaa: false,
  contactShadow: false,
  maxPhysicsSubsteps: 1,
  boundsPolling: false,
  disableBackdropBlur: true,
  textureMipmaps: true,
  textureAnisotropy: CUP_PI_TEXTURE_ANISOTROPY,
});

export interface ResolveCupRenderProfileOptions {
  /** Giá trị hồ sơ truyền tường minh qua prop hoặc test. */
  profileProp?: string | null;
  /** Chuỗi query URL (mặc định đọc `window.location.search`). */
  search?: string | null;
  /** Giá trị thẻ `<meta name="liva-cup-profile">` (tuỳ chọn cho test hoặc cầu nối). */
  metaContent?: string | null;
  /** Giá trị thẻ `<meta name="liva-cup-aa">` (tuỳ chọn cho test hoặc cầu nối). */
  aaMetaContent?: string | null;
  /** Giá trị thẻ `<meta name="liva-cup-scale">` (tuỳ chọn cho test hoặc cầu nối). */
  scaleMetaContent?: string | null;
  /** Tài liệu DOM dùng để đọc thẻ meta khi các `*MetaContent` không truyền. */
  doc?: Document | null;
}

/** Chuẩn hoá tên hồ sơ về `'pi'` hoặc `'default'`. Mọi giá trị lạ rơi về `'default'`. */
export function parseCupRenderProfileName(raw: string | null | undefined): CupRenderProfileName {
  if (typeof raw !== 'string') return 'default';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'pi') return 'pi';
  return 'default';
}

/**
 * Đọc tham số khử răng cưa cho hồ sơ `pi` (`off` | `msaa` | `fxaa`).
 * Mọi giá trị lạ trả `null` để giữ mặc định (`off`).
 */
export function parseCupPiAntialias(raw: string | null | undefined): CupPiAntialiasMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'msaa' || normalized === 'fxaa') {
    return normalized;
  }
  return null;
}

/**
 * Đọc tham số tỉ lệ dựng hình cho hồ sơ `pi` (`0.75` | `0.85` | `1`).
 * Chấp nhận dạng thập phân tương đương (vd. `1.0`). Mọi giá trị ngoài danh sách trả `null`
 * để rơi về mặc định `0.75`.
 */
export function parseCupPiRenderScale(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  const matched = CUP_PI_ALLOWED_RENDER_SCALES.find((allowed) => Math.abs(allowed - value) < 1e-9);
  return matched ?? null;
}

/** Trả cấu hình hồ sơ hiển thị bất biến tương ứng với tên hồ sơ. */
export function getAvatarRenderProfile(
  profile: CupRenderProfileName | string | null | undefined
): AvatarRenderProfileConfig {
  return parseCupRenderProfileName(profile) === 'pi'
    ? PI_AVATAR_RENDER_PROFILE
    : DEFAULT_AVATAR_RENDER_PROFILE;
}

function readMetaContent(
  explicit: string | null | undefined,
  metaName: string,
  docOption: Document | null | undefined
): string {
  if (explicit !== undefined) {
    return explicit?.trim() ?? '';
  }
  const doc = docOption ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) return '';
  const metaEl = doc.querySelector(`meta[name="${metaName}"]`);
  return metaEl?.getAttribute('content')?.trim() ?? '';
}

/**
 * Phân giải hồ sơ hiển thị cho `cup.html` theo thứ tự ưu tiên:
 * 1. `profileProp` (nếu có giá trị khác rỗng);
 * 2. Tham số query `?profile=<tên>` trên URL;
 * 3. Thẻ `<meta name="liva-cup-profile" content="<tên>">` (nếu cầu nối chèn vào);
 * 4. Mặc định `'default'` (giữ nguyên hành vi desktop).
 *
 * Riêng với hồ sơ `'pi'`, đọc thêm tuỳ chọn khử răng cưa (`?aa=off|msaa` hoặc `<meta name="liva-cup-aa">`)
 * và tỉ lệ dựng hình (`?scale=0.75|0.85|1` hoặc `<meta name="liva-cup-scale">`). Giá trị lạ hoặc trống
 * luôn giữ nguyên mặc định (`antialias: false`, `maxRenderScale: 0.75`).
 */
export function resolveCupRenderProfile(
  options: ResolveCupRenderProfileOptions = {}
): AvatarRenderProfileConfig {
  const rawSearch =
    options.search !== undefined
      ? options.search
      : typeof window !== 'undefined'
        ? window.location?.search ?? ''
        : '';
  const params = rawSearch ? new URLSearchParams(rawSearch) : null;

  let resolvedName: CupRenderProfileName = 'default';
  const propValue = options.profileProp?.trim();
  if (propValue) {
    resolvedName = parseCupRenderProfileName(propValue);
  } else {
    const queryProfile = params?.get('profile')?.trim();
    if (queryProfile) {
      resolvedName = parseCupRenderProfileName(queryProfile);
    } else {
      const metaValue = readMetaContent(options.metaContent, CUP_RENDER_PROFILE_META_NAME, options.doc);
      if (metaValue) {
        resolvedName = parseCupRenderProfileName(metaValue);
      }
    }
  }

  if (resolvedName !== 'pi') {
    return DEFAULT_AVATAR_RENDER_PROFILE;
  }

  const queryAa = params?.get('aa');
  const rawAa =
    queryAa !== null && queryAa !== undefined
      ? queryAa
      : readMetaContent(options.aaMetaContent, CUP_RENDER_AA_META_NAME, options.doc);
  const parsedAa = parseCupPiAntialias(rawAa);

  const queryScale = params?.get('scale');
  const rawScale =
    queryScale !== null && queryScale !== undefined
      ? queryScale
      : readMetaContent(options.scaleMetaContent, CUP_RENDER_SCALE_META_NAME, options.doc);
  const parsedScale = parseCupPiRenderScale(rawScale);

  const antialias = parsedAa === 'msaa';
  const fxaa = parsedAa === 'fxaa';
  const maxRenderScale = parsedScale ?? CUP_PI_MAX_RENDER_SCALE;

  if (
    antialias === PI_AVATAR_RENDER_PROFILE.antialias &&
    fxaa === PI_AVATAR_RENDER_PROFILE.fxaa &&
    maxRenderScale === PI_AVATAR_RENDER_PROFILE.maxRenderScale
  ) {
    return PI_AVATAR_RENDER_PROFILE;
  }

  return Object.freeze({
    ...PI_AVATAR_RENDER_PROFILE,
    antialias,
    fxaa,
    maxRenderScale,
  });
}

/**
 * Khoảng cách khung hình tối thiểu (ms) tương ứng với trần `maxFps`.
 * Làm tròn xuống (`Math.floor`) khớp `ECO_FRAME_INTERVAL_MS = 33` cho 30 FPS:
 * - Trên màn 60/120 Hz tránh dao động vsync nhẹ làm rớt xuống 20/24 FPS.
 * - Trên màn 50 Hz (DFR1262, 20 ms/nhịp), 33 ms chỉ cho vẽ cách một nhịp (40 ms = 25 FPS);
 *   giữ nguyên `CUP_PI_MAX_FPS = 30` thay vì 25 (40 ms) để không bị rơi khung do jitter.
 * Trả `0` khi không đặt trần (`null`, `<= 0` hoặc không hữu hạn).
 */
export function computeMinFrameIntervalMs(maxFps: number | null | undefined): number {
  if (typeof maxFps !== 'number' || !Number.isFinite(maxFps) || maxFps <= 0) {
    return 0;
  }
  return Math.floor(1000 / maxFps);
}
