use rusqlite::Connection;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConversationDeletionCounts {
    pub events: i64,
    pub vectors_meta: i64,
    pub vec_idx: i64,
    pub vectors_fts: i64,
    pub checkpoints: i64,
    pub dlq: i64,
    pub facts: i64,
    pub fact_backups: i64,
    #[serde(default)]
    pub l3_edges: i64,
    #[serde(default)]
    pub l3_nodes: i64,
    #[serde(default)]
    pub conversations: i64,
    #[serde(default)]
    pub conversation_messages: i64,
    #[serde(default)]
    pub fact_evidence: i64,
    #[serde(default)]
    pub facts_fts: i64,
    #[serde(default)]
    pub evidence_tombstoned: i64,
    #[serde(default)]
    pub facts_user_edited_preserved: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConversationDeletionReport {
    pub request_id: String,
    pub scope_hash: String,
    pub dry_run: bool,
    pub counts: ConversationDeletionCounts,
    /// `false` ở dry-run hoặc khi SQLite báo còn reader giữ WAL. Dữ liệu logic
    /// đã xóa nhưng caller phải chạy maintenance/retry trước khi tuyên bố xóa
    /// byte-level hoàn tất.
    pub wal_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubjectDeletionCounts {
    pub events: i64,
    pub vectors_meta: i64,
    pub vec_idx: i64,
    pub vectors_fts: i64,
    pub checkpoints: i64,
    pub consolidation_checkpoints: i64,
    pub dlq: i64,
    pub vector_dlq: i64,
    pub facts: i64,
    pub fact_backups: i64,
    pub turns: i64,
    pub l3_edges: i64,
    pub l3_nodes: i64,
    #[serde(default)]
    pub conversations: i64,
    #[serde(default)]
    pub conversation_messages: i64,
    #[serde(default)]
    pub fact_evidence: i64,
    #[serde(default)]
    pub facts_fts: i64,
    #[serde(default)]
    pub evidence_tombstoned: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubjectDeletionReport {
    pub request_id: String,
    pub scope_hash: String,
    pub dry_run: bool,
    pub counts: SubjectDeletionCounts,
    pub wal_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RetentionSweepReport {
    pub scope_hash: String,
    pub cutoff_ms: i64,
    pub batch_limit: usize,
    pub dry_run: bool,
    pub candidates: Vec<String>,
    pub deletions: Vec<ConversationDeletionReport>,
    pub has_more: bool,
}

fn scope_hash(owner_domain: &str, conversation_category: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(b"liva-conversation-delete-v1\0");
    digest.update(owner_domain.as_bytes());
    digest.update(b"\0");
    digest.update(conversation_category.as_bytes());
    hex::encode(digest.finalize())
}

fn subject_scope_hash(owner_domain: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(b"liva-subject-delete-v1\0");
    digest.update(owner_domain.as_bytes());
    hex::encode(digest.finalize())
}

fn mismatch(projection: &str, expected: i64, actual: usize) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
        Some(format!(
            "conversation deletion mismatch for {projection}: expected {expected}, deleted {actual}"
        )),
    )
}

/// Xóa một hội thoại khỏi mọi projection hiện đang được runtime sản xuất.
///
/// Scope là cặp `memory_owner:{owner_id}` + `conversation:{conversation_id}`;
/// không nhận chuỗi SQL/filter từ caller. `dry_run` vẫn ghi audit nhưng không
/// đụng dữ liệu đích. Với owner `local`, checkpoint dùng chính
/// `conversation_id`; các kênh Telegram hiện không tạo checkpoint.
pub fn delete_conversation(
    conn: &Connection,
    owner_id: &str,
    conversation_id: &str,
    dry_run: bool,
) -> Result<ConversationDeletionReport, rusqlite::Error> {
    let owner_id = owner_id.trim();
    let conversation_id = conversation_id.trim();
    if owner_id.is_empty() || conversation_id.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "owner_id and conversation_id must not be empty".to_string(),
        ));
    }
    let owner_domain = format!("memory_owner:{owner_id}");
    let conversation_category = format!("conversation:{conversation_id}");
    let request_id = format!("del_{}", uuid::Uuid::new_v4());
    let scope_hash = scope_hash(&owner_domain, &conversation_category);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;

    conn.execute_batch("PRAGMA secure_delete = ON;")?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let scope = [&owner_domain, &conversation_category];
    let count =
        |sql: &str| -> Result<i64, rusqlite::Error> { tx.query_row(sql, scope, |row| row.get(0)) };
    let events = count(
        "SELECT COUNT(*) FROM events
         WHERE domain = ?1 AND category = ?2",
    )?;
    let vectors_meta = count(
        "SELECT COUNT(*) FROM vectors_meta
         WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2",
    )?;
    let vec_idx = count(
        "SELECT COUNT(*) FROM vec_idx
         WHERE rowid IN (
             SELECT id FROM vectors_meta
             WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2
         )",
    )?;
    let vectors_fts = count(
        "SELECT COUNT(*) FROM vectors_fts
         WHERE rowid IN (
             SELECT id FROM vectors_meta
             WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2
         )",
    )?;
    let dlq = count(
        "SELECT COUNT(*) FROM dlq_consolidation
         WHERE session_id IN (
             SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
         )",
    )?;
    let is_local_owner = i64::from(owner_id == "local");
    let is_matching_telegram_dm = i64::from(
        owner_id
            .strip_prefix("telegram:")
            .zip(conversation_id.strip_prefix("telegram_chat:"))
            .is_some_and(|(uid, chat_id)| {
                !uid.is_empty() && uid == chat_id && !chat_id.starts_with('-')
            }),
    );
    let turn_scope: [&dyn rusqlite::ToSql; 5] = [
        &owner_domain,
        &conversation_category,
        &is_local_owner,
        &conversation_id,
        &is_matching_telegram_dm,
    ];
    let count_turn_scoped = |sql: &str| -> Result<i64, rusqlite::Error> {
        tx.query_row(sql, turn_scope.as_slice(), |row| row.get(0))
    };
    const CONVERSATION_TURN_IDS_SQL: &str = "
        SELECT eventId FROM events
        WHERE domain = ?1 AND category = ?2
        UNION
        SELECT source_event_id FROM conversation_messages
        WHERE owner_domain = ?1 AND conversation_id = ?4
          AND source_event_id IS NOT NULL AND source_event_id != ''
        UNION
        SELECT turn_id FROM evidence_log
        WHERE turn_id IS NOT NULL AND turn_id != ''
          AND session_id IN (?2, ?4)
          AND (
              (?3 = 1 AND COALESCE(channel, 'desktop') NOT IN ('telegram', 'telegram_owner_dm'))
              OR (?5 = 1 AND channel = 'telegram_owner_dm')
          )
    ";
    let facts = count_turn_scoped(&format!(
        "SELECT COUNT(*) FROM facts
         WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
         AND COALESCE(origin, '') != 'user_edited'"
    ))?;
    let facts_user_edited_preserved = count_turn_scoped(&format!(
        "SELECT COUNT(*) FROM facts
         WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
         AND origin = 'user_edited'"
    ))?;
    let fact_backups = count_turn_scoped(&format!(
        "SELECT COUNT(*) FROM facts_locked_backup
         WHERE key IN (
             SELECT key FROM facts
             WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
             AND COALESCE(origin, '') != 'user_edited'
         )"
    ))?;
    let fact_evidence = count_turn_scoped(&format!(
        "SELECT COUNT(*) FROM fact_evidence
         WHERE fact_id IN (
             SELECT fact_id FROM facts
             WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
             AND COALESCE(origin, '') != 'user_edited'
         )"
    ))?;
    let facts_fts = count_turn_scoped(&format!(
        "SELECT COUNT(*) FROM facts_fts
         WHERE fact_id IN (
             SELECT fact_id FROM facts
             WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
             AND COALESCE(origin, '') != 'user_edited'
         )"
    ))?;
    let conversations: i64 = tx.query_row(
        "SELECT COUNT(*) FROM conversations
         WHERE owner_domain = ?1 AND conversation_id = ?2",
        [&owner_domain, conversation_id],
        |row| row.get(0),
    )?;
    let conversation_messages: i64 = tx.query_row(
        "SELECT COUNT(*) FROM conversation_messages
         WHERE owner_domain = ?1 AND conversation_id = ?2",
        [&owner_domain, conversation_id],
        |row| row.get(0),
    )?;
    let evidence_tombstoned = count_turn_scoped(
        "SELECT COUNT(*) FROM evidence_log
         WHERE tombstoned_at IS NULL
           AND (
               turn_id IN (
                   SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                   UNION
                   SELECT source_event_id FROM conversation_messages
                   WHERE owner_domain = ?1 AND conversation_id = ?4
                     AND source_event_id IS NOT NULL AND source_event_id != ''
               )
               OR (
                   session_id IN (?2, ?4)
                   AND (
                       (?3 = 1 AND COALESCE(channel, 'desktop') NOT IN ('telegram', 'telegram_owner_dm'))
                       OR (?5 = 1 AND channel = 'telegram_owner_dm')
                   )
               )
           )",
    )?;
    let checkpoints = if owner_id == "local" {
        tx.query_row(
            "SELECT COUNT(*) FROM agent_checkpoints WHERE thread_id = ?1",
            [conversation_id],
            |row| row.get(0),
        )?
    } else {
        0
    };
    let l3_edges = count(
        "SELECT COUNT(*) FROM l3_edges
         WHERE owner_domain = ?1
           AND (
               category = ?2
               OR (
                   source_vec_id != ''
                   AND source_vec_id IN (
                       SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                   )
               )
           )",
    )?;
    let l3_nodes = count(
        "WITH doomed_edges AS (
             SELECT rowid, source, target FROM l3_edges
             WHERE owner_domain = ?1
               AND (
                   category = ?2
                   OR (
                       source_vec_id != ''
                       AND source_vec_id IN (
                           SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                       )
                   )
               )
         ),
         candidate_nodes AS (
             SELECT source AS id FROM doomed_edges
             UNION
             SELECT target AS id FROM doomed_edges
         ),
         surviving_nodes AS (
             SELECT source AS id FROM l3_edges WHERE rowid NOT IN (SELECT rowid FROM doomed_edges)
             UNION
             SELECT target AS id FROM l3_edges WHERE rowid NOT IN (SELECT rowid FROM doomed_edges)
         )
         SELECT COUNT(*) FROM candidate_nodes
         WHERE id NOT IN (SELECT id FROM surviving_nodes)",
    )?;
    let counts = ConversationDeletionCounts {
        events,
        vectors_meta,
        vec_idx,
        vectors_fts,
        checkpoints,
        dlq,
        facts,
        fact_backups,
        l3_edges,
        l3_nodes,
        conversations,
        conversation_messages,
        fact_evidence,
        facts_fts,
        evidence_tombstoned,
        facts_user_edited_preserved,
    };
    let counts_json = serde_json::to_string(&counts)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    tx.execute(
        "INSERT INTO deletion_audit
         (audit_id, scope_hash, dry_run, counts_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![request_id, scope_hash, i64::from(dry_run), counts_json, now],
    )?;

    if !dry_run {
        let deleted = tx.execute(
            &format!(
                "DELETE FROM facts_locked_backup
                 WHERE key IN (
                     SELECT key FROM facts
                     WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
                     AND COALESCE(origin, '') != 'user_edited'
                 )"
            ),
            turn_scope.as_slice(),
        )?;
        if deleted as i64 != fact_backups {
            return Err(mismatch("facts_locked_backup", fact_backups, deleted));
        }
        let deleted = tx.execute(
            &format!(
                "DELETE FROM fact_evidence
                 WHERE fact_id IN (
                     SELECT fact_id FROM facts
                     WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
                     AND COALESCE(origin, '') != 'user_edited'
                 )"
            ),
            turn_scope.as_slice(),
        )?;
        if deleted as i64 != fact_evidence {
            return Err(mismatch("fact_evidence", fact_evidence, deleted));
        }
        let deleted = tx.execute(
            &format!(
                "DELETE FROM facts_fts
                 WHERE fact_id IN (
                     SELECT fact_id FROM facts
                     WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
                     AND COALESCE(origin, '') != 'user_edited'
                 )"
            ),
            turn_scope.as_slice(),
        )?;
        if deleted as i64 != facts_fts {
            return Err(mismatch("facts_fts", facts_fts, deleted));
        }
        tx.execute(
            &format!(
                "UPDATE facts
                 SET superseded_by = NULL
                 WHERE superseded_by IN (
                     SELECT fact_id FROM facts
                     WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
                     AND COALESCE(origin, '') != 'user_edited'
                 )"
            ),
            turn_scope.as_slice(),
        )?;
        let deleted = tx.execute(
            &format!(
                "DELETE FROM facts
                 WHERE sourceTurnId IN ({CONVERSATION_TURN_IDS_SQL})
                 AND COALESCE(origin, '') != 'user_edited'"
            ),
            turn_scope.as_slice(),
        )?;
        if deleted as i64 != facts {
            return Err(mismatch("facts", facts, deleted));
        }
        let tombstoned = tx.execute(
            "UPDATE evidence_log
             SET tombstoned_at = ?6,
                 tombstone_reason = 'conversation_deleted'
             WHERE tombstoned_at IS NULL
               AND (
                   turn_id IN (
                       SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                       UNION
                       SELECT source_event_id FROM conversation_messages
                       WHERE owner_domain = ?1 AND conversation_id = ?4
                         AND source_event_id IS NOT NULL AND source_event_id != ''
                   )
                   OR (
                       session_id IN (?2, ?4)
                       AND (
                           (?3 = 1 AND COALESCE(channel, 'desktop') NOT IN ('telegram', 'telegram_owner_dm'))
                           OR (?5 = 1 AND channel = 'telegram_owner_dm')
                       )
                   )
               )",
            rusqlite::params![
                &owner_domain,
                &conversation_category,
                is_local_owner,
                conversation_id,
                is_matching_telegram_dm,
                now
            ],
        )?;
        if tombstoned as i64 != evidence_tombstoned {
            return Err(mismatch("evidence_log", evidence_tombstoned, tombstoned));
        }
        let deleted = tx.execute(
            "DELETE FROM conversation_messages
             WHERE owner_domain = ?1 AND conversation_id = ?2",
            [&owner_domain, conversation_id],
        )?;
        if deleted as i64 != conversation_messages {
            return Err(mismatch(
                "conversation_messages",
                conversation_messages,
                deleted,
            ));
        }
        let deleted = tx.execute(
            "DELETE FROM conversations
             WHERE owner_domain = ?1 AND conversation_id = ?2",
            [&owner_domain, conversation_id],
        )?;
        if deleted as i64 != conversations {
            return Err(mismatch("conversations", conversations, deleted));
        }
        let deleted = tx.execute(
            "DELETE FROM dlq_consolidation
             WHERE session_id IN (
                 SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
             )",
            scope,
        )?;
        if deleted as i64 != dlq {
            return Err(mismatch("dlq_consolidation", dlq, deleted));
        }
        let deleted = tx.execute(
            "DELETE FROM vectors_fts
             WHERE rowid IN (
                 SELECT id FROM vectors_meta
                 WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2
             )",
            scope,
        )?;
        if deleted as i64 != vectors_fts {
            return Err(mismatch("vectors_fts", vectors_fts, deleted));
        }
        let deleted = tx.execute(
            "DELETE FROM vec_idx
             WHERE rowid IN (
                 SELECT id FROM vectors_meta
                 WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2
             )",
            scope,
        )?;
        if deleted as i64 != vec_idx {
            return Err(mismatch("vec_idx", vec_idx, deleted));
        }
        let deleted = tx.execute(
            "DELETE FROM vectors_meta
             WHERE type = 'conversation_turn' AND domain = ?1 AND category = ?2",
            scope,
        )?;
        if deleted as i64 != vectors_meta {
            return Err(mismatch("vectors_meta", vectors_meta, deleted));
        }
        // K51: Xoá cạnh L3 và nút mồ côi gắn nguồn hội thoại này TRƯỚC khi xoá `events`
        // (cần `events` cho điều kiện `source_vec_id IN (...)` và xoá cạnh trước nút do FK).
        let candidate_l3_node_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT id FROM (
                     SELECT source AS id FROM l3_edges
                     WHERE owner_domain = ?1
                       AND (
                           category = ?2
                           OR (
                               source_vec_id != ''
                               AND source_vec_id IN (
                                   SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                               )
                           )
                       )
                     UNION
                     SELECT target AS id FROM l3_edges
                     WHERE owner_domain = ?1
                       AND (
                           category = ?2
                           OR (
                               source_vec_id != ''
                               AND source_vec_id IN (
                                   SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                               )
                           )
                       )
                 )",
            )?;
            let rows = stmt.query_map(scope, |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let deleted = tx.execute(
            "DELETE FROM l3_edges
             WHERE owner_domain = ?1
               AND (
                   category = ?2
                   OR (
                       source_vec_id != ''
                       AND source_vec_id IN (
                           SELECT eventId FROM events WHERE domain = ?1 AND category = ?2
                       )
                   )
               )",
            scope,
        )?;
        if deleted as i64 != l3_edges {
            return Err(mismatch("l3_edges", l3_edges, deleted));
        }
        let mut deleted_l3_nodes = 0usize;
        for node_id in &candidate_l3_node_ids {
            deleted_l3_nodes += tx.execute(
                "DELETE FROM l3_nodes
                 WHERE id = ?1
                   AND NOT EXISTS (
                       SELECT 1 FROM l3_edges WHERE source = ?1 OR target = ?1
                   )",
                [node_id],
            )?;
        }
        if deleted_l3_nodes as i64 != l3_nodes {
            return Err(mismatch("l3_nodes", l3_nodes, deleted_l3_nodes));
        }
        let deleted = tx.execute(
            "DELETE FROM events WHERE domain = ?1 AND category = ?2",
            scope,
        )?;
        if deleted as i64 != events {
            return Err(mismatch("events", events, deleted));
        }
        if owner_id == "local" {
            let deleted = tx.execute(
                "DELETE FROM agent_checkpoints WHERE thread_id = ?1",
                [conversation_id],
            )?;
            if deleted as i64 != checkpoints {
                return Err(mismatch("agent_checkpoints", checkpoints, deleted));
            }
        }
    }
    tx.commit()?;
    if !dry_run && facts > 0 {
        crate::active_recall::mark_facts_mutated();
    }
    if !dry_run && (l3_edges > 0 || l3_nodes > 0) {
        crate::db::csr_graph::mark_l3_graph_mutated(conn);
    }

    let wal_truncated = if dry_run {
        false
    } else {
        match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        }) {
            Ok((busy, log_frames, checkpointed)) => {
                busy == 0 && (log_frames <= 0 || checkpointed == log_frames)
            }
            Err(error) => {
                tracing::warn!(%error, "conversation deletion could not truncate WAL");
                false
            }
        }
    };

    Ok(ConversationDeletionReport {
        request_id,
        scope_hash,
        dry_run,
        counts,
        wal_truncated,
    })
}

