//! Bộ phát hiện vỗ tay 2 lần thuần DSP 16 kHz và máy trạng thái cổng camera ghép đôi (`QD-K251-CAM-1412`).
//!
//! Nguyên tắc bảo mật (fail-closed):
//! - Khi Cốc ở trạng thái `unpaired`, camera vẫn **tắt cứng**.
//! - Chỉ mở cửa sổ chờ vỗ tay (`PAIR_CLAP_WINDOW_MS = 5 000 ms`) khi đồng thời:
//!   `connection == ConnectionState::Unpaired`, `!paired`, `!mic_muted`, và không trong `cooldown`.
//! - Chỉ phát `PairingCameraOpen` (trần cứng `<= 120 000 ms`) khi nghe đúng 2 tiếng vỗ tay tách biệt
//!   cách nhau `180..=700 ms` trong cửa sổ chờ, hoặc qua đường mở rộng nút vòng tay (`WristButton`).
//! - Nếu trạng thái chuyển sang đã ghép đôi (`paired == true` / `connection != Unpaired`) hoặc
//!   mic bị tắt (`mic_muted == true`) trong lúc đang `Armed`/`Open`, cổng đóng ngay lập tức và phát
//!   `PairingCameraClose`.
//! - Thuần Rust `#![forbid(unsafe_code)]`, 0 crate mới, 0 truy cập mạng, chạy 100% cục bộ trên Pi.

use std::f64::consts::PI;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use tokio::sync::{broadcast, mpsc, watch};

use crate::mute::MicMuteState;
use crate::protocol::{
    BridgeControlEvent, ConnectionState, PairingCameraCloseReason, PairingCameraSource,
};
use crate::upstream::DownstreamPacket;

/// Tần số lấy mẫu chuẩn của luồng `MIC_IN` Body Link v1 (16 kHz mono PCM16 LE).
pub const PAIR_CLAP_SAMPLE_RATE_HZ: u32 = 16_000;

/// Độ dài mỗi khung phân tích DSP (10 ms = 160 mẫu ở 16 kHz).
pub const PAIR_CLAP_FRAME_SAMPLES: usize = 160;

/// Thời lượng mỗi khung phân tích tính bằng mili-giây.
pub const PAIR_CLAP_FRAME_MS: u64 = 10;

/// Cửa sổ chờ vỗ tay sau khi nghe từ đánh thức (`5 000 ms`).
pub const PAIR_CLAP_WINDOW_MS: u64 = 5_000;

/// Thời gian mở tạm camera ghép đôi mặc định và trần cứng tối đa (`120 000 ms`).
pub const PAIR_CAMERA_TTL_MS: u64 = 120_000;

/// Trần an ninh bất khả vượt qua cho thời gian mở camera ghép đôi (`120 s`).
pub const MAX_PAIR_CAMERA_TTL_MS: u64 = 120_000;

/// Khoảng cách tối thiểu giữa 2 tiếng vỗ tay (`180 ms`).
pub const CLAP_MIN_GAP_MS: u64 = 180;

/// Khoảng cách tối đa giữa 2 tiếng vỗ tay (`700 ms`).
pub const CLAP_MAX_GAP_MS: u64 = 700;

/// Thời gian tăng tối đa của 1 xung vỗ tay từ lúc vượt ngưỡng tới đỉnh (`<= 20 ms`).
pub const CLAP_MAX_ATTACK_MS: u64 = 20;

/// Thời gian suy giảm xuống dưới 30% đỉnh của 1 tiếng vỗ tay (`<= 90 ms`).
pub const CLAP_MAX_DECAY_MS: u64 = 90;

/// Khoảng lặng tương đối tối thiểu sau khi xung 1 tắt trước khi nhận xung 2 (`>= 80 ms`).
pub const CLAP_MIN_QUIET_GAP_MS: u64 = 80;

/// Thời gian khoá tái kích sau mỗi lần mở/đóng cửa sổ camera (`3 000 ms`).
pub const CLAP_COOLDOWN_MS: u64 = 3_000;

/// Tần số cắt dưới bộ lọc thông dải vỗ tay (`1 000 Hz`, loại quạt/đóng cửa/giọng trầm).
pub const CLAP_BANDPASS_LOW_HZ: f64 = 1_000.0;

/// Tần số cắt trên bộ lọc thông dải vỗ tay (`4 500 Hz`).
pub const CLAP_BANDPASS_HIGH_HZ: f64 = 4_500.0;

/// Tần số cắt dải trầm dùng đối chiếu tỷ lệ phổ chống tiếng đóng cửa / va đập trầm (`500 Hz`).
pub const CLAP_LOW_BAND_CUTOFF_HZ: f64 = 500.0;

/// Ngưỡng tỷ số tín hiệu trên nền tối thiểu (`12 dB` ≈ `3.98×`, kẹp chuẩn `>= 4.0×`).
pub const CLAP_SNR_MIN_DB: f64 = 12.0;

/// Ngưỡng đỉnh biên độ tuyệt đối tối thiểu (`-24 dBFS` ≈ `0.0631` full-scale).
pub const CLAP_PEAK_MIN_DBFS: f64 = -24.0;

/// Dung lượng hàng đợi sự kiện nội bộ của bộ điều khiển camera ghép đôi (bounded, không block WS).
/// 256 phần tử đủ đệm tối đa ~5 giây luồng 20 ms/gói mà không mất gói khi nhận burst loopback.
pub const PAIRING_GATE_CHANNEL_CAPACITY: usize = 256;

/// Kích thước cửa sổ con (2.5 ms = 40 mẫu ở 16 kHz) để đo đỉnh RMS tức thời của xung vỗ tay ngắn.
const CLAP_SUBFRAME_SAMPLES: usize = 40;

/// Tỷ số suy giảm (năng lượng tắt xuống `< 30%` đỉnh).
const CLAP_DECAY_RATIO: f64 = 0.30;

/// Sàn ước lượng nền tối thiểu (~ `-80 dBFS`) để tránh chia 0 trong phòng im tuyệt đối.
const NOISE_FLOOR_MIN: f64 = 1.0e-4;

/// Hệ số EMA chậm (~1 s với khung 10 ms) cập nhật mức nền thích nghi khi không có xung.
const NOISE_FLOOR_ALPHA_NORMAL: f64 = 0.015;

/// Hệ số thích nghi nhanh trong vài khung đầu tiên sau khi khởi tạo / mở cửa sổ.
const NOISE_FLOOR_ALPHA_WARMUP: f64 = 0.25;

/// Số khung khởi động ban đầu để ước lượng nền ổn định nhanh (~50 ms).
const NOISE_FLOOR_WARMUP_FRAMES: u32 = 5;

/// Tỷ số tối thiểu `band_rms / low_rms` để loại tiếng đóng cửa / đập bàn nặng dải trầm (`< 500 Hz`).
const CLAP_MIN_BAND_TO_LOW_RATIO: f64 = 0.55;

/// Thời gian bỏ qua đuôi dội âm (refractory) ngay sau đỉnh của chính 1 tiếng vỗ tay (`70 ms`),
/// tránh dư âm phòng của tiếng vỗ tay to tự kích hoạt thành xung giả thứ 2 ở `t + 20..60 ms`.
const CLAP_REFRACTORY_AFTER_PEAK_MS: u64 = 70;

