/**
 * k237CupStage.test.ts — Kiểm thử thẻ K237 (SAN-KHAU-COC, bước 14)
 * ================================================================
 * 1. Bệ phát sáng, 20–60 hạt bụi sáng, nhân vật trôi chậm biên độ 16–24 px.
 * 2. Ba chế độ: `idle` (rảnh), `away` (vắng), `sleep` (ngủ) nối đúng với trạng thái `CupApp.vue`.
 * 3. Xây trên `cupAmoledGuard.ts` (D49), không phá bất biến D49 và không trùng lớp sống 3D K210/KA6.
 * 4. Quỹ đạo 30 phút (0..1800 s) không đứng yên quá 2 phút tại bất kỳ cửa sổ thời gian nào.
 */
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { defaultFaceData, type FaceTrackingData, type UseFaceTrackingReturn } from '../../src/composables/useFaceTracking';
import { PRESENCE_AWAY_DEBOUNCE_MS } from '../../src/cup/cupPresence';
import {
  clampCupStageParticleCount,
  computeCupStageDrift,
  createCupDustParticles,
  CUP_STAGE_AMOLED_BLACK,
  CUP_STAGE_DEFAULT_PARTICLES,
  CUP_STAGE_DRIFT_MAX_PX,
  CUP_STAGE_DRIFT_MIN_PX,
  CUP_STAGE_DRIFT_ORBIT_PERIOD_MS,
  CUP_STAGE_HUD_DRIFT_PERIOD_MS,
  CUP_STAGE_MODE_PRESETS,
  CUP_STAGE_PARTICLE_MAX,
  CUP_STAGE_PARTICLE_MIN,
  deriveCupStageMode,
  renderCupStageFrame,
  type CupStageMode,
} from '../../src/cup/cupStageScene';
import CupApp from '../../src/cup/CupApp.vue';

const speakerMock = {
  flush: vi.fn(),
  stop: vi.fn(),
  close: vi.fn(),
  enqueueSpeakerPayload: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => ({ currentTime: 1.0 }) as unknown as AudioContext),
  getAnalyser: vi.fn(() => ({ fftSize: 256 }) as unknown as AnalyserNode),
};

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale', 'renderProfile'],
  setup(_, { expose }) {
    expose({
      startAudioLipSync: vi.fn(),
      stopAudioLipSync: vi.fn(),
      onBargeIn: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      setVisemeTimeline: vi.fn(),
      scheduleChunk: vi.fn(),
      syncClock: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'cup-vrm-engine' });
  },
});

function makeMockFaceTracking() {
  const faceData = ref<FaceTrackingData>(defaultFaceData());
  const isTracking = ref(false);
  const isCameraReady = ref(false);
  const startTracking = vi.fn(async () => {
    isCameraReady.value = true;
    isTracking.value = true;
  });
  const stopTracking = vi.fn(() => {
    isTracking.value = false;
    isCameraReady.value = false;
  });
  const captureFrame = vi.fn(() => '');
  return {
    api: { faceData, isTracking, isCameraReady, startTracking, stopTracking, captureFrame } as UseFaceTrackingReturn,
    faceData,
    isTracking,
  };
}

function createMockCanvas2dContext() {
  const gradStub = { addColorStop: vi.fn() };
  return {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    createLinearGradient: vi.fn(() => gradStub),
    createRadialGradient: vi.fn(() => gradStub),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
  } as unknown as CanvasRenderingContext2D;
}

const UI_ROOT = resolve(__dirname, '../..');

