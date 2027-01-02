#![forbid(unsafe_code)]
//! Kiểm thử tích hợp & an ninh cho chế độ lệnh tiếng Việt ngoại tuyến qua sidecar ASR stdin/stdout (K252).
//!
//! Dùng chính tệp nhị phân kiểm thử làm sidecar giả (`--mock-sidecar-worker --model-dir <dir>`),
//! không phụ thuộc Python/shell/WSL, chạy đồng nhất trên macOS, Linux và Windows với tiến trình OS thật.
//!
//! Bao phủ đầy đủ các tiêu chí K252:
//! 1. Mặc định TẮT (`OfflineAsrConfig::default()`): không sinh sidecar, 0 đổi hành vi hiện tại.
//! 2. Cả 3 nhóm lệnh (`GetTime`, `Volume` kẹp `0..=100`, `Timer` đặt/hỏi/huỷ) + câu ngoài miền không làm gì
//!    + kiểm tra `env_clear()` không rò biến nhạy cảm + thu hồi tiến trình thật khi tắt cầu nối.
//! 3. Sai SHA-256 thư mục model -> từ chối fail-closed, 0 tiến trình sidecar được tạo.
//! 4. `MicMuteState::Muted` -> dừng hẳn sidecar, kiểm tra PID hệ điều hành thoát thật, chặn mọi lệnh khi mute.
//! 5. PC nối lại (`ConnectionState::Connected`) -> dừng & thu hồi PID sidecar thật (cho lệnh đang giải mã
//!    kịp hoàn tất trong cửa sổ drain `<= 3 s`), đồng thời bộ hẹn giờ cục bộ vẫn chạy tiếp và kêu đúng hạn.

use std::future::Future;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use liva_body_link::{
    BodyLinkMessage, IdentityRole, MicIn, PairedDeviceRecord, SelfSignedIdentity, encode_envelope,
    hash_auth_token,
};
use liva_body_sim::{SimConfig, SimServer};
use liva_cup_bridge::offline_command::VolumeCommand;
use liva_cup_bridge::{
    BridgeConfig, BridgeControlEvent, BridgeHandle, BridgeServer, ClientControlCommand,
    ConnectionState, LocalWallTime, MockMuteButtonHandle, OfflineAsrConfig, OfflineClock,
    SystemAudioProbe, SystemLanCandidateProvider, VolumeExecutor, WS_PATH, build_wpctl_args,
    compute_model_dir_sha256, format_volume_result_text, wall_time_from_unix_secs,
};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::client::{Request, generate_key};
use tokio_tungstenite::{WebSocketStream, client_async_with_config};

const WORKER_FLAG: &str = "--mock-sidecar-worker";

// Mã mẫu đầu tiên của khung PCM16 8 mẫu để sidecar giả trả JSON tất định.
const CODE_GET_TIME: i16 = 101;
const CODE_VOL_SET_60: i16 = 102;
const CODE_VOL_UP: i16 = 103;
const CODE_VOL_MUTE_OUT: i16 = 104;
const CODE_TIMER_SET_5S: i16 = 105;
const CODE_TIMER_QUERY: i16 = 106;
const CODE_TIMER_CANCEL: i16 = 107;
const CODE_OUT_OF_DOMAIN: i16 = 108;
const CODE_VOL_SET_CLAMP_OVER: i16 = 109;
const CODE_DRAIN_ON_EOF: i16 = 110;
const CODE_CRASH_ONCE: i16 = 111;
const CODE_SPLIT_JSON_LINE: i16 = 112;
const CODE_STALL_STDIN: i16 = 113;
const CODE_NOOP_PCM: i16 = 0;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == WORKER_FLAG) {
        run_mock_sidecar_worker(&args);
        return;
    }

    // Lọc nhẹ theo đối số để hỗ trợ `cargo test --test offline_mode_sidecar <filter>`
    // và không coi giá trị sau `--test-threads` là bộ lọc tên test.
    let mut filters: Vec<String> = Vec::new();
    let mut skip_next = false;
    for a in args.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "--test-threads" {
            skip_next = true;
            continue;
        }
        if !a.starts_with('-') {
            filters.push(a.clone());
        }
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .expect("tạo tokio runtime cho kiểm thử K252");

    type TestFn = fn() -> Pin<Box<dyn Future<Output = ()>>>;
    let tests: Vec<(&str, TestFn)> = vec![
        ("k252_default_off_never_spawns_sidecar", || {
            Box::pin(test_default_off_never_spawns_sidecar())
        }),
        ("k252_all_three_commands_and_out_of_domain_noop", || {
            Box::pin(test_all_three_commands_and_out_of_domain_noop())
        }),
        ("k252_bad_model_sha256_fail_closed_never_spawns", || {
            Box::pin(test_bad_model_sha256_fail_closed_never_spawns())
        }),
        ("k252_mic_mute_stops_and_reaps_sidecar_pid", || {
            Box::pin(test_mic_mute_stops_and_reaps_sidecar_pid())
        }),
        (
            "k252_pc_reconnect_reaps_sidecar_and_keeps_local_timer_ringing",
            || Box::pin(test_pc_reconnect_reaps_sidecar_and_keeps_local_timer_ringing()),
        ),
        ("ka71_real_asr_sidecar_env_gated", || {
            Box::pin(test_ka71_real_asr_sidecar_env_gated())
        }),
        (
            "ka90_sidecar_dies_once_restarts_drains_stale_pcm_and_runs_next_cmd",
            || Box::pin(test_ka90_sidecar_dies_once_restarts_drains_stale_pcm_and_runs_next_cmd()),
        ),
        (
            "ka90_sidecar_crash_loop_stops_after_budget_and_notifies_crashed",
            || Box::pin(test_ka90_sidecar_crash_loop_stops_after_budget_and_notifies_crashed()),
        ),
        (
            "ka90_spawn_failed_retries_within_budget_not_permanent",
            || Box::pin(test_ka90_spawn_failed_retries_within_budget_not_permanent()),
        ),
        ("ka90_bad_hash_never_retries", || {
            Box::pin(test_ka90_bad_hash_never_retries())
        }),
        ("ka90_split_json_line_with_pcm_emits_one_command", || {
            Box::pin(test_ka90_split_json_line_with_pcm_emits_one_command())
        }),
        ("ka90_min_confidence_cli_validates_bounds", || {
            Box::pin(test_ka90_min_confidence_cli_validates_bounds())
        }),
        (
            "c4_stalled_sidecar_times_out_keeps_timer_and_mute_responsive",
            || Box::pin(test_c4_stalled_sidecar_times_out_keeps_timer_and_mute_responsive()),
        ),
        (
            "c5_late_joining_client_receives_offline_mode_status_snapshot",
            || Box::pin(test_c5_late_joining_client_receives_offline_mode_status_snapshot()),
        ),
    ];

    let mut ran = 0usize;
    let mut passed = 0usize;
    for (name, f) in tests {
        if !filters.is_empty() && !filters.iter().any(|flt| name.contains(flt)) {
            continue;
        }
        ran += 1;
        print!("test {name} ... ");
        let _ = std::io::stdout().flush();
        rt.block_on(f());
        println!("ok");
        passed += 1;
    }

    println!("\ntest result: ok. {passed} passed; 0 failed; {ran} total");
}