/// Số cửa sổ con `2.5 ms` tối thiểu trong 1 xung có năng lượng vượt nền `>= 20%` đỉnh.
/// - Click bàn phím / công tắc (`~1–2 ms`): chỉ 1–2 cửa sổ con (`<= 5 ms`) -> bị loại.
/// - Tiếng vỗ tay tự nhiên (`~10–45 ms`): tối thiểu 3–7 cửa sổ con (`>= 7.5 ms`) -> chấp nhận.
const CLAP_MIN_ACTIVE_SUBFRAMES: usize = 3;

/// Số cửa sổ con `2.5 ms` tối đa lưu trên stack cho mỗi ứng viên xung (`12 khung × 4 = 48`).
const MAX_IMPULSE_SUBFRAMES: usize = 48;

/// Số xung tối đa được phép xuất hiện trong 800 ms gần nhất (tính cả xung quá sát);
/// `>= 3` xung trong 800 ms là chuỗi gõ phím / ồn liên thanh -> không tính là cặp vỗ tay 2 cái tách biệt.
const CLAP_MAX_IMPULSES_IN_BURST_WINDOW: usize = 3;

/// Khoảng cửa sổ trượt (ms) để phát hiện chuỗi gõ liên thanh (typing burst).
const CLAP_BURST_WINDOW_MS: u64 = 800;

/// Cấu hình bộ phát hiện vỗ tay & cổng camera ghép đôi (`QD-K251-CAM-1412`).
#[derive(Debug, Clone, PartialEq)]
pub struct PairingClapConfig {
    /// Cửa sổ chờ vỗ tay sau từ đánh thức (ms, mặc định `5 000 ms`).
    pub arm_window_ms: u64,
    /// Thời lượng mở tạm camera ghép đôi (ms, mặc định & trần cứng `<= 120 000 ms`).
    pub camera_ttl_ms: u64,
    /// Thời gian khoá tái kích sau mỗi lần đóng/mở (ms, mặc định `3 000 ms`).
    pub cooldown_ms: u64,
    /// Khoảng cách tối thiểu giữa 2 tiếng vỗ tay (ms, mặc định `180 ms`).
    pub min_gap_ms: u64,
    /// Khoảng cách tối đa giữa 2 tiếng vỗ tay (ms, mặc định `700 ms`).
    pub max_gap_ms: u64,
    /// Thời gian suy giảm tối đa xuống `< 30%` đỉnh (ms, mặc định `90 ms`).
    pub max_decay_ms: u64,
    /// Khoảng lặng tương đối tối thiểu sau xung 1 (ms, mặc định `80 ms`).
    pub min_quiet_gap_ms: u64,
    /// Ngưỡng SNR tối thiểu so với nền thích nghi (dB, mặc định `12 dB`).
    pub snr_min_db: f64,
    /// Ngưỡng đỉnh tuyệt đối tối thiểu (dBFS, mặc định `-24 dBFS`).
    pub peak_min_dbfs: f64,
}

impl Default for PairingClapConfig {
    fn default() -> Self {
        Self {
            arm_window_ms: PAIR_CLAP_WINDOW_MS,
            camera_ttl_ms: PAIR_CAMERA_TTL_MS,
            cooldown_ms: CLAP_COOLDOWN_MS,
            min_gap_ms: CLAP_MIN_GAP_MS,
            max_gap_ms: CLAP_MAX_GAP_MS,
            max_decay_ms: CLAP_MAX_DECAY_MS,
            min_quiet_gap_ms: CLAP_MIN_QUIET_GAP_MS,
            snr_min_db: CLAP_SNR_MIN_DB,
            peak_min_dbfs: CLAP_PEAK_MIN_DBFS,
        }
    }
}

impl PairingClapConfig {
    /// Chuẩn hoá cấu hình theo trần an ninh (fail-closed: `camera_ttl_ms <= 120_000 ms`).
    pub fn sanitized(&self) -> Self {
        let arm_window_ms = self.arm_window_ms.clamp(100, 15_000);
        let camera_ttl_ms = self.camera_ttl_ms.clamp(100, MAX_PAIR_CAMERA_TTL_MS);
        let cooldown_ms = self.cooldown_ms.min(60_000);
        let min_gap_ms = self.min_gap_ms.clamp(100, 1_500);
        let max_gap_ms = self.max_gap_ms.clamp(min_gap_ms, 2_000);
        let max_decay_ms = self.max_decay_ms.clamp(30, 200);
        let min_quiet_gap_ms = self.min_quiet_gap_ms.clamp(30, min_gap_ms);
        let snr_min_db = if self.snr_min_db.is_finite() {
            self.snr_min_db.clamp(6.0, 30.0)
        } else {
            CLAP_SNR_MIN_DB
        };
        let peak_min_dbfs = if self.peak_min_dbfs.is_finite() {
            self.peak_min_dbfs.clamp(-48.0, -3.0)
        } else {
            CLAP_PEAK_MIN_DBFS
        };
        Self {
            arm_window_ms,
            camera_ttl_ms,
            cooldown_ms,
            min_gap_ms,
            max_gap_ms,
            max_decay_ms,
            min_quiet_gap_ms,
            snr_min_db,
            peak_min_dbfs,
        }
    }

    fn snr_linear(&self) -> f64 {
        // 12 dB -> 3.981 -> giữ tối thiểu 4.0× theo thiết kế K251.
        let linear = 10.0_f64.powf(self.snr_min_db / 20.0);
        if (self.snr_min_db - 12.0).abs() < 1e-6 {
            linear.max(4.0)
        } else {
            linear
        }
    }

    fn peak_min_linear(&self) -> f64 {
        10.0_f64.powf(self.peak_min_dbfs / 20.0)
    }
}

/// Bộ lọc IIR Biquad RBJ (Direct Form II Transposed, `f64`).
#[derive(Debug, Clone)]
struct BiquadFilter {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl BiquadFilter {
    fn highpass(sample_rate: f64, cutoff_hz: f64, q: f64) -> Self {
        let w0 = 2.0 * PI * cutoff_hz / sample_rate;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w0) * 0.5) / a0,
            b1: -(1.0 + cos_w0) / a0,
            b2: ((1.0 + cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn lowpass(sample_rate: f64, cutoff_hz: f64, q: f64) -> Self {
        let w0 = 2.0 * PI * cutoff_hz / sample_rate;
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

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }

    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }
}

/// Trạng thái một ứng viên xung vỗ tay đang theo dõi hình bao tăng/giảm.
#[derive(Debug, Clone)]
struct ActiveImpulse {
    start_ms: u64,
    peak_ms: u64,
    baseline_band_rms: f64,
    baseline_low_rms: f64,
    peak_sub_rms: f64,
    peak_low_rms: f64,
    peak_full_abs: f64,
    sub_rms_history: [f64; MAX_IMPULSE_SUBFRAMES],
    sub_rms_len: usize,
    rejected: bool,
}

impl ActiveImpulse {
    fn push_subframes(&mut self, subs: &[f64; 4]) {
        for &v in subs {
            if self.sub_rms_len < MAX_IMPULSE_SUBFRAMES {
                self.sub_rms_history[self.sub_rms_len] = v;
                self.sub_rms_len += 1;
            }
        }
    }

