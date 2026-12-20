//! Miền bộ nhớ — facts (có mã hoá), sự kiện, vector, và tìm kiếm lai.
//!
//! Tách khỏi `handle_command` 26/07/2026 (B1 bước 6). Bảy nhánh, và là miền
//! **nặng nhất** trong sáu miền đã tách: 414 dòng, gần hết là SQL + lớp mã hoá.
//!
//! ## Vì sao dời NGUYÊN VĂN, không chẻ nhỏ như các miền trước
//!
//! Năm miền trước đủ nhỏ để vừa dời vừa gộp trùng lặp an toàn. Miền này thì
//! khác: nó chứa các bất biến bảo mật đã được vá qua nhiều vòng phản biện —
//! fail-closed khi giải mã hỏng, backup-trước-khi-ghi-đè, guard chiều 384 của
//! vector, và chốt cấm truy vấn `conversation_turn` khi không có owner scope.
//! Vừa dời vừa sửa ở đây là cách chắc chắn nhất để làm hỏng một trong số đó mà
//! test không bắt được ngay.
//!
//! Nên bước này **chỉ dời**. Việc chẻ nhỏ, nếu làm, là một commit riêng có thể
//! đọc diff mà không phải phân biệt "dòng này đổi chỗ" với "dòng này đổi nghĩa".
//!
//! ## `reset_memory` (K225 — an ninh)
//!
//! Xoá toàn bộ ký ức nguyên tử trải trên **28** bảng ký ức/hội thoại (tự kiểm kê
//! từ `db.rs` schema v21, khắc phục đủ các bảng sót của `A3`) theo quy trình **hai pha**:
//! - Pha 1 (`dryRun: true`, mặc định fail-closed): đếm số dòng thật + cấp mã xác nhận
//!   dùng 1 lần (TTL 5 phút);
//! - Pha 2 (`dryRun: false` + `confirmationToken` + `confirmPhrase`): bắt buộc tạo và
//!   xác minh bản sao lưu SQLite kèm SHA-256 **trước** khi xoá (fail-closed theo mẫu
//!   `VACUUM INTO` của K170-3), sau đó xoá trong đúng 1 giao dịch `IMMEDIATE`.
//!
//! Chỉ mở cho Dashboard cục bộ trên PC; chặn tuyệt đối Cốc ở chế độ khách (`QD-COC-KHACH-1312`)
//! cùng mọi kênh ngoài Dashboard.

use crate::{AppState, db, parse_untrusted_memory_search_filter};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

const RESET_TOKEN_TTL_MS: i64 = 300_000;
const MAX_PENDING_RESET_TOKENS: usize = 16;
const MAX_MEMORY_DATA_FACTS: i64 = 5_000;
const MAX_HYBRID_SEARCH_TOP_K: usize = 100;

#[derive(Debug, Clone)]
struct PendingResetToken {
    expires_at_ms: i64,
    preserve_user_edited: bool,
}

fn pending_reset_tokens() -> &'static Mutex<HashMap<String, PendingResetToken>> {
    static TOKENS: OnceLock<Mutex<HashMap<String, PendingResetToken>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn issue_reset_confirmation_token(preserve_user_edited: bool) -> (String, i64) {
    let now = now_epoch_ms();
    let expires_at_ms = now.saturating_add(RESET_TOKEN_TTL_MS);
    let token = format!("rst_{}", uuid::Uuid::new_v4().simple());
    if let Ok(mut guard) = pending_reset_tokens().lock() {
        guard.retain(|_, v| v.expires_at_ms > now);
        while guard.len() >= MAX_PENDING_RESET_TOKENS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, v)| v.expires_at_ms)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
        guard.insert(
            token.clone(),
            PendingResetToken {
                expires_at_ms,
                preserve_user_edited,
            },
        );
    }
    (token, expires_at_ms)
}

fn consume_reset_confirmation_token(token: &str, preserve_user_edited: bool) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(
            "Thiếu mã xác nhận Pha 1 ('confirmationToken'). Hãy chạy bước xem trước (dryRun: true) trước khi xoá."
                .to_string(),
        );
    }
    let now = now_epoch_ms();
    let mut guard = pending_reset_tokens()
        .lock()
        .map_err(|_| "Không thể truy cập bộ đệm mã xác nhận reset_memory.".to_string())?;
    guard.retain(|_, v| v.expires_at_ms > now);
    let Some(entry) = guard.get(trimmed).cloned() else {
        return Err(
            "Mã xác nhận reset_memory không hợp lệ, đã hết hạn hoặc đã được sử dụng. Hãy mở lại bước xem trước (Pha 1)."
                .to_string(),
        );
    };
    if entry.preserve_user_edited != preserve_user_edited {
        return Err(
            "Tuỳ chọn 'preserveUserEdited' ở Pha 2 không khớp với kết quả đã xem trước ở Pha 1. Hãy chạy lại bước xem trước."
                .to_string(),
        );
    }
    guard.remove(trimmed);
    Ok(())
}

/// Kiểm tra nguồn gọi `reset_memory` theo `QD-COC-KHACH-1312` (phòng thủ lớp 4 tại điểm xử lý lệnh).
///
/// Từ chối fail-closed mọi yêu cầu khai báo kênh/nguồn từ Cốc (đặc biệt ở chế độ khách),
/// Widget, Telegram, Setup hoặc kênh từ xa — `reset_memory` chỉ được thực hiện trực tiếp
/// trên cửa sổ Dashboard cục bộ của PC.
pub(crate) fn authorize_reset_memory_payload(
    payload: &Value,
    cup_mode: crate::commands::config::CupMemoryMode,
) -> Result<(), String> {
    for field in [
        "channel",
        "source",
        "origin",
        "callerChannel",
        "caller",
        "principal",
    ] {
        if let Some(raw) = payload.get(field).and_then(Value::as_str) {
            let norm = raw.trim().to_ascii_lowercase();
            if norm.is_empty()
                || matches!(
                    norm.as_str(),
                    "dashboard" | "tauri_dashboard" | "local_dashboard"
                )
            {
                continue;
            }
            let is_cup_or_guest = norm.contains("cup")
                || norm.contains("guest")
                || norm.contains("body_link")
                || norm == "pi";
            if is_cup_or_guest && cup_mode == crate::commands::config::CupMemoryMode::Guest {
                return Err(format!(
                    "Cốc đang ở chế độ khách (QD-COC-KHACH-1312) — không được phép gọi `reset_memory` từ kênh '{raw}'."
                ));
            }
            return Err(format!(
                "`reset_memory` chỉ được phép thực hiện trực tiếp tại Dashboard cục bộ trên PC (từ chối nguồn '{raw}')."
            ));
        }
    }
    Ok(())
}

const OWNED: &[&str] = &[
    "get_memory_data",
    "memory:set_fact",
    "memory:get_fact",
    "memory:update_fact",
    "memory:preview_profile_block",
    "delete_memory_fact",
    "memory:delete_conversation",
    "memory:delete_subject",
    "memory:sweep_retention",
    "memory:list_conversations",
    "memory:get_conversation",
    "memory:create_conversation",
    "memory:set_conversation_pinned",
    "memory:sweep_history_retention",
    "memory:export_data",
    "consolidate_memory",
    "reset_memory",
    "memory:search_hybrid",
    "memory:upsert_vector",
    "memory:embedding_status",
    "memory:reembed_mismatched",
];

/// Lệnh này có thuộc miền bộ nhớ không.
///
/// Không dùng `strip_prefix("memory:")`: ba lệnh `get_memory_data`,
/// `delete_memory_fact`, `reset_memory` là tên phẳng do UI đặt và đổi tên chúng
/// sẽ phá hợp đồng với client đang chạy.
pub fn owns(command: &str) -> bool {
    OWNED.contains(&command)
}

