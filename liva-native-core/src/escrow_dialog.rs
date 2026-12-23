//! Hộp thoại giao khoá mã hoá cho người dùng, đúng một lần, ở lần mở đầu.
//!
//! Dùng `TaskDialogIndirect` để có nút "Chép khoá". Hàm này chỉ có trong comctl32 v6, cần manifest mà
//! bản lõi chạy riêng không có, nên tra lúc chạy; không thấy thì lùi về `MessageBoxW` (Ctrl+C chép cả hộp).

#![cfg_attr(not(windows), allow(dead_code))]

const TITLE: &str = "Lyra — Lưu khoá mã hoá";
const HEADING: &str = "Hãy lưu lại khoá này";

/// Dòng được chép. Giữ tên biến để bản sao tự nói nó dùng làm gì khi cần khôi phục.
fn key_line(hex_key: &str) -> String {
    format!("LIVA_ENCRYPTION_KEY={hex_key}")
}

/// Khoá đứng riêng một dòng: hộp thoại không ngắt được chuỗi liền nên cắt phần thừa thành "…".
fn body(hex_key: &str) -> String {
    format!(
        "Lyra dùng khoá này để mã hoá những gì Lyra nhớ về bạn. Khoá đã nằm sẵn trong máy, \
         hằng ngày bạn không phải nhập.\n\n\
         Bạn cần bản sao khi cài lại Windows, đặt lại mật khẩu Windows hoặc chuyển máy: lúc đó, \
         đặt biến môi trường LIVA_ENCRYPTION_KEY bằng khoá này. Mất khoá thì không đọc lại được \
         phần đã mã hoá.\n\n\
         {hex_key}"
    )
}

/// Chữ của hộp thoại dự phòng, không có nút chép.
fn fallback_text(hex_key: &str) -> String {
    format!(
        "{HEADING}\n\n{}\n\nBấm Ctrl+C để chép, rồi dán vào trình quản lý mật khẩu. \
         Lyra chỉ hiện khoá này một lần.",
        body(hex_key)
    )
}

/// Chặn tới khi người dùng đóng hộp thoại. Khoá không đi qua log hay stderr. Ngoài Windows không làm
/// gì: ở đó không có khoá thiết bị, người dùng tự đặt `LIVA_ENCRYPTION_KEY`.
pub fn show(hex_key: &str) {
    #[cfg(not(windows))]
    let _ = hex_key;
    #[cfg(windows)]
    if !win::task_dialog(hex_key) {
        win::message_box(&fallback_text(hex_key));
    }
}

#[cfg(windows)]
mod win {
    use super::{HEADING, TITLE, body, key_line};
    use windows_sys::Win32::Foundation::{GlobalFree, HWND, LPARAM, S_FALSE, S_OK, WPARAM};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
    use windows_sys::Win32::System::Memory::{
        GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock,
    };
    use windows_sys::Win32::UI::Controls::{
        TASKDIALOG_BUTTON, TASKDIALOGCONFIG, TD_WARNING_ICON, TDE_FOOTER,
        TDF_ALLOW_DIALOG_CANCELLATION, TDF_SIZE_TO_CONTENT, TDM_SET_ELEMENT_TEXT,
        TDN_BUTTON_CLICKED,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDCANCEL, MB_ICONWARNING, MB_OK, MessageBoxW, SendMessageW,
    };
    use windows_sys::core::HRESULT;

    pub(super) const COPY_BUTTON: i32 = 1001;
    const CF_UNICODETEXT: u32 = 13;

