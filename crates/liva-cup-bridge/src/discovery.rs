//! Tự tìm lại máy chủ LIVA đã ghép đôi trong mạng LAN riêng khi máy chạy LIVA đổi IP DHCP (K195).
//!
//! Nguyên tắc bảo mật bất biến:
//! - Danh tính máy chủ **chỉ** do vân tay chứng chỉ TLS 1.3 đã ghim (`server_fp`) quyết định
//!   qua `ServerCertPolicy::Pinned(server_fp)`.
//! - Hàm dò [`probe_candidate_tls`] chỉ mở TCP + bắt tay TLS 1.3 + kiểm ALPN `"liva-body-link/1"`
//!   rồi gửi TLS `close_notify` (`shutdown`), **tuyệt đối không gửi `HELLO`, `auth_token` hay bất kỳ
//!   byte ứng dụng nào**. Nhờ thứ tự bắt tay TLS 1.3 (RFC 8446 §4.4), ứng viên sai chứng chỉ bị huỷ
//!   trước khi client gửi dữ liệu ứng dụng; còn máy chủ LIVA thật nhận EOF sạch và thoát ở nhánh
//!   `Ok(Ok(None)) => return Ok(())` mà không đếm lỗi, không chiếm phiên, không phát trạng thái UI.
//! - Chỉ quét mạng LAN riêng RFC1918 cùng dải `/24` của Pi (tối đa 254 host, chặn tuyệt đối
//!   loopback/link-local/multicast/broadcast/public IP ở production).
//! - Tách rõ "Lyra đang tắt" (`ECONNREFUSED`: chỉ thử `pinned_host` + bảng ARP Tầng 1, chỉ leo lên
//!   quét `/24` nếu bị từ chối liên tục >= 30 phút) khỏi "đổi IP" (`timeout`/`EHOSTUNREACH`: cho phép
//!   quét `/24`), với trần cứng **tối đa 1 lần quét đủ `/24` mỗi 30 phút**.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use liva_body_link::{
    ALPN_PROTOCOL, SelfSignedIdentity, ServerCertPolicy, body_link_server_name, build_client_config,
};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;
use tokio_rustls::TlsConnector;
use tracing::debug;

use crate::store::PairedServerRecord;

/// Số lần nối thất bại liên tiếp trước khi kích hoạt dò LAN.
pub const DEFAULT_DISCOVERY_TRIGGER_FAILURES: u32 = 3;

/// Số kết nối dò ứng viên đồng thời tối đa.
pub const DEFAULT_MAX_CONCURRENT_PROBES: usize = 16;

/// Timeout mở TCP tới một ứng viên IP trong mạng LAN nhà.
pub const DEFAULT_TCP_PROBE_TIMEOUT: Duration = Duration::from_millis(300);

/// Timeout bắt tay TLS 1.3 ghim vân tay cho ứng viên đã mở cổng đích.
pub const DEFAULT_TLS_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

/// Timeout đóng TLS `close_notify` sạch sau khi xác nhận khớp vân tay.
pub const DEFAULT_PROBE_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(200);

/// Thời gian nghỉ khởi đầu giữa 2 lượt dò khi chưa tìm thấy máy chủ.
pub const DEFAULT_DISCOVERY_INITIAL_COOLDOWN: Duration = Duration::from_secs(60);

/// Trần thời gian nghỉ giữa 2 lượt dò Tầng 1 (`pinned_host` + ARP).
pub const DEFAULT_DISCOVERY_MAX_COOLDOWN: Duration = Duration::from_secs(300);

/// Trần cứng tối đa 1 lần quét đủ dải `/24` mỗi 30 phút.
pub const DEFAULT_FULL_SUBNET_SCAN_MIN_INTERVAL: Duration = Duration::from_secs(30 * 60);

/// Thời lượng bị `ECONNREFUSED` liên tục trước khi được phép leo từ Tầng 1 lên quét `/24`.
pub const DEFAULT_REFUSED_ESCALATION_DURATION: Duration = Duration::from_secs(30 * 60);

/// Số ứng viên IPv4 tối đa trong một dải `/24` (`.1..=.254`).
pub const MAX_SUBNET_SCAN_HOSTS: usize = 254;

/// Tham số điều khiển tự tìm lại máy chủ LIVA trên LAN.
#[derive(Debug, Clone)]
pub struct DiscoveryConfig {
    pub enabled: bool,
    pub trigger_failures: u32,
    pub max_concurrent_probes: usize,
    pub tcp_probe_timeout: Duration,
    pub tls_probe_timeout: Duration,
    pub initial_cooldown: Duration,
    pub max_cooldown: Duration,
    pub full_subnet_scan_min_interval: Duration,
    pub refused_escalation_duration: Duration,
}