/// Kiểm tra `delete_filter` trong `vector_dlq` có chứa đúng tên `domain` với ranh giới phân tách
/// thật hay không (LD11-01: tránh `memory_owner:telegram:10` khớp nhầm vào
/// `memory_owner:telegram:100`, `memory_owner:alice` khớp nhầm `memory_owner:alice@work`,
/// `alice+1`, `alice/2`, `alice#x`, hay dấu kết hợp Unicode như `an\u{0301}`).
fn delete_filter_matches_domain(filter: &str, domain: &str) -> bool {
    if domain.is_empty() {
        return false;
    }
    let is_before_boundary =
        |c: char| c.is_whitespace() || matches!(c, '\'' | '"' | ',' | '(' | ';' | '=' | '{' | '[');
    let is_after_boundary =
        |c: char| c.is_whitespace() || matches!(c, '\'' | '"' | ',' | ')' | ';' | '}' | ']');
    let mut offset = 0usize;
    while let Some(rel) = filter[offset..].find(domain) {
        let start = offset + rel;
        let end = start + domain.len();
        let before_ok = filter[..start]
            .chars()
            .next_back()
            .is_none_or(is_before_boundary);
        let after_ok = filter[end..].chars().next().is_none_or(is_after_boundary);
        if before_ok && after_ok {
            return true;
        }
        if let Some(ch) = filter[start..].chars().next() {
            offset = start + ch.len_utf8();
        } else {
            break;
        }
    }
    false
}

