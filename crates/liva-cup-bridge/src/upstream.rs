//! Quản lý kết nối TLS 1.3 mTLS ghim vân tay, ghép đôi SPAKE2 và tự nối lại backoff tới LIVA.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::{Bytes, BytesMut};
use liva_body_link::{
    ALPN_PROTOCOL, BodyLinkMessage, CAPABILITY_EMOTION, CAPABILITY_MIC_STATUS, CertFingerprint,
    ClientPairingSession, DEFAULT_HEARTBEAT_INTERVAL_MS, ErrorCode, FrameType, HEADER_BYTES,
    HeartbeatPacket, Hello, MAX_PAYLOAD_BYTES, MicStatusPayload, PROTOCOL_VERSION_MAJOR,
    PROTOCOL_VERSION_MINOR, RawFrame, SelfSignedIdentity, ServerCertPolicy, StatePayload,
    body_link_server_name, build_client_config, decode_envelope, encode_envelope,
    extract_peer_fingerprint, fingerprint_to_hex, parse_fingerprint_hex,
};
use rand::Rng;
use rand::rngs::OsRng;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinSet;
use tokio_rustls::TlsConnector;
use tracing::{debug, info, warn};
use zeroize::{Zeroize, Zeroizing};

use crate::discovery::{
    DialFailureKind, DiscoveryConfig, DiscoveryPlan, DiscoveryScheduler, LanCandidateProvider,
    classify_tcp_connect_error, discover_pinned_server,
};
use crate::error::BridgeError;
use crate::health::{
    AudioProbe, CAPABILITY_HARDWARE_AEC, HardwareAecMode, decide_hardware_aec, is_xvf3800_pair,
};
use crate::mcp::{CUP_MCP_CAPABILITY, CupMcpServer};
use crate::mute::{MicMuteState, should_block_relay_frame};
use crate::protocol::{
    BridgeControlEvent, ConnectionState, is_allowed_liva_to_web, validate_relay_frame,
};
use crate::store::{BridgeStore, PairedServerRecord};

const CONNECT_AND_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const PAIR_STEP_TIMEOUT: Duration = Duration::from_secs(10);
/// Trần thời gian cho một lần ghi+flush TLS lên LIVA (cùng cỡ `session_write_timeout` 2 s phía máy chủ).
/// Kết nối nửa mở (Wi-Fi rớt im lặng) sẽ làm đầy bộ đệm gửi; thiếu trần này vòng phiên bị treo tới khi
/// kernel bỏ cuộc retransmit (~13-15 phút), không phát hiện heartbeat, không nhận được lệnh hay shutdown.
const UPSTREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
/// Trần cho `shutdown()` TLS khi đóng phiên; lỗi/timeout đều bị bỏ qua (đang rời phiên).
const UPSTREAM_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(500);
const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(DEFAULT_HEARTBEAT_INTERVAL_MS);
const HEARTBEAT_MISS_TIMEOUT: Duration = Duration::from_millis(DEFAULT_HEARTBEAT_INTERVAL_MS * 3);

/// Mức sàn tối thiểu cho backoff nối lại ở tầng thư viện (ngăn vòng lặp 0 ms khi caller đặt thấp).
pub const MIN_BACKOFF_FLOOR: Duration = Duration::from_millis(250);

/// Lệnh nội bộ từ máy chủ WebSocket cục bộ gửi tới trình quản lý chiều ra LIVA.
#[derive(Clone)]
pub enum UpstreamCommand {
    RelayFromWeb(Bytes),
    PairBegin,
    PairSubmit {
        host: String,
        port: u16,
        code: Zeroizing<String>,
        server_fp: Option<String>,
    },
    PairCancel,
    Unpair,
    Reconnect,
    /// Trang cốc vừa khai một capability mà `HELLO` của phiên đang chạy chưa có: nối lại để khai.
    PageCapabilities,
}

/// Gói tin đẩy từ chiều LIVA xuống mọi client WebSocket cục bộ.
#[derive(Debug, Clone)]
pub enum DownstreamPacket {
    Frame(Bytes),
    Control(BridgeControlEvent),
}

/// Tham số vận hành trình quản lý chiều ra LIVA.
#[derive(Debug, Clone)]
pub struct UpstreamConfig {
    pub device_name: String,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    pub hardware_aec_mode: HardwareAecMode,
    pub audio_probe_timeout: Duration,
    pub discovery: DiscoveryConfig,
    /// Bật khi một trang cốc đã khai `emotion_v1` qua WebSocket cục bộ; không tự tắt.
    pub page_emotion: Arc<AtomicBool>,
}

