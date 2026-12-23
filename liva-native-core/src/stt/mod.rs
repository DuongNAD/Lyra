pub mod anti_hallucination;
pub mod dsp;
pub mod engine;
pub mod lang;
pub mod parakeet;
pub mod qwen_asr;
pub mod tokenizer;
pub mod wake_crops;
pub mod wake_spotter;

use dsp::SttDsp;
use engine::SttEngine;
use parakeet::ParakeetVi;
pub(crate) use parakeet::WakeHeard;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tokenizer::SttTokenizer;

/// Trần số token Nemotron tích luỹ trong một câu (vượt thì bỏ token cũ nhất,
/// cùng ngữ nghĩa "giữ đuôi" với `parakeet::STREAMING_BUFFER_MAX_SAMPLES`).
/// 20 s âm thanh ≈ 20 s / 80 ms = 250 khung; 4096 dư xa cho lời nói thật.
pub(crate) const NEMOTRON_MAX_ACCUMULATED_TOKENS: usize = 4096;

/// Streaming transcript output containing partial or final text and acoustic metrics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamingTranscript {
    pub partial_text: String,
    pub is_final: bool,
    pub confidence: f32,
    pub latency_ms: u64,
}

pub(crate) fn prefers_parakeet_vi(configured_engine: Option<&str>) -> bool {
    match configured_engine.map(str::trim) {
        None | Some("") => true,
        Some(engine) => engine.eq_ignore_ascii_case("parakeet") || prefers_qwen_final(Some(engine)),
    }
}

/// `LIVA_STT_VI_ENGINE=qwen3`: Parakeet lo bản nháp và tên gọi, Qwen3-ASR chép bản cuối.
fn prefers_qwen_final(configured_engine: Option<&str>) -> bool {
    configured_engine.is_some_and(|engine| engine.trim().eq_ignore_ascii_case("qwen3"))
}

/// Ghép Qwen3-ASR lên trên Parakeet; thiếu tệp hay nạp hỏng thì trả lại Parakeet nguyên vẹn.
fn with_qwen_final(draft: Box<dyn ParakeetRecognizer>) -> Box<dyn ParakeetRecognizer> {
    let (model, mmproj) = qwen_asr::resolve_qwen_asr_paths();
    match qwen_asr::QwenAsr::load(&model, &mmproj) {
        Ok(last) => {
            tracing::info!("Qwen3-ASR loaded from {model:?}");
            Box::new(qwen_asr::DraftThenFinal::new(draft, Box::new(last)))
        }
        Err(e) => {
            tracing::warn!("Qwen3-ASR disabled ({e}); using Parakeet for final transcripts");
            draft
        }
    }
}

pub trait ParakeetRecognizer: Send {
    fn name(&self) -> &'static str {
        "Parakeet-vi"
    }
    fn transcribe(&mut self, samples: &[f32]) -> Result<String, String>;
    /// Chép một cụm ngắn để tìm tên gọi, không đụng bộ đệm của câu đang nói.
    fn transcribe_for_wake(&mut self, samples: &[f32]) -> Result<WakeHeard, String> {
        self.transcribe(samples).map(WakeHeard::from)
    }
    fn feed_chunk(
        &mut self,
        chunk: &[f32],
        is_last: bool,
    ) -> Result<Option<StreamingTranscript>, String>;
    fn reset_stream(&mut self);
}

impl ParakeetRecognizer for ParakeetVi {
    fn transcribe(&mut self, samples: &[f32]) -> Result<String, String> {
        ParakeetVi::transcribe(self, samples)
    }

    fn transcribe_for_wake(&mut self, samples: &[f32]) -> Result<WakeHeard, String> {
        ParakeetVi::transcribe_for_wake(self, samples)
    }

    fn feed_chunk(
        &mut self,
        chunk: &[f32],
        is_last: bool,
    ) -> Result<Option<StreamingTranscript>, String> {
        ParakeetVi::feed_chunk(self, chunk, is_last)
    }

    fn reset_stream(&mut self) {
        ParakeetVi::reset_stream(self);
    }
}

#[cfg(test)]
struct LoadedParakeetTestDouble;

#[cfg(test)]
impl ParakeetRecognizer for LoadedParakeetTestDouble {
    fn transcribe(&mut self, _samples: &[f32]) -> Result<String, String> {
        Ok(String::new())
    }

    fn feed_chunk(
        &mut self,
        _chunk: &[f32],
        is_last: bool,
    ) -> Result<Option<StreamingTranscript>, String> {
        if is_last {
            Ok(Some(StreamingTranscript {
                partial_text: String::new(),
                is_final: true,
                confidence: 1.0,
                latency_ms: 0,
            }))
        } else {
            Ok(None)
        }
    }

