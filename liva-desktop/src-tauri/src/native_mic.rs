//! Micro thu thẳng từ lõi cho cửa sổ widget trên macOS.
//!
//! WebView mở micro trên macOS sẽ hạ âm lượng các app khác hoặc giữ loa khiến Siri không
//! nghe được (chi tiết ở `liva_native_core::webrtc::mic_capture`). Hệ khác vẫn dùng
//! `getUserMedia`: lệnh trả lỗi `unsupported` và giao diện tự quay về đường cũ.

use liva_native_core::webrtc::mic_capture::{MicCapture, MicError};
use liva_native_core::webrtc::voice_coordinator::VoiceCoordinator;
use serde::Serialize;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::VoiceCoordinatorState;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NativeMicError {
    /// `unsupported` | `permission` | `no-device` | `failure`.
    pub kind: &'static str,
    pub message: String,
}

impl NativeMicError {
    fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl From<MicError> for NativeMicError {
    fn from(error: MicError) -> Self {
        let kind = match error {
            MicError::NoDevice(_) => "no-device",
            // Lõi không mở được thì vẫn còn đường WebView, dù làm nhỏ tiếng app khác.
            MicError::Failed(_) => "unsupported",
        };
        Self::new(kind, error.to_string())
    }
}

struct ActiveMic {
    /// Số do giao diện đặt, để lệnh dừng đến muộn không tắt nhầm lần mở sau.
    session: u32,
    capture: MicCapture,
    /// Phiên thoại mà lần mở này đã bật AEC3; `None` nếu AEC3 vốn đang bật.
    aec_owner: Option<Arc<VoiceCoordinator>>,
}

impl ActiveMic {
    fn close(self) {
        drop(self.capture);
        if let Some(coordinator) = self.aec_owner {
            coordinator.disable_aec();
        }
    }
}

static ACTIVE_MIC: Mutex<Option<ActiveMic>> = Mutex::new(None);
/// Mỗi lúc chỉ một lần mở; lần cũ đến lượt sau lần mới thì tự bỏ.
static OPENING: Mutex<()> = Mutex::new(());
static LATEST_SESSION: AtomicU32 = AtomicU32::new(0);
/// Tăng mỗi khi trang đang nhận âm biến mất, để lần mở còn dang dở của trang đó tự đóng.
static PAGE: AtomicU32 = AtomicU32::new(0);

fn take_active(session: Option<u32>) -> Option<ActiveMic> {
    let mut guard = ACTIVE_MIC.lock().unwrap_or_else(|e| e.into_inner());
    match (guard.as_ref(), session) {
        (Some(active), Some(session)) if active.session != session => None,
        _ => guard.take(),
    }
}

/// Đóng micro đang mở, nếu có. Chờ luồng thu dừng hẳn nên không gọi trên luồng giao diện.
pub fn stop_native_mic() {
    if let Some(active) = take_active(None) {
        active.close();
    }
}

/// Trang trong cửa sổ `label` nạp lại, bị treo hoặc cửa sổ bị huỷ: không còn ai gửi lệnh dừng,
/// nên vỏ tự đóng micro.
pub fn on_page_gone(label: &str) {
    if label != "widget" {
        return;
    }
    PAGE.fetch_add(1, Ordering::SeqCst);
    // Lấy ra ngay tại đây để không đóng nhầm micro mà trang mới sắp mở.
    if let Some(active) = take_active(None) {
        tauri::async_runtime::spawn_blocking(move || active.close());
    }
}

/// Hai bản của khung nối liền nhau: nửa đầu là âm thô, nửa sau đã khử ồn.
fn encode_frame(raw: &[f32], clean: &[f32]) -> Vec<u8> {
    raw.iter()
        .chain(clean)
        .flat_map(|sample| sample.to_le_bytes())
        .collect()
}

/// Người dùng tắt AEC3 bằng biến môi trường thì phải giữ khử vọng của WebView,
/// nếu không Lyra sẽ nghe chính giọng mình.
fn native_mic_allowed(software_aec_allowed: bool) -> bool {
    cfg!(target_os = "macos") && software_aec_allowed
}

#[tauri::command]
pub async fn voice_mic_start(
    window: tauri::Window,
    session: u32,
    device_name: Option<String>,
    on_frame: Channel<InvokeResponseBody>,
    coordinator_state: tauri::State<'_, VoiceCoordinatorState>,
) -> Result<String, NativeMicError> {
    if window.label() != "widget" {
        return Err(NativeMicError::new(
            "failure",
            "Chỉ cửa sổ widget được mở micro",
        ));
    }
    if !native_mic_allowed(liva_native_core::env_flag("LIVA_AEC_ENABLED", true)) {
        return Err(NativeMicError::new(
            "unsupported",
            "Máy này dùng micro của WebView",
        ));
    }
    if liva_native_core::cup::is_cup_route_active() {
        return Err(NativeMicError::new(
            "failure",
            "Cốc đang giữ tuyến thoại nên không mở micro của máy",
        ));
    }
    let page = PAGE.load(Ordering::SeqCst);
    let coordinator = coordinator_state
        .0
        .lock()
        .await
        .clone()
        .ok_or_else(|| NativeMicError::new("unsupported", "VoiceCoordinator chưa sẵn sàng"))?;
    LATEST_SESSION.fetch_max(session, Ordering::SeqCst);
    ensure_permission().await?;

    tauri::async_runtime::spawn_blocking(move || {
        let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
        if LATEST_SESSION.load(Ordering::SeqCst) != session {
            return Err(NativeMicError::new("failure", "Đã có lần mở micro mới hơn"));
        }
        stop_native_mic();
        let capture = MicCapture::start(
            device_name,
            Box::new(move |raw, clean| {
                // Cửa sổ đã đóng thì lệnh dừng sẽ tới sau; khung thừa bỏ đi.
                let _ = on_frame.send(InvokeResponseBody::Raw(encode_frame(raw, clean)));
            }),
        )
        .inspect_err(|error| tracing::warn!("Lõi không mở được micro: {error}"))?;
        let name = capture.device_name().to_string();
        let aec_owner = coordinator.enable_aec().then_some(coordinator);
        *ACTIVE_MIC.lock().unwrap_or_else(|e| e.into_inner()) = Some(ActiveMic {
            session,
            capture,
            aec_owner,
        });
        if PAGE.load(Ordering::SeqCst) != page {
            stop_native_mic();
            return Err(NativeMicError::new("failure", "Trang mở micro không còn"));
        }
        // Cốc có thể đã chiếm tuyến trong lúc micro đang mở.
        if liva_native_core::cup::is_cup_route_active() {
            stop_native_mic();
            return Err(NativeMicError::new(
                "failure",
                "Cốc đang giữ tuyến thoại nên không mở micro của máy",
            ));
        }
        tracing::info!(device = %name, "Đã mở micro trực tiếp từ lõi");
        Ok(name)
    })
    .await
    .map_err(|e| NativeMicError::new("failure", format!("Mở micro bị ngắt: {e}")))?
}

#[tauri::command]
pub async fn voice_mic_stop(window: tauri::Window, session: u32) -> Result<(), String> {
    if window.label() != "widget" {
        return Err("Chỉ cửa sổ widget được đóng micro".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(active) = take_active(Some(session)) {
            active.close();
        }
    })
    .await
    .map_err(|e| format!("Đóng micro bị ngắt: {e}"))
}

#[cfg(not(target_os = "macos"))]
async fn ensure_permission() -> Result<(), NativeMicError> {
    Ok(())
}

/// Thiếu quyền thì Core Audio trả về im lặng chứ không báo lỗi, nên phải hỏi trước.
#[cfg(target_os = "macos")]
async fn ensure_permission() -> Result<(), NativeMicError> {
    let denied = || {
        NativeMicError::new(
            "permission",
            "Micro chưa được cấp quyền. Mở Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Micrô để bật cho Lyra.",
        )
    };
    match macos::microphone_access() {
        macos::Access::Granted => Ok(()),
        macos::Access::Denied => Err(denied()),
        // Hỏi quyền khi app thiếu lời giải thích thì macOS tắt hẳn app.
        macos::Access::NotAsked if !macos::has_usage_description() => Err(NativeMicError::new(
            "unsupported",
            "Bản dựng thiếu NSMicrophoneUsageDescription",
        )),
        macos::Access::NotAsked => {
            let (tx, rx) = tokio::sync::oneshot::channel();
            macos::request_microphone(tx);
            if rx.await.unwrap_or(false) {
                Ok(())
            } else {
                Err(denied())
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
    use objc2_foundation::{ns_string, NSBundle};
    use std::sync::Mutex;

    pub enum Access {
        Granted,
        Denied,
        NotAsked,
    }

    pub fn microphone_access() -> Access {
        // SAFETY: hằng số do AVFoundation cung cấp, sống suốt tiến trình; hàm chỉ đọc trạng thái.
        let status = unsafe {
            AVMediaTypeAudio.map(|audio| AVCaptureDevice::authorizationStatusForMediaType(audio))
        };
        match status {
            Some(AVAuthorizationStatus::Authorized) => Access::Granted,
            Some(AVAuthorizationStatus::NotDetermined) => Access::NotAsked,
            _ => Access::Denied,
        }
    }

    pub fn has_usage_description() -> bool {
        NSBundle::mainBundle()
            .objectForInfoDictionaryKey(ns_string!("NSMicrophoneUsageDescription"))
            .is_some()
    }

    pub fn request_microphone(answer: tokio::sync::oneshot::Sender<bool>) {
        let answer = Mutex::new(Some(answer));
        let handler = RcBlock::new(move |granted: Bool| {
            if let Some(answer) = answer.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = answer.send(granted.as_bool());
            }
        });
        // SAFETY: AVFoundation giữ bản sao của block tới khi gọi xong; block chỉ dùng dữ liệu
        // gửi được giữa các luồng.
        unsafe {
            if let Some(audio) = AVMediaTypeAudio {
                AVCaptureDevice::requestAccessForMediaType_completionHandler(audio, &handler);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn khung_ghi_am_tho_truoc_am_da_khu_on_sau() {
        let bytes = encode_frame(&[1.0, -0.5], &[0.25, 0.0]);
        let samples: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect();
        assert_eq!(samples, [1.0, -0.5, 0.25, 0.0]);
    }

    #[test]
    fn tat_aec_bang_bien_moi_truong_thi_giu_micro_webview() {
        assert!(!native_mic_allowed(false));
        assert_eq!(native_mic_allowed(true), cfg!(target_os = "macos"));
    }

    #[test]
    fn chi_trang_widget_bien_mat_moi_huy_lan_mo_dang_do() {
        let before = PAGE.load(Ordering::SeqCst);
        on_page_gone("dashboard");
        assert_eq!(PAGE.load(Ordering::SeqCst), before);
        on_page_gone("widget");
        assert_eq!(PAGE.load(Ordering::SeqCst), before + 1);
    }

    /// Các đường này cần cửa sổ và micro thật để chạy, nên chỉ giữ cho chúng không bị gỡ nhầm.
    #[test]
    fn vo_dong_micro_o_moi_duong_mat_trang_va_khi_coc_chiem_tuyen() {
        let shell = include_str!("lib.rs");
        assert_eq!(shell.matches("native_mic::on_page_gone(").count(), 3);
        assert!(shell.contains("spawn_blocking(native_mic::stop_native_mic)"));
        let mic = include_str!("native_mic.rs");
        let prod = mic.split("mod tests").next().unwrap();
        assert!(prod.contains("coordinator.enable_aec()"));
    }

    #[test]
    fn khong_co_micro_dang_mo_thi_dung_khong_lam_gi() {
        assert!(take_active(Some(7)).is_none());
        stop_native_mic();
    }
}
