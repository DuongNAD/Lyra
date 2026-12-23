---
title: "Đồ vật ánh sáng (23/12/2026): màn hình ảo (V-1, đã làm trên Mac), ghế và tách trà (kế hoạch)"
updated: 2026-12-23
commit: c992b0d0a
status: living
covers:
  - liva-ui/src/components/ToolPanel.vue
  - liva-ui/src/components/HoloScreen.vue
  - liva-ui/src/composables/useHoloScreen.ts
  - liva-ui/src/utils/holoScreen.ts
---

# Đồ vật ánh sáng

Ngày 23/12/2026 chủ dự án nói (qua máy Windows): "model 3D cũng nên có các vật dụng như một màn máy tính ảo giống Iron Man và tạo vật từ hư không, ví dụ tự tạo ra một cái ghế để ngồi hoặc một tách trà để uống".

**Trạng thái:** V-1 (màn hình ảo) đã có mã và đã xem trong Chrome trên Mac với sự kiện công cụ bơm giả; chưa thử trong vỏ Tauri, trên Windows và trên Pi. V-2 tới V-4 vẫn là kế hoạch.

## 1. Người dùng thấy gì

| Đồ vật | Khi nào hiện | Lyra làm gì | Khi nào tan |
|---|---|---|---|
| **Màn hình ảo** | **Mọi lần** Lyra tra cứu hoặc dùng công cụ (chủ dự án chốt 23/12) | Vẫy tay mở màn, nhìn theo, chạm và vuốt | Xong việc và bạn đã xem (10 giây), hoặc bạn bấm đóng. Đồng hồ đếm ngược: xem luật 5 phút bên dưới |
| **Ghế** | Bạn im lặng lâu, hoặc bảo "ngồi đi" | Phẩy tay ra sau, ghế hiện, ngồi xuống, đung đưa chân | Bạn gọi, nói chuyện, hoặc xách lên |
| **Tách trà** | Đang nghỉ (nhất là khi ngồi), hoặc trò chuyện nhẹ | Xoè tay, tách hiện trong lòng bàn tay, thổi, nhấp một ngụm | Lyra cần nói dài hoặc cần tay |

**Luật 5 phút (23/12).** Màn đếm ngược chỉ ở lại suốt khi hẹn còn từ 5 phút trở xuống, và đóng khi đổ chuông. Hẹn dài hơn thì màn đóng sau 10 giây. Thẻ cũ (khi tắt màn ảo) luôn đóng sau 10 giây. Esc không đóng màn: Esc là phím dừng khẩn.

**Nợ.** Đến giờ chuông, màn của hẹn dài không hiện lại: lúc chuông chỉ có thẻ báo sẵn có của widget, chưa có đường mở lại màn.

Đồ vật hiện **vì có lý do**, không ngẫu nhiên. Trên màn hình ảo chỉ có dữ liệu thật; không vẽ số trang trí giả.

Kiểu hiện: hạt sáng bay tụ lại, thành khung lưới, rồi thành khối đặc trong khoảng 0,7 giây. Tan thì ngược lại, nhanh hơn. Màu theo từng nhân vật: Lyra xanh ngọc, Taygeta cam tím. Hình khối tự dựng, không dùng tên, logo hay thiết kế của phim.

## 2. Đã có sẵn gì

- **Bảng công cụ** (`liva-ui/src/components/ToolPanel.vue`) đã nhận dữ liệu thật của công cụ (đang chạy, xong, lỗi), và Lyra đã biết tới đứng cạnh nó. Màn hình ảo là cách trình bày mới của bảng này, không phải một nguồn dữ liệu mới.
- **Nền dưới chân** (`liva-ui/src/utils/avatarGroundPatch.ts`) là mẫu cho đồ vật dựng bằng mã: tạo khi cần, dọn sạch khi bỏ, không cần tệp model.
- **Bộ điều phối hành vi** (nhánh `lead/r19-hanh-vi`, tài liệu 34) đã có thứ tự ưu tiên trạng thái. Đồ vật chen vào giữa "nghĩ" và "rảnh".
- **Lớp khớp tay theo thân** (nhánh `lead/r19-co-tay-chay`) giữ được điểm chạm đầu ngón và cặp tay trên các thân khác nhau. Cầm tách và chạm màn dùng lại lớp này.

