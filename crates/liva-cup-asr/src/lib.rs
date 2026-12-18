//! Sidecar nhận lệnh tiếng Việt ngoại tuyến cho Cốc (N44, KA71).
//!
//! Hợp đồng với `liva-cup-bridge` (`crates/liva-cup-bridge/src/offline_mode.rs`), không phụ thuộc engine:
//! - **Vào (stdin):** PCM16 little-endian, 16 kHz, mono, luồng byte liên tục.
//! - **Ra (stdout):** mỗi câu một dòng JSON `{"text","confidence","decode_ms"}`, tối đa 4 KiB kể cả `\n`.
//! - **Đóng stdin:** chốt câu cuối (nếu có), ghi ra rồi thoát mã 0.
//!
//! Bất biến an ninh và riêng tư:
//! - `#![forbid(unsafe_code)]`: mọi `unsafe` nằm trong crate binding `liva-vosk-ffi`.
//! - Không mở cổng mạng, không ghi âm thanh ra đĩa, không log nội dung câu nói (stderr chỉ có lỗi).
//! - Engine hiện tại: Vosk chế độ ngữ pháp, model `vosk-model-small-vn-0.4` (`QD-UU-TIEN-COC-3D-1812` mục 4).
//!   Đổi engine (ví dụ sherpa-onnx) chỉ cần một kiểu mới hiện thực [`AsrEngine`].
#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Tần số lấy mẫu của hợp đồng.
pub const SAMPLE_RATE_HZ: u32 = 16_000;

/// Độ dài tối đa một dòng stdout kể cả `\n` (khớp `MAX_SIDECAR_LINE_BYTES` của cầu nối).
pub const MAX_LINE_BYTES: usize = 4096;

/// Số mẫu mỗi lần đọc stdin (0,25 s ở 16 kHz, như K105 đưa khúc 0,25 s).
pub const READ_CHUNK_SAMPLES: usize = 4000;

/// Ngữ pháp Vosk tiếng Việt: 1 511 câu lệnh + `"[unk]"`.
///
/// Chép nguyên `ngu_phap.json` do `sinh_ngu_phap.py` (K105/K106, SHA-256 script
/// `15abf3c4…f265`) sinh ra; cùng bộ câu với `crates/liva-cup-bridge/tests/data/vosk_ngu_phap_mong_doi.jsonl`.
/// Test `ngu_phap.rs` kiểm hai tệp khớp nhau và mỗi câu ra đúng lệnh của `parse_offline_command`.
pub const GRAMMAR_VI_JSON: &str = include_str!("../data/ngu_phap_vi.json");

/// Một câu engine nhận ra.
#[derive(Debug, Clone, PartialEq)]
pub struct Utterance {
    pub text: String,
    pub confidence: f32,
}

/// Engine nhận dạng theo luồng. Hợp đồng stdin/stdout không phụ thuộc engine cụ thể.
pub trait AsrEngine {
    type Error: std::error::Error + Send + Sync + 'static;

    /// Đưa một khúc PCM16; trả `Some` khi engine chốt xong một câu.
    fn accept(&mut self, pcm: &[i16]) -> Result<Option<Utterance>, Self::Error>;

    /// Hết luồng âm thanh: chốt câu đang dở (nếu có).
    fn finish(&mut self) -> Result<Option<Utterance>, Self::Error>;
}

/// Lỗi của vòng đọc stdin → engine → stdout.
#[derive(Debug, Error)]
pub enum StreamError {
    #[error("lỗi vào/ra: {0}")]
    Io(#[from] io::Error),
    #[error("lỗi engine nhận dạng: {0}")]
    Engine(Box<dyn std::error::Error + Send + Sync>),
}

/// Thống kê một phiên (để đo; không chứa nội dung câu nói).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StreamStats {
    pub bytes_in: u64,
    pub samples_in: u64,
    pub lines_out: u64,
    pub dropped_empty: u64,
    /// `decode_ms` của từng dòng đã ghi, theo thứ tự.
    pub decode_ms: Vec<u64>,
}

#[derive(Serialize)]
struct OutLine<'a> {
    text: &'a str,
    confidence: f32,
    decode_ms: u64,
}

/// Bỏ các token `[unk]` và gộp khoảng trắng.
pub fn clean_text(raw: &str) -> String {
    raw.split_whitespace()
        .filter(|w| *w != "[unk]")
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Deserialize)]
struct VoskWord {
    #[serde(default)]
    conf: Option<f32>,
}

