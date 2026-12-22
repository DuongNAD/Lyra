---
title: "Crate liva-cup-bridge: cầu nối cốc Lyra trên Raspberry Pi"
updated: 2026-12-23
commit: 2f23a7da
status: living
covers:
  - crates/liva-cup-bridge/Cargo.toml
  - crates/liva-cup-bridge/src/main.rs
  - crates/liva-cup-bridge/src/lib.rs
  - crates/liva-cup-bridge/src/discovery.rs
  - crates/liva-cup-bridge/src/local_ws.rs
  - crates/liva-cup-bridge/src/wake_mode.rs
  - crates/liva-cup-bridge/src/upstream.rs
  - crates/liva-cup-bridge/src/store.rs
  - crates/liva-cup-bridge/src/protocol.rs
  - crates/liva-cup-bridge/src/mcp.rs
  - crates/liva-cup-bridge/src/mute.rs
  - crates/liva-cup-bridge/src/offline_command.rs
  - crates/liva-cup-bridge/src/offline_mode.rs
  - crates/liva-cup-bridge/src/pairing_clap.rs
  - crates/liva-cup-bridge/src/wled.rs
  - crates/liva-cup-bridge/src/health.rs
  - crates/liva-cup-bridge/src/session_audio.rs
  - crates/liva-cup-bridge/src/static_files.rs
---

# Crate `liva-cup-bridge`: cầu nối cốc Lyra trên Raspberry Pi

`crates/liva-cup-bridge` (binary `liva-cup-bridge`, edition 2024, `#![forbid(unsafe_code)]`) là tiến trình nền chạy trên Raspberry Pi 5 bên trong "Lyra trong cốc". Cầu nối giữ kênh TLS 1.3 mTLS bền vững tới lõi LIVA trên máy tính, phục vụ giao diện `cup.html` + WebSocket cục bộ trên loopback `127.0.0.1:9444`, xử lý ghép đôi SPAKE2, chạy máy chủ MCP cục bộ điều khiển LED WLED/biểu cảm avatar, quản lý nút tắt mic phần cứng GPIO, và cung cấp chế độ kiểm tra sức khoẻ chỉ-đọc `--health`. Tài liệu này mô tả hiện trạng tại commit `a85000a3` (gộp K223 `da756477`, KM7 `88ee1a57`, K252 chế độ lệnh ngoại tuyến sidecar ASR và K251 cổng camera ghép đôi bằng từ đánh thức + vỗ tay 2 cái).

## 1. Vai trò và sơ đồ luồng

```
┌──────────────────────────────── Raspberry Pi 5 (Cốc Lyra) ────────────────────────────────┐
│                                                                                           │
│  Chromium kiosk (cup.html)                                                                │
│    │  1) HTTP GET /cup.html -> static_files.rs (tiêm <meta name="liva-cup-token">)        │
│    │  2) WS ws://127.0.0.1:9444/ws (Sec-WebSocket-Protocol: liva-cup-v1, liva-token.<T>)  │
│    ▼                                                                                      │
│  local_ws.rs (chỉ loopback 127.0.0.1 / ::1, giới hạn max_clients)                         │
│    ├── Lệnh điều khiển JSON (pair_submit, unpair, mcp_ui_response)                        │
│    ├── Khung nhị phân Body Link (validate_relay_frame + chặn MIC_IN khi mic_muted=true)   │
│    ▼                                                                                      │
│  liva-cup-bridge (lib.rs)                                                                 │
│    ├── store.rs     : cup_identity.json, paired_server.json, mic_mute_state.json (0600)   │
│    ├── mute.rs      : nút GPIO vật lý (chống rung 40 ms) -> cắt MIC_IN + LED đỏ tĩnh      │
│    ├── mcp.rs       : JSON-RPC 2.0 trên khung 0x30 (uỷ quyền UI qua UiMcpBroker)          │
│    ├── wled.rs      : HTTP LAN tới ESP32 WLED (chỉ /json/state, /json/info, sáng <= 128)  │
│    ├── discovery.rs : tự dò LAN 2 tầng (pinned/ARP + /24) ghim server_fp khi LIVA đổi IP  │
│    └── upstream.rs  : tự nối lại backoff + jitter, heartbeat PING/PONG, SPAKE2 pairing    │
│           │                                                                               │
└───────────┼───────────────────────────────────────────────────────────────────────────────┘
            │ TLS 1.3 mTLS (ALPN liva-body-link/1, ghim vân tay SHA-256 hai chiều)
            ▼
  liva-native-core (liva-native-core/src/cup/server.rs, mặc định :9443)
```

- Điểm khởi chạy thư viện: `crates/liva-cup-bridge/src/lib.rs#BridgeServer::start` (và `BridgeServer::start_with_mute_button` cho kiểm thử) trả về `BridgeHandle` (`local_addr`, `cup_fingerprint`, `session_token`, `is_mic_muted`, `shutdown`). **[OK]**
- Lọc log chống rò bí mật: `crates/liva-cup-bridge/src/lib.rs#SafeBridgeFilter::from_spec` và `crates/liva-cup-bridge/src/lib.rs#is_blocked_log_target` chặn log mức thấp từ các crate mạng/WS (`tokio_tungstenite`, `tungstenite`, `hyper`, `rustls`) để không bao giờ ghi header `Sec-WebSocket-Protocol` chứa token phiên ra log. **[OK]**

## 2. Chuyển tiếp khung và ranh giới bảo mật cục bộ (`local_ws.rs`, `protocol.rs`, `static_files.rs`)

- **Chỉ lắng nghe loopback:** `crates/liva-cup-bridge/src/upstream.rs#ensure_loopback_bind` từ chối khởi động nếu `--ws-bind` không phải loopback; `crates/liva-cup-bridge/src/local_ws.rs#is_allowed_peer_ip` kiểm lại IP kết nối đến. Giới hạn tải gồm `MAX_CONCURRENT_HTTP_CONNS = 32`, `HTTP_HEADER_READ_TIMEOUT = 5 s`, `MAX_CONCURRENT_STATIC_READS = 4`, `MAX_CUP_HTML_BYTES = 1 MiB`, `MAX_STATIC_FILE_BYTES = 64 MiB`, `MAX_CONTROL_TEXT_BYTES = 16 KiB` (`crates/liva-cup-bridge/src/local_ws.rs#MAX_CONCURRENT_HTTP_CONNS`, `crates/liva-cup-bridge/src/protocol.rs#MAX_CONTROL_TEXT_BYTES`). **[OK]**
- **Xác thực WebSocket cục bộ (Phương án A):**
  - Khi phục vụ `/cup.html`, `crates/liva-cup-bridge/src/static_files.rs#StaticWebDir::resolve_safe_path` chặn path traversal / symlink thoát gốc, `crates/liva-cup-bridge/src/static_files.rs#inject_cup_token_meta` tiêm `<meta name="liva-cup-token" content="...">` vào `<head>`, và `crates/liva-cup-bridge/src/local_ws.rs#build_cup_html_csp` gắn header `Content-Security-Policy` (`frame-ancestors 'none'; object-src 'none'; base-uri 'none'; connect-src` khoá loopback cổng cầu nối, `SEC-CUP-04`).
  - Kết nối `WS_PATH = "/ws"` kiểm đồng bộ `Host` và `Origin` (hỗ trợ `http://127.0.0.1:<port>`, `http://localhost:<port>`, và `http://[::1]:<port>` khi bind IPv6, `SEC-CUP-04`) và bắt buộc gửi subprotocol `WS_SUBPROTOCOL = "liva-cup-v1"` kèm `WS_TOKEN_PREFIX = "liva-token."` khớp `crates/liva-cup-bridge/src/store.rs#ct_eq_str` (so sánh hằng thời gian); không nhận token trên query string. **[OK]**
