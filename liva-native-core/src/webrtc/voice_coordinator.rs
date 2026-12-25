//! voice_coordinator.rs — In-Process Voice and Audio Coordination
//! =============================================================
//! Replaces legacy loopback TCP WebSocket transport with a transport-agnostic
//! in-process voice coordinator for Tauri v2 native IPC Channels.
//!
//! Encapsulates WebRTCActor, Session-scoped DSP (AEC3, GTCRN, VAD), TurnAudioBuffer,
//! Smart-turn classification, WakeGate, and strongly-typed VoiceIpcEvent streaming.

use crate::AppState;
use crate::webrtc::frame::{
    OP_FLUSH, OP_REPLY_CLAUSE, OP_SPEAKER_OUT, OP_VISME, SpeakerEpochGate, VoiceFrame,
    speaker_turn_epoch,
};
use crate::webrtc::pipeline::{PipelineState, VoiceOutbound, WebRTCActor, WebRTCPipelineHandle};
use crate::webrtc::session::{
    TurnAudioAction, TurnAudioBuffer, VoiceSessionAudio, VoiceSessionOptions,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{error, info};

/// Strongly-typed IPC events streamed from native core to frontend UI via Tauri v2 Channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", content = "data")]
pub enum VoiceIpcEvent {
    #[serde(alias = "speaker")]
    Speaker {
        turn_epoch: u32,
        #[serde(default)]
        seq_id: u32,
        sample_rate: u32,
        samples: Vec<f32>,
    },
    #[serde(alias = "viseme")]
    Viseme {
        turn_epoch: u64,
        base_seq_id: u32,
        visemes: serde_json::Value,
    },
    #[serde(alias = "flush")]
    Flush { seq_id: u32 },
    #[serde(alias = "text_event", alias = "textevent")]
    TextEvent {
        event: String,
        payload: serde_json::Value,
    },
}

/// Response returned from `voice_wake_probe` command.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WakeProbeResponse {
    pub matched: bool,
    pub score: Option<f32>,
    pub transcript: String,
    pub tier: String,
    pub seq_id: u32,
}

/// RAM trống tối thiểu để nạp sẵn model. Nạp xong tốn thêm khoảng 2 GB (đo 23/12/2026: 6467 lên
/// 8521 MB), phần còn lại chừa cho máy. Thiếu thì đợi người dùng bắt đầu nói mới nạp.
const WARM_UP_MIN_FREE_RAM_BYTES: u64 = 4 * 1024 * 1024 * 1024;

fn enough_ram_to_warm_up(ram: Option<(u64, u64)>) -> bool {
    ram.is_none_or(|(_, free)| free >= WARM_UP_MIN_FREE_RAM_BYTES)
}

fn ram_now() -> Option<(u64, u64)> {
    #[cfg(test)]
    if let Some(ram) = tests::FAKE_RAM.get() {
        return Some(ram);
    }
    crate::sysinfo::ram_bytes()
}

/// Ước lượng loa còn phát tới khi nào. Lõi gửi tiếng nhanh hơn thời gian thực nên trạng thái đã về
/// `Idle` mà loa vẫn đang đọc nốt phần đã nhận.
#[derive(Default)]
struct PlaybackClock(Mutex<Option<std::time::Instant>>);

impl PlaybackClock {
    /// Loa bắt đầu chậm hơn lúc gửi, và tiếng còn vang trong phòng một chút sau khi tắt.
    const TAIL: Duration = Duration::from_millis(300);

    fn sent(&self, now: std::time::Instant, audio: Duration) {
        if let Ok(mut end) = self.0.lock() {
            *end = Some(end.map_or(now, |e| e.max(now)) + audio);
        }
    }

    fn flushed(&self, now: std::time::Instant) {
        if let Ok(mut end) = self.0.lock()
            && end.is_some()
        {
            // Loa đã bị cắt: không còn đuôi, câu nói ngay sau đó là lượt mới.
            *end = now.checked_sub(Self::TAIL);
        }
    }

    fn is_playing(&self, now: std::time::Instant) -> bool {
        self.0
            .lock()
            .is_ok_and(|end| end.is_some_and(|e| now < e + Self::TAIL))
    }
}

/// Khối mic của người dùng đã bấm mic có gia hạn cổng đánh thức không. Xem
/// [`VoiceCoordinator::ingest_opened_mic_chunk`].
fn mic_keeps_gate_open(state: PipelineState, events: &[crate::webrtc::vad::VadEvent]) -> bool {
    use crate::webrtc::vad::VadEvent;
    let busy = matches!(
        state,
        PipelineState::SttProcessing | PipelineState::LlmGenerating | PipelineState::TtsSpeaking
    );
    !busy
        || events
            .iter()
            .any(|e| matches!(e, VadEvent::SpeechStart | VadEvent::SpeechSustained { .. }))
}

enum DataMessage {
    Speaker(Option<VoiceFrame>),
    Text(Option<String>),
}

const CUP_SPEAKER_BACKPRESSURE_TIMEOUT: Duration = Duration::from_secs(15);

pub type VoiceEventSink = Arc<dyn Fn(VoiceIpcEvent) + Send + Sync>;

/// Kênh truyền media có backpressure thực sự + callback `FLUSH` tức thì cho phiên Cốc (N2/N3).
#[derive(Clone)]
pub struct VoiceAsyncMediaSink {
    pub media_tx: mpsc::Sender<VoiceIpcEvent>,
    pub on_flush: Arc<dyn Fn(u32) + Send + Sync>,
}

/// In-process Voice Coordinator managing WebRTCActor and audio pipeline.
pub struct VoiceCoordinator {
    state: Arc<AppState>,
    pipeline_handle: WebRTCPipelineHandle,
    voice_session: VoiceSessionAudio,
    /// Khoá tuần tự hoá riêng cho đường ingest micro/wake-probe (`LD03-03`) để các khung 16 ms
    /// không chen ngang/đảo thứ tự trong AEC/GTCRN/VAD/`turn_audio` sau khi `liva-desktop`
    /// nhả `VoiceCoordinatorState` trước `.await`; `interrupt()` và `ack_playing()` không lấy khoá này.
    ingest_lock: tokio::sync::Mutex<()>,
    turn_audio: Arc<Mutex<TurnAudioBuffer>>,
    wake_gate: Arc<Mutex<crate::wake::WakeGate>>,
    event_sink: Arc<RwLock<Option<VoiceEventSink>>>,
    playback: Arc<PlaybackClock>,
    actor_handle: tokio::task::JoinHandle<()>,
    forwarder_handle: tokio::task::JoinHandle<()>,
    #[cfg(any(test, feature = "test-voice-hooks"))]
    test_stt_wake: Option<crate::webrtc::pipeline::TestSttHook>,
    #[cfg(any(test, feature = "test-voice-hooks"))]
    on_wake_detected: Option<crate::webrtc::pipeline::TestWakeHitHook>,
}

impl VoiceCoordinator {
    /// Create a new VoiceCoordinator bound to the given AppState and conversation_id.
    pub async fn new(state: Arc<AppState>, conversation_id: String) -> Self {
        Self::with_options(state, conversation_id, VoiceSessionOptions::desktop(), None).await
    }

    /// Create a new VoiceCoordinator with an initial event sink callback.
    pub async fn with_event_sink(
        state: Arc<AppState>,
        conversation_id: String,
        event_sink: VoiceEventSink,
    ) -> Self {
        Self::with_options(
            state,
            conversation_id,
            VoiceSessionOptions::desktop(),
            Some(event_sink),
        )
        .await
    }

    /// Create a VoiceCoordinator with explicit session options (e.g. Cup `hardware_aec`).
    pub async fn with_options(
        state: Arc<AppState>,
        conversation_id: String,
        options: VoiceSessionOptions,
        initial_sink: Option<VoiceEventSink>,
    ) -> Self {
        Self::build_coordinator_internal(
            state,
            conversation_id,
            options,
            initial_sink,
            None,
            #[cfg(any(test, feature = "test-voice-hooks"))]
            None,
        )
        .await
    }

    /// Tạo VoiceCoordinator dùng kênh async có backpressure cho Cốc (N2/N3).
    pub async fn with_async_media_sink(
        state: Arc<AppState>,
        conversation_id: String,
        options: VoiceSessionOptions,
        async_sink: VoiceAsyncMediaSink,
    ) -> Self {
        Self::build_coordinator_internal(
            state,
            conversation_id,
            options,
            None,
            Some(async_sink),
            #[cfg(any(test, feature = "test-voice-hooks"))]
            None,
        )
        .await
    }

    #[cfg(any(test, feature = "test-voice-hooks"))]
    #[doc(hidden)]
    pub async fn with_options_and_test_hooks(
        state: Arc<AppState>,
        conversation_id: String,
        options: VoiceSessionOptions,
        initial_sink: Option<VoiceEventSink>,
        hooks: crate::webrtc::pipeline::TestVoiceHooks,
    ) -> Self {
        Self::build_coordinator_internal(
            state,
            conversation_id,
            options,
            initial_sink,
            None,
            Some(hooks),
        )
        .await
    }

    #[cfg(any(test, feature = "test-voice-hooks"))]
    #[doc(hidden)]
    pub async fn with_async_media_sink_and_test_hooks(
        state: Arc<AppState>,
        conversation_id: String,
        options: VoiceSessionOptions,
        async_sink: VoiceAsyncMediaSink,
        hooks: crate::webrtc::pipeline::TestVoiceHooks,
    ) -> Self {
        Self::build_coordinator_internal(
            state,
            conversation_id,
            options,
            None,
            Some(async_sink),
            Some(hooks),
        )
        .await
    }

    async fn build_coordinator_internal(
        state: Arc<AppState>,
        conversation_id: String,
        options: VoiceSessionOptions,
        initial_sink: Option<VoiceEventSink>,
        async_sink: Option<VoiceAsyncMediaSink>,
        #[cfg(any(test, feature = "test-voice-hooks"))] test_hooks: Option<
            crate::webrtc::pipeline::TestVoiceHooks,
        >,
    ) -> Self {
        let (speaker_tx, speaker_rx) = mpsc::channel::<VoiceFrame>(128);
        let (control_tx, control_rx) = mpsc::channel::<VoiceFrame>(16);
        let (text_tx, text_rx) = mpsc::channel::<String>(128);

        #[allow(unused_mut)]
        let mut voice_session =
            VoiceSessionAudio::from_app_state_with_options(state.as_ref(), options).await;
        #[cfg(any(test, feature = "test-voice-hooks"))]
        if let Some(vad_hook) = test_hooks.as_ref().and_then(|h| h.vad.clone()) {
            voice_session = voice_session.with_test_vad(vad_hook);
        }

        let mut outbound = VoiceOutbound::new(speaker_tx.clone(), control_tx.clone())
            .with_text_events(text_tx.clone());
        if async_sink.is_some() {
            outbound = outbound.with_speaker_backpressure_timeout(CUP_SPEAKER_BACKPRESSURE_TIMEOUT);
        }

        let (pipeline_handle, mut actor) = WebRTCActor::new(
            state.clone(),
            outbound,
            conversation_id,
            voice_session.aec_handle(),
        );
        actor = actor.with_voice_session(voice_session.clone());
        let playback = Arc::new(PlaybackClock::default());
        let probe = Arc::clone(&playback);
        actor = actor.with_speaker_playing(Arc::new(move || {
            probe.is_playing(std::time::Instant::now())
        }));
        #[cfg(any(test, feature = "test-voice-hooks"))]
        let (test_wake_factory, test_stt_wake, on_wake_detected) = match test_hooks.as_ref() {
            Some(hooks) => (
                hooks.wake_gate_factory.clone(),
                hooks.stt.clone(),
                hooks.on_wake_detected.clone(),
            ),
            None => (None, None, None),
        };
        #[cfg(any(test, feature = "test-voice-hooks"))]
        if let Some(hooks) = test_hooks {
            actor = actor.with_test_hooks(hooks);
        }
        let actor_handle = tokio::spawn(actor.run());

        let event_sink = Arc::new(RwLock::new(initial_sink));
        let forwarder_handle = spawn_event_forwarder(
            speaker_rx,
            control_rx,
            text_rx,
            Arc::clone(&event_sink),
            async_sink,
            Arc::clone(&playback),
        );

        let mut turn_buffer = TurnAudioBuffer::new(TurnAudioBuffer::PRE_ROLL_SAMPLES);
        // R5-3: tắt mặc định (`LIVA_TURN_EXTEND_ENABLED`), chưa đo trên giọng thật.
        turn_buffer.set_turn_extension(
            crate::webrtc::turn_taking::turn_extend_enabled(),
            crate::webrtc::turn_taking::turn_extend_max_ms(),
        );
        let turn_audio = Arc::new(Mutex::new(turn_buffer));
        #[cfg(any(test, feature = "test-voice-hooks"))]
        let initial_wake_gate = match test_wake_factory {
            Some(factory) => factory(),
            None => crate::wake::WakeGate::from_env(),
        };
        #[cfg(not(any(test, feature = "test-voice-hooks")))]
        let initial_wake_gate = crate::wake::WakeGate::from_env();
        let wake_gate = Arc::new(Mutex::new(initial_wake_gate));

        Self {
            state,
            pipeline_handle,
            voice_session,
            ingest_lock: tokio::sync::Mutex::new(()),
            turn_audio,
            wake_gate,
            event_sink,
            playback,
            actor_handle,
            forwarder_handle,
            #[cfg(any(test, feature = "test-voice-hooks"))]
            test_stt_wake,
            #[cfg(any(test, feature = "test-voice-hooks"))]
            on_wake_detected,
        }
    }

