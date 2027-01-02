#![forbid(unsafe_code)]
//! Kiểm thử tích hợp và bảo mật cho tính năng tự tìm lại máy chủ LIVA trên LAN (K195).
//!
//! Xác minh:
//! 1. Ứng viên sai vân tay chứng chỉ bị từ chối và **không bao giờ nhận byte `HELLO`/`auth_token` nào**.
//! 2. Ứng viên khớp vân tay chỉ hoàn tất bắt tay TLS 1.3 + ALPN rồi nhận EOF `close_notify` sạch
//!    (0 byte ứng dụng — tương ứng nhánh `Ok(Ok(None))` không hiệu ứng phụ ở `liva-native-core`).
//! 3. Bộ lọc LAN chặn tuyệt đối loopback/link-local/public khi `allow_loopback_for_test = false`.
//! 4. Tách hai nhánh theo kế hoạch: `Tier1Only` (`ECONNREFUSED`) không chạm `tier2_subnet`,
//!    còn `Tier1ThenFullSubnet` (`timeout`/`EHOSTUNREACH` hoặc từ chối >= 30 phút) quét sang `tier2_subnet`.
//! 5. Toàn luồng `BridgeServer`: sau N lỗi nối liên tiếp, tự tìm thấy máy chủ mới, ghi nguyên tử
//!    `paired_server.json` (giữ `pinned_host` & quyền 0600), tự nối lại `Connected` không cần mã mới,
//!    và `--health` hiện cả `liva_pinned_endpoint` lẫn `liva_endpoint` không lộ bí mật.
//! 6. Khi máy chủ từ chối `ErrUnauthorized` (thu hồi token), cầu nối về `Unpaired` và KHÔNG dò LAN.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::BytesMut;
use liva_body_link::{
    BodyLinkMessage, ClientCertPolicy, Hello, HelloAck, IdentityRole, PROTOCOL_VERSION_MAJOR,
    PROTOCOL_VERSION_MINOR, SelfSignedIdentity, build_server_config, decode_envelope,
    encode_envelope,
};
use liva_body_sim::{SimConfig, SimServer};
use liva_cup_bridge::{
    BridgeConfig, BridgeServer, BridgeStore, DiscoveryCandidates, DiscoveryConfig, DiscoveryPlan,
    HealthConfig, LanCandidateProvider, MockAudioProbe, PairedServerRecord, PairingHealth,
    ProbeTarget, discover_pinned_server, format_health_report, probe_candidate_tls,
    run_health_check_with_audio,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_rustls::TlsAcceptor;
use zeroize::Zeroizing;

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

struct SpyTlsServer {
    addr: SocketAddr,
    identity: SelfSignedIdentity,
    tcp_accepts: Arc<AtomicUsize>,
    tls_handshakes_ok: Arc<AtomicUsize>,
    app_bytes_received: Arc<AtomicUsize>,
    clean_eof_count: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl SpyTlsServer {
    async fn start(label: &str) -> Self {
        let identity = SelfSignedIdentity::generate(label, IdentityRole::Server).expect("gen id");
        let tls_cfg = build_server_config(&identity, ClientCertPolicy::AnySelfSignedWithKeyProof)
            .expect("server tls cfg");
        let acceptor = TlsAcceptor::from(tls_cfg);
        let listener = TcpListener::bind(loopback_ephemeral())
            .await
            .expect("bind spy tls");
        let addr = listener.local_addr().expect("addr");

        let tcp_accepts = Arc::new(AtomicUsize::new(0));
        let tls_handshakes_ok = Arc::new(AtomicUsize::new(0));
        let app_bytes_received = Arc::new(AtomicUsize::new(0));
        let clean_eof_count = Arc::new(AtomicUsize::new(0));

        let c_tcp = Arc::clone(&tcp_accepts);
        let c_tls = Arc::clone(&tls_handshakes_ok);
        let c_bytes = Arc::clone(&app_bytes_received);
        let c_eof = Arc::clone(&clean_eof_count);

        let task = tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                c_tcp.fetch_add(1, Ordering::SeqCst);
                let acc = acceptor.clone();
                let c_tls = Arc::clone(&c_tls);
                let c_bytes = Arc::clone(&c_bytes);
                let c_eof = Arc::clone(&c_eof);
                tokio::spawn(async move {
                    if let Ok(mut tls) = acc.accept(tcp).await {
                        c_tls.fetch_add(1, Ordering::SeqCst);
                        let mut buf = [0u8; 4096];
                        match tls.read(&mut buf).await {
                            Ok(0) => {
                                c_eof.fetch_add(1, Ordering::SeqCst);
                            }
                            Ok(n) => {
                                c_bytes.fetch_add(n, Ordering::SeqCst);
                            }
                            Err(_) => {}
                        }
                    }
                });
            }
        });

        Self {
            addr,
            identity,
            tcp_accepts,
            tls_handshakes_ok,
            app_bytes_received,
            clean_eof_count,
            task,
        }
    }

    fn target(&self) -> ProbeTarget {
        ProbeTarget {
            host: self.addr.ip(),
            port: self.addr.port(),
        }
    }
}

