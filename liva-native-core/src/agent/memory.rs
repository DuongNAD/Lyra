use super::state::AgentState;
use crate::crypto::{EncryptionEngine, FactRead};
use crate::db::DatabasePool;
use std::sync::Arc;

const SAVE_ATTEMPTS: usize = 5;

pub struct SqliteCheckpointer {
    db: Arc<DatabasePool>,
    crypto: EncryptionEngine,
}

impl SqliteCheckpointer {
    pub fn new(db: Arc<DatabasePool>, crypto: EncryptionEngine) -> Self {
        Self { db, crypto }
    }

    pub async fn save_checkpoint(&self, thread_id: &str, state: &AgentState) -> Result<(), String> {
        let state_json = serde_json::to_string(state).map_err(|e| e.to_string())?;
        let encrypted = self.crypto.encrypt(&state_json)?;
        // DB trong bộ nhớ dùng `cache=shared`: chỗ khác đang đọc đúng bảng này thì lệnh ghi báo
        // "table is locked" ngay, `busy_timeout` không áp dụng. Lượt đọc rất ngắn nên thử lại.
        // "database is locked" (SQLITE_BUSY) thì đã chờ hết `busy_timeout`: trả lỗi luôn. Actor ghi
        // chỉ trả chuỗi nên phân biệt bằng thông điệp, không có mã lỗi mở rộng.
        for _ in 1..SAVE_ATTEMPTS {
            match self
                .db
                .writer_actor
                .save_agent_checkpoint(thread_id.to_string(), encrypted.clone())
                .await
            {
                Err(e) if e.contains("table is locked") => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                done => return done,
            }
        }
        self.db
            .writer_actor
            .save_agent_checkpoint(thread_id.to_string(), encrypted)
            .await
    }

