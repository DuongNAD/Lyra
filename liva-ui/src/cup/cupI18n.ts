import { computed } from 'vue';
import { a11yEnUS, a11yViVN, previewLang } from '../composables/a11yLabels';

/**
 * Lean, zero-dependency i18n module for standalone Cup web UI (`cup.html`).
 *
 * Intentionally avoids importing `useGateway` or `platform` (`@tauri-apps/*`)
 * so `dist/cup.html` stays strictly isolated per K17 (`cupBundleSplit.test.ts`)
 * while sharing `previewLang` with desktop/tests via `a11yLabels.ts`.
 *
 * Notes:
 * - `?lang=` query and `<html lang>` are boot-time fallbacks; runtime switching
 *   is reactive through `previewLang` (`setPreviewLanguage`).
 * - Debug-only `?fps=1` HUD (`cupFpsMonitor.ts`, `cupFpsWindow.ts`) is
 *   intentionally kept outside user-facing i18n scope.
 */
export const cupEnUS = {
  // Status bar & pairing (cupConnectionState.ts)
  cup_paired: 'Paired',
  cup_unpaired: 'Unpaired',
  cup_conn_connecting: 'Connecting…',
  cup_conn_reconnecting: 'Reconnecting…',
  cup_conn_lost: 'Lost connection to LIVA',
  cup_conn_pairing: 'Pairing…',
  cup_conn_connected: 'Connected to LIVA',
  cup_reconnect_attempt: 'Attempt #{attempt}',
  // Listening indicator & device info defaults (cupInfoPanel.ts)
  cup_listening_label: 'Listening',
  cup_listening_mic_waiting: 'Mic open · waiting for LIVA',
  cup_listening_mic_open: 'Mic open',
  cup_listening_brain: 'Lyra is listening',
  cup_info_no_server_ip: 'No server IP yet',
  cup_info_unknown_host: 'Unknown',
  // Camera privacy notice defaults (cupMcpDelegate.ts)
  cup_camera_notice_preparing: 'Preparing to take photo as requested…',
  cup_camera_notice_capturing: 'Taking photo as requested…',
  // CupInfoOverlay (K80 PR B / N62)
  cup_info_eyebrow: 'LYRA IN A CUP',
  cup_info_title: 'Device Information',
  cup_info_server_ip: 'LIVA Server IP',
  cup_info_cup_address: 'Cup Address',
  cup_info_pairing: 'Pairing',
  cup_info_connection: 'Connection',
  cup_info_fingerprint: 'Server Fingerprint',
  cup_info_version: 'Version',
  cup_info_hint: 'Swipe down from the top edge, tap the top bar 3 times, or press I / F1 to toggle · Esc to close',
  // CupApp banners, overlays & controls (K80 PR B / N62)
  cup_mic_muted_label: 'Mic muted',
  cup_mic_muted_hw: 'Locked by hardware button on base',
  cup_mic_muted_ui: 'Hold or tap to unmute',
  cup_speaking_label: 'Speaking',
  cup_speaking_detail: 'Lyra is replying',
  cup_thinking_label: 'Thinking',
  cup_thinking_detail: 'Lyra is preparing a reply',
  cup_subtitle_region_label: 'Live subtitles',
  cup_mic_muted_ui_pi: 'Muted · press base button or Space to unmute',
  cup_presence_dim_hint_pi: 'Away · move closer or speak to wake',
  cup_timer_alarm: '⏰ Alarm',
  cup_timer_fired: '⏰ Time is up',
  cup_timer_countdown: '⏳ Countdown',
  cup_sleep_text: 'Lyra is resting — waiting to reconnect to LIVA',
  cup_presence_dim_hint: 'Away · tap screen or move closer to wake',
  cup_talk_muted: 'Mic muted',
  cup_talk_talking: 'Speaking…',
  cup_talk_idle: 'Tap to talk',
  cup_talk_hint_hw_muted: 'Locked by base button · press base button to unlock',
  cup_talk_hint_muted: 'Tap to talk · Hold to unmute (Space)',
  cup_talk_hint_talking: 'Tap to stop · Hold to mute (Space)',
  cup_talk_hint_idle: 'Tap to talk · Hold to mute (Space)',
  cup_presence_off: 'Presence: off',
  cup_presence_present: 'Present',
  cup_presence_away: 'Away',
  cup_presence_watching: 'Observing…',
  cup_stage_backdrop_label: 'Lyra Cup ambient stage',
  // K251 touchless QR pairing + hidden USB keyboard fallback form
  cup_pair_arm_banner: 'Wake word heard · Clap twice to turn on QR pairing camera ({seconds}s)',
  cup_pair_camera_banner: 'Camera ON to scan pairing QR (auto-off in {seconds}s)',
  cup_pair_camera_subhint: 'Hold the LIVA Dashboard QR code in front of the camera',
  cup_pair_camera_invalid_qr: 'QR code is not a valid LIVA pairing code — keep holding steady',
  cup_pair_camera_timeout: 'QR pairing camera timed out and turned off',
  cup_pair_camera_no_device: 'No camera detected — plug in a USB keyboard to enter LIVA IP and 6-digit PIN',
  cup_pair_camera_error: 'Could not open pairing camera — press F2 with a USB keyboard for fallback',
  cup_pair_submitting: 'Pairing with LIVA…',
  cup_pair_failed: 'Pairing failed — create a new code on LIVA Dashboard and try again',
  cup_pair_form_dialog_aria: 'USB keyboard pairing form',
  cup_pair_form_close_aria: 'Close pairing form',
  cup_pair_form_eyebrow: 'USB KEYBOARD FALLBACK',
  cup_pair_form_title: 'Pair with LIVA',
  cup_pair_form_host_label: 'LIVA PC IP / Host',
  cup_pair_form_port_label: 'Port',
  cup_pair_form_code_label: '6-digit PIN (hidden)',
  cup_pair_form_cancel: 'Cancel',
  cup_pair_form_submit: 'Pair now',
  cup_pair_form_submitting: 'Pairing…',
  cup_pair_form_hint: 'Tab to switch fields · Enter to submit · Esc to close · PIN is never logged or saved',
  cup_pair_err_missing_host: 'Enter the LIVA PC IP address or hostname.',
  cup_pair_err_invalid_host: 'Invalid LIVA IP address or hostname.',
  cup_pair_err_invalid_port: 'Port must be an integer between 1 and 65535.',
  cup_pair_err_invalid_code: 'PIN must be exactly 6 digits (XXXXXX or XXX-XXX).',
  ...a11yEnUS,
} as const;

