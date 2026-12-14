/**
 * avatarStateLighting.ts — Đèn đổi màu theo trạng thái cho bản máy bàn (KM3)
 * ==========================================================================
 * Dùng chung nguồn màu duy nhất (SSOT) từ `packages/liva-common/status-colors.json`
 * (K223, nạp qua `liva-common`) cho đèn viền (`avatarPbrRim`) và pha nhẹ đèn phụ
 * (`avatarPbrFill`) trên bản máy bàn (`profile !== 'pi'`), đồng thời giữ nguyên 100%
 * đèn chính (`avatarPbrKey`) để màu da và trang phục của Bellatrix không bị ám màu.
 *
 * Quy tắc an toàn bắt buộc:
 * - **TẮT MẶC ĐỊNH (`enabled = false`)**: khi chưa bật cờ tường minh (`?stateLight=1`,
 *   `localStorage['liva.desktopStateLighting'] === '1'`, hoặc `explicit: true`), bộ điều khiển
 *   là no-op hoàn toàn (0 thay đổi màu/cường độ đèn, đồng nhất pixel với `main`).
 * - **KHÔNG BAO GIỜ chạy trên hồ sơ Pi (`profile === 'pi'`)**: kể cả khi có cờ bật,
 *   luôn fail-closed về `false` để không phát sinh thêm chi phí trên Raspberry Pi 5.
 * - **Không thêm đèn hay post-processing nặng**: chỉ điều biến trực tiếp màu/cường độ
 *   các nguồn đèn sẵn có trong `AvatarLights` (0 draw call thêm, 0 PMREM, 0 cấp phát
 *   đối tượng trong vòng `update`).
 * - **Tự hạ cấp bảo vệ FPS (`auto-degrade`)**: khi thời gian khung trung bình trượt vượt
 *   `33,33 ms` (< 30 FPS) liên tục trong `>= 3 s`, tự hạ về màu đèn gốc an toàn.
 */
import type * as THREE from 'three';
import {
  normalizeCupStatusName,
  resolveCupStatusColor,
  type CupStatusName,
  type CupStatusPresetName,
} from 'liva-common';
import type { AvatarLightRig, AvatarLights } from './avatarLighting';
import type { CupRenderProfileName } from '../cup/cupRenderProfile';

/**
 * Hằng đèn gốc khớp 1:1 với `avatarLighting.ts` (được khoá đối chiếu trong test KM3).
 * Khai báo thuần số để `avatarStateLighting.ts` không kéo `three` vào main-thread bundle `cup.html` (K17).
 */
export const PBR_FILL_BASE_COLOR = 0xf4f7ff;
export const PBR_FILL_BASE_INTENSITY = 0.7;
export const PBR_RIM_BASE_INTENSITY = 0.7;
export const TOON_AMBIENT_BASE_INTENSITY = Math.PI - 2.7;

/** Tên tham số query URL bật opt-in đèn theo trạng thái trên máy bàn. */
export const DESKTOP_STATE_LIGHTING_QUERY_PARAM = 'stateLight';
/** Khoá `localStorage` bật opt-in đèn theo trạng thái trên máy bàn. */
export const DESKTOP_STATE_LIGHTING_STORAGE_KEY = 'liva.desktopStateLighting';
/** Màu trắng gốc của đèn viền PBR (`avatarPbrRim`). */
export const PBR_RIM_BASE_COLOR = 0xffffff;
/** Màu trắng gốc của đèn ambient Toon (`avatarToonAmbient`). */
export const TOON_AMBIENT_BASE_COLOR = 0xffffff;
/** Hằng số thời gian nội suy mượt (giây) — khớp 200 ms với `useAvatarRimState`. */
export const STATE_LIGHT_TRANSITION_TAU_S = 0.2;
/** Ngưỡng thời gian khung trung bình trượt (ms) để kích tự hạ cấp (< 30 FPS). */
export const STATE_LIGHT_DEGRADE_FRAME_MS = 33.33;
/** Thời gian liên tục vượt ngưỡng khung hình (giây) trước khi tự hạ cấp. */
export const STATE_LIGHT_DEGRADE_SUSTAIN_S = 3.0;
/** Hệ số EMA theo dõi thời gian khung. */
export const STATE_LIGHT_FRAME_EMA_ALPHA = 0.15;

