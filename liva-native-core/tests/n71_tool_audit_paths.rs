//! K263 / N71: Kiểm chứng tích hợp toàn bộ đường thực thi công cụ thật trong lõi
//! đều ghi đúng 1 dòng đã che bí mật vào `action_audit_ledger` qua điểm nghẽn chung
//! (`llm::tool_calling::execute_audited_mcp` / `execute_audited_text` →
//! `RedactedAuditLedger::record_action`), kể cả khi công cụ trả lỗi, đồng thời
//! giữ nguyên 100% chính sách cho/chặn công cụ.

use std::sync::Arc;
use std::time::Duration;

use liva_body_link::{BodyLinkMessage, McpMessage};
use liva_native_core::agent::graph::{ConversationMemoryScope, build_pipeline_graph};
use liva_native_core::agent::state::AgentState;
use liva_native_core::authorization::TurnUntrustedContext;
use liva_native_core::cognitive::{ActionAuditRecord, RedactedAuditLedger};
use liva_native_core::cup::mcp::{BodyLinkMcpClient, CUP_MCP_SERVER_NAME};
use liva_native_core::llm::tool_calling::{
    ExecPolicy, NATIVE_SERVER, ResolvedCall, execute_call, execute_call_with_turn_context,
};
use liva_native_core::mcp::client::global_registry;
use liva_native_core::mcp::protocol::Tool;
use liva_native_core::reports::learning_hub::{LearningHubConfig, refresh_with};
use liva_native_core::reports::{PushConfig, PushTarget};
use liva_native_core::{AppState, handle_command};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const SHORT_SECRET: &str = "sk-test-secret";
const LONG_SECRET: &str = "sk-test-secret-0123456789abcdef";

fn build_test_state(vault_dir: &std::path::Path) -> Arc<AppState> {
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
            vault_dir.to_str().expect("utf8 temp vault path"),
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

fn query_all_audit_rows(state: &AppState) -> Vec<ActionAuditRecord> {
    state
        .db
        .with_writer(|conn| RedactedAuditLedger::query_recent(conn, 100))
        .expect("query_recent action_audit_ledger")
}

fn assert_no_raw_secrets(row: &ActionAuditRecord) {
    assert!(
        !row.redacted_params.contains(SHORT_SECRET),
        "rò bí mật ngắn trong redacted_params: {}",
        row.redacted_params
    );
    assert!(
        !row.redacted_params.contains(LONG_SECRET),
        "rò bí mật dài trong redacted_params: {}",
        row.redacted_params
    );
    if let Some(obs) = &row.redacted_observation {
        assert!(
            !obs.contains(SHORT_SECRET),
            "rò bí mật ngắn trong redacted_observation: {obs}"
        );
        assert!(
            !obs.contains(LONG_SECRET),
            "rò bí mật dài trong redacted_observation: {obs}"
        );
    }
}

fn make_temp_vault(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "liva_n71_{prefix}_{}_{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp vault");
    std::fs::write(
        dir.join("note.md"),
        format!("Nội dung ghi chú mẫu chứa khoá {LONG_SECRET}"),
    )
    .expect("write note.md");
    dir
}

struct CupDynamicCleanupGuard {
    session_id: u64,
}

impl Drop for CupDynamicCleanupGuard {
    fn drop(&mut self) {
        global_registry().unregister_dynamic(CUP_MCP_SERVER_NAME, self.session_id);
    }
}

