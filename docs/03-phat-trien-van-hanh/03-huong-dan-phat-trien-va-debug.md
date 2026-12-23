---
title: "Hướng dẫn môi trường phát triển và debug"
updated: 2026-12-15
commit: 7c888819
status: living
covers:
  - liva-native-core/src/logging.rs
  - package.json
  - scripts/models.mjs
  - data/models-manifest.json
  - scripts/start_all.ps1
  - liva-desktop/src-tauri/tauri.conf.json
  - liva-native-core/Cargo.toml
  - liva-native-core/src/preflight.rs
  - crates/liva-tools/src/main.rs
---

# Hướng dẫn môi trường phát triển và debug

Tài liệu này dành cho người dựng môi trường phát triển LIVA: công cụ cần cài, thứ tự lệnh khởi tạo, cách chạy toàn bộ ứng dụng ở chế độ dev, cách kiểm tra máy và cách đọc log. Đường chạy dev đầy đủ (`npm run dev`) hiện chỉ có trên Windows vì nó gọi PowerShell; lõi Rust và giao diện vẫn build được riêng trên hệ điều hành khác.

## 1. Công cụ cần cài

| Công cụ | Yêu cầu | Nguồn trong repo |
|---|---|---|
| Rust | Ghim bản **`1.100.1`** qua `rust-toolchain.toml` (K102 `#276`; tối thiểu 1.91 cho edition 2024 let-chains như `liva-native-core/src/paths.rs#data_dir` và crate `sonora` 0.3). `rustup` tự tải đúng bản kèm `rustfmt` và `clippy` | `rust-toolchain.toml`, `liva-native-core/Cargo.toml:6`, `.github/workflows/test.yml:92-96` |
| Node.js | Từ 20 trở lên theo trường `engines.node` của `package.json` gốc; CI dùng 22 | `.github/workflows/test.yml:25-28` |
| LLVM/Clang | Cần `libclang` để sinh binding khi biên dịch llama.cpp; đặt `LIBCLANG_PATH` trỏ vào thư mục `bin` của LLVM. CI cài bằng `choco install llvm` | `.github/workflows/test.yml:327`, `.github/workflows/test.yml:348-349` |
| CMake | Llama.cpp được biên dịch từ mã C++ qua crate `cmake` | (khai báo trong `Cargo.lock`, gói `cmake`) |
| Bộ biên dịch C++ | Trên Windows: MSVC (Visual Studio Build Tools, workload "Desktop development with C++") cho target `x86_64-pc-windows-msvc` | — |
| `espeak-ng` | Trên `PATH` hoặc trỏ bằng `LIVA_ESPEAK_PATH`; TTS Piper/VieNeu dùng nó để chuyển chữ thành âm vị | `liva-native-core/src/tts/espeak.rs#tim_espeak` (chẩn đoán `--preflight` dùng cùng hàm này) |
| `ffmpeg` | Trên `PATH`; chỉ cần cho tin nhắn thoại Telegram | `liva-native-core/src/telegram.rs#process_voice_message` |
| CUDA Toolkit 12.x (tuỳ chọn) | Chỉ cho bản `--features cuda`; bản CPU không cần | `scripts/stage-cuda-redist.mjs#DLL` |

Không có cấu hình linker riêng: `.cargo/config.toml` chỉ có một khối `[build]` rỗng kèm chú thích. Yêu cầu tối thiểu về phiên bản Windows, dung lượng VRAM hay phiên bản driver NVIDIA chưa được đo và không có trong code.

## 2. Khởi tạo lần đầu

Chạy ở gốc repo, theo thứ tự:

```powershell
# 1. Cài phụ thuộc JavaScript cho mọi workspace npm
npm install

# 2. Tải bộ model tối thiểu (profile "minimal")
npm run setup:models

# 3. Kiểm tra file model trên đĩa
npm run doctor

# 4. Build giao diện liva-ui
npm run build:ui
```

`npm run setup` (script `setup` trong `package.json` gốc) gộp bước 1 và 4.

