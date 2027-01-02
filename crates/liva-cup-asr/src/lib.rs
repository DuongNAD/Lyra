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

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Tần số lấy mẫu của hợp đồng.
pub const SAMPLE_RATE_HZ: u32 = 16_000;

/// Độ dài tối đa một dòng stdout kể cả `\n` (khớp `MAX_SIDECAR_LINE_BYTES` của cầu nối).
pub const MAX_LINE_BYTES: usize = 4096;

/// Số mẫu mỗi lần đọc stdin (0,25 s ở 16 kHz, như K105 đưa khúc 0,25 s).
pub const READ_CHUNK_SAMPLES: usize = 4000;

/// Số mẫu `decode_ms` gần nhất giữ lại trong [`StreamStats::decode_ms`] (~8 KiB)
/// để tránh phình bộ nhớ vô hạn khi sidecar chạy dài ngày (LD08-05).
pub const MAX_DECODE_MS_SAMPLES: usize = 1024;

/// Trần dung lượng tệp `--grammar` (1 MiB; gấp ~16 lần ngữ pháp tiếng Việt 1 511 câu mặc định).
pub const MAX_GRAMMAR_BYTES: usize = 1024 * 1024;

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
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StreamStats {
    pub bytes_in: u64,
    pub samples_in: u64,
    pub lines_out: u64,
    pub dropped_empty: u64,
    /// Cửa sổ trượt `decode_ms` của tối đa [`MAX_DECODE_MS_SAMPLES`] dòng gần nhất, theo thứ tự.
    pub decode_ms: VecDeque<u64>,
    /// Tổng tích luỹ `decode_ms` trên toàn phiên (bão hoà ở `u64::MAX`), giữ đủ dù mẫu cũ rời cửa sổ.
    pub decode_ms_total: u64,
    /// `decode_ms` lớn nhất ghi nhận trong toàn phiên.
    pub decode_ms_max: u64,
}

impl StreamStats {
    /// Ghi một mẫu `decode_ms`, cập nhật tổng/đỉnh chạy liên tục và giữ tối đa [`MAX_DECODE_MS_SAMPLES`].
    pub fn record_decode_ms(&mut self, ms: u64) {
        self.decode_ms_total = self.decode_ms_total.saturating_add(ms);
        self.decode_ms_max = self.decode_ms_max.max(ms);
        while self.decode_ms.len() >= MAX_DECODE_MS_SAMPLES {
            self.decode_ms.pop_front();
        }
        self.decode_ms.push_back(ms);
    }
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
/// - `confidence` = trung bình các `conf` hữu hạn của các từ (tính trên `f64`, kẹp về `[0.0, 1.0]`);
///   nếu có trường `conf` nhưng tất cả đều không hữu hạn thì trả `0.0` (fail-closed);
///   nếu Vosk không trả `conf` nào thì là `1.0` (cầu nối mặc định `min_confidence = 0.0`).
pub fn parse_vosk_result(json: &str) -> Option<Utterance> {
    let r: VoskResult = serde_json::from_str(json).ok()?;
    let text = clean_text(&r.text);
    if text.is_empty() {
        return None;
    }
    let mut saw_conf = false;
    let mut sum = 0.0_f64;
    let mut count = 0usize;
    for c in r.result.iter().filter_map(|w| w.conf) {
        saw_conf = true;
        if c.is_finite() {
            sum += f64::from(c);
            count += 1;
        }
    }
    let confidence = if !saw_conf {
        1.0
    } else if count == 0 {
        0.0
    } else {
        let avg = sum / count as f64;
        if avg.is_finite() {
            avg.clamp(0.0, 1.0) as f32
        } else {
            0.0
        }
    };
    Some(Utterance { text, confidence })
}

/// Đọc tệp ngữ pháp JSON có trần dung lượng [`MAX_GRAMMAR_BYTES`].
///
/// Kiểm cả `metadata().len()` (từ chối sớm) lẫn luồng đọc `Read::take(MAX_GRAMMAR_BYTES + 1)`
/// để tránh TOCTOU hoặc tệp đặc biệt (FIFO/pipe) làm cạn RAM.
pub fn read_grammar_file(path: &Path) -> Result<String, io::Error> {
    let file = std::fs::File::open(path)?;
    let limit = MAX_GRAMMAR_BYTES as u64;
    if let Ok(meta) = file.metadata()
        && meta.len() > limit
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "tệp ngữ pháp vượt trần {MAX_GRAMMAR_BYTES} byte (thực tế {} byte)",
                meta.len()
            ),
        ));
    }
    read_grammar_bounded(file)
}

