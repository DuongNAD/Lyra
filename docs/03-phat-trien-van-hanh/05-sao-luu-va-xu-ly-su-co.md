---
title: "Sao lưu dữ liệu và xử lý sự cố"
updated: 2026-12-21
commit: aa25b40a
status: living
covers:
  - liva-native-core/src/persistence_backup.rs
  - liva-native-core/tests/sqlite_backup_restore.rs
  - liva-native-core/src/boot.rs
  - liva-native-core/src/paths.rs
  - liva-native-core/src/governor.rs
  - liva-native-core/src/wake.rs
  - crates/liva-tools/src/main.rs
---

# Sao lưu dữ liệu và xử lý sự cố

Tài liệu này mô tả dữ liệu cần giữ (database SQLite và khoá mã hoá), hai hàm sao lưu/khôi phục có trong lõi, và các sự cố thường gặp khi chạy LIVA. Điểm quan trọng nhất: `backup_database` và `restore_database` đã có và được test, nhưng **chưa có lệnh CLI, lệnh IPC hay nút giao diện nào gọi chúng** — người dùng hiện không có cách sao lưu/khôi phục qua LIVA.

## 1. Dữ liệu cần giữ

### 1.1. Database

| Câu hỏi | Trả lời | Nguồn |
|---|---|---|
| Tệp nằm ở đâu | `LIVA_DB_PATH` nếu đặt; nếu không là `<data_dir>/agents/liva_core/structured_memory.sqlite` | `liva-native-core/src/paths.rs#database_path`, `liva-native-core/src/paths.rs#default_database_path`, `liva-native-core/src/boot.rs#build_app_state` |
| `data_dir` là gì | Ưu tiên tuyệt đối `<LIVA_HOME>/data` nếu `LIVA_HOME` khác rỗng. Nếu không đặt `LIVA_HOME`: trong cây nguồn là thư mục `data/` chứa `data/liva-config.json` (dò ở thư mục hiện tại, `..`, `../..`); ngoài cây nguồn là `<home>/data` với `home` là `%LOCALAPPDATA%\com.liva.cognitive-os` (hoặc neo cũ `%LOCALAPPDATA%\LIVA` nếu dữ liệu thật còn ở đó) trên Windows, `~/Library/Application Support/com.liva.cognitive-os` trên macOS (`liva-native-core/src/paths.rs#mac_app_support_dir`), và `$XDG_DATA_HOME/com.liva.cognitive-os` hoặc `$HOME/.local/share/com.liva.cognitive-os` trên Linux | `liva-native-core/src/paths.rs#data_dir`, `liva-native-core/src/paths.rs#user_home_dir` |
| Chế độ journal | WAL, `wal_autocheckpoint = 1000`, `busy_timeout = 5000` ms | `crates/liva-storage/src/pragmas.rs#configure_connection` |

Ở chế độ WAL, dữ liệu đã commit có thể còn nằm trong tệp `-wal` cạnh tệp chính. Vì vậy chép riêng tệp `.sqlite` khi LIVA đang chạy, hoặc xoá `-wal`/`-shm`, đều có thể làm mất dữ liệu.

Lúc khởi động, lõi cảnh báo nếu thấy database ở vị trí cũ khác với tệp đang dùng, nhưng không tự gộp (`liva-native-core/src/paths.rs#stray_database_paths`).

### 1.2. Khoá mã hoá

Fact trong DB được mã hoá. Thứ tự chọn khoá lúc boot (`liva-native-core/src/lib.rs#resolve_and_rekey`):

1. `LIVA_ENCRYPTION_KEY` nếu đặt và khác khoá mặc định.
2. Nếu không: khoá thiết bị trong tệp `.device_key` cạnh DB, niêm phong bằng DPAPI phạm vi người dùng hiện tại (chỉ Windows; hệ khác phải đặt `LIVA_ENCRYPTION_KEY`) (`liva-native-core/src/keystore.rs#load_or_create_device_key`). Khoá sinh lần đầu được hiện **một lần** trong hộp thoại có nút "Chép khoá" (`liva-native-core/src/escrow_dialog.rs#show`); chép bằng nút này thì Windows không lưu khoá vào lịch sử clipboard.

Tệp `.device_key` không mở được trên máy hoặc tài khoản Windows khác. Muốn khôi phục ở máy khác thì phải giữ bản chép khoá hiển thị lần đầu và đặt nó vào `LIVA_ENCRYPTION_KEY`.

## 2. Sao lưu trực tuyến — `backup_database`

**[THIẾU]** Điểm vào cho người dùng. Ngoài định nghĩa trong `liva-native-core/src/persistence_backup.rs`, hàm chỉ được gọi từ test `liva-native-core/tests/sqlite_backup_restore.rs#online_backup_va_restore_atomic_giu_ban_rollback`. Không có lệnh `liva-tools`, lệnh IPC hay lệnh Tauri nào bọc nó.

Hàm `liva-native-core/src/persistence_backup.rs#backup_database` nhận `DatabasePool`, đường dẫn đích và `key_id`, rồi:

1. Kiểm `key_id` là 32 ký tự hex — dấu vân tay 16 byte của khoá, không phải khoá (`liva-native-core/src/crypto.rs#EncryptionEngine::key_id`). Từ chối nếu tệp đích hoặc manifest đã tồn tại.
2. Chạy online backup của SQLite (`Connection::backup` của rusqlite, tức API `sqlite3_backup_*`) **bên trong luồng ghi của DbActor**, qua `liva-native-core/src/db_actor.rs#DbActorHandle::blocking_execute`. Luồng đọc (WAL) không bị chặn; các lệnh ghi khác xếp hàng chờ tới khi sao lưu xong.
3. Ghi ra một tệp tạm cạnh đích, kiểm bằng `PRAGMA quick_check` và `PRAGMA foreign_key_check`, đọc `PRAGMA user_version` làm phiên bản schema (`liva-native-core/src/persistence_backup.rs#validate_sqlite`), fsync, rồi tính SHA-256.
4. Ghi manifest JSON tên `<tệp sao lưu>.manifest.json` (`liva-native-core/src/persistence_backup.rs#backup_manifest_path`) gồm `manifest_version` (= 2), `created_unix_ms`, `bytes`, `sha256`, `schema_version`, `key_id` (`liva-native-core/src/persistence_backup.rs#BackupMetadata`).
5. Đổi tên tệp tạm thành tệp đích, rồi đến manifest. Lỗi ở bất kỳ bước nào thì tệp tạm bị xoá.

## 3. Khôi phục — `restore_database`

**[THIẾU]** Điểm vào cho người dùng — cùng tình trạng như mục 2. Hàm được test ở `liva-native-core/tests/sqlite_backup_restore.rs#restore_tu_choi_backup_bi_sua_va_khong_dung_database_hien_tai` và `liva-native-core/tests/sqlite_backup_restore.rs#restore_tu_choi_sai_khoa_truoc_khi_dung_target_va_khoi_phuc_dung_khoa`.

Đây là khôi phục **ngoại tuyến**: hàm không tự dừng LIVA, nên người gọi phải bảo đảm không còn tiến trình nào mở DB đích. `liva-native-core/src/persistence_backup.rs#restore_database` làm theo thứ tự:

1. Đọc manifest; từ chối nếu `manifest_version` khác 2 hoặc `key_id` khác khoá đang dùng ("encryption key does not match backup manifest").
2. Tính lại kích thước và SHA-256 của tệp sao lưu; lệch so với manifest thì từ chối.
3. Chạy `quick_check` + `foreign_key_check` trên tệp sao lưu; `user_version` phải khớp `schema_version` trong manifest.
4. Chép tệp sao lưu sang một tệp tạm cạnh DB đích bằng API backup của SQLite (kết nối chỉ đọc), kiểm lại, fsync.
5. Nếu DB đích đã có: đổi tên nó thành một tệp ẩn cùng thư mục, dạng `.<tên DB>.pre-restore.<uuid>.sqlite.rollback`, và **chuyển kèm** `-wal`, `-shm` sang tên tương ứng. Lỗi giữa chừng thì trả các tệp về chỗ cũ.
6. Đổi tên tệp tạm thành DB đích. Kết quả trả về gồm số byte đã khôi phục và đường dẫn bản rollback.

