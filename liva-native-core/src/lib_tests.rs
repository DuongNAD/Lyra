use super::*;

/// Khoá chung cho mọi test gọi đường `chat:completion` và có phụ thuộc vào cờ
/// `LIVA_TOOL_CALLING` (biến môi trường là trạng thái toàn cục của cả tiến trình test).
/// Test nào BẬT/TẮT cờ này (k276) hoặc đo số lát prompt (k264) đều phải giữ khoá,
/// nếu không k276 bật cờ giữa chừng thì k264 nhận thêm một lát lược đồ công cụ (23 thay vì 22).
static TOOL_CALLING_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod data_dir_tests {
    use super::{data_dir, stray_database_paths};

    /// cwd là trạng thái TOÀN CỤC của tiến trình test, và một test dưới đây đổi
    /// nó. Mọi test đọc `data_dir()` phải giữ khoá này — nếu không, chúng đua
    /// nhau và đỏ ngẫu nhiên. Đã dính thật một lần trước khi thêm khoá vào test
    /// thứ hai; cùng đúng lớp lỗi vừa sửa ở `messaging::outbox`.
    static KHOA_CWD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn nam_khoa() -> std::sync::MutexGuard<'static, ()> {
        KHOA_CWD.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Bất biến chịu lực: **cùng một máy, khác thư mục chạy ⇒ CÙNG một database.**
    ///
    /// Đây là thứ bản cũ vi phạm và sinh ra ba database song song. Test đổi cwd
    /// sang từng điểm vào thật rồi đòi `data_dir()` trỏ về cùng một chỗ.
    #[test]
    fn moi_thu_muc_chay_deu_cho_cung_mot_thu_muc_du_lieu() {
        let _g = nam_khoa();
        let cu = std::env::current_dir().expect("cwd");

        // ⚠️ Neo vào GỐC REPO, không vào cwd. `cargo test` chạy với cwd là
        // `liva-native-core/`, nên `cu.join("liva-native-core")` không tồn tại
        // và bản đầu của test này chỉ tìm thấy MỘT điểm vào rồi thoát sớm —
        // xanh kể cả khi lỗi còn nguyên (đã thử: tiêm lại hành vi cũ, vẫn xanh).
        let goc = {
            let mut d = cu.clone();
            loop {
                if d.join("liva-native-core").is_dir() && d.join("liva-desktop").is_dir() {
                    break Some(d);
                }
                match d.parent() {
                    Some(p) => d = p.to_path_buf(),
                    None => break None,
                }
            }
        };
        let Some(goc) = goc else {
            return; // không nhận ra bố cục repo trên máy này
        };

        // Chạy từ gốc repo hay từ crate con đều phải ra cùng một nơi.
        let mut thay = Vec::new();
        for noi in ["", "liva-native-core", "liva-desktop/src-tauri"] {
            let dich = goc.join(noi);
            if !dich.is_dir() {
                continue;
            }
            std::env::set_current_dir(&dich).expect("đổi cwd");
            if let Ok(that) = data_dir().canonicalize() {
                thay.push((noi, that));
            }
        }
        std::env::set_current_dir(&cu).expect("trả cwd");

        if thay.len() < 2 {
            return; // không đủ điểm vào trên máy này để so
        }
        let dau = &thay[0].1;
        for (noi, duong) in &thay[1..] {
            assert_eq!(
                duong, dau,
                "chạy từ {noi:?} cho thư mục dữ liệu khác — đây đúng là lỗi đã sinh ra ba database"
            );
        }
    }

    /// Chỗ đang dùng KHÔNG được tự báo là lạc — nếu không, log sẽ kêu mỗi lần khởi động.
    #[test]
    fn khong_tu_bao_chinh_minh_la_lac() {
        let _g = nam_khoa();
        let dang_dung = data_dir()
            .join("agents")
            .join("liva_core")
            .join("structured_memory.sqlite");
        let lac = stray_database_paths(&dang_dung);
        for p in &lac {
            assert_ne!(
                p.canonicalize().ok(),
                dang_dung.canonicalize().ok(),
                "database đang dùng bị đếm là lạc"
            );
        }
    }
}

#[cfg(test)]
mod env_flag_tests {
    use super::env_flag;

    /// Các test env_flag phải chạy tuần tự: std::env là trạng thái toàn cục
    /// dùng chung cho cả tiến trình test.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_var<F: FnOnce()>(key: &str, val: Option<&str>, f: F) {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var(key).ok();
        match val {
            Some(v) => unsafe { std::env::set_var(key, v) },
            None => unsafe { std::env::remove_var(key) },
        }
        f();
        match old {
            Some(v) => unsafe { std::env::set_var(key, v) },
            None => unsafe { std::env::remove_var(key) },
        }
    }

    /// Đây CHÍNH LÀ bug F5: .env.example hướng dẫn ghi , code cũ dùng
    ///  nên hiểu thành BẬT và xoá sạch dữ liệu người dùng.
    #[test]
    fn f5_gia_tri_false_phai_la_tat() {
        with_var("LIVA_TEST_FLAG", Some("false"), || {
            assert!(!env_flag("LIVA_TEST_FLAG", false), "=false phải là TẮT");
            assert!(
                !env_flag("LIVA_TEST_FLAG", true),
                "=false phải thắng cả default=true"
            );
        });
    }

    #[test]
    fn nhan_moi_dang_bat() {
        for v in ["1", "true", "TRUE", "Yes", "ON", "  on  "] {
            with_var("LIVA_TEST_FLAG", Some(v), || {
                assert!(env_flag("LIVA_TEST_FLAG", false), "{:?} phải là BẬT", v);
            });
        }
    }

    #[test]
    fn nhan_moi_dang_tat() {
        for v in ["0", "false", "FALSE", "No", "OFF", " off "] {
            with_var("LIVA_TEST_FLAG", Some(v), || {
                assert!(!env_flag("LIVA_TEST_FLAG", true), "{:?} phải là TẮT", v);
            });
        }
    }

    #[test]
    fn khong_dat_bien_thi_dung_default() {
        with_var("LIVA_TEST_FLAG", None, || {
            assert!(!env_flag("LIVA_TEST_FLAG", false));
            assert!(env_flag("LIVA_TEST_FLAG", true));
        });
    }

    #[test]
    fn gia_tri_la_hoac_rong_thi_dung_default_khong_panic() {
        for v in ["", "  ", "maybe", "2", "tru"] {
            with_var("LIVA_TEST_FLAG", Some(v), || {
                assert!(
                    env_flag("LIVA_TEST_FLAG", true),
                    "{:?} phải rơi về default=true",
                    v
                );
                assert!(
                    !env_flag("LIVA_TEST_FLAG", false),
                    "{:?} phải rơi về default=false",
                    v
                );
            });
        }
    }
}

#[cfg(test)]
mod tracing_filter_tests {
    use super::tracing_env_filter;

