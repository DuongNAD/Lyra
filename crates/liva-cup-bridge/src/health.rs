//! Chẩn đoán chỉ-đọc `liva-cup-bridge --health` cho người lắp ráp Cốc Lyra (Thẻ K3).
//!
//! Quy tắc bảo mật bất biến:
//! - **Chỉ đọc (read-only):** tuyệt đối không tạo/ghi tệp trong `state_dir`, không sinh khóa mới,
//!   không mở cổng mạng lắng nghe.
//! - **Không bao giờ in bí mật:** không đọc `session.token` hay khóa riêng trong `cup_identity.json`;
//!   khi kiểm `paired_server.json`, bỏ ngay `auth_token` và dấu vân tay chứng chỉ khỏi báo cáo
//!   (cấu trúc `HealthReport` không chứa bất kỳ trường bí mật nào).

use std::fmt;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::str::FromStr;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use clap::ValueEnum;
use serde::Deserialize;
use tokio::net::TcpStream;

use crate::store::BridgeStore;
use crate::wled::{WledClient, WledConfig};

/// Tên capability Body Link v1 báo cốc đang dùng khử vọng phần cứng (spec Q6, R8-2).
pub const CAPABILITY_HARDWARE_AEC: &str = "hardware_aec";

/// Tiền tố `node.name` PipeWire/PulseAudio của sink mặc định ReSpeaker XVF3800 USB.
pub const XVF3800_SINK_NODE_PREFIX: &str = "alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800";

/// Tiền tố `node.name` PipeWire/PulseAudio của nguồn thu mặc định ReSpeaker XVF3800 USB.
pub const XVF3800_SOURCE_NODE_PREFIX: &str = "alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800";

/// Timeout mặc định khi dò thiết bị âm thanh trước mỗi khung `HELLO` (tránh treo executor).
pub const DEFAULT_AUDIO_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

/// Chính sách quảng bá capability `hardware_aec` trong khung `HELLO` gửi lên lõi LIVA.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, ValueEnum)]
pub enum HardwareAecMode {
    /// Tự động: chỉ báo `hardware_aec` khi cả sink lẫn source mặc định đều là XVF3800.
    #[default]
    Auto,
    /// Tắt cứng: không bao giờ báo `hardware_aec` (dùng thử A/B hoặc khi loa cắm sai cổng).
    Off,
    /// Bật cứng: luôn báo `hardware_aec` (chỉ để kiểm thử; ghi `warn!` nếu không thấy XVF3800).
    On,
}

impl fmt::Display for HardwareAecMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Auto => f.write_str("auto"),
            Self::Off => f.write_str("off"),
            Self::On => f.write_str("on"),
        }
    }
}

impl FromStr for HardwareAecMode {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "off" => Ok(Self::Off),
            "on" => Ok(Self::On),
            other => Err(format!(
                "giá trị hardware_aec không hợp lệ '{other}' (chỉ nhận auto|off|on)"
            )),
        }
    }
}

/// Kiểm tra `node.name` sink mặc định có thuộc bo ReSpeaker XVF3800 hay không (dùng chung cho `--health`, `hardware_aec` và lệnh âm lượng ngoại tuyến KA87).
pub fn is_xvf3800_sink(sink_node: Option<&str>) -> bool {
    sink_node.is_some_and(|n| n.starts_with(XVF3800_SINK_NODE_PREFIX))
}

/// Kiểm tra cặp `node.name` sink và source mặc định có cùng thuộc bo ReSpeaker XVF3800 hay không.
pub fn is_xvf3800_pair(sink_node: Option<&str>, source_node: Option<&str>) -> bool {
    let sink_ok = is_xvf3800_sink(sink_node);
    let source_ok = source_node.is_some_and(|n| n.starts_with(XVF3800_SOURCE_NODE_PREFIX));
    sink_ok && source_ok
}

