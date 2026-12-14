//! K148 (`MEMORY-REEMBED-CORE`, theo K144-4):
//! Xác minh kiểm kê model embedding (`get_embedding_model_inventory`), nhúng lại nguyên tử
//! trong `SAVEPOINT` (`reembed_mismatched_batch_with` / `reembed_mismatched_batch_after_with`),
//! bảo toàn metadata (`created_at`, `last_accessed_at`, `access_count`, `decay_weight`),
//! fail-closed khi `Locked` hoặc sai chiều vector, và hai lệnh IPC chỉ-Dashboard
//! (`memory:embedding_status`, `memory:reembed_mismatched`).

use liva_native_core::crypto::{EncryptionEngine, FactRead};
use liva_native_core::db::{self, DatabasePool, MEMORY_VECTOR_DIM, MetadataFilter};
use liva_native_core::{AppState, CommandPrincipal, handle_command_as, stt, tts};
use rusqlite::params;
use serde_json::json;
use std::sync::Arc;

const MODEL_OLD: &str = "intfloat/multilingual-e5-small-v1@1111111111111111111111111111111111111111111111111111111111111111";
const MODEL_NEW: &str = "intfloat/multilingual-e5-small-int8@2222222222222222222222222222222222222222222222222222222222222222";

/// Tạo vector đơn vị 384 chiều tập trung tại trục `axis` để 2 không gian vector cũ/mới trực giao hoàn toàn.
fn orthogonal_unit_vec(axis: usize) -> Vec<f32> {
    let mut v = vec![0.0_f32; MEMORY_VECTOR_DIM];
    v[axis % MEMORY_VECTOR_DIM] = 1.0;
    v
}

/// Ánh xạ tất định từ nội dung plaintext sang trục không gian vector của model MỚI (100..110),
/// hoàn toàn trực giao với không gian model CŨ (0..10) để chứng minh `vec_idx` thật sự được cập nhật.
fn fake_new_model_embed(plain: &str) -> Result<Vec<f32>, String> {
    let axis = if plain.contains("mèo Bún") {
        101
    } else if plain.contains("cà phê sữa đá") {
        102
    } else if plain.contains("Đà Nẵng") {
        103
    } else if plain.contains("ORION-7") {
        104
    } else {
        105
    };
    Ok(orthogonal_unit_vec(axis))
}

fn make_test_state(crypto_key: &str) -> Arc<AppState> {
    let db = DatabasePool::new_in_memory().expect("in-memory database");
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
        embedder: AppState::empty_embedder(),
        vision: tokio::sync::Mutex::new(liva_native_core::vision::VisionManager::new(
            mock_capturer,
            liva_native_core::vision::VisionConfig::default(),
        )),
        active_recall: Arc::new(liva_native_core::active_recall::ActiveRecallManager::new()),
        cua: AppState::mock_cua(),
    })
}

