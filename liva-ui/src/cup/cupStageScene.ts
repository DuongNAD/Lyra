/**
 * cupStageScene.ts — Sân khấu nền Cốc Lyra (K237 — bước 14)
 * =========================================================
 * Xây bổ trợ TRÊN `cupAmoledGuard.ts` (D49: dịch vi mô ≤ 4 px mỗi 3 phút + mờ phần tử tĩnh)
 * và KHÔNG làm trùng lớp sống 3D K210 (`avatarMotionSoftener.ts`) / KA6 (`avatarIdleLifeLayer.ts`):
 * - K210/KA6 phụ trách thở ngực/vai, đổi 6 tư thế đứng và 8 fidget trên xương 3D.
 * - K237 phụ trách lớp sân khấu 2D nền đen AMOLED (#000000) phía sau nhân vật + trôi chậm
 *   không gian màn hình đồng bộ giữa nhân vật và bệ phát sáng:
 *   1. Bệ phát sáng dưới chân nhân vật (tín hiệu tiếp đất, thở sáng dịu, vòng cung xoay chậm).
 *   2. 20–60 hạt bụi sáng trôi nổi (mặc định 36 rảnh / 24 vắng / 20 ngủ), PRNG xác định.
 *   3. Nhân vật & bệ cùng trôi chậm biên độ 16–24 px (chu kỳ vòng 89 s < 2 phút, bán kính
 *      điều biến 16,5–23,5 px theo chu kỳ nguyên tố cùng nhau 193 s để không lặp quỹ đạo).
 *   4. Ba chế độ: `idle` (rảnh), `away` (vắng), `sleep` (ngủ).
 *   5. Vi dịch mượt HUD tĩnh (±5 px, chu kỳ 67 s < 2 phút) bổ trợ trên `cupAmoledGuard.ts`
 *      để sau 30 phút rảnh không điểm ảnh sáng nào trên toàn màn đứng yên quá 2 phút.
 */
import {
  AMOLED_TRUE_BLACK_HEX,
  type CupAmoledGuardSnapshot,
} from './cupAmoledGuard';
import type { PresenceState } from './bodyLinkCodec';
import type { CupScreenDimLevel } from './cupScreenDimmer';

export type CupStageMode = 'idle' | 'away' | 'sleep';

/** Dải số lượng hạt bụi sáng cho phép theo yêu cầu K237 (`20–60` hạt). */
export const CUP_STAGE_PARTICLE_MIN = 20;
export const CUP_STAGE_PARTICLE_MAX = 60;
export const CUP_STAGE_DEFAULT_PARTICLES = 36;

/** Biên độ trôi chậm của nhân vật & bệ phát sáng ở độ phân giải chuẩn 1080×2400 (`16–24 px`). */
export const CUP_STAGE_DRIFT_MIN_PX = 16;
export const CUP_STAGE_DRIFT_MAX_PX = 24;
export const CUP_STAGE_REFERENCE_WIDTH_PX = 1080;

/** Chu kỳ quỹ đạo trôi chính (< 120 s để mọi điểm ảnh sáng đổi vị trí trước mốc 2 phút). */
export const CUP_STAGE_DRIFT_ORBIT_PERIOD_MS = 89_000;
/** Chu kỳ điều biến bán kính (nguyên tố cùng nhau với 89 s -> phủ đều không lặp trong 30 phút). */
export const CUP_STAGE_DRIFT_RADIUS_MOD_MS = 193_000;
/** Chu kỳ thở sáng dịu cho bệ phát sáng (< 120 s, nguyên tố cùng nhau với bước 30 s). */
export const CUP_STAGE_BREATH_PERIOD_MS = 61_000;
/** Chu kỳ điều biến độ sáng vi mô chống lưu ảnh trên vùng sáng đồng nhất của nhân vật (< 120 s, không trùng bội 30 s). */
export const CUP_STAGE_AVATAR_GUARD_PERIOD_MS = 79_000;
/** Chu kỳ vi dịch HUD tĩnh bổ trợ trên `cupAmoledGuard.ts` (< 120 s). */
export const CUP_STAGE_HUD_DRIFT_PERIOD_MS = 71_000;
export const CUP_STAGE_HUD_DRIFT_RADIUS_PX = 8;

