//! N76 (K274 — bước 2 theo thiết kế K40 §3): lọc tiếng đệm ("dạ", "ừ", "vâng",
//! "hiểu rồi", "thế à", "được rồi"…) khi Lyra đang nói (`TtsSpeaking`) và nói tiếp
//! từ đầu mệnh đề đang dở sau ngắt lời giả, giữ nguyên bất biến N23 và ưu tiên N35.

use liva_native_core::agent::graph::{INTERRUPTED_TURN_KEY, SpokenTracker};
use liva_native_core::agent::memory::SqliteCheckpointer;
use liva_native_core::agent::state::AgentState;
use liva_native_core::crypto::EncryptionEngine;
use liva_native_core::webrtc::frame::{OP_FLUSH, OP_SPEAKER_OUT, VoiceFrame};
use liva_native_core::webrtc::pipeline::{
    PipelineState, ResumeTrackerObserver, ResumeTts, StopStt, VoiceOutbound, WebRTCActor,
    record_sent_clause,
};
use liva_native_core::webrtc::vad::DEFAULT_BARGE_IN_MIN_MS;
use liva_native_core::{AppState, db, stt, tts};
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

const HOLD: Duration = Duration::from_millis(DEFAULT_BARGE_IN_MIN_MS);

fn build_test_app_state() -> Arc<AppState> {
    let db = db::DatabasePool::new_in_memory().expect("in-memory database");
    let stt_manager = stt::SttManager::new("non-existent-model");
    let mock_capturer = Arc::new(liva_native_core::vision::capture::MockScreenCapturer::new(
        64,
        64,
        liva_native_core::vision::capture::PixelFormat::Rgba,
    ));

    Arc::new(AppState {
        db,
        crypto: EncryptionEngine::new("n76-filler-barge-in-test-key-32b"),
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

fn fake_stt(reply: Option<&'static str>) -> (StopStt, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let f: StopStt = Arc::new(move |_| {
        c.fetch_add(1, Ordering::SeqCst);
        Ok(reply.map(str::to_string))
    });
    (f, calls)
}

/// Tạo TTS giả ghi lại chính xác từng mệnh đề được yêu cầu nói tiếp và trả 200 ms PCM @ 16 kHz.
fn recording_resume_tts(delay: Duration) -> (ResumeTts, Arc<Mutex<Vec<String>>>) {
    let clauses = Arc::new(Mutex::new(Vec::<String>::new()));
    let c = Arc::clone(&clauses);
    let f: ResumeTts = Arc::new(move |clause: &str| {
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
        c.lock().unwrap().push(clause.to_string());
        // 3 200 mẫu @ 16 kHz = 2 khung 100 ms -> mỗi mệnh đề có 2 seq_id rõ ràng
        Ok((vec![0.02f32; 3_200], 16_000))
    });
    (f, clauses)
}

/// Đoạn tiếng đệm ngắn (< N24 300 ms, không có `SpeechSustained`) trong `TtsSpeaking`
/// phải giữ TTS chạy tiếp, không phát `OP_FLUSH`, không đổi `session_id`.
#[tokio::test]
async fn k274_short_k40_fillers_keep_tts_running_without_cancel() {
    for filler in [
        "ừ",
        "ừm",
        "ờ",
        "à",
        "dạ",
        "vâng",
        "rồi",
        "hiểu rồi",
        "được rồi",
        "ok",
    ] {
        let (stt, calls) = fake_stt(Some(filler));
        let (sp_tx, _sp_rx) = mpsc::channel::<VoiceFrame>(64);
        let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
        let (handle, actor) = WebRTCActor::new(
            build_test_app_state(),
            VoiceOutbound::new(sp_tx, ct_tx),
            "n76-short-filler".to_string(),
            Arc::new(Mutex::new(None)),
        );
        let actor_task = tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::TtsSpeaking)
                .with_stop_stt_for_test(stt)
                .run(),
        );

        let before_sid = handle.current_turn_epoch();
        handle.on_vad_start().unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        handle.on_vad_end(vec![0.05f32; 3_200]).unwrap(); // 200 ms
        tokio::time::sleep(Duration::from_millis(120)).await;

        assert!(
            ct_rx.try_recv().is_err(),
            "tiếng đệm ngắn '{filler}' không được phát OP_FLUSH"
        );
        assert_eq!(handle.state(), PipelineState::TtsSpeaking);
        assert_eq!(handle.current_turn_epoch(), before_sid);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        actor_task.abort();
    }
}

