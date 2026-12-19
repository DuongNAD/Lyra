---
title: "Đối chiếu hỏi đáp GPT Astra đợt 4 về Cốc Lyra (19/12/2026): kiểm chứng, lọc trùng, đề xuất R15"
updated: 2026-12-19
commit: 0903071c
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 4 về Cốc Lyra (19/12/2026)

Sau [tài liệu 25](./25-doi-chieu-hoi-dap-astra-dot3-coc.md), còn ba chỗ lộ trình chưa trả lời được. `N90` chỉ nói chuyện ghi tệp lỗi, chưa nói chuyện mất điện. Cốc chưa có cách cài và cập nhật đã chốt. `N86`, `N88`, `N89` đều cần một tiến trình trong phiên desktop nhưng chưa ai vẽ ranh giới quyền. Vì vậy lead viết thêm 3 câu hỏi cho phiên GPT 6.3 Astra (ChatGPT):

1. cốc chịu mất điện: trạng thái nào phải sống sót, bố trí thẻ nhớ và hệ tệp ra sao (`N90`);
2. dựng và cập nhật phần mềm cốc: ảnh hệ điều hành, gói ứng dụng, quay lui;
3. ranh giới quyền giữa bridge hệ thống và phiên desktop (`N86`, `N88`, `N89`).

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 493 dòng, đọc mã trên `origin/main` @ `0903071c` (ghi rằng `d221671c` chỉ đổi ba tệp tài liệu), và chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm các khẳng định chính của bản trả lời về mã, và mở lại mười nguồn ngoài;
- lọc đề xuất với lộ trình và với [tài liệu 17](./17-kho-khan-tung-phan-lyra.md), [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) tới [tài liệu 25](./25-doi-chieu-hoi-dap-astra-dot3-coc.md);
- giữ phần mới thành `R15-1…R15-8`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N91` và `N92`. Các hàng `N86`, `N88`, `N89` và `N90` được thêm ghi chú.

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_DOT4_2026-12-19`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT4_2026-12-19`.
- **Bản trả lời xác nhận hai đính chính của lead ở đợt 3** (C18 của [tài liệu 25](./25-doi-chieu-hoi-dap-astra-dot3-coc.md)): cờ tiếng báo của bản Wyoming low-latency dùng để tắt việc bỏ âm mic, và bài diễn đàn Raspberry Pi nói về webcam, không nói rõ camera CSI.
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn một nhãn (mã), (nguồn) hoặc (ước).
  - Mọi ngưỡng, thời lượng, kích thước và nhịp gắn nhãn (ước) đều **chưa đo**.
  - Mẫu drop-in systemd, tệp tmpfiles, tên dịch vụ mới và hợp đồng IPC là đề xuất, chưa chạy trên máy nào.
- **Đối chiếu với:** mã trên `main` @ `0903071c`. Lúc kiểm, `origin/main` đã tới `4d8bc393` (gộp `#459`, `#457`), nhưng hai PR đó không đổi tệp nào bản trả lời dẫn dưới `deploy/cup/`, `crates/liva-cup-bridge/`, `crates/liva-body-link/` hay `liva-ui/src/cup/`.
- **Nguồn ngoài:** bản trả lời dẫn tài liệu Raspberry Pi, raspi-config, Kingston, systemd, PipeWire, Chromium, Linux man-pages, D-Bus, Varlink và các công cụ cập nhật OTA. Lead mở lại mười nguồn có số liệu hoặc kết luận dùng tới (C16). Các nguồn còn lại chưa mở lại.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| C1 | Token phiên WebSocket ghi vào thư mục trạng thái bền, và bridge sinh token mới mỗi lần khởi động | **Đúng.** Tệp không cần sống qua khởi động lại, nên không cần nằm trên đĩa bền | `deploy/cup/liva-cup-bridge.service:17`; `crates/liva-cup-bridge/src/lib.rs:421-424` |
| C2 | Ghi tệp bí mật: tạo tệp tạm `create_new` mode 0600, `sync_all`, `rename`, rồi đặt lại quyền; không `fsync` thư mục cha | **Đúng.** Theo `fsync(2)` (C16), `fsync` một tệp chưa chắc đã ghi mục thư mục; muốn chắc phải `fsync` cả thư mục. **Hệ quả (lead suy ra):** mất điện ngay sau `rename` có thể để lại tệp cũ | `crates/liva-cup-bridge/src/store.rs#write_secret_file_atomic`; `crates/liva-cup-bridge/src/store.rs:302-318` |
| C3 | Cả hai nhánh `Unpair` đặt `paired = None` dù xoá `paired_server.json` lỗi; một nhánh cảnh báo, nhánh kia bỏ luôn kết quả | **Đúng.** **Hệ quả (lead suy ra):** trang báo đã gỡ, nhưng lần khởi động sau bridge nạp lại tệp còn sót và nối lại PC vừa gỡ | `crates/liva-cup-bridge/src/upstream.rs:206-211`; `crates/liva-cup-bridge/src/upstream.rs:454-456` |
| C4 | Thiếu `cup_identity.json` thì bridge sinh định danh mới; đọc tệp ghép đôi lỗi thì bridge không khởi động | **Đúng.** Trên ảnh hiện tại, thư mục trạng thái nằm trên phân vùng gốc, nên chỉ mất khi bị xoá. **Hệ quả (lead suy ra):** nếu chuyển dữ liệu sang phân vùng riêng (`R15-3`) mà phân vùng không mount được, cốc lặng lẽ thành thiết bị mới và mất ghép đôi | `crates/liva-cup-bridge/src/store.rs:92-113`; `crates/liva-cup-bridge/src/lib.rs:439` |
| C5 | `liva-cup-bridge --health` in báo cáo rồi trả về, mã thoát luôn 0. `update.sh` coi là đạt khi lệnh thành công và in ra chữ, hai lần liên tiếp. Báo cáo chỉ kiểm định danh bằng `exists` | **Đúng.** `run_health_once` có kiểm `systemctl is-active` trước, nên phép kiểm thực chất là "dịch vụ đang chạy và binary chạy được". Thư mục web, trang Cốc và kết nối PC không được kiểm. [Tài liệu 16](./16-nghien-cuu-toan-bo-lyra.md) ghi `update.sh` "tự quay lui khi health check lỗi"; điều đó chỉ đúng với lỗi khiến dịch vụ dừng | `crates/liva-cup-bridge/src/main.rs:139-146`; `deploy/cup/update.sh:485-487`; `crates/liva-cup-bridge/src/health.rs:431` |
| C6 | `swap_payload` được gọi trong `if !`, nên `set -e` không có tác dụng trong hàm. Bin và web không được thay như một giao dịch | **Đúng.** Lead chạy thử một script nhỏ có `set -euo pipefail`: lệnh hỏng trong hàm gọi bằng `if !` không dừng hàm, các dòng sau vẫn chạy và hàm trả 0. **Hệ quả (lead suy ra):** nếu đã dời web cũ sang `.prev` mà lệnh `mv` web mới lỗi, `WEB_SWAPPED=1` vẫn chạy, quay lui không kích hoạt, cốc mất thư mục web. Khởi động lại dịch vụ lỗi cũng bị bỏ qua (`\|\| true`). Theo C5, phép kiểm sau đó vẫn đạt, và `update.sh` báo thành công | `deploy/cup/update.sh:590-591`; `deploy/cup/update.sh:596`; `deploy/cup/update.sh:604` |
| C7 | `install.sh` dọn web cũ bằng `rm -rf "$WEB_DEST"/*`, nên tệp ẩn của bản cũ ở lại | **Đúng.** Glob `*` của Bash không khớp tên bắt đầu bằng dấu chấm khi chưa bật `dotglob` | `deploy/cup/install.sh:102` |
| C8 | Gói web là nguyên thư mục `dist`, có thể mang theo tài sản riêng | **Đúng**, lead kiểm thêm. Vite chép cả `liva-ui/public/` vào `dist`. Trên máy Mac của chủ dự án, `liva-ui/public/models/` có 37 MB VRM của các nhân vật, bị `.gitignore` loại khỏi git (dòng `*.vrm` và `liva-ui/public/models/thay-do-private/**`). Dựng `liva-ui` trên máy đó rồi chạy `update.sh --web-dir` hay `install.sh` là chép tất cả lên cốc. `scripts/check-ui-dist.mjs` chỉ kiểm import trần của `three`, không kiểm tài sản | `scripts/check-ui-dist.mjs:19` |
| C9 | Mặc định bridge không chọn chân GPIO. Mở GPIO lỗi thì chỉ cảnh báo và chạy tiếp với trạng thái mic từ đĩa | **Đúng.** **Hệ quả (lead suy ra):** trên cốc kín, lỗi đọc nút thì người dùng mất cách tắt mic trong khi mic có thể đang mở | `crates/liva-cup-bridge/src/lib.rs:205-207`; `crates/liva-cup-bridge/src/lib.rs:325-334` |
| C10 | `install.sh` chỉ thêm `liva` vào nhóm `gpio` khi nhóm đã có | **Đúng.** Thiếu nhóm thì in một dòng thông tin và đi tiếp | `deploy/cup/install.sh:84-89` |
| C11 | Phép kiểm cặp XVF3800 chỉ so tiền tố tên node của sink và nguồn mặc định, dò hai đầu riêng, nên chưa chứng minh cùng một bo. Chế độ `On` quảng bá AEC phần cứng cả khi dò lỗi hoặc quá hạn | **Đúng.** Chế độ `On` là chế độ tự chọn; `Auto` vẫn đòi khớp tiền tố | `crates/liva-cup-bridge/src/health.rs:76-79`; `crates/liva-cup-bridge/src/health.rs:97`; `crates/liva-cup-bridge/src/upstream.rs:582`; `crates/liva-cup-bridge/src/upstream.rs:606`; `crates/liva-cup-bridge/src/upstream.rs:623` |
| C12 | Checklist bring-up bước 4 ghi trang Cốc "không có form nhập mã", trong khi trang đã có form ghép đôi | **Đúng: tài liệu cũ.** Form của `K251` ẩn mặc định, mở khi cốc chưa ghép đôi và có phím gõ từ bàn phím USB. Chú thích đầu `scripts/cup-pair.mjs` cũng nói như checklist | `deploy/cup/BRINGUP-CHECKLIST.md:20`; `liva-ui/src/cup/CupApp.vue:2127-2134`; `liva-ui/src/cup/CupApp.vue:648-657`; `scripts/cup-pair.mjs:5` |
| C13 | `build-arm64.sh` dựng trong Docker `linux/arm64` với ảnh `rust:1.100-bookworm` và `--locked` | **Đúng.** Thêm `-j 2` | `deploy/cup/build-arm64.sh:11`; `deploy/cup/build-arm64.sh:26` |
| C14 | Ghép đôi dùng SPAKE2, mã 6 chữ số, cửa sổ 120 s, một lần thử | **Đúng** | `crates/liva-body-link/src/pairing.rs:4-6` |
| C15 | `update.sh` kiểm SHA-256 trên Pi trước khi thay gói | **Đúng.** Phép kiểm này chỉ bắt hỏng khi chép; gói không có chữ ký, nên không chống được gói giả | `deploy/cup/update.sh:502-504` |
| C16 | Mười nguồn ngoài | **Lead mở lại qua agent đọc web.** (1) raspi-config nhánh `trixie`: bật hệ tệp phủ thì cài `overlayroot` nếu thiếu và thêm `overlayroot=tmpfs` vào dòng lệnh nhân; `B4` dùng biến `USER` cho tự đăng nhập. **Khớp.** (2) Tài liệu phần cứng Raspberry Pi: nút nguồn Pi 5 bấm hai lần liên tiếp để tắt, giữ lâu để tắt cứng; có `J2` để gắn nút riêng; ngân sách USB 600 mA với nguồn 3 A, 1.600 mA với nguồn 5 A; có cơ chế cập nhật an toàn `tryboot`. **Khớp.** Trang gọi `J2` là "jumper" hai miếng hàn, không phải header. (3) Kingston High Endurance "20.000 giờ": trang trả 403. **Chưa kiểm.** (4) M.2 HAT+ Compact chỉ nhận 2230, bản Standard nhận 2230 và 2242. **Khớp.** (5) `rpi-image-gen`: BSD-3-Clause; máy dựng được hỗ trợ là Debian Bookworm và Trixie arm64; container trên máy không phải arm64 không được hỗ trợ chính thức. **Khớp.** (6) `pi-gen`: BSD-3-Clause, có đường dựng bằng Docker. **Khớp.** Chỉ stage 3 được ghi là desktop; stage 4 là ảnh thường. (7) RAUC LGPL-2.1 trở lên; SWUpdate GPLv2 kèm ngoại lệ OpenSSL, thư viện điều khiển LGPLv2.1; client Mender Apache-2.0. **Khớp.** (8) `fsync(2)`: cần `fsync` cả thư mục. **Khớp.** (9) `tryboot_a_b`: có công tắc đổi phân vùng; cờ "thử một lần" là của cơ chế `tryboot` nói chung. **Một phần.** (10) Overlay `gpio-shutdown` sinh sự kiện `KEY_POWER`. **Khớp.** Kết luận (1) và (10) dựa trên bản tóm tắt trang của công cụ đọc web, chưa đối chiếu nguyên văn. **Phép tính:** 0 lỗi trong 20 lần thử thì cận trên 95% của tỉ lệ lỗi khoảng 13,91%; muốn xuống 5% cần 59 lần, xuống 1% cần 299 lần. Lead tính lại: **khớp** | Các trang nguồn mà bản trả lời dẫn |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11`…`R14` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ. "Mới" nghĩa là chưa có trên lộ trình, kể cả khi một tài liệu nghiên cứu đã nêu.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Ghi trạng thái bền: `fsync` thư mục sau `rename` (C2); gỡ ghép đôi không báo thành công giả (C3); thiếu định danh trên cốc đã cấp phát thì báo lỗi thay vì tự sinh (C4); token phiên sang thư mục runtime (C1) | Không có | **Mới** → `R15-2` / `N92` |
| 1 | Mất điện ngay sau khi bấm tắt mic thì không thứ tự ghi tệp nào cứu được. Đề xuất: trên cốc đã cấp phát, bridge khởi động lại thì luôn khoá mic, không tin tệp "mở" cũ | `N90` mục (3) để ngỏ lần chạy đầu | **Một phần** → ghi chú `N90` |
| 1 | Trên cốc kín, mở GPIO lỗi thì khoá mic (C9); nhóm `gpio` phải có thật khi cài (C10) | `N90`, `N41` | **Một phần** → ghi chú `N90` |
| 1 | Root và boot chỉ đọc bằng `overlayroot` cấu hình tường minh; phân vùng ext4 riêng `/srv/liva` cho dữ liệu; log chỉ trong RAM; microSD loại High Endurance | [Tài liệu 17](./17-kho-khan-tung-phan-lyra.md) (phần phần cứng cốc) nêu "hệ tệp phủ" và "thử rút điện 20 lần", chưa lên lộ trình | **Một phần** → `R15-3` |
| 1 | Đưa nút nguồn sẵn có của Pi 5 ra vỏ (bấm hai lần là tắt sạch), hoặc nút riêng nối `J2`; không dùng giữ lâu nút tắt mic để tắt máy | Không có | **Mới** → `R15-3` |
| 1 | Thử 20 lần cắt điện, chia 5 nhóm 4 theo thời điểm cắt; 0/20 chỉ chứng minh tỉ lệ lỗi dưới khoảng 13,9% | [Tài liệu 17](./17-kho-khan-tung-phan-lyra.md) | **Một phần** → `R15-3`, mục (5) của `N92` |
| 2 | Cập nhật không báo thành công giả: `--health` có mã thoát theo tiêu chí máy đọc được (C5); lỗi giữa lúc thay gói phải dừng và quay lui (C6); khởi động lại lỗi không bỏ qua; dọn cả tệp ẩn (C7) | Không có | **Mới** → `R15-1` / `N91` |
| 2 | Ảnh Trixie gốc qua Raspberry Pi Imager cộng `install.sh`; hai thư mục bản ứng dụng có chữ ký `ssh-keygen -Y`; bộ chọn bản với trạng thái chuẩn bị, đang thử, tốt; tự quay lui khi bản mới không vẽ được Lyra. Chưa cần RAUC, Mender hay A/B cả hệ điều hành | Checklist bring-up bước 1–2 dùng Imager và `install.sh` | **Một phần** → `R15-4` |
| 2 | Gói web chỉ mang tài sản được phép; tách ba luồng: mã, model công khai, tài sản riêng (C8) | Không có | **Mới** → `R15-5` |
| 2 | Checklist bring-up nói không có form ghép đôi (C12) | Không có | **Mới** (tài liệu sai) → `R15-8` |
| 3 | Giữ bridge hệ thống là nơi duy nhất quyết quyền mic. Thêm hai dịch vụ người dùng: dịch vụ âm (thu của `N86` cùng âm lượng và dò thiết bị của `N89`) và guard kiosk (`N88`). Không bật linger | `N86` (1), `N88` (2), `N89` (2) để ngỏ tiến trình | **Một phần** → `R15-6`, ghi chú `N86`, `N88`, `N89` |
| 3 | Hợp đồng IPC: Unix socket trong thư mục do system manager tạo, nhóm riêng; kiểm `SO_PEERCRED`; khung có tiền tố độ dài; kênh PCM tách khỏi kênh điều khiển; quyền thu có hạn, chỉ gia hạn khi hai phía còn tiến triển | `R14-4` để người làm `N86` tự chốt hợp đồng | **Một phần** → `R15-6` |
| 3 | AEC chỉ quảng bá khi sink và nguồn lấy từ cùng một ảnh chụp graph và cùng một bo; chế độ `On` không ép khi dò lỗi (C11) | `N87` (ghim thiết bị thu), `N89` (3) | **Một phần** → `R15-7` |
| 3 | CLI chẩn đoán tách `stored_mute`, `effective_mute`, `capture_confirmed` và các trường khác, thiếu dữ liệu thì báo `unknown` | Không có | **Mới** → gộp vào `R15-1` |
| 3 | Chuyển cả bridge sang dịch vụ người dùng | — | Bản trả lời không khuyên; không thành việc |

Tóm lại: 0 việc trùng, 8 việc trùng một phần, 6 việc mới, 1 việc không thành việc.

## 4. Đề xuất R15

`R15-1` và `R15-2` đứng đầu vì cả hai thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), và phần sửa mã làm được ngay, không chờ phần cứng:

- `R15-1`: một lần cập nhật hỏng giữa chừng có thể để cốc không còn trang mà vẫn báo thành công, và quay lui không chạy (C5, C6). Mọi bản sửa sau này đều lên cốc qua `update.sh`.
- `R15-2`: cốc cắm điện tường, nên mất điện là chuyện thường. Gỡ ghép đôi không bền (C3) còn là chuyện quyền riêng tư: cốc có thể tự nối lại PC người dùng vừa gỡ.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R15-1 | Cập nhật cốc không báo thành công giả: `--health` thoát khác 0 khi không đạt tiêu chí máy đọc được và tách các trường trạng thái; `swap_payload` kiểm lỗi từng bước tường minh; khởi động lại lỗi thì quay lui; `install.sh` dọn cả tệp ẩn | Không | Lấy lên lộ trình: **`N91`** |
| R15-2 | Trạng thái bridge bền qua mất điện: `fsync` thư mục sau `rename`; gỡ ghép đôi chỉ báo xong khi tệp đã xoá bền; thiếu định danh trên cốc đã ghép đôi thì báo lỗi; thử cắt điện trên Pi. Chuyển token phiên sang `RuntimeDirectory` (C1) là tuỳ chọn: token sinh lại mỗi lần khởi động nên tệp cũ không gây sai, còn đường cũ được hơn chục script, test và tài liệu dưới `deploy/cup/`, `scripts/`, `crates/liva-cup-bridge/` đọc | Sửa mã và test: không. Thử cắt điện: cần Pi | Lấy lên lộ trình: **`N92`** |
| R15-3 | Bố trí ảnh cho cốc chịu mất điện: `overlayroot` cấu hình tường minh, phân vùng ext4 riêng cho dữ liệu với `RequiresMountsFor`, log trong RAM, microSD High Endurance, nút nguồn ra vỏ; thử 20 lần cắt điện chia 5 nhóm | Cần Pi, thẻ nhớ và vỏ | Chờ; làm khi dựng ảnh cho cốc lắp đủ, trước `N83` |
| R15-4 | Cách cài và cập nhật: ảnh Trixie gốc cộng `install.sh`; hai thư mục bản ứng dụng có chữ ký `ssh-keygen -Y`; bộ chọn bản ngoài bridge; quay lui khi bản mới không vẽ được Lyra | Phần ký và bộ chọn: không. Thử quay lui: cần Pi | Chờ; sau `N91` |
| R15-5 | Gói web chỉ mang tài sản được phép: danh sách cho phép, kiểm lúc đóng gói hoặc trong `scripts/check-ui-dist.mjs`; model riêng đi luồng riêng, không nằm trong gói công khai | Không | Chờ; nhỏ, nên làm cùng `N91` hoặc trước lần đầu đưa cốc cho người khác |
| R15-6 | Ranh giới quyền bridge – phiên desktop theo bản trả lời: hai dịch vụ người dùng (dịch vụ âm gộp phần thu của `N86` với âm lượng và dò thiết bị của `N89`; guard kiosk của `N88`), nối với bridge qua Unix socket có kiểm `SO_PEERCRED`, không bật linger | Mã và test trên VM Linux: không. Phiên `B4` thật: cần Pi | Đề xuất cách làm cho `N86`, `N88`, `N89`; vẫn chờ chọn khi làm |
| R15-7 | AEC phần cứng chỉ quảng bá khi sink và nguồn cùng một bo XVF3800 trong cùng một ảnh chụp; chế độ `On` không ép khi dò lỗi hay quá hạn | Kiểm cùng bo: cần XVF3800 | Chờ; làm cùng `N87` hoặc `N89` |
| R15-8 | Sửa checklist bring-up bước 4 và chú thích đầu `scripts/cup-pair.mjs`: trang Cốc có form ghép đôi bằng bàn phím USB | Không | Chờ; nhỏ, làm cùng PR nào chạm `deploy/cup/` |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có mấy phần chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người làm đọc thẳng bản trả lời:

- **Câu 1, ma trận cắt điện:** các thời điểm cắt (lúc khởi động, lúc ghi trạng thái, lúc cập nhật, lúc đang nói), cách ghi kết quả từng lần, và phép tính số lần thử cần cho từng mức tin cậy.
- **Câu 1, bố trí thẻ nhớ:** cách chia phân vùng, drop-in `RequiresMountsFor`, các thư mục phải ghi được khi root chỉ đọc.
- **Câu 2, quy trình ảnh:** các bước Imager → `install.sh` → gói đã ký; trạng thái bộ chọn bản; các ca thử quay lui.
- **Câu 3, lệnh kiểm bối cảnh và ma trận thử:** bộ lệnh `systemctl show`, `loginctl`, `systemd-run --user` để đối chiếu bối cảnh trên VM hay Pi thử; các ca thử hai UID, hai XVF, kill từng tầng, đăng xuất khi còn SSH; danh sách số cần đo trên máy thật.

## 6. Không lấy từ bản trả lời

- **Các con số đề xuất** gắn nhãn (ước): nhịp điều khiển 250 ms, quyền thu 1 s, giới hạn khung 4 KiB, khung 320 mẫu. Chúng là điểm bắt đầu khi làm, chưa thành điều kiện nghiệm thu cho tới lần đo đầu.
- **Hợp đồng IPC chi tiết:** đường `/run/liva-cup-io`, nhóm `liva-cup-io`, tên dịch vụ `liva-cup-audio`/`liva-cup-kiosk`, tên thông điệp `Hello`, `Welcome`, `CaptureGrant`, `Revoke`. Người làm `N86` tự chốt cấu trúc.
- **Khoá mic sau mọi lần bridge khởi động lại trên cốc đã cấp phát:** người dùng sẽ phải bấm nút sau mỗi lần mất điện hay bridge sập. Đây là đánh đổi trải nghiệm, nên chỉ ghi vào `N90` như một lựa chọn; chủ dự án quyết khi làm, cùng với cách xử lý lần chạy đầu.
- **RAUC, SWUpdate, Mender, A/B cả hệ điều hành:** bản trả lời so sánh nhưng không chọn cho v1.
- **Con số "20.000 giờ" của Kingston:** trang nguồn chặn truy cập, chưa kiểm.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N91`, `N92`, ghi chú thêm ở `N86`, `N88`, `N89`, `N90` và Mốc 4
- [25-doi-chieu-hoi-dap-astra-dot3-coc.md](./25-doi-chieu-hoi-dap-astra-dot3-coc.md) — đợt 3; đề xuất `R14`, trong đó `R14-4` (`N86`) được bổ sung ở `R15-6`
- [24-doi-chieu-hoi-dap-astra-dot2-coc.md](./24-doi-chieu-hoi-dap-astra-dot2-coc.md) — đợt 2; đề xuất `R13`
- [23-doi-chieu-hoi-dap-astra-coc-3d.md](./23-doi-chieu-hoi-dap-astra-coc-3d.md) — đợt 1; đề xuất `R12`
- [17-kho-khan-tung-phan-lyra.md](./17-kho-khan-tung-phan-lyra.md) — đã nêu trước hệ tệp phủ và thử rút điện 20 lần
- [16-nghien-cuu-toan-bo-lyra.md](./16-nghien-cuu-toan-bo-lyra.md) — mô tả `update.sh` tự quay lui, đúng một phần (C5)
