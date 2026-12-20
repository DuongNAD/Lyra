---
title: "Đề xuất (20/12/2026): có nên làm app native riêng cho Cốc trên Pi 5 — chưa nên trước bản đầu; giữ trang Cốc trong Chromium, thêm tiến trình nhỏ trong phiên người dùng; kèm số đo Pi ngày 20/12 (N84, N89)"
updated: 2026-12-20
commit: d9f72d63
status: living
covers:
  - deploy/cup/kiosk-autostart.sh
  - deploy/cup/liva-cup-bridge.service
  - liva-ui/src/cup/cupRenderProfile.ts
  - crates/liva-cup-bridge/src/offline_mode.rs
  - crates/liva-cup-bridge/src/health.rs
---

# Đề xuất: có nên làm app native riêng cho Cốc trên Pi 5

Ngày 20/12/2026 chủ dự án hỏi có nên dựng một app desktop chạy thẳng trên Pi 5 để tận dụng và tối ưu phần cứng, thay cho trang Cốc chạy trong Chromium. Tài liệu này ghi câu trả lời của lead, các số đo làm căn cứ và điều kiện để xem lại. Đây là đề xuất, chưa phải việc trong lộ trình; không thêm hàng `N` nào.

**Trả lời ngắn:** chưa nên trước bản đầu (hạn 28/02/2027). Số đo cho thấy phần vẽ không phải nút thắt: Lyra đã chạm trần FPS do ta tự đặt, GPU còn rảnh nhiều. Các lỗi thật của Cốc hiện nay nằm ở ranh giới giữa dịch vụ hệ thống và phiên người dùng (âm thanh, kiosk), và sửa được bằng một tiến trình nhỏ chạy trong phiên người dùng mà không cần viết lại phần vẽ.

## 1. Cốc vẽ Lyra thế nào hôm nay (trên `main` tại `d9f72d63`)

- Trang `cup.html` chạy trong Chromium chế độ kiosk: `deploy/cup/kiosk-autostart.sh:166` gọi `exec "$CHROMIUM_BIN"`.
- `liva-cup-bridge` (Rust) chạy dưới dạng dịch vụ hệ thống, user riêng `liva` (`deploy/cup/liva-cup-bridge.service:8`) với `ProtectHome=true` (`deploy/cup/liva-cup-bridge.service:27`). Trang nói chuyện với bridge qua WebSocket `127.0.0.1:9444`.
- Hồ sơ hiển thị `pi` giới hạn 30 FPS: `liva-ui/src/cup/cupRenderProfile.ts:50` (`CUP_PI_MAX_FPS = 30`).
- Toàn bộ phần nhân vật (VRM, MToon, tóc lò xo, clip VRMA, khẩu hình, biểu cảm) là mã TypeScript trong `liva-ui`, dùng chung với bản desktop.

## 2. Số đo làm căn cứ

Mọi số dưới đây đo trên Pi 5 8 GB, Raspberry Pi OS Trixie, **chưa cắm màn thật** (Chromium vẽ ra màn ảo của labwc). Chưa có số nào trên màn DFR1262 hay khi đang thu và phát âm thanh.

| Ngày | Nguồn (hub) | Kết quả |
|---|---|---|
| 14/12 | `test_runs/lead_PI_BELLATRIX_1412.md` | Vẽ 2–3 ms mỗi khung, GPU bận khoảng 18 %. MSAA gần như không tốn thêm. Chạy bền 10 phút kèm 2 nhân CPU bận 100 %: cao nhất 59,8 °C, `throttled=0x0`. |
| 15/12 | `test_runs/lead_PI_K232_1512.md` | 24/24 ô đo đạt khoảng 29,8 FPS (đúng trần 30). Nâng trần lên 50 FPS kèm ép 2 nhân CPU: 4/4 đạt, cao nhất 60,9 °C. Chạy bền 30 phút: cao nhất 56 °C, `0x0`. |
| 20/12 | mục 6 của tài liệu này | Bản `main` `d9f72d63`, trang Cốc đang mở, bridge không nối được PC: Chromium chiếm khoảng 788 MiB (tổng PSS mọi tiến trình), bridge khoảng 6,8 MB (RSS); cả máy dùng 1 204/8 062 MiB; CPU rảnh khoảng 89 %; 45 °C. |

Đọc số: Lyra đã chạy đúng trần ta tự đặt, còn dư cả GPU lẫn nhiệt để nâng trần. App native không làm Lyra mượt hơn thấy được chừng nào trần còn là 30 FPS. Lợi rõ nhất của app native là bớt phần RAM của Chromium (khoảng 0,8 GB trên 8 GB), mà RAM hiện chưa thiếu.

## 3. Các phương án

