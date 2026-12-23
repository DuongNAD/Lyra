//! Quản lý sidecar dò từ đánh thức cục bộ (`liva-cup-wake`) trong cầu nối (N86 PR 3, KA96).
//!
//! Bất biến an ninh & riêng tư:
//! - `#![forbid(unsafe_code)]` kế thừa từ crate gốc, 0 mở cổng mạng, 0 gọi shell.
//! - Mặc định TẮT (`WakeWordConfig::default().is_enabled() == false`): không sinh tiến trình nào.
//! - Nguồn âm chỉ đi cục bộ từ lệnh điều khiển `wake_pcm` vào `stdin` sidecar; **tuyệt đối không**
//!   chuyển tiếp lên kết nối upstream PC / máy chủ LIVA.
//! - Fail-closed SHA-256 cả ba tệp model (`melspec`, `embedding`, `classifier`) trước khi `spawn`;
//!   từ chối symlink thoát khỏi `model_dir`, tệp vượt trần `64 MiB`, hoặc sai định dạng hex/ngưỡng.
//! - Môi trường con bị xoá sạch (`env_clear()`), chỉ giữ biến hệ thống tối thiểu.
//! - Khi `mic_mute.is_muted()`: đóng `stdin`, thu hồi tiến trình thật (`stop_and_reap`), xả và bỏ
//!   mọi khung `wake_pcm`. Khi bỏ tắt mic thì tự sinh lại (trừ khi đã sai hash cố định trong phiên).
//! - Log mức `info` ghi đủ 3 mã băm model, ngưỡng, số lần chấm và số lần thức; không in đường dẫn đầy đủ.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Duration;

use bytes::Bytes;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::mute::MicMuteState;
use crate::offline_mode::normalize_sha256_hex;
use crate::pairing_clap::PairingCameraHandle;
use crate::protocol::{BridgeControlEvent, ConnectionState};
use crate::store::ct_eq_str;
use crate::upstream::DownstreamPacket;

pub const DEFAULT_WAKE_MELSPEC_FILE: &str = "wakeword_melspec.onnx";
pub const DEFAULT_WAKE_EMBEDDING_FILE: &str = "wakeword_embedding.onnx";
pub const DEFAULT_WAKE_CLASSIFIER_FILE: &str = "wake_liva_en_v3.onnx";

pub const MIN_WAKE_THRESHOLD: f32 = 0.30;
pub const MAX_WAKE_THRESHOLD: f32 = 0.95;
pub const DEFAULT_WAKE_THRESHOLD: f32 = 0.58;
pub const DEFAULT_WAKE_REFRACTORY_MS: u64 = 3_000;

/// Trần một khung PCM16 cục bộ giải mã từ `wake_pcm` (8 KiB = 4096 mẫu = 256 ms @ 16 kHz).
pub const MAX_WAKE_PCM_BYTES: usize = 8192;

/// Trần độ dài một dòng JSON stdout của sidecar wake (4 KiB).
pub const MAX_WAKE_SIDECAR_LINE_BYTES: usize = 4096;

/// Trần dung lượng mỗi tệp model wake khi kiểm SHA-256 trước `spawn` (64 MiB).
pub const MAX_WAKE_MODEL_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// Kích thước hàng đợi khung `wake_pcm` (bỏ khung mới khi đầy để không chặn WS cục bộ).
pub const WAKE_AUDIO_CHANNEL_CAPACITY: usize = 64;

pub const DEFAULT_WAKE_MAX_RESTARTS: usize = 3;
pub const DEFAULT_WAKE_RESTART_WINDOW: Duration = Duration::from_secs(600);
pub const DEFAULT_WAKE_RESTART_BACKOFFS: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(15),
];

const WAKE_LINE_CHANNEL_CAPACITY: usize = 16;
const GRACEFUL_EXIT_WAIT: Duration = Duration::from_millis(250);
const STATE_TICK_INTERVAL: Duration = Duration::from_millis(50);
/// Hạn ghi một khung PCM vào stdin sidecar. Quá hạn coi như sidecar treo: trong lúc ghi, vòng điều khiển
/// không xét được tắt mic hay tắt cầu nối.
const WAKE_STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(2);

/// Lỗi xác thực / vận hành sidecar dò từ đánh thức cục bộ.
#[derive(Debug, thiserror::Error)]
pub enum WakeError {
    #[error("cấu hình sidecar đánh thức chưa hợp lệ: {0}")]
    InvalidConfig(String),
    #[error("lỗi đọc thư mục model đánh thức: {0}")]
    ModelIo(String),
    #[error("thư mục hoặc tệp model đánh thức không hợp lệ: {0}")]
    InvalidModelDir(String),
    #[error("sai mã băm SHA-256 model đánh thức ({label}): mong đợi {expected}, thực tế {actual}")]
    ModelHashMismatch {
        label: &'static str,
        expected: String,
        actual: String,
    },
    #[error("không khởi chạy được sidecar đánh thức: {0}")]
    SpawnFailed(String),
}