/// Tiến trình sidecar giả (hợp đồng stdin PCM16 16 kHz mono -> stdout JSON dòng).
/// Không mở cổng mạng, kiểm `model-dir` hợp lệ và thoát sạch khi stdin đóng.
fn run_mock_sidecar_worker(args: &[String]) {
    let model_dir_idx = args
        .iter()
        .position(|a| a == "--model-dir")
        .expect("worker phải nhận --model-dir");
    let model_dir = PathBuf::from(
        args.get(model_dir_idx + 1)
            .expect("thiếu giá trị sau --model-dir"),
    );
    assert!(
        model_dir.is_dir(),
        "--model-dir phải là thư mục tồn tại: {}",
        model_dir.display()
    );

    // Chốt an ninh: `env_clear()` phải chặn biến bí mật của tiến trình cha.
    if std::env::var_os("LIVA_ENCRYPTION_KEY").is_some()
        || std::env::var_os("TELEGRAM_BOT_TOKEN").is_some()
    {
        std::process::exit(99);
    }

    let arg_value = |flag: &str| -> Option<PathBuf> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|idx| args.get(idx + 1))
            .map(PathBuf::from)
    };
    if let Some(spawn_file) = arg_value("--spawn-count-file") {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&spawn_file)
            .expect("mở spawn-count-file");
        writeln!(f, "1").expect("ghi spawn-count-file");
        let _ = f.flush();
    }
    if args.iter().any(|a| a == "--always-crash") {
        std::process::exit(1);
    }
    let crash_once_file = arg_value("--crash-once-file");

    let mut stdin = std::io::stdin().lock();
    let mut chunk = [0u8; 16]; // 8 mẫu i16 LE mỗi khung trigger
    let mut pending_drain_text: Option<&'static str> = None;
    let mut split_threads = Vec::new();

    loop {
        match stdin.read_exact(&mut chunk) {
            Ok(()) => {
                let code = i16::from_le_bytes([chunk[0], chunk[1]]);
                if code == CODE_DRAIN_ON_EOF {
                    // Giữ lệnh đang giải mã để xả ra khi bridge đóng stdin lúc PC nối lại (<= 3 s).
                    pending_drain_text = Some("mấy giờ rồi");
                    continue;
                }
                if code == CODE_CRASH_ONCE {
                    if let Some(ref marker) = crash_once_file
                        && !marker.exists()
                    {
                        std::fs::write(marker, b"crashed-once").expect("ghi crash-once-file");
                        std::process::exit(1);
                    }
                    continue;
                }
                if code == CODE_STALL_STDIN {
                    let line = serde_json::json!({
                        "text": "hẹn giờ 5 giây",
                        "confidence": 0.96,
                        "decode_ms": 10
                    });
                    {
                        let mut stdout = std::io::stdout().lock();
                        let _ = writeln!(stdout, "{line}");
                        let _ = stdout.flush();
                    }
                    // Ngừng đọc stdin hoàn toàn để mô phỏng sidecar bị kẹt.
                    std::thread::sleep(Duration::from_secs(60));
                    break;
                }
                if code == CODE_SPLIT_JSON_LINE {
                    // Ghi nửa đầu dòng JSON, chờ 200 ms (luồng chính vẫn đọc PCM mỗi 20 ms) rồi ghi nửa sau.
                    let part1 = "{\"text\":\"mấy giờ ";
                    let part2 = "rồi\",\"confidence\":0.96,\"decode_ms\":16}\n";
                    {
                        let mut stdout = std::io::stdout().lock();
                        if stdout.write_all(part1.as_bytes()).is_err() || stdout.flush().is_err() {
                            break;
                        }
                    }
                    split_threads.push(std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(200));
                        let mut stdout = std::io::stdout().lock();
                        let _ = stdout.write_all(part2.as_bytes());
                        let _ = stdout.flush();
                    }));
                    continue;
                }
                let text = match code {
                    CODE_GET_TIME => Some("mấy giờ rồi"),
                    CODE_VOL_SET_60 => Some("đặt âm lượng 60 phần trăm"),
                    CODE_VOL_UP => Some("tăng âm lượng"),
                    CODE_VOL_MUTE_OUT => Some("tắt tiếng loa"),
                    CODE_TIMER_SET_5S => Some("hẹn giờ 5 giây"),
                    CODE_TIMER_QUERY => Some("hẹn giờ còn bao lâu"),
                    CODE_TIMER_CANCEL => Some("huỷ hẹn giờ"),
                    CODE_OUT_OF_DOMAIN => Some("thời tiết hôm nay thế nào"),
                    CODE_VOL_SET_CLAMP_OVER => Some("đặt âm lượng 100 phần trăm"),
                    _ => None,
                };
                if let Some(t) = text {
                    let line = serde_json::json!({
                        "text": t,
                        "confidence": 0.96,
                        "decode_ms": 16
                    });
                    let mut stdout = std::io::stdout().lock();
                    if writeln!(stdout, "{line}").is_err() || stdout.flush().is_err() {
                        break;
                    }
                }
            }
            Err(_) => {
                for th in split_threads.drain(..) {
                    let _ = th.join();
                }
                // Stdin đóng (EOF): nếu đang có lệnh chờ xả, hoàn tất trong ~120 ms rồi thoát sạch.
                if let Some(t) = pending_drain_text.take() {
                    std::thread::sleep(Duration::from_millis(120));
                    let line = serde_json::json!({
                        "text": t,
                        "confidence": 0.95,
                        "decode_ms": 120
                    });
                    let mut stdout = std::io::stdout().lock();
                    let _ = writeln!(stdout, "{line}");
                    let _ = stdout.flush();
                }
                break;
            }
        }
    }
}

struct FixedClock {
    unix_secs: u64,
}

impl OfflineClock for FixedClock {
    fn now_local(&self, tz_offset_minutes: i32) -> LocalWallTime {
        wall_time_from_unix_secs(self.unix_secs, tz_offset_minutes)
    }
}

