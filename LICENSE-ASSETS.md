# LICENSE-ASSETS — Giấy phép Tài sản 3D & Avatar của LIVA (Lyra)

> **Trạng thái:** Bản hoàn thiện cho đợt rà soát tài sản 3D (chờ chủ dự án chốt bước **B0** — xác nhận gói Tripo tại thời điểm sinh từng tệp nguồn).
> **Quan hệ với `LICENSE` gốc của kho mã:** Mã nguồn và tài liệu gốc của dự án LIVA (Lyra) áp dụng giấy phép kép **`MIT OR Apache-2.0`** (xem `LICENSE`, `LICENSE-MIT`, `LICENSE-APACHE`). Theo mục *Exceptions / Third-Party Models and Assets (Ngoại lệ)* trong `LICENSE`, **các mô hình 3D, texture, avatar và tài sản nghệ thuật dưới đây KHÔNG thuộc giấy phép mã nguồn `MIT OR Apache-2.0`**, trừ những mục ghi rõ là tài sản nguyên gốc do dự án tự tạo.
> **Lưu ý:** Tài liệu này phục vụ quản trị dự án, không phải ý kiến tư vấn pháp lý. Chủ dự án cần rà soát các mục đánh dấu `[CHỜ B0]` và `[CHƯA XÁC MINH NGUYÊN VĂN]` trước khi công khai kho mã hoặc phát hành thương mại.

---

## 1. Quy tắc ranh giới kho mã (Bắt buộc)

1. **Không đưa tài sản Tripo vào Git trước khi xong B0:** Toàn bộ lưới, texture và tệp trung gian xuất phát từ Tripo AI (thân trọc, tóc rời, váy rời, Bellatrix và các bản giảm lưới/chỉnh sửa từ chúng) phải nằm ngoài kho Git (`assets/private/` hoặc kho lưu trữ ngoài băng) cho tới khi chủ dự án xác nhận gói sinh ở Mục 2 và giữ lại đúng một nhánh áp dụng.
2. **Tuyệt đối không đưa tài sản BOOTH / VN3 vào Git hoặc bộ cài phát hành:** Mọi thân avatar, trang phục hoặc texture mua/tải từ BOOTH (hoặc nguồn dùng VN3 License cấm phân phối lại) chỉ được lưu cục bộ trong `assets/private/` (đã chặn bởi `.gitignore`).
3. **Không đưa mô hình thiếu giấy phép CC0 hoặc có rig Mixamo vào Git:** Không sử dụng `PolygonalMind/100Avatars` (thực tế dùng `CC-BY-4.0` tại `CCLicense.md`, không phải CC0, và có thành phần gắn rig Mixamo).
4. **Không tự động phân phối tệp `.vrm` trong Git:** Quy tắc `*.vrm` trong `.gitignore` giữ các tệp avatar nhị phân ngoài cây Git; mọi tệp `.vrm` phát hành ngoài băng phải tuân thủ đúng bảng trường `VRMC_vrm.meta` ở Mục 6.

---

## 2. Tài sản 3D sinh từ Tripo AI — Thân, Tóc, Váy & Bellatrix `[CHỜ CHỦ DỰ ÁN CHỌN 1 TRONG 2 NHÁNH SAU B0]`

> **Hướng dẫn cho chủ dự án (B0):** Mở lịch sử tài khoản Tripo, kiểm tra **ngày sinh**, **gói tài khoản lúc sinh** (`Free` hay `Pro/Paid`) và **trạng thái hiển thị** (`Public` hay `Private`) cho từng tệp nguồn (`than-dau-troc-B-h31.glb`, `toc-roi-C-h31.glb`, `vay-roi-chua-xu-ly.glb` và thân gốc `Bellatrix`). Sau đó **giữ lại đúng nhánh tương ứng** (nếu các tệp thuộc hai gói khác nhau thì tách bảng theo từng tệp) và xoá nhánh còn lại.

### [NHÁNH A — NẾU SINH BẰNG GÓI TRIPO FREE]