    /// `std::env` là trạng thái toàn cục dùng chung cả tiến trình test.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_rust_log<F: FnOnce()>(val: Option<&str>, f: F) {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var("RUST_LOG").ok();
        match val {
            Some(v) => unsafe { std::env::set_var("RUST_LOG", v) },
            None => unsafe { std::env::remove_var("RUST_LOG") },
        }
        f();
        match old {
            Some(v) => unsafe { std::env::set_var("RUST_LOG", v) },
            None => unsafe { std::env::remove_var("RUST_LOG") },
        }
    }

    /// Không đặt RUST_LOG PHẢI ra `info` — đây là hành vi cũ
    /// (`.with_max_level(Level::INFO)`), và đổi nó đi là thay đổi ngầm cho mọi
    /// người đang chạy. `EnvFilter::from_default_env()` trơn sẽ ra ERROR-only,
    /// đúng cái bẫy hàm này tồn tại để tránh.
    #[test]
    fn khong_dat_rust_log_thi_la_info_dung_nhu_truoc() {
        with_rust_log(None, || {
            assert_eq!(tracing_env_filter().to_string(), "info");
        });
        with_rust_log(Some("   "), || {
            assert_eq!(
                tracing_env_filter().to_string(),
                "info",
                "RUST_LOG rỗng cũng phải rơi về info"
            );
        });
    }

    /// Đây là điều KHÔNG làm được trước 26/07/2026: mọi `debug!` trong crate là
    /// code chết vì subscriber hard-code INFO.
    #[test]
    fn bat_duoc_debug_cho_mot_module() {
        with_rust_log(Some("info,liva_native_core::mcp=debug"), || {
            let s = tracing_env_filter().to_string();
            assert!(
                s.contains("liva_native_core::mcp=debug"),
                "phải giữ nguyên directive, nhận được: {s}"
            );
        });
    }

    /// RUST_LOG sai cú pháp không được âm thầm đổi hành vi log, cũng không được
    /// làm chết tiến trình — rơi về `info` (và hàm `eprintln!` cảnh báo).
    #[test]
    fn rust_log_sai_cu_phap_thi_roi_ve_info_khong_panic() {
        for xau in ["=", "info,=debug", "liva=khong_phai_muc_log"] {
            with_rust_log(Some(xau), || {
                assert_eq!(
                    tracing_env_filter().to_string(),
                    "info",
                    "{xau:?} phải rơi về info"
                );
            });
        }
    }
}

#[cfg(test)]
mod validate_model_path_tests {
    use super::validate_model_path;
    use std::path::Path;

    #[test]
    fn cho_phep_gguf_trong_thu_muc_model() {
        let dir = Path::new("models_root");
        assert!(validate_model_path(Path::new("router.gguf"), dir).is_ok());
        assert!(validate_model_path(Path::new("sub/expert.gguf"), dir).is_ok());
        assert!(
            validate_model_path(Path::new("A.GGUF"), dir).is_ok(),
            "duoi khong phan biet hoa thuong"
        );
    }

    #[test]
    fn chan_traversal_va_duoi_sai() {
        let dir = Path::new("models_root");
        // C2: đây là các payload đường-dẫn-tuỳ-ý phải bị chặn trước khi tới
        // parser C++ của llama.cpp.
        assert!(
            validate_model_path(Path::new("../secret.gguf"), dir).is_err(),
            ".."
        );
        assert!(
            validate_model_path(Path::new("sub/../../x.gguf"), dir).is_err(),
            ".. giua"
        );
        assert!(
            validate_model_path(Path::new("router.txt"), dir).is_err(),
            "duoi khong phai gguf"
        );
        assert!(
            validate_model_path(Path::new("no_ext"), dir).is_err(),
            "khong co duoi"
        );
    }
}

