use r2d2::Pool;
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::Connection;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

/// The storage result type.
pub type Result<T> = std::result::Result<T, StorageError>;

#[derive(thiserror::Error, Debug)]
pub enum StorageError {
    #[error("Database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("Pool error: {0}")]
    Pool(#[from] r2d2::Error),
    #[error("Actor communication error: {0}")]
    Actor(String),
}

impl From<String> for StorageError {
    fn from(s: String) -> Self {
        Self::Actor(s)
    }
}

impl From<&str> for StorageError {
    fn from(s: &str) -> Self {
        Self::Actor(s.to_string())
    }
}

// -----------------------------------------------------------------------------
// MICRO-BATCHED DbActor
// -----------------------------------------------------------------------------

/// Type alias for write operation closures executed by the DbActor (fixes clippy::type_complexity).
pub type DbWriteOp = Box<dyn FnOnce(&Connection) -> std::result::Result<(), String> + Send>;

/// Defines the operations that can be sent to the DbActor.
pub enum DbWriteCommand {
    /// Execute an arbitrary write operation
    Execute {
        op: DbWriteOp,
        result_tx: Option<oneshot::Sender<std::result::Result<(), String>>>,
    },
    /// Flush all pending writes
    Flush {
        result_tx: Option<oneshot::Sender<std::result::Result<(), String>>>,
    },
    /// Trigger WAL checkpoint
    CheckpointWal {
        result_tx: Option<oneshot::Sender<std::result::Result<(), String>>>,
    },
    /// Append an event to the append-only session_events stream
    AppendSessionEvent {
        session_id: String,
        event_seq: u64,
        event_type: String,
        payload: String,
        responder: Option<oneshot::Sender<std::result::Result<i64, StorageError>>>,
    },
}

/// Persistent record representation of an item in the session_events table.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SessionEventRecord {
    pub id: i64,
    pub session_id: String,
    pub event_seq: u64,
    pub event_type: String,
    pub payload: String,
    pub created_at: i64,
}

/// A handle to interact with the micro-batched DbActor.
#[derive(Clone)]
pub struct DbActorHandle {
    tx: mpsc::Sender<DbWriteCommand>,
}

impl DbActorHandle {
    /// Constructs a new DbActorHandle backed by the given command channel.
    pub fn new(tx: mpsc::Sender<DbWriteCommand>) -> Self {
        Self { tx }
    }

    /// Submits a write command to the DbActor.
    pub async fn send(&self, cmd: DbWriteCommand) -> Result<()> {
        self.tx
            .send(cmd)
            .await
            .map_err(|_| StorageError::Actor("Actor channel closed".into()))
    }

    /// Asynchronously wait for all queued writes to be committed to SQLite WAL.
    pub async fn flush(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.send(DbWriteCommand::Flush {
            result_tx: Some(tx),
        })
        .await?;
        rx.await
            .map_err(|_| StorageError::Actor("Response dropped".to_string()))?
            .map_err(StorageError::Actor)
    }

    /// Submits an arbitrary write operation and awaits its execution.
    pub async fn execute<F>(&self, op: F) -> Result<()>
    where
        F: FnOnce(&Connection) -> std::result::Result<(), String> + Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        self.send(DbWriteCommand::Execute {
            op: Box::new(op),
            result_tx: Some(tx),
        })
        .await?;
        rx.await
            .map_err(|_| StorageError::Actor("Response dropped".to_string()))?
            .map_err(StorageError::Actor)
    }

    /// Asynchronously triggers a passive WAL checkpoint.
    pub async fn checkpoint_wal(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.send(DbWriteCommand::CheckpointWal {
            result_tx: Some(tx),
        })
        .await?;
        rx.await
            .map_err(|_| StorageError::Actor("Response dropped".to_string()))?
            .map_err(StorageError::Actor)
    }

    /// Appends a session event to the append-only SQLite WAL stream.
    pub async fn append_session_event(
        &self,
        session_id: impl Into<String>,
        event_seq: u64,
        event_type: impl Into<String>,
        payload: impl Into<String>,
    ) -> Result<i64> {
        let (tx, rx) = oneshot::channel();
        self.send(DbWriteCommand::AppendSessionEvent {
            session_id: session_id.into(),
            event_seq,
            event_type: event_type.into(),
            payload: payload.into(),
            responder: Some(tx),
        })
        .await?;
        rx.await
            .map_err(|_| StorageError::Actor("Response dropped".to_string()))?
    }
}

pub mod pragmas;
pub mod sqlite_vec;

pub use sqlite_vec::{register_connection_sqlite_vec, register_sqlite_vec, sqlite3_vec_init};

