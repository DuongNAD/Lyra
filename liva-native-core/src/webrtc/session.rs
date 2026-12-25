use crate::AppState;
use crate::webrtc::aec::{SelfEchoCanceller, WasapiLoopbackCapturer};
use crate::webrtc::denoise::GtcrnDenoiser;
use crate::webrtc::turn_shadow::{AdaptiveTurnDecision, SmartTurnClassifier};
use crate::webrtc::vad::{VadEngine, VadEvent};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

pub type SessionAec = Arc<Mutex<Option<SelfEchoCanceller>>>;

/// Biến môi trường tách luồng GTCRN chỉ phục vụ Silero VAD (`K176 / K175-1`).
///
/// Mặc định `false` để không đổi hành vi production trước khi có số đo A/B WER
/// và không thoái lui `C31b` trên WIN1 (`K179`).
pub const DENOISE_VAD_ONLY_ENV: &str = "LIVA_DENOISE_VAD_ONLY";

/// Biến môi trường chọn chế độ GTCRN cho phiên Cốc khi Cốc khai báo `hardware_aec` (`K176 / K175-1`).
///
/// Giá trị hợp lệ: `off` (mặc định — tắt GTCRN vì XVF3800 đã khử vọng/lọc phần cứng),
/// `vad_only` (chỉ nuôi Silero VAD, giữ âm gốc cho STT/Smart Turn/Wake), `full` (như desktop).
pub const CUP_HARDWARE_AEC_DENOISE_ENV: &str = "LIVA_CUP_HARDWARE_AEC_DENOISE";

/// Đầu ra của chuỗi xử lý micro [`VoiceSessionAudio::process_mic`].
#[derive(Debug, Clone)]
pub struct MicProcessingOutput {
    /// Sự kiện VAD (kèm độ tin cậy) sinh từ Silero VAD (luôn nhận âm đã qua GTCRN nếu GTCRN bật).
    pub events: Vec<(VadEvent, f32)>,
    /// Âm thanh đưa vào `WakeGate` và `TurnAudioBuffer` (STT, Smart Turn, Tier-2 wake).
    /// - Khi `denoise_vad_only = true`: giữ nguyên âm hậu-AEC3 (không bị GTCRN bóp phổ).
    /// - Khi `denoise_vad_only = false`: âm đã qua GTCRN (hoặc hậu-AEC3 nếu GTCRN tắt).
    pub speech_samples: Vec<f32>,
}

/// Chế độ GTCRN dành riêng cho phiên Cốc khai báo capability `hardware_aec`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CupHardwareAecDenoiseMode {
    /// Tắt hẳn GTCRN trên phiên Cốc có `hardware_aec` (mặc định khuyến nghị R8-14).
    Off,
    /// Giữ GTCRN chỉ nuôi Silero VAD; STT/Smart Turn/Wake dùng âm gốc từ XVF3800.
    VadOnly,
    /// Dùng GTCRN cho toàn bộ đường VAD + STT giống desktop.
    Full,
}

/// Phân tích giá trị cấu hình `LIVA_CUP_HARDWARE_AEC_DENOISE` (thuần để test tất định).
pub fn parse_cup_hardware_aec_denoise_mode(raw: Option<&str>) -> CupHardwareAecDenoiseMode {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return CupHardwareAecDenoiseMode::Off;
    };
    match val.to_ascii_lowercase().as_str() {
        "off" | "0" | "false" | "no" => CupHardwareAecDenoiseMode::Off,
        "vad_only" | "vad-only" => CupHardwareAecDenoiseMode::VadOnly,
        "full" | "on" | "1" | "true" | "yes" => CupHardwareAecDenoiseMode::Full,
        other => {
            tracing::warn!(
                "{CUP_HARDWARE_AEC_DENOISE_ENV}=\"{other}\" không hợp lệ (chỉ nhận off|vad_only|full); dùng mặc định off"
            );
            CupHardwareAecDenoiseMode::Off
        }
    }
}

/// Đọc chế độ GTCRN cho phiên Cốc có `hardware_aec` từ biến môi trường.
pub fn cup_hardware_aec_denoise_mode() -> CupHardwareAecDenoiseMode {
    let raw = std::env::var(CUP_HARDWARE_AEC_DENOISE_ENV).ok();
    parse_cup_hardware_aec_denoise_mode(raw.as_deref())
}

/// Kiểm tra có bật chế độ GTCRN chỉ phục vụ VAD (`LIVA_DENOISE_VAD_ONLY`) hay không.
/// Mặc định `true`: GTCRN làm méo phổ nên nuôi thẳng STT tăng tỉ lệ sai từ (đo A/B trên
/// WIN1 bằng FLEURS-vi). Đặt `false` để quay lại hành vi cũ (GTCRN nuôi cả VAD lẫn STT).
pub fn denoise_vad_only_enabled() -> bool {
    crate::env_flag(DENOISE_VAD_ONLY_ENV, true)
}

#[cfg(any(test, feature = "test-voice-hooks"))]
pub type TestVadHook = Arc<dyn Fn(&[f32]) -> Vec<(VadEvent, f32)> + Send + Sync>;

#[cfg(any(test, feature = "test-voice-hooks"))]
pub type TestDenoiserHook = Arc<dyn Fn(&[f32]) -> Vec<f32> + Send + Sync>;

/// Biến môi trường đặt độ trễ bù tham chiếu render AEC3 (ms) cho phiên Cốc không có `hardware_aec` (`N42` / `KM14-2`).
pub const CUP_AEC_RENDER_DELAY_MS_ENV: &str = "LIVA_CUP_AEC_RENDER_DELAY_MS";
/// Độ trễ bù tham chiếu render mặc định cho phiên Cốc không có `hardware_aec` (`0` ms).
///
/// Đo thực nghiệm trên Sonora WebRTC AEC3: bộ ước lượng trễ nội bộ xử lý tốt dải `10..=500 ms`
/// (suy giảm `>= 48 dB` tại cả `150 ms` lẫn `250 ms`). Nếu đệm sẵn `150 ms` mặc định sẽ làm
/// mất biên nhân quả (`>= ~10 ms`) và tạo vùng chết `< 1 dB` cho mọi độ trễ thật `<= 150 ms`.
/// Biến môi trường [`CUP_AEC_RENDER_DELAY_MS_ENV`] được giữ làm công tắc opt-in (`0..=500 ms`)
/// cho thiết bị có độ trễ loa vượt cửa sổ ~500 ms của AEC3 (ví dụ loa Bluetooth/Wi-Fi ~600 ms).
pub const DEFAULT_CUP_AEC_RENDER_DELAY_MS: u32 = 0;

/// Phân tích giá trị độ trễ bù render AEC3 (ms) cho phiên Cốc không có `hardware_aec`:
/// - Thiếu hoặc rỗng → [`DEFAULT_CUP_AEC_RENDER_DELAY_MS`] (`0` ms).
/// - Số nguyên không âm hợp lệ → kẹp trong `0..=SelfEchoCanceller::MAX_RENDER_DELAY_MS` (`500` ms).
/// - Chuỗi không hợp lệ / âm → lùi an toàn về mặc định `0` ms và ghi cảnh báo.
pub fn parse_cup_aec_render_delay_ms(raw: Option<&str>) -> u32 {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_CUP_AEC_RENDER_DELAY_MS;
    };
    match value.parse::<u32>() {
        Ok(ms) => ms.min(SelfEchoCanceller::MAX_RENDER_DELAY_MS),
        Err(_) => {
            tracing::warn!(
                env = CUP_AEC_RENDER_DELAY_MS_ENV,
                value,
                default_ms = DEFAULT_CUP_AEC_RENDER_DELAY_MS,
                "Giá trị LIVA_CUP_AEC_RENDER_DELAY_MS không hợp lệ; dùng mặc định 0 ms"
            );
            DEFAULT_CUP_AEC_RENDER_DELAY_MS
        }
    }
}

