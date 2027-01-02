//! Sidecar dò từ đánh thức cục bộ cho Cốc (N86 PR 2, KA95).
//!
//! Hợp đồng stdin/stdout (theo mẫu `crates/liva-cup-asr`):
//! - **Vào (stdin):** PCM16 little-endian, 16 kHz, mono, luồng byte liên tục.
//! - **Ra (stdout):** mỗi dòng một JSON:
//!   - `{"type":"ready","threshold":…,"refractory_ms":…,"models":{"melspec_sha256":…,"embedding_sha256":…,"classifier_sha256":…}}`
//!   - `{"type":"wake","score":…}`
//!   - `{"type":"stats","infer_count":…,"wake_count":…}` (khi stdin đóng)
//!
//! Bất biến an ninh và riêng tư:
//! - `#![forbid(unsafe_code)]`.
//! - Không mở mạng, không ghi đĩa, không log đường dẫn đầy đủ (stderr chỉ chứa tên tệp, lý do và mã băm SHA-256 không bí mật khi lệch băm).
//! - Đọc và xác minh SHA-256 cả ba tệp model qua [`liva_wake_engine::read_and_verify_wake_model_sha256`] trước khi tạo phiên ORT từ chính buffer byte đã băm (không TOCTOU).
#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use liva_wake_engine::{
    DEFAULT_WAKE_THRESHOLD, MAX_WAKE_MODEL_FILE_BYTES, TrainedWakeDetector,
    read_and_verify_wake_model_sha256, validate_wake_threshold, verify_wake_model_sha256,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Tần số lấy mẫu của hợp đồng (Hz).
pub const SAMPLE_RATE_HZ: u32 = 16_000;

/// Kích thước mỗi bước đưa vào bộ chấm điểm: 200 ms ở 16 kHz (khớp `PREDICT_INTERVAL_SAMPLES`).
pub const STEP_SAMPLES: usize = (SAMPLE_RATE_HZ as usize) / 5;

/// Thời gian chống lặp mặc định (ms), khớp `CLAP_COOLDOWN_MS`.
pub const DEFAULT_REFRACTORY_MS: u64 = 3_000;

/// Trần độ dài một dòng stdout JSON kể cả `\n`.
pub const MAX_LINE_BYTES: usize = 4096;

/// Tên tệp model mặc định trong `--model-dir`.
pub const DEFAULT_MELSPEC_FILE: &str = "wakeword_melspec.onnx";
pub const DEFAULT_EMBEDDING_FILE: &str = "wakeword_embedding.onnx";
pub const DEFAULT_CLASSIFIER_FILE: &str = "wake_liva_en_v3.onnx";

/// Đường dẫn ba tệp model trong thư mục model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeModelPaths {
    pub melspec: PathBuf,
    pub embedding: PathBuf,
    pub classifier: PathBuf,
}

/// SHA-256 kỳ vọng (hex 64 ký tự) của ba tệp model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeModelHashes {
    pub melspec_sha256: String,
    pub embedding_sha256: String,
    pub classifier_sha256: String,
}

/// SHA-256 chữ thường đã xác minh của cả ba model (ghi vào sự kiện `ready`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedModelHashes {
    pub melspec_sha256: String,
    pub embedding_sha256: String,
    pub classifier_sha256: String,
}

/// Cấu hình vòng dò đánh thức.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DetectorConfig {
    pub threshold: f32,
    pub refractory_ms: u64,
}

impl Default for DetectorConfig {
    fn default() -> Self {
        Self {
            threshold: DEFAULT_WAKE_THRESHOLD,
            refractory_ms: DEFAULT_REFRACTORY_MS,
        }
    }
}

/// Thống kê phiên dò.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StreamStats {
    pub infer_count: u64,
    pub wake_count: u64,
}

/// Các dòng JSON phát trên stdout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SidecarEvent {
    Ready {
        threshold: f32,
        refractory_ms: u64,
        models: VerifiedModelHashes,
    },
    Wake {
        score: f32,
    },
    Stats {
        infer_count: u64,
        wake_count: u64,
    },
}