    type TaskDialogIndirectFn =
        unsafe extern "system" fn(*const TASKDIALOGCONFIG, *mut i32, *mut i32, *mut i32) -> HRESULT;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) fn message_box(text: &str) {
        let (title, text) = (wide(TITLE), wide(text));
        // SAFETY: hai chuỗi kết thúc NUL và sống suốt lời gọi.
        unsafe {
            MessageBoxW(0, text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONWARNING);
        }
    }

    /// `false` khi hộp thoại không hiện được.
    pub(super) fn task_dialog(hex_key: &str) -> bool {
        // SAFETY: tên thư viện và tên hàm kết thúc NUL; chữ ký khớp tài liệu Win32.
        let task_dialog_indirect: TaskDialogIndirectFn = unsafe {
            let library = LoadLibraryW(wide("comctl32.dll").as_ptr());
            if library == 0 {
                return false;
            }
            match GetProcAddress(library, c"TaskDialogIndirect".as_ptr().cast()) {
                Some(f) => std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    TaskDialogIndirectFn,
                >(f),
                None => return false,
            }
        };

        let (title, heading, content) = (wide(TITLE), wide(HEADING), wide(&body(hex_key)));
        let footer = wide("Cất khoá vào trình quản lý mật khẩu. Lyra chỉ hiện khoá này một lần.");
        let copy_label = wide("Chép khoá");
        let copied = key_line(hex_key);
        let close_label = wide("Đóng");
        let buttons = [(COPY_BUTTON, &copy_label), (IDCANCEL, &close_label)].map(|(id, label)| {
            TASKDIALOG_BUTTON {
                nButtonID: id,
                pszButtonText: label.as_ptr(),
            }
        });
        // SAFETY: cấu trúc C thuần, mọi trường bằng 0 là hợp lệ; con trỏ gán bên dưới sống tới hết hàm.
        let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
        config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT;
        config.pszWindowTitle = title.as_ptr();
        config.Anonymous1.pszMainIcon = TD_WARNING_ICON;
        config.pszMainInstruction = heading.as_ptr();
        config.pszContent = content.as_ptr();
        config.cButtons = buttons.len() as u32;
        config.pButtons = buttons.as_ptr();
        config.nDefaultButton = COPY_BUTTON;
        config.pszFooter = footer.as_ptr();
        config.pfCallback = Some(on_event);
        config.lpCallbackData = std::ptr::from_ref(&copied) as isize;
        // SAFETY: `config` và mọi thứ nó trỏ tới còn sống; ba con trỏ kết quả được phép NULL.
        unsafe {
            task_dialog_indirect(
                &config,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) >= 0
        }
    }

    /// Bấm "Chép khoá" thì chép và giữ hộp thoại mở, để người dùng thấy đã chép hay chưa.
    unsafe extern "system" fn on_event(
        hwnd: HWND,
        event: u32,
        wparam: WPARAM,
        _lparam: LPARAM,
        data: isize,
    ) -> HRESULT {
        if event != TDN_BUTTON_CLICKED as u32 || wparam as i32 != COPY_BUTTON {
            return S_OK;
        }
        // SAFETY: `data` là `&String` đặt trong `task_dialog`, còn sống khi hộp thoại đang mở.
        let text = unsafe { &*(data as *const String) };
        let note = wide(if copy(hwnd, text) {
            "Đã chép. Dán vào trình quản lý mật khẩu trước khi đóng: Lyra chỉ hiện khoá này một lần."
        } else {
            "Chưa chép được. Bấm Ctrl+C để chép cả hộp thoại này."
        });
        // SAFETY: `hwnd` do hộp thoại đưa; chuỗi kết thúc NUL và sống qua lời gọi đồng bộ.
        unsafe {
            SendMessageW(
                hwnd,
                TDM_SET_ELEMENT_TEXT as u32,
                TDE_FOOTER as WPARAM,
                note.as_ptr() as LPARAM,
            );
        }
        S_FALSE
    }

    fn copy(owner: HWND, text: &str) -> bool {
        // SAFETY: clipboard chỉ dùng giữa Open và Close, trong một luồng.
        unsafe {
            if OpenClipboard(owner) == 0 {
                return false;
            }
            // Đặt trước chữ: có dấu này thì Windows không lưu khoá vào lịch sử clipboard (Win+V) và
            // không đồng bộ lên đám mây. Đặt không được thì không chép.
            let ok = EmptyClipboard() != 0
                && [
                    "ExcludeClipboardContentFromMonitorProcessing",
                    "CanIncludeInClipboardHistory",
                    "CanUploadToCloudClipboard",
                ]
                .iter()
                .all(|name| {
                    let format = RegisterClipboardFormatW(wide(name).as_ptr());
                    format != 0 && put(format, &0u32.to_ne_bytes())
                })
                && put(
                    CF_UNICODETEXT,
                    &wide(text)
                        .iter()
                        .flat_map(|c| c.to_ne_bytes())
                        .collect::<Vec<u8>>(),
                );
            CloseClipboard();
            ok
        }
    }

    /// Clipboard phải đang mở. Đặt thành công thì Windows giữ vùng nhớ.
    unsafe fn put(format: u32, bytes: &[u8]) -> bool {
        // SAFETY: vùng nhớ đủ `bytes.len()`, khoá trước khi ghi, trả lại nếu Windows không nhận.
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
            if memory.is_null() {
                return false;
            }
            let target = GlobalLock(memory).cast::<u8>();
            if target.is_null() {
                GlobalFree(memory);
                return false;
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), target, bytes.len());
            GlobalUnlock(memory);
            if SetClipboardData(format, memory as isize) == 0 {
                GlobalFree(memory);
                return false;
            }
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hop_thoai_co_du_khoa_va_khong_con_khung_ve_bang_chu() {
        let key = "0123456789abcdef".repeat(4);
        for text in [body(&key), fallback_text(&key)] {
            assert_eq!(text.lines().filter(|dong| *dong == key).count(), 1);
            assert!(!text.contains(|c| ('\u{2500}'..='\u{257F}').contains(&c)));
            assert!(!text.contains("LIVA vừa"), "tên người dùng thấy là Lyra");
        }
        assert!(fallback_text(&key).contains("Ctrl+C"));
        assert_eq!(key_line(&key), format!("LIVA_ENCRYPTION_KEY={key}"));
    }
}
