//! VieNeu-TTS v3 Turbo — native Rust `ort` engine (CPU, torch-free).
//!
//! A faithful port of VieNeu-TTS's own torch-free reference engine
//! (`onnx_runtime_lite.py`, Apache-2.0). VieNeu is an autoregressive
//! LLM + neural-codec TTS: a Qwen3 backbone emits one hidden state per audio
//! frame; a 1-layer acoustic decoder turns each hidden into the 16 residual-VQ
//! codes of one 12.5 Hz frame; the MOSS-Audio-Tokenizer-Nano codec decodes the
//! code stream to a 48 kHz waveform. The transformer maths live inside the ONNX
//! graphs — this module only feeds `inputs_embeds`/KV-cache tensors and does the
//! embedding lookups, output-head mat-muls, sampling and the decode loop in Rust.
//!
//! Unlike Piper (single-pass VITS), one utterance is ~5k small ONNX runs, so this
//! is the "premium" quality tier: Piper stays the always-on/under-load voice.
//!
//! Preset voices carry a precomputed 192-d speaker embedding + in-context ref
//! codes, so synthesis needs no speaker-encoder/denoiser — those (live cloning
//! from a wav) are a follow-up. Model dir layout (see `models/vieneu/`):
//!   vieneu_prefill.onnx, vieneu_decode_step.onnx, vieneu_acoustic_cached.onnx,
//!   vieneu_backbone_shared.data, vieneu_v3_heads.npz, config.json,
//!   tokenizer.json, voices_v3_turbo.json, sea_g2p.bin,
//!   moss_audio_tokenizer_decode_full.onnx (+ .data).

pub mod enroll;
pub mod fbank;
mod g2p;
mod punc;

use crate::crypto::EncryptionEngine;
use g2p::G2PEngine;
use ndarray::{Array0, Array1, Array2, Array3, ArrayView1, Axis};
use ndarray_npy::NpzReader;
use ort::{session::Session, value::Value};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::path::Path;
use tokenizers::Tokenizer;

// Default sampling parameters (match VieNeu's `infer` defaults).
const TEMPERATURE: f32 = 0.8;
/// Vài khung đầu câu chưa có tiếng nào đứng trước để bám theo nên dễ sai âm và dấu: "Chào" thành
/// "Cháo", "Đêm" thành "Lêm". Bốc ít ngẫu nhiên hơn ở đó. Đo giọng Trúc Ly, 126 câu mỗi mức
/// (24/12/2026): câu bị máy nghe sai chữ đầu giảm từ 30 xuống 13.
const START_TEMPERATURE: f32 = 0.3;
const START_FRAMES: usize = 3;
const TOP_K: usize = 25;
const TOP_P: f32 = 0.95;
const REP_PEN: f32 = 1.2;
const MAX_NEW_FRAMES: usize = 300; // ~24 s ceiling @ 12.5 Hz

/// Token kết thúc hụt hạng nhất không quá chừng này thì coi như model muốn dừng.
///
/// Luật cũ chỉ dừng khi nó đứng hạng nhất. Đo với giọng Trúc Ly: đọc xong câu
/// ngắn, nó thường chỉ lên hạng hai, hụt 0,0-2,0; bỏ lỡ khung đó thì model nói
/// tiếp 1-3 giây chữ vô nghĩa ("Vâng ạ" thành "Vâng ạ mình chi tối không nhè").
/// Còn đang đọc giữa câu thì nó hụt từ 6 trở lên.
const EOS_NEAR_MARGIN: f32 = 2.0;
/// Câu tới chừng này âm tiết mới bị xét "đọc quá dài". Câu dài hơn hiếm khi lỡ
/// điểm dừng, mà sinh lại thì tốn hàng giây.
const OVERRUN_MAX_SYLLABLES: usize = 8;
/// Số lượt sinh lại khi câu ngắn bị đọc quá dài.
const OVERRUN_RETRIES: usize = 2;

/// Một đoạn sóng của câu đang đọc, giao dần cho nơi phát.
#[derive(Debug, Clone, Copy)]
pub struct AudioPart<'a> {
    pub samples: &'a [f32],
    /// Phoneme của CẢ câu. `None` với giọng không cho phoneme tin cậy.
    pub phonemes: Option<&'a str>,
    /// Độ dài cả câu: đúng khi giao một lần, ước lượng theo số âm tiết khi còn đang tổng hợp.
    pub total_ms: u64,
}

impl<'a> AudioPart<'a> {
    /// Cả câu trong một lần giao.
    pub fn whole(samples: &'a [f32], sample_rate: u32, phonemes: Option<&'a str>) -> Self {
        Self {
            samples,
            phonemes,
            total_ms: (samples.len() as f64 / f64::from(sample_rate) * 1000.0) as u64,
        }
    }
}

/// Nhận từng đoạn sóng mono của [`VieNeuVoice::synthesize_streaming`].
pub type OnAudio<'a> = dyn FnMut(AudioPart<'_>) -> Result<(), String> + 'a;

/// Đoạn đầu ngắn để ra tiếng sớm.
const STREAM_FIRST_FRAMES: usize = 10;
/// Sinh chậm hơn mức này (giây máy trên giây tiếng) thì chờ xong cả câu rồi mới giao, vì phát dần
/// sẽ hụt tiếng giữa câu. Máy dev đo được 0,3-0,45.
const STREAM_MAX_RTF: f32 = 0.6;
/// Codec chạy 12,5 khung mỗi giây.
const FRAME_SECS: f32 = 0.08;
/// Các giọng có sẵn đọc khoảng 250 ms mỗi âm tiết (đo Trúc Ly, 23/12/2026).
const MS_PER_SYLLABLE: u64 = 250;
/// Đoạn sau ngắn nhất chừng này: phải sinh xong trước khi đoạn đang phát hết.
const STREAM_NEXT_FRAMES: usize = 12;

/// Câu gần nhất có phát dần kịp không. Là tính chất của máy nên dùng chung cho mọi giọng.
static STREAMS_IN_TIME: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// `false` khi máy tổng hợp chậm hơn [`STREAM_MAX_RTF`]: phải chờ xong cả câu mới có tiếng, nên nơi
/// cắt câu cần cắt ngắn hơn.
pub fn streams_in_time() -> bool {
    STREAMS_IN_TIME.load(std::sync::atomic::Ordering::Relaxed)
}

/// Số khung mới cần có để giao đoạn kế tiếp. Mỗi lần giải mã lại từ đầu câu, nên đoạn sau dài dần
/// cho tổng khối lượng giải mã không tăng theo bình phương.
fn stream_step(frames_sent: usize) -> usize {
    if frames_sent == 0 {
        STREAM_FIRST_FRAMES
    } else {
        STREAM_NEXT_FRAMES.max(frames_sent / 2)
    }
}

/// Phần đã giao của một lượt [`VieNeuVoice::synthesize_streaming`].
struct AudioStream<'a, 'b> {
    on_audio: &'a mut OnAudio<'b>,
    phonemes: &'a str,
    expected_ms: u64,
    /// Nơi phát sẽ đọc nhanh gấp chừng này, nên tiếng hết sớm hơn chừng ấy.
    speed: f32,
    samples: Vec<f32>,
    frames_sent: usize,
    started: std::time::Instant,
}

impl AudioStream<'_, '_> {
    /// Có `frames` khung rồi thì đã nên giao đoạn kế tiếp chưa.
    fn is_due(&self, frames: usize) -> bool {
        if frames - self.frames_sent < stream_step(self.frames_sent) {
            return false;
        }
        let rtf = self.started.elapsed().as_secs_f32() / (frames as f32 * FRAME_SECS) * self.speed;
        self.frames_sent > 0 || rtf <= STREAM_MAX_RTF
    }
}

/// Số khung (12,5 khung/giây) hợp lý cho một câu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FrameBudget {
    /// Trước mốc này không dừng theo [`EOS_NEAR_MARGIN`].
    min: usize,
    /// Quá mốc này là đang nói thừa. `None` với câu dài.
    overrun: Option<usize>,
}

impl FrameBudget {
    fn for_text(text: &str) -> Self {
        let n = syllable_count(text);
        Self {
            min: 2 * n,
            // Các giọng có sẵn đọc khoảng 3-5 khung mỗi âm tiết.
            overrun: (n <= OVERRUN_MAX_SYLLABLES).then_some(4 + 5 * n),
        }
    }
}

/// Đếm âm tiết theo cụm nguyên âm: từ tiếng Việt luôn là 1, "Lyra" là 2.
fn syllable_count(text: &str) -> usize {
    text.split_whitespace()
        .filter(|w| w.chars().any(char::is_alphanumeric))
        .map(|w| {
            let mut groups = 0;
            let mut in_vowel = false;
            for c in w.chars().flat_map(char::to_lowercase) {
                let vowel = c.is_alphabetic() && !"bcdfghjklmnpqrstvwxzđ".contains(c);
                groups += usize::from(vowel && !in_vowel);
                in_vowel = vowel;
            }
            groups.max(1)
        })
        .sum()
}

/// Logit của token kết thúc trừ logit lớn nhất trong các token còn lại.
fn eos_margin(logits: &[f32], eos: usize) -> f32 {
    let Some(&eos_logit) = logits.get(eos) else {
        return f32::NEG_INFINITY;
    };
    let best_other = logits
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != eos)
        .map(|(_, &x)| x)
        .fold(f32::NEG_INFINITY, f32::max);
    eos_logit - best_other
}

fn should_stop(eos_margin: f32, frames: usize, min_frames: usize) -> bool {
    eos_margin > 0.0 || (frames >= min_frames && eos_margin >= -EOS_NEAR_MARGIN)
}

/// Token ids + architecture sizes, read from `config.json`.
struct Cfg {
    n_vq: usize,
    hidden: usize,
    n_layers: usize,
    kv_heads: usize,
    head_dim: usize,
    loc_heads: usize,
    loc_head_dim: usize,
    audio_pad: i64,
    tps: i64,
    tpe: i64,
    sgs: i64,
    eos_speech: i64,
    ref_slot: i64,
}

impl Cfg {
    fn from_json(v: &serde_json::Value) -> Result<Self, String> {
        let get_i64 = |k: &str| -> Result<i64, String> {
            v.get(k)
                .and_then(|x| x.as_i64())
                .ok_or_else(|| format!("config.json missing integer field '{}'", k))
        };
        let get_positive_usize = |k: &str| -> Result<usize, String> {
            let value = get_i64(k)?;
            if value <= 0 {
                return Err(format!("config.json field '{k}' must be positive"));
            }
            usize::try_from(value)
                .map_err(|_| format!("config.json field '{k}' is too large for this platform"))
        };
        let get_token_id = |k: &str| -> Result<i64, String> {
            let value = get_i64(k)?;
            if value < 0 {
                return Err(format!("config.json token id '{k}' must not be negative"));
            }
            Ok(value)
        };

        let hidden = get_positive_usize("hidden_size")?;
        let loc_heads = get_positive_usize("local_num_attention_heads")?;
        if hidden % loc_heads != 0 {
            return Err(format!(
                "config.json hidden_size {hidden} is not divisible by local_num_attention_heads {loc_heads}"
            ));
        }
        Ok(Self {
            n_vq: get_positive_usize("n_vq")?,
            hidden,
            n_layers: get_positive_usize("num_hidden_layers")?,
            kv_heads: get_positive_usize("num_key_value_heads")?,
            head_dim: get_positive_usize("head_dim")?,
            loc_heads,
            loc_head_dim: hidden / loc_heads,
            audio_pad: get_token_id("audio_pad_token_id")?,
            tps: get_token_id("text_prompt_start_token_id")?,
            tpe: get_token_id("text_prompt_end_token_id")?,
            sgs: get_token_id("speech_generation_start_token_id")?,
            eos_speech: get_token_id("speech_generation_end_token_id")?,
            ref_slot: get_token_id("audio_ref_slot_token_id")?,
        })
    }
}

/// A loaded VieNeu voice: the four ONNX sessions, the tied embedding/head
/// weights, and one selected speaker (anchor + in-context ref codes).
pub struct VieNeuVoice {
    sess_pre: Option<Session>,
    sess_dec: Option<Session>,
    sess_ac: Option<Session>,
    sess_codec: Option<Session>,

    text_emb: Array2<f32>,  // (Vt, H)
    audio_emb: Array3<f32>, // (n_vq, Va, H)
    anchor: Array1<f32>,    // (H,) precomputed for the selected voice

    cfg: Cfg,
    style_id: i64,
    ref_codes: Vec<Vec<i64>>, // (T_ref, n_vq), empty if none

    // ── giữ lại để đổi giọng mà KHÔNG nạp lại engine ───────────────────────
    // Bốn session ONNX + hai bảng embedding ở trên **không phụ thuộc giọng**;
    // chỉ `anchor`/`style_id`/`ref_codes` là của riêng một giọng. Giữ phép
    // chiếu xvec (~H×192 f32) và `cfg_json` (~2 KB) lại thì `set_voice` chỉ là
    // một phép nhân ma trận nhỏ, thay vì nạp lại ~500 MB trọng số.
    xvec_w: Array2<f32>,
    xvec_b: Array1<f32>,
    xvec_ln_w: Array1<f32>,
    xvec_ln_b: Array1<f32>,
    xvec_ln_eps: f32,
    cfg_json: serde_json::Value,
    model_dir: std::path::PathBuf,

    g2p: G2PEngine,
    tokenizer: Tokenizer,
    rng: StdRng,
    voice_name: String,
    sample_rate: u32,
    last_active: std::time::Instant,
}

impl VieNeuVoice {
    /// Load the engine from a model directory. `voice` picks a preset by name;
    /// `None` uses [`LYRA_VOICE`], or `default_voice` from `voices_v3_turbo.json`
    /// when the bundle does not ship it.
    pub fn load(model_dir: &Path, voice: Option<&str>) -> Result<Self, String> {
        Self::load_inner(model_dir, None, None, voice)
    }

    /// Load the engine supporting both presets and custom cloned voices stored in `custom_path`.
    pub fn load_with_custom(
        model_dir: &Path,
        custom_path: &Path,
        voice: Option<&str>,
    ) -> Result<Self, String> {
        Self::load_inner(model_dir, Some(custom_path), None, voice)
    }