/// Hàm thuần quyết định có gắn capability `"hardware_aec"` vào khung `HELLO` hay không.
///
/// Quy tắc fail-closed (K99/K108):
/// - [`HardwareAecMode::Auto`]: chỉ trả `true` khi cả sink và source mặc định khớp tiền tố
///   `node.name` của XVF3800; thiếu hoặc lỗi dò (`None`) trả `false`.
/// - [`HardwareAecMode::Off`]: luôn `false`.
/// - [`HardwareAecMode::On`]: luôn `true` (caller ghi `warn!` khi [`is_xvf3800_pair`] là `false`).
pub fn decide_hardware_aec(
    sink_node: Option<&str>,
    source_node: Option<&str>,
    mode: HardwareAecMode,
) -> bool {
    match mode {
        HardwareAecMode::Auto => is_xvf3800_pair(sink_node, source_node),
        HardwareAecMode::Off => false,
        HardwareAecMode::On => true,
    }
}

/// Timeout mặc định khi dò TCP tới LIVA và HTTP tới WLED trong lệnh `--health`.
pub const DEFAULT_HEALTH_TIMEOUT: Duration = Duration::from_millis(2_000);

const IDENTITY_FILE_NAME: &str = "cup_identity.json";
const MIC_MUTE_STATE_FILE_NAME: &str = "mic_mute_state.json";

/// Cấu hình cho lệnh chẩn đoán `liva-cup-bridge --health`.
#[derive(Debug, Clone)]
pub struct HealthConfig {
    pub state_dir: PathBuf,
    pub wled: Option<WledConfig>,
    pub connect_timeout: Duration,
    /// Thư mục gói web tĩnh để kiểm `cup.html` (None → báo `unknown`, không giả đạt).
    pub web_dir: Option<PathBuf>,
}

impl Default for HealthConfig {
    fn default() -> Self {
        Self {
            state_dir: PathBuf::from("/var/lib/liva-cup-bridge"),
            wled: None,
            connect_timeout: DEFAULT_HEALTH_TIMEOUT,
            web_dir: None,
        }
    }
}

/// Thông tin ghép đôi an toàn (đã loại bỏ hoàn toàn `auth_token` và `server_fp_hex`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingHealth {
    Unpaired,
    Paired {
        host: String,
        pinned_host: String,
        port: u16,
        device_id: String,
    },
    Corrupt(String),
}

/// Trạng thái kiểm tra kết nối TCP tới máy chủ LIVA Desktop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LivaReachability {
    NotPaired,
    Reachable { rtt_ms: u64 },
    Unreachable(String),
}

/// Trạng thái kiểm tra `GET /json/info` tới ESP32 WLED (qua `WledClient` chống SSRF).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WledHealth {
    NotConfigured,
    Reachable {
        version: Option<String>,
        name: Option<String>,
    },
    Unreachable(String),
    InvalidConfig(String),
}

/// Trạng thái tắt mic phần mềm đọc chỉ-đọc từ `mic_mute_state.json` (M34).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicMuteHealth {
    Muted,
    Active,
    Unavailable,
    CorruptFailClosed,
}

/// Trạng thái tệp định danh `cup_identity.json` (chỉ-đọc, không bao giờ in khoá/chứng chỉ).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityHealth {
    Readable,
    Missing,
    Unreadable(String),
}

/// Trạng thái tệp `cup.html` trong thư mục web tĩnh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebBundleHealth {
    Present,
    Missing,
    Unknown,
}

/// Báo cáo tình trạng cốc chỉ-đọc (không chứa token, chứng chỉ hay khoá).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthReport {
    pub version: &'static str,
    pub identity_present: bool,
    pub identity: IdentityHealth,
    pub web_bundle: WebBundleHealth,
    pub pairing: PairingHealth,
    pub liva: LivaReachability,
    pub wled: WledHealth,
    pub mic_mute: MicMuteHealth,
    pub default_audio_device: String,
}

impl HealthReport {
    /// Tiêu chí máy đọc được quyết định mã thoát của `liva-cup-bridge --health`.
    /// - Trả `false` (thoát 1) khi định danh thiếu/hỏng, ghép đôi hỏng, tệp mic hỏng,
    ///   cấu hình WLED không hợp lệ, hoặc thiếu `cup.html` (khi đã truyền `--web-dir`).
    /// - Không ép lỗi khi PC tắt (`liva_reachable: no`), chưa ghép đôi (`paired: no`),
    ///   hoặc WLED chưa cấu hình/mất mạng tạm thời.
    pub fn is_healthy(&self) -> bool {
        let id_ok = matches!(self.identity, IdentityHealth::Readable);
        let pairing_ok = !matches!(self.pairing, PairingHealth::Corrupt(_));
        let web_ok = !matches!(self.web_bundle, WebBundleHealth::Missing);
        let mic_ok = !matches!(self.mic_mute, MicMuteHealth::CorruptFailClosed);
        let wled_ok = !matches!(self.wled, WledHealth::InvalidConfig(_));
        id_ok && pairing_ok && web_ok && mic_ok && wled_ok
    }
}

