# End-to-End Latency Notes — LIVA Voice Pipeline

> [!CAUTION]
> **Đã gỡ toàn bộ bảng số đo E2E chưa kiểm chứng (K131 / R8-4, 2026-12-13).**
> Phiên bản cũ của tài liệu này ghi tổng độ trễ P50/P90/P99 và chi tiết từng khâu (bao gồm "Parakeet streaming first chunk", LLM TTFT và TTS first chunk) **không có tệp dữ liệu thô đi kèm** và **mâu thuẫn trực tiếp với mã sản xuất**:
> 1. Trên đường thoại thực tế (`liva-native-core/src/stt/mod.rs`), Parakeet-CTC chạy **whole-utterance sau `VadEnd`**, không chạy streaming theo lát 160 ms.
> 2. Để kết thúc lượt nói, đường VAD phải chờ khoảng lặng tối thiểu (`>= 192 ms` kết hợp Smart Turn hoặc `448 ms`), cộng thời gian chạy Parakeet trên cả câu (p50 đo thật trên 100 câu FLEURS-vi là `667 ms`, xem [`docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md`](../../docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md)).
> 3. Tài liệu SLO thoại và lộ trình ([`docs/04-ke-hoach/01-lo-trinh.md`](../../docs/04-ke-hoach/01-lo-trinh.md) §2) là nguồn theo dõi số đo thật; **không trích dẫn** các con số lịch sử từ tệp này vào báo cáo đồ án.

---

## 1. Cấu trúc các khâu trong mã hiện tại

- **Khâu 1 — VAD & kết lượt (`webrtc/vad.rs`, `webrtc/turn_taking.rs`, `webrtc/turn_shadow.rs`):** lọc năng lượng + Silero VAD ONNX; Smart Turn v3.2 CPU (bật mặc định khi có model) hỗ trợ chốt lượt sớm, lùi về khoảng lặng VAD nếu thiếu model hoặc xác suất chưa đạt ngưỡng.
- **Khâu 2 — Khử ồn & STT (`webrtc/denoise.rs`, `stt/mod.rs`, `stt/parakeet.rs`):** GTCRN xử lý âm thanh đầu vào; `SttManager::feed_audio(audio, true)` chạy Parakeet-CTC 0.6B whole-utterance sau `VadEnd` (lùi về Nemotron RNN-T nếu thiếu model Parakeet).
- **Khâu 3 — LLM & chia đoạn (`llm/engine.rs`, `tts/`):** tái dùng prefix KV-cache, lọc thẻ suy luận nội bộ (`VisibleOutputFilter`) và chia đoạn ngắn cho TTS.
- **Khâu 4 — Chuẩn hoá chữ & TTS (`tts/normalizer.rs`, `tts/mod.rs`, `tts/piper.rs`, `tts/audio.rs`):** chuẩn hoá văn bản tiếng Việt thuần Rust, tổng hợp âm thanh (VieNeu opt-in → Piper → Kokoro) và nối đoạn bằng crossfade.
- **Ngắt lời (Barge-in, `webrtc/pipeline.rs`):** tăng bộ đếm epoch phiên nguyên tử (`AtomicU64`), huỷ tác vụ đang chạy và gửi khung xả loa (`OP_FLUSH`).

---

## 2. Lệnh tự đo lại (phải lưu log thô + máy + commit khi báo cáo)

```powershell
# Kiểm tra đường duplex và ngắt lời
cargo run --bin verify_duplex

# Đo microbenchmark Parakeet-CTC (chỉ đo forward ONNX đơn lẻ, không phải E2E)
cargo run --release --bin parakeet_microbench

# Đo TTFT của LLM
cargo run --release --bin ttft_bench 10

# Đo thử tổng hợp Piper VITS
cargo run --release --bin tts_piper_probe ../models/piper/vi_VN-vais1000-medium.onnx "Xin chào bạn," chunk1.wav
```