    /// Load the engine supporting encrypted custom cloned voices using an explicit `EncryptionEngine`.
    pub fn load_with_custom_and_crypto(
        model_dir: &Path,
        custom_path: &Path,
        voice: Option<&str>,
        crypto: &EncryptionEngine,
    ) -> Result<Self, String> {
        Self::load_inner(model_dir, Some(custom_path), Some(crypto), voice)
    }

    fn load_inner(
        model_dir: &Path,
        custom_path: Option<&Path>,
        crypto: Option<&EncryptionEngine>,
        voice: Option<&str>,
    ) -> Result<Self, String> {
        let need = |name: &str| -> std::path::PathBuf { model_dir.join(name) };
        let read = |name: &str| -> Result<String, String> {
            std::fs::read_to_string(need(name)).map_err(|e| format!("read {}: {}", name, e))
        };

        // ── config ─────────────────────────────────────────────────────────
        let cfg_json: serde_json::Value = serde_json::from_str(&read("config.json")?)
            .map_err(|e| format!("parse config.json: {}", e))?;
        let cfg = Cfg::from_json(&cfg_json)?;
        let intra = std::env::var("LIVA_VIENEU_THREADS")
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(4);

        // ── tied embeddings / heads / xvec_proj (npz) ──────────────────────
        let mut npz = NpzReader::new(
            std::fs::File::open(need("vieneu_v3_heads.npz"))
                .map_err(|e| format!("open heads npz: {}", e))?,
        )
        .map_err(|e| format!("read heads npz: {}", e))?;
        let names = npz.names().map_err(|e| format!("npz names: {}", e))?;
        let entry = |base: &str| -> Result<String, String> {
            let withext = format!("{base}.npy");
            if names.iter().any(|n| n == &withext) {
                Ok(withext)
            } else if names.iter().any(|n| n == base) {
                Ok(base.to_string())
            } else {
                Err(format!("heads npz missing '{base}'"))
            }
        };
        let text_emb: Array2<f32> = npz
            .by_name(&entry("text_emb")?)
            .map_err(|e| format!("read text_emb: {}", e))?;
        let audio_emb: Array3<f32> = npz
            .by_name(&entry("audio_emb")?)
            .map_err(|e| format!("read audio_emb: {}", e))?;
        let xvec_w: Array2<f32> = npz
            .by_name(&entry("xvec_w")?)
            .map_err(|e| format!("read xvec_w: {}", e))?;
        let xvec_b: Array1<f32> = npz
            .by_name(&entry("xvec_b")?)
            .map_err(|e| format!("read xvec_b: {}", e))?;
        let xvec_ln_w: Array1<f32> = npz
            .by_name(&entry("xvec_ln_w")?)
            .map_err(|e| format!("read xvec_ln_w: {}", e))?;
        let xvec_ln_b: Array1<f32> = npz
            .by_name(&entry("xvec_ln_b")?)
            .map_err(|e| format!("read xvec_ln_b: {}", e))?;
        let xvec_ln_eps: Array0<f32> = npz
            .by_name(&entry("xvec_ln_eps")?)
            .map_err(|e| format!("read xvec_ln_eps: {}", e))?;
        let xvec_ln_eps = xvec_ln_eps.into_scalar();

        // ── selected voice (speaker_emb → anchor, ref codes, style) ────────
        let voices_json: serde_json::Value = serde_json::from_str(&read("voices_v3_turbo.json")?)
            .map_err(|e| format!("parse voices json: {}", e))?;
        let (voice_name, speaker_emb, ref_codes, style_id) = match select_voice(
            &voices_json,
            &cfg_json,
            voice,
        ) {
            Ok(sel) => sel,
            Err(preset_err) => {
                if let (Some(cp), Some(w)) = (custom_path, voice) {
                    let store = match crypto {
                        Some(engine) => enroll::load_custom_voices_with_crypto(cp, engine)?,
                        None => enroll::load_custom_voices(cp)?,
                    };
                    let custom = store.voices.get(w).ok_or_else(|| {
                            format!(
                                "không tìm thấy giọng '{w}' trong preset hay giọng tự tạo ({preset_err})"
                            )
                        })?;
                    let sid = resolve_style_id(&cfg_json, &custom.style);
                    (
                        custom.name.clone(),
                        custom.speaker_emb.clone(),
                        custom.codes.clone(),
                        sid,
                    )
                } else {
                    return Err(preset_err);
                }
            }
        };
        let anchor = speaker_anchor(
            &speaker_emb,
            &xvec_w,
            &xvec_b,
            &xvec_ln_w,
            &xvec_ln_b,
            xvec_ln_eps,
        )?;

        // ── tokenizer + phonemizer ─────────────────────────────────────────
        let tokenizer = Tokenizer::from_file(need("tokenizer.json"))
            .map_err(|e| format!("load tokenizer.json: {}", e))?;
        let g2p = G2PEngine::new(
            need("sea_g2p.bin")
                .to_str()
                .ok_or("sea_g2p.bin path not UTF-8")?,
        )
        .map_err(|e| format!("load sea_g2p.bin: {}", e))?;

        // ── ONNX sessions (default CPU EP, same idiom as the other engines) ─
        let build = |name: &str| -> Result<Session, String> {
            Session::builder()
                .map_err(|e| e.to_string())?
                .with_intra_threads(intra)
                .map_err(|e| e.to_string())?
                .with_inter_threads(1)
                .map_err(|e| e.to_string())?
                .commit_from_file(need(name))
                .map_err(|e| format!("load {}: {}", name, e))
        };
        let sess_pre = build("vieneu_prefill.onnx")?;
        let sess_dec = build("vieneu_decode_step.onnx")?;
        let sess_ac = build("vieneu_acoustic_cached.onnx")?;
        let sess_codec = build("moss_audio_tokenizer_decode_full.onnx")?;

        let seed = std::env::var("LIVA_VIENEU_SEED")
            .ok()
            .and_then(|s| s.parse::<u64>().ok());
        let rng = match seed {
            Some(s) => StdRng::seed_from_u64(s),
            None => StdRng::from_entropy(),
        };

        tracing::info!(
            "VieNeu-TTS loaded (voice='{}', style_id={}, {} ref frames)",
            voice_name,
            style_id,
            ref_codes.len()
        );

        Ok(Self {
            sess_pre: Some(sess_pre),
            sess_dec: Some(sess_dec),
            sess_ac: Some(sess_ac),
            sess_codec: Some(sess_codec),
            text_emb,
            audio_emb,
            anchor,
            cfg,
            style_id,
            ref_codes,
            xvec_w,
            xvec_b,
            xvec_ln_w,
            xvec_ln_b,
            xvec_ln_eps,
            cfg_json,
            model_dir: model_dir.to_path_buf(),
            g2p,
            tokenizer,
            rng,
            voice_name,
            sample_rate: 48_000,
            last_active: std::time::Instant::now(),
        })
    }

    fn apply_selected_voice(&mut self, selected: SelectedVoice) -> Result<(), String> {
        let (voice_name, speaker_emb, ref_codes, style_id) = selected;
        let anchor = speaker_anchor(
            &speaker_emb,
            &self.xvec_w,
            &self.xvec_b,
            &self.xvec_ln_w,
            &self.xvec_ln_b,
            self.xvec_ln_eps,
        )?;
        self.anchor = anchor;
        self.style_id = style_id;
        self.ref_codes = ref_codes;
        self.voice_name = voice_name;
        tracing::info!(
            "VieNeu-TTS đổi giọng → '{}' (style_id={}, {} khung tham chiếu)",
            self.voice_name,
            self.style_id,
            self.ref_codes.len()
        );
        Ok(())
    }

    /// Đổi sang một giọng preset khác **không nạp lại ONNX**.
    ///
    /// Chỉ đọc lại `voices_v3_turbo.json` (116 KB) rồi tính lại anchor từ phép
    /// chiếu xvec đã giữ sẵn — chi phí bằng một phép nhân ma trận (H×192), nên
    /// đủ nhanh để gắn thẳng vào một nút bấm trên giao diện.
    ///
    /// Thất bại thì **không đổi gì**: mọi trường chỉ được ghi sau khi cả
    /// `select_voice` lẫn `speaker_anchor` đã trả `Ok`. Tên giọng sai không làm
    /// hỏng engine đang chạy.
    pub fn set_voice(&mut self, name: &str) -> Result<(), String> {
        let voices_json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(self.model_dir.join("voices_v3_turbo.json"))
                .map_err(|e| format!("read voices_v3_turbo.json: {}", e))?,
        )
        .map_err(|e| format!("parse voices json: {}", e))?;

