//! Kiểm thử định lượng TPR/FPR và bảo mật end-to-end cho cổng camera ghép đôi `K251` (`QD-K251-CAM-1412`).
//!
//! Phủ đầy đủ phác đồ đo bắt buộc ở Bước 2:
//! 1. **TPR (`>= 90%`)** trên 36 tổ hợp tổng hợp tất định:
//!    4 khoảng cách (`200 / 350 / 500 / 650 ms`) × 3 mức âm lượng (`-6 / -12 / -18 dBFS`)
//!    × 3 nền nhiễu (phòng yên tĩnh, nhiễu hồng `-25 dBFS`, nhiễu nền trầm quạt `-20 dBFS`).
//! 2. **FPR ngoài cửa sổ wake (`= 0%`)**: phát 30 chuỗi vỗ tay đôi rõ nét ở trạng thái `Idle` → 0 lần mở.
//! 3. **FPR trong cửa sổ wake (`<= 2%`)**: 100 đoạn thử 5 s (500 s tổng) phủ 5 loại nhiễu:
//!    (a) giọng nói mô phỏng nhiều âm tiết, (b) gõ phím cơ liên thanh, (c) đóng cửa / đập bàn trầm,
//!    (d) vỗ tay đơn lẻ & sai khoảng cách (`90 ms` / `950 ms`), (e) tiếng ho / kéo ghế kéo dài.
//! 4. **An ninh end-to-end qua WebSocket loopback thật của `BridgeServer`:**
//!    - `unpaired` + `!mic_muted`: `PairingWakeDetected` → `PairingCameraArm` → `MIC_IN` vỗ tay 2 cái → `PairingCameraOpen(wake_double_clap)` → `PairingCameraCancel` → `PairingCameraClose(cancelled)` + khoá cooldown.
//!    - Hết hạn tự đóng: `Unarmed` sau `arm_window_ms` và `Timeout` sau `camera_ttl_ms`.
//!    - `mic_muted = true` (bấm nút tắt mic vật lý): 0 mở, và đang mở bị đóng ngay với `reason: "mic_muted"`.
//!    - `paired = true`: 0 mở qua cả wake+clap lẫn `wrist_button`.
//!    - Đường mở rộng vòng tay (`wrist_button`): phát `PairingCameraOpen { source: WristButton }`.

use std::f64::consts::PI;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use liva_body_link::{BodyLinkMessage, IdentityRole, MicIn, SelfSignedIdentity, encode_envelope};
use liva_cup_bridge::{
    BridgeConfig, BridgeControlEvent, BridgeServer, BridgeStore, ClientControlCommand,
    ConnectionState, DoubleClapDetector, MockMuteButtonHandle, PAIR_CLAP_SAMPLE_RATE_HZ,
    PairedServerRecord, PairingCameraCloseReason, PairingCameraGate, PairingCameraSource,
    PairingClapConfig, PairingGateContext, PairingGateState, WS_PATH,
};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::client_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::client::{Request, generate_key};
use zeroize::Zeroizing;

// ── Bộ sinh âm thanh tổng hợp tất định (0 ghi âm thật, 100% tái lặp) ─────────

struct DetRng(u64);

impl DetRng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_signed(&mut self) -> f64 {
        let u = (self.next_u64() >> 11) as f64 / ((1u64 << 53) as f64);
        u * 2.0 - 1.0
    }
}

struct SimpleBiquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl SimpleBiquad {
    fn bandpass(sr: f64, center_hz: f64, q: f64) -> Self {
        let w0 = 2.0 * PI * center_hz / sr;
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: alpha / a0,
            b1: 0.0,
            b2: -alpha / a0,
            a1: (-2.0 * w0.cos()) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn lowpass(sr: f64, cutoff_hz: f64, q: f64) -> Self {
        let w0 = 2.0 * PI * cutoff_hz / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) * 0.5) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

fn db_to_linear(db: f64) -> f64 {
    10.0_f64.powf(db / 20.0)
}

fn quantize_i16(samples: &[f64]) -> Vec<i16> {
    samples
        .iter()
        .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16)
        .collect()
}

