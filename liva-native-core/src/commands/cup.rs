//! Trình xử lý miền lệnh IPC `"cup:*"` (`cup:status`, `cup:pair_start`, `cup:pair_cancel`,
//! `cup:unpair`, `cup:reset_trust_store`).
//!
//! Tuyệt đối không ghi payload phản hồi của `cup:pair_start` (`code`, `qrUri`) ra bất kỳ log nào.

use std::sync::Arc;

use serde_json::{Value, json};

use crate::AppState;
use crate::cup;

pub async fn handle(_state: Arc<AppState>, verb: &str, payload: Value) -> Result<Value, String> {
    handle_verb(verb, payload).await
}

/// Xử lý cho miền lệnh `"cup:*"` (tách khỏi `AppState` để dễ kiểm thử).
///
/// Bất biến bảo mật (`QD-BODYLINK-MUTED` #2): tuyệt đối không có lệnh bật/tắt mic của cốc từ lõi.
pub(crate) async fn handle_verb(verb: &str, payload: Value) -> Result<Value, String> {
    match verb {
        "status" => serde_json::to_value(cup::active_status_snapshot())
            .map_err(|e| format!("lỗi tuần tự hoá cup:status: {e}")),
        "pair_start" => {
            let handle = cup::active_handle_or_err()?;
            let host_override = payload.get("host").and_then(Value::as_str);
            let ticket = handle.pair_start(host_override)?;
            Ok(json!({
                "code": ticket.code.as_str(),
                "qrUri": ticket.qr_uri.as_str(),
                "expiresInSecs": ticket.expires_in_secs,
                "serverFingerprint": ticket.server_fingerprint,
                "bindAddr": ticket.bind_addr,
            }))
        }
        "pair_cancel" => {
            let handle = cup::active_handle_or_err()?;
            let was_open = handle.pair_cancel();
            Ok(json!({
                "cancelled": true,
                "wasOpen": was_open,
            }))
        }
        "unpair" => {
            let handle = cup::active_handle_or_err()?;
            let device_id = payload
                .get("deviceId")
                .or_else(|| payload.get("device_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let all = match payload.get("all") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => {
                    return Err("trường all của cup:unpair phải là boolean".to_string());
                }
            };
            if device_id.is_some() && all {
                return Err(
                    "cup:unpair không được truyền đồng thời cả deviceId và all: true".to_string(),
                );
            }
            if device_id.is_none() && !all {
                return Err(
                    "cup:unpair bắt buộc truyền deviceId hoặc all: true để gỡ toàn bộ".to_string(),
                );
            }
            let outcome = handle.unpair_async(device_id).await?;
            Ok(json!({
                "unpaired": !outcome.removed_device_ids.is_empty(),
                "removedDeviceIds": outcome.removed_device_ids,
                "disconnectedActive": outcome.disconnected_active,
            }))
        }
        "reset_trust_store" => {
            let confirmed = payload
                .get("confirm")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !confirmed {
                return Err(
                    "cup:reset_trust_store bắt buộc truyền confirm: true để xác nhận sao lưu và đặt lại dữ liệu ghép đôi"
                        .to_string(),
                );
            }
            let outcome = cup::reset_corrupt_trust_store().await?;
            serde_json::to_value(outcome)
                .map_err(|e| format!("lỗi tuần tự hoá cup:reset_trust_store: {e}"))
        }
        other => Err(format!("Unknown cup command: cup:{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorization::{CommandPrincipal, authorize_command};

    #[tokio::test]
    async fn core_has_no_remote_unmute_or_mic_control_command() {
        for forbidden_verb in [
            "unmute",
            "mute",
            "set_mic_muted",
            "mic_unmute",
            "mic_status",
            "toggle_mute",
        ] {
            let res = handle_verb(forbidden_verb, json!({ "muted": false })).await;
            assert!(
                res.is_err(),
                "lõi tuyệt đối không được phép cung cấp lệnh điều khiển mic cốc: cup:{forbidden_verb}"
            );
            assert!(
                res.unwrap_err().contains("Unknown cup command"),
                "lệnh bị từ chối phải trả Unknown cup command cho cup:{forbidden_verb}"
            );
            let full_cmd = format!("cup:{forbidden_verb}");
            assert!(
                authorize_command(CommandPrincipal::TauriDashboard, &full_cmd).is_err(),
                "bộ phân quyền IPC phải từ chối {full_cmd} từ Dashboard"
            );
        }
    }

    #[tokio::test]
    async fn k193_reset_trust_store_requires_explicit_confirm_and_rejects_other_startup_errors() {
        let addr: std::net::SocketAddr = "127.0.0.1:9443".parse().unwrap();

        // 1. Thiếu confirm: true -> từ chối ngay cả khi đang ở trạng thái TrustStoreCorrupt
        cup::with_scoped_startup_failure_with_kind(
            addr,
            "không giải mã được cup_trust.enc (AuthFailed)".to_string(),
            cup::CupStartupErrorKind::TrustStoreCorrupt,
            async {
                let st = handle_verb("status", json!({})).await.expect("status");
                assert_eq!(st["startupErrorKind"], json!("trust_store_corrupt"));

                let err_missing = handle_verb("reset_trust_store", json!({}))
                    .await
                    .expect_err("thiếu confirm phải bị từ chối");
                assert!(err_missing.contains("confirm: true"), "{err_missing}");

                let err_false = handle_verb("reset_trust_store", json!({ "confirm": false }))
                    .await
                    .expect_err("confirm: false phải bị từ chối");
                assert!(err_false.contains("confirm: true"), "{err_false}");
            },
        )
        .await;

        // 2. Lỗi khởi động không phải TrustStoreCorrupt (ví dụ cổng bận) -> từ chối đặt lại fail-closed
        cup::with_scoped_startup_failure_with_kind(
            addr,
            "Address already in use".to_string(),
            cup::CupStartupErrorKind::Other,
            async {
                let st = handle_verb("status", json!({})).await.expect("status");
                assert_eq!(st["startupErrorKind"], json!("other"));

                let err = handle_verb("reset_trust_store", json!({ "confirm": true }))
                    .await
                    .expect_err("lỗi Other không được phép đặt lại cup_trust.enc");
                assert!(
                    err.contains("không phải do tệp dữ liệu ghép đôi hỏng"),
                    "{err}"
                );
            },
        )
        .await;
    }
}