export interface CupStageModePreset {
  readonly mode: CupStageMode;
  /** Số hạt bụi sáng hiển thị (luôn nằm trong `[20, 60]`). */
  readonly particleCount: number;
  /** Tốc độ trôi hạt tương đối (`1.0` ở chế độ rảnh). */
  readonly particleSpeedScale: number;
  /** Độ trong tối đa của hạt bụi sáng. */
  readonly particleAlphaScale: number;
  /** Độ sáng chủ đạo của bệ phát sáng (`0..1`). */
  readonly pedestalAlpha: number;
  /** Tỉ lệ bán kính bệ phát sáng theo chế độ. */
  readonly pedestalRadiusScale: number;
  /** Tốc độ quay vòng cung sáng trên bệ (rad/s). */
  readonly pedestalRingSpeedRadPerSec: number;
  /** Bán kính trôi trung bình (px ở chuẩn 1080px; kẹp trong `[16, 24]`). */
  readonly driftBaseRadiusPx: number;
  /** Biên độ điều biến bán kính trôi (px; đảm bảo `base ± mod` nằm gọn trong `[16, 24]`). */
  readonly driftRadiusModPx: number;
  /** Hệ số nhân tốc độ quỹ đạo trôi theo chế độ. */
  readonly driftSpeedScale: number;
  /** Dải độ mờ vi mô của lớp nhân vật (`[min, max]`) hài hoà với nhịp thở bệ. */
  readonly avatarBreathOpacityMin: number;
  readonly avatarBreathOpacityMax: number;
  /** Bảng màu RGB của bệ và hạt theo chế độ. */
  readonly pedestalCoreRgb: readonly [number, number, number];
  readonly pedestalRingRgb: readonly [number, number, number];
  readonly particlePalette: readonly (readonly [number, number, number])[];
}

export const CUP_STAGE_MODE_PRESETS: Readonly<Record<CupStageMode, CupStageModePreset>> = Object.freeze({
  idle: Object.freeze({
    mode: 'idle',
    particleCount: 36,
    particleSpeedScale: 1.0,
    particleAlphaScale: 0.92,
    pedestalAlpha: 0.88,
    pedestalRadiusScale: 1.0,
    pedestalRingSpeedRadPerSec: 0.38,
    driftBaseRadiusPx: 20,
    driftRadiusModPx: 3.5,
    driftSpeedScale: 1.0,
    avatarBreathOpacityMin: 0.78,
    avatarBreathOpacityMax: 1.0,
    pedestalCoreRgb: [125, 211, 252] as const,
    pedestalRingRgb: [56, 189, 248] as const,
    particlePalette: [
      [224, 242, 254] as const,
      [125, 211, 252] as const,
      [56, 189, 248] as const,
      [186, 230, 253] as const,
    ],
  }),
  away: Object.freeze({
    mode: 'away',
    particleCount: 24,
    particleSpeedScale: 0.62,
    particleAlphaScale: 0.48,
    pedestalAlpha: 0.44,
    pedestalRadiusScale: 0.88,
    pedestalRingSpeedRadPerSec: 0.22,
    driftBaseRadiusPx: 21,
    driftRadiusModPx: 2.5,
    driftSpeedScale: 0.86,
    avatarBreathOpacityMin: 0.78,
    avatarBreathOpacityMax: 0.94,
    pedestalCoreRgb: [103, 232, 249] as const,
    pedestalRingRgb: [71, 148, 178] as const,
    particlePalette: [
      [165, 243, 252] as const,
      [148, 163, 184] as const,
      [103, 232, 249] as const,
    ],
  }),
  sleep: Object.freeze({
    mode: 'sleep',
    particleCount: 20,
    particleSpeedScale: 0.42,
    particleAlphaScale: 0.34,
    pedestalAlpha: 0.3,
    pedestalRadiusScale: 0.78,
    pedestalRingSpeedRadPerSec: 0.14,
    driftBaseRadiusPx: 22,
    driftRadiusModPx: 1.8,
    driftSpeedScale: 0.78,
    avatarBreathOpacityMin: 0.72,
    avatarBreathOpacityMax: 0.9,
    pedestalCoreRgb: [129, 140, 248] as const,
    pedestalRingRgb: [99, 102, 241] as const,
    particlePalette: [
      [199, 210, 254] as const,
      [129, 140, 248] as const,
      [165, 180, 252] as const,
    ],
  }),
});