**Không xoá `-wal`/`-shm` bằng tay.** Hai tệp đó có thể giữ giao dịch đã commit nhưng chưa ghi vào tệp chính; xoá đi là mất dữ liệu của chính bản bạn định giữ lại. `restore_database` chuyển chúng đi cùng bản rollback vì lý do này.

**Cách tạm khi chưa có điểm vào** (thao tác tay, không có test trong repo): đóng LIVA, xác nhận không còn tiến trình lõi hay vỏ desktop nào chạy, rồi chép hoặc di chuyển **cả bộ** tệp `.sqlite`, `-wal`, `-shm` cùng lúc. Giữ kèm bản chép khoá mã hoá (mục 1.2).

## 4. Xử lý sự cố

### 4.1. Kiểm tra nhanh

| Lệnh | Dùng khi |
|---|---|
| `cargo run -p liva-native-core --bin liva-native-core -- --preflight` | Muốn biết máy thiếu gì để chạy: CUDA/GPU, `espeak-ng`, `ffmpeg`, `vec0`, khoá mặc định (`liva-native-core/src/preflight.rs#chay`). Luôn thoát 0 |
| `npm run doctor` | Muốn biết thiếu file model nào (`scripts/models.mjs#doctor`) |
| `cargo run -p liva-tools -- doctor` | Kiểm RAM trống so với ngưỡng (mặc định 4 GB), engine DB và mã hoá trên dữ liệu thử (`crates/liva-tools/src/main.rs#run_doctor`) |

### 4.2. Thiếu RAM hoặc VRAM

Ngưỡng RAM/VRAM "an toàn" chưa được đo; không có hằng số nào trong code định nghĩa nó.

- **`LIVA_LLM_N_GPU_LAYERS`**: không đặt thì lõi tự chọn theo VRAM trống và kích thước model + projector (`liva-native-core/src/boot.rs#gpu_layers_mac_dinh`); không đọc được VRAM thì chạy CPU. Đặt tay một số lớn hơn mức VRAM cho phép sẽ gây thiếu VRAM — xoá biến này để quay về tự chọn, hoặc đặt `0` để chạy CPU.
- **`LIVA_LLM_N_CTX`**: mặc định 4096 (`liva-native-core/src/boot.rs#build_app_state`). Tăng lên thì KV cache lớn theo; giảm hoặc bỏ biến nếu thiếu bộ nhớ.
- **`LIVA_PROACTIVE`** (U29, **[MỘT PHẦN]**): vòng lặp chủ động tắt mặc định. Khi đặt `1`, sổ báo cáo có thể xuất hiện báo cáo `important` "Lyra nhắc: …" (`kind = proactive_reminder`) mỗi khi có báo cáo `urgent` chưa đọc, một lần cho mỗi sự kiện (`liva-native-core/src/proactive.rs#spawn`). Muốn dừng: bỏ biến rồi khởi động lại lõi; muốn thưa hơn: giảm `LIVA_PROACTIVE_MAX_PER_HOUR` hoặc `LIVA_PROACTIVE_MAX_PER_DAY` (`0` là không tick nào). Máy đang bận (toàn màn hình, GPU ngoài LIVA vượt `LIVA_BUSY_GPU_PERCENT`, hoặc `LIVA_GAME_MODE=on`) thì tick bị bỏ, log có dòng `skipped_load`.
- **[OK]** Tự xả projector thị giác (K87 / `N74`). `VisualGovernor` có thời gian nghỉ mặc định `15` giây, chỉnh qua `LIVA_VLM_COOLDOWN_SECS` (`liva-native-core/src/governor.rs#VisualGovernor::default`). Tác vụ nền trong `liva-native-core/src/boot.rs#spawn_background_services` (chu kỳ mặc định `5` giây, chỉnh qua `LIVA_VLM_IDLE_CHECK_INTERVAL_SECS`) gọi `liva-native-core/src/boot.rs#check_vlm_idle_unload` để giải phóng thật projector thị giác `mmproj` (`MtmdContext`) khỏi RAM/VRAM khi hết cửa sổ nghỉ; lượt `vision:ask` kế tiếp tự nạp lại từ `mmproj_path` đã giữ nguyên.

Chạy `--preflight` để xem lõi quyết định số lớp GPU thế nào trên máy hiện tại.

### 4.3. `SQLITE_BUSY` / `database is locked`

- **Nguyên nhân:** một tiến trình khác giữ khoá ghi trên cùng tệp — công cụ xem SQLite, một script, hoặc một phiên LIVA thứ hai. Mỗi kết nối chờ tối đa 5000 ms trước khi báo lỗi (`crates/liva-storage/src/pragmas.rs#configure_connection`). Lỗi khoá tạm thời được phân loại để thử lại ở `liva-native-core/src/db.rs#is_transient_sqlite_lock_error`.
- **Cách xử lý:**
  1. Đóng mọi công cụ bên ngoài đang mở tệp DB; bảo đảm chỉ một tiến trình LIVA chạy.
  2. Trong mã nguồn, mọi thao tác ghi phải đi qua actor ghi `DbActorHandle` (ví dụ `liva-native-core/src/db_actor.rs#DbActorHandle::blocking_execute`), không mở kết nối ghi riêng.
- Không có lệnh CLI nào chạy checkpoint WAL. SQLite tự checkpoint theo `wal_autocheckpoint`.

### 4.4. `liva-tools probe db` làm gì

`cargo run -p liva-tools -- probe db` **không** kiểm DB của người dùng: không có `--path` thì nó mở một pool trong bộ nhớ. Nó chỉ in `PRAGMA journal_mode` và chạy `SELECT 1 + 1` (`crates/liva-tools/src/main.rs#run_probe`). Với `--path <tệp>`, nó mở tệp ở chế độ đọc-ghi có tạo mới và chạy khởi tạo schema (`liva-native-core/src/db.rs#DatabasePool::new`): gõ sai đường dẫn sẽ sinh một DB rỗng mới, còn chạy lên DB đang dùng thì thành thêm một tiến trình ghi. Lệnh này không đếm bảng, không kiểm bảng vector và không checkpoint WAL.

### 4.5. Không kích hoạt bằng giọng nói, hoặc micro không phản hồi

- **Wake word tắt mặc định.** `LIVA_WAKE_MODE` không đặt thì chế độ là `off` (`liva-native-core/src/wake.rs#WakeGate::from_env`). Các giá trị bật: `asr_prefix`, `trained_model`, `hybrid` (nếu thiếu file classifier cục bộ thì `trained_model`/`hybrid` tự lùi về `asr_prefix` kèm dòng `WARN`). Cụm từ mặc định là `hey lyra,lyra,hey lira,hai lyra,hey laira,laira,lire,lyra oi,chao lyra,hey liva` (`liva-native-core/src/wake.rs#DEFAULT_WAKE_PHRASES`, so khớp theo ranh giới từ), đổi bằng `LIVA_WAKE_PHRASES`. Model opt-in cục bộ `wake_lyra_best_medium.onnx` yêu cầu tự đặt `LIVA_WAKE_THRESHOLD=0.85` (mặc định giữ `0,58`).
- **Trên macOS, lõi thu micro trực tiếp** (`liva-native-core/src/webrtc/mic_capture.rs#MicCapture::start`); thiếu quyền thì bật Lyra ở Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Micrô.
- **Trên hệ khác, micro được thu trong WebView**, qua `navigator.mediaDevices.getUserMedia` (`liva-ui/src/composables/useVoicePipeline.ts#useVoicePipeline`), không phải trong lõi Rust. Lỗi quyền được phân loại và hiện trên giao diện (`liva-ui/src/composables/useVoicePipeline.ts#classifyMicError`). Trên Windows, mở Settings → Privacy & security → Microphone và kiểm cả quyền cho ứng dụng desktop.
- **`liva-tools probe stt` không dùng micro.** Nó chạy model Parakeet trên tệp WAV truyền qua `--clip`, hoặc trên 1 giây im lặng nếu không có `--clip`. Thiếu model Parakeet thì nó chỉ in kết quả giả lập rồi thoát thành công (`crates/liva-tools/src/main.rs#run_probe`). Chỉ dùng nó để kiểm model STT với một tệp ghi âm sẵn.

