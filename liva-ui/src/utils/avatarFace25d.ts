/**
 * avatarFace25d.ts — Bộ điều khiển Mặt 2.5D VRM 1.0 (`textureTransformBind` + `isBinary`, TD4)
 * ============================================================================================
 * Đồng bộ 1-to-1 với đặc tả khuôn ô atlas `TD9` (`artifacts/thay-do/dell/td9/atlas_spec.json`):
 * - Chỉ kích hoạt khi model VRM thật sự mang biểu cảm `textureTransformBind` (mắt/miệng 2.5D).
 *   Với Bellatrix k184 và mọi model dùng blendshape/morph target thuần, `detectFace25dModel()`
 *   trả `enabled = false` và `Face25dController.update()` là no-op tuyệt đối — không đổi hành vi.
 * - Khắc phục bẫy `isBinary` của `@pixiv/three-vrm-core@3.5.2` (`actualWeight < 1 => 0`):
 *   mọi trọng số ghi vào `expressionManager.setValue()` đều lượng tử hoá cứng về đúng `0` hoặc `1`.
 * - Hỗ trợ đủ các thành phần yêu cầu ở TD4:
 *   1. Bộ đếm chớp mắt 3 nấc (`Mở -> Lim dim -> Nhắm -> Lim dim -> Mở`, chống trượt ô/nhấp nháy 240+ khung).
 *   2. Biểu cảm cười híp mắt (`happy`) và giận (`angry`) đặt `overrideBlink = 'block'` để chặn chớp.
 *   3. Khẩu hình chọn ô mạnh nhất (`argmax`) trong `aa/ih/ou/ee/oh`, cộng ô `khép miệng` (`neutral`)
 *      khi âm lượng thấp, và quy tắc Winner-Take-All trên `Mat_Mouth` chống cộng vectơ sai (`aa + smile -> frown`).
 *   4. Hướng nhìn (lookAt) bằng dịch UV lớp tròng mắt riêng (`Mat_Iris`, `ClampToEdgeWrapping`)
 *      trong khoảng `±10%` đến `±15%` bề rộng mắt (`offset.x ∈ [-0.15, +0.15]`, `offset.y ∈ [-0.12, +0.12]`).
 *   5. Giới hạn góc xoay đầu `±25°` ở các động tác nghỉ khi model là loại Mặt 2.5D.
 *   6. Tắt viền MToon (`outlineWidthMode = 'none'`, `outlineWidthFactor = 0`) trên các mảng mắt, tròng mắt,
 *      miệng và bật `alphaTest` cùng thứ tự vẽ chuẩn (`Mat_Iris` nằm sau `Mat_EyeL/R`).
 *
 * Thuần TypeScript — không sửa `three-shims.d.ts`, không phụ thuộc DOM,
 * chạy trực tiếp trên OffscreenCanvas Worker, trình duyệt và Vitest Node.
 */

/** Hằng số `THREE.ClampToEdgeWrapping` chuẩn WebGL / Three.js (`1001`). */
export const CLAMP_TO_EDGE_WRAPPING = 1001;

/** Tên 5 khẩu hình nguyên âm VRM 1.0 trên atlas miệng 4×2. */
export const FACE_25D_VISEME_NAMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
export type Face25dVisemeName = (typeof FACE_25D_VISEME_NAMES)[number];

/** Toàn bộ biểu cảm có thể tác động lên vật liệu miệng `Mat_Mouth` (bắt buộc Winner-Take-All). */
export const FACE_25D_MOUTH_EXPRESSIONS = [
  'aa',
  'ih',
  'ou',
  'ee',
  'oh',
  'mouthSmile',
  'mouthFrown',
] as const;
export type Face25dMouthExpressionName = (typeof FACE_25D_MOUTH_EXPRESSIONS)[number];

/** Tập cảm xúc chuẩn VRM 1.0 trên atlas mắt 4×4 (hàng 0..3 + ô angry). */
export const FACE_25D_EMOTION_NAMES = [
  'happy',
  'sad',
  'surprised',
  'relaxed',
  'angry',
] as const;
export type Face25dEmotionName = (typeof FACE_25D_EMOTION_NAMES)[number];

/** Biểu cảm điều khiển cột trạng thái mí mắt. */
export const FACE_25D_BLINK_EXPRESSIONS = [
  'blink',
  'blinkLeft',
  'blinkRight',
  'eyeHalfClose',
] as const;
export type Face25dBlinkExpressionName = (typeof FACE_25D_BLINK_EXPRESSIONS)[number];

/** Quy ước lưới atlas khớp 100% `artifacts/thay-do/dell/td9/atlas_spec.json`. */
export const FACE_25D_ATLAS_SPEC = {
  schemaVersion: 'liva-face-25d-atlas-v1',
  eye: {
    width: 512,
    height: 512,
    cols: 4,
    rows: 4,
    cellWidth: 128,
    cellHeight: 128,
    safeMarginPx: 8,
  },
  iris: {
    width: 256,
    height: 256,
    zOffsetMm: -0.35,
    minShiftFraction: 0.1,
    defaultMaxShiftU: 0.12,
    maxShiftU: 0.15,
    defaultMaxShiftV: 0.1,
    maxShiftV: 0.12,
  },
  mouth: {
    width: 512,
    height: 512,
    cols: 4,
    rows: 2,
    cellWidth: 128,
    cellHeight: 256,
    safeMarginX: 8,
    safeMarginY: 16,
  },
} as const;

/** Khai báo chuẩn từng `textureTransformBind` theo TD9 (`scale` luôn `[1, 1]`, `isBinary: true`). */
export interface Face25dBindSpec {
  readonly isBinary: true;
  readonly overrideBlink: 'none' | 'block';
  readonly targetGroup: 'eye' | 'eyeLeft' | 'eyeRight' | 'mouth';
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
}

export const FACE_25D_EXPRESSION_BINDS: Readonly<Record<string, Face25dBindSpec>> = {
  blink: { isBinary: true, overrideBlink: 'none', targetGroup: 'eye', offset: [0.5, 0.0], scale: [1, 1] },
  blinkLeft: { isBinary: true, overrideBlink: 'none', targetGroup: 'eyeLeft', offset: [0.5, 0.0], scale: [1, 1] },
  blinkRight: { isBinary: true, overrideBlink: 'none', targetGroup: 'eyeRight', offset: [0.5, 0.0], scale: [1, 1] },
  eyeHalfClose: { isBinary: true, overrideBlink: 'none', targetGroup: 'eye', offset: [0.25, 0.0], scale: [1, 1] },
  relaxed: { isBinary: true, overrideBlink: 'none', targetGroup: 'eye', offset: [0.25, 0.0], scale: [1, 1] },
  happy: { isBinary: true, overrideBlink: 'block', targetGroup: 'eye', offset: [0.0, 0.25], scale: [1, 1] },
  sad: { isBinary: true, overrideBlink: 'none', targetGroup: 'eye', offset: [0.0, 0.5], scale: [1, 1] },
  surprised: { isBinary: true, overrideBlink: 'none', targetGroup: 'eye', offset: [0.0, 0.75], scale: [1, 1] },
  angry: { isBinary: true, overrideBlink: 'block', targetGroup: 'eye', offset: [0.75, 0.25], scale: [1, 1] },
  aa: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.25, 0.0], scale: [1, 1] },
  ih: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.5, 0.0], scale: [1, 1] },
  ou: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.75, 0.0], scale: [1, 1] },
  ee: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.0, 0.5], scale: [1, 1] },
  oh: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.25, 0.5], scale: [1, 1] },
  mouthSmile: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.5, 0.5], scale: [1, 1] },
  mouthFrown: { isBinary: true, overrideBlink: 'none', targetGroup: 'mouth', offset: [0.75, 0.5], scale: [1, 1] },
} as const;

