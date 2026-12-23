#![forbid(unsafe_code)]
//! Binary CLI `liva-cup-bridge`: cầu nối chạy trên cốc (Raspberry Pi) nối WebView localhost với LIVA Body Link TLS 1.3.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use clap::Parser;
use liva_cup_bridge::{
    BridgeConfig, BridgeServer, DEFAULT_MAX_LOCAL_CLIENTS, DEFAULT_OFFLINE_TZ_OFFSET_MINUTES,
    DEFAULT_WAKE_CLASSIFIER_FILE, DEFAULT_WAKE_REFRACTORY_MS, DEFAULT_WAKE_THRESHOLD,
    DEFAULT_WLED_MAX_BRIGHTNESS, DiscoveryConfig, HardwareAecMode, HealthConfig, McpServerConfig,
    OfflineAsrConfig, WakeWordConfig, WledConfig, compute_model_dir_sha256, format_health_report,
    parse_offline_min_confidence, parse_wake_threshold, run_health_check_with_audio,
    session_audio::{self, DEFAULT_SOCKET_PATH, SessionAudioProbe},
};
use tracing::{error, info};

#[derive(Debug, Parser)]
#[command(
    name = "liva-cup-bridge",
    about = "LIVA Body Link v1 cup bridge (TLS 1.3 + SPAKE2 upstream, loopback HTTP/WS localhost)"
)]
struct Cli {
    /// Địa chỉ lắng nghe nội bộ cho HTTP/WebSocket (chỉ chấp nhận loopback, mặc định 127.0.0.1:9444).
    #[arg(long, default_value = "127.0.0.1:9444")]
    ws_bind: SocketAddr,

    /// Thư mục lưu chứng chỉ cốc và hồ sơ máy chủ đã ghép (tệp quyền 0600 trên Unix).
    #[arg(long, default_value = "/var/lib/liva-cup-bridge")]
    state_dir: PathBuf,

    /// Thư mục chứa bundle web của cốc (ví dụ liva-ui/dist) phục vụ tại http://127.0.0.1:9444/.
    #[arg(long)]
    web_dir: Option<PathBuf>,

    /// Tuỳ chọn ghi token phiên cục bộ ra tệp quyền 0600 (tuyệt đối không in ra log/stdout).
    #[arg(long)]
    session_token_file: Option<PathBuf>,

    /// Số kết nối WebSocket cục bộ đồng thời tối đa.
    #[arg(long, default_value_t = DEFAULT_MAX_LOCAL_CLIENTS)]
    max_clients: usize,

    /// Tên hiển thị thiết bị cốc gửi trong HELLO và PAIR_START.
    #[arg(long, default_value = "liva-cup")]
    device_name: String,

    /// Thời gian backoff khởi đầu khi nối lại (ms).
    #[arg(long, default_value_t = 1000)]
    initial_backoff_ms: u64,

    /// Trần backoff tối đa khi nối lại (ms).
    #[arg(long, default_value_t = 30_000)]
    max_backoff_ms: u64,

    /// URL gốc cố định của ESP32 WLED trong mạng cục bộ (chỉ IP LAN RFC1918/ULA hoặc *.local, ví dụ http://wled-lyra.local; cấm loopback ở production).
    #[arg(long)]
    wled_url: Option<String>,

    /// Trần độ sáng tối đa cho WLED (0..=128) để tôn trọng giới hạn dòng ABL 500 mA.
    #[arg(long, default_value_t = DEFAULT_WLED_MAX_BRIGHTNESS)]
    wled_max_brightness: u8,

    /// Timeout cho mỗi lời gọi HTTP tới ESP32 WLED (ms).
    #[arg(long, default_value_t = 2500)]
    wled_timeout_ms: u64,

    /// Số dòng GPIO trên Linux để đọc nút tắt mic phần mềm (ví dụ 17 cho GPIO17 / pin 11 Pi 5).
    /// Mặc định tắt để máy phát triển không chạm thiết bị GPIO.
    #[arg(long)]
    mute_button_gpio: Option<u32>,

    /// Đường dẫn character device GPIO tuỳ chọn (mặc định tự dò GPIO<line> / pinctrl-rp1 / /dev/gpiochip0).
    #[arg(long)]
    mute_button_chip: Option<PathBuf>,