/// Lỗi vòng đọc stdin → chấm điểm → stdout.
#[derive(Debug, Error)]
pub enum StreamError {
    #[error("lỗi vào/ra: {0}")]
    Io(#[from] io::Error),
    #[error("cấu hình không hợp lệ: {0}")]
    InvalidConfig(String),
    #[error("lỗi bộ chấm điểm: {0}")]
    Scorer(Box<dyn std::error::Error + Send + Sync>),
}

/// Trait chấm điểm theo luồng để test hợp đồng không cần model ONNX.
pub trait FrameScorer {
    type Error: std::error::Error + Send + Sync + 'static;

    /// Đưa một khúc mẫu PCM f32 trong `[-1.0, 1.0]`.
    /// Trả `Ok(Some(score))` mỗi khi thực hiện một lần suy luận, `Ok(None)` nếu chưa tới bước suy luận.
    fn score_samples(&mut self, samples: &[f32]) -> Result<Option<f32>, Self::Error>;
}

/// Lỗi từ bộ dò ONNX thật.
#[derive(Debug, Error)]
#[error("{0}")]
pub struct OnnxScorerError(pub String);

/// Dữ liệu byte đã đọc và xác minh SHA-256 của cả ba tệp model (dùng để nạp ORT không TOCTOU).
#[derive(Debug, Clone)]
pub struct WakeModelBytes {
    pub melspec_name: String,
    pub melspec: Vec<u8>,
    pub embedding_name: String,
    pub embedding: Vec<u8>,
    pub classifier_name: String,
    pub classifier: Vec<u8>,
}

/// Bọc [`TrainedWakeDetector`] theo trait [`FrameScorer`], lấy điểm cao nhất giữa các classifier.
pub struct OnnxWakeScorer {
    detector: TrainedWakeDetector,
}

impl OnnxWakeScorer {
    pub fn from_paths(paths: &WakeModelPaths, threshold: f32) -> Result<Self, String> {
        let detector = TrainedWakeDetector::from_paths(
            &paths.melspec,
            &paths.embedding,
            &[&paths.classifier],
            threshold,
        )?;
        Ok(Self { detector })
    }

    pub fn from_verified_bytes(models: &WakeModelBytes, threshold: f32) -> Result<Self, String> {
        let detector = TrainedWakeDetector::from_verified_bytes(
            (&models.melspec_name, &models.melspec),
            (&models.embedding_name, &models.embedding),
            &[(&models.classifier_name, &models.classifier)],
            threshold,
        )?;
        Ok(Self { detector })
    }
}

/// Gộp bảng điểm classifier thành một kết quả: rỗng (đang warmup) → `Ok(None)`,
/// có điểm hữu hạn → `Ok(Some(max))`, toàn bộ không hữu hạn → `Err` (fail-closed, LD08-04).
pub fn reduce_classifier_scores(scores: HashMap<String, f32>) -> Result<Option<f32>, String> {
    if scores.is_empty() {
        return Ok(None);
    }
    let best = scores
        .into_values()
        .filter(|s| s.is_finite())
        .fold(f32::NEG_INFINITY, f32::max);
    if best.is_finite() {
        Ok(Some(best))
    } else {
        Err("mọi điểm classifier đều không hữu hạn".to_string())
    }
}

impl FrameScorer for OnnxWakeScorer {
    type Error = OnnxScorerError;