/** Giới hạn xoay đầu tối đa khi nghỉ cho Mặt 2.5D: ±25° (radian). */
export const FACE_25D_IDLE_HEAD_MAX_DEG = 25;
export const FACE_25D_IDLE_HEAD_MAX_RAD = (FACE_25D_IDLE_HEAD_MAX_DEG * Math.PI) / 180;
export const FACE_25D_IDLE_HEAD_ROLL_MAX_RAD = (15 * Math.PI) / 180;

/** Ngưỡng biên độ khẩu hình & âm lượng tối thiểu để mở ô nguyên âm (thấp hơn về `khép miệng`). */
export const FACE_25D_DEFAULT_VISEME_THRESHOLD = 0.25;
export const FACE_25D_DEFAULT_AUDIO_VOLUME_THRESHOLD = 0.06;

/** Ngưỡng kích hoạt cảm xúc nhị phân (riêng `happy` cao hơn để tránh híp mắt khi nói cười nhẹ). */
export const FACE_25D_DEFAULT_EMOTION_THRESHOLD = 0.45;
export const FACE_25D_HAPPY_SQUINT_THRESHOLD = 0.65;

/** Giá trị `alphaTest` mặc định cho các mảng mắt/miệng 2.5D. */
export const FACE_25D_DEFAULT_ALPHA_TEST = 0.5;

/** Biểu cảm bắt buộc đặt `overrideBlink = 'block'` trên Mặt 2.5D (cười híp `^^` và giận). */
const BLOCK_BLINK_EMOTIONS: ReadonlySet<string> = new Set(['happy', 'angry']);

/** Quy ước tên vật liệu chuẩn (hỗ trợ cả `Mat_*` của TD9 và `M_*` của TD5). */
const EYE_MAT_RE = /^(?:mat|m)_eye(?:l|r|left|right)?$/i;
const IRIS_MAT_RE = /^(?:mat|m)_iris(?:l|r|left|right)?$/i;
const MOUTH_MAT_RE = /^(?:mat|m)_mouth$/i;

export interface Face25dTextureLike {
  offset: { x: number; y: number; set(x: number, y: number): unknown };
  repeat?: { x: number; y: number; set(x: number, y: number): unknown };
  wrapS: number;
  wrapT: number;
  flipY: boolean;
  needsUpdate?: boolean;
}

export interface Face25dMaterialLike {
  name?: string;
  map?: Face25dTextureLike | null;
  alphaTest?: number;
  transparent?: boolean;
  depthWrite?: boolean;
  needsUpdate?: boolean;
  outlineWidthMode?: string;
  outlineWidthFactor?: number;
  uniforms?: Record<string, { value: unknown }>;
}

export interface Face25dMeshNodeLike {
  isMesh?: boolean;
  material?: unknown;
  renderOrder?: number;
}

export interface Face25dSceneLike {
  traverse(callback: (node: Face25dMeshNodeLike) => void): void;
}

export interface Face25dQuaternionLike {
  x: number;
  y: number;
  z: number;
  w: number;
  set?(x: number, y: number, z: number, w: number): unknown;
}

export interface Face25dHeadNodeLike {
  quaternion: Face25dQuaternionLike;
  rotation?: {
    x: number;
    y: number;
    z: number;
    setFromQuaternion?(q: Face25dQuaternionLike, order?: string): unknown;
    order?: string;
  };
}

export interface Face25dBindLike {
  material?: Face25dMaterialLike;
  offset?: { x: number; y: number };
  scale?: { x: number; y: number };
}

export interface Face25dExpressionLike {
  expressionName?: string;
  name?: string;
  isBinary?: boolean;
  overrideBlink?: string;
  binds?: readonly Face25dBindLike[];
}

export interface Face25dExpressionManagerLike {
  expressions?: readonly Face25dExpressionLike[];
  expressionMap?: Record<string, Face25dExpressionLike>;
  getExpression?(name: string): Face25dExpressionLike | null | undefined;
  setValue(name: string, weight: number): void;
  getValue?(name: string): number | null | undefined;
}

export interface Face25dVrmLike {
  scene?: Face25dSceneLike;
  expressionManager?: Face25dExpressionManagerLike | null;
  humanoid?: {
    getNormalizedBoneNode?(boneName: string): Face25dHeadNodeLike | null;
    getRawBoneNode?(boneName: string): Face25dHeadNodeLike | null;
  } | null;
}

export interface Face25dDetectionResult {
  readonly enabled: boolean;
  readonly textureTransformExpressionNames: readonly string[];
  readonly eyeMaterials: readonly Face25dMaterialLike[];
  readonly irisMaterials: readonly Face25dMaterialLike[];
  readonly mouthMaterials: readonly Face25dMaterialLike[];
  readonly hasEyeHalfClose: boolean;
  readonly hasMouthSmile: boolean;
  readonly hasMouthFrown: boolean;
}

export interface Face25dMaterialConfigOptions {
  /** Giá trị `alphaTest` cho mảng mắt và miệng (mặc định `0.5`). */
  alphaTest?: number;
  /** Bật `transparent` cùng `alphaTest` khi texture có rìa bán trong suốt (mặc định `true` cho lỗ mắt). */
  transparent?: boolean;
  /** Thứ tự vẽ lớp tròng mắt (mặc định `1`, nhỏ hơn lớp mí mắt). */
  irisRenderOrder?: number;
  /** Thứ tự vẽ lớp mí mắt và miệng (mặc định `2`). */
  overlayRenderOrder?: number;
}

