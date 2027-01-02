//! Máy trạng thái chế độ ngoại tuyến cục bộ, quản lý sidecar ASR stdin/stdout (Phương án A — K109)
//! và bộ thực thi 3 lệnh cục bộ (`GetTime`, `Volume` qua `wpctl`, `Timer` cục bộ — K252).
//!
//! Bất biến an ninh & riêng tư:
//! - `#![forbid(unsafe_code)]` kế thừa từ crate gốc, 0 mở cổng mạng, 0 gọi shell (`sh -c` / `cmd /C`).
//! - Mặc định TẮT (`OfflineAsrConfig::default().is_enabled() == false`): không cấu hình sidecar thì
//!   hành vi cầu nối không đổi 100%.
//! - Fail-closed SHA-256 thư mục model trước khi `spawn`: thiếu hash, sai định dạng, sai hash,
//!   thư mục rỗng hoặc symlink thoát thư mục gốc đều bị từ chối tuyệt đối.
//! - Môi trường con bị dọn sạch (`env_clear()`), chỉ truyền lại tối thiểu `PATH`/`LANG` (không rò
//!   `LIVA_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN` hay token phiên).
//! - Khi `MicMuteState::Muted`: dừng ngay sidecar và bỏ mọi khung âm thanh `MIC_IN`.
//! - Khi PC nối lại (`ConnectionState::Connected`): cho lệnh đang xử lý hoàn tất tối đa `drain_timeout`
//!   (mặc định 3 s) rồi tắt hẳn sidecar (reap tiến trình thật), nhưng giữ hẹn giờ cục bộ tiếp tục chạy.

use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::mute::MicMuteState;
use crate::offline_command::{
    MAX_TIMER_SECS, MAX_VOLUME_PERCENT, MIN_TIMER_SECS, MIN_VOLUME_PERCENT, OfflineCommand,
    TimerCommand, VolumeCommand, parse_offline_command,
};
use crate::protocol::{BridgeControlEvent, ConnectionState};
use crate::upstream::DownstreamPacket;

/// Ngưỡng mất kết nối liên tục mặc định trước khi bật chế độ cục bộ (K109 §4: ≥ 30 s).
pub const DEFAULT_OFFLINE_GRACE: Duration = Duration::from_secs(30);

/// Ngưỡng khởi động lạnh khi PC đang tắt sẵn (K109 §4: ≤ 20 s).
pub const DEFAULT_COLD_BOOT_GRACE: Duration = Duration::from_secs(20);

/// Thời gian tối đa chờ hoàn tất lệnh cục bộ đang chạy khi PC nối lại (K109 §4: ≤ 3 s).
pub const DEFAULT_OFFLINE_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Múi giờ mặc định (UTC+7 — giờ Việt Nam ICT, tính bằng phút).
pub const DEFAULT_OFFLINE_TZ_OFFSET_MINUTES: i32 = 7 * 60;

/// Độ dài tối đa một dòng JSON từ stdout sidecar (4 KiB — chống DoS bộ nhớ).
pub const MAX_SIDECAR_LINE_BYTES: usize = 4096;

/// Giới hạn số tệp khi băm SHA-256 thư mục model (chống bùng nổ tệp nhỏ).
pub const MAX_MODEL_DIR_FILES: usize = 2048;

/// Giới hạn tổng dung lượng băm SHA-256 thư mục model (512 MiB).
pub const MAX_MODEL_DIR_BYTES: u64 = 512 * 1024 * 1024;

/// Kích thước hàng đợi khung PCM16 đẩy vào sidecar (bỏ khung cũ khi đầy, không chặn WS).
pub const OFFLINE_AUDIO_CHANNEL_CAPACITY: usize = 64;

/// Số lần tối đa tự khởi chạy lại sidecar trong `DEFAULT_OFFLINE_RESTART_WINDOW` (KA90 / N94).
pub const DEFAULT_OFFLINE_MAX_RESTARTS: usize = 3;

/// Cửa sổ thời gian đếm số lần khởi chạy lại sidecar (10 phút — KA90 / N94).
pub const DEFAULT_OFFLINE_RESTART_WINDOW: Duration = Duration::from_secs(600);

/// Giãn cách mặc định giữa các lần khởi chạy lại sidecar (lần 1/2/3).
pub const DEFAULT_OFFLINE_RESTART_BACKOFFS: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(15),
];

/// Kích thước kênh chuyển dòng JSON đầy đủ từ tác vụ đọc stdout sidecar về vòng điều khiển.
const SIDECAR_LINE_CHANNEL_CAPACITY: usize = 16;

/// Thời gian chờ ngắn cho sidecar thoát hợp tác sau khi đóng stdin trước khi gửi SIGKILL.
const GRACEFUL_EXIT_WAIT: Duration = Duration::from_millis(250);

/// Chu kỳ kiểm tra ngưỡng thời gian mất nối khi không có sự kiện mới.
const STATE_TICK_INTERVAL: Duration = Duration::from_millis(50);

/// Hạn mỗi lệnh con `wpctl` khi chỉnh âm lượng trực tiếp (dùng chung `health::AUDIO_PROBE_CMD_TIMEOUT`).
pub const WPCTL_VOLUME_CMD_TIMEOUT: Duration = crate::health::AUDIO_PROBE_CMD_TIMEOUT;

/// Hạn ngắn cho mỗi lần ghi khung PCM16 vào stdin sidecar ASR ngoại tuyến.
pub const DEFAULT_OFFLINE_STDIN_WRITE_TIMEOUT: Duration = Duration::from_millis(500);

/// Lỗi xác thực / vận hành chế độ ngoại tuyến cục bộ.
#[derive(Debug, Error)]
pub enum OfflineError {
    #[error("cấu hình sidecar ngoại tuyến chưa đầy đủ: {0}")]
    InvalidConfig(String),
    #[error("lỗi đọc thư mục model ngoại tuyến: {0}")]
    ModelIo(#[from] std::io::Error),
    #[error("thư mục model ngoại tuyến rỗng hoặc không hợp lệ: {0}")]
    InvalidModelDir(String),
    #[error("sai mã băm SHA-256 thư mục model (mong đợi {expected}, thực tế {actual})")]
    ModelHashMismatch { expected: String, actual: String },
    #[error("không khởi chạy được tiến trình sidecar ASR: {0}")]
    SpawnFailed(String),
}

/// Cấu hình chế độ lệnh ngoại tuyến cục bộ (mặc định TẮT hoàn toàn).
#[derive(Debug, Clone)]
pub struct OfflineAsrConfig {
    /// Đường dẫn tệp thực thi sidecar ASR (nhận PCM16 16 kHz mono qua stdin, xuất JSON từng dòng qua stdout).
    /// `None` = TẮT hoàn toàn (mặc định).
    pub sidecar_bin: Option<PathBuf>,
    /// Tham số bổ sung truyền trực tiếp vào sidecar trước `--model-dir` (không qua shell).
    pub sidecar_args: Vec<String>,
    /// Đường dẫn thư mục model cục bộ (bắt buộc khi bật sidecar).
    pub model_dir: Option<PathBuf>,
    /// Mã băm SHA-256 (64 ký tự hex) bắt buộc của thư mục model — lệch là từ chối (fail-closed).
    pub model_sha256: Option<String>,
    /// Thời gian mất nối liên tục trước khi bật chế độ cục bộ sau khi đã từng nối PC (mặc định 30 s).
    pub offline_grace: Duration,
    /// Thời gian chờ khi khởi động lạnh mà PC đang tắt sẵn (mặc định 20 s).
    pub cold_boot_grace: Duration,
    /// Hạn tối đa cho lệnh đang chạy xong khi PC nối lại (mặc định 3 s).
    pub drain_timeout: Duration,
    /// Độ lệch múi giờ địa phương so với UTC tính bằng phút (mặc định +420 = UTC+7).
    pub tz_offset_minutes: i32,
    /// Ngưỡng độ tin cậy tối thiểu `[0.0, 1.0]` của dòng JSON từ sidecar (mặc định `0.0`).
    pub min_confidence: f32,
    /// Số lần tối đa tự khởi chạy lại sidecar trong `restart_window` (mặc định `3`).
    pub max_restarts: usize,
    /// Cửa sổ thời gian đếm lượt khởi chạy lại sidecar (mặc định 10 phút).
    pub restart_window: Duration,
    /// Giãn cách theo từng lần thử lại (vượt quá chiều dài thì lặp phần tử cuối).
    pub restart_backoffs: Vec<Duration>,
    /// Hạn ghi mỗi khung PCM16 vào stdin sidecar (mặc định 500 ms).
    pub stdin_write_timeout: Duration,
}

impl Default for OfflineAsrConfig {
    fn default() -> Self {
        Self {
            sidecar_bin: None,
            sidecar_args: Vec::new(),
            model_dir: None,
            model_sha256: None,
            offline_grace: DEFAULT_OFFLINE_GRACE,
            cold_boot_grace: DEFAULT_COLD_BOOT_GRACE,
            drain_timeout: DEFAULT_OFFLINE_DRAIN_TIMEOUT,
            tz_offset_minutes: DEFAULT_OFFLINE_TZ_OFFSET_MINUTES,
            min_confidence: 0.0,
            max_restarts: DEFAULT_OFFLINE_MAX_RESTARTS,
            restart_window: DEFAULT_OFFLINE_RESTART_WINDOW,
            restart_backoffs: DEFAULT_OFFLINE_RESTART_BACKOFFS.to_vec(),
            stdin_write_timeout: DEFAULT_OFFLINE_STDIN_WRITE_TIMEOUT,
        }
    }
}

impl OfflineAsrConfig {
    /// Trả `true` chỉ khi người dùng chủ động bật cờ `--offline-asr-sidecar`.
    pub fn is_enabled(&self) -> bool {
        self.sidecar_bin.is_some()
    }
}

/// Dòng JSON hợp đồng stdout của sidecar ASR (không phụ thuộc engine Vosk hay sherpa-onnx).
///
/// `confidence` bắt buộc phải có mặt và nằm trong `[0.0, 1.0]` (KA90 / N94).
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SidecarTranscriptLine {
    pub text: String,
    pub confidence: f32,
    #[serde(default)]
    pub decode_ms: u64,
}

/// Kiểm tra và phân tích cờ ngưỡng độ tin cậy tối thiểu `--offline-asr-min-confidence` (`[0.0, 1.0]`).
pub fn parse_offline_min_confidence(raw: &str) -> Result<f32, String> {
    let val: f32 = raw
        .trim()
        .parse()
        .map_err(|_| format!("ngưỡng độ tin cậy không phải số thực hợp lệ: {raw}"))?;
    if !val.is_finite() || !(0.0..=1.0).contains(&val) {
        return Err(format!(
            "ngưỡng độ tin cậy phải hữu hạn và nằm trong [0.0, 1.0], nhận {raw}"
        ));
    }
    Ok(val)
}

/// Trạng thái quan sát trực tiếp (atomic, lock-free) cho kiểm thử & chẩn đoán.
#[derive(Debug, Default)]
pub struct OfflineRuntimeTelemetry {
    active: AtomicBool,
    sidecar_pid: AtomicU32,
}

impl OfflineRuntimeTelemetry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    /// Trả PID hệ điều hành của tiến trình sidecar đang chạy (`None` nếu đang dừng).
    pub fn sidecar_pid(&self) -> Option<u32> {
        let pid = self.sidecar_pid.load(Ordering::Acquire);
        if pid == 0 { None } else { Some(pid) }
    }

    fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::Release);
    }

    fn set_sidecar_pid(&self, pid: Option<u32>) {
        self.sidecar_pid.store(pid.unwrap_or(0), Ordering::Release);
    }
}

/// Thời điểm đồng hồ địa phương dùng cho lệnh hỏi giờ ngoại tuyến.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalWallTime {
    pub year: i32,
    pub month: u8,
    pub day: u8,
    pub hour: u8,
    pub minute: u8,
    pub second: u8,
    pub unix_timestamp_secs: u64,
}

impl LocalWallTime {
    pub fn format_hm(&self) -> String {
        format!("{:02}:{:02}", self.hour, self.minute)
    }

    pub fn format_vietnamese_speech(&self) -> String {
        format!("Bây giờ là {} giờ {:02} phút.", self.hour, self.minute)
    }
}

/// Nguồn đọc giờ hệ thống trừu tượng hoá để tiêm đồng hồ tất định trong kiểm thử.
pub trait OfflineClock: Send + Sync + 'static {
    fn now_local(&self, tz_offset_minutes: i32) -> LocalWallTime;
}

/// Đồng hồ hệ thống chuẩn đọc từ `SystemTime::now()` (thuần Rust, 0 `unsafe`, 0 shell).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemOfflineClock;

impl OfflineClock for SystemOfflineClock {
    fn now_local(&self, tz_offset_minutes: i32) -> LocalWallTime {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        wall_time_from_unix_secs(secs, tz_offset_minutes)
    }
}

/// Quy đổi epoch giây UTC + độ lệch múi giờ (phút) sang ngày/giờ dương lịch (thuật toán Hinnant).
pub fn wall_time_from_unix_secs(unix_secs: u64, tz_offset_minutes: i32) -> LocalWallTime {
    let clamped_tz = tz_offset_minutes.clamp(-12 * 60, 14 * 60) as i64;
    let local_secs = (unix_secs as i64).saturating_add(clamped_tz * 60);
    let days = local_secs.div_euclid(86_400);
    let secs_of_day = local_secs.rem_euclid(86_400) as u32;
    let hour = (secs_of_day / 3600) as u8;
    let minute = ((secs_of_day % 3600) / 60) as u8;
    let second = (secs_of_day % 60) as u8;

    // Thuật toán Howard Hinnant đổi số ngày từ 1970-01-01 sang (năm, tháng, ngày).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;

    LocalWallTime {
        year,
        month: m as u8,
        day: d as u8,
        hour,
        minute,
        second,
        unix_timestamp_secs: unix_secs,
    }
}

/// Bộ thực thi chỉnh âm lượng loa hệ thống (tách biệt hoàn toàn với `MicMuteState`).
pub trait VolumeExecutor: Send + Sync + 'static {
    fn execute<'a>(
        &'a self,
        cmd: VolumeCommand,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;
}

/// Dựng danh sách tham số trực tiếp cho `wpctl` (KHÔNG qua shell), kẹp chặt mọi biên `0..=100`.
pub fn build_wpctl_args(cmd: VolumeCommand) -> Vec<String> {
    match cmd {
        VolumeCommand::SetPercent(pct) => {
            let clamped = pct.clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
            vec![
                "set-volume".to_string(),
                "-l".to_string(),
                "1.0".to_string(),
                "@DEFAULT_AUDIO_SINK@".to_string(),
                format!("{clamped}%"),
            ]
        }
        VolumeCommand::Delta(delta) => {
            let mag = delta
                .unsigned_abs()
                .clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
            let sign = if delta >= 0 { '+' } else { '-' };
            vec![
                "set-volume".to_string(),
                "-l".to_string(),
                "1.0".to_string(),
                "@DEFAULT_AUDIO_SINK@".to_string(),
                format!("{mag}%{sign}"),
            ]
        }
        VolumeCommand::SetOutputMute(muted) => vec![
            "set-mute".to_string(),
            "@DEFAULT_AUDIO_SINK@".to_string(),
            if muted { "1" } else { "0" }.to_string(),
        ],
    }
}

async fn run_wpctl_bounded(
    wpctl_bin: &Path,
    args: &[&str],
    capture_stdout: bool,
    timeout: Duration,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), String> {
    use tokio::io::AsyncReadExt;

    let subcmd = args.first().copied().unwrap_or("cmd");
    let mut cmd = Command::new(wpctl_bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(if capture_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("không gọi được wpctl {subcmd}: {err}"))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let wait_res = tokio::time::timeout(timeout, async {
        let out_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stdout_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };
        let err_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stderr_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };
        let (status_res, stdout, stderr) = tokio::join!(child.wait(), out_fut, err_fut);
        status_res.map(|status| (status, stdout, stderr))
    })
    .await;

    match wait_res {
        Ok(Ok(tuple)) => Ok(tuple),
        Ok(Err(err)) => Err(format!("không gọi được wpctl {subcmd}: {err}")),
        Err(_) => {
            drop(stdout_pipe);
            drop(stderr_pipe);
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(format!("wpctl {subcmd} quá hạn sau {timeout:?}"))
        }
    }
}