#[derive(Default)]
struct RecordingVolumeExecutor {
    calls: Mutex<Vec<(VolumeCommand, Vec<String>)>>,
}

impl RecordingVolumeExecutor {
    fn recorded(&self) -> Vec<(VolumeCommand, Vec<String>)> {
        self.calls.lock().expect("lock volume calls").clone()
    }
}

impl VolumeExecutor for RecordingVolumeExecutor {
    fn execute<'a>(
        &'a self,
        cmd: VolumeCommand,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            let args = build_wpctl_args(cmd);
            self.calls
                .lock()
                .expect("lock volume calls")
                .push((cmd, args));
            Ok(format_volume_result_text(cmd))
        })
    }
}

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

fn current_test_bin() -> PathBuf {
    std::env::current_exe().expect("lấy đường dẫn binary kiểm thử hiện tại")
}

fn create_mock_model_dir() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("tạo thư mục model giả");
    std::fs::create_dir_all(dir.path().join("am")).expect("mkdir am");
    std::fs::write(dir.path().join("am/final.mdl"), b"mock-vn-acoustic-v1").expect("write mdl");
    std::fs::write(dir.path().join("words.txt"), b"may gio roi\n").expect("write words");
    let sha = compute_model_dir_sha256(dir.path()).expect("tính SHA-256 model dir");
    (dir, sha)
}

fn make_trigger_mic_frame(seq: u32, code: i16) -> Vec<u8> {
    let samples = vec![code, 0, 0, 0, 0, 0, 0, 0];
    encode_envelope(
        seq,
        &BodyLinkMessage::MicIn(MicIn {
            timestamp_ms: u64::from(seq) * 20,
            samples,
        }),
    )
    .expect("encode trigger MicIn")
    .to_vec()
}

async fn connect_ws(addr: SocketAddr, token: &str) -> WebSocketStream<TcpStream> {
    let req = Request::builder()
        .uri(format!("ws://127.0.0.1:{}{WS_PATH}", addr.port()))
        .header("Host", format!("127.0.0.1:{}", addr.port()))
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .header("Sec-WebSocket-Key", generate_key())
        .header("Sec-WebSocket-Version", "13")
        .header("Authorization", format!("Bearer {token}"))
        .body(())
        .expect("build ws req");
    let stream = TcpStream::connect(addr).await.expect("tcp connect");
    let (ws, _) = client_async_with_config(req, stream, None)
        .await
        .expect("ws handshake");
    ws
}

async fn recv_control_until<F>(
    ws: &mut WebSocketStream<TcpStream>,
    wait: Duration,
    mut pred: F,
) -> BridgeControlEvent
where
    F: FnMut(&BridgeControlEvent) -> bool,
{
    timeout(wait, async {
        while let Some(msg) = ws.next().await {
            if let Ok(Message::Text(txt)) = msg
                && let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt)
                && pred(&ev)
            {
                return ev;
            }
        }
        panic!("WS đóng trước khi nhận sự kiện mong đợi");
    })
    .await
    .expect("quá hạn chờ BridgeControlEvent")
}

/// Kiểm tra tiến trình hệ điều hành còn sống theo PID thật (0 `unsafe`).
fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .is_ok_and(|out| {
                let txt = String::from_utf8_lossy(&out.stdout);
                txt.split_whitespace().any(|tok| tok == pid.to_string())
            })
    }
}

async fn wait_pid_dead(pid: u32, max_wait: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + max_wait;
    while tokio::time::Instant::now() < deadline {
        if !is_pid_alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    !is_pid_alive(pid)
}

async fn start_bridge_with_offline(
    state_dir: &std::path::Path,
    offline_asr: OfflineAsrConfig,
    mute_reader: Option<Box<dyn liva_cup_bridge::MuteButtonReader>>,
    clock: Arc<dyn OfflineClock>,
    vol: Arc<dyn VolumeExecutor>,
) -> BridgeHandle {
    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.to_path_buf(),
        device_name: "cup-k252".to_string(),
        initial_backoff: Duration::from_millis(250),
        max_backoff: Duration::from_millis(400),
        offline_asr,
        ..BridgeConfig::default()
    };
    BridgeServer::start_with_offline_executors(
        cfg,
        mute_reader,
        Arc::new(SystemAudioProbe),
        Arc::new(SystemLanCandidateProvider),
        clock,
        vol,
    )
    .await
    .expect("khởi động BridgeServer thành công")
}

async fn test_default_off_never_spawns_sidecar() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let clock = Arc::new(FixedClock {
        unix_secs: 1_797_255_005,
    });
    let vol = Arc::new(RecordingVolumeExecutor::default());

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        OfflineAsrConfig::default(),
        None,
        clock,
        vol,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    // Nhận Status khởi đầu
    let _ = recv_control_until(&mut ws, Duration::from_secs(2), |ev| {
        matches!(ev, BridgeControlEvent::Status { .. })
    })
    .await;

    // Chờ 300 ms: mặc định tắt hoàn toàn, không sinh sidecar và không phát OfflineModeStatus.
    let res = timeout(Duration::from_millis(300), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(
                BridgeControlEvent::OfflineModeStatus { .. }
                | BridgeControlEvent::OfflineCommandResult { .. },
            ) = serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(
        res.is_err(),
        "khi offline_asr mặc định TẮT không được phát sự kiện ngoại tuyến"
    );
    assert!(!bridge.is_offline_mode_active());
    assert_eq!(bridge.offline_sidecar_pid(), None);

    bridge.shutdown().await;
}

