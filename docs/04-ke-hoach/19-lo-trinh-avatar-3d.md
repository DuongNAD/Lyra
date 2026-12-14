---
title: "Lộ trình avatar 3D sống động: nghiên cứu, phép thử và kết quả đợt 13–14/12"
updated: 2026-12-14
commit: 98143030
status: living
---

# Lộ trình avatar 3D sống động (cập nhật 14/12/2026)

Tài liệu này tổng hợp lộ trình hình ảnh và chuyển động 3D của Lyra trong repo: báo cáo nghiên cứu "Lyra sống động: nối dây trước, dựng lại sau", phép thử thân gốc và mặc đồ bằng Tripo, chuỗi thẻ "thay đồ không VRoid" (`TD1–TD12`), kết quả chuỗi thẻ `KA2–KA9` cùng các bộ clip `K217`, `K218`, `K219`, `K221` tính tới sáng `14/12/2026`. Đây là tài liệu kế hoạch và tổng hợp quyết định; mô tả hiện trạng mã đã xây nằm trong `docs/02-thanh-phan/`.

Nguyên tắc chung đang có hiệu lực:
- **Mô hình mặc định**: trên `origin/main` (`98143030`), mã vẫn đặt **Bellatrix `0.2.0-k184`** mặc định (`QD-LYRA-MAC-DINH-1312`). Lúc `08:59 ICT 14/12/2026`, chủ dự án đã chốt chọn **`bellatrix-0.2.3-mieng-to15.vrm`** ("0.2.3 miệng to") làm mô hình mặc định cho bản thử nghiệm; `liva-case` phụ trách mở PR đổi mặc định trong mã và dựng lại bộ cài thử nghiệm.
- Mọi việc 3D phải đạt tiêu chí đẹp, tự nhiên và đóng bằng ảnh hoặc video trước/sau (`QD-3D-DEP-1312`).
- Không gọi Tripo, không tiêu tiền hay credit khi chưa hỏi chủ dự án (`QD-3D-XIN-1312`); không đưa lưới/ảnh sinh từ Tripo vào repo Git.

## 1. Nguồn tham chiếu

| Nguồn | Ở đâu | Ghi chú |
|---|---|---|
| Bản nháp gốc ngày 13/12 | Hub `artifacts/lo-trinh-3d/LO_TRINH_AVATAR_3D.md` | Ảnh chụp tối `13/12/2026` (`25bb1328`) trước khi chạy xong `KA2–KA9` và `K217–K221` |
| Báo cáo nghiên cứu "Lyra sống động: nối dây trước, dựng lại sau" | Hub `artifacts/lo-trinh-3d/bao-cao-nghien-cuu.md` | 12 mục, bảng ưu tiên 4 đợt, 10 quyết định, 64 liên kết ngoài đã kiểm |
| Tám ghi chú nghiên cứu (01–08) | Hub `artifacts/lo-trinh-3d/ghi-chu/` | 01–07 chuyên đề kỹ thuật; 08 nhật ký phép thử thân gốc 3D |
| Kết quả phép thử thân gốc & thay đồ (`TD1–TD12`, `KA2`, `KA3`) | Hub `artifacts/than-goc/`, `artifacts/thay-do/<máy>/<thẻ>/` | Lưới, script Blender tái tạo được, ảnh kiểm và `SHA256SUMS.txt` |
| Kết quả `KA4`, `KA6`, `KA7`, `KA8`, `KA9` và kế hoạch `KA5` | Hub `test_runs/` và `artifacts/lo-trinh-3d/{ka4,ka6}/` | Báo cáo từng máy kèm số đo PC, ảnh A/B và video sống 60 s |
| Bộ clip Lyra & bằng chứng sống (`K217`, `K218`, `K219`, `K221`) | `liva-ui/public/animations/lyra/`, Hub `artifacts/anim-v1/k219_k221_ui_proof/` | 33 tệp `.vrma`, ảnh & video đối chiếu trước/sau trên `0.2.3 miệng to` và `k184` |
| Bảng câu hỏi chờ chủ dự án | `~/Documents/project/lyra-hoan-thien/README.md` (ngoài repo) | Giữ nguyên các câu **32–36** chờ chủ dự án chốt |

## 2. Hiện trạng mã nguồn (`origin/main` @ `98143030`, 14/12 09:20 ICT)