/// Chạy vòng điều phối chính của kết nối chiều ra LIVA tới khi nhận tín hiệu tắt.
#[allow(clippy::too_many_arguments)]
pub async fn run_upstream_manager(
    cfg: UpstreamConfig,
    store: BridgeStore,
    identity: SelfSignedIdentity,
    mcp_server: Arc<CupMcpServer>,
    mic_mute: Arc<MicMuteState>,
    audio_probe: Arc<dyn AudioProbe>,
    candidate_provider: Arc<dyn LanCandidateProvider>,
    mut cmd_rx: mpsc::Receiver<UpstreamCommand>,
    status_tx: watch::Sender<BridgeControlEvent>,
    downstream_tx: broadcast::Sender<DownstreamPacket>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let device_id = format!("cup-{}", &identity.fingerprint_hex()[..12]);
    let mut paired = match store.load_paired_server() {
        Ok(rec) => rec,
        Err(err) => {
            warn!(error = %err, "không đọc được hồ sơ máy chủ đã ghép, khởi động ở trạng thái chưa ghép");
            emit_control(
                &downstream_tx,
                BridgeControlEvent::Error {
                    code: "STORE_LOAD_FAILED".to_string(),
                    message: err.to_string(),
                    fatal: false,
                },
            );
            None
        }
    };

    let mut attempt: u32 = 0;
    let mut next_backoff = cfg.initial_backoff;
    let mut manual_pair_mode = false;
    let mut in_reconnect_loop = false;
    let mut discovery_scheduler = DiscoveryScheduler::new(cfg.discovery.clone());

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        if manual_pair_mode || paired.is_none() {
            let state = if manual_pair_mode {
                ConnectionState::Pairing
            } else {
                ConnectionState::Unpaired
            };
            publish_status(
                &status_tx,
                &downstream_tx,
                &mic_mute,
                StatusUpdate::disconnected(state, paired.as_ref(), 0, 0),
            );

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                maybe_cmd = cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else {
                        break;
                    };
                    match cmd {
                        UpstreamCommand::PairBegin => {
                            manual_pair_mode = true;
                        }
                        UpstreamCommand::PairCancel => {
                            manual_pair_mode = false;
                        }
                        // Lượt `HELLO` tới sẽ đọc cờ của trang.
                        UpstreamCommand::PageCapabilities => {}
                        UpstreamCommand::PairSubmit { host, port, code, server_fp } => {
                            manual_pair_mode = false;
                            publish_status(
                                &status_tx,
                                &downstream_tx,
                                &mic_mute,
                                StatusUpdate::disconnected(
                                    ConnectionState::Pairing,
                                    paired.as_ref(),
                                    0,
                                    0,
                                ),
                            );
                            match execute_pairing(
                                &identity,
                                &device_id,
                                &cfg.device_name,
                                &host,
                                port,
                                &code,
                                server_fp.as_deref(),
                            ).await {
                                Ok(new_rec) => {
                                    if let Err(err) = store.save_paired_server(&new_rec) {
                                        emit_pairing_err(&downstream_tx, "STORE_SAVE_FAILED", err.to_string());
                                    } else {
                                        let fp_hex = new_rec.server_fp_hex.clone();
                                        let dev_id = new_rec.device_id.clone();
                                        paired = Some(new_rec);
                                        attempt = 0;
                                        next_backoff = cfg.initial_backoff;
                                        in_reconnect_loop = false;
                                        discovery_scheduler.reset();
                                        emit_control(
                                            &downstream_tx,
                                            BridgeControlEvent::PairingResult {
                                                ok: true,
                                                device_id: Some(dev_id),
                                                server_fp: Some(fp_hex),
                                                error_code: None,
                                                message: None,
                                            },
                                        );
                                    }
                                }
                                Err((code_str, msg)) => {
                                    emit_pairing_err(&downstream_tx, code_str, msg);
                                }
                            }
                        }
                        UpstreamCommand::Unpair => {
                            match store.delete_paired_server() {
                                Ok(()) => {
                                    manual_pair_mode = false;
                                    paired = None;
                                    attempt = 0;
                                    next_backoff = cfg.initial_backoff;
                                    in_reconnect_loop = false;
                                    discovery_scheduler.reset();
                                }
                                Err(err) => {
                                    warn!(error = %err, "không xoá được paired_server.json khi unpair; giữ nguyên trạng thái đã ghép đôi");
                                    emit_pairing_err(
                                        &downstream_tx,
                                        "unpair_failed",
                                        format!("không xoá được hồ sơ ghép đôi trên đĩa: {err}"),
                                    );
                                }
                            }
                        }
                        UpstreamCommand::Reconnect => {
                            manual_pair_mode = false;
                            attempt = 0;
                            next_backoff = cfg.initial_backoff;
                            in_reconnect_loop = false;
                            discovery_scheduler.reset();
                        }
                        UpstreamCommand::RelayFromWeb(_) => {
                            emit_control(
                                &downstream_tx,
                                BridgeControlEvent::Error {
                                    code: "NOT_CONNECTED".to_string(),
                                    message: "chưa kết nối tới LIVA".to_string(),
                                    fatal: false,
                                },
                            );
                        }
                    }
                }
            }
            continue;
        }

        let Some(rec) = paired.clone() else {
            continue;
        };

        attempt = attempt.saturating_add(1);
        // Trong vòng thử nối lại sau khi mất kết nối, giữ nguyên `Reconnecting`
        // để `cup.html` không nhấp nháy về `Connecting` (làm tỉnh nhân vật giữa mỗi nhịp backoff).
        let dial_state = if in_reconnect_loop {
            ConnectionState::Reconnecting
        } else {
            ConnectionState::Connecting
        };
        publish_status(
            &status_tx,
            &downstream_tx,
            &mic_mute,
            StatusUpdate::disconnected(dial_state, Some(&rec), attempt, 0),
        );

        let session_outcome = run_pinned_session(
            &rec,
            &identity,
            &cfg.device_name,
            &mcp_server,
            &mic_mute,
            &audio_probe,
            cfg.hardware_aec_mode,
            cfg.audio_probe_timeout,
            &cfg.page_emotion,
            &mut cmd_rx,
            &status_tx,
            &downstream_tx,
            &mut shutdown_rx,
        )
        .await;
        // Phiên đã kết thúc (mọi kết cục): không còn não nào đứng sau preset cuối cùng. Xoá về `idle`
        // để bật lại mic lúc mất kết nối không đưa LED về màu `speaking`/`thinking` cũ (LA18).
        mic_mute.set_brain_led_preset("idle");

        match session_outcome {
            SessionOutcome::Shutdown => break,
            SessionOutcome::ResetProgressReconnect => {
                attempt = 0;
                next_backoff = cfg.initial_backoff;
                in_reconnect_loop = false;
                discovery_scheduler.reset();
            }
            SessionOutcome::ResetAndUnpair => match store.delete_paired_server() {
                Ok(()) => {
                    paired = None;
                    attempt = 0;
                    next_backoff = cfg.initial_backoff;
                    manual_pair_mode = false;
                    in_reconnect_loop = false;
                    discovery_scheduler.reset();
                }
                Err(err) => {
                    warn!(error = %err, "không xoá được paired_server.json khi unpair trong phiên; giữ nguyên trạng thái đã ghép đôi");
                    emit_pairing_err(
                        &downstream_tx,
                        "unpair_failed",
                        format!("không xoá được hồ sơ ghép đôi trên đĩa: {err}"),
                    );
                }
            },
            SessionOutcome::UnpairedByServer { reason } => {
                warn!(reason = %reason, "LIVA từ chối xác thực (token bị thu hồi); chuyển về trạng thái chưa ghép đôi");
                if let Err(err) = store.delete_paired_server() {
                    warn!(error = %err, "không xoá được paired_server.json sau khi PC thu hồi token");
                    emit_pairing_err(
                        &downstream_tx,
                        "unpair_cleanup_failed",
                        format!("PC đã thu hồi ghép đôi nhưng không xoá được tệp cũ: {err}"),
                    );
                }
                paired = None;
                attempt = 0;
                next_backoff = cfg.initial_backoff;
                manual_pair_mode = false;
                in_reconnect_loop = false;
                discovery_scheduler.reset();
            }
            SessionOutcome::EnterPairing => {
                manual_pair_mode = true;
                in_reconnect_loop = false;
                discovery_scheduler.reset();
            }
            SessionOutcome::ImmediatePairSubmit {
                host,
                port,
                code,
                server_fp,
            } => {
                manual_pair_mode = false;
                publish_status(
                    &status_tx,
                    &downstream_tx,
                    &mic_mute,
                    StatusUpdate::disconnected(ConnectionState::Pairing, paired.as_ref(), 0, 0),
                );
                match execute_pairing(
                    &identity,
                    &device_id,
                    &cfg.device_name,
                    &host,
                    port,
                    &code,
                    server_fp.as_deref(),
                )
                .await
                {
                    Ok(new_rec) => {
                        if let Err(err) = store.save_paired_server(&new_rec) {
                            emit_pairing_err(&downstream_tx, "STORE_SAVE_FAILED", err.to_string());
                        } else {
                            let fp_hex = new_rec.server_fp_hex.clone();
                            let dev_id = new_rec.device_id.clone();
                            paired = Some(new_rec);
                            attempt = 0;
                            next_backoff = cfg.initial_backoff;
                            in_reconnect_loop = false;
                            discovery_scheduler.reset();
                            emit_control(
                                &downstream_tx,
                                BridgeControlEvent::PairingResult {
                                    ok: true,
                                    device_id: Some(dev_id),
                                    server_fp: Some(fp_hex),
                                    error_code: None,
                                    message: None,
                                },
                            );
                        }
                    }
                    Err((code_str, msg)) => {
                        emit_pairing_err(&downstream_tx, code_str, msg);
                    }
                }
            }
            SessionOutcome::Disconnected {
                had_handshake,
                fatal,
                failure_kind,
                reason,
            } => {
                in_reconnect_loop = true;
                warn!(attempt, fatal, reason = %reason, "mất kết nối Body Link tới LIVA");
                if had_handshake && !fatal {
                    attempt = 0;
                    next_backoff = cfg.initial_backoff;
                    discovery_scheduler.reset();
                } else if fatal {
                    // Sau lỗi nghiêm trọng từ server, tăng bậc backoff ngay thay vì quay về mức khởi đầu.
                    next_backoff = next_backoff.saturating_mul(2).min(cfg.max_backoff);
                } else if !manual_pair_mode {
                    let plan =
                        discovery_scheduler.record_failure_and_plan(failure_kind, Instant::now());
                    if plan != DiscoveryPlan::Skip {
                        let outcome = discover_pinned_server(
                            &rec,
                            &identity,
                            &cfg.discovery,
                            plan,
                            candidate_provider.as_ref(),
                            &mut shutdown_rx,
                        )
                        .await;
                        if *shutdown_rx.borrow() {
                            break;
                        }
                        discovery_scheduler.record_attempt_finished(
                            outcome.ran_full_subnet_scan,
                            outcome.found.is_some(),
                            Instant::now(),
                        );
                        if let Some(found_target) = outcome.found {
                            let new_ip = found_target.host.to_string();
                            let mut updated_rec = rec.clone();
                            match store.update_active_endpoint_atomic(
                                &mut updated_rec,
                                new_ip.clone(),
                                found_target.port,
                            ) {
                                Ok(()) => {
                                    info!(
                                        ip = %new_ip,
                                        port = updated_rec.port,
                                        "đã tìm lại LIVA ở {new_ip}"
                                    );
                                    paired = Some(updated_rec);
                                    attempt = 0;
                                    next_backoff = cfg.initial_backoff;
                                    in_reconnect_loop = false;
                                    continue;
                                }
                                Err(err) => {
                                    warn!(
                                        ip = %new_ip,
                                        error = %err,
                                        "tìm thấy máy chủ LIVA khớp vân tay nhưng không lưu được paired_server.json"
                                    );
                                }
                            }
                        }
                    }
                }
                let wait = compute_backoff_with_jitter(next_backoff, cfg.max_backoff);
                next_backoff = next_backoff.saturating_mul(2).min(cfg.max_backoff);

                publish_status(
                    &status_tx,
                    &downstream_tx,
                    &mic_mute,
                    StatusUpdate::disconnected(
                        ConnectionState::Reconnecting,
                        Some(&rec),
                        attempt,
                        wait.as_millis() as u64,
                    ),
                );

                let sleep = tokio::time::sleep(wait);
                tokio::pin!(sleep);
                tokio::select! {
                    _ = &mut sleep => {}
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    maybe_cmd = cmd_rx.recv() => {
                        let Some(cmd) = maybe_cmd else {
                            break;
                        };
                        match cmd {
                            UpstreamCommand::PairBegin => {
                                manual_pair_mode = true;
                                in_reconnect_loop = false;
                            }
                            UpstreamCommand::PageCapabilities => {}
                            UpstreamCommand::Unpair => {
                                match store.delete_paired_server() {
                                    Ok(()) => {
                                        paired = None;
                                        attempt = 0;
                                        next_backoff = cfg.initial_backoff;
                                        in_reconnect_loop = false;
                                        discovery_scheduler.reset();
                                    }
                                    Err(err) => {
                                        warn!(error = %err, "không xoá được paired_server.json khi unpair lúc đang chờ nối lại; giữ nguyên trạng thái đã ghép đôi");
                                        emit_pairing_err(
                                            &downstream_tx,
                                            "unpair_failed",
                                            format!("không xoá được hồ sơ ghép đôi trên đĩa: {err}"),
                                        );
                                    }
                                }
                            }
                            UpstreamCommand::Reconnect => {
                                attempt = 0;
                                next_backoff = cfg.initial_backoff;
                                in_reconnect_loop = false;
                                discovery_scheduler.reset();
                            }
                            UpstreamCommand::PairSubmit { host, port, code, server_fp } => {
                                publish_status(
                                    &status_tx,
                                    &downstream_tx,
                                    &mic_mute,
                                    StatusUpdate::disconnected(
                                        ConnectionState::Pairing,
                                        paired.as_ref(),
                                        0,
                                        0,
                                    ),
                                );
                                match execute_pairing(
                                    &identity,
                                    &device_id,
                                    &cfg.device_name,
                                    &host,
                                    port,
                                    &code,
                                    server_fp.as_deref(),
                                ).await {
                                    Ok(new_rec) => {
                                        if let Err(err) = store.save_paired_server(&new_rec) {
                                            emit_pairing_err(&downstream_tx, "STORE_SAVE_FAILED", err.to_string());
                                        } else {
                                            let fp_hex = new_rec.server_fp_hex.clone();
                                            let dev_id = new_rec.device_id.clone();
                                            paired = Some(new_rec);
                                            attempt = 0;
                                            next_backoff = cfg.initial_backoff;
                                            in_reconnect_loop = false;
                                            discovery_scheduler.reset();
                                            emit_control(
                                                &downstream_tx,
                                                BridgeControlEvent::PairingResult {
                                                    ok: true,
                                                    device_id: Some(dev_id),
                                                    server_fp: Some(fp_hex),
                                                    error_code: None,
                                                    message: None,
                                                },
                                            );
                                        }
                                    }
                                    Err((code_str, msg)) => {
                                        emit_pairing_err(&downstream_tx, code_str, msg);
                                    }
                                }
                            }
                            UpstreamCommand::PairCancel | UpstreamCommand::RelayFromWeb(_) => {}
                        }
                    }
                }
            }
        }
    }
}