/// Kiểm định dạng `cup_identity.json` thuần chỉ-đọc (bọc `Zeroizing`, không in bí mật, không ghi đĩa).
fn read_identity_readonly(state_dir: &std::path::Path) -> IdentityHealth {
    let path = state_dir.join(IDENTITY_FILE_NAME);
    if !path.exists() {
        return IdentityHealth::Missing;
    }
    let raw = match fs::read(&path) {
        Ok(b) => zeroize::Zeroizing::new(b),
        Err(e) => return IdentityHealth::Unreadable(format!("không đọc được tệp: {e}")),
    };
    let parsed: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(_) => return IdentityHealth::Unreadable("JSON hỏng định dạng".to_string()),
    };
    let Some(cert_hex) = parsed.get("cert_der_hex").and_then(|v| v.as_str()) else {
        return IdentityHealth::Unreadable("thiếu cert_der_hex".to_string());
    };
    let Some(key_hex) = parsed.get("key_pkcs8_der_hex").and_then(|v| v.as_str()) else {
        return IdentityHealth::Unreadable("thiếu key_pkcs8_der_hex".to_string());
    };
    let Ok(cert_bytes) = hex::decode(cert_hex.trim()) else {
        return IdentityHealth::Unreadable("cert_der_hex hỏng".to_string());
    };
    let Ok(key_bytes) = hex::decode(key_hex.trim()) else {
        return IdentityHealth::Unreadable("key_pkcs8_der_hex hỏng".to_string());
    };
    if cert_bytes.is_empty() || key_bytes.is_empty() {
        return IdentityHealth::Unreadable("chứng chỉ hoặc khoá rỗng".to_string());
    }
    match liva_body_link::SelfSignedIdentity::from_der(
        rustls_pki_types::CertificateDer::from(cert_bytes),
        key_bytes,
    ) {
        Ok(_) => IdentityHealth::Readable,
        Err(_) => IdentityHealth::Unreadable("cặp chứng chỉ/khoá không hợp lệ".to_string()),
    }
}

fn check_web_bundle_readonly(web_dir: Option<&std::path::Path>) -> WebBundleHealth {
    match web_dir {
        None => WebBundleHealth::Unknown,
        Some(dir) => {
            if dir.join("cup.html").is_file() {
                WebBundleHealth::Present
            } else {
                WebBundleHealth::Missing
            }
        }
    }
}

/// Trait tách phần dò thiết bị âm thanh mặc định để dễ giả lập trong test.
pub trait AudioProbe: Send + Sync {
    /// Chuỗi hiển thị thiết bị phát mặc định cho báo cáo `--health`.
    fn default_audio_device(&self) -> String;

    /// Tên nút kỹ thuật (`node.name`) của sink mặc định (`@DEFAULT_AUDIO_SINK@`), `None` khi lỗi dò.
    fn default_sink_node_name(&self) -> Option<String> {
        None
    }

    /// Tên nút kỹ thuật (`node.name`) của nguồn thu mặc định (`@DEFAULT_AUDIO_SOURCE@`), `None` khi lỗi dò.
    fn default_source_node_name(&self) -> Option<String> {
        None
    }
}

/// Bộ dò thiết bị âm thanh mặc định thật của hệ điều hành (PipeWire `wpctl` / PulseAudio `pactl` trên Linux).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemAudioProbe;

impl AudioProbe for SystemAudioProbe {
    fn default_audio_device(&self) -> String {
        probe_system_default_audio()
    }

    fn default_sink_node_name(&self) -> Option<String> {
        probe_system_default_node_name("@DEFAULT_AUDIO_SINK@", "get-default-sink")
    }