    fn reset_stream(&mut self) {}
}

pub struct SttManager {
    pub model_dir: PathBuf,
    engine: Option<SttEngine>,
    tokenizer: Option<SttTokenizer>,
    dsp: SttDsp,
    language: String,

    // Default high-accuracy Vietnamese engine (Parakeet-CTC), opt-out
    // via `LIVA_STT_VI_ENGINE=nemotron`. Supports both Overlapping Chunked
    // Streaming and whole-utterance batch transcription.
    parakeet: Option<Box<dyn ParakeetRecognizer>>,
    use_parakeet_vi: bool,
    parakeet_fallback_reason: Option<String>,
    last_used: Instant,
    raw_audio_buffer: Vec<f32>,

    // Audio stream state
    residual_samples: Vec<f32>,
    prev_sample: f32,
    accumulated_tokens: Vec<u32>,
    has_run_encoder: bool,
    is_streaming: bool,
    /// Các mẫu mà bản thăm dò gần nhất của `feed_full_utterance` đã đưa cho Nemotron.
    utterance_fed: Vec<f32>,
}

/// Số mẫu đã nghe rồi nếu `audio` nối tiếp đúng `fed`; `None` nếu phải nghe lại từ đầu.
fn continued_from(fed: &[f32], audio: &[f32]) -> Option<usize> {
    let done = fed.len();
    (done > 0 && audio.len() >= done && audio[..done] == *fed).then_some(done)
}

/// Resolve the Parakeet STT model and vocab paths with priority:
/// env var -> `models/parakeet_vi.onnx` & `models/parakeet_vi_vocab.json`
/// resolved via `crate::resolve_resource_path` across repo, user data, and exe resources.
pub fn resolve_parakeet_paths() -> (PathBuf, PathBuf) {
    let model_path = std::env::var("LIVA_PARAKEET_MODEL_PATH")
        .map(|p| crate::resolve_resource_path(&p))
        .unwrap_or_else(|_| crate::resolve_resource_path("models/parakeet_vi.onnx"));
    let vocab_path = std::env::var("LIVA_PARAKEET_VOCAB_PATH")
        .map(|p| crate::resolve_resource_path(&p))
        .unwrap_or_else(|_| {
            let sibling = model_path.with_file_name("parakeet_vi_vocab.json");
            if sibling.exists() {
                sibling
            } else {
                crate::resolve_resource_path("models/parakeet_vi_vocab.json")
            }
        });
    (model_path, vocab_path)
}

impl SttManager {
    pub fn new<P: AsRef<Path>>(model_dir: P) -> Self {
        let dsp = SttDsp::new(
            512,            // fft_size
            400,            // win_length
            160,            // hop_length
            128,            // num_mels
            16000.0,        // sample_rate
            5.960_464_5e-8, // log_eps
        );

        let configured_vi_engine = std::env::var("LIVA_STT_VI_ENGINE").ok();
        let use_parakeet_vi = prefers_parakeet_vi(configured_vi_engine.as_deref());

        Self {
            model_dir: model_dir.as_ref().to_path_buf(),
            engine: None,
            tokenizer: None,
            dsp,
            language: std::env::var("LIVA_STT_LANGUAGE")
                .unwrap_or_else(|_| lang::DEFAULT_LANGUAGE.to_string()),
            parakeet: None,
            use_parakeet_vi,
            parakeet_fallback_reason: None,
            last_used: Instant::now(),
            raw_audio_buffer: Vec::new(),
            residual_samples: Vec::new(),
            prev_sample: 0.0,
            accumulated_tokens: Vec::new(),
            has_run_encoder: false,
            is_streaming: false,
            utterance_fed: Vec::new(),
        }
    }

    /// Trỏ lại tới model vừa tải xong. Không đụng tới engine đang chạy.
    pub fn doc_lai_model(&mut self, model_dir: &str) {
        if self.engine.is_none() {
            self.model_dir = PathBuf::from(model_dir);
        }
        if self.parakeet.is_none() {
            let configured = std::env::var("LIVA_STT_VI_ENGINE").ok();
            self.use_parakeet_vi = prefers_parakeet_vi(configured.as_deref());
            self.parakeet_fallback_reason = None;
        }
    }

    pub fn init(&mut self) -> Result<(), String> {
        if self.engine.is_none() {
            let mut engine = SttEngine::new(&self.model_dir)?;
            match lang::lang_id_for(&self.language) {
                Some(id) => engine.set_lang_id(id),
                None => {
                    tracing::warn!(
                        "Unsupported STT language '{}', falling back to '{}'",
                        self.language,
                        lang::DEFAULT_LANGUAGE
                    );
                    self.language = lang::DEFAULT_LANGUAGE.to_string();
                }
            }
            let tokenizer = SttTokenizer::load(&self.model_dir)?;
            self.engine = Some(engine);
            self.tokenizer = Some(tokenizer);
        }
        self.reset_stream();
        Ok(())
    }