- **Danh sách cho phép khung nhị phân theo chiều (`crates/liva-cup-bridge/src/protocol.rs#validate_relay_frame`):**
  - Chiều web → LIVA (`is_allowed_web_to_liva`, `crates/liva-cup-bridge/src/protocol.rs:226`): **chỉ** cho phép `MIC_IN` (`0x01`), `ACK_PLAYING` (`0x04`), `PRESENCE` (`0x21`); khi nút phần cứng đang khoá mic (`crates/liva-cup-bridge/src/mute.rs#should_block_relay_frame`), mọi khung `MIC_IN` bị thả cứng ngay tại cầu nối.
  - Chiều LIVA → web (`is_allowed_liva_to_web`, `crates/liva-cup-bridge/src/protocol.rs:236`): chỉ cho phép `SPEAKER_OUT` (`0x02`), `FLUSH` (`0x03`), `VISEME` (`0x06`), `STATE` (`0x20`), `ERROR` (`0x14`).
  - Khung quản trị (`HELLO`, `HELLO_ACK`, `PING`, `PONG`, `PAIR_*`) do `upstream.rs` tự xử lý, không chuyển tiếp qua WebSocket trình duyệt. **[OK]**
- **Kênh điều khiển JSON văn bản (`BridgeControlEvent`, `ClientControlCommand`):** báo trạng thái `ConnectionState` (`unpaired`, `connecting`, `connected`, `reconnecting`) kèm cờ `mic_muted`, `hardware_aec` và danh sách `capabilities` đang quảng bá trong gói `HELLO` của phiên hiện tại (fail-closed `false` / `[]` khi chưa kết nối hoặc đang nối lại, khớp hợp đồng `CupControlStatusInbound` ở `liva-ui/src/cup/CupTransport.ts`), thông báo trạng thái & kết quả lệnh ngoại tuyến (`OfflineModeStatus`, `OfflineCommandResult`), nhận `pair_submit` / `unpair` / `mcp_ui_response` từ trang web, và điều phối cổng camera ghép đôi cục bộ `pairing_camera_arm` / `pairing_camera_open` / `pairing_camera_close` cùng 2 lệnh phản hồi `pairing_wake_detected` / `pairing_camera_cancel` (`crates/liva-cup-bridge/src/protocol.rs#PairingCameraSource`, `crates/liva-cup-bridge/src/protocol.rs#PairingCameraCloseReason`, `K251`). **[OK]**
- **Cổng camera ghép đôi bằng từ đánh thức + vỗ tay 2 cái (`crates/liva-cup-bridge/src/pairing_clap.rs`, `K251` / `QD-K251-CAM-1412`):** **[OK]** — khi Cốc ở trạng thái `unpaired`, camera vẫn tắt cứng; chỉ khi đồng thời `connection == Unpaired`, `!paired`, `!mic_muted` và không trong `cooldown` (`CLAP_COOLDOWN_MS = 3 000 ms`), tín hiệu từ đánh thức cục bộ (`ClientControlCommand::PairingWakeDetected` từ `cup.html` hoặc `BridgeHandle::notify_pairing_wake`) mới mở cửa sổ chờ `PAIR_CLAP_WINDOW_MS = 5 000 ms` (`PairingCameraArm`). Trong cửa sổ này, `crates/liva-cup-bridge/src/local_ws.rs` giữ khung `MIC_IN` 100% cục bộ (không đẩy sang `upstream` khi chưa ghép đôi) và đưa qua bộ lọc thuần DSP 16 kHz `crates/liva-cup-bridge/src/pairing_clap.rs#DoubleClapDetector::push_samples_i16` (thông dải `1 000–4 500 Hz`, trừ nền thích nghi `>= 12 dB`, đỉnh `>= -24 dBFS`, suy giảm `< 30%` trong `<= 90 ms`, khoảng cách 2 tiếng `180..=700 ms`, khoảng lặng `>= 80 ms`, lọc tiếng nói/đóng cửa/gõ phím). Khi khớp 2 tiếng vỗ tay — hoặc kích hoạt nguồn mở rộng nút vòng tay `BridgeHandle::trigger_pairing_wrist_button` (`source: "wrist_button"`) — máy trạng thái `crates/liva-cup-bridge/src/pairing_clap.rs#PairingCameraGate::on_audio_pcm16_le` phát `PairingCameraOpen` với trần cứng `<= 120 000 ms` (`MAX_PAIR_CAMERA_TTL_MS`). Mọi thay đổi sang `paired == true`, `mic_muted == true`, `PairingCameraCancel`, hoặc hết hạn đều đóng ngay qua `PairingCameraClose`. **[OK]**

## 3. Kết nối ngược dòng và ghép đôi (`upstream.rs`)