export interface Face25dBlinkConfig {
  /** Khoảng nghỉ tối thiểu giữa hai lần chớp (giây, mặc định `2.2`). */
  minIntervalS?: number;
  /** Khoảng nghỉ tối đa giữa hai lần chớp (giây, mặc định `5.5`). */
  maxIntervalS?: number;
  /** Xác suất chớp đôi (mặc định `0.12`). */
  doubleBlinkChance?: number;
  /** Khoảng hở giữa hai nhịp chớp đôi (giây, mặc định `0.28`). */
  doubleBlinkGapS?: number;
  /** Thời gian ở nấc lim dim khi đang nhắm (giây, mặc định `0.045` = ~2–3 khung @60fps). */
  halfCloseDurationS?: number;
  /** Thời gian giữ mí nhắm kín (giây, mặc định `0.075` = ~4–5 khung @60fps). */
  closedDurationS?: number;
  /** Thời gian ở nấc lim dim khi đang mở (giây, mặc định `0.055` = ~3–4 khung @60fps). */
  halfOpenDurationS?: number;
  /** Bộ sinh số ngẫu nhiên [0, 1) có thể tiêm trong test để chạy tiền định. */
  rng?: () => number;
}

export type Face25dBlinkPhase = 'open' | 'closing_half' | 'closed' | 'opening_half';

export interface Face25dBlinkOutput {
  readonly phase: Face25dBlinkPhase;
  /** Trọng số nhị phân `0 | 1` cho `blink` (cột 2 hoặc cột 3 khi đi kèm `relaxed`). */
  readonly blink: 0 | 1;
  /** Trọng số nhị phân `0 | 1` cho `eyeHalfClose` (cột 1). */
  readonly eyeHalfClose: 0 | 1;
  /** Cột atlas mắt thực tế (0: mở, 1: lim dim, 2: nhắm, 3: nhắm thư giãn). */
  readonly eyeColumn: 0 | 1 | 2 | 3;
}

export interface Face25dMouthInput {
  readonly aa?: number;
  readonly ih?: number;
  readonly ou?: number;
  readonly ee?: number;
  readonly oh?: number;
  /** Âm lượng chuẩn hoá `[0, 1]`. Nếu cung cấp và thấp hơn ngưỡng, ép về `khép miệng`. */
  readonly audioVolume?: number;
}

export interface Face25dMouthOptions {
  /** Ngưỡng nguyên âm tối thiểu (mặc định `0.25`). */
  visemeThreshold?: number;
  /** Ngưỡng âm lượng tối thiểu khi `audioVolume` được cung cấp (mặc định `0.06`). */
  audioVolumeThreshold?: number;
  /** Cảm xúc mắt đang bật (chọn `mouthSmile` / `mouthFrown` khi miệng đang im lặng). */
  activeEmotion?: Face25dEmotionName | null;
  /** Model có khai báo `mouthSmile` trong VRM hay không. */
  hasMouthSmile?: boolean;
  /** Model có khai báo `mouthFrown` trong VRM hay không. */
  hasMouthFrown?: boolean;
}

export interface Face25dMouthOutput {
  /** Biểu cảm miệng duy nhất được bật (`1`), hoặc `null` nếu đang ở ô gốc `khép miệng` (`neutral`). */
  readonly activeExpression: Face25dMouthExpressionName | null;
  /** Bản đồ trọng số nhị phân `0 | 1` cho mọi biểu cảm miệng (đảm bảo tổng <= 1). */
  readonly weights: Readonly<Record<Face25dMouthExpressionName, 0 | 1>>;
}

export interface Face25dIrisLookAtInput {
  /** Góc nhìn ngang (độ, dương nhìn sang phải màn hình; bão hoà ở ±35°). */
  readonly yawDeg?: number;
  /** Góc nhìn dọc (độ, dương nhìn lên; bão hoà ở ±25°). */
  readonly pitchDeg?: number;
  /** Hoặc toạ độ hướng nhìn đã chuẩn hoá `[-1, 1]` (ưu tiên nếu được truyền). */
  readonly normalizedX?: number;
  readonly normalizedY?: number;
}

export interface Face25dIrisLookAtConfig {
  /** Biên độ dịch UV ngang tối đa (trong `[0.10, 0.15]`, mặc định `0.12` = 12% bề rộng mắt). */
  maxShiftU?: number;
  /** Biên độ dịch UV dọc tối đa (tối đa `0.12`, mặc định `0.10`). */
  maxShiftV?: number;
  /** Góc yaw bão hoà (độ, mặc định `35`). */
  maxYawDeg?: number;
  /** Góc pitch bão hoà (độ, mặc định `25`). */
  maxPitchDeg?: number;
  /** Đảo dấu trục U nếu UV lưới ngược hướng (mặc định `false`). */
  invertU?: boolean;
  /** Đảo dấu trục V (với glTF `flipY=false`, +V đi xuống nên nhìn lên là -V; mặc định `true`). */
  invertV?: boolean;
  /** Hằng thời gian làm mượt dịch UV (giây, mặc định `0.07`). */
  smoothTauS?: number;
}

export interface Face25dIrisUvOffset {
  readonly u: number;
  readonly v: number;
}

export interface Face25dFrameInput {
  /** Trọng số cảm xúc liên tục (ví dụ từ `EmotionLayer` / clip). */
  readonly emotions?: Partial<Record<Face25dEmotionName, number>>;
  /** Trọng số 5 khẩu hình lip-sync liên tục và âm lượng âm thanh. */
  readonly visemes?: Face25dMouthInput;
  /** Ghi đè chớp mắt ngoài (ví dụ từ kênh clip VRMA hoặc face tracking, `[0, 1]`). */
  readonly externalBlink?: number;
  /** Tắt bộ đếm chớp mắt tự động (ví dụ khi face tracking đang chạy). */
  readonly disableAutoBlink?: boolean;
  /** Hướng nhìn cho lớp tròng mắt `Mat_Iris`. */
  readonly lookAt?: Face25dIrisLookAtInput;
  /** Trạng thái đang ở động tác nghỉ — nếu `true`, kẹp xoay đầu ±25°. */
  readonly isIdleMotion?: boolean;
  /** Xương đầu cần kẹp góc ±25° trong động tác nghỉ (tuỳ chọn; mặc định tự lấy `head` từ `vrm.humanoid`). */
  readonly headNode?: Face25dHeadNodeLike | null;
}

export interface Face25dFrameTelemetry {
  readonly enabled: boolean;
  readonly activeEmotion: Face25dEmotionName | null;
  readonly blinkBlocked: boolean;
  readonly blink: Face25dBlinkOutput;
  readonly mouth: Face25dMouthOutput;
  readonly irisUv: Face25dIrisUvOffset;
  readonly headClamped: boolean;
  /** Toàn bộ trọng số nhị phân `0 | 1` đã ghi vào `expressionManager` ở khung hiện tại. */
  readonly appliedWeights: Readonly<Record<string, 0 | 1>>;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(hi, Math.max(lo, v));
}