/// Ba mã băm SHA-256 kỳ vọng (64 ký tự hex) của ba tệp model đánh thức.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeModelHashes {
    pub melspec_sha256: String,
    pub embedding_sha256: String,
    pub classifier_sha256: String,
}

/// Cấu hình dò từ đánh thức cục bộ trên cầu nối (mặc định TẮT hoàn toàn).
#[derive(Debug, Clone)]
pub struct WakeWordConfig {
    /// Đường dẫn tệp thực thi sidecar (`liva-cup-wake`). `None` = TẮT hoàn toàn.
    pub sidecar_bin: Option<PathBuf>,
    /// Tham số bổ sung truyền trước các cờ chuẩn (dùng cho self-reexec worker trong kiểm thử).
    pub sidecar_args: Vec<String>,
    /// Thư mục chứa cả ba tệp model `.onnx`.
    pub model_dir: Option<PathBuf>,
    /// Ba mã băm SHA-256 bắt buộc (fail-closed trước khi `spawn`).
    pub melspec_sha256: Option<String>,
    pub embedding_sha256: Option<String>,
    pub classifier_sha256: Option<String>,
    /// Tên tệp classifier đơn lẻ trong `model_dir`.
    pub classifier_name: String,
    /// Ngưỡng kích hoạt `[0.30, 0.95]`.
    pub threshold: f32,
    /// Khoảng chống lặp sau mỗi lần thức (ms).
    pub refractory_ms: u64,
    pub max_restarts: usize,
    pub restart_window: Duration,
    pub restart_backoffs: Vec<Duration>,
}

impl Default for WakeWordConfig {
    fn default() -> Self {
        Self {
            sidecar_bin: None,
            sidecar_args: Vec::new(),
            model_dir: None,
            melspec_sha256: None,
            embedding_sha256: None,
            classifier_sha256: None,
            classifier_name: DEFAULT_WAKE_CLASSIFIER_FILE.to_string(),
            threshold: DEFAULT_WAKE_THRESHOLD,
            refractory_ms: DEFAULT_WAKE_REFRACTORY_MS,
            max_restarts: DEFAULT_WAKE_MAX_RESTARTS,
            restart_window: DEFAULT_WAKE_RESTART_WINDOW,
            restart_backoffs: DEFAULT_WAKE_RESTART_BACKOFFS.to_vec(),
        }
    }
}

impl WakeWordConfig {
    pub fn is_enabled(&self) -> bool {
        self.sidecar_bin.is_some()
    }
}

/// Dữ liệu đo thời gian chạy của bộ dò từ đánh thức (an toàn đa luồng).
#[derive(Debug, Default)]
pub struct WakeRuntimeTelemetry {
    sidecar_pid: AtomicU32,
    infer_count: AtomicU64,
    wake_count: AtomicU64,
}

impl WakeRuntimeTelemetry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn sidecar_pid(&self) -> Option<u32> {
        let pid = self.sidecar_pid.load(Ordering::Relaxed);
        (pid != 0).then_some(pid)
    }

    pub fn set_sidecar_pid(&self, pid: Option<u32>) {
        self.sidecar_pid.store(pid.unwrap_or(0), Ordering::Relaxed);
    }

    pub fn counts(&self) -> (u64, u64) {
        (
            self.infer_count.load(Ordering::Relaxed),
            self.wake_count.load(Ordering::Relaxed),
        )
    }

    fn record_wake(&self) -> (u64, u64) {
        let wakes = self.wake_count.fetch_add(1, Ordering::Relaxed) + 1;
        let infers = self.infer_count.load(Ordering::Relaxed);
        (infers, wakes)
    }

    fn update_stats(&self, infer_count: u64, wake_count: u64) {
        self.infer_count.fetch_max(infer_count, Ordering::Relaxed);
        self.wake_count.fetch_max(wake_count, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Deserialize)]