    /// Configured to prefer Parakeet AND the active language is Vietnamese.
    fn should_use_parakeet(&self) -> bool {
        self.use_parakeet_vi && {
            let norm = self.language.trim().to_lowercase();
            norm == "vi" || norm.starts_with("vi-") || norm.starts_with("vi_")
        }
    }

    /// Lazily load the Parakeet model on first use. Returns whether it is ready.
    fn ensure_parakeet_loaded(&mut self) -> bool {
        if self.parakeet.is_some() {
            return true;
        }
        if !self.use_parakeet_vi {
            return false;
        }
        let (model_path, vocab_path) = resolve_parakeet_paths();
        match ParakeetVi::load(&model_path, &vocab_path) {
            Ok(pk) => {
                tracing::info!("Parakeet-CTC vi STT loaded from {:?}", model_path);
                let configured = std::env::var("LIVA_STT_VI_ENGINE").ok();
                self.parakeet = Some(if prefers_qwen_final(configured.as_deref()) {
                    with_qwen_final(Box::new(pk))
                } else {
                    Box::new(pk)
                });
                self.parakeet_fallback_reason = None;
                self.last_used = Instant::now();
                true
            }
            Err(e) => {
                tracing::warn!(
                    "Parakeet-CTC vi disabled ({}); falling back to Nemotron for Vietnamese",
                    e
                );
                self.use_parakeet_vi = false;
                self.parakeet_fallback_reason = Some(e);
                false
            }
        }
    }

    /// Nạp sẵn model cho ngôn ngữ đang dùng, để lượt nói đầu (hoặc lượt đầu sau khi model bị nhả vì
    /// rảnh) không phải chờ nạp: đo được 4,6 giây trên máy dev.
    pub fn warm_up(&mut self) {
        if self.should_use_parakeet() && self.ensure_parakeet_loaded() {
            self.last_used = Instant::now();
        }
    }

    /// Vietnamese engine currently ready.
    pub fn active_vietnamese_engine(&self) -> (&'static str, Option<&str>) {
        if let Some(recognizer) = self.parakeet.as_ref() {
            (recognizer.name(), None)
        } else if self.use_parakeet_vi && self.parakeet_fallback_reason.is_none() {
            ("chưa xác định", None)
        } else {
            ("Nemotron", self.parakeet_fallback_reason.as_deref())
        }
    }

    #[cfg(test)]
    pub(crate) fn record_parakeet_pending_for_test(&mut self) {
        self.use_parakeet_vi = true;
        self.parakeet = None;
        self.parakeet_fallback_reason = None;
        self.last_used = Instant::now();
    }

    #[cfg(test)]
    pub(crate) fn record_parakeet_fallback_for_test(&mut self, reason: &str) {
        self.use_parakeet_vi = false;
        self.parakeet_fallback_reason = Some(reason.to_string());
        self.last_used = Instant::now();
    }

    #[cfg(test)]
    pub(crate) fn install_parakeet_for_test(&mut self, pk: Box<dyn ParakeetRecognizer>) {
        self.use_parakeet_vi = true;
        self.language = "vi".to_string();
        self.parakeet = Some(pk);
        self.parakeet_fallback_reason = None;
        self.last_used = Instant::now();
    }

    #[cfg(test)]
    pub(crate) fn record_parakeet_loaded_for_test(&mut self) {
        self.parakeet = Some(Box::new(LoadedParakeetTestDouble));
        self.parakeet_fallback_reason = None;
        self.last_used = Instant::now();
    }

    /// Unload the Parakeet model from RAM (~2.4GB) if it has been idle for >= `timeout`.
    /// Returns true if the model was unloaded, false otherwise.
    pub fn check_idle_unload(&mut self, timeout: std::time::Duration) -> bool {
        if self.is_streaming {
            return false;
        }
        if self.parakeet.is_some() && self.last_used.elapsed() >= timeout {
            tracing::info!(
                "STT Parakeet model idle for >= {:?}; unloading ~2.4GB weights from RAM",
                timeout
            );
            self.unload_parakeet();
            true
        } else {
            false
        }
    }

    /// Explicitly unload Parakeet to reclaim RAM immediately.
    pub fn unload_parakeet(&mut self) {
        if self.parakeet.is_some() {
            self.parakeet = None;
            tracing::info!("Parakeet-CTC vi STT model unloaded from RAM");
        }
    }

    /// Check if the Parakeet engine is currently loaded in memory.
    pub fn is_parakeet_loaded(&self) -> bool {
        self.parakeet.is_some()
    }