/** Chuyển quaternion đơn vị sang góc Euler thứ tự `YXZ` (pitch `x`, yaw `y`, roll `z`). */
export function quaternionToEulerYXZ(q: Face25dQuaternionLike): { x: number; y: number; z: number } {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  const inv = len > 1e-8 ? 1 / len : 1;
  const x = q.x * inv;
  const y = q.y * inv;
  const z = q.z * inv;
  const w = len > 1e-8 ? q.w * inv : 1;

  // Các phần tử ma trận xoay cần cho thứ tự intrinsic YXZ (khớp hoàn toàn THREE.Euler.setFromRotationMatrix 'YXZ')
  const m12 = 2 * (x * y - z * w);
  const m22 = 1 - 2 * (x * x + z * z);
  const m13 = 2 * (x * z + y * w);
  const m23 = 2 * (y * z - x * w);
  const m33 = 1 - 2 * (x * x + y * y);
  const m11 = 1 - 2 * (y * y + z * z);
  const m21 = 2 * (x * y + z * w);

  const pitch = Math.asin(-clamp(m23, -1, 1));
  if (Math.abs(m23) < 0.9999999) {
    const yaw = Math.atan2(m13, m33);
    const roll = Math.atan2(m21, m22);
    return { x: pitch, y: yaw, z: roll };
  }
  const yaw = Math.atan2(-m12, m11);
  return { x: pitch, y: yaw, z: 0 };
}

/** Chuyển góc Euler thứ tự `YXZ` sang quaternion đơn vị (khớp hoàn toàn THREE.Quaternion.setFromEuler 'YXZ'). */
export function eulerYXZToQuaternion(x: number, y: number, z: number): { x: number; y: number; z: number; w: number } {
  const c1 = Math.cos(x / 2);
  const c2 = Math.cos(y / 2);
  const c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2);
  const s2 = Math.sin(y / 2);
  const s3 = Math.sin(z / 2);

  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 - s1 * s2 * c3,
    w: c1 * c2 * c3 + s1 * s2 * s3,
  };
}

/** Kiểm tra một bind của `VRMExpression` có phải `VRMExpressionTextureTransformBind` không. */
export function isTextureTransformBind(bind: unknown): bind is Face25dBindLike {
  if (!bind || typeof bind !== 'object') return false;
  const candidate = bind as Record<string, unknown>;
  return (
    'material' in candidate &&
    candidate.material != null &&
    typeof candidate.material === 'object' &&
    'offset' in candidate &&
    candidate.offset != null &&
    'scale' in candidate &&
    candidate.scale != null
  );
}

/** Trả toàn bộ danh sách biểu cảm hiện có trên `VRMExpressionManager` (tương thích cả Map lẫn Array). */
function listExpressions(
  em: Face25dExpressionManagerLike | null | undefined
): Face25dExpressionLike[] {
  if (!em) return [];
  if (Array.isArray(em.expressions) && em.expressions.length > 0) {
    return [...em.expressions];
  }
  if (em.expressionMap && typeof em.expressionMap === 'object') {
    return Object.values(em.expressionMap);
  }
  return [];
}

function getExpressionName(expr: Face25dExpressionLike): string {
  return expr.expressionName ?? expr.name ?? '';
}

function pushUniqueMaterial(
  list: Face25dMaterialLike[],
  seen: Set<Face25dMaterialLike>,
  mat: Face25dMaterialLike | null | undefined
): void {
  if (!mat || seen.has(mat)) return;
  seen.add(mat);
  list.push(mat);
}

/**
 * Tự động phát hiện model VRM có sử dụng hệ Mặt 2.5D (`textureTransformBind`) hay không.
 * Bellatrix k184 và các model morph-target thuần có 0 `textureTransformBind` → trả `enabled: false`.
 */
export function detectFace25dModel(
  vrm: Face25dVrmLike | null | undefined
): Face25dDetectionResult {
  const empty: Face25dDetectionResult = {
    enabled: false,
    textureTransformExpressionNames: [],
    eyeMaterials: [],
    irisMaterials: [],
    mouthMaterials: [],
    hasEyeHalfClose: false,
    hasMouthSmile: false,
    hasMouthFrown: false,
  };
  if (!vrm?.expressionManager) return empty;

  const expressions = listExpressions(vrm.expressionManager);
  const ttNames: string[] = [];
  const eyeMats: Face25dMaterialLike[] = [];
  const irisMats: Face25dMaterialLike[] = [];
  const mouthMats: Face25dMaterialLike[] = [];
  const eyeSeen = new Set<Face25dMaterialLike>();
  const irisSeen = new Set<Face25dMaterialLike>();
  const mouthSeen = new Set<Face25dMaterialLike>();

  let hasEyeHalfClose = false;
  let hasMouthSmile = false;
  let hasMouthFrown = false;

  for (const expr of expressions) {
    const name = getExpressionName(expr);
    const binds = Array.isArray(expr.binds) ? expr.binds : [];
    const ttBinds = binds.filter(isTextureTransformBind);
    if (ttBinds.length === 0) continue;

    if (name) ttNames.push(name);
    if (name === 'eyeHalfClose') hasEyeHalfClose = true;
    if (name === 'mouthSmile') hasMouthSmile = true;
    if (name === 'mouthFrown') hasMouthFrown = true;

    for (const b of ttBinds) {
      const mat = b.material;
      const matName = mat?.name ?? '';
      if (MOUTH_MAT_RE.test(matName) || (FACE_25D_MOUTH_EXPRESSIONS as readonly string[]).includes(name)) {
        pushUniqueMaterial(mouthMats, mouthSeen, mat);
      } else if (IRIS_MAT_RE.test(matName)) {
        pushUniqueMaterial(irisMats, irisSeen, mat);
      } else {
        pushUniqueMaterial(eyeMats, eyeSeen, mat);
      }
    }
  }

  if (ttNames.length === 0) {
    return empty;
  }

  // Quét thêm `vrm.scene` để tìm lớp tròng mắt riêng (`Mat_Iris` / `M_Iris`, vốn không có textureTransformBind)
  // cũng như mọi vật liệu mắt/miệng cùng tên nếu có.
  if (vrm.scene && typeof vrm.scene.traverse === 'function') {
    vrm.scene.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (const rawMat of mats) {
        if (!rawMat || typeof rawMat !== 'object') continue;
        const mat = rawMat as Face25dMaterialLike;
        const mName = mat.name ?? '';
        if (IRIS_MAT_RE.test(mName)) {
          pushUniqueMaterial(irisMats, irisSeen, mat);
        } else if (EYE_MAT_RE.test(mName)) {
          pushUniqueMaterial(eyeMats, eyeSeen, mat);
        } else if (MOUTH_MAT_RE.test(mName)) {
          pushUniqueMaterial(mouthMats, mouthSeen, mat);
        }
      }
    });
  }

  return {
    enabled: true,
    textureTransformExpressionNames: ttNames,
    eyeMaterials: eyeMats,
    irisMaterials: irisMats,
    mouthMaterials: mouthMats,
    hasEyeHalfClose,
    hasMouthSmile,
    hasMouthFrown,
  };
}

