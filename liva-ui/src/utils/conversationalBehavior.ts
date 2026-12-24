/**
 * conversationalBehavior.ts — K241 (KA5 Bước 2): Hành vi hội thoại bám lượt lời & che độ trễ
 * ============================================================================================
 * Máy trạng thái thuần TypeScript (0 phụ thuộc DOM/Three.js, RNG tiêm được để test tất định)
 * điều phối:
 *   1. Hướng nhìn phối hợp mắt 60% / đầu–cổ 40% (ChatVRM VRMLookAtSmoother.ts; nếu model không
 *      có bộ xoay mắt thì chuyển 100% sang đầu–cổ theo Andrist 2014).
 *   2. Nhường quyền theo `smootherstep` khi clip VRMA chiếm quyền đầu / lookAt (30°–90°).
 *   3. Phân tầng độ trễ THINKING:
 *      - 0–0,5 s: tín hiệu "đã nghe" (nhìn người xem + khẽ gật/nghiêng đầu)
 *      - 0,5–2,0 s: rời mắt nhận thức (lên 55% / ngang 45%; 20°/28°)
 *      - >= 2,0 s: kích hoạt tư thế nghĩ (`thinking` / luân phiên `think_curious`)
 *   4. LISTENING: giao mắt ~80%, đưa mắt về <= 200 ms, rời mắt thân mật nhẹ (1,14 s / 7,21 s),
 *      gật nhỏ backchannel `nod_small` khi người nói ngừng >= 150 ms (cooldown >= 2,5 s),
 *      và yêu cầu chớp mắt cuối lượt (0,25–0,50 s) qua bộ chớp K212 (không bao giờ ghi trực tiếp
 *      kênh `blink`).
 *   5. SPEAKING: rời mắt giữ lượt đầu câu (73,1%, ~1,03 s), nhìn lại camera 500 ms khi mở câu mới
 *      sau khoảng nghỉ > 150 ms, giao mắt ~85% xen liếc đi 0,5–1,2 s (mỗi ~4,75 s), khóa giao
 *      mắt nhường lượt 2,4 s cuối câu (giữ 1,5 s sau khi dứt lời) + 1 chớp cuối câu qua K212.
 *   6. INTERRUPTED (barge-in): hủy ngay bộ đếm nghĩ & rời mắt, kéo mắt/đầu về người xem <= 200 ms.
 *   7. IDLE: tỉ lệ giao mắt ~20% (liếc ngoài 3–6 s, nhìn về 3–8 s theo xác suất 0,2) để tránh
 *      nhìn chằm chằm.
 *
 * Toàn bộ hằng số trích trực tiếp từ `test_runs/liva-dell_KA5_KE_HOACH.md` §2.1–§2.2
 * (Ghi chú 03 & Ghi chú 06, đã duyệt tại `DECISIONS.md#QD-UY-QUYEN-3D-1412` mục 6).
 */

import { smootherstep } from './avatarMotionSoftener';

export type ConversationalState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'interrupted';

export type GazeDirection = 'center' | 'up' | 'side_left' | 'side_right' | 'down';

export type ThinkingTier = 'none' | 'ack' | 'cognitive_aversion' | 'pose_clip';

export type ConversationalClipTrigger = 'nod_small' | 'thinking' | 'think_curious';

export interface ConversationalBehaviorUpdateInput {
  /** Clip VRMA đang chiếm quyền đầu/lookAt hoặc face tracking thật đang chạy. */
  clipOwnsHeadOrLookAt?: boolean;
  /** Góc quay đầu hiện tại của clip VRMA (độ) để tính hệ số nhường quyền smoothstep 30°–90°. */
  clipHeadAngleDeg?: number;
  /** Model có khả năng xoay mắt (xương mắt hoặc VRM lookAt applier). False → 100% đầu/cổ. */
  hasEyeGaze?: boolean;
  /** Thời lượng còn lại ước lượng của câu đang nói (giây), nếu biết trước. */
  remainingUtteranceS?: number;
}

export interface ConversationalBehaviorSample {
  state: ConversationalState;
  /** Góc mắt mục tiêu đã lọc mượt (độ), đã nhân tỉ lệ 60% mắt và hệ số nhường quyền clip. */
  eyeYawDeg: number;
  eyePitchDeg: number;
  /** Góc đầu/cổ bổ sung đã lọc mượt (radian), đã nhân tỉ lệ 40% đầu (hoặc 100% nếu không xoay mắt). */
  headYawRad: number;
  headPitchRad: number;
  headRollRad: number;
  /** Mức nhướng mày (`brow_surprised`) lúc vừa bắt đầu nghĩ. */
  browRaise: number;
  /** Quyền điều khiển hiện tại của lớp hội thoại [0..1] (0 = nhường hoàn toàn cho clip/face tracking). */
  authorityWeight: number;
  /** Điểm nhìn tổng chưa lọc (độ, pitch dương = lên), đã nhân quyền — để mắt nhảy trước đầu (avatarGaze). */
  gazeYawDeg: number;
  gazePitchDeg: number;
  /** True khi ở pha THINKING >= 2,0 s — báo engine bật clip tư thế nghĩ `lyra_thinking.vrma`. */
  thinkingPoseActive: boolean;
  /** Xung 1 khung yêu cầu phát clip rời rạc (`nod_small` hoặc `thinking` / `think_curious`). */
  triggeredClip: ConversationalClipTrigger | null;
  /** Xung 1 khung yêu cầu chớp mắt theo ngữ cảnh gửi vào bộ chớp K212 (giây trễ; null nếu không). */
  contextualBlinkDelayS: number | null;
  /** True nếu mục tiêu hiện tại đang giao mắt với người xem. */
  isEyeContact: boolean;
  /** Hướng nhìn mục tiêu hiện tại. */
  gazeDirection: GazeDirection;
  /** Tầng che độ trễ THINKING hiện tại. */
  thinkingTier: ThinkingTier;
}

