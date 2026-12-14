use crate::crypto::EncryptionEngine;
use rusqlite::{Connection, Result as SqlResult, params};
use serde::{Deserialize, Serialize};

/// Provenance metadata tracking the origin, lineage, confidence, and verification of memory facts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryProvenance {
    /// Optional correlation to the originating PerceptionEvent ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event_id: Option<String>,
    /// Type of origin: "conversation", "user_action", "sensor", "reflection", "direct_statement".
    pub source_type: String,
    /// Identifier of the agent or component that extracted this memory.
    pub agent_id: String,
    /// Model used for extraction (e.g. "qwen3-4b-instruct", "claude-3-5-sonnet").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Calibrated confidence score between 0.0 and 1.0.
    pub confidence_score: f64,
    /// Exact contextual phrase or transcript from which the fact was extracted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_context_excerpt: Option<String>,
    /// Whether the user has explicitly verified or confirmed this fact.
    #[serde(default)]
    pub verified_by_user: bool,
    /// Scoped owner domain (e.g. "memory_owner:local", "memory_owner:telegram:123456").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_domain: Option<String>,
}

impl Default for MemoryProvenance {
    fn default() -> Self {
        Self {
            source_event_id: None,
            source_type: "conversation".to_string(),
            agent_id: "liva_core".to_string(),
            model_id: None,
            confidence_score: 1.0,
            raw_context_excerpt: None,
            verified_by_user: false,
            owner_domain: Some("memory_owner:local".to_string()),
        }
    }
}

impl MemoryProvenance {
    pub fn new(source_type: impl Into<String>, confidence_score: f64) -> Self {
        Self {
            source_event_id: None,
            source_type: source_type.into(),
            agent_id: "liva_core".to_string(),
            model_id: None,
            confidence_score: confidence_score.clamp(0.0, 1.0),
            raw_context_excerpt: None,
            verified_by_user: false,
            owner_domain: Some("memory_owner:local".to_string()),
        }
    }

    pub fn with_source_event(mut self, event_id: impl Into<String>) -> Self {
        self.source_event_id = Some(event_id.into());
        self
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model_id = Some(model.into());
        self
    }

    pub fn with_excerpt(mut self, excerpt: impl Into<String>) -> Self {
        self.raw_context_excerpt = Some(excerpt.into());
        self
    }

    pub fn with_verified(mut self, verified: bool) -> Self {
        self.verified_by_user = verified;
        self
    }

    pub fn with_owner_domain(mut self, domain: impl Into<String>) -> Self {
        self.owner_domain = Some(domain.into());
        self
    }
}

/// A structured cognitive memory fact with rich provenance, temporal interval, and Ebbinghaus strength.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CognitiveFact {
    pub fact_id: String,
    pub key: String,
    pub subject: String,
    pub predicate: String,
    pub value: String,
    pub provenance: MemoryProvenance,
    /// Epoch millisecond timestamp when the fact became true.
    pub effective_from_ms: i64,
    /// Optional epoch millisecond timestamp when the fact expires or becomes invalid.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_until_ms: Option<i64>,
    /// Status: "active", "superseded", "disputed", "quarantined".
    pub status: String,
    pub domain: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub importance: f64,
    pub memory_strength: f64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_accessed_at: i64,
    pub access_count: i64,
}

impl CognitiveFact {
    pub fn new(
        key: impl Into<String>,
        subject: impl Into<String>,
        predicate: impl Into<String>,
        value: impl Into<String>,
        provenance: MemoryProvenance,
    ) -> Self {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let domain = provenance
            .owner_domain
            .clone()
            .unwrap_or_else(|| "memory_owner:local".to_string());

        Self {
            fact_id: format!("fact_{}", uuid::Uuid::new_v4()),
            key: key.into(),
            subject: subject.into(),
            predicate: predicate.into(),
            value: value.into(),
            provenance,
            effective_from_ms: now,
            effective_until_ms: None,
            status: "active".to_string(),
            domain,
            category: None,
            importance: 0.5,
            memory_strength: 1.0,
            created_at_ms: now,
            updated_at_ms: now,
            last_accessed_at: now,
            access_count: 0,
        }
    }

    pub fn with_category(mut self, category: impl Into<String>) -> Self {
        self.category = Some(category.into());
        self
    }

    pub fn with_importance(mut self, importance: f64) -> Self {
        self.importance = importance.clamp(0.0, 1.0);
        self
    }

