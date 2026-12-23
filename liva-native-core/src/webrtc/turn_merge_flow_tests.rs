//! Ghép câu nói tiếp vào lượt vừa chốt khi Lyra chưa phát tiếng (`webrtc::turn_merge`).
//! Không cần model: STT, LLM, TTS đều là bản giả.

use super::frame::{OP_SPEAKER_OUT, VoiceFrame};
use super::pipeline::{
    PipelineState, TestTtsAudio, TestVoiceHooks, VoiceOutbound, WebRTCActor, WebRTCPipelineHandle,
    aec_render_pacing_tests::build_minimal_test_app_state,
};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

const FIRST: f32 = 0.1;
const NEXT: f32 = 0.2;
const FILLER: f32 = 0.3;
const STOP: f32 = 0.4;

struct Rig {
    handle: WebRTCPipelineHandle,
    /// Mọi lần chuyển trạng thái: thăm dò định kỳ thì lỡ mất trạng thái ngắn.
    states: tokio::sync::broadcast::Receiver<PipelineState>,
    task: tokio::task::JoinHandle<()>,
    speaker: mpsc::Receiver<VoiceFrame>,
    _control: mpsc::Receiver<VoiceFrame>,
    events: mpsc::Receiver<String>,
    /// Câu hỏi tới model, theo thứ tự.
    asked: Arc<Mutex<Vec<String>>>,
}

/// Bản chép theo biên độ có trong đoạn âm thanh, để thấy được đoạn ghép gồm những gì.
fn transcript(audio: &[f32]) -> Option<String> {
    let has = |level: f32| audio.iter().any(|s| (s - level).abs() < 1e-6);
    match (has(FIRST), has(NEXT)) {
        (true, true) => Some("tính tổng từ một tới một trăm".into()),
        (true, false) => Some("tính tổng từ một tới".into()),
        (false, true) => Some("một trăm đi nhé".into()),
        _ if has(STOP) => Some("dừng lại".into()),
        _ if has(FILLER) => Some("ừ".into()),
        _ => None,
    }
}

fn rig(enabled: bool, tts_delay: Duration) -> Rig {
    let (speaker_tx, speaker) = mpsc::channel(256);
    let (control_tx, control) = mpsc::channel(64);
    let (event_tx, events) = mpsc::channel(256);
    let (handle, actor) = WebRTCActor::new(
        build_minimal_test_app_state(),
        VoiceOutbound::new(speaker_tx, control_tx).with_text_events(event_tx),
        "ghep-luot".to_string(),
        Arc::new(Mutex::new(None)),
    );
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&asked);
    let hooks = TestVoiceHooks {
        stt: Some(Arc::new(|audio: &[f32]| Ok(transcript(audio)))),
        llm: Some(Arc::new(move |text: &str| {
            log.lock().unwrap().push(text.to_string());
            Ok(vec![format!("Trả lời cho {text}.")])
        })),
        tts: Some(Arc::new(|_: &str| {
            Ok(TestTtsAudio {
                samples: vec![0.02; 3_200],
                sample_rate: 16_000,
                phonemes: None,
            })
        })),
        tts_chunk_delay: Some(tts_delay),
        ..Default::default()
    };
    let task = tokio::spawn(
        actor
            .with_barge_in_hold(Duration::from_millis(300))
            .with_turn_merge(enabled)
            .with_test_hooks(hooks)
            .run(),
    );
    Rig {
        states: handle.subscribe_state_transitions(),
        handle,
        task,
        speaker,
        _control: control,
        events,
        asked,
    }
}

impl Rig {
    async fn wait_for(&mut self, state: PipelineState) {
        let seen = tokio::time::timeout(Duration::from_secs(5), async {
            while self.states.recv().await.unwrap() != state {}
        });
        assert!(seen.await.is_ok(), "không tới {state:?}");
    }

    async fn first_part(&mut self) {
        self.handle.on_vad_start().unwrap();
        self.handle.on_vad_end(vec![FIRST; 8_000]).unwrap();
        self.wait_for(PipelineState::LlmGenerating).await;
    }

    async fn keep_talking(&self, level: f32) {
        self.handle.on_vad_start().unwrap();
        self.handle.on_speech_sustained().unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        self.handle.on_vad_end(vec![level; 8_000]).unwrap();
    }

    fn speaker_epochs(&mut self) -> Vec<u32> {
        let mut epochs: Vec<u32> = std::iter::from_fn(|| self.speaker.try_recv().ok())
            .filter(|f| f.op_code == OP_SPEAKER_OUT)
            .map(|f| u32::from_le_bytes(f.payload[..4].try_into().unwrap()))
            .collect();
        epochs.dedup();
        epochs
    }