/// Kiểm tra sink mặc định hiện tại là ReSpeaker XVF3800 bằng đúng quy tắc dùng chung với
/// `/health` (`health::parse_wpctl_inspect_value` + `health::is_xvf3800_sink`) trước khi
/// chỉnh âm lượng (KA87 / N89 phần 3). Giữ gọn tại đây để dễ chuyển sang tiến trình phiên người dùng.
async fn ensure_default_sink_is_xvf3800(wpctl_bin: &Path, timeout: Duration) -> Result<(), String> {
    let (status, stdout_bytes, _stderr) = run_wpctl_bounded(
        wpctl_bin,
        &["inspect", "@DEFAULT_AUDIO_SINK@"],
        true,
        timeout,
    )
    .await
    .map_err(|err| format!("từ chối chỉnh âm lượng: {err}"))?;
    if !status.success() {
        return Err(format!(
            "từ chối chỉnh âm lượng: không dò được sink mặc định qua wpctl (exit {:?})",
            status.code()
        ));
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let sink_name =
        crate::health::parse_wpctl_inspect_value(&stdout, "node.name").ok_or_else(|| {
            "từ chối chỉnh âm lượng: không đọc được node.name của sink mặc định".to_string()
        })?;
    if !crate::health::is_xvf3800_sink(Some(sink_name.as_str())) {
        return Err(format!(
            "từ chối chỉnh âm lượng: sink mặc định '{sink_name}' không phải ReSpeaker XVF3800"
        ));
    }
    Ok(())
}

/// Chạy một lệnh âm lượng bằng `wpctl_bin` với hạn giờ riêng cho từng lệnh con (`inspect` và `set-*`).
pub(crate) async fn execute_volume_with_wpctl_with_timeout(
    wpctl_bin: &Path,
    cmd: VolumeCommand,
    timeout: Duration,
) -> Result<String, String> {
    ensure_default_sink_is_xvf3800(wpctl_bin, timeout).await?;
    let args = build_wpctl_args(cmd);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (status, _stdout, stderr_bytes) =
        run_wpctl_bounded(wpctl_bin, &arg_refs, false, timeout).await?;
    if status.success() {
        Ok(format_volume_result_text(cmd))
    } else {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        Err(format!(
            "wpctl thoát lỗi ({:?}): {}",
            status.code(),
            stderr.trim()
        ))
    }
}

/// Chạy một lệnh âm lượng bằng `wpctl_bin` (không qua shell) sau khi qua cổng chặn sink XVF3800.
/// Đây là phần chạy THẬT, chỉ được gọi trong tiến trình có PipeWire của phiên người dùng
/// (`session_audio` helper, N89 phần 2); bridge hệ thống gọi nó qua `SessionAudioVolumeExecutor`.
pub(crate) async fn execute_volume_with_wpctl(
    wpctl_bin: &Path,
    cmd: VolumeCommand,
) -> Result<String, String> {
    execute_volume_with_wpctl_with_timeout(wpctl_bin, cmd, WPCTL_VOLUME_CMD_TIMEOUT).await
}

/// Bộ thực thi âm lượng gọi TRỰC TIẾP `wpctl` trong chính tiến trình này, không qua shell.
/// Chỉ đúng khi tiến trình đang chạy trong phiên người dùng có PipeWire; bridge hệ thống
/// (`User=liva`, `ProtectHome=true`) không với tới PipeWire đó nên dùng `SessionAudioVolumeExecutor`.
#[derive(Debug, Default, Clone, Copy)]
pub struct WpctlVolumeExecutor;

impl VolumeExecutor for WpctlVolumeExecutor {
    fn execute<'a>(
        &'a self,
        cmd: VolumeCommand,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move { execute_volume_with_wpctl(Path::new("wpctl"), cmd).await })
    }
}

pub fn format_volume_result_text(cmd: VolumeCommand) -> String {
    match cmd {
        VolumeCommand::SetPercent(pct) => {
            let clamped = pct.clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
            format!("Đã đặt âm lượng loa {clamped}%.")
        }
        VolumeCommand::Delta(d) if d >= 0 => {
            let mag = d
                .unsigned_abs()
                .clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
            format!("Đã tăng âm lượng thêm {mag}%.")
        }
        VolumeCommand::Delta(d) => {
            let mag = d
                .unsigned_abs()
                .clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
            format!("Đã giảm âm lượng đi {mag}%.")
        }
        VolumeCommand::SetOutputMute(true) => "Đã tắt tiếng loa.".to_string(),
        VolumeCommand::SetOutputMute(false) => "Đã bật tiếng loa.".to_string(),
    }
}

/// Kiểm tra chuỗi SHA-256 đúng 64 ký tự hex ASCII và chuẩn hoá về chữ thường.
pub fn normalize_sha256_hex(raw: &str) -> Result<String, OfflineError> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OfflineError::InvalidConfig(
            "model_sha256 phải gồm đúng 64 ký tự hex".to_string(),
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Tính mã băm SHA-256 tất định cho toàn bộ tệp thường trong `model_dir` (chặn symlink thoát gốc).
pub fn compute_model_dir_sha256(model_dir: &Path) -> Result<String, OfflineError> {
    let canon_root = std::fs::canonicalize(model_dir)?;
    if !canon_root.is_dir() {
        return Err(OfflineError::InvalidModelDir(format!(
            "{} không phải thư mục",
            model_dir.display()
        )));
    }

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    collect_model_files(&canon_root, &canon_root, &mut files)?;
    if files.is_empty() {
        return Err(OfflineError::InvalidModelDir(
            "thư mục model không chứa tệp nào".to_string(),
        ));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hasher = Sha256::new();
    let mut total_bytes: u64 = 0;
    for (rel_posix, abs_path) in files {
        let meta = std::fs::metadata(&abs_path)?;
        let file_len = meta.len();
        total_bytes = total_bytes.saturating_add(file_len);
        if total_bytes > MAX_MODEL_DIR_BYTES {
            return Err(OfflineError::InvalidModelDir(format!(
                "thư mục model vượt giới hạn {MAX_MODEL_DIR_BYTES} byte"
            )));
        }
        hasher.update(rel_posix.as_bytes());
        hasher.update([0u8]);
        hasher.update(file_len.to_le_bytes());

        let mut reader = std::fs::File::open(&abs_path)?;
        let mut buf = [0u8; 16 * 1024];
        loop {
            let n = std::io::Read::read(&mut reader, &mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    }

    Ok(hex::encode(hasher.finalize()))
}

fn collect_model_files(
    canon_root: &Path,
    current: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), OfflineError> {
    for entry_res in std::fs::read_dir(current)? {
        let entry = entry_res?;
        let path = entry.path();
        let sym_meta = std::fs::symlink_metadata(&path)?;
        let canon = std::fs::canonicalize(&path)?;
        if !canon.starts_with(canon_root) {
            return Err(OfflineError::InvalidModelDir(format!(
                "phát hiện symlink thoát ngoài thư mục model: {}",
                path.display()
            )));
        }
        if sym_meta.file_type().is_symlink() && canon.is_dir() {
            return Err(OfflineError::InvalidModelDir(format!(
                "không cho phép symlink thư mục trong model_dir: {}",
                path.display()
            )));
        }
        if canon.is_dir() {
            collect_model_files(canon_root, &canon, out)?;
        } else if canon.is_file() {
            if out.len() >= MAX_MODEL_DIR_FILES {
                return Err(OfflineError::InvalidModelDir(format!(
                    "số tệp trong model_dir vượt trần {MAX_MODEL_DIR_FILES}"
                )));
            }
            let rel = canon.strip_prefix(canon_root).map_err(|_| {
                OfflineError::InvalidModelDir("không tách được đường dẫn tương đối".to_string())
            })?;
            let rel_posix = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push((rel_posix, canon));
        }
    }
    Ok(())
}

/// Xác minh SHA-256 thư mục model theo hằng thời gian (`ConstantTimeEq`), fail-closed khi sai lệch.
pub fn verify_model_dir_sha256(
    model_dir: &Path,
    expected_hex: &str,
) -> Result<String, OfflineError> {
    let expected = normalize_sha256_hex(expected_hex)?;
    let actual = compute_model_dir_sha256(model_dir)?;
    if bool::from(actual.as_bytes().ct_eq(expected.as_bytes())) {
        Ok(actual)
    } else {
        Err(OfflineError::ModelHashMismatch { expected, actual })
    }
}

/// Máy trạng thái thuần (K109 §4) quyết định thời điểm bật/tắt chế độ ngoại tuyến cục bộ.
#[derive(Debug, Clone)]
pub struct OfflineModeMachine {
    offline_grace: Duration,
    cold_boot_grace: Duration,
    has_ever_connected: bool,
    disconnected_since: Option<Instant>,
    active: bool,
}

impl OfflineModeMachine {
    pub fn new(offline_grace: Duration, cold_boot_grace: Duration, start_at: Instant) -> Self {
        Self {
            offline_grace,
            cold_boot_grace,
            has_ever_connected: false,
            disconnected_since: Some(start_at),
            active: false,
        }
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    /// Cập nhật trạng thái kết nối + nút tắt mic tại thời điểm `now`.
    /// Trả về `Some(true)` khi chuyển sang BẬT cục bộ, `Some(false)` khi chuyển sang TẮT cục bộ.
    pub fn evaluate(
        &mut self,
        conn: ConnectionState,
        mic_muted: bool,
        now: Instant,
    ) -> Option<bool> {
        let prev = self.active;

        if conn == ConnectionState::Connected {
            self.has_ever_connected = true;
            self.disconnected_since = None;
            self.active = false;
            return if prev != self.active {
                Some(self.active)
            } else {
                None
            };
        }

        if mic_muted {
            self.active = false;
            // Khi đang tắt mic không tích luỹ đếm ngược để bật lén ngay khi bỏ mute nếu mới vừa mất nối.
            self.disconnected_since = Some(now);
            return if prev != self.active {
                Some(self.active)
            } else {
                None
            };
        }

        if conn == ConnectionState::Pairing {
            self.active = false;
            return if prev != self.active {
                Some(self.active)
            } else {
                None
            };
        }

        let since = *self.disconnected_since.get_or_insert(now);
        let threshold = if self.has_ever_connected {
            self.offline_grace
        } else {
            self.cold_boot_grace
        };
        if now.saturating_duration_since(since) >= threshold {
            self.active = true;
        }

        if prev != self.active {
            Some(self.active)
        } else {
            None
        }
    }
}

/// Trạng thái bộ hẹn giờ cục bộ — sống độc lập với tiến trình sidecar (vẫn chạy tiếp khi PC nối lại).
#[derive(Debug, Default)]
pub struct LocalTimerState {
    deadline: Option<Instant>,
    ringing: bool,
}

impl LocalTimerState {
    pub fn next_deadline(&self) -> Option<Instant> {
        if self.ringing { None } else { self.deadline }
    }

    pub fn is_running(&self) -> bool {
        self.deadline.is_some() && !self.ringing
    }

    pub fn is_ringing(&self) -> bool {
        self.ringing
    }

    pub fn remaining_secs(&self, now: Instant) -> Option<u32> {
        let dl = self.deadline?;
        if dl <= now {
            Some(0)
        } else {
            let rem = dl.saturating_duration_since(now);
            Some(rem.as_secs().min(u32::MAX as u64) as u32)
        }
    }

    pub fn handle_command(&mut self, cmd: TimerCommand, now: Instant) -> BridgeControlEvent {
        match cmd {
            TimerCommand::Set { duration_secs } => {
                let clamped = duration_secs.clamp(MIN_TIMER_SECS, MAX_TIMER_SECS);
                let replaced = self.deadline.is_some() || self.ringing;
                self.deadline = Some(now + Duration::from_secs(u64::from(clamped)));
                self.ringing = false;
                let text = if replaced {
                    format!(
                        "Đã thay hẹn giờ cũ bằng hẹn giờ cục bộ {}.",
                        format_duration_vi(clamped)
                    )
                } else {
                    format!("Đã đặt hẹn giờ cục bộ {}.", format_duration_vi(clamped))
                };
                BridgeControlEvent::OfflineCommandResult {
                    kind: "timer".to_string(),
                    ok: true,
                    text,
                    spoken_time_hm: None,
                    unix_timestamp_secs: None,
                    volume_percent: None,
                    timer_remaining_secs: Some(clamped),
                    timer_state: Some("running".to_string()),
                }
            }
            TimerCommand::Query => {
                if self.ringing {
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: true,
                        text: "Hẹn giờ cục bộ đang kêu.".to_string(),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: Some(0),
                        timer_state: Some("ringing".to_string()),
                    }
                } else if let Some(rem) = self.remaining_secs(now) {
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: true,
                        text: format!("Hẹn giờ cục bộ còn {}.", format_duration_vi(rem)),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: Some(rem),
                        timer_state: Some("running".to_string()),
                    }
                } else {
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: true,
                        text: "Hiện không có hẹn giờ cục bộ nào.".to_string(),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: None,
                        timer_state: Some("idle".to_string()),
                    }
                }
            }
            TimerCommand::Cancel => {
                let had = self.deadline.is_some() || self.ringing;
                self.deadline = None;
                self.ringing = false;
                BridgeControlEvent::OfflineCommandResult {
                    kind: "timer".to_string(),
                    ok: true,
                    text: if had {
                        "Đã huỷ hẹn giờ cục bộ.".to_string()
                    } else {
                        "Không có hẹn giờ cục bộ để huỷ.".to_string()
                    },
                    spoken_time_hm: None,
                    unix_timestamp_secs: None,
                    volume_percent: None,
                    timer_remaining_secs: None,
                    timer_state: Some("cancelled".to_string()),
                }
            }
            TimerCommand::DismissAlarm => {
                if self.ringing {
                    self.deadline = None;
                    self.ringing = false;
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: true,
                        text: "Đã tắt chuông hẹn giờ cục bộ.".to_string(),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: Some(0),
                        timer_state: Some("dismissed".to_string()),
                    }
                } else if let Some(rem) = self.remaining_secs(now) {
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: false,
                        text: format!(
                            "Không có chuông nào đang reo; hẹn giờ cục bộ vẫn còn {}.",
                            format_duration_vi(rem)
                        ),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: Some(rem),
                        timer_state: Some("running".to_string()),
                    }
                } else {
                    BridgeControlEvent::OfflineCommandResult {
                        kind: "timer".to_string(),
                        ok: false,
                        text: "Hiện không có chuông nào đang reo.".to_string(),
                        spoken_time_hm: None,
                        unix_timestamp_secs: None,
                        volume_percent: None,
                        timer_remaining_secs: None,
                        timer_state: Some("idle".to_string()),
                    }
                }
            }
        }
    }

    pub fn trigger_expired(&mut self) -> BridgeControlEvent {
        self.deadline = None;
        self.ringing = true;
        BridgeControlEvent::OfflineCommandResult {
            kind: "timer".to_string(),
            ok: true,
            text: "Hết giờ hẹn cục bộ!".to_string(),
            spoken_time_hm: None,
            unix_timestamp_secs: None,
            volume_percent: None,
            timer_remaining_secs: Some(0),
            timer_state: Some("ringing".to_string()),
        }
    }
}