| Phần | Trạng thái | Nguồn / Commit |
|---|---|---|
| Hình mặc định trong mã | Bellatrix `0.2.0-k184`, lùi về `Liva.vrm` khi thiếu tệp; đang chờ PR của Case đổi mặc định bản thử sang `bellatrix-0.2.3-mieng-to15.vrm` theo chốt `08:59 ICT 14/12` | PR #327 (`liva-ui/src/utils/avatarDefaultModel.ts`) |
| Đèn & hậu kỳ | Đèn PBR cho Bellatrix (#327); khử răng cưa FXAA hậu kỳ tuỳ chọn (#344); mipmap trilinear và lọc dị hướng `Pi = 4×` / `Desktop = 8×` (#351) | PR #327, #332, #344, #351 (`ba0f04f0`) |
| Lõi hoạt ảnh, biểu cảm & lớp sống | Đủ 50 xương gồm ngón/cổ/đầu (#327); tay nghỉ tự nhiên và chuyển clip mềm `smootherstep` C² `0,6 s` (#345 `K203+K210`); bộ trộn kênh biểu cảm, `lookAt` từ clip và chớp mắt mở lại (#347 `K212`); gật/lắc đầu (#343 `K206`); lớp thở bổ trợ 4 pha, 6 tư thế đứng rời rạc và lịch 8 fidget không lặp (#352 `KA6`) | PR #327, #343, #345, #347, #352 (`98143030`) |
| Bộ clip sống động Lyra (`liva-ui`) | **20 clip đầu `K217`** đã gộp vào `main` (#349 `64e01f4c`, thay `wave`/`thinking` Mixamo). **8 clip trạng thái `K219` + 5 clip di chuyển `K221`** (nâng tổng lên **33 clip VRMA**, 0 trỏ `mixamo/*.fbx`, giữ nguyên tệp cũ trên đĩa, thêm kênh `setSpeaking`) đã đẩy nhánh `liva-mac/k219-k221-nap-clip-lyra` (`8807647d`), đang chờ Case mở PR & verify chéo | PR #349 (`64e01f4c`); nhánh `liva-mac/k219-k221-nap-clip-lyra` |
| Kiểm thử E2E UI cốc headless | Kịch bản `scripts/e2e-ban-thu-ui.mjs` đo `FPS_METRICS` và cổng mắt mở lại sau chớp (`BlinkReopenTracker`) trên `cup.html?mock=1` | PR #350 (`7b91814e`, thẻ `K218`) |
| Mặt 2.5D & tài sản giấy phép | Tiện ích mặt 2.5D `liva-ui/src/utils/avatarFace25d.ts` đã gộp (#341 `TD4`, chưa nối vào worker — Bellatrix chạy như cũ); bản giữ chỗ CC0 Quaternius (#340 `TD3`); `LICENSE-ASSETS.md` và `CREDITS.md` đã gộp (#342 `TD6`) | PR #340, #341, #342 (`c9aec765`) |
| PR của lead còn mở liên quan | #264, #265, #266, #267, #269, #274; tài liệu #270, #271, #275 (chỉ owner xử lý, agent không gộp) | Quy tắc `QD-TU-MERGE-1312` |
| Số đo trên Pi 5 | Chưa có số đo mới cho Bellatrix `k184`/`0.2.3-to15` hay bản thay đồ `TD8`/`KA2`. Điểm đo cũ duy nhất: Lyra 0.3.1, trung vị 46 FPS ở trần 60, tỉ lệ dựng 0,75, không khử răng cưa. Phiếu đo đầy đủ đã sẵn sàng (`KA8`) chờ chủ dự án bật Pi | Báo cáo nghiên cứu; `test_runs/liva-dell_TD11_PHIEU_DO_PI_THAY_DO.md` |

## 3. Phép thử và kết quả

### 3.1 Thân gốc trên model váy trắng (13/12 18:19–19:06)

Chủ dự án muốn thử một **thân gốc** (áo hai dây và quần đùi trắng, dáng chữ A) làm hình nền rồi mặc thêm quần áo, phụ kiện, xuất phát từ một model Tripo váy trắng chủ dự án tự tải:

1. Tách model váy trắng thành phần bằng Tripo để lấy lớp váy rời.
2. Mac vẽ tờ ảnh thân gốc bốn góc theo khung của model váy trắng (`KA1`); bản B (thân đầu trọc) chuẩn hoá sai lệch góc phải từ `1,5%` về `0,22%`.
3. Dựng Tripo H3.1 từ nhiều góc: thân đầu trọc `199 700` tam giác, tóc rời `98 860` tam giác, mỗi lưới 3 ảnh `4096²`, không có cạnh hở; ghép ba lớp sai lệch bề ngang/sâu `2–6%`.
4. Chi phí ước tính theo bảng giá API đọc ngày `13/12`: ~160 credit (chưa đọc số dư thật vì MCP `tripo` thiếu khoá API).
5. Kết luận phép thử: Tripo dựng tốt hình khối từng lớp nếu chuẩn hoá ảnh trước; tay 5 ngón và mặt vẫn cần chỉnh thủ công (chi tiết ở ghi chú 08, mục 5–6).

### 3.2 Chuỗi thẻ "thay đồ không VRoid" (`TD1–TD12`, 13/12, 0 lệnh Tripo)

| Thẻ | Máy | Kết quả | Đầu ra / PR |
|---|---|---|---|
| TD1 | Mac | Thân đầu trọc giảm lưới còn ~19 500 tam giác, giữ UV | `artifacts/thay-do/mac/td1/` |
| TD2 | Mac | Tóc ~13 000 tam giác; váy tách 10 phần | `artifacts/thay-do/mac/td2/` |
| TD3 | Mac | Bản giữ chỗ CC0 (Quaternius) vào repo | PR #340 (đã gộp) |
| TD4 | Mac | Tiện ích mặt 2.5D (`avatarFace25d.ts`) trong `liva-ui` | PR #341 (đã gộp) |
| TD5 | Mac | Mặt 2.5D trên thân Lyra: mảng mắt/miệng riêng, 18 biểu cảm | `artifacts/thay-do/mac/td5/lyra-td5-mat-25d.vrm` |
| TD6 | Mac | `LICENSE-ASSETS.md`, `CREDITS.md` | PR #342 (đã gộp `c9aec765`) |
| TD7 | Case | Hai bàn tay 5 ngón (707–708 tam giác/bàn), Rigify, 54 xương Humanoid (30 xương ngón), VRM 1.0 | `artifacts/thay-do/case/td7/` |
| TD8 | Case | Ghép váy, tóc, 11 chuỗi lò xo, Mask ẩn thân dưới váy; `42 043` tam giác, 4 vật liệu, 10/10 tư thế đạt | `artifacts/thay-do/case/td8/` (bản 2K và 1K-Pi) |
| TD9 | Dell | Khuôn ô atlas mắt/miệng và atlas giữ chỗ | `artifacts/thay-do/dell/td9/` |
| TD10 | Dell | Nháp giấy phép và trường meta VRM | `artifacts/thay-do/dell/td10/` |
| TD11 | Dell | Đo trước trên PC (Iris Xe): `TD8 1K-Pi` `49,3 MB` VRAM mipmap, 4 draw calls, khung đầu `275 ms` (so với Bellatrix `k184` `72,1 MB`, 18 draw calls, `1 524 ms`); soạn phiếu đo Pi | `test_runs/liva-dell_TD11_TD8_PC_report.md`, `artifacts/thay-do/dell/td11_pc_td8/` |
| TD12 | Dell | Quy trình so mù 3–5 người | `test_runs/liva-dell_TD12_SO_MU.md` |

Hai `OWNER-GATE` từ Case vẫn còn mở (cài/đăng nhập AccuRIG 2 và cài VRM Add-on for Blender trên WIN1); Case tiếp tục đi đường dự phòng (Rigify + xuất khối JSON `VRMC_vrm`).

### 3.3 Soát thẩm mỹ tối 13/12 và kết quả sửa lỗi (`KA2`, `KA3`)

Soát mắt tối `13/12` phát hiện hai lỗi thẩm mỹ chưa đạt `QD-3D-DEP-1312` trên bản `TD8`/`TD5` và đã được khắc phục trong rạng sáng `14/12`:

- **Cổ áo vỡ, thủng ngực, vệt dây xám vai trái và ngực ám xám kim loại trên `TD8` → đã sửa xong ở `KA2` (Case):**
  - Chẩn đoán 4 nguyên nhân gốc (giảm lưới quá mạnh `-91,5%` lên mép cắt răng cưa của `tripo_part_2`, thân ngực nhô `+19,1 mm` vượt `Mask_Under_Dress`, mảng da vai thừa và vết vẽ dây áo trên texture thân, kênh `_rm` kim loại `24,9% > 0,3` dưới đèn PBR `#327`).
  - Bản sửa `lyra-thay-do-ka2-1k-pi.vrm` (`2,67 MB`) và `lyra-thay-do-ka2-2k.vrm` (`3,70 MB`) tại `artifacts/thay-do/case/ka2/`: **`50 291` tam giác** (`≤ 55 000`), **`4` vật liệu / `4` draw calls** (`0` `BLEND`), **`49,33 MB` VRAM mipmap** (1K-Pi), **`0,0%` pixel kim loại `> 0,3`**, `10/10` tư thế sạch trên `@pixiv/three-vrm@3.5.2`, kiểm cận `0°` và `±28°` không còn vỡ cổ áo, không thủng ngực, không hở nách, không vệt dây vai.
- **Khung chữ nhật sáng quanh mắt trên mặt 2.5D `TD5` → đã sửa xong ở `KA3` (Mac):**
  - Xử lý 3 nguyên nhân gốc (khớp gradient da mặt theo từng đỉnh bằng `COLOR_0`, truyền trực tiếp pháp tuyến đỉnh nội suy từ `Lyra_Body`, feather cosine `COLOR_0.a` và vát độ nhô vành ngoài `+1,15 → +0,30 mm`, giữ nguyên 100% atlas placeholder `TD9`).
  - Bản sửa `artifacts/thay-do/mac/ka3/lyra-ka3-mat-25d.vrm` (`4,21 MB`): sạch hoàn toàn mép mảng mắt ở `0°` và `±25°` dưới đèn PBR `#327` cho cả chế độ `BLEND` thuần lẫn `TD4 alphaTest = 0,5` (bước nhảy má giảm `8,12 → 2,06` RGB), đủ 16 biểu cảm `textureTransformBind`, 240 khung chớp mắt PASS, `0` lỗi WebGL.
  - Chọn kiểu mặt cuối cho nhánh thay đồ vẫn chờ chủ dự án ở **Câu 34**.

## 4. Lộ trình bốn đợt: đối chiếu trạng thái ngày 14/12/2026

Các đợt 2 và 3 bám tên xương và tên biểu cảm chuẩn VRM 1.0 nên chạy chung trên cả Bellatrix (`k184` / `0.2.3 miệng to`) lẫn bản thay đồ (`TD8`/`KA2`).

| Đợt | Việc (theo báo cáo nghiên cứu) | Trạng thái 14/12 09:20 ICT | Thẻ / PR / Quyết định |
|---|---|---|---|
| 1. Gộp cái đã có | Sửa nhiễu rung đầu | PR #274 của lead, còn mở | **Câu 32** |
| 1 | Đèn trung tính cho MToon | PR #266 của lead, còn mở; cần xét có còn cần song song đường PBR #327 không | **Câu 32** |
| 1 | Phần app cho Bellatrix | **Xong** | PR #327 (đã gộp) |
| 2. Đổi tham số và đo | Một buổi đo trên Pi 5 theo từng biến | Phiếu đo đã bổ sung đủ hàng (`KA8`, gồm `webglreport`, AA, tỉ lệ dựng, khung bán thân, 4 model); chờ chủ dự án bật Pi | `KA8` (**Xong**); chạy thật trên Pi chờ chủ dự án |
| 2 | Khung bán thân, góc nhìn hẹp, đèn viền, tín hiệu tiếp đất | Tờ ảnh A/B 18 ô/model cho Bellatrix `k184` và `TD8 1K-Pi` đã xong (`KA4`): bán thân tăng chiều rộng mặt `2,1×` (`94 → 203 px`) với tải điểm ảnh chỉ `3,6–3,7×` | `KA4` (**Xong**); chốt chọn ở **Câu 33** |
| 2 | Mipmap, lọc dị hướng cho Pi/Desktop; khảo sát KTX2 | **Xong** (`Pi = 4×`, `Desktop = 8×`, `0 MB` VRAM tăng thêm; KTX2 chỉ khảo sát, **chưa bật** do CSP Desktop & chưa đo ASTC/ETC2 trên Pi 5) | `KA7` — PR #351 (**Đã gộp** `ba0f04f0`) |
| 2 | Khử răng cưa, tỉ lệ dựng | Đã có tuỳ chọn (`#332`, FXAA `#344`); đưa vào ma trận đo Pi của `KA8` | PR #332, #344; đo thật ở `KA8` |
| 2 | Chớp có ngữ cảnh, cảm xúc có bao hình | Đã vào `#347` (`K212`); kiểm tự động mắt mở lại trong `K218` (`#350`) | PR #347, #350 (**Đã gộp**) |
| 2 | Lò xo chạy bước cố định 1/60 giây | Đã kiểm chứng trên `bellatrix-0.2.3-vatly.vrm` (`K211-fixed-step`, `0,00 mm`) | `K211` (**Xong**) |
| 3. Hành vi bám hội thoại | Ánh nhìn theo lượt lời, hành vi người nghe, che độ trễ (tư thế nghĩ 2 s) | **Xong Bước 1 kế hoạch** (`test_runs/liva-dell_KA5_KE_HOACH.md`, có trích nguồn từng thông số); chưa viết mã Bước 2 (chờ lead duyệt) | `KA5` (Bước 1 xong; câu đệm bằng tiếng thuộc lõi, để sau) |
| 3 | Nối thị sai theo vị trí người xem vào trang cốc | Đã kiểm hiện trạng ở `KA5`: có sẵn `liva-ui/src/cup/cupOffAxisParallax.ts` và unit test nhưng **chưa có call-site/import nào** trong `CupApp.vue`/`VRMEngine.vue`/worker; đề xuất tách thành thẻ riêng sau `KA5` | Ghi nhận ở `KA5` |
| 3 | Lớp thở cộng thêm, đổi tư thế rời rạc, cử động vặt không lặp | **Xong** (`avatarIdleLifeLayer.ts`, 4 pha thở, 6 tư thế, 8 fidget chống lặp cửa sổ 3, video 60 s `Δpx +40%`, chớp `24/24`) | `KA6` — PR #352 (**Đã gộp** `98143030`) |
| 3 | Khẩu hình theo âm vị | **Xong khảo sát** (`KA9`): tiếng Việt chạy `Piper`/`VieNeu` (không phải Kokoro), chỉ ra 4 lỗi đường `LIVA_LIPSYNC=phoneme` và đề xuất bật mặc định 2 bước | `KA9` (**Xong**); chốt chọn ở **Câu 36** |
| 4. Tài sản & clip | Miệng, tay Bellatrix; clip Lyra; soát giấy phép | Chủ dự án đã chốt mặc định bản thử = **`bellatrix-0.2.3-mieng-to15.vrm`** (`08:59 ICT 14/12`); **20 clip `K217`** đã gộp (#349); **8 clip trạng thái `K219` + 5 clip di chuyển `K221`** đã nạp lên nhánh `liva-mac/k219-k221-nap-clip-lyra` (`8807647d`, tổng 33 clip VRMA, chờ Case mở PR & verify); giấy phép `TD6` đã gộp (#342); PR #269 của lead còn mở | #342, #349 (**Đã gộp**); `K219+K221` (chờ PR/verify); #269 (lead) |
| 4 | Thân gốc: giảm lưới, gắn xương, sửa thẩm mỹ, đo Pi, so mù | **Xong phần tạo & sửa thẩm mỹ không tốn credit** (`TD1–TD8`, `KA2`, `KA3`). Còn lại: chọn kiểu mặt (**Câu 34**), đo trên Pi 5 (`KA8`), so mù (`TD12`) tới mốc `10/01/2027` | `KA2`, `KA3` (**Xong**); **Câu 34**; mốc `10/01/2027` |
| 4 | Hậu kỳ cho máy bàn, đèn đổi theo trạng thái | Chưa làm, ưu tiên thấp | Chưa giao |

Mốc quyết định nhánh thay đồ giữ nguyên: **10/01/2027** chủ dự án chốt dựa trên 10 tư thế, số đo thật trên Pi 5 (`KA8`) và so mù (`TD12`); nếu thua so mù hai lần thì Bellatrix giữ mặc định, bản thay đồ chỉ chạy trên PC.

## 5. Tổng hợp kết quả chuỗi thẻ `KA2–KA9` và bộ clip `K217–K221`

Không có thẻ nào gọi Tripo hay tiêu credit.

| Thẻ | Máy | Trạng thái 14/12 | Kết quả chính & bằng chứng |
|---|---|---|---|
| **KA2** `TD8-SUA-CO-AO` | Case | **XONG** | `50 291` tris, `4` vật liệu, `49,33 MB` VRAM (1K-Pi), `0,0%` kim loại `> 0,3`, `0` vỡ cổ áo/thủng ngực/hở nách (`0°`, `±28°`), `10/10` tư thế sạch — `artifacts/thay-do/case/ka2/`, `test_runs/liva-case_KA2_report.md` |
| **KA3** `TD5-SUA-VIEN-MAT` | Mac | **XONG** | Xoá sạch viền chữ nhật quanh mắt `TD5` dưới đèn PBR `#327` ở `0°` và `±25°` (cả `BLEND` lẫn `alphaTest = 0,5`, bước nhảy má `8,12 → 2,06` RGB), giữ nguyên atlas `TD9`, 240f chớp PASS — `artifacts/thay-do/mac/ka3/` |
| **KA4** `ANH-AB-KHUNG-HINH` | Dell | **XONG** | 2 tờ ảnh A/B (18 ô/model) cho Bellatrix `k184` & `TD8 1K-Pi`; khung bán thân (`z ≈ 2,69–5,21 m`) tăng rộng mặt `2,1×` với tải điểm ảnh `3,6–3,7×`, FOV `22°`/`16°` cân đối hơn `30°` — `artifacts/lo-trinh-3d/ka4/`, `test_runs/liva-dell_KA4_report.md` (phục vụ **Câu 33**) |
| **KA5** `HANH-VI-HOI-THOAI` | Dell | **XONG BƯỚC 1** (chờ duyệt Bước 2) | Kế hoạch `ConversationalBehaviorController` có trích nguồn (Ghi chú 03 & 06) + kiểm kê `cupOffAxisParallax.ts` chưa được nối — `test_runs/liva-dell_KA5_KE_HOACH.md` |
| **KA6** `LOP-THO-DOI-TU-THE` | Case | **ĐÃ GỘP (`#352` → `98143030`)** | `avatarIdleLifeLayer.ts`: thở bổ trợ 4 pha (`0,65×` khi có clip), 6 tư thế đứng rời rạc, 8 fidget chống lặp cửa sổ 3; `168/168` Vitest, 2/2 NC, video 60 s `Δpx +40%`, chớp `24/24` — `artifacts/lo-trinh-3d/ka6/`, `test_runs/liva-case_KA6_report.md` |
| **KA7** `TEXTURE-PI` | Case | **ĐÃ GỘP (`#351` → `ba0f04f0`)** | `avatarTexturePolicy.ts`: mipmap trilinear + lọc dị hướng `Pi = 4×` (`97,4–98,2%` độ nét đỉnh, `0 MB` VRAM thêm) / `Desktop = 8×`; khảo sát KTX2 chỉ đọc (**chưa bật**) — `test_runs/liva-case_KA7_report.md`, `test_runs/case_KA7_screenshots/` |
| **KA8** `PHIEU-PI-BO-SUNG` | Dell | **XONG** (chờ chủ dự án bật Pi) | Bổ sung đầy đủ hàng đo Đợt 2 (`webglreport`/`chrome://gpu`, AA `off/msaa/fxaa`, tỉ lệ dựng `1,0/0,85/0,75`, khung bán thân `KA4`, 4 model gồm `TD8+TD5` `52,3 MB`) — `test_runs/liva-dell_TD11_PHIEU_DO_PI_THAY_DO.md` |
| **KA9** `KHAU-HINH-AM-VI` | Dell | **XONG** | Khảo sát toàn luồng TTS → `viseme.rs` → UI: tiếng Việt dùng `Piper`/`VieNeu` (không dùng Kokoro), chỉ ra 4 lỗi đường `LIVA_LIPSYNC=phoneme` (`/m, b, p/` chưa ép `0,0`, thiếu anticipation `60 ms`, `'ư'`/`'ɯ'`/`'ɤ'`, đồng cấu âm `-ong/-ung`), tách rõ vai trò Ô miệng 2.5D `TD4` — `test_runs/liva-dell_KA9_KHAU_HINH.md` (phục vụ **Câu 36**) |
| **K217** `NAP-20-CLIP-LYRA` | Dell | **ĐÃ GỘP (`#349` → `64e01f4c`)** | Nạp 20 clip sống động VRMA đầu tiên vào `liva-ui/public/animations/lyra/`, thay `wave` và `thinking` Mixamo, nối cảm xúc/ý định — `test_runs/liva-dell_K217_report.md` |
| **K218** `E2E-BAN-THU-UI` | Dell | **ĐÃ GỘP (`#350` → `7b91814e`)** | Kịch bản E2E headless `scripts/e2e-ban-thu-ui.mjs` đo FPS và cổng mắt mở lại sau chớp (`BlinkReopenTracker`) — `test_runs/liva-dell_K218_report.md` |
| **K219 + K221** `NAP-13-CLIP-LYRA` | Mac *(tạo K219 & nạp UI)* + Case *(tạo K221)* | **ĐÃ ĐẨY NHÁNH** (`8807647d`, chờ PR/verify Case) | Nạp 8 clip trạng thái `K219` (`idle_breathe`, `talk_idle` 0 viseme miệng, `listen_nod`, `surprised_react`, `laugh`, `sad_comfort`, `sleep_in`, `wake_up`) và 5 clip di chuyển `K221` (`walk`, `run`, `jump`, `come_closer`, `step_back`) vào `liva-ui` (tổng 33 VRMA, `0` trỏ `mixamo/*.fbx`, giữ nguyên tệp cũ); thêm kênh `setSpeaking`; `169/169` Vitest (`1 351` ca), 2/2 NC (tắt K210 crossfade nhảy khớp `37,83° ≥ 25°`); ảnh & video sống trên `bellatrix-0.2.3-mieng-to15.vrm` (`37` clip, `0` lỗi, mắt mở lại `16/16`) — `artifacts/anim-v1/k219_k221_ui_proof/`, `test_runs/liva-mac_K219_K221_report.md` |

## 6. Quyết định chờ chủ dự án (giữ nguyên các câu 32–36)

Mười quyết định của báo cáo nghiên cứu, đối chiếu tới `14/12/2026`:

| # báo cáo | Quyết định | Trạng thái 14/12 |
|---|---|---|
| 1 | Vai trò của thân gốc so với Bellatrix | Giữ mốc `10/01/2027` và so mù (`TD12`). Cho bản thử nghiệm trước mốc đó, chủ dự án đã chốt mặc định là **`bellatrix-0.2.3-mieng-to15.vrm`** (`08:59 ICT 14/12`) |
| 2 | Có làm bước cử động không, trần credit | Đã làm không tốn credit (`TD1–TD8`, `KA2`, `KA3`). Trần credit cho bộ đồ mới gộp vào **Câu 35** |
| 3 | Thứ tự gộp PR hình ảnh, cấu hình Pi chuẩn | `#327`, `#349`, `#350`, `#351`, `#352` đã gộp. Các PR còn mở của lead (`#266`, `#274`, …): **Câu 32**. Cấu hình Pi chuẩn chọn sau buổi đo (`KA8`) |
| 4 | Khung hình trên cốc | **Câu 33** — đã có đầy đủ tờ ảnh A/B của **`KA4`** (`artifacts/lo-trinh-3d/ka4/`) để chủ dự án chọn |
| 5 | Chất liệu da, mức cách điệu | Câu 14 đã chọn PBR; `TD8`/`KA2` cũng PBR (`0,0%` kim loại). Chỉ mở lại nếu so mù thua |
| 6 | Nguồn khuôn mặt cho thân gốc | **Câu 34** — đã có `KA2` (thân/váy sạch) và `KA3` (mặt 2.5D hết viền mắt) để chủ dự án quyết |
| 7 | Bàn tay và đồ nền | Tay 5 ngón: `TD7` đã dựng; đồ nền: `TD8`/`KA2` dùng `Mask_Under_Dress` (câu 5 cũ vẫn giữ) |
| 8 | Kiến trúc thay đồ, quy mô tủ đồ | **Câu 35** |
| 9 | Nguồn clip, giấy phép | Đã chốt `13/12 14:54` (keyframe tự dựng, Mixamo chủ dự án tải, Tripo text-to-motion có duyệt credit); `TD6` (`#342`) đã gộp; `K217` + `K219` + `K221` chuyển toàn bộ đường chính sang 33 clip VRMA nội bộ Lyra; PR `#269` (lead, bỏ 6 tệp FBX Mixamo) vẫn mở chờ owner |
| 10 | Đường nhép môi mặc định | **Câu 36** — đã có khảo sát đầy đủ của **`KA9`** (`test_runs/liva-dell_KA9_KHAU_HINH.md`) với đề xuất 2 bước để chủ dự án chốt |

Các câu **32–36** tiếp tục giữ tại bảng chờ `~/Documents/project/lyra-hoan-thien/README.md` kèm lựa chọn và đề xuất; không câu nào bắt buộc trả lời ngay trong đợt này.

## 7. Không làm lúc này

Theo báo cáo nghiên cứu và các quyết định đang có hiệu lực:

- Chuyển sang WebGPU.
- Viền nét, bóng đổ thật, xoá phông trên Pi.
- Bật KTX2 trước khi buổi đo `KA8` xác nhận ASTC/ETC2 trên Pi 5 và chốt chính sách CSP Desktop (`KA7`).
- Viết mã thay đồ lúc chạy (phương án PA2) trước khi chứng minh độ khớp bằng các bộ đồ gộp sẵn.
- Mô hình máy học sinh cử chỉ thời gian thực; đủ 52 hình biến dạng kiểu ARKit.
- Dùng VRoid cho nhánh thay đồ.
- Đưa lưới hay ảnh sinh từ Tripo vào repo khi chủ dự án chưa xác nhận gói Tripo lúc sinh.
- Gọi Tripo hay tiêu credit khi chưa hỏi chủ dự án; xoá tệp hiện có trong repo (chỉ chuyển/đánh dấu).

## 8. Chưa biết, cần đo

- Mọi số đo thật trên **Raspberry Pi 5** với màn DFR1262 trong vỏ: tốc độ khung của Bellatrix (`k184`, `0.2.3 miệng to`, bản `-pi`), `KA2`/`TD8` bản 1K và `TD8+TD5`; chi phí khử răng cưa (`off`/`msaa`/`fxaa`) và khung bán thân `KA4`; Chromium trên Pi có phơi `WEBGL_compressed_texture_astc` / `WEBGL_compressed_texture_etc` và `EXT_texture_filter_anisotropic` phần cứng không (`KA8`).
- Độ trễ lệch tiếng–hình thực tế của loa ALSA/Bluetooth trên Pi khi bật đường khẩu hình âm vị (`KA9`).
- Cảm nhận thật của người xem qua quy trình so mù (`TD12`).
- Điều khoản Tripo nguyên văn cho gói đã dùng và số credit thật đã tiêu.

## 9. Việc chỉ chủ dự án làm được

- Bật Pi 5 và chạy buổi đo theo phiếu `TD11` đã bổ sung ở `KA8` (`test_runs/liva-dell_TD11_PHIEU_DO_PI_THAY_DO.md`).
- Tổ chức buổi so mù theo `TD12` (`test_runs/liva-dell_TD12_SO_MU.md`).
- Vẽ atlas mắt và miệng cuối cho mặt 2.5D (nếu chọn hướng 2.5D ở **Câu 34**).
- Tải tệp gốc Tripo và ghi lại gói lúc sinh **trước 19/12/2026** (Tripo chỉ giữ kết quả 7 ngày kể từ ngày sinh `13/12`).
- Duyệt Bước 2 của `KA5` (hành vi hội thoại), trả lời hai `OWNER-GATE` của Case (AccuRIG 2, VRM Add-on) và chốt các câu **32–36**.

## Liên quan

- [Lộ trình chung](01-lo-trinh.md)
- [Đề xuất avatar: trang phục và lỗi hoạt ảnh](13-de-xuat-avatar-trang-phuc-va-loi-hoat-anh.md)
- [Kiến trúc giao diện liva-ui](../02-thanh-phan/08-liva-ui.md)
- [Mục lục và quy ước tài liệu](../README.md)