### 4.6. Lõi chết giữa một lượt thoại

- Mỗi lượt thoại mở một dòng bảng `turn_ledger` lúc bắt đầu và đóng lúc kết thúc (`liva-native-core/src/db/turn_ledger.rs#open_turn`, `liva-native-core/src/db/turn_ledger.rs#close_turn`). Tiến trình chết giữa lượt thì dòng đó còn mở.
- Lần khởi động sau, `liva-native-core/src/boot.rs#build_app_state` gọi `liva-native-core/src/db/turn_ledger.rs#repair_open_turns`: mọi dòng chưa đóng thành `outcome = 'interrupted'`, `ended_at` = giờ lúc khởi động, và log `INFO` ghi số dòng đã đóng. Không xoá dòng nào. Lỗi khi sửa chỉ ghi `WARN`, lõi vẫn khởi động.
- **Giả định một tiến trình chủ trên một file DB.** Hàm sửa đóng *mọi* lượt còn mở, nên chạy một phiên LIVA thứ hai (hoặc dựng `AppState` bằng công cụ khác) trên cùng file lúc phiên đầu đang trả lời sẽ đóng nhầm lượt đang chạy thật. Vì vậy việc sửa chỉ nằm ở `build_app_state`, không nằm trong `Database::new`.
- Từ N13c (`7fad0203`) lượt chat văn bản, Telegram và API OpenAI cũng ghi sổ này (`entry_path` = `chat`, `telegram`, `openai`), nên chết giữa các lượt đó cũng để lại dòng mở để `repair_open_turns` đóng thành `interrupted`. Lượt chữ mà đường vào bị huỷ giữa chừng (guard bị drop, không phải tiến trình chết) được đóng thành `aborted`. Lượt trả lời bằng Active Recall (không qua LLM) không mở dòng nào. **[MỘT PHẦN]**: lượt `aborted` của đường thoại mang nhãn lý do huỷ trong `err_kind` từ N13f (`d00da2c2`; `session_cancelled`, `user_cancelled`, `cancelled_before_generation`) nên khi đọc sổ phải lọc lỗi theo `outcome = 'error'`, không theo `err_kind` khác rỗng; `err_kind` của lượt `aborted` ở đường chữ vẫn trống; `dropped_slices` luôn trống, và `partial_reply` chỉ có giá trị ở đường thoại khi người dùng đã nghe ≥ 1 mệnh đề trước lúc bị ngắt (N23: đường xác nhận đã nối production trên widget desktop `#44`/`#45` qua `voice:ack_playing`, Cốc `#73`/`#121` qua `AckPlaying`, và hậu-LLM M44 `#170`, nhưng vẫn thiếu lượt đo đầu-cuối trên giọng nói thật qua ứng dụng desktop; xem [harness](../01-kien-truc/05-harness-va-system-prompt.md) mục 10 điểm 11 và 17).
- Từ N13e (`f5a00a85`) lõi còn đóng các câu hỏi xác nhận quá hạn từ lần chạy trước thành `expired` trong bảng `turn_events` lúc `build_app_state` (log `INFO` ghi số câu hỏi; lỗi chỉ ghi `WARN`). Không xoá dòng nào.
- **Ghim chốt đồng ý U20 lúc khởi động (`U20-FU`, `#129`):** `liva-native-core/src/boot.rs#build_app_state` ghim đường dẫn tuyệt đối của `consent.json` theo đường dẫn DB và nạp chốt thu hồi tồn đọng từ bảng `visual_consent_guard` / tệp đánh dấu vào RAM trước khi chạy các dịch vụ nền (gồm cổng Body Link `LIVA_CUP_ENABLE` và bộ thu thập U20 tắt mặc định).
- **File KV persona là bộ nhớ đệm, không phải dữ liệu cần sao lưu (N16).** `data/kv_cache/*.kvseq` (khoảng 15,9 MB mỗi file với persona 545 token trên gemma-4-E4B, số đo ngày 30/11/2026) được dựng lại bằng warm-up nếu mất; file lạ hoặc không khớp tiền tố persona bị lõi xoá và dựng lại. Từ G1 (`d8c97e6a`) `.gitignore` bỏ qua `data/kv_cache/`, nên các file này không vào git. Xoá cả thư mục là an toàn, lần khởi động kế tiếp chậm hơn một lần warm-up. Tắt hẳn bằng `LIVA_KV_CACHE_FILE=0`.

### 4.7. Không có model khi khởi động

- Nếu `ai.provider` là `local` mà lõi không nạp được model lúc khởi động, lõi vẫn chạy và chat trả `No model loaded`. Từ N22a (`750d3e1d`) lõi còn ghi một báo cáo `important` (`kind = model_load_failed`, tiêu đề "Lyra chưa nạp được model ngôn ngữ") vào bảng `lyra_reports` (`liva-native-core/src/boot.rs#report_if_router_model_missing`); đường dẫn model nằm trong `body` mã hoá, nguyên nhân chi tiết nằm ở nhật ký khởi động. Báo cáo xem được qua lệnh `reports:list` (chỉ cửa sổ dashboard; màn hình là `liva-ui/src/components/dashboard/ReportsView.vue`, N22b). Từ N28 báo cáo còn có nguồn hạn chót Sirius và thẻ Vega khi đặt `SIRIUS_HUB`/`VEGA_HUB`.
- Nếu có `TELEGRAM_BOT_TOKEN` và `TELEGRAM_ALLOWED_IDS`, tiêu đề đó cũng được đẩy tới các ID trong danh sách, trừ khi tắt bằng `LIVA_REPORT_PUSH=0`, đang trong giờ yên lặng (`LIVA_REPORT_QUIET_HOURS`, mặc định `22-7`; chỉ `urgent` vượt được) hoặc đã đủ `LIVA_REPORT_PUSH_PER_HOUR` tin trong 60 phút. Chi tiết ở [cấu hình](./01-cau-hinh-va-bien-moi-truong.md).

### 4.8. Xử lý sự cố lộ token hoặc khoá bí mật

> **Phạm vi:** mục này chỉ hướng dẫn thao tác kỹ thuật để thu hồi, xoay khoá và khoanh vùng dữ liệu cục bộ trên thiết bị, **không phải tư vấn pháp lý**. Nếu triển khai LIVA cho nhiều người dùng hoặc trong tổ chức (bối cảnh B ở [18-tuan-thu-du-lieu-ca-nhan.md](../04-ke-hoach/18-tuan-thu-du-lieu-ca-nhan.md)), người vận hành cần tự đối chiếu các nghĩa vụ thông báo sự cố vi phạm dữ liệu cá nhân với cố vấn pháp lý phù hợp.

Khi nghi ngờ hoặc xác nhận một token hay khoá bí mật đã bị lộ (dán nhầm vào log, chia sẻ tệp cấu hình, mất thiết bị, hoặc máy bị truy cập trái phép), xử lý theo thứ tự ưu tiên: **ngắt kênh bị lộ trước → thu hồi tại nhà cung cấp ngoài (nếu có) → xoay khoá/token mới → rà soát phạm vi dữ liệu bị ảnh hưởng**.