/// The main loop for the micro-batched DbActor.
/// It collects commands from the channel and executes them in transactions
/// based on a maximum batch size or a time window limit.
pub async fn run_db_actor(
    pool: Pool<SqliteConnectionManager>,
    mut rx: mpsc::Receiver<DbWriteCommand>,
    max_batch_size: usize,
    max_batch_wait: Duration,
) {
    let mut persistent_conn: Option<r2d2::PooledConnection<SqliteConnectionManager>> = None;

    while let Some(first_cmd) = rx.recv().await {
        let conn_guard = match &mut persistent_conn {
            Some(c) => c,
            None => match pool.get() {
                Ok(c) => persistent_conn.insert(c),
                Err(e) => {
                    let err_msg = format!("DB pool checkout error: {}", e);
                    tracing::error!("{}", err_msg);
                    reject_cmd(first_cmd, &err_msg);
                    while let Ok(next_cmd) = rx.try_recv() {
                        reject_cmd(next_cmd, &err_msg);
                    }
                    continue;
                }
            },
        };

        let mut batch = Vec::with_capacity(max_batch_size);
        let is_flush = matches!(
            first_cmd,
            DbWriteCommand::Flush { .. } | DbWriteCommand::CheckpointWal { .. }
        );
        batch.push(first_cmd);

        if !is_flush {
            let start = tokio::time::Instant::now();
            while batch.len() < max_batch_size {
                let elapsed = start.elapsed();
                if elapsed >= max_batch_wait {
                    break;
                }
                match tokio::time::timeout(max_batch_wait - elapsed, rx.recv()).await {
                    Ok(Some(next_cmd)) => {
                        let has_flush = matches!(
                            next_cmd,
                            DbWriteCommand::Flush { .. } | DbWriteCommand::CheckpointWal { .. }
                        );
                        batch.push(next_cmd);
                        if has_flush {
                            break;
                        }
                    }
                    Ok(None) => break, // Channel closed
                    Err(_) => break,   // Timeout
                }
            }
        }

        // Auto-deref fix: pass `conn_guard` directly (fixes clippy::explicit_auto_deref)
        let healthy = process_write_batch(conn_guard, batch);
        if !healthy {
            // Connection may still sit in a transaction / failed COMMIT: do not
            // keep it for the actor's lifetime; fetch a fresh one next batch.
            tracing::warn!("DbActor connection left in a bad state, dropping it");
            persistent_conn = None;
        }
    }
}

fn reject_cmd(cmd: DbWriteCommand, err_msg: &str) {
    match cmd {
        DbWriteCommand::Execute {
            result_tx: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(err_msg.to_string()));
        }
        DbWriteCommand::Flush {
            result_tx: Some(tx),
        } => {
            let _ = tx.send(Err(err_msg.to_string()));
        }
        DbWriteCommand::CheckpointWal {
            result_tx: Some(tx),
        } => {
            let _ = tx.send(Err(err_msg.to_string()));
        }
        DbWriteCommand::AppendSessionEvent {
            responder: Some(tx),
            ..
        } => {
            let _ = tx.send(Err(StorageError::Actor(err_msg.to_string())));
        }
        _ => {}
    }
}

/// Name of the per-command SAVEPOINT used inside a batch transaction.
const CMD_SAVEPOINT: &str = "liva_batch_cmd";

/// Returns `true` when the connection is back in autocommit mode (no open
/// transaction), i.e. safe to keep using for the next batch.
fn connection_is_clean(conn: &Connection) -> bool {
    if conn.is_autocommit() {
        return true;
    }
    // Best-effort recovery: a transaction was left open.
    let _ = conn.execute_batch("ROLLBACK;");
    conn.is_autocommit()
}

/// Processes one drained batch. Returns `false` when the connection may be in
/// an unusable/transactional state and must not be reused by the actor.
fn process_write_batch(conn: &Connection, cmds: Vec<DbWriteCommand>) -> bool {
    if cmds.is_empty() {
        return true;
    }

    let mut healthy = true;
    let mut tx_cmds = Vec::new();
    for cmd in cmds {
        if matches!(cmd, DbWriteCommand::CheckpointWal { .. }) {
            if !tx_cmds.is_empty() {
                healthy &= process_transactional_batch(conn, std::mem::take(&mut tx_cmds));
            }
            if let DbWriteCommand::CheckpointWal { result_tx } = cmd {
                let res = conn
                    .execute_batch("PRAGMA wal_checkpoint(PASSIVE);")
                    .map_err(|e| e.to_string());
                if let Some(tx) = result_tx {
                    let _ = tx.send(res);
                }
            }
        } else {
            tx_cmds.push(cmd);
        }
    }

    if !tx_cmds.is_empty() {
        healthy &= process_transactional_batch(conn, tx_cmds);
    }
    healthy && connection_is_clean(conn)
}