    pub async fn load_checkpoint(&self, thread_id: &str) -> Result<Option<AgentState>, String> {
        let pool = self.db.clone();
        let crypto = self.crypto.clone();
        let tid = thread_id.to_string();

        tokio::task::spawn_blocking(move || {
            let conn = pool.readers.get().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare("SELECT state_json FROM agent_checkpoints WHERE thread_id = ?1")
                .map_err(|e| e.to_string())?;

            let mut rows = stmt
                .query(rusqlite::params![tid])
                .map_err(|e| e.to_string())?;

            if let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let stored: String = row.get(0).map_err(|e| e.to_string())?;
                let state_json = match crypto.read_fact(&stored) {
                    FactRead::Ok(plain) => plain,
                    FactRead::Locked { reason } => {
                        return Err(format!(
                            "checkpoint bị khóa ({reason}); cần đúng LIVA_ENCRYPTION_KEY"
                        ));
                    }
                };
                let state: AgentState =
                    serde_json::from_str(&state_json).map_err(|e| e.to_string())?;
                Ok(Some(state))
            } else {
                Ok(None)
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::EncryptionEngine;
    use crate::db::DatabasePool;
    use serde_json::json;

    fn pool() -> Arc<DatabasePool> {
        Arc::new(DatabasePool::new_in_memory().expect("dựng DB in-memory"))
    }

    fn crypto() -> EncryptionEngine {
        EncryptionEngine::new("checkpoint-tests-key-32-bytes-long")
    }

    fn state(node: &str, user_msg: &str) -> AgentState {
        let mut st = AgentState {
            messages: vec![
                json!({"role": "system", "content": "persona"}),
                json!({"role": "user", "content": user_msg}),
            ],
            current_node: node.to_string(),
            context: Default::default(),
        };
        st.context.insert("mood".to_string(), json!("vui"));
        st
    }

    /// Có chỗ đang đọc dở bảng checkpoint thì lượt lưu chờ rồi thử lại, không mất dữ liệu.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn luu_checkpoint_thu_lai_khi_bang_dang_bi_doc() {
        let db = pool();
        let cp = SqliteCheckpointer::new(Arc::clone(&db), crypto());
        cp.save_checkpoint("conv-khoa", &state("router", "một"))
            .await
            .unwrap();

        let (reading_tx, reading_rx) = tokio::sync::oneshot::channel();
        let reader = std::thread::spawn(move || {
            let conn = db.readers.get().unwrap();
            let mut stmt = conn
                .prepare("SELECT state_json FROM agent_checkpoints")
                .unwrap();
            let mut rows = stmt.query([]).unwrap();
            rows.next().unwrap().expect("có một dòng");
            reading_tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(30));
        });
        reading_rx.await.unwrap();

        cp.save_checkpoint("conv-khoa", &state("router", "hai"))
            .await
            .expect("lượt đọc xong thì phải lưu được");
        reader.join().unwrap();
        let saved = cp.load_checkpoint("conv-khoa").await.unwrap().unwrap();
        assert_eq!(saved.messages[1]["content"], "hai");
    }

    /// "database is locked" (SQLITE_BUSY) đã chờ hết `busy_timeout` rồi: trả lỗi ngay, không thử lại.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn luu_checkpoint_khong_thu_lai_khi_db_bi_khoa() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("khoa.db");
        let db = Arc::new(DatabasePool::new(&path).expect("dựng DB trên đĩa"));
        db.writer_actor
            .execute(|conn| {
                conn.busy_timeout(std::time::Duration::from_secs(1))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        let other = rusqlite::Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();

        let cp = SqliteCheckpointer::new(db, crypto());
        let started = std::time::Instant::now();
        let err = cp
            .save_checkpoint("conv-ban", &state("router", "một"))
            .await
            .expect_err("kết nối khác đang giữ khoá ghi");
        assert!(err.contains("database is locked"), "{err}");
        // Một lượt chờ khoảng 1 giây; thử lại 5 lượt thì hơn 5 giây.
        assert!(started.elapsed().as_secs() < 3, "{:?}", started.elapsed());
    }

    /// Hợp đồng nền của trí nhớ đa lượt: ghi rồi đọc lại **cùng** `thread_id`
    /// phải khôi phục nguyên trạng AgentState.
    #[tokio::test]
    async fn checkpoint_round_trip_cung_thread_id() {
        let cp = SqliteCheckpointer::new(pool(), crypto());
        let st = state("router", "chào LIVA");

        cp.save_checkpoint("conv-abc", &st).await.unwrap();
        let loaded = cp
            .load_checkpoint("conv-abc")
            .await
            .unwrap()
            .expect("cùng thread_id phải đọc lại được");

        assert_eq!(loaded.messages, st.messages, "messages phải khôi phục đúng");
        assert_eq!(loaded.current_node, "router");
        assert_eq!(
            loaded.context.get("mood"),
            Some(&json!("vui")),
            "context phải giữ"
        );
    }

    /// KHOÁ HỒI QUY cho bug 2.1: đây là chính lý do KHÔNG được dùng `session_id`
    /// (tăng mỗi lượt VAD) làm khoá checkpoint. Ghi dưới một khoá, đọc bằng khoá
    /// KHÁC (mô phỏng session_id 1,2,3… mỗi câu nói) → luôn `None` → trợ lý mất
    /// sạch trí nhớ đa lượt. `conversation_id` ổn định theo kết nối tránh đúng ca này.
    #[tokio::test]
    async fn thread_id_khac_tra_none_dung_bug_2_1() {
        let cp = SqliteCheckpointer::new(pool(), crypto());
        cp.save_checkpoint("conversation-cố-định", &state("llm", "câu 1"))
            .await
            .unwrap();

        // session_id đổi mỗi câu → mỗi lần là một khoá khác → không thấy gì.
        for sid in ["1", "2", "3"] {
            assert!(
                cp.load_checkpoint(sid).await.unwrap().is_none(),
                "khoá đổi mỗi lượt (session_id={sid}) PHẢI trượt checkpoint — đây là bug 2.1"
            );
        }
        // Còn khoá ổn định thì vẫn đọc lại được.
        assert!(
            cp.load_checkpoint("conversation-cố-định")
                .await
                .unwrap()
                .is_some()
        );
    }

    /// Ghi lại cùng `thread_id` phải ĐÈ (INSERT OR REPLACE), không nhân bản dòng.
    #[tokio::test]
    async fn save_cung_thread_id_ghi_de() {
        let cp = SqliteCheckpointer::new(pool(), crypto());
        cp.save_checkpoint("t1", &state("router", "cũ"))
            .await
            .unwrap();
        cp.save_checkpoint("t1", &state("llm", "mới"))
            .await
            .unwrap();

        let loaded = cp.load_checkpoint("t1").await.unwrap().unwrap();
        assert_eq!(loaded.current_node, "llm", "bản ghi sau phải đè bản trước");
        assert_eq!(loaded.messages[1]["content"], "mới");
    }

    /// Đọc khi chưa từng ghi → `None`, không lỗi.
    #[tokio::test]
    async fn load_khi_chua_co_gi_tra_none() {
        let cp = SqliteCheckpointer::new(pool(), crypto());
        assert!(cp.load_checkpoint("chưa-tồn-tại").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn checkpoint_khong_luu_plaintext_nhung_van_round_trip() {
        let db = pool();
        let crypto = EncryptionEngine::new("checkpoint-key-32-bytes-long-enough");
        let cp = SqliteCheckpointer::new(db.clone(), crypto);
        let canary = "LIVA-CHECKPOINT-CANARY-7391";
        let expected = state("llm", canary);

        cp.save_checkpoint("encrypted-thread", &expected)
            .await
            .unwrap();

        let raw: String = db
            .readers
            .get()
            .unwrap()
            .query_row(
                "SELECT state_json FROM agent_checkpoints WHERE thread_id = ?1",
                ["encrypted-thread"],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !raw.contains(canary),
            "raw agent_checkpoints.state_json không được chứa transcript plaintext"
        );
        assert!(
            raw.starts_with("v2:"),
            "checkpoint mới phải dùng ciphertext v2"
        );

        let loaded = cp
            .load_checkpoint("encrypted-thread")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.messages, expected.messages);
        assert_eq!(loaded.current_node, expected.current_node);
        assert_eq!(loaded.context, expected.context);
    }
}