    /// Register or replace the event sink callback.
    pub fn subscribe(&self, sink: VoiceEventSink) {
        if let Ok(mut guard) = self.event_sink.write() {
            *guard = Some(sink);
        }
    }

    /// Mở mic thì nạp sẵn model nghe và giọng đọc. Người dùng có thể mở rồi không nói, nên máy còn ít
    /// RAM thì chưa nạp vội.
    pub fn warm_up_models(&self) {
        if !enough_ram_to_warm_up(ram_now()) {
            info!("RAM trống ít, đợi có tiếng nói mới nạp model giọng nói");
            return;
        }
        self.load_voice_models();
    }

    /// Nạp ở nền; model đã nạp rồi thì gần như không tốn gì. Gọi thẳng khi vừa nghe thấy tiếng nói: lượt
    /// này đằng nào cũng cần model, nạp trong lúc người dùng còn đang nói thì đỡ phải chờ sau đó.
    fn load_voice_models(&self) {
        let state = Arc::clone(&self.state);
        tokio::task::spawn_blocking(move || {
            let warm_up_tts = state
                .tts
                .try_lock()
                .ok()
                .and_then(|tts| tts.as_ref().map(|tts| tts.warm_up()));
            if let Some(warm_up_tts) = warm_up_tts {
                warm_up_tts();
            }
        });
        let state = Arc::clone(&self.state);
        tokio::task::spawn_blocking(move || {
            if let Ok(mut stt) = state.stt.try_lock() {
                stt.warm_up();
            }
        });
    }

    /// Loa còn đang đọc không, kể cả lúc lõi đã gửi xong tiếng và về `Idle`. Dùng để câu nhắc tự phát
    /// (hẹn giờ…) chờ câu đang đọc thay vì cắt ngang.
    pub fn is_playing(&self) -> bool {
        self.playback.is_playing(std::time::Instant::now())
    }

    /// Clear the registered event sink callback.
    pub fn unsubscribe(&self) {
        if let Ok(mut guard) = self.event_sink.write() {
            *guard = None;
        }
    }

    /// Dispatch an arbitrary text event through the IPC event sink.
    pub fn send_text_event(&self, event: &str, payload: serde_json::Value) {
        self.emit_event(VoiceIpcEvent::TextEvent {
            event: event.to_string(),
            payload,
        });
    }

    /// Cập nhật nóng ngưỡng tin cậy của classifier đánh thức trên `WakeGate` đang chạy (K88 / N61).
    pub fn set_wake_threshold(&self, threshold: f32) -> Result<f32, String> {
        let mut gate = self
            .wake_gate
            .lock()
            .map_err(|_| "WakeGate lock poisoned".to_string())?;
        gate.set_model_threshold(threshold)
    }

    /// Ảnh chụp trạng thái thực tế của `WakeGate` (chế độ, có dùng ONNX classifier không, ngưỡng hiện tại).
    pub fn wake_status_snapshot(&self) -> serde_json::Value {
        match self.wake_gate.lock() {
            Ok(gate) => serde_json::json!({
                "wakeMode": gate.mode_str(),
                "wakeUsesModel": gate.uses_model(),
                "wakeModelThreshold": gate.model_threshold(),
            }),
            Err(_) => serde_json::json!({
                "wakeMode": crate::wake::configured_wake_mode_str(),
                "wakeUsesModel": false,
                "wakeModelThreshold": crate::wake::configured_wake_threshold().0,
            }),
        }
    }

    /// Helper to dispatch event to subscriber.
    fn emit_event(&self, event: VoiceIpcEvent) {
        if let Ok(guard) = self.event_sink.read() {
            if let Some(ref sink) = *guard {
                sink(event);
            }
        }
    }

    /// Chạy xử lý mic rồi quét wake streaming trong một tác vụ `spawn_blocking`
    /// (LD09-04). `detect` nhận `WakeGate` đang bị khoá và mẫu đã làm sạch; hook/log
    /// của kết quả phát hiện do caller làm sau khi khoá đã nhả.
    async fn process_mic_and_wake_blocking<P, D>(
        process: P,
        wake_gate: Arc<Mutex<crate::wake::WakeGate>>,
        detect: D,
    ) -> Result<
        (
            crate::webrtc::session::MicProcessingOutput,
            Option<(String, f32)>,
        ),
        String,
    >
    where
        P: FnOnce() -> Result<crate::webrtc::session::MicProcessingOutput, String> + Send + 'static,
        D: FnOnce(&mut crate::wake::WakeGate, &[f32]) -> Option<(String, f32)> + Send + 'static,
    {
        tokio::task::spawn_blocking(move || {
            process().map(|output| {
                let detection = wake_gate
                    .lock()
                    .ok()
                    .and_then(|mut gate| detect(&mut gate, &output.speech_samples));
                (output, detection)
            })
        })
        .await
        .map_err(|e| format!("Audio pipeline task panicked: {e}"))?
    }

    /// Nhận mic của widget khi người dùng ĐÃ mở mic (bấm nút, hoặc wake probe vừa khớp).
    ///
    /// Widget tự giữ trạng thái thức/ngủ và chỉ gửi mic khi `ACTIVE`/`PROCESSING`, nên
    /// mỗi khối tới đây đã có chủ ý của người dùng: mở `WakeGate` trước khi xét câu nói. Lúc Lyra
    /// đang nghĩ hay đang nói thì chỉ khối có tiếng người mới gia hạn, không thì cổng mở mãi.
    /// Thiếu bước này, ở `asr_prefix`/`hybrid` người dùng bấm mic nói mà câu bị bỏ lặng
    /// lẽ vì không mở đầu bằng "Lyra". Cốc phát mic liên tục, phải gọi
    /// [`Self::ingest_mic_chunk`] để vẫn qua cổng đánh thức.
    pub async fn ingest_opened_mic_chunk(
        &self,
        seq_id: u32,
        samples: Vec<f32>,
    ) -> Result<(), String> {
        self.ingest_mic(seq_id, samples, true).await
    }

    /// Ingest a microphone audio chunk (16kHz mono PCM f32) into the voice pipeline.
    pub async fn ingest_mic_chunk(&self, seq_id: u32, samples: Vec<f32>) -> Result<(), String> {
        self.ingest_mic(seq_id, samples, false).await
    }

    async fn ingest_mic(&self, seq_id: u32, samples: Vec<f32>, opened: bool) -> Result<(), String> {
        let _ingest_guard = self.ingest_lock.lock().await;
        self.ingest_mic_locked(seq_id, samples, opened).await
    }