| Phương án | Làm gì | Công sức | Rủi ro | Lợi ích đã đo được |
|---|---|---|---|---|
| **A. Giữ nguyên** | Chromium kiosk + bridge dịch vụ hệ thống | 0 | Lỗi ranh giới phiên còn đó (mục 6.1) | Không đổi |
| **B. A + tiến trình nhỏ trong phiên người dùng** | Giữ trang Cốc; thêm một tiến trình Rust chạy như user service của phiên kiosk, lo âm thanh (PipeWire) và trông kiosk; bridge gọi qua Unix socket | Nhỏ, đã nằm trong `N86`, `N88`, `N89` | Thêm một tiến trình phải cài và cập nhật | Sửa đúng lỗi đo được ở mục 6.1 |
| **C. Tauri (WebKitGTK)** | Bọc cùng mã web trong Tauri | Vừa | Đổi engine trình duyệt: phải đo lại toàn bộ (WebGL, chính sách media, FPS); chưa có số nào của WebKitGTK trên Pi | Chưa đo |
| **D. App native** | Viết lại bộ vẽ VRM bằng Rust (wgpu/Bevy) hoặc C++ | Rất lớn: viết lại MToon, tóc lò xo, VRMA, khẩu hình, biểu cảm | Hai bộ mã nhân vật (desktop và Cốc) lệch nhau; trễ hạn 28/02/2027 | RAM (ước khoảng 0,8 GB), khởi động lạnh; chưa đo |

Phương án B là kiến trúc Astra đề xuất ở đợt 4: giữ bridge hệ thống, thêm hai user service (âm thanh cho `N86` + `N89`, trông kiosk cho `N88`), nói chuyện qua Unix socket có kiểm `SO_PEERCRED`, không bật linger. Xem [tài liệu 26](./26-doi-chieu-hoi-dap-astra-dot4-coc.md).

## 4. Đề xuất

1. Trước bản đầu: **A + B**. B không phải việc mới; làm qua các hàng đang mở `N86`, `N88`, `N89`. Không làm C hay D.
2. Tận dụng phần cứng theo cách rẻ, trong khuôn hiện tại (mỗi mục cần đo lại trên màn thật trước khi đổi mặc định):
   - nâng trần FPS hồ sơ `pi` từ 30 lên 50 khi màn DFR1262 về (đã đạt trên màn ảo ngày 15/12);
   - bật MSAA mặc định cho hồ sơ `pi` (ngày 14/12 đo thấy gần như không tốn thêm);
   - dùng bản nhân vật nhẹ cho Pi (Bellatrix 0.2.5-pi).
3. Ghi RAM của Chromium, thời gian khởi động lạnh tới khung hình đầu và FPS trong lượt chạy 8 giờ của `N83`, để lần xem lại có số thật.

## 5. Khi nào xem lại phương án D

Xem lại khi có ít nhất một trong các số đo sau trên Cốc lắp đủ (màn DFR1262, mic, loa), ngưỡng do chủ dự án chốt:

- FPS trên màn thật thấp hơn cổng FPS của lộ trình, sau khi đã thử các mục ở 4.2;
- RAM rảnh hoặc thời gian khởi động lạnh vượt ngưỡng trong lượt chạy 8 giờ của `N83`;
- cần một việc Chromium không cho làm (ví dụ thu mic không cần thao tác của người dùng, hay độ trễ âm thanh), mà phương án B không giải được.

## 6. Số đo trên Pi ngày 20/12/2026

Bản cài: `liva-cup-bridge` và `liva-cup-asr` dựng bằng `deploy/cup/build-arm64.sh` từ `d9f72d63`, trang Cốc dựng từ cùng commit, cài bằng `deploy/cup/install.sh`. Bản cũ (09/12) được sao lưu trên Pi trước khi cài. Pi chưa gắn mic, loa, màn, nút hay đèn; PC chạy LIVA không bật, nên bridge không nối được PC.

### 6.1 `N89` mục (1): `wpctl` dưới thiết lập của `liva-cup-bridge.service` — **không thấy PipeWire**

Chạy `wpctl` bằng `systemd-run` với đúng các thuộc tính ở phần `[Service]` của unit (`User=liva`, `ProtectHome=true` và các giới hạn còn lại), trong khi phiên kiosk của user `lyra` đang chạy PipeWire:

| Ca | Thiết lập | Mã thoát | Kết quả |
|---|---|---|---|
| A | Đúng unit, không đặt `XDG_RUNTIME_DIR` | 2 | `Could not connect to PipeWire` |
| B | Đúng unit, ép `XDG_RUNTIME_DIR=/run/user/1000` | 2 | `Could not connect to PipeWire` |
| B2 | Đúng unit, `ls /run/user/1000` | 2 | `Permission denied` |
| C | Chỉ `User=liva` (bỏ mọi giới hạn khác) + `XDG_RUNTIME_DIR` | 2 | `Could not connect to PipeWire` |
| C2 | Chỉ `User=liva`, `ls /run/user/1000/pipewire-0` | 2 | `Permission denied` |
| E (đối chứng) | `User=lyra` + `XDG_RUNTIME_DIR` | 0 | `Volume: 1.00` |

Nguyên nhân không chỉ là `ProtectHome=true`: thư mục phiên `/run/user/1000` có quyền `0700` của `lyra`, nên user `liva` không vào được kể cả khi bỏ hết giới hạn của unit. Hệ quả:

- lệnh âm lượng ngoại tuyến (`crates/liva-cup-bridge/src/offline_mode.rs:337`) và phần dò thiết bị âm thanh của `/health` (`crates/liva-cup-bridge/src/health.rs:458`) không tới được PipeWire của phiên kiosk. Bản sửa `KA87` (`#476`) chỉ cho chỉnh âm lượng khi sink mặc định là XVF3800, nên trên Cốc thật lệnh âm lượng sẽ luôn bị từ chối;
- `--health` báo lý do sai: "không thấy wpctl/pactl hoặc chưa có PipeWire đang chạy" (`crates/liva-cup-bridge/src/health.rs:514`), trong khi `wpctl` có cài và PipeWire đang chạy.

Nới `ProtectHome` hay thêm `liva` vào nhóm không đủ, vì quyền nằm ở thư mục phiên. Hướng sửa hợp lý là phương án B ở mục 3: phần gọi PipeWire chạy trong phiên của `lyra`.

### 6.2 `N84` mục (3): trang tự nối lại khi khởi động lại bridge — **đạt 5/5**

Cách đo: thay Chromium kiosk bằng một Chromium cùng cờ, thêm cổng gỡ lỗi chỉ nghe ở `127.0.0.1` của Pi (đi qua đường hầm SSH), theo dõi sự kiện WebSocket của trang qua CDP. Mỗi lượt gọi `systemctl restart liva-cup-bridge`.

| Lượt | WS cũ đóng sau lệnh | Nối lại (bắt tay 101 + khung đầu tiên) sau lệnh | Từ lúc đóng tới lúc nối lại | Lần tải `/cup.html` lấy token | Trang nạp lại |
|---|---|---|---|---|---|
| 1 | 198 ms | 1 724 ms | 1 526 ms | 1 | Không |
| 2 | 220 ms | 1 739 ms | 1 519 ms | 1 | Không |
| 3 | 190 ms | 1 712 ms | 1 522 ms | 1 | Không |
| 4 | 207 ms | 1 714 ms | 1 507 ms | 1 | Không |
| 5 | 215 ms | 1 718 ms | 1 503 ms | 1 | Không |

Mỗi lượt trang tạo 2 WebSocket mới, chỉ cái thứ hai bắt tay được (101). Chưa đo ca bridge tắt lâu hơn mức thử nhanh (backoff thưa 30 s).

Bẫy khi đo: thuộc tính `data-connection` trên trang là trạng thái **bridge → PC** do bridge báo về, không phải trạng thái WebSocket cục bộ. Khi PC không bật, nó đứng ở `reconnecting` dù trang và bridge vẫn nối bình thường. Muốn đo WebSocket cục bộ thì theo dõi sự kiện mạng, như trên.

### 6.3 Tự kiểm và chạy bền

- `liva-cup-selftest --non-interactive` với cờ bỏ qua màn, âm thanh, nút, đèn: 7/7 bước xong, 2 PASS (nhiệt 47,7 °C, `0x0`; `--health`), 5 SKIP, 0 FAIL. Bước `--health` báo PASS dù bridge không tới được PC, đúng lỗi `--health` luôn thoát 0 mà `N91` sửa (PR `#471` đang mở).
- `deploy/cup/soak.sh` của `main`, 3 phút, 18 mẫu mỗi 10 s, khởi động lại bridge ở giây 65: rc 0; SoC 46,6 / 48,5 / 49,9 °C (thấp nhất / trung bình / cao nhất), `throttled=0x0` suốt lượt; Chromium p95 52,4 % CPU, RSS cao nhất 1 574,3 MiB; bridge p95 0,3 % CPU, RSS cao nhất 11,1 MiB; RAM khả dụng thấp nhất 6 925 MiB. RSS của Chromium cộng cả trang dùng chung giữa các tiến trình nên lớn hơn con số PSS khoảng 788 MiB ở mục 2.
- Cùng lượt đó với `soak.sh` của PR `#503` (LC06): ở mẫu ngay sau khi bridge khởi động lại, bản `main` tính bridge 0,3 % CPU, bản `#503` bỏ qua PID chưa có mốc và ghi 0,0 %; phù hợp với cách sửa của `#503`, nhưng bridge gần như rảnh nên khác biệt nhỏ.

## 7. Ngoài phạm vi

- Không đề xuất đổi engine trình duyệt hay viết lại bộ vẽ trong lộ trình hiện tại.
- Không đo trên màn thật, mic hay loa: chưa có phần cứng.

## Liên quan

- [Lộ trình](./01-lo-trinh.md): `N83`, `N84`, `N86`, `N88`, `N89`, `N91`
- [Tài liệu 25](./25-doi-chieu-hoi-dap-astra-dot3-coc.md): kiosk tự hồi, âm lượng tới đúng phiên PipeWire
- [Tài liệu 26](./26-doi-chieu-hoi-dap-astra-dot4-coc.md): ranh giới dịch vụ hệ thống và phiên người dùng
- [Thành phần `liva-cup-bridge`](../02-thanh-phan/10-liva-cup-bridge.md)
