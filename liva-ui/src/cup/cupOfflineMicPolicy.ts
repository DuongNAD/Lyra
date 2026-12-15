/**
 * cupOfflineMicPolicy.ts — Chính sách thu khung `MIC_IN` khi Cốc ở chế độ lệnh ngoại tuyến (N44 PR 2 / K280)
 * ==========================================================================================================
 * - Thuần TypeScript, 0 phụ thuộc `three` / Web Audio runtime (giữ sạch tách gói K17).
 * - Cờ tính năng mặc định TẮT (`DEFAULT_CUP_OFFLINE_MIC_ENABLED = false`): chỉ bật khi
 *   truyền tường minh prop `offlineMicEnabled=true`, tham số URL `?offlineMic=1`, hoặc
 *   thẻ `<meta name="liva-cup-offline-mic" content="1">`.
 * - Bất biến an toàn:
 *   1. Khi mic bị khoá (`effectiveMicMode === 'muted'` — kể cả nút cứng GPIO17 `mic_muted: true`)
 *      hoặc WS cục bộ tới cầu nối chưa nối (`transportState !== 'connected'`), TUYỆT ĐỐI không thu mic.
 *   2. Khi PC đang kết nối (`bridgeConnectionState === 'connected'`), giữ nguyên 100% đường mic cũ
 *      (chỉ thu khi `effectiveMicMode === 'talking' && !isSleeping`); không đổi hành vi online.
 *   3. Khi PC mất nối và cờ bật, chỉ thu `MIC_IN` cho sidecar ngoại tuyến khi nhận đúng
 *      `offline_mode_status { active: true, sidecar_running: true }` từ `liva-cup-bridge`.
 */

import type {
  CupConnectionState,
  CupControlOfflineModeStatusInbound,
} from './CupTransport';
import type { CupUiConnectionState } from './cupConnectionState';
import type { CupMicMode } from './cupTalkButton';

export const CUP_OFFLINE_MIC_QUERY_PARAM = 'offlineMic';
export const CUP_OFFLINE_MIC_META_NAME = 'liva-cup-offline-mic';
export const DEFAULT_CUP_OFFLINE_MIC_ENABLED = false;

export type CupMicCaptureMode = 'online' | 'offline' | 'stopped';

export interface CupMicCaptureDecision {
  readonly capture: boolean;
  readonly mode: CupMicCaptureMode;
}

export interface CupMicCapturePolicyInput {
  readonly effectiveMicMode: CupMicMode;
  readonly bridgeConnectionState: CupUiConnectionState;
  readonly transportState: CupConnectionState;
  readonly isSleeping: boolean;
  readonly offlineMicFlagEnabled: boolean;
  readonly offlineModeStatus: Pick<CupControlOfflineModeStatusInbound, 'active' | 'sidecar_running'> | null;
}

export interface ResolveCupOfflineMicEnabledOptions {
  readonly prop?: boolean;
  readonly search?: string;
  readonly doc?: Document | null;
}

/** Chuyển chuỗi cờ bật/tắt (`1/true/on`, `0/false/off`) sang boolean; giá trị khác trả `null`. */
export function parseCupOfflineMicFlag(raw: string | null | undefined): boolean | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'on') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'off') return false;
  return null;
}

/**
 * Xác định cờ thu mic chế độ ngoại tuyến (mặc định TẮT `false`).
 * Thứ tự ưu tiên: prop tường minh → query `?offlineMic=` → `<meta name="liva-cup-offline-mic">` → `false`.
 */
export function resolveCupOfflineMicEnabled(
  options: ResolveCupOfflineMicEnabledOptions = {},
): boolean {
  if (typeof options.prop === 'boolean') {
    return options.prop;
  }

  const search =
    options.search ?? (typeof window !== 'undefined' && window.location ? window.location.search : '');
  if (search) {
    const params = new URLSearchParams(search);
    const fromQuery = parseCupOfflineMicFlag(params.get(CUP_OFFLINE_MIC_QUERY_PARAM));
    if (fromQuery !== null) {
      return fromQuery;
    }
  }

  const doc = options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;
  if (doc) {
    const meta = doc.querySelector(`meta[name="${CUP_OFFLINE_MIC_META_NAME}"]`);
    const fromMeta = parseCupOfflineMicFlag(meta?.getAttribute('content'));
    if (fromMeta !== null) {
      return fromMeta;
    }
  }

  return DEFAULT_CUP_OFFLINE_MIC_ENABLED;
}

/** Quyết định `CupApp.vue` có được phép thu và gửi khung `MIC_IN` qua cầu nối hay không. */
export function shouldCaptureCupMic(input: CupMicCapturePolicyInput): CupMicCaptureDecision {
  if (input.effectiveMicMode === 'muted' || input.transportState !== 'connected') {
    return { capture: false, mode: 'stopped' };
  }

  if (input.bridgeConnectionState === 'connected') {
    if (input.effectiveMicMode === 'talking' && !input.isSleeping) {
      return { capture: true, mode: 'online' };
    }
    return { capture: false, mode: 'stopped' };
  }

  if (
    input.offlineMicFlagEnabled &&
    input.offlineModeStatus?.active === true &&
    input.offlineModeStatus.sidecar_running === true
  ) {
    return { capture: true, mode: 'offline' };
  }

  return { capture: false, mode: 'stopped' };
}