    fn count_active_subframes(&self) -> usize {
        let peak_excess = (self.peak_sub_rms - self.baseline_band_rms).max(1.0e-9);
        let thresh = self.baseline_band_rms + peak_excess * 0.20;
        self.sub_rms_history[..self.sub_rms_len]
            .iter()
            .filter(|&&v| v >= thresh)
            .count()
    }
}

/// Bộ phát hiện tiếng vỗ tay 2 lần thuần DSP trên luồng PCM16 16 kHz.
#[derive(Debug, Clone)]
pub struct DoubleClapDetector {
    cfg: PairingClapConfig,
    hp_1k: BiquadFilter,
    lp_4k5: BiquadFilter,
    lp_500: BiquadFilter,
    pending_samples: Vec<i16>,
    frame_index: u64,
    warmup_frames: u32,
    noise_floor: f64,
    low_noise_floor: f64,
    active: Option<ActiveImpulse>,
    /// Thời điểm (ms theo bộ đếm khung) của tiếng vỗ tay hợp lệ đầu tiên.
    first_clap_ms: Option<u64>,
    /// Thời điểm xung đầu kết thúc (suy giảm `< 30%` đỉnh) để đo khoảng lặng `>= 80 ms`.
    first_clap_end_ms: Option<u64>,
    /// Đếm số khung liên tiếp yên tĩnh (`band_rms < 2.2 * noise_floor`) tính từ sau xung gần nhất.
    quiet_frames_since_event: u64,
    /// Mốc thời gian các xung (kể cả xung bị loại vì quá sát) trong 1 giây gần nhất để chặn chuỗi gõ liên thanh.
    recent_impulse_ms: Vec<u64>,
    /// Khung đang chờ hết đuôi của một xung dài đã bị từ chối (giọng nói / kéo ghế).
    in_rejected_tail: bool,
    /// Mốc (ms) hết thời gian bỏ qua đuôi dội âm (refractory) của tiếng vỗ tay vừa kết thúc.
    refractory_until_ms: u64,
}

impl DoubleClapDetector {
    pub fn new(cfg: PairingClapConfig) -> Self {
        let cfg = cfg.sanitized();
        let sr = f64::from(PAIR_CLAP_SAMPLE_RATE_HZ);
        let q = std::f64::consts::FRAC_1_SQRT_2;
        Self {
            cfg,
            hp_1k: BiquadFilter::highpass(sr, CLAP_BANDPASS_LOW_HZ, q),
            lp_4k5: BiquadFilter::lowpass(sr, CLAP_BANDPASS_HIGH_HZ, q),
            lp_500: BiquadFilter::lowpass(sr, CLAP_LOW_BAND_CUTOFF_HZ, q),
            pending_samples: Vec::with_capacity(PAIR_CLAP_FRAME_SAMPLES * 2),
            frame_index: 0,
            warmup_frames: 0,
            noise_floor: NOISE_FLOOR_MIN,
            low_noise_floor: NOISE_FLOOR_MIN,
            active: None,
            first_clap_ms: None,
            first_clap_end_ms: None,
            quiet_frames_since_event: 0,
            recent_impulse_ms: Vec::with_capacity(8),
            in_rejected_tail: false,
            refractory_until_ms: 0,
        }
    }

    /// Xoá trạng thái ứng viên vỗ tay khi mở cửa sổ chờ mới, giữ nguyên ước lượng mức nền đã làm ấm.
    pub fn reset_sequence_keep_floor(&mut self) {
        self.pending_samples.clear();
        self.active = None;
        self.first_clap_ms = None;
        self.first_clap_end_ms = None;
        self.quiet_frames_since_event = 0;
        self.recent_impulse_ms.clear();
        self.in_rejected_tail = false;
        self.refractory_until_ms = 0;
    }

    /// Đặt lại toàn bộ bộ lọc và trạng thái về ban đầu.
    pub fn reset_all(&mut self) {
        self.hp_1k.reset();
        self.lp_4k5.reset();
        self.lp_500.reset();
        self.pending_samples.clear();
        self.frame_index = 0;
        self.warmup_frames = 0;
        self.noise_floor = NOISE_FLOOR_MIN;
        self.low_noise_floor = NOISE_FLOOR_MIN;
        self.active = None;
        self.first_clap_ms = None;
        self.first_clap_end_ms = None;
        self.quiet_frames_since_event = 0;
        self.recent_impulse_ms.clear();
        self.in_rejected_tail = false;
        self.refractory_until_ms = 0;
    }

    /// Chỉ làm ấm mức nền thích nghi (không bao giờ trả về kết quả phát hiện vỗ tay).
    pub fn observe_background_i16(&mut self, samples: &[i16]) {
        self.pending_samples.extend_from_slice(samples);
        while self.pending_samples.len() >= PAIR_CLAP_FRAME_SAMPLES {
            let mut frame = [0i16; PAIR_CLAP_FRAME_SAMPLES];
            frame.copy_from_slice(&self.pending_samples[..PAIR_CLAP_FRAME_SAMPLES]);
            self.pending_samples.drain(..PAIR_CLAP_FRAME_SAMPLES);
            let metrics = self.analyze_frame(&frame);
            self.frame_index = self.frame_index.saturating_add(1);
            self.update_noise_floor(metrics.band_rms, metrics.low_rms);
        }
    }

    /// Đẩy mảng byte PCM16 little-endian 16 kHz. Trả `true` ngay khi phát hiện đủ cặp 2 tiếng vỗ tay.
    pub fn push_pcm16_le(&mut self, pcm_bytes: &[u8]) -> bool {
        let sample_count = pcm_bytes.len() / 2;
        if sample_count == 0 {
            return false;
        }
        let mut samples = Vec::with_capacity(sample_count);
        for chunk in pcm_bytes.chunks_exact(2) {
            samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
        }
        self.push_samples_i16(&samples)
    }

    /// Đẩy lát mẫu PCM16 16 kHz. Trả `true` ngay khi phát hiện đúng mẫu vỗ tay 2 lần.
    pub fn push_samples_i16(&mut self, samples: &[i16]) -> bool {
        if samples.is_empty() {
            return false;
        }
        self.pending_samples.extend_from_slice(samples);
        let mut detected = false;
        while self.pending_samples.len() >= PAIR_CLAP_FRAME_SAMPLES {
            let mut frame = [0i16; PAIR_CLAP_FRAME_SAMPLES];
            frame.copy_from_slice(&self.pending_samples[..PAIR_CLAP_FRAME_SAMPLES]);
            self.pending_samples.drain(..PAIR_CLAP_FRAME_SAMPLES);
            if self.process_frame(&frame) {
                detected = true;
                self.reset_sequence_keep_floor();
                break;
            }
        }
        detected
    }

    /// Đọc mức nền thích nghi hiện hành (phục vụ chẩn đoán / kiểm thử).
    pub fn noise_floor(&self) -> f64 {
        self.noise_floor
    }