impl Default for DiscoveryConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            trigger_failures: DEFAULT_DISCOVERY_TRIGGER_FAILURES,
            max_concurrent_probes: DEFAULT_MAX_CONCURRENT_PROBES,
            tcp_probe_timeout: DEFAULT_TCP_PROBE_TIMEOUT,
            tls_probe_timeout: DEFAULT_TLS_PROBE_TIMEOUT,
            initial_cooldown: DEFAULT_DISCOVERY_INITIAL_COOLDOWN,
            max_cooldown: DEFAULT_DISCOVERY_MAX_COOLDOWN,
            full_subnet_scan_min_interval: DEFAULT_FULL_SUBNET_SCAN_MIN_INTERVAL,
            refused_escalation_duration: DEFAULT_REFUSED_ESCALATION_DURATION,
        }
    }
}

/// Phân loại nguyên nhân nối thất bại tới `active_host` để tách "Lyra tắt" khỏi "đổi IP".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DialFailureKind {
    /// Cổng đóng (`ECONNREFUSED`): máy đích còn sống trên LAN, thường là Lyra đang tắt.
    ConnectionRefused,
    /// Quá hạn hoặc không định tuyến được (`timeout`, `EHOSTUNREACH`, `ENETUNREACH`): dấu hiệu đổi IP.
    TimeoutOrUnreachable,
    /// Lỗi khác (sai chứng chỉ TLS, ngắt giữa chừng, lỗi giao thức, ...).
    Other,
}

/// Phân loại một `std::io::Error` từ `TcpStream::connect`.
pub fn classify_tcp_connect_error(err: &std::io::Error) -> DialFailureKind {
    match err.kind() {
        ErrorKind::ConnectionRefused => return DialFailureKind::ConnectionRefused,
        ErrorKind::TimedOut
        | ErrorKind::HostUnreachable
        | ErrorKind::NetworkUnreachable
        | ErrorKind::AddrNotAvailable => return DialFailureKind::TimeoutOrUnreachable,
        _ => {}
    }

    #[cfg(unix)]
    if let Some(code) = err.raw_os_error() {
        // Linux: ECONNREFUSED=111, ETIMEDOUT=110, EHOSTUNREACH=113, ENETUNREACH=101
        // macOS/BSD: ECONNREFUSED=61, ETIMEDOUT=60, EHOSTUNREACH=65, ENETUNREACH=51
        match code {
            111 | 61 => return DialFailureKind::ConnectionRefused,
            110 | 113 | 101 | 60 | 65 | 51 => return DialFailureKind::TimeoutOrUnreachable,
            _ => {}
        }
    }

    #[cfg(windows)]
    if let Some(code) = err.raw_os_error() {
        // WSAECONNREFUSED=10061, WSAETIMEDOUT=10060, WSAEHOSTUNREACH=10065, WSAENETUNREACH=10051
        match code {
            10061 => return DialFailureKind::ConnectionRefused,
            10060 | 10065 | 10051 => return DialFailureKind::TimeoutOrUnreachable,
            _ => {}
        }
    }

    DialFailureKind::Other
}

/// Kế hoạch dò được [`DiscoveryScheduler`] cấp phép cho một lần thử nối thất bại.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiscoveryPlan {
    /// Chưa đủ số lần lỗi hoặc đang trong nhịp nghỉ (cooldown).
    Skip,
    /// Chỉ dò Tầng 1 (`pinned_host` gốc + hàng xóm ARP); tuyệt đối không quét đủ `/24`.
    Tier1Only,
    /// Dò Tầng 1 trước; nếu không thấy mới quét Tầng 2 (phần còn lại của dải `/24`).
    Tier1ThenFullSubnet,
}

/// Bộ lập lịch tất định quản lý ngưỡng kích hoạt, tách nhánh `ECONNREFUSED` vs `timeout`,
/// cooldown Tầng 1 và trần cứng 1 lần quét đủ `/24` mỗi 30 phút.
#[derive(Debug, Clone)]
pub struct DiscoveryScheduler {
    cfg: DiscoveryConfig,
    consecutive_failures: u32,
    current_cooldown: Duration,
    last_attempt_at: Option<Instant>,
    last_full_subnet_scan_at: Option<Instant>,
    refused_since: Option<Instant>,
}

impl DiscoveryScheduler {
    pub fn new(cfg: DiscoveryConfig) -> Self {
        let initial = cfg.initial_cooldown;
        Self {
            cfg,
            consecutive_failures: 0,
            current_cooldown: initial,
            last_attempt_at: None,
            last_full_subnet_scan_at: None,
            refused_since: None,
        }
    }

