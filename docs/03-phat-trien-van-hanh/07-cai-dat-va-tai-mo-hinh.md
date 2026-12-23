---
title: "Hướng dẫn cài Lyra và tải mô hình AI"
updated: 2026-12-23
commit: d7daf079
status: living
covers:
  - data/models-manifest.json
  - liva-ui/public/setup.html
  - liva-ui/public/setup.js
  - liva-native-core/src/commands/setup.rs
---

# Hướng dẫn cài Lyra và tải mô hình AI

Dành cho người dùng trên Windows 10 hoặc 11. Bộ cài Lyra chỉ có ứng dụng và nhân vật, **không chứa mô hình AI**. Các mô hình do tác giả khác làm ra, bạn tải thẳng từ trang gốc của họ (Hugging Face, GitHub) và dùng theo giấy phép của họ. Bảng ở mục 4 ghi đủ nguồn và giấy phép.

## 1. Cần chuẩn bị

- Ổ đĩa còn trống khoảng 5,65 GB cho gói Cơ bản, chưa tính ứng dụng.
- RAM 16 GB. Máy 8 GB chưa được thử và nhiều khả năng thiếu.
- Mạng, chỉ cho lần tải mô hình. Tải xong thì trò chuyện không cần mạng.

## 2. Cài và mở lần đầu

1. Chạy tệp bộ cài. Bộ cài chưa có chữ ký số nên Windows có thể hiện cảnh báo. Chỉ tiếp tục khi bạn chắc tệp lấy từ dự án Lyra.
2. Mở Lyra. Lần đầu có hộp thoại lưu khoá: hãy cất khoá này ở nơi an toàn, vì mất khoá thì không đọc lại được dữ liệu cũ.
3. Màn "Chuẩn bị Lyra" hiện ra khi còn thiếu mô hình. Chọn một gói:

| Gói | Có gì | Dung lượng |
|---|---|---|
| **Cơ bản** (nên chọn) | Trò chuyện, nghe, nói bằng giọng Trúc Ly, bộ nhớ dài hạn | 5,65 GB |
| **Gọn** | Như trên nhưng dùng giọng tiêu chuẩn Piper, cần cài thêm `espeak-ng`; **giọng này chỉ dùng phi thương mại** | 5,18 GB |
| **Đầy đủ** | Cơ bản, thêm nhìn màn hình và nghe tiếng Việt chất lượng cao | 9,00 GB |

## 3. Tải mô hình

### Đã có sẵn mô hình trên máy?

Bấm **Tìm trên máy này**. Lyra tìm trong kho Hugging Face, LM Studio, Ollama và thư mục Tải xuống, chỉ xem tên thư mục và dung lượng tệp. Thấy tệp dùng lại được thì Lyra hỏi trước. Bạn bấm **Dùng các tệp này** thì Lyra chép vào thư mục của mình, kiểm mã SHA-256, rồi bạn chỉ cần tải phần còn thiếu.

- Chỉ nhận đúng bản Lyra cần. Cùng tên mô hình nhưng khác bản nén thì không dùng được.
- Tệp gốc giữ nguyên, nên cần đủ chỗ trống cho bản chép.
- Bỏ qua tệp OneDrive chưa tải về máy.

### Cách A: để Lyra tải giúp

Mở mục "Nguồn và giấy phép của từng mô hình" để xem trước, rồi bấm **Tải**. Lyra kiểm mã SHA-256 của từng tệp. Mất mạng hay đóng cửa sổ giữa chừng thì lần sau tải tiếp phần còn lại.

### Cách B: tự tải bằng một lệnh

1. Mở mục "Tôi muốn tự tải", bấm **Sao chép lệnh tải**.
2. Mở PowerShell, dán vào rồi nhấn Enter. Lệnh tải các tệp còn thiếu, đặt đúng chỗ và ghi `OK` hoặc `LOI` cho từng tệp.
3. Tệp nào ghi `LOI` thì xoá tệp đó và chạy lại lệnh.
4. Quay lại Lyra, bấm **Kiểm tra lại**, rồi thoát hẳn và mở lại Lyra.

### Cách C: tự tải từng tệp

Bấm từng link ở mục 4, lưu **đúng tên và đúng thư mục**. Vài tệp trùng tên (`config.json`, `tokenizer.json`) nhưng khác nội dung, nên phải để đúng thư mục con. Hai thư mục gốc:

- `<GỐC>`: dòng `Model` ở mục "Mô hình được lưu ở đâu?" trên màn Chuẩn bị.
- `<LLM>`: dòng `Model LLM` ở cùng chỗ đó. Đổi được bằng nút "Chọn thư mục model có sẵn…".

Muốn tự kiểm một tệp thì chạy `Get-FileHash <đường dẫn>` rồi so với `sha256` trong `data/models-manifest.json`.

## 4. Nguồn, chỗ đặt và giấy phép

Giấy phép được đọc tại trang gốc ngày 23/12/2026. Tác giả có thể đổi điều khoản, nên trang gốc luôn là bản đúng.

### Gói Cơ bản

| Dùng để | Tệp (bấm để tải) | Dung lượng | Đặt tại | Giấy phép |
|---|---|---|---|---|
| Trò chuyện | [`gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf`](https://huggingface.co/unsloth/gemma-4-E4B-it-qat-GGUF/resolve/8c5a9e4fd5482e2be20fe0bf013b4c262a8f4265/gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf) | 3,93 GB | `<LLM>/gemma-4-E4B-it-qat-GGUF/gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf` | [Apache-2.0](https://ai.google.dev/gemma/docs/gemma_4_license) |
| Nghe giọng nói | [`encoder.onnx`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/encoder.onnx) | 2,6 MB | `<GỐC>/models/nemotron-asr/encoder.onnx` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`encoder.onnx.data`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/encoder.onnx.data) | 658,1 MB | `<GỐC>/models/nemotron-asr/encoder.onnx.data` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`decoder.onnx`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/decoder.onnx) | 5 KB | `<GỐC>/models/nemotron-asr/decoder.onnx` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`decoder.onnx.data`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/decoder.onnx.data) | 57,0 MB | `<GỐC>/models/nemotron-asr/decoder.onnx.data` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`joint.onnx`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/joint.onnx) | 2 KB | `<GỐC>/models/nemotron-asr/joint.onnx` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`joint.onnx.data`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/joint.onnx.data) | 36,1 MB | `<GỐC>/models/nemotron-asr/joint.onnx.data` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Nghe giọng nói | [`tokenizer.json`](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4/resolve/8364d9e2dd9da23789b480bdbba9e423717e42ee/tokenizer.json) | 627 KB | `<GỐC>/models/nemotron-asr/tokenizer.json` | [OpenMDW 1.1](https://openmdw.ai/license/1-1/) |
| Giọng Trúc Ly | [`config.json`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/config.json) | 2 KB | `<GỐC>/models/vieneu/config.json` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`tokenizer.json`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/tokenizer.json) | 22 KB | `<GỐC>/models/vieneu/tokenizer.json` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`voices_v3_turbo.json`](https://raw.githubusercontent.com/pnnbao97/VieNeu-TTS/9526b5ca17878d6fd0ec5327f1107af9cd963f39/src/vieneu/assets/voices_v3_turbo.json) | 114 KB | `<GỐC>/models/vieneu/voices_v3_turbo.json` | [Apache-2.0](https://github.com/pnnbao97/VieNeu-TTS/blob/9526b5ca17878d6fd0ec5327f1107af9cd963f39/LICENSE) |
| Giọng Trúc Ly | [`vieneu_prefill.onnx`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/vieneu_prefill.onnx) | 317 KB | `<GỐC>/models/vieneu/vieneu_prefill.onnx` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`vieneu_decode_step.onnx`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/vieneu_decode_step.onnx) | 299 KB | `<GỐC>/models/vieneu/vieneu_decode_step.onnx` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`vieneu_acoustic_cached.onnx`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/vieneu_acoustic_cached.onnx) | 6,9 MB | `<GỐC>/models/vieneu/vieneu_acoustic_cached.onnx` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`vieneu_backbone_shared.data`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/vieneu_backbone_shared.data) | 396,1 MB | `<GỐC>/models/vieneu/vieneu_backbone_shared.data` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`vieneu_v3_heads.npz`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/75ff82a72f54d55ed389e1eeb12041d3c4bac7d4/onnx_update/vieneu_v3_heads.npz) | 49,8 MB | `<GỐC>/models/vieneu/vieneu_v3_heads.npz` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`moss_audio_tokenizer_decode_full.onnx`](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX/resolve/ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae/moss_audio_tokenizer_decode_full.onnx) | 666 KB | `<GỐC>/models/vieneu/moss_audio_tokenizer_decode_full.onnx` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`moss_audio_tokenizer_decode_shared.data`](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX/resolve/ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae/moss_audio_tokenizer_decode_shared.data) | 42,2 MB | `<GỐC>/models/vieneu/moss_audio_tokenizer_decode_shared.data` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Giọng Trúc Ly | [`sea_g2p.bin`](https://raw.githubusercontent.com/pnnbao97/sea-g2p/1b9be32f47e3d63919daf2025be586b621f81e02/python/sea_g2p/sea_g2p.bin) | 47,8 MB | `<GỐC>/models/vieneu/sea_g2p.bin` | [Apache-2.0](https://github.com/pnnbao97/sea-g2p/blob/1b9be32f47e3d63919daf2025be586b621f81e02/LICENSE) |
| Bộ nhớ dài hạn | [`model.onnx`](https://huggingface.co/intfloat/multilingual-e5-small/resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3/onnx/model.onnx) | 448,5 MB | `<GỐC>/models/embedding/model.onnx` | [MIT](https://opensource.org/licenses/MIT) |
| Bộ nhớ dài hạn | [`tokenizer.json`](https://huggingface.co/intfloat/multilingual-e5-small/resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3/tokenizer.json) | 16,3 MB | `<GỐC>/models/embedding/tokenizer.json` | [MIT](https://opensource.org/licenses/MIT) |
| Nhận biết khi bạn nói xong | [`silero_vad_v6.onnx`](https://github.com/snakers4/silero-vad/raw/76e3dc408eb2a5c655c34e230d2d5459b4439daa/src/silero_vad/data/silero_vad.onnx) | 2,2 MB | `<GỐC>/models/silero_vad_v6.onnx` | [MIT](https://github.com/snakers4/silero-vad/blob/76e3dc408eb2a5c655c34e230d2d5459b4439daa/LICENSE) |
| Lọc tiếng ồn | [`gtcrn_simple.onnx`](https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx) | 523 KB | `<GỐC>/models/gtcrn_simple.onnx` | [MIT](https://github.com/Xiaobin-Rong/gtcrn/blob/main/LICENSE) |

### Thêm cho gói Đầy đủ

| Dùng để | Tệp (bấm để tải) | Dung lượng | Đặt tại | Giấy phép |
|---|---|---|---|---|
| Nhìn màn hình | [`mmproj-F16.gguf`](https://huggingface.co/unsloth/gemma-4-E4B-it-qat-GGUF/resolve/8c5a9e4fd5482e2be20fe0bf013b4c262a8f4265/mmproj-F16.gguf) | 944,5 MB | `<LLM>/gemma-4-E4B-it-qat-GGUF/mmproj-F16.gguf` | [Apache-2.0](https://ai.google.dev/gemma/docs/gemma_4_license) |
| Giọng tiếng Anh Kokoro | [`af_heart.bin`](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/voices/af_heart.bin) | 510 KB | `<GỐC>/models/af_heart.bin` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Nhân bản giọng | [`moss_audio_tokenizer_encode.onnx`](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX/resolve/ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae/moss_audio_tokenizer_encode.onnx) | 797 KB | `<GỐC>/models/vieneu/moss_audio_tokenizer_encode.onnx` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Nhân bản giọng | [`moss_audio_tokenizer_encode.data`](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX/resolve/ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae/moss_audio_tokenizer_encode.data) | 42,4 MB | `<GỐC>/models/vieneu/moss_audio_tokenizer_encode.data` | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Nhân bản giọng | [`speaker_encoder.onnx`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/61b85e3d937fbbacb387714180e8182823512523/speaker_encoder.onnx) | 27,0 MB | `<GỐC>/models/vieneu/speaker_encoder.onnx` | [Apache-2.0](https://github.com/modelscope/3D-Speaker/blob/main/LICENSE) |
| Nhân bản giọng | [`denoiser.onnx`](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo/resolve/61b85e3d937fbbacb387714180e8182823512523/denoiser.onnx) | 40,7 MB | `<GỐC>/models/vieneu/denoiser.onnx` | [MIT](https://github.com/resemble-ai/resemble-enhance/blob/main/LICENSE) |
| Ngắt lượt thông minh | [`smart_turn_v3.2_cpu.onnx`](https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx) | 8,3 MB | `<GỐC>/models/smart_turn_v3.2_cpu.onnx` | [BSD-2-Clause](https://github.com/pipecat-ai/smart-turn/blob/main/LICENSE) |
| Gọi tên | [`wakeword_melspec.onnx`](https://github.com/livekit/rust-sdks/raw/06371a336d485cf6b51c75a3fee3d208f8f2eedb/livekit-wakeword/onnx/melspectrogram.onnx) | 1,0 MB | `<GỐC>/models/wakeword_melspec.onnx` | [Apache-2.0](https://github.com/livekit/rust-sdks/blob/06371a336d485cf6b51c75a3fee3d208f8f2eedb/LICENSE) |
| Nghe tiếng Việt chất lượng cao | [`parakeet_vi.onnx`](https://huggingface.co/OpenVoiceOS/nvidia-parakeet-ctc-0.6b-vietnamese-onnx/resolve/240d82cc243f7cf47d100b293c7dff96e65a04c2/model.onnx) | 931 KB | `<GỐC>/models/parakeet_vi.onnx` | [NVIDIA Open Model License](https://developer.download.nvidia.com/licenses/nvidia-open-model-license-agreement-june-2024.pdf) |
| Nghe tiếng Việt chất lượng cao | [`model.onnx_data`](https://huggingface.co/OpenVoiceOS/nvidia-parakeet-ctc-0.6b-vietnamese-onnx/resolve/240d82cc243f7cf47d100b293c7dff96e65a04c2/model.onnx_data) | 2,31 GB | `<GỐC>/models/model.onnx_data` | [NVIDIA Open Model License](https://developer.download.nvidia.com/licenses/nvidia-open-model-license-agreement-june-2024.pdf) |
| Nghe tiếng Việt chất lượng cao | [`parakeet_vi_vocab.json`](https://huggingface.co/OpenVoiceOS/nvidia-parakeet-ctc-0.6b-vietnamese-onnx/resolve/240d82cc243f7cf47d100b293c7dff96e65a04c2/vocab.txt) | 11 KB | `<GỐC>/models/parakeet_vi_vocab.json` | [NVIDIA Open Model License](https://developer.download.nvidia.com/licenses/nvidia-open-model-license-agreement-june-2024.pdf) |

### Giọng của gói Gọn (chỉ dùng phi thương mại)

Trang giới thiệu của giọng này ghi nó được tinh chỉnh từ giọng tiếng Anh Lessac, mà dữ liệu Lessac chỉ cho nghiên cứu và dùng cá nhân. Vì vậy nó không nằm trong gói Cơ bản.

| Dùng để | Tệp (bấm để tải) | Dung lượng | Đặt tại | Giấy phép |
|---|---|---|---|---|
| Giọng tiêu chuẩn (Piper) | [`vi_VN-vais1000-medium.onnx`](https://huggingface.co/rhasspy/piper-voices/resolve/0d907f158acc877ddeebcbf827659ee13bea8bcd/vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx) | 60,3 MB | `<GỐC>/models/piper/vi_VN-vais1000-medium.onnx` | [CC BY 4.0 + dữ liệu Lessac (chỉ phi thương mại)](https://creativecommons.org/licenses/by/4.0/) |
| Giọng tiêu chuẩn (Piper) | [`vi_VN-vais1000-medium.onnx.json`](https://huggingface.co/rhasspy/piper-voices/resolve/0d907f158acc877ddeebcbf827659ee13bea8bcd/vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx.json) | 5 KB | `<GỐC>/models/piper/vi_VN-vais1000-medium.onnx.json` | [CC BY 4.0 + dữ liệu Lessac (chỉ phi thương mại)](https://creativecommons.org/licenses/by/4.0/) |

## 5. Gặp trục trặc

| Hiện tượng | Cách xử lý |
|---|---|
| Đã đủ tệp nhưng Lyra chưa trả lời | Thoát hẳn Lyra ở khay hệ thống rồi mở lại |
| Có chữ trả lời nhưng không có tiếng | Gói Cơ bản: kiểm tra nhóm "Giọng đọc tiếng Việt tự nhiên" đã sẵn sàng. Gói Gọn: cài `espeak-ng` bằng `winget install eSpeak-NG.eSpeak-NG` |
| Báo không đủ chỗ trống | Dọn ổ đĩa, hoặc đặt mô hình trò chuyện ở ổ khác bằng nút "Chọn thư mục model có sẵn…" |
| Link không mở được | Dùng Cách B, hoặc chép địa chỉ hiện trên màn hình vào trình duyệt |

## Liên quan

- [Mô hình AI và tài nguyên](./02-mo-hinh-ai-va-tai-nguyen.md): chi tiết kỹ thuật
- [Sao lưu và xử lý sự cố](./05-sao-luu-va-xu-ly-su-co.md)
- [Giấy phép của bên thứ ba](../../THIRD_PARTY_NOTICES.md)