/// P1: Agent Graph (`pipeline.rs` nút `mcp_tool_exec`) gọi tool thật qua
/// `execute_call_with_source` phải ghi đúng 1 dòng gắn `turn_id` và che bí mật.
#[tokio::test]
async fn p1_agent_pipeline_mcp_tool_exec_records_redacted_audit() {
    let vault = make_temp_vault("p1");
    let state = build_test_state(&vault);

    let (tx, _rx) = mpsc::channel::<String>(32);
    let active_sid = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let mut graph = build_pipeline_graph(
        Arc::clone(&state),
        ConversationMemoryScope::new("owner", "conv-n71-p1").expect("scope"),
        tx,
        None,
        1,
        active_sid,
    );
    graph.set_entry_point("mcp_tool_exec");

    let mut ag_state = AgentState {
        messages: vec![json!({"role": "user", "content": "tìm ghi chú"})],
        ..Default::default()
    };
    ag_state
        .context
        .insert("turn_id".to_string(), json!("turn-n71-p1"));
    ag_state.context.insert(
        "mcp_call".to_string(),
        json!({
            "server": NATIVE_SERVER,
            "name": "search_vault",
            "arguments": {
                "query": format!("ghi chú {LONG_SECRET}"),
                "secret": SHORT_SECRET
            }
        }),
    );

    // Nút `mcp_tool_exec` chạy xong rồi chuyển sang `chat_completion` (mock LLM chưa nạp model → Err).
    let run_res = graph.run(ag_state).await;
    assert!(
        run_res.is_err(),
        "mock_llm không có model nên chat_completion trả Err sau khi mcp_tool_exec đã chạy"
    );
    let rows = query_all_audit_rows(&state);
    assert_eq!(rows.len(), 1, "P1 phải ghi đúng 1 dòng audit");
    assert_eq!(rows[0].tool_id, "native/search_vault");
    assert_eq!(rows[0].principal, "agent_pipeline");
    assert_eq!(rows[0].policy_decision, "allow");
    assert_eq!(rows[0].status, "success");
    assert_eq!(rows[0].source_event_id.as_deref(), Some("turn-n71-p1"));
    assert_no_raw_secrets(&rows[0]);

    let _ = std::fs::remove_dir_all(&vault);
}

/// P2: Đường thực thi có ngữ cảnh dữ liệu lạ (`execute_call_with_turn_context`, K231)
/// ghi audit cả khi thành công lẫn khi tool báo lỗi, và KHÔNG ghi dòng nào khi chính sách chặn trước khi chạy.
#[tokio::test]
async fn p2_untrusted_turn_execute_call_records_success_error_and_respects_policy_block() {
    let vault = make_temp_vault("p2");
    let state = build_test_state(&vault);
    let turn_ctx = TurnUntrustedContext::clean();

    // (a) Thành công: read_markdown đọc tệp chứa LONG_SECRET + tham số mang SHORT_SECRET
    let ok_call = ResolvedCall {
        server: NATIVE_SERVER.to_string(),
        name: "read_markdown".to_string(),
        arguments: json!({ "path": "note.md", "secret": SHORT_SECRET }),
        policy: ExecPolicy::Auto,
    };
    let ok_res = execute_call_with_turn_context(&state, &ok_call, &turn_ctx, None)
        .await
        .expect("read_markdown must succeed");
    assert!(!ok_res.is_error);

    // (b) Lỗi từ tool (file không tồn tại, trả is_error=true): vẫn phải ghi 1 dòng status=error
    let err_call = ResolvedCall {
        server: NATIVE_SERVER.to_string(),
        name: "read_markdown".to_string(),
        arguments: json!({
            "path": format!("missing_{LONG_SECRET}.md"),
            "secret": SHORT_SECRET
        }),
        policy: ExecPolicy::Auto,
    };
    let err_res = execute_call_with_turn_context(&state, &err_call, &turn_ctx, None)
        .await
        .expect("missing file returns CallToolResult(is_error=true)");
    assert!(err_res.is_error);

    // (c) Chính sách chặn trước khi chạy (write_markdown mặc định ProposeOnly): giữ nguyên từ chối, 0 dòng audit mới
    let blocked_call = ResolvedCall {
        server: NATIVE_SERVER.to_string(),
        name: "write_markdown".to_string(),
        arguments: json!({ "path": "x.md", "content": "hi", "secret": SHORT_SECRET }),
        policy: ExecPolicy::ProposeOnly,
    };
    let blocked = execute_call_with_turn_context(&state, &blocked_call, &turn_ctx, None).await;
    assert!(blocked.is_err(), "chính sách ProposeOnly phải giữ nguyên");

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        2,
        "P2 phải ghi đúng 2 dòng (1 success + 1 error), 0 dòng cho lệnh bị chặn"
    );
    for row in &rows {
        assert_eq!(row.tool_id, "native/read_markdown");
        assert_eq!(row.principal, "agent_pipeline_turn");
        assert_no_raw_secrets(row);
    }
    let statuses: Vec<&str> = rows.iter().map(|r| r.status.as_str()).collect();
    assert!(statuses.contains(&"success"));
    assert!(statuses.contains(&"error"));

    let _ = std::fs::remove_dir_all(&vault);
}

