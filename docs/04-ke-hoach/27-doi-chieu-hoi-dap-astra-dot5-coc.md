---
title: "Đối chiếu hỏi đáp GPT Astra đợt 5 về Cốc Lyra (19/12/2026): kiểm chứng, lọc trùng, đề xuất R16"
updated: 2026-12-19
commit: ffa3f019
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 5 về Cốc Lyra (19/12/2026)

Sau [tài liệu 26](./26-doi-chieu-hoi-dap-astra-dot4-coc.md), lead viết ba câu hỏi cuối cho phiên GPT 6.3 Astra (ChatGPT):

1. chọn bộ nhận giọng tiếng Việt cho lệnh khi PC tắt, và cách đo trước khi bật (`N44`);
2. làm Lyra đẹp và tự nhiên sau ống acrylic phim khói 35%: màu, chiều sâu, nhịp hình trên màn 50 Hz, chống lưu ảnh;
3. rà lần cuối Mốc 4: một tuần dùng trong nhà còn vướng gì mà lộ trình chưa có.

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 535 dòng. Nó đọc mã ở `21eda762` và đọc lộ trình ở `5622f24f` (nhánh của PR `#469`). Nó chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm các khẳng định chính của bản trả lời về mã, và mở lại sáu nguồn ngoài có số liệu dùng tới;
- lọc đề xuất với lộ trình, với [tài liệu 17](./17-kho-khan-tung-phan-lyra.md) và [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) tới [tài liệu 26](./26-doi-chieu-hoi-dap-astra-dot4-coc.md);
- giữ phần mới thành `R16-1…R16-9`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N93` và `N94`. Các hàng `N44`, `N82`, `N83` và `N84` được thêm ghi chú. Ba chỗ cũ trong lộ trình được sửa (C10).

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_DOT5_2026-12-19`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT5_2026-12-19`.
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn một nhãn (mã), (nguồn) hoặc (ước). Mọi ngưỡng, cỡ mẫu, thời lượng thử và tên mới gắn nhãn (ước) đều **chưa đo**.
- **Đối chiếu với:** mã trên `main` @ `ffa3f019`. Từ `21eda762` tới đó, `main` gộp thêm `#465`, `#456`, `#466` và `#364`. Trong đó `#466` (KA71) thêm chương trình nhận giọng thật `crates/liva-cup-asr` và lớp nạp `libvosk` `crates/liva-vosk-ffi`, nên phần bản trả lời bàn cách dựng sidecar đã cũ (C12). Các khẳng định còn lại được kiểm lại trên `ffa3f019`.
- **Nguồn ngoài:** lead mở lại sáu nguồn qua agent đọc web (C11). Các nguồn còn lại chưa mở lại.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| C1 | Trang Cốc nhận bản tin kết quả lệnh ngoại tuyến nhưng không hiện nó. Mô tả `K280` ở hàng `N44` nói rộng hơn mã | **Đúng.** `CupTransport.ts` khai kiểu và kiểm hợp lệ `offline_command_result`, nhưng `CupApp.vue` chỉ có nhánh `offline_mode_status`; không tệp nào khác dưới `liva-ui/src/` xử lý bản tin kết quả. **Hệ quả:** cốc đặt hẹn 5 phút xong, người dùng không thấy gì | `liva-ui/src/cup/CupTransport.ts:143-146`; `liva-ui/src/cup/CupTransport.ts:325-330`; `liva-ui/src/cup/CupApp.vue:1486` |
| C2 | "Tắt chuông" xoá cả hẹn đang đếm | **Đúng.** Nhánh `DismissAlarm` đặt `deadline = None` mà không kiểm chuông có đang reo. Parser đưa "tắt chuông", "dừng chuông", "ngừng báo" về `DismissAlarm`. **Hệ quả:** đặt 5 phút, còn 4 phút nghe chuông nhà bên rồi nói "tắt chuông" là mất hẹn, và cốc vẫn báo "Đã tắt chuông" | `crates/liva-cup-bridge/src/offline_mode.rs:652-654`; `crates/liva-cup-bridge/src/offline_command.rs:568`; `crates/liva-cup-bridge/src/offline_command.rs:1259-1261` |
| C3 | Sidecar nhận giọng chết thì không tự lên lại. Cờ `hash_failed_for_session` bị đặt cả khi khởi chạy lỗi thường | **Đúng.** Khi sidecar thoát, bridge thu hồi tiến trình và cố ý không khởi chạy lại (chú thích trong mã: tránh vòng sập liên tục). Chỉ khi máy trạng thái chuyển lần nữa (PC nối lại rồi mất) mới thử lại. Mọi lỗi khởi chạy, kể cả `sidecar_spawn_failed`, đặt cờ chặn cả phiên; cờ chỉ xoá khi PC nối lại. **Hệ quả:** sidecar chết một lần buổi sáng thì cả ngày PC tắt không còn lệnh cục bộ | `crates/liva-cup-bridge/src/offline_mode.rs:1036`; `crates/liva-cup-bridge/src/offline_mode.rs:1056-1063`; `crates/liva-cup-bridge/src/offline_mode.rs:1119-1120`; `crates/liva-cup-bridge/src/offline_mode.rs:1171` |
| C4 | Lọc độ tin cậy: dòng thiếu điểm được tính là 0; ngưỡng mặc định 0; điểm trên 1 không bị loại | **Đúng.** Đã ghi trong verdict KA71 của lead. Chưa có cờ CLI đặt ngưỡng | `crates/liva-cup-bridge/src/offline_mode.rs:139-142`; `crates/liva-cup-bridge/src/offline_mode.rs:123`; `crates/liva-cup-bridge/src/offline_mode.rs:940-942` |
| C5 | Hàm đọc một dòng stdout của sidecar chạy trong `select!`, có thể mất phần đầu dòng khi nhánh khác thắng (bản trả lời ghi là suy luận tĩnh) | **Đúng theo mã, chưa tái hiện.** `read_bounded_line` xoá bộ đệm lúc bắt đầu, rồi `consume` từng phần đã đọc. Nó nằm trong `select!` cùng nhánh khung PCM tới mỗi 20 ms. Nếu một dòng JSON tới làm hai lần đọc và nhánh PCM thắng ở giữa, phần đầu đã `consume` bị bỏ. **Hệ quả (lead suy ra):** dòng còn lại không phải JSON hợp lệ nên lệnh bị bỏ, không chạy nhầm lệnh khác. Khả năng thấp vì dòng ngắn hơn `PIPE_BUF` thường tới một lần | `crates/liva-cup-bridge/src/offline_mode.rs#read_bounded_line`; `crates/liva-cup-bridge/src/offline_mode.rs:863`; `crates/liva-cup-bridge/src/offline_mode.rs:1134` |
| C6 | Đổi chế độ sân khấu làm Lyra nhảy vị trí khoảng 14,3 px ở giây 44,5 | **Đúng, và nặng hơn.** Góc quỹ đạo bằng thời gian đã chạy nhân hệ số tốc độ của chế độ (`idle` 1,0, `away` 0,86, `sleep` 0,78), và nền tính lại ngay khi đổi chế độ. Lead tính lại: ở 44,5 s từ `idle` sang `sleep` nhảy 14,3 px (khớp). Trong giờ chạy đầu tiên, lấy mẫu mỗi giây: trung vị **27,7 px**, lớn nhất **46,8 px** (đơn vị px theo chiều rộng chuẩn 1.080). Hạt sáng cũng nhân tốc độ chế độ với thời gian tích luỹ | `liva-ui/src/cup/cupStageScene.ts:293-294`; `liva-ui/src/cup/cupStageScene.ts:88`; `liva-ui/src/cup/cupStageScene.ts:110`; `liva-ui/src/cup/cupStageScene.ts:130`; `liva-ui/src/cup/CupStageBackdrop.vue:113-114`; `liva-ui/src/cup/cupStageScene.ts:451` |
| C7 | Hai đèn viền lạnh mặc định tắt trên Pi, và kể cả khi bật cũng chỉ hiện với bộ đèn PBR; model hoà số vật liệu thì MToon thắng | **Đúng.** **Hệ quả:** ảnh `rim=default` và `rim=cool` của một model chủ yếu MToon có thể giống hệt; ảnh so sánh phải ghi bộ đèn thực chạy | `liva-ui/src/cup/cupCameraFraming.ts:253`; `liva-ui/src/utils/avatarLighting.ts:136`; `liva-ui/src/utils/avatarLighting.ts:171` |
| C8 | Bộ câu kỳ vọng của Vosk có 1.511 câu, 1.490 là hẹn giờ; 1.031 câu nằm trong biên thực thi (hẹn 5 giây tới 24 giờ) | **Đúng**, lead đếm lại: 1.511 câu khác nhau (bỏ 3 dòng chú thích), 1.490 hẹn giờ, 7 hỏi giờ, 7 tăng và 7 giảm âm lượng; 1.010 câu hẹn trong biên, 480 ngoài biên. **Hệ quả:** đoán "đặt hẹn" cho mọi câu đã đúng nhãn 98,6%. Tập này kiểm ngữ pháp và biên, không dùng làm tỉ lệ nhận đúng | `crates/liva-cup-bridge/tests/data/vosk_ngu_phap_mong_doi.jsonl` |
| C9 | Hỏi giờ dùng `SystemTime` cộng múi giờ mặc định +7; hẹn giờ dùng `Instant` | **Đúng.** **Hệ quả:** mất mạng không làm hẹn tương đối sai, nhưng sau mất điện mà chưa đồng bộ giờ thì cốc có thể nói một giờ sai với giọng chắc chắn | `crates/liva-cup-bridge/src/offline_mode.rs:53`; `crates/liva-cup-bridge/src/offline_mode.rs:208-210`; `crates/liva-cup-bridge/src/offline_mode.rs:582` |
| C10 | Ba chỗ cũ trong lộ trình: mục 5 của §1 còn ghi "N1–N90 đã dùng"; ghi chú `N44` mô tả `K280` rộng hơn mã; hiện trạng `N83` nói `soak.sh` chỉ đo nhiệt và giảm xung | **Đúng cả ba.** `soak.sh` còn ghi xung V3D, nhiệt PMIC, CPU và RSS của Chromium và bridge, bộ nhớ còn trống. Cả ba được sửa cùng tài liệu này | `deploy/cup/soak.sh:397-408` |
| C11 | Sáu nguồn ngoài | **Lead mở lại qua agent đọc web.** (1) Trang model Vosk: `vosk-model-small-vn-0.4` 32M, Apache 2.0, WER 15,70 trên Vivos test; model nhỏ cần khoảng 300 MB bộ nhớ lúc chạy. **Khớp.** (2) `hynt/Zipformer-30M-RNNT-6000h`: giấy phép CC-BY-NC-ND-4.0, WER 12,29 (VLSP2020 T1) và 7,97 (VLSP2025 public). **Khớp.** (3) DFRobot DFR1262: 2400×1080, 450 cd/m², tần số 50 Hz. **Khớp.** (4) whisper.cpp: model `base` 142 MiB trên đĩa, khoảng 388 MB bộ nhớ. **Khớp.** (5) Bài EMNLP 2024 về tiếng Việt đa vùng, bảng 7: tải được PDF nhưng không trích được chữ. **Chưa kiểm** ba số WER theo vùng. (6) Tài liệu Raspberry Pi: Pi 5 có RTC, nuôi pin qua cổng J5. **Khớp.** **Phép tính:** 0 tác động sai sau 30 giờ thì cận trên 95% khoảng 0,1 lần/giờ; 450 × 0,35 = 157,5 cd/m². Lead tính lại: **khớp** | Các trang nguồn mà bản trả lời dẫn |
| C12 | Đề xuất dựng sidecar bằng một chương trình C++ nhỏ gọi API C của `libvosk`, không đưa FFI vào bridge | **Đã cũ.** Bản trả lời đọc mã trước khi `#466` gộp. `#466` chọn sidecar Rust riêng (`liva-cup-asr`) nạp `libvosk` bằng `libloading` qua crate `liva-vosk-ffi`; bridge không chứa FFI, nên vẫn đúng ý bản trả lời muốn. Phần kiểm gói (SHA ghim, kiểm trước `ldd`) đã có ở `install.sh --offline-asr` | `crates/liva-vosk-ffi/src/lib.rs`; `crates/liva-cup-asr/src/lib.rs`; `deploy/cup/install.sh` |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11`…`R15` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ. "Mới" nghĩa là chưa có trên lộ trình.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Thử Vosk nhỏ tiếng Việt với danh sách cụm từ trước; sherpa-onnx và whisper.cpp làm đối chứng | `#466` (KA71) đã làm Vosk có ngữ pháp | **Trùng** |
| 1 | Kiểm từng từ lệnh có trong từ vựng model (`vosk_model_find_word`); loại câu có từ lạ, phủ định, hai ý định, thiếu số hay đơn vị | `#466` lọc `[unk]`; parser có cặp bẫy và câu ngoài miền | **Một phần** → `R16-2` |
| 1 | Trang hiện kết quả lệnh ngoại tuyến (C1); "tắt chuông" chỉ dừng chuông đang reo, không xoá hẹn đang đếm (C2) | Không có | **Mới** → `R16-1` / `N93` |
| 1 | Sidecar chết thì tự lên lại có giới hạn và giãn cách, báo mất chức năng; lỗi băm hay cấu hình thì không lặp (C3); đọc dòng stdout an toàn khi bị huỷ (C5); điểm tin cậy thiếu hay ngoài [0, 1] thì loại, có cờ đặt ngưỡng (C4) | Không có | **Mới** → `R16-2` / `N94` |
| 1 | Bộ đo 24 người (8 Bắc, 8 Trung, 8 Nam), 864 lượt, ba khoảng cách, ba loại nhiễu, 30 giờ nghe nhầm; báo tỉ lệ đúng trọn lệnh và tác động sai mỗi giờ | `N44` có đo, chưa có thiết kế | **Một phần** → ghi chú `N44` |
| 1 | Không dùng bộ câu kỳ vọng làm tỉ lệ nhận đúng (C8) | — | **Mới** (cách đo) → ghi chú `N44` |
| 1 | Một nguồn thu trong phiên desktop, bridge quyết quyền, hai tiến trình đánh thức và nhận lệnh riêng | `R15-6`, `N86` | **Trùng** |
| 1 | Sidecar C++ (C12) | `#466` | Không thành việc |
| 2 | Ảnh so sánh ghi model, rig, số vật liệu MToon/PBR, đèn yêu cầu và đèn thực hiện (C7) | `N82` báo model đã nạp | **Một phần** → ghi chú `N82` |
| 2 | Giữ vị trí liên tục khi đổi chế độ sân khấu (C6) | Không có | **Mới** → `R16-3` |
| 2 | Trên màn 50 Hz, lấy 25 FPS làm chuẩn, thử 50; không lấy 30 làm chuẩn vì khung giữ lâu ngắn không đều. Ma trận `maxfps` × `scale` × khử răng cưa | `N82`, `N83` đo FPS; chưa có ma trận theo tần số màn | **Một phần** → `R16-4` |
| 2 | Đo ánh sáng lọt qua phim bằng cặp ô trắng–đen; chỉnh theo thứ tự phòng và vỏ → màu đầu vào → đèn và vật liệu → hiệu chỉnh riêng cốc → nén vùng sáng; giữ `NoToneMapping` | [Tài liệu 23](./23-doi-chieu-hoi-dap-astra-coc-3d.md), [tài liệu 24](./24-doi-chieu-hoi-dap-astra-dot2-coc.md) đã nêu đèn qua phim | **Một phần** → `R16-5` |
| 2 | Bàn duyệt trước khi có DFR1262 và phiếu chấm mù 8 người, 5 mục | Không có | **Mới** → `R16-5` |
| 2 | Chống lưu ảnh: không thêm lớp trôi; bản đồ tích luỹ sáng theo ô | Bốn lớp chống lưu ảnh đã chạy | **Một phần** → để dành (mục 5) |
| 2 | Bệ Canvas2D và bệ CSS có thể tách nhau khi Lyra trôi | Không có | Chưa kiểm → để dành (mục 5) |
| 3 | Mỗi lệnh có ID; mỗi ID có một kết quả cuối và tối đa một tác động, kể cả qua lần chuyển PC (tình huống 1) | `N83` không đối soát lệnh với tác động | **Mới** → `R16-6` |
| 3 | Trang vào muộn nhận ảnh chụp trạng thái ngoại tuyến hiện tại thay vì chờ sự kiện kế (tình huống 2) | `N84` lo nối lại, chưa lo ảnh chụp | **Một phần** → ghi chú `N84` |
| 3 | Hẹn giờ có nguồn và ID, báo được khi loa tắt, dừng được khi mic khoá (tình huống 3) | `R16-1` lo phần "tắt chuông" | **Một phần** → `R16-1` |
| 3 | Hỏi giờ khi giờ chưa xác nhận: nói rõ chưa xác nhận, vẫn hẹn được (tình huống 5, C9) | Không có | **Mới** → `R16-7` |
| 3 | Chuyển chủ hoặc mang đi sửa: tách "quên máy tính này" khỏi "bàn giao cốc" (tình huống 6) | `N92` lo gỡ ghép đôi bền | **Một phần** → `R16-8` |
| 3 | Đổi Wi-Fi có đường quay về (tình huống 7) | [Tài liệu 17](./17-kho-khan-tung-phan-lyra.md) nêu điểm phát điện thoại dự phòng | **Một phần** → `R16-9` |
| 3 | Ba chỗ cũ trong lộ trình (C10) | — | Sửa ngay trong tài liệu này |
| 3 | Có thể tách `N43` (camera) khỏi cốc v1 nếu không có camera được đồng ý dùng | `N83` chờ `N40`–`N44` | Thay đổi phạm vi; chủ dự án quyết, không thành việc |

