//! Miền LLM — nạp/đổi model, embedding, health-check, hội thoại, lập kế hoạch.
//!
//! Tách khỏi `handle_command` 26/07/2026 (B1 bước 5). Năm nhánh:
//! `llm:swap_model` · `llm:embed` · `llm:health_check` · `chat:completion` ·
//! `task_plan_chat`.
//!
//! ## Vì sao miền này nhận thêm `tx`/`req_id`
//!
//! Bốn miền tách trước chỉ cần `(state, payload)`. Miền này là miền **DUY NHẤT
//! biết stream**: `chat:completion` và `task_plan_chat` đẩy từng mẩu chữ ra
//! `tx` trong lúc sinh, và `req_id` là thứ client dùng để ghép mẩu về đúng
//! request. Nên chữ ký của nó rộng hơn — và đó là thông tin, không phải phiền
//! toái: nhìn chữ ký là biết miền nào có thể nói dở chừng.
//!
//! ## `task_plan_chat` nằm ở ĐÂY, không ở miền task
//!
//! Tên bắt đầu bằng `task` nhưng nó không đụng bảng `tasks` để ghi — chỉ ĐỌC
//! `title`/`description` của một task rồi gọi LLM một lượt. Trọng tâm là lượt
//! sinh, không phải CRUD. Xem test `owns` ở `commands/task.rs`.

use crate::{
    AppState, agent, authorization::Principal, configured_models_dir,
    handle_chat_completion_for_principal, llm, verify_model_artifact_async,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::mpsc::Sender;

const OWNED: &[&str] = &[
    "llm:swap_model",
    "llm:embed",
    "llm:health_check",
    "llm:context_info",
    "llm:cancel",
    "chat:completion",
    "task_plan_chat",
    "telemetry:summary",
];

/// Lệnh này có thuộc miền LLM không.
///
/// Không dùng `strip_prefix("llm:")` vì miền gom cả `chat:completion` và
/// `task_plan_chat` — chúng cùng đi qua một engine và một `Mutex`, nên tách ra
/// hai miền chỉ tạo thêm chỗ để lệch.
pub fn owns(command: &str) -> bool {
    OWNED.contains(&command)
}

pub async fn handle(
    state: Arc<AppState>,
    command: &str,
    payload: Value,
    tx: Option<Sender<String>>,
    req_id: Option<String>,
) -> Result<Value, String> {
    handle_for_principal(state, command, payload, tx, req_id, Principal::Owner).await
}

pub async fn handle_for_principal(
    state: Arc<AppState>,
    command: &str,
    payload: Value,
    tx: Option<Sender<String>>,
    req_id: Option<String>,
    principal: Principal,
) -> Result<Value, String> {
    match command {
        "llm:swap_model" => swap_model(state, payload).await,
        "llm:embed" => embed(state, payload).await,
        "llm:health_check" => health_check(state).await,
        "llm:context_info" => context_info(state).await,
        "llm:cancel" => cancel(state).await,
        "chat:completion" => {
            let conversation_id = resolve_chat_conversation_id(&payload)?;
            let memory_scope =
                agent::graph::ConversationMemoryScope::new("local", &conversation_id)?;
            handle_chat_completion_for_principal(
                state,
                payload,
                tx,
                req_id,
                memory_scope,
                agent::graph::turn_record::CHAT_ENTRY_PATH,
                principal,
            )
            .await
        }
        "task_plan_chat" => task_plan_chat(state, payload, tx).await,
        "telemetry:summary" => telemetry_summary(state, payload).await,
        _ => Err(format!("Unknown command: {command}")),
    }
}

/// Tách và kiểm tra `conversationId` tuỳ chọn từ payload `chat:completion` (K59 PR 3a).
///
/// - Thiếu trường, `null`, hoặc chuỗi rỗng/khoảng trắng -> giữ mặc định `"default"` để
///   tương thích ngược 100% với mọi client cũ.
/// - Chuỗi không rỗng -> kiểm tra chặt theo allowlist `db::history::validate_conversation_id`.
/// - Kiểu khác chuỗi (số, object, mảng...) -> trả `Err` fail-closed.
pub fn resolve_chat_conversation_id(payload: &Value) -> Result<String, String> {
    match payload.get("conversationId") {
        None | Some(Value::Null) => Ok("default".to_string()),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok("default".to_string());
            }
            crate::db::history::validate_conversation_id(trimmed)
                .map(str::to_string)
                .map_err(|e| format!("Invalid 'conversationId': {e}"))
        }
        Some(_) => Err("Invalid 'conversationId': expected string".to_string()),
    }
}