- `crates/liva-cup-bridge/src/upstream.rs#run_upstream_manager` đọc hồ sơ đã ghép từ `BridgeStore::load_paired_server`:
  - Khi chưa ghép (`ConnectionState::Unpaired`): chờ lệnh `UpstreamCommand::PairSubmit` từ giao diện, mở kết nối TLS 1.3 ghim vân tay máy chủ (`ServerCertPolicy::Pinned`), thực hiện SPAKE2 qua `liva_body_link::ClientPairingSession`, lưu `PairedServerRecord` xuống đĩa quyền `0600` rồi chuyển sang phiên chính.
  - Khi đã ghép: tự động nối lại theo cấp số nhân có jitter (`crates/liva-cup-bridge/src/upstream.rs#compute_backoff_with_jitter`, sàn `MIN_BACKOFF_FLOOR = 250 ms`), gửi `HELLO` với capability `CUP_MCP_CAPABILITY = "mcp_2024_11_05"`, `CAPABILITY_MIC_STATUS`, và tuỳ điều kiện `CAPABILITY_HARDWARE_AEC = "hardware_aec"` (`crates/liva-cup-bridge/src/health.rs#decide_hardware_aec`: dò lại cặp `node.name` sink/source mặc định trong `spawn_blocking` có timeout `1,5 s` ngay trước mỗi `HELLO`, fail-closed khi dò lỗi hoặc không khớp XVF3800, cấu hình qua `--hardware-aec auto|off|on`), giữ sống bằng `PING`/`PONG` mỗi `10 s` (ngắt sau 3 nhịp lỡ = `30 s`, `crates/liva-cup-bridge/src/upstream.rs#HEARTBEAT_INTERVAL`, `crates/liva-cup-bridge/src/upstream.rs#HEARTBEAT_MISS_TIMEOUT`).
  - Mọi lần ghi khung TLS lên LIVA (`write_protocol_message` và nhánh `RelayFromWeb`) có trần `crates/liva-cup-bridge/src/upstream.rs#UPSTREAM_WRITE_TIMEOUT` (`2 s`, khớp `session_write_timeout` phía máy chủ); quá hạn thì phiên kết thúc như mọi lỗi ghi (`SessionOutcome::Disconnected`, không fatal) rồi nối lại, nên kết nối nửa mở không còn treo vòng phiên tới khi kernel bỏ retransmit. `shutdown()` khi rời phiên có trần `crates/liva-cup-bridge/src/upstream.rs#UPSTREAM_SHUTDOWN_TIMEOUT` (`500 ms`) *(LD01-01)*. **[OK]**
  - Khi người dùng gửi `unpair` (`UpstreamCommand::Unpair`, `SessionOutcome::ResetAndUnpair`): gọi `BridgeStore::delete_paired_server` (có `fsync_dir`); **chỉ** chuyển về `Unpaired` khi xoá thành công, còn nếu xoá lỗi thì **giữ nguyên `paired`** và phát `PairingResult { ok: false, error_code: "unpair_failed" }`. Riêng `UnpairedByServer` (PC đã thu hồi token) vẫn chuyển `Unpaired` kèm `unpair_cleanup_failed` nếu xoá tệp cũ lỗi. Mọi tệp trạng thái (`cup_identity.json`, `paired_server.json`, `mic_mute_state.json`, `session.token`) đều ghi qua `write_secret_file_atomic` có `fsync_dir` sau `rename`; có `paired_server.json` mà thiếu `cup_identity.json` thì từ chối sinh định danh mới *(KA83 / N92)*. **[OK]**
  - **Đồng bộ LED trạng thái tự động (`upstream.rs`, K223):** khi nhận khung `STATE` (`listening`, `thinking`, `speaking`, `idle`) hoặc `ERROR` (`alert`) chuyển trạng thái mới từ lõi LIVA (và `mic_muted = false`), vòng lặp chuyển tiếp gọi bất đồng bộ `WledClient::post_state` trên `JoinSet` riêng (`led_sync_tasks`) ánh xạ qua `brain_state_to_wled_preset` và dựng payload từ `crates/liva-cup-bridge/src/wled.rs#build_preset_wled_payload`, đồng bộ tức thì cùng viền sáng và bục chân avatar trên `cup.html`. **[OK]**
  - **Tự tìm lại máy chủ LIVA khi đổi IP DHCP (`crates/liva-cup-bridge/src/discovery.rs`, K195):** sau `DEFAULT_DISCOVERY_TRIGGER_FAILURES = 3` lần nối thất bại liên tiếp tới `active_host` (không phải `UnpairedByServer` hay lỗi `fatal`), `DiscoveryScheduler` tách rõ hai nhánh: lỗi từ chối cổng `DialFailureKind::ConnectionRefused` (`ECONNREFUSED`, thường là Lyra đang tắt) chỉ dò **Tầng 1** (`pinned_host` gốc + hàng xóm `/proc/net/arp`, chỉ leo lên `/24` sau `30 phút` bị từ chối liên tục); lỗi hết giờ/không tới được máy `DialFailureKind::TimeoutOrUnreachable` (`timeout`/`EHOSTUNREACH`) mới mở thêm **Tầng 2** (quét phần còn lại trong cùng dải `/24` RFC1918 của Pi, kẹp tối đa `MAX_SUBNET_SCAN_HOSTS = 254` host qua `is_allowed_lan_ipv4`, song song tối đa `16`, timeout TCP `300 ms` / TLS `1 500 ms`), kèm **trần cứng tối đa 1 lần quét đủ `/24` mỗi 30 phút** (`DEFAULT_FULL_SUBNET_SCAN_MIN_INTERVAL`) và cooldown Tầng 1 tăng bậc `60 s → 300 s`. Hàm `probe_candidate_tls` chỉ bắt tay TLS 1.3 ghim `ServerCertPolicy::Pinned(server_fp)` + kiểm ALPN `"liva-body-link/1"` rồi gửi TLS `close_notify` sạch (0 byte `HELLO`/`auth_token` gửi ra, 0 hiệu ứng phụ phía `liva-native-core/src/cup/server.rs#handle_tls_connection`). Khi tìm thấy ứng viên khớp vân tay: cập nhật nguyên tử `host` trong `paired_server.json` (`BridgeStore::update_active_host_atomic`, giữ nguyên `pinned_host` và quyền `0600`), ghi đúng 1 dòng log không bí mật `"đã tìm lại LIVA ở <ip>"` và nối lại ngay. **[OK]**

## 4. Các cờ dòng lệnh (`main.rs`)

Tất cả 26 cờ CLI khai báo tại `crates/liva-cup-bridge/src/main.rs#Cli`:

| Cờ dòng lệnh | Mặc định | Ý nghĩa |
|---|---|---|
| `--ws-bind <ADDR>` | `127.0.0.1:9444` | Địa chỉ lắng nghe HTTP/WS cục bộ (chỉ cho loopback) |
| `--state-dir <DIR>` | `/var/lib/liva-cup-bridge` | Thư mục lưu chứng chỉ, hồ sơ ghép đôi và trạng thái tắt mic |
| `--web-dir <DIR>` | *(tắt)* | Thư mục bundle web tĩnh (ví dụ `liva-ui/dist`) phục vụ tại `/` |
| `--session-token-file <PATH>` | *(tắt)* | Ghi token phiên cục bộ ra tệp quyền `0600` (không in ra log/stdout) |
| `--max-clients <N>` | `2` (`DEFAULT_MAX_LOCAL_CLIENTS`) | Số kết nối WS cục bộ đồng thời tối đa |
| `--device-name <STR>` | `liva-cup` | Tên thiết bị gửi trong `HELLO` và `PAIR_START` |
| `--initial-backoff-ms <MS>` | `1000` (kẹp ≥ 250) | Thời gian chờ nối lại khởi đầu |
| `--max-backoff-ms <MS>` | `30000` | Trần chờ nối lại tối đa |
| `--wled-url <URL>` | *(tắt)* | URL cố định của ESP32 WLED trong LAN (ví dụ `http://wled-lyra.local`) |
| `--wled-max-brightness <0..=128>` | `128` (`DEFAULT_WLED_MAX_BRIGHTNESS`) | Trần độ sáng WLED (tôn trọng giới hạn dòng ABL 500 mA) |
| `--wled-timeout-ms <MS>` | `2500` (kẹp ≥ 250) | Timeout mỗi yêu cầu HTTP tới WLED |
| `--mute-button-gpio <LINE>` | *(tắt)* | Số dòng GPIO Linux đọc nút tắt mic phần cứng (ví dụ `17` trên Pi 5) |
| `--mute-button-chip <PATH>` | *(tự dò)* | Đường dẫn device GPIO (`pinctrl-rp1` / `/dev/gpiochip0`) |
| `--health` (bí danh `--status`) | `false` | Chế độ chỉ-đọc in báo cáo tình trạng cốc rồi thoát (`health.rs`) |
| `--health-timeout-ms <MS>` | `2000` (kẹp ≥ 200) | Timeout thăm dò TCP tới LIVA trong `--health` |
| `--hardware-aec <auto\|off\|on>` | `auto` (`HardwareAecMode::Auto`) | Chính sách quảng bá capability `hardware_aec` trong `HELLO` (`auto`: chỉ khi cả sink và source mặc định là XVF3800; `off`: tắt; `on`: ép bật cho kiểm thử) |
| `--disable-lan-discovery` | `false` | Tắt cơ chế tự tìm lại máy chủ LIVA trên mạng LAN riêng khi địa chỉ cũ không nối được (K195) |
| `--offline-asr-sidecar <PATH>` | *(tắt)* | Đường dẫn tệp thực thi sidecar ASR ngoại tuyến (stdin PCM16 16 kHz mono → stdout JSON; mặc định TẮT, K252) |
| `--offline-asr-model-dir <DIR>` | *(tắt)* | Thư mục model ASR cục bộ (bắt buộc khi bật `--offline-asr-sidecar`) |
| `--offline-asr-model-sha256 <HEX>` | *(tắt)* | Mã băm SHA-256 (64 hex) của thư mục model; lệch là từ chối fail-closed không sinh tiến trình |
| `--offline-grace-secs <S>` | `30` | Thời gian mất nối PC liên tục trước khi bật chế độ ngoại tuyến (K109 §4) |
| `--offline-cold-boot-grace-secs <S>` | `20` | Thời gian chờ khi khởi động lạnh mà PC đang tắt sẵn (K109 §4) |
| `--offline-drain-timeout-ms <MS>` | `3000` (kẹp ≤ 3000) | Hạn tối đa cho lệnh ngoại tuyến đang chạy xong khi PC nối lại |
| `--offline-tz-offset-minutes <MIN>` | `420` (UTC+7) | Độ lệch múi giờ địa phương dùng cho lệnh hỏi giờ ngoại tuyến |
| `--print-offline-model-sha256 <THƯ_MỤC>` | *(tắt)* | In mã băm SHA-256 của thư mục model ngoại tuyến theo đúng thuật toán cầu nối (`compute_model_dir_sha256`) rồi thoát; `deploy/cup/install.sh --offline-asr` dùng giá trị này cho `--offline-asr-model-sha256` (KA71) |
| `--allow-loopback-wled-for-test` *(ẩn, chỉ dev/test)* | `false` | Mở ngoại lệ loopback cho `--wled-url` khi test cục bộ (`SEC-CUP-01`; cấm dùng trên Pi production; `*.local` về loopback vẫn luôn bị chặn) |

## 5. File trạng thái và quyền truy cập (`store.rs`)

Trên Raspberry Pi không có OS keystore phần cứng mặc định, nên `crates/liva-cup-bridge/src/store.rs#BridgeStore::new` lưu trạng thái vào `--state-dir` bằng hàm nguyên tử `crates/liva-cup-bridge/src/store.rs#write_secret_file_atomic` (tạo tệp tạm chế độ `0600` → ghi → `sync_all` → `rename` → xác nhận lại `0600`; thư mục `state_dir` được tạo và luôn siết lại quyền `0700` qua `ensure_parent_dir` trên Unix kể cả khi đã tồn tại sẵn với quyền rộng hơn, `SEC-CUP-05`, còn struct trung gian `StoredIdentityJson` / `StoredPairedJson` và buffer dây dẫn `HELLO` đều triển khai `Zeroize`/`ZeroizeOnDrop`, `SEC-CUP-03`):

| Tệp trong `--state-dir` | Nội dung | Bảo vệ |
|---|---|---|
| `cup_identity.json` | Chứng chỉ X.509 tự ký + khoá riêng Ed25519 của cốc (`load_or_generate_identity`) | Quyền `0600`, bộ đệm bọc `Zeroizing` |
| `paired_server.json` | `PairedServerRecord`: `host` đang dùng, `pinned_host` gốc lúc ghép đôi (tương thích ngược JSON cũ), `port`, vân tay máy chủ, `device_id`, `auth_token` | Quyền `0600`, `auth_token` bọc `Zeroizing`, cập nhật nguyên tử qua `update_active_host_atomic`, xoá khi `unpair` |
| `mic_mute_state.json` | Trạng thái `mic_muted: bool` của nút tắt mic phần cứng (`load_mic_muted` / `save_mic_muted`) | Quyền `0600` (giữ trạng thái tắt mic qua khởi động lại) |
| `--session-token-file` *(tuỳ chọn)* | Token phiên WS cục bộ sinh ngẫu nhiên mỗi lần chạy (`generate_session_token`) | Quyền `0600`, ghi nguyên tử, tuyệt đối không in ra log |

## 6. Máy chủ MCP của cốc và điều khiển WLED (`mcp.rs`, `wled.rs`)

`crates/liva-cup-bridge/src/mcp.rs#CupMcpServer::new` xử lý khung `MCP_MESSAGE` (`0x30`, JSON-RPC 2.0, phiên bản giao thức `CUP_MCP_PROTOCOL_VERSION = "2024-11-05"`, tên `CUP_MCP_SERVER_NAME = "liva-cup"`, tối đa `MAX_CUP_MCP_IN_FLIGHT = 16` yêu cầu đồng thời). Hỗ trợ 3 phương thức `initialize`, `tools/list`, `tools/call` với 4 công cụ:

| Công cụ MCP | Trạng thái | Cách thực thi & chốt an toàn (`mcp.rs`, `wled.rs`) |
|---|---|---|
| `cup_set_expression` | **[OK]** | Uỷ quyền sang `cup.html` qua `crates/liva-cup-bridge/src/mcp.rs#UiMcpBroker::request_ui` (timeout `3 s`), kiểm tra `emotion` nằm trong `EXPRESSION_ALLOWLIST` |
| `cup_set_led` | **[OK]** | Gửi `POST /json/state` tới ESP32 WLED qua `crates/liva-cup-bridge/src/wled.rs#WledClient::post_state` (`WLED_ALLOWED_PRESETS`, bảng màu đọc từ một nguồn duy nhất `packages/liva-common/status-colors.json` qua `crates/liva-cup-bridge/src/wled.rs#status_color_palette`, độ sáng khi màn hình bật nằm trong `10..=30 / 255` và kẹp trần ABL `<= 128`); khi `mic_muted = true`, giữ ưu tiên LED đỏ tĩnh (`WLED_MIC_MUTED_PRESET = "muted"`, `build_mic_muted_wled_payload`); cảnh báo camera trong `mcp.rs` cũng dùng chung `build_preset_wled_payload("alert", ...)` |
| `cup_get_status` | **[OK]** | Gom trạng thái kết nối, `mic_muted`, thông tin WLED (`GET /json/info`), và trạng thái UI (`1 s` timeout); không nhận tham số ngoài `{}` |
| `cup_take_photo` | **[MỘT PHẦN]** — tắt cứng ở v1 | `crates/liva-cup-bridge/src/main.rs#main` đặt cứng `camera_tool_enabled: false` (`QD-BODYLINK` Q7); gọi tới trả mã lỗi `-32601 TOOL_DISABLED_IN_V1`. Trong code đã có khung thông báo riêng tư trước chụp `DEFAULT_PHOTO_PRE_NOTICE_DELAY = 500 ms`, `DEFAULT_PHOTO_COOLDOWN = 10 s`, trần `MAX_PHOTO_RAW_BYTES = 184_320` B (chỉ bật trong test riêng tư) |

- **Chống SSRF của `WledClient` (`crates/liva-cup-bridge/src/wled.rs`):** chỉ cho phép HTTP thuần không redirect, chỉ 2 đường dẫn `WLED_ALLOWED_PATHS = ["/json/state", "/json/info"]`, chỉ cổng hợp lệ và IP LAN RFC1918 / IPv6 ULA (`fc00::/7`) hoặc mDNS `*.local` qua `ValidatedWledEndpoint::parse_and_validate` + `is_allowed_wled_ip` + `validate_resolved_wled_addrs` (chặn tuyệt đối `127.0.0.0/8`, `::1`, `localhost` ở bản production và cấm `*.local` phân giải về loopback trong mọi cấu hình, `SEC-CUP-01`; loopback chỉ mở qua cờ kiểm thử tường minh `WledConfig::allow_loopback_for_test` / `--allow-loopback-wled-for-test`), giới hạn thân phản hồi `MAX_WLED_RESPONSE_BYTES = 64 KiB`.

## 7. Nút tắt mic phần cứng GPIO và lệnh `--health` (`mute.rs`, `health.rs`)