/// Runs the commands of one batch inside a single `BEGIN IMMEDIATE … COMMIT`
/// (one fsync for the whole batch), but each `Execute`/`AppendSessionEvent`
/// runs in its own SAVEPOINT: a failing command is rolled back alone and only
/// its own caller gets the `Err`; the other callers' writes still commit.
/// Callers learn the outcome only after `COMMIT`; if `COMMIT` fails every
/// caller whose write was pending gets `Err`.
///
/// Returns `false` if the connection could not be restored to autocommit.
fn process_transactional_batch(conn: &Connection, cmds: Vec<DbWriteCommand>) -> bool {
    if let Err(e) = conn.execute_batch("BEGIN IMMEDIATE;") {
        let err_msg = format!("Failed to BEGIN IMMEDIATE: {e}");
        tracing::error!("{err_msg}");
        for cmd in cmds {
            reject_cmd(cmd, &err_msg);
        }
        return conn.is_autocommit();
    }

    let mut pending_notifications: Vec<oneshot::Sender<std::result::Result<(), String>>> =
        Vec::new();
    let mut pending_session_event_responders: Vec<(
        oneshot::Sender<std::result::Result<i64, StorageError>>,
        i64,
    )> = Vec::new();

    let mut iter = cmds.into_iter();
    while let Some(cmd) = iter.next() {
        // Flush needs no SAVEPOINT: it only waits for the COMMIT.
        if let DbWriteCommand::Flush { result_tx } = cmd {
            if let Some(tx) = result_tx {
                pending_notifications.push(tx);
            }
            continue;
        }
        if !matches!(
            cmd,
            DbWriteCommand::Execute { .. } | DbWriteCommand::AppendSessionEvent { .. }
        ) {
            continue;
        }

        if let Err(e) = conn.execute_batch(&format!("SAVEPOINT {CMD_SAVEPOINT};")) {
            // Cannot isolate commands any more: abort the whole transaction.
            let _ = conn.execute_batch("ROLLBACK;");
            let rb_msg = format!("Transaction aborted, SAVEPOINT failed: {e}");
            tracing::error!("{rb_msg}");
            reject_cmd(cmd, &rb_msg);
            for prev_tx in pending_notifications {
                let _ = prev_tx.send(Err(rb_msg.clone()));
            }
            for (prev_responder, _) in pending_session_event_responders {
                let _ = prev_responder.send(Err(StorageError::Actor(rb_msg.clone())));
            }
            for remaining in iter {
                reject_cmd(remaining, &rb_msg);
            }
            return conn.is_autocommit();
        }

        // Outcome of this one command: Ok(row id) or the error for its caller.
        let mut op_err: Option<StorageError> = None;
        let mut row_id = 0_i64;
        let mut unit_tx = None;
        let mut event_tx = None;
        match cmd {
            DbWriteCommand::Execute { op, result_tx } => {
                unit_tx = result_tx;
                if let Err(err) = op(conn) {
                    op_err = Some(StorageError::Actor(err));
                }
            }
            DbWriteCommand::AppendSessionEvent {
                session_id,
                event_seq,
                event_type,
                payload,
                responder,
            } => {
                event_tx = responder;
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                let now_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
                match i64::try_from(event_seq) {
                    Ok(event_seq_i64) => match conn.execute(
                        "INSERT INTO session_events (session_id, event_seq, event_type, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![session_id, event_seq_i64, event_type, payload, now_ms],
                    ) {
                        Ok(_) => row_id = conn.last_insert_rowid(),
                        Err(err) => op_err = Some(StorageError::Db(err)),
                    },
                    Err(_) => {
                        op_err = Some(StorageError::Actor(format!(
                            "event_seq {event_seq} exceeds SQLite i64::MAX ({})",
                            i64::MAX
                        )));
                    }
                }
            }
            _ => {}
        }

        // Close the savepoint: RELEASE on success, ROLLBACK TO + RELEASE on failure.
        let close_sql = if op_err.is_some() {
            format!("ROLLBACK TO {CMD_SAVEPOINT}; RELEASE {CMD_SAVEPOINT};")
        } else {
            format!("RELEASE {CMD_SAVEPOINT};")
        };
        if let Err(e) = conn.execute_batch(&close_sql) {
            // The op may have damaged the transaction (e.g. issued its own
            // COMMIT/ROLLBACK). Nothing pending can be trusted any more.
            let _ = conn.execute_batch("ROLLBACK;");
            let rb_msg = format!("Transaction aborted, closing SAVEPOINT failed: {e}");
            tracing::error!("{rb_msg}");
            if let Some(tx) = unit_tx {
                let _ = tx.send(Err(match op_err {
                    Some(StorageError::Actor(m)) => m,
                    Some(other) => other.to_string(),
                    None => rb_msg.clone(),
                }));
            }
            if let Some(tx) = event_tx {
                let _ = tx.send(Err(StorageError::Actor(rb_msg.clone())));
            }
            for prev_tx in pending_notifications {
                let _ = prev_tx.send(Err(rb_msg.clone()));
            }
            for (prev_responder, _) in pending_session_event_responders {
                let _ = prev_responder.send(Err(StorageError::Actor(rb_msg.clone())));
            }
            for remaining in iter {
                reject_cmd(remaining, &rb_msg);
            }
            return conn.is_autocommit();
        }

        match op_err {
            Some(err) => {
                tracing::warn!("Batch command failed and was rolled back alone: {err}");
                if let Some(tx) = unit_tx {
                    // Keep the original message (without the enum prefix).
                    let msg = match &err {
                        StorageError::Actor(m) => m.clone(),
                        other => other.to_string(),
                    };
                    let _ = tx.send(Err(msg));
                } else if let Some(tx) = event_tx {
                    let _ = tx.send(Err(err));
                }
            }
            None => {
                if let Some(tx) = unit_tx {
                    pending_notifications.push(tx);
                }
                if let Some(tx) = event_tx {
                    pending_session_event_responders.push((tx, row_id));
                }
            }
        }
    }

    match conn.execute_batch("COMMIT;") {
        Ok(()) => {
            for tx in pending_notifications {
                let _ = tx.send(Ok(()));
            }
            for (tx, row_id) in pending_session_event_responders {
                let _ = tx.send(Ok(row_id));
            }
            conn.is_autocommit()
        }
        Err(e) => {
            let rolled_back = conn.execute_batch("ROLLBACK;").is_ok();
            let err_msg = format!("Transaction COMMIT failed: {e}");
            tracing::error!("{err_msg}");
            for tx in pending_notifications {
                let _ = tx.send(Err(err_msg.clone()));
            }
            for (tx, _) in pending_session_event_responders {
                let _ = tx.send(Err(StorageError::Actor(err_msg.clone())));
            }
            rolled_back && conn.is_autocommit()
        }
    }
}

// -----------------------------------------------------------------------------
// TRIE-BASED ACTIVE RECALL
// -----------------------------------------------------------------------------

/// Represents a pending recall challenge
#[deprecated(note = "Use liva_native_core::active_recall instead")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingRecall {
    pub fact_key: String,
    pub expected_answer: String,
    pub asked_at_ts: i64,
}

