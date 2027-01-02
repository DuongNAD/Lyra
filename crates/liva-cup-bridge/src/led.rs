//! Tác vụ điều phối đèn WLED duy nhất (`N98`).
//!
//! Bất biến thiết kế:
//! - Là nơi duy nhất trong `crates/liva-cup-bridge/src/` gọi [`WledClient::post_state`].
//! - Tối đa 1 yêu cầu HTTP POST đang chờ trên đường truyền tại mọi thời điểm;
//!   mọi thay đổi dồn đến trong lúc chờ được gộp lại và chỉ gửi màu cuối cùng.
//! - Thứ tự ưu tiên thuần ([`select_led_target`]):
//!   `mic_muted` > `camera_alert` > `error_active` > `manual` (còn hạn) > `idle` khi mất PC > `brain_preset`.
//! - Chỉ ghi nhận `applied_payload` sau khi POST trả `Ok`. Lỗi tạm thời (5xx, 408, 429, hết giờ, mạng)
//!   xoá `applied_payload` và tự thử lại theo backoff tăng dần mà không cần sự kiện mới.
//!   Lỗi cố định (3xx redirect, 4xx trừ 408/429, SSRF, cấu hình) dừng thử lại và đánh dấu suy giảm.
//! - Mọi hàm cập nhật nền (`set_muted`, `set_upstream_connected`, `set_brain_preset`, `set_error_active`)
//!   đều không chặn để đường tắt mic vật lý và chặn `MIC_IN` không bao giờ chờ WLED.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::wled::{
    WledClient, WledErrorKind, WledPostError, build_mic_muted_wled_payload,
    build_preset_wled_payload,
};

/// Thời hạn mặc định cho lệnh đặt màu thủ công từ công cụ `cup_set_led`.
pub const DEFAULT_MANUAL_LED_TTL: Duration = Duration::from_secs(300);

/// Khoảng chờ thử lại đầu tiên khi POST WLED gặp lỗi tạm thời.
pub const INITIAL_WLED_RETRY_BACKOFF: Duration = Duration::from_millis(100);

/// Khoảng chờ thử lại tối đa khi POST WLED tiếp tục lỗi tạm thời.
pub const MAX_WLED_RETRY_BACKOFF: Duration = Duration::from_secs(5);

/// Ghi đè màu thủ công từ `cup_set_led` kèm thời điểm hết hạn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManualLedOverride {
    pub seq: u64,
    pub payload: Value,
    pub expires_at: Instant,
}

/// Toàn bộ đầu vào trạng thái mong muốn để chọn màu đèn LED WLED.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedDesiredState {
    pub mic_muted: bool,
    pub camera_alert: bool,
    pub error_active: bool,
    pub manual: Option<ManualLedOverride>,
    pub upstream_connected: bool,
    pub brain_preset: &'static str,
}

impl LedDesiredState {
    pub fn new(initial_mic_muted: bool) -> Self {
        Self {
            mic_muted: initial_mic_muted,
            camera_alert: false,
            error_active: false,
            manual: None,
            upstream_connected: false,
            brain_preset: "idle",
        }
    }
}

/// Nguồn đang thắng quyền điều khiển đèn WLED.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedSource {
    Muted,
    CameraAlert,
    Error,
    Manual { seq: u64 },
    DisconnectedIdle,
    Brain(&'static str),
}

/// Kết quả chọn màu thuần từ [`select_led_target`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedTarget {
    pub source: LedSource,
    pub payload: Value,
}

fn preset_payload_or_idle(preset: &str, max_brightness: u8) -> Value {
    build_preset_wled_payload(preset, max_brightness)
        .or_else(|_| build_preset_wled_payload("idle", max_brightness))
        .unwrap_or_else(|_| build_mic_muted_wled_payload(false, max_brightness))
}