async fn test_all_three_commands_and_out_of_domain_noop() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    // 2026-12-14 13:30:05 UTC = 20:30:05 UTC+7 (ICT)
    let clock = Arc::new(FixedClock {
        unix_secs: 1_797_255_005,
    });
    let vol = Arc::new(RecordingVolumeExecutor::default());

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(150),
        cold_boot_grace: Duration::from_millis(120),
        drain_timeout: Duration::from_secs(3),
        tz_offset_minutes: 420,
        min_confidence: 0.5,
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        clock,
        Arc::clone(&vol) as Arc<dyn VolumeExecutor>,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    // 1. Chờ chế độ ngoại tuyến tự bật sau cold_boot_grace (120 ms)
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    assert!(bridge.is_offline_mode_active());
    let pid = bridge
        .offline_sidecar_pid()
        .expect("sidecar đang chạy phải có PID thật");
    assert!(
        is_pid_alive(pid),
        "PID sidecar {pid} phải đang tồn tại trên hệ điều hành"
    );

    // 2. Lệnh 1: Hỏi giờ (`GetTime`)
    ws.send(Message::Binary(make_trigger_mic_frame(1, CODE_GET_TIME)))
        .await
        .expect("send get_time");
    let time_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, .. } if kind == "get_time"
        )
    })
    .await;
    match time_ev {
        BridgeControlEvent::OfflineCommandResult {
            ok,
            text,
            spoken_time_hm,
            unix_timestamp_secs,
            ..
        } => {
            assert!(ok);
            assert_eq!(spoken_time_hm.as_deref(), Some("20:30"));
            assert_eq!(unix_timestamp_secs, Some(1_797_255_005));
            assert!(text.contains("20 giờ 30 phút"), "text={text}");
        }
        other => panic!("kỳ vọng OfflineCommandResult get_time, nhận {other:?}"),
    }

    // 3. Lệnh 2: Âm lượng (`SetPercent`, `Delta`, `SetOutputMute`) + kiểm tham số wpctl kẹp 0..=100
    for (seq, code) in [
        (2, CODE_VOL_SET_60),
        (3, CODE_VOL_UP),
        (4, CODE_VOL_MUTE_OUT),
        (5, CODE_VOL_SET_CLAMP_OVER),
    ] {
        ws.send(Message::Binary(make_trigger_mic_frame(seq, code)))
            .await
            .expect("send volume trigger");
        let ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
            matches!(
                ev,
                BridgeControlEvent::OfflineCommandResult { kind, ok: true, .. } if kind == "volume"
            )
        })
        .await;
        if code == CODE_VOL_SET_60 {
            assert!(matches!(
                ev,
                BridgeControlEvent::OfflineCommandResult {
                    volume_percent: Some(60),
                    ..
                }
            ));
        }
    }
    let recorded_vol = vol.recorded();
    assert_eq!(recorded_vol.len(), 4);
    assert_eq!(recorded_vol[0].0, VolumeCommand::SetPercent(60));
    assert_eq!(
        recorded_vol[0].1,
        vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "60%"]
    );
    assert_eq!(recorded_vol[1].0, VolumeCommand::Delta(15));
    assert_eq!(
        recorded_vol[1].1,
        vec!["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "15%+"]
    );
    assert_eq!(recorded_vol[2].0, VolumeCommand::SetOutputMute(true));
    assert_eq!(
        recorded_vol[2].1,
        vec!["set-mute", "@DEFAULT_AUDIO_SINK@", "1"]
    );
    assert_eq!(recorded_vol[3].0, VolumeCommand::SetPercent(100));

    // 4. Lệnh 3: Hẹn giờ cục bộ (`Set`, `Query`, `Cancel`)
    ws.send(Message::Binary(make_trigger_mic_frame(
        6,
        CODE_TIMER_SET_5S,
    )))
    .await
    .expect("send timer set");
    let set_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, .. } if kind == "timer"
        )
    })
    .await;
    assert!(matches!(
        set_ev,
        BridgeControlEvent::OfflineCommandResult {
            ok: true,
            timer_remaining_secs: Some(5),
            ref timer_state,
            ..
        } if timer_state.as_deref() == Some("running")
    ));

    ws.send(Message::Binary(make_trigger_mic_frame(7, CODE_TIMER_QUERY)))
        .await
        .expect("send timer query");
    let query_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, .. } if kind == "timer"
        )
    })
    .await;
    assert!(matches!(
        query_ev,
        BridgeControlEvent::OfflineCommandResult {
            ok: true,
            timer_remaining_secs: Some(r),
            ref timer_state,
            ..
        } if r <= 5 && timer_state.as_deref() == Some("running")
    ));

    ws.send(Message::Binary(make_trigger_mic_frame(
        8,
        CODE_TIMER_CANCEL,
    )))
    .await
    .expect("send timer cancel");
    let cancel_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, .. } if kind == "timer"
        )
    })
    .await;
    assert!(matches!(
        cancel_ev,
        BridgeControlEvent::OfflineCommandResult {
            ok: true,
            ref timer_state,
            ..
        } if timer_state.as_deref() == Some("cancelled")
    ));

    // 5. Câu ngoài miền -> KHÔNG phát kết quả, KHÔNG gọi VolumeExecutor thêm.
    let vol_count_before = vol.recorded().len();
    ws.send(Message::Binary(make_trigger_mic_frame(
        9,
        CODE_OUT_OF_DOMAIN,
    )))
    .await
    .expect("send out-of-domain");
    let unexpected = timeout(Duration::from_millis(350), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineCommandResult { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(
        unexpected.is_err(),
        "câu ngoài miền tuyệt đối không được phát OfflineCommandResult"
    );
    assert_eq!(vol.recorded().len(), vol_count_before);

    // 6. Tắt cầu nối -> tiến trình sidecar phải thoát thật (0 tiến trình mồ côi).
    bridge.shutdown().await;
    assert!(
        wait_pid_dead(pid, Duration::from_secs(3)).await,
        "sidecar PID {pid} phải thoát thật sau khi cầu nối tắt"
    );
}

async fn test_bad_model_sha256_fail_closed_never_spawns() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, _real_sha) = create_mock_model_dir();
    let bad_sha = "f".repeat(64);

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(bad_sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    let ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "model_hash_mismatch"
        )
    })
    .await;
    assert!(matches!(
        ev,
        BridgeControlEvent::OfflineModeStatus {
            active: false,
            sidecar_running: false,
            ..
        }
    ));
    assert!(!bridge.is_offline_mode_active());
    assert_eq!(
        bridge.offline_sidecar_pid(),
        None,
        "sai SHA-256 tuyệt đối không được tạo tiến trình sidecar"
    );

    bridge.shutdown().await;
}