struct VerifiedHashesWire {
    melspec_sha256: String,
    embedding_sha256: String,
    classifier_sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WakeSidecarEvent {
    Ready {
        threshold: f32,
        #[allow(dead_code)]
        refractory_ms: u64,
        models: VerifiedHashesWire,
    },
    Wake {
        score: f32,
    },
    Stats {
        infer_count: u64,
        wake_count: u64,
    },
}

/// Kiểm tra ngưỡng kích hoạt từ dòng lệnh/cấu hình trong `[0.30, 0.95]`.
pub fn parse_wake_threshold(raw: &str) -> Result<f32, String> {
    let val: f32 = raw
        .trim()
        .parse()
        .map_err(|_| format!("giá trị --wake-threshold không phải số thực: {raw}"))?;
    validate_wake_threshold(val)
}

pub fn validate_wake_threshold(threshold: f32) -> Result<f32, String> {
    if !threshold.is_finite() || !(MIN_WAKE_THRESHOLD..=MAX_WAKE_THRESHOLD).contains(&threshold) {
        return Err(format!(
            "ngưỡng từ đánh thức phải nằm trong {MIN_WAKE_THRESHOLD:.2}..={MAX_WAKE_THRESHOLD:.2} (nhận {threshold})"
        ));
    }
    Ok(threshold)
}

/// Kiểm tra tên tệp classifier hợp lệ (một tên `.onnx` đơn lẻ, không chứa đường dẫn hay `..`).
pub fn validate_wake_filename(name: &str) -> Result<&str, String> {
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

/// Giải mã base64 chuẩn RFC 4648 (nghiêm ngặt: không khoảng trắng, không vượt [`MAX_WAKE_PCM_BYTES`],
/// phải là số byte chẵn > 0 cho PCM16LE). Không kéo thêm crate ngoài.
pub fn decode_wake_pcm_b64(raw: &str) -> Result<Bytes, String> {
    let max_b64_len = MAX_WAKE_PCM_BYTES.div_ceil(3) * 4;
    if raw.is_empty() || raw.len() > max_b64_len || !raw.len().is_multiple_of(4) {
        return Err("độ dài wake_pcm base64 không hợp lệ".to_string());
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let mut iter = bytes.chunks_exact(4);
    let last_idx = bytes.len() / 4 - 1;
    for (idx, chunk) in iter.by_ref().enumerate() {
        let a = b64_val(chunk[0]).ok_or_else(|| "ký tự base64 không hợp lệ".to_string())?;
        let b = b64_val(chunk[1]).ok_or_else(|| "ký tự base64 không hợp lệ".to_string())?;
        let c_pad = chunk[2] == b'=';
        let d_pad = chunk[3] == b'=';
        if (c_pad || d_pad) && idx != last_idx {
            return Err("padding base64 nằm giữa chuỗi".to_string());
        }
        if c_pad && !d_pad {
            return Err("padding base64 không hợp lệ".to_string());
        }
        let c = if c_pad {
            0
        } else {
            b64_val(chunk[2]).ok_or_else(|| "ký tự base64 không hợp lệ".to_string())?
        };
        let d = if d_pad {
            0
        } else {
            b64_val(chunk[3]).ok_or_else(|| "ký tự base64 không hợp lệ".to_string())?
        };
        let n = (u32::from(a) << 18) | (u32::from(b) << 12) | (u32::from(c) << 6) | u32::from(d);
        out.push(((n >> 16) & 0xFF) as u8);
        if !c_pad {
            out.push(((n >> 8) & 0xFF) as u8);
        }
        if !d_pad {
            out.push((n & 0xFF) as u8);
        }
    }
    if out.is_empty() || out.len() > MAX_WAKE_PCM_BYTES || !out.len().is_multiple_of(2) {
        return Err("kích thước PCM16 sau giải mã không hợp lệ".to_string());
    }
    Ok(Bytes::from(out))
}

const fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn verify_one_model_file(
    canon_dir: &Path,
    file_name: &str,
    label: &'static str,
    expected_hex: &str,
) -> Result<String, WakeError> {
    let expected = normalize_sha256_hex(expected_hex).map_err(|_| {
        WakeError::InvalidConfig(format!("mã băm SHA-256 của {label} không hợp lệ"))
    })?;
    let candidate = canon_dir.join(file_name);
    let canon_file = std::fs::canonicalize(&candidate).map_err(|e| {
        WakeError::InvalidModelDir(format!(
            "không mở được tệp '{file_name}' ({label}): {}",
            e.kind()
        ))
    })?;
    if !canon_file.starts_with(canon_dir) {
        return Err(WakeError::InvalidModelDir(format!(
            "tệp '{file_name}' ({label}) trỏ ra ngoài thư mục model"
        )));
    }
    let meta = std::fs::metadata(&canon_file).map_err(|e| {
        WakeError::ModelIo(format!(
            "không đọc được metadata '{file_name}': {}",
            e.kind()
        ))
    })?;
    if !meta.is_file() {
        return Err(WakeError::InvalidModelDir(format!(
            "'{file_name}' ({label}) không phải tệp thường"
        )));
    }
    if meta.len() > MAX_WAKE_MODEL_FILE_BYTES {
        return Err(WakeError::InvalidModelDir(format!(
            "'{file_name}' ({label}) vượt trần {MAX_WAKE_MODEL_FILE_BYTES} byte"
        )));
    }
    let mut file = std::fs::File::open(&canon_file)
        .map_err(|e| WakeError::ModelIo(format!("không đọc được '{file_name}': {}", e.kind())))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        use std::io::Read;
        let n = file
            .read(&mut buf)
            .map_err(|e| WakeError::ModelIo(format!("lỗi đọc '{file_name}': {}", e.kind())))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_WAKE_MODEL_FILE_BYTES {
            return Err(WakeError::InvalidModelDir(format!(
                "'{file_name}' ({label}) vượt trần {MAX_WAKE_MODEL_FILE_BYTES} byte"
            )));
        }
        hasher.update(&buf[..n]);
    }
    let actual = hex::encode(hasher.finalize());
    if ct_eq_str(&actual, &expected) {
        Ok(actual)
    } else {
        Err(WakeError::ModelHashMismatch {
            label,
            expected,
            actual,
        })
    }
}

/// Xác minh SHA-256 cả ba tệp model trong `model_dir` theo hằng thời gian (fail-closed, không lộ đường dẫn đầy đủ).
pub fn verify_three_wake_models_sha256(
    model_dir: &Path,
    classifier_name: &str,
    hashes: &WakeModelHashes,
) -> Result<(PathBuf, WakeModelHashes), WakeError> {
    let classifier_file =
        validate_wake_filename(classifier_name).map_err(WakeError::InvalidConfig)?;
    let canon_dir = std::fs::canonicalize(model_dir).map_err(|e| {
        WakeError::InvalidModelDir(format!("không mở được thư mục model: {}", e.kind()))
    })?;
    if !canon_dir.is_dir() {
        return Err(WakeError::InvalidModelDir(
            "model_dir không phải thư mục".to_string(),
        ));
    }
    let melspec_sha256 = verify_one_model_file(
        &canon_dir,
        DEFAULT_WAKE_MELSPEC_FILE,
        "melspec",
        &hashes.melspec_sha256,
    )?;
    let embedding_sha256 = verify_one_model_file(
        &canon_dir,
        DEFAULT_WAKE_EMBEDDING_FILE,
        "embedding",
        &hashes.embedding_sha256,
    )?;
    let classifier_sha256 = verify_one_model_file(
        &canon_dir,
        classifier_file,
        "classifier",
        &hashes.classifier_sha256,
    )?;
    Ok((
        canon_dir,
        WakeModelHashes {
            melspec_sha256,
            embedding_sha256,
            classifier_sha256,
        },
    ))
}

struct RunningWakeSidecar {
    child: Child,
    stdin: Option<ChildStdin>,
    line_rx: mpsc::Receiver<std::io::Result<String>>,
    reader_task: tokio::task::JoinHandle<()>,
    pid: Option<u32>,
    verified_hashes: WakeModelHashes,
    threshold: f32,
}

fn spawn_stdout_reader(
    stdout: ChildStdout,
) -> (
    mpsc::Receiver<std::io::Result<String>>,
    tokio::task::JoinHandle<()>,
) {
    let (line_tx, line_rx) = mpsc::channel(WAKE_LINE_CHANNEL_CAPACITY);
    let task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::with_capacity(256);
        loop {
            match read_bounded_line(&mut reader, &mut buf).await {
                Ok(Some(line)) => {
                    if line_tx.send(Ok(line)).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    let _ = line_tx.send(Err(err)).await;
                    break;
                }
            }
        }
    });
    (line_rx, task)
}