/// P3: Đường IPC trực tiếp `mcp:call_tool` ghi audit cho cả lệnh thành công và lệnh lỗi,
/// đồng thời giữ nguyên `guard_direct_call` cho `write_markdown`.
#[tokio::test]
async fn p3_ipc_mcp_call_tool_records_redacted_audit_success_and_error() {
    // Bài này cần `write_markdown` bị chặn, nên không được chạy lúc bài khác đang mở
    // quyền đó bằng `LIVA_MCP_AUTOEXEC`.
    let _env_guard = crate::common::TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let vault = make_temp_vault("p3");
    let state = build_test_state(&vault);

    // Thành công
    let ok = handle_command(
        Arc::clone(&state),
        "mcp:call_tool",
        json!({
            "name": "search_vault",
            "arguments": { "query": LONG_SECRET, "secret": SHORT_SECRET }
        }),
        None,
        None,
    )
    .await;
    assert!(
        ok.is_ok(),
        "mcp:call_tool search_vault phải thành công: {ok:?}"
    );

    // Lỗi đường dẫn thoát vault (Err từ NativeMcpServer::call_tool)
    let err = handle_command(
        Arc::clone(&state),
        "mcp:call_tool",
        json!({
            "name": "read_markdown",
            "arguments": { "path": format!("../{LONG_SECRET}.md"), "secret": SHORT_SECRET }
        }),
        None,
        None,
    )
    .await;
    assert!(err.is_err(), "đường dẫn thoát vault phải trả Err");

    // Bị chặn chính sách trước khi chạy (write_markdown)
    let blocked = handle_command(
        Arc::clone(&state),
        "mcp:call_tool",
        json!({
            "name": "write_markdown",
            "arguments": { "path": "blocked.md", "content": "x" }
        }),
        None,
        None,
    )
    .await;
    assert!(
        blocked.is_err(),
        "write_markdown vẫn bị guard_direct_call chặn"
    );

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        2,
        "P3 phải ghi đúng 2 dòng (1 success + 1 error)"
    );
    assert!(rows.iter().all(|r| r.principal == "ipc_mcp_local"));
    assert!(
        rows.iter()
            .any(|r| r.tool_id == "native/search_vault" && r.status == "success")
    );
    assert!(
        rows.iter()
            .any(|r| r.tool_id == "native/read_markdown" && r.status == "error")
    );
    for row in &rows {
        assert_no_raw_secrets(row);
    }

    let _ = std::fs::remove_dir_all(&vault);
}

