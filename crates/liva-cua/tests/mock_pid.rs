/// Tạo PID giả tất định cho cửa sổ mock, bảo đảm không bao giờ trùng với
/// kernel PID (`0`, `4`) hay `std::process::id()` của tiến trình test hiện tại.
///
/// Tránh lỗi chập chờn trên Windows (K19 / K149) khi `SecurityGovernor` tự động
/// từ chối mọi cửa sổ có `pid == std::process::id()`.
#[allow(dead_code)]
pub fn safe_mock_pid(seed: u32) -> u32 {
    safe_mock_pid_avoiding(seed, std::process::id())
}

/// Biến thể thuần túy nhận `current_pid` tường minh để unit-test có thể xác minh
/// trực tiếp hành vi tránh trùng PID mà không phụ thuộc PID ngẫu nhiên của OS.
///
/// Dùng bước nhảy `2 * seed` từ mốc chẵn `0x4000_0000` để nếu rơi đúng `current_pid`
/// và cộng thêm 1 (thành số lẻ) thì vẫn không trùng với `seed + 1` kế tiếp.
#[allow(dead_code)]
pub fn safe_mock_pid_avoiding(seed: u32, current_pid: u32) -> u32 {
    const BASE: u32 = 0x4000_0000;
    let mut pid = BASE.wrapping_add(seed.wrapping_mul(2));
    while pid == 0 || pid == 4 || pid == current_pid {
        pid = pid.wrapping_add(1);
    }
    pid
}