fn i16_to_le_bytes(samples: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

/// Tạo nhiễu hồng Paul Kellet (ổn định) theo mức RMS dBFS mục tiêu.
fn add_pink_noise_rms(buf: &mut [f64], rms_dbfs: f64, seed: u64) {
    let mut rng = DetRng::new(seed);
    let mut b0 = 0.0;
    let mut b1 = 0.0;
    let mut b2 = 0.0;
    let mut raw = vec![0.0_f64; buf.len()];
    let mut sq_sum = 0.0_f64;
    for slot in &mut raw {
        let white = rng.next_signed();
        b0 = 0.99765 * b0 + white * 0.0990460;
        b1 = 0.96300 * b1 + white * 0.2965164;
        b2 = 0.57000 * b2 + white * 1.0526913;
        let pink = b0 + b1 + b2 + white * 0.1848;
        *slot = pink;
        sq_sum += pink * pink;
    }
    let cur_rms = (sq_sum / raw.len().max(1) as f64).sqrt().max(1e-9);
    let gain = db_to_linear(rms_dbfs) / cur_rms;
    for (dst, v) in buf.iter_mut().zip(raw) {
        *dst += v * gain;
    }
}

/// Tạo nhiễu hồng chuẩn hoá theo biên độ đỉnh (`peak_dbfs`, ví dụ `-25 dBFS` peak ≈ `-36 dBFS` RMS — phòng sinh hoạt).
fn add_pink_noise_peak(buf: &mut [f64], peak_dbfs: f64, seed: u64) {
    let mut rng = DetRng::new(seed);
    let mut b0 = 0.0;
    let mut b1 = 0.0;
    let mut b2 = 0.0;
    let mut raw = vec![0.0_f64; buf.len()];
    let mut max_abs = 1e-9_f64;
    for slot in &mut raw {
        let white = rng.next_signed();
        b0 = 0.99765 * b0 + white * 0.0990460;
        b1 = 0.96300 * b1 + white * 0.2965164;
        b2 = 0.57000 * b2 + white * 1.0526913;
        let pink = b0 + b1 + b2 + white * 0.1848;
        *slot = pink;
        max_abs = max_abs.max(pink.abs());
    }
    let gain = db_to_linear(peak_dbfs) / max_abs;
    for (dst, v) in buf.iter_mut().zip(raw) {
        *dst += v * gain;
    }
}

/// Tạo nhiễu nền quạt/phòng trầm (< 350 Hz) theo mức RMS dBFS mục tiêu.
fn add_low_fan_noise(buf: &mut [f64], rms_dbfs: f64, seed: u64) {
    let sr = f64::from(PAIR_CLAP_SAMPLE_RATE_HZ);
    let mut rng = DetRng::new(seed);
    let mut lp = SimpleBiquad::lowpass(sr, 260.0, 0.707);
    let mut raw = vec![0.0_f64; buf.len()];
    let mut sq_sum = 0.0_f64;
    for (i, slot) in raw.iter_mut().enumerate() {
        let t = i as f64 / sr;
        let hum = 0.4 * (2.0 * PI * 100.0 * t).sin() + 0.25 * (2.0 * PI * 150.0 * t).sin();
        let v = lp.process(rng.next_signed()) + hum * 0.2;
        *slot = v;
        sq_sum += v * v;
    }
    let cur_rms = (sq_sum / raw.len().max(1) as f64).sqrt().max(1e-9);
    let gain = db_to_linear(rms_dbfs) / cur_rms;
    for (dst, v) in buf.iter_mut().zip(raw) {
        *dst += v * gain;
    }
}

/// Cộng một tiếng vỗ tay thực tế (dải 1.1–3.8 kHz, tăng nhanh ~1–2 ms, tắt hàm mũ ~12–18 ms + phản xạ phòng nhẹ).
fn add_clap(buf: &mut [f64], start_ms: usize, peak_dbfs: f64, seed: u64) {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let start = start_ms * sr / 1000;
    let dur = 50 * sr / 1000; // 50 ms
    let mut rng = DetRng::new(seed);
    let mut bp1 = SimpleBiquad::bandpass(sr as f64, 1_850.0, 0.9);
    let mut bp2 = SimpleBiquad::bandpass(sr as f64, 3_100.0, 1.1);
    let mut raw = Vec::with_capacity(dur);
    let mut max_v = 1e-9_f64;
    for i in 0..dur {
        let t = i as f64 / sr as f64;
        // Hai phản xạ bàn tay sát nhau (0 ms và 4 ms) mô phỏng tiếng vỗ tay tự nhiên.
        let env_main = (-t / 0.011).exp() * (1.0 - (-t / 0.0012).exp());
        let env_echo = if t >= 0.004 {
            0.35 * (-(t - 0.004) / 0.012).exp()
        } else {
            0.0
        };
        let n = rng.next_signed();
        let shaped = (bp1.process(n) + 0.65 * bp2.process(n)) * (env_main + env_echo);
        max_v = max_v.max(shaped.abs());
        raw.push(shaped);
    }
    let amp = db_to_linear(peak_dbfs);
    for (i, v) in raw.into_iter().enumerate() {
        if start + i < buf.len() {
            buf[start + i] += (v / max_v) * amp;
        }
    }
}

/// Giả lập đoạn giọng nói 5 s (nhiều âm tiết 140–280 ms, fundamental 140–240 Hz + formant 700/1800 Hz).
fn synth_speech_5s(seed: u64) -> Vec<i16> {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 5];
    add_pink_noise_rms(&mut buf, -38.0, seed ^ 0xA1);
    let mut rng = DetRng::new(seed);
    let mut bp_f1 = SimpleBiquad::bandpass(sr as f64, 520.0, 3.0);
    let mut bp_f2 = SimpleBiquad::bandpass(sr as f64, 1_750.0, 3.5);
    let mut cursor_ms = 200_usize;
    while cursor_ms + 300 < 4_800 {
        let syl_ms = 150 + (rng.next_u64() as usize % 150); // 150..300 ms
        let start = cursor_ms * sr / 1000;
        let len = syl_ms * sr / 1000;
        let f0 = 135.0 + (rng.next_u64() % 110) as f64;
        let amp = db_to_linear(-14.0 - (rng.next_u64() % 8) as f64);
        for i in 0..len {
            let t = i as f64 / sr as f64;
            let u = i as f64 / len as f64;
            let env = (PI * u).sin().powf(0.8);
            let glottal = (2.0 * PI * f0 * t).sin()
                + 0.55 * (2.0 * PI * 2.0 * f0 * t).sin()
                + 0.35 * (2.0 * PI * 3.0 * f0 * t).sin()
                + 0.12 * rng.next_signed();
            let voiced = 0.85 * bp_f1.process(glottal) + 0.35 * bp_f2.process(glottal);
            if start + i < buf.len() {
                buf[start + i] += voiced * env * amp * 2.4;
            }
        }
        cursor_ms += syl_ms + 70 + (rng.next_u64() as usize % 140);
    }
    quantize_i16(&buf)
}

