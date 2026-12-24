//! Self-echo cancellation via Sonora (pure-Rust WebRTC AEC3, BSD-3-Clause).
//!
//! LIVA's own TTS voice, played on the user's speakers, can leak back into
//! their physical microphone and re-appear in the next `OP_MIC_IN` capture —
//! this is what makes barge-in transcripts noisy. The far-end reference
//! AEC3 needs is exactly the PCM we just sent as `OP_SPEAKER_OUT`, so
//! [`SelfEchoCanceller::push_render`] is fed from the same chunk emission
//! point pipeline.rs already has, resampled down to the AEC's 16kHz
//! operating rate (matching the mic/VAD/STT rate — no resampling needed on
//! the capture side). This only cancels *LIVA's own voice*; game audio
//! playing through the OS mixer isn't visible to this process and would
//! need a WASAPI loopback capture to address (out of scope here).
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use sonora::config::{EchoCanceller, TransparentModeType};
use sonora::{AudioProcessing, Config, StreamConfig};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

const SAMPLE_RATE: u32 = 16000;
/// Dải tần số nguồn chấp nhận được cho `push_render`/`push_loopback_render`.
/// Ngoài dải (kể cả 0, vốn làm `ratio = inf` và vòng nội suy chạy không dừng)
/// thì bỏ khúc âm thanh thay vì panic/đệm vô hạn.
const MIN_SOURCE_RATE: u32 = 1_000;
const MAX_SOURCE_RATE: u32 = 768_000;

fn is_valid_source_rate(rate: u32) -> bool {
    (MIN_SOURCE_RATE..=MAX_SOURCE_RATE).contains(&rate)
}
const FRAME_SIZE: usize = (SAMPLE_RATE / 100) as usize; // 10ms, Sonora's required frame size
const SILENCE_EPSILON: f32 = 1e-5;
/// Tiếng mic chưa khử vọng giữ lại để nghe lại lệnh dừng ngắn: đủ một đoạn dài nhất cộng độ trễ.
const RECENT_MIC_SAMPLES: usize = crate::webrtc::stop_command::STOP_CHECK_MAX_SAMPLES + 8_000;

/// Đo xem loa có lọt vào mic không. Lúc loa phát, tiếng mic luôn gồm cả tiếng vọng, nên tỉ số mic trên
/// loa của khoảng yên nhất là mức vọng cao nhất có thể có.
#[derive(Default)]
struct EchoLevel {
    render_energy: f64,
    mic_energy: f64,
    frames: usize,
    /// Năng lượng loa và mic của khoảng ngay trước.
    previous: Option<(f64, f64)>,
    /// Tỉ số năng lượng mic trên loa của các khoảng gần nhất.
    ratios: VecDeque<f64>,
}

impl EchoLevel {
    const BLOCK_FRAMES: usize = 50; // 0,5 giây
    const BLOCKS: usize = 4;
    const MIN_BLOCKS: usize = 2;
    /// Khoảng loa phát nhỏ hơn chừng này (-46 dBFS) thì không đủ để kết luận.
    const MIN_RENDER_POWER: f64 = 2.5e-5;
    /// Mic nhỏ hơn chừng này (-100 dBFS) là đang bị tắt câm: không nghe được gì nên không nói lên mức vọng.
    const MIN_MIC_POWER: f64 = 1e-10;
    /// Dưới mức này coi như mic không có vọng.
    const NO_ECHO_DB: f64 = -40.0;

    fn push(&mut self, render: &[f32], mic: &[f32]) {
        let energy = |x: &[f32]| x.iter().map(|&s| f64::from(s * s)).sum::<f64>();
        self.render_energy += energy(render);
        self.mic_energy += energy(mic);
        self.frames += 1;
        if self.frames < Self::BLOCK_FRAMES {
            return;
        }
        let block = (self.render_energy, self.mic_energy);
        // Vọng tới mic trễ, có khi vài trăm mili giây: so loa của một khoảng với mic của khoảng đó và
        // khoảng kế tiếp.
        let samples = (self.frames * FRAME_SIZE) as f64;
        if let Some((render, mic)) = self.previous.replace(block)
            && render > Self::MIN_RENDER_POWER * samples
            && mic.min(block.1) > Self::MIN_MIC_POWER * samples
        {
            self.ratios.push_back((mic + block.1) / render);
            if self.ratios.len() > Self::BLOCKS {
                self.ratios.pop_front();
            }
        }
        (self.render_energy, self.mic_energy, self.frames) = (0.0, 0.0, 0);
    }

    fn db(&self) -> Option<f64> {
        if self.ratios.len() < Self::MIN_BLOCKS {
            return None;
        }
        let quietest = self.ratios.iter().copied().fold(f64::INFINITY, f64::min);
        Some(10.0 * quietest.max(1e-12).log10())
    }

    fn no_echo(&self) -> bool {
        self.db().is_some_and(|db| db < Self::NO_ECHO_DB)
    }
}

pub struct SelfEchoCanceller {
    apm: AudioProcessing,
    echo_level: EchoLevel,
    render_queue: VecDeque<f32>,
    capture_pending: VecDeque<f32>,
    /// Tiếng mic gần nhất, chưa khử vọng.
    recent_mic: VecDeque<f32>,
    tts_queued: usize,
    /// Số mẫu im lặng bù trễ đầu mỗi lượt phát TTS (0 cho desktop; mặc định 150 ms = 2 400 mẫu
    /// @ 16 kHz cho phiên Cốc không có `hardware_aec`, thẻ `KM14-2` / `N42`).
    render_delay_samples: usize,
}

impl SelfEchoCanceller {
    /// Bounded render delay queue ceiling: 2 seconds @ 16kHz (32,000 samples).
    /// Prevents delay drift between render reference and mic capture, and eliminates memory leaks.
    pub const MAX_RENDER_QUEUE_SAMPLES: usize = 16_000 * 2;
    /// Trần trên an toàn cho độ trễ bù tham chiếu render (ms) của phiên Cốc không có `hardware_aec`.
    pub const MAX_RENDER_DELAY_MS: u32 = 500;

    pub fn new() -> Self {
        Self::with_render_delay_ms(0)
    }

    /// Khởi tạo bộ khử vọng AEC3 với độ trễ bù tham chiếu render `render_delay_ms` (kẹp trong
    /// `0..=MAX_RENDER_DELAY_MS`). Khi `> 0`, mỗi đầu lượt phát TTS sẽ tự đệm đúng số mẫu im lặng
    /// tương ứng ở 16 kHz trước khung tham chiếu đầu tiên để căn hàng với vòng trễ loa-micro qua LAN.
    pub fn with_render_delay_ms(render_delay_ms: u32) -> Self {
        let clamped_ms = render_delay_ms.min(Self::MAX_RENDER_DELAY_MS);
        let render_delay_samples = (clamped_ms as usize) * (SAMPLE_RATE as usize / 1000);
        let stream_config = StreamConfig::new(SAMPLE_RATE, 1);
        // Use WebRTC's HMM transparent-mode classifier instead of Legacy:
        // when no acoustic echo is present (e.g. headset), Legacy stays in
        // aggressive suppression for 6+ seconds and swallows barge-in speech,
        // while Hmm transitions in ~1.9s and preserves full linear cancellation
        // whenever real speaker-to-mic echo exists.
        let echo_canceller = EchoCanceller {
            transparent_mode: TransparentModeType::Hmm,
            ..EchoCanceller::default()
        };
        let config = Config {
            echo_canceller: Some(echo_canceller),
            ..Default::default()
        };
        let apm = AudioProcessing::builder()
            .config(config)
            .capture_config(stream_config)
            .render_config(stream_config)
            .build();

        Self {
            apm,
            echo_level: EchoLevel::default(),
            render_queue: VecDeque::new(),
            capture_pending: VecDeque::new(),
            recent_mic: VecDeque::new(),
            tts_queued: 0,
            render_delay_samples,
        }
    }

    /// Độ trễ bù tham chiếu render đã cấu hình cho phiên này (ms).
    pub fn render_delay_ms(&self) -> u32 {
        (self.render_delay_samples / (SAMPLE_RATE as usize / 1000)) as u32
    }

