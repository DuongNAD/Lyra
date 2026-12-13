//! K118 (`N77-XOA-MOT-KY-UC`, an ninh 2/2):
//! Xác minh lệnh IPC `delete_memory_fact` xoá đồng bộ trên mọi tầng lưu trữ
//! (`facts`, `facts_fts`, `fact_evidence`, `facts_history`, `facts_locked_backup`,
//! `memory_conflict_queue`, `vectors_meta`, `vec_idx`, `vectors_fts`, `l3_edges`,
//! nút `l3_nodes` mồ côi, dựng lại CSR RAM, tombstone `evidence_log`), giữ chặt
//! fail-closed khi `locked`, cô lập đa chủ thể `owner_domain`, và chống LIKE wildcard.

use liva_native_core::cognitive::{CognitiveFact, MemoryProvenance};
use liva_native_core::crypto::EncryptionEngine;
use liva_native_core::db::bitemporal::{
    BitemporalFact, FactOrigin, FactSensitivity, ingest_evidence_encrypted,
    insert_active_fact_with_options,
};
use liva_native_core::db::{self, MEMORY_VECTOR_DIM};
use liva_native_core::{AppState, CommandPrincipal, handle_command_as, stt, tts};
use rusqlite::params;
use serde_json::{Value, json};
use std::sync::Arc;

fn make_test_state(crypto_key: &str) -> Arc<AppState> {
    let db = db::DatabasePool::new_in_memory().expect("in-memory database");
    let stt_manager = stt::SttManager::new("non-existent-model");
    let mock_capturer = Arc::new(liva_native_core::vision::capture::MockScreenCapturer::new(
        64,
        64,
        liva_native_core::vision::capture::PixelFormat::Rgba,
    ));

    Arc::new(AppState {
        db,
        crypto: EncryptionEngine::new(crypto_key),
        stt: tokio::sync::Mutex::new(stt_manager),
        tts: tokio::sync::Mutex::new(None),
        tts_player: tts::audio::TtsAudioPlayer::new(None),
        llm: AppState::mock_llm(),
        vad: tokio::sync::Mutex::new(None),
        denoiser: tokio::sync::Mutex::new(None),
        turn_shadow: tokio::sync::Mutex::new(None),
        aec: tokio::sync::Mutex::new(None),
        mcp_server: Arc::new(liva_native_core::mcp::server::NativeMcpServer::new(
            "test_vault",
        )),
        embedder: liva_native_core::AppState::empty_embedder(),
        vision: tokio::sync::Mutex::new(liva_native_core::vision::VisionManager::new(
            mock_capturer,
            liva_native_core::vision::VisionConfig::default(),
        )),
        active_recall: Arc::new(liva_native_core::active_recall::ActiveRecallManager::new()),
        cua: AppState::mock_cua(),
    })
}

async fn call_dashboard(
    state: &Arc<AppState>,
    command: &str,
    payload: Value,
) -> Result<Value, String> {
    handle_command_as(
        CommandPrincipal::TauriDashboard,
        Arc::clone(state),
        command,
        payload,
        None,
        None,
    )
    .await
}