/// Giả lập gõ phím cơ 5 s (xung click rất ngắn ~1.2 ms lặp liên thanh 70–140 ms).
fn synth_typing_5s(seed: u64) -> Vec<i16> {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 5];
    add_pink_noise_rms(&mut buf, -40.0, seed ^ 0xB2);
    let mut rng = DetRng::new(seed);
    let mut cursor_ms = 180_usize;
    while cursor_ms + 120 < 4_850 {
        let start = cursor_ms * sr / 1000;
        let click_len = 22; // ~1.375 ms rất hẹp
        let amp = db_to_linear(-15.0 - (rng.next_u64() % 10) as f64);
        for i in 0..click_len {
            let t = i as f64 / sr as f64;
            let env = (-t / 0.00045).exp();
            let v = (2.0 * PI * 3_400.0 * t).sin() * 0.6 + rng.next_signed() * 0.4;
            if start + i < buf.len() {
                buf[start + i] += v * env * amp;
            }
        }
        // Nhịp gõ phím thực tế 75–155 ms (hoặc đôi lúc 220 ms nhưng vẫn siêu hẹp < 1.5 ms).
        cursor_ms += 75 + (rng.next_u64() as usize % 90);
    }
    quantize_i16(&buf)
}

/// Giả lập tiếng đóng cửa / đập bàn trầm 5 s (1 hoặc 2 phát, năng lượng chủ yếu 60–320 Hz).
fn synth_door_slam_5s(seed: u64) -> Vec<i16> {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 5];
    add_pink_noise_rms(&mut buf, -40.0, seed ^ 0xC3);
    let mut rng = DetRng::new(seed);
    let mut lp = SimpleBiquad::lowpass(sr as f64, 240.0, 0.8);
    let events: &[usize] = if seed.is_multiple_of(2) {
        &[1_100]
    } else {
        &[900, 1_300]
    };
    for &start_ms in events {
        let start = start_ms * sr / 1000;
        let dur = 110 * sr / 1000;
        let amp = db_to_linear(-7.0 - (rng.next_u64() % 6) as f64);
        let mut raw = Vec::with_capacity(dur);
        let mut max_v = 1e-9_f64;
        for i in 0..dur {
            let t = i as f64 / sr as f64;
            let env = (-t / 0.032).exp();
            let thud = lp.process(rng.next_signed()) * 2.5
                + 0.7 * (2.0 * PI * 95.0 * t).sin()
                + 0.4 * (2.0 * PI * 165.0 * t).sin();
            let v = thud * env;
            max_v = max_v.max(v.abs());
            raw.push(v);
        }
        for (i, v) in raw.into_iter().enumerate() {
            if start + i < buf.len() {
                buf[start + i] += (v / max_v) * amp;
            }
        }
    }
    quantize_i16(&buf)
}

