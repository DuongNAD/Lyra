/**
 * cupRenderProfile.ts — Hồ sơ hiển thị nhẹ cho Cốc Lyra trên Raspberry Pi 5 (D44)
 * ===============================================================================
 * `cup.html` chạy trong Chromium kiosk trên Raspberry Pi 5 ở màn hình dọc 1080×2400 (50 Hz).
 * Hồ sơ `pi` (`?profile=pi` hoặc `<meta name="liva-cup-profile" content="pi">`) áp các trần
 * tiết kiệm GPU/CPU mà KHÔNG làm đổi hành vi hồ sơ mặc định của desktop:
 * - Trần tỉ lệ điểm ảnh (`maxRenderScale = 0.75` → 810×1800 thay vì 966×2147, giảm ~29.7% pixel);
 *   Hỗ trợ thử nghiệm/tuỳ chọn cho hồ sơ `pi` qua `?aa=off|msaa|fxaa` (hoặc `<meta name="liva-cup-aa">`),
 *   `?scale=0.75|0.85|1` (hoặc `<meta name="liva-cup-scale">`) cho K202 và `?maxfps=25|30|40|50|60`
 *   (hoặc `<meta name="liva-cup-maxfps">`) cho KA25.
 * - Khử răng cưa mặc định `aa=msaa` (`antialias = true`, `fxaa = false`) theo số đo thực tế trên
 *   Raspberry Pi 5 ngày 14/12 (`test_runs/lead_PI_BELLATRIX_1412.md`: `to15` + MSAA 4× chỉ làm GPU bận
 *   tăng từ 17,7 % lên 21,4 %, FPS không đổi, mỗi khung vẽ 2–3 ms); `?aa=off|fxaa` vẫn ghi đè được.
 * - Trần 31 FPS mặc định (`CUP_PI_MAX_FPS = 31`, cả lúc đang nói/khẩu hình lẫn vòng đọc FFT RMS);
 *   bộ đếm nhịp cố định cộng dồn có dung sai (`createFramePacer`) khắc phục lỗi tụt 23,3 FPS trên
 *   màn 60 Hz do jitter vsync và hỗ trợ thử `?maxfps=25|30|40|50|60` trong ma trận đo Pi (KA20).
 * - Tắt bóng tiếp xúc dưới chân (`contactShadow = false`, vốn vô hình trên nền #000000 của Cốc);
 * - Giới hạn bước phụ vật lý spring-bone (`maxPhysicsSubsteps = 1`);
 * - Tắt quét hộp bao click-through 10 Hz (`boundsPolling = false`, chỉ cần cho cửa sổ desktop);
 * - Tắt `backdrop-filter: blur(...)` và glow bóng mờ tốn băng thông trên nền WebGL.
 */

export type CupRenderProfileName = 'default' | 'pi';
/** Chế độ khử răng cưa cho hồ sơ `pi` (KA25: `msaa` mặc định theo số đo Pi 14/12, `off` tắt AA, `fxaa` bật hậu kỳ FXAA). */
export type CupPiAntialiasMode = 'off' | 'msaa' | 'fxaa';

export const CUP_RENDER_PROFILE_META_NAME = 'liva-cup-profile';
export const CUP_RENDER_AA_META_NAME = 'liva-cup-aa';
export const CUP_RENDER_SCALE_META_NAME = 'liva-cup-scale';
export const CUP_RENDER_MAX_FPS_META_NAME = 'liva-cup-maxfps';
export const CUP_PI_MAX_RENDER_SCALE = 0.75;
export const CUP_PI_ALLOWED_RENDER_SCALES: readonly number[] = Object.freeze([0.75, 0.85, 1]);
export const CUP_PI_ALLOWED_MAX_FPS: readonly number[] = Object.freeze([25, 30, 40, 50, 60]);
/**
 * Ngưỡng dung sai sớm tối đa (ms) cho bộ đếm nhịp khung hình cố định cộng dồn (KA25).
 * Hấp thụ dao động vsync ±0,5 ms (và jitter nhẹ tới ±1,5 ms) mà vẫn tách sạch 1 nhịp 60 Hz
 * (16,67 ms) khỏi chu kỳ 50 FPS (20 ms - 2 ms = 18 ms > 17,17 ms).
 */