    /// Đặt lại toàn bộ bộ đếm khi đã nối lại thành công, đổi IP thành công hoặc ghép đôi lại.
    pub fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.current_cooldown = self.cfg.initial_cooldown;
        self.last_attempt_at = None;
        self.refused_since = None;
    }

    /// Ghi nhận 1 lần nối thất bại tới `active_host` và trả về kế hoạch dò được phép.
    pub fn record_failure_and_plan(
        &mut self,
        kind: DialFailureKind,
        now: Instant,
    ) -> DiscoveryPlan {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);

        if kind == DialFailureKind::ConnectionRefused {
            self.refused_since.get_or_insert(now);
        } else {
            self.refused_since = None;
        }

        if !self.cfg.enabled || self.consecutive_failures < self.cfg.trigger_failures.max(1) {
            return DiscoveryPlan::Skip;
        }

        if let Some(last) = self.last_attempt_at
            && now.saturating_duration_since(last) < self.current_cooldown
        {
            return DiscoveryPlan::Skip;
        }

        let full_subnet_allowed_by_cap = self.last_full_subnet_scan_at.is_none_or(|last| {
            now.saturating_duration_since(last) >= self.cfg.full_subnet_scan_min_interval
        });

        let full_subnet_eligible = match kind {
            DialFailureKind::TimeoutOrUnreachable => true,
            DialFailureKind::ConnectionRefused => self.refused_since.is_some_and(|started| {
                now.saturating_duration_since(started) >= self.cfg.refused_escalation_duration
            }),
            DialFailureKind::Other => false,
        };

        if full_subnet_eligible && full_subnet_allowed_by_cap {
            DiscoveryPlan::Tier1ThenFullSubnet
        } else {
            DiscoveryPlan::Tier1Only
        }
    }

    /// Cập nhật lịch sử sau khi kết thúc một lượt dò.
    pub fn record_attempt_finished(
        &mut self,
        ran_full_subnet_scan: bool,
        found: bool,
        now: Instant,
    ) {
        if found {
            self.reset();
            return;
        }
        self.last_attempt_at = Some(now);
        if ran_full_subnet_scan {
            self.last_full_subnet_scan_at = Some(now);
        }
        let max_cd = self.cfg.max_cooldown.max(self.cfg.initial_cooldown);
        self.current_cooldown = self.current_cooldown.saturating_mul(2).min(max_cd);
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    pub fn last_full_subnet_scan_at(&self) -> Option<Instant> {
        self.last_full_subnet_scan_at
    }
}

/// Một địa chỉ đích ứng viên cho bước dò TLS 1.3 ghim vân tay.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProbeTarget {
    pub host: IpAddr,
    pub port: u16,
}

/// Danh sách ứng viên 2 tầng sinh ra cho một lượt dò LAN.
#[derive(Debug, Clone, Default)]
pub struct DiscoveryCandidates {
    /// Tầng 1: `pinned_host` gốc (nếu khác `active_host`) + hàng xóm đang hoạt động từ bảng ARP.
    pub tier1: Vec<ProbeTarget>,
    /// Tầng 2: phần còn lại của dải `/24` quanh Pi (tối đa 254 host, đã bỏ IP nằm ở Tầng 1).
    pub tier2_subnet: Vec<ProbeTarget>,
    /// Chỉ mở ngoại lệ loopback trong kiểm thử cục bộ; production LUÔN đặt `false`.
    pub allow_loopback_for_test: bool,
}

/// Kết quả một lượt chạy [`discover_pinned_server`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryOutcome {
    pub found: Option<ProbeTarget>,
    pub ran_full_subnet_scan: bool,
    pub probed_tier1: usize,
    pub probed_tier2: usize,
}

/// Nguồn cung cấp danh sách ứng viên LAN (tách trait để kiểm thử cục bộ không chạm mạng thật).
pub trait LanCandidateProvider: Send + Sync {
    fn collect_candidates(
        &self,
        active_host: &str,
        pinned_host: &str,
        port: u16,
    ) -> DiscoveryCandidates;
}

/// Kiểm tra địa chỉ IPv4 có thuộc mạng LAN riêng RFC1918 hợp lệ để dò hay không.
///
/// Chấp nhận duy nhất `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` và loại bỏ
/// octet cuối `.0` / `.255` (địa chỉ mạng / broadcast trong dải `/24`), loopback (`127/8`),
/// link-local (`169.254/16`), `0.0.0.0`, multicast (`224/4`), broadcast và mọi IP công cộng.
pub fn is_allowed_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _c, d] = ip.octets();
    if d == 0 || d == 255 {
        return false;
    }
    if ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
    {
        return false;
    }
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

fn is_rfc1918_host_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && (a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168))
}

fn is_target_allowed(ip: IpAddr, allow_loopback_for_test: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_allowed_lan_ipv4(v4) || (allow_loopback_for_test && v4.is_loopback()),
        IpAddr::V6(v6) => allow_loopback_for_test && v6.is_loopback(),
    }
}

/// Sinh toàn bộ ứng viên trong cùng dải `/24` với `local_ip` (tối đa 254 host `.1..=.254`),
/// loại bỏ chính `local_ip` và các IP trong `exclude`.
///
/// Nếu `local_ip` không phải địa chỉ RFC1918 hợp lệ (vd. loopback, link-local, public),
/// trả rỗng (fail-closed) để không bao giờ quét ngoài LAN riêng.
pub fn build_slash24_candidates(local_ip: Ipv4Addr, exclude: &[Ipv4Addr]) -> Vec<Ipv4Addr> {
    if !is_rfc1918_host_ipv4(local_ip) {
        return Vec::new();
    }
    let [a, b, c, _] = local_ip.octets();
    let mut skip: HashSet<Ipv4Addr> = exclude.iter().copied().collect();
    skip.insert(local_ip);

    let mut out = Vec::with_capacity(MAX_SUBNET_SCAN_HOSTS);
    for host_octet in 1u8..=254u8 {
        let candidate = Ipv4Addr::new(a, b, c, host_octet);
        if !skip.contains(&candidate) && is_allowed_lan_ipv4(candidate) {
            out.push(candidate);
        }
    }
    out
}

