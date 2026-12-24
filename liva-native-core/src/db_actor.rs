//! Dedicated SQLite Writer Actor for LIVA Native Core.
//!
//! Architectural Solution for Defect RISK-01 (Silent Drop Turn) & SQLITE_BUSY Elimination.
//! Pins the single SQLite write connection to a dedicated background OS thread.
//! Receives write tasks via a bounded channel (capacity: 1024) with backpressure.

use crate::agent::graph::ConversationMemoryScope;
use crate::crypto::EncryptionEngine;
use crate::db::CustomSqliteManager;
use crate::db::csr_graph::CsrGraph;
use crate::db::l3_crypto;
use arc_swap::{ArcSwap, ArcSwapOption};
use r2d2::Pool;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

pub type DbWriterOp = Box<dyn FnOnce(&rusqlite::Connection) -> Result<(), String> + Send>;

/// Specialized error type for DbActor operations.
pub type DbActorError = String;

pub struct BatchTurnItem {
    pub scope: ConversationMemoryScope,
    pub content: String,
    pub vector: Vec<f32>,
    pub crypto: Arc<EncryptionEngine>,
}

pub enum DbWriteCommand {
    PersistTurn {
        event_id: Option<String>,
        scope: ConversationMemoryScope,
        content: String,
        vector: Vec<f32>,
        crypto: Arc<EncryptionEngine>,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    PersistTurnsBatch {
        turns: Vec<BatchTurnItem>,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    Execute {
        op: DbWriterOp,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    CheckpointWal {
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    ReinforceMemories {
        vec_ids: Vec<String>,
        now_ms: i64,
    },
    SaveAgentCheckpoint {
        thread_id: String,
        state_json: String,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    UpdateFactRecallStats {
        fact_key: String,
        memory_strength: f64,
        now_ts: i64,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    TouchFactAccess {
        fact_key: String,
        now_ts: i64,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    Flush {
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
        sync_tx: Option<std::sync::mpsc::SyncSender<Result<(), String>>>,
    },
    InsertL3Triple {
        subject: String,
        predicate: String,
        object: String,
        weight: f32,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    InsertL3TriplesBatch {
        triples: Vec<(String, String, String, f32)>,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
    },
    InsertL3Node {
        id: String,
        label: String,
        properties: String,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
        sync_tx: Option<std::sync::mpsc::SyncSender<Result<(), String>>>,
    },
    InsertL3Edge {
        source: String,
        target: String,
        relation: String,
        weight: f32,
        result_tx: Option<oneshot::Sender<Result<(), String>>>,
        sync_tx: Option<std::sync::mpsc::SyncSender<Result<(), String>>>,
    },
    AppendSessionEvent {
        session_id: String,
        event_seq: u64,
        event_type: String,
        payload: String,
        result_tx: Option<oneshot::Sender<Result<i64, String>>>,
    },
}

#[derive(Clone, Debug)]
enum GraphMutation {
    Triple {
        subject_id: String,
        subject_label: String,
        predicate: String,
        object_id: String,
        object_label: String,
        weight: f32,
    },
    TriplesBatch {
        triples: Vec<(String, String, String, String, String, f32)>,
    },
    Node {
        id: String,
        label: String,
        properties: String,
    },
    Edge {
        source: String,
        target: String,
        relation: String,
        weight: f32,
    },
}

struct DbActorJoinGuard {
    join_handle: Option<std::thread::JoinHandle<()>>,
}

impl Drop for DbActorJoinGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Clone)]
pub struct DbActorHandle {
    tx: mpsc::Sender<DbWriteCommand>,
    _guard: Arc<std::sync::Mutex<DbActorJoinGuard>>,
}

fn reject_command(cmd: DbWriteCommand, err: &str) {
    match cmd {
        DbWriteCommand::PersistTurn {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::PersistTurnsBatch {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::Execute {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::CheckpointWal {
            result_tx: Some(tx),
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::SaveAgentCheckpoint {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::UpdateFactRecallStats {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::TouchFactAccess {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::Flush { result_tx, sync_tx } => {
            if let Some(tx) = result_tx {
                let _ = tx.send(Err(err.to_string()));
            }
            if let Some(tx) = sync_tx {
                let _ = tx.send(Err(err.to_string()));
            }
        }
        DbWriteCommand::InsertL3Triple {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::InsertL3TriplesBatch {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        DbWriteCommand::InsertL3Node {
            result_tx, sync_tx, ..
        } => {
            if let Some(tx) = result_tx {
                let _ = tx.send(Err(err.to_string()));
            }
            if let Some(tx) = sync_tx {
                let _ = tx.send(Err(err.to_string()));
            }
        }
        DbWriteCommand::InsertL3Edge {
            result_tx, sync_tx, ..
        } => {
            if let Some(tx) = result_tx {
                let _ = tx.send(Err(err.to_string()));
            }
            if let Some(tx) = sync_tx {
                let _ = tx.send(Err(err.to_string()));
            }
        }
        DbWriteCommand::AppendSessionEvent {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err.to_string()));
        }
        _ => {}
    }
}

struct PendingNotification {
    result_tx: Option<oneshot::Sender<Result<(), String>>>,
    sync_tx: Option<std::sync::mpsc::SyncSender<Result<(), String>>>,
    /// `AppendSessionEvent` reply (row id), held back until the batch COMMITs so a
    /// caller never receives `Ok(row_id)` for a write that is later rolled back.
    row_id_tx: Option<(oneshot::Sender<Result<i64, String>>, i64)>,
}

impl PendingNotification {
    fn from_result_tx(result_tx: Option<oneshot::Sender<Result<(), String>>>) -> Self {
        Self {
            result_tx,
            sync_tx: None,
            row_id_tx: None,
        }
    }

    fn respond(self, res: Result<(), String>) {
        if let Some((tx, row_id)) = self.row_id_tx {
            let _ = tx.send(res.clone().map(|()| row_id));
        }
        if let Some(tx) = self.result_tx {
            let _ = tx.send(res.clone());
        }
        if let Some(tx) = self.sync_tx {
            let _ = tx.send(res);
        }
    }
}

fn execute_write_operation(
    conn: &rusqlite::Connection,
    cmd: DbWriteCommand,
    crypto: Option<&EncryptionEngine>,
) -> (
    PendingNotification,
    Result<(), String>,
    Option<GraphMutation>,
) {
    match cmd {
        DbWriteCommand::PersistTurn {
            event_id,
            scope,
            content,
            vector,
            crypto,
            result_tx,
        } => {
            let vec_id = event_id.unwrap_or_else(|| format!("turn_{}", uuid::Uuid::new_v4()));
            let res = crate::db::persist_conversation_event_vector(
                conn,
                &crypto,
                &vec_id,
                &content,
                &vector,
                scope.storage_domain(),
                scope.storage_category(),
            )
            .map_err(|e| format!("persist_conversation_event_vector error: {}", e));

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] persist_turn error: {}", err);
            }
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::PersistTurnsBatch { turns, result_tx } => {
            let res = (|| -> Result<(), rusqlite::Error> {
                if turns.is_empty() {
                    return Ok(());
                }
                let batch_items: Vec<_> = turns
                    .iter()
                    .map(|t| {
                        let vec_id = format!("turn_{}", uuid::Uuid::new_v4());
                        (vec_id, t)
                    })
                    .collect();
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as i64;
                {
                    let mut stmt_event = conn.prepare_cached(
                        "INSERT INTO events (
                            eventId, timestamp, consolidated, domain, category,
                            consolidation_status, retry_count, agentId
                         ) VALUES (?1, ?2, 0, ?3, ?4, 'pending', 0, 'liva_core')",
                    )?;
                    for (vec_id, t) in &batch_items {
                        stmt_event.execute(rusqlite::params![
                            vec_id,
                            now,
                            t.scope.storage_domain(),
                            t.scope.storage_category()
                        ])?;
                        let source_event_ids = [vec_id.clone()];
                        crate::db::upsert_vector(
                            conn,
                            &t.crypto,
                            vec_id,
                            "conversation_turn",
                            &t.content,
                            &t.vector,
                            Some(t.scope.storage_domain()),
                            Some(t.scope.storage_category()),
                            None,
                            None,
                            Some(&source_event_ids),
                        )?;
                    }
                }
                Ok(())
            })()
            .map_err(|e| format!("persist_turns_batch error: {e}"));

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] persist_turns_batch error: {err}");
            }
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::Execute { op, result_tx } => {
            let res = op(conn);
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::CheckpointWal { result_tx } => {
            let res = conn
                .execute_batch("PRAGMA wal_checkpoint(PASSIVE);")
                .map_err(|e| format!("wal_checkpoint error: {}", e));
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::ReinforceMemories { vec_ids, now_ms } => {
            let refs: Vec<&str> = vec_ids.iter().map(|s| s.as_str()).collect();
            let res = crate::db::reinforce_memory_access(conn, &refs, now_ms)
                .map(|_| ())
                .map_err(|e| format!("reinforce_memories error: {}", e));
            if let Err(ref err) = res {
                tracing::warn!("[DbActor] reinforce_memories error: {}", err);
            }
            (PendingNotification::from_result_tx(None), res, None)
        }
        DbWriteCommand::SaveAgentCheckpoint {
            thread_id,
            state_json,
            result_tx,
        } => {
            let res = conn
                .execute(
                    "INSERT OR REPLACE INTO agent_checkpoints (thread_id, state_json) VALUES (?1, ?2)",
                    rusqlite::params![thread_id, state_json],
                )
                .map(|_| ())
                .map_err(|e| format!("save_agent_checkpoint error: {e}"));

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] save_agent_checkpoint error: {err}");
            }
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::UpdateFactRecallStats {
            fact_key,
            memory_strength,
            now_ts,
            result_tx,
        } => {
            let res = crate::db::update_fact_recall_stats(conn, &fact_key, memory_strength, now_ts)
                .map(|_| ())
                .map_err(|e| format!("update_fact_recall_stats error for '{fact_key}': {e}"));
            if res.is_ok() {
                crate::active_recall::mark_facts_mutated();
            }
            if let Err(ref err) = res {
                tracing::warn!("[DbActor] {err}");
            }
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::TouchFactAccess {
            fact_key,
            now_ts,
            result_tx,
        } => {
            let res = crate::db::touch_fact_access(conn, &fact_key, now_ts)
                .map(|_| ())
                .map_err(|e| format!("touch_fact_access error for '{fact_key}': {e}"));
            if let Err(ref err) = res {
                tracing::warn!("[DbActor] {err}");
            }
            (PendingNotification::from_result_tx(result_tx), res, None)
        }
        DbWriteCommand::Flush { result_tx, sync_tx } => (
            PendingNotification {
                result_tx,
                sync_tx,
                row_id_tx: None,
            },
            Ok(()),
            None,
        ),
        DbWriteCommand::InsertL3Triple {
            subject,
            predicate,
            object,
            weight,
            result_tx,
        } => {
            let mut mutation_ids: Option<(String, String)> = None;
            let res = (|| -> Result<(), String> {
                if let Some(engine) = crypto {
                    let sub_enc = l3_crypto::encrypt_l3_node(engine, &subject, &subject, "{}")
                        .map_err(|e| format!("insert_l3_triple encrypt subject error: {e}"))?;
                    let obj_enc = l3_crypto::encrypt_l3_node(engine, &object, &object, "{}")
                        .map_err(|e| format!("insert_l3_triple encrypt object error: {e}"))?;
                    let edge_enc =
                        l3_crypto::encrypt_l3_edge(engine, &subject, &object, &predicate)
                            .map_err(|e| format!("insert_l3_triple encrypt edge error: {e}"))?;

                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        rusqlite::params![sub_enc.id, sub_enc.label_enc, sub_enc.properties_enc],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        rusqlite::params![obj_enc.id, obj_enc.label_enc, obj_enc.properties_enc],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_edges (source, target, relation, relation_enc, weight, obsolete)
                         VALUES (?1, ?2, ?3, ?4, ?5, 0)
                         ON CONFLICT(source, target, relation) DO UPDATE SET
                             relation_enc = excluded.relation_enc,
                             weight = excluded.weight,
                             obsolete = 0",
                        rusqlite::params![
                            edge_enc.source_id,
                            edge_enc.target_id,
                            edge_enc.relation_key,
                            edge_enc.relation_enc,
                            weight as f64
                        ],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    mutation_ids = Some((sub_enc.id, obj_enc.id));
                } else {
                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?1, '{}')
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        [&subject],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?1, '{}')
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        [&object],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_edges (source, target, relation, weight, obsolete)
                         VALUES (?1, ?2, ?3, ?4, 0)
                         ON CONFLICT(source, target, relation) DO UPDATE SET weight = excluded.weight, obsolete = 0",
                        rusqlite::params![subject, object, predicate, weight as f64],
                    )
                    .map_err(|e| format!("insert_l3_triple error: {e}"))?;
                    mutation_ids = Some((subject.clone(), object.clone()));
                }
                Ok(())
            })();

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] insert_l3_triple error: {err}");
            }
            let mutation = if res.is_ok() {
                let (subject_id, object_id) =
                    mutation_ids.unwrap_or_else(|| (subject.clone(), object.clone()));
                Some(GraphMutation::Triple {
                    subject_id,
                    subject_label: subject,
                    predicate,
                    object_id,
                    object_label: object,
                    weight,
                })
            } else {
                None
            };
            (
                PendingNotification::from_result_tx(result_tx),
                res,
                mutation,
            )
        }
        DbWriteCommand::InsertL3TriplesBatch { triples, result_tx } => {
            let mut mutation_triples: Vec<(String, String, String, String, String, f32)> =
                Vec::with_capacity(triples.len());
            let res = (|| -> Result<(), String> {
                if triples.is_empty() {
                    return Ok(());
                }
                if let Some(engine) = crypto {
                    let mut stmt_node = conn
                        .prepare_cached(
                            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
                             ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        )
                        .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                    let mut stmt_edge = conn
                        .prepare_cached(
                            "INSERT INTO l3_edges (source, target, relation, relation_enc, weight, obsolete)
                             VALUES (?1, ?2, ?3, ?4, ?5, 0)
                             ON CONFLICT(source, target, relation) DO UPDATE SET
                                 relation_enc = excluded.relation_enc,
                                 weight = excluded.weight,
                                 obsolete = 0",
                        )
                        .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                    for (subject, predicate, object, weight) in &triples {
                        let sub_enc = l3_crypto::encrypt_l3_node(engine, subject, subject, "{}")
                            .map_err(|e| {
                                format!("insert_l3_triples_batch encrypt subject error: {e}")
                            })?;
                        let obj_enc = l3_crypto::encrypt_l3_node(engine, object, object, "{}")
                            .map_err(|e| {
                                format!("insert_l3_triples_batch encrypt object error: {e}")
                            })?;
                        let edge_enc =
                            l3_crypto::encrypt_l3_edge(engine, subject, object, predicate)
                                .map_err(|e| {
                                    format!("insert_l3_triples_batch encrypt edge error: {e}")
                                })?;
                        stmt_node
                            .execute(rusqlite::params![
                                sub_enc.id,
                                sub_enc.label_enc,
                                sub_enc.properties_enc
                            ])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        stmt_node
                            .execute(rusqlite::params![
                                obj_enc.id,
                                obj_enc.label_enc,
                                obj_enc.properties_enc
                            ])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        stmt_edge
                            .execute(rusqlite::params![
                                edge_enc.source_id,
                                edge_enc.target_id,
                                edge_enc.relation_key,
                                edge_enc.relation_enc,
                                *weight as f64
                            ])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        mutation_triples.push((
                            sub_enc.id,
                            subject.clone(),
                            predicate.clone(),
                            obj_enc.id,
                            object.clone(),
                            *weight,
                        ));
                    }
                } else {
                    let mut stmt_node = conn
                        .prepare_cached(
                            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?1, '{}')
                             ON CONFLICT(id) DO UPDATE SET label = excluded.label",
                        )
                        .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                    let mut stmt_edge = conn
                        .prepare_cached(
                            "INSERT INTO l3_edges (source, target, relation, weight, obsolete)
                             VALUES (?1, ?2, ?3, ?4, 0)
                             ON CONFLICT(source, target, relation) DO UPDATE SET weight = excluded.weight, obsolete = 0",
                        )
                        .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                    for (subject, predicate, object, weight) in &triples {
                        stmt_node
                            .execute([subject])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        stmt_node
                            .execute([object])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        stmt_edge
                            .execute(rusqlite::params![
                                subject,
                                object,
                                predicate,
                                *weight as f64
                            ])
                            .map_err(|e| format!("insert_l3_triples_batch error: {e}"))?;
                        mutation_triples.push((
                            subject.clone(),
                            subject.clone(),
                            predicate.clone(),
                            object.clone(),
                            object.clone(),
                            *weight,
                        ));
                    }
                }
                Ok(())
            })();

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] insert_l3_triples_batch error: {err}");
            }
            let mutation = if res.is_ok() {
                Some(GraphMutation::TriplesBatch {
                    triples: mutation_triples,
                })
            } else {
                None
            };
            (
                PendingNotification::from_result_tx(result_tx),
                res,
                mutation,
            )
        }
        DbWriteCommand::InsertL3Node {
            id,
            label,
            properties,
            result_tx,
            sync_tx,
        } => {
            let mut stored_id = id.clone();
            let res = (|| -> Result<(), String> {
                if let Some(engine) = crypto {
                    stored_id = if l3_crypto::is_encrypted_node_id(&id) {
                        id.clone()
                    } else {
                        l3_crypto::l3_node_id(engine, &id)
                    };
                    let label_enc = engine
                        .encrypt(&label)
                        .map_err(|e| format!("insert_l3_node encrypt label error: {e}"))?;
                    let properties_enc = engine
                        .encrypt(&properties)
                        .map_err(|e| format!("insert_l3_node encrypt properties error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label, properties = excluded.properties",
                        rusqlite::params![stored_id, label_enc, properties_enc],
                    )
                    .map_err(|e| format!("insert_l3_node error: {e}"))?;
                } else {
                    conn.execute(
                        "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
                         ON CONFLICT(id) DO UPDATE SET label = excluded.label, properties = excluded.properties",
                        rusqlite::params![id, label, properties],
                    )
                    .map_err(|e| format!("insert_l3_node error: {e}"))?;
                }
                Ok(())
            })();

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] insert_l3_node error: {err}");
            }
            let mutation = if res.is_ok() {
                Some(GraphMutation::Node {
                    id: stored_id,
                    label,
                    properties,
                })
            } else {
                None
            };
            (
                PendingNotification {
                    result_tx,
                    sync_tx,
                    row_id_tx: None,
                },
                res,
                mutation,
            )
        }
        DbWriteCommand::InsertL3Edge {
            source,
            target,
            relation,
            weight,
            result_tx,
            sync_tx,
        } => {
            let mut stored_source = source.clone();
            let mut stored_target = target.clone();
            let res = (|| -> Result<(), String> {
                if let Some(engine) = crypto {
                    stored_source = if l3_crypto::is_encrypted_node_id(&source) {
                        source.clone()
                    } else {
                        l3_crypto::l3_node_id(engine, &source)
                    };
                    stored_target = if l3_crypto::is_encrypted_node_id(&target) {
                        target.clone()
                    } else {
                        l3_crypto::l3_node_id(engine, &target)
                    };
                    let relation_key = l3_crypto::l3_relation_key(engine, &relation);
                    let relation_enc = engine
                        .encrypt(&relation)
                        .map_err(|e| format!("insert_l3_edge encrypt relation error: {e}"))?;
                    conn.execute(
                        "INSERT INTO l3_edges (source, target, relation, relation_enc, weight, obsolete)
                         VALUES (?1, ?2, ?3, ?4, ?5, 0)
                         ON CONFLICT(source, target, relation) DO UPDATE SET
                             relation_enc = excluded.relation_enc,
                             weight = excluded.weight,
                             obsolete = 0",
                        rusqlite::params![
                            stored_source,
                            stored_target,
                            relation_key,
                            relation_enc,
                            weight as f64
                        ],
                    )
                    .map_err(|e| format!("insert_l3_edge error: {e}"))?;
                } else {
                    conn.execute(
                        "INSERT INTO l3_edges (source, target, relation, weight, obsolete) VALUES (?1, ?2, ?3, ?4, 0)
                         ON CONFLICT(source, target, relation) DO UPDATE SET weight = excluded.weight, obsolete = 0",
                        rusqlite::params![source, target, relation, weight as f64],
                    )
                    .map_err(|e| format!("insert_l3_edge error: {e}"))?;
                }
                Ok(())
            })();

            if let Err(ref err) = res {
                tracing::warn!("[DbActor] insert_l3_edge error: {err}");
            }
            let mutation = if res.is_ok() {
                Some(GraphMutation::Edge {
                    source: stored_source,
                    target: stored_target,
                    relation,
                    weight,
                })
            } else {
                None
            };
            (
                PendingNotification {
                    result_tx,
                    sync_tx,
                    row_id_tx: None,
                },
                res,
                mutation,
            )
        }
        DbWriteCommand::AppendSessionEvent {
            session_id,
            event_seq,
            event_type,
            payload,
            result_tx,
        } => {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            let res = conn.execute(
                "INSERT INTO session_events (session_id, event_seq, event_type, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![session_id, event_seq as i64, event_type, payload, now_ms],
            );
            match res {
                Ok(_) => {
                    let row_id = conn.last_insert_rowid();
                    // Reply is deferred to `PendingNotification::respond` (after COMMIT).
                    (
                        PendingNotification {
                            result_tx: None,
                            sync_tx: None,
                            row_id_tx: result_tx.map(|tx| (tx, row_id)),
                        },
                        Ok(()),
                        None,
                    )
                }
                Err(err) => {
                    let err_msg = format!("append_session_event error: {err}");
                    if let Some(tx) = result_tx {
                        let _ = tx.send(Err(err_msg.clone()));
                    }
                    (
                        PendingNotification::from_result_tx(None),
                        Err(err_msg),
                        None,
                    )
                }
            }
        }
    }
}

/// Name of the per-command SAVEPOINT used inside a batch transaction.
const CMD_SAVEPOINT: &str = "liva_batch_cmd";

/// Returns `true` when the connection is back in autocommit mode (no open
/// transaction), i.e. safe to keep using for the next batch.
fn connection_is_clean(conn: &rusqlite::Connection) -> bool {
    if conn.is_autocommit() {
        return true;
    }
    // Best-effort recovery: a transaction was left open.
    let _ = conn.execute_batch("ROLLBACK;");
    conn.is_autocommit()
}

/// One `BEGIN IMMEDIATE … COMMIT` per batch (single fsync); each command runs in its own
/// SAVEPOINT so one failing command no longer fails its unrelated batch-mates.
/// Replies/graph mutations of successful commands are delivered only after COMMIT.
///
/// Returns `false` if the connection could not be restored to autocommit.
fn process_transactional_batch(
    conn: &rusqlite::Connection,
    cmds: Vec<DbWriteCommand>,
    shared_csr_graph: &Arc<ArcSwap<CsrGraph>>,
    shared_crypto: &Arc<ArcSwapOption<EncryptionEngine>>,
    csr_builder: &mut CsrGraph,
    last_stored_arc: &mut Option<Arc<CsrGraph>>,
) -> bool {
    if cmds.is_empty() {
        return true;
    }

    if let Err(e) = conn.execute_batch("BEGIN IMMEDIATE;") {
        let err_msg = format!("Failed to BEGIN IMMEDIATE: {e}");
        tracing::error!("[DbActor] {err_msg}");
        for cmd in cmds {
            reject_command(cmd, &err_msg);
        }
        return connection_is_clean(conn);
    }

    let crypto_guard = shared_crypto.load_full();
    let mut pending_notifications: Vec<PendingNotification> = Vec::with_capacity(cmds.len());
    let mut graph_mutations: Vec<GraphMutation> = Vec::new();
    let mut iter = cmds.into_iter();

    // Abort the whole transaction (SAVEPOINT bookkeeping itself failed, so commands can no
    // longer be isolated): ROLLBACK, every pending and remaining command gets `Err`.
    macro_rules! abort_batch {
        ($failing:expr, $msg:expr, $pending:expr, $iter:expr) => {{
            let _ = conn.execute_batch("ROLLBACK;");
            let msg: String = $msg;
            tracing::error!("[DbActor] {msg}");
            for notif in $failing {
                notif.respond(Err(msg.clone()));
            }
            for prev in $pending {
                prev.respond(Err(msg.clone()));
            }
            for remaining in $iter {
                reject_command(remaining, &msg);
            }
            return connection_is_clean(conn);
        }};
    }

    while let Some(cmd) = iter.next() {
        // One SAVEPOINT per command: a failing command is rolled back alone, the
        // other commands of the batch still commit with the single BEGIN..COMMIT.
        if let Err(e) = conn.execute_batch(&format!("SAVEPOINT {CMD_SAVEPOINT};")) {
            reject_command(cmd, &format!("Transaction aborted, SAVEPOINT failed: {e}"));
            abort_batch!(
                None::<PendingNotification>,
                format!("Transaction aborted, SAVEPOINT failed: {e}"),
                pending_notifications,
                iter
            );
        }

        let (notif, res, mutation_opt) =
            execute_write_operation(conn, cmd, crypto_guard.as_deref());
        match res {
            Ok(()) => {
                if let Err(e) = conn.execute_batch(&format!("RELEASE {CMD_SAVEPOINT};")) {
                    abort_batch!(
                        Some(notif),
                        format!("Transaction aborted, RELEASE SAVEPOINT failed: {e}"),
                        pending_notifications,
                        iter
                    );
                }
                pending_notifications.push(notif);
                if let Some(m) = mutation_opt {
                    graph_mutations.push(m);
                }
            }
            Err(err) => {
                // Undo only this command (its notification and graph mutation are dropped).
                if let Err(e) = conn.execute_batch(&format!(
                    "ROLLBACK TO {CMD_SAVEPOINT}; RELEASE {CMD_SAVEPOINT};"
                )) {
                    abort_batch!(
                        Some(notif),
                        format!("Transaction aborted, ROLLBACK TO SAVEPOINT failed: {e}"),
                        pending_notifications,
                        iter
                    );
                }
                tracing::warn!("[DbActor] command failed, rolled back in isolation: {err}");
                notif.respond(Err(err));
            }
        }
    }

    if pending_notifications.is_empty() {
        // Every command failed (and was rolled back individually): nothing to commit.
        let _ = conn.execute_batch("ROLLBACK;");
        return connection_is_clean(conn);
    }

    // All operations in this batch succeeded; commit the transaction
    match conn.execute_batch("COMMIT;") {
        Ok(()) => {
            if !graph_mutations.is_empty() {
                // If an external store occurred (e.g. memory consolidation), re-sync builder
                let current_arc = shared_csr_graph.load_full();
                if let Some(ref last) = *last_stored_arc {
                    if !Arc::ptr_eq(last, &current_arc) {
                        *csr_builder = (*current_arc).clone();
                    }
                }
                for mutation in graph_mutations {
                    match mutation {
                        GraphMutation::Triple {
                            subject_id,
                            subject_label,
                            predicate,
                            object_id,
                            object_label,
                            weight,
                        } => {
                            csr_builder.add_node(
                                subject_id.clone(),
                                subject_label,
                                "{}".to_string(),
                            );
                            csr_builder.add_node(object_id.clone(), object_label, "{}".to_string());
                            csr_builder.add_edge(&subject_id, &object_id, &predicate, weight, true);
                        }
                        GraphMutation::TriplesBatch { triples } => {
                            for (sub_id, sub_label, pred, obj_id, obj_label, weight) in triples {
                                csr_builder.add_node(sub_id.clone(), sub_label, "{}".to_string());
                                csr_builder.add_node(obj_id.clone(), obj_label, "{}".to_string());
                                csr_builder.add_edge(&sub_id, &obj_id, &pred, weight, true);
                            }
                        }
                        GraphMutation::Node {
                            id,
                            label,
                            properties,
                        } => {
                            csr_builder.add_node(id, label, properties);
                        }
                        GraphMutation::Edge {
                            source,
                            target,
                            relation,
                            weight,
                        } => {
                            csr_builder.add_edge(&source, &target, &relation, weight, true);
                        }
                    }
                }
                csr_builder.compile_csr();
                let new_snapshot = Arc::new(csr_builder.to_read_snapshot());
                *last_stored_arc = Some(new_snapshot.clone());
                shared_csr_graph.store(new_snapshot);
            }

            for notif in pending_notifications {
                notif.respond(Ok(()));
            }
            connection_is_clean(conn)
        }
        Err(commit_err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            let err_msg = format!("Transaction COMMIT failed: {commit_err}");
            tracing::error!("[DbActor] {err_msg}");
            for notif in pending_notifications {
                notif.respond(Err(err_msg.clone()));
            }
            connection_is_clean(conn)
        }
    }
}

/// Processes one drained batch. Returns `false` when the connection could not be
/// restored to autocommit and must be dropped by the writer loop.
fn process_write_batch(
    conn: &rusqlite::Connection,
    batch: Vec<DbWriteCommand>,
    shared_csr_graph: &Arc<ArcSwap<CsrGraph>>,
    shared_crypto: &Arc<ArcSwapOption<EncryptionEngine>>,
    csr_builder: &mut CsrGraph,
    last_stored_arc: &mut Option<Arc<CsrGraph>>,
) -> bool {
    if batch.is_empty() {
        return true;
    }

    // Split batch around any CheckpointWal/Execute commands because PRAGMA wal_checkpoint
    // and standalone Execute closures run outside the batch ambient transaction.
    let mut healthy = true;
    let mut current_tx_batch: Vec<DbWriteCommand> = Vec::new();
    let mut iter = batch.into_iter();

    while let Some(cmd) = iter.next() {
        if matches!(
            cmd,
            DbWriteCommand::CheckpointWal { .. } | DbWriteCommand::Execute { .. }
        ) {
            // Flush any current transactional writes first
            if !current_tx_batch.is_empty() {
                let tx_cmds = std::mem::take(&mut current_tx_batch);
                healthy &= process_transactional_batch(
                    conn,
                    tx_cmds,
                    shared_csr_graph,
                    shared_crypto,
                    csr_builder,
                    last_stored_arc,
                );
                if !healthy {
                    let msg = "Writer connection left in dirty transaction state";
                    reject_command(cmd, msg);
                    for remaining in iter {
                        reject_command(remaining, msg);
                    }
                    return false;
                }
            }
            // Execute checkpoint or standalone operation outside of ambient transaction
            let crypto_guard = shared_crypto.load_full();
            let (notif, res, _) = execute_write_operation(conn, cmd, crypto_guard.as_deref());
            notif.respond(res);
            if !conn.is_autocommit() {
                tracing::warn!(
                    "[DbActor] Standalone command left an open transaction; attempting ROLLBACK"
                );
                healthy &= connection_is_clean(conn);
                if !healthy {
                    let msg = "Writer connection left in dirty transaction state";
                    for remaining in iter {
                        reject_command(remaining, msg);
                    }
                    return false;
                }
            }
        } else {
            current_tx_batch.push(cmd);
        }
    }

    if !current_tx_batch.is_empty() {
        healthy &= process_transactional_batch(
            conn,
            current_tx_batch,
            shared_csr_graph,
            shared_crypto,
            csr_builder,
            last_stored_arc,
        );
    }

    healthy && connection_is_clean(conn)
}

impl DbActorHandle {
    /// Attempts to spawn the dedicated SQLite writer actor thread without L3 encryption attached.
    /// Returns `Err(std::io::Error)` if the OS thread cannot be spawned.
    pub fn try_new(
        writer_pool: Pool<CustomSqliteManager>,
        shared_csr_graph: Arc<ArcSwap<CsrGraph>>,
        csr_builder: CsrGraph,
    ) -> Result<Self, std::io::Error> {
        Self::try_new_with_crypto(
            writer_pool,
            shared_csr_graph,
            csr_builder,
            Arc::new(ArcSwapOption::empty()),
        )
    }

    /// Attempts to spawn the dedicated SQLite writer actor thread sharing an atomic L3 `EncryptionEngine` slot.
    pub fn try_new_with_crypto(
        writer_pool: Pool<CustomSqliteManager>,
        shared_csr_graph: Arc<ArcSwap<CsrGraph>>,
        mut csr_builder: CsrGraph,
        shared_crypto: Arc<ArcSwapOption<EncryptionEngine>>,
    ) -> Result<Self, std::io::Error> {
        let (tx, mut rx) = mpsc::channel::<DbWriteCommand>(1024);

        let join_handle = std::thread::Builder::new()
            .name("liva-db-writer-actor".to_string())
            .spawn(move || {
                tracing::info!("[DbActor] Dedicated SQLite writer thread started");

                let mut persistent_conn = match writer_pool.get() {
                    Ok(c) => Some(c),
                    Err(e) => {
                        tracing::error!(
                            "[DbActor] Failed initial checkout of writer connection: {}",
                            e
                        );
                        None
                    }
                };

                let initial_snapshot = Arc::new(csr_builder.to_read_snapshot());
                let mut last_stored_arc: Option<Arc<CsrGraph>> = Some(initial_snapshot);

                while let Some(first_cmd) = rx.blocking_recv() {
                    let conn = match &mut persistent_conn {
                        Some(c) => c,
                        None => match writer_pool.get() {
                            Ok(c) => persistent_conn.insert(c),
                            Err(e) => {
                                let err_msg = format!("DB pool checkout error: {}", e);
                                tracing::error!(
                                    "[DbActor] Failed to checkout writer connection: {}",
                                    e
                                );
                                reject_command(first_cmd, &err_msg);
                                while let Ok(next_cmd) = rx.try_recv() {
                                    reject_command(next_cmd, &err_msg);
                                }
                                continue;
                            }
                        },
                    };

                    let mut batch = Vec::with_capacity(50);
                    let is_flush = matches!(first_cmd, DbWriteCommand::Flush { .. });
                    let is_execute = matches!(first_cmd, DbWriteCommand::Execute { .. });
                    batch.push(first_cmd);

                    if !is_flush && !is_execute {
                        // Greedily drain immediately pending writes without sleeping.
                        // If no further commands are waiting in the queue, process the batch immediately
                        // with sub-millisecond latency instead of incurring Windows 15.6ms sleep penalty.
                        while batch.len() < 50 {
                            match rx.try_recv() {
                                Ok(next_cmd) => {
                                    let has_flush =
                                        matches!(next_cmd, DbWriteCommand::Flush { .. });
                                    let is_next_exec =
                                        matches!(next_cmd, DbWriteCommand::Execute { .. });
                                    batch.push(next_cmd);
                                    if has_flush || is_next_exec {
                                        break;
                                    }
                                }
                                Err(mpsc::error::TryRecvError::Empty) => {
                                    // Queue is currently empty; commit immediately for sub-millisecond latency.
                                    break;
                                }
                                Err(mpsc::error::TryRecvError::Disconnected) => break,
                            }
                        }
                    }

                    let healthy = process_write_batch(
                        conn,
                        batch,
                        &shared_csr_graph,
                        &shared_crypto,
                        &mut csr_builder,
                        &mut last_stored_arc,
                    );
                    if !healthy {
                        tracing::warn!(
                            "[DbActor] Writer connection left in a bad state, dropping it"
                        );
                        persistent_conn = None;
                    }
                }
                tracing::info!("[DbActor] Dedicated SQLite writer thread terminated cleanly");
            })?;

        Ok(Self {
            tx,
            _guard: Arc::new(std::sync::Mutex::new(DbActorJoinGuard {
                join_handle: Some(join_handle),
            })),
        })
    }

    /// Creates a new DbActorHandle, gracefully logging and falling back if thread spawn fails.
    pub fn new(
        writer_pool: Pool<CustomSqliteManager>,
        shared_csr_graph: Arc<ArcSwap<CsrGraph>>,
        csr_builder: CsrGraph,
    ) -> Self {
        Self::new_with_crypto(
            writer_pool,
            shared_csr_graph,
            csr_builder,
            Arc::new(ArcSwapOption::empty()),
        )
    }

    /// Creates a new DbActorHandle sharing an atomic L3 `EncryptionEngine` slot.
    pub fn new_with_crypto(
        writer_pool: Pool<CustomSqliteManager>,
        shared_csr_graph: Arc<ArcSwap<CsrGraph>>,
        csr_builder: CsrGraph,
        shared_crypto: Arc<ArcSwapOption<EncryptionEngine>>,
    ) -> Self {
        match Self::try_new_with_crypto(writer_pool, shared_csr_graph, csr_builder, shared_crypto) {
            Ok(handle) => handle,
            Err(e) => {
                tracing::error!(
                    "[DbActor] Failed to spawn dedicated SQLite writer thread: {}. Initializing degraded handle.",
                    e
                );
                let (tx, _rx) = mpsc::channel::<DbWriteCommand>(1);
                Self {
                    tx,
                    _guard: Arc::new(std::sync::Mutex::new(DbActorJoinGuard {
                        join_handle: None,
                    })),
                }
            }
        }
    }

    /// Asynchronously submit a write command with backpressure.
    pub async fn send(&self, cmd: DbWriteCommand) -> Result<(), String> {
        self.tx
            .send(cmd)
            .await
            .map_err(|_| "DbActor channel closed".to_string())
    }

    /// Synchronously submit a write command with backpressure.
    ///
    /// Uses non-panicking `try_send` with brief backoff if queue is full,
    /// making it completely safe across single-threaded (current_thread),
    /// multi-threaded, and non-Tokio OS threads.
    pub fn blocking_send(&self, cmd: DbWriteCommand) -> Result<(), String> {
        let mut cur_cmd = cmd;
        for _ in 0..1000 {
            match self.tx.try_send(cur_cmd) {
                Ok(()) => return Ok(()),
                Err(mpsc::error::TrySendError::Full(c)) => {
                    cur_cmd = c;
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    return Err("DbActor channel closed".to_string());
                }
            }
        }
        Err("DbActor channel full timeout".to_string())
    }

    /// Asynchronously execute a write closure on the dedicated DbActor thread.
    pub async fn execute<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&rusqlite::Connection) -> Result<R, String> + Send + 'static,
        R: Send + 'static,
    {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();

        self.send(DbWriteCommand::Execute {
            op: Box::new(move |conn| {
                let res = f(conn);
                let _ = reply_tx.send(res);
                Ok(())
            }),
            result_tx: None,
        })
        .await?;

        reply_rx
            .await
            .map_err(|_| "DbActor dropped reply channel".to_string())?
    }

    /// Synchronously execute a write closure on the dedicated DbActor thread.
    ///
    /// Completely safe across both single-threaded (current_thread) and multi-threaded Tokio runtimes.
    pub fn blocking_execute<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&rusqlite::Connection) -> Result<R, String> + Send + 'static,
        R: Send + 'static,
    {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);

        self.blocking_send(DbWriteCommand::Execute {
            op: Box::new(move |conn| {
                let res = f(conn);
                let _ = tx.send(res);
                Ok(())
            }),
            result_tx: None,
        })?;

        rx.recv()
            .map_err(|_| "DbActor thread dropped sender without responding".to_string())?
    }