export interface DesktopStateLightRecipe {
  readonly rimMix: number;
  readonly rimIntensity: number;
  readonly fillMix: number;
  readonly toonAmbientMix: number;
}

/**
 * Tỉ lệ pha màu theo từng preset trạng thái K223:
 * - Đèn chính (`avatarPbrKey`) luôn giữ nguyên 100% để da/váy tự nhiên.
 * - Chỉ pha rõ trên đèn viền sau-trên (`avatarPbrRim`) và pha rất nhẹ (<= 16%) trên đèn phụ.
 */
export const DESKTOP_STATE_LIGHT_RECIPES: Readonly<
  Record<CupStatusPresetName, DesktopStateLightRecipe>
> = Object.freeze({
  idle: Object.freeze({
    rimMix: 0.35,
    rimIntensity: 0.85,
    fillMix: 0.06,
    toonAmbientMix: 0.05,
  }),
  listening: Object.freeze({
    rimMix: 0.85,
    rimIntensity: 1.3,
    fillMix: 0.14,
    toonAmbientMix: 0.1,
  }),
  thinking: Object.freeze({
    rimMix: 0.88,
    rimIntensity: 1.35,
    fillMix: 0.16,
    toonAmbientMix: 0.11,
  }),
  speaking: Object.freeze({
    rimMix: 0.85,
    rimIntensity: 1.35,
    fillMix: 0.14,
    toonAmbientMix: 0.1,
  }),
  sleep: Object.freeze({
    rimMix: 0.65,
    rimIntensity: 0.55,
    fillMix: 0.1,
    toonAmbientMix: 0.08,
  }),
  alert: Object.freeze({
    rimMix: 0.9,
    rimIntensity: 1.35,
    fillMix: 0.16,
    toonAmbientMix: 0.12,
  }),
  muted: Object.freeze({
    rimMix: 0.88,
    rimIntensity: 1.25,
    fillMix: 0.14,
    toonAmbientMix: 0.11,
  }),
  off: Object.freeze({
    rimMix: 0,
    rimIntensity: PBR_RIM_BASE_INTENSITY,
    fillMix: 0,
    toonAmbientMix: 0,
  }),
});

export interface ResolveDesktopStateLightingOptions {
  /** Hồ sơ hiển thị hiện tại (`'pi'` luôn trả `false`). */
  profile?: CupRenderProfileName | string | null;
  /** Cờ truyền tường minh (ghi đè query/localStorage khi không phải hồ sơ `'pi'`). */
  explicit?: boolean;
  /** Chuỗi query URL tuỳ chọn (mặc định đọc `window.location.search`). */
  search?: string | null;
  /** Đối tượng storage tuỳ chọn (mặc định đọc `window.localStorage`). */
  storage?: Pick<Storage, 'getItem'> | null;
}

function parseTruthyFlag(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes';
}

/**
 * Quyết định bật hay tắt đèn trạng thái máy bàn (mặc định **TẮT**, fail-closed trên Pi).
 */
export function resolveDesktopStateLightingEnabled(
  options: ResolveDesktopStateLightingOptions = {}
): boolean {
  if (typeof options.profile === 'string' && options.profile.trim().toLowerCase() === 'pi') {
    return false;
  }
  if (typeof options.explicit === 'boolean') {
    return options.explicit;
  }

  const rawSearch =
    options.search !== undefined
      ? options.search
      : typeof window !== 'undefined'
        ? (window.location?.search ?? '')
        : '';
  if (rawSearch) {
    const queryVal = new URLSearchParams(rawSearch).get(DESKTOP_STATE_LIGHTING_QUERY_PARAM);
    if (queryVal !== null) {
      return parseTruthyFlag(queryVal);
    }
  }

  let storage: Pick<Storage, 'getItem'> | null = null;
  if (options.storage !== undefined) {
    storage = options.storage;
  } else if (typeof window !== 'undefined') {
    try {
      storage = window.localStorage;
    } catch {
      storage = null;
    }
  }
  if (storage) {
    try {
      return parseTruthyFlag(storage.getItem(DESKTOP_STATE_LIGHTING_STORAGE_KEY));
    } catch {
      return false;
    }
  }

  return false;
}