    /// Chế độ chỉ-đọc in tình trạng cốc (ghép đôi, nối LIVA, WLED, mic, âm thanh, phiên bản) rồi thoát; tuyệt đối không in bí mật.
    #[arg(long, alias = "status", default_value_t = false)]
    health: bool,

    /// Timeout kiểm tra kết nối TCP tới LIVA trong chế độ --health (ms).
    #[arg(long, default_value_t = 2000)]
    health_timeout_ms: u64,

    /// Chính sách quảng bá capability `hardware_aec` trong khung HELLO (`auto` | `off` | `on`).
    /// Mặc định `auto`: chỉ báo khi cả sink lẫn nguồn thu mặc định là ReSpeaker XVF3800.
    #[arg(long, value_enum, default_value_t = HardwareAecMode::Auto)]
    hardware_aec: HardwareAecMode,

    /// Tắt tự dò lại máy chủ LIVA trong mạng LAN riêng khi địa chỉ cũ không nối được (K195).
    #[arg(long, default_value_t = false)]
    disable_lan_discovery: bool,

    /// Đường dẫn tệp thực thi sidecar ASR ngoại tuyến (nhận PCM16 16 kHz mono qua stdin, xuất JSON qua stdout).
    /// Mặc định TẮT: khi không truyền cờ này, chế độ ngoại tuyến hoàn toàn không chạy (K252).
    #[arg(long)]
    offline_asr_sidecar: Option<PathBuf>,

    /// Thư mục chứa model ASR ngoại tuyến (bắt buộc khi bật `--offline-asr-sidecar`).
    #[arg(long)]
    offline_asr_model_dir: Option<PathBuf>,

    /// Mã băm SHA-256 (64 ký tự hex) bắt buộc của thư mục model ngoại tuyến; sai hash từ chối fail-closed (K252).
    #[arg(long)]
    offline_asr_model_sha256: Option<String>,