/// Giả lập tiếng vỗ tay ĐƠN LẺ (1 cái) hoặc 2 cái sai khoảng cách (`90 ms` quá sát / `950 ms` quá xa).
fn synth_single_or_bad_gap_clap_5s(seed: u64) -> Vec<i16> {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 5];
    add_pink_noise_rms(&mut buf, -35.0, seed ^ 0xD4);
    let peak = -10.0 - (seed % 8) as f64;
    match seed % 3 {
        0 => {
            // Đúng 1 tiếng vỗ tay đơn lẻ.
            add_clap(&mut buf, 1_400, peak, seed + 1);
        }
        1 => {
            // Quá sát (90 ms < 180 ms).
            add_clap(&mut buf, 1_400, peak, seed + 1);
            add_clap(&mut buf, 1_490, peak, seed + 2);
        }
        _ => {
            // Quá xa (980 ms > 700 ms).
            add_clap(&mut buf, 1_000, peak, seed + 1);
            add_clap(&mut buf, 1_980, peak, seed + 2);
        }
    }
    quantize_i16(&buf)
}

/// Giả lập tiếng ho / kéo ghế kéo dài 5 s (đuôi năng lượng 180–320 ms > 90 ms).
fn synth_cough_or_chair_drag_5s(seed: u64) -> Vec<i16> {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 5];
    add_pink_noise_rms(&mut buf, -36.0, seed ^ 0xE5);
    let mut rng = DetRng::new(seed);
    let mut bp = SimpleBiquad::bandpass(sr as f64, 1_600.0, 1.0);
    for &start_ms in &[900_usize, 1_450_usize] {
        let start = start_ms * sr / 1000;
        let dur = (200 + (seed as usize % 100)) * sr / 1000; // 200..300 ms
        let amp = db_to_linear(-10.0 - (seed % 6) as f64);
        let mut raw = Vec::with_capacity(dur);
        let mut max_v = 1e-9_f64;
        for i in 0..dur {
            let u = i as f64 / dur as f64;
            // Hình bao kéo dài duy trì > 50% năng lượng trong hơn 150 ms.
            let env = if u < 0.15 {
                u / 0.15
            } else if u < 0.78 {
                0.85 + 0.15 * (u * 12.0).sin()
            } else {
                (1.0 - u) / 0.22
            };
            let v = bp.process(rng.next_signed()) * env;
            max_v = max_v.max(v.abs());
            raw.push(v);
        }
        for (i, v) in raw.into_iter().enumerate() {
            if start + i < buf.len() {
                buf[start + i] += (v / max_v) * amp;
            }
        }
    }
    quantize_i16(&buf)
}

// ── 1. Đo TPR trên 36 tổ hợp tất định (>= 90%) ───────────────────────────────