export const FRAME_PACER_MAX_EARLY_TOLERANCE_MS = 2;
/** Mức lọc dị hướng (anisotropic filtering) cho desktop (KA7: đạt đỉnh nét như 16× trên khung chân dung). */
export const CUP_DESKTOP_TEXTURE_ANISOTROPY = 8;
/** Mức lọc dị hướng cho hồ sơ Pi 5 (KA7: giữ 97–98 % độ nét góc xiên với một nửa số lần lấy mẫu). */
export const CUP_PI_TEXTURE_ANISOTROPY = 4;
/**
 * Trần FPS cho hồ sơ `pi` (giữ ở `30` → khoảng tối thiểu `33 ms`).
 * Trên màn 50 Hz (20 ms/nhịp), khung chỉ vẽ được cách một nhịp nên thực tế đạt tối đa 25 FPS
 * (ngưỡng đạt: ≥ 24 FPS ổn định, p95 thời gian khung ≤ ~42 ms).
 * Đặt 31 (không phải 30) vì đo trên Pi 5 ngày 23/12: nhịp rAF trung vị 16,2 ms, trần 30 (33,33 ms) dài
 * hơn hai nhịp (32,4 ms) nên lịch nợ dần và có lúc phải chờ nhịp thứ ba (48,7 ms). Tỉ lệ khung ba nhịp
 * đổi theo từng lần nạp trang nên p95 nhảy giữa 39 và 48 ms; trần 31 (32,26 ms) nằm dưới hai nhịp, tám
 * lần nạp đều p95 <= 38,4 ms. `?maxfps=30` trả về trần cũ để đo đối chứng.
 * KHÔNG đổi sang `25`: khoảng 40 ms sát nhịp 20 ms×2, dao động thời gian nhỏ sẽ gây rơi khung.
 */
export const CUP_PI_MAX_FPS = 31;
/**
 * Nhịp vẽ khi cốc ngủ (mất nối LIVA, màn gần đen): nhân vật vẫn thở, nền hạt vẫn trôi nên bộ canh khung hình
 * của kiosk (`deploy/cup/kiosk-autostart.sh#watch_frames`) vẫn thấy trang sống. Không dùng khi đang có người
 * trò chuyện: sàn 30 FPS cho nhân vật đang được nhìn (U31) giữ nguyên.
 */
export const REST_MAX_FPS = 10;

