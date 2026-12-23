#![forbid(unsafe_code)]
//! Kiểm thử tích hợp & an ninh cho KA96 (`COC-WAKE-NOI-BRIDGE`, N86 PR 3).
//!
//! Dùng chính tệp nhị phân test làm sidecar giả (`--mock-wake-worker`) cùng `SimServer` TLS thật
//! (không cần model ONNX hay Python/shell). Kiểm đủ tiêu chí KA96:
//! 1. Cờ tắt mặc định: không sinh tiến trình nào, `WakeModeStatus { enabled: false }`.
//! 2. Đã ghép đôi: gửi N khung `wake_pcm` → **0** khung `MIC_IN` / turn lên `SimServer`;
//!    sidecar báo `wake` → trang nhận đúng 1 `WakeDetected`; `env_clear()` chặn biến bí mật.
//! 3. Chưa ghép đôi: sidecar báo `wake` → cổng ghép đôi mở chờ vỗ tay đúng 1 lần (`PairingCameraArm`),
//!    không phát `WakeDetected`.
//! 4. Tắt mic: đóng stdin, thu hồi PID thật (`kill -0` chết), 0 sự kiện, bỏ `wake_pcm`; mở lại mic thì sinh lại.
//! 5. Sai SHA-256 hoặc symlink thoát `model_dir`: fail-closed, 0 tiến trình được sinh.
//! 6. Tự hồi có trần khi sidecar sập lặp lại.
//! 7. Sidecar treo không đọc stdin: tắt mic và tắt cầu nối vẫn có hiệu lực, tiến trình bị thay.

use std::future::Future;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use liva_body_link::IdentityRole;
use liva_body_sim::{SimConfig, SimServer};
use liva_cup_bridge::{
    BridgeConfig, BridgeControlEvent, BridgeHandle, BridgeServer, ClientControlCommand,
    ConnectionState, DEFAULT_WAKE_CLASSIFIER_FILE, DEFAULT_WAKE_EMBEDDING_FILE,
    DEFAULT_WAKE_MELSPEC_FILE, MockMuteButtonHandle, MuteButtonReader, WS_PATH, WakeWordConfig,
};
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::client::{Request, generate_key};
use tokio_tungstenite::{WebSocketStream, client_async_with_config};