/// Tiếng đệm 2 âm tiết vượt N24 (`SpeechSustained` đã dừng TTS) phải nói tiếp đúng
/// từ đầu mệnh đề đang dở (`C1`, `C2`), KHÔNG lặp lại `C0` đã nghe và KHÔNG đi vào `LlmGenerating`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn k274_sustained_filler_resumes_from_start_of_interrupted_clause_without_llm() {
    for filler in [
        "Hiểu rồi.",
        "Thiểu rồi.",
        "Thế à?",
        "Vậy hả?",
        "Được rồi.",
        "dạ",
        "vâng",
    ] {
        let state_shared = build_test_app_state();
        let tracker = SpokenTracker::new();
        record_sent_clause(&tracker, "Mệnh đề một đã nghe xong.", 0, 2);
        record_sent_clause(&tracker, "Mệnh đề hai đang nói dở.", 2, 5);
        record_sent_clause(&tracker, "Mệnh đề ba chưa kịp nói.", 5, 8);
        tracker.mark_tts_finished();

        let (stt, stt_calls) = fake_stt(Some(filler));
        let (resume_tts, spoken_clauses) = recording_resume_tts(Duration::from_millis(5));
        let (sp_tx, mut sp_rx) = mpsc::channel::<VoiceFrame>(128);
        let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
        let (handle, actor) = WebRTCActor::new(
            state_shared,
            VoiceOutbound::new(sp_tx, ct_tx),
            "n76-resume".to_string(),
            Arc::new(Mutex::new(None)),
        );
        let mut state_rx = handle.subscribe_state_transitions();
        let actor_task = tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::TtsSpeaking)
                .with_tracker_for_test(tracker)
                .with_stop_stt_for_test(stt)
                .with_resume_tts_for_test(resume_tts)
                .run(),
        );

        // Client đã nghe xong Mệnh đề một (seq 1), mới nghe dở Mệnh đề hai (seq 2 < 4)
        handle.on_ack_playing(0, 2).unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;

        // Ngắt lời giả vượt N24 (500 ms active speech)
        handle.on_vad_start().unwrap();
        handle.on_speech_sustained().unwrap();
        let flush = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
            .await
            .expect("OP_FLUSH timeout")
            .expect("control closed");
        assert_eq!(flush.op_code, OP_FLUSH);

        // Kết thúc tiếng đệm (8 000 mẫu @ 16 kHz = 500 ms <= 1 200 ms)
        handle.on_vad_end(vec![0.05f32; 8_000]).unwrap();

        // Phải nhận được khung loa phát tiếp (OP_SPEAKER_OUT với seq_id >= 1)
        let first_resumed = tokio::time::timeout(Duration::from_secs(2), sp_rx.recv())
            .await
            .unwrap_or_else(|_| panic!("'{filler}': phải phát tiếp OP_SPEAKER_OUT"))
            .expect("speaker closed");
        assert_eq!(first_resumed.op_code, OP_SPEAKER_OUT);
        assert!(
            first_resumed.seq_id >= 1,
            "khung phát lại phải bắt đầu từ seq_id >= 1 để tách với phần đã nghe"
        );

        // Đợi đủ 2 mệnh đề được tổng hợp lại
        let mut got = Vec::new();
        for _ in 0..80 {
            got = spoken_clauses.lock().unwrap().clone();
            if got.len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            got,
            vec![
                "Mệnh đề hai đang nói dở.".to_string(),
                "Mệnh đề ba chưa kịp nói.".to_string(),
            ],
            "'{filler}': phải nói tiếp đúng từ đầu mệnh đề 2, không lặp lại mệnh đề 1"
        );
        assert_eq!(stt_calls.load(Ordering::SeqCst), 1);

        // Không được đi qua LlmGenerating (0 gọi LLM) và phải có TtsSpeaking khi phát lại
        let mut states = Vec::new();
        while let Ok(st) = state_rx.try_recv() {
            states.push(st);
        }
        assert!(
            !states.contains(&PipelineState::LlmGenerating),
            "'{filler}': ngắt lời giả không được gọi LLM, states={states:?}"
        );
        assert!(
            states.contains(&PipelineState::TtsSpeaking),
            "'{filler}': pha nói tiếp phải quay lại TtsSpeaking, states={states:?}"
        );

        actor_task.abort();
    }
}