- **Tệp áp dụng:** `[Điền danh sách tệp sinh bằng gói Free và ngày sinh YYYY-MM-DD]`
- **Điều khoản nguồn (Tripo ToS cập nhật `13/11/2026`, Mục `5.2`, `5.2.1`, `5.2.2(b)` và trang `/pricing`):**
  - Theo ToS `13/11/2026` Mục `5.2.1`, *Free Outputs* mặc định công khai và chịu điều khoản từ bỏ quyền bản quyền / cấp phép công khai vĩnh viễn cho mọi người (không thu hồi được khi mua gói trả phí hoặc xoá tệp sau đó; Mục `5.2.2(b)` xác nhận Free Output **không** tự chuyển thành Paid Content).
  - **Cảnh báo rủi ro:** Trang `/pricing` của Tripo vẫn hiển thị nhãn `"Public Models · Non-Commercial Use"` cho gói Free (mâu thuẫn bề mặt với cụm `"commercially exploit"` trong ToS `5.2.1`). Ngoài ra, nếu tệp được sinh **trước ngày `13/11/2026`**, tệp có thể chịu bản ToS cũ (`CC BY 4.0` — bắt buộc ghi công Tripo AI và không độc quyền).
- **Chính sách áp dụng trong LIVA cho Nhánh A:**
  - Chỉ sử dụng cho **thử nghiệm nội bộ / phi thương mại** cho tới khi làm rõ mâu thuẫn `/pricing` vs ToS `5.2.1` (hoặc thay bằng lưới độc quyền/trả phí).
  - Luôn giữ ghi công Tripo AI trong `CREDITS.md` và trong trường `thirdPartyLicenses` / `copyrightInformation` của `VRMC_vrm.meta`.
  - Không tuyên bố độc quyền bản quyền đối với phần lưới gốc Tripo Free; các thành phần tự tạo của dự án (mặt 2.5D tự vẽ, khung xương, clip `.vrma` tự keyframe) thuộc bản quyền dự án LIVA.

### [NHÁNH B — NẾU SINH BẰNG GÓI TRIPO TRẢ PHÍ (PRO / PAID)]

- **Tệp áp dụng:** **Bellatrix** — chủ dự án xác nhận ngày 23/12/2026 là tạo bằng gói trả phí; lưới của bản đang dùng sinh ngày 15/12/2026. `[Các tệp Tripo khác: điền tên, ngày sinh YYYY-MM-DD và mã hoá đơn/gói lưu ngoại tuyến]`
- **Điều khoản nguồn (Tripo ToS cập nhật `13/11/2026`, Mục `5.2.2(a)`, `(b)`, `(c)`):**
  - *Paid Content* (nội dung tạo trong lúc còn gói trả phí, hoặc bằng quyền lợi đã trả tiền) thuộc quyền sở hữu của người dùng, được phân phối và dùng cho cả mục đích cá nhân lẫn thương mại, kể cả sau khi gói hết hạn. Điều khoản **không** đòi model phải để riêng tư (đọc nguyên văn ngày 23/12/2026).
  - Mục `5.2.3`: nếu tự để model ở chế độ công khai thì quyền sở hữu không đổi, nhưng người dùng Tripo khác được xem, tải và sửa để dùng cá nhân, phi thương mại. Muốn tránh thì để riêng tư.
  - Lưu ý Mục `5.2.2(c)`: nếu tệp là bản chỉnh sửa trả phí trên một `Free Output` cũ, chỉ phần sửa đổi mới là `Paid Content`, phần gốc Free vẫn chịu Nhánh A.
- **Chính sách phân phối lại trong LIVA cho Nhánh B:**
  - Quyền sở hữu thuộc `Copyright (c) 2026 DuongNAD (LIVA project). All rights reserved.`
  - Cho phép đóng gói/phát hành kèm ứng dụng LIVA theo quyền quyết định của chủ dự án, **KHÔNG tự động phát hành lại dưới `MIT OR Apache-2.0`** (mặc định trong `VRMC_vrm.meta` đặt `allowRedistribution: false`, `modification: "prohibited"` trừ khi chủ dự án mở thêm).

