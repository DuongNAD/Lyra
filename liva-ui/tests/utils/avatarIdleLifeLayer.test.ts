import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  ACTIVE_CLIP_BREATH_SCALE,
  FIDGET_DEFAULT_RECENT_WINDOW,
  FOUR_PHASE_BREATH_TIMING_S,
  IDLE_LIFE_BONES,
  KA6_IDLE_FIDGET_POOL,
  POSTURE_PRESETS,
  createAvatarIdleLifeLayer,
  createIdleFidgetScheduler,
  createPostureShiftController,
  evaluateFourPhaseBreathWave,
  resolveIdleLifeContactPreset,
  type PosturePresetId,
} from '../../src/utils/avatarIdleLifeLayer';
import { CONTACT_BONE_PRESETS } from '../../src/utils/avatarMotionSoftener';
import type { LyraClipKey } from '../../src/utils/avatarAnimationRegistry';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import { use3DModel } from '../../src/composables/use3DModel';

function createSeededRng(seed = 14122026): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const ALL_KA6_FIDGET_KEYS: LyraClipKey[] = KA6_IDLE_FIDGET_POOL.map((d) => d.key);

function makeTestVrm() {
  const scene = new THREE.Group();
  const normalized = new Map<string, THREE.Object3D>();
  for (const name of [...CONTROLLED_BONES, ...IDLE_LIFE_BONES]) {
    if (!normalized.has(name)) {
      const node = new THREE.Object3D();
      if (name === 'hips') node.position.set(0, 0.9, 0);
      normalized.set(name, node);
    }
  }
  const expressions = new Map<string, number>();
  const expressionManager = {
    setValue: vi.fn((k: string, v: number) => {
      expressions.set(k, v);
    }),
    getValue: vi.fn((k: string) => expressions.get(k) ?? 0),
  };
  const vrm = {
    scene,
    humanoid: {
      getNormalizedBoneNode: (name: VRMHumanBoneName) => normalized.get(name) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.9, 0] } },
    },
    expressionManager,
    lookAt: { applier: { applyYawPitch: vi.fn() } },
    update: vi.fn(),
  } as unknown as VRM;
  return { vrm, normalized, expressions, expressionManager };
}