/// Kịch bản chuẩn K144-4:
/// - Gieo 5 vector model cũ (4 hàng thường + 1 hàng `conversation_turn` bị `Locked` bằng khoá khác)
///   với `created_at`, `last_accessed_at`, `access_count`, `decay_weight` đặc trưng;
/// - `get_embedding_model_inventory` + IPC `memory:embedding_status` báo `mismatched=5`, `locked=1`;
/// - Chạy `reembed_mismatched_batch_with` sang `MODEL_NEW`;
/// - 4 hàng thường truy hồi lại được bằng vector truy vấn của `MODEL_NEW` (trực giao với vector cũ,
///   nên nếu bỏ sót cập nhật `vec_idx` thì phép tìm kiếm sẽ trượt ngay — phục vụ NC) và giữ nguyên
///   100% `created_at`, `last_accessed_at`, `access_count`, `decay_weight`;
/// - 1 hàng `Locked` còn nguyên model cũ và ciphertext giải mã lại được bằng khoá gốc.
#[tokio::test]
async fn k148_reembed_5_old_vectors_preserves_metadata_and_skips_locked_fail_closed() {
    let live_key = "k148-live-reembed-test-key-32byt";
    let wrong_key = "k148-other-device-locked-key-32b";
    let state = make_test_state(live_key);
    let wrong_crypto = EncryptionEngine::new(wrong_key);

    let seeded_meta: [(&str, &str, &str, usize, i64, i64, i64, f64); 4] = [
        (
            "vec_turn_1",
            "conversation_turn",
            "Tôi nuôi một con mèo Bún ở nhà",
            1,
            1_700_000_001_000,
            1_700_050_001_000,
            7,
            0.85,
        ),
        (
            "vec_turn_2",
            "conversation_turn",
            "Sáng nào tôi cũng uống cà phê sữa đá",
            2,
            1_700_000_002_000,
            1_700_050_002_000,
            3,
            0.72,
        ),
        (
            "vec_turn_3",
            "conversation_turn",
            "Gia đình tôi sống tại Đà Nẵng",
            3,
            1_700_000_003_000,
            1_700_050_003_000,
            12,
            0.91,
        ),
        (
            "vec_fact_4",
            "fact",
            "Mã dự án nội bộ là ORION-7",
            4,
            1_700_000_004_000,
            1_700_050_004_000,
            5,
            0.66,
        ),
    ];

    {
        let conn = state.db.writer.get().expect("writer");
        for (vec_id, rtype, content, old_axis, created, last_acc, acc_cnt, decay) in seeded_meta {
            let old_vec = orthogonal_unit_vec(old_axis);
            db::upsert_vector_with_model(
                &conn,
                &state.crypto,
                vec_id,
                rtype,
                content,
                &old_vec,
                Some("memory_owner:local"),
                Some("conversation:default"),
                None,
                None,
                None,
                MODEL_OLD,
            )
            .expect("seed unlocked old vector");
            conn.execute(
                "UPDATE vectors_meta SET created_at = ?1, last_accessed_at = ?2, access_count = ?3, decay_weight = ?4 WHERE vec_id = ?5",
                params![created, last_acc, acc_cnt, decay, vec_id],
            )
            .expect("set distinct metadata");
        }

        // Hàng thứ 5: `conversation_turn` mã hoá bằng khoá khác -> ở trạng thái Locked với `state.crypto`.
        let locked_vec = orthogonal_unit_vec(5);
        db::upsert_vector_with_model(
            &conn,
            &wrong_crypto,
            "vec_turn_locked_5",
            "conversation_turn",
            "Ký ức bí mật thuộc khoá khác không được ghi đè",
            &locked_vec,
            Some("memory_owner:local"),
            Some("conversation:default"),
            None,
            None,
            None,
            MODEL_OLD,
        )
        .expect("seed locked old vector");
    }

    // 1. Kiểm kê qua hàm DB (2 tham số & có crypto) + IPC `memory:embedding_status`.
    {
        let conn = state.db.readers.get().expect("reader");
        let inv_plain = db::get_embedding_model_inventory(&conn, MODEL_NEW).expect("inv");
        assert_eq!(inv_plain.active_model_id, MODEL_NEW);
        assert_eq!(inv_plain.matching_vectors, 0);
        assert_eq!(inv_plain.mismatched_vectors, 5);
        assert_eq!(inv_plain.locked_vectors, 0);
        assert_eq!(inv_plain.models, vec![(MODEL_OLD.to_string(), 5)]);

        let inv_crypto =
            db::get_embedding_model_inventory_with_crypto(&conn, Some(&state.crypto), MODEL_NEW)
                .expect("inv with crypto");
        assert_eq!(inv_crypto.matching_vectors, 0);
        assert_eq!(inv_crypto.mismatched_vectors, 5);
        assert_eq!(inv_crypto.locked_vectors, 1);
    }

    // Kiểm tra IPC `memory:embedding_status` qua TauriDashboard.
    let status = handle_command_as(
        CommandPrincipal::TauriDashboard,
        Arc::clone(&state),
        "memory:embedding_status",
        json!({}),
        None,
        None,
    )
    .await
    .expect("memory:embedding_status via TauriDashboard");
    assert_eq!(status["embedderLoaded"], false);
    assert_eq!(status["mismatchedVectors"], 5);
    assert_eq!(status["lockedVectors"], 1);

    // Trước khi re-embed: tìm bằng MODEL_NEW trả rỗng (0 hàng khớp model mới).
    {
        let conn = state.db.readers.get().expect("reader");
        let filter = MetadataFilter {
            domain: Some("memory_owner:local".to_string()),
            ..Default::default()
        };
        let before = db::search_similar_vectors_for_model_with_min_similarity(
            &conn,
            &state.crypto,
            &orthogonal_unit_vec(101),
            5,
            &filter,
            MODEL_NEW,
            0.5,
        )
        .expect("search before reembed");
        assert!(
            before.is_empty(),
            "trước re-embed không được tìm thấy vector model cũ dưới MODEL_NEW"
        );
    }

    // 2. Chạy `reembed_mismatched_batch_with` sang MODEL_NEW.
    let report = {
        let conn = state.db.writer.get().expect("writer");
        db::reembed_mismatched_batch_with(&conn, &state.crypto, MODEL_NEW, 32, fake_new_model_embed)
            .expect("reembed batch")
    };
    assert_eq!(report.active_model_id, MODEL_NEW);
    assert_eq!(report.scanned, 5);
    assert_eq!(report.reembedded, 4);
    assert_eq!(report.skipped_locked, 1);
    assert_eq!(report.remaining_mismatched, 1);

    // 3. Cả 4 hàng thường phải truy hồi lại được bằng vector truy vấn của MODEL_NEW (chứng minh
    //    `vec_idx` thật sự đã đổi từ trục 1..4 sang trục 101..104) và giữ nguyên metadata gốc.
    {
        let conn = state.db.readers.get().expect("reader");
        let filter = MetadataFilter {
            domain: Some("memory_owner:local".to_string()),
            ..Default::default()
        };
        for (vec_id, _, expected_plain, _, created, last_acc, acc_cnt, decay) in seeded_meta {
            let query = fake_new_model_embed(expected_plain).unwrap();
            let hits = db::search_similar_vectors_for_model_with_min_similarity(
                &conn,
                &state.crypto,
                &query,
                5,
                &filter,
                MODEL_NEW,
                0.8,
            )
            .expect("search after reembed");
            assert!(
                hits.iter()
                    .any(|h| h.vec_id == vec_id
                        && db::vector_distance_to_similarity(h.distance) > 0.9),
                "vector '{vec_id}' sau re-embed phải truy hồi được với similarity > 0.9 bằng MODEL_NEW, nhận: {:?}",
                hits.iter()
                    .map(|h| (
                        &h.vec_id,
                        h.distance,
                        db::vector_distance_to_similarity(h.distance)
                    ))
                    .collect::<Vec<_>>()
            );

            let (got_model, got_created, got_last_acc, got_acc_cnt, got_decay): (
                String,
                i64,
                i64,
                i64,
                f64,
            ) = conn
                .query_row(
                    "SELECT embedding_model_id, created_at, last_accessed_at, access_count, decay_weight \
                     FROM vectors_meta WHERE vec_id = ?1",
                    [vec_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .expect("read preserved metadata");
            assert_eq!(got_model, MODEL_NEW);
            assert_eq!(
                got_created, created,
                "created_at phải giữ nguyên cho {vec_id}"
            );
            assert_eq!(
                got_last_acc, last_acc,
                "last_accessed_at phải giữ nguyên cho {vec_id}"
            );
            assert_eq!(
                got_acc_cnt, acc_cnt,
                "access_count phải giữ nguyên cho {vec_id}"
            );
            assert!(
                (got_decay - decay).abs() < 1e-9,
                "decay_weight phải giữ nguyên cho {vec_id}"
            );
        }

        // 4. Hàng thứ 5 (`Locked`) vẫn còn nguyên vẹn: giữ MODEL_OLD và giải mã được bằng khoá gốc.
        let (locked_model, locked_cipher): (String, String) = conn
            .query_row(
                "SELECT embedding_model_id, content FROM vectors_meta WHERE vec_id = 'vec_turn_locked_5'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("locked row still exists");
        assert_eq!(locked_model, MODEL_OLD);
        assert_eq!(
            wrong_crypto.read_fact(&locked_cipher),
            FactRead::Ok("Ký ức bí mật thuộc khoá khác không được ghi đè".to_string()),
            "ciphertext của hàng Locked tuyệt đối không được hỏng hay bị ghi đè"
        );

        let inv_after =
            db::get_embedding_model_inventory_with_crypto(&conn, Some(&state.crypto), MODEL_NEW)
                .expect("inv after");
        assert_eq!(inv_after.matching_vectors, 4);
        assert_eq!(inv_after.mismatched_vectors, 1);
        assert_eq!(inv_after.locked_vectors, 1);
    }
}

/// Fail-closed nguyên tử: sai chiều vector (128 != 384) ở phần tử thứ 2 phải huỷ sạch cả lô,
/// không để hàng thứ 1 bị đổi dở dang sang `MODEL_NEW`.
#[test]
fn k148_reembed_fail_closed_on_wrong_dimension_leaves_db_untouched() {
    let pool = DatabasePool::new_in_memory().expect("db");
    let crypto = EncryptionEngine::new("k148-atomic-dim-test-key-32bytes");
    let conn = pool.writer.get().expect("writer");

    for (id, txt) in [("v1", "mèo Bún"), ("v2", "Đà Nẵng")] {
        db::upsert_vector_with_model(
            &conn,
            &crypto,
            id,
            "conversation_turn",
            txt,
            &orthogonal_unit_vec(1),
            Some("memory_owner:local"),
            Some("conversation:default"),
            None,
            None,
            None,
            MODEL_OLD,
        )
        .unwrap();
    }

    let mut calls = 0usize;
    let err = db::reembed_mismatched_batch_with(&conn, &crypto, MODEL_NEW, 32, |_| {
        calls += 1;
        if calls == 1 {
            Ok(orthogonal_unit_vec(101))
        } else {
            Ok(vec![0.1_f32; 128]) // sai chiều != 384
        }
    })
    .expect_err("vector sai chiều phải fail-closed");
    assert!(
        err.contains("384"),
        "thông báo lỗi phải nêu chiều chuẩn 384, nhận: {err}"
    );

    let inv = db::get_embedding_model_inventory(&conn, MODEL_NEW).unwrap();
    assert_eq!(
        inv.matching_vectors, 0,
        "không hàng nào được đổi dở dang khi lô fail-closed"
    );
    assert_eq!(inv.mismatched_vectors, 2);
}

/// Phân trang bằng `after_id` phải vượt qua được lô toàn hàng `Locked` để nhúng lại các hàng sau.
#[test]
fn k148_reembed_cursor_pagination_advances_past_locked_batch() {
    let pool = DatabasePool::new_in_memory().expect("db");
    let live_crypto = EncryptionEngine::new("k148-cursor-live-key-32-bytes!!!");
    let wrong_crypto = EncryptionEngine::new("k148-cursor-wrong-key-32-bytes!!");
    let conn = pool.writer.get().expect("writer");

    for id in ["locked_a", "locked_b"] {
        db::upsert_vector_with_model(
            &conn,
            &wrong_crypto,
            id,
            "conversation_turn",
            "bí mật khoá khác",
            &orthogonal_unit_vec(1),
            Some("memory_owner:local"),
            Some("conversation:default"),
            None,
            None,
            None,
            MODEL_OLD,
        )
        .unwrap();
    }
    db::upsert_vector_with_model(
        &conn,
        &live_crypto,
        "unlocked_c",
        "conversation_turn",
        "mèo Bún",
        &orthogonal_unit_vec(2),
        Some("memory_owner:local"),
        Some("conversation:default"),
        None,
        None,
        None,
        MODEL_OLD,
    )
    .unwrap();

    // Lô 1 kích thước 2: gặp toàn 2 hàng Locked.
    let b1 = db::reembed_mismatched_batch_after_with(
        &conn,
        &live_crypto,
        MODEL_NEW,
        2,
        0,
        fake_new_model_embed,
    )
    .unwrap();
    assert_eq!(b1.scanned, 2);
    assert_eq!(b1.reembedded, 0);
    assert_eq!(b1.skipped_locked, 2);
    assert!(b1.last_scanned_id > 0);

    // Lô 2 truyền `after_id = b1.last_scanned_id`: đi qua 2 hàng Locked, nhúng lại `unlocked_c`.
    let b2 = db::reembed_mismatched_batch_after_with(
        &conn,
        &live_crypto,
        MODEL_NEW,
        2,
        b1.last_scanned_id,
        fake_new_model_embed,
    )
    .unwrap();
    assert_eq!(b2.scanned, 1);
    assert_eq!(b2.reembedded, 1);
    assert_eq!(b2.skipped_locked, 0);
    assert_eq!(b2.remaining_mismatched, 2);
}

/// Kiểm soát quyền IPC: chỉ `TauriDashboard` được gọi; `TauriWidget`/`TauriSetup`/`Telegram` bị chặn;
/// khi chưa nạp embedder thì `memory:reembed_mismatched` trả lỗi fail-closed.
#[tokio::test]
async fn k148_ipc_dashboard_only_and_fail_closed_without_embedder() {
    let state = make_test_state("k148-ipc-auth-test-key-32-bytes!");

    for principal in [
        CommandPrincipal::TauriWidget,
        CommandPrincipal::TauriSetup,
        CommandPrincipal::Telegram,
    ] {
        for cmd in ["memory:embedding_status", "memory:reembed_mismatched"] {
            let err = handle_command_as(principal, Arc::clone(&state), cmd, json!({}), None, None)
                .await
                .expect_err("principal không phải Dashboard phải bị từ chối");
            assert!(
                err.contains("not authorized"),
                "phải từ chối phân quyền cho {principal:?}/{cmd}, nhận: {err}"
            );
        }
    }

    // `TauriDashboard` gọi `memory:reembed_mismatched` khi `embedder = None` -> lỗi rõ, không panic.
    let err = handle_command_as(
        CommandPrincipal::TauriDashboard,
        Arc::clone(&state),
        "memory:reembed_mismatched",
        json!({ "batchSize": 16 }),
        None,
        None,
    )
    .await
    .expect_err("thiếu embedder phải fail-closed");
    assert!(
        err.contains("embedding"),
        "lỗi phải nêu rõ thiếu model embedding, nhận: {err}"
    );
}