        let selected = select_voice(&voices_json, &self.cfg_json, Some(name))?;
        self.apply_selected_voice(selected)
    }

    /// Đổi giọng hỗ trợ cả preset lẫn giọng tự tạo lưu ở `<custom_path>`.
    pub fn set_voice_from_custom_store(
        &mut self,
        name: &str,
        custom_path: &Path,
    ) -> Result<(), String> {
        if let Ok(()) = self.set_voice(name) {
            return Ok(());
        }
        let store = enroll::load_custom_voices(custom_path)?;
        self.apply_custom_voice_from_store(name, &store)
    }

    /// Đổi giọng hỗ trợ kho giọng tuỳ chỉnh mã hoá bằng `EncryptionEngine` tường minh.
    pub fn set_voice_from_custom_store_with_crypto(
        &mut self,
        name: &str,
        custom_path: &Path,
        crypto: &EncryptionEngine,
    ) -> Result<(), String> {
        if let Ok(()) = self.set_voice(name) {
            return Ok(());
        }
        let store = enroll::load_custom_voices_with_crypto(custom_path, crypto)?;
        self.apply_custom_voice_from_store(name, &store)
    }

    fn apply_custom_voice_from_store(
        &mut self,
        name: &str,
        store: &enroll::CustomVoicesFile,
    ) -> Result<(), String> {
        let entry = store.voices.get(name).ok_or_else(|| {
            format!("không tìm thấy giọng '{name}' trong preset hay giọng tự tạo")
        })?;
        let style_id = resolve_style_id(&self.cfg_json, &entry.style);
        self.apply_selected_voice((
            entry.name.clone(),
            entry.speaker_emb.clone(),
            entry.codes.clone(),
            style_id,
        ))
    }

    /// Đưa engine đang nạp về giọng preset mặc định (dùng khi giọng tự tạo đang bật bị xoá).
    pub fn reset_to_default_preset_voice(&mut self) -> Result<String, String> {
        let voices_json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(self.model_dir.join("voices_v3_turbo.json"))
                .map_err(|e| format!("read voices_v3_turbo.json: {}", e))?,
        )
        .map_err(|e| format!("parse voices json: {}", e))?;
        let selected = select_voice(&voices_json, &self.cfg_json, None)?;
        let name = selected.0.clone();
        self.apply_selected_voice(selected)?;
        Ok(name)
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    pub fn is_loaded(&self) -> bool {
        self.sess_pre.is_some()
            && self.sess_dec.is_some()
            && self.sess_ac.is_some()
            && self.sess_codec.is_some()
    }

    /// Lazily re-instantiate the 4 ONNX sessions if previously unloaded.
    pub fn ensure_sessions(&mut self) -> Result<(), String> {
        self.last_active = std::time::Instant::now();
        if !self.is_loaded() {
            let intra = std::env::var("LIVA_VIENEU_THREADS")
                .ok()
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(4);
            let need = |name: &str| -> std::path::PathBuf { self.model_dir.join(name) };
            let build = |name: &str| -> Result<Session, String> {
                Session::builder()
                    .map_err(|e| e.to_string())?
                    .with_intra_threads(intra)
                    .map_err(|e| e.to_string())?
                    .with_inter_threads(1)
                    .map_err(|e| e.to_string())?
                    .commit_from_file(need(name))
                    .map_err(|e| format!("load {}: {}", name, e))
            };
            let sess_pre = build("vieneu_prefill.onnx")?;
            let sess_dec = build("vieneu_decode_step.onnx")?;
            let sess_ac = build("vieneu_acoustic_cached.onnx")?;
            let sess_codec = build("moss_audio_tokenizer_decode_full.onnx")?;
            tracing::info!("VieNeu-TTS ONNX sessions lazily reloaded into RAM");
            self.sess_pre = Some(sess_pre);
            self.sess_dec = Some(sess_dec);
            self.sess_ac = Some(sess_ac);
            self.sess_codec = Some(sess_codec);
        }
        Ok(())
    }

    /// Explicitly unload VieNeu ONNX sessions to reclaim ~480MB from RAM.
    pub fn unload_sessions(&mut self) {
        if self.is_loaded() {
            tracing::info!("VieNeu-TTS idle unload: reclaiming ONNX sessions from RAM (~480MB)");
            self.sess_pre = None;
            self.sess_dec = None;
            self.sess_ac = None;
            self.sess_codec = None;
        }
    }

    pub fn check_idle_unload(&mut self, idle_duration: std::time::Duration) -> bool {
        if self.is_loaded() && self.last_active.elapsed() >= idle_duration {
            self.unload_sessions();
            true
        } else {
            false
        }
    }

    pub fn voice_name(&self) -> &str {
        &self.voice_name
    }

    /// Synthesize UTF-8 text (already number/date-normalized upstream) to mono
    /// f32 samples at [`Self::sample_rate`] (48 kHz).
    ///
    /// Trả kèm chuỗi phoneme từ sea-g2p — nguyên liệu cho timeline viseme (VC-8).
    pub fn synthesize(&mut self, text: &str) -> Result<(Vec<f32>, String), String> {
        self.synthesize_streaming(text, 1.0, &|| false, None)
    }

    /// Như [`Self::synthesize`], nhưng giao từng đoạn sóng cho `on_audio` ngay khi giải mã xong để
    /// nghe được tiếng đầu mà không phải chờ cả câu. Các đoạn nối lại đúng bằng kết quả trả về.
    /// `on_audio` trả lỗi thì dừng ngay. `is_cancelled` được hỏi ở mỗi khung (80 ms tiếng) để lượt bị
    /// huỷ nhả giọng cho lượt mới, không sinh nốt cả câu.
    ///
    /// Câu ngắn có trần độ dài có thể phải sinh lại từ đầu nên chỉ giao một lần, khi đã xong.
    ///
    /// Sóng luôn ở tốc độ gốc. `speed` là tốc độ nơi phát sẽ đổi sang, để biết máy có kịp phát dần.
    pub fn synthesize_streaming(
        &mut self,
        text: &str,
        speed: f32,
        is_cancelled: &dyn Fn() -> bool,
        mut on_audio: Option<&mut OnAudio<'_>>,
    ) -> Result<(Vec<f32>, String), String> {
        self.ensure_sessions()?;
        let (phonemes, temperature) =
            with_lyra_name(text, self.g2p.phonemize(&punc::apply_punc_norm(text)));
        if phonemes.trim().is_empty() {
            return Err(format!("no phonemes produced for text: {:?}", text));
        }

        // ── build the (T, n_vq+1) prompt rows ──────────────────────────────
        let enc = self
            .tokenizer
            .encode(phonemes.as_str(), false)
            .map_err(|e| format!("tokenize phonemes: {}", e))?;
        let phone_ids: Vec<i64> = enc.get_ids().iter().map(|&id| id as i64).collect();

        let n_col = self.cfg.n_vq + 1;
        let pad = self.cfg.audio_pad;
        let mut rows: Vec<Vec<i64>> = Vec::new();
        // text rows: [style, tps] + phones + [tpe] in column 0, pad elsewhere.
        let mut text_ids = Vec::with_capacity(phone_ids.len() + 3);
        text_ids.push(self.style_id);
        text_ids.push(self.cfg.tps);
        text_ids.extend_from_slice(&phone_ids);
        text_ids.push(self.cfg.tpe);
        for tid in text_ids {
            let mut row = vec![pad; n_col];
            row[0] = tid;
            rows.push(row);
        }
        // in-context reference rows: col0 = ref_slot, cols 1.. = ref codes.
        for rc in &self.ref_codes {
            let mut row = vec![pad; n_col];
            row[0] = self.cfg.ref_slot;
            for (i, &c) in rc.iter().enumerate().take(self.cfg.n_vq) {
                row[i + 1] = c;
            }
            rows.push(row);
        }
        let t_prompt = rows.len();
        let prompt_embeds = self.embed_rows(&rows)?; // (T*H) row-major

        let budget = FrameBudget::for_text(text);
        for _ in 0..OVERRUN_RETRIES {
            if budget.overrun.is_none() {
                break;
            }
            if let Some(frames) = self.generate_frames(
                &prompt_embeds,
                t_prompt,
                budget,
                temperature,
                is_cancelled,
                None,
            )? {
                let samples = self.decode_codes(&frames)?;
                if let Some(on_audio) = on_audio.as_deref_mut() {
                    on_audio(AudioPart::whole(
                        &samples,
                        self.sample_rate,
                        Some(&phonemes),
                    ))?;
                }
                return Ok((samples, phonemes));
            }
            tracing::debug!("VieNeu đọc quá dài so với câu ngắn, sinh lại");
        }
        // Lượt cuối KHÔNG có trần theo câu: thà dài còn hơn cụt chữ (giọng tự tạo
        // có thể đọc chậm thật).
        let mut stream = on_audio.map(|on_audio| AudioStream {
            on_audio,
            phonemes: &phonemes,
            expected_ms: syllable_count(text) as u64 * MS_PER_SYLLABLE,
            speed,
            samples: Vec::new(),
            frames_sent: 0,
            started: std::time::Instant::now(),
        });
        let frames = self
            .generate_frames(
                &prompt_embeds,
                t_prompt,
                FrameBudget {
                    overrun: None,
                    ..budget
                },
                temperature,
                is_cancelled,
                stream.as_mut(),
            )?
            .unwrap_or_default();
        if let Some(mut stream) = stream {
            if frames.len() > STREAM_FIRST_FRAMES {
                STREAMS_IN_TIME.store(stream.frames_sent > 0, std::sync::atomic::Ordering::Relaxed);
            }
            if stream.frames_sent == 0 {
                let samples = self.decode_codes(&frames)?;
                (stream.on_audio)(AudioPart::whole(
                    &samples,
                    self.sample_rate,
                    Some(&phonemes),
                ))?;
                return Ok((samples, phonemes));
            }
            self.stream_new_frames(&frames, &mut stream)?;
            let samples = stream.samples;
            return Ok((samples, phonemes));
        }
        if frames.is_empty() {
            return Ok((Vec::new(), phonemes));
        }
        self.decode_codes(&frames)
            .map(|samples| (samples, phonemes))
    }

    /// Giải mã từ đầu câu rồi chỉ giao phần mới. Codec chỉ nhìn về trước, nên các đoạn nối lại giống
    /// hệt giải mã cả câu một lần; chỉ kèm 25 khung đứng trước thì lệch (SNR 17 dB, đo 23/12/2026).
    fn stream_new_frames(
        &mut self,
        frames: &[Vec<i64>],
        stream: &mut AudioStream<'_, '_>,
    ) -> Result<(), String> {
        if frames.len() <= stream.frames_sent {
            return Ok(());
        }
        let decoded = self.decode_codes(frames)?;
        let fresh = decoded.get(stream.samples.len()..).unwrap_or_default();
        (stream.on_audio)(AudioPart {
            samples: fresh,
            phonemes: Some(stream.phonemes),
            total_ms: stream.expected_ms,
        })?;
        stream.samples.extend_from_slice(fresh);
        stream.frames_sent = frames.len();
        Ok(())
    }

    /// Prefill rồi decode tự hồi quy. `None` = vượt `budget.overrun` mà model vẫn
    /// chưa dừng, tức đang nói thừa chữ.
    fn generate_frames(
        &mut self,
        prompt_embeds: &[f32],
        t_prompt: usize,
        budget: FrameBudget,
        temperature: f32,
        is_cancelled: &dyn Fn() -> bool,
        mut stream: Option<&mut AudioStream<'_, '_>>,
    ) -> Result<Option<Vec<Vec<i64>>>, String> {
        let n_col = self.cfg.n_vq + 1;
        let pad = self.cfg.audio_pad;

        // ── prefill ────────────────────────────────────────────────────────
        let h_dim = self.cfg.hidden;
        let pre_inputs = ort::inputs![
            "inputs_embeds" => Value::from_array((vec![1usize, t_prompt, h_dim], prompt_embeds.to_vec()))
                .map_err(|e| e.to_string())?,
        ];
        let sess_pre = self
            .sess_pre
            .as_mut()
            .ok_or_else(|| "VieNeu prefill session not initialized".to_string())?;
        let pre = sess_pre
            .run(pre_inputs)
            .map_err(|e| format!("prefill run: {}", e))?;
        let mut past_k: Vec<Vec<f32>> = Vec::with_capacity(self.cfg.n_layers);
        let mut past_v: Vec<Vec<f32>> = Vec::with_capacity(self.cfg.n_layers);
        for i in 0..self.cfg.n_layers {
            past_k.push(extract_f32(&pre, &format!("present_k_{i}"))?);
            past_v.push(extract_f32(&pre, &format!("present_v_{i}"))?);
        }
        let hidden_full = extract_f32(&pre, "hidden")?;
        // last prompt position's hidden state (1, T, H) → row T-1
        let hidden_start = (t_prompt - 1)
            .checked_mul(h_dim)
            .ok_or_else(|| "prefill hidden offset overflow".to_string())?;
        let mut h =
            checked_tensor_window(&hidden_full, hidden_start, h_dim, "prefill hidden")?.to_vec();
        let mut past_len = t_prompt;
        drop(pre);

        // ── autoregressive frame loop ──────────────────────────────────────
        let mut hist: Vec<std::collections::HashSet<i64>> =
            vec![std::collections::HashSet::new(); self.cfg.n_vq];
        let mut frames: Vec<Vec<i64>> = Vec::new();
        // past_len là SỐ VỊ TRÍ ĐÃ CACHE trong KV — một khái niệm của decode
        // tự hồi quy, không phải biến đếm vòng lặp. Dạng zip clippy gợi ý
        // ((t_prompt..).zip(..)) tương đương về giá trị nhưng xoá khái niệm đó
        // khỏi mặt chữ, ở đúng chỗ sổ sách KV dễ sai nhất.
        #[allow(clippy::explicit_counter_loop)]
        for t in 0..MAX_NEW_FRAMES {
            if is_cancelled() {
                return Err("TTS synthesis cancelled".to_string());
            }
            let (codes, eos_margin) =
                self.acoustic_frame(&h, &mut hist, frame_temperature(t, temperature))?;
            frames.push(codes.clone());
            if should_stop(eos_margin, frames.len(), budget.min) {
                break;
            }
            if budget.overrun.is_some_and(|cap| frames.len() >= cap) {
                return Ok(None);
            }
            if let Some(stream) = stream.as_deref_mut()
                && stream.is_due(frames.len())
            {
                self.stream_new_frames(&frames, stream)?;
            }
            // Feed the sampled frame back into the backbone.
            let mut slot = vec![pad; n_col];
            slot[0] = self.cfg.sgs;
            for (i, &c) in codes.iter().enumerate() {
                slot[i + 1] = c;
            }
            let se = self.embed_rows(std::slice::from_ref(&slot))?; // (1*H)
            let pos = (t_prompt + t) as i64;
            let mut feed = ort::inputs![
                "inputs_embeds" => Value::from_array((vec![1usize, 1, h_dim], se))
                    .map_err(|e| e.to_string())?,
                "position_ids" => Value::from_array((vec![1usize, 1], vec![pos]))
                    .map_err(|e| e.to_string())?,
            ];
            // `std::mem::take` thay vì `.clone()`: `Value::from_array` cần sở
            // hữu buffer, mà ngay sau `run()` ta ghi đè `past_k[i]`/`past_v[i]`
            // bằng `present_*` nên bản cũ không còn ai dùng. Clone ở đây là
            // sao chép `kv_heads × past_len × head_dim` float cho MỖI lớp ở MỖI
            // bước decode — tổng khối lượng bậc hai theo độ dài chuỗi.
            for i in 0..self.cfg.n_layers {
                let shape = vec![1usize, self.cfg.kv_heads, past_len, self.cfg.head_dim];
                feed.push((
                    format!("past_k_{i}").into(),
                    Value::from_array((shape.clone(), std::mem::take(&mut past_k[i])))
                        .map_err(|e| e.to_string())?
                        .into(),
                ));
                feed.push((
                    format!("past_v_{i}").into(),
                    Value::from_array((shape, std::mem::take(&mut past_v[i])))
                        .map_err(|e| e.to_string())?
                        .into(),
                ));
            }
            let sess_dec = self
                .sess_dec
                .as_mut()
                .ok_or_else(|| "VieNeu decode session not initialized".to_string())?;
            let out = sess_dec
                .run(feed)
                .map_err(|e| format!("decode_step run: {}", e))?;
            let hd = extract_f32(&out, "hidden")?;
            h = hd[0..h_dim].to_vec();
            for i in 0..self.cfg.n_layers {
                past_k[i] = extract_f32(&out, &format!("present_k_{i}"))?;
                past_v[i] = extract_f32(&out, &format!("present_v_{i}"))?;
            }
            past_len += 1;
        }

        Ok(Some(frames))
    }

    /// rows: each is `[text_or_slot_id, code_0..code_{n_vq-1}]`. Returns a
    /// row-major `(rows.len() * H)` embedding tensor (mirror `_embed_rows`).
    fn embed_rows(&self, rows: &[Vec<i64>]) -> Result<Vec<f32>, String> {
        let h = self.cfg.hidden;
        if self.text_emb.ncols() != h {
            return Err(format!(
                "text embedding width {} does not match hidden size {h}",
                self.text_emb.ncols()
            ));
        }
        let audio_shape = self.audio_emb.shape();
        if audio_shape[0] != self.cfg.n_vq || audio_shape[2] != h {
            return Err(format!(
                "audio embedding shape {:?} does not match ({}, vocab, {h})",
                audio_shape, self.cfg.n_vq
            ));
        }
        if self.anchor.len() != h {
            return Err(format!(
                "speaker anchor length {} does not match hidden size {h}",
                self.anchor.len()
            ));
        }
        let output_len = rows
            .len()
            .checked_mul(h)
            .ok_or_else(|| "embedding output length overflow".to_string())?;
        let mut out = vec![0.0f32; output_len];
        for (t, row) in rows.iter().enumerate() {
            if row.len() != self.cfg.n_vq + 1 {
                return Err(format!(
                    "embedding row {t} has {} columns; expected {}",
                    row.len(),
                    self.cfg.n_vq + 1
                ));
            }
            let dst = &mut out[t * h..(t + 1) * h];
            // text/slot embedding (column 0)
            let text_id = checked_embedding_index(row[0], self.text_emb.nrows(), "text token")?;
            let te = self.text_emb.row(text_id);
            for (d, &s) in dst.iter_mut().zip(te.iter()) {
                *d = s;
            }
            // per-codebook audio embeddings (columns 1..=n_vq)
            for ch in 0..self.cfg.n_vq {
                let id = row[ch + 1];
                if id != self.cfg.audio_pad {
                    let ae = self.audio_emb.index_axis(Axis(0), ch);
                    let code_id = checked_embedding_index(id, ae.len_of(Axis(0)), "audio code")?;
                    let ae = ae.index_axis(Axis(0), code_id);
                    for (d, &s) in dst.iter_mut().zip(ae.iter()) {
                        *d += s;
                    }
                }
            }
            // speaker anchor (same on every row)
            for (d, &a) in dst.iter_mut().zip(self.anchor.iter()) {
                *d += a;
            }
        }
        Ok(out)
    }

    /// One audio frame: run the acoustic decoder over its 16 codebooks and
    /// probe the EOS logit (mirror `_acoustic_frame`). Returns (16 codes, eos).
    fn acoustic_frame(
        &mut self,
        h: &[f32],
        hist: &mut [std::collections::HashSet<i64>],
        temperature: f32,
    ) -> Result<(Vec<i64>, f32), String> {
        let hdim = self.cfg.hidden;
        let loc_heads = self.cfg.loc_heads;
        let loc_hd = self.cfg.loc_head_dim;

        // Seed step: token_emb = [cond=h, txt=text_emb[sgs]], positions [0,1].
        let mut tok = Vec::with_capacity(2 * hdim);
        tok.extend_from_slice(h);
        tok.extend(self.text_emb.row(self.cfg.sgs as usize).iter().copied());
        // ort's `(shape, Vec)` constructor rejects a 0-sized dimension, so build
        // the empty KV cache via the allocator (which keeps the shape verbatim),
        // matching the reference's `np.zeros((1,H,0,hd))`.
        let alloc = ort::memory::Allocator::default();
        let empty_k = ort::value::Tensor::<f32>::new(&alloc, [1usize, loc_heads, 0, loc_hd])
            .map_err(|e| e.to_string())?;
        let empty_v = ort::value::Tensor::<f32>::new(&alloc, [1usize, loc_heads, 0, loc_hd])
            .map_err(|e| e.to_string())?;
        let seed_inputs = ort::inputs![
            "token_emb" => Value::from_array((vec![1usize, 2, hdim], tok)).map_err(|e| e.to_string())?,
            "position_ids" => Value::from_array((vec![1usize, 2], vec![0i64, 1])).map_err(|e| e.to_string())?,
            "past_k_0" => empty_k,
            "past_v_0" => empty_v,
        ];
        let sess_ac = self
            .sess_ac
            .as_mut()
            .ok_or_else(|| "VieNeu acoustic session not initialized".to_string())?;
        let out = sess_ac
            .run(seed_inputs)
            .map_err(|e| format!("acoustic seed run: {}", e))?;
        let hidden = extract_f32(&out, "hidden")?; // (1,2,H) → 2*H
        let mut pk = extract_f32(&out, "present_k_0")?;
        let mut pv = extract_f32(&out, "present_v_0")?;
        // slot0 = hidden[0,0] (EOS probe); codebook-0 uses hidden[0,1].
        let slot0 =
            checked_tensor_window(&hidden, 0, hdim, "acoustic seed hidden slot 0")?.to_vec();
        let mut past_len = 2usize;
        drop(out);

        let mut codes: Vec<i64> = Vec::with_capacity(self.cfg.n_vq);
        let codebook_zero_hidden =
            checked_tensor_window(&hidden, hdim, hdim, "acoustic seed hidden slot 1")?;
        let c0 = self.sample_codebook(0, codebook_zero_hidden, &mut hist[0], temperature);
        codes.push(c0);

        // Cùng lý do với vòng decode chính: past_len là độ dài KV-cache của
        // head acoustic (khởi đầu 2 = [hidden, c0]), không phải biến đếm.
        #[allow(clippy::explicit_counter_loop)]
        for ch in 1..self.cfg.n_vq {
            // token_emb = audio_emb[ch-1][codes[ch-1]]
            let prev_emb: Vec<f32> = self
                .audio_emb
                .index_axis(Axis(0), ch - 1)
                .index_axis(Axis(0), codes[ch - 1] as usize)
                .iter()
                .copied()
                .collect();
            let step_inputs = ort::inputs![
                "token_emb" => Value::from_array((vec![1usize, 1, hdim], prev_emb)).map_err(|e| e.to_string())?,
                "position_ids" => Value::from_array((vec![1usize, 1], vec![(ch + 1) as i64])).map_err(|e| e.to_string())?,
                "past_k_0" => Value::from_array((vec![1usize, loc_heads, past_len, loc_hd], pk.clone())).map_err(|e| e.to_string())?,
                "past_v_0" => Value::from_array((vec![1usize, loc_heads, past_len, loc_hd], pv.clone())).map_err(|e| e.to_string())?,
            ];
            let sess_ac = self
                .sess_ac
                .as_mut()
                .ok_or_else(|| "VieNeu acoustic session not initialized".to_string())?;
            let out = sess_ac
                .run(step_inputs)
                .map_err(|e| format!("acoustic step run: {}", e))?;
            let hd = extract_f32(&out, "hidden")?; // (1,1,H)
            pk = extract_f32(&out, "present_k_0")?;
            pv = extract_f32(&out, "present_v_0")?;
            let hvec = checked_tensor_window(&hd, 0, hdim, "acoustic step hidden")?.to_vec();
            drop(out);
            let code = self.sample_codebook(ch, &hvec, &mut hist[ch], temperature);
            codes.push(code);
            past_len += 1;
        }

        // Biên của token kết thúc: > 0 nghĩa là argmax(slot0 · text_emb^T) chính
        // là speech_generation_end.
        let slot0v = ArrayView1::from(&slot0);
        let text_logits = self.text_emb.dot(&slot0v);
        let logits_slice = text_logits.as_slice().ok_or_else(|| {
            "VieNeu acoustic step: text_logits tensor is non-contiguous".to_string()
        })?;
        Ok((
            codes,
            eos_margin(logits_slice, self.cfg.eos_speech as usize),
        ))
    }

    /// Sample one code for codebook `ch` from `logits = vec · audio_emb[ch]^T`.
    fn sample_codebook(
        &mut self,
        ch: usize,
        vec: &[f32],
        seen: &mut std::collections::HashSet<i64>,
        temperature: f32,
    ) -> i64 {
        let v = ArrayView1::from(vec);
        let mut logits = self.audio_emb.index_axis(Axis(0), ch).dot(&v).to_vec();
        let code = sample(&mut logits, seen, temperature, &mut self.rng);
        seen.insert(code);
        code
    }

    /// Decode all frames (T, n_vq) to a mono 48 kHz waveform via the MOSS codec.
    fn decode_codes(&mut self, frames: &[Vec<i64>]) -> Result<Vec<f32>, String> {
        let t = frames.len();
        let n = self.cfg.n_vq;
        let mut codes = Vec::with_capacity(t * n);
        for f in frames {
            for i in 0..n {
                codes.push(*f.get(i).unwrap_or(&0) as i32);
            }
        }
        let inputs = ort::inputs![
            "audio_codes" => Value::from_array((vec![1usize, t, n], codes)).map_err(|e| e.to_string())?,
            "audio_code_lengths" => Value::from_array((vec![1usize], vec![t as i32])).map_err(|e| e.to_string())?,
        ];
        let sess_codec = self
            .sess_codec
            .as_mut()
            .ok_or_else(|| "VieNeu codec session not initialized".to_string())?;
        let out = sess_codec
            .run(inputs)
            .map_err(|e| format!("codec decode run: {}", e))?;
        // audio: (1, channels, samples) → mean over channels → mono.
        let audio_val = out.get("audio").ok_or("codec missing 'audio' output")?;
        let (shape, data) = audio_val
            .try_extract_tensor::<f32>()
            .map_err(|e| e.to_string())?;
        if shape.len() != 3 {
            return Err(format!("unexpected codec audio shape {:?}", shape));
        }
        let channels = usize::try_from(shape[1])
            .map_err(|_| format!("codec returned negative channel count: {}", shape[1]))?;
        let samples = usize::try_from(shape[2])
            .map_err(|_| format!("codec returned negative sample count: {}", shape[2]))?;
        if channels == 0 {
            return Err("codec returned zero audio channels".to_string());
        }
        let expected_values = channels
            .checked_mul(samples)
            .ok_or_else(|| "codec audio tensor size overflow".to_string())?;
        if data.len() != expected_values {
            return Err(format!(
                "codec audio tensor length mismatch: shape {:?} requires {expected_values} values, got {}",
                shape,
                data.len()
            ));
        }
        let mut mono = vec![0.0f32; samples];
        for c in 0..channels {
            let base = c * samples;
            let channel = checked_tensor_window(data, base, samples, "codec audio channel")?;
            for (sample, value) in mono.iter_mut().zip(channel) {
                *sample += value;
            }
        }
        if channels > 1 {
            let inv = 1.0 / channels as f32;
            for v in mono.iter_mut() {
                *v *= inv;
            }
        }
        Ok(mono)
    }
}