Tóm lại: 2 việc trùng, 10 việc trùng một phần, 7 việc mới, 2 việc không thành việc, 1 việc chưa kiểm để dành, 1 chỗ sửa ngay trong tài liệu này.

## 4. Đề xuất R16

`R16-1` và `R16-2` đứng đầu vì cả hai thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), đều là điều kiện để `N44` dùng được thật, và phần sửa mã làm được ngay, không chờ Pi:

- `R16-1`: lệnh ngoại tuyến chạy được mà người dùng không biết, còn "tắt chuông" có thể xoá hẹn (C1, C2). Đo `N44` trên Pi trước khi sửa thì đo một tính năng người dùng không tin được.
- `R16-2`: một lần sidecar chết hay một dòng bị cắt là mất lệnh cục bộ không báo (C3, C5), và bộ lọc điểm hiện không lọc gì (C4).

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R16-1 | Kết quả lệnh ngoại tuyến tới được người dùng: trang hiện `offline_command_result` (đã đặt hẹn bao lâu, âm lượng mới, giờ, lỗi); "tắt chuông" chỉ dừng chuông đang reo, không xoá hẹn đang đếm; hẹn mới khi đã có hẹn thì báo rõ là thay | Không | Lấy lên lộ trình: **`N93`** |
| R16-2 | Đường nhận lệnh ngoại tuyến tự hồi và không mất lệnh: sidecar chết thì khởi chạy lại có giới hạn và giãn cách, báo trang khi mất chức năng; lỗi băm và cấu hình vẫn chặn; đọc stdout bằng tác vụ riêng giữ trạng thái tới hết dòng; điểm tin cậy thiếu, không hữu hạn hoặc ngoài [0, 1] thì loại; có cờ CLI đặt ngưỡng. Kiểm từ vựng model khi khởi động là tuỳ chọn | Sửa mã và test: không. Đo trên tải thật: cần Pi | Lấy lên lộ trình: **`N94`** |
| R16-3 | Vị trí sân khấu liên tục khi đổi chế độ: giữ pha lúc đổi, tích phân tốc độ theo thời gian kế tiếp; test vị trí ngay trước và sau khi đổi chế độ, quét nhiều mốc | Không | Chờ; nhỏ, không chạm tệp avatar |
| R16-4 | Ma trận nhịp hình cho màn 50 Hz: so 25, 30, 50 FPS chỉ đổi `maxfps`, rồi `scale` 0,75 và 0,85, rồi khử răng cưa; đo tỉ lệ bước 20/40/60 ms, p95/p99, lần lỡ liên tiếp, lệch môi có dấu | Cần DFR1262 và Pi | Chờ đồ đợt 2; làm trước `N83` |
| R16-5 | Duyệt hình sau phim khói: cặp ô trắng–đen để ước độ truyền, thứ tự chỉnh năm bước, bàn duyệt trên Mac với mẫu phim rời, phiếu chấm mù 8 người | Bàn duyệt: không, cần mẫu phim. Kết luận: cần vỏ thật | Chờ mẫu phim |
| R16-6 | Đối soát lệnh với tác động: mỗi lệnh ngoại tuyến có ID; bộ thử bắt được một lần thực thi thừa và một lần mất phản hồi cố ý; thêm vào kịch bản `N83` một lần chuyển PC đúng lúc đang có lệnh | Bộ thử: không. Trong `N83`: cần cốc lắp đủ | Chờ; sau `N93` |
| R16-7 | Giờ có trạng thái tin cậy: kiểm nguồn giờ, lần đồng bộ hợp lệ gần nhất, RTC; chưa xác nhận thì nói rõ, vẫn cho hẹn tương đối; thử đồng hồ giả nhảy giờ | Mã và test: không. RTC có pin: cần Pi | Chờ |
| R16-8 | Bàn giao cốc: tách "quên máy tính này" khỏi "bàn giao cốc"; danh sách phải xoá trước khi bàn giao (Wi-Fi, khoá quản trị, hồ sơ trình duyệt, model riêng, gói chẩn đoán, định danh) | Thử bằng dữ liệu giả: cần thẻ thử | Chờ; trước khi đưa cốc cho người khác |
| R16-9 | Đổi Wi-Fi có đường quay về: giữ hồ sơ cũ, thử hồ sơ mới, quay lại khi không xác nhận được | Cần Pi có Wi-Fi | Chờ |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có mấy phần chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người làm đọc thẳng bản trả lời:

- **Câu 1, thiết kế đo `N44`:** 24 người, 36 lượt mỗi người, ba khoảng cách, ba loại nhiễu, 30 giờ nghe nhầm; mốc thời gian t0–t3; các con số cần báo.
- **Câu 1, quét ngưỡng tin cậy:** chọn ngưỡng trên tập hiệu chỉnh riêng theo loại hành động, đóng băng trước khi mở tập kiểm kín.
- **Câu 2, chống lưu ảnh:** bản đồ tích luỹ sáng theo ô; cách phân biệt nhân vật ngủ, nền đen và tắt màn thật.
- **Câu 2, hai lớp bệ:** bệ Canvas2D và bệ CSS có thể tách nhau khi Lyra trôi. Lead chưa kiểm; chụp riêng từng lớp khi duyệt hình.
- **Câu 3, tình huống 1–7:** ca thử chi tiết và danh sách số cần đo trên máy thật.

## 6. Không lấy từ bản trả lời

- **Các con số đề xuất** gắn nhãn (ước): đúng trọn lệnh ≥ 90%, p95 tới chữ ≤ 1 s, trung vị chấm ≥ 4/5, 99% bước trình chiếu đúng. Chúng là điểm bắt đầu, chưa thành điều kiện nghiệm thu cho tới lần đo đầu.
- **Sidecar C++** (C12): `#466` đã chọn cách khác, cùng tinh thần.
- **Gom thu âm về một dịch vụ gốc rồi bỏ việc chọn `deviceId` trong Chromium:** chỉ đúng khi đường thu gốc đã có. Còn đường web thì `N87` giữ nguyên.
- **Tách `N43` khỏi cốc v1:** thay đổi phạm vi; chủ dự án quyết khi cần.
- **Ba số WER theo vùng của Whisper base** (bài EMNLP 2024): chưa đọc được nguồn.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N93`, `N94`, ghi chú thêm ở `N44`, `N82`, `N83`, `N84` và Mốc 4
- [26-doi-chieu-hoi-dap-astra-dot4-coc.md](./26-doi-chieu-hoi-dap-astra-dot4-coc.md) — đợt 4; đề xuất `R15`
- [25-doi-chieu-hoi-dap-astra-dot3-coc.md](./25-doi-chieu-hoi-dap-astra-dot3-coc.md) — đợt 3; đề xuất `R14`
- [24-doi-chieu-hoi-dap-astra-dot2-coc.md](./24-doi-chieu-hoi-dap-astra-dot2-coc.md) — đợt 2; đề xuất `R13`
- [23-doi-chieu-hoi-dap-astra-coc-3d.md](./23-doi-chieu-hoi-dap-astra-coc-3d.md) — đợt 1; đề xuất `R12`
- [17-kho-khan-tung-phan-lyra.md](./17-kho-khan-tung-phan-lyra.md) — đã nêu mạng dự phòng và pin RTC