/// Lệnh dừng thật (N35 + K40: `"dừng"`, `"thôi"`, `"khoan đã"`, `"chờ chút"`, `"rừng"`, `"stop"`)
/// vẫn huỷ hẳn lượt (`session_id` đổi, về `Idle`, 0 mệnh đề nói tiếp, 0 gọi LLM) ở cả đường ngắn lẫn đường vượt N24.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn k274_stop_commands_always_cancel_and_never_resume() {
    // 1. Đường ngắn (< N24): "khoan đã", "chờ chút", "dừng", "thôi" đều huỷ & đổi session_id
    for cmd in ["Dừng.", "Thôi.", "Khoan đã.", "Chờ chút.", "Stop"] {
        let (stt, _) = fake_stt(Some(cmd));
        let (sp_tx, _sp_rx) = mpsc::channel::<VoiceFrame>(64);
        let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
        let (handle, actor) = WebRTCActor::new(
            build_test_app_state(),
            VoiceOutbound::new(sp_tx, ct_tx),
            "n76-stop-short".to_string(),
            Arc::new(Mutex::new(None)),
        );
        let actor_task = tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::TtsSpeaking)
                .with_stop_stt_for_test(stt)
                .run(),
        );
        let before_sid = handle.current_turn_epoch();
        handle.on_vad_start().unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        handle.on_vad_end(vec![0.05f32; 3_200]).unwrap();
        let flush = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
            .await
            .unwrap_or_else(|_| panic!("lệnh dừng ngắn '{cmd}' phải phát OP_FLUSH"))
            .expect("control closed");
        assert_eq!(flush.op_code, OP_FLUSH);
        assert_ne!(handle.current_turn_epoch(), before_sid);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(handle.state(), PipelineState::Idle);
        actor_task.abort();
    }

    // 2. Đường vượt N24 (`SpeechSustained` + `VadEnd`): lệnh dừng (kể cả biến thể "Rừng.")
    // giữ huỷ, đổi session_id, KHÔNG nói tiếp, KHÔNG gọi LLM.
    for cmd in ["Dừng.", "Rừng.", "Thôi.", "Khoan đã.", "Chờ chút."] {
        let tracker = SpokenTracker::new();
        record_sent_clause(&tracker, "Mệnh đề một.", 0, 2);
        record_sent_clause(&tracker, "Mệnh đề hai.", 2, 5);
        tracker.mark_tts_finished();

        let (stt, _) = fake_stt(Some(cmd));
        let (resume_tts, spoken_clauses) = recording_resume_tts(Duration::ZERO);
        let (sp_tx, mut sp_rx) = mpsc::channel::<VoiceFrame>(64);
        let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
        let (handle, actor) = WebRTCActor::new(
            build_test_app_state(),
            VoiceOutbound::new(sp_tx, ct_tx),
            "n76-stop-sustained".to_string(),
            Arc::new(Mutex::new(None)),
        );
        let mut state_rx = handle.subscribe_state_transitions();
        let actor_task = tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::TtsSpeaking)
                .with_tracker_for_test(tracker)
                .with_stop_stt_for_test(stt)
                .with_resume_tts_for_test(resume_tts)
                .run(),
        );
        let before_sid = handle.current_turn_epoch();
        handle.on_vad_start().unwrap();
        handle.on_speech_sustained().unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
            .await
            .expect("OP_FLUSH timeout");
        handle.on_vad_end(vec![0.05f32; 6_400]).unwrap();
        tokio::time::sleep(Duration::from_millis(160)).await;

        assert_ne!(handle.current_turn_epoch(), before_sid);
        assert_eq!(handle.state(), PipelineState::Idle);
        assert!(
            spoken_clauses.lock().unwrap().is_empty(),
            "lệnh dừng '{cmd}' không được nói tiếp"
        );
        assert!(
            sp_rx.try_recv().is_err(),
            "lệnh dừng '{cmd}' không được phát OP_SPEAKER_OUT"
        );
        let mut states = Vec::new();
        while let Ok(st) = state_rx.try_recv() {
            states.push(st);
        }
        assert!(
            !states.contains(&PipelineState::LlmGenerating),
            "lệnh dừng '{cmd}' không được gọi LLM"
        );
        actor_task.abort();
    }
}

/// Chuỗi rỗng không làm gì: ở đường ngắn (< N24) TTS chạy tiếp không đổi `session_id`;
/// ở đường vượt N24 (`SpeechSustained` + `VadEnd`) về `Idle`, không nói tiếp mù và không gọi LLM.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn k274_empty_transcript_keeps_answer_on_both_paths() {
    // 1. Đường ngắn (< N24): chuỗi rỗng không huỷ, session_id không đổi
    for empty in [None, Some(""), Some("   ")] {
        let (stt, _) = fake_stt(empty);
        let (sp_tx, _sp_rx) = mpsc::channel::<VoiceFrame>(64);
        let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
        let (handle, actor) = WebRTCActor::new(
            build_test_app_state(),
            VoiceOutbound::new(sp_tx, ct_tx),
            "n76-empty-short".to_string(),
            Arc::new(Mutex::new(None)),
        );
        let actor_task = tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::TtsSpeaking)
                .with_stop_stt_for_test(stt)
                .run(),
        );
        let before_sid = handle.current_turn_epoch();
        handle.on_vad_start().unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        handle.on_vad_end(vec![0.05f32; 3_200]).unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(ct_rx.try_recv().is_err());
        assert_eq!(handle.state(), PipelineState::TtsSpeaking);
        assert_eq!(handle.current_turn_epoch(), before_sid);
        actor_task.abort();
    }

    // 2. Đường vượt N24: tiếng động không ra chữ thì nói tiếp từ chỗ dở, không gọi LLM
    let tracker = SpokenTracker::new();
    record_sent_clause(&tracker, "Mệnh đề một.", 0, 2);
    record_sent_clause(&tracker, "Mệnh đề hai.", 2, 5);
    tracker.mark_tts_finished();

    let (stt, _) = fake_stt(Some(""));
    let (resume_tts, spoken_clauses) = recording_resume_tts(Duration::ZERO);
    let (sp_tx, mut sp_rx) = mpsc::channel::<VoiceFrame>(64);
    let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
    let (handle, actor) = WebRTCActor::new(
        build_test_app_state(),
        VoiceOutbound::new(sp_tx, ct_tx),
        "n76-empty-sustained".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let mut state_rx = handle.subscribe_state_transitions();
    let actor_task = tokio::spawn(
        actor
            .with_barge_in_hold(HOLD)
            .with_state_for_test(PipelineState::TtsSpeaking)
            .with_tracker_for_test(tracker)
            .with_stop_stt_for_test(stt)
            .with_resume_tts_for_test(resume_tts)
            .run(),
    );
    handle.on_vad_start().unwrap();
    handle.on_speech_sustained().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
        .await
        .expect("OP_FLUSH timeout");
    handle.on_vad_end(vec![0.05f32; 6_400]).unwrap();
    tokio::time::timeout(Duration::from_secs(2), sp_rx.recv())
        .await
        .expect("phải nói tiếp")
        .expect("speaker closed");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        *spoken_clauses.lock().unwrap(),
        vec!["Mệnh đề một.".to_string(), "Mệnh đề hai.".to_string()]
    );
    let mut states = Vec::new();
    while let Ok(st) = state_rx.try_recv() {
        states.push(st);
    }
    assert!(!states.contains(&PipelineState::LlmGenerating));
    actor_task.abort();
}

