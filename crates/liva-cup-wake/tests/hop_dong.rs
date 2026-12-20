//! Test hợp đồng `liva-cup-wake` không cần model ONNX (N86 PR 2, KA95).
#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::io::{self, Cursor, Read};
use std::process::{Command, Stdio};

use liva_cup_wake::{
    DEFAULT_CLASSIFIER_FILE, DEFAULT_EMBEDDING_FILE, DEFAULT_MELSPEC_FILE, DetectorConfig,
    FrameScorer, MAX_LINE_BYTES, STEP_SAMPLES, SidecarEvent, StreamError, run_stream,
};

struct FakeScorer {
    scores: VecDeque<Option<f32>>,
    calls: usize,
}

#[derive(Debug, thiserror::Error)]
#[error("lỗi giả")]
struct FakeErr;

impl FakeScorer {
    fn from_scores(scores: impl IntoIterator<Item = Option<f32>>) -> Self {
        Self {
            scores: scores.into_iter().collect(),
            calls: 0,
        }
    }
}

impl FrameScorer for FakeScorer {
    type Error = FakeErr;

    fn score_samples(&mut self, _samples: &[f32]) -> Result<Option<f32>, FakeErr> {
        self.calls += 1;
        Ok(self.scores.pop_front().unwrap_or(None))
    }
}

/// Reader chia nhỏ thành các miếng lẻ (ví dụ 7 byte) để kiểm ghép byte PCM16 qua ranh giới `read`.
struct ChunkedReader {
    data: Vec<u8>,
    pos: usize,
    chunk_size: usize,
}

impl Read for ChunkedReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.data.len() {
            return Ok(0);
        }
        let end = (self.pos + self.chunk_size).min(self.data.len());
        let len = (end - self.pos).min(buf.len());
        buf[..len].copy_from_slice(&self.data[self.pos..self.pos + len]);
        self.pos += len;
        Ok(len)
    }
}

fn pcm_bytes_for_steps(steps: usize) -> Vec<u8> {
    vec![0u8; steps * STEP_SAMPLES * 2]
}

fn parse_events(out: &[u8]) -> Vec<SidecarEvent> {
    let text = String::from_utf8(out.to_vec()).expect("UTF-8");
    text.lines()
        .map(|l| {
            assert!(l.len() < MAX_LINE_BYTES);
            serde_json::from_str(l).expect("JSON hợp đồng")
        })
        .collect()
}

fn wake_events(events: &[SidecarEvent]) -> Vec<f32> {
    events
        .iter()
        .filter_map(|e| match e {
            SidecarEvent::Wake { score } => Some(*score),
            _ => None,
        })
        .collect()
}

#[test]
fn ba_buoc_lien_tiep_vuot_nguong_ra_dung_mot_wake() {
    let scores = [0.1, 0.72, 0.88, 0.81, 0.2, 0.1].map(Some);
    let mut scorer = FakeScorer::from_scores(scores);
    let mut out = Vec::new();
    let cfg = DetectorConfig {
        threshold: 0.58,
        refractory_ms: 3000,
    };
    let stats = run_stream(
        Cursor::new(pcm_bytes_for_steps(scores.len())),
        &mut out,
        &mut scorer,
        cfg,
    )
    .expect("run_stream");
    let events = parse_events(&out);
    assert_eq!(wake_events(&events), vec![0.72]);
    assert_eq!(
        events.last(),
        Some(&SidecarEvent::Stats {
            infer_count: 6,
            wake_count: 1,
        })
    );
    assert_eq!(stats.infer_count, 6);
    assert_eq!(stats.wake_count, 1);
}

#[test]
fn day_duoi_nguong_ra_khong_wake() {
    let scores = [0.0, 0.3, 0.58, 0.579, f32::NAN, f32::INFINITY].map(Some);
    let mut scorer = FakeScorer::from_scores(scores);
    let mut out = Vec::new();
    let stats = run_stream(
        Cursor::new(pcm_bytes_for_steps(scores.len())),
        &mut out,
        &mut scorer,
        DetectorConfig::default(),
    )
    .expect("run_stream");
    let events = parse_events(&out);
    assert!(wake_events(&events).is_empty());
    assert_eq!(stats.infer_count, 6);
    assert_eq!(stats.wake_count, 0);
}

