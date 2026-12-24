//! Miền tích hợp ngoài — Telegram và nhà thông minh.
//!
//! Tách khỏi `handle_command` 26/07/2026 (B1 bước 7). Bốn nhánh, miền nhỏ nhất —
//! nhưng cũng là miền duy nhất **đi ra khỏi máy**.
//!
//! ## Một chỗ đáng nhìn kỹ khi đọc miền này
//!
//! `telegram:send_text` là **fire-and-forget**: nó `tokio::spawn` lời gọi HTTP
//! rồi trả `{"success": true}` NGAY, không chờ kết quả. Nghĩa là "success" ở
//! đây chỉ có nghĩa *"đã nhận lệnh và token có tồn tại"*, không có nghĩa
//! *"Telegram đã nhận tin"*.
//!
//! Đó là hành vi cũ, giữ nguyên trong bước dời này. Nhưng nó đáng ghi ra vì
//! `tests/verify_commands.rs` từng assert `{"success": true}` cho lệnh này và
//! coi đó là bằng chứng gửi được — một assertion vô nghĩa, và tệ hơn: nó khiến
//! `cargo test` trong CI phát sinh một request mạng THẬT ra `api.telegram.org`
//! (lỗi bị nuốt vì fire-and-forget). Xem `docs/99-luu-tru/ban-ve-va-khao-sat-2026-07/04-kiem-thu-va-ci.md`.

use crate::{AppState, integrations};
use serde_json::{Value, json};
use std::sync::Arc;

const OWNED: &[&str] = &[
    "telegram:send_text",
    "integration:smart_home_control",
    "integrations:list",
    "weather:current",
];
const MAX_TELEGRAM_TEXT_BYTES: usize = 16_384;

/// Lệnh này có thuộc miền tích hợp ngoài không.
///
/// Bốn tiền tố khác nhau cho bốn lệnh (`weather:`, `telegram:`, `integration:`,
/// `integrations:` — hai cái cuối chỉ khác một chữ `s`), nên `strip_prefix` vừa
/// không gom được vừa dễ gõ nhầm. Danh sách tường minh là cách duy nhất đọc ra
/// được rằng `integration:` và `integrations:` là HAI tiền tố có thật, không
/// phải một lỗi chính tả.
pub fn owns(command: &str) -> bool {
    OWNED.contains(&command)
}

pub async fn handle(state: Arc<AppState>, command: &str, payload: Value) -> Result<Value, String> {
    match command {
        "telegram:send_text" => send_text(payload),
        "integration:smart_home_control" => {
            let audit_ctx = crate::llm::tool_calling::ToolAuditContext {
                server: crate::llm::tool_calling::NATIVE_SERVER.to_string(),
                name: "control_smarthome".to_string(),
                principal: "ipc_smart_home".to_string(),
                source_event_id: None,
            };
            let payload_exec = payload.clone();
            let result = crate::llm::tool_calling::execute_audited_text(
                &state.db,
                audit_ctx,
                &payload,
                async move { integrations::smart_home::execute(payload_exec) },
            )
            .await?;
            Ok(json!({ "result": result }))
        }
        "integrations:list" => Ok(json!([integrations::smart_home::get_metadata()])),
        "weather:current" => {
            let refresh = payload.get("refresh").and_then(Value::as_bool) == Some(true);
            Ok(integrations::weather::current_for_ground(refresh).await)
        }
        _ => Err(format!("Unknown command: {command}")),
    }
}