#[cfg(test)]
mod config_update_tests {
    use super::update_config_file_at;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_config_path(label: &str) -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "liva-config-{label}-{}-{}.json",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn malformed_config_is_preserved_instead_of_overwritten() {
        let path = temp_config_path("malformed");
        let original = "{ definitely-not-json";
        std::fs::write(&path, original).expect("write malformed fixture");

        let result = update_config_file_at(&path, &serde_json::json!({"ai": {"topP": 0.8}}));

        assert!(result.is_err(), "malformed config must fail closed");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read preserved fixture"),
            original
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn non_object_patch_cannot_replace_the_entire_config() {
        let path = temp_config_path("non-object");
        let original = serde_json::json!({
            "ai": {"provider": "local"},
            "voice": {"enabled": true}
        })
        .to_string();
        std::fs::write(&path, &original).expect("write config fixture");

        let result = update_config_file_at(&path, &serde_json::Value::Null);

        assert!(result.is_err(), "config patch must be a JSON object");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read preserved config"),
            original
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn non_object_existing_config_is_preserved_instead_of_replaced() {
        let path = temp_config_path("non-object-existing");
        let original = serde_json::json!(["unexpected", "root"]).to_string();
        std::fs::write(&path, &original).expect("write non-object config fixture");

        let result = update_config_file_at(&path, &serde_json::json!({"ai": {"topP": 0.8}}));

        assert!(
            result.is_err(),
            "an existing config with a non-object root must fail closed"
        );
        assert_eq!(
            std::fs::read_to_string(&path).expect("read preserved config"),
            original
        );
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_config_patches_do_not_lose_each_other() {
        let path = temp_config_path("concurrent");
        std::fs::write(
            &path,
            serde_json::json!({"ai": {"temperature": 0.3}, "ui": {"theme": "dark"}}).to_string(),
        )
        .expect("write initial config");

        let first_path = path.clone();
        let first = tokio::task::spawn_blocking(move || {
            update_config_file_at(&first_path, &serde_json::json!({"ai": {"topP": 0.8}}))
        });
        let second_path = path.clone();
        let second = tokio::task::spawn_blocking(move || {
            update_config_file_at(
                &second_path,
                &serde_json::json!({"ui": {"widgetPosition": "top-left"}}),
            )
        });

        first
            .await
            .expect("first writer task")
            .expect("first patch");
        second
            .await
            .expect("second writer task")
            .expect("second patch");

        let config: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read merged config"))
                .expect("config remains valid JSON");
        assert_eq!(config["ai"]["temperature"], 0.3);
        assert_eq!(config["ai"]["topP"], 0.8);
        assert_eq!(config["ui"]["theme"], "dark");
        assert_eq!(config["ui"]["widgetPosition"], "top-left");
        let _ = std::fs::remove_file(path);
    }
}

/// Khoá hồi quy cho [`system_status`].
///
/// Loại test này cố ý viết theo kiểu "hằng số cũ KHÔNG được xuất hiện lại": lỗi
/// ở đây không phải lỗi logic mà là lỗi **bịa số**, và cách duy nhất để nó không
/// lặng lẽ quay lại là ghim từng giá trị giả cũ vào một assert có tên.
#[cfg(test)]
mod system_status_tests {
    use super::*;

    /// `AppState` tối thiểu: không TTS, không VAD/denoise/AEC/embedder, STT trỏ
    /// vào thư mục không tồn tại. Đây đúng là hình trạng của một máy vừa clone
    /// về chưa tải model — và bảng sức khoẻ phải nói ĐÚNG điều đó.
    fn state_voi_stt(stt_manager: stt::SttManager) -> Arc<AppState> {
        unsafe {
            std::env::set_var("LIVA_ENCRYPTION_KEY", "00000000000000000000000000000000");
            std::env::remove_var("TELEGRAM_BOT_TOKEN");
        }
        let capturer = Arc::new(vision::capture::MockScreenCapturer::new(
            8,
            8,
            vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db: db::DatabasePool::new_in_memory().expect("in-memory db"),
            crypto: crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(stt_manager),
            tts: tokio::sync::Mutex::new(None),
            tts_player: tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(vision::VisionManager::new(
                capturer,
                vision::VisionConfig::default(),
            )),
            embedder: AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    fn state_toi_thieu() -> Arc<AppState> {
        state_voi_stt(stt::SttManager::new("khong_ton_tai_dau_ca"))
    }

    #[tokio::test]
    async fn stt_chua_thu_nap_parakeet_bao_chua_xac_dinh() {
        let mut manager = stt::SttManager::new(".");
        manager.record_parakeet_pending_for_test();

        let status = system_status(state_voi_stt(manager)).await.expect("status");
        let whisper = &status["healthChecks"]["whisper"];

        assert_eq!(whisper["status"], "online");
        assert_eq!(whisper["detail"], "chưa xác định");
    }

    #[tokio::test]
    async fn stt_that_bai_parakeet_bao_nemotron_va_ghi_ro_fallback() {
        let mut manager = stt::SttManager::new(".");
        manager.record_parakeet_fallback_for_test("không có parakeet_vi.onnx");

        let status = system_status(state_voi_stt(manager)).await.expect("status");
        let whisper = &status["healthChecks"]["whisper"];

        assert_eq!(whisper["status"], "online");
        assert!(
            whisper["detail"].as_str().is_some_and(
                |detail| detail.contains("Nemotron") && detail.contains("đã lùi engine")
            ),
            "phải báo engine thực tế và fallback, được: {:?}",
            whisper["detail"]
        );
    }

    #[tokio::test]
    async fn stt_da_nap_parakeet_bao_dung_parakeet_vi() {
        let mut manager = stt::SttManager::new(".");
        manager.record_parakeet_loaded_for_test();

        let status = system_status(state_voi_stt(manager)).await.expect("status");
        let whisper = &status["healthChecks"]["whisper"];

        assert_eq!(whisper["status"], "online");
        assert!(
            whisper["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains("Parakeet-vi") && detail.contains("đã nạp")),
            "phải báo engine đã nạp thực tế, được: {:?}",
            whisper["detail"]
        );
    }

    /// Mười hai giá trị bịa của bản cũ, từng cái một.
    #[tokio::test]
    async fn khong_con_mot_hang_so_bia_dat_nao() {
        let s = system_status(state_toi_thieu()).await.expect("status");
        let hc = &s["healthChecks"];

        // Không ai kết nối ⇒ 0, không phải 1.
        assert_eq!(hc["gateway"]["wsClients"], 0);
        // Độ trễ chỉ đo được bằng cách CHẠY suy luận ⇒ không có số thì để null.
        assert!(hc["aiEngine"]["latencyMs"].is_null(), "latencyMs 10 giả");
        assert!(hc["voiceEngine"]["latencyMs"].is_null(), "latencyMs 5 giả");
        // Không có token ⇒ chưa cấu hình, không phải "online".
        assert_eq!(hc["remoteControl"]["telegram"]["status"], "not_configured");
        assert_eq!(hc["remoteControl"]["enabled"], false);
        // Zalo chưa từng tồn tại trong mã nguồn — "offline" nghe như đang tắt.
        assert_eq!(hc["remoteControl"]["zalo"]["status"], "not_configured");
        // Không có gRPC ở đâu cả.
        assert_ne!(s["engineMode"], "native_grpc");

        // Kiểm nguồn số liệu thật từ `governor::cpu_sample()` và `sysinfo::*`
        // thay vì so khác một hằng số (trên runner Windows tải CPU thật hoàn toàn
        // có thể đúng bằng 12 %).
        #[cfg(windows)]
        {
            let cpu = &s["osStats"]["cpuUsage"];
            let liva_cpu = &s["osStats"]["livaCpuUsage"];
            // `cpuUsage` và `livaCpuUsage` cùng lấy từ một lần `governor::cpu_sample()`:
            // hoặc cùng `null` (mẫu đầu tiên), hoặc cùng là số nguyên 0..=100.
            assert_eq!(
                cpu.is_null(),
                liva_cpu.is_null(),
                "cpuUsage ({cpu}) và livaCpuUsage ({liva_cpu}) phải cùng đến từ governor::cpu_sample()"
            );
            if let (Some(c), Some(l)) = (cpu.as_u64(), liva_cpu.as_u64()) {
                assert!(c <= 100, "cpuUsage ngoài khoảng 0..=100: {c}");
                assert!(l <= 100, "livaCpuUsage ngoài khoảng 0..=100: {l}");
            }

            let (sys_total, _) =
                crate::sysinfo::ram_bytes().expect("Windows phải đọc được RAM từ sysinfo");
            assert_eq!(
                s["osStats"]["totalMemory"].as_u64(),
                Some(sys_total),
                "totalMemory phải khớp chính xác sysinfo::ram_bytes()"
            );
            let free = s["osStats"]["freeMemory"]
                .as_u64()
                .expect("Windows phải báo freeMemory thật từ sysinfo");
            assert!(
                free > 0 && free <= sys_total,
                "freeMemory ({free}) phải nằm trong (0, {sys_total}]"
            );

            let sys_uptime = crate::sysinfo::process_uptime_secs()
                .expect("Windows phải đọc được uptime tiến trình từ sysinfo");
            let reported_uptime = s["uptime"]
                .as_u64()
                .expect("Windows phải báo uptime thật từ sysinfo");
            assert!(
                sys_uptime.abs_diff(reported_uptime) <= 5,
                "uptime ({reported_uptime}s) lệch quá 5s so với sysinfo::process_uptime_secs() ({sys_uptime}s)"
            );

            assert!(
                crate::sysinfo::process_memory_bytes().is_some(),
                "Windows phải đọc được bộ nhớ tiến trình từ sysinfo"
            );
            assert!(
                s["memoryUsage"].as_u64().is_some_and(|v| v > 0),
                "memoryUsage phải là số dương thật từ sysinfo::process_memory_bytes()"
            );
            assert!(
                s["rssMemory"].as_u64().is_some_and(|v| v > 0),
                "rssMemory phải là số dương thật từ sysinfo::process_memory_bytes()"
            );
        }

        #[cfg(target_os = "macos")]
        {
            // Từ M29 (#124), macOS đọc tải CPU thật qua `governor::cpu_sample()` (tick Mach +
            // getrusage): cùng `null` ở mẫu đầu hoặc cùng là số nguyên 0..=100 như Windows.
            let cpu = &s["osStats"]["cpuUsage"];
            let liva_cpu = &s["osStats"]["livaCpuUsage"];
            assert_eq!(
                cpu.is_null(),
                liva_cpu.is_null(),
                "cpuUsage ({cpu}) và livaCpuUsage ({liva_cpu}) phải cùng đến từ governor::cpu_sample()"
            );
            if let (Some(c), Some(l)) = (cpu.as_u64(), liva_cpu.as_u64()) {
                assert!(c <= 100, "cpuUsage ngoài khoảng 0..=100: {c}");
                assert!(l <= 100, "livaCpuUsage ngoài khoảng 0..=100: {l}");
            }
        }

        #[cfg(not(any(windows, target_os = "macos")))]
        {
            assert!(
                s["osStats"]["cpuUsage"].is_null(),
                "ngoài Windows/macOS cpuUsage phải là null thay vì hằng số 12"
            );
            assert!(
                s["osStats"]["livaCpuUsage"].is_null(),
                "ngoài Windows/macOS livaCpuUsage phải là null"
            );
        }

        #[cfg(not(windows))]
        {
            assert!(
                s["osStats"]["totalMemory"].is_null(),
                "ngoài Windows totalMemory phải là null thay vì 16 GB giả"
            );
            assert!(
                s["osStats"]["freeMemory"].is_null(),
                "ngoài Windows freeMemory phải là null thay vì 8 GB giả"
            );
            assert!(
                s["uptime"].is_null(),
                "ngoài Windows uptime phải là null thay vì 3600 giả"
            );
            assert!(
                s["memoryUsage"].is_null(),
                "ngoài Windows memoryUsage phải là null thay vì 50 MB giả"
            );
            assert!(
                s["rssMemory"].is_null(),
                "ngoài Windows rssMemory phải là null thay vì 100 MB giả"
            );
        }
    }

    /// Máy chưa có model thì bảng phải BÁO LÀ CHƯA CÓ, không phải 8 đèn xanh.
    #[tokio::test]
    async fn may_thieu_model_khong_duoc_bao_toan_online() {
        let s = system_status(state_toi_thieu()).await.expect("status");
        let hc = &s["healthChecks"];

        assert_eq!(hc["whisper"]["status"], "offline", "STT thiếu model");
        assert_eq!(
            hc["voiceEngine"]["status"], "degraded",
            "thoại phải xuống cấp"
        );
        assert!(
            hc["whisper"]["detail"]
                .as_str()
                .is_some_and(|d| d.contains("thiếu model")),
            "detail phải nói thiếu ở đâu, được: {:?}",
            hc["whisper"]["detail"]
        );
        // NVML không có trên CI ⇒ "unknown", KHÔNG phải "online · 0% utilized".
        assert_ne!(
            hc["vramGuard"]["detail"], "0% utilized",
            "VRAM cứng 0% đã quay lại"
        );
    }

    /// Số nào không đo được phải là `null` — UI đã sẵn sàng hiện `--` cho null,
    /// nhưng sẽ vẽ một con số nếu ta trả 0.
    ///
    /// **Bản trước ĐỎ trên CI ngày 29/07/2026 vì chính nó sai, không phải mã
    /// sai:** nó đòi cả bốn trường phải `null` **hoặc > 0`, rồi nổ với
    /// `cpuUsage phải là null hoặc số dương thật, được: Number(0)`.
    ///
    /// Nhưng `cpuUsage` là **tải CPU NGOÀI LIVA** — nó trừ đi phần LIVA tự dùng
    /// (`GetProcessTimes`). Trên một runner rảnh thì **0 là số đo THẬT**, không
    /// phải số giả. Test đã gộp hai thứ khác hẳn nhau: *"0 vì không đo được"* và
    /// *"0 vì đúng là bằng 0"*. Nó xanh trên máy dev (luôn có gì đó chạy nền) và
    /// đỏ trên máy rảnh — đúng lớp "xanh cục bộ / đỏ CI" mà phiên này đã gặp ba
    /// lần ở ba chỗ khác nhau.
    ///
    /// Bản này tách theo **đơn vị**, vì ngưỡng hợp lệ phụ thuộc đơn vị:
    /// - **phần trăm** (`cpuUsage`, `livaCpuUsage`, `gpuUsage`): `null` hoặc
    ///   `0..=100`. Số 0 hợp lệ; cận trên bắt được lớp lỗi "đảo thứ tự
    ///   (tổng, đang dùng)" đã cắn ở bẫy 1 của U3.
    /// - **số byte** (`totalMemory`): `null` hoặc `> 0` — không máy nào có 0 byte
    ///   RAM tổng, nên ở đây 0 ĐÚNG là dấu hiệu số giả. Giữ nguyên độ nghiêm.
    /// - `freeMemory`: khẳng định thứ mạnh hơn "dương" — nó phải **≤
    ///   `totalMemory`**. Bất biến này bắt được cả số giả lẫn ca đảo cặp
    ///   `(tổng, trống)`, thứ mà một phép kiểm "> 0" cho qua im lặng.
    #[tokio::test]
    async fn khong_do_duoc_thi_null_chu_khong_phai_khong() {
        let s = system_status(state_toi_thieu()).await.expect("status");

        for truong in ["cpuUsage", "livaCpuUsage", "gpuUsage"] {
            let v = &s["osStats"][truong];
            assert!(
                v.is_null() || v.as_u64().is_some_and(|n| n <= 100),
                "{truong} là phần trăm ⇒ phải null hoặc 0..=100, được: {v:?}"
            );
        }

        let tong = &s["osStats"]["totalMemory"];
        assert!(
            tong.is_null() || tong.as_u64().is_some_and(|n| n > 0),
            "totalMemory phải null hoặc > 0 (máy nào cũng có RAM), được: {tong:?}"
        );

        let trong = &s["osStats"]["freeMemory"];
        assert!(
            trong.is_null() || trong.as_u64().is_some(),
            "freeMemory phải null hoặc là số, được: {trong:?}"
        );
        if let (Some(t), Some(f)) = (tong.as_u64(), trong.as_u64()) {
            assert!(
                f <= t,
                "freeMemory ({f}) > totalMemory ({t}) — cặp (tổng, trống) bị đảo?"
            );
        }

        for truong in ["uptime", "memoryUsage", "rssMemory"] {
            let v = &s[truong];
            assert!(
                v.is_null() || v.as_u64().is_some(),
                "{truong} phải là null hoặc số, được: {v:?}"
            );
        }
    }

    /// DB in-memory dựng được ⇒ ô "memory" phải đọc số THẬT từ DB đó.
    #[tokio::test]
    async fn o_memory_doc_so_that_tu_db() {
        let s = system_status(state_toi_thieu()).await.expect("status");
        let detail = s["healthChecks"]["memory"]["detail"]
            .as_str()
            .expect("memory.detail")
            .to_string();
        assert!(detail.contains("ký ức"), "phải đếm ký ức thật: {detail}");
        assert!(
            detail.contains("journal"),
            "phải báo journal mode: {detail}"
        );
        assert_ne!(
            s["healthChecks"]["memory"]["detail"], "WAL Active",
            "chuỗi cứng 'WAL Active' đã quay lại"
        );
    }

    /// Lock bận không được làm lệnh trạng thái đứng chờ: giữ `state.llm` rồi gọi
    /// `system_status` vẫn phải trả về ngay, với `"busy"`.
    #[tokio::test]
    async fn lock_ban_thi_bao_busy_chu_khong_dung_cho() {
        let state = state_toi_thieu();
        let giu = crate::llm::engine::GeneratingGuard::enter(); // mô phỏng một lượt sinh chữ đang chạy

        let s = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            system_status(state.clone()),
        )
        .await
        .expect("system_status KHÔNG được chờ lock")
        .expect("status");

        assert_eq!(s["healthChecks"]["aiEngine"]["status"], "busy");
        // Không cầm được lock thì KHÔNG biết engine đã nạp hay chưa — `null`,
        // không đoán bừa `true`.
        assert!(
            s["modelLoaded"].is_null(),
            "bận thì không đoán trạng thái nạp"
        );
        drop(giu);
    }
}

/// K264 PR A (`R8-3-WIDGET-LICH-SU`): `chat:completion` đọc tham số sinh từ `LivaConfig`
/// khi payload thiếu và chặn trần lịch sử trong mảng `messages`.
mod k264_chat_completion_config_tests {
    use super::*;
    use crate::llm::ChatMessage;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_config_file(content: &str) -> PathBuf {
        let id = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("liva_k264_cfg_{}_{}", std::process::id(), id));
        std::fs::create_dir_all(&dir).expect("tao thu muc tam k264");
        let path = dir.join("liva-config.json");
        std::fs::write(&path, content).expect("ghi config tam k264");
        path
    }

    fn state_toi_thieu_k264() -> Arc<AppState> {
        let capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db: crate::db::DatabasePool::new_in_memory().expect("db in-memory"),
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new("non_existent_dir")),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[tokio::test]
    async fn k264_config_truyen_dung_bo_tham_so_sinh_toi_engine() {
        let cfg_path = temp_config_file(
            &serde_json::json!({
                "ai": {
                    "temperature": 0.25,
                    "topP": 0.75,
                    "maxTokens": 300
                }
            })
            .to_string(),
        );
        let state = state_toi_thieu_k264();
        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "default").expect("scope");

        // Payload để trống toàn bộ tham số sinh (non-stream) -> engine phải nhận đúng bộ từ LivaConfig.
        let res = handle_chat_completion_scoped_with_config_path(
            Arc::clone(&state),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Xin chào" }]
            }),
            None,
            None,
            scope.clone(),
            crate::agent::graph::turn_record::CHAT_ENTRY_PATH,
            &cfg_path,
        )
        .await;
        assert!(
            res.is_err(),
            "mock_llm chưa nạp GGUF nên phải trả lỗi No model loaded sau khi gọi vào engine"
        );

        let router = state.llm.require_router().expect("router");
        {
            let guard = router.lock().await;
            assert_eq!(
                guard.last_observed_generation,
                Some((0.25_f32, 0.75_f32, Some(300))),
                "engine phải nhận đúng (temperature=0.25, top_p=0.75, max_tokens=300) từ LivaConfig"
            );
            assert_eq!(
                guard.request_max_tokens, None,
                "request_max_tokens phải được đặt lại None sau khi lượt lỗi để không rò sang request sau"
            );
        }

        // Nhánh stream: true cũng phải chuyển tiếp đúng bộ tham số sinh từ LivaConfig.
        let (tx, _rx) = tokio::sync::mpsc::channel::<String>(8);
        let stream_res = handle_chat_completion_scoped_with_config_path(
            Arc::clone(&state),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Chào buổi sáng" }],
                "stream": true
            }),
            Some(tx),
            Some("req_k264_stream".to_string()),
            scope,
            crate::agent::graph::turn_record::CHAT_ENTRY_PATH,
            &cfg_path,
        )
        .await;
        assert!(stream_res.is_err());

        {
            let guard = router.lock().await;
            assert_eq!(
                guard.last_observed_generation,
                Some((0.25_f32, 0.75_f32, Some(300))),
                "nhánh stream cũng phải truyền đúng (0.25, 0.75, Some(300)) từ LivaConfig tới engine"
            );
            assert_eq!(guard.request_max_tokens, None);
        }

        let _ = std::fs::remove_dir_all(cfg_path.parent().expect("dir"));
    }

