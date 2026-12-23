<script setup lang="ts">
/**
 * CupStageBackdrop.vue — Lớp sân khấu Cốc 2D nhẹ trên nền đen AMOLED #000000 (K237)
 * ==================================================================================
 * - Vẽ bệ phát sáng dưới chân nhân vật + 20–60 hạt bụi sáng trên 1 `<canvas>` 2D gọn nhẹ.
 * - Giới hạn nhịp vẽ theo hồ sơ render (`<= 30 FPS` ở hồ sơ Pi, bộ đệm lùi tỉ lệ 0,5× trên Pi).
 * - Tính & phát `CupStageDriftSnapshot` (trôi chậm 16–24 px đồng bộ nhân vật + vi dịch HUD)
 *   xây bên trên `cupAmoledGuard.ts` (D49), không trùng lớp sống 3D K210/KA6.
 * - Hỗ trợ đồng hồ ảo `setVirtualTimeMs` (chỉ dùng cho kiểm thử tua nhanh 30 phút).
 */
import { onMounted, onUnmounted, ref, watch } from 'vue';
import type { CupAmoledGuardSnapshot } from './cupAmoledGuard';
import {
  AMOLED_TRUE_BLACK_HEX,
} from './cupAmoledGuard';
import {
  computeTargetFrameIntervalMs,
  createFramePacer,
} from './cupRenderProfile';
import { useI18n } from './cupI18n';
import {
  computeCupStageDrift,
  createCupDustParticles,
  CUP_STAGE_MODE_PRESETS,
  CUP_STAGE_PARTICLE_MAX,
  renderCupStageFrame,
  type CupStageDriftSnapshot,
  type CupStageMode,
  type CupStageTelemetry,
} from './cupStageScene';

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    mode: CupStageMode;
    isPiProfile: boolean;
    maxFps?: number | null;
    amoledSnapshot?: CupAmoledGuardSnapshot | null;
    particleCount?: number;
    hidePedestal?: boolean;
  }>(),
  {
    maxFps: null,
    amoledSnapshot: null,
    particleCount: undefined,
    hidePedestal: false,
  },
);

