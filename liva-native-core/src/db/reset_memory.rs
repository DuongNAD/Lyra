//! K225 (`XOA-TOAN-BO-KY-UC`, an ninh): xoá toàn bộ ký ức nguyên tử với sao lưu
//! tự động có SHA-256 **trước** khi xoá.
//!
//! Kế hoạch thiết kế chi tiết tại `test_runs/liva-mac_K225_KE_HOACH.md` (PR 1).
//!
//! ## Tóm tắt bất biến bảo mật
//! - Tự kiểm kê đủ **43** bảng của `liva-native-core/src/db.rs` (schema v21):
//!   - **28** bảng ký ức/hội thoại/ngữ cảnh thuộc phạm vi xoá (`MEMORY_RESET_TABLES`);
//!   - **6** bảng kiểm toán & chốt an ninh bắt buộc giữ nguyên (`PRESERVED_AUDIT_AND_SECURITY_TABLES`);
//!   - **9** bảng công cụ người dùng & telemetry kỹ thuật giữ nguyên (`PRESERVED_OPERATIONAL_TABLES`).
//! - **Fail-closed sao lưu trước khi xoá**: tạo ảnh chụp SQLite độc lập bằng `VACUUM INTO`
//!   (dùng lại đường `main_db_file_path` + `VACUUM INTO` của K170-3), xác minh `PRAGMA quick_check == "ok"`,
//!   tính SHA-256 stream, ghi sidecar `.sha256` và siết quyền tệp `0o600` (Unix). Bất kỳ lỗi nào ở
//!   khâu sao lưu đều dừng ngay trước khi mở giao dịch xoá (**0 dòng bị xoá**).
//! - **Một giao dịch `IMMEDIATE` duy nhất**: bật `PRAGMA foreign_keys = ON` + `PRAGMA secure_delete = ON`,
//!   tạm tháo và **tái tạo nguyên văn** trigger `trg_evidence_log_immutable_delete` ngay trong cùng
//!   giao dịch (rollback tự khôi phục cả dữ liệu lẫn trigger nếu lỗi), kiểm `exact_delete` từng bảng,
//!   chạy `PRAGMA foreign_key_check`, ghi 1 dòng kiểm toán không-PII vào `deletion_audit`.
//! - Sau `COMMIT`: gọi `mark_facts_mutated()` + `mark_l3_graph_mutated()` và `PRAGMA wal_checkpoint(TRUNCATE)`.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Mặc định cho câu hỏi chờ chủ dự án `CD-22` (`test_runs/BANG_CHO_CHU_DU_AN_2026-12-13.md`):
/// - `false` (Phương án (a) — đề xuất mặc định PR 1): xoá sạch toàn bộ 28/28 bảng ký ức kể cả
///   fact `origin = 'user_edited'` sau khi đã tạo bản sao lưu SHA-256 và qua xác nhận hai pha.
/// - Nếu chủ dự án chốt phương án (b), chỉ cần đổi hằng số này thành `true`.
pub const DEFAULT_PRESERVE_USER_EDITED: bool = false;

/// Cụm từ xác nhận chuẩn hiển thị cho người dùng tiếng Việt ở Pha 2.
pub const REQUIRED_CONFIRM_PHRASE_VI: &str = "XOA TOAN BO";

/// Danh sách chính xác **28** bảng ký ức & hội thoại thuộc phạm vi xoá của `reset_memory`,
/// xếp đúng thứ tự tôn trọng mọi khoá ngoại và bảng ảo.
pub const MEMORY_RESET_TABLES: &[&str] = &[
    "fact_evidence",
    "facts_fts",
    "facts_locked_backup",
    "facts_history",
    "memory_conflict_queue",
    "markdown_sync_state",
    "facts",
    "evidence_log",
    "vectors_fts",
    "vec_idx",
    "vectors_meta",
    "vector_dlq",
    "l3_edges",
    "l3_nodes",
    "conversation_messages",
    "conversations",
    "dlq_consolidation",
    "consolidation_checkpoints",
    "events",
    "turn_layer_nodes",
    "turn_ledger",
    "agent_checkpoints",
    "session_events",
    "session_checkpoints",
    "personality_state",
    "daily_briefings",
    "lyra_reports",
    "visual_observations",
];

/// **6** bảng kiểm toán & chốt an ninh bắt buộc GIỮ NGUYÊN khi chạy `reset_memory`.
pub const PRESERVED_AUDIT_AND_SECURITY_TABLES: &[&str] = &[
    "deletion_audit",
    "audit_hash_chain",
    "action_audit_ledger",
    "idempotency_records",
    "artifact_trust_cache",
    "visual_consent_guard",
];

/// **9** bảng công cụ người dùng & telemetry kỹ thuật GIỮ NGUYÊN khi chạy `reset_memory`.
pub const PRESERVED_OPERATIONAL_TABLES: &[&str] = &[
    "tasks",
    "timers",
    "contacts",
    "message_outbox",
    "skills",
    "skill_versions",
    "skill_signals",
    "turn_events",
    "turn_telemetry",
];

/// Nguyên văn SQL định nghĩa trigger chặn `DELETE` trực tiếp trên `evidence_log`
/// (khớp từng ký tự với `liva-native-core/src/db.rs` Migration 11).
const EVIDENCE_LOG_IMMUTABLE_DELETE_TRIGGER_SQL: &str = "
CREATE TRIGGER IF NOT EXISTS trg_evidence_log_immutable_delete
BEFORE DELETE ON evidence_log
BEGIN
    SELECT RAISE(FAIL, 'LIVA Storage Invariant Violation: evidence_log is append-only immutable. DELETE is prohibited.');
END;
";

/// Biên nhận sao lưu SQLite kèm mã kiểm tra SHA-256.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupReceipt {
    pub backup_path: String,
    pub backup_sha256: String,
    pub sha256_sidecar_path: String,
    pub backup_bytes: u64,
}

/// Bộ đếm chính xác cho toàn bộ 28 bảng thuộc phạm vi `reset_memory`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MemoryResetCounts {
    pub fact_evidence: i64,
    pub facts_fts: i64,
    pub facts_locked_backup: i64,
    pub facts_history: i64,
    pub memory_conflict_queue: i64,
    pub markdown_sync_state: i64,
    pub facts: i64,
    pub evidence_log: i64,
    pub vectors_fts: i64,
    pub vec_idx: i64,
    pub vectors_meta: i64,
    pub vector_dlq: i64,
    pub l3_edges: i64,
    pub l3_nodes: i64,
    pub conversation_messages: i64,
    pub conversations: i64,
    pub dlq_consolidation: i64,
    pub consolidation_checkpoints: i64,
    pub events: i64,
    pub turn_layer_nodes: i64,
    pub turn_ledger: i64,
    pub agent_checkpoints: i64,
    pub session_events: i64,
    pub session_checkpoints: i64,
    pub personality_state: i64,
    pub daily_briefings: i64,
    pub lyra_reports: i64,
    pub visual_observations: i64,
    /// Số dòng `facts` có `origin = 'user_edited'` tại thời điểm đếm.
    #[serde(default)]
    pub facts_user_edited: i64,
    /// Số dòng `facts` `user_edited` được giữ lại (khi `preserve_user_edited == true`).
    #[serde(default)]
    pub facts_user_edited_preserved: i64,
}