    pub fn with_effective_interval(mut self, from_ms: i64, until_ms: Option<i64>) -> Self {
        self.effective_from_ms = from_ms;
        self.effective_until_ms = until_ms;
        self
    }

    pub fn is_temporally_valid(&self, now_ms: i64) -> bool {
        if self.effective_from_ms > now_ms {
            return false;
        }
        if let Some(until) = self.effective_until_ms
            && now_ms >= until
        {
            return false;
        }
        true
    }
}

/// A stored conflict record queued for resolution instead of silent overwriting.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryConflictRecord {
    pub conflict_id: String,
    pub fact_key: String,
    pub domain: String,
    pub existing_value: String,
    pub proposed_value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event_id: Option<String>,
    pub conflict_type: String, // "contradiction", "exact_key_divergence", "semantic_divergence", "temporal_drift"
    pub resolution_status: String, // "pending", "resolved_superseded", "resolved_rejected", "resolved_merged"
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<i64>,
}

/// An archived historical version of a superseded or modified fact.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FactHistoryRecord {
    pub history_id: String,
    pub key: String,
    pub domain: String,
    pub old_value: String,
    pub archived_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    pub reason: String, // "superseded", "deleted", "conflict_resolved"
}

/// Result outcome of an intelligent fact upsert operation.
#[derive(Debug, Clone, PartialEq)]
pub enum FactUpsertOutcome {
    /// Fact was freshly created.
    Created,
    /// Fact was updated and previous value archived safely into `facts_history`.
    Superseded { history_id: String },
    /// Contradiction detected; staged to `memory_conflict_queue` without destroying old fact.
    ConflictStaged { conflict_id: String },
}

/// User or agent resolution choice for a queued memory conflict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictResolutionAction {
    AcceptProposed,
    KeepExisting,
    MergeCustom(String),
}

/// Detailed counts from cascading fact deletion.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct FactDeletionCounts {
    pub facts_deleted: i64,
    pub history_deleted: i64,
    pub backups_deleted: i64,
    pub conflicts_deleted: i64,
    pub vectors_meta_deleted: i64,
    pub vec_idx_deleted: i64,
    pub vectors_fts_deleted: i64,
    pub l3_nodes_deleted: i64,
    pub l3_edges_deleted: i64,
    pub wal_truncated: bool,
}

/// Coordinator for Cognitive Memory operations: Provenance, Conflict Detection,
/// Historical Archiving, and Multi-Tier Cascading Delete Propagation.
pub struct CognitiveMemoryCoordinator;

impl CognitiveMemoryCoordinator {
    /// Intelligently upserts a CognitiveFact.
    /// If an existing fact is found with a different value:
    /// - If `auto_archive_on_supersede` is true, archives prior value to `facts_history` and updates active fact.
    /// - If `auto_archive_on_supersede` is false, stages the conflict to `memory_conflict_queue`.
    pub fn upsert_cognitive_fact(
        conn: &Connection,
        engine: &EncryptionEngine,
        fact: &CognitiveFact,
        auto_archive_on_supersede: bool,
    ) -> Result<FactUpsertOutcome, rusqlite::Error> {
        use rusqlite::OptionalExtension;

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let existing_raw: Option<String> = conn
            .query_row("SELECT value FROM facts WHERE key = ?1", [&fact.key], |r| {
                r.get(0)
            })
            .optional()?;

        if let Some(existing_cipher) = existing_raw {
            let existing_plain = match engine.try_decrypt(&existing_cipher) {
                Ok(p) => p,
                Err(_) => {
                    // If locked/undecryptable, backup ciphertext to facts_locked_backup
                    conn.execute(
                        "INSERT INTO facts_locked_backup (key, value, backed_up_at) VALUES (?1, ?2, ?3)",
                        params![&fact.key, &existing_cipher, now_ms / 1000],
                    )?;
                    "[LOCKED_CIPHERTEXT]".to_string()
                }
            };

            // Check if value is identical
            if existing_plain == fact.value {
                // Just update timestamp & access metadata
                conn.execute(
                    "UPDATE facts SET updatedAt = ?1, confidenceScore = ?2, memory_strength = ?3 WHERE key = ?4",
                    params![
                        &fact.updated_at_ms.to_string(),
                        fact.provenance.confidence_score,
                        fact.memory_strength,
                        &fact.key
                    ],
                )?;
                return Ok(FactUpsertOutcome::Created);
            }

            // Value has diverged (conflict or update)
            if auto_archive_on_supersede {
                // Archive existing value to facts_history
                let history_id = format!("hist_{}", uuid::Uuid::new_v4());
                let enc_old = engine.encrypt(&existing_plain).unwrap_or(existing_cipher);

                conn.execute(
                    "INSERT INTO facts_history (history_id, key, domain, old_value, archived_at_ms, superseded_by, reason)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'superseded')",
                    params![
                        history_id,
                        &fact.key,
                        &fact.domain,
                        enc_old,
                        now_ms,
                        &fact.fact_id
                    ],
                )?;

                // Encrypt and update active fact
                let new_cipher = engine.encrypt(&fact.value).map_err(|e| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(
                        e.to_string(),
                    )))
                })?;