    #[test]
    fn k264_payload_ghi_de_config_va_config_thieu_sai_roi_ve_mac_dinh() {
        let cfg = serde_json::json!({
            "ai": {
                "temperature": 0.25,
                "topP": 0.75,
                "maxTokens": 300
            }
        });

        // 1. Payload để trống -> lấy đủ từ LivaConfig.
        assert_eq!(
            resolve_chat_generation_params_from_config(&serde_json::json!({}), Some(&cfg)),
            ChatGenerationParams {
                temperature: 0.25,
                top_p: 0.75,
                max_tokens: Some(300),
            }
        );

        // 2. Payload có tham số tường minh -> ghi đè config (hỗ trợ cả snake_case và camelCase).
        assert_eq!(
            resolve_chat_generation_params_from_config(
                &serde_json::json!({ "temperature": 0.0, "top_p": 0.95, "max_tokens": 512 }),
                Some(&cfg),
            ),
            ChatGenerationParams {
                temperature: 0.0,
                top_p: 0.95,
                max_tokens: Some(512),
            }
        );
        assert_eq!(
            resolve_chat_generation_params_from_config(
                &serde_json::json!({ "topP": 0.6, "maxTokens": 128 }),
                Some(&cfg),
            ),
            ChatGenerationParams {
                temperature: 0.25,
                top_p: 0.6,
                max_tokens: Some(128),
            }
        );

        // 3. Payload có giá trị sai miền -> rơi xuống config hợp lệ chứ không bỏ qua config.
        assert_eq!(
            resolve_chat_generation_params_from_config(
                &serde_json::json!({ "temperature": -1.0, "top_p": 0.0, "max_tokens": 0 }),
                Some(&cfg),
            ),
            ChatGenerationParams {
                temperature: 0.25,
                top_p: 0.75,
                max_tokens: Some(300),
            }
        );

        // 4. Config thiếu hoặc hỏng JSON -> rơi về hằng mặc định (0.7, 0.9, None).
        let missing_path = std::env::temp_dir().join("liva_k264_missing_never_exists.json");
        assert_eq!(
            resolve_chat_generation_params_at(&serde_json::json!({}), &missing_path),
            ChatGenerationParams {
                temperature: crate::llm::persona::TEMP_DEFAULT,
                top_p: crate::llm::persona::TOP_P_DEFAULT,
                max_tokens: None,
            }
        );
        let corrupt_path = temp_config_file("{ broken json ");
        assert_eq!(
            resolve_chat_generation_params_at(&serde_json::json!({}), &corrupt_path),
            ChatGenerationParams {
                temperature: crate::llm::persona::TEMP_DEFAULT,
                top_p: crate::llm::persona::TOP_P_DEFAULT,
                max_tokens: None,
            }
        );
        let _ = std::fs::remove_dir_all(corrupt_path.parent().expect("dir"));

        // 5. Config có trường sai riêng lẻ -> chỉ trường sai rơi về mặc định, trường đúng vẫn áp dụng.
        let partial_bad_cfg = serde_json::json!({
            "ai": {
                "temperature": 5.0,
                "topP": 0.8,
                "maxTokens": 0
            }
        });
        assert_eq!(
            resolve_chat_generation_params_from_config(
                &serde_json::json!({}),
                Some(&partial_bad_cfg),
            ),
            ChatGenerationParams {
                temperature: crate::llm::persona::TEMP_DEFAULT,
                top_p: 0.8,
                max_tokens: None,
            }
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn k264_cat_lich_su_chat_completion_theo_tran_va_giu_ranh_gioi_user() {
        // Giữ khoá để k276 không bật `LIVA_TOOL_CALLING` giữa lúc test đếm số lát prompt.
        let _env_lock = TOOL_CALLING_ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut raw = vec![
            ChatMessage {
                role: "system".to_string(),
                content: "Persona gốc".to_string(),
            },
            ChatMessage {
                role: "system".to_string(),
                content: "System lặp lại".to_string(),
            },
        ];
        // 15 lượt trước (30 tin) + lượt hiện tại (lượt 16)
        for i in 1..=15 {
            raw.push(ChatMessage {
                role: "user".to_string(),
                content: format!("u{i}"),
            });
            raw.push(ChatMessage {
                role: "assistant".to_string(),
                content: format!("a{i}"),
            });
        }
        raw.push(ChatMessage {
            role: "user".to_string(),
            content: "u16".to_string(),
        });

        let (capped, latest_idx) = cap_chat_history_messages(raw.clone(), 20).expect("cap 20");
        // 1 system + 20 tin lịch sử (u6..a15) + 1 tin user hiện tại (u16) = 22 tin
        assert_eq!(capped.len(), 22);
        assert_eq!(capped[0].role, "system");
        assert_eq!(capped[0].content, "Persona gốc");
        assert_eq!(capped[1].role, "user");
        assert_eq!(capped[1].content, "u6");
        assert_eq!(capped[20].role, "assistant");
        assert_eq!(capped[20].content, "a15");
        assert_eq!(latest_idx, 21);
        assert_eq!(capped[latest_idx].content, "u16");
        assert_eq!(
            capped.iter().filter(|m| m.role == "system").count(),
            1,
            "không được lặp tin system"
        );

        // Trần lẻ (3 tin) phải bỏ tin assistant mồ côi đầu danh sách để bắt đầu bằng user.
        let (odd_capped, odd_latest) = cap_chat_history_messages(raw.clone(), 3).expect("cap 3");
        // 1 system + [u15, a15] + u16 = 4 tin (a14 mồ côi bị bỏ)
        assert_eq!(odd_capped.len(), 4);
        assert_eq!(odd_capped[1].role, "user");
        assert_eq!(odd_capped[1].content, "u15");
        assert_eq!(odd_capped[2].role, "assistant");
        assert_eq!(odd_capped[2].content, "a15");
        assert_eq!(odd_latest, 3);
        assert_eq!(odd_capped[odd_latest].content, "u16");

        // Đường thực thi thật `handle_chat_completion_scoped_with_config_path` truyền lịch sử đã cắt vào engine.
        let cfg_path =
            temp_config_file(r#"{"ai":{"temperature":0.25,"topP":0.75,"maxTokens":300}}"#);
        let state = state_toi_thieu_k264();
        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "default").expect("scope");
        let payload_msgs: Vec<serde_json::Value> = raw
            .iter()
            .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
            .collect();
        let _ = handle_chat_completion_scoped_with_config_path(
            Arc::clone(&state),
            serde_json::json!({ "messages": payload_msgs }),
            None,
            None,
            scope,
            crate::agent::graph::turn_record::CHAT_ENTRY_PATH,
            &cfg_path,
        )
        .await;

        let router = state.llm.require_router().expect("router");
        let guard = router.lock().await;
        let observed = guard
            .last_observed_messages
            .as_ref()
            .expect("engine phải nhận các lát tin nhắn");
        // 1 system + 20 tin lịch sử mặc định (u6..a15) + u16 = 22 lát
        assert_eq!(observed.len(), 22);
        assert_eq!(observed[0].content, "Persona gốc");
        assert_eq!(observed[1].content, "u6");
        assert_eq!(observed.last().expect("last").content, "u16");

        let _ = std::fs::remove_dir_all(cfg_path.parent().expect("dir"));
    }
}

/// K275 (`N13-DUOI-N2-T8`): đường chữ (`chat`, `telegram`, `openai`) khi bị huỷ giữa
/// chừng phải ghi phần đã sinh vào `turn_ledger.partial_reply` qua cùng hàm cắt độ dài
/// (`MAX_PARTIAL_REPLY_CHARS`) và mã hoá AES-256-GCM (`partial_reply_for_ledger`).
#[allow(clippy::await_holding_lock)]
mod k275_text_partial_reply_tests {
    use super::*;
    use crate::agent::graph::MAX_PARTIAL_REPLY_CHARS;
    use crate::agent::graph::turn_record::{
        CHAT_ENTRY_PATH, OPENAI_ENTRY_PATH, TELEGRAM_ENTRY_PATH,
    };
    use crate::llm::engine::TestDualChannelStub;
    use std::time::{Duration, Instant};

    type LedgerRow = (
        String,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
    );

    fn state_toi_thieu_k275() -> Arc<AppState> {
        let capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db: crate::db::DatabasePool::new_in_memory().expect("db in-memory"),
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new("non_existent_dir")),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    async fn wait_latest_ledger_row(state: &Arc<AppState>) -> LedgerRow {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let row: Option<LedgerRow> = state
                .db
                .spawn_writer(|conn| {
                    conn.query_row(
                        "SELECT entry_path, ended_at, outcome, err_kind, partial_reply \
                         FROM turn_ledger ORDER BY rowid DESC LIMIT 1",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                    )
                })
                .await
                .ok();
            if let Some(row) = row
                && row.1.is_some()
            {
                return row;
            }
            assert!(
                Instant::now() < deadline,
                "turn_ledger chưa có dòng đã đóng trong 5s"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    async fn wait_latest_telemetry_row(state: &Arc<AppState>) -> (String, String, Option<String>) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let row = state
                .db
                .spawn_writer(|conn| {
                    conn.query_row(
                        "SELECT entry_path, outcome, err_kind \
                         FROM turn_telemetry ORDER BY id DESC LIMIT 1",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                })
                .await
                .ok();
            if let Some(row) = row {
                return row;
            }
            assert!(
                Instant::now() < deadline,
                "turn_telemetry chưa có dòng trong 5s"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    #[tokio::test]
    async fn k275_duong_chu_non_stream_bi_huy_ghi_partial_reply_ma_hoa_cho_ca_ba_duong() {
        let _cancel_lock = crate::llm::engine::CANCEL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        for entry_path in [CHAT_ENTRY_PATH, TELEGRAM_ENTRY_PATH, OPENAI_ENTRY_PATH] {
            let state = state_toi_thieu_k275();
            let router = state.llm.require_router().expect("router");
            {
                let mut guard = router.lock().await;
                guard.test_dual_channel_stub = Some(TestDualChannelStub {
                    chunks: vec![
                        ("suy nghĩ ẩn bí mật".to_string(), true),
                        ("Xin chào ".to_string(), false),
                        (format!("từ {entry_path}"), false),
                        (" phần sau lệnh huỷ".to_string(), false),
                    ],
                    cancel_before_chunk: Some(3),
                    return_ok_on_cancel: false,
                    sync_after_chunk: None,
                });
            }

            let scope =
                crate::agent::graph::ConversationMemoryScope::new("local", "k275").expect("scope");
            let res = handle_chat_completion_scoped(
                Arc::clone(&state),
                serde_json::json!({
                    "messages": [{ "role": "user", "content": "Chào LIVA" }]
                }),
                None,
                None,
                scope,
                entry_path,
            )
            .await;
            assert!(res.is_err(), "{entry_path}: lượt bị huỷ phải trả Err");

            let (path, ended, outcome, err_kind, partial) = wait_latest_ledger_row(&state).await;
            assert_eq!(path, entry_path);
            assert!(ended.is_some());
            assert_eq!(outcome.as_deref(), Some("aborted"));
            assert_eq!(err_kind.as_deref(), Some("user_cancelled"));

            let encrypted = partial.unwrap_or_else(|| {
                panic!(
                    "{entry_path}: turn_ledger.partial_reply phải có giá trị khi bị huỷ giữa chừng"
                )
            });
            let expected_plain = format!("Xin chào từ {entry_path}");
            assert_ne!(
                encrypted, expected_plain,
                "{entry_path}: partial_reply phải được mã hoá, không lưu plaintext"
            );
            assert!(
                !encrypted.contains("Xin chào") && !encrypted.contains("suy nghĩ"),
                "{entry_path}: ciphertext không được lộ nguyên văn hay phần suy nghĩ ẩn"
            );
            let decrypted = state.crypto.decrypt(&encrypted);
            assert_eq!(
                decrypted, expected_plain,
                "{entry_path}: giải mã phải khớp đúng phần hiển thị trước lúc huỷ"
            );
        }
    }

    #[tokio::test]
    async fn k275_duong_chu_stream_dong_kenh_ghi_partial_reply_ma_hoa_cho_ca_ba_duong() {
        let _cancel_lock = crate::llm::engine::CANCEL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        for entry_path in [CHAT_ENTRY_PATH, TELEGRAM_ENTRY_PATH, OPENAI_ENTRY_PATH] {
            let state = state_toi_thieu_k275();
            let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<()>(1);
            let (resume_tx, resume_rx) = std::sync::mpsc::sync_channel::<()>(1);
            let router = state.llm.require_router().expect("router");
            {
                let mut guard = router.lock().await;
                guard.test_dual_channel_stub = Some(TestDualChannelStub {
                    chunks: vec![
                        ("nội tâm ẩn".to_string(), true),
                        (format!("Đang stream {entry_path}"), false),
                        (" mẩu sau khi đóng kênh".to_string(), false),
                    ],
                    cancel_before_chunk: None,
                    return_ok_on_cancel: false,
                    sync_after_chunk: Some((1, ready_tx, resume_rx)),
                });
            }

            let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(8);
            let scope =
                crate::agent::graph::ConversationMemoryScope::new("local", "k275s").expect("scope");
            let state_run = Arc::clone(&state);
            let handle = tokio::spawn(async move {
                handle_chat_completion_scoped(
                    state_run,
                    serde_json::json!({
                        "messages": [{ "role": "user", "content": "Kể chuyện" }],
                        "stream": true
                    }),
                    Some(tx),
                    Some(format!("req_{entry_path}")),
                    scope,
                    entry_path,
                )
                .await
            });

            // Chờ đúng lúc mẩu hiển thị đầu tiên đã gửi xong rồi đóng đầu nhận (như hết
            // ngân sách thời gian Telegram/OpenAI hoặc client ngắt SSE).
            tokio::task::spawn_blocking(move || ready_rx.recv().expect("ready"))
                .await
                .expect("join ready");
            let mut got_visible = false;
            while let Ok(raw) = rx.try_recv() {
                if raw.contains(&format!("Đang stream {entry_path}")) {
                    got_visible = true;
                }
            }
            assert!(
                got_visible,
                "{entry_path}: client phải đã nhận mẩu hiển thị"
            );
            drop(rx);
            resume_tx.send(()).expect("resume");

            let res = handle.await.expect("join task");
            assert!(res.is_err(), "{entry_path}: stream đóng kênh phải trả Err");

            let (path, ended, outcome, err_kind, partial) = wait_latest_ledger_row(&state).await;
            assert_eq!(path, entry_path);
            assert!(ended.is_some());
            assert_eq!(outcome.as_deref(), Some("aborted"));
            assert_eq!(err_kind.as_deref(), Some("user_cancelled"));

            let encrypted = partial.unwrap_or_else(|| {
                panic!("{entry_path}: stream bị đóng kênh phải lưu partial_reply đã mã hoá")
            });
            let expected_plain = format!("Đang stream {entry_path}");
            assert_ne!(encrypted, expected_plain);
            assert_eq!(state.crypto.decrypt(&encrypted), expected_plain);

            let (tel_path, tel_outcome, tel_kind) = wait_latest_telemetry_row(&state).await;
            assert_eq!(tel_path, entry_path);
            assert_eq!(tel_outcome, "aborted");
            assert_eq!(tel_kind.as_deref(), Some("user_cancelled"));
        }
    }

    #[tokio::test]
    async fn k275_duong_chu_cat_do_dai_toi_da_va_ma_hoa_utf8() {
        let _cancel_lock = crate::llm::engine::CANCEL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        let state = state_toi_thieu_k275();
        let long_a = "á".repeat(MAX_PARTIAL_REPLY_CHARS + 300);
        let router = state.llm.require_router().expect("router");
        {
            let mut guard = router.lock().await;
            guard.test_dual_channel_stub = Some(TestDualChannelStub {
                chunks: vec![
                    (long_a, false),
                    ("đoạn thừa bị cắt".to_string(), false),
                    ("sau lệnh huỷ".to_string(), false),
                ],
                cancel_before_chunk: Some(2),
                return_ok_on_cancel: false,
                sync_after_chunk: None,
            });
        }

        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "k275len").expect("scope");
        let res = handle_chat_completion_scoped(
            Arc::clone(&state),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Viết bài dài" }]
            }),
            None,
            None,
            scope,
            CHAT_ENTRY_PATH,
        )
        .await;
        assert!(res.is_err());

        let (_, _, outcome, _, partial) = wait_latest_ledger_row(&state).await;
        assert_eq!(outcome.as_deref(), Some("aborted"));
        let encrypted = partial.expect("phải có partial_reply");
        assert!(!encrypted.contains("ááá"));
        let decrypted = state.crypto.decrypt(&encrypted);
        assert_eq!(
            decrypted.chars().count(),
            MAX_PARTIAL_REPLY_CHARS,
            "partial_reply phải bị cắt đúng MAX_PARTIAL_REPLY_CHARS ký tự Unicode"
        );
        assert!(decrypted.chars().all(|c| c == 'á'));
    }

    #[tokio::test]
    async fn k275_callback_stopped_ok_ghi_partial_con_hoan_tat_va_chi_thought_giu_null() {
        let _cancel_lock = crate::llm::engine::CANCEL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "k275edge").expect("scope");

        // 1. Nhánh Ok(out) với CallbackStopped vẫn phải lưu partial_reply đã mã hoá.
        let state_cb = state_toi_thieu_k275();
        {
            let router = state_cb.llm.require_router().expect("router");
            let mut guard = router.lock().await;
            guard.test_dual_channel_stub = Some(TestDualChannelStub {
                chunks: vec![
                    ("một nửa câu trả lời".to_string(), false),
                    ("không kịp sinh".to_string(), false),
                ],
                cancel_before_chunk: Some(1),
                return_ok_on_cancel: true,
                sync_after_chunk: None,
            });
        }
        let ok_res = handle_chat_completion_scoped(
            Arc::clone(&state_cb),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Thử callback stop" }]
            }),
            None,
            None,
            scope.clone(),
            OPENAI_ENTRY_PATH,
        )
        .await;
        assert!(ok_res.is_ok());
        let (path, _, outcome, err_kind, partial) = wait_latest_ledger_row(&state_cb).await;
        assert_eq!(path, OPENAI_ENTRY_PATH);
        assert_eq!(outcome.as_deref(), Some("aborted"));
        assert_eq!(err_kind.as_deref(), Some("user_cancelled"));
        assert_eq!(
            state_cb.crypto.decrypt(&partial.expect("partial_reply")),
            "một nửa câu trả lời"
        );

        // 2. Lượt hoàn tất bình thường: partial_reply phải giữ NULL.
        let state_done = state_toi_thieu_k275();
        {
            let router = state_done.llm.require_router().expect("router");
            let mut guard = router.lock().await;
            guard.test_dual_channel_stub = Some(TestDualChannelStub {
                chunks: vec![("Trả lời trọn vẹn".to_string(), false)],
                cancel_before_chunk: None,
                return_ok_on_cancel: false,
                sync_after_chunk: None,
            });
        }
        let done_res = handle_chat_completion_scoped(
            Arc::clone(&state_done),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Xong chưa" }]
            }),
            None,
            None,
            scope.clone(),
            CHAT_ENTRY_PATH,
        )
        .await;
        assert!(done_res.is_ok());
        let (_, _, outcome, err_kind, partial) = wait_latest_ledger_row(&state_done).await;
        assert_eq!(outcome.as_deref(), Some("completed"));
        assert_eq!(err_kind, None);
        assert_eq!(partial, None, "lượt hoàn tất không được ghi partial_reply");

        // 3. Lượt bị huỷ khi mới có thought ẩn (chưa có chữ hiển thị): partial_reply giữ NULL.
        let state_thought = state_toi_thieu_k275();
        {
            let router = state_thought.llm.require_router().expect("router");
            let mut guard = router.lock().await;
            guard.test_dual_channel_stub = Some(TestDualChannelStub {
                chunks: vec![
                    ("chỉ mới suy nghĩ".to_string(), true),
                    ("chưa kịp nói".to_string(), false),
                ],
                cancel_before_chunk: Some(1),
                return_ok_on_cancel: false,
                sync_after_chunk: None,
            });
        }
        let thought_res = handle_chat_completion_scoped(
            Arc::clone(&state_thought),
            serde_json::json!({
                "messages": [{ "role": "user", "content": "Suy nghĩ đi" }]
            }),
            None,
            None,
            scope,
            TELEGRAM_ENTRY_PATH,
        )
        .await;
        assert!(thought_res.is_err());
        let (_, _, outcome, err_kind, partial) = wait_latest_ledger_row(&state_thought).await;
        assert_eq!(outcome.as_deref(), Some("aborted"));
        assert_eq!(err_kind.as_deref(), Some("user_cancelled"));
        assert_eq!(
            partial, None,
            "chỉ có suy nghĩ ẩn trước lúc huỷ thì partial_reply phải giữ NULL"
        );
    }
}

