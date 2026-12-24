/**
 * avatarDefaultModel.ts — Model 3D mặc định Bellatrix 0.2.7 kèm chuỗi đường lùi
 * ================================================================================================================
 * - `bellatrix-0.2.7.vrm` là model mặc định của Lyra (widget & cốc) và là bản đóng vào bộ cài
 *   (danh sách kèm sha256 ở `scripts/kiem-goi-vrm.mjs`).
 * - Tệp `.vrm` không commit vào git (`.gitignore` loại `*.vrm`, đặt ngoài tại `liva-ui/public/models/vrm/`).
 * - Giữ đủ chuỗi đường lùi (không bỏ ứng viên cũ): thiếu bản 0.2.7 thì `VRMEngine.vue` thử lần lượt
 *   `bellatrix-0.2.6.vrm` → `bellatrix-0.2.5-can-mat.vrm` → `bellatrix-0.2.3-mieng-to15.vrm` →
 *   `bellatrix-0.2.0-k184.vrm` → `Liva.vrm`, không bao giờ để trắng màn hình.
 * - 0.2.7 chỉ khác 0.2.6 ở khai báo `scenes[0].extras.dangTay` (tay buông không lún vào đùi).
 */

export const LEGACY_DEFAULT_VRM_FILENAME = 'Liva.vrm';
export const LEGACY_DEFAULT_VRM_PATH = '/models/vrm/Liva.vrm';

export const LEGACY_BELLATRIX_K184_FILENAME = 'bellatrix-0.2.0-k184.vrm';
export const LEGACY_BELLATRIX_K184_PATH = '/models/vrm/bellatrix-0.2.0-k184.vrm';

export const LEGACY_BELLATRIX_TO15_FILENAME = 'bellatrix-0.2.3-mieng-to15.vrm';
export const LEGACY_BELLATRIX_TO15_PATH = '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm';

export const LEGACY_BELLATRIX_025_FILENAME = 'bellatrix-0.2.5-can-mat.vrm';
export const LEGACY_BELLATRIX_025_PATH = '/models/vrm/bellatrix-0.2.5-can-mat.vrm';

export const LEGACY_BELLATRIX_026_FILENAME = 'bellatrix-0.2.6.vrm';
export const LEGACY_BELLATRIX_026_PATH = '/models/vrm/bellatrix-0.2.6.vrm';

export const BELLATRIX_VRM_FILENAME = 'bellatrix-0.2.7.vrm';
export const BELLATRIX_VRM_PATH = '/models/vrm/bellatrix-0.2.7.vrm';
export const BELLATRIX_VRM_RELATIVE_PATH = 'models/vrm/bellatrix-0.2.7.vrm';

/**
 * Đã bật `true` sau quyết định duyệt Bellatrix (`QD-LYRA-MAC-DINH-1312`, nâng lên `0.2.5-can-mat` tại `K289`, `0.2.6` ngày 23/12/2026, rồi `0.2.7` ngày 24/12/2026).
 */
export const BELLATRIX_DEFAULT_ENABLED = true;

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
    if (modelParam === 'liva' || modelParam === LEGACY_DEFAULT_VRM_FILENAME.toLowerCase()) {
      return false;
    }
    if (
      modelParam === 'bellatrix' ||
      modelParam === BELLATRIX_VRM_FILENAME.toLowerCase() ||
      modelParam === LEGACY_BELLATRIX_025_FILENAME.toLowerCase() ||
      modelParam === LEGACY_BELLATRIX_TO15_FILENAME.toLowerCase() ||
      modelParam === LEGACY_BELLATRIX_K184_FILENAME.toLowerCase()
    ) {
      return true;
    }
  }
  return BELLATRIX_DEFAULT_ENABLED;
}

