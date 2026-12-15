/**
 * cupCameraFraming.ts — Khung hình thích ứng bán thân / toàn thân cho trang Cốc (KA12)
 * ====================================================================================
 * - Thuần TypeScript, 0 phụ thuộc `three` / DOM runtime (bảo toàn tách gói K17: `dist/cup.html` giữ 0 `vendor-three`).
 * - Gom điểm chọn khung mặc định vào đúng một hằng số `CUP_DEFAULT_FRAMING_BY_PROFILE` theo hồ sơ hiển thị:
 *   - `'default'` (PC / `?profile=pc`): mặc định `'bust'` (bán thân đầu–hông, FOV 22°).
 *   - `'pi'` (Raspberry Pi 5): giữ nguyên `'full'` (toàn thân, FOV 30°) cho tới khi chốt số đo thực tế K232;
 *     sau K232 chỉ cần đổi một dòng `pi: 'bust'` tại đây.
 * - Khi ở chế độ `'bust'` và phát bất kỳ chuyển động toàn thân nào (`lyra_walk`, `lyra_run`,
 *   `lyra_jump_small`, `lyra_come_closer`, `lyra_step_back` hoặc trạng thái nhấc/thả `dangle`),
 *   máy ảnh lùi mượt ra toàn thân (FOV 30°) theo đường cong `smootherstep` (K210); khi kết thúc,
 *   giữ toàn thân thêm `0,6 s` rồi thu mượt về bán thân.
 * - Khung bán thân đặt máy ảnh nhìn song song trục `-Z` (`target.y === position.y`), nên tương thích
 *   liền mạch 100% với phép chiếu lệch trục Kooima của KD16 cả khi thị sai BẬT lẫn TẮT.
 */

import { smootherstep } from '../utils/avatarMotionSoftener';
import type { Vec3Mm } from './cupOffAxisParallax';
import {
  DEFAULT_AVATAR_CAMERA_POSITION,
  DEFAULT_AVATAR_CAMERA_TARGET,
  type CameraFramingPose,
} from './cupParallaxWiring';
import type { CupRenderProfileName } from './cupRenderProfile';

export type CupCameraFramingMode = 'full' | 'bust';
export type CupCoolRimMode = 'default' | 'cool';

/** Tham số URL & thẻ meta chọn khung hình (khớp `?frame=full|bust` của KA20). */
export const CUP_CAMERA_FRAMING_QUERY_PARAM = 'frame';
export const CUP_CAMERA_FRAMING_META_NAME = 'liva-cup-frame';

/** Tham số URL & thẻ meta điều khiển đèn viền lạnh mức vừa (KA12 / KA4). */
export const CUP_COOL_RIM_QUERY_PARAM = 'rim';
export const CUP_COOL_RIM_META_NAME = 'liva-cup-rim';

/**
 * Hằng số DUY NHẤT chọn khung hình mặc định theo hồ sơ hiển thị của trang Cốc (KA12).
 * - PC (`'default'`): `'bust'` (bán thân đầu–hông, FOV 22°).
 * - Pi (`'pi'`): giữ `'full'` (toàn thân, FOV 30°) tới khi chốt số đo K232 — sau đó đổi bằng một dòng.
 */
export const CUP_DEFAULT_FRAMING_BY_PROFILE: Readonly<
  Record<CupRenderProfileName, CupCameraFramingMode>
> = Object.freeze({
  default: 'bust',
  pi: 'full',
});

/** Bật đèn viền lạnh mức vừa (1,5–2,0) làm mặc định cho khung bán thân trên PC (xác nhận qua ảnh A/B KA12). */
export const CUP_COOL_RIM_DEFAULT_ENABLED = true;

/** Góc nhìn dọc (độ) cho khung toàn thân (gốc app) và khung bán thân (KA12 / KA4). */
export const CUP_FULL_CAMERA_FOV_DEG = 30;
export const CUP_BUST_CAMERA_FOV_DEG = 22;

/**
 * Khoảng cách `z` và cao độ `y` tính trên 1 đơn vị `avatarScale` cho khung bán thân (đầu–hông ở FOV 22°).
 * Hiệu chuẩn từ số đo KA4 (`z ≈ 3,71 m`, `y ≈ 1,25 m`) và kiểm mắt thực tế ở 810×1800 trên Bellatrix `to15`
 * (`3,55` / `1,23`: đỉnh tóc cách mép trên ~20%, hông trên cụm nút nói, hai tay còn ~7% lề mỗi bên).
 */
