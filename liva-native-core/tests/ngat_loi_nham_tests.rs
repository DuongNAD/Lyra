//! Tiếng động trong phòng (đặt hộp sữa xuống bàn) không được huỷ lượt lúc Lyra đang bận
//! hoặc loa còn phát. VAD chỉ báo `SpeechStart` rồi `SpeechEnd`, không có `SpeechSustained`.

use liva_native_core::agent::graph::SpokenTracker;
use liva_native_core::crypto::EncryptionEngine;
use liva_native_core::webrtc::frame::{OP_FLUSH, VoiceFrame};
use liva_native_core::webrtc::pipeline::{
    PipelineEvent, PipelineState, ResumeTts, StopStt, VoiceOutbound, WebRTCActor,
    WebRTCPipelineHandle, record_sent_clause,
};
use liva_native_core::webrtc::vad::DEFAULT_BARGE_IN_MIN_MS;
use liva_native_core::{AppState, db, stt, tts};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

const HOLD: Duration = Duration::from_millis(DEFAULT_BARGE_IN_MIN_MS);
const BAN: [PipelineState; 3] = [
    PipelineState::SttProcessing,
    PipelineState::LlmGenerating,
    PipelineState::TtsSpeaking,
];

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
        crypto: EncryptionEngine::new("00000000000000000000000000000000"),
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

fn nghe_ra(chu: &'static str) -> StopStt {
    Arc::new(move |_| Ok(Some(chu.to_string())))
}

struct May {
    handle: WebRTCPipelineHandle,
    control: mpsc::Receiver<VoiceFrame>,
    _speaker: mpsc::Receiver<VoiceFrame>,
    doc_lai: Arc<Mutex<Vec<String>>>,
}

fn ghi_lai(cau: Arc<Mutex<Vec<String>>>) -> ResumeTts {
    Arc::new(move |c: &str| {
        cau.lock().unwrap().push(c.to_string());
        Ok((vec![0.02f32; 3_200], 16_000))
    })
}

fn dung_may(state: PipelineState, chu: &'static str) -> May {
    dung_may_loa(state, chu, Arc::new(AtomicBool::new(false)))
}

fn dung_may_loa(state: PipelineState, chu: &'static str, loa: Arc<AtomicBool>) -> May {
    let (speaker_tx, speaker) = mpsc::channel::<VoiceFrame>(128);
    let (control_tx, control) = mpsc::channel::<VoiceFrame>(64);
    let (handle, actor) = WebRTCActor::new(
        build_test_app_state(),
        VoiceOutbound::new(speaker_tx, control_tx),
        "ngat-loi-nham".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let doc_lai = Arc::new(Mutex::new(Vec::new()));
    tokio::spawn(
        actor
            .with_barge_in_hold(HOLD)
            .with_state_for_test(state)
            .with_stop_stt_for_test(nghe_ra(chu))
            .with_tracker_for_test({
                let t = SpokenTracker::new();
                record_sent_clause(&t, "Câu đang đọc.", 0, 3);
                t.mark_tts_finished();
                t
            })
            .with_resume_tts_for_test(ghi_lai(Arc::clone(&doc_lai)))
            .with_speaker_playing(Arc::new(move || loa.load(Ordering::SeqCst)))
            .run(),
    );
    May {
        handle,
        control,
        _speaker: speaker,
        doc_lai,
    }
}

async fn cho(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tieng_dong_ngan_luc_dang_ban_khong_huy_luot() {
    for state in BAN {
        let mut may = dung_may(state, "");
        may.handle.on_vad_start().unwrap();
        cho(20).await;
        may.handle.on_vad_end(vec![0.05f32; 3_200]).unwrap();
        cho(150).await;
        assert!(may.control.try_recv().is_err(), "{state:?}: có OP_FLUSH");
        assert_eq!(may.handle.current_turn_epoch(), 0, "{state:?}: lượt bị huỷ");
        assert_eq!(may.handle.state(), state);
    }
}

/// Lõi đã gửi hết tiếng và về `Idle` nhưng loa còn đọc.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_loa_con_phat_tieng_dong_khong_cat_loa() {
    let loa = Arc::new(AtomicBool::new(true));
    let mut may = dung_may_loa(PipelineState::Idle, "", loa);
    may.handle.on_vad_start().unwrap();
    cho(20).await;
    may.handle.on_vad_end(vec![0.05f32; 3_200]).unwrap();
    cho(150).await;
    assert!(may.control.try_recv().is_err(), "loa bị cắt");
    assert_eq!(may.handle.state(), PipelineState::Idle);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_loa_con_phat_tieng_noi_that_cat_ngay() {
    let loa = Arc::new(AtomicBool::new(true));
    let mut may = dung_may_loa(PipelineState::Idle, "", loa);
    may.handle.on_vad_start().unwrap();
    may.handle.on_speech_sustained().unwrap();
    cho(100).await;
    assert_eq!(may.control.try_recv().unwrap().op_code, OP_FLUSH);
}

/// Đang nghĩ: đoạn đủ ngưỡng 0,3 giây nhưng dứt rồi và không ra chữ (đóng cửa, ho).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dang_nghi_tieng_dong_dai_khong_ra_chu_khong_huy_luot() {
    for chu in ["", "ừ"] {
        let mut may = dung_may(PipelineState::LlmGenerating, chu);
        may.handle.on_vad_start().unwrap();
        may.handle.on_speech_sustained().unwrap();
        cho(100).await;
        may.handle.on_vad_end(vec![0.05f32; 6_400]).unwrap();
        cho(1_000).await;
        assert!(may.control.try_recv().is_err(), "{chu:?}: có OP_FLUSH");
        assert_eq!(may.handle.current_turn_epoch(), 0, "{chu:?}");
        assert_eq!(may.handle.state(), PipelineState::LlmGenerating);
    }
}

/// Kéo ghế, ho, TV dài hơn 0,72 giây lúc đang nghĩ: không hẹn giờ nào được huỷ lượt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dang_nghi_tieng_dong_keo_dai_khong_mat_cau_tra_loi() {
    for state in [PipelineState::SttProcessing, PipelineState::LlmGenerating] {
        let mut may = dung_may(state, "");
        may.handle.on_vad_start().unwrap();
        may.handle.on_speech_sustained().unwrap();
        cho(1_500).await;
        assert!(may.control.try_recv().is_err(), "{state:?}: huỷ giữa chừng");
        may.handle.on_vad_end(vec![0.05f32; 24_000]).unwrap();
        cho(200).await;
        assert!(may.control.try_recv().is_err(), "{state:?}");
        assert_eq!(may.handle.current_turn_epoch(), 0, "{state:?}");
        assert_eq!(may.handle.state(), state);
    }
}

