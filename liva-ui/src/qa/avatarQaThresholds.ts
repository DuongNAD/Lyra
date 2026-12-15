/**
 * avatarQaThresholds.ts — Bảng ngưỡng có trích nguồn & lược đồ báo cáo KA22
 * =========================================================================
 * Định nghĩa toàn bộ ngưỡng ĐỎ (`fail`) / VÀNG (`warn`) cho 8 mục kiểm bằng số ở 30 Hz,
 * kèm nguồn y học / giải phẫu / đặc tả kỹ thuật cho từng mục, và kiểu dữ liệu JSON chung
 * (có khe mở rộng `visualChecks` để KA23 và KA20 gộp vào chung một trang báo cáo).
 *
 * Thuần TypeScript — không phụ thuộc DOM/Node fs/console.
 */

export type QaStatus = 'pass' | 'warn' | 'fail' | 'skip';

export type QaCheckId =
  | 'nan_inf_bounds'
  | 'joint_limits'
  | 'self_penetration'
  | 'foot_contact_skate'
  | 'jitter_transition'
  | 'spring_bones'
  | 'face_lip_blink_lookat'
  | 'coverage_loop';

export const QA_CHECK_IDS: readonly QaCheckId[] = Object.freeze([
  'nan_inf_bounds',
  'joint_limits',
  'self_penetration',
  'foot_contact_skate',
  'jitter_transition',
  'spring_bones',
  'face_lip_blink_lookat',
  'coverage_loop',
]);

export interface QaCheckDefinition {
  readonly id: QaCheckId;
  readonly label: string;
  readonly shortLabel: string;
  readonly source: string;
}

export const QA_CHECK_DEFINITIONS: Readonly<Record<QaCheckId, QaCheckDefinition>> = Object.freeze({
  nan_inf_bounds: Object.freeze({
    id: 'nan_inf_bounds',
    label: '1. Số hỏng & khung bao',
    shortLabel: 'Số hỏng',
    source: 'IEEE 754 finiteness + VRM 1.0 normalized skeleton workspace',
  }),
  joint_limits: Object.freeze({
    id: 'joint_limits',
    label: '2. Giới hạn khớp giải phẫu',
    shortLabel: 'Khớp',
    source:
      'AAOS Joint Motion: Method of Measuring and Recording (1965); Norkin & White, Measurement of Joint Motion (5th ed.)',
  }),
  self_penetration: Object.freeze({
    id: 'self_penetration',
    label: '3. Xuyên thân (viên nang)',
    shortLabel: 'Xuyên thân',
    source: 'Anthropometric capsule clearance model (NASA-STD-3000 / Winter 2009 segment radii)',
  }),
  foot_contact_skate: Object.freeze({
    id: 'foot_contact_skate',
    label: '4. Chân chạm sàn & trượt',
    shortLabel: 'Chân',
    source: 'KA22 spec (≤ 2 cm sàn ở clip đứng) & K221/U33 foot-plant sliding threshold',
  }),
  jitter_transition: Object.freeze({
    id: 'jitter_transition',
    label: '5. Rung tần cao & nhảy chuyển clip',
    shortLabel: 'Rung/Nhảy',
    source: 'PR #274 OpenSimplex head-jitter regression + K210 C² smootherstep crossfade continuity',
  }),
  spring_bones: Object.freeze({
    id: 'spring_bones',
    label: '6. Lò xo tóc & váy',
    shortLabel: 'Lò xo',
    source: 'VRMC_springBone-1.0 specification & K211 1/60 s fixed-step invariant',
  }),
  face_lip_blink_lookat: Object.freeze({
    id: 'face_lip_blink_lookat',
    label: '7. Mặt: miệng, mí chớp & lookAt',
    shortLabel: 'Mặt',
    source: 'K212/K218 BlinkReopenTracker (≥0.70 / ≤0.05 / <800 ms) + KM4/KA13 mouth sum cap + VRMC_vrm lookAt',
  }),
  coverage_loop: Object.freeze({
    id: 'coverage_loop',
    label: '8. Phủ clip, xương & khớp lặp',
    shortLabel: 'Phủ/Lặp',
    source: 'VRM 1.0 required humanoid bones + avatarAnimationRegistry (33 VRMA)',
  }),
});