async fn read_bounded_line(
    reader: &mut BufReader<ChildStdout>,
    buf: &mut Vec<u8>,
) -> std::io::Result<Option<String>> {
    buf.clear();
    let mut truncated = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = &available[..pos];
            if !truncated {
                let room = MAX_WAKE_SIDECAR_LINE_BYTES.saturating_sub(buf.len());
                if take.len() > room {
                    truncated = true;
                } else {
                    buf.extend_from_slice(take);
                }
            }
            reader.consume(pos + 1);
            break;
        } else {
            if !truncated {
                let room = MAX_WAKE_SIDECAR_LINE_BYTES.saturating_sub(buf.len());
                if available.len() > room {
                    truncated = true;
                } else {
                    buf.extend_from_slice(available);
                }
            }
            let len = available.len();
            reader.consume(len);
        }
    }
    if truncated {
        warn!(
            max = MAX_WAKE_SIDECAR_LINE_BYTES,
            "bỏ qua dòng stdout sidecar đánh thức vượt trần"
        );
        return Ok(Some(String::new()));
    }
    Ok(Some(String::from_utf8_lossy(buf).trim().to_string()))
}

impl RunningWakeSidecar {
    async fn spawn_verified(cfg: &WakeWordConfig) -> Result<Self, WakeError> {
        let threshold = validate_wake_threshold(cfg.threshold).map_err(WakeError::InvalidConfig)?;
        let classifier_name = validate_wake_filename(&cfg.classifier_name)
            .map_err(WakeError::InvalidConfig)?
            .to_string();
        let bin = cfg
            .sidecar_bin
            .clone()
            .ok_or_else(|| WakeError::InvalidConfig("thiếu --wake-sidecar".to_string()))?;
        let model_dir = cfg
            .model_dir
            .clone()
            .ok_or_else(|| WakeError::InvalidConfig("thiếu --wake-model-dir".to_string()))?;
        let expected_hashes = WakeModelHashes {
            melspec_sha256: cfg.melspec_sha256.clone().ok_or_else(|| {
                WakeError::InvalidConfig("thiếu --wake-melspec-sha256 (fail-closed)".to_string())
            })?,
            embedding_sha256: cfg.embedding_sha256.clone().ok_or_else(|| {
                WakeError::InvalidConfig("thiếu --wake-embedding-sha256 (fail-closed)".to_string())
            })?,
            classifier_sha256: cfg.classifier_sha256.clone().ok_or_else(|| {
                WakeError::InvalidConfig("thiếu --wake-classifier-sha256 (fail-closed)".to_string())
            })?,
        };

        let cls_for_task = classifier_name.clone();
        let (canon_bin, canon_model_dir, verified_hashes) =
            tokio::task::spawn_blocking(move || {
                let canon_bin = std::fs::canonicalize(&bin).map_err(|e| {
                    WakeError::InvalidConfig(format!("không đọc được binary sidecar: {}", e.kind()))
                })?;
                if !canon_bin.is_file() {
                    return Err(WakeError::InvalidConfig(
                        "binary sidecar không phải tệp thường".to_string(),
                    ));
                }
                let (canon_model_dir, verified_hashes) =
                    verify_three_wake_models_sha256(&model_dir, &cls_for_task, &expected_hashes)?;
                Ok::<_, WakeError>((canon_bin, canon_model_dir, verified_hashes))
            })
            .await
            .map_err(|e| WakeError::SpawnFailed(format!("lỗi tác vụ băm model: {e}")))??;

        let mut cmd = Command::new(&canon_bin);
        cmd.args(&cfg.sidecar_args)
            .arg("--model-dir")
            .arg(&canon_model_dir)
            .arg("--melspec-sha256")
            .arg(&verified_hashes.melspec_sha256)
            .arg("--embedding-sha256")
            .arg(&verified_hashes.embedding_sha256)
            .arg("--classifier-sha256")
            .arg(&verified_hashes.classifier_sha256)
            .arg("--classifier-name")
            .arg(&classifier_name)
            .arg("--threshold")
            .arg(format!("{threshold:.4}"))
            .arg("--refractory-ms")
            .arg(cfg.refractory_ms.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env_clear();

        // Chỉ giữ biến môi trường hệ thống tối thiểu, không rò bí mật của cầu nối / LIVA.
        for key in [
            "PATH",
            "LANG",
            "LC_ALL",
            "SYSTEMROOT",
            "WINDIR",
            "TMPDIR",
            "TEMP",
        ] {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| WakeError::SpawnFailed(e.kind().to_string()))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| {
            WakeError::SpawnFailed("không lấy được stdout của sidecar".to_string())
        })?;
        let (line_rx, reader_task) = spawn_stdout_reader(stdout);

        Ok(Self {
            child,
            stdin,
            line_rx,
            reader_task,
            pid,
            verified_hashes,
            threshold,
        })
    }