/// Tương thích N23: phần sẽ đọc lại sau ngắt lời giả KHÔNG bị tính là "đã nghe"
/// trước khi client gửi `AckPlaying`; và nếu bị ngắt THẬT lần 2 giữa pha nói tiếp,
/// checkpoint được đồng bộ chính xác tới đúng các mệnh đề đã nghe (không trùng, không thiếu).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn k274_n23_compatibility_unacked_resumed_clauses_excluded_and_second_barge_in_reconciles() {
    let state_shared = build_test_app_state();
    let thread_id = "n76-n23-compat";
    let full = "Mệnh đề một. Mệnh đề hai. Mệnh đề ba.";
    let cp = SqliteCheckpointer::new(
        Arc::new(state_shared.db.clone()),
        state_shared.crypto.clone(),
    );
    let mut initial_state = AgentState::default();
    initial_state
        .messages
        .push(json!({ "role": "user", "content": "Kể chuyện đi" }));
    initial_state
        .messages
        .push(json!({ "role": "assistant", "content": full }));
    initial_state.current_node = "__END__".to_string();
    cp.save_checkpoint(thread_id, &initial_state).await.unwrap();

    let tracker = SpokenTracker::new();
    record_sent_clause(&tracker, "Mệnh đề một.", 0, 2);
    record_sent_clause(&tracker, "Mệnh đề hai.", 2, 5);
    record_sent_clause(&tracker, "Mệnh đề ba.", 5, 8);
    tracker.mark_tts_finished();
    tracker.record_turn_completed(None, None);

    let (stt, _) = fake_stt(Some("Được rồi."));
    // Trì hoãn nhẹ từng mệnh đề phát lại để kịp kiểm `heard_reply` trước khi client ack và kịp ngắt lần 2.
    let (resume_tts, spoken_clauses) = recording_resume_tts(Duration::from_millis(80));
    let observed_tracker: Arc<Mutex<Option<SpokenTracker>>> = Arc::new(Mutex::new(None));
    let obs_clone = Arc::clone(&observed_tracker);
    let obs: ResumeTrackerObserver = Arc::new(move |t| {
        *obs_clone.lock().unwrap() = Some(t);
    });

    let (sp_tx, mut sp_rx) = mpsc::channel::<VoiceFrame>(128);
    let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
    let (handle, actor) = WebRTCActor::new(
        Arc::clone(&state_shared),
        VoiceOutbound::new(sp_tx, ct_tx),
        thread_id.to_string(),
        Arc::new(Mutex::new(None)),
    );
    let actor_task = tokio::spawn(
        actor
            .with_barge_in_hold(HOLD)
            .with_state_for_test(PipelineState::TtsSpeaking)
            .with_tracker_for_test(tracker)
            .with_stop_stt_for_test(stt)
            .with_resume_tts_for_test(resume_tts)
            .with_resume_tracker_observer_for_test(obs)
            .run(),
    );

    // 1. Người dùng mới nghe xong Mệnh đề một (seq 1)
    handle.on_ack_playing(0, 1).unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;

    // 2. Ngắt lời giả ("Được rồi.") -> nói tiếp Mệnh đề hai & Mệnh đề ba
    handle.on_vad_start().unwrap();
    handle.on_speech_sustained().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
        .await
        .expect("OP_FLUSH 1 timeout");
    handle.on_vad_end(vec![0.05f32; 8_000]).unwrap();

    // Đợi khung loa đầu tiên của Mệnh đề hai (gồm 2 khung: seq 1 và seq 2)
    let f1 = tokio::time::timeout(Duration::from_secs(2), sp_rx.recv())
        .await
        .expect("resumed frame 1")
        .unwrap();
    let f2 = tokio::time::timeout(Duration::from_secs(2), sp_rx.recv())
        .await
        .expect("resumed frame 2")
        .unwrap();
    assert_eq!(f1.seq_id, 1);
    assert_eq!(f2.seq_id, 2);

    // BẤT BIẾN N23: trước khi client gửi AckPlaying(seq 2), phần sẽ đọc lại (Mệnh đề hai)
    // TUYỆT ĐỐI KHÔNG được tính là "đã nghe".
    let resumed_tracker = observed_tracker
        .lock()
        .unwrap()
        .clone()
        .expect("phải nhận được tracker của pha nói tiếp");
    let before_ack = resumed_tracker
        .heard_reply()
        .expect("phải vẫn giữ Mệnh đề một");
    assert_eq!(before_ack.clauses, 1);
    assert_eq!(before_ack.message["content"], "Mệnh đề một.");

    // 3. Client xác nhận đã nghe xong Mệnh đề hai (seq 2 ở session mới), sau đó bị ngắt THẬT trước khi ack Mệnh đề ba
    let resumed_sid = handle.current_turn_epoch();
    handle.on_ack_playing(resumed_sid, 2).unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let after_ack = resumed_tracker
        .heard_reply()
        .expect("sau ack seq 2 phải có 2 mệnh đề");
    assert_eq!(after_ack.clauses, 2);
    assert_eq!(after_ack.message["content"], "Mệnh đề một. Mệnh đề hai.");

    // Ngắt thật lần 2 (on_interrupted) trước khi ack Mệnh đề ba
    handle.on_interrupted().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
        .await
        .expect("OP_FLUSH 2 timeout");

    // Checkpoint phải được cập nhật thành đúng 2 mệnh đề đã nghe (không lặp Mệnh đề một, không chứa Mệnh đề ba)
    let mut reconciled = None;
    for _ in 0..80 {
        let saved = cp.load_checkpoint(thread_id).await.unwrap().unwrap();
        if saved.messages.len() == 2 && saved.messages[1]["content"] == "Mệnh đề một. Mệnh đề hai."
        {
            reconciled = Some(saved);
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let saved =
        reconciled.expect("checkpoint sau ngắt thật lần 2 phải chứa đúng 2 mệnh đề đã nghe");
    assert_eq!(saved.context[INTERRUPTED_TURN_KEY]["clauses"], 2);
    assert!(
        !spoken_clauses
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("Mệnh đề một")),
        "không bao giờ đọc lại Mệnh đề một đã nghe"
    );

    actor_task.abort();
}