/**
 * Bảng ngưỡng định lượng chuẩn hoá cho 8 mục kiểm ở tần số bước 30 Hz.
 * Mỗi nhóm hằng số đều ghi chú nguồn tham chiếu giải phẫu hoặc thông số nội bộ LIVA.
 */
export const AVATAR_QA_THRESHOLDS = Object.freeze({
  sampleRateHz: 30,
  springSubstepsPerFrame: 2, // 60 Hz cố định theo K211

  /** 1. Số hỏng & khung bao (m) */
  bounds: Object.freeze({
    maxAbsXZ_M: 3.0,
    minY_M: -0.5,
    maxY_M: 2.6,
    maxQuatNormError: 1e-2,
  }),

  /**
   * 2. Giới hạn khớp người (độ) — AAOS (1965) & Norkin & White (5th ed.),
   * cộng dung sai nhỏ cho phong cách anime / cách điệu VRM 1.0:
   * - Khuỷu tay (elbow): gập 0–150° (AAOS) → cảnh báo > 152°, đỏ > 165°; gập ngược đỏ > 12° (vàng > 6°).
   * - Gối (knee): gập 0–135° (AAOS) → cảnh báo > 142°, đỏ > 155°; gập ngược đỏ > 12° (vàng > 6°).
   * - Cổ + đầu tổng (cervical ROM): gập/ngửa ±45–60°, xoay ±60–80°, nghiêng ±45° (AAOS).
   * - Cổ tay (wrist): gập 80° / duỗi 70° / nghiêng 20–30° (AAOS) + dung sai hoạt hình.
   * - Vai (shoulder): tổng biên độ xoay cánh tay trên ≤ 180° (AAOS).
   */
  jointsDeg: Object.freeze({
    elbowHyperextWarn: 6,
    elbowHyperextFail: 12,
    elbowFlexWarn: 152,
    elbowFlexFail: 165,
    kneeHyperextWarn: 6,
    kneeHyperextFail: 12,
    kneeFlexWarn: 142,
    kneeFlexFail: 155,
    neckHeadPitchWarn: 52,
    neckHeadPitchFail: 68,
    neckHeadYawWarn: 75,
    neckHeadYawFail: 90,
    neckHeadRollWarn: 45,
    neckHeadRollFail: 60,
    wristPitchWarn: 80,
    wristPitchFail: 95,
    wristYawWarn: 48,
    wristYawFail: 65,
    shoulderTotalWarn: 172,
    shoulderTotalFail: 185,
  }),

  /**
   * 3. Xuyên thân bằng viên nang (mét) — tỉ lệ bán kính theo chiều cao model H (~1,60 m):
   * - Ngưỡng đỏ: xuyên sâu > 3,0 cm (trừ vùng tiếp xúc chủ ý như cằm/hông ở các clip tiếp xúc).
   * - Ngưỡng vàng: xuyên sâu > 1,5 cm.
   */
  penetration: Object.freeze({
    warnDepthM: 0.015,
    failDepthM: 0.03,
    torsoRadiusRatio: 0.052, // ~8.3 cm trên H=1.60 m (lõi thân gọn để không báo nhầm tay chống hông)
    headRadiusRatio: 0.056, // ~9.0 cm trên H=1.60 m
    forearmRadiusRatio: 0.017, // ~2.7 cm
    handRadiusRatio: 0.02, // ~3.2 cm
    thighRadiusRatio: 0.036, // ~5.8 cm
  }),

  /**
   * 4. Chân chạm sàn & trượt (KA22 spec: clip đứng bàn chân thấp nhất cách sàn ≤ 2 cm).
   */
  foot: Object.freeze({
    standingFloorGapWarnM: 0.015,
    standingFloorGapFailM: 0.02, // Đúng đặc tả KA22: ≤ 2 cm
    standingFloorSinkFailM: 0.02,
    plantedHeightBandM: 0.025,
    skateSpeedWarnMps: 0.22,
    skateSpeedFailMps: 0.45,
    skateDispWarnM: 0.02,
    skateDispFailM: 0.04,
  }),

  /**
   * 5. Rung tần cao & nhảy cóc khi chuyển clip (ở 30 Hz, Nyquist = 15 Hz):
   * - Trước #274, `simplex2D` lỗi tạo gai vận tốc góc đầu tức thời & tỉ số năng lượng tần cao ≥ 6 Hz
   *   lớn hơn bản sửa > 10× trên phân đoạn đứng yên `idle_breathe`.
   */
  jitter: Object.freeze({
    highFreqCutoffHz: 6.0,
    /** Đỉnh bước nhảy góc đơn khung trên lớp micro-sway đầu/cổ (độ / khung 30 Hz). */
    headNoiseStepWarnDeg: 0.35,
    headNoiseStepFailDeg: 0.7,
    /** Tỉ số năng lượng tần cao (f >= 6 Hz) trên lớp micro-sway đầu (0..1). */
    headNoiseHfRatioWarn: 0.12,
    headNoiseHfRatioFail: 0.22,
    /** Bước nhảy vận tốc góc toàn xương tại biên chuyển clip K210 (độ / khung 30 Hz). */
    transitionStepWarnDeg: 14,
    transitionStepFailDeg: 22,
    /** Đỉnh jerk góc bất thường giữa clip (độ/s²). */
    clipAngleJumpWarnDeg: 26,
    clipAngleJumpFailDeg: 40,
  }),

  /**
   * 6. Lò xo tóc & váy (`VRMC_springBone-1.0`, bước 60 Hz K211).
   */
  spring: Object.freeze({
    stretchRatioWarn: 0.1, // 10%
    stretchRatioFail: 0.2, // 20%
    stretchAbsFailM: 0.025, // 2,5 cm
    colliderPenetrationWarnM: 0.01,
    colliderPenetrationFailM: 0.02,
  }),

  /**
   * 7. Mặt: khẩu hình (`rms` + `phoneme`), mí chớp K212/K218, `lookAt`.
   */
  face: Object.freeze({
    mouthSumWarn: 1.15,
    mouthSumFail: 1.4,
    silenceMouthWarn: 0.05,
    silenceMouthFail: 0.15,
    blinkClosedMin: 0.7,
    blinkOpenMax: 0.05,
    blinkMaxConsecutiveClosedMs: 800,
    lookAtMaxYawDeg: 45,
    lookAtMaxPitchDeg: 35,
  }),

  /**
   * 8. Phủ clip, xương cốt lõi & độ khớp vòng lặp.
   */
  coverage: Object.freeze({
    minDurationS: 0.2,
    maxDurationS: 30.0,
    loopAngleWarnDeg: 10,
    loopAngleFailDeg: 18,
    loopHipsWarnM: 0.02,
    loopHipsFailM: 0.04,
  }),
});