export interface DesktopStateLightTarget {
  readonly preset: CupStatusPresetName;
  readonly statusRgb: readonly [number, number, number] | null;
  readonly rimColorHex: number;
  readonly rimIntensity: number;
  readonly fillColorHex: number;
  readonly fillIntensity: number;
  readonly toonAmbientColorHex: number;
  readonly toonAmbientIntensity: number;
}

function mixHexColor(
  baseHex: number,
  rgb: readonly [number, number, number] | null,
  factor: number
): number {
  if (!rgb || factor <= 0) return baseHex;
  const t = Math.max(0, Math.min(1, factor));
  const br = (baseHex >> 16) & 0xff;
  const bg = (baseHex >> 8) & 0xff;
  const bb = baseHex & 0xff;
  const r = Math.round(br + (rgb[0] - br) * t);
  const g = Math.round(bg + (rgb[1] - bg) * t);
  const b = Math.round(bb + (rgb[2] - bb) * t);
  return (r << 16) | (g << 8) | b;
}

/**
 * Tính màu & cường độ đích cho một trạng thái dựa trên bảng màu duy nhất K223.
 */
export function resolveDesktopStateLightTarget(
  state: CupStatusName | string
): DesktopStateLightTarget {
  const preset = normalizeCupStatusName(state);
  const spec = resolveCupStatusColor(preset);
  const recipe = DESKTOP_STATE_LIGHT_RECIPES[preset];
  const rgb = spec.on ? spec.rgb : null;

  return {
    preset,
    statusRgb: rgb,
    rimColorHex: mixHexColor(PBR_RIM_BASE_COLOR, rgb, recipe.rimMix),
    rimIntensity: rgb ? recipe.rimIntensity : PBR_RIM_BASE_INTENSITY,
    fillColorHex: mixHexColor(PBR_FILL_BASE_COLOR, rgb, recipe.fillMix),
    fillIntensity: PBR_FILL_BASE_INTENSITY,
    toonAmbientColorHex: mixHexColor(TOON_AMBIENT_BASE_COLOR, rgb, recipe.toonAmbientMix),
    toonAmbientIntensity: TOON_AMBIENT_BASE_INTENSITY,
  };
}

interface MutableLightColor {
  getHex: () => number;
  setHex?: (hex: number) => unknown;
}

interface RgbChannel {
  r: number;
  g: number;
  b: number;
}

function setRgbFromHex(channel: RgbChannel, hex: number): void {
  channel.r = (hex >> 16) & 0xff;
  channel.g = (hex >> 8) & 0xff;
  channel.b = hex & 0xff;
}

function rgbToHex(channel: RgbChannel): number {
  const r = Math.max(0, Math.min(255, Math.round(channel.r)));
  const g = Math.max(0, Math.min(255, Math.round(channel.g)));
  const b = Math.max(0, Math.min(255, Math.round(channel.b)));
  return (r << 16) | (g << 8) | b;
}

function lerpRgbTowardHex(channel: RgbChannel, targetHex: number, alpha: number): number {
  const tr = (targetHex >> 16) & 0xff;
  const tg = (targetHex >> 8) & 0xff;
  const tb = targetHex & 0xff;
  if (alpha > 0) {
    channel.r += (tr - channel.r) * alpha;
    channel.g += (tg - channel.g) * alpha;
    channel.b += (tb - channel.b) * alpha;
  }
  return (Math.abs(tr - channel.r) + Math.abs(tg - channel.g) + Math.abs(tb - channel.b)) / 255;
}

function applyLightHex(light: THREE.Light | undefined, hex: number): void {
  if (!light) return;
  const color = light.color as MutableLightColor;
  if (typeof color.setHex === 'function') {
    color.setHex(hex);
  }
}