    fn user_texts(&mut self) -> Vec<Value> {
        std::iter::from_fn(|| self.events.try_recv().ok())
            .map(|raw| serde_json::from_str::<Value>(&raw).unwrap())
            .filter(|v| v.to_string().contains("voice:user_text"))
            .map(|v| v.get("payload").or_else(|| v.get("data")).cloned().unwrap())
            .collect()
    }

    fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn noi_tiep_truoc_tieng_dau_thanh_mot_luot() {
    let mut rig = rig(true, Duration::from_millis(80));
    rig.first_part().await;
    // Tiếng đầu xong ở 80 ms, người dùng nói tới 250 ms: tiếng phải bị giữ.
    rig.keep_talking(NEXT).await;
    rig.wait_for(PipelineState::TtsSpeaking).await;
    rig.wait_for(PipelineState::Idle).await;

    assert_eq!(
        rig.asked(),
        ["tính tổng từ một tới", "tính tổng từ một tới một trăm"]
    );
    let epochs = rig.speaker_epochs();
    assert_eq!(
        epochs,
        [rig.handle.current_turn_epoch()],
        "chỉ lượt ghép có tiếng"
    );
    let texts = rig.user_texts();
    assert_eq!(texts.len(), 2);
    assert!(texts[0].get("replaces_epoch").is_none());
    assert_eq!(texts[1]["replaces_epoch"], texts[0]["turn_epoch"]);
    assert!(texts[1]["turn_epoch"].as_u64() > texts[0]["turn_epoch"].as_u64());
    rig.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tieng_dem_hoac_khong_ra_chu_thi_van_tra_loi() {
    for level in [FILLER, 0.05] {
        let mut rig = rig(true, Duration::from_millis(80));
        rig.first_part().await;
        let epoch = rig.handle.current_turn_epoch();
        rig.keep_talking(level).await;
        rig.wait_for(PipelineState::TtsSpeaking).await;
        rig.wait_for(PipelineState::Idle).await;
        assert_eq!(rig.asked(), ["tính tổng từ một tới"]);
        assert_eq!(rig.speaker_epochs(), [epoch]);
        rig.task.abort();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tieng_dong_ngan_khong_huy_cau_tra_loi() {
    let mut rig = rig(true, Duration::from_millis(80));
    rig.first_part().await;
    let epoch = rig.handle.current_turn_epoch();
    // Không có `SpeechSustained`: tiếng gõ bàn, đặt cốc.
    rig.handle.on_vad_start().unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    rig.handle.on_vad_end(vec![NEXT; 1_600]).unwrap();
    rig.wait_for(PipelineState::TtsSpeaking).await;
    rig.wait_for(PipelineState::Idle).await;
    assert_eq!(rig.asked().len(), 1);
    assert_eq!(rig.speaker_epochs(), [epoch]);
    rig.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lenh_dung_van_dung_va_khong_ghep() {
    let mut rig = rig(true, Duration::from_millis(80));
    rig.first_part().await;
    rig.keep_talking(STOP).await;
    rig.wait_for(PipelineState::Idle).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(rig.asked().len(), 1);
    assert!(rig.speaker_epochs().is_empty());
    rig.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn da_phat_tieng_hoac_tat_co_thi_la_cau_moi() {
    for enabled in [true, false] {
        let mut rig = rig(
            enabled,
            Duration::from_millis(if enabled { 1 } else { 600 }),
        );
        rig.first_part().await;
        if enabled {
            rig.wait_for(PipelineState::TtsSpeaking).await;
        }
        rig.keep_talking(NEXT).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while rig.asked().len() < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("câu mới phải tới model");
        assert_eq!(rig.asked()[1], "một trăm đi nhé");
        rig.task.abort();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ngat_hai_lan_van_thanh_mot_luot() {
    let mut rig = rig(true, Duration::from_millis(400));
    rig.first_part().await;
    rig.keep_talking(NEXT).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while rig.asked().len() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    rig.keep_talking(NEXT).await;
    rig.wait_for(PipelineState::TtsSpeaking).await;
    assert_eq!(rig.asked().len(), 3);
    assert_eq!(rig.speaker_epochs(), [rig.handle.current_turn_epoch()]);
    let texts = rig.user_texts();
    assert_eq!(texts[2]["replaces_epoch"], texts[1]["turn_epoch"]);
    rig.task.abort();
}