export const REQUIRED_CORE_HUMANOID_BONES = Object.freeze([
  'hips',
  'spine',
  'chest',
  'head',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
] as const);

/** Các clip được phép nhấc chân / di chuyển / nằm khỏi sàn nên miễn kiểm "đứng yên cách sàn ≤ 2 cm". */
export const NON_STANDING_CLIP_KEYS: ReadonlySet<string> = new Set([
  'walk',
  'run',
  'jump',
  'come_closer',
  'step_back',
  'sleep_in',
  'wake_up',
]);

/** Các clip tiếp xúc chủ ý (tay đặt lên cằm/má/hông/ngực) được nới vùng tiếp xúc tương ứng. */
export const INTENTIONAL_CONTACT_CLIPS: Readonly<Record<string, 'chin' | 'hips' | 'chest'>> =
  Object.freeze({
    thinking: 'chin',
    think_curious: 'chin',
    hands_on_hips: 'hips',
    shy: 'chin',
    sad_comfort: 'chest',
    laugh: 'chest',
    surprised_react: 'chin',
    sleepy: 'chin',
    sleep_in: 'chin',
    wake_up: 'chin',
  });

/** Các clip chủ ý nhắm mắt lâu (ngủ/buồn ngủ) — miễn trừ cảnh báo "kẹt mí nhắm > 800 ms" khi clip nắm kênh blink. */
export const INTENTIONAL_EYES_CLOSED_CLIPS: ReadonlySet<string> = new Set<string>([
  'sleep_in',
  'sleepy',
]);

