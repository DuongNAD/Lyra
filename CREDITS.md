# Ghi công Tài sản 3D & Nội dung (CREDITS)

> Tài liệu này ghi nhận nguồn gốc, tác giả và giấy phép của các tài sản 3D, hoạt ảnh và thành phần hiển thị nhân vật trong dự án **LIVA (Lyra)**.
> Các phần phụ thuộc gói Tripo lúc sinh được tách sẵn hai nhánh `[NHÁNH A]` / `[NHÁNH B]` để chủ dự án chọn và giữ lại đúng nhánh sau bước **B0**.
> Xem chính sách giấy phép tài sản chi tiết tại `LICENSE-ASSETS.md` và danh sách thư viện phần mềm / mô hình AI tại `THIRD_PARTY_NOTICES.md`.

---

## 1. Chuẩn mở & Thư viện hiển thị 3D (đóng gói trong giao diện)

- **VRM 1.0 Specification & VRM Public License 1.0** — VRM Consortium (`https://vrm.dev/en/licenses/1.0/`, `https://github.com/vrm-c/vrm-specification`).
- **`@pixiv/three-vrm`, `@pixiv/three-vrm-core`, `@pixiv/three-vrm-animation`** — Pixiv Inc. (giấy phép `MIT`, sử dụng `VRMC_vrm`, `VRMC_vrm_animation` và `VRMExpressionTextureTransformBind` cho hệ thống Mặt 2.5D).
- **Three.js** — Mr.doob và cộng đồng đóng góp (giấy phép `MIT`).

---

## 2. Tài sản 3D nhân vật Lyra (Nhánh thay đồ & Bellatrix) `[CHỜ CHỦ DỰ ÁN CHỌN NHÁNH B0]`

### [NHÁNH A — NẾU DÙNG LƯỚI SINH BẰNG GÓI TRIPO FREE]

- **Lưới 3D nền (thân, tóc, váy / Bellatrix):** Tạo ban đầu bằng **Tripo AI** (`https://www.tripo3d.ai/`, Holymolly Limited) dưới gói miễn phí `[ngày sinh: YYYY-MM-DD]`, sau đó được dự án LIVA tối ưu lưới, gắn xương, tinh chỉnh vật liệu và tạo biểu cảm. *(Kiểm tra giới hạn thương mại tại `LICENSE-ASSETS.md` Mục 2 Nhánh A trước khi phát hành.)*

### [NHÁNH B — NẾU DÙNG LƯỚI SINH BẰNG GÓI TRIPO TRẢ PHÍ RIÊNG TƯ (PAID PRIVATE)]

- **Nhân vật Lyra & Bellatrix:** Bản quyền thuộc chủ dự án **DuongNAD / LIVA project** (tạo dựng kết hợp lưới nền từ **Tripo AI** gói trả phí riêng tư `[ngày sinh: YYYY-MM-DD]`, tối ưu lưới, gắn xương, vật lý lò xo và hoạt ảnh nội bộ). *(Ghi công Tripo AI là tuỳ chọn theo thiện chí; quyền sở hữu `Paid Content` thuộc chủ dự án theo Tripo ToS `13/11/2026` Mục `5.2.2`.)*

### Thành phần nguyên gốc do dự án LIVA tự tạo (áp dụng cho cả hai nhánh)

- **Hệ thống Mặt 2.5D (đặc tả khuôn ô atlas, atlas giữ chỗ kỹ thuật sinh thuần Pillow, bộ điều khiển biểu cảm/chớp mắt/khẩu hình/đảo mắt trong `liva-ui`):** Dự án LIVA.
- **Hình vẽ Atlas Mặt 2.5D bản cuối:** Chủ dự án **DuongNAD** `[điền tên/bút danh hoạ sĩ nếu thuê ngoài]`.
- **Bộ 24 tệp chuyển động `.vrma` chuẩn (`liva-ui/public/animations/vrma/*.vrma`):** Dự án LIVA (tự keyframe hoàn toàn, không dùng tệp motion bên thứ ba).
- **69 clip chuyển động `.vrma` của Lyra (`liva-ui/public/animations/lyra/*.vrma`):** Dự án LIVA tự dựng bằng tính toán khớp (`scripts/avatar-clips`) và keyframe trong Blender, không dùng tệp motion bên thứ ba.

