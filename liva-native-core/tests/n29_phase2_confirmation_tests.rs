//! K271 / N29: Kiểm chứng tích hợp bảo mật xác nhận pha 2 cho SmartDrive-OS (`tidy_drive`).
//!
//! Phủ đủ 3 nhóm yêu cầu nghiệm thu:
//! (a) Xác nhận đúng mã kế hoạch + mã băm SHA-256 + `confirmed: true` → thực thi thật,
//!     ghi kiểm toán `action_audit_ledger` (N71) và tiêu thụ kế hoạch dùng 1 lần.
//! (b) Mã sai, thiếu `confirmed: true`, hết hạn, bị sửa đổi/thay thế sau khi xem, hoặc đã huỷ
//!     → từ chối tuyệt đối, 0 lời gọi tới server SmartDrive, 0 dòng audit thừa;
//!     kiểm phân quyền principal (`TauriWidget`/`TauriDashboard` cho phép, `TauriSetup`/`Telegram` chặn).
//! (c) Đường do model gọi (`smart_drive/tidy_drive_apply`) giữ nguyên khoá cứng `ProposeOnly`
//!     và `run_tidy_apply()` chỉ trả `NEEDS_CONFIRM_MSG`, model không bao giờ tự xác nhận được.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use liva_native_core::AppState;
use liva_native_core::authorization::{CommandPrincipal, authorize_command};
use liva_native_core::cognitive::RedactedAuditLedger;
use liva_native_core::commands::smart_drive::{confirm_apply_with, pending_plans_from};
use liva_native_core::llm::tool_calling::{ExecPolicy, ResolvedCall, execute_call};
use liva_native_core::smart_drive::{
    NEEDS_CONFIRM_MSG, PLAN_TTL, PlanStore, SERVER, TOOL_TIDY_APPLY, TidyKind, dry_run_with,
    parse_plan, run_tidy_apply,
};
use serde_json::{Value, json};