function buildBellatrixFallbackChain(legacyFallbackPath = LEGACY_DEFAULT_VRM_PATH): string[] {
  return [
    BELLATRIX_VRM_PATH,
    LEGACY_BELLATRIX_026_PATH,
    LEGACY_BELLATRIX_025_PATH,
    LEGACY_BELLATRIX_TO15_PATH,
    LEGACY_BELLATRIX_K184_PATH,
    legacyFallbackPath,
  ];
}

/**
 * Chuẩn hoá đường dẫn model từ `modelConfig` kèm chuỗi đường lùi bắt buộc cho Bellatrix:
 * - Đường dẫn trỏ tới `bellatrix-0.2.7.vrm`, `bellatrix-0.2.6.vrm`, `bellatrix-0.2.5-can-mat.vrm`, `bellatrix-0.2.3-mieng-to15.vrm`,
 *   `bellatrix-0.2.0-k184.vrm` hoặc bí danh `'bellatrix'` trả về chuỗi 6 tầng:
 *   `['/models/vrm/bellatrix-0.2.7.vrm', '/models/vrm/bellatrix-0.2.6.vrm', '/models/vrm/bellatrix-0.2.5-can-mat.vrm', '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm', '/models/vrm/bellatrix-0.2.0-k184.vrm', '/models/vrm/Liva.vrm']`
 *   để tự lùi an toàn khi máy chỉ có 0.2.6, 0.2.5, to15, k184 hoặc Liva.vrm.
 * - Nếu người dùng đặt tường minh `preferBellatrix: true` (hoặc `?model=bellatrix`) trên cấu hình
 *   cũ `Liva.vrm`, vẫn ưu tiên thử Bellatrix 0.2.7 → 0.2.6 → 0.2.5-can-mat → 0.2.3-mieng-to15 → k184 rồi rơi về `Liva.vrm`.
 * - Nếu cấu hình để trống (`{}` / `undefined`), chỉ dùng mặc định khi có `preferBellatrix: true`
 *   tường minh, giữ nguyên thông báo lỗi thiếu cấu hình của `VRMEngine`.
 */
export function resolveAvatarModelCandidates(
  config: AvatarModelConfigLike | undefined,
  options?: ResolveAvatarModelOptions,
): ResolvedAvatarModelCandidates {
  const preferBellatrix = shouldPreferBellatrix(config, options);
  const explicitPreferBellatrix =
    options?.preferBellatrix === true || config?.preferBellatrix === true;
  const raw = config?.filename ?? config?.vrmModel ?? config?.path ?? config?.mainModel;

  if (!raw || !raw.trim()) {
    if (explicitPreferBellatrix) {
      return {
        primaryPath: BELLATRIX_VRM_PATH,
        candidates: buildBellatrixFallbackChain(),
        reason: 'bellatrix default with 0.2.6, 0.2.5, to15, k184 and legacy fallback',
      };
    }
    return { primaryPath: null, candidates: [], reason: 'missing model config' };
  }

  const normalized = normalizeModelAssetPath(raw);
  if (
    normalized.path === BELLATRIX_VRM_PATH ||
    normalized.path === LEGACY_BELLATRIX_026_PATH ||
    normalized.path === LEGACY_BELLATRIX_025_PATH ||
    normalized.path === LEGACY_BELLATRIX_TO15_PATH ||
    normalized.path === LEGACY_BELLATRIX_K184_PATH
  ) {
    if (!preferBellatrix) {
      return {
        primaryPath: LEGACY_DEFAULT_VRM_PATH,
        candidates: [LEGACY_DEFAULT_VRM_PATH],
        reason: 'explicit legacy override',
      };
    }
    return {
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: buildBellatrixFallbackChain(),
      reason: 'bellatrix configured with 0.2.6, 0.2.5, to15, k184 and legacy fallback',
    };
  }

  if (preferBellatrix && isLegacyDefaultReference(normalized.path)) {
    return {
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: buildBellatrixFallbackChain(normalized.path),
      reason: 'bellatrix preferred over legacy default',
    };
  }

  return {
    primaryPath: normalized.path,
    candidates: [normalized.path],
    reason: normalized.reason,
  };
}
