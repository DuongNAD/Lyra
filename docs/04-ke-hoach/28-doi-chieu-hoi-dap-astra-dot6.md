---
title: "Đối chiếu hỏi đáp GPT Astra đợt 6 (19/12/2026): lịch đo Cốc, lựa chọn của chủ dự án, tuần đầu trên Windows; đề xuất R17"
updated: 2026-12-19
commit: 9f64a8ff
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 6 (19/12/2026)

Sau [tài liệu 27](./27-doi-chieu-hoi-dap-astra-dot5-coc.md), lead viết ba câu hỏi cho phiên GPT 6.3 Astra (ChatGPT):

1. gom các phép đo trên Cốc thành ít buổi nhất khi đủ đồ, kèm tiêu chí chấm hình, biểu cảm, chuyển động và độ mượt;
2. viết bản ghi nhớ các lựa chọn chủ dự án còn phải quyết cho Cốc, không quyết thay;
3. rà tuần đầu của một người lạ cài Lyra trên Windows 11, và rà lại các hàng đã đóng của Mốc 2 và Mốc 5.

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 477 dòng. Nó đọc mã ở `ffa3f019` và đọc lộ trình ở `a17fc925`. Nó chỉ nghiên cứu: không sửa repo, không chạy test, không mở bộ cài, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm 14 khẳng định chính của bản trả lời về mã;
- lọc đề xuất với lộ trình và với [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) tới [tài liệu 27](./27-doi-chieu-hoi-dap-astra-dot5-coc.md);
- giữ phần mới thành `R17-1…R17-7`.

