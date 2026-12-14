# Thư mục tài sản 3D riêng tư (`assets/private/`)

Thư mục này dùng để lưu cục bộ các tài sản 3D **không được phép commit vào Git hoặc phân phối công khai cùng LIVA**, bao gồm:

1. Tệp lưới, texture và bản phái sinh từ **Tripo AI** trước khi chủ dự án hoàn tất bước xác nhận gói sinh (**B0**) trong `LICENSE-ASSETS.md`.
2. Mô hình avatar, trang phục, phụ kiện hoặc texture mua/tải từ **BOOTH** hoặc nguồn dùng **VN3 License** (`https://www.vn3.org/terms`) cấm phân phối lại.
3. Hoá đơn, biên lai gói công cụ và bản sao PDF EULA/VN3 cá nhân.

## Quy tắc Git

- Tệp `.gitignore` ở gốc kho mã đã chặn toàn bộ nội dung bên trong `assets/private/**` (và `liva-ui/public/assets/private/**`), chỉ giữ lại tệp `README.md` này.
- **TUYỆT ĐỐI không chạy `git add -f`** đối với bất kỳ tệp nào trong thư mục này.
- Xem chi tiết chính sách phân loại tài sản tại `LICENSE-ASSETS.md` và danh sách ghi công tại `CREDITS.md`.
