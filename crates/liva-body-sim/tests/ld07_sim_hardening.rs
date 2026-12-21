//! Kiểm thử hồi quy LD07-05 / LD07-01 / LD07-03 cho `liva-sim` (không cần phần cứng).
//!
//! - LD07-05: peer im lặng (không gửi byte nào) không được giữ task/socket vô hạn.
//! - LD07-01: sau khi một lượt trả lời kết thúc tự nhiên, MIC_IN kế tiếp phải mở được lượt mới
//!   mà không cần FLUSH.
//! - LD07-03: chunk SPEAKER_OUT không được vượt trần khung của giao thức.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use liva_body_link::{
    BodyLinkMessage, BrainState, IdentityRole, MAX_SPEAKER_OUT_PAYLOAD_BYTES, MicIn,
    SelfSignedIdentity,
};
use liva_body_sim::{SimClient, SimConfig, SimServer, WavAudio};
use tokio::io::AsyncReadExt;
use tokio::net::TcpStream;

/// Hạn tối đa mong đợi để server đóng peer im lặng (hạn của server là 10 giây).
const SILENT_PEER_CLOSE_DEADLINE: Duration = Duration::from_secs(14);

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

fn fast_config() -> SimConfig {
    SimConfig {
        allow_insecure_loopback_dev: true,
        mic_trigger_frames: 3,
        chunk_pace: Duration::from_millis(5),
        think_delay: Duration::from_millis(10),
        ..SimConfig::default()
    }
}

fn mic_frame(ts: u64) -> BodyLinkMessage {
    BodyLinkMessage::MicIn(MicIn {
        timestamp_ms: ts,
        samples: vec![100i16; 320],
    })
}

/// Mở socket TCP thô, không gửi byte nào, và chờ server đóng kết nối.
async fn assert_silent_peer_gets_closed(addr: SocketAddr) {
    let mut stream = TcpStream::connect(addr).await.expect("connect thô");
    let started = Instant::now();
    let mut buf = [0u8; 64];
    let closed = tokio::time::timeout(SILENT_PEER_CLOSE_DEADLINE, async {
        loop {
            match stream.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "server vẫn giữ socket của peer im lặng sau {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn ld07_05_plaintext_silent_peer_is_closed_after_deadline() {
    let server = SimServer::bind_plaintext_loopback(loopback_ephemeral(), fast_config())
        .await
        .expect("bind plaintext");
    assert_silent_peer_gets_closed(server.local_addr()).await;
    server.stop().await;
}

#[tokio::test]
async fn ld07_05_tls_silent_peer_is_closed_after_deadline() {
    let identity = SelfSignedIdentity::generate("liva-sim-ld07", IdentityRole::Server).unwrap();
    let server = SimServer::bind_tls(loopback_ephemeral(), identity, fast_config())
        .await
        .expect("bind tls");
    assert_silent_peer_gets_closed(server.local_addr()).await;
    server.stop().await;
}

#[tokio::test]
async fn ld07_01_second_turn_starts_without_flush() {
    let server = SimServer::bind_plaintext_loopback(loopback_ephemeral(), fast_config())
        .await
        .expect("bind");
    let mut client = SimClient::connect_plaintext_loopback(server.local_addr(), true)
        .await
        .expect("connect");
    client
        .handshake("cup-ld07-01", "dev-sim-token")
        .await
        .expect("handshake");
    let _ = client.recv_timeout(Duration::from_secs(2)).await.unwrap(); // Idle ban đầu

    // Lượt 1: đủ MIC_IN để kích hoạt, đợi tới State(Idle, "turn_done") của epoch 1.
    for i in 0..3u64 {
        client.send(&mic_frame(i * 20)).await.unwrap();
    }
    loop {
        let env = client.recv_timeout(Duration::from_secs(5)).await.unwrap();
        if let BodyLinkMessage::State(s) = env.message
            && s.state == BrainState::Idle
            && s.detail.as_deref() == Some("turn_done")
        {
            assert_eq!(s.turn_epoch, 1);
            break;
        }
    }
    assert_eq!(server.stats().turns_started, 1);

    // Lượt 2: KHÔNG gửi FLUSH, chỉ gửi thêm MIC_IN.
    tokio::time::sleep(Duration::from_millis(100)).await;
    for i in 3..6u64 {
        client.send(&mic_frame(i * 20)).await.unwrap();
    }

    let mut saw_second_turn_speaking = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let Ok(env) = client.recv_timeout(Duration::from_millis(500)).await else {
            continue;
        };
        if let BodyLinkMessage::State(s) = env.message
            && s.state == BrainState::Speaking
            && s.turn_epoch == 2
        {
            saw_second_turn_speaking = true;
            break;
        }
    }
    assert!(
        saw_second_turn_speaking,
        "lượt 2 không được mở: liva-sim im lặng sau lượt 1 nếu không có FLUSH"
    );
    assert_eq!(server.stats().turns_started, 2);
    server.stop().await;
}

#[tokio::test]
async fn ld07_03_oversized_chunk_config_is_clamped_to_frame_ceiling() {
    // 48 kHz x 2000 ms = 96 000 mẫu/chunk, vượt trần 65 530 mẫu của SPEAKER_OUT.
    let total_samples = 100_000usize;
    let mut cfg = fast_config();
    cfg.chunk_duration_ms = 2000;
    cfg.wav = WavAudio {
        sample_rate: 48_000,
        samples: vec![1000i16; total_samples],
    };
    let server = SimServer::bind_plaintext_loopback(loopback_ephemeral(), cfg)
        .await
        .expect("bind");
    let mut client = SimClient::connect_plaintext_loopback(server.local_addr(), true)
        .await
        .expect("connect");
    client
        .handshake("cup-ld07-03", "dev-sim-token")
        .await
        .expect("handshake");
    let _ = client.recv_timeout(Duration::from_secs(2)).await.unwrap();

    for i in 0..3u64 {
        client.send(&mic_frame(i * 20)).await.unwrap();
    }

    let max_samples = (MAX_SPEAKER_OUT_PAYLOAD_BYTES - 12) / 2;
    let mut received = 0usize;
    let mut finished = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !finished {
        let Ok(env) = client.recv_timeout(Duration::from_millis(500)).await else {
            continue;
        };
        match env.message {
            BodyLinkMessage::SpeakerOut(sp) => {
                assert!(sp.samples.len() <= max_samples);
                received += sp.samples.len();
            }
            BodyLinkMessage::State(s)
                if s.state == BrainState::Idle && s.detail.as_deref() == Some("turn_done") =>
            {
                finished = true;
            }
            _ => {}
        }
    }
    assert!(
        finished,
        "lượt không kết thúc: writer chết câm vì chunk vượt trần khung (đã nhận {received} mẫu)"
    );
    assert_eq!(received, total_samples);
    server.stop().await;
}