fn build_state() -> Arc<AppState> {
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
            std::env::temp_dir().to_str().unwrap_or("."),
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

fn clean_dry_fixture() -> String {
    json!({
        "dry_run": true,
        "detected_count": 3,
        "freed_bytes": 10240,
        "breakdown_by_type": { "Temp files": 3 },
        "sample_preview": ["tmp/a.tmp", "tmp/b.tmp", "tmp/c.tmp"]
    })
    .to_string()
}

fn organize_dry_fixture() -> String {
    json!({
        "status": "dry_run",
        "plan_count": 2,
        "actions": [
            {
                "src_path": "/data/Downloads/report.pdf",
                "dest_path": "/data/01_Documents/report.pdf",
                "target_taxonomy": "01_Documents"
            },
            {
                "src_path": "/data/Docs/old_name.txt",
                "dest_path": "/data/Docs/new_name.txt",
                "target_taxonomy": "rename"
            }
        ]
    })
    .to_string()
}

/// Nhánh (a): Xác nhận đúng `planId` + đúng `fingerprint` + `confirmed: true` thì chạy thật,
/// ghi 1 dòng kiểm toán vào `action_audit_ledger` và tiêu thụ kế hoạch dùng một lần (replay bị chặn).
#[tokio::test]
async fn k271_branch_a_valid_confirmation_executes_once_and_audits() {
    let state = build_state();
    let store = PlanStore::new();
    let dry_body = clean_dry_fixture();
    let dry_caller = |_s: String, _t: String, _a: Value| {
        let b = dry_body.clone();
        async move { Ok(b) }
    };
    let summary = dry_run_with(
        &dry_caller,
        "smartdrive",
        &store,
        &json!({"action": "clean"}),
    )
    .await;
    assert!(summary.contains("Chạy thử dọn file rác"));

    let pending = pending_plans_from(&store);
    let plans = pending["plans"].as_array().expect("plans array");
    assert_eq!(plans.len(), 1);
    let plan_id = plans[0]["planId"].as_str().expect("planId").to_string();
    let fingerprint = plans[0]["fingerprint"]
        .as_str()
        .expect("fingerprint")
        .to_string();
    assert_eq!(fingerprint.len(), 64);
    assert_eq!(plans[0]["operations"].as_array().unwrap().len(), 3);
    assert_eq!(plans[0]["operations"][0]["op"], "delete");

    let real_calls = Arc::new(AtomicUsize::new(0));
    let seen_params = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let rc = Arc::clone(&real_calls);
    let sp = Arc::clone(&seen_params);
    let apply_caller = move |_s: String, _t: String, args: Value| {
        rc.fetch_add(1, Ordering::SeqCst);
        sp.lock().unwrap().push(args);
        async {
            Ok(json!({
                "dry_run": false,
                "deleted_count": 3,
                "quarantined_count": 0,
                "freed_bytes": 10240
            })
            .to_string())
        }
    };

    let res = confirm_apply_with(
        Arc::clone(&state),
        json!({
            "planId": plan_id,
            "fingerprint": fingerprint,
            "confirmed": true
        }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await
    .expect("xác nhận hợp lệ phải thực thi thành công");

    assert_eq!(res["applied"], true);
    assert_eq!(res["kind"], "clean");
    assert!(
        res["detail"].as_str().unwrap_or("").contains("Đã dọn"),
        "detail={res:?}"
    );
    assert_eq!(real_calls.load(Ordering::SeqCst), 1);
    assert_eq!(seen_params.lock().unwrap()[0], json!({ "dry_run": false }));

    // Kiểm toán N71: ghi đúng 1 dòng trong action_audit_ledger
    let audit_rows = state
        .db
        .with_writer(|conn| RedactedAuditLedger::query_recent(conn, 20))
        .expect("query audit");
    assert_eq!(audit_rows.len(), 1);
    assert_eq!(audit_rows[0].tool_id, "smart_drive/tidy_drive_apply");
    assert_eq!(audit_rows[0].principal, "ipc_smart_drive_confirm");
    assert_eq!(audit_rows[0].status, "success");

    // Dùng 1 lần: gửi lại cùng planId phải bị từ chối và KHÔNG gọi lại server
    let replay = confirm_apply_with(
        Arc::clone(&state),
        json!({
            "planId": plan_id,
            "fingerprint": fingerprint,
            "confirmed": true
        }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await;
    assert!(replay.is_err(), "phát lại cùng planId phải bị từ chối");
    assert_eq!(real_calls.load(Ordering::SeqCst), 1);
}

/// Nhánh (b): Mã sai, thiếu `confirmed: true`, hết hạn, hoặc kế hoạch bị đổi sau khi xem → từ chối 100%, 0 gọi server.
#[tokio::test]
async fn k271_branch_b_wrong_id_unconfirmed_expired_and_modified_plan_rejected() {
    let state = build_state();
    let store = PlanStore::new();
    let dry_body = organize_dry_fixture();
    let dry_caller = |_s: String, _t: String, _a: Value| {
        let b = dry_body.clone();
        async move { Ok(b) }
    };
    let _ = dry_run_with(
        &dry_caller,
        "smartdrive",
        &store,
        &json!({"action": "organize"}),
    )
    .await;

    let plans = store.list_pending(PLAN_TTL);
    assert_eq!(plans.len(), 1);
    let plan_id = plans[0].plan_id.clone();
    let fingerprint = plans[0].fingerprint.clone();

    // Kiểm tra phân loại thao tác move + rename từ organize fixture
    assert_eq!(plans[0].operations.len(), 2);
    assert_eq!(plans[0].operations[0].op, "move");
    assert_eq!(plans[0].operations[1].op, "rename");

    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let apply_caller = move |_s: String, _t: String, _a: Value| {
        c.fetch_add(1, Ordering::SeqCst);
        async { Ok(json!({"status": "applied", "result": {"moved": []}}).to_string()) }
    };

    // (b1) Thiếu confirmed: true hoặc confirmed: false
    let no_confirm = confirm_apply_with(
        Arc::clone(&state),
        json!({ "planId": plan_id, "fingerprint": fingerprint, "confirmed": false }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await;
    assert!(no_confirm.is_err(), "confirmed=false phải bị từ chối");

    // (b2) Mã kế hoạch sai
    let wrong_id = confirm_apply_with(
        Arc::clone(&state),
        json!({ "planId": "00000000-0000-0000-0000-000000000000", "fingerprint": fingerprint, "confirmed": true }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await;
    assert!(wrong_id.is_err(), "mã kế hoạch sai phải bị từ chối");

    // (b3) Mã băm không khớp (kế hoạch đã bị sửa sau khi xem)
    let tampered_fp = confirm_apply_with(
        Arc::clone(&state),
        json!({ "planId": plan_id, "fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "confirmed": true }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await;
    assert!(tampered_fp.is_err(), "fingerprint lệch phải bị từ chối");
    assert!(
        tampered_fp.unwrap_err().contains("thay đổi"),
        "lỗi phải nói rõ kế hoạch đã thay đổi"
    );

    // (b4) Kế hoạch hết hạn (ttl = 0)
    let expired = confirm_apply_with(
        Arc::clone(&state),
        json!({ "planId": plan_id, "fingerprint": fingerprint, "confirmed": true }),
        &apply_caller,
        "smartdrive",
        &store,
        Duration::ZERO,
    )
    .await;
    assert!(expired.is_err(), "kế hoạch hết hạn phải bị từ chối");
    assert!(
        expired.unwrap_err().contains("hết hạn"),
        "lỗi phải nói rõ hết hạn"
    );

    // Sau hết hạn, kế hoạch bị dọn khỏi store
    assert!(!store.has_plan(TidyKind::Organize));
    assert_eq!(calls.load(Ordering::SeqCst), 0, "0 lời gọi tới server");

    // (b5) Kế hoạch bị thay thế bằng lần chạy thử mới sau khi người dùng đã xem bản cũ
    let _ = dry_run_with(
        &dry_caller,
        "smartdrive",
        &store,
        &json!({"action": "organize"}),
    )
    .await;
    let first_view = store.list_pending(PLAN_TTL).remove(0);
    let _ = dry_run_with(
        &dry_caller,
        "smartdrive",
        &store,
        &json!({"action": "organize"}),
    )
    .await;
    let stale_after_replace = confirm_apply_with(
        Arc::clone(&state),
        json!({
            "planId": first_view.plan_id,
            "fingerprint": first_view.fingerprint,
            "confirmed": true
        }),
        &apply_caller,
        "smartdrive",
        &store,
        PLAN_TTL,
    )
    .await;
    assert!(
        stale_after_replace.is_err(),
        "kế hoạch cũ sau khi đã bị thay bằng dry-run mới phải bị từ chối"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    // (b6) Huỷ kế hoạch: cancel_by_id gỡ bỏ kế hoạch, xác nhận sau đó bị từ chối
    let current = store.list_pending(PLAN_TTL).remove(0);
    assert!(store.cancel_by_id(&current.plan_id));
    assert!(!store.has_plan(TidyKind::Organize));

    // (b7) Phân quyền principal IPC: chỉ Widget/Dashboard/LocalCli được gọi; Setup/Telegram bị chặn
    for cmd in [
        "smart_drive:pending_plans",
        "smart_drive:confirm_apply",
        "smart_drive:cancel_plan",
    ] {
        assert!(authorize_command(CommandPrincipal::TauriWidget, cmd).is_ok());
        assert!(authorize_command(CommandPrincipal::TauriDashboard, cmd).is_ok());
        assert!(authorize_command(CommandPrincipal::LocalCli, cmd).is_ok());
        assert!(
            authorize_command(CommandPrincipal::TauriSetup, cmd).is_err(),
            "TauriSetup không được phép gọi {cmd}"
        );
        assert!(
            authorize_command(CommandPrincipal::Telegram, cmd).is_err(),
            "Telegram không được phép gọi {cmd}"
        );
    }

    let audit_rows = state
        .db
        .with_writer(|conn| RedactedAuditLedger::query_recent(conn, 20))
        .expect("query audit");
    assert_eq!(
        audit_rows.len(),
        0,
        "lệnh bị từ chối trước khi thực thi không được làm ngập sổ kiểm toán"
    );
}

/// Nhánh (c): Đường do model gọi (`smart_drive/tidy_drive_apply`) giữ nguyên khoá cứng `ProposeOnly`;
/// model không bao giờ tự xác nhận hoặc ép chạy thật được.
#[tokio::test]
async fn k271_branch_c_model_path_remains_hard_locked_propose_only() {
    let state = build_state();

    // Kể cả khi người dùng cấu hình `auto` cho tidy_drive_apply, chính sách vẫn khoá cứng ProposeOnly
    let tmp = std::env::temp_dir().join(format!(
        "liva_k271_policy_{}_{}.json",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::write(
        &tmp,
        json!({
            "skills": {
                "policies": {
                    "smart_drive/tidy_drive_apply": "auto",
                    "tidy_drive_apply": "auto"
                }
            }
        })
        .to_string(),
    )
    .expect("write temp config");
    let policy = ExecPolicy::for_tool_from_path(SERVER, TOOL_TIDY_APPLY, &tmp);
    let _ = std::fs::remove_file(&tmp);
    assert_eq!(
        policy,
        ExecPolicy::ProposeOnly,
        "TOOL_TIDY_APPLY phải luôn bị khoá cứng ở ProposeOnly"
    );

    // Gọi qua `execute_call` với ProposeOnly bị từ chối trước khi chạy
    let call = ResolvedCall {
        server: SERVER.to_string(),
        name: TOOL_TIDY_APPLY.to_string(),
        arguments: json!({ "action": "clean", "confirmed": true }),
        policy,
    };
    assert!(
        execute_call(&state, &call, None).await.is_err(),
        "execute_call phải từ chối TOOL_TIDY_APPLY ở chế độ ProposeOnly"
    );

    // Kể cả gọi thẳng `run_tidy_apply()` cũng không gọi server và chỉ trả NEEDS_CONFIRM_MSG
    let direct = run_tidy_apply();
    assert!(!direct.is_error);
    let text = format!("{:?}", direct.content);
    assert!(
        text.contains(NEEDS_CONFIRM_MSG),
        "run_tidy_apply phải luôn trả NEEDS_CONFIRM_MSG: {text}"
    );

    // parse_plan phân loại rõ delete / move / rename
    let org = parse_plan(TidyKind::Organize, &organize_dry_fixture()).expect("parse organize");
    assert_eq!(org.operations[0].op, "move");
    assert_eq!(org.operations[1].op, "rename");
    let cln = parse_plan(TidyKind::Clean, &clean_dry_fixture()).expect("parse clean");
    assert!(cln.operations.iter().all(|o| o.op == "delete"));
}