| Loại bí mật | Dấu hiệu / nơi lưu | Bước xử lý kỹ thuật theo mã nguồn hiện tại | Nguồn kiểm chứng |
|---|---|---|---|
| **Khoá API đám mây trong Stronghold vault** (`liva_vault.app`) | Lưu mã hoá trong `<app_local_data_dir>/liva_vault.app`, chỉ cửa sổ `dashboard` được thao tác (`authorize_vault_window`) | 1. **Thu hồi (revoke) khoá cũ ngay** trên trang quản trị nhà cung cấp (OpenAI, Anthropic, Gemini, Groq…).<br>2. Mở Dashboard → Quản lý API để xoá hoặc ghi đè khoá mới (`delete_vault_secret` / `store_vault_secret`).<br>3. Nếu nghi lộ cả tệp `liva_vault.app` hoặc biến `LIVA_STRONGHOLD_PASSWORD`, dừng LIVA, thu hồi **toàn bộ** khoá đã lưu bên trong, đổi mật khẩu/xoá snapshot cũ để tạo vault mới rồi nạp lại khoá mới. | `liva-desktop/src-tauri/src/lib.rs#authorize_vault_window`, `liva-desktop/src-tauri/src/lib.rs#delete_vault_secret`, `liva-desktop/src-tauri/src/lib.rs#store_vault_secret`, `liva-desktop/src-tauri/src/lib.rs#get_vault_key` |
| **Token Bot Telegram** (`TELEGRAM_BOT_TOKEN`) | Biến môi trường hoặc kho Stronghold; lọc người gửi qua `TELEGRAM_ALLOWED_IDS` | 1. Mở Telegram → `@BotFather` → `/revoke` để vô hiệu hoá token cũ ngay lập tức và lấy token mới.<br>2. Dừng LIVA, thay `TELEGRAM_BOT_TOKEN` bằng token mới (hoặc gỡ biến nếu muốn tắt hẳn bot).<br>3. Rà lại `TELEGRAM_ALLOWED_IDS` để chắc chắn không có ID lạ, rồi khởi động lại lõi.<br>4. Kiểm tra các bản log cũ trước khi chia sẻ (lỗi HTTP đã che token ở `format_reqwest_error_redacted`, nhưng người dùng vẫn có thể đã dán nhầm ra ngoài). | `liva-native-core/src/telegram.rs#format_reqwest_error_redacted` |
| **Token cổng HTTP OpenAI cục bộ** (`LIVA_OPENAI_TOKEN`) | Biến môi trường, tối thiểu `32` ký tự (`MIN_TOKEN_LEN`); cổng chỉ mở khi đặt đủ `LIVA_OPENAI_PORT` và `LIVA_OPENAI_TOKEN` | 1. Để ngắt khẩn cấp: gỡ `LIVA_OPENAI_TOKEN` hoặc `LIVA_OPENAI_PORT` rồi khởi động lại lõi.<br>2. Để tiếp tục dùng: sinh chuỗi ngẫu nhiên mới dài tối thiểu `32` ký tự, đặt lại `LIVA_OPENAI_TOKEN`, khởi động lại lõi và cập nhật trên các ứng dụng khách.<br>3. Rà soát lịch sử hội thoại trong phạm vi bộ nhớ riêng `openai_api` nếu nghi có yêu cầu trái phép. | `liva-native-core/src/openai_api.rs#OPENAI_TOKEN_ENV`, `liva-native-core/src/openai_api.rs#MIN_TOKEN_LEN`, `liva-native-core/src/openai_api.rs#validate_token` |
| **Khoá mã hoá DB cục bộ** (`LIVA_ENCRYPTION_KEY` / `.device_key`) | `LIVA_ENCRYPTION_KEY` hoặc tệp `.device_key` (niêm phong DPAPI CurrentUser) cạnh tệp `.sqlite` | 1. Dừng hoàn toàn mọi tiến trình LIVA (`liva-desktop`, `liva-native-core`).<br>2. Sinh khoá mới và đặt đồng thời `LIVA_ENCRYPTION_KEY_OLD=<khoá cũ>` cùng `LIVA_ENCRYPTION_KEY=<khoá mới>` (nếu trước đó dùng `.device_key`, lấy bản sao khoá đã ghi lại từ hộp thoại lần mở đầu làm khoá cũ; nếu đổi sang khoá môi trường mới, nhớ bảo quản an toàn và bỏ tệp `.device_key` cũ khỏi bản sao lưu không tin cậy).<br>3. Khởi động lại LIVA một lần: `resolve_and_rekey` tự giải bằng khoá cũ rồi mã lại toàn bộ `facts` và dữ liệu hội thoại/checkpoint (`rekey_facts_encryption`, `rekey_personal_data_encryption`) và dọn phần rõ cũ khỏi SQLite/WAL (`purge_personal_data_plaintext_remnants`).<br>4. Kiểm nhật ký thấy số bản ghi `locked = 0`, sau đó dừng lõi, **bỏ `LIVA_ENCRYPTION_KEY_OLD`**, giữ nguyên `LIVA_ENCRYPTION_KEY` mới rồi khởi động lại.<br>5. **Lưu ý giới hạn hiện tại:** `resolve_and_rekey` chỉ mã hoá lại DB SQLite, **chưa tự mã hoá lại** hai tệp phụ dùng cùng khoá là `<data_dir>/cup_trust.enc` và `<app_data>/vieneu_custom_voices.json` (cả hai fail-closed khi đổi khoá, không tự xoá). Sau khi xoay khoá DB: đặt lại ghép đôi Cốc bằng `cup:reset_trust_store` (bên dưới) và tạo lại giọng nhân bản VieNeu sau khi sao lưu/xoá tệp `vieneu_custom_voices.json` cũ. | `liva-native-core/src/lib.rs#resolve_and_rekey`, `liva-native-core/src/escrow_dialog.rs#show`, `liva-native-core/src/keystore.rs#load_or_create_device_key`, `liva-native-core/src/db.rs#rekey_facts_encryption`, `liva-native-core/src/db.rs#rekey_personal_data_encryption`, `liva-native-core/src/db.rs#purge_personal_data_plaintext_remnants` |
| **Chứng chỉ mTLS & phiên Cốc Lyra** (`cup_trust.enc`, `cup_identity.json`, `session_token`) | Máy chủ lưu `<data_dir>/cup_trust.enc` (mã hoá AES-256-GCM); Pi lưu `cup_identity.json`, `paired_server.json` và tệp `session_token` | 1. **Mất hoặc nghi lộ một Cốc:** trên Dashboard → Cốc Lyra gỡ ghép đôi thiết bị đó (`cup:unpair` với `deviceId`, hoặc `all: true` để gỡ tất cả); lõi ngắt ngay phiên đang chạy và xoá thiết bị khỏi `cup_trust.enc`.<br>2. **Nghi lộ `cup_trust.enc` (khoá riêng server ECDSA P-256):** gọi `cup:unpair` với `all: true`, dừng lõi và `liva-cup-bridge`, xoá hoặc di chuyển `<data_dir>/cup_trust.enc` ra ngoài để lần khởi động kế tiếp sinh danh tính server mới; trên Pi xoá `paired_server.json` và `cup_identity.json` rồi ghép đôi lại.<br>3. **Khi `cup_trust.enc` không giải mã được sau khi xoay `LIVA_ENCRYPTION_KEY`:** dùng nút đặt lại trên Dashboard (`cup:reset_trust_store` với `confirm: true` — chỉ chạy khi máy chủ đang lỗi `TrustStoreCorrupt`, tự đổi tên bản cũ sang `.bak-<YYYYMMDD>` và sinh danh tính mới).<br>4. **Nghi lộ `session_token` nội bộ trên Pi:** khởi động lại dịch vụ `liva-cup-bridge` để `generate_session_token` sinh token ngẫu nhiên mới và ghi đè qua `write_session_token_file`. | `liva-native-core/src/commands/cup.rs#handle_verb`, `liva-native-core/src/cup/mod.rs#reset_corrupt_trust_store`, `liva-native-core/src/cup/store.rs#TrustStoreLoadError::is_corrupt_or_key_mismatch`, `crates/liva-cup-bridge/src/store.rs#BridgeStore::delete_paired_server`, `crates/liva-cup-bridge/src/store.rs#generate_session_token`, `crates/liva-cup-bridge/src/store.rs#write_session_token_file` |

