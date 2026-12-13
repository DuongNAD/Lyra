/**
 * cupMemoryMode.ts — Hợp đồng & chuẩn hoá chế độ bộ nhớ Cốc Lyra (K181 / K144-5)
 * =============================================================================
 * Khớp hợp đồng IPC trong `test_runs/liva-dell_K144_PLAN.md` mục `K144-1` (`K180`)
 * và quyết định chủ dự án `QD-COC-KHACH-1312`:
 *   - `cup:get_memory_mode` -> `{ mode, ttlMinutes?, expiresAtMs?, remainingSecs?, envLocked? }`
 *   - `cup:set_memory_mode` <- `{ mode: 'guest' | 'owner', ttlMinutes: number | null }`
 *
 * BẤT BIẾN BẢO MẬT (fail-closed):
 *   1. Mặc định luôn là `'guest'` (không đọc ký ức chủ máy, không tự lưu ký ức/hồ sơ).
 *   2. Mọi giá trị `mode` lạ, sai kiểu, rỗng hoặc TTL đã hết hạn đều rơi về `'guest'`.
 *   3. Không bao giờ suy payload lỗi/thiếu thành `'owner'`.
 */

export type CupMemoryMode = 'guest' | 'owner';

export type CupMemoryModePreset = 'guest' | 'owner_30m' | 'owner_session';

/** Thời hạn mặc định (phút) cho lựa chọn "Chủ máy (30 phút)" theo K144-5. */
export const CUP_MEMORY_OWNER_TTL_MINUTES = 30;

export interface CupMemoryModeState {
  mode: CupMemoryMode;
  /** Số phút TTL khi bật `owner` có thời hạn; `null` khi ở chế độ `guest` hoặc tới khi ngắt kết nối. */
  ttlMinutes: number | null;
  /** Mốc hết hạn Unix ms (nếu lõi trả về) để đếm ngược tự về `guest`. */
  expiresAtMs: number | null;
  /** Số giây còn lại tại thời điểm đọc gần nhất (nếu có TTL). */
  remainingSecs: number | null;
  /** `true` khi biến môi trường `LIVA_CUP_MEMORY_MODE` đang khoá chế độ phía lõi. */
  envLocked: boolean;
}

export interface CupSetMemoryModePayload {
  mode: CupMemoryMode;
  ttlMinutes: number | null;
}

export const DEFAULT_CUP_MEMORY_MODE_STATE: Readonly<CupMemoryModeState> = Object.freeze({
  mode: 'guest',
  ttlMinutes: null,
  expiresAtMs: null,
  remainingSecs: null,
  envLocked: false,
});

export function createDefaultCupMemoryModeState(): CupMemoryModeState {
  return { ...DEFAULT_CUP_MEMORY_MODE_STATE };
}

function readFiniteNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function readBoolean(obj: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') {
      return val;
    }
  }
  return false;
}

/**
 * Chuẩn hoá phản hồi từ `cup:get_memory_mode` / `cup:set_memory_mode` theo nguyên tắc fail-closed.
 * - Trả `null` khi payload không phải object hợp lệ (để caller xử lý lỗi và giữ `guest`).
 * - Trả `{ mode: 'guest', ... }` cho mọi giá trị `mode` khác `'owner'` hoặc khi TTL đã hết hạn.
 */
export function normalizeCupMemoryMode(
  raw: unknown,
  nowMs: number = Date.now(),
): CupMemoryModeState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rawMode = typeof obj.mode === 'string' ? obj.mode.trim().toLowerCase() : '';
  const envLocked = readBoolean(obj, 'envLocked', 'env_locked');

  if (rawMode !== 'owner') {
    return {
      mode: 'guest',
      ttlMinutes: null,
      expiresAtMs: null,
      remainingSecs: null,
      envLocked,
    };
  }

  const rawTtl = readFiniteNumber(obj, 'ttlMinutes', 'ttl_minutes');
  const rawExpiresAt = readFiniteNumber(obj, 'expiresAtMs', 'expires_at_ms');
  const rawRemaining = readFiniteNumber(obj, 'remainingSecs', 'remaining_secs');

  const ttlMinutes = rawTtl !== null && rawTtl > 0 ? Math.trunc(rawTtl) : null;

  // Fail-closed: nếu TTL tường minh đã hết hạn -> quay về Guest ngay.
  if (rawExpiresAt !== null && rawExpiresAt <= nowMs) {
    return {
      mode: 'guest',
      ttlMinutes: null,
      expiresAtMs: null,
      remainingSecs: null,
      envLocked,
    };
  }
  if (rawRemaining !== null && rawRemaining <= 0) {
    return {
      mode: 'guest',
      ttlMinutes: null,
      expiresAtMs: null,
      remainingSecs: null,
      envLocked,
    };
  }

  let expiresAtMs: number | null = null;
  let remainingSecs: number | null = null;

  if (rawExpiresAt !== null && rawExpiresAt > nowMs) {
    expiresAtMs = Math.trunc(rawExpiresAt);
    remainingSecs = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
  } else if (rawRemaining !== null && rawRemaining > 0) {
    remainingSecs = Math.max(1, Math.ceil(rawRemaining));
    expiresAtMs = Math.trunc(nowMs + remainingSecs * 1000);
  } else if (ttlMinutes !== null) {
    remainingSecs = ttlMinutes * 60;
    expiresAtMs = Math.trunc(nowMs + remainingSecs * 1000);
  }

  return {
    mode: 'owner',
    ttlMinutes,
    expiresAtMs,
    remainingSecs,
    envLocked,
  };
}

/** Dựng payload chuẩn `{ mode, ttlMinutes }` gửi sang `cup:set_memory_mode`. */
export function buildCupMemoryModePayload(preset: CupMemoryModePreset): CupSetMemoryModePayload {
  switch (preset) {
    case 'owner_30m':
      return { mode: 'owner', ttlMinutes: CUP_MEMORY_OWNER_TTL_MINUTES };
    case 'owner_session':
      return { mode: 'owner', ttlMinutes: null };
    case 'guest':
    default:
      return { mode: 'guest', ttlMinutes: null };
  }
}

/** Suy ra lựa chọn radio đang bật từ trạng thái đã chuẩn hoá. */
export function deriveCupMemoryPreset(state: CupMemoryModeState | null | undefined): CupMemoryModePreset {
  if (!state || state.mode !== 'owner') {
    return 'guest';
  }
  const hasTtl =
    (state.ttlMinutes !== null && state.ttlMinutes > 0) ||
    (state.expiresAtMs !== null && state.expiresAtMs > 0) ||
    (state.remainingSecs !== null && state.remainingSecs > 0);
  return hasTtl ? 'owner_30m' : 'owner_session';
}
