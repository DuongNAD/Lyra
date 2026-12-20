//! Miền lệnh MCP (Model Context Protocol).
//!
//! Bao gồm:
//! - LIVA làm MCP Server cục bộ (`mcp:list_tools`, `mcp:call_tool`)
//! - LIVA làm MCP Client kết nối tool ngoài (`mcp_client:list_servers`, `mcp_client:list_tools`, `mcp_client:call_tool`)

use crate::{AppState, llm, mcp};
use std::sync::Arc;

const MAX_MCP_NAME_BYTES: usize = 128;
const MAX_MCP_SERVER_BYTES: usize = 128;
const MAX_MCP_ARGUMENTS_BYTES: usize = 256 * 1024;

fn validate_mcp_ident(field: &str, value: &str, max_bytes: usize) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("Trường '{field}' không được rỗng"));
    }
    if value.len() > max_bytes {
        return Err(format!(
            "Trường '{field}' vượt giới hạn kích thước ({max_bytes} byte)"
        ));
    }
    Ok(())
}

fn validate_mcp_arguments(arguments: &serde_json::Value) -> Result<(), String> {
    let encoded = serde_json::to_vec(arguments)
        .map_err(|e| format!("Không tuần tự hoá được 'arguments': {e}"))?;
    if encoded.len() > MAX_MCP_ARGUMENTS_BYTES {
        return Err(format!(
            "'arguments' vượt giới hạn kích thước ({MAX_MCP_ARGUMENTS_BYTES} byte)"
        ));
    }
    Ok(())
}

/// Kiểm tra xem lệnh có thuộc miền MCP hay không.
pub fn owns(command: &str) -> bool {
    matches!(
        command,
        "mcp:list_tools"
            | "mcp:call_tool"
            | "mcp_client:list_servers"
            | "mcp_client:list_tools"
            | "mcp_client:call_tool"
    )
}