const emit = defineEmits<{
  (e: 'driftChange', snapshot: CupStageDriftSnapshot): void;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const particles = createCupDustParticles(CUP_STAGE_PARTICLE_MAX);

let rafId: number | null = null;
let startWallMs = 0;
const stageFramePacer = createFramePacer();
let lastEmitElapsedMs = -Infinity;
let lastEmittedMode: CupStageMode = props.mode;
let virtualElapsedMs: number | null = null;
let activeParticleCount = CUP_STAGE_MODE_PRESETS[props.mode].particleCount;
let latestDrift: CupStageDriftSnapshot = computeCupStageDrift(0, props.mode, props.amoledSnapshot);
let backingWidth = 540;
let backingHeight = 1200;

const DRIFT_EMIT_MIN_INTERVAL_MS = 200;

// Thống kê chi phí khung 2D (vòng tròn 180 mẫu, 0 cấp phát sau khởi tạo)
const SAMPLE_RING_LEN = 180;
const drawSamples = new Float64Array(SAMPLE_RING_LEN);
let drawSampleCount = 0;
let drawSampleCursor = 0;
let lastDrawMs = 0;
let framesRendered = 0;

// Hạt nền trôi chậm. Mỗi lần vẽ lại, trình duyệt phải ghép cả màn 1080x2400, lệch nhịp với khung của nhân vật:
// trên Pi 5, 30 lần/giây tốn khoảng 13% chip đồ hoạ (đo 24/12/2026).
const PI_BACKDROP_MAX_FPS = 15;

function getTargetIntervalMs(): number {
  const cap = props.isPiProfile ? PI_BACKDROP_MAX_FPS : 60;
  const asked = typeof props.maxFps === 'number' && Number.isFinite(props.maxFps) && props.maxFps > 0 ? props.maxFps : cap;
  return computeTargetFrameIntervalMs(props.isPiProfile ? Math.min(asked, cap) : asked);
}

function syncCanvasBackingSize(): void {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = rect.width > 0 ? rect.width : 1080;
  const cssH = rect.height > 0 ? rect.height : 2400;
  const resScale = props.isPiProfile ? 0.5 : 0.75;
  const nextW = Math.max(180, Math.min(810, Math.round(cssW * resScale)));
  const nextH = Math.max(400, Math.min(1800, Math.round(cssH * resScale)));
  if (canvas.width !== nextW || canvas.height !== nextH) {
    canvas.width = nextW;
    canvas.height = nextH;
  }
  backingWidth = canvas.width;
  backingHeight = canvas.height;
}

function hasFullCanvas2d(ctx: CanvasRenderingContext2D | null): ctx is CanvasRenderingContext2D {
  return Boolean(
    ctx &&
      typeof ctx.clearRect === 'function' &&
      typeof ctx.createLinearGradient === 'function' &&
      typeof ctx.createRadialGradient === 'function',
  );
}

function renderAtElapsed(elapsedMs: number, forceEmit: boolean = false): void {
  const drift = computeCupStageDrift(elapsedMs, props.mode, props.amoledSnapshot);
  latestDrift = drift;
  if (
    forceEmit ||
    lastEmittedMode !== props.mode ||
    Math.abs(elapsedMs - lastEmitElapsedMs) >= DRIFT_EMIT_MIN_INTERVAL_MS
  ) {
    lastEmitElapsedMs = elapsedMs;
    lastEmittedMode = props.mode;
    emit('driftChange', drift);
  }

  const canvas = canvasRef.value;
  if (!canvas) {
    activeParticleCount = props.particleCount ?? CUP_STAGE_MODE_PRESETS[props.mode].particleCount;
    return;
  }
  const ctx = canvas.getContext('2d');
  if (!hasFullCanvas2d(ctx)) {
    activeParticleCount = props.particleCount ?? CUP_STAGE_MODE_PRESETS[props.mode].particleCount;
    return;
  }

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  activeParticleCount = renderCupStageFrame({
    ctx,
    width: canvas.width,
    height: canvas.height,
    elapsedMs,
    mode: props.mode,
    drift,
    particles,
    particleCountOverride: props.particleCount,
    hidePedestal: props.hidePedestal,
  });
  const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

  lastDrawMs = dt;
  framesRendered += 1;
  drawSamples[drawSampleCursor] = dt;
  drawSampleCursor = (drawSampleCursor + 1) % SAMPLE_RING_LEN;
  if (drawSampleCount < SAMPLE_RING_LEN) {
    drawSampleCount += 1;
  }
}

function tick(nowMs: number): void {
  rafId = requestAnimationFrame(tick);
  if (virtualElapsedMs !== null) {
    return;
  }
  if (!stageFramePacer.shouldRun(nowMs, getTargetIntervalMs())) {
    return;
  }
  renderAtElapsed(Math.max(0, nowMs - startWallMs));
}

function setVirtualTimeMs(elapsedMs: number | null): CupStageDriftSnapshot {
  if (elapsedMs === null || !Number.isFinite(elapsedMs)) {
    virtualElapsedMs = null;
    startWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return latestDrift;
  }
  virtualElapsedMs = Math.max(0, elapsedMs);
  syncCanvasBackingSize();
  renderAtElapsed(virtualElapsedMs, true);
  return latestDrift;
}

function getTelemetry(): CupStageTelemetry {
  let sum = 0;
  const arr: number[] = [];
  for (let i = 0; i < drawSampleCount; i += 1) {
    const v = drawSamples[i];
    sum += v;
    arr.push(v);
  }
  arr.sort((a, b) => a - b);
  const avg = drawSampleCount > 0 ? sum / drawSampleCount : 0;
  const p95 = drawSampleCount > 0 ? arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.95))] : 0;
  return {
    mode: props.mode,
    activeParticleCount,
    driftX: latestDrift.driftX,
    driftY: latestDrift.driftY,
    driftRadiusPx: latestDrift.driftRadiusPx,
    framesRendered,
    lastDrawMs: Number(lastDrawMs.toFixed(3)),
    avgDrawMs: Number(avg.toFixed(3)),
    p95DrawMs: Number(p95.toFixed(3)),
    backingWidth,
    backingHeight,
    amoledTrueBlack: AMOLED_TRUE_BLACK_HEX,
  };
}

watch(
  () => props.mode,
  () => {
    const elapsed =
      virtualElapsedMs !== null
        ? virtualElapsedMs
        : Math.max(0, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startWallMs);
    renderAtElapsed(elapsed);
  },
);

onMounted(() => {
  startWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  stageFramePacer.reset();
  syncCanvasBackingSize();
  renderAtElapsed(0, true);
  const ctx = canvasRef.value?.getContext('2d') ?? null;
  if (hasFullCanvas2d(ctx) && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tick);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', syncCanvasBackingSize);
  }
});

onUnmounted(() => {
  stageFramePacer.reset();
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', syncCanvasBackingSize);
  }
});

defineExpose({
  setVirtualTimeMs,
  getTelemetry,
});
</script>

<template>
  <canvas
    ref="canvasRef"
    class="cup-stage-backdrop"
    :class="`cup-stage-backdrop--${mode}`"
    data-testid="cup-stage-backdrop"
    :data-stage-mode="mode"
    :data-particle-count="String(particleCount ?? CUP_STAGE_MODE_PRESETS[mode].particleCount)"
    :aria-label="t('cup_stage_backdrop_label')"
    aria-hidden="true"
  />
</template>

<style scoped>
.cup-stage-backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 1;
  display: block;
  background: transparent;
}
</style>