fn format_duration_vi(secs: u32) -> String {
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    let mut parts = Vec::new();
    if h > 0 {
        parts.push(format!("{h} giờ"));
    }
    if m > 0 {
        parts.push(format!("{m} phút"));
    }
    if s > 0 || parts.is_empty() {
        parts.push(format!("{s} giây"));
    }
    parts.join(" ")
}

/// Handle nội bộ cho một tiến trình sidecar ASR đang sống.
///
/// Việc đọc stdout chạy trong một tác vụ riêng giữ `BufReader` và bộ đệm tới hết dòng,
/// gửi từng dòng hoàn chỉnh qua kênh có biên `line_rx` để `tokio::select!` không bao giờ
/// huỷ giữa chừng và làm mất phần đầu dòng JSON (KA90 / N94).
struct RunningSidecar {
    child: Child,
    stdin: Option<ChildStdin>,
    line_rx: mpsc::Receiver<std::io::Result<String>>,
    reader_task: tokio::task::JoinHandle<()>,
    pid: Option<u32>,
}

fn spawn_stdout_reader(
    stdout: ChildStdout,
) -> (
    mpsc::Receiver<std::io::Result<String>>,
    tokio::task::JoinHandle<()>,
) {
    let (line_tx, line_rx) = mpsc::channel(SIDECAR_LINE_CHANNEL_CAPACITY);
    let task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::with_capacity(512);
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

impl RunningSidecar {
    async fn spawn_verified(cfg: &OfflineAsrConfig) -> Result<Self, OfflineError> {
        let bin = cfg.sidecar_bin.clone().ok_or_else(|| {
            OfflineError::InvalidConfig("thiếu đường dẫn --offline-asr-sidecar".to_string())
        })?;
        let model_dir = cfg.model_dir.clone().ok_or_else(|| {
            OfflineError::InvalidConfig("thiếu --offline-asr-model-dir".to_string())
        })?;
        let expected_sha = cfg.model_sha256.clone().ok_or_else(|| {
            OfflineError::InvalidConfig(
                "thiếu --offline-asr-model-sha256 (fail-closed bắt buộc)".to_string(),
            )
        })?;

        // Fail-closed: xác minh SHA-256 thư mục model + đường dẫn tệp thực thi trong blocking pool
        // trước khi tạo bất kỳ tiến trình con nào.
        let (canon_bin, canon_model_dir) = tokio::task::spawn_blocking(move || {
            let canon_bin = std::fs::canonicalize(&bin).map_err(|err| {
                OfflineError::InvalidConfig(format!(
                    "không đọc được đường dẫn sidecar {}: {err}",
                    bin.display()
                ))
            })?;
            if !canon_bin.is_file() {
                return Err(OfflineError::InvalidConfig(format!(
                    "sidecar {} không phải tệp thực thi hợp lệ",
                    canon_bin.display()
                )));
            }
            let _verified_hash = verify_model_dir_sha256(&model_dir, &expected_sha)?;
            let canon_model_dir = std::fs::canonicalize(&model_dir)?;
            Ok::<_, OfflineError>((canon_bin, canon_model_dir))
        })
        .await
        .map_err(|err| OfflineError::SpawnFailed(format!("lỗi tác vụ băm model: {err}")))??;

        let mut cmd = Command::new(&canon_bin);
        cmd.args(&cfg.sidecar_args)
            .arg("--model-dir")
            .arg(&canon_model_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env_clear();

        // Chỉ giữ các biến môi trường tối thiểu không chứa bí mật của LIVA.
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
            .map_err(|err| OfflineError::SpawnFailed(err.to_string()))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| {
            OfflineError::SpawnFailed("không lấy được stdout của sidecar".to_string())
        })?;

        let (line_rx, reader_task) = spawn_stdout_reader(stdout);

        Ok(Self {
            child,
            stdin,
            line_rx,
            reader_task,
            pid,
        })
    }

    /// Lỗi (kể cả quá hạn) có thể để lại khung ghi dở làm lệch luồng byte, nên bên gọi phải thu hồi sidecar.
    async fn write_pcm16(&mut self, pcm: &[u8], timeout: Duration) -> std::io::Result<()> {
        if let Some(ref mut stdin) = self.stdin {
            tokio::time::timeout(timeout, async {
                stdin.write_all(pcm).await?;
                stdin.flush().await
            })
            .await
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))??;
        }
        Ok(())
    }

    /// Đóng stdin để báo kết thúc luồng âm thanh, chờ tối đa `drain_limit` (<= 3 s) cho lệnh
    /// đang giải mã hoàn tất (nếu `allow_drain` và mic chưa bị mute), rồi thu hồi tiến trình thật.
    #[allow(clippy::too_many_arguments)]
    async fn stop_and_reap(
        mut self,
        wait_limit: Duration,
        allow_drain: bool,
        cfg: &OfflineAsrConfig,
        mic_mute: &MicMuteState,
        clock: &dyn OfflineClock,
        volume_exec: &dyn VolumeExecutor,
        timer: &mut LocalTimerState,
        downstream_tx: &broadcast::Sender<DownstreamPacket>,
    ) {
        // Đóng stdin trước để sidecar hợp tác chốt câu cuối và tự thoát sạch.
        drop(self.stdin.take());
        let deadline = Instant::now() + wait_limit.min(DEFAULT_OFFLINE_DRAIN_TIMEOUT);

        if allow_drain && !mic_mute.is_muted() {
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() || mic_mute.is_muted() {
                    break;
                }
                match tokio::time::timeout(remaining, self.line_rx.recv()).await {
                    Ok(Some(Ok(line))) => {
                        if !mic_mute.is_muted() {
                            let _ = handle_sidecar_transcript(
                                &line,
                                cfg.min_confidence,
                                cfg.tz_offset_minutes,
                                clock,
                                volume_exec,
                                timer,
                                downstream_tx,
                            )
                            .await;
                        }
                    }
                    Ok(None) | Ok(Some(Err(_))) | Err(_) => break,
                }
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero()
            || tokio::time::timeout(remaining, self.child.wait())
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

/// Đọc một dòng JSON giới hạn độ dài từ stdout sidecar; trả `Ok(None)` khi EOF.
async fn read_bounded_line(
    reader: &mut BufReader<ChildStdout>,
    buf: &mut Vec<u8>,
) -> std::io::Result<Option<String>> {
    buf.clear();
    let mut chunk = [0u8; 1];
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
                let room = MAX_SIDECAR_LINE_BYTES.saturating_sub(buf.len());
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
                let room = MAX_SIDECAR_LINE_BYTES.saturating_sub(buf.len());
                if available.len() > room {
                    truncated = true;
                } else {
                    buf.extend_from_slice(available);
                }
            }
            let len = available.len();
            reader.consume(len);
        }
        let _ = &mut chunk;
    }

    if truncated {
        warn!(
            max = MAX_SIDECAR_LINE_BYTES,
            "bỏ qua dòng stdout sidecar vượt trần độ dài"
        );
        return Ok(Some(String::new()));
    }
    let s = String::from_utf8_lossy(buf).trim().to_string();
    Ok(Some(s))
}