enum SessionOutcome {
    Shutdown,
    ResetProgressReconnect,
    ResetAndUnpair,
    UnpairedByServer {
        reason: String,
    },
    EnterPairing,
    ImmediatePairSubmit {
        host: String,
        port: u16,
        code: Zeroizing<String>,
        server_fp: Option<String>,
    },
    Disconnected {
        had_handshake: bool,
        fatal: bool,
        failure_kind: DialFailureKind,
        reason: String,
    },
}

/// Dò cặp sink/source mặc định ngay trước mỗi lần gửi `HELLO` trong `spawn_blocking` có timeout
/// để không chặn luồng executor nếu PipeWire treo, và fail-closed về `false` khi lỗi/hết giờ.
async fn resolve_hardware_aec_for_hello(
    audio_probe: &Arc<dyn AudioProbe>,
    mode: HardwareAecMode,
    probe_timeout: Duration,
) -> bool {
    if mode == HardwareAecMode::Off {
        info!(
            mode = %mode,
            "không quảng bá capability {CAPABILITY_HARDWARE_AEC} trong HELLO (tắt theo cấu hình)"
        );
        return false;
    }

    let probe = Arc::clone(audio_probe);
    let probe_res = tokio::time::timeout(
        probe_timeout,
        tokio::task::spawn_blocking(move || {
            let sink = probe.default_sink_node_name();
            let source = probe.default_source_node_name();
            (sink, source)
        }),
    )
    .await;

    match probe_res {
        Ok(Ok((sink, source))) => {
            let advertise = decide_hardware_aec(sink.as_deref(), source.as_deref(), mode);
            if mode == HardwareAecMode::On && !is_xvf3800_pair(sink.as_deref(), source.as_deref()) {
                warn!(
                    mode = %mode,
                    sink = ?sink,
                    source = ?source,
                    "đang ép bật capability {CAPABILITY_HARDWARE_AEC} (hardware_aec=on) dù thiết bị mặc định không khớp cặp XVF3800"
                );
            } else if advertise {
                info!(
                    mode = %mode,
                    sink = ?sink,
                    source = ?source,
                    "quảng bá capability {CAPABILITY_HARDWARE_AEC} trong HELLO (đủ cặp sink+source XVF3800)"
                );
            } else {
                info!(
                    mode = %mode,
                    sink = ?sink,
                    source = ?source,
                    "không quảng bá capability {CAPABILITY_HARDWARE_AEC} trong HELLO (fail-closed về AEC3 phần mềm)"
                );
            }
            advertise
        }
        Ok(Err(join_err)) => {
            if mode == HardwareAecMode::On {
                warn!(
                    mode = %mode,
                    error = %join_err,
                    "lỗi tác vụ dò âm thanh nhưng vẫn quảng bá {CAPABILITY_HARDWARE_AEC} do hardware_aec=on"
                );
                true
            } else {
                info!(
                    mode = %mode,
                    error = %join_err,
                    "lỗi tác vụ dò âm thanh trước HELLO; không quảng bá {CAPABILITY_HARDWARE_AEC} (fail-closed)"
                );
                false
            }
        }
        Err(_) => {
            if mode == HardwareAecMode::On {
                warn!(
                    mode = %mode,
                    timeout_ms = probe_timeout.as_millis(),
                    "dò âm thanh quá hạn trước HELLO nhưng vẫn quảng bá {CAPABILITY_HARDWARE_AEC} do hardware_aec=on"
                );
                true
            } else {
                info!(
                    mode = %mode,
                    timeout_ms = probe_timeout.as_millis(),
                    "dò âm thanh quá hạn trước HELLO; không quảng bá {CAPABILITY_HARDWARE_AEC} (fail-closed)"
                );
                false
            }
        }
    }
}

/// Preset đèn theo một khung `STATE`. Khung mang nhãn cảm xúc không phải trạng thái thật (nó đi
/// đường media, có thể tới sau `idle`) nên không đổi đèn.
fn led_preset_for_state(st: &StatePayload) -> Option<&'static str> {
    st.emotion
        .is_none()
        .then(|| crate::wled::brain_state_to_wled_preset(st.state))
}