/// Phân tích nội dung `/proc/net/arp` (Linux) để lấy các hàng xóm IPv4 đang hoạt động (`flags != 0x0`)
/// thuộc đúng dải `/24` của `local_ip` và vượt qua [`is_allowed_lan_ipv4`].
pub fn parse_proc_net_arp(content: &str, local_ip: Ipv4Addr) -> Vec<Ipv4Addr> {
    if !is_rfc1918_host_ipv4(local_ip) {
        return Vec::new();
    }
    let prefix = &local_ip.octets()[0..3];
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for line in content.lines().skip(1) {
        let mut cols = line.split_whitespace();
        let Some(ip_str) = cols.next() else {
            continue;
        };
        let _hw_type = cols.next();
        let Some(flags_str) = cols.next() else {
            continue;
        };
        // Bỏ mục incomplete (0x0) hoặc không phải hex chuẩn.
        let flags_hex = flags_str
            .strip_prefix("0x")
            .or_else(|| flags_str.strip_prefix("0X"))
            .unwrap_or(flags_str);
        let Ok(flags) = u32::from_str_radix(flags_hex, 16) else {
            continue;
        };
        if flags == 0 {
            continue;
        }
        let Ok(ip) = ip_str.parse::<Ipv4Addr>() else {
            continue;
        };
        if ip != local_ip
            && is_allowed_lan_ipv4(ip)
            && &ip.octets()[0..3] == prefix
            && seen.insert(ip)
        {
            out.push(ip);
        }
    }
    out
}

/// Phân tích đầu ra `ip -4 -o addr show scope global` để tìm địa chỉ IPv4 LAN RFC1918 hợp lệ đầu tiên.
pub fn parse_ip_addr_output(stdout: &str) -> Option<Ipv4Addr> {
    for line in stdout.lines() {
        let mut tokens = line.split_whitespace();
        while let Some(tok) = tokens.next() {
            if tok == "inet"
                && let Some(cidr) = tokens.next()
                && let Some(ip) = parse_lan_ipv4_or_cidr(cidr)
            {
                return Some(ip);
            }
        }
    }
    None
}

fn parse_lan_ipv4_or_cidr(token: &str) -> Option<Ipv4Addr> {
    let ip_str = match token.split_once('/') {
        Some((ip_part, prefix_part)) => {
            if prefix_part.is_empty() || !prefix_part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let prefix: u8 = prefix_part.parse().ok()?;
            if prefix > 32 {
                return None;
            }
            ip_part
        }
        None => token,
    };
    let ip = ip_str.parse::<Ipv4Addr>().ok()?;
    is_allowed_lan_ipv4(ip).then_some(ip)
}