**Bước 2 tải nhiều hơn VAD/GTCRN/embedding.** `setup:models` gọi `scripts/models.mjs#fetchModels` với profile `minimal` (`scripts/models.mjs#locTheoProfile`). Danh sách file nằm ở `data/models-manifest.json`, mục có `"profile": "minimal"` (`data/models-manifest.json:197`): LLM chat gemma-4-E4B (GGUF), STT Nemotron, TTS Piper tiếng Việt, giọng VieNeu (Trúc Ly), embedding cho bộ nhớ dài hạn, Silero VAD và GTCRN. Cộng trường `bytes` của 25 mục `minimal` đó được 6,13 GB (~5,71 GiB, đếm từ `data/models-manifest.json`, khớp [mô hình AI](./02-mo-hinh-ai-va-tai-nguyen.md)). Tuỳ chọn hay dùng:

| Lệnh | Tác dụng |
|---|---|
| `npm run setup:models -- --profile full` | Tải thêm các nhóm tuỳ chọn (vision, nhân bản giọng, wake word, Parakeet…; không gồm các model thay thế đánh dấu `profile: "none"`) |
| `npm run setup:models -- --only stt,rag` | Chỉ tải các nhóm được nêu (kể cả nhóm `profile: "none"` như `--only chat-alt` cho Nemotron-SEA-LION-v5-E4B / Qwen3-VL-2B) |
| `npm run setup:models -- --llm-dir <thư mục>` | Đặt thư mục chứa GGUF; mặc định là `ai.localModelsDir` trong `data/liva-config.json`, nếu không có thì `models/llm` |
| `npm run setup:models -- --dry-run` | Chỉ in danh sách sẽ tải |

**Bước 3 chỉ kiểm file model.** `scripts/models.mjs#doctor` so từng file trong manifest với đĩa, in trạng thái theo nhóm năng lực và thoát 1 khi thiếu model bắt buộc. Nó không kiểm phần cứng, CUDA hay công cụ ngoài; việc đó thuộc `--preflight` ở mục 4.

## 3. Chạy ở chế độ phát triển

### 3.1. Toàn bộ ứng dụng — `npm run dev` (Windows)

`npm run dev` (script `dev` trong `package.json` gốc) chạy `scripts/start_all.ps1` qua PowerShell. Script này:

1. Giải phóng cổng 5173 nếu đang bị một tiến trình dev của chính repo giữ; gặp tiến trình lạ thì dừng và báo lỗi.
2. Khởi động liva-ui (`npm run dev` trong `liva-ui/`, Vite cổng 5173) và chờ cổng mở (`scripts/start_all.ps1:183-194`).
3. Chạy `npx tauri dev --no-dev-server` trong `liva-desktop/`, thêm `--features cuda` khi tìm thấy `nvcc` hoặc khi `LIVA_DEV_CUDA=1`; `LIVA_DEV_CUDA=0` hoặc tham số `-NoCuda` thì tắt (`scripts/start_all.ps1:218-230`).

`scripts/start_all.ps1 -CheckOnly` chỉ in báo cáo: chạy `--preflight` trên binary đã build (ưu tiên bản release) rồi chạy `npm run doctor`, không khởi động gì (`scripts/start_all.ps1:95-135`).

### 3.2. Chỉ vỏ Tauri

`liva-desktop/src-tauri/tauri.conf.json` khai báo `devUrl` là `http://localhost:5173` và không có `beforeDevCommand` (`liva-desktop/src-tauri/tauri.conf.json:7-9`). Vì vậy `npx tauri dev` chạy trực tiếp trong `liva-desktop/` sẽ không tự bật giao diện: phải chạy `npm run dev -w liva-ui` trước ở một terminal khác.

### 3.3. Chỉ lõi Rust (không giao diện)

```powershell
cargo run -p liva-native-core --bin liva-native-core -j 2
```

Phải ghi `--bin` vì gói `liva-native-core` có chín binary (`liva-native-core`, `ttft_bench`, `kv_snapshot_probe`, `wer_bench`, `token_count`, `smart_turn_eval`, `vieneu_probe`, `voice_turn_replay`, `wakeword_benchmark`), đặt `autobins = false` và không có `default-run` (`liva-native-core/Cargo.toml:8`, `liva-native-core/Cargo.toml:149-183`). Binary này nói JSON lines qua stdin/stdout và thoát khi stdin đóng; log đi ra stderr (`liva-native-core/src/main.rs#async_main`).

## 4. Kiểm tra máy