    /// Ngưỡng độ tin cậy tối thiểu `[0.0, 1.0]` của dòng JSON từ sidecar ASR ngoại tuyến (KA90 / N94).
    /// Mặc định giữ `0.0`: việc chọn ngưỡng vận hành thuộc phép đo `N44`.
    #[arg(
        long,
        default_value_t = 0.0,
        allow_hyphen_values = true,
        value_parser = parse_offline_min_confidence
    )]
    offline_asr_min_confidence: f32,

    /// Số giây mất nối PC liên tục trước khi bật chế độ lệnh ngoại tuyến (K109 §4: mặc định 30 s).
    #[arg(long, default_value_t = 30)]
    offline_grace_secs: u64,

    /// Số giây chờ khi khởi động lạnh mà PC đang tắt sẵn trước khi bật chế độ ngoại tuyến (K109 §4: mặc định 20 s).
    #[arg(long, default_value_t = 20)]
    offline_cold_boot_grace_secs: u64,

    /// Hạn tối đa (ms) cho lệnh ngoại tuyến đang chạy hoàn tất khi PC nối lại (K109 §4: mặc định 3000 ms, kẹp <= 3000).
    #[arg(long, default_value_t = 3000)]
    offline_drain_timeout_ms: u64,

    /// Độ lệch múi giờ địa phương so với UTC tính bằng phút cho lệnh hỏi giờ ngoại tuyến (mặc định +420 = UTC+7).
    #[arg(long, default_value_t = DEFAULT_OFFLINE_TZ_OFFSET_MINUTES, allow_hyphen_values = true)]
    offline_tz_offset_minutes: i32,

    /// In mã băm SHA-256 của thư mục model ngoại tuyến (đúng thuật toán cầu nối kiểm trước khi chạy
    /// sidecar) rồi thoát. `install.sh --offline-asr` dùng giá trị này cho `--offline-asr-model-sha256` (KA71).
    #[arg(long, value_name = "THƯ_MỤC")]
    print_offline_model_sha256: Option<PathBuf>,

    /// Đường dẫn binary sidecar dò từ đánh thức cục bộ (`liva-cup-wake`). Mặc định TẮT (KA96).
    #[arg(long)]
    wake_sidecar: Option<PathBuf>,

    /// Thư mục chứa cả ba tệp model `.onnx` cho `liva-cup-wake` (bắt buộc khi bật `--wake-sidecar`).
    #[arg(long)]
    wake_model_dir: Option<PathBuf>,

    /// SHA-256 (64 hex) của `wakeword_melspec.onnx` (fail-closed trước `spawn`, KA96).
    #[arg(long)]
    wake_melspec_sha256: Option<String>,

    /// SHA-256 (64 hex) của `wakeword_embedding.onnx` (fail-closed trước `spawn`, KA96).
    #[arg(long)]
    wake_embedding_sha256: Option<String>,

    /// SHA-256 (64 hex) của classifier `.onnx` (fail-closed trước `spawn`, KA96).
    #[arg(long)]
    wake_classifier_sha256: Option<String>,

    /// Tên tệp classifier đơn lẻ trong `--wake-model-dir` (mặc định `wake_liva_en_v3.onnx`).
    #[arg(long, default_value = DEFAULT_WAKE_CLASSIFIER_FILE)]
    wake_classifier_name: String,

    /// Ngưỡng kích hoạt classifier `[0.30, 0.95]` cho `liva-cup-wake`.
    #[arg(
        long,
        default_value_t = DEFAULT_WAKE_THRESHOLD,
        allow_hyphen_values = true,
        value_parser = parse_wake_threshold
    )]
    wake_threshold: f32,

    /// Khoảng chống lặp sau mỗi lần phát hiện từ gọi (ms).
    #[arg(long, default_value_t = DEFAULT_WAKE_REFRACTORY_MS)]
    wake_refractory_ms: u64,

    /// Socket Unix của helper âm thanh trong phiên người dùng (N89 phần 2). Bridge nối tới đây để chỉnh
    /// âm lượng và dò sink/nguồn thu mặc định; ở chế độ `--session-audio-helper` đây là socket được tạo.
    #[arg(long, default_value = DEFAULT_SOCKET_PATH)]
    session_audio_socket: PathBuf,

    /// Chạy chế độ HELPER âm thanh (thay vì cầu nối): phải chạy trong phiên của user kiosk (unit
    /// `systemd --user`) để gọi được `wpctl` tới PipeWire của phiên. Chỉ nhận lệnh có kiểu từ uid của
    /// `--session-audio-peer-user`.
    #[arg(long, default_value_t = false)]
    session_audio_helper: bool,

    /// Tên user chạy bridge hệ thống: chỉ uid này được nối vào socket helper (kiểm `SO_PEERCRED`).
    #[arg(long, default_value = "liva")]
    session_audio_peer_user: String,

    /// CHỈ DÙNG CHO KIỂM THỬ/DEV: cho phép `--wled-url` trỏ tới loopback (127.0.0.1/localhost/[::1]).
    /// Mặc định tắt ở production (SEC-CUP-01); tên miền `*.local` phân giải về loopback vẫn luôn bị chặn.
    #[arg(long, default_value_t = false, hide = true)]
    allow_loopback_wled_for_test: bool,
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    if let Some(dir) = cli.print_offline_model_sha256.as_deref() {
        match compute_model_dir_sha256(dir) {
            Ok(hex) => {
                println!("{hex}");
                return;
            }
            Err(err) => {
                eprintln!("liva-cup-bridge: {err}");
                std::process::exit(2);
            }
        }
    }
    if cli.session_audio_helper {
        liva_cup_bridge::init_bridge_logging();
        let Some(uid) = session_audio::lookup_uid(&cli.session_audio_peer_user) else {
            eprintln!(
                "liva-cup-bridge: không tìm thấy user '{}' trong /etc/passwd",
                cli.session_audio_peer_user
            );
            std::process::exit(2);
        };
        let cfg = session_audio::HelperConfig::new(cli.session_audio_socket, uid);
        #[cfg(unix)]
        let stop = async {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                () = async { match term.as_mut() { Some(t) => { t.recv().await; } None => std::future::pending().await } } => {}
            }
        };
        #[cfg(not(unix))]
        let stop = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        if let Err(err) = session_audio::run_helper(cfg, stop).await {
            error!(error = %err, "helper âm thanh phiên người dùng dừng vì lỗi");
            std::process::exit(2);
        }
        return;
    }
    let wled = cli.wled_url.map(|base_url| WledConfig {
        base_url,
        timeout: Duration::from_millis(cli.wled_timeout_ms.max(250)),
        max_brightness: cli.wled_max_brightness.min(DEFAULT_WLED_MAX_BRIGHTNESS),
        allow_loopback_for_test: cli.allow_loopback_wled_for_test,
    });

    if cli.health {
        let health_cfg = HealthConfig {
            state_dir: cli.state_dir,
            wled,
            connect_timeout: Duration::from_millis(cli.health_timeout_ms.max(200)),
            web_dir: cli.web_dir,
        };
        let probe = SessionAudioProbe::new(cli.session_audio_socket.clone());
        let report = run_health_check_with_audio(&health_cfg, &probe).await;
        print!("{}", format_health_report(&report));
        if !report.is_healthy() {
            std::process::exit(1);
        }
        return;
    }

    liva_cup_bridge::init_bridge_logging();
    if cli.allow_loopback_wled_for_test {
        tracing::warn!(
            "SEC-CUP-01: đang bật cờ dev/test --allow-loopback-wled-for-test; KHÔNG dùng cờ này trên Raspberry Pi production"
        );
    }
    let init_backoff_ms = cli.initial_backoff_ms.max(250);
    let max_backoff_ms = cli.max_backoff_ms.max(init_backoff_ms);
    let cfg = BridgeConfig {
        ws_bind: cli.ws_bind,
        state_dir: cli.state_dir,
        web_dir: cli.web_dir,
        session_token_file: cli.session_token_file,
        max_clients: cli.max_clients,
        device_name: cli.device_name,
        initial_backoff: Duration::from_millis(init_backoff_ms),
        max_backoff: Duration::from_millis(max_backoff_ms),
        mcp: McpServerConfig {
            wled,
            camera_tool_enabled: false, // Tắt cứng ở v1 theo QD-BODYLINK Q7
            ..McpServerConfig::default()
        },
        mute_button_gpio: cli.mute_button_gpio,
        mute_button_chip: cli.mute_button_chip,
        hardware_aec: cli.hardware_aec,
        session_audio_socket: cli.session_audio_socket,
        discovery: DiscoveryConfig {
            enabled: !cli.disable_lan_discovery,
            ..DiscoveryConfig::default()
        },
        offline_asr: OfflineAsrConfig {
            sidecar_bin: cli.offline_asr_sidecar,
            model_dir: cli.offline_asr_model_dir,
            model_sha256: cli.offline_asr_model_sha256,
            offline_grace: Duration::from_secs(cli.offline_grace_secs),
            cold_boot_grace: Duration::from_secs(cli.offline_cold_boot_grace_secs),
            drain_timeout: Duration::from_millis(cli.offline_drain_timeout_ms.min(3000)),
            tz_offset_minutes: cli.offline_tz_offset_minutes,
            min_confidence: cli.offline_asr_min_confidence,
            ..OfflineAsrConfig::default()
        },
        wake_word: WakeWordConfig {
            sidecar_bin: cli.wake_sidecar,
            model_dir: cli.wake_model_dir,
            melspec_sha256: cli.wake_melspec_sha256,
            embedding_sha256: cli.wake_embedding_sha256,
            classifier_sha256: cli.wake_classifier_sha256,
            classifier_name: cli.wake_classifier_name,
            threshold: cli.wake_threshold,
            refractory_ms: cli.wake_refractory_ms,
            ..WakeWordConfig::default()
        },
        ..BridgeConfig::default()
    };

    let handle = match BridgeServer::start(cfg).await {
        Ok(h) => h,
        Err(err) => {
            error!(error = %err, "không khởi động được liva-cup-bridge");
            std::process::exit(2);
        }
    };

    info!(
        local_addr = %handle.local_addr(),
        cup_fp = %handle.cup_fingerprint_hex(),
        "liva-cup-bridge sẵn sàng (nhấn Ctrl+C để dừng)"
    );

    let _ = tokio::signal::ctrl_c().await;
    handle.shutdown().await;
}