fn connection_from_status(ev: &BridgeControlEvent) -> ConnectionState {
    match ev {
        BridgeControlEvent::Status { connection, .. } => *connection,
        _ => ConnectionState::Connecting,
    }
}

/// Thực thi một bản ghi nhận dạng giọng từ sidecar: phân tích qua `parse_offline_command`,
/// bỏ qua câu ngoài miền, hoặc chạy đúng 1 trong 3 lệnh cục bộ và phát sự kiện xuống `cup.html`.
pub async fn handle_sidecar_transcript(
    line: &str,
    min_confidence: f32,
    tz_offset_minutes: i32,
    clock: &dyn OfflineClock,
    volume_exec: &dyn VolumeExecutor,
    timer: &mut LocalTimerState,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
) -> Option<OfflineCommand> {
    if line.is_empty() {
        return None;
    }
    let parsed_json: SidecarTranscriptLine = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => {
            debug!(error = %err, "bỏ qua dòng JSON không hợp lệ từ sidecar ASR");
            return None;
        }
    };
    if !parsed_json.confidence.is_finite()
        || parsed_json.confidence < 0.0
        || parsed_json.confidence > 1.0
        || !min_confidence.is_finite()
        || parsed_json.confidence < min_confidence
    {
        return None;
    }

    // Nối trực tiếp với bộ phân tích lệnh tiếng Việt ngoại tuyến (K89 / K106).
    let cmd = parse_offline_command(&parsed_json.text)?;

    let event = match cmd {
        OfflineCommand::GetTime => {
            let now = clock.now_local(tz_offset_minutes);
            BridgeControlEvent::OfflineCommandResult {
                kind: "get_time".to_string(),
                ok: true,
                text: now.format_vietnamese_speech(),
                spoken_time_hm: Some(now.format_hm()),
                unix_timestamp_secs: Some(now.unix_timestamp_secs),
                volume_percent: None,
                timer_remaining_secs: None,
                timer_state: None,
            }
        }
        OfflineCommand::Volume(vcmd) => {
            let clamped_pct = match vcmd {
                VolumeCommand::SetPercent(p) => {
                    Some(p.clamp(MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT))
                }
                _ => None,
            };
            match volume_exec.execute(vcmd).await {
                Ok(msg) => BridgeControlEvent::OfflineCommandResult {
                    kind: "volume".to_string(),
                    ok: true,
                    text: msg,
                    spoken_time_hm: None,
                    unix_timestamp_secs: None,
                    volume_percent: clamped_pct,
                    timer_remaining_secs: None,
                    timer_state: None,
                },
                Err(err) => BridgeControlEvent::OfflineCommandResult {
                    kind: "volume".to_string(),
                    ok: false,
                    text: err,
                    spoken_time_hm: None,
                    unix_timestamp_secs: None,
                    volume_percent: clamped_pct,
                    timer_remaining_secs: None,
                    timer_state: None,
                },
            }
        }
        OfflineCommand::Timer(tcmd) => timer.handle_command(tcmd, Instant::now()),
    };

    let _ = downstream_tx.send(DownstreamPacket::Control(event));
    Some(cmd)
}

/// Phân loại lỗi khởi chạy sidecar vĩnh viễn (chặn cả phiên, không thử lại).
fn permanent_offline_error_reason(err: &OfflineError) -> Option<&'static str> {
    match err {
        OfflineError::ModelHashMismatch { .. } => Some("model_hash_mismatch"),
        OfflineError::InvalidModelDir(_) => Some("invalid_model_dir"),
        OfflineError::InvalidConfig(_) => Some("invalid_config"),
        _ => None,
    }
}

fn restart_backoff(backoffs: &[Duration], attempt_idx: usize) -> Duration {
    backoffs
        .get(attempt_idx)
        .copied()
        .or_else(|| backoffs.last().copied())
        .unwrap_or(Duration::from_secs(1))
}

/// Xả bỏ toàn bộ PCM16 cũ tích lại khi sidecar chết hoặc đang xác minh model.
fn drain_stale_pcm(audio_rx: &mut mpsc::Receiver<Bytes>) {
    while audio_rx.try_recv().is_ok() {}
}

/// Theo dõi hạn mức tự khởi chạy lại sidecar trong cửa sổ trượt `restart_window` (KA90 / N94).
#[derive(Debug, Default)]
struct RestartTracker {
    attempts: VecDeque<Instant>,
    pending_at: Option<Instant>,
    crash_blocked: bool,
}

impl RestartTracker {
    fn reset_for_transition(&mut self) {
        self.attempts.clear();
        self.pending_at = None;
        self.crash_blocked = false;
    }