| Lệnh | Kiểm cái gì | Mã thoát |
|---|---|---|
| `npm run doctor` | File model trên đĩa so với manifest (`scripts/models.mjs#doctor`) | 1 khi thiếu model bắt buộc |
| `cargo run -p liva-native-core --bin liva-native-core -- --preflight` | Môi trường chạy: profile build, CUDA/GPU, `espeak-ng`, `ffmpeg`, `vec0` của sqlite-vec, khoá mã hoá có phải khoá mặc định hay không (`liva-native-core/src/preflight.rs#chay`) | Luôn 0 — chỉ báo cáo |
| `cargo run -p liva-tools -- doctor` | RAM trống (ngưỡng mặc định `--min-ram-gb 4.0`), mở một DB **trong bộ nhớ**, mã hoá thử bằng một khoá thử, tìm file GGUF router (`crates/liva-tools/src/main.rs#run_doctor`, `crates/liva-tools/src/main.rs#DoctorArgs`). Không đụng DB hay khoá thật của người dùng | Khác 0 chỉ khi RAM trống dưới ngưỡng |

**[OK]** `--preflight` có trong mọi bản build của lõi và được xử lý ngay đầu `main`, trước khi dựng runtime Tokio hay mở DB (`liva-native-core/src/main.rs#main`).

## 5. Quy tắc biên dịch

Quy tắc dự án trong `AGENTS.md` (mục "RAM Guardrails"):

1. Chạy `cargo check` / `cargo build` / `cargo test` tuần tự, không chạy song song nhiều lệnh ở nhiều terminal.
2. Luôn thêm `-j 2`, và `-- --test-threads 2` khi chạy test. CI cũng dùng đúng các cờ này (`.github/workflows/test.yml:269`, `.github/workflows/test.yml:376-389`).

```powershell
cargo check --workspace -j 2
cargo test -p liva-native-core -j 2 -- --test-threads 2
```

Lần build đầu rất lâu vì llama.cpp được biên dịch từ mã nguồn C++.

