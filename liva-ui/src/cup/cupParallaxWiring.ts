/**
 * cupParallaxWiring.ts — Nối mô-đun thị sai lệch trục `cupOffAxisParallax` vào trang Cốc & trình vẽ 3D (KD16 / A8)
 * ==============================================================================================================
 * - Thuần TypeScript, 0 phụ thuộc `three` / DOM runtime (bảo toàn tách gói K17: `dist/cup.html` giữ 0 `vendor-three`).
 * - Cờ bật/tắt mặc định TẮT (`false`): chỉ kích hoạt khi truyền tường minh prop `parallaxEnabled=true`,
 *   tham số URL `?parallax=1`, hoặc thẻ `<meta name="liva-cup-parallax" content="1">`.
 * - Bảo toàn tuyệt đối chế độ mặc định: khi tắt hoặc bị chặn riêng tư, trình vẽ giữ nguyên máy ảnh đối xứng gốc.
 */

import type { FaceTrackingData } from '../composables/useFaceTracking';
import {
  buildOffAxisProjectionMatrix,
  clamp,
  DEFAULT_CUP_OFF_AXIS_CONFIG,
  faceObservationFromNormalized,
  type CupCameraMountConfig,
  type CupOffAxisConfig,
  type CupParallaxFrameOutput,
  type FaceDetectionFrame,
  type GazeRigOutput,
  type Vec3Mm,
} from './cupOffAxisParallax';

export const CUP_PARALLAX_QUERY_PARAM = 'parallax';
export const CUP_PARALLAX_META_NAME = 'liva-cup-parallax';
export const DEFAULT_CUP_PARALLAX_ENABLED = false;

/** Vị trí, điểm nhìn & góc nhìn máy ảnh mặc định của `avatarWorker.ts` / `use3DModel.ts`. */
export const DEFAULT_AVATAR_CAMERA_POSITION: Vec3Mm = { x: 0, y: 1.05, z: 5.8 };
export const DEFAULT_AVATAR_CAMERA_TARGET: Vec3Mm = { x: 0, y: 1.0, z: 0 };
export const DEFAULT_AVATAR_CAMERA_FOV_DEG = 30;

/** Tư thế máy ảnh nền (toàn thân / bán thân / nội suy thích ứng KA12) làm cơ sở cho cả tắt và bật thị sai. */
export interface CameraFramingPose {
  readonly position: Vec3Mm;
  readonly target: Vec3Mm;
  readonly fov?: number;
}

export interface CupCameraParallaxPayload {
  /** `true` khi có độ lệch thị sai cần áp vào máy ảnh; `false` để khôi phục máy ảnh đối xứng gốc. */
  readonly active: boolean;
  /** Vị trí mắt hiệu dụng trong hệ màn hình Cốc (mm) do `CupOffAxisParallaxController` tính. */
  readonly effectiveEyeMm: Vec3Mm;
  /** Khoảng cách mắt mặc định (mm) dùng làm điểm chuẩn `z` tương ứng vị trí máy ảnh gốc. */
  readonly defaultViewerZMm: number;
  /** Chiều cao vùng hiển thị thực của màn Cốc (mm) để quy đổi mm → đơn vị cảnh Three.js. */
  readonly screenHeightMm: number;
  /** Trọng số trộn thị sai hiện hành [0..1] (chỉ để giám sát / chuẩn đoán). */
  readonly parallaxWeight: number;
}

export interface WorkerOffAxisCameraTransform {
  readonly position: Vec3Mm;
  readonly projectionMatrix: readonly number[];
}

export interface OffAxisCameraLike {
  aspect: number;
  fov: number;
  near?: number;
  far?: number;
  position: { set: (x: number, y: number, z: number) => unknown };
  lookAt: (x: number, y: number, z: number) => unknown;
  updateProjectionMatrix: () => unknown;
  quaternion?: { set?: (x: number, y: number, z: number, w: number) => unknown; identity?: () => unknown };
  projectionMatrix?: { fromArray: (array: ArrayLike<number>) => unknown };
  projectionMatrixInverse?: {
    copy: (m: unknown) => { invert: () => unknown };
  };
}

/**
 * Áp trạng thái thị sai lệch trục (hoặc khôi phục máy ảnh đối xứng theo tư thế `framing` hiện hành) lên `THREE.PerspectiveCamera`.
 * Không import runtime `three` (thuần cấu trúc) để giữ sạch tách gói K17 (`dist/cup.html` 0 `vendor-three`).
 * Khi không truyền `framing`, giữ nguyên 100% vị trí/điểm nhìn mặc định toàn thân (`DEFAULT_AVATAR_CAMERA_*`).
 */