    fn score_samples(&mut self, samples: &[f32]) -> Result<Option<f32>, Self::Error> {
        match self.detector.push_scores(samples) {
            Ok(Some(scores)) => reduce_classifier_scores(scores).map_err(OnnxScorerError),
            Ok(None) => Ok(None),
            Err(e) => Err(OnnxScorerError(e)),
        }
    }
}

/// Kiểm tra tên tệp classifier hợp lệ (một tên tệp `.onnx` duy nhất, không có đường dẫn con hay `..`).
pub fn validate_model_filename(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('\0')
        || trimmed.contains(':')
        || !trimmed.ends_with(".onnx")
    {
        return Err(
            "tên tệp classifier phải là tên tệp .onnx đơn lẻ (không chứa đường dẫn)".to_string(),
        );
    }
    Ok(trimmed)
}

/// Dựng đường dẫn ba model nằm trong `model_dir`.
pub fn resolve_model_paths(
    model_dir: &Path,
    classifier_name: &str,
) -> Result<WakeModelPaths, String> {
    let classifier_file = validate_model_filename(classifier_name)?;
    Ok(WakeModelPaths {
        melspec: model_dir.join(DEFAULT_MELSPEC_FILE),
        embedding: model_dir.join(DEFAULT_EMBEDDING_FILE),
        classifier: model_dir.join(classifier_file),
    })
}

/// Xác minh SHA-256 của cả ba tệp model theo hằng thời gian trước khi khởi tạo ORT.
/// Không lộ đường dẫn đầy đủ trong thông báo lỗi.
pub fn verify_three_models(
    paths: &WakeModelPaths,
    expected: &WakeModelHashes,
) -> Result<VerifiedModelHashes, String> {
    let melspec_sha256 = verify_wake_model_sha256(&paths.melspec, &expected.melspec_sha256)
        .map_err(|e| format!("melspec: {e}"))?;
    let embedding_sha256 = verify_wake_model_sha256(&paths.embedding, &expected.embedding_sha256)
        .map_err(|e| format!("embedding: {e}"))?;
    let classifier_sha256 =
        verify_wake_model_sha256(&paths.classifier, &expected.classifier_sha256)
            .map_err(|e| format!("classifier: {e}"))?;
    Ok(VerifiedModelHashes {
        melspec_sha256,
        embedding_sha256,
        classifier_sha256,
    })
}

fn model_basename(path: &Path) -> String {
    path.file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("model.onnx")
        .to_string()
}

/// Đọc một lần và xác minh SHA-256 hằng thời gian của cả ba tệp model (có trần dung lượng),
/// trả về hash đã xác minh kèm buffer byte để nạp ORT không TOCTOU.
pub fn read_and_verify_three_models(
    paths: &WakeModelPaths,
    expected: &WakeModelHashes,
) -> Result<(VerifiedModelHashes, WakeModelBytes), String> {
    let (melspec_sha256, melspec) = read_and_verify_wake_model_sha256(
        &paths.melspec,
        &expected.melspec_sha256,
        MAX_WAKE_MODEL_FILE_BYTES,
    )
    .map_err(|e| format!("melspec: {e}"))?;
    let (embedding_sha256, embedding) = read_and_verify_wake_model_sha256(
        &paths.embedding,
        &expected.embedding_sha256,
        MAX_WAKE_MODEL_FILE_BYTES,
    )
    .map_err(|e| format!("embedding: {e}"))?;
    let (classifier_sha256, classifier) = read_and_verify_wake_model_sha256(
        &paths.classifier,
        &expected.classifier_sha256,
        MAX_WAKE_MODEL_FILE_BYTES,
    )
    .map_err(|e| format!("classifier: {e}"))?;
    Ok((
        VerifiedModelHashes {
            melspec_sha256,
            embedding_sha256,
            classifier_sha256,
        },
        WakeModelBytes {
            melspec_name: model_basename(&paths.melspec),
            melspec,
            embedding_name: model_basename(&paths.embedding),
            embedding,
            classifier_name: model_basename(&paths.classifier),
            classifier,
        },
    ))
}

/// Ghi một sự kiện JSON một dòng ra `output` và flush ngay.
pub fn write_event<W: Write>(output: &mut W, event: &SidecarEvent) -> Result<(), io::Error> {
    let mut line =
        serde_json::to_string(event).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    line.push('\n');
    debug_assert!(line.len() <= MAX_LINE_BYTES);
    output.write_all(line.as_bytes())?;
    output.flush()
}

fn refractory_samples_from_ms(refractory_ms: u64) -> u64 {
    refractory_ms.saturating_mul(u64::from(SAMPLE_RATE_HZ)) / 1000
}

struct StreamState {
    samples_seen: u64,
    last_wake_sample: Option<u64>,
    threshold: f32,
    refractory_samples: u64,
    stats: StreamStats,
}

impl StreamState {
    fn new(threshold: f32, refractory_samples: u64) -> Self {
        Self {
            samples_seen: 0,
            last_wake_sample: None,
            threshold,
            refractory_samples,
            stats: StreamStats::default(),
        }
    }