#[test]
fn k251_benchmark_double_clap_tpr_at_least_90_percent() {
    let gaps_ms = [200_u64, 350, 500, 650];
    let volumes_dbfs = [-6.0_f64, -12.0, -18.0];
    let noise_modes = ["quiet", "pink_peak_-25dbfs", "low_fan_rms_-20dbfs"];

    let mut total = 0_usize;
    let mut hits = 0_usize;
    let mut missed = Vec::new();

    for (gi, &gap) in gaps_ms.iter().enumerate() {
        for (vi, &vol) in volumes_dbfs.iter().enumerate() {
            for (ni, &noise) in noise_modes.iter().enumerate() {
                total += 1;
                let seed = 10_000 + (gi as u64) * 100 + (vi as u64) * 10 + (ni as u64);
                let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
                let mut buf = vec![0.0_f64; sr * 3]; // 3 s (700 ms nền + 2 tiếng vỗ + dư)
                match noise {
                    "quiet" => add_pink_noise_rms(&mut buf, -55.0, seed ^ 1),
                    "pink_peak_-25dbfs" => add_pink_noise_peak(&mut buf, -25.0, seed ^ 2),
                    "low_fan_rms_-20dbfs" => add_low_fan_noise(&mut buf, -20.0, seed ^ 3),
                    _ => unreachable!(),
                }
                add_clap(&mut buf, 700, vol, seed + 101);
                add_clap(&mut buf, 700 + gap as usize, vol, seed + 202);
                let pcm = quantize_i16(&buf);

                let mut det = DoubleClapDetector::new(PairingClapConfig::default());
                let mut fired = false;
                // Đẩy từng gói 20 ms (320 mẫu) đúng như khung WebSocket thực tế.
                for chunk in pcm.chunks(320) {
                    if det.push_samples_i16(chunk) {
                        fired = true;
                        break;
                    }
                }
                if fired {
                    hits += 1;
                } else {
                    missed.push(format!("gap={gap}ms vol={vol}dBFS noise={noise}"));
                }
            }
        }
    }

    assert!(total >= 30, "phác đồ yêu cầu tối thiểu 30 tổ hợp");
    let tpr = (hits as f64) * 100.0 / (total as f64);
    eprintln!("K251 TPR = {hits}/{total} ({tpr:.2}%), missed={missed:?}");
    assert!(
        tpr >= 90.0,
        "TPR phải >= 90%, đo được {hits}/{total} ({tpr:.2}%), missed={missed:?}"
    );

    // Kiểm chứng bổ sung nền nhiễu hồng cực ồn (RMS -25 dBFS, đỉnh nền ~ -13 dBFS) với vỗ tay rõ (-6 dBFS).
    let mut loud_hits = 0_usize;
    for (gi, &gap) in gaps_ms.iter().enumerate() {
        let seed = 15_000 + gi as u64;
        let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
        let mut buf = vec![0.0_f64; sr * 3];
        add_pink_noise_rms(&mut buf, -25.0, seed ^ 7);
        add_clap(&mut buf, 700, -6.0, seed + 101);
        add_clap(&mut buf, 700 + gap as usize, -6.0, seed + 202);
        let pcm = quantize_i16(&buf);
        let mut det = DoubleClapDetector::new(PairingClapConfig::default());
        if pcm.chunks(320).any(|c| det.push_samples_i16(c)) {
            loud_hits += 1;
        }
    }
    eprintln!("K251 loud-pink-RMS-25dBFS @ -6dBFS = {loud_hits}/4");
    assert_eq!(
        loud_hits, 4,
        "vỗ tay -6 dBFS trên nhiễu hồng RMS -25 dBFS phải đạt 4/4"
    );
}

// ── 2. Đo FPR ngoài cửa sổ wake (= 0%) & trong cửa sổ wake (<= 2%) ──────────

#[test]
fn k251_benchmark_fpr_zero_outside_window_and_at_most_2_percent_inside_window() {
    let unpaired = PairingGateContext {
        connection: ConnectionState::Unpaired,
        paired: false,
        mic_muted: false,
    };

    // (A) Ngoài cửa sổ wake (Idle): 30 lượt vỗ tay đôi rõ nét -> tuyệt đối 0 lần mở (FPR = 0%).
    let mut gate = PairingCameraGate::new(PairingClapConfig::default());
    let mut outside_false_opens = 0_usize;
    for i in 0..30_u64 {
        let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
        let mut buf = vec![0.0_f64; sr * 2];
        add_clap(&mut buf, 400, -8.0, 20_000 + i * 2);
        add_clap(&mut buf, 750, -8.0, 20_001 + i * 2);
        let bytes = i16_to_le_bytes(&quantize_i16(&buf));
        if gate
            .on_audio_pcm16_le(unpaired, &bytes, 1_000 + i * 2_500)
            .is_some()
        {
            outside_false_opens += 1;
        }
    }
    assert_eq!(outside_false_opens, 0, "FPR ngoài cửa sổ wake PHẢI bằng 0%");
    assert_eq!(gate.state(), PairingGateState::Idle);

    // (B) Trong cửa sổ wake 5 s (Armed): 100 đoạn thử 5 s (20 đoạn × 5 lớp nhiễu khó).
    let mut inside_trials = 0_usize;
    let mut inside_false_opens = 0_usize;
    let mut false_cases = Vec::new();

    for class_idx in 0..5_usize {
        for trial in 0..20_u64 {
            inside_trials += 1;
            let seed = 50_000 + (class_idx as u64) * 1_000 + trial;
            let (label, pcm) = match class_idx {
                0 => ("speech", synth_speech_5s(seed)),
                1 => ("typing", synth_typing_5s(seed)),
                2 => ("door_slam", synth_door_slam_5s(seed)),
                3 => ("single_or_bad_gap", synth_single_or_bad_gap_clap_5s(seed)),
                _ => ("cough_or_chair", synth_cough_or_chair_drag_5s(seed)),
            };

            let mut trial_gate = PairingCameraGate::new(PairingClapConfig::default());
            assert_eq!(
                trial_gate.on_wake_detected(unpaired, 1_000),
                Some(BridgeControlEvent::PairingCameraArm { ttl_ms: 5_000 })
            );

            let mut opened = false;
            let mut t_ms = 1_000_u64;
            for chunk in pcm.chunks(320) {
                t_ms += 20;
                let ev = trial_gate.on_audio_pcm16_le(unpaired, &i16_to_le_bytes(chunk), t_ms);
                if matches!(ev, Some(BridgeControlEvent::PairingCameraOpen { .. })) {
                    opened = true;
                    break;
                }
            }
            if opened {
                inside_false_opens += 1;
                false_cases.push(format!("{label}#{trial}"));
            }
        }
    }

    let fpr_pct = (inside_false_opens as f64) * 100.0 / (inside_trials as f64);
    eprintln!(
        "K251 FPR inside wake window = {inside_false_opens}/{inside_trials} ({fpr_pct:.2}%), cases={false_cases:?}"
    );
    assert!(
        fpr_pct <= 2.0,
        "FPR trong cửa sổ wake phải <= 2%, đo được {inside_false_opens}/{inside_trials} ({fpr_pct:.2}%), cases={false_cases:?}"
    );
}