## 3. Cách làm

**Một bảng mô tả đồ vật, một máy trạng thái chung.** Mỗi đồ vật khai: bám vào đâu (tay, chân, trước mặt), dáng đi kèm, điều kiện hiện, điều kiện tan, màu. Thêm đồ vật mới là thêm một dòng và một hình.

Thứ tự ưu tiên: bị xách, rồi nghe và nói, rồi dùng đồ vật, rồi nghỉ. Bị ngắt giữa chừng thì đồ vật tan ngay trong 0,25 giây và tay về dáng đúng; không bao giờ còn dáng cầm mà không có đồ.

### V-1 · Màn hình ảo (đã làm)

**Dựng thế nào.** Màn là DOM/SVG nghiêng bằng CSS 3D (14 độ quanh trục đứng), không phải tấm 3D trong cảnh như kế hoạch đầu. Lý do: chữ khớp khung từng điểm ảnh, không thêm lượt vẽ 3D, tay nhân vật hiện trước mặt màn. Có hai lớp: kính và viền nằm sau khung vẽ nhân vật; chữ và nút nằm trước, vì khung vẽ bắt chuột cả cửa sổ nên nếu chữ nằm sau thì không bấm đóng và không bôi chọn được.

| Phần | Ở đâu |
|---|---|
| Hình học, máy trạng thái, màu, câu lỗi | `liva-ui/src/utils/holoScreen.ts` |
| Đồng hồ, chọn bên, tan khi bị ngắt | `liva-ui/src/composables/useHoloScreen.ts` |
| Khung, chuyển động | `liva-ui/src/components/HoloScreen.vue`, `holoScreen.css` |
| Nội dung | `ToolPanel.vue`, biến thể `holo` (thời tiết, đếm ngược, danh sách tối đa 5 dòng, lỗi) |
| Năm động tác, hai bên | `scripts/avatar-clips/clips_f.py`, `lyra_holo_{open,touch,swipe,point,close}{,_r}.vrma` |

**Hành vi.** Màn hiện lần đầu khoảng 0,7 giây, gập 0,3 giây, tan 0,25 giây khi bị xách, khi nghe, hoặc khi nói quá 6 giây. Công cụ xong nhanh vẫn giữ tối thiểu 1,8 giây. Bấm đóng thì gập ngay và kết quả về sau của lượt đó bị bỏ. Trò chuyện không gọi công cụ thì không hiện màn. Công cụ tiếp theo dùng lại màn đang mở. Đứng sát mép thì màn đổi bên. Khi màn đang mở Lyra chỉ thở, chớp mắt và liếc: không động tác đứng yên, không ngắm bướm, không đổi tư thế, không tự đi. Công tắc tắt nằm trong cài đặt; "giảm chuyển động" thì chỉ mờ dần.

**Đã đo (Chrome trên Mac).**

- Tương phản chữ với điểm ảnh nền xấu nhất, trên nền trắng, đen, sáng, tối và nhiều chi tiết: thấp nhất 5,49.
- Thời gian luồng chính mỗi khung (CDP `TaskDuration`, hai lượt, 6 giây mỗi trạng thái): màn đóng 0,70 tới 0,85 ms; màn mở 0,77 tới 1,03 ms. Chênh lệch nhỏ cỡ dao động giữa hai lượt; không tính thời gian GPU ghép lớp.
- Tay áo, thước `do_ao.py` trên ba thân: 0,0 mm ở cả mười clip.
- Chuột (sự kiện Chrome tổng hợp): nút đóng bấm được, chữ bôi chọn được, bốn điểm trống quanh màn không nằm trong vùng bấm.
- Mép cửa sổ: xách Lyra sát mép trái và mép phải ở cửa sổ 1440x900 và 1920x1080, màn tự đổi bên, khoảng cách tới mép gần nhất từ 130 px. Hàm đặt khung giữ tối thiểu 12 px kể cả tấm sau (có test).

**Chưa đạt.**

