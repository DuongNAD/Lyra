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

export interface ChatShiftSample {
  avatar: { x: number; width: number } | null | undefined;
  viewportWidth: number;
  /** Khung đang mở ở chỗ mặc định (người dùng tự kéo đi thì coi như không). */
  open: boolean;
  /** Con trỏ gõ đang ở trong khung. */
  typing: boolean;
  /** Người dùng đang cầm nhân vật. */
  dragging: boolean;
  /** ms, đơn điệu. */
  now: number;
}

/**
 * Giữ độ lùi của khung chat qua các lần đo. Chỉ tính lại lúc khung vừa mở, hoặc khi nhân vật đã
 * đứng yên (tâm lệch dưới 4 px qua hai lần đo liền) và không ai đang gõ.
 */
export function createChatShift() {
  let shift = 0;
  let wasOpen = false;
  let last: { center: number; at: number } | null = null;
  let still = 0;

  return (s: ChatShiftSample): number => {
    if (!s.open) {
      wasOpen = false;
      last = null;
      return (shift = 0);
    }
    const opening = !wasOpen;
    wasOpen = true;
    const center = s.avatar ? s.avatar.x + s.avatar.width / 2 : null;
    if (center === null || s.dragging) {
      last = null;
      still = 0;
    } else if (!last || s.now - last.at >= 100) {
      // Các lần đo dồn cùng lúc (watcher và hẹn giờ) không tính: đang đi cũng ra hai số giống nhau.
      still = last && Math.abs(center - last.center) < 4 ? still + 1 : 0;
      last = { center, at: s.now };
    }
    if (opening) return (shift = chatShiftPx(s.avatar, s.viewportWidth));
    if (still < 2 || s.typing || !s.avatar) return shift;

    const next = chatShiftPx(s.avatar, s.viewportWidth);
    const right = s.viewportWidth - 16 - shift;
    const covers = right > s.avatar.x && right - 400 < s.avatar.x + s.avatar.width;
    // Vùng trễ: lệch một bậc mà khung chưa đè lên nhân vật thì để yên, nhịp thở không làm khung rung.
    if (!covers && Math.abs(next - shift) <= 16) return shift;
    return (shift = next);
  };
}