    /// Lỗi (kể cả quá hạn) có thể để lại khung ghi dở làm lệch luồng byte, nên bên gọi phải bỏ sidecar.
    async fn write_pcm16(&mut self, pcm: &[u8]) -> std::io::Result<()> {
        if let Some(ref mut stdin) = self.stdin {
            tokio::time::timeout(WAKE_STDIN_WRITE_TIMEOUT, async {
                stdin.write_all(pcm).await?;
                stdin.flush().await
            })
            .await
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))??;
        }
        Ok(())
    }

    /// Đóng stdin, chờ thoát ngắn tối đa `GRACEFUL_EXIT_WAIT`, nếu còn sống thì gửi tín hiệu kill và `wait()`.
    async fn stop_and_reap(mut self) {
        drop(self.stdin.take());
        if tokio::time::timeout(GRACEFUL_EXIT_WAIT, self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.start_kill();
            let _ = self.child.wait().await;
        }
        drop(self.line_rx);
        if !self.reader_task.is_finished() {
            self.reader_task.abort();
        }
    }
}

fn permanent_wake_error_reason(err: &WakeError) -> Option<&'static str> {
    match err {
        WakeError::ModelHashMismatch { .. } => Some("model_hash_mismatch"),
        WakeError::InvalidModelDir(_) => Some("invalid_model_dir"),
        WakeError::InvalidConfig(_) => Some("invalid_config"),
        _ => None,
    }
}

fn is_unpaired_status(ev: &BridgeControlEvent) -> bool {
    matches!(
        ev,
        BridgeControlEvent::Status {
            connection: ConnectionState::Unpaired,
            paired: false,
            ..
        }
    )
}

fn drain_stale_pcm(audio_rx: &mut mpsc::Receiver<Bytes>) {
    while audio_rx.try_recv().is_ok() {}
}

fn restart_backoff(backoffs: &[Duration], attempt_idx: usize) -> Duration {
    backoffs
        .get(attempt_idx)
        .copied()
        .or_else(|| backoffs.last().copied())
        .unwrap_or(Duration::from_secs(1))
}

#[derive(Debug, Default)]
struct WakeRestartTracker {
    attempts: VecDeque<Instant>,
    pending_at: Option<Instant>,
    crash_blocked: bool,
}

impl WakeRestartTracker {
    fn reset(&mut self) {
        self.attempts.clear();
        self.pending_at = None;
        self.crash_blocked = false;
    }