impl Drop for SpyTlsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct MockCandidateProvider {
    candidates: DiscoveryCandidates,
    calls: Arc<AtomicUsize>,
}

impl LanCandidateProvider for MockCandidateProvider {
    fn collect_candidates(
        &self,
        _active_host: &str,
        _pinned_host: &str,
        _port: u16,
    ) -> DiscoveryCandidates {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.candidates.clone()
    }
}

#[tokio::test]
async fn wrong_fingerprint_rejected_zero_app_bytes_and_right_server_gets_clean_eof() {
    let client_id =
        SelfSignedIdentity::generate("cup-k195-client", IdentityRole::Client).expect("client id");
    let wrong_srv = SpyTlsServer::start("impostor-liva").await;
    let right_srv = SpyTlsServer::start("real-liva").await;

    let rec = PairedServerRecord {
        host: "192.168.1.250".to_string(),
        pinned_host: "192.168.1.49".to_string(),
        port: right_srv.addr.port(),
        server_fp: right_srv.identity.fingerprint(),
        server_fp_hex: right_srv.identity.fingerprint_hex(),
        device_id: "cup-k195-t1".to_string(),
        auth_token: Zeroizing::new("NEVER_LEAK_AUTH_TOKEN_K195_123456".to_string()),
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let provider = MockCandidateProvider {
        candidates: DiscoveryCandidates {
            tier1: vec![wrong_srv.target(), right_srv.target()],
            tier2_subnet: Vec::new(),
            allow_loopback_for_test: true,
        },
        calls: Arc::clone(&calls),
    };

    let cfg = DiscoveryConfig {
        max_concurrent_probes: 1, // Chạy tuần tự để chắc chắn thử máy giả trước máy thật
        tcp_probe_timeout: Duration::from_millis(500),
        tls_probe_timeout: Duration::from_millis(1_500),
        ..DiscoveryConfig::default()
    };
    let (_tx, mut rx) = watch::channel(false);

    let outcome = discover_pinned_server(
        &rec,
        &client_id,
        &cfg,
        DiscoveryPlan::Tier1Only,
        &provider,
        &mut rx,
    )
    .await;

    // Chờ task đọc của spy xử lý close_notify
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(
        outcome.found,
        Some(right_srv.target()),
        "phải chọn đúng máy chủ khớp vân tay ghim"
    );
    assert!(!outcome.ran_full_subnet_scan);
    assert_eq!(
        wrong_srv.tcp_accepts.load(Ordering::SeqCst),
        1,
        "phải đã thử máy giả để xác nhận cơ chế từ chối hoạt động"
    );
    assert_eq!(
        wrong_srv.app_bytes_received.load(Ordering::SeqCst),
        0,
        "VI PHẠM BẢO MẬT: không được gửi bất kỳ byte ứng dụng/HELLO/token nào tới máy sai vân tay"
    );
    assert_eq!(
        right_srv.tls_handshakes_ok.load(Ordering::SeqCst),
        1,
        "máy chủ khớp vân tay phải hoàn tất bắt tay TLS 1.3"
    );
    assert_eq!(
        right_srv.app_bytes_received.load(Ordering::SeqCst),
        0,
        "bước dò tuyệt đối không gửi HELLO/token kể cả tới máy khớp vân tay"
    );
    assert_eq!(
        right_srv.clean_eof_count.load(Ordering::SeqCst),
        1,
        "client dò phải gửi close_notify sạch để server thoát ở nhánh Ok(Ok(None))"
    );
}

#[tokio::test]
async fn production_mode_blocks_loopback_public_and_link_local_before_opening_tcp() {
    let client_id =
        SelfSignedIdentity::generate("cup-k195-ssrf", IdentityRole::Client).expect("client id");
    let right_srv = SpyTlsServer::start("loopback-liva").await;

    let client_cfg = liva_body_link::build_client_config(
        &client_id,
        liva_body_link::ServerCertPolicy::Pinned(right_srv.identity.fingerprint()),
    )
    .expect("client tls cfg");
    let connector = tokio_rustls::TlsConnector::from(client_cfg);

    // Ở chế độ production (`allow_loopback_for_test = false`), loopback PHẢI bị chặn ngay trước TCP
    let ok = probe_candidate_tls(
        right_srv.target(),
        &connector,
        Duration::from_millis(300),
        Duration::from_millis(500),
        false,
    )
    .await;
    assert!(!ok, "production phải chặn dò loopback 127.0.0.1");
    assert_eq!(
        right_srv.tcp_accepts.load(Ordering::SeqCst),
        0,
        "không được phép mở socket TCP khi địa chỉ bị bộ lọc từ chối"
    );

    // Tương tự với IP công cộng & link-local: trả false tức thì không mở TCP
    for forbidden in [
        IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(224, 0, 0, 251)),
        IpAddr::V4(Ipv4Addr::UNSPECIFIED),
    ] {
        assert!(
            !probe_candidate_tls(
                ProbeTarget {
                    host: forbidden,
                    port: 9443,
                },
                &connector,
                Duration::from_millis(100),
                Duration::from_millis(100),
                false,
            )
            .await
        );
    }
}