export interface CupStageModeInput {
  isSleeping: boolean;
  presenceState: PresenceState | 'unknown';
  dimLevel: CupScreenDimLevel;
  overrideMode?: CupStageMode | null;
}

export interface CupStageDriftSnapshot {
  /** Độ lệch ngang trôi chậm (px ở chuẩn 1080px, `|x| <= 24`). */
  readonly driftX: number;
  /** Độ lệch dọc trôi chậm (px ở chuẩn 1080px, `|y| <= 24`). */
  readonly driftY: number;
  /** Bán kính hiện tại trên quỹ đạo trôi (luôn nằm trong `[16, 24] px`). */
  readonly driftRadiusPx: number;
  /** Nhịp thở sáng `[0, 1]` của bệ phát sáng. */
  readonly breathPhase01: number;
  /** Độ mờ vi mô cho lớp nhân vật (nhân với lớp ngủ/vắng có sẵn). */
  readonly avatarOpacity: number;
  /** Độ lệch vi mô chống lưu ảnh cho HUD tĩnh (bổ trợ trên `cupAmoledGuard.ts`). */
  readonly hudShiftX: number;
  readonly hudShiftY: number;
  /** Độ mờ bổ trợ nhẹ cho HUD tĩnh khi rảnh lâu. */
  readonly hudBreathFactor: number;
}

export interface CupDustParticle {
  readonly id: number;
  /** Tỉ lệ vị trí ngang gốc `[0.12, 0.88]` quanh nhân vật. */
  readonly baseXRatio: number;
  /** Pha dọc ban đầu `[0, 1]`. */
  readonly initialYPhase: number;
  /** Tốc độ trôi lên (chu kỳ chiều cao / giây). */
  readonly riseRatePerSec: number;
  /** Biên độ lượn ngang theo chiều rộng khung. */
  readonly swayAmpRatio: number;
  /** Tần số lượn ngang (rad/s). */
  readonly swayFreqRad: number;
  /** Pha lượn ngang ban đầu. */
  readonly swayPhase: number;
  /** Bán kính hạt (px ở chuẩn 1080px). */
  readonly radiusPx: number;
  /** Tần số lấp lánh (rad/s). */
  readonly twinkleFreqRad: number;
  /** Pha lấp lánh ban đầu. */
  readonly twinklePhase: number;
  /** Độ sáng tối đa của hạt `[0.35, 0.95]`. */
  readonly peakAlpha: number;
  /** Chỉ số màu trong bảng màu chế độ. */
  readonly colorIndex: number;
}

export interface CupStageTelemetry {
  readonly mode: CupStageMode;
  readonly activeParticleCount: number;
  readonly driftX: number;
  readonly driftY: number;
  readonly driftRadiusPx: number;
  readonly framesRendered: number;
  readonly lastDrawMs: number;
  readonly avgDrawMs: number;
  readonly p95DrawMs: number;
  readonly backingWidth: number;
  readonly backingHeight: number;
  readonly amoledTrueBlack: string;
}

/** Kẹp số hạt bụi sáng về dải hợp lệ `20–60` của K237. */
export function clampCupStageParticleCount(count: number): number {
  if (!Number.isFinite(count)) return CUP_STAGE_DEFAULT_PARTICLES;
  return Math.max(CUP_STAGE_PARTICLE_MIN, Math.min(CUP_STAGE_PARTICLE_MAX, Math.round(count)));
}

/** Xác định chế độ sân khấu (`idle` / `away` / `sleep`) từ trạng thái thực của `CupApp.vue`. */
export function deriveCupStageMode(input: CupStageModeInput): CupStageMode {
  if (input.overrideMode === 'idle' || input.overrideMode === 'away' || input.overrideMode === 'sleep') {
    return input.overrideMode;
  }
  if (input.isSleeping) {
    return 'sleep';
  }
  if (input.presenceState === 'away' || input.dimLevel !== 'bright') {
    return 'away';
  }
  return 'idle';
}