pub async fn handle(state: Arc<AppState>, command: &str, payload: Value) -> Result<Value, String> {
    match command {
        "get_memory_data" => {
            let results = tokio::task::spawn_blocking(move || {
            let conn = state
                .db
                .readers
                .get()
                .map_err(|e| format!("Failed to acquire read connection: {}", e))?;

            // 1. Query l0 from active events table (with safe legacy fallback)
            let mut l0 = Vec::new();
            if let Ok(mut stmt_events) = conn.prepare(
                "SELECT eventId, rawUserMsg, rawAiReply, timestamp FROM events ORDER BY timestamp DESC LIMIT 100"
            ) {
                if let Ok(rows) = stmt_events.query_map([], |row| {
                    Ok(serde_json::json!({
                        "id": row.get::<_, String>(0)?,
                        "userMsg": row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        "aiReply": row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                        "timestamp": row.get::<_, i64>(3)?,
                    }))
                }) {
                    for r in rows.flatten() {
                        l0.push(r);
                    }
                }
            }
            if l0.is_empty() {
                if let Ok(mut stmt_l0) = conn.prepare(
                    "SELECT turnId, userMsg, aiReply, temporal_anchor FROM turn_layer_nodes ORDER BY temporal_anchor DESC LIMIT 100"
                ) {
                    if let Ok(rows_l0) = stmt_l0.query_map([], |row| {
                        Ok(serde_json::json!({
                            "id": row.get::<_, String>(0)?,
                            "userMsg": row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                            "aiReply": row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                            "timestamp": row.get::<_, i64>(3)?,
                        }))
                    }) {
                        for r in rows_l0.flatten() {
                            l0.push(r);
                        }
                    }
                }
            }

            // 2. Query active facts (chỉ lấy hàng đang hiệu lực valid_to IS NULL AND expired_at IS NULL,
            // kèm siêu dữ liệu hồ sơ bitemporal cho K57 PR 4)
            let mut superseded_by_triple: std::collections::HashMap<(String, String, String), i64> =
                std::collections::HashMap::new();
            let mut superseded_by_key_prefix: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            if let Ok(mut stmt_sup) = conn.prepare(
                "SELECT subject, predicate, scope, key FROM facts WHERE superseded_by IS NOT NULL",
            ) && let Ok(rows_sup) = stmt_sup.query_map([], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(2)?
                        .unwrap_or_else(|| "personal".to_string()),
                    row.get::<_, Option<String>>(3)?,
                ))
            }) {
                for (sub, pred, sc, old_key) in rows_sup.flatten() {
                    if !sub.is_empty() {
                        *superseded_by_triple.entry((sub, pred, sc)).or_insert(0) += 1;
                    } else if let Some(k) = old_key
                        && let Some((base_key, _)) = k.split_once("@superseded:")
                    {
                        *superseded_by_key_prefix
                            .entry(base_key.to_string())
                            .or_insert(0) += 1;
                    }
                }
            }

            let mut stmt_facts = conn.prepare(
                "SELECT fact_id, key, value, createdAt, source, category, importance, memory_strength,
                        subject, predicate, scope, origin, sensitivity, sourceTurnId, recorded_at
                 FROM facts
                 WHERE valid_to IS NULL AND expired_at IS NULL
                 ORDER BY recorded_at DESC, fact_id ASC
                 LIMIT ?1"
            ).map_err(|e| format!("Prepare facts failed: {}", e))?;
            let rows_facts = stmt_facts.query_map([MAX_MEMORY_DATA_FACTS], |row| {
                let fact_id: String = row.get(0)?;
                let raw_key: Option<String> = row.get(1)?;
                let enc_val: String = row.get(2)?;
                let created_at_str: String = row.get::<_, Option<String>>(3)?.unwrap_or_default();
                let source_str: String = row.get::<_, Option<String>>(4)?.unwrap_or_default();
                let category: String = row.get::<_, Option<String>>(5)?.unwrap_or_default();
                let raw_importance: f64 = row.get::<_, Option<f64>>(6)?.unwrap_or(0.5);
                let importance = if raw_importance > 1.0 {
                    (raw_importance / 10.0).clamp(0.0, 1.0)
                } else {
                    raw_importance.clamp(0.0, 1.0)
                };
                let memory_strength: f64 = row.get::<_, Option<f64>>(7)?.unwrap_or(1.0);
                let subject: String = row.get::<_, Option<String>>(8)?.unwrap_or_default();
                let predicate: String = row.get::<_, Option<String>>(9)?.unwrap_or_default();
                let scope: String = row
                    .get::<_, Option<String>>(10)?
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "personal".to_string());
                let origin: String = row
                    .get::<_, Option<String>>(11)?
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "explicit".to_string());
                let sensitivity: String = row
                    .get::<_, Option<String>>(12)?
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "private".to_string());
                let source_turn_id: Option<String> = row.get(13)?;
                let recorded_at: i64 = row.get::<_, Option<i64>>(14)?.unwrap_or(0);

                let key = raw_key
                    .filter(|k| !k.trim().is_empty())
                    .unwrap_or_else(|| {
                        if !subject.is_empty() || !predicate.is_empty() {
                            db::bitemporal::canonical_fact_key(&scope, &subject, &predicate)
                        } else {
                            fact_id.clone()
                        }
                    });
                let effective_created_at = if !created_at_str.is_empty() {
                    created_at_str
                } else if recorded_at > 0 {
                    recorded_at.to_string()
                } else {
                    String::new()
                };
                let effective_source = if !source_str.is_empty() {
                    source_str
                } else {
                    origin.clone()
                };

                // FAIL-CLOSED có PHÂN LOẠI: locked=true ⇒ value LUÔN "" (không
                // rò ciphertext), UI hiện badge 🔒. Metadata (key/category…)
                // không mã hoá nên vẫn đầy đủ. `locked` là NGUỒN SỰ THẬT về
                // trạng thái khoá — KHÔNG suy từ value=="" (fact hợp lệ cũng rỗng).
                let fr = state.crypto.read_fact(&enc_val);
                let locked = fr.is_locked();
                let plain = fr.into_value();

                let sensitivity_enum = db::bitemporal::FactSensitivity::from_str(&sensitivity);
                let in_prompt_profile = !locked
                    && scope == "personal"
                    && !crate::llm::prompt::profile_block::is_excluded_from_profile_prompt(
                        &predicate,
                        &plain,
                        sensitivity_enum,
                    );
                let superseded_count = if !subject.is_empty() {
                    superseded_by_triple
                        .get(&(subject.clone(), predicate.clone(), scope.clone()))
                        .copied()
                        .unwrap_or(0)
                } else {
                    superseded_by_key_prefix.get(&key).copied().unwrap_or(0)
                };

                Ok(serde_json::json!({
                    "factId": fact_id,
                    "key": key,
                    "value": plain,
                    "locked": locked,
                    "createdAt": effective_created_at,
                    "source": effective_source,
                    "category": category,
                    "importance": importance,
                    "memoryStrength": memory_strength,
                    "subject": subject,
                    "predicate": predicate,
                    "scope": scope,
                    "origin": origin,
                    "sensitivity": sensitivity,
                    "inPromptProfile": in_prompt_profile,
                    "supersededCount": superseded_count,
                    "sourceTurnId": source_turn_id,
                }))
            }).map_err(|e| format!("Query facts failed: {}", e))?;
            let mut facts = Vec::new();
            for r in rows_facts {
                facts.push(r.map_err(|e| e.to_string())?);
            }
            // KHÔNG rớt hàng locked (một fact hỏng không làm trắng viewer).
            // Đếm + WARN gộp để lỗi quan sát được ở tầng app.
            let locked_facts = facts
                .iter()
                .filter(|f| f.get("locked").and_then(|v| v.as_bool()).unwrap_or(false))
                .count();
            if locked_facts > 0 {
                tracing::warn!(
                    "get_memory_data: {locked_facts} ký ức KHÔNG giải mã được bằng khoá hiện tại \
                     (sai LIVA_ENCRYPTION_KEY?). Dữ liệu gốc còn nguyên; đặt đúng khoá để đọc lại."
                );
            }

            // 3. Query events
            let mut stmt_events = conn.prepare(
                "SELECT eventId, timestamp, phi_facts, phi_entities, psi_sentiment, psi_intent, psi_relational, rawUserMsg, rawAiReply, consolidation_status, domain, category, trace_keywords FROM events ORDER BY timestamp DESC LIMIT 100"
            ).map_err(|e| format!("Prepare events failed: {}", e))?;
            let rows_events = stmt_events.query_map([], |row| {
                let phi_facts_str: Option<String> = row.get(2)?;
                let phi_entities_str: Option<String> = row.get(3)?;
                let trace_kw_str: Option<String> = row.get(12)?;

                let phi_facts: serde_json::Value = phi_facts_str
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::json!([]));
                let phi_entities: serde_json::Value = phi_entities_str
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::json!([]));
                let trace_keywords: serde_json::Value = trace_kw_str
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::json!([]));

                Ok(serde_json::json!({
                    "eventId": row.get::<_, String>(0)?,
                    "timestamp": row.get::<_, i64>(1)?,
                    "rawUserMsg": row.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    "rawAiReply": row.get::<_, Option<String>>(8)?.unwrap_or_default(),
                    "phi": {
                        "facts": phi_facts,
                        "entities": phi_entities
                    },
                    "psi": {
                        "sentiment": row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        "intent": row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                        "relational": row.get::<_, Option<String>>(6)?.unwrap_or_default()
                    },
                    "consolidationStatus": row.get::<_, Option<String>>(9)?.unwrap_or_else(|| "pending".to_string()),
                    "domain": row.get::<_, Option<String>>(10)?.unwrap_or_else(|| "General".to_string()),
                    "category": row.get::<_, Option<String>>(11)?.unwrap_or_else(|| "Uncategorized".to_string()),
                    "traceKeywords": trace_keywords,
                }))
            }).map_err(|e| format!("Query events failed: {}", e))?;
            let mut events = Vec::new();
            for r in rows_events {
                events.push(r.map_err(|e| e.to_string())?);
            }

            // 4. Query vectors
            let mut stmt_vectors = conn.prepare(
                "SELECT vec_id, type, content, domain, category, trace_keywords, created_at, source_event_ids FROM vectors_meta ORDER BY created_at DESC LIMIT 100"
            ).map_err(|e| format!("Prepare vectors failed: {}", e))?;
            let rows_vectors = stmt_vectors.query_map([], |row| {
                let vec_id: String = row.get(0)?;
                let trace_kw_str: Option<String> = row.get(5)?;
                let src_event_ids_str: Option<String> = row.get(7)?;

                let trace_keywords: serde_json::Value = trace_kw_str
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::json!([]));
                let source_event_ids: serde_json::Value = src_event_ids_str
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::json!([]));

                Ok(serde_json::json!({
                    "id": vec_id.clone(),
                    "vecId": vec_id,
                    "type": row.get::<_, String>(1)?,
                    "content": row.get::<_, String>(2)?,
                    "domain": row.get::<_, Option<String>>(3)?.unwrap_or_else(|| "General".to_string()),
                    "category": row.get::<_, Option<String>>(4)?.unwrap_or_else(|| "Uncategorized".to_string()),
                    "traceKeywords": trace_keywords,
                    "createdAt": row.get::<_, i64>(6)?,
                    "sourceEventIds": source_event_ids,
                }))
            }).map_err(|e| format!("Query vectors failed: {}", e))?;
            let mut vectors = Vec::new();
            for r in rows_vectors {
                vectors.push(r.map_err(|e| e.to_string())?);
            }

            Ok::<_, String>(serde_json::json!({
                "l0": l0,
                "l0_5": "",
                "facts": facts,
                "lockedFactsCount": locked_facts,
                "events": events,
                "vectors": vectors
            }))
        })
        .await
        .map_err(|e| format!("Blocking task panicked: {}", e))??;

            Ok(results)
        }
        "consolidate_memory" => {
            let batch_size = payload
                .get("batchSize")
                .and_then(Value::as_u64)
                .unwrap_or(25)
                .clamp(1, 100) as usize;
            let result = crate::memory_consolidation::consume_pending_once(
                &state.db,
                &state.crypto,
                batch_size,
            )
            .await?;
            Ok(serde_json::json!({
                "processed": result.processed,
                "consolidated": result.consolidated,
                "retried": result.retried,
                "deadLettered": result.dead_lettered,
            }))
        }
        "memory:set_fact" => {
            // Giữ 100% tương thích ngược với caller cũ gửi đủ cấu trúc `db::Fact`,
            // đồng thời hỗ trợ payload hồ sơ gọn (`{ predicate/key, value, scope?, category?, origin? }`)
            // đi qua đường bitemporal + mã hoá `v2:...` (K57 PR 4).
            let explicit_origin = payload
                .get("origin")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(db::bitemporal::FactOrigin::from_str);

            if let Ok(fact) = serde_json::from_value::<db::Fact>(payload.clone()) {
                let crypto = state.crypto.clone();
                let origin_str = explicit_origin
                    .unwrap_or(db::bitemporal::FactOrigin::UserEdited)
                    .as_str()
                    .to_string();
                let key_for_origin = fact.key.clone();
                state
                    .db
                    .writer_actor
                    .execute(move |conn| {
                        db::set_fact(conn, &crypto, &fact)
                            .map_err(|e| format!("Failed to set fact: {}", e))?;
                        conn.execute(
                            "UPDATE facts SET origin = ?1 WHERE key = ?2 AND valid_to IS NULL AND expired_at IS NULL",
                            rusqlite::params![origin_str, key_for_origin],
                        )
                        .map_err(|e| format!("Failed to stamp fact origin: {}", e))?;
                        crate::active_recall::mark_facts_mutated();
                        Ok(())
                    })
                    .await?;

                return Ok(serde_json::json!({ "success": true }));
            }

            let raw_value = payload
                .get("value")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| "Invalid fact payload: missing non-empty 'value'".to_string())?
                .to_string();
            let raw_key = payload
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .map(str::to_string);
            let raw_predicate = payload
                .get("predicate")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string);

            let predicate = match (raw_predicate, raw_key.as_deref()) {
                (Some(p), _) => p,
                (None, Some(k)) => k.rsplit(':').next().unwrap_or(k).to_string(),
                (None, None) => {
                    return Err(
                        "Invalid fact payload: requires non-empty 'predicate' or 'key'".to_string(),
                    );
                }
            };
            let subject = payload
                .get("subject")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("user")
                .to_string();
            let scope = payload
                .get("scope")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("personal")
                .to_string();
            let key = raw_key.unwrap_or_else(|| {
                db::bitemporal::canonical_fact_key(&scope, &subject, &predicate)
            });
            let category = payload
                .get("category")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(str::to_string)
                .or_else(|| Some("profile".to_string()));
            let origin = explicit_origin.unwrap_or(db::bitemporal::FactOrigin::UserEdited);
            let sensitivity = payload
                .get("sensitivity")
                .and_then(Value::as_str)
                .map(db::bitemporal::FactSensitivity::from_str)
                .unwrap_or_else(|| {
                    if crate::llm::prompt::profile_block::is_excluded_from_profile_prompt(
                        &predicate,
                        &raw_value,
                        db::bitemporal::FactSensitivity::Normal,
                    ) {
                        db::bitemporal::FactSensitivity::SensitivePii
                    } else {
                        db::bitemporal::FactSensitivity::Normal
                    }
                });
            let source_turn_id = payload
                .get("sourceTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let crypto = state.crypto.clone();
            let key_for_resp = key.clone();

            let fact_id = state
                .db
                .writer_actor
                .execute(move |conn| {
                    use rusqlite::OptionalExtension;
                    let encrypted = crypto
                        .encrypt(&raw_value)
                        .map_err(|e| format!("Failed to encrypt fact value: {e}"))?;

                    // Tìm fact active trùng (subject, predicate, scope) hoặc key để supersede an toàn
                    let existing: Option<(String, String)> = conn
                        .query_row(
                            "SELECT fact_id, value FROM facts
                             WHERE valid_to IS NULL AND expired_at IS NULL
                               AND ((subject = ?1 AND predicate = ?2 AND scope = ?3) OR key = ?4)
                             LIMIT 1",
                            rusqlite::params![&subject, &predicate, &scope, &key],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()
                        .map_err(|e| format!("Lookup existing fact failed: {e}"))?;

                    let new_fact_id = if let Some((old_fact_id, old_val)) = existing {
                        if crypto.read_fact(&old_val).is_locked() {
                            return Err(format!(
                                "Không thể ghi đè ký ức '{key}' vì bản ghi hiện tại đang KHOÁ \
                                 (không giải mã được bằng khoá hiện tại)."
                            ));
                        }
                        let new_id = db::bitemporal::atomic_supersede_fact_with_options(
                            conn,
                            &old_fact_id,
                            &encrypted,
                            "",
                            origin,
                            1.0,
                            sensitivity,
                            now_ms,
                            Some("user_set_fact"),
                            None,
                            source_turn_id.as_deref(),
                            true,
                        )
                        .map_err(|e| format!("Supersede existing fact failed: {e}"))?;
                        if let Some(ref cat) = category {
                            conn.execute(
                                "UPDATE facts SET category = ?1 WHERE fact_id = ?2",
                                rusqlite::params![cat, &new_id],
                            )
                            .map_err(|e| format!("Update fact category failed: {e}"))?;
                        }
                        new_id
                    } else {
                        let candidate = db::bitemporal::BitemporalFact {
                            fact_id: String::new(),
                            subject,
                            predicate,
                            value: encrypted,
                            object_value: String::new(),
                            scope,
                            origin,
                            confidence: 1.0,
                            importance: 7,
                            sensitivity,
                            valid_from: now_ms,
                            valid_to: None,
                            recorded_at: now_ms,
                            expired_at: None,
                            superseded_by: None,
                            reason: None,
                            supersede_reason: None,
                            category,
                            key: Some(key),
                            created_at: now_ms,
                            updated_at: now_ms,
                        };
                        db::bitemporal::insert_active_fact_with_options(
                            conn,
                            &candidate,
                            None,
                            source_turn_id.as_deref(),
                        )
                        .map_err(|e| format!("Insert active fact failed: {e}"))?
                    };

                    crate::active_recall::mark_facts_mutated();
                    Ok(new_fact_id)
                })
                .await?;

            Ok(serde_json::json!({
                "success": true,
                "factId": fact_id,
                "key": key_for_resp,
                "origin": origin.as_str(),
            }))
        }
        "memory:update_fact" => {
            let fact_id_req = payload
                .get("factId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let key_req = payload
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if fact_id_req.is_none() && key_req.is_none() {
                return Err("Missing 'factId' or 'key' in payload".to_string());
            }
            let new_plain = payload
                .get("value")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing non-empty 'value' in payload".to_string())?
                .to_string();
            let category_override = payload
                .get("category")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let reason = payload
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("user_edited_in_dashboard")
                .to_string();

            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let crypto = state.crypto.clone();

            let result = state
                .db
                .writer_actor
                .execute(move |conn| {
                    use rusqlite::OptionalExtension;
                    let found: Option<(String, Option<String>, String, String)> =
                        if let Some(ref fid) = fact_id_req {
                            conn.query_row(
                                "SELECT fact_id, key, value, sensitivity FROM facts
                                 WHERE fact_id = ?1 AND valid_to IS NULL AND expired_at IS NULL",
                                rusqlite::params![fid],
                                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                            )
                            .optional()
                            .map_err(|e| format!("Query fact by factId failed: {e}"))?
                        } else if let Some(ref k) = key_req {
                            conn.query_row(
                                "SELECT fact_id, key, value, sensitivity FROM facts
                                 WHERE key = ?1 AND valid_to IS NULL AND expired_at IS NULL",
                                rusqlite::params![k],
                                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                            )
                            .optional()
                            .map_err(|e| format!("Query fact by key failed: {e}"))?
                        } else {
                            None
                        };

                    let (old_fact_id, old_key, old_val, old_sens_str) = found.ok_or_else(|| {
                        "Không tìm thấy ký ức đang hiệu lực để cập nhật.".to_string()
                    })?;

                    // FAIL-CLOSED: không bao giờ cho sửa/supersede bản ghi đang khoá.
                    if crypto.read_fact(&old_val).is_locked() {
                        let label = old_key.as_deref().unwrap_or(&old_fact_id);
                        return Err(format!(
                            "Không sửa được ký ức '{label}' vì đang KHOÁ (không giải mã được bằng \
                             khoá hiện tại). Đặt đúng LIVA_ENCRYPTION_KEY để đọc/sửa."
                        ));
                    }

                    let encrypted = crypto
                        .encrypt(&new_plain)
                        .map_err(|e| format!("Encrypt updated fact failed: {e}"))?;
                    let sensitivity = db::bitemporal::FactSensitivity::from_str(&old_sens_str);

                    let new_fact_id = db::bitemporal::atomic_supersede_fact_with_options(
                        conn,
                        &old_fact_id,
                        &encrypted,
                        "",
                        db::bitemporal::FactOrigin::UserEdited,
                        1.0,
                        sensitivity,
                        now_ms,
                        Some(&reason),
                        None,
                        None,
                        true,
                    )
                    .map_err(|e| format!("Supersede fact failed: {e}"))?;

                    if let Some(ref cat) = category_override {
                        conn.execute(
                            "UPDATE facts SET category = ?1 WHERE fact_id = ?2",
                            rusqlite::params![cat, &new_fact_id],
                        )
                        .map_err(|e| format!("Update category failed: {e}"))?;
                    }

                    let active_key: Option<String> = conn
                        .query_row(
                            "SELECT key FROM facts WHERE fact_id = ?1",
                            rusqlite::params![&new_fact_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("Query updated fact key failed: {e}"))?
                        .flatten();

                    crate::active_recall::mark_facts_mutated();
                    Ok(serde_json::json!({
                        "success": true,
                        "factId": new_fact_id,
                        "supersededFactId": old_fact_id,
                        "key": active_key.or(old_key),
                        "origin": db::bitemporal::FactOrigin::UserEdited.as_str(),
                    }))
                })
                .await?;

            Ok(result)
        }
        "memory:preview_profile_block" => {
            let report = tokio::task::spawn_blocking(move || {
                let conn = state
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {e}"))?;
                let profile_path = crate::commands::config::user_profile_path();
                crate::llm::prompt::profile_block::build_profile_block_from_db(
                    &conn,
                    &state.crypto,
                    Some(&profile_path),
                )
                .map_err(|e| format!("Failed to build profile block preview: {e}"))
            })
            .await
            .map_err(|e| format!("Blocking task panicked: {e}"))??;

            let estimated_tokens = if report.char_count == 0 {
                0
            } else {
                (report.char_count as f64 / 3.0).ceil() as usize
            };

            Ok(serde_json::json!({
                "block": report.block,
                "entryCount": report.entry_count,
                "truncatedEntries": report.truncated_entries,
                "charCount": report.char_count,
                "maxChars": crate::llm::prompt::profile_block::MAX_USER_PROFILE_CHARS,
                "estimatedTokens": estimated_tokens,
                "blake3Hash": report.blake3_hash,
            }))
        }
        "memory:get_fact" => {
            let key = payload["key"]
                .as_str()
                .ok_or_else(|| "Missing 'key' in payload".to_string())?
                .to_string();

            let state_clone = state.clone();
            let key_clone = key.clone();
            let fact = tokio::task::spawn_blocking(move || {
                let conn = state_clone
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {}", e))?;

                let fact = db::get_fact(&conn, &state_clone.crypto, &key_clone)
                    .map_err(|e| format!("Failed to get fact: {}", e))?;

                Ok::<_, String>(fact)
            })
            .await
            .map_err(|e| format!("Blocking task panicked: {}", e))??;

            if fact.is_some() {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                // Asynchronously await touch update commit to ensure read-after-write consistency
                state
                    .db
                    .writer_actor
                    .touch_fact_access_async(key, now)
                    .await?;
            }

            match fact {
                Some(f) => Ok(serde_json::to_value(f)
                    .map_err(|e| format!("Failed to serialize fact: {e}"))?),
                None => Ok(serde_json::Value::Null),
            }
        }
        "delete_memory_fact" => {
            let fact_id_req = payload
                .get("factId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let key_req = payload
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if fact_id_req.is_none() && key_req.is_none() {
                return Err("Missing 'factId' or 'key' in payload".to_string());
            }
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            // FAIL-CLOSED (quyết định người dùng): backend TỪ CHỐI xoá một fact
            // KHÔNG giải mã được (locked) — không cho xoá thứ mình không đọc được
            // để biết nó là gì (có thể là dữ liệu quan trọng sau lưng khoá sai).
            // Guard đặt ở TẦNG LỆNH, không dựa vào confirm() của UI, nên caller
            // tự động (agent/pruning) cũng bị chặn.
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let crypto = state.crypto.clone();
            state
                .db
                .writer_actor
                .execute(move |conn| {
                    use crate::crypto::FactRead;
                    use rusqlite::OptionalExtension;

                    type ExistingFactRow = (
                        String,
                        Option<String>,
                        String,
                        String,
                        String,
                        String,
                    );

                    let existing: Option<ExistingFactRow> =
                        if let Some(ref fid) = fact_id_req {
                            conn.query_row(
                                "SELECT fact_id, key, value, subject, predicate, object_value
                                 FROM facts WHERE fact_id = ?1",
                                rusqlite::params![fid],
                                |r| {
                                    Ok((
                                        r.get(0)?,
                                        r.get(1)?,
                                        r.get(2)?,
                                        r.get(3)?,
                                        r.get(4)?,
                                        r.get(5)?,
                                    ))
                                },
                            )
                            .optional()
                            .map_err(|e| format!("Query fact failed: {}", e))?
                        } else if let Some(ref k) = key_req {
                            conn.query_row(
                                "SELECT fact_id, key, value, subject, predicate, object_value
                                 FROM facts
                                 WHERE key = ?1
                                 ORDER BY CASE WHEN valid_to IS NULL AND expired_at IS NULL THEN 0 ELSE 1 END
                                 LIMIT 1",
                                rusqlite::params![k],
                                |r| {
                                    Ok((
                                        r.get(0)?,
                                        r.get(1)?,
                                        r.get(2)?,
                                        r.get(3)?,
                                        r.get(4)?,
                                        r.get(5)?,
                                    ))
                                },
                            )
                            .optional()
                            .map_err(|e| format!("Query fact failed: {}", e))?
                        } else {
                            None
                        };

                    match existing {
                        None => Ok(serde_json::json!({
                            "success": true,
                            "note": "không tồn tại",
                            "deletedFacts": 0,
                            "deletedEvidenceLinks": 0,
                            "tombstonedEvidence": 0,
                            "deletedHistory": 0,
                            "deletedBackups": 0,
                            "deletedConflicts": 0,
                            "deletedVectors": 0,
                            "deletedVecIdx": 0,
                            "deletedVectorsFts": 0,
                            "deletedL3Edges": 0,
                            "deletedL3Nodes": 0,
                            "walTruncated": false,
                        })),
                        Some((fact_id, row_key, v, subject, predicate, raw_object)) => {
                            let label = row_key.as_deref().unwrap_or(&fact_id);
                            let plaintext_val = match crypto.read_fact(&v) {
                                FactRead::Ok(plain) => plain,
                                FactRead::Locked { .. } => {
                                    return Err(format!(
                                        "Không xoá được ký ức '{label}' vì đang KHOÁ (không giải mã được bằng \
                                         khoá hiện tại). Đặt đúng LIVA_ENCRYPTION_KEY để đọc/xoá, hoặc dữ liệu \
                                         gốc vẫn còn nguyên."
                                    ));
                                }
                            };
                            let effective_object = if raw_object.trim().is_empty() {
                                plaintext_val
                            } else {
                                match crypto.read_fact(&raw_object) {
                                    FactRead::Ok(plain) if !plain.trim().is_empty() => plain,
                                    FactRead::Ok(_) => plaintext_val,
                                    FactRead::Locked { .. } => {
                                        return Err(format!(
                                            "Không xoá được ký ức '{label}' vì đang KHOÁ (không giải mã được bằng \
                                             khoá hiện tại). Đặt đúng LIVA_ENCRYPTION_KEY để đọc/xoá, hoặc dữ liệu \
                                             gốc vẫn còn nguyên."
                                        ));
                                    }
                                }
                            };

                            // Command plane bị khoá cứng ở phạm vi `memory_owner:local`
                            // (giống `memory:delete_conversation` và `memory:delete_subject`),
                            // đảm bảo không bao giờ xoá lan sang dữ liệu kênh Telegram khác.
                            let owner_domain = "memory_owner:local";
                            let target = db::FactCascadeTarget {
                                fact_id: Some(&fact_id),
                                key: row_key.as_deref(),
                                subject: (!subject.trim().is_empty()).then_some(subject.as_str()),
                                predicate: (!predicate.trim().is_empty())
                                    .then_some(predicate.as_str()),
                                object_value: (!effective_object.trim().is_empty())
                                    .then_some(effective_object.as_str()),
                                domain: owner_domain,
                            };

                            let mut evidence_ids: Vec<String> = Vec::new();
                            if let Ok(mut stmt_ev) = conn.prepare(
                                "SELECT evidence_id FROM fact_evidence WHERE fact_id = ?1",
                            ) && let Ok(rows) =
                                stmt_ev.query_map(rusqlite::params![&fact_id], |r| {
                                    r.get::<_, String>(0)
                                })
                            {
                                for eid in rows.flatten() {
                                    evidence_ids.push(eid);
                                }
                            }

                            if dry_run {
                                let preview = db::preview_fact_cascade(conn, &target)
                                    .map_err(|e| format!("Preview fact cascade failed: {e}"))?;
                                return Ok(serde_json::json!({
                                    "success": true,
                                    "dryRun": true,
                                    "factId": fact_id,
                                    "key": row_key,
                                    "wouldDeleteFacts": preview.facts_deleted,
                                    "wouldDeleteEvidenceLinks": evidence_ids.len(),
                                    "wouldDeleteHistory": preview.history_deleted,
                                    "wouldDeleteBackups": preview.backups_deleted,
                                    "wouldDeleteConflicts": preview.conflicts_deleted,
                                    "wouldDeleteVectors": preview.vectors_meta_deleted,
                                    "wouldDeleteVecIdx": preview.vec_idx_deleted,
                                    "wouldDeleteVectorsFts": preview.vectors_fts_deleted,
                                    "wouldDeleteL3Edges": preview.l3_edges_deleted,
                                    "wouldDeleteL3Nodes": preview.l3_nodes_deleted,
                                }));
                            }

                            let _ = conn.execute_batch("PRAGMA secure_delete = ON;");
                            let sp_id = uuid::Uuid::new_v4().to_string().replace('-', "");
                            let sp_name = format!("sp_del_fact_{}", &sp_id[..12]);
                            conn.execute_batch(&format!("SAVEPOINT {sp_name};"))
                                .map_err(|e| format!("Begin delete savepoint failed: {e}"))?;

                            let del_res: Result<(db::FactDeletionCounts, usize, usize), String> =
                                (|| {
                                    conn.execute(
                                        "UPDATE facts SET superseded_by = NULL WHERE superseded_by = ?1",
                                        rusqlite::params![&fact_id],
                                    )
                                    .map_err(|e| format!("Detach superseded_by failed: {e}"))?;

                                    let deleted_links = conn
                                        .execute(
                                            "DELETE FROM fact_evidence WHERE fact_id = ?1",
                                            rusqlite::params![&fact_id],
                                        )
                                        .map_err(|e| format!("Delete fact_evidence failed: {e}"))?;

                                    let _ = conn.execute(
                                        "DELETE FROM facts_fts WHERE fact_id = ?1",
                                        rusqlite::params![&fact_id],
                                    );

                                    let cascade = db::delete_fact_cascade_for_target(conn, &target)
                                        .map_err(|e| format!("Delete fact cascade failed: {e}"))?;

                                    let mut tombstoned = 0usize;
                                    for eid in &evidence_ids {
                                        let remaining: i64 = conn
                                            .query_row(
                                                "SELECT COUNT(*) FROM fact_evidence WHERE evidence_id = ?1",
                                                rusqlite::params![eid],
                                                |r| r.get(0),
                                            )
                                            .unwrap_or(0);
                                        if remaining == 0
                                            && db::bitemporal::tombstone_evidence(
                                                conn,
                                                eid,
                                                "user_deleted_fact",
                                                now_ms,
                                            )
                                            .unwrap_or(false)
                                        {
                                            tombstoned += 1;
                                        }
                                    }

                                    Ok((cascade, deleted_links, tombstoned))
                                })();

                            match del_res {
                                Ok((cascade, deleted_links, tombstoned)) => {
                                    conn.execute_batch(&format!("RELEASE SAVEPOINT {sp_name};"))
                                        .map_err(|e| format!("Release delete savepoint failed: {e}"))?;
                                    let wal_truncated = match conn.query_row(
                                        "PRAGMA wal_checkpoint(TRUNCATE)",
                                        [],
                                        |r| {
                                            Ok((
                                                r.get::<_, i64>(0)?,
                                                r.get::<_, i64>(1)?,
                                                r.get::<_, i64>(2)?,
                                            ))
                                        },
                                    ) {
                                        Ok((busy, log, checkpointed)) => {
                                            busy == 0 && (log < 0 || log == checkpointed)
                                        }
                                        Err(_) => false,
                                    };
                                    crate::active_recall::mark_facts_mutated();
                                    Ok(serde_json::json!({
                                        "success": true,
                                        "factId": fact_id,
                                        "key": row_key,
                                        "deletedFacts": cascade.facts_deleted,
                                        "deletedEvidenceLinks": deleted_links,
                                        "tombstonedEvidence": tombstoned,
                                        "deletedHistory": cascade.history_deleted,
                                        "deletedBackups": cascade.backups_deleted,
                                        "deletedConflicts": cascade.conflicts_deleted,
                                        "deletedVectors": cascade.vectors_meta_deleted,
                                        "deletedVecIdx": cascade.vec_idx_deleted,
                                        "deletedVectorsFts": cascade.vectors_fts_deleted,
                                        "deletedL3Edges": cascade.l3_edges_deleted,
                                        "deletedL3Nodes": cascade.l3_nodes_deleted,
                                        "walTruncated": wal_truncated,
                                    }))
                                }
                                Err(err) => {
                                    let _ = conn.execute_batch(&format!(
                                        "ROLLBACK TO SAVEPOINT {sp_name}; RELEASE SAVEPOINT {sp_name};"
                                    ));
                                    Err(err)
                                }
                            }
                        }
                    }
                })
                .await
        }
        "memory:delete_conversation" => {
            let conversation_id = payload["conversationId"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Missing non-empty 'conversationId'".to_string())?
                .to_string();
            // Mặc định là dry-run. Thao tác phá hủy chỉ chạy khi caller gửi
            // `dryRun: false` rõ ràng; owner bị khóa ở local vì command plane
            // không có identity Telegram đủ tin cậy để xóa hộ dữ liệu kênh khác.
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let report = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::delete_conversation(conn, "local", &conversation_id, dry_run)
                        .map_err(|e| format!("Delete conversation failed: {e}"))
                })
                .await?;

            Ok(serde_json::to_value(report)
                .map_err(|e| format!("Serialize deletion report failed: {e}"))?)
        }
        "memory:delete_subject" => {
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let report = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::delete_subject(conn, "local", dry_run)
                        .map_err(|e| format!("Delete subject failed: {e}"))
                })
                .await?;

            let success = !report.dry_run && report.wal_truncated;
            let warning = (!report.dry_run && !report.wal_truncated).then_some(
                "Logical deletion completed, but SQLite WAL is still held by a reader; \
                 run maintenance/restart before claiming byte-level erasure.",
            );
            let mut value = serde_json::to_value(report)
                .map_err(|e| format!("Serialize subject deletion report failed: {e}"))?;
            if let Some(object) = value.as_object_mut() {
                object.insert("success".to_string(), Value::Bool(success));
                if let Some(warning) = warning {
                    object.insert("error".to_string(), Value::String(warning.to_string()));
                }
            }
            Ok(value)
        }
        "memory:sweep_retention" => {
            let max_age_days = payload
                .get("maxAgeDays")
                .and_then(Value::as_u64)
                .filter(|days| (1..=36_500).contains(days))
                .ok_or_else(|| {
                    "'maxAgeDays' must be an integer from 1 through 36500".to_string()
                })?;
            let batch_limit = payload
                .get("batchLimit")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .min(25) as usize;
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| format!("System clock is before UNIX epoch: {e}"))?
                .as_millis() as i64;
            let age_ms = i64::try_from(max_age_days)
                .ok()
                .and_then(|days| days.checked_mul(86_400_000))
                .ok_or_else(|| "Retention age overflows milliseconds".to_string())?;
            let cutoff_ms = now_ms
                .checked_sub(age_ms)
                .ok_or_else(|| "Retention cutoff is before supported time range".to_string())?;
            let report = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::sweep_conversation_retention(conn, "local", cutoff_ms, batch_limit, dry_run)
                        .map_err(|e| format!("Retention sweep failed: {e}"))
                })
                .await?;

            serde_json::to_value(report)
                .map_err(|e| format!("Serialize retention report failed: {e}"))
        }
        "memory:list_conversations" => {
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(30)
                .clamp(1, db::history::MAX_LIST_LIMIT as u64) as usize;
            let before_updated_at_ms = payload.get("beforeUpdatedAtMs").and_then(Value::as_i64);
            let channel = payload
                .get("channel")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let encryption_status = db::history::encryption_status(&state.crypto);
            let page = tokio::task::spawn_blocking(move || {
                let conn = state
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {e}"))?;
                db::history::list_conversations(
                    &conn,
                    &state.crypto,
                    "local",
                    limit,
                    before_updated_at_ms,
                    channel.as_deref(),
                )
                .map_err(|e| format!("List conversations failed: {e}"))
            })
            .await
            .map_err(|e| format!("List conversations task failed: {e}"))??;

            let mut value = serde_json::to_value(page)
                .map_err(|e| format!("Serialize conversation list failed: {e}"))?;
            if let Some(obj) = value.as_object_mut() {
                obj.insert(
                    "encryptionStatus".to_string(),
                    Value::String(encryption_status.to_string()),
                );
            }
            Ok(value)
        }
        "memory:get_conversation" => {
            let conversation_id = payload
                .get("conversationId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing non-empty 'conversationId'".to_string())?
                .to_string();
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, db::history::MAX_MESSAGES_LIMIT as u64) as usize;
            let before_seq = payload.get("beforeSeq").and_then(Value::as_i64);

            let detail = tokio::task::spawn_blocking(move || {
                let conn = state
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {e}"))?;
                db::history::get_conversation(
                    &conn,
                    &state.crypto,
                    "local",
                    &conversation_id,
                    limit,
                    before_seq,
                )
                .map_err(|e| format!("Get conversation failed: {e}"))?
                .ok_or_else(|| format!("Conversation '{conversation_id}' not found"))
            })
            .await
            .map_err(|e| format!("Get conversation task failed: {e}"))??;

            serde_json::to_value(detail)
                .map_err(|e| format!("Serialize conversation detail failed: {e}"))
        }
        "memory:create_conversation" => {
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string);
            let channel = match payload
                .get("channel")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .as_deref()
            {
                None | Some("") | Some("widget") => "widget".to_string(),
                Some("dashboard") => "dashboard".to_string(),
                Some("voice") => "voice".to_string(),
                Some(other) => {
                    return Err(format!(
                        "Invalid channel '{other}' for desktop create_conversation; expected 'widget', 'dashboard', or 'voice'"
                    ));
                }
            };
            let crypto = state.crypto.clone();
            let created = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::history::create_conversation(
                        conn,
                        &crypto,
                        "local",
                        None,
                        &channel,
                        title.as_deref(),
                        None,
                    )
                    .map_err(|e| format!("Create conversation failed: {e}"))
                })
                .await?;

            Ok(serde_json::json!({
                "conversationId": created.conversation_id,
                "createdAtMs": created.created_at_ms,
                "channel": created.channel,
                "title": created.title,
            }))
        }
        "memory:set_conversation_pinned" => {
            let conversation_id = payload
                .get("conversationId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing non-empty 'conversationId'".to_string())?
                .to_string();
            let pinned = payload
                .get("pinned")
                .and_then(Value::as_bool)
                .ok_or_else(|| "Missing boolean 'pinned'".to_string())?;
            let conv_id_out = conversation_id.clone();
            let updated = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::history::set_conversation_pinned(conn, "local", &conversation_id, pinned)
                        .map_err(|e| format!("Set conversation pinned failed: {e}"))
                })
                .await?;
            Ok(serde_json::json!({
                "conversationId": conv_id_out,
                "pinned": pinned,
                "updated": updated,
            }))
        }
        "memory:sweep_history_retention" => {
            let max_age_days = payload
                .get("maxAgeDays")
                .and_then(Value::as_u64)
                .filter(|days| (1..=36_500).contains(days))
                .ok_or_else(|| {
                    "'maxAgeDays' must be an integer from 1 through 36500".to_string()
                })?;
            let batch_limit = payload
                .get("batchLimit")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, db::history::MAX_RETENTION_BATCH_LIMIT as u64)
                as usize;
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| format!("System clock is before UNIX epoch: {e}"))?
                .as_millis() as i64;
            let age_ms = i64::try_from(max_age_days)
                .ok()
                .and_then(|days| days.checked_mul(86_400_000))
                .ok_or_else(|| "Retention age overflows milliseconds".to_string())?;
            let cutoff_ms = now_ms
                .checked_sub(age_ms)
                .ok_or_else(|| "Retention cutoff is before supported time range".to_string())?;
            let report = state
                .db
                .writer_actor
                .execute(move |conn| {
                    db::sweep_history_retention(conn, "local", cutoff_ms, batch_limit, dry_run)
                        .map_err(|e| format!("History retention sweep failed: {e}"))
                })
                .await?;

            serde_json::to_value(report)
                .map_err(|e| format!("Serialize history retention report failed: {e}"))
        }
        "memory:export_data" => {
            use crate::commands::memory_export::{
                ExportFormat, ExportRequest, ExportScope, export_personal_data,
            };

            let scope_raw = payload
                .get("scope")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .ok_or_else(|| "Missing 'scope' ('single' or 'all')".to_string())?;
            let (scope, default_format, default_include_facts) = match scope_raw.as_str() {
                "single" => {
                    let conv_id = payload
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            "Missing non-empty 'conversationId' for scope 'single'".to_string()
                        })?
                        .to_string();
                    (ExportScope::Single(conv_id), ExportFormat::Markdown, false)
                }
                "all" => (ExportScope::All, ExportFormat::Json, true),
                other => {
                    return Err(format!(
                        "Invalid export scope '{other}'; expected 'single' or 'all'"
                    ));
                }
            };
            let format = match payload.get("format").and_then(Value::as_str) {
                Some(raw) if !raw.trim().is_empty() => ExportFormat::parse(raw)?,
                _ => default_format,
            };
            let include_facts = payload
                .get("includeFacts")
                .and_then(Value::as_bool)
                .unwrap_or(default_include_facts);
            let request = ExportRequest {
                format,
                scope,
                include_facts,
            };

            let output = tokio::task::spawn_blocking(move || {
                let conn = state
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {e}"))?;
                export_personal_data(&conn, &state.crypto, &request, None)
            })
            .await
            .map_err(|e| format!("Export personal data task failed: {e}"))??;

            serde_json::to_value(output).map_err(|e| format!("Serialize export output failed: {e}"))
        }
        // K225 (an ninh, tài liệu 17 mục A3): xoá toàn bộ 28 bảng ký ức theo quy trình hai pha:
        // - Pha 1 (`dryRun: true`, mặc định fail-closed): đếm số dòng thật trên 28 bảng và cấp
        //   `confirmationToken` dùng 1 lần có hạn 5 phút.
        // - Pha 2 (`dryRun: false` + `confirmationToken` + `confirmPhrase`): bắt buộc tạo & xác minh
        //   bản sao lưu SQLite có SHA-256 TRƯỚC khi xoá, rồi xoá nguyên tử trong 1 giao dịch IMMEDIATE.
        // Chặn tuyệt đối nguồn từ Cốc ở chế độ khách (`QD-COC-KHACH-1312`) và mọi kênh ngoài Dashboard.
        "reset_memory" => {
            let cup_mode = crate::commands::config::effective_cup_memory_mode();
            authorize_reset_memory_payload(&payload, cup_mode)?;

            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let preserve_user_edited = payload
                .get("preserveUserEdited")
                .and_then(Value::as_bool)
                .unwrap_or(db::DEFAULT_PRESERVE_USER_EDITED);

            if dry_run {
                let report = state
                    .db
                    .writer_actor
                    .execute(move |conn| {
                        db::preview_memory_reset(conn, preserve_user_edited)
                            .map_err(|e| format!("Xem trước xoá toàn bộ ký ức thất bại: {e}"))
                    })
                    .await?;
                let (token, expires_at_ms) = issue_reset_confirmation_token(preserve_user_edited);
                return Ok(serde_json::json!({
                    "success": true,
                    "dryRun": true,
                    "phase": "preview",
                    "requestId": report.request_id,
                    "confirmationToken": token,
                    "expiresAtMs": expires_at_ms,
                    "requiredPhrase": db::REQUIRED_CONFIRM_PHRASE_VI,
                    "preserveUserEdited": report.preserve_user_edited,
                    "tableCount": report.table_count,
                    "totalRows": report.total_rows,
                    "factsUserEdited": report.counts.facts_user_edited,
                    "factsUserEditedPreserved": report.counts.facts_user_edited_preserved,
                    "counts": report.counts,
                }));
            }

            let confirm_phrase = payload
                .get("confirmPhrase")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !db::is_valid_confirm_phrase(confirm_phrase) {
                return Err(format!(
                    "Cụm từ xác nhận không khớp. Vui lòng nhập chính xác '{}' (hoặc 'DELETE ALL') để xác nhận xoá toàn bộ ký ức.",
                    db::REQUIRED_CONFIRM_PHRASE_VI
                ));
            }

            let confirmation_token = payload
                .get("confirmationToken")
                .and_then(Value::as_str)
                .unwrap_or("");
            consume_reset_confirmation_token(confirmation_token, preserve_user_edited)?;

            let report = state
                .db
                .writer_actor
                .execute(move |conn| db::execute_memory_reset(conn, preserve_user_edited, None))
                .await?;

            let warning = (!report.wal_truncated).then_some(
                "Đã xoá xong toàn bộ ký ức trong SQLite, nhưng tệp WAL vẫn đang bị luồng đọc giữ; \
                 hãy khởi động lại ứng dụng để hoàn tất giải phóng byte trên đĩa.",
            );
            let backup_path = report.backup.as_ref().map(|b| b.backup_path.clone());
            let backup_sha256 = report.backup.as_ref().map(|b| b.backup_sha256.clone());
            let backup_sidecar = report
                .backup
                .as_ref()
                .map(|b| b.sha256_sidecar_path.clone());
            let backup_bytes = report.backup.as_ref().map(|b| b.backup_bytes);

            let mut out = serde_json::json!({
                "success": true,
                "dryRun": false,
                "phase": "executed",
                "requestId": report.request_id,
                "scopeHash": report.scope_hash,
                "preserveUserEdited": report.preserve_user_edited,
                "tableCount": report.table_count,
                "totalRowsDeleted": report.total_rows,
                "factsUserEdited": report.counts.facts_user_edited,
                "factsUserEditedPreserved": report.counts.facts_user_edited_preserved,
                "counts": report.counts,
                "backupPath": backup_path,
                "backupSha256": backup_sha256,
                "backupSha256Sidecar": backup_sidecar,
                "backupBytes": backup_bytes,
                "walTruncated": report.wal_truncated,
            });
            if let (Some(warn), Some(obj)) = (warning, out.as_object_mut()) {
                obj.insert("warning".to_string(), Value::String(warn.to_string()));
            }
            Ok(out)
        }
        "memory:search_hybrid" => {
            let query_text = payload["query_text"]
                .as_str()
                .ok_or_else(|| "Missing 'query_text'".to_string())?
                .to_string();

            // Đây là command thô, chưa có identity đáng tin cậy phía server. Domain
            // do client tự khai không thể được dùng làm ranh giới conversation memory.
            let filter = parse_untrusted_memory_search_filter(&payload)?;

            let top_k = payload
                .get("top_k")
                .and_then(|v| v.as_u64())
                .map(|v| usize::try_from(v).unwrap_or(usize::MAX))
                .unwrap_or(5)
                .clamp(1, MAX_HYBRID_SEARCH_TOP_K);

            let dense_weight = match payload.get("dense_weight") {
                None | Some(Value::Null) => 1.0,
                Some(v) => {
                    let w = v.as_f64().ok_or_else(|| {
                        "Invalid 'dense_weight': expected finite number".to_string()
                    })?;
                    if !w.is_finite() || w < 0.0 {
                        return Err(
                            "Invalid 'dense_weight': must be a finite non-negative number"
                                .to_string(),
                        );
                    }
                    w
                }
            };
            let sparse_weight = match payload.get("sparse_weight") {
                None | Some(Value::Null) => 1.0,
                Some(v) => {
                    let w = v.as_f64().ok_or_else(|| {
                        "Invalid 'sparse_weight': expected finite number".to_string()
                    })?;
                    if !w.is_finite() || w < 0.0 {
                        return Err(
                            "Invalid 'sparse_weight': must be a finite non-negative number"
                                .to_string(),
                        );
                    }
                    w
                }
            };

            // `query_vector` là TUỲ CHỌN từ 22/07/2026. Bắt client tự cấp vector
            // 384 chiều là lý do trực tiếp khiến không client nào gọi được lệnh
            // này (UI không có embedder). Thiếu thì server tự embed query_text —
            // cùng đường `embed_query` mà RAG dùng, nên kết quả nhất quán.
            let query_vector = match payload["query_vector"].as_array() {
                Some(arr) if !arr.is_empty() => {
                    let mut v = Vec::with_capacity(arr.len());
                    for x in arr {
                        v.push(
                            x.as_f64()
                                .ok_or_else(|| "Invalid float in query_vector".to_string())?
                                as f32,
                        );
                    }
                    v
                }
                _ => {
                    let engine = state.embedder.clone().ok_or_else(|| {
                        "Thieu 'query_vector' va khong co model embedding de tu tinh. \
                      Tai model vao models/embedding/ (node scripts/fetch-embedding-model.mjs) \
                      hoac tu cap vector 384 chieu."
                            .to_string()
                    })?;
                    let q = query_text.clone();
                    tokio::task::spawn_blocking(move || engine.embed_query(&q))
                        .await
                        .map_err(|e| format!("Embedding task panicked: {}", e))??
                }
            };

            let results = tokio::task::spawn_blocking(move || {
                let conn = state
                    .db
                    .readers
                    .get()
                    .map_err(|e| format!("Failed to acquire read connection: {}", e))?;

                db::search_hybrid_vectors(
                    &conn,
                    &state.crypto,
                    &query_text,
                    &query_vector,
                    top_k,
                    &filter,
                    dense_weight,
                    sparse_weight,
                )
                .map_err(|e| format!("Hybrid search failed: {}", e))
            })
            .await
            .map_err(|e| format!("Blocking task panicked: {}", e))??;

            Ok(serde_json::to_value(results)
                .map_err(|e| format!("Failed to serialize hybrid search results: {e}"))?)
        }
        "memory:upsert_vector" => {
            let vec_id = payload["vecId"]
                .as_str()
                .ok_or_else(|| "Missing 'vecId'".to_string())?
                .to_string();
            let r#type = payload["type"]
                .as_str()
                .ok_or_else(|| "Missing 'type'".to_string())?
                .to_string();
            let content = payload["content"]
                .as_str()
                .ok_or_else(|| "Missing 'content'".to_string())?
                .to_string();

            let vector_val = payload["vector"]
                .as_array()
                .ok_or_else(|| "Missing 'vector'".to_string())?;
            let mut vector = Vec::with_capacity(vector_val.len());
            for v in vector_val {
                let f = v
                    .as_f64()
                    .ok_or_else(|| "Invalid float in vector".to_string())?
                    as f32;
                vector.push(f);
            }

            let domain = payload
                .get("domain")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let category = payload
                .get("category")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let trace_keywords_val = payload.get("traceKeywords").and_then(|v| v.as_array());
            let mut trace_keywords = Vec::new();
            if let Some(arr) = trace_keywords_val {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        trace_keywords.push(s.to_string());
                    }
                }
            }

            let file_target = payload
                .get("fileTarget")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let source_event_ids_val = payload.get("sourceEventIds").and_then(|v| v.as_array());
            let mut source_event_ids = Vec::new();
            if let Some(arr) = source_event_ids_val {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        source_event_ids.push(s.to_string());
                    }
                }
            }

            let crypto = state.crypto.clone();
            state
                .db
                .writer_actor
                .execute(move |conn| {
                    if conn.is_autocommit() {
                        let tx = conn
                            .unchecked_transaction()
                            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

                        db::upsert_vector(
                            &tx,
                            &crypto,
                            &vec_id,
                            &r#type,
                            &content,
                            &vector,
                            domain.as_deref(),
                            category.as_deref(),
                            Some(&trace_keywords),
                            file_target.as_deref(),
                            Some(&source_event_ids),
                        )
                        .map_err(|e| format!("Failed to upsert vector: {e}"))?;

                        tx.commit()
                            .map_err(|e| format!("Failed to commit transaction: {e}"))
                    } else {
                        db::upsert_vector(
                            conn,
                            &crypto,
                            &vec_id,
                            &r#type,
                            &content,
                            &vector,
                            domain.as_deref(),
                            category.as_deref(),
                            Some(&trace_keywords),
                            file_target.as_deref(),
                            Some(&source_event_ids),
                        )
                        .map_err(|e| format!("Failed to upsert vector: {e}"))
                    }
                })
                .await?;

            Ok(serde_json::json!({ "success": true }))
        }
        "memory:embedding_status" => {
            let (active_model_id, embedder_loaded) = match state.embedder.as_ref() {
                Some(emb) => (emb.model_id().to_string(), true),
                None => (crate::llm::embedder::active_embedding_model_id(), false),
            };
            let conn = state
                .db
                .readers
                .get()
                .map_err(|e| format!("DB pool error: {e}"))?;
            let inv = db::get_embedding_model_inventory_with_crypto(
                &conn,
                Some(&state.crypto),
                &active_model_id,
            )
            .map_err(|e| format!("Failed to inspect embedding inventory: {e}"))?;
            let models: Vec<Value> = inv
                .models
                .iter()
                .map(|(model_id, count)| {
                    serde_json::json!({
                        "modelId": model_id,
                        "count": count,
                    })
                })
                .collect();
            Ok(serde_json::json!({
                "activeModelId": inv.active_model_id,
                "embedderLoaded": embedder_loaded,
                "matchingVectors": inv.matching_vectors,
                "mismatchedVectors": inv.mismatched_vectors,
                "lockedVectors": inv.locked_vectors,
                "models": models,
            }))
        }
        "memory:reembed_mismatched" => {
            let Some(embedder) = state.embedder.as_ref().map(Arc::clone) else {
                return Err(
                    "Chưa nạp model embedding (models/embedding/); không thể nhúng lại vector."
                        .to_string(),
                );
            };
            let batch_size = payload
                .get("batchSize")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(db::DEFAULT_REEMBED_BATCH_SIZE)
                .clamp(1, db::MAX_REEMBED_BATCH_SIZE);
            let max_vectors = payload
                .get("maxVectors")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(128)
                .clamp(1, 2048);
            let max_duration_ms = payload
                .get("maxDurationMs")
                .and_then(Value::as_u64)
                .unwrap_or(15_000)
                .clamp(100, 60_000);
            let mut cursor_id = payload
                .get("afterId")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);

            let active_model_id = embedder.model_id().to_string();
            let started = std::time::Instant::now();
            let mut batches_run = 0usize;
            let mut total_scanned = 0usize;
            let mut total_reembedded = 0usize;
            let mut total_skipped_locked = 0usize;
            let mut remaining_mismatched = 0usize;

            let stopped_reason = loop {
                let remaining_budget = max_vectors.saturating_sub(total_scanned);
                if remaining_budget == 0 {
                    break "max_vectors_reached";
                }
                let step_limit = batch_size.min(remaining_budget);
                let crypto = state.crypto.clone();
                let emb = Arc::clone(&embedder);
                let after = cursor_id;
                let report = state
                    .db
                    .writer_actor
                    .execute(move |conn| {
                        db::reembed_mismatched_batch_after_with(
                            conn,
                            &crypto,
                            emb.model_id(),
                            step_limit,
                            after,
                            |text| emb.embed_passage(text),
                        )
                    })
                    .await?;

                batches_run += 1;
                total_scanned += report.scanned;
                total_reembedded += report.reembedded;
                total_skipped_locked += report.skipped_locked;
                remaining_mismatched = report.remaining_mismatched;
                cursor_id = report.last_scanned_id;

                if report.scanned < step_limit {
                    break "completed";
                }
                if total_scanned >= max_vectors {
                    break "max_vectors_reached";
                }
                if started.elapsed().as_millis() as u64 >= max_duration_ms {
                    break "time_budget_reached";
                }
                tokio::task::yield_now().await;
            };

            let elapsed_ms = started.elapsed().as_millis() as u64;
            let done = stopped_reason == "completed" || remaining_mismatched == 0;
            Ok(serde_json::json!({
                "success": true,
                "done": done,
                "activeModelId": active_model_id,
                "batchesRun": batches_run,
                "scanned": total_scanned,
                "reembedded": total_reembedded,
                "skippedLocked": total_skipped_locked,
                "remainingMismatched": remaining_mismatched,
                "lastScannedId": cursor_id,
                "elapsedMs": elapsed_ms,
                "stoppedReason": stopped_reason,
            }))
        }
        _ => Err(format!("Unknown command: {command}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::bitemporal::{
        BitemporalFact, FactOrigin, FactSensitivity, ingest_evidence_encrypted,
        insert_active_fact_with_options,
    };
    use std::sync::Arc;

    fn test_memory_state() -> Arc<AppState> {
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        let stt = tokio::sync::Mutex::new(crate::stt::SttManager::new("non-existent-model"));
        let llm = AppState::mock_llm();
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new("k57-pr4-test-key-32-bytes-minimum-ok"),
            stt,
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm,
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            embedder: crate::AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[test]
    fn owns_dung_tam_lenh_va_khong_om_lenh_khac() {
        assert_eq!(OWNED.len(), 21);
        for name in OWNED {
            assert!(owns(name));
        }
        // Bốn tên phẳng KHÔNG có tiền tố `memory:` — `strip_prefix` sẽ bỏ sót:
        assert!(owns("get_memory_data"));
        assert!(owns("delete_memory_fact"));
        assert!(owns("memory:update_fact"));
        assert!(owns("memory:preview_profile_block"));
        assert!(owns("memory:delete_conversation"));
        assert!(owns("memory:delete_subject"));
        assert!(owns("memory:sweep_retention"));
        assert!(owns("memory:embedding_status"));
        assert!(owns("memory:reembed_mismatched"));
        assert!(owns("memory:list_conversations"));
        assert!(owns("memory:get_conversation"));
        assert!(owns("memory:create_conversation"));
        assert!(owns("memory:set_conversation_pinned"));
        assert!(owns("memory:sweep_history_retention"));
        assert!(owns("memory:export_data"));
        assert!(owns("consolidate_memory"));
        assert!(owns("reset_memory"));
        // Nhưng không ôm lệnh của miền khác:
        assert!(!owns("get_tasks"));
    }

    #[tokio::test]
    async fn k57_pr4_set_update_supersede_preview_va_delete_tombstone_round_trip() {
        let state = test_memory_state();

        // 1. Tạo fact mới qua memory:set_fact (payload hồ sơ gọn -> origin = user_edited, mã hoá v2:)
        let created = handle(
            state.clone(),
            "memory:set_fact",
            serde_json::json!({
                "predicate": "works_at",
                "value": "Công ty Alpha",
                "category": "profile"
            }),
        )
        .await
        .expect("set_fact phai thanh cong");
        assert_eq!(created["success"], true);
        assert_eq!(created["origin"], "user_edited");
        let fact_id_1 = created["factId"].as_str().expect("factId").to_string();

        // Xác nhận ciphertext trên raw SQLite không lộ plaintext
        {
            let conn = state.db.readers.get().unwrap();
            let (raw_val, raw_obj): (String, String) = conn
                .query_row(
                    "SELECT value, object_value FROM facts WHERE fact_id = ?1",
                    [&fact_id_1],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert!(raw_val.starts_with("v2:"), "value phai ma hoa v2:");
            assert!(
                !raw_val.contains("Alpha") && raw_obj.is_empty(),
                "khong ro plaintext tren raw SQLite"
            );
        }

        // 2. Sửa fact bằng memory:update_fact -> supersede bitemporal + giữ key sạch
        let updated = handle(
            state.clone(),
            "memory:update_fact",
            serde_json::json!({
                "factId": fact_id_1,
                "value": "Công ty Beta",
                "category": "work"
            }),
        )
        .await
        .expect("update_fact phai thanh cong");
        assert_eq!(updated["success"], true);
        assert_eq!(updated["supersededFactId"], fact_id_1);
        assert_eq!(updated["origin"], "user_edited");
        let fact_id_2 = updated["factId"].as_str().expect("new factId").to_string();
        assert_ne!(fact_id_1, fact_id_2);

        // 3. get_memory_data chỉ trả fact active duy nhất, có supersededCount = 1 và inPromptProfile = true
        let data = handle(state.clone(), "get_memory_data", serde_json::json!({}))
            .await
            .expect("get_memory_data");
        let facts = data["facts"].as_array().unwrap();
        assert_eq!(facts.len(), 1, "khong tra fact cu da supersede");
        assert_eq!(facts[0]["factId"], fact_id_2);
        assert_eq!(facts[0]["key"], "personal:user:works_at");
        assert_eq!(facts[0]["value"], "Công ty Beta");
        assert_eq!(facts[0]["origin"], "user_edited");
        assert_eq!(facts[0]["inPromptProfile"], true);
        assert_eq!(facts[0]["supersededCount"], 1);

        // 4. memory:preview_profile_block chỉ đọc và phản ánh đúng giá trị mới nhất Beta (không có Alpha)
        let preview = handle(
            state.clone(),
            "memory:preview_profile_block",
            serde_json::json!({}),
        )
        .await
        .expect("preview_profile_block");
        let block = preview["block"].as_str().expect("preview block phai co");
        assert!(block.contains("<user_profile>") && block.contains("</user_profile>"));
        assert!(block.contains("Công ty Beta"));
        assert!(!block.contains("Công ty Alpha"));
        assert!(preview["charCount"].as_u64().unwrap() > 0);
        assert_eq!(
            preview["maxChars"].as_u64().unwrap() as usize,
            crate::llm::prompt::profile_block::MAX_USER_PROFILE_CHARS
        );
        assert!(preview["estimatedTokens"].as_u64().unwrap() > 0);

        // 5. Gắn bằng chứng + xoá bằng delete_memory_fact (dryRun trước, xoá thật sau -> tombstone evidence_log)
        let ev_id = {
            let conn = state.db.writer.get().unwrap();
            let eid = ingest_evidence_encrypted(
                &conn,
                &state.crypto,
                "Tôi chuyển sang Công ty Beta",
                "conversation_turn",
                Some("sess-1"),
                Some("turn-1"),
                "Owner",
                "tauri",
                "Trusted",
                1_700_000_000_000,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO fact_evidence (fact_id, evidence_id, confidence_weight, extracted_at)
                 VALUES (?1, ?2, 1.0, 1700000000000)",
                rusqlite::params![&fact_id_2, &eid],
            )
            .unwrap();
            eid
        };

        let dry = handle(
            state.clone(),
            "delete_memory_fact",
            serde_json::json!({ "factId": fact_id_2, "dryRun": true }),
        )
        .await
        .expect("dryRun delete");
        assert_eq!(dry["dryRun"], true);
        assert_eq!(dry["wouldDeleteFacts"], 1);
        assert_eq!(dry["wouldDeleteEvidenceLinks"], 1);

        let deleted = handle(
            state.clone(),
            "delete_memory_fact",
            serde_json::json!({ "factId": fact_id_2 }),
        )
        .await
        .expect("delete thật");
        assert_eq!(deleted["success"], true);
        assert_eq!(deleted["deletedFacts"], 1);
        assert_eq!(deleted["deletedEvidenceLinks"], 1);
        assert_eq!(deleted["tombstonedEvidence"], 1);

        // evidence_log phải vẫn còn hàng (append-only) nhưng đã được tombstone
        let tomb_reason: Option<String> = state
            .db
            .readers
            .get()
            .unwrap()
            .query_row(
                "SELECT tombstone_reason FROM evidence_log WHERE evidence_id = ?1",
                [&ev_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tomb_reason.as_deref(), Some("user_deleted_fact"));
    }

    #[tokio::test]
    async fn k57_pr4_update_fact_fail_closed_khi_locked() {
        let state = test_memory_state();
        let wrong_crypto =
            crate::crypto::EncryptionEngine::new("different-key-causes-locked-fact-1234");
        let locked_cipher = wrong_crypto.encrypt("bí mật khoá khác").unwrap();

        let locked_id = {
            let conn = state.db.writer.get().unwrap();
            let bf = BitemporalFact {
                fact_id: "fact_locked_1".to_string(),
                subject: "user".to_string(),
                predicate: "lives_in".to_string(),
                value: locked_cipher,
                object_value: String::new(),
                scope: "personal".to_string(),
                origin: FactOrigin::Explicit,
                confidence: 1.0,
                importance: 7,
                sensitivity: FactSensitivity::Private,
                valid_from: 1_700_000_000_000,
                valid_to: None,
                recorded_at: 1_700_000_000_000,
                expired_at: None,
                superseded_by: None,
                reason: None,
                supersede_reason: None,
                category: Some("profile".to_string()),
                key: Some("personal:user:lives_in".to_string()),
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
            };
            insert_active_fact_with_options(&conn, &bf, None, None).unwrap()
        };

        let err = handle(
            state.clone(),
            "memory:update_fact",
            serde_json::json!({
                "factId": locked_id,
                "value": "Đà Nẵng"
            }),
        )
        .await
        .expect_err("phai tu choi sua fact dang khoa");
        assert!(
            err.contains("KHOÁ"),
            "thong bao phai neu ro trang thai KHOÁ: {err}"
        );

        // Bản ghi locked vẫn phải active nguyên vẹn (không bị supersede)
        let active_count: i64 = state
            .db
            .readers
            .get()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM facts WHERE fact_id = 'fact_locked_1' AND valid_to IS NULL AND expired_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active_count, 1);
    }

    #[tokio::test]
    async fn k57_pr4_get_memory_data_danh_dau_secret_khong_vao_prompt() {
        let state = test_memory_state();
        let created = handle(
            state.clone(),
            "memory:set_fact",
            serde_json::json!({
                "predicate": "phone_number",
                "value": "0901234567",
                "sensitivity": "sensitive_pii"
            }),
        )
        .await
        .expect("set secret fact");
        assert_eq!(created["success"], true);

        let data = handle(state.clone(), "get_memory_data", serde_json::json!({}))
            .await
            .unwrap();
        let facts = data["facts"].as_array().unwrap();
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0]["inPromptProfile"], false);

        let preview = handle(
            state.clone(),
            "memory:preview_profile_block",
            serde_json::json!({}),
        )
        .await
        .unwrap();
        if let Some(b) = preview["block"].as_str() {
            assert!(
                !b.contains("0901234567"),
                "PII Secret tuyet doi khong vao preview"
            );
        }
    }

    fn test_memory_state_on_disk(db_path: &std::path::Path) -> Arc<AppState> {
        let db = crate::db::DatabasePool::new(db_path.to_str().unwrap()).expect("file db");
        let stt = tokio::sync::Mutex::new(crate::stt::SttManager::new("non-existent-model"));
        let llm = AppState::mock_llm();
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new("k225-reset-test-key-32-bytes-ok!!"),
            stt,
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm,
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            embedder: crate::AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[tokio::test]
    async fn k225_reset_memory_two_phase_flow_backup_restore_and_negative_controls() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("liva_memory.db");
        let state = test_memory_state_on_disk(&db_path);

        // Nạp fact (user_edited) + conversation + evidence_log + session_events
        let _ = handle(
            state.clone(),
            "memory:set_fact",
            serde_json::json!({
                "predicate": "favorite_drink",
                "value": "Trà sen",
                "category": "profile"
            }),
        )
        .await
        .expect("set_fact");
        let _ = handle(
            state.clone(),
            "memory:create_conversation",
            serde_json::json!({ "title": "Hội thoại K225", "channel": "dashboard" }),
        )
        .await
        .expect("create_conversation");
        state
            .db
            .writer_actor
            .execute(|conn| {
                conn.execute(
                    "INSERT INTO evidence_log (evidence_id, content, blake3_hash)
                     VALUES ('ev_k225', 'Bang chung goc K225', 'b3_k225')",
                    [],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO session_events (session_id, event_seq, event_type, payload, created_at)
                     VALUES ('s_k225', 1, 'turn', '{}', 1000)",
                    [],
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            })
            .await
            .expect("seed extra tables");

        // NC1: Cốc ở chế độ khách (QD-COC-KHACH-1312) bị từ chối ở cả Pha 1 và Pha 2
        let err_cup = authorize_reset_memory_payload(
            &serde_json::json!({ "channel": "cup_guest", "dryRun": true }),
            crate::commands::config::CupMemoryMode::Guest,
        )
        .expect_err("coc che do khach phai bi tu choi");
        assert!(err_cup.contains("QD-COC-KHACH-1312"), "{err_cup}");

        let err_cup_cmd = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({ "channel": "cup", "dryRun": true }),
        )
        .await
        .expect_err("lenh tu kenh cup phai bi tu choi");
        assert!(
            err_cup_cmd.contains("QD-COC-KHACH-1312") || err_cup_cmd.contains("Dashboard"),
            "{err_cup_cmd}"
        );

        // NC2: Gọi Pha 2 bỏ qua Pha 1 (thiếu token) -> bị từ chối, không xoá dữ liệu
        let err_no_token = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({ "dryRun": false, "confirmPhrase": "XOA TOAN BO" }),
        )
        .await
        .expect_err("thieu confirmationToken phai bi tu choi");
        assert!(err_no_token.contains("confirmationToken"), "{err_no_token}");

        // Pha 1 (mặc định fail-closed khi không truyền dryRun): xem trước số dòng thật
        let preview = handle(state.clone(), "reset_memory", serde_json::json!({}))
            .await
            .expect("preview phase 1");
        assert_eq!(preview["success"], true);
        assert_eq!(preview["dryRun"], true);
        assert_eq!(preview["phase"], "preview");
        assert_eq!(preview["tableCount"], 28);
        assert_eq!(preview["factsUserEdited"], 1);
        assert!(preview["totalRows"].as_i64().unwrap() >= 4);
        let token = preview["confirmationToken"]
            .as_str()
            .expect("confirmationToken")
            .to_string();
        assert!(token.starts_with("rst_"));

        // NC3: Sai cụm từ xác nhận -> bị từ chối, không tiêu thụ/không xoá dữ liệu
        let err_bad_phrase = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({
                "dryRun": false,
                "confirmationToken": token,
                "confirmPhrase": "xoa tam"
            }),
        )
        .await
        .expect_err("sai cum xac nhan phai bi tu choi");
        assert!(err_bad_phrase.contains("XOA TOAN BO"), "{err_bad_phrase}");

        // NC4: TOCTOU — Pha 2 đổi `preserveUserEdited` khác Pha 1 -> bị từ chối
        let err_mismatch_opt = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({
                "dryRun": false,
                "confirmationToken": token,
                "confirmPhrase": "XOA TOAN BO",
                "preserveUserEdited": true
            }),
        )
        .await
        .expect_err("doi preserveUserEdited giua pha 1 va pha 2 phai bi tu choi");
        assert!(
            err_mismatch_opt.contains("preserveUserEdited"),
            "{err_mismatch_opt}"
        );

        // Pha 2 hợp lệ: sao lưu SHA-256 + xoá sạch toàn bộ 28/28 bảng
        let executed = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({
                "dryRun": false,
                "confirmationToken": token,
                "confirmPhrase": "xoa toan bo"
            }),
        )
        .await
        .expect("execute phase 2");
        assert_eq!(executed["success"], true);
        assert_eq!(executed["dryRun"], false);
        assert_eq!(executed["phase"], "executed");
        assert_eq!(executed["tableCount"], 28);
        let bak_path = executed["backupPath"].as_str().expect("backupPath");
        let bak_sha = executed["backupSha256"].as_str().expect("backupSha256");
        assert_eq!(bak_sha.len(), 64);
        assert!(std::path::Path::new(bak_path).is_file());

        // Kiểm chứng dữ liệu đã về 0 trên toàn bộ 28 bảng
        {
            let conn = state.db.readers.get().unwrap();
            for table in crate::db::MEMORY_RESET_TABLES {
                let n: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap();
                assert_eq!(n, 0, "bang {table} phai bang 0 sau Pha 2");
            }
        }

        // NC5: Tái sử dụng token đã tiêu thụ -> bị từ chối
        let err_replay = handle(
            state.clone(),
            "reset_memory",
            serde_json::json!({
                "dryRun": false,
                "confirmationToken": token,
                "confirmPhrase": "XOA TOAN BO"
            }),
        )
        .await
        .expect_err("tai su dung token da dung phai bi tu choi");
        assert!(err_replay.contains("không hợp lệ"), "{err_replay}");
    }

    #[tokio::test]
    async fn ld02_07_memory_bounds_hybrid_search_weights_and_get_memory_data_facts() {
        let state = test_memory_state();
        let err_weight = handle(
            state.clone(),
            "memory:search_hybrid",
            serde_json::json!({
                "query_text": "hello",
                "query_vector": [0.1, 0.2],
                "filter": { "type": "fact" },
                "top_k": 5,
                "dense_weight": -1.0
            }),
        )
        .await
        .expect_err("LD02-07: dense_weight âm phải trả Err");
        assert!(
            err_weight.contains("dense_weight"),
            "LD02-07: lỗi phải nêu dense_weight, nhận: {err_weight}"
        );

        let src = include_str!("memory.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap_or(src);
        assert!(
            prod.contains("MAX_MEMORY_DATA_FACTS"),
            "LD02-07: get_memory_data phải đặt LIMIT MAX_MEMORY_DATA_FACTS cho truy vấn facts"
        );
        assert!(
            prod.contains("MAX_HYBRID_SEARCH_TOP_K"),
            "LD02-07: memory:search_hybrid phải kẹp top_k theo MAX_HYBRID_SEARCH_TOP_K"
        );
        let export_src = include_str!("memory_export.rs");
        let export_prod = export_src
            .split("#[cfg(test)]")
            .next()
            .unwrap_or(export_src);
        assert!(
            export_prod.contains("MAX_EXPORT_TOTAL_MESSAGES"),
            "LD02-07: memory_export phải có trần tổng số tin nhắn MAX_EXPORT_TOTAL_MESSAGES"
        );
    }
}