#[tokio::test]
async fn tier1_only_plan_never_scans_tier2_while_full_subnet_plan_finds_server_in_tier2() {
    let client_id =
        SelfSignedIdentity::generate("cup-k195-tiers", IdentityRole::Client).expect("client id");
    let closed_port = {
        let l = TcpListener::bind(loopback_ephemeral()).await.unwrap();
        l.local_addr().unwrap().port()
    };
    let tier2_srv = SpyTlsServer::start("tier2-liva").await;

    let rec = PairedServerRecord {
        host: "192.168.1.250".to_string(),
        pinned_host: "192.168.1.49".to_string(),
        port: tier2_srv.addr.port(),
        server_fp: tier2_srv.identity.fingerprint(),
        server_fp_hex: tier2_srv.identity.fingerprint_hex(),
        device_id: "cup-k195-tiers".to_string(),
        auth_token: Zeroizing::new("tok-tiers-123456".to_string()),
    };

    let provider = MockCandidateProvider {
        candidates: DiscoveryCandidates {
            tier1: vec![ProbeTarget {
                host: IpAddr::V4(Ipv4Addr::LOCALHOST),
                port: closed_port,
            }],
            tier2_subnet: vec![tier2_srv.target()],
            allow_loopback_for_test: true,
        },
        calls: Arc::new(AtomicUsize::new(0)),
    };

    let cfg = DiscoveryConfig::default();
    let (_tx, mut rx) = watch::channel(false);

    // Nhánh 1 (ECONNREFUSED -> Tier1Only): tuyệt đối KHÔNG đụng tier2_subnet
    let out_t1 = discover_pinned_server(
        &rec,
        &client_id,
        &cfg,
        DiscoveryPlan::Tier1Only,
        &provider,
        &mut rx,
    )
    .await;
    assert_eq!(out_t1.found, None);
    assert!(!out_t1.ran_full_subnet_scan);
    assert_eq!(out_t1.probed_tier2, 0);
    assert_eq!(tier2_srv.tcp_accepts.load(Ordering::SeqCst), 0);

    // Nhánh 2 (Timeout/Unreachable -> Tier1ThenFullSubnet): quét sang tier2 và tìm thấy máy chủ
    let out_full = discover_pinned_server(
        &rec,
        &client_id,
        &cfg,
        DiscoveryPlan::Tier1ThenFullSubnet,
        &provider,
        &mut rx,
    )
    .await;
    assert_eq!(out_full.found, Some(tier2_srv.target()));
    assert!(out_full.ran_full_subnet_scan);
    assert_eq!(out_full.probed_tier2, 1);
}