/// Đọc độ trễ bù render AEC3 (ms) từ biến môi trường [`CUP_AEC_RENDER_DELAY_MS_ENV`].
pub fn cup_aec_render_delay_ms() -> u32 {
    let raw = std::env::var(CUP_AEC_RENDER_DELAY_MS_ENV).ok();
    parse_cup_aec_render_delay_ms(raw.as_deref())
}

/// Tuỳ chọn âm thanh cho một phiên `VoiceSessionAudio`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VoiceSessionOptions {
    /// `Some(true)` ép bật AEC3 phần mềm; `Some(false)` ép tắt (ví dụ Cốc khai báo `hardware_aec`);
    /// `None` kế thừa cấu hình `state.aec` của tiến trình.
    pub aec_override: Option<bool>,
    /// `Some(false)` ép tắt GTCRN (ví dụ Cốc khai báo `hardware_aec` / XVF3800);
    /// `Some(true)` hoặc `None` kế thừa `state.denoiser` của tiến trình.
    pub denoise_override: Option<bool>,
    /// `Some(true)` ép GTCRN chỉ nuôi Silero VAD (giữ âm hậu-AEC cho STT/Smart Turn/Wake);
    /// `Some(false)` ép GTCRN nuôi cả VAD lẫn STT; `None` kế thừa `LIVA_DENOISE_VAD_ONLY`.
    pub denoise_vad_only_override: Option<bool>,
    /// Bật thu loopback WASAPI cục bộ trên Windows để làm tín hiệu tham chiếu cho AEC3.
    /// `true` với phiên desktop; `false` với phiên Cốc vì loa Cốc nằm từ xa qua LAN.
    pub enable_wasapi_loopback: bool,
    /// Độ trễ bù tham chiếu render AEC3 (ms): `0` cho desktop và Cốc có `hardware_aec`;
    /// mặc định `0` ms (opt-in qua `LIVA_CUP_AEC_RENDER_DELAY_MS`, kẹp `0..=500` ms cho thiết bị
    /// trễ vượt cửa sổ ~500 ms của AEC3) cho Cốc không có `hardware_aec` (`N42` / `KM14-2`).
    pub aec_render_delay_ms: u32,
}

impl VoiceSessionOptions {
    pub const fn desktop() -> Self {
        Self {
            aec_override: None,
            denoise_override: None,
            denoise_vad_only_override: None,
            enable_wasapi_loopback: true,
            aec_render_delay_ms: 0,
        }
    }

    /// Dựng tuỳ chọn phiên Cốc với chế độ GTCRN và độ trễ bù render AEC3 tường minh (thuần để test).
    pub const fn cup_with_options(
        hardware_aec: bool,
        hw_denoise_mode: CupHardwareAecDenoiseMode,
        render_delay_ms: u32,
    ) -> Self {
        if !hardware_aec {
            let clamped = if render_delay_ms > SelfEchoCanceller::MAX_RENDER_DELAY_MS {
                SelfEchoCanceller::MAX_RENDER_DELAY_MS
            } else {
                render_delay_ms
            };
            return Self {
                aec_override: None,
                denoise_override: None,
                denoise_vad_only_override: None,
                enable_wasapi_loopback: false,
                aec_render_delay_ms: clamped,
            };
        }
        let (denoise_override, denoise_vad_only_override) = match hw_denoise_mode {
            CupHardwareAecDenoiseMode::Off => (Some(false), None),
            CupHardwareAecDenoiseMode::VadOnly => (None, Some(true)),
            CupHardwareAecDenoiseMode::Full => (None, Some(false)),
        };
        Self {
            aec_override: Some(false),
            denoise_override,
            denoise_vad_only_override,
            enable_wasapi_loopback: false,
            aec_render_delay_ms: 0,
        }
    }

    /// Dựng tuỳ chọn phiên Cốc với chế độ GTCRN tường minh (thuần để test tất định không phụ thuộc env).
    pub const fn cup_with_denoise_mode(
        hardware_aec: bool,
        hw_denoise_mode: CupHardwareAecDenoiseMode,
    ) -> Self {
        Self::cup_with_options(
            hardware_aec,
            hw_denoise_mode,
            DEFAULT_CUP_AEC_RENDER_DELAY_MS,
        )
    }

    /// Cấu hình phiên cho Cốc (`QD-CUP-SPEAKER` + `K176 / R8-14` + `N42 / KM14-2`):
    /// - Khi Cốc v1 khai báo capability `"hardware_aec"` (dải mic/DSP XVF3800 tự triệt vọng phần cứng),
    ///   server tắt AEC3 (`aec_override = Some(false)`, `aec_render_delay_ms = 0`) và mặc định tắt luôn GTCRN
    ///   (`denoise_override = Some(false)`, đổi được bằng `LIVA_CUP_HARDWARE_AEC_DENOISE=off|vad_only|full`
    ///   để A/B trên Pi), cô lập riêng cho phiên Cốc.
    /// - Khi Cốc không khai báo `"hardware_aec"`, phiên kế thừa AEC3/GTCRN của lõi và áp độ trễ bù
    ///   render từ `LIVA_CUP_AEC_RENDER_DELAY_MS` (mặc định `0` ms để giữ biên nhân quả cho cửa sổ
    ///   `10..=500 ms` của Sonora AEC3; opt-in kẹp `0..=500` ms cho thiết bị trễ `> 500 ms`).
    pub fn cup(hardware_aec: bool) -> Self {
        Self::cup_with_options(
            hardware_aec,
            cup_hardware_aec_denoise_mode(),
            cup_aec_render_delay_ms(),
        )
    }
}

