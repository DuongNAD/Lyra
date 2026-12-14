#![forbid(unsafe_code)]
//! Kiểm tra đối chiếu bảng màu trạng thái nguồn duy nhất `packages/liva-common/status-colors.json`
//! với `crates/liva-cup-bridge/src/wled.rs` (Thẻ K223 — BANG-MAU-TRANG-THAI).

use std::path::PathBuf;

use liva_body_link::BrainState;
use liva_cup_bridge::{
    DEFAULT_WLED_MAX_BRIGHTNESS, SCREEN_ACTIVE_LED_BRIGHTNESS_MAX,
    SCREEN_ACTIVE_LED_BRIGHTNESS_MIN, WLED_ALLOWED_PRESETS, brain_state_to_wled_preset,
    build_preset_wled_payload, status_color_palette, status_color_spec,
};
use serde_json::{Value, json};

#[test]
fn k223_rust_palette_matches_shared_json_and_enforces_screen_active_brightness_10_to_30() {
    let json_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/liva-common/status-colors.json");
    let raw_text = std::fs::read_to_string(&json_path)
        .unwrap_or_else(|e| panic!("không đọc được {}: {e}", json_path.display()));
    let raw_json: Value = serde_json::from_str(&raw_text).expect("JSON hợp lệ");

    let palette = status_color_palette();
    assert_eq!(palette.version, 1);
    assert_eq!(
        palette.screen_active_led_brightness_range.min,
        SCREEN_ACTIVE_LED_BRIGHTNESS_MIN
    );
    assert_eq!(
        palette.screen_active_led_brightness_range.max,
        SCREEN_ACTIVE_LED_BRIGHTNESS_MAX
    );
    assert_eq!(SCREEN_ACTIVE_LED_BRIGHTNESS_MIN, 10);
    assert_eq!(SCREEN_ACTIVE_LED_BRIGHTNESS_MAX, 30);
    assert_eq!(palette.wled_max_brightness_abl, DEFAULT_WLED_MAX_BRIGHTNESS);

    // Mọi preset trong WLED_ALLOWED_PRESETS khớp 1-1 với presetOrder của JSON nguồn duy nhất.
    let preset_order: Vec<&str> = palette.preset_order.iter().map(String::as_str).collect();
    assert_eq!(preset_order, WLED_ALLOWED_PRESETS);

    // Khẳng định giá trị cụ thể cho từng trạng thái (giữ nguyên bộ màu RGB hiện tại + bri 10..=30).
    let expected_active: &[(&str, [u8; 3], &str, u8, u8)] = &[
        ("idle", [110, 180, 255], "#6EB4FF", 14, 2),
        ("listening", [40, 220, 180], "#28DCB4", 24, 0),
        ("thinking", [160, 110, 255], "#A06EFF", 20, 11),
        ("speaking", [60, 200, 255], "#3CC8FF", 26, 2),
        ("sleep", [60, 75, 130], "#3C4B82", 10, 0),
        ("alert", [255, 70, 20], "#FF4614", 30, 0),
        ("muted", [220, 20, 40], "#DC1428", 22, 0),
    ];

    for &(name, exp_rgb, exp_hex, exp_bri, exp_fx) in expected_active {
        let spec = status_color_spec(name)
            .unwrap_or_else(|| panic!("thiếu preset '{name}' trong status_color_palette"));
        assert!(spec.on, "preset '{name}' phải có on = true");
        assert_eq!(spec.rgb, Some(exp_rgb), "RGB của '{name}' lệch nguồn chung");
        assert_eq!(
            spec.hex.as_deref(),
            Some(exp_hex),
            "HEX của '{name}' lệch nguồn chung"
        );
        let computed_hex = format!("#{:02X}{:02X}{:02X}", exp_rgb[0], exp_rgb[1], exp_rgb[2]);
        assert_eq!(computed_hex, exp_hex, "HEX và RGB không khớp cho '{name}'");
        assert_eq!(spec.led_brightness, exp_bri);
        assert!(
            (SCREEN_ACTIVE_LED_BRIGHTNESS_MIN..=SCREEN_ACTIVE_LED_BRIGHTNESS_MAX)
                .contains(&spec.led_brightness),
            "độ sáng LED của '{name}' ({}) phải nằm trong 10..=30 trên 255 khi màn hiển thị",
            spec.led_brightness
        );
        assert_eq!(spec.wled_fx, Some(exp_fx));

        // Đối chiếu trực tiếp với JSON thô trên đĩa và payload WLED thực tế
        let json_state = &raw_json["states"][name];
        assert_eq!(json_state["rgb"], json!(exp_rgb));
        assert_eq!(json_state["hex"], json!(exp_hex));
        assert_eq!(json_state["ledBrightness"], json!(exp_bri));
        assert_eq!(json_state["wledFx"], json!(exp_fx));

        let payload = build_preset_wled_payload(name, DEFAULT_WLED_MAX_BRIGHTNESS)
            .unwrap_or_else(|e| panic!("build_preset_wled_payload('{name}') lỗi: {e}"));
        assert_eq!(payload["on"], json!(true));
        assert_eq!(payload["bri"], json!(exp_bri));
        assert_eq!(payload["seg"][0]["col"], json!([exp_rgb]));
        assert_eq!(payload["seg"][0]["fx"], json!(exp_fx));
    }

    // Kiểm trạng thái `off`
    let off = status_color_spec("off").expect("thiếu preset off");
    assert!(!off.on);
    assert_eq!(off.rgb, None);
    assert_eq!(off.hex, None);
    assert_eq!(off.led_brightness, 0);
    let off_payload = build_preset_wled_payload("off", DEFAULT_WLED_MAX_BRIGHTNESS).unwrap();
    assert_eq!(off_payload["on"], json!(false));
    assert_eq!(off_payload["bri"], json!(0));
    assert!(off_payload.get("seg").is_none());

    // Kiểm alias giữa UI và Rust
    for (alias, canonical) in [
        ("listen", "listening"),
        ("think", "thinking"),
        ("speak", "speaking"),
        ("error", "alert"),
        ("interrupted", "idle"),
    ] {
        assert_eq!(
            status_color_spec(alias),
            status_color_spec(canonical),
            "alias '{alias}' phải trỏ về đúng preset '{canonical}'"
        );
    }

    // Kiểm ánh xạ BrainState -> WLED preset
    assert_eq!(brain_state_to_wled_preset(BrainState::Idle), "idle");
    assert_eq!(brain_state_to_wled_preset(BrainState::Interrupted), "idle");
    assert_eq!(
        brain_state_to_wled_preset(BrainState::Listening),
        "listening"
    );
    assert_eq!(brain_state_to_wled_preset(BrainState::Thinking), "thinking");
    assert_eq!(brain_state_to_wled_preset(BrainState::Speaking), "speaking");
}
