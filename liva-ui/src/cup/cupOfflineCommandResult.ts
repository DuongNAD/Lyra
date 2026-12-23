/**
 * cupOfflineCommandResult.ts — Kiểm tra và quản lý hiển thị `offline_command_result` trên Cốc (KA89 / N93)
 * ==========================================================================================================
 * - Hiện nguyên văn `text` do cầu nối gửi (không tự dịch hay ghép câu).
 * - Phân biệt rõ `ok: true` (thành công) và `ok: false` (lỗi).
 * - Bỏ qua mọi bản tin sai kiểu mà không làm mất thông báo hợp lệ đang hiển thị.
 * - Tự ẩn sau một khoảng thời gian ngắn (`CUP_OFFLINE_RESULT_AUTO_HIDE_MS`), reset khi có tin mới.
 */

export const CUP_OFFLINE_RESULT_AUTO_HIDE_MS = 6_000;

export interface CupOfflineCommandResultNotice {
  kind: string;
  ok: boolean;
  text: string;
  isError: boolean;
  timerState: string | null;
}

export interface CupOfflineCommandResultControllerOptions {
  onChange: (notice: CupOfflineCommandResultNotice | null) => void;
  autoHideMs?: number;
}

export interface CupOfflineCommandResultController {
  handleInbound(raw: unknown): boolean;
  clear(): void;
  dispose(): void;
}

/** Xác thực fail-closed bản tin `offline_command_result` từ cầu nối; sai kiểu trả `null`. */
export function parseCupOfflineCommandResult(raw: unknown): CupOfflineCommandResultNotice | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== 'offline_command_result') return null;
  if (typeof obj.kind !== 'string' || obj.kind.trim().length === 0) return null;
  if (typeof obj.ok !== 'boolean') return null;
  if (typeof obj.text !== 'string' || obj.text.trim().length === 0) return null;
  if (
    obj.timer_state !== undefined &&
    obj.timer_state !== null &&
    typeof obj.timer_state !== 'string'
  ) {
    return null;
  }

  return {
    kind: obj.kind,
    ok: obj.ok,
    text: obj.text,
    isError: !obj.ok,
    timerState: typeof obj.timer_state === 'string' ? obj.timer_state : null,
  };
}

/** Tạo bộ điều khiển hiển thị + tự ẩn cho kết quả lệnh ngoại tuyến trên trang Cốc. */
export function createCupOfflineCommandResultController(
  options: CupOfflineCommandResultControllerOptions,
): CupOfflineCommandResultController {
  const autoHideMs = options.autoHideMs ?? CUP_OFFLINE_RESULT_AUTO_HIDE_MS;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function clearTimer(): void {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  return {
    handleInbound(raw: unknown): boolean {
      if (disposed) return false;
      const notice = parseCupOfflineCommandResult(raw);
      if (!notice) return false;

      clearTimer();
      options.onChange(notice);
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (!disposed) {
          options.onChange(null);
        }
      }, autoHideMs);
      return true;
    },

    clear(): void {
      clearTimer();
      if (!disposed) {
        options.onChange(null);
      }
    },

    dispose(): void {
      disposed = true;
      clearTimer();
    },
  };
}