// ── 3. Kiểm thử tích hợp WebSocket thật trên BridgeServer (fail-closed) ──────

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

async fn connect_ws(
    addr: SocketAddr,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<TcpStream> {
    let uri = format!("ws://127.0.0.1:{}{WS_PATH}", addr.port());
    let host = format!("127.0.0.1:{}", addr.port());
    let req = Request::builder()
        .uri(uri)
        .header("Host", host)
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .header("Sec-WebSocket-Key", generate_key())
        .header("Sec-WebSocket-Version", "13")
        .header("Authorization", format!("Bearer {token}"))
        .body(())
        .expect("build ws request");
    let stream = TcpStream::connect(addr).await.expect("connect ws tcp");
    let (ws, _) = client_async_with_config(req, stream, None)
        .await
        .expect("ws handshake");
    ws
}

async fn recv_control_until<F>(
    ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>,
    label: &str,
    mut pred: F,
) -> BridgeControlEvent
where
    F: FnMut(&BridgeControlEvent) -> bool,
{
    timeout(Duration::from_secs(5), async {
        while let Some(msg) = ws.next().await {
            if let Ok(Message::Text(txt)) = msg
                && let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt)
                && pred(&ev)
            {
                return ev;
            }
        }
        panic!("WS đóng trước khi nhận BridgeControlEvent ({label})");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout chờ BridgeControlEvent ({label})"))
}

async fn assert_no_pairing_camera_event(
    ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>,
    wait: Duration,
) {
    let res = timeout(wait, async {
        while let Some(msg) = ws.next().await {
            if let Ok(Message::Text(txt)) = msg
                && let Ok(ev) = serde_json::from_str::<BridgeControlEvent>(&txt)
                && matches!(
                    ev,
                    BridgeControlEvent::PairingCameraArm { .. }
                        | BridgeControlEvent::PairingCameraOpen { .. }
                )
            {
                return Some(ev);
            }
        }
        None
    })
    .await;
    if let Ok(Some(ev)) = res {
        panic!("KHÔNG được phép phát sự kiện mở/arm camera ghép đôi, nhưng nhận: {ev:?}");
    }
}

async fn send_double_clap_mic_frames(
    ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>,
    start_seq: u32,
) {
    let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
    let mut buf = vec![0.0_f64; sr * 2];
    add_pink_noise_rms(&mut buf, -50.0, 77_001);
    add_clap(&mut buf, 400, -10.0, 77_002);
    add_clap(&mut buf, 750, -10.0, 77_003);
    let pcm = quantize_i16(&buf);
    for (idx, chunk) in pcm.chunks(320).enumerate() {
        let raw = encode_envelope(
            start_seq + idx as u32,
            &BodyLinkMessage::MicIn(MicIn {
                timestamp_ms: (idx as u64) * 20,
                samples: chunk.to_vec(),
            }),
        )
        .expect("encode mic_in");
        ws.send(Message::Binary(raw.to_vec()))
            .await
            .expect("send mic_in");
    }
}

#[tokio::test]
async fn k251_e2e_ws_wake_double_clap_opens_cancels_respects_mute_and_wrist_button() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (btn_reader, btn_handle) = MockMuteButtonHandle::channel();

    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: tmp.path().join("state"),
        mute_debounce: Duration::from_millis(5),
        pairing_camera: PairingClapConfig {
            arm_window_ms: 5_000,
            camera_ttl_ms: 120_000,
            cooldown_ms: 150,
            ..PairingClapConfig::default()
        },
        ..BridgeConfig::default()
    };
    let bridge = BridgeServer::start_with_mute_button(cfg, Some(Box::new(btn_reader)))
        .await
        .expect("start bridge");

    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    // Nhận Status ban đầu (Unpaired, !mic_muted).
    let st = recv_control_until(&mut ws, "initial_status", |ev| {
        matches!(ev, BridgeControlEvent::Status { .. })
    })
    .await;
    assert!(matches!(
        st,
        BridgeControlEvent::Status {
            connection: ConnectionState::Unpaired,
            paired: false,
            mic_muted: false,
            ..
        }
    ));

    // 1) Trước khi có wake: gửi 2 tiếng vỗ tay -> tuyệt đối không có sự kiện arm/open.
    send_double_clap_mic_frames(&mut ws, 1).await;
    assert_no_pairing_camera_event(&mut ws, Duration::from_millis(200)).await;

    // 2) Gửi PairingWakeDetected -> nhận PairingCameraArm { ttl_ms: 5000 }.
    let wake_json = serde_json::to_string(&ClientControlCommand::PairingWakeDetected).unwrap();
    ws.send(Message::Text(wake_json.clone())).await.unwrap();
    let arm_ev = recv_control_until(&mut ws, "arm_after_wake", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraArm { .. })
    })
    .await;
    assert_eq!(
        arm_ev,
        BridgeControlEvent::PairingCameraArm { ttl_ms: 5_000 }
    );

    // 3) Gửi khung MIC_IN chứa 2 tiếng vỗ tay -> nhận PairingCameraOpen(wake_double_clap).
    send_double_clap_mic_frames(&mut ws, 200).await;
    let open_ev = recv_control_until(&mut ws, "open_after_double_clap", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraOpen { .. })
    })
    .await;
    assert_eq!(
        open_ev,
        BridgeControlEvent::PairingCameraOpen {
            ttl_ms: 120_000,
            source: PairingCameraSource::WakeDoubleClap,
        }
    );

    // 4) Bấm nút tắt mic vật lý trong lúc camera đang mở -> phải đóng NGAY với reason: MicMuted!
    btn_handle.press_at(std::time::Instant::now());
    let close_mute = recv_control_until(&mut ws, "close_on_mic_mute", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraClose { .. })
    })
    .await;
    assert_eq!(
        close_mute,
        BridgeControlEvent::PairingCameraClose {
            reason: PairingCameraCloseReason::MicMuted,
        }
    );

    // 5) Đang tắt mic: cả wake+clap lẫn nút vòng tay đều KHÔNG mở được camera (0 opens).
    tokio::time::sleep(Duration::from_millis(200)).await; // qua cooldown
    ws.send(Message::Text(wake_json.clone())).await.unwrap();
    send_double_clap_mic_frames(&mut ws, 400).await;
    bridge.trigger_pairing_wrist_button();
    assert_no_pairing_camera_event(&mut ws, Duration::from_millis(200)).await;

    // 6) Bấm mở lại mic -> kiểm đường mở rộng nút vòng tay (`source: "wrist_button"`) + huỷ sớm (`Cancelled`).
    btn_handle.press_at(std::time::Instant::now());
    let _ = recv_control_until(&mut ws, "status_unmuted", |ev| {
        matches!(
            ev,
            BridgeControlEvent::Status {
                mic_muted: false,
                ..
            }
        )
    })
    .await;
    bridge.trigger_pairing_wrist_button();
    let wrist_ev = recv_control_until(&mut ws, "open_wrist_button", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraOpen { .. })
    })
    .await;
    assert_eq!(
        wrist_ev,
        BridgeControlEvent::PairingCameraOpen {
            ttl_ms: 120_000,
            source: PairingCameraSource::WristButton,
        }
    );

    let cancel_json = serde_json::to_string(&ClientControlCommand::PairingCameraCancel).unwrap();
    ws.send(Message::Text(cancel_json)).await.unwrap();
    let cancel_ev = recv_control_until(&mut ws, "close_cancelled", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraClose { .. })
    })
    .await;
    assert_eq!(
        cancel_ev,
        BridgeControlEvent::PairingCameraClose {
            reason: PairingCameraCloseReason::Cancelled,
        }
    );

    // Trong cooldown (< 150 ms) từ chối tái kích ngay.
    ws.send(Message::Text(wake_json)).await.unwrap();
    assert_no_pairing_camera_event(&mut ws, Duration::from_millis(80)).await;

    bridge.shutdown().await;
}

