//! Cryptographic Tamper-Evident Append-Only Audit Ledger (Feature F24).

use crate::cognitive::policy::RiskTier;
use crate::cognitive::redaction::SecretScrubber;
use rusqlite::{Connection, Result as SqlResult, params};
use serde::{Deserialize, Serialize};

pub const GENESIS_PREV_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// Single cryptographically-chained block in the audit ledger.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditBlock {
    pub sequence_num: u64,
    pub block_hash: String,
    pub prev_block_hash: String,
    pub timestamp_ms: i64,
    pub principal: String,
    pub action: String,
    pub target: String,
    pub payload_hash: String,
    pub redacted_payload: String,
    pub risk_tier: RiskTier,
    pub policy_decision: String,
    pub status: String,
    pub duration_ms: Option<u64>,
}

fn update_len_prefixed(hasher: &mut blake3::Hasher, s: &str) {
    hasher.update(&(s.len() as u64).to_le_bytes());
    hasher.update(s.as_bytes());
}

impl AuditBlock {
    /// Computes deterministic, collision-resistant BLAKE3 hash with length-prefixed string fields.
    pub fn compute_hash(
        prev_hash: &str,
        timestamp_ms: i64,
        principal: &str,
        action: &str,
        target: &str,
        payload_hash: &str,
    ) -> String {
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"liva.audit.core.v2\0");
        update_len_prefixed(&mut hasher, prev_hash);
        hasher.update(&timestamp_ms.to_le_bytes());
        update_len_prefixed(&mut hasher, principal);
        update_len_prefixed(&mut hasher, action);
        update_len_prefixed(&mut hasher, target);
        update_len_prefixed(&mut hasher, payload_hash);
        hasher.finalize().to_hex().to_string()
    }

    /// Computes full tamper-evident BLAKE3 block hash (v2, domain-separated with
    /// `b"liva.audit.block.v2\0"`) binding `sequence_num` and all security columns.
    ///
    /// Note: `verify_chain_integrity` intentionally verifies v2 strictly without
    /// falling back to legacy v1 hashes (which omitted `risk_tier`/`policy_decision`/
    /// `status`/`duration_ms` and lacked field separators), preventing downgrade
    /// tampering on security columns.
    #[allow(clippy::too_many_arguments)]
    pub fn compute_full_hash(
        sequence_num: u64,
        prev_hash: &str,
        timestamp_ms: i64,
        principal: &str,
        action: &str,
        target: &str,
        payload_hash: &str,
        risk_tier: RiskTier,
        policy_decision: &str,
        status: &str,
        duration_ms: Option<u64>,
    ) -> String {
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"liva.audit.block.v2\0");
        hasher.update(&sequence_num.to_le_bytes());
        update_len_prefixed(&mut hasher, prev_hash);
        hasher.update(&timestamp_ms.to_le_bytes());
        update_len_prefixed(&mut hasher, principal);
        update_len_prefixed(&mut hasher, action);
        update_len_prefixed(&mut hasher, target);
        update_len_prefixed(&mut hasher, payload_hash);
        update_len_prefixed(&mut hasher, risk_tier.as_str());
        update_len_prefixed(&mut hasher, policy_decision);
        update_len_prefixed(&mut hasher, status);
        match duration_ms {
            Some(d) => {
                hasher.update(&[1u8]);
                hasher.update(&d.to_le_bytes());
            }
            None => {
                hasher.update(&[0u8]);
            }
        }
        hasher.finalize().to_hex().to_string()
    }
}

pub struct Blake3AuditChain;