    /// Phần thân của [`Self::ingest_mic`], cho nơi gọi ĐANG giữ `ingest_lock`: `evaluate_wake_probe`
    /// giữ khoá suốt lúc dò tên rồi đưa câu lệnh nói liền sau tên vào mic, khoá lần nữa thì treo mãi.
    async fn ingest_mic_locked(
        &self,
        _seq_id: u32,
        samples: Vec<f32>,
        opened_by_user: bool,
    ) -> Result<(), String> {
        if samples.is_empty() {
            return Ok(());
        }

        // Lúc bận hoặc loa còn phát, đoạn nói phải bắt đầu chắc hơn mới tính (tiếng phòng).
        let hold_on = !crate::webrtc::vad::barge_in_min_duration().is_zero();
        let speaker_busy = self.playback.is_playing(std::time::Instant::now());
        let busy = speaker_busy
            || matches!(
                self.pipeline_handle.state(),
                PipelineState::SttProcessing
                    | PipelineState::LlmGenerating
                    | PipelineState::TtsSpeaking
            );
        self.voice_session.adopt_missing_models(&self.state);
        self.voice_session.set_vad_strict_start(hold_on && busy);

        let voice_session_capture = self.voice_session.clone();
        let samples_vec = samples;
        // LD09-04: AEC/GTCRN/VAD (`process_mic`) và classifier wake streaming
        // (`check_streaming`, ONNX đồng bộ dưới khoá `WakeGate`) cùng chạy trong MỘT
        // tác vụ blocking, không để suy luận chạy sau `await` trên luồng worker Tokio.
        let (mic_output, detection) = Self::process_mic_and_wake_blocking(
            move || voice_session_capture.process_mic(samples_vec),
            Arc::clone(&self.wake_gate),
            |gate, cleaned| gate.check_streaming(cleaned),
        )
        .await?;
        let events = mic_output.events;
        let cleaned_samples = mic_output.speech_samples;

        if let Some((name, score)) = detection {
            info!(
                "Wake word detected (streaming classifier): {} ({:.3})",
                name, score
            );
            #[cfg(any(test, feature = "test-voice-hooks"))]
            if let Some(hook) = self.on_wake_detected.as_ref() {
                hook(&name, score);
            }
        }

        let vad_events = events
            .into_iter()
            .map(|(event, _confidence)| event)
            .collect::<Vec<_>>();
        let pipeline_state = self.pipeline_handle.state();
        if opened_by_user
            && mic_keeps_gate_open(pipeline_state, &vad_events)
            && let Ok(mut gate) = self.wake_gate.lock()
        {
            gate.note_activity();
        }
        let actions = {
            let mut turn_guard = self
                .turn_audio
                .lock()
                .map_err(|_| "TurnAudioBuffer lock poisoned".to_string())?;
            if pipeline_state == PipelineState::TtsSpeaking
                || self.playback.is_playing(std::time::Instant::now())
            {
                turn_guard.trim_pre_roll(TurnAudioBuffer::PRE_ROLL_WHILE_SPEAKING_SAMPLES);
            }
            turn_guard.ingest(&cleaned_samples, &vad_events)
        };

        // N24: đoạn nói đủ khung có tiếng. Gửi SAU khi `Started` (cùng chunk) đã
        // thành `on_vad_start`, nên đặt trước vòng lặp sẽ sai thứ tự; actor bỏ
        // qua nếu không có `VadStart` đang chờ.
        let sustained = vad_events
            .iter()
            .any(|e| matches!(e, crate::webrtc::vad::VadEvent::SpeechSustained { .. }));

        // N24: lúc Lyra đang nói và có ngưỡng ngắt lời, TTS còn phát tiếp nếu chỉ
        // là tiếng động ngắn; giữ tham chiếu AEC tới khi `SpeechSustained` xác
        // nhận ngắt lời thật (xoá sau vòng lặp).
        let tts_speaking_with_hold =
            hold_on && (self.pipeline_handle.state() == PipelineState::TtsSpeaking || speaker_busy);

        for action in actions {
            match action {
                TurnAudioAction::Started => {
                    if !tts_speaking_with_hold {
                        self.voice_session.clear_aec_render();
                    }
                    let is_awake = self.wake_gate.lock().map(|g| g.is_awake()).unwrap_or(true);
                    if is_awake {
                        self.load_voice_models();
                        if let Err(e) = self.pipeline_handle.on_vad_start() {
                            error!("Failed on_vad_start: {e}");
                        }
                    }
                }
                TurnAudioAction::SpeculativePrefill {
                    silence_frames,
                    audio,
                } => {
                    let silence_duration_ms = (silence_frames as u64) * 32;
                    info!(
                        "[smart-turn:adaptive] Speculative early token flush at {}ms mark ({} samples)",
                        silence_duration_ms,
                        audio.len()
                    );
                    self.emit_event(VoiceIpcEvent::TextEvent {
                        event: "voice:turn_arbitration".to_string(),
                        payload: serde_json::json!({
                            "stage": "speculative_prefill",
                            "confidence_score": 0.0,
                            "silence_duration_ms": silence_duration_ms,
                            "is_turn_complete": false
                        }),
                    });

                    let state_stt = self.state.clone();
                    let pipeline_handle = self.pipeline_handle.clone();
                    let audio_for_spec = audio.clone();

                    tokio::spawn(async move {
                        let partial = tokio::task::spawn_blocking(move || {
                            let mut stt = match state_stt.stt.try_lock() {
                                Ok(m) => m,
                                Err(_) => return None,
                            };
                            stt.feed_full_utterance(&audio_for_spec, false)
                                .ok()
                                .flatten()
                        })
                        .await
                        .ok()
                        .flatten();

                        if let Some(prompt) = partial {
                            if !prompt.trim().is_empty() {
                                let _ = pipeline_handle.on_speculative_prefill(prompt);
                            }
                        }
                    });
                }
                TurnAudioAction::SpeechResumed => {
                    if let Err(e) = self.pipeline_handle.on_cancel_prefill_ahead() {
                        error!("Failed on_cancel_prefill_ahead: {e}");
                    }
                }
                TurnAudioAction::SilenceProbe {
                    consecutive_silence_frames,
                    audio,
                } => {
                    let voice_session_turn = self.voice_session.clone();
                    let audio_for_turn = audio.clone();
                    let probe_start = std::time::Instant::now();

                    let decision = tokio::task::spawn_blocking(move || {
                        voice_session_turn.evaluate_turn(&audio_for_turn)
                    })
                    .await
                    .ok()
                    .flatten();

                    // R5-3: nhớ kết quả "chưa xong" để `TurnAudioBuffer` giữ lượt khi
                    // VAD báo hết tiếng nói (chỉ có tác dụng khi cờ bật).
                    let incomplete = matches!(
                        decision,
                        Some(Ok(
                            crate::webrtc::turn_shadow::AdaptiveTurnDecision::Incomplete { .. }
                        ))
                    );
                    if let Ok(mut turn_guard) = self.turn_audio.lock() {
                        turn_guard.note_turn_incomplete(incomplete);
                    }

                    let cutoff_threshold = crate::webrtc::turn_taking::immediate_cutoff_threshold();
                    let inference_duration_ms = probe_start.elapsed().as_secs_f64() * 1000.0;
                    let silence_duration_ms = (consecutive_silence_frames as u64) * 32;
                    let t_gate_ms = (silence_duration_ms as f64) + inference_duration_ms;
                    let sla_met = t_gate_ms <= crate::webrtc::turn_taking::SLA_DEADLINE_MS;

                    match decision {
                        Some(Ok(
                            crate::webrtc::turn_shadow::AdaptiveTurnDecision::ImmediateCutoff {
                                probability,
                            },
                        )) => {
                            info!(
                                "[smart-turn:adaptive] early cutoff at frame {} (p={:.3} > {:.2}, silence: ~{}ms, T_gate: {:.2}ms, SLA: {})",
                                consecutive_silence_frames,
                                probability,
                                cutoff_threshold,
                                silence_duration_ms,
                                t_gate_ms,
                                if sla_met { "PASS" } else { "EXCEEDED" }
                            );

                            self.emit_event(VoiceIpcEvent::TextEvent {
                                event: "voice:turn_arbitration".to_string(),
                                payload: build_turn_arbitration_payload(
                                    "stage_1_fast",
                                    probability,
                                    cutoff_threshold,
                                    silence_duration_ms,
                                    inference_duration_ms,
                                    t_gate_ms,
                                    sla_met,
                                    true,
                                ),
                            });

                            let speech_audio = {
                                let mut turn_guard = self
                                    .turn_audio
                                    .lock()
                                    .map_err(|_| "TurnAudioBuffer lock poisoned".to_string())?;
                                turn_guard.force_end().unwrap_or(audio)
                            };
                            self.voice_session.force_vad_speech_end();

                            let (is_awake, uses_stt) = if let Ok(gate) = self.wake_gate.lock() {
                                (gate.is_awake(), gate.uses_stt_confirm())
                            } else {
                                (true, false)
                            };

                            if is_awake {
                                if let Ok(mut gate) = self.wake_gate.lock() {
                                    gate.note_activity();
                                }
                                if let Err(e) = self.pipeline_handle.on_vad_end(speech_audio) {
                                    error!("Failed on_vad_end in Stage 1 Fast Cutoff: {e}");
                                }
                            } else if uses_stt {
                                let state_wake = self.state.clone();
                                let audio_for_stt = speech_audio.clone();
                                #[cfg(any(test, feature = "test-voice-hooks"))]
                                let stt_hook = self.test_stt_wake.clone();
                                let transcript = tokio::task::spawn_blocking(move || {
                                    #[cfg(any(test, feature = "test-voice-hooks"))]
                                    if let Some(hook) = stt_hook {
                                        return hook(&audio_for_stt);
                                    }
                                    let mut stt = state_wake.stt.blocking_lock();
                                    stt.transcribe_for_wake(&audio_for_stt)
                                        .map(|h| h.map(|h| h.text))
                                })
                                .await;

                                if let Ok(Ok(Some(text))) = transcript {
                                    let woken = self
                                        .wake_gate
                                        .lock()
                                        .map(|mut g| g.try_wake(&text))
                                        .unwrap_or(false);
                                    if woken {
                                        info!(
                                            chars = text.chars().count(),
                                            "Wake word detected (tier-2 STT)"
                                        );
                                        if let Err(e) =
                                            self.pipeline_handle.on_vad_end(speech_audio)
                                        {
                                            error!("Failed on_vad_end: {e}");
                                        }
                                    }
                                }
                            }
                        }
                        Some(Ok(
                            crate::webrtc::turn_shadow::AdaptiveTurnDecision::HesitationWait {
                                probability,
                            },
                        )) => {
                            info!(
                                "[smart-turn:adaptive] model says hesitation at frame {} (p={:.3} <= {:.2}); only logged, turn still ends when VAD counts 14 frames",
                                consecutive_silence_frames, probability, cutoff_threshold
                            );
                            self.emit_event(VoiceIpcEvent::TextEvent {
                                event: "voice:turn_arbitration".to_string(),
                                payload: build_turn_arbitration_payload(
                                    "stage_2_hold",
                                    probability,
                                    cutoff_threshold,
                                    silence_duration_ms,
                                    inference_duration_ms,
                                    t_gate_ms,
                                    sla_met,
                                    false,
                                ),
                            });
                        }
                        Some(Ok(
                            crate::webrtc::turn_shadow::AdaptiveTurnDecision::Incomplete {
                                probability,
                            },
                        )) => {
                            info!(
                                "[smart-turn:adaptive] model says incomplete utterance (p={:.3} < 0.50, cutoff={:.2}); held after VAD end only if LIVA_TURN_EXTEND_ENABLED is on",
                                probability, cutoff_threshold
                            );
                            self.emit_event(VoiceIpcEvent::TextEvent {
                                event: "voice:turn_arbitration".to_string(),
                                payload: build_turn_arbitration_payload(
                                    "stage_2_hold",
                                    probability,
                                    cutoff_threshold,
                                    silence_duration_ms,
                                    inference_duration_ms,
                                    t_gate_ms,
                                    sla_met,
                                    false,
                                ),
                            });
                        }
                        _ => {}
                    }
                }
                TurnAudioAction::Ended(speech_audio) => {
                    if speech_audio.is_empty() {
                        continue;
                    }
                    let silence_duration_ms = 14u64 * 32;
                    info!(
                        "[smart-turn:adaptive] VAD silence timeout at frame 14 (~{}ms)",
                        silence_duration_ms
                    );
                    self.emit_event(VoiceIpcEvent::TextEvent {
                        event: "voice:turn_arbitration".to_string(),
                        payload: serde_json::json!({
                            "stage": "stage_3_timeout",
                            "confidence_score": 0.0,
                            "silence_duration_ms": silence_duration_ms,
                            "inference_duration_ms": 0.0,
                            "t_gate_ms": silence_duration_ms as f64,
                            "sla_met": false,
                            "is_turn_complete": true
                        }),
                    });

                    let (is_awake, uses_stt) = if let Ok(gate) = self.wake_gate.lock() {
                        (gate.is_awake(), gate.uses_stt_confirm())
                    } else {
                        (true, false)
                    };

                    if is_awake {
                        if let Ok(mut gate) = self.wake_gate.lock() {
                            gate.note_activity();
                        }
                        if let Err(e) = self.pipeline_handle.on_vad_end(speech_audio) {
                            error!("Failed on_vad_end in Stage 3 Timeout: {e}");
                        }
                    } else if uses_stt {
                        let state_wake = self.state.clone();
                        let audio_for_stt = speech_audio.clone();
                        #[cfg(any(test, feature = "test-voice-hooks"))]
                        let stt_hook = self.test_stt_wake.clone();
                        let transcript = tokio::task::spawn_blocking(move || {
                            #[cfg(any(test, feature = "test-voice-hooks"))]
                            if let Some(hook) = stt_hook {
                                return hook(&audio_for_stt);
                            }
                            let mut stt = state_wake.stt.blocking_lock();
                            stt.transcribe_for_wake(&audio_for_stt)
                                .map(|h| h.map(|h| h.text))
                        })
                        .await;

                        if let Ok(Ok(Some(text))) = transcript {
                            let woken = self
                                .wake_gate
                                .lock()
                                .map(|mut g| g.try_wake(&text))
                                .unwrap_or(false);
                            if woken {
                                info!(
                                    chars = text.chars().count(),
                                    "Wake word detected (tier-2 STT)"
                                );
                                if let Err(e) = self.pipeline_handle.on_vad_end(speech_audio) {
                                    error!("Failed on_vad_end: {e}");
                                }
                            }
                        }
                    }
                }
            }
        }

        if sustained && tts_speaking_with_hold {
            self.voice_session.clear_aec_render();
        }
        if sustained && let Err(e) = self.pipeline_handle.on_speech_sustained() {
            error!("Failed on_speech_sustained: {e}");
        }

        Ok(())
    }