#[allow(clippy::too_many_arguments)]
async fn run_pinned_session(
    rec: &PairedServerRecord,
    identity: &SelfSignedIdentity,
    device_name: &str,
    mcp_server: &Arc<CupMcpServer>,
    mic_mute: &Arc<MicMuteState>,
    audio_probe: &Arc<dyn AudioProbe>,
    hardware_aec_mode: HardwareAecMode,
    audio_probe_timeout: Duration,
    cfg_page_emotion: &AtomicBool,
    cmd_rx: &mut mpsc::Receiver<UpstreamCommand>,
    status_tx: &watch::Sender<BridgeControlEvent>,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> SessionOutcome {
    let client_cfg = match build_client_config(identity, ServerCertPolicy::Pinned(rec.server_fp)) {
        Ok(cfg) => cfg,
        Err(err) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind: DialFailureKind::Other,
                reason: format!("lỗi cấu hình TLS ghim vân tay: {err}"),
            };
        }
    };
    let connector = TlsConnector::from(client_cfg);

    let connect_res = tokio::time::timeout(CONNECT_AND_HANDSHAKE_TIMEOUT, async {
        let tcp = TcpStream::connect((rec.host.as_str(), rec.port))
            .await
            .map_err(|e| {
                let kind = classify_tcp_connect_error(&e);
                (kind, format!("lỗi TCP tới {}:{}: {e}", rec.host, rec.port))
            })?;
        tcp.set_nodelay(true)
            .map_err(|e| (DialFailureKind::Other, format!("lỗi TCP_NODELAY: {e}")))?;
        let tls = connector
            .connect(body_link_server_name(), tcp)
            .await
            .map_err(|e| {
                (
                    DialFailureKind::Other,
                    format!("lỗi bắt tay TLS 1.3 ghim vân tay: {e}"),
                )
            })?;
        if tls.get_ref().1.alpn_protocol() != Some(ALPN_PROTOCOL) {
            return Err((
                DialFailureKind::Other,
                "ALPN không khớp liva-body-link/1".to_string(),
            ));
        }
        Ok::<_, (DialFailureKind, String)>(tls)
    })
    .await;

    let tls = match connect_res {
        Ok(Ok(stream)) => stream,
        Ok(Err((failure_kind, reason))) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind,
                reason,
            };
        }
        Err(_) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind: DialFailureKind::TimeoutOrUnreachable,
                reason: "hết thời gian kết nối TLS 1.3".to_string(),
            };
        }
    };

    let (mut tls_read, mut tls_write) = tokio::io::split(tls);
    let mut read_buf = BytesMut::with_capacity(8192);
    let mut out_seq: u32 = 0;

    let mut capabilities = vec![
        "mic_in".into(),
        "speaker_out".into(),
        "viseme".into(),
        CUP_MCP_CAPABILITY.into(),
        CAPABILITY_MIC_STATUS.into(),
    ];
    let advertised_hardware_aec =
        resolve_hardware_aec_for_hello(audio_probe, hardware_aec_mode, audio_probe_timeout).await;
    if advertised_hardware_aec {
        capabilities.push(CAPABILITY_HARDWARE_AEC.into());
    }
    // Chỉ khai thay trang khi chính trang đã khai (cầu không tự nhận là trang hiểu).
    if cfg_page_emotion.load(Ordering::Relaxed) {
        capabilities.push(CAPABILITY_EMOTION.into());
    }
    let advertised_capabilities = capabilities.clone();

    let mut hello = BodyLinkMessage::Hello(Hello {
        protocol_major: PROTOCOL_VERSION_MAJOR,
        protocol_minor: PROTOCOL_VERSION_MINOR,
        device_id: rec.device_id.clone(),
        device_name: device_name.to_string(),
        auth_token: rec.auth_token.to_string(),
        capabilities,
    });
    let send_res = write_protocol_message(&mut tls_write, &mut out_seq, &hello).await;
    // Xoá ngay bản sao auth_token trong gói HELLO sau khi gửi (SEC-CUP-03).
    if let BodyLinkMessage::Hello(ref mut h) = hello {
        h.auth_token.zeroize();
    }
    if let Err(err) = send_res {
        return SessionOutcome::Disconnected {
            had_handshake: false,
            fatal: false,
            failure_kind: DialFailureKind::Other,
            reason: err.to_string(),
        };
    }

    let peer_supports_mic_status = match tokio::time::timeout(
        CONNECT_AND_HANDSHAKE_TIMEOUT,
        read_raw_frame(&mut tls_read, &mut read_buf),
    )
    .await
    {
        Ok(Ok(Some((raw_frame, exact_bytes)))) => {
            let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
            match decode_envelope(&mut parse_buf) {
                Ok(Some(env)) => match env.message {
                    BodyLinkMessage::HelloAck(ack) => {
                        let supports_mic_status = ack
                            .capabilities
                            .iter()
                            .any(|cap| cap == CAPABILITY_MIC_STATUS);
                        info!(
                            server_id = %ack.server_id,
                            supports_mic_status,
                            "đã xác thực HELLO_ACK với LIVA (TLS 1.3 ghim vân tay)"
                        );
                        supports_mic_status
                    }
                    BodyLinkMessage::Error(err) => {
                        emit_control(
                            downstream_tx,
                            BridgeControlEvent::Error {
                                code: format!("{:?}", err.code),
                                message: err.message.clone(),
                                fatal: err.fatal,
                            },
                        );
                        if err.code == ErrorCode::ErrUnauthorized {
                            return SessionOutcome::UnpairedByServer {
                                reason: format!(
                                    "HELLO bị từ chối ({:?}): {}",
                                    err.code, err.message
                                ),
                            };
                        }
                        return SessionOutcome::Disconnected {
                            had_handshake: false,
                            fatal: err.fatal,
                            failure_kind: DialFailureKind::Other,
                            reason: format!("HELLO bị từ chối ({:?}): {}", err.code, err.message),
                        };
                    }
                    other => {
                        return SessionOutcome::Disconnected {
                            had_handshake: false,
                            fatal: false,
                            failure_kind: DialFailureKind::Other,
                            reason: format!("chờ HELLO_ACK nhưng nhận {:?}", other.frame_type()),
                        };
                    }
                },
                Ok(None) => {
                    return SessionOutcome::Disconnected {
                        had_handshake: false,
                        fatal: false,
                        failure_kind: DialFailureKind::Other,
                        reason: format!(
                            "khung {:?} không hoàn chỉnh khi chờ HELLO_ACK",
                            raw_frame.frame_type
                        ),
                    };
                }
                Err(err) => {
                    return SessionOutcome::Disconnected {
                        had_handshake: false,
                        fatal: false,
                        failure_kind: DialFailureKind::Other,
                        reason: format!("HELLO_ACK không hợp lệ: {err}"),
                    };
                }
            }
        }
        Ok(Ok(None)) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind: DialFailureKind::Other,
                reason: "máy chủ đóng kết nối trước HELLO_ACK".to_string(),
            };
        }
        Ok(Err(err)) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind: DialFailureKind::Other,
                reason: err.to_string(),
            };
        }
        Err(_) => {
            return SessionOutcome::Disconnected {
                had_handshake: false,
                fatal: false,
                failure_kind: DialFailureKind::Other,
                reason: "hết thời gian chờ HELLO_ACK".to_string(),
            };
        }
    };

    publish_status(
        status_tx,
        downstream_tx,
        mic_mute,
        StatusUpdate {
            connection: ConnectionState::Connected,
            paired: Some(rec),
            attempt: 0,
            backoff_ms: 0,
            hardware_aec: advertised_hardware_aec,
            capabilities: &advertised_capabilities,
        },
    );

    // M38 (`QD-BODYLINK-MUTED`): đăng ký theo dõi nút tắt mic TRƯỚC khi gửi ảnh chụp ban đầu
    // để không bỏ lỡ bất kỳ lần bấm nút nào. Chỉ gửi `0x22 MIC_STATUS` khi lõi quảng bá
    // `CAPABILITY_MIC_STATUS` trong `HELLO_ACK` (tương thích ngược với lõi đời cũ).
    let mut mute_rx = mic_mute.subscribe();
    if peer_supports_mic_status {
        let initial_mute = *mute_rx.borrow_and_update();
        let initial_msg = BodyLinkMessage::MicStatus(MicStatusPayload {
            mic_muted: initial_mute.muted,
            seq: initial_mute.seq,
        });
        if let Err(err) = write_protocol_message(&mut tls_write, &mut out_seq, &initial_msg).await {
            return SessionOutcome::Disconnected {
                had_handshake: true,
                fatal: false,
                failure_kind: DialFailureKind::Other,
                reason: err.to_string(),
            };
        }
    } else {
        debug!(
            "lõi LIVA đời cũ không quảng bá capability {CAPABILITY_MIC_STATUS}; bỏ qua gửi khung MIC_STATUS để giữ tương thích ngược"
        );
    }

    let mut ping_ticker = tokio::time::interval(HEARTBEAT_INTERVAL);
    ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Bỏ qua tick đầu tiên ngay sau kết nối.
    ping_ticker.tick().await;
    let mut last_activity = Instant::now();
    let mut ping_nonce: u64 = 1;
    let (mcp_reply_tx, mut mcp_reply_rx) = mpsc::channel::<BodyLinkMessage>(64);
    let mut mcp_tasks: JoinSet<()> = JoinSet::new();
    let mut led_sync_tasks: JoinSet<()> = JoinSet::new();
    // Trạng thái khởi đầu sau handshake là `idle`; chỉ đẩy WLED khi trạng thái thực sự chuyển đổi
    // để tránh bắn HTTP thừa trên khung `STATE: idle` khởi tạo hay khung lặp cùng trạng thái.
    let mut last_synced_led_preset: &'static str = "idle";
    // Phiên mới bắt đầu ở trạng thái não `idle`; xoá preset não còn sót từ phiên trước (LA18).
    mic_mute.set_brain_led_preset("idle");

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    shutdown_bounded(&mut tls_write).await;
                    return SessionOutcome::Shutdown;
                }
            }
            mute_changed = mute_rx.changed(), if peer_supports_mic_status => {
                if mute_changed.is_ok() {
                    let snap = *mute_rx.borrow_and_update();
                    let msg = BodyLinkMessage::MicStatus(MicStatusPayload {
                        mic_muted: snap.muted,
                        seq: snap.seq,
                    });
                    if let Err(err) = write_protocol_message(&mut tls_write, &mut out_seq, &msg).await {
                        return SessionOutcome::Disconnected {
                            had_handshake: true,
                            fatal: false,
                            failure_kind: DialFailureKind::Other,
                            reason: err.to_string(),
                        };
                    }
                }
            }
            Some(mcp_reply) = mcp_reply_rx.recv() => {
                if let Err(err) = write_protocol_message(&mut tls_write, &mut out_seq, &mcp_reply).await {
                    return SessionOutcome::Disconnected {
                        had_handshake: true,
                        fatal: false,
                        failure_kind: DialFailureKind::Other,
                        reason: err.to_string(),
                    };
                }
            }
            Some(_) = mcp_tasks.join_next(), if !mcp_tasks.is_empty() => {}
            Some(_) = led_sync_tasks.join_next(), if !led_sync_tasks.is_empty() => {}
            _ = ping_ticker.tick() => {
                if last_activity.elapsed() > HEARTBEAT_MISS_TIMEOUT {
                    shutdown_bounded(&mut tls_write).await;
                    return SessionOutcome::Disconnected {
                        had_handshake: true,
                        fatal: false,
                        failure_kind: DialFailureKind::Other,
                        reason: "quá hạn heartbeat PONG".to_string(),
                    };
                }
                let hb = HeartbeatPacket {
                    nonce: ping_nonce,
                    timestamp_ms: now_ms(),
                };
                ping_nonce = ping_nonce.wrapping_add(1);
                if let Err(err) = write_protocol_message(&mut tls_write, &mut out_seq, &BodyLinkMessage::Ping(hb)).await {
                    return SessionOutcome::Disconnected {
                        had_handshake: true,
                        fatal: false,
                        failure_kind: DialFailureKind::Other,
                        reason: err.to_string(),
                    };
                }
            }
            maybe_cmd = cmd_rx.recv() => {
                let Some(cmd) = maybe_cmd else {
                    shutdown_bounded(&mut tls_write).await;
                    return SessionOutcome::Shutdown;
                };
                match cmd {
                    UpstreamCommand::RelayFromWeb(raw_bytes) => {
                        match validate_relay_frame(&raw_bytes, true) {
                            Ok(frame_type) => {
                                if should_block_relay_frame(frame_type, mic_mute.is_muted()) {
                                    debug!(
                                        "chặn khung MIC_IN tại biên TLS upstream vì mic đang tắt"
                                    );
                                    continue;
                                }
                            }
                            Err(err) => {
                                debug!(error = %err, "bỏ qua khung web->liva không hợp lệ");
                                continue;
                            }
                        }
                        if let Err(err) = write_all_flush_bounded(&mut tls_write, &raw_bytes).await {
                            return SessionOutcome::Disconnected {
                                had_handshake: true,
                                fatal: false,
                                failure_kind: DialFailureKind::Other,
                                reason: format!("lỗi ghi khung lên LIVA: {err}"),
                            };
                        }
                    }
                    UpstreamCommand::PairBegin => {
                        shutdown_bounded(&mut tls_write).await;
                        return SessionOutcome::EnterPairing;
                    }
                    UpstreamCommand::PairSubmit { host, port, code, server_fp } => {
                        shutdown_bounded(&mut tls_write).await;
                        return SessionOutcome::ImmediatePairSubmit { host, port, code, server_fp };
                    }
                    UpstreamCommand::Unpair => {
                        shutdown_bounded(&mut tls_write).await;
                        return SessionOutcome::ResetAndUnpair;
                    }
                    UpstreamCommand::Reconnect => {
                        shutdown_bounded(&mut tls_write).await;
                        return SessionOutcome::ResetProgressReconnect;
                    }
                    UpstreamCommand::PairCancel => {}
                    UpstreamCommand::PageCapabilities => {
                        if cfg_page_emotion.load(Ordering::Relaxed)
                            && !advertised_capabilities.iter().any(|c| c == CAPABILITY_EMOTION)
                        {
                            shutdown_bounded(&mut tls_write).await;
                            return SessionOutcome::ResetProgressReconnect;
                        }
                    }
                }
            }
            read_res = read_raw_frame(&mut tls_read, &mut read_buf) => {
                match read_res {
                    Ok(Some((raw_frame, exact_bytes))) => {
                        last_activity = Instant::now();
                        match raw_frame.frame_type {
                            FrameType::Ping => {
                                let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
                                if let Ok(Some(env)) = decode_envelope(&mut parse_buf)
                                    && let BodyLinkMessage::Ping(hb) = env.message
                                    && let Err(err) = write_protocol_message(&mut tls_write, &mut out_seq, &BodyLinkMessage::Pong(hb)).await
                                {
                                    return SessionOutcome::Disconnected {
                                        had_handshake: true,
                                        fatal: false,
                                        failure_kind: DialFailureKind::Other,
                                        reason: err.to_string(),
                                    };
                                }
                            }
                            FrameType::Pong => {}
                            FrameType::McpMessage => {
                                mcp_server.handle_raw_frame(
                                    raw_frame.payload,
                                    mcp_reply_tx.clone(),
                                    &mut mcp_tasks,
                                );
                            }
                            ft if is_allowed_liva_to_web(ft) => {
                                let mut fatal_reason: Option<String> = None;
                                let mut synced_led_preset: Option<&'static str> = None;
                                if ft == FrameType::State {
                                    let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
                                    if let Ok(Some(env)) = decode_envelope(&mut parse_buf)
                                        && let BodyLinkMessage::State(st) = env.message
                                    {
                                        // LA18: luôn ghi nhớ trạng thái não, kể cả khi đang tắt mic.
                                        // Đang tắt mic thì KHÔNG đẩy LED (giữ màu `muted`); khi bật lại,
                                        // `run_mute_controller` đẩy đúng preset này. Đồng bộ
                                        // `last_synced_led_preset` để khung lặp không bị đẩy trùng.
                                        // Khung cảm xúc không phải trạng thái thật nên bỏ qua cả hai.
                                        if let Some(preset) = led_preset_for_state(&st) {
                                            mic_mute.set_brain_led_preset(preset);
                                            if mic_mute.is_muted() {
                                                last_synced_led_preset = preset;
                                            } else {
                                                synced_led_preset = Some(preset);
                                            }
                                        }
                                    }
                                }
                                if ft == FrameType::Error {
                                    let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
                                    if let Ok(Some(env)) = decode_envelope(&mut parse_buf)
                                        && let BodyLinkMessage::Error(err_payload) = env.message
                                    {
                                        if !mic_mute.is_muted() {
                                            synced_led_preset = Some("alert");
                                        }
                                        emit_control(
                                            downstream_tx,
                                            BridgeControlEvent::Error {
                                                code: format!("{:?}", err_payload.code),
                                                message: err_payload.message.clone(),
                                                fatal: err_payload.fatal,
                                            },
                                        );
                                        if err_payload.fatal {
                                            fatal_reason = Some(format!(
                                                "LIVA báo lỗi nghiêm trọng ({:?}): {}",
                                                err_payload.code, err_payload.message
                                            ));
                                        }
                                    }
                                }
                                let _ = downstream_tx.send(DownstreamPacket::Frame(exact_bytes));
                                // K223: đồng bộ vòng LED WLED cùng lúc khi màn Cốc chuyển trạng thái
                                // (độ sáng 10–30/255 từ bảng màu nguồn duy nhất; chạy trên JoinSet riêng).
                                if let (Some(preset), Some(wled_client)) =
                                    (synced_led_preset, mcp_server.wled_client())
                                    && preset != last_synced_led_preset
                                {
                                    last_synced_led_preset = preset;
                                    if let Ok(payload) = crate::wled::build_preset_wled_payload(
                                        preset,
                                        wled_client.max_brightness(),
                                    ) {
                                        led_sync_tasks.spawn(async move {
                                            if let Err(err) = wled_client.post_state(&payload).await
                                            {
                                                debug!(
                                                    preset,
                                                    error = %err,
                                                    "không đồng bộ được màu WLED theo trạng thái Body Link"
                                                );
                                            }
                                        });
                                    }
                                }
                                if let Some(reason) = fatal_reason {
                                    shutdown_bounded(&mut tls_write).await;
                                    return SessionOutcome::Disconnected {
                                        had_handshake: true,
                                        fatal: true,
                                        failure_kind: DialFailureKind::Other,
                                        reason,
                                    };
                                }
                            }
                            other => {
                                debug!(frame_type = ?other, "bỏ qua khung LIVA không nằm trong allowlist xuống web");
                            }
                        }
                    }
                    Ok(None) => {
                        return SessionOutcome::Disconnected {
                            had_handshake: true,
                            fatal: false,
                            failure_kind: DialFailureKind::Other,
                            reason: "LIVA đóng stream TLS sạch".to_string(),
                        };
                    }
                    Err(err) => {
                        return SessionOutcome::Disconnected {
                            had_handshake: true,
                            fatal: false,
                            failure_kind: DialFailureKind::Other,
                            reason: err.to_string(),
                        };
                    }
                }
            }
        }
    }
}