export interface ConversationalBehaviorSnapshot {
  state: ConversationalState;
  thinkingTier: ThinkingTier;
  thinkingElapsedS: number;
  thinkingPoseActive: boolean;
  isEyeContact: boolean;
  gazeDirection: GazeDirection;
  authorityWeight: number;
  backchannelCooldownS: number;
  turnYieldLocked: boolean;
}

export interface ConversationalBehaviorController {
  setListening: (active: boolean) => void;
  setPending: (active: boolean) => void;
  setThinking: (active: boolean) => void;
  setSpeaking: (active: boolean) => void;
  onBargeIn: () => void;
  /** Gọi khi dò được khoảng ngừng lời của người dùng lúc đang nghe (ms). */
  notifyUserSpeechPause: (pauseDurationMs?: number) => boolean;
  /** Gọi khi có ranh giới câu mới sau khoảng nghỉ > 150 ms trong lúc Lyra nói. */
  notifySpeechSegmentBoundary: (pauseDurationMs?: number) => void;
  /** Gọi khi Lyra sắp/vừa kết thúc câu (`ai_spoken_response` / `onQueueDrained`) để khóa nhìn & chớp nhường lượt. */
  notifyTurnYield: () => void;
  /** Tiến máy trạng thái thêm `dtS` giây và trả về mẫu góc nhìn + tín hiệu clip/chớp cho khung hình. */
  update: (dtS: number, input?: ConversationalBehaviorUpdateInput) => ConversationalBehaviorSample;
  getState: () => ConversationalState;
  isActiveTurn: () => boolean;
  getSnapshot: () => ConversationalBehaviorSnapshot;
  reset: () => void;
}

export interface ConversationalBehaviorOptions {
  /** Bộ sinh số ngẫu nhiên `[0, 1)` (mặc định LCG tất định ổn định cho cả sản xuất lẫn kiểm thử). */
  rng?: () => number;
}

export const CONVERSATIONAL_BEHAVIOR_CONFIG = {
  /** §2.1 ChatVRM VRMLookAtSmoother.ts: mắt 60%, đầu/cổ 40%. */
  eyeShare: 0.6,
  headShare: 0.4,
  /** §2.1 Nhường quyền clip VRMA theo smoothstep khi clip xoay đầu 30°–90°. */
  clipYieldStartDeg: 30,
  clipYieldFullDeg: 90,
  /** Mắt đi trước (saccade 30–40 ms), đầu theo sau mượt. */
  eyeSmoothTauS: 0.04,
  headSmoothTauS: 0.14,
  /** Kéo mắt/đầu về người xem trong <= 200 ms khi bị ngắt lời (ngưỡng tối đa 250 ms). */
  interruptResetDurationS: 0.2,
  interruptFastTauS: 0.04,

  /** §2.2 IDLE — TalkingHead avatarIdleEyeContact = 0.2; đổi điểm nhìn mỗi 3–8 s. */
  idle: {
    eyeContactProbability: 0.2,
    initialContactHoldS: 1.8,
    avertMinS: 3.0,
    avertMaxS: 6.0,
    contactMinS: 3.0,
    contactMaxS: 8.0,
    maxSideDeg: 18,
    maxUpDeg: 10,
    maxDownDeg: 12,
  },

  /** §2.2 LISTENING — Stivers 2009, Argyle/Rossano 2012, Canales 2023, Andrist 2013/2014, Gratch 2006/2007, Nakano & Kitazawa 2010. */
  listening: {
    eyeContactRatio: 0.8,
    turnOpenTauS: 0.05,
    intimacyAvertMeanS: 1.14,
    intimacyAvertSdS: 0.27,
    intimacyIntervalMeanS: 7.21,
    intimacyIntervalSdS: 1.88,
    dirSideProb: 0.575,
    dirDownProb: 0.288,
    dirUpProb: 0.137,
    /** Biên độ đầu nhẹ x0.34 từ 28°/20°/22° → ngang ~9,5°, lên ~7°, xuống ~7,5°; cộng liếc vi mô vẫn dưới 12°. */
    headScale: 0.34,
    pauseMinDurationMs: 150,
    pausePhysiologicalFloorMs: 110,
    backchannelCooldownS: 2.5,
    endOfTurnBlinkMinDelayS: 0.25,
    endOfTurnBlinkMaxDelayS: 0.5,
  },

  /** §2.2 THINKING — Miller 1968, Maslych ACM CUI 2025, Gonzales IEEE TVCG 2025, Andrist IVA 2013 & HRI 2014. */
  thinking: {
    ackEndS: 0.5,
    poseClipThresholdS: 2.0,
    cognitiveAvertMeanS: 3.54,
    cognitiveAvertSdS: 1.26,
    /** Nghĩ thì nhìn lên hoặc sang bên; nhìn xuống dễ đọc nhầm là buồn. */
    dirUpProb: 0.55,
    dirSideProb: 0.45,
    dirDownProb: 0,
    maxUpDeg: 20,
    maxSideDeg: 28,
    maxDownDeg: 22,
    /** Khẽ gật đầu xác nhận "đã nghe" trong 0–0,5 s. */
    ackHeadPitchRad: 0.055,
    /** Dấu hiệu ngay lúc bắt đầu nghĩ: liếc lên chếch, đầu nghiêng khẽ (giữ tới khi tay vào dáng), mày nhướng. */
    earlyGazeYawDeg: 14,
    earlyGazePitchDeg: 19,
    headRollRad: 0.102,
    browRaise: 0.3,
  },

  /** §2.2 SPEAKING — Andrist IVA 2013, Kendon 1967, HeadAudio README, TalkingHead, Canales 2023. */
  speaking: {
    eyeContactRatio: 0.85,
    turnHoldAvertProb: 0.731,
    turnHoldDurationS: 1.03,
    newSentencePauseThresholdMs: 150,
    newSentenceCameraLookS: 0.5,
    /** Liếc đi 0,5–1,2 s rồi quay lại. */
    intimacyAvertMeanS: 0.85,
    intimacyAvertSdS: 0.2,
    intimacyIntervalMeanS: 4.75,
    intimacyIntervalSdS: 1.39,
    dirSideProb: 0.575,
    dirDownProb: 0.288,
    dirUpProb: 0.137,
    endOfTurnNoAvertWindowS: 2.4,
    turnYieldHoldS: 1.5,
    endOfTurnBlinkDelayS: 0.08,
  },
} as const;