**Khoanh vùng dữ liệu cục bộ nếu máy hoặc bản sao lưu bị truy cập trái phép:**

1. **Tắt ngay và xoá bản ghi quan sát màn hình (U20):** dùng công tắc thu hồi trong Cài đặt → Quyền riêng tư & Dữ liệu (gọi `consent:revoke` và `consent:purge` tại `liva-native-core/src/commands/consent.rs#handle`) để khoá fail-closed trong RAM ngay lập tức và xoá sạch bảng `visual_observations`.
2. **Xoá mẫu giọng nhân bản VieNeu (nếu có):** xoá từng giọng tuỳ chỉnh trong Quản lý giọng nói (`liva-native-core/src/tts/vieneu/enroll.rs#delete_custom_voice_entry`), hoặc dừng LIVA và xoá tệp `<app_data>/vieneu_custom_voices.json` (`liva-native-core/src/tts/vieneu/enroll.rs#load_custom_voices_with_crypto`).
3. **Xoá hội thoại hoặc chủ thể ký ức cần thiết:** dùng nút xoá trên giao diện (tương ứng `liva-native-core/src/db/deletion.rs#delete_conversation` và `liva-native-core/src/db/deletion.rs#delete_subject`).
4. **Kiểm tra lại bản sao lưu cũ:** mọi tệp sao lưu `.sqlite` (và `-wal`/`-shm`), `.device_key`, `liva_vault.app.bak-*` hoặc bản xuất log đã chép ra ngoài trước thời điểm sự cố vẫn chứa dữ liệu mã hoá bằng khoá cũ — cần thu hồi hoặc xoá an toàn nếu khoá cũ đã bị lộ.

### 4.9. Windows báo thiếu WebView2

Lyra kiểm WebView2 trước khi mở dữ liệu và cửa sổ; thiếu hoặc hỏng thì hiện hộp thoại nêu cách sửa rồi thoát (`liva-desktop/src-tauri/src/webview_check.rs#exit_if_unusable`).

- Có mục "Microsoft Edge WebView2 Runtime" trong Cài đặt > Ứng dụng: chọn Sửa đổi rồi Sửa chữa, máy cần có mạng.
- Không có mục đó: chạy lại bộ cài Lyra, trong đó có sẵn WebView2.
- Hỏng do bản ghi trỏ tới thư mục phiên bản không còn (gặp trong Windows Sandbox ngày 23/12/2026) thì trước đây chỉ thấy cửa sổ trắng. Tự kiểm: so giá trị `EBWebView` ở `HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\ClientState\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}` với các thư mục trong `C:\Program Files (x86)\Microsoft\EdgeWebView\Application`.

## 5. Hạn chế đã biết

- **[THIẾU]** Lệnh sao lưu/khôi phục cho người dùng: `backup_database` và `restore_database` chưa được nối vào `liva-tools`, IPC hay giao diện. Việc cần làm: thêm một điểm vào lấy `key_id` từ khoá đang dùng, dừng các tiến trình ghi trước khi khôi phục, và in đường dẫn bản rollback.
- **[MỘT PHẦN]** Wake word: có code nhưng tắt mặc định, bật bằng `LIVA_WAKE_MODE`.
- `probe db --path` có thể tạo DB mới hoặc thêm một tiến trình ghi vào DB đang dùng (mục 4.4).

## 6. Kế hoạch và kết quả chạy thử trên máy Windows sạch (U2, R6-2)

**Trạng thái: ĐANG CHẠY — ĐÃ PHỦ PHẦN WINDOWS SANDBOX (KHÔNG VC++ / KHÔNG `nvcuda.dll` / OFFLINE, K230 14/12/2026), CHƯA ĐÓNG U2.** Hàng U2 ở [lộ trình](../04-ke-hoach/01-lo-trinh.md) vẫn mở cho tới khi đủ các máy thật/VM phủ các điều kiện còn lại ở §6.4 (máy **chưa có WebView2**, Windows 10, Smart App Control, SmartScreen Mark-of-the-Web và tải model đầu cuối). Nguồn các mục phải kiểm: R6-2 trong [nghiên cứu phát hành Beta](../04-ke-hoach/09-nghien-cuu-phat-hanh-beta-windows.md).

> **Tham chiếu tiến độ:** Đã hoàn tất 2 lượt kiểm máy sạch trên Windows Sandbox (`K230`, 14/12/2026 — bản CPU trước, bản CUDA kèm `-HideNvCuda` sau, xem §6.6 và báo cáo `test_runs/liva-case_K230_report.md` trên hub). Vì ảnh Windows Sandbox Windows 11 Build `26100` cài sẵn `WebView2 158.0.4370.61`, kết quả Sandbox **chưa đủ điều kiện "chưa có WebView2"** và chưa thay được buổi bấm cài có SmartScreen/Smart App Control (`OWNER-GATE`). Bảng §6.5 ghi nhận thêm số đo từ binary lõi độc lập trên hai cấu hình phần cứng.

**Vì sao đặt ở tài liệu này** (không đặt ở `03-huong-dan-phat-trien-va-debug.md`): checklist là việc của người vận hành/người thử trên máy không có công cụ dev, và kết quả của nó là đầu vào cho mục xử lý sự cố (thiếu runtime, bị chặn, không nạp được model). Tài liệu `03-` dành cho người có mã nguồn; chỉ trỏ sang đó cho phần log (§6.1 của nó).

### 6.1. Máy và bản cài cần có

Phiên bản tối thiểu theo U2 và R6-2: ít nhất Windows 10 và Windows 11; một máy chưa có VC++ Redistributable; một máy Windows 11 bật Smart App Control; một máy không có GPU NVIDIA. Một máy có thể nằm trong nhiều dòng. Bản cài: `npm run installer:windows:cuda` (hoặc artifact của `release.yml`); ghi tên file và SHA-256 của bộ cài (`SHA256SUMS.txt` do CI sinh) để biết đã thử đúng bản nào.

| Máy | Windows (bản, build) | Đã có VC++ Redist? | Đã có WebView2? | GPU | Smart App Control | Ghi chú |
|---|---|---|---|---|---|---|
| M1 | | | | | | |
| M2 | | | | | | |
| M3 | | | | | | |
| M4 | | | | | | |

### 6.2. Các bước và điều phải ghi lại

Ghi mỗi bước cho từng máy; bước nào có hộp thoại thì chụp ảnh nguyên màn hình. Không sửa bước để "cho qua": lỗi nào thấy thì ghi nguyên văn và dừng.

