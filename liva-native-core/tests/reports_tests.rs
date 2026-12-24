//! Sổ báo cáo Lyra: ghi → `reports:list`, mã hoá lúc lưu, đánh dấu đã đọc,
//! giới hạn, và không có Telegram thì không đẩy. Không test nào gọi mạng.

use liva_native_core::reports::{
    PushAttemptLimiter, PushConfig, PushTarget, ReportLevel, record_with, record_with_transport,
};
use liva_native_core::{AppState, handle_command};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

fn state() -> Arc<AppState> {
    let capturer = Arc::new(liva_native_core::vision::capture::MockScreenCapturer::new(
        64,
        64,
        liva_native_core::vision::capture::PixelFormat::Rgba,
    ));
    Arc::new(AppState {
        db: liva_native_core::db::DatabasePool::new_in_memory().expect("in-memory db"),
        crypto: liva_native_core::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
        stt: tokio::sync::Mutex::new(liva_native_core::stt::SttManager::new("non_existent_dir")),
        tts: tokio::sync::Mutex::new(None),
        tts_player: liva_native_core::tts::audio::TtsAudioPlayer::new(None),
        llm: AppState::mock_llm(),
        vad: tokio::sync::Mutex::new(None),
        denoiser: tokio::sync::Mutex::new(None),
        turn_shadow: tokio::sync::Mutex::new(None),
        aec: tokio::sync::Mutex::new(None),
        mcp_server: Arc::new(liva_native_core::mcp::server::NativeMcpServer::new(
            "test_vault",
        )),
        embedder: AppState::empty_embedder(),
        vision: tokio::sync::Mutex::new(liva_native_core::vision::VisionManager::new(
            capturer,
            liva_native_core::vision::VisionConfig::default(),
        )),
        active_recall: Arc::new(liva_native_core::active_recall::ActiveRecallManager::new()),
        cua: AppState::mock_cua(),
    })
}

/// Ghi mà không đẩy (không token) — hoàn toàn offline.
async fn ghi(s: &Arc<AppState>, kind: &str, level: ReportLevel, title: &str, body: &str) -> i64 {
    record_with(
        s,
        kind,
        level,
        title,
        body,
        "test",
        PushConfig::default(),
        PushTarget::default(),
    )
    .await
    .expect("record")
}