/// Extract an output tensor to an owned `Vec<f32>` (used for KV-cache feedback).
fn extract_f32(outputs: &ort::session::SessionOutputs, name: &str) -> Result<Vec<f32>, String> {
    let val = outputs
        .get(name)
        .ok_or_else(|| format!("missing output '{}'", name))?;
    let (_, data) = val
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("extract '{}': {}", name, e))?;
    Ok(data.to_vec())
}

fn checked_embedding_index(id: i64, upper_bound: usize, label: &str) -> Result<usize, String> {
    let index =
        usize::try_from(id).map_err(|_| format!("{label} id must not be negative: {id}"))?;
    if index >= upper_bound {
        return Err(format!(
            "{label} id {id} is outside embedding vocabulary of size {upper_bound}"
        ));
    }
    Ok(index)
}

fn checked_tensor_window<'a>(
    values: &'a [f32],
    start: usize,
    len: usize,
    label: &str,
) -> Result<&'a [f32], String> {
    let end = start
        .checked_add(len)
        .ok_or_else(|| format!("{label} range overflows address space"))?;
    values.get(start..end).ok_or_else(|| {
        format!(
            "{label} tensor is too short: need range {start}..{end}, got {} values",
            values.len()
        )
    })
}

fn argmax(v: &[f32]) -> usize {
    let mut best = 0usize;
    let mut best_v = f32::NEG_INFINITY;
    for (i, &x) in v.iter().enumerate() {
        if x > best_v {
            best_v = x;
            best = i;
        }
    }
    best
}

fn softmax(logits: &[f32]) -> Vec<f32> {
    let max = logits.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    let mut exps: Vec<f32> = logits.iter().map(|&x| (x - max).exp()).collect();
    let sum: f32 = exps.iter().sum();
    if sum > 0.0 {
        for e in exps.iter_mut() {
            *e /= sum;
        }
    }
    exps
}

/// Tên Lyra sau khi normalizer viết lại, và phoneme mà từ điển cho ra.
const LYRA_SPOKEN: &str = "Lai-ra";
const LYRA_DICTIONARY_PHONEMES: &str = "lˈaːj ɹˈaː";
/// Các giọng Bắc đọc `ɹ` của từ tiếng Việt thành "d" ("lai da"). Ghi theo âm tiếng Anh thì giữ được r
/// và đọc liền hơi. Chủ dự án nghe chọn ngày 24/12/2026.
const LYRA_PHONEMES: &str = "lˈaɪɹə";
/// Câu có tên Lyra đọc ở [`TEMPERATURE`] hay hụt tiếng giữa "lai" và "ra": 5 trên 24 câu, ở mức này
/// còn 1 trên 18.
const LYRA_TEMPERATURE: f32 = 0.4;

/// Đổi cách đọc tên Lyra, kèm độ ngẫu nhiên cho thân câu. Chữ "lai ra" thường không bị đụng tới.
fn with_lyra_name(text: &str, phonemes: String) -> (String, f32) {
    if text.contains(LYRA_SPOKEN) {
        let phonemes = phonemes.replace(LYRA_DICTIONARY_PHONEMES, LYRA_PHONEMES);
        (phonemes, LYRA_TEMPERATURE)
    } else {
        (phonemes, TEMPERATURE)
    }
}

/// Độ ngẫu nhiên của khung thứ `frame` trong câu.
fn frame_temperature(frame: usize, body: f32) -> f32 {
    if frame < START_FRAMES {
        START_TEMPERATURE
    } else {
        body
    }
}