/// Biên an toàn K40 §3.1: lời quá dài (> 1 200 ms) hoặc quá hạn cửa sổ 2,5 s KHÔNG được nói tiếp.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn k274_duration_cap_and_window_expiry_prevent_false_resume() {
    // 1. Thời lượng > 1 200 ms (1 500 ms = 24 000 mẫu @ 16 kHz) -> không nói tiếp (vào đường lượt thật)
    let tracker1 = SpokenTracker::new();
    record_sent_clause(&tracker1, "Mệnh đề một.", 0, 2);
    tracker1.mark_tts_finished();

    let (stt1, _) = fake_stt(Some("hiểu rồi"));
    let (resume_tts1, spoken1) = recording_resume_tts(Duration::ZERO);
    let (sp_tx1, mut sp_rx1) = mpsc::channel::<VoiceFrame>(64);
    let (ct_tx1, mut ct_rx1) = mpsc::channel::<VoiceFrame>(64);
    let (handle1, actor1) = WebRTCActor::new(
        build_test_app_state(),
        VoiceOutbound::new(sp_tx1, ct_tx1),
        "n76-too-long".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let task1 = tokio::spawn(
        actor1
            .with_barge_in_hold(HOLD)
            .with_state_for_test(PipelineState::TtsSpeaking)
            .with_tracker_for_test(tracker1)
            .with_stop_stt_for_test(stt1)
            .with_resume_tts_for_test(resume_tts1)
            .run(),
    );
    handle1.on_vad_start().unwrap();
    handle1.on_speech_sustained().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx1.recv())
        .await
        .expect("OP_FLUSH timeout");
    handle1.on_vad_end(vec![0.05f32; 24_000]).unwrap(); // 1 500 ms > 1 200 ms
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert!(
        spoken1.lock().unwrap().is_empty(),
        "lời dài > 1 200 ms không được kích nói tiếp"
    );
    assert!(sp_rx1.try_recv().is_err());
    task1.abort();

    // 2. Quá hạn cửa sổ resume (20 ms trong test) -> giữ huỷ về Idle, không nói tiếp
    let tracker2 = SpokenTracker::new();
    record_sent_clause(&tracker2, "Mệnh đề một.", 0, 2);
    tracker2.mark_tts_finished();

    let (stt2, _) = fake_stt(Some("hiểu rồi"));
    let (resume_tts2, spoken2) = recording_resume_tts(Duration::ZERO);
    let (sp_tx2, mut sp_rx2) = mpsc::channel::<VoiceFrame>(64);
    let (ct_tx2, mut ct_rx2) = mpsc::channel::<VoiceFrame>(64);
    let (handle2, actor2) = WebRTCActor::new(
        build_test_app_state(),
        VoiceOutbound::new(sp_tx2, ct_tx2),
        "n76-expired".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let task2 = tokio::spawn(
        actor2
            .with_barge_in_hold(HOLD)
            .with_state_for_test(PipelineState::TtsSpeaking)
            .with_tracker_for_test(tracker2)
            .with_stop_stt_for_test(stt2)
            .with_resume_tts_for_test(resume_tts2)
            .with_resume_window_for_test(Duration::from_millis(20))
            .run(),
    );
    handle2.on_vad_start().unwrap();
    handle2.on_speech_sustained().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), ct_rx2.recv())
        .await
        .expect("OP_FLUSH timeout");
    tokio::time::sleep(Duration::from_millis(50)).await; // vượt cửa sổ 20 ms
    handle2.on_vad_end(vec![0.05f32; 8_000]).unwrap();
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert_eq!(handle2.state(), PipelineState::Idle);
    assert!(
        spoken2.lock().unwrap().is_empty(),
        "quá hạn cửa sổ resume không được nói tiếp"
    );
    assert!(sp_rx2.try_recv().is_err());
    task2.abort();
}