---

## 3. Tài sản giữ chỗ công khai (`assets/placeholders/`)

- **Quaternius — Universal Base Characters (Standard FREE, `Superhero_Female_FullBody`)**
  - **Tệp đóng gói gọn:** `assets/placeholders/quaternius_ubc_female_cc0.glb` (`1 635 028` byte, `15 060` tam giác, `65` xương Humanoid, SHA-256 `86f56b73c9883ef2a5c3a48e439e3194e16300f3dcaf9a5b1638a7203fbed51c`)
  - **Gói nguồn gốc:** `Universal Base Characters[Standard].zip` (`128 968 391` byte, phát hành `12/2025`, SHA-256 `fdbf1804c90dfc1ea03e992bff7da2dfd1a79318e13270a660180f9308455f40`)
  - **Nguồn tải:** `https://quaternius.com/packs/universalbasecharacters.html` · `https://quaternius.itch.io/universal-base-characters`
  - **Giấy phép:** **`CC0 1.0 Universal (Public Domain Dedication)`** (`https://creativecommons.org/publicdomain/zero/1.0/`) — xác minh trực tiếp từ tệp `License_Standard.txt` trong gói ZIP gốc (bản sao nguyên văn lưu tại `assets/placeholders/LICENSE-QUATERNIUS-CC0.txt`; không sử dụng AI tạo sinh). Ghi công theo thiện chí (không bắt buộc theo CC0).
  - **Mục đích:** Mô hình giữ chỗ công khai phục vụ kiểm thử và phát triển; **không** thay thế nhân vật mặc định Bellatrix.
- **Hình khối giữ chỗ tự dựng (mẫu kiểm thử Mặt 2.5D):** Dự án LIVA (tạo thuần bằng script Python/Blender nội bộ).
- *(Lưu ý: `PolygonalMind/100Avatars` **không** được sử dụng do dùng `CC-BY-4.0` tại `CCLicense.md` thay vì CC0 và chứa rig Mixamo.)*

---

## 4. Công cụ sản xuất 3D ngoại tuyến (Ghi nhận — không đóng gói kèm ứng dụng)

- **Blender** (`https://www.blender.org/`, `GPL-3.0-or-later`) — Phần mềm mô hình hoá, giảm lưới, gắn xương và hoạt ảnh.
- **VRM Add-on for Blender** (`https://github.com/saturday06/VRM-Addon-for-Blender`, `MIT OR GPL-3.0-or-later`) — Công cụ nhập/xuất chuẩn VRM 1.0.
- **Robust Weight Transfer** (`https://github.com/sentfromspacevr/robust-weight-transfer`, `GPL-3.0`, dựa trên thuật toán của `rin-23/RobustSkinWeightsTransferCode`) — Công cụ truyền trọng số xương cho trang phục.
- *(Chỉ giữ mục này nếu chủ dự án duyệt cài đặt và đã đọc nguyên văn EULA trong bộ cài)* **Reallusion AccuRIG 2** (`https://actorcore.reallusion.com/auto-rig/accurig`) — Công cụ hỗ trợ gắn xương tự động ngoại tuyến.

---

## 5. Tài sản thử nghiệm cá nhân ngoài kho (`assets/private/`)

- Mọi tài sản bên thứ ba theo **VN3 License** (`https://www.vn3.org/terms`, Ver. 1.10) từ BOOTH hoặc nền tảng phân phối avatar tương tự **không nằm trong kho mã và không nằm trong bản phân phối LIVA**. Nếu chủ dự án sử dụng cục bộ cho bản dựng cá nhân, vui lòng giữ nguyên bảng ghi công theo yêu cầu từng tác giả trong tệp VN3 đi kèm gói gốc.
