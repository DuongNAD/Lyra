/**
 * avatarWebglContext.ts — Bộ giữ trạng thái mất/khôi phục ngữ cảnh WebGL dùng chung (KA88 / N85)
 * ============================================================================================
 * Dùng chung cho cả hai đường dựng avatar:
 *   - Worker `OffscreenCanvas`: `liva-ui/src/workers/avatarWorker.ts`
 *   - Dự phòng luồng chính: `liva-ui/src/composables/use3DModel.ts`
 *
 * Bất biến vòng đời:
 * - Khi nhận `webglcontextlost`: gọi `event.preventDefault()`, đánh dấu `contextLost = true`,
 *   dừng vòng vẽ và báo trạng thái cảnh báo lên trang (không động tới mic hay hẹn giờ).
 * - Khi nhận `webglcontextrestored`: đánh dấu `contextLost = false`, `awaitingFirstRestoredFrame = true`
 *   để dựng lại phần GPU bị mất và khởi động lại vòng vẽ — **chưa** xoá cảnh báo ngay.
 * - Chỉ khi `markFrameRendered()` chạy sau một khung vẽ hoàn tất không lỗi thì mới phát
 *   `onFirstFrameAfterRestore` để xoá cảnh báo trên trang.
 * - Khi chủ động huỷ renderer: BẮT BUỘC gọi `detach()` **trước** `renderer.forceContextLoss()`.
 *   Sau `detach()`, mọi sự kiện muộn đều bị bỏ qua an toàn.
 */

export interface WebglContextGuardState {
  lossCount: number;
  restoreCount: number;
  contextLost: boolean;
  awaitingFirstRestoredFrame: boolean;
  detached: boolean;
}

export interface WebglEventLike {
  preventDefault?: () => void;
}

export interface WebglEventTargetLike {
  addEventListener?: (type: string, listener: (event: WebglEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebglEventLike) => void) => void;
}

export interface WebglContextGuardCallbacks {
  onContextLost: (state: WebglContextGuardState) => void;
  onContextRestored: (state: WebglContextGuardState) => void;
  onFirstFrameAfterRestore: (state: WebglContextGuardState) => void;
}

export interface WebglContextGuard {
  /** Gọi ngay sau khi một khung vẽ `render()`/`composer.render()` hoàn tất không lỗi. */
  markFrameRendered(): void;
  /** Tháo cả hai listener `webglcontextlost` / `webglcontextrestored` (gọi TRƯỚC `forceContextLoss()`). */
  detach(): void;
  isContextLost(): boolean;
  isAwaitingFirstRestoredFrame(): boolean;
  getState(): WebglContextGuardState;
}

export function attachWebglContextGuard(
  canvas: WebglEventTargetLike | null | undefined,
  callbacks: WebglContextGuardCallbacks,
): WebglContextGuard {
  let lossCount = 0;
  let restoreCount = 0;
  let contextLost = false;
  let awaitingFirstRestoredFrame = false;
  let detached = false;

  const snapshot = (): WebglContextGuardState => ({
    lossCount,
    restoreCount,
    contextLost,
    awaitingFirstRestoredFrame,
    detached,
  });

  const handleLost = (event: WebglEventLike): void => {
    event?.preventDefault?.();
    if (detached) return;
    lossCount += 1;
    contextLost = true;
    awaitingFirstRestoredFrame = false;
    callbacks.onContextLost(snapshot());
  };

  const handleRestored = (): void => {
    if (detached) return;
    restoreCount += 1;
    contextLost = false;
    awaitingFirstRestoredFrame = true;
    callbacks.onContextRestored(snapshot());
  };

  if (typeof canvas?.addEventListener === 'function') {
    canvas.addEventListener('webglcontextlost', handleLost);
    canvas.addEventListener('webglcontextrestored', handleRestored);
  }

  return {
    markFrameRendered(): void {
      if (detached || contextLost || !awaitingFirstRestoredFrame) return;
      awaitingFirstRestoredFrame = false;
      callbacks.onFirstFrameAfterRestore(snapshot());
    },

    detach(): void {
      if (detached) return;
      detached = true;
      if (typeof canvas?.removeEventListener === 'function') {
        canvas.removeEventListener('webglcontextlost', handleLost);
        canvas.removeEventListener('webglcontextrestored', handleRestored);
      }
    },

    isContextLost(): boolean {
      return contextLost;
    },

    isAwaitingFirstRestoredFrame(): boolean {
      return awaitingFirstRestoredFrame;
    },

    getState(): WebglContextGuardState {
      return snapshot();
    },
  };
}