- **Nút tắt mic vật lý (`crates/liva-cup-bridge/src/mute.rs`):** **[MỘT PHẦN]** (tắt mặc định khi không truyền `--mute-button-gpio`). Trên Linux dùng `gpiocdev 0.8` (`LinuxGpioButtonReader::open`, `open_platform_mute_button`), chống rung `DEFAULT_MUTE_DEBOUNCE_MS = 40 ms` (`MuteDebouncer`), lưu trạng thái vào `mic_mute_state.json`, cập nhật `MicMuteState` để chặn cứng mọi khung `MIC_IN` ở cầu nối, đẩy `BridgeControlEvent::Status { mic_muted }` ra `cup.html`, và đặt WLED sang preset đỏ tĩnh `muted`. Nền tảng ngoài Linux dùng `NoopPlatformButtonReader`.
- **Chế độ kiểm tra sức khoẻ (`crates/liva-cup-bridge/src/health.rs`):** **[OK]** — chạy `liva-cup-bridge --health [--web-dir <DIR>]` (`run_health_check`, `format_health_report`, `HealthReport::is_healthy`) kiểm chỉ-đọc: định danh đọc được (`IdentityHealth`: `cup_identity_present`, `cup_identity_readable`), gói web có `cup.html` (`WebBundleHealth`: `present`/`missing`/`unknown`), trạng thái ghép đôi (`PairingHealth`, in đủ cả `liva_pinned_endpoint` và `liva_endpoint`), nối TCP tới LIVA (`LivaReachability`), WLED (`WledHealth`), trạng thái tắt mic tách `mic_muted_saved` và `mic_muted_applied` (`unknown` khi chỉ-đọc), thiết bị âm thanh mặc định (`SessionAudioProbe`, hỏi helper trong phiên người dùng, xem mục "Helper âm thanh trong phiên người dùng" dưới đây; `SystemAudioProbe` gọi `wpctl` trực tiếp và chỉ còn dùng trong tiến trình helper và test), trường `health_ok: yes|no`, và thoát mã `1` khi thiếu/hỏng định danh, ghép đôi/mic hỏng, WLED `invalid_config`, hoặc thiếu `cup.html` (khi truyền `--web-dir`). Mỗi lệnh dò âm thanh (`wpctl`, `pactl`) chạy ở helper qua `crates/liva-cup-bridge/src/health.rs#run_command_bounded` (hạn 1,5 s mỗi lệnh; hằng `AUDIO_PROBE_CMD_TIMEOUT` 3 s cho đường gọi trực tiếp): lệnh treo thì bị giết và mục đó báo "không đo được (quá hạn)" thay vì làm `--health` treo theo. Không bao giờ in bí mật hay token *(KA82 / N91, LA15)*.
- **Bộ phân tích & chế độ lệnh tiếng Việt ngoại tuyến (`crates/liva-cup-bridge/src/offline_command.rs`, `crates/liva-cup-bridge/src/offline_mode.rs`):** **[MỘT PHẦN — cầu nối và sidecar `liva-cup-asr` đã nối, chờ nghiệm thu trên Pi 5]** *(N44 / K89, K106, K109 Phương án A, K252, KA71)*:
  - Bộ phân tích thuần Rust, tất định (`crates/liva-cup-bridge/src/offline_command.rs#parse_offline_command`, `crates/liva-cup-bridge/src/offline_command.rs#OfflineCommand`) chuẩn hoá chuỗi tiếng Việt (hoa/thường, có dấu/không dấu/NFD/lỗi dấu nhẹ, bỏ từ đệm lịch sự, đọc chữ số và số bằng chữ gồm `"mốt"`, `"tư"`, `"lăm"`, `"linh"`, `"lẻ"`, `"chục"`, `"hăm"`, `"rưỡi"`, `"nửa tiếng"`) và phân tích 3 nhóm lệnh: hỏi giờ (`GetTime`), chỉnh âm lượng loa (`VolumeCommand`, biên `0..=100`), hẹn giờ cục bộ (`TimerCommand`, biên `5 s..=24 h`), trả `None` với câu mơ hồ/ngoài phạm vi. Hai ngoại lệ còn dấu được giữ thành token riêng trước khi bỏ dấu (`crates/liva-cup-bridge/src/offline_command.rs#normalize_to_tokens`): `"sáu"` và `"mốt"`.
  - Cầu nối (`crates/liva-cup-bridge/src/offline_mode.rs#OfflineModeMachine::evaluate`, `crates/liva-cup-bridge/src/offline_mode.rs#handle_sidecar_transcript`, `crates/liva-cup-bridge/src/lib.rs#BridgeServer::start_with_offline_executors`, và cờ `--offline-asr-*` trong `main.rs`) **mặc định TẮT** (`OfflineAsrConfig::default().is_enabled() == false`): khi bật tường minh, máy trạng thái kích hoạt sau `≥ 30 s` mất nối (hoặc `≤ 20 s` khởi động lạnh), dừng hẳn khi `MicMuteState::Muted`, và xả lệnh đang giải mã tối đa `≤ 3 s` rồi thu hồi tiến trình thật khi `ConnectionState::Connected`. Trước khi `spawn` sidecar (stdin PCM16 16 kHz mono → stdout JSON `{ "text", "confidence", "decode_ms" }`, 0 cổng mạng, `env_clear()`, `kill_on_drop(true)`), cầu nối xác minh SHA-256 thư mục model theo hằng thời gian (`crates/liva-cup-bridge/src/offline_mode.rs#verify_model_dir_sha256`, từ chối fail-closed nếu thiếu/lệch hash hoặc có symlink thoát gốc). Ba lệnh nối trực tiếp vào đồng hồ hệ thống (`SystemOfflineClock`), âm lượng qua helper trong phiên người dùng (`crates/liva-cup-bridge/src/session_audio.rs#SessionAudioVolumeExecutor::new`), nơi `wpctl` chạy trực tiếp không qua shell với biên kẹp `0..=100` (`crates/liva-cup-bridge/src/offline_mode.rs#build_wpctl_args`; trước khi chỉnh, helper gọi cùng mã của `WpctlVolumeExecutor` để gọi `wpctl inspect @DEFAULT_AUDIO_SINK@` và dùng chung `crates/liva-cup-bridge/src/health.rs#parse_wpctl_inspect_value` + `crates/liva-cup-bridge/src/health.rs#is_xvf3800_sink` để từ chối nếu sink mặc định không phải ReSpeaker XVF3800 hoặc dò lỗi — KA87 / N89 phần 3), và bộ hẹn giờ cục bộ (`LocalTimerState`) tiếp tục đếm và báo `ringing` qua `BridgeControlEvent::OfflineCommandResult` kể cả sau khi PC đã nối lại (KA89 / N93: `DismissAlarm` chỉ tắt khi chuông đang `ringing`, nếu còn đang đếm thì giữ hẹn và báo `ok: false`; đặt hẹn mới khi đã có hẹn thì **thay hẹn cũ và nói rõ** `"Đã thay hẹn giờ cũ bằng hẹn giờ cục bộ …"`).
  - **Helper âm thanh trong phiên người dùng (`crates/liva-cup-bridge/src/session_audio.rs`, N89 phần 2):** **[OK — chạy được trên Pi 5 thật, còn chờ đo với XVF3800 (N89 phần 4)]** Bridge hệ thống chạy `User=liva` với `ProtectHome=true` nên không với tới `/run/user/<uid>` (mode 0700 của user kiosk) và mọi `wpctl` từ bridge báo "Could not connect to PipeWire". Vì vậy cùng binary có thêm chế độ `liva-cup-bridge --session-audio-helper`, chạy bằng unit `systemd --user` (`deploy/cup/liva-cup-audio.service`) trong phiên của user kiosk. Hai bên nói chuyện qua Unix socket `/run/liva-cup-audio/audio.sock` (thư mục do `tmpfiles.d` tạo, `d 2770 <user kiosk> liva`, socket 0660), nằm ngoài `/run/user` nên không phải nới `ProtectHome`. Giao thức v1 là một dòng JSON yêu cầu và một dòng trả lời mỗi kết nối, tối đa 4 KiB, chỉ ba thao tác có kiểu: `ping`, `inspect_default` (`role` = `sink`/`source`, trả `node.name` và `node.description`), `volume` (`set_percent` 0..=100, `delta` -100..=100, `set_output_mute`). Op lạ, trường lạ, phiên bản lạ hoặc giá trị ngoài biên bị từ chối (không kẹp ngầm) và không chạm `wpctl`; helper tự dựng argv từ trường đã kiểm, không có đường gửi chuỗi lệnh tự do. Helper chỉ nhận kết nối từ uid của `--session-audio-peer-user` (mặc định `liva`) qua `peer_cred` (`SO_PEERCRED`). Cổng chặn XVF3800 của KA87 nằm TRONG helper, ngay trước `set-volume`, nên không có khoảng trống giữa lúc kiểm sink và lúc chỉnh. Phía bridge, `SessionAudioVolumeExecutor` và `SessionAudioProbe` nối với trần 4 s cho cả nối + gửi + nhận (luồng riêng nên cả `connect` cũng bị chặn), và đổi lỗi thành lời rõ: helper vắng ("tiến trình âm thanh trong phiên người dùng không chạy ..."), thiếu quyền, quá hạn, sai giao thức, hoặc nguyên văn lời từ chối của helper (ví dụ tên sink thật). Sau một lần quá hạn, `SessionAudioProbe` báo lỗi ngay trong 10 s kế tiếp để ba lần dò của `--health` chỉ chờ một hạn. Lưu ý triển khai: không đặt `ProtectSystem=`, `PrivateTmp=`, `ReadWritePaths=` hay các chỉ thị sandbox mount khác vào unit user, vì trong `systemd --user` chúng dựng user namespace và `SO_PEERCRED` của bên gọi hiện là uid 65534 (đo ngày 20/12/2026 trên Pi 5); `deploy/cup/test-session-audio-deploy.sh` chặn việc này. `install.sh` nhận `--kiosk-user` (mặc định `SUDO_USER`, hoặc user uid 1000), cài unit user, bật toàn cục bằng `systemctl --global enable` và khởi động ngay trong phiên đang chạy mà không đụng Chromium; `uninstall.sh` gỡ cả hai. `update.sh` chưa khởi động lại helper, nên sau khi thay binary helper vẫn chạy bản cũ (cùng giao thức) tới khi phiên kiosk khởi động lại hoặc chạy `systemctl --user restart liva-cup-audio`. Helper chỉ có trên Unix: trên nền khác crate vẫn biên dịch (CI Windows), client trả `HelperAbsent` và `run_helper` trả `ErrorKind::Unsupported`.
  - **Tự hồi sidecar, tác vụ đọc stdout riêng và kiểm `confidence` (KA90 / N94):**
    - Sidecar thoát ngoài ý muốn hoặc gặp lỗi khởi chạy tạm thời (`sidecar_spawn_failed`) trong lúc vẫn ở chế độ ngoại tuyến sẽ được khởi chạy lại tối đa `DEFAULT_OFFLINE_MAX_RESTARTS = 3` lần trong cửa sổ trượt `DEFAULT_OFFLINE_RESTART_WINDOW = 600 s` với giãn cách `1 s → 5 s → 15 s` (`DEFAULT_OFFLINE_RESTART_BACKOFFS`); quá hạn mức thì phát `OfflineModeStatus { active: false, sidecar_running: false, reason: Some("sidecar_crashed") }` và dừng tới lần chuyển trạng thái kế. Lỗi vĩnh viễn (`model_hash_mismatch`, `invalid_model_dir`, `invalid_config`) vẫn chặn cả phiên và không thử lại. PCM16 tích tụ lúc sidecar chết hoặc đang băm model được xả bỏ trước khi nối vào sidecar mới.
    - `stdout` của sidecar được đọc trong tác vụ Tokio riêng (`crates/liva-cup-bridge/src/offline_mode.rs#spawn_stdout_reader`) giữ `BufReader` và bộ đệm tới hết dòng (`MAX_SIDECAR_LINE_BYTES = 4096`), chuyển từng dòng đầy đủ qua kênh có biên `mpsc` để `tokio::select!` không bao giờ huỷ giữa chừng làm mất phần đầu dòng JSON.
    - Trường `confidence` trong `SidecarTranscriptLine` bắt buộc có mặt (không còn `#[serde(default)]`); cầu nối loại mọi dòng thiếu `confidence`, sai kiểu, không hữu hạn, `< 0.0`, `> 1.0`, hoặc `< min_confidence`. Cờ CLI `--offline-asr-min-confidence` (`crates/liva-cup-bridge/src/main.rs`, kiểm qua `parse_offline_min_confidence`) mặc định giữ `0.0` (ngưỡng vận hành chờ phép đo `N44`); drop-in `20-offline-asr.conf` và `ExecStart` chưa đổi.
  - **Sidecar thật (`crates/liva-cup-asr/`, `crates/liva-vosk-ffi/`):** KA71 đã bổ sung sidecar Vosk ngữ pháp (`liva-cup-asr`, `#![forbid(unsafe_code)]`, nạp động `libvosk` qua `liva-vosk-ffi`) cùng cờ `--print-offline-model-sha256` và tuỳ chọn `deploy/cup/install.sh --offline-asr` (mặc định tắt). Chưa đo thực địa trên Pi 5 với giọng thật ba miền.
