/**
 * useSlowReplyNotice.ts — Thông báo chờ phản hồi sau 1,5 giây (KD32 / CHO-CO-BAO)
 * ================================================================================
 * Trên máy yếu, câu đầu có thể mất nhiều giây trước khi xuất hiện chữ hoặc tiếng
 * đầu tiên. Composable này chỉ bật thông báo ngắn sau ngưỡng `delayMs` (mặc định
 * 1 500 ms) để không chớp trên máy nhanh, và ẩn ngay lập tức khi có chữ trả lời
 * thật hoặc có âm thanh đầu tiên, hoặc khi lượt bị huỷ/kết thúc.
 */
import { computed, getCurrentScope, onScopeDispose, readonly, ref } from 'vue';

export const SLOW_REPLY_NOTICE_DELAY_MS = 1_500;

export type SlowReplyNoticeKind = 'first' | 'subsequent';

export interface UseSlowReplyNoticeOptions {
  /** Độ trễ trước khi hiện thông báo (ms). Mặc định 1 500 ms. */
  delayMs?: number;
}

export function useSlowReplyNotice(options: UseSlowReplyNoticeOptions = {}) {
  const delayMs = Math.max(0, options.delayMs ?? SLOW_REPLY_NOTICE_DELAY_MS);
  const visible = ref(false);
  const isWaiting = ref(false);
  const hasCompletedReply = ref(false);

  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  /** Bắt đầu chờ một lượt mới (nếu đang chờ cùng lượt thì giữ nguyên đồng hồ). */
  const beginWaiting = () => {
    if (isWaiting.value) return;
    isWaiting.value = true;
    visible.value = false;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (isWaiting.value) {
        visible.value = true;
      }
    }, delayMs);
  };

  /** Ẩn ngay khi đã có chữ trả lời thật hoặc âm thanh đầu tiên của lượt. */
  const markFirstOutput = () => {
    clearTimer();
    visible.value = false;
    isWaiting.value = false;
    hasCompletedReply.value = true;
  };

  /** Dừng chờ khi lượt bị huỷ, rỗng, lỗi hoặc ngắt kết nối (không tính là đã trả lời xong). */
  const cancelWaiting = () => {
    clearTimer();
    visible.value = false;
    isWaiting.value = false;
  };

  const dispose = () => {
    cancelWaiting();
  };

  if (getCurrentScope()) {
    onScopeDispose(dispose);
  }

  const kind = computed<SlowReplyNoticeKind>(() =>
    hasCompletedReply.value ? 'subsequent' : 'first',
  );

  return {
    visible: readonly(visible),
    isWaiting: readonly(isWaiting),
    kind,
    beginWaiting,
    markFirstOutput,
    cancelWaiting,
    dispose,
  };
}