---

## 3. Tài sản 3D giữ chỗ & thành phần mở công khai

| Thành phần | Đường dẫn / Nguồn | Giấy phép áp dụng | Được commit vào Git? | Ghi chú ràng buộc & xác minh |
|---|---|---|---|---|
| Mô hình giữ chỗ Humanoid **Quaternius — Universal Base Characters (Standard FREE, `Superhero_Female_FullBody`)** | `assets/placeholders/quaternius_ubc_female_cc0.glb` (từ `Universal Base Characters[Standard].zip`, bản phát hành `12/2025`, SHA-256 ZIP `fdbf1804c90dfc1ea03e992bff7da2dfd1a79318e13270a660180f9308455f40`, SHA-256 GLB `86f56b73c9883ef2a5c3a48e439e3194e16300f3dcaf9a5b1638a7203fbed51c`) | **`CC0 1.0 Universal`** (`https://creativecommons.org/publicdomain/zero/1.0/`) | **Có** | Đã xác minh trực tiếp từ `License_Standard.txt` bên trong gói ZIP gốc (bản sao nguyên văn lưu tại `assets/placeholders/LICENSE-QUATERNIUS-CC0.txt`); trang itch.io ghi nhận không dùng AI tạo sinh. Mục 7 của QAL v1.0 (`28/08/2026`) không áp hồi tố cho bản phát hành trước đó. |
| Gói **Quaternius** mới mang **QAL v1.0** *(từ `28/08/2026`, hiện chưa dùng)* | `quaternius.com/license.html` | **Quaternius Asset License (QAL) v1.0** | **Cẩn trọng — KHÔNG phát hành như tài sản lẻ** | Dùng miễn phí cá nhân/thương mại trong ứng dụng, không cần ghi công, nhưng **cấm phân phối lại tệp tài sản độc lập** (`allowRedistribution: false`). Nếu sau này bổ sung gói Quaternius mới phải kiểm trực tiếp tệp `License*.txt` trong gói. |
| Hình khối giữ chỗ tự dựng bằng script (mẫu kiểm thử Mặt 2.5D) | Dự án LIVA (`DuongNAD`) | `MIT OR Apache-2.0` (hoặc `CC0-1.0` cho tệp fixture riêng) | **Có** *(trừ tệp `.vrm` đang được `.gitignore` chặn)* | 100% mã và hình học tự tạo, không phụ thuộc bên thứ ba. |
| Khuôn ô & Atlas giữ chỗ Mặt 2.5D (`lyra_eye_*`, `lyra_iris_*`, `lyra_mouth_*`) | Dự án LIVA (sinh thuần script Pillow, 0 ảnh AI, 0 ảnh ngoài) | `MIT OR Apache-2.0` | **Có** | Bản giữ chỗ kỹ thuật phục vụ phát triển và kiểm thử mã Mặt 2.5D. |
| Atlas Mặt 2.5D bản cuối (chủ dự án vẽ) | Chủ dự án (`DuongNAD`) | `All rights reserved` *(hoặc giấy phép chủ dự án chọn)* | `[Chờ chủ dự án]` | Không tự động áp `MIT OR Apache-2.0` nếu chủ dự án muốn giữ độc quyền hình tượng Lyra. |
| Bộ 24 tệp chuyển động `.vrma` tự keyframe | `liva-ui/public/animations/vrma/*.vrma` | `MIT OR Apache-2.0` | **Có** | 100% tự keyframe nội bộ bằng script Python/Blender, không dùng motion capture bên thứ ba. |
| 69 tệp chuyển động `.vrma` của Lyra tự dựng | `liva-ui/public/animations/lyra/*.vrma` | `MIT OR Apache-2.0` | **Có** | Dự án tự dựng: theo trường `asset.generator`, 56 tệp từ `lyra lam-tu-the.py`, 3 tệp từ script dựng đi/chạy/thông báo, 10 tệp keyframe xuất từ Blender. Không dùng motion capture bên thứ ba. |
| Clip chuyển động mẫu Tripo (`preset:biped:*`) ghép lên Lyra | `liva-ui/public/animations/tripo/*.vrma` (ngoài Git; bảng ghép `scripts/tripo-motion/manifest.json`) | **Paid Output** của tài khoản Tripo trả phí của chủ dự án theo ToS Tripo 13/11/2026 mục 5.2.2 — **không** thuộc `MIT OR Apache-2.0` | **Không** *(`.gitignore` chặn)* | Dùng trong app và phát hành kèm bản cài như model Tripo (Nhánh B); không phát tán tệp lẻ trong repo công khai. Mẫu chuyển động là Company Properties (ToS 3.7(g), 3.3(a)) nên chỉ phát hành dạng đã ghép, không phát hành tệp mẫu gốc. Giữ dấu nguồn gốc trong `asset.generator`/`extras` (ToS 3.2). App tự dùng clip cũ khi thiếu tệp. Bộ chuyển `scripts/tripo-motion/tripo2vrma.py` là mã của dự án (`MIT OR Apache-2.0`). |