fn linear_resample_to_16k(samples: &[f32], src_rate: u32) -> Vec<f32> {
    if samples.is_empty() || src_rate == 0 {
        return Vec::new();
    }
    if src_rate == 16_000 {
        return samples.to_vec();
    }
    let ratio = src_rate as f64 / 16_000.0;
    let out_len = ((samples.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - idx as f64) as f32;
        let s0 = samples[idx];
        let s1 = samples.get(idx + 1).copied().unwrap_or(s0);
        out.push(s0 + (s1 - s0) * frac);
    }
    out
}

fn trim_dead_silence_k40(samples_16k: &[f32]) -> Vec<f32> {
    const THRESH: f32 = 0.008;
    const MARGIN: usize = 512; // 32 ms @ 16 kHz
    let Some(first) = samples_16k.iter().position(|s| s.abs() >= THRESH) else {
        return samples_16k.to_vec();
    };
    let last = samples_16k
        .iter()
        .rposition(|s| s.abs() >= THRESH)
        .unwrap_or(first);
    let start = first.saturating_sub(MARGIN);
    let end = (last + 1 + MARGIN).min(samples_16k.len());
    samples_16k[start..end].to_vec()
}

/// K274 (điều kiện 3): chạy lại đủ 32 clip K40 (12 tiếng đệm + 4 lệnh dừng × Piper & VieNeu)
/// qua đường thật trên WIN1 (Silero VAD v6 + Parakeet-vi + `WebRTCActor`).
/// Không ghi WAV ra đĩa; chỉ tổng hợp trong RAM rồi đo và in bảng.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires local ONNX models in models/ (Silero VAD v6, Parakeet-vi, Piper, VieNeu)"]
async fn k274_k40_32_clips_real_path_benchmark() {
    use liva_native_core::stt::parakeet::ParakeetVi;
    use liva_native_core::tts::piper::PiperVoice;
    use liva_native_core::tts::vieneu::VieNeuVoice;
    use liva_native_core::webrtc::vad::{VadConfig, VadEngine, VadEvent};
    use std::path::PathBuf;
    use std::time::Instant;

    let models_dir = std::env::var("LIVA_MODELS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../models"));

    let mut piper = PiperVoice::load(models_dir.join("piper/vi_VN-vais1000-medium.onnx"))
        .expect("load Piper vi_VN-vais1000-medium");
    let mut vieneu =
        VieNeuVoice::load(&models_dir.join("vieneu"), None).expect("load VieNeu-TTS v3 Turbo");
    let vad_cfg = VadConfig::from_env();
    let mut vad =
        VadEngine::new(models_dir.join("silero_vad_v6.onnx"), vad_cfg).expect("load Silero VAD v6");
    let parakeet = Arc::new(Mutex::new(
        ParakeetVi::load(
            &models_dir.join("parakeet_vi.onnx"),
            &models_dir.join("parakeet_vi_vocab.json"),
        )
        .expect("load Parakeet-vi"),
    ));

    let corpus: &[(&str, &str)] = &[
        ("ừ", "filler"),
        ("ừm", "filler"),
        ("ờ", "filler"),
        ("à", "filler"),
        ("dạ", "filler"),
        ("vâng", "filler"),
        ("rồi", "filler"),
        ("hiểu rồi", "filler"),
        ("thế à", "filler"),
        ("vậy hả", "filler"),
        ("được rồi", "filler"),
        ("ok", "filler"),
        ("dừng", "stop_cmd"),
        ("thôi", "stop_cmd"),
        ("khoan đã", "stop_cmd"),
        ("chờ chút", "stop_cmd"),
    ];

    println!(
        "| # | Nhóm | Cụm | TTS | Dài (ms) | VAD (khung/ms) | N24? | Parakeet bản cuối | STT (ms) | Quyết định (ms) | Kết quả |"
    );
    println!("|---:|---|---|---|---:|---:|:---:|---|---:|---:|---|");

    let mut row_idx = 0usize;
    for &(phrase, group) in corpus {
        for tts_name in ["Piper", "VieNeu"] {
            row_idx += 1;
            let (raw, sr) = if tts_name == "Piper" {
                let (pcm, _) = piper.synthesize(phrase).expect("piper synthesize");
                (pcm, piper.sample_rate())
            } else {
                let (pcm, _) = vieneu.synthesize(phrase).expect("vieneu synthesize");
                (pcm, 48_000u32)
            };

            let pcm_16k = linear_resample_to_16k(&raw, sr);
            let trimmed = trim_dead_silence_k40(&pcm_16k);
            let trimmed_ms = (trimmed.len() as u64 * 1_000) / 16_000;

            let mut padded = Vec::with_capacity(2_560 + trimmed.len() + 10_240);
            padded.extend(std::iter::repeat_n(0.0f32, 2_560)); // 160 ms head
            padded.extend_from_slice(&trimmed);
            padded.extend(std::iter::repeat_n(0.0f32, 10_240)); // 640 ms tail

            // Chạy Silero VAD v6 thật từng khung 512 mẫu (32 ms)
            vad.reset();
            let mut saw_start = false;
            let mut saw_sustained = false;
            let mut saw_end = false;
            let mut speech_frames = 0usize;
            for chunk in padded.chunks(vad_cfg.frame_size) {
                if chunk.len() < vad_cfg.frame_size {
                    break;
                }
                let evs = vad.process_audio(chunk).expect("vad process");
                if vad.last_confidence() >= vad_cfg.threshold {
                    speech_frames += 1;
                }
                for (ev, _) in evs {
                    match ev {
                        VadEvent::SpeechStart => saw_start = true,
                        VadEvent::SpeechSustained { .. } => saw_sustained = true,
                        VadEvent::SpeechEnd => saw_end = true,
                        _ => {}
                    }
                }
            }
            let vad_ms = speech_frames * 32;

            // Dựng WebRTCActor thật ở trạng thái TtsSpeaking với Parakeet-vi thật
            let tracker = SpokenTracker::new();
            record_sent_clause(&tracker, "Mệnh đề một đã nghe xong.", 0, 2);
            record_sent_clause(&tracker, "Mệnh đề hai đang nói dở.", 2, 5);
            record_sent_clause(&tracker, "Mệnh đề ba chưa kịp nói.", 5, 8);
            tracker.mark_tts_finished();

            let last_stt: Arc<Mutex<Option<(String, u64)>>> = Arc::new(Mutex::new(None));
            let last_stt_c = Arc::clone(&last_stt);
            let pk_c = Arc::clone(&parakeet);
            let stt_fn: StopStt = Arc::new(move |audio: &[f32]| {
                let t0 = Instant::now();
                let txt = pk_c.lock().unwrap().transcribe(audio)?;
                let ms = t0.elapsed().as_millis() as u64;
                *last_stt_c.lock().unwrap() = Some((txt.clone(), ms));
                Ok(Some(txt))
            });

            let (resume_tts, spoken_clauses) = recording_resume_tts(Duration::ZERO);
            let (sp_tx, _sp_rx) = mpsc::channel::<VoiceFrame>(128);
            let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
            let (handle, actor) = WebRTCActor::new(
                build_test_app_state(),
                VoiceOutbound::new(sp_tx, ct_tx),
                format!("k274-real-{row_idx}"),
                Arc::new(Mutex::new(None)),
            );
            let actor_task = tokio::spawn(
                actor
                    .with_barge_in_hold(HOLD)
                    .with_state_for_test(PipelineState::TtsSpeaking)
                    .with_tracker_for_test(tracker)
                    .with_stop_stt_for_test(stt_fn)
                    .with_resume_tts_for_test(resume_tts)
                    .run(),
            );

            handle.on_ack_playing(0, 2).unwrap();
            tokio::time::sleep(Duration::from_millis(10)).await;
            let before_sid = handle.current_turn_epoch();

            let mut flushed = false;
            let decision_ms: u64;
            if saw_start {
                handle.on_vad_start().unwrap();
                if saw_sustained {
                    handle.on_speech_sustained().unwrap();
                    if let Ok(Some(f)) =
                        tokio::time::timeout(Duration::from_secs(2), ct_rx.recv()).await
                        && f.op_code == OP_FLUSH
                    {
                        flushed = true;
                    }
                }
                let t_dec = Instant::now();
                if saw_end || saw_start {
                    handle.on_vad_end(padded.clone()).unwrap();
                }
                // Chờ Parakeet chạy xong + actor xử lý SttCompleted / StopCheckResult
                let deadline = Instant::now() + Duration::from_secs(4);
                while Instant::now() < deadline {
                    if last_stt.lock().unwrap().is_some() {
                        tokio::time::sleep(Duration::from_millis(45)).await;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                decision_ms = t_dec.elapsed().as_millis() as u64;
                while let Ok(f) = ct_rx.try_recv() {
                    if f.op_code == OP_FLUSH {
                        flushed = true;
                    }
                }
            } else {
                decision_ms = 0;
            }

            let resumed = spoken_clauses.lock().unwrap().clone();
            let after_sid = handle.current_turn_epoch();
            let after_state = handle.state();
            let (transcript, stt_ms) = last_stt
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| (String::new(), 0));

            let outcome =
                if !flushed && after_sid == before_sid && after_state == PipelineState::TtsSpeaking
                {
                    "đi tiếp"
                } else if resumed.len() == 2 && resumed[0] == "Mệnh đề hai đang nói dở." {
                    "nói tiếp"
                } else {
                    "huỷ"
                };

            // Bất biến an toàn N35/K40: lệnh dừng thật KHÔNG BAO GIỜ được "nói tiếp"
            if group == "stop_cmd" {
                assert_ne!(
                    outcome, "nói tiếp",
                    "lệnh dừng thật '{phrase}' ({tts_name}) bị nói tiếp nhầm! transcript={transcript:?}"
                );
            }

            println!(
                "| {row_idx} | {group} | {phrase} | {tts_name} | {trimmed_ms} | {speech_frames}f ({vad_ms} ms) | {} | `{transcript}` | {stt_ms} | {decision_ms} | **{outcome}** |",
                if saw_sustained { "Có" } else { "Không" }
            );

            actor_task.abort();
        }
    }
}

