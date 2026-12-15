/**
 * widgetAvatarConfig.ts — Chuẩn hoá cấu hình avatar cho Widget (K186 / K268)
 * ==========================================================================
 * - Không còn đóng gói sẵn tài nguyên Live2D `pio/` trong repo (K268 / R8-15).
 * - Live2D vẫn nạp được mô hình người dùng tự chọn trên máy.
 * - Khi người dùng chưa chọn mô hình Live2D hợp lệ (hoặc cấu hình cũ còn trỏ `pio/`),
 *   app tự rơi an toàn về VRM mặc định hiện hành (`DEFAULT_WIDGET_MODEL`, chế độ `3D`).
 */
import type { EngineMode } from './HardwareDetector';
import type { GatewayPayload, WidgetAvatarConfig, WidgetModelConfig } from '../types/gateway';
import { BELLATRIX_VRM_RELATIVE_PATH } from './avatarDefaultModel';

export const DEFAULT_WIDGET_MODEL: WidgetModelConfig = {
  filename: BELLATRIX_VRM_RELATIVE_PATH,
  type: '3d',
  format: 'vrm',
};

const REMOVED_BUNDLED_LIVE2D_PATHS = new Set([
  'models/live2d/pio/index.json',
  '/models/live2d/pio/index.json',
  '/assets/models/pio/index.json',
  'assets/models/pio/index.json',
  'pio/index.json',
]);

function normalizeSlash(value: string): string {
  return value.trim().replace(/\\/g, '/').toLowerCase();
}

/** Nhận diện các đường dẫn gói mẫu `pio/` cũ đã bị gỡ khỏi repo ở K268 (R8-15). */
export function isRemovedBundledLive2DPath(path: string | null | undefined): boolean {
  if (typeof path !== 'string') return false;
  const normalized = normalizeSlash(path);
  return normalized.length > 0 && REMOVED_BUNDLED_LIVE2D_PATHS.has(normalized);
}

/** Nhận diện đường dẫn hoặc đối tượng mô hình thuộc Live2D (2D), không dùng được cho VRMEngine (3D). */
export function isLive2DModelRef(
  modelOrPath: WidgetModelConfig | string | null | undefined,
): boolean {
  if (!modelOrPath) return false;
  if (typeof modelOrPath === 'string') {
    const lower = normalizeSlash(modelOrPath);
    if (!lower) return false;
    return (
      lower.includes('/live2d/') ||
      lower.startsWith('models/live2d/') ||
      lower.endsWith('.json') ||
      lower.endsWith('.moc') ||
      lower.endsWith('.moc3')
    );
  }
  const typeLower = String(modelOrPath.type ?? '').toLowerCase();
  const formatLower = String(modelOrPath.format ?? '').toLowerCase();
  if (typeLower === '2d' || formatLower === 'live2d' || formatLower === 'json') {
    return true;
  }
  if (typeof modelOrPath.filename === 'string' && modelOrPath.filename.trim()) {
    return isLive2DModelRef(modelOrPath.filename);
  }
  return false;
}

/** Kiểm tra cấu hình có chứa đường dẫn mô hình Live2D hợp lệ do người dùng tự chọn hay không. */
export function hasUsableLive2DModel(config: GatewayPayload): boolean {
  const rawActiveModel =
    config?.ui?.activeModel ?? config?.activeModel ?? config?.avatar?.activeModel;
  const activeModel =
    rawActiveModel && typeof rawActiveModel === 'object' ? rawActiveModel : undefined;
  if (
    activeModel?.filename &&
    activeModel.filename.trim() &&
    isLive2DModelRef(activeModel) &&
    !isRemovedBundledLive2DPath(activeModel.filename)
  ) {
    return true;
  }
  const l2dCandidate =
    typeof config?.avatar?.live2dModel === 'string' ? config.avatar.live2dModel.trim() : '';
  return l2dCandidate.length > 0 && !isRemovedBundledLive2DPath(l2dCandidate);
}