    /// Feed audio LIVA is about to play (any sample rate — TTS voices run at
    /// 22050/24000Hz) as the AEC's far-end reference. Linearly resampled to
    /// 16kHz and queued; a following `process_capture` call registers it.
    pub fn push_render(&mut self, samples: &[f32], source_rate: u32) {
        if samples.is_empty() {
            return;
        }
        if !is_valid_source_rate(source_rate) {
            tracing::warn!("AEC push_render: bỏ khúc có source_rate = {source_rate} Hz ngoài dải");
            return;
        }
        // Drop any stale pure-silence loopback prefix accumulated while idle
        // so the first TTS frame aligns at sample 0 instead of sitting behind
        // unconsumed OS-mixer zeros.
        if self.tts_queued == 0
            && !self.render_queue.is_empty()
            && self.render_queue.iter().all(|&s| s.abs() < SILENCE_EPSILON)
        {
            self.render_queue.clear();
        }
        // N42 (KM14-2): với phiên Cốc không có `hardware_aec`, chèn đúng một khoảng đệm im lặng
        // ở đầu lượt phát TTS mới (khi hàng đợi đang rỗng) để căn hàng tham chiếu với trễ LAN/loa.
        // Các khúc TTS kế tiếp trong cùng lượt nối liền không chèn thêm khoảng lặng.
        if self.tts_queued == 0 && self.render_queue.is_empty() && self.render_delay_samples > 0 {
            self.render_queue
                .extend(std::iter::repeat_n(0.0f32, self.render_delay_samples));
        }
        let mut pushed = 0usize;
        if source_rate == SAMPLE_RATE {
            for &s in samples {
                let sample = if s.is_finite() {
                    s.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                self.render_queue.push_back(sample);
                pushed += 1;
            }
        } else {
            let ratio = SAMPLE_RATE as f64 / source_rate as f64;
            let out_len = ((samples.len() as f64) * ratio).round() as usize;
            for i in 0..out_len {
                let src_pos = i as f64 / ratio;
                let idx = src_pos.floor() as usize;
                let frac = (src_pos - idx as f64) as f32;
                let a = samples[idx.min(samples.len() - 1)];
                let b = samples[(idx + 1).min(samples.len() - 1)];
                let interp = a + (b - a) * frac;
                let sample = if interp.is_finite() {
                    interp.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                self.render_queue.push_back(sample);
                pushed += 1;
            }
        }
        self.tts_queued = self.tts_queued.saturating_add(pushed);

        if self.render_queue.len() > Self::MAX_RENDER_QUEUE_SAMPLES {
            let overflow = self.render_queue.len() - Self::MAX_RENDER_QUEUE_SAMPLES;
            self.render_queue.drain(0..overflow);
            // `tts_queued` counts unmixed TTS samples at the tail of `render_queue`;
            // draining from the front only trims `tts_queued` if the drain reaches the tail.
            self.tts_queued = self.tts_queued.min(self.render_queue.len());
        }
    }

    /// Feed desktop loopback audio (e.g. from Windows WASAPI loopback capture)
    /// as an additional far-end reference for AEC3. Mixes sample-by-sample with
    /// any pending TTS render audio in the queue, saturation-clamping to [-1.0, 1.0]
    /// to avoid signal distortion in the echo canceller.
    pub fn push_loopback_render(&mut self, samples: &[f32], source_rate: u32) {
        if samples.is_empty() {
            return;
        }
        if !is_valid_source_rate(source_rate) {
            tracing::warn!(
                "AEC push_loopback_render: bỏ khúc có source_rate = {source_rate} Hz ngoài dải"
            );
            return;
        }
        let resampled: Vec<f32> = if source_rate == SAMPLE_RATE {
            samples
                .iter()
                .map(|&s| {
                    if s.is_finite() {
                        s.clamp(-1.0, 1.0)
                    } else {
                        0.0
                    }
                })
                .collect()
        } else {
            let ratio = SAMPLE_RATE as f64 / source_rate as f64;
            let out_len = ((samples.len() as f64) * ratio).round() as usize;
            let mut res = Vec::with_capacity(out_len);
            for i in 0..out_len {
                let src_pos = i as f64 / ratio;
                let idx = src_pos.floor() as usize;
                let frac = (src_pos - idx as f64) as f32;
                let a = samples[idx.min(samples.len() - 1)];
                let b = samples[(idx + 1).min(samples.len() - 1)];
                let interp = a + (b - a) * frac;
                let val = if interp.is_finite() {
                    interp.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                res.push(val);
            }
            res
        };

        // Mix with pending TTS samples that have not yet had loopback mixed in.
        // Once tts_queued is exhausted, append new loopback samples chronologically to the FIFO queue.
        let mix_budget = self.tts_queued.min(resampled.len());
        let queue_len = self.render_queue.len();
        let mix_start = queue_len.saturating_sub(self.tts_queued);

        for (idx, &sample) in resampled.iter().enumerate() {
            if idx < mix_budget && mix_start + idx < queue_len {
                let mixed = (self.render_queue[mix_start + idx] + sample).clamp(-1.0, 1.0);
                self.render_queue[mix_start + idx] = mixed;
            } else {
                self.render_queue.push_back(sample);
            }
        }
        self.tts_queued = self.tts_queued.saturating_sub(mix_budget);

        if self.render_queue.len() > Self::MAX_RENDER_QUEUE_SAMPLES {
            let overflow = self.render_queue.len() - Self::MAX_RENDER_QUEUE_SAMPLES;
            self.render_queue.drain(0..overflow);
            // `tts_queued` counts unmixed TTS samples at the tail of `render_queue`;
            // draining from the front only trims `tts_queued` if the drain reaches the tail.
            self.tts_queued = self.tts_queued.min(self.render_queue.len());
        }
    }

    /// Feed real-time OS loopback audio from [`WasapiLoopbackCapturer`].
    ///
    /// Pure digital silence from an idle Windows output mixer is skipped:
    /// mixing zeros into queued TTS samples is a no-op that would otherwise
    /// double-decrement `tts_queued` or interleave dead zeros between paced
    /// TTS reference frames, shifting AEC3 delay out of lock. Any non-silent
    /// desktop audio (music, games, OS sounds) forwards directly to
    /// `push_loopback_render`.
    pub(crate) fn push_os_loopback_render(&mut self, samples: &[f32], source_rate: u32) {
        if samples
            .iter()
            .all(|&s| !s.is_finite() || s.abs() < SILENCE_EPSILON)
        {
            return;
        }
        self.push_loopback_render(samples, source_rate);
    }

    /// Clear all queued far-end render reference audio.
    /// Call this on barge-in / playback cancellation so unplayed audio
    /// does not bleed into the echo canceller during user speech.
    pub fn clear_render(&mut self) {
        self.render_queue.clear();
        self.tts_queued = 0;
    }

    /// `len` mẫu mic cuối cùng, chưa khử vọng. Không đủ thì trả phần đang có.
    pub fn recent_mic(&self, len: usize) -> Vec<f32> {
        let skip = self.recent_mic.len().saturating_sub(len);
        self.recent_mic.iter().skip(skip).copied().collect()
    }

    /// Reset both render queue and capture pending buffers.
    pub fn reset(&mut self) {
        if let Some(db) = self.echo_level.db() {
            tracing::info!(
                echo_at_most_db = db.round(),
                bypassed = self.echo_level.no_echo(),
                "[AEC] Mức vọng loa vào mic trong lượt vừa rồi"
            );
        }
        self.render_queue.clear();
        self.capture_pending.clear();
        self.tts_queued = 0;
    }

    /// Returns the number of far-end render samples currently queued.
    pub fn render_queue_len(&self) -> usize {
        self.render_queue.len()
    }

    #[cfg(test)]
    pub(crate) fn drain_render_for_test(&mut self) -> Vec<f32> {
        self.tts_queued = 0;
        self.render_queue.drain(..).collect()
    }

    /// Cancel LIVA's own voice out of a 16kHz mono mic buffer of arbitrary
    /// length. Internally reblocks to Sonora's fixed 10ms/160-sample frames;
    /// any leftover tail shorter than one frame is carried to the next call.
    pub fn process_capture(&mut self, samples: &[f32]) -> Result<Vec<f32>, String> {
        for &s in samples {
            let sanitized = if s.is_finite() {
                s.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            self.capture_pending.push_back(sanitized);
            self.recent_mic.push_back(sanitized);
        }
        let excess = self.recent_mic.len().saturating_sub(RECENT_MIC_SAMPLES);
        self.recent_mic.drain(..excess);
        let mut out = Vec::with_capacity(samples.len());

        while self.capture_pending.len() >= FRAME_SIZE {
            let mut mic_frame = [0.0f32; FRAME_SIZE];
            for sample in &mut mic_frame {
                *sample = self.capture_pending.pop_front().unwrap_or(0.0);
            }

            // Register whatever far-end audio is queued for this tick before
            // cancelling — if nothing is playing, there's no echo to model,
            // so we simply skip the render call for this frame.
            let mut render_frame = [0.0f32; FRAME_SIZE];
            if self.render_queue.len() >= FRAME_SIZE {
                for sample in &mut render_frame {
                    *sample = self.render_queue.pop_front().unwrap_or(0.0);
                }
                // `tts_queued` tracks unmixed TTS samples at the tail of `render_queue`.
                // Clamping to `render_queue.len()` avoids double-decrementing `tts_queued`
                // when front samples were already mixed by `push_loopback_render`.
                self.tts_queued = self.tts_queued.min(self.render_queue.len());
                let mut render_out = [0.0f32; FRAME_SIZE];
                self.apm
                    .process_render_f32(&[&render_frame[..]], &mut [&mut render_out[..]])
                    .map_err(|e| format!("AEC3 process_render failed: {:?}", e))?;
            }

            self.echo_level.push(&render_frame, &mic_frame);

            let mut capture_out = [0.0f32; FRAME_SIZE];
            self.apm
                .process_capture_f32(&[&mic_frame[..]], &mut [&mut capture_out[..]])
                .map_err(|e| format!("AEC3 process_capture failed: {:?}", e))?;

            // Mic không có vọng (đeo tai nghe): AEC3 chỉ làm mất tiếng người dùng, nên giữ tiếng gốc.
            if self.echo_level.no_echo() {
                capture_out = mic_frame;
            }
            for sample in &mut capture_out {
                if !sample.is_finite() {
                    *sample = 0.0;
                } else {
                    *sample = sample.clamp(-1.0, 1.0);
                }
            }
            out.extend_from_slice(&capture_out);
        }

        Ok(out)
    }
}

/// Downmix interleaved multi-channel f32 samples to mono normalized [-1.0, 1.0].
fn downmix_f32_to_mono(data: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        data.iter()
            .map(|&s| {
                if s.is_finite() {
                    s.clamp(-1.0, 1.0)
                } else {
                    0.0
                }
            })
            .collect()
    } else {
        data.chunks_exact(channels)
            .map(|frame| {
                let sum: f32 = frame
                    .iter()
                    .map(|&s| if s.is_finite() { s } else { 0.0 })
                    .sum();
                (sum / channels as f32).clamp(-1.0, 1.0)
            })
            .collect()
    }
}

/// Downmix interleaved multi-channel i16 samples to mono f32 normalized [-1.0, 1.0].
fn downmix_i16_to_mono(data: &[i16], channels: usize) -> Vec<f32> {
    const NORM: f32 = 32768.0;
    if channels <= 1 {
        data.iter()
            .map(|&s| (s as f32 / NORM).clamp(-1.0, 1.0))
            .collect()
    } else {
        data.chunks_exact(channels)
            .map(|frame| {
                let sum: f32 = frame.iter().map(|&s| s as f32 / NORM).sum();
                (sum / channels as f32).clamp(-1.0, 1.0)
            })
            .collect()
    }
}

/// Wrapper around cpal::Stream to allow Send on Windows WASAPI targets where
/// cpal::Stream contains raw pointers (*mut ()). Access is synchronized via Mutex.
#[allow(dead_code)]
struct SendStream(cpal::Stream);
// SAFETY: The cpal stream is owned within a Mutex and only dropped or taken when synchronized.
unsafe impl Send for SendStream {}

struct WasapiLoopbackInner {
    running: Arc<AtomicBool>,
    stream: Mutex<Option<SendStream>>,
    device_name: String,
    sample_rate: u32,
    channels: u16,
}

impl Drop for WasapiLoopbackInner {
    fn drop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.stream.lock() {
            let _ = guard.take();
        }
    }
}

/// Active WASAPI loopback audio capturer capturing the Windows default output endpoint.
///
/// On Windows, calling `build_input_stream` on an output device configures WASAPI with
/// `AUDCLNT_STREAMFLAGS_LOOPBACK`. The captured audio (music, games, TTS) is streamed
/// directly into the AEC's far-end reference buffer via `push_loopback_render`.
#[derive(Clone)]
pub struct WasapiLoopbackCapturer {
    lease: Arc<LoopbackLease>,
    inner: Arc<WasapiLoopbackInner>,
}

type Subscriber = (
    std::sync::Weak<AtomicBool>,
    std::sync::Weak<Mutex<Option<SelfEchoCanceller>>>,
);
struct SharedLoopbackManager {
    inner: Arc<WasapiLoopbackInner>,
    subscribers: Arc<Mutex<Vec<Subscriber>>>,
}

struct LoopbackLease {
    active: Arc<AtomicBool>,
    inner: std::sync::Weak<WasapiLoopbackInner>,
}

impl LoopbackLease {
    fn release(&self, shared: &Mutex<Option<SharedLoopbackManager>>) {
        if !self.active.swap(false, Ordering::SeqCst) {
            return;
        }
        let Some(expected_inner) = self.inner.upgrade() else {
            return;
        };
        let mut slot = shared.lock().unwrap_or_else(|e| e.into_inner());
        let Some(manager) = slot.as_ref() else { return };
        if !Arc::ptr_eq(&manager.inner, &expected_inner) {
            return;
        }
        {
            let mut subs = manager
                .subscribers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            subs.retain(|(flag, weak)| {
                flag.upgrade().is_some_and(|v| v.load(Ordering::SeqCst)) && weak.upgrade().is_some()
            });
            if !subs.is_empty() {
                return;
            }
        }
        manager.inner.running.store(false, Ordering::SeqCst);
        let stream = manager
            .inner
            .stream
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        *slot = None;
        drop(slot);
        drop(stream);
    }
}

impl Drop for LoopbackLease {
    fn drop(&mut self) {
        self.release(&SHARED_LOOPBACK);
    }
}

/// Deliver one downmixed mono loopback frame to all active subscribers without blocking
/// the real-time OS audio callback thread.
fn dispatch_loopback_mono(
    running: &AtomicBool,
    subscribers: &Mutex<Vec<Subscriber>>,
    mono: &[f32],
    sample_rate: u32,
) {
    if !running.load(Ordering::Acquire) {
        return;
    }
    if let Ok(mut list) = subscribers.try_lock() {
        list.retain(|(flag, weak)| {
            if !flag.upgrade().is_some_and(|v| v.load(Ordering::SeqCst)) {
                return false;
            }
            if let Some(strong) = weak.upgrade() {
                if let Ok(mut guard) = strong.try_lock()
                    && let Some(ref mut echo) = *guard
                {
                    echo.push_os_loopback_render(mono, sample_rate);
                }
                true
            } else {
                false
            }
        });
    }
}

static SHARED_LOOPBACK: Mutex<Option<SharedLoopbackManager>> = Mutex::new(None);

impl WasapiLoopbackCapturer {
    /// Create a stopped / idle capturer handle (useful for testing or fallback).
    pub fn new() -> Self {
        let inner = Arc::new(WasapiLoopbackInner {
            running: Arc::new(AtomicBool::new(false)),
            stream: Mutex::new(None),
            device_name: "MockLoopback".to_string(),
            sample_rate: 16000,
            channels: 1,
        });
        Self {
            lease: Arc::new(LoopbackLease {
                active: Arc::new(AtomicBool::new(false)),
                inner: std::sync::Weak::new(),
            }),
            inner,
        }
    }

    /// Discover the default output device and start continuous loopback capture into AEC.
    /// Reuses existing running loopback stream across sessions to avoid hardware stream leaks.
    pub fn start(aec_handle: crate::webrtc::session::SessionAec) -> Result<Self, String> {
        let flag = Arc::new(AtomicBool::new(true));
        let mut shared_guard = SHARED_LOOPBACK.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref manager) = *shared_guard
            && manager.inner.running.load(Ordering::SeqCst)
        {
            let mut subs = manager
                .subscribers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            subs.push((Arc::downgrade(&flag), Arc::downgrade(&aec_handle)));
            return Ok(Self {
                lease: Arc::new(LoopbackLease {
                    active: flag,
                    inner: Arc::downgrade(&manager.inner),
                }),
                inner: manager.inner.clone(),
            });
        }

        let host = cpal::default_host();
        let device = host
            .default_output_device()
            .ok_or_else(|| "No default audio output device available".to_string())?;

        let device_name = device
            .name()
            .unwrap_or_else(|_| "Default Output Device".to_string());

        let supported_config = device.default_output_config().map_err(|e| {
            format!(
                "Failed to query default output config for '{}': {}",
                device_name, e
            )
        })?;

        let sample_rate = supported_config.sample_rate().0;
        let channels = supported_config.channels() as usize;
        let sample_format = supported_config.sample_format();
        let stream_config = supported_config.config();

        let running = Arc::new(AtomicBool::new(true));
        let running_clone = Arc::clone(&running);
        let subscribers: Arc<Mutex<Vec<Subscriber>>> = Arc::new(Mutex::new(vec![(
            Arc::downgrade(&flag),
            Arc::downgrade(&aec_handle),
        )]));
        let subs_clone = Arc::clone(&subscribers);

        let running_err = Arc::clone(&running);
        let err_fn = move |err: cpal::StreamError| {
            tracing::warn!("WASAPI loopback stream error: {err}");
            running_err.store(false, Ordering::SeqCst);
        };

        let stream = match sample_format {
            cpal::SampleFormat::F32 => {
                let r = Arc::clone(&running_clone);
                let subs = Arc::clone(&subs_clone);
                device.build_input_stream(
                    &stream_config,
                    move |data: &[f32], _: &cpal::InputCallbackInfo| {
                        if !r.load(Ordering::Acquire) {
                            return;
                        }
                        let mono = downmix_f32_to_mono(data, channels);
                        dispatch_loopback_mono(&r, &subs, &mono, sample_rate);
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let r = Arc::clone(&running_clone);
                let subs = Arc::clone(&subs_clone);
                device.build_input_stream(
                    &stream_config,
                    move |data: &[i16], _: &cpal::InputCallbackInfo| {
                        if !r.load(Ordering::Acquire) {
                            return;
                        }
                        let mono = downmix_i16_to_mono(data, channels);
                        dispatch_loopback_mono(&r, &subs, &mono, sample_rate);
                    },
                    err_fn,
                    None,
                )
            }
            other => {
                return Err(format!(
                    "Unsupported audio output sample format for loopback: {:?}",
                    other
                ));
            }
        }
        .map_err(|e| format!("Failed to build WASAPI loopback input stream: {}", e))?;

        stream
            .play()
            .map_err(|e| format!("Failed to start WASAPI loopback stream: {}", e))?;

        let inner = Arc::new(WasapiLoopbackInner {
            running,
            stream: Mutex::new(Some(SendStream(stream))),
            device_name,
            sample_rate,
            channels: channels as u16,
        });
        let capturer = Self {
            lease: Arc::new(LoopbackLease {
                active: flag,
                inner: Arc::downgrade(&inner),
            }),
            inner: Arc::clone(&inner),
        };

        let old = shared_guard.replace(SharedLoopbackManager { inner, subscribers });
        drop(shared_guard);
        drop(old);

        Ok(capturer)
    }

    pub fn is_running(&self) -> bool {
        self.lease.active.load(Ordering::SeqCst) && self.inner.running.load(Ordering::SeqCst)
    }

    pub fn stop(&self) {
        self.lease.release(&SHARED_LOOPBACK);
    }

    pub fn device_name(&self) -> &str {
        &self.inner.device_name
    }

    pub fn sample_rate(&self) -> u32 {
        self.inner.sample_rate
    }

    pub fn channels(&self) -> u16 {
        self.inner.channels
    }
}

impl Default for WasapiLoopbackCapturer {
    fn default() -> Self {
        Self::new()
    }
}

impl Default for SelfEchoCanceller {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_stop_is_local_until_last_subscriber() {
        let inner = WasapiLoopbackCapturer::new().inner;
        inner.running.store(true, Ordering::SeqCst);
        let a = LoopbackLease {
            active: Arc::new(AtomicBool::new(true)),
            inner: Arc::downgrade(&inner),
        };
        let b = LoopbackLease {
            active: Arc::new(AtomicBool::new(true)),
            inner: Arc::downgrade(&inner),
        };
        let aec = Arc::new(Mutex::new(None));
        let slot = Mutex::new(Some(SharedLoopbackManager {
            inner: inner.clone(),
            subscribers: Arc::new(Mutex::new(vec![
                (Arc::downgrade(&a.active), Arc::downgrade(&aec)),
                (Arc::downgrade(&b.active), Arc::downgrade(&aec)),
            ])),
        }));
        a.release(&slot);
        a.release(&slot);
        assert!(inner.running.load(Ordering::SeqCst));
        b.release(&slot);
        assert!(!inner.running.load(Ordering::SeqCst));
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn process_capture_preserves_length_and_stays_finite() {
        let mut aec = SelfEchoCanceller::new();
        let mic: Vec<f32> = (0..1600)
            .map(|i| 0.3 * (2.0 * std::f32::consts::PI * 300.0 * i as f32 / 16000.0).sin())
            .collect();
        let out = aec.process_capture(&mic).expect("process_capture");
        assert_eq!(out.len(), 1600);
        assert!(out.iter().all(|s| s.is_finite()));
    }

    /// LD09-02: tần số nguồn 0 (hoặc ngoài dải) làm `ratio = inf`, vòng nội suy
    /// chạy tới `usize::MAX` mẫu. Phải bỏ khúc ngay, hàng đợi không đổi.
    #[test]
    fn ld09_02_source_rate_ngoai_dai_bi_bo_khong_dem_vo_han() {
        let mut aec = SelfEchoCanceller::new();
        let chunk = vec![0.1f32; 160];
        for rate in [0u32, 1, 999, 768_001, u32::MAX] {
            aec.push_render(&chunk, rate);
            aec.push_loopback_render(&chunk, rate);
            assert_eq!(aec.render_queue_len(), 0, "rate {rate} phải bị bỏ");
        }
        aec.push_render(&chunk, 16_000);
        assert_eq!(aec.render_queue_len(), 160);
        let mut aec = SelfEchoCanceller::new();
        aec.push_loopback_render(&vec![0.1f32; 480], 48_000);
        assert_eq!(aec.render_queue_len(), 160);
    }

    #[test]
    fn push_render_resamples_and_does_not_panic_with_mismatched_rates() {
        let mut aec = SelfEchoCanceller::new();
        let tts_chunk: Vec<f32> = vec![0.1; 2205]; // 100ms @ 22050Hz (Piper's rate)
        aec.push_render(&tts_chunk, 22050);
        assert!(!aec.render_queue.is_empty());

        let mic: Vec<f32> = vec![0.05; 1600];
        let out = aec
            .process_capture(&mic)
            .expect("process_capture with render queued");
        assert_eq!(out.len(), 1600);
        assert!(out.iter().all(|s| s.is_finite()));
    }

    #[test]
    fn leftover_tail_shorter_than_one_frame_is_carried_over() {
        let mut aec = SelfEchoCanceller::new();
        let first = vec![0.0f32; 100]; // < FRAME_SIZE (160)
        let out1 = aec.process_capture(&first).expect("first call");
        assert!(out1.is_empty(), "partial frame should not emit output yet");

        let second = vec![0.0f32; 100];
        let out2 = aec.process_capture(&second).expect("second call");
        assert_eq!(
            out2.len(),
            FRAME_SIZE,
            "combined 200 samples should flush one 160-frame"
        );
    }

    #[test]
    fn push_loopback_render_mixes_cleanly_with_existing_tts_render() {
        let mut aec = SelfEchoCanceller::new();
        // 1. Push TTS reference audio: 320 samples @ 0.4 amplitude
        let tts_chunk = vec![0.4f32; 320];
        aec.push_render(&tts_chunk, 16000);
        assert_eq!(aec.render_queue.len(), 320);

        // 2. Push desktop loopback audio: 320 samples @ 0.5 amplitude
        let loopback_chunk = vec![0.5f32; 320];
        aec.push_loopback_render(&loopback_chunk, 16000);
        // Queue length remains 320 because samples were mixed
        assert_eq!(aec.render_queue.len(), 320);
        // Mixed value should be 0.4 + 0.5 = 0.9
        assert!((aec.render_queue[0] - 0.9).abs() < 1e-4);

        // 3. Push new TTS + extreme loopback audio to test clamp (-1.0 to 1.0)
        let tts_chunk2 = vec![0.5f32; 160];
        aec.push_render(&tts_chunk2, 16000);
        let extreme_chunk = vec![0.8f32; 160];
        aec.push_loopback_render(&extreme_chunk, 16000);
        assert_eq!(aec.render_queue[320], 1.0, "should clamp to 1.0");

        // 4. Process capture successfully with mixed render stream
        let mic = vec![0.1f32; 320];
        let out = aec
            .process_capture(&mic)
            .expect("process_capture with mixed loopback");
        assert_eq!(out.len(), 320);
        assert!(out.iter().all(|s| s.is_finite()));
    }

    #[test]
    fn wasapi_loopback_capturer_lifecycle() {
        let capturer = WasapiLoopbackCapturer::new();
        assert!(!capturer.is_running());
        capturer.stop();
        assert!(!capturer.is_running());
    }

    #[test]
    fn render_queue_caps_at_max_ceiling_and_discards_oldest() {
        let mut aec = SelfEchoCanceller::new();
        // Push 40,000 samples (exceeding MAX_RENDER_QUEUE_SAMPLES = 32,000)
        let large_chunk = vec![0.3f32; 40_000];
        aec.push_render(&large_chunk, 16000);

        assert_eq!(
            aec.render_queue_len(),
            SelfEchoCanceller::MAX_RENDER_QUEUE_SAMPLES
        );
        assert_eq!(aec.render_queue.len(), 32_000);
    }

    #[test]
    fn clear_render_and_reset_wipe_internal_buffers() {
        let mut aec = SelfEchoCanceller::new();
        aec.push_render(&[0.2f32; 320], 16000);
        let _ = aec.process_capture(&[0.1f32; 100]); // 100 samples < 160 leaves capture_pending
        assert_eq!(aec.render_queue_len(), 320);
        assert_eq!(aec.capture_pending.len(), 100);

        aec.clear_render();
        assert_eq!(aec.render_queue_len(), 0);
        assert_eq!(aec.capture_pending.len(), 100);

        aec.reset();
        assert_eq!(aec.render_queue_len(), 0);
        assert_eq!(aec.capture_pending.len(), 0);
    }

    #[test]
    fn nan_and_inf_audio_samples_are_sanitized_safely() {
        let mut aec = SelfEchoCanceller::new();
        let corrupted_render = vec![f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 2.5, -3.0];
        aec.push_render(&corrupted_render, 16000);

        // Verify all queued render samples are strictly finite and clamped
        for &sample in &aec.render_queue {
            assert!(sample.is_finite());
            assert!((-1.0..=1.0).contains(&sample));
        }

        // Process corrupted mic samples
        let mut corrupted_mic = vec![0.1f32; 160];
        corrupted_mic[10] = f32::NAN;
        corrupted_mic[20] = f32::INFINITY;

        let out = aec
            .process_capture(&corrupted_mic)
            .expect("process_capture");
        assert_eq!(out.len(), 160);
        for &sample in &out {
            assert!(sample.is_finite());
            assert!((-1.0..=1.0).contains(&sample));
        }
    }

    #[test]
    fn push_loopback_render_continuous_streaming_preserves_fifo_order() {
        let mut aec = SelfEchoCanceller::new();
        // Push 5 successive 160-sample chunks of desktop loopback audio without TTS render
        for i in 0..5 {
            let chunk = vec![0.1 * (i as f32 + 1.0); 160];
            aec.push_loopback_render(&chunk, 16000);
        }
        // Total samples must be 5 * 160 = 800 without overwriting chunk 0!
        assert_eq!(aec.render_queue.len(), 800);
        assert!((aec.render_queue[0] - 0.1).abs() < 1e-4);
        assert!((aec.render_queue[160] - 0.2).abs() < 1e-4);
        assert!((aec.render_queue[320] - 0.3).abs() < 1e-4);
        assert!((aec.render_queue[480] - 0.4).abs() < 1e-4);
        assert!((aec.render_queue[640] - 0.5).abs() < 1e-4);
    }

    fn noise(seed: u32) -> impl FnMut() -> f32 {
        let mut rng = seed;
        move || {
            rng ^= rng << 13;
            rng ^= rng >> 17;
            rng ^= rng << 5;
            (rng as f32 / u32::MAX as f32) * 2.0 - 1.0
        }
    }

    /// Đeo tai nghe: Lyra vừa nói hơn một giây thì câu ngắn đầu tiên của người dùng phải còn nguyên.
    #[test]
    fn no_echo_keeps_the_first_short_word() {
        let mut aec = SelfEchoCanceller::new();
        let mut noise = noise(0x1234_5678);
        let voice = |t: usize| {
            let phase = std::f32::consts::TAU * 140.0 * t as f32 / SAMPLE_RATE as f32;
            (1..20)
                .map(|k| (phase * k as f32).sin() / k as f32)
                .sum::<f32>()
                * 0.05
        };
        let (mut spoken, mut kept) = (0.0f64, 0.0f64);
        for frame in 0..190usize {
            let talking = frame >= 160;
            let render: Vec<f32> = (0..FRAME_SIZE).map(|_| 0.3 * noise()).collect();
            let mic: Vec<f32> = (0..FRAME_SIZE)
                .map(|i| {
                    0.0003 * noise()
                        + if talking {
                            voice(frame * FRAME_SIZE + i)
                        } else {
                            0.0
                        }
                })
                .collect();
            aec.push_render(&render, SAMPLE_RATE);
            let out = aec.process_capture(&mic).expect("process_capture");
            if talking {
                spoken += mic.iter().map(|&x| f64::from(x * x)).sum::<f64>();
                kept += out.iter().map(|&x| f64::from(x * x)).sum::<f64>();
            }
        }
        let lost_db = 10.0 * (spoken / kept.max(1e-12)).log10();
        assert!(lost_db < 1.0, "giọng người dùng bị gọt {lost_db:.1} dB");
    }

    /// Lyra nói từng tiếng ngắn mà vọng tới trễ: mỗi tiếng vọng rơi vào lúc loa đang im.
    #[test]
    fn late_echo_of_broken_speech_is_still_echo() {
        for delay in [100usize, 1600, 4800, 7680] {
            let mut aec = SelfEchoCanceller::new();
            let mut noise = noise(0x0BAD_CAFE);
            let far: Vec<f32> = (0..96_000)
                .map(|t| if t % 7300 < 1500 { 0.3 * noise() } else { 0.0 })
                .collect();
            for (t, render) in far.chunks(FRAME_SIZE).enumerate() {
                let mic: Vec<f32> = (0..FRAME_SIZE)
                    .map(|i| {
                        (t * FRAME_SIZE + i)
                            .checked_sub(delay)
                            .map_or(0.0, |at| 0.1 * far[at])
                    })
                    .collect();
                aec.push_render(render, SAMPLE_RATE);
                aec.process_capture(&mic).expect("process_capture");
                assert!(!aec.echo_level.no_echo(), "trễ {delay} mẫu, khung {t}");
            }
        }
    }

    /// Có vọng thật, kể cả vọng nhỏ, thì vẫn khử; đang đeo tai nghe mà chuyển sang loa thì khử lại.
    #[test]
    fn echo_is_never_mistaken_for_a_headset() {
        for (before, after, bypassed) in [(0.03, 0.03, false), (0.0, 0.3, false), (0.3, 0.0, true)]
        {
            let mut aec = SelfEchoCanceller::new();
            let mut noise = noise(0x0BAD_CAFE);
            for frame in 0..600usize {
                let gain = if frame < 300 { before } else { after };
                let render: Vec<f32> = (0..FRAME_SIZE).map(|_| 0.3 * noise()).collect();
                let mic: Vec<f32> = render.iter().map(|x| gain * x + 0.0003 * noise()).collect();
                aec.push_render(&render, SAMPLE_RATE);
                aec.process_capture(&mic).expect("process_capture");
            }
            assert_eq!(aec.echo_level.no_echo(), bypassed, "{before} rồi {after}");
        }
    }

    /// Micro bị tắt câm lúc Lyra đang nói ra loa: tắt câm không có nghĩa là không có vọng, nên bật lại thì
    /// vẫn khử ngay từ khung đầu.
    #[test]
    fn muted_mic_says_nothing_about_echo() {
        let mut aec = SelfEchoCanceller::new();
        let mut noise = noise(0x0BAD_CAFE);
        for frame in 0..600usize {
            let render: Vec<f32> = (0..FRAME_SIZE).map(|_| 0.3 * noise()).collect();
            let mic: Vec<f32> = render
                .iter()
                .map(|x| if frame < 420 { 0.0 } else { 0.3 * x })
                .collect();
            aec.push_render(&render, SAMPLE_RATE);
            aec.process_capture(&mic).expect("process_capture");
            assert!(!aec.echo_level.no_echo(), "khung {frame}");
        }
    }

    #[test]
    fn os_loopback_silence_does_not_build_multi_second_backlog() {
        let mut aec = SelfEchoCanceller::new();
        // Simulate 2 seconds of idle Windows WASAPI loopback callbacks (10ms chunks of zeros).
        let silent_10ms = vec![0.0f32; FRAME_SIZE];
        for _ in 0..200 {
            aec.push_os_loopback_render(&silent_10ms, 16000);
        }
        assert_eq!(
            aec.render_queue_len(),
            0,
            "pure digital silence from idle OS loopback must not pollute render_queue"
        );

        // Non-silent desktop audio (e.g. music/game) must still queue normally.
        let active_10ms = vec![0.25f32; FRAME_SIZE];
        for _ in 0..10 {
            aec.push_os_loopback_render(&active_10ms, 16000);
        }
        assert_eq!(
            aec.render_queue_len(),
            FRAME_SIZE * 10,
            "non-silent OS loopback audio must not be dropped"
        );
    }

    #[test]
    fn push_render_clears_stale_idle_silence_prefix_for_immediate_alignment() {
        let mut aec = SelfEchoCanceller::new();
        // Direct loopback zeros left in render_queue while tts_queued == 0.
        aec.push_loopback_render(&vec![0.0f32; FRAME_SIZE * 2], 16000);
        assert_eq!(aec.render_queue_len(), FRAME_SIZE * 2);

        // First TTS frame must align at sample 0 instead of sitting behind stale zeros.
        let tts_frame = vec![0.42f32; 1600];
        aec.push_render(&tts_frame, 16000);
        assert_eq!(aec.render_queue_len(), 1600);
        assert!((aec.render_queue[0] - 0.42).abs() < 1e-4);
    }

    #[test]
    fn echo_only_capture_is_strongly_attenuated_under_paced_render() {
        let mut aec = SelfEchoCanceller::new();
        // 3.0s deterministic broadband far-end signal @ 16kHz (48,000 samples > 32k burst cap).
        // Broadband excitation is required for WebRTC AEC3's matched-filter delay estimator
        // (pure periodic tones have ambiguous autocorrelation).
        let mut rng: u32 = 0x1234_5678;
        let far_end: Vec<f32> = (0..48_000)
            .map(|i| {
                rng ^= rng << 13;
                rng ^= rng >> 17;
                rng ^= rng << 5;
                let white = ((rng as f32) / (u32::MAX as f32)) * 2.0 - 1.0;
                let t = i as f32 / 16_000.0;
                let env = 0.6 + 0.4 * (2.0 * std::f32::consts::PI * 3.0 * t).sin();
                (0.4 * env * white).clamp(-0.9, 0.9)
            })
            .collect();

        let delay_samples = 480usize; // 30ms acoustic room delay
        let echo_gain = 0.45f32;
        let mut render_pos = 0usize;
        let mut tail_in_energy = 0.0f64;
        let mut tail_out_energy = 0.0f64;

        // Pace render at 100ms (1600 samples) while capture runs at 32ms (512 samples).
        for chunk_idx in 0..90usize {
            let s0 = chunk_idx * 512;
            while aec.render_queue_len() < 1600 && render_pos < far_end.len() {
                let end = (render_pos + 1600).min(far_end.len());
                aec.push_render(&far_end[render_pos..end], 16000);
                render_pos = end;
            }
            let mut mic = vec![0.0f32; 512];
            for (i, sample) in mic.iter_mut().enumerate() {
                let idx = s0 + i;
                if idx >= delay_samples && idx - delay_samples < far_end.len() {
                    *sample = (echo_gain * far_end[idx - delay_samples]).clamp(-1.0, 1.0);
                }
            }
            let out = aec.process_capture(&mic).expect("process_capture");
            // Measure steady-state echo attenuation in the second half (after convergence).
            if chunk_idx >= 45 {
                tail_in_energy += mic
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
                tail_out_energy += out
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
            }
        }

        assert!(tail_in_energy > 1.0, "test echo signal must be non-trivial");
        let attenuation_db = 10.0 * (tail_in_energy / tail_out_energy.max(1e-12)).log10();
        assert!(
            attenuation_db >= 15.0,
            "paced AEC3 must strongly attenuate delayed echo (>= 15 dB), got {attenuation_db:.1} dB"
        );
    }

    #[test]
    fn multi_turn_echo_path_changes_survive_without_filter_resize_panic() {
        // Regression test for sonora-aec3 0.1.0 adaptive_fir_filter::zero_filter slice panic
        // (h[13..12]) triggered during multi-turn persistent sessions with echo-path delay shifts.
        let mut aec = SelfEchoCanceller::new();
        let mut rng: u32 = 0xCAFE_BABE;
        let delays_samples = [480usize, 80, 960, 240, 640];

        for &delay_samples in &delays_samples {
            let far_end: Vec<f32> = (0..32_000)
                .map(|_| {
                    rng ^= rng << 13;
                    rng ^= rng >> 17;
                    rng ^= rng << 5;
                    (((rng as f32) / (u32::MAX as f32)) * 2.0 - 1.0) * 0.45
                })
                .collect();
            let mut render_pos = 0usize;
            let mut total_out_samples = 0usize;
            for chunk_idx in 0..60usize {
                let s0 = chunk_idx * 512;
                while aec.render_queue_len() < 1600 && render_pos < far_end.len() {
                    let end = (render_pos + 1600).min(far_end.len());
                    aec.push_render(&far_end[render_pos..end], 16000);
                    render_pos = end;
                }
                let mut mic = vec![0.0f32; 512];
                for (i, sample) in mic.iter_mut().enumerate() {
                    let idx = s0 + i;
                    if idx >= delay_samples && idx - delay_samples < far_end.len() {
                        *sample = (0.4 * far_end[idx - delay_samples]).clamp(-1.0, 1.0);
                    }
                }
                let out = aec.process_capture(&mic).expect("process_capture");
                assert_eq!(out.len() % FRAME_SIZE, 0);
                assert!(
                    out.iter().all(|s| s.is_finite()),
                    "AEC3 output must remain finite across echo-path resets"
                );
                total_out_samples += out.len();
            }
            assert_eq!(total_out_samples, (60 * 512 / FRAME_SIZE) * FRAME_SIZE);
            aec.reset();
        }
    }

    #[test]
    fn process_capture_does_not_double_decrement_tts_queued_after_loopback_mix() {
        let mut aec = SelfEchoCanceller::new();
        // Queue 3,200 samples (200 ms) of TTS render: render_queue=3200, tts_queued=3200.
        aec.push_render(&vec![0.25f32; 3_200], 16_000);
        assert_eq!(aec.render_queue_len(), 3_200);
        assert_eq!(aec.tts_queued, 3_200);

        // Non-silent OS loopback mixes into front 1,600 samples -> 1,600 unmixed TTS tail left.
        aec.push_os_loopback_render(&vec![0.10f32; 1_600], 16_000);
        assert_eq!(aec.render_queue_len(), 3_200);
        assert_eq!(aec.tts_queued, 1_600);

        // Capture consumes 480 samples (3 x 10ms) from the already-mixed front prefix.
        // Without the min-clamp fix, `tts_queued` would be double-decremented to 1,120 and the
        // next 1,600 loopback samples would append 480 extra samples instead of mixing in place.
        let _ = aec.process_capture(&vec![0.0f32; 480]).unwrap();
        assert_eq!(aec.render_queue_len(), 2_720);
        assert_eq!(
            aec.tts_queued, 1_600,
            "consuming already-mixed front samples must not double-decrement unmixed tts_queued"
        );

        // Next 1,600 loopback samples must mix cleanly into the remaining 1,600 unmixed tail
        // without growing `render_queue`.
        aec.push_os_loopback_render(&vec![0.10f32; 1_600], 16_000);
        assert_eq!(
            aec.render_queue_len(),
            2_720,
            "loopback mixing into unmixed TTS tail must not append duplicate samples"
        );
        assert_eq!(aec.tts_queued, 0);
    }

    #[test]
    fn km14_n42_render_delay_150ms_prepends_2400_zeros_only_at_utterance_start() {
        let mut aec = SelfEchoCanceller::with_render_delay_ms(150);
        assert_eq!(aec.render_delay_ms(), 150);

        // Khúc TTS đầu tiên (100 ms = 1 600 mẫu @ 16 kHz) phải được đệm 2 400 mẫu im lặng (150 ms) phía trước.
        aec.push_render(&vec![0.4f32; 1_600], 16_000);
        assert_eq!(aec.render_queue_len(), 2_400 + 1_600);
        assert_eq!(aec.tts_queued, 1_600);

        // Khúc TTS thứ hai trong cùng lượt nối liên tiếp, KHÔNG chèn thêm 2 400 mẫu rỗng ở giữa.
        aec.push_render(&vec![0.6f32; 800], 16_000);
        assert_eq!(aec.render_queue_len(), 2_400 + 1_600 + 800);
        assert_eq!(aec.tts_queued, 2_400);

        let drained = aec.drain_render_for_test();
        assert_eq!(drained.len(), 4_800);
        assert!(
            drained[..2_400].iter().all(|&s| s == 0.0),
            "2 400 mẫu đầu phải là đệm trễ im lặng"
        );
        assert!(
            drained[2_400..4_000]
                .iter()
                .all(|&s| (s - 0.4).abs() < 1e-6),
            "khúc 1 phải nối ngay sau đệm 150 ms"
        );
        assert!(
            drained[4_000..4_800]
                .iter()
                .all(|&s| (s - 0.6).abs() < 1e-6),
            "khúc 2 phải nối liền khúc 1 không có khoảng trống"
        );

        // Sau clear_render() (barge-in), lượt phát kế tiếp đệm lại đúng 2 400 mẫu.
        aec.push_render(&vec![0.3f32; 320], 16_000);
        aec.clear_render();
        assert_eq!(aec.render_queue_len(), 0);
        aec.push_render(&vec![0.5f32; 320], 16_000);
        assert_eq!(aec.render_queue_len(), 2_400 + 320);
    }

    #[test]
    fn km14_n42_render_delay_clamped_to_max_and_desktop_default_is_zero() {
        let mut desktop = SelfEchoCanceller::new();
        assert_eq!(desktop.render_delay_ms(), 0);
        desktop.push_render(&vec![0.2f32; 480], 16_000);
        assert_eq!(desktop.render_queue_len(), 480);

        let clamped = SelfEchoCanceller::with_render_delay_ms(10_000);
        assert_eq!(
            clamped.render_delay_ms(),
            SelfEchoCanceller::MAX_RENDER_DELAY_MS
        );
    }

    #[test]
    fn km14_n42_delayed_render_aligns_with_150ms_delayed_echo_without_panic() {
        let mut aec = SelfEchoCanceller::with_render_delay_ms(150);
        let speech_samples = 6_400usize; // 400 ms @ 16 kHz
        let far_end: Vec<f32> = (0..speech_samples)
            .map(|i| 0.35 * ((i as f32) * 0.08).sin())
            .collect();
        aec.push_render(&far_end, 16_000);
        assert_eq!(aec.render_queue_len(), 2_400 + speech_samples);

        // Micro thu tín hiệu vọng trễ đúng 150 ms (2 400 mẫu) so với lúc phát.
        let mut mic = vec![0.0f32; 2_400 + speech_samples];
        for (i, &s) in far_end.iter().enumerate() {
            mic[2_400 + i] = 0.5 * s;
        }
        let out = aec.process_capture(&mic).expect("process_capture");
        assert_eq!(out.len(), mic.len());
        assert!(out.iter().all(|s| s.is_finite() && s.abs() <= 1.0));
        assert_eq!(aec.render_queue_len(), 0);
    }

    fn build_deterministic_broadband_signal(
        num_samples: usize,
        sample_rate: u32,
        seed: u32,
    ) -> Vec<f32> {
        let mut rng = seed;
        let sr = sample_rate as f32;
        (0..num_samples)
            .map(|i| {
                rng ^= rng << 13;
                rng ^= rng >> 17;
                rng ^= rng << 5;
                let white = ((rng as f32) / (u32::MAX as f32)) * 2.0 - 1.0;
                let t = i as f32 / sr;
                let env = 0.6 + 0.4 * (2.0 * std::f32::consts::PI * 3.0 * t).sin();
                (0.4 * env * white).clamp(-0.9, 0.9)
            })
            .collect()
    }

    fn measure_broadband_echo_attenuation_db(
        render_delay_ms: u32,
        acoustic_delay_ms: usize,
    ) -> f64 {
        let mut aec = SelfEchoCanceller::with_render_delay_ms(render_delay_ms);
        // 4.0s tín hiệu băng rộng tất định @ 16 kHz để bộ ước lượng trễ AEC3 hội tụ ổn định.
        let far_end = build_deterministic_broadband_signal(64_000, 16_000, 0x1234_5678);

        let delay_samples = acoustic_delay_ms * 16;
        let echo_gain = 0.45f32;
        let mut render_pos = 0usize;
        let mut tail_in_energy = 0.0f64;
        let mut tail_out_energy = 0.0f64;

        for chunk_idx in 0..120usize {
            let s0 = chunk_idx * 512;
            while aec.render_queue_len() < 1_600 && render_pos < far_end.len() {
                let end = (render_pos + 1_600).min(far_end.len());
                aec.push_render(&far_end[render_pos..end], 16_000);
                render_pos = end;
            }
            let mut mic = vec![0.0f32; 512];
            for (i, sample) in mic.iter_mut().enumerate() {
                let idx = s0 + i;
                if idx >= delay_samples && idx - delay_samples < far_end.len() {
                    *sample = (echo_gain * far_end[idx - delay_samples]).clamp(-1.0, 1.0);
                }
            }
            let out = aec.process_capture(&mic).expect("process_capture");
            if chunk_idx >= 65 {
                tail_in_energy += mic
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
                tail_out_energy += out
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
            }
        }
        assert!(tail_in_energy > 1.0, "test echo signal must be non-trivial");
        10.0 * (tail_in_energy / tail_out_energy.max(1e-12)).log10()
    }

    fn measure_cup_echo_attenuation_db(
        aec: &mut SelfEchoCanceller,
        delay_samples_16k: usize,
        render_source_rate: u32,
        seed: u32,
    ) -> f64 {
        // 4.0s tín hiệu băng rộng tại tần số gốc của TTS (`16_000`, `22_050` Piper hoặc `24_000` VieNeu).
        let duration_sec = 4usize;
        let far_end_src = build_deterministic_broadband_signal(
            (render_source_rate as usize) * duration_sec,
            render_source_rate,
            seed,
        );
        // Phiên bản tham chiếu 16 kHz khớp bộ nội suy tuyến tính trong `push_render` để mô phỏng tiếng vọng mic 16 kHz.
        let total_16k = 16_000 * duration_sec;
        let far_end_16k: Vec<f32> = if render_source_rate == SAMPLE_RATE {
            far_end_src.clone()
        } else {
            let ratio = f64::from(SAMPLE_RATE) / f64::from(render_source_rate);
            (0..total_16k)
                .map(|i| {
                    let src_pos = (i as f64) / ratio;
                    let idx = src_pos.floor() as usize;
                    let frac = (src_pos - idx as f64) as f32;
                    let a = far_end_src[idx.min(far_end_src.len() - 1)];
                    let b = far_end_src[(idx + 1).min(far_end_src.len() - 1)];
                    (a + (b - a) * frac).clamp(-1.0, 1.0)
                })
                .collect()
        };

        let echo_gain = 0.45f32;
        let capture_chunk = 512usize; // 32 ms @ 16 kHz
        let pace_16k = 1_600usize; // 100 ms @ 16 kHz
        let pace_src = (render_source_rate as usize) / 10; // 100 ms @ source_rate
        let mut render_pos_16k = 0usize;
        let mut render_pos_src = 0usize;
        let total_chunks = (total_16k - delay_samples_16k) / capture_chunk;
        let measure_from = total_chunks / 2;
        let mut tail_in_energy = 0.0f64;
        let mut tail_out_energy = 0.0f64;

        for chunk_idx in 0..total_chunks {
            let s0 = chunk_idx * capture_chunk;
            while render_pos_16k < s0 + pace_16k && render_pos_src < far_end_src.len() {
                let end_src = (render_pos_src + pace_src).min(far_end_src.len());
                aec.push_render(&far_end_src[render_pos_src..end_src], render_source_rate);
                render_pos_src = end_src;
                render_pos_16k += pace_16k;
            }
            let mut mic = vec![0.0f32; capture_chunk];
            for (i, sample) in mic.iter_mut().enumerate() {
                let idx = s0 + i;
                if idx >= delay_samples_16k && idx - delay_samples_16k < far_end_16k.len() {
                    *sample = (echo_gain * far_end_16k[idx - delay_samples_16k]).clamp(-1.0, 1.0);
                }
            }
            let out = aec.process_capture(&mic).expect("process_capture");
            if chunk_idx >= measure_from {
                tail_in_energy += mic
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
                tail_out_energy += out
                    .iter()
                    .map(|&x| f64::from(x) * f64::from(x))
                    .sum::<f64>();
            }
        }

        assert!(tail_in_energy > 1.0, "test echo signal must be non-trivial");
        10.0 * (tail_in_energy / tail_out_energy.max(1e-12)).log10()
    }

    #[test]
    fn km14_n42_default_zero_attenuates_150ms_and_opt_in_150ms_attenuates_600ms() {
        // Mặc định 0 ms phải khử mạnh vọng ở 150 ms (không tạo vùng chết).
        let atten_150_default = measure_broadband_echo_attenuation_db(0, 150);
        assert!(
            atten_150_default >= 15.0,
            "mặc định render_delay_ms=0 phải triệt vọng >= 15 dB tại 150 ms, thực tế {atten_150_default:.2} dB"
        );

        // Thiết bị trễ lớn 600 ms (vượt cửa sổ ~500 ms của AEC3): opt-in 150 ms đưa độ trễ dư về 450 ms và triệt >= 15 dB.
        let atten_600_opt_in = measure_broadband_echo_attenuation_db(150, 600);
        assert!(
            atten_600_opt_in >= 15.0,
            "opt-in render_delay_ms=150 phải triệt vọng >= 15 dB tại 600 ms, thực tế {atten_600_opt_in:.2} dB"
        );
    }

    #[test]
    fn k253_cup_150ms_and_250ms_echo_attenuated_at_least_15db_across_tts_rates() {
        for &(delay_ms, delay_samples) in &[(150usize, 2_400usize), (250usize, 4_000usize)] {
            for &source_rate in &[16_000u32, 22_050u32, 24_000u32] {
                let mut aec = SelfEchoCanceller::new();
                let db = measure_cup_echo_attenuation_db(
                    &mut aec,
                    delay_samples,
                    source_rate,
                    0x1234_5678 ^ source_rate,
                );
                assert!(
                    db >= 15.0,
                    "K253: trễ {delay_ms} ms ({delay_samples} mẫu) ở TTS {source_rate} Hz phải giảm >= 15 dB, thực đo {db:.2} dB"
                );
            }
        }
    }

    #[test]
    fn k253_cup_multiturn_150ms_to_250ms_shift_after_barge_in_keeps_attenuation_and_no_panic() {
        let mut aec = SelfEchoCanceller::new();
        for (turn_idx, &(delay_ms, delay_samples)) in [
            (150usize, 2_400usize),
            (250usize, 4_000usize),
            (150usize, 2_400usize),
        ]
        .iter()
        .enumerate()
        {
            let db = measure_cup_echo_attenuation_db(
                &mut aec,
                delay_samples,
                16_000,
                0xA5A5_0001u32.wrapping_add(turn_idx as u32),
            );
            assert!(
                db >= 15.0,
                "K253 lượt {turn_idx} (trễ {delay_ms} ms) phải đạt >= 15 dB, thực đo {db:.2} dB"
            );
            // Barge-in / kết thúc lượt xóa sạch hàng render trước lượt mới.
            aec.clear_render();
            assert_eq!(aec.render_queue_len(), 0);
        }
    }

    static TEST_LOOPBACK_SERIAL: Mutex<()> = Mutex::new(());

    struct SharedLoopbackResetGuard;

    impl Drop for SharedLoopbackResetGuard {
        fn drop(&mut self) {
            let mut slot = SHARED_LOOPBACK.lock().unwrap_or_else(|e| e.into_inner());
            *slot = None;
        }
    }

    struct MockSharedLoopback {
        _reset: SharedLoopbackResetGuard,
        running: Arc<AtomicBool>,
        subscribers: Arc<Mutex<Vec<Subscriber>>>,
    }

    fn seed_mock_shared_loopback() -> MockSharedLoopback {
        let running = Arc::new(AtomicBool::new(true));
        let inner = Arc::new(WasapiLoopbackInner {
            running: Arc::clone(&running),
            stream: Mutex::new(None),
            device_name: "MockSharedLoopback".to_string(),
            sample_rate: 16_000,
            channels: 2,
        });
        let subscribers = Arc::new(Mutex::new(Vec::new()));
        let mut slot = SHARED_LOOPBACK.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(SharedLoopbackManager {
            inner,
            subscribers: Arc::clone(&subscribers),
        });
        MockSharedLoopback {
            _reset: SharedLoopbackResetGuard,
            running,
            subscribers,
        }
    }

    #[test]
    fn ld09_01_stopping_session_a_keeps_session_b_running() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _reset = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        assert!(cap_a.is_running());
        assert!(cap_b.is_running());

        cap_a.stop();

        assert!(
            !cap_a.is_running(),
            "session A must report stopped after stop()"
        );
        assert!(
            cap_b.is_running(),
            "LD09-01: stopping session A must keep session B running"
        );
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some(),
            "LD09-01: shared loopback manager must stay alive while session B is running"
        );

        cap_b.stop();
        assert!(!cap_b.is_running());
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "stopping the last active session must tear down shared loopback"
        );
    }

    #[test]
    fn ld09_01_dropping_all_sessions_releases_shared_loopback() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _reset = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        drop(cap_a);
        assert!(
            cap_b.is_running(),
            "dropping session A must keep session B running"
        );
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some(),
            "shared loopback manager must stay alive while session B is still alive"
        );