    /// Switch the recognition language ("vi", "en", "vi-VN", …).
    pub fn set_language(&mut self, code: &str) -> Result<(), String> {
        let id =
            lang::lang_id_for(code).ok_or_else(|| format!("Unsupported STT language: {}", code))?;
        self.language = code.to_string();
        if let Some(ref mut eng) = self.engine {
            eng.set_lang_id(id);
        }
        self.reset_stream();
        Ok(())
    }

    pub fn language(&self) -> &str {
        &self.language
    }

    /// Diagnostic-only: force a raw encoder lang_id.
    pub fn set_lang_id_raw(&mut self, id: i64) {
        if let Some(ref mut eng) = self.engine {
            eng.set_lang_id(id);
        }
    }

    pub fn reset_stream(&mut self) {
        if let Some(ref mut eng) = self.engine {
            eng.reset_states();
        }
        if let Some(ref mut pk) = self.parakeet {
            pk.reset_stream();
        }
        self.residual_samples.clear();
        self.raw_audio_buffer.clear();
        self.prev_sample = 0.0;
        self.accumulated_tokens.clear();
        self.has_run_encoder = false;
        self.is_streaming = false;
        self.utterance_fed.clear();
    }

    /// Process streaming audio frame and return a structured `StreamingTranscript`.
    pub fn feed_chunk(
        &mut self,
        pcm_chunk: &[f32],
        is_last: bool,
    ) -> Result<Option<StreamingTranscript>, String> {
        self.last_used = Instant::now();
        if self.should_use_parakeet() && self.ensure_parakeet_loaded() {
            return self
                .parakeet
                .as_mut()
                .ok_or_else(|| "STT Parakeet engine not ready".to_string())?
                .feed_chunk(pcm_chunk, is_last);
        }

        let start = Instant::now();
        let text_opt = self.feed_audio_inner(pcm_chunk, is_last, false)?;
        let latency_ms = start.elapsed().as_millis() as u64;

        Ok(text_opt.map(|partial_text| StreamingTranscript {
            partial_text,
            is_final: is_last,
            confidence: 0.90,
            latency_ms,
        }))
    }

    /// Khúc mic trực tiếp trong lúc người dùng đang nói; kết quả không ai đọc.
    /// Bỏ qua hẳn với cả hai bộ nghe: bản thăm dò và bản cuối đều nhận cả câu,
    /// nên chạy ONNX ở đây chỉ tốn máy rồi vứt kết quả. Trước 23/12/2026 Nemotron
    /// vẫn chạy và để lại chữ trong luồng, làm câu bị chép lặp ở bản cuối.
    /// Luôn trả `false` (không chạy suy luận).
    pub fn feed_live_chunk(&mut self, _pcm_chunk: &[f32]) -> bool {
        false
    }

    /// Nhận dạng theo kiểu "cả câu tới lúc này" (bản thăm dò hoặc bản cuối của
    /// đường thoại). `audio` luôn là cả câu tính từ đầu, KHÔNG phải khúc nối thêm.
    ///
    /// Parakeet xoá bộ đệm rồi chạy lại. Nemotron nghe theo khối nên giữ được phần
    /// đã nghe: câu mới bắt đầu đúng bằng các mẫu bản thăm dò đã nhận thì chỉ nghe
    /// tiếp phần đuôi, khác đi thì xoá luồng và nghe lại từ đầu. Không có bước này,
    /// mỗi lần người dùng ngập ngừng lại nối thêm cả câu vào luồng: câu 36 chữ cái
    /// ra 75, và thời gian nghe tăng theo số lần ngập ngừng (đo 23/12/2026).
    /// `feed_audio` thường (khúc nối thêm, như IPC `voice:stt_chunk`) giữ nguyên.
    pub fn feed_full_utterance(
        &mut self,
        audio: &[f32],
        is_last: bool,
    ) -> Result<Option<String>, String> {
        if self.should_use_parakeet() && self.ensure_parakeet_loaded() {
            self.utterance_fed.clear();
            if let Some(pk) = self.parakeet.as_mut() {
                pk.reset_stream();
            }
            return self.feed_audio(audio, is_last);
        }

        let tail = match continued_from(&self.utterance_fed, audio) {
            Some(done) if self.is_streaming => &audio[done..],
            _ => {
                self.reset_stream();
                audio
            }
        };
        // `reset_stream` xoá luôn `utterance_fed`, nên giữ bản mới qua lời gọi.
        let mut fed = std::mem::take(&mut self.utterance_fed);
        let result = self.feed_audio(tail, is_last);
        if !is_last && result.is_ok() {
            fed.extend_from_slice(tail);
            self.utterance_fed = fed;
        } else {
            self.utterance_fed.clear();
        }
        // Bản thăm dò không có khối mới vẫn trả chữ đã nghe được tới lúc này.
        match result {
            Ok(None) if !is_last && !self.accumulated_tokens.is_empty() => self
                .tokenizer
                .as_ref()
                .map(|t| t.decode(&self.accumulated_tokens))
                .transpose(),
            other => other,
        }
    }

