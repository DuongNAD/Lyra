---
title: "Đối chiếu bản đánh giá ngoài về Cốc Lyra và 3D (19/12/2026): kiểm chứng, lọc trùng, đề xuất R11"
updated: 2026-12-19
commit: 5b7b62b4
status: living
---

# Đối chiếu bản đánh giá ngoài về Cốc Lyra và 3D (19/12/2026)

Ngày 19/12/2026 chủ dự án nhận một bản đánh giá LIVA do một phiên agent khác viết. Bản đó gồm một báo cáo PDF 8 trang và một phiếu việc Markdown. Phiếu có 22 đầu việc chia năm đợt, nhắm nghiệm thu cốc v1 ngày 28/02/2027, xoay quanh Cốc Lyra, model 3D, biểu cảm và chuyển động. Tài liệu này:

- kiểm từng khẳng định chính của bản đánh giá trên `origin/main` @ `5b7b62b4`;
- lọc 22 đầu việc với lộ trình, [tài liệu 19](./19-lo-trinh-avatar-3d.md) và kho thẻ đợt 19/12 trên hub;
- giữ lại phần thật sự mới thành đề xuất `R11-1…R11-9`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), chỉ hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N82` và `N83`.

## 1. Nguồn và phạm vi đối chiếu

- **Bản đánh giá:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án, tên `DANH_GIA_NGOAI_COC_3D_2026-12-19` (PDF và phiếu Markdown). Phiên viết bản đánh giá chạy trong sandbox, đọc bản trích của `5b7b62b4`, không chạy được bản dựng WebGL và không đo trên Pi.
- **Phần đã đối chiếu:** phiếu Markdown (22 việc, bảng bằng chứng, bảng ngưỡng). Lúc viết bảng §2, báo cáo PDF chưa được đọc. Đọc bổ sung cùng ngày 19/12: PDF đã nêu chuyện cốc lùi về `Liva.vrm` (trang 1 và 2), nên dòng K5 được sửa lại. Hai điểm của PDF không có trong phiếu Markdown: đo chiều cao lưới `FaceMouth` khi cười (trang 4) và bảng ngưỡng đo Pi (trang 7). Cả hai đã nằm trong `R11-7` và `N82`.
- **Đối chiếu với:**
  - mã trên `origin/main` @ `5b7b62b4`;
  - các tệp VRM trong `liva-ui/public/models/vrm/` trên máy Mac;
  - nhánh `K289` (`liva-mac/k289-mac-dinh-bellatrix-025` @ `d570a71a`, PR #456);
  - kho thẻ hub `test_runs/pool_2026-12-19.md` (`KA39`–`KA74`, mục A mang sang);
  - kế hoạch hub `test_runs/KE_HOACH_3D_XIN_MUOT_2026-12-19.md` (việc chủ dự án `D1`–`D13`).

## 2. Kiểm chứng

| # | Bản đánh giá nói | Kết quả | Bằng chứng |
|---|---|---|---|
| K1 | Mã băm, dung lượng của `bellatrix-0.2.5-pi.vrm`, `bellatrix-0.2.5-can-mat.vrm`, `Liva.vrm` | **Đúng.** SHA-256 12 ký tự đầu `a07a1fbfc6ee`, `beb23eebce03`, `ab9c94883b62`; dung lượng `5 804 428`, `15 919 648`, `9 696 784` byte. Số tam giác `51 920` khớp `KA36`; số `103 128` của bản `can-mat` chưa đếm lại | `shasum -a 256` trên Mac, 19/12/2026 |
| K2 | Khung PC bán thân 22°, Pi toàn thân 30°, tỉ lệ tối đa 0,75, trần 30 FPS | **Đúng** | `liva-ui/src/cup/cupCameraFraming.ts#CUP_BUST_CAMERA_FOV_DEG`, `liva-ui/src/cup/cupCameraFraming.ts#CUP_FULL_CAMERA_FOV_DEG`, `liva-ui/src/cup/cupRenderProfile.ts#CUP_PI_MAX_RENDER_SCALE`, `liva-ui/src/cup/cupRenderProfile.ts#CUP_PI_MAX_FPS` |
| K3 | Khung bán thân làm mặt to hơn khoảng 3,1 lần | **Ước tính, chưa đo.** Bản đánh giá tính bằng phép chiếu phối cảnh các đỉnh `FaceSkin` (81 và 253 px trên màn thiết kế) và tự ghi đây không phải số đo ảnh dựng | Phiếu của bản đánh giá, mục 6 |
| K4 | Mã cốc vẫn ưu tiên 0.2.3 dù máy có 0.2.5 | **Đúng, nhưng không phải bỏ sót.** 0.2.3 là mặc định chủ dự án chốt sáng 14/12. Đổi sang `0.2.5-can-mat` là `K289` (PR #456, mở từ 15/12, đang trong hàng gộp đợt 19/12). Chọn mặc định sau đợt là việc `D9` của chủ dự án | `liva-ui/src/cup/CupApp.vue#modelConfig`, `liva-ui/src/utils/avatarDefaultModel.ts#BELLATRIX_VRM_FILENAME` |
| K5 | Nếu chạy nguyên bộ tệp trên máy, ứng dụng có thể lùi về `Liva.vrm` (PDF trang 1 và 2; phiếu Markdown không nêu) | **Đúng** (sửa 19/12: bản trước ghi nhầm là bản đánh giá không nêu). Trên máy Mac, `liva-ui/public/models/vrm/` không có tệp 0.2.3 lẫn `k184`. Theo chuỗi ứng viên, cốc và widget dựng từ `main` trên máy này sẽ nạp `Liva.vrm`, model cũ. Người xem không thấy báo gì; chỉ có dòng cảnh báo trong log. Mới đọc mã, chưa chạy để nhìn | `liva-ui/src/utils/avatarDefaultModel.ts#resolveAvatarModelCandidates`, vòng thử ứng viên ở `liva-ui/src/components/VRMEngine.vue:332-352` |
| K6 | Bộ đo Pi chép model vào tên 0.2.3, còn K289 ưu tiên tên 0.2.5 | **Đúng, và là rủi ro thật.** Hàm `swapModel` luôn chép tệp cần đo vào tên `bellatrix-0.2.3-mieng-to15.vrm`. PR #456 đổi chuỗi ứng viên thành `0.2.5-can-mat` → `0.2.3` → `k184` → `Liva.vrm` nhưng không sửa bộ đo. Gộp #456 nguyên trạng mà thư mục web trên Pi có sẵn `0.2.5-can-mat` thì ô đo đổi model sẽ lặng lẽ đo nhầm model | `scripts/pi-bench-matrix.mjs:322-329`; `buildBellatrixFallbackChain` trên nhánh `K289` @ `d570a71a` |
| K7 | Sáu clip có khẩu hình riêng bị bộ trộn bỏ qua khi tín hiệu nhép môi bằng 0 | **Đúng về hành vi, nhưng là quy tắc có chủ ý.** Đọc lại kênh trong tệp: `lyra_laugh` aa 0,373; `lyra_sleep_in` oh 0,304; `lyra_surprised_react` oh 0,477; `lyra_think_curious` ou 0,127; `lyra_thinking` ou 0,192; `lyra_wake_up` oh 0,14. Quy tắc K212 bước 2 cho năm kênh `aa`/`ih`/`ou`/`ee`/`oh` chỉ nghe nhép môi. Clip làm từ video đã né bằng biểu cảm miệng riêng. Phần còn hỏi được: lúc không có lượt nói thì có nên cho kênh miệng của clip chạy (`R11-3`) | `liva-ui/src/utils/avatarVrmaChannels.ts#blendVrmaExpressions`; sáu tệp trong `liva-ui/public/animations/lyra/` |
| K8 | Kiểm thử UI và animation 356/356 | **Đúng nhưng chỉ là một phần nhỏ:** 35 tệp. `liva-ui/tests/` trên `main` có 200 tệp test. Không coi là đã chạy đủ bộ | `git ls-tree` trên `5b7b62b4` |
| K9 | 3 model × 33 clip, KA22 99/99 | Bản đánh giá tự ghi: không gồm 9 clip ưu tiên nằm ngoài git (`preferredClip`) | Phiếu của bản đánh giá, mục 6 |
| K10 | Nhép môi phía Rust bật mặc định, tắt bằng biến môi trường | **Đúng** | `liva-native-core/src/tts/viseme.rs#lipsync_enabled_from` |

## 3. Lọc trùng 22 đầu việc

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc PR làm đúng việc đó. "Một phần" nghĩa là đã có thẻ, nhưng bản đánh giá thêm một điều kiện đáng giữ.

| # | Việc trong bản đánh giá | Đã có | Kết luận |
|---|---|---|---|
| 01 | Chốt nguồn model, đường lùi, trạng thái khi không nạp được | `K289` (#456, chuỗi lùi 4 tầng), `D9`; khi hết ứng viên đã hiện dòng lỗi | **Một phần:** model thực đã nạp chưa được báo ra ngoài log → `R11-1` / `N82` |
| 02 | Bộ đo Pi và app dùng cùng quy ước tên model, kiểm bằng mã băm | `K286` sửa 7 lỗi khác của script đo, không gồm tên đích | **Mới** → `R11-1` / `N82` |
| 03 | Tách đo hình với đo thoại; không kết luận âm thanh từ mô phỏng | `KA72` (lượt giọng thật qua đường Cốc, đo TTFA) | Trùng |
| 04 | Ghi nguồn clip của 9 khoá ưu tiên, đường lùi khi thiếu | #461 (`preferredClip` có đường lùi), `KA43` (danh mục 41 khoá) | Trùng |
| 05 | So bố cục: 2 model × 2 khung | `KA12` (bán thân mặc định trên PC), `KA74` (ngày Pi nhóm A), `D13` (màn DFR1262 chưa về), `TD12`/`KA21` (so mù) | Trùng |
| 06 | Chữ trên màn không che mặt | `K236` (lớp chữ cốc) đã có; chưa có phép kiểm chữ và mặt | **Mới** → `R11-5` |
| 07 | Bảng vật liệu nhìn qua acrylic của cốc | `KA63` (chỉ PC), `K190` (đèn PBR) | **Một phần** → `R11-8`, chờ vỏ và màn |
| 08 | So mù trước 10/01 | `TD12`, `KA21`, `KA68`, `D9`, `D10` | Trùng |
| 09 | Khép môi khi đang cười ở âm /m/, /b/, /p/ | `KA59` soi /m b p/ nhưng không cười; `KA54` soi tổ hợp biểu cảm | **Một phần** → `R11-7` |
| 10 | Quyền điều khiển miệng ngoài lượt nói | Không có | **Mới** → `R11-3` |
| 11 | Mắt, mí, lông mày | `K194`, quy tắc chớp mắt K212 bước 3, `KA35`, `KA54`–`KA56` | Trùng |
| 12 | Hiệu chỉnh độ lệch tiếng và môi trên loa thật | `KA13`, `K222` (khẩu hình âm vị); chưa có phép đo lệch trên đường loa | **Mới** → `R11-4` |
| 13 | Người xem đọc sắc thái khi tắt tiếng | `TD12`, `KA68` | Trùng; vòng tắt tiếng thêm vào buổi so mù nếu chủ dự án muốn |
| 14 | Chuyển clip mượt ở 25–60 Hz | `KA61`, `KA41`, `KA22`, #460 | Trùng |
| 15 | Đối chiếu vòng cập nhật trong worker với đường dự phòng | Không có | **Mới** → `R11-6` |
| 16 | Tiết chế cử chỉ, chế độ giảm chuyển động | `KA18` (cử chỉ khi nói), `KD16` (thị sai sau cờ, mặc định tắt) | Trùng; riêng chế độ giảm chuyển động → `R11-9` |
| 17 | Xác nhận nhịp ảnh với tài sản thật | `K232`, `KA20`, `KA25`, `KA66`, `KA74` | Trùng, nhưng cần `N82` để chắc đo đúng model |
| 18 | `N41`, `N42` | Hàng §3 của lộ trình | Trùng |
| 19 | `N23`, `N35`, `N58` | Hàng §3 của lộ trình | Trùng |
| 20 | `N40`, `N43`, `N44` | Hàng §3 của lộ trình | Trùng |
| 21 | `U2` và gói tài sản trong bộ cài | `U2`; avatar trong bộ cài là điều kiện của bản 1.0 (`QD-TAG-090-1512`) | Trùng |
| 22 | Thử dùng liên tục 8 giờ trước khi ký duyệt | `deploy/cup/soak.sh` chỉ đo nhiệt và giảm xung, mặc định 30 phút; Mốc 4 chưa có phép nghiệm thu cả ngày | **Mới** → `R11-2` / `N83` |

Tóm lại: 13 việc trùng, 3 việc trùng một phần (01, 07, 09), 6 việc mới (02, 06, 10, 12, 15, 22).

## 4. Đề xuất R11

Xếp theo thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng): phép đo tái lập được trước, rồi thứ hỏng khi chạy thật, rồi năng lực mới.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R11-1 | Model thực đã nạp phải được báo ra ngoài log (trang Cốc, kết quả bộ đo). Bộ đo Pi đặt tên đích theo đúng chuỗi ứng viên của app và ghi SHA-256 của tệp đã đo. Nên gộp trước hoặc cùng #456 | Sửa script và app: không. Chạy thử bộ đo: cần Pi | Lấy lên lộ trình: **`N82`** |
| R11-2 | Phép nghiệm thu cốc v1: chạy liên tục 8 giờ có kịch bản, đóng Mốc 4 | Cần đủ đồ đợt 2 (`D13`) và vỏ | Lấy lên lộ trình: **`N83`** |
| R11-3 | Lúc không có lượt nói, cho kênh miệng của clip (6 clip ở K7) chạy, có giới hạn. Lúc có lượt nói, giữ nguyên quy tắc K212. Làm A/B bằng ảnh và video trước khi đổi hợp đồng trộn | Không | Chờ chủ dự án; chạm mã avatar nên PR để Draft theo luật đợt 19/12 |
| R11-4 | Đo độ lệch có dấu giữa âm và môi (trung vị, p95) trên đường loa thật, so mức đón trước hiện có với hai mức khác | Loa Mac được (gắn vào `KA72`); loa cốc chưa về | Chờ |
| R11-5 | Phép kiểm chữ trên màn cốc không đè lên vùng mặt ở cả hai khung | Không | Chờ |
| R11-6 | Test đối chiếu worker với đường dự phòng: cùng chuỗi sự kiện và cùng hạt giống, so trọng số biểu cảm và tư thế đầu. Lý do: hai lỗi gần đây phải sửa hai lần ở cả `avatarWorker.ts` lẫn `use3DModel.ts` (nhiễu đầu #274, bước lò xo #460) | Không | Chờ; chỉ thêm test, không đổi 4 tệp avatar |
| R11-7 | Thêm ô "cười 0,2 và 0,45 × /m b p/" vào `KA59` | Không | Ghi chú cho thẻ hub |
| R11-8 | Chỉnh vật liệu và đèn khi nhìn qua ống acrylic và phim khói của cốc | Cần vỏ và màn DFR1262 | Chờ phần cứng |
| R11-9 | Chế độ giảm chuyển động vẫn giữ nhép môi và tín hiệu trạng thái | Không | Thấp, sau Mốc 4 |

## 5. Không lấy từ bản đánh giá

- **Lịch 10 tuần, năm đợt và vai "kỹ sư/họa sĩ/QA".** LIVA chia việc theo đợt thẻ trên hub cho ba máy, không theo vai người. Hạn 28/02/2027 thì trùng với Mốc 4.
- **Các ngưỡng cảm nhận** (≥ 80 % đúng sắc thái, ≥ 60 % chọn bản mới…). Bản đánh giá ghi là "mục tiêu đề xuất". Chưa có buổi chấm nào nên không đưa vào điều kiện nghiệm thu.
- **Đổi model mặc định, gộp PR chạm 4 tệp avatar.** Vẫn theo kế hoạch đợt 19/12 §7: `D9` do chủ dự án chọn, PR chạm mã avatar để Draft.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N82`, `N83` và Mốc 4
- [19-lo-trinh-avatar-3d.md](./19-lo-trinh-avatar-3d.md) — lộ trình 3D, phần `R11-3`…`R11-9` thuộc về mạch này
- [17-kho-khan-tung-phan-lyra.md](./17-kho-khan-tung-phan-lyra.md) — bản kiểm chứng cùng kiểu cho báo cáo ngoài trước đó
- [10-body-link-spec.md](./10-body-link-spec.md) — giao thức giữa cốc và LIVA
