#![forbid(unsafe_code)]
//! Kiểm thử tích hợp cho tác vụ điều phối đèn WLED duy nhất (`N98`).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use liva_body_link::{
    BodyLinkMessage, BrainState, ClientCertPolicy, ErrorCode, ErrorPayload, FrameType, HelloAck,
    IdentityRole, RawFrame, SelfSignedIdentity, StatePayload, build_server_config, decode_envelope,
    encode_envelope,
};
use liva_body_sim::{SimConfig, SimServer};
use liva_cup_bridge::{
    BridgeConfig, BridgeControlEvent, BridgeHandle, BridgeServer, BridgeStore, CUP_MCP_CAPABILITY,
    ClientControlCommand, ConnectionState, DEFAULT_MUTE_DEBOUNCE, McpServerConfig,
    MockMuteButtonHandle, PairedServerRecord, WS_PATH, WS_SUBPROTOCOL, WS_TOKEN_PREFIX, WledClient,
    WledConfig, build_mic_muted_wled_payload, build_preset_wled_payload, spawn_led_controller,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, mpsc};
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::client::{Request, generate_key};
use tokio_tungstenite::{WebSocketStream, client_async_with_config};
use zeroize::Zeroizing;

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

async fn read_http_post_json(sock: &mut TcpStream) -> Option<Value> {
    let mut raw = Vec::new();
    let mut tmp = [0u8; 2048];
    loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&tmp[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&raw[..pos]);
            let cl = head
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.trim()
                        .eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            if raw.len() >= pos + 4 + cl {
                return serde_json::from_slice::<Value>(&raw[pos + 4..pos + 4 + cl]).ok();
            }
        }
    }
}

async fn write_http_response(sock: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = sock.write_all(resp.as_bytes()).await;
    let _ = sock.shutdown().await;
}

async fn connect_ws(addr: SocketAddr, token: &str) -> WebSocketStream<TcpStream> {
    let stream = TcpStream::connect(addr).await.expect("tcp connect ws");
    let req = Request::builder()
        .uri(format!("ws://{addr}{WS_PATH}"))
        .header("Host", addr.to_string())
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", generate_key())
        .header(
            "Sec-WebSocket-Protocol",
            format!("{WS_SUBPROTOCOL}, {WS_TOKEN_PREFIX}{token}"),
        )
        .body(())
        .expect("build ws request");
    let (ws, _) = client_async_with_config(req, stream, None)
        .await
        .expect("ws handshake");
    ws
}

async fn recv_control_until<F>(
    ws: &mut WebSocketStream<TcpStream>,
    mut predicate: F,
) -> BridgeControlEvent
where
    F: FnMut(&BridgeControlEvent) -> bool,
{
    timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(txt) = msg
                && let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt)
                && predicate(&ev)
            {
                return ev;
            }
        }
        panic!("WS đóng trước khi nhận event mong đợi");
    })
    .await
    .expect("timeout chờ control event")
}