                conn.execute(
                    "UPDATE facts SET value = ?1, updatedAt = ?2, confidenceScore = ?3, memory_strength = ?4, source = ?5
                     WHERE key = ?6",
                    params![
                        new_cipher,
                        &fact.updated_at_ms.to_string(),
                        fact.provenance.confidence_score,
                        fact.memory_strength,
                        &fact.provenance.source_type,
                        &fact.key
                    ],
                )?;

                crate::active_recall::mark_facts_mutated();
                Ok(FactUpsertOutcome::Superseded { history_id })
            } else {
                // Stage to memory_conflict_queue
                let conflict_id = format!("conf_{}", uuid::Uuid::new_v4());
                let enc_existing = engine
                    .encrypt(&existing_plain)
                    .unwrap_or_else(|_| existing_plain.clone());
                let enc_proposed = engine
                    .encrypt(&fact.value)
                    .unwrap_or_else(|_| fact.value.clone());

                conn.execute(
                    "INSERT INTO memory_conflict_queue (
                        conflict_id, fact_key, domain, existing_value, proposed_value,
                        source_event_id, conflict_type, resolution_status, created_at_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'contradiction', 'pending', ?7)",
                    params![
                        conflict_id,
                        &fact.key,
                        &fact.domain,
                        enc_existing,
                        enc_proposed,
                        &fact.provenance.source_event_id,
                        now_ms
                    ],
                )?;

                Ok(FactUpsertOutcome::ConflictStaged { conflict_id })
            }
        } else {
            // Fresh fact insertion
            let encrypted_val = engine.encrypt(&fact.value).map_err(|e| {
                rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(
                    e.to_string(),
                )))
            })?;

            conn.execute(
                "INSERT INTO facts (
                    key, value, createdAt, updatedAt, ttlDays, source, category,
                    importance, confidenceScore, sourceTurnId, memory_strength,
                    last_accessed_at, access_count
                ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    &fact.key,
                    encrypted_val,
                    fact.created_at_ms.to_string(),
                    fact.updated_at_ms.to_string(),
                    &fact.provenance.source_type,
                    &fact.category,
                    fact.importance,
                    fact.provenance.confidence_score,
                    &fact.provenance.source_event_id,
                    fact.memory_strength,
                    fact.last_accessed_at,
                    fact.access_count
                ],
            )?;

            crate::active_recall::mark_facts_mutated();
            Ok(FactUpsertOutcome::Created)
        }
    }

    /// Stages a conflict into the `memory_conflict_queue`.
    pub fn stage_conflict(
        conn: &Connection,
        engine: &EncryptionEngine,
        conflict: &MemoryConflictRecord,
    ) -> SqlResult<()> {
        let enc_exist = engine
            .encrypt(&conflict.existing_value)
            .unwrap_or_else(|_| conflict.existing_value.clone());
        let enc_prop = engine
            .encrypt(&conflict.proposed_value)
            .unwrap_or_else(|_| conflict.proposed_value.clone());

        conn.execute(
            "INSERT INTO memory_conflict_queue (
                conflict_id, fact_key, domain, existing_value, proposed_value,
                source_event_id, conflict_type, resolution_status, created_at_ms, resolved_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                conflict.conflict_id,
                conflict.fact_key,
                conflict.domain,
                enc_exist,
                enc_prop,
                conflict.source_event_id,
                conflict.conflict_type,
                conflict.resolution_status,
                conflict.created_at_ms,
                conflict.resolved_at_ms
            ],
        )?;

        Ok(())
    }

    /// Fetches pending conflicts for a domain.
    pub fn get_pending_conflicts(
        conn: &Connection,
        engine: &EncryptionEngine,
        domain: &str,
    ) -> SqlResult<Vec<MemoryConflictRecord>> {
        let mut stmt = conn.prepare(
            "SELECT conflict_id, fact_key, domain, existing_value, proposed_value,
                    source_event_id, conflict_type, resolution_status, created_at_ms, resolved_at_ms
             FROM memory_conflict_queue
             WHERE domain = ?1 AND resolution_status = 'pending'
             ORDER BY created_at_ms ASC",
        )?;

        let rows = stmt.query_map(params![domain], |row| {
            let enc_exist: String = row.get(3)?;
            let enc_prop: String = row.get(4)?;
            let dec_exist = engine.try_decrypt(&enc_exist).unwrap_or(enc_exist);
            let dec_prop = engine.try_decrypt(&enc_prop).unwrap_or(enc_prop);

            Ok(MemoryConflictRecord {
                conflict_id: row.get(0)?,
                fact_key: row.get(1)?,
                domain: row.get(2)?,
                existing_value: dec_exist,
                proposed_value: dec_prop,
                source_event_id: row.get(5)?,
                conflict_type: row.get(6)?,
                resolution_status: row.get(7)?,
                created_at_ms: row.get(8)?,
                resolved_at_ms: row.get(9)?,
            })
        })?;

        let mut results = Vec::new();
        for r in rows {
            results.push(r?);
        }
        Ok(results)
    }

    /// Resolves a queued conflict with the specified action choice.
    pub fn resolve_conflict(
        conn: &Connection,
        engine: &EncryptionEngine,
        conflict_id: &str,
        action: ConflictResolutionAction,
    ) -> Result<bool, rusqlite::Error> {
        use rusqlite::OptionalExtension;

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let mut stmt = conn.prepare(
            "SELECT fact_key, domain, existing_value, proposed_value
             FROM memory_conflict_queue
             WHERE conflict_id = ?1 AND resolution_status = 'pending'",
        )?;

        let row_opt = stmt
            .query_row(params![conflict_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .optional()?;

        let (fact_key, domain, enc_exist, enc_prop) = match row_opt {
            Some(data) => data,
            None => return Ok(false),
        };

        let dec_exist = engine.try_decrypt(&enc_exist).unwrap_or(enc_exist);
        let dec_prop = engine.try_decrypt(&enc_prop).unwrap_or(enc_prop);

        match action {
            ConflictResolutionAction::AcceptProposed => {
                // Archive existing value
                let history_id = format!("hist_{}", uuid::Uuid::new_v4());
                let enc_old = engine
                    .encrypt(&dec_exist)
                    .unwrap_or_else(|_| dec_exist.clone());
                conn.execute(
                    "INSERT INTO facts_history (history_id, key, domain, old_value, archived_at_ms, superseded_by, reason)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'conflict_resolved_accepted')",
                    params![history_id, fact_key, domain, enc_old, now_ms, conflict_id],
                )?;

                // Update active fact with proposed value
                let new_cipher = engine.encrypt(&dec_prop).unwrap_or(dec_prop);
                conn.execute(
                    "INSERT INTO facts (key, value, createdAt, updatedAt, ttlDays, source, category, importance, confidenceScore, memory_strength)
                     VALUES (?1, ?2, ?3, ?3, NULL, 'conflict_resolution', 'profile', 0.5, 1.0, 1.0)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt",
                    params![fact_key, new_cipher, now_ms.to_string()],
                )?;
                crate::active_recall::mark_facts_mutated();

                // Mark conflict as resolved_superseded
                conn.execute(
                    "UPDATE memory_conflict_queue SET resolution_status = 'resolved_superseded', resolved_at_ms = ?1 WHERE conflict_id = ?2",
                    params![now_ms, conflict_id],
                )?;
            }
            ConflictResolutionAction::KeepExisting => {
                // Mark conflict as resolved_rejected
                conn.execute(
                    "UPDATE memory_conflict_queue SET resolution_status = 'resolved_rejected', resolved_at_ms = ?1 WHERE conflict_id = ?2",
                    params![now_ms, conflict_id],
                )?;
            }
            ConflictResolutionAction::MergeCustom(merged_val) => {
                // Archive existing value
                let history_id = format!("hist_{}", uuid::Uuid::new_v4());
                let enc_old = engine
                    .encrypt(&dec_exist)
                    .unwrap_or_else(|_| dec_exist.clone());
                conn.execute(
                    "INSERT INTO facts_history (history_id, key, domain, old_value, archived_at_ms, superseded_by, reason)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'conflict_resolved_merged')",
                    params![history_id, fact_key, domain, enc_old, now_ms, conflict_id],
                )?;

                // Update active fact with merged value
                let new_cipher = engine.encrypt(&merged_val).unwrap_or(merged_val);
                conn.execute(
                    "INSERT INTO facts (key, value, createdAt, updatedAt, ttlDays, source, category, importance, confidenceScore, memory_strength)
                     VALUES (?1, ?2, ?3, ?3, NULL, 'conflict_merge', 'profile', 0.5, 1.0, 1.0)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt",
                    params![fact_key, new_cipher, now_ms.to_string()],
                )?;
                crate::active_recall::mark_facts_mutated();

                // Mark conflict as resolved_merged
                conn.execute(
                    "UPDATE memory_conflict_queue SET resolution_status = 'resolved_merged', resolved_at_ms = ?1 WHERE conflict_id = ?2",
                    params![now_ms, conflict_id],
                )?;
            }
        }

        Ok(true)
    }

    /// Fetches the version history of a memory fact.
    pub fn get_fact_history(
        conn: &Connection,
        engine: &EncryptionEngine,
        key: &str,
        domain: &str,
    ) -> SqlResult<Vec<FactHistoryRecord>> {
        let mut stmt = conn.prepare(
            "SELECT history_id, key, domain, old_value, archived_at_ms, superseded_by, reason
             FROM facts_history
             WHERE key = ?1 AND domain = ?2
             ORDER BY archived_at_ms DESC",
        )?;

        let rows = stmt.query_map(params![key, domain], |row| {
            let enc_val: String = row.get(3)?;
            let dec_val = engine.try_decrypt(&enc_val).unwrap_or(enc_val);

            Ok(FactHistoryRecord {
                history_id: row.get(0)?,
                key: row.get(1)?,
                domain: row.get(2)?,
                old_value: dec_val,
                archived_at_ms: row.get(4)?,
                superseded_by: row.get(5)?,
                reason: row.get(6)?,
            })
        })?;

        let mut list = Vec::new();
        for r in rows {
            list.push(r?);
        }
        Ok(list)
    }
}

/// Target descriptor for single-fact cascading deletion across facts, vector embeddings,
/// and L3 knowledge graph (K118 / N77).
#[derive(Debug, Clone, Copy)]
pub struct FactCascadeTarget<'a> {
    pub fact_id: Option<&'a str>,
    pub key: Option<&'a str>,
    pub subject: Option<&'a str>,
    pub predicate: Option<&'a str>,
    pub object_value: Option<&'a str>,
    pub domain: &'a str,
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn non_empty(opt: Option<&str>) -> Option<&str> {
    opt.map(str::trim).filter(|s| !s.is_empty())
}

struct FactCascadePlan {
    facts_count: i64,
    backups_count: i64,
    history_count: i64,
    conflicts_count: i64,
    matched_vectors: Vec<(i64, String)>,
    vec_idx_count: i64,
    vectors_fts_count: i64,
    doomed_edge_rowids: Vec<i64>,
    candidate_l3_nodes: Vec<String>,
    orphan_l3_nodes_count: i64,
}

/// Universal Cascading Delete Propagation Coordinator across all storage layers.
pub struct MemoryDeleteCoordinator;

impl MemoryDeleteCoordinator {
    /// Inspects all rows across facts, backups, history, conflicts, vector projections,
    /// and L3 knowledge graph that would be removed for `target`, without mutating the DB.
    pub fn preview_fact_cascade(
        conn: &Connection,
        target: &FactCascadeTarget<'_>,
    ) -> Result<FactDeletionCounts, rusqlite::Error> {
        let plan = Self::plan_fact_cascade(conn, target)?;
        Ok(FactDeletionCounts {
            facts_deleted: plan.facts_count,
            history_deleted: plan.history_count,
            backups_deleted: plan.backups_count,
            conflicts_deleted: plan.conflicts_count,
            vectors_meta_deleted: plan.matched_vectors.len() as i64,
            vec_idx_deleted: plan.vec_idx_count,
            vectors_fts_deleted: plan.vectors_fts_count,
            l3_nodes_deleted: plan.orphan_l3_nodes_count,
            l3_edges_deleted: plan.doomed_edge_rowids.len() as i64,
            wal_truncated: false,
        })
    }

    /// Cascades fact deletion across SQLite tables (facts, history, backups, conflicts),
    /// vector projections (vectors_meta, vec_idx, vectors_fts), and knowledge graph (l3_edges, l3_nodes).
    pub fn delete_fact_cascade(
        conn: &Connection,
        key: &str,
        domain: &str,
    ) -> Result<FactDeletionCounts, rusqlite::Error> {
        let target = FactCascadeTarget {
            fact_id: None,
            key: Some(key),
            subject: None,
            predicate: None,
            object_value: None,
            domain,
        };
        Self::delete_fact_cascade_for_target(conn, &target)
    }

    /// Cascades deletion for a specific fact target (supporting `fact_id`, `key`, and
    /// `(subject, predicate, object_value)` triple matching within `target.domain`).
    /// Safe to invoke either standalone (manages its own transaction + WAL truncate)
    /// or inside an existing transaction/SAVEPOINT.
    pub fn delete_fact_cascade_for_target(
        conn: &Connection,
        target: &FactCascadeTarget<'_>,
    ) -> Result<FactDeletionCounts, rusqlite::Error> {
        let _ = conn.execute_batch("PRAGMA secure_delete = ON;");
        if conn.is_autocommit() {
            let tx = conn.unchecked_transaction()?;
            let mut counts = Self::delete_fact_cascade_inner(&tx, target)?;
            tx.commit()?;
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            counts.wal_truncated = true;
            Ok(counts)
        } else {
            Self::delete_fact_cascade_inner(conn, target)
        }
    }

    fn plan_fact_cascade(
        conn: &Connection,
        target: &FactCascadeTarget<'_>,
    ) -> Result<FactCascadePlan, rusqlite::Error> {
        use std::collections::{BTreeSet, HashSet};

        let fact_id = non_empty(target.fact_id);
        let key = non_empty(target.key);
        let subject = non_empty(target.subject);
        let predicate = non_empty(target.predicate);
        let object_value = non_empty(target.object_value);
        let domain = target.domain;

        let facts_count: i64 = if let Some(fid) = fact_id {
            conn.query_row(
                "SELECT COUNT(*) FROM facts WHERE fact_id = ?1",
                params![fid],
                |r| r.get(0),
            )?
        } else if let Some(k) = key {
            conn.query_row(
                "SELECT COUNT(*) FROM facts WHERE key = ?1",
                params![k],
                |r| r.get(0),
            )?
        } else {
            0
        };

        let (backups_count, history_count, conflicts_count) = if let Some(k) = key {
            let b: i64 = conn.query_row(
                "SELECT COUNT(*) FROM facts_locked_backup WHERE key = ?1",
                params![k],
                |r| r.get(0),
            )?;
            let h: i64 = conn.query_row(
                "SELECT COUNT(*) FROM facts_history
                 WHERE key = ?1
                   AND (
                       domain = ?2
                       OR (?2 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )",
                params![k, domain],
                |r| r.get(0),
            )?;
            let c: i64 = conn.query_row(
                "SELECT COUNT(*) FROM memory_conflict_queue
                 WHERE fact_key = ?1
                   AND (
                       domain = ?2
                       OR (?2 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )",
                params![k, domain],
                |r| r.get(0),
            )?;
            (b, h, c)
        } else {
            (0, 0, 0)
        };

        // 1. Collect matching fact vector embeddings scoped strictly to `domain`
        // (legacy empty/NULL domain only falls under `memory_owner:local`).
        let mut exact_vec_ids: HashSet<String> = HashSet::new();
        if let Some(fid) = fact_id {
            exact_vec_ids.insert(fid.to_string());
            exact_vec_ids.insert(format!("vec_fact_{fid}"));
        }
        if let Some(k) = key {
            exact_vec_ids.insert(k.to_string());
            exact_vec_ids.insert(format!("vec_fact_{k}"));
        }
        if let (Some(s), Some(p)) = (subject, predicate) {
            exact_vec_ids.insert(format!("{s}:{p}"));
            exact_vec_ids.insert(format!("vec_fact_{s}:{p}"));
        }

        let mut matched_vectors: Vec<(i64, String)> = Vec::new();
        let mut seen_vids: HashSet<i64> = HashSet::new();

        {
            let mut stmt = conn.prepare(
                "SELECT id, vec_id FROM vectors_meta
                 WHERE type = 'fact'
                   AND (
                       domain = ?1
                       OR (?1 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )",
            )?;
            let rows = stmt.query_map(params![domain], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (id, vec_id) = row?;
                if exact_vec_ids.contains(&vec_id) && seen_vids.insert(id) {
                    matched_vectors.push((id, vec_id));
                }
            }
        }

        if let Some(k) = key {
            let escaped = format!("%{}%", escape_like_pattern(k));
            let mut stmt = conn.prepare(
                "SELECT id, vec_id FROM vectors_meta
                 WHERE type = 'fact'
                   AND (
                       domain = ?1
                       OR (?1 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )
                   AND content LIKE ?2 ESCAPE '\\'",
            )?;
            let rows = stmt.query_map(params![domain, escaped], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (id, vec_id) = row?;
                if seen_vids.insert(id) {
                    matched_vectors.push((id, vec_id));
                }
            }
        }

        let mut vec_idx_count = 0i64;
        let mut vectors_fts_count = 0i64;
        for (vid, _) in &matched_vectors {
            vec_idx_count += conn.query_row(
                "SELECT COUNT(*) FROM vec_idx WHERE rowid = ?1",
                params![vid],
                |r| r.get::<_, i64>(0),
            )?;
            vectors_fts_count += conn.query_row(
                "SELECT COUNT(*) FROM vectors_fts WHERE rowid = ?1",
                params![vid],
                |r| r.get::<_, i64>(0),
            )?;
        }

        // 2. Collect matching L3 edges strictly within `owner_domain = domain`.
        let mut source_vec_triggers: HashSet<String> =
            matched_vectors.iter().map(|(_, v)| v.clone()).collect();
        if let Some(fid) = fact_id {
            source_vec_triggers.insert(fid.to_string());
        }
        if let Some(k) = key {
            source_vec_triggers.insert(k.to_string());
        }

        let mut doomed_edge_rowids: Vec<i64> = Vec::new();
        let mut doomed_edge_set: HashSet<i64> = HashSet::new();
        let mut candidate_nodes: BTreeSet<String> = BTreeSet::new();

        {
            let mut stmt = conn.prepare(
                "SELECT rowid, source, target, relation, source_vec_id
                 FROM l3_edges
                 WHERE owner_domain = ?1",
            )?;
            let rows = stmt.query_map(params![domain], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?;
            for row in rows {
                let (rowid, src, tgt, rel, src_vec_id) = row?;
                let matches_source_vec =
                    !src_vec_id.is_empty() && source_vec_triggers.contains(&src_vec_id);
                let matches_key = key.is_some_and(|k| src == k || tgt == k);
                let matches_fact_id = fact_id.is_some_and(|fid| src == fid || tgt == fid);
                let matches_triple = match (subject, predicate, object_value) {
                    (Some(s), Some(p), Some(o)) => src == s && rel == p && tgt == o,
                    _ => false,
                };

                if (matches_source_vec || matches_key || matches_fact_id || matches_triple)
                    && doomed_edge_set.insert(rowid)
                {
                    doomed_edge_rowids.push(rowid);
                    candidate_nodes.insert(src);
                    candidate_nodes.insert(tgt);
                }
            }
        }

        // Also consider standalone node ids equal to `key` or `fact_id` if already orphaned.
        for maybe_id in [key, fact_id].into_iter().flatten() {
            let exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM l3_nodes WHERE id = ?1",
                params![maybe_id],
                |r| r.get(0),
            )?;
            if exists > 0 {
                candidate_nodes.insert(maybe_id.to_string());
            }
        }

        let mut orphan_l3_nodes_count = 0i64;
        for node_id in &candidate_nodes {
            let mut stmt =
                conn.prepare("SELECT rowid FROM l3_edges WHERE source = ?1 OR target = ?1")?;
            let incident: Vec<i64> = stmt
                .query_map(params![node_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            let survives = incident.iter().any(|rid| !doomed_edge_set.contains(rid));
            if !survives {
                let exists: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM l3_nodes WHERE id = ?1",
                    params![node_id],
                    |r| r.get(0),
                )?;
                if exists > 0 {
                    orphan_l3_nodes_count += 1;
                }
            }
        }

        Ok(FactCascadePlan {
            facts_count,
            backups_count,
            history_count,
            conflicts_count,
            matched_vectors,
            vec_idx_count,
            vectors_fts_count,
            doomed_edge_rowids,
            candidate_l3_nodes: candidate_nodes.into_iter().collect(),
            orphan_l3_nodes_count,
        })
    }

    fn delete_fact_cascade_inner(
        conn: &Connection,
        target: &FactCascadeTarget<'_>,
    ) -> Result<FactDeletionCounts, rusqlite::Error> {
        let plan = Self::plan_fact_cascade(conn, target)?;
        let fact_id = non_empty(target.fact_id);
        let key = non_empty(target.key);
        let domain = target.domain;

        let facts_deleted = if let Some(fid) = fact_id {
            conn.execute("DELETE FROM facts WHERE fact_id = ?1", params![fid])? as i64
        } else if let Some(k) = key {
            conn.execute("DELETE FROM facts WHERE key = ?1", params![k])? as i64
        } else {
            0
        };

        let (backups_deleted, history_deleted, conflicts_deleted) = if let Some(k) = key {
            let b =
                conn.execute("DELETE FROM facts_locked_backup WHERE key = ?1", params![k])? as i64;
            let h = conn.execute(
                "DELETE FROM facts_history
                 WHERE key = ?1
                   AND (
                       domain = ?2
                       OR (?2 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )",
                params![k, domain],
            )? as i64;
            let c = conn.execute(
                "DELETE FROM memory_conflict_queue
                 WHERE fact_key = ?1
                   AND (
                       domain = ?2
                       OR (?2 = 'memory_owner:local' AND (domain IS NULL OR domain = '' OR domain = 'General'))
                   )",
                params![k, domain],
            )? as i64;
            (b, h, c)
        } else {
            (0, 0, 0)
        };

        let mut vec_idx_deleted = 0i64;
        let mut vectors_fts_deleted = 0i64;
        let mut vectors_meta_deleted = 0i64;
        for (vid, _) in &plan.matched_vectors {
            vec_idx_deleted +=
                conn.execute("DELETE FROM vec_idx WHERE rowid = ?1", params![vid])? as i64;
            vectors_fts_deleted +=
                conn.execute("DELETE FROM vectors_fts WHERE rowid = ?1", params![vid])? as i64;
            vectors_meta_deleted +=
                conn.execute("DELETE FROM vectors_meta WHERE id = ?1", params![vid])? as i64;
        }

        // L3 Knowledge Graph: remove scoped edges first, then prune orphaned nodes only.
        let mut l3_edges_deleted = 0i64;
        for rowid in &plan.doomed_edge_rowids {
            l3_edges_deleted +=
                conn.execute("DELETE FROM l3_edges WHERE rowid = ?1", params![rowid])? as i64;
        }

        let mut l3_nodes_deleted = 0i64;
        for node_id in &plan.candidate_l3_nodes {
            l3_nodes_deleted += conn.execute(
                "DELETE FROM l3_nodes
                 WHERE id = ?1
                   AND NOT EXISTS (
                       SELECT 1 FROM l3_edges WHERE source = ?1 OR target = ?1
                   )",
                params![node_id],
            )? as i64;
        }

        if l3_edges_deleted > 0 || l3_nodes_deleted > 0 {
            crate::db::csr_graph::mark_l3_graph_mutated(conn);
        }

        // Record audit trace
        let audit_id = format!("factdel_{}", uuid::Uuid::new_v4());
        let label = key.or(fact_id).unwrap_or("unknown");
        let scope_hash = format!("fact_{}_{}", domain, label);
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let counts = FactDeletionCounts {
            facts_deleted,
            history_deleted,
            backups_deleted,
            conflicts_deleted,
            vectors_meta_deleted,
            vec_idx_deleted,
            vectors_fts_deleted,
            l3_nodes_deleted,
            l3_edges_deleted,
            wal_truncated: false,
        };

        let counts_json = serde_json::to_string(&counts).unwrap_or_default();
        conn.execute(
            "INSERT INTO deletion_audit (audit_id, scope_hash, dry_run, counts_json, created_at)
             VALUES (?1, ?2, 0, ?3, ?4)",
            params![audit_id, scope_hash, counts_json, now_ms],
        )?;

        crate::active_recall::mark_facts_mutated();
        Ok(counts)
    }

    /// Cascades conversation deletion across all projections.
    pub fn delete_conversation_cascade(
        conn: &Connection,
        owner_id: &str,
        conversation_id: &str,
        dry_run: bool,
    ) -> Result<crate::db::ConversationDeletionReport, rusqlite::Error> {
        crate::db::delete_conversation(conn, owner_id, conversation_id, dry_run)
    }

    /// Cascades subject deletion across all owner domains.
    pub fn delete_subject_cascade(
        conn: &Connection,
        owner_id: &str,
        dry_run: bool,
    ) -> Result<crate::db::SubjectDeletionReport, rusqlite::Error> {
        crate::db::delete_subject(conn, owner_id, dry_run)
    }
}