    /// Ghi nhận một lần sidecar thoát hoặc lỗi khởi chạy tạm thời.
    /// Trả `Some(delay)` nếu còn lượt để hẹn thử lại; trả `None` nếu đã hết lượt (`sidecar_crashed`).
    fn record_failure(&mut self, cfg: &OfflineAsrConfig, now: Instant) -> Option<Duration> {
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

#[allow(clippy::too_many_arguments)]
async fn try_spawn_sidecar(
    cfg: &OfflineAsrConfig,
    mic_mute: &MicMuteState,
    status_rx: &watch::Receiver<BridgeControlEvent>,
    audio_rx: &mut mpsc::Receiver<Bytes>,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    clock: &dyn OfflineClock,
    volume_exec: &dyn VolumeExecutor,
    timer: &mut LocalTimerState,
    telemetry: &OfflineRuntimeTelemetry,
    sidecar: &mut Option<RunningSidecar>,
    hash_failed_for_session: &mut bool,
    restarts: &mut RestartTracker,
) {
    match RunningSidecar::spawn_verified(cfg).await {
        Ok(proc_handle) => {
            // Chặn cuộc đua nếu mic bị tắt hoặc PC vừa nối lại trong lúc đang băm model.
            if mic_mute.is_muted()
                || connection_from_status(&status_rx.borrow()) == ConnectionState::Connected
            {
                proc_handle
                    .stop_and_reap(
                        GRACEFUL_EXIT_WAIT,
                        false,
                        cfg,
                        mic_mute,
                        clock,
                        volume_exec,
                        timer,
                        downstream_tx,
                    )
                    .await;
                telemetry.set_active(false);
                telemetry.set_sidecar_pid(None);
                return;
            }
            // Không đưa PCM16 tích tụ lúc sidecar chết hoặc đang băm model vào sidecar mới.
            drain_stale_pcm(audio_rx);
            let pid = proc_handle.pid;
            telemetry.set_active(true);
            telemetry.set_sidecar_pid(pid);
            info!(
                ?pid,
                "bật chế độ lệnh ngoại tuyến cục bộ (sidecar ASR đã chạy)"
            );
            *sidecar = Some(proc_handle);
            let _ = downstream_tx.send(DownstreamPacket::Control(
                BridgeControlEvent::OfflineModeStatus {
                    active: true,
                    sidecar_running: true,
                    reason: None,
                },
            ));
        }
        Err(err) => {
            telemetry.set_active(false);
            telemetry.set_sidecar_pid(None);
            if let Some(reason_code) = permanent_offline_error_reason(&err) {
                *hash_failed_for_session = true;
                restarts.pending_at = None;
                warn!(error = %err, reason = reason_code, "từ chối khởi chạy sidecar ASR ngoại tuyến (fail-closed)");
                let _ = downstream_tx.send(DownstreamPacket::Control(
                    BridgeControlEvent::OfflineModeStatus {
                        active: false,
                        sidecar_running: false,
                        reason: Some(reason_code.to_string()),
                    },
                ));
            } else if let Some(delay) = restarts.record_failure(cfg, Instant::now()) {
                warn!(
                    error = %err,
                    attempt = restarts.attempts.len(),
                    max_restarts = cfg.max_restarts,
                    delay_ms = delay.as_millis() as u64,
                    "khởi chạy sidecar ASR ngoại tuyến thất bại tạm thời, hẹn thử lại"
                );
                let _ = downstream_tx.send(DownstreamPacket::Control(
                    BridgeControlEvent::OfflineModeStatus {
                        active: false,
                        sidecar_running: false,
                        reason: Some("sidecar_spawn_failed".to_string()),
                    },
                ));
            } else {
                warn!(
                    error = %err,
                    max_restarts = cfg.max_restarts,
                    "hết lượt khởi chạy lại sidecar ASR ngoại tuyến sau lỗi khởi chạy"
                );
                let _ = downstream_tx.send(DownstreamPacket::Control(
                    BridgeControlEvent::OfflineModeStatus {
                        active: false,
                        sidecar_running: false,
                        reason: Some("sidecar_crashed".to_string()),
                    },
                ));
            }
        }
    }
}

/// Vòng điều khiển nền quản lý chế độ ngoại tuyến, vòng đời sidecar ASR và bộ hẹn giờ cục bộ.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_offline_controller(
    cfg: OfflineAsrConfig,
    mic_mute: Arc<MicMuteState>,
    mut status_rx: watch::Receiver<BridgeControlEvent>,
    mut audio_rx: mpsc::Receiver<Bytes>,
    downstream_tx: broadcast::Sender<DownstreamPacket>,
    clock: Arc<dyn OfflineClock>,
    volume_exec: Arc<dyn VolumeExecutor>,
    telemetry: Arc<OfflineRuntimeTelemetry>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut machine =
        OfflineModeMachine::new(cfg.offline_grace, cfg.cold_boot_grace, Instant::now());
    let mut timer = LocalTimerState::default();
    let mut sidecar: Option<RunningSidecar> = None;
    let mut hash_failed_for_session = false;
    let mut restarts = RestartTracker::default();
    let mut tick = tokio::time::interval(STATE_TICK_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        // Kiểm tra điều kiện tắt sạch.
        if *shutdown_rx.borrow() {
            break;
        }

        // Đánh giá chuyển trạng thái theo kết nối hiện hành + nút tắt mic.
        let conn = connection_from_status(&status_rx.borrow());
        let muted = mic_mute.is_muted();
        let now = Instant::now();

        if let Some(next_active) = machine.evaluate(conn, muted, now) {
            if next_active {
                restarts.reset_for_transition();
                if !hash_failed_for_session && sidecar.is_none() {
                    try_spawn_sidecar(
                        &cfg,
                        mic_mute.as_ref(),
                        &status_rx,
                        &mut audio_rx,
                        &downstream_tx,
                        clock.as_ref(),
                        volume_exec.as_ref(),
                        &mut timer,
                        telemetry.as_ref(),
                        &mut sidecar,
                        &mut hash_failed_for_session,
                        &mut restarts,
                    )
                    .await;
                }
            } else {
                // Tắt chế độ cục bộ (do nối lại PC hoặc nhấn nút tắt mic).
                telemetry.set_active(false);
                restarts.reset_for_transition();
                if let Some(proc_handle) = sidecar.take() {
                    let allow_drain = !muted && conn == ConnectionState::Connected;
                    let wait = if allow_drain {
                        cfg.drain_timeout.min(DEFAULT_OFFLINE_DRAIN_TIMEOUT)
                    } else {
                        GRACEFUL_EXIT_WAIT
                    };
                    proc_handle
                        .stop_and_reap(
                            wait,
                            allow_drain,
                            &cfg,
                            mic_mute.as_ref(),
                            clock.as_ref(),
                            volume_exec.as_ref(),
                            &mut timer,
                            &downstream_tx,
                        )
                        .await;
                    telemetry.set_sidecar_pid(None);
                    let reason = if muted {
                        "mic_muted"
                    } else if conn == ConnectionState::Connected {
                        "pc_connected"
                    } else {
                        "stopped"
                    };
                    info!(
                        reason,
                        "đã dừng sidecar ASR ngoại tuyến và thu hồi tiến trình"
                    );
                    let _ = downstream_tx.send(DownstreamPacket::Control(
                        BridgeControlEvent::OfflineModeStatus {
                            active: false,
                            sidecar_running: false,
                            reason: Some(reason.to_string()),
                        },
                    ));
                }
                if conn == ConnectionState::Connected {
                    hash_failed_for_session = false;
                }
            }
        } else if machine.is_active()
            && sidecar.is_none()
            && !hash_failed_for_session
            && !restarts.crash_blocked
            && restarts.pending_at.is_some_and(|at| Instant::now() >= at)
        {
            restarts.pending_at = None;
            try_spawn_sidecar(
                &cfg,
                mic_mute.as_ref(),
                &status_rx,
                &mut audio_rx,
                &downstream_tx,
                clock.as_ref(),
                volume_exec.as_ref(),
                &mut timer,
                telemetry.as_ref(),
                &mut sidecar,
                &mut hash_failed_for_session,
                &mut restarts,
            )
            .await;
        }

        // Chờ sự kiện tiếp theo: shutdown, status, timer hết hạn, audio PCM16, hoặc dòng từ kênh đọc stdout.
        let timer_sleep = async {
            if let Some(dl) = timer.next_deadline() {
                tokio::time::sleep_until(dl).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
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
                _ = timer_sleep => {
                    let ev = timer.trigger_expired();
                    let _ = downstream_tx.send(DownstreamPacket::Control(ev));
                }
                maybe_pcm = audio_rx.recv() => {
                    if let Some(pcm) = maybe_pcm {
                        if mic_mute.is_muted() {
                            drain_stale_pcm(&mut audio_rx);
                        } else if !pcm.is_empty()
                            && let Err(err) = proc_handle.write_pcm16(&pcm, cfg.stdin_write_timeout).await
                        {
                            let timed_out = err.kind() == std::io::ErrorKind::TimedOut;
                            warn!(
                                error = %err,
                                timed_out,
                                "ghi PCM16 vào stdin sidecar ASR ngoại tuyến lỗi/quá hạn; thu hồi sidecar"
                            );
                            if let Some(dead) = sidecar.take() {
                                dead.stop_and_reap(
                                    Duration::from_millis(50),
                                    false,
                                    &cfg,
                                    mic_mute.as_ref(),
                                    clock.as_ref(),
                                    volume_exec.as_ref(),
                                    &mut timer,
                                    &downstream_tx,
                                )
                                .await;
                            }
                            telemetry.set_sidecar_pid(None);
                            telemetry.set_active(false);
                            drain_stale_pcm(&mut audio_rx);
                            let reason = if machine.is_active()
                                && !mic_mute.is_muted()
                                && !hash_failed_for_session
                            {
                                if let Some(delay) = restarts.record_failure(&cfg, Instant::now()) {
                                    warn!(
                                        attempt = restarts.attempts.len(),
                                        max_restarts = cfg.max_restarts,
                                        delay_ms = delay.as_millis() as u64,
                                        "sidecar ASR ngoại tuyến bị kẹt/lỗi ghi stdin, hẹn khởi chạy lại"
                                    );
                                    if timed_out {
                                        "sidecar_stalled"
                                    } else {
                                        "sidecar_exited"
                                    }
                                } else {
                                    warn!(
                                        max_restarts = cfg.max_restarts,
                                        "sidecar ASR ngoại tuyến vượt trần khởi chạy lại sau lỗi ghi stdin"
                                    );
                                    "sidecar_crashed"
                                }
                            } else if timed_out {
                                "sidecar_stalled"
                            } else {
                                "sidecar_exited"
                            };
                            let _ = downstream_tx.send(DownstreamPacket::Control(
                                BridgeControlEvent::OfflineModeStatus {
                                    active: false,
                                    sidecar_running: false,
                                    reason: Some(reason.to_string()),
                                },
                            ));
                        }
                    }
                }
                line_ev = proc_handle.line_rx.recv() => {
                    match line_ev {
                        Some(Ok(line)) => {
                            if !mic_mute.is_muted() {
                                let _ = handle_sidecar_transcript(
                                    &line,
                                    cfg.min_confidence,
                                    cfg.tz_offset_minutes,
                                    clock.as_ref(),
                                    volume_exec.as_ref(),
                                    &mut timer,
                                    &downstream_tx,
                                )
                                .await;
                            }
                        }
                        Some(Err(_)) | None => {
                            // Sidecar thoát ngoài ý muốn: thu hồi sạch và hẹn tự khởi chạy lại trong hạn mức (KA90 / N94).
                            if let Some(dead) = sidecar.take() {
                                dead.stop_and_reap(
                                    Duration::from_millis(50),
                                    false,
                                    &cfg,
                                    mic_mute.as_ref(),
                                    clock.as_ref(),
                                    volume_exec.as_ref(),
                                    &mut timer,
                                    &downstream_tx,
                                )
                                .await;
                            }
                            telemetry.set_sidecar_pid(None);
                            telemetry.set_active(false);
                            let reason = if machine.is_active()
                                && !mic_mute.is_muted()
                                && !hash_failed_for_session
                            {
                                if let Some(delay) = restarts.record_failure(&cfg, Instant::now()) {
                                    warn!(
                                        attempt = restarts.attempts.len(),
                                        max_restarts = cfg.max_restarts,
                                        delay_ms = delay.as_millis() as u64,
                                        "sidecar ASR ngoại tuyến thoát sớm, hẹn khởi chạy lại"
                                    );
                                    "sidecar_exited"
                                } else {
                                    warn!(
                                        max_restarts = cfg.max_restarts,
                                        "sidecar ASR ngoại tuyến vượt trần khởi chạy lại, dừng tới lần chuyển trạng thái kế"
                                    );
                                    "sidecar_crashed"
                                }
                            } else {
                                "sidecar_exited"
                            };
                            let _ = downstream_tx.send(DownstreamPacket::Control(
                                BridgeControlEvent::OfflineModeStatus {
                                    active: false,
                                    sidecar_running: false,
                                    reason: Some(reason.to_string()),
                                },
                            ));
                        }
                    }
                }
                _ = tick.tick() => {}
            }
        } else {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = status_rx.changed() => {}
                _ = timer_sleep => {
                    let ev = timer.trigger_expired();
                    let _ = downstream_tx.send(DownstreamPacket::Control(ev));
                }
                _ = restart_sleep => {}
                _ = audio_rx.recv() => {
                    // Sidecar chưa bật, đang chờ khởi chạy lại hoặc đang mute: bỏ khung PCM16 an toàn.
                }
                _ = tick.tick() => {}
            }
        }
    }

