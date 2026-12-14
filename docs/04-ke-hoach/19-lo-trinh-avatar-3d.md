---
title: "Lộ trình avatar 3D sống động: nghiên cứu, phép thử và kết quả đợt 13–14/12"
updated: 2026-12-14
commit: 686dfa42
status: living
---

# Lộ trình avatar 3D sống động (cập nhật chiều 14/12/2026)

Tài liệu này tổng hợp lộ trình hình ảnh và chuyển động 3D của Lyra trong repo: báo cáo nghiên cứu "Lyra sống động: nối dây trước, dựng lại sau", phép thử thân gốc và mặc đồ bằng Tripo, chuỗi thẻ "thay đồ không VRoid" (`TD1–TD12`), chuỗi thẻ `KA2–KA10`, kết quả đối chiếu tệp FBX gốc Tripo (`FBX-SOI`), bộ 33 clip `K217–K221` cùng các bản gộp chiều `14/12/2026` (`K222`, `K223`, `K224`, `KM3`). Đây là tài liệu kế hoạch và tổng hợp quyết định; mô tả hiện trạng mã đã xây nằm trong `docs/02-thanh-phan/`.

Nguyên tắc chung đang có hiệu lực:
- **Mô hình mặc định**: từ PR `#353` (`684437ae`, theo chốt `08:59 ICT 14/12/2026` của chủ dự án), mã trên `origin/main` (`564cc577`) đã đặt **`bellatrix-0.2.3-mieng-to15.vrm`** ("0.2.3 miệng to") làm mô hình mặc định cho bản thử nghiệm (lùi về `Liva.vrm` khi thiếu tệp). Các nhánh thay đồ (`TD8`, `KA2`, `KA10`) nằm hoàn toàn ngoài repo và không đổi mặc định.
- Mọi việc 3D phải đạt tiêu chí đẹp, tự nhiên và đóng bằng ảnh hoặc video trước/sau (`QD-3D-DEP-1312`).
- Không gọi Tripo, không tiêu tiền hay credit khi chưa hỏi chủ dự án (`QD-3D-XIN-1312`); không đưa lưới/ảnh sinh từ Tripo vào repo Git.

## 1. Nguồn tham chiếu

| Nguồn | Ở đâu | Ghi chú |
|---|---|---|
| Bản nháp gốc ngày 13/12 | Hub `artifacts/lo-trinh-3d/LO_TRINH_AVATAR_3D.md` | Ảnh chụp tối `13/12/2026` (`25bb1328`) trước khi chạy xong `KA2–KA10` và `K217–K221` |
| Báo cáo nghiên cứu "Lyra sống động: nối dây trước, dựng lại sau" | Hub `artifacts/lo-trinh-3d/bao-cao-nghien-cuu.md` | 12 mục, bảng ưu tiên 4 đợt, 10 quyết định, 64 liên kết ngoài đã kiểm |
| Tám ghi chú nghiên cứu (01–08) | Hub `artifacts/lo-trinh-3d/ghi-chu/` | 01–07 chuyên đề kỹ thuật; 08 nhật ký phép thử thân gốc 3D |
| Tệp Tripo gốc tải ngày `14/12/2026` (FBX không nén + GLB) | Hub `artifacts/than-goc/tripo-goc-1412/` *(chỉ lưu trên Hub, không đưa vào repo)* | 5 bản xuất FBX + 5 bản GLB cho các model đã có (A, B đầu trọc, tóc C, váy tách phần, váy tải lên 13/12); kèm `README.md` và SHA-256 |
| Kết quả phép thử thân gốc, thay đồ & soi FBX (`TD1–TD12`, `KA2`, `KA3`, `KA10`, `FBX-SOI`) | Hub `artifacts/than-goc/`, `artifacts/thay-do/<máy>/<thẻ>/` | Lưới, script Blender/Python tái tạo được, ảnh kiểm và `SHA256SUMS.txt` |
| Kết quả `KA4`, `KA6`, `KA7`, `KA8`, `KA9`, `KA10`, `FBX-SOI` và kế hoạch `KA5` | Hub `test_runs/` và `artifacts/lo-trinh-3d/{ka4,ka6}/` | Báo cáo từng máy kèm số đo PC, ảnh A/B, ảnh trước/sau và video sống 60 s |
| Bộ clip Lyra & bằng chứng sống (`K217`, `K218`, `K219`, `K221`) | `liva-ui/public/animations/lyra/`, Hub `artifacts/anim-v1/k219_k221_ui_proof/` | 33 tệp `.vrma`, ảnh & video đối chiếu trước/sau trên `0.2.3 miệng to` và `k184` |
| Bảng quyết định & câu hỏi 3D | `DECISIONS.md` (`QD-UY-QUYEN-3D-1412`), `test_runs/pool_2026-12-14_3d.md` | Các câu **32–36**, `KA5` bước 2 và `TD7` đã chốt theo `QD-UY-QUYEN-3D-1412` thành thẻ `KA11`–`KA16`, `K241` |

## 2. Hiện trạng mã nguồn (`origin/main` @ `7c888819`, 14/12 18:15 ICT)

