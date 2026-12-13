# Soak & Stress Test Notes — Stability & Concurrency Design

> [!CAUTION]
> **Đã gỡ bảng soak 50 lượt và số đo RSS/VRAM/E2E chưa có dữ liệu thô (K131 / R8-4, 2026-12-13).**
> Phiên bản cũ của tài liệu này ghi bảng số liệu theo từng mốc 10/20/30/40/50 lượt (RSS, VRAM, độ trễ E2E trung bình, thời gian huỷ) nhưng không đính kèm log chạy thật, commit hay cấu hình máy. Không trích dẫn các số đó vào báo cáo đồ án; chỉ sử dụng kết quả có log thô được dẫn trong [`docs/04-ke-hoach/01-lo-trinh.md`](../../docs/04-ke-hoach/01-lo-trinh.md) §2.

---

## 1. Cơ chế ổn định và đồng bộ trong mã hiện tại

### 1.1. Gating theo epoch phiên tăng đơn điệu
- Sự kiện bắt đầu nói mới (`VadStart`) tăng nguyên tử bộ đếm phiên (`AtomicU64`) và phát khung xả (`OP_FLUSH`).
- Các tác vụ nền từ lượt cũ kiểm tra lại `session_id` trước khi tiếp tục xử lý hoặc đẩy khung âm thanh ra ngoài.

### 1.2. Dừng phát âm thanh không khoá luồng thực thi
- `TtsAudioPlayer::stop()` chạy giảm âm lượng bất đồng bộ để tránh bật tiếng lụp bụp khi bị ngắt lời và tránh giữ khoá đồng bộ trên Tokio executor.

### 1.3. Chịu lỗi poison trên `Mutex`
- `TtsAudioPlayer` khôi phục khoá theo mẫu `lock().unwrap_or_else(|e| e.into_inner())` để lỗi một lượt không làm câm vĩnh viễn các lượt tiếp theo.

### 1.4. Cắt cửa sổ KV-cache và đổi model động
- Kiểm chứng bằng binary `router_stress` và unit test trong `liva-native-core` (`tts::audio`, `webrtc::pipeline`).

---

## 2. Lệnh chạy kiểm chứng thực tế

```powershell
cargo test --lib tts::audio
cargo test --lib webrtc::pipeline
cargo run --bin verify_duplex
cargo run --bin voice_stress
cargo run --release --bin router_stress
```