/// P4 & P5: Đường IPC `mcp_client:call_tool` và đường `cup/mcp.rs` (`BodyLinkMcpClient` thật
/// qua kênh `mpsc` trong RAM) ghi đúng 1 dòng đã che bí mật cho cả thành công và lỗi.
#[tokio::test]
async fn p4_and_p5_ipc_mcp_client_and_cup_body_link_record_redacted_audit() {
    let _env_guard = crate::common::TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let vault = make_temp_vault("p4p5");
    let state = build_test_state(&vault);

    let (out_tx, mut out_rx) = mpsc::channel::<BodyLinkMessage>(16);
    let cup_client = Arc::new(BodyLinkMcpClient::new(
        "cup-test-n71".to_string(),
        out_tx,
        Duration::from_secs(2),
    ));
    let cup_client_responder = Arc::clone(&cup_client);

    // Bộ trả lời giả phía Cốc trên kênh Body Link thật:
    // - Lần 1 (`cup_set_led`): trả thành công có chứa LONG_SECRET trong observation
    // - Lần 2 (`cup_set_expression`): trả JSON-RPC error có chứa LONG_SECRET
    let responder = tokio::spawn(async move {
        let mut count = 0usize;
        while let Some(msg) = out_rx.recv().await {
            if let BodyLinkMessage::McpMessage(mcp) = msg {
                count += 1;
                let id = mcp.payload.get("id").cloned().unwrap_or(json!("1"));
                let reply_payload = if count == 1 {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("LED ok token={LONG_SECRET}") }],
                            "isError": false
                        }
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": format!("cup hardware fault {LONG_SECRET}")
                        }
                    })
                };
                cup_client_responder
                    .handle_incoming(McpMessage {
                        payload: reply_payload,
                    })
                    .await;
                if count >= 2 {
                    break;
                }
            }
        }
    });

    let session_id = 71_263_u64;
    let cup_tools = vec![
        Tool {
            name: "cup_set_led".to_string(),
            description: "Set cup LED".to_string(),
            input_schema: schemars::schema::RootSchema::default(),
        },
        Tool {
            name: "cup_set_expression".to_string(),
            description: "Set cup expression".to_string(),
            input_schema: schemars::schema::RootSchema::default(),
        },
    ];
    global_registry().register_dynamic(
        CUP_MCP_SERVER_NAME,
        session_id,
        Arc::clone(&cup_client) as Arc<dyn liva_native_core::mcp::client::DynamicMcpClient>,
        cup_tools,
    );
    let _cleanup = CupDynamicCleanupGuard { session_id };

    // P4 + P5 qua IPC `mcp_client:call_tool` (cup_set_led nằm trong CUP_MCP_AUTO_TOOLS)
    let ipc_res = handle_command(
        Arc::clone(&state),
        "mcp_client:call_tool",
        json!({
            "server": CUP_MCP_SERVER_NAME,
            "name": "cup_set_led",
            "arguments": {
                "color": "cyan",
                "secret": SHORT_SECRET,
                "note": LONG_SECRET
            }
        }),
        None,
        None,
    )
    .await;
    assert!(
        ipc_res.is_ok(),
        "mcp_client:call_tool cup_set_led phải thành công: {ipc_res:?}"
    );

    // P1 + P5 qua `execute_call` khi cốc trả JSON-RPC error
    let cup_err_call = ResolvedCall {
        server: CUP_MCP_SERVER_NAME.to_string(),
        name: "cup_set_expression".to_string(),
        arguments: json!({ "expression": "happy", "secret": SHORT_SECRET }),
        policy: ExecPolicy::Auto,
    };
    let err_res = execute_call(&state, &cup_err_call, None).await;
    assert!(err_res.is_err(), "JSON-RPC error từ cốc phải trả Err");

    let _ = responder.await;

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        2,
        "P4+P5 phải ghi đúng 2 dòng audit (1 success + 1 error)"
    );
    assert!(rows.iter().any(|r| r.tool_id == "cup/cup_set_led"
        && r.principal == "ipc_mcp_client"
        && r.status == "success"));
    assert!(rows.iter().any(|r| r.tool_id == "cup/cup_set_expression"
        && r.principal == "agent_pipeline"
        && r.status == "error"));
    for row in &rows {
        assert_no_raw_secrets(row);
    }

    let _ = std::fs::remove_dir_all(&vault);
}

/// P6: Agent Graph nút `tool_exec` (`Intent::SmartHome`) ghi đúng 1 dòng đã che bí mật.
#[tokio::test]
async fn p6_agent_pipeline_smart_home_tool_exec_records_redacted_audit() {
    let vault = make_temp_vault("p6");
    let state = build_test_state(&vault);

    let (tx, _rx) = mpsc::channel::<String>(32);
    let active_sid = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let mut graph = build_pipeline_graph(
        Arc::clone(&state),
        ConversationMemoryScope::new("owner", "conv-n71-p6").expect("scope"),
        tx,
        None,
        1,
        active_sid,
    );
    graph.set_entry_point("tool_exec");

    let mut ag_state = AgentState {
        messages: vec![json!({"role": "user", "content": "bật đèn"})],
        ..Default::default()
    };
    ag_state
        .context
        .insert("turn_id".to_string(), json!("turn-n71-p6"));
    ag_state
        .context
        .insert("device".to_string(), json!("light"));
    ag_state
        .context
        .insert("action".to_string(), json!(format!("on {LONG_SECRET}")));

    let run_res = graph.run(ag_state).await;
    assert!(run_res.is_err());
    let rows = query_all_audit_rows(&state);
    assert_eq!(rows.len(), 1, "P6 phải ghi đúng 1 dòng audit");
    assert_eq!(rows[0].tool_id, "native/control_smarthome");
    assert_eq!(rows[0].principal, "agent_smart_home");
    assert_eq!(rows[0].source_event_id.as_deref(), Some("turn-n71-p6"));
    assert_no_raw_secrets(&rows[0]);

    let _ = std::fs::remove_dir_all(&vault);
}