/// Hàm thuần chọn màu LED WLED theo bảng ưu tiên bất biến của `N98`.
///
/// Thứ tự: `mic_muted` > `camera_alert` > `error_active` > `manual` (khi `now < expires_at`)
/// > mất kết nối PC (`idle`) > `brain_preset`.
pub fn select_led_target(state: &LedDesiredState, now: Instant, max_brightness: u8) -> LedTarget {
    if state.mic_muted {
        return LedTarget {
            source: LedSource::Muted,
            payload: build_mic_muted_wled_payload(true, max_brightness),
        };
    }
    if state.camera_alert {
        return LedTarget {
            source: LedSource::CameraAlert,
            payload: preset_payload_or_idle("alert", max_brightness),
        };
    }
    if state.error_active {
        return LedTarget {
            source: LedSource::Error,
            payload: preset_payload_or_idle("alert", max_brightness),
        };
    }
    if let Some(ref manual) = state.manual
        && now < manual.expires_at
    {
        return LedTarget {
            source: LedSource::Manual { seq: manual.seq },
            payload: manual.payload.clone(),
        };
    }
    if !state.upstream_connected {
        return LedTarget {
            source: LedSource::DisconnectedIdle,
            payload: preset_payload_or_idle("idle", max_brightness),
        };
    }
    LedTarget {
        source: LedSource::Brain(state.brain_preset),
        payload: preset_payload_or_idle(state.brain_preset, max_brightness),
    }
}

enum LedCommand {
    SetMuted(bool),
    SetUpstreamConnected(bool),
    SetBrainPreset(&'static str),
    SetErrorActive(bool),
    SetManual {
        payload: Value,
        ttl: Duration,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    AcquireCameraAlert {
        reply: oneshot::Sender<Result<(), String>>,
    },
    ReleaseCameraAlert {
        reply: Option<oneshot::Sender<Result<(), String>>>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InFlightTag {
    Background,
    Manual(u64),
    CameraAcquire,
    CameraRelease,
}

struct InFlightOutcome {
    tag: InFlightTag,
    sent_payload: Value,
    result: Result<Value, WledPostError>,
}

struct PendingManual {
    seq: u64,
    reply: oneshot::Sender<Result<Value, String>>,
    needs_attempt: bool,
}

struct PendingCameraAcquire {
    reply: oneshot::Sender<Result<(), String>>,
    needs_attempt: bool,
}

struct PendingCameraRelease {
    reply: oneshot::Sender<Result<(), String>>,
    needs_attempt: bool,
}

/// Handle không chặn gửi trạng thái mong muốn tới tác vụ LED WLED duy nhất.
#[derive(Debug, Clone)]
pub struct LedControllerHandle {
    tx: mpsc::UnboundedSender<LedCommand>,
    degraded: Arc<AtomicBool>,
    max_brightness: u8,
}

impl LedControllerHandle {
    /// Trần độ sáng ABL đã kẹp của `WledClient` đi kèm.
    pub fn max_brightness(&self) -> u8 {
        self.max_brightness
    }

    /// Trả `true` khi tác vụ LED đã gặp lỗi cố định và tạm dừng thử lại cho tới khi có thay đổi mới.
    pub fn is_degraded(&self) -> bool {
        self.degraded.load(Ordering::Relaxed)
    }

    /// Báo trạng thái tắt/bật mic (không chặn).
    pub fn set_muted(&self, muted: bool) {
        let _ = self.tx.send(LedCommand::SetMuted(muted));
    }

    /// Báo trạng thái kết nối phiên với PC (không chặn).
    pub fn set_upstream_connected(&self, connected: bool) {
        let _ = self.tx.send(LedCommand::SetUpstreamConnected(connected));
    }

    /// Báo trạng thái não mới nhất từ khung `STATE` (không chặn).
    pub fn set_brain_preset(&self, preset: &'static str) {
        let _ = self.tx.send(LedCommand::SetBrainPreset(preset));
    }

    /// Báo lỗi đang hiệu lực từ khung `ERROR` (không chặn; vẫn ghi nhận khi đang mute).
    pub fn set_error_active(&self, active: bool) {
        let _ = self.tx.send(LedCommand::SetErrorActive(active));
    }

    /// Đặt màu thủ công cho `cup_set_led` với thời hạn mặc định, chỉ trả `Ok` sau khi POST thành công.
    pub async fn set_manual(&self, payload: Value) -> Result<Value, String> {
        self.set_manual_with_ttl(payload, DEFAULT_MANUAL_LED_TTL)
            .await
    }

    /// Đặt màu thủ công kèm thời hạn tuỳ biến.
    pub async fn set_manual_with_ttl(
        &self,
        payload: Value,
        ttl: Duration,
    ) -> Result<Value, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(LedCommand::SetManual {
                payload,
                ttl,
                reply: reply_tx,
            })
            .map_err(|_| "tác vụ điều phối đèn WLED đã dừng".to_string())?;
        reply_rx
            .await
            .map_err(|_| "tác vụ điều phối đèn WLED đã đóng khi chờ phản hồi".to_string())?
    }

    /// Bật đèn cảnh báo camera trước khi chụp ảnh; lỗi hoặc đang mute thì không được chụp.
    pub async fn acquire_camera_alert(&self) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(LedCommand::AcquireCameraAlert { reply: reply_tx })
            .map_err(|_| "tác vụ điều phối đèn WLED đã dừng".to_string())?;
        reply_rx
            .await
            .map_err(|_| "tác vụ điều phối đèn WLED đã đóng khi bật đèn báo camera".to_string())?
    }

    /// Tạo guard RAII tự động gửi `ReleaseCameraAlert` không chặn khi bị `Drop` mà chưa `disarm`.
    #[must_use = "giữ guard tới khi chụp xong hoặc gọi disarm"]
    pub fn camera_alert_guard(&self) -> CameraAlertGuard {
        CameraAlertGuard {
            handle: Some(self.clone()),
        }
    }

    /// Trả quyền cảnh báo camera không chặn (dùng trong `Drop` của [`CameraAlertGuard`]).
    pub fn release_camera_alert_nowait(&self) {
        let _ = self.tx.send(LedCommand::ReleaseCameraAlert { reply: None });
    }

    /// Trả quyền cảnh báo camera để tính lại màu LED theo trạng thái ưu tiên hiện hành.
    pub async fn release_camera_alert(&self) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(LedCommand::ReleaseCameraAlert {
                reply: Some(reply_tx),
            })
            .map_err(|_| "tác vụ điều phối đèn WLED đã dừng".to_string())?;
        reply_rx
            .await
            .map_err(|_| "tác vụ điều phối đèn WLED đã đóng khi trả đèn báo camera".to_string())?
    }
}

/// RAII guard đảm bảo trả quyền đèn cảnh báo camera không chặn khi tác vụ chụp ảnh
/// bị huỷ giữa chừng (kể cả khi đang chờ `acquire_camera_alert`).
pub struct CameraAlertGuard {
    handle: Option<LedControllerHandle>,
}

impl CameraAlertGuard {
    /// Gỡ chốt bảo vệ sau khi `acquire_camera_alert` trả lỗi hoặc `release_camera_alert` đã xong.
    pub fn disarm(&mut self) {
        self.handle = None;
    }
}

impl Drop for CameraAlertGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.release_camera_alert_nowait();
        }
    }
}

