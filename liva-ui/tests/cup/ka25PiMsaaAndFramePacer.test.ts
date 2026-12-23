/**
 * Kiểm thử KA25 (`PI-MSAA-TRAN-KHUNG`):
 * (A) Hồ sơ `pi` mặc định `aa=msaa` (`antialias = true`), `?aa=off|fxaa` vẫn ghi đè được.
 * (B) Bộ đếm nhịp cố định cộng dồn có dung sai (`createFramePacer` + `computeTargetFrameIntervalMs`):
 *     giả lập nhịp màn hình 60 Hz và 50 Hz có dao động ±0,5 ms cho các trần 25, 30, 50, 60 —
 *     FPS thực nằm gọn trong ±1 của mục tiêu; áp chung cho `avatarWorker.ts`, `use3DModel.ts`,
 *     `CupStageBackdrop.vue`, và vòng đọc `AUDIO_RMS` ở `useAvatarWorkerBridge.ts`.
 * (C) Tham số thử nghiệm `?maxfps=25|30|50|60` và `<meta name="liva-cup-maxfps">`; mặc định
 *     giữ nguyên `CUP_PI_MAX_FPS = 30`.
 */
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeTargetFrameIntervalMs,
  createFramePacer,
  CUP_PI_ALLOWED_MAX_FPS,
  CUP_PI_MAX_FPS,
  CUP_RENDER_AA_META_NAME,
  CUP_RENDER_MAX_FPS_META_NAME,
  CUP_RENDER_PROFILE_META_NAME,
  DEFAULT_AVATAR_RENDER_PROFILE,
  FRAME_PACER_MAX_EARLY_TOLERANCE_MS,
  parseCupPiMaxFps,
  PI_AVATAR_RENDER_PROFILE,
  resolveCupRenderProfile,
  type AvatarRenderProfileConfig,
} from '../../src/cup/cupRenderProfile';
import CupStageBackdrop from '../../src/cup/CupStageBackdrop.vue';
import CupApp from '../../src/cup/CupApp.vue';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

/** Tạo chuỗi mốc thời gian rAF cho màn hình `displayHz` có dao động ±`jitterMs` xác định (LCG). */
function generateJitteredVsyncTimestamps(
  displayHz: number,
  durationSec: number,
  jitterMs = 0.5,
  seed = 20261214
): number[] {
  const period = 1000 / displayHz;
  const totalTicks = Math.round(displayHz * durationSec);
  let state = seed >>> 0;
  const timestamps: number[] = [];
  for (let i = 0; i <= totalTicks; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u = state / 0xffffffff; // [0, 1]
    const jitter = i === 0 ? 0 : (u * 2 - 1) * jitterMs;
    timestamps.push(1000 + i * period + jitter);
  }
  return timestamps;
}

/** Bộ đếm cũ trên `main` trước KA25 để đối chiếu lỗi tụt 23,3 FPS trên màn 60 Hz. */
function simulateLegacyFloorThrottle(timestamps: number[], maxFps: number): number {
  const minInterval = Math.floor(1000 / maxFps);
  let lastFrameTime = 0;
  let rendered = 0;
  for (const now of timestamps) {
    if (lastFrameTime > 0 && now - lastFrameTime < minInterval) {
      continue;
    }
    lastFrameTime = now;
    rendered += 1;
  }
  const elapsedSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;
  return (rendered - 1) / elapsedSec;
}