/// Sample an index from `logits` with repetition penalty → temperature →
/// top-k → top-p → multinomial (mirror `_sample`).
fn sample(
    logits: &mut [f32],
    prev: &std::collections::HashSet<i64>,
    temperature: f32,
    rng: &mut StdRng,
) -> i64 {
    if (REP_PEN - 1.0).abs() > f32::EPSILON && !prev.is_empty() {
        for &idx in prev.iter() {
            let i = idx as usize;
            if i < logits.len() {
                let l = logits[i];
                logits[i] = if l < 0.0 { l * REP_PEN } else { l / REP_PEN };
            }
        }
    }
    if temperature <= 0.0 {
        return argmax(logits) as i64;
    }
    for l in logits.iter_mut() {
        *l /= temperature;
    }
    // top-k: keep the k largest, others → -inf.
    if TOP_K > 0 && TOP_K < logits.len() {
        let mut sorted: Vec<f32> = logits.to_vec();
        sorted.sort_unstable_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
        let kth = sorted[TOP_K - 1];
        for l in logits.iter_mut() {
            if *l < kth {
                *l = f32::NEG_INFINITY;
            }
        }
    }
    // top-p (nucleus): drop the tail whose exclusive cumulative prob exceeds p.
    if TOP_P < 1.0 {
        let mut idx: Vec<usize> = (0..logits.len()).collect();
        idx.sort_unstable_by(|&a, &b| {
            logits[b]
                .partial_cmp(&logits[a])
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let ordered: Vec<f32> = idx.iter().map(|&i| logits[i]).collect();
        let probs = softmax(&ordered);
        let mut cum = 0.0f32;
        for (rank, &i) in idx.iter().enumerate() {
            let excl = cum;
            cum += probs[rank];
            if excl > TOP_P {
                logits[i] = f32::NEG_INFINITY;
            }
        }
    }
    let probs = softmax(logits);
    let r: f32 = rng.r#gen::<f32>();
    let mut acc = 0.0f32;
    for (i, &p) in probs.iter().enumerate() {
        acc += p;
        if r < acc {
            return i as i64;
        }
    }
    (probs.len() - 1) as i64
}

/// 192-d speaker embedding → (H,) anchor: Linear (xvec_w·x + b) then LayerNorm.
fn speaker_anchor(
    speaker_emb: &[f32],
    xvec_w: &Array2<f32>,
    xvec_b: &Array1<f32>,
    ln_w: &Array1<f32>,
    ln_b: &Array1<f32>,
    eps: f32,
) -> Result<Array1<f32>, String> {
    if speaker_emb.is_empty() {
        return Err("speaker_emb is empty".to_string());
    }
    if speaker_emb.iter().any(|value| !value.is_finite()) {
        return Err("speaker_emb contains a non-finite value".to_string());
    }
    if speaker_emb.iter().all(|&x| x == 0.0) {
        return Err("speaker_emb is all-zero — not a valid anchor".to_string());
    }
    let x = ArrayView1::from(speaker_emb);
    if xvec_w.shape()[1] != x.len() {
        return Err(format!(
            "xvec_w cols {} != speaker_emb len {}",
            xvec_w.shape()[1],
            x.len()
        ));
    }
    let projected_size = xvec_w.shape()[0];
    for (name, actual) in [
        ("xvec_b", xvec_b.len()),
        ("xvec_ln_w", ln_w.len()),
        ("xvec_ln_b", ln_b.len()),
    ] {
        if actual != projected_size {
            return Err(format!(
                "{name} length {actual} does not match projection size {projected_size}"
            ));
        }
    }
    if projected_size == 0 {
        return Err("xvec projection has zero output dimensions".to_string());
    }
    if !eps.is_finite() || eps <= 0.0 {
        return Err("xvec LayerNorm epsilon must be finite and positive".to_string());
    }
    if xvec_w.iter().any(|value| !value.is_finite())
        || xvec_b.iter().any(|value| !value.is_finite())
        || ln_w.iter().any(|value| !value.is_finite())
        || ln_b.iter().any(|value| !value.is_finite())
    {
        return Err("xvec projection contains a non-finite value".to_string());
    }
    let mut v = xvec_w.dot(&x) + xvec_b; // (H,)
    let mean = v.mean().unwrap_or(0.0);
    let var = v.iter().map(|&z| (z - mean) * (z - mean)).sum::<f32>() / v.len() as f32;
    let denom = (var + eps).sqrt();
    v.mapv_inplace(|z| (z - mean) / denom);
    let anchor = &v * ln_w + ln_b;
    if anchor.iter().any(|value| !value.is_finite()) {
        return Err("speaker anchor contains a non-finite value".to_string());
    }
    Ok(anchor)
}

/// Pick a preset voice → (name, speaker_emb, ref_codes, style_id).
/// Kết quả chọn preset giọng: (tên, style vector, ref codes, ref_len) — đúng
/// bốn thứ `VieNeuVoice::load` cần để dựng prompt tham chiếu.
type SelectedVoice = (String, Vec<f32>, Vec<Vec<i64>>, i64);

/// Một giọng preset, mô tả đủ để giao diện hiển thị và cho chọn.
///
/// KHÔNG chứa `speaker_emb` (192 số) hay `codes` (T×16): đó là trọng số, không
/// phải thông tin cho người đọc, và nhét chúng qua IPC mỗi lần liệt kê là lãng
/// phí vô ích.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct VoiceInfo {
    pub name: String,
    pub description: String,
    pub gender: String,
    pub region: String,
    pub style: String,
    /// Giọng mà `load(dir, None)` sẽ chọn — tức mặc định của chính bộ model.
    pub is_default: bool,
    /// `"preset"` hoặc `"custom"` (UI dùng để phân biệt giọng có nút xoá).
    pub source: String,
}

/// Giọng của Lyra khi người dùng chưa chọn giọng nào.
const LYRA_VOICE: &str = "Trúc Ly";

/// [`LYRA_VOICE`] nếu bộ model có, không thì `default_voice` của bộ model.
fn default_preset<'a>(
    voices: &'a serde_json::Value,
    presets: &serde_json::Map<String, serde_json::Value>,
) -> &'a str {
    if presets.contains_key(LYRA_VOICE) {
        return LYRA_VOICE;
    }
    voices
        .get("default_voice")
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

/// Đọc danh mục giọng preset từ `voices_v3_turbo.json`.
///
/// Cố ý **không** nạp ONNX: chỉ phân tích một file JSON ~116 KB. Nhờ vậy giao
/// diện liệt kê được giọng ngay cả khi VieNeu đang TẮT — nếu bắt buộc phải nạp
/// ~500 MB mới xem được tên giọng thì không ai mở màn hình chọn giọng lần nào.
pub fn list_voices(model_dir: &Path) -> Result<Vec<VoiceInfo>, String> {
    let raw = std::fs::read_to_string(model_dir.join("voices_v3_turbo.json"))
        .map_err(|e| format!("read voices_v3_turbo.json: {}", e))?;
    let voices: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("parse voices json: {}", e))?;
    let presets = voices
        .get("presets")
        .and_then(|p| p.as_object())
        .ok_or("voices json has no 'presets' object")?;
    let default_name = default_preset(&voices, presets);

    let text = |entry: &serde_json::Value, key: &str| -> String {
        entry
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    Ok(presets
        .iter()
        .map(|(name, entry)| VoiceInfo {
            name: name.clone(),
            description: text(entry, "description"),
            gender: text(entry, "gender"),
            region: text(entry, "region"),
            style: text(entry, "style"),
            is_default: name == default_name,
            source: "preset".to_string(),
        })
        .collect())
}

/// Liệt kê cả giọng preset lẫn giọng tự tạo từ `<custom_path>` (không chứa embedding hay codes).
pub fn list_voices_with_custom(
    model_dir: &Path,
    custom_path: &Path,
) -> Result<Vec<VoiceInfo>, String> {
    let mut out = if model_dir.join("voices_v3_turbo.json").exists() {
        list_voices(model_dir)?
    } else {
        Vec::new()
    };
    let store = enroll::load_custom_voices(custom_path)?;
    append_custom_voice_infos(&mut out, store);
    Ok(out)
}

/// Liệt kê giọng preset + giọng tự tạo giải mã bằng `EncryptionEngine` tường minh.
pub fn list_voices_with_custom_and_crypto(
    model_dir: &Path,
    custom_path: &Path,
    crypto: &EncryptionEngine,
) -> Result<Vec<VoiceInfo>, String> {
    let mut out = if model_dir.join("voices_v3_turbo.json").exists() {
        list_voices(model_dir)?
    } else {
        Vec::new()
    };
    let store = enroll::load_custom_voices_with_crypto(custom_path, crypto)?;
    append_custom_voice_infos(&mut out, store);
    Ok(out)
}

fn append_custom_voice_infos(out: &mut Vec<VoiceInfo>, store: enroll::CustomVoicesFile) {
    for entry in store.voices.into_values() {
        out.push(VoiceInfo {
            name: entry.name,
            description: entry.description,
            gender: entry.gender,
            region: entry.region,
            style: entry.style,
            is_default: false,
            source: "custom".to_string(),
        });
    }
}

/// Nhân bản một giọng từ WAV cục bộ, lưu riêng vào `custom_path` và trả `VoiceInfo` (không lộ trọng số).
pub fn enroll_voice_from_wav(
    model_dir: &Path,
    custom_path: &Path,
    name: &str,
    description: &str,
    wav_bytes: &[u8],
    consent_confirmed: bool,
    denoise: bool,
) -> Result<VoiceInfo, String> {
    let intra = std::env::var("LIVA_VIENEU_THREADS")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(4);
    let entry = enroll::enroll_custom_voice(
        model_dir,
        custom_path,
        name,
        description,
        wav_bytes,
        consent_confirmed,
        denoise,
        intra,
    )?;
    Ok(VoiceInfo {
        name: entry.name,
        description: entry.description,
        gender: entry.gender,
        region: entry.region,
        style: entry.style,
        is_default: false,
        source: "custom".to_string(),
    })
}

/// Nhân bản một giọng từ WAV cục bộ, lưu mã hoá bằng `EncryptionEngine` tường minh.
#[allow(clippy::too_many_arguments)]
pub fn enroll_voice_from_wav_with_crypto(
    model_dir: &Path,
    custom_path: &Path,
    name: &str,
    description: &str,
    wav_bytes: &[u8],
    consent_confirmed: bool,
    denoise: bool,
    crypto: &EncryptionEngine,
) -> Result<VoiceInfo, String> {
    let intra = std::env::var("LIVA_VIENEU_THREADS")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(4);
    let entry = enroll::enroll_custom_voice_with_crypto(
        model_dir,
        custom_path,
        name,
        description,
        wav_bytes,
        consent_confirmed,
        denoise,
        intra,
        crypto,
    )?;
    Ok(VoiceInfo {
        name: entry.name,
        description: entry.description,
        gender: entry.gender,
        region: entry.region,
        style: entry.style,
        is_default: false,
        source: "custom".to_string(),
    })
}

/// Xoá một giọng tự tạo khỏi `custom_path` (giọng preset gốc luôn bất biến).
pub fn delete_custom_voice(custom_path: &Path, name: &str) -> Result<(), String> {
    enroll::delete_custom_voice_entry(custom_path, name)
}

/// Xoá một giọng tự tạo khỏi `custom_path` bằng `EncryptionEngine` tường minh.
pub fn delete_custom_voice_with_crypto(
    custom_path: &Path,
    name: &str,
    crypto: &EncryptionEngine,
) -> Result<(), String> {
    enroll::delete_custom_voice_entry_with_crypto(custom_path, name, crypto)
}

fn resolve_style_id(cfg_json: &serde_json::Value, style_str: &str) -> i64 {
    let default_style = cfg_json
        .get("default_style_token_id")
        .and_then(|v| v.as_i64())
        .unwrap_or(16);
    cfg_json
        .get("style_labels")
        .and_then(|m| m.get(style_str))
        .and_then(|v| v.as_i64())
        .unwrap_or(default_style)
}

fn select_voice(
    voices: &serde_json::Value,
    cfg_json: &serde_json::Value,
    wanted: Option<&str>,
) -> Result<SelectedVoice, String> {
    let presets = voices
        .get("presets")
        .and_then(|p| p.as_object())
        .ok_or("voices json has no 'presets' object")?;
    let default_name = default_preset(voices, presets);
    let name = match wanted {
        Some(w) if presets.contains_key(w) => w.to_string(),
        Some(w) => return Err(format!("voice '{}' not found in presets", w)),
        None if presets.contains_key(default_name) => default_name.to_string(),
        None => presets
            .keys()
            .next()
            .cloned()
            .ok_or("no preset voices available")?,
    };
    let entry = &presets[&name];

    let speaker_emb: Vec<f32> = entry
        .get("speaker_emb")
        .and_then(|v| v.as_array())
        .ok_or("preset missing 'speaker_emb'")?
        .iter()
        .map(|x| x.as_f64().unwrap_or(0.0) as f32)
        .collect();

    let ref_codes: Vec<Vec<i64>> = entry
        .get("codes")
        .and_then(|v| v.as_array())
        .map(|frames| {
            frames
                .iter()
                .filter_map(|f| f.as_array())
                .map(|f| f.iter().map(|x| x.as_i64().unwrap_or(0)).collect())
                .collect()
        })
        .unwrap_or_default();

    let style_str = entry.get("style").and_then(|v| v.as_str()).unwrap_or("");
    let style_id = resolve_style_id(cfg_json, style_str);

    Ok((name, speaker_emb, ref_codes, style_id))
}

#[cfg(test)]
mod voice_catalogue_tests {
    use super::list_voices;

