//! Qwen3-ASR (GGUF, qua `mtmd` của llama.cpp) cho bản chép cuối của mỗi lượt nói.
//!
//! Parakeet-vi chỉ biết tiếng Việt và hay chép sai câu ngắn ("Chào bạn" thành "Sao anh"). Qwen3-ASR
//! nghe được cả câu tiếng Anh nhưng chép cả câu một lần, nên Parakeet vẫn lo bản nháp lúc đang nói
//! và việc tìm tên gọi; hỏng hay thiếu tệp Qwen thì lượt đó dùng bản chép của Parakeet.

use super::parakeet::{STREAMING_BUFFER_MAX_SAMPLES, WAKE_TRANSCRIPT};
use super::{ParakeetRecognizer, StreamingTranscript, WakeHeard};
use crate::llm::engine::get_backend;
use llama_cpp_2::context::LlamaContext;
use llama_cpp_2::context::params::LlamaContextParams;
use llama_cpp_2::llama_batch::LlamaBatch;
use llama_cpp_2::model::LlamaModel;
use llama_cpp_2::model::params::LlamaModelParams;
use llama_cpp_2::mtmd::{
    MtmdBitmap, MtmdContext, MtmdContextParams, MtmdInputText, mtmd_default_marker,
};
use llama_cpp_2::token::LlamaToken;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::time::Instant;

const N_CTX: u32 = 2048;
/// Câu nói dài nhất (20 giây) khoảng 120 token; quá mức này là model đang lặp.
const MAX_NEW_TOKENS: usize = 220;
/// Ngắn hơn 0,2 giây thì không đủ một từ.
const MIN_SAMPLES: usize = 3_200;

#[derive(Debug, Clone, PartialEq)]
pub struct Heard {
    pub text: String,
    /// Log xác suất trung bình mỗi token; 0 là chắc chắn tuyệt đối.
    pub confidence: f32,
}

/// Chép trọn một câu 16 kHz mono.
pub trait FinalTranscriber: Send {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Heard, String>;
}

/// Token xác suất cao nhất và log xác suất của nó.
fn best_token(logits: &[f32]) -> (i32, f32) {
    let (mut best, mut top) = (0, f32::NEG_INFINITY);
    for (id, &logit) in (0..).zip(logits) {
        if logit > top {
            (best, top) = (id, logit);
        }
    }
    let sum: f32 = logits.iter().map(|&logit| (logit - top).exp()).sum();
    (best, -sum.ln())
}

/// `LIVA_QWEN_ASR_DIR`; không đặt hoặc để rỗng thì `models/qwen3-asr`.
fn model_dir(configured: Option<&str>) -> &str {
    configured
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
        .unwrap_or("models/qwen3-asr")
}

pub fn resolve_qwen_asr_paths() -> (PathBuf, PathBuf) {
    let configured = std::env::var("LIVA_QWEN_ASR_DIR").ok();
    let dir = crate::resolve_resource_path(model_dir(configured.as_deref()));
    (
        dir.join("qwen3-asr-0.6b-Q8_0.gguf"),
        dir.join("mmproj-qwen3-asr-0.6b-F16.gguf"),
    )
}

/// Ép "Vietnamese" vì để model tự đoán thì "Chào bạn" ra chữ Hán; câu tiếng Anh vẫn được chép đúng.
fn prompt() -> String {
    format!(
        "<|im_start|>system\n<|im_end|>\n<|im_start|>user\n{}<|im_end|>\n<|im_start|>assistant\nlanguage Vietnamese<asr_text>",
        mtmd_default_marker()
    )
}

/// Trên khoảng lặng, tiếng ồn hay tiếng nhạc, Qwen3-ASR bịa ra câu nghe trôi chảy, nhưng xác suất
/// trung bình mỗi token (log tự nhiên) thấp hẳn. Đo 24/12/2026: 110 câu nói thật thấp nhất -0,43,
/// nói qua app thấp nhất -0,53; 16 đoạn ồn, nhạc, im có 14 đoạn dưới -0,6.
const MIN_CONFIDENCE: f32 = -0.6;