| # | Bước người kiểm làm | Phải ghi lại | Kết quả |
|---|---|---|---|
| 0 | Trước khi cài: kiểm máy thật sự sạch (không có thư mục LIVA, không VC++ x64 trong "Apps", không WebView2 nếu là máy thử thiếu runtime). Bấm đồng hồ bắt đầu từ lúc mở bộ cài | Bản Windows (`winver`), danh sách VC++ Redistributable đã cài, phiên bản WebView2 (nếu có), GPU, trạng thái Smart App Control | |
| 1 | Tải/chép bộ cài vào máy rồi chạy. Với bản tải từ mạng, Mark-of-the-Web phải còn | Ảnh từng hộp thoại SmartScreen ("Windows protected your PC"?), Smart App Control (chặn hẳn?), UAC; có phải bấm "Run anyway" không; Defender có báo gì không (R6-7) | |
| 2 | Đi hết bộ cài NSIS (`currentUser`) | Có đòi quyền quản trị không (chụp ảnh UAC nếu có); thư mục cài thật; thời gian của bộ cài; lỗi nếu có. Nếu máy chưa có WebView2, bộ cài WebView2 chạy ngay trong bước này: quan sát và ghi tại bước 3 | |
| 3 | **WebView2** (quan sát ngay trong lúc bước 2 chạy, ghi tại đây): máy chưa có thì xem bộ cài WebView2 offline (`offlineInstaller`) chạy ra sao; máy đã có thì ghi là có | Cài WebView2 có hiện hộp thoại/UAC không (câu hỏi (b) ở nghiên cứu phát hành Beta §WebView2); phiên bản sau khi cài | |
| 4 | **VC++ runtime**: mở LIVA lần đầu trên máy chưa có VC++ Redist | Có lỗi thiếu `VCRUNTIME140`/`MSVCP140` (hoặc DLL khác) không; nguyên văn hộp thoại; sau khi cài `vc_redist.x64.exe` thì hết chưa | |
| 5 | **DLL theo `scripts/check-dll-deps.mjs`**: bộ cài NSIS chỉ có một binary là `liva-desktop.exe`: lõi được nhúng như thư viện (`liva-desktop/src-tauri/Cargo.toml` phụ thuộc `liva-native-core` bằng `path`; `tauri.conf.json` không có `externalBin`). Ngoài binary, `bundle.resources` còn cài `models-manifest.json` và `cuda-redist` (các DLL CUDA) cạnh `.exe`. Script đọc đệ quy các DLL nằm cạnh binary, nên phải chạy `node scripts/check-dll-deps.mjs <thư mục cài>\liva-desktop.exe` với file nằm **ngay trong thư mục cài** (hoặc bản sao cả thư mục), không chép riêng mỗi `.exe`; nếu không, các DLL CUDA đi kèm sẽ không được đọc. Ghi lại cả danh sách DLL CUDA đã kèm. `liva-native-core.exe` **không nằm trong bộ cài**: chỉ kiểm được bản dựng riêng ở `target/release/` hoặc artifact CI (`release.yml` kiểm nó ở đó), và phải ghi rõ nó lấy từ đâu. Đối chiếu từng DLL với kết quả bước 4 | Danh sách DLL in ra cho từng file đã kiểm (kèm đường dẫn); DLL nào lạ so với `scripts/dll-allowlist.json`; DLL nào máy sạch thiếu thật; quyết định (R6-1 điều kiện 4): cần VC++ Redist không, `onnxruntime.dll` có kèm gói không. Lưu ý script chỉ thấy phụ thuộc lúc nạp, không thấy DLL nạp bằng `LoadLibrary` | |
| 6 | **Khởi động lõi**: mở LIVA (`liva-desktop.exe`); nếu máy không có model thì lõi vẫn chạy và chat báo `No model loaded` (mục 4.7) | Lõi lên được không; thời gian từ bấm mở tới khi giao diện dùng được; có báo cáo `model_load_failed` không. `--preflight` (CUDA/GPU, `espeak-ng`, `ffmpeg`, `vec0`, khoá mặc định) chỉ chạy được với binary `liva-native-core.exe`, mà bộ cài không có file đó: trên máy chỉ có bản cài thì ghi "chưa có đường lấy preflight" (kết quả hợp lệ) và ghi GPU bằng cách khác (`nvidia-smi`, Trình quản lý tác vụ). Nếu chép `liva-native-core.exe` từ artifact CI sang để chạy `--preflight`, ghi rõ đó là bản ngoài bộ cài | |
| 7 | **Tải model lần đầu** qua cửa sổ setup ([mô hình](./02-mo-hinh-ai-va-tai-nguyen.md) §2.2), mạng thường của người thử | Từng file: tên, dung lượng, thời gian tải, có lệch SHA-256 bị từ chối không (nguyên văn lỗi); dừng mạng giữa chừng một lần để kiểm xem cửa sổ setup có tải lại (resume) không (tài liệu mô hình §2.2 chỉ nói nó dùng cùng manifest và quy tắc profile, chưa khẳng định có resume; ghi đúng điều quan sát được); sau khi xong, chạy `npm run doctor` (nếu có Node) hoặc ghi file nào còn thiếu | |
| 8 | **Kiểm SHA-256 độc lập**: với mỗi file model đã tải, tính `Get-FileHash -Algorithm SHA256 <file>` và so với giá trị ghi trong `data/models-manifest.json` nằm trong thư mục cài (`bundle.resources`; máy sạch không có repo) | Bảng tên file / SHA-256 tính được / SHA-256 trong manifest / khớp? Chỉ GGUF và wake classifier được lõi kiểm lúc nạp, ONNX thì chỉ được kiểm SHA-256 lúc tải (bước 7; tài liệu mô hình §5), không kiểm lại lúc nạp, nên bước này là kiểm độc lập duy nhất sau khi tải cho chúng | |
| 9 | **Chat thử**: gõ một câu ngắn và đợi trả lời; sau đó nếu có micro thì thử một lượt thoại | Hai số đo tách riêng: (i) từ bấm bộ cài (bước 0) tới khi giao diện dùng được, không tính tải model; (ii) sau khi model sẵn sàng, từ gửi câu tới token đầu và tới câu trả lời đầu tiên. Tổng "bộ cài → câu trả lời đầu" (R6-2) cộng cả tải model nhiều GB, nên nếu ghi thì kèm thời gian tải ở bước 7; lỗi nếu có; GPU có được dùng không (CUDA hay CPU) | |
| 10 | Dòng log `llama_system_info` của lần nạp model (R2-1). Chỉ lấy được khi lõi chạy như binary độc lập (log file chỉ do binary đó ghi, §6.3; vỏ Tauri ghi ra stderr, bản cài không có console). Với bản cài, ghi "chưa có đường lấy" (kết quả hợp lệ); hoặc chạy `liva-native-core.exe` từ artifact CI trên cùng máy và ghi rõ đó là bản ngoài bộ cài | Nguyên văn dòng "llama.cpp: thông tin hệ thống sau khi nạp model" (cờ AVX2, AVX512...) hoặc "chưa có đường lấy", để đối chiếu giả thuyết ở [nghiên cứu prefill](../04-ke-hoach/05-nghien-cuu-prefill-cpu-windows.md) §2.2 | |
| 11 | Cùng máy nếu có Node và mã nguồn: `node scripts/e2e-gateway-ci.mjs --release` (có model) và `node scripts/llm-turn-bench.mjs` bản release | Kết quả x/y phép kiểm; số đo `llm turn`. Nếu máy sạch không có Node thì ghi "không chạy" và lý do | |
| 12 | Gỡ cài đặt rồi cài lại một lần | Gỡ có sạch thư mục không; dữ liệu người dùng và model còn hay mất; cài lại có lỗi không | |

### 6.3. Log cục bộ để gửi kèm (R65)

Ở mọi bước có lỗi, đính kèm log của lõi nếu có; với bản cài thường là **không có** (xem gạch thứ hai), và "không có log" là kết quả hợp lệ phải ghi lại. Log nằm trong `<data_dir>/logs/`: `liva.log` là file hiện tại, `liva.1.log` … cũ hơn (xoay vòng, giới hạn dung lượng và số file đặt ở `liva-native-core/src/logging.rs`, xem [hướng dẫn phát triển](./03-huong-dan-phat-trien-va-debug.md) §6.1). Mức `info` mặc định không chứa lời người dùng, nội dung trả lời hay khoá (test `liva-native-core/tests/log_privacy_tests.rs`), nhưng vẫn có thể có đường dẫn trên máy: xem lại trước khi gửi. Không có đường tự gửi; người kiểm nén thư mục lại và gửi tay.

