//! Per-command SAVEPOINT isolation inside a micro-batch transaction.
//!
//! One failing command must not discard the valid writes of unrelated callers
//! batched with it, and no caller may be told `Ok` for a write that was rolled
//! back.

use liva_storage::pragmas::configure_connection;
use liva_storage::{DbWriteCommand, StorageError, run_db_actor};
use r2d2::Pool;
use r2d2_sqlite::SqliteConnectionManager;
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

fn temp_pool(prefix: &str, fk: bool) -> (Pool<SqliteConnectionManager>, PathBuf) {
    let mut path = std::env::temp_dir();
    path.push(format!(
        "liva_sp_{}_{}_{}.db",
        prefix,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let manager = SqliteConnectionManager::file(&path).with_init(move |c| {
        if fk {
            c.execute_batch("PRAGMA foreign_keys=ON;")?;
        }
        Ok(())
    });
    let pool = Pool::builder().max_size(4).build(manager).expect("pool");
    configure_connection(&pool.get().expect("conn"), false).expect("pragmas");
    (pool, path)
}

type Rx = oneshot::Receiver<Result<(), String>>;

fn insert_cmd(id: i64, fail: bool) -> (DbWriteCommand, Rx) {
    let (tx, rx) = oneshot::channel();
    let cmd = DbWriteCommand::Execute {
        op: Box::new(move |conn| {
            // A failing command first writes a row, then errors: its partial
            // write must vanish with it.
            conn.execute("INSERT INTO t (id) VALUES (?1)", [id])
                .map_err(|e| e.to_string())?;
            if fail {
                Err(format!("boom_{id}"))
            } else {
                Ok(())
            }
        }),
        result_tx: Some(tx),
    };
    (cmd, rx)
}

fn ids(pool: &Pool<SqliteConnectionManager>) -> Vec<i64> {
    let conn = pool.get().unwrap();
    let mut st = conn.prepare("SELECT id FROM t ORDER BY id").unwrap();
    st.query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect()
}

async fn run_batch(pool: &Pool<SqliteConnectionManager>, cmds: Vec<DbWriteCommand>) {
    let n = cmds.len();
    let (tx, rx) = mpsc::channel(n + 4);
    for c in cmds {
        tx.send(c).await.unwrap();
    }
    drop(tx);
    run_db_actor(pool.clone(), rx, n, Duration::from_millis(50)).await;
}

#[tokio::test]
async fn failing_command_does_not_discard_other_callers_writes() {
    let (pool, path) = temp_pool("isolate", false);
    pool.get()
        .unwrap()
        .execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY);")
        .unwrap();

    let (a, ra) = insert_cmd(1, false);
    let (b, rb) = insert_cmd(2, true);
    let (c, rc) = insert_cmd(3, false);
    run_batch(&pool, vec![a, b, c]).await;

    assert_eq!(ra.await.unwrap(), Ok(()), "A is valid and must be Ok");
    assert_eq!(rb.await.unwrap(), Err("boom_2".to_string()));
    assert_eq!(rc.await.unwrap(), Ok(()), "C is valid and must be Ok");
    assert_eq!(
        ids(&pool),
        vec![1, 3],
        "A and C persisted, B (even its partial write) gone"
    );
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn sql_constraint_failure_is_isolated_and_no_false_ok() {
    let (pool, path) = temp_pool("constraint", false);
    pool.get()
        .unwrap()
        .execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY);")
        .unwrap();

    // B violates the PRIMARY KEY set by A; C is independent.
    let (a, ra) = insert_cmd(1, false);
    let (b, rb) = insert_cmd(1, false);
    let (c, rc) = insert_cmd(2, false);
    run_batch(&pool, vec![a, b, c]).await;

    assert_eq!(ra.await.unwrap(), Ok(()));
    assert!(rb.await.unwrap().is_err(), "duplicate must be Err");
    assert_eq!(rc.await.unwrap(), Ok(()));
    assert_eq!(ids(&pool), vec![1, 2]);
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn failing_session_event_is_isolated() {
    let (pool, path) = temp_pool("event", false);
    pool.get()
        .unwrap()
        .execute_batch(
            "CREATE TABLE session_events (id INTEGER PRIMARY KEY AUTOINCREMENT, \
             session_id TEXT NOT NULL, event_seq INTEGER NOT NULL, event_type TEXT NOT NULL, \
             payload TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, event_seq));",
        )
        .unwrap();

    let mut rxs = Vec::new();
    let mut cmds = Vec::new();
    for seq in [1_u64, 1, 2] {
        let (tx, rx) = oneshot::channel();
        rxs.push(rx);
        cmds.push(DbWriteCommand::AppendSessionEvent {
            session_id: "s".into(),
            event_seq: seq,
            event_type: "e".into(),
            payload: "p".into(),
            responder: Some(tx),
        });
    }
    run_batch(&pool, cmds).await;

    let mut it = rxs.into_iter();
    assert!(it.next().unwrap().await.unwrap().is_ok());
    assert!(matches!(
        it.next().unwrap().await.unwrap(),
        Err(StorageError::Db(_))
    ));
    assert!(it.next().unwrap().await.unwrap().is_ok());
    let n: i64 = pool
        .get()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM session_events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 2);
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn commit_failure_reports_err_to_every_caller_and_actor_recovers() {
    let (pool, path) = temp_pool("commitfail", true);
    pool.get()
        .unwrap()
        .execute_batch(
            "CREATE TABLE p (id INTEGER PRIMARY KEY);\n\
             CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id) \
             DEFERRABLE INITIALLY DEFERRED);\n\
             CREATE TABLE t (id INTEGER PRIMARY KEY);",
        )
        .unwrap();

    // Op 1 is fine on its own, op 2 leaves a dangling deferred FK: COMMIT fails.
    let (a, ra) = insert_cmd(1, false);
    let (tx, rb) = oneshot::channel();
    let dangling = DbWriteCommand::Execute {
        op: Box::new(|conn| {
            conn.execute("INSERT INTO c (id, pid) VALUES (1, 999)", [])
                .map(|_| ())
                .map_err(|e| e.to_string())
        }),
        result_tx: Some(tx),
    };
    let (fl_tx, rf) = oneshot::channel();
    let flush = DbWriteCommand::Flush {
        result_tx: Some(fl_tx),
    };

    // Same actor, two consecutive batches: the second must work after the failure.
    let (tx_ch, rx_ch) = mpsc::channel(8);
    for c in [a, dangling, flush] {
        tx_ch.send(c).await.unwrap();
    }
    let actor = tokio::spawn(run_db_actor(
        pool.clone(),
        rx_ch,
        3,
        Duration::from_millis(50),
    ));

    assert!(
        ra.await.unwrap().is_err(),
        "A was rolled back by COMMIT failure"
    );
    assert!(rb.await.unwrap().is_err());
    assert!(rf.await.unwrap().is_err(), "flush must not claim success");
    assert!(ids(&pool).is_empty(), "nothing persisted");

    let (d, rd) = insert_cmd(7, false);
    tx_ch.send(d).await.unwrap();
    assert_eq!(
        rd.await.unwrap(),
        Ok(()),
        "actor usable after COMMIT failure"
    );
    assert_eq!(ids(&pool), vec![7]);
    drop(tx_ch);
    let _ = actor.await;
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn op_that_breaks_the_transaction_never_yields_false_ok_and_actor_recovers() {
    let (pool, path) = temp_pool("rogue", false);
    pool.get()
        .unwrap()
        .execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY);")
        .unwrap();

    let (a, ra) = insert_cmd(1, false);
    let (tx, rr) = oneshot::channel();
    let rogue = DbWriteCommand::Execute {
        op: Box::new(|conn| conn.execute_batch("ROLLBACK;").map_err(|e| e.to_string())),
        result_tx: Some(tx),
    };
    let (c, rc) = insert_cmd(3, false);

    let (tx_ch, rx_ch) = mpsc::channel(8);
    for x in [a, rogue, c] {
        tx_ch.send(x).await.unwrap();
    }
    let actor = tokio::spawn(run_db_actor(
        pool.clone(),
        rx_ch,
        3,
        Duration::from_millis(50),
    ));

    let (ok_a, ok_r, ok_c) = (ra.await.unwrap(), rr.await.unwrap(), rc.await.unwrap());
    let persisted = ids(&pool);
    // Whatever was reported Ok must really be on disk.
    if ok_a.is_ok() {
        assert!(persisted.contains(&1), "A reported Ok but not persisted");
    }
    if ok_c.is_ok() {
        assert!(persisted.contains(&3), "C reported Ok but not persisted");
    }
    assert!(
        ok_a.is_err() || ok_r.is_err() || ok_c.is_err() || persisted == vec![1, 3],
        "inconsistent outcome"
    );

    let (d, rd) = insert_cmd(9, false);
    tx_ch.send(d).await.unwrap();
    assert_eq!(rd.await.unwrap(), Ok(()), "actor usable afterwards");
    assert!(ids(&pool).contains(&9));
    drop(tx_ch);
    let _ = actor.await;
    let _ = std::fs::remove_file(path);
}
