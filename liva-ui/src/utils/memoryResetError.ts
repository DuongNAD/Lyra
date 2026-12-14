/**
 * memoryResetError.ts — Chuẩn hoá thông báo lỗi cho thao tác xoá toàn bộ ký ức (K235)
 * ====================================================================================
 * Tách khỏi `useGateway.ts` để các màn hình như `SettingsView.vue` dùng chung mà không
 * bị vỡ khi bài test mock riêng `useGateway`.
 */

export function formatMemoryResetError(rawErr: unknown): string {
  const detail = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '').trim();
  if (!detail) {
    return 'Không nhận được phản hồi hợp lệ từ Lyra Core.';
  }
  if (
    /reset_memory/i.test(detail) &&
    /(chưa được cài đặt|not implemented|unknown command)/i.test(detail)
  ) {
    return 'Tính năng xoá toàn bộ ký ức (reset_memory) chưa được bật ở lõi Lyra. Bạn có thể xoá từng ký ức tại mục Không gian Trí nhớ.';
  }
  return detail;
}
