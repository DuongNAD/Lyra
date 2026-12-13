# LIVA Voice Conversation Pipeline — Ghi chú thiết kế đường thoại

> [!CAUTION]
> **Đã gỡ số đo chưa kiểm chứng (K131 / R8-4, 2026-12-13).**
> Phiên bản trước của thư mục `teamwork_projects/liva_voice_enhancement/` chứa các con số benchmark không có dữ liệu thô và mâu thuẫn với mã thực tế (như E2E P50 372,4 ms, "Parakeet streaming first chunk" 77,4 ms, WER 6,2 % / 7,8 %, soak 50 lượt). Trong mã sản xuất hiện tại, Parakeet chạy **whole-utterance sau VAD-end** (`liva-native-core/src/stt/mod.rs`), không chạy streaming 160 ms trên đường thoại, và VAD cần ít nhất khoảng lặng kết lượt.
>
> **Nguồn số đo thật duy nhất trong repo:**
> - WER FLEURS tiếng Việt (100 câu test, 3.024 từ, 2026-08-04): **Parakeet 12,00 %** (p50 `667 ms`, RTF `0,059`), **Nemotron 15,01 %** (p50 `3.772 ms`, RTF `0,310`) — xem [`docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md`](../../docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md).
> - Đường cơ sở lộ trình hiện tại: xem [`docs/04-ke-hoach/01-lo-trinh.md`](../../docs/04-ke-hoach/01-lo-trinh.md) §2.

The **LIVA Voice Conversation Pipeline** is a full-duplex, local conversational audio pipeline implemented natively in Rust (`liva-native-core`).

---

## Tổng quan thành phần & nguồn số đo thực tế

| Khâu | Thành phần trong mã | Số đo đã kiểm chứng trong repo |
| :--- | :--- | :--- |
| **Stage 1: VAD** | `webrtc/vad.rs` (Silero VAD ONNX + energy gate) | Xem `docs/04-ke-hoach/01-lo-trinh.md` §2 |
| **Stage 2: STT tiếng Việt** | `stt/parakeet.rs` (Parakeet-CTC 0.6B, whole-utterance sau VAD-end) | FLEURS-vi 100 câu: **WER 12,00 %**, RTF `0,059`, p50 `667 ms`, p95 `1.170 ms` (`wer-fleurs-vi.md`) |
| **Stage 3: LLM & Chunker** | `llm/engine.rs`, `tts/` chunker | Chưa có baseline Tauri release có dữ liệu thô trong thư mục này (xem `01-lo-trinh.md` §2) |
| **Stage 4: Chuẩn hoá chữ & TTS** | `tts/normalizer.rs`, Piper VITS / VieNeu / Kokoro | Xem `01-lo-trinh.md` §2 |
| **Ngắt lời (Barge-in)** | `webrtc/pipeline.rs`, `tts/audio.rs` | Xem `01-lo-trinh.md` §2 |

---

## Kiến trúc tóm tắt

```
[User Microphone / AudioWorklet Client] (16kHz PCM)
               │
               ▼ (WebSocket OP_MIC_IN)
┌─────────────────────────────────────────────────────────────┐
│ DSP & VAD Engine (webrtc/vad.rs, webrtc/denoise.rs)         │
│ ├─ GTCRN Denoiser / AEC                                     │
│ └─ Silero VAD + Smart Turn (turn_taking.rs / turn_shadow.rs)│
└──────────────┬──────────────────────────────────────────────┘
               ├──────────────────────────────────────────┐
               │ [SpeechStart -> Barge-in]                │ [SpeechEnd -> Utterance PCM]
               ▼                                          ▼
┌────────────────────────────────────────┐ ┌────────────────────────────────────────┐
│ Barge-in Cancellation                  │ │ Vietnamese STT (stt/mod.rs, parakeet)  │
│ ├─ Monotonic Session Epoch Increment   │ │ ├─ Parakeet-CTC 0.6B (whole-utterance) │
│ ├─ STT / LLM / TTS Task Cancellation   │ │ ├─ Nemotron RNN-T fallback             │
│ └─ OP_FLUSH Out                        │ │ └─ Anti-Hallucination & Unicode NFC    │
└────────────────────────────────────────┘ └──────────────────┬─────────────────────┘
                                                              │ [Transcribed Text]
                                                              ▼
                                           ┌────────────────────────────────────────┐
                                           │ LLM Engine & Adaptive TtsChunker       │
                                           │ ├─ VisibleOutputFilter (CoT Stripping) │
                                           │ └─ Clause-based chunking               │
                                           └──────────────────┬─────────────────────┘
                                                              │ [Text Chunks]
                                                              ▼
                                           ┌────────────────────────────────────────┐
                                           │ Vietnamese TTS (tts/mod.rs)            │
                                           │ ├─ Pure Rust Normalizer (normalizer.rs)│
                                           │ ├─ VieNeu (opt-in) -> Piper -> Kokoro  │
                                           │ └─ Audio Crossfade & Playback          │
                                           └──────────────────┬─────────────────────┘
                                                              │ [Streaming PCM Audio]
                                                              ▼
                                           [Speaker Playback & WebSocket OP_SPEAKER_OUT]
```

---

## Các tài liệu trong thư mục này

1. [`E2E_LATENCY_BENCHMARK_REPORT.md`](E2E_LATENCY_BENCHMARK_REPORT.md): Ghi chú đã gỡ bảng độ trễ E2E chưa có dữ liệu thô; dẫn về nguồn đo thực tế.
2. [`VIETNAMESE_WER_ACCURACY_REPORT.md`](VIETNAMESE_WER_ACCURACY_REPORT.md): Bảng WER FLEURS-vi cập nhật khớp `wer-fleurs-vi.md` (12,00 %) và mô tả bộ lọc chống ảo giác.
3. [`TEXT_NORMALIZER_SPEC_AND_TESTS.md`](TEXT_NORMALIZER_SPEC_AND_TESTS.md): Đặc tả quy tắc chuẩn hoá văn bản tiếng Việt và danh sách unit test `tts::normalizer`.
4. [`SOAK_AND_STRESS_TEST_REPORT.md`](SOAK_AND_STRESS_TEST_REPORT.md): Ghi chú cơ chế chống rò rỉ/hủy tác vụ (đã gỡ bảng soak 50 lượt chưa có dữ liệu thô).
5. [`VOICE_PIPELINE_ARCHITECTURE.md`](VOICE_PIPELINE_ARCHITECTURE.md): Sơ đồ kiến trúc thành phần (đã gỡ các con số độ trễ chưa kiểm chứng).

---

## Lệnh kiểm tra trong `liva-native-core`

```powershell
cargo test --lib
cargo run --bin verify_duplex
cargo run --bin verify_voice
cargo run --bin voice_stress
cargo run --release --bin parakeet_microbench
cargo run --release --bin ttft_bench 10
cargo run --release --bin router_stress
```