/// P7: Đường IPC trực tiếp `integration:smart_home_control` ghi audit cả khi thành công lẫn khi lỗi.
#[tokio::test]
async fn p7_ipc_smart_home_control_records_redacted_audit_success_and_error() {
    let vault = make_temp_vault("p7");
    let state = build_test_state(&vault);

    let ok = handle_command(
        Arc::clone(&state),
        "integration:smart_home_control",
        json!({
            "device": "light",
            "action": "on"
        }),
        None,
        None,
    )
    .await;
    assert!(
        ok.is_ok(),
        "smart_home_control hợp lệ phải thành công: {ok:?}"
    );

    // Payload mang secret + device không hợp lệ → smart_home::execute trả Err, vẫn ghi 1 dòng status=error đã che bí mật
    let err = handle_command(
        Arc::clone(&state),
        "integration:smart_home_control",
        json!({
            "device": format!("bad_{LONG_SECRET}"),
            "action": "on",
            "secret": SHORT_SECRET
        }),
        None,
        None,
    )
    .await;
    assert!(err.is_err(), "device không hợp lệ phải trả Err");

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        2,
        "P7 phải ghi đúng 2 dòng audit (1 success + 1 error)"
    );
    assert!(
        rows.iter()
            .all(|r| r.tool_id == "native/control_smarthome" && r.principal == "ipc_smart_home")
    );
    assert!(rows.iter().any(|r| r.status == "success"));
    assert!(rows.iter().any(|r| r.status == "error"));
    for row in &rows {
        assert_no_raw_secrets(row);
    }

    let _ = std::fs::remove_dir_all(&vault);
}

/// P8: Đường nền `learning_hub::refresh_with` ghi đúng 1 dòng audit cho mỗi lần gọi tool
/// (`sirius_deadlines`, `sirius_today`, `vega_due`), cả khi thành công lẫn khi lỗi.
#[tokio::test]
async fn p8_learning_hub_refresh_records_redacted_audit_for_all_calls() {
    let vault = make_temp_vault("p8");
    let state = build_test_state(&vault);

    let cfg = LearningHubConfig::from_values(
        Some(&format!("/hub/{LONG_SECRET}")),
        Some(&format!("/vega/{LONG_SECRET}")),
        None,
        None,
    );
    let caller = |_server: String, tool: String, _args: Value| {
        std::future::ready(match tool.as_str() {
            "sirius_deadlines" => Ok(format!("No deadlines. key={LONG_SECRET}")),
            "sirius_today" => Err(format!("sirius_today failed with {LONG_SECRET}")),
            "vega_due" => Ok("0 cards due.".to_string()),
            other => Err(format!("unexpected tool {other}")),
        })
    };

    let _outcome = refresh_with(
        &state,
        &cfg,
        &caller,
        PushConfig::default(),
        PushTarget::default(),
    )
    .await;

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        3,
        "P8 phải ghi đúng 3 dòng audit (sirius_deadlines + sirius_today + vega_due)"
    );
    assert!(rows.iter().all(|r| r.principal == "learning_hub"));
    assert!(
        rows.iter()
            .any(|r| r.tool_id.ends_with("/sirius_deadlines") && r.status == "success")
    );
    assert!(
        rows.iter()
            .any(|r| r.tool_id.ends_with("/sirius_today") && r.status == "error")
    );
    assert!(
        rows.iter()
            .any(|r| r.tool_id.ends_with("/vega_due") && r.status == "success")
    );
    for row in &rows {
        assert_no_raw_secrets(row);
    }

    let _ = std::fs::remove_dir_all(&vault);
}

/// P9: `smart_drive/*` đi qua `execute_call` ghi đúng 1 dòng audit (không ghi trùng).
#[tokio::test]
async fn p9_smart_drive_via_execute_call_records_single_redacted_row() {
    let vault = make_temp_vault("p9");
    let state = build_test_state(&vault);

    let call = ResolvedCall {
        server: liva_native_core::smart_drive::SERVER.to_string(),
        name: liva_native_core::smart_drive::TOOL_DRIVE_STATUS.to_string(),
        arguments: json!({ "secret": SHORT_SECRET, "hint": LONG_SECRET }),
        policy: ExecPolicy::Auto,
    };
    let res = execute_call(&state, &call, None)
        .await
        .expect("smart_drive/drive_status returns CallToolResult");
    assert!(!res.is_error);

    let rows = query_all_audit_rows(&state);
    assert_eq!(
        rows.len(),
        1,
        "P9 phải ghi đúng 1 dòng audit (không ghi trùng)"
    );
    assert_eq!(rows[0].tool_id, "smart_drive/drive_status");
    assert_eq!(rows[0].principal, "agent_pipeline");
    assert_no_raw_secrets(&rows[0]);

    let _ = std::fs::remove_dir_all(&vault);
}