const WORKER_FLAG: &str = "--mock-wake-worker";
const CODE_NOOP: i16 = 0;
const CODE_EMIT_WAKE: i16 = 777;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == WORKER_FLAG) {
        run_mock_wake_worker(&args);
        return;
    }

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
        .expect("tạo tokio runtime cho KA96");

    type TestFn = fn() -> Pin<Box<dyn Future<Output = ()>>>;
    let tests: Vec<(&str, TestFn)> = vec![
        ("ka96_default_off_never_spawns_sidecar", || {
            Box::pin(test_default_off_never_spawns_sidecar())
        }),
        (
            "ka96_wake_pcm_never_reaches_sim_server_and_paired_emits_one_wake",
            || Box::pin(test_wake_pcm_never_reaches_sim_server_and_paired_emits_one_wake()),
        ),
        ("ka96_unpaired_wake_triggers_pairing_gate_once", || {
            Box::pin(test_unpaired_wake_triggers_pairing_gate_once())
        }),
        (
            "ka96_mic_mute_kills_real_pid_drops_pcm_and_zero_events",
            || Box::pin(test_mic_mute_kills_real_pid_drops_pcm_and_zero_events()),
        ),
        ("ka96_bad_model_hash_fail_closed_never_spawns", || {
            Box::pin(test_bad_model_hash_fail_closed_never_spawns())
        }),
        #[cfg(unix)]
        ("ka96_escaping_symlink_model_rejected_fail_closed", || {
            Box::pin(test_escaping_symlink_model_rejected_fail_closed())
        }),
        ("ka96_crash_restarts_capped_and_reports_crashed", || {
            Box::pin(test_crash_restarts_capped_and_reports_crashed())
        }),
        ("ka96_hung_stdin_mic_mute_still_takes_effect", || {
            Box::pin(test_hung_stdin_mic_mute_still_takes_effect())
        }),
        ("ka96_hung_stdin_detected_and_sidecar_restarted", || {
            Box::pin(test_hung_stdin_detected_and_sidecar_restarted())
        }),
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

fn arg_val<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

fn run_mock_wake_worker(args: &[String]) {
    // Chốt env_clear(): biến bí mật của tiến trình cha không được rò sang sidecar.
    if std::env::var_os("LIVA_ENCRYPTION_KEY").is_some()
        || std::env::var_os("TELEGRAM_BOT_TOKEN").is_some()
    {
        std::process::exit(99);
    }

    if let Some(spawn_file) = arg_val(args, "--spawn-count-file") {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(spawn_file)
            .expect("mở spawn-count-file");
        writeln!(f, "1").expect("ghi spawn-count-file");
        let _ = f.flush();
    }
    if args.iter().any(|a| a == "--always-crash") {
        std::process::exit(1);
    }

    let mel = arg_val(args, "--melspec-sha256").expect("thiếu --melspec-sha256");
    let emb = arg_val(args, "--embedding-sha256").expect("thiếu --embedding-sha256");
    let cls = arg_val(args, "--classifier-sha256").expect("thiếu --classifier-sha256");
    let threshold: f32 = arg_val(args, "--threshold")
        .unwrap_or("0.58")
        .parse()
        .unwrap_or(0.58);
    let refractory_ms: u64 = arg_val(args, "--refractory-ms")
        .unwrap_or("3000")
        .parse()
        .unwrap_or(3000);

    {
        let mut stdout = std::io::stdout().lock();
        writeln!(
            stdout,
            "{{\"type\":\"ready\",\"threshold\":{threshold},\"refractory_ms\":{refractory_ms},\"models\":{{\"melspec_sha256\":\"{mel}\",\"embedding_sha256\":\"{emb}\",\"classifier_sha256\":\"{cls}\"}}}}"
        )
        .expect("ghi ready");
        stdout.flush().expect("flush ready");
    }

    if args.iter().any(|a| a == "--hang-stdin") {
        // Treo: không bao giờ đọc stdin. Có trần để test hỏng không để lại tiến trình mồ côi.
        std::thread::sleep(Duration::from_secs(60));
        std::process::exit(1);
    }

    let mut stdin = std::io::stdin().lock();
    let mut chunk = [0u8; 16]; // 8 mẫu PCM16LE
    let mut infer_count: u64 = 0;
    let mut wake_count: u64 = 0;
    while stdin.read_exact(&mut chunk).is_ok() {
        infer_count += 1;
        let code = i16::from_le_bytes([chunk[0], chunk[1]]);
        if code == CODE_EMIT_WAKE {
            wake_count += 1;
            let mut stdout = std::io::stdout().lock();
            if writeln!(stdout, "{{\"type\":\"wake\",\"score\":0.87}}").is_err()
                || stdout.flush().is_err()
            {
                break;
            }
        }
    }
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(
        stdout,
        "{{\"type\":\"stats\",\"infer_count\":{infer_count},\"wake_count\":{wake_count}}}"
    );
    let _ = stdout.flush();
}

fn current_test_bin() -> PathBuf {
    std::env::current_exe().expect("current_exe")
}

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn create_mock_wake_model_dir() -> (tempfile::TempDir, String, String, String) {
    let dir = tempfile::tempdir().expect("tempdir model");
    let mel = b"fake-melspec-model-v1";
    let emb = b"fake-embedding-model-v1";
    let cls = b"fake-classifier-model-v1";
    std::fs::write(dir.path().join(DEFAULT_WAKE_MELSPEC_FILE), mel).unwrap();
    std::fs::write(dir.path().join(DEFAULT_WAKE_EMBEDDING_FILE), emb).unwrap();
    std::fs::write(dir.path().join(DEFAULT_WAKE_CLASSIFIER_FILE), cls).unwrap();
    (dir, sha256_hex(mel), sha256_hex(emb), sha256_hex(cls))
}

fn make_wake_cfg(
    dir: &Path,
    mel_sha: &str,
    emb_sha: &str,
    cls_sha: &str,
    extra_args: Vec<String>,
) -> WakeWordConfig {
    let mut sidecar_args = vec![WORKER_FLAG.to_string()];
    sidecar_args.extend(extra_args);
    WakeWordConfig {
        sidecar_bin: Some(current_test_bin()),
        sidecar_args,
        model_dir: Some(dir.to_path_buf()),
        melspec_sha256: Some(mel_sha.to_string()),
        embedding_sha256: Some(emb_sha.to_string()),
        classifier_sha256: Some(cls_sha.to_string()),
        classifier_name: DEFAULT_WAKE_CLASSIFIER_FILE.to_string(),
        threshold: 0.58,
        refractory_ms: 3000,
        ..WakeWordConfig::default()
    }
}

fn encode_b64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn make_wake_pcm_json(code: i16) -> String {
    let mut pcm = [0u8; 16];
    let bytes = code.to_le_bytes();
    pcm[0] = bytes[0];
    pcm[1] = bytes[1];
    serde_json::to_string(&ClientControlCommand::WakePcm {
        pcm_b64: encode_b64(&pcm),
    })
    .expect("serialize wake_pcm")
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

async fn start_bridge(
    state_dir: &Path,
    wake_word: WakeWordConfig,
    mute_reader: Option<Box<dyn MuteButtonReader>>,
) -> BridgeHandle {
    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.to_path_buf(),
        device_name: "cup-ka96".to_string(),
        initial_backoff: Duration::from_millis(250),
        max_backoff: Duration::from_millis(400),
        wake_word,
        ..BridgeConfig::default()
    };
    BridgeServer::start_with_mute_button(cfg, mute_reader)
        .await
        .expect("khởi động BridgeServer thành công")
}

async fn test_default_off_never_spawns_sidecar() {
    let state_dir = tempfile::tempdir().unwrap();
    let bridge = start_bridge(state_dir.path(), WakeWordConfig::default(), None).await;
    assert!(!bridge.is_wake_enabled());
    assert_eq!(bridge.wake_sidecar_pid(), None);
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let ev = recv_control_until(&mut ws, Duration::from_secs(2), |ev| {
        matches!(ev, BridgeControlEvent::WakeModeStatus { .. })
    })
    .await;
    assert_eq!(
        ev,
        BridgeControlEvent::WakeModeStatus {
            enabled: false,
            sidecar_running: false,
            reason: None,
        }
    );
    assert_eq!(bridge.wake_sidecar_pid(), None);
    bridge.shutdown().await;
}

async fn test_wake_pcm_never_reaches_sim_server_and_paired_emits_one_wake() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let spawn_marker = model_dir.path().join("spawns.log");

    let sim_id = liva_body_link::SelfSignedIdentity::generate("sim-ka96", IdentityRole::Server)
        .expect("sim identity");
    let sim_fp_hex = sim_id.fingerprint_hex();
    let sim = SimServer::bind_tls(loopback_ephemeral(), sim_id, SimConfig::default())
        .await
        .expect("bind sim");
    let sim_addr = sim.local_addr();
    let pair_code = sim.open_pairing_window(Duration::from_secs(30));

    let wake_cfg = make_wake_cfg(
        model_dir.path(),
        &mel,
        &emb,
        &cls,
        vec![
            "--spawn-count-file".to_string(),
            spawn_marker.display().to_string(),
        ],
    );
    let bridge = start_bridge(state_dir.path(), wake_cfg, None).await;
    assert!(bridge.is_wake_enabled());
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid = bridge.wake_sidecar_pid().expect("sidecar phải có PID");
    assert!(is_pid_alive(pid));

    // Ghép đôi với SimServer thật.
    ws.send(Message::Text(
        serde_json::to_string(&ClientControlCommand::PairSubmit {
            host: "127.0.0.1".to_string(),
            port: sim_addr.port(),
            code: pair_code,
            server_fp: Some(sim_fp_hex),
        })
        .unwrap(),
    ))
    .await
    .unwrap();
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

    // Gửi 5 khung wake_pcm lúc chờ -> 0 khung MIC_IN / turn tới SimServer.
    for _ in 0..5 {
        ws.send(Message::Text(make_wake_pcm_json(CODE_NOOP)))
            .await
            .unwrap();
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let stats_idle = sim.stats();
    assert_eq!(
        stats_idle.mic_frames_received, 0,
        "wake_pcm tuyệt đối không được chuyển tiếp lên SimServer"
    );
    assert_eq!(stats_idle.turns_started, 0);

    // Gửi 1 khung wake_pcm kích hoạt wake -> trang nhận đúng 1 WakeDetected, upstream vẫn 0 khung.
    ws.send(Message::Text(make_wake_pcm_json(CODE_EMIT_WAKE)))
        .await
        .unwrap();
    let wake_ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(ev, BridgeControlEvent::WakeDetected { .. })
    })
    .await;
    match wake_ev {
        BridgeControlEvent::WakeDetected { score } => assert!((score - 0.87).abs() < 1e-4),
        _ => unreachable!(),
    }

    // Chờ thêm 250 ms: không phát WakeDetected lặp và SimServer vẫn 0 MIC_IN / turn.
    let extra = timeout(Duration::from_millis(250), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if let Ok(BridgeControlEvent::WakeDetected { .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(!extra, "không được phát WakeDetected lần thứ hai");

    let stats_after = sim.stats();
    assert_eq!(stats_after.mic_frames_received, 0);
    assert_eq!(stats_after.turns_started, 0);

    bridge.shutdown().await;
    assert!(
        wait_pid_dead(pid, Duration::from_secs(3)).await,
        "shutdown phải thu hồi PID sidecar {pid}"
    );
    sim.stop().await;
}

async fn test_unpaired_wake_triggers_pairing_gate_once() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let bridge = start_bridge(
        state_dir.path(),
        make_wake_cfg(model_dir.path(), &mel, &emb, &cls, vec![]),
        None,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;

    ws.send(Message::Text(make_wake_pcm_json(CODE_EMIT_WAKE)))
        .await
        .unwrap();

    // Khi chưa ghép đôi: phải mở cửa sổ chờ vỗ tay (`PairingCameraArm`), KHÔNG phát `WakeDetected`.
    let ev = recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::PairingCameraArm { .. } | BridgeControlEvent::WakeDetected { .. }
        )
    })
    .await;
    assert!(
        matches!(ev, BridgeControlEvent::PairingCameraArm { .. }),
        "unpaired phải gọi pairing_gate thay vì WakeDetected: {ev:?}"
    );

    let duplicate = timeout(Duration::from_millis(250), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if matches!(
                serde_json::from_str::<BridgeControlEvent>(&txt),
                Ok(BridgeControlEvent::PairingCameraArm { .. }
                    | BridgeControlEvent::WakeDetected { .. })
            ) {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(!duplicate, "chỉ được gọi pairing_gate đúng 1 lần");
    bridge.shutdown().await;
}

async fn test_mic_mute_kills_real_pid_drops_pcm_and_zero_events() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let (mute_reader, mute_handle) = MockMuteButtonHandle::channel();
    let bridge = start_bridge(
        state_dir.path(),
        make_wake_cfg(model_dir.path(), &mel, &emb, &cls, vec![]),
        Some(Box::new(mute_reader)),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid1 = bridge
        .wake_sidecar_pid()
        .expect("sidecar đang chạy phải có PID");
    assert!(is_pid_alive(pid1));

    // Bấm nút tắt mic vật lý (đủ qua debounce 40 ms).
    mute_handle.press();
    tokio::time::sleep(Duration::from_millis(70)).await;
    mute_handle.release_at(std::time::Instant::now());

    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: false,
                reason: Some(r),
            } if r == "mic_muted"
        )
    })
    .await;
    assert!(bridge.is_mic_muted());
    assert_eq!(bridge.wake_sidecar_pid(), None);
    assert!(
        wait_pid_dead(pid1, Duration::from_secs(3)).await,
        "tắt mic phải thu hồi PID thật {pid1}"
    );

    // Gửi wake_pcm khi mic tắt: 0 sự kiện WakeDetected hay PairingCameraArm.
    ws.send(Message::Text(make_wake_pcm_json(CODE_EMIT_WAKE)))
        .await
        .unwrap();
    let leaked = timeout(Duration::from_millis(300), async {
        while let Some(Ok(Message::Text(txt))) = ws.next().await {
            if matches!(
                serde_json::from_str::<BridgeControlEvent>(&txt),
                Ok(BridgeControlEvent::WakeDetected { .. }
                    | BridgeControlEvent::PairingCameraArm { .. })
            ) {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(
        !leaked,
        "khi tắt mic tuyệt đối không được phát sự kiện wake"
    );

    // Mở lại mic: sidecar phải tự sinh lại với PID mới.
    mute_handle.press();
    tokio::time::sleep(Duration::from_millis(70)).await;
    mute_handle.release_at(std::time::Instant::now());
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: true,
                ..
            }
        )
    })
    .await;
    let pid2 = bridge
        .wake_sidecar_pid()
        .expect("mở lại mic phải sinh sidecar mới");
    assert!(is_pid_alive(pid2));
    bridge.shutdown().await;
    assert!(wait_pid_dead(pid2, Duration::from_secs(3)).await);
}