describe('KA25 (A & C) — MSAA mặc định cho Pi + ?maxfps=25|30|50|60 và <meta liva-cup-maxfps>', () => {
  it('hồ sơ pi bật MSAA mặc định và giữ nguyên CUP_PI_MAX_FPS = 30; ?aa=off|fxaa vẫn ghi đè được', () => {
    expect(PI_AVATAR_RENDER_PROFILE.antialias).toBe(true);
    expect(PI_AVATAR_RENDER_PROFILE.fxaa).toBe(false);
    expect(CUP_PI_MAX_FPS).toBe(30);
    expect(PI_AVATAR_RENDER_PROFILE.maxFps).toBe(30);

    const defPi = resolveCupRenderProfile({ search: '?profile=pi', metaContent: '' });
    expect(defPi).toBe(PI_AVATAR_RENDER_PROFILE);
    expect(defPi.antialias).toBe(true);
    expect(defPi.fxaa).toBe(false);

    const aaOff = resolveCupRenderProfile({ search: '?profile=pi&aa=off', metaContent: '' });
    expect(aaOff.antialias).toBe(false);
    expect(aaOff.fxaa).toBe(false);

    const aaFxaa = resolveCupRenderProfile({ search: '?profile=pi&aa=fxaa', metaContent: '' });
    expect(aaFxaa.antialias).toBe(false);
    expect(aaFxaa.fxaa).toBe(true);

    // <meta name="liva-cup-aa" content="off"> vẫn ghi đè được mặc định MSAA
    const doc = document.implementation.createHTMLDocument('cup');
    const mProf = doc.createElement('meta');
    mProf.setAttribute('name', CUP_RENDER_PROFILE_META_NAME);
    mProf.setAttribute('content', 'pi');
    const mAa = doc.createElement('meta');
    mAa.setAttribute('name', CUP_RENDER_AA_META_NAME);
    mAa.setAttribute('content', 'off');
    doc.head.append(mProf, mAa);

    expect(resolveCupRenderProfile({ search: '', doc }).antialias).toBe(false);
    expect(resolveCupRenderProfile({ search: '?aa=msaa', doc })).toBe(PI_AVATAR_RENDER_PROFILE);
  });

  it('parseCupPiMaxFps chỉ nhận 25|30|50|60 và resolveCupRenderProfile ưu tiên ?maxfps= > <meta liva-cup-maxfps> > 30', () => {
    expect(CUP_PI_ALLOWED_MAX_FPS).toEqual([25, 30, 40, 50, 60]);
    for (const valid of [25, 30, 40, 50, 60]) {
      expect(parseCupPiMaxFps(String(valid))).toBe(valid);
      expect(parseCupPiMaxFps(`  ${valid} `)).toBe(valid);
    }
    for (const invalid of [
      null,
      undefined,
      '',
      '0',
      '-30',
      '24',
      '29',
      '30.5',
      '45',
      '55',
      '120',
      '1e2',
      'abc',
    ]) {
      expect(parseCupPiMaxFps(invalid)).toBeNull();
    }

    // Query ?maxfps= trên hồ sơ pi
    for (const cap of [25, 30, 40, 50, 60]) {
      const cfg = resolveCupRenderProfile({ search: `?profile=pi&maxfps=${cap}`, metaContent: '' });
      expect(cfg.maxFps).toBe(cap);
      expect(cfg.antialias).toBe(true);
    }
    expect(resolveCupRenderProfile({ search: '?profile=pi&maxfps=30', metaContent: '' })).toBe(
      PI_AVATAR_RENDER_PROFILE
    );

    // Giá trị lạ bị bỏ qua -> giữ 30
    for (const bad of ['?profile=pi&maxfps=99', '?profile=pi&maxfps=abc', '?profile=pi&maxfps=']) {
      expect(resolveCupRenderProfile({ search: bad, metaContent: '' })).toBe(
        PI_AVATAR_RENDER_PROFILE
      );
    }

    // <meta name="liva-cup-maxfps"> và thứ tự ưu tiên query > meta
    const doc = document.implementation.createHTMLDocument('cup');
    const mProf = doc.createElement('meta');
    mProf.setAttribute('name', CUP_RENDER_PROFILE_META_NAME);
    mProf.setAttribute('content', 'pi');
    const mFps = doc.createElement('meta');
    mFps.setAttribute('name', CUP_RENDER_MAX_FPS_META_NAME);
    mFps.setAttribute('content', '50');
    doc.head.append(mProf, mFps);

    expect(resolveCupRenderProfile({ search: '', doc }).maxFps).toBe(50);
    expect(resolveCupRenderProfile({ search: '?maxfps=25', doc }).maxFps).toBe(25);
    // Query truyền giá trị lạ vẫn rơi về mặc định 30 (không lén lấy meta 50)
    expect(resolveCupRenderProfile({ search: '?maxfps=invalid', doc }).maxFps).toBe(30);
    // Option maxFpsMetaContent truyền thẳng
    expect(
      resolveCupRenderProfile({ profileProp: 'pi', search: '', maxFpsMetaContent: '60' }).maxFps
    ).toBe(60);

    // Hồ sơ desktop (default) không bị ảnh hưởng bởi ?maxfps=50
    expect(resolveCupRenderProfile({ search: '?maxfps=50', metaContent: '' })).toBe(
      DEFAULT_AVATAR_RENDER_PROFILE
    );
  });

  it('CupApp truyền đúng maxFps=50 và antialias=true xuống VRMEngine khi mở ?profile=pi&maxfps=50', () => {
    let capturedProfile: AvatarRenderProfileConfig | undefined;
    const VRMEngineProbeStub = defineComponent({
      name: 'VRMEngine',
      props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale', 'renderProfile'],
      setup(props, { expose }) {
        capturedProfile = props.renderProfile as AvatarRenderProfileConfig | undefined;
        expose({
          startAudioLipSync: vi.fn(),
          stopAudioLipSync: vi.fn(),
          onBargeIn: vi.fn(),
          setThinking: vi.fn(),
          setExpression: vi.fn(),
          setVisemeTimeline: vi.fn(),
          scheduleChunk: vi.fn(),
          syncClock: vi.fn(),
          flush: vi.fn(),
        });
        return () => h('div', { 'data-testid': 'cup-vrm-engine' });
      },
    });

    window.history.replaceState({}, '', '/cup.html?profile=pi&maxfps=50');
    const wrapper = mount(CupApp, {
      props: { transport: new MockCupTransport() },
      global: { stubs: { VRMEngine: VRMEngineProbeStub } },
    });
    expect(capturedProfile?.profile).toBe('pi');
    expect(capturedProfile?.antialias).toBe(true);
    expect(capturedProfile?.maxFps).toBe(50);
    wrapper.unmount();
    window.history.replaceState({}, '', '/cup.html');
  });
});

