//! Thu micro thẳng từ hệ điều hành, dùng cho bản macOS.
//!
//! Trên macOS, mở micro qua WebView gây hai hậu quả cho các app khác:
//!
//! - `echoCancellation: true` dựng voice-processing unit của Apple, thứ này hạ âm lượng
//!   mọi app khác (đo ngày 22/12/2026: còn 17,8 %) suốt lúc micro mở;
//! - kể cả khi tắt khử vọng, `AudioContext` xử lý micro vẫn giữ loa, và loa bị giữ thì
//!   Siri rời chế độ nghe thường trực.
//!
//! Luồng ở đây chỉ mở đầu vào, nên không có hậu quả nào trong hai điều trên. Đổi lại tiếng
//! của Lyra không còn được macOS khử: phiên thoại phải bật AEC3 của lõi
//! ([`crate::webrtc::session::VoiceSessionAudio::enable_aec`]).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use sonora::config::{HighPassFilter, NoiseSuppression};
use sonora::{AudioProcessing, Config, StreamConfig};

pub const SAMPLE_RATE: u32 = 16_000;
/// 16 ms @ 16 kHz, khớp `frameSize` của worklet micro trong giao diện.
pub const FRAME_SAMPLES: usize = 256;
const APM_FRAME: usize = (SAMPLE_RATE / 100) as usize;
/// Nhịp kiểm tra micro mặc định có đổi (cắm tai nghe) hay luồng có hỏng không.
const DEVICE_POLL: Duration = Duration::from_secs(1);
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);

/// Một khung 16 ms: `raw` để khử vọng và nhận dạng, `clean` (đã lọc trầm, khử ồn) để đo mức
/// âm và cắt cụm đánh thức. AEC3 cần tín hiệu chưa qua khử ồn nên phải giữ cả hai.
pub type OnFrame = Box<dyn FnMut(&[f32], &[f32]) + Send>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicError {
    NoDevice(String),
    Failed(String),
}

impl std::fmt::Display for MicError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoDevice(message) | Self::Failed(message) => f.write_str(message),
        }
    }
}

/// Bộ đổi tần số lấy mẫu chạy liên tục về 16 kHz (sinc cửa sổ Hann, bảng hệ số dựng sẵn).
struct Resampler {
    /// Hệ số cho từng pha con; một pha là một vị trí lẻ giữa hai mẫu vào.
    phases: Vec<Vec<f32>>,
    step: usize,
    phase: usize,
    input: VecDeque<f32>,
}

impl Resampler {
    const ZERO_CROSSINGS: f64 = 16.0;

    fn new(source_rate: u32) -> Self {
        let source_rate = source_rate.max(1);
        let divisor = gcd(source_rate, SAMPLE_RATE);
        let phase_count = (SAMPLE_RATE / divisor) as usize;
        let step = (source_rate / divisor) as usize;
        let cutoff = (f64::from(SAMPLE_RATE) / f64::from(source_rate)).min(1.0);
        let half_width = Self::ZERO_CROSSINGS / cutoff;
        let half = half_width.ceil() as usize;
        let phases = (0..phase_count)
            .map(|phase| {
                let center = half as f64 + phase as f64 / phase_count as f64;
                let taps: Vec<f64> = (0..2 * half + 1)
                    .map(|k| hann_sinc(k as f64 - center, cutoff, half_width))
                    .collect();
                let sum: f64 = taps.iter().sum();
                taps.iter().map(|tap| (tap / sum) as f32).collect()
            })
            .collect();
        Self {
            phases,
            step,
            phase: 0,
            input: VecDeque::new(),
        }
    }

    fn push(&mut self, samples: &[f32], out: &mut Vec<f32>) {
        self.input.extend(samples);
        loop {
            let taps = &self.phases[self.phase];
            if self.input.len() < taps.len() {
                return;
            }
            out.push(taps.iter().zip(&self.input).map(|(t, s)| t * s).sum());
            let next = self.phase + self.step;
            self.phase = next % self.phases.len();
            let consumed = (next / self.phases.len()).min(self.input.len());
            self.input.drain(..consumed);
        }
    }
}

fn hann_sinc(distance: f64, cutoff: f64, half_width: f64) -> f64 {
    if distance.abs() >= half_width {
        return 0.0;
    }
    let x = std::f64::consts::PI * cutoff * distance;
    let sinc = if x.abs() < 1e-9 { 1.0 } else { x.sin() / x };
    sinc * 0.5 * (1.0 + (std::f64::consts::PI * distance / half_width).cos())
}