/// Thu thập danh sách `rowid` trong `vector_dlq` khớp chính xác ranh giới định danh với một
/// trong các `domains` trong cùng transaction (LD11-01).
fn collect_matching_vector_dlq_rowids(
    tx: &rusqlite::Transaction<'_>,
    domains: &[&str],
) -> Result<Vec<i64>, rusqlite::Error> {
    let mut stmt = tx.prepare("SELECT rowid, delete_filter FROM vector_dlq")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut matched = Vec::new();
    for row in rows {
        let (rowid, filter) = row?;
        if domains
            .iter()
            .any(|domain| delete_filter_matches_domain(&filter, domain))
        {
            matched.push(rowid);
        }
    }
    Ok(matched)
}

/// Xoá đúng các `rowid` của `vector_dlq` đã đếm trước trong cùng transaction và kiểm số lượng.
fn delete_vector_dlq_rowids(
    tx: &rusqlite::Transaction<'_>,
    rowids: &[i64],
    expected: i64,
) -> Result<(), rusqlite::Error> {
    let mut deleted = 0usize;
    for &rowid in rowids {
        deleted += tx.execute("DELETE FROM vector_dlq WHERE rowid = ?1", [rowid])?;
    }
    if deleted as i64 != expected {
        return Err(mismatch("vector_dlq", expected, deleted));
    }
    Ok(())
}