export function applyCameraProjectionWithParallax(
  camera: OffAxisCameraLike,
  payload: CupCameraParallaxPayload | null,
  view: { readonly width: number; readonly height: number },
  framing?: CameraFramingPose | null,
): void {
  const basePosition = framing?.position ?? DEFAULT_AVATAR_CAMERA_POSITION;
  const baseTarget = framing?.target ?? DEFAULT_AVATAR_CAMERA_TARGET;
  if (typeof framing?.fov === 'number' && Number.isFinite(framing.fov) && framing.fov > 0) {
    camera.fov = framing.fov;
  }

  if (!payload || !payload.active) {
    camera.position.set(basePosition.x, basePosition.y, basePosition.z);
    camera.lookAt(baseTarget.x, baseTarget.y, baseTarget.z);
    camera.updateProjectionMatrix();
    return;
  }

  const effectiveViewHeight = framing
    ? 2 * Math.abs(basePosition.z) * Math.tan((camera.fov * Math.PI) / 360)
    : view.height;
  const effectiveViewWidth = framing
    ? effectiveViewHeight * (Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1)
    : view.width;

  const transform = computeWorkerOffAxisCameraTransform({
    basePosition,
    viewWidth: effectiveViewWidth,
    viewHeight: effectiveViewHeight,
    near: typeof camera.near === 'number' ? camera.near : 0.1,
    far: typeof camera.far === 'number' ? camera.far : 20,
    effectiveEyeMm: payload.effectiveEyeMm,
    defaultViewerZMm: payload.defaultViewerZMm,
    screenHeightMm: payload.screenHeightMm,
  });

  camera.position.set(transform.position.x, transform.position.y, transform.position.z);
  if (typeof camera.quaternion?.identity === 'function') {
    camera.quaternion.identity();
  } else if (typeof camera.quaternion?.set === 'function') {
    camera.quaternion.set(0, 0, 0, 1);
  }
  camera.projectionMatrix?.fromArray(transform.projectionMatrix);
  if (camera.projectionMatrixInverse && camera.projectionMatrix) {
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }
}

function parseParallaxFlagValue(raw: string | null | undefined): boolean | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === '1' || normalized === 'true' || normalized === 'on') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'off') return false;
  return null;
}

/**
 * Xác định cờ bật thị sai trang Cốc (mặc định **TẮT** — `false`).
 * Thứ tự ưu tiên: prop tường minh → query `?parallax=` → `<meta name="liva-cup-parallax">` → `false`.
 */
export function resolveCupParallaxEnabled(options?: {
  readonly prop?: boolean;
  readonly search?: string;
  readonly metaContent?: string | null;
}): boolean {
  if (typeof options?.prop === 'boolean') {
    return options.prop;
  }

  const search =
    options?.search !== undefined
      ? options.search
      : typeof window !== 'undefined' && window.location?.search
        ? window.location.search
        : '';
  if (search) {
    const queryParsed = parseParallaxFlagValue(
      new URLSearchParams(search).get(CUP_PARALLAX_QUERY_PARAM),
    );
    if (queryParsed !== null) {
      return queryParsed;
    }
  }

  let metaRaw = options?.metaContent;
  if (metaRaw === undefined && typeof document !== 'undefined') {
    metaRaw =
      document
        .querySelector(`meta[name="${CUP_PARALLAX_META_NAME}"]`)
        ?.getAttribute('content') ?? null;
  }
  const metaParsed = parseParallaxFlagValue(metaRaw);
  if (metaParsed !== null) {
    return metaParsed;
  }

  return DEFAULT_CUP_PARALLAX_ENABLED;
}

/**
 * Chuyển kết quả dò mặt thô từ `useFaceTracking` sang `FaceDetectionFrame` cho `CupOffAxisParallaxController`.
 * Dùng trực tiếp toạ độ hộp mặt chuẩn hoá trong hệ ảnh camera (pinhole), tuyệt đối không qua `cupGazeFilter`.
 */
export function extractParallaxDetectionFromFaceData(
  data: FaceTrackingData | null | undefined,
  nowMs: number,
  cameraMount: CupCameraMountConfig = DEFAULT_CUP_OFF_AXIS_CONFIG.camera,
  averageFaceWidthMm: number = DEFAULT_CUP_OFF_AXIS_CONFIG.averageFaceWidthMm,
  assumedViewerDistanceMm: number = DEFAULT_CUP_OFF_AXIS_CONFIG.assumedViewerDistanceMm,
): FaceDetectionFrame {
  const timestampMs = Number.isFinite(nowMs) ? nowMs : 0;
  if (!data?.isDetected) {
    return { timestampMs, faces: [] };
  }
  const box = data.faceBox;
  const centerX = box && Number.isFinite(box.centerX) ? box.centerX : 0.5;
  const centerY = box && Number.isFinite(box.centerY) ? box.centerY : 0.5;
  const faceWidth =
    box && typeof box.faceWidth === 'number' && Number.isFinite(box.faceWidth) && box.faceWidth > 0
      ? box.faceWidth
      : undefined;
  return {
    timestampMs,
    faces: [
      faceObservationFromNormalized(
        { id: 'primary', centerX, centerY, ...(faceWidth !== undefined ? { faceWidth } : {}) },
        cameraMount,
        averageFaceWidthMm,
        assumedViewerDistanceMm,
      ),
    ],
  };
}