    fn analyze_frame(&mut self, frame: &[i16; PAIR_CLAP_FRAME_SAMPLES]) -> FrameMetrics {
        let mut band_sq_sum = 0.0_f64;
        let mut low_sq_sum = 0.0_f64;
        let mut full_peak = 0.0_f64;
        let mut band_samples = [0.0_f64; PAIR_CLAP_FRAME_SAMPLES];

        for (i, &s) in frame.iter().enumerate() {
            let x = f64::from(s) / 32768.0;
            let abs_x = x.abs();
            if abs_x > full_peak {
                full_peak = abs_x;
            }
            let hp = self.hp_1k.process(x);
            let bp = self.lp_4k5.process(hp);
            let lp = self.lp_500.process(x);
            band_samples[i] = bp;
            band_sq_sum += bp * bp;
            low_sq_sum += lp * lp;
        }

        let n = PAIR_CLAP_FRAME_SAMPLES as f64;
        let band_rms = (band_sq_sum / n).sqrt();
        let low_rms = (low_sq_sum / n).sqrt();

        // Tính RMS từng cửa sổ con 2.5 ms (40 mẫu) trong khung 10 ms để đo chính xác cả đỉnh lẫn độ rộng xung.
        let mut sub_rms = [0.0_f64; 4];
        let mut sub_band_rms = band_rms;
        for (idx, chunk) in band_samples.chunks_exact(CLAP_SUBFRAME_SAMPLES).enumerate() {
            let sq: f64 = chunk.iter().map(|&v| v * v).sum();
            let rms = (sq / CLAP_SUBFRAME_SAMPLES as f64).sqrt();
            sub_rms[idx] = rms;
            if rms > sub_band_rms {
                sub_band_rms = rms;
            }
        }

        FrameMetrics {
            band_rms,
            sub_band_rms,
            sub_rms,
            low_rms,
            full_peak,
        }
    }

    fn update_noise_floor(&mut self, band_rms: f64, low_rms: f64) {
        if self.warmup_frames < NOISE_FLOOR_WARMUP_FRAMES {
            if self.warmup_frames == 0 {
                self.noise_floor = band_rms.max(NOISE_FLOOR_MIN);
                self.low_noise_floor = low_rms.max(NOISE_FLOOR_MIN);
            } else {
                self.noise_floor = (1.0 - NOISE_FLOOR_ALPHA_WARMUP) * self.noise_floor
                    + NOISE_FLOOR_ALPHA_WARMUP * band_rms.max(NOISE_FLOOR_MIN);
                self.low_noise_floor = (1.0 - NOISE_FLOOR_ALPHA_WARMUP) * self.low_noise_floor
                    + NOISE_FLOOR_ALPHA_WARMUP * low_rms.max(NOISE_FLOOR_MIN);
            }
            self.warmup_frames += 1;
            return;
        }
        // Kẹp đóng góp tối đa ở 2.5× nền hiện tại để đột biến ngắn không kéo nền vọt lên trước xung 2.
        let clamped_band = band_rms.min(self.noise_floor * 2.5).max(NOISE_FLOOR_MIN);
        self.noise_floor = (1.0 - NOISE_FLOOR_ALPHA_NORMAL) * self.noise_floor
            + NOISE_FLOOR_ALPHA_NORMAL * clamped_band;
        if self.noise_floor < NOISE_FLOOR_MIN {
            self.noise_floor = NOISE_FLOOR_MIN;
        }

        let clamped_low = low_rms.min(self.low_noise_floor * 2.5).max(NOISE_FLOOR_MIN);
        self.low_noise_floor = (1.0 - NOISE_FLOOR_ALPHA_NORMAL) * self.low_noise_floor
            + NOISE_FLOOR_ALPHA_NORMAL * clamped_low;
        if self.low_noise_floor < NOISE_FLOOR_MIN {
            self.low_noise_floor = NOISE_FLOOR_MIN;
        }
    }

    fn process_frame(&mut self, frame: &[i16; PAIR_CLAP_FRAME_SAMPLES]) -> bool {
        let now_ms = self.frame_index.saturating_mul(PAIR_CLAP_FRAME_MS);
        self.frame_index = self.frame_index.saturating_add(1);
        let m = self.analyze_frame(frame);

        // Xoá bớt lịch sử xung quá cửa sổ burst (800 ms).
        self.recent_impulse_ms
            .retain(|&t| now_ms.saturating_sub(t) <= CLAP_BURST_WINDOW_MS);

        // Hết hạn ứng viên tiếng vỗ tay đầu tiên nếu vượt quá `max_gap_ms`.
        if let Some(t1) = self.first_clap_ms
            && now_ms.saturating_sub(t1) > self.cfg.max_gap_ms + self.cfg.max_decay_ms
        {
            self.first_clap_ms = None;
            self.first_clap_end_ms = None;
        }

        // Trong pha khởi động (5 khung đầu = 50 ms), chỉ học mức nền phòng; tuyệt đối không
        // kích phát xung trước khi ước lượng nền ổn định (tránh kẹt vĩnh viễn ở nền ồn -25 dBFS).
        if self.warmup_frames < NOISE_FLOOR_WARMUP_FRAMES {
            self.update_noise_floor(m.band_rms, m.low_rms);
            return false;
        }

        let snr_threshold = self.noise_floor * self.cfg.snr_linear();
        let quiet_threshold = (self.noise_floor * 2.2).max(self.cfg.peak_min_linear() * 0.12);
        let peak_min = self.cfg.peak_min_linear();

        // Đang trong thời gian bỏ qua đuôi dội âm (refractory 70 ms tính từ đỉnh vỗ tay vừa xong):
        // không kích hoạt xung giả từ dư âm phòng của chính tiếng vỗ tay đó và không cập nhật nền.
        if now_ms < self.refractory_until_ms {
            return false;
        }

        // Nếu đang chờ hết đuôi của một đoạn ồn / giọng nói vừa bị từ chối:
        if self.in_rejected_tail {
            if m.band_rms <= quiet_threshold {
                self.in_rejected_tail = false;
                self.quiet_frames_since_event = 1;
            }
            // Vẫn cho phép nền thích nghi chậm để không bao giờ kẹt khi môi trường đổi độ ồn.
            self.update_noise_floor(m.band_rms, m.low_rms);
            return false;
        }

        // Nếu đang theo dõi một ứng viên xung vỗ tay:
        if let Some(mut imp) = self.active.take() {
            imp.push_subframes(&m.sub_rms);
            if m.sub_band_rms > imp.peak_sub_rms {
                let attack_elapsed = now_ms.saturating_sub(imp.start_ms);
                if attack_elapsed > CLAP_MAX_ATTACK_MS {
                    // Đỉnh vẫn tiếp tục leo sau 20 ms -> không phải xung vỗ tay (giọng nói / kéo ghế).
                    imp.rejected = true;
                } else {
                    imp.peak_sub_rms = m.sub_band_rms;
                    imp.peak_low_rms = imp.peak_low_rms.max(m.low_rms);
                    imp.peak_full_abs = imp.peak_full_abs.max(m.full_peak);
                    imp.peak_ms = now_ms;
                }
            } else {
                imp.peak_low_rms = imp.peak_low_rms.max(m.low_rms);
                imp.peak_full_abs = imp.peak_full_abs.max(m.full_peak);
            }

            let decay_elapsed = now_ms.saturating_sub(imp.peak_ms);
            // Đo suy giảm phần năng lượng VƯỢT NỀN xuống <= 30% đỉnh vượt nền, để tiếng ồn nền
            // ổn định (như nhiễu hồng -25 dBFS) không chặn tín hiệu vỗ tay nhỏ suy giảm về nền.
            let excess_now = (m.band_rms - imp.baseline_band_rms).max(0.0);
            let excess_peak = (imp.peak_sub_rms - imp.baseline_band_rms).max(1.0e-9);
            let decayed = excess_now <= excess_peak * CLAP_DECAY_RATIO;

            if imp.rejected {
                self.in_rejected_tail = m.band_rms > quiet_threshold;
                // Một âm kéo dài chen giữa sẽ phá sạch ứng viên tiếng vỗ tay 1.
                self.first_clap_ms = None;
                self.first_clap_end_ms = None;
                return false;
            }

            if decayed {
                // Xung đã suy giảm xuống < 30% đỉnh trong <= max_decay_ms: kiểm tra:
                // 1) Tỷ số phổ phần tăng đột biến (excess) loại đóng cửa/đập bàn trầm mà không bị
                //    ảnh hưởng bởi quạt nền liên tục.
                // 2) Số cửa sổ con 2.5 ms hoạt động (`>= 3`, bất biến pha khung) loại click bàn phím
                //    siêu hẹp (~1–2 ms) chỉ chiếm 1–2 cửa sổ con.
                let band_excess = (imp.peak_sub_rms - imp.baseline_band_rms).max(0.0);
                let low_excess = (imp.peak_low_rms - imp.baseline_low_rms).max(0.0);
                let spectral_ok = band_excess >= low_excess * CLAP_MIN_BAND_TO_LOW_RATIO;
                let width_ok = imp.count_active_subframes() >= CLAP_MIN_ACTIVE_SUBFRAMES;
                let peak_ok = imp.peak_full_abs >= peak_min;

                self.quiet_frames_since_event = 1;
                self.refractory_until_ms =
                    imp.peak_ms.saturating_add(CLAP_REFRACTORY_AFTER_PEAK_MS);

                if spectral_ok && width_ok && peak_ok {
                    return self.on_valid_clap(imp.peak_ms, now_ms);
                }

                // Không đạt chuẩn vỗ tay (ví dụ đóng cửa trầm hoặc click bàn phím) -> ghi nhận vào
                // cửa sổ burst và xoá ứng viên cũ để chuỗi click không bao giờ ghép nhầm.
                self.recent_impulse_ms.push(imp.peak_ms);
                if self.first_clap_ms.is_some() {
                    self.first_clap_ms = None;
                    self.first_clap_end_ms = None;
                }
                return false;
            }

            if decay_elapsed >= self.cfg.max_decay_ms {
                // Quá 90 ms mà năng lượng vẫn > 30% đỉnh -> tiếng nói / ho / kéo ghế, từ chối!
                self.in_rejected_tail = true;
                self.first_clap_ms = None;
                self.first_clap_end_ms = None;
                return false;
            }

            self.active = Some(imp);
            return false;
        }

        // Chưa ở trong xung: kiểm tra có khởi phát xung mới không (đỉnh cục bộ 2.5 ms >= 12 dB trên nền VÀ đỉnh >= -24 dBFS).
        if m.sub_band_rms >= snr_threshold && m.full_peak >= peak_min {
            let mut imp = ActiveImpulse {
                start_ms: now_ms,
                peak_ms: now_ms,
                baseline_band_rms: self.noise_floor,
                baseline_low_rms: self.low_noise_floor,
                peak_sub_rms: m.sub_band_rms,
                peak_low_rms: m.low_rms,
                peak_full_abs: m.full_peak,
                sub_rms_history: [0.0; MAX_IMPULSE_SUBFRAMES],
                sub_rms_len: 0,
                rejected: false,
            };
            imp.push_subframes(&m.sub_rms);
            self.active = Some(imp);
            return false;
        }

        // Khung yên tĩnh / nền thường.
        if m.band_rms <= quiet_threshold {
            self.quiet_frames_since_event = self.quiet_frames_since_event.saturating_add(1);
            self.update_noise_floor(m.band_rms, m.low_rms);
        } else {
            // Mức trung bình kéo dài không rõ đỉnh -> reset đếm yên tĩnh.
            self.quiet_frames_since_event = 0;
            self.update_noise_floor(m.band_rms, m.low_rms);
        }
        false
    }