/// Tiếng được gửi từng đoạn khi câu còn đang tổng hợp, nên ngắt lời có thể rơi vào GIỮA câu, lúc
/// chưa biết gói cuối. Câu đó phải còn trong phần nói tiếp, không được biến mất.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ngat_loi_giua_luc_gui_tieng_van_giu_cau_dang_noi() {
    let tracker = SpokenTracker::new();
    record_sent_clause(&tracker, "Mệnh đề một đã nghe xong.", 0, 2);
    record_sent_clause(&tracker, "Mệnh đề hai đang nói dở.", 2, 5);

    let (stt, _) = fake_stt(Some("dạ"));
    // 10 s tiếng cho hàng đợi 2 gói: bên gửi kẹt giữa câu tới khi bị ngắt.
    let long_tts: ResumeTts = Arc::new(|_| Ok((vec![0.05; 160_000], 16_000)));
    let resumed = Arc::new(Mutex::new(None::<SpokenTracker>));
    let seen = Arc::clone(&resumed);
    let observer: ResumeTrackerObserver = Arc::new(move |t| {
        seen.lock().unwrap().get_or_insert(t);
    });
    let (sp_tx, mut sp_rx) = mpsc::channel::<VoiceFrame>(2);
    let (ct_tx, mut ct_rx) = mpsc::channel::<VoiceFrame>(64);
    let (handle, actor) = WebRTCActor::new(
        build_test_app_state(),
        VoiceOutbound::new(sp_tx, ct_tx).with_speaker_backpressure_timeout(Duration::from_secs(10)),
        "ngat-giua-cau".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let actor_task = tokio::spawn(
        actor
            .with_barge_in_hold(HOLD)
            .with_state_for_test(PipelineState::TtsSpeaking)
            .with_tracker_for_test(tracker)
            .with_stop_stt_for_test(stt)
            .with_resume_tts_for_test(long_tts)
            .with_resume_tracker_observer_for_test(observer)
            .run(),
    );
    handle.on_ack_playing(0, 2).unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;
    handle.on_vad_start().unwrap();
    handle.on_speech_sustained().unwrap();
    handle.on_vad_end(vec![0.05f32; 8_000]).unwrap();
    let first = tokio::time::timeout(Duration::from_secs(2), sp_rx.recv())
        .await
        .expect("phải nói tiếp")
        .expect("speaker closed");
    assert_eq!(first.op_code, OP_SPEAKER_OUT);

    // Ngắt lần hai khi câu mới gửi được vài gói trên tổng số 100.
    while ct_rx.try_recv().is_ok() {}
    handle.on_vad_start().unwrap();
    handle.on_speech_sustained().unwrap();
    tokio::time::timeout(Duration::from_secs(2), ct_rx.recv())
        .await
        .expect("OP_FLUSH timeout")
        .expect("control closed");

    let resumed = resumed.lock().unwrap().clone().expect("có pha nói tiếp");
    assert!(!resumed.all_clauses_heard());
    assert_eq!(
        resumed.split_for_resume(),
        (
            vec!["Mệnh đề một đã nghe xong.".to_string()],
            vec!["Mệnh đề hai đang nói dở.".to_string()]
        )
    );
    actor_task.abort();
}