/// Quyết định phiên có sử dụng GTCRN từ `AppState` hay không theo `VoiceSessionOptions`.
pub(crate) fn should_enable_session_denoiser(
    options: &VoiceSessionOptions,
    state_has_denoiser: bool,
) -> bool {
    match options.denoise_override {
        Some(false) => false,
        Some(true) | None => state_has_denoiser,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct VoiceRuntimeConfig {
    pub vad_enabled: bool,
    pub denoise_enabled: bool,
    pub turn_shadow_enabled: bool,
    pub aec_enabled: bool,
}

#[cfg(target_os = "windows")]
const DEFAULT_AEC_ENABLED: bool = true;

#[cfg(not(target_os = "windows"))]
const DEFAULT_AEC_ENABLED: bool = false;

impl VoiceRuntimeConfig {
    pub fn from_env() -> Self {
        Self {
            vad_enabled: crate::env_flag("LIVA_VAD_ENABLED", true),
            denoise_enabled: crate::env_flag("LIVA_DENOISE_ENABLED", true),
            turn_shadow_enabled: crate::env_flag(
                "LIVA_TURN_GATE_ENABLED",
                crate::env_flag("LIVA_TURN_SHADOW_ENABLED", true),
            ),
            aec_enabled: crate::env_flag("LIVA_AEC_ENABLED", DEFAULT_AEC_ENABLED),
        }
    }
}

/// Process-level voice processors loaded once and forked per WebSocket session.
pub struct VoiceRuntimeComponents {
    pub vad: Option<VadEngine>,
    pub denoiser: Option<GtcrnDenoiser>,
    pub turn_shadow: Option<SmartTurnClassifier>,
    pub aec: Option<SelfEchoCanceller>,
}

impl VoiceRuntimeComponents {
    pub fn from_env(stt_model_dir: &str) -> Self {
        Self::load(stt_model_dir, VoiceRuntimeConfig::from_env())
    }

    pub fn load(stt_model_dir: &str, config: VoiceRuntimeConfig) -> Self {
        let vad = if config.vad_enabled {
            let path = crate::webrtc::vad::resolve_model_path(stt_model_dir);
            if path.exists() {
                match VadEngine::new(&path, crate::webrtc::vad::VadConfig::from_env()) {
                    Ok(engine) => Some(engine),
                    Err(error) => {
                        tracing::warn!("Failed to initialize VadEngine: {error}");
                        None
                    }
                }
            } else {
                tracing::warn!("VAD model not found at {:?}", path);
                None
            }
        } else {
            tracing::info!("VAD disabled via LIVA_VAD_ENABLED");
            None
        };

        let denoiser = if config.denoise_enabled {
            let path = crate::webrtc::denoise::resolve_model_path();
            if path.exists() {
                match GtcrnDenoiser::new(&path) {
                    Ok(denoiser) => {
                        tracing::info!("GTCRN denoise enabled (model {:?})", path);
                        Some(denoiser)
                    }
                    Err(error) => {
                        tracing::warn!(
                            "Failed to initialize GtcrnDenoiser: {error}; running without denoise"
                        );
                        None
                    }
                }
            } else {
                tracing::warn!(
                    "GTCRN denoise model not found at {:?}; running without denoise",
                    path
                );
                None
            }
        } else {
            tracing::info!("GTCRN denoise disabled via LIVA_DENOISE_ENABLED");
            None
        };

        let turn_shadow = if config.turn_shadow_enabled {
            let path = crate::webrtc::turn_shadow::resolve_model_path();
            if path.exists() {
                match SmartTurnClassifier::new(&path) {
                    Ok(classifier) => Some(classifier),
                    Err(error) => {
                        tracing::warn!("Failed to initialize SmartTurnClassifier: {error}");
                        None
                    }
                }
            } else {
                tracing::warn!("Smart Turn model not found at {:?}", path);
                None
            }
        } else {
            None
        };

        let aec = config.aec_enabled.then(SelfEchoCanceller::new);

        Self {
            vad,
            denoiser,
            turn_shadow,
            aec,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum TurnAudioAction {
    Started,
    Ended(Vec<f32>),
    SilenceProbe {
        consecutive_silence_frames: usize,
        audio: Vec<f32>,
    },
    SpeculativePrefill {
        /// Số khung im lặng liên tiếp thật tại lúc bắn (mỗi khung 32 ms).
        silence_frames: usize,
        audio: Vec<f32>,
    },
    /// N25: người dùng nói tiếp sau `SpeculativePrefill` trong cùng lượt nói;
    /// huỷ prefill trước đang chạy (dừng chậm nhất trong một khúc) và mở lại
    /// khả năng bắn `SpeculativePrefill` cho khoảng lặng kế tiếp.
    SpeechResumed,
}

/// Assembles one utterance at chunk granularity and retains bounded idle audio
/// as historical pre-roll for the next `SpeechStart`.
pub struct TurnAudioBuffer {
    pre_roll: VecDeque<f32>,
    active: Option<Vec<f32>>,
    pre_roll_capacity: usize,
    speculative_triggered: bool,
    /// R5-3: số mẫu chờ thêm tối đa khi giữ lượt; 0 = tắt (hành vi cũ).
    extend_limit_samples: usize,
    /// Lần hỏi Smart Turn gần nhất trả "chưa xong".
    incomplete_hint: bool,
    /// Đang giữ lượt sau `SpeechEnd`: số mẫu đã chờ thêm.
    held_samples: Option<usize>,
}

impl TurnAudioBuffer {
    /// Âm thanh giữ lại trước `SpeechStart`, đủ cho phụ âm nhẹ đầu câu ("th", "ph") mà VAD chưa
    /// nhận ra. So với 96 ms, số câu sai từ đầu giảm ở cả bốn cặp đo, tổng 52 xuống 46 trên 200
    /// (FLEURS vi, 23/12/2026); tỉ lệ sai chung gần như không đổi.
    pub const PRE_ROLL_SAMPLES: usize = 16_000 * 4 / 10; // 400 ms @ 16kHz
    /// Khi Lyra đang nói thì giữ ít thôi: phần trước tiếng người dùng là tiếng Lyra còn sót trong mic.
    pub const PRE_ROLL_WHILE_SPEAKING_SAMPLES: usize = 5120; // 320 ms @ 16kHz, đủ các khung bắt đầu chặt và phần đầu chữ

    pub const MAX_TURN_SAMPLES: usize = 16_000 * 20; // 20 seconds @ 16kHz
    pub const MIN_TURN_SAMPLES: usize = 16_000 / 10; // 100ms @ 16kHz (1600 samples)

    pub fn new(pre_roll_capacity: usize) -> Self {
        Self {
            pre_roll: VecDeque::with_capacity(pre_roll_capacity),
            active: None,
            pre_roll_capacity,
            speculative_triggered: false,
            extend_limit_samples: 0,
            incomplete_hint: false,
            held_samples: None,
        }
    }

    /// R5-3: bật giữ lượt khi Smart Turn nói "chưa xong". `max_ms = 0` hoặc
    /// `enabled = false` là tắt, hành vi y như trước.
    pub fn set_turn_extension(&mut self, enabled: bool, max_ms: u64) {
        self.extend_limit_samples = if enabled { (max_ms as usize) * 16 } else { 0 };
        if self.extend_limit_samples == 0 {
            self.incomplete_hint = false;
        }
    }

    /// Ghi kết quả lần hỏi Smart Turn gần nhất (`true` = "chưa xong"). Mỗi lần
    /// hỏi ghi đè lần trước; không có mô hình thì gọi với `false`.
    pub fn note_turn_incomplete(&mut self, incomplete: bool) {
        self.incomplete_hint = incomplete && self.extend_limit_samples > 0;
    }

    /// Lượt đang được giữ chờ người nói tiếp (chỉ dùng cho test/telemetry).
    pub fn is_holding(&self) -> bool {
        self.held_samples.is_some()
    }

    pub fn ingest(&mut self, chunk: &[f32], events: &[VadEvent]) -> Vec<TurnAudioAction> {
        let mut actions = Vec::new();
        let mut chunk_attached = false;
        let mut hold_started_now = false;

        for event in events {
            match event {
                // Nói tiếp trong lúc giữ lượt: gộp vào cùng lượt, không phát
                // `Started` (sẽ huỷ thao tác đang chạy của lượt này, N25), nhưng
                // nếu đã bắn `SpeculativePrefill` thì phát `SpeechResumed` để
                // huỷ prefill cũ trong tối đa một khúc.
                VadEvent::SpeechStart if self.held_samples.is_some() => {
                    self.held_samples = None;
                    self.incomplete_hint = false;
                    if self.speculative_triggered {
                        self.speculative_triggered = false;
                        actions.push(TurnAudioAction::SpeechResumed);
                    }
                }
                VadEvent::SpeechResumed if self.active.is_some() && self.speculative_triggered => {
                    self.speculative_triggered = false;
                    actions.push(TurnAudioAction::SpeechResumed);
                }
                VadEvent::SpeechEnd
                    if self.active.is_some()
                        && self.held_samples.is_none()
                        && self.incomplete_hint
                        && self.extend_limit_samples > 0 =>
                {
                    if !chunk_attached && let Some(active) = self.active.as_mut() {
                        active.extend_from_slice(chunk);
                        chunk_attached = true;
                    }
                    self.held_samples = Some(0);
                    self.incomplete_hint = false;
                    hold_started_now = true;
                }
                VadEvent::SpeechStart if self.active.is_none() => {
                    self.active = Some(self.pre_roll.drain(..).collect());
                    self.speculative_triggered = false;
                    actions.push(TurnAudioAction::Started);
                }
                VadEvent::SpeculativeProbe {
                    consecutive_silence_frames,
                }
                | VadEvent::SilenceProbe {
                    consecutive_silence_frames: consecutive_silence_frames @ 4,
                } if self.active.is_some() && !self.speculative_triggered => {
                    let silence_frames = *consecutive_silence_frames;
                    self.speculative_triggered = true;
                    if !chunk_attached && let Some(active) = self.active.as_mut() {
                        active.extend_from_slice(chunk);
                        chunk_attached = true;
                    }
                    if let Some(active) = self.active.as_ref()
                        && active.len() >= Self::MIN_TURN_SAMPLES
                    {
                        actions.push(TurnAudioAction::SpeculativePrefill {
                            silence_frames,
                            audio: active.clone(),
                        });
                    }
                }
                VadEvent::SilenceProbe {
                    consecutive_silence_frames,
                } if self.active.is_some() => {
                    if !chunk_attached && let Some(active) = self.active.as_mut() {
                        active.extend_from_slice(chunk);
                        chunk_attached = true;
                    }
                    if let Some(active) = self.active.as_ref()
                        && active.len() >= Self::MIN_TURN_SAMPLES
                    {
                        actions.push(TurnAudioAction::SilenceProbe {
                            consecutive_silence_frames: *consecutive_silence_frames,
                            audio: active.clone(),
                        });
                    }
                }
                VadEvent::SpeechEnd if self.active.is_some() => {
                    self.speculative_triggered = false;
                    self.held_samples = None;
                    self.incomplete_hint = false;
                    if !chunk_attached && let Some(active) = self.active.as_mut() {
                        active.extend_from_slice(chunk);
                        chunk_attached = true;
                    }
                    if let Some(turn_data) = self.active.take() {
                        if turn_data.len() >= Self::MIN_TURN_SAMPLES {
                            actions.push(TurnAudioAction::Ended(turn_data));
                        } else if !turn_data.is_empty() {
                            self.push_pre_roll(&turn_data);
                        }
                    }
                }
                _ => {}
            }
        }

        // Đang giữ lượt: đếm thời gian chờ theo số mẫu; hết hạn thì chốt như cũ.
        if !hold_started_now && let Some(waited) = self.held_samples {
            let waited = waited + chunk.len();
            if let Some(active) = self.active.as_mut()
                && !chunk_attached
            {
                active.extend_from_slice(chunk);
                chunk_attached = true;
            }
            if waited >= self.extend_limit_samples {
                self.held_samples = None;
                self.speculative_triggered = false;
                if let Some(turn_data) = self.active.take() {
                    if turn_data.len() >= Self::MIN_TURN_SAMPLES {
                        actions.push(TurnAudioAction::Ended(turn_data));
                    } else if !turn_data.is_empty() {
                        self.push_pre_roll(&turn_data);
                    }
                }
            } else {
                self.held_samples = Some(waited);
            }
        }

        if !chunk_attached && let Some(active) = self.active.as_mut() {
            active.extend_from_slice(chunk);
            chunk_attached = true;
            if active.len() >= Self::MAX_TURN_SAMPLES {
                self.held_samples = None;
                let speech = self.active.take().unwrap_or_default();
                if speech.len() >= Self::MIN_TURN_SAMPLES {
                    actions.push(TurnAudioAction::Ended(speech));
                }
                // Silent re-arming for continuous noise / speech segmentation.
                // CRITICAL: Do NOT emit Started here, because downstream in
                // WebRTCActor::handle_vad_start, Started triggers cancel_active_operations(),
                // which would immediately abort the in-flight STT task of the 20s turn above!
                self.active = Some(Vec::new());
            }
        }
        if self.active.is_none() && !chunk_attached {
            self.push_pre_roll(chunk);
        }

        actions
    }

    pub fn ingest_event(
        &mut self,
        chunk: &[f32],
        vad_event: Option<VadEvent>,
    ) -> Option<TurnAudioAction> {
        let events = match vad_event {
            Some(ev) => vec![ev],
            None => Vec::new(),
        };
        self.ingest(chunk, &events).into_iter().next()
    }

    /// Bỏ bớt phần âm cũ nhất, chỉ giữ `max_samples` mẫu trước tiếng nói sắp tới.
    pub fn trim_pre_roll(&mut self, max_samples: usize) {
        let excess = self.pre_roll.len().saturating_sub(max_samples);
        self.pre_roll.drain(..excess);
    }

    fn push_pre_roll(&mut self, chunk: &[f32]) {
        if self.pre_roll_capacity == 0 {
            return;
        }
        if chunk.len() >= self.pre_roll_capacity {
            self.pre_roll.clear();
            self.pre_roll.extend(
                chunk[chunk.len() - self.pre_roll_capacity..]
                    .iter()
                    .copied(),
            );
            return;
        }

        let overflow = self
            .pre_roll
            .len()
            .saturating_add(chunk.len())
            .saturating_sub(self.pre_roll_capacity);
        self.pre_roll.drain(..overflow);
        self.pre_roll.extend(chunk.iter().copied());
    }

    /// Immediately force the current turn to end and extract accumulated speech audio.
    /// Used by Stage 1 Fast Cutoff when Smart Turn confirms turn completion at the probe frame (~192ms).
    pub fn force_end(&mut self) -> Option<Vec<f32>> {
        self.speculative_triggered = false;
        self.held_samples = None;
        self.incomplete_hint = false;
        if let Some(turn_data) = self.active.take() {
            if turn_data.len() >= Self::MIN_TURN_SAMPLES {
                Some(turn_data)
            } else {
                if !turn_data.is_empty() {
                    self.push_pre_roll(&turn_data);
                }
                None
            }
        } else {
            None
        }
    }
}

/// DSP state owned by exactly one WebSocket connection.
///
/// VAD/GTCRN forks share their immutable loaded model, but all recurrent,
/// buffering, debounce, and AEC state is connection-local.
#[derive(Clone)]
pub struct VoiceSessionAudio {
    vad: Arc<Mutex<Option<VadEngine>>>,
    denoiser: Arc<Mutex<Option<GtcrnDenoiser>>>,
    denoise_vad_only: bool,
    /// Phiên này được dùng bộ khử ồn khi có model.
    denoise_allowed: bool,
    turn_shadow: Arc<Mutex<Option<SmartTurnClassifier>>>,
    aec: SessionAec,
    loopback: Arc<Mutex<Option<WasapiLoopbackCapturer>>>,
    #[cfg(any(test, feature = "test-voice-hooks"))]
    test_vad: Option<TestVadHook>,
    #[cfg(any(test, feature = "test-voice-hooks"))]
    test_denoiser: Option<TestDenoiserHook>,
}

impl VoiceSessionAudio {
    pub fn new(
        vad: Option<VadEngine>,
        denoiser: Option<GtcrnDenoiser>,
        aec: Option<SelfEchoCanceller>,
    ) -> Self {
        Self::with_components(vad, denoiser, None, aec, None)
    }

    pub fn with_components(
        vad: Option<VadEngine>,
        denoiser: Option<GtcrnDenoiser>,
        turn_shadow: Option<SmartTurnClassifier>,
        aec: Option<SelfEchoCanceller>,
        loopback: Option<WasapiLoopbackCapturer>,
    ) -> Self {
        Self {
            vad: Arc::new(Mutex::new(vad)),
            denoiser: Arc::new(Mutex::new(denoiser)),
            denoise_vad_only: false,
            denoise_allowed: true,
            turn_shadow: Arc::new(Mutex::new(turn_shadow)),
            aec: Arc::new(Mutex::new(aec)),
            loopback: Arc::new(Mutex::new(loopback)),
            #[cfg(any(test, feature = "test-voice-hooks"))]
            test_vad: None,
            #[cfg(any(test, feature = "test-voice-hooks"))]
            test_denoiser: None,
        }
    }

    /// Fork the process-level model holders into state owned by one desktop session.
    pub async fn from_app_state(state: &AppState) -> Self {
        Self::from_app_state_with_options(state, VoiceSessionOptions::desktop()).await
    }

    /// Fork the process-level model holders into state owned by one session with explicit AEC/denoise/loopback options.
    pub async fn from_app_state_with_options(
        state: &AppState,
        options: VoiceSessionOptions,
    ) -> Self {
        let vad = state.vad.lock().await.as_ref().map(VadEngine::fork_session);
        let denoiser = {
            let guard = state.denoiser.lock().await;
            if should_enable_session_denoiser(&options, guard.is_some()) {
                guard.as_ref().map(GtcrnDenoiser::fork_session)
            } else {
                None
            }
        };
        let denoise_vad_only = options
            .denoise_vad_only_override
            .unwrap_or_else(denoise_vad_only_enabled);
        let turn_shadow = state
            .turn_shadow
            .lock()
            .await
            .as_ref()
            .map(SmartTurnClassifier::fork_session);
        let aec_delay_ms = options.aec_render_delay_ms;
        let aec = match options.aec_override {
            Some(false) => None,
            Some(true) => Some(SelfEchoCanceller::with_render_delay_ms(aec_delay_ms)),
            None => state
                .aec
                .lock()
                .await
                .as_ref()
                .map(|_| SelfEchoCanceller::with_render_delay_ms(aec_delay_ms)),
        };

        let aec_arc = Arc::new(Mutex::new(aec));
        // Chỉ WASAPI mới thu lại được đầu ra; nơi khác lệnh này mở nhầm chính thiết bị loa.
        let loopback = if cfg!(target_os = "windows")
            && options.enable_wasapi_loopback
            && aec_arc.lock().map(|g| g.is_some()).unwrap_or(false)
        {
            match WasapiLoopbackCapturer::start(Arc::clone(&aec_arc)) {
                Ok(capturer) => {
                    tracing::info!(
                        device = capturer.device_name(),
                        sample_rate = capturer.sample_rate(),
                        channels = capturer.channels(),
                        "WASAPI loopback audio capture active for AEC3"
                    );
                    Some(capturer)
                }
                Err(err) => {
                    tracing::warn!(
                        "Could not start WASAPI loopback capture: {err}; continuing with software TTS reference only"
                    );
                    None
                }
            }
        } else {
            None
        };

        Self {
            vad: Arc::new(Mutex::new(vad)),
            denoiser: Arc::new(Mutex::new(denoiser)),
            denoise_vad_only,
            denoise_allowed: should_enable_session_denoiser(&options, true),
            turn_shadow: Arc::new(Mutex::new(turn_shadow)),
            aec: aec_arc,
            loopback: Arc::new(Mutex::new(loopback)),
            #[cfg(any(test, feature = "test-voice-hooks"))]
            test_vad: None,
            #[cfg(any(test, feature = "test-voice-hooks"))]
            test_denoiser: None,
        }
    }

    /// Phiên dựng lúc chưa có model thì lấy phần còn thiếu ngay khi `state` có.
    ///
    /// Widget mở phiên lúc khởi động. Lần chạy đầu model tải xong sau đó, nên không lấy lại thì mic
    /// không nghe thấy gì tới khi mở lại Lyra. Đã có VAD thì trả về ngay; khoá đang bận thì chờ
    /// khối tiếng sau.
    pub fn adopt_missing_models(&self, state: &AppState) {
        let Ok(mut vad) = self.vad.lock() else {
            return;
        };
        if vad.is_some() {
            return;
        }
        let (Ok(new_vad), Ok(new_denoiser), Ok(new_shadow)) = (
            state.vad.try_lock(),
            state.denoiser.try_lock(),
            state.turn_shadow.try_lock(),
        ) else {
            return;
        };
        let Some(new_vad) = new_vad.as_ref() else {
            return;
        };
        *vad = Some(new_vad.fork_session());
        if self.denoise_allowed
            && let Ok(mut denoiser) = self.denoiser.lock()
            && denoiser.is_none()
        {
            *denoiser = new_denoiser.as_ref().map(GtcrnDenoiser::fork_session);
        }
        if let Ok(mut shadow) = self.turn_shadow.lock()
            && shadow.is_none()
        {
            *shadow = new_shadow.as_ref().map(SmartTurnClassifier::fork_session);
        }
        tracing::info!("Phiên thoại đã nhận model vừa tải");
    }

    /// Cấu hình cờ `denoise_vad_only` trực tiếp cho phiên (tiện cho test và pipeline-wer).
    pub fn with_denoise_vad_only(mut self, enabled: bool) -> Self {
        self.denoise_vad_only = enabled;
        self
    }

    #[cfg(any(test, feature = "test-voice-hooks"))]
    #[doc(hidden)]
    pub fn with_test_vad(mut self, hook: TestVadHook) -> Self {
        self.test_vad = Some(hook);
        self
    }

    #[cfg(any(test, feature = "test-voice-hooks"))]
    #[doc(hidden)]
    pub fn with_test_denoiser(mut self, hook: TestDenoiserHook) -> Self {
        self.test_denoiser = Some(hook);
        self
    }

    /// Kiểm tra phiên này có đang bật AEC3 phần mềm hay không.
    pub fn has_aec(&self) -> bool {
        self.aec.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// Bật AEC3 cho phiên khi micro đi thẳng từ lõi, không còn khử vọng của trình duyệt.
    /// Trả `true` nếu chính lần gọi này bật, để nơi gọi biết mà tắt lại khi micro đóng.
    pub fn enable_aec(&self) -> bool {
        match self.aec.lock() {
            Ok(mut guard) if guard.is_none() => {
                *guard = Some(SelfEchoCanceller::new());
                true
            }
            _ => false,
        }
    }

    /// Tắt AEC3 của phiên, đối xứng với [`Self::enable_aec`].
    pub fn disable_aec(&self) {
        if let Ok(mut guard) = self.aec.lock() {
            *guard = None;
        }
    }

    /// Độ trễ bù tham chiếu render (ms) của bộ AEC3 trên phiên này; `None` nếu AEC3 tắt.
    pub fn aec_render_delay_ms(&self) -> Option<u32> {
        self.aec
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(SelfEchoCanceller::render_delay_ms))
    }

    /// Kiểm tra phiên này có đang bật bộ khử ồn GTCRN hay không.
    pub fn has_denoiser(&self) -> bool {
        self.denoiser.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// Kiểm tra phiên này có đang chạy chế độ GTCRN chỉ phục vụ VAD (giữ âm hậu-AEC cho STT/Wake) hay không.
    pub fn is_denoise_vad_only(&self) -> bool {
        self.denoise_vad_only
    }

    pub fn evaluate_turn(&self, samples: &[f32]) -> Option<Result<AdaptiveTurnDecision, String>> {
        let guard = self.turn_shadow.lock().ok()?;
        guard.as_ref().map(|c| c.evaluate_turn(samples))
    }

    /// Xem [`VadEngine::set_strict_start`].
    pub fn set_vad_strict_start(&self, strict: bool) {
        if let Ok(mut guard) = self.vad.lock()
            && let Some(vad) = guard.as_mut()
        {
            vad.set_strict_start(strict);
        }
    }

    pub fn force_vad_speech_end(&self) {
        if let Ok(mut guard) = self.vad.lock()
            && let Some(vad) = guard.as_mut()
        {
            vad.force_speech_end();
        }
    }

    pub fn loopback_capturer(&self) -> Option<WasapiLoopbackCapturer> {
        self.loopback.lock().ok().and_then(|g| g.clone())
    }

    pub fn aec_handle(&self) -> SessionAec {
        Arc::clone(&self.aec)
    }

    pub fn reset_aec(&self) {
        if let Ok(mut guard) = self.aec.lock()
            && let Some(aec) = guard.as_mut()
        {
            aec.reset();
        }
    }

    pub fn reset_vad(&self) {
        if let Ok(mut guard) = self.vad.lock() {
            let Some(vad) = guard.as_mut() else {
                return;
            };
            vad.reset();
        }
    }

    pub fn reset_denoiser(&self) {
        if let Ok(mut guard) = self.denoiser.lock() {
            let Some(denoiser) = guard.as_mut() else {
                return;
            };
            denoiser.reset();
        }
    }

    /// Reset all DSP audio pipeline components (VAD recurrent state, GTCRN denoiser caches, and AEC render history).
    pub fn reset_dsp(&self) {
        self.reset_vad();
        self.reset_denoiser();
        self.reset_aec();
    }

    pub fn clear_aec_render(&self) {
        if let Ok(mut guard) = self.aec.lock()
            && let Some(aec) = guard.as_mut()
        {
            aec.clear_render();
        }
    }

    fn run_vad_on_slice(&self, audio: &[f32]) -> Result<Vec<(VadEvent, f32)>, String> {
        #[cfg(any(test, feature = "test-voice-hooks"))]
        if let Some(ref hook) = self.test_vad {
            return Ok(hook(audio));
        }

        let mut guard = self
            .vad
            .lock()
            .map_err(|_| "WebSocket VAD mutex poisoned".to_string())?;
        match guard.as_mut() {
            Some(vad) => vad.process_audio(audio),
            None => Ok(Vec::new()),
        }
    }

    /// Run the synchronous capture chain. Call only from `spawn_blocking`.
    ///
    /// Thứ tự xử lý (`K176 / R8-14`):
    /// 1. `AEC3` luôn chạy trước điểm rẽ nhánh để cả VAD lẫn STT/Smart Turn/Wake đều được khử vọng loa ngoài.
    /// 2. `GTCRN` chạy trên âm hậu-AEC:
    ///    - Khi `denoise_vad_only = true`: âm sau GTCRN **chỉ** đưa vào Silero VAD; `speech_samples` trả về
    ///      giữ nguyên âm hậu-AEC (0 sao chép thừa khi GTCRN tắt).
    ///    - Khi `denoise_vad_only = false`: âm sau GTCRN nuôi cả VAD lẫn `speech_samples` (hành vi trước 23/12/2026).
    pub fn process_mic(&self, samples: Vec<f32>) -> Result<MicProcessingOutput, String> {
        let mut post_aec = samples;

        {
            let mut guard = self
                .aec
                .lock()
                .map_err(|_| "WebSocket AEC mutex poisoned".to_string())?;
            if let Some(aec) = guard.as_mut() {
                match aec.process_capture(&post_aec) {
                    Ok(output) => post_aec = output,
                    Err(error) => tracing::error!("AEC process_capture failed: {}", error),
                }
            }
        }

        #[cfg(any(test, feature = "test-voice-hooks"))]
        let mut denoised_opt: Option<Vec<f32>> = self.test_denoiser.as_ref().map(|h| h(&post_aec));
        #[cfg(not(any(test, feature = "test-voice-hooks")))]
        let mut denoised_opt: Option<Vec<f32>> = None;

        if denoised_opt.is_none() {
            let mut guard = self
                .denoiser
                .lock()
                .map_err(|_| "WebSocket denoiser mutex poisoned".to_string())?;
            if let Some(denoiser) = guard.as_mut() {
                match denoiser.process_audio(&post_aec) {
                    Ok(output) => denoised_opt = Some(output),
                    Err(error) => tracing::error!("GTCRN denoise failed: {}", error),
                }
            }
        }

        if let Some(denoised) = denoised_opt {
            let events = self.run_vad_on_slice(&denoised)?;
            let speech_samples = if self.denoise_vad_only {
                post_aec
            } else {
                denoised
            };
            return Ok(MicProcessingOutput {
                events,
                speech_samples,
            });
        }

        let events = self.run_vad_on_slice(&post_aec)?;
        Ok(MicProcessingOutput {
            events,
            speech_samples: post_aec,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{TurnAudioAction, TurnAudioBuffer, VoiceSessionAudio};
    use crate::webrtc::aec::SelfEchoCanceller;
    use crate::webrtc::vad::VadEvent;
    use std::sync::Arc;

    #[test]
    fn websocket_sessions_never_share_aec_state() {
        let session_a = VoiceSessionAudio::new(None, None, Some(SelfEchoCanceller::new()));
        let session_b = VoiceSessionAudio::new(None, None, Some(SelfEchoCanceller::new()));

        let aec_a = session_a.aec_handle();
        let aec_b = session_b.aec_handle();

        assert!(
            !Arc::ptr_eq(&aec_a, &aec_b),
            "TTS render/capture state must be owned by one WebSocket only"
        );
    }

    #[test]
    fn bat_aec_khi_micro_di_thang_tu_loi_roi_tat_lai() {
        let session = VoiceSessionAudio::new(None, None, None);
        assert!(session.enable_aec());
        assert!(session.has_aec());
        assert!(
            !session.enable_aec(),
            "đã bật sẵn thì không nhận là mình bật"
        );
        session.disable_aec();
        assert!(!session.has_aec());
    }

    #[test]
    fn cat_bot_pre_roll_giu_phan_moi_nhat() {
        let mut buffer = TurnAudioBuffer::new(6_400);
        buffer.ingest(&vec![0.1; 4_000], &[]);
        buffer.ingest(&vec![0.2; 1_000], &[]);
        buffer.trim_pre_roll(1_536);
        buffer.ingest(&vec![0.5; 1_600], &[VadEvent::SpeechStart]);

        let turn = buffer.force_end().expect("có lượt nói");
        assert_eq!(turn.len(), 1_536 + 1_600);
        assert_eq!((turn[535], turn[536], turn[1_536]), (0.1, 0.2, 0.5));
    }

    #[test]
    fn turn_audio_uses_historical_pre_roll_and_keeps_each_chunk_once() {
        let mut buffer = TurnAudioBuffer::new(300);
        assert!(buffer.ingest(&vec![1.0; 300], &[]).is_empty());

        let started = buffer.ingest(&vec![2.0; 800], &[VadEvent::SpeechStart]);
        assert!(matches!(started.as_slice(), [TurnAudioAction::Started]));
        assert!(buffer.ingest(&vec![3.0; 200], &[]).is_empty());

        let ended = buffer.ingest(&vec![4.0; 500], &[VadEvent::SpeechEnd]);
        let [TurnAudioAction::Ended(audio)] = ended.as_slice() else {
            panic!("SpeechEnd must emit exactly one completed turn");
        };

        // 300 pre-roll + 800 start + 200 mid + 500 end = 1800 samples (>= MIN_TURN_SAMPLES 1600)
        assert_eq!(audio.len(), 1800);
        assert_eq!(&audio[..300], &[1.0; 300]);
        assert_eq!(&audio[300..1100], &[2.0; 800]);
        assert_eq!(&audio[1100..1300], &[3.0; 200]);
        assert_eq!(&audio[1300..], &[4.0; 500]);

        assert!(buffer.ingest(&vec![5.0; 300], &[]).is_empty());
        assert!(matches!(
            buffer
                .ingest(&vec![6.0; 800], &[VadEvent::SpeechStart])
                .as_slice(),
            [TurnAudioAction::Started]
        ));
        let next_ended = buffer.ingest(&vec![7.0; 800], &[VadEvent::SpeechEnd]);
        let [TurnAudioAction::Ended(next_audio)] = next_ended.as_slice() else {
            panic!("next SpeechEnd must emit exactly one completed turn");
        };

        // 300 pre-roll + 800 start + 800 end = 1900 samples (>= MIN_TURN_SAMPLES 1600)
        assert_eq!(next_audio.len(), 1900);
        assert_eq!(&next_audio[..300], &[5.0; 300]);
        assert_eq!(&next_audio[300..1100], &[6.0; 800]);
        assert_eq!(&next_audio[1100..], &[7.0; 800]);
    }

    #[test]
    fn turn_audio_terminates_when_exceeding_max_turn_samples_ceiling() {
        let mut buffer = TurnAudioBuffer::new(1536);
        let chunk = vec![0.2f32; 1600];

        // 60 seconds of continuous speech = 600 chunks of 1600 samples = 960,000 samples.
        // Chunk 0 has SpeechStart, subsequent chunks have empty VAD events &[] (VAD stuck in speech mode).
        let mut ended_turns = Vec::new();
        let mut started_count = 0usize;

        for chunk_idx in 0..600 {
            let events = if chunk_idx == 0 {
                vec![VadEvent::SpeechStart]
            } else {
                vec![]
            };

            let actions = buffer.ingest(&chunk, &events);

            for action in actions {
                match action {
                    TurnAudioAction::Started => started_count += 1,
                    TurnAudioAction::Ended(audio) => ended_turns.push(audio),
                    TurnAudioAction::SilenceProbe { .. } => {}
                    TurnAudioAction::SpeculativePrefill { .. } => {}
                    TurnAudioAction::SpeechResumed => {}
                }
            }
        }

        // Exactly 3 turns must terminate across 60 seconds (at chunks 200, 400, 600)
        assert_eq!(
            ended_turns.len(),
            3,
            "60s continuous speech must emit exactly 3 turns"
        );
        // Silent re-arming must NOT emit Started actions on ceiling transitions (Started count remains 1)
        assert_eq!(
            started_count, 1,
            "Must only emit the initial Started action (silent re-arming emits no Started)"
        );

        let mut total_samples = 0;
        for (idx, turn) in ended_turns.iter().enumerate() {
            assert_eq!(
                turn.len(),
                TurnAudioBuffer::MAX_TURN_SAMPLES,
                "Turn {} must terminate at exactly MAX_TURN_SAMPLES (320,000 samples)",
                idx + 1
            );
            total_samples += turn.len();
        }
        assert_eq!(
            total_samples, 960_000,
            "Total samples across all 3 turns must equal 960,000 (zero sample drop)"
        );

        // Test trailing SpeechEnd with < 1600 samples:
        // Turn 4 is currently active with 0 samples.
        // Ingest a sub-minimum chunk of 800 samples (< MIN_TURN_SAMPLES = 1600) with SpeechEnd.
        let small_chunk = vec![0.3f32; 800];
        let trailing_actions = buffer.ingest(&small_chunk, &[VadEvent::SpeechEnd]);
        // Must NOT emit Ended action because 800 < MIN_TURN_SAMPLES (1600)
        assert!(
            trailing_actions.is_empty(),
            "Trailing SpeechEnd with < 1600 samples must be filtered out"
        );

        // Verify the 800 samples were recycled into pre-roll:
        // When a new SpeechStart arrives, it should recover the recycled pre-roll samples.
        let new_start = buffer.ingest(&vec![0.5f32; 1600], &[VadEvent::SpeechStart]);
        assert_eq!(new_start, vec![TurnAudioAction::Started]);
        let next_turn_actions = buffer.ingest(&vec![0.5f32; 1600], &[VadEvent::SpeechEnd]);
        assert_eq!(next_turn_actions.len(), 1);
        let TurnAudioAction::Ended(ref next_audio) = next_turn_actions[0] else {
            panic!("Expected Ended turn");
        };
        // 800 pre-roll samples + 1600 start chunk + 1600 end chunk = 4000 samples
        assert_eq!(next_audio.len(), 800 + 1600 + 1600);
        assert_eq!(&next_audio[..800], &small_chunk[..]);
    }

    #[test]
    fn turn_audio_ingest_event_convenience_helper() {
        let mut buffer = TurnAudioBuffer::new(800);
        assert!(buffer.ingest_event(&vec![1.0; 800], None).is_none());
        assert_eq!(
            buffer.ingest_event(&vec![2.0; 800], Some(VadEvent::SpeechStart)),
            Some(TurnAudioAction::Started)
        );
        let ended = buffer.ingest_event(&vec![3.0; 800], Some(VadEvent::SpeechEnd));
        let Some(TurnAudioAction::Ended(audio)) = ended else {
            panic!("Expected Ended turn from helper");
        };
        assert_eq!(audio.len(), 2400);
    }

    /// Lần chạy đầu: widget mở phiên khi chưa có model, tải xong thì mic phải nghe được luôn.
    #[tokio::test]
    async fn open_session_adopts_models_downloaded_later() {
        let model = crate::webrtc::vad::resolve_model_path("models/nemotron-asr");
        if !model.exists() {
            eprintln!("skip: Silero VAD model not present");
            return;
        }
        let state =
            crate::webrtc::pipeline::aec_render_pacing_tests::build_minimal_test_app_state();
        *state.vad.lock().await = None;
        let options = super::VoiceSessionOptions {
            enable_wasapi_loopback: false,
            ..super::VoiceSessionOptions::desktop()
        };
        let session = VoiceSessionAudio::from_app_state_with_options(&state, options).await;
        let has_vad = || session.vad.lock().unwrap().is_some();
        session.adopt_missing_models(&state);
        assert!(!has_vad(), "chưa tải thì chưa có gì để nhận");

        let engine = super::VadEngine::new(&model, Default::default()).expect("nạp Silero VAD");
        *state.vad.lock().await = Some(engine);
        session.adopt_missing_models(&state);
        assert!(has_vad(), "phiên đang mở phải nhận VAD vừa tải");
    }

    #[test]
    fn voice_session_audio_aec_reset_and_clear_render() {
        let session = VoiceSessionAudio::new(None, None, Some(SelfEchoCanceller::new()));
        let aec_handle = session.aec_handle();
        {
            let mut guard = aec_handle.lock().unwrap();
            let aec = guard.as_mut().unwrap();
            aec.push_render(&[0.5; 320], 16000);
            assert_eq!(aec.render_queue_len(), 320);
        }

        session.clear_aec_render();
        {
            let guard = aec_handle.lock().unwrap();
            let aec = guard.as_ref().unwrap();
            assert_eq!(aec.render_queue_len(), 0);
        }

        session.reset_aec();
    }

    #[test]
    fn test_turn_audio_buffer_silence_probe_and_force_end() {
        let mut buffer = TurnAudioBuffer::new(800);
        // Start speech
        let started = buffer.ingest(&vec![1.0; 800], &[VadEvent::SpeechStart]);
        assert_eq!(started, vec![TurnAudioAction::Started]);

        // Mid speech chunk
        let mid = buffer.ingest(&vec![2.0; 800], &[]);
        assert!(mid.is_empty());

        // Probe event at frame 6 (~192ms)
        let probe = buffer.ingest(
            &vec![0.0; 160],
            &[VadEvent::SilenceProbe {
                consecutive_silence_frames: 6,
            }],
        );
        assert_eq!(probe.len(), 1);
        let TurnAudioAction::SilenceProbe {
            consecutive_silence_frames,
            ref audio,
        } = probe[0]
        else {
            panic!("Expected SilenceProbe action");
        };
        assert_eq!(consecutive_silence_frames, 6);
        // 800 + 800 + 160 = 1760 samples
        assert_eq!(audio.len(), 1760);

        // Verify active buffer is STILL intact (not consumed by probe)
        assert!(buffer.active.is_some());

        // Stage 1 Fast Cutoff forces end
        let forced = buffer.force_end();
        assert!(forced.is_some());
        let forced_audio = forced.unwrap();
        assert_eq!(forced_audio.len(), 1760);
        assert!(buffer.active.is_none());
    }

    #[test]
    fn test_turn_audio_buffer_speculative_prefill_trigger() {
        let mut buffer = TurnAudioBuffer::new(800);
        // Start speech
        let started = buffer.ingest(&vec![1.0; 800], &[VadEvent::SpeechStart]);
        assert_eq!(started, vec![TurnAudioAction::Started]);

        // Mid speech
        let mid = buffer.ingest(&vec![2.0; 800], &[]);
        assert!(mid.is_empty());

        // At frame 4 (128 ms silence mark), SpeculativeProbe fires
        let spec = buffer.ingest(
            &vec![0.0; 160],
            &[VadEvent::SpeculativeProbe {
                consecutive_silence_frames: 4,
            }],
        );
        assert_eq!(spec.len(), 1);
        let TurnAudioAction::SpeculativePrefill {
            silence_frames,
            ref audio,
        } = spec[0]
        else {
            panic!("Expected SpeculativePrefill action at frame 4");
        };
        assert_eq!(silence_frames, 4);
        // 800 + 800 + 160 = 1760 samples
        assert_eq!(audio.len(), 1760);
        assert!(
            buffer.active.is_some(),
            "Buffer must remain active during speculative prefill"
        );

        // Next frame (frame 5) with empty events does NOT re-trigger speculative prefill
        let mid2 = buffer.ingest(&vec![0.0; 160], &[]);
        assert!(mid2.is_empty());

        // At frame 6 (~192ms mark), SilenceProbe fires
        let probe = buffer.ingest(
            &vec![0.0; 160],
            &[VadEvent::SilenceProbe {
                consecutive_silence_frames: 6,
            }],
        );
        assert_eq!(probe.len(), 1);
        assert!(matches!(
            probe[0],
            TurnAudioAction::SilenceProbe {
                consecutive_silence_frames: 6,
                ..
            }
        ));

        // Fast cutoff ends turn
        let ended = buffer.force_end();
        assert!(ended.is_some());
        assert_eq!(ended.unwrap().len(), 2080);
    }

    // ---- K176 / K175-1: GTCRN VAD-only split & Cup hardware_aec denoise control ----

    #[test]
    fn k176_denoise_vad_only_tach_luong_vad_va_speech_samples() {
        use std::sync::Mutex;

        // Tín hiệu tổng hợp hậu-AEC rõ rệt: 512 mẫu giá trị 0.80.
        // Bộ khử ồn giả lập biến đổi tín hiệu thành 0.25 để phân biệt tuyệt đối hai luồng.
        let input = vec![0.80_f32; 512];
        let denoiser_hook = Arc::new(|src: &[f32]| src.iter().map(|s| s * 0.3125).collect());

        // 1. Chế độ denoise_vad_only = true: VAD nhận âm sau GTCRN (0.25), speech_samples giữ nguyên hậu-AEC (0.80).
        let vad_seen_only = Arc::new(Mutex::new(Vec::<f32>::new()));
        let vad_capture_only = Arc::clone(&vad_seen_only);
        let session_vad_only = VoiceSessionAudio::new(None, None, None)
            .with_denoise_vad_only(true)
            .with_test_denoiser(denoiser_hook.clone())
            .with_test_vad(Arc::new(move |samples: &[f32]| {
                *vad_capture_only.lock().unwrap() = samples.to_vec();
                vec![(VadEvent::SpeechStart, 0.99)]
            }));

        assert!(session_vad_only.is_denoise_vad_only());
        let out_vad_only = session_vad_only
            .process_mic(input.clone())
            .expect("process_mic vad_only");
        assert_eq!(out_vad_only.events.len(), 1);
        assert_eq!(
            out_vad_only.speech_samples, input,
            "khi denoise_vad_only=true, speech_samples cho STT/Smart Turn/Wake phải giữ nguyên tín hiệu hậu-AEC"
        );
        let vad_buf = vad_seen_only.lock().unwrap();
        assert_eq!(
            *vad_buf,
            vec![0.25_f32; 512],
            "khi denoise_vad_only=true, Silero VAD phải nhận tín hiệu đã qua GTCRN"
        );
        assert_ne!(
            out_vad_only.speech_samples, *vad_buf,
            "luồng VAD và luồng STT phải tách biệt khi denoise_vad_only=true"
        );

        // 2. Chế độ cũ denoise_vad_only = false: cả VAD lẫn speech_samples đều nhận âm sau GTCRN (0.25).
        let vad_seen_full = Arc::new(Mutex::new(Vec::<f32>::new()));
        let vad_capture_full = Arc::clone(&vad_seen_full);
        let session_full = VoiceSessionAudio::new(None, None, None)
            .with_denoise_vad_only(false)
            .with_test_denoiser(denoiser_hook)
            .with_test_vad(Arc::new(move |samples: &[f32]| {
                *vad_capture_full.lock().unwrap() = samples.to_vec();
                vec![(VadEvent::SpeechStart, 0.95)]
            }));

        assert!(!session_full.is_denoise_vad_only());
        let out_full = session_full.process_mic(input).expect("process_mic full");
        assert_eq!(
            out_full.speech_samples,
            vec![0.25_f32; 512],
            "khi denoise_vad_only=false, speech_samples phải giữ hành vi cũ (sau GTCRN)"
        );
        assert_eq!(*vad_seen_full.lock().unwrap(), vec![0.25_f32; 512]);
    }

    #[test]
    fn k176_cup_hardware_aec_options_va_che_do_denoise() {
        use super::{
            CupHardwareAecDenoiseMode, VoiceSessionOptions, parse_cup_hardware_aec_denoise_mode,
            should_enable_session_denoiser,
        };

        // 1. Parse LIVA_CUP_HARDWARE_AEC_DENOISE
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(None),
            CupHardwareAecDenoiseMode::Off
        );
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(Some("off")),
            CupHardwareAecDenoiseMode::Off
        );
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(Some("vad_only")),
            CupHardwareAecDenoiseMode::VadOnly
        );
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(Some("vad-only")),
            CupHardwareAecDenoiseMode::VadOnly
        );
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(Some("full")),
            CupHardwareAecDenoiseMode::Full
        );
        assert_eq!(
            parse_cup_hardware_aec_denoise_mode(Some("bogus_mode")),
            CupHardwareAecDenoiseMode::Off
        );

        // 2. Cup hardware_aec = true (mặc định Off): tắt cả AEC3 lẫn GTCRN cô lập cho phiên Cốc.
        let cup_hw_off =
            VoiceSessionOptions::cup_with_denoise_mode(true, CupHardwareAecDenoiseMode::Off);
        assert_eq!(cup_hw_off.aec_override, Some(false));
        assert_eq!(cup_hw_off.denoise_override, Some(false));
        assert!(!cup_hw_off.enable_wasapi_loopback);
        assert!(
            !should_enable_session_denoiser(&cup_hw_off, true),
            "Cup hardware_aec=true mặc định phải tắt GTCRN kể cả khi AppState có denoiser"
        );

        // 3. Cup hardware_aec = true với vad_only / full: bật lại GTCRN để A/B trên Pi.
        let cup_hw_vad =
            VoiceSessionOptions::cup_with_denoise_mode(true, CupHardwareAecDenoiseMode::VadOnly);
        assert_eq!(cup_hw_vad.aec_override, Some(false));
        assert_eq!(cup_hw_vad.denoise_override, None);
        assert_eq!(cup_hw_vad.denoise_vad_only_override, Some(true));
        assert!(should_enable_session_denoiser(&cup_hw_vad, true));

        let cup_hw_full =
            VoiceSessionOptions::cup_with_denoise_mode(true, CupHardwareAecDenoiseMode::Full);
        assert_eq!(cup_hw_full.denoise_vad_only_override, Some(false));
        assert!(should_enable_session_denoiser(&cup_hw_full, true));

        // 4. Cup không có hardware_aec và Desktop giữ nguyên hành vi kế thừa denoiser của lõi.
        let cup_sw =
            VoiceSessionOptions::cup_with_denoise_mode(false, CupHardwareAecDenoiseMode::Off);
        assert_eq!(cup_sw.aec_override, None);
        assert_eq!(cup_sw.denoise_override, None);
        assert!(should_enable_session_denoiser(&cup_sw, true));

        let desktop = VoiceSessionOptions::desktop();
        assert_eq!(desktop.aec_override, None);
        assert_eq!(desktop.denoise_override, None);
        assert_eq!(desktop.denoise_vad_only_override, None);
        assert!(desktop.enable_wasapi_loopback);
        assert!(should_enable_session_denoiser(&desktop, true));
    }
}