/// Dò địa chỉ IPv4 LAN riêng của chính máy chạy cầu nối (không `unsafe`, không gửi gói mạng).
pub fn detect_local_lan_ipv4(hint_host: &str) -> Option<Ipv4Addr> {
    let mut probe_targets: Vec<Ipv4Addr> = Vec::with_capacity(4);
    if let Ok(ip) = hint_host.trim().parse::<Ipv4Addr>()
        && is_rfc1918_host_ipv4(ip)
    {
        probe_targets.push(ip);
    }
    for fallback in [
        Ipv4Addr::new(192, 168, 1, 1),
        Ipv4Addr::new(10, 0, 0, 1),
        Ipv4Addr::new(172, 16, 0, 1),
    ] {
        if !probe_targets.contains(&fallback) {
            probe_targets.push(fallback);
        }
    }

    for target in probe_targets {
        if let Ok(sock) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            && sock.connect((target, 9)).is_ok()
            && let Ok(local) = sock.local_addr()
            && let IpAddr::V4(v4) = local.ip()
            && is_rfc1918_host_ipv4(v4)
        {
            return Some(v4);
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = std::process::Command::new("ip")
            .args(["-4", "-o", "addr", "show", "scope", "global"])
            .output()
            && out.status.success()
            && let Some(ip) = parse_ip_addr_output(&String::from_utf8_lossy(&out.stdout))
        {
            return Some(ip);
        }
    }

    None
}

/// Bộ cung cấp ứng viên LAN mặc định của hệ thống (production):
/// - Luôn tắt ngoại lệ loopback (`allow_loopback_for_test = false`).
/// - Tầng 1: `pinned_host` gốc (nếu khác `active_host`) + hàng xóm `/proc/net/arp`.
/// - Tầng 2: phần còn lại trong dải `/24` của Pi (tối đa 254 host, kẹp chặt RFC1918).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemLanCandidateProvider;

impl SystemLanCandidateProvider {
    fn read_arp_neighbors(local_ip: Ipv4Addr) -> Vec<Ipv4Addr> {
        let arp_path = Path::new("/proc/net/arp");
        let Ok(content) = std::fs::read_to_string(arp_path) else {
            return Vec::new();
        };
        parse_proc_net_arp(&content, local_ip)
    }
}

impl LanCandidateProvider for SystemLanCandidateProvider {
    fn collect_candidates(
        &self,
        active_host: &str,
        pinned_host: &str,
        port: u16,
    ) -> DiscoveryCandidates {
        if port == 0 {
            return DiscoveryCandidates::default();
        }

        let active_trimmed = active_host.trim();
        let pinned_trimmed = pinned_host.trim();

        // Khi chạy test/dev cục bộ trỏ loopback, không tự động quét LAN thật.
        let is_loopback_str = |s: &str| {
            s.eq_ignore_ascii_case("localhost")
                || s.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
        };
        if is_loopback_str(active_trimmed) && is_loopback_str(pinned_trimmed) {
            return DiscoveryCandidates::default();
        }

        let active_v4 = active_trimmed.parse::<Ipv4Addr>().ok();
        let pinned_v4 = pinned_trimmed.parse::<Ipv4Addr>().ok();
        let local_ip =
            detect_local_lan_ipv4(pinned_trimmed).or_else(|| detect_local_lan_ipv4(active_trimmed));

        let mut excluded: Vec<Ipv4Addr> = Vec::new();
        if let Some(ip) = active_v4 {
            excluded.push(ip);
        }

        let mut tier1_ips: Vec<Ipv4Addr> = Vec::new();
        if let Some(pin_ip) = pinned_v4
            && is_allowed_lan_ipv4(pin_ip)
            && Some(pin_ip) != active_v4
            && Some(pin_ip) != local_ip
        {
            tier1_ips.push(pin_ip);
            excluded.push(pin_ip);
        }

        let mut tier2_ips: Vec<Ipv4Addr> = Vec::new();
        if let Some(my_ip) = local_ip {
            for arp_ip in Self::read_arp_neighbors(my_ip) {
                if !excluded.contains(&arp_ip) && !tier1_ips.contains(&arp_ip) {
                    tier1_ips.push(arp_ip);
                    excluded.push(arp_ip);
                }
            }
            tier2_ips = build_slash24_candidates(my_ip, &excluded);
        }

        DiscoveryCandidates {
            tier1: tier1_ips
                .into_iter()
                .map(|ip| ProbeTarget {
                    host: IpAddr::V4(ip),
                    port,
                })
                .collect(),
            tier2_subnet: tier2_ips
                .into_iter()
                .map(|ip| ProbeTarget {
                    host: IpAddr::V4(ip),
                    port,
                })
                .collect(),
            allow_loopback_for_test: false,
        }
    }
}

/// Kiểm tra một ứng viên đơn lẻ bằng TCP + bắt tay TLS 1.3 ghim `server_fp` + ALPN `"liva-body-link/1"`.
///
/// Tuyệt đối không gửi `HELLO`, `auth_token` hay bất kỳ byte ứng dụng nào; sau khi khớp vân tay,
/// gửi TLS `close_notify` sạch (`shutdown`) để máy chủ LIVA thoát yên lặng ở nhánh `Ok(Ok(None))`.
pub async fn probe_candidate_tls(
    target: ProbeTarget,
    connector: &TlsConnector,
    tcp_timeout: Duration,
    tls_timeout: Duration,
    allow_loopback_for_test: bool,
) -> bool {
    if target.port == 0 || !is_target_allowed(target.host, allow_loopback_for_test) {
        return false;
    }

    let tcp =
        match tokio::time::timeout(tcp_timeout, TcpStream::connect((target.host, target.port)))
            .await
        {
            Ok(Ok(stream)) => stream,
            _ => return false,
        };
    let _ = tcp.set_nodelay(true);

    let mut tls =
        match tokio::time::timeout(tls_timeout, connector.connect(body_link_server_name(), tcp))
            .await
        {
            Ok(Ok(stream)) => stream,
            _ => return false,
        };

    let alpn_ok = tls.get_ref().1.alpn_protocol() == Some(ALPN_PROTOCOL);
    let _ = tokio::time::timeout(DEFAULT_PROBE_SHUTDOWN_TIMEOUT, tls.shutdown()).await;
    alpn_ok
}

async fn probe_batch(
    targets: Vec<ProbeTarget>,
    connector: TlsConnector,
    cfg: &DiscoveryConfig,
    allow_loopback_for_test: bool,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> (Option<ProbeTarget>, usize) {
    let filtered: Vec<ProbeTarget> = targets
        .into_iter()
        .filter(|t| t.port != 0 && is_target_allowed(t.host, allow_loopback_for_test))
        .collect();
    if filtered.is_empty() {
        return (None, 0);
    }

    let max_conc = cfg.max_concurrent_probes.max(1);
    let sem = Arc::new(Semaphore::new(max_conc));
    let mut set: JoinSet<Option<ProbeTarget>> = JoinSet::new();
    let mut probed_count: usize = 0;

    let mut shutdown_open = true;
    for target in filtered {
        if *shutdown_rx.borrow() {
            set.abort_all();
            return (None, probed_count);
        }
        let permit = loop {
            tokio::select! {
                changed = shutdown_rx.changed(), if shutdown_open => {
                    match changed {
                        Ok(()) => {
                            if *shutdown_rx.borrow() {
                                set.abort_all();
                                return (None, probed_count);
                            }
                        }
                        Err(_) => {
                            shutdown_open = false;
                        }
                    }
                }
                p = Arc::clone(&sem).acquire_owned() => match p {
                    Ok(p) => break p,
                    Err(_) => {
                        set.abort_all();
                        return (None, probed_count);
                    }
                },
                Some(done) = set.join_next(), if !set.is_empty() => {
                    probed_count = probed_count.saturating_add(1);
                    if let Ok(Some(matched)) = done {
                        set.abort_all();
                        return (Some(matched), probed_count);
                    }
                }
            }
        };

        let task_connector = connector.clone();
        let tcp_timeout = cfg.tcp_probe_timeout;
        let tls_timeout = cfg.tls_probe_timeout;
        set.spawn(async move {
            let _permit = permit;
            if probe_candidate_tls(
                target,
                &task_connector,
                tcp_timeout,
                tls_timeout,
                allow_loopback_for_test,
            )
            .await
            {
                Some(target)
            } else {
                None
            }
        });
    }

    while !set.is_empty() {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    set.abort_all();
                    return (None, probed_count);
                }
            }
            Some(done) = set.join_next() => {
                probed_count = probed_count.saturating_add(1);
                if let Ok(Some(matched)) = done {
                    set.abort_all();
                    return (Some(matched), probed_count);
                }
            }
        }
    }

    (None, probed_count)
}