impl MemoryResetCounts {
    /// Tổng số dòng bị ảnh hưởng trên cả 28 bảng (không tính cột phụ `facts_user_edited*`).
    pub fn total_rows(&self) -> i64 {
        self.fact_evidence
            + self.facts_fts
            + self.facts_locked_backup
            + self.facts_history
            + self.memory_conflict_queue
            + self.markdown_sync_state
            + self.facts
            + self.evidence_log
            + self.vectors_fts
            + self.vec_idx
            + self.vectors_meta
            + self.vector_dlq
            + self.l3_edges
            + self.l3_nodes
            + self.conversation_messages
            + self.conversations
            + self.dlq_consolidation
            + self.consolidation_checkpoints
            + self.events
            + self.turn_layer_nodes
            + self.turn_ledger
            + self.agent_checkpoints
            + self.session_events
            + self.session_checkpoints
            + self.personality_state
            + self.daily_briefings
            + self.lyra_reports
            + self.visual_observations
    }

    /// Xuất bản đồ `tên_bảng -> số_dòng` cho đủ 28 bảng.
    pub fn per_table_map(&self) -> BTreeMap<&'static str, i64> {
        BTreeMap::from([
            ("fact_evidence", self.fact_evidence),
            ("facts_fts", self.facts_fts),
            ("facts_locked_backup", self.facts_locked_backup),
            ("facts_history", self.facts_history),
            ("memory_conflict_queue", self.memory_conflict_queue),
            ("markdown_sync_state", self.markdown_sync_state),
            ("facts", self.facts),
            ("evidence_log", self.evidence_log),
            ("vectors_fts", self.vectors_fts),
            ("vec_idx", self.vec_idx),
            ("vectors_meta", self.vectors_meta),
            ("vector_dlq", self.vector_dlq),
            ("l3_edges", self.l3_edges),
            ("l3_nodes", self.l3_nodes),
            ("conversation_messages", self.conversation_messages),
            ("conversations", self.conversations),
            ("dlq_consolidation", self.dlq_consolidation),
            ("consolidation_checkpoints", self.consolidation_checkpoints),
            ("events", self.events),
            ("turn_layer_nodes", self.turn_layer_nodes),
            ("turn_ledger", self.turn_ledger),
            ("agent_checkpoints", self.agent_checkpoints),
            ("session_events", self.session_events),
            ("session_checkpoints", self.session_checkpoints),
            ("personality_state", self.personality_state),
            ("daily_briefings", self.daily_briefings),
            ("lyra_reports", self.lyra_reports),
            ("visual_observations", self.visual_observations),
        ])
    }
}

/// Báo cáo kết quả Pha 1 (`dry_run: true`) hoặc Pha 2 (`dry_run: false`) của `reset_memory`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryResetReport {
    pub request_id: String,
    pub scope_hash: String,
    pub dry_run: bool,
    pub preserve_user_edited: bool,
    pub table_count: usize,
    pub total_rows: i64,
    pub counts: MemoryResetCounts,
    pub backup: Option<BackupReceipt>,
    pub wal_truncated: bool,
}

/// Kiểm tra cụm từ xác nhận Pha 2 (không phân biệt hoa/thường sau `trim()`).
/// Chấp nhận bản tiếng Việt không dấu/có dấu và bản tiếng Anh rõ nghĩa.
pub fn is_valid_confirm_phrase(raw: &str) -> bool {
    let normalized = raw.trim().to_uppercase();
    matches!(
        normalized.as_str(),
        "XOA TOAN BO" | "XOÁ TOÀN BỘ" | "XÓA TOÀN BỘ" | "DELETE ALL"
    )
}

fn reset_scope_hash() -> String {
    let mut digest = Sha256::new();
    digest.update(b"liva-memory-reset-v1\0local");
    hex::encode(digest.finalize())
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn now_utc_compact_stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Chuyển đổi lịch dân dụng UTC chuẩn từ ngày epoch (thuật toán Howard Hinnant)
    // mà không cần kéo thêm crate `chrono`.
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z")
}

/// Tính SHA-256 stream của một tệp trên đĩa (trả 64 ký tự hex thường).
pub fn compute_file_sha256(path: &Path) -> Result<(String, u64), String> {
    let file = File::open(path).map_err(|e| {
        format!(
            "không mở được tệp sao lưu để tính SHA-256 ({}): {e}",
            path.display()
        )
    })?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total_bytes: u64 = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("lỗi đọc tệp sao lưu khi tính SHA-256: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total_bytes += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), total_bytes))
}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("không siết được quyền 0600 cho {}: {e}", path.display()))
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn verify_sqlite_backup_readable(backup_path: &Path) -> Result<(), String> {
    // 1. Kiểm 16 byte đầu tiên là header chuẩn của SQLite 3.
    {
        let mut f = File::open(backup_path).map_err(|e| {
            format!(
                "không mở được bản sao lưu để kiểm header SQLite ({}): {e}",
                backup_path.display()
            )
        })?;
        let mut header = [0u8; 16];
        f.read_exact(&mut header)
            .map_err(|e| format!("bản sao lưu quá ngắn hoặc không đọc được header SQLite: {e}"))?;
        if &header != b"SQLite format 3\0" {
            return Err("tệp sao lưu không mang định dạng SQLite 3 hợp lệ".to_string());
        }
    }

    // 2. Mở ở chế độ READ_ONLY tuyệt đối (không làm thay đổi 1 byte nào sau khi đã tính SHA-256),
    //    kiểm tra B-tree qua PRAGMA quick_check trên các bảng lõi và đọc thử các bảng ảo FTS5.
    liva_storage::register_sqlite_vec()
        .map_err(|e| format!("không nạp được sqlite-vec để kiểm tra bản sao lưu: {e}"))?;
    let check_conn = Connection::open_with_flags(
        backup_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| {
        format!(
            "không mở lại được bản sao lưu SQLite để xác minh ({}): {e}",
            backup_path.display()
        )
    })?;
    let _ = crate::db::load_sqlite_vec(&check_conn);

    let user_ver: i64 = check_conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("không đọc được PRAGMA user_version từ bản sao lưu: {e}"))?;
    if user_ver <= 0 {
        return Err(format!(
            "bản sao lưu có PRAGMA user_version không hợp lệ ({user_ver})"
        ));
    }

    for tbl in ["facts", "events", "evidence_log", "deletion_audit"] {
        let status: String = check_conn
            .query_row(&format!("PRAGMA quick_check({tbl})"), [], |row| row.get(0))
            .map_err(|e| format!("PRAGMA quick_check({tbl}) thất bại trên bản sao lưu: {e}"))?;
        if !status.eq_ignore_ascii_case("ok") {
            return Err(format!(
                "bản sao lưu không đạt PRAGMA quick_check({tbl}) (trả '{status}')"
            ));
        }
    }
    for vtbl in ["facts_fts", "vectors_fts", "vec_idx"] {
        let _: i64 = check_conn
            .query_row(&format!("SELECT COUNT(*) FROM {vtbl}"), [], |row| {
                row.get(0)
            })
            .map_err(|e| format!("không đọc được bảng ảo {vtbl} trong bản sao lưu: {e}"))?;
    }
    Ok(())
}

