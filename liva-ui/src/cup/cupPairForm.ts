/**
 * cupPairForm.ts — Đường dự phòng B: kiểm định form nhập bàn phím USB ẩn mặc định (K251)
 * =======================================================================================
 * Thực thi Câu `1=(a)` của `DECISIONS.md#QD-K251-CAM-1412`:
 * - Ẩn hoàn toàn mặc định khi Cốc `unpaired`.
 * - Chỉ mở khi Cốc chưa ghép đôi (`unpaired`) VÀ người dùng nhấn phím trên bàn phím USB
 *   cắm tạm (hoặc khi Cốc báo không có camera lúc kích hoạt quét QR).
 * - Không bao giờ đưa mã PIN vào thông báo lỗi hay log.
 */

import {
  normalizePairingCode,
  normalizePairingHost,
  parsePairingPort,
} from './cupPairQr';

export const DEFAULT_PAIR_FORM_PORT = 9443;

export interface PairFormInput {
  readonly host: string;
  readonly port: string | number;
  readonly code: string;
}

export interface ValidatedPairFormPayload {
  readonly host: string;
  readonly port: number;
  readonly code: string;
}

export type PairFormValidationError =
  | 'missing_host'
  | 'invalid_host'
  | 'invalid_port'
  | 'invalid_code';

export type PairFormValidationResult =
  | { readonly ok: true; readonly value: ValidatedPairFormPayload }
  | { readonly ok: false; readonly errorCode: PairFormValidationError };

export interface PairFormShortcutState {
  readonly isUnpaired: boolean;
  readonly isFormOpen: boolean;
  readonly isInfoOpen: boolean;
}

export type PairFormShortcutKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey'
>;

const RESERVED_SHORTCUT_KEYS = new Set(['i', 'I', 'F1', 'Escape', ' ']);

export function validatePairFormInput(input: PairFormInput): PairFormValidationResult {
  const rawHost = typeof input.host === 'string' ? input.host.trim() : '';
  if (rawHost.length === 0) {
    return { ok: false, errorCode: 'missing_host' };
  }
  const host = normalizePairingHost(rawHost);
  if (!host) {
    return { ok: false, errorCode: 'invalid_host' };
  }

  const port = parsePairingPort(input.port);
  if (port === null) {
    return { ok: false, errorCode: 'invalid_port' };
  }

  const code = normalizePairingCode(input.code);
  if (!code) {
    return { ok: false, errorCode: 'invalid_code' };
  }

  return {
    ok: true,
    value: {
      host,
      port,
      code,
    },
  };
}

/**
 * Quyết định phím bấm bàn phím USB có mở lớp phủ Form B ẩn mặc định hay không.
 * - Chỉ mở khi Cốc đang `unpaired`, Form B chưa mở và trang thông tin `CupInfoOverlay` chưa mở.
 * - Không chặn các phím hệ thống đã gán trên Cốc (`Space`, `I`, `F1`, `Escape`) hay tổ hợp Ctrl/Alt/Meta.
 */
export function shouldOpenPairFormOnKeyDown(
  event: PairFormShortcutKeyEvent,
  state: PairFormShortcutState,
): boolean {
  if (!state.isUnpaired || state.isFormOpen || state.isInfoOpen) {
    return false;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.code === 'Space' || RESERVED_SHORTCUT_KEYS.has(event.key)) {
    return false;
  }
  if (event.key === 'F2' || event.key === 'Enter') {
    return true;
  }
  return event.key.length === 1 && /^[A-Za-z0-9.]$/.test(event.key);
}