async fn execute_pairing(
    identity: &SelfSignedIdentity,
    device_id: &str,
    device_name: &str,
    host: &str,
    port: u16,
    code: &str,
    server_fp_hex: Option<&str>,
) -> Result<PairedServerRecord, (&'static str, String)> {
    let trimmed_host = host.trim();
    if trimmed_host.is_empty() || port == 0 {
        return Err((
            "INVALID_PAIR_TARGET",
            "host hoặc port ghép đôi không hợp lệ".to_string(),
        ));
    }
    let pinned_fp: Option<CertFingerprint> =
        match server_fp_hex.map(str::trim).filter(|s| !s.is_empty()) {
            Some(hex_str) => Some(parse_fingerprint_hex(hex_str).map_err(|e| {
                (
                    "INVALID_FINGERPRINT",
                    format!("vân tay server không hợp lệ: {e}"),
                )
            })?),
            None => None,
        };

    let policy = match pinned_fp {
        Some(fp) => ServerCertPolicy::Pinned(fp),
        None => ServerCertPolicy::TrustOnFirstUseForPairing,
    };
    let cfg =
        build_client_config(identity, policy).map_err(|e| ("TLS_CONFIG_ERROR", e.to_string()))?;
    let connector = TlsConnector::from(cfg);

    let tls = tokio::time::timeout(CONNECT_AND_HANDSHAKE_TIMEOUT, async {
        let tcp = TcpStream::connect((trimmed_host, port))
            .await
            .map_err(|e| format!("không kết nối được tới {trimmed_host}:{port}: {e}"))?;
        tcp.set_nodelay(true)
            .map_err(|e| format!("lỗi TCP_NODELAY: {e}"))?;
        let tls = connector
            .connect(body_link_server_name(), tcp)
            .await
            .map_err(|e| format!("bắt tay TLS 1.3 ghép đôi thất bại: {e}"))?;
        Ok::<_, String>(tls)
    })
    .await
    .map_err(|_| ("PAIR_TIMEOUT", "hết thời gian kết nối ghép đôi".to_string()))?
    .map_err(|msg| ("PAIR_CONNECT_FAILED", msg))?;

    let fp_liva = extract_peer_fingerprint(tls.get_ref().1.peer_certificates())
        .map_err(|e| ("PEER_CERT_MISSING", e.to_string()))?;

    let (mut session, pair_start) = ClientPairingSession::start(
        code,
        identity.fingerprint(),
        fp_liva,
        device_id.to_string(),
        device_name.to_string(),
    )
    .map_err(|e| ("PAIR_START_INVALID", e.to_string()))?;

    let (mut tls_read, mut tls_write) = tokio::io::split(tls);
    let mut read_buf = BytesMut::with_capacity(4096);
    let mut seq: u32 = 0;

    write_protocol_message(
        &mut tls_write,
        &mut seq,
        &BodyLinkMessage::PairStart(pair_start),
    )
    .await
    .map_err(|e| ("PAIR_WRITE_FAILED", e.to_string()))?;

    let challenge = read_pairing_step(&mut tls_read, &mut read_buf, "PAIR_CHALLENGE", |msg| {
        if let BodyLinkMessage::PairChallenge(ch) = msg {
            Ok(ch)
        } else {
            Err(msg.frame_type())
        }
    })
    .await?;

    let confirm = session
        .handle_challenge(&challenge)
        .map_err(|e| ("SPAKE2_CHALLENGE_FAILED", e.to_string()))?;

    write_protocol_message(
        &mut tls_write,
        &mut seq,
        &BodyLinkMessage::PairConfirm(confirm),
    )
    .await
    .map_err(|e| ("PAIR_WRITE_FAILED", e.to_string()))?;

    let result = read_pairing_step(&mut tls_read, &mut read_buf, "PAIR_RESULT", |msg| {
        if let BodyLinkMessage::PairResult(res) = msg {
            Ok(res)
        } else {
            Err(msg.frame_type())
        }
    })
    .await?;

    shutdown_bounded(&mut tls_write).await;

    let creds = session
        .verify_result(&result)
        .map_err(|e| ("PAIR_VERIFY_FAILED", e.to_string()))?;

    info!(
        host = %trimmed_host,
        port,
        server_fp = %fingerprint_to_hex(&creds.pinned_server_cert_sha256),
        "ghép đôi SPAKE2 thành công và đã ghim vân tay TLS 1.3"
    );

    Ok(PairedServerRecord {
        host: trimmed_host.to_string(),
        pinned_host: trimmed_host.to_string(),
        port,
        server_fp: creds.pinned_server_cert_sha256,
        server_fp_hex: fingerprint_to_hex(&creds.pinned_server_cert_sha256),
        device_id: creds.device_id,
        auth_token: Zeroizing::new(creds.device_token),
    })
}