/// Tạo bản sao lưu SQLite độc lập kèm SHA-256 **trước** khi xoá (fail-closed).
///
/// Dùng lại `main_db_file_path` + `VACUUM INTO` của K170-3 (`db/l3_crypto.rs`).
/// Nếu bất kỳ bước nào thất bại (không xác định được thư mục sao lưu, `VACUUM INTO` lỗi,
/// tệp rỗng, `PRAGMA quick_check` lỗi, không ghi được sidecar `.sha256`), trả `Err` để
/// người gọi dừng hoàn toàn trước khi đụng bất kỳ dòng dữ liệu nào.
pub fn create_verified_pre_reset_backup(
    conn: &Connection,
    explicit_backup_dir: Option<&Path>,
) -> Result<BackupReceipt, String> {
    if !conn.is_autocommit() {
        return Err(
            "không thể tạo bản sao lưu VACUUM INTO bên trong giao dịch đang mở".to_string(),
        );
    }

    let backup_dir: PathBuf = match explicit_backup_dir {
        Some(dir) => dir.to_path_buf(),
        None => {
            let db_file = crate::db::l3_crypto::main_db_file_path(conn)
                .map_err(|e| format!("không truy vấn được đường dẫn tệp DB nguồn: {e}"))?
                .ok_or_else(|| {
                    "từ chối xoá fail-closed: DB hiện tại không gắn với tệp đĩa (ví dụ :memory:) \
                     và không có thư mục sao lưu hợp lệ để tạo bản sao lưu SHA-256 trước khi xoá"
                        .to_string()
                })?;
            let parent = Path::new(&db_file)
                .parent()
                .ok_or_else(|| format!("không xác định được thư mục cha của tệp DB '{db_file}'"))?;
            parent.join("backups")
        }
    };

    if backup_dir.exists() && !backup_dir.is_dir() {
        return Err(format!(
            "đường dẫn thư mục sao lưu không phải thư mục hợp lệ: {}",
            backup_dir.display()
        ));
    }
    fs::create_dir_all(&backup_dir).map_err(|e| {
        format!(
            "không tạo được thư mục sao lưu '{}': {e}",
            backup_dir.display()
        )
    })?;

    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let stamp = now_utc_compact_stamp();
    let filename = format!("memory-pre-reset-{stamp}-{short_id}.sqlite.bak");
    let backup_path = backup_dir.join(&filename);
    let sidecar_path = backup_dir.join(format!("{filename}.sha256"));
    let backup_path_str = backup_path
        .to_str()
        .ok_or_else(|| "đường dẫn sao lưu không phải UTF-8 hợp lệ".to_string())?
        .to_string();

    if let Err(e) = conn.execute("VACUUM INTO ?1", [&backup_path_str]) {
        let _ = fs::remove_file(&backup_path);
        return Err(format!("sao lưu VACUUM INTO thất bại: {e}"));
    }

    if let Err(e) = restrict_file_permissions(&backup_path) {
        let _ = fs::remove_file(&backup_path);
        return Err(e);
    }

    let (backup_sha256, backup_bytes) = match compute_file_sha256(&backup_path) {
        Ok((_, 0)) => {
            let _ = fs::remove_file(&backup_path);
            return Err("tệp sao lưu tạo ra có kích thước 0 byte".to_string());
        }
        Ok((sha, len)) => (sha, len),
        Err(e) => {
            let _ = fs::remove_file(&backup_path);
            return Err(e);
        }
    };

    if let Err(e) = verify_sqlite_backup_readable(&backup_path) {
        let _ = fs::remove_file(&backup_path);
        return Err(e);
    }

    let sidecar_content = format!("{backup_sha256}  {filename}\n");
    if let Err(e) = fs::write(&sidecar_path, sidecar_content.as_bytes()) {
        let _ = fs::remove_file(&backup_path);
        let _ = fs::remove_file(&sidecar_path);
        return Err(format!(
            "không ghi được tệp kiểm tra SHA-256 '{}': {e}",
            sidecar_path.display()
        ));
    }
    if let Err(e) = restrict_file_permissions(&sidecar_path) {
        let _ = fs::remove_file(&backup_path);
        let _ = fs::remove_file(&sidecar_path);
        return Err(e);
    }

    let sidecar_str = sidecar_path.to_string_lossy().into_owned();
    tracing::info!(
        backup = %backup_path_str,
        sha256 = %backup_sha256,
        bytes = backup_bytes,
        "reset_memory: đã tạo và xác minh bản sao lưu trước khi xoá"
    );

    Ok(BackupReceipt {
        backup_path: backup_path_str,
        backup_sha256,
        sha256_sidecar_path: sidecar_str,
        backup_bytes,
    })
}

fn scalar_count(tx: &Transaction<'_>, table: &str) -> Result<i64, rusqlite::Error> {
    tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get(0)
    })
}

