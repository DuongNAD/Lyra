//! turn_taking.rs — hằng số ngân sách trễ và cấu hình ngưỡng cổng hết lượt.
//!
//! Trước đây file này có `ActiveTurnGate` (đọc `LIVA_TURN_SPECULATIVE_MS`, đo giờ
//! suy luận). Không có lời gọi lúc chạy nào nên đã gỡ (R5-5). Đường chạy thật nằm
//! ở `VoiceCoordinator::ingest_mic_chunk` và `VoiceSessionAudio::evaluate_turn`:
//! - Ở 6 khung im lặng (192 ms, `LIVA_VAD_PROBE_FRAMES`) hỏi Smart Turn.
//! - `p > immediate_cutoff_threshold()` (mặc định `0.92`, cấu hình được qua
//!   `LIVA_TURN_CUTOFF_THRESHOLD` trong khoảng mở `(0.50, 1.0)`): `ImmediateCutoff`,
//!   chốt lượt ngay.
//! - `0.50 <= p <= cutoff` hoặc `p < 0.50`: chỉ ghi log và phát sự kiện
//!   `voice:turn_arbitration`; lượt vẫn kết thúc khi VAD đếm đủ 14 khung im lặng
//!   (448 ms, `LIVA_VAD_END_FRAMES`).
//! - R5-3 (cờ `LIVA_TURN_EXTEND_ENABLED`, tắt mặc định): nếu `p < 0.50` ở lần hỏi
//!   gần nhất thì khi VAD báo hết lượt, `TurnAudioBuffer` giữ lượt thêm tối đa
//!   `turn_extend_max_ms()` (`LIVA_TURN_EXTEND_MAX_MS`); nói tiếp thì gộp, hết hạn thì chốt như cũ.
//! - Bản STT tạm cho prefill trước lấy ở 4 khung im lặng (128 ms,
//!   `LIVA_VAD_SPECULATIVE_FRAMES`), xem `TurnAudioAction::SpeculativePrefill`.
//!
//! Chưa có số đo chuẩn (benchmark) cho thời gian suy luận ONNX; thời gian suy
//! luận được đo lúc chạy (`inference_duration_ms` trong `VoiceCoordinator`) và
//! dùng để ghi cờ `sla_met`.

pub use liva_core_types::DEFAULT_IMMEDIATE_CUTOFF_THRESHOLD;

/// Tên biến môi trường cấu hình ngưỡng `ImmediateCutoff` của Smart Turn (K175-2 / K177).
pub const TURN_CUTOFF_THRESHOLD_ENV: &str = "LIVA_TURN_CUTOFF_THRESHOLD";

/// Hạn chót (ms) của cổng hết lượt: im lặng tại khung probe cộng thời gian suy
/// luận. Chỉ dùng để ghi cờ `sla_met`, không điều khiển hành vi.
pub const SLA_DEADLINE_MS: f64 = 225.0;

/// Tên biến môi trường đặt thời gian chờ thêm khi người nói ngập ngừng.
pub const TURN_EXTEND_MAX_MS_ENV: &str = "LIVA_TURN_EXTEND_MAX_MS";

/// Thời gian chờ thêm mặc định (ms) sau khi VAD báo hết tiếng nói mà lần hỏi Smart
/// Turn gần nhất trả "chưa xong" (R5-3). Tính từ lúc VAD báo hết lượt (tức sau 14
/// khung im lặng), không tính 448 ms đó.
pub const DEFAULT_TURN_EXTEND_MS: u64 = 800;

/// Sàn và trần của `LIVA_TURN_EXTEND_MAX_MS`. Trần 3000 ms lấy theo hai hệ tham
/// chiếu (Pipecat `stop_secs`, LiveKit `max_delay`), xem
/// `docs/04-ke-hoach/08-nghien-cuu-luot-noi-tieng-viet.md` mục 2.2 và 6.
pub const TURN_EXTEND_MIN_MS: u64 = 200;
pub const TURN_EXTEND_MAX_MS: u64 = 3000;

/// Phân tích `LIVA_TURN_EXTEND_MAX_MS`: rỗng hoặc không phải số nguyên thì về mặc
/// định, ngoài khoảng thì kẹp vào `[TURN_EXTEND_MIN_MS, TURN_EXTEND_MAX_MS]`.
pub fn parse_turn_extend_max_ms(raw: Option<&str>) -> u64 {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_TURN_EXTEND_MS;
    };
    match trimmed.parse::<u64>() {
        Ok(value) => value.clamp(TURN_EXTEND_MIN_MS, TURN_EXTEND_MAX_MS),
        Err(_) => {
            tracing::warn!(
                env = TURN_EXTEND_MAX_MS_ENV,
                raw = trimmed,
                fallback = DEFAULT_TURN_EXTEND_MS,
                "Thời gian chờ ngập ngừng không hợp lệ (cần số nguyên ms); dùng mặc định"
            );
            DEFAULT_TURN_EXTEND_MS
        }
    }
}