/// Model lặp mãi một chữ trên tiếng ồn; cả câu chỉ có một từ lặp từ 6 lần trở lên thì bỏ.
fn is_repetition(text: &str) -> bool {
    let mut words = text.split_whitespace();
    let Some(first) = words.next() else {
        return false;
    };
    let mut count = 1;
    for word in words {
        if word != first {
            return false;
        }
        count += 1;
    }
    count >= 6
}

/// Qwen3-ASR không biết tên Lyra nên chép "hây lai ra" thành "hay lây ra", "hai, lai giả", "Hai, Lisa"…
/// Trả phần còn lại sau chỗ giống tên ở đầu câu, `None` nếu không giống. Câu "lại ra ngoài" cũng giống,
/// nên phải hỏi lại bộ nhận tên theo âm rồi mới bỏ.
fn after_likely_name(text: &str) -> Option<String> {
    let words: Vec<&str> = text.split_whitespace().collect();
    let starts = |index: usize, options: &[&str]| {
        words.get(index).is_some_and(|word| {
            let word = word.to_lowercase();
            options.iter().any(|option| word.starts_with(option))
        })
    };
    let first = (0..2).find(|&at| starts(at, &["l"]))?;
    if is_whole_name(words[first]) {
        return Some(words[first + 1..].join(" "));
    }
    if starts(first + 1, &["r", "d", "gi"]) {
        return Some(words[first + 2..].join(" "));
    }
    (words.len() <= 3).then(String::new)
}

/// Tên viết liền một chữ: "Lyra", "Laira", "Lisa". Âm tiết tiếng Việt không có dạng này, nên từ kế
/// tiếp đã là câu nói ("Lyra dừng lại").
fn is_whole_name(word: &str) -> bool {
    let word = word
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    word.len() >= 4
        && word.is_ascii()
        && ["ra", "la", "sa", "da", "ya", "za"]
            .iter()
            .any(|end| word.ends_with(end))
}