- Đầu ngón chưa giữ được trong 1 cm trên cả ba thân. Lệch theo chiều sâu đo được (âm là thiếu tới màn): thân 12d -1,7 tới 2,8 cm; 0.2.5 -2,0 tới 1,0 cm; Taygeta 1,0 tới 4,8 cm. Màn phẳng nên trên hình người xem không thấy chiều sâu này.
- Trên thân 0.2.5 (bản 0.2.6 cùng khung tay) và Taygeta, việc đặt lại tay cho chạm mặt màn làm cổ tay bẻ ngang hoặc xoắn quá giới hạn trong dữ liệu clip (đo trên khung `bellatrix-0.2.6-thu5.vrm` và `taygeta-v5.vrm`); lớp chặn khớp đưa về lúc chạy, xem cận cảnh chỉ vào màn không thấy gãy cổ tay. Mười clip được ghi nợ `khop` riêng cho hai thân này trong `liva-ui/tests/assets/armJointLimits.test.ts`; thân dựng clip và khung mhjrt12d không có lỗi.
- Ngón trỏ của Taygeta cong sẵn lúc nghỉ nên lúc đầu nhìn như nắm tay. Lúc nạp clip màn, `retargetHandsToBody` bù lại độ cong đó (đốt giữa lệch so với đốt gốc: 17 độ còn 4 độ, đo trong app).

Bố cục đếm ngược cần lõi phát `tool_start`, `tool_result` cho hẹn giờ; phần đó nằm ở nhánh `lead/r19-hen-gio-su-kien`, liva-case đã xem hai nhánh chạy chung trên Windows.

**Chưa có.** Thời tiết chỉ có bốn trường vì lõi trả một câu chữ. Chưa thử chế độ worker.

### V-2 · Ghế

- Động tác mới: ngồi xuống, ba kiểu ngồi nghỉ, đứng lên. Đây là phần khó nhất vì quần áo và váy của tám nhân vật khác nhau khi gập hông.
- Dáng ngồi khép gối, kín đáo.
- Đạt khi: hông và đùi không lún vào mặt ghế quá 1 cm, chân không xuyên đất, bị xách lúc đang ngồi thì chuyển sang dáng rũ không bật.

### V-3 · Tách trà

- Bám vào bàn tay; động tác: tạo tách, thổi, nhấp, hạ, cất. Có hơi nước mảnh bay lên.
- Lyra đang nói thì tách hạ xuống ngang ngực, không uống lúc môi đang cử động.
- Đạt khi: tách không xuyên ngón và mặt (tối đa 3 mm), vành tách chạm môi lệch dưới 1 cm.

### V-4 · Sau đó

Gối ôm khi buồn ngủ, ô khi trời mưa, quạt khi nóng, khăn len khi lạnh. Bốn món này nối được vào thời tiết và giờ giấc đã có. Chỉ làm khi V-1 tới V-3 được chủ dự án duyệt hình.

## 4. Giới hạn phải giữ

- Không có đồ vật thì không tốn thêm gì: không vẽ, không giữ bộ nhớ.
- Có đồ vật: mục tiêu thêm dưới 1,5 ms mỗi khung trên Mac và Windows; trên Pi vẫn từ 30 khung hình một giây, không đủ thì tắt hạt, giữ khối. Các số này là mục tiêu, **chưa đo**.
- Vùng bấm và khung cửa sổ nới theo đồ vật rồi thu lại; không che nút và ô nhập.
- Có công tắc tắt trong cài đặt; "giảm chuyển động" thì đồ vật hiện mờ dần, không có hạt.
- Hình tự dựng bằng mã. Nếu phải dùng model tải ngoài thì ghi giấy phép vào `THIRD_PARTY_NOTICES.md` và hỏi chủ dự án trước khi tải.

## 5. Chia việc

| Phần | Ai |
|---|---|
| Hình khối, hiệu ứng, động tác, bộ điều phối | Mac |
| Trường dữ liệu từ lõi cho màn hình ảo, đo khung hình và GPU, chụp trên Windows | Windows |
| Đo trên Pi | Mac |
| Duyệt hình từng món | Chủ dự án |

Mỗi món một bản thử riêng: ảnh dáng tĩnh trước, rồi video, rồi mới vào app.