describe('KA6 — avatarIdleLifeLayer (lớp thở 4 pha, đổi tư thế rời rạc & fidget không lặp)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('evaluateFourPhaseBreathWave bám đúng 4 pha TalkingHead (1,2 s hít / 0,5 s giữ / 1,0 s thở / 1,5 s nghỉ)', () => {
    const { inhale, hold, exhale, total } = FOUR_PHASE_BREATH_TIMING_S;
    expect(total).toBeCloseTo(4.2, 6);
    expect(evaluateFourPhaseBreathWave(0)).toBe(0);
    expect(evaluateFourPhaseBreathWave(Number.NaN)).toBe(0);

    // Giữa pha hít vào -> tăng mượt trong (0, 1)
    const midInhale = evaluateFourPhaseBreathWave((inhale * 0.5) / total);
    expect(midInhale).toBeCloseTo(0.5, 4);

    // Trong pha giữ đỉnh -> bằng đúng 1
    expect(evaluateFourPhaseBreathWave((inhale + hold * 0.5) / total)).toBe(1);

    // Giữa pha thở ra -> giảm mượt về 0.5
    const midExhale = evaluateFourPhaseBreathWave((inhale + hold + exhale * 0.5) / total);
    expect(midExhale).toBeCloseTo(0.5, 4);

    // Trong khoảng nghỉ sau thở ra -> bằng đúng 0 (khác sóng cos liên tục không nghỉ)
    expect(evaluateFourPhaseBreathWave((inhale + hold + exhale + 0.3) / total)).toBe(0);
    expect(evaluateFourPhaseBreathWave(0.95)).toBe(0);
  });

  it('resolveIdleLifeContactPreset gán đúng chin/hips cho cử chỉ tiếp xúc để K210 không làm trượt tay', () => {
    expect(resolveIdleLifeContactPreset(0.4, null, 'none')).toBe('chin');
    expect(resolveIdleLifeContactPreset(0, 'thinking', 'none')).toBe('chin');
    expect(resolveIdleLifeContactPreset(0, 'think_curious', 'none')).toBe('chin');
    expect(resolveIdleLifeContactPreset(0, 'hands_on_hips', 'none')).toBe('hips');
    expect(resolveIdleLifeContactPreset(0, 'tilt_curious', 'none')).toBe('none');
    expect(resolveIdleLifeContactPreset(0, null, 'hips')).toBe('hips');
  });

  it('createIdleFidgetScheduler: KHÔNG BAO GIỜ lặp trong cửa sổ 3 lần gần nhất trên 200 lượt và hạ tần suất fidget đặc trưng', () => {
    const scheduler = createIdleFidgetScheduler({
      rng: createSeededRng(20261214),
      recentWindow: FIDGET_DEFAULT_RECENT_WINDOW,
    });

    const history: LyraClipKey[] = [];
    const counts = new Map<LyraClipKey, number>();

    for (let i = 0; i < 200; i += 1) {
      const picked = scheduler.pickNext(ALL_KA6_FIDGET_KEYS);
      expect(picked).not.toBeNull();
      const key = picked!;
      // Không được trùng bất kỳ phần tử nào trong 3 lượt ngay trước đó (kể cả qua ranh giới xáo túi mới)
      const prevWindow = history.slice(-FIDGET_DEFAULT_RECENT_WINDOW);
      expect(prevWindow).not.toContain(key);
      history.push(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    // Mọi clip trong nhóm 8 clip đều xuất hiện, và nhóm trọng số 2 xuất hiện nhiều hơn nhóm đặc trưng trọng số 1
    expect(counts.size).toBe(ALL_KA6_FIDGET_KEYS.length);
    const subtleTotal =
      (counts.get('tilt_curious') ?? 0) +
      (counts.get('nod_small') ?? 0) +
      (counts.get('think_curious') ?? 0) +
      (counts.get('shy') ?? 0);
    const distinctiveTotal =
      (counts.get('hands_on_hips') ?? 0) +
      (counts.get('sleepy') ?? 0) +
      (counts.get('shrug') ?? 0) +
      (counts.get('wave_small') ?? 0);
    expect(subtleTotal).toBeGreaterThan(distinctiveTotal * 1.4);

    // An toàn khi không có clip nào hoặc chỉ có 1 clip
    expect(scheduler.pickNext([])).toBeNull();
    expect(scheduler.pickNext(['nod_small'])).toBe('nod_small');
  });

  it('createIdleFidgetScheduler: tuyệt đối KHÔNG giẫm clip đang phát và reset hẹn giờ sau notifyActivity()', () => {
    const scheduler = createIdleFidgetScheduler({
      rng: createSeededRng(99),
      initialMinS: 6,
      initialMaxS: 8,
      intervalMinS: 10,
      intervalMaxS: 12,
    });

    // Khi đang có clip / nói / di chuyển (`canTrigger = false`), chạy 120 s vẫn KHÔNG bắn fidget nào
    for (let i = 0; i < 1200; i += 1) {
      const fired = scheduler.update(0.1, {
        canTrigger: false,
        availableClips: ALL_KA6_FIDGET_KEYS,
      });
      expect(fired).toBeNull();
    }

    // Khi rảnh `5 s` rồi có hoạt động thật (`notifyActivity`), đồng hồ đặt lại `[10, 12] s` -> thêm 8 s chưa bắn
    for (let i = 0; i < 50; i += 1) {
      expect(
        scheduler.update(0.1, { canTrigger: true, availableClips: ALL_KA6_FIDGET_KEYS }),
      ).toBeNull();
    }
    scheduler.notifyActivity();
    for (let i = 0; i < 80; i += 1) {
      expect(
        scheduler.update(0.1, { canTrigger: true, availableClips: ALL_KA6_FIDGET_KEYS }),
      ).toBeNull();
    }

    // Thêm 6 s rảnh nữa -> bắn đúng 1 fidget hợp lệ
    const triggered: LyraClipKey[] = [];
    for (let i = 0; i < 60; i += 1) {
      const f = scheduler.update(0.1, { canTrigger: true, availableClips: ALL_KA6_FIDGET_KEYS });
      if (f) triggered.push(f);
    }
    expect(triggered.length).toBe(1);
    expect(ALL_KA6_FIDGET_KEYS).toContain(triggered[0]);
  });

  it('createPostureShiftController: giữ neutral >= 5 s đầu, đổi tư thế rời rạc có giữ, luân phiên trái/phải và nhường clip về 0', () => {
    const ctrl = createPostureShiftController({ rng: createSeededRng(42) });

    // Trong 4,9 s đầu: vẫn đứng yên ở neutral (0 độ lệch, tương thích tuyệt đối test K210)
    for (let i = 0; i < 49; i += 1) {
      const s = ctrl.update(0.1, {
        isCalmIdle: true,
        isClipPlaying: false,
        isHeadDrivenByClip: false,
      });
      expect(s.targetPreset).toBe('neutral');
      expect(s.hipsOffsetX).toBe(0);
      expect(Object.keys(s.boneOffsets)).toHaveLength(0);
    }

    // Chạy tiếp tới hết 60 s: phải có 3–10 lần đổi tư thế rời rạc, không lặp liền kề & không 2 tư thế cùng 1 bên nối tiếp
    const visited: PosturePresetId[] = ['neutral'];
    let sawHoldBetweenShifts = false;
    let sawNonZeroHipsShift = false;
    for (let i = 0; i < 551; i += 1) {
      const s = ctrl.update(0.1, {
        isCalmIdle: true,
        isClipPlaying: false,
        isHeadDrivenByClip: false,
      });
      if (s.targetPreset !== visited[visited.length - 1]) {
        const prevSide = POSTURE_PRESETS[visited[visited.length - 1]].side;
        const nextSide = POSTURE_PRESETS[s.targetPreset].side;
        expect(s.targetPreset).not.toBe(visited[visited.length - 1]);
        if (prevSide !== 'center') {
          expect(nextSide).not.toBe(prevSide);
        }
        visited.push(s.targetPreset);
      }
      if (!s.isTransitioning && s.targetPreset !== 'neutral') {
        sawHoldBetweenShifts = true;
      }
      if (Math.abs(s.hipsOffsetX) > 0.005) {
        sawNonZeroHipsShift = true;
      }
    }
    expect(visited.length).toBeGreaterThanOrEqual(4);
    expect(sawHoldBetweenShifts).toBe(true);
    expect(sawNonZeroHipsShift).toBe(true);

    // Khi clip bắt đầu phát (`isClipPlaying = true`): nhường mượt về 0 trong ~0,4 s
    let lastWeight = 1;
    for (let i = 0; i < 5; i += 1) {
      const s = ctrl.update(0.1, {
        isCalmIdle: false,
        isClipPlaying: true,
        isHeadDrivenByClip: true,
      });
      expect(s.activeWeight).toBeLessThanOrEqual(lastWeight);
      lastWeight = s.activeWeight;
    }
    expect(lastWeight).toBe(0);
  });

  it('createAvatarIdleLifeLayer: giữ thở cộng thêm dịu 0,65× trên clip đang phát, tắt hoàn toàn trên xương tiếp xúc & 60 s rảnh không lặp', () => {
    const layer = createAvatarIdleLifeLayer({ rng: createSeededRng(777) });

    // 1. Khi clip đang phát: breathScale hạ mượt về ACTIVE_CLIP_BREATH_SCALE (0.65), posture nhường về 0, không bắn fidget
    let sample = layer.update(0.1, {
      isCalmIdle: false,
      isClipPlaying: true,
      isHeadDrivenByClip: false,
      maskedBones: new Set(CONTACT_BONE_PRESETS.chin),
      availableFidgets: ALL_KA6_FIDGET_KEYS,
    });
    for (let i = 0; i < 10; i += 1) {
      sample = layer.update(0.1, {
        isCalmIdle: false,
        isClipPlaying: true,
        isHeadDrivenByClip: false,
        maskedBones: new Set(CONTACT_BONE_PRESETS.chin),
        availableFidgets: ALL_KA6_FIDGET_KEYS,
      });
      expect(sample.triggeredFidget).toBeNull();
      // Xương tiếp xúc `chin` bị khoá chặt -> tuyệt đối không có offset nào trên chuỗi thân trên/cổ/đầu
      for (const bone of CONTACT_BONE_PRESETS.chin) {
        expect((sample.boneOffsets as Record<string, unknown>)[bone]).toBeUndefined();
      }
    }
    expect(sample.breathScale).toBeCloseTo(ACTIVE_CLIP_BREATH_SCALE, 4);
    expect(sample.posture.activeWeight).toBe(0);

    // 2. Chạy 60 s rảnh liên tiếp: kiểm chứng có đổi tư thế + >= 2 fidget không trùng nhau + không vòng lặp 10 s giống nhau
    layer.reset();
    const fidgetsFired: LyraClipKey[] = [];
    const windowSignatures: string[] = [];
    for (let sec = 0; sec < 60; sec += 1) {
      let latestPreset: PosturePresetId = 'neutral';
      const secFidgets: string[] = [];
      for (let step = 0; step < 10; step += 1) {
        const s = layer.update(0.1, {
          isCalmIdle: true,
          isClipPlaying: false,
          isHeadDrivenByClip: false,
          availableFidgets: ALL_KA6_FIDGET_KEYS,
        });
        latestPreset = s.posture.targetPreset;
        if (s.triggeredFidget) {
          fidgetsFired.push(s.triggeredFidget);
          secFidgets.push(s.triggeredFidget);
        }
      }
      if ((sec + 1) % 10 === 0) {
        windowSignatures.push(`${latestPreset}:${secFidgets.join(',')}`);
      }
    }

    expect(fidgetsFired.length).toBeGreaterThanOrEqual(2);
    // Không có 2 fidget liên tiếp nào trùng nhau
    for (let i = 1; i < fidgetsFired.length; i += 1) {
      expect(fidgetsFired[i]).not.toBe(fidgetsFired[i - 1]);
    }
    // Không thể có vòng lặp cứng giữa 6 cửa sổ 10 s liên tiếp
    expect(new Set(windowSignatures).size).toBeGreaterThanOrEqual(3);
  });

  it('Tích hợp use3DModel 60 giây rảnh: chớp mắt K212 luôn mở lại (0 kẹt nhắm), thở vẫn chạy trên clip & tôn trọng mặt nạ tiếp xúc', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(THREE.Clock.prototype, 'getDelta').mockReturnValue(0.05);

    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const { vrm, normalized } = makeTestVrm();
    const model = use3DModel();
    model.vrm.value = vrm;
    model.setLocomotionState('idle', 0);
    model.startRenderLoop();

    const stepFrames = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        fakeNow += 50;
        const cb = rafQueue.pop();
        cb?.(fakeNow);
      }
    };

    // Chạy đủ 60 giây rảnh (1 200 khung × 50 ms) và theo dõi dịch trọng tâm hông từ lớp đổi tư thế KA6
    let minHipsX = Infinity;
    let maxHipsX = -Infinity;
    for (let i = 0; i < 1200; i += 1) {
      stepFrames(1);
      const hx = normalized.get('hips')!.position.x;
      if (hx < minHipsX) minHipsX = hx;
      if (hx > maxHipsX) maxHipsX = hx;
    }
    // Phải có ít nhất một lần chuyển tư thế đổi trọng tâm hông rõ rệt (> 5 mm) trong 60 giây đứng rảnh
    expect(maxHipsX - minHipsX).toBeGreaterThan(0.005);

    // 1. Chớp mắt K212 mở lại đầy đủ, không kẹt nhắm
    const blinkStats = model.getBlinkTelemetry();
    expect(blinkStats.closedCount).toBeGreaterThanOrEqual(8);
    expect(blinkStats.reopenedCount).toBeGreaterThanOrEqual(blinkStats.closedCount - 1);
    expect(blinkStats.isStuckClosed).toBe(false);
    expect(blinkStats.maxConsecutiveClosedMs).toBeLessThanOrEqual(400);

    // 2. Khi phát cử chỉ (clip/gesture đang chạy), thở cộng thêm trên ngực vẫn sống (không đóng băng thành tượng)
    model.playGesture('wave');
    let sawBreathingDuringGesture = false;
    for (let i = 0; i < 30; i += 1) {
      stepFrames(1);
      if (normalized.get('chest')!.rotation.x < -0.002) {
        sawBreathingDuringGesture = true;
      }
    }
    expect(sawBreathingDuringGesture).toBe(true);

    // 3. Khi bật mặt nạ tiếp xúc 'chin', toàn bộ chuỗi thân trên/cổ/đầu khoá cứng về 0 (không rò KA6)
    model.setAliveContactPreset?.('chin');
    stepFrames(4);
    expect(normalized.get('chest')!.rotation.x).toBe(0);
    expect(normalized.get('upperChest')!.rotation.x).toBe(0);
    expect(normalized.get('spine')!.rotation.x).toBe(0);
    expect(normalized.get('leftShoulder')!.rotation.z).toBe(0);

    model.stopRenderLoop();
    model.dispose();
  });
});