/** Suy luận engine 2D/3D từ cấu hình Gateway; nếu không có mô hình 2D người dùng chọn thì rơi về 3D (VRM mặc định). */
export function resolveEngineFromConfig(config: GatewayPayload): EngineMode {
  const avatarModeRaw =
    config?.ui?.avatarMode ?? config?.avatarMode ?? config?.avatar?.engineMode;
  const avatarMode = typeof avatarModeRaw === 'string' ? avatarModeRaw.toUpperCase() : '';
  const activeModel =
    config?.ui?.activeModel ?? config?.activeModel ?? config?.avatar?.activeModel;

  if (avatarMode === '3D') {
    return '3D';
  }
  if (avatarMode === '2D') {
    return hasUsableLive2DModel(config) ? '2D' : '3D';
  }

  if (activeModel && typeof activeModel === 'object') {
    if (
      activeModel.type === '3d' ||
      activeModel.format === 'vrm' ||
      activeModel.format === 'fbx'
    ) {
      return '3D';
    }
    if (
      activeModel.type === '2d' &&
      activeModel.filename &&
      activeModel.filename.trim() &&
      !isRemovedBundledLive2DPath(activeModel.filename)
    ) {
      return '2D';
    }
  }

  return '3D';
}

function infer3DFormat(filename: string): string {
  const lower = normalizeSlash(filename);
  if (lower.endsWith('.fbx')) return 'fbx';
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) return 'glb';
  return 'vrm';
}

/**
 * Chuẩn hoá cấu hình mô hình khớp với engine đang chọn.
 * - Ở chế độ `3D`: chỉ nhận mô hình 3D (`.vrm`/`.fbx`/`.glb`), tuyệt đối không rơi sang `avatar.live2dModel`;
 *   nếu chưa cấu hình mô hình 3D hợp lệ thì dùng `DEFAULT_WIDGET_MODEL` (VRM mặc định).
 * - Ở chế độ `2D`: ưu tiên `activeModel` 2D hợp lệ do người dùng chọn, sau đó `avatar.live2dModel` hợp lệ;
 *   nếu bỏ trống hoặc trỏ vào đường dẫn mẫu `pio/` đã gỡ → rơi về `DEFAULT_WIDGET_MODEL` (VRM mặc định).
 */
export function normalizeModelConfig(
  config: GatewayPayload,
  resolvedEngine?: EngineMode,
): WidgetModelConfig {
  const engine = resolvedEngine ?? resolveEngineFromConfig(config);
  const rawActiveModel =
    config?.ui?.activeModel ?? config?.activeModel ?? config?.avatar?.activeModel;
  const activeModel =
    rawActiveModel && typeof rawActiveModel === 'object' ? rawActiveModel : undefined;
  const avatar: WidgetAvatarConfig = config?.avatar ?? {};

  if (engine === '3D') {
    if (activeModel?.filename && activeModel.filename.trim() && !isLive2DModelRef(activeModel)) {
      return activeModel;
    }
    const vrmCandidate = typeof avatar.vrmModel === 'string' ? avatar.vrmModel.trim() : '';
    if (vrmCandidate && !isLive2DModelRef(vrmCandidate)) {
      return {
        filename: vrmCandidate,
        type: '3d',
        format: infer3DFormat(vrmCandidate),
      };
    }
    return DEFAULT_WIDGET_MODEL;
  }

  // Chế độ 2D (Live2D): chỉ nạp mô hình do người dùng chọn; không gắn cứng `pio/`
  if (
    activeModel?.filename &&
    activeModel.filename.trim() &&
    !isRemovedBundledLive2DPath(activeModel.filename)
  ) {
    return activeModel;
  }
  const l2dCandidate = typeof avatar.live2dModel === 'string' ? avatar.live2dModel.trim() : '';
  if (l2dCandidate && !isRemovedBundledLive2DPath(l2dCandidate)) {
    return {
      filename: l2dCandidate,
      type: '2d',
      format: 'json',
    };
  }
  return DEFAULT_WIDGET_MODEL;
}