/// Thực thi dò máy chủ LIVA đã ghép đôi theo [`DiscoveryPlan`], xác thực cứng bằng `server_fp`.
pub async fn discover_pinned_server(
    rec: &PairedServerRecord,
    identity: &SelfSignedIdentity,
    cfg: &DiscoveryConfig,
    plan: DiscoveryPlan,
    provider: &dyn LanCandidateProvider,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> DiscoveryOutcome {
    if plan == DiscoveryPlan::Skip || !cfg.enabled || *shutdown_rx.borrow() {
        return DiscoveryOutcome {
            found: None,
            ran_full_subnet_scan: false,
            probed_tier1: 0,
            probed_tier2: 0,
        };
    }

    let client_cfg = match build_client_config(identity, ServerCertPolicy::Pinned(rec.server_fp)) {
        Ok(c) => c,
        Err(err) => {
            debug!(error = %err, "không dựng được cấu hình TLS ghim vân tay cho bộ dò LAN");
            return DiscoveryOutcome {
                found: None,
                ran_full_subnet_scan: false,
                probed_tier1: 0,
                probed_tier2: 0,
            };
        }
    };
    let connector = TlsConnector::from(client_cfg);

    let candidates = provider.collect_candidates(&rec.host, &rec.pinned_host, rec.port);
    let allow_loopback = candidates.allow_loopback_for_test;

    // Tầng 1: pinned_host + hàng xóm ARP
    let (tier1_match, probed_tier1) = probe_batch(
        candidates.tier1,
        connector.clone(),
        cfg,
        allow_loopback,
        shutdown_rx,
    )
    .await;
    if let Some(matched) = tier1_match {
        return DiscoveryOutcome {
            found: Some(matched),
            ran_full_subnet_scan: false,
            probed_tier1,
            probed_tier2: 0,
        };
    }

    if plan != DiscoveryPlan::Tier1ThenFullSubnet || *shutdown_rx.borrow() {
        return DiscoveryOutcome {
            found: None,
            ran_full_subnet_scan: false,
            probed_tier1,
            probed_tier2: 0,
        };
    }

    // Tầng 2: kẹp tối đa MAX_SUBNET_SCAN_HOSTS ứng viên trong dải /24
    let tier2_capped: Vec<ProbeTarget> = candidates
        .tier2_subnet
        .into_iter()
        .take(MAX_SUBNET_SCAN_HOSTS)
        .collect();
    let ran_full = !tier2_capped.is_empty();
    let (tier2_match, probed_tier2) =
        probe_batch(tier2_capped, connector, cfg, allow_loopback, shutdown_rx).await;

    DiscoveryOutcome {
        found: tier2_match,
        ran_full_subnet_scan: ran_full,
        probed_tier1,
        probed_tier2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_lan_ipv4_accepts_only_rfc1918_non_network_non_broadcast() {
        // Hợp lệ: RFC1918
        assert!(is_allowed_lan_ipv4(Ipv4Addr::new(192, 168, 1, 49)));
        assert!(is_allowed_lan_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(is_allowed_lan_ipv4(Ipv4Addr::new(10, 255, 255, 254)));
        assert!(is_allowed_lan_ipv4(Ipv4Addr::new(172, 16, 0, 1)));
        assert!(is_allowed_lan_ipv4(Ipv4Addr::new(172, 31, 255, 254)));

        // Bị chặn: loopback, link-local, unspecified, public, multicast, broadcast, .0/.255, CGNAT
        for blocked in [
            Ipv4Addr::new(127, 0, 0, 1),
            Ipv4Addr::new(127, 0, 0, 2),
            Ipv4Addr::new(169, 254, 169, 254),
            Ipv4Addr::new(0, 0, 0, 0),
            Ipv4Addr::new(8, 8, 8, 8),
            Ipv4Addr::new(1, 1, 1, 1),
            Ipv4Addr::new(172, 15, 0, 1),
            Ipv4Addr::new(172, 32, 0, 1),
            Ipv4Addr::new(100, 64, 0, 1),
            Ipv4Addr::new(224, 0, 0, 251),
            Ipv4Addr::new(255, 255, 255, 255),
            Ipv4Addr::new(192, 168, 1, 0),
            Ipv4Addr::new(192, 168, 1, 255),
            Ipv4Addr::new(10, 1, 2, 0),
            Ipv4Addr::new(10, 1, 2, 255),
        ] {
            assert!(
                !is_allowed_lan_ipv4(blocked),
                "phải chặn địa chỉ không phải LAN riêng hợp lệ: {blocked}"
            );
        }
    }

    #[test]
    fn slash24_candidates_are_capped_at_254_and_exclude_self_and_others() {
        let self_ip = Ipv4Addr::new(192, 168, 1, 55);
        let active_ip = Ipv4Addr::new(192, 168, 1, 49);
        let list = build_slash24_candidates(self_ip, &[active_ip]);
        assert_eq!(list.len(), 252);
        assert!(list.len() <= MAX_SUBNET_SCAN_HOSTS);
        assert!(!list.contains(&self_ip));
        assert!(!list.contains(&active_ip));
        assert!(!list.contains(&Ipv4Addr::new(192, 168, 1, 0)));
        assert!(!list.contains(&Ipv4Addr::new(192, 168, 1, 255)));
        assert!(list.contains(&Ipv4Addr::new(192, 168, 1, 1)));
        assert!(list.contains(&Ipv4Addr::new(192, 168, 1, 254)));

        // Fail-closed nếu local_ip không phải RFC1918
        assert!(build_slash24_candidates(Ipv4Addr::LOCALHOST, &[]).is_empty());
        assert!(build_slash24_candidates(Ipv4Addr::new(8, 8, 8, 8), &[]).is_empty());
        assert!(build_slash24_candidates(Ipv4Addr::new(169, 254, 1, 5), &[]).is_empty());
    }

    #[test]
    fn parses_proc_net_arp_filtering_incomplete_and_foreign_subnets() {
        let sample = "\
IP address       HW type     Flags       HW address            Mask     Device
192.168.1.1      0x1         0x2         aa:bb:cc:dd:ee:01     *        wlan0
192.168.1.49     0x1         0x2         aa:bb:cc:dd:ee:02     *        wlan0
192.168.1.55     0x1         0x2         aa:bb:cc:dd:ee:03     *        wlan0
192.168.1.99     0x1         0x0         00:00:00:00:00:00     *        wlan0
192.168.2.10     0x1         0x2         aa:bb:cc:dd:ee:04     *        eth0
8.8.8.8          0x1         0x2         aa:bb:cc:dd:ee:05     *        wlan0
127.0.0.1        0x1         0x2         00:00:00:00:00:00     *        lo
192.168.1.49     0x1         0x2         aa:bb:cc:dd:ee:02     *        wlan0
";
        let got = parse_proc_net_arp(sample, Ipv4Addr::new(192, 168, 1, 55));
        assert_eq!(
            got,
            vec![
                Ipv4Addr::new(192, 168, 1, 1),
                Ipv4Addr::new(192, 168, 1, 49)
            ]
        );
    }

    #[test]
    fn parses_linux_ip_addr_output() {
        let sample = "\
2: eth0    inet 169.254.10.2/16 scope global eth0\\       valid_lft forever
3: wlan0   inet 192.168.1.55/24 brd 192.168.1.255 scope global dynamic wlan0\\       valid_lft 3200sec
";
        assert_eq!(
            parse_ip_addr_output(sample),
            Some(Ipv4Addr::new(192, 168, 1, 55))
        );
    }

    #[test]
    fn parse_ip_addr_output_rejects_network_broadcast_and_malformed_cidr() {
        for bad in [
            "2: wlan0 inet 192.168.1.0/24 scope global wlan0\n",
            "2: wlan0 inet 192.168.1.255/24 scope global wlan0\n",
            "2: wlan0 inet 192.168.1.5/999 scope global wlan0\n",
            "2: wlan0 inet 192.168.1.5/abc scope global wlan0\n",
            "2: wlan0 inet 192.168.1.5/24/extra scope global wlan0\n",
            "2: wlan0 inet 192.168.1.5/ scope global wlan0\n",
        ] {
            assert_eq!(parse_ip_addr_output(bad), None, "phải từ chối {bad:?}");
        }
        assert_eq!(
            parse_ip_addr_output("2: wlan0 inet 10.0.0.12 scope global wlan0\n"),
            Some(Ipv4Addr::new(10, 0, 0, 12))
        );
    }

    #[test]
    fn scheduler_separates_conn_refused_from_timeout_and_enforces_30min_subnet_cap() {
        let cfg = DiscoveryConfig::default();
        let mut sched = DiscoveryScheduler::new(cfg);
        let t0 = Instant::now();

        // Lần 1 và 2: chưa đủ ngưỡng N=3 -> Skip
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::ConnectionRefused, t0),
            DiscoveryPlan::Skip
        );
        assert_eq!(
            sched.record_failure_and_plan(
                DialFailureKind::ConnectionRefused,
                t0 + Duration::from_secs(2)
            ),
            DiscoveryPlan::Skip
        );

        // Lần 3 với ECONNREFUSED (Lyra đang tắt): CHỈ Tier1Only, tuyệt đối không quét /24!
        let t3 = t0 + Duration::from_secs(5);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::ConnectionRefused, t3),
            DiscoveryPlan::Tier1Only
        );
        sched.record_attempt_finished(false, false, t3);

        // Trong cooldown 60s -> Skip
        assert_eq!(
            sched.record_failure_and_plan(
                DialFailureKind::ConnectionRefused,
                t3 + Duration::from_secs(30)
            ),
            DiscoveryPlan::Skip
        );

        // Sau 10 phút vẫn ECONNREFUSED -> vẫn CHỈ Tier1Only (chưa đủ 30 phút leo thang)
        let t_10m = t0 + Duration::from_secs(10 * 60);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::ConnectionRefused, t_10m),
            DiscoveryPlan::Tier1Only
        );
        sched.record_attempt_finished(false, false, t_10m);

        // Sau 31 phút bị ECONNREFUSED liên tục -> cho phép 1 lần quét /24
        let t_31m = t0 + Duration::from_secs(31 * 60);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::ConnectionRefused, t_31m),
            DiscoveryPlan::Tier1ThenFullSubnet
        );
        sched.record_attempt_finished(true, false, t_31m);

        // 10 phút sau đó (t_41m, đã hết cooldown 300s nhưng CHƯA đủ trần 30 phút cho /24) ->
        // dù đổi sang TimeoutOrUnreachable vẫn bị kẹp xuống Tier1Only!
        let t_41m = t_31m + Duration::from_secs(10 * 60);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::TimeoutOrUnreachable, t_41m),
            DiscoveryPlan::Tier1Only
        );
        sched.record_attempt_finished(false, false, t_41m);

        // Sau đủ 30 phút kể từ lần quét /24 gần nhất (t_62m) với TimeoutOrUnreachable -> lại mở /24
        let t_62m = t_31m + Duration::from_secs(31 * 60);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::TimeoutOrUnreachable, t_62m),
            DiscoveryPlan::Tier1ThenFullSubnet
        );
    }

    #[test]
    fn scheduler_allows_full_subnet_immediately_on_timeout_after_n3_then_caps_30min() {
        let cfg = DiscoveryConfig::default();
        let mut sched = DiscoveryScheduler::new(cfg);
        let t0 = Instant::now();

        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::TimeoutOrUnreachable, t0),
            DiscoveryPlan::Skip
        );
        assert_eq!(
            sched.record_failure_and_plan(
                DialFailureKind::TimeoutOrUnreachable,
                t0 + Duration::from_secs(3)
            ),
            DiscoveryPlan::Skip
        );
        // Lần 3 bị timeout/unreachable (dấu hiệu đổi IP) -> mở ngay Tier1ThenFullSubnet
        let t3 = t0 + Duration::from_secs(7);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::TimeoutOrUnreachable, t3),
            DiscoveryPlan::Tier1ThenFullSubnet
        );
        sched.record_attempt_finished(true, false, t3);

        // Cooldown 60s xong -> chỉ Tier1Only vì trần cứng /24 là 30 phút
        let t_2m = t3 + Duration::from_secs(120);
        assert_eq!(
            sched.record_failure_and_plan(DialFailureKind::TimeoutOrUnreachable, t_2m),
            DiscoveryPlan::Tier1Only
        );
        sched.record_attempt_finished(false, false, t_2m);

        // Cooldown tăng bậc (60 -> 120 -> 240 -> kẹp 300s)
        assert_eq!(
            sched.record_failure_and_plan(
                DialFailureKind::TimeoutOrUnreachable,
                t_2m + Duration::from_secs(100)
            ),
            DiscoveryPlan::Skip
        );
    }

    #[test]
    fn classify_tcp_error_distinguishes_refused_and_unreachable() {
        let refused = std::io::Error::new(ErrorKind::ConnectionRefused, "refused");
        assert_eq!(
            classify_tcp_connect_error(&refused),
            DialFailureKind::ConnectionRefused
        );

        let timed_out = std::io::Error::new(ErrorKind::TimedOut, "timed out");
        assert_eq!(
            classify_tcp_connect_error(&timed_out),
            DialFailureKind::TimeoutOrUnreachable
        );

        let host_unreach = std::io::Error::new(ErrorKind::HostUnreachable, "host unreachable");
        assert_eq!(
            classify_tcp_connect_error(&host_unreach),
            DialFailureKind::TimeoutOrUnreachable
        );

        let other = std::io::Error::new(ErrorKind::BrokenPipe, "broken pipe");
        assert_eq!(classify_tcp_connect_error(&other), DialFailureKind::Other);
    }
}
