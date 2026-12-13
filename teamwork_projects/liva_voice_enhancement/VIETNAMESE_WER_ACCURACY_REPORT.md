# Vietnamese Speech STT Accuracy & Anti-Hallucination Notes

> [!CAUTION]
> **Đã sửa bảng số đo WER cho khớp nguồn đo thật trong repo (K131 / R8-4, 2026-12-13).**
> Phiên bản cũ của tài liệu này ghi sai WER Parakeet là số chưa có dữ liệu thô cho cả bản sạch lẫn bản ồn GTCRN. Bảng dưới đây đã được thay bằng đúng số đo đã lưu kèm xuất xứ SHA-256 tại [`docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md`](../../docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md) và [`wer-fleurs-vi.json`](../../docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.json).

## 1. Kết quả đo WER thực tế trong repo

Đo ngày `2026-08-04` trên 100 câu đầu tập test **Google FLEURS tiếng Việt** (`google/fleurs`, cấu hình `vi_vn`, split `test`, revision `70bb2e84b976b7e960aa89f1c648e09c59f894dd`, 3.024 từ tham chiếu), gọi trực tiếp `SttManager::feed_audio(audio, true)` (không đi qua GTCRN hay AEC):

| STT Engine | Substitution | Deletion | Insertion | WER đo thật | RTF | VAD-end → transcript p50 | VAD-end → transcript p95 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Parakeet-CTC 0.6B (whole-utterance)** | 234 | 48 | 81 | **12,00 %** | **0,059** | **667 ms** | **1.170 ms** |
| **Nemotron RNN-T (baseline)** | 326 | 58 | 70 | **15,01 %** | **0,310** | **3.772 ms** | **6.111 ms** |
| **Parakeet-CTC 0.6B + GTCRN (âm thanh ồn)** | — | — | — | *Chưa có phép đo có dữ liệu thô* | — | — | — |

### Ghi nhận theo số đo thật
1. Parakeet-CTC 0.6B giảm WER 3,01 điểm phần trăm so với Nemotron (`12,00 %` so với `15,01 %`), p50 nhanh hơn khoảng `5,7×` (`667 ms` so với `3.772 ms`) trên cùng 100 câu FLEURS-vi.
2. Mức WER ~5,15 % của NVIDIA là kết quả công bố trên tập **LSVSC**, không phải FLEURS-vi.
3. Trên đường thoại sản xuất (`liva-native-core/src/stt/mod.rs`), Parakeet chạy **whole-utterance** sau khi kết thúc lượt nói.

---

## 2. Xuất xứ artifact model đã kiểm SHA-256

`wer_bench.rs` đối chiếu trực tiếp SHA-256 của graph ONNX với `data/models-manifest.json`:

* **Parakeet-CTC Model File**: `models/parakeet_vi.onnx`
* **SHA-256**: `aa5658c3499fc991780e44ad5ccd9d4393d1266727a281cb3e4ca39be42334c4`
* **HuggingFace Revision (OpenVoiceOS)**: `240d82cc243f7cf47d100b293c7dff96e65a04c2`
* **Vocabulary Manifest**: `models/parakeet_vi_vocab.json`

---

## 3. Bộ lọc chống ảo giác (`liva-native-core/src/stt/anti_hallucination.rs`)

Đường STT cài bộ lọc nhiều tầng cho giả thuyết nhận dạng:
1. Lọc khung im lặng / xác suất không phải tiếng nói.
2. Kiểm tra ngưỡng tốc độ nói (words-per-second).
3. Kiểm tra entropy phân bố token.
4. Kiểm tra tỷ lệ nén và lặp n-gram để chặn vòng lặp cụm từ.
5. Lọc cụm từ rác quen thuộc (như mẫu phụ đề video) và chuẩn hoá dấu tiếng Việt về Unicode NFC.

---

## 4. Lệnh chạy lại kiểm chứng

```powershell
# 1. Chạy unit test nhóm stt
cargo test --lib stt

# 2. Chạy wer_bench trên tập FLEURS-vi
cargo run --release --bin wer_bench -- `
  --manifest data/benchmarks/fleurs-vi/fleurs-vi-test.jsonl `
  --engine parakeet `
  --limit 100
```
