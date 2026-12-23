//! Định tuyến âm thanh, khẩu hình, trạng thái và ngắt lời giữa Cốc (Body Link v1) và [`VoiceCoordinator`].
//!
//! Thiết kế theo `QD-M23-B6b` & `QD-CUP-SPEAKER`:
//! - **Option A ([`ActiveVoiceRoute`]):** Tại một thời điểm chỉ có một tuyến thoại hoạt động (`Desktop` hoặc
//!   `Cup { device_id, session_id }`). Khi Cốc xác thực xong, tuyến chuyển sang `Cup` bằng [`VoiceRouteLease`]
//!   (tự trả về `Desktop` qua `Drop`, không ghi đè nếu phiên mới hơn vừa thay thế).
//! - **Phân luồng ưu tiên:** Nhánh đọc TLS nhận `MIC_IN` và đẩy qua kênh giới hạn (`MIC_CHANNEL_CAPACITY = 64`)
//!   bằng `try_send` — không bao giờ làm nghẽn `PING`/`FLUSH`/`ACK_PLAYING`. Khi kênh mic tràn sẽ bỏ gói mới,
//!   tăng bộ đếm và gửi lỗi không chí mạng `ERR_BACKPRESSURE` (giới hạn tần suất log & gửi lỗi).
//! - **Nhánh ghi tách biệt:** `ctrl_rx` (`PONG`/`FLUSH`/`STATE`/`ERROR`) luôn được ưu tiên trước `media_rx`
//!   (`VISEME`/`SPEAKER_OUT`), và khi phát `FLUSH { min_turn_epoch }` sẽ rút sạch khung media có `turn_epoch < min_turn_epoch`.
//! - **Ánh xạ ACK chính xác:** `SpeakerOut.chunk_seq` mang đúng `VoiceIpcEvent::Speaker.seq_id` từ lõi
//!   (`N23b`/`N23c`), tách biệt hoàn toàn với `Envelope.seq_id` của Body Link; `AckPlaying` chuyển thẳng cặp
//!   `(turn_epoch, played_seq_id)` vào [`VoiceCoordinator::ack_playing`].
//! - **Hardware AEC (`QD-CUP-SPEAKER`, `K253` / `KM14-2` / `N42`):** Cốc v1 khai báo capability `"hardware_aec"` để tắt AEC3 phần mềm
//!   riêng cho phiên Cốc qua [`VoiceSessionOptions::cup`] (desktop giữ nguyên); cốc không có `"hardware_aec"` dùng
//!   `SelfEchoCanceller::push_render` nhận render từ `OP_SPEAKER_OUT` (Sonora WebRTC AEC3 đã khoá suy giảm `>= 15 dB`
//!   tại trễ vòng 150 ms / 2 400 mẫu và 250 ms / 4 000 mẫu ở 16 kHz; đo `0/20` tự ngắt lời thực địa chờ `ASSIGN PI-ON`),
//!   kèm độ trễ bù render opt-in cấu hình qua `LIVA_CUP_AEC_RENDER_DELAY_MS` (mặc định `0` ms, kẹp `0..=500` ms cho thiết bị trễ > 500 ms).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use liva_body_link::{
    BodyLinkMessage, BrainState, ErrorCode, ErrorPayload, Flush, FlushReason, HeartbeatPacket,
    MAX_SPEAKER_OUT_PAYLOAD_BYTES, MicIn, SpeakerOut, StatePayload, Viseme, VisemeCue, VisemeKind,
    pcm_f32_to_i16, pcm_i16_to_f32,
};
use serde::Serialize;
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::futures::Notified;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::AppState;
use crate::webrtc::pipeline::PipelineState;
use crate::webrtc::session::VoiceSessionOptions;
use crate::webrtc::voice_coordinator::{VoiceAsyncMediaSink, VoiceCoordinator, VoiceIpcEvent};

/// Số khung `MIC_IN` tối đa đệm giữa luồng đọc TLS và tác vụ DSP/VAD (`QD-M23-B6b` #6).
pub const MIC_CHANNEL_CAPACITY: usize = 64;
/// Hàng đợi ưu tiên cho khung điều khiển (`PONG`, `STATE`, `ERROR`).
pub const CTRL_CHANNEL_CAPACITY: usize = 32;
/// Hàng đợi FIFO cho khung media (`VISEME` đi trước `SPEAKER_OUT`).
pub const MEDIA_CHANNEL_CAPACITY: usize = 128;
/// Hàng đợi sự kiện TTS/Viseme từ `VoiceCoordinator` sang `media_worker` (giữ backpressure).
pub const CUP_EVENT_CHANNEL_CAPACITY: usize = 32;
/// Chu kỳ tối thiểu giữa hai cảnh báo / khung `ERR_BACKPRESSURE` liên tiếp.
pub const BACKPRESSURE_WARN_INTERVAL: Duration = Duration::from_secs(2);

pub(crate) const MAX_SPEAKER_OUT_I16_SAMPLES: usize = (MAX_SPEAKER_OUT_PAYLOAD_BYTES - 12) / 2;

/// Tuyến thoại độc quyền đang hoạt động (`QD-M23-B6b` #1 Option A).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(tag = "active", rename_all = "snake_case")]
pub enum ActiveVoiceRoute {
    #[default]
    Desktop,
    Cup {
        device_id: String,
        session_id: u64,
    },
}

/// Bộ điều phối tuyến thoại đang hoạt động (toàn cục cho lõi + desktop, hoặc cô lập trong test).
pub struct VoiceRouteController {
    tx: watch::Sender<ActiveVoiceRoute>,
    guard: Mutex<()>,
}

static GLOBAL_VOICE_ROUTE: OnceLock<Arc<VoiceRouteController>> = OnceLock::new();

impl VoiceRouteController {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(ActiveVoiceRoute::Desktop);
        Self {
            tx,
            guard: Mutex::new(()),
        }
    }

    pub fn global_arc() -> Arc<Self> {
        Arc::clone(GLOBAL_VOICE_ROUTE.get_or_init(|| Arc::new(Self::new())))
    }

    pub fn global() -> &'static Self {
        GLOBAL_VOICE_ROUTE.get_or_init(|| Arc::new(Self::new()))
    }

    pub fn current(&self) -> ActiveVoiceRoute {
        self.tx.borrow().clone()
    }

    pub fn is_cup_active(&self) -> bool {
        matches!(&*self.tx.borrow(), ActiveVoiceRoute::Cup { .. })
    }

    pub fn subscribe(&self) -> watch::Receiver<ActiveVoiceRoute> {
        self.tx.subscribe()
    }

    /// Chuyển tuyến sang `Cup { device_id, session_id }` và trả về [`VoiceRouteLease`] tự hoàn lại
    /// `Desktop` khi kết thúc phiên (trừ khi một phiên mới hơn đã giành quyền trước khi lease cũ rơi).
    pub fn acquire_cup(self: &Arc<Self>, device_id: String, session_id: u64) -> VoiceRouteLease {
        let _lock = self.guard.lock().unwrap_or_else(|p| p.into_inner());
        let _ = self.tx.send_replace(ActiveVoiceRoute::Cup {
            device_id,
            session_id,
        });
        VoiceRouteLease {
            controller: Arc::clone(self),
            session_id,
        }
    }

    fn release_cup(&self, session_id: u64) {
        let _lock = self.guard.lock().unwrap_or_else(|p| p.into_inner());
        let should_reset = matches!(
            &*self.tx.borrow(),
            ActiveVoiceRoute::Cup { session_id: curr, .. } if *curr == session_id
        );
        if should_reset {
            let _ = self.tx.send_replace(ActiveVoiceRoute::Desktop);
        }
    }
}

impl Default for VoiceRouteController {
    fn default() -> Self {
        Self::new()
    }
}

/// RAII lease bảo đảm [`ActiveVoiceRoute`] trả về `Desktop` khi phiên Cốc đóng/ngắt/hết hạn.
pub struct VoiceRouteLease {
    controller: Arc<VoiceRouteController>,
    session_id: u64,
}

impl Drop for VoiceRouteLease {
    fn drop(&mut self) {
        self.controller.release_cup(self.session_id);
    }
}

pub fn active_voice_route() -> ActiveVoiceRoute {
    VoiceRouteController::global().current()
}