const MAX_EMBED_BATCH_ITEMS: usize = 128;
const MAX_EMBED_ITEM_BYTES: usize = 32 * 1024;
const MAX_EMBED_TOTAL_BYTES: usize = 512 * 1024;
const MAX_TASK_PLAN_ID_BYTES: usize = 128;
const MAX_TASK_PLAN_MESSAGE_BYTES: usize = 64 * 1024;
/// Trần hợp lý cho `n_ctx` của `llm:swap_model` (1M token, phải vừa `u32` và >= 1 — LD02-04).
const MAX_SWAP_N_CTX: u32 = 1_048_576;

fn parse_optional_sampling_param(
    payload: &Value,
    key: &str,
    default: f32,
    min: f64,
    max: f64,
    exclusive_min: bool,
) -> Result<f32, String> {
    match payload.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => {
            let num = v
                .as_f64()
                .ok_or_else(|| format!("Invalid '{key}': expected finite number"))?;
            let above_min = if exclusive_min { num > min } else { num >= min };
            if !num.is_finite() || !above_min || num > max {
                let bound = if exclusive_min {
                    format!("({min}, {max}]")
                } else {
                    format!("[{min}, {max}]")
                };
                return Err(format!("Invalid '{key}': must be finite in {bound}"));
            }
            Ok(num as f32)
        }
    }
}

async fn swap_model(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let model_path_str = payload["model_path"]
        .as_str()
        .ok_or_else(|| "Missing 'model_path'".to_string())?;
    let n_ctx = match payload.get("n_ctx") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let raw = v
                .as_u64()
                .ok_or_else(|| "Invalid 'n_ctx': expected unsigned integer".to_string())?;
            let parsed_u32 =
                u32::try_from(raw).map_err(|_| format!("Invalid 'n_ctx': {raw} overflows u32"))?;
            if !(1..=MAX_SWAP_N_CTX).contains(&parsed_u32) {
                return Err(format!(
                    "Invalid 'n_ctx': {parsed_u32} must be within 1..={MAX_SWAP_N_CTX}"
                ));
            }
            Some(parsed_u32 as usize)
        }
    };
    let n_gpu_layers = match payload.get("n_gpu_layers") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let raw = v
                .as_u64()
                .ok_or_else(|| "Invalid 'n_gpu_layers': expected unsigned integer".to_string())?;
            let parsed = u32::try_from(raw)
                .map_err(|_| format!("Invalid 'n_gpu_layers': {raw} overflows u32"))?;
            Some(parsed)
        }
    };
    let vocab_only = payload["vocab_only"].as_bool();

    let model_path = std::path::Path::new(model_path_str);
    // C2: chỉ cho nạp .gguf trong thư mục model đã cấu hình — không phải
    // đường dẫn tuỳ ý vào parser C++ của llama.cpp.
    let models_dir = configured_models_dir();
    let model_path = verify_model_artifact_async(models_dir, model_path.to_path_buf()).await?;

    let router = state.llm.require_router()?;
    let mut llm_manager = router.lock().await;
    llm_manager
        .swap_model(&model_path, n_ctx, n_gpu_layers, vocab_only)
        .await?;

    Ok(json!({ "success": true }))
}

