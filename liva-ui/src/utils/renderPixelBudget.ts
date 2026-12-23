export const MAX_RENDER_PIXELS = 1920 * 1080;

/**
 * Màn Retina của MacBook có tới 5,6 triệu điểm ảnh. Widget phủ kín màn hình nên trần Full HD
 * làm nhân vật bị vẽ ở khoảng 60 % độ nét rồi phóng to. Chỉ nâng trên macOS, nơi đã đo GPU.
 */
export const MAC_MAX_RENDER_PIXELS = 2940 * 1912;

export function maxRenderPixels(): number {
  const isMac = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent);
  return isMac ? MAC_MAX_RENDER_PIXELS : MAX_RENDER_PIXELS;
}
