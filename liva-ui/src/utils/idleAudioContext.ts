/**
 * idleAudioContext — trả loa cho hệ điều hành khi không còn tiếng để phát.
 *
 * Một `AudioContext` ở trạng thái `running` giữ thiết bị ra kể cả khi không có
 * nguồn nào. Trên macOS, loa bị giữ như vậy làm "Hey Siri" kém nhạy và chặn máy
 * tự ngủ — cùng lý do với `liva-native-core/src/tts/output_device.rs`.
 */

/** Đủ dài để không ngắt giữa hai câu của cùng một lượt trả lời. */
export const IDLE_SUSPEND_MS = 5000;

export interface IdleSuspender {
  /** Đếm lại từ đầu: gọi mỗi khi vừa phát xong hoặc vừa dựng context. */
  touch: () => void;
  cancel: () => void;
}

export function createIdleSuspender(
  getContext: () => AudioContext | null,
  isBusy: () => boolean,
  delayMs: number = IDLE_SUSPEND_MS
): IdleSuspender {
  let timer: ReturnType<typeof setTimeout> | null = null;

  function cancel(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  async function suspendNow(): Promise<void> {
    const ctx = getContext();
    if (!ctx || isBusy() || ctx.state !== 'running') return;
    try {
      await ctx.suspend();
      // Tiếng mới có thể được xếp lịch trong lúc `suspend()` còn treo: khi đó
      // `state` vẫn là `running` nên bên phát không gọi `resume()`.
      if (isBusy()) await ctx.resume();
    } catch {
      // Context vừa bị đóng: loa đã được trả.
    }
  }

  function touch(): void {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      void suspendNow();
    }, delayMs);
  }

  return { touch, cancel };
}
