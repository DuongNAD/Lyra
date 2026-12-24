---
title: "Thay đồ trên cốc (24/12/2026): vòng sáng quét, vuốt để đổi, tủ đồ nhiều bộ khác dáng"
updated: 2026-12-24
commit: ed172ec29
status: living
covers:
  - liva-ui/src/utils/avatarOutfitScan.ts
  - liva-ui/src/utils/avatarSharedTextures.ts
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

### Trên Pi 5 thật

Đo ngày 24/12/2026, màn 1080x2400 ở 53 Hz, trang `cup.html?profile=pi&maxfps=30&mock=1`. Mỗi số đo 4 giây khi đứng yên, có ảnh chụp màn kèm theo để chắc đúng bộ.

| Bộ | Lưới đầy đủ (tam giác) | Khung/giây | Lưới giảm | Khung/giây | Chip đồ hoạ vẽ |
|---|---|---|---|---|---|
| Đồ gốc | 50 nghìn | 29,9 | giữ nguyên | 29,9 | 49% |
| Taygeta | 131 nghìn | 29,9 | 55 nghìn | 29,9 | 58% |
| Tarazed | 136 nghìn | 25,9 | 55 nghìn | 29,8 | 54% |
| Kochab | 132 nghìn | 27,0 | 55 nghìn | 29,9 | 55% |
| Alhena | 161 nghìn | 29,8 | 55 nghìn | 29,8 | 57% |
| Nashira | 172 nghìn | 24,5 | 55 nghìn | 29,8 | 55% |
| Deneb | 175 nghìn | 27,6 (lượt đo trước, 13:57) | 60 nghìn | 29,9 | 54% |
| Ascella | 115 nghìn | chưa đo | 55 nghìn | 29,9 | 52% |

Cột chip đồ hoạ đo sau khi lớp hạt nền trên Pi hạ còn 15 lần vẽ mỗi giây; trước đó đồ gốc tốn 63–66%. Số này dao động khoảng 10 điểm giữa các lần đo.

#### Khựng lúc đổi bộ

Đo tối 24/12/2026 trên cùng màn, mỗi bản đổi năm lần liên tiếp, bộ nào cũng mặc lần đầu:

| Bản | Khung lâu nhất mỗi lần đổi | Tổng các khung quá 60 ms, trung bình |
|---|---|---|
| Trước | 761, 87, 131, 142, 121 ms | 1.257 ms |
| Sau | 129, 95, 78, 100, 128 ms | 520 ms |

- Chín bộ đồ có ảnh tóc, mặt, phụ kiện giống nhau từng byte. Bộ mới dùng lại ảnh đã có trên chip đồ hoạ (`avatarSharedTextures.ts`), chỉ đẩy ảnh của riêng bộ đồ. Dựng bộ mới thì giữ nguyên các ảnh này, đừng nén lại.
- Lần vẽ đầu three tính hình cầu bao của lưới gắn xương trên từng đỉnh, 110 ms trong một khung, chỉ để xếp thứ tự vẽ. Nay đặt sẵn hình cầu của lưới lúc nghỉ.
- Dọn lưới của bộ mới chia ra nhiều khung.

Khung 761 ms chỉ gặp một lần, ở lần đổi đầu sau khi mở trang; ép biên dịch lại chương trình vẽ không làm nó lặp lại, nên chưa rõ nguyên nhân. Phần còn lại chủ yếu là tính động tác cho thân mới, 40–60 ms mỗi động tác, chỉ xảy ra lần đầu mặc bộ đó; mặc lại chỉ còn một khung 71 ms.

Giảm lưới chỉ gộp một đỉnh vào đỉnh cạnh nó và không gộp ngang đường nối của ảnh màu, nên đỉnh còn lại giữ nguyên màu, xương và pháp tuyến gốc. Cách giảm bằng Blender làm rách viền neon ở khuỷu tay Nashira nên không dùng.

### Chỗ nghẽn của Pi

Cùng ngày, cùng trang, đo khi Lyra đang đứng yên:

| Thêm vào | Khung/giây | Ghi chú |
|---|---|---|
| Không gì | 29,8 | CPU 9% |
| 2 nhân CPU tính liên tục | 29,9 | CPU 59% |
| 3 nhân CPU tính liên tục, ưu tiên thấp | 29,9 | CPU 83% |
| 1 luồng chép bộ nhớ liên tục | 21,5 | chip đồ hoạ 91% |

Nghẽn ở băng thông bộ nhớ, không ở sức tính. Mô hình học máy nhỏ thì thêm được; mô hình đọc bộ nhớ liên tục (như mô hình ngôn ngữ chạy ngay trên Pi) sẽ làm hình khựng.

Khung cảnh nền: ảnh tĩnh toàn màn tốn thêm khoảng 1% chip đồ hoạ; thêm hai lớp lớn trôi liên tục thì tốn thêm khoảng 19% và nhịp trang tụt từ 53 xuống 40.

## Còn lại

1. Tính sẵn động tác cho mọi bộ lúc cốc rảnh, để lần đầu mặc cũng không khựng; đo thời gian từ lúc bảo tới lúc quét.
2. Đổi đồ bằng lời nói; tự chọn theo thời tiết và giờ.
3. Các tệp nhân vật và trang phục nằm ngoài git (giấy phép), không vào bộ cài.