const DEG2RAD = Math.PI / 180;

function finiteOr(value: number | undefined | null, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

function expLerp(current: number, target: number, dtS: number, tauS: number): number {
  if (dtS <= 0) return current;
  if (tauS <= 1e-5) return target;
  const alpha = 1 - Math.exp(-dtS / tauS);
  return current + (target - current) * alpha;
}

function createDefaultRng(): () => number {
  let seed = 0x51a7c3d1;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** Lấy mẫu xấp xỉ phân phối chuẩn có kẹp biên an toàn (tránh đuôi cực trị hoặc âm). */
function sampleGaussianClamped(
  rng: () => number,
  mean: number,
  sd: number,
  minVal: number,
  maxVal: number,
): number {
  // Irwin-Hall bậc 3: trung bình 0, độ lệch chuẩn 0.5 → nhân 2 ra SD = 1, không cần log(0).
  const z = (rng() + rng() + rng() - 1.5) * 2;
  return clamp(mean + z * sd, minVal, maxVal);
}

function sampleUniform(rng: () => number, minVal: number, maxVal: number): number {
  return minVal + clamp(rng(), 0, 1) * (maxVal - minVal);
}

interface GazeTargetDeg {
  yawDeg: number;
  pitchDeg: number;
  direction: GazeDirection;
}

function pickDirectionalAversion(
  rng: () => number,
  probs: { up: number; side: number; down: number },
  bounds: { maxUpDeg: number; maxSideDeg: number; maxDownDeg: number },
  scale: number,
): GazeTargetDeg {
  const u = clamp(rng(), 0, 0.999999);
  const sideSign = rng() < 0.5 ? -1 : 1;
  if (u < probs.up) {
    // Rời mắt lên trên (kèm lệch ngang nhẹ để tự nhiên, không đảo ngược tròng)
    return {
      yawDeg: sideSign * bounds.maxSideDeg * 0.25 * scale,
      pitchDeg: bounds.maxUpDeg * sampleUniform(rng, 0.72, 1.0) * scale,
      direction: 'up',
    };
  }
  if (u < probs.up + probs.side) {
    return {
      yawDeg: sideSign * bounds.maxSideDeg * sampleUniform(rng, 0.72, 1.0) * scale,
      pitchDeg: sampleUniform(rng, -0.15, 0.2) * bounds.maxUpDeg * scale,
      direction: sideSign < 0 ? 'side_left' : 'side_right',
    };
  }
  return {
    yawDeg: sideSign * bounds.maxSideDeg * 0.22 * scale,
    pitchDeg: -bounds.maxDownDeg * sampleUniform(rng, 0.72, 1.0) * scale,
    direction: 'down',
  };
}

/**
 * Tạo máy trạng thái hành vi hội thoại `ConversationalBehaviorController` (KA5 Bước 2 / K241).
 */
export function createConversationalBehaviorController(
  options: ConversationalBehaviorOptions = {},
): ConversationalBehaviorController {
  const rng = options.rng ?? createDefaultRng();

  let listeningFlag = false;
  let thinkingFlag = false;
  let pendingFlag = false;
  let speakingFlag = false;

  let activeState: ConversationalState = 'idle';
  let interruptedTimer = 0;
  let turnYieldHoldTimer = 0;
  let turnYieldLocked = false;
  let newSentenceLookTimer = 0;

  let thinkingElapsedS = 0;
  let thinkingPoseActive = false;
  let thinkingLongTurnCount = 0;
  let thinkingCognitiveTriggered = false;
  let thinkingSide = 1;
  let smoothedBrowRaise = 0;

  let backchannelCooldownS = 0;

  // Trạng thái chu kỳ giao mắt / rời mắt hiện tại
  let gazeTarget: GazeTargetDeg = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
  let isEyeContact = true;
  let gazePhaseTimerS: number = CONVERSATIONAL_BEHAVIOR_CONFIG.idle.initialContactHoldS;

  // Các xung 1 khung phát ra cho engine ở lần `update()` kế tiếp
  let pendingClip: ConversationalClipTrigger | null = null;
  let pendingBlinkDelayS: number | null = null;

  // Góc mắt / đầu đã lọc mượt
  let smoothedEyeYawDeg = 0;
  let smoothedEyePitchDeg = 0;
  let smoothedHeadYawRad = 0;
  let smoothedHeadPitchRad = 0;
  let smoothedHeadRollRad = 0;
  let smoothedAuthority = 1;

  function computeTargetState(): ConversationalState {
    if (interruptedTimer > 0) return 'interrupted';
    if (speakingFlag) return 'speaking';
    if (thinkingFlag) return 'thinking';
    if (listeningFlag) return 'listening';
    return 'idle';
  }

  function setCenterGaze(durationS: number): void {
    isEyeContact = true;
    gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
    gazePhaseTimerS = Math.max(0.1, durationS);
  }

  function enterIdle(fromState: ConversationalState): void {
    thinkingElapsedS = 0;
    thinkingPoseActive = false;
    thinkingCognitiveTriggered = false;
    newSentenceLookTimer = 0;
    if (turnYieldHoldTimer > 0) {
      // Sau khi nhường lượt cuối câu, giữ giao mắt ngắn 1,2–2,0 s rồi mới hạ về 20% idle
      setCenterGaze(turnYieldHoldTimer);
      return;
    }
    if (fromState === 'listening') {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.listening;
      pendingBlinkDelayS = sampleUniform(
        rng,
        cfg.endOfTurnBlinkMinDelayS,
        cfg.endOfTurnBlinkMaxDelayS,
      );
    }
    scheduleNextIdlePhase(false);
  }

  function scheduleNextIdlePhase(fromContact: boolean): void {
    const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.idle;
    // Bảo đảm tổng tỉ lệ thời gian giao mắt trung bình trong IDLE ≈ 20% (0,2):
    // với thời lượng contact TB 6,5 s (3–10 s) và avert TB 3,5 s (2–5 s), sau mỗi lần
    // nhìn thẳng luôn chuyển sang rời mắt; sau mỗi lần rời mắt chỉ quay lại nhìn thẳng
    // với xác suất q = (p * T_a) / ((1 - p) * T_c) ≈ 0,1346 → 6,5 / (6,5 + 3,5/q) = 20,0%.
    const meanContactS = (cfg.contactMinS + cfg.contactMaxS) * 0.5;
    const meanAvertS = (cfg.avertMinS + cfg.avertMaxS) * 0.5;
    const p = cfg.eyeContactProbability;
    const contactFromAvertProb = (p * meanAvertS) / ((1 - p) * meanContactS);
    const pickContact = !fromContact && rng() < contactFromAvertProb;
    if (pickContact) {
      setCenterGaze(sampleUniform(rng, cfg.contactMinS, cfg.contactMaxS));
    } else {
      isEyeContact = false;
      gazeTarget = pickDirectionalAversion(
        rng,
        { up: 0.2, side: 0.55, down: 0.25 },
        {
          maxUpDeg: cfg.maxUpDeg,
          maxSideDeg: cfg.maxSideDeg,
          maxDownDeg: cfg.maxDownDeg,
        },
        1.0,
      );
      gazePhaseTimerS = sampleUniform(rng, cfg.avertMinS, cfg.avertMaxS);
    }
  }

  function enterListening(): void {
    thinkingElapsedS = 0;
    thinkingPoseActive = false;
    thinkingCognitiveTriggered = false;
    turnYieldLocked = false;
    turnYieldHoldTimer = 0;
    newSentenceLookTimer = 0;

    // §2.2 Phản ứng mở lượt: đưa mắt về người xem ngay (<= 200 ms) rồi hẹn rời mắt thân mật
    const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.listening;
    const nextInterval = sampleGaussianClamped(
      rng,
      cfg.intimacyIntervalMeanS,
      cfg.intimacyIntervalSdS,
      2.5,
      12.0,
    );
    setCenterGaze(nextInterval);
  }

  function enterThinking(fromState: ConversationalState): void {
    thinkingElapsedS = 0;
    thinkingPoseActive = false;
    thinkingCognitiveTriggered = false;
    turnYieldLocked = false;
    turnYieldHoldTimer = 0;
    newSentenceLookTimer = 0;

    // Người dùng vừa dứt lời chuyển sang chờ LLM → chớp phản hồi cuối lượt (Nakano & Kitazawa 2010)
    if (fromState === 'listening') {
      const lCfg = CONVERSATIONAL_BEHAVIOR_CONFIG.listening;
      pendingBlinkDelayS = sampleUniform(
        rng,
        lCfg.endOfTurnBlinkMinDelayS,
        lCfg.endOfTurnBlinkMaxDelayS,
      );
    }
    // Tầng 1 (0–0,5 s): liếc lên chếch ngay, để thấy đã bắt đầu nghĩ trước khi tay đưa lên.
    const tCfg = CONVERSATIONAL_BEHAVIOR_CONFIG.thinking;
    thinkingSide = -thinkingSide;
    isEyeContact = false;
    gazeTarget = { yawDeg: thinkingSide * tCfg.earlyGazeYawDeg, pitchDeg: tCfg.earlyGazePitchDeg, direction: 'up' };
    gazePhaseTimerS = tCfg.ackEndS;
  }

  function enterSpeaking(): void {
    thinkingElapsedS = 0;
    thinkingPoseActive = false;
    thinkingCognitiveTriggered = false;
    turnYieldLocked = false;
    turnYieldHoldTimer = 0;
    newSentenceLookTimer = 0;

    const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking;
    // §2.2 Rời mắt giữ lượt lúc mở lời: 73,1% lượt, giữ ~1,03 s trước khi quay về người xem
    if (rng() < cfg.turnHoldAvertProb) {
      isEyeContact = false;
      gazeTarget = pickDirectionalAversion(
        rng,
        { up: cfg.dirUpProb, side: cfg.dirSideProb, down: cfg.dirDownProb },
        {
          maxUpDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxUpDeg,
          maxSideDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxSideDeg,
          maxDownDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxDownDeg,
        },
        0.75,
      );
      gazePhaseTimerS = cfg.turnHoldDurationS;
    } else {
      const nextInterval = sampleGaussianClamped(
        rng,
        cfg.intimacyIntervalMeanS,
        cfg.intimacyIntervalSdS,
        1.8,
        8.5,
      );
      setCenterGaze(nextInterval);
    }
  }

  function enterInterrupted(): void {
    thinkingElapsedS = 0;
    thinkingPoseActive = false;
    thinkingCognitiveTriggered = false;
    turnYieldLocked = false;
    turnYieldHoldTimer = 0;
    newSentenceLookTimer = 0;
    pendingClip = null;
    setCenterGaze(CONVERSATIONAL_BEHAVIOR_CONFIG.interruptResetDurationS);
  }

  function syncStateTransition(): void {
    const next = computeTargetState();
    if (next === activeState) return;
    const prev = activeState;
    activeState = next;
    switch (next) {
      case 'interrupted':
        enterInterrupted();
        break;
      case 'speaking':
        enterSpeaking();
        break;
      case 'thinking':
        enterThinking(prev);
        break;
      case 'listening':
        enterListening();
        break;
      case 'idle':
        enterIdle(prev);
        break;
    }
  }

  function stepStateMachine(dtS: number, remainingUtteranceS?: number): void {
    if (backchannelCooldownS > 0) {
      backchannelCooldownS = Math.max(0, backchannelCooldownS - dtS);
    }
    if (interruptedTimer > 0) {
      interruptedTimer = Math.max(0, interruptedTimer - dtS);
      if (interruptedTimer === 0) {
        syncStateTransition();
      }
    }
    if (turnYieldHoldTimer > 0) {
      turnYieldHoldTimer = Math.max(0, turnYieldHoldTimer - dtS);
    }
    if (newSentenceLookTimer > 0) {
      newSentenceLookTimer = Math.max(0, newSentenceLookTimer - dtS);
    }

    if (activeState === 'interrupted') {
      isEyeContact = true;
      gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
      return;
    }

    if (pendingFlag && (activeState === 'idle' || activeState === 'listening')) {
      setCenterGaze(1);
      return;
    }

    if (activeState === 'thinking') {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.thinking;
      thinkingElapsedS += dtS;

      // Tầng 2 (0,5–2,0 s): rời mắt nhận thức
      if (thinkingElapsedS >= cfg.ackEndS && !thinkingCognitiveTriggered) {
        thinkingCognitiveTriggered = true;
        isEyeContact = false;
        gazeTarget = pickDirectionalAversion(
          rng,
          { up: cfg.dirUpProb, side: cfg.dirSideProb, down: cfg.dirDownProb },
          {
            maxUpDeg: cfg.maxUpDeg,
            maxSideDeg: cfg.maxSideDeg,
            maxDownDeg: cfg.maxDownDeg,
          },
          1.0,
        );
        // Cùng phía với cái liếc đầu, mắt không quét ngang qua mặt người xem.
        const yawDeg = thinkingSide * Math.abs(gazeTarget.yawDeg);
        const sideways = gazeTarget.direction === 'side_left' || gazeTarget.direction === 'side_right';
        gazeTarget = {
          yawDeg,
          pitchDeg: gazeTarget.pitchDeg,
          direction: sideways ? (yawDeg < 0 ? 'side_left' : 'side_right') : gazeTarget.direction,
        };
        gazePhaseTimerS = sampleGaussianClamped(
          rng,
          cfg.cognitiveAvertMeanS,
          cfg.cognitiveAvertSdS,
          1.5,
          6.0,
        );
      }

      // Tầng 3 (>= 2,0 s): bật clip tư thế nghĩ (luân phiên `thinking` / `think_curious`)
      if (thinkingElapsedS >= cfg.poseClipThresholdS && !thinkingPoseActive) {
        thinkingPoseActive = true;
        const trigger: ConversationalClipTrigger =
          thinkingLongTurnCount % 2 === 1 ? 'think_curious' : 'thinking';
        thinkingLongTurnCount += 1;
        pendingClip = trigger;
      }

      // Luân chuyển nhẹ nếu đợt nghĩ kéo dài quá thời lượng 1 lần rời mắt nhận thức
      if (thinkingCognitiveTriggered) {
        gazePhaseTimerS -= dtS;
        if (gazePhaseTimerS <= 0) {
          if (isEyeContact) {
            isEyeContact = false;
            gazeTarget = pickDirectionalAversion(
              rng,
              { up: cfg.dirUpProb, side: cfg.dirSideProb, down: cfg.dirDownProb },
              {
                maxUpDeg: cfg.maxUpDeg,
                maxSideDeg: cfg.maxSideDeg,
                maxDownDeg: cfg.maxDownDeg,
              },
              1.0,
            );
            gazePhaseTimerS = sampleGaussianClamped(
              rng,
              cfg.cognitiveAvertMeanS,
              cfg.cognitiveAvertSdS,
              1.5,
              6.0,
            );
          } else {
            // Liếc nhanh về người xem ~0,9 s rồi lại suy nghĩ
            setCenterGaze(0.9);
          }
        }
      }
      return;
    }

    if (activeState === 'listening') {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.listening;
      gazePhaseTimerS -= dtS;
      if (gazePhaseTimerS <= 0) {
        if (isEyeContact) {
          isEyeContact = false;
          gazeTarget = pickDirectionalAversion(
            rng,
            { up: cfg.dirUpProb, side: cfg.dirSideProb, down: cfg.dirDownProb },
            {
              maxUpDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxUpDeg,
              maxSideDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxSideDeg,
              maxDownDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxDownDeg,
            },
            cfg.headScale,
          );
          gazePhaseTimerS = sampleGaussianClamped(
            rng,
            cfg.intimacyAvertMeanS,
            cfg.intimacyAvertSdS,
            0.55,
            1.8,
          );
        } else {
          const nextContact = sampleGaussianClamped(
            rng,
            cfg.intimacyIntervalMeanS,
            cfg.intimacyIntervalSdS,
            3.0,
            11.5,
          );
          setCenterGaze(nextContact);
        }
      }
      return;
    }

    if (activeState === 'speaking') {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking;
      const inEndWindow =
        typeof remainingUtteranceS === 'number' &&
        Number.isFinite(remainingUtteranceS) &&
        remainingUtteranceS >= 0 &&
        remainingUtteranceS <= cfg.endOfTurnNoAvertWindowS;

      if (turnYieldLocked || inEndWindow || newSentenceLookTimer > 0) {
        isEyeContact = true;
        gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
        return;
      }

      gazePhaseTimerS -= dtS;
      if (gazePhaseTimerS <= 0) {
        if (isEyeContact) {
          isEyeContact = false;
          gazeTarget = pickDirectionalAversion(
            rng,
            { up: cfg.dirUpProb, side: cfg.dirSideProb, down: cfg.dirDownProb },
            {
              maxUpDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxUpDeg,
              maxSideDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxSideDeg,
              maxDownDeg: CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.maxDownDeg,
            },
            0.75,
          );
          gazePhaseTimerS = sampleGaussianClamped(
            rng,
            cfg.intimacyAvertMeanS,
            cfg.intimacyAvertSdS,
            0.5,
            1.2,
          );
        } else {
          const nextContact = sampleGaussianClamped(
            rng,
            cfg.intimacyIntervalMeanS,
            cfg.intimacyIntervalSdS,
            2.0,
            8.0,
          );
          setCenterGaze(nextContact);
        }
      }
      return;
    }

    // IDLE
    if (turnYieldHoldTimer > 0) {
      isEyeContact = true;
      gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
      return;
    }
    gazePhaseTimerS -= dtS;
    if (gazePhaseTimerS <= 0) {
      scheduleNextIdlePhase(isEyeContact);
    }
  }

  function currentThinkingTier(): ThinkingTier {
    if (activeState !== 'thinking') return 'none';
    if (thinkingPoseActive || thinkingElapsedS >= CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.poseClipThresholdS) {
      return 'pose_clip';
    }
    if (thinkingElapsedS >= CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.ackEndS) {
      return 'cognitive_aversion';
    }
    return 'ack';
  }

  return {
    setListening(active: boolean) {
      const next = Boolean(active);
      if (listeningFlag === next) return;
      listeningFlag = next;
      syncStateTransition();
    },

    /** Đang chờ người dùng xác nhận: không liếc đi, nhìn thẳng người dùng. */
    setPending(active: boolean) {
      pendingFlag = Boolean(active);
    },

    setThinking(active: boolean) {
      const next = Boolean(active);
      if (thinkingFlag === next) return;
      thinkingFlag = next;
      if (!next) {
        thinkingElapsedS = 0;
        thinkingPoseActive = false;
        thinkingCognitiveTriggered = false;
      }
      syncStateTransition();
    },

    setSpeaking(active: boolean) {
      const next = Boolean(active);
      if (speakingFlag === next) return;
      speakingFlag = next;
      if (!next && activeState === 'speaking') {
        // Khi kết thúc lượt nói, giữ ánh nhìn nhường lượt ngắn 1,5 s (trong dải 1,2–2,0 s)
        turnYieldHoldTimer = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking.turnYieldHoldS;
        if (!turnYieldLocked) {
          pendingBlinkDelayS = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking.endOfTurnBlinkDelayS;
        }
        turnYieldLocked = false;
      }
      syncStateTransition();
    },

    onBargeIn() {
      thinkingFlag = false;
      speakingFlag = false;
      interruptedTimer = CONVERSATIONAL_BEHAVIOR_CONFIG.interruptResetDurationS;
      syncStateTransition();
      // Kéo thẳng trạng thái mục tiêu về người xem ngay lập tức
      enterInterrupted();
    },

    notifyUserSpeechPause(pauseDurationMs = CONVERSATIONAL_BEHAVIOR_CONFIG.listening.pauseMinDurationMs): boolean {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.listening;
      const safeMs = finiteOr(pauseDurationMs, 0);
      if (activeState !== 'listening') return false;
      if (safeMs < cfg.pauseMinDurationMs || safeMs < cfg.pausePhysiologicalFloorMs) return false;
      if (backchannelCooldownS > 0) return false;
      backchannelCooldownS = cfg.backchannelCooldownS;
      pendingClip = 'nod_small';
      return true;
    },

    notifySpeechSegmentBoundary(pauseDurationMs = 200) {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking;
      if (activeState !== 'speaking') return;
      if (finiteOr(pauseDurationMs, 0) > cfg.newSentencePauseThresholdMs) {
        newSentenceLookTimer = cfg.newSentenceCameraLookS;
        isEyeContact = true;
        gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
      }
    },

    notifyTurnYield() {
      const cfg = CONVERSATIONAL_BEHAVIOR_CONFIG.speaking;
      turnYieldLocked = true;
      turnYieldHoldTimer = cfg.turnYieldHoldS;
      isEyeContact = true;
      gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
      pendingBlinkDelayS = cfg.endOfTurnBlinkDelayS;
    },

    update(dtS: number, input: ConversationalBehaviorUpdateInput = {}): ConversationalBehaviorSample {
      const safeDt = Math.max(0, Math.min(finiteOr(dtS, 0), 0.25));
      stepStateMachine(safeDt, input.remainingUtteranceS);

      // §2.1 Nhường quyền mượt theo smoothstep khi clip VRMA chiếm đầu/lookAt hoặc xoay đầu 30°–90°
      let targetAuthority = 1;
      if (input.clipOwnsHeadOrLookAt) {
        targetAuthority = 0;
      } else if (typeof input.clipHeadAngleDeg === 'number' && Number.isFinite(input.clipHeadAngleDeg)) {
        const startDeg = CONVERSATIONAL_BEHAVIOR_CONFIG.clipYieldStartDeg;
        const fullDeg = CONVERSATIONAL_BEHAVIOR_CONFIG.clipYieldFullDeg;
        const yieldRatio = smootherstep((Math.abs(input.clipHeadAngleDeg) - startDeg) / (fullDeg - startDeg));
        targetAuthority = 1 - yieldRatio;
      }
      smoothedAuthority = expLerp(smoothedAuthority, targetAuthority, safeDt, 0.08);
      if (Math.abs(smoothedAuthority - targetAuthority) < 1e-4) {
        smoothedAuthority = targetAuthority;
      }

      const hasEyeGaze = input.hasEyeGaze !== false;
      const eyeShare = hasEyeGaze ? CONVERSATIONAL_BEHAVIOR_CONFIG.eyeShare : 0;
      const headShare = hasEyeGaze ? CONVERSATIONAL_BEHAVIOR_CONFIG.headShare : 1;

      const desiredEyeYawDeg = gazeTarget.yawDeg * eyeShare * smoothedAuthority;
      const desiredEyePitchDeg = gazeTarget.pitchDeg * eyeShare * smoothedAuthority;

      // Đầu/cổ: 40% góc nhìn (hoặc 100% khi model không xoay mắt) + khẽ gật/nghiêng xác nhận "đã nghe" ở tầng 1 THINKING
      const tier = currentThinkingTier();
      const desiredHeadYawRad = gazeTarget.yawDeg * headShare * DEG2RAD * smoothedAuthority;
      // Tầng 1 chỉ mắt liếc lên, đầu vẫn khẽ gật; từ tầng 2 đầu mới ngẩng theo.
      const headFollowsPitch = tier === 'ack' && hasEyeGaze ? 0 : 1;
      const desiredHeadPitchRad =
        (-gazeTarget.pitchDeg * headShare * headFollowsPitch * DEG2RAD +
          (tier === 'ack' ? CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.ackHeadPitchRad : 0)) *
        smoothedAuthority;
      const early = tier === 'ack' || tier === 'cognitive_aversion';
      const desiredHeadRollRad =
        (early ? thinkingSide * CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.headRollRad : 0) *
        smoothedAuthority;
      // Mày nhướng nhanh, hạ chậm để nối vào mày của clip nghĩ.
      const browGoal = early ? CONVERSATIONAL_BEHAVIOR_CONFIG.thinking.browRaise : 0;
      smoothedBrowRaise = expLerp(smoothedBrowRaise, browGoal, safeDt, early ? 0.08 : 0.4);

      const eyeTau =
        activeState === 'interrupted'
          ? CONVERSATIONAL_BEHAVIOR_CONFIG.interruptFastTauS
          : activeState === 'listening' && isEyeContact
            ? CONVERSATIONAL_BEHAVIOR_CONFIG.listening.turnOpenTauS
            : CONVERSATIONAL_BEHAVIOR_CONFIG.eyeSmoothTauS;
      const headTau =
        activeState === 'interrupted'
          ? CONVERSATIONAL_BEHAVIOR_CONFIG.interruptFastTauS
          : CONVERSATIONAL_BEHAVIOR_CONFIG.headSmoothTauS;

      smoothedEyeYawDeg = expLerp(smoothedEyeYawDeg, desiredEyeYawDeg, safeDt, eyeTau);
      smoothedEyePitchDeg = expLerp(smoothedEyePitchDeg, desiredEyePitchDeg, safeDt, eyeTau);
      smoothedHeadYawRad = expLerp(smoothedHeadYawRad, desiredHeadYawRad, safeDt, headTau);
      smoothedHeadPitchRad = expLerp(smoothedHeadPitchRad, desiredHeadPitchRad, safeDt, headTau);
      smoothedHeadRollRad = expLerp(smoothedHeadRollRad, desiredHeadRollRad, safeDt, headTau);

      const triggeredClip = pendingClip;
      pendingClip = null;
      const contextualBlinkDelayS = pendingBlinkDelayS;
      pendingBlinkDelayS = null;

      return {
        state: activeState,
        eyeYawDeg: smoothedEyeYawDeg,
        eyePitchDeg: smoothedEyePitchDeg,
        headYawRad: smoothedHeadYawRad,
        headPitchRad: smoothedHeadPitchRad,
        headRollRad: smoothedHeadRollRad,
        browRaise: smoothedBrowRaise,
        authorityWeight: smoothedAuthority,
        gazeYawDeg: gazeTarget.yawDeg * smoothedAuthority,
        gazePitchDeg: gazeTarget.pitchDeg * smoothedAuthority,
        thinkingPoseActive,
        triggeredClip,
        contextualBlinkDelayS,
        isEyeContact,
        gazeDirection: gazeTarget.direction,
        thinkingTier: tier,
      };
    },

    getState: () => activeState,
    isActiveTurn: () => activeState !== 'idle' || turnYieldHoldTimer > 0,

    getSnapshot: () => ({
      state: activeState,
      thinkingTier: currentThinkingTier(),
      thinkingElapsedS,
      thinkingPoseActive,
      isEyeContact,
      gazeDirection: gazeTarget.direction,
      authorityWeight: smoothedAuthority,
      backchannelCooldownS,
      turnYieldLocked,
    }),

    reset() {
      listeningFlag = false;
      pendingFlag = false;
      thinkingFlag = false;
      speakingFlag = false;
      activeState = 'idle';
      interruptedTimer = 0;
      turnYieldHoldTimer = 0;
      turnYieldLocked = false;
      newSentenceLookTimer = 0;
      thinkingElapsedS = 0;
      thinkingPoseActive = false;
      thinkingLongTurnCount = 0;
      thinkingCognitiveTriggered = false;
      backchannelCooldownS = 0;
      gazeTarget = { yawDeg: 0, pitchDeg: 0, direction: 'center' };
      isEyeContact = true;
      gazePhaseTimerS = CONVERSATIONAL_BEHAVIOR_CONFIG.idle.initialContactHoldS;
      pendingClip = null;
      pendingBlinkDelayS = null;
      smoothedEyeYawDeg = 0;
      smoothedEyePitchDeg = 0;
      smoothedHeadYawRad = 0;
      smoothedHeadPitchRad = 0;
      smoothedHeadRollRad = 0;
      smoothedBrowRaise = 0;
      smoothedAuthority = 1;
    },
  };
}

// ═══════════════════════════════════════════════════════
//  Bộ dò khoảng ngừng lời nhẹ trên PCM16 / RMS (Backchannel)
// ═══════════════════════════════════════════════════════

export interface SpeechPauseDetectorOptions {
  /** Ngưỡng RMS chuẩn hoá [0..1] để coi là đang nói (mặc định 0,035). */
  speechThreshold?: number;
  /** Ngưỡng RMS chuẩn hoá [0..1] để coi là ngừng lời (mặc định 0,018). */
  silenceThreshold?: number;
  /** Thời lượng nói tối thiểu trước đó để tránh nhiễu lách tách kích gật nhầm (ms, mặc định 250 ms). */
  minSpeechMs?: number;
  /** Thời lượng khoảng ngừng tối thiểu để phát sự kiện ngừng lời (ms, mặc định 150 ms theo §2.2). */
  minPauseMs?: number;
}

export interface SpeechPauseDetectionResult {
  pauseDetected: boolean;
  pauseDurationMs: number;
  rms: number;
}

export interface SpeechPauseDetector {
  feedPcm16: (samples: ArrayLike<number>, timestampMs: number) => SpeechPauseDetectionResult;
  feedRms: (rms: number, timestampMs: number) => SpeechPauseDetectionResult;
  reset: () => void;
}

export function computePcm16NormalizedRms(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (len <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = samples[i];
    if (!Number.isFinite(v)) continue;
    const norm = v / 32768;
    sumSq += norm * norm;
  }
  return Math.min(1, Math.sqrt(sumSq / len));
}

/**
 * Bộ dò khoảng ngừng lời nhẹ (0 DOM, chạy trực tiếp trên luồng `onSamples` 16 kHz của Cốc
 * hoặc năng lượng mic Desktop) để kích `nod_small` backchannel khi người nói ngừng >= 150 ms.
 */
export function createSpeechPauseDetector(
  options: SpeechPauseDetectorOptions = {},
): SpeechPauseDetector {
  const speechThreshold = Math.max(0.005, finiteOr(options.speechThreshold, 0.035));
  const silenceThreshold = Math.max(0.001, Math.min(speechThreshold * 0.85, finiteOr(options.silenceThreshold, 0.018)));
  const minSpeechMs = Math.max(50, finiteOr(options.minSpeechMs, 250));
  const minPauseMs = Math.max(
    CONVERSATIONAL_BEHAVIOR_CONFIG.listening.pausePhysiologicalFloorMs,
    finiteOr(options.minPauseMs, CONVERSATIONAL_BEHAVIOR_CONFIG.listening.pauseMinDurationMs),
  );

  let speechStartMs: number | null = null;
  let speechQualified = false;
  let silenceStartMs: number | null = null;
  let emittedForCurrentPause = false;

  function feedRms(rawRms: number, timestampMs: number): SpeechPauseDetectionResult {
    const rms = clamp(finiteOr(rawRms, 0), 0, 1);
    const ts = finiteOr(timestampMs, 0);

    if (rms >= speechThreshold) {
      if (speechStartMs === null) speechStartMs = ts;
      if (ts - speechStartMs >= minSpeechMs) {
        speechQualified = true;
      }
      silenceStartMs = null;
      emittedForCurrentPause = false;
      return { pauseDetected: false, pauseDurationMs: 0, rms };
    }

    if (rms <= silenceThreshold && speechQualified) {
      if (silenceStartMs === null) {
        silenceStartMs = ts;
        return { pauseDetected: false, pauseDurationMs: 0, rms };
      }
      const pauseDurationMs = Math.max(0, ts - silenceStartMs);
      if (!emittedForCurrentPause && pauseDurationMs >= minPauseMs) {
        emittedForCurrentPause = true;
        speechStartMs = null;
        speechQualified = false;
        return { pauseDetected: true, pauseDurationMs, rms };
      }
      return { pauseDetected: false, pauseDurationMs, rms };
    }

    return { pauseDetected: false, pauseDurationMs: 0, rms };
  }

  return {
    feedPcm16(samples, timestampMs) {
      return feedRms(computePcm16NormalizedRms(samples), timestampMs);
    },
    feedRms,
    reset() {
      speechStartMs = null;
      speechQualified = false;
      silenceStartMs = null;
      emittedForCurrentPause = false;
    },
  };
}