- Ghi vào kết quả **đường dẫn `<data_dir>` thật** trên máy đó (chưa kiểm trên Windows).
- Log file chỉ do binary độc lập `liva-native-core` ghi; vỏ Tauri chưa ghi file (giới hạn đã biết ở §6.1 của tài liệu `03-`), nên lỗi chỉ xảy ra trong vỏ có thể không có trong log: chụp ảnh lỗi thay thế.
- Với lỗi lúc cài (bước 1 đến 4) log của lõi chưa tồn tại; chỉ có ảnh chụp và nhật ký của bộ cài.

### 6.4. Tiêu chí đóng U2

U2 chỉ đóng khi các ô Kết quả của bước 0 đến 12 được điền từ lần chạy thật, trên đủ các loại máy mà U2 (b) và R6-2 đòi: Windows 10, Windows 11, một máy chưa có VC++ Redistributable, một máy Windows 11 bật Smart App Control và một máy không có GPU NVIDIA (một máy có thể thuộc nhiều loại), kèm ảnh chụp SmartScreen/UAC/WebView2. Bước 11 (`e2e-gateway-ci --release`, `llm-turn-bench`) bắt buộc theo ghi chú U2 và phải chạy trên máy Windows thật: ít nhất một máy trong bộ phải có Node và mã nguồn để có kết quả x/y và số đo `llm turn`. Máy khác trong bộ không có Node thì ghi "không chạy" cùng lý do ở dòng của máy đó; nếu không máy nào chạy được bước 11 thì U2 chưa đóng. Ô bị giới hạn bởi bản cài (bước 6 và 10: không có preflight, không có log) ghi "chưa có đường lấy" thì tính là đã điền. Tài liệu này không hạ tiêu chí: muốn nới (ví dụ ghi "chưa thử" cho Smart App Control hoặc máy không GPU) thì cần chủ dự án duyệt. Người điền ghi ngày chạy, commit và tên bộ cài.

### 6.5. Cấu hình đã thử (đo trực tiếp từ binary lõi)

Các lượt đo dưới đây chạy trực tiếp bằng binary release độc lập (`liva-native-core` và `ttft_bench`), không cài qua NSIS nên chưa đóng hàng U2 ở §6.4. Toàn bộ số liệu đều trích từ kết quả đo thật, kèm ngày đo và commit nguồn.

| Cấu hình thử nghiệm | Ngày & commit | Hệ điều hành & phần cứng | Model & chế độ chạy | Số đo thực tế | Ghi chú / tình trạng phần cứng |
|---|---|---|---|---|---|
| Laptop phổ thông Windows (CPU AVX2, không CUDA) — `DESKTOP-IT8UKCD` (Dell Vostro 15 3530, D3) | `2026-12-01` · `e599a22e` (artifact `liva-gateway-release`, `release.yml` run `46639136875`, bản CPU) | Windows 11 Home Single Language (build `26300`); Intel Core i7-1355U (10 nhân / 12 luồng); `15,69 GB` RAM; Intel Iris Xe + NVIDIA GeForce MX550 (`2048 MiB`, `n_gpu_layers=0`) | GGUF `gemma-4-E4B-it-qat-UD-Q4_K_XL` + bộ ONNX tối thiểu (không có `mmproj`) | `e2e-gateway-ci`: `13/13` đạt (boot stdin `4100 ms`; warm-up lạnh 545 token persona `23 631 ms`). `llm-turn-bench` 6 lượt (3 lần rảnh, `6` luồng mặc định): trung vị tổng `wall_ms = 82 260 ms` (`prefill_ms = 66 186 ms`), prefill gộp `16,42 tok/s`, sinh gộp `7,48 tok/s` (lượt 1: prefill `998 ms`, wall `1414 ms`; lượt ấm A2–A6: prefill `5,1–12,9 s`, wall `6,0–14,0 s`). Máy bận ~26–30% CPU: mặc định `6` luồng `93 451 ms` (`+13,6%`) nhanh hơn `LIVA_LLM_THREADS=4` (`123 998 ms`, `+50,7%`). RAM lõi đỉnh: WorkingSet `6140,8 MB` (`PrivateBytes 4272,7 MB`). | **RAM lỗi phần cứng (`QD-DELL-RAM`)**: Windows Memory Diagnostic ghi nhận lỗi phần cứng bộ nhớ (`Event ID 1202` và `1102`, `2026-12-01 22:57 ICT`), khớp hiện tượng `Get-FileHash` sai 5/30 lần trước khi khởi động lại. Giữ số D3 để tham khảo ngưỡng laptop phổ thông, không lấy làm đường cơ sở chuẩn cho tới khi sửa/thay RAM. |
| Máy bàn Windows có GPU rời (CUDA 12.8) — `DESKTOP-3EPV830` (C4) | `2026-12-01` · `86907b15` (build `release --features cuda`) | Windows 11 Pro (build `26300`); Intel Core i5-14600KF (20 luồng); `47,8 GiB` RAM; NVIDIA GeForce RTX 5060 Ti `16 GB` (`16311 MiB` VRAM, driver `621.40`, CUDA `12.8`) | GGUF `gemma-4-E4B-it-qat-UD-Q4_K_XL` + `mmproj-F16` (bài vision) + `multilingual-e5-small` | `e2e-gateway-ci --release`: `13/13` đạt (boot stdin `1855 ms`). `llm-turn-bench` 6 lượt (3 lần rảnh, nền CPU `5,91%`, GPU `4%`): lượt 1 trung vị `prefill_ms = 103 ms`, `wall_ms = 167 ms`; lượt ấm A2–A6 `prefill_ms = 19–36 ms`, `wall_ms = 126–330 ms`; đổi ngữ cảnh B7–B8 `prefill_ms = 18–30 ms`, `wall_ms = 152–342 ms`. `ttft_bench` (`n=50`): mặc định `n_gpu_layers=0` (CPU) cho `TTFT p50 = 279,2 ms`, `p95 = 299,0 ms`, `12,3 tok/s`, peak RSS `3155,7 MiB`; `LIVA_LLM_N_GPU_LAYERS=99` (43/43 lớp trên `CUDA0`) cho `TTFT p50 = 26,4 ms`, `p95 = 27,9 ms`, `98,7 tok/s`, peak RSS `3028,3 MiB`. `e2e-vision-ipc --release` (3 lượt ảnh, 43 lớp `CUDA0`): `5/5` đạt, `p50 = 755 ms` (`3689 / 687 / 755 ms`). | Tải nền trước mỗi bài đo dưới `8%` CPU và dưới `10%` GPU. |

- **Sàn RAM khuyến nghị (`16 GB` trên laptop CPU với `gemma-4-E4B Q4_K_XL`):** bản thân tiến trình lõi `liva-native-core` đạt đỉnh `~6,14 GB` WorkingSet (`~4,27 GB` PrivateBytes) khi nạp đủ GGUF + bộ ONNX tối thiểu; máy `8 GB` RAM sẽ thiếu khoảng trống bộ nhớ khi chạy song song Windows và ứng dụng khác (suy luận từ số đo trên, chưa thử trên máy `8 GB`).
- **Đánh đổi CPU vs CUDA:** trên laptop CPU AVX2 (i7-1355U), tốc độ sinh chữ đạt trung vị `7,48 tok/s` nhưng prefill cho prompt `150–200` token mất `8–13 s` trước khi ra token đầu; khi offload đủ 43/43 lớp lên GPU CUDA rời (`RTX 5060 Ti`, `LIVA_LLM_N_GPU_LAYERS=99`), TTFT giảm xuống `p50 = 26,4 ms` và thông lượng đạt `98,7 tok/s`.