Theo quy ước ở [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), hai đề xuất đầu bảng được lấy lên lộ trình, thành `N95` và `N96`. `R17-3` gom các chỗ giao diện và thông báo nói sai. Nó thành `N97` theo ngoại lệ hạn mức "sửa chỗ giao diện hay tài liệu nói sai". Các hàng `U2` và `N90` được thêm ghi chú. Bốn hàng đã đóng (`N55`, `N64`, `N70`, `N72`) được thêm dòng đính chính trỏ về đây. Không hàng đã đóng nào bị mở lại.

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_DOT6_2026-12-19`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT6_2026-12-19`.
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn nhãn (mã), (nguồn) hoặc (ước). Mọi thời lượng, cỡ mẫu và ngưỡng gắn nhãn (ước) đều **chưa đo**.
- **Đối chiếu với:** mã trên `main` @ `9f64a8ff`. Từ `ffa3f019` tới đó, `main` gộp thêm `#469` và `#478` (tài liệu), `#475`, `#474`, `#476` (Cốc). Không PR nào trong số đó chạm các tệp của câu 3.
- **Cách kiểm:** một agent Sonnet của lead đọc mã cho cả 14 khẳng định, chỉ đọc, không chạy Windows. Lead tự đọc lại C1 (đường nạp model sau Setup) và tự tính lại C13 (dung lượng gói tải).
- **Nguồn ngoài:** bảng giấy phép và các trang Microsoft, Tauri mà bản trả lời dẫn chưa được mở lại.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| C1 | Setup tải model xong nhưng lõi không nạp lại model, nên lần hỏi đầu vẫn trả lỗi | **Đúng.** Khi tải xong, lệnh tải chỉ gửi trạng thái tệp. Model router chỉ được nạp lúc khởi động và khi lưu cài đặt có khoá `ai`. Vỏ Tauri mở Setup và vẫn chạy dịch vụ nền, nên lúc khởi động chưa có model. **Hệ quả:** người mới tải xong, hỏi câu đầu, nhận "No model loaded" cho tới khi tự khởi động lại app. Chưa chạy thử trên Windows | `liva-native-core/src/commands/setup.rs:876-905`; `liva-native-core/src/boot.rs:586-594`; `liva-native-core/src/commands/config.rs:933-944` |
| C2 | Setup báo nhóm gọi tên ("Hey Lyra") sẵn sàng khi thiếu model | **Đúng.** Trong nhóm `wake`, chỉ `wakeword_melspec.onnx` thuộc gói `full`; embedding và mọi classifier thuộc `optional`, classifier không có URL. `status()` chỉ xét tệp của gói đang chọn, nên có melspec là nhóm báo "sẵn sàng". Bộ dò cần cả ba. Giảm nhẹ: chế độ đánh thức mặc định tắt, nên chức năng không vỡ; chỉ nhãn sai | `data/models-manifest.json:488-529`; `liva-native-core/src/setup/mod.rs:286-292`; `liva-ui/public/setup.js:65-67`; `liva-ui/public/setup.js:252`; `liva-native-core/src/wake.rs:114-124` |
| C3 | Màn tải có thể kẹt nút, hiện 100% khi đã huỷ hay lỗi, và đóng cửa sổ khi không mở được Dashboard | **Đúng.** Lệnh đăng ký listener nằm ngoài `try`, lỗi ở đó làm nút khoá mãi. Khối `finally` đặt thanh tiến độ 100 cả khi huỷ hay lỗi. Lỗi mở Dashboard bị bỏ qua rồi cửa sổ Setup đóng | `liva-ui/public/setup.js:379-413`; `liva-ui/public/setup.js:446`; `liva-ui/public/setup.js:458-461` |
| C4 | Tệp đã có được coi là đạt chỉ theo kích thước, kể cả khi ép tải | **Đúng.** `file_state` chỉ so kích thước; tệp `Ok` không bao giờ tải lại. Hash chỉ kiểm lúc tải. Giảm nhẹ: GGUF của router được kiểm SHA-256 lúc nạp | `liva-native-core/src/setup/mod.rs:95-100`; `liva-native-core/src/setup/mod.rs:108-115`; `liva-native-core/src/setup/mod.rs:628-632` |
| C5 | Bản PC phát hành không có nhân vật nào | **Đúng theo mã, chưa mở bộ cài.** Cây git không có tệp `.vrm`; `.gitignore` loại `*.vrm`; `release.yml` không có bước nào thêm VRM; manifest model không có mục VRM. Bản dựng trên máy đã có VRM ở `liva-ui/public/models/vrm/` thì có thể kèm VRM, vì Vite chép `public/` vào `dist`; chưa kiểm | `.gitignore:201-206`; `.github/workflows/release.yml`; `liva-ui/src/utils/avatarDefaultModel.ts:6-9` |
| C6 | Lượt chat của widget có bộ hẹn 300 s chỉ ghi cảnh báo, không kết thúc lượt | **Đúng một phần.** Bộ hẹn chỉ ghi cảnh báo và ngừng nghe. Lời gọi IPC vẫn được chờ, khi nó trả về thì giao diện vẫn kết thúc lượt. Chỉ kẹt khi lõi không bao giờ trả | `liva-ui/src/composables/useWidgetTransport.ts:184`; `liva-ui/src/composables/useWidgetTransport.ts:303-344` |
| C7 | Chẩn đoán eSpeak và đường chạy thật tìm ở hai chỗ khác nhau | **Đúng.** Chẩn đoán thử biến môi trường rồi `PATH`. Đường chạy thử thêm hai thư mục Program Files. eSpeak cài mặc định mà chưa vào `PATH` thì chẩn đoán báo "không thấy" trong khi Lyra vẫn nói được | `liva-native-core/src/preflight.rs:237-241`; `liva-native-core/src/tts/espeak.rs:406-430` |
| C8 | Hàng đã đóng `N70`: màn quyền riêng tư hướng dẫn xoá từng khoá API ở màn Quản lý API, nhưng màn đó không xoá được | **Đúng.** Màn Quản lý API chỉ hỏi `hasVaultSecret`; ô nhập và nút Lưu đều tắt. `deleteVaultSecret` có ở lớp nền tảng và lõi nhưng không nơi nào trong giao diện gọi | `liva-ui/src/composables/useI18n.ts:778`; `liva-ui/src/composables/useI18n.ts:1766`; `liva-ui/src/components/dashboard/ApiManagementView.vue:54`; `liva-ui/src/platform/TauriAdapter.ts:60-65`; `liva-desktop/src-tauri/src/lib.rs:1090` |
| C9 | Hàng đã đóng `N70`: mục xoá toàn bộ bỏ sót trường hợp đặt `LIVA_DB_PATH` | **Đúng một phần.** Mục lưu trữ có nhắc `LIVA_DB_PATH`, mục xoá thì không. DB có thể nằm ngoài thư mục gốc, và tệp khoá thiết bị nằm cạnh DB | `liva-ui/src/composables/useI18n.ts:1747`; `liva-ui/src/composables/useI18n.ts:1768`; `liva-native-core/src/paths.rs:56-63`; `liva-native-core/src/keystore.rs:49-53` |
| C10 | Hàng đã đóng `U1 (đuôi)` và `N55`: chẩn đoán vẫn nói bản debug không chạy được vision | **Đúng.** Chẩn đoán vẫn khuyên dựng bản release để dùng vision, trong khi chú thích của `answer_with_image` nói bản debug đã chạy được. Lời này tới Dashboard qua lệnh lấy chẩn đoán. Dòng `npm run doctor` chỉ in ở đường CLI `--preflight`, không tới Dashboard. Chỉ người chạy bản debug thấy | `liva-native-core/src/preflight.rs:116-120`; `liva-native-core/src/preflight.rs:229-234`; `liva-native-core/src/llm/engine.rs:2957-2962`; `liva-native-core/src/commands/config.rs:213-217` |
| C11 | Hàng đã đóng `N72`: thông báo khi DB hỏng dẫn tới tệp hướng dẫn không có | **Đúng.** Thông báo dẫn `docs/02-van-hanh/06-backup-restore-sqlite.md`. Tệp đó chỉ còn trong `docs/99-luu-tru/`. Hướng dẫn hiện hành là [sao lưu và xử lý sự cố](../03-phat-trien-van-hanh/05-sao-luu-va-xu-ly-su-co.md) | `liva-native-core/src/lib.rs:406` |
| C12 | Luồng reset ký ức (`#364`) tự mâu thuẫn | **Đúng.** Câu đầu nói "không thể hoàn tác" và "xoá vĩnh viễn"; các câu sau và biên nhận hiện đường dẫn cùng SHA-256 của bản sao lưu và nói vẫn khôi phục được | `liva-ui/src/composables/useI18n.ts:1520`; `liva-ui/src/composables/useI18n.ts:1530-1539`; `liva-ui/src/components/dashboard/SettingsView.vue:992-1008` |
| C13 | Hàng đã đóng `N64` ghi số cũ: 36 tệp, 10,911 GiB | **Đúng.** Lead tính lại từ manifest theo đúng cách lọc của mã (`full` gồm `minimal` và `full`, chỉ đếm mục có URL): `minimal` 13 tệp, 5.560.144.233 byte (≈ 5,178 GiB); `full` 32 tệp, 9.724.360.675 byte (≈ 9,057 GiB). Số cũ không tái hiện được từ manifest hiện tại. Đây là số lịch sử lúc đóng, không phải hồi quy | `liva-native-core/src/setup/mod.rs:129-142`; `liva-native-core/src/commands/setup.rs:265-276`; `data/models-manifest.json` |
| C14 | Cốc: trạng thái tắt mic có thể không bền | **Đúng một phần.** (a) `exists()` chỉ trả sai khi không duyệt được thư mục cha; tệp có mà không đọc được thì vẫn khoá mic. (b) Nạp lỗi thì khoá mic, đúng thiết kế. (c) Khi bấm tắt mic, bridge đổi trạng thái trong RAM trước; ghi đĩa lỗi chỉ ghi cảnh báo rồi chạy tiếp. Khởi động lại sau đó có thể nạp trạng thái cũ | `crates/liva-cup-bridge/src/store.rs:227-231`; `crates/liva-cup-bridge/src/lib.rs:427-437`; `crates/liva-cup-bridge/src/mute.rs:459-467` |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11`…`R16` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ. "Mới" nghĩa là chưa có trên lộ trình.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Hai buổi đo khi đủ đồ: buổi A kỹ thuật (được gây lỗi rồi phục hồi), buổi B nghiệm thu (8 giờ liền, không sửa gì) | `N83` có kịch bản 8 giờ; chưa chia buổi | **Một phần** → để dành (mục 5) |
| 1 | Chuỗi phụ thuộc giữa các hàng Cốc khi đo | Ghi chú rải ở từng hàng | **Một phần** → để dành (mục 5) |
| 1 | Báo FPS trung bình, p95 FPS theo cửa sổ 1 s và p95 thời gian khung, tách nghỉ với nói | `N83` đo FPS | **Một phần** → để dành (mục 5) |
| 2 | Sáu lựa chọn: mic sau khởi động, camera, hẹn qua mất điện, ai thu âm, model giọng, tắt chuông khi mic khoá | Chủ dự án chưa quyết | Không thành việc → mục 6 |
| 3 | Tải xong mà vẫn chưa chat được; nhãn "sẵn sàng" sai; màn tải kẹt hoặc báo 100% giả (C1, C2, C3) | `N54`, `N64`, `N65` đã đóng nhưng không xét bước chuyển từ "có tệp" sang "chat được" | **Mới** → `R17-1` / `N95` |
| 3 | Bản PC phát hành không có nhân vật (C5) | `N82` lo model trên Cốc, không lo bản PC | **Mới** → `R17-2` / `N96` |
| 3 | Năm chỗ nói sai ở hàng đã đóng và chẩn đoán eSpeak báo sai (C7–C12) | Các hàng đã đóng | **Mới** (sửa chỗ nói sai) → `R17-3` / `N97` |
| 3 | "Kiểm tra và sửa" tệp model theo hash (C4) | `N68` kiểm nguồn trước khi tải, không kiểm tệp đã có | **Mới** → `R17-4` |
| 3 | Lượt widget treo khi lõi không trả (C6) | `N45`, `N54` lo huỷ và lỗi | **Một phần** → `R17-5` |
| 3 | Phiếu vòng đời cài đặt: nâng cấp, gỡ, cài lại (P1) | `U2` lo cài mới trên máy sạch | **Một phần** → `R17-6`, ghi chú `U2` |
| 3 | Đổi tài khoản Windows rồi không mở được dữ liệu cũ (P7) | `N59` lo xuất và xoá khi app chạy | **Mới** → `R17-7` |
| 3 | Số liệu cũ ở `N64` (C13) | — | Đính chính ở hàng `N64` |
| 3 | Không mở lại `U2`, `N58`, `N60` dưới tên mới | — | **Đồng ý**, không thành việc |
| 2 | Trạng thái tắt mic khi ghi đĩa lỗi (C14) | `N90` lo mic không tự mở lại | **Một phần** → ghi chú `N90` |

Tóm lại: 3 việc mới thành hàng lộ trình, 4 đề xuất chờ, 3 phần để dành cho lúc đo, 2 ghi chú vào hàng đang mở, 1 dòng đính chính ở hàng đã đóng, 2 việc không thành việc.

## 4. Đề xuất R17

`R17-1` và `R17-2` đứng đầu vì cả hai thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), và cả hai chặn đúng mục tiêu của Mốc 5: người lạ cài được và dùng được.

- `R17-1`: bước đầu tiên của người mới sau khi tải là hỏi một câu. Hiện câu đó trả lỗi, còn màn tải có lúc báo sẵn sàng hoặc 100% khi chưa xong (C1, C2, C3). Sửa được ngay, không cần máy Windows.
- `R17-2`: Lyra là nhân vật. Bản dựng từ `release.yml` không có nhân vật nào (C5). Phần chọn nhân vật đưa vào bản phát hành cần chủ dự án quyết, vì `LICENSE-ASSETS.md` tách riêng quyền tài sản. Phần trạng thái thay thế khi thiếu VRM làm được ngay.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R17-1 | Setup không báo sẵn sàng giả, và tải xong là chat được: lõi nạp lại model router sau khi tải xong, hoặc Setup nói rõ cần khởi động lại và có nút làm việc đó; tách "đã tải", "đang nạp", "chat được"; nhóm gọi tên chỉ báo sẵn sàng khi đủ ba model; màn tải giữ kết quả cuối đúng khi huỷ hay lỗi, không kẹt nút, không đóng khi chưa mở được Dashboard | Sửa và test: không. Kiểm trên VM sạch: cần (cùng `U2`) | Lấy lên lộ trình: **`N95`** |
| R17-2 | Bản PC phát hành có nhân vật hoặc một trạng thái thay thế dùng được: chủ dự án chọn nhân vật được phép phát hành và cách đưa vào gói; khi không có VRM nào, widget vẫn hiện đang nghe, đang nghĩ, ô chat, mở cài đặt; có test thiếu cả bốn ứng viên, chỉ có ứng viên cuối, và lỗi WebGL | Kiểm gói: cần bộ cài thật. Sửa và test: không | Lấy lên lộ trình: **`N96`**; phần chọn tài sản là `OWNER-GATE`; sửa tệp avatar thì PR Draft chờ chủ dự án |
| R17-3 | Sửa các chỗ giao diện và thông báo nói sai: xoá từng khoá API (C8), đường `LIVA_DB_PATH` trong mục xoá (C9), lời vision ở bản debug (C10), liên kết hướng dẫn khi DB hỏng (C11), câu đầu luồng reset ký ức (C12), chẩn đoán eSpeak dùng cùng hàm tìm với đường chạy (C7) | Không | Lấy lên lộ trình: **`N97`** (ngoại lệ hạn mức: sửa chỗ nói sai) |
| R17-4 | "Kiểm tra và sửa" tệp model do trình tải quản lý: so hash tệp đã có, chỉ thay khi tệp mới đã xác minh, không đụng model riêng; test tệp đúng độ dài sai nội dung | Không | Chờ |
| R17-5 | Kết thúc lượt widget đúng một lần khi lõi không trả: phân biệt chờ nạp model, chờ token đầu, im giữa câu; bỏ gói tới muộn của lượt cũ; test bằng đồng hồ giả | Đặt ngưỡng: cần máy Windows CPU chậm | Chờ |
| R17-6 | Phiếu vòng đời cài đặt trên VM sạch có snapshot: cài A, tạo dữ liệu giả, cài đè B, gỡ, cài lại; so dữ liệu được hứa giữ với dữ liệu thật | Cần VM Windows sạch | Chờ; ghi chú ở `U2` |
| R17-7 | Đường khôi phục khi đổi tài khoản Windows: báo đúng "không mở được" khác "không có dữ liệu", không ghi đè tệp gốc, không hứa khôi phục khi thiếu khoá | Cần VM Windows hai tài khoản | Chờ |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có mấy phần chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người đo đọc thẳng bản trả lời:

- **Câu 1, hai buổi đo:** buổi A và buổi B, chuỗi phụ thuộc giữa các hàng, 30 phút kiểm an toàn trước buổi B.
- **Câu 1, ghi sự kiện:** các trường mỗi sự kiện, đồng hồ đơn điệu, cách kiểm chính bộ ghi bằng một lệnh nhân đôi và một phản hồi bị bỏ cố ý.
- **Câu 1, cách báo FPS và chấm hình sau phim khói:** thứ tự chỉnh khi lệch; đo lệch môi có dấu.
- **Câu 1, điều kiện dừng:** bốn lỗi chặn của `N83`; có lỗi chặn thì sửa rồi chạy lại đủ 8 giờ; tắt tính năng chưa đạt không tự đóng hàng.
- **Câu 3, phiếu tuần đầu P1–P8:** ca thử chi tiết và danh sách số cần đo trên máy thật.

## 6. Lựa chọn cho chủ dự án (câu 2)

Bản trả lời chỉ phân tích, không quyết. Lead chép lại phương án ít rủi ro nhất **theo bản trả lời**, để chủ dự án đọc khi cần quyết. Không phương án nào ở đây là quyết định:

| Việc | Phương án ít rủi ro nhất theo bản trả lời |
|---|---|
| Mic sau khi khởi động | Khoá mic lần đầu và sau mọi lần bridge khởi động lại; chỉ mở bằng hành động có chủ ý |
| Camera | Nếu chấp thuận đổi phạm vi v1: không dùng camera, mắt nhìn nghỉ tự nhiên |
| Hẹn giờ qua mất điện | Giữ hẹn trong RAM, có dấu cho biết từng có hẹn, báo gián đoạn trung thực |
| Ai thu âm | Chromium vẫn thu; chỉ tách phần cần phiên desktop nếu bước 1 của `N89` không đạt. Khớp với cách thẻ `KA96` của `N86` đã chọn |
| Model giọng | Giữ Vosk làm mốc; chưa đưa model phi thương mại vào đường mặc định |
| Chuông khi mic khoá | Reo một đợt có giới hạn, giữ báo bằng chữ; nút tắt mic giữ đúng một nghĩa |

## 7. Không lấy từ bản trả lời

- **Các con số đề xuất** gắn nhãn (ước): thời lượng buổi, cỡ mẫu, ngưỡng. Chúng là điểm bắt đầu, chưa thành điều kiện nghiệm thu.
- **Bảng giấy phép:** là sổ đối chiếu, chưa phải phê duyệt phát hành, và lead chưa mở lại nguồn.
- **Rà tĩnh các hàng đã đóng khác** (bảng "Phạm vi kiểm lại các hàng khác" của câu 3): bản trả lời tự nói đây không phải nghiệm thu lại. Không hàng nào được mở lại.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md): hàng `N95`, `N96`, `N97`; ghi chú thêm ở `U2`, `N90`; đính chính ở `N55`, `N64`, `N70`, `N72`; Mốc 5
- [27-doi-chieu-hoi-dap-astra-dot5-coc.md](./27-doi-chieu-hoi-dap-astra-dot5-coc.md): đợt 5; đề xuất `R16`
- [26-doi-chieu-hoi-dap-astra-dot4-coc.md](./26-doi-chieu-hoi-dap-astra-dot4-coc.md): đợt 4; đề xuất `R15`, ranh giới bridge và phiên desktop
- [09-nghien-cuu-phat-hanh-beta-windows.md](./09-nghien-cuu-phat-hanh-beta-windows.md): ký mã, SmartScreen, cập nhật
- [14-de-xuat-backlog-lyra.md](./14-de-xuat-backlog-lyra.md): nguồn của các hàng Mốc 5