    fn default_source_node_name(&self) -> Option<String> {
        probe_system_default_node_name("@DEFAULT_AUDIO_SOURCE@", "get-default-source")
    }
}

/// Bộ dò âm thanh giả cho kiểm thử tự động `--health`.
#[derive(Debug, Clone)]
pub struct MockAudioProbe {
    pub device: String,
}

impl AudioProbe for MockAudioProbe {
    fn default_audio_device(&self) -> String {
        self.device.clone()
    }
}

/// Bộ dò `node.name` sink/source giả có thể thay đổi giữa các lần nối lại (dùng cho test K108).
#[derive(Debug)]
pub struct MockAudioNodesProbe {
    state: RwLock<(Option<String>, Option<String>, Duration)>,
}

impl MockAudioNodesProbe {
    pub fn new(sink_node: Option<&str>, source_node: Option<&str>) -> Self {
        Self {
            state: RwLock::new((
                sink_node.map(str::to_owned),
                source_node.map(str::to_owned),
                Duration::ZERO,
            )),
        }
    }

    pub fn with_delay(sink_node: Option<&str>, source_node: Option<&str>, delay: Duration) -> Self {
        Self {
            state: RwLock::new((
                sink_node.map(str::to_owned),
                source_node.map(str::to_owned),
                delay,
            )),
        }
    }

    pub fn set_nodes(&self, sink_node: Option<&str>, source_node: Option<&str>) {
        if let Ok(mut guard) = self.state.write() {
            guard.0 = sink_node.map(str::to_owned);
            guard.1 = source_node.map(str::to_owned);
        }
    }
}

impl AudioProbe for MockAudioNodesProbe {
    fn default_audio_device(&self) -> String {
        self.default_sink_node_name()
            .unwrap_or_else(|| "mock-unavailable".to_string())
    }

    fn default_sink_node_name(&self) -> Option<String> {
        let (sink, delay) = match self.state.read() {
            Ok(guard) => (guard.0.clone(), guard.2),
            Err(_) => return None,
        };
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
        sink
    }

    fn default_source_node_name(&self) -> Option<String> {
        match self.state.read() {
            Ok(guard) => guard.1.clone(),
            Err(_) => None,
        }
    }
}

#[derive(Deserialize)]
struct MicMuteFileProbe {
    mic_muted: bool,
}

fn read_mic_mute_readonly(state_dir: &Path) -> MicMuteHealth {
    let path = state_dir.join(MIC_MUTE_STATE_FILE_NAME);
    if !path.exists() {
        return MicMuteHealth::Unavailable;
    }
    let Ok(bytes) = fs::read(&path) else {
        return MicMuteHealth::CorruptFailClosed;
    };
    match serde_json::from_slice::<MicMuteFileProbe>(&bytes) {
        Ok(parsed) if parsed.mic_muted => MicMuteHealth::Muted,
        Ok(_) => MicMuteHealth::Active,
        Err(_) => MicMuteHealth::CorruptFailClosed,
    }
}

async fn probe_liva_tcp(host: &str, port: u16, timeout: Duration) -> LivaReachability {
    let started = Instant::now();
    match tokio::time::timeout(timeout, TcpStream::connect((host, port))).await {
        Ok(Ok(stream)) => {
            drop(stream);
            LivaReachability::Reachable {
                rtt_ms: started.elapsed().as_millis() as u64,
            }
        }
        Ok(Err(err)) => LivaReachability::Unreachable(err.kind().to_string()),
        Err(_) => LivaReachability::Unreachable(format!("quá hạn {} ms", timeout.as_millis())),
    }
}

async fn probe_wled(cfg: Option<&WledConfig>) -> WledHealth {
    let Some(wled_cfg) = cfg else {
        return WledHealth::NotConfigured;
    };
    let client = match WledClient::new(wled_cfg) {
        Ok(c) => c,
        Err(err) => return WledHealth::InvalidConfig(err),
    };
    match client.get_info().await {
        Ok(val) => {
            let version = val
                .get("ver")
                .and_then(|v| v.as_str())
                .map(|s| sanitize_single_line(s, 64));
            let name = val
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| sanitize_single_line(s, 64));
            WledHealth::Reachable { version, name }
        }
        Err(err) => WledHealth::Unreachable(sanitize_single_line(&err, 160)),
    }
}

