//! Hợp đồng khung nhị phân Body Link v1, kênh điều khiển JSON và hằng số WebSocket cục bộ.

use std::fmt;

use bytes::BytesMut;
use liva_body_link::{
    FrameType, HEADER_BYTES, MAX_PAYLOAD_BYTES, PROTOCOL_VERSION_MAJOR, RawFrame,
};
use serde::{Deserialize, Serialize};

use crate::error::BridgeError;
use crate::outfit::OutfitSelection;

/// Subprotocol WebSocket chuẩn giữa `cup.html` và `liva-cup-bridge` (`QD-CUP-CLIENT`).
pub const WS_SUBPROTOCOL: &str = "liva-cup-v1";

/// Tiền tố subprotocol mang token phiên trong bắt tay WebSocket Phương án A.
///
/// Server chỉ được trả lại [`WS_SUBPROTOCOL`], tuyệt đối không phản hồi tiền tố này.
pub const WS_TOKEN_PREFIX: &str = "liva-token.";

/// Đường dẫn WebSocket chuẩn cho trang web trên cốc.
pub const WS_PATH: &str = "/ws";

/// Kích thước tối đa một khung nhị phân WebSocket (12 byte header + `MAX_PAYLOAD_BYTES`).
pub const MAX_WS_BINARY_FRAME_BYTES: usize = HEADER_BYTES + MAX_PAYLOAD_BYTES;

/// Kích thước tối đa một thông điệp điều khiển JSON trên WebSocket (16 KiB).
pub const MAX_CONTROL_TEXT_BYTES: usize = 16 * 1024;

/// Kích thước tối đa tệp tĩnh phục vụ cho bundle web trên cốc (64 MiB).
pub const MAX_STATIC_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// Số client WebSocket cục bộ tối đa đồng thời theo mặc định.
pub const DEFAULT_MAX_LOCAL_CLIENTS: usize = 2;

/// Trạng thái kết nối chiều ra tới máy chủ LIVA.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Unpaired,
    Connecting,
    Connected,
    Reconnecting,
    Pairing,
}

/// Nguồn kích hoạt mở tạm camera ghép đôi trên Cốc (`QD-K251-CAM-1412`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingCameraSource {
    /// Từ đánh thức cục bộ ("Hey Lyra") theo sau bởi 2 tiếng vỗ tay tách biệt.
    WakeDoubleClap,
    /// Nút trên vòng tay Lyra (đường mở rộng tương lai).
    WristButton,
}

/// Lý do đóng cửa sổ camera ghép đôi hoặc huỷ cửa sổ chờ (`QD-K251-CAM-1412`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingCameraCloseReason {
    /// Hết thời lượng mở tạm camera (`<= 120 s`).
    Timeout,
    /// Cốc vừa chuyển sang trạng thái đã ghép đôi.
    Paired,
    /// Mic vừa bị tắt (nút phần cứng hoặc trạng thái tắt mic).
    MicMuted,
    /// Trang Cốc / người dùng yêu cầu đóng sớm (quét xong QR, đóng nắp che, bấm Huỷ).
    Cancelled,
    /// Hết cửa sổ chờ `5 s` sau từ đánh thức mà không nghe mẫu vỗ tay 2 lần hợp lệ.
    Unarmed,
}