#[derive(Deserialize)]
struct VoskResult {
    #[serde(default)]
    text: String,
    #[serde(default)]
    result: Vec<VoskWord>,
}

/// Đọc JSON kết quả của Vosk (`{"text": …, "result": [{"conf": …}, …]}`).
///
/// - `text` bỏ `[unk]`; rỗng thì trả `None` (không ghi dòng).
/// - `confidence` = trung bình `conf` của các từ; Vosk không trả từng từ thì là `1.0`
///   (cầu nối mặc định `min_confidence = 0.0`).
pub fn parse_vosk_result(json: &str) -> Option<Utterance> {
    let r: VoskResult = serde_json::from_str(json).ok()?;
    let text = clean_text(&r.text);
    if text.is_empty() {
        return None;
    }
    let confs: Vec<f32> = r.result.iter().filter_map(|w| w.conf).collect();
    let confidence = if confs.is_empty() {
        1.0
    } else {
        (confs.iter().sum::<f32>() / confs.len() as f32).clamp(0.0, 1.0)
    };
    Some(Utterance { text, confidence })
}

/// Mã hoá một dòng ra (có `\n`), bảo đảm ≤ [`MAX_LINE_BYTES`]: cắt bớt `text` ở ranh giới ký tự nếu cần.
pub fn encode_line(text: &str, confidence: f32, decode_ms: u64) -> String {
    let confidence = if confidence.is_finite() {
        confidence.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let mut end = text.len();
    loop {
        let t = &text[..end];
        let mut line = serde_json::to_string(&OutLine {
            text: t,
            confidence,
            decode_ms,
        })
        .unwrap_or_else(|_| String::from("{\"text\":\"\",\"confidence\":0.0,\"decode_ms\":0}"));
        line.push('\n');
        if line.len() <= MAX_LINE_BYTES || end == 0 {
            return line;
        }
        // Lùi về ranh giới ký tự UTF-8 trước đó, bỏ khoảng 1/8 mỗi vòng cho nhanh.
        let step = (end / 8).max(1);
        end = end.saturating_sub(step);
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
    }
}

/// Vòng chính: đọc PCM16 từ `input`, đưa engine, ghi mỗi câu một dòng JSON ra `output`.
///
/// `decode_ms` của một dòng là tổng thời gian nằm trong lệnh gọi engine (`accept`/`finish`) kể từ
/// dòng trước. Đây là thời gian tính toán của engine, không gồm thời gian chờ âm thanh đến.
pub fn run_stream<R: Read, W: Write, E: AsrEngine>(
    mut input: R,
    mut output: W,
    engine: &mut E,
) -> Result<StreamStats, StreamError> {
    let mut stats = StreamStats::default();
    let mut buf = vec![0u8; READ_CHUNK_SAMPLES * 2];
    let mut carry: Option<u8> = None;
    let mut samples: Vec<i16> = Vec::with_capacity(READ_CHUNK_SAMPLES + 1);
    let mut busy = Duration::ZERO;

    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        stats.bytes_in += n as u64;
        samples.clear();
        let mut bytes = &buf[..n];
        if let Some(lo) = carry.take() {
            samples.push(i16::from_le_bytes([lo, bytes[0]]));
            bytes = &bytes[1..];
        }
        let mut it = bytes.chunks_exact(2);
        for p in it.by_ref() {
            samples.push(i16::from_le_bytes([p[0], p[1]]));
        }
        if let [last] = it.remainder() {
            carry = Some(*last);
        }
        if samples.is_empty() {
            continue;
        }
        stats.samples_in += samples.len() as u64;
        let t = Instant::now();
        let r = engine
            .accept(&samples)
            .map_err(|e| StreamError::Engine(Box::new(e)))?;
        busy += t.elapsed();
        emit(r, &mut busy, &mut stats, &mut output)?;
    }
    // Byte lẻ cuối luồng không đủ một mẫu: bỏ.
    let t = Instant::now();
    let r = engine
        .finish()
        .map_err(|e| StreamError::Engine(Box::new(e)))?;
    busy += t.elapsed();
    emit(r, &mut busy, &mut stats, &mut output)?;
    output.flush()?;
    Ok(stats)
}