export const cupViVN: Record<keyof typeof cupEnUS, string> = {
  // Status bar & pairing (cupConnectionState.ts)
  cup_paired: 'Đã ghép đôi',
  cup_unpaired: 'Chưa ghép đôi',
  cup_conn_connecting: 'Đang nối…',
  cup_conn_reconnecting: 'Đang nối lại…',
  cup_conn_lost: 'Mất kết nối LIVA',
  cup_conn_pairing: 'Đang ghép đôi…',
  cup_conn_connected: 'Đã nối LIVA',
  cup_reconnect_attempt: 'Lần thử #{attempt}',
  // Listening indicator & device info defaults (cupInfoPanel.ts)
  cup_listening_label: 'Đang nghe',
  cup_listening_mic_waiting: 'Mic đang mở · chờ nối LIVA',
  cup_listening_mic_open: 'Mic đang mở',
  cup_listening_brain: 'Lyra đang lắng nghe',
  cup_info_no_server_ip: 'Chưa có IP máy chủ',
  cup_info_unknown_host: 'Không xác định',
  // Camera privacy notice defaults (cupMcpDelegate.ts)
  cup_camera_notice_preparing: 'Đang chuẩn bị chụp ảnh theo yêu cầu…',
  cup_camera_notice_capturing: 'Đang chụp ảnh theo yêu cầu…',
  // CupInfoOverlay (K80 PR B / N62)
  cup_info_eyebrow: 'LYRA IN A CUP',
  cup_info_title: 'Thông tin thiết bị',
  cup_info_server_ip: 'IP máy chủ LIVA',
  cup_info_cup_address: 'Địa chỉ Cốc',
  cup_info_pairing: 'Ghép đôi',
  cup_info_connection: 'Kết nối',
  cup_info_fingerprint: 'Vân tay máy chủ',
  cup_info_version: 'Phiên bản',
  cup_info_hint: 'Vuốt xuống từ mép trên, chạm 3 lần thanh trên hoặc nhấn phím I / F1 để bật tắt · Esc để đóng',
  // CupApp banners, overlays & controls (K80 PR B / N62)
  cup_mic_muted_label: 'Mic đang tắt',
  cup_mic_muted_hw: 'Đã khoá bằng nút trên đế',
  cup_mic_muted_ui: 'Nhấn giữ hoặc bấm để mở lại',
  cup_speaking_label: 'Đang nói',
  cup_speaking_detail: 'Lyra đang trả lời',
  cup_thinking_label: 'Đang suy nghĩ',
  cup_thinking_detail: 'Lyra đang chuẩn bị câu trả lời',
  cup_subtitle_region_label: 'Phụ đề trực tiếp',
  cup_mic_muted_ui_pi: 'Đã tắt mic · nhấn nút trên đế hoặc phím Space để mở',
  cup_presence_dim_hint_pi: 'Vắng người · tiến lại gần hoặc nói để sáng lại',
  cup_timer_alarm: '⏰ Báo thức',
  cup_timer_fired: '⏰ Hết giờ',
  cup_timer_countdown: '⏳ Đếm ngược',
  cup_sleep_text: 'Lyra đang nghỉ — chờ nối lại với LIVA',
  cup_presence_dim_hint: 'Vắng người · chạm màn hình hoặc tiến lại gần để sáng lại',
  cup_talk_muted: 'Mic đang tắt',
  cup_talk_talking: 'Đang nói…',
  cup_talk_idle: 'Bấm để nói',
  cup_talk_hint_hw_muted: 'Đã khoá bằng nút trên đế · bấm nút đế để mở',
  cup_talk_hint_muted: 'Bấm nói · Giữ mở mic (Space)',
  cup_talk_hint_talking: 'Bấm dừng · Giữ tắt mic (Space)',
  cup_talk_hint_idle: 'Bấm nói · Giữ tắt mic (Space)',
  cup_presence_off: 'Hiện diện: tắt',
  cup_presence_present: 'Có người',
  cup_presence_away: 'Vắng mặt',
  cup_presence_watching: 'Đang quan sát…',
  cup_stage_backdrop_label: 'Sân khấu nền Cốc Lyra',
  // K251 ghép đôi không chạm QR + form bàn phím USB ẩn mặc định
  cup_pair_arm_banner: 'Đã nghe từ đánh thức · Vỗ tay 2 cái để bật camera quét mã QR ({seconds}s)',
  cup_pair_camera_banner: 'Camera đang bật để quét mã QR ghép đôi (tự tắt sau {seconds} giây)',
  cup_pair_camera_subhint: 'Đưa mã QR trên LIVA Dashboard vào trước ống kính Cốc',
  cup_pair_camera_invalid_qr: 'Mã QR không đúng định dạng ghép đôi LIVA — giữ yên mã hợp lệ',
  cup_pair_camera_timeout: 'Đã hết thời gian quét QR — camera đã tự tắt',
  cup_pair_camera_no_device: 'Không thấy camera trên Cốc — cắm bàn phím USB để nhập IP và mã PIN 6 số',
  cup_pair_camera_error: 'Không mở được camera quét QR — nhấn F2 trên bàn phím USB để nhập dự phòng',
  cup_pair_submitting: 'Đang ghép đôi với LIVA…',
  cup_pair_failed: 'Ghép đôi thất bại — hãy tạo mã mới trên LIVA Dashboard rồi thử lại',
  cup_pair_form_dialog_aria: 'Biểu mẫu ghép đôi bằng bàn phím USB',
  cup_pair_form_close_aria: 'Đóng biểu mẫu ghép đôi',
  cup_pair_form_eyebrow: 'DỰ PHÒNG BÀN PHÍM USB',
  cup_pair_form_title: 'Ghép đôi với LIVA',
  cup_pair_form_host_label: 'IP / tên máy tính LIVA',
  cup_pair_form_port_label: 'Cổng',
  cup_pair_form_code_label: 'Mã PIN 6 số (ẩn)',
  cup_pair_form_cancel: 'Huỷ',
  cup_pair_form_submit: 'Ghép đôi',
  cup_pair_form_submitting: 'Đang ghép…',
  cup_pair_form_hint: 'Tab chuyển ô · Enter để gửi · Esc để đóng · Không lưu hay ghi log mã PIN',
  cup_pair_err_missing_host: 'Hãy nhập địa chỉ IP hoặc tên máy tính chạy LIVA.',
  cup_pair_err_invalid_host: 'Địa chỉ IP hoặc tên máy chủ LIVA không hợp lệ.',
  cup_pair_err_invalid_port: 'Cổng phải là số nguyên từ 1 đến 65535.',
  cup_pair_err_invalid_code: 'Mã PIN phải gồm đúng 6 chữ số (XXXXXX hoặc XXX-XXX).',
  ...a11yViVN,
};