/// A node in the Trie for fast prefix/substring matching of fact keys.
#[derive(Default, Debug, Clone)]
pub struct TrieNode {
    pub children: Vec<(char, TrieNode)>,
    pub is_end_of_word: bool,
    // Store associated fact keys at this node
    pub fact_keys: Vec<String>,
}

impl TrieNode {
    pub fn new() -> Self {
        Self::default()
    }

    /// Recursively collects all fact key string references stored in this node and its descendants.
    pub fn collect_all_fact_key_refs<'a>(&'a self, out: &mut Vec<&'a str>) {
        if self.is_end_of_word {
            for fk in &self.fact_keys {
                out.push(fk.as_str());
            }
        }
        match self.children.len() {
            0 => {}
            1 => {
                self.children[0].1.collect_all_fact_key_refs(out);
            }
            _ => {
                for (_, child) in &self.children {
                    child.collect_all_fact_key_refs(out);
                }
            }
        }
    }

    /// Recursively collects all unique fact keys stored in this node and its descendants.
    pub fn collect_all_fact_keys(&self, out: &mut Vec<String>) {
        if self.children.is_empty() {
            if !self.is_end_of_word {
                return;
            }
            if out.is_empty() {
                out.reserve(self.fact_keys.len());
                for k in &self.fact_keys {
                    out.push(k.clone());
                }
            } else {
                for k in &self.fact_keys {
                    if !out.contains(k) {
                        out.push(k.clone());
                    }
                }
            }
            return;
        }

        let mut refs = Vec::with_capacity(256);
        self.collect_all_fact_key_refs(&mut refs);
        if refs.len() > 1 {
            refs.sort_unstable();
            refs.dedup();
        }
        out.reserve(refs.len());
        if out.is_empty() {
            for r in refs {
                out.push(r.to_owned());
            }
        } else {
            for r in refs {
                if !out.iter().any(|existing| existing == r) {
                    out.push(r.to_owned());
                }
            }
        }
    }
}

/// A Trie structure optimized for matching user text against stored facts.
#[derive(Default, Debug, Clone)]
pub struct FactTrie {
    root: TrieNode,
}

impl FactTrie {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clears all entries in the Trie.
    pub fn clear(&mut self) {
        self.root = TrieNode::default();
    }

    /// Returns the root node reference (for inspection or traversal).
    pub fn root(&self) -> &TrieNode {
        &self.root
    }

    /// Insert a fact key into the Trie.
    /// Characters of `key` are inserted in normalized lowercase, and `fact_key` is stored at the terminal node.
    pub fn insert(&mut self, key: &str, fact_key: &str) {
        let norm_key = key.trim().to_lowercase();
        if norm_key.is_empty() {
            return;
        }

        let mut curr = &mut self.root;
        for ch in norm_key.chars() {
            let next_idx = match curr.children.binary_search_by_key(&ch, |(c, _)| *c) {
                Ok(idx) => idx,
                Err(insert_idx) => {
                    curr.children.insert(insert_idx, (ch, TrieNode::default()));
                    insert_idx
                }
            };
            curr = &mut curr.children[next_idx].1;
        }
        curr.is_end_of_word = true;
        if !curr.fact_keys.iter().any(|k| k == fact_key) {
            curr.fact_keys.push(fact_key.to_string());
        }
    }

    /// Search the Trie for any fact keys that match substrings or words in the user text.
    /// Traverses the user text using sliding-window prefix matching against Trie nodes.
    /// Capped to a maximum search depth (64 characters) to prevent O(L^2) slowdown on large prompts.
    pub fn search(&self, text: &str) -> Vec<String> {
        let norm_text = text.trim().to_lowercase();
        if norm_text.is_empty() {
            return vec![];
        }

        let mut matched = Vec::new();
        let mut seen: Vec<&str> = Vec::with_capacity(8);
        const MAX_MATCH_DEPTH: usize = 64;

        for (start_byte, _) in norm_text.char_indices() {
            let mut curr = &self.root;
            for (depth, ch) in norm_text[start_byte..].chars().enumerate() {
                if depth >= MAX_MATCH_DEPTH {
                    break;
                }

                if let Ok(idx) = curr.children.binary_search_by_key(&ch, |(c, _)| *c) {
                    curr = &curr.children[idx].1;
                    if curr.is_end_of_word {
                        for fk in &curr.fact_keys {
                            let s = fk.as_str();
                            if !seen.contains(&s) {
                                seen.push(s);
                                matched.push(fk.clone());
                            }
                        }
                    }
                } else {
                    break;
                }
            }
        }

        matched
    }

    /// Search all fact keys that match a given key prefix.
    /// Navigates to the prefix node and traverses the subtree to collect all fact keys.
    pub fn search_prefix(&self, prefix: &str) -> Vec<String> {
        let trimmed = prefix.trim();
        if trimmed.is_empty() {
            let mut all = Vec::new();
            self.root.collect_all_fact_keys(&mut all);
            return all;
        }

        if trimmed.is_ascii() {
            let mut curr = &self.root;
            for &b in trimmed.as_bytes() {
                let lc = b.to_ascii_lowercase() as char;
                if let Ok(idx) = curr.children.binary_search_by_key(&lc, |(c, _)| *c) {
                    curr = &curr.children[idx].1;
                } else {
                    return vec![];
                }
            }
            let mut results = Vec::new();
            curr.collect_all_fact_keys(&mut results);
            return results;
        }

        let norm_prefix = trimmed.to_lowercase();
        let mut curr = &self.root;
        for ch in norm_prefix.chars() {
            if let Ok(idx) = curr.children.binary_search_by_key(&ch, |(c, _)| *c) {
                curr = &curr.children[idx].1;
            } else {
                return vec![];
            }
        }

        let mut results = Vec::new();
        curr.collect_all_fact_keys(&mut results);
        results
    }
}