#[tokio::test]
async fn k118_delete_memory_fact_cascades_l3_vectors_history_and_rebuilds_csr() {
    let state = make_test_state("k118-cascade-main-test-key-32bytes");
    let vec_stub = vec![0.05_f32; MEMORY_VECTOR_DIM];

    let (fact_id, ev_id) = {
        let conn = state.db.writer.get().expect("writer");

        let fact_v1 = CognitiveFact::new(
            "secret_project_codename",
            "Nam",
            "works_on",
            "Project LIVA",
            MemoryProvenance::new("conversation", 0.95).with_owner_domain("memory_owner:local"),
        )
        .with_category("project");
        db::upsert_cognitive_fact(&conn, &state.crypto, &fact_v1, true)
            .expect("upsert cognitive fact v1");

        let fact_v2 = CognitiveFact::new(
            "secret_project_codename",
            "Nam",
            "works_on",
            "Project Phoenix",
            MemoryProvenance::new("conversation", 0.95).with_owner_domain("memory_owner:local"),
        )
        .with_category("project");
        db::upsert_cognitive_fact(&conn, &state.crypto, &fact_v2, true)
            .expect("upsert cognitive fact v2 (tạo facts_history)");

        conn.execute(
            "UPDATE facts SET subject = 'Nam', predicate = 'works_on', object_value = 'Project Phoenix'
             WHERE key = 'secret_project_codename'",
            [],
        )
        .expect("set triple columns");

        let fid: String = conn
            .query_row(
                "SELECT fact_id FROM facts WHERE key = 'secret_project_codename'",
                [],
                |r| r.get(0),
            )
            .expect("get fact_id");

        conn.execute(
            "INSERT INTO facts_locked_backup (key, value, backed_up_at)
             VALUES ('secret_project_codename', 'old-backup', 1700000000)",
            [],
        )
        .expect("insert backup");

        conn.execute(
            "INSERT INTO memory_conflict_queue (conflict_id, fact_key, domain, existing_value, proposed_value, resolution_status, created_at_ms)
             VALUES ('conf_k118_1', 'secret_project_codename', 'memory_owner:local', 'Old', 'Project Phoenix', 'pending', 1700000000)",
            [],
        )
        .expect("insert conflict");

        let eid = ingest_evidence_encrypted(
            &conn,
            &state.crypto,
            "Nam đang làm Project Phoenix",
            "conversation_turn",
            Some("sess-k118"),
            Some("turn-k118"),
            "Owner",
            "tauri",
            "Trusted",
            1_700_000_000_000,
        )
        .expect("ingest evidence");
        conn.execute(
            "INSERT INTO fact_evidence (fact_id, evidence_id, confidence_weight, extracted_at)
             VALUES (?1, ?2, 1.0, 1700000000000)",
            params![&fid, &eid],
        )
        .expect("link evidence");

        db::upsert_vector(
            &conn,
            &state.crypto,
            "vec_fact_secret_project_codename",
            "fact",
            "Fact: secret_project_codename Project Phoenix",
            &vec_stub,
            Some("memory_owner:local"),
            Some("project"),
            None,
            None,
            None,
        )
        .expect("upsert fact vector");

        // Đồ thị L3: cạnh cần xoá (Nam -> works_on -> Project Phoenix) và
        // cạnh khác dùng chung nút 'Nam' (Nam -> lives_in -> Da Nang) phải còn nguyên.
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Nam', 'Person', '{}')",
            [],
        )
        .expect("node Nam");
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Project Phoenix', 'Project', '{}')",
            [],
        )
        .expect("node Phoenix");
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Da Nang', 'Place', '{}')",
            [],
        )
        .expect("node Da Nang");
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('Nam', 'Project Phoenix', 'works_on', 'vec_fact_secret_project_codename', 'memory_owner:local')",
            [],
        )
        .expect("edge Phoenix");
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('Nam', 'Da Nang', 'lives_in', 'vec_fact_other', 'memory_owner:local')",
            [],
        )
        .expect("edge Da Nang");
        db::csr_graph::mark_l3_graph_mutated(&conn);

        (fid, eid)
    };

    // Trước khi xoá: CSR là đồ thị vô hướng (2 chiều/cạnh SQLite) -> 2 hàng = 4 cạnh CSR.
    let graph_before = state.db.get_compiled_csr_graph();
    assert_eq!(graph_before.edge_count(), 4);
    assert!(
        !graph_before
            .find_seed_nodes("Project Phoenix", 3)
            .is_empty(),
        "CSR trước khi xoá phải chứa nút Project Phoenix"
    );

    // 1. Dry-run phải báo đủ số lượng cascade nhưng giữ nguyên 100% dữ liệu.
    let dry = call_dashboard(
        &state,
        "delete_memory_fact",
        json!({ "factId": fact_id, "dryRun": true }),
    )
    .await
    .expect("dryRun delete_memory_fact");
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["wouldDeleteFacts"], 1);
    assert_eq!(dry["wouldDeleteEvidenceLinks"], 1);
    assert_eq!(dry["wouldDeleteHistory"], 1);
    assert_eq!(dry["wouldDeleteBackups"], 1);
    assert_eq!(dry["wouldDeleteConflicts"], 1);
    assert_eq!(dry["wouldDeleteVectors"], 1);
    assert_eq!(dry["wouldDeleteVecIdx"], 1);
    assert_eq!(dry["wouldDeleteVectorsFts"], 1);
    assert_eq!(dry["wouldDeleteL3Edges"], 1);
    assert_eq!(dry["wouldDeleteL3Nodes"], 1);

    {
        let conn = state.db.readers.get().expect("reader");
        let edges_still: i64 = conn
            .query_row("SELECT COUNT(*) FROM l3_edges", [], |r| r.get(0))
            .unwrap();
        let vecs_still: i64 = conn
            .query_row("SELECT COUNT(*) FROM vectors_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(edges_still, 2, "dryRun không được xoá l3_edges");
        assert_eq!(vecs_still, 1, "dryRun không được xoá vectors_meta");
    }

    // 2. Xoá thật qua IPC `delete_memory_fact`.
    let res = call_dashboard(&state, "delete_memory_fact", json!({ "factId": fact_id }))
        .await
        .expect("delete_memory_fact thật");
    assert_eq!(res["success"], true);
    assert_eq!(res["deletedFacts"], 1);
    assert_eq!(res["deletedEvidenceLinks"], 1);
    assert_eq!(res["tombstonedEvidence"], 1);
    assert_eq!(res["deletedHistory"], 1);
    assert_eq!(res["deletedBackups"], 1);
    assert_eq!(res["deletedConflicts"], 1);
    assert_eq!(res["deletedVectors"], 1);
    assert_eq!(res["deletedVecIdx"], 1);
    assert_eq!(res["deletedVectorsFts"], 1);
    assert_eq!(res["deletedL3Edges"], 1);
    assert_eq!(res["deletedL3Nodes"], 1);

    // 3. Kiểm tra 0 hàng dư ở mọi tầng lưu trữ của ký ức bị xoá, giữ nguyên dữ liệu liên quan khác.
    {
        let conn = state.db.readers.get().expect("reader");
        let facts_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM facts WHERE fact_id = ?1",
                params![&fact_id],
                |r| r.get(0),
            )
            .unwrap();
        let history_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM facts_history WHERE key = 'secret_project_codename'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let backups_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM facts_locked_backup WHERE key = 'secret_project_codename'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let conflicts_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_conflict_queue WHERE fact_key = 'secret_project_codename'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let vec_meta_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM vectors_meta", [], |r| r.get(0))
            .unwrap();
        let vec_idx_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM vec_idx", [], |r| r.get(0))
            .unwrap();
        let vec_fts_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM vectors_fts", [], |r| r.get(0))
            .unwrap();
        let phoenix_edges: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM l3_edges WHERE target = 'Project Phoenix'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let surviving_edges: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM l3_edges WHERE target = 'Da Nang'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let phoenix_node: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM l3_nodes WHERE id = 'Project Phoenix'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let nam_node: i64 = conn
            .query_row("SELECT COUNT(*) FROM l3_nodes WHERE id = 'Nam'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let tomb_reason: Option<String> = conn
            .query_row(
                "SELECT tombstone_reason FROM evidence_log WHERE evidence_id = ?1",
                params![&ev_id],
                |r| r.get(0),
            )
            .unwrap();
        let audit_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM deletion_audit", [], |r| r.get(0))
            .unwrap();

        assert_eq!(facts_left, 0);
        assert_eq!(history_left, 0);
        assert_eq!(backups_left, 0);
        assert_eq!(conflicts_left, 0);
        assert_eq!(vec_meta_left, 0);
        assert_eq!(vec_idx_left, 0);
        assert_eq!(vec_fts_left, 0);
        assert_eq!(phoenix_edges, 0);
        assert_eq!(surviving_edges, 1, "cạnh L3 khác phải còn nguyên");
        assert_eq!(phoenix_node, 0, "nút L3 mồ côi phải bị xoá");
        assert_eq!(nam_node, 1, "nút L3 dùng chung phải còn nguyên");
        assert_eq!(tomb_reason.as_deref(), Some("user_deleted_fact"));
        assert!(audit_count >= 1);
    }

    // 4. Đồ thị CSR trên RAM phải tự dựng lại, không còn nút/cạnh đã xoá (còn 1 hàng = 2 cạnh CSR).
    let graph_after = state.db.get_compiled_csr_graph();
    assert_eq!(graph_after.edge_count(), 2);
    assert!(
        graph_after.find_seed_nodes("Project Phoenix", 3).is_empty(),
        "CSR RAM vẫn giữ nút đã xoá Project Phoenix"
    );
    assert!(
        !graph_after.find_seed_nodes("Da Nang", 3).is_empty(),
        "CSR RAM phải vẫn giữ nút Da Nang"
    );
}