        drop(cap_b);
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "LD09-01: dropping the last active session must release shared loopback"
        );
    }

    #[test]
    fn ld09_01_repeated_stop_does_not_panic_or_kill_sibling() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _reset = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        // Idle capturer calling stop() repeatedly must not panic or disturb active shared loopback.
        let idle = WasapiLoopbackCapturer::new();
        idle.stop();
        idle.stop();
        idle.stop();
        assert!(
            cap_b.is_running(),
            "LD09-01: stopping an idle capturer must not affect active session B"
        );
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some(),
            "LD09-01: stopping an idle capturer must not clear SHARED_LOOPBACK"
        );

        // Repeated stop() on session A must be idempotent and must not panic or kill session B.
        cap_a.stop();
        cap_a.stop();
        cap_a.stop();
        assert!(!cap_a.is_running());
        assert!(
            cap_b.is_running(),
            "LD09-01: repeated stop() on session A must keep session B running"
        );

        // Repeated stop() on last session B must be idempotent and must not panic.
        cap_b.stop();
        cap_b.stop();
        cap_b.stop();
        assert!(!cap_b.is_running());
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
        );
    }

    #[test]
    fn ld09_01_locked_session_a_does_not_block_loopback_delivery_to_session_b() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mock = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let _cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let _cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        // Hold session A's AEC mutex and pump a non-silent loopback frame from another thread.
        let lock_a = aec_a.lock().unwrap_or_else(|e| e.into_inner());
        let running = Arc::clone(&mock.running);
        let subscribers = Arc::clone(&mock.subscribers);
        let (tx, rx) = std::sync::mpsc::channel();

        let worker = std::thread::spawn(move || {
            let frame = vec![0.35f32; FRAME_SIZE];
            dispatch_loopback_mono(&running, &subscribers, &frame, 16_000);
            let _ = tx.send(());
        });

        let delivered_before_a_release = rx
            .recv_timeout(std::time::Duration::from_millis(500))
            .is_ok();
        let b_len_before_a_release = aec_b
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .expect("session B AEC must exist")
            .render_queue_len();

        // Always release lock_a before asserting so even a failing negative control joins cleanly.
        drop(lock_a);
        worker.join().expect("loopback callback thread should join");

        assert!(
            delivered_before_a_release,
            "LD09-01: audio callback must not block on session A's AEC mutex"
        );
        assert_eq!(
            b_len_before_a_release, FRAME_SIZE,
            "LD09-01: session B must receive the loopback frame before session A releases its AEC lock"
        );
        assert_eq!(
            aec_a
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .expect("session A AEC must exist")
                .render_queue_len(),
            0,
            "session A was locked during the first frame so that frame should be skipped for A"
        );

        // Once session A releases its AEC lock, subsequent frames reach both A and B.
        let frame = vec![0.25f32; FRAME_SIZE];
        dispatch_loopback_mono(&mock.running, &mock.subscribers, &frame, 16_000);
        assert_eq!(
            aec_a
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .unwrap()
                .render_queue_len(),
            FRAME_SIZE
        );
        assert_eq!(
            aec_b
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .unwrap()
                .render_queue_len(),
            FRAME_SIZE * 2
        );
    }

    #[test]
    fn ld09_01_stopping_last_session_flips_shared_callback_running_flag() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mock = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        // Stop A: callback running flag stays true, only B receives the next frame.
        cap_a.stop();
        assert!(mock.running.load(Ordering::SeqCst));
        let frame = vec![0.4f32; FRAME_SIZE];
        dispatch_loopback_mono(&mock.running, &mock.subscribers, &frame, 16_000);
        assert_eq!(
            aec_a
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .unwrap()
                .render_queue_len(),
            0,
            "stopped session A must not receive further loopback frames"
        );
        assert_eq!(
            aec_b
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .unwrap()
                .render_queue_len(),
            FRAME_SIZE,
            "active session B must continue receiving loopback frames after session A stops"
        );

        // Stop B (last session): shared callback running flag must flip to false immediately.
        cap_b.stop();
        assert!(
            !mock.running.load(Ordering::SeqCst),
            "LD09-01: stopping last session must flip the shared callback running flag to false"
        );
        dispatch_loopback_mono(&mock.running, &mock.subscribers, &frame, 16_000);
        assert_eq!(
            aec_b
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .unwrap()
                .render_queue_len(),
            FRAME_SIZE,
            "no frames should be delivered once the shared callback running flag is false"
        );
    }

    #[test]
    fn ld09_01_locked_subscribers_does_not_block_audio_callback() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mock = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let _cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");

        let subs_guard = mock.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        let running = Arc::clone(&mock.running);
        let subscribers = Arc::clone(&mock.subscribers);
        let (tx, rx) = std::sync::mpsc::channel();

        let worker = std::thread::spawn(move || {
            let frame = vec![0.3f32; FRAME_SIZE];
            dispatch_loopback_mono(&running, &subscribers, &frame, 16_000);
            let _ = tx.send(());
        });

        let returned_before_unlock = rx
            .recv_timeout(std::time::Duration::from_millis(500))
            .is_ok();
        drop(subs_guard);
        worker.join().expect("callback thread should join");

        assert!(
            returned_before_unlock,
            "LD09-01: audio callback must use try_lock on subscribers and never block"
        );
    }

    #[test]
    fn ld20_531_release_prunes_dead_aec_subscriber_and_releases_shared_loopback() {
        let _serial = TEST_LOOPBACK_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mock = seed_mock_shared_loopback();

        let aec_a = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));
        let aec_b = Arc::new(Mutex::new(Some(SelfEchoCanceller::new())));

        let cap_a = WasapiLoopbackCapturer::start(Arc::clone(&aec_a))
            .expect("session A should attach to mock shared loopback");
        let cap_b = WasapiLoopbackCapturer::start(Arc::clone(&aec_b))
            .expect("session B should attach to mock shared loopback");

        // Drop session B's AEC handle while its capturer lease is still alive.
        drop(aec_b);

        // Stopping session A must prune both A and dead-AEC subscriber B, releasing the shared stream.
        cap_a.stop();
        assert!(
            !mock.running.load(Ordering::SeqCst),
            "LD20-531-2: releasing last live subscriber must stop shared loopback when remaining subscriber's AEC handle was dropped"
        );
        assert!(
            SHARED_LOOPBACK
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "LD20-531-2: SHARED_LOOPBACK must be cleared once no live AEC subscribers remain"
        );
        assert!(!cap_b.is_running());
    }
}