    // Dọn dẹp dứt điểm khi bridge tắt.
    telemetry.set_active(false);
    if let Some(proc_handle) = sidecar.take() {
        proc_handle
            .stop_and_reap(
                GRACEFUL_EXIT_WAIT,
                false,
                &cfg,
                mic_mute.as_ref(),
                clock.as_ref(),
                volume_exec.as_ref(),
                &mut timer,
                &downstream_tx,
            )
            .await;
    }
    telemetry.set_sidecar_pid(None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ka89_dismiss_alarm_keeps_running_timer_and_rings_once() {
        let t0 = Instant::now();
        let mut timer = LocalTimerState::default();
        let _ = timer.handle_command(TimerCommand::Set { duration_secs: 300 }, t0);

        // Còn 4 phút: "tắt chuông" phải giữ nguyên hẹn, trả ok=false và nói rõ không có chuông nào đang reo.
        let ev = timer.handle_command(TimerCommand::DismissAlarm, t0 + Duration::from_secs(60));
        match ev {
            BridgeControlEvent::OfflineCommandResult {
                ok,
                text,
                timer_remaining_secs,
                timer_state,
                ..
            } => {
                assert!(!ok, "tắt chuông khi chưa reo phải trả ok=false");
                assert!(text.contains("Không có chuông nào đang reo"), "text={text}");
                assert_eq!(timer_remaining_secs, Some(240));
                assert_eq!(timer_state.as_deref(), Some("running"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        assert_eq!(timer.next_deadline(), Some(t0 + Duration::from_secs(300)));
        assert_eq!(timer.remaining_secs(t0 + Duration::from_secs(299)), Some(1));
        assert_eq!(timer.remaining_secs(t0 + Duration::from_secs(300)), Some(0));

        // Hết giờ -> reo đúng một lần
        let ring = timer.trigger_expired();
        assert!(timer.is_ringing());
        match ring {
            BridgeControlEvent::OfflineCommandResult {
                ok, timer_state, ..
            } => {
                assert!(ok);
                assert_eq!(timer_state.as_deref(), Some("ringing"));
            }
            other => panic!("unexpected ring event: {other:?}"),
        }
        assert_eq!(timer.next_deadline(), None);

        // Bây giờ tắt chuông mới thành công
        let dismissed =
            timer.handle_command(TimerCommand::DismissAlarm, t0 + Duration::from_secs(302));
        match dismissed {
            BridgeControlEvent::OfflineCommandResult {
                ok, timer_state, ..
            } => {
                assert!(ok);
                assert_eq!(timer_state.as_deref(), Some("dismissed"));
            }
            other => panic!("unexpected dismissed event: {other:?}"),
        }
        assert!(!timer.is_ringing());
    }

    #[test]
    fn ka89_dismiss_alarm_when_idle_and_set_replaces_existing_timer() {
        let t0 = Instant::now();
        let mut timer = LocalTimerState::default();

        // Không có hẹn -> tắt chuông báo rõ
        let idle = timer.handle_command(TimerCommand::DismissAlarm, t0);
        match idle {
            BridgeControlEvent::OfflineCommandResult {
                ok,
                text,
                timer_state,
                ..
            } => {
                assert!(!ok);
                assert!(text.contains("Không có chuông") || text.contains("không có chuông"));
                assert_eq!(timer_state.as_deref(), Some("idle"));
            }
            other => panic!("unexpected event: {other:?}"),
        }

        // Đặt 5 phút rồi đặt 2 phút -> thay hẹn cũ và nói rõ
        let first = timer.handle_command(TimerCommand::Set { duration_secs: 300 }, t0);
        match first {
            BridgeControlEvent::OfflineCommandResult { ok, text, .. } => {
                assert!(ok);
                assert!(text.contains("Đã đặt hẹn giờ cục bộ 5 phút"));
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let second = timer.handle_command(
            TimerCommand::Set { duration_secs: 120 },
            t0 + Duration::from_secs(30),
        );
        match second {
            BridgeControlEvent::OfflineCommandResult {
                ok,
                text,
                timer_remaining_secs,
                timer_state,
                ..
            } => {
                assert!(ok);
                assert!(
                    text.contains("Đã thay hẹn giờ cũ"),
                    "phải nói rõ thay hẹn cũ: {text}"
                );
                assert!(text.contains("2 phút"), "text={text}");
                assert_eq!(timer_remaining_secs, Some(120));
                assert_eq!(timer_state.as_deref(), Some("running"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        assert_eq!(
            timer.remaining_secs(t0 + Duration::from_secs(30)),
            Some(120)
        );
    }

    #[test]
    fn default_config_is_disabled() {
        let cfg = OfflineAsrConfig::default();
        assert!(!cfg.is_enabled());
        assert_eq!(cfg.offline_grace, Duration::from_secs(30));
        assert_eq!(cfg.cold_boot_grace, Duration::from_secs(20));
        assert_eq!(cfg.drain_timeout, Duration::from_secs(3));
    }

    #[test]
    fn wpctl_args_are_clamped_and_direct_without_shell() {
        assert_eq!(
            build_wpctl_args(VolumeCommand::SetPercent(150)),
            vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "100%"]
        );
        assert_eq!(
            build_wpctl_args(VolumeCommand::SetPercent(0)),
            vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "0%"]
        );
        assert_eq!(
            build_wpctl_args(VolumeCommand::Delta(15)),
            vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "15%+"]
        );
        assert_eq!(
            build_wpctl_args(VolumeCommand::Delta(-20)),
            vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "20%-"]
        );
        assert_eq!(
            build_wpctl_args(VolumeCommand::SetOutputMute(true)),
            vec!["set-mute", "@DEFAULT_AUDIO_SINK@", "1"]
        );
        assert_eq!(
            build_wpctl_args(VolumeCommand::SetOutputMute(false)),
            vec!["set-mute", "@DEFAULT_AUDIO_SINK@", "0"]
        );
    }

    #[test]
    fn state_machine_cold_boot_vs_disconnect_vs_mute_vs_reconnect() {
        let t0 = Instant::now();
        let mut sm = OfflineModeMachine::new(Duration::from_secs(30), Duration::from_secs(20), t0);

        // Khởi động lạnh: chưa đủ 20 s -> chưa bật.
        assert_eq!(
            sm.evaluate(
                ConnectionState::Connecting,
                false,
                t0 + Duration::from_secs(19)
            ),
            None
        );
        assert!(!sm.is_active());
        // Đủ 20 s khi khởi động lạnh -> bật!
        assert_eq!(
            sm.evaluate(
                ConnectionState::Connecting,
                false,
                t0 + Duration::from_secs(20)
            ),
            Some(true)
        );
        assert!(sm.is_active());

        // Nút tắt mic -> dừng ngay!
        assert_eq!(
            sm.evaluate(
                ConnectionState::Reconnecting,
                true,
                t0 + Duration::from_secs(21)
            ),
            Some(false)
        );
        assert!(!sm.is_active());

        // Kết nối lại PC -> chuyển has_ever_connected = true, vẫn tắt chế độ cục bộ.
        assert_eq!(
            sm.evaluate(
                ConnectionState::Connected,
                false,
                t0 + Duration::from_secs(25)
            ),
            None
        );
        assert!(!sm.is_active());

        // Mất nối sau khi đã từng kết nối PC -> phải chờ đủ 30 s mới bật (29 s chưa bật).
        let t_disc = t0 + Duration::from_secs(30);
        assert_eq!(
            sm.evaluate(ConnectionState::Reconnecting, false, t_disc),
            None
        );
        assert_eq!(
            sm.evaluate(
                ConnectionState::Reconnecting,
                false,
                t_disc + Duration::from_secs(29)
            ),
            None
        );
        assert!(!sm.is_active());
        assert_eq!(
            sm.evaluate(
                ConnectionState::Reconnecting,
                false,
                t_disc + Duration::from_secs(30)
            ),
            Some(true)
        );
        assert!(sm.is_active());

        // PC nối lại -> tắt ngay.
        assert_eq!(
            sm.evaluate(
                ConnectionState::Connected,
                false,
                t_disc + Duration::from_secs(35)
            ),
            Some(false)
        );
        assert!(!sm.is_active());
    }

    #[test]
    fn model_dir_sha256_is_deterministic_and_fail_closed() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("model.bin"), b"vosk-mock-weights-v1").expect("write");
        let hash = compute_model_dir_sha256(dir.path()).expect("hash ok");
        assert_eq!(hash.len(), 64);
        assert!(verify_model_dir_sha256(dir.path(), &hash).is_ok());

        // Lệch 1 ký tự -> fail-closed!
        let bad = "0".repeat(64);
        let err = verify_model_dir_sha256(dir.path(), &bad).expect_err("must reject bad hash");
        assert!(matches!(err, OfflineError::ModelHashMismatch { .. }));

        // Thư mục rỗng -> fail-closed!
        let empty = tempfile::tempdir().expect("empty dir");
        let err_empty = compute_model_dir_sha256(empty.path()).expect_err("must reject empty dir");
        assert!(matches!(err_empty, OfflineError::InvalidModelDir(_)));
    }

    #[cfg(unix)]
    #[test]
    fn model_dir_sha256_rejects_escaping_symlink() {
        let outer = tempfile::tempdir().expect("outer");
        let model_dir = outer.path().join("model");
        std::fs::create_dir_all(&model_dir).expect("mkdir");
        let secret = outer.path().join("secret.txt");
        std::fs::write(&secret, b"top-secret").expect("write secret");
        std::os::unix::fs::symlink(&secret, model_dir.join("escape.bin")).expect("symlink");

        let err = compute_model_dir_sha256(&model_dir).expect_err("must reject symlink escape");
        assert!(matches!(err, OfflineError::InvalidModelDir(_)));
    }

    #[test]
    fn wall_time_hinnant_utc_and_ict_formatting() {
        // 2026-12-14 13:30:05 UTC = 20:30:05 UTC+7 (ICT)
        let ts = 1_797_255_005u64;
        let ict = wall_time_from_unix_secs(ts, 420);
        assert_eq!((ict.year, ict.month, ict.day), (2026, 12, 14));
        assert_eq!((ict.hour, ict.minute, ict.second), (20, 30, 5));
        assert_eq!(ict.format_hm(), "20:30");
        assert_eq!(ict.format_vietnamese_speech(), "Bây giờ là 20 giờ 30 phút.");
    }

    #[tokio::test]
    async fn confidence_validation_rejects_missing_nonfinite_out_of_range_and_below_min() {
        let clock = SystemOfflineClock;
        let vol = WpctlVolumeExecutor;
        let (tx, _rx) = broadcast::channel(16);

        let rejected_cases = [
            (r#"{"text":"mấy giờ rồi","decode_ms":10}"#, 0.0),
            (
                r#"{"text":"mấy giờ rồi","confidence":null,"decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":"0.9","decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":1e40,"decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":-0.01,"decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":1.01,"decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":0.49,"decode_ms":10}"#,
                0.5,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":0.9,"decode_ms":10}"#,
                f32::NAN,
            ),
        ];
        for (line, min_conf) in rejected_cases {
            let mut timer = LocalTimerState::default();
            let res =
                handle_sidecar_transcript(line, min_conf, 420, &clock, &vol, &mut timer, &tx).await;
            assert_eq!(res, None, "phải loại dòng {line} với min_conf={min_conf}");
        }

        let accepted_cases = [
            (
                r#"{"text":"mấy giờ rồi","confidence":0.0,"decode_ms":10}"#,
                0.0,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":0.5,"decode_ms":10}"#,
                0.5,
            ),
            (
                r#"{"text":"mấy giờ rồi","confidence":1.0,"decode_ms":10}"#,
                0.5,
            ),
        ];
        for (line, min_conf) in accepted_cases {
            let mut timer = LocalTimerState::default();
            let res =
                handle_sidecar_transcript(line, min_conf, 420, &clock, &vol, &mut timer, &tx).await;
            assert_eq!(
                res,
                Some(OfflineCommand::GetTime),
                "phải nhận dòng {line} với min_conf={min_conf}"
            );
        }
    }

    #[test]
    fn parse_offline_min_confidence_validates_range() {
        for raw in ["0", "0.0", "0.65", "1", "1.0"] {
            assert!(
                parse_offline_min_confidence(raw).is_ok(),
                "phải chấp nhận {raw}"
            );
        }
        for raw in ["-0.01", "1.01", "NaN", "inf", "-inf", "abc", ""] {
            assert!(
                parse_offline_min_confidence(raw).is_err(),
                "phải từ chối {raw}"
            );
        }
    }

    #[test]
    fn restart_tracker_prunes_window_and_enforces_budget() {
        let cfg = OfflineAsrConfig {
            max_restarts: 3,
            restart_window: Duration::from_secs(600),
            restart_backoffs: vec![
                Duration::from_secs(1),
                Duration::from_secs(5),
                Duration::from_secs(15),
            ],
            ..OfflineAsrConfig::default()
        };
        let t0 = Instant::now();
        let mut tracker = RestartTracker::default();
        assert_eq!(
            tracker.record_failure(&cfg, t0),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            tracker.record_failure(&cfg, t0 + Duration::from_secs(10)),
            Some(Duration::from_secs(5))
        );
        assert_eq!(
            tracker.record_failure(&cfg, t0 + Duration::from_secs(20)),
            Some(Duration::from_secs(15))
        );
        assert_eq!(
            tracker.record_failure(&cfg, t0 + Duration::from_secs(30)),
            None
        );
        assert!(tracker.crash_blocked);

        // Sau khi qua hết cửa sổ 600 s thì hạn mức được mở lại (khi reset hoặc khi hết cửa sổ).
        tracker.reset_for_transition();
        assert!(!tracker.crash_blocked);
        assert_eq!(
            tracker.record_failure(&cfg, t0 + Duration::from_secs(700)),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            tracker.record_failure(&cfg, t0 + Duration::from_secs(1301)),
            Some(Duration::from_secs(1))
        );
    }
}