---

## 4. Công cụ sản xuất 3D ngoại tuyến (KHÔNG đóng gói kèm LIVA)

Các công cụ sau chỉ chạy trên máy nhà phát triển để xử lý `.glb`/`.vrm`; mã nguồn của chúng **không** được nhúng vào kho mã hay bộ cài LIVA:

- **Blender** (`https://www.blender.org/`) — `GPL-3.0-or-later`. Tệp `.glb`/`.vrm` xuất ra là dữ liệu người dùng, không bị ràng buộc GPL.
- **VRM Add-on for Blender** (`https://github.com/saturday06/VRM-Addon-for-Blender`) — Giấy phép kép **`MIT OR GPL-3.0-or-later`** (xác minh tại `LICENSE_MAIN.txt`). Tệp `.vrm` xuất ra không bị ràng buộc GPL.
- **Robust Weight Transfer** (`https://github.com/sentfromspacevr/robust-weight-transfer`) — **`GPL-3.0`** (xác minh tại `LICENSE`). Chỉ chạy ngoại tuyến để truyền trọng số xương; **tuyệt đối không sao chép mã add-on vào kho mã LIVA**.
- **Reallusion AccuRIG 2** *(tuỳ chọn, chỉ khi chủ dự án duyệt cài đặt)* — `[CHƯA XÁC MINH NGUYÊN VĂN EULA]`: Các đường dẫn PDF EULA trực tiếp trả `404` và trang web dựng qua JS; chủ dự án cần đọc nguyên văn EULA trong bộ cài trước khi dùng thương mại. Không dùng nhân vật hay chuyển động mẫu của ActorCore.

---

## 5. Thư mục tài sản riêng tư (`assets/private/`) — Ngoại lệ BOOTH / VN3 & tệp chưa chốt B0

Mọi tệp trong `assets/private/` và `liva-ui/public/assets/private/` (ngoại trừ `README.md`) bị `.gitignore` loại trừ khỏi Git và **không bao giờ được phân phối cùng LIVA**, bao gồm:

1. Toàn bộ tệp gốc và tệp phái sinh từ Tripo AI cho tới khi hoàn tất bước B0 (hoặc giữ riêng tư vĩnh viễn nếu dùng làm bản thử cục bộ).
2. Mọi mô hình, trang phục, texture theo **VN3 License** (`https://www.vn3.org/terms`, Ver. 1.10 — ví dụ các mẫu mua/tải từ BOOTH), vốn nghiêm cấm phân phối lại dữ liệu 3D cho bên thứ ba.
3. Hoá đơn gói Tripo, bản sao PDF EULA/VN3 cá nhân.

---

## 6. Chuẩn trường `VRMC_vrm.meta` (VRM 1.0) bắt buộc cho mọi tệp `.vrm` xuất ra

Mọi tệp `.vrm` do dự án xuất phải tuân thủ chuẩn `VRMC_vrm-1.0` và nhất quán với chính sách giấy phép tại tệp này:

- **Quy tắc tương thích `@pixiv/three-vrm` (`VRMMetaLoaderPlugin`):** Trường `licenseUrl` **bắt buộc** giữ đúng giá trị `"https://vrm.dev/licenses/1.0/"`. Mọi đường dẫn giấy phép bổ sung (`CC0 1.0`, `QAL v1.0`, `VN3`, hoặc `LICENSE-ASSETS.md`) đặt ở trường `otherLicenseUrl`.
- **Các cờ nội dung nhạy cảm:** Luôn đặt `false` cho cả bốn cờ `allowExcessivelyViolentUsage`, `allowExcessivelySexualUsage`, `allowPoliticalOrReligiousUsage`, `allowAntisocialOrHateUsage`.

| Loại model `.vrm` | `avatarPermission` | `commercialUsage` | `creditNotation` | `allowRedistribution` | `modification` | `otherLicenseUrl` |
|---|---|---|---|---|---|---|
| **1. Bản thử nội bộ trước B0** *(Lyra thay đồ thử nghiệm, Bellatrix hiện hành `0.2.7`)* | `"onlyAuthor"` | `"personalNonProfit"` | `"required"` | **`false`** | `"prohibited"` | Liên kết `LICENSE-ASSETS.md` |
| **2. Lyra / Bellatrix sau B0 — Nhánh B (Tripo Paid)** | `"everyone"` *(người dùng ứng dụng LIVA)* hoặc `"onlyAuthor"` | `"corporation"` *(theo quyền chủ dự án)* | `"required"` | **`false`** | `"prohibited"` *(hoặc `"allowModification"` cục bộ)* | Liên kết `LICENSE-ASSETS.md` |
| **3. Bản dựa trên Tripo Free — Nhánh A** *(chỉ thử nội bộ)* | `"onlyAuthor"` | `"personalNonProfit"` | `"required"` | **`false`** | `"prohibited"` | `"https://www.tripo3d.ai/terms"` |
| **4a. Bản giữ chỗ công khai tự dựng hoặc Quaternius `CC0 1.0`** | `"everyone"` | `"corporation"` *(hoặc `"personalNonProfit"` cho fixture thử)* | `"unnecessary"` | **`true`** | `"allowModificationRedistribution"` | `"https://creativecommons.org/publicdomain/zero/1.0/"` |
| **4b. Bản giữ chỗ dùng Quaternius `QAL v1.0`** | `"everyone"` | `"corporation"` | `"unnecessary"` | **`false`** | `"allowModification"` | `"https://quaternius.com/license.html"` |
| **5. Tài sản BOOTH / VN3 cục bộ (`assets/private/`, không phát hành)** | `"onlyAuthor"` | `"personalNonProfit"` | `"required"` | **`false`** | `"prohibited"` hoặc `"allowModification"` *(theo VN3 gốc)* | `"https://www.vn3.org/terms"` |

### Đối chiếu tệp `.vrm` thực tế hiện có của dự án

1. **`bellatrix-0.2.7.vrm` (bản mặc định hiện hành và bản đóng vào bộ cài, lưu ngoài Git):** `licenseUrl = "https://vrm.dev/licenses/1.0/"`, `avatarPermission = "onlyAuthor"`, `commercialUsage = "personalNonProfit"`, `creditNotation = "required"`, `allowRedistribution = false`, `modification = "prohibited"`, `meta.version = "0.2.7"` — **khớp Loại 1 (bảo thủ trước B0)**. Meta không có trường `otherLicenseUrl`. Bộ cài chỉ được mang tệp `.vrm` nằm trong danh sách kèm sha256 của `scripts/kiem-goi-vrm.mjs`; tệp khác, kể cả bản chỉ dùng tại máy mang tên quen, làm bước đóng gói dừng lại.
2. **`td4_test_face25d_synthetic.vrm` (mẫu hình học tự dựng + atlas giữ chỗ Pillow kiểm thử Mặt 2.5D, lưu ngoài Git):** `licenseUrl = "https://vrm.dev/licenses/1.0/"`, `otherLicenseUrl = "https://creativecommons.org/publicdomain/zero/1.0/"`, `avatarPermission = "everyone"`, `commercialUsage = "personalNonProfit"`, `creditNotation = "unnecessary"`, `allowRedistribution = true`, `modification = "allowModificationRedistribution"` — **khớp Loại 4a (bản giữ chỗ tự dựng/CC0)**.