async fn test_bad_model_hash_fail_closed_never_spawns() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, _cls) = create_mock_wake_model_dir();
    let spawn_marker = model_dir.path().join("spawns.log");
    let wrong_cls = "0".repeat(64);
    let bridge = start_bridge(
        state_dir.path(),
        make_wake_cfg(
            model_dir.path(),
            &mel,
            &emb,
            &wrong_cls,
            vec![
                "--spawn-count-file".to_string(),
                spawn_marker.display().to_string(),
            ],
        ),
        None,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: false,
                reason: Some(r),
            } if r == "model_hash_mismatch"
        )
    })
    .await;
    assert_eq!(bridge.wake_sidecar_pid(), None);
    assert!(
        !spawn_marker.exists(),
        "sai SHA-256 không được phép sinh tiến trình sidecar"
    );
    bridge.shutdown().await;
}

#[cfg(unix)]
async fn test_escaping_symlink_model_rejected_fail_closed() {
    let state_dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let outside_cls = outside.path().join("outside.onnx");
    std::fs::write(&outside_cls, b"fake-classifier-model-v1").unwrap();
    let cls_path = model_dir.path().join(DEFAULT_WAKE_CLASSIFIER_FILE);
    std::fs::remove_file(&cls_path).unwrap();
    std::os::unix::fs::symlink(&outside_cls, &cls_path).unwrap();
    let spawn_marker = model_dir.path().join("spawns.log");

    let bridge = start_bridge(
        state_dir.path(),
        make_wake_cfg(
            model_dir.path(),
            &mel,
            &emb,
            &cls,
            vec![
                "--spawn-count-file".to_string(),
                spawn_marker.display().to_string(),
            ],
        ),
        None,
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(3), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: false,
                reason: Some(r),
            } if r == "invalid_model_dir"
        )
    })
    .await;
    assert!(
        !spawn_marker.exists(),
        "symlink thoát gốc phải chặn trước spawn"
    );
    bridge.shutdown().await;
}