fn read_grammar_bounded<R: Read>(reader: R) -> Result<String, io::Error> {
    let mut buf = Vec::new();
    reader
        .take((MAX_GRAMMAR_BYTES as u64) + 1)
        .read_to_end(&mut buf)?;
    if buf.len() > MAX_GRAMMAR_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("tệp ngữ pháp vượt trần {MAX_GRAMMAR_BYTES} byte"),
        ));
    }
    String::from_utf8(buf).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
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
        stats.bytes_in = stats.bytes_in.saturating_add(n as u64);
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
        stats.samples_in = stats.samples_in.saturating_add(samples.len() as u64);
        let t = Instant::now();
        let r = engine
            .accept(&samples)
            .map_err(|e| StreamError::Engine(Box::new(e)))?;
        busy = busy.saturating_add(t.elapsed());
        emit(r, &mut busy, &mut stats, &mut output)?;
    }
    // Byte lẻ cuối luồng không đủ một mẫu: bỏ.
    let t = Instant::now();
    let r = engine
        .finish()
        .map_err(|e| StreamError::Engine(Box::new(e)))?;
    busy = busy.saturating_add(t.elapsed());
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
        stats.dropped_empty = stats.dropped_empty.saturating_add(1);
        return Ok(());
    }
    let ms = u64::try_from(busy.as_millis()).unwrap_or(u64::MAX);
    *busy = Duration::ZERO;
    let line = encode_line(&text, u.confidence, ms);
    output.write_all(line.as_bytes())?;
    output.flush()?;
    stats.lines_out = stats.lines_out.saturating_add(1);
    stats.record_decode_ms(ms);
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

    #[test]
    fn stream_stats_record_decode_ms_keeps_newest_and_running_aggregates() {
        let mut stats = StreamStats::default();
        let total = MAX_DECODE_MS_SAMPLES as u64 + 500;
        for ms in 1..=total {
            stats.record_decode_ms(ms);
        }
        assert_eq!(stats.decode_ms.len(), MAX_DECODE_MS_SAMPLES);
        assert_eq!(stats.decode_ms.front().copied(), Some(501));
        assert_eq!(stats.decode_ms.back().copied(), Some(total));
        assert_eq!(stats.decode_ms_max, total);
        assert_eq!(stats.decode_ms_total, total * (total + 1) / 2);

        // Không tràn số nguyên khi tổng tích luỹ chạm u64::MAX.
        stats.record_decode_ms(u64::MAX);
        assert_eq!(stats.decode_ms_total, u64::MAX);
        assert_eq!(stats.decode_ms_max, u64::MAX);
        assert_eq!(stats.decode_ms.len(), MAX_DECODE_MS_SAMPLES);
    }

    #[test]
    fn read_grammar_bounded_accepts_exact_cap_and_rejects_oversized_stream() {
        let exact = vec![b' '; MAX_GRAMMAR_BYTES];
        let s = read_grammar_bounded(&exact[..]).expect("đúng bằng trần phải đọc được");
        assert_eq!(s.len(), MAX_GRAMMAR_BYTES);

        let over = vec![b' '; MAX_GRAMMAR_BYTES + 1];
        let err = read_grammar_bounded(&over[..]).expect_err("vượt trần 1 byte phải bị từ chối");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(err.to_string().contains("vượt trần"), "{err}");

        // Luồng vô hạn (tương tự FIFO / thiết bị) phải bị chặn ngay ở MAX_GRAMMAR_BYTES + 1.
        let inf_err = read_grammar_bounded(io::repeat(b' '))
            .expect_err("luồng vô hạn phải dừng ở trần dung lượng");
        assert_eq!(inf_err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn embedded_vietnamese_grammar_fits_under_cap() {
        assert!(
            GRAMMAR_VI_JSON.len() <= MAX_GRAMMAR_BYTES,
            "ngữ pháp mặc định {} byte vượt trần {MAX_GRAMMAR_BYTES}",
            GRAMMAR_VI_JSON.len()
        );
    }

    #[derive(Default)]
    struct CaptureEngine {
        samples: Vec<i16>,
        emit_on_finish: Option<Utterance>,
    }

    #[derive(Debug, thiserror::Error)]
    #[error("lỗi giả")]
    struct DummyErr;

    impl AsrEngine for CaptureEngine {
        type Error = DummyErr;

        fn accept(&mut self, pcm: &[i16]) -> Result<Option<Utterance>, DummyErr> {
            self.samples.extend_from_slice(pcm);
            Ok(None)
        }

        fn finish(&mut self) -> Result<Option<Utterance>, DummyErr> {
            Ok(self.emit_on_finish.take())
        }
    }

    struct OneByteInterruptedReader {
        data: Vec<u8>,
        pos: usize,
        interrupt_next: bool,
        inject_eintr: bool,
    }

    impl Read for OneByteInterruptedReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            if self.inject_eintr && self.interrupt_next {
                self.interrupt_next = false;
                return Err(io::Error::new(io::ErrorKind::Interrupted, "eintr"));
            }
            if buf.is_empty() {
                return Ok(0);
            }
            buf[0] = self.data[self.pos];
            self.pos += 1;
            self.interrupt_next = true;
            Ok(1)
        }
    }

    struct FailWriter {
        fail_on_write: bool,
        fail_on_flush: bool,
        kind: io::ErrorKind,
    }

    impl Write for FailWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.fail_on_write {
                Err(io::Error::new(self.kind, "lỗi ghi giả"))
            } else {
                Ok(buf.len())
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            if self.fail_on_flush {
                Err(io::Error::new(self.kind, "lỗi flush giả"))
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn run_stream_handles_one_byte_reads_interrupted_and_odd_eof() {
        let expected: Vec<i16> = vec![-32_768, -1, 0, 1, 12_345, -23_456, 32_767];
        let mut raw: Vec<u8> = expected.iter().flat_map(|s| s.to_le_bytes()).collect();
        raw.push(0xab); // byte lẻ cuối luồng phải bị bỏ qua sạch

        let mut full_eng = CaptureEngine::default();
        let mut full_out = Vec::new();
        let full_stats = run_stream(&raw[..], &mut full_out, &mut full_eng).expect("đọc cả khúc");

        let mut byte_eng = CaptureEngine::default();
        let mut byte_out = Vec::new();
        let byte_stats = run_stream(
            OneByteInterruptedReader {
                data: raw.clone(),
                pos: 0,
                interrupt_next: false,
                inject_eintr: false,
            },
            &mut byte_out,
            &mut byte_eng,
        )
        .expect("đọc từng 1 byte");

        let mut eintr_eng = CaptureEngine::default();
        let mut eintr_out = Vec::new();
        let eintr_stats = run_stream(
            OneByteInterruptedReader {
                data: raw.clone(),
                pos: 0,
                interrupt_next: true,
                inject_eintr: true,
            },
            &mut eintr_out,
            &mut eintr_eng,
        )
        .expect("đọc 1 byte kèm Interrupted sau carry byte");

        assert_eq!(full_eng.samples, expected);
        assert_eq!(byte_eng.samples, expected);
        assert_eq!(eintr_eng.samples, expected);
        assert_eq!(full_stats.bytes_in, raw.len() as u64);
        assert_eq!(byte_stats.bytes_in, raw.len() as u64);
        assert_eq!(eintr_stats.bytes_in, raw.len() as u64);
        assert_eq!(full_stats.samples_in, expected.len() as u64);
        assert_eq!(byte_stats.samples_in, expected.len() as u64);
        assert_eq!(eintr_stats.samples_in, expected.len() as u64);
    }

    #[test]
    fn run_stream_propagates_write_and_flush_errors() {
        let pcm_bytes = 42i16.to_le_bytes();

        let mut write_eng = CaptureEngine {
            emit_on_finish: Some(Utterance {
                text: "mấy giờ rồi".to_string(),
                confidence: 0.8,
            }),
            ..CaptureEngine::default()
        };
        let err_write = run_stream(
            &pcm_bytes[..],
            FailWriter {
                fail_on_write: true,
                fail_on_flush: false,
                kind: io::ErrorKind::BrokenPipe,
            },
            &mut write_eng,
        )
        .expect_err("lỗi write phải trả StreamError::Io");
        assert!(
            matches!(err_write, StreamError::Io(ref e) if e.kind() == io::ErrorKind::BrokenPipe)
        );

        let mut flush_eng = CaptureEngine::default();
        let err_flush = run_stream(
            &pcm_bytes[..],
            FailWriter {
                fail_on_write: false,
                fail_on_flush: true,
                kind: io::ErrorKind::WriteZero,
            },
            &mut flush_eng,
        )
        .expect_err("lỗi flush cuối luồng phải trả StreamError::Io");
        assert!(
            matches!(err_flush, StreamError::Io(ref e) if e.kind() == io::ErrorKind::WriteZero)
        );
    }
}
