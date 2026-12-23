/** Chỗ đứng của nhân vật so với giao diện của widget: hàm thuần, không đụng DOM. */

/**
 * Khung chat (neo mép phải) phải lùi thêm bao nhiêu px để không che nhân vật.
 * Nhường bằng cách dời khung sang trái nhân vật; không che hoặc bên trái không đủ chỗ thì để yên.
 */
export function chatShiftPx(
  avatar: { x: number; width: number } | null | undefined,
  viewportWidth: number,
  panelWidth = 400,
  inset = 16,
  gap = 8,
): number {
  if (!avatar || !(avatar.width > 0)) return 0;
  const right = viewportWidth - inset;
  const clear = avatar.x + avatar.width + gap <= right - panelWidth || avatar.x >= right + gap;
  // Làm tròn lên bậc 16 px để khung không rung theo từng nhịp thở của nhân vật.
  const shift = Math.ceil((right - (avatar.x - gap)) / 16) * 16;
  return clear || right - shift - panelWidth < inset ? 0 : shift;
}

/** Chỗ người dùng đặt nhân vật lần cuối: rời đi xem thẻ thì nhớ, người dùng tự dời thì quên. */
export function createCardHome() {
  let home: number | null = null;
  return {
    /** Gọi mỗi khi sắp đi tới thẻ; đang đi dở (thẻ thứ hai) thì giữ chỗ cũ. */
    leave(x: number | undefined) {
      home ??= x ?? null;
    },
    back: (): number | null => home,
    userPlaced() {
      home = null;
    },
  };
}