/// Thông điệp điều khiển JSON từ cầu nối gửi xuống trang web (`Bridge -> Web`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeControlEvent {
    Status {
        connection: ConnectionState,
        paired: bool,
        server_host: Option<String>,
        server_port: Option<u16>,
        server_fp: Option<String>,
        attempt: u32,
        backoff_ms: u64,
        #[serde(default)]
        mic_muted: bool,
        /// Cờ khử vọng phần cứng đang quảng bá trong gói `HELLO` của phiên hiện tại (N42 / K132).
        /// Luôn `false` (fail-closed) khi chưa kết nối hoặc không đủ cặp XVF3800.
        #[serde(default)]
        hardware_aec: bool,
        /// Danh sách capability Body Link mà cầu nối quảng bá trong gói `HELLO` của phiên hiện tại.
        #[serde(default)]
        capabilities: Vec<String>,
    },
    PairingResult {
        ok: bool,
        device_id: Option<String>,
        server_fp: Option<String>,
        error_code: Option<String>,
        message: Option<String>,
    },
    Error {
        code: String,
        message: String,
        fatal: bool,
    },
    /// Lệnh uỷ quyền MCP từ `liva-cup-bridge` xuống `cup.html` (`QD-D21-CUP-MCP` Phương án C).
    McpUiRequest {
        req_id: String,
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<serde_json::Value>,
    },
    /// Trạng thái chế độ lệnh ngoại tuyến cục bộ (K109 Phương án A / K252).
    OfflineModeStatus {
        active: bool,
        sidecar_running: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Kết quả thực thi lệnh ngoại tuyến cục bộ gửi lên `cup.html` (hỏi giờ, âm lượng, hẹn giờ — K252).
    OfflineCommandResult {
        /// Loại lệnh: `"get_time"`, `"volume"`, hoặc `"timer"`.
        kind: String,
        ok: bool,
        /// Nội dung tiếng Việt hiển thị hoặc đọc trên trang cốc.
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        spoken_time_hm: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unix_timestamp_secs: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        volume_percent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timer_remaining_secs: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timer_state: Option<String>,
    },
    /// Cầu nối vừa nhận từ đánh thức cục bộ lúc `unpaired` và đang mở cửa sổ chờ vỗ tay (`QD-K251-CAM-1412`).
    PairingCameraArm { ttl_ms: u64 },
    /// Cầu nối đã xác nhận đủ điều kiện mở tạm camera ghép đôi (`<= 120 000 ms`, `QD-K251-CAM-1412`).
    PairingCameraOpen {
        ttl_ms: u64,
        source: PairingCameraSource,
    },
    /// Cầu nối yêu cầu tắt ngay camera ghép đôi hoặc huỷ cửa sổ chờ (`QD-K251-CAM-1412`).
    PairingCameraClose { reason: PairingCameraCloseReason },
    /// Trạng thái chế độ dò từ đánh thức cục bộ (N86 PR 3, KA96).
    WakeModeStatus {
        enabled: bool,
        sidecar_running: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Đã phát hiện từ đánh thức cục bộ khi đang ghép đôi (N86 PR 3, KA96).
    WakeDetected { score: f32 },
    /// Bộ đồ đã nhớ, gửi một lần khi trang (có khai `outfit_v1`) nối vào.
    OutfitMemory { selection: OutfitSelection },
}

/// Lệnh điều khiển JSON từ trang web gửi lên cầu nối (`Web -> Bridge`).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientControlCommand {
    GetStatus,
    PairBegin,
    PairSubmit {
        host: String,
        port: u16,
        code: String,
        #[serde(default)]
        server_fp: Option<String>,
    },
    PairCancel,
    Unpair,
    Reconnect,
    /// Hồi âm uỷ quyền MCP từ `cup.html` gửi trả `liva-cup-bridge` (`QD-D21-CUP-MCP` Phương án C).
    McpUiResponse {
        req_id: String,
        ok: bool,
        #[serde(default)]
        result: Option<serde_json::Value>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        error_code: Option<String>,
    },
    /// `cup.html` báo vừa nghe từ đánh thức cục bộ lúc `unpaired` để mở cửa sổ chờ vỗ tay (`QD-K251-CAM-1412`).
    PairingWakeDetected,
    /// `cup.html` yêu cầu đóng sớm cửa sổ camera ghép đôi (quét xong QR / đóng nắp che / bấm Huỷ).
    PairingCameraCancel,
    /// Khung PCM16LE 16 kHz mono cục bộ mã hoá base64 chỉ dành cho sidecar `liva-cup-wake` (KA96).
    /// Tuyệt đối không bao giờ chuyển tiếp lên kết nối upstream PC / LIVA.
    WakePcm {
        pcm_b64: String,
    },
    /// Trang vừa thay đồ: nhớ hộ để lần mở sau mặc lại.
    OutfitChanged {
        selection: OutfitSelection,
    },
}

impl fmt::Debug for ClientControlCommand {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::GetStatus => f.write_str("GetStatus"),
            Self::PairBegin => f.write_str("PairBegin"),
            Self::PairSubmit {
                host,
                port,
                code: _,
                server_fp,
            } => f
                .debug_struct("PairSubmit")
                .field("host", host)
                .field("port", port)
                .field("code", &"[REDACTED]")
                .field("server_fp", server_fp)
                .finish(),
            Self::PairCancel => f.write_str("PairCancel"),
            Self::Unpair => f.write_str("Unpair"),
            Self::Reconnect => f.write_str("Reconnect"),
            Self::McpUiResponse {
                req_id,
                ok,
                result,
                error: _,
                error_code,
            } => f
                .debug_struct("McpUiResponse")
                .field("req_id", req_id)
                .field("ok", ok)
                .field("error_code", error_code)
                .field("has_result", &result.is_some())
                .finish(),
            Self::PairingWakeDetected => f.write_str("PairingWakeDetected"),
            Self::PairingCameraCancel => f.write_str("PairingCameraCancel"),
            Self::WakePcm { pcm_b64 } => f
                .debug_struct("WakePcm")
                .field("pcm_b64_len", &pcm_b64.len())
                .finish(),
            Self::OutfitChanged { selection } => f
                .debug_struct("OutfitChanged")
                .field("selection", selection)
                .finish(),
        }
    }
}