/// Đo chi phí ghi kiểm toán `action_audit_ledger` (p50, p95) trên SQLite WAL đĩa thật (`K263` mục 3).
#[tokio::test]
async fn p10_audit_write_overhead_p50_p95_on_disk_wal() {
    use liva_native_core::llm::tool_calling::{ToolAuditContext, execute_audited_mcp};
    use liva_native_core::mcp::protocol::CallToolRequest;

    let vault = make_temp_vault("bench");
    let db_path = crate::common::make_unique_temp_db_path("n71_overhead");
    let _db_guard = crate::common::TempDbGuard(db_path.clone());
    let db = liva_native_core::db::DatabasePool::new(&db_path).expect("disk wal db");
    let server =
        liva_native_core::mcp::server::NativeMcpServer::new(vault.to_str().expect("utf8 vault"));

    const N: usize = 100;
    let args = json!({ "path": "note.md", "secret": SHORT_SECRET });

    // Warm-up 5 lượt
    for _ in 0..5 {
        let _ = server
            .call_tool(CallToolRequest {
                name: "read_markdown".to_string(),
                arguments: args.clone(),
            })
            .await;
    }

    let mut base_us = Vec::with_capacity(N);
    for _ in 0..N {
        let t0 = std::time::Instant::now();
        let res = server
            .call_tool(CallToolRequest {
                name: "read_markdown".to_string(),
                arguments: args.clone(),
            })
            .await
            .expect("base read_markdown");
        assert!(!res.is_error);
        base_us.push(t0.elapsed().as_micros() as u64);
    }

    let mut audited_us = Vec::with_capacity(N);
    for i in 0..N {
        let ctx = ToolAuditContext {
            server: NATIVE_SERVER.to_string(),
            name: "read_markdown".to_string(),
            principal: "bench".to_string(),
            source_event_id: Some(format!("bench-{i}")),
        };
        let t0 = std::time::Instant::now();
        let res = execute_audited_mcp(
            &db,
            ctx,
            &args,
            server.call_tool(CallToolRequest {
                name: "read_markdown".to_string(),
                arguments: args.clone(),
            }),
        )
        .await
        .expect("audited read_markdown");
        assert!(!res.is_error);
        audited_us.push(t0.elapsed().as_micros() as u64);
    }

    let mut delta_us: Vec<i64> = audited_us
        .iter()
        .zip(base_us.iter())
        .map(|(&a, &b)| a as i64 - b as i64)
        .collect();
    base_us.sort_unstable();
    audited_us.sort_unstable();
    delta_us.sort_unstable();

    let pct = |sorted: &[u64], p: usize| sorted[(sorted.len() * p / 100).min(sorted.len() - 1)];
    let base_p50 = pct(&base_us, 50);
    let base_p95 = pct(&base_us, 95);
    let aud_p50 = pct(&audited_us, 50);
    let aud_p95 = pct(&audited_us, 95);
    let overhead_p50 = aud_p50.saturating_sub(base_p50);
    let overhead_p95 = aud_p95.saturating_sub(base_p95);

    eprintln!(
        "N71_OVERHEAD_WAL (N={N}): base p50={base_p50}us p95={base_p95}us | audited p50={aud_p50}us p95={aud_p95}us | overhead p50={overhead_p50}us ({:.3}ms) p95={overhead_p95}us ({:.3}ms)",
        overhead_p50 as f64 / 1000.0,
        overhead_p95 as f64 / 1000.0
    );

    let count: i64 = db
        .with_writer(|conn| {
            conn.query_row("SELECT COUNT(*) FROM action_audit_ledger", [], |r| r.get(0))
        })
        .expect("count audit rows");
    assert_eq!(count, N as i64);

    let _ = std::fs::remove_dir_all(&vault);
}