/// K276 (`N2-T4A-PRUNE-TOOLS`, an ninh): kiểm đầu-cuối đường thực thi
/// `handle_chat_completion_scoped` / `handle_chat_completion_for_principal` /
/// `handle_command_as` khi `LIVA_TOOL_CALLING` bật và tắt cho cả 3 loại `Principal`.
#[allow(clippy::await_holding_lock)]
mod k276_tool_pruning_runtime_tests {
    use super::*;
    use crate::agent::graph::turn_record::{
        CHAT_ENTRY_PATH, OPENAI_ENTRY_PATH, TELEGRAM_ENTRY_PATH,
    };
    use crate::authorization::{CommandPrincipal, ContactTrustLevel, Principal};
    struct EnvVarGuard {
        key: &'static str,
        prev: Option<String>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, val: Option<&str>) -> Self {
            let prev = std::env::var(key).ok();
            unsafe {
                match val {
                    Some(v) => std::env::set_var(key, v),
                    None => std::env::remove_var(key),
                }
            }
            Self { key, prev }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            unsafe {
                match &self.prev {
                    Some(v) => std::env::set_var(self.key, v),
                    None => std::env::remove_var(self.key),
                }
            }
        }
    }

    fn state_toi_thieu_k276() -> Arc<AppState> {
        let capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db: crate::db::DatabasePool::new_in_memory().expect("db in-memory"),
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new("non_existent_dir")),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    const OWNER_ONLY_NATIVE_TOOLS: &[&str] = &[
        "write_markdown",
        "read_markdown",
        "search_vault",
        "control_smarthome",
        "control_volume",
        "control_media",
        "cua_inspect_ui",
        "cua_execute_som",
        "cua_run_profile",
        "cua_emergency_halt",
    ];

    async fn observed_prompt_text(state: &Arc<AppState>) -> String {
        let router = state.llm.require_router().expect("router");
        let guard = router.lock().await;
        guard
            .last_observed_messages
            .as_ref()
            .expect("engine phải nhận lát prompt")
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[tokio::test]
    async fn k276_tool_calling_bat_loc_luoc_do_theo_ba_loai_principal_va_entry_path() {
        let _env_lock = TOOL_CALLING_ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _flag = EnvVarGuard::set("LIVA_TOOL_CALLING", Some("1"));
        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "k276").expect("scope");
        let payload = serde_json::json!({
            "messages": [{ "role": "user", "content": "Hôm nay thời tiết thế nào?" }]
        });

        // 1. Owner (`chat` / Principal::Owner): nhận đủ lược đồ công cụ native.
        {
            let state = state_toi_thieu_k276();
            let _ = handle_chat_completion_for_principal(
                Arc::clone(&state),
                payload.clone(),
                None,
                None,
                scope.clone(),
                CHAT_ENTRY_PATH,
                Principal::Owner,
            )
            .await;
            let text = observed_prompt_text(&state).await;
            assert!(text.contains("Available Tools (Compact Schema):"));
            assert!(text.contains("write_markdown"));
            assert!(text.contains("cua_execute_som"));
            assert!(text.contains("get_weather"));
        }

        // 2. KnownContact (chat riêng Telegram): không được thấy bất kỳ tool nào chỉ dành cho chủ.
        {
            let state = state_toi_thieu_k276();
            let contact = Principal::KnownContact {
                contact_id: "telegram:42".into(),
                display_name: "Minh".into(),
                channel: "telegram".into(),
                identifier: "42".into(),
                trust_level: ContactTrustLevel::Acquaintance,
            };
            let _ = handle_chat_completion_for_principal(
                Arc::clone(&state),
                payload.clone(),
                None,
                None,
                scope.clone(),
                TELEGRAM_ENTRY_PATH,
                contact,
            )
            .await;
            let text = observed_prompt_text(&state).await;
            assert!(text.contains("Available Tools (Compact Schema):"));
            assert!(text.contains("get_weather"));
            for forbidden in OWNER_ONLY_NATIVE_TOOLS {
                assert!(
                    !text.contains(forbidden),
                    "KnownContact không được thấy công cụ chỉ dành cho chủ `{forbidden}`"
                );
            }
        }

        // 3. UntrustedExternal (`openai` và `telegram` qua handle_chat_completion_scoped):
        // fail-closed, cắt sạch mọi công cụ chỉ dành cho chủ, chỉ giữ công cụ công khai an toàn.
        for entry_path in [OPENAI_ENTRY_PATH, TELEGRAM_ENTRY_PATH] {
            let state = state_toi_thieu_k276();
            let _ = handle_chat_completion_scoped(
                Arc::clone(&state),
                payload.clone(),
                None,
                None,
                scope.clone(),
                entry_path,
            )
            .await;
            let text = observed_prompt_text(&state).await;
            assert!(
                text.contains("Available Tools (Compact Schema):"),
                "{entry_path}: vẫn giữ get_weather hợp lệ"
            );
            assert!(text.contains("get_weather"));
            for forbidden in OWNER_ONLY_NATIVE_TOOLS {
                assert!(
                    !text.contains(forbidden),
                    "{entry_path}: UntrustedExternal không được thấy `{forbidden}`"
                );
            }
        }

        // 4. `handle_command_as(CommandPrincipal::Telegram, ..., "chat:completion")`:
        // không được leo thang sang `Principal::Owner`.
        {
            let state = state_toi_thieu_k276();
            let _ = handle_command_as(
                CommandPrincipal::Telegram,
                Arc::clone(&state),
                "chat:completion",
                payload,
                None,
                None,
            )
            .await;
            let text = observed_prompt_text(&state).await;
            assert!(text.contains("get_weather"));
            for forbidden in OWNER_ONLY_NATIVE_TOOLS {
                assert!(
                    !text.contains(forbidden),
                    "CommandPrincipal::Telegram không được thấy `{forbidden}`"
                );
            }
        }
    }

    #[tokio::test]
    async fn k276_tool_calling_tat_giu_nguyen_100_phan_tram_khong_chen_luoc_do() {
        let _env_lock = TOOL_CALLING_ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let scope =
            crate::agent::graph::ConversationMemoryScope::new("local", "k276off").expect("scope");
        let payload = serde_json::json!({
            "messages": [{ "role": "user", "content": "Xin chào Lyra" }]
        });

        for env_val in [None, Some("0")] {
            let _flag = EnvVarGuard::set("LIVA_TOOL_CALLING", env_val);
            let principals = [
                (CHAT_ENTRY_PATH, Principal::Owner),
                (
                    TELEGRAM_ENTRY_PATH,
                    Principal::KnownContact {
                        contact_id: "tg:1".into(),
                        display_name: "An".into(),
                        channel: "telegram".into(),
                        identifier: "1".into(),
                        trust_level: ContactTrustLevel::Family,
                    },
                ),
                (
                    OPENAI_ENTRY_PATH,
                    Principal::UntrustedExternal {
                        channel_id: "openai".into(),
                        sender_address: "client".into(),
                        is_public_channel: false,
                    },
                ),
            ];
            for (entry_path, principal) in principals {
                let state = state_toi_thieu_k276();
                let _ = handle_chat_completion_for_principal(
                    Arc::clone(&state),
                    payload.clone(),
                    None,
                    None,
                    scope.clone(),
                    entry_path,
                    principal,
                )
                .await;
                let text = observed_prompt_text(&state).await;
                assert!(
                    !text.contains("Available Tools (Compact Schema):"),
                    "LIVA_TOOL_CALLING={env_val:?}, {entry_path}: không được chèn lược đồ tool khi cờ tắt"
                );
                assert!(!text.contains("write_markdown"));
                assert!(!text.contains("get_weather"));
            }
        }
    }
}