- **Sidecar dò từ đánh thức (`crates/liva-cup-wake/`):** **[MỘT PHẦN — đã xong binary và hợp đồng stdin/stdout, chưa nối bridge và chưa đo trên Pi 5]** *(N86 PR 2, KA95)*: binary `liva-cup-wake` (`#![forbid(unsafe_code)]`, không mạng, không ghi đĩa, log stderr không lộ đường dẫn đầy đủ) đọc PCM16LE 16 kHz mono từ stdin, bắt buộc `--model-dir` cùng ba cờ `--melspec-sha256`/`--embedding-sha256`/`--classifier-sha256` và xác minh qua `crates/liva-wake-engine/src/lib.rs#verify_wake_model_sha256` trước khi khởi tạo ORT qua `crates/liva-wake-engine/src/lib.rs#TrainedWakeDetector::from_paths`. Mỗi dòng stdout là một JSON `ready` / `wake` / `stats`; ngưỡng mặc định `DEFAULT_WAKE_THRESHOLD` (kiểm `[0.30, 0.95]`) và chống lặp mặc định `3000 ms` tính theo thời gian âm thanh (`crates/liva-cup-wake/src/lib.rs#run_stream`, trait `FrameScorer` để test không cần model). Việc nối vào `liva-cup-bridge` nằm ở KA96, mặc định tắt.

## 8. Kiểm thử có sẵn

`crates/liva-cup-bridge/tests/` gồm 15 bộ test tích hợp (cùng các unit test nội bộ trong từng module):