async fn read_pairing_step<R, T, F>(
    reader: &mut R,
    buf: &mut BytesMut,
    expected_name: &str,
    extract: F,
) -> Result<T, (&'static str, String)>
where
    R: AsyncRead + Unpin,
    F: FnOnce(BodyLinkMessage) -> Result<T, FrameType>,
{
    let (_, exact_bytes) = tokio::time::timeout(PAIR_STEP_TIMEOUT, read_raw_frame(reader, buf))
        .await
        .map_err(|_| ("PAIR_TIMEOUT", format!("hết thời gian chờ {expected_name}")))?
        .map_err(|e| ("PAIR_READ_FAILED", e.to_string()))?
        .ok_or_else(|| {
            (
                "PAIR_EOF",
                format!("máy chủ đóng kết nối trước {expected_name}"),
            )
        })?;

    let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
    let env = decode_envelope(&mut parse_buf)
        .map_err(|e| ("PAIR_CODEC_ERROR", e.to_string()))?
        .ok_or_else(|| {
            (
                "PAIR_CODEC_ERROR",
                "khung ghép đôi không hoàn chỉnh".to_string(),
            )
        })?;

    match env.message {
        BodyLinkMessage::Error(err) => Err((
            "SERVER_PAIR_ERROR",
            format!("{:?}: {}", err.code, err.message),
        )),
        other => extract(other).map_err(|got| {
            (
                "UNEXPECTED_PAIR_FRAME",
                format!("chờ {expected_name} nhưng nhận {:?}", got.as_str()),
            )
        }),
    }
}

async fn write_protocol_message<W: AsyncWrite + Unpin>(
    writer: &mut W,
    seq: &mut u32,
    msg: &BodyLinkMessage,
) -> Result<(), BridgeError> {
    let used = *seq;
    let raw = encode_envelope(used, msg).map_err(|e| BridgeError::Codec(e.to_string()))?;
    // Bọc buffer byte dây dẫn bằng Zeroizing để tự xoá bộ nhớ khi khung chứa auth_token/SPAKE2 drop (SEC-CUP-03).
    let raw_zeroized = Zeroizing::new(Vec::from(raw));
    *seq = used.wrapping_add(1);
    write_all_flush_bounded(writer, &raw_zeroized).await?;
    Ok(())
}

/// Ghi trọn `bytes` rồi flush, tổng thời gian không quá `UPSTREAM_WRITE_TIMEOUT`; quá hạn trả
/// `io::ErrorKind::TimedOut` để người gọi kết thúc phiên như mọi lỗi ghi khác.
async fn write_all_flush_bounded<W: AsyncWrite + Unpin>(
    writer: &mut W,
    bytes: &[u8],
) -> std::io::Result<()> {
    tokio::time::timeout(UPSTREAM_WRITE_TIMEOUT, async {
        writer.write_all(bytes).await?;
        writer.flush().await
    })
    .await
    .unwrap_or_else(|_| {
        Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "hết thời gian ghi TLS (kết nối nửa mở?)",
        ))
    })
}