    fn on_valid_clap(&mut self, peak_ms: u64, end_ms: u64) -> bool {
        self.recent_impulse_ms.push(peak_ms);

        // Chặn chuỗi xung dày đặc (gõ phím liên thanh / vỗ tay loạn nhịp >= 4 xung trong 1 s).
        if self.recent_impulse_ms.len() >= CLAP_MAX_IMPULSES_IN_BURST_WINDOW {
            self.first_clap_ms = None;
            self.first_clap_end_ms = None;
            return false;
        }

        if let Some(t1) = self.first_clap_ms {
            let gap_ms = peak_ms.saturating_sub(t1);
            let quiet_gap_ms = self
                .first_clap_end_ms
                .map(|t1_end| peak_ms.saturating_sub(t1_end))
                .unwrap_or(0);

            if gap_ms < self.cfg.min_gap_ms {
                // Quá sát (< 180 ms): dấu hiệu gõ phím nhanh hoặc vang dội -> xoá cả cặp để tránh
                // chuỗi 3 tiếng gõ (0 ms, 100 ms, 200 ms) ghép nhầm tiếng 1 với tiếng 3!
                self.first_clap_ms = None;
                self.first_clap_end_ms = None;
                return false;
            }

            if gap_ms <= self.cfg.max_gap_ms {
                if quiet_gap_ms >= self.cfg.min_quiet_gap_ms {
                    return true;
                }
                // Không đủ khoảng lặng tương đối giữa 2 xung -> coi như chưa đạt.
                self.first_clap_ms = None;
                self.first_clap_end_ms = None;
                return false;
            }
        }

        // Ghi nhận đây là tiếng vỗ tay đầu tiên của cặp mới.
        self.first_clap_ms = Some(peak_ms);
        self.first_clap_end_ms = Some(end_ms);
        false
    }
}

#[derive(Debug, Clone, Copy)]
struct FrameMetrics {
    band_rms: f64,
    sub_band_rms: f64,
    sub_rms: [f64; 4],
    low_rms: f64,
    full_peak: f64,
}

/// Ngữ cảnh hệ thống quyết định cổng camera ghép đôi có được phép hoạt động hay không.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairingGateContext {
    pub connection: ConnectionState,
    pub paired: bool,
    pub mic_muted: bool,
}

impl PairingGateContext {
    /// Chỉ cho phép hoạt động khi CHƯA ghép đôi (`Unpaired && !paired`) VÀ mic KHÔNG bị tắt.
    #[inline]
    pub const fn is_eligible(self) -> bool {
        !self.paired && matches!(self.connection, ConnectionState::Unpaired) && !self.mic_muted
    }

    /// Trích ngữ cảnh từ `BridgeControlEvent::Status` và trạng thái tắt mic phần cứng.
    pub fn from_status_and_mute(status: &BridgeControlEvent, mic_muted_hw: bool) -> Self {
        match status {
            BridgeControlEvent::Status {
                connection,
                paired,
                mic_muted,
                ..
            } => Self {
                connection: *connection,
                paired: *paired,
                mic_muted: mic_muted_hw || *mic_muted,
            },
            // Fail-closed nếu không phải biến thể Status.
            _ => Self {
                connection: ConnectionState::Connecting,
                paired: true,
                mic_muted: true,
            },
        }
    }
}

