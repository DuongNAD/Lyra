# Hướng dẫn đo Raspberry Pi 5 bằng một lệnh (`KA20` — `PI-BENCH-ONE-COMMAND`)

Tài liệu một trang dành cho chủ dự án vào ngày bật Raspberry Pi 5 (cắm màn cốc thật `1080×2400 @ 50 Hz`, nguồn `27 W`, Active Cooler đã gắn, chỉ chạy khi có mặt và phát `ASSIGN PI-ON`).

## 1. Chuẩn bị nhanh trên Pi 5 (2 phút)

1. Đảm bảo bản web mới đã build (`npm run build:ui`) và chép sang `/tmp/td11-bench/web/` (không đè `/opt/liva-cup/web/`), các tệp `.vrm` nằm trong `/tmp/td11-bench/models/`, và `deploy/cup/soak.sh` đã chép sang `/tmp/td11-bench/soak.sh` (`chmod +x`).
2. Kiểm tra trên Pi: `vcgencmd get_throttled` phải trả `throttled=0x0` và nhiệt nền `< 60 °C`.
3. Mở đường hầm CDP **chỉ loopback** từ máy Mac/PC sang Pi (giữ cửa sổ terminal này mở suốt buổi đo; tuyệt đối không mở `0.0.0.0`):

```bash
ssh -N -L 9222:127.0.0.1:9222 lyra@lyra-cup.local
```

## 2. Một lệnh chạy toàn bộ buổi đo (~75 phút — `staged`)

Chạy từ thư mục gốc repo trên máy Mac/PC:

```bash
npm run pi:bench -- \
  --preset staged \
  --cdp http://127.0.0.1:9222 \
  --pi-host lyra@lyra-cup.local \
  --hz 50 \
  --with-avatar-qa \
  --work-dir .tmp/pi-k232 \
  --out-report "G:/My Drive/LIVA_Agent_Hub/test_runs/liva-case_K232_PI_report.md"
```

Lệnh này tự động chạy lần lượt:
1. Khảo sát WebGL2 `K8-CAP1..6` (dừng ngay nếu phát hiện SwiftShader thay vì V3D hardware).
2. Quét ma trận model (`to15`, `k184`, `ka10-1k-pi`) × khử răng cưa (`off|msaa|fxaa`) × tỉ lệ dựng (`1|0.85|0.75`) × khung (`full|bust`) × nhép môi (`rms|phoneme`), gọi `scripts/cup-frame-trace.mjs --cdp`.
3. Kiểm tra nạp lại trang 10 lần trên cùng tab (`KA24`, phát hiện rò GPU/FPS > 10% hoặc rò worker).
4. Cổng 2 (`180 s`, `FPS TB ≥ 24,5`, `p95 ≤ 42 ms`) và Cổng 3 Soak (`deploy/cup/soak.sh --minutes 30 --fail-on-throttle`).
5. Lớp tự kiểm avatar `KA22` (số) và `KA23` (ảnh, nếu có trên nhánh), gộp vào cùng báo cáo Markdown và tự đề xuất cấu hình thắng cuộc.

## 3. Một lệnh chốt trần khung & MSAA (Phần 5 — `ka25-matrix`)

Dùng khi màn cốc thật `50 Hz` đã cắm và nhánh `KA25` đã gộp vào `main`:

```bash
npm run pi:bench -- \
  --preset ka25-matrix \
  --cdp http://127.0.0.1:9222 \
  --pi-host lyra@lyra-cup.local \
  --hz 50 \
  --cpu-stress 2 \
  --soak-seconds 600 \
  --work-dir .tmp/pi-ka25 \
  --out-report "G:/My Drive/LIVA_Agent_Hub/test_runs/liva-case_K232_PI_report.md"
```

Mỗi ô trong 4 ô (`maxfps ∈ {30, 50}` × `aa ∈ {msaa, off}`): tự khởi động lại Chromium + xoá `Default/Cache`, xác minh VRM thật bằng `drawCalls > 0`, chạy bền `10 phút` kèm `2 nhân CPU 100%`, lấy mẫu nhiệt mỗi `30 s`, tự dọn tiến trình stress trong `finally`, và chọn ô thắng đạt Cổng 1/2 với nhiệt `≤ 75 °C`.

## 4. Tiếp tục khi đứt kết nối (`--resume`) & Chạy khô trên PC (`--dry-run`)

- **Đứt SSH/mạng giữa chừng:** giữ nguyên `--work-dir` và thêm cờ `--resume` — kịch bản đọc `state.json` (ghi nguyên tử sau mỗi bước) và chạy tiếp đúng ô còn thiếu, không đo lại ô đã xong.
- **Chạy thử khô trên PC (không bật Pi, không gọi SSH):**

```bash
npm run pi:bench -- --dry-run --work-dir .tmp/ka20-dryrun --out-report .tmp/ka20-dryrun/report.md
```

## 5. An toàn nhiệt & tắt Pi sau khi đo

- **Ngưỡng nhiệt cứng:** kịch bản tự động **dừng khẩn cấp ngay khi SoC `≥ 80 °C`** (`exit 2`), vẫn xuất đủ báo cáo các ô đã đo; ô thắng chỉ được khuyến nghị khi **`≤ 75 °C`** và **`throttled=0x0`**.
- **Tắt Pi bắt buộc sau buổi đo:** đóng terminal đường hầm `9222`, dọn `/tmp/td11-bench`, chạy `sudo shutdown -h now` trên Pi và đợi đèn xanh tắt hẳn rồi mới rút nguồn `27 W`.