#[tokio::test]
async fn k118_delete_memory_fact_isolates_other_owner_domains() {
    let state = make_test_state("k118-isolation-test-key-32-bytes!");
    let vec_stub = vec![0.08_f32; MEMORY_VECTOR_DIM];
    let other_domain = "memory_owner:telegram:42";

    {
        let conn = state.db.writer.get().expect("writer");

        let local_fact = CognitiveFact::new(
            "shared_secret_key",
            "Alice",
            "code",
            "Omega",
            MemoryProvenance::new("conversation", 0.9).with_owner_domain("memory_owner:local"),
        )
        .with_category("project");
        db::upsert_cognitive_fact(&conn, &state.crypto, &local_fact, true).unwrap();
        conn.execute(
            "UPDATE facts SET subject = 'Alice', predicate = 'code', object_value = 'Omega'
             WHERE key = 'shared_secret_key'",
            [],
        )
        .unwrap();

        // Chèn bản ghi cùng key/triple ở phạm vi Telegram khác.
        conn.execute(
            "INSERT INTO facts_history (history_id, key, domain, old_value, archived_at_ms, reason)
             VALUES ('hist_tg_42', 'shared_secret_key', ?1, 'Omega', 1700000000, 'tg')",
            params![other_domain],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memory_conflict_queue (conflict_id, fact_key, domain, existing_value, proposed_value, resolution_status, created_at_ms)
             VALUES ('conf_tg_42', 'shared_secret_key', ?1, 'A', 'Omega', 'pending', 1700000000)",
            params![other_domain],
        )
        .unwrap();

        // Vector của local và của telegram:42.
        db::upsert_vector(
            &conn,
            &state.crypto,
            "vec_fact_shared_secret_key",
            "fact",
            "Fact: shared_secret_key Omega",
            &vec_stub,
            Some("memory_owner:local"),
            Some("project"),
            None,
            None,
            None,
        )
        .unwrap();
        db::upsert_vector(
            &conn,
            &state.crypto,
            "vec_fact_tg_shared_secret_key",
            "fact",
            "Fact: shared_secret_key Omega",
            &vec_stub,
            Some(other_domain),
            Some("project"),
            None,
            None,
            None,
        )
        .unwrap();

        // L3 của cả local lẫn telegram:42 dùng chung nút Alice & Omega; cạnh của telegram:42
        // cố tình mang chính tên `shared_secret_key` để chứng minh cô lập `owner_domain` không xoá nhầm.
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Alice', 'Person', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Omega', 'Secret', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('shared_secret_key', 'Fact', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('Alice', 'Omega', 'code', 'vec_fact_shared_secret_key', 'memory_owner:local')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('shared_secret_key', 'Omega', 'tg_code', 'vec_fact_tg_shared_secret_key', ?1)",
            params![other_domain],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('Alice', 'shared_secret_key', 'tg_ref', 'vec_fact_tg_shared_secret_key', ?1)",
            params![other_domain],
        )
        .unwrap();
    }

    let res = call_dashboard(
        &state,
        "delete_memory_fact",
        json!({ "key": "shared_secret_key" }),
    )
    .await
    .expect("delete local fact");
    assert_eq!(res["deletedVectors"], 1);
    assert_eq!(res["deletedL3Edges"], 1);
    assert_eq!(
        res["deletedL3Nodes"], 0,
        "nút L3 đang gắn với cạnh của telegram:42 không được bị xoá"
    );

    let conn = state.db.readers.get().expect("reader");
    let tg_vecs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM vectors_meta WHERE domain = ?1",
            params![other_domain],
            |r| r.get(0),
        )
        .unwrap();
    let tg_edges: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM l3_edges WHERE owner_domain = ?1",
            params![other_domain],
            |r| r.get(0),
        )
        .unwrap();
    let tg_hist: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM facts_history WHERE domain = ?1",
            params![other_domain],
            |r| r.get(0),
        )
        .unwrap();
    let tg_conf: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memory_conflict_queue WHERE domain = ?1",
            params![other_domain],
            |r| r.get(0),
        )
        .unwrap();
    let local_vecs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM vectors_meta WHERE domain = 'memory_owner:local'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let local_edges: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM l3_edges WHERE owner_domain = 'memory_owner:local'",
            [],
            |r| r.get(0),
        )
        .unwrap();

    assert_eq!(local_vecs, 0);
    assert_eq!(local_edges, 0);
    assert_eq!(tg_vecs, 1, "vector của telegram:42 phải còn nguyên");
    assert_eq!(tg_edges, 2, "2 cạnh L3 của telegram:42 phải còn nguyên");
    assert_eq!(tg_hist, 1, "history của telegram:42 phải còn nguyên");
    assert_eq!(tg_conf, 1, "conflict của telegram:42 phải còn nguyên");
}