fn sanitize_single_line(input: &str, max_chars: usize) -> String {
    input
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

pub(crate) fn parse_wpctl_inspect_value(stdout: &str, key: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim().trim_start_matches('*').trim();
        if let Some(rest) = trimmed.strip_prefix(key)
            && let Some(val) = rest.trim_start().strip_prefix('=')
        {
            let cleaned = val.trim().trim_matches('"').trim();
            if !cleaned.is_empty() {
                return Some(sanitize_single_line(cleaned, 128));
            }
        }
    }
    None
}

fn probe_system_default_node_name(wpctl_target: &str, pactl_subcmd: &str) -> Option<String> {
    if let Ok(out) = Command::new("wpctl")
        .args(["inspect", wpctl_target])
        .output()
        && out.status.success()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        if let Some(name) = parse_wpctl_inspect_value(&stdout, "node.name") {
            return Some(name);
        }
    }

    if let Ok(out) = Command::new("pactl").args([pactl_subcmd]).output()
        && out.status.success()
    {
        let name = sanitize_single_line(&String::from_utf8_lossy(&out.stdout), 128);
        if !name.is_empty() {
            return Some(name);
        }
    }

    None
}

fn probe_system_default_audio() -> String {
    if let Ok(out) = Command::new("wpctl")
        .args(["inspect", "@DEFAULT_AUDIO_SINK@"])
        .output()
        && out.status.success()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let desc = parse_wpctl_inspect_value(&stdout, "node.description");
        let name = parse_wpctl_inspect_value(&stdout, "node.name");
        match (desc, name) {
            (Some(d), Some(n)) => return format!("{d} ({n})"),
            (Some(d), None) => return d,
            (None, Some(n)) => return n,
            (None, None) => {}
        }
    }

    if let Ok(out) = Command::new("pactl").args(["get-default-sink"]).output()
        && out.status.success()
    {
        let sink = sanitize_single_line(&String::from_utf8_lossy(&out.stdout), 128);
        if !sink.is_empty() {
            return sink;
        }
    }

    "không khả dụng (không thấy wpctl/pactl hoặc chưa có PipeWire đang chạy)".to_string()
}

/// Chạy toàn bộ kiểm tra chỉ-đọc cho `liva-cup-bridge --health` bằng bộ dò âm thanh mặc định.
pub async fn run_health_check(cfg: &HealthConfig) -> HealthReport {
    run_health_check_with_audio(cfg, &SystemAudioProbe).await
}

/// Chạy kiểm tra chỉ-đọc với bộ dò âm thanh có thể tiêm vào trong test.
pub async fn run_health_check_with_audio(
    cfg: &HealthConfig,
    audio_probe: &dyn AudioProbe,
) -> HealthReport {
    let identity = read_identity_readonly(&cfg.state_dir);
    let identity_present = !matches!(identity, IdentityHealth::Missing);
    let web_bundle = check_web_bundle_readonly(cfg.web_dir.as_deref());
    let store = BridgeStore::new(cfg.state_dir.clone());

    let pairing = match store.load_paired_server() {
        Ok(Some(rec)) => {
            // Chỉ giữ thông tin không nhạy cảm; `rec` (chứa auth_token Zeroizing và server_fp) được drop ngay.
            PairingHealth::Paired {
                host: rec.host,
                pinned_host: rec.pinned_host,
                port: rec.port,
                device_id: rec.device_id,
            }
        }
        Ok(None) => PairingHealth::Unpaired,
        Err(_) => {
            PairingHealth::Corrupt("paired_server.json không đọc được hoặc hỏng định dạng".into())
        }
    };

    let liva = match &pairing {
        PairingHealth::Paired { host, port, .. } => {
            probe_liva_tcp(host, *port, cfg.connect_timeout).await
        }
        PairingHealth::Unpaired | PairingHealth::Corrupt(_) => LivaReachability::NotPaired,
    };

    let wled = probe_wled(cfg.wled.as_ref()).await;
    let mic_mute = read_mic_mute_readonly(&cfg.state_dir);
    let default_audio_device = audio_probe.default_audio_device();

    HealthReport {
        version: env!("CARGO_PKG_VERSION"),
        identity_present,
        identity,
        web_bundle,
        pairing,
        liva,
        wled,
        mic_mute,
        default_audio_device,
    }
}