export const CUP_BUST_CAMERA_DISTANCE_PER_SCALE = 3.55;
export const CUP_BUST_CAMERA_HEIGHT_PER_SCALE = 1.23;

/** Thời lượng lùi mượt từ bán thân → toàn thân (giây). */
export const CUP_FRAMING_PULLBACK_IN_S = 0.45;
/** Độ trễ giữ toàn thân sau khi kết thúc di chuyển/nhấc-thả trước khi thu về bán thân (giây). */
export const CUP_FRAMING_RETURN_DELAY_S = 0.6;
/** Thời lượng thu mượt từ toàn thân → bán thân (giây). */
export const CUP_FRAMING_RETURN_S = 0.65;

/** Các trạng thái locomotion buộc máy ảnh lùi ra toàn thân. */
export const FULL_BODY_PULLBACK_LOCOMOTION_STATES = Object.freeze([
  'walk',
  'run',
  'jump',
  'dangle',
] as const);

/** Các khoá/tên clip cử chỉ bước hoặc di chuyển buộc máy ảnh lùi ra toàn thân. */
export const FULL_BODY_PULLBACK_GESTURES = Object.freeze([
  'walk',
  'run',
  'jump',
  'jump_small',
  'come_closer',
  'step_back',
  'lyra_walk',
  'lyra_run',
  'lyra_jump_small',
  'lyra_come_closer',
  'lyra_step_back',
] as const);

const FULL_BODY_LOCOMOTION_SET = new Set<string>(FULL_BODY_PULLBACK_LOCOMOTION_STATES);
const FULL_BODY_GESTURE_SET = new Set<string>(FULL_BODY_PULLBACK_GESTURES);

export interface CupCameraFramingPose extends CameraFramingPose {
  readonly fov: number;
}

export interface AdaptiveCameraFramingConfig {
  readonly pullbackInDurationS?: number;
  readonly returnDelayS?: number;
  readonly returnDurationS?: number;
  readonly bustFovDeg?: number;
  readonly fullFovDeg?: number;
  readonly bustDistancePerScale?: number;
  readonly bustHeightPerScale?: number;
}

export interface AdaptiveCameraFramingInput {
  readonly locomotionState?: string | null;
  readonly activeGesture?: string | null;
  readonly dangleActive?: boolean;
  readonly rootPosition?: Vec3Mm | null;
  readonly avatarScale?: number;
}

export interface CupCameraFramingSnapshot {
  readonly configuredMode: CupCameraFramingMode;
  readonly activeFrame: CupCameraFramingMode;
  readonly fullBodyRequested: boolean;
  readonly pullbackProgress: number;
  readonly pullbackWeight: number;
  readonly returnDelayRemainingS: number;
  readonly transitioning: boolean;
  readonly pose: CupCameraFramingPose;
}

export interface AdaptiveCameraFramingController {
  getMode: () => CupCameraFramingMode;
  setMode: (mode: CupCameraFramingMode) => void;
  isTransitioning: () => boolean;
  update: (deltaS: number, input?: AdaptiveCameraFramingInput) => CupCameraFramingSnapshot;
  getSnapshot: () => CupCameraFramingSnapshot;
  reset: () => void;
}

export function parseCupCameraFramingMode(
  raw: string | null | undefined,
): CupCameraFramingMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'bust' || normalized === 'ban-than') return 'bust';
  if (normalized === 'full' || normalized === 'toan-than') return 'full';
  return null;
}

export function parseCupCoolRimMode(raw: string | null | undefined): CupCoolRimMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'cool' || normalized === '1' || normalized === 'true' || normalized === 'on') {
    return 'cool';
  }
  if (
    normalized === 'default' ||
    normalized === '327' ||
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'off'
  ) {
    return 'default';
  }
  return null;
}

function readMetaContent(
  explicit: string | null | undefined,
  metaName: string,
  docOption: Document | null | undefined,
): string | null {
  if (explicit !== undefined) {
    return explicit;
  }
  const doc = docOption ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  return doc.querySelector(`meta[name="${metaName}"]`)?.getAttribute('content') ?? null;
}

function readSearchString(searchOption: string | null | undefined): string {
  if (searchOption !== undefined) {
    return searchOption ?? '';
  }
  return typeof window !== 'undefined' ? (window.location?.search ?? '') : '';
}

/**
 * Phân giải chế độ khung hình của trang Cốc theo thứ tự ưu tiên:
 * 1. `frameProp` (nếu truyền hợp lệ);
 * 2. Tham số URL `?frame=bust|full` (khớp KA20);
 * 3. Thẻ `<meta name="liva-cup-frame" content="bust|full">`;
 * 4. Hằng mặc định theo hồ sơ `CUP_DEFAULT_FRAMING_BY_PROFILE[profile]` (PC = `'bust'`, Pi = `'full'`).
 */