async fn embed(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let mot_chuoi = payload["input"].is_string();
    let inputs = if let Some(s) = payload["input"].as_str() {
        if s.len() > MAX_EMBED_ITEM_BYTES {
            return Err(format!(
                "'input' vượt giới hạn kích thước ({MAX_EMBED_ITEM_BYTES} byte)"
            ));
        }
        vec![s.to_string()]
    } else if let Some(arr) = payload["input"].as_array() {
        if arr.len() > MAX_EMBED_BATCH_ITEMS {
            return Err(format!(
                "'input' batch vượt giới hạn tối đa {MAX_EMBED_BATCH_ITEMS} phần tử"
            ));
        }
        let mut list = Vec::with_capacity(arr.len());
        let mut total_bytes: usize = 0;
        for v in arr {
            let s = v
                .as_str()
                .ok_or_else(|| "Invalid string in input list".to_string())?;
            if s.len() > MAX_EMBED_ITEM_BYTES {
                return Err(format!(
                    "Phần tử trong 'input' batch vượt giới hạn kích thước ({MAX_EMBED_ITEM_BYTES} byte)"
                ));
            }
            total_bytes = total_bytes.saturating_add(s.len());
            if total_bytes > MAX_EMBED_TOTAL_BYTES {
                return Err(format!(
                    "Tổng dung lượng 'input' batch vượt giới hạn ({MAX_EMBED_TOTAL_BYTES} byte)"
                ));
            }
            list.push(s.to_string());
        }
        list
    } else {
        return Err("Missing or invalid 'input' parameter".to_string());
    };

    // Decoupled embedding pipeline: computes embeddings via thread-safe ORT
    // without acquiring state.llm lock, preventing contention with chat generation.
    let embeddings = crate::llm::embedding::compute_embeddings(&state, &inputs).await?;

    // Vào là một chuỗi thì ra một vector; vào là mảng thì ra mảng vector.
    if mot_chuoi {
        serde_json::to_value(&embeddings[0]).map_err(|e| e.to_string())
    } else {
        serde_json::to_value(embeddings).map_err(|e| e.to_string())
    }
}

async fn health_check(state: Arc<AppState>) -> Result<Value, String> {
    let is_generating = crate::llm::engine::is_generating();
    // Engine rảnh thì đọc thẳng từ nó: metadata chỉ là ảnh chụp, và chính
    // metadata từng báo "healthy" trong khi chưa model nào được nạp.
    let engine_busy = match state.llm.router().map(|r| r.try_lock()) {
        Some(Ok(llm_manager)) => {
            let loaded = llm_manager.engine.is_some();
            let path = llm_manager.current_model_path.to_string_lossy().to_string();
            crate::llm::engine::update_active_metadata(
                &path,
                loaded,
                llm_manager.n_ctx,
                llm_manager.n_gpu_layers,
            );
            return Ok(json!({
                "status": if is_generating { "busy" } else if loaded { "healthy" } else { "offline" },
                "model_loaded": loaded,
                "model_path": path,
                "n_ctx": llm_manager.n_ctx,
                "n_gpu_layers": llm_manager.n_gpu_layers,
                "is_generating": is_generating
            }));
        }
        // Khoá đang bị giữ bởi một lượt sinh hoặc một lần nạp model.
        Some(Err(_)) => true,
        None => false,
    };
    let meta = crate::llm::engine::get_active_metadata();
    if is_generating || engine_busy {
        return Ok(json!({
            "status": "busy",
            "model_loaded": meta.model_loaded || is_generating,
            "model_path": if !meta.model_path.is_empty() {
                meta.model_path
            } else {
                crate::paths::configured_router_model_path()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default()
            },
            "n_ctx": meta.n_ctx,
            "n_gpu_layers": meta.n_gpu_layers,
            "is_generating": true
        }));
    }

    let loaded = meta.model_loaded;
    let path = meta.model_path.clone();
    Ok(json!({
        "status": if loaded { "healthy" } else { "offline" },
        "model_loaded": loaded,
        "model_path": path,
        "n_ctx": meta.n_ctx,
        "n_gpu_layers": meta.n_gpu_layers,
        "is_generating": false
    }))
}

async fn context_info(state: Arc<AppState>) -> Result<Value, String> {
    let is_generating = crate::llm::engine::is_generating();
    let (n_ctx, n_gpu_layers, model_path, model_loaded) =
        match state.llm.router().and_then(|r| r.try_lock().ok()) {
            Some(llm_manager) => {
                let path = llm_manager.current_model_path.to_string_lossy().to_string();
                let loaded = llm_manager.engine.is_some();
                crate::llm::engine::update_active_metadata(
                    &path,
                    loaded,
                    llm_manager.n_ctx,
                    llm_manager.n_gpu_layers,
                );
                (llm_manager.n_ctx, llm_manager.n_gpu_layers, path, loaded)
            }
            None => {
                // Engine đang bận sinh/nạp: trả ảnh chụp metadata, không chặn.
                let meta = crate::llm::engine::get_active_metadata();
                (
                    meta.n_ctx,
                    meta.n_gpu_layers,
                    if !meta.model_path.is_empty() {
                        meta.model_path
                    } else {
                        crate::paths::configured_router_model_path()
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_default()
                    },
                    meta.model_loaded || is_generating,
                )
            }
        };

    let reserve = llm::engine::RESERVE_FOR_COMPLETION;
    let max_prompt_tokens = n_ctx.saturating_sub(reserve);

    Ok(json!({
        "status": if is_generating { "busy" } else if model_loaded { "ready" } else { "idle" },
        "model_loaded": model_loaded,
        "model_path": model_path,
        "n_ctx": n_ctx,
        "context_size": n_ctx,
        "n_gpu_layers": n_gpu_layers,
        "reserve_for_completion": reserve,
        "max_prompt_tokens": max_prompt_tokens,
        "is_generating": is_generating
    }))
}

