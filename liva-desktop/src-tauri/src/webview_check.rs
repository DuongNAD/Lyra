//! Báo rõ khi Windows không có WebView2 dùng được. Không kiểm trước thì Lyra vẫn chạy nền mà cửa sổ
//! chỉ trắng hoặc không hiện, người dùng không biết vì sao.

const TITLE: &str = "Lyra — không mở được cửa sổ";

/// `None` khi WebView2 dùng được.
fn problem(version: Result<String, impl std::fmt::Display>) -> Option<String> {
    let error = version.err()?;
    Some(format!(
        "Lyra cần Microsoft Edge WebView2 để hiện cửa sổ, nhưng WebView2 trên máy này đang thiếu \
         hoặc hỏng.\n\n\
         Cách sửa:\n\
         1. Mở Cài đặt > Ứng dụng > Ứng dụng đã cài đặt.\n\
         2. Tìm \"Microsoft Edge WebView2 Runtime\", chọn Sửa đổi rồi Sửa chữa. Máy cần có mạng.\n\
         3. Không thấy mục đó thì chạy lại bộ cài Lyra, trong đó có sẵn WebView2.\n\
         4. Mở lại Lyra.\n\n\
         Dữ liệu của bạn không bị ảnh hưởng.\n\n\
         Chi tiết: {error}"
    ))
}

/// Gọi trước khi mở dữ liệu và tạo cửa sổ. Hàm hỏi phiên bản lỗi cả khi chưa cài lẫn khi bản ghi
/// trong registry trỏ tới thư mục không còn.
pub fn exit_if_unusable() {
    if !cfg!(windows) {
        return;
    }
    if let Some(message) = problem(tauri::webview_version()) {
        tracing::error!("{message}");
        liva_native_core::keystore::show_message_box(TITLE, &message);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::problem;

    #[test]
    fn chi_bao_khi_webview2_khong_dung_duoc() {
        assert_eq!(problem(Ok::<_, String>("159.0.4402.78".into())), None);
        let message = problem(Err("0x80070002")).expect("phải báo");
        for part in ["WebView2 Runtime", "Sửa chữa", "bộ cài Lyra", "0x80070002"] {
            assert!(message.contains(part), "thiếu {part}: {message}");
        }
    }

    /// WebView2 gọi lệnh Rust qua `http://ipc.localhost` (macOS, Linux dùng `ipc:`). CSP chặn địa chỉ
    /// này thì mọi lệnh rơi về đường dự phòng `postMessage`.
    #[test]
    fn csp_cho_phep_duong_goi_lenh_cua_windows() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("JSON hợp lệ");
        let csp = config["app"]["security"]["csp"].as_str().expect("có CSP");
        let connect = csp
            .split(';')
            .find(|part| part.trim().starts_with("connect-src "))
            .expect("có connect-src");
        for source in ["ipc:", "http://ipc.localhost"] {
            assert!(connect.split_whitespace().any(|s| s == source), "{connect}");
        }
    }

    #[test]
    fn kiem_truoc_khi_mo_du_lieu() {
        let source = include_str!("lib.rs");
        let run = source.split_once("pub fn run() {").expect("có run()").1;
        let check = run
            .find("webview_check::exit_if_unusable()")
            .expect("phải kiểm");
        assert!(check < run.find("build_boot()").expect("có build_boot"));
    }
}