/// Khởi chạy tác vụ điều phối đèn WLED duy nhất của cầu nối.
pub fn spawn_led_controller(
    wled: WledClient,
    initial_mic_muted: bool,
    shutdown_rx: watch::Receiver<bool>,
) -> (LedControllerHandle, JoinHandle<()>) {
    let max_brightness = wled.max_brightness();
    let degraded = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::unbounded_channel();
    let handle = LedControllerHandle {
        tx,
        degraded: Arc::clone(&degraded),
        max_brightness,
    };
    let task = tokio::spawn(run_led_actor(
        wled,
        initial_mic_muted,
        degraded,
        rx,
        shutdown_rx,
    ));
    (handle, task)
}

fn fail_pending_manual(pending_manual: &mut Option<PendingManual>, msg: impl Into<String>) {
    if let Some(waiter) = pending_manual.take() {
        let _ = waiter.reply.send(Err(msg.into()));
    }
}

fn manual_mask_reason(desired: &LedDesiredState) -> Option<&'static str> {
    if desired.mic_muted {
        Some("không thể đặt màu LED thủ công khi mic đang tắt (mute ưu tiên cao nhất)")
    } else if desired.camera_alert {
        Some("không thể đặt màu LED thủ công khi đèn cảnh báo camera đang bật")
    } else if desired.error_active {
        Some("không thể đặt màu LED thủ công khi đang có cảnh báo lỗi hiệu lực")
    } else {
        None
    }
}