async fn test_crash_restarts_capped_and_reports_crashed() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let spawn_marker = model_dir.path().join("spawns.log");
    let mut wake_cfg = make_wake_cfg(
        model_dir.path(),
        &mel,
        &emb,
        &cls,
        vec![
            "--always-crash".to_string(),
            "--spawn-count-file".to_string(),
            spawn_marker.display().to_string(),
        ],
    );
    wake_cfg.max_restarts = 2;
    wake_cfg.restart_backoffs = vec![Duration::from_millis(50), Duration::from_millis(50)];

    let bridge = start_bridge(state_dir.path(), wake_cfg, None).await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            BridgeControlEvent::WakeModeStatus {
                enabled: true,
                sidecar_running: false,
                reason: Some(r),
            } if r == "sidecar_crashed"
        )
    })
    .await;
    let count = std::fs::read_to_string(&spawn_marker)
        .unwrap_or_default()
        .lines()
        .count();
    assert_eq!(count, 3, "1 lần đầu + max_restarts(2) = 3 lần spawn");
    bridge.shutdown().await;
}

/// Bơm đủ khung `wake_pcm` trần (8 KiB) để đầy đệm ống stdin, khiến lệnh ghi của cầu nối bị treo.
async fn flood_wake_pcm(ws: &mut WebSocketStream<TcpStream>) {
    let frame = serde_json::to_string(&ClientControlCommand::WakePcm {
        pcm_b64: encode_b64(&[0u8; 8192]),
    })
    .expect("serialize wake_pcm");
    for _ in 0..64 {
        ws.send(Message::Text(frame.clone())).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
}

fn is_sidecar_running(ev: &BridgeControlEvent) -> bool {
    matches!(
        ev,
        BridgeControlEvent::WakeModeStatus {
            sidecar_running: true,
            ..
        }
    )
}

fn has_wake_reason(ev: &BridgeControlEvent, want: &str) -> bool {
    matches!(
        ev,
        BridgeControlEvent::WakeModeStatus {
            sidecar_running: false,
            reason: Some(r),
            ..
        } if r == want
    )
}

async fn test_hung_stdin_mic_mute_still_takes_effect() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let (mute_reader, mute_handle) = MockMuteButtonHandle::channel();
    let extra = vec!["--hang-stdin".to_string()];
    let bridge = start_bridge(
        state_dir.path(),
        make_wake_cfg(model_dir.path(), &mel, &emb, &cls, extra),
        Some(Box::new(mute_reader)),
    )
    .await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(3), is_sidecar_running).await;
    let pid = bridge.wake_sidecar_pid().expect("sidecar đang chạy");
    flood_wake_pcm(&mut ws).await;

    mute_handle.press();
    tokio::time::sleep(Duration::from_millis(70)).await;
    mute_handle.release_at(std::time::Instant::now());

    recv_control_until(&mut ws, Duration::from_secs(6), |ev| {
        has_wake_reason(ev, "mic_muted")
    })
    .await;
    assert!(
        wait_pid_dead(pid, Duration::from_secs(3)).await,
        "tắt mic phải thu hồi sidecar treo {pid}"
    );
    assert_eq!(bridge.wake_sidecar_pid(), None);
    timeout(Duration::from_secs(5), bridge.shutdown())
        .await
        .expect("tắt cầu nối không được kẹt");
}