/// Xóa toàn bộ bộ nhớ cá nhân của subject local.
///
/// Xóa toàn bộ dữ liệu của một subject (người dùng) theo owner domain.
/// Hỗ trợ cả chủ thể local lẫn các tenant ngoại vi (Telegram, REST, v.v.).
pub fn delete_subject(
    conn: &Connection,
    owner_id: &str,
    dry_run: bool,
) -> Result<SubjectDeletionReport, rusqlite::Error> {
    let owner_id = owner_id.trim();
    if owner_id.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "owner_id must not be empty".to_string(),
        ));
    }

    // LD11-02: chấp nhận cả "local" lẫn chuỗi domain chuẩn "memory_owner:local".
    let is_local = owner_id == "local" || owner_id == "memory_owner:local";
    let (owner_domain, legacy_domain) = if is_local {
        (
            "memory_owner:local".to_string(),
            Some("memory_owner:legacy_unowned".to_string()),
        )
    } else {
        let dom = if owner_id.starts_with("memory_owner:") {
            owner_id.to_string()
        } else {
            format!("memory_owner:{}", owner_id)
        };
        (dom, None)
    };

    let request_id = format!("subdel_{}", uuid::Uuid::new_v4());
    let scope_hash = subject_scope_hash(&owner_domain);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;

    conn.execute_batch("PRAGMA secure_delete = ON;")?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;

    let vector_dlq_rowids = if let Some(ref leg) = legacy_domain {
        collect_matching_vector_dlq_rowids(&tx, &[owner_domain.as_str(), leg.as_str()])?
    } else {
        collect_matching_vector_dlq_rowids(&tx, &[owner_domain.as_str()])?
    };

    let (
        events,
        vectors_meta,
        vec_idx,
        vectors_fts,
        dlq,
        vector_dlq,
        conversations,
        conversation_messages,
        evidence_tombstoned,
    ) = if let Some(ref leg) = legacy_domain {
        let domains = [&owner_domain, leg];
        let count_domains = |sql: &str| -> Result<i64, rusqlite::Error> {
            tx.query_row(sql, domains, |row| row.get(0))
        };
        let events = count_domains("SELECT COUNT(*) FROM events WHERE domain IN (?1, ?2)")?;
        let vectors_meta =
            count_domains("SELECT COUNT(*) FROM vectors_meta WHERE domain IN (?1, ?2)")?;
        let vec_idx = count_domains(
            "SELECT COUNT(*) FROM vec_idx
             WHERE rowid IN (
                 SELECT id FROM vectors_meta WHERE domain IN (?1, ?2)
             )",
        )?;
        let vectors_fts = count_domains(
            "SELECT COUNT(*) FROM vectors_fts
             WHERE rowid IN (
                 SELECT id FROM vectors_meta WHERE domain IN (?1, ?2)
             )",
        )?;
        let dlq = count_domains(
            "SELECT COUNT(*) FROM dlq_consolidation
             WHERE session_id IN (
                 SELECT eventId FROM events WHERE domain IN (?1, ?2)
             )",
        )?;
        let vector_dlq = vector_dlq_rowids.len() as i64;
        let conversations =
            count_domains("SELECT COUNT(*) FROM conversations WHERE owner_domain IN (?1, ?2)")?;
        let conversation_messages = count_domains(
            "SELECT COUNT(*) FROM conversation_messages WHERE owner_domain IN (?1, ?2)",
        )?;
        let evidence_tombstoned = count_domains(
            "SELECT COUNT(*) FROM evidence_log
             WHERE tombstoned_at IS NULL
               AND (
                   turn_id IN (
                       SELECT eventId FROM events WHERE domain IN (?1, ?2)
                       UNION
                       SELECT source_event_id FROM conversation_messages
                       WHERE owner_domain IN (?1, ?2)
                         AND source_event_id IS NOT NULL AND source_event_id != ''
                   )
                   OR COALESCE(channel, 'desktop') != 'telegram'
               )",
        )?;
        (
            events,
            vectors_meta,
            vec_idx,
            vectors_fts,
            dlq,
            vector_dlq,
            conversations,
            conversation_messages,
            evidence_tombstoned,
        )
    } else {
        let domains = [&owner_domain];
        let count_domains = |sql: &str| -> Result<i64, rusqlite::Error> {
            tx.query_row(sql, domains, |row| row.get(0))
        };
        let events = count_domains("SELECT COUNT(*) FROM events WHERE domain = ?1")?;
        let vectors_meta = count_domains("SELECT COUNT(*) FROM vectors_meta WHERE domain = ?1")?;
        let vec_idx = count_domains(
            "SELECT COUNT(*) FROM vec_idx
             WHERE rowid IN (
                 SELECT id FROM vectors_meta WHERE domain = ?1
             )",
        )?;
        let vectors_fts = count_domains(
            "SELECT COUNT(*) FROM vectors_fts
             WHERE rowid IN (
                 SELECT id FROM vectors_meta WHERE domain = ?1
             )",
        )?;
        let dlq = count_domains(
            "SELECT COUNT(*) FROM dlq_consolidation
             WHERE session_id IN (
                 SELECT eventId FROM events WHERE domain = ?1
             )",
        )?;
        let vector_dlq = vector_dlq_rowids.len() as i64;
        let conversations =
            count_domains("SELECT COUNT(*) FROM conversations WHERE owner_domain = ?1")?;
        let conversation_messages =
            count_domains("SELECT COUNT(*) FROM conversation_messages WHERE owner_domain = ?1")?;
        let evidence_tombstoned = count_domains(
            "SELECT COUNT(*) FROM evidence_log
             WHERE tombstoned_at IS NULL
               AND turn_id IN (
                   SELECT eventId FROM events WHERE domain = ?1
                   UNION
                   SELECT source_event_id FROM conversation_messages
                   WHERE owner_domain = ?1
                     AND source_event_id IS NOT NULL AND source_event_id != ''
               )",
        )?;
        (
            events,
            vectors_meta,
            vec_idx,
            vectors_fts,
            dlq,
            vector_dlq,
            conversations,
            conversation_messages,
            evidence_tombstoned,
        )
    };

    let scalar_count = |table: &str| -> Result<i64, rusqlite::Error> {
        tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
    };

    let (l3_edges, l3_nodes) = if let Some(ref leg) = legacy_domain {
        let domains = [&owner_domain, leg];
        let edges: i64 = tx.query_row(
            "SELECT COUNT(*) FROM l3_edges WHERE owner_domain IN (?1, ?2)",
            domains,
            |row| row.get(0),
        )?;
        // Với `local`: xoá mọi nút không còn bị cạnh của chủ khác tham chiếu
        // (gồm nút từ cạnh `local`/`legacy_unowned` và nút mồ côi cũ, nhưng giữ nguyên nút
        // mà chủ khác như `telegram:*` vẫn đang dùng).
        let nodes: i64 = tx.query_row(
            "SELECT COUNT(*) FROM l3_nodes
             WHERE id NOT IN (
                 SELECT source FROM l3_edges WHERE owner_domain NOT IN (?1, ?2)
                 UNION
                 SELECT target FROM l3_edges WHERE owner_domain NOT IN (?1, ?2)
             )",
            domains,
            |row| row.get(0),
        )?;
        (edges, nodes)
    } else {
        let domains = [&owner_domain];
        let edges: i64 = tx.query_row(
            "SELECT COUNT(*) FROM l3_edges WHERE owner_domain = ?1",
            domains,
            |row| row.get(0),
        )?;
        let nodes: i64 = tx.query_row(
            "WITH doomed_edges AS (
                 SELECT rowid, source, target FROM l3_edges WHERE owner_domain = ?1
             ),
             candidate_nodes AS (
                 SELECT source AS id FROM doomed_edges
                 UNION
                 SELECT target AS id FROM doomed_edges
             ),
             surviving_nodes AS (
                 SELECT source AS id FROM l3_edges WHERE owner_domain != ?1
                 UNION
                 SELECT target AS id FROM l3_edges WHERE owner_domain != ?1
             )
             SELECT COUNT(*) FROM candidate_nodes
             WHERE id NOT IN (SELECT id FROM surviving_nodes)",
            domains,
            |row| row.get(0),
        )?;
        (edges, nodes)
    };

    let counts = SubjectDeletionCounts {
        events,
        vectors_meta,
        vec_idx,
        vectors_fts,
        checkpoints: if is_local {
            scalar_count("agent_checkpoints")?
        } else {
            0
        },
        consolidation_checkpoints: if is_local {
            scalar_count("consolidation_checkpoints")?
        } else {
            0
        },
        dlq,
        vector_dlq,
        facts: if is_local { scalar_count("facts")? } else { 0 },
        fact_backups: if is_local {
            scalar_count("facts_locked_backup")?
        } else {
            0
        },
        turns: if is_local {
            scalar_count("turn_layer_nodes")?
        } else {
            0
        },
        l3_edges,
        l3_nodes,
        conversations,
        conversation_messages,
        fact_evidence: if is_local {
            scalar_count("fact_evidence")?
        } else {
            0
        },
        facts_fts: if is_local {
            scalar_count("facts_fts")?
        } else {
            0
        },
        evidence_tombstoned,
    };

    let counts_json = serde_json::to_string(&counts)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    tx.execute(
        "INSERT INTO deletion_audit
         (audit_id, scope_hash, dry_run, counts_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![request_id, scope_hash, i64::from(dry_run), counts_json, now],
    )?;

    if !dry_run {
        let exact_delete =
            |sql: &str, expected: i64, projection: &str| -> Result<(), rusqlite::Error> {
                let deleted = tx.execute(sql, [])?;
                if deleted as i64 != expected {
                    return Err(mismatch(projection, expected, deleted));
                }
                Ok(())
            };

        if is_local {
            exact_delete(
                "DELETE FROM facts_locked_backup",
                counts.fact_backups,
                "facts_locked_backup",
            )?;
            exact_delete(
                "DELETE FROM fact_evidence",
                counts.fact_evidence,
                "fact_evidence",
            )?;
            exact_delete("DELETE FROM facts_fts", counts.facts_fts, "facts_fts")?;
            tx.execute(
                "UPDATE facts SET superseded_by = NULL WHERE superseded_by IS NOT NULL",
                [],
            )?;
            exact_delete("DELETE FROM facts", counts.facts, "facts")?;
        }

        if let Some(ref leg) = legacy_domain {
            let domains = [&owner_domain, leg];
            let tombstoned = tx.execute(
                "UPDATE evidence_log
                 SET tombstoned_at = ?3,
                     tombstone_reason = 'subject_deleted'
                 WHERE tombstoned_at IS NULL
                   AND (
                       turn_id IN (
                           SELECT eventId FROM events WHERE domain IN (?1, ?2)
                           UNION
                           SELECT source_event_id FROM conversation_messages
                           WHERE owner_domain IN (?1, ?2)
                             AND source_event_id IS NOT NULL AND source_event_id != ''
                       )
                       OR COALESCE(channel, 'desktop') != 'telegram'
                   )",
                rusqlite::params![&owner_domain, leg, now],
            )?;
            if tombstoned as i64 != counts.evidence_tombstoned {
                return Err(mismatch(
                    "evidence_log",
                    counts.evidence_tombstoned,
                    tombstoned,
                ));
            }
            let deleted = tx.execute(
                "DELETE FROM conversation_messages WHERE owner_domain IN (?1, ?2)",
                domains,
            )?;
            if deleted as i64 != counts.conversation_messages {
                return Err(mismatch(
                    "conversation_messages",
                    counts.conversation_messages,
                    deleted,
                ));
            }
            let deleted = tx.execute(
                "DELETE FROM conversations WHERE owner_domain IN (?1, ?2)",
                domains,
            )?;
            if deleted as i64 != counts.conversations {
                return Err(mismatch("conversations", counts.conversations, deleted));
            }
            let deleted = tx.execute(
                "DELETE FROM dlq_consolidation
                 WHERE session_id IN (
                     SELECT eventId FROM events WHERE domain IN (?1, ?2)
                 )",
                domains,
            )?;
            if deleted as i64 != counts.dlq {
                return Err(mismatch("dlq_consolidation", counts.dlq, deleted));
            }
            delete_vector_dlq_rowids(&tx, &vector_dlq_rowids, counts.vector_dlq)?;
            for (table, expected) in [
                ("vectors_fts", counts.vectors_fts),
                ("vec_idx", counts.vec_idx),
            ] {
                let deleted = tx.execute(
                    &format!(
                        "DELETE FROM {table}
                         WHERE rowid IN (
                             SELECT id FROM vectors_meta WHERE domain IN (?1, ?2)
                         )"
                    ),
                    domains,
                )?;
                if deleted as i64 != expected {
                    return Err(mismatch(table, expected, deleted));
                }
            }
            let deleted =
                tx.execute("DELETE FROM vectors_meta WHERE domain IN (?1, ?2)", domains)?;
            if deleted as i64 != counts.vectors_meta {
                return Err(mismatch("vectors_meta", counts.vectors_meta, deleted));
            }
            let deleted = tx.execute("DELETE FROM events WHERE domain IN (?1, ?2)", domains)?;
            if deleted as i64 != counts.events {
                return Err(mismatch("events", counts.events, deleted));
            }
        } else {
            let domains = [&owner_domain];
            let tombstoned = tx.execute(
                "UPDATE evidence_log
                 SET tombstoned_at = ?2,
                     tombstone_reason = 'subject_deleted'
                 WHERE tombstoned_at IS NULL
                   AND turn_id IN (
                       SELECT eventId FROM events WHERE domain = ?1
                       UNION
                       SELECT source_event_id FROM conversation_messages
                       WHERE owner_domain = ?1
                         AND source_event_id IS NOT NULL AND source_event_id != ''
                   )",
                rusqlite::params![&owner_domain, now],
            )?;
            if tombstoned as i64 != counts.evidence_tombstoned {
                return Err(mismatch(
                    "evidence_log",
                    counts.evidence_tombstoned,
                    tombstoned,
                ));
            }
            let deleted = tx.execute(
                "DELETE FROM conversation_messages WHERE owner_domain = ?1",
                domains,
            )?;
            if deleted as i64 != counts.conversation_messages {
                return Err(mismatch(
                    "conversation_messages",
                    counts.conversation_messages,
                    deleted,
                ));
            }
            let deleted =
                tx.execute("DELETE FROM conversations WHERE owner_domain = ?1", domains)?;
            if deleted as i64 != counts.conversations {
                return Err(mismatch("conversations", counts.conversations, deleted));
            }
            let deleted = tx.execute(
                "DELETE FROM dlq_consolidation
                 WHERE session_id IN (
                     SELECT eventId FROM events WHERE domain = ?1
                 )",
                domains,
            )?;
            if deleted as i64 != counts.dlq {
                return Err(mismatch("dlq_consolidation", counts.dlq, deleted));
            }
            delete_vector_dlq_rowids(&tx, &vector_dlq_rowids, counts.vector_dlq)?;
            for (table, expected) in [
                ("vectors_fts", counts.vectors_fts),
                ("vec_idx", counts.vec_idx),
            ] {
                let deleted = tx.execute(
                    &format!(
                        "DELETE FROM {table}
                         WHERE rowid IN (
                             SELECT id FROM vectors_meta WHERE domain = ?1
                         )"
                    ),
                    domains,
                )?;
                if deleted as i64 != expected {
                    return Err(mismatch(table, expected, deleted));
                }
            }
            let deleted = tx.execute("DELETE FROM vectors_meta WHERE domain = ?1", domains)?;
            if deleted as i64 != counts.vectors_meta {
                return Err(mismatch("vectors_meta", counts.vectors_meta, deleted));
            }
            let deleted = tx.execute("DELETE FROM events WHERE domain = ?1", domains)?;
            if deleted as i64 != counts.events {
                return Err(mismatch("events", counts.events, deleted));
            }
        }

        if is_local {
            exact_delete(
                "DELETE FROM agent_checkpoints",
                counts.checkpoints,
                "agent_checkpoints",
            )?;
            exact_delete(
                "DELETE FROM consolidation_checkpoints",
                counts.consolidation_checkpoints,
                "consolidation_checkpoints",
            )?;
            exact_delete(
                "DELETE FROM turn_layer_nodes",
                counts.turns,
                "turn_layer_nodes",
            )?;
        }

        if let Some(ref leg) = legacy_domain {
            let domains = [&owner_domain, leg];
            let deleted = tx.execute(
                "DELETE FROM l3_edges WHERE owner_domain IN (?1, ?2)",
                domains,
            )?;
            if deleted as i64 != counts.l3_edges {
                return Err(mismatch("l3_edges", counts.l3_edges, deleted));
            }
            let deleted = tx.execute(
                "DELETE FROM l3_nodes
                 WHERE id NOT IN (
                     SELECT source FROM l3_edges
                     UNION
                     SELECT target FROM l3_edges
                 )",
                [],
            )?;
            if deleted as i64 != counts.l3_nodes {
                return Err(mismatch("l3_nodes", counts.l3_nodes, deleted));
            }
        } else {
            let candidate_l3_node_ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT DISTINCT id FROM (
                         SELECT source AS id FROM l3_edges WHERE owner_domain = ?1
                         UNION
                         SELECT target AS id FROM l3_edges WHERE owner_domain = ?1
                     )",
                )?;
                let rows = stmt.query_map([&owner_domain], |row| row.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            let deleted = tx.execute(
                "DELETE FROM l3_edges WHERE owner_domain = ?1",
                [&owner_domain],
            )?;
            if deleted as i64 != counts.l3_edges {
                return Err(mismatch("l3_edges", counts.l3_edges, deleted));
            }
            let mut deleted_l3_nodes = 0usize;
            for node_id in &candidate_l3_node_ids {
                deleted_l3_nodes += tx.execute(
                    "DELETE FROM l3_nodes
                     WHERE id = ?1
                       AND NOT EXISTS (
                           SELECT 1 FROM l3_edges WHERE source = ?1 OR target = ?1
                       )",
                    [node_id],
                )?;
            }
            if deleted_l3_nodes as i64 != counts.l3_nodes {
                return Err(mismatch("l3_nodes", counts.l3_nodes, deleted_l3_nodes));
            }
        }
    }
    tx.commit()?;
    if !dry_run && counts.facts > 0 {
        crate::active_recall::mark_facts_mutated();
    }
    if !dry_run && (counts.l3_edges > 0 || counts.l3_nodes > 0) {
        crate::db::csr_graph::mark_l3_graph_mutated(conn);
    }

    let wal_truncated = if dry_run {
        false
    } else {
        truncate_wal(conn, "subject deletion")
    };
    Ok(SubjectDeletionReport {
        request_id,
        scope_hash,
        dry_run,
        counts,
        wal_truncated,
    })
}