/** Đóng gói đầu ra `CupOffAxisParallaxController` thành tải gửi sang Worker / `use3DModel`. */
export function buildCameraParallaxPayload(
  output: CupParallaxFrameOutput,
  config: Pick<CupOffAxisConfig, 'defaultViewerZMm' | 'screen'> = DEFAULT_CUP_OFF_AXIS_CONFIG,
): CupCameraParallaxPayload {
  const active =
    output.cameraIndicatorActive &&
    output.parallaxSuppressionReason === 'none' &&
    output.parallaxWeight > 1e-4;
  return {
    active,
    effectiveEyeMm: output.effectiveEyeMm,
    defaultViewerZMm: config.defaultViewerZMm,
    screenHeightMm: config.screen.heightMm,
    parallaxWeight: output.parallaxWeight,
  };
}

/** Đổi góc quay đầu của `GazeRigOutput` (rad) sang độ để truyền vào `updateLookAt(yawDeg, pitchDeg)`. */
export function gazeRigToLookAtDegrees(rig: GazeRigOutput): { yawDeg: number; pitchDeg: number } {
  const radToDeg = 180 / Math.PI;
  return {
    yawDeg: Number.isFinite(rig.headYawRad) ? rig.headYawRad * radToDeg : 0,
    pitchDeg: Number.isFinite(rig.headPitchRad) ? rig.headPitchRad * radToDeg : 0,
  };
}

/**
 * Quy đổi vị trí mắt hiệu dụng (mm) sang vị trí máy ảnh và ma trận chiếu lệch trục Kooima 4×4
 * trong đúng hệ toạ độ cảnh của `avatarWorker.ts` / `use3DModel.ts`.
 *
 * Bất biến toán học:
 * - Khi `effectiveEyeMm = (0, 0, defaultViewerZMm)`: ma trận chiếu trùng khớp máy ảnh đối xứng gốc
 *   (`m[8] = m[9] = 0`, `m[5] = 1 / tan(fov / 2)`).
 * - Với mọi vị trí mắt hợp lệ: 4 góc mặt phẳng màn hình tại `z = 0` luôn ánh xạ đúng về NDC `±1`.
 */
export function computeWorkerOffAxisCameraTransform(input: {
  readonly basePosition?: Vec3Mm;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly near: number;
  readonly far: number;
  readonly effectiveEyeMm: Vec3Mm;
  readonly defaultViewerZMm: number;
  readonly screenHeightMm: number;
}): WorkerOffAxisCameraTransform {
  const base = input.basePosition ?? DEFAULT_AVATAR_CAMERA_POSITION;
  const viewWidth = Math.max(1e-3, Number.isFinite(input.viewWidth) ? input.viewWidth : 1);
  const viewHeight = Math.max(1e-3, Number.isFinite(input.viewHeight) ? input.viewHeight : 1);
  const near = Math.max(1e-3, Number.isFinite(input.near) ? input.near : 0.1);
  const far = Math.max(near + 1, Number.isFinite(input.far) ? input.far : 20);
  const screenHeightMm = Math.max(1, Number.isFinite(input.screenHeightMm) ? input.screenHeightMm : 162.56);
  const defaultZMm = Math.max(1, Number.isFinite(input.defaultViewerZMm) ? input.defaultViewerZMm : 600);

  const mmToWorld = viewHeight / screenHeightMm;
  const ex = Number.isFinite(input.effectiveEyeMm.x) ? input.effectiveEyeMm.x : 0;
  const ey = Number.isFinite(input.effectiveEyeMm.y) ? input.effectiveEyeMm.y : 0;
  const ez = Number.isFinite(input.effectiveEyeMm.z) ? input.effectiveEyeMm.z : defaultZMm;

  const eyeX = ex * mmToWorld;
  const eyeY = ey * mmToWorld;
  const eyeZ = clamp(base.z * (ez / defaultZMm), near * 2, far * 0.5);

  return {
    position: {
      x: base.x + eyeX,
      y: base.y + eyeY,
      z: eyeZ,
    },
    projectionMatrix: buildOffAxisProjectionMatrix(
      { x: eyeX, y: eyeY, z: eyeZ },
      viewWidth,
      viewHeight,
      near,
      far,
    ),
  };
}