function findLight(list: readonly THREE.Light[], name: string): THREE.Light | undefined {
  return list.find((light) => light.name === name);
}

function restoreBaseLights(lights: AvatarLights | null | undefined): void {
  if (!lights) return;
  const pbrRim = findLight(lights.pbr, 'avatarPbrRim');
  if (pbrRim) {
    applyLightHex(pbrRim, PBR_RIM_BASE_COLOR);
    pbrRim.intensity = PBR_RIM_BASE_INTENSITY;
  }
  const pbrFill = findLight(lights.pbr, 'avatarPbrFill');
  if (pbrFill) {
    applyLightHex(pbrFill, PBR_FILL_BASE_COLOR);
    pbrFill.intensity = PBR_FILL_BASE_INTENSITY;
  }
  const toonAmbient = findLight(lights.toon, 'avatarToonAmbient');
  if (toonAmbient) {
    applyLightHex(toonAmbient, TOON_AMBIENT_BASE_COLOR);
    toonAmbient.intensity = TOON_AMBIENT_BASE_INTENSITY;
  }
}

export interface DesktopStateLightControllerOptions {
  /** Bật hay tắt lúc khởi tạo (mặc định `false`). */
  enabled?: boolean;
  /** Hằng số thời gian chuyển mượt (giây, mặc định `0.2`). */
  transitionTauS?: number;
  /** Ngưỡng khung hình chậm (ms) để tự hạ cấp (mặc định `33.33`). */
  degradeFrameMs?: number;
  /** Thời gian vượt ngưỡng liên tục (giây) trước khi tự hạ cấp (mặc định `3.0`). */
  degradeSustainS?: number;
}

export interface DesktopStateLightController {
  isEnabled: () => boolean;
  isDegraded: () => boolean;
  isTransitioning: () => boolean;
  getEmaFrameMs: () => number;
  setEnabled: (nextEnabled: boolean, lights?: AvatarLights | null) => void;
  update: (
    lights: AvatarLights | null | undefined,
    rig: AvatarLightRig,
    state: CupStatusName | string,
    dtSeconds: number,
    frameDurationMs?: number
  ) => void;
  reset: (lights?: AvatarLights | null) => void;
}

/**
 * Tạo bộ điều khiển đèn theo trạng thái cho máy bàn (tắt mặc định, 0 cấp phát trong vòng lặp).
 */