    pub fn feed_audio(&mut self, audio: &[f32], is_last: bool) -> Result<Option<String>, String> {
        self.feed_audio_inner(audio, is_last, true)
    }

    /// Chép chữ một cụm ngắn để tìm tên gọi.
    ///
    /// Tiếng Việt dùng Parakeet: Nemotron chạy theo khối nên hay cụt chữ cuối của cụm ngắn ("Hây lai
    /// ra" còn "Hây lai"). Chỉ nhường Nemotron khi nó đang nạp mà Parakeet thì không, để không nạp
    /// thêm một model lúc máy đã bỏ bớt cho nhẹ RAM.
    pub fn transcribe_for_wake(&mut self, audio: &[f32]) -> Result<Option<WakeHeard>, String> {
        let prefer_parakeet = self.parakeet.is_some() || self.engine.is_none();
        if prefer_parakeet && self.should_use_parakeet() && self.ensure_parakeet_loaded() {
            self.last_used = Instant::now();
            if let Some(pk) = self.parakeet.as_mut() {
                return pk.transcribe_for_wake(audio).map(Some);
            }
        }
        // Bản thăm dò của lượt trước có thể còn chữ dở trong luồng.
        self.reset_stream();
        let text = self.feed_audio_inner(audio, true, false)?;
        Ok(text.map(WakeHeard::from))
    }