fn gcd(a: u32, b: u32) -> u32 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// Đổi âm thanh thô của thiết bị thành các khung 16 ms đều nhau.
struct FrameBuilder {
    resampler: Resampler,
    noise: AudioProcessing,
    resampled: Vec<f32>,
    pending: VecDeque<f32>,
    raw: VecDeque<f32>,
    clean: VecDeque<f32>,
}

impl FrameBuilder {
    fn new(source_rate: u32) -> Self {
        let stream = StreamConfig::new(SAMPLE_RATE, 1);
        let noise = AudioProcessing::builder()
            .config(Config {
                high_pass_filter: Some(HighPassFilter::default()),
                noise_suppression: Some(NoiseSuppression::default()),
                ..Default::default()
            })
            .capture_config(stream)
            .render_config(stream)
            .build();
        Self {
            resampler: Resampler::new(source_rate),
            noise,
            resampled: Vec::new(),
            pending: VecDeque::new(),
            raw: VecDeque::new(),
            clean: VecDeque::new(),
        }
    }

    fn push(&mut self, samples: &[f32], on_frame: &mut OnFrame) {
        self.resampled.clear();
        self.resampler.push(samples, &mut self.resampled);
        self.pending.extend(self.resampled.iter().map(|s| {
            if s.is_finite() {
                s.clamp(-1.0, 1.0)
            } else {
                0.0
            }
        }));
        while self.pending.len() >= APM_FRAME {
            let input: Vec<f32> = self.pending.drain(..APM_FRAME).collect();
            let mut output = [0.0f32; APM_FRAME];
            if let Err(error) = self
                .noise
                .process_capture_f32(&[&input[..]], &mut [&mut output[..]])
            {
                tracing::warn!("Khử ồn micro lỗi, dùng âm thô: {error:?}");
                output.copy_from_slice(&input);
            }
            self.raw.extend(input);
            self.clean.extend(output);
        }
        while self.raw.len() >= FRAME_SAMPLES {
            let raw: Vec<f32> = self.raw.drain(..FRAME_SAMPLES).collect();
            let clean: Vec<f32> = self.clean.drain(..FRAME_SAMPLES).collect();
            on_frame(&raw, &clean);
        }
    }
}

enum Message {
    Audio(Vec<f32>),
    StreamFailed(String),
    Stop,
}

/// Luồng cpal đang chạy; thả ra là thiết bị dừng.
///
/// Chỉ thả `cpal::Stream` thì chưa đủ: với thiết bị mở theo tên, cpal 0.15 giữ một bản sao của
/// luồng trong bộ theo dõi rút thiết bị nằm ngay trong luồng đó, nên nó sống mãi và micro vẫn
/// thu sau khi giao diện đã báo tắt.
struct RunningStream(cpal::Stream);

impl Drop for RunningStream {
    fn drop(&mut self) {
        if let Err(error) = self.0.pause() {
            tracing::warn!("Không dừng được luồng âm thanh: {error}");
        }
    }
}

struct OpenStream {
    /// Giữ luồng sống; thả ra là macOS đóng micro.
    _stream: RunningStream,
    name: String,
    sample_rate: u32,
}

/// Micro đang mở. Thả ra thì luồng thu dừng và micro đóng trước khi `drop` trả về.
pub struct MicCapture {
    device_name: String,
    sender: mpsc::Sender<Message>,
    worker: Option<JoinHandle<()>>,
}

impl MicCapture {
    /// Mở micro tên `device_name`, hoặc micro mặc định của hệ thống khi để `None`.
    pub fn start(device_name: Option<String>, on_frame: OnFrame) -> Result<Self, MicError> {
        let (sender, receiver) = mpsc::channel();
        let (opened_tx, opened_rx) = mpsc::channel();
        let worker_sender = sender.clone();
        let worker = std::thread::Builder::new()
            .name("liva-mic".to_string())
            .spawn(move || {
                // `cpal::Stream` không chuyển được giữa các luồng nên mở và đóng đều ở đây.
                match open_stream(device_name.as_deref(), &worker_sender) {
                    Ok(stream) => {
                        let _ = opened_tx.send(Ok(stream.name.clone()));
                        run_capture(stream, device_name, worker_sender, receiver, on_frame);
                    }
                    Err(error) => {
                        let _ = opened_tx.send(Err(error));
                    }
                }
            })
            .map_err(|e| MicError::Failed(format!("Không tạo được luồng thu micro: {e}")))?;

        match opened_rx.recv_timeout(OPEN_TIMEOUT) {
            Ok(Ok(device_name)) => Ok(Self {
                device_name,
                sender,
                worker: Some(worker),
            }),
            Ok(Err(error)) => Err(error),
            Err(_) => {
                let _ = sender.send(Message::Stop);
                Err(MicError::Failed("Micro không phản hồi khi mở".to_string()))
            }
        }
    }