/// `shutdown()` có trần thời gian; bỏ qua mọi lỗi/timeout vì phiên đang bị bỏ.
async fn shutdown_bounded<W: AsyncWrite + Unpin>(writer: &mut W) {
    let _ = tokio::time::timeout(UPSTREAM_SHUTDOWN_TIMEOUT, writer.shutdown()).await;
}

/// Đọc đúng 1 khung Body Link v1 nguyên bản, trả kèm buffer byte gốc để chuyển tiếp giữ nguyên `seq_id`.
async fn read_raw_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut BytesMut,
) -> Result<Option<(RawFrame, Bytes)>, BridgeError> {
    loop {
        if buf.len() >= HEADER_BYTES {
            let payload_len = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]) as usize;
            if payload_len > MAX_PAYLOAD_BYTES {
                return Err(BridgeError::Codec(format!(
                    "khung vượt trần {MAX_PAYLOAD_BYTES}: {payload_len}"
                )));
            }
            if buf.len() >= HEADER_BYTES + payload_len {
                let exact_bytes = buf.split_to(HEADER_BYTES + payload_len).freeze();
                let mut parse_buf = BytesMut::from(exact_bytes.as_ref());
                let raw_frame = RawFrame::decode(&mut parse_buf)
                    .map_err(|e| BridgeError::Codec(e.to_string()))?
                    .ok_or_else(|| BridgeError::Codec("khung không hoàn chỉnh".to_string()))?;
                return Ok(Some((raw_frame, exact_bytes)));
            }
        }
        let n = reader.read_buf(buf).await?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err(BridgeError::Codec(
                "stream đóng đột ngột giữa khung Body Link".to_string(),
            ));
        }
    }
}

struct StatusUpdate<'a> {
    connection: ConnectionState,
    paired: Option<&'a PairedServerRecord>,
    attempt: u32,
    backoff_ms: u64,
    hardware_aec: bool,
    capabilities: &'a [String],
}

impl<'a> StatusUpdate<'a> {
    /// Trạng thái khi chưa vào phiên `Connected`: luôn fail-closed `hardware_aec = false` và
    /// danh sách capability rỗng để trang web không tin dữ liệu của phiên đã rớt.
    fn disconnected(
        connection: ConnectionState,
        paired: Option<&'a PairedServerRecord>,
        attempt: u32,
        backoff_ms: u64,
    ) -> Self {
        Self {
            connection,
            paired,
            attempt,
            backoff_ms,
            hardware_aec: false,
            capabilities: &[],
        }
    }
}

fn publish_status(
    status_tx: &watch::Sender<BridgeControlEvent>,
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    mic_mute: &MicMuteState,
    update: StatusUpdate<'_>,
) {
    let event = BridgeControlEvent::Status {
        connection: update.connection,
        paired: update.paired.is_some(),
        server_host: update.paired.map(|p| p.host.clone()),
        server_port: update.paired.map(|p| p.port),
        server_fp: update.paired.map(|p| p.server_fp_hex.clone()),
        attempt: update.attempt,
        backoff_ms: update.backoff_ms,
        mic_muted: mic_mute.is_muted(),
        hardware_aec: update.hardware_aec,
        capabilities: update.capabilities.to_vec(),
    };
    let _ = status_tx.send(event.clone());
    let _ = downstream_tx.send(DownstreamPacket::Control(event));
}

fn emit_control(downstream_tx: &broadcast::Sender<DownstreamPacket>, event: BridgeControlEvent) {
    let _ = downstream_tx.send(DownstreamPacket::Control(event));
}

fn emit_pairing_err(
    downstream_tx: &broadcast::Sender<DownstreamPacket>,
    code: &str,
    message: String,
) {
    emit_control(
        downstream_tx,
        BridgeControlEvent::PairingResult {
            ok: false,
            device_id: None,
            server_fp: None,
            error_code: Some(code.to_string()),
            message: Some(message),
        },
    );
}