    fn feed_audio_inner(
        &mut self,
        audio: &[f32],
        is_last: bool,
        allow_parakeet: bool,
    ) -> Result<Option<String>, String> {
        // NaN/Inf ở cửa vào sẽ đầu độc `prev_sample` và chuẩn hoá mel cả câu.
        let audio = dsp::sanitize_samples(audio);
        let audio: &[f32] = &audio;
        self.last_used = Instant::now();
        if is_last {
            if !self.is_streaming {
                self.reset_stream();
            }
        } else {
            self.is_streaming = true;
        }

        // Parakeet đã nạp thì không cần Nemotron (chỉ nạp khi thật sự rơi xuống).
        let parakeet_ready =
            allow_parakeet && self.should_use_parakeet() && self.parakeet.is_some();
        if self.engine.is_none() && !parakeet_ready {
            self.init()?;
        }

        // Parakeet-CTC path for Vietnamese: streaming chunk or whole-utterance decoding
        if allow_parakeet && self.should_use_parakeet() && self.ensure_parakeet_loaded() {
            let pk = self
                .parakeet
                .as_mut()
                .ok_or_else(|| "STT Parakeet engine not ready".to_string())?;
            let res = pk.feed_chunk(audio, is_last)?;
            if is_last {
                self.reset_stream();
            }
            return Ok(res.map(|t| t.partial_text));
        }

        let engine = self
            .engine
            .as_mut()
            .ok_or_else(|| "STT engine not initialized".to_string())?;
        let tokenizer = self
            .tokenizer
            .as_ref()
            .ok_or_else(|| "STT tokenizer not loaded".to_string())?;

        // 1. Pre-emphasis filter in-place or copied
        let mut preemphed = vec![0.0; audio.len()];
        for i in 0..audio.len() {
            preemphed[i] = audio[i] - 0.97 * self.prev_sample;
            self.prev_sample = audio[i];
        }

        // 2. Append to residual buffer
        self.residual_samples.extend_from_slice(&preemphed);
        // Trần như Parakeet (`STREAMING_BUFFER_MAX_SAMPLES`): vượt thì bỏ phần cũ nhất.
        if dsp::cap_keep_newest(
            &mut self.residual_samples,
            parakeet::STREAMING_BUFFER_MAX_SAMPLES,
        ) > 0
        {
            tracing::warn!("Nemotron residual buffer over cap; dropped oldest samples");
        }

        let mut decoded_any = false;

        // 3. Process sliding window (10,640 samples, hop 8,960)
        while self.residual_samples.len() >= 10640 {
            let slice = &self.residual_samples[0..10640];
            let log_mel = self.dsp.compute_log_mel_spectrogram(slice)?;

            // Run encoder/joint ASR step
            let new_tokens = engine.run_chunk(&log_mel, 65)?;
            self.has_run_encoder = true;

            if !new_tokens.is_empty() {
                self.accumulated_tokens.extend(new_tokens);
                dsp::cap_keep_newest(
                    &mut self.accumulated_tokens,
                    NEMOTRON_MAX_ACCUMULATED_TOKENS,
                );
                decoded_any = true;
            }

            // Shift buffer by step size (8,960 samples)
            self.residual_samples.drain(0..8960);
        }

        // 4. Handle end of stream (is_last)
        if is_last {
            if self.residual_samples.len() > 1680
                || (!self.has_run_encoder && !self.residual_samples.is_empty())
            {
                let mut padded = vec![0.0; 10640];
                let len = self.residual_samples.len().min(10640);
                padded[..len].copy_from_slice(&self.residual_samples[..len]);

                let log_mel = self.dsp.compute_log_mel_spectrogram(&padded)?;
                let new_tokens = engine.run_chunk(&log_mel, 65)?;
                self.accumulated_tokens.extend(new_tokens);
                dsp::cap_keep_newest(
                    &mut self.accumulated_tokens,
                    NEMOTRON_MAX_ACCUMULATED_TOKENS,
                );
            }

            let final_text = tokenizer.decode(&self.accumulated_tokens)?;
            self.reset_stream();
            return Ok(Some(final_text));
        }

        if decoded_any {
            let partial_text = tokenizer.decode(&self.accumulated_tokens)?;
            Ok(Some(partial_text))
        } else {
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qwen_chi_bat_khi_duoc_chon() {
        for engine in [None, Some(""), Some("parakeet"), Some("nemotron")] {
            assert!(!prefers_qwen_final(engine), "{engine:?}");
        }
        assert!(prefers_qwen_final(Some(" Qwen3 ")));
        assert!(
            prefers_parakeet_vi(Some("qwen3")),
            "bản nháp vẫn cần Parakeet"
        );
    }

    /// Hỏng một lần khi chưa có tệp thì Parakeet bị bỏ hẳn; tải xong phải được thử lại.
    #[test]
    fn doc_lai_model_cho_thu_lai_parakeet_va_tro_dung_thu_muc() {
        let mut stt = SttManager::new("chua-co");
        let mac_dinh = stt.use_parakeet_vi;
        stt.record_parakeet_fallback_for_test("thiếu tệp");
        stt.doc_lai_model("da-tai");
        assert_eq!(stt.model_dir, PathBuf::from("da-tai"));
        assert_eq!(stt.use_parakeet_vi, mac_dinh);
        assert!(stt.parakeet_fallback_reason.is_none());
    }

    #[test]
    fn streaming_transcript_struct_serialization() {
        let transcript = StreamingTranscript {
            partial_text: "xin chào liva".to_string(),
            is_final: false,
            confidence: 0.94,
            latency_ms: 110,
        };

        let json = serde_json::to_string(&transcript).unwrap();
        let deserialized: StreamingTranscript = serde_json::from_str(&json).unwrap();
        assert_eq!(transcript, deserialized);
        assert!(!deserialized.is_final);
        assert_eq!(deserialized.latency_ms, 110);
    }

    #[test]
    fn stt_manager_feed_chunk_with_loaded_double() {
        let mut stt = SttManager::new("models/nemotron-asr");
        stt.set_language("vi").unwrap();
        stt.record_parakeet_loaded_for_test();

        let chunk = vec![0.0f32; 2560];
        // Intermediate chunk
        let res1 = stt.feed_chunk(&chunk, false).unwrap();
        assert!(res1.is_none());

        // Final chunk
        let res2 = stt.feed_chunk(&chunk, true).unwrap();
        assert!(res2.is_some());
        let transcript = res2.unwrap();
        assert!(transcript.is_final);
    }

    #[test]
    fn stt_manager_missing_engine_or_tokenizer_returns_err() {
        let mut stt = SttManager::new("models/nonexistent_model_dir");
        stt.language = "en".to_string();
        stt.use_parakeet_vi = false;
        let chunk = vec![0.0f32; 1600];
        let res = stt.feed_chunk(&chunk, false);
        assert!(res.is_err());
    }

    #[test]
    fn stt_idle_unload_reclaims_parakeet_when_timeout_elapsed() {
        let mut stt = SttManager::new("models/nemotron-asr");
        stt.record_parakeet_loaded_for_test();
        assert!(stt.is_parakeet_loaded());

        // Artificially age last_used past 300s timeout
        stt.last_used = Instant::now() - std::time::Duration::from_secs(305);
        let unloaded = stt.check_idle_unload(std::time::Duration::from_secs(300));
        assert!(
            unloaded,
            "Parakeet phai duoc giai phong khi qua han timeout"
        );
        assert!(
            !stt.is_parakeet_loaded(),
            "parakeet phai ve None sau khi unload"
        );
    }

    #[test]
    fn stt_idle_unload_skips_when_recently_active() {
        let mut stt = SttManager::new("models/nemotron-asr");
        stt.record_parakeet_loaded_for_test();
        assert!(stt.is_parakeet_loaded());

        let unloaded = stt.check_idle_unload(std::time::Duration::from_secs(300));
        assert!(!unloaded, "Khong duoc unload khi vua moi hoat dong");
        assert!(stt.is_parakeet_loaded());
    }

    #[test]
    fn stt_idle_unload_skips_during_streaming() {
        let mut stt = SttManager::new("models/nemotron-asr");
        stt.record_parakeet_loaded_for_test();
        stt.is_streaming = true;
        stt.last_used = Instant::now() - std::time::Duration::from_secs(305);

        let unloaded = stt.check_idle_unload(std::time::Duration::from_secs(300));
        assert!(!unloaded, "Khong duoc unload giua chung khi dang streaming");
        assert!(stt.is_parakeet_loaded());
    }

    use super::test_support::{BufferedParakeetDouble, Probe, manager_with_double};

    fn utterance(n: usize) -> Vec<f32> {
        (0..n).map(|i| (i % 1000) as f32 / 1000.0).collect()
    }

    /// Một lượt như đường thoại mặc định: khúc mic, bản thăm dò, bản cuối.
    fn run_turn(total: usize) -> (Option<Vec<f32>>, usize, Vec<f32>) {
        let (mut stt, (calls, captured)): (SttManager, Probe) = manager_with_double();
        let full = utterance(total);
        for c in full[..total / 2].chunks(512) {
            stt.feed_live_chunk(c);
        }
        stt.feed_full_utterance(&full[..total / 2], false).unwrap();
        stt.feed_full_utterance(&full, true).unwrap();
        let cap = captured.lock().unwrap().clone();
        let n = *calls.lock().unwrap();
        (cap, n, full)
    }

    #[test]
    fn parakeet_final_buffer_is_exactly_full_utterance_under_cap() {
        let (cap, _, full) = run_turn(16_000 * 6);
        assert_eq!(cap.expect("phai co lan cuoi"), full);
    }

    #[test]
    fn parakeet_final_buffer_keeps_tail_of_utterance_over_cap() {
        let max = parakeet::STREAMING_BUFFER_MAX_SAMPLES;
        let (cap, _, full) = run_turn(max + 16_000);
        // Vượt trần thì chính Parakeet cắt đầu; phần còn lại phải là đuôi câu,
        // không bị lẫn khúc mic/bản thăm dò.
        assert_eq!(
            cap.expect("phai co lan cuoi"),
            full[full.len() - max..].to_vec()
        );
    }

    #[test]
    fn nghe_tiep_chi_khi_cau_moi_noi_dung_phan_da_nghe() {
        let full = utterance(4_000);
        assert_eq!(continued_from(&full[..1_000], &full), Some(1_000));
        assert_eq!(continued_from(&full, &full), Some(4_000));
        // Chưa nghe gì, câu ngắn hơn (VAD cắt đuôi), hay câu khác: nghe lại từ đầu.
        assert_eq!(continued_from(&[], &full), None);
        assert_eq!(continued_from(&full, &full[..3_000]), None);
        let mut khac = full.clone();
        khac[10] += 0.5;
        assert_eq!(continued_from(&full[..1_000], &khac), None);
    }

    #[test]
    fn khuc_mic_truc_tiep_khong_de_lai_gi_trong_luong_nemotron() {
        let mut stt = SttManager::new("models/nonexistent_model_dir");
        stt.use_parakeet_vi = false;
        for c in utterance(16_000).chunks(512) {
            assert!(!stt.feed_live_chunk(c));
        }
        assert!(!stt.is_streaming);
        assert!(stt.residual_samples.is_empty());
        assert!(stt.accumulated_tokens.is_empty());
    }

    /// Chạy với model thật: `LIVA_STT_MODEL_DIR=… LIVA_STT_TEST_WAV=… cargo test
    /// -p liva-native-core nemotron_that -- --ignored --nocapture`.
    #[test]
    #[ignore = "cần model Nemotron thật và một WAV 16 kHz"]
    fn nemotron_that_ngap_ngung_nhieu_lan_khong_chep_lap() {
        let dir = std::env::var("LIVA_STT_MODEL_DIR").expect("LIVA_STT_MODEL_DIR");
        let wav = std::env::var("LIVA_STT_TEST_WAV").expect("LIVA_STT_TEST_WAV");
        let audio = crate::tts::vieneu::enroll::read_wav_file(std::path::Path::new(&wav))
            .expect("mở WAV")
            .samples;
        let mut stt = SttManager::new(&dir);
        stt.use_parakeet_vi = false;
        stt.set_language("vi").expect("vi");
        let mot_lan = stt.feed_full_utterance(&audio, true).unwrap().unwrap();
        for phan in [3, 2] {
            stt.feed_live_chunk(&audio[..512]);
            stt.feed_full_utterance(&audio[..audio.len() / phan], false)
                .unwrap();
        }
        let ngap_ngung = stt.feed_full_utterance(&audio, true).unwrap().unwrap();
        println!("một lần: {mot_lan}\nngập ngừng: {ngap_ngung}");
        assert!(!mot_lan.trim().is_empty());
        assert_eq!(ngap_ngung, mot_lan);
    }

    #[test]
    fn parakeet_live_chunks_do_not_run_inference() {
        let (mut stt, (calls, _)): (SttManager, Probe) = manager_with_double();
        for c in utterance(16_000).chunks(512) {
            assert!(!stt.feed_live_chunk(c));
        }
        assert_eq!(*calls.lock().unwrap(), 0);
    }

    #[test]
    fn parakeet_only_speculative_probe_runs_non_final() {
        let (_, n, _) = run_turn(16_000 * 3);
        assert_eq!(
            n, 1,
            "chi ban tham do (ket qua duoc dung) chay is_last=false"
        );
    }

    #[test]
    fn feed_audio_still_appends_chunks_for_ipc_path() {
        // Đường IPC: các khúc nối thêm rồi `stt_stop` (feed_audio(&[], true)).
        let (mut stt, (_, captured)): (SttManager, Probe) = manager_with_double();
        let full = utterance(16_000 * 2);
        for c in full.chunks(4_000) {
            stt.feed_audio(c, false).unwrap();
        }
        stt.feed_audio(&[], true).unwrap();
        assert_eq!(captured.lock().unwrap().clone().expect("co lan cuoi"), full);
    }

    /// Hỏi tên gọi giữa lúc một câu đang được nối từng khúc thì câu đó không được mất khúc nào.
    #[test]
    fn wake_probe_keeps_the_utterance_being_fed() {
        let (mut stt, (_, captured)): (SttManager, Probe) = manager_with_double();
        let full = utterance(16_000 * 2);
        stt.feed_audio(&full[..16_000], false).unwrap();
        assert_eq!(
            stt.transcribe_for_wake(&utterance(8_000)).unwrap(),
            Some(WakeHeard::default())
        );
        stt.feed_audio(&full[16_000..], false).unwrap();
        stt.feed_audio(&[], true).unwrap();
        assert_eq!(captured.lock().unwrap().clone().expect("co lan cuoi"), full);
    }

    #[test]
    fn parakeet_double_is_default_constructible() {
        let d = BufferedParakeetDouble::default();
        assert_eq!(*d.feed_false_calls.lock().unwrap(), 0);
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// Bộ giả mô phỏng bộ đệm của `ParakeetVi`: nối mẫu, trần cắt phần đầu.
    #[derive(Default)]
    pub(crate) struct BufferedParakeetDouble {
        buffer: Vec<f32>,
        pub feed_false_calls: Arc<Mutex<usize>>,
        pub captured_final: Arc<Mutex<Option<Vec<f32>>>>,
        pub wake: WakeHeard,
    }

    impl ParakeetRecognizer for BufferedParakeetDouble {
        fn transcribe_for_wake(&mut self, _samples: &[f32]) -> Result<WakeHeard, String> {
            Ok(self.wake.clone())
        }

        fn transcribe(&mut self, _samples: &[f32]) -> Result<String, String> {
            Ok(String::new())
        }

        fn feed_chunk(
            &mut self,
            chunk: &[f32],
            is_last: bool,
        ) -> Result<Option<StreamingTranscript>, String> {
            self.buffer.extend_from_slice(chunk);
            let max = parakeet::STREAMING_BUFFER_MAX_SAMPLES;
            if self.buffer.len() > max {
                let excess = self.buffer.len() - max;
                self.buffer.drain(0..excess);
            }
            if is_last {
                *self.captured_final.lock().unwrap() = Some(self.buffer.clone());
            } else {
                *self.feed_false_calls.lock().unwrap() += 1;
            }
            Ok(None)
        }

        fn reset_stream(&mut self) {
            self.buffer.clear();
        }
    }

    pub(crate) type Probe = (Arc<Mutex<usize>>, Arc<Mutex<Option<Vec<f32>>>>);

    pub(crate) fn manager_with_double() -> (SttManager, Probe) {
        manager_hearing(WakeHeard::default())
    }

    pub(crate) fn manager_hearing(wake: WakeHeard) -> (SttManager, Probe) {
        let d = BufferedParakeetDouble {
            wake,
            ..Default::default()
        };
        let probe = (d.feed_false_calls.clone(), d.captured_final.clone());
        let mut stt = SttManager::new("models/khong-ton-tai");
        stt.install_parakeet_for_test(Box::new(d));
        (stt, probe)
    }
}