### 6.6. Checklist máy sạch sinh từ chạy thực tế trên Windows Sandbox (K230, 14/12/2026)

Hai lượt chạy tự động bằng bộ kịch bản [`scripts/u2-sandbox/`](../../scripts/u2-sandbox/README.md) trên `WIN1` (`Microsoft Windows 11 Enterprise 10.0.26100 Build 26100`, `<VGpu>Disable</VGpu>`, `<Networking>Disable</Networking>`, `<ProtectedClient>Enable</ProtectedClient>`, `8192 MB` RAM, không có VC++ Redistributable trong Registry hay `System32`) đã xác nhận hoạt động thực tế của cả bộ cài CPU lẫn bộ cài CUDA (lượt CUDA bật thêm `-HideNvCuda` trong Sandbox để ẩn hoàn toàn `System32\nvcuda.dll`):

| Hạng mục kiểm | Lượt 1 — Bộ cài CPU (`564cc577`, 14/12) | Lượt 2 — Bộ cài CUDA (`59ff9ad4`, `-HideNvCuda`) |
|---|---|---|
| Bộ cài & SHA-256 | `Lyra_1.0.0_x64-setup_2026-12-14_023to15.exe` (`356,48 MB`, `74d31340…`) | `Lyra_1.0.0_x64-setup.exe` (`927,91 MB`, `e95546dc…`) |
| Trước cài (môi trường Sandbox) | `VC++ = ABSENT` (`4/4` DLL `System32` vắng), `WebView2 = 158.0.4370.61` *(có sẵn)*, Offline | `VC++ = ABSENT`, **`nvcuda.dll = ABSENT`** (`RENAMED_OK`), `WebView2 = 158.0.4370.61` *(có sẵn)*, Offline |
| Cài NSIS (`/S`) & tệp đích | `exit 0` (`27,8 s`) → `%LOCALAPPDATA%\Lyra` (`7` tệp, đủ `4/4` DLL VC++ `14.44.35211.0`, tạo `Lyra.lnk` ở Desktop & Start Menu) | `exit 0` (`75,1 s`) → `%LOCALAPPDATA%\Lyra` (`10` tệp, đủ `4/4` DLL VC++ + `3` DLL CUDA 12 `cublas64_12`/`cublasLt64_12`/`cudart64_12`, tạo `Lyra.lnk`) |
| Khởi chạy `liva-desktop.exe` (30 s) | **Sống (`ALIVE=True`)**, `WS = 49,9 MB`, `6` tiến trình `msedgewebview2`, hiện hộp thoại **`Lyra — SAO LƯU khoá mã hoá`**, `0` lỗi Lyra trong Event Viewer | **Sống (`ALIVE=True`)**, `WS = 196,3 MB`, `6` tiến trình `msedgewebview2`, hiện hộp thoại **`Lyra — SAO LƯU khoá mã hoá`**, lùi sạch về CPU (`n_gpu_layers=0`, `DB migration v2..21`, `LlmActor started`, `0` lỗi Lyra trong Event Viewer) |
| `e2e-gateway-ci.mjs --release` trong Sandbox | **`exit 0`, `8/8 đạt`** (`1,71 s`, khởi động IPC `159 ms`, `0` panic; binary ghép cặp `3ec39d0a…` đặt ngay cạnh DLL trong `%LOCALAPPDATA%\Lyra`) | **`exit 0`, `8/8 đạt`** (`4,18 s`, khởi động IPC `312 ms`, `0` panic; binary CUDA ghép cặp `2d424f4f…` chạy sạch khi vắng cả VC++ lẫn `nvcuda.dll`) |

**Checklist thao tác chuẩn cho mỗi đợt kiểm tra máy sạch trước khi phát hành:**

1. **Kiểm tồn kho trước cài:** ghi bản Windows (`BuildNumber`), xác nhận `HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64` và 4 tệp `msvcp140*.dll`/`vcruntime140*.dll` trong `System32` là `ABSENT`, ghi phiên bản `WebView2` (nếu có sẵn phải ghi rõ là *chưa kiểm nhánh chưa có WebView2*), và trạng thái `nvcuda.dll`.
2. **Chạy cài đặt theo đúng thứ tự CPU → CUDA (mỗi bản một Sandbox sạch riêng):** xác nhận mã thoát `0`, không cần mạng, không ghi lên `Program Files` (`currentUser` vào `%LOCALAPPDATA%\Lyra`), đủ `4/4` DLL VC++ app-local và (với bản CUDA) đủ `3` DLL `cublas64_12.dll`, `cublasLt64_12.dll`, `cudart64_12.dll` cùng `data\models-manifest.json`.
3. **Kiểm tra khởi chạy & chụp màn hình từng bước:** mở `liva-desktop.exe` (giữ handle tiến trình bằng `ProcessStartInfo` để bắt đúng mã thoát nếu chết sớm trong trình nạp PE `0xC0000135`), đợi `30 s`, chụp màn hình Desktop sau cài và màn hình lần chạy đầu **`Lyra — Lưu khoá mã hoá`** (`liva-native-core/src/escrow_dialog.rs#show`), xác nhận `msedgewebview2` đã khởi tạo và `0` mục lỗi từ Lyra trong `Application` Event Log.
4. **Kiểm tra đường dự phòng không có driver NVIDIA (bắt buộc cho bản CUDA):** chạy trong Sandbox với công tắc `-HideNvCuda` (có khoá cứng chỉ chạy khi `USERNAME=WDAGUtilityAccount`) để xác nhận `/DELAYLOAD:nvcuda.dll` lùi sạch về `n_gpu_layers=0` mà không văng hộp thoại thiếu DLL.
5. **Chạy đầu-cuối IPC ngay trong môi trường sạch:** gắn `node.exe` chỉ đọc cùng bản `liva-native-core.exe` ghép cặp vào `%LOCALAPPDATA%\Lyra` (dùng chung đúng bộ DLL vừa cài), chạy `node scripts/e2e-gateway-ci.mjs --release --bin <path>` và yêu cầu `exit 0` (`8/8` khi không có model, `0` panic).
6. **Ghi rõ ranh giới chưa phủ để chuyển `OWNER-GATE`:** Windows Sandbox trên Windows 11 Build `26100` có sẵn WebView2 và chạy im lặng `/S` không qua SmartScreen/Smart App Control — các hạng mục *chưa có WebView2*, *Windows 10*, *SmartScreen (Mark-of-the-Web)* và *Smart App Control* phải được kiểm tiếp trên VM riêng (Hyper-V, cần quyền admin) hoặc máy vật lý trước khi đóng hàng U2 ở §6.4.

## Liên quan

- [01-cau-hinh-va-bien-moi-truong.md](./01-cau-hinh-va-bien-moi-truong.md) — các biến `LIVA_*` nhắc ở trên
- [03-huong-dan-phat-trien-va-debug.md](./03-huong-dan-phat-trien-va-debug.md) — `--preflight`, `npm run doctor`, log
- [04-kiem-thu-va-ci.md](./04-kiem-thu-va-ci.md) — kiểm thử và CI
- [../02-thanh-phan/02-liva-storage.md](../02-thanh-phan/02-liva-storage.md) — tầng lưu trữ SQLite
- [../02-thanh-phan/06-liva-tools.md](../02-thanh-phan/06-liva-tools.md) — CLI `liva-tools`
- [../04-ke-hoach/18-tuan-thu-du-lieu-ca-nhan.md](../04-ke-hoach/18-tuan-thu-du-lieu-ca-nhan.md) — đối chiếu tuân thủ dữ liệu cá nhân và phạm vi xử lý sự cố
- [../README.md](../README.md) — quy ước tài liệu