Để đóng gói lặp lại bộ cài Windows CUDA (`--features cuda`, quy trình Lối C từ K227 / PR `#374`), dùng trình điều phối một bước `npm run release:windows:cuda` (`scripts/build-windows-cuda-release.mjs#validatePreflight`, kiểm thử đơn vị trong `npm run test:installer`; chi tiết tham số và SOP 5 bước xem tại [04-kiem-thu-va-ci.md](./04-kiem-thu-va-ci.md#4-workflow-releaseyml)).

## 6. Log và debug

### 6.1. Log của lõi Rust

Lõi và vỏ Tauri dùng `tracing` + `tracing-subscriber`. Bộ lọc đọc từ `RUST_LOG`; để trống hoặc sai cú pháp thì dùng `info` (`liva-native-core/src/lib.rs#tracing_env_filter`). Lõi standalone ghi log ra stderr để không lẫn với IPC trên stdout.

**Log file cục bộ (R6-5, `64caa8c0`, `d39257ec`).** Binary độc lập `liva-native-core` còn ghi cùng nội dung (không mã màu ANSI, cùng bộ lọc `RUST_LOG`) ra file xoay vòng trong `<data_dir>/logs/` (`liva-native-core/src/logging.rs#log_dir`; `data_dir` xem [cấu hình](./01-cau-hinh-va-bien-moi-truong.md)): `liva.log` là file hiện tại, `liva.1.log` … cũ dần, mỗi file tối đa 2 MiB (`MAX_LOG_FILE_BYTES`), tối đa 5 file (`MAX_LOG_FILES`); hai con số này là giá trị tạm, chưa đo. Mặc định chỉ mức `info` trở lên, và mức `info` trở lên không được chứa lời người dùng, nội dung trả lời hay khoá (test `liva-native-core/tests/log_privacy_tests.rs`). Không có đường tự gửi log đi: muốn đính kèm khi báo lỗi thì mở thư mục và gửi tay. Cửa sổ dashboard gọi lệnh `diagnostics:log_info` để lấy đường dẫn thư mục và tên, dung lượng từng file (không đọc nội dung). Giới hạn: vỏ Tauri vẫn khởi tạo `tracing` riêng (`liva-desktop/src-tauri/src/lib.rs`) và chưa ghi file này; chưa có giao diện nào gọi `diagnostics:log_info`.

Từ R21 (`ada0cf7b`), mỗi lần nạp model (nạp lần đầu và tráo model) lõi ghi một dòng `info` "llama.cpp: thông tin hệ thống sau khi nạp model" với các trường `llama_system_info` (chuỗi của `llama_print_system_info`, gộp thành một dòng: cờ ISA như AVX2, AVX512), `n_threads`, `n_threads_batch`, `n_batch`, `n_ubatch` (`liva-native-core/src/llm/engine.rs#log_load_system_info`). Dùng dòng này để biết bản llama.cpp đang chạy có những tập lệnh CPU nào. Từ R23 (`d9bd48ad`), `n_threads_batch` mặc định bằng `n_threads` và đổi riêng được qua `LIVA_LLM_THREADS_BATCH` (`liva-native-core/src/llm/engine.rs#llm_thread_batch_count`).

```powershell
$env:RUST_LOG = "info,liva_native_core=debug,liva_storage=debug,liva_llm=debug,liva_cua=debug"
cargo run -p liva-native-core --bin liva-native-core 2> core.log
```

### 6.2. DevTools của giao diện

Ở bản debug (`tauri dev`), mở DevTools của WebView bằng chuột phải → Inspect. Tab Console hiện log của `liva-ui/src/utils/logger.ts#logger`, mỗi dòng có tiền tố `[LIVA][<MỨC>]`:

- Từng chunk của sự kiện `ipc-stream:<reqId>` được ghi ở mức debug (`liva-ui/src/composables/useGateway.ts#handleTauriStream`), nên chỉ thấy khi bật mức Verbose trong Console.
- `TauriAdapter` chỉ ghi log khi một lệnh lỗi hoặc không khả dụng (`liva-ui/src/platform/TauriAdapter.ts#TauriAdapter`).
- Không có log cho dữ liệu viseme của avatar.

## 7. Hạn chế đã biết

- **[ĐÃ CHẶN FAIL-CLOSED — K248]** `npm run test:e2e` gọi `scripts/e2e-test-suite.mjs` (`scripts/e2e-test-suite.mjs#buildDeprecatedSuiteMessage`, trước đây quay số tới gateway WebSocket đã bị xoá ở `f041c08`), nay thoát ngay mã `2` (`< 100 ms`, không spawn binary, không quay số WebSocket) và chỉ rõ sang `npm run e2e:gateway` (`scripts/e2e-gateway-ci.mjs` qua stdin); hành vi này cùng bộ kiểm tra tài liệu `scripts/docs-check.mjs` được khoá bằng `scripts/docs-check.test.mjs` (chạy trong `npm run docs:check` và job CI `Docs Gates`).
- **[THIẾU]** Phần lớn tệp trong `liva-native-core/src/bin/` không được build: gói đặt `autobins = false` và chỉ khai báo mười `[[bin]]` (`liva-native-core/Cargo.toml:8`, `liva-native-core/Cargo.toml:150-188`). `npm run wake:benchmark` (`package.json:51`) chạy được vì `wakeword_benchmark` nằm trong số đó.
- **[MỘT PHẦN]** `npm run dev` và `scripts/start_all.ps1` chỉ chạy được trên Windows (PowerShell, `npm.cmd`, `Get-NetTCPConnection`). Trên hệ điều hành khác phải chạy liva-ui và `tauri dev` bằng tay như mục 3.2.

## Liên quan

- [01-cau-hinh-va-bien-moi-truong.md](./01-cau-hinh-va-bien-moi-truong.md) — biến môi trường `LIVA_*` mà lõi đọc
- [02-mo-hinh-ai-va-tai-nguyen.md](./02-mo-hinh-ai-va-tai-nguyen.md) — chi tiết model và manifest
- [04-kiem-thu-va-ci.md](./04-kiem-thu-va-ci.md) — lệnh kiểm thử và các job CI
- [05-sao-luu-va-xu-ly-su-co.md](./05-sao-luu-va-xu-ly-su-co.md) — sao lưu dữ liệu và xử lý sự cố
- [../02-thanh-phan/06-liva-tools.md](../02-thanh-phan/06-liva-tools.md) — CLI `liva-tools` (probe, bench, doctor, eval)
- [../README.md](../README.md) — quy ước tài liệu
