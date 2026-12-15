//! Miền lệnh IPC xác nhận pha 2 cho SmartDrive-OS (`N29 / K271`).
//!
//! ## Ranh giới bảo mật
//! - Đường do model gọi (`smart_drive/tidy_drive_apply` trong `llm::tool_calling`)
//!   vẫn bị khoá cứng ở `ExecPolicy::ProposeOnly` và `run_tidy_apply()` luôn trả
//!   `NEEDS_CONFIRM_MSG` mà không gọi server. **Model không bao giờ tự gọi được
//!   `smart_drive:confirm_apply`.**
//! - Chỉ cửa sổ người dùng (`TauriWidget`, `TauriDashboard`) và `LocalCli` được phép
//!   gọi miền lệnh `smart_drive:*` (`authorization/mod.rs`); `TauriSetup` và `Telegram`
//!   bị từ chối fail-closed.
//! - `smart_drive:confirm_apply` yêu cầu đủ 3 điều kiện bắt buộc:
//!   1. `confirmed === true` (boolean tường minh do người dùng bấm nút xác nhận),
//!   2. `planId` khớp một kế hoạch chạy thử còn hạn trong `PlanStore` (dùng 1 lần),
//!   3. `fingerprint` (SHA-256 hex) khớp nguyên văn bản kế hoạch người dùng đã xem
//!      (chống sửa đổi / thay thế kế hoạch sau khi xem).

use crate::AppState;
use crate::smart_drive::{
    PLAN_TTL, PlanStore, UserConfirmation, apply_confirmed_plan_audited_with_ttl,
    cancel_pending_plan, confirm_apply_global_plan, list_pending_plans,
};
use serde_json::{Value, json};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

const OWNED: &[&str] = &[
    "smart_drive:pending_plans",
    "smart_drive:confirm_apply",
    "smart_drive:cancel_plan",
];

pub fn owns(command: &str) -> bool {
    OWNED.contains(&command)
}

pub async fn handle(state: Arc<AppState>, command: &str, payload: Value) -> Result<Value, String> {
    match command {
        "smart_drive:pending_plans" => {
            let plans = list_pending_plans();
            Ok(json!({ "plans": plans }))
        }
        "smart_drive:confirm_apply" => confirm_apply(state, payload).await,
        "smart_drive:cancel_plan" => cancel_plan(payload),
        _ => Err(format!("Unknown command: {command}")),
    }
}

fn parse_confirm_payload(payload: &Value) -> Result<(String, String), String> {
    if payload.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(
            "Thiếu xác nhận tường minh của người dùng (`confirmed: true`); chưa thực thi gì."
                .to_string(),
        );
    }
    let plan_id = payload
        .get("planId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Thiếu mã kế hoạch 'planId' hợp lệ.".to_string())?
        .to_string();
    let fingerprint = payload
        .get("fingerprint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Thiếu mã băm 'fingerprint' của kế hoạch đã xem; từ chối thực thi.".to_string()
        })?
        .to_string();
    Ok((plan_id, fingerprint))
}

async fn confirm_apply(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let (plan_id, fingerprint) = parse_confirm_payload(&payload)?;
    let confirmation = UserConfirmation::granted_by_user();
    let (kind, detail) =
        confirm_apply_global_plan(&state, &plan_id, &fingerprint, confirmation).await?;
    Ok(json!({
        "applied": true,
        "planId": plan_id,
        "kind": kind.as_str(),
        "detail": detail,
    }))
}

fn cancel_plan(payload: Value) -> Result<Value, String> {
    let plan_id = payload
        .get("planId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Thiếu mã kế hoạch 'planId' để huỷ.".to_string())?;
    let cancelled = cancel_pending_plan(plan_id);
    Ok(json!({
        "cancelled": cancelled,
        "planId": plan_id,
    }))
}

/// Phiên bản có thể tiêm `caller`, `store` và `ttl` dùng chung cho kiểm thử tích hợp bảo mật K271
/// (đi qua đúng bộ kiểm payload + `UserConfirmation::granted_by_user()` + kiểm toán N71).
pub async fn confirm_apply_with<C, Fut>(
    state: Arc<AppState>,
    payload: Value,
    caller: &C,
    server: &str,
    store: &PlanStore,
    ttl: Duration,
) -> Result<Value, String>
where
    C: Fn(String, String, Value) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    let (plan_id, fingerprint) = parse_confirm_payload(&payload)?;
    let confirmation = UserConfirmation::granted_by_user();
    let (kind, detail) = apply_confirmed_plan_audited_with_ttl(
        &state.db,
        caller,
        server,
        store,
        &plan_id,
        &fingerprint,
        confirmation,
        ttl,
    )
    .await?;
    Ok(json!({
        "applied": true,
        "planId": plan_id,
        "kind": kind.as_str(),
        "detail": detail,
    }))
}

/// Phiên bản kiểm thử cho `smart_drive:pending_plans` trên kho riêng `store`.
pub fn pending_plans_from(store: &PlanStore) -> Value {
    json!({ "plans": store.list_pending(PLAN_TTL) })
}