/// Xử lý các lệnh thuộc miền MCP.
pub async fn handle(
    state: Arc<AppState>,
    command: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    match command {
        // ── MCP Server cục bộ ──────────────────────────────────────────────
        // `NativeMcpServer` cung cấp các tool thao tác Obsidian Vault.
        // Ranh giới an toàn: mọi thao tác file đi qua `resolve_path`, chặn
        // đường dẫn tuyệt đối và `..`, và ghim mọi thứ dưới `LIVA_VAULT_PATH`.
        "mcp:list_tools" => Ok(serde_json::to_value(state.mcp_server.list_tools())
            .map_err(|e| format!("Failed to serialize tool list: {}", e))?),

        "mcp:call_tool" => {
            let name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or("Missing 'name' (ten tool). Dung mcp:list_tools de xem danh sach.")?
                .to_string();
            validate_mcp_ident("name", &name, MAX_MCP_NAME_BYTES)?;
            // Không có `arguments` thì coi như object rỗng — tool nào cần tham
            // số sẽ tự báo lỗi deserialize với thông tin cụ thể hơn.
            let arguments = payload
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            validate_mcp_arguments(&arguments)?;

            // Hàng rào allowlist — xem `llm::tool_calling::guard_direct_call`.
            // Tới 26/07/2026 nhánh này gọi thẳng `state.mcp_server` không kiểm gì,
            // nên `write_markdown` mở cho bất kỳ client nào nối được vào lớp lệnh
            // (WS 8002 chưa có xác thực). Phát hiện ở tài liệu 02 §C1.1.
            llm::tool_calling::guard_direct_call(llm::tool_calling::NATIVE_SERVER, &name)?;

            let audit_ctx = llm::tool_calling::ToolAuditContext {
                server: llm::tool_calling::NATIVE_SERVER.to_string(),
                name: name.clone(),
                principal: "ipc_mcp_local".to_string(),
                source_event_id: None,
            };
            let req_args = arguments.clone();
            let result = llm::tool_calling::execute_audited_mcp(
                &state.db,
                audit_ctx,
                &arguments,
                state.mcp_server.call_tool(mcp::protocol::CallToolRequest {
                    name,
                    arguments: req_args,
                }),
            )
            .await?;
            serde_json::to_value(result)
                .map_err(|e| format!("Failed to serialize tool result: {}", e))
        }

        // ── MCP Client — chiều gọi RA ngoài (G0) ───────────────────────────
        // Kết nối các server ngoài trong `mcp_config.json`.
        // Registry là singleton phạm vi tiến trình: mỗi client giữ một tiến
        // trình con thật. Xem `mcp::client::global_registry`.
        "mcp_client:list_servers" => Ok(mcp::client::global_registry().list_servers().await),

        "mcp_client:list_tools" => {
            let server = payload
                .get("server")
                .and_then(|v| v.as_str())
                .ok_or("Thiếu 'server'. Dùng mcp_client:list_servers để xem danh sách.")?;
            validate_mcp_ident("server", server, MAX_MCP_SERVER_BYTES)?;
            let tools = mcp::client::global_registry().list_tools(server).await?;
            serde_json::to_value(tools).map_err(|e| format!("Failed to serialize tool list: {}", e))
        }

        "mcp_client:call_tool" => {
            let server = payload
                .get("server")
                .and_then(|v| v.as_str())
                .ok_or("Thiếu 'server'. Dùng mcp_client:list_servers để xem danh sách.")?;
            validate_mcp_ident("server", server, MAX_MCP_SERVER_BYTES)?;
            let name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or("Thiếu 'name' (tên tool). Dùng mcp_client:list_tools để xem danh sách.")?
                .to_string();
            validate_mcp_ident("name", &name, MAX_MCP_NAME_BYTES)?;
            let arguments = payload
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            validate_mcp_arguments(&arguments)?;

            // Hàng rào allowlist. Nhánh này nghiêm trọng hơn `mcp:call_tool`: nó
            // tới được MỌI tool trên MỌI server MCP ngoài trong `mcp_config.json`
            // — tiến trình của người lạ, với đúng quyền chúng có. Mặc định
            // `ExecPolicy` cho tool ngoài là ProposeOnly, nên mặc định là TỪ CHỐI.
            llm::tool_calling::guard_direct_call(server, &name)?;

            let audit_ctx = llm::tool_calling::ToolAuditContext {
                server: server.to_string(),
                name: name.clone(),
                principal: "ipc_mcp_client".to_string(),
                source_event_id: None,
            };
            let req_args = arguments.clone();
            let result = llm::tool_calling::execute_audited_mcp(
                &state.db,
                audit_ctx,
                &arguments,
                mcp::client::global_registry().call_tool(
                    server,
                    mcp::protocol::CallToolRequest {
                        name,
                        arguments: req_args,
                    },
                ),
            )
            .await?;
            serde_json::to_value(result)
                .map_err(|e| format!("Failed to serialize tool result: {}", e))
        }

        _ => Err(format!("Command '{command}' does not belong to MCP domain")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn test_state() -> Arc<AppState> {
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            16,
            16,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new("nonexistent")),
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
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[tokio::test]
    async fn ld02_14_mcp_call_tool_rejects_oversized_name_and_arguments() {
        let state = test_state();
        let err_name = handle(
            state.clone(),
            "mcp:call_tool",
            json!({ "name": "n".repeat(200), "arguments": {} }),
        )
        .await
        .expect_err("LD02-14: tên tool quá dài phải bị chặn trước khi gọi allowlist/MCP");
        assert!(
            err_name.contains("giới hạn") || err_name.contains("quá dài"),
            "LD02-14: lỗi phải nêu trần độ dài name, nhận: {err_name}"
        );

        let err_args = handle(
            state,
            "mcp:call_tool",
            json!({ "name": "read_markdown", "arguments": { "path": "x".repeat(300_000) } }),
        )
        .await
        .expect_err("LD02-14: arguments quá lớn phải bị chặn");
        assert!(
            err_args.contains("arguments")
                && (err_args.contains("giới hạn") || err_args.contains("quá lớn")),
            "LD02-14: lỗi phải nêu trần kích thước arguments, nhận: {err_args}"
        );
    }
}