/// Trạng thái hiện hành của máy trạng thái cổng camera ghép đôi.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingGateState {
    /// Camera tắt cứng (mặc định).
    Idle,
    /// Đã nghe từ đánh thức, đang mở cửa sổ chờ vỗ tay 2 cái.
    Armed {
        armed_at_ms: u64,
        expires_at_ms: u64,
    },
    /// Đã xác nhận đủ điều kiện, camera được phép mở tạm trong tối đa `120 s`.
    Open {
        opened_at_ms: u64,
        expires_at_ms: u64,
        source: PairingCameraSource,
    },
}

/// Máy trạng thái cổng camera ghép đôi tất định, 100% fail-closed (`QD-K251-CAM-1412`).
#[derive(Debug, Clone)]
pub struct PairingCameraGate {
    cfg: PairingClapConfig,
    state: PairingGateState,
    cooldown_until_ms: Option<u64>,
    detector: DoubleClapDetector,
}

impl PairingCameraGate {
    pub fn new(cfg: PairingClapConfig) -> Self {
        let cfg = cfg.sanitized();
        let detector = DoubleClapDetector::new(cfg.clone());
        Self {
            cfg,
            state: PairingGateState::Idle,
            cooldown_until_ms: None,
            detector,
        }
    }

    pub fn config(&self) -> &PairingClapConfig {
        &self.cfg
    }

    pub fn state(&self) -> PairingGateState {
        self.state
    }

    /// Mốc thời gian hết hạn kế tiếp (ms) nếu đang `Armed` hoặc `Open`, dùng cho `sleep_until`.
    pub fn next_deadline_ms(&self) -> Option<u64> {
        match self.state {
            PairingGateState::Idle => None,
            PairingGateState::Armed { expires_at_ms, .. }
            | PairingGateState::Open { expires_at_ms, .. } => Some(expires_at_ms),
        }
    }

    fn in_cooldown(&self, now_ms: u64) -> bool {
        self.cooldown_until_ms.is_some_and(|until| now_ms < until)
    }

    /// Đồng bộ với trạng thái kết nối & tắt mic mới nhất.
    ///
    /// Nếu đang `Armed`/`Open` mà thiết bị vừa ghép đôi (`paired` / `connection != Unpaired`)
    /// hoặc vừa bị tắt mic (`mic_muted`), đóng cổng ngay lập tức.
    pub fn sync_context(
        &mut self,
        ctx: PairingGateContext,
        now_ms: u64,
    ) -> Option<BridgeControlEvent> {
        if ctx.paired || !matches!(ctx.connection, ConnectionState::Unpaired) {
            return self.force_close(PairingCameraCloseReason::Paired, now_ms, false);
        }
        if ctx.mic_muted {
            return self.force_close(PairingCameraCloseReason::MicMuted, now_ms, true);
        }
        None
    }

    /// Xử lý tín hiệu vừa nhận từ đánh thức cục bộ ("Hey Lyra").
    ///
    /// Chỉ chuyển `Idle -> Armed` khi `ctx.is_eligible()` và không đang trong `cooldown`.
    pub fn on_wake_detected(
        &mut self,
        ctx: PairingGateContext,
        now_ms: u64,
    ) -> Option<BridgeControlEvent> {
        if let Some(close_ev) = self.sync_context(ctx, now_ms) {
            return Some(close_ev);
        }
        // Dọn trạng thái hết hạn trước khi kiểm tra trạng thái hiện tại.
        let _ = self.tick(now_ms);
        if !ctx.is_eligible() || self.in_cooldown(now_ms) {
            return None;
        }
        match self.state {
            PairingGateState::Idle => {
                self.detector.reset_sequence_keep_floor();
                let expires_at_ms = now_ms.saturating_add(self.cfg.arm_window_ms);
                self.state = PairingGateState::Armed {
                    armed_at_ms: now_ms,
                    expires_at_ms,
                };
                Some(BridgeControlEvent::PairingCameraArm {
                    ttl_ms: self.cfg.arm_window_ms,
                })
            }
            // Đang Armed hoặc đang Open: không tự gia hạn TTL.
            PairingGateState::Armed { .. } | PairingGateState::Open { .. } => None,
        }
    }

    /// Đẩy âm thanh PCM16 LE 16 kHz từ mic cục bộ vào cổng.
    ///
    /// - Khi `paired`/`connection != Unpaired`/`mic_muted`: bỏ qua hoàn toàn (hoặc đóng cổng nếu đang mở).
    /// - Khi đang `Idle`: KHÔNG BAO GIỜ phát sự kiện (`FPR = 0%` tuyệt đối ngoài cửa sổ wake);
    ///   chỉ làm ấm mức nền nhẹ.
    /// - Khi đang `Armed`: chạy `DoubleClapDetector`; nếu phát hiện 2 tiếng vỗ tay hợp lệ → mở camera!
    /// - Khi đang `Open`: bỏ qua hoàn toàn (không gia hạn TTL).
    pub fn on_audio_pcm16_le(
        &mut self,
        ctx: PairingGateContext,
        pcm_bytes: &[u8],
        now_ms: u64,
    ) -> Option<BridgeControlEvent> {
        if let Some(close_ev) = self.sync_context(ctx, now_ms) {
            return Some(close_ev);
        }
        if !ctx.is_eligible() {
            return None;
        }
        if let Some(expired_ev) = self.tick(now_ms) {
            return Some(expired_ev);
        }
        match self.state {
            PairingGateState::Idle => {
                // Chỉ làm ấm mức nền thích nghi khi chưa ghép đôi & mic đang mở; không bao giờ phát hiện xung.
                let sample_count = pcm_bytes.len() / 2;
                if sample_count > 0 {
                    let mut samples = Vec::with_capacity(sample_count);
                    for chunk in pcm_bytes.chunks_exact(2) {
                        samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                    }
                    self.detector.observe_background_i16(&samples);
                }
                None
            }
            PairingGateState::Armed { .. } => {
                if self.detector.push_pcm16_le(pcm_bytes) {
                    self.open_camera(PairingCameraSource::WakeDoubleClap, now_ms)
                } else {
                    None
                }
            }
            PairingGateState::Open { .. } => None,
        }
    }

    /// Đường mở rộng cho nút vòng tay Lyra (`source: "wrist_button"`, `QD-K251-CAM-1412`).
    ///
    /// Vẫn tuân thủ tuyệt đối các điều kiện fail-closed (`Unpaired`, `!paired`, `!mic_muted`, tôn trọng `cooldown` & không gia hạn khi đang `Open`).
    pub fn trigger_wrist_button(
        &mut self,
        ctx: PairingGateContext,
        now_ms: u64,
    ) -> Option<BridgeControlEvent> {
        if let Some(close_ev) = self.sync_context(ctx, now_ms) {
            return Some(close_ev);
        }
        let _ = self.tick(now_ms);
        if !ctx.is_eligible() || self.in_cooldown(now_ms) {
            return None;
        }
        match self.state {
            PairingGateState::Idle | PairingGateState::Armed { .. } => {
                self.open_camera(PairingCameraSource::WristButton, now_ms)
            }
            PairingGateState::Open { .. } => None,
        }
    }

    /// Người dùng hoặc UI huỷ sớm cửa sổ camera (quét xong QR / đóng nắp che / bấm Huỷ).
    pub fn on_cancel(&mut self, now_ms: u64) -> Option<BridgeControlEvent> {
        self.force_close(PairingCameraCloseReason::Cancelled, now_ms, true)
    }