pub fn is_cup_route_active() -> bool {
    VoiceRouteController::global().is_cup_active()
}

pub fn subscribe_voice_route() -> watch::Receiver<ActiveVoiceRoute> {
    VoiceRouteController::global().subscribe()
}

/// Nhịp xem lại thời tiết để báo cốc khi đang rảnh.
const CUP_WEATHER_POLL: Duration = Duration::from_secs(60);

/// Cốc bỏ nền sau 2 giờ không nghe gì, nên phải nhắc lại dù trời không đổi.
const CUP_WEATHER_RESEND: Duration = Duration::from_secs(30 * 60);

/// Chỉ gửi thêm STATE khi cốc đang rảnh, và thời tiết khác lần gửi trước hoặc đã tới hạn nhắc lại.
fn weather_due(
    brain: BrainState,
    now_detail: Option<&str>,
    sent: Option<&(String, Instant)>,
    now: Instant,
) -> bool {
    brain == BrainState::Idle
        && now_detail.is_some_and(|detail| {
            sent.is_none_or(|(last, at)| {
                last != detail || now.saturating_duration_since(*at) >= CUP_WEATHER_RESEND
            })
        })
}

/// Ánh xạ trạng thái `WebRTCActor` sang trạng thái dây dẫn `BrainState`.
pub fn pipeline_state_to_brain_state(state: PipelineState) -> BrainState {
    match state {
        PipelineState::Idle => BrainState::Idle,
        PipelineState::VadStart | PipelineState::VadEnd => BrainState::Listening,
        PipelineState::SttProcessing | PipelineState::LlmGenerating => BrainState::Thinking,
        PipelineState::TtsSpeaking => BrainState::Speaking,
        PipelineState::Interrupted => BrainState::Interrupted,
    }
}

fn parse_viseme_kind(raw: &str) -> VisemeKind {
    match raw.trim().to_ascii_lowercase().as_str() {
        "aa" => VisemeKind::Aa,
        "ee" => VisemeKind::Ee,
        "ih" => VisemeKind::Ih,
        "oh" => VisemeKind::Oh,
        "ou" => VisemeKind::Ou,
        _ => VisemeKind::Nil,
    }
}

/// Chuyển payload `VoiceIpcEvent::Viseme` từ lõi sang [`Viseme`] hợp chuẩn Body Link v1.
///
/// Bảo đảm bất biến của [`Viseme::validate`]: không rỗng, `visemes[0].t_ms == 0`, và `t_ms` tăng ngặt.
pub fn ipc_viseme_to_body_link(
    turn_epoch: u64,
    base_seq_id: u32,
    raw_visemes: &serde_json::Value,
) -> Option<Viseme> {
    let items = raw_visemes.as_array()?;
    let mut cues: Vec<VisemeCue> = Vec::with_capacity(items.len() + 1);
    for item in items {
        let Some(t_ms) = item.get("t_ms").and_then(|v| v.as_u64()) else {
            continue;
        };
        let kind = item
            .get("v")
            .and_then(|v| v.as_str())
            .map(parse_viseme_kind)
            .unwrap_or(VisemeKind::Nil);

        match cues.last_mut() {
            None => {
                if t_ms > 0 {
                    cues.push(VisemeCue {
                        v: VisemeKind::Nil,
                        t_ms: 0,
                    });
                }
                cues.push(VisemeCue { v: kind, t_ms });
            }
            Some(prev) => {
                if t_ms == prev.t_ms {
                    prev.v = kind;
                } else if t_ms > prev.t_ms {
                    cues.push(VisemeCue { v: kind, t_ms });
                }
            }
        }
    }

    if cues.is_empty() {
        return None;
    }

    let viseme = Viseme {
        turn_epoch: turn_epoch as u32,
        base_seq_id,
        visemes: cues,
    };
    viseme.validate().ok()?;
    Some(viseme)
}

/// Tín hiệu `FLUSH` nguyên tử không phụ thuộc chỗ trống của `ctrl_tx` (N3).
#[derive(Debug, Default)]
pub(crate) struct FlushSignal {
    pending_epoch: AtomicU32,
    pending_reason: AtomicU8,
    notify: Notify,
}

impl FlushSignal {
    pub(crate) fn new() -> Self {
        Self {
            pending_epoch: AtomicU32::new(0),
            pending_reason: AtomicU8::new(FlushReason::BargeIn as u8),
            notify: Notify::new(),
        }
    }

    pub(crate) fn trigger(&self, min_turn_epoch: u32, reason: FlushReason) {
        self.pending_reason.store(reason as u8, Ordering::SeqCst);
        let prev = self
            .pending_epoch
            .fetch_max(min_turn_epoch, Ordering::SeqCst);
        if min_turn_epoch >= prev {
            self.notify.notify_waiters();
        }
    }

    pub(crate) fn pending_epoch(&self) -> u32 {
        self.pending_epoch.load(Ordering::SeqCst)
    }

    pub(crate) fn pending_reason(&self) -> FlushReason {
        FlushReason::try_from(self.pending_reason.load(Ordering::SeqCst))
            .unwrap_or(FlushReason::BargeIn)
    }

    pub(crate) fn notified(&self) -> Notified<'_> {
        self.notify.notified()
    }
}

/// Thông điệp điều khiển đi ra socket (luôn được ưu tiên trước media).
#[derive(Debug)]
pub(crate) enum CtrlFrame {
    Pong(HeartbeatPacket),
    State(StatePayload),
    Error(ErrorPayload),
    CloseWithError(ErrorPayload),
    Shutdown,
}

/// Thông điệp media đi ra socket (giữ nguyên thứ tự FIFO: `Viseme` trước `SpeakerOut`,
/// và `StateAfterMedia` chạy đúng sau các khung media của cùng `turn_epoch`).
#[derive(Debug)]
pub(crate) enum MediaFrame {
    Viseme(Viseme),
    SpeakerOut(SpeakerOut),
    StateAfterMedia(StatePayload),
}

impl MediaFrame {
    fn turn_epoch(&self) -> u32 {
        match self {
            Self::Viseme(v) => v.turn_epoch,
            Self::SpeakerOut(s) => s.turn_epoch,
            Self::StateAfterMedia(st) => st.turn_epoch,
        }
    }

    fn into_message(self) -> BodyLinkMessage {
        match self {
            Self::Viseme(v) => BodyLinkMessage::Viseme(v),
            Self::SpeakerOut(s) => BodyLinkMessage::SpeakerOut(s),
            Self::StateAfterMedia(st) => BodyLinkMessage::State(st),
        }
    }
}

/// Kênh ghi bất đồng bộ ưu tiên `FlushSignal` > `ctrl_rx` > media và lọc bỏ epoch cũ sau `FLUSH`.
pub(crate) struct CupSessionWriter {
    pub(crate) ctrl_tx: mpsc::Sender<CtrlFrame>,
    pub(crate) media_tx: mpsc::Sender<MediaFrame>,
    pub(crate) flush_signal: Arc<FlushSignal>,
    pub(crate) dead_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
}

impl CupSessionWriter {
    pub(crate) fn spawn<W>(
        writer: W,
        out_seq: u32,
        write_timeout: Duration,
        control_timeout: Duration,
    ) -> Self
    where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (ctrl_tx, ctrl_rx) = mpsc::channel(CTRL_CHANNEL_CAPACITY);
        let (media_tx, media_rx) = mpsc::channel(MEDIA_CHANNEL_CAPACITY);
        let flush_signal = Arc::new(FlushSignal::new());
        let (dead_tx, dead_rx) = watch::channel(false);

        let task = tokio::spawn(run_writer_task(
            writer,
            out_seq,
            write_timeout,
            control_timeout,
            Arc::clone(&flush_signal),
            ctrl_rx,
            media_rx,
            dead_tx,
        ));