/// Chỉ các loại khung mà trang web được phép gửi lên LIVA qua cầu nối (`QD-CUP-CLIENT`).
///
/// Kênh `McpMessage` (`0x30`) do chính `liva-cup-bridge` chủ quản (`QD-D21-CUP-MCP` Phương án C),
/// nên không cho phép trang web tự phát khung `MCP_MESSAGE` thô lên LIVA.
pub const fn is_allowed_web_to_liva(ft: FrameType) -> bool {
    matches!(
        ft,
        FrameType::MicIn | FrameType::AckPlaying | FrameType::Presence
    )
}

/// Chỉ các loại khung mà cầu nối chuyển tiếp từ LIVA xuống trang web.
///
/// `McpMessage` (`0x30`) được xử lý trực tiếp tại `CupMcpServer` của cầu nối.
pub const fn is_allowed_liva_to_web(ft: FrameType) -> bool {
    matches!(
        ft,
        FrameType::SpeakerOut
            | FrameType::Flush
            | FrameType::Viseme
            | FrameType::Error
            | FrameType::State
    )
}

/// Kiểm tra khung nhị phân Body Link v1 nguyên bản trước khi chuyển tiếp qua cầu nối.
///
/// Đảm bảo đúng `version = 1`, `flags = 0`, opcode nằm trong allowlist theo chiều tương ứng,
/// và độ dài buffer khớp chính xác `12 + payload_len` đồng thời không vượt trần của opcode.
pub fn validate_relay_frame(raw: &[u8], web_to_liva: bool) -> Result<FrameType, BridgeError> {
    if raw.len() < HEADER_BYTES {
        return Err(BridgeError::Codec(format!(
            "khung quá ngắn ({} byte < header {HEADER_BYTES} byte)",
            raw.len()
        )));
    }
    if raw.len() > MAX_WS_BINARY_FRAME_BYTES {
        return Err(BridgeError::Codec(format!(
            "khung vượt trần ({} > {MAX_WS_BINARY_FRAME_BYTES})",
            raw.len()
        )));
    }

    let version = raw[0];
    if version != PROTOCOL_VERSION_MAJOR {
        return Err(BridgeError::Codec(format!(
            "phiên bản Body Link không hỗ trợ: {version}"
        )));
    }
    let frame_type = FrameType::try_from(raw[1]).map_err(|e| BridgeError::Codec(e.to_string()))?;

    let allowed = if web_to_liva {
        is_allowed_web_to_liva(frame_type)
    } else {
        is_allowed_liva_to_web(frame_type)
    };
    if !allowed {
        return Err(BridgeError::Protocol(format!(
            "khung {:?} không được phép đi theo chiều {}",
            frame_type.as_str(),
            if web_to_liva {
                "web->liva"
            } else {
                "liva->web"
            }
        )));
    }

    let mut copy = BytesMut::from(raw);
    let decoded = RawFrame::decode(&mut copy)
        .map_err(|e| BridgeError::Codec(e.to_string()))?
        .ok_or_else(|| BridgeError::Codec("khung không đủ byte payload".to_string()))?;
    if !copy.is_empty() {
        return Err(BridgeError::Codec(format!(
            "dư {} byte sau kết thúc khung Body Link",
            copy.len()
        )));
    }
    Ok(decoded.frame_type)
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use liva_body_link::{BodyLinkMessage, HeartbeatPacket, encode_envelope};

    use super::*;

    #[test]
    fn allowlist_blocks_hello_and_pairing_from_web() {
        let hello_raw = RawFrame::new(FrameType::Hello, 1, Bytes::from_static(b"{}"))
            .encode()
            .expect("encode hello");
        let err = validate_relay_frame(&hello_raw, true).expect_err("Hello must be blocked");
        assert!(matches!(err, BridgeError::Protocol(_)));

        let pair_raw = RawFrame::new(FrameType::PairStart, 2, Bytes::from_static(b"{}"))
            .encode()
            .expect("encode pair_start");
        let err = validate_relay_frame(&pair_raw, true).expect_err("PairStart must be blocked");
        assert!(matches!(err, BridgeError::Protocol(_)));

        let ping_raw = encode_envelope(
            3,
            &BodyLinkMessage::Ping(HeartbeatPacket {
                nonce: 1,
                timestamp_ms: 10,
            }),
        )
        .expect("encode ping");
        let err = validate_relay_frame(&ping_raw, true).expect_err("Ping must be blocked");
        assert!(matches!(err, BridgeError::Protocol(_)));
    }

    #[test]
    fn allowlist_permits_mic_and_presence_from_web() {
        let mic_raw = RawFrame::new(FrameType::MicIn, 1, Bytes::from_static(&[0u8; 32]))
            .encode()
            .expect("encode mic");
        assert_eq!(
            validate_relay_frame(&mic_raw, true).expect("MicIn allowed"),
            FrameType::MicIn
        );

        let speaker_raw = RawFrame::new(FrameType::SpeakerOut, 4, Bytes::from_static(&[0u8; 32]))
            .encode()
            .expect("encode speaker");
        assert_eq!(
            validate_relay_frame(&speaker_raw, false).expect("SpeakerOut allowed downstream"),
            FrameType::SpeakerOut
        );
        assert!(validate_relay_frame(&speaker_raw, true).is_err());
    }

    #[test]
    fn client_command_debug_redacts_pairing_code() {
        let cmd = ClientControlCommand::PairSubmit {
            host: "192.168.1.50".to_string(),
            port: 9443,
            code: "482-915".to_string(),
            server_fp: None,
        };
        let rendered = format!("{cmd:?}");
        assert!(!rendered.contains("482-915"));
        assert!(!rendered.contains("482915"));
        assert!(rendered.contains("[REDACTED]"));
    }

    #[test]
    fn mcp_message_blocked_from_raw_relay_and_ui_control_roundtrips() {
        let mcp_raw = RawFrame::new(
            FrameType::McpMessage,
            9,
            Bytes::from_static(br#"{"jsonrpc":"2.0","id":"1","method":"ping"}"#),
        )
        .encode()
        .expect("encode mcp");
        assert!(validate_relay_frame(&mcp_raw, true).is_err());
        assert!(validate_relay_frame(&mcp_raw, false).is_err());

        let req = BridgeControlEvent::McpUiRequest {
            req_id: "r1".into(),
            action: "set_expression".into(),
            params: Some(serde_json::json!({ "emotion": "happy" })),
        };
        let req_json = serde_json::to_string(&req).unwrap();
        assert!(req_json.contains(r#""type":"mcp_ui_request""#));

        let resp_json = r#"{"type":"mcp_ui_response","req_id":"r1","ok":true,"result":{"data":"SECRET_BASE64"}}"#;
        let parsed: ClientControlCommand = serde_json::from_str(resp_json).unwrap();
        let dbg = format!("{parsed:?}");
        assert!(!dbg.contains("SECRET_BASE64"));
        assert!(dbg.contains("has_result: true"));
    }

    #[test]
    fn mic_status_blocked_from_web_relay_in_both_directions() {
        let mic_status_raw = RawFrame::new(
            FrameType::MicStatus,
            10,
            Bytes::from_static(br#"{"mic_muted":false,"seq":1}"#),
        )
        .encode()
        .expect("encode mic_status");
        assert!(
            validate_relay_frame(&mic_status_raw, true).is_err(),
            "trang web tuyệt đối không được tự phát khung MIC_STATUS giả mạo trạng thái phần cứng"
        );
        assert!(validate_relay_frame(&mic_status_raw, false).is_err());
    }

    #[test]
    fn status_event_serializes_hardware_aec_and_deserializes_legacy_json() {
        let ev = BridgeControlEvent::Status {
            connection: ConnectionState::Connected,
            paired: true,
            server_host: Some("192.168.1.50".into()),
            server_port: Some(9443),
            server_fp: Some("aa:bb".into()),
            attempt: 0,
            backoff_ms: 0,
            mic_muted: false,
            hardware_aec: true,
            capabilities: vec!["mic_in".into(), "hardware_aec".into()],
        };
        let encoded = serde_json::to_string(&ev).expect("serialize status");
        assert!(encoded.contains(r#""hardware_aec":true"#));
        assert!(encoded.contains(r#""capabilities":["mic_in","hardware_aec"]"#));
        let roundtrip: BridgeControlEvent = serde_json::from_str(&encoded).expect("roundtrip");
        assert_eq!(roundtrip, ev);

        // Tương thích ngược: JSON đời cũ thiếu `hardware_aec` và `capabilities` phải fail-closed về false / []
        let legacy_json = r#"{"type":"status","connection":"connected","paired":true,"server_host":"127.0.0.1","server_port":9443,"server_fp":"aa","attempt":0,"backoff_ms":0,"mic_muted":false}"#;
        let parsed: BridgeControlEvent = serde_json::from_str(legacy_json).expect("legacy status");
        match parsed {
            BridgeControlEvent::Status {
                hardware_aec,
                capabilities,
                ..
            } => {
                assert!(!hardware_aec);
                assert!(capabilities.is_empty());
            }
            other => panic!("kỳ vọng Status, nhận {other:?}"),
        }
    }

    #[test]
    fn k251_pairing_camera_events_and_commands_match_locked_json_contract() {
        let arm = BridgeControlEvent::PairingCameraArm { ttl_ms: 5_000 };
        assert_eq!(
            serde_json::to_string(&arm).unwrap(),
            r#"{"type":"pairing_camera_arm","ttl_ms":5000}"#
        );

        let open_clap = BridgeControlEvent::PairingCameraOpen {
            ttl_ms: 120_000,
            source: PairingCameraSource::WakeDoubleClap,
        };
        assert_eq!(
            serde_json::to_string(&open_clap).unwrap(),
            r#"{"type":"pairing_camera_open","ttl_ms":120000,"source":"wake_double_clap"}"#
        );

        let open_wrist = BridgeControlEvent::PairingCameraOpen {
            ttl_ms: 120_000,
            source: PairingCameraSource::WristButton,
        };
        assert_eq!(
            serde_json::to_string(&open_wrist).unwrap(),
            r#"{"type":"pairing_camera_open","ttl_ms":120000,"source":"wrist_button"}"#
        );

        for (reason, wire) in [
            (PairingCameraCloseReason::Timeout, "timeout"),
            (PairingCameraCloseReason::Paired, "paired"),
            (PairingCameraCloseReason::MicMuted, "mic_muted"),
            (PairingCameraCloseReason::Cancelled, "cancelled"),
            (PairingCameraCloseReason::Unarmed, "unarmed"),
        ] {
            let ev = BridgeControlEvent::PairingCameraClose { reason };
            assert_eq!(
                serde_json::to_string(&ev).unwrap(),
                format!(r#"{{"type":"pairing_camera_close","reason":"{wire}"}}"#)
            );
        }

        // Fail-closed: từ chối source hoặc reason không thuộc hợp đồng.
        assert!(
            serde_json::from_str::<BridgeControlEvent>(
                r#"{"type":"pairing_camera_open","ttl_ms":1000,"source":"remote_lan"}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<BridgeControlEvent>(
                r#"{"type":"pairing_camera_close","reason":"unknown_reason"}"#
            )
            .is_err()
        );

        assert_eq!(
            serde_json::from_str::<ClientControlCommand>(r#"{"type":"pairing_wake_detected"}"#)
                .unwrap(),
            ClientControlCommand::PairingWakeDetected
        );
        assert_eq!(
            serde_json::from_str::<ClientControlCommand>(r#"{"type":"pairing_camera_cancel"}"#)
                .unwrap(),
            ClientControlCommand::PairingCameraCancel
        );
    }

    #[test]
    fn ka96_wake_events_and_pcm_command_roundtrip_and_redact_audio() {
        let status = BridgeControlEvent::WakeModeStatus {
            enabled: true,
            sidecar_running: false,
            reason: Some("mic_muted".into()),
        };
        let s_json = serde_json::to_string(&status).unwrap();
        assert_eq!(
            s_json,
            r#"{"type":"wake_mode_status","enabled":true,"sidecar_running":false,"reason":"mic_muted"}"#
        );
        assert_eq!(
            serde_json::from_str::<BridgeControlEvent>(&s_json).unwrap(),
            status
        );

        let wake = BridgeControlEvent::WakeDetected { score: 0.75 };
        let w_json = serde_json::to_string(&wake).unwrap();
        assert_eq!(w_json, r#"{"type":"wake_detected","score":0.75}"#);
        assert_eq!(
            serde_json::from_str::<BridgeControlEvent>(&w_json).unwrap(),
            wake
        );

        let pcm_cmd: ClientControlCommand =
            serde_json::from_str(r#"{"type":"wake_pcm","pcm_b64":"AQIDBA=="}"#).unwrap();
        let dbg = format!("{pcm_cmd:?}");
        assert!(!dbg.contains("AQIDBA=="));
        assert!(dbg.contains("pcm_b64_len: 8"));
    }
}