fn collect_counts(
    tx: &Transaction<'_>,
    preserve_user_edited: bool,
) -> Result<MemoryResetCounts, rusqlite::Error> {
    let facts_user_edited: i64 = tx.query_row(
        "SELECT COUNT(*) FROM facts WHERE origin = 'user_edited'",
        [],
        |row| row.get(0),
    )?;
    let (facts, facts_fts, facts_locked_backup, facts_user_edited_preserved) =
        if preserve_user_edited {
            let del_facts: i64 = tx.query_row(
                "SELECT COUNT(*) FROM facts WHERE COALESCE(origin, '') != 'user_edited'",
                [],
                |row| row.get(0),
            )?;
            let del_facts_fts: i64 = tx.query_row(
                "SELECT COUNT(*) FROM facts_fts
                 WHERE fact_id NOT IN (
                     SELECT fact_id FROM facts WHERE origin = 'user_edited'
                 )",
                [],
                |row| row.get(0),
            )?;
            let del_locked: i64 = tx.query_row(
                "SELECT COUNT(*) FROM facts_locked_backup
                 WHERE key NOT IN (
                     SELECT key FROM facts WHERE origin = 'user_edited' AND key IS NOT NULL
                 )",
                [],
                |row| row.get(0),
            )?;
            (del_facts, del_facts_fts, del_locked, facts_user_edited)
        } else {
            (
                scalar_count(tx, "facts")?,
                scalar_count(tx, "facts_fts")?,
                scalar_count(tx, "facts_locked_backup")?,
                0,
            )
        };

    Ok(MemoryResetCounts {
        fact_evidence: scalar_count(tx, "fact_evidence")?,
        facts_fts,
        facts_locked_backup,
        facts_history: scalar_count(tx, "facts_history")?,
        memory_conflict_queue: scalar_count(tx, "memory_conflict_queue")?,
        markdown_sync_state: scalar_count(tx, "markdown_sync_state")?,
        facts,
        evidence_log: scalar_count(tx, "evidence_log")?,
        vectors_fts: scalar_count(tx, "vectors_fts")?,
        vec_idx: scalar_count(tx, "vec_idx")?,
        vectors_meta: scalar_count(tx, "vectors_meta")?,
        vector_dlq: scalar_count(tx, "vector_dlq")?,
        l3_edges: scalar_count(tx, "l3_edges")?,
        l3_nodes: scalar_count(tx, "l3_nodes")?,
        conversation_messages: scalar_count(tx, "conversation_messages")?,
        conversations: scalar_count(tx, "conversations")?,
        dlq_consolidation: scalar_count(tx, "dlq_consolidation")?,
        consolidation_checkpoints: scalar_count(tx, "consolidation_checkpoints")?,
        events: scalar_count(tx, "events")?,
        turn_layer_nodes: scalar_count(tx, "turn_layer_nodes")?,
        turn_ledger: scalar_count(tx, "turn_ledger")?,
        agent_checkpoints: scalar_count(tx, "agent_checkpoints")?,
        session_events: scalar_count(tx, "session_events")?,
        session_checkpoints: scalar_count(tx, "session_checkpoints")?,
        personality_state: scalar_count(tx, "personality_state")?,
        daily_briefings: scalar_count(tx, "daily_briefings")?,
        lyra_reports: scalar_count(tx, "lyra_reports")?,
        visual_observations: scalar_count(tx, "visual_observations")?,
        facts_user_edited,
        facts_user_edited_preserved,
    })
}

fn mismatch_err(table: &str, expected: i64, deleted: usize) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
        Some(format!(
            "memory reset row count mismatch for {table}: expected {expected}, deleted {deleted}"
        )),
    )
}

fn exact_delete(
    tx: &Transaction<'_>,
    sql: &str,
    expected: i64,
    table: &str,
) -> Result<(), rusqlite::Error> {
    let deleted = tx.execute(sql, [])?;
    if deleted as i64 != expected {
        return Err(mismatch_err(table, expected, deleted));
    }
    Ok(())
}

fn verify_fk_integrity_in_tx(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let mut stmt = tx.prepare("PRAGMA foreign_key_check")?;
    let mut rows = stmt.query([])?;
    if let Some(row) = rows.next()? {
        let table: String = row.get(0)?;
        let row_id: Option<i64> = row.get(1)?;
        let parent: String = row.get(2)?;
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY),
            Some(format!(
                "memory reset foreign key violation: table={table}, rowid={row_id:?}, parent={parent}"
            )),
        ));
    }
    Ok(())
}

/// Pha 1 (`dry_run: true`): đếm số dòng thật trên cả 28 bảng ký ức mà không sửa dữ liệu.
pub fn preview_memory_reset(
    conn: &Connection,
    preserve_user_edited: bool,
) -> Result<MemoryResetReport, rusqlite::Error> {
    let request_id = format!("reset_dry_{}", uuid::Uuid::new_v4());
    let scope_hash = reset_scope_hash();
    let now = now_unix_ms();

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let counts = collect_counts(&tx, preserve_user_edited)?;
    let total_rows = counts.total_rows();

    let audit_payload = serde_json::json!({
        "kind": "memory_reset_preview",
        "preserveUserEdited": preserve_user_edited,
        "tableCount": MEMORY_RESET_TABLES.len(),
        "totalRows": total_rows,
        "counts": counts,
    });
    let counts_json = serde_json::to_string(&audit_payload)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    tx.execute(
        "INSERT INTO deletion_audit (audit_id, scope_hash, dry_run, counts_json, created_at)
         VALUES (?1, ?2, 1, ?3, ?4)",
        params![request_id, scope_hash, counts_json, now],
    )?;
    tx.commit()?;

    Ok(MemoryResetReport {
        request_id,
        scope_hash,
        dry_run: true,
        preserve_user_edited,
        table_count: MEMORY_RESET_TABLES.len(),
        total_rows,
        counts,
        backup: None,
        wal_truncated: false,
    })
}