/// Gửi tin Telegram. **Fire-and-forget** — yêu cầu xác nhận tường minh (`confirmed: true`), xem ghi chú đầu module.
fn send_text(payload: Value) -> Result<Value, String> {
    let chat_id_str = payload["chatId"]
        .as_str()
        .ok_or("Missing chatId")?
        .to_string();
    let text = payload["text"].as_str().ok_or("Missing text")?.to_string();

    let chat_id = chat_id_str
        .parse::<i64>()
        .map_err(|e| format!("Invalid chatId: {}", e))?;

    if payload.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(
            "telegram:send_text requires explicit confirmation (confirmed: true); \
             prefer message:draft + message:confirm"
                .to_string(),
        );
    }

    if text.trim().is_empty() {
        return Err("'text' không được rỗng".to_string());
    }
    if text.len() > MAX_TELEGRAM_TEXT_BYTES {
        return Err(format!(
            "'text' vượt giới hạn kích thước ({MAX_TELEGRAM_TEXT_BYTES} byte)"
        ));
    }

    let token = crate::telegram::read_bot_token_from_env().ok_or("Bot token missing")?;
    let bot = teloxide::prelude::Bot::new(token.as_str());
    tokio::spawn(async move {
        use teloxide::prelude::Requester;
        // Fire-and-forget là **có chủ đích** (xem ghi chú đầu module): lệnh trả
        // `success` ngay, nghĩa là "đã nhận lệnh", không phải "Telegram đã nhận tin".
        // Nhưng "không chờ kết quả" khác với "vứt kết quả": token hết hạn, mất mạng,
        // chat_id sai hay bị rate-limit trước đây đều biến mất không dấu vết, nên khi
        // tin không tới thì không có gì để lần. Ghi log (đã xoá token nếu có) rồi vẫn đi tiếp.
        if let Err(error) = bot
            .send_message(teloxide::prelude::ChatId(chat_id), text)
            .await
        {
            let safe_err =
                crate::telegram::redact_bot_token(&error.to_string(), Some(token.as_str()));
            tracing::warn!("telegram:send_text tới chat {chat_id} thất bại: {safe_err}");
        }
    });

    Ok(json!({ "success": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owns_dung_bon_lenh_va_phan_biet_hai_tien_to_gan_giong() {
        assert_eq!(OWNED.len(), 4);
        for name in OWNED {
            assert!(owns(name));
        }
        // `integration:` (số ít) và `integrations:` (số nhiều) là HAI tiền tố
        // có thật; đổi chỗ chúng là lệnh không tồn tại.
        assert!(owns("integration:smart_home_control"));
        assert!(owns("integrations:list"));
        assert!(!owns("integrations:smart_home_control"));
        assert!(!owns("integration:list"));
    }

    /// Thiếu tham số phải trả `Err` gọn, không panic — lệnh này nhận payload từ
    /// WebSocket, tức là dữ liệu không tin cậy.
    #[test]
    fn send_text_thieu_tham_so_tra_err_khong_panic() {
        assert!(send_text(json!({})).is_err());
        assert!(send_text(json!({ "chatId": "123" })).is_err());
        // chatId không phải số → Err có nêu lý do
        let err = send_text(json!({ "chatId": "abc", "text": "hi" })).unwrap_err();
        assert!(
            err.contains("chatId"),
            "thông điệp phải nêu trường sai: {err}"
        );
    }

    #[test]
    fn send_text_rejects_missing_or_false_or_non_bool_confirmation() {
        for payload in [
            json!({ "chatId": "1234567", "text": "hello" }),
            json!({ "chatId": "1234567", "text": "hello", "confirmed": false }),
            json!({ "chatId": "1234567", "text": "hello", "confirmed": "true" }),
        ] {
            let err = send_text(payload).expect_err("unconfirmed send_text must fail");
            assert!(
                err.contains("confirmation"),
                "error should explain confirmation requirement: {err}"
            );
        }
    }

    #[test]
    fn ld02_11_send_text_rejects_oversized_text() {
        let err = send_text(json!({
            "chatId": "1234567",
            "text": "a".repeat(20_000),
            "confirmed": true
        }))
        .expect_err("LD02-11: text vượt trần phải bị từ chối");
        assert!(
            err.contains("text") || err.contains("giới hạn"),
            "LD02-11: lỗi phải nêu giới hạn text, nhận: {err}"
        );
    }
}
