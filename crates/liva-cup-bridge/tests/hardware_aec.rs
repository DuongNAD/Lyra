//! Kiểm thử tích hợp cho capability `hardware_aec` của `liva-cup-bridge` (K108 PR 1 / R8-2).
//!
//! Xác minh đủ các mục trong K99 §4:
//! - Dò cặp sink+source mặc định ngay trước mỗi `HELLO` qua `AudioProbe` (không cache khởi động);
//! - Chế độ `auto` / `off` / `on` và fail-closed khi dò quá hạn (`timeout`);
//! - Nối lại sau khi sink đổi từ XVF3800 sang HDMI: `HELLO` lần 1 có `"hardware_aec"`,
//!   `HELLO` lần 2 không còn `"hardware_aec"`;
//! - Tương thích ngược: lõi đời cũ bỏ qua capability lạ trong `HELLO` vẫn bắt tay `HELLO_ACK` sạch,
//!   không đổi phiên bản giao thức Body Link.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use bytes::BytesMut;
use futures_util::StreamExt;
use liva_body_link::{
    BodyLinkMessage, ClientCertPolicy, Hello, HelloAck, IdentityRole, PROTOCOL_VERSION_MAJOR,
    PROTOCOL_VERSION_MINOR, SelfSignedIdentity, build_server_config, decode_envelope,
    encode_envelope,
};
use liva_cup_bridge::{
    BridgeConfig, BridgeControlEvent, BridgeHandle, BridgeServer, BridgeStore,
    CAPABILITY_HARDWARE_AEC, ConnectionState, HardwareAecMode, MockAudioNodesProbe,
    PairedServerRecord, WS_PATH,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::client_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::client::{Request, generate_key};
use zeroize::Zeroizing;

const XVF_SINK: &str = "alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo";
const XVF_SOURCE: &str = "alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback";
const HDMI_SINK: &str = "alsa_output.platform-107c701400.hdmi.hdmi-stereo";

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

struct HelloSpyServer {
    addr: SocketAddr,
    server_id: SelfSignedIdentity,
    hello_rx: mpsc::Receiver<Hello>,
    drop_session_tx: mpsc::Sender<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl HelloSpyServer {
    async fn start(ack_capabilities: Vec<String>) -> Self {
        let server_id = SelfSignedIdentity::generate("spy-liva-k108", IdentityRole::Server)
            .expect("generate server id");
        let server_cfg =
            build_server_config(&server_id, ClientCertPolicy::AnySelfSignedWithKeyProof)
                .expect("build tls server cfg");
        let acceptor = TlsAcceptor::from(server_cfg);
        let listener = TcpListener::bind(loopback_ephemeral())
            .await
            .expect("bind spy server");
        let addr = listener.local_addr().expect("local addr");

        let (hello_tx, hello_rx) = mpsc::channel::<Hello>(16);
        let (drop_session_tx, mut drop_session_rx) = mpsc::channel::<oneshot::Sender<()>>(8);

        let task = tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let Ok(tls) = acceptor.accept(tcp).await else {
                    continue;
                };
                let (mut rd, mut wr) = tokio::io::split(tls);
                let mut buf = BytesMut::with_capacity(4096);

                let mut got_hello = false;
                loop {
                    let n = match rd.read_buf(&mut buf).await {
                        Ok(n) if n > 0 => n,
                        _ => break,
                    };
                    let _ = n;
                    if let Ok(Some(env)) = decode_envelope(&mut buf)
                        && let BodyLinkMessage::Hello(hello) = env.message
                    {
                        let _ = hello_tx.send(hello).await;
                        let ack = BodyLinkMessage::HelloAck(HelloAck {
                            protocol_major: PROTOCOL_VERSION_MAJOR,
                            protocol_minor: PROTOCOL_VERSION_MINOR,
                            server_id: "spy-liva-k108".to_string(),
                            heartbeat_interval_ms: 10_000,
                            max_payload_bytes: 262_144,
                            capabilities: ack_capabilities.clone(),
                        });
                        let raw = encode_envelope(1, &ack).expect("encode ack");
                        if wr.write_all(&raw).await.is_ok() && wr.flush().await.is_ok() {
                            got_hello = true;
                        }
                        break;
                    }
                }
                if !got_hello {
                    continue;
                }

                // Giữ kết nối mở tới khi test yêu cầu ngắt (để thử nối lại) hoặc client đóng.
                let mut scratch = [0u8; 256];
                tokio::select! {
                    maybe_drop = drop_session_rx.recv() => {
                        let _ = wr.shutdown().await;
                        if let Some(done_tx) = maybe_drop {
                            let _ = done_tx.send(());
                        }
                    }
                    read_res = rd.read(&mut scratch) => {
                        let _ = read_res;
                    }
                }
            }
        });

        Self {
            addr,
            server_id,
            hello_rx,
            drop_session_tx,
            task,
        }
    }

    async fn recv_hello(&mut self) -> Hello {
        timeout(Duration::from_secs(5), self.hello_rx.recv())
            .await
            .expect("timeout chờ HELLO từ liva-cup-bridge")
            .expect("kênh HELLO đóng bất ngờ")
    }

    async fn drop_active_session(&self) {
        let (done_tx, done_rx) = oneshot::channel();
        self.drop_session_tx
            .send(done_tx)
            .await
            .expect("gửi lệnh ngắt phiên");
        timeout(Duration::from_secs(3), done_rx)
            .await
            .expect("timeout chờ spy server đóng phiên")
            .expect("kênh xác nhận đóng phiên lỗi");
    }

    fn shutdown(self) {
        self.task.abort();
    }
}