#[tokio::test]
async fn k118_delete_memory_fact_fail_closed_when_locked_preserves_l3_and_vectors() {
    let state = make_test_state("k118-live-key-32-bytes-minimum!!");
    let other_crypto = EncryptionEngine::new("k118-wrong-key-different-32bytes");
    let locked_cipher = other_crypto.encrypt("bí mật không giải mã được").unwrap();
    let vec_stub = vec![0.11_f32; MEMORY_VECTOR_DIM];

    let locked_id = {
        let conn = state.db.writer.get().expect("writer");
        let fact = BitemporalFact {
            fact_id: "fact_k118_locked_1".to_string(),
            subject: "Owner".to_string(),
            predicate: "secret_pin".to_string(),
            value: locked_cipher,
            object_value: String::new(),
            scope: "personal".to_string(),
            origin: FactOrigin::Explicit,
            confidence: 1.0,
            importance: 9,
            sensitivity: FactSensitivity::SensitivePii,
            valid_from: 1_700_000_000_000,
            valid_to: None,
            recorded_at: 1_700_000_000_000,
            expired_at: None,
            superseded_by: None,
            supersede_reason: None,
            reason: None,
            category: Some("security".to_string()),
            key: Some("locked_secret_pin".to_string()),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
        };
        insert_active_fact_with_options(&conn, &fact, None, None).expect("insert locked fact");

        conn.execute(
            "INSERT INTO facts_locked_backup (key, value, backed_up_at)
             VALUES ('locked_secret_pin', 'v2:backup', 1700000000)",
            [],
        )
        .unwrap();
        db::upsert_vector(
            &conn,
            &state.crypto,
            "vec_fact_locked_secret_pin",
            "fact",
            "Fact: locked_secret_pin",
            &vec_stub,
            Some("memory_owner:local"),
            Some("security"),
            None,
            None,
            None,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('locked_secret_pin', 'Fact', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('locked_secret_pin', 'locked_secret_pin', 'self', 'vec_fact_locked_secret_pin', 'memory_owner:local')",
            [],
        )
        .unwrap();
        fact.fact_id
    };

    for dry_run in [true, false] {
        let err = call_dashboard(
            &state,
            "delete_memory_fact",
            json!({ "factId": locked_id, "dryRun": dry_run }),
        )
        .await
        .expect_err("fact locked phải bị từ chối fail-closed");
        assert!(
            err.contains("KHOÁ"),
            "thông báo lỗi phải nêu KHOÁ, nhận: {err}"
        );
    }

    let conn = state.db.readers.get().expect("reader");
    let facts_left: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM facts WHERE fact_id = ?1",
            params![&locked_id],
            |r| r.get(0),
        )
        .unwrap();
    let backups_left: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM facts_locked_backup WHERE key = 'locked_secret_pin'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let vecs_left: i64 = conn
        .query_row("SELECT COUNT(*) FROM vectors_meta", [], |r| r.get(0))
        .unwrap();
    let edges_left: i64 = conn
        .query_row("SELECT COUNT(*) FROM l3_edges", [], |r| r.get(0))
        .unwrap();
    let nodes_left: i64 = conn
        .query_row("SELECT COUNT(*) FROM l3_nodes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(facts_left, 1);
    assert_eq!(backups_left, 1);
    assert_eq!(vecs_left, 1);
    assert_eq!(edges_left, 1);
    assert_eq!(nodes_left, 1);
}

#[tokio::test]
async fn k118_delete_memory_fact_without_key_cascades_by_fact_id_and_triple() {
    let state = make_test_state("k118-nokey-fact-id-test-key-32b!");
    let vec_stub = vec![0.03_f32; MEMORY_VECTOR_DIM];
    let enc_val = state.crypto.encrypt("Peanut").unwrap();

    let fact_id = {
        let conn = state.db.writer.get().expect("writer");
        let fact = BitemporalFact {
            fact_id: "fact_k118_nokey_99".to_string(),
            subject: "LyraUser".to_string(),
            predicate: "allergic_to".to_string(),
            value: enc_val,
            object_value: String::new(),
            scope: "personal".to_string(),
            origin: FactOrigin::Explicit,
            confidence: 1.0,
            importance: 8,
            sensitivity: FactSensitivity::Private,
            valid_from: 1_700_000_000_000,
            valid_to: None,
            recorded_at: 1_700_000_000_000,
            expired_at: None,
            superseded_by: None,
            supersede_reason: None,
            reason: None,
            category: Some("health".to_string()),
            key: None,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
        };
        insert_active_fact_with_options(&conn, &fact, None, None).expect("insert keyless fact");

        db::upsert_vector(
            &conn,
            &state.crypto,
            "fact_k118_nokey_99",
            "fact",
            "LyraUser allergic_to Peanut",
            &vec_stub,
            Some("memory_owner:local"),
            Some("health"),
            None,
            None,
            None,
        )
        .unwrap();

        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('LyraUser', 'Person', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES ('Peanut', 'Allergen', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, source_vec_id, owner_domain)
             VALUES ('LyraUser', 'Peanut', 'allergic_to', '', 'memory_owner:local')",
            [],
        )
        .unwrap();
        db::csr_graph::mark_l3_graph_mutated(&conn);
        fact.fact_id
    };

    assert_eq!(state.db.get_compiled_csr_graph().edge_count(), 2);

    let res = call_dashboard(&state, "delete_memory_fact", json!({ "factId": fact_id }))
        .await
        .expect("delete keyless fact");
    assert_eq!(res["deletedFacts"], 1);
    assert_eq!(res["deletedVectors"], 1);
    assert_eq!(res["deletedL3Edges"], 1);
    assert_eq!(res["deletedL3Nodes"], 2);

    let conn = state.db.readers.get().expect("reader");
    for table in [
        "facts",
        "vectors_meta",
        "vec_idx",
        "vectors_fts",
        "l3_edges",
        "l3_nodes",
    ] {
        let cnt: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            cnt, 0,
            "bảng {table} còn {cnt} hàng sau khi xoá fact không key"
        );
    }
    assert_eq!(state.db.get_compiled_csr_graph().edge_count(), 0);
}