    fn record_failure(&mut self, cfg: &WakeWordConfig, now: Instant) -> Option<Duration> {
        while let Some(&front) = self.attempts.front() {
            if now.saturating_duration_since(front) >= cfg.restart_window {
                self.attempts.pop_front();
            } else {
                break;
            }
        }
        if self.attempts.len() >= cfg.max_restarts {
            self.pending_at = None;
            self.crash_blocked = true;
            return None;
        }
        let delay = restart_backoff(&cfg.restart_backoffs, self.attempts.len());
        self.attempts.push_back(now);
        self.pending_at = Some(now + delay);
        Some(delay)
    }
}

fn publish_wake_status(
    wake_status_tx: &watch::Sender<BridgeControlEvent>,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    enabled: bool,
    sidecar_running: bool,
    reason: Option<&'static str>,
) {
    let ev = BridgeControlEvent::WakeModeStatus {
        enabled,
        sidecar_running,
        reason: reason.map(str::to_string),
    };
    let _ = wake_status_tx.send(ev.clone());
    let _ = downstream_tx.send(DownstreamPacket::Control(ev));
}

#[allow(clippy::too_many_arguments)]
async fn try_spawn_wake_sidecar(
    cfg: &WakeWordConfig,
    mic_mute: &MicMuteState,
    audio_rx: &mut mpsc::Receiver<Bytes>,
    wake_status_tx: &watch::Sender<BridgeControlEvent>,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    telemetry: &WakeRuntimeTelemetry,
    sidecar: &mut Option<RunningWakeSidecar>,
    permanent_failed: &mut bool,
    restarts: &mut WakeRestartTracker,
) {
    match RunningWakeSidecar::spawn_verified(cfg).await {
        Ok(proc_handle) => {
            if mic_mute.is_muted() {
                proc_handle.stop_and_reap().await;
                telemetry.set_sidecar_pid(None);
                drain_stale_pcm(audio_rx);
                publish_wake_status(
                    wake_status_tx,
                    downstream_tx,
                    true,
                    false,
                    Some("mic_muted"),
                );
                return;
            }
            drain_stale_pcm(audio_rx);
            let pid = proc_handle.pid;
            telemetry.set_sidecar_pid(pid);
            let (infer_count, wake_count) = telemetry.counts();
            info!(
                ?pid,
                melspec_sha256 = %proc_handle.verified_hashes.melspec_sha256,
                embedding_sha256 = %proc_handle.verified_hashes.embedding_sha256,
                classifier_sha256 = %proc_handle.verified_hashes.classifier_sha256,
                threshold = proc_handle.threshold,
                infer_count,
                wake_count,
                "đã khởi chạy sidecar dò từ đánh thức cục bộ"
            );
            *sidecar = Some(proc_handle);
            publish_wake_status(wake_status_tx, downstream_tx, true, true, None);
        }
        Err(err) => {
            telemetry.set_sidecar_pid(None);
            if let Some(reason) = permanent_wake_error_reason(&err) {
                *permanent_failed = true;
                restarts.pending_at = None;
                warn!(error = %err, reason, "từ chối khởi chạy sidecar đánh thức (fail-closed)");
                publish_wake_status(wake_status_tx, downstream_tx, true, false, Some(reason));
            } else if let Some(delay) = restarts.record_failure(cfg, Instant::now()) {
                warn!(
                    error = %err,
                    attempt = restarts.attempts.len(),
                    max_restarts = cfg.max_restarts,
                    delay_ms = delay.as_millis() as u64,
                    "khởi chạy sidecar đánh thức thất bại tạm thời, hẹn thử lại"
                );
                publish_wake_status(
                    wake_status_tx,
                    downstream_tx,
                    true,
                    false,
                    Some("sidecar_spawn_failed"),
                );
            } else {
                warn!(
                    error = %err,
                    max_restarts = cfg.max_restarts,
                    "hết lượt khởi chạy lại sidecar đánh thức"
                );
                publish_wake_status(
                    wake_status_tx,
                    downstream_tx,
                    true,
                    false,
                    Some("sidecar_crashed"),
                );
            }
        }
    }
}