/**
 * Tắt viền MToon, bật `alphaTest`, cài `ClampToEdgeWrapping` cho tròng mắt và chuẩn hoá
 * `renderOrder` trên các mảng lưới Mặt 2.5D. Đồng thời đảm bảo `happy`/`angry` đặt `overrideBlink = 'block'`.
 */
export function configureFace25dMaterials(
  vrm: Face25dVrmLike,
  detection: Face25dDetectionResult,
  options: Face25dMaterialConfigOptions = {}
): { disabledOutlineCount: number; configuredAlphaTestCount: number; configuredIrisCount: number } {
  if (!detection.enabled) {
    return { disabledOutlineCount: 0, configuredAlphaTestCount: 0, configuredIrisCount: 0 };
  }

  const alphaTest = clamp(options.alphaTest ?? FACE_25D_DEFAULT_ALPHA_TEST, 0.01, 0.99);
  const transparent = options.transparent ?? true;
  const irisRenderOrder = options.irisRenderOrder ?? 1;
  const overlayRenderOrder = options.overlayRenderOrder ?? 2;

  let disabledOutlineCount = 0;
  let configuredAlphaTestCount = 0;
  let configuredIrisCount = 0;

  const disableMToonOutline = (mat: Face25dMaterialLike): void => {
    mat.outlineWidthMode = 'none';
    mat.outlineWidthFactor = 0;
    if (mat.uniforms?.outlineWidthFactor) {
      mat.uniforms.outlineWidthFactor.value = 0;
    }
    disabledOutlineCount += 1;
  };

  const applyOverlayMaterial = (mat: Face25dMaterialLike): void => {
    disableMToonOutline(mat);
    mat.alphaTest = alphaTest;
    mat.transparent = transparent;
    mat.needsUpdate = true;
    configuredAlphaTestCount += 1;
    if (mat.map) {
      mat.map.flipY = false;
      mat.map.needsUpdate = true;
    }
  };

  for (const mat of detection.eyeMaterials) {
    applyOverlayMaterial(mat);
  }
  for (const mat of detection.mouthMaterials) {
    applyOverlayMaterial(mat);
  }
  for (const mat of detection.irisMaterials) {
    disableMToonOutline(mat);
    mat.alphaTest = alphaTest;
    mat.transparent = false;
    mat.needsUpdate = true;
    configuredIrisCount += 1;
    if (mat.map) {
      mat.map.wrapS = CLAMP_TO_EDGE_WRAPPING;
      mat.map.wrapT = CLAMP_TO_EDGE_WRAPPING;
      mat.map.flipY = false;
      mat.map.needsUpdate = true;
    }
  }

  // Căn `renderOrder` để lớp tròng mắt luôn vẽ sau lớp lỗ mí mắt
  const irisSet = new Set<Face25dMaterialLike>(detection.irisMaterials);
  const overlaySet = new Set<Face25dMaterialLike>([
    ...detection.eyeMaterials,
    ...detection.mouthMaterials,
  ]);
  if (vrm.scene && typeof vrm.scene.traverse === 'function') {
    vrm.scene.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const hasIris = mats.some((m) => irisSet.has(m as Face25dMaterialLike));
      const hasOverlay = mats.some((m) => overlaySet.has(m as Face25dMaterialLike));
      const currentOrder = typeof node.renderOrder === 'number' ? node.renderOrder : 0;
      if (hasIris) {
        node.renderOrder = Math.max(currentOrder, irisRenderOrder);
      } else if (hasOverlay) {
        node.renderOrder = Math.max(currentOrder, overlayRenderOrder);
      }
    });
  }

  // Bảo đảm `happy` (^^) và `angry` bật `overrideBlink = 'block'` và `isBinary = true`
  for (const expr of listExpressions(vrm.expressionManager)) {
    const name = getExpressionName(expr);
    if (BLOCK_BLINK_EMOTIONS.has(name)) {
      expr.overrideBlink = 'block';
    }
    if (detection.textureTransformExpressionNames.includes(name)) {
      expr.isBinary = true;
    }
  }

  return { disabledOutlineCount, configuredAlphaTestCount, configuredIrisCount };
}

/**
 * Bộ đếm chớp mắt 3 nấc nhị phân (`open -> closing_half -> closed -> opening_half -> open`)
 * đảm bảo không bao giờ trượt ô hay nhấp nháy trong suốt 240+ khung hình liên tiếp.
 */
export class Face25dBlinkController {
  private readonly minIntervalS: number;
  private readonly maxIntervalS: number;
  private readonly doubleBlinkChance: number;
  private readonly doubleBlinkGapS: number;
  private readonly halfCloseDurationS: number;
  private readonly closedDurationS: number;
  private readonly halfOpenDurationS: number;
  private readonly rng: () => number;

  private phase: Face25dBlinkPhase = 'open';
  private phaseElapsedS = 0;
  private nextBlinkWaitS = 0;
  private pendingDoubleBlink = false;

  constructor(config: Face25dBlinkConfig = {}) {
    this.minIntervalS = Math.max(0.2, config.minIntervalS ?? 2.2);
    this.maxIntervalS = Math.max(this.minIntervalS, config.maxIntervalS ?? 5.5);
    this.doubleBlinkChance = clamp(config.doubleBlinkChance ?? 0.12, 0, 1);
    this.doubleBlinkGapS = Math.max(0.08, config.doubleBlinkGapS ?? 0.28);
    this.halfCloseDurationS = Math.max(0.016, config.halfCloseDurationS ?? 0.045);
    this.closedDurationS = Math.max(0.032, config.closedDurationS ?? 0.075);
    this.halfOpenDurationS = Math.max(0.016, config.halfOpenDurationS ?? 0.055);
    this.rng = config.rng ?? Math.random;
    this.nextBlinkWaitS = this.sampleInterval();
  }

  private sampleInterval(): number {
    const u = clamp(this.rng(), 0, 1);
    return this.minIntervalS + (this.maxIntervalS - this.minIntervalS) * Math.pow(u, 1.3);
  }

  /** Kích hoạt ngay một nhịp chớp mắt mới (dùng cho test hoặc sự kiện quay đầu). */
  triggerNow(): void {
    if (this.phase === 'open') {
      this.phase = 'closing_half';
      this.phaseElapsedS = 0;
    }
  }

  reset(): void {
    this.phase = 'open';
    this.phaseElapsedS = 0;
    this.pendingDoubleBlink = false;
    this.nextBlinkWaitS = this.sampleInterval();
  }