describe('K237 — cupStageScene.ts (bệ phát sáng, 20–60 hạt, trôi 16–24 px, 3 chế độ)', () => {
  it('kẹp số hạt trong 20–60, giữ bảng 3 chế độ idle/away/sleep hợp lệ và nền đen AMOLED #000000', () => {
    expect(CUP_STAGE_PARTICLE_MIN).toBe(20);
    expect(CUP_STAGE_PARTICLE_MAX).toBe(60);
    expect(CUP_STAGE_DEFAULT_PARTICLES).toBeGreaterThanOrEqual(20);
    expect(CUP_STAGE_DEFAULT_PARTICLES).toBeLessThanOrEqual(60);
    expect(CUP_STAGE_AMOLED_BLACK).toBe('#000000');

    expect(clampCupStageParticleCount(5)).toBe(20);
    expect(clampCupStageParticleCount(120)).toBe(60);
    expect(clampCupStageParticleCount(42)).toBe(42);
    expect(clampCupStageParticleCount(Number.NaN)).toBe(CUP_STAGE_DEFAULT_PARTICLES);

    for (const mode of ['idle', 'away', 'sleep'] as CupStageMode[]) {
      const preset = CUP_STAGE_MODE_PRESETS[mode];
      expect(preset.particleCount).toBeGreaterThanOrEqual(20);
      expect(preset.particleCount).toBeLessThanOrEqual(60);
      expect(preset.driftBaseRadiusPx - preset.driftRadiusModPx).toBeGreaterThanOrEqual(CUP_STAGE_DRIFT_MIN_PX);
      expect(preset.driftBaseRadiusPx + preset.driftRadiusModPx).toBeLessThanOrEqual(CUP_STAGE_DRIFT_MAX_PX);
    }

    // Độ sáng bệ giảm dần từ rảnh -> vắng -> ngủ để tiết kiệm & bảo vệ AMOLED
    expect(CUP_STAGE_MODE_PRESETS.idle.pedestalAlpha).toBeGreaterThan(CUP_STAGE_MODE_PRESETS.away.pedestalAlpha);
    expect(CUP_STAGE_MODE_PRESETS.away.pedestalAlpha).toBeGreaterThan(CUP_STAGE_MODE_PRESETS.sleep.pedestalAlpha);

    // PRNG hạt xác định 100%
    const a = createCupDustParticles(36, 12345);
    const b = createCupDustParticles(36, 12345);
    expect(a).toEqual(b);
    expect(a.length).toBe(36);
  });

  it('nhân vật trôi chậm nằm gọn trong biên độ 16–24 px suốt 30 phút và dịch rõ rệt trong mọi cửa sổ <= 2 phút', () => {
    expect(CUP_STAGE_DRIFT_MIN_PX).toBe(16);
    expect(CUP_STAGE_DRIFT_MAX_PX).toBe(24);
    expect(CUP_STAGE_DRIFT_ORBIT_PERIOD_MS).toBeLessThan(120_000);
    expect(CUP_STAGE_HUD_DRIFT_PERIOD_MS).toBeLessThan(120_000);

    for (const mode of ['idle', 'away', 'sleep'] as CupStageMode[]) {
      let minR = Infinity;
      let maxR = -Infinity;
      let prev30 = computeCupStageDrift(0, mode);
      let minStepDisp30s = Infinity;

      // Quét đủ 30 phút (1800 giây) mỗi 30 giây
      for (let sec = 30; sec <= 1800; sec += 30) {
        const snap = computeCupStageDrift(sec * 1000, mode);
        minR = Math.min(minR, snap.driftRadiusPx);
        maxR = Math.max(maxR, snap.driftRadiusPx);
        expect(Math.abs(snap.driftX)).toBeLessThanOrEqual(CUP_STAGE_DRIFT_MAX_PX);
        expect(Math.abs(snap.driftY)).toBeLessThanOrEqual(CUP_STAGE_DRIFT_MAX_PX);

        const disp = Math.hypot(snap.driftX - prev30.driftX, snap.driftY - prev30.driftY);
        minStepDisp30s = Math.min(minStepDisp30s, disp);
        prev30 = snap;
      }

      expect(minR).toBeGreaterThanOrEqual(CUP_STAGE_DRIFT_MIN_PX);
      expect(maxR).toBeLessThanOrEqual(CUP_STAGE_DRIFT_MAX_PX);
      // Trong mỗi bước 30 giây, nhân vật & bệ luôn dịch chuyển đáng kể (>= 15 px) -> không bao giờ đứng yên > 2 phút
      expect(minStepDisp30s).toBeGreaterThanOrEqual(15);
    }
  });

  it('deriveCupStageMode ánh xạ đúng ngủ > vắng > rảnh và tôn trọng overrideMode', () => {
    expect(
      deriveCupStageMode({ isSleeping: false, presenceState: 'present', dimLevel: 'bright' }),
    ).toBe('idle');
    expect(
      deriveCupStageMode({ isSleeping: false, presenceState: 'away', dimLevel: 'bright' }),
    ).toBe('away');
    expect(
      deriveCupStageMode({ isSleeping: false, presenceState: 'unknown', dimLevel: 'dimming' }),
    ).toBe('away');
    expect(
      deriveCupStageMode({ isSleeping: true, presenceState: 'present', dimLevel: 'bright' }),
    ).toBe('sleep');
    expect(
      deriveCupStageMode({
        isSleeping: true,
        presenceState: 'away',
        dimLevel: 'dimmed',
        overrideMode: 'idle',
      }),
    ).toBe('idle');
  });

  it('hồ sơ Pi tắt mờ nền bằng backdrop-filter đứng sau bản -webkit-, để bước nén CSS không bỏ mất', () => {
    const appSrc = readFileSync(resolve(UI_ROOT, 'src/cup/CupApp.vue'), 'utf8');
    const rule = /\.cup-stage--pi \.cup-pill,[^{]*\{([^}]*)\}/.exec(appSrc)?.[1] ?? '';
    expect(rule).toMatch(/-webkit-backdrop-filter: none;\s*backdrop-filter: none;/);
  });

  it('renderCupStageFrame vẽ đủ bệ phát sáng + 20–60 hạt trên Canvas2D và không phụ thuộc Tauri/Three/K210', () => {
    const ctx = createMockCanvas2dContext();
    const particles = createCupDustParticles(CUP_STAGE_PARTICLE_MAX);
    const drift = computeCupStageDrift(25_000, 'idle');

    const drawn = renderCupStageFrame({
      ctx,
      width: 540,
      height: 1200,
      elapsedMs: 25_000,
      mode: 'idle',
      drift,
      particles,
    });
    expect(drawn).toBe(CUP_STAGE_MODE_PRESETS.idle.particleCount);
    expect(drawn).toBeGreaterThanOrEqual(20);
    expect(drawn).toBeLessThanOrEqual(60);
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 540, 1200);
    expect(ctx.stroke).toHaveBeenCalled();
    expect(ctx.fill).toHaveBeenCalled();

    // Không vẽ nếu kích thước rỗng
    expect(
      renderCupStageFrame({ ctx, width: 0, height: 0, elapsedMs: 0, mode: 'idle', drift, particles }),
    ).toBe(0);

    // Xác nhận xây trên cupAmoledGuard, tách gói K17 và không làm trùng K210/KA6
    const sceneSrc = readFileSync(resolve(UI_ROOT, 'src/cup/cupStageScene.ts'), 'utf8');
    const backdropSrc = readFileSync(resolve(UI_ROOT, 'src/cup/CupStageBackdrop.vue'), 'utf8');
    const forbiddenImportRe =
      /^\s*import\b.*(?:avatarIdleLifeLayer|avatarMotionSoftener|@tauri-apps|useGateway|['"]three['"])/m;
    expect(sceneSrc).toContain('./cupAmoledGuard');
    expect(sceneSrc).not.toMatch(forbiddenImportRe);
    expect(backdropSrc).not.toMatch(forbiddenImportRe);
  });
});

describe('K237 — Tích hợp CupApp.vue + CupStageBackdrop.vue qua 3 chế độ rảnh / vắng / ngủ', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/cup.html?profile=pi');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, '', '/cup.html');
  });

  it('gắn sân khấu nền sau avatar, đồng bộ 3 chế độ idle -> away -> sleep và giữ nguyên D49 amoledGuard', async () => {
    vi.useFakeTimers();
    const transport = new MockCupTransport();
    const ft = makeMockFaceTracking();

    const wrapper = mount(CupApp, {
      props: {
        transport,
        faceTracking: ft.api,
        awayDimStartMs: 5_000,
        awayDeepDimMs: 10_000,
      },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();

    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await nextTick();

    const frame = wrapper.get('[data-testid="cup-frame"]');
    const backdrop = wrapper.get('[data-testid="cup-stage-backdrop"]');
    const driftLayer = wrapper.get('[data-testid="cup-avatar-drift"]');

    // 1. Chế độ Rảnh (`idle`)
    expect(frame.attributes('data-stage-mode')).toBe('idle');
    expect(backdrop.attributes('data-stage-mode')).toBe('idle');
    expect(Number(backdrop.attributes('data-particle-count'))).toBe(36);
    const radius = Number(driftLayer.attributes('data-drift-radius'));
    expect(radius).toBeGreaterThanOrEqual(CUP_STAGE_DRIFT_MIN_PX);
    expect(radius).toBeLessThanOrEqual(CUP_STAGE_DRIFT_MAX_PX);
    expect(frame.attributes('data-amoled-shift')).toBe('0,0');

    // 2. Chế độ Vắng (`away`) qua PRESENCE (hồ sơ Pi ẩn nút cảm ứng theo K120/K236, kích qua hàm expose)
    await (wrapper.vm as unknown as { togglePresenceCamera: () => Promise<void> }).togglePresenceCamera();
    await Promise.resolve();
    ft.faceData.value = { ...defaultFaceData(), isDetected: true, confidence: 0.92 };
    await nextTick();
    vi.advanceTimersByTime(600);
    await nextTick();
    ft.faceData.value = { ...defaultFaceData(), isDetected: false, confidence: 0 };
    await nextTick();
    vi.advanceTimersByTime(PRESENCE_AWAY_DEBOUNCE_MS);
    await nextTick();

    expect(frame.attributes('data-stage-mode')).toBe('away');
    expect(backdrop.attributes('data-stage-mode')).toBe('away');
    expect(Number(backdrop.attributes('data-particle-count'))).toBe(24);

    // 3. Chế độ Ngủ (`sleep`) khi mất kết nối LIVA
    transport.emitControl({ type: 'status', connection: 'reconnecting', paired: true, attempt: 1 });
    await nextTick();

    expect(frame.attributes('data-stage-mode')).toBe('sleep');
    expect(backdrop.attributes('data-stage-mode')).toBe('sleep');
    expect(Number(backdrop.attributes('data-particle-count'))).toBe(20);

    wrapper.unmount();
  });
});
