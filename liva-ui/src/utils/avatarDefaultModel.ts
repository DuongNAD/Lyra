/**
 * avatarDefaultModel.ts — Chuẩn bị chuyển đổi model 3D mặc định sang Bellatrix (K190)
 * ====================================================================================
 * Theo QD-LYRA-MAC-DINH-1312 (13/12/2026):
 * - Chưa thay `Liva.vrm` thành mặc định cho tới khi chủ dự án duyệt ảnh K184.
 * - Chuẩn bị sẵn đường dẫn và danh sách ứng viên dự phòng để chỉ cần thả tệp
 *   `liva-ui/public/models/vrm/bellatrix-0.2.0-k184.vrm` (và bật `BELLATRIX_DEFAULT_ENABLED`
 *   hoặc chọn `bellatrix` qua cấu hình / `?model=bellatrix` / `LIVA_PREFER_BELLATRIX`)
 *   là app chạy ngay trên Bellatrix (kèm fallback sạch về `Liva.vrm` nếu thiếu tệp).
 */

export const LEGACY_DEFAULT_VRM_FILENAME = 'Liva.vrm';
export const LEGACY_DEFAULT_VRM_PATH = '/models/vrm/Liva.vrm';

export const BELLATRIX_VRM_FILENAME = 'bellatrix-0.2.0-k184.vrm';
export const BELLATRIX_VRM_PATH = '/models/vrm/bellatrix-0.2.0-k184.vrm';

/**
 * Công tắc đổi mặc định sang Bellatrix sau khi chủ dự án duyệt ảnh K184.
 * Giữ `false` ở K190 để không đổi model mặc định trước khi có quyết định duyệt K184.
 */
export const BELLATRIX_DEFAULT_ENABLED = false;

export interface AvatarModelConfigLike {
  filename?: string;
  vrmModel?: string;
  path?: string;
  mainModel?: string;
  preferBellatrix?: boolean;
}

export interface ResolvedAvatarModelCandidates {
  /** Đường dẫn ưu tiên đầu tiên (null nếu không có cấu hình và không bật fallback mặc định). */
  primaryPath: string | null;
  /** Danh sách ứng viên thử lần lượt (nếu ứng viên đầu thiếu tệp sẽ thử ứng viên sau). */
  candidates: string[];
  reason: string;
}

export interface ResolveAvatarModelOptions {
  preferBellatrix?: boolean;
  search?: string;
  globalPreferBellatrix?: boolean;
}

const toFileUrl = (rawPath: string): string => {
  const normalized = rawPath.replace(/\\/g, '/');
  if (/^file:\/\//i.test(normalized)) return normalized;
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
};

export function normalizeModelAssetPath(raw: string): { path: string; reason: string } {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'bellatrix' || lower === BELLATRIX_VRM_FILENAME.toLowerCase()) {
    return { path: BELLATRIX_VRM_PATH, reason: 'bellatrix model' };
  }
  if (/^https?:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed)) {
    return { path: trimmed, reason: 'absolute/url' };
  }
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return { path: toFileUrl(trimmed), reason: 'windows absolute path' };
  }
  if (trimmed.startsWith('/')) {
    return { path: trimmed, reason: 'absolute path' };
  }
  if (trimmed.startsWith('models/')) {
    return { path: `/${trimmed}`, reason: 'public asset path' };
  }
  if (trimmed.includes('/')) {
    return { path: `/${trimmed}`, reason: 'relative folder path' };
  }
  return { path: `/models/vrm/${trimmed}`, reason: 'config filename' };
}

function isLegacyDefaultReference(normalizedPath: string): boolean {
  const clean = normalizedPath.trim().split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
  return clean === LEGACY_DEFAULT_VRM_PATH.toLowerCase() || clean === 'models/vrm/liva.vrm';
}

export function shouldPreferBellatrix(
  config?: AvatarModelConfigLike,
  options?: ResolveAvatarModelOptions,
): boolean {
  if (typeof options?.preferBellatrix === 'boolean') return options.preferBellatrix;
  if (typeof config?.preferBellatrix === 'boolean') return config.preferBellatrix;
  if (options?.globalPreferBellatrix === true) return true;
  if (
    typeof globalThis !== 'undefined' &&
    (globalThis as unknown as { LIVA_PREFER_BELLATRIX?: boolean }).LIVA_PREFER_BELLATRIX === true
  ) {
    return true;
  }
  const search =
    options?.search ??
    (typeof window !== 'undefined' && window.location ? window.location.search : '');
  if (search) {
    const params = new URLSearchParams(search);
    const modelParam = (params.get('model') ?? params.get('vrm') ?? '').trim().toLowerCase();
    if (modelParam === 'bellatrix' || modelParam === BELLATRIX_VRM_FILENAME.toLowerCase()) {
      return true;
    }
  }
  return BELLATRIX_DEFAULT_ENABLED;
}

/**
 * Chuẩn hoá đường dẫn model từ `modelConfig` kèm đường sẵn sàng cho Bellatrix:
 * - Khi chưa bật `preferBellatrix`: giữ nguyên hành vi cũ (`Liva.vrm` hoặc đúng đường dẫn cấu hình).
 * - Khi bật `preferBellatrix` (hoặc cấu hình đặt `'bellatrix'`): thử `/models/vrm/bellatrix-0.2.0-k184.vrm`
 *   trước và tự rơi về `/models/vrm/Liva.vrm` nếu tệp Bellatrix chưa được thả vào thư mục.
 */
export function resolveAvatarModelCandidates(
  config: AvatarModelConfigLike | undefined,
  options?: ResolveAvatarModelOptions,
): ResolvedAvatarModelCandidates {
  const preferBellatrix = shouldPreferBellatrix(config, options);
  const raw = config?.filename ?? config?.vrmModel ?? config?.path ?? config?.mainModel;

  if (!raw || !raw.trim()) {
    if (preferBellatrix) {
      return {
        primaryPath: BELLATRIX_VRM_PATH,
        candidates: [BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH],
        reason: 'bellatrix default with legacy fallback',
      };
    }
    return { primaryPath: null, candidates: [], reason: 'missing model config' };
  }

  const normalized = normalizeModelAssetPath(raw);
  if (normalized.path === BELLATRIX_VRM_PATH) {
    return {
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: [BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH],
      reason: 'bellatrix configured with legacy fallback',
    };
  }

  if (preferBellatrix && isLegacyDefaultReference(normalized.path)) {
    return {
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: [BELLATRIX_VRM_PATH, normalized.path],
      reason: 'bellatrix preferred over legacy default',
    };
  }

  return {
    primaryPath: normalized.path,
    candidates: [normalized.path],
    reason: normalized.reason,
  };
}