export function resolveCupCameraFraming(options: {
  readonly profile: CupRenderProfileName;
  readonly frameProp?: CupCameraFramingMode | string | null;
  readonly search?: string | null;
  readonly metaContent?: string | null;
  readonly doc?: Document | null;
}): CupCameraFramingMode {
  const fromProp = parseCupCameraFramingMode(options.frameProp);
  if (fromProp !== null) return fromProp;

  const search = readSearchString(options.search);
  if (search) {
    const fromQuery = parseCupCameraFramingMode(
      new URLSearchParams(search).get(CUP_CAMERA_FRAMING_QUERY_PARAM),
    );
    if (fromQuery !== null) return fromQuery;
  }

  const fromMeta = parseCupCameraFramingMode(
    readMetaContent(options.metaContent, CUP_CAMERA_FRAMING_META_NAME, options.doc),
  );
  if (fromMeta !== null) return fromMeta;

  return CUP_DEFAULT_FRAMING_BY_PROFILE[options.profile];
}

/**
 * Xác định bật/tắt đèn viền lạnh mức vừa cho trang Cốc (KA12):
 * - Hồ sơ `'pi'` mặc định TẮT để không tăng tải shader trên Pi 5 (vẫn có thể thử nghiệm qua `?rim=cool`).
 * - Hồ sơ `'default'` (PC) mặc định bật khi khung `'bust'` và `CUP_COOL_RIM_DEFAULT_ENABLED = true`,
 *   có thể đối chứng trước/sau trực tiếp với `#327` qua `?rim=default` / `?rim=cool`.
 */
export function resolveCupCoolRimEnabled(options: {
  readonly profile: CupRenderProfileName;
  readonly framing: CupCameraFramingMode;
  readonly rimProp?: boolean | CupCoolRimMode | string | null;
  readonly search?: string | null;
  readonly metaContent?: string | null;
  readonly doc?: Document | null;
}): boolean {
  if (typeof options.rimProp === 'boolean') {
    return options.rimProp;
  }
  const fromProp = parseCupCoolRimMode(options.rimProp);
  if (fromProp !== null) return fromProp === 'cool';

  const search = readSearchString(options.search);
  if (search) {
    const fromQuery = parseCupCoolRimMode(
      new URLSearchParams(search).get(CUP_COOL_RIM_QUERY_PARAM),
    );
    if (fromQuery !== null) return fromQuery === 'cool';
  }

  const fromMeta = parseCupCoolRimMode(
    readMetaContent(options.metaContent, CUP_COOL_RIM_META_NAME, options.doc),
  );
  if (fromMeta !== null) return fromMeta === 'cool';

  if (options.profile === 'pi') return false;
  return options.framing === 'bust' && CUP_COOL_RIM_DEFAULT_ENABLED;
}

/** Kiểm tra xem trạng thái hoạt ảnh hiện tại có cần lùi máy ảnh ra toàn thân không. */
export function requiresFullBodyFraming(input?: {
  readonly locomotionState?: string | null;
  readonly activeGesture?: string | null;
  readonly dangleActive?: boolean;
}): boolean {
  if (!input) return false;
  if (input.dangleActive === true) return true;
  if (typeof input.locomotionState === 'string') {
    const state = input.locomotionState.trim().toLowerCase();
    if (FULL_BODY_LOCOMOTION_SET.has(state)) return true;
  }
  if (typeof input.activeGesture === 'string') {
    const gesture = input.activeGesture.trim().toLowerCase();
    if (FULL_BODY_GESTURE_SET.has(gesture)) return true;
  }
  return false;
}

/** Tư thế máy ảnh toàn thân chuẩn (khớp 100% hằng gốc của app). */
export function computeFullCameraPose(
  fullFovDeg: number = CUP_FULL_CAMERA_FOV_DEG,
): CupCameraFramingPose {
  const fov = Number.isFinite(fullFovDeg) && fullFovDeg > 0 ? fullFovDeg : CUP_FULL_CAMERA_FOV_DEG;
  return {
    position: { ...DEFAULT_AVATAR_CAMERA_POSITION },
    target: { ...DEFAULT_AVATAR_CAMERA_TARGET },
    fov,
  };
}

/**
 * Tính tư thế máy ảnh bán thân (đầu–hông, FOV 22°) bám theo gốc nhân vật (`avatarRoot`) và `avatarScale`.
 * Đặt `target.y === position.y` (nhìn ngang song song trục `-Z`) để khi bật/tắt thị sai KD16
 * không xảy ra bước nhảy góc nghiêng nào.
 */