/// Xóa các hội thoại không có hoạt động mới hơn `cutoff_ms`.
///
/// Mỗi batch tối đa 25 hội thoại. Mỗi hội thoại là một transaction/audit độc
/// lập, nên nếu tiến trình dừng giữa batch thì lần chạy sau tiếp tục từ dữ liệu
/// còn lại mà không lặp xóa hay cần cursor bên ngoài.
pub fn sweep_conversation_retention(
    conn: &Connection,
    owner_id: &str,
    cutoff_ms: i64,
    batch_limit: usize,
    dry_run: bool,
) -> Result<RetentionSweepReport, rusqlite::Error> {
    let owner_id = owner_id.trim();
    if owner_id.is_empty() || cutoff_ms <= 0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "owner_id must not be empty and cutoff_ms must be positive".to_string(),
        ));
    }
    let owner_domain = format!("memory_owner:{owner_id}");
    let batch_limit = batch_limit.clamp(1, 25);
    let eligible_cte = "
        WITH activity AS (
            SELECT category, MAX(timestamp) AS last_activity
            FROM events
            WHERE domain = ?1
              AND category LIKE 'conversation:%'
              AND length(category) > length('conversation:')
            GROUP BY category
            UNION ALL
            SELECT category, MAX(created_at) AS last_activity
            FROM vectors_meta
            WHERE domain = ?1
              AND category LIKE 'conversation:%'
              AND length(category) > length('conversation:')
            GROUP BY category
            UNION ALL
            SELECT category, MAX(created_at) AS last_activity
            FROM l3_edges
            WHERE owner_domain = ?1
              AND category LIKE 'conversation:%'
              AND length(category) > length('conversation:')
              AND created_at > 0
            GROUP BY category
        ),
        eligible AS (
            SELECT category, MAX(last_activity) AS last_activity
            FROM activity
            GROUP BY category
            HAVING MAX(last_activity) < ?2
        )";
    let total: i64 = conn.query_row(
        &format!("{eligible_cte} SELECT COUNT(*) FROM eligible"),
        rusqlite::params![owner_domain, cutoff_ms],
        |row| row.get(0),
    )?;
    let candidates = {
        let mut statement = conn.prepare(&format!(
            "{eligible_cte}
             SELECT substr(category, length('conversation:') + 1)
             FROM eligible
             ORDER BY last_activity, category
             LIMIT ?3"
        ))?;
        statement
            .query_map(
                rusqlite::params![owner_domain, cutoff_ms, batch_limit as i64],
                |row| row.get::<_, String>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?
    };
    let has_more = total > candidates.len() as i64;
    let mut deletions = Vec::with_capacity(candidates.len());
    for conversation_id in &candidates {
        deletions.push(delete_conversation(
            conn,
            owner_id,
            conversation_id,
            dry_run,
        )?);
    }

    Ok(RetentionSweepReport {
        scope_hash: subject_scope_hash(&owner_domain),
        cutoff_ms,
        batch_limit,
        dry_run,
        candidates,
        deletions,
        has_more,
    })
}