---

## 7. Kiểm toán tệp tài sản cũ đang được Git theo dõi (chờ chủ dự án gỡ)

Quy tắc `.gitignore` mới ngăn mọi tài sản Tripo/riêng tư mới đi vào Git, nhưng **không** tự gỡ các tệp đã được commit từ trước. Kiểm tra toàn bộ cây `origin/main` ghi nhận **11 tệp cũ** (tổng `10 997 784` byte), trong đó **6 tệp Mixamo đã được gỡ khỏi Git**, còn lại **5 tệp `tripo_convert_*`** (`7 476 008` byte) chờ chủ dự án rà soát khi chốt B0:

1. **6 tệp hoạt ảnh Mixamo `.fbx` (`3 521 776` byte — Adobe Mixamo cấm phân phối lại tệp thô công khai) — ĐÃ GỠ KHỎI GIT (`#269` / `KA11`, thay thế hoàn toàn bởi các tệp `.vrma` tự dựng trong `liva-ui/public/animations/lyra/`, nay 69 tệp):**
   - ~~`liva-ui/public/animations/mixamo/idle.fbx`~~ *(đã gỡ)*
   - ~~`liva-ui/public/animations/mixamo/jump.fbx`~~ *(đã gỡ)*
   - ~~`liva-ui/public/animations/mixamo/run.fbx`~~ *(đã gỡ)*
   - ~~`liva-ui/public/animations/mixamo/thinking.fbx`~~ *(đã gỡ)*
   - ~~`liva-ui/public/animations/mixamo/walk.fbx`~~ *(đã gỡ)*
   - ~~`liva-ui/public/animations/mixamo/wave.fbx`~~ *(đã gỡ)*
2. **5 tệp nguồn `tripo_convert_*` cũ (`7 476 008` byte — cần xác minh gói Tripo ở bước B0 hoặc gỡ khỏi Git):**
   - `liva-ui/public/models/live2d/tripo_convert_ad5c7e6f-b6b1-4813-8903-31ae61cb65cc.fbm/tripo_image_ad5c7e6f-b6b1-4813-8903-31ae61cb65cc_0_0.jpg`
   - `liva-ui/public/models/vrm/default_avatar/tripo_convert_648e4371-4299-44d8-94d8-e6a63e0e07a3.fbx`
   - `liva-ui/public/models/vrm/default_avatar/tripo_convert_648e4371-4299-44d8-94d8-e6a63e0e07a3.fbm/tripo_image_648e4371-4299-44d8-94d8-e6a63e0e07a3_0_0.jpg`
   - `liva-ui/public/models/vrm/little+Chinese+girl/tripo_convert_bcaf2e66-3815-45d1-b0e8-fd4df1e61afd.fbx`
   - `liva-ui/public/models/vrm/little+Chinese+girl/tripo_convert_bcaf2e66-3815-45d1-b0e8-fd4df1e61afd.fbm/tripo_image_bcaf2e66-3815-45d1-b0e8-fd4df1e61afd_0_0.jpg`
   - *Lưu ý mã nguồn:* `liva-ui/src/components/dashboard/AvatarGallery.vue:286` đang tham chiếu chuỗi cứng `'default_avatar/tripo_convert_648e4371-4299-44d8-94d8-e6a63e0e07a3.fbx'`; khi chủ dự án gỡ 5 tệp trên nên cập nhật luôn dòng này.

*(Các tài sản bên thứ ba khác đang nằm trong `liva-ui/public/assets/` như `live2d.min.js`, bộ `models/pio/`, `face_landmarker.task` và `vision_wasm_internal.{js,wasm}` đã được liệt kê ngoại lệ tại tệp `LICENSE` gốc và `THIRD_PARTY_NOTICES.md`.)*