async fn list(s: &Arc<AppState>, payload: Value) -> Vec<Value> {
    let v = handle_command(s.clone(), "reports:list", payload, None, None)
        .await
        .expect("reports:list");
    v["reports"].as_array().expect("mảng reports").clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn ghi_roi_list_ra_noi_dung_da_giai_ma() {
    let s = state();
    let id = ghi(
        &s,
        "model_load_failed",
        ReportLevel::Important,
        "Tiêu đề tiếng Việt",
        "Nội dung bí mật có dấu: C:\\models\\x.gguf",
    )
    .await;
    let r = list(&s, json!({})).await;
    assert_eq!(r.len(), 1);
    assert_eq!(r[0]["id"], id);
    assert_eq!(r[0]["kind"], "model_load_failed");
    assert_eq!(r[0]["level"], "important");
    assert_eq!(r[0]["title"], "Tiêu đề tiếng Việt");
    assert_eq!(r[0]["body"], "Nội dung bí mật có dấu: C:\\models\\x.gguf");
    assert_eq!(r[0]["source"], "test");
    assert!(r[0]["readAt"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn body_trong_csdl_khong_phai_plaintext() {
    let s = state();
    let plain = "mat-khau-wifi-nha-chu";
    ghi(&s, "k", ReportLevel::Info, "t", plain).await;
    let conn = s.db.writer.get().unwrap();
    let raw: Vec<u8> = conn
        .query_row("SELECT body FROM lyra_reports", [], |r| r.get(0))
        .unwrap();
    assert!(!raw.is_empty());
    assert!(
        !String::from_utf8_lossy(&raw).contains(plain),
        "body phải được mã hoá lúc lưu"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn tieu_de_dai_bi_cat_80_ky_tu() {
    let s = state();
    ghi(&s, "k", ReportLevel::Info, &"ế".repeat(150), "").await;
    let r = list(&s, json!({})).await;
    assert_eq!(r[0]["title"].as_str().unwrap().chars().count(), 80);
    assert!(r[0]["body"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn mark_read_mot_tin_va_tat_ca_va_unread_only() {
    let s = state();
    let a = ghi(&s, "k", ReportLevel::Info, "a", "1").await;
    let _b = ghi(&s, "k", ReportLevel::Info, "b", "2").await;
    let _c = ghi(&s, "k", ReportLevel::Info, "c", "3").await;

    let v = handle_command(
        s.clone(),
        "reports:mark_read",
        json!({ "id": a }),
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(v["updated"], 1);
    let unread = list(&s, json!({ "unread_only": true })).await;
    assert_eq!(unread.len(), 2);
    assert!(unread.iter().all(|r| r["id"] != a));
    assert_eq!(list(&s, json!({})).await.len(), 3);

    let v = handle_command(
        s.clone(),
        "reports:mark_read",
        json!({ "all": true }),
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(v["updated"], 2);
    assert!(list(&s, json!({ "unread_only": true })).await.is_empty());
    let all = list(&s, json!({})).await;
    assert!(all.iter().all(|r| r["readAt"].is_i64()));

    // Thiếu cả id lẫn all → lỗi rõ ràng.
    assert!(
        handle_command(s.clone(), "reports:mark_read", json!({}), None, None)
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn list_moi_nhat_truoc_va_ton_trong_limit() {
    let s = state();
    for i in 0..5 {
        ghi(&s, "k", ReportLevel::Info, &format!("tin {i}"), "").await;
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
    }
    let r = list(&s, json!({ "limit": 2 })).await;
    assert_eq!(r.len(), 2);
    assert_eq!(r[0]["title"], "tin 4");
    assert_eq!(r[1]["title"], "tin 3");
    // limit 0 → kẹp về 1.
    assert_eq!(list(&s, json!({ "limit": 0 })).await.len(), 1);
    // limit quá lớn → kẹp 200: chèn thêm để có 205 dòng.
    for i in 5..205 {
        ghi(&s, "k", ReportLevel::Info, &format!("tin {i}"), "").await;
    }
    assert_eq!(list(&s, json!({ "limit": 100000 })).await.len(), 200);
    assert_eq!(list(&s, json!({})).await.len(), 50);
}

// Chưa phủ bằng test: nhánh đẩy thật (`send_telegram`, ghi/gỡ `pushed_at` giữ chỗ)
// vì cần gọi mạng Telegram; phần chính sách đã có test thuần trong `reports.rs`.

#[tokio::test(flavor = "multi_thread")]
async fn khong_co_token_thi_record_van_thanh_cong_va_khong_day() {
    let s = state();
    let id = record_with(
        &s,
        "k",
        ReportLevel::Urgent,
        "khẩn",
        "b",
        "test",
        PushConfig::default(),
        PushTarget::from_values(None, Some("123")),
    )
    .await
    .expect("record phải thành công dù không có token");
    // Cho tác vụ nền (nếu có lỡ spawn) một nhịp.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let r = list(&s, json!({})).await;
    assert_eq!(r[0]["id"], id);
    assert!(r[0]["pushedAt"].is_null());

    // Có token nhưng danh sách ID rỗng cũng không đẩy.
    let id2 = record_with(
        &s,
        "k",
        ReportLevel::Urgent,
        "khẩn 2",
        "",
        "test",
        PushConfig::default(),
        PushTarget::from_values(Some("token-gia"), Some("")),
    )
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let r = list(&s, json!({})).await;
    assert_eq!(r[0]["id"], id2);
    assert!(r[0]["pushedAt"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn list_loc_theo_level_va_tu_choi_level_la() {
    let s = state();
    let id_info = ghi(&s, "k", ReportLevel::Info, "tin info", "b1").await;
    let id_imp = ghi(&s, "k", ReportLevel::Important, "tin imp", "b2").await;
    let id_urg = ghi(&s, "k", ReportLevel::Urgent, "tin urg", "b3").await;

    let only_urg = list(&s, json!({ "level": "urgent" })).await;
    assert_eq!(only_urg.len(), 1);
    assert_eq!(only_urg[0]["id"], id_urg);

    let only_imp = list(&s, json!({ "level": "important" })).await;
    assert_eq!(only_imp.len(), 1);
    assert_eq!(only_imp[0]["id"], id_imp);

    let only_info = list(&s, json!({ "level": "info" })).await;
    assert_eq!(only_info.len(), 1);
    assert_eq!(only_info[0]["id"], id_info);

    // Kết hợp unread_only + level
    handle_command(
        s.clone(),
        "reports:mark_read",
        json!({ "id": id_urg }),
        None,
        None,
    )
    .await
    .unwrap();
    assert!(
        list(&s, json!({ "level": "urgent", "unread_only": true }))
            .await
            .is_empty()
    );

    // Mức lạ phải bị từ chối rõ ràng
    assert!(
        handle_command(
            s.clone(),
            "reports:list",
            json!({ "level": "critical" }),
            None,
            None
        )
        .await
        .is_err()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn body_khoa_sai_tra_locked_khong_lo_ciphertext() {
    let s = state();
    let other_crypto =
        liva_native_core::crypto::EncryptionEngine::new("11111111111111111111111111111111");
    let cipher = other_crypto.encrypt("bi-mat-khong-giai-ma-duoc").unwrap();
    s.db.writer_actor
        .execute(move |conn| {
            liva_native_core::db::reports::insert(
                conn,
                1_764_900_000_000,
                "k",
                "important",
                "báo cáo khoá cũ",
                Some(&cipher),
                "test",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .unwrap();

    let rows = list(&s, json!({})).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["locked"], true);
    assert!(
        rows[0]["body"].is_null(),
        "khoá sai phải trả body: null, tuyệt đối không trả ciphertext"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn export_daily_summary_co_tat_dry_run_va_chong_traversal() {
    let s = state();
    ghi(
        &s,
        "boot",
        ReportLevel::Important,
        "Kiểm tra báo cáo ngày",
        "SECRET-PLAINTEXT-BODY-999",
    )
    .await;

    // 1. Từ chối mọi date chứa path traversal hoặc ngày lịch ảo
    for bad_date in ["../escape", "2026-02-31", "2026-13-01", "2026/12/05"] {
        assert!(
            handle_command(
                s.clone(),
                "reports:export_daily_summary",
                json!({ "date": bad_date, "dryRun": true }),
                None,
                None
            )
            .await
            .is_err(),
            "date độc hại phải bị từ chối: {bad_date}"
        );
    }

    // 2. Mặc định LIVA_REPORT_OBSIDIAN_DAILY chưa bật -> ghi đĩa bị từ chối an toàn
    if !liva_native_core::reports::obsidian_daily_enabled() {
        assert!(
            handle_command(
                s.clone(),
                "reports:export_daily_summary",
                json!({ "dryRun": false }),
                None,
                None
            )
            .await
            .is_err()
        );
    }

    // 3. dryRun: true dựng bản xem trước Markdown thuần, không chạm đĩa và không lộ body
    let preview = handle_command(
        s.clone(),
        "reports:export_daily_summary",
        json!({ "dryRun": true }),
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(preview["written"], false);
    assert!(preview["path"].is_null());
    assert_eq!(preview["count"], 1);
    let md = preview["markdown"].as_str().unwrap();
    assert!(md.contains("Kiểm tra báo cáo ngày"));
    assert!(!md.contains("SECRET-PLAINTEXT-BODY-999"));
}

#[tokio::test(flavor = "multi_thread")]
async fn sec_a2_03_hai_muoi_lan_gui_loi_khong_vuot_han_muc_per_hour() {
    let s = state();
    let limiter = Arc::new(PushAttemptLimiter::new());
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen_texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let cfg = PushConfig {
        enabled: true,
        quiet: (0, 0),
        per_hour: 6,
    };
    let secret_token = "987654321:AAH_TEST_SECRET_TOKEN_123456";
    let target = PushTarget::from_values(Some(secret_token), Some("1001, 1001, 1002"));
    assert_eq!(target.chat_ids, vec![1001, 1002]);

    for i in 0..20 {
        let attempts_c = attempts.clone();
        let texts_c = seen_texts.clone();
        let (_id, join) = record_with_transport(
            &s,
            "sec_test",
            ReportLevel::Urgent,
            &format!("Sự cố lần {i} Bearer eyJSECRETTOKEN999"),
            "chi-tiet-noi-bo",
            "test",
            cfg,
            target.clone(),
            limiter.clone(),
            move |_t, text| {
                attempts_c.fetch_add(1, Ordering::SeqCst);
                texts_c.lock().unwrap().push(text);
                Box::pin(async move {
                    Err(format!(
                        "simulated network error on /bot{secret_token}/sendMessage"
                    ))
                })
            },
        )
        .await
        .expect("record_with_transport phải ghi được báo cáo");

        // Chờ tác vụ đẩy kết thúc hoàn toàn (clear_pushed đã chạy trên SQLite)
        // trước lượt ghi kế tiếp để tái hiện chính xác kịch bản SEC-A2-03.
        if let Some(h) = join {
            h.await.unwrap();
        }
    }

    assert_eq!(
        attempts.load(Ordering::SeqCst),
        6,
        "20 lần ghi liên tiếp khi Telegram luôn lỗi không được vượt hạn mức per_hour=6"
    );

    // Toàn bộ 20 báo cáo vẫn nằm trong SQLite và mang trạng thái chưa đẩy (pushedAt = null).
    let rows = list(&s, json!({ "limit": 50 })).await;
    assert_eq!(rows.len(), 20);
    assert!(
        rows.iter().all(|r| r["pushedAt"].is_null()),
        "báo cáo gửi lỗi không được ghi sai là đã đẩy"
    );

    // Kiểm kèm SEC-A2-06: tiêu đề gửi sang kênh đẩy đã bị che Bearer token.
    let pushed_texts = seen_texts.lock().unwrap();
    assert_eq!(pushed_texts.len(), 6);
    assert!(
        pushed_texts
            .iter()
            .all(|t| !t.contains("eyJSECRETTOKEN999") && t.contains("Bearer [REDACTED]")),
        "tiêu đề đẩy phải che Bearer token: {pushed_texts:?}"
    );
}

#[derive(Clone, Default)]
struct LogCaptureBuf(Arc<std::sync::Mutex<Vec<u8>>>);

struct LogCaptureWriter(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for LogCaptureWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCaptureBuf {
    type Writer = LogCaptureWriter;
    fn make_writer(&'a self) -> Self::Writer {
        LogCaptureWriter(Arc::clone(&self.0))
    }
}

#[test]
fn sec_a2_01_va_02_log_warn_khi_gia_tri_la_va_che_token_khi_gui_loi() {
    // Khi cả tiến trình chỉ có một bộ nhận log, tracing hỏi bộ của luồng gặp dòng log đầu tiên;
    // đó là bài khác chạy song song, không có bộ nhận, thì dòng log bị tắt hẳn. Giữ thêm một bộ.
    let _second = tracing::Dispatch::new(tracing_subscriber::registry());
    let buf = LogCaptureBuf::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::WARN)
        .with_ansi(false)
        .with_writer(buf.clone())
        .finish();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");

    let secret_token = "555666777:AAH_SUPER_SECRET_LOG_LEAK_CHECK";
    tracing::subscriber::with_default(subscriber, || {
        // SEC-A2-01: giá trị tắt hợp lệ ("false", "off", "no") tắt sạch, KHÔNG ghi warn.
        for valid_off in ["0", "false", "FALSE", " off ", "no"] {
            assert!(!PushConfig::from_values(Some(valid_off), None, None).enabled);
        }
        // SEC-A2-01: giá trị không hiểu phải tắt (fail-closed) và ghi WARN nêu giá trị đó.
        let bad = PushConfig::from_values(Some("bogus-mode"), None, None);
        assert!(!bad.enabled);

        // SEC-A2-02: lỗi đẩy chứa token thô phải bị redact trước khi ghi WARN.
        rt.block_on(async {
            let s = state();
            let limiter = Arc::new(PushAttemptLimiter::new());
            let cfg = PushConfig {
                enabled: true,
                quiet: (0, 0),
                per_hour: 6,
            };
            let target = PushTarget::from_values(Some(secret_token), Some("42"));
            let (_id, join) = record_with_transport(
                &s,
                "sec_log",
                ReportLevel::Urgent,
                "Kiểm che token trong log lỗi",
                "",
                "test",
                cfg,
                target,
                limiter,
                move |_t, _text| {
                    Box::pin(async move {
                        Err(format!(
                            "proxy failure for token={secret_token} url=https://api.telegram.org/bot{secret_token}/sendMessage"
                        ))
                    })
                },
            )
            .await
            .unwrap();
            if let Some(h) = join {
                h.await.unwrap();
            }
        });
    });

    let captured = String::from_utf8_lossy(&buf.0.lock().unwrap()).into_owned();
    assert!(
        captured.contains("bogus-mode"),
        "SEC-A2-01: phải ghi warn nêu giá trị không hợp lệ: {captured}"
    );
    assert!(
        !captured.contains("LIVA_REPORT_PUSH='false'")
            && !captured.contains("LIVA_REPORT_PUSH=' off '")
            && !captured.contains("LIVA_REPORT_PUSH='no'"),
        "SEC-A2-01: giá trị tắt hợp lệ không được ghi warn là không hợp lệ: {captured}"
    );
    assert!(
        !captured.contains(secret_token),
        "SEC-A2-02: log WARN tuyệt đối không được chứa token thô: {captured}"
    );
    assert!(
        captured.contains("[REDACTED]"),
        "SEC-A2-02: log WARN lỗi đẩy phải chứa [REDACTED]: {captured}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn k244_title_trong_csdl_duoc_ma_hoa_v2_sau_scrub_va_doc_lai_dung() {
    let s = state();
    let plain_title = "Cảnh báo bộ nhớ cục bộ tiếng Việt";
    let secret_token = "eyJSECRET_K244_BEARER_TOKEN";
    let dirty_title = format!("Lỗi API Bearer {secret_token}");

    let id1 = ghi(
        &s,
        "k244",
        ReportLevel::Important,
        plain_title,
        "chi tiết 1",
    )
    .await;
    let id2 = ghi(&s, "k244", ReportLevel::Urgent, &dirty_title, "chi tiết 2").await;

    // 1. Kiểm tra thẳng trên SQLite: cả hai tiêu đề đều mang vỏ `v2:`, không lộ bản rõ hay token.
    let raw_titles: Vec<(i64, String)> = {
        let conn = s.db.writer.get().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, title FROM lyra_reports ORDER BY id ASC")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(raw_titles.len(), 2);
    for (id, raw) in &raw_titles {
        assert!(
            raw.starts_with("v2:"),
            "K244: cột title ở bản ghi {id} phải được mã hoá kiểu v2:, thực tế: {raw}"
        );
        assert!(
            !raw.contains(plain_title) && !raw.contains(secret_token) && !raw.contains("Lỗi API"),
            "K244: cột title trong SQLite tuyệt đối không được chứa bản rõ: {raw}"
        );
    }

    // 2. Đọc lại qua reports:list phải giải mã đúng (và bản ghi có secret đã bị scrub trước mã hoá).
    let rows = list(&s, json!({})).await;
    assert_eq!(rows.len(), 2);
    let r2 = rows
        .iter()
        .find(|r| r["id"] == id2)
        .expect("có bản ghi id2");
    let r1 = rows
        .iter()
        .find(|r| r["id"] == id1)
        .expect("có bản ghi id1");
    assert_eq!(r1["title"], plain_title);
    assert_eq!(r1["locked"], false);
    assert_eq!(r2["title"], "Lỗi API Bearer [REDACTED]");
    assert_eq!(r2["locked"], false);

    // 3. reports:export_daily_summary (dryRun) giải mã tiêu đề sạch, không rò v2: hay secret.
    let preview = handle_command(
        s.clone(),
        "reports:export_daily_summary",
        json!({ "dryRun": true }),
        None,
        None,
    )
    .await
    .unwrap();
    let md = preview["markdown"].as_str().unwrap();
    assert!(
        md.contains(plain_title),
        "Markdown phải chứa tiêu đề đã giải mã: {md}"
    );
    assert!(
        md.contains("Lỗi API Bearer [REDACTED]"),
        "Markdown phải chứa tiêu đề đã scrub: {md}"
    );
    assert!(
        !md.contains("v2:"),
        "Markdown không được lộ bản mã v2:: {md}"
    );
    assert!(
        !md.contains(secret_token),
        "Markdown không được lộ token thô: {md}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn k244_doc_duoc_dong_title_ban_ro_cu_truoc_ma_hoa() {
    let s = state();
    let legacy_title = "10:30:00 Báo cáo bản rõ cũ trước K244";
    let body_cipher = s.crypto.encrypt("nội dung cũ").unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    s.db.writer_actor
        .execute(move |conn| {
            liva_native_core::db::reports::insert(
                conn,
                now_ms,
                "legacy",
                "important",
                legacy_title,
                Some(&body_cipher),
                "test_legacy",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .unwrap();

    let rows = list(&s, json!({})).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["title"], legacy_title);
    assert_eq!(rows[0]["body"], "nội dung cũ");
    assert_eq!(rows[0]["locked"], false);

    let preview = handle_command(
        s.clone(),
        "reports:export_daily_summary",
        json!({ "dryRun": true }),
        None,
        None,
    )
    .await
    .unwrap();
    let md = preview["markdown"].as_str().unwrap();
    assert!(
        md.contains(legacy_title),
        "export_daily_summary phải đọc được tiêu đề bản rõ cũ: {md}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn k244_title_sai_khoa_hoac_hong_v2_fail_closed_khong_lo_ciphertext() {
    let s = state();
    let other_crypto =
        liva_native_core::crypto::EncryptionEngine::new("11111111111111111111111111111111");
    let secret_title = "Tiêu đề mật chỉ khoá khác mở được";
    let wrong_key_title = other_crypto.encrypt(secret_title).unwrap();
    let wrong_key_body = other_crypto.encrypt("Nội dung mật").unwrap();
    let tampered_title = "v2:tampered:not-valid-base64".to_string();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let wrong_key_title_db = wrong_key_title.clone();
    let tampered_title_db = tampered_title.clone();
    s.db.writer_actor
        .execute(move |conn| {
            liva_native_core::db::reports::insert(
                conn,
                now_ms,
                "secret",
                "urgent",
                &wrong_key_title_db,
                Some(&wrong_key_body),
                "test_wrong_key",
            )
            .map_err(|e| e.to_string())?;
            liva_native_core::db::reports::insert(
                conn,
                now_ms + 1,
                "secret",
                "important",
                &tampered_title_db,
                None,
                "test_tampered",
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .unwrap();

    // 1. reports:list phải fail-closed: locked=true, title là hằng an toàn, body=null, không lộ v2:.
    let rows = list(&s, json!({})).await;
    assert_eq!(rows.len(), 2);
    for row in &rows {
        assert_eq!(
            row["locked"], true,
            "bản ghi sai khoá/hỏng v2: phải báo locked=true"
        );
        assert_eq!(
            row["title"],
            liva_native_core::reports::LOCKED_REPORT_TITLE,
            "tiêu đề sai khoá không được trả bản mã v2:"
        );
        assert!(
            row["body"].is_null(),
            "body của bản ghi bị khoá phải là null"
        );
        let serialized = row.to_string();
        assert!(
            !serialized.contains("v2:")
                && !serialized.contains(&wrong_key_title)
                && !serialized.contains(&tampered_title)
                && !serialized.contains(secret_title),
            "JSON trả về tuyệt đối không được rò ciphertext hoặc bản rõ: {serialized}"
        );
    }

    // 2. reports:export_daily_summary (dryRun) cũng phải fail-closed, không ghi bản mã v2: ra Obsidian.
    let preview = handle_command(
        s.clone(),
        "reports:export_daily_summary",
        json!({ "dryRun": true }),
        None,
        None,
    )
    .await
    .unwrap();
    let md = preview["markdown"].as_str().unwrap();
    assert!(md.contains(liva_native_core::reports::LOCKED_REPORT_TITLE));
    assert!(
        !md.contains("v2:"),
        "export_daily_summary không được rò bản mã v2:: {md}"
    );
    assert!(!md.contains(secret_title));

    // 3. proactive::tick_once gặp báo cáo urgent có title sai khoá phải bỏ qua (fail-closed),
    //    không tạo lời nhắc chứa chuỗi ciphertext `v2:`.
    let mut budget = liva_native_core::proactive::TickBudget::new(10, 10);
    let gate = || liva_native_core::governor::LoadReading {
        fullscreen: false,
        cpu_percent: None,
        cpu_threshold: 80,
        gpu_percent: Some(5),
        gpu_threshold: 80,
        forced: false,
    };
    let refresh = || std::future::ready(());
    let outcome = liva_native_core::proactive::tick_once(
        &s,
        &mut budget,
        now_ms + 5_000,
        &gate,
        &refresh,
        PushConfig::default(),
        &PushTarget::default(),
    )
    .await;
    assert_eq!(
        outcome,
        liva_native_core::proactive::TickOutcome::Ran {
            reminded: 0,
            errors: 0,
        },
        "proactive phải bỏ qua báo cáo urgent có tiêu đề sai khoá, không tạo lời nhắc rò ciphertext"
    );
}
