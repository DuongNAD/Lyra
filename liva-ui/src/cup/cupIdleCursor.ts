import './cupIdleCursor.css';

/** Con trỏ đứng yên bao lâu thì ẩn. */
export const CUP_CURSOR_IDLE_MS = 3_000;
export const CUP_CURSOR_HIDDEN_CLASS = 'cup-cursor-hidden';

/**
 * Màn cốc không có cảm ứng và thường không cắm chuột, nhưng labwc vẫn vẽ con trỏ đè lên Lyra.
 * Ẩn ngay từ đầu, rê chuột thật thì hiện lại để còn bấm được bảng ghép mã PIN.
 */
export function installCupIdleCursor(idleMs = CUP_CURSOR_IDLE_MS, doc: Document = document): () => void {
  const root = doc.documentElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hide = (): void => root.classList.add(CUP_CURSOR_HIDDEN_CLASS);
  const show = (): void => {
    root.classList.remove(CUP_CURSOR_HIDDEN_CLASS);
    clearTimeout(timer);
    timer = setTimeout(hide, idleMs);
  };
  const onMove = (event: MouseEvent): void => {
    // Chromium tự phát mousemove khi khung hình đổi dưới con trỏ đứng yên; độ dời bằng 0.
    if (event.movementX === 0 && event.movementY === 0) return;
    show();
  };
  hide();
  doc.addEventListener('mousemove', onMove, { passive: true });
  doc.addEventListener('mousedown', show, { passive: true });
  return () => {
    clearTimeout(timer);
    doc.removeEventListener('mousemove', onMove);
    doc.removeEventListener('mousedown', show);
    root.classList.remove(CUP_CURSOR_HIDDEN_CLASS);
  };
}