    /// Kiểm tra hết hạn cửa sổ chờ (`Unarmed`) hoặc cửa sổ camera (`Timeout`).
    pub fn tick(&mut self, now_ms: u64) -> Option<BridgeControlEvent> {
        match self.state {
            PairingGateState::Idle => None,
            PairingGateState::Armed { expires_at_ms, .. } => {
                if now_ms >= expires_at_ms {
                    self.state = PairingGateState::Idle;
                    self.detector.reset_sequence_keep_floor();
                    Some(BridgeControlEvent::PairingCameraClose {
                        reason: PairingCameraCloseReason::Unarmed,
                    })
                } else {
                    None
                }
            }
            PairingGateState::Open { expires_at_ms, .. } => {
                if now_ms >= expires_at_ms {
                    self.state = PairingGateState::Idle;
                    self.detector.reset_sequence_keep_floor();
                    self.cooldown_until_ms = Some(now_ms.saturating_add(self.cfg.cooldown_ms));
                    Some(BridgeControlEvent::PairingCameraClose {
                        reason: PairingCameraCloseReason::Timeout,
                    })
                } else {
                    None
                }
            }
        }
    }

    fn open_camera(
        &mut self,
        source: PairingCameraSource,
        now_ms: u64,
    ) -> Option<BridgeControlEvent> {
        let ttl_ms = self.cfg.camera_ttl_ms.min(MAX_PAIR_CAMERA_TTL_MS);
        let expires_at_ms = now_ms.saturating_add(ttl_ms);
        self.state = PairingGateState::Open {
            opened_at_ms: now_ms,
            expires_at_ms,
            source,
        };
        self.detector.reset_sequence_keep_floor();
        Some(BridgeControlEvent::PairingCameraOpen { ttl_ms, source })
    }

    fn force_close(
        &mut self,
        reason: PairingCameraCloseReason,
        now_ms: u64,
        apply_cooldown: bool,
    ) -> Option<BridgeControlEvent> {
        match self.state {
            PairingGateState::Idle => None,
            PairingGateState::Armed { .. } | PairingGateState::Open { .. } => {
                self.state = PairingGateState::Idle;
                self.detector.reset_sequence_keep_floor();
                if apply_cooldown {
                    self.cooldown_until_ms = Some(now_ms.saturating_add(self.cfg.cooldown_ms));
                }
                Some(BridgeControlEvent::PairingCameraClose { reason })
            }
        }
    }
}

/// Thông điệp nội bộ gửi tới tác vụ nền quản lý cổng camera ghép đôi.
#[derive(Debug)]
pub(crate) enum PairingGateMessage {
    WakeDetected,
    AudioPcm16(Bytes),
    WristButton,
    Cancel,
}

/// Handle nhẹ, clone được để đẩy tín hiệu vào bộ điều khiển cổng camera ghép đôi (không bao giờ block).
#[derive(Debug, Clone)]
pub(crate) struct PairingCameraHandle {
    tx: mpsc::Sender<PairingGateMessage>,
}

impl PairingCameraHandle {
    pub(crate) fn try_wake_detected(&self) {
        let _ = self.tx.try_send(PairingGateMessage::WakeDetected);
    }

    pub(crate) fn try_push_audio(&self, pcm_le: Bytes) {
        let _ = self.tx.try_send(PairingGateMessage::AudioPcm16(pcm_le));
    }

    pub(crate) fn try_wrist_button(&self) {
        let _ = self.tx.try_send(PairingGateMessage::WristButton);
    }

    pub(crate) fn try_cancel(&self) {
        let _ = self.tx.try_send(PairingGateMessage::Cancel);
    }
}