describe('KA25 (B) — createFramePacer & computeTargetFrameIntervalMs trên nhịp 60 Hz và 50 Hz (±0,5 ms)', () => {
  it('computeTargetFrameIntervalMs tính chính xác 1000/maxFps và trả 0 khi không hợp lệ', () => {
    expect(computeTargetFrameIntervalMs(30)).toBeCloseTo(33.333333, 5);
    expect(computeTargetFrameIntervalMs(25)).toBe(40);
    expect(computeTargetFrameIntervalMs(50)).toBe(20);
    expect(computeTargetFrameIntervalMs(60)).toBeCloseTo(16.666667, 5);
    expect(computeTargetFrameIntervalMs(null)).toBe(0);
    expect(computeTargetFrameIntervalMs(undefined)).toBe(0);
    expect(computeTargetFrameIntervalMs(0)).toBe(0);
    expect(computeTargetFrameIntervalMs(-15)).toBe(0);
    expect(computeTargetFrameIntervalMs(Number.NaN)).toBe(0);
    expect(FRAME_PACER_MAX_EARLY_TOLERANCE_MS).toBeGreaterThanOrEqual(1);
  });

  it('màn 60 Hz ±0,5 ms: bộ đếm cũ tụt ~23–25 FPS ở trần 30, còn createFramePacer đạt đúng ±1 cho cả 25/30/50/60', () => {
    const timestamps = generateJitteredVsyncTimestamps(60, 10, 0.5, 1001);
    const elapsedSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;

    // Xác minh lỗi cũ trên cùng chuỗi nhịp 60 Hz ±0,5 ms
    const legacyFps30 = simulateLegacyFloorThrottle(timestamps, 30);
    expect(legacyFps30).toBeLessThan(27); // Tụt rõ rệt khỏi 30 FPS giống số đo 23,3 FPS trên Pi

    for (const cap of [25, 30, 40, 50, 60]) {
      const pacer = createFramePacer();
      const interval = computeTargetFrameIntervalMs(cap);
      let rendered = 0;
      for (const now of timestamps) {
        if (pacer.shouldRun(now, interval)) {
          rendered += 1;
        }
      }
      const actualFps = (rendered - 1) / elapsedSec;
      expect(Math.abs(actualFps - cap)).toBeLessThanOrEqual(1);
      if (cap === 60) {
        // Trần bằng tần số màn -> vẽ mọi nhịp
        expect(rendered).toBe(timestamps.length);
      }
    }
  });

  it('màn 50 Hz ±0,5 ms: createFramePacer đạt đúng ±1 của min(trần, 50) cho cả 25/30/50/60 và vẽ mọi nhịp khi trần >= 50', () => {
    const timestamps = generateJitteredVsyncTimestamps(50, 10, 0.5, 2002);
    const elapsedSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;

    for (const cap of [25, 30, 40, 50, 60]) {
      const pacer = createFramePacer();
      const interval = computeTargetFrameIntervalMs(cap);
      let rendered = 0;
      let prevRenderMs: number | null = null;
      let maxGapMs = 0;
      for (const now of timestamps) {
        if (pacer.shouldRun(now, interval)) {
          if (prevRenderMs !== null) {
            maxGapMs = Math.max(maxGapMs, now - prevRenderMs);
          }
          prevRenderMs = now;
          rendered += 1;
        }
      }
      const expectedTarget = Math.min(cap, 50);
      const actualFps = (rendered - 1) / elapsedSec;
      expect(Math.abs(actualFps - expectedTarget)).toBeLessThanOrEqual(1);
      if (cap >= 50) {
        // Trần bằng hoặc lớn hơn tần số màn -> vẽ mọi nhịp
        expect(rendered).toBe(timestamps.length);
      }
      if (cap === 25 || cap === 30) {
        // Không bao giờ rớt xuống 60 ms (16,7 FPS) như lỗi jitter cũ
        expect(maxGapMs).toBeLessThan(42);
      }
    }
  });

  it('xử lý sạch biên của createFramePacer: không trần, NaN, nghỉ dài không dồn khung, đổi chu kỳ mượt, đồng hồ lùi, reset', () => {
    const pacer = createFramePacer();

    // Không trần hoặc NaN
    expect(pacer.shouldRun(100, 0)).toBe(true);
    expect(pacer.shouldRun(110, Number.NaN)).toBe(true);
    expect(pacer.shouldRun(Number.NaN, 33.333)).toBe(true);

    // Chuyển chu kỳ mượt (30 FPS -> 50 FPS) mà không dồn khung
    pacer.reset();
    expect(pacer.shouldRun(1000, computeTargetFrameIntervalMs(30))).toBe(true);
    // 10 ms sau đổi sang 50 FPS (20 ms): chưa tới 1020 ms - 2 ms = 1018 ms nên bỏ qua
    expect(pacer.shouldRun(1010, computeTargetFrameIntervalMs(50))).toBe(false);
    expect(pacer.shouldRun(1020, computeTargetFrameIntervalMs(50))).toBe(true);

    // Nghỉ dài 5 giây (tab ẩn / treo): chỉ vẽ 1 khung rồi giữ đúng nhịp mới, không burst
    expect(pacer.shouldRun(6020, computeTargetFrameIntervalMs(30))).toBe(true);
    expect(pacer.shouldRun(6030, computeTargetFrameIntervalMs(30))).toBe(false);
    expect(pacer.shouldRun(6053, computeTargetFrameIntervalMs(30))).toBe(true);

    // Đồng hồ nhảy lùi (test mock) tự neo lại an toàn
    expect(pacer.shouldRun(100, computeTargetFrameIntervalMs(30))).toBe(true);
    expect(pacer.shouldRun(110, computeTargetFrameIntervalMs(30))).toBe(false);
  });

  it('CupStageBackdrop.vue dùng createFramePacer: máy bàn đúng trần được giao, Pi không quá 15 FPS (24/12/2026)', () => {
    const rafQueue: Array<(t: number) => void> = [];
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    const gradStub = { addColorStop: vi.fn() };
    const ctxStub = {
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

    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctxStub as never);

    try {
      const timestamps = generateJitteredVsyncTimestamps(60, 3, 0.5, 3003);
      const elapsedSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;

      for (const [isPiProfile, maxFps, expected] of [
        [false, 30, 30],
        [false, 50, 50],
        [true, 30, 15],
        [true, 5, 5],
      ] as const) {
        rafQueue.length = 0;
        const wrapper = mount(CupStageBackdrop, {
          props: {
            mode: 'idle',
            isPiProfile,
            maxFps,
          },
        });
        const vm = wrapper.vm as unknown as {
          getTelemetry: () => { framesRendered: number };
        };
        const beforeFrames = vm.getTelemetry().framesRendered;
        for (const now of timestamps) {
          const cb = rafQueue.shift();
          cb?.(now);
        }
        const deltaFrames = vm.getTelemetry().framesRendered - beforeFrames;
        const actualFps = (deltaFrames - 1) / elapsedSec;
        expect(Math.abs(actualFps - expected)).toBeLessThanOrEqual(1);
        wrapper.unmount();
      }
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      getCtxSpy.mockRestore();
    }
  });

  describe('useAvatarWorkerBridge — vòng AUDIO_RMS dùng createFramePacer đạt ~30 và ~50 Hz trên màn 60 Hz ±0,5 ms', () => {
    let origOffscreen: unknown;
    let origTransfer: typeof HTMLCanvasElement.prototype.transferControlToOffscreen;
    let origWorker: unknown;

    beforeEach(() => {
      origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
      origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
      origWorker = (globalThis as Record<string, unknown>).Worker;
      (globalThis as Record<string, unknown>).OffscreenCanvas = class {
        width = 400;
        height = 700;
      };
      HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
        return { width: this.width, height: this.height } as unknown as OffscreenCanvas;
      };
      (globalThis as Record<string, unknown>).Worker = class {
        onmessage = null;
        onerror = null;
        postMessage = vi.fn();
        terminate = vi.fn();
      };
    });

    afterEach(() => {
      (globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen;
      HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
      (globalThis as Record<string, unknown>).Worker = origWorker;
      vi.restoreAllMocks();
    });

    it('phát AUDIO_RMS đúng mục tiêu 30 Hz và 50 Hz trên nhịp 60 Hz ±0,5 ms', () => {
      const rafQueue: Array<(t: number) => void> = [];
      vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });
      vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

      const analyser = {
        fftSize: 256,
        smoothingTimeConstant: 0.4,
        frequencyBinCount: 128,
        getByteFrequencyData: vi.fn((arr: Uint8Array) => arr.fill(160)),
      } as unknown as AnalyserNode;

      const timestamps = generateJitteredVsyncTimestamps(60, 4, 0.5, 4004);
      const elapsedSec = (timestamps[timestamps.length - 1] - timestamps[0]) / 1000;

      for (const maxFps of [30, 50]) {
        const posted: Array<{ type?: string }> = [];
        const profile = resolveCupRenderProfile({
          search: `?profile=pi&maxfps=${maxFps}`,
          metaContent: '',
        });
        const bridge = useAvatarWorkerBridge({
          renderProfile: profile,
          workerFactory: () =>
            ({
              onmessage: null,
              onerror: null,
              postMessage: (m: { type?: string }) => posted.push(m),
              terminate: vi.fn(),
            }) as unknown as Worker,
        });

        const canvas = document.createElement('canvas');
        bridge.initBridge(canvas, 1080, 2400);
        posted.length = 0;
        rafQueue.length = 0;

        bridge.startAudioDrivenLipSync(analyser);
        // Xoá khung đầu chạy đồng bộ trong startAudioDrivenLipSync rồi đẩy chuỗi 60 Hz ±0,5 ms
        posted.length = 0;
        for (const now of timestamps) {
          const cb = rafQueue.shift();
          cb?.(now);
        }
        const rmsCount = posted.filter((m) => m.type === 'AUDIO_RMS').length;
        const actualHz = (rmsCount - 1) / elapsedSec;
        expect(Math.abs(actualHz - maxFps)).toBeLessThanOrEqual(1);
        bridge.dispose();
      }
    });
  });
});