/// Định dạng báo cáo tình trạng cốc dạng dễ đọc cho người lắp ráp (tuyệt đối không in bí mật).
pub fn format_health_report(report: &HealthReport) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "LIVA Cup Bridge — Tình trạng hệ thống (--health)");
    let _ = writeln!(out, "version              : {}", report.version);
    let _ = writeln!(
        out,
        "cup_identity_present : {}",
        if report.identity_present { "yes" } else { "no" }
    );
    match &report.identity {
        IdentityHealth::Readable => {
            let _ = writeln!(out, "cup_identity_readable: yes");
        }
        IdentityHealth::Missing => {
            let _ = writeln!(
                out,
                "cup_identity_readable: unknown (chưa có cup_identity.json)"
            );
        }
        IdentityHealth::Unreadable(reason) => {
            let _ = writeln!(out, "cup_identity_readable: no ({reason})");
        }
    }
    let web_str = match report.web_bundle {
        WebBundleHealth::Present => "present (có cup.html)",
        WebBundleHealth::Missing => "missing (thiếu cup.html)",
        WebBundleHealth::Unknown => "unknown (chưa truyền --web-dir)",
    };
    let _ = writeln!(out, "web_cup_html         : {web_str}");

    match &report.pairing {
        PairingHealth::Paired {
            host,
            pinned_host,
            port,
            device_id,
        } => {
            let _ = writeln!(out, "paired               : yes (device_id={device_id})");
            let _ = writeln!(out, "liva_pinned_endpoint : {pinned_host}:{port}");
            let _ = writeln!(out, "liva_endpoint        : {host}:{port}");
        }
        PairingHealth::Unpaired => {
            let _ = writeln!(out, "paired               : no");
        }
        PairingHealth::Corrupt(reason) => {
            let _ = writeln!(out, "paired               : error ({reason})");
        }
    }

    match &report.liva {
        LivaReachability::Reachable { rtt_ms } => {
            let _ = writeln!(out, "liva_reachable       : yes (tcp_rtt_ms={rtt_ms})");
        }
        LivaReachability::Unreachable(reason) => {
            let _ = writeln!(out, "liva_reachable       : no ({reason})");
        }
        LivaReachability::NotPaired => {
            let _ = writeln!(out, "liva_reachable       : skipped (chưa ghép đôi)");
        }
    }

    match &report.wled {
        WledHealth::NotConfigured => {
            let _ = writeln!(out, "wled                 : not_configured");
        }
        WledHealth::Reachable { version, name } => {
            let ver_s = version.as_deref().unwrap_or("unknown");
            let name_s = name.as_deref().unwrap_or("unknown");
            let _ = writeln!(
                out,
                "wled                 : ok (ver={ver_s}, name={name_s})"
            );
        }
        WledHealth::Unreachable(reason) => {
            let _ = writeln!(out, "wled                 : unreachable ({reason})");
        }
        WledHealth::InvalidConfig(reason) => {
            let _ = writeln!(out, "wled                 : invalid_config ({reason})");
        }
    }

    let mic_str = match report.mic_mute {
        MicMuteHealth::Muted => "true (mic đang tắt)",
        MicMuteHealth::Active => "false (mic đang bật)",
        MicMuteHealth::Unavailable => "unavailable (chưa có mic_mute_state.json)",
        MicMuteHealth::CorruptFailClosed => "true (tệp mic_mute_state.json lỗi — fail-closed)",
    };
    let mic_saved_str = match report.mic_mute {
        MicMuteHealth::Muted => "true",
        MicMuteHealth::Active => "false",
        MicMuteHealth::Unavailable => "unknown",
        MicMuteHealth::CorruptFailClosed => "corrupt_fail_closed",
    };
    let _ = writeln!(out, "mic_muted            : {mic_str}");
    let _ = writeln!(out, "mic_muted_saved      : {mic_saved_str}");
    let _ = writeln!(
        out,
        "mic_muted_applied    : unknown (chế độ chỉ-đọc không truy vấn RAM bridge)"
    );
    let _ = writeln!(
        out,
        "default_audio_device : {}",
        report.default_audio_device
    );
    let _ = writeln!(
        out,
        "health_ok            : {}",
        if report.is_healthy() { "yes" } else { "no" }
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wpctl_inspect_fields_cleanly() {
        let sample = r#"
id 49, type PipeWire:Interface:Node
  * node.description = "reSpeaker XVF3800 4-Mic Array Analog Stereo"
  * node.name = "alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo"
"#;
        assert_eq!(
            parse_wpctl_inspect_value(sample, "node.description").as_deref(),
            Some("reSpeaker XVF3800 4-Mic Array Analog Stereo")
        );
        assert_eq!(
            parse_wpctl_inspect_value(sample, "node.name").as_deref(),
            Some("alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo")
        );
    }

    #[test]
    fn corrupt_mic_mute_file_is_reported_fail_closed() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join(MIC_MUTE_STATE_FILE_NAME), b"{broken").expect("write");
        assert_eq!(
            read_mic_mute_readonly(dir.path()),
            MicMuteHealth::CorruptFailClosed
        );
    }

    #[test]
    fn decide_hardware_aec_covers_truth_table_and_requires_raw_node_name() {
        let xvf_sink = Some("alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo");
        let xvf_source = Some("alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback");
        let hdmi_sink = Some("alsa_output.platform-107c701400.hdmi.hdmi-stereo");
        let other_source = Some("alsa_input.usb-Generic_Mic-00.mono-fallback");
        let display_wrapped = Some(
            "reSpeaker XVF3800 4-Mic Array (alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo)",
        );

        // Auto: chỉ true khi cả sink lẫn source đều là node.name trần của XVF3800
        assert!(decide_hardware_aec(
            xvf_sink,
            xvf_source,
            HardwareAecMode::Auto
        ));
        assert!(is_xvf3800_pair(xvf_sink, xvf_source));

        assert!(!decide_hardware_aec(
            hdmi_sink,
            xvf_source,
            HardwareAecMode::Auto
        ));
        assert!(!decide_hardware_aec(
            xvf_sink,
            other_source,
            HardwareAecMode::Auto
        ));
        assert!(!decide_hardware_aec(
            None,
            xvf_source,
            HardwareAecMode::Auto
        ));
        assert!(!decide_hardware_aec(xvf_sink, None, HardwareAecMode::Auto));
        assert!(!decide_hardware_aec(None, None, HardwareAecMode::Auto));
        // Không chấp nhận chuỗi hiển thị bọc mô tả tự do
        assert!(!decide_hardware_aec(
            display_wrapped,
            xvf_source,
            HardwareAecMode::Auto
        ));

        // Off: luôn false dù đủ cặp XVF3800
        assert!(!decide_hardware_aec(
            xvf_sink,
            xvf_source,
            HardwareAecMode::Off
        ));

        // On: luôn true dù thiết bị không khớp (kèm is_xvf3800_pair == false để caller warn!)
        assert!(decide_hardware_aec(hdmi_sink, None, HardwareAecMode::On));
        assert!(!is_xvf3800_pair(hdmi_sink, None));
        assert!(decide_hardware_aec(None, None, HardwareAecMode::On));
    }

    #[test]
    fn parses_wpctl_inspect_source_node_name_and_mode_from_str() {
        let source_sample = r#"
id 52, type PipeWire:Interface:Node
  * node.description = "reSpeaker XVF3800 4-Mic Array Mono"
  * node.name = "alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback"
"#;
        let parsed = parse_wpctl_inspect_value(source_sample, "node.name");
        assert_eq!(
            parsed.as_deref(),
            Some("alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback")
        );
        assert_eq!(
            "auto".parse::<HardwareAecMode>().unwrap(),
            HardwareAecMode::Auto
        );
        assert_eq!(
            "OFF".parse::<HardwareAecMode>().unwrap(),
            HardwareAecMode::Off
        );
        assert_eq!(
            "on".parse::<HardwareAecMode>().unwrap(),
            HardwareAecMode::On
        );
        assert!("maybe".parse::<HardwareAecMode>().is_err());
    }
}