async fn cancel(_state: Arc<AppState>) -> Result<Value, String> {
    crate::llm::engine::request_cancel();
    let was_generating = crate::llm::engine::is_generating();
    Ok(json!({
        "success": true,
        "cancelled": true,
        "status": "cancellation_requested",
        "was_generating": was_generating
    }))
}

fn load_task_for_planning(
    conn: &rusqlite::Connection,
    crypto: &crate::crypto::EncryptionEngine,
    task_id: &str,
) -> Result<(String, String), String> {
    let (raw_title, raw_description) = conn
        .query_row(
            "SELECT title, description FROM tasks WHERE id = ?1",
            rusqlite::params![task_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                ))
            },
        )
        .map_err(|e| format!("Failed to query task: {}", e))?;

    let title = crate::commands::timer::decrypt_stored_field(crypto, &raw_title)
        .map_err(|reason| format!("Không thể giải mã tiêu đề tác vụ (fail-closed): {reason}"))?;
    let description = crate::commands::timer::decrypt_stored_field(crypto, &raw_description)
        .map_err(|reason| format!("Không thể giải mã mô tả tác vụ (fail-closed): {reason}"))?;
    Ok((title, description))
}

async fn task_plan_chat(
    state: Arc<AppState>,
    payload: Value,
    tx: Option<Sender<String>>,
) -> Result<Value, String> {
    let task_id = payload["taskId"]
        .as_str()
        .ok_or_else(|| "Missing 'taskId' in payload".to_string())?
        .to_string();
    if task_id.trim().is_empty() || task_id.len() > MAX_TASK_PLAN_ID_BYTES {
        return Err(format!(
            "Invalid 'taskId': phải không rỗng và không vượt giới hạn {MAX_TASK_PLAN_ID_BYTES} byte"
        ));
    }

    let message = payload
        .get("message")
        .or_else(|| payload.get("text"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing 'message' or 'text' in payload".to_string())?
        .to_string();
    if message.len() > MAX_TASK_PLAN_MESSAGE_BYTES {
        return Err(format!(
            "'message' vượt giới hạn kích thước ({MAX_TASK_PLAN_MESSAGE_BYTES} byte)"
        ));
    }

    let temperature = parse_optional_sampling_param(
        &payload,
        "temperature",
        llm::persona::TEMP_DEFAULT,
        0.0,
        2.0,
        false,
    )?;
    let top_p = parse_optional_sampling_param(
        &payload,
        "top_p",
        llm::persona::TOP_P_DEFAULT,
        0.0,
        1.0,
        true,
    )?;

    let state_clone = state.clone();
    let task_id_clone = task_id.clone();
    let (title, description) = tokio::task::spawn_blocking(move || {
        let conn = state_clone
            .db
            .readers
            .get()
            .map_err(|e| format!("Failed to acquire read connection: {}", e))?;

        load_task_for_planning(&conn, &state_clone.crypto, &task_id_clone)
    })
    .await
    .map_err(|e| format!("Blocking task panicked: {}", e))??;

    // Title/description are user-authored: interpolate them as
    // delimited DATA in the user turn (never into the system prompt),
    // with delimiter sequences neutralized.
    let user_content = format!(
        "<user_task_title>{}</user_task_title>\n<user_task_description>{}</user_task_description>\n\n{}",
        llm::persona::sanitize_untrusted(&title),
        llm::persona::sanitize_untrusted(&description),
        message
    );

    let messages = vec![
        llm::ChatMessage {
            role: "system".to_string(),
            content: llm::persona::SYS_TASK_PLANNER.to_string(),
        },
        llm::ChatMessage {
            role: "user".to_string(),
            content: user_content,
        },
    ];

    let stream = payload["stream"].as_bool().unwrap_or(tx.is_some());

    let task_id_clone = task_id.clone();

    #[derive(serde::Serialize)]
    struct TaskStreamChunk<'a> {
        #[serde(rename = "taskId")]
        task_id: &'a str,
        message: &'a str,
        done: bool,
    }

    let router = state.llm.require_router()?;
    let done_tx = if stream { tx.clone() } else { None };
    // Stream từng mẩu từ trong callback sinh token (luồng blocking), như mọi đường
    // sinh khác — không phải đợi xong cả câu rồi gửi một cục.
    let completion_output = tokio::task::spawn_blocking(move || {
        let mut llm_manager = router.blocking_lock();

        if stream {
            let tx_inner =
                tx.ok_or_else(|| "IPC output channel missing for streaming".to_string())?;

            let mut stream_state = llm::engine::CompletionStream::new(&tx_inner);
            let completion =
                llm_manager.generate_budgeted_completion(&messages, temperature, top_p, |piece| {
                    let chunk = TaskStreamChunk {
                        task_id: &task_id_clone,
                        message: piece,
                        done: false,
                    };
                    stream_state.forward(piece, &chunk)
                });
            stream_state.finish(completion)
        } else {
            llm_manager.generate_budgeted_completion(&messages, temperature, top_p, |_| {
                !llm::engine::is_cancel_requested()
            })
        }
    })
    .await
    .map_err(|e| format!("Blocking task panicked: {}", e))??;

    if let Some(tx_inner) = done_tx {
        let done_chunk = TaskStreamChunk {
            task_id: &task_id,
            message: "",
            done: true,
        };
        let _ = crate::llm::nen_sinh_tiep_async(&tx_inner, &done_chunk).await;
    }

    Ok(json!({
        "taskId": task_id,
        "message": completion_output.text,
        "done": true
    }))
}

async fn telemetry_summary(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let since_ts = payload.get("since_ts").and_then(Value::as_i64);
    let summary = state
        .db
        .spawn_reader(move |conn| crate::db::get_telemetry_summary(conn, since_ts))
        .await?;
    serde_json::to_value(&summary)
        .map_err(|e| format!("Failed to serialize telemetry summary: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_test_state() -> Arc<AppState> {
        let pool = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        Arc::new(AppState {
            db: pool,
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new(".")),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                Arc::new(crate::vision::capture::MockScreenCapturer::new(
                    64,
                    64,
                    crate::vision::capture::PixelFormat::Rgba,
                )),
                crate::vision::VisionConfig::default(),
            )),
            embedder: AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[test]
    fn owns_dung_sau_lenh_va_khong_om_lenh_khac() {
        assert_eq!(OWNED.len(), 8);
        for name in OWNED {
            assert!(owns(name));
        }
        // Gom cả các tiền tố khác nhau, nên `strip_prefix("llm:")` sẽ bỏ sót:
        assert!(owns("chat:completion"));
        assert!(owns("task_plan_chat"));
        assert!(owns("telemetry:summary"));
        assert!(owns("llm:context_info"));
        assert!(owns("llm:cancel"));
        // Nhưng không được ôm CRUD của miền task:
        assert!(!owns("get_tasks"));
        assert!(!owns("add_task"));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // khoá test cố ý giữ suốt test để loại nhiễu song song
    async fn test_llm_cancel_sets_atomic_flag() {
        let _lock = llm::engine::CANCEL_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = create_test_state();
        let res = handle(state, "llm:cancel", json!({}), None, None)
            .await
            .expect("cancel handle");
        assert_eq!(res["cancelled"], true);
        assert_eq!(res["status"], "cancellation_requested");
        // Ngữ nghĩa mới: lệnh huỷ chỉ trúng lượt đã có vé; lượt cấp vé trước đó bị huỷ,
        // lượt cấp sau thì không.
        let queued = llm::engine::issue_turn_ticket();
        let _ = handle(create_test_state(), "llm:cancel", json!({}), None, None)
            .await
            .expect("cancel handle");
        assert!(llm::engine::is_ticket_cancelled(queued));
        {
            let _scope = llm::engine::adopt_turn_ticket(queued);
            let _guard = llm::engine::GeneratingGuard::enter();
            assert!(llm::engine::is_cancel_requested());
        }
        let after = llm::engine::issue_turn_ticket();
        assert!(!llm::engine::is_ticket_cancelled(after));
    }

    #[tokio::test]
    async fn test_llm_context_info_non_blocking() {
        let state = create_test_state();
        let res = handle(state, "llm:context_info", json!({}), None, None)
            .await
            .expect("context_info handle");
        assert_eq!(res["status"], "idle");
        assert_eq!(res["is_generating"], false);
        assert!(res["context_size"].as_u64().is_some());
    }

    #[tokio::test]
    async fn test_llm_health_check_non_blocking_when_locked() {
        let state = create_test_state();

        // When lock is free (and no model is loaded into memory yet):
        let res_free = handle(state.clone(), "llm:health_check", json!({}), None, None)
            .await
            .expect("health_check when free");
        assert_eq!(res_free["status"], "offline");

        // When generating guard is entered:
        let guard = llm::engine::GeneratingGuard::enter();
        // health_check must not hang/block; it must return immediately using metadata
        let res_busy = handle(state.clone(), "llm:health_check", json!({}), None, None)
            .await
            .expect("health_check when busy");
        assert_eq!(res_busy["status"], "busy");
        assert_eq!(res_busy["is_generating"], true);
        drop(guard);

        // After releasing, health_check is offline/idle again without blocking
        let res_after = handle(state.clone(), "llm:health_check", json!({}), None, None)
            .await
            .expect("health_check after release");
        assert_eq!(res_after["status"], "offline");
    }

    #[tokio::test]
    async fn test_llm_embed_empty_input() {
        let state = create_test_state();
        let res = handle(state, "llm:embed", json!({"input": []}), None, None)
            .await
            .expect("embed empty");
        assert_eq!(res, json!([]));
    }

    #[tokio::test]
    async fn test_task_plan_chat_decrypts_v2_encrypted_task_and_legacy_plaintext() {
        let state = create_test_state();
        let created = crate::commands::task::handle(
            state.clone(),
            "add_task",
            json!({
                "id": "task_plan_enc_1",
                "title": "Lập kế hoạch khám sức khoẻ",
                "description": "Đặt lịch phòng khám trước thứ sáu"
            }),
        )
        .await
        .expect("add_task encrypted");
        assert_eq!(created["success"], true);

        let conn = state.db.readers.get().expect("reader");
        let (raw_title, raw_desc): (String, String) = conn
            .query_row(
                "SELECT title, description FROM tasks WHERE id = 'task_plan_enc_1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("raw encrypted row");
        assert!(raw_title.starts_with("v2:"), "title phải được mã hoá v2:");
        assert!(
            raw_desc.starts_with("v2:"),
            "description phải được mã hoá v2:"
        );

        let (title, desc) = load_task_for_planning(&conn, &state.crypto, "task_plan_enc_1")
            .expect("load_task_for_planning decrypts v2");
        assert_eq!(title, "Lập kế hoạch khám sức khoẻ");
        assert_eq!(desc, "Đặt lịch phòng khám trước thứ sáu");

        // Tương thích ngược bản rõ cũ chưa mã hoá (kể cả chứa dấu ':') — ghi qua writer pool
        // vì readers pool bật PRAGMA query_only = ON (LD05-05).
        {
            let writer = state.db.writer.get().expect("writer");
            writer
                .execute(
                    "INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
                     VALUES ('task_plan_legacy_1', '10:30:00 họp nhóm', 'Ghi chú bản rõ cũ', 'todo', 'medium', 1000, 1000)",
                    [],
                )
                .expect("insert legacy task");
        }
        let (legacy_title, legacy_desc) =
            load_task_for_planning(&conn, &state.crypto, "task_plan_legacy_1")
                .expect("load_task_for_planning reads legacy plaintext");
        assert_eq!(legacy_title, "10:30:00 họp nhóm");
        assert_eq!(legacy_desc, "Ghi chú bản rõ cũ");
    }

    #[tokio::test]
    async fn test_task_plan_chat_fails_closed_on_corrupt_or_wrong_key_v2() {
        let state = create_test_state();
        let other_crypto = crate::crypto::EncryptionEngine::new("11111111111111111111111111111111");
        let wrong_key_title = other_crypto
            .encrypt("Bí mật khác khoá")
            .expect("encrypt with other key");
        let valid_title = state.crypto.encrypt("Tiêu đề hợp lệ").expect("encrypt");

        {
            let conn = state.db.writer.get().expect("writer");
            conn.execute(
                "INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
                 VALUES ('task_wrong_key', ?1, 'ok', 'todo', 'medium', 1000, 1000)",
                rusqlite::params![wrong_key_title],
            )
            .expect("insert wrong key task");
            conn.execute(
                "INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
                 VALUES ('task_corrupt_desc', ?1, 'v2:not-valid-hex:00', 'todo', 'medium', 1000, 1000)",
                rusqlite::params![valid_title],
            )
            .expect("insert corrupt desc task");
        }

        // task_plan_chat phải fail-closed trước khi đụng router LLM và không rò ciphertext
        let err_title = handle(
            state.clone(),
            "task_plan_chat",
            json!({ "taskId": "task_wrong_key", "message": "Lên kế hoạch giúp tôi" }),
            None,
            None,
        )
        .await
        .expect_err("wrong key title must fail-closed");
        assert!(err_title.contains("fail-closed"), "err={err_title}");
        assert!(
            !err_title.contains("v2:"),
            "không rò ciphertext: {err_title}"
        );

        let err_desc = handle(
            state,
            "task_plan_chat",
            json!({ "taskId": "task_corrupt_desc", "message": "Lên kế hoạch giúp tôi" }),
            None,
            None,
        )
        .await
        .expect_err("corrupt v2 description must fail-closed");
        assert!(err_desc.contains("fail-closed"), "err={err_desc}");
        assert!(!err_desc.contains("v2:"), "không rò ciphertext: {err_desc}");
    }

    #[tokio::test]
    async fn ld02_04_llm_rejects_overflow_swap_oversized_embed_and_invalid_sampling() {
        let state = create_test_state();

        let err_swap = handle(
            state.clone(),
            "llm:swap_model",
            json!({ "model_path": "missing.gguf", "n_gpu_layers": 4_294_967_296u64 }),
            None,
            None,
        )
        .await
        .expect_err("LD02-04: n_gpu_layers tràn u32 phải Err");
        assert!(
            err_swap.contains("n_gpu_layers"),
            "LD02-04: lỗi phải nêu rõ n_gpu_layers tràn u32, nhận: {err_swap}"
        );

        let big_batch: Vec<String> = (0..200).map(|i| format!("item-{i}")).collect();
        let err_embed = handle(
            state.clone(),
            "llm:embed",
            json!({ "input": big_batch }),
            None,
            None,
        )
        .await
        .expect_err("LD02-04: embed batch vượt trần phải Err");
        assert!(
            err_embed.contains("batch") || err_embed.contains("giới hạn"),
            "LD02-04: lỗi phải nêu giới hạn batch, nhận: {err_embed}"
        );

        let err_temp = handle(
            state,
            "task_plan_chat",
            json!({ "taskId": "t1", "message": "hi", "temperature": -0.5 }),
            None,
            None,
        )
        .await
        .expect_err("LD02-04: temperature âm phải bị chặn trước khi truy vấn DB/LLM");
        assert!(
            err_temp.contains("temperature"),
            "LD02-04: lỗi phải nêu temperature không hợp lệ, nhận: {err_temp}"
        );
    }

    #[tokio::test]
    async fn ld02_04_swap_model_rejects_zero_and_u32_overflow_n_ctx_before_artifact_check() {
        let state = create_test_state();

        for bad_n_ctx in [0u64, 4_294_967_296u64, 4_294_971_392u64, 2_000_000u64] {
            let err = handle(
                state.clone(),
                "llm:swap_model",
                json!({ "model_path": "missing.gguf", "n_ctx": bad_n_ctx }),
                None,
                None,
            )
            .await
            .expect_err("LD02-04: n_ctx bằng 0, vượt trần hoặc tràn u32 phải Err trước verify_model_artifact_async");
            assert!(
                err.contains("n_ctx"),
                "LD02-04: lỗi với n_ctx={bad_n_ctx} phải nêu rõ 'n_ctx' trước khi kiểm artifact, nhận: {err}"
            );
        }
    }
}