fn emit<W: Write>(
    utt: Option<Utterance>,
    busy: &mut Duration,
    stats: &mut StreamStats,
    output: &mut W,
) -> Result<(), StreamError> {
    let Some(u) = utt else { return Ok(()) };
    let text = clean_text(&u.text);
    if text.is_empty() {
        stats.dropped_empty += 1;
        return Ok(());
    }
    let ms = u64::try_from(busy.as_millis()).unwrap_or(u64::MAX);
    *busy = Duration::ZERO;
    let line = encode_line(&text, u.confidence, ms);
    output.write_all(line.as_bytes())?;
    output.flush()?;
    stats.lines_out += 1;
    stats.decode_ms.push(ms);
    Ok(())
}

/// Engine Vosk chế độ ngữ pháp.
pub mod vosk {
    use std::path::Path;
    use std::sync::Arc;

    use liva_vosk_ffi::{VoskError, VoskLibrary, VoskModel, VoskRecognizer};

    use super::{AsrEngine, SAMPLE_RATE_HZ, Utterance, parse_vosk_result};

    /// Recognizer giữ model sống cùng (khai báo trước để bị huỷ trước model).
    pub struct VoskGrammarEngine {
        rec: VoskRecognizer,
        _model: VoskModel,
        _lib: Arc<VoskLibrary>,
    }

    impl VoskGrammarEngine {
        /// Nạp thư viện, model và tạo recognizer theo ngữ pháp JSON.
        pub fn new(
            lib_path: &Path,
            model_dir: &Path,
            grammar_json: &str,
            quiet: bool,
        ) -> Result<Self, VoskError> {
            let lib = VoskLibrary::load(lib_path)?;
            if quiet {
                lib.set_log_level(-1);
            }
            let model = VoskModel::new(&lib, model_dir)?;
            let mut rec =
                VoskRecognizer::with_grammar(&model, SAMPLE_RATE_HZ as f32, grammar_json)?;
            rec.set_words(true);
            Ok(Self {
                rec,
                _model: model,
                _lib: lib,
            })
        }
    }

    impl AsrEngine for VoskGrammarEngine {
        type Error = VoskError;

        fn accept(&mut self, pcm: &[i16]) -> Result<Option<Utterance>, VoskError> {
            if self.rec.accept_waveform(pcm)? {
                Ok(parse_vosk_result(&self.rec.result()))
            } else {
                Ok(None)
            }
        }

        fn finish(&mut self) -> Result<Option<Utterance>, VoskError> {
            Ok(parse_vosk_result(&self.rec.final_result()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_drops_unk_and_collapses_spaces() {
        assert_eq!(clean_text("[unk]  mấy giờ   rồi [unk]"), "mấy giờ rồi");
        assert_eq!(clean_text("[unk]"), "");
    }

    #[test]
    fn parse_vosk_result_averages_confidence_and_skips_empty() {
        let u = parse_vosk_result(
            r#"{"result":[{"conf":1.0,"word":"mấy"},{"conf":0.5,"word":"giờ"}],"text":"mấy giờ"}"#,
        )
        .expect("có câu");
        assert_eq!(u.text, "mấy giờ");
        assert!((u.confidence - 0.75).abs() < 1e-6);
        assert_eq!(parse_vosk_result(r#"{"text":"[unk]"}"#), None);
        assert_eq!(parse_vosk_result(r#"{"text":""}"#), None);
        assert_eq!(parse_vosk_result("không phải json"), None);
        let no_words = parse_vosk_result(r#"{"text":"xem giờ"}"#).expect("có câu");
        assert_eq!(no_words.confidence, 1.0);
    }

    #[test]
    fn encode_line_caps_at_4_kib_on_char_boundary() {
        let long = "ờ".repeat(5000);
        let line = encode_line(&long, 0.9, 12);
        assert!(line.len() <= MAX_LINE_BYTES, "{}", line.len());
        assert!(line.ends_with('\n'));
        let v: serde_json::Value = serde_json::from_str(line.trim_end()).expect("JSON hợp lệ");
        assert_eq!(v["decode_ms"], 12);
        let short = encode_line("mấy giờ rồi", 2.0, 3);
        assert_eq!(
            short,
            "{\"text\":\"mấy giờ rồi\",\"confidence\":1.0,\"decode_ms\":3}\n"
        );
    }
}