/// A registered challenge associated with a fact key.
#[deprecated(note = "Use liva_native_core::active_recall instead")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactChallenge {
    pub fact_key: String,
    pub question: Option<String>,
    pub expected_answer: String,
}

/// Manages active recall sessions using the Trie for fast lookups.
#[deprecated(note = "Use liva_native_core::active_recall::ActiveRecallManager instead")]
#[allow(deprecated)]
pub struct ActiveRecallManager {
    trie: FactTrie,
    challenges: HashMap<String, FactChallenge>,
    pending_challenges: std::sync::Mutex<HashMap<String, PendingRecall>>,
}

// Added Default implementation (fixes clippy::new_without_default)
#[allow(deprecated)]
impl Default for ActiveRecallManager {
    fn default() -> Self {
        Self::new()
    }
}

/// Default TTL (seconds) before an unanswered `PendingRecall` challenge expires and is pruned (LD05-11).
const PENDING_RECALL_TTL_SECS: i64 = 300;
/// Maximum number of concurrent pending active-recall sessions kept in memory (LD05-11).
const MAX_PENDING_RECALLS: usize = 256;

/// Compares a user's recall answer against `expected_answer` using contiguous
/// Unicode alphanumeric word-token matching (avoiding substring false positives
/// such as `"an"` matching `"banana"` or out-of-order scattered words).
fn recall_answer_matches(user_text: &str, expected_answer: &str) -> bool {
    let norm_expected = expected_answer.trim().to_lowercase();
    if norm_expected.is_empty() {
        return false;
    }
    let norm_user = user_text.trim().to_lowercase();
    if norm_user.is_empty() {
        return false;
    }

    let expected_tokens: Vec<&str> = norm_expected
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if expected_tokens.is_empty() {
        return norm_user == norm_expected;
    }

    let user_tokens: Vec<&str> = norm_user
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    user_tokens.len() >= expected_tokens.len()
        && user_tokens
            .windows(expected_tokens.len())
            .any(|window| window == expected_tokens.as_slice())
}