pub(crate) fn truncate_wal(conn: &Connection, operation: &str) -> bool {
    match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
        ))
    }) {
        Ok((busy, log_frames, checkpointed)) => {
            busy == 0 && (log_frames <= 0 || checkpointed == log_frames)
        }
        Err(error) => {
            tracing::warn!(%error, %operation, "privacy deletion could not truncate WAL");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{DatabasePool, Fact};

    #[test]
    fn lg07_ld11_01_delete_subject_vector_dlq_does_not_cross_delete_prefix_tenant() {
        let dir = tempfile::tempdir().unwrap();
        let pool = DatabasePool::new(dir.path().join("ld11_01.db")).unwrap();
        let conn = pool.writer.get().unwrap();

        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status, retry_count) VALUES (?1, 'pending', 0)",
            ["domain = 'memory_owner:telegram:10'"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status, retry_count) VALUES (?1, 'pending', 0)",
            ["domain = 'memory_owner:telegram:100'"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status, retry_count) VALUES (?1, 'pending', 0)",
            [r#"{"domain":"memory_owner:telegram:10","vec":"a"}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status, retry_count) VALUES (?1, 'pending', 0)",
            [r#"{"domain":"memory_owner:telegram:100","vec":"b"}"#],
        )
        .unwrap();

        let dry = delete_subject(&conn, "telegram:10", true).unwrap();
        assert_eq!(
            dry.counts.vector_dlq, 2,
            "LD11-01: dry-run xoá telegram:10 chỉ được đếm đúng 2 dòng của telegram:10 (không chạm telegram:100)"
        );

        let report = delete_subject(&conn, "telegram:10", false).unwrap();
        assert_eq!(
            report.counts.vector_dlq, 2,
            "LD11-01: xoá telegram:10 chỉ được xoá 2 dòng vector_dlq của telegram:10"
        );

        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM vector_dlq", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            remaining, 2,
            "LD11-01: 2 dòng vector_dlq của telegram:100 phải còn nguyên vẹn"
        );
    }

    #[test]
    fn ld20_535_1_delete_subject_vector_dlq_respects_unicode_tenant_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let pool = DatabasePool::new(dir.path().join("ld20_535_1.db")).unwrap();
        let conn = pool.writer.get().unwrap();

        for filter in [
            "domain = 'memory_owner:an'",
            "domain = 'memory_owner:anđ'",
            r#"{"domain":"memory_owner:an","vec":"a"}"#,
            r#"{"domain":"memory_owner:anđ","vec":"b"}"#,
        ] {
            conn.execute(
                "INSERT INTO vector_dlq (delete_filter, status, retry_count) VALUES (?1, 'pending', 0)",
                [filter],
            )
            .unwrap();
        }

        let dry = delete_subject(&conn, "an", true).unwrap();
        assert_eq!(
            dry.counts.vector_dlq, 2,
            "LD20-535-1: dry-run xoá 'an' không được khớp nhầm tenant Unicode 'anđ'"
        );

        let report = delete_subject(&conn, "an", false).unwrap();
        assert_eq!(
            report.counts.vector_dlq, 2,
            "LD20-535-1: xoá 'an' chỉ được xoá 2 dòng của 'memory_owner:an'"
        );

        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM vector_dlq", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            remaining, 2,
            "LD20-535-1: 2 dòng vector_dlq của 'memory_owner:anđ' phải còn nguyên vẹn"
        );
    }

    #[test]
    fn lg07_ld11_02_delete_subject_memory_owner_local_deletes_local_tables() {
        let dir = tempfile::tempdir().unwrap();
        let pool = DatabasePool::new(dir.path().join("ld11_02.db")).unwrap();
        let crypto = crate::EncryptionEngine::new("ld11-02-local-delete-test-key-32");
        let conn = pool.writer.get().unwrap();

        let fact = Fact {
            key: "lg07_local_fact".to_string(),
            value: "Ha Noi".to_string(),
            createdAt: "2026-12-20".to_string(),
            updatedAt: "2026-12-20".to_string(),
            ttlDays: None,
            source: "user_explicit".to_string(),
            category: Some("profile".to_string()),
            importance: 0.8,
            confidenceScore: 1.0,
            sourceTurnId: None,
            memory_strength: 1.0,
            last_accessed_at: 0,
            access_count: 0,
        };
        crate::db::set_fact(&conn, &crypto, &fact).unwrap();
        conn.execute(
            "INSERT INTO agent_checkpoints(thread_id, state_json) VALUES ('local-session-ld11', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turn_layer_nodes(turnId, temporal_anchor, userMsg, aiReply, createdAt)
             VALUES ('turn-ld11', 1, 'hi', 'hello', '2026-12-20')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO events (eventId, timestamp, domain, category, consolidation_status)
             VALUES ('ev-legacy-ld11', 1, 'memory_owner:legacy_unowned', 'conversation:c1', 'consolidated')",
            [],
        )
        .unwrap();

        let report = delete_subject(&conn, "memory_owner:local", false).unwrap();
        assert_eq!(
            report.counts.facts, 1,
            "LD11-02: delete_subject('memory_owner:local') phải xoá facts cục bộ như 'local'"
        );
        assert_eq!(
            report.counts.checkpoints, 1,
            "LD11-02: delete_subject('memory_owner:local') phải xoá agent_checkpoints cục bộ"
        );
        assert_eq!(
            report.counts.turns, 1,
            "LD11-02: delete_subject('memory_owner:local') phải xoá turn_layer_nodes cục bộ"
        );
        assert_eq!(
            report.counts.events, 1,
            "LD11-02: delete_subject('memory_owner:local') phải dọn cả memory_owner:legacy_unowned"
        );
    }

    #[test]
    fn ld11_01_delete_filter_requires_real_delimiter_boundaries_for_special_chars() {
        // Phải chặn hậu tố chứa ký tự đặc biệt hợp lệ trong owner_id như @, +, /, #, hoặc dấu kết hợp Unicode.
        for non_match in [
            "domain = 'memory_owner:alice@work'",
            "domain = 'memory_owner:alice+1'",
            "domain = 'memory_owner:alice/2'",
            "domain = 'memory_owner:alice#x'",
            "memory_owner:alice@work",
        ] {
            assert!(
                !delete_filter_matches_domain(non_match, "memory_owner:alice"),
                "LD11-01: 'memory_owner:alice' không được khớp nhầm '{non_match}'"
            );
        }
        assert!(
            !delete_filter_matches_domain("domain = 'memory_owner:an\u{0301}'", "memory_owner:an"),
            "LD11-01: 'memory_owner:an' không được khớp nhầm dấu kết hợp U+0301"
        );
        for valid_match in [
            "memory_owner:alice",
            "domain = 'memory_owner:alice'",
            "domain = \"memory_owner:alice\"",
            "domain IN ('memory_owner:alice', 'memory_owner:bob')",
            "domain=memory_owner:alice;",
            "domain = memory_owner:alice AND kind = 'fact'",
        ] {
            assert!(
                delete_filter_matches_domain(valid_match, "memory_owner:alice"),
                "LD11-01: ranh giới hợp lệ phải khớp: '{valid_match}'"
            );
        }

        // Kiểm chứng mức DB thật: xoá 'alice' không được xoá nhầm 'alice@work'.
        let dir = tempfile::tempdir().unwrap();
        let pool = DatabasePool::new(dir.path().join("ld11_01_at.db")).unwrap();
        let conn = pool.writer.get().unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status) VALUES (?1, 'pending')",
            ["domain = 'memory_owner:alice'"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vector_dlq (delete_filter, status) VALUES (?1, 'pending')",
            ["domain = 'memory_owner:alice@work'"],
        )
        .unwrap();

        let report = delete_subject(&conn, "alice", false).unwrap();
        assert_eq!(
            report.counts.vector_dlq, 1,
            "LD11-01: xoá 'alice' chỉ được xoá đúng 1 dòng của 'memory_owner:alice'"
        );
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM vector_dlq", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            remaining, 1,
            "LD11-01: dòng vector_dlq của 'memory_owner:alice@work' phải còn nguyên vẹn"
        );
    }
}