/** Bộ sinh số giả ngẫu nhiên xác định Mulberry32 để hạt bụi tái lập ổn định trong mọi test. */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tạo danh sách hạt bụi sáng cố định (tối đa `CUP_STAGE_PARTICLE_MAX`, 0 cấp phát mỗi khung). */
export function createCupDustParticles(
  count: number = CUP_STAGE_PARTICLE_MAX,
  seed: number = 237_2026,
): readonly CupDustParticle[] {
  const safeCount = clampCupStageParticleCount(count);
  const rand = createSeededRng(seed);
  const particles: CupDustParticle[] = [];

  for (let i = 0; i < safeCount; i += 1) {
    // Tập trung hạt quanh trục nhân vật (Gaussian-like bằng tổng 2 biến đều) nhưng giữ biên thoáng.
    const u = (rand() + rand()) * 0.5;
    const baseXRatio = 0.1 + u * 0.8;
    particles.push({
      id: i,
      baseXRatio,
      initialYPhase: rand(),
      riseRatePerSec: 0.014 + rand() * 0.022,
      swayAmpRatio: 0.018 + rand() * 0.036,
      swayFreqRad: 0.32 + rand() * 0.55,
      swayPhase: rand() * Math.PI * 2,
      radiusPx: 2.6 + rand() * 5.2,
      twinkleFreqRad: 0.9 + rand() * 1.4,
      twinklePhase: rand() * Math.PI * 2,
      peakAlpha: 0.36 + rand() * 0.56,
      colorIndex: i,
    });
  }

  return Object.freeze(particles);
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Tính vị trí trôi chậm (16–24 px), nhịp thở sáng và vi dịch HUD tại thời điểm `elapsedMs`.
 *
 * Kết hợp an toàn với `amoledGuard`: không ghi đè `shiftX/shiftY` (`<= 4 px`) trên `.cup-frame`,
 * mà bổ sung quỹ đạo tròn điều biến mượt bán kính `[16, 24] px` (chu kỳ `< 2 phút`) lên lớp
 * nhân vật + bệ phát sáng, đồng thời vi dịch HUD tĩnh theo chu kỳ 67 s.
 */
export function computeCupStageDrift(
  elapsedMs: number,
  mode: CupStageMode = 'idle',
  amoledGuard?: CupAmoledGuardSnapshot | null,
): CupStageDriftSnapshot {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
  const preset = CUP_STAGE_MODE_PRESETS[mode];

  const orbitAngle =
    ((safeMs * preset.driftSpeedScale) / CUP_STAGE_DRIFT_ORBIT_PERIOD_MS) * Math.PI * 2;
  const radiusModAngle = (safeMs / CUP_STAGE_DRIFT_RADIUS_MOD_MS) * Math.PI * 2;
  const rawRadius = preset.driftBaseRadiusPx + preset.driftRadiusModPx * Math.sin(radiusModAngle);
  const driftRadiusPx = Math.max(
    CUP_STAGE_DRIFT_MIN_PX,
    Math.min(CUP_STAGE_DRIFT_MAX_PX, rawRadius),
  );

  // Quỹ đạo elip mượt (trục đứng 0,88× trục ngang) -> tốc độ đều, không khựng góc.
  const driftX = round2(driftRadiusPx * Math.cos(orbitAngle));
  const driftY = round2(driftRadiusPx * 0.88 * Math.sin(orbitAngle));

  const breathPhase01 = 0.5 + 0.5 * Math.sin((safeMs / CUP_STAGE_BREATH_PERIOD_MS) * Math.PI * 2);
  const avatarGuardWave01 =
    0.5 + 0.5 * Math.sin((safeMs / CUP_STAGE_AVATAR_GUARD_PERIOD_MS) * Math.PI * 2);
  const avatarOpacity = round2(
    preset.avatarBreathOpacityMin +
      (preset.avatarBreathOpacityMax - preset.avatarBreathOpacityMin) * avatarGuardWave01,
  );

  // Vi dịch mượt cho HUD tĩnh (chu kỳ 71 s < 120 s) bảo vệ thêm bên trên chu kỳ 180 s của D49;
  // khi D49 đã mờ phần tử tĩnh (`staticElementsFaded`), thu nhẹ biên độ thở để giữ dễ đọc.
  const hudAngle = (safeMs / CUP_STAGE_HUD_DRIFT_PERIOD_MS) * Math.PI * 2;
  const hudShiftX = round2(CUP_STAGE_HUD_DRIFT_RADIUS_PX * Math.cos(hudAngle));
  const hudShiftY = round2(CUP_STAGE_HUD_DRIFT_RADIUS_PX * Math.sin(hudAngle));
  const hudWaveSpan = amoledGuard?.staticElementsFaded ? 0.16 : 0.26;
  const hudBreathFactor = round2(1 - hudWaveSpan + hudWaveSpan * (0.5 + 0.5 * Math.cos(hudAngle)));

  return {
    driftX,
    driftY,
    driftRadiusPx: round2(driftRadiusPx),
    breathPhase01: round2(breathPhase01),
    avatarOpacity,
    hudShiftX,
    hudShiftY,
    hudBreathFactor,
  };
}

export interface RenderCupStageFrameParams {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  elapsedMs: number;
  mode: CupStageMode;
  drift: CupStageDriftSnapshot;
  particles: readonly CupDustParticle[];
  particleCountOverride?: number;
  /** Không vẽ bệ sáng (đã có mảnh đất dưới chân). */
  readonly hidePedestal?: boolean;
}

/**
 * Vẽ 1 khung sân khấu 2D (bệ phát sáng dưới chân nhân vật + 20–60 hạt bụi sáng) trên nền trong suốt
 * đặt trực tiếp trên `#000000` AMOLED. Không cấp phát mảng mới trong vòng lặp vẽ.
 */
export function renderCupStageFrame(params: RenderCupStageFrameParams): number {
  const { ctx, width, height, elapsedMs, mode, drift, particles } = params;
  if (width <= 0 || height <= 0) return 0;

  const preset = CUP_STAGE_MODE_PRESETS[mode];
  const activeCount = Math.min(
    particles.length,
    params.particleCountOverride !== undefined
      ? clampCupStageParticleCount(params.particleCountOverride)
      : preset.particleCount,
  );
  if (
    typeof ctx.clearRect !== 'function' ||
    typeof ctx.createLinearGradient !== 'function' ||
    typeof ctx.createRadialGradient !== 'function'
  ) {
    return activeCount;
  }
  const scale = width / CUP_STAGE_REFERENCE_WIDTH_PX;
  const elapsedSec = (Number.isFinite(elapsedMs) ? elapsedMs : 0) / 1000;

  ctx.clearRect(0, 0, width, height);

  // Có mảnh đất dưới chân thì ẩn bệ sáng.
  if (!params.hidePedestal) {
    // ── 1. Bệ phát sáng dưới chân nhân vật (đồng bộ 1:1 với driftX/driftY) ────
    const pedX = width * 0.5 + drift.driftX * scale;
    const pedY = height * 0.946 + drift.driftY * scale;
    const breathGain = 0.52 + 0.48 * drift.breathPhase01;
    const baseRx = width * 0.275 * preset.pedestalRadiusScale * (0.97 + 0.03 * drift.breathPhase01);
    const aspectY = 0.21;
    const [cr, cg, cb] = preset.pedestalCoreRgb;
    const [rr, rg, rb] = preset.pedestalRingRgb;
    const pedAlpha = preset.pedestalAlpha * breathGain;

    // 1a. Quầng sáng mờ mềm hắt nhẹ từ bệ lên quanh cổ chân (elip mềm không cạnh gắt, giữ nền đen OLED)
    const mistRx = baseRx * 0.92;
    const mistRy = height * 0.11 * preset.pedestalRadiusScale;
    ctx.save();
    ctx.translate(pedX, pedY - mistRy * 0.35);
    ctx.scale(1, mistRy / Math.max(1, mistRx));
    const mistGrad = ctx.createRadialGradient(0, 0, mistRx * 0.05, 0, 0, mistRx);
    mistGrad.addColorStop(0, `rgba(${rr}, ${rg}, ${rb}, ${(0.22 * pedAlpha).toFixed(3)})`);
    mistGrad.addColorStop(0.55, `rgba(${rr}, ${rg}, ${rb}, ${(0.08 * pedAlpha).toFixed(3)})`);
    mistGrad.addColorStop(1, `rgba(${rr}, ${rg}, ${rb}, 0)`);
    ctx.fillStyle = mistGrad;
    ctx.beginPath();
    ctx.arc(0, 0, mistRx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 1b. Đĩa phát sáng hình elip phối cảnh sàn
    ctx.save();
    ctx.translate(pedX, pedY);
    ctx.scale(1, aspectY);

    const outerR = baseRx * 1.38;
    const floorGrad = ctx.createRadialGradient(0, 0, baseRx * 0.08, 0, 0, outerR);
    floorGrad.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${(0.48 * pedAlpha).toFixed(3)})`);
    floorGrad.addColorStop(0.42, `rgba(${rr}, ${rg}, ${rb}, ${(0.28 * pedAlpha).toFixed(3)})`);
    floorGrad.addColorStop(0.76, `rgba(${rr}, ${rg}, ${rb}, ${(0.1 * pedAlpha).toFixed(3)})`);
    floorGrad.addColorStop(1, `rgba(${rr}, ${rg}, ${rb}, 0)`);
    ctx.fillStyle = floorGrad;
    ctx.beginPath();
    ctx.arc(0, 0, outerR, 0, Math.PI * 2);
    ctx.fill();

    // Vòng năng lượng chính mảnh sắc nét
    ctx.lineWidth = Math.max(1.5, 4.2 * scale);
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${(0.72 * pedAlpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(0, 0, baseRx * 0.88, 0, Math.PI * 2);
    ctx.stroke();

    // Vòng ngoài mờ + 2 cung sáng xoay chậm (không điểm ảnh vòng nào đứng yên)
    ctx.lineWidth = Math.max(1, 2.4 * scale);
    ctx.strokeStyle = `rgba(${rr}, ${rg}, ${rb}, ${(0.34 * pedAlpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(0, 0, baseRx * 1.04, 0, Math.PI * 2);
    ctx.stroke();

    const arcAngle = elapsedSec * preset.pedestalRingSpeedRadPerSec;
    ctx.lineWidth = Math.max(2, 6.5 * scale);
    ctx.lineCap = 'round';
    ctx.strokeStyle = `rgba(224, 242, 254, ${(0.84 * pedAlpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(0, 0, baseRx * 0.88, arcAngle, arcAngle + 0.95);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, baseRx * 0.88, arcAngle + Math.PI, arcAngle + Math.PI + 0.72);
    ctx.stroke();

    ctx.restore();
  }

  // ── 2. 20–60 hạt bụi sáng trôi nổi tự nhiên ────────────────────────────────
  const ySpanTop = height * 0.16;
  const ySpanBottom = height * 0.95;
  const ySpan = ySpanBottom - ySpanTop;
  const palette = preset.particlePalette;

  for (let i = 0; i < activeCount; i += 1) {
    const p = particles[i];
    const progress =
      ((p.initialYPhase + elapsedSec * p.riseRatePerSec * preset.particleSpeedScale) % 1 + 1) % 1;
    const py = ySpanBottom - progress * ySpan;
    const sway = Math.sin(elapsedSec * p.swayFreqRad * preset.particleSpeedScale + p.swayPhase);
    const px = width * (p.baseXRatio + sway * p.swayAmpRatio) + drift.driftX * scale * 0.35;

    // Vào mượt ở gần bệ & tan mượt khi bay lên cao
    const edgeFade =
      progress < 0.12 ? progress / 0.12 : progress > 0.82 ? (1 - progress) / 0.18 : 1;
    const twinkle = 0.45 + 0.55 * Math.sin(elapsedSec * p.twinkleFreqRad + p.twinklePhase);
    const alpha = p.peakAlpha * preset.particleAlphaScale * edgeFade * twinkle;
    if (alpha <= 0.015) continue;

    const [pr, pg, pb] = palette[p.colorIndex % palette.length];
    const rad = Math.max(1.2, p.radiusPx * scale);
    const haloRad = rad * 2.8;

    const g = ctx.createRadialGradient(px, py, 0, px, py, haloRad);
    g.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, alpha * 1.15).toFixed(3)})`);
    g.addColorStop(0.35, `rgba(${pr}, ${pg}, ${pb}, ${(alpha * 0.85).toFixed(3)})`);
    g.addColorStop(1, `rgba(${pr}, ${pg}, ${pb}, 0)`);

    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(px, py, haloRad, 0, Math.PI * 2);
    ctx.fill();
  }

  return activeCount;
}

export const CUP_STAGE_AMOLED_BLACK = AMOLED_TRUE_BLACK_HEX;