/// Tính khoảng chờ nối lại theo backoff mũ kèm jitter trong `[75%, 100%]` của khoảng kẹp
/// trong `[MIN_BACKOFF_FLOOR, max.max(MIN_BACKOFF_FLOOR)]`.
///
/// Bảo toàn sàn 250 ms ngay cả khi caller truyền `0`, và bảo toàn jitter ngay cả khi chạm trần `max`.
pub fn compute_backoff_with_jitter(base: Duration, max: Duration) -> Duration {
    let effective_max = max.max(MIN_BACKOFF_FLOOR);
    let capped = base.max(MIN_BACKOFF_FLOOR).min(effective_max);
    let cap_ms = capped.as_millis().min(u128::from(u64::MAX)) as u64;
    let floor_ms = MIN_BACKOFF_FLOOR.as_millis() as u64;
    if cap_ms <= floor_ms {
        return MIN_BACKOFF_FLOOR;
    }
    let low_ms = ((cap_ms.saturating_mul(3)) / 4).max(floor_ms);
    let sampled_ms = OsRng.gen_range(low_ms..=cap_ms);
    Duration::from_millis(sampled_ms)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Kiểm tra địa chỉ bind loopback cho HTTP/WS nội bộ; dùng lại khi xác thực `SocketAddr`.
pub fn ensure_loopback_bind(addr: SocketAddr) -> Result<(), BridgeError> {
    if !addr.ip().is_loopback() {
        return Err(BridgeError::NonLoopbackBind(addr));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn backoff_keeps_jitter_even_at_max_cap() {
        assert_eq!(
            compute_backoff_with_jitter(Duration::ZERO, Duration::ZERO),
            MIN_BACKOFF_FLOOR
        );
        assert!(
            compute_backoff_with_jitter(Duration::from_millis(10), Duration::from_secs(30))
                >= MIN_BACKOFF_FLOOR
        );

        let max = Duration::from_secs(30);
        let mut seen = HashSet::new();
        for _ in 0..32 {
            let d = compute_backoff_with_jitter(max, max);
            assert!(d >= Duration::from_millis(22_500));
            assert!(d <= max);
            seen.insert(d.as_millis());
        }
        // Với khoảng rộng 7500 ms qua 32 lần lấy mẫu ngẫu nhiên, xác suất trùng 1 giá trị gần như bằng 0.
        assert!(seen.len() > 1);
    }

    #[cfg(unix)]
    struct RestoreDirMode(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for RestoreDirMode {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }

    #[cfg(unix)]
    async fn run_unpair_delete_error_case(enter_manual_pair_first: bool) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let _guard = RestoreDirMode(dir.path().to_path_buf());
        let store = BridgeStore::new(dir.path().to_path_buf());
        let cup_id = store
            .load_or_generate_identity("cup-ka83-unpair")
            .expect("cup id");
        let server_id = liva_body_link::SelfSignedIdentity::generate(
            "srv-ka83",
            liva_body_link::IdentityRole::Server,
        )
        .expect("srv id");
        let closed_port = {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        store
            .save_paired_server(&PairedServerRecord {
                host: "127.0.0.1".to_string(),
                pinned_host: "127.0.0.1".to_string(),
                port: closed_port,
                server_fp: server_id.fingerprint(),
                server_fp_hex: server_id.fingerprint_hex(),
                device_id: "cup-ka83".to_string(),
                auth_token: zeroize::Zeroizing::new("tok-ka83".to_string()),
            })
            .expect("save paired");

        let (cmd_tx, cmd_rx) = mpsc::channel(16);
        let (status_tx, mut status_rx) = watch::channel(BridgeControlEvent::Status {
            connection: ConnectionState::Unpaired,
            paired: false,
            server_host: None,
            server_port: None,
            server_fp: None,
            attempt: 0,
            backoff_ms: 0,
            mic_muted: false,
            hardware_aec: false,
            capabilities: Vec::new(),
        });
        let (down_tx, mut down_rx) = broadcast::channel(32);
        let (shut_tx, shut_rx) = watch::channel(false);

        let ui_broker = Arc::new(crate::mcp::UiMcpBroker::new(down_tx.clone()));
        let mcp = Arc::new(
            CupMcpServer::new(
                crate::mcp::McpServerConfig {
                    wled: None,
                    camera_tool_enabled: false,
                    ..crate::mcp::McpServerConfig::default()
                },
                ui_broker,
            )
            .expect("mcp"),
        );
        let mic = Arc::new(MicMuteState::new(false));
        let audio: Arc<dyn AudioProbe> = Arc::new(crate::health::MockAudioProbe {
            device: "mock".to_string(),
        });
        let provider: Arc<dyn LanCandidateProvider> =
            Arc::new(crate::discovery::SystemLanCandidateProvider);

        let cfg = UpstreamConfig {
            device_name: "cup-ka83".to_string(),
            initial_backoff: Duration::from_secs(30),
            max_backoff: Duration::from_secs(30),
            hardware_aec_mode: HardwareAecMode::Off,
            audio_probe_timeout: Duration::from_millis(200),
            discovery: DiscoveryConfig {
                enabled: false,
                ..DiscoveryConfig::default()
            },
            page_emotion: Arc::new(AtomicBool::new(false)),
        };

        let store_task = store.clone();
        let task = tokio::spawn(run_upstream_manager(
            cfg, store_task, cup_id, mcp, mic, audio, provider, cmd_rx, status_tx, down_tx, shut_rx,
        ));

        // Đợi bridge chuyển sang trạng thái Reconnecting (đã nạp paired_server.json)
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                status_rx.changed().await.expect("status");
                if matches!(
                    &*status_rx.borrow(),
                    BridgeControlEvent::Status {
                        connection: ConnectionState::Reconnecting,
                        ..
                    }
                ) {
                    break;
                }
            }
        })
        .await
        .expect("bridge should enter Reconnecting");

        if enter_manual_pair_first {
            // Đưa vào nhánh vòng lặp pairing (upstream.rs:206)
            cmd_tx
                .send(UpstreamCommand::PairBegin)
                .await
                .expect("PairBegin");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        // Khoá quyền ghi thư mục cha để unlink paired_server.json lỗi (EACCES)
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500))
            .expect("chmod 0500");

        cmd_tx.send(UpstreamCommand::Unpair).await.expect("Unpair");

        // Phải nhận sự kiện lỗi unpair_failed qua kênh điều khiển sẵn có
        let got_err = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(DownstreamPacket::Control(BridgeControlEvent::PairingResult {
                    ok: false,
                    error_code: Some(code),
                    ..
                })) = down_rx.recv().await
                    && code == "unpair_failed"
                {
                    return true;
                }
            }
        })
        .await
        .unwrap_or(false);

        let _ = shut_tx.send(true);
        let _ = task.await;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
            .expect("restore 0700");

        assert!(
            got_err,
            "phải phát lỗi unpair_failed khi xoá paired_server.json lỗi"
        );
        assert!(
            dir.path().join("paired_server.json").exists(),
            "paired_server.json vẫn phải còn trên đĩa"
        );
        assert!(
            !matches!(
                &*status_rx.borrow(),
                BridgeControlEvent::Status {
                    connection: ConnectionState::Unpaired,
                    ..
                }
            ),
            "không được chuyển sang Unpaired khi xoá paired_server.json thất bại: {:?}",
            *status_rx.borrow()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ka83_unpair_keeps_paired_when_delete_fails_in_pairing_loop() {
        run_unpair_delete_error_case(true).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ka83_unpair_keeps_paired_when_delete_fails_in_reconnect_loop() {
        run_unpair_delete_error_case(false).await;
    }

    /// Ngang hàng nửa mở: đầu kia không bao giờ đọc, bộ đệm duplex nhỏ đầy nhanh.
    #[tokio::test(start_paused = true)]
    async fn write_protocol_message_times_out_on_stalled_peer() {
        let (mut ours, _peer_never_reads) = tokio::io::duplex(64);
        let mut seq = 1u32;
        let msg = BodyLinkMessage::Ping(HeartbeatPacket {
            nonce: 7,
            timestamp_ms: 0,
        });
        // Lấp đầy bộ đệm; mỗi lần ghi đầu tiên vẫn phải xong nhanh.
        let res = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                write_protocol_message(&mut ours, &mut seq, &msg).await?;
            }
            #[allow(unreachable_code)]
            Ok::<(), BridgeError>(())
        })
        .await
        .expect("ghi phải kết thúc (lỗi) trong hạn, không được treo");
        match res {
            Err(BridgeError::Io(e)) => assert_eq!(e.kind(), std::io::ErrorKind::TimedOut),
            other => panic!("mong lỗi TimedOut, nhận {other:?}"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_bounded_returns_on_stalled_peer() {
        let (mut ours, _peer) = tokio::io::duplex(8);
        // Lấp đầy bộ đệm trực tiếp (không qua helper có trần) bằng ghi không chờ.
        let _ = fill_buffer_once(&mut ours).await;
        tokio::time::timeout(Duration::from_secs(5), shutdown_bounded(&mut ours))
            .await
            .expect("shutdown_bounded không được treo");
    }

    async fn fill_buffer_once<W: AsyncWrite + Unpin>(w: &mut W) -> usize {
        // Một lần ghi lớn hơn bộ đệm trả về số byte nhận được rồi dừng, không chờ phần còn lại.
        w.write(&[0u8; 1024]).await.unwrap_or(0)
    }

    #[test]
    fn khung_cam_xuc_khong_doi_den_cuoi_cung_van_la_idle() {
        let st = |state, emotion: Option<&str>| StatePayload {
            state,
            turn_epoch: 1,
            detail: None,
            emotion: emotion.map(str::to_string),
        };
        // Thứ tự liva-case dựng lại: nhãn đi hàng media tới sau `idle`.
        let frames = [
            st(liva_body_link::BrainState::Speaking, None),
            st(liva_body_link::BrainState::Idle, None),
            st(liva_body_link::BrainState::Speaking, Some("happy")),
            st(liva_body_link::BrainState::Thinking, Some("relaxed")),
        ];
        assert_eq!(
            frames.iter().filter_map(led_preset_for_state).next_back(),
            Some(crate::wled::brain_state_to_wled_preset(
                liva_body_link::BrainState::Idle
            ))
        );
    }
}