    /// Evaluate candidate utterance for wake-word activation (widget probe).
    ///
    /// C30b: chỉ chạy tầng 1 (ONNX classifier `score_clip`) khi `WakeGate::uses_model()`
    /// là `true` (`WakeMode::TrainedModel | WakeMode::Hybrid`). Ở `WakeMode::AsrPrefix`
    /// và `WakeMode::Off`, bỏ hẳn `score_clip` để vừa không cho classifier tự kích hoạt
    /// vượt qua STT (nguyên nhân 21.96 FPPH trên nhạc nền đo ở C30), vừa tránh nạp lười
    /// file `.onnx` và tốn CPU khi người dùng chọn chế độ chỉ dùng STT/tắt.
    pub async fn evaluate_wake_probe(
        &self,
        seq_id: u32,
        samples: Vec<f32>,
    ) -> Result<WakeProbeResponse, String> {
        self.evaluate_wake_window(seq_id, samples, false).await
    }

    /// Như [`Self::evaluate_wake_probe`]. `still_talking`: clip cắt giữa lúc trong phòng còn đang có
    /// tiếng nói, nên tiếng ngay sau tên gọi luôn là phần đầu của câu lệnh.
    pub async fn evaluate_wake_window(
        &self,
        seq_id: u32,
        samples: Vec<f32>,
        still_talking: bool,
    ) -> Result<WakeProbeResponse, String> {
        let _ingest_guard = self.ingest_lock.lock().await;
        let state_probe = self.state.clone();
        Self::evaluate_wake_probe_with(
            &self.wake_gate,
            |evt| self.emit_event(evt),
            seq_id,
            samples,
            |gate, audio| gate.score_clip(audio),
            move |audio_for_stt| async move {
                let transcript = tokio::task::spawn_blocking(move || {
                    let mut stt = state_probe.stt.blocking_lock();
                    hear_name(&mut stt, &audio_for_stt, still_talking)
                        .map(|heard| (heard, audio_for_stt))
                })
                .await;

                let Ok(Ok((Some(heard), audio))) = transcript else {
                    return None;
                };
                // Widget bỏ hết đoạn đã đem đi hỏi khi trúng tên, nên câu lệnh nói liền sau tên phải
                // vào đường mic từ đây, trước khi widget biết để gửi mic tiếp.
                if let Some(command) = heard.command_at.and_then(|at| audio.get(at..))
                    && self
                        .wake_gate
                        .lock()
                        .is_ok_and(|g| g.matches_phrase(&heard.text))
                    && let Err(e) = self.ingest_mic_locked(seq_id, command.to_vec(), true).await
                {
                    error!("Không đưa được câu lệnh sau tên gọi vào đường mic: {e}");
                }
                Some(heard.text)
            },
        )
        .await
    }

    async fn evaluate_wake_probe_with<FScore, FStt, FutStt>(
        wake_gate: &Arc<Mutex<crate::wake::WakeGate>>,
        emit: impl Fn(VoiceIpcEvent),
        seq_id: u32,
        samples: Vec<f32>,
        score_clip: FScore,
        transcribe: FStt,
    ) -> Result<WakeProbeResponse, String>
    where
        FScore:
            FnOnce(&mut crate::wake::WakeGate, &[f32]) -> Option<(String, f32)> + Send + 'static,
        FStt: FnOnce(Vec<f32>) -> FutStt,
        FutStt: std::future::Future<Output = Option<String>>,
    {
        const WAKE_PROBE_MIN_SECS: f32 = 0.3;
        // Gọi tên rồi hỏi liền một hơi: widget cắt tối đa 9 s nói cộng đoạn đệm đầu; lớp vỏ chặn ở 10 s.
        const WAKE_PROBE_MAX_SECS: f32 = 10.0;

        let duration_secs = samples.len() as f32 / 16_000.0;
        if !(WAKE_PROBE_MIN_SECS..=WAKE_PROBE_MAX_SECS).contains(&duration_secs) {
            let resp = WakeProbeResponse {
                matched: false,
                score: None,
                transcript: String::new(),
                tier: "length_rejected".to_string(),
                seq_id,
            };
            emit(VoiceIpcEvent::TextEvent {
                event: "wake_probe_rejected".to_string(),
                payload: serde_json::json!({
                    "source": "widget_probe",
                    "tier": "none",
                    "score": serde_json::Value::Null,
                    "transcript": "",
                    "seq_id": seq_id,
                }),
            });
            return Ok(resp);
        }

        // LD09-04: `score_clip` là suy luận ONNX đồng bộ dưới khoá `WakeGate`; chạy trong
        // `spawn_blocking` để không chặn luồng worker Tokio. `samples` được chuyển vào
        // rồi trả lại cho đường STT phía dưới.
        let probe_gate = Arc::clone(wake_gate);
        let (uses_model, best_score, model_threshold, samples) =
            tokio::task::spawn_blocking(move || {
                let mut gate = probe_gate
                    .lock()
                    .map_err(|_| "WakeGate lock poisoned".to_string())?;
                let uses_model = gate.uses_model();
                let best_score = if uses_model {
                    score_clip(&mut gate, wake_head(&samples))
                } else {
                    None
                };
                Ok::<_, String>((uses_model, best_score, gate.model_threshold(), samples))
            })
            .await
            .map_err(|e| format!("Wake probe task failed: {e}"))??;

        let clip_score = if uses_model {
            best_score
                .clone()
                .filter(|(_, score)| score.is_finite() && *score > model_threshold)
        } else {
            None
        };

        let heard = if clip_score.is_some() {
            String::new()
        } else {
            transcribe(samples).await.unwrap_or_default()
        };

        let stt_matched = !heard.trim().is_empty()
            && wake_gate
                .lock()
                .map(|g| g.matches_phrase(&heard))
                .unwrap_or(false);
        let classifier_matched = uses_model && clip_score.is_some();
        let matched = classifier_matched || stt_matched;
        let tier = if classifier_matched {
            "classifier"
        } else {
            "stt"
        };
        let score = best_score.as_ref().map(|(_, s)| *s);

        if matched {
            info!("Wake word confirmed via {tier} (widget probe)");
        } else {
            info!(heard_chars = heard.chars().count(), "Wake probe rejected");
        }

        let resp = WakeProbeResponse {
            matched,
            score,
            transcript: heard.clone(),
            tier: tier.to_string(),
            seq_id,
        };

        emit(VoiceIpcEvent::TextEvent {
            event: if matched {
                "wake_word_triggered".to_string()
            } else {
                "wake_probe_rejected".to_string()
            },
            payload: serde_json::json!({
                "source": "widget_probe",
                "tier": tier,
                "score": score,
                "transcript": heard,
                "seq_id": seq_id,
            }),
        });

        Ok(resp)
    }

    /// Request immediate cancellation / barge-in cutoff.
    pub fn interrupt(&self) -> Result<(), String> {
        self.pipeline_handle.on_interrupted()
    }

    /// Client xác nhận đã phát xong gói `seq_id` của lượt `turn_epoch` (N23b).
    /// Không có lời gọi này thì không mệnh đề nào được tính là "đã nghe" và
    /// lượt bị ngắt lời không thêm tin `assistant` vào lịch sử. CHƯA CÓ nơi nào
    /// ở production gọi nó: chỗ nhận khung client (`lib.rs`/`engine.rs`, ngoài
    /// phạm vi N23b) phải chuyển khung 0x04 vào `on_client_frame`.
    pub fn ack_playing(&self, turn_epoch: u32, seq_id: u32) -> Result<(), String> {
        self.pipeline_handle.on_ack_playing(turn_epoch, seq_id)
    }

    /// Điểm vào cho khung nhận từ client: hiện chỉ xử lý `OP_ACK_PLAYING`.
    /// Trả `true` nếu là ack hợp lệ và đã xếp hàng; khung khác hoặc ack thiếu
    /// epoch → `false` (người gọi tiếp tục đường cũ).
    pub fn on_client_frame(&self, frame: &crate::webrtc::frame::VoiceFrame) -> bool {
        match crate::webrtc::frame::parse_ack_playing(frame) {
            Some((epoch, seq)) => self.ack_playing(epoch, seq).is_ok(),
            None => false,
        }
    }

    /// Speak text using the TTS synthesis pipeline.
    pub fn speak_text(&self, text: String) -> Result<(), String> {
        self.pipeline_handle.speak_text(text)
    }

    /// Query the current pipeline state.
    pub fn state(&self) -> PipelineState {
        self.pipeline_handle.state()
    }

    /// Subscribe to pipeline state changes.
    pub fn subscribe_state(&self) -> tokio::sync::watch::Receiver<PipelineState> {
        self.pipeline_handle.subscribe_state()
    }

    /// Subscribe to sequential pipeline state transitions without coalescing.
    pub fn subscribe_state_transitions(&self) -> tokio::sync::broadcast::Receiver<PipelineState> {
        self.pipeline_handle.subscribe_state_transitions()
    }

    /// Query the current active turn epoch.
    pub fn current_turn_epoch(&self) -> u32 {
        self.pipeline_handle.current_turn_epoch()
    }

    /// Inspect whether software AEC3 is enabled on this coordinator's session.
    pub fn has_aec(&self) -> bool {
        self.voice_session.has_aec()
    }

    /// Inspect configured AEC3 render delay compensation (ms) on this session (`None` if AEC3 is off).
    pub fn aec_render_delay_ms(&self) -> Option<u32> {
        self.voice_session.aec_render_delay_ms()
    }

    /// Inspect whether GTCRN denoiser is enabled on this coordinator's session.
    pub fn has_denoiser(&self) -> bool {
        self.voice_session.has_denoiser()
    }

    /// Inspect whether GTCRN denoiser runs in VAD-only mode on this coordinator's session.
    pub fn is_denoise_vad_only(&self) -> bool {
        self.voice_session.is_denoise_vad_only()
    }

    /// Reset DSP states across session.
    pub fn reset_dsp(&self) -> Result<(), String> {
        self.pipeline_handle.reset_dsp()
    }
}

impl Drop for VoiceCoordinator {
    fn drop(&mut self) {
        self.actor_handle.abort();
        self.forwarder_handle.abort();
    }
}

async fn deliver_async_media(
    media_tx: &mpsc::Sender<VoiceIpcEvent>,
    on_flush: &Arc<dyn Fn(u32) + Send + Sync>,
    control_rx: &mut mpsc::Receiver<VoiceFrame>,
    control_open: &mut bool,
    epoch_gate: &mut SpeakerEpochGate,
    event: VoiceIpcEvent,
    event_epoch: u32,
) -> bool {
    loop {
        if event_epoch < epoch_gate.minimum_epoch() {
            return true;
        }
        tokio::select! {
            biased;
            maybe_ctrl = control_rx.recv(), if *control_open => {
                match maybe_ctrl {
                    Some(frame) => {
                        if frame.op_code == OP_FLUSH {
                            epoch_gate.observe_flush(frame.seq_id);
                            on_flush(frame.seq_id);
                        }
                    }
                    None => *control_open = false,
                }
            }
            permit = media_tx.reserve() => {
                match permit {
                    Ok(permit) => {
                        if event_epoch >= epoch_gate.minimum_epoch() {
                            permit.send(event);
                        }
                        return true;
                    }
                    Err(_) => return false,
                }
            }
        }
    }
}