  /**
   * Tiến một bước thời gian `dt` (giây) và trả về trạng thái mí mắt nhị phân `0 | 1`.
   * Khi `blocked` (ví dụ `happy` có `overrideBlink: 'block'`) → cưỡng bức mở (`0, 0`).
   */
  step(
    dt: number,
    options: {
      blocked?: boolean;
      relaxedActive?: boolean;
      hasEyeHalfClose?: boolean;
      externalBlink?: number;
      disableAutoBlink?: boolean;
    } = {}
  ): Face25dBlinkOutput {
    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;
    const relaxedActive = options.relaxedActive === true;
    const hasEyeHalfClose = options.hasEyeHalfClose ?? true;

    // 1. Khi bị chặn bởi `overrideBlink: 'block'` (vd. cười híp ^^) → luôn trả 0, 0
    if (options.blocked) {
      this.phase = 'open';
      this.phaseElapsedS = 0;
      this.pendingDoubleBlink = false;
      return {
        phase: 'open',
        blink: 0,
        eyeHalfClose: 0,
        eyeColumn: relaxedActive ? 1 : 0,
      };
    }

    // 2. Nếu có tín hiệu chớp mắt ngoài (clip VRMA / face tracking) → lượng tử hoá 3 nấc chuẩn TD9
    const ext = options.externalBlink;
    if (ext !== undefined && Number.isFinite(ext) && (options.disableAutoBlink || ext >= 0.25)) {
      return quantizeBlinkScalar(ext, { relaxedActive, hasEyeHalfClose });
    }

    // 3. Bộ đếm chớp mắt nội bộ (máy trạng thái 4 pha tuần tự, không trượt ô giữa chừng)
    if (!options.disableAutoBlink) {
      this.phaseElapsedS += safeDt;
      switch (this.phase) {
        case 'open':
          if (this.phaseElapsedS >= this.nextBlinkWaitS) {
            this.phase = 'closing_half';
            this.phaseElapsedS = 0;
            this.pendingDoubleBlink = this.rng() < this.doubleBlinkChance;
          }
          break;
        case 'closing_half':
          if (this.phaseElapsedS >= this.halfCloseDurationS) {
            this.phase = 'closed';
            this.phaseElapsedS = 0;
          }
          break;
        case 'closed':
          if (this.phaseElapsedS >= this.closedDurationS) {
            this.phase = 'opening_half';
            this.phaseElapsedS = 0;
          }
          break;
        case 'opening_half':
          if (this.phaseElapsedS >= this.halfOpenDurationS) {
            this.phase = 'open';
            this.phaseElapsedS = 0;
            if (this.pendingDoubleBlink) {
              this.pendingDoubleBlink = false;
              this.nextBlinkWaitS = this.doubleBlinkGapS;
            } else {
              this.nextBlinkWaitS = this.sampleInterval();
            }
          }
          break;
      }
    } else {
      this.phase = 'open';
      this.phaseElapsedS = 0;
    }

    if (this.phase === 'closed') {
      return {
        phase: 'closed',
        blink: 1,
        eyeHalfClose: 0,
        eyeColumn: relaxedActive ? 3 : 2,
      };
    }
    if (this.phase === 'closing_half' || this.phase === 'opening_half') {
      // Nếu `relaxed` đã ở cột 1 (`offset.x = 0.25`), KHÔNG bật `eyeHalfClose` (`+0.25`) để tránh nhảy cột 2
      const halfWeight: 0 | 1 = hasEyeHalfClose && !relaxedActive ? 1 : 0;
      return {
        phase: this.phase,
        blink: 0,
        eyeHalfClose: halfWeight,
        eyeColumn: relaxedActive || halfWeight === 1 ? 1 : 0,
      };
    }
    return {
      phase: 'open',
      blink: 0,
      eyeHalfClose: 0,
      eyeColumn: relaxedActive ? 1 : 0,
    };
  }
}

/** Lượng tử hoá một giá trị chớp mắt liên tục `b ∈ [0, 1]` sang 3 nấc rời rạc đúng chuẩn TD9. */
export function quantizeBlinkScalar(
  value: number,
  options: { relaxedActive?: boolean; hasEyeHalfClose?: boolean } = {}
): Face25dBlinkOutput {
  const b = clamp(value, 0, 1);
  const relaxedActive = options.relaxedActive === true;
  const hasEyeHalfClose = options.hasEyeHalfClose ?? true;

  if (b >= 0.75) {
    return {
      phase: 'closed',
      blink: 1,
      eyeHalfClose: 0,
      eyeColumn: relaxedActive ? 3 : 2,
    };
  }
  if (b >= 0.25) {
    const halfWeight: 0 | 1 = hasEyeHalfClose && !relaxedActive ? 1 : 0;
    return {
      phase: 'closing_half',
      blink: 0,
      eyeHalfClose: halfWeight,
      eyeColumn: relaxedActive || halfWeight === 1 ? 1 : 0,
    };
  }
  return {
    phase: 'open',
    blink: 0,
    eyeHalfClose: 0,
    eyeColumn: relaxedActive ? 1 : 0,
  };
}

/**
 * Chọn tối đa 1 cảm xúc mắt đang bật (`0 | 1`) theo ngưỡng TD9:
 * - `happy` dùng ngưỡng cao hơn (`0.65`) để tránh cười nhẹ khi nói bị híp mắt suốt câu.
 * - Các cảm xúc khác (`sad`, `surprised`, `relaxed`, `angry`) dùng ngưỡng `0.45`.
 */
export function resolveFace25dEmotion(
  emotions: Partial<Record<Face25dEmotionName, number>> | undefined,
  options: { emotionThreshold?: number; happySquintThreshold?: number } = {}
): Face25dEmotionName | null {
  if (!emotions) return null;
  const baseThreshold = clamp(options.emotionThreshold ?? FACE_25D_DEFAULT_EMOTION_THRESHOLD, 0.05, 1);
  const happyThreshold = clamp(options.happySquintThreshold ?? FACE_25D_HAPPY_SQUINT_THRESHOLD, 0.05, 1);

  let bestName: Face25dEmotionName | null = null;
  let bestScore = -1;

  for (const name of FACE_25D_EMOTION_NAMES) {
    const raw = emotions[name];
    if (raw === undefined || !Number.isFinite(raw)) continue;
    const threshold = name === 'happy' ? happyThreshold : baseThreshold;
    if (raw >= threshold && raw > bestScore) {
      bestScore = raw;
      bestName = name;
    }
  }
  return bestName;
}

/**
 * Chọn ô khẩu hình miệng theo quy tắc `argmax` + `Winner-Take-All` trên `Mat_Mouth` (TD4 & TD9):
 * - Nếu âm lượng thấp (`audioVolume < 0.06`) hoặc mọi nguyên âm `< 0.25`:
 *   về ô `khép miệng` (`neutral`, toàn bộ `0`), hoặc giữ ô miệng cảm xúc tĩnh (`mouthSmile`/`mouthFrown`)
 *   khi model có định nghĩa biểu cảm đó và đang có cảm xúc tương ứng.
 * - Ngược lại: chỉ bật DUY NHẤT 1 nguyên âm mạnh nhất trong `aa, ih, ou, ee, oh` bằng `1`,
 *   tắt sạch toàn bộ biểu cảm miệng còn lại về `0` (tránh cộng vectơ sai thành ô khác).
 */