    /// Thư mục tạm chứa một `voices_v3_turbo.json` tự dựng.
    ///
    /// Cố ý KHÔNG đọc `models/vieneu/` thật: trọng số bị gitignore nên trên CI
    /// không có, và một test chỉ chạy trên máy dev là test không bảo vệ được gì.
    fn dir_voi_json(ten: &str, json: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("liva_vieneu_{ten}"));
        std::fs::create_dir_all(&dir).expect("tạo thư mục tạm");
        std::fs::write(dir.join("voices_v3_turbo.json"), json).expect("ghi voices json");
        dir
    }

    #[test]
    fn liet_ke_giong_va_danh_dau_dung_giong_mac_dinh() {
        let dir = dir_voi_json(
            "liet_ke",
            r#"{
                "default_voice": "Phạm Tuyên",
                "presets": {
                    "Trúc Ly":    {"description":"Nữ · Bắc","gender":"female","region":"Bắc","style":"tu_nhien",
                                   "speaker_emb":[0.1],"codes":[[1,2]]},
                    "Phạm Tuyên": {"description":"Nam · Bắc","gender":"male","region":"Bắc","style":"tu_nhien",
                                   "speaker_emb":[0.2],"codes":[[3,4]]}
                }
            }"#,
        );

        let voices = list_voices(&dir).expect("đọc được danh mục");
        assert_eq!(voices.len(), 2);

        let mac_dinh: Vec<&str> = voices
            .iter()
            .filter(|v| v.is_default)
            .map(|v| v.name.as_str())
            .collect();
        assert_eq!(
            mac_dinh,
            vec!["Trúc Ly"],
            "đúng một giọng được đánh dấu mặc định, và là giọng của Lyra dù 'default_voice' ghi giọng khác"
        );

        let truc_ly = voices.iter().find(|v| v.name == "Trúc Ly").unwrap();
        assert_eq!(truc_ly.gender, "female");
        assert_eq!(truc_ly.region, "Bắc");
        assert_eq!(truc_ly.style, "tu_nhien");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Danh mục là thứ để HIỂN THỊ. Thiếu một trường mô tả thì bỏ trống ô đó,
    /// chứ không được làm hỏng cả danh sách khiến người dùng không chọn được gì.
    #[test]
    fn thieu_truong_mo_ta_van_liet_ke_duoc() {
        let dir = dir_voi_json(
            "thieu_truong",
            r#"{"default_voice":"A","presets":{"A":{"speaker_emb":[0.1],"codes":[[1]]}}}"#,
        );

        let voices = list_voices(&dir).expect("thiếu trường mô tả không phải lỗi");
        assert_eq!(voices.len(), 1);
        assert_eq!(voices[0].name, "A");
        assert_eq!(voices[0].description, "");
        assert!(voices[0].is_default);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn json_sai_khuon_thi_bao_loi_chu_khong_tra_danh_sach_rong() {
        let dir = dir_voi_json("sai_khuon", r#"{"khong_co_presets": true}"#);
        let loi = list_voices(&dir).expect_err("thiếu 'presets' phải là lỗi");
        assert!(
            loi.contains("presets"),
            "thông báo lỗi phải nêu tên trường thiếu, nhận được: {loi}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn thieu_file_thi_bao_loi_kem_ten_file() {
        let dir = std::env::temp_dir().join("liva_vieneu_khong_ton_tai");
        let _ = std::fs::remove_dir_all(&dir);
        let loi = list_voices(&dir).expect_err("thiếu file phải là lỗi");
        assert!(
            loi.contains("voices_v3_turbo.json"),
            "lỗi phải nêu rõ tên file cần có, nhận được: {loi}"
        );
    }
}

#[cfg(test)]
mod config_validation_tests {
    use super::{Cfg, checked_embedding_index, checked_tensor_window, speaker_anchor};
    use ndarray::{Array1, array};

    fn valid_config() -> serde_json::Value {
        serde_json::json!({
            "n_vq": 16,
            "hidden_size": 1024,
            "num_hidden_layers": 24,
            "num_key_value_heads": 8,
            "head_dim": 128,
            "local_num_attention_heads": 8,
            "audio_pad_token_id": 0,
            "text_prompt_start_token_id": 1,
            "text_prompt_end_token_id": 2,
            "speech_generation_start_token_id": 3,
            "speech_generation_end_token_id": 4,
            "audio_ref_slot_token_id": 5
        })
    }

    #[test]
    fn invalid_dimensions_return_error_instead_of_panicking() {
        let mut zero_heads = valid_config();
        zero_heads["local_num_attention_heads"] = serde_json::json!(0);
        let outcome = std::panic::catch_unwind(|| Cfg::from_json(&zero_heads));
        assert!(outcome.is_ok(), "zero attention heads must not panic");
        assert!(outcome.unwrap().is_err());

        let mut negative_dimension = valid_config();
        negative_dimension["hidden_size"] = serde_json::json!(-1);
        assert!(Cfg::from_json(&negative_dimension).is_err());

        let mut uneven_heads = valid_config();
        uneven_heads["hidden_size"] = serde_json::json!(1025);
        assert!(Cfg::from_json(&uneven_heads).is_err());

        let mut negative_token = valid_config();
        negative_token["speech_generation_start_token_id"] = serde_json::json!(-1);
        assert!(Cfg::from_json(&negative_token).is_err());
    }

    #[test]
    fn embedding_ids_outside_vocab_are_rejected() {
        assert_eq!(checked_embedding_index(0, 2, "text").unwrap(), 0);
        assert_eq!(checked_embedding_index(1, 2, "text").unwrap(), 1);
        assert!(checked_embedding_index(-1, 2, "text").is_err());
        assert!(checked_embedding_index(2, 2, "text").is_err());
        assert!(checked_embedding_index(0, 0, "text").is_err());
    }

    #[test]
    fn tensor_windows_reject_truncated_or_overflowing_outputs() {
        let values = [1.0, 2.0, 3.0, 4.0];
        assert_eq!(
            checked_tensor_window(&values, 1, 2, "hidden").unwrap(),
            &[2.0, 3.0]
        );
        assert!(checked_tensor_window(&values, 3, 2, "hidden").is_err());
        assert!(checked_tensor_window(&values, usize::MAX, 2, "hidden").is_err());
    }

    #[test]
    fn speaker_anchor_rejects_incompatible_projection_shapes() {
        let speaker = [1.0, 2.0];
        let weights = array![[1.0, 0.0], [0.0, 1.0]];
        let valid = Array1::from_vec(vec![0.0, 0.0]);
        let short = Array1::from_vec(vec![0.0]);

        let outcome = std::panic::catch_unwind(|| {
            speaker_anchor(&speaker, &weights, &short, &valid, &valid, 1e-5)
        });
        assert!(outcome.is_ok(), "mismatched projection bias must not panic");
        assert!(outcome.unwrap().is_err());
        assert!(speaker_anchor(&speaker, &weights, &valid, &short, &valid, 1e-5).is_err());
        assert!(speaker_anchor(&speaker, &weights, &valid, &valid, &short, 1e-5).is_err());
        assert!(speaker_anchor(&speaker, &weights, &valid, &valid, &valid, -1.0).is_err());
    }

    #[test]
    fn non_contiguous_array_as_slice_is_none() {
        let arr = array![1.0f32, 2.0, 3.0, 4.0];
        let slice_view = arr.slice(ndarray::s![..;2]);
        assert!(slice_view.as_slice().is_none());
        let res: Result<&[f32], String> = slice_view.as_slice().ok_or_else(|| {
            "VieNeu acoustic step: text_logits tensor is non-contiguous".to_string()
        });
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("non-contiguous"));
    }
}

#[cfg(test)]
mod pure_and_store_tests {
    use super::*;
    use ndarray::array;
    use ndarray_npy::NpzWriter;
    use serde_json::json;
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    struct TempModelDir {
        path: PathBuf,
    }

    impl TempModelDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "liva_m52_vieneu_{tag}_{}_{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn write(&self, rel: &str, bytes: &[u8]) -> PathBuf {
            let full = self.path.join(rel);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).expect("create parent dir");
            }
            std::fs::write(&full, bytes).expect("write fixture");
            full
        }
    }

    impl Drop for TempModelDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn valid_cfg_json() -> serde_json::Value {
        json!({
            "n_vq": 2,
            "hidden_size": 4,
            "num_hidden_layers": 1,
            "num_key_value_heads": 1,
            "head_dim": 4,
            "local_num_attention_heads": 2,
            "audio_pad_token_id": 99,
            "text_prompt_start_token_id": 1,
            "text_prompt_end_token_id": 2,
            "speech_generation_start_token_id": 3,
            "speech_generation_end_token_id": 4,
            "audio_ref_slot_token_id": 5,
            "default_style_token_id": 16,
            "style_labels": {
                "tu_nhien": 20,
                "vui": 21
            }
        })
    }

    fn valid_voices_json() -> serde_json::Value {
        json!({
            "default_voice": "An",
            "presets": {
                "An": {
                    "description": "Nữ miền Bắc",
                    "gender": "female",
                    "region": "Bắc",
                    "style": "tu_nhien",
                    "speaker_emb": [1.0, 2.0],
                    "codes": [[0, 1], [1, 0]]
                },
                "Bình": {
                    "description": "Nam miền Nam",
                    "gender": "male",
                    "region": "Nam",
                    "style": "vui",
                    "speaker_emb": [3.0, 1.0],
                    "codes": [[1, 1]]
                }
            }
        })
    }

    fn valid_custom_voices_json() -> serde_json::Value {
        json!({
            "version": 1,
            "voices": {
                "Giọng Riêng": {
                    "name": "Giọng Riêng",
                    "description": "Bản clone kiểm thử",
                    "gender": "female",
                    "region": "Trung",
                    "style": "vui",
                    "created_at_utc": "2026-12-06T00:00:00Z",
                    "consent_confirmed": true,
                    "denoised": false,
                    "speaker_emb": [2.0, 4.0],
                    "codes": [[0, 0]]
                }
            }
        })
    }

    /// Encode a minimal valid ONNX Identity model (`ir_version=7`, `opset=13`, `float[1] -> float[1]`)
    /// so `ort::session::Session` loads cleanly in-memory without any external ONNX weight files.
    fn minimal_identity_onnx_bytes() -> Vec<u8> {
        fn push_ld(dst: &mut Vec<u8>, tag: u8, payload: &[u8]) {
            dst.push(tag);
            let mut n = payload.len();
            loop {
                let mut byte = (n & 0x7f) as u8;
                n >>= 7;
                if n != 0 {
                    byte |= 0x80;
                }
                dst.push(byte);
                if n == 0 {
                    break;
                }
            }
            dst.extend_from_slice(payload);
        }

        fn value_info(name: &str) -> Vec<u8> {
            // Dimension { dim_value = 1 }
            let dim = vec![0x08, 0x01];
            // TensorShapeProto { dim: [dim] }
            let mut shape = Vec::new();
            push_ld(&mut shape, 0x0a, &dim);
            // TypeProto::Tensor { elem_type = 1 (FLOAT), shape }
            let mut tensor_t = vec![0x08, 0x01];
            push_ld(&mut tensor_t, 0x12, &shape);
            // TypeProto { tensor_type }
            let mut type_proto = Vec::new();
            push_ld(&mut type_proto, 0x0a, &tensor_t);
            // ValueInfoProto { name, type }
            let mut vi = Vec::new();
            push_ld(&mut vi, 0x0a, name.as_bytes());
            push_ld(&mut vi, 0x12, &type_proto);
            vi
        }

        // NodeProto { input: ["x"], output: ["y"], op_type: "Identity" }
        let mut node = Vec::new();
        push_ld(&mut node, 0x0a, b"x");
        push_ld(&mut node, 0x12, b"y");
        push_ld(&mut node, 0x22, b"Identity");

        let inp = value_info("x");
        let out = value_info("y");

        // GraphProto { node: [node], name: "id", input: [inp], output: [out] }
        let mut graph = Vec::new();
        push_ld(&mut graph, 0x0a, &node);
        push_ld(&mut graph, 0x12, b"id");
        push_ld(&mut graph, 0x5a, &inp);
        push_ld(&mut graph, 0x62, &out);

        // OperatorSetIdProto { version: 13 }
        let opset = vec![0x10, 0x0d];

        // ModelProto { ir_version: 7, graph, opset_import: [opset] }
        let mut model = vec![0x08, 0x07];
        push_ld(&mut model, 0x3a, &graph);
        push_ld(&mut model, 0x42, &opset);
        model
    }

    fn minimal_seap_dict_bytes() -> Vec<u8> {
        let mut buf = vec![0u8; 32];
        buf[0..4].copy_from_slice(b"SEAP");
        // string_offsets_pos=32, merged_pos=32, common_pos=32, all counts=0
        buf[20..24].copy_from_slice(&32u32.to_le_bytes());
        buf[24..28].copy_from_slice(&32u32.to_le_bytes());
        buf[28..32].copy_from_slice(&32u32.to_le_bytes());
        buf
    }

    fn minimal_tokenizer_json() -> String {
        json!({
            "version": "1.0",
            "truncation": null,
            "padding": null,
            "added_tokens": [],
            "normalizer": null,
            "pre_tokenizer": null,
            "post_processor": null,
            "decoder": null,
            "model": {
                "type": "WordLevel",
                "vocab": { "<unk>": 0, "a": 1 },
                "unk_token": "<unk>"
            }
        })
        .to_string()
    }

    fn write_synthetic_heads_npz(path: &Path, omit_key: Option<&str>) {
        let file = std::fs::File::create(path).expect("create synthetic heads npz");
        let mut npz = NpzWriter::new(file);
        let text_emb = Array2::from_shape_vec((6, 4), (0..24).map(|i| i as f32 * 0.25).collect())
            .expect("text_emb");
        let audio_emb =
            Array3::from_shape_vec((2, 3, 4), (0..24).map(|i| (i as f32 + 1.0) * 0.1).collect())
                .expect("audio_emb");
        let xvec_w =
            Array2::from_shape_vec((4, 2), vec![1.0_f32, 0.0, 0.0, 1.0, 1.0, 1.0, -1.0, 2.0])
                .expect("xvec_w");
        let xvec_b = Array1::from_vec(vec![0.1_f32, 0.2, 0.3, 0.4]);
        let xvec_ln_w = Array1::from_vec(vec![1.0_f32, 1.0, 1.0, 1.0]);
        let xvec_ln_b = Array1::from_vec(vec![0.0_f32, 0.0, 0.0, 0.0]);
        let xvec_ln_eps = Array0::from_elem((), 1e-5f32);

        if omit_key != Some("text_emb") {
            npz.add_array("text_emb.npy", &text_emb)
                .expect("add text_emb");
        }
        if omit_key != Some("audio_emb") {
            npz.add_array("audio_emb.npy", &audio_emb)
                .expect("add audio_emb");
        }
        if omit_key != Some("xvec_w") {
            npz.add_array("xvec_w.npy", &xvec_w).expect("add xvec_w");
        }
        if omit_key != Some("xvec_b") {
            npz.add_array("xvec_b.npy", &xvec_b).expect("add xvec_b");
        }
        if omit_key != Some("xvec_ln_w") {
            npz.add_array("xvec_ln_w.npy", &xvec_ln_w)
                .expect("add xvec_ln_w");
        }
        if omit_key != Some("xvec_ln_b") {
            npz.add_array("xvec_ln_b.npy", &xvec_ln_b)
                .expect("add xvec_ln_b");
        }
        if omit_key != Some("xvec_ln_eps") {
            npz.add_array("xvec_ln_eps.npy", &xvec_ln_eps)
                .expect("add xvec_ln_eps");
        }
        npz.finish().expect("finish synthetic heads npz");
    }

    fn populate_synthetic_model_dir(dir: &TempModelDir) {
        dir.write(
            "config.json",
            serde_json::to_string(&valid_cfg_json()).unwrap().as_bytes(),
        );
        dir.write(
            "voices_v3_turbo.json",
            serde_json::to_string(&valid_voices_json())
                .unwrap()
                .as_bytes(),
        );
        write_synthetic_heads_npz(&dir.path().join("vieneu_v3_heads.npz"), None);
        dir.write("tokenizer.json", minimal_tokenizer_json().as_bytes());
        dir.write("sea_g2p.bin", &minimal_seap_dict_bytes());
        let onnx = minimal_identity_onnx_bytes();
        for name in [
            "vieneu_prefill.onnx",
            "vieneu_decode_step.onnx",
            "vieneu_acoustic_cached.onnx",
            "moss_audio_tokenizer_decode_full.onnx",
        ] {
            dir.write(name, &onnx);
        }
    }

    /// Biên thật đo từ giọng Trúc Ly, seed 42, câu "Được rồi bạn nhé.": đọc xong
    /// ở khung 16 với biên -0,4, luật cũ bỏ lỡ và nói thừa tới khung 38.
    #[test]
    fn dung_khi_token_ket_thuc_hut_sat_nut() {
        let bien = [
            -12.3, -12.8, -13.6, -11.4, -13.6, -12.4, -11.2, -10.9, -10.6, -10.7, -10.6, -11.1,
            -9.5, -8.5, -3.6, -0.4, -4.6, -3.1, -3.2, -3.2, -2.1, -5.3,
        ];
        let min = FrameBudget::for_text("Được rồi bạn nhé.").min;
        let dung = (1..=bien.len()).find(|&n| should_stop(bien[n - 1], n, min));
        assert_eq!(dung, Some(16));
    }

    #[test]
    fn khong_dung_som_giua_cau() {
        assert!(!should_stop(-0.4, 3, 8), "chưa đủ độ dài tối thiểu");
        assert!(
            !should_stop(-6.0, 20, 8),
            "giữa câu, token kết thúc còn hụt xa"
        );
        assert!(
            should_stop(0.1, 1, 8),
            "đứng hạng nhất thì luôn dừng như cũ"
        );
    }

    #[test]
    fn bien_ket_thuc_tinh_tren_token_con_lai() {
        assert_eq!(eos_margin(&[1.0, 5.0, 3.0], 1), 2.0);
        assert_eq!(eos_margin(&[1.0, 5.0, 3.0], 2), -2.0);
        assert_eq!(eos_margin(&[1.0], 9), f32::NEG_INFINITY);
    }

    #[test]
    fn dem_am_tiet_va_tran_do_dai() {
        assert_eq!(syllable_count("Chiều nay trời quang, được nghỉ."), 6);
        assert_eq!(syllable_count("mình là Lyra ."), 4);
        assert_eq!(
            FrameBudget::for_text("Vâng ạ."),
            FrameBudget {
                min: 4,
                overrun: Some(14)
            }
        );
        // Câu dài không bao giờ bị sinh lại.
        assert_eq!(
            FrameBudget::for_text("một hai ba bốn năm sáu bảy tám chín").overrun,
            None
        );
    }

    #[test]
    fn cfg_from_json_hop_le_va_tu_choi_thieu_hoac_sai_kieu_tung_truong() {
        let base = valid_cfg_json();
        let cfg = Cfg::from_json(&base).expect("valid config must parse");
        assert_eq!(cfg.n_vq, 2);
        assert_eq!(cfg.hidden, 4);
        assert_eq!(cfg.n_layers, 1);
        assert_eq!(cfg.kv_heads, 1);
        assert_eq!(cfg.head_dim, 4);
        assert_eq!(cfg.loc_heads, 2);
        assert_eq!(cfg.loc_head_dim, 2);
        assert_eq!(cfg.audio_pad, 99);
        assert_eq!(cfg.tps, 1);
        assert_eq!(cfg.tpe, 2);
        assert_eq!(cfg.sgs, 3);
        assert_eq!(cfg.eos_speech, 4);
        assert_eq!(cfg.ref_slot, 5);

        // Missing or wrong-type field must error cleanly with field name.
        for field in [
            "n_vq",
            "hidden_size",
            "num_hidden_layers",
            "num_key_value_heads",
            "head_dim",
            "local_num_attention_heads",
            "audio_pad_token_id",
            "text_prompt_start_token_id",
            "text_prompt_end_token_id",
            "speech_generation_start_token_id",
            "speech_generation_end_token_id",
            "audio_ref_slot_token_id",
        ] {
            let mut missing = base.clone();
            missing.as_object_mut().unwrap().remove(field);
            let Err(err) = Cfg::from_json(&missing) else {
                panic!("missing field '{field}' must error");
            };
            assert!(err.contains(field), "error must mention '{field}': {err}");

            let mut wrong_type = base.clone();
            wrong_type[field] = json!("not_an_integer");
            let Err(err_t) = Cfg::from_json(&wrong_type) else {
                panic!("string field '{field}' must error");
            };
            assert!(
                err_t.contains(field),
                "type error must mention '{field}': {err_t}"
            );
        }

        // Zero positive-dimension fields must error.
        for pos_field in [
            "n_vq",
            "hidden_size",
            "num_hidden_layers",
            "num_key_value_heads",
            "head_dim",
            "local_num_attention_heads",
        ] {
            let mut zeroed = base.clone();
            zeroed[pos_field] = json!(0);
            let Err(err) = Cfg::from_json(&zeroed) else {
                panic!("zero dim '{pos_field}' must error");
            };
            assert!(err.contains("positive"), "got: {err}");
        }

        // hidden_size not divisible by local_num_attention_heads must error.
        let mut indivisible = base.clone();
        indivisible["hidden_size"] = json!(5);
        indivisible["local_num_attention_heads"] = json!(2);
        let Err(err_div) = Cfg::from_json(&indivisible) else {
            panic!("indivisible hidden_size must error");
        };
        assert!(err_div.contains("divisible"), "got: {err_div}");

        // Negative token id must error.
        let mut neg_tok = base;
        neg_tok["audio_pad_token_id"] = json!(-1);
        let Err(err_neg) = Cfg::from_json(&neg_tok) else {
            panic!("negative token id must error");
        };
        assert!(err_neg.contains("negative"), "got: {err_neg}");
    }

    #[test]
    fn checked_embedding_index_va_tensor_window_day_du_bien() {
        assert_eq!(checked_embedding_index(0, 1, "code").unwrap(), 0);
        assert_eq!(checked_embedding_index(9, 10, "code").unwrap(), 9);
        assert!(checked_embedding_index(i64::MIN, 10, "code").is_err());
        assert!(checked_embedding_index(-1, 10, "code").is_err());
        assert!(checked_embedding_index(10, 10, "code").is_err());
        assert!(checked_embedding_index(i64::MAX, 10, "code").is_err());

        let buf = [10.0f32, 20.0, 30.0, 40.0];
        assert_eq!(
            checked_tensor_window(&buf, 0, 0, "w").unwrap(),
            &[] as &[f32]
        );
        assert_eq!(
            checked_tensor_window(&buf, 4, 0, "w").unwrap(),
            &[] as &[f32]
        );
        assert_eq!(checked_tensor_window(&buf, 0, 4, "w").unwrap(), &buf);
        assert!(checked_tensor_window(&buf, 4, 1, "w").is_err());
        assert!(checked_tensor_window(&buf, usize::MAX - 1, 5, "w").is_err());
    }

    #[test]
    fn argmax_va_softmax_xu_ly_nan_so_lon_va_bien_rong() {
        // argmax
        assert_eq!(argmax(&[]), 0);
        assert_eq!(argmax(&[-5.0]), 0);
        assert_eq!(argmax(&[-10.0, -2.0, -2.0, -5.0]), 1); // first tie wins
        assert_eq!(argmax(&[f32::NAN, 1.5, f32::NAN, 1.0]), 1);
        assert_eq!(argmax(&[f32::NAN, f32::NAN]), 0);
        assert_eq!(argmax(&[1.0, f32::INFINITY, 2.0]), 1);

        // softmax empty & uniform
        assert!(softmax(&[]).is_empty());
        let uni = softmax(&[3.0, 3.0, 3.0, 3.0]);
        assert_eq!(uni.len(), 4);
        for p in &uni {
            assert!((*p - 0.25).abs() < 1e-6, "expected 0.25, got {p}");
        }

        // softmax numerical stability for large positive/negative logits
        let shifted = softmax(&[1000.0, 1001.0, 999.0]);
        let sum: f32 = shifted.iter().sum();
        assert!((sum - 1.0).abs() < 1e-5, "sum={sum}");
        assert!(shifted.iter().all(|x| x.is_finite() && *x > 0.0));
        assert!(shifted[1] > shifted[0] && shifted[0] > shifted[2]);

        // softmax with all -inf: sum == 0.0 -> does not produce NaN
        let neg_inf = softmax(&[f32::NEG_INFINITY, f32::NEG_INFINITY]);
        assert_eq!(neg_inf.len(), 2);

        // softmax with NaN input: f32::max ignores NaN when non-NaN present
        let with_nan = softmax(&[0.0, f32::NAN, 1.0]);
        assert_eq!(with_nan.len(), 3);
        assert!(with_nan[1].is_nan());
    }

    #[test]
    fn ten_lyra_giu_am_r_con_chu_thuong_thi_khong_doi() {
        let name = crate::tts::normalizer::normalize("Mình là Lyra.", "vi");
        assert!(name.contains(LYRA_SPOKEN), "{name}");
        let spoken = with_lyra_name(&name, format!("lˌaː2 {LYRA_DICTIONARY_PHONEMES}."));
        assert_eq!(
            spoken,
            (format!("lˌaː2 {LYRA_PHONEMES}."), LYRA_TEMPERATURE)
        );

        let plain = with_lyra_name("giống mới lai ra", LYRA_DICTIONARY_PHONEMES.to_string());
        assert_eq!(plain, (LYRA_DICTIONARY_PHONEMES.to_string(), TEMPERATURE));
    }

    #[test]
    fn dau_cau_boc_it_ngau_nhien_hon_than_cau() {
        // Hai mã gần ngang nhau: đầu câu phải gần như luôn chọn mã đứng đầu.
        let miss = |frame: usize| {
            (0..400)
                .filter(|&seed| {
                    let mut rng = StdRng::seed_from_u64(seed);
                    let temperature = frame_temperature(frame, TEMPERATURE);
                    sample(&mut [2.0, 1.0], &HashSet::new(), temperature, &mut rng) != 0
                })
                .count()
        };
        assert!(miss(0) < 25, "khung đầu lệch {} lần", miss(0));
        assert!(
            miss(START_FRAMES) > 60,
            "thân câu lệch {} lần",
            miss(START_FRAMES)
        );
    }

    #[test]
    fn sample_tat_dinh_theo_seed_ap_repetition_penalty_top_k_top_p_va_nan() {
        // 1. Deterministic given same seed (including top-k > 25 & top-p truncation).
        let base_logits: Vec<f32> = (0..40).map(|i| (i as f32) * 0.15 - 2.0).collect();
        let prev = HashSet::from([39i64, 38i64, 0i64, 999i64]);

        let mut l1 = base_logits.clone();
        let mut rng1 = StdRng::seed_from_u64(42);
        let s1 = sample(&mut l1, &prev, TEMPERATURE, &mut rng1);

        let mut l2 = base_logits.clone();
        let mut rng2 = StdRng::seed_from_u64(42);
        let s2 = sample(&mut l2, &prev, TEMPERATURE, &mut rng2);

        assert_eq!(s1, s2, "same seed and logits must sample identically");
        assert!((0..40).contains(&s1), "sampled index out of bounds: {s1}");

        // Verify repetition penalty direction: positive logit shrinks (/ REP_PEN), negative grows more negative (* REP_PEN).
        let mut rep_logits = vec![2.4f32, -2.0f32];
        let rep_prev = HashSet::from([0i64, 1i64]);
        let mut rng_rep = StdRng::seed_from_u64(7);
        let _ = sample(&mut rep_logits, &rep_prev, TEMPERATURE, &mut rng_rep);
        // After rep_pen (1.2) and / temperature (0.8):
        // 2.4 / 1.2 / 0.8 = 2.5; -2.0 * 1.2 / 0.8 = -3.0 (or -inf if pruned by top-p).
        assert!((rep_logits[0] - 2.5).abs() < 1e-4, "got {}", rep_logits[0]);
        assert!(
            (rep_logits[1] - (-3.0)).abs() < 1e-4 || rep_logits[1] == f32::NEG_INFINITY,
            "got {}",
            rep_logits[1]
        );

        // 2. Dominant peak always wins regardless of seed.
        for seed in 0..10u64 {
            let mut peaked = vec![-100.0f32; 32];
            peaked[17] = 50.0;
            let mut rng = StdRng::seed_from_u64(seed);
            assert_eq!(
                sample(&mut peaked, &HashSet::new(), TEMPERATURE, &mut rng),
                17
            );
        }

        // 3. NaN logits never panic and return a valid in-range index.
        let mut nan_logits = vec![f32::NAN, 1.0, f32::NAN, 2.0];
        let mut rng_nan = StdRng::seed_from_u64(123);
        let out_nan = sample(&mut nan_logits, &HashSet::new(), TEMPERATURE, &mut rng_nan);
        assert!((0..4).contains(&out_nan), "out_nan={out_nan}");

        // 4. All-NaN logits hit fallback `(probs.len() - 1) as i64` without panicking.
        let mut all_nan = vec![f32::NAN; 3];
        let mut rng_all_nan = StdRng::seed_from_u64(99);
        assert_eq!(
            sample(&mut all_nan, &HashSet::new(), TEMPERATURE, &mut rng_all_nan),
            2
        );
    }

    #[test]
    fn speaker_anchor_tinh_toan_chinh_xac_va_tu_choi_dau_vao_sai() {
        // Exact analytical check: x=[1, 3], W=[[1,0],[0,1]], b=[0,0] -> v=[1,3], mean=2, var=1,
        // std=sqrt(1+1e-5), norm=[-1/std, +1/std], scaled by ln_w=[2, 2] + ln_b=[0.5, -0.5].
        let x = [1.0f32, 3.0];
        let w = array![[1.0f32, 0.0], [0.0, 1.0]];
        let b = array![0.0f32, 0.0];
        let ln_w = array![2.0f32, 2.0];
        let ln_b = array![0.5f32, -0.5];
        let eps = 1e-5f32;
        let out = speaker_anchor(&x, &w, &b, &ln_w, &ln_b, eps).expect("valid anchor");
        let inv_std = 1.0 / (1.0f32 + eps).sqrt();
        assert!((out[0] - (-inv_std * 2.0 + 0.5)).abs() < 1e-5);
        assert!((out[1] - (inv_std * 2.0 - 0.5)).abs() < 1e-5);

        // Reject empty, non-finite, all-zero speaker_emb.
        assert!(speaker_anchor(&[], &w, &b, &ln_w, &ln_b, eps).is_err());
        assert!(speaker_anchor(&[1.0, f32::NAN], &w, &b, &ln_w, &ln_b, eps).is_err());
        assert!(speaker_anchor(&[0.0, 0.0], &w, &b, &ln_w, &ln_b, eps).is_err());

        // Reject mismatched xvec_w cols, zero output dim, non-finite weights, zero/NaN eps.
        assert!(speaker_anchor(&[1.0, 2.0, 3.0], &w, &b, &ln_w, &ln_b, eps).is_err());
        let empty_w = Array2::<f32>::zeros((0, 2));
        let empty_v = Array1::<f32>::zeros(0);
        assert!(speaker_anchor(&x, &empty_w, &empty_v, &empty_v, &empty_v, eps).is_err());
        let nan_w = array![[f32::INFINITY, 0.0], [0.0, 1.0]];
        assert!(speaker_anchor(&x, &nan_w, &b, &ln_w, &ln_b, eps).is_err());
        assert!(speaker_anchor(&x, &w, &b, &ln_w, &ln_b, 0.0).is_err());
        assert!(speaker_anchor(&x, &w, &b, &ln_w, &ln_b, f32::NAN).is_err());
    }

    #[test]
    fn resolve_style_id_va_select_voice_bao_phu_nhanh_mac_dinh_va_loi() {
        let cfg = valid_cfg_json();
        assert_eq!(resolve_style_id(&cfg, "tu_nhien"), 20);
        assert_eq!(resolve_style_id(&cfg, "vui"), 21);
        assert_eq!(resolve_style_id(&cfg, "khong_co"), 16);
        assert_eq!(resolve_style_id(&json!({}), "khong_co"), 16);

        let voices = valid_voices_json();
        // Explicit wanted preset.
        let (name, emb, codes, sid) = select_voice(&voices, &cfg, Some("Bình")).unwrap();
        assert_eq!(name, "Bình");
        assert_eq!(emb, vec![3.0, 1.0]);
        assert_eq!(codes, vec![vec![1, 1]]);
        assert_eq!(sid, 21);

        // None picks default_voice.
        let (def_name, _, _, def_sid) = select_voice(&voices, &cfg, None).unwrap();
        assert_eq!(def_name, "An");
        assert_eq!(def_sid, 20);

        // Bộ model có giọng của Lyra thì `None` chọn giọng đó, không phải default_voice.
        let mut co_truc_ly = voices.clone();
        co_truc_ly["presets"]["Trúc Ly"] = json!({ "speaker_emb": [1.0, 2.0] });
        assert_eq!(select_voice(&co_truc_ly, &cfg, None).unwrap().0, "Trúc Ly");

        // Unknown wanted preset fails cleanly.
        assert!(select_voice(&voices, &cfg, Some("KhongTonTai")).is_err());

        // Missing default_voice falls back to first preset key.
        let no_default = json!({
            "presets": {
                "Duy Nhất": { "speaker_emb": [1.0, 2.0] }
            }
        });
        let (fb_name, _, fb_codes, fb_sid) = select_voice(&no_default, &cfg, None).unwrap();
        assert_eq!(fb_name, "Duy Nhất");
        assert!(fb_codes.is_empty());
        assert_eq!(fb_sid, 16);

        // Missing presets object, empty presets, missing speaker_emb all return Err.
        assert!(select_voice(&json!({}), &cfg, None).is_err());
        assert!(select_voice(&json!({"presets": {}}), &cfg, None).is_err());
        assert!(
            select_voice(
                &json!({"presets": {"Thiếu": {"style": "vui"}}}),
                &cfg,
                Some("Thiếu")
            )
            .is_err()
        );
    }

    #[test]
    fn list_voices_with_custom_va_delete_custom_voice_gop_chinh_xac() {
        let dir = TempModelDir::new("list_custom");
        let custom_path = dir.path().join("custom_voices.json");
        let crypto = crate::crypto::EncryptionEngine::new("k135-unit-test-key-list-custom");

        // 1. Empty model dir + missing custom file -> empty list without error.
        let empty = list_voices_with_custom_and_crypto(dir.path(), &custom_path, &crypto)
            .expect("empty dir + missing custom file must return empty vec");
        assert!(empty.is_empty());

        // 2. Presets + custom voices (legacy plaintext v1) merged cleanly, preserving source and is_default.
        dir.write(
            "voices_v3_turbo.json",
            serde_json::to_string(&valid_voices_json())
                .unwrap()
                .as_bytes(),
        );
        dir.write(
            "custom_voices.json",
            serde_json::to_string(&valid_custom_voices_json())
                .unwrap()
                .as_bytes(),
        );

        let merged = list_voices_with_custom_and_crypto(dir.path(), &custom_path, &crypto)
            .expect("merge presets + custom voices");
        assert_eq!(merged.len(), 3);
        let an = merged.iter().find(|v| v.name == "An").expect("preset An");
        assert_eq!(an.source, "preset");
        assert!(an.is_default);
        let binh = merged
            .iter()
            .find(|v| v.name == "Bình")
            .expect("preset Bình");
        assert_eq!(binh.source, "preset");
        assert!(!binh.is_default);
        let custom = merged
            .iter()
            .find(|v| v.name == "Giọng Riêng")
            .expect("custom voice");
        assert_eq!(custom.source, "custom");
        assert!(!custom.is_default);
        assert_eq!(custom.region, "Trung");

        // 3. Delete custom voice succeeds (and upgrades file on disk to AES-256-GCM); deleting nonexistent fails cleanly.
        delete_custom_voice_with_crypto(&custom_path, "Giọng Riêng", &crypto)
            .expect("delete existing custom voice");
        assert!(
            enroll::is_custom_voices_file_encrypted(&custom_path).unwrap(),
            "sau khi ghi đè tệp giọng tuỳ chỉnh phải ở dạng mã hoá v2"
        );
        assert!(delete_custom_voice_with_crypto(&custom_path, "Giọng Riêng", &crypto).is_err());
        let after_del =
            list_voices_with_custom_and_crypto(dir.path(), &custom_path, &crypto).unwrap();
        assert_eq!(after_del.len(), 2);
        assert!(after_del.iter().all(|v| v.source == "preset"));

        // 4. Corrupt custom JSON surfaces clean Err.
        dir.write("custom_voices.json", b"{corrupt custom json");
        assert!(list_voices_with_custom_and_crypto(dir.path(), &custom_path, &crypto).is_err());
    }

    #[test]
    fn vieneu_voice_load_switch_embed_rows_va_check_idle_unload_khong_can_trong_so_that() {
        let dir = TempModelDir::new("lifecycle");
        populate_synthetic_model_dir(&dir);
        let crypto = crate::crypto::EncryptionEngine::new("k135-unit-test-key-lifecycle");
        let custom_path = dir.write(
            "custom_voices.json",
            serde_json::to_string(&valid_custom_voices_json())
                .unwrap()
                .as_bytes(),
        );

        // 1. Load default preset voice with synthetic tiny fixtures.
        let mut engine = VieNeuVoice::load(dir.path(), None).expect("synthetic load must succeed");
        assert_eq!(engine.voice_name(), "An");
        assert_eq!(engine.sample_rate(), 48_000);
        assert!(engine.is_loaded());

        // 2. check_idle_unload: not expired -> false (stays loaded); expired -> true + unloaded;
        //    calling again when already unloaded -> false.
        assert!(!engine.check_idle_unload(Duration::from_secs(3600)));
        assert!(engine.is_loaded());
        engine.last_active = Instant::now() - Duration::from_secs(60);
        assert!(engine.check_idle_unload(Duration::from_secs(10)));
        assert!(!engine.is_loaded());
        assert!(!engine.check_idle_unload(Duration::from_secs(0)));
        // Idempotent unload_sessions when already unloaded.
        engine.unload_sessions();
        assert!(!engine.is_loaded());

        // 3. ensure_sessions lazily reloads all 4 ONNX sessions.
        engine.ensure_sessions().expect("lazy reload must succeed");
        assert!(engine.is_loaded());
        // Already loaded -> ensure_sessions is a fast Ok no-op.
        engine
            .ensure_sessions()
            .expect("ensure_sessions when loaded");

        // 4. set_voice (preset) + error atomicity (unknown voice preserves current voice).
        engine.set_voice("Bình").expect("switch to preset Bình");
        assert_eq!(engine.voice_name(), "Bình");
        assert_eq!(engine.style_id, 21);
        assert!(engine.set_voice("GiọngKhôngCó").is_err());
        assert_eq!(engine.voice_name(), "Bình");

        // 5. set_voice_from_custom_store_with_crypto (preset hit, custom hit, unknown miss).
        engine
            .set_voice_from_custom_store_with_crypto("An", &custom_path, &crypto)
            .expect("preset hit via custom store");
        assert_eq!(engine.voice_name(), "An");
        engine
            .set_voice_from_custom_store_with_crypto("Giọng Riêng", &custom_path, &crypto)
            .expect("custom voice hit");
        assert_eq!(engine.voice_name(), "Giọng Riêng");
        assert_eq!(engine.style_id, 21);
        assert!(
            engine
                .set_voice_from_custom_store_with_crypto("BiếnMất", &custom_path, &crypto)
                .is_err()
        );
        assert_eq!(engine.voice_name(), "Giọng Riêng");

        // 6. reset_to_default_preset_voice restores "An".
        let restored = engine
            .reset_to_default_preset_voice()
            .expect("reset to default preset");
        assert_eq!(restored, "An");
        assert_eq!(engine.voice_name(), "An");

        // 7. load_with_custom_and_crypto directly selecting a custom voice.
        let custom_engine = VieNeuVoice::load_with_custom_and_crypto(
            dir.path(),
            &custom_path,
            Some("Giọng Riêng"),
            &crypto,
        )
        .expect("load_with_custom_and_crypto must pick custom voice");
        assert_eq!(custom_engine.voice_name(), "Giọng Riêng");

        // 8. embed_rows numerical check (text_emb + non-pad audio_emb + anchor) & error guards.
        let rows = vec![vec![1, 99, 2], vec![2, 0, 1]];
        let emb = engine.embed_rows(&rows).expect("valid embed_rows");
        assert_eq!(emb.len(), 2 * engine.cfg.hidden);
        for j in 0..engine.cfg.hidden {
            // Row 0: text_emb[1, j] + audio_emb[1, 2, j] + anchor[j] (ch=0 is audio_pad=99 -> skipped)
            let expected0 =
                engine.text_emb[[1, j]] + engine.audio_emb[[1, 2, j]] + engine.anchor[j];
            assert!((emb[j] - expected0).abs() < 1e-5);
            // Row 1: text_emb[2, j] + audio_emb[0, 0, j] + audio_emb[1, 1, j] + anchor[j]
            let expected1 = engine.text_emb[[2, j]]
                + engine.audio_emb[[0, 0, j]]
                + engine.audio_emb[[1, 1, j]]
                + engine.anchor[j];
            assert!((emb[engine.cfg.hidden + j] - expected1).abs() < 1e-5);
        }
        // Wrong column count, out-of-bounds text id, out-of-bounds audio code.
        assert!(engine.embed_rows(&[vec![1, 0]]).is_err());
        assert!(engine.embed_rows(&[vec![99, 99, 99]]).is_err());
        assert!(engine.embed_rows(&[vec![0, 50, 99]]).is_err());
        // Mismatched anchor / text_emb / audio_emb shapes.
        let saved_anchor = engine.anchor.clone();
        engine.anchor = Array1::zeros(1);
        assert!(engine.embed_rows(&rows).is_err());
        engine.anchor = saved_anchor;

        // 8b. sample_codebook (pure ndarray + sample) and empty-phoneme / unloaded decode guards.
        let mut seen = HashSet::new();
        let sampled_code =
            engine.sample_codebook(0, &[1.0_f32, 0.5, 0.25, 0.1], &mut seen, TEMPERATURE);
        assert!((0..3).contains(&sampled_code));
        assert!(seen.contains(&sampled_code));

        let empty_syn = engine
            .synthesize("   ")
            .expect_err("whitespace-only text yields no phonemes");
        assert!(empty_syn.contains("no phonemes"), "got: {empty_syn}");

        // 9. Missing ONNX weight during ensure_sessions & unloaded decode_codes fail cleanly.
        engine.unload_sessions();
        let decode_unloaded = engine
            .decode_codes(&[vec![0, 1]])
            .expect_err("unloaded codec must fail");
        assert!(
            decode_unloaded.contains("codec session not initialized"),
            "got: {decode_unloaded}"
        );
        std::fs::remove_file(dir.path().join("vieneu_prefill.onnx")).unwrap();
        let reload_err = engine
            .ensure_sessions()
            .expect_err("missing onnx must fail");
        assert!(
            reload_err.contains("vieneu_prefill.onnx"),
            "got: {reload_err}"
        );
    }

    #[test]
    fn vieneu_load_bao_loi_sach_khi_thieu_hoac_hong_tep_cau_hinh_va_npz() {
        let empty = TempModelDir::new("load_empty");
        assert!(VieNeuVoice::load(empty.path(), None).is_err());

        let bad_cfg = TempModelDir::new("load_bad_cfg");
        bad_cfg.write("config.json", b"{not json");
        assert!(VieNeuVoice::load(bad_cfg.path(), None).is_err());

        // Missing array inside heads npz.
        let bad_npz = TempModelDir::new("load_bad_npz");
        bad_npz.write(
            "config.json",
            serde_json::to_string(&valid_cfg_json()).unwrap().as_bytes(),
        );
        write_synthetic_heads_npz(&bad_npz.path().join("vieneu_v3_heads.npz"), Some("xvec_w"));
        let Err(err) = VieNeuVoice::load(bad_npz.path(), None) else {
            panic!("missing xvec_w must fail");
        };
        assert!(err.contains("xvec_w"), "got: {err}");

        // Unknown voice in both preset and custom store.
        let dir = TempModelDir::new("load_unknown_voice");
        populate_synthetic_model_dir(&dir);
        let crypto = crate::crypto::EncryptionEngine::new("k135-unit-test-key-unknown-voice");
        let custom_path = dir.write(
            "custom_voices.json",
            serde_json::to_string(&valid_custom_voices_json())
                .unwrap()
                .as_bytes(),
        );
        assert!(VieNeuVoice::load(dir.path(), Some("KhongCo")).is_err());
        assert!(
            VieNeuVoice::load_with_custom_and_crypto(
                dir.path(),
                &custom_path,
                Some("KhongCo"),
                &crypto
            )
            .is_err()
        );

        // enroll_voice_from_wav_with_crypto rejects missing consent cleanly without ONNX models.
        let Err(enroll_err) = enroll_voice_from_wav_with_crypto(
            dir.path(),
            &custom_path,
            "Test",
            "desc",
            b"RIFF",
            false,
            false,
            &crypto,
        ) else {
            panic!("missing consent must error");
        };
        assert!(!enroll_err.is_empty());
    }
}