async fn run_led_actor(
    wled: WledClient,
    initial_mic_muted: bool,
    degraded_flag: Arc<AtomicBool>,
    mut rx: mpsc::UnboundedReceiver<LedCommand>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let max_brightness = wled.max_brightness();
    let desired = LedDesiredState::new(initial_mic_muted);
    // Khi khởi động ở trạng thái chưa tắt mic, giả định dải đèn đang ở `idle` để không bắn HTTP thừa
    // trước khi có thay đổi trạng thái hay lệnh `cup_set_led` (giữ hành vi ban đầu của `t3`).
    // Nếu khởi động trong trạng thái tắt mic (`N90`), buộc POST `muted` ngay lập tức.
    let applied_payload: Option<Value> = if initial_mic_muted {
        None
    } else {
        Some(preset_payload_or_idle("idle", max_brightness))
    };

    let degraded = false;
    let degraded_for_payload: Option<Value> = None;
    let retry_at: Option<Instant> = None;
    let retry_backoff = INITIAL_WLED_RETRY_BACKOFF;
    let next_manual_seq: u64 = 1;

    let pending_manual: Option<PendingManual> = None;
    let pending_cam_acquire: Option<PendingCameraAcquire> = None;
    let pending_cam_release: Option<PendingCameraRelease> = None;
    let in_flight: Option<JoinHandle<InFlightOutcome>> = None;

    let mut ctx = ActorState {
        wled,
        max_brightness,
        degraded_flag,
        desired,
        applied_payload,
        degraded,
        degraded_for_payload,
        retry_at,
        retry_backoff,
        next_manual_seq,
        pending_manual,
        pending_cam_acquire,
        pending_cam_release,
        in_flight,
    };

    ctx.maybe_dispatch(Instant::now());

    let mut shutdown_open = true;
    loop {
        let retry_deadline = if ctx.in_flight.is_none() {
            ctx.retry_at
        } else {
            None
        };
        let expiry_deadline = ctx.desired.manual.as_ref().map(|m| m.expires_at);
        let retry_sleep = async {
            if let Some(at) = retry_deadline {
                tokio::time::sleep_until(tokio::time::Instant::from_std(at)).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        let expiry_sleep = async {
            if let Some(at) = expiry_deadline {
                tokio::time::sleep_until(tokio::time::Instant::from_std(at)).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        let inflight_fut = async {
            match ctx.in_flight.as_mut() {
                Some(handle) => handle.await,
                None => std::future::pending().await,
            }
        };

        tokio::select! {
            changed = shutdown_rx.changed(), if shutdown_open => {
                match changed {
                    Ok(()) => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    Err(_) => {
                        shutdown_open = false;
                    }
                }
            }
            maybe_cmd = rx.recv() => {
                let Some(cmd) = maybe_cmd else {
                    break;
                };
                ctx.handle_command(cmd, Instant::now());
                ctx.maybe_dispatch(Instant::now());
            }
            join_res = inflight_fut => {
                ctx.in_flight = None;
                match join_res {
                    Ok(outcome) => ctx.handle_post_outcome(outcome, Instant::now()),
                    Err(join_err) => {
                        warn!(error = %join_err, "tác vụ POST WLED bị huỷ bất thường");
                        ctx.applied_payload = None;
                        ctx.schedule_retry(Instant::now());
                    }
                }
                ctx.maybe_dispatch(Instant::now());
            }
            _ = retry_sleep => {
                ctx.retry_at = None;
                ctx.maybe_dispatch(Instant::now());
            }
            _ = expiry_sleep => {
                let now = Instant::now();
                if let Some(ref manual) = ctx.desired.manual
                    && now >= manual.expires_at
                {
                    debug!(seq = manual.seq, "hết hạn ghi đè màu LED thủ công; tính lại theo trạng thái não");
                    fail_pending_manual(
                        &mut ctx.pending_manual,
                        "lệnh đặt LED thủ công đã hết hạn trước khi được áp dụng",
                    );
                    ctx.desired.manual = None;
                    ctx.reset_degraded_and_retry();
                }
                ctx.maybe_dispatch(now);
            }
        }
    }

    if let Some(handle) = ctx.in_flight.take() {
        handle.abort();
    }
    fail_pending_manual(&mut ctx.pending_manual, "tác vụ điều phối đèn WLED đã dừng");
    if let Some(waiter) = ctx.pending_cam_acquire.take() {
        let _ = waiter
            .reply
            .send(Err("tác vụ điều phối đèn WLED đã dừng".to_string()));
    }
    if let Some(waiter) = ctx.pending_cam_release.take() {
        let _ = waiter
            .reply
            .send(Err("tác vụ điều phối đèn WLED đã dừng".to_string()));
    }
}

struct ActorState {
    wled: WledClient,
    max_brightness: u8,
    degraded_flag: Arc<AtomicBool>,
    desired: LedDesiredState,
    applied_payload: Option<Value>,
    degraded: bool,
    degraded_for_payload: Option<Value>,
    retry_at: Option<Instant>,
    retry_backoff: Duration,
    next_manual_seq: u64,
    pending_manual: Option<PendingManual>,
    pending_cam_acquire: Option<PendingCameraAcquire>,
    pending_cam_release: Option<PendingCameraRelease>,
    in_flight: Option<JoinHandle<InFlightOutcome>>,
}

impl ActorState {
    fn reset_degraded_and_retry(&mut self) {
        self.degraded = false;
        self.degraded_for_payload = None;
        self.degraded_flag.store(false, Ordering::Relaxed);
        self.retry_at = None;
        self.retry_backoff = INITIAL_WLED_RETRY_BACKOFF;
    }

    fn schedule_retry(&mut self, now: Instant) {
        self.retry_at = Some(now + self.retry_backoff);
        self.retry_backoff = self
            .retry_backoff
            .saturating_mul(2)
            .min(MAX_WLED_RETRY_BACKOFF);
    }

    fn mark_degraded(&mut self, payload: Value) {
        self.degraded = true;
        self.degraded_for_payload = Some(payload);
        self.degraded_flag.store(true, Ordering::Relaxed);
        self.retry_at = None;
    }

    fn handle_command(&mut self, cmd: LedCommand, now: Instant) {
        let prev_payload = select_led_target(&self.desired, now, self.max_brightness).payload;
        match cmd {
            LedCommand::SetMuted(muted) => {
                self.desired.mic_muted = muted;
                if muted {
                    self.desired.manual = None;
                    fail_pending_manual(
                        &mut self.pending_manual,
                        "lệnh đặt LED bị che bởi trạng thái tắt mic (mute ưu tiên cao nhất)",
                    );
                    if let Some(waiter) = self.pending_cam_acquire.take() {
                        self.desired.camera_alert = false;
                        let _ = waiter.reply.send(Err(
                            "không bật được đèn báo camera WLED khi mic đang tắt (mute ưu tiên cao nhất)"
                                .to_string(),
                        ));
                    }
                }
            }
            LedCommand::SetUpstreamConnected(connected) => {
                self.desired.upstream_connected = connected;
                self.desired.brain_preset = "idle";
                if !connected {
                    self.desired.error_active = false;
                    self.desired.camera_alert = false;
                    if let Some(acq) = self.pending_cam_acquire.take() {
                        let _ = acq.reply.send(Err(
                            "yêu cầu bật đèn báo camera bị huỷ do mất kết nối với LIVA".to_string(),
                        ));
                    }
                    self.desired.manual = None;
                    fail_pending_manual(
                        &mut self.pending_manual,
                        "lệnh đặt LED bị huỷ do mất kết nối với LIVA",
                    );
                }
            }
            LedCommand::SetBrainPreset(preset) => {
                self.desired.brain_preset = preset;
                self.desired.error_active = false;
            }
            LedCommand::SetErrorActive(active) => {
                self.desired.error_active = active;
                if active {
                    self.desired.manual = None;
                    fail_pending_manual(
                        &mut self.pending_manual,
                        "lệnh đặt LED bị che bởi cảnh báo lỗi đang hiệu lực",
                    );
                }
            }
            LedCommand::SetManual {
                payload,
                ttl,
                reply,
            } => {
                if let Some(reason) = manual_mask_reason(&self.desired) {
                    let _ = reply.send(Err(reason.to_string()));
                    return;
                }
                if ttl.is_zero() {
                    let _ = reply.send(Err("thời hạn đặt màu LED thủ công phải > 0".to_string()));
                    return;
                }
                fail_pending_manual(
                    &mut self.pending_manual,
                    "lệnh đặt LED bị thay thế bởi yêu cầu mới hơn",
                );
                let seq = self.next_manual_seq;
                self.next_manual_seq = self.next_manual_seq.wrapping_add(1).max(1);
                self.desired.manual = Some(ManualLedOverride {
                    seq,
                    payload,
                    expires_at: now + ttl,
                });
                self.pending_manual = Some(PendingManual {
                    seq,
                    reply,
                    needs_attempt: true,
                });
                self.reset_degraded_and_retry();
                return;
            }
            LedCommand::AcquireCameraAlert { reply } => {
                if self.desired.mic_muted {
                    let _ = reply.send(Err(
                        "không bật được đèn báo camera WLED khi mic đang tắt (mute ưu tiên cao nhất)"
                            .to_string(),
                    ));
                    return;
                }
                if let Some(old) = self.pending_cam_acquire.take() {
                    let _ = old.reply.send(Err(
                        "yêu cầu bật đèn báo camera bị thay thế bởi lượt mới".to_string(),
                    ));
                }
                self.desired.manual = None;
                fail_pending_manual(
                    &mut self.pending_manual,
                    "lệnh đặt LED bị che bởi đèn cảnh báo camera",
                );
                self.desired.camera_alert = true;
                self.pending_cam_acquire = Some(PendingCameraAcquire {
                    reply,
                    needs_attempt: true,
                });
                self.reset_degraded_and_retry();
                return;
            }
            LedCommand::ReleaseCameraAlert { reply } => {
                self.desired.camera_alert = false;
                if let Some(acq) = self.pending_cam_acquire.take() {
                    let _ = acq
                        .reply
                        .send(Err("yêu cầu bật đèn báo camera đã bị huỷ".to_string()));
                }
                let next = select_led_target(&self.desired, now, self.max_brightness);
                if self.in_flight.is_none() && self.applied_payload.as_ref() == Some(&next.payload)
                {
                    if let Some(reply) = reply {
                        let _ = reply.send(Ok(()));
                    }
                } else {
                    if let Some(reply) = reply {
                        if let Some(old) = self.pending_cam_release.take() {
                            let _ = old.reply.send(Ok(()));
                        }
                        self.pending_cam_release = Some(PendingCameraRelease {
                            reply,
                            needs_attempt: true,
                        });
                    }
                    self.reset_degraded_and_retry();
                }
                return;
            }
        }

        let next_payload = select_led_target(&self.desired, now, self.max_brightness).payload;
        if next_payload != prev_payload
            || self
                .degraded_for_payload
                .as_ref()
                .is_some_and(|p| p != &next_payload)
        {
            self.reset_degraded_and_retry();
        }
    }

    fn handle_post_outcome(&mut self, outcome: InFlightOutcome, now: Instant) {
        match outcome.result {
            Ok(wled_resp) => {
                self.applied_payload = Some(outcome.sent_payload);
                self.reset_degraded_and_retry();
                match outcome.tag {
                    InFlightTag::Manual(seq) => {
                        if let Some(ref waiter) = self.pending_manual
                            && waiter.seq == seq
                        {
                            let waiter = self.pending_manual.take().unwrap();
                            let _ = waiter.reply.send(Ok(wled_resp));
                        }
                    }
                    InFlightTag::CameraAcquire => {
                        if let Some(waiter) = self.pending_cam_acquire.take() {
                            let _ = waiter.reply.send(Ok(()));
                        }
                    }
                    InFlightTag::CameraRelease => {
                        if let Some(waiter) = self.pending_cam_release.take() {
                            let _ = waiter.reply.send(Ok(()));
                        }
                    }
                    InFlightTag::Background => {}
                }
            }
            Err(err) if err.kind == WledErrorKind::Retryable => {
                // Thiết bị ở trạng thái chưa rõ -> xoá `applied_payload` và lên lịch thử lại nền.
                self.applied_payload = None;
                self.schedule_retry(now);
                let err_msg = err.to_string();
                warn!(
                    status_code = ?err.status_code,
                    error = %err_msg,
                    backoff_ms = self.retry_backoff.as_millis() as u64,
                    "POST WLED gặp lỗi tạm thời; sẽ tự gửi lại trạng thái mới nhất"
                );
                match outcome.tag {
                    InFlightTag::CameraAcquire => {
                        self.desired.camera_alert = false;
                        if let Some(waiter) = self.pending_cam_acquire.take() {
                            let _ = waiter.reply.send(Err(err_msg));
                        }
                    }
                    InFlightTag::CameraRelease => {
                        if let Some(waiter) = self.pending_cam_release.take() {
                            let _ = waiter.reply.send(Err(err_msg));
                        }
                    }
                    InFlightTag::Manual(seq) => {
                        if let Some(ref mut waiter) = self.pending_manual
                            && waiter.seq == seq
                        {
                            waiter.needs_attempt = true;
                        }
                    }
                    InFlightTag::Background => {}
                }
            }
            Err(err) => {
                self.applied_payload = None;
                let err_msg = err.to_string();
                warn!(
                    status_code = ?err.status_code,
                    error = %err_msg,
                    "POST WLED gặp lỗi cố định; dừng thử lại và đánh dấu suy giảm"
                );
                if select_led_target(&self.desired, now, self.max_brightness).payload
                    == outcome.sent_payload
                {
                    self.mark_degraded(outcome.sent_payload);
                }
                match outcome.tag {
                    InFlightTag::CameraAcquire => {
                        self.desired.camera_alert = false;
                        if let Some(waiter) = self.pending_cam_acquire.take() {
                            let _ = waiter.reply.send(Err(err_msg));
                        }
                    }
                    InFlightTag::CameraRelease => {
                        if let Some(waiter) = self.pending_cam_release.take() {
                            let _ = waiter.reply.send(Err(err_msg));
                        }
                    }
                    InFlightTag::Manual(seq) => {
                        if self.desired.manual.as_ref().is_some_and(|m| m.seq == seq) {
                            self.desired.manual = None;
                        }
                        if let Some(ref waiter) = self.pending_manual
                            && waiter.seq == seq
                        {
                            let waiter = self.pending_manual.take().unwrap();
                            let _ = waiter.reply.send(Err(err_msg));
                        }
                    }
                    InFlightTag::Background => {}
                }
            }
        }
    }

    fn maybe_dispatch(&mut self, now: Instant) {
        if self.in_flight.is_some() {
            return;
        }
        // Làm sạch nếu ghi đè thủ công đã hết hạn.
        if let Some(ref manual) = self.desired.manual
            && now >= manual.expires_at
        {
            fail_pending_manual(
                &mut self.pending_manual,
                "lệnh đặt LED thủ công đã hết hạn trước khi được áp dụng",
            );
            self.desired.manual = None;
        }

        let target = select_led_target(&self.desired, now, self.max_brightness);
        let force_cam_acquire = self
            .pending_cam_acquire
            .as_ref()
            .is_some_and(|w| w.needs_attempt)
            && target.source == LedSource::CameraAlert;
        let force_manual = self
            .pending_manual
            .as_ref()
            .is_some_and(|w| w.needs_attempt && target.source == LedSource::Manual { seq: w.seq });
        let force_cam_release = self
            .pending_cam_release
            .as_ref()
            .is_some_and(|w| w.needs_attempt);

        if force_cam_release
            && !force_cam_acquire
            && !force_manual
            && self.applied_payload.as_ref() == Some(&target.payload)
        {
            if let Some(waiter) = self.pending_cam_release.take() {
                let _ = waiter.reply.send(Ok(()));
            }
            return;
        }

        let forced = force_cam_acquire || force_manual || force_cam_release;
        if !forced {
            if self.degraded {
                return;
            }
            if let Some(at) = self.retry_at
                && now < at
            {
                return;
            }
            if self.applied_payload.as_ref() == Some(&target.payload) {
                return;
            }
        } else if let Some(at) = self.retry_at
            && now < at
        {
            return;
        }

        let tag = if force_cam_acquire {
            if let Some(ref mut w) = self.pending_cam_acquire {
                w.needs_attempt = false;
            }
            InFlightTag::CameraAcquire
        } else if force_manual {
            let seq = match target.source {
                LedSource::Manual { seq } => seq,
                _ => unreachable!(),
            };
            if let Some(ref mut w) = self.pending_manual {
                w.needs_attempt = false;
            }
            InFlightTag::Manual(seq)
        } else if force_cam_release {
            if let Some(ref mut w) = self.pending_cam_release {
                w.needs_attempt = false;
            }
            InFlightTag::CameraRelease
        } else {
            InFlightTag::Background
        };

        let client = self.wled.clone();
        let sent_payload = target.payload;
        let post_payload = sent_payload.clone();
        info!(source = ?target.source, "đang gửi trạng thái LED WLED qua tác vụ duy nhất");
        self.in_flight = Some(tokio::spawn(async move {
            let result = client.post_state(&post_payload).await;
            InFlightOutcome {
                tag,
                sent_payload,
                result,
            }
        }));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn priority_table_matches_n98() {
        let now = Instant::now();
        let manual_payload = json!({ "on": true, "bri": 20, "seg": [{ "col": [[1, 2, 3]] }] });
        let max_bri = 128;

        // 1. Mute thắng tất cả (camera, error, manual, brain).
        let mut s = LedDesiredState {
            mic_muted: true,
            camera_alert: true,
            error_active: true,
            manual: Some(ManualLedOverride {
                seq: 1,
                payload: manual_payload.clone(),
                expires_at: now + Duration::from_secs(60),
            }),
            upstream_connected: true,
            brain_preset: "speaking",
        };
        let t = select_led_target(&s, now, max_bri);
        assert_eq!(t.source, LedSource::Muted);
        assert_eq!(t.payload, build_mic_muted_wled_payload(true, max_bri));

        // 2. Bỏ mute -> camera_alert thắng error, manual, brain.
        s.mic_muted = false;
        let t = select_led_target(&s, now, max_bri);
        assert_eq!(t.source, LedSource::CameraAlert);
        assert_eq!(
            t.payload,
            build_preset_wled_payload("alert", max_bri).unwrap()
        );

        // 3. Bỏ camera -> error_active thắng manual, brain.
        s.camera_alert = false;
        let t = select_led_target(&s, now, max_bri);
        assert_eq!(t.source, LedSource::Error);
        assert_eq!(
            t.payload,
            build_preset_wled_payload("alert", max_bri).unwrap()
        );

        // 4. Bỏ error -> manual còn hạn thắng brain.
        s.error_active = false;
        let t = select_led_target(&s, now, max_bri);
        assert_eq!(t.source, LedSource::Manual { seq: 1 });
        assert_eq!(t.payload, manual_payload);

        // 5. Manual hết hạn + đang nối PC -> brain_preset.
        let later = now + Duration::from_secs(61);
        let t = select_led_target(&s, later, max_bri);
        assert_eq!(t.source, LedSource::Brain("speaking"));
        assert_eq!(
            t.payload,
            build_preset_wled_payload("speaking", max_bri).unwrap()
        );

        // 6. Manual hết hạn + mất PC -> idle dù brain_preset còn "speaking".
        s.upstream_connected = false;
        let t = select_led_target(&s, later, max_bri);
        assert_eq!(t.source, LedSource::DisconnectedIdle);
        assert_eq!(
            t.payload,
            build_preset_wled_payload("idle", max_bri).unwrap()
        );

        // 7. Mất PC nhưng lỗi đang hiệu lực -> error vẫn thắng idle.
        s.error_active = true;
        let t = select_led_target(&s, later, max_bri);
        assert_eq!(t.source, LedSource::Error);

        // 8. Mất PC nhưng mute -> mute vẫn thắng tất cả.
        s.mic_muted = true;
        let t = select_led_target(&s, later, max_bri);
        assert_eq!(t.source, LedSource::Muted);
    }
}