/// Phần sau tên có nội dung, không chỉ là tiếng gọi ("ơi", có khi chép thành "ôi").
fn has_command(rest: &str) -> bool {
    rest.split_whitespace()
        .map(|word| {
            word.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .any(|word| !matches!(word.as_str(), "" | "ơi" | "ôi" | "ời" | "à" | "ạ" | "này"))
}

pub struct QwenAsr {
    // `context` và `mtmd` trỏ vào `model` nên phải đứng trước để bị huỷ trước.
    context: LlamaContext<'static>,
    mtmd: MtmdContext,
    model: Box<LlamaModel>,
}

// SAFETY: giống `LlamaEngine`; mọi lời gọi đi qua `&mut self` nên không có hai luồng dùng cùng lúc.
unsafe impl Send for QwenAsr {}

impl QwenAsr {
    pub fn load(model_path: &Path, mmproj_path: &Path) -> Result<Self, String> {
        for path in [model_path, mmproj_path] {
            if !path.exists() {
                return Err(format!("Qwen3-ASR model not found: {path:?}"));
            }
        }
        let backend = get_backend()?;
        let params = LlamaModelParams::default().with_n_gpu_layers(99);
        let model = Box::new(
            LlamaModel::load_from_file(backend, model_path, &params)
                .map_err(|e| format!("load Qwen3-ASR: {e:?}"))?,
        );
        let threads = std::thread::available_parallelism().map_or(4, |n| (n.get() / 2).clamp(2, 6));
        let threads = i32::try_from(threads).unwrap_or(4);
        let ctx_params = LlamaContextParams::default()
            .with_n_ctx(std::num::NonZeroU32::new(N_CTX))
            .with_n_batch(N_CTX)
            .with_n_threads(threads)
            .with_n_threads_batch(threads);
        let context = model
            .new_context(backend, ctx_params)
            .map_err(|e| format!("Qwen3-ASR context: {e:?}"))?;
        // SAFETY: `model` nằm trong `Box` nên địa chỉ không đổi, và `context` bị huỷ trước nó.
        let context =
            unsafe { std::mem::transmute::<LlamaContext<'_>, LlamaContext<'static>>(context) };
        let mtmd = MtmdContext::init_from_file(
            mmproj_path.to_str().ok_or("mmproj path not UTF-8")?,
            &model,
            &MtmdContextParams {
                use_gpu: true,
                print_timings: false,
                n_threads: threads,
                media_marker: CString::new(mtmd_default_marker()).map_err(|e| e.to_string())?,
                image_min_tokens: -1,
                image_max_tokens: -1,
            },
        )
        .map_err(|e| format!("Qwen3-ASR audio encoder: {e}"))?;
        if !mtmd.support_audio() {
            return Err("Qwen3-ASR mmproj has no audio encoder".to_string());
        }
        Ok(Self {
            context,
            mtmd,
            model,
        })
    }
}

impl FinalTranscriber for QwenAsr {
    fn transcribe(&mut self, samples: &[f32]) -> Result<Heard, String> {
        self.context.clear_kv_cache();
        let audio = MtmdBitmap::from_audio_data(samples).map_err(|e| e.to_string())?;
        let input = MtmdInputText {
            text: prompt(),
            add_special: false,
            parse_special: true,
        };
        let chunks = self
            .mtmd
            .tokenize(input, &[&audio])
            .map_err(|e| format!("Qwen3-ASR tokenize: {e}"))?;
        let room = (N_CTX as usize).saturating_sub(chunks.total_tokens());
        if room == 0 {
            return Err("Qwen3-ASR: câu quá dài".to_string());
        }
        let start = chunks
            .eval_chunks(&self.mtmd, &self.context, 0, 0, 512, true)
            .map_err(|e| format!("Qwen3-ASR eval: {e}"))?;

        let mut decoder = encoding_rs::UTF_8.new_decoder();
        let mut text = String::new();
        let (mut total, mut count) = (0.0, 0.0);
        for n_past in (start..).take(MAX_NEW_TOKENS.min(room)) {
            let (id, log_prob) = best_token(self.context.get_logits());
            let token = LlamaToken::new(id);
            total += log_prob;
            count += 1.0;
            if self.model.is_eog_token(token) {
                return Ok(Heard {
                    text: text.trim().to_string(),
                    confidence: total / count,
                });
            }
            if let Ok(piece) = self.model.token_to_piece(token, &mut decoder, false, None) {
                text.push_str(&piece);
            }
            let mut batch = LlamaBatch::new(1, 1);
            batch
                .add(token, n_past, &[0], true)
                .map_err(|e| format!("Qwen3-ASR batch: {e:?}"))?;
            self.context
                .decode(&mut batch)
                .map_err(|e| format!("Qwen3-ASR decode: {e:?}"))?;
        }
        Err("Qwen3-ASR không dừng được trong trần token".to_string())
    }
}

/// Bản nháp và tên gọi lấy từ `draft`, bản chép cuối lấy từ `last`.
pub struct DraftThenFinal {
    draft: Box<dyn ParakeetRecognizer>,
    last: Box<dyn FinalTranscriber>,
    utterance: Vec<f32>,
}

impl DraftThenFinal {
    pub fn new(draft: Box<dyn ParakeetRecognizer>, last: Box<dyn FinalTranscriber>) -> Self {
        Self {
            draft,
            last,
            utterance: Vec::new(),
        }
    }

    /// Bỏ tên gọi ở đầu câu; chỉ gọi tên thì trả "Lyra ơi". `None`: dùng bản chép của `draft`.
    fn final_text(&mut self, samples: &[f32]) -> Option<String> {
        let text = self.last_text(samples)?;
        let Some(rest) = after_likely_name(&text) else {
            return Some(text);
        };
        match self.draft.transcribe_for_wake(samples) {
            Ok(heard) if heard.text == WAKE_TRANSCRIPT => Some(if has_command(&rest) {
                rest
            } else {
                "Lyra ơi".to_string()
            }),
            _ => Some(text),
        }
    }

    fn last_text(&mut self, samples: &[f32]) -> Option<String> {
        if samples.len() < MIN_SAMPLES {
            return None;
        }
        match self.last.transcribe(samples) {
            Ok(heard) => {
                tracing::debug!("Qwen3-ASR confidence {:.2}", heard.confidence);
                let usable = heard.confidence >= MIN_CONFIDENCE
                    && heard.text.contains(char::is_alphanumeric)
                    && !is_repetition(&heard.text);
                usable.then_some(heard.text)
            }
            Err(e) => {
                tracing::warn!("{e}; dùng bản chép của Parakeet cho lượt này");
                None
            }
        }
    }
}

impl ParakeetRecognizer for DraftThenFinal {
    fn name(&self) -> &'static str {
        "Qwen3-ASR"
    }

    fn transcribe(&mut self, samples: &[f32]) -> Result<String, String> {
        match self.final_text(samples) {
            Some(text) => Ok(text),
            None => self.draft.transcribe(samples),
        }
    }

    fn transcribe_for_wake(&mut self, samples: &[f32]) -> Result<WakeHeard, String> {
        self.draft.transcribe_for_wake(samples)
    }

    fn feed_chunk(
        &mut self,
        chunk: &[f32],
        is_last: bool,
    ) -> Result<Option<StreamingTranscript>, String> {
        self.utterance.extend_from_slice(chunk);
        super::dsp::cap_keep_newest(&mut self.utterance, STREAMING_BUFFER_MAX_SAMPLES);
        if !is_last {
            return self.draft.feed_chunk(chunk, false);
        }
        let started = Instant::now();
        let utterance = std::mem::take(&mut self.utterance);
        match self.final_text(&utterance) {
            Some(text) => {
                self.draft.reset_stream();
                Ok(Some(StreamingTranscript {
                    partial_text: text,
                    is_final: true,
                    confidence: 1.0,
                    latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                }))
            }
            None => self.draft.feed_chunk(chunk, true),
        }
    }

    fn reset_stream(&mut self) {
        self.utterance.clear();
        self.draft.reset_stream();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// `Some(at)`: có nghe ra tên gọi, câu lệnh bắt đầu ở `at`.
    struct Draft(Option<Option<usize>>);
    impl ParakeetRecognizer for Draft {
        fn transcribe_for_wake(&mut self, _: &[f32]) -> Result<WakeHeard, String> {
            Ok(match self.0 {
                Some(command_at) => WakeHeard {
                    text: WAKE_TRANSCRIPT.into(),
                    command_at,
                    ..WakeHeard::default()
                },
                None => "nháp".to_string().into(),
            })
        }
        fn transcribe(&mut self, _: &[f32]) -> Result<String, String> {
            Ok("nháp".into())
        }
        fn feed_chunk(
            &mut self,
            _: &[f32],
            is_last: bool,
        ) -> Result<Option<StreamingTranscript>, String> {
            Ok(Some(StreamingTranscript {
                partial_text: "nháp".into(),
                is_final: is_last,
                confidence: 1.0,
                latency_ms: 0,
            }))
        }
        fn reset_stream(&mut self) {}
    }

    struct Last(Result<Heard, String>, Arc<Mutex<Vec<usize>>>);
    impl FinalTranscriber for Last {
        fn transcribe(&mut self, samples: &[f32]) -> Result<Heard, String> {
            self.1.lock().unwrap().push(samples.len());
            self.0.clone()
        }
    }

    fn pair(last: Result<&str, &str>) -> (DraftThenFinal, Arc<Mutex<Vec<usize>>>) {
        pair_sure(last, -0.1)
    }

    fn pair_sure(
        last: Result<&str, &str>,
        confidence: f32,
    ) -> (DraftThenFinal, Arc<Mutex<Vec<usize>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let last = Last(
            last.map(|text| Heard {
                text: text.to_string(),
                confidence,
            })
            .map_err(str::to_string),
            seen.clone(),
        );
        (
            DraftThenFinal::new(Box::new(Draft(None)), Box::new(last)),
            seen,
        )
    }

    fn end(stt: &mut DraftThenFinal, chunk: usize) -> String {
        stt.feed_chunk(&vec![0.1; chunk], true)
            .unwrap()
            .unwrap()
            .partial_text
    }

    #[test]
    fn ban_nhap_tu_parakeet_ban_cuoi_nghe_tron_cau() {
        let (mut stt, seen) = pair(Ok("Chào bạn"));
        let part = stt.feed_chunk(&vec![0.1; 8_000], false).unwrap().unwrap();
        assert_eq!((part.partial_text.as_str(), part.is_final), ("nháp", false));
        assert_eq!(end(&mut stt, 4_000), "Chào bạn");
        assert_eq!(end(&mut stt, 5_000), "Chào bạn");
        assert_eq!(
            *seen.lock().unwrap(),
            [12_000, 5_000],
            "lượt sau không dính lượt trước"
        );
    }

    #[test]
    fn bo_dang_do_thi_khong_dinh_sang_luot_sau() {
        let (mut stt, seen) = pair(Ok("ừ"));
        stt.feed_chunk(&vec![0.1; 8_000], false).unwrap();
        stt.reset_stream();
        end(&mut stt, 4_000);
        assert_eq!(*seen.lock().unwrap(), [4_000]);
    }

    #[test]
    fn qwen_hong_rong_lap_hoac_cau_qua_ngan_thi_dung_parakeet() {
        for last in [Err("hỏng"), Ok(""), Ok("."), Ok("a a a a a a a")] {
            assert_eq!(end(&mut pair(last).0, 8_000), "nháp", "{last:?}");
        }
        assert_eq!(end(&mut pair(Ok("bịa")).0, 1_000), "nháp");
        assert_eq!(
            end(&mut pair(Ok("không không không")).0, 8_000),
            "không không không"
        );
    }

    #[test]
    fn cau_bia_tren_tieng_on_thi_dung_parakeet() {
        let bia = Ok("Điều này có thể xảy ra khi bạn không có sự kiên nhẫn.");
        assert_eq!(end(&mut pair_sure(bia, -0.9).0, 8_000), "nháp");
        assert_eq!(end(&mut pair_sure(Ok("Có."), -0.23).0, 8_000), "Có.");
    }

    #[test]
    fn ten_goi_dau_cau_duoc_bo_khi_bo_nhan_ten_xac_nhan() {
        for (text, wake, expected) in [
            ("hay lại ra ngoài", None, "hay lại ra ngoài"),
            ("hay lây ra", Some(None), "Lyra ơi"),
            ("Hai, Lisa.", Some(None), "Lyra ơi"),
            (
                "khơi lai ra một cộng một",
                Some(Some(9_000)),
                "một cộng một",
            ),
            ("Mở nhạc đi", Some(None), "Mở nhạc đi"),
            // Parakeet chỉ báo chỗ bắt đầu câu lệnh khi sau tên có từ hai từ.
            ("Lyra, dừng.", Some(None), "dừng."),
            ("Lyra dừng lại.", Some(Some(9_000)), "dừng lại."),
            ("Lay ra ôi!", Some(None), "Lyra ơi"),
        ] {
            let (mut stt, _) = pair(Ok(text));
            stt.draft = Box::new(Draft(wake));
            assert_eq!(end(&mut stt, 16_000), expected);
        }
    }

    #[test]
    fn cho_giong_ten_goi_o_dau_cau() {
        for (text, rest) in [
            ("hay lây ra", Some("")),
            ("Hai, lai giả.", Some("")),
            ("Lai ra ơi", Some("ơi")),
            ("Hây lai ra, mấy giờ rồi?", Some("mấy giờ rồi?")),
            ("Lyra dừng lại.", Some("dừng lại.")),
            (
                "Hey Lyra, remind me to call mom",
                Some("remind me to call mom"),
            ),
            ("Laira giúp tôi với", Some("giúp tôi với")),
            ("Hôm nay thời tiết thế nào", None),
            ("Tôi muốn lấy ra", None),
            ("Hay là ta nghe nhạc nhé", None),
            ("", None),
        ] {
            assert_eq!(after_likely_name(text).as_deref(), rest, "{text}");
        }
    }

    #[test]
    fn thu_muc_de_rong_thi_ve_mac_dinh() {
        assert_eq!(model_dir(None), "models/qwen3-asr");
        assert_eq!(model_dir(Some("  ")), "models/qwen3-asr");
        assert_eq!(model_dir(Some("D:/qwen")), "D:/qwen");
    }

    #[test]
    fn token_tot_nhat_va_do_tin() {
        let (id, p) = best_token(&[0.0, 2.0, 0.0]);
        assert_eq!(id, 1);
        let expected = (2.0_f32.exp() / (2.0_f32.exp() + 2.0)).ln();
        assert!((p - expected).abs() < 1e-5, "{p} {expected}");
    }

    #[test]
    fn ten_goi_van_do_parakeet_tim() {
        let (mut stt, seen) = pair(Ok("khác"));
        assert_eq!(
            stt.transcribe_for_wake(&[0.1; 16_000]).unwrap().text,
            "nháp"
        );
        assert!(seen.lock().unwrap().is_empty());
    }
}