    fn process_step<W: Write, S: FrameScorer>(
        &mut self,
        chunk: &[f32],
        scorer: &mut S,
        output: &mut W,
    ) -> Result<(), StreamError> {
        self.samples_seen = self.samples_seen.saturating_add(chunk.len() as u64);
        let score_opt = scorer
            .score_samples(chunk)
            .map_err(|e| StreamError::Scorer(Box::new(e)))?;
        let Some(score) = score_opt else {
            return Ok(());
        };
        self.stats.infer_count = self.stats.infer_count.saturating_add(1);
        if !score.is_finite() || score <= self.threshold {
            return Ok(());
        }
        let in_refractory = self
            .last_wake_sample
            .is_some_and(|prev| self.samples_seen.saturating_sub(prev) < self.refractory_samples);
        if in_refractory {
            return Ok(());
        }
        self.last_wake_sample = Some(self.samples_seen);
        self.stats.wake_count = self.stats.wake_count.saturating_add(1);
        write_event(output, &SidecarEvent::Wake { score })?;
        Ok(())
    }
}

/// Vòng đọc PCM16LE 16 kHz mono từ `input`, đưa qua `scorer` từng bước [`STEP_SAMPLES`],
/// phát `wake` (có chống lặp tính theo thời gian âm thanh) và phát `stats` khi stdin đóng.
///
/// Chú ý: hàm này **không** tự phát `ready`; caller phải xác minh model, khởi tạo bộ chấm điểm
/// và gọi [`write_event`] với [`SidecarEvent::Ready`] trước khi gọi `run_stream`.
pub fn run_stream<R: Read, W: Write, S: FrameScorer>(
    mut input: R,
    mut output: W,
    scorer: &mut S,
    config: DetectorConfig,
) -> Result<StreamStats, StreamError> {
    let threshold =
        validate_wake_threshold(config.threshold).map_err(StreamError::InvalidConfig)?;
    let refractory_samples = refractory_samples_from_ms(config.refractory_ms);

    let mut state = StreamState::new(threshold, refractory_samples);
    let mut buf = vec![0u8; STEP_SAMPLES * 2];
    let mut carry: Option<u8> = None;
    let mut step_buf: Vec<f32> = Vec::with_capacity(STEP_SAMPLES);

    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        let mut bytes = &buf[..n];
        if let Some(lo) = carry.take() {
            step_buf.push(f32::from(i16::from_le_bytes([lo, bytes[0]])) / 32_768.0);
            bytes = &bytes[1..];
            if step_buf.len() == STEP_SAMPLES {
                state.process_step(&step_buf, scorer, &mut output)?;
                step_buf.clear();
            }
        }
        let mut it = bytes.chunks_exact(2);
        for p in it.by_ref() {
            step_buf.push(f32::from(i16::from_le_bytes([p[0], p[1]])) / 32_768.0);
            if step_buf.len() == STEP_SAMPLES {
                state.process_step(&step_buf, scorer, &mut output)?;
                step_buf.clear();
            }
        }
        if let [last] = it.remainder() {
            carry = Some(*last);
        }
    }

    // Byte lẻ cuối luồng không đủ một mẫu: bỏ.
    if !step_buf.is_empty() {
        state.process_step(&step_buf, scorer, &mut output)?;
    }