#[tokio::test]
async fn bridge_rediscovers_relocated_server_updates_paired_json_and_health_reports_both() {
    let state_dir = tempfile::tempdir().expect("tempdir");
    let store = BridgeStore::new(state_dir.path().to_path_buf());
    let cup_id = store
        .load_or_generate_identity("cup-k195-e2e")
        .expect("gen cup id");
    let device_id = format!("cup-{}", &cup_id.fingerprint_hex()[..12]);

    // 1. Máy chủ giả sai vân tay (phải nhận 0 byte ứng dụng)
    let impostor = SpyTlsServer::start("impostor-e2e").await;

    // 2. Máy chủ thật nhận 1 kết nối dò TLS EOF sạch (0 byte) rồi nhận phiên HELLO thật
    let sim_id = SelfSignedIdentity::generate("liva-sim-k195", IdentityRole::Server)
        .expect("gen sim server id");
    let sim_tls = build_server_config(&sim_id, ClientCertPolicy::AnySelfSignedWithKeyProof)
        .expect("build tls server cfg");
    let sim_acceptor = TlsAcceptor::from(sim_tls);
    let sim_listener = TcpListener::bind(loopback_ephemeral())
        .await
        .expect("bind relocated server");
    let sim_addr = sim_listener.local_addr().expect("sim addr");
    let probe_clean_eofs = Arc::new(AtomicUsize::new(0));
    let c_probe_eofs = Arc::clone(&probe_clean_eofs);
    let (hello_tx, mut hello_rx) = mpsc::channel::<Hello>(4);
    let sim_task = tokio::spawn(async move {
        while let Ok((tcp, _)) = sim_listener.accept().await {
            let Ok(tls) = sim_acceptor.accept(tcp).await else {
                continue;
            };
            let (mut rd, mut wr) = tokio::io::split(tls);
            let mut buf = BytesMut::with_capacity(4096);
            let mut got_hello = false;
            loop {
                match rd.read_buf(&mut buf).await {
                    Ok(0) => {
                        if buf.is_empty() && !got_hello {
                            c_probe_eofs.fetch_add(1, Ordering::SeqCst);
                        }
                        break;
                    }
                    Ok(_) => {
                        if let Ok(Some(env)) = decode_envelope(&mut buf)
                            && let BodyLinkMessage::Hello(hello) = env.message
                        {
                            let _ = hello_tx.send(hello).await;
                            let ack = BodyLinkMessage::HelloAck(HelloAck {
                                protocol_major: PROTOCOL_VERSION_MAJOR,
                                protocol_minor: PROTOCOL_VERSION_MINOR,
                                server_id: "relocated-liva-k195".to_string(),
                                heartbeat_interval_ms: 10_000,
                                max_payload_bytes: 262_144,
                                capabilities: vec!["presence_v1".to_string()],
                            });
                            let raw = encode_envelope(1, &ack).expect("encode ack");
                            let _ = wr.write_all(&raw).await;
                            let _ = wr.flush().await;
                            got_hello = true;
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if got_hello {
                let mut scratch = [0u8; 64];
                let _ = rd.read(&mut scratch).await;
            }
        }
    });
    let auth_token = "K195_E2E_AUTH_TOKEN_SECRET_XYZ_999";

    // 3. Cổng đóng mô phỏng địa chỉ cũ không còn nối được (ECONNREFUSED)
    let dead_port = {
        let l = TcpListener::bind(loopback_ephemeral()).await.unwrap();
        l.local_addr().unwrap().port()
    };

    store
        .save_paired_server(&PairedServerRecord {
            host: "127.0.0.1".to_string(),
            pinned_host: "192.168.1.49".to_string(),
            port: dead_port,
            server_fp: sim_id.fingerprint(),
            server_fp_hex: sim_id.fingerprint_hex(),
            device_id: device_id.clone(),
            auth_token: Zeroizing::new(auth_token.to_string()),
        })
        .expect("seed paired_server.json");

    let provider_calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(MockCandidateProvider {
        candidates: DiscoveryCandidates {
            tier1: vec![
                impostor.target(),
                ProbeTarget {
                    host: sim_addr.ip(),
                    port: sim_addr.port(),
                },
            ],
            tier2_subnet: Vec::new(),
            allow_loopback_for_test: true,
        },
        calls: Arc::clone(&provider_calls),
    });

    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.path().to_path_buf(),
        device_name: "cup-k195-e2e".to_string(),
        initial_backoff: Duration::from_millis(250),
        max_backoff: Duration::from_millis(300),
        discovery: DiscoveryConfig {
            enabled: true,
            trigger_failures: 3,
            max_concurrent_probes: 1,
            tcp_probe_timeout: Duration::from_millis(500),
            tls_probe_timeout: Duration::from_millis(1_500),
            initial_cooldown: Duration::from_millis(200),
            max_cooldown: Duration::from_millis(400),
            full_subnet_scan_min_interval: Duration::from_secs(1800),
            refused_escalation_duration: Duration::from_secs(1800),
        },
        ..BridgeConfig::default()
    };

    let handle = BridgeServer::start_with_all_providers(
        cfg,
        None,
        Arc::new(MockAudioProbe {
            device: "mock-audio".to_string(),
        }),
        provider,
    )
    .await
    .expect("start bridge");

    // Chờ cầu nối fail 3 lần rồi tự dò tìm thấy SimServer và cập nhật paired_server.json
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    let mut updated = None;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(rec)) = store.load_paired_server()
            && rec.port == sim_addr.port()
        {
            updated = Some(rec);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let updated =
        updated.expect("cầu nối phải tự tìm thấy máy chủ mới và cập nhật paired_server.json");
    assert_eq!(updated.host, "127.0.0.1");
    assert_eq!(
        updated.pinned_host, "192.168.1.49",
        "phải giữ nguyên pinned_host gốc lúc ghép đôi"
    );
    assert_eq!(updated.port, sim_addr.port());
    assert_eq!(updated.auth_token.as_str(), auth_token);
    assert_eq!(
        provider_calls.load(Ordering::SeqCst),
        1,
        "chỉ cần dò đúng 1 lần sau khi đạt ngưỡng N=3 lỗi"
    );
    assert_eq!(
        impostor.app_bytes_received.load(Ordering::SeqCst),
        0,
        "máy giả không bao giờ được nhận auth_token hay khung HELLO"
    );

    // Xác nhận cầu nối đã tự nối lại thành công (gửi HELLO tới máy chủ mới không cần mã SPAKE2)
    let received_hello = tokio::time::timeout(Duration::from_secs(5), hello_rx.recv())
        .await
        .expect("timeout chờ HELLO tới máy chủ mới")
        .expect("kênh HELLO đóng sớm");
    assert_eq!(received_hello.device_id, device_id);
    assert_eq!(received_hello.auth_token, auth_token);
    assert_eq!(
        probe_clean_eofs.load(Ordering::SeqCst),
        1,
        "bước dò trước đó phải đóng TLS sạch (0 byte ứng dụng)"
    );

    // Kiểm tra --health báo cả địa chỉ ghim lẫn địa chỉ đang dùng và không lộ bí mật
    let health_cfg = HealthConfig {
        state_dir: state_dir.path().to_path_buf(),
        wled: None,
        connect_timeout: Duration::from_millis(500),
        web_dir: None,
    };
    let report = run_health_check_with_audio(
        &health_cfg,
        &MockAudioProbe {
            device: "mock-audio".to_string(),
        },
    )
    .await;
    assert_eq!(
        report.pairing,
        PairingHealth::Paired {
            host: "127.0.0.1".to_string(),
            pinned_host: "192.168.1.49".to_string(),
            port: sim_addr.port(),
            device_id: device_id.clone(),
        }
    );
    let text = format_health_report(&report);
    assert!(
        text.contains(&format!(
            "liva_pinned_endpoint : 192.168.1.49:{}",
            sim_addr.port()
        )),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "liva_endpoint        : 127.0.0.1:{}",
            sim_addr.port()
        )),
        "{text}"
    );
    assert!(
        !text.contains(auth_token),
        "không được lộ auth_token: {text}"
    );
    assert!(
        !text.contains(&sim_id.fingerprint_hex()),
        "không được lộ server_fp_hex: {text}"
    );

    handle.shutdown().await;
    sim_task.abort();
}

#[tokio::test]
async fn unpaired_by_server_never_triggers_lan_discovery() {
    let state_dir = tempfile::tempdir().expect("tempdir");
    let store = BridgeStore::new(state_dir.path().to_path_buf());
    let _cup_id = store
        .load_or_generate_identity("cup-k195-unpair")
        .expect("gen cup id");

    // SimServer không chứa device này -> trả ErrUnauthorized khi nhận HELLO
    let sim_id =
        SelfSignedIdentity::generate("liva-sim-revoked", IdentityRole::Server).expect("gen sim id");
    let sim = SimServer::bind_tls(loopback_ephemeral(), sim_id.clone(), SimConfig::default())
        .await
        .expect("start sim");

    store
        .save_paired_server(&PairedServerRecord {
            host: "127.0.0.1".to_string(),
            pinned_host: "127.0.0.1".to_string(),
            port: sim.local_addr().port(),
            server_fp: sim_id.fingerprint(),
            server_fp_hex: sim_id.fingerprint_hex(),
            device_id: "cup-revoked-k195".to_string(),
            auth_token: Zeroizing::new("revoked-token-k195".to_string()),
        })
        .expect("seed paired");

    let provider_calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(MockCandidateProvider {
        candidates: DiscoveryCandidates {
            tier1: vec![ProbeTarget {
                host: sim.local_addr().ip(),
                port: sim.local_addr().port(),
            }],
            tier2_subnet: Vec::new(),
            allow_loopback_for_test: true,
        },
        calls: Arc::clone(&provider_calls),
    });

    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: state_dir.path().to_path_buf(),
        device_name: "cup-k195-unpair".to_string(),
        initial_backoff: Duration::from_millis(250),
        max_backoff: Duration::from_millis(300),
        discovery: DiscoveryConfig {
            enabled: true,
            trigger_failures: 1,
            ..DiscoveryConfig::default()
        },
        ..BridgeConfig::default()
    };

    let handle = BridgeServer::start_with_all_providers(
        cfg,
        None,
        Arc::new(MockAudioProbe {
            device: "mock-audio".to_string(),
        }),
        provider,
    )
    .await
    .expect("start bridge");

    // Chờ cầu nối xoá paired_server.json sau khi bị ErrUnauthorized
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if store.load_paired_server().unwrap().is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    assert!(
        store.load_paired_server().unwrap().is_none(),
        "phải xoá paired_server.json khi bị thu hồi token"
    );
    assert_eq!(
        provider_calls.load(Ordering::SeqCst),
        0,
        "tuyệt đối không kích hoạt dò LAN khi bị UnpairedByServer"
    );

    handle.shutdown().await;
    sim.shutdown();
}