#[test]
fn chong_lap_tach_hai_doan_xa_va_gop_hai_doan_gan() {
    // Mỗi bước = 200 ms. refractory_ms = 1000 ms => 5 bước.
    let cfg = DetectorConfig {
        threshold: 0.58,
        refractory_ms: 1000,
    };

    // Hai đoạn cách 4 bước (800 ms < 1000 ms) => chỉ 1 wake.
    let near = [0.8, 0.1, 0.1, 0.1, 0.9, 0.1].map(Some);
    let mut scorer_near = FakeScorer::from_scores(near);
    let mut out_near = Vec::new();
    run_stream(
        ChunkedReader {
            data: pcm_bytes_for_steps(near.len()),
            pos: 0,
            chunk_size: 7,
        },
        &mut out_near,
        &mut scorer_near,
        cfg,
    )
    .expect("near");
    assert_eq!(wake_events(&parse_events(&out_near)), vec![0.8]);

    // Hai đoạn cách đúng 5 bước (1000 ms >= 1000 ms) => 2 wake.
    let far = [0.8, 0.1, 0.1, 0.1, 0.1, 0.91, 0.1].map(Some);
    let mut scorer_far = FakeScorer::from_scores(far);
    let mut out_far = Vec::new();
    run_stream(
        Cursor::new(pcm_bytes_for_steps(far.len())),
        &mut out_far,
        &mut scorer_far,
        cfg,
    )
    .expect("far");
    assert_eq!(wake_events(&parse_events(&out_far)), vec![0.8, 0.91]);
}

#[test]
fn nguong_ngoai_khoang_bi_tu_choi() {
    for bad in [0.29_f32, 0.96, f32::NAN, f32::INFINITY, -1.0] {
        let mut scorer = FakeScorer::from_scores([]);
        let mut out = Vec::new();
        let err = run_stream(
            Cursor::new(Vec::<u8>::new()),
            &mut out,
            &mut scorer,
            DetectorConfig {
                threshold: bad,
                refractory_ms: 3000,
            },
        )
        .expect_err("phải từ chối ngưỡng ngoài [0.30, 0.95]");
        assert!(matches!(err, StreamError::InvalidConfig(_)));
        assert!(out.is_empty());
    }
}

#[test]
fn binary_sai_hash_thoat_khac_0_khong_ready_khong_lo_duong_dan() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let dir = tmp.path();
    std::fs::write(dir.join(DEFAULT_MELSPEC_FILE), b"melspec").expect("write");
    std::fs::write(dir.join(DEFAULT_EMBEDDING_FILE), b"embedding").expect("write");
    std::fs::write(dir.join(DEFAULT_CLASSIFIER_FILE), b"classifier").expect("write");

    let bin = env!("CARGO_BIN_EXE_liva-cup-wake");
    let wrong_hex = "0".repeat(64);
    let output = Command::new(bin)
        .arg("--model-dir")
        .arg(dir)
        .args([
            "--melspec-sha256",
            &wrong_hex,
            "--embedding-sha256",
            &wrong_hex,
            "--classifier-sha256",
            &wrong_hex,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .output()
        .expect("chạy liva-cup-wake");

    assert!(!output.status.success(), "phải thoát mã khác 0");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stdout.is_empty(),
        "không được in ready khi sai hash: {stdout}"
    );
    assert!(
        stderr.contains("SHA-256"),
        "stderr phải báo lỗi SHA-256 (để bắt NC bỏ kiểm băm): {stderr}"
    );
    assert!(
        !stderr.contains(&dir.display().to_string()),
        "stderr không được lộ đường dẫn đầy đủ: {stderr}"
    );
}