/// Khởi chạy tác vụ nền điều phối cổng camera ghép đôi, gắn vào vòng đời `BridgeServer`.
pub(crate) fn spawn_pairing_camera_controller(
    cfg: PairingClapConfig,
    mut status_rx: watch::Receiver<BridgeControlEvent>,
    mic_mute: Arc<MicMuteState>,
    downstream_tx: broadcast::Sender<DownstreamPacket>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> (PairingCameraHandle, tokio::task::JoinHandle<()>) {
    let (tx, mut rx) = mpsc::channel(PAIRING_GATE_CHANNEL_CAPACITY);
    let handle = PairingCameraHandle { tx };

    let task = tokio::spawn(async move {
        let origin = Instant::now();
        let mut gate = PairingCameraGate::new(cfg);

        let now_ms = |origin: Instant| origin.elapsed().as_millis() as u64;
        let read_ctx = |status_rx: &watch::Receiver<BridgeControlEvent>,
                        mic_mute: &Arc<MicMuteState>| {
            let st = status_rx.borrow().clone();
            PairingGateContext::from_status_and_mute(&st, mic_mute.is_muted())
        };
        let emit = |downstream_tx: &broadcast::Sender<DownstreamPacket>,
                    ev: Option<BridgeControlEvent>| {
            if let Some(event) = ev {
                let _ = downstream_tx.send(DownstreamPacket::Control(event));
            }
        };

        loop {
            let next_sleep = match gate.next_deadline_ms() {
                Some(deadline_ms) => {
                    let target = origin + Duration::from_millis(deadline_ms);
                    Some(tokio::time::sleep_until(tokio::time::Instant::from_std(
                        target,
                    )))
                }
                None => None,
            };

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                changed = status_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let ctx = read_ctx(&status_rx, &mic_mute);
                    let ev = gate.sync_context(ctx, now_ms(origin));
                    emit(&downstream_tx, ev);
                }
                maybe_msg = rx.recv() => {
                    let Some(msg) = maybe_msg else {
                        break;
                    };
                    let ctx = read_ctx(&status_rx, &mic_mute);
                    let t = now_ms(origin);
                    let ev = match msg {
                        PairingGateMessage::WakeDetected => gate.on_wake_detected(ctx, t),
                        PairingGateMessage::AudioPcm16(pcm) => {
                            gate.on_audio_pcm16_le(ctx, &pcm, t)
                        }
                        PairingGateMessage::WristButton => gate.trigger_wrist_button(ctx, t),
                        PairingGateMessage::Cancel => gate.on_cancel(t),
                    };
                    emit(&downstream_tx, ev);
                }
                _ = async {
                    if let Some(sleep) = next_sleep {
                        sleep.await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    let ev = gate.tick(now_ms(origin));
                    emit(&downstream_tx, ev);
                }
            }
        }
    });

    (handle, task)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unpaired_ctx() -> PairingGateContext {
        PairingGateContext {
            connection: ConnectionState::Unpaired,
            paired: false,
            mic_muted: false,
        }
    }

    fn paired_ctx() -> PairingGateContext {
        PairingGateContext {
            connection: ConnectionState::Connected,
            paired: true,
            mic_muted: false,
        }
    }

    fn muted_unpaired_ctx() -> PairingGateContext {
        PairingGateContext {
            connection: ConnectionState::Unpaired,
            paired: false,
            mic_muted: true,
        }
    }

    /// Bộ sinh số ngẫu nhiên Xorshift64 tất định cho kiểm thử âm thanh tổng hợp.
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
        fn next_f64_signed(&mut self) -> f64 {
            let u = (self.next_u64() >> 11) as f64 / ((1u64 << 53) as f64);
            u * 2.0 - 1.0
        }
    }

    fn synthesize_clap_pcm(gap_ms: u64, peak_dbfs: f64, seed: u64) -> Vec<u8> {
        let sr = PAIR_CLAP_SAMPLE_RATE_HZ as usize;
        let total_samples = sr * 2; // 2 s
        let mut buf = vec![0.0_f64; total_samples];
        let mut rng = DetRng::new(seed);
        let amp = 10.0_f64.powf(peak_dbfs / 20.0);

        let mut hp = BiquadFilter::highpass(sr as f64, 1_100.0, 0.707);
        let mut lp = BiquadFilter::lowpass(sr as f64, 4_000.0, 0.707);

        for start_ms in [300_usize, 300 + gap_ms as usize] {
            let start = start_ms * sr / 1000;
            let dur = 45 * sr / 1000; // 45 ms decay envelope
            let mut raw_burst = Vec::with_capacity(dur);
            let mut max_v = 1e-9_f64;
            for i in 0..dur {
                let t = i as f64 / sr as f64;
                let env = (-t / 0.010).exp() * (1.0 - (-t / 0.001).exp());
                let n = lp.process(hp.process(rng.next_f64_signed()));
                let v = n * env;
                max_v = max_v.max(v.abs());
                raw_burst.push(v);
            }
            for (i, v) in raw_burst.into_iter().enumerate() {
                if start + i < total_samples {
                    buf[start + i] += (v / max_v) * amp;
                }
            }
        }

        let mut out = Vec::with_capacity(total_samples * 2);
        for s in buf {
            let q = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            out.extend_from_slice(&q.to_le_bytes());
        }
        out
    }

    #[test]
    fn config_sanitized_enforces_hard_120s_ceiling() {
        let bad = PairingClapConfig {
            camera_ttl_ms: 999_999,
            arm_window_ms: 999_999,
            snr_min_db: f64::NAN,
            peak_min_dbfs: f64::INFINITY,
            ..PairingClapConfig::default()
        };
        let clean = bad.sanitized();
        assert_eq!(clean.camera_ttl_ms, MAX_PAIR_CAMERA_TTL_MS);
        assert_eq!(clean.arm_window_ms, 15_000);
        assert!((clean.snr_min_db - CLAP_SNR_MIN_DB).abs() < 1e-9);
        assert!((clean.peak_min_dbfs - CLAP_PEAK_MIN_DBFS).abs() < 1e-9);
    }

    #[test]
    fn gate_fail_closed_when_paired_or_mic_muted() {
        let mut gate = PairingCameraGate::new(PairingClapConfig::default());
        let clap = synthesize_clap_pcm(350, -10.0, 42);

        // Khi đã ghép đôi: từ chối wake, từ chối audio, từ chối nút vòng tay.
        assert_eq!(gate.on_wake_detected(paired_ctx(), 100), None);
        assert_eq!(gate.on_audio_pcm16_le(paired_ctx(), &clap, 200), None);
        assert_eq!(gate.trigger_wrist_button(paired_ctx(), 300), None);
        assert_eq!(gate.state(), PairingGateState::Idle);

        // Khi chưa ghép đôi nhưng mic bị tắt: từ chối toàn bộ.
        assert_eq!(gate.on_wake_detected(muted_unpaired_ctx(), 400), None);
        assert_eq!(
            gate.on_audio_pcm16_le(muted_unpaired_ctx(), &clap, 500),
            None
        );
        assert_eq!(gate.trigger_wrist_button(muted_unpaired_ctx(), 600), None);
        assert_eq!(gate.state(), PairingGateState::Idle);
    }

    #[test]
    fn gate_never_opens_outside_wake_window_and_respects_timeout_and_cooldown() {
        let mut gate = PairingCameraGate::new(PairingClapConfig::default());
        let clap = synthesize_clap_pcm(320, -10.0, 99);

        // Ngoài cửa sổ wake (Idle): vỗ tay 2 cái rõ nét vẫn tuyệt đối KHÔNG mở (FPR = 0%).
        assert_eq!(gate.on_audio_pcm16_le(unpaired_ctx(), &clap, 1_000), None);
        assert_eq!(gate.state(), PairingGateState::Idle);

        // Nhận wake -> mở cửa sổ 5 s.
        assert_eq!(
            gate.on_wake_detected(unpaired_ctx(), 2_000),
            Some(BridgeControlEvent::PairingCameraArm { ttl_ms: 5_000 })
        );

        // Hết 5 s không vỗ tay -> tự đóng (Unarmed).
        assert_eq!(
            gate.tick(7_000),
            Some(BridgeControlEvent::PairingCameraClose {
                reason: PairingCameraCloseReason::Unarmed
            })
        );
        assert_eq!(gate.state(), PairingGateState::Idle);

        // Nhận wake lần 2 -> vỗ tay 2 cái trong cửa sổ -> mở camera 120 s.
        assert_eq!(
            gate.on_wake_detected(unpaired_ctx(), 8_000),
            Some(BridgeControlEvent::PairingCameraArm { ttl_ms: 5_000 })
        );
        assert_eq!(
            gate.on_audio_pcm16_le(unpaired_ctx(), &clap, 9_500),
            Some(BridgeControlEvent::PairingCameraOpen {
                ttl_ms: 120_000,
                source: PairingCameraSource::WakeDoubleClap,
            })
        );

        // Hết 120 s -> tự đóng (Timeout) + áp cooldown 3 s.
        assert_eq!(
            gate.tick(129_500),
            Some(BridgeControlEvent::PairingCameraClose {
                reason: PairingCameraCloseReason::Timeout
            })
        );
        // Trong cooldown (< 132 500 ms): chặn tái kích.
        assert_eq!(gate.on_wake_detected(unpaired_ctx(), 131_000), None);
        assert_eq!(gate.trigger_wrist_button(unpaired_ctx(), 132_000), None);
        // Hết cooldown (>= 132 500 ms): cho phép mở lại bằng nút vòng tay.
        assert_eq!(
            gate.trigger_wrist_button(unpaired_ctx(), 132_500),
            Some(BridgeControlEvent::PairingCameraOpen {
                ttl_ms: 120_000,
                source: PairingCameraSource::WristButton,
            })
        );
    }

    #[test]
    fn gate_closes_immediately_on_paired_or_mic_mute_while_open() {
        let mut gate = PairingCameraGate::new(PairingClapConfig::default());
        assert!(matches!(
            gate.trigger_wrist_button(unpaired_ctx(), 1_000),
            Some(BridgeControlEvent::PairingCameraOpen { .. })
        ));
        assert_eq!(
            gate.sync_context(muted_unpaired_ctx(), 1_500),
            Some(BridgeControlEvent::PairingCameraClose {
                reason: PairingCameraCloseReason::MicMuted
            })
        );
        assert_eq!(gate.state(), PairingGateState::Idle);

        // Sau cooldown, mở lại rồi chuyển sang paired -> đóng ngay lý do Paired.
        assert!(matches!(
            gate.trigger_wrist_button(unpaired_ctx(), 5_000),
            Some(BridgeControlEvent::PairingCameraOpen { .. })
        ));
        assert_eq!(
            gate.sync_context(paired_ctx(), 5_500),
            Some(BridgeControlEvent::PairingCameraClose {
                reason: PairingCameraCloseReason::Paired
            })
        );
        assert_eq!(gate.state(), PairingGateState::Idle);
    }
}