async fn test_mic_mute_stops_and_reaps_sidecar_pid() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let (mute_reader, mute_handle) = MockMuteButtonHandle::channel();

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(150),
        cold_boot_grace: Duration::from_millis(100),
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        Some(Box::new(mute_reader)),
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid = bridge
        .offline_sidecar_pid()
        .expect("sidecar đang chạy phải có PID");
    assert!(is_pid_alive(pid));

    // Bấm nút tắt mic vật lý (đủ qua debounce 40 ms)
    mute_handle.press();
    tokio::time::sleep(Duration::from_millis(70)).await;
    mute_handle.release_at(std::time::Instant::now());

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "mic_muted"
        )
    })
    .await;
    assert!(bridge.is_mic_muted());
    assert!(!bridge.is_offline_mode_active());
    assert_eq!(bridge.offline_sidecar_pid(), None);
    assert!(
        wait_pid_dead(pid, Duration::from_secs(3)).await,
        "khi nhấn nút tắt mic, tiến trình sidecar PID {pid} phải thoát thật"
    );

    // Gửi khung MIC_IN khi đang mute -> tuyệt đối không có lệnh nào chạy.
    ws.send(Message::Binary(make_trigger_mic_frame(1, CODE_GET_TIME)))
        .await
        .expect("send muted mic");
    let unexpected = timeout(Duration::from_millis(300), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineCommandResult { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(
        unexpected.is_err(),
        "khi mic_muted=true không được chạy bất kỳ lệnh ngoại tuyến nào"
    );

    bridge.shutdown().await;
}

async fn test_pc_reconnect_reaps_sidecar_and_keeps_local_timer_ringing() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();

    // 1. Khởi chạy SimServer giả lập máy tính PC và ghép đôi sạch một lần.
    let sim_id =
        SelfSignedIdentity::generate("liva-k252-sim", IdentityRole::Server).expect("sim_id");
    let sim_fp_hex = sim_id.fingerprint_hex();
    let sim1 = SimServer::bind_tls(loopback_ephemeral(), sim_id.clone(), SimConfig::default())
        .await
        .expect("bind sim1");
    let sim_addr = sim1.local_addr();
    let pair_code = sim1.open_pairing_window(Duration::from_secs(120));

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(180),
        cold_boot_grace: Duration::from_secs(20),
        drain_timeout: Duration::from_secs(3),
        tz_offset_minutes: 420,
        min_confidence: 0.5,
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    ws.send(Message::Text(
        serde_json::to_string(&ClientControlCommand::PairSubmit {
            host: "127.0.0.1".to_string(),
            port: sim_addr.port(),
            code: pair_code,
            server_fp: Some(sim_fp_hex),
        })
        .expect("serialize pair"),
    ))
    .await
    .expect("send pair");

    recv_control_until(&mut ws, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                connection: ConnectionState::Connected,
                paired: true,
                ..
            }
        )
    })
    .await;
    assert!(!bridge.is_offline_mode_active());
    assert_eq!(bridge.offline_sidecar_pid(), None);

    // Đọc thông tin đã ghép để nạp lại cho sim2 khi PC bật lại.
    let paired_json: serde_json::Value = serde_json::from_slice(
        &std::fs::read(state_dir.path().join("paired_server.json")).expect("read paired_server"),
    )
    .expect("parse paired_server");
    let device_id = paired_json["device_id"].as_str().unwrap().to_string();
    let auth_token = paired_json["auth_token"].as_str().unwrap().to_string();

    // 2. Ngắt PC -> bridge chuyển Reconnecting -> sau offline_grace bật chế độ ngoại tuyến.
    sim1.stop().await;
    recv_control_until(&mut ws, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid = bridge
        .offline_sidecar_pid()
        .expect("sidecar đang chạy khi mất PC");
    assert!(is_pid_alive(pid));

    // 3. Đặt hẹn giờ cục bộ 5 giây + gửi thêm một lệnh đang chờ drain khi PC nối lại.
    ws.send(Message::Binary(make_trigger_mic_frame(
        1,
        CODE_TIMER_SET_5S,
    )))
    .await
    .expect("send timer 5s");
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult {
                kind,
                ok: true,
                timer_remaining_secs: Some(5),
                ..
            } if kind == "timer"
        )
    })
    .await;

    ws.send(Message::Binary(make_trigger_mic_frame(
        2,
        CODE_DRAIN_ON_EOF,
    )))
    .await
    .expect("send drain trigger");
    tokio::time::sleep(Duration::from_millis(60)).await;

    // 4. Bật lại PC trên cùng cổng -> bridge nối lại Connected, xả xong lệnh đang chạy trong <= 3 s,
    //    tắt hẳn sidecar và thu hồi PID thật.
    let sim2 = SimServer::bind_tls(sim_addr, sim_id, SimConfig::default())
        .await
        .expect("rebind sim2");
    sim2.insert_paired_device(PairedDeviceRecord {
        device_id,
        device_name: "cup-k252".to_string(),
        client_cert_sha256: bridge.cup_fingerprint(),
        token_sha256: hash_auth_token(&auth_token),
    });

    let mut saw_drained_get_time = false;
    let mut saw_offline_stopped = false;
    let mut saw_connected = false;
    timeout(Duration::from_secs(6), async {
        while !(saw_drained_get_time && saw_offline_stopped && saw_connected) {
            if let Some(Ok(Message::Text(txt))) = ws.next().await
                && let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                match ev {
                    BridgeControlEvent::Status {
                        connection: ConnectionState::Connected,
                        ..
                    } => saw_connected = true,
                    BridgeControlEvent::OfflineCommandResult {
                        kind,
                        ok: true,
                        spoken_time_hm: Some(hm),
                        ..
                    } if kind == "get_time" && hm == "20:30" => saw_drained_get_time = true,
                    BridgeControlEvent::OfflineModeStatus {
                        active: false,
                        sidecar_running: false,
                        reason: Some(r),
                    } if r == "pc_connected" => saw_offline_stopped = true,
                    _ => {}
                }
            }
        }
    })
    .await
    .expect("nhận đủ Connected + xả lệnh cuối + dừng sidecar");

    assert!(!bridge.is_offline_mode_active());
    assert_eq!(bridge.offline_sidecar_pid(), None);
    assert!(
        wait_pid_dead(pid, Duration::from_secs(3)).await,
        "sau khi PC nối lại, tiến trình sidecar PID {pid} phải thoát thật"
    );

    // 5. Hẹn giờ cục bộ 5 giây PHẢI vẫn chạy tiếp và phát `ringing` dù PC đã nối lại & sidecar đã thoát!
    let ring_ev = recv_control_until(&mut ws, Duration::from_secs(7), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult {
                kind,
                ok: true,
                timer_remaining_secs: Some(0),
                timer_state: Some(st),
                ..
            } if kind == "timer" && st == "ringing"
        )
    })
    .await;
    assert!(matches!(
        ring_ev,
        BridgeControlEvent::OfflineCommandResult { ok: true, .. }
    ));
    assert_eq!(
        bridge.offline_sidecar_pid(),
        None,
        "sidecar vẫn phải đang tắt khi hẹn giờ kêu lúc PC đã nối lại"
    );

    sim2.stop().await;
    bridge.shutdown().await;
}