#[tokio::test]
async fn k251_e2e_ws_auto_closes_on_arm_expiry_and_camera_timeout() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir: tmp.path().join("state"),
        pairing_camera: PairingClapConfig {
            arm_window_ms: 160,
            camera_ttl_ms: 200,
            cooldown_ms: 50,
            ..PairingClapConfig::default()
        },
        ..BridgeConfig::default()
    };
    let bridge = BridgeServer::start_with_mute_button(cfg, None)
        .await
        .expect("start bridge");

    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let _ = recv_control_until(&mut ws, "expiry_initial_status", |ev| {
        matches!(ev, BridgeControlEvent::Status { .. })
    })
    .await;

    // 1) Wake mà không vỗ tay -> tự đóng Unarmed sau ~160 ms.
    bridge.notify_pairing_wake();
    let arm_ev = recv_control_until(&mut ws, "expiry_arm", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraArm { .. })
    })
    .await;
    assert_eq!(arm_ev, BridgeControlEvent::PairingCameraArm { ttl_ms: 160 });

    let unarmed_ev = recv_control_until(&mut ws, "expiry_unarmed", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraClose { .. })
    })
    .await;
    assert_eq!(
        unarmed_ev,
        BridgeControlEvent::PairingCameraClose {
            reason: PairingCameraCloseReason::Unarmed,
        }
    );

    // 2) Mở qua wrist_button -> tự đóng Timeout sau ~200 ms.
    bridge.trigger_pairing_wrist_button();
    let open_ev = recv_control_until(&mut ws, "expiry_open_wrist", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraOpen { .. })
    })
    .await;
    assert_eq!(
        open_ev,
        BridgeControlEvent::PairingCameraOpen {
            ttl_ms: 200,
            source: PairingCameraSource::WristButton,
        }
    );
    let timeout_ev = recv_control_until(&mut ws, "expiry_timeout", |ev| {
        matches!(ev, BridgeControlEvent::PairingCameraClose { .. })
    })
    .await;
    assert_eq!(
        timeout_ev,
        BridgeControlEvent::PairingCameraClose {
            reason: PairingCameraCloseReason::Timeout,
        }
    );

    bridge.shutdown().await;
}