/// TTS bắt đầu khi đoạn đã đủ ngưỡng còn mở: nhường lời, không ra chữ thì đọc lại.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tts_bat_dau_khi_nguoi_dung_con_noi() {
    let mut may = dung_may(PipelineState::LlmGenerating, "");
    may.handle.on_vad_start().unwrap();
    may.handle.on_speech_sustained().unwrap();
    cho(50).await;
    may.handle
        .event_tx
        .send(PipelineEvent::TtsSpeaking { session_id: 0 })
        .await
        .unwrap();
    cho(100).await;
    assert_eq!(may.control.try_recv().unwrap().op_code, OP_FLUSH);
    assert_eq!(may.handle.state(), PipelineState::VadStart);
    may.handle.on_vad_end(vec![0.05f32; 24_000]).unwrap();
    cho(200).await;
    assert_eq!(
        *may.doc_lai.lock().unwrap(),
        vec!["Câu đang đọc.".to_string()]
    );
}

/// Tiếng động ngắn khi đang nghĩ, TTS bắt đầu lúc đoạn chờ còn mở: vẫn đọc bình thường.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tts_bat_dau_khi_tieng_dong_ngan_con_mo() {
    let mut may = dung_may(PipelineState::LlmGenerating, "");
    may.handle.on_vad_start().unwrap();
    may.handle
        .event_tx
        .send(PipelineEvent::TtsSpeaking { session_id: 0 })
        .await
        .unwrap();
    cho(50).await;
    may.handle.on_vad_end(vec![0.05f32; 3_200]).unwrap();
    cho(150).await;
    assert!(may.control.try_recv().is_err());
    assert_eq!(may.handle.state(), PipelineState::TtsSpeaking);
}

/// Ngập ngừng rồi nói tiếp ngay khi lượt vừa vào STT: câu thứ hai thành lượt mới.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cau_noi_tiep_luc_dang_nghi_khong_bi_mat() {
    for state in [PipelineState::SttProcessing, PipelineState::LlmGenerating] {
        let mut may = dung_may(state, "cho tôi hỏi giá vé đi Huế");
        may.handle.on_vad_start().unwrap();
        may.handle.on_speech_sustained().unwrap();
        may.handle.on_vad_end(vec![0.05f32; 24_000]).unwrap();
        cho(200).await;
        assert_eq!(
            may.control.try_recv().unwrap().op_code,
            OP_FLUSH,
            "{state:?}"
        );
        assert!(may.handle.current_turn_epoch() > 0, "{state:?}");
        assert_ne!(may.handle.state(), state, "câu thứ hai không được xử lý");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lenh_dung_ngan_van_dung_khi_dang_ban() {
    for state in BAN {
        let mut may = dung_may(state, "Dừng.");
        may.handle.on_vad_start().unwrap();
        may.handle.on_vad_end(vec![0.05f32; 4_800]).unwrap();
        cho(150).await;
        assert_eq!(
            may.control.try_recv().unwrap().op_code,
            OP_FLUSH,
            "{state:?}"
        );
        assert_eq!(may.handle.state(), PipelineState::Idle, "{state:?}");
    }
}

/// STT thật trả rỗng cho một từ đơn thiếu im lặng: đoạn kiểm lệnh dừng phải được đệm.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn doan_kiem_lenh_dung_duoc_dem_im_lang() {
    for sustained in [false, true] {
        let thay = Arc::new(Mutex::new(0usize));
        let ghi = Arc::clone(&thay);
        let (speaker_tx, _speaker) = mpsc::channel::<VoiceFrame>(8);
        let (control_tx, _control) = mpsc::channel::<VoiceFrame>(8);
        let (handle, actor) = WebRTCActor::new(
            build_test_app_state(),
            VoiceOutbound::new(speaker_tx, control_tx),
            "dem-im-lang".to_string(),
            Arc::new(Mutex::new(None)),
        );
        tokio::spawn(
            actor
                .with_barge_in_hold(HOLD)
                .with_state_for_test(PipelineState::LlmGenerating)
                .with_stop_stt_for_test(Arc::new(move |a: &[f32]| {
                    *ghi.lock().unwrap() = a.len();
                    Ok(None)
                }))
                .run(),
        );
        handle.on_vad_start().unwrap();
        if sustained {
            handle.on_speech_sustained().unwrap();
        }
        handle.on_vad_end(vec![0.05f32; 4_800]).unwrap();
        cho(150).await;
        assert_eq!(
            *thay.lock().unwrap(),
            4_800 + 32_000,
            "sustained={sustained}"
        );
    }
}