async fn start_paired_bridge(
    server: &HelloSpyServer,
    mode: HardwareAecMode,
    probe: Arc<MockAudioNodesProbe>,
    probe_timeout: Duration,
) -> (tempfile::TempDir, BridgeHandle) {
    let state_dir = tempfile::tempdir().expect("tempdir");
    let store = BridgeStore::new(state_dir.path().to_path_buf());
    store
        .save_paired_server(&PairedServerRecord {
            host: "127.0.0.1".to_string(),
            pinned_host: "127.0.0.1".to_string(),
            port: server.addr.port(),
            server_fp: server.server_id.fingerprint(),
            server_fp_hex: server.server_id.fingerprint_hex(),
            device_id: "cup-k108-test".to_string(),
            auth_token: Zeroizing::new("k108-test-auth-token-0123456789abcdef".to_string()),
        })
        .expect("save paired server");

    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.path().to_path_buf(),
        device_name: "cup-k108".to_string(),
        initial_backoff: Duration::from_millis(250),
        max_backoff: Duration::from_millis(500),
        hardware_aec: mode,
        audio_probe_timeout: probe_timeout,
        ..BridgeConfig::default()
    };
    let handle = BridgeServer::start_with_probes(cfg, None, probe)
        .await
        .expect("khởi động bridge");
    (state_dir, handle)
}

async fn wait_local_ws_connected(handle: &BridgeHandle) {
    let addr = handle.local_addr();
    let uri = format!("ws://127.0.0.1:{}{WS_PATH}", addr.port());
    let host = format!("127.0.0.1:{}", addr.port());
    let req = Request::builder()
        .uri(uri)
        .header("Host", host)
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .header("Sec-WebSocket-Key", generate_key())
        .header("Sec-WebSocket-Version", "13")
        .header(
            "Authorization",
            format!("Bearer {}", handle.session_token()),
        )
        .body(())
        .expect("ws req");
    let stream = TcpStream::connect(addr).await.expect("connect ws");
    let (mut ws, _) = client_async_with_config(req, stream, None)
        .await
        .expect("ws handshake");

    timeout(Duration::from_secs(5), async {
        while let Some(msg) = ws.next().await {
            if let Ok(Message::Text(txt)) = msg
                && let Ok(BridgeControlEvent::Status { connection, .. }) =
                    serde_json::from_str::<BridgeControlEvent>(&txt)
                && connection == ConnectionState::Connected
            {
                return;
            }
        }
        panic!("WS đóng trước khi chuyển sang Connected");
    })
    .await
    .expect("timeout chờ trạng thái Connected");
}

#[tokio::test]
async fn hello_advertises_hardware_aec_when_sink_and_source_match_xvf3800_auto() {
    let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
    let probe = Arc::new(MockAudioNodesProbe::new(Some(XVF_SINK), Some(XVF_SOURCE)));
    let (_dir, bridge) = start_paired_bridge(
        &server,
        HardwareAecMode::Auto,
        probe,
        Duration::from_secs(1),
    )
    .await;

    let hello = server.recv_hello().await;
    assert_eq!(hello.protocol_major, PROTOCOL_VERSION_MAJOR);
    assert_eq!(hello.protocol_minor, PROTOCOL_VERSION_MINOR);
    assert!(
        hello
            .capabilities
            .iter()
            .any(|c| c == CAPABILITY_HARDWARE_AEC),
        "HELLO phải mang capability hardware_aec khi sink+source là XVF3800: {:?}",
        hello.capabilities
    );

    wait_local_ws_connected(&bridge).await;
    bridge.shutdown().await;
    server.shutdown();
}