    pub fn device_name(&self) -> &str {
        &self.device_name
    }
}

impl Drop for MicCapture {
    fn drop(&mut self) {
        let _ = self.sender.send(Message::Stop);
        if let Some(worker) = self.worker.take()
            && worker.thread().id() != std::thread::current().id()
        {
            let _ = worker.join();
        }
    }
}

fn run_capture(
    first: OpenStream,
    wanted: Option<String>,
    sender: mpsc::Sender<Message>,
    receiver: mpsc::Receiver<Message>,
    mut on_frame: OnFrame,
) {
    let mut frames = FrameBuilder::new(first.sample_rate);
    let mut stream = Some(first);
    let mut last_check = Instant::now();
    loop {
        match receiver.recv_timeout(DEVICE_POLL) {
            Ok(Message::Audio(samples)) => frames.push(&samples, &mut on_frame),
            Ok(Message::StreamFailed(error)) => {
                tracing::warn!("Luồng micro hỏng, sẽ mở lại: {error}");
                stream = None;
            }
            Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if last_check.elapsed() < DEVICE_POLL {
            continue;
        }
        last_check = Instant::now();
        // Micro do người dùng chỉ định thì giữ nguyên; micro mặc định thì đi theo hệ thống.
        let moved = wanted.is_none()
            && matches!(
                (&stream, default_input_name()),
                (Some(current), Some(name)) if current.name != name
            );
        if stream.is_some() && !moved {
            continue;
        }
        drop(stream.take());
        match open_stream(wanted.as_deref(), &sender) {
            Ok(reopened) => {
                tracing::info!(device = %reopened.name, "Đã mở lại micro");
                frames = FrameBuilder::new(reopened.sample_rate);
                stream = Some(reopened);
            }
            Err(error) => tracing::debug!("Chưa mở lại được micro: {error}"),
        }
    }
}

fn default_input_name() -> Option<String> {
    cpal::default_host().default_input_device()?.name().ok()
}

fn open_stream(
    wanted: Option<&str>,
    sender: &mpsc::Sender<Message>,
) -> Result<OpenStream, MicError> {
    let host = cpal::default_host();
    let device = match wanted {
        None => host.default_input_device(),
        Some(name) => host
            .input_devices()
            .map_err(|e| MicError::Failed(format!("Không liệt kê được micro: {e}")))?
            .find(|device| device.name().is_ok_and(|found| found == name)),
    }
    .ok_or_else(|| MicError::NoDevice("Không tìm thấy thiết bị micro nào trên máy.".to_string()))?;

    let name = device.name().unwrap_or_else(|_| "Micro".to_string());
    let config = device
        .default_input_config()
        .map_err(|e| MicError::Failed(format!("Không đọc được cấu hình micro '{name}': {e}")))?;
    if config.sample_format() != cpal::SampleFormat::F32 {
        return Err(MicError::Failed(format!(
            "Micro '{name}' dùng định dạng {:?} chưa hỗ trợ",
            config.sample_format()
        )));
    }
    let sample_rate = config.sample_rate().0;
    let channels = usize::from(config.channels()).max(1);
    let audio = sender.clone();
    let failure = sender.clone();
    let failed = Arc::new(AtomicBool::new(false));
    let stream = device
        .build_input_stream(
            &config.into(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                let mono = data
                    .chunks_exact(channels)
                    .map(|frame| frame.iter().sum::<f32>() / channels as f32)
                    .collect();
                let _ = audio.send(Message::Audio(mono));
            },
            move |error| {
                if !failed.swap(true, Ordering::Relaxed) {
                    let _ = failure.send(Message::StreamFailed(error.to_string()));
                }
            },
            None,
        )
        .map(RunningStream)
        .map_err(|e| MicError::Failed(format!("Không mở được micro '{name}': {e}")))?;
    stream
        .0
        .play()
        .map_err(|e| MicError::Failed(format!("Không chạy được micro '{name}': {e}")))?;
    Ok(OpenStream {
        _stream: stream,
        name,
        sample_rate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn tone(rate: u32, hz: f32, seconds: f32) -> Vec<f32> {
        (0..(rate as f32 * seconds) as usize)
            .map(|i| 0.5 * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin())
            .collect()
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
    }

    fn resample(rate: u32, samples: &[f32], chunk: usize) -> Vec<f32> {
        let mut resampler = Resampler::new(rate);
        let mut out = Vec::new();
        for part in samples.chunks(chunk) {
            resampler.push(part, &mut out);
        }
        out
    }

    #[test]
    fn doi_tan_so_giu_dung_do_dai_va_am_luong_giong_noi() {
        for rate in [16_000, 24_000, 44_100, 48_000, 96_000] {
            let out = resample(rate, &tone(rate, 440.0, 1.0), 512);
            assert!(
                (out.len() as i64 - 16_000).abs() < 80,
                "{rate} Hz ra {} mẫu",
                out.len()
            );
            assert!(
                (rms(&out) - 0.3536).abs() < 0.005,
                "{rate} Hz: rms {}",
                rms(&out)
            );
        }
    }

    #[test]
    fn doi_tan_so_chan_am_tren_8khz_thay_vi_gap_vao_giong_noi() {
        let out = resample(48_000, &tone(48_000, 11_000.0, 1.0), 512);
        assert!(rms(&out) < 0.005, "rms {}", rms(&out));
    }

    #[test]
    fn doi_tan_so_khong_phu_thuoc_cach_chia_khuc() {
        let input = tone(44_100, 700.0, 0.5);
        assert_eq!(resample(44_100, &input, 7), resample(44_100, &input, 4096));
    }

    #[test]
    fn khung_ra_luon_256_mau_va_hai_ban_di_cung_nhau() {
        let sizes = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&sizes);
        let mut on_frame: OnFrame = Box::new(move |raw, clean| {
            seen.lock().unwrap().push((raw.len(), clean.len()));
        });
        let mut frames = FrameBuilder::new(48_000);
        for part in tone(48_000, 300.0, 1.0).chunks(511) {
            frames.push(part, &mut on_frame);
        }
        let sizes = sizes.lock().unwrap();
        assert!((60..=62).contains(&sizes.len()), "{} khung", sizes.len());
        assert!(sizes.iter().all(|s| *s == (FRAME_SAMPLES, FRAME_SAMPLES)));
    }

    #[test]
    fn mau_hong_khong_lot_ra_ngoai() {
        let bad = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&bad);
        let mut on_frame: OnFrame = Box::new(move |raw, clean| {
            if raw.iter().chain(clean).any(|s| !s.is_finite()) {
                flag.store(true, Ordering::Relaxed);
            }
        });
        let mut frames = FrameBuilder::new(16_000);
        let mut input = tone(16_000, 300.0, 0.5);
        input[1_000] = f32::NAN;
        input[2_000] = f32::INFINITY;
        frames.push(&input, &mut on_frame);
        assert!(!bad.load(Ordering::Relaxed));
    }

    /// Dùng loa (phát khoảng lặng) thay micro để không xin quyền; cpal dựng hai chiều như nhau.
    #[cfg(target_os = "macos")]
    #[test]
    fn tha_luong_mo_theo_ten_thi_thiet_bi_dung_han() {
        use std::sync::atomic::AtomicUsize;

        let host = cpal::default_host();
        let Some(name) = host.default_output_device().and_then(|d| d.name().ok()) else {
            return;
        };
        let device = host
            .output_devices()
            .unwrap()
            .find(|d| d.name().is_ok_and(|found| found == name))
            .unwrap();
        let config = device.default_output_config().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let stream = RunningStream(
            device
                .build_output_stream(
                    &config.into(),
                    move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                        data.fill(0.0);
                        counter.fetch_add(1, Ordering::SeqCst);
                    },
                    |_| {},
                    None,
                )
                .unwrap(),
        );
        stream.0.play().unwrap();
        let started = Instant::now();
        while calls.load(Ordering::SeqCst) == 0 {
            assert!(started.elapsed() < Duration::from_secs(5), "loa không chạy");
            std::thread::sleep(Duration::from_millis(5));
        }

        drop(stream);
        let after_drop = calls.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(calls.load(Ordering::SeqCst), after_drop);
    }

    #[test]
    fn chon_micro_khong_ton_tai_thi_bao_khong_co_thiet_bi() {
        let result = MicCapture::start(
            Some("Micro không hề tồn tại 9f2c".to_string()),
            Box::new(|_, _| {}),
        );
        // Máy CI không có dịch vụ âm thanh thì lỗi ngay ở bước liệt kê.
        assert!(result.is_err());
    }
}