#[test]
fn binary_tu_choi_nguong_ngoai_khoang_va_duong_dan_classifier_doc_hai() {
    let bin = env!("CARGO_BIN_EXE_liva-cup-wake");
    let hex = "a".repeat(64);
    for extra in [
        vec!["--threshold", "0.29"],
        vec!["--threshold", "0.96"],
        vec!["--classifier-name", "../evil.onnx"],
    ] {
        let mut cmd = Command::new(bin);
        cmd.args([
            "--model-dir",
            "/khong-ton-tai",
            "--melspec-sha256",
            &hex,
            "--embedding-sha256",
            &hex,
            "--classifier-sha256",
            &hex,
        ])
        .args(&extra)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
        let output = cmd.output().expect("chạy binary");
        assert_eq!(output.status.code(), Some(2), "extra={extra:?}");
        assert!(output.stdout.is_empty());
    }
}

struct FailingScorer;

impl FrameScorer for FailingScorer {
    type Error = FakeErr;

    fn score_samples(&mut self, _samples: &[f32]) -> Result<Option<f32>, FakeErr> {
        Err(FakeErr)
    }
}

struct BrokenPipeWriter;

impl io::Write for BrokenPipeWriter {
    fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
        Err(io::Error::new(io::ErrorKind::BrokenPipe, "ống gãy"))
    }

    fn flush(&mut self) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::BrokenPipe, "ống gãy"))
    }
}

#[test]
fn scorer_loi_va_broken_pipe_tra_stream_error_va_bo_byte_le() {
    let mut out = Vec::new();
    let err = run_stream(
        Cursor::new(pcm_bytes_for_steps(1)),
        &mut out,
        &mut FailingScorer,
        DetectorConfig::default(),
    )
    .expect_err("lỗi scorer phải trả StreamError::Scorer");
    assert!(matches!(err, StreamError::Scorer(_)));

    let mut scorer_pipe = FakeScorer::from_scores([Some(0.9)]);
    let err_pipe = run_stream(
        Cursor::new(pcm_bytes_for_steps(1)),
        BrokenPipeWriter,
        &mut scorer_pipe,
        DetectorConfig::default(),
    )
    .expect_err("broken pipe phải trả StreamError::Io");
    assert!(matches!(err_pipe, StreamError::Io(ref e) if e.kind() == io::ErrorKind::BrokenPipe));

    // Byte lẻ cuối luồng (ví dụ 5 byte = 2 mẫu + 1 byte dư) không panic và vẫn chỉ chấm 1 lần.
    let mut scorer_odd = FakeScorer::from_scores([Some(0.1)]);
    let mut out_odd = Vec::new();
    let stats = run_stream(
        Cursor::new(vec![0u8; 5]),
        &mut out_odd,
        &mut scorer_odd,
        DetectorConfig::default(),
    )
    .expect("byte lẻ cuối luồng phải được bỏ qua sạch");
    assert_eq!(stats.infer_count, 1);
    assert_eq!(stats.wake_count, 0);
}

#[test]
fn ld08_04_reduce_classifier_scores_handles_warmup_finite_and_non_finite() {
    use std::collections::HashMap;
    assert_eq!(
        liva_cup_wake::reduce_classifier_scores(HashMap::new()),
        Ok(None),
        "HashMap rỗng lúc warmup phải trả Ok(None)"
    );
    let mut mixed = HashMap::new();
    mixed.insert("a".to_string(), f32::NAN);
    mixed.insert("b".to_string(), 0.71);
    assert_eq!(
        liva_cup_wake::reduce_classifier_scores(mixed),
        Ok(Some(0.71))
    );
    let mut bad = HashMap::new();
    bad.insert("a".to_string(), f32::NAN);
    assert!(liva_cup_wake::reduce_classifier_scores(bad).is_err());
}

#[test]
fn ld08_07_bad_sha256_format_exits_2() {
    let bin = env!("CARGO_BIN_EXE_liva-cup-wake");
    let hex = "a".repeat(64);
    let out = Command::new(bin)
        .args([
            "--model-dir",
            "/khong-ton-tai",
            "--melspec-sha256",
            "bad-hex",
            "--embedding-sha256",
            &hex,
            "--classifier-sha256",
            &hex,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .output()
        .expect("chạy binary");
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
}