impl Blake3AuditChain {
    /// Initializes schema and immutability triggers.
    pub fn init_schema(conn: &Connection) -> SqlResult<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS audit_hash_chain (
                sequence_num INTEGER PRIMARY KEY AUTOINCREMENT,
                block_hash TEXT NOT NULL UNIQUE,
                prev_block_hash TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                principal TEXT NOT NULL,
                action TEXT NOT NULL,
                target TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                redacted_payload TEXT NOT NULL,
                risk_tier TEXT NOT NULL,
                policy_decision TEXT NOT NULL,
                status TEXT NOT NULL,
                duration_ms INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_audit_chain_block_hash ON audit_hash_chain(block_hash);
            CREATE INDEX IF NOT EXISTS idx_audit_chain_prev_hash ON audit_hash_chain(prev_block_hash);
            CREATE INDEX IF NOT EXISTS idx_audit_chain_timestamp ON audit_hash_chain(timestamp_ms);

            -- Immutability Trigger: Prohibit UPDATE
            CREATE TRIGGER IF NOT EXISTS trg_audit_chain_no_update
            BEFORE UPDATE ON audit_hash_chain
            BEGIN
                SELECT RAISE(ABORT, 'Audit log is strictly append-only: UPDATE operations are prohibited');
            END;

            -- Immutability Trigger: Prohibit DELETE
            CREATE TRIGGER IF NOT EXISTS trg_audit_chain_no_delete
            BEFORE DELETE ON audit_hash_chain
            BEGIN
                SELECT RAISE(ABORT, 'Audit log is strictly append-only: DELETE operations are prohibited');
            END;"
        )?;
        Ok(())
    }

    /// Appends a new verified block to the chain.
    #[allow(clippy::too_many_arguments)]
    pub fn append_entry(
        conn: &Connection,
        principal: &str,
        action: &str,
        target: &str,
        raw_payload: &str,
        risk_tier: RiskTier,
        policy_decision: &str,
        status: &str,
        duration_ms: Option<u64>,
    ) -> SqlResult<AuditBlock> {
        let in_autocommit = conn.is_autocommit();
        if in_autocommit {
            conn.execute_batch("BEGIN IMMEDIATE")?;
        } else {
            conn.execute_batch("SAVEPOINT liva_audit_append")?;
        }

        let res = (|| -> SqlResult<AuditBlock> {
            let (latest_seq, latest_hash) =
                Self::get_latest_tip(conn)?.unwrap_or_else(|| (0, GENESIS_PREV_HASH.to_string()));

            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;

            let redacted_payload = SecretScrubber::scrub(raw_payload);
            let payload_hash = blake3::hash(redacted_payload.as_bytes())
                .to_hex()
                .to_string();

            let new_seq = latest_seq + 1;
            // SQLite INTEGER is signed 64-bit; clamp before hashing and storing so
            // stored value, returned AuditBlock, and verified hash always match.
            let duration_ms = duration_ms.map(|d| d.min(i64::MAX as u64));

            let block_hash = AuditBlock::compute_full_hash(
                new_seq,
                &latest_hash,
                now_ms,
                principal,
                action,
                target,
                &payload_hash,
                risk_tier,
                policy_decision,
                status,
                duration_ms,
            );

            conn.execute(
                "INSERT INTO audit_hash_chain (
                    sequence_num, block_hash, prev_block_hash, timestamp_ms, principal,
                    action, target, payload_hash, redacted_payload, risk_tier, policy_decision,
                    status, duration_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    new_seq,
                    block_hash,
                    latest_hash,
                    now_ms,
                    principal,
                    action,
                    target,
                    payload_hash,
                    redacted_payload,
                    risk_tier.as_str(),
                    policy_decision,
                    status,
                    duration_ms.map(|d| d as i64),
                ],
            )?;

            Ok(AuditBlock {
                sequence_num: new_seq,
                block_hash,
                prev_block_hash: latest_hash,
                timestamp_ms: now_ms,
                principal: principal.to_string(),
                action: action.to_string(),
                target: target.to_string(),
                payload_hash,
                redacted_payload,
                risk_tier,
                policy_decision: policy_decision.to_string(),
                status: status.to_string(),
                duration_ms,
            })
        })();

        match res {
            Ok(block) => {
                if in_autocommit {
                    conn.execute_batch("COMMIT")?;
                } else {
                    conn.execute_batch("RELEASE SAVEPOINT liva_audit_append")?;
                }
                Ok(block)
            }
            Err(e) => {
                if in_autocommit {
                    let _ = conn.execute_batch("ROLLBACK");
                } else {
                    let _ = conn.execute_batch(
                        "ROLLBACK TO SAVEPOINT liva_audit_append; RELEASE SAVEPOINT liva_audit_append",
                    );
                }
                Err(e)
            }
        }
    }

    /// Linear forward verification of the entire hash chain from Genesis to tip.
    pub fn verify_chain_integrity(conn: &Connection) -> Result<usize, String> {
        let mut stmt = conn
            .prepare(
                "SELECT sequence_num, block_hash, prev_block_hash, timestamp_ms, principal,
                        action, target, payload_hash, redacted_payload, risk_tier, policy_decision,
                        status, duration_ms
                 FROM audit_hash_chain
                 ORDER BY sequence_num ASC",
            )
            .map_err(|e| e.to_string())?;

        let rows = stmt
            .query_map([], |row| {
                let risk_str: String = row.get(9)?;
                let duration_raw: Option<i64> = row.get(12)?;
                Ok((
                    row.get::<_, u64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                    risk_str,
                    row.get::<_, String>(10)?,
                    row.get::<_, String>(11)?,
                    duration_raw,
                ))
            })
            .map_err(|e| e.to_string())?;

        let mut expected_prev = GENESIS_PREV_HASH.to_string();
        let mut count = 0;

        for (expected_seq, r) in (1_u64..).zip(rows) {
            let (
                sequence_num,
                block_hash,
                prev_block_hash,
                timestamp_ms,
                principal,
                action,
                target,
                payload_hash,
                redacted_payload,
                risk_str,
                policy_decision,
                status,
                duration_raw,
            ) = r.map_err(|e| e.to_string())?;

            let risk_tier = RiskTier::from_str_loose(&risk_str).ok_or_else(|| {
                format!("Audit block {sequence_num} has invalid risk_tier '{risk_str}'")
            })?;
            let duration_ms = match duration_raw {
                Some(d) if d < 0 => {
                    return Err(format!(
                        "Audit block {sequence_num} has negative duration_ms {d}"
                    ));
                }
                Some(d) => Some(d as u64),
                None => None,
            };

            let block = AuditBlock {
                sequence_num,
                block_hash,
                prev_block_hash,
                timestamp_ms,
                principal,
                action,
                target,
                payload_hash,
                redacted_payload,
                risk_tier,
                policy_decision,
                status,
                duration_ms,
            };

            count += 1;

            // Invariant 1: Pointer continuity (checked first so deleted middle blocks report prev_hash break)
            if block.prev_block_hash != expected_prev {
                return Err(format!(
                    "Audit chain broken at block {}: prev_hash mismatch (expected {}, found {})",
                    block.sequence_num, expected_prev, block.prev_block_hash
                ));
            }

            // Invariant 1b: Strictly contiguous sequence numbers from 1
            if block.sequence_num != expected_seq {
                return Err(format!(
                    "Audit chain sequence mismatch: expected {}, found {}",
                    expected_seq, block.sequence_num
                ));
            }

            // Invariant 2: Payload integrity
            let computed_payload_hash = blake3::hash(block.redacted_payload.as_bytes())
                .to_hex()
                .to_string();
            if computed_payload_hash != block.payload_hash {
                return Err(format!(
                    "Audit payload tampered at block {}: payload hash mismatch",
                    block.sequence_num
                ));
            }

            // Invariant 3: Full block hash integrity (binds sequence_num + security columns)
            let computed_block_hash = AuditBlock::compute_full_hash(
                block.sequence_num,
                &block.prev_block_hash,
                block.timestamp_ms,
                &block.principal,
                &block.action,
                &block.target,
                &block.payload_hash,
                block.risk_tier,
                &block.policy_decision,
                &block.status,
                block.duration_ms,
            );
            if computed_block_hash != block.block_hash {
                return Err(format!(
                    "Audit block corrupted at block {}: block hash mismatch",
                    block.sequence_num
                ));
            }

            expected_prev = block.block_hash;
        }

        Ok(count)
    }

    pub fn get_latest_tip(conn: &Connection) -> SqlResult<Option<(u64, String)>> {
        let mut stmt = conn.prepare(
            "SELECT sequence_num, block_hash FROM audit_hash_chain ORDER BY sequence_num DESC LIMIT 1",
        )?;
        let mut rows = stmt.query([])?;
        if let Some(r) = rows.next()? {
            Ok(Some((r.get(0)?, r.get(1)?)))
        } else {
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_audit_chain_append_and_verify_clean() {
        let conn = Connection::open_in_memory().unwrap();
        Blake3AuditChain::init_schema(&conn).unwrap();

        // Empty chain verifies cleanly with count 0
        assert_eq!(Blake3AuditChain::verify_chain_integrity(&conn).unwrap(), 0);

        // Append 3 blocks
        let b1 = Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "read_file",
            "notes.md",
            "content: secret",
            RiskTier::R0,
            "allow",
            "success",
            Some(12),
        )
        .unwrap();
        assert_eq!(b1.sequence_num, 1);
        assert_eq!(b1.prev_block_hash, GENESIS_PREV_HASH);

        let b2 = Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "write_file",
            "notes.md",
            "content: updated",
            RiskTier::R1,
            "allow",
            "success",
            Some(20),
        )
        .unwrap();
        assert_eq!(b2.sequence_num, 2);
        assert_eq!(b2.prev_block_hash, b1.block_hash);

        let b3 = Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "send_message",
            "tg:123",
            "hello world",
            RiskTier::R3,
            "confirm",
            "success",
            Some(35),
        )
        .unwrap();
        assert_eq!(b3.sequence_num, 3);
        assert_eq!(b3.prev_block_hash, b2.block_hash);

        // Verification passes with count 3
        assert_eq!(Blake3AuditChain::verify_chain_integrity(&conn).unwrap(), 3);
    }

    #[test]
    fn test_audit_chain_immutability_triggers() {
        let conn = Connection::open_in_memory().unwrap();
        Blake3AuditChain::init_schema(&conn).unwrap();

        Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "exec",
            "cmd",
            "payload",
            RiskTier::R3,
            "allow",
            "ok",
            None,
        )
        .unwrap();

        // UPDATE must be aborted by trigger
        let update_res = conn.execute(
            "UPDATE audit_hash_chain SET action = 'tampered' WHERE sequence_num = 1",
            [],
        );
        assert!(update_res.is_err(), "Trigger must abort UPDATE");

        // DELETE must be aborted by trigger
        let delete_res = conn.execute("DELETE FROM audit_hash_chain WHERE sequence_num = 1", []);
        assert!(delete_res.is_err(), "Trigger must abort DELETE");
    }

    #[test]
    fn lg08_ld10b_05a_compute_hash_separates_fields_no_collision() {
        let h1 = AuditBlock::compute_hash(GENESIS_PREV_HASH, 1000, "a", "bc", "d", "p");
        let h2 = AuditBlock::compute_hash(GENESIS_PREV_HASH, 1000, "ab", "c", "d", "p");
        assert_ne!(
            h1, h2,
            "AuditBlock::compute_hash must length-prefix/separate fields to prevent collisions"
        );
    }

    #[test]
    fn lg08_ld10b_05c_each_security_column_is_bound_to_the_hash() {
        // Sửa từng cột một: sửa nhiều cột cùng lúc thì chỉ cần một cột nằm trong hash là test đã xanh.
        for tamper in [
            "policy_decision = 'allow'",
            "risk_tier = 'read_only'",
            "status = 'success'",
            "duration_ms = 0",
        ] {
            let conn = Connection::open_in_memory().unwrap();
            Blake3AuditChain::init_schema(&conn).unwrap();
            Blake3AuditChain::append_entry(
                &conn,
                "owner",
                "delete_database",
                "main",
                "payload",
                RiskTier::R4,
                "deny",
                "blocked",
                Some(10),
            )
            .unwrap();
            conn.execute("DROP TRIGGER trg_audit_chain_no_update", [])
                .unwrap();
            let changed = conn
                .execute(
                    &format!("UPDATE audit_hash_chain SET {tamper} WHERE sequence_num = 1"),
                    [],
                )
                .unwrap();
            assert_eq!(changed, 1);
            let err = Blake3AuditChain::verify_chain_integrity(&conn)
                .expect_err(&format!("sửa riêng {tamper} phải bị phát hiện"));
            assert!(
                err.to_lowercase().contains("hash"),
                "{tamper}: phải rớt vì hash lệch, không phải vì lỗi khác: {err}"
            );
        }
    }

    #[test]
    fn append_entry_rolls_back_when_commit_fails() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("audit.db");
        let conn = Connection::open(&path).unwrap();
        conn.busy_timeout(std::time::Duration::ZERO).unwrap();
        Blake3AuditChain::init_schema(&conn).unwrap();
        let append = || {
            Blake3AuditChain::append_entry(
                &conn,
                "owner",
                "send_message",
                "t",
                "p",
                RiskTier::R3,
                "allow",
                "success",
                None,
            )
        };

        // DB không WAL: một kết nối đang đọc giữ khoá SHARED nên COMMIT trả SQLITE_BUSY.
        let reader = Connection::open(&path).unwrap();
        reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM audit_hash_chain;")
            .unwrap();
        assert!(
            append().is_err(),
            "COMMIT phải lỗi khi còn kết nối đang đọc"
        );
        assert!(
            conn.is_autocommit(),
            "COMMIT lỗi thì phải ROLLBACK, không để giao dịch bỏ ngỏ"
        );

        reader.execute_batch("COMMIT").unwrap();
        append().unwrap();
        assert_eq!(Blake3AuditChain::verify_chain_integrity(&conn).unwrap(), 1);
    }

    #[test]
    fn lg08_ld10b_05b_verify_chain_detects_security_column_and_seq_tampering() {
        let conn = Connection::open_in_memory().unwrap();
        Blake3AuditChain::init_schema(&conn).unwrap();

        Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "delete_database",
            "main",
            "payload",
            RiskTier::R4,
            "deny",
            "blocked",
            Some(10),
        )
        .unwrap();
        assert_eq!(Blake3AuditChain::verify_chain_integrity(&conn).unwrap(), 1);

        // Simulate offline SQLite tampering by dropping immutability trigger
        conn.execute("DROP TRIGGER trg_audit_chain_no_update", [])
            .unwrap();
        conn.execute(
            "UPDATE audit_hash_chain
             SET policy_decision = 'allow', risk_tier = 'read_only', status = 'success', duration_ms = 0
             WHERE sequence_num = 1",
            [],
        )
        .unwrap();

        let res = Blake3AuditChain::verify_chain_integrity(&conn);
        assert!(
            res.is_err(),
            "verify_chain_integrity MUST fail after tampering policy_decision/risk_tier/status/duration_ms, got: {res:?}"
        );

        // Also verify sequence_num tampering and invalid risk_tier fail closed
        let conn2 = Connection::open_in_memory().unwrap();
        Blake3AuditChain::init_schema(&conn2).unwrap();
        Blake3AuditChain::append_entry(
            &conn2,
            "owner",
            "read_markdown",
            "a.md",
            "p",
            RiskTier::R0,
            "allow",
            "ok",
            None,
        )
        .unwrap();
        conn2
            .execute("DROP TRIGGER trg_audit_chain_no_update", [])
            .unwrap();
        conn2
            .execute(
                "UPDATE audit_hash_chain SET sequence_num = 999 WHERE sequence_num = 1",
                [],
            )
            .unwrap();
        assert!(
            Blake3AuditChain::verify_chain_integrity(&conn2).is_err(),
            "verify_chain_integrity MUST reject non-contiguous sequence_num"
        );
    }

    #[test]
    fn lg08_ld20_536_1_duration_ms_over_i64_max_verifies_cleanly() {
        let conn = Connection::open_in_memory().unwrap();
        Blake3AuditChain::init_schema(&conn).unwrap();

        let block = Blake3AuditChain::append_entry(
            &conn,
            "owner",
            "read_markdown",
            "a.md",
            "payload",
            RiskTier::R0,
            "allow",
            "ok",
            Some(u64::MAX),
        )
        .unwrap();
        assert_eq!(block.duration_ms, Some(i64::MAX as u64));
        assert_eq!(
            Blake3AuditChain::verify_chain_integrity(&conn).unwrap(),
            1,
            "Appended block with u64::MAX duration_ms must clamp before hashing and verify cleanly"
        );
    }
}