    /// Asynchronously persist a conversation turn with pre-computed vector.
    pub async fn persist_turn(
        &self,
        scope: ConversationMemoryScope,
        content: String,
        vector: Vec<f32>,
        crypto: Arc<EncryptionEngine>,
    ) -> Result<(), String> {
        self.persist_turn_inner(None, scope, content, vector, crypto)
            .await
    }

    /// Asynchronously persist a conversation turn using a caller-generated `event_id`
    /// so `events.eventId` matches `facts.sourceTurnId` for synchronized conversation deletion.
    pub async fn persist_turn_with_id(
        &self,
        event_id: String,
        scope: ConversationMemoryScope,
        content: String,
        vector: Vec<f32>,
        crypto: Arc<EncryptionEngine>,
    ) -> Result<(), String> {
        self.persist_turn_inner(Some(event_id), scope, content, vector, crypto)
            .await
    }

    async fn persist_turn_inner(
        &self,
        event_id: Option<String>,
        scope: ConversationMemoryScope,
        content: String,
        vector: Vec<f32>,
        crypto: Arc<EncryptionEngine>,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::PersistTurn {
            event_id,
            scope,
            content,
            vector,
            crypto,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously trigger a WAL checkpoint on the dedicated SQLite writer thread and wait for completion.
    pub async fn checkpoint_wal(&self) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::CheckpointWal {
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously append a session event to the SQLite WAL session_events stream.
    pub async fn append_session_event(
        &self,
        session_id: impl Into<String>,
        event_seq: u64,
        event_type: impl Into<String>,
        payload: impl Into<String>,
    ) -> Result<i64, String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::AppendSessionEvent {
            session_id: session_id.into(),
            event_seq,
            event_type: event_type.into(),
            payload: payload.into(),
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Submit a WAL checkpoint to the dedicated SQLite writer thread without awaiting completion.
    pub fn try_checkpoint_wal(&self) -> Result<(), String> {
        self.tx
            .try_send(DbWriteCommand::CheckpointWal { result_tx: None })
            .map_err(|e| format!("Failed to queue CheckpointWal: {e}"))
    }

    /// Asynchronously and non-blockingly reinforce access counts for memories recalled by RAG.
    pub fn reinforce_memories(&self, vec_ids: Vec<String>, now_ms: i64) {
        if vec_ids.is_empty() {
            return;
        }
        let _ = self
            .tx
            .try_send(DbWriteCommand::ReinforceMemories { vec_ids, now_ms });
    }

    /// Asynchronously save an encrypted agent checkpoint via DbActor with confirmation.
    pub async fn save_agent_checkpoint(
        &self,
        thread_id: String,
        state_json: String,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::SaveAgentCheckpoint {
            thread_id,
            state_json,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously wait for all previously queued write commands to be processed and committed to SQLite WAL.
    pub async fn flush(&self) -> Result<(), DbActorError> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::Flush {
            result_tx: Some(result_tx),
            sync_tx: None,
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously wait for all previously queued write commands to be processed and committed to SQLite WAL (alias for flush).
    pub async fn sync(&self) -> Result<(), DbActorError> {
        self.flush().await
    }

    /// Constructs a `liva_storage::DbActorHandle` bridged to this DbActor instance.
    ///
    /// Write closures dispatched via this handle execute exclusively on the dedicated
    /// `liva-db-writer-actor` single-writer OS thread, guaranteeing complete WAL serialization
    /// and preventing SQLITE_BUSY concurrency conflicts.
    pub fn to_storage_handle(&self) -> liva_storage::DbActorHandle {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<liva_storage::DbWriteCommand>(256);
        let actor = self.clone();

        tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                match cmd {
                    liva_storage::DbWriteCommand::Execute { op, result_tx } => {
                        let res = actor.execute(move |conn| op(conn)).await;
                        if let Some(tx) = result_tx {
                            let _ = tx.send(res);
                        }
                    }
                    liva_storage::DbWriteCommand::Flush { result_tx } => {
                        let res = actor.flush().await.map_err(|e| e.to_string());
                        if let Some(tx) = result_tx {
                            let _ = tx.send(res);
                        }
                    }
                    liva_storage::DbWriteCommand::CheckpointWal { result_tx } => {
                        let res = actor.checkpoint_wal().await;
                        if let Some(tx) = result_tx {
                            let _ = tx.send(res);
                        }
                    }
                    liva_storage::DbWriteCommand::AppendSessionEvent {
                        session_id,
                        event_seq,
                        event_type,
                        payload,
                        responder,
                    } => {
                        let res = actor
                            .append_session_event(session_id, event_seq, event_type, payload)
                            .await
                            .map_err(liva_storage::StorageError::Actor);
                        if let Some(tx) = responder {
                            let _ = tx.send(res);
                        }
                    }
                }
            }
        });

        liva_storage::DbActorHandle::new(tx)
    }

    /// Synchronously wait for all previously queued write commands to be processed and committed to SQLite WAL.
    ///
    /// Completely safe across both single-threaded (current_thread) and multi-threaded Tokio runtimes.
    pub fn blocking_flush(&self) -> Result<(), DbActorError> {
        let (sync_tx, sync_rx) = std::sync::mpsc::sync_channel(1);
        self.blocking_send(DbWriteCommand::Flush {
            result_tx: None,
            sync_tx: Some(sync_tx),
        })?;

        sync_rx
            .recv()
            .map_err(|_| "DbActor thread dropped sender without responding".to_string())?
    }

    /// Synchronously wait for all previously queued write commands to be processed and committed to SQLite WAL (alias for blocking_flush).
    pub fn blocking_sync(&self) -> Result<(), DbActorError> {
        self.blocking_flush()
    }

    /// Non-blockingly update recall stats for a fact on the dedicated SQLite writer thread.
    pub fn update_fact_recall_stats(&self, fact_key: String, memory_strength: f64, now_ts: i64) {
        if let Err(e) = self.tx.try_send(DbWriteCommand::UpdateFactRecallStats {
            fact_key,
            memory_strength,
            now_ts,
            result_tx: None,
        }) {
            tracing::warn!("[DbActor] Failed to queue update_fact_recall_stats: {e}");
        }
    }

    /// Asynchronously update recall stats for a fact on the dedicated SQLite writer thread and await commit.
    pub async fn update_fact_recall_stats_async(
        &self,
        fact_key: String,
        memory_strength: f64,
        now_ts: i64,
    ) -> Result<(), DbActorError> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::UpdateFactRecallStats {
            fact_key,
            memory_strength,
            now_ts,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Synchronously update recall stats for a fact on the dedicated SQLite writer thread and wait for commit.
    pub fn update_fact_recall_stats_sync(
        &self,
        fact_key: String,
        memory_strength: f64,
        now_ts: i64,
    ) -> Result<(), DbActorError> {
        self.blocking_execute(move |conn| {
            crate::db::update_fact_recall_stats(conn, &fact_key, memory_strength, now_ts)
                .map(|_| ())
                .map_err(|e| format!("update_fact_recall_stats_sync error: {e}"))
        })
    }

    /// Non-blockingly touch fact access timestamp on the dedicated SQLite writer thread.
    pub fn touch_fact_access(&self, fact_key: String, now_ts: i64) {
        if let Err(e) = self.tx.try_send(DbWriteCommand::TouchFactAccess {
            fact_key,
            now_ts,
            result_tx: None,
        }) {
            tracing::warn!("[DbActor] Failed to queue touch_fact_access: {e}");
        }
    }

    /// Asynchronously touch fact access timestamp on the dedicated SQLite writer thread and await commit.
    pub async fn touch_fact_access_async(
        &self,
        fact_key: String,
        now_ts: i64,
    ) -> Result<(), DbActorError> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::TouchFactAccess {
            fact_key,
            now_ts,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Synchronously touch fact access timestamp on the dedicated SQLite writer thread and wait for commit.
    pub fn touch_fact_access_sync(
        &self,
        fact_key: String,
        now_ts: i64,
    ) -> Result<(), DbActorError> {
        self.blocking_execute(move |conn| {
            crate::db::touch_fact_access(conn, &fact_key, now_ts)
                .map(|_| ())
                .map_err(|e| format!("touch_fact_access_sync error: {e}"))
        })
    }

    /// Asynchronously insert an L3 knowledge graph triple via DbActor with confirmation.
    pub async fn insert_l3_triple(
        &self,
        subject: String,
        predicate: String,
        object: String,
        weight: f32,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::InsertL3Triple {
            subject,
            predicate,
            object,
            weight,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously insert multiple L3 knowledge graph triples via DbActor in a single batch transaction.
    pub async fn insert_l3_triples_batch(
        &self,
        triples: Vec<(String, String, String, f32)>,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::InsertL3TriplesBatch {
            triples,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously persist multiple conversation turns in a single batch transaction.
    pub async fn persist_turns_batch(&self, turns: Vec<BatchTurnItem>) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::PersistTurnsBatch {
            turns,
            result_tx: Some(result_tx),
        })
        .await?;

        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Asynchronously insert an L3 knowledge graph node via DbActor.
    pub async fn insert_l3_node_async(
        &self,
        id: String,
        label: String,
        properties: String,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::InsertL3Node {
            id,
            label,
            properties,
            result_tx: Some(result_tx),
            sync_tx: None,
        })
        .await?;
        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Synchronously insert an L3 knowledge graph node via DbActor.
    pub fn insert_l3_node_sync(
        &self,
        id: String,
        label: String,
        properties: String,
    ) -> Result<(), String> {
        let (sync_tx, sync_rx) = std::sync::mpsc::sync_channel(1);
        self.blocking_send(DbWriteCommand::InsertL3Node {
            id,
            label,
            properties,
            result_tx: None,
            sync_tx: Some(sync_tx),
        })?;
        sync_rx
            .recv()
            .map_err(|_| "DbActor thread dropped sender without responding".to_string())?
    }

    /// Asynchronously insert an L3 knowledge graph edge via DbActor.
    pub async fn insert_l3_edge_async(
        &self,
        source: String,
        target: String,
        relation: String,
        weight: f32,
    ) -> Result<(), String> {
        let (result_tx, result_rx) = oneshot::channel();
        self.send(DbWriteCommand::InsertL3Edge {
            source,
            target,
            relation,
            weight,
            result_tx: Some(result_tx),
            sync_tx: None,
        })
        .await?;
        result_rx
            .await
            .map_err(|_| "DbActor response dropped".to_string())?
    }

    /// Synchronously insert an L3 knowledge graph edge via DbActor.
    pub fn insert_l3_edge_sync(
        &self,
        source: String,
        target: String,
        relation: String,
        weight: f32,
    ) -> Result<(), String> {
        let (sync_tx, sync_rx) = std::sync::mpsc::sync_channel(1);
        self.blocking_send(DbWriteCommand::InsertL3Edge {
            source,
            target,
            relation,
            weight,
            result_tx: None,
            sync_tx: Some(sync_tx),
        })?;
        sync_rx
            .recv()
            .map_err(|_| "DbActor thread dropped sender without responding".to_string())?
    }
}

#[cfg(test)]
mod batch_savepoint_tests {
    use super::*;

    type Rx = oneshot::Receiver<Result<(), String>>;

    fn conn_with_tables() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE agent_checkpoints (thread_id TEXT PRIMARY KEY, state_json TEXT NOT NULL);
             CREATE TRIGGER reject_bad BEFORE INSERT ON agent_checkpoints
               WHEN NEW.thread_id = 'bad' BEGIN SELECT RAISE(ABORT, 'boom'); END;
             CREATE TABLE session_events (
               id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
               event_seq INTEGER NOT NULL, event_type TEXT NOT NULL,
               payload TEXT NOT NULL, created_at INTEGER NOT NULL);
             CREATE TABLE l3_edges (
               source TEXT NOT NULL, target TEXT NOT NULL, relation TEXT NOT NULL,
               weight REAL NOT NULL, obsolete INTEGER NOT NULL DEFAULT 0,
               UNIQUE(source, target, relation));
             CREATE TRIGGER reject_bad_edge BEFORE INSERT ON l3_edges
               WHEN NEW.source = 'bad' BEGIN SELECT RAISE(ABORT, 'boom-edge'); END;",
        )
        .expect("schema");
        conn
    }

    fn ckpt(id: &str) -> (DbWriteCommand, Rx) {
        let (tx, rx) = oneshot::channel();
        (
            DbWriteCommand::SaveAgentCheckpoint {
                thread_id: id.to_string(),
                state_json: "{}".to_string(),
                result_tx: Some(tx),
            },
            rx,
        )
    }

    fn edge(src: &str) -> (DbWriteCommand, Rx) {
        let (tx, rx) = oneshot::channel();
        (
            DbWriteCommand::InsertL3Edge {
                source: src.to_string(),
                target: "t".to_string(),
                relation: "r".to_string(),
                weight: 1.0,
                result_tx: Some(tx),
                sync_tx: None,
            },
            rx,
        )
    }

    struct Env {
        graph: Arc<ArcSwap<CsrGraph>>,
        crypto: Arc<ArcSwapOption<EncryptionEngine>>,
        builder: CsrGraph,
        last: Option<Arc<CsrGraph>>,
    }

    fn env() -> Env {
        Env {
            graph: Arc::new(ArcSwap::from_pointee(CsrGraph::new())),
            crypto: Arc::new(ArcSwapOption::empty()),
            builder: CsrGraph::new(),
            last: None,
        }
    }

    fn run(conn: &rusqlite::Connection, e: &mut Env, cmds: Vec<DbWriteCommand>) {
        process_write_batch(conn, cmds, &e.graph, &e.crypto, &mut e.builder, &mut e.last);
    }

    fn count(conn: &rusqlite::Connection, table: &str, id_col: &str, id: &str) -> i64 {
        conn.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE {id_col} = ?1"),
            [id],
            |r| r.get(0),
        )
        .expect("count")
    }

    #[test]
    fn failing_command_does_not_fail_valid_batch_mates() {
        let conn = conn_with_tables();
        let mut e = env();
        let (a, mut ra) = ckpt("a");
        let (b, mut rb) = ckpt("bad");
        let (c, mut rc) = ckpt("c");
        run(&conn, &mut e, vec![a, b, c]);

        assert_eq!(ra.try_recv().expect("a reply"), Ok(()));
        let b_err = rb.try_recv().expect("b reply").expect_err("b must fail");
        assert!(b_err.contains("boom"), "{b_err}");
        assert_eq!(rc.try_recv().expect("c reply"), Ok(()));
        assert_eq!(count(&conn, "agent_checkpoints", "thread_id", "a"), 1);
        assert_eq!(count(&conn, "agent_checkpoints", "thread_id", "bad"), 0);
        assert_eq!(count(&conn, "agent_checkpoints", "thread_id", "c"), 1);
        assert!(conn.is_autocommit(), "no transaction left open");
    }

    #[test]
    fn all_commands_failing_each_get_own_error_and_nothing_persists() {
        let conn = conn_with_tables();
        let mut e = env();
        let (b1, mut r1) = ckpt("bad");
        let (b2, mut r2) = ckpt("bad");
        run(&conn, &mut e, vec![b1, b2]);
        assert!(r1.try_recv().expect("r1").is_err());
        assert!(r2.try_recv().expect("r2").is_err());
        assert!(conn.is_autocommit());
    }

    #[test]
    fn session_event_row_id_replied_only_for_committed_writes() {
        let conn = conn_with_tables();
        let mut e = env();
        let (tx, mut rx) = oneshot::channel();
        let ev = DbWriteCommand::AppendSessionEvent {
            session_id: "s".into(),
            event_seq: 1,
            event_type: "t".into(),
            payload: "p".into(),
            result_tx: Some(tx),
        };
        let (b, mut rb) = ckpt("bad");
        run(&conn, &mut e, vec![ev, b]);
        assert!(rx.try_recv().expect("event reply").expect("ok") > 0);
        assert!(rb.try_recv().expect("b").is_err());
        assert_eq!(count(&conn, "session_events", "session_id", "s"), 1);
    }

    #[test]
    fn commit_failure_fails_every_pending_command_and_skips_graph() {
        let conn = conn_with_tables();
        let mut e = env();
        // An op that makes COMMIT fail: deferred FK violation at commit time.
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE parent (id INTEGER PRIMARY KEY);
             CREATE TABLE child (pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);",
        )
        .expect("fk");
        // Poison via a trigger on agent_checkpoints that inserts an orphan child row.
        conn.execute_batch(
            "CREATE TRIGGER orphan AFTER INSERT ON agent_checkpoints
             WHEN NEW.thread_id = 'poison' BEGIN INSERT INTO child VALUES (999); END;",
        )
        .expect("trigger");
        let (p, mut rp) = ckpt("poison");
        let (g, mut rg) = edge("good");
        run(&conn, &mut e, vec![p, g]);
        assert!(
            rp.try_recv().expect("p").is_err(),
            "pending cmd must see COMMIT failure"
        );
        assert!(rg.try_recv().expect("g").is_err());
        assert_eq!(count(&conn, "agent_checkpoints", "thread_id", "poison"), 0);
        assert_eq!(
            e.graph.load_full().edge_count(),
            0,
            "no graph mutation after failed COMMIT"
        );
        assert!(conn.is_autocommit());
    }

    #[test]
    fn graph_mutations_only_for_successful_commands() {
        let conn = conn_with_tables();
        let mut e = env();
        let (a, mut ra) = edge("a");
        let (b, mut rb) = edge("bad");
        let (c, mut rc) = edge("c");
        run(&conn, &mut e, vec![a, b, c]);
        assert_eq!(ra.try_recv().expect("a"), Ok(()));
        assert!(rb.try_recv().expect("b").is_err());
        assert_eq!(rc.try_recv().expect("c"), Ok(()));
        let g = e.graph.load_full();
        assert_eq!(g.node_count(), 3, "nodes a, c and shared target t only");
        assert!(g.get_node_index("a").is_some());
        assert!(g.get_node_index("c").is_some());
        assert!(g.get_node_index("bad").is_none());
    }

    #[test]
    fn op_that_ends_the_transaction_aborts_batch_for_everyone() {
        let conn = conn_with_tables();
        let mut e = env();
        let (a, mut ra) = ckpt("a");
        let (tx, mut rx) = oneshot::channel();
        let rogue = DbWriteCommand::Execute {
            op: Box::new(|c| c.execute_batch("COMMIT;").map_err(|e| e.to_string())),
            result_tx: Some(tx),
        };
        let (z, mut rz) = ckpt("z");
        // Execute is normally run outside the batch transaction, so drive the
        // transactional path directly to exercise the SAVEPOINT-failure branch.
        process_transactional_batch(
            &conn,
            vec![a, rogue, z],
            &e.graph,
            &e.crypto,
            &mut e.builder,
            &mut e.last,
        );
        assert!(ra.try_recv().expect("a").is_err());
        assert!(rx.try_recv().expect("rogue").is_err());
        assert!(rz.try_recv().expect("z").is_err());
        assert!(conn.is_autocommit());
    }
}

#[cfg(test)]
mod batch_savepoint_side_table_tests {
    //! Side-table integrity under per-command SAVEPOINT: real schema (`DatabasePool::new_in_memory`),
    //! real sqlite-vec `vec0` (`vec_idx` + shadow tables), FTS5 `vectors_fts`, encrypted columns.
    use super::*;
    use crate::db::{DatabasePool, MEMORY_VECTOR_DIM};

    type Rx = oneshot::Receiver<Result<(), String>>;
    const KEY: &str = "side-table-test-key-32-bytes!!!!";

    struct Env {
        graph: Arc<ArcSwap<CsrGraph>>,
        crypto: Arc<ArcSwapOption<EncryptionEngine>>,
        builder: CsrGraph,
        last: Option<Arc<CsrGraph>>,
    }

    fn env() -> Env {
        Env {
            graph: Arc::new(ArcSwap::from_pointee(CsrGraph::new())),
            crypto: Arc::new(ArcSwapOption::empty()),
            builder: CsrGraph::new(),
            last: None,
        }
    }

    fn run(conn: &rusqlite::Connection, e: &mut Env, cmds: Vec<DbWriteCommand>) {
        process_write_batch(conn, cmds, &e.graph, &e.crypto, &mut e.builder, &mut e.last);
    }

    fn engine() -> Arc<EncryptionEngine> {
        Arc::new(EncryptionEngine::new(KEY))
    }

    /// Distinct, nearly orthogonal unit-ish vectors so KNN ranking is deterministic.
    fn vecn(i: usize) -> Vec<f32> {
        let mut v = vec![0.0f32; MEMORY_VECTOR_DIM];
        v[i % MEMORY_VECTOR_DIM] = 1.0;
        v
    }

    fn turn(id: &str, i: usize) -> (DbWriteCommand, Rx) {
        let (tx, rx) = oneshot::channel();
        (
            DbWriteCommand::PersistTurn {
                event_id: Some(id.to_string()),
                scope: ConversationMemoryScope::default(),
                content: format!("noi dung {id}"),
                vector: vecn(i),
                crypto: engine(),
                result_tx: Some(tx),
            },
            rx,
        )
    }

    fn batch_item(i: usize, bad_dim: bool) -> BatchTurnItem {
        BatchTurnItem {
            scope: ConversationMemoryScope::default(),
            content: format!("batch item {i}"),
            vector: if bad_dim { vec![0.5; 3] } else { vecn(i) },
            crypto: engine(),
        }
    }

    fn n(conn: &rusqlite::Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).expect(sql)
    }

    /// Row counts of every table PersistTurn* touches, incl. vec0 shadow tables.
    fn side_counts(conn: &rusqlite::Connection) -> [i64; 6] {
        [
            n(conn, "SELECT COUNT(*) FROM events"),
            n(conn, "SELECT COUNT(*) FROM vectors_meta"),
            n(conn, "SELECT COUNT(*) FROM vectors_fts"),
            n(conn, "SELECT COUNT(*) FROM vec_idx_rowids"),
            n(conn, "SELECT COUNT(*) FROM vec_idx_chunks"),
            n(conn, "SELECT COUNT(*) FROM vec_idx"),
        ]
    }

    fn knn_ids(conn: &rusqlite::Connection, q: usize, k: i64) -> Vec<String> {
        let blob = bytemuck::cast_slice::<f32, u8>(&vecn(q)).to_vec();
        let mut st = conn
            .prepare(
                "SELECT m.vec_id FROM vec_idx v JOIN vectors_meta m ON m.id = v.rowid \
                 WHERE v.embedding MATCH vec_quantize_int8(?1, 'unit') AND v.k = ?2 \
                 ORDER BY v.distance",
            )
            .expect("prep knn");
        st.query_map(rusqlite::params![blob, k], |r| r.get::<_, String>(0))
            .expect("knn")
            .map(|r| r.expect("row"))
            .collect()
    }

    fn assert_consistent(conn: &rusqlite::Connection) {
        let meta = n(conn, "SELECT COUNT(*) FROM vectors_meta");
        assert_eq!(
            meta,
            n(conn, "SELECT COUNT(*) FROM vec_idx_rowids"),
            "vec0 rowids == meta"
        );
        assert_eq!(
            meta,
            n(conn, "SELECT COUNT(*) FROM vec_idx"),
            "vec0 rows == meta"
        );
        assert!(conn.is_autocommit());
    }

    #[test]
    fn failing_partway_through_vec0_fts_events_leaves_no_rows_anywhere() {
        let pool = DatabasePool::new_in_memory().expect("pool");
        let conn = pool.writer.get().expect("conn");
        let mut e = env();

        // Committed baseline with a non-conversation row so FTS has content (conversation
        // turns are deliberately NOT indexed in FTS: see upsert_vector).
        crate::db::upsert_vector(
            &conn,
            &EncryptionEngine::new(KEY),
            "fact_base",
            "fact",
            "xylophone baseline",
            &vecn(100),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("baseline");
        let base = side_counts(&conn);
        assert_eq!(base[2], 1, "baseline FTS row");

        let (ok1, mut r1) = turn("turn_ok1", 1);
        // Two turns fully written (events + vectors_meta + vec_idx + fts delete), third has a
        // wrong-dimension vector -> command fails AFTER partial side-table writes.
        let (btx, mut rb) = oneshot::channel();
        let partial = DbWriteCommand::PersistTurnsBatch {
            turns: vec![
                batch_item(10, false),
                batch_item(11, false),
                batch_item(12, true),
            ],
            result_tx: Some(btx),
        };
        let (ok2, mut r2) = turn("turn_ok2", 2);
        run(&conn, &mut e, vec![ok1, partial, ok2]);

        assert_eq!(r1.try_recv().expect("r1"), Ok(()));
        assert!(
            rb.try_recv().expect("rb").is_err(),
            "partial command must fail"
        );
        assert_eq!(r2.try_recv().expect("r2"), Ok(()));

        let after = side_counts(&conn);
        // exactly +2 (the OK turns) in events/meta/vec0; FTS unchanged (conversation turns skip FTS)
        assert_eq!(after[0], base[0] + 2, "events");
        assert_eq!(after[1], base[1] + 2, "vectors_meta");
        assert_eq!(after[2], base[2], "vectors_fts untouched");
        assert_eq!(after[3], base[3] + 2, "vec_idx_rowids shadow");
        assert_eq!(after[5], base[5] + 2, "vec_idx rows");
        assert_eq!(
            n(
                &conn,
                "SELECT COUNT(*) FROM vectors_meta WHERE content LIKE '%batch item%'"
            ),
            0
        );
        for id in ["turn_ok1", "turn_ok2"] {
            assert_eq!(
                n(
                    &conn,
                    &format!("SELECT COUNT(*) FROM vectors_meta WHERE vec_id='{id}'")
                ),
                1
            );
            assert_eq!(
                n(
                    &conn,
                    &format!("SELECT COUNT(*) FROM events WHERE eventId='{id}'")
                ),
                1
            );
        }
        // content is encrypted at rest, never plaintext
        let stored: String = conn
            .query_row(
                "SELECT content FROM vectors_meta WHERE vec_id='turn_ok1'",
                [],
                |r| r.get(0),
            )
            .expect("content");
        assert!(
            !stored.contains("noi dung"),
            "encrypted column must not hold plaintext"
        );
        // FTS MATCH still finds the baseline row, and nothing else
        assert_eq!(
            n(
                &conn,
                "SELECT COUNT(*) FROM vectors_fts WHERE vectors_fts MATCH 'xylophone'"
            ),
            1
        );
        // KNN returns the two OK turns first
        let hits = knn_ids(&conn, 1, 3);
        assert_eq!(
            hits.first().map(String::as_str),
            Some("turn_ok1"),
            "{hits:?}"
        );
        assert!(hits.contains(&"turn_ok2".to_string()));
        assert!(hits.iter().all(|h| !h.is_empty()));
        assert_eq!(hits.len(), 3, "baseline + 2 ok turns only: {hits:?}");
        assert_consistent(&conn);

        // Connection/vec0 state still healthy: another batch inserts and queries fine.
        let (ok3, mut r3) = turn("turn_ok3", 3);
        run(&conn, &mut e, vec![ok3]);
        assert_eq!(r3.try_recv().expect("r3"), Ok(()));
        assert_eq!(knn_ids(&conn, 3, 1), vec!["turn_ok3".to_string()]);
        assert_consistent(&conn);
        conn.execute_batch("PRAGMA integrity_check;")
            .expect("integrity");
    }

    #[test]
    fn failure_after_vec0_insert_inside_one_turn_is_fully_undone() {
        let pool = DatabasePool::new_in_memory().expect("pool");
        let conn = pool.writer.get().expect("conn");
        let mut e = env();
        let (okc, mut rc) = {
            let (tx, rx) = oneshot::channel();
            (
                DbWriteCommand::SaveAgentCheckpoint {
                    thread_id: "t".into(),
                    state_json: "{}".into(),
                    result_tx: Some(tx),
                },
                rx,
            )
        };
        // Break FTS so a PersistTurn fails at its LAST statement (DELETE FROM vectors_fts),
        // after events, vectors_meta and vec_idx (vec0 + shadow tables) were already written.
        conn.execute_batch("DROP TABLE vectors_fts;")
            .expect("drop fts");
        let (bad, mut rbad) = turn("turn_bad", 5);
        let (okc2, mut rc2) = {
            let (tx, rx) = oneshot::channel();
            (
                DbWriteCommand::SaveAgentCheckpoint {
                    thread_id: "t2".into(),
                    state_json: "{}".into(),
                    result_tx: Some(tx),
                },
                rx,
            )
        };
        run(&conn, &mut e, vec![okc, bad, okc2]);
        assert_eq!(rc.try_recv().expect("rc"), Ok(()));
        assert!(rbad.try_recv().expect("rbad").is_err());
        assert_eq!(rc2.try_recv().expect("rc2"), Ok(()));
        assert_eq!(n(&conn, "SELECT COUNT(*) FROM agent_checkpoints"), 2);
        for t in [
            "events",
            "vectors_meta",
            "vec_idx_rowids",
            "vec_idx_chunks",
            "vec_idx_vector_chunks00",
            "vec_idx",
        ] {
            assert_eq!(
                n(&conn, &format!("SELECT COUNT(*) FROM {t}")),
                0,
                "{t} must be empty"
            );
        }

        // Restore FTS, then prove vec0 (cached statements, chunk bookkeeping) is still sound.
        conn.execute_batch(
            "CREATE VIRTUAL TABLE vectors_fts USING fts5(content, tokenize=\"unicode61 remove_diacritics 0\");",
        )
        .expect("recreate fts");
        let (g1, mut r1) = turn("turn_g1", 7);
        let (g2, mut r2) = turn("turn_g2", 8);
        run(&conn, &mut e, vec![g1, g2]);
        assert_eq!(r1.try_recv().expect("r1"), Ok(()));
        assert_eq!(r2.try_recv().expect("r2"), Ok(()));
        assert_eq!(n(&conn, "SELECT COUNT(*) FROM vec_idx_rowids"), 2);
        assert_eq!(knn_ids(&conn, 8, 1), vec!["turn_g2".to_string()]);
        assert_consistent(&conn);
        conn.execute_batch("PRAGMA integrity_check;")
            .expect("integrity");
    }

    fn l3_run(encrypted: bool) {
        let pool = DatabasePool::new_in_memory().expect("pool");
        let conn = pool.writer.get().expect("conn");
        let mut e = env();
        if encrypted {
            e.crypto.store(Some(Arc::new(EncryptionEngine::new(KEY))));
        }
        conn.execute_batch(
            "CREATE TRIGGER reject_w99 BEFORE INSERT ON l3_edges WHEN NEW.weight = 99.0
             BEGIN SELECT RAISE(ABORT, 'boom-l3'); END;",
        )
        .expect("trigger");
        let mk = |triples: Vec<(&str, &str, &str, f32)>| {
            let (tx, rx) = oneshot::channel();
            (
                DbWriteCommand::InsertL3TriplesBatch {
                    triples: triples
                        .into_iter()
                        .map(|(a, b, c, w)| (a.to_string(), b.to_string(), c.to_string(), w))
                        .collect(),
                    result_tx: Some(tx),
                },
                rx,
            )
        };
        let (a, mut ra) = mk(vec![("alice", "knows", "bob", 1.0)]);
        // first triple writes nodes+edge, second trips the trigger -> partial writes rolled back
        let (b, mut rb) = mk(vec![
            ("zed", "knows", "yan", 1.0),
            ("zed", "hates", "yan", 99.0),
        ]);
        let (c, mut rc) = mk(vec![("carol", "knows", "dave", 1.0)]);
        run(&conn, &mut e, vec![a, b, c]);
        assert_eq!(ra.try_recv().expect("ra"), Ok(()));
        assert!(rb.try_recv().expect("rb").is_err());
        assert_eq!(rc.try_recv().expect("rc"), Ok(()));
        assert_eq!(
            n(&conn, "SELECT COUNT(*) FROM l3_edges"),
            2,
            "enc={encrypted}"
        );
        assert_eq!(
            n(&conn, "SELECT COUNT(*) FROM l3_nodes"),
            4,
            "enc={encrypted}"
        );
        let ids: Vec<String> = conn
            .prepare("SELECT id FROM l3_nodes")
            .expect("p")
            .query_map([], |r| r.get(0))
            .expect("q")
            .map(|r| r.expect("r"))
            .collect();
        if encrypted {
            assert!(ids.iter().all(|i| i.starts_with("k3:")), "{ids:?}");
        } else {
            assert!(ids.iter().all(|i| i != "zed" && i != "yan"), "{ids:?}");
        }
        // in-memory graph only has the committed triples
        let g = e.graph.load_full();
        assert_eq!(g.node_count(), 4, "enc={encrypted}");
        assert!(conn.is_autocommit());
    }

    #[test]
    fn l3_triples_batch_partial_failure_plaintext() {
        l3_run(false);
    }

    #[test]
    fn l3_triples_batch_partial_failure_encrypted() {
        l3_run(true);
    }

    #[test]
    fn lg09_01_leaked_execute_transaction_does_not_wedge_subsequent_batch() {
        let pool = DatabasePool::new_in_memory().expect("pool");
        let graph = Arc::new(ArcSwap::from_pointee(CsrGraph::new()));
        let actor =
            DbActorHandle::try_new(pool.writer.clone(), graph, CsrGraph::new()).expect("actor");

        // Standalone Execute leaks an open SQLite transaction and returns Err without rolling back.
        let leak_res: Result<(), String> = actor.blocking_execute(|conn| {
            conn.execute_batch("BEGIN IMMEDIATE;")
                .map_err(|e| e.to_string())?;
            Err("simulated leaked transaction".to_string())
        });
        assert!(leak_res.is_err());

        // Subsequent transactional batch must still succeed instead of failing forever with
        // "cannot start a transaction within a transaction".
        let next_res = actor.insert_l3_node_sync(
            "after-leak".to_string(),
            "AfterLeak".to_string(),
            "{}".to_string(),
        );
        assert_eq!(
            next_res,
            Ok(()),
            "subsequent transactional write must recover after leaked Execute transaction"
        );
    }

    #[test]
    fn lg09_01_same_batch_execute_leak_does_not_wedge_following_tx() {
        let pool = DatabasePool::new_in_memory().expect("pool");
        let conn = pool.writer.get().expect("conn");
        let mut e = env();
        let (exec_tx, mut exec_rx) = oneshot::channel();
        let leak_cmd = DbWriteCommand::Execute {
            op: Box::new(|c| {
                c.execute_batch("BEGIN IMMEDIATE;")
                    .map_err(|err| err.to_string())?;
                Err("simulated mid-batch tx leak".to_string())
            }),
            result_tx: Some(exec_tx),
        };
        let (after_tx, mut after_rx) = oneshot::channel();
        let after_cmd = DbWriteCommand::SaveAgentCheckpoint {
            thread_id: "after-mid-batch-leak".to_string(),
            state_json: "{}".to_string(),
            result_tx: Some(after_tx),
        };

        run(&conn, &mut e, vec![leak_cmd, after_cmd]);

        assert!(exec_rx.try_recv().expect("exec_rx").is_err());
        assert_eq!(
            after_rx.try_recv().expect("after_rx"),
            Ok(()),
            "transactional write following a leaking Execute in the same batch must still commit"
        );
        assert_eq!(
            n(
                &conn,
                "SELECT COUNT(*) FROM agent_checkpoints WHERE thread_id = 'after-mid-batch-leak'"
            ),
            1
        );
        assert!(conn.is_autocommit(), "connection must return to autocommit");
    }
}