/// Giải mã PCM f32 little-endian từ payload mà KHÔNG panic: `bytemuck::cast_slice`
/// panic khi con trỏ lệch alignment hoặc độ dài không chia hết cho 4. Phần dư cuối
/// (< 4 byte) bị bỏ và ghi debug.
fn decode_pcm_f32_le(bytes: &[u8]) -> Vec<f32> {
    let chunks = bytes.chunks_exact(4);
    let remainder = chunks.remainder().len();
    if remainder != 0 {
        tracing::debug!(
            remainder,
            "OP_SPEAKER_OUT: bỏ {remainder} byte dư cuối payload PCM"
        );
    }
    chunks
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

/// `turn_epoch` của viseme là u64 trong JSON; epoch > u32::MAX không thể cũ hơn gate.
#[inline]
fn viseme_epoch_u32(turn_epoch: u64) -> u32 {
    u32::try_from(turn_epoch).unwrap_or(u32::MAX)
}

fn spawn_event_forwarder(
    mut speaker_rx: mpsc::Receiver<VoiceFrame>,
    mut control_rx: mpsc::Receiver<VoiceFrame>,
    mut text_rx: mpsc::Receiver<String>,
    forwarder_sink: Arc<RwLock<Option<VoiceEventSink>>>,
    async_media_sink: Option<VoiceAsyncMediaSink>,
    playback: Arc<PlaybackClock>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut epoch_gate = SpeakerEpochGate::default();
        let mut control_open = true;
        let mut speaker_open = true;
        let mut text_open = true;

        while control_open || speaker_open || text_open {
            tokio::select! {
                biased;

                maybe_frame = control_rx.recv(), if control_open => {
                    match maybe_frame {
                        Some(frame) => {
                            if frame.op_code == OP_FLUSH {
                                epoch_gate.observe_flush(frame.seq_id);
                                playback.flushed(std::time::Instant::now());
                                if let Some(ref async_sink) = async_media_sink {
                                    (async_sink.on_flush)(frame.seq_id);
                                } else if let Ok(guard) = forwarder_sink.read()
                                    && let Some(ref sink) = *guard
                                {
                                    sink(VoiceIpcEvent::Flush { seq_id: frame.seq_id });
                                }
                            }
                        }
                        None => control_open = false,
                    }
                }
                data = async {
                    tokio::select! {
                        frame = speaker_rx.recv(), if speaker_open => DataMessage::Speaker(frame),
                        text = text_rx.recv(), if text_open => DataMessage::Text(text),
                    }
                }, if speaker_open || text_open => match data {
                    DataMessage::Speaker(Some(frame)) => {
                        if frame.op_code == OP_SPEAKER_OUT {
                            if epoch_gate.accepts(&frame) {
                                if let Some(turn_epoch) = speaker_turn_epoch(&frame) {
                                    if frame.payload.len() >= 8 {
                                        let sample_rate = u32::from_le_bytes(
                                            frame.payload[4..8].try_into().unwrap_or([0, 0, 0, 0]),
                                        );
                                        let samples = decode_pcm_f32_le(&frame.payload[8..]);
                                        playback.sent(
                                            std::time::Instant::now(),
                                            Duration::from_secs_f64(
                                                samples.len() as f64 / f64::from(sample_rate.max(1)),
                                            ),
                                        );
                                        let event = VoiceIpcEvent::Speaker {
                                            turn_epoch,
                                            seq_id: frame.seq_id,
                                            sample_rate,
                                            samples,
                                        };
                                        if let Some(ref async_sink) = async_media_sink {
                                            if !deliver_async_media(
                                                &async_sink.media_tx,
                                                &async_sink.on_flush,
                                                &mut control_rx,
                                                &mut control_open,
                                                &mut epoch_gate,
                                                event,
                                                turn_epoch,
                                            )
                                            .await
                                            {
                                                break;
                                            }
                                        } else if let Ok(guard) = forwarder_sink.read()
                                            && let Some(ref sink) = *guard
                                        {
                                            sink(event);
                                        }
                                    }
                                }
                            }
                        } else if frame.op_code == OP_VISME {
                            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&frame.payload) {
                                let turn_epoch = val.get("turn_epoch").and_then(|v| v.as_u64()).unwrap_or(0);
                                let base_seq_id = val.get("base_seq_id").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                let visemes = val.get("visemes").cloned().unwrap_or(serde_json::json!([]));
                                let event = VoiceIpcEvent::Viseme {
                                    turn_epoch,
                                    base_seq_id,
                                    visemes,
                                };
                                if let Some(ref async_sink) = async_media_sink {
                                    if !deliver_async_media(
                                        &async_sink.media_tx,
                                        &async_sink.on_flush,
                                        &mut control_rx,
                                        &mut control_open,
                                        &mut epoch_gate,
                                        event,
                                        turn_epoch as u32,
                                    )
                                    .await
                                    {
                                        break;
                                    }
                                } else if epoch_gate.accepts_epoch(viseme_epoch_u32(turn_epoch))
                                    && let Ok(guard) = forwarder_sink.read()
                                    && let Some(ref sink) = *guard
                                {
                                    // Nhánh desktop: viseme cũ sau barge-in (OP_FLUSH) không được
                                    // làm miệng avatar cử động — cùng quy tắc epoch với nhánh cup.
                                    sink(event);
                                }
                            }
                        } else if frame.op_code == OP_REPLY_CLAUSE
                            && let Ok(payload) =
                                serde_json::from_slice::<serde_json::Value>(&frame.payload)
                        {
                            if let Some(ref async_sink) = async_media_sink {
                                // Cốc chỉ cần nét mặt: bỏ lời ngay tại đây, cùng hàng đợi với
                                // tiếng để nhãn tới trước mệnh đề của nó.
                                if let (Some(emotion), Some(turn_epoch)) =
                                    (payload.get("emotion"), payload["turn_epoch"].as_u64())
                                    && !deliver_async_media(
                                        &async_sink.media_tx,
                                        &async_sink.on_flush,
                                        &mut control_rx,
                                        &mut control_open,
                                        &mut epoch_gate,
                                        VoiceIpcEvent::TextEvent {
                                            event: "voice:reply_clause".to_string(),
                                            payload: serde_json::json!({
                                                "turn_epoch": turn_epoch,
                                                "emotion": emotion,
                                            }),
                                        },
                                        viseme_epoch_u32(turn_epoch),
                                    )
                                    .await
                                {
                                    break;
                                }
                            } else if let Ok(guard) = forwarder_sink.read()
                                && let Some(ref sink) = *guard
                            {
                                sink(VoiceIpcEvent::TextEvent {
                                    event: "voice:reply_clause".to_string(),
                                    payload,
                                });
                            }
                        }
                    }
                    DataMessage::Speaker(None) => speaker_open = false,
                    DataMessage::Text(Some(text)) => {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                            let event = val.get("event").and_then(|v| v.as_str()).unwrap_or("text_event").to_string();
                            let payload = val.get("payload").cloned().unwrap_or(val.clone());
                            if let Ok(guard) = forwarder_sink.read() {
                                if let Some(ref sink) = *guard {
                                    sink(VoiceIpcEvent::TextEvent { event, payload });
                                }
                            }
                        }
                    }
                    DataMessage::Text(None) => text_open = false,
                }
            }
        }
    })
}

#[allow(clippy::too_many_arguments)]
fn build_turn_arbitration_payload(
    stage: &str,
    probability: f32,
    cutoff_threshold: f32,
    silence_duration_ms: u64,
    inference_duration_ms: f64,
    t_gate_ms: f64,
    sla_met: bool,
    is_turn_complete: bool,
) -> serde_json::Value {
    serde_json::json!({
        "stage": stage,
        "confidence_score": probability,
        "cutoff_threshold": cutoff_threshold,
        "silence_duration_ms": silence_duration_ms,
        "inference_duration_ms": inference_duration_ms,
        "t_gate_ms": t_gate_ms,
        "sla_met": sla_met,
        "is_turn_complete": is_turn_complete
    })
}

/// Tên gọi nằm ở đầu câu, nên chỉ nghe từng này để tìm tên: người khác nói dài trong phòng không tốn
/// thêm máy.
const WAKE_HEAD_SAMPLES: usize = 4 * 16_000;

fn wake_head(audio: &[f32]) -> &[f32] {
    &audio[..audio.len().min(WAKE_HEAD_SAMPLES)]
}

/// Nghe phần đầu để tìm tên. Trúng tên mà phần đầu chưa thấy câu lệnh, trong khi câu còn dài, thì
/// nghe cả câu để tìm chỗ câu lệnh bắt đầu.
fn hear_name(
    stt: &mut crate::stt::SttManager,
    audio: &[f32],
    still_talking: bool,
) -> Result<Option<crate::stt::WakeHeard>, String> {
    if still_talking {
        return hear_name_among_voices(stt, audio, None);
    }
    let head = wake_head(audio);
    let heard = stt.transcribe_for_wake(head)?;
    let name_only = heard
        .as_ref()
        .is_some_and(|h| h.command_at.is_none() && h.text == crate::stt::parakeet::WAKE_TRANSCRIPT);
    if name_only && head.len() < audio.len() {
        return stt.transcribe_for_wake(audio);
    }
    if let Some(said) = heard.as_ref().filter(|h| h.name_end.is_none())
        && let Some(found) = hear_name_among_voices(stt, audio, Some(&said.text))?
    {
        return Ok(Some(found));
    }
    Ok(heard)
}