#[allow(deprecated)]
impl ActiveRecallManager {
    pub fn new() -> Self {
        Self {
            trie: FactTrie::new(),
            challenges: HashMap::new(),
            pending_challenges: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Access reference to internal FactTrie.
    pub fn trie(&self) -> &FactTrie {
        &self.trie
    }

    /// Mutable reference to internal FactTrie.
    pub fn trie_mut(&mut self) -> &mut FactTrie {
        &mut self.trie
    }

    /// Insert a fact key mapping directly into the internal Trie and register default challenge.
    pub fn insert_fact(&mut self, key: &str, fact_key: &str) {
        self.trie.insert(key, fact_key);
        self.challenges
            .entry(fact_key.to_string())
            .or_insert_with(|| FactChallenge {
                fact_key: fact_key.to_string(),
                question: None,
                expected_answer: fact_key.to_string(),
            });
    }

    /// Registers a rich active recall challenge with an explicit question and expected answer.
    pub fn register_challenge(
        &mut self,
        trigger: &str,
        fact_key: &str,
        question: Option<String>,
        expected_answer: &str,
    ) {
        self.trie.insert(trigger, fact_key);
        self.challenges.insert(
            fact_key.to_string(),
            FactChallenge {
                fact_key: fact_key.to_string(),
                question,
                expected_answer: expected_answer.to_string(),
            },
        );
    }

    /// Update the Trie with the latest facts from an iterator of (key, fact_key) pairs.
    pub fn refresh_trie<I, S1, S2>(&mut self, facts: I)
    where
        I: IntoIterator<Item = (S1, S2)>,
        S1: AsRef<str>,
        S2: AsRef<str>,
    {
        for (k, fk) in facts {
            self.insert_fact(k.as_ref(), fk.as_ref());
        }
    }

    /// Intercept a conversation turn to evaluate or initiate active recall.
    pub fn try_intercept_turn(&self, user_text: &str, session_id: &str) -> Option<String> {
        let now_ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        self.try_intercept_turn_at(user_text, session_id, now_ts)
    }

    fn try_intercept_turn_at(
        &self,
        user_text: &str,
        session_id: &str,
        now_ts: i64,
    ) -> Option<String> {
        let mut pending = self
            .pending_challenges
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        // Prune expired pending challenges so abandoned sessions cannot leak unboundedly.
        pending.retain(|_, item| {
            let age = now_ts.saturating_sub(item.asked_at_ts);
            (0..=PENDING_RECALL_TTL_SECS).contains(&age)
        });

        // 1. Check if there's an active (non-expired) pending challenge for this session.
        if let Some(challenge) = pending.remove(session_id) {
            if challenge.expected_answer.trim().is_empty() {
                return None;
            }

            let is_correct = recall_answer_matches(user_text, &challenge.expected_answer);
            let reply = if is_correct {
                format!("Chính xác! Đáp án là: {}.", challenge.expected_answer)
            } else {
                format!(
                    "Chưa chính xác. Đáp án đúng là: {}.",
                    challenge.expected_answer
                )
            };
            return Some(reply);
        }

        // 2. Fast-match user_text against Trie index
        let matches = self.trie.search(user_text);
        if let Some(first_match) = matches.into_iter().next() {
            let (question, expected_answer) = if let Some(ch) = self.challenges.get(&first_match) {
                let q = ch.question.clone().unwrap_or_else(|| {
                    format!(
                        "Trước khi trả lời, bạn thử nhớ lại xem: {} là gì?",
                        first_match
                    )
                });
                (q, ch.expected_answer.clone())
            } else {
                let q = format!(
                    "Trước khi trả lời, bạn thử nhớ lại xem: {} là gì?",
                    first_match
                );
                (q, first_match.clone())
            };

            // Only issue a challenge if the expected answer is non-empty
            if expected_answer.trim().is_empty() {
                return None;
            }

            if !pending.contains_key(session_id)
                && pending.len() >= MAX_PENDING_RECALLS
                && let Some(oldest_key) = pending
                    .iter()
                    .min_by(|(ka, va), (kb, vb)| {
                        va.asked_at_ts.cmp(&vb.asked_at_ts).then_with(|| ka.cmp(kb))
                    })
                    .map(|(k, _)| k.clone())
            {
                pending.remove(&oldest_key);
            }

            pending.insert(
                session_id.to_string(),
                PendingRecall {
                    fact_key: first_match,
                    expected_answer,
                    asked_at_ts: now_ts,
                },
            );
            return Some(question);
        }

        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fact_trie_insert_and_search() {
        let mut trie = FactTrie::new();
        trie.insert("thủ đô việt nam", "thu_do_viet_nam");
        trie.insert("hà nội", "thu_do_viet_nam");
        trie.insert("ngôn ngữ lập trình", "lang_rust");

        // Match substring in conversational text
        let results = trie.search("Bạn có biết thủ đô Việt Nam ở đâu không?");
        assert_eq!(results, vec!["thu_do_viet_nam"]);

        let results_lang = trie.search("Tôi đang học ngôn ngữ lập trình mới");
        assert_eq!(results_lang, vec!["lang_rust"]);

        // No match
        let no_match = trie.search("Thời tiết hôm nay thế nào?");
        assert!(no_match.is_empty());
    }

    #[test]
    fn test_fact_trie_prefix_traversal() {
        let mut trie = FactTrie::new();
        trie.insert("user_preference_theme", "theme_pref");
        trie.insert("user_preference_font", "font_pref");
        trie.insert("system_status", "sys_stat");

        let mut prefs = trie.search_prefix("user_preference_");
        prefs.sort();
        assert_eq!(prefs, vec!["font_pref", "theme_pref"]);

        let all = trie.search_prefix("");
        assert_eq!(all.len(), 3);
    }

    #[test]
    #[allow(deprecated)]
    fn test_active_recall_manager_trie_integration() {
        let mut arm = ActiveRecallManager::new();
        arm.insert_fact("món ăn yêu thích", "favorite_food");

        // Unintercepted turn when no match
        assert!(arm.try_intercept_turn("Xin chào LIVA", "sess_1").is_none());

        // Intercepted turn when matching fact
        let intercepted = arm.try_intercept_turn("Món ăn yêu thích của mình là gì?", "sess_1");
        assert!(intercepted.is_some());
        assert!(intercepted.unwrap().contains("favorite_food"));
    }

    #[test]
    #[allow(deprecated)]
    fn test_active_recall_manager_custom_challenge_and_answers() {
        let mut arm = ActiveRecallManager::new();
        arm.register_challenge(
            "phở",
            "fav_food",
            Some("Món ăn yêu thích của bạn là gì?".to_string()),
            "Phở bò",
        );

        // Turn 1: keyword triggers question challenge
        let q = arm.try_intercept_turn("Trưa nay mình đi ăn phở nhé", "sess_food");
        assert_eq!(q.as_deref(), Some("Món ăn yêu thích của bạn là gì?"));

        // Turn 2: User responds correctly
        let correct_rep = arm.try_intercept_turn("Mình rất thích phở bò", "sess_food");
        assert_eq!(
            correct_rep.as_deref(),
            Some("Chính xác! Đáp án là: Phở bò.")
        );

        // Turn 3: Challenge resolved, no trigger words
        assert!(
            arm.try_intercept_turn("Thời tiết hôm nay đẹp nhỉ", "sess_food")
                .is_none()
        );

        // Turn 4: Trigger again
        let q2 = arm.try_intercept_turn("Phở quán này ngon ghê", "sess_food");
        assert_eq!(q2.as_deref(), Some("Món ăn yêu thích của bạn là gì?"));

        // Turn 5: User responds incorrectly
        let incorrect_rep = arm.try_intercept_turn("Chắc là bún đậu mắm tôm", "sess_food");
        assert_eq!(
            incorrect_rep.as_deref(),
            Some("Chưa chính xác. Đáp án đúng là: Phở bò.")
        );
    }

    #[test]
    #[allow(deprecated)]
    fn test_active_recall_manager_empty_answer_never_triggers_false_positive() {
        let arm = ActiveRecallManager::new();
        // Manually inject a malformed pending challenge with empty answer
        {
            let mut pending = arm.pending_challenges.lock().unwrap();
            pending.insert(
                "sess_empty".to_string(),
                PendingRecall {
                    fact_key: "dummy".to_string(),
                    expected_answer: String::new(),
                    asked_at_ts: 0,
                },
            );
        }

        // Crucial test: turn should return None and NOT match with empty string
        let reply = arm.try_intercept_turn("Bất kỳ câu nói nào", "sess_empty");
        assert!(reply.is_none(), "Empty expected answer must never match");
    }

    #[test]
    fn test_process_transactional_batch_isolates_failing_command() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        conn.execute_batch("CREATE TABLE test_ledger (id INTEGER PRIMARY KEY, note TEXT);")
            .expect("create table");

        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        let (tx3, rx3) = oneshot::channel();

        let cmd1 = DbWriteCommand::Execute {
            op: Box::new(|c| {
                c.execute(
                    "INSERT INTO test_ledger (id, note) VALUES (1, 'entry 1')",
                    [],
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
            }),
            result_tx: Some(tx1),
        };

        let cmd2 = DbWriteCommand::Execute {
            op: Box::new(|_| Err("simulated constraint violation".to_string())),
            result_tx: Some(tx2),
        };

        let cmd3 = DbWriteCommand::Execute {
            op: Box::new(|c| {
                c.execute(
                    "INSERT INTO test_ledger (id, note) VALUES (3, 'entry 3')",
                    [],
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
            }),
            result_tx: Some(tx3),
        };

        process_transactional_batch(&conn, vec![cmd1, cmd2, cmd3]);

        // 1. Valid command before the failure keeps its write and gets Ok
        assert_eq!(rx1.blocking_recv().expect("rx1 not dropped"), Ok(()));

        // 2. Failing command receives its direct error
        let res2 = rx2.blocking_recv().expect("rx2 should not be dropped");
        assert_eq!(res2.unwrap_err(), "simulated constraint violation");

        // 3. Valid command after the failure is unaffected
        assert_eq!(rx3.blocking_recv().expect("rx3 not dropped"), Ok(()));

        // 4. Only the failing command was rolled back (SAVEPOINT isolation)
        let ids: Vec<i64> = conn
            .prepare("SELECT id FROM test_ledger ORDER BY id")
            .expect("prepare")
            .query_map([], |r| r.get(0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert_eq!(ids, vec![1, 3]);
        assert!(
            conn.is_autocommit(),
            "connection must be left in autocommit"
        );
    }

    #[test]
    fn test_storage_error_strongly_typed_conversions() {
        let err_str = StorageError::from("actor timeout");
        assert!(matches!(err_str, StorageError::Actor(ref s) if s == "actor timeout"));
        assert_eq!(
            format!("{err_str}"),
            "Actor communication error: actor timeout"
        );

        let err_from_str: StorageError = "channel failed".into();
        assert!(matches!(err_from_str, StorageError::Actor(ref s) if s == "channel failed"));
    }

    #[test]
    fn test_process_transactional_batch_append_session_event_without_hotpath_ddl() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        // Pre-create schema as done during pool initialization
        conn.execute_batch(
            "CREATE TABLE session_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                event_seq INTEGER NOT NULL,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX idx_session_events_lookup ON session_events(session_id, event_seq);",
        )
        .expect("create table");

        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();

        let cmd1 = DbWriteCommand::AppendSessionEvent {
            session_id: "test-sess-1".to_string(),
            event_seq: 1,
            event_type: "PromptInjected".to_string(),
            payload: "{}".to_string(),
            responder: Some(tx1),
        };
        let cmd2 = DbWriteCommand::AppendSessionEvent {
            session_id: "test-sess-1".to_string(),
            event_seq: 2,
            event_type: "ContentChunk".to_string(),
            payload: "{}".to_string(),
            responder: Some(tx2),
        };

        process_transactional_batch(&conn, vec![cmd1, cmd2]);

        let row_id_1 = rx1
            .blocking_recv()
            .expect("rx1 received")
            .expect("cmd1 success");
        let row_id_2 = rx2
            .blocking_recv()
            .expect("rx2 received")
            .expect("cmd2 success");

        assert_eq!(row_id_1, 1);
        assert_eq!(row_id_2, 2);

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn test_process_transactional_batch_append_session_event_fails_gracefully_when_table_missing() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        // Do NOT create table
        let (tx, rx) = oneshot::channel();
        let cmd = DbWriteCommand::AppendSessionEvent {
            session_id: "test-sess-missing".to_string(),
            event_seq: 1,
            event_type: "PromptInjected".to_string(),
            payload: "{}".to_string(),
            responder: Some(tx),
        };

        process_transactional_batch(&conn, vec![cmd]);

        let res = rx.blocking_recv().expect("rx received");
        assert!(res.is_err(), "Must return error when table does not exist");
        match res.unwrap_err() {
            StorageError::Db(err) => {
                assert!(err.to_string().contains("no such table"));
            }
            other => panic!("Expected StorageError::Db, got {other:?}"),
        }
    }

    #[test]
    fn ld05_09_append_session_event_rejects_event_seq_overflow() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        conn.execute_batch(
            "CREATE TABLE session_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                event_seq INTEGER NOT NULL,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );",
        )
        .expect("create table");

        let (tx_max_ok, rx_max_ok) = oneshot::channel();
        let (tx_over_one, rx_over_one) = oneshot::channel();
        let (tx_u64_max, rx_u64_max) = oneshot::channel();
        let (tx_sibling_ok, rx_sibling_ok) = oneshot::channel();

        let cmds = vec![
            DbWriteCommand::AppendSessionEvent {
                session_id: "sess-ovf".to_string(),
                event_seq: i64::MAX as u64,
                event_type: "BoundaryOk".to_string(),
                payload: "{}".to_string(),
                responder: Some(tx_max_ok),
            },
            DbWriteCommand::AppendSessionEvent {
                session_id: "sess-ovf".to_string(),
                event_seq: (i64::MAX as u64) + 1,
                event_type: "OverflowMin".to_string(),
                payload: "{}".to_string(),
                responder: Some(tx_over_one),
            },
            DbWriteCommand::AppendSessionEvent {
                session_id: "sess-ovf".to_string(),
                event_seq: u64::MAX,
                event_type: "OverflowMax".to_string(),
                payload: "{}".to_string(),
                responder: Some(tx_u64_max),
            },
            DbWriteCommand::AppendSessionEvent {
                session_id: "sess-ovf".to_string(),
                event_seq: 42,
                event_type: "SiblingOk".to_string(),
                payload: "{}".to_string(),
                responder: Some(tx_sibling_ok),
            },
        ];

        assert!(process_transactional_batch(&conn, cmds));

        assert!(rx_max_ok.blocking_recv().expect("rx_max_ok").is_ok());
        match rx_over_one.blocking_recv().expect("rx_over_one") {
            Err(StorageError::Actor(msg)) => assert!(
                msg.contains("exceeds SQLite i64::MAX"),
                "unexpected msg: {msg}"
            ),
            other => panic!("expected StorageError::Actor for i64::MAX + 1, got {other:?}"),
        }
        match rx_u64_max.blocking_recv().expect("rx_u64_max") {
            Err(StorageError::Actor(msg)) => assert!(
                msg.contains("exceeds SQLite i64::MAX"),
                "unexpected msg: {msg}"
            ),
            other => panic!("expected StorageError::Actor for u64::MAX, got {other:?}"),
        }
        assert!(
            rx_sibling_ok
                .blocking_recv()
                .expect("rx_sibling_ok")
                .is_ok()
        );

        let seqs: Vec<i64> = conn
            .prepare("SELECT event_seq FROM session_events ORDER BY id")
            .expect("prepare")
            .query_map([], |r| r.get(0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert_eq!(seqs, vec![i64::MAX, 42]);
    }

    #[test]
    fn ld05_10_fact_trie_search_prefix_unicode_consistent_with_insert() {
        let mut trie = FactTrie::new();
        trie.insert("\u{01C5}a", "titlecase_dz");
        assert_eq!(
            trie.search_prefix("\u{01C5}"),
            vec!["titlecase_dz".to_string()],
            "titlecase prefix must match lowercase trie key inserted via str::to_lowercase"
        );
        assert_eq!(
            trie.search_prefix("\u{01C6}"),
            vec!["titlecase_dz".to_string()]
        );

        trie.insert("\u{038C}\u{03A3}", "greek_final_sigma");
        assert_eq!(
            trie.search_prefix("\u{038C}\u{03A3}"),
            vec!["greek_final_sigma".to_string()],
            "Greek final sigma prefix must match str::to_lowercase normalization"
        );
    }

    #[test]
    fn ld05_10_trie_node_collect_all_fact_keys_respects_is_end_of_word_on_leaf() {
        let leaf = TrieNode {
            children: Vec::new(),
            is_end_of_word: false,
            fact_keys: vec!["stale_leaf_key".to_string()],
        };
        let mut out = Vec::new();
        leaf.collect_all_fact_keys(&mut out);
        assert!(
            out.is_empty(),
            "leaf node with is_end_of_word=false must not emit fact_keys"
        );
    }

    #[test]
    #[allow(deprecated)]
    fn ld05_11_pending_recall_expires_after_ttl_and_bounds_capacity() {
        let mut arm = ActiveRecallManager::new();
        arm.register_challenge("thủ đô", "capital", Some("Thủ đô?".into()), "Hà Nội");
        arm.pending_challenges.lock().unwrap().insert(
            "sess_expired".to_string(),
            PendingRecall {
                fact_key: "capital".to_string(),
                expected_answer: "Hà Nội".to_string(),
                asked_at_ts: 1,
            },
        );
        assert!(
            arm.try_intercept_turn("Hà Nội", "sess_expired").is_none(),
            "expired pending recall must be pruned instead of grading stale sessions"
        );
        assert!(arm.pending_challenges.lock().unwrap().is_empty());

        for i in 0..300usize {
            let sid = format!("sess_{i:04}");
            assert!(arm.try_intercept_turn("hỏi về thủ đô", &sid).is_some());
        }
        let len = arm.pending_challenges.lock().unwrap().len();
        assert!(
            len <= 256,
            "pending_challenges leaked beyond cap: {len} > 256"
        );
    }

    #[test]
    #[allow(deprecated)]
    fn ld05_11_grading_rejects_partial_substrings_and_scattered_words() {
        let mut arm = ActiveRecallManager::new();
        arm.register_challenge("quả", "fruit", Some("Gì?".into()), "an");
        arm.register_challenge("thủ đô", "capital", Some("Thủ đô?".into()), "Hà Nội");

        assert!(arm.try_intercept_turn("quả này", "s1").is_some());
        let r1 = arm.try_intercept_turn("banana", "s1").expect("reply");
        assert!(
            !r1.starts_with("Chính xác!"),
            "substring 'an' inside 'banana' must not grade correct: {r1}"
        );

        assert!(arm.try_intercept_turn("hỏi thủ đô", "s2").is_some());
        let r2 = arm
            .try_intercept_turn("Nội dung bài viết ở Hà Lan", "s2")
            .expect("reply");
        assert!(
            !r2.starts_with("Chính xác!"),
            "scattered words 'Hà' and 'Nội' must not grade correct: {r2}"
        );

        assert!(arm.try_intercept_turn("hỏi thủ đô", "s3").is_some());
        let r3 = arm
            .try_intercept_turn("Chắc chắn là Hà Nội nhé!", "s3")
            .expect("reply");
        assert!(
            r3.starts_with("Chính xác!"),
            "contiguous phrase 'Hà Nội' must grade correct: {r3}"
        );
    }
}