/// C3: khi `shutdown_rx.changed()` thức dậy nhưng giá trị vẫn là `false`,
/// `discover_pinned_server` tuyệt đối không được bỏ sót ứng viên đang xét.
#[tokio::test]
async fn c3_non_shutdown_watch_update_does_not_drop_next_candidate() {
    let client_id =
        SelfSignedIdentity::generate("cup-c3-watch", IdentityRole::Client).expect("client id");
    let sim_id = SelfSignedIdentity::generate("liva-c3-watch", IdentityRole::Server).unwrap();
    let sim_fp = sim_id.fingerprint();
    let sim_fp_hex = sim_id.fingerprint_hex();
    let sim = SimServer::bind_tls(loopback_ephemeral(), sim_id, SimConfig::default())
        .await
        .expect("bind SimServer");

    // Ứng viên 1: nhận TCP nhưng im lặng để giữ permit duy nhất trong lúc gửi `shutdown_tx.send(false)`.
    let stall_listener = TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let stall_addr = stall_listener.local_addr().unwrap();
    let stall_entered = Arc::new(tokio::sync::Notify::new());
    let stall_entered_srv = Arc::clone(&stall_entered);
    let _stall_task = tokio::spawn(async move {
        if let Ok((_sock, _)) = stall_listener.accept().await {
            stall_entered_srv.notify_one();
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });

    let rec = PairedServerRecord {
        host: "127.0.0.1".to_string(),
        pinned_host: "127.0.0.1".to_string(),
        port: sim.local_addr().port(),
        server_fp: sim_fp,
        server_fp_hex: sim_fp_hex,
        device_id: "cup-c3-watch".to_string(),
        auth_token: Zeroizing::new("tok".to_string()),
    };

    let target1 = ProbeTarget {
        host: stall_addr.ip(),
        port: stall_addr.port(),
    };
    let target2 = ProbeTarget {
        host: sim.local_addr().ip(),
        port: sim.local_addr().port(),
    };
    let provider = MockCandidateProvider {
        candidates: DiscoveryCandidates {
            tier1: vec![target1, target2],
            tier2_subnet: Vec::new(),
            allow_loopback_for_test: true,
        },
        calls: Arc::new(AtomicUsize::new(0)),
    };
    let cfg = DiscoveryConfig {
        max_concurrent_probes: 1,
        tcp_probe_timeout: Duration::from_millis(500),
        tls_probe_timeout: Duration::from_millis(500),
        ..DiscoveryConfig::default()
    };

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let notifier = tokio::spawn(async move {
        stall_entered.notified().await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = shutdown_tx.send(false);
        // Giữ Sender sống tới khi xong để không kích hoạt nhánh Err trên bản cũ.
        tokio::time::sleep(Duration::from_secs(2)).await;
    });

    let outcome = discover_pinned_server(
        &rec,
        &client_id,
        &cfg,
        DiscoveryPlan::Tier1Only,
        &provider,
        &mut shutdown_rx,
    )
    .await;

    notifier.abort();
    assert_eq!(
        outcome.found,
        Some(target2),
        "cập nhật shutdown_rx=false không được làm rơi ứng viên target2"
    );
    sim.shutdown();
}