/// Thời gian chờ thêm (ms) khi người nói ngập ngừng, đọc từ môi trường.
pub fn turn_extend_max_ms() -> u64 {
    let raw = std::env::var(TURN_EXTEND_MAX_MS_ENV).ok();
    parse_turn_extend_max_ms(raw.as_deref())
}

/// Cờ `LIVA_TURN_EXTEND_ENABLED` (R5-3), MẶC ĐỊNH TẮT. Lý do: theo nguồn tham
/// chiếu, một phần câu tiếng Việt đã xong bị mô hình coi là "chưa xong" và sẽ chờ
/// tới trần thay vì 448 ms; chưa đo trên giọng thật nên chưa bật sẵn.
pub fn turn_extend_enabled() -> bool {
    crate::env_flag("LIVA_TURN_EXTEND_ENABLED", false)
}

/// Phân tích chuỗi cấu hình `LIVA_TURN_CUTOFF_THRESHOLD`.
///
/// - `None` hoặc rỗng/khoảng trắng: trả mặc định `0.92` (không ghi cảnh báo).
/// - Giá trị số hữu hạn trong khoảng mở `(0.50, 1.0)`: trả đúng giá trị đó.
/// - Mọi giá trị ngoài `(0.50, 1.0)`, `NaN`, `±Inf` hoặc không parse được:
///   ghi `WARN` và quay về mặc định `0.92` (fail-safe).
pub fn parse_immediate_cutoff_threshold(raw: Option<&str>) -> f32 {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_IMMEDIATE_CUTOFF_THRESHOLD;
    };
    match trimmed.parse::<f32>() {
        Ok(value) if liva_core_types::is_valid_cutoff_threshold(value) => value,
        _ => {
            tracing::warn!(
                env = TURN_CUTOFF_THRESHOLD_ENV,
                raw = trimmed,
                fallback = DEFAULT_IMMEDIATE_CUTOFF_THRESHOLD,
                "Ngưỡng LIVA_TURN_CUTOFF_THRESHOLD không hợp lệ (cần số hữu hạn trong (0.50, 1.0)); quay về mặc định 0.92"
            );
            DEFAULT_IMMEDIATE_CUTOFF_THRESHOLD
        }
    }
}

/// Đọc ngưỡng `ImmediateCutoff` của Smart Turn từ biến môi trường
/// `LIVA_TURN_CUTOFF_THRESHOLD`.
///
/// Mặc định giữ `0.92` cho tới khi có phép đo giọng hội thoại thật (P4).
pub fn immediate_cutoff_threshold() -> f32 {
    let raw = std::env::var(TURN_CUTOFF_THRESHOLD_ENV).ok();
    parse_immediate_cutoff_threshold(raw.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sla_deadline_leaves_headroom_over_default_probe() {
        // 6 khung * 32 ms = 192 ms mốc probe mặc định.
        let probe_ms = 6.0 * 32.0;
        assert_eq!(SLA_DEADLINE_MS - probe_ms, 33.0);
    }

    #[test]
    fn thoi_gian_cho_ngap_ngung_co_mac_dinh_va_bi_kep() {
        for rong in [
            None,
            Some(""),
            Some("  "),
            Some("abc"),
            Some("-5"),
            Some("0.8"),
        ] {
            assert_eq!(parse_turn_extend_max_ms(rong), DEFAULT_TURN_EXTEND_MS);
        }
        assert_eq!(parse_turn_extend_max_ms(Some(" 600 ")), 600);
        assert_eq!(parse_turn_extend_max_ms(Some("0")), TURN_EXTEND_MIN_MS);
        assert_eq!(parse_turn_extend_max_ms(Some("99999")), TURN_EXTEND_MAX_MS);
    }

    #[test]
    fn default_cutoff_threshold_stays_at_0_92() {
        assert_eq!(parse_immediate_cutoff_threshold(None), 0.92);
        assert_eq!(parse_immediate_cutoff_threshold(Some("")), 0.92);
        assert_eq!(parse_immediate_cutoff_threshold(Some("   ")), 0.92);
    }

    #[test]
    fn valid_cutoff_thresholds_are_accepted() {
        assert_eq!(parse_immediate_cutoff_threshold(Some("0.85")), 0.85);
        assert_eq!(parse_immediate_cutoff_threshold(Some(" 0.80 ")), 0.80);
        assert_eq!(parse_immediate_cutoff_threshold(Some("0.5001")), 0.5001);
        assert_eq!(parse_immediate_cutoff_threshold(Some("0.99")), 0.99);
    }

    #[test]
    fn invalid_or_out_of_range_cutoff_thresholds_fallback_to_0_92() {
        for bad in [
            "NaN",
            "nan",
            "inf",
            "-inf",
            "Infinity",
            "0.50",
            "0.30",
            "0.0",
            "-0.2",
            "1.00",
            "1.50",
            "not-a-number",
        ] {
            assert_eq!(
                parse_immediate_cutoff_threshold(Some(bad)),
                DEFAULT_IMMEDIATE_CUTOFF_THRESHOLD,
                "giá trị không hợp lệ `{bad}` phải quay về mặc định 0.92"
            );
        }
    }
}