fn handle_wake_sidecar_line(
    line: &str,
    proc_handle: &mut RunningWakeSidecar,
    mic_mute: &MicMuteState,
    status_rx: &watch::Receiver<BridgeControlEvent>,
    pairing_gate: &PairingCameraHandle,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    telemetry: &WakeRuntimeTelemetry,
) {
    if line.is_empty() {
        return;
    }
    let ev: WakeSidecarEvent = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => {
            debug!(error = %err, "bỏ qua dòng JSON không hợp lệ từ sidecar đánh thức");
            return;
        }
    };
    match ev {
        WakeSidecarEvent::Ready {
            threshold, models, ..
        } => {
            proc_handle.threshold = threshold;
            proc_handle.verified_hashes = WakeModelHashes {
                melspec_sha256: models.melspec_sha256,
                embedding_sha256: models.embedding_sha256,
                classifier_sha256: models.classifier_sha256,
            };
            let (infer_count, wake_count) = telemetry.counts();
            info!(
                melspec_sha256 = %proc_handle.verified_hashes.melspec_sha256,
                embedding_sha256 = %proc_handle.verified_hashes.embedding_sha256,
                classifier_sha256 = %proc_handle.verified_hashes.classifier_sha256,
                threshold = proc_handle.threshold,
                infer_count,
                wake_count,
                "sidecar đánh thức đã sẵn sàng"
            );
        }
        WakeSidecarEvent::Wake { score } => {
            if !score.is_finite() || mic_mute.is_muted() {
                return;
            }
            let (infer_count, wake_count) = telemetry.record_wake();
            let unpaired = is_unpaired_status(&status_rx.borrow());
            if unpaired {
                pairing_gate.try_wake_detected();
            } else {
                let _ = downstream_tx.send(DownstreamPacket::Control(
                    BridgeControlEvent::WakeDetected { score },
                ));
            }
            info!(
                unpaired,
                score,
                melspec_sha256 = %proc_handle.verified_hashes.melspec_sha256,
                embedding_sha256 = %proc_handle.verified_hashes.embedding_sha256,
                classifier_sha256 = %proc_handle.verified_hashes.classifier_sha256,
                threshold = proc_handle.threshold,
                infer_count,
                wake_count,
                "phát hiện từ đánh thức cục bộ"
            );
        }
        WakeSidecarEvent::Stats {
            infer_count,
            wake_count,
        } => {
            telemetry.update_stats(infer_count, wake_count);
            info!(
                melspec_sha256 = %proc_handle.verified_hashes.melspec_sha256,
                embedding_sha256 = %proc_handle.verified_hashes.embedding_sha256,
                classifier_sha256 = %proc_handle.verified_hashes.classifier_sha256,
                threshold = proc_handle.threshold,
                infer_count,
                wake_count,
                "thống kê sidecar đánh thức"
            );
        }
    }
}