struct SpyUpstream {
    addr: SocketAddr,
    server_id: SelfSignedIdentity,
    out_tx: mpsc::Sender<BodyLinkMessage>,
    mic_in_rx: Mutex<mpsc::Receiver<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl SpyUpstream {
    async fn start() -> Self {
        let server_id = SelfSignedIdentity::generate("liva-n98-spy", IdentityRole::Server).unwrap();
        let tls_cfg =
            build_server_config(&server_id, ClientCertPolicy::AnySelfSignedWithKeyProof).unwrap();
        let acceptor = TlsAcceptor::from(tls_cfg);
        let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (out_tx, mut out_rx) = mpsc::channel::<BodyLinkMessage>(32);
        let (mic_in_tx, mic_in_rx) = mpsc::channel::<()>(32);

        let task = tokio::spawn(async move {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let Ok(tls) = acceptor.accept(tcp).await else {
                return;
            };
            let (mut reader, mut writer) = tokio::io::split(tls);
            let mut rbuf = bytes::BytesMut::new();
            let mut chunk = [0u8; 4096];

            // Chờ HELLO rồi gửi HELLO_ACK kèm capability mcp_2024_11_05.
            let mut got_hello = false;
            while !got_hello {
                let n = reader.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                rbuf.extend_from_slice(&chunk[..n]);
                if let Ok(Some(env)) = decode_envelope(&mut rbuf)
                    && matches!(env.message, BodyLinkMessage::Hello(_))
                {
                    got_hello = true;
                }
            }
            let ack = BodyLinkMessage::HelloAck(HelloAck {
                protocol_major: 1,
                protocol_minor: 0,
                server_id: "spy-n98".to_string(),
                heartbeat_interval_ms: 15_000,
                max_payload_bytes: 262_144,
                capabilities: vec!["mic_in".to_string(), CUP_MCP_CAPABILITY.to_string()],
            });
            let frame = encode_envelope(1, &ack).unwrap();
            let _ = writer.write_all(&frame).await;
            let _ = writer.flush().await;

            let mut seq = 2u32;
            loop {
                tokio::select! {
                    Some(msg) = out_rx.recv() => {
                        let frame = encode_envelope(seq, &msg).unwrap();
                        seq = seq.wrapping_add(1);
                        if writer.write_all(&frame).await.is_err() {
                            break;
                        }
                        let _ = writer.flush().await;
                    }
                    n = reader.read(&mut chunk) => {
                        match n {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                rbuf.extend_from_slice(&chunk[..n]);
                                while let Ok(Some(raw)) = RawFrame::decode(&mut rbuf) {
                                    if raw.frame_type == FrameType::MicIn {
                                        let _ = mic_in_tx.try_send(());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        Self {
            addr,
            server_id,
            out_tx,
            mic_in_rx: Mutex::new(mic_in_rx),
            task,
        }
    }

    fn seed_store(&self, state_dir: &std::path::Path) {
        let store = BridgeStore::new(state_dir.to_path_buf());
        let _ = store.load_or_generate_identity("cup-n98").unwrap();
        store
            .save_paired_server(&PairedServerRecord {
                host: "127.0.0.1".to_string(),
                pinned_host: "127.0.0.1".to_string(),
                port: self.addr.port(),
                server_fp: self.server_id.fingerprint(),
                server_fp_hex: self.server_id.fingerprint_hex(),
                device_id: "cup-n98".to_string(),
                auth_token: Zeroizing::new("n98-token".to_string()),
            })
            .unwrap();
    }

    async fn send_brain_state(&self, state: BrainState, turn_epoch: u32) {
        self.out_tx
            .send(BodyLinkMessage::State(StatePayload {
                state,
                turn_epoch,
                detail: None,
                emotion: None,
            }))
            .await
            .unwrap();
    }

    async fn send_error(&self, code: ErrorCode, message: &str, fatal: bool) {
        self.out_tx
            .send(BodyLinkMessage::Error(ErrorPayload {
                code,
                message: message.to_string(),
                ref_seq_id: None,
                fatal,
            }))
            .await
            .unwrap();
    }

    async fn recv_mic_in(&self, wait: Duration) -> bool {
        let mut rx = self.mic_in_rx.lock().await;
        timeout(wait, rx.recv()).await.ok().flatten().is_some()
    }
}

impl Drop for SpyUpstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn start_paired_sim_bridge(
    mcp: McpServerConfig,
    button: Option<Box<dyn liva_cup_bridge::MuteButtonReader>>,
) -> (
    tempfile::TempDir,
    BridgeHandle,
    SimServer,
    WebSocketStream<TcpStream>,
) {
    let state_dir = tempfile::tempdir().unwrap();
    let sim_id = SelfSignedIdentity::generate("liva-sim-n98", IdentityRole::Server).unwrap();
    let sim_fp_hex = sim_id.fingerprint_hex();
    let sim_cfg = SimConfig {
        mic_trigger_frames: 2,
        think_delay: Duration::from_millis(5),
        chunk_pace: Duration::from_millis(5),
        ..SimConfig::default()
    };
    let sim = SimServer::bind_tls(loopback_ephemeral(), sim_id, sim_cfg)
        .await
        .unwrap();
    let bridge = BridgeServer::start_with_mute_button(
        BridgeConfig {
            ws_bind: loopback_ephemeral(),
            state_dir: state_dir.path().to_path_buf(),
            device_name: "cup-n98".to_string(),
            initial_backoff: Duration::from_millis(200),
            max_backoff: Duration::from_millis(500),
            mcp,
            ..BridgeConfig::default()
        },
        button,
    )
    .await
    .unwrap();
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let code = sim.open_pairing_window(Duration::from_secs(60));
    ws.send(Message::Text(
        serde_json::to_string(&ClientControlCommand::PairBegin).unwrap(),
    ))
    .await
    .unwrap();
    ws.send(Message::Text(
        serde_json::to_string(&ClientControlCommand::PairSubmit {
            host: "127.0.0.1".into(),
            port: sim.local_addr().port(),
            code,
            server_fp: Some(sim_fp_hex),
        })
        .unwrap(),
    ))
    .await
    .unwrap();
    let pair_ev = recv_control_until(&mut ws, |ev| {
        matches!(ev, BridgeControlEvent::PairingResult { .. })
    })
    .await;
    assert!(matches!(
        pair_ev,
        BridgeControlEvent::PairingResult { ok: true, .. }
    ));
    recv_control_until(&mut ws, |ev| {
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
    (state_dir, bridge, sim, ws)
}

async fn recv_wled(rx: &mut mpsc::Receiver<Value>, what: &str) -> Value {
    timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap_or_else(|_| panic!("timeout chờ WLED POST ({what})"))
        .unwrap_or_else(|| panic!("kênh mock WLED đóng ({what})"))
}

#[tokio::test]
async fn n98_coalesces_burst_to_first_and_last_with_max_one_in_flight() {
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let (tx, mut rx) = mpsc::channel::<Value>(16);
    let first_entered = Arc::new(Notify::new());
    let release_first = Arc::new(Notify::new());
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let hit_no = Arc::new(AtomicUsize::new(0));

    let s_first = Arc::clone(&first_entered);
    let s_release = Arc::clone(&release_first);
    let s_active = Arc::clone(&active);
    let s_max = Arc::clone(&max_active);
    let s_hit = Arc::clone(&hit_no);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let cur = s_active.fetch_add(1, Ordering::SeqCst) + 1;
            s_max.fetch_max(cur, Ordering::SeqCst);
            let body = read_http_post_json(&mut sock).await;
            let idx = s_hit.fetch_add(1, Ordering::SeqCst);
            if idx == 0 {
                s_first.notify_one();
                s_release.notified().await;
            }
            write_http_response(&mut sock, "200 OK", r#"{"ok":true}"#).await;
            s_active.fetch_sub(1, Ordering::SeqCst);
            if let Some(v) = body {
                let _ = tx.send(v).await;
            }
        }
    });

    let state_dir = tempfile::tempdir().unwrap();
    let spy = SpyUpstream::start().await;
    spy.seed_store(state_dir.path());
    let bridge = BridgeServer::start(BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.path().to_path_buf(),
        mcp: McpServerConfig {
            wled: Some(WledConfig::for_loopback_test(format!(
                "http://127.0.0.1:{}",
                wled_addr.port()
            ))),
            ..McpServerConfig::default()
        },
        ..BridgeConfig::default()
    })
    .await
    .unwrap();
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                connection: ConnectionState::Connected,
                ..
            }
        )
    })
    .await;

    spy.send_brain_state(BrainState::Listening, 1).await;
    timeout(Duration::from_secs(3), first_entered.notified())
        .await
        .expect("POST đầu phải tới mock WLED");

    // Dồn nhiều thay đổi trong khi POST đầu còn đang bị giữ.
    spy.send_brain_state(BrainState::Thinking, 2).await;
    spy.send_brain_state(BrainState::Speaking, 3).await;
    spy.send_brain_state(BrainState::Listening, 4).await;
    spy.send_brain_state(BrainState::Speaking, 5).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        max_active.load(Ordering::SeqCst),
        1,
        "chỉ tối đa 1 POST đang chờ"
    );

    release_first.notify_one();
    assert_eq!(
        recv_wled(&mut rx, "màu đầu").await,
        build_preset_wled_payload("listening", 128).unwrap()
    );
    assert_eq!(
        recv_wled(&mut rx, "màu cuối").await,
        build_preset_wled_payload("speaking", 128).unwrap()
    );
    assert!(
        timeout(Duration::from_millis(250), rx.recv())
            .await
            .is_err(),
        "không được gửi các màu trung gian"
    );
    assert_eq!(max_active.load(Ordering::SeqCst), 1);

    bridge.shutdown().await;
    wled_task.abort();
}

#[tokio::test]
async fn n98_retries_503_once_and_stops_on_400() {
    // 1. 503 một lần -> tự thử lại không cần sự kiện mới và áp đúng màu.
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let (tx, mut rx) = mpsc::channel::<(usize, Value)>(8);
    let mode_400 = Arc::new(AtomicBool::new(false));
    let count = Arc::new(AtomicUsize::new(0));

    let s_mode = Arc::clone(&mode_400);
    let s_count = Arc::clone(&count);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let body = read_http_post_json(&mut sock).await;
            let idx = s_count.fetch_add(1, Ordering::SeqCst);
            if s_mode.load(Ordering::SeqCst) {
                write_http_response(&mut sock, "400 Bad Request", r#"{"error":"bad"}"#).await;
            } else if idx == 0 {
                write_http_response(&mut sock, "503 Service Unavailable", r#"{"error":"busy"}"#)
                    .await;
            } else {
                write_http_response(&mut sock, "200 OK", r#"{"ok":true}"#).await;
            }
            if let Some(v) = body {
                let _ = tx.send((idx, v)).await;
            }
        }
    });

    let state_dir = tempfile::tempdir().unwrap();
    let spy = SpyUpstream::start().await;
    spy.seed_store(state_dir.path());
    let bridge = BridgeServer::start(BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.path().to_path_buf(),
        mcp: McpServerConfig {
            wled: Some(WledConfig::for_loopback_test(format!(
                "http://127.0.0.1:{}",
                wled_addr.port()
            ))),
            ..McpServerConfig::default()
        },
        ..BridgeConfig::default()
    })
    .await
    .unwrap();
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                connection: ConnectionState::Connected,
                ..
            }
        )
    })
    .await;

    let listening = build_preset_wled_payload("listening", 128).unwrap();
    spy.send_brain_state(BrainState::Listening, 1).await;
    let (i0, v0) = timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(i0, 0);
    assert_eq!(v0, listening);

    let (i1, v1) = timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(i1, 1);
    assert_eq!(v1, listening);

    // 2. 400 cố định -> gửi đúng 1 lần rồi dừng thử lại.
    mode_400.store(true, Ordering::SeqCst);
    spy.send_brain_state(BrainState::Speaking, 2).await;
    let (i2, v2) = timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(i2, 2);
    assert_eq!(v2, build_preset_wled_payload("speaking", 128).unwrap());
    assert!(
        timeout(Duration::from_millis(500), rx.recv())
            .await
            .is_err(),
        "lỗi 400 cố định không được tự thử lại"
    );

    bridge.shutdown().await;
    wled_task.abort();
}