export function createDesktopStateLightController(
  options: DesktopStateLightControllerOptions = {}
): DesktopStateLightController {
  let enabled = options.enabled === true;
  const tauS =
    typeof options.transitionTauS === 'number' &&
    Number.isFinite(options.transitionTauS) &&
    options.transitionTauS > 0
      ? options.transitionTauS
      : STATE_LIGHT_TRANSITION_TAU_S;
  const degradeFrameMs =
    typeof options.degradeFrameMs === 'number' &&
    Number.isFinite(options.degradeFrameMs) &&
    options.degradeFrameMs > 0
      ? options.degradeFrameMs
      : STATE_LIGHT_DEGRADE_FRAME_MS;
  const degradeSustainS =
    typeof options.degradeSustainS === 'number' &&
    Number.isFinite(options.degradeSustainS) &&
    options.degradeSustainS > 0
      ? options.degradeSustainS
      : STATE_LIGHT_DEGRADE_SUSTAIN_S;

  let degraded = false;
  let transitioning = false;
  let emaFrameMs = 16.67;
  let slowElapsedS = 0;

  // Bộ đệm kênh RGB thuần số (0 cấp phát đối tượng trong vòng render 60 FPS).
  const rimRgb: RgbChannel = { r: 255, g: 255, b: 255 };
  const fillRgb: RgbChannel = { r: 244, g: 247, b: 255 };
  const toonRgb: RgbChannel = { r: 255, g: 255, b: 255 };
  setRgbFromHex(rimRgb, PBR_RIM_BASE_COLOR);
  setRgbFromHex(fillRgb, PBR_FILL_BASE_COLOR);
  setRgbFromHex(toonRgb, TOON_AMBIENT_BASE_COLOR);

  function resetChannels(): void {
    setRgbFromHex(rimRgb, PBR_RIM_BASE_COLOR);
    setRgbFromHex(fillRgb, PBR_FILL_BASE_COLOR);
    setRgbFromHex(toonRgb, TOON_AMBIENT_BASE_COLOR);
  }

  function setEnabled(nextEnabled: boolean, lights?: AvatarLights | null): void {
    enabled = nextEnabled === true;
    degraded = false;
    slowElapsedS = 0;
    emaFrameMs = 16.67;
    if (!enabled) {
      transitioning = false;
      resetChannels();
      restoreBaseLights(lights);
    }
  }

  function reset(lights?: AvatarLights | null): void {
    degraded = false;
    transitioning = false;
    slowElapsedS = 0;
    emaFrameMs = 16.67;
    resetChannels();
    restoreBaseLights(lights);
  }

  function update(
    lights: AvatarLights | null | undefined,
    rig: AvatarLightRig,
    state: CupStatusName | string,
    dtSeconds: number,
    frameDurationMs?: number
  ): void {
    if (!enabled || !lights) {
      transitioning = false;
      return;
    }

    const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? Math.min(dtSeconds, 0.5) : 0;

    // Theo dõi thời gian khung để tự hạ cấp về màu gốc trên máy yếu (< 30 FPS liên tục >= 3 s).
    if (
      !degraded &&
      typeof frameDurationMs === 'number' &&
      Number.isFinite(frameDurationMs) &&
      frameDurationMs > 0
    ) {
      emaFrameMs += (frameDurationMs - emaFrameMs) * STATE_LIGHT_FRAME_EMA_ALPHA;
      if (emaFrameMs > degradeFrameMs) {
        slowElapsedS += safeDt;
        if (slowElapsedS >= degradeSustainS) {
          degraded = true;
        }
      } else {
        slowElapsedS = 0;
      }
    }

    const target = degraded
      ? resolveDesktopStateLightTarget('off')
      : resolveDesktopStateLightTarget(state);

    const alpha = safeDt > 0 ? 1 - Math.exp(-safeDt / tauS) : 0;

    if (rig === 'pbr') {
      const pbrRim = findLight(lights.pbr, 'avatarPbrRim');
      const pbrFill = findLight(lights.pbr, 'avatarPbrFill');

      let maxDelta = 0;
      if (pbrRim) {
        const diff = lerpRgbTowardHex(rimRgb, target.rimColorHex, alpha);
        applyLightHex(pbrRim, rgbToHex(rimRgb));
        if (alpha > 0) {
          pbrRim.intensity += (target.rimIntensity - pbrRim.intensity) * alpha;
        }
        maxDelta = Math.max(maxDelta, diff, Math.abs(pbrRim.intensity - target.rimIntensity));
      }
      if (pbrFill) {
        const diff = lerpRgbTowardHex(fillRgb, target.fillColorHex, alpha);
        applyLightHex(pbrFill, rgbToHex(fillRgb));
        if (alpha > 0) {
          pbrFill.intensity += (target.fillIntensity - pbrFill.intensity) * alpha;
        }
        maxDelta = Math.max(maxDelta, diff, Math.abs(pbrFill.intensity - target.fillIntensity));
      }
      transitioning = maxDelta > 0.004;
    } else {
      const toonAmbient = findLight(lights.toon, 'avatarToonAmbient');
      if (toonAmbient) {
        const diff = lerpRgbTowardHex(toonRgb, target.toonAmbientColorHex, alpha);
        applyLightHex(toonAmbient, rgbToHex(toonRgb));
        if (alpha > 0) {
          toonAmbient.intensity += (target.toonAmbientIntensity - toonAmbient.intensity) * alpha;
        }
        transitioning = diff > 0.004;
      } else {
        transitioning = false;
      }
    }
  }

  return {
    isEnabled: () => enabled,
    isDegraded: () => degraded,
    isTransitioning: () => enabled && transitioning,
    getEmaFrameMs: () => emaFrameMs,
    setEnabled,
    update,
    reset,
  };
}