/// Vòng điều khiển nền quản lý sidecar `liva-cup-wake`, tắt/bật theo nút mic và nối sự kiện `wake`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_wake_controller(
    cfg: WakeWordConfig,
    mic_mute: Arc<MicMuteState>,
    mut status_rx: watch::Receiver<BridgeControlEvent>,
    mut audio_rx: mpsc::Receiver<Bytes>,
    pairing_gate: PairingCameraHandle,
    wake_status_tx: watch::Sender<BridgeControlEvent>,
    downstream_tx: broadcast::Sender<DownstreamPacket>,
    telemetry: Arc<WakeRuntimeTelemetry>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut sidecar: Option<RunningWakeSidecar> = None;
    let mut permanent_failed = false;
    let mut restarts = WakeRestartTracker::default();
    let mut last_muted: Option<bool> = None;
    let mut tick = tokio::time::interval(STATE_TICK_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        let muted = mic_mute.is_muted();
        if last_muted != Some(muted) {
            last_muted = Some(muted);
            restarts.reset();
            if muted {
                if let Some(proc_handle) = sidecar.take() {
                    proc_handle.stop_and_reap().await;
                }
                telemetry.set_sidecar_pid(None);
                drain_stale_pcm(&mut audio_rx);
                info!("đã dừng sidecar đánh thức và xả wake_pcm vì mic đang tắt");
                publish_wake_status(
                    &wake_status_tx,
                    &downstream_tx,
                    true,
                    false,
                    Some("mic_muted"),
                );
            } else if !permanent_failed && sidecar.is_none() {
                try_spawn_wake_sidecar(
                    &cfg,
                    mic_mute.as_ref(),
                    &mut audio_rx,
                    &wake_status_tx,
                    &downstream_tx,
                    telemetry.as_ref(),
                    &mut sidecar,
                    &mut permanent_failed,
                    &mut restarts,
                )
                .await;
            }
        } else if !muted
            && sidecar.is_none()
            && !permanent_failed
            && !restarts.crash_blocked
            && restarts.pending_at.is_some_and(|at| Instant::now() >= at)
        {
            restarts.pending_at = None;
            try_spawn_wake_sidecar(
                &cfg,
                mic_mute.as_ref(),
                &mut audio_rx,
                &wake_status_tx,
                &downstream_tx,
                telemetry.as_ref(),
                &mut sidecar,
                &mut permanent_failed,
                &mut restarts,
            )
            .await;
        }

        let pending_restart_at = restarts.pending_at;
        let restart_sleep = async {
            if let Some(at) = pending_restart_at {
                tokio::time::sleep_until(at).await;
            } else {
                std::future::pending::<()>().await;
            }
        };

        if let Some(ref mut proc_handle) = sidecar {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = status_rx.changed() => {}
                _ = tick.tick() => {}
                maybe_pcm = audio_rx.recv() => {
                    if let Some(pcm) = maybe_pcm {
                        if mic_mute.is_muted() {
                            // Bỏ ngay mọi khung khi mic đang tắt; vòng lặp kế tiếp sẽ stop_and_reap.
                            drain_stale_pcm(&mut audio_rx);
                        } else if !pcm.is_empty() && let Err(err) = proc_handle.write_pcm16(&pcm).await {
                            warn!(error = %err, "ghi stdin sidecar đánh thức lỗi, sẽ thu hồi và khởi chạy lại");
                            let dead = sidecar.take().expect("sidecar đang có");
                            dead.stop_and_reap().await;
                            telemetry.set_sidecar_pid(None);
                            drain_stale_pcm(&mut audio_rx);
                            let reason = if restarts.record_failure(&cfg, Instant::now()).is_some() {
                                "sidecar_restarting"
                            } else {
                                "sidecar_crashed"
                            };
                            publish_wake_status(&wake_status_tx, &downstream_tx, true, false, Some(reason));
                        }
                    }
                }
                maybe_line = proc_handle.line_rx.recv() => {
                    match maybe_line {
                        Some(Ok(line)) => {
                            handle_wake_sidecar_line(
                                &line,
                                proc_handle,
                                mic_mute.as_ref(),
                                &status_rx,
                                &pairing_gate,
                                &downstream_tx,
                                telemetry.as_ref(),
                            );
                        }
                        Some(Err(err)) => {
                            warn!(error = %err, "đọc stdout sidecar đánh thức lỗi, thu hồi");
                            let dead = sidecar.take().expect("sidecar đang có");
                            dead.stop_and_reap().await;
                            telemetry.set_sidecar_pid(None);
                            drain_stale_pcm(&mut audio_rx);
                            let reason = if restarts.record_failure(&cfg, Instant::now()).is_some() {
                                "sidecar_restarting"
                            } else {
                                "sidecar_crashed"
                            };
                            publish_wake_status(&wake_status_tx, &downstream_tx, true, false, Some(reason));
                        }
                        None => {
                            let dead = sidecar.take().expect("sidecar đang có");
                            dead.stop_and_reap().await;
                            telemetry.set_sidecar_pid(None);
                            drain_stale_pcm(&mut audio_rx);
                            let reason = if restarts.record_failure(&cfg, Instant::now()).is_some() {
                                "sidecar_restarting"
                            } else {
                                "sidecar_crashed"
                            };
                            warn!(reason, "sidecar đánh thức đã thoát bất ngờ");
                            publish_wake_status(&wake_status_tx, &downstream_tx, true, false, Some(reason));
                        }
                    }
                }
            }
        } else {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = status_rx.changed() => {}
                _ = tick.tick() => {}
                _ = restart_sleep => {}
                maybe_pcm = audio_rx.recv() => {
                    // Đang tắt mic / sai hash / chờ khởi chạy lại: bỏ ngay mọi khung wake_pcm.
                    let _ = maybe_pcm;
                }
            }
        }
    }

    telemetry.set_sidecar_pid(None);
    if let Some(proc_handle) = sidecar.take() {
        proc_handle.stop_and_reap().await;
    }
    publish_wake_status(
        &wake_status_tx,
        &downstream_tx,
        true,
        false,
        Some("stopped"),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_wake_pcm_b64_validates_strictly() {
        // 4 byte PCM16LE = [0x01, 0x02, 0x03, 0x04] -> "AQIDBA=="
        let ok = decode_wake_pcm_b64("AQIDBA==").expect("base64 hợp lệ");
        assert_eq!(&ok[..], &[1, 2, 3, 4]);

        for bad in [
            "", "AQID",
            "AQI=",     // 2 byte? Wait: "AQI=" -> 2 byte [1, 2] IS valid! Check odd below
            "AQ==",     // 1 byte (lẻ)
            "AQ IDBA=", // có khoảng trắng
            "AQIDBA!",  // ký tự lạ
            "AQ=ABA==", // padding giữa
            "====",
        ] {
            if bad == "AQID" {
                // 3 byte (lẻ) -> phải từ chối
                assert!(decode_wake_pcm_b64(bad).is_err(), "phải từ chối {bad}");
            } else if bad == "AQI=" {
                assert_eq!(&decode_wake_pcm_b64(bad).unwrap()[..], &[1, 2]);
            } else {
                assert!(decode_wake_pcm_b64(bad).is_err(), "phải từ chối {bad}");
            }
        }

        let too_big = "AAAA".repeat((MAX_WAKE_PCM_BYTES / 3) + 4);
        assert!(decode_wake_pcm_b64(&too_big).is_err());
    }

    #[test]
    fn validate_filename_and_threshold_reject_bad_inputs() {
        assert_eq!(
            validate_wake_filename("wake_liva_en_v3.onnx").unwrap(),
            "wake_liva_en_v3.onnx"
        );
        for bad in [
            "",
            "../evil.onnx",
            "a/b.onnx",
            "a\\b.onnx",
            "x.bin",
            ".hidden.onnx",
        ] {
            assert!(validate_wake_filename(bad).is_err(), "phải từ chối {bad}");
        }
        assert!(validate_wake_threshold(0.58).is_ok());
        assert!(validate_wake_threshold(0.29).is_err());
        assert!(validate_wake_threshold(0.96).is_err());
        assert!(validate_wake_threshold(f32::NAN).is_err());
    }
}