/// Đọc WAV PCM16 mono 16 kHz (chỉ dùng cho test KA71 có biến môi trường).
fn read_wav_pcm16_mono_16k(p: &std::path::Path) -> Vec<i16> {
    let b = std::fs::read(p).expect("đọc WAV");
    assert_eq!(&b[0..4], b"RIFF", "{}", p.display());
    let mut i = 12;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
        let body = &b[i + 8..(i + 8 + len).min(b.len())];
        if id == b"fmt " {
            let ch = u16::from_le_bytes([body[2], body[3]]);
            let rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            let bits = u16::from_le_bytes([body[14], body[15]]);
            assert_eq!(
                (ch, rate, bits),
                (1, 16_000, 16),
                "WAV phải PCM16 mono 16 kHz"
            );
        } else if id == b"data" {
            return body
                .chunks_exact(2)
                .map(|p| i16::from_le_bytes([p[0], p[1]]))
                .collect();
        }
        i += 8 + len + (len & 1);
    }
    panic!("WAV không có data: {}", p.display());
}

/// KA71: cầu nối chạy với sidecar thật `liva-cup-asr` (Vosk ngữ pháp), không phải tiến trình giả.
///
/// Chỉ chạy khi có `LIVA_CUP_ASR_BIN`, `LIVA_CUP_ASR_VOSK_LIB`, `LIVA_CUP_ASR_VOSK_MODEL` và
/// `LIVA_CUP_ASR_WAV` (một câu hỏi giờ, PCM16 mono 16 kHz). CI không có model nên tự bỏ qua.
async fn test_ka71_real_asr_sidecar_env_gated() {
    let vars = [
        "LIVA_CUP_ASR_BIN",
        "LIVA_CUP_ASR_VOSK_LIB",
        "LIVA_CUP_ASR_VOSK_MODEL",
        "LIVA_CUP_ASR_WAV",
    ]
    .map(std::env::var_os);
    let [Some(bin), Some(lib), Some(model), Some(wav)] = vars else {
        print!("(bỏ qua: thiếu LIVA_CUP_ASR_*) ");
        return;
    };
    let model = PathBuf::from(model);
    let sha = compute_model_dir_sha256(&model).expect("tính SHA-256 thư mục model thật");
    let pcm = read_wav_pcm16_mono_16k(std::path::Path::new(&wav));

    let state_dir = tempfile::tempdir().expect("state_dir");
    let clock = Arc::new(FixedClock {
        unix_secs: 1_797_255_005,
    });
    let vol = Arc::new(RecordingVolumeExecutor::default());
    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(PathBuf::from(bin)),
        sidecar_args: vec!["--vosk-lib".to_string(), lib.to_string_lossy().into_owned()],
        model_dir: Some(model),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(150),
        cold_boot_grace: Duration::from_millis(120),
        drain_timeout: Duration::from_secs(3),
        tz_offset_minutes: 420,
        min_confidence: 0.0,
        ..OfflineAsrConfig::default()
    };
    let bridge = start_bridge_with_offline(state_dir.path(), offline_cfg, None, clock, vol).await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(10), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid = bridge.offline_sidecar_pid().expect("sidecar thật có PID");
    assert!(is_pid_alive(pid));

    // Gửi câu nói theo nhịp thời gian thực (khung 20 ms), rồi 3 s im lặng: Vosk (bộ dò hết câu mặc định
    // của libvosk 0.3.44) chốt câu khoảng 2 s sau khi hết tiếng (đo trên Mac, KA71).
    let mut frames: Vec<Vec<i16>> = pcm.chunks(320).map(<[i16]>::to_vec).collect();
    frames.extend(std::iter::repeat_n(vec![0i16; 320], 150));
    for (i, f) in frames.into_iter().enumerate() {
        let seq = u32::try_from(i + 1).expect("seq");
        let frame = encode_envelope(
            seq,
            &BodyLinkMessage::MicIn(MicIn {
                timestamp_ms: u64::from(seq) * 20,
                samples: f,
            }),
        )
        .expect("encode MicIn")
        .to_vec();
        ws.send(Message::Binary(frame)).await.expect("gửi MicIn");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ev = recv_control_until(&mut ws, Duration::from_secs(10), |ev| {
        matches!(ev, BridgeControlEvent::OfflineCommandResult { kind, .. } if kind == "get_time")
    })
    .await;
    match ev {
        BridgeControlEvent::OfflineCommandResult {
            ok, spoken_time_hm, ..
        } => {
            assert!(ok);
            assert_eq!(spoken_time_hm.as_deref(), Some("20:30"));
        }
        other => panic!("kỳ vọng get_time, nhận {other:?}"),
    }
    bridge.shutdown().await;
    assert!(
        wait_pid_dead(pid, Duration::from_secs(5)).await,
        "sidecar thật phải được thu hồi khi tắt cầu nối"
    );
}

fn read_spawn_count(path: &std::path::Path) -> usize {
    match std::fs::read_to_string(path) {
        Ok(content) => content.lines().filter(|l| !l.trim().is_empty()).count(),
        Err(_) => 0,
    }
}

async fn wait_spawn_count(path: &std::path::Path, expected: usize, max_wait: Duration) -> usize {
    let deadline = tokio::time::Instant::now() + max_wait;
    loop {
        let count = read_spawn_count(path);
        if count >= expected || tokio::time::Instant::now() >= deadline {
            return count;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn test_ka90_sidecar_dies_once_restarts_drains_stale_pcm_and_runs_next_cmd() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let spawn_file = state_dir.path().join("spawns.log");
    let crash_marker = state_dir.path().join("crashed.once");
    let clock = Arc::new(FixedClock {
        unix_secs: 1_797_255_005,
    });
    let vol = Arc::new(RecordingVolumeExecutor::default());

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![
            WORKER_FLAG.to_string(),
            "--spawn-count-file".to_string(),
            spawn_file.to_string_lossy().into_owned(),
            "--crash-once-file".to_string(),
            crash_marker.to_string_lossy().into_owned(),
        ],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        max_restarts: 3,
        restart_window: Duration::from_secs(600),
        restart_backoffs: vec![Duration::from_millis(350), Duration::from_millis(500)],
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        clock,
        Arc::clone(&vol) as Arc<dyn VolumeExecutor>,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let first_pid = bridge.offline_sidecar_pid().expect("PID sidecar lần 1");
    assert_eq!(
        wait_spawn_count(&spawn_file, 1, Duration::from_secs(2)).await,
        1
    );

    // Gây chết sidecar 1 lần.
    ws.send(Message::Binary(make_trigger_mic_frame(1, CODE_CRASH_ONCE)))
        .await
        .expect("send crash once");
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "sidecar_exited"
        )
    })
    .await;

    // Gửi khung PCM cũ trong lúc sidecar đang chết: sidecar mới tuyệt đối KHÔNG được chạy nó.
    ws.send(Message::Binary(make_trigger_mic_frame(2, CODE_VOL_SET_60)))
        .await
        .expect("send stale volume frame while dead");

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let second_pid = bridge.offline_sidecar_pid().expect("PID sidecar lần 2");
    assert_ne!(
        first_pid, second_pid,
        "phải khởi chạy tiến trình sidecar mới"
    );
    assert_eq!(
        wait_spawn_count(&spawn_file, 2, Duration::from_secs(2)).await,
        2
    );

    let stale_fired = timeout(Duration::from_millis(250), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineCommandResult { kind, .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
                && kind == "volume"
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(
        stale_fired.is_err(),
        "PCM cũ tích lại lúc sidecar chết không được chuyển cho sidecar mới"
    );
    assert!(vol.recorded().is_empty());

    // Lệnh mới sau khi hồi phải chạy bình thường.
    ws.send(Message::Binary(make_trigger_mic_frame(3, CODE_GET_TIME)))
        .await
        .expect("send get_time after recover");
    let time_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, ok: true, .. } if kind == "get_time"
        )
    })
    .await;
    assert!(matches!(
        time_ev,
        BridgeControlEvent::OfflineCommandResult {
            spoken_time_hm: Some(ref hm),
            ..
        } if hm == "20:30"
    ));

    bridge.shutdown().await;
    assert!(wait_pid_dead(second_pid, Duration::from_secs(3)).await);
}