export interface AvatarRenderProfileConfig {
  readonly profile: CupRenderProfileName;
  /** Trần tỉ lệ điểm ảnh (render scale / DPR). `null` = dùng mặc định desktop (`maxRenderPixels()`). */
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
  antialias: true,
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
  /** Giá trị thẻ `<meta name="liva-cup-maxfps">` (tuỳ chọn cho test hoặc cầu nối). */
  maxFpsMetaContent?: string | null;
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
 * Mọi giá trị lạ trả `null` để giữ mặc định (`msaa`).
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
 * Đọc tham số trần FPS thử nghiệm cho hồ sơ `pi` (`25` | `30` | `50` | `60`, KA25).
 * Giá trị ngoài danh sách hoặc không phải số nguyên dương trả `null` để giữ mặc định `CUP_PI_MAX_FPS = 31`.
 */
export function parseCupPiMaxFps(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return CUP_PI_ALLOWED_MAX_FPS.includes(value) ? value : null;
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
 * Riêng với hồ sơ `'pi'`, đọc thêm tuỳ chọn khử răng cưa (`?aa=off|msaa|fxaa` hoặc `<meta name="liva-cup-aa">`),
 * tỉ lệ dựng hình (`?scale=0.75|0.85|1` hoặc `<meta name="liva-cup-scale">`), và trần FPS thử nghiệm
 * (`?maxfps=25|30|40|50|60` hoặc `<meta name="liva-cup-maxfps">`). Giá trị lạ hoặc trống luôn giữ nguyên
 * mặc định (`antialias: true`, `fxaa: false`, `maxRenderScale: 0.75`, `maxFps: 31`).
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

  const queryMaxFps = params?.get('maxfps');
  const rawMaxFps =
    queryMaxFps !== null && queryMaxFps !== undefined
      ? queryMaxFps
      : readMetaContent(options.maxFpsMetaContent, CUP_RENDER_MAX_FPS_META_NAME, options.doc);
  const parsedMaxFps = parseCupPiMaxFps(rawMaxFps);

  const effectiveAa: CupPiAntialiasMode = parsedAa ?? 'msaa';
  const antialias = effectiveAa === 'msaa';
  const fxaa = effectiveAa === 'fxaa';
  const maxRenderScale = parsedScale ?? CUP_PI_MAX_RENDER_SCALE;
  const maxFps = parsedMaxFps ?? CUP_PI_MAX_FPS;

  if (
    antialias === PI_AVATAR_RENDER_PROFILE.antialias &&
    fxaa === PI_AVATAR_RENDER_PROFILE.fxaa &&
    maxRenderScale === PI_AVATAR_RENDER_PROFILE.maxRenderScale &&
    maxFps === PI_AVATAR_RENDER_PROFILE.maxFps
  ) {
    return PI_AVATAR_RENDER_PROFILE;
  }

  return Object.freeze({
    ...PI_AVATAR_RENDER_PROFILE,
    antialias,
    fxaa,
    maxRenderScale,
    maxFps,
  });
}

/**
 * Khoảng cách khung hình tối thiểu (ms, làm tròn xuống) tương ứng với trần `maxFps`.
 * Giữ lại cho tính tương thích ngược với các bài đo/kiểm thử D44/M47 (`30 -> 33`).
 * Vòng lặp dựng hình thực tế dùng `computeTargetFrameIntervalMs` + `createFramePacer` (KA25).
 */
export function computeMinFrameIntervalMs(maxFps: number | null | undefined): number {
  if (typeof maxFps !== 'number' || !Number.isFinite(maxFps) || maxFps <= 0) {
    return 0;
  }
  return Math.floor(1000 / maxFps);
}

/**
 * Chu kỳ khung hình mục tiêu chính xác (ms, không cắt phần thập phân) cho `createFramePacer` (KA25).
 * Trả `0` khi không đặt trần (`null`, `<= 0` hoặc không hữu hạn).
 */
export function computeTargetFrameIntervalMs(maxFps: number | null | undefined): number {
  if (typeof maxFps !== 'number' || !Number.isFinite(maxFps) || maxFps <= 0) {
    return 0;
  }
  return 1000 / maxFps;
}

export interface FramePacer {
  /**
   * Quyết định có chạy khung tại `nowMs` hay bỏ qua với chu kỳ mục tiêu `targetIntervalMs` (ms).
   * Dùng bước thời gian cố định cộng dồn kèm dung sai sớm (`<= FRAME_PACER_MAX_EARLY_TOLERANCE_MS`)
   * để dao động vsync ±0,5 ms không làm rớt nhịp (vd. trần 30 đạt đúng 30 FPS trên màn 60 Hz,
   * trần bằng tần số màn vẽ mọi nhịp, trần 50 trên màn 60 Hz đạt đúng 50 FPS).
   */
  shouldRun(nowMs: number, targetIntervalMs: number): boolean;
  /** Đặt lại lịch khung hình khi khởi động lại hoặc dừng vòng lặp. */
  reset(): void;
}

export function createFramePacer(): FramePacer {
  let nextDueMs: number | null = null;
  let lastIntervalMs = 0;
  let lastRenderedMs: number | null = null;

  return {
    reset(): void {
      nextDueMs = null;
      lastIntervalMs = 0;
      lastRenderedMs = null;
    },
    shouldRun(nowMs: number, targetIntervalMs: number): boolean {
      if (!Number.isFinite(targetIntervalMs) || targetIntervalMs <= 0) {
        nextDueMs = null;
        lastIntervalMs = 0;
        if (Number.isFinite(nowMs)) {
          lastRenderedMs = nowMs;
        }
        return true;
      }
      if (!Number.isFinite(nowMs)) {
        return true;
      }

      if (nextDueMs === null) {
        if (
          lastRenderedMs !== null &&
          nowMs >= lastRenderedMs &&
          nowMs - lastRenderedMs < targetIntervalMs * 2
        ) {
          // Chuyển từ không đặt trần (0) sang có trần (vd. vừa bật ECO/idle): neo từ mốc vẽ cuối
          // để không vẽ ngay lập tức ở +16 ms sau khung không đặt trần.
          nextDueMs = lastRenderedMs + targetIntervalMs;
          lastIntervalMs = targetIntervalMs;
        } else {
          nextDueMs = nowMs + targetIntervalMs;
          lastIntervalMs = targetIntervalMs;
          lastRenderedMs = nowMs;
          return true;
        }
      } else if (nowMs < nextDueMs - targetIntervalMs * 2) {
        // Đồng hồ nhảy lùi (test mock) -> neo lại sạch từ `nowMs`
        nextDueMs = nowMs + targetIntervalMs;
        lastIntervalMs = targetIntervalMs;
        lastRenderedMs = nowMs;
        return true;
      } else if (targetIntervalMs !== lastIntervalMs) {
        const prevScheduledMs = nextDueMs - lastIntervalMs;
        nextDueMs = prevScheduledMs + targetIntervalMs;
        lastIntervalMs = targetIntervalMs;
      }

      const earlyToleranceMs = Math.min(targetIntervalMs * 0.2, FRAME_PACER_MAX_EARLY_TOLERANCE_MS);
      if (nowMs + earlyToleranceMs < nextDueMs) {
        return false;
      }

      // Bước thời gian cố định cộng dồn; giới hạn phần "nợ pha" tối đa `min(0.75 * T, 14 ms)`
      // (đủ giữ đúng nhịp 50 FPS trên 60 Hz [nợ tối đa 13,33 ms] và 30 FPS trên 50 Hz [13,33 ms],
      // đồng thời chặn dồn khung sau cú giật dài > 14 ms hoặc khi tab ngủ dậy).
      const maxCarryMs = Math.min(targetIntervalMs * 0.75, 14);
      const rawAdvance = nextDueMs + targetIntervalMs;
      const minNextDueMs = nowMs + targetIntervalMs - maxCarryMs;
      nextDueMs = Math.max(rawAdvance, minNextDueMs);
      lastRenderedMs = nowMs;
      return true;
    },
  };
}