export interface QaIssue {
  readonly checkId: QaCheckId;
  readonly severity: 'warn' | 'fail';
  readonly timeS: number;
  readonly bone: string;
  readonly metric: string;
  readonly value: number;
  readonly unit: string;
  readonly threshold: number;
  readonly message: string;
  /** Phân loại nguồn gốc cảnh báo (ví dụ lỗi thật của main hay lỗi dữ liệu clip). */
  readonly classification?: 'real_main_bug' | 'clip_defect' | 'injected_fault' | 'advisory_note';
  readonly source: string;
}

export interface QaCheckResult {
  readonly id: QaCheckId;
  readonly status: QaStatus;
  readonly summary: string;
  readonly peakMetric: number;
  readonly peakUnit: string;
  readonly issues: readonly QaIssue[];
}

export interface QaClipReport {
  readonly clipKey: string;
  readonly clipPath: string;
  readonly loop: boolean;
  readonly durationS: number;
  readonly framesEvaluated: number;
  readonly status: QaStatus;
  readonly checks: Readonly<Record<QaCheckId, QaCheckResult>>;
  readonly totalFail: number;
  readonly totalWarn: number;
}

export interface QaModelReport {
  readonly modelId: string;
  readonly modelLabel: string;
  readonly modelPath: string;
  readonly vrmVersion: '1.0' | '0.x' | 'synthetic';
  readonly boneCount: number;
  readonly springCount: number;
  readonly colliderCount: number;
  readonly expressionCount: number;
  readonly restHeightM: number;
  readonly status: QaStatus;
  readonly clips: readonly QaClipReport[];
  readonly summary: {
    readonly totalClips: number;
    readonly passClips: number;
    readonly warnClips: number;
    readonly failClips: number;
  };
}

export interface QaCalibrationCaseResult {
  readonly id: string;
  readonly label: string;
  readonly targetCheck: QaCheckId;
  readonly passed: boolean;
  readonly detail: string;
  readonly measuredValue: number;
  readonly unit: string;
}

export interface QaCalibrationReport {
  /** (a) Đối chứng PR #274: rung đầu trước và sau sửa `simplex2D`, kèm trạng thái `main` hiện tại. */
  readonly pr274Contrast: {
    readonly passed: boolean;
    readonly beforeStatus: QaStatus;
    readonly afterStatus: QaStatus;
    readonly liveMainStatus: QaStatus;
    readonly beforeMaxStepDeg: number;
    readonly afterMaxStepDeg: number;
    readonly liveMainMaxStepDeg: number;
    readonly beforeHfRatio: number;
    readonly afterHfRatio: number;
    readonly summary: string;
  };
  /** (b) Gây lỗi có chủ đích cho từng mục kiểm. */
  readonly faultInjections: readonly QaCalibrationCaseResult[];
  readonly allFaultsCaught: boolean;
  /** (c) Giải thích mọi cảnh báo đỏ/vàng quan sát thấy trên `main` hiện tại. */
  readonly mainFindingsNotes: readonly string[];
}

export interface AvatarQaReport {
  readonly schemaVersion: 'ka22-v1';
  readonly generatedAtIso: string;
  readonly gitCommit?: string;
  readonly sampleRateHz: number;
  readonly durationMs: number;
  readonly overallStatus: QaStatus;
  readonly thresholds: typeof AVATAR_QA_THRESHOLDS;
  readonly checkDefinitions: typeof QA_CHECK_DEFINITIONS;
  readonly models: readonly QaModelReport[];
  readonly calibration?: QaCalibrationReport;
  /** Khe mở rộng cho KA23 (kiểm bằng ảnh) và KA20 (số đo Pi) gộp chung báo cáo. */
  readonly visualChecks?: unknown;
  readonly piTelemetry?: unknown;
}