#[tokio::test]
async fn hello_omits_hardware_aec_on_hdmi_or_off_mode_or_probe_timeout() {
    // 1) Sink HDMI trong chế độ Auto -> không quảng bá
    {
        let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
        let probe = Arc::new(MockAudioNodesProbe::new(Some(HDMI_SINK), Some(XVF_SOURCE)));
        let (_dir, bridge) = start_paired_bridge(
            &server,
            HardwareAecMode::Auto,
            probe,
            Duration::from_secs(1),
        )
        .await;
        let hello = server.recv_hello().await;
        assert!(
            !hello
                .capabilities
                .iter()
                .any(|c| c == CAPABILITY_HARDWARE_AEC),
            "sink HDMI không được quảng bá hardware_aec: {:?}",
            hello.capabilities
        );
        bridge.shutdown().await;
        server.shutdown();
    }

    // 2) Chế độ Off dù đủ cặp XVF3800 -> không quảng bá
    {
        let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
        let probe = Arc::new(MockAudioNodesProbe::new(Some(XVF_SINK), Some(XVF_SOURCE)));
        let (_dir, bridge) =
            start_paired_bridge(&server, HardwareAecMode::Off, probe, Duration::from_secs(1)).await;
        let hello = server.recv_hello().await;
        assert!(
            !hello
                .capabilities
                .iter()
                .any(|c| c == CAPABILITY_HARDWARE_AEC),
            "hardware_aec=off không được quảng bá hardware_aec: {:?}",
            hello.capabilities
        );
        bridge.shutdown().await;
        server.shutdown();
    }

    // 3) Dò bị treo quá timeout -> fail-closed về false và vẫn bắt tay HELLO kịp thời
    {
        let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
        let probe = Arc::new(MockAudioNodesProbe::with_delay(
            Some(XVF_SINK),
            Some(XVF_SOURCE),
            Duration::from_millis(400),
        ));
        let (_dir, bridge) = start_paired_bridge(
            &server,
            HardwareAecMode::Auto,
            probe,
            Duration::from_millis(50),
        )
        .await;
        let hello = server.recv_hello().await;
        assert!(
            !hello
                .capabilities
                .iter()
                .any(|c| c == CAPABILITY_HARDWARE_AEC),
            "dò quá hạn phải fail-closed không quảng bá hardware_aec: {:?}",
            hello.capabilities
        );
        bridge.shutdown().await;
        server.shutdown();
    }
}

#[tokio::test]
async fn hello_advertises_hardware_aec_when_mode_is_on_even_without_xvf3800() {
    let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
    let probe = Arc::new(MockAudioNodesProbe::new(Some(HDMI_SINK), None));
    let (_dir, bridge) =
        start_paired_bridge(&server, HardwareAecMode::On, probe, Duration::from_secs(1)).await;

    let hello = server.recv_hello().await;
    assert!(
        hello
            .capabilities
            .iter()
            .any(|c| c == CAPABILITY_HARDWARE_AEC),
        "hardware_aec=on phải quảng bá hardware_aec: {:?}",
        hello.capabilities
    );
    bridge.shutdown().await;
    server.shutdown();
}

#[tokio::test]
async fn reconnect_reprobes_audio_and_drops_hardware_aec_when_sink_switches_to_hdmi() {
    let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
    let probe = Arc::new(MockAudioNodesProbe::new(Some(XVF_SINK), Some(XVF_SOURCE)));
    let (_dir, bridge) = start_paired_bridge(
        &server,
        HardwareAecMode::Auto,
        Arc::clone(&probe),
        Duration::from_secs(1),
    )
    .await;

    // Lần 1: XVF3800 -> có hardware_aec
    let hello_1 = server.recv_hello().await;
    assert!(
        hello_1
            .capabilities
            .iter()
            .any(|c| c == CAPABILITY_HARDWARE_AEC),
        "HELLO lần 1 phải có hardware_aec: {:?}",
        hello_1.capabilities
    );

    // Đổi sink sang HDMI trước khi phiên 1 rớt
    probe.set_nodes(Some(HDMI_SINK), Some(XVF_SOURCE));
    server.drop_active_session().await;

    // Lần 2 (sau nối lại): không cache từ lúc khởi động -> không còn hardware_aec
    let hello_2 = server.recv_hello().await;
    assert!(
        !hello_2
            .capabilities
            .iter()
            .any(|c| c == CAPABILITY_HARDWARE_AEC),
        "HELLO lần 2 sau khi đổi sink sang HDMI không được giữ hardware_aec: {:?}",
        hello_2.capabilities
    );

    bridge.shutdown().await;
    server.shutdown();
}

#[tokio::test]
async fn backward_compat_old_core_ignoring_hardware_aec_completes_handshake() {
    // Lõi đời cũ chỉ phản hồi capability cơ bản (không biết hardware_aec hay mic_status_v1)
    let mut server = HelloSpyServer::start(vec!["mic_in".into()]).await;
    let probe = Arc::new(MockAudioNodesProbe::new(Some(XVF_SINK), Some(XVF_SOURCE)));
    let (_dir, bridge) = start_paired_bridge(
        &server,
        HardwareAecMode::Auto,
        probe,
        Duration::from_secs(1),
    )
    .await;

    let hello = server.recv_hello().await;
    assert!(
        hello
            .capabilities
            .iter()
            .any(|c| c == CAPABILITY_HARDWARE_AEC)
    );
    // Cầu nối vẫn kết nối bình thường với lõi đời cũ
    wait_local_ws_connected(&bridge).await;

    bridge.shutdown().await;
    server.shutdown();
}