#[tokio::test]
async fn k251_e2e_ws_zero_opens_when_already_paired() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let state_dir = tmp.path().join("state");
    let store = BridgeStore::new(state_dir.clone());
    let fake_server =
        SelfSignedIdentity::generate("liva-paired-test", IdentityRole::Server).unwrap();
    let _ = store.load_or_generate_identity("cup-paired-test").unwrap();
    store
        .save_paired_server(&PairedServerRecord {
            host: "127.0.0.1".to_string(),
            pinned_host: "127.0.0.1".to_string(),
            port: 1, // không nối được, bridge ở Connecting (paired = true)
            server_fp: fake_server.fingerprint(),
            server_fp_hex: fake_server.fingerprint_hex(),
            device_id: "cup-k251-paired".to_string(),
            auth_token: Zeroizing::new("test-auth-token-k251".to_string()),
        })
        .expect("save paired record");

    let cfg = BridgeConfig {
        ws_bind: loopback_ephemeral(),
        state_dir,
        ..BridgeConfig::default()
    };
    let bridge = BridgeServer::start_with_mute_button(cfg, None)
        .await
        .expect("start bridge");

    let mut ws = connect_ws(bridge.local_addr(), bridge.session_token()).await;
    let st = recv_control_until(&mut ws, "paired_initial_status", |ev| {
        matches!(ev, BridgeControlEvent::Status { .. })
    })
    .await;
    assert!(matches!(
        st,
        BridgeControlEvent::Status { paired: true, .. }
    ));

    // Khi đã ghép đôi: gửi wake + vỗ tay + nút vòng tay đều tuyệt đối 0 mở camera.
    let wake_json = serde_json::to_string(&ClientControlCommand::PairingWakeDetected).unwrap();
    ws.send(Message::Text(wake_json)).await.unwrap();
    bridge.notify_pairing_wake();
    send_double_clap_mic_frames(&mut ws, 1).await;
    bridge.trigger_pairing_wrist_button();
    assert_no_pairing_camera_event(&mut ws, Duration::from_millis(250)).await;

    bridge.shutdown().await;
}