/// Trong clip còn có tiếng người khác: nghe riêng từng khúc ngắn trượt dọc clip. `said` là chữ đã chép
/// từ cả clip; `None` nghĩa là người dùng còn đang nói và chưa chép lần nào.
fn hear_name_among_voices(
    stt: &mut crate::stt::SttManager,
    audio: &[f32],
    said: Option<&str>,
) -> Result<Option<crate::stt::WakeHeard>, String> {
    use crate::stt::wake_crops;
    const COMMAND_MIN: usize = 6_400;
    let still_talking = said.is_none();
    let plain_sentence = match said {
        Some(said) => wake_crops::is_plain_sentence(said),
        None => stt
            .transcribe_for_wake(audio)?
            .is_some_and(|heard| wake_crops::is_plain_sentence(&heard.text)),
    };
    if plain_sentence {
        return Ok(None);
    }
    for start in wake_crops::starts(audio) {
        let (crop, origin) = wake_crops::crop(audio, start);
        let Some(mut heard) = stt.transcribe_for_wake(&crop)? else {
            // Bộ nghe này không tìm tên theo âm được.
            return Ok(None);
        };
        let Some(end) = heard.name_end else { continue };
        let end = usize::try_from(origin + end as isize)
            .unwrap_or(0)
            .min(audio.len());
        let rest = &audio[end..];
        let has_command = still_talking
            || (rest.len() >= COMMAND_MIN
                && stt.transcribe_for_wake(rest)?.is_some_and(|said| {
                    said.name_end.is_none() && said.text.split_whitespace().count() >= 2
                }));
        heard.command_at = has_command.then_some(end);
        heard.name_end = Some(end);
        return Ok(Some(heard));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// RAM `(tổng, trống)` giả cho bài kiểm chạy trên luồng này.
        pub(super) static FAKE_RAM: std::cell::Cell<Option<(u64, u64)>> =
            const { std::cell::Cell::new(None) };
    }

    #[test]
    fn voice_ipc_event_serialization_round_trip() {
        let speaker_event = VoiceIpcEvent::Speaker {
            turn_epoch: 42,
            seq_id: 9,
            sample_rate: 16000,
            samples: vec![0.1, -0.2, 0.3],
        };
        let json = serde_json::to_string(&speaker_event).expect("serialize speaker event");
        let deserialized: VoiceIpcEvent =
            serde_json::from_str(&json).expect("deserialize speaker event");
        assert_eq!(speaker_event, deserialized);

        let flush_event = VoiceIpcEvent::Flush { seq_id: 10 };
        let json = serde_json::to_string(&flush_event).expect("serialize flush event");
        let deserialized: VoiceIpcEvent =
            serde_json::from_str(&json).expect("deserialize flush event");
        assert_eq!(flush_event, deserialized);

        let viseme_event = VoiceIpcEvent::Viseme {
            turn_epoch: 1234,
            base_seq_id: 5,
            visemes: serde_json::json!([{"v": "aa", "t_ms": 0}]),
        };
        let json = serde_json::to_string(&viseme_event).expect("serialize viseme event");
        let deserialized: VoiceIpcEvent =
            serde_json::from_str(&json).expect("deserialize viseme event");
        assert_eq!(viseme_event, deserialized);

        let text_event = VoiceIpcEvent::TextEvent {
            event: "wake_word_triggered".to_string(),
            payload: serde_json::json!({"score": 0.98}),
        };
        let json = serde_json::to_string(&text_event).expect("serialize text event");
        let deserialized: VoiceIpcEvent =
            serde_json::from_str(&json).expect("deserialize text event");
        assert_eq!(text_event, deserialized);
    }

    #[test]
    fn voice_ipc_event_snake_case_alias_deserialization() {
        let json =
            r#"{"type":"speaker","data":{"turn_epoch":1,"sample_rate":16000,"samples":[0.5]}}"#;
        let event: VoiceIpcEvent =
            serde_json::from_str(json).expect("deserialize lower-case speaker");
        assert!(matches!(
            event,
            VoiceIpcEvent::Speaker {
                turn_epoch: 1,
                seq_id: 0,
                ..
            }
        ));

        let json_viseme =
            r#"{"type":"viseme","data":{"turn_epoch":1,"base_seq_id":0,"visemes":[]}}"#;
        let event: VoiceIpcEvent =
            serde_json::from_str(json_viseme).expect("deserialize lower-case viseme");
        assert!(matches!(event, VoiceIpcEvent::Viseme { turn_epoch: 1, .. }));

        let json_flush = r#"{"type":"flush","data":{"seq_id":99}}"#;
        let event: VoiceIpcEvent =
            serde_json::from_str(json_flush).expect("deserialize lower-case flush");
        assert!(matches!(event, VoiceIpcEvent::Flush { seq_id: 99 }));
    }

    #[test]
    fn loa_con_phat_sau_khi_loi_da_gui_xong_va_tat_ngay_khi_bi_ngat() {
        let clock = PlaybackClock::default();
        let t0 = std::time::Instant::now();
        let ms = Duration::from_millis;
        assert!(!clock.is_playing(t0));
        // Ba gói 100 ms gửi liền một lúc: loa phát tới mốc 300 ms.
        for _ in 0..3 {
            clock.sent(t0, ms(100));
        }
        assert!(clock.is_playing(t0 + ms(299)));
        assert!(clock.is_playing(t0 + ms(599)), "còn đuôi vang");
        assert!(!clock.is_playing(t0 + ms(600)));

        clock.sent(t0 + ms(1_000), ms(2_000));
        clock.flushed(t0 + ms(1_100));
        assert!(!clock.is_playing(t0 + ms(1_400)));
    }

    #[tokio::test]
    async fn is_playing_cong_khai_bao_dung_khi_loa_con_doc_va_khi_bi_ngat() {
        let state =
            crate::webrtc::pipeline::aec_render_pacing_tests::build_minimal_test_app_state();
        let coordinator = VoiceCoordinator::new(state, "is-playing".to_string()).await;
        assert!(!coordinator.is_playing());
        coordinator
            .playback
            .sent(std::time::Instant::now(), Duration::from_secs(60));
        assert!(coordinator.is_playing());
        coordinator
            .playback
            .flushed(std::time::Instant::now() - PlaybackClock::TAIL);
        assert!(!coordinator.is_playing());
    }

    #[test]
    fn dang_nghi_hay_noi_thi_chi_tieng_nguoi_moi_giu_cong_mo() {
        use crate::webrtc::vad::VadEvent;
        assert!(mic_keeps_gate_open(PipelineState::Idle, &[]));
        for busy in [
            PipelineState::SttProcessing,
            PipelineState::LlmGenerating,
            PipelineState::TtsSpeaking,
        ] {
            assert!(!mic_keeps_gate_open(busy, &[]));
            assert!(mic_keeps_gate_open(busy, &[VadEvent::SpeechStart]));
        }
    }

    #[test]
    fn chi_nap_san_khi_con_du_ram() {
        const GB: u64 = 1024 * 1024 * 1024;
        assert!(enough_ram_to_warm_up(Some((16 * GB, 4 * GB))));
        assert!(!enough_ram_to_warm_up(Some((8 * GB, 4 * GB - 1))));
        assert!(
            enough_ram_to_warm_up(None),
            "không đọc được RAM thì nạp như cũ"
        );
    }

    /// RAM ít: mở mic chưa nạp gì, nhưng nghe thấy tiếng nói thì phải nạp ngay chứ không đợi nói xong.
    #[tokio::test]
    async fn it_ram_thi_nap_model_ngay_khi_nghe_tieng_noi() {
        FAKE_RAM.set(Some((8 << 30, 2 << 30)));
        let state = state_with_stt(crate::stt::SttManager::new("non-existent-model"));
        state.stt.lock().await.record_parakeet_pending_for_test();
        let coordinator = VoiceCoordinator::with_options_and_test_hooks(
            Arc::clone(&state),
            "it-ram".to_string(),
            VoiceSessionOptions::desktop(),
            None,
            crate::webrtc::pipeline::TestVoiceHooks {
                vad: Some(Arc::new(|_: &[f32]| {
                    vec![(crate::webrtc::vad::VadEvent::SpeechStart, 0.9)]
                })),
                ..Default::default()
            },
        )
        .await;
        let untouched = || async {
            state.stt.lock().await.active_vietnamese_engine().0 == "chưa xác định"
        };

        coordinator.warm_up_models();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(untouched().await, "mới mở mic mà đã nạp");

        coordinator
            .ingest_mic_chunk(1, vec![0.25; 256])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            while untouched().await {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("nghe tiếng nói rồi mà chưa nạp");
    }

    #[test]
    fn decode_pcm_f32_le_handles_misaligned_and_trailing_bytes() {
        let mut buf = vec![0xAAu8]; // lệch 1 byte để slice sau không còn alignment 4
        buf.extend_from_slice(&0.25f32.to_le_bytes());
        buf.extend_from_slice(&(-0.5f32).to_le_bytes());
        buf.extend_from_slice(&[1, 2, 3]); // phần dư 3 byte
        assert_eq!(decode_pcm_f32_le(&buf[1..]), vec![0.25, -0.5]);
        assert!(decode_pcm_f32_le(&[]).is_empty());
        assert!(decode_pcm_f32_le(&[1, 2, 3]).is_empty());
    }

    #[tokio::test]
    async fn viseme_cu_sau_flush_bi_chan_o_nhanh_desktop() {
        let (speaker_tx, speaker_rx) = mpsc::channel::<VoiceFrame>(8);
        let (control_tx, control_rx) = mpsc::channel::<VoiceFrame>(4);
        let (text_tx, text_rx) = mpsc::channel::<String>(4);

        let received = Arc::new(Mutex::new(Vec::<VoiceIpcEvent>::new()));
        let received_sink = Arc::clone(&received);
        let sink: VoiceEventSink = Arc::new(move |evt| {
            received_sink.lock().expect("lock received").push(evt);
        });
        let event_sink = Arc::new(RwLock::new(Some(sink)));
        let handle = spawn_event_forwarder(
            speaker_rx,
            control_rx,
            text_rx,
            event_sink,
            None,
            Arc::new(PlaybackClock::default()),
        );

        let viseme_frame = |epoch: u64, seq_id: u32| VoiceFrame {
            op_code: OP_VISME,
            seq_id,
            payload: format!(r#"{{"turn_epoch":{epoch},"base_seq_id":0,"visemes":[]}}"#)
                .into_bytes()
                .into(),
        };
        control_tx
            .send(VoiceFrame {
                op_code: OP_FLUSH,
                seq_id: 5,
                payload: Vec::new().into(),
            })
            .await
            .expect("send flush");
        speaker_tx
            .send(viseme_frame(3, 1))
            .await
            .expect("stale viseme");
        speaker_tx
            .send(viseme_frame(5, 2))
            .await
            .expect("fresh viseme");

        drop(speaker_tx);
        drop(control_tx);
        drop(text_tx);
        handle.await.expect("forwarder join");

        let events = received.lock().expect("lock received");
        let epochs: Vec<u64> = events
            .iter()
            .filter_map(|e| match e {
                VoiceIpcEvent::Viseme { turn_epoch, .. } => Some(*turn_epoch),
                _ => None,
            })
            .collect();
        assert_eq!(
            epochs,
            vec![5],
            "viseme epoch 3 < flush 5 phải bị chặn: {events:?}"
        );
    }

    #[tokio::test]
    async fn speaker_event_qua_sink_mang_dung_seq_id_cua_khung() {
        let (speaker_tx, speaker_rx) = mpsc::channel::<VoiceFrame>(8);
        let (control_tx, control_rx) = mpsc::channel::<VoiceFrame>(4);
        let (text_tx, text_rx) = mpsc::channel::<String>(4);

        let received = Arc::new(Mutex::new(Vec::<VoiceIpcEvent>::new()));
        let received_sink = Arc::clone(&received);
        let sink: VoiceEventSink = Arc::new(move |evt| {
            received_sink.lock().expect("lock received").push(evt);
        });
        let event_sink = Arc::new(RwLock::new(Some(sink)));

        let handle = spawn_event_forwarder(
            speaker_rx,
            control_rx,
            text_rx,
            event_sink,
            None,
            Arc::default(),
        );

        let make_speaker_frame = |turn_epoch: u32, seq_id: u32, sample_rate: u32, pcm: &[f32]| {
            let mut payload = Vec::with_capacity(8 + pcm.len() * 4);
            payload.extend_from_slice(&turn_epoch.to_le_bytes());
            payload.extend_from_slice(&sample_rate.to_le_bytes());
            payload.extend_from_slice(bytemuck::cast_slice::<f32, u8>(pcm));
            VoiceFrame {
                op_code: OP_SPEAKER_OUT,
                seq_id,
                payload: payload.into(),
            }
        };

        speaker_tx
            .send(make_speaker_frame(5, 11, 24_000, &[0.25, -0.5]))
            .await
            .expect("send frame 11");
        speaker_tx
            .send(make_speaker_frame(5, 12, 24_000, &[0.75]))
            .await
            .expect("send frame 12");

        drop(speaker_tx);
        drop(control_tx);
        drop(text_tx);
        handle.await.expect("forwarder join");

        let events = received.lock().expect("lock received");
        assert_eq!(
            events.as_slice(),
            &[
                VoiceIpcEvent::Speaker {
                    turn_epoch: 5,
                    seq_id: 11,
                    sample_rate: 24_000,
                    samples: vec![0.25, -0.5],
                },
                VoiceIpcEvent::Speaker {
                    turn_epoch: 5,
                    seq_id: 12,
                    sample_rate: 24_000,
                    samples: vec![0.75],
                },
            ]
        );
    }

    fn state_with_stt(stt: crate::stt::SttManager) -> Arc<AppState> {
        let capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            8,
            8,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db: crate::db::DatabasePool::new_in_memory().expect("in-memory db"),
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(stt),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                capturer,
                crate::vision::VisionConfig::default(),
            )),
            embedder: AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    /// Câu lệnh nói liền sau tên phải vào đường mic; gọi tên không thôi, hay cụm không phải tên gọi,
    /// thì không được đẩy gì vào.
    #[tokio::test]
    async fn wake_probe_feeds_the_command_said_after_the_name() {
        use crate::stt::{WakeHeard, test_support::manager_hearing};
        use crate::wake::{WakeGate, WakeMode};

        for (text, command_at, fed) in [
            ("Hey Lyra", Some(8_000), true),
            ("Hey Lyra", None, false),
            ("Hey Lyra", Some(99_999), false),
            ("Mở nhạc đi", Some(8_000), false),
        ] {
            let (stt, _) = manager_hearing(WakeHeard {
                text: text.to_string(),
                command_at,
                ..Default::default()
            });
            let state = state_with_stt(stt);
            let coordinator = VoiceCoordinator::new(state, "wake-command".to_string()).await;
            *coordinator.wake_gate.lock().unwrap() =
                WakeGate::for_mode_for_test(WakeMode::AsrPrefix, 0.58);

            // Đường dò tên giữ `ingest_lock`: đòi lại khoá đó khi đưa câu lệnh vào mic là treo mãi.
            let resp = tokio::time::timeout(
                std::time::Duration::from_secs(20),
                coordinator.evaluate_wake_probe(1, vec![0.0; 32_000]),
            )
            .await
            .expect("dò tên không được tự khoá mình")
            .unwrap();
            assert_eq!(resp.matched, text == "Hey Lyra");
            // Chỉ khối mic đã mở mới đánh thức cổng.
            assert_eq!(
                coordinator.wake_gate.lock().unwrap().is_awake(),
                fed,
                "{text} {command_at:?}"
            );
        }
    }

    /// "Hey Laira, hôm nay ở Đà Nẵng bao nhiêu độ" nói liền một hơi dài hơn 4 giây: vẫn phải nhận tên,
    /// và câu lệnh lấy từ cả câu chứ không phải từ 4 giây đầu.
    #[tokio::test]
    async fn wake_probe_keeps_a_long_sentence_said_in_one_breath() {
        use crate::stt::{WakeHeard, test_support::manager_hearing};
        use crate::wake::{WakeGate, WakeMode};

        for (secs, command_at, matched) in [(8, 90_000, true), (11, 90_000, false)] {
            let (stt, _) = manager_hearing(WakeHeard {
                text: "Hey Lyra".to_string(),
                command_at: Some(command_at),
                ..Default::default()
            });
            let coordinator =
                VoiceCoordinator::new(state_with_stt(stt), "wake-long".to_string()).await;
            *coordinator.wake_gate.lock().unwrap() =
                WakeGate::for_mode_for_test(WakeMode::AsrPrefix, 0.58);
            let resp = coordinator
                .evaluate_wake_probe(1, vec![0.0; secs * 16_000])
                .await
                .unwrap();
            assert_eq!(resp.matched, matched, "{secs} s");
            assert_eq!(
                coordinator.wake_gate.lock().unwrap().is_awake(),
                matched,
                "{secs} s: câu lệnh phải vào đường mic"
            );
        }
    }

    /// Bộ nghe giả như Parakeet thật: có tiếng người khác trong clip thì không ra tên, nghe riêng khúc
    /// tiếng gọi (to nhất) thì ra.
    struct LostAmongVoices(Arc<Mutex<Vec<usize>>>, &'static str);
    impl crate::stt::ParakeetRecognizer for LostAmongVoices {
        fn transcribe(&mut self, _: &[f32]) -> Result<String, String> {
            Ok("mở nhạc đi".to_string())
        }
        fn transcribe_for_wake(
            &mut self,
            samples: &[f32],
        ) -> Result<crate::stt::WakeHeard, String> {
            self.0.lock().unwrap().push(samples.len());
            let voice = |level: f32| samples.iter().position(|s| (s.abs() - level).abs() < 0.001);
            Ok(match (voice(0.1), voice(0.3)) {
                (None, Some(at)) => crate::stt::WakeHeard {
                    text: "Hey Lyra".to_string(),
                    command_at: None,
                    name_end: Some(at + 12_800),
                },
                _ => self.1.to_string().into(),
            })
        }
        fn feed_chunk(
            &mut self,
            _: &[f32],
            _: bool,
        ) -> Result<Option<crate::stt::StreamingTranscript>, String> {
            Ok(None)
        }
        fn reset_stream(&mut self) {}
    }

    #[test]
    fn name_is_found_between_other_voices() {
        let part = |secs: f32, level: f32| vec![level; (secs * 16_000.0) as usize];
        let hear_as = |said, audio: &[f32], still_talking| {
            let calls = Arc::new(Mutex::new(Vec::new()));
            let mut stt = crate::stt::SttManager::new("models/khong-ton-tai");
            stt.install_parakeet_for_test(Box::new(LostAmongVoices(Arc::clone(&calls), said)));
            let heard = hear_name(&mut stt, audio, still_talking)
                .unwrap()
                .unwrap_or_default();
            let calls = calls.lock().unwrap().len();
            (heard, calls)
        };
        let hear = |audio: &[f32], still_talking| hear_as("mở nhạc đi", audio, still_talking);

        // TV 1,5 s, nghỉ, gọi 0,8 s, nghỉ.
        let tv_then_name = [
            part(1.5, 0.1),
            part(0.4, 0.0),
            part(0.8, 0.3),
            part(0.6, 0.0),
        ]
        .concat();
        for still_talking in [false, true] {
            let (heard, _) = hear(&tv_then_name, still_talking);
            assert_eq!(heard.text, "Hey Lyra", "{still_talking}");
            assert_eq!(heard.name_end, Some(43_200));
            // Đuôi clip là câu lệnh khi còn đang nói, hoặc khi nghe ra chữ trong đó.
            assert_eq!(heard.command_at, Some(43_200), "{still_talking}");
        }
        // Cả clip nghe ra rõ là câu nói thường: không cắt khúc để tìm tên.
        for still_talking in [false, true] {
            let said = "Anh ấy hay lại ra ngoài";
            let (heard, calls) = hear_as(said, &tv_then_name, still_talking);
            assert_eq!((heard.name_end, calls), (None, 1), "{still_talking}");
        }
        // Gọi tên rồi hết clip: không có câu lệnh.
        let (heard, _) = hear(&tv_then_name[..44_000], false);
        assert_eq!((heard.text.as_str(), heard.command_at), ("Hey Lyra", None));

        // Chỉ có TV: không có tên, và số lần nghe có hạn.
        let (heard, calls) = hear(&part(3.0, 0.1), false);
        assert_ne!(heard.text, "Hey Lyra");
        assert!(calls <= 8, "{calls}");
    }

    #[tokio::test]
    async fn wake_probe_asr_prefix_blocks_high_scoring_classifier_when_stt_misses() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::AsrPrefix,
            0.58,
        )));
        let events = Arc::new(Mutex::new(Vec::<VoiceIpcEvent>::new()));
        let events_sink = Arc::clone(&events);
        let detector_calls = Arc::new(AtomicUsize::new(0));
        let detector_calls_cb = Arc::clone(&detector_calls);
        let stt_calls = Arc::new(AtomicUsize::new(0));
        let stt_calls_cb = Arc::clone(&stt_calls);

        let resp = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |evt| events_sink.lock().expect("events").push(evt),
            7,
            vec![0.01f32; 16_000],
            move |_gate, _audio| {
                detector_calls_cb.fetch_add(1, Ordering::SeqCst);
                Some(("wake_fake".to_string(), 0.99))
            },
            move |_audio| async move {
                stt_calls_cb.fetch_add(1, Ordering::SeqCst);
                Some("Liên quan hệ".to_string())
            },
        )
        .await
        .expect("evaluate_wake_probe_with");

        assert!(
            !resp.matched,
            "AsrPrefix phải trả matched=false khi STT không khớp dù detector giả trả 0.99"
        );
        assert_eq!(resp.tier, "stt");
        assert_eq!(resp.score, None);
        assert_eq!(resp.transcript, "Liên quan hệ");
        assert_eq!(
            detector_calls.load(Ordering::SeqCst),
            0,
            "AsrPrefix không được gọi score_clip"
        );
        assert_eq!(stt_calls.load(Ordering::SeqCst), 1);
        let evts = events.lock().expect("events");
        assert!(matches!(
            evts.as_slice(),
            [VoiceIpcEvent::TextEvent { event, .. }] if event == "wake_probe_rejected"
        ));
    }

    #[tokio::test]
    async fn wake_probe_asr_prefix_matches_when_stt_confirms_without_classifier() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::AsrPrefix,
            0.58,
        )));
        let detector_calls = Arc::new(AtomicUsize::new(0));
        let detector_calls_cb = Arc::clone(&detector_calls);

        let resp = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            8,
            vec![0.01f32; 16_000],
            move |_gate, _audio| {
                detector_calls_cb.fetch_add(1, Ordering::SeqCst);
                Some(("wake_fake".to_string(), 0.99))
            },
            |_audio| async move { Some("Hey Lyra mở đèn giúp tôi".to_string()) },
        )
        .await
        .expect("evaluate_wake_probe_with");

        assert!(resp.matched);
        assert_eq!(resp.tier, "stt");
        assert_eq!(resp.score, None);
        assert_eq!(detector_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn wake_probe_off_blocks_high_scoring_classifier_when_stt_misses() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::Off,
            0.58,
        )));
        let detector_calls = Arc::new(AtomicUsize::new(0));
        let detector_calls_cb = Arc::clone(&detector_calls);

        let resp = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            9,
            vec![0.01f32; 16_000],
            move |_gate, _audio| {
                detector_calls_cb.fetch_add(1, Ordering::SeqCst);
                Some(("wake_fake".to_string(), 0.99))
            },
            |_audio| async move { Some("Nhạc nền không có từ đánh thức".to_string()) },
        )
        .await
        .expect("evaluate_wake_probe_with");

        assert!(!resp.matched);
        assert_eq!(resp.tier, "stt");
        assert_eq!(resp.score, None);
        assert_eq!(detector_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn wake_probe_trained_model_and_hybrid_keep_classifier_short_circuit() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        for mode in [
            crate::wake::WakeMode::TrainedModel,
            crate::wake::WakeMode::Hybrid,
        ] {
            let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
                mode, 0.58,
            )));
            let detector_calls = Arc::new(AtomicUsize::new(0));
            let detector_calls_cb = Arc::clone(&detector_calls);
            let stt_calls = Arc::new(AtomicUsize::new(0));
            let stt_calls_cb = Arc::clone(&stt_calls);

            let resp = VoiceCoordinator::evaluate_wake_probe_with(
                &gate,
                |_| {},
                10,
                vec![0.01f32; 16_000],
                move |_gate, _audio| {
                    detector_calls_cb.fetch_add(1, Ordering::SeqCst);
                    Some(("wake_fake".to_string(), 0.99))
                },
                move |_audio| async move {
                    stt_calls_cb.fetch_add(1, Ordering::SeqCst);
                    Some("Liên quan hệ".to_string())
                },
            )
            .await
            .expect("evaluate_wake_probe_with");

            assert!(
                resp.matched,
                "{mode:?} phải giữ matched=true khi detector vượt ngưỡng"
            );
            assert_eq!(resp.tier, "classifier");
            assert_eq!(resp.score, Some(0.99));
            assert_eq!(detector_calls.load(Ordering::SeqCst), 1);
            assert_eq!(
                stt_calls.load(Ordering::SeqCst),
                0,
                "{mode:?} phải giữ short-circuit không chạy STT khi classifier đã khớp"
            );
        }
    }

    #[tokio::test]
    async fn k88_doi_nong_nguong_wake_tac_dong_ngay_len_probe() {
        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));

        // Cùng điểm 0.70: ở ngưỡng 0.60 -> khớp classifier
        let r1 = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            1,
            vec![0.01f32; 16_000],
            |_g, _a| Some(("wake_fake".to_string(), 0.70)),
            |_a| async { None },
        )
        .await
        .expect("probe 1");
        assert!(r1.matched, "0.70 > 0.60 phải matched=true");
        assert_eq!(r1.tier, "classifier");

        // Đổi nóng ngưỡng lên 0.80 (không khởi tạo lại VoiceCoordinator) -> 0.70 bị từ chối
        gate.lock()
            .unwrap()
            .set_model_threshold(0.80)
            .expect("đổi ngưỡng nóng lên 0.80");
        let r2 = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            2,
            vec![0.01f32; 16_000],
            |_g, _a| Some(("wake_fake".to_string(), 0.70)),
            |_a| async { None },
        )
        .await
        .expect("probe 2");
        assert!(!r2.matched, "0.70 <= 0.80 phải matched=false");
    }

    /// LD09-04: `score_clip` (suy luận ONNX đồng bộ) phải chạy trên luồng blocking,
    /// không phải luồng worker của Tokio đang chạy future của probe.
    #[tokio::test(flavor = "current_thread")]
    async fn ld09_04_probe_score_clip_chay_tren_luong_khac_luong_runtime() {
        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));
        let runtime_thread = std::thread::current().id();
        let scorer_thread = Arc::new(Mutex::new(None));
        let scorer_thread_cb = Arc::clone(&scorer_thread);

        let resp = VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            1,
            vec![0.01f32; 16_000],
            move |_g, _a| {
                *scorer_thread_cb.lock().unwrap() = Some(std::thread::current().id());
                Some(("wake_fake".to_string(), 0.70))
            },
            |_a| async { None },
        )
        .await
        .expect("probe");

        assert!(resp.matched, "0.70 > 0.60 vẫn phải khớp classifier");
        let scorer_thread = scorer_thread.lock().unwrap().expect("scorer đã chạy");
        assert_ne!(
            scorer_thread, runtime_thread,
            "score_clip không được chạy trên luồng của runtime Tokio"
        );
    }

    /// LD09-04: trong lúc scorer chậm đang chạy, timer trên runtime MỘT luồng vẫn
    /// phải chạy được. Mã cũ chặn luồng duy nhất nên cờ không bao giờ được bật.
    #[tokio::test(flavor = "current_thread")]
    async fn ld09_04_probe_scorer_cham_khong_chan_timer_cua_runtime() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));
        let timer_fired = Arc::new(AtomicBool::new(false));
        let timer_fired_task = Arc::clone(&timer_fired);
        let timer_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            timer_fired_task.store(true, Ordering::SeqCst);
        });
        let timer_fired_scorer = Arc::clone(&timer_fired);
        let saw_timer = Arc::new(AtomicBool::new(false));
        let saw_timer_cb = Arc::clone(&saw_timer);

        VoiceCoordinator::evaluate_wake_probe_with(
            &gate,
            |_| {},
            1,
            vec![0.01f32; 16_000],
            move |_g, _a| {
                // Giả lập suy luận chậm: đợi tối đa 2 s cho timer của runtime nhả cờ.
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
                while !timer_fired_scorer.load(Ordering::SeqCst)
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                saw_timer_cb.store(timer_fired_scorer.load(Ordering::SeqCst), Ordering::SeqCst);
                Some(("wake_fake".to_string(), 0.70))
            },
            |_a| async { None },
        )
        .await
        .expect("probe");
        timer_task.await.expect("timer task");

        assert!(
            saw_timer.load(Ordering::SeqCst),
            "timer của runtime một luồng phải chạy được trong lúc scorer đang chạy"
        );
    }

    fn ld09_04_mic_output() -> crate::webrtc::session::MicProcessingOutput {
        crate::webrtc::session::MicProcessingOutput {
            events: Vec::new(),
            speech_samples: vec![0.02f32; 512],
        }
    }

    /// LD09-04: `check_streaming` (ONNX đồng bộ) chạy cùng tác vụ blocking với
    /// `process_mic`, không phải trên luồng runtime sau `await`.
    #[tokio::test(flavor = "current_thread")]
    async fn ld09_04_streaming_detector_chay_tren_luong_khac_luong_runtime() {
        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));
        let runtime_thread = std::thread::current().id();
        let detector_thread = Arc::new(Mutex::new(None));
        let detector_thread_cb = Arc::clone(&detector_thread);

        let (output, detection) = VoiceCoordinator::process_mic_and_wake_blocking(
            || Ok(ld09_04_mic_output()),
            gate,
            move |_g, cleaned| {
                assert_eq!(cleaned.len(), 512, "detector phải nhận speech_samples");
                *detector_thread_cb.lock().unwrap() = Some(std::thread::current().id());
                Some(("wake_fake".to_string(), 0.91))
            },
        )
        .await
        .expect("mic + wake");

        assert_eq!(output.speech_samples.len(), 512);
        assert_eq!(detection, Some(("wake_fake".to_string(), 0.91)));
        let detector_thread = detector_thread.lock().unwrap().expect("detector đã chạy");
        assert_ne!(
            detector_thread, runtime_thread,
            "check_streaming không được chạy trên luồng của runtime Tokio"
        );
    }

    /// LD09-04: detector streaming chậm không được chặn timer của runtime một luồng.
    #[tokio::test(flavor = "current_thread")]
    async fn ld09_04_streaming_detector_cham_khong_chan_timer_cua_runtime() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));
        let timer_fired = Arc::new(AtomicBool::new(false));
        let timer_fired_task = Arc::clone(&timer_fired);
        let timer_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            timer_fired_task.store(true, Ordering::SeqCst);
        });
        let timer_fired_detector = Arc::clone(&timer_fired);
        let saw_timer = Arc::new(AtomicBool::new(false));
        let saw_timer_cb = Arc::clone(&saw_timer);

        VoiceCoordinator::process_mic_and_wake_blocking(
            || Ok(ld09_04_mic_output()),
            gate,
            move |_g, _cleaned| {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
                while !timer_fired_detector.load(Ordering::SeqCst)
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                saw_timer_cb.store(
                    timer_fired_detector.load(Ordering::SeqCst),
                    Ordering::SeqCst,
                );
                None
            },
        )
        .await
        .expect("mic + wake");
        timer_task.await.expect("timer task");

        assert!(
            saw_timer.load(Ordering::SeqCst),
            "timer của runtime một luồng phải chạy được trong lúc detector đang chạy"
        );
    }

    /// LD09-04: lỗi của `process_mic` được trả nguyên, detector không chạy.
    #[tokio::test(flavor = "current_thread")]
    async fn ld09_04_loi_process_mic_khong_goi_detector() {
        let gate = Arc::new(Mutex::new(crate::wake::WakeGate::for_mode_for_test(
            crate::wake::WakeMode::TrainedModel,
            0.60,
        )));
        let err = VoiceCoordinator::process_mic_and_wake_blocking(
            || Err("aec hỏng".to_string()),
            gate,
            |_g, _c| panic!("detector không được chạy khi process_mic lỗi"),
        )
        .await
        .expect_err("phải trả lỗi");
        assert_eq!(err, "aec hỏng");
    }

    #[test]
    fn k177_turn_arbitration_payload_includes_cutoff_threshold() {
        let payload = build_turn_arbitration_payload(
            "stage_1_fast",
            0.86,
            0.85,
            192,
            12.5,
            204.5,
            true,
            true,
        );
        assert_eq!(payload["stage"], "stage_1_fast");
        let cutoff = payload["cutoff_threshold"]
            .as_f64()
            .expect("cutoff_threshold must be a number");
        assert!((cutoff - 0.85).abs() < 1e-6);
        assert_eq!(payload["is_turn_complete"], true);

        let hold = build_turn_arbitration_payload(
            "stage_2_hold",
            0.84,
            0.85,
            192,
            12.5,
            204.5,
            true,
            false,
        );
        assert_eq!(hold["stage"], "stage_2_hold");
        let hold_cutoff = hold["cutoff_threshold"]
            .as_f64()
            .expect("cutoff_threshold must be a number");
        assert!((hold_cutoff - 0.85).abs() < 1e-6);
        assert_eq!(hold["is_turn_complete"], false);
    }

    /// LD03-03: hai lời gọi `ingest_mic_chunk` đồng thời vẫn phải đi qua AEC/VAD và `turn_audio`
    /// đúng thứ tự FIFO (không chen ngang/đảo ngược), trong khi `interrupt` và `ack_playing`
    /// không bị chặn bởi khoá ingest.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ld03_03_concurrent_ingest_mic_chunk_preserves_order_and_interrupt_not_blocked() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory database");
        let stt_manager = crate::stt::SttManager::new("non-existent-model");
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        let state = Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new_rescue(
                "ld03-03-voice-order-test-key-0123",
            ),
            stt: tokio::sync::Mutex::new(stt_manager),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        });

        let chunk1_entered = Arc::new(AtomicBool::new(false));
        let vad_order = Arc::new(Mutex::new(Vec::<u32>::new()));
        let entered_cb = Arc::clone(&chunk1_entered);
        let order_cb = Arc::clone(&vad_order);

        let hooks = crate::webrtc::pipeline::TestVoiceHooks {
            vad: Some(Arc::new(move |samples: &[f32]| {
                let first = samples.first().copied().unwrap_or(0.0);
                if (first - 0.25).abs() < 0.05 {
                    entered_cb.store(true, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(80));
                    order_cb.lock().expect("order lock").push(1);
                    vec![(crate::webrtc::vad::VadEvent::SpeechStart, 0.9)]
                } else {
                    order_cb.lock().expect("order lock").push(2);
                    Vec::new()
                }
            })),
            ..Default::default()
        };

        let coordinator = Arc::new(
            VoiceCoordinator::with_options_and_test_hooks(
                state,
                "ld03-03-order-test".to_string(),
                VoiceSessionOptions::desktop(),
                None,
                hooks,
            )
            .await,
        );

        let c1 = Arc::clone(&coordinator);
        let t1 = tokio::spawn(async move { c1.ingest_mic_chunk(1, vec![0.25; 256]).await });

        let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !chunk1_entered.load(Ordering::SeqCst) && std::time::Instant::now() < wait_deadline {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        assert!(
            chunk1_entered.load(Ordering::SeqCst),
            "chunk 1 phải đã vào process_mic trước khi bắn chunk 2"
        );

        let c2 = Arc::clone(&coordinator);
        let t2 = tokio::spawn(async move { c2.ingest_mic_chunk(2, vec![0.75; 256]).await });

        // `interrupt` và `ack_playing` phải đi thẳng không chờ khoá ingest.
        let t_ctrl = std::time::Instant::now();
        coordinator.interrupt().expect("interrupt không bị chặn");
        coordinator
            .ack_playing(1, 1)
            .expect("ack_playing không bị chặn");
        assert!(
            t_ctrl.elapsed() < std::time::Duration::from_millis(50),
            "interrupt/ack_playing không được chờ khung mic đang chạy (mất {:?})",
            t_ctrl.elapsed()
        );

        t1.await.expect("join t1").expect("ingest chunk 1");
        t2.await.expect("join t2").expect("ingest chunk 2");

        let recorded = vad_order.lock().expect("order lock").clone();
        assert_eq!(
            recorded,
            vec![1, 2],
            "LD03-03: hai lời gọi ingest_mic_chunk đồng thời phải giữ đúng thứ tự [1, 2], nhận {recorded:?}"
        );
    }
}