export type CupI18nKey = keyof typeof cupEnUS;

const cupDictionaries: Record<string, Record<string, string>> = {
  'en-US': cupEnUS,
  'vi-VN': cupViVN,
};

function normalizeCupLang(raw: string | null | undefined): 'en-US' | 'vi-VN' | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('en')) return 'en-US';
  if (trimmed.startsWith('vi')) return 'vi-VN';
  return null;
}

export function resolveCupLanguage(): 'en-US' | 'vi-VN' {
  const fromPreview = normalizeCupLang(previewLang.value);
  if (fromPreview) return fromPreview;

  if (typeof window !== 'undefined' && window.location?.search) {
    const queryLang = normalizeCupLang(new URLSearchParams(window.location.search).get('lang'));
    if (queryLang) return queryLang;
  }

  if (typeof document !== 'undefined') {
    const docLang = normalizeCupLang(document.documentElement?.lang);
    if (docLang) return docLang;
  }

  return 'vi-VN';
}

export function translateCup(
  key: CupI18nKey | string,
  params?: Record<string, string | number>,
  langOverride?: 'en-US' | 'vi-VN',
): string {
  const lang = langOverride ?? resolveCupLanguage();
  const dict = cupDictionaries[lang] || cupDictionaries['vi-VN'];
  let text = dict[key] || key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v));
    }
  }
  return text;
}

export function useI18n() {
  const setPreviewLanguage = (lang: string | null) => {
    previewLang.value = lang;
  };

  const currentLang = computed<'en-US' | 'vi-VN'>(() => resolveCupLanguage());

  const t = (key: CupI18nKey | string, params?: Record<string, string | number>): string =>
    translateCup(key, params, currentLang.value);

  return { t, currentLang, setPreviewLanguage };
}
