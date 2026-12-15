/**
 * Vòng đời tài liệu cho trang cốc (`cup.html`) — KA24.
 *
 * Khi trình duyệt nạp lại trang (`location.reload()`, `page.goto()`) hoặc rời trang,
 * Vue không tự gọi `onUnmounted()` cho root app, khiến Web Worker (`avatarWorker.ts`)
 * và ngữ cảnh WebGL trên OffscreenCanvas không chạy đường giải phóng tường minh.
 * Bộ trợ giúp này móc vào sự kiện `pagehide` (chạy đúng 1 lần, không ảnh hưởng lúc
 * trang vẫn mở hay chỉ ẩn tab) để tháo ứng dụng Vue và dọn sạch tài nguyên GPU.
 */

export interface PageHideEventTarget {
  addEventListener: (
    type: 'pagehide',
    listener: EventListener,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener: (
    type: 'pagehide',
    listener: EventListener,
    options?: boolean | EventListenerOptions
  ) => void;
}

/**
 * Đăng ký hàm dọn dẹp chạy tối đa một lần khi sự kiện `pagehide` phát ra.
 * Trả về hàm huỷ đăng ký an toàn (gọi nhiều lần không lỗi).
 */
export function installCupPageHideTeardown(
  onTeardown: () => void,
  target: PageHideEventTarget | null = window
): () => void {
  if (!target) {
    return () => {};
  }

  let active = true;

  const detach = (): void => {
    if (!active) return;
    active = false;
    target.removeEventListener('pagehide', handlePageHide);
  };

  const handlePageHide: EventListener = () => {
    if (!active) return;
    detach();
    onTeardown();
  };

  target.addEventListener('pagehide', handlePageHide);
  return detach;
}