export function resolveFace25dMouth(
  input: Face25dMouthInput | undefined,
  options: Face25dMouthOptions = {}
): Face25dMouthOutput {
  const weights: Record<Face25dMouthExpressionName, 0 | 1> = {
    aa: 0,
    ih: 0,
    ou: 0,
    ee: 0,
    oh: 0,
    mouthSmile: 0,
    mouthFrown: 0,
  };

  const visemeThreshold = clamp(options.visemeThreshold ?? FACE_25D_DEFAULT_VISEME_THRESHOLD, 0.01, 1);
  const audioThreshold = clamp(
    options.audioVolumeThreshold ?? FACE_25D_DEFAULT_AUDIO_VOLUME_THRESHOLD,
    0,
    1
  );

  const volumeTooLow =
    input?.audioVolume !== undefined &&
    Number.isFinite(input.audioVolume) &&
    input.audioVolume < audioThreshold;

  if (input && !volumeTooLow) {
    let bestViseme: Face25dVisemeName | null = null;
    let bestVal = -1;
    for (const v of FACE_25D_VISEME_NAMES) {
      const val = input[v];
      if (val !== undefined && Number.isFinite(val) && val >= visemeThreshold && val > bestVal) {
        bestVal = val;
        bestViseme = v;
      }
    }
    if (bestViseme) {
      weights[bestViseme] = 1;
      return { activeExpression: bestViseme, weights };
    }
  }

  // Miệng đang im lặng / âm lượng thấp → ưu tiên cảm xúc tĩnh nếu có, ngược lại khép miệng (`neutral`)
  if (options.activeEmotion === 'happy' && options.hasMouthSmile) {
    weights.mouthSmile = 1;
    return { activeExpression: 'mouthSmile', weights };
  }
  if (options.activeEmotion === 'sad' && options.hasMouthFrown) {
    weights.mouthFrown = 1;
    return { activeExpression: 'mouthFrown', weights };
  }

  return { activeExpression: null, weights };
}

/**
 * Tính độ dịch UV cho lớp tròng mắt riêng (`Mat_Iris`), bị kẹp chặt trong biên `±10%–15%` bề rộng mắt
 * (`maxShiftU <= 0.15`, `maxShiftV <= 0.12`) để tuyệt đối không lem rìa với `ClampToEdgeWrapping`.
 */
export function computeFace25dIrisUvOffset(
  input: Face25dIrisLookAtInput | undefined,
  config: Face25dIrisLookAtConfig = {}
): Face25dIrisUvOffset {
  if (!input) return { u: 0, v: 0 };

  const maxShiftU = clamp(
    config.maxShiftU ?? FACE_25D_ATLAS_SPEC.iris.defaultMaxShiftU,
    FACE_25D_ATLAS_SPEC.iris.minShiftFraction,
    FACE_25D_ATLAS_SPEC.iris.maxShiftU
  );
  const maxShiftV = clamp(
    config.maxShiftV ?? FACE_25D_ATLAS_SPEC.iris.defaultMaxShiftV,
    0.05,
    FACE_25D_ATLAS_SPEC.iris.maxShiftV
  );
  const maxYawDeg = Math.max(5, config.maxYawDeg ?? 35);
  const maxPitchDeg = Math.max(5, config.maxPitchDeg ?? 25);

  const nx =
    input.normalizedX !== undefined && Number.isFinite(input.normalizedX)
      ? clamp(input.normalizedX, -1, 1)
      : clamp((input.yawDeg ?? 0) / maxYawDeg, -1, 1);

  const ny =
    input.normalizedY !== undefined && Number.isFinite(input.normalizedY)
      ? clamp(input.normalizedY, -1, 1)
      : clamp((input.pitchDeg ?? 0) / maxPitchDeg, -1, 1);

  const signU = config.invertU ? -1 : 1;
  // glTF flipY=false: +V hướng xuống dưới ảnh, nên nhìn lên (ny > 0) dịch V âm
  const signV = config.invertV === false ? 1 : -1;

  return {
    u: clamp(nx * maxShiftU * signU, -maxShiftU, maxShiftU),
    v: clamp(ny * maxShiftV * signV, -maxShiftV, maxShiftV),
  };
}

/** Áp trực tiếp độ dịch UV lên các vật liệu lớp tròng mắt `Mat_Iris` (không bị `clearAppliedWeight` xoá). */
export function applyFace25dIrisUvOffset(
  irisMaterials: readonly Face25dMaterialLike[],
  offset: Face25dIrisUvOffset
): void {
  for (const mat of irisMaterials) {
    if (!mat.map) continue;
    mat.map.wrapS = CLAMP_TO_EDGE_WRAPPING;
    mat.map.wrapT = CLAMP_TO_EDGE_WRAPPING;
    mat.map.offset.set(offset.u, offset.v);
  }
}

/**
 * Kẹp góc xoay đầu `±25°` (yaw/pitch) và `±15°` (roll) trong động tác nghỉ khi model là Mặt 2.5D.
 * Với model thường (`isFace25d = false`, ví dụ Bellatrix k184), giữ nguyên tuyệt đối góc xoay đầu.
 */
export function clampFace25dIdleHeadRotation(
  headNode: Face25dHeadNodeLike | null | undefined,
  isFace25d: boolean,
  isIdleMotion: boolean,
  maxDeg: number = FACE_25D_IDLE_HEAD_MAX_DEG
): boolean {
  if (!headNode || !isFace25d || !isIdleMotion) return false;

  const maxRad = (clamp(maxDeg, 5, 45) * Math.PI) / 180;
  const maxRollRad = Math.min(maxRad, FACE_25D_IDLE_HEAD_ROLL_MAX_RAD);

  const euler = quaternionToEulerYXZ(headNode.quaternion);
  const clampedY = clamp(euler.y, -maxRad, maxRad);
  const clampedX = clamp(euler.x, -maxRad, maxRad);
  const clampedZ = clamp(euler.z, -maxRollRad, maxRollRad);

  const changed =
    Math.abs(clampedY - euler.y) > 1e-6 ||
    Math.abs(clampedX - euler.x) > 1e-6 ||
    Math.abs(clampedZ - euler.z) > 1e-6;

  if (changed) {
    const q = eulerYXZToQuaternion(clampedX, clampedY, clampedZ);
    if (typeof headNode.quaternion.set === 'function') {
      headNode.quaternion.set(q.x, q.y, q.z, q.w);
    } else {
      headNode.quaternion.x = q.x;
      headNode.quaternion.y = q.y;
      headNode.quaternion.z = q.z;
      headNode.quaternion.w = q.w;
    }
    if (headNode.rotation && typeof headNode.rotation.setFromQuaternion === 'function') {
      headNode.rotation.setFromQuaternion(headNode.quaternion, headNode.rotation.order);
    }
  }
  return changed;
}

