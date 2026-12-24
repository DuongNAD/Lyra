---
title: "Thay đồ trên cốc (24/12/2026): vòng sáng quét, vuốt để đổi, tủ đồ nhiều bộ khác dáng"
updated: 2026-12-24
commit: eab7fe419
status: living
covers:
  - liva-ui/src/utils/avatarOutfitScan.ts
  - liva-ui/src/cup/cupWardrobe.ts
---

# Thay đồ trên cốc

Lời chủ dự án 24/12: "làm nhiều animation quần áo để thay cho model 3D trên cốc chứ k phải đổi màu quần áo, vì chủ yếu trên cốc model 3D sẽ đứng yên làm nhiều tương tác với người dùng", "theo cyperang đi" (hiểu là cyberpunk), "k thích áo dài việt nam lắm".

## Người dùng thấy gì

- Vuốt ngang trên màn cốc: sang trái là bộ kế, sang phải là bộ trước, đi vòng.
- Vừa vuốt, nhân vật cúi xem tay áo; bộ mới được chuẩn bị trong lúc đó.
- Một vòng sáng quét dọc người trong 1,7 giây: phía vòng đã đi qua là bộ mới. Bốn kiểu dùng lần lượt (từ chân lên, từ đầu xuống, hai kiểu nghiêng, màu khác nhau).
- Quét xong, nhân vật khoe: vui, nhún nhảy, xem tay, chống hông, cũng lần lượt.
- Để yên 30 phút thì tự đổi bộ. Đang ngủ hay đang mở bảng thông tin thì không đổi.

Không có `models/vrm/tu-do.json` thì cốc chỉ có một bộ và chạy như trước.

## Cách làm

Mỗi bộ là một tệp VRM trọn vẹn, nên lúc quét có hai nhân vật chồng khít trong cảnh, chia bằng mặt cắt của three. Nhân vật cũ vẫn do mọi lớp động tác điều khiển; nhân vật mới chép tư thế từng khung. Việc nặng (ảnh, shader, lưới, clip) chia ra nhiều khung. Bộ mới hỏng lúc chuẩn bị thì bỏ, nhân vật cũ vẫn đứng đó.

Clip nhịp theo thân đã tính thì giữ lại cho lần mặc sau.

Chỉ đổi có hoạt cảnh khi đang vẽ bình thường; đang bị xách, cửa sổ bị che hay máy đang hạ mức vẽ thì thay thẳng.

## Đã đo

Khoảng cách dài nhất giữa hai khung khi đổi, trong Chrome trên Mac M5, ảnh 2048:

| | Trước | Nay |
|---|---|---|
| Hồ sơ máy bàn | 717 ms | 55 ms |
| Hồ sơ Pi (chạy trên Mac) | chưa đo | 59 ms |

Trên Pi thật: **chưa đo**. Các bộ thử có 115–175 nghìn tam giác, bản đang chạy trên cốc khoảng 49 nghìn, nên có thể phải giảm lưới.

## Còn lại

1. Đo trên Pi: khung hình từng bộ khi đứng yên, độ khựng khi đổi, thời gian từ lúc vuốt tới lúc quét.
2. Đổi đồ bằng lời nói; tự chọn theo thời tiết và giờ.
3. Các tệp nhân vật và trang phục nằm ngoài git (giấy phép), không vào bộ cài.