#[tokio::test]
async fn k118_delete_memory_fact_escapes_like_wildcards_in_key() {
    let state = make_test_state("k118-like-escape-test-key-32bytes");
    let vec_stub = vec![0.07_f32; MEMORY_VECTOR_DIM];

    {
        let conn = state.db.writer.get().expect("writer");
        for (k, val) in [("a_b", "target"), ("axb", "innocent")] {
            let f = CognitiveFact::new(
                k,
                "user",
                "note",
                val,
                MemoryProvenance::new("conversation", 0.9).with_owner_domain("memory_owner:local"),
            )
            .with_category("general");
            db::upsert_cognitive_fact(&conn, &state.crypto, &f, true).unwrap();
            db::upsert_vector(
                &conn,
                &state.crypto,
                &format!("vec_fact_{k}"),
                "fact",
                &format!("Fact: {k} {val}"),
                &vec_stub,
                Some("memory_owner:local"),
                Some("general"),
                None,
                None,
                None,
            )
            .unwrap();
        }
    }

    let res = call_dashboard(&state, "delete_memory_fact", json!({ "key": "a_b" }))
        .await
        .expect("delete a_b");
    assert_eq!(res["deletedFacts"], 1);
    assert_eq!(res["deletedVectors"], 1);

    let conn = state.db.readers.get().expect("reader");
    let axb_vec: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM vectors_meta WHERE vec_id = 'vec_fact_axb'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let axb_fact: i64 = conn
        .query_row("SELECT COUNT(*) FROM facts WHERE key = 'axb'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(
        axb_vec, 1,
        "vector của 'axb' không được bị khớp nhầm bởi wildcard '_'"
    );
    assert_eq!(axb_fact, 1, "fact 'axb' phải còn nguyên");
}