        Self {
            ctrl_tx,
            media_tx,
            flush_signal,
            dead_rx,
            task: Some(task),
        }
    }

    pub(crate) async fn close_with_error(
        mut self,
        code: ErrorCode,
        msg: &str,
        ref_seq_id: Option<u32>,
    ) {
        let _ = self
            .ctrl_tx
            .send(CtrlFrame::CloseWithError(ErrorPayload {
                code,
                message: msg.to_string(),
                fatal: true,
                ref_seq_id,
            }))
            .await;
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }

    pub(crate) async fn shutdown(mut self) {
        let _ = self.ctrl_tx.send(CtrlFrame::Shutdown).await;
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for CupSessionWriter {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_writer_task<W>(
    mut writer: W,
    mut out_seq: u32,
    write_timeout: Duration,
    control_timeout: Duration,
    flush_signal: Arc<FlushSignal>,
    mut ctrl_rx: mpsc::Receiver<CtrlFrame>,
    mut media_rx: mpsc::Receiver<MediaFrame>,
    dead_tx: watch::Sender<bool>,
) where
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut min_valid_epoch: u32 = 0;
    let mut pending_media: VecDeque<MediaFrame> = VecDeque::new();
    let mut ctrl_open = true;
    let mut media_open = true;

    loop {
        let pending_flush = flush_signal.pending_epoch();
        if pending_flush > min_valid_epoch {
            min_valid_epoch = pending_flush;
            let reason = flush_signal.pending_reason();
            purge_stale_media(
                min_valid_epoch,
                &mut media_rx,
                &mut pending_media,
                &mut media_open,
            );
            if super::server::write_message_with_timeout(
                &mut writer,
                &mut out_seq,
                &BodyLinkMessage::Flush(Flush {
                    min_turn_epoch: min_valid_epoch,
                    reason,
                }),
                write_timeout,
            )
            .await
            .is_err()
            {
                break;
            }
            continue;
        }

        if ctrl_open
            && let Some(ctrl) = next_ready_ctrl(
                flush_signal.as_ref(),
                min_valid_epoch,
                &mut ctrl_rx,
                &mut media_rx,
                &mut pending_media,
                &mut ctrl_open,
                &mut media_open,
            )
            .await
        {
            match handle_ctrl_frame(
                ctrl,
                &mut writer,
                &mut out_seq,
                write_timeout,
                control_timeout,
            )
            .await
            {
                WriterStep::Continue => continue,
                WriterStep::Close => break,
            }
        }
        if !ctrl_open {
            break;
        }
        if flush_signal.pending_epoch() > min_valid_epoch {
            continue;
        }
        if let Some(media) = pending_media.pop_front() {
            if media.turn_epoch() >= min_valid_epoch
                && super::server::write_message_with_timeout(
                    &mut writer,
                    &mut out_seq,
                    &media.into_message(),
                    write_timeout,
                )
                .await
                .is_err()
            {
                break;
            }
        } else if !media_open {
            // Chỉ còn `ctrl_rx` + `flush_signal`: đợi lệnh điều khiển hoặc FLUSH tiếp theo.
            let flush_notified = flush_signal.notified();
            tokio::pin!(flush_notified);
            flush_notified.as_mut().enable();
            if flush_signal.pending_epoch() > min_valid_epoch {
                continue;
            }
            tokio::select! {
                biased;
                _ = &mut flush_notified => continue,
                maybe_ctrl = ctrl_rx.recv() => {
                    match maybe_ctrl {
                        Some(ctrl) => {
                            if matches!(
                                handle_ctrl_frame(
                                    ctrl,
                                    &mut writer,
                                    &mut out_seq,
                                    write_timeout,
                                    control_timeout,
                                )
                                .await,
                                WriterStep::Close
                            ) {
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }
        }
    }

    let _ = dead_tx.send(true);
}

enum WriterStep {
    Continue,
    Close,
}

async fn next_ready_ctrl(
    flush_signal: &FlushSignal,
    min_valid_epoch: u32,
    ctrl_rx: &mut mpsc::Receiver<CtrlFrame>,
    media_rx: &mut mpsc::Receiver<MediaFrame>,
    pending_media: &mut VecDeque<MediaFrame>,
    ctrl_open: &mut bool,
    media_open: &mut bool,
) -> Option<CtrlFrame> {
    if !*ctrl_open {
        return None;
    }
    if flush_signal.pending_epoch() > min_valid_epoch {
        return None;
    }
    if let Ok(ctrl) = ctrl_rx.try_recv() {
        return Some(ctrl);
    }
    if !pending_media.is_empty() || !*media_open {
        return None;
    }

    let flush_notified = flush_signal.notified();
    tokio::pin!(flush_notified);
    flush_notified.as_mut().enable();
    if flush_signal.pending_epoch() > min_valid_epoch {
        return None;
    }

    tokio::select! {
        biased;
        _ = &mut flush_notified => None,
        maybe_ctrl = ctrl_rx.recv() => {
            if maybe_ctrl.is_none() {
                *ctrl_open = false;
            }
            maybe_ctrl
        }
        maybe_media = media_rx.recv(), if *media_open => {
            match maybe_media {
                Some(frame) => {
                    pending_media.push_back(frame);
                }
                None => {
                    *media_open = false;
                }
            }
            None
        }
    }
}

async fn handle_ctrl_frame<W: AsyncWrite + Unpin>(
    ctrl: CtrlFrame,
    writer: &mut W,
    out_seq: &mut u32,
    write_timeout: Duration,
    control_timeout: Duration,
) -> WriterStep {
    match ctrl {
        CtrlFrame::Pong(hb) => {
            if super::server::write_message_with_timeout(
                writer,
                out_seq,
                &BodyLinkMessage::Pong(hb),
                write_timeout,
            )
            .await
            .is_err()
            {
                return WriterStep::Close;
            }
            WriterStep::Continue
        }
        CtrlFrame::State(st) => {
            if super::server::write_message_with_timeout(
                writer,
                out_seq,
                &BodyLinkMessage::State(st),
                write_timeout,
            )
            .await
            .is_err()
            {
                return WriterStep::Close;
            }
            WriterStep::Continue
        }
        CtrlFrame::Error(err) => {
            if super::server::write_message_with_timeout(
                writer,
                out_seq,
                &BodyLinkMessage::Error(err),
                write_timeout,
            )
            .await
            .is_err()
            {
                return WriterStep::Close;
            }
            WriterStep::Continue
        }
        CtrlFrame::CloseWithError(err) => {
            let _ = tokio::time::timeout(
                control_timeout,
                super::server::write_message(writer, out_seq, &BodyLinkMessage::Error(err)),
            )
            .await;
            let _ = tokio::time::timeout(control_timeout, writer.shutdown()).await;
            WriterStep::Close
        }
        CtrlFrame::Shutdown => {
            let _ = tokio::time::timeout(control_timeout, writer.shutdown()).await;
            WriterStep::Close
        }
    }
}

fn purge_stale_media(
    min_valid_epoch: u32,
    media_rx: &mut mpsc::Receiver<MediaFrame>,
    pending_media: &mut VecDeque<MediaFrame>,
    media_open: &mut bool,
) {
    pending_media.retain(|f| f.turn_epoch() >= min_valid_epoch);
    while *media_open {
        match media_rx.try_recv() {
            Ok(frame) => {
                if frame.turn_epoch() >= min_valid_epoch {
                    pending_media.push_back(frame);
                }
            }
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(mpsc::error::TryRecvError::Disconnected) => {
                *media_open = false;
                break;
            }
        }
    }
}

pub(crate) async fn send_media_with_flush_preempt(
    media_tx: &mpsc::Sender<MediaFrame>,
    flush_signal: &FlushSignal,
    frame: MediaFrame,
) -> bool {
    let frame_epoch = frame.turn_epoch();
    loop {
        let flush_notified = flush_signal.notified();
        tokio::pin!(flush_notified);
        flush_notified.as_mut().enable();
        if flush_signal.pending_epoch() > frame_epoch {
            return true;
        }
        tokio::select! {
            biased;
            _ = &mut flush_notified => continue,
            permit = media_tx.reserve() => {
                match permit {
                    Ok(permit) => {
                        if flush_signal.pending_epoch() <= frame_epoch {
                            permit.send(frame);
                        }
                        return true;
                    }
                    Err(_) => return false,
                }
            }
        }
    }
}

/// Phiên định tuyến âm thanh đang gắn với một kết nối Cốc đã xác thực.
/// Phân loại nhánh khử vọng thực tế của một phiên Cốc (K99 §3 / K108 PR 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CupSessionAecMode {
    /// Cốc khai báo capability `"hardware_aec"` → lõi tắt AEC3 phần mềm riêng cho phiên này.
    Hardware,
    /// Cốc không khai báo `"hardware_aec"` và lõi đang chạy AEC3 phần mềm.
    Software,
    /// Cốc không khai báo `"hardware_aec"` và AEC3 phần mềm của tiến trình cũng đang tắt.
    Off,
}

impl CupSessionAecMode {
    pub(crate) const fn as_log_value(self) -> &'static str {
        match self {
            Self::Hardware => "hardware",
            Self::Software => "software",
            Self::Off => "off",
        }
    }
}

/// Phân loại trạng thái `aec=` cho log phiên Cốc (`hardware` | `software` | `off`).
pub(crate) fn classify_cup_session_aec(
    hardware_aec_cap: bool,
    software_aec_active: bool,
) -> CupSessionAecMode {
    if hardware_aec_cap {
        CupSessionAecMode::Hardware
    } else if software_aec_active {
        CupSessionAecMode::Software
    } else {
        CupSessionAecMode::Off
    }
}

/// Ghi một dòng log chuẩn `cup session aec=hardware|software|off` cho phiên Cốc (K99 §3).
pub(crate) fn log_cup_session_aec(device_id: &str, session_id: u64, mode: CupSessionAecMode) {
    let aec = mode.as_log_value();
    tracing::info!(
        device_id = %device_id,
        session_id,
        aec,
        "cup session aec={aec}"
    );
}

/// Tập nhãn đóng được phép đi sang cốc; trùng 6 thẻ cảm xúc của `tts::avatar_control`.
const CUP_EMOTIONS: [&str; 6] = ["happy", "sad", "angry", "surprised", "neutral", "relaxed"];

/// `STATE` mang nhãn cảm xúc của một mệnh đề. Chỉ lấy `turn_epoch` và nhãn; nhãn lạ thì bỏ.
fn emotion_state_payload(state: BrainState, clause: &serde_json::Value) -> Option<StatePayload> {
    let emotion = clause.get("emotion")?.as_str()?;
    if !CUP_EMOTIONS.contains(&emotion) {
        return None;
    }
    Some(StatePayload {
        state,
        turn_epoch: u32::try_from(clause.get("turn_epoch")?.as_u64()?).ok()?,
        detail: None,
        emotion: Some(emotion.to_string()),
    })
}

pub(crate) struct CupAudioSession {
    device_id: String,
    session_id: u64,
    hardware_aec_cap: bool,
    coordinator: Arc<VoiceCoordinator>,
    mic_tx: mpsc::Sender<(u32, Vec<f32>)>,
    ctrl_tx: mpsc::Sender<CtrlFrame>,
    client_flush_pending: Arc<AtomicBool>,
    dropped_mic_chunks: Arc<AtomicU64>,
    last_backpressure_at: Option<Instant>,
    media_worker: JoinHandle<()>,
    mic_worker: JoinHandle<()>,
    state_worker: JoinHandle<()>,
    _route_lease: VoiceRouteLease,
}

impl CupAudioSession {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn start(
        app_state: Arc<AppState>,
        device_id: String,
        session_id: u64,
        hello_capabilities: &[String],
        route_lease: VoiceRouteLease,
        ctrl_tx: mpsc::Sender<CtrlFrame>,
        media_tx: mpsc::Sender<MediaFrame>,
        flush_signal: Arc<FlushSignal>,
        dropped_mic_chunks: Arc<AtomicU64>,
        #[cfg(any(test, feature = "test-voice-hooks"))] test_hooks: Option<
            crate::webrtc::pipeline::TestVoiceHooks,
        >,
        #[cfg(any(test, feature = "test-voice-hooks"))] test_mic_delay: Option<Duration>,
        #[cfg(any(test, feature = "test-voice-hooks"))] test_default_aec_on: bool,
    ) -> Self {
        let hardware_aec = hello_capabilities.iter().any(|cap| cap == "hardware_aec");
        let wants_emotion = hello_capabilities
            .iter()
            .any(|cap| cap == liva_body_link::CAPABILITY_EMOTION);
        #[allow(unused_mut)]
        let mut options = VoiceSessionOptions::cup(hardware_aec);
        #[cfg(any(test, feature = "test-voice-hooks"))]
        if !hardware_aec && test_default_aec_on {
            options.aec_override = Some(true);
        }

        let client_flush_pending = Arc::new(AtomicBool::new(false));
        let sink_flush_flag = Arc::clone(&client_flush_pending);
        let flush_trigger = Arc::clone(&flush_signal);
        let (cup_event_tx, mut cup_event_rx) =
            mpsc::channel::<VoiceIpcEvent>(CUP_EVENT_CHANNEL_CAPACITY);
        let on_flush: Arc<dyn Fn(u32) + Send + Sync> = Arc::new(move |seq_id| {
            let reason = if sink_flush_flag.swap(false, Ordering::SeqCst) {
                FlushReason::UserStop
            } else {
                FlushReason::BargeIn
            };
            flush_trigger.trigger(seq_id, reason);
        });
        let async_sink = VoiceAsyncMediaSink {
            media_tx: cup_event_tx,
            on_flush,
        };

        let conversation_id = format!("cup-{device_id}");
        #[cfg(any(test, feature = "test-voice-hooks"))]
        let coordinator = match test_hooks {
            Some(hooks) => Arc::new(
                VoiceCoordinator::with_async_media_sink_and_test_hooks(
                    app_state,
                    conversation_id,
                    options,
                    async_sink,
                    hooks,
                )
                .await,
            ),
            None => Arc::new(
                VoiceCoordinator::with_async_media_sink(
                    app_state,
                    conversation_id,
                    options,
                    async_sink,
                )
                .await,
            ),
        };
        #[cfg(not(any(test, feature = "test-voice-hooks")))]
        let coordinator = Arc::new(
            VoiceCoordinator::with_async_media_sink(
                app_state,
                conversation_id,
                options,
                async_sink,
            )
            .await,
        );

        tracing::info!(
            device_id = %device_id,
            session_id,
            hardware_aec,
            has_aec = coordinator.has_aec(),
            aec_render_delay_ms = ?coordinator.aec_render_delay_ms(),
            has_denoiser = coordinator.has_denoiser(),
            denoise_vad_only = coordinator.is_denoise_vad_only(),
            "khởi tạo phiên âm thanh Cốc"
        );

        let worker_media_tx = media_tx;
        let worker_flush_signal = Arc::clone(&flush_signal);
        let worker_coordinator = Arc::clone(&coordinator);
        let media_worker = tokio::spawn(async move {
            while let Some(evt) = cup_event_rx.recv().await {
                match evt {
                    VoiceIpcEvent::Viseme {
                        turn_epoch,
                        base_seq_id,
                        visemes,
                    } => {
                        if let Some(viseme) =
                            ipc_viseme_to_body_link(turn_epoch, base_seq_id, &visemes)
                            && !send_media_with_flush_preempt(
                                &worker_media_tx,
                                &worker_flush_signal,
                                MediaFrame::Viseme(viseme),
                            )
                            .await
                        {
                            break;
                        }
                    }
                    VoiceIpcEvent::Speaker {
                        turn_epoch,
                        seq_id,
                        sample_rate,
                        samples,
                    } => {
                        if samples.is_empty() || sample_rate == 0 {
                            continue;
                        }
                        let i16_samples = pcm_f32_to_i16(&samples);
                        for chunk in i16_samples.chunks(MAX_SPEAKER_OUT_I16_SAMPLES) {
                            let msg = SpeakerOut {
                                turn_epoch,
                                // Bảo toàn đúng `seq_id` của lõi (`N23b`/`N23c`), tách khỏi `Envelope.seq_id`.
                                chunk_seq: seq_id,
                                sample_rate,
                                samples: chunk.to_vec(),
                            };
                            if !send_media_with_flush_preempt(
                                &worker_media_tx,
                                &worker_flush_signal,
                                MediaFrame::SpeakerOut(msg),
                            )
                            .await
                            {
                                return;
                            }
                        }
                    }
                    VoiceIpcEvent::TextEvent { event, payload } => {
                        if !wants_emotion || event != "voice:reply_clause" {
                            continue;
                        }
                        // Trạng thái THẬT lúc này: khung này không được kéo cốc về trạng thái cũ.
                        let state = pipeline_state_to_brain_state(worker_coordinator.state());
                        if let Some(frame) = emotion_state_payload(state, &payload)
                            && !send_media_with_flush_preempt(
                                &worker_media_tx,
                                &worker_flush_signal,
                                MediaFrame::StateAfterMedia(frame),
                            )
                            .await
                        {
                            break;
                        }
                    }
                    VoiceIpcEvent::Flush { .. } => {}
                }
            }
        });

        let (mic_tx, mut mic_rx) = mpsc::channel::<(u32, Vec<f32>)>(MIC_CHANNEL_CAPACITY);
        let mic_coordinator = Arc::clone(&coordinator);
        let mic_device_id = device_id.clone();
        let mic_worker = tokio::spawn(async move {
            while let Some((seq_id, samples)) = mic_rx.recv().await {
                #[cfg(any(test, feature = "test-voice-hooks"))]
                if let Some(delay) = test_mic_delay {
                    tokio::time::sleep(delay).await;
                }
                if let Err(err) = mic_coordinator.ingest_mic_chunk(seq_id, samples).await {
                    warn!(
                        device_id = %mic_device_id,
                        session_id,
                        seq_id,
                        "lỗi xử lý khung MIC_IN của Cốc: {err}"
                    );
                }
            }
        });

        let state_coordinator = Arc::clone(&coordinator);
        let state_ctrl_tx = ctrl_tx.clone();
        let state_worker = tokio::spawn(async move {
            let mut rx = state_coordinator.subscribe_state_transitions();
            let mut last_sent = pipeline_state_to_brain_state(state_coordinator.state());
            let mut weather_sent: Option<(String, Instant)> = None;
            // Nhịp đầu nổ ngay (cốc vừa nối), sau đó mỗi phút xem đã đổi hoặc tới hạn nhắc lại chưa.
            let mut weather_tick = tokio::time::interval(CUP_WEATHER_POLL);
            loop {
                let (brain, weather) = tokio::select! {
                    next = rx.recv() => {
                        let next_state = match next {
                            Ok(s) => s,
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                state_coordinator.state()
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        };
                        let brain = pipeline_state_to_brain_state(next_state);
                        if brain == last_sent {
                            continue;
                        }
                        (brain, crate::integrations::weather::cup_weather_detail())
                    }
                    _ = weather_tick.tick() => {
                        let weather = crate::integrations::weather::cup_weather_detail();
                        if !weather_due(last_sent, weather.as_deref(), weather_sent.as_ref(), Instant::now()) {
                            continue;
                        }
                        (last_sent, weather)
                    }
                };
                last_sent = brain;
                let detail = if brain == BrainState::Idle {
                    weather
                } else {
                    None
                };
                if let Some(sent) = &detail {
                    weather_sent = Some((sent.clone(), Instant::now()));
                }
                let payload = StatePayload {
                    state: brain,
                    turn_epoch: state_coordinator.current_turn_epoch(),
                    detail,
                    emotion: None,
                };
                if state_ctrl_tx.send(CtrlFrame::State(payload)).await.is_err() {
                    break;
                }
            }
        });

        Self {
            device_id,
            session_id,
            hardware_aec_cap: hardware_aec,
            coordinator,
            mic_tx,
            ctrl_tx,
            client_flush_pending,
            dropped_mic_chunks,
            last_backpressure_at: None,
            media_worker,
            mic_worker,
            state_worker,
            _route_lease: route_lease,
        }
    }

    pub(crate) fn has_aec(&self) -> bool {
        self.coordinator.has_aec()
    }

    #[allow(dead_code)]
    pub(crate) fn aec_render_delay_ms(&self) -> Option<u32> {
        self.coordinator.aec_render_delay_ms()
    }

    #[allow(dead_code)]
    pub(crate) fn has_denoiser(&self) -> bool {
        self.coordinator.has_denoiser()
    }

    #[allow(dead_code)]
    pub(crate) fn is_denoise_vad_only(&self) -> bool {
        self.coordinator.is_denoise_vad_only()
    }

    pub(crate) fn aec_mode(&self) -> CupSessionAecMode {
        classify_cup_session_aec(self.hardware_aec_cap, self.has_aec())
    }

    pub(crate) fn coordinator(&self) -> Arc<VoiceCoordinator> {
        Arc::clone(&self.coordinator)
    }

    /// Đẩy khung `MIC_IN` vào hàng đợi giới hạn 64 gói mà KHÔNG chặn luồng đọc TLS.
    pub(crate) fn on_mic_in(&mut self, env_seq_id: u32, mic: MicIn) {
        let samples = pcm_i16_to_f32(&mic.samples);
        match self.mic_tx.try_send((env_seq_id, samples)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                let total_dropped = self.dropped_mic_chunks.fetch_add(1, Ordering::Relaxed) + 1;
                let now = Instant::now();
                let should_notify = self
                    .last_backpressure_at
                    .is_none_or(|prev| now.duration_since(prev) >= BACKPRESSURE_WARN_INTERVAL);
                if should_notify {
                    self.last_backpressure_at = Some(now);
                    warn!(
                        device_id = %self.device_id,
                        session_id = self.session_id,
                        dropped = total_dropped,
                        cap = MIC_CHANNEL_CAPACITY,
                        "kênh mic Body Link đầy; bỏ khung MIC_IN mới để giữ luồng điều khiển"
                    );
                    let _ = self.ctrl_tx.try_send(CtrlFrame::Error(ErrorPayload {
                        code: ErrorCode::ErrBackpressure,
                        message: "kênh âm thanh micro đang quá tải; một số gói mới nhất đã bị bỏ"
                            .to_string(),
                        fatal: false,
                        ref_seq_id: Some(env_seq_id),
                    }));
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                debug!(
                    device_id = %self.device_id,
                    session_id = self.session_id,
                    "mic worker đã đóng khi nhận MIC_IN"
                );
            }
        }
    }

    pub(crate) fn on_ack_playing(&self, ack: liva_body_link::AckPlaying) {
        if let Err(err) = self
            .coordinator
            .ack_playing(ack.turn_epoch, ack.played_seq_id)
        {
            debug!(
                device_id = %self.device_id,
                session_id = self.session_id,
                turn_epoch = ack.turn_epoch,
                played_seq_id = ack.played_seq_id,
                "không thể xếp hàng ACK_PLAYING: {err}"
            );
        }
    }

    pub(crate) fn on_client_flush(&self, _flush: Flush) {
        self.client_flush_pending.store(true, Ordering::SeqCst);
        if let Err(err) = self.coordinator.interrupt() {
            debug!(
                device_id = %self.device_id,
                session_id = self.session_id,
                "không thể xếp hàng interrupt từ FLUSH của Cốc: {err}"
            );
        }
    }
}

impl Drop for CupAudioSession {
    fn drop(&mut self) {
        self.coordinator.unsubscribe();
        self.media_worker.abort();
        self.mic_worker.abort();
        self.state_worker.abort();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn nhan_cam_xuc_sang_coc_chi_gom_tap_dong_va_khong_kem_loi() {
        let clause = |emotion: serde_json::Value| serde_json::json!({ "turn_epoch": 7, "text": "lời nói", "emotion": emotion });
        for emotion in super::CUP_EMOTIONS {
            let got = super::emotion_state_payload(
                liva_body_link::BrainState::Speaking,
                &clause(emotion.into()),
            )
            .expect("nhãn hợp lệ");
            assert_eq!((got.turn_epoch, got.detail), (7, None));
            assert_eq!(got.emotion.as_deref(), Some(emotion));
        }
        for bad in [serde_json::json!("bored"), serde_json::json!(3)] {
            let got =
                super::emotion_state_payload(liva_body_link::BrainState::Speaking, &clause(bad));
            assert!(got.is_none());
        }
    }

    use super::*;
    use liva_body_link::{pcm_f32_to_i16, pcm_i16_to_f32};

    #[test]
    fn voice_route_lease_restores_desktop_and_does_not_clobber_superseding_session() {
        let ctrl = Arc::new(VoiceRouteController::new());
        assert_eq!(ctrl.current(), ActiveVoiceRoute::Desktop);
        assert!(!ctrl.is_cup_active());

        let lease1 = ctrl.acquire_cup("cup-a".to_string(), 1);
        assert_eq!(
            ctrl.current(),
            ActiveVoiceRoute::Cup {
                device_id: "cup-a".to_string(),
                session_id: 1
            }
        );
        assert!(ctrl.is_cup_active());

        // Phiên 2 thay thế phiên 1 trước khi lease1 drop: drop lease1 không được đẩy về Desktop.
        let lease2 = ctrl.acquire_cup("cup-a".to_string(), 2);
        drop(lease1);
        assert_eq!(
            ctrl.current(),
            ActiveVoiceRoute::Cup {
                device_id: "cup-a".to_string(),
                session_id: 2
            }
        );

        drop(lease2);
        assert_eq!(ctrl.current(), ActiveVoiceRoute::Desktop);
        assert!(!ctrl.is_cup_active());
    }

    #[test]
    fn viseme_normalization_guarantees_valid_monotonic_timeline_starting_at_zero() {
        let non_zero_start = serde_json::json!([
            {"v": "aa", "t_ms": 25},
            {"v": "ee", "t_ms": 25},
            {"v": "ih", "t_ms": 10},
            {"v": "unknown_tag", "t_ms": 60}
        ]);
        let viseme =
            ipc_viseme_to_body_link(9, 4, &non_zero_start).expect("valid normalized viseme");
        assert_eq!(viseme.turn_epoch, 9);
        assert_eq!(viseme.base_seq_id, 4);
        assert_eq!(
            viseme.visemes,
            vec![
                VisemeCue {
                    v: VisemeKind::Nil,
                    t_ms: 0
                },
                VisemeCue {
                    v: VisemeKind::Ee,
                    t_ms: 25
                },
                VisemeCue {
                    v: VisemeKind::Nil,
                    t_ms: 60
                },
            ]
        );
        assert!(viseme.validate().is_ok());

        // Negative control: mảng rỗng hoặc thiếu trường hợp lệ -> None.
        assert!(ipc_viseme_to_body_link(1, 0, &serde_json::json!([])).is_none());
        assert!(ipc_viseme_to_body_link(1, 0, &serde_json::json!([{"v": "aa"}])).is_none());
    }

    #[test]
    fn pcm_conversion_handles_extremes_and_non_finite_values() {
        let f32_samples = [-1.5, -1.0, 0.0, f32::NAN, f32::INFINITY, 1.0, 1.5];
        let i16_samples = pcm_f32_to_i16(&f32_samples);
        assert_eq!(i16_samples, vec![-32768, -32768, 0, 0, 0, 32767, 32767]);

        let back = pcm_i16_to_f32(&[-32768, 0, 32767]);
        assert!((back[0] + 1.0).abs() < 1e-5);
        assert_eq!(back[1], 0.0);
        assert!(back[2] > 0.999 && back[2] <= 1.0);
    }

    #[test]
    fn thoi_tiet_gui_ngay_khi_noi_va_nhac_lai_moi_30_phut() {
        let start = Instant::now();
        let mua = Some("weather:mua");
        // Đồng hồ giả: chạy đúng nhịp một phút của state_worker trong 2 giờ rưỡi, trời không đổi.
        let mut sent: Option<(String, Instant)> = None;
        let mut minutes = Vec::new();
        for minute in 0..=150u64 {
            let now = start + Duration::from_secs(minute * 60);
            if weather_due(BrainState::Idle, mua, sent.as_ref(), now) {
                sent = Some(("weather:mua".to_string(), now));
                minutes.push(minute);
            }
        }
        assert_eq!(minutes, [0, 30, 60, 90, 120, 150]);
        let at = sent.as_ref();
        assert!(weather_due(
            BrainState::Idle,
            Some("weather:nang"),
            at,
            start
        ));
        assert!(!weather_due(BrainState::Speaking, mua, None, start));
        assert!(!weather_due(BrainState::Idle, None, None, start));
    }

    #[test]
    fn pipeline_state_maps_cleanly_to_brain_state() {
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::Idle),
            BrainState::Idle
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::VadStart),
            BrainState::Listening
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::VadEnd),
            BrainState::Listening
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::SttProcessing),
            BrainState::Thinking
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::LlmGenerating),
            BrainState::Thinking
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::TtsSpeaking),
            BrainState::Speaking
        );
        assert_eq!(
            pipeline_state_to_brain_state(PipelineState::Interrupted),
            BrainState::Interrupted
        );
    }

    #[tokio::test]
    async fn flush_signal_delivers_flush_and_purges_stale_media_even_when_ctrl_queue_full() {
        use bytes::BytesMut;
        use liva_body_link::decode_envelope;
        use tokio::io::AsyncReadExt;

        let (writer_side, mut reader_side) = tokio::io::duplex(64 * 1024);
        let writer = CupSessionWriter::spawn(
            writer_side,
            1,
            Duration::from_secs(2),
            Duration::from_millis(500),
        );

        // Nạp đầy 100% kênh ctrl_tx (32 chỗ): không còn chỗ cho CtrlFrame thường.
        for i in 0..CTRL_CHANNEL_CAPACITY {
            writer
                .ctrl_tx
                .try_send(CtrlFrame::State(StatePayload {
                    state: BrainState::Thinking,
                    turn_epoch: 1,
                    detail: Some(format!("fill-{i}")),
                    emotion: None,
                }))
                .expect("ctrl_tx capacity");
        }
        assert!(matches!(
            writer.ctrl_tx.try_send(CtrlFrame::Pong(HeartbeatPacket {
                nonce: 1,
                timestamp_ms: 1,
            })),
            Err(mpsc::error::TrySendError::Full(_))
        ));

        // Đẩy xen kẽ gói audio epoch cũ (1) và epoch mới (2) mà không yield trước trigger.
        writer
            .media_tx
            .try_send(MediaFrame::SpeakerOut(SpeakerOut {
                turn_epoch: 1,
                chunk_seq: 10,
                sample_rate: 24_000,
                samples: vec![1; 16],
            }))
            .expect("queue stale epoch 1 frame");
        writer
            .media_tx
            .try_send(MediaFrame::SpeakerOut(SpeakerOut {
                turn_epoch: 2,
                chunk_seq: 0,
                sample_rate: 24_000,
                samples: vec![2; 16],
            }))
            .expect("queue fresh epoch 2 frame");

        // Kích FlushSignal ở epoch 2 dù ctrl_tx đang đầy 100%.
        writer.flush_signal.trigger(2, FlushReason::BargeIn);

        // Đọc luồng trước khi gọi shutdown() vì CtrlFrame::Shutdown ưu tiên cao hơn pending_media.
        let mut buf = BytesMut::new();
        let mut frames = Vec::new();
        let mut tmp = [0u8; 4096];
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_epoch2_speaker = false;
        while !saw_epoch2_speaker {
            assert!(
                Instant::now() < deadline,
                "timeout waiting Flush + epoch-2 SpeakerOut; seen={frames:?}"
            );
            let n = tokio::time::timeout(Duration::from_millis(500), reader_side.read(&mut tmp))
                .await
                .expect("read flush stream")
                .expect("duplex read");
            assert!(n > 0, "unexpected EOF before epoch-2 SpeakerOut");
            buf.extend_from_slice(&tmp[..n]);
            while let Some(env) = decode_envelope(&mut buf).unwrap() {
                if matches!(
                    env.message,
                    BodyLinkMessage::SpeakerOut(ref s) if s.turn_epoch == 2 && s.chunk_seq == 0
                ) {
                    saw_epoch2_speaker = true;
                }
                frames.push(env.message);
            }
        }
        writer.shutdown().await;

        // Flush phải đi ra ĐẦU TIÊN trước cả 32 gói State đang kẹt trong ctrl_tx!
        assert!(
            matches!(
                frames.first(),
                Some(BodyLinkMessage::Flush(Flush {
                    min_turn_epoch: 2,
                    reason: FlushReason::BargeIn,
                }))
            ),
            "expected Flush first, got {:?}",
            frames.first()
        );

        let speaker_epochs: Vec<(u32, u32)> = frames
            .iter()
            .filter_map(|m| match m {
                BodyLinkMessage::SpeakerOut(s) => Some((s.turn_epoch, s.chunk_seq)),
                _ => None,
            })
            .collect();
        assert_eq!(speaker_epochs, vec![(2, 0)]);
    }

    #[tokio::test]
    async fn slow_reader_backpressure_delivers_all_speaker_frames_without_drop() {
        use bytes::BytesMut;
        use liva_body_link::decode_envelope;
        use tokio::io::AsyncReadExt;

        // Duplex nhỏ (256 byte) buộc write_all + flush chịu backpressure thật từ reader chậm.
        let (writer_side, mut reader_side) = tokio::io::duplex(256);
        let writer = CupSessionWriter::spawn(
            writer_side,
            1,
            Duration::from_secs(2),
            Duration::from_millis(500),
        );

        let total_frames = 200u32;
        let reader_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let mut buf = BytesMut::new();
            let mut seqs = Vec::new();
            let mut chunk = [0u8; 256];
            while seqs.len() < total_frames as usize {
                let n = reader_side.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                while let Some(env) = decode_envelope(&mut buf).unwrap() {
                    if let BodyLinkMessage::SpeakerOut(s) = env.message {
                        seqs.push(s.chunk_seq);
                    }
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            seqs
        });

        // Gửi 200 gói SPEAKER_OUT (> MEDIA_CHANNEL_CAPACITY = 128) bằng async send có backpressure.
        for seq in 0..total_frames {
            writer
                .media_tx
                .send(MediaFrame::SpeakerOut(SpeakerOut {
                    turn_epoch: 1,
                    chunk_seq: seq,
                    sample_rate: 24_000,
                    samples: vec![0; 120],
                }))
                .await
                .expect("send speaker frame");
        }

        let seqs = reader_task.await.unwrap();
        writer.shutdown().await;
        let expected: Vec<u32> = (0..total_frames).collect();
        assert_eq!(seqs, expected);
    }

    fn test_app_state_with_aec(
        aec: Option<crate::webrtc::aec::SelfEchoCanceller>,
    ) -> Arc<AppState> {
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        let stt_manager = crate::stt::SttManager::new("non-existent-model");
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new_rescue("k108-aec-test-key-01234567890123"),
            stt: tokio::sync::Mutex::new(stt_manager),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(aec),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    async fn start_test_cup_audio_session(
        state: Arc<AppState>,
        hello_capabilities: &[String],
    ) -> CupAudioSession {
        let route = Arc::new(VoiceRouteController::new());
        let lease = route.acquire_cup("cup-k108".to_string(), 7);
        let (ctrl_tx, _ctrl_rx) = mpsc::channel(CTRL_CHANNEL_CAPACITY);
        let (media_tx, _media_rx) = mpsc::channel(MEDIA_CHANNEL_CAPACITY);
        let flush_signal = Arc::new(FlushSignal::new());
        let dropped = Arc::new(AtomicU64::new(0));
        CupAudioSession::start(
            state,
            "cup-k108".to_string(),
            7,
            hello_capabilities,
            lease,
            ctrl_tx,
            media_tx,
            flush_signal,
            dropped,
            None,
            None,
            false,
        )
        .await
    }

    #[test]
    fn classify_cup_session_aec_covers_hardware_software_off_and_log_output() {
        assert_eq!(
            classify_cup_session_aec(true, false),
            CupSessionAecMode::Hardware
        );
        assert_eq!(CupSessionAecMode::Hardware.as_log_value(), "hardware");
        assert_eq!(
            classify_cup_session_aec(false, true),
            CupSessionAecMode::Software
        );
        assert_eq!(CupSessionAecMode::Software.as_log_value(), "software");
        assert_eq!(
            classify_cup_session_aec(false, false),
            CupSessionAecMode::Off
        );
        assert_eq!(CupSessionAecMode::Off.as_log_value(), "off");

        #[derive(Clone, Default)]
        struct SharedBuf(Arc<std::sync::Mutex<Vec<u8>>>);
        struct BufWriter(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for BufWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedBuf {
            type Writer = BufWriter;
            fn make_writer(&'a self) -> Self::Writer {
                BufWriter(Arc::clone(&self.0))
            }
        }

        let buf = SharedBuf::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO)
            .with_writer(buf.clone())
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            log_cup_session_aec("cup-1", 10, CupSessionAecMode::Hardware);
            log_cup_session_aec("cup-2", 11, CupSessionAecMode::Software);
            log_cup_session_aec("cup-3", 12, CupSessionAecMode::Off);
        });
        let logged = String::from_utf8(buf.0.lock().unwrap().clone()).expect("utf8 logs");
        assert!(
            logged.contains("cup session aec=hardware"),
            "thiếu dòng log aec=hardware: {logged}"
        );
        assert!(
            logged.contains("cup session aec=software"),
            "thiếu dòng log aec=software: {logged}"
        );
        assert!(
            logged.contains("cup session aec=off"),
            "thiếu dòng log aec=off: {logged}"
        );
    }

    #[tokio::test]
    async fn cup_audio_session_aec_mode_distinguishes_hardware_software_and_off() {
        let state_with_aec =
            test_app_state_with_aec(Some(crate::webrtc::aec::SelfEchoCanceller::new()));
        let sess_hw = start_test_cup_audio_session(
            Arc::clone(&state_with_aec),
            &["audio_s16le".to_string(), "hardware_aec".to_string()],
        )
        .await;
        assert!(!sess_hw.has_aec());
        assert_eq!(sess_hw.aec_mode(), CupSessionAecMode::Hardware);
        drop(sess_hw);

        let sess_sw = start_test_cup_audio_session(
            state_with_aec,
            &["audio_s16le".to_string(), "presence_v1".to_string()],
        )
        .await;
        assert!(sess_sw.has_aec());
        assert_eq!(sess_sw.aec_mode(), CupSessionAecMode::Software);
        drop(sess_sw);

        let state_without_aec = test_app_state_with_aec(None);
        let sess_off = start_test_cup_audio_session(
            state_without_aec,
            &["audio_s16le".to_string(), "presence_v1".to_string()],
        )
        .await;
        assert!(!sess_off.has_aec());
        assert_eq!(sess_off.aec_mode(), CupSessionAecMode::Off);
        drop(sess_off);
    }

    #[tokio::test]
    async fn km14_n42_cup_without_hardware_aec_defaults_zero_and_supports_opt_in_render_delay() {
        assert_eq!(
            crate::webrtc::session::DEFAULT_CUP_AEC_RENDER_DELAY_MS,
            0,
            "mặc định phải là 0 ms để không tạo vùng chết AEC3 tại 150 ms"
        );
        let state_with_aec =
            test_app_state_with_aec(Some(crate::webrtc::aec::SelfEchoCanceller::new()));

        // Không có capability `hardware_aec` -> bật AEC3 phần mềm kèm độ trễ bù render theo cấu hình (mặc định 0 ms).
        let sess_sw = start_test_cup_audio_session(
            Arc::clone(&state_with_aec),
            &["audio_s16le".to_string(), "presence_v1".to_string()],
        )
        .await;
        assert!(sess_sw.has_aec());
        assert_eq!(
            sess_sw.aec_render_delay_ms(),
            Some(crate::webrtc::session::cup_aec_render_delay_ms())
        );
        if std::env::var_os(crate::webrtc::session::CUP_AEC_RENDER_DELAY_MS_ENV).is_none() {
            assert_eq!(sess_sw.aec_render_delay_ms(), Some(0));
        }
        drop(sess_sw);

        // Có capability `hardware_aec` -> tắt AEC3 phần mềm, không còn bộ đệm trễ render phần mềm.
        let sess_hw = start_test_cup_audio_session(
            state_with_aec,
            &["audio_s16le".to_string(), "hardware_aec".to_string()],
        )
        .await;
        assert!(!sess_hw.has_aec());
        assert_eq!(sess_hw.aec_render_delay_ms(), None);
        drop(sess_hw);
    }

    #[test]
    fn km14_n42_cup_render_delay_parser_defaults_clamps_and_keeps_desktop_zero() {
        use crate::webrtc::aec::SelfEchoCanceller;
        use crate::webrtc::session::{
            CupHardwareAecDenoiseMode, DEFAULT_CUP_AEC_RENDER_DELAY_MS,
            parse_cup_aec_render_delay_ms,
        };

        assert_eq!(
            parse_cup_aec_render_delay_ms(None),
            DEFAULT_CUP_AEC_RENDER_DELAY_MS
        );
        assert_eq!(
            parse_cup_aec_render_delay_ms(Some("  ")),
            DEFAULT_CUP_AEC_RENDER_DELAY_MS
        );
        assert_eq!(parse_cup_aec_render_delay_ms(Some("0")), 0);
        assert_eq!(parse_cup_aec_render_delay_ms(Some("175")), 175);
        assert_eq!(
            parse_cup_aec_render_delay_ms(Some("9999")),
            SelfEchoCanceller::MAX_RENDER_DELAY_MS
        );
        assert_eq!(
            parse_cup_aec_render_delay_ms(Some("-50")),
            DEFAULT_CUP_AEC_RENDER_DELAY_MS
        );
        assert_eq!(
            parse_cup_aec_render_delay_ms(Some("abc")),
            DEFAULT_CUP_AEC_RENDER_DELAY_MS
        );

        let desktop = VoiceSessionOptions::desktop();
        assert_eq!(desktop.aec_render_delay_ms, 0);

        let cup_sw =
            VoiceSessionOptions::cup_with_options(false, CupHardwareAecDenoiseMode::Off, 180);
        assert_eq!(cup_sw.aec_render_delay_ms, 180);

        let cup_clamped =
            VoiceSessionOptions::cup_with_options(false, CupHardwareAecDenoiseMode::Off, 9_000);
        assert_eq!(
            cup_clamped.aec_render_delay_ms,
            SelfEchoCanceller::MAX_RENDER_DELAY_MS
        );

        let cup_hw =
            VoiceSessionOptions::cup_with_options(true, CupHardwareAecDenoiseMode::Off, 180);
        assert_eq!(cup_hw.aec_render_delay_ms, 0);
        assert_eq!(cup_hw.aec_override, Some(false));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_default_aec_enabled_without_test_override_activates_software_aec() {
        // Khi không đặt biến môi trường ghi đè, DEFAULT_AEC_ENABLED trên Windows là true.
        if std::env::var_os("LIVA_AEC_ENABLED").is_some() {
            return;
        }
        let runtime_cfg = crate::webrtc::session::VoiceRuntimeConfig::from_env();
        assert!(
            runtime_cfg.aec_enabled,
            "mặc định Windows phải bật DEFAULT_AEC_ENABLED=true"
        );
        let components = crate::webrtc::session::VoiceRuntimeComponents::load(
            "",
            crate::webrtc::session::VoiceRuntimeConfig {
                vad_enabled: false,
                denoise_enabled: false,
                turn_shadow_enabled: false,
                aec_enabled: runtime_cfg.aec_enabled,
            },
        );
        assert!(components.aec.is_some());
        let state = test_app_state_with_aec(components.aec);

        // Không có capability hardware_aec và test_default_aec_on=false -> bật AEC3 phần mềm.
        let sess_no_cap = start_test_cup_audio_session(
            Arc::clone(&state),
            &["audio_s16le".to_string(), "presence_v1".to_string()],
        )
        .await;
        assert!(sess_no_cap.has_aec());
        assert_eq!(sess_no_cap.aec_mode(), CupSessionAecMode::Software);
        drop(sess_no_cap);

        // Có capability hardware_aec -> tắt AEC3 phần mềm dù Windows bật mặc định.
        let sess_with_cap = start_test_cup_audio_session(
            state,
            &["audio_s16le".to_string(), "hardware_aec".to_string()],
        )
        .await;
        assert!(!sess_with_cap.has_aec());
        assert_eq!(sess_with_cap.aec_mode(), CupSessionAecMode::Hardware);
        drop(sess_with_cap);
    }

    #[tokio::test]
    async fn k253_cup_session_without_hardware_aec_attenuates_150ms_and_250ms_wire_echo() {
        use crate::webrtc::session::{VoiceSessionAudio, VoiceSessionOptions};

        let app_state = test_app_state_with_aec(Some(crate::webrtc::aec::SelfEchoCanceller::new()));

        // Phiên Cốc có `hardware_aec` vẫn tắt AEC3 phần mềm như QD-CUP-SPEAKER.
        let hw_session = VoiceSessionAudio::from_app_state_with_options(
            &app_state,
            VoiceSessionOptions::cup(true),
        )
        .await;
        assert!(!hw_session.has_aec());

        // Phiên Cốc không có `hardware_aec`: bật AEC3 phần mềm, tắt WASAPI loopback desktop,
        // đường render `OP_SPEAKER_OUT` (PCM i16) -> `push_render` và capture `MIC_IN` -> `process_mic`.
        let cup_opts = VoiceSessionOptions::cup(false);
        assert!(
            !cup_opts.enable_wasapi_loopback,
            "phiên Cốc không được thu WASAPI loopback cục bộ"
        );

        for &(delay_ms, delay_samples) in &[(150usize, 2_400usize), (250usize, 4_000usize)] {
            let session =
                VoiceSessionAudio::from_app_state_with_options(&app_state, cup_opts).await;
            assert!(
                session.has_aec(),
                "phiên Cốc không hardware_aec phải bật AEC3"
            );
            let aec_handle = session.aec_handle();

            // Tín hiệu băng rộng 4.0s @ 16 kHz qua lượng tử hoá i16 giống dây Body Link.
            let total_samples = 64_000usize;
            let mut rng: u32 = 0x5EED_2530u32 ^ (delay_ms as u32);
            let far_end_f32: Vec<f32> = (0..total_samples)
                .map(|i| {
                    rng ^= rng << 13;
                    rng ^= rng >> 17;
                    rng ^= rng << 5;
                    let white = ((rng as f32) / (u32::MAX as f32)) * 2.0 - 1.0;
                    let t = i as f32 / 16_000.0;
                    let env = 0.6 + 0.4 * (2.0 * std::f32::consts::PI * 3.0 * t).sin();
                    let raw = (0.4 * env * white).clamp(-0.9, 0.9);
                    let pcm_i16 = (raw * 32_767.0).round() as i16;
                    f32::from(pcm_i16) / 32_768.0
                })
                .collect();

            let echo_gain = 0.45f32;
            let render_pace = 1_600usize; // 100 ms mỗi khung OP_SPEAKER_OUT
            let mic_chunk = 320usize; // 20 ms mỗi khung MIC_IN trên Body Link
            let mut render_pos = 0usize;
            let total_chunks = (total_samples - delay_samples) / mic_chunk;
            let measure_from = total_chunks / 2;
            let mut tail_in_energy = 0.0f64;
            let mut tail_out_energy = 0.0f64;

            for chunk_idx in 0..total_chunks {
                let s0 = chunk_idx * mic_chunk;
                {
                    let mut guard = aec_handle.lock().expect("aec lock");
                    let aec = guard.as_mut().expect("software aec active");
                    while render_pos < s0 + render_pace && render_pos < far_end_f32.len() {
                        let end = (render_pos + render_pace).min(far_end_f32.len());
                        aec.push_render(&far_end_f32[render_pos..end], 16_000);
                        render_pos = end;
                    }
                }

                let mut mic = vec![0.0f32; mic_chunk];
                for (i, sample) in mic.iter_mut().enumerate() {
                    let idx = s0 + i;
                    if idx >= delay_samples && idx - delay_samples < far_end_f32.len() {
                        let echoed =
                            (echo_gain * far_end_f32[idx - delay_samples]).clamp(-1.0, 1.0);
                        let mic_i16 = (echoed * 32_767.0).round() as i16;
                        *sample = f32::from(mic_i16) / 32_768.0;
                    }
                }

                let out = session
                    .process_mic(mic.clone())
                    .expect("process_mic")
                    .speech_samples;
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

            assert!(tail_in_energy > 1.0, "năng lượng tiếng vọng phải khác 0");
            let attenuation_db = 10.0 * (tail_in_energy / tail_out_energy.max(1e-12)).log10();
            assert!(
                attenuation_db >= 15.0,
                "K253: phiên Cốc không hardware_aec phải triệt vọng trễ {delay_ms} ms ({delay_samples} mẫu) >= 15 dB, thực đo {attenuation_db:.2} dB"
            );
        }
    }
}