export function computeBustCameraPose(options?: {
  readonly rootPosition?: Vec3Mm | null;
  readonly avatarScale?: number;
  readonly bustFovDeg?: number;
  readonly bustDistancePerScale?: number;
  readonly bustHeightPerScale?: number;
}): CupCameraFramingPose {
  const scale =
    typeof options?.avatarScale === 'number' &&
    Number.isFinite(options.avatarScale) &&
    options.avatarScale > 0.05
      ? options.avatarScale
      : 0.72;
  const rootX =
    typeof options?.rootPosition?.x === 'number' && Number.isFinite(options.rootPosition.x)
      ? options.rootPosition.x
      : 0;
  const rootY =
    typeof options?.rootPosition?.y === 'number' && Number.isFinite(options.rootPosition.y)
      ? options.rootPosition.y
      : -0.38;
  const rootZ =
    typeof options?.rootPosition?.z === 'number' && Number.isFinite(options.rootPosition.z)
      ? options.rootPosition.z
      : 0;

  const distPerScale =
    typeof options?.bustDistancePerScale === 'number' &&
    Number.isFinite(options.bustDistancePerScale) &&
    options.bustDistancePerScale > 0
      ? options.bustDistancePerScale
      : CUP_BUST_CAMERA_DISTANCE_PER_SCALE;
  const heightPerScale =
    typeof options?.bustHeightPerScale === 'number' &&
    Number.isFinite(options.bustHeightPerScale) &&
    options.bustHeightPerScale > 0
      ? options.bustHeightPerScale
      : CUP_BUST_CAMERA_HEIGHT_PER_SCALE;
  const fov =
    typeof options?.bustFovDeg === 'number' &&
    Number.isFinite(options.bustFovDeg) &&
    options.bustFovDeg > 0
      ? options.bustFovDeg
      : CUP_BUST_CAMERA_FOV_DEG;

  const focusY = rootY + heightPerScale * scale;
  const camZ = rootZ + distPerScale * scale;
  return {
    position: { x: rootX, y: focusY, z: camZ },
    target: { x: rootX, y: focusY, z: rootZ },
    fov,
  };
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function blendCameraPoses(
  bustPose: CupCameraFramingPose,
  fullPose: CupCameraFramingPose,
  weight: number,
): CupCameraFramingPose {
  const w = Math.max(0, Math.min(1, weight));
  if (w <= 0) return bustPose;
  if (w >= 1) return fullPose;
  return {
    position: {
      x: lerpNum(bustPose.position.x, fullPose.position.x, w),
      y: lerpNum(bustPose.position.y, fullPose.position.y, w),
      z: lerpNum(bustPose.position.z, fullPose.position.z, w),
    },
    target: {
      x: lerpNum(bustPose.target.x, fullPose.target.x, w),
      y: lerpNum(bustPose.target.y, fullPose.target.y, w),
      z: lerpNum(bustPose.target.z, fullPose.target.z, w),
    },
    fov: lerpNum(bustPose.fov, fullPose.fov, w),
  };
}

/**
 * Bộ điều khiển khung hình thích ứng KA12 (`smootherstep` C² + độ trễ `0,6 s` khi quay về bán thân).
 * Khi `mode === 'full'`, luôn cố định tư thế toàn thân gốc với chi phí gần bằng 0.
 */
export function createAdaptiveCameraFramingController(
  initialMode: CupCameraFramingMode = 'full',
  config: AdaptiveCameraFramingConfig = {},
): AdaptiveCameraFramingController {
  const pullbackInDurationS =
    typeof config.pullbackInDurationS === 'number' &&
    Number.isFinite(config.pullbackInDurationS) &&
    config.pullbackInDurationS > 0
      ? config.pullbackInDurationS
      : CUP_FRAMING_PULLBACK_IN_S;
  const returnDelayS =
    typeof config.returnDelayS === 'number' &&
    Number.isFinite(config.returnDelayS) &&
    config.returnDelayS >= 0
      ? config.returnDelayS
      : CUP_FRAMING_RETURN_DELAY_S;
  const returnDurationS =
    typeof config.returnDurationS === 'number' &&
    Number.isFinite(config.returnDurationS) &&
    config.returnDurationS > 0
      ? config.returnDurationS
      : CUP_FRAMING_RETURN_S;
  const fullFovDeg =
    typeof config.fullFovDeg === 'number' &&
    Number.isFinite(config.fullFovDeg) &&
    config.fullFovDeg > 0
      ? config.fullFovDeg
      : CUP_FULL_CAMERA_FOV_DEG;
  const bustFovDeg =
    typeof config.bustFovDeg === 'number' &&
    Number.isFinite(config.bustFovDeg) &&
    config.bustFovDeg > 0
      ? config.bustFovDeg
      : CUP_BUST_CAMERA_FOV_DEG;
  const bustDistancePerScale = config.bustDistancePerScale ?? CUP_BUST_CAMERA_DISTANCE_PER_SCALE;
  const bustHeightPerScale = config.bustHeightPerScale ?? CUP_BUST_CAMERA_HEIGHT_PER_SCALE;

  let configuredMode: CupCameraFramingMode = initialMode === 'bust' ? 'bust' : 'full';
  let pullbackProgress = configuredMode === 'full' ? 1 : 0;
  let settleTimerS = 0;
  let lastFullBodyRequested = false;

  const buildSnapshot = (input?: AdaptiveCameraFramingInput): CupCameraFramingSnapshot => {
    const fullPose = computeFullCameraPose(fullFovDeg);
    if (configuredMode === 'full') {
      return {
        configuredMode: 'full',
        activeFrame: 'full',
        fullBodyRequested: lastFullBodyRequested,
        pullbackProgress: 1,
        pullbackWeight: 1,
        returnDelayRemainingS: 0,
        transitioning: false,
        pose: fullPose,
      };
    }

    const bustPose = computeBustCameraPose({
      rootPosition: input?.rootPosition,
      avatarScale: input?.avatarScale,
      bustFovDeg,
      bustDistancePerScale,
      bustHeightPerScale,
    });
    const weight = smootherstep(pullbackProgress);
    const delayRemaining =
      !lastFullBodyRequested && pullbackProgress > 0
        ? Math.max(0, returnDelayS - settleTimerS)
        : 0;
    const transitioning =
      (lastFullBodyRequested && pullbackProgress < 1) ||
      (!lastFullBodyRequested && pullbackProgress > 0);

    return {
      configuredMode: 'bust',
      activeFrame: weight >= 0.5 ? 'full' : 'bust',
      fullBodyRequested: lastFullBodyRequested,
      pullbackProgress,
      pullbackWeight: weight,
      returnDelayRemainingS: delayRemaining,
      transitioning,
      pose: blendCameraPoses(bustPose, fullPose, weight),
    };
  };

  let lastSnapshot: CupCameraFramingSnapshot = buildSnapshot();

  function setMode(mode: CupCameraFramingMode): void {
    const normalized: CupCameraFramingMode = mode === 'bust' ? 'bust' : 'full';
    configuredMode = normalized;
    pullbackProgress = normalized === 'full' ? 1 : 0;
    settleTimerS = 0;
    lastFullBodyRequested = false;
    lastSnapshot = buildSnapshot();
  }

  function reset(): void {
    setMode(configuredMode);
  }

  function update(deltaS: number, input?: AdaptiveCameraFramingInput): CupCameraFramingSnapshot {
    const safeDelta = Number.isFinite(deltaS) && deltaS > 0 ? Math.min(deltaS, 0.25) : 0;
    lastFullBodyRequested = requiresFullBodyFraming(input);

    if (configuredMode === 'full') {
      pullbackProgress = 1;
      settleTimerS = 0;
      lastSnapshot = buildSnapshot(input);
      return lastSnapshot;
    }

    if (lastFullBodyRequested) {
      settleTimerS = 0;
      if (safeDelta > 0 && pullbackProgress < 1) {
        pullbackProgress = Math.min(1, pullbackProgress + safeDelta / pullbackInDurationS);
      }
    } else if (pullbackProgress > 0 && safeDelta > 0) {
      if (settleTimerS < returnDelayS) {
        settleTimerS += safeDelta;
        if (settleTimerS > returnDelayS) {
          const excessS = settleTimerS - returnDelayS;
          settleTimerS = returnDelayS;
          pullbackProgress = Math.max(0, pullbackProgress - excessS / returnDurationS);
        }
      } else {
        pullbackProgress = Math.max(0, pullbackProgress - safeDelta / returnDurationS);
      }
    } else if (pullbackProgress <= 0) {
      settleTimerS = 0;
    }

    lastSnapshot = buildSnapshot(input);
    return lastSnapshot;
  }

  return {
    getMode: () => configuredMode,
    setMode,
    isTransitioning: () => lastSnapshot.transitioning,
    update,
    getSnapshot: () => lastSnapshot,
    reset,
  };
}