async fn test_ka90_sidecar_crash_loop_stops_after_budget_and_notifies_crashed() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let spawn_file = state_dir.path().join("spawns.log");
    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![
            WORKER_FLAG.to_string(),
            "--spawn-count-file".to_string(),
            spawn_file.to_string_lossy().into_owned(),
            "--always-crash".to_string(),
        ],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        max_restarts: 3,
        restart_window: Duration::from_secs(600),
        restart_backoffs: vec![
            Duration::from_millis(40),
            Duration::from_millis(60),
            Duration::from_millis(80),
        ],
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "sidecar_crashed"
        )
    })
    .await;
    assert_eq!(
        read_spawn_count(&spawn_file),
        4,
        "1 lần đầu + 3 lần khởi chạy lại rồi dừng"
    );

    // Chờ thêm sau khi báo sidecar_crashed: không được tự khởi chạy lại nữa.
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(read_spawn_count(&spawn_file), 4);
    assert_eq!(bridge.offline_sidecar_pid(), None);
    assert!(!bridge.is_offline_mode_active());

    bridge.shutdown().await;
}

async fn test_ka90_spawn_failed_retries_within_budget_not_permanent() {
    if !cfg!(unix) {
        print!("(bỏ qua trên non-unix) ");
        return;
    }
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let non_exec_bin = state_dir.path().join("not-executable-sidecar");
    std::fs::write(&non_exec_bin, b"not executable").expect("ghi tệp không thực thi");

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(non_exec_bin),
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        max_restarts: 2,
        restart_window: Duration::from_secs(600),
        restart_backoffs: vec![Duration::from_millis(40), Duration::from_millis(60)],
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    let mut spawn_failed_count = 0usize;
    let mut saw_crashed = false;
    timeout(Duration::from_secs(5), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            }) = serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                if r == "sidecar_spawn_failed" {
                    spawn_failed_count += 1;
                } else if r == "sidecar_crashed" {
                    saw_crashed = true;
                    break;
                }
            }
        }
    })
    .await
    .expect("sidecar_spawn_failed phải thử lại đúng hạn mức rồi báo sidecar_crashed");
    assert_eq!(spawn_failed_count, 2);
    assert!(saw_crashed);

    let extra = timeout(Duration::from_millis(250), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineModeStatus { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(extra.is_err(), "sau sidecar_crashed không được thử lại nữa");

    bridge.shutdown().await;
}

async fn test_ka90_bad_hash_never_retries() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, _real_sha) = create_mock_model_dir();
    let spawn_file = state_dir.path().join("spawns.log");
    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![
            WORKER_FLAG.to_string(),
            "--spawn-count-file".to_string(),
            spawn_file.to_string_lossy().into_owned(),
        ],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some("e".repeat(64)),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        max_restarts: 3,
        restart_backoffs: vec![
            Duration::from_millis(30),
            Duration::from_millis(30),
            Duration::from_millis(30),
        ],
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "model_hash_mismatch"
        )
    })
    .await;

    let extra = timeout(Duration::from_millis(350), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineModeStatus { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(extra.is_err(), "lỗi băm model tuyệt đối không được thử lại");
    assert_eq!(read_spawn_count(&spawn_file), 0);
    assert_eq!(bridge.offline_sidecar_pid(), None);

    bridge.shutdown().await;
}

async fn test_ka90_split_json_line_with_pcm_emits_one_command() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        None,
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;

    // Gửi lệnh tách dòng JSON rồi tiếp tục bơm PCM mỗi 20 ms suốt 300 ms để đánh vào nhánh `audio_rx`.
    ws.send(Message::Binary(make_trigger_mic_frame(
        1,
        CODE_SPLIT_JSON_LINE,
    )))
    .await
    .expect("send split json trigger");
    for seq in 2..=16u32 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        ws.send(Message::Binary(make_trigger_mic_frame(seq, CODE_NOOP_PCM)))
            .await
            .expect("send interleaved PCM frame");
    }

    let time_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult { kind, ok: true, .. } if kind == "get_time"
        )
    })
    .await;
    assert!(matches!(
        time_ev,
        BridgeControlEvent::OfflineCommandResult {
            spoken_time_hm: Some(ref hm),
            ..
        } if hm == "20:30"
    ));

    let dup = timeout(Duration::from_millis(250), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::OfflineCommandResult { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await;
    assert!(dup.is_err(), "dòng JSON tách đôi phải phát đúng 1 lệnh");

    bridge.shutdown().await;
}

async fn test_ka90_min_confidence_cli_validates_bounds() {
    let bin = env!("CARGO_BIN_EXE_liva-cup-bridge");
    let help = std::process::Command::new(bin)
        .arg("--help")
        .output()
        .expect("chạy --help");
    assert!(help.status.success());
    let help_txt = String::from_utf8_lossy(&help.stdout);
    assert!(
        help_txt.contains("--offline-asr-min-confidence"),
        "--help phải liệt kê --offline-asr-min-confidence"
    );

    for bad in ["-0.1", "1.01", "NaN", "inf", "abc"] {
        let out = std::process::Command::new(bin)
            .args(["--offline-asr-min-confidence", bad])
            .output()
            .expect("chạy CLI với ngưỡng lỗi");
        assert!(
            !out.status.success(),
            "CLI phải từ chối --offline-asr-min-confidence {bad}"
        );
    }
}

async fn test_c4_stalled_sidecar_times_out_keeps_timer_and_mute_responsive() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let (mute_reader, mute_handle) = MockMuteButtonHandle::channel();

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        max_restarts: 1,
        restart_backoffs: vec![Duration::from_secs(10)],
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        Some(Box::new(mute_reader)),
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let stalled_pid = bridge.offline_sidecar_pid().expect("sidecar pid");

    // 1. Khởi động hẹn giờ 5 giây rồi sidecar ngừng đọc stdin hoàn toàn.
    ws.send(Message::Binary(make_trigger_mic_frame(1, CODE_STALL_STDIN)))
        .await
        .expect("send stall trigger");
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult {
                kind,
                ok: true,
                timer_state: Some(s),
                ..
            } if kind == "timer" && s == "running"
        )
    })
    .await;

    // 2. Bơm nhiều khung PCM16 16 KiB (256 KiB > pipe buffer 64 KiB) để ép write_pcm16 bị chặn.
    let big_samples = vec![0i16; 8192];
    for seq in 2..=18u32 {
        let frame = encode_envelope(
            seq,
            &BodyLinkMessage::MicIn(MicIn {
                timestamp_ms: u64::from(seq) * 20,
                samples: big_samples.clone(),
            }),
        )
        .expect("encode big mic frame")
        .to_vec();
        let _ = ws.send(Message::Binary(frame)).await;
    }

    // 3. Bridge phải phát hiện stdin quá hạn, thu hồi PID sidecar kẹt và báo sidecar_stalled qua RestartTracker.
    let stalled_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "sidecar_stalled"
        )
    })
    .await;
    assert!(matches!(
        stalled_ev,
        BridgeControlEvent::OfflineModeStatus {
            active: false,
            sidecar_running: false,
            ..
        }
    ));
    assert!(
        wait_pid_dead(stalled_pid, Duration::from_secs(2)).await,
        "sidecar kẹt PID {stalled_pid} phải bị thu hồi thật"
    );

    // 4. Hẹn giờ cục bộ 5 giây VẪN reo đúng lúc dù sidecar đã kẹt trước đó.
    recv_control_until(&mut ws, Duration::from_secs(7), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineCommandResult {
                kind,
                ok: true,
                timer_state: Some(s),
                ..
            } if kind == "timer" && s == "ringing"
        )
    })
    .await;

    // 5. Nút tắt mic vẫn phản hồi tức thì sau sự cố.
    mute_handle.press_at(std::time::Instant::now());
    timeout(Duration::from_millis(400), async {
        while !bridge.is_mic_muted() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("mute phải đổi ngay dù sidecar kẹt");

    bridge.shutdown().await;
}

async fn test_c5_late_joining_client_receives_offline_mode_status_snapshot() {
    let state_dir = tempfile::tempdir().expect("state_dir");
    let (model_dir, sha) = create_mock_model_dir();
    let (mute_reader, mute_handle) = MockMuteButtonHandle::channel();

    let offline_cfg = OfflineAsrConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args: vec![WORKER_FLAG.to_string()],
        model_dir: Some(model_dir.path().to_path_buf()),
        model_sha256: Some(sha),
        offline_grace: Duration::from_millis(120),
        cold_boot_grace: Duration::from_millis(100),
        ..OfflineAsrConfig::default()
    };

    let bridge = start_bridge_with_offline(
        state_dir.path(),
        offline_cfg,
        Some(Box::new(mute_reader)),
        Arc::new(FixedClock {
            unix_secs: 1_797_255_005,
        }),
        Arc::new(RecordingVolumeExecutor::default()),
    )
    .await;

    let mut ws1 = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws1, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;

    // Client 2 nối sau khi chế độ ngoại tuyến ĐANG bật -> nhận ngay offline_mode_status sau status.
    let mut ws2 = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let first_ws2 = timeout(Duration::from_millis(800), async {
        while let Some(Ok(Message::Text(txt))) = ws2.next().await {
            if let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt) {
                return ev;
            }
        }
        panic!("ws2 đóng sớm");
    })
    .await
    .expect("ws2 phải nhận status đầu tiên");
    assert!(
        matches!(first_ws2, BridgeControlEvent::Status { .. }),
        "thông điệp đầu tiên phải là status, nhận {first_ws2:?}"
    );
    let second_ws2 = timeout(Duration::from_millis(800), async {
        while let Some(Ok(Message::Text(txt))) = ws2.next().await {
            if let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt) {
                return ev;
            }
        }
        panic!("ws2 đóng sớm trước offline_mode_status");
    })
    .await
    .expect("ws2 phải nhận ảnh chụp offline_mode_status ngay sau status");
    assert!(
        matches!(
            second_ws2,
            BridgeControlEvent::OfflineModeStatus {
                active: true,
                sidecar_running: true,
                reason: None,
            }
        ),
        "client nối sau phải nhận active=true ngay sau status, nhận {second_ws2:?}"
    );
    drop(ws2);

    // Tắt mic -> ngoại tuyến dừng (mic_muted); client 3 nối sau nhận active=false, reason=mic_muted ngay.
    mute_handle.press_at(std::time::Instant::now());
    recv_control_until(&mut ws1, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(r),
            } if r == "mic_muted"
        )
    })
    .await;

    let mut ws3 = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let first_ws3 = timeout(Duration::from_millis(800), async {
        while let Some(Ok(Message::Text(txt))) = ws3.next().await {
            if let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt) {
                return ev;
            }
        }
        panic!("ws3 đóng sớm");
    })
    .await
    .expect("ws3 phải nhận status đầu tiên");
    assert!(matches!(first_ws3, BridgeControlEvent::Status { .. }));
    let second_ws3 = timeout(Duration::from_millis(800), async {
        while let Some(Ok(Message::Text(txt))) = ws3.next().await {
            if let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt) {
                return ev;
            }
        }
        panic!("ws3 đóng sớm trước offline_mode_status");
    })
    .await
    .expect("ws3 phải nhận ảnh chụp offline_mode_status ngay sau status");
    assert!(
        matches!(
            second_ws3,
            BridgeControlEvent::OfflineModeStatus {
                active: false,
                sidecar_running: false,
                reason: Some(ref r),
            } if r == "mic_muted"
        ),
        "client 3 nối sau phải nhận active=false, reason=mic_muted ngay sau status, nhận {second_ws3:?}"
    );

    bridge.shutdown().await;
}