    write_event(
        &mut output,
        &SidecarEvent::Stats {
            infer_count: state.stats.infer_count,
            wake_count: state.stats.wake_count,
        },
    )?;
    Ok(state.stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct CaptureScorer {
        samples: Vec<f32>,
        calls: u64,
        score_to_return: Option<f32>,
    }

    #[derive(Debug, thiserror::Error)]
    #[error("lỗi scorer giả")]
    struct DummyScorerErr;

    impl FrameScorer for CaptureScorer {
        type Error = DummyScorerErr;

        fn score_samples(&mut self, samples: &[f32]) -> Result<Option<f32>, DummyScorerErr> {
            self.samples.extend_from_slice(samples);
            self.calls = self.calls.saturating_add(1);
            Ok(self.score_to_return)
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
        let count = STEP_SAMPLES + 7;
        let pcm: Vec<i16> = (0..count)
            .map(|i| (((i as i32) * 197) % 65_536 - 32_768) as i16)
            .collect();
        let expected: Vec<f32> = pcm.iter().map(|&s| f32::from(s) / 32_768.0).collect();
        let mut raw: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        raw.push(0xcd); // byte lẻ cuối luồng phải bị bỏ qua sạch

        let cfg = DetectorConfig::default();

        let mut full_scorer = CaptureScorer {
            score_to_return: Some(0.1),
            ..CaptureScorer::default()
        };
        let mut full_out = Vec::new();
        let full_stats =
            run_stream(&raw[..], &mut full_out, &mut full_scorer, cfg).expect("đọc cả khúc");

        let mut byte_scorer = CaptureScorer {
            score_to_return: Some(0.1),
            ..CaptureScorer::default()
        };
        let mut byte_out = Vec::new();
        let byte_stats = run_stream(
            OneByteInterruptedReader {
                data: raw.clone(),
                pos: 0,
                interrupt_next: false,
                inject_eintr: false,
            },
            &mut byte_out,
            &mut byte_scorer,
            cfg,
        )
        .expect("đọc từng 1 byte");

        let mut eintr_scorer = CaptureScorer {
            score_to_return: Some(0.1),
            ..CaptureScorer::default()
        };
        let mut eintr_out = Vec::new();
        let eintr_stats = run_stream(
            OneByteInterruptedReader {
                data: raw,
                pos: 0,
                interrupt_next: true,
                inject_eintr: true,
            },
            &mut eintr_out,
            &mut eintr_scorer,
            cfg,
        )
        .expect("đọc 1 byte kèm Interrupted sau carry byte");

        assert_eq!(full_scorer.samples, expected);
        assert_eq!(byte_scorer.samples, expected);
        assert_eq!(eintr_scorer.samples, expected);
        assert_eq!(full_scorer.calls, 2);
        assert_eq!(byte_scorer.calls, 2);
        assert_eq!(eintr_scorer.calls, 2);
        assert_eq!(full_stats.infer_count, 2);
        assert_eq!(byte_stats.infer_count, 2);
        assert_eq!(eintr_stats.infer_count, 2);
        assert_eq!(full_stats.wake_count, 0);
        assert_eq!(byte_stats.wake_count, 0);
        assert_eq!(eintr_stats.wake_count, 0);
    }

    #[test]
    fn run_stream_propagates_write_and_flush_errors() {
        let pcm_bytes = 123i16.to_le_bytes();
        let cfg = DetectorConfig::default();

        let mut write_scorer = CaptureScorer {
            score_to_return: Some(0.95),
            ..CaptureScorer::default()
        };
        let err_write = run_stream(
            &pcm_bytes[..],
            FailWriter {
                fail_on_write: true,
                fail_on_flush: false,
                kind: io::ErrorKind::BrokenPipe,
            },
            &mut write_scorer,
            cfg,
        )
        .expect_err("lỗi write phải trả StreamError::Io");
        assert!(
            matches!(err_write, StreamError::Io(ref e) if e.kind() == io::ErrorKind::BrokenPipe)
        );

        let mut flush_scorer = CaptureScorer {
            score_to_return: Some(0.1),
            ..CaptureScorer::default()
        };
        let err_flush = run_stream(
            &pcm_bytes[..],
            FailWriter {
                fail_on_write: false,
                fail_on_flush: true,
                kind: io::ErrorKind::WriteZero,
            },
            &mut flush_scorer,
            cfg,
        )
        .expect_err("lỗi flush cuối luồng phải trả StreamError::Io");
        assert!(
            matches!(err_flush, StreamError::Io(ref e) if e.kind() == io::ErrorKind::WriteZero)
        );
    }
}