- `e2e_bridge.rs`: luồng đầy đủ `cup.html` (WS giả lập) ↔ `liva-cup-bridge` ↔ `SimServer` (TLS 1.3 + SPAKE2 + âm thanh/viseme/flush/unpair). **[OK]**
- `e2e_reconnect.rs`: ngắt/nối lại backoff khi máy chủ LIVA tắt mở giữa chừng. **[OK]**
- `hardware_aec.rs`: quảng bá capability `hardware_aec` trong `HELLO` (`auto`/`off`/`on`, timeout fail-closed, dò lại khi nối lại đổi sink XVF3800→HDMI, tương thích ngược lõi cũ) và phát đồng bộ `hardware_aec` + `capabilities` trong `BridgeControlEvent::Status` (kể cả `GetStatus` và xoá fail-closed khi `Reconnecting`). **[OK]**
- `health_cli.rs`: đầu ra `--health` / `--status` ở các trạng thái chưa ghép, đã ghép (gồm `liva_pinned_endpoint` & `liva_endpoint`), LIVA tắt/bật, khẳng định 0 rò bí mật. **[OK]**
- `session_audio_helper.rs` (N89 phần 2): helper chạy trong tiến trình test với `wpctl` giả: helper vắng hoặc socket mồ côi báo lỗi rõ dưới 1 s; helper treo hết hạn đúng hạn và `--health` chỉ chờ một hạn; `set-volume`/`set-mute` ra đúng argv sau khi sink là XVF3800; sink HDMI bị từ chối kèm tên sink thật và 0 lệnh chỉnh; `inspect_default` trả đúng `node.name` của sink và nguồn; op lạ, giá trị ngoài biên, phiên bản lạ, dòng quá dài không chạm `wpctl`; uid lạ bị từ chối. Cộng bốn test đơn vị của `session_audio` (phân tích yêu cầu, tra uid) và `deploy/cup/test-session-audio-deploy.sh`. **[OK]**
- `ka87_volume_sink_guard.rs`: chạy `WpctlVolumeExecutor` (đường gọi trực tiếp mà helper dùng) với `wpctl` giả qua `PATH` cho ba ca XVF3800 (cho phép `set-volume`), HDMI (từ chối, 0 lệnh chỉnh âm lượng), và dò lỗi (từ chối fail-closed) — KA87 / N89 phần 3. **[OK]**
- `lan_discovery.rs`: tự dò máy chủ LIVA trên LAN khi đổi IP (K195) — từ chối ứng viên sai vân tay với 0 byte ứng dụng/token, đóng TLS `close_notify` sạch với máy chủ khớp vân tay, chặn loopback/public/link-local ở production, tách nhánh `Tier1Only` (`ECONNREFUSED`) vs `Tier1ThenFullSubnet` (`timeout`/`EHOSTUNREACH`), tự nối lại + cập nhật nguyên tử `paired_server.json`, không dò khi `UnpairedByServer`. **[OK]**
- `led_state_consistency.rs`: nhất quán trạng thái LED giữa `STATE`, `cup_set_led`, và ưu tiên `mic_muted`. **[OK]**
- `mcp_server.rs`: 4 công cụ MCP, uỷ quyền `UiMcpBroker`, kẹp sáng WLED, khoá cứng `cup_take_photo` ở v1, giới hạn đồng thời. **[OK]**
- `mute_button.rs`: chống rung `MuteDebouncer`, chặn khung `MIC_IN`, lưu/đọc `mic_mute_state.json`, WLED đỏ tĩnh. **[OK]**
- `offline_command_grammar.rs`: bộ dữ liệu 1511 câu ngữ pháp Vosk K105/K106 (`tests/data/vosk_ngu_phap_mong_doi.jsonl`), 12 câu bẫy K105, 24 chốt chặn mơ hồ K106 và 60 câu ngoài miền. **[OK]**
- `offline_mode_sidecar.rs`: sidecar ASR giả qua stdin/stdout kiểm mặc định TẮT, đủ 3 nhóm lệnh (`GetTime`, `Volume` kẹp `0..=100`, `Timer`), câu ngoài miền không làm gì, từ chối fail-closed khi sai SHA-256 thư mục model, dừng & thu hồi PID thật khi `MicMuteState::Muted` hoặc PC nối lại (`Connected`, có drain lệnh đang chạy ≤ 3 s), hẹn giờ cục bộ tiếp tục kêu sau khi PC nối lại (K252), và kiểm tự hồi có trần + xả PCM cũ + lỗi băm không thử lại + dòng JSON tách đôi giữa các khung PCM + CLI `--offline-asr-min-confidence` (KA90). **[OK]**
- `offline_model_sha_cli.rs`: kiểm cờ `--print-offline-model-sha256` trả đúng SHA-256 theo thuật toán cầu nối và từ chối đường dẫn lỗi (KA71). **[OK]**
- `pairing_camera_gate.rs`: đo định lượng TPR/FPR bộ phát hiện vỗ tay 2 lần 16 kHz (`36/36` tổ hợp TPR `100%`, `0%` FPR ngoài cửa sổ wake, `0/100` FPR trong cửa sổ wake trước giọng nói/gõ phím/đóng cửa/vỗ đơn/ho) và kiểm thử bảo mật WebSocket loopback đầu-cuối cho `PairingCameraArm`/`Open`/`Close`, `mic_muted`, `paired`, `wrist_button`, `Cancelled`, `cooldown`, `Unarmed`/`Timeout` (`K251`). **[OK]**
- `status_colors_parity.rs`: đối chiếu từng preset giữa nguồn duy nhất `packages/liva-common/status-colors.json` và `wled.rs` (RGB, hiệu ứng, độ sáng khi màn hình bật `10..=30 / 255`, ánh xạ trạng thái não sang WLED). **[OK]**
- `trace_redaction.rs`: xác minh `SafeBridgeFilter` không rò `liva-token.*` kể cả khi `RUST_LOG=trace`. **[OK]**
- `wake_mode_sidecar.rs` (`crates/liva-cup-bridge/src/wake_mode.rs`, KA96 / N86 PR 3): nối sidecar `liva-cup-wake` mặc định TẮT (`--wake-sidecar`); `wake_pcm` chỉ đi cục bộ vào stdin sidecar (không bao giờ lên PC/`SimServer`); kiểm SHA-256 cả ba model và chặn symlink thoát gốc fail-closed trước `spawn`, `env_clear()`, tự hồi có trần; tắt mic đóng stdin và thu hồi PID thật (`stop_and_reap`); `wake` khi chưa ghép đôi mở `pairing_gate`, khi đã ghép đôi phát `WakeDetected`. **[OK]**

## 9. Giới hạn còn lại

- **WLED loopback (`SEC-CUP-01`):** đã đóng ở `M43` — production chặn tuyệt đối `127.0.0.0/8`, `::1`, `localhost` và cấm `*.local` phân giải về loopback.
- **Phần cứng Pi 5 & GPIO thật:** `LinuxGpioButtonReader` và unit systemd duy nhất (`deploy/cup/liva-cup-bridge.service`, đã gỡ bản sao cũ trùng lặp trong `crates/liva-cup-bridge/deploy/` ở `SEC-CUP-02`) mới được kiểm bằng mock/container; chờ nghiệm thu trên phần cứng Pi 5 + màn DFR1262 + vòng LED ESP32 thật (xem `deploy/cup/RUNBOOK.md`).
- **Không có nút bật lại mic từ xa:** theo nguyên tắc riêng tư, trạng thái `mic_muted` chỉ đổi bằng nút vật lý trên đế cốc; đồng bộ chỉ-đọc trạng thái `mic_muted` ngược lên LIVA Dashboard nằm ở đợt mở rộng tiếp theo.
- **`cup_take_photo`:** tắt cứng ở v1 (`camera_tool_enabled = false`).

## Liên quan

- [Crate liva-body-link và liva-body-sim](./09-liva-body-link.md) — định dạng khung, TLS 1.3 mTLS, SPAKE2 và bộ giả lập
- [Giao diện liva-ui](./08-liva-ui.md) — trang `cup.html` và bộ thu/phát phía trình duyệt
- [Hướng dẫn người dùng Cốc Lyra](../03-phat-trien-van-hanh/06-huong-dan-nguoi-dung-coc-lyra.md)
- [Tổng quan kiến trúc](../01-kien-truc/01-tong-quan-va-tam-nhin.md)