/// Pha 2 (`dry_run: false`):
/// 1. Tạo & xác minh bản sao lưu SQLite có SHA-256 trên đĩa (fail-closed trước khi xoá);
/// 2. Xoá nguyên tử toàn bộ 28 bảng ký ức trong đúng một giao dịch `IMMEDIATE`;
/// 3. Tái tạo nguyên văn trigger `trg_evidence_log_immutable_delete`, kiểm `foreign_key_check`,
///    ghi bản ghi kiểm toán không-PII vào `deletion_audit`;
/// 4. Vô hiệu bộ đệm RAM và chạy `PRAGMA wal_checkpoint(TRUNCATE)`.
pub fn execute_memory_reset(
    conn: &Connection,
    preserve_user_edited: bool,
    explicit_backup_dir: Option<&Path>,
) -> Result<MemoryResetReport, String> {
    // Bước 1: Sao lưu bắt buộc có SHA-256 TRƯỚC khi mở giao dịch xoá (fail-closed).
    let backup = create_verified_pre_reset_backup(conn, explicit_backup_dir)?;

    // Bước 2: Giao dịch xoá nguyên tử duy nhất.
    let request_id = format!("reset_{}", uuid::Uuid::new_v4());
    let scope_hash = reset_scope_hash();
    let now = now_unix_ms();

    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;")
        .map_err(|e| format!("không bật được PRAGMA an toàn trước khi xoá: {e}"))?;

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("không mở được giao dịch IMMEDIATE để xoá ký ức: {e}"))?;

    let counts = collect_counts(&tx, preserve_user_edited)
        .map_err(|e| format!("không đếm được số dòng ký ức trước khi xoá: {e}"))?;
    let total_rows = counts.total_rows();

    // 2a. Cụm facts & bằng chứng (tôn trọng FK fact_evidence -> facts/evidence_log và self-FK superseded_by).
    exact_delete(
        &tx,
        "DELETE FROM fact_evidence",
        counts.fact_evidence,
        "fact_evidence",
    )
    .map_err(|e| format!("lỗi xoá fact_evidence: {e}"))?;

    if preserve_user_edited {
        exact_delete(
            &tx,
            "DELETE FROM facts_fts
             WHERE fact_id NOT IN (SELECT fact_id FROM facts WHERE origin = 'user_edited')",
            counts.facts_fts,
            "facts_fts",
        )
        .map_err(|e| format!("lỗi xoá facts_fts: {e}"))?;
        exact_delete(
            &tx,
            "DELETE FROM facts_locked_backup
             WHERE key NOT IN (
                 SELECT key FROM facts WHERE origin = 'user_edited' AND key IS NOT NULL
             )",
            counts.facts_locked_backup,
            "facts_locked_backup",
        )
        .map_err(|e| format!("lỗi xoá facts_locked_backup: {e}"))?;
    } else {
        exact_delete(&tx, "DELETE FROM facts_fts", counts.facts_fts, "facts_fts")
            .map_err(|e| format!("lỗi xoá facts_fts: {e}"))?;
        exact_delete(
            &tx,
            "DELETE FROM facts_locked_backup",
            counts.facts_locked_backup,
            "facts_locked_backup",
        )
        .map_err(|e| format!("lỗi xoá facts_locked_backup: {e}"))?;
    }

    exact_delete(
        &tx,
        "DELETE FROM facts_history",
        counts.facts_history,
        "facts_history",
    )
    .map_err(|e| format!("lỗi xoá facts_history: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM memory_conflict_queue",
        counts.memory_conflict_queue,
        "memory_conflict_queue",
    )
    .map_err(|e| format!("lỗi xoá memory_conflict_queue: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM markdown_sync_state",
        counts.markdown_sync_state,
        "markdown_sync_state",
    )
    .map_err(|e| format!("lỗi xoá markdown_sync_state: {e}"))?;

    // Gỡ self-FK `facts.superseded_by -> facts.fact_id` trước khi xoá bảng `facts`.
    tx.execute(
        "UPDATE facts SET superseded_by = NULL WHERE superseded_by IS NOT NULL",
        [],
    )
    .map_err(|e| format!("lỗi gỡ self-FK superseded_by trên bảng facts: {e}"))?;

    if preserve_user_edited {
        tx.execute(
            "UPDATE facts SET sourceTurnId = NULL WHERE origin = 'user_edited' AND sourceTurnId IS NOT NULL",
            [],
        )
        .map_err(|e| format!("lỗi làm sạch sourceTurnId cho fact user_edited: {e}"))?;
        exact_delete(
            &tx,
            "DELETE FROM facts WHERE COALESCE(origin, '') != 'user_edited'",
            counts.facts,
            "facts",
        )
        .map_err(|e| format!("lỗi xoá facts: {e}"))?;
    } else {
        exact_delete(&tx, "DELETE FROM facts", counts.facts, "facts")
            .map_err(|e| format!("lỗi xoá facts: {e}"))?;
    }

    // Xử lý transactional có kiểm soát với trigger cấm DELETE của `evidence_log`:
    // DROP -> DELETE -> TÁI TẠO NGUYÊN VĂN trong cùng giao dịch (nếu lỗi, SQLite rollback cả DDL).
    tx.execute_batch("DROP TRIGGER IF EXISTS trg_evidence_log_immutable_delete;")
        .map_err(|e| format!("lỗi tạm gỡ trigger evidence_log trong giao dịch reset: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM evidence_log",
        counts.evidence_log,
        "evidence_log",
    )
    .map_err(|e| format!("lỗi xoá evidence_log: {e}"))?;
    tx.execute_batch(EVIDENCE_LOG_IMMUTABLE_DELETE_TRIGGER_SQL)
        .map_err(|e| format!("lỗi tái tạo trigger evidence_log sau khi xoá: {e}"))?;

    // 2b. Cụm Vector RAG (L2): bảng ảo trước `vectors_meta`.
    exact_delete(
        &tx,
        "DELETE FROM vectors_fts",
        counts.vectors_fts,
        "vectors_fts",
    )
    .map_err(|e| format!("lỗi xoá vectors_fts: {e}"))?;
    exact_delete(&tx, "DELETE FROM vec_idx", counts.vec_idx, "vec_idx")
        .map_err(|e| format!("lỗi xoá vec_idx: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM vectors_meta",
        counts.vectors_meta,
        "vectors_meta",
    )
    .map_err(|e| format!("lỗi xoá vectors_meta: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM vector_dlq",
        counts.vector_dlq,
        "vector_dlq",
    )
    .map_err(|e| format!("lỗi xoá vector_dlq: {e}"))?;

    // 2c. Cụm Đồ thị tri thức (L3): cạnh trước đỉnh.
    exact_delete(&tx, "DELETE FROM l3_edges", counts.l3_edges, "l3_edges")
        .map_err(|e| format!("lỗi xoá l3_edges: {e}"))?;
    exact_delete(&tx, "DELETE FROM l3_nodes", counts.l3_nodes, "l3_nodes")
        .map_err(|e| format!("lỗi xoá l3_nodes: {e}"))?;

    // 2d. Cụm Hội thoại, L0, Checkpoint phiên, Trạng thái thích nghi, Báo cáo & Quan sát thị giác.
    exact_delete(
        &tx,
        "DELETE FROM conversation_messages",
        counts.conversation_messages,
        "conversation_messages",
    )
    .map_err(|e| format!("lỗi xoá conversation_messages: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM conversations",
        counts.conversations,
        "conversations",
    )
    .map_err(|e| format!("lỗi xoá conversations: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM dlq_consolidation",
        counts.dlq_consolidation,
        "dlq_consolidation",
    )
    .map_err(|e| format!("lỗi xoá dlq_consolidation: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM consolidation_checkpoints",
        counts.consolidation_checkpoints,
        "consolidation_checkpoints",
    )
    .map_err(|e| format!("lỗi xoá consolidation_checkpoints: {e}"))?;
    exact_delete(&tx, "DELETE FROM events", counts.events, "events")
        .map_err(|e| format!("lỗi xoá events: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM turn_layer_nodes",
        counts.turn_layer_nodes,
        "turn_layer_nodes",
    )
    .map_err(|e| format!("lỗi xoá turn_layer_nodes: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM turn_ledger",
        counts.turn_ledger,
        "turn_ledger",
    )
    .map_err(|e| format!("lỗi xoá turn_ledger: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM agent_checkpoints",
        counts.agent_checkpoints,
        "agent_checkpoints",
    )
    .map_err(|e| format!("lỗi xoá agent_checkpoints: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM session_events",
        counts.session_events,
        "session_events",
    )
    .map_err(|e| format!("lỗi xoá session_events: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM session_checkpoints",
        counts.session_checkpoints,
        "session_checkpoints",
    )
    .map_err(|e| format!("lỗi xoá session_checkpoints: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM personality_state",
        counts.personality_state,
        "personality_state",
    )
    .map_err(|e| format!("lỗi xoá personality_state: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM daily_briefings",
        counts.daily_briefings,
        "daily_briefings",
    )
    .map_err(|e| format!("lỗi xoá daily_briefings: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM lyra_reports",
        counts.lyra_reports,
        "lyra_reports",
    )
    .map_err(|e| format!("lỗi xoá lyra_reports: {e}"))?;
    exact_delete(
        &tx,
        "DELETE FROM visual_observations",
        counts.visual_observations,
        "visual_observations",
    )
    .map_err(|e| format!("lỗi xoá visual_observations: {e}"))?;

    // 2e. Kiểm toàn vẹn khoá ngoại và ghi bản ghi kiểm toán không-PII trước khi COMMIT.
    verify_fk_integrity_in_tx(&tx)
        .map_err(|e| format!("kiểm tra khoá ngoại sau xoá ký ức thất bại: {e}"))?;

    let audit_payload = serde_json::json!({
        "kind": "memory_reset_executed",
        "preserveUserEdited": preserve_user_edited,
        "tableCount": MEMORY_RESET_TABLES.len(),
        "totalRowsDeleted": total_rows,
        "backupSha256": backup.backup_sha256,
        "backupBytes": backup.backup_bytes,
        "counts": counts,
    });
    let counts_json = serde_json::to_string(&audit_payload)
        .map_err(|e| format!("lỗi tuần tự hoá audit xoá ký ức: {e}"))?;
    tx.execute(
        "INSERT INTO deletion_audit (audit_id, scope_hash, dry_run, counts_json, created_at)
         VALUES (?1, ?2, 0, ?3, ?4)",
        params![request_id, scope_hash, counts_json, now],
    )
    .map_err(|e| format!("lỗi ghi deletion_audit cho reset_memory: {e}"))?;

    tx.commit()
        .map_err(|e| format!("lỗi commit giao dịch xoá toàn bộ ký ức: {e}"))?;

    // Bước 3: Vô hiệu bộ đệm RAM và dọn tệp WAL để đảm bảo xoá byte-level.
    crate::active_recall::mark_facts_mutated();
    crate::db::csr_graph::mark_l3_graph_mutated(conn);
    let wal_truncated = crate::db::deletion::truncate_wal(conn, "memory reset");

    Ok(MemoryResetReport {
        request_id,
        scope_hash,
        dry_run: false,
        preserve_user_edited,
        table_count: MEMORY_RESET_TABLES.len(),
        total_rows,
        counts,
        backup: Some(backup),
        wal_truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DatabasePool;
    use std::collections::BTreeSet;

    fn is_sqlite_shadow_table(name: &str) -> bool {
        name.starts_with("sqlite_")
            || name.starts_with("facts_fts_")
            || name.starts_with("vectors_fts_")
            || name.starts_with("vec_idx_")
    }

    fn seed_all_28_memory_tables_and_preserved_tables(conn: &Connection) {
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("enable foreign keys");

        // 1. evidence_log + facts (bao gồm 1 fact user_edited + 1 cặp superseded_by self-FK)
        conn.execute(
            "INSERT INTO evidence_log (evidence_id, raw_content_nfc, nfc_content, content, blake3_hash, session_id, turn_id)
             VALUES ('ev_1', 'Toi ten la Minh', 'Toi ten la Minh', 'Toi ten la Minh', 'hash_ev_1', 'conv_1', 'turn_1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts (fact_id, subject, predicate, value, object_value, scope, origin, key, sourceTurnId)
             VALUES ('fact_new', 'user', 'name', 'v2:enc_new', '', 'personal', 'explicit', 'user:name', 'turn_1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts (fact_id, subject, predicate, value, object_value, scope, origin, key, valid_to, expired_at, superseded_by, sourceTurnId)
             VALUES ('fact_old', 'user', 'name', 'v2:enc_old', '', 'personal', 'inferred', 'user:name@superseded:1', 999, 999, 'fact_new', 'turn_1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts (fact_id, subject, predicate, value, object_value, scope, origin, key, sourceTurnId)
             VALUES ('fact_user_edit', 'user', 'city', 'v2:enc_hanoi', '', 'personal', 'user_edited', 'user:city', 'turn_1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO fact_evidence (fact_id, evidence_id, confidence_weight, extracted_at)
             VALUES ('fact_new', 'ev_1', 1.0, 1000), ('fact_user_edit', 'ev_1', 1.0, 1001)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts_fts (fact_id, subject, predicate, form_nfc, form_folded, form_bigram)
             VALUES ('fact_new', 'user', 'name', 'minh', 'minh', 'mi in nh'),
                    ('fact_user_edit', 'user', 'city', 'ha noi', 'ha noi', 'ha an oi')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts_locked_backup (key, value, backed_up_at)
             VALUES ('user:name', 'v2:locked_1', 1000), ('user:city', 'v2:locked_user_edit', 1001)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO facts_history (history_id, key, old_value, archived_at_ms)
             VALUES ('fh_1', 'user:name', 'v2:old', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memory_conflict_queue (conflict_id, fact_key, existing_value, proposed_value, created_at_ms)
             VALUES ('mc_1', 'user:name', 'A', 'B', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO markdown_sync_state (file_path, blake3_hash, last_hash, synced_at, last_synced_at)
             VALUES ('notes/profile.md', 'h1', 'h1', 1000, 1000)",
            [],
        )
        .unwrap();

        // 2. Vector RAG L2 (vectors_meta + vec_idx + vectors_fts + vector_dlq)
        conn.execute(
            "INSERT INTO vectors_meta (id, vec_id, type, content, domain, category, created_at)
             VALUES (1, 'vec_1', 'conversation_turn', 'v2:vec_body', 'memory_owner:local', 'conversation:conv_1', 1000)",
            [],
        )
        .unwrap();
        let zero_vec = vec![0i8; crate::db::MEMORY_VECTOR_DIM];
        let zero_vec_bytes: &[u8] = bytemuck::cast_slice(&zero_vec);
        conn.execute(
            "INSERT INTO vec_idx (rowid, embedding) VALUES (1, vec_int8(?1))",
            params![zero_vec_bytes],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vectors_fts (rowid, content) VALUES (1, 'noi dung vector')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status, retry_count)
             VALUES ('domain=memory_owner:local', 'pending', 0)",
            [],
        )
        .unwrap();

        // 3. L3 Knowledge Graph (l3_nodes + l3_edges)
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties)
             VALUES ('k3:n1', 'v2:lbl1', 'v2:p1'), ('k3:n2', 'v2:lbl2', 'v2:p2')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, owner_domain, category, source_vec_id, created_at)
             VALUES ('k3:n1', 'k3:n2', 'k3r:e1', 'memory_owner:local', 'conversation:conv_1', 'vec_1', 1000)",
            [],
        )
        .unwrap();

        // 4. Conversations, L0, Checkpoints, Personality, Briefings, Reports, Visual Observations
        conn.execute(
            "INSERT INTO conversations (conversation_id, owner_domain, channel, title_enc, message_count, created_at_ms, updated_at_ms)
             VALUES ('conv_1', 'memory_owner:local', 'dashboard', 'v2:title', 1, 1000, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_messages (message_id, conversation_id, owner_domain, seq, role, content_enc, source_event_id, created_at_ms)
             VALUES ('msg_1', 'conv_1', 'memory_owner:local', 1, 'user', 'v2:hello', 'ev_turn_1', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO events (eventId, timestamp, rawUserMsg, rawAiReply, domain, category)
             VALUES ('ev_turn_1', 1000, 'xin chao', 'chao ban', 'memory_owner:local', 'conversation:conv_1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO dlq_consolidation (session_id, failed_step, error_msg, created_at)
             VALUES ('ev_turn_1', 'extract', 'timeout', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO consolidation_checkpoints (session_id, last_step, state_data, created_at, updated_at)
             VALUES ('ev_turn_1', 1, '{}', 1000, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_layer_nodes (turnId, temporal_anchor, userMsg, aiReply, createdAt)
             VALUES ('turn_1', 1000, 'u', 'a', '2026-12-14T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_ledger (turn_id, entry_path, started_at, outcome, partial_reply)
             VALUES ('turn_1', 'chat', 1000, 'interrupted', 'cau tra loi do dang')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_checkpoints (thread_id, state_json)
             VALUES ('conv_1', '{\"msgs\":[]}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_events (session_id, event_seq, event_type, payload, created_at)
             VALUES ('conv_1', 1, 'user_turn', '{\"text\":\"secret\"}', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_checkpoints (checkpoint_id, session_id, turn_index, state_digest, state_json, created_at_ms)
             VALUES ('sc_1', 'conv_1', 1, 'dig_1', '{}', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO personality_state (agentId, valence, arousal, friendliness, verbosity, assertiveness, updatedAt)
             VALUES ('liva_core', 0.8, 0.4, 0.9, 0.5, 0.6, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO daily_briefings (id, created_at, topics, content, expires_at)
             VALUES ('db_1', 1000, 'rust', 'ban tin sang', 9999999)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO lyra_reports (id, created_at, kind, level, title, body, source)
             VALUES (1, 1000, 'learning', 'info', 'Bao cao hoc tap', X'0102', 'test')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO visual_observations (ts_unix, process_name, title_enc, text_enc, content_hash, byte_len)
             VALUES (1000, 'v2:proc', 'v2:win', 'v2:txt', 'h_vis', 12)",
            [],
        )
        .unwrap();

        // 5. Bảng kiểm toán / an ninh / công cụ PHẢI được giữ nguyên
        conn.execute(
            "INSERT INTO audit_hash_chain (block_hash, prev_block_hash, timestamp_ms, principal, action, target, payload_hash, redacted_payload, risk_tier, policy_decision, status)
             VALUES ('blk_1', 'genesis', 1000, 'owner', 'ping', 'core', 'ph', '{}', 'low', 'allow', 'ok')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO visual_consent_guard (id, pending_revoke, updated_at, reason)
             VALUES (1, 1, 1000, 'user_revoked')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, created_at, updated_at)
             VALUES ('task_1', 'Nop bao cao', 1000, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO timers (id, kind, label, fire_at_ms, status, created_at_ms)
             VALUES ('tm_1', 'timer', 'Pha tra', 9999999, 'active', 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO contacts (contact_id, display_name, lookup_key, platform, handle, created_at, updated_at)
             VALUES ('ct_1', 'Minh', 'minh', 'telegram', '12345', 1000, 1000)",
            [],
        )
        .unwrap();
    }

    #[test]
    fn k225_table_inventory_matches_live_sqlite_master_43_tables() {
        let pool = DatabasePool::new_in_memory().expect("open in-memory db");
        let conn = pool.readers.get().expect("reader conn");

        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap();
        let live_tables: BTreeSet<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .into_iter()
            .filter(|name| !is_sqlite_shadow_table(name))
            .collect();

        let reset_set: BTreeSet<String> = MEMORY_RESET_TABLES
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let audit_set: BTreeSet<String> = PRESERVED_AUDIT_AND_SECURITY_TABLES
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let ops_set: BTreeSet<String> = PRESERVED_OPERATIONAL_TABLES
            .iter()
            .map(|s| (*s).to_string())
            .collect();

        assert_eq!(MEMORY_RESET_TABLES.len(), 28, "phai co dung 28 bang ky uc");
        assert_eq!(
            reset_set.len(),
            28,
            "khong trung ten trong MEMORY_RESET_TABLES"
        );
        assert_eq!(audit_set.len(), 6, "phai co dung 6 bang kiem toan/an ninh");
        assert_eq!(ops_set.len(), 9, "phai co dung 9 bang cong cu/telemetry");
        assert!(reset_set.is_disjoint(&audit_set));
        assert!(reset_set.is_disjoint(&ops_set));
        assert!(audit_set.is_disjoint(&ops_set));

        let classified: BTreeSet<String> = reset_set
            .union(&audit_set)
            .cloned()
            .collect::<BTreeSet<_>>()
            .union(&ops_set)
            .cloned()
            .collect();

        let unclassified: Vec<_> = live_tables.difference(&classified).cloned().collect();
        let phantom: Vec<_> = classified.difference(&live_tables).cloned().collect();
        assert!(
            unclassified.is_empty() && phantom.is_empty(),
            "bang trong db.rs khong khop phan loai K225: unclassified={unclassified:?}, phantom={phantom:?}"
        );
        assert_eq!(live_tables.len(), 43);
    }

    #[test]
    fn k225_full_reset_creates_restorable_sha256_backup_and_zeros_all_28_tables() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("liva_memory.db");
        let pool = DatabasePool::new(db_path.to_str().unwrap()).expect("open file db");

        {
            let conn = pool.writer.get().expect("writer conn");
            seed_all_28_memory_tables_and_preserved_tables(&conn);

            // Đảm bảo cả 28/28 bảng đều có >= 1 dòng trước khi xoá
            for table in MEMORY_RESET_TABLES {
                let n: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap_or_else(|e| panic!("dem {table} truoc xoa loi: {e}"));
                assert!(n >= 1, "bang {table} phai co du lieu truoc test reset");
            }

            // Pha 1: preview không làm thay đổi bất kỳ bảng nào
            let preview = preview_memory_reset(&conn, false).expect("preview");
            assert!(preview.dry_run);
            assert_eq!(preview.table_count, 28);
            assert_eq!(preview.counts.facts, 3);
            assert_eq!(preview.counts.facts_user_edited, 1);
            assert!(preview.backup.is_none());

            // Pha 2: thực thi sao lưu SHA-256 + xoá nguyên tử 28/28 bảng
            let report = execute_memory_reset(&conn, false, None).expect("execute_memory_reset");
            assert!(!report.dry_run);
            assert_eq!(report.table_count, 28);
            assert_eq!(report.counts.facts, 3);
            assert_eq!(report.counts.facts_user_edited, 1);
            assert_eq!(report.counts.facts_user_edited_preserved, 0);

            // 1. Xác minh bản sao lưu tồn tại, SHA-256 khớp byte-for-byte và KHÔI PHỤC ĐƯỢC!
            let receipt = report.backup.expect("phai co bien nhan sao luu");
            let bak_path = Path::new(&receipt.backup_path);
            let sidecar_path = Path::new(&receipt.sha256_sidecar_path);
            assert!(bak_path.is_file(), "tep sao luu phai ton tai");
            assert!(sidecar_path.is_file(), "tep sidecar .sha256 phai ton tai");
            assert_eq!(receipt.backup_sha256.len(), 64);

            let (recomputed_sha, recomputed_len) =
                compute_file_sha256(bak_path).expect("recompute sha256");
            assert_eq!(recomputed_sha, receipt.backup_sha256);
            assert_eq!(recomputed_len, receipt.backup_bytes);

            let sidecar_text = fs::read_to_string(sidecar_path).expect("read sidecar");
            assert!(sidecar_text.starts_with(&receipt.backup_sha256));

            // Mở trực tiếp tệp sao lưu để chứng minh khôi phục được 100% dữ liệu gốc
            let restored = Connection::open_with_flags(bak_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .expect("mo tep sao luu de khoi phuc");
            let _ = crate::db::load_sqlite_vec(&restored);
            let restored_facts: i64 = restored
                .query_row("SELECT COUNT(*) FROM facts", [], |r| r.get(0))
                .unwrap();
            let restored_ev: String = restored
                .query_row(
                    "SELECT content FROM evidence_log WHERE evidence_id = 'ev_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let restored_l3: i64 = restored
                .query_row("SELECT COUNT(*) FROM l3_edges", [], |r| r.get(0))
                .unwrap();
            let restored_ledger: String = restored
                .query_row(
                    "SELECT partial_reply FROM turn_ledger WHERE turn_id = 'turn_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                restored_facts, 3,
                "ban sao luu phai khoi phuc du 3 fact goc"
            );
            assert_eq!(restored_ev, "Toi ten la Minh");
            assert_eq!(restored_l3, 1);
            assert_eq!(restored_ledger, "cau tra loi do dang");

            // 2. Xoá xong: đếm ĐÚNG 0 dòng ở MỌI 28/28 bảng trong danh sách!
            for table in MEMORY_RESET_TABLES {
                let remaining: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap_or_else(|e| panic!("dem {table} sau xoa loi: {e}"));
                assert_eq!(
                    remaining, 0,
                    "bang {table} phai con 0 dong sau reset_memory (con {remaining})"
                );
            }

            // 3. Trigger bất biến của `evidence_log` vẫn được tái tạo và hoạt động chặn DELETE trực tiếp!
            conn.execute(
                "INSERT INTO evidence_log (evidence_id, content, blake3_hash)
                 VALUES ('ev_after', 'sau reset', 'hash_after')",
                [],
            )
            .unwrap();
            let direct_del = conn.execute(
                "DELETE FROM evidence_log WHERE evidence_id = 'ev_after'",
                [],
            );
            assert!(
                direct_del.is_err(),
                "trigger trg_evidence_log_immutable_delete phai van chan DELETE truc tiep sau reset"
            );

            // 4. Các bảng kiểm toán/an ninh/công cụ ngoài phạm vi vẫn còn nguyên vẹn!
            let tasks_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
                .unwrap();
            let timers_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM timers", [], |r| r.get(0))
                .unwrap();
            let contacts_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM contacts", [], |r| r.get(0))
                .unwrap();
            let chain_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM audit_hash_chain", [], |r| r.get(0))
                .unwrap();
            let consent_guard_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM visual_consent_guard", [], |r| {
                    r.get(0)
                })
                .unwrap();
            let del_audit_rows: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM deletion_audit WHERE dry_run = 0",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(tasks_left, 1);
            assert_eq!(timers_left, 1);
            assert_eq!(contacts_left, 1);
            assert_eq!(chain_left, 1);
            assert_eq!(consent_guard_left, 1);
            assert_eq!(del_audit_rows, 1);
        }
    }

    #[test]
    fn k225_preserve_user_edited_option_keeps_only_user_edited_facts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("liva_memory.db");
        let pool = DatabasePool::new(db_path.to_str().unwrap()).expect("open file db");
        let conn = pool.writer.get().expect("writer conn");
        seed_all_28_memory_tables_and_preserved_tables(&conn);

        let report = execute_memory_reset(&conn, true, None).expect("reset preserve_user_edited");
        assert!(report.preserve_user_edited);
        assert_eq!(report.counts.facts, 2);
        assert_eq!(report.counts.facts_user_edited_preserved, 1);

        let remaining_facts: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT fact_id, origin FROM facts ORDER BY fact_id")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            remaining_facts,
            vec![("fact_user_edit".to_string(), "user_edited".to_string())]
        );

        let remaining_fts: i64 = conn
            .query_row("SELECT COUNT(*) FROM facts_fts", [], |r| r.get(0))
            .unwrap();
        let remaining_locked: i64 = conn
            .query_row("SELECT COUNT(*) FROM facts_locked_backup", [], |r| r.get(0))
            .unwrap();
        let remaining_ev: i64 = conn
            .query_row("SELECT COUNT(*) FROM evidence_log", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_fts, 1);
        assert_eq!(remaining_locked, 1);
        assert_eq!(remaining_ev, 0);
    }

    #[test]
    fn k225_nc_backup_failure_aborts_fail_closed_with_zero_rows_deleted() {
        // NC-A: DB :memory: không chỉ định thư mục sao lưu -> fail-closed, 0 dòng bị xoá.
        let mem_pool = DatabasePool::new_in_memory().expect("in-memory db");
        let mem_conn = mem_pool.writer.get().expect("writer");
        seed_all_28_memory_tables_and_preserved_tables(&mem_conn);

        let err_mem = execute_memory_reset(&mem_conn, false, None)
            .expect_err("DB :memory: thieu thu muc sao luu phai bi tu choi fail-closed");
        assert!(
            err_mem.contains("sao lưu") || err_mem.contains(":memory:"),
            "thong bao loi phai giai thich ly do sao luu: {err_mem}"
        );
        let facts_intact: i64 = mem_conn
            .query_row("SELECT COUNT(*) FROM facts", [], |r| r.get(0))
            .unwrap();
        let events_intact: i64 = mem_conn
            .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            facts_intact, 3,
            "NC-A: khong duoc xoa fact khi sao luu that bai"
        );
        assert_eq!(
            events_intact, 1,
            "NC-A: khong duoc xoa event khi sao luu that bai"
        );

        // NC-B: Đường dẫn thư mục sao lưu là một tệp thường (không tạo được thư mục) -> fail-closed, 0 dòng bị xoá.
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("liva_memory.db");
        let blocking_file = dir.path().join("not_a_directory");
        fs::write(&blocking_file, b"occupied").expect("write blocking file");

        let file_pool = DatabasePool::new(db_path.to_str().unwrap()).expect("file db");
        let file_conn = file_pool.writer.get().expect("writer");
        seed_all_28_memory_tables_and_preserved_tables(&file_conn);

        let err_dir = execute_memory_reset(&file_conn, false, Some(&blocking_file))
            .expect_err("thu muc sao luu khong hop le phai bi tu choi fail-closed");
        assert!(
            err_dir.contains("thư mục sao lưu"),
            "thong bao loi phai ro rang: {err_dir}"
        );
        for table in MEMORY_RESET_TABLES {
            let n: i64 = file_conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert!(
                n >= 1,
                "NC-B: bang {table} phai con nguyen ven khi sao luu that bai"
            );
        }
    }
}
