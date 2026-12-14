/**
 * widgetAvatarConfig.ts — Chuẩn hoá cấu hình avatar cho Widget (K186)
 * ===================================================================
 * Đảm bảo khi lõi trả cấu hình mặc định (chưa có `liva-config.json`, với
 * `engineMode: "auto"`, `vrmModel: ""`, `live2dModel: "models/live2d/pio/index.json"`),
 * Widget ở chế độ 3D KHÔNG BAO GIỜ đẩy đường dẫn Live2D `.json` vào `VRMEngine`
 * (gây lỗi đỏ `LOAD_MODEL failed ... models/live2d/pio/index.json 500`).
 */
import type { EngineMode } from './HardwareDetector';
import type { GatewayPayload, WidgetAvatarConfig, WidgetModelConfig } from '../types/gateway';
import { BELLATRIX_VRM_RELATIVE_PATH } from './avatarDefaultModel';

export const DEFAULT_WIDGET_MODEL: WidgetModelConfig = {
  filename: BELLATRIX_VRM_RELATIVE_PATH,
  type: '3d',
  format: 'vrm',
};

export const DEFAULT_LIVE2D_MODEL: WidgetModelConfig = {
  filename: '/assets/models/pio/index.json',
  type: '2d',
  format: 'json',
};

const LEGACY_UNBUNDLED_LIVE2D_PATH = 'models/live2d/pio/index.json';

function normalizeSlash(value: string): string {
  return value.trim().replace(/\\/g, '/').toLowerCase();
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

/** Suy luận engine 2D/3D từ cấu hình Gateway; mặc định an toàn là 3D. */
export function resolveEngineFromConfig(config: GatewayPayload): EngineMode {
  const avatarModeRaw =
    config?.ui?.avatarMode ?? config?.avatarMode ?? config?.avatar?.engineMode;
  const avatarMode = typeof avatarModeRaw === 'string' ? avatarModeRaw.toUpperCase() : '';
  const activeModel =
    config?.ui?.activeModel ?? config?.activeModel ?? config?.avatar?.activeModel;

  if (avatarMode === '2D' || avatarMode === '3D') {
    return avatarMode;
  }

  if (activeModel && typeof activeModel === 'object') {
    if (
      activeModel.type === '3d' ||
      activeModel.format === 'vrm' ||
      activeModel.format === 'fbx'
    ) {
      return '3D';
    }
    if (activeModel.type === '2d' && activeModel.filename) {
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
 *   nếu chưa cấu hình mô hình 3D hợp lệ thì dùng `DEFAULT_WIDGET_MODEL`.
 * - Ở chế độ `2D`: ưu tiên `activeModel` 2D, sau đó `avatar.live2dModel` (chuẩn hoá đường dẫn `models/live2d/pio/index.json`
 *   cũ chưa đóng gói về `/assets/models/pio/index.json`), cuối cùng dùng `DEFAULT_LIVE2D_MODEL`.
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

  // Chế độ 2D (Live2D)
  if (activeModel?.filename && activeModel.filename.trim()) {
    if (normalizeSlash(activeModel.filename) === LEGACY_UNBUNDLED_LIVE2D_PATH) {
      return DEFAULT_LIVE2D_MODEL;
    }
    return activeModel;
  }
  const l2dCandidate = typeof avatar.live2dModel === 'string' ? avatar.live2dModel.trim() : '';
  if (l2dCandidate) {
    if (normalizeSlash(l2dCandidate) === LEGACY_UNBUNDLED_LIVE2D_PATH) {
      return DEFAULT_LIVE2D_MODEL;
    }
    return {
      filename: l2dCandidate,
      type: '2d',
      format: 'json',
    };
  }
  return DEFAULT_LIVE2D_MODEL;
}