export interface Face25dControllerOptions {
  blink?: Face25dBlinkConfig;
  irisLookAt?: Face25dIrisLookAtConfig;
  materials?: Face25dMaterialConfigOptions;
  visemeThreshold?: number;
  audioVolumeThreshold?: number;
  emotionThreshold?: number;
  happySquintThreshold?: number;
  idleHeadMaxDeg?: number;
}

/**
 * Bộ điều khiển hợp nhất mỗi khung hình cho Mặt 2.5D.
 * - `Face25dController.fromVrm(vrm)`: tự dò `textureTransformBind`; nếu là Bellatrix (`enabled=false`),
 *   không sửa bất kỳ vật liệu hay biểu cảm nào và `update()` lập tức thoát (no-op).
 */
export class Face25dController {
  readonly detection: Face25dDetectionResult;
  readonly blinkController: Face25dBlinkController;
  private readonly vrm: Face25dVrmLike | null;
  private readonly options: Face25dControllerOptions;
  private currentIrisU = 0;
  private currentIrisV = 0;

  private constructor(
    vrm: Face25dVrmLike | null,
    detection: Face25dDetectionResult,
    options: Face25dControllerOptions
  ) {
    this.vrm = vrm;
    this.detection = detection;
    this.options = options;
    this.blinkController = new Face25dBlinkController(options.blink);
    if (vrm && detection.enabled) {
      configureFace25dMaterials(vrm, detection, options.materials);
    }
  }

  static fromVrm(
    vrm: Face25dVrmLike | null | undefined,
    options: Face25dControllerOptions = {}
  ): Face25dController {
    const detection = detectFace25dModel(vrm);
    return new Face25dController(vrm ?? null, detection, options);
  }

  get enabled(): boolean {
    return this.detection.enabled;
  }

  reset(): void {
    this.blinkController.reset();
    this.currentIrisU = 0;
    this.currentIrisV = 0;
    if (this.detection.enabled) {
      applyFace25dIrisUvOffset(this.detection.irisMaterials, { u: 0, v: 0 });
    }
  }

  update(dt: number, input: Face25dFrameInput = {}): Face25dFrameTelemetry {
    if (!this.detection.enabled || !this.vrm?.expressionManager) {
      return {
        enabled: false,
        activeEmotion: null,
        blinkBlocked: false,
        blink: { phase: 'open', blink: 0, eyeHalfClose: 0, eyeColumn: 0 },
        mouth: resolveFace25dMouth(undefined),
        irisUv: { u: 0, v: 0 },
        headClamped: false,
        appliedWeights: {},
      };
    }

    const em = this.vrm.expressionManager;
    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;

    // 1. Chọn cảm xúc mắt nhị phân (tối đa 1 cảm xúc để không cộng hàng lệch ô)
    const activeEmotion = resolveFace25dEmotion(input.emotions, {
      emotionThreshold: this.options.emotionThreshold,
      happySquintThreshold: this.options.happySquintThreshold,
    });
    const blinkBlocked = activeEmotion !== null && BLOCK_BLINK_EMOTIONS.has(activeEmotion);

    // 2. Chớp mắt 3 nấc nhị phân (bị chặn khi `happy`/`angry` đặt `overrideBlink: 'block'`)
    const blinkOut = this.blinkController.step(safeDt, {
      blocked: blinkBlocked,
      relaxedActive: activeEmotion === 'relaxed',
      hasEyeHalfClose: this.detection.hasEyeHalfClose,
      externalBlink: input.externalBlink,
      disableAutoBlink: input.disableAutoBlink,
    });

    // 3. Khẩu hình argmax + Winner-Take-All trên `Mat_Mouth`
    const mouthOut = resolveFace25dMouth(input.visemes, {
      visemeThreshold: this.options.visemeThreshold,
      audioVolumeThreshold: this.options.audioVolumeThreshold,
      activeEmotion,
      hasMouthSmile: this.detection.hasMouthSmile,
      hasMouthFrown: this.detection.hasMouthFrown,
    });

    // 4. Ghi trọng số NHỊ PHÂN cứng `0 | 1` vào `VRMExpressionManager` (khắc phục ngưỡng `< 1` của three-vrm)
    const appliedWeights: Record<string, 0 | 1> = {};
    const setBinary = (name: string, weight: 0 | 1): void => {
      appliedWeights[name] = weight;
      em.setValue(name, weight);
    };

    for (const emo of FACE_25D_EMOTION_NAMES) {
      setBinary(emo, activeEmotion === emo ? 1 : 0);
    }
    setBinary('blink', blinkOut.blink);
    setBinary('blinkLeft', 0);
    setBinary('blinkRight', 0);
    if (this.detection.hasEyeHalfClose) {
      setBinary('eyeHalfClose', blinkOut.eyeHalfClose);
    }
    for (const mouthExpr of FACE_25D_MOUTH_EXPRESSIONS) {
      if (mouthExpr === 'mouthSmile' && !this.detection.hasMouthSmile) continue;
      if (mouthExpr === 'mouthFrown' && !this.detection.hasMouthFrown) continue;
      setBinary(mouthExpr, mouthOut.weights[mouthExpr]);
    }

    // 5. Hướng nhìn bằng dịch UV lớp tròng mắt `Mat_Iris` (±10..15% bề rộng mắt)
    const targetIris = computeFace25dIrisUvOffset(input.lookAt, this.options.irisLookAt);
    const tau = Math.max(0, this.options.irisLookAt?.smoothTauS ?? 0.07);
    const alpha = tau <= 1e-4 || safeDt === 0 ? 1 : 1 - Math.exp(-safeDt / tau);
    this.currentIrisU += (targetIris.u - this.currentIrisU) * alpha;
    this.currentIrisV += (targetIris.v - this.currentIrisV) * alpha;
    const irisUv: Face25dIrisUvOffset = { u: this.currentIrisU, v: this.currentIrisV };
    applyFace25dIrisUvOffset(this.detection.irisMaterials, irisUv);

    // 6. Kẹp góc xoay đầu ±25° khi đang ở động tác nghỉ trên Mặt 2.5D
    const headNode =
      input.headNode ??
      this.vrm.humanoid?.getNormalizedBoneNode?.('head') ??
      this.vrm.humanoid?.getRawBoneNode?.('head') ??
      null;
    const headClamped = clampFace25dIdleHeadRotation(
      headNode,
      true,
      input.isIdleMotion === true,
      this.options.idleHeadMaxDeg ?? FACE_25D_IDLE_HEAD_MAX_DEG
    );

    return {
      enabled: true,
      activeEmotion,
      blinkBlocked,
      blink: blinkOut,
      mouth: mouthOut,
      irisUv,
      headClamped,
      appliedWeights,
    };
  }
}