| Phần | Trạng thái | Nguồn / Commit |
|---|---|---|
| Hình mặc định trong mã | **`bellatrix-0.2.3-mieng-to15.vrm`** (đã gộp theo chốt `08:59 ICT 14/12`), lùi về `Liva.vrm` khi thiếu tệp; bộ cài thử Windows đã dựng lại ở `564cc577` trên Hub (`artifacts/ban-thu-nghiem-1312/`, E2E GGUF `10/10` đạt) | PR #353 (`684437ae`, `liva-ui/src/utils/avatarDefaultModel.ts`) |
| Đèn & hậu kỳ | Đèn PBR cho Bellatrix (#327); khử răng cưa FXAA hậu kỳ tuỳ chọn (#344); mipmap trilinear và lọc dị hướng `Pi = 4×` / `Desktop = 8×` (#351); bảng màu trạng thái nguồn duy nhất `packages/liva-common/status-colors.json` (#365 `K223`); **đèn viền và đèn phụ đổi màu theo trạng thái cho bản máy bàn sau cờ tắt mặc định** (`liva-ui/src/utils/avatarStateLighting.ts#createDesktopStateLightController`, auto-degrade FPS, fail-closed Pi, #378 `KM3`) | PR #327, #332, #344, #351 (`ba0f04f0`), #365 (`da756477`), #378 (`107d32d1`) |
| Lõi hoạt ảnh, biểu cảm & lớp sống | Đủ 50 xương gồm ngón/cổ/đầu (#327); tay nghỉ tự nhiên và chuyển clip mềm `smootherstep` C² `0,6 s` (#345 `K203+K210`); bộ trộn kênh biểu cảm, `lookAt` từ clip và chớp mắt mở lại (#347 `K212`); gật/lắc đầu (#343 `K206`); lớp thở bổ trợ 4 pha, 6 tư thế đứng rời rạc và lịch 8 fidget không lặp (#352 `KA6`); sửa 4 lỗi khẩu hình theo âm vị (#363 `K222`, vẫn giữ mặc định `rms`) | PR #327, #343, #345, #347, #352 (`98143030`), #363 (`254e01f7`) |
| Bộ clip sống động Lyra (`liva-ui`) | **Đủ 33 clip VRMA đã gộp vào `main`**: 20 clip đầu `K217` (#349 `64e01f4c`) + 8 clip trạng thái `K219` và 5 clip di chuyển `K221` (#354 `3fac4e67`, `0` trỏ `mixamo/*.fbx`, giữ nguyên tệp cũ trên đĩa, thêm kênh `setSpeaking`) | PR #349 (`64e01f4c`), PR #354 (`3fac4e67`) |
| Kiểm thử E2E UI cốc headless & tờ ảnh chuẩn | Kịch bản `scripts/e2e-ban-thu-ui.mjs` đo `FPS_METRICS` và cổng mắt mở lại sau chớp (`BlinkReopenTracker`) trên `cup.html?mock=1` (#350); công cụ chụp tờ ảnh chuẩn 4 góc/biểu cảm/FPS `scripts/avatar-standard-sheet.mjs` (`npm run avatar:sheet`, #366 `K224`) | PR #350 (`7b91814e`), PR #366 (`edd8a61b`) |
| Mặt 2.5D & tài sản giấy phép | Tiện ích mặt 2.5D `liva-ui/src/utils/avatarFace25d.ts` đã gộp (#341 `TD4`, chưa nối vào worker — Bellatrix chạy như cũ); bản giữ chỗ CC0 Quaternius (#340 `TD3`); `LICENSE-ASSETS.md` và `CREDITS.md` đã gộp (#342 `TD6`) | PR #340, #341, #342 (`c9aec765`) |
| PR của lead còn mở liên quan | #264–#271, #274, #275: đã mở ngoại lệ hẹp cho đúng 10 PR này theo `QD-UY-QUYEN-3D-1412` mục 1 (Đợt 1 Case gộp thẳng `#274 → #266 → #275`; Đợt 2–3 Dell mở PR thay thế ở `KA11`) | `QD-UY-QUYEN-3D-1412` mục 1, `K233`, `KA11` |
| Số đo trên Pi 5 | Chưa có số đo mới cho Bellatrix `k184`/`0.2.3-to15` hay bản thay đồ `TD8`/`KA2`/`KA10`. Điểm đo cũ duy nhất: Lyra 0.3.1, trung vị 46 FPS ở trần 60, tỉ lệ dựng 0,75, không khử răng cưa. Phiếu đo đầy đủ đã sẵn sàng (`KA8`) chờ chủ dự án bật Pi | Báo cáo nghiên cứu; `test_runs/liva-dell_TD11_PHIEU_DO_PI_THAY_DO.md` |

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

Theo `QD-UY-QUYEN-3D-1412` mục 7 (`TD7`a), hai `OWNER-GATE` (cài/đăng nhập AccuRIG 2 và VRM Add-on for Blender) đã được đóng: giữ bộ script Blender/Python thuần (Rigify + xuất khối JSON `VRMC_vrm`) đã chạy ổn ở `TD7` và `K208`.

### 3.3 Soát thẩm mỹ, ghép `KA10` và đối chiếu FBX gốc `FBX-SOI` (14/12)

Soát mắt tối `13/12` phát hiện hai lỗi thẩm mỹ chưa đạt `QD-3D-DEP-1312` trên bản `TD8`/`TD5`; cả hai đã được sửa độc lập ở `KA2` / `KA3` rồi ghép hoàn chỉnh ở `KA10`, đồng thời kiểm chứng tệp FBX gốc Tripo mới tải ngày `14/12`:

- **Cổ áo vỡ, thủng ngực, vệt dây xám vai trái và ngực ám xám kim loại trên `TD8` → đã sửa xong ở `KA2` (Case):**
  - Chẩn đoán 4 nguyên nhân gốc (giảm lưới quá mạnh `-91,5%` lên mép cắt răng cưa của `tripo_part_2`, thân ngực nhô `+19,1 mm` vượt `Mask_Under_Dress`, mảng da vai thừa và vết vẽ dây áo trên texture thân, kênh `_rm` kim loại `24,9% > 0,3` dưới đèn PBR `#327`).
  - Bản sửa `lyra-thay-do-ka2-1k-pi.vrm` (`2,67 MB`) và `lyra-thay-do-ka2-2k.vrm` (`3,70 MB`) tại `artifacts/thay-do/case/ka2/`: **`50 291` tam giác** (`≤ 55 000`), **`4` vật liệu / `4` draw calls** (`0` `BLEND`), **`49,33 MB` VRAM mipmap** (1K-Pi), **`0,0%` pixel kim loại `> 0,3`**, `10/10` tư thế sạch trên `@pixiv/three-vrm@3.5.2`, kiểm cận `0°` và `±28°` không còn vỡ cổ áo, không thủng ngực, không hở nách, không vệt dây vai.
- **Khung chữ nhật sáng quanh mắt trên mặt 2.5D `TD5` → đã sửa xong ở `KA3` (Mac):**
  - Xử lý 3 nguyên nhân gốc (khớp gradient da mặt theo từng đỉnh bằng `COLOR_0`, truyền trực tiếp pháp tuyến đỉnh nội suy từ `Lyra_Body`, feather cosine `COLOR_0.a` và vát độ nhô vành ngoài `+1,15 → +0,30 mm`, giữ nguyên 100% atlas placeholder `TD9`).
  - Bản sửa `artifacts/thay-do/mac/ka3/lyra-ka3-mat-25d.vrm` (`4,21 MB`): sạch hoàn toàn mép mảng mắt ở `0°` và `±25°` dưới đèn PBR `#327` cho cả chế độ `BLEND` thuần lẫn `TD4 alphaTest = 0,5` (bước nhảy má giảm `8,12 → 2,06` RGB), đủ 16 biểu cảm `textureTransformBind`, 240 khung chớp mắt PASS, `0` lỗi WebGL.
- **Ghép bản sạch cổ áo `KA2` + mặt 2.5D không viền `KA3` → đã xong ở `KA10` (Mac, chờ Case verify chéo):**
  - Ghép thuần nhị phân GLB/VRM 1.0 (`artifacts/thay-do/mac/ka10/`, `SHA256SUMS.txt` chuẩn LF, ngoài repo, không đổi mặc định), kèm chuyển phẳng `1 426` đỉnh hốc mắt từ `KA3` theo khớp UV tuyệt đối (`0,0`) để loại sạch cụm lông mi điêu khắc 3D `+4,744 mm` của `KA2` xuyên qua mống mắt mà giữ nguyên 100% cổ/vai/váy `KA2`.
  - Bản **`lyra-thay-do-ka10-2k.vrm`** (`4,29 MB`, `53 411` tris `≤ 55 000`, `196,33 MB` VRAM mip) và **`lyra-thay-do-ka10-1k-pi.vrm`** (`3,09 MB`, `53 411` tris, **`52,33 MB` VRAM mip `≤ 60 MB`**), `0,0%` pixel `metalness > 0,3`, `54/54` xương, `11` lò xo / `13` joint (`158,02 mm` khi xoay nhanh), `TD4 Face25dController (alphaTest = 0,5)` chạy đủ 16 biểu cảm + `240f` blink soak PASS + `ClampToEdge` UV lookAt, `10/10` tư thế (`lyra_wave_hello.vrma`) và `0` lỗi WebGL. Ảnh trước/sau ở khung cận mặt `TD11` và cận vai/bán thân `KA4` dưới đèn `#327` sạch `0` viền mắt, `0` cổ vỡ, `0` lỗ ngực, `0` vệt dây xám.
  - Theo `QD-UY-QUYEN-3D-1412` mục 3 (**Câu 34a**), nhánh thay đồ đi tiếp trên `KA10` với atlas mắt/miệng mới do Mac vẽ ở **`KA14`**, trong khi `bellatrix-0.2.3-mieng-to15.vrm` giữ mặc định PC/bản thử tới mốc `10/01/2027` (`TD12`).
- **Lưu trữ bản xuất Tripo gốc không nén (`14/12/2026`) và kiểm chứng `FBX-SOI` (Mac):**
  - Ngày `14/12/2026`, phiên Claude Code trên Mac đã tải đủ 5 bản xuất FBX lưới không nén (kèm `.fbm/` texture `4096×4096` gốc) và 5 bản GLB cho các model đã có lên Hub tại **`artifacts/than-goc/tripo-goc-1412/`** (chỉ lưu trên Hub, không chép vào repo Git; không gọi tạo model mới hay `texture_upscale`).
  - Đối chiếu định lượng + render `#327` (`FBX-SOI`, báo cáo `test_runs/liva-mac_FBX_SOI_1412.md`, bằng chứng `artifacts/thay-do/mac/fbx-soi/`) giữa FBX mới và GLB cũ của Thân B (`TD1`), Tóc C (`TD2`) và Váy 19 phần (`TD2`): toàn bộ texture `4096×4096` (`basecolor`, `normal`, `rm`) và váy `part_0` **trùng khớp SHA-256 từng byte (`MAE = 0,0`)**; sai lệch vị trí đỉnh tối đa ở thang cao `1,60 m` chỉ **`0,04883 mm`** (`9–14×` nhỏ hơn bước giảm lưới `TD1`/`TD2`) và `0,00541 mm` trên váy; `KHR_mesh_quantization` chỉ nén pháp tuyến `INT8` (lệch góc mặt trung bình `0,0066°`, tối đa `0,322°`); UV duy nhất trùng 100%; biên cổ áo `part_0` sau hàn trùng tuyệt đối (`409` cạnh biên, `234` góc `> 30°`); ảnh đối chiếu phóng đại `Diff 10×` đạt `MAE 0,03–0,21 / 255`, `PSNR 46,5–54,7 dB`. **Kết luận:** không có khác biệt thấy được bằng mắt ở cận mặt → dừng, **không cần làm lại `TD1`/`TD2` hay ghép lại `TD8`/`KA2`/`KA10`**.

## 4. Lộ trình bốn đợt: đối chiếu trạng thái ngày 14/12/2026

Các đợt 2 và 3 bám tên xương và tên biểu cảm chuẩn VRM 1.0 nên chạy chung trên cả Bellatrix (`k184` / `0.2.3 miệng to`) lẫn bản thay đồ (`TD8`/`KA2`/`KA10`). Từ `19:25 ICT 14/12/2026`, `QD-UY-QUYEN-3D-1412` đã chốt bảy mục 3D (các câu 32–36, `KA5` bước 2 và `TD7`) thành chuỗi thẻ **`KA11`–`KA16`** và **`K241`** (`test_runs/pool_2026-12-14_3d.md`).

| Đợt | Việc (theo báo cáo nghiên cứu) | Trạng thái 14/12 sau `QD-UY-QUYEN-3D-1412` | Thẻ / PR / Quyết định |
|---|---|---|---|
| 1. Gộp cái đã có | Sửa nhiễu rung đầu (`#274`), đèn trung tính MToon (`#266`), tài liệu (`#275`) và 7 PR lead/claude khác (`#264`, `#265`, `#267`, `#268`, `#269`, `#270`, `#271`) | **Câu 32 đã chốt (a) theo `K233`, chia 3 đợt:** Đợt 1 Case gộp thẳng đúng SHA đã `VERIFIED` (`#274` → `#266` → `#275`); Đợt 2–3 Dell mở PR thay thế từng PR trên nhánh `liva-dell/ka11-<số>` (`#271` → `#270` → `#268` → `#269` → `#267` → `#264` → `#265`, không đẩy lên nhánh lead, giữ `CUP_PI_MAX_FPS` và nhịp eco như `main` ở `#265`) | **`QD-UY-QUYEN-3D-1412` mục 1**, `K233`, **`KA11`** (Dell) |
| 1 | Phần app cho Bellatrix | **Xong** | PR #327 (đã gộp) |
| 2. Đổi tham số và đo | Một buổi đo trên Pi 5 theo từng biến | Phiếu đo đã bổ sung đủ hàng (**`KA8` xong**, gồm `webglreport`, AA, tỉ lệ dựng, khung bán thân, 4 model); vẫn chờ chủ dự án bật Pi (`ASSIGN PI-ON`) | `KA8` (**Xong**); `K232` chờ chủ dự án bật Pi |
| 2 | Khung bán thân, góc nhìn hẹp, đèn viền, tín hiệu tiếp đất & khung thích ứng | **Câu 33 đã chốt:** hồ sơ PC của trang cốc mặc định bán thân (đầu–hông), FOV `22°`, đèn viền lạnh mức vừa (nếu ảnh trước/sau đẹp hơn `#327`), cộng **khung thích ứng** lùi mượt (`smootherstep`, trở về sau ~`0,6 s`) ra toàn thân khi chạy clip di chuyển (`lyra_walk`, `lyra_run`, `lyra_jump_small`, `lyra_come_closer`, `lyra_step_back`) hoặc nhấc/thả, chạy đúng cả khi bật lẫn tắt thị sai (`KD16`). Hồ sơ Pi giữ toàn thân tới khi `K232` đo đạt mục tiêu FPS (đổi bằng một hằng số) | `KA4` (**Xong**); **`QD-UY-QUYEN-3D-1412` mục 2**, **`KA12`** (Dell) |
| 2 | Mipmap, lọc dị hướng cho Pi/Desktop; khảo sát KTX2 | **Xong** (`Pi = 4×`, `Desktop = 8×`, `0 MB` VRAM tăng thêm; KTX2 chỉ khảo sát, **chưa bật** do CSP Desktop & chưa đo ASTC/ETC2 trên Pi 5) | `KA7` — PR #351 (**Đã gộp** `ba0f04f0`) |
| 2 | Khử răng cưa, tỉ lệ dựng | Đã có tuỳ chọn (`#332`, FXAA `#344`); đưa vào ma trận đo Pi của `KA8` | PR #332, #344; đo thật ở `K232` |
| 2 | Chớp có ngữ cảnh, cảm xúc có bao hình | Đã vào `#347` (`K212`); kiểm tự động mắt mở lại trong `K218` (`#350`) | PR #347, #350 (**Đã gộp**) |
| 2 | Lò xo chạy bước cố định 1/60 giây | Đã kiểm chứng trên `bellatrix-0.2.3-vatly.vrm` (`K211-fixed-step`, `0,00 mm`) | `K211` (**Xong**) |
| 3. Hành vi bám hội thoại | Ánh nhìn theo lượt lời, hành vi người nghe, che độ trễ (tư thế nghĩ `2,0 s`) | **Đã duyệt Bước 2 phương án (a):** Dell viết mã `ConversationalBehaviorController` theo thông số mục 2.2 của `test_runs/liva-dell_KA5_KE_HOACH.md`, ngưỡng `2,0 s` kích clip nghĩ, Mac kiểm chéo (câu đệm bằng tiếng thuộc lõi, để sau; thị sai tách riêng) | `KA5` Bước 1 (**Xong**); **`QD-UY-QUYEN-3D-1412` mục 6**, **`K241`** (Dell) |
| 3 | Nối thị sai theo vị trí người xem vào trang cốc | Đã tách riêng khỏi `KA5`: Dell đã nối `liva-ui/src/cup/cupOffAxisParallax.ts` vào `CupApp.vue` sau cờ mặc định TẮT (`DEFAULT_CUP_PARALLAX_ENABLED = false`), fail-closed khi thiếu quyền/ngủ/đóng nắp che, giữ `dist/cup.html` sạch 0 `vendor-three` (PR `#389`, Mac đã kiểm `KM16` `VERIFIED`) | **`KD16`** (Dell, PR #389) + **`KM16`** (Mac `VERIFIED`) |
| 3 | Lớp thở cộng thêm, đổi tư thế rời rạc, cử động vặt không lặp | **Xong** (`avatarIdleLifeLayer.ts`, 4 pha thở, 6 tư thế, 8 fidget chống lặp cửa sổ 3, video 60 s `Δpx +40%`, chớp `24/24`) | `KA6` — PR #352 (**Đã gộp** `98143030`) |
| 3 | Khẩu hình theo âm vị | **Câu 36 đã chốt đích `phoneme` mặc định** (tờ `KM4` cho thấy `rms` mở miệng quá cỡ tràn cằm trên `to15`). Mac vá 3 chỗ ở **`KA13`** (mốc dấu phẩy/nghỉ trong `viseme.rs`, sàn `+0,25` chỉ khi có năng lượng âm thanh, trần tổng trọng số miệng tránh tràn cằm; thử đường `w_ceil` của Piper nếu làm được). Đạt ngưỡng (`p95 ≤ 80 ms`, max `≤ 120 ms`, `/m, b, p/ = 0,00`, `≥ 95%` im lặng `< 0,05`, không tràn cằm) thì đổi mặc định `LIVA_LIPSYNC` sang `phoneme` trong cùng PR, giữ `rms` làm lựa chọn tắt | `KA9`, `K222` (#363 **Đã gộp**), `KM4` (**Xong**); **`QD-UY-QUYEN-3D-1412` mục 5**, **`KA13`** (Mac) |
| 4. Tài sản & clip | Miệng, tay Bellatrix; clip Lyra; soát giấy phép | Mặc định bản thử **`bellatrix-0.2.3-mieng-to15.vrm`** đã gộp (#353 `684437ae`) và giữ mặc định PC/bản thử tới mốc `10/01/2027`; **đủ 33 clip VRMA Lyra** (`K217` #349 + `K219`/`K221` #354 `3fac4e67`) và giấy phép `TD6` (#342) đã gộp; gỡ 6 FBX Mixamo ở `#269` đi vào Đợt 2–3 của **`KA11`** | #342, #349, #353, #354 (**Đã gộp**); **`KA11`** (`#269`) |
| 4 | Thân gốc, mặt 2.5D & tủ đồ (`PA1`, 0 credit) | **Câu 34 chốt (a) & Câu 35 chốt PA1, `TD7` giữ script Blender/Python thuần:** giữ `bellatrix-0.2.3-mieng-to15.vrm` làm mặc định tới `10/01/2027` (`TD12`); nhánh thay đồ đi tiếp trên `KA10` (1K-Pi cho Pi). Mac thực hiện **`KA14`** (vẽ atlas mắt/miệng cuối nét anime sạch, tô bóng hợp đầu bán thực `KA10`, đúng khuôn `TD9` đủ 16 biểu cảm, xuất `artifacts/thay-do/mac/ka14/`, không vào repo) và **`KA15`** (từ `KA10` bỏ lớp váy + `Mask_Under_Dress` thành Bộ 1 thân gốc áo hai dây/quần đùi, ghi `artifacts/thay-do/mac/ka15/tu-do.json` cho 2 bộ, 0 credit). Không làm PA2, không VRoid; chưa làm UI đổi đồ trong app khi `CD-10` chưa xác nhận gói Tripo | `KA2`, `KA3`, `KA10`, `FBX-SOI` (**Xong**); **`QD-UY-QUYEN-3D-1412` mục 3–4 & 7**, **`KA14`** + **`KA15`** (Mac); mốc `10/01/2027` |
| 4 | Hậu kỳ cho máy bàn, đèn đổi theo trạng thái | **Đã gộp phần đèn viền và đèn phụ đổi màu theo trạng thái cho bản máy bàn (`KM3`, PR #378 `107d32d1`)**: dùng bảng màu nguồn duy nhất `packages/liva-common/status-colors.json` (`K223` `#365`), cờ **TẮT mặc định** (`liva-ui/src/utils/avatarStateLighting.ts#resolveDesktopStateLightingEnabled`), tự hạ mức khi khung chậm (`33,33 ms` duy trì `3 s`), fail-closed trên hồ sơ Pi (`0` tăng tải Pi, `dist/cup.html` giữ 0 `vendor-three`), ảnh trước/sau `QD-3D-DEP-1312` tại `artifacts/lo-trinh-3d/km3/`; phần hậu kỳ nâng cao khác cho máy bàn giữ ưu tiên thấp | `KM3` — PR #378 (**Đã gộp** `107d32d1`) |

Mốc quyết định nhánh thay đồ giữ nguyên: **10/01/2027** chủ dự án chốt dựa trên 10 tư thế, số đo thật trên Pi 5 (`KA8`) và so mù (`TD12`); nếu thua so mù hai lần thì Bellatrix giữ mặc định, bản thay đồ chỉ chạy trên PC.

## 5. Tổng hợp kết quả chuỗi thẻ `KA2–KA10`, `FBX-SOI` và bộ clip `K217–K221`

Các thẻ trong bảng dưới không gọi tạo mới Tripo hay tiêu credit (riêng `artifacts/than-goc/tripo-goc-1412/` chỉ xuất lại 5 model đã có theo lệnh chủ dự án ngày `14/12`).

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
| **KA10** `GHEP-KA2-KA3` | Mac | **XONG** (chờ Case verify chéo) | Ghép `KA2` (cổ/vai sạch) + `KA3` (mặt 2.5D không viền) + phẳng `1 426` đỉnh hốc mắt theo UV `0,0`: `53 411` tris (`≤ 55 000`), `1K-Pi 52,33 MB` VRAM mip (`≤ 60 MB`), `0,0%` kim loại `> 0,3`, `54/54` xương, `11` lò xo / `13` joint (`158,02 mm`), `TD4` `240f` blink soak PASS + `ClampToEdge` lookAt, `10/10` tư thế (`lyra_wave_hello.vrma`), `0` lỗi WebGL; ảnh TD11 + KA4 sạch `0` viền mắt/cổ vỡ/lỗ ngực/dải xám — `artifacts/thay-do/mac/ka10/`, `test_runs/liva-mac_KA10_report.md` |
| **FBX-SOI** `SO-FBX-TRIPO-VS-GLB` | Mac | **XONG** (dừng, 0 làm lại TD1/TD2) | Đối chiếu `artifacts/than-goc/tripo-goc-1412/` FBX mới vs GLB cũ (Thân B, Tóc C, Váy 19 phần): texture `4K` trùng SHA-256 100%; lệch đỉnh tối đa `0,04883 mm` (thang `1,60 m`); lệch pháp tuyến mặt TB `0,0066°`; biên cổ áo `part_0` sau hàn trùng tuyệt đối (`409` cạnh, `234` góc `> 30°`); ảnh `#327` + `Diff 10×` (`MAE 0,03–0,21/255`, `PSNR 46,5–54,7 dB`) không khác biệt bằng mắt — `artifacts/thay-do/mac/fbx-soi/`, `test_runs/liva-mac_FBX_SOI_1412.md` |
| **K217** `NAP-20-CLIP-LYRA` | Dell | **ĐÃ GỘP (`#349` → `64e01f4c`)** | Nạp 20 clip sống động VRMA đầu tiên vào `liva-ui/public/animations/lyra/`, thay `wave` và `thinking` Mixamo, nối cảm xúc/ý định — `test_runs/liva-dell_K217_report.md` |
| **K218** `E2E-BAN-THU-UI` | Dell | **ĐÃ GỘP (`#350` → `7b91814e`)** | Kịch bản E2E headless `scripts/e2e-ban-thu-ui.mjs` đo FPS và cổng mắt mở lại sau chớp (`BlinkReopenTracker`) — `test_runs/liva-dell_K218_report.md` |
| **K219 + K221** `NAP-13-CLIP-LYRA` | Mac *(tạo K219 & nạp UI)* + Case *(tạo K221)* | **ĐÃ GỘP (`#354` → `3fac4e67`)** | Nạp 8 clip trạng thái `K219` (`idle_breathe`, `talk_idle` 0 viseme miệng, `listen_nod`, `surprised_react`, `laugh`, `sad_comfort`, `sleep_in`, `wake_up`) và 5 clip di chuyển `K221` (`walk`, `run`, `jump`, `come_closer`, `step_back`) vào `liva-ui` (tổng 33 VRMA, `0` trỏ `mixamo/*.fbx`, giữ nguyên tệp cũ); thêm kênh `setSpeaking`; `169/169` Vitest (`1 351` ca), ảnh & video sống trên `bellatrix-0.2.3-mieng-to15.vrm` (`37` clip, `0` lỗi, mắt mở lại `16/16`) — `artifacts/anim-v1/k219_k221_ui_proof/`, `test_runs/liva-mac_K219_K221_report.md` |

## 6. Quyết định 3D theo `QD-UY-QUYEN-3D-1412` và phần còn chờ chủ dự án

Mười quyết định của báo cáo nghiên cứu, cập nhật sau khi chủ dự án uỷ quyền chốt các câu 32–36 và hai mục `KA5` bước 2 / `TD7` tại **`QD-UY-QUYEN-3D-1412`** (`14/12/2026 ~19:25 ICT`):

| # báo cáo | Quyết định | Trạng thái sau `QD-UY-QUYEN-3D-1412` |
|---|---|---|
| 1 | Vai trò của thân gốc so với Bellatrix | **Đã chốt (Câu 34a):** giữ **`bellatrix-0.2.3-mieng-to15.vrm`** mặc định PC và bản thử tới mốc `10/01/2027` (so mù `TD12`); nhánh thay đồ đi tiếp trên `KA10` (1K-Pi cho Pi) |
| 2 | Có làm bước cử động không, trần credit | Phần không tốn credit đã chạy và tiếp tục qua `KA14`–`KA15` (0 credit). Mọi bộ đồ cần sinh lưới mới và trần credit vẫn **chờ chủ dự án** |
| 3 | Thứ tự gộp PR hình ảnh, cấu hình Pi chuẩn | **Đã chốt (Câu 32a):** 10 PR lead/claude (`#264`–`#271`, `#274`, `#275`) đi theo lộ trình 3 đợt của `K233` — Đợt 1 Case gộp thẳng `#274 → #266 → #275` ở SHA `VERIFIED`, Đợt 2–3 Dell mở PR thay thế ở **`KA11`**. Cấu hình Pi chuẩn vẫn chọn sau buổi đo `K232` (`KA8`) |
| 4 | Khung hình trên cốc | **Đã chốt (Câu 33):** bán thân (đầu–hông), FOV `22°`, đèn viền lạnh mức vừa và khung thích ứng lùi mượt ra toàn thân khi phát clip di chuyển hoặc nhấc/thả — áp ngay cho hồ sơ PC ở **`KA12`** (Dell); hồ sơ Pi giữ toàn thân tới khi `K232` đo đạt mục tiêu FPS |
| 5 | Chất liệu da, mức cách điệu | Câu 14 đã chọn PBR; `TD8`/`KA2`/`KA10` cũng PBR (`0,0%` kim loại). Chỉ mở lại nếu so mù thua |
| 6 | Nguồn khuôn mặt cho thân gốc | **Đã chốt (Câu 34a):** mặt 2.5D trên `KA10` thay atlas giữ chỗ `TD9` bằng atlas mắt/miệng mới do Mac vẽ ở **`KA14`** (`artifacts/thay-do/mac/ka14/`, không vào repo); VRoid vẫn dừng, không thuê nghệ sĩ ngoài |
| 7 | Bàn tay và đồ nền | **Đã chốt (`TD7`a):** giữ bộ script Blender/Python thuần đã chạy ở `TD7` và `K208`, đóng hai `OWNER-GATE` (AccuRIG 2, VRM Add-on); đồ nền thân B dùng lại làm Bộ 1 ở **`KA15`** |
| 8 | Kiến trúc thay đồ, quy mô tủ đồ | **Đã chốt (Câu 35 — PA1):** gộp sẵn mỗi bộ một tệp VRM, tủ đồ bước đầu 2 bộ không tốn credit — Bộ 1 thân gốc (áo hai dây, quần đùi) + tóc + mặt 2.5D (**`KA15`**, `artifacts/thay-do/mac/ka15/tu-do.json`), Bộ 2 váy trắng `KA10`. Không làm PA2; chưa làm giao diện đổi đồ trong app khi `CD-10` chưa xác nhận gói Tripo |
| 9 | Nguồn clip, giấy phép | Đã chốt `13/12 14:54`; `TD6` (#342), `K217` (#349) và `K219`/`K221` (#354) đã gộp đủ 33 clip VRMA nội bộ Lyra; việc gỡ 6 FBX Mixamo ở `#269` đi vào Đợt 2–3 của **`KA11`** |
| 10 | Đường nhép môi mặc định | **Đã chốt (Câu 36):** đích là `phoneme` mặc định; **`KA13`** (Mac) vá 3 lỗi từ `KM4` rồi đổi mặc định `LIVA_LIPSYNC` sang `phoneme` trong cùng PR khi đạt ngưỡng (`p95 ≤ 80 ms`, max `≤ 120 ms`, `/m, b, p/ = 0,00`, `≥ 95%` im lặng `< 0,05`, không tràn cằm), giữ `rms` làm lựa chọn tắt |

Ngoài 10 mục trên, `QD-UY-QUYEN-3D-1412` mục 6 cũng đã duyệt phương án **(a)** cho Bước 2 của `KA5` (**`K241`**, Dell viết mã, Mac kiểm, ngưỡng `2,0 s` kích clip nghĩ; thị sai đã tách sang **`KD16`** PR `#389`). Phạm vi uỷ quyền **không** bao gồm tiền/credit, bật Pi (`ASSIGN PI-ON`), so mù `TD12`, xác nhận gói Tripo `CD-10`, hay các mục ngoài 3D tại `CHO_CHU_DU_AN.md`.

## 7. Không làm lúc này

Theo báo cáo nghiên cứu và các quyết định đang có hiệu lực:

- Chuyển sang WebGPU.
- Viền nét, bóng đổ thật, xoá phông trên Pi.
- Bật KTX2 trước khi buổi đo `KA8` xác nhận ASTC/ETC2 trên Pi 5 và chốt chính sách CSP Desktop (`KA7`).
- Viết mã thay đồ lúc chạy (phương án PA2) trước khi chứng minh độ khớp bằng các bộ đồ gộp sẵn.
- Mô hình máy học sinh cử chỉ thời gian thực; đủ 52 hình biến dạng kiểu ARKit.
- Dùng VRoid cho nhánh thay đồ.
- Đưa lưới hay ảnh sinh từ Tripo vào repo khi chủ dự án chưa xác nhận gói Tripo lúc sinh.
- Gọi Tripo (kể cả xuất, `texture_upscale`, tải lên) hay tiêu credit khi chưa hỏi chủ dự án; xoá tệp hiện có trong repo (chỉ chuyển/đánh dấu).

## 8. Chưa biết, cần đo

- Mọi số đo thật trên **Raspberry Pi 5** với màn DFR1262 trong vỏ: tốc độ khung của Bellatrix (`k184`, `0.2.3 miệng to`, bản `-pi`), `KA2`/`TD8` bản 1K và `KA10 1K-Pi` (`52,33 MB` VRAM mip); chi phí khử răng cưa (`off`/`msaa`/`fxaa`) và khung bán thân `KA4`; Chromium trên Pi có phơi `WEBGL_compressed_texture_astc` / `WEBGL_compressed_texture_etc` và `EXT_texture_filter_anisotropic` phần cứng không (`KA8`).
- Độ trễ lệch tiếng–hình thực tế của loa ALSA/Bluetooth trên Pi khi bật đường khẩu hình âm vị (`KA9`).
- Cảm nhận thật của người xem qua quy trình so mù (`TD12`).
- Điều khoản Tripo nguyên văn cho gói đã dùng và số credit thật đã tiêu.

## 9. Việc chỉ chủ dự án làm được

Sau `QD-UY-QUYEN-3D-1412` (đã uỷ quyền chốt các câu 32–36, duyệt `K241`, đóng hai `OWNER-GATE` AccuRIG 2 / VRM Add-on, và giao vẽ atlas mặt 2.5D cho thẻ `KA14`), các việc còn lại **chỉ chủ dự án mới làm được** gồm:

- Bật Pi 5 (`ASSIGN PI-ON`) và chạy buổi đo `K232` theo phiếu `TD11` đã bổ sung ở `KA8` (`test_runs/liva-dell_TD11_PHIEU_DO_PI_THAY_DO.md`).
- Tổ chức buổi so mù theo `TD12` (`test_runs/liva-dell_TD12_SO_MU.md`) và chốt mốc `10/01/2027` giữa Bellatrix và nhánh thay đồ `KA10`/`KA14`.
- Xác nhận gói Tripo lúc sinh (`CD-10`), xem số credit thật trên trang lịch sử Tripo, đặt trần credit nếu muốn sinh bộ đồ mới, và quyết định mọi khoản chi tiền/credit hoặc `texture_upscale` *(riêng 5 bản xuất FBX + 5 bản GLB gốc đã tải lưu trên Hub tại `artifacts/than-goc/tripo-goc-1412/` ngày `14/12/2026`, không nằm trong repo)*.
- Đóng tay các PR `lead/…`/`claude/…` nào trong nhóm 10 PR của Câu 32 không tự chuyển trạng thái `Merged` sau khi PR thay thế ở `KA11` đã gộp (agent vẫn không chạy `gh pr close`).

## Liên quan

- [Lộ trình chung](01-lo-trinh.md)
- [Đề xuất avatar: trang phục và lỗi hoạt ảnh](13-de-xuat-avatar-trang-phuc-va-loi-hoat-anh.md)
- [Kiến trúc giao diện liva-ui](../02-thanh-phan/08-liva-ui.md)
- [Mục lục và quy ước tài liệu](../README.md)
