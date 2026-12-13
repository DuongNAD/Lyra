//! Consolidated Integration Test Harness for crates/liva-cua.
//! Respects sequential execution: cargo test -j 2 -p liva-cua -- --test-threads 2.

use std::time::{Duration, Instant};

mod mock_pid;
pub use mock_pid::{safe_mock_pid, safe_mock_pid_avoiding};

/// Chờ có điều kiện cho tới khi `predicate` trả `true` hoặc hết `timeout`.
/// Dùng `yield_now()` thay vì `sleep` cố định để kiểm tra tất định khi luồng nền
/// chỉ nắm tạm tài nguyên trong thời gian rất ngắn (ví dụ cửa sổ `Weak::upgrade`).
pub fn wait_until(timeout: Duration, mut predicate: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if predicate() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::yield_now();
    }
}

#[test]
fn test_k149_safe_mock_pid_tranh_trung_pid_tien_trinh_va_kernel() {
    let self_pid = std::process::id();
    for seed in 0..2_000_u32 {
        let p = safe_mock_pid(seed);
        assert_ne!(p, 0);
        assert_ne!(p, 4);
        assert_ne!(p, self_pid);
    }

    // Kiểm tra trực tiếp trường hợp đụng đúng candidate của seed 800
    let direct_hit = 0x4000_0000_u32.wrapping_add(800_u32 * 2);
    let avoided = safe_mock_pid_avoiding(800, direct_hit);
    assert_ne!(avoided, direct_hit);
    assert_ne!(avoided, safe_mock_pid_avoiding(801, direct_hit));

    // Kiểm tra wrap-around vào kernel PID 0 và 4
    let wrap_to_zero = 0x6000_0000_u32;
    assert_ne!(safe_mock_pid_avoiding(wrap_to_zero, 1), 0);
    assert_ne!(safe_mock_pid_avoiding(wrap_to_zero, 1), 1);
    let wrap_to_four = 0x6000_0002_u32;
    assert_ne!(safe_mock_pid_avoiding(wrap_to_four, 5), 4);
    assert_ne!(safe_mock_pid_avoiding(wrap_to_four, 5), 5);
}

/// Cấu hình dùng riêng cho test: allowlist mặc định của bản phát hành chỉ có tên tiến
/// trình thật, còn các test dùng mock cần thêm những tên giả (`test.exe`, `app.exe`…).
pub fn test_config() -> liva_cua::types::CuaConfig {
    let mut config = liva_cua::types::CuaConfig::default();
    for name in [
        "test.exe",
        "test2.exe",
        "app.exe",
        "app2.exe",
        "bank.exe",
        "low.exe",
        "med.exe",
        "high.exe",
        "sys.exe",
        "storm.exe",
    ] {
        config.process_allowlist.push(name.to_string());
    }
    config
}

#[path = "suites/coordinate_math.rs"]
pub mod coordinate_math;

#[path = "suites/state_guards.rs"]
pub mod state_guards;

#[path = "suites/scroll_recovery.rs"]
pub mod scroll_recovery;

#[path = "suites/emergency_halt.rs"]
pub mod emergency_halt;

#[path = "suites/security_policy.rs"]
pub mod security_policy;

#[path = "suites/uipi_tests.rs"]
pub mod uipi_tests;

#[path = "suites/live_win32.rs"]
pub mod live_win32;

#[path = "suites/challenge_1_coordinate_guards.rs"]
pub mod challenge_1_coordinate_guards;

#[path = "suites/challenger2_adversarial.rs"]
pub mod challenger2_adversarial;

#[path = "suites/audit_tests.rs"]
pub mod audit_tests;

#[path = "suites/cua_m2_challenger2_tests.rs"]
pub mod cua_m2_challenger2_tests;

#[path = "suites/cua_m2_challenger_1.rs"]
pub mod cua_m2_challenger_1;

#[path = "suites/system1_router_tests.rs"]
pub mod system1_router_tests;

#[path = "suites/cua_m3_challenger2_tests.rs"]
pub mod cua_m3_challenger2_tests;

#[path = "suites/cua_m3_challenger_1.rs"]
pub mod cua_m3_challenger_1;

#[path = "suites/cua_m4_challenger2_tests.rs"]
pub mod cua_m4_challenger2_tests;

#[path = "suites/cua_lock_poison_stress.rs"]
pub mod cua_lock_poison_stress;

#[path = "suites/dispatch_actions.rs"]
pub mod dispatch_actions;

#[path = "suites/cua_m3_pointer_safety_challenge.rs"]
pub mod cua_m3_pointer_safety_challenge;

#[path = "suites/cua_m3_challenger_empirical.rs"]
pub mod cua_m3_challenger_empirical;

#[path = "perception_tests.rs"]
pub mod perception_tests;

#[path = "suites/cua_m1_perception_adversarial.rs"]
pub mod cua_m1_perception_adversarial;

#[path = "execution_profile_tests.rs"]
pub mod execution_profile_tests;

#[path = "suites/cua_m2_execution_adversarial.rs"]
pub mod cua_m2_execution_adversarial;

#[path = "adb_driver_tests.rs"]
pub mod adb_driver_tests;