#[tokio::test]
async fn n98_mute_error_unmute_reveals_alert_and_hung_wled_never_blocks_mute() {
    // Phần A: mute -> Error -> unmute phải ra màu `alert`.
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let (tx, mut rx) = mpsc::channel::<Value>(16);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let body = read_http_post_json(&mut sock).await;
            write_http_response(&mut sock, "200 OK", r#"{"ok":true}"#).await;
            if let Some(v) = body {
                let _ = tx.send(v).await;
            }
        }
    });

    let state_dir = tempfile::tempdir().unwrap();
    let spy = SpyUpstream::start().await;
    spy.seed_store(state_dir.path());
    let (reader, button) = MockMuteButtonHandle::channel();
    let bridge = BridgeServer::start_with_mute_button(
        BridgeConfig {
            ws_bind: loopback_ephemeral(),
            state_dir: state_dir.path().to_path_buf(),
            mcp: McpServerConfig {
                wled: Some(WledConfig::for_loopback_test(format!(
                    "http://127.0.0.1:{}",
                    wled_addr.port()
                ))),
                ..McpServerConfig::default()
            },
            ..BridgeConfig::default()
        },
        Some(Box::new(reader)),
    )
    .await
    .unwrap();
    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    recv_control_until(&mut ws, |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                connection: ConnectionState::Connected,
                ..
            }
        )
    })
    .await;

    let t0 = Instant::now();
    button.press_at(t0);
    assert_eq!(
        recv_wled(&mut rx, "muted").await,
        build_mic_muted_wled_payload(true, 128)
    );
    spy.send_error(ErrorCode::ErrInternal, "lỗi test khi đang mute", false)
        .await;
    assert!(
        timeout(Duration::from_millis(250), rx.recv())
            .await
            .is_err(),
        "đang mute thì không được đẩy đèn alert"
    );
    button.press_at(t0 + DEFAULT_MUTE_DEBOUNCE + Duration::from_millis(20));
    assert_eq!(
        recv_wled(&mut rx, "alert sau khi bỏ mute").await,
        build_preset_wled_payload("alert", 128).unwrap()
    );
    bridge.shutdown().await;
    wled_task.abort();

    // Phần B: WLED treo vô hạn -> bấm tắt mic vẫn chặn MIC_IN ngay và bấm lần 2 vẫn xử lý ngay.
    let hang_listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let hang_addr = hang_listener.local_addr().unwrap();
    let _hang_sockets = Arc::new(Mutex::new(Vec::<TcpStream>::new()));
    let keep = Arc::clone(&_hang_sockets);
    let hang_task = tokio::spawn(async move {
        while let Ok((sock, _)) = hang_listener.accept().await {
            keep.lock().await.push(sock);
        }
    });

    let state_dir2 = tempfile::tempdir().unwrap();
    let spy2 = SpyUpstream::start().await;
    spy2.seed_store(state_dir2.path());
    let (reader2, button2) = MockMuteButtonHandle::channel();
    let bridge2 = BridgeServer::start_with_mute_button(
        BridgeConfig {
            ws_bind: loopback_ephemeral(),
            state_dir: state_dir2.path().to_path_buf(),
            mcp: McpServerConfig {
                wled: Some(WledConfig {
                    base_url: format!("http://127.0.0.1:{}", hang_addr.port()),
                    timeout: Duration::from_secs(10),
                    max_brightness: 128,
                    allow_loopback_for_test: true,
                }),
                ..McpServerConfig::default()
            },
            ..BridgeConfig::default()
        },
        Some(Box::new(reader2)),
    )
    .await
    .unwrap();
    let mut ws2 = connect_ws(bridge2.local_addr(), bridge2.session_token()).await;
    recv_control_until(&mut ws2, |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                connection: ConnectionState::Connected,
                ..
            }
        )
    })
    .await;

    let t1 = Instant::now();
    button2.press_at(t1);
    timeout(Duration::from_millis(400), async {
        while !bridge2.is_mic_muted() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("mute phải đổi ngay dù WLED treo");

    let mic_frame = RawFrame::new(FrameType::MicIn, 1, Bytes::from_static(b"\x01\x02\x03\x04"))
        .encode()
        .unwrap()
        .to_vec();
    ws2.send(Message::Binary(mic_frame)).await.unwrap();
    assert!(
        !spy2.recv_mic_in(Duration::from_millis(200)).await,
        "MIC_IN phải bị chặn ngay dù WLED treo"
    );

    // Bấm mở lại vẫn được xử lý ngay (< 400ms), không bị kẹt bởi WLED timeout 10s.
    button2.press_at(t1 + DEFAULT_MUTE_DEBOUNCE + Duration::from_millis(20));
    timeout(Duration::from_millis(400), async {
        while bridge2.is_mic_muted() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("lần bấm thứ hai không được chờ WLED");

    bridge2.shutdown().await;
    hang_task.abort();
}

#[tokio::test]
async fn n98_cup_set_led_masked_by_mute_and_camera_alert_failure_aborts_capture() {
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let fail_next = Arc::new(AtomicBool::new(false));
    let (tx, mut rx) = mpsc::channel::<Value>(16);

    let s_fail = Arc::clone(&fail_next);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let body = read_http_post_json(&mut sock).await;
            if s_fail.load(Ordering::SeqCst) {
                write_http_response(&mut sock, "500 Internal Server Error", r#"{"err":1}"#).await;
            } else {
                write_http_response(&mut sock, "200 OK", r#"{"ok":true,"on":true,"bri":30}"#).await;
            }
            if let Some(v) = body {
                let _ = tx.send(v).await;
            }
        }
    });

    let (reader, button) = MockMuteButtonHandle::channel();
    let (_tmp, bridge, sim, mut ws) = start_paired_sim_bridge(
        McpServerConfig {
            wled: Some(WledConfig::for_loopback_test(format!(
                "http://127.0.0.1:{}",
                wled_addr.port()
            ))),
            camera_tool_enabled: true,
            shutter_closed: false,
            photo_pre_notice_delay: Duration::from_millis(20),
            ..McpServerConfig::default()
        },
        Some(Box::new(reader)),
    )
    .await;

    let capture_calls = Arc::new(AtomicUsize::new(0));
    let c_calls = Arc::clone(&capture_calls);
    let ws_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(txt) = msg else {
                continue;
            };
            let Ok(BridgeControlEvent::McpUiRequest { req_id, action, .. }) =
                serde_json::from_str::<BridgeControlEvent>(&txt)
            else {
                continue;
            };
            if action == "capture_frame" {
                c_calls.fetch_add(1, Ordering::SeqCst);
            }
            let resp = ClientControlCommand::McpUiResponse {
                req_id,
                ok: true,
                result: Some(json!({ "data": "QUJD", "bytes": 3, "width": 320, "height": 240 })),
                error: None,
                error_code: None,
            };
            ws.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                .await
                .unwrap();
        }
    });

    // 1. Tắt mic -> cup_set_led phải trả lỗi rõ và không gửi POST thủ công.
    let t0 = Instant::now();
    button.press_at(t0);
    assert_eq!(
        recv_wled(&mut rx, "muted").await,
        build_mic_muted_wled_payload(true, 128)
    );
    let masked = sim
        .call_mcp(
            "led-muted",
            "tools/call",
            Some(json!({
                "name": "cup_set_led",
                "arguments": { "on": true, "color": [10, 20, 30] }
            })),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(masked["result"]["isError"], true);
    assert!(
        masked["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("mute")
    );
    assert!(
        timeout(Duration::from_millis(200), rx.recv())
            .await
            .is_err()
    );

    // 2. Mở mic -> WLED lỗi 500 khi bật đèn cảnh báo camera -> không chụp ảnh.
    button.press_at(t0 + DEFAULT_MUTE_DEBOUNCE + Duration::from_millis(20));
    assert_eq!(
        recv_wled(&mut rx, "idle sau mở mic").await,
        build_preset_wled_payload("idle", 128).unwrap()
    );
    fail_next.store(true, Ordering::SeqCst);
    let cam_err = sim
        .call_mcp(
            "cam-fail",
            "tools/call",
            Some(json!({ "name": "cup_take_photo", "arguments": {} })),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(cam_err["result"]["isError"], true);
    assert_eq!(
        capture_calls.load(Ordering::SeqCst),
        0,
        "báo đèn cảnh báo thất bại thì không được chụp ảnh"
    );
    let _ = recv_wled(&mut rx, "alert thất bại").await;

    // 3. WLED hoạt động lại -> chụp thành công, trả quyền tính lại màu `idle` chứ không tắt cả dải.
    fail_next.store(false, Ordering::SeqCst);
    let cam_ok = sim
        .call_mcp(
            "cam-ok",
            "tools/call",
            Some(json!({ "name": "cup_take_photo", "arguments": {} })),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
    assert_eq!(cam_ok["result"]["isError"], false);
    assert_eq!(capture_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        recv_wled(&mut rx, "alert thành công").await,
        build_preset_wled_payload("alert", 128).unwrap()
    );
    assert_eq!(
        recv_wled(&mut rx, "trả quyền về idle").await,
        build_preset_wled_payload("idle", 128).unwrap()
    );

    ws_task.abort();
    wled_task.abort();
    sim.shutdown();
    bridge.shutdown().await;
}

#[tokio::test]
async fn n98_camera_alert_released_when_session_drops_mid_capture() {
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let (tx, mut rx) = mpsc::channel::<Value>(16);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let body = read_http_post_json(&mut sock).await;
            write_http_response(&mut sock, "200 OK", r#"{"ok":true,"on":true,"bri":30}"#).await;
            if let Some(v) = body {
                let _ = tx.send(v).await;
            }
        }
    });

    let (_tmp, bridge, sim, mut ws) = start_paired_sim_bridge(
        McpServerConfig {
            wled: Some(WledConfig::for_loopback_test(format!(
                "http://127.0.0.1:{}",
                wled_addr.port()
            ))),
            camera_tool_enabled: true,
            shutter_closed: false,
            photo_pre_notice_delay: Duration::from_secs(3),
            ..McpServerConfig::default()
        },
        None,
    )
    .await;
    let sim = Arc::new(sim);

    let camera_notice_seen = Arc::new(Notify::new());
    let notice_notify = Arc::clone(&camera_notice_seen);
    let reconnected_count = Arc::new(AtomicUsize::new(0));
    let recon_counter = Arc::clone(&reconnected_count);
    let ws_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws.next().await {
            let Message::Text(txt) = msg else {
                continue;
            };
            let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt) else {
                continue;
            };
            match ev {
                BridgeControlEvent::McpUiRequest { req_id, action, .. } => {
                    if action == "camera_notice" {
                        notice_notify.notify_one();
                    }
                    let resp = ClientControlCommand::McpUiResponse {
                        req_id,
                        ok: true,
                        result: Some(json!({})),
                        error: None,
                        error_code: None,
                    };
                    ws.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                        .await
                        .unwrap();
                }
                BridgeControlEvent::Status {
                    connection: ConnectionState::Connected,
                    ..
                } => {
                    recon_counter.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
        }
    });

    let sim_for_photo = Arc::clone(&sim);
    let photo_task = tokio::spawn(async move {
        sim_for_photo
            .call_mcp(
                "cam-drop",
                "tools/call",
                Some(json!({ "name": "cup_take_photo", "arguments": {} })),
                Duration::from_secs(6),
            )
            .await
    });

    let alert_payload = build_preset_wled_payload("alert", 128).unwrap();
    let idle_payload = build_preset_wled_payload("idle", 128).unwrap();
    assert_eq!(
        recv_wled(&mut rx, "alert trước khi đứt phiên").await,
        alert_payload
    );
    timeout(Duration::from_secs(2), camera_notice_seen.notified())
        .await
        .expect("cup_take_photo phải gửi camera_notice trước khi ngủ pre-notice");

    let sessions_before = sim.total_sessions();
    reconnected_count.store(0, Ordering::SeqCst);
    assert!(
        sim.disconnect_active_with_error(
            ErrorCode::ErrHeartbeatTimeout,
            "ngắt phiên giữa lúc chụp ảnh"
        ),
        "phải ngắt được phiên đang hoạt động"
    );

    timeout(Duration::from_secs(4), async {
        loop {
            let payload = rx
                .recv()
                .await
                .expect("kênh mock WLED đóng khi chờ idle sau đứt phiên");
            if payload == idle_payload {
                break;
            }
        }
    })
    .await
    .expect("WLED phải nhận idle trong 4 giây sau khi đứt phiên giữa lúc chụp");

    timeout(Duration::from_secs(5), async {
        while sim.total_sessions() <= sessions_before
            || reconnected_count.load(Ordering::SeqCst) < 1
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("cầu nối phải tự nối lại sau ErrHeartbeatTimeout");

    let led_ok = sim
        .call_mcp(
            "led-after-drop",
            "tools/call",
            Some(json!({
                "name": "cup_set_led",
                "arguments": { "on": true, "color": [12, 34, 56] }
            })),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
    assert_eq!(
        led_ok["result"]["isError"], false,
        "cup_set_led phải thành công sau khi nối lại: {led_ok}"
    );
    timeout(Duration::from_secs(3), async {
        loop {
            let payload = rx
                .recv()
                .await
                .expect("kênh mock WLED đóng khi chờ màu thủ công");
            if payload.pointer("/seg/0/col/0") == Some(&json!([12, 34, 56])) {
                break;
            }
        }
    })
    .await
    .expect("WLED phải nhận màu thủ công [12, 34, 56] sau khi nối lại");

    photo_task.abort();
    ws_task.abort();
    wled_task.abort();
    bridge.shutdown().await;
    drop(sim);
}

#[tokio::test]
async fn n98_camera_alert_guard_releases_when_cancelled_during_acquire() {
    let listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let wled_addr = listener.local_addr().unwrap();
    let (tx, mut rx) = mpsc::channel::<Value>(8);
    let first_entered = Arc::new(Notify::new());
    let release_first = Arc::new(Notify::new());
    let hit_no = Arc::new(AtomicUsize::new(0));

    let s_first = Arc::clone(&first_entered);
    let s_release = Arc::clone(&release_first);
    let s_hit = Arc::clone(&hit_no);
    let wled_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let body = read_http_post_json(&mut sock).await;
            let idx = s_hit.fetch_add(1, Ordering::SeqCst);
            if idx == 0 {
                s_first.notify_one();
                s_release.notified().await;
            }
            write_http_response(&mut sock, "200 OK", r#"{"ok":true,"on":true,"bri":30}"#).await;
            if let Some(v) = body {
                let _ = tx.send(v).await;
            }
        }
    });

    let wled = WledClient::new(&WledConfig::for_loopback_test(format!(
        "http://127.0.0.1:{}",
        wled_addr.port()
    )))
    .unwrap();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let (handle, led_task) = spawn_led_controller(wled, false, shutdown_rx);
    handle.set_upstream_connected(true);

    let h = handle.clone();
    let acquire_task = tokio::spawn(async move {
        let mut guard = h.camera_alert_guard();
        let res = h.acquire_camera_alert().await;
        if res.is_err() {
            guard.disarm();
        }
        let _ = res;
        guard.disarm();
    });

    timeout(Duration::from_secs(3), first_entered.notified())
        .await
        .expect("POST alert đầu tiên phải tới mock WLED");

    acquire_task.abort();
    let _ = acquire_task.await;
    release_first.notify_one();

    let alert_payload = build_preset_wled_payload("alert", 128).unwrap();
    let idle_payload = build_preset_wled_payload("idle", 128).unwrap();
    assert_eq!(
        recv_wled(&mut rx, "alert đang chờ in-flight").await,
        alert_payload
    );
    assert_eq!(
        recv_wled(&mut rx, "idle sau khi huỷ lúc chờ acquire").await,
        idle_payload
    );

    let manual_payload = json!({ "on": true, "bri": 30, "seg": [{ "col": [[12, 34, 56]] }] });
    handle
        .set_manual(manual_payload.clone())
        .await
        .expect("set_manual phải thành công sau khi guard giải phóng camera_alert");
    assert_eq!(
        recv_wled(&mut rx, "manual sau khi huỷ acquire").await,
        manual_payload
    );

    let _ = shutdown_tx.send(true);
    let _ = led_task.await;
    wled_task.abort();
}