async fn test_hung_stdin_detected_and_sidecar_restarted() {
    let state_dir = tempfile::tempdir().unwrap();
    let (model_dir, mel, emb, cls) = create_mock_wake_model_dir();
    let mut wake_cfg = make_wake_cfg(
        model_dir.path(),
        &mel,
        &emb,
        &cls,
        vec!["--hang-stdin".to_string()],
    );
    wake_cfg.restart_backoffs = vec![Duration::from_millis(50)];
    let bridge = start_bridge(state_dir.path(), wake_cfg, None).await;
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, Duration::from_secs(3), is_sidecar_running).await;
    let pid1 = bridge.wake_sidecar_pid().expect("sidecar đang chạy");
    flood_wake_pcm(&mut ws).await;

    recv_control_until(&mut ws, Duration::from_secs(6), |ev| {
        has_wake_reason(ev, "sidecar_restarting")
    })
    .await;
    recv_control_until(&mut ws, Duration::from_secs(3), is_sidecar_running).await;
    let pid2 = bridge.wake_sidecar_pid().expect("sidecar mới");
    assert_ne!(pid1, pid2);
    assert!(wait_pid_dead(pid1, Duration::from_secs(3)).await);
    timeout(Duration::from_secs(5), bridge.shutdown())
        .await
        .expect("tắt cầu nối không được kẹt");
}
