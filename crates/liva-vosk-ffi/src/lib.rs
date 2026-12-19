//! FFI tối thiểu tới `libvosk` (Vosk API C), nạp lúc chạy bằng `libloading` (KA71, N44).
//!
//! Vì sao nạp lúc chạy: CI và máy dựng không có `libvosk`. Nạp động giúp cả workspace dựng và chạy
//! clippy được ở mọi nơi; chỉ máy thật (Pi, hoặc Mac khi đo) mới cần tệp thư viện.
//!
//! Mọi `unsafe` của sidecar nhận lệnh ngoại tuyến nằm trong crate này. Crate gọi
//! (`liva-cup-asr`) giữ `#![forbid(unsafe_code)]`.
//!
//! Hàm dùng (chữ ký theo `vosk_api.h` của vosk-api 0.3.x):
//! - `void vosk_set_log_level(int)`
//! - `VoskModel *vosk_model_new(const char *)`, `void vosk_model_free(VoskModel *)`
//! - `VoskRecognizer *vosk_recognizer_new_grm(VoskModel *, float, const char *)`
//! - `void vosk_recognizer_set_words(VoskRecognizer *, int)`
//! - `int vosk_recognizer_accept_waveform_s(VoskRecognizer *, const short *, int)` (1: hết câu, 0: chưa, -1: lỗi)
//! - `const char *vosk_recognizer_result(VoskRecognizer *)`, `..._final_result(...)`
//! - `void vosk_recognizer_reset(VoskRecognizer *)`, `void vosk_recognizer_free(VoskRecognizer *)`

use std::ffi::{CStr, CString, c_char, c_float, c_int, c_short, c_void};
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::Arc;

use thiserror::Error;

/// Lỗi khi nạp `libvosk` hoặc khi gọi API của nó.
#[derive(Debug, Error)]
pub enum VoskError {
    #[error("không nạp được thư viện Vosk ({path}): {source}")]
    Load {
        path: String,
        #[source]
        source: libloading::Error,
    },
    #[error("thư viện Vosk thiếu hàm {name}: {source}")]
    Symbol {
        name: &'static str,
        #[source]
        source: libloading::Error,
    },
    #[error("đường dẫn hoặc chuỗi chứa ký tự NUL")]
    Nul,
    #[error("vosk_model_new trả NULL cho thư mục model {0}")]
    ModelLoad(String),
    #[error(
        "vosk_recognizer_new_grm trả NULL (ngữ pháp JSON sai hoặc model không hỗ trợ ngữ pháp)"
    )]
    RecognizerCreate,
    #[error("vosk_recognizer_accept_waveform_s báo lỗi")]
    Accept,
    #[error("khung âm thanh quá dài cho kiểu int của C ({0} mẫu)")]
    FrameTooLong(usize),
}

type FnSetLogLevel = unsafe extern "C" fn(c_int);
type FnModelNew = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type FnModelFree = unsafe extern "C" fn(*mut c_void);
type FnRecNewGrm = unsafe extern "C" fn(*mut c_void, c_float, *const c_char) -> *mut c_void;
type FnRecSetWords = unsafe extern "C" fn(*mut c_void, c_int);
type FnRecAccept = unsafe extern "C" fn(*mut c_void, *const c_short, c_int) -> c_int;
type FnRecText = unsafe extern "C" fn(*mut c_void) -> *const c_char;
type FnRecVoid = unsafe extern "C" fn(*mut c_void);

/// Tên tệp thư viện mặc định theo hệ điều hành.
pub fn default_library_file_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "libvosk.dylib"
    } else if cfg!(target_os = "windows") {
        "libvosk.dll"
    } else {
        "libvosk.so"
    }
}

/// Thư viện `libvosk` đã nạp cùng bảng hàm.
pub struct VoskLibrary {
    set_log_level: FnSetLogLevel,
    model_new: FnModelNew,
    model_free: FnModelFree,
    rec_new_grm: FnRecNewGrm,
    rec_set_words: FnRecSetWords,
    rec_accept: FnRecAccept,
    rec_result: FnRecText,
    rec_final_result: FnRecText,
    rec_reset: FnRecVoid,
    rec_free: FnRecVoid,
    path: PathBuf,
    // Giữ thư viện sống lâu hơn mọi con trỏ hàm ở trên; khai báo cuối để bị huỷ sau cùng.
    _lib: libloading::Library,
}

impl std::fmt::Debug for VoskLibrary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VoskLibrary")
            .field("path", &self.path)
            .finish()
    }
}

impl VoskLibrary {
    /// Nạp `libvosk` từ đường dẫn cho trước (hoặc tên mặc định theo đường tìm thư viện của hệ điều hành).
    pub fn load(path: &Path) -> Result<Arc<Self>, VoskError> {
        // SAFETY: nạp thư viện chạy hàm khởi tạo của nó. Đường dẫn do người vận hành cấu hình
        // (cờ dòng lệnh của sidecar, mặc định cạnh tệp thực thi), không đến từ dữ liệu âm thanh.
        let lib = unsafe { libloading::Library::new(path) }.map_err(|source| VoskError::Load {
            path: path.display().to_string(),
            source,
        })?;
        // SAFETY: các kiểu hàm khớp chữ ký C trong vosk_api.h (vosk-api 0.3.x), đã liệt kê ở đầu tệp.
        unsafe {
            Ok(Arc::new(Self {
                set_log_level: sym(&lib, b"vosk_set_log_level\0", "vosk_set_log_level")?,
                model_new: sym(&lib, b"vosk_model_new\0", "vosk_model_new")?,
                model_free: sym(&lib, b"vosk_model_free\0", "vosk_model_free")?,
                rec_new_grm: sym(
                    &lib,
                    b"vosk_recognizer_new_grm\0",
                    "vosk_recognizer_new_grm",
                )?,
                rec_set_words: sym(
                    &lib,
                    b"vosk_recognizer_set_words\0",
                    "vosk_recognizer_set_words",
                )?,
                rec_accept: sym(
                    &lib,
                    b"vosk_recognizer_accept_waveform_s\0",
                    "vosk_recognizer_accept_waveform_s",
                )?,
                rec_result: sym(&lib, b"vosk_recognizer_result\0", "vosk_recognizer_result")?,
                rec_final_result: sym(
                    &lib,
                    b"vosk_recognizer_final_result\0",
                    "vosk_recognizer_final_result",
                )?,
                rec_reset: sym(&lib, b"vosk_recognizer_reset\0", "vosk_recognizer_reset")?,
                rec_free: sym(&lib, b"vosk_recognizer_free\0", "vosk_recognizer_free")?,
                path: path.to_path_buf(),
                _lib: lib,
            }))
        }
    }

    /// Đặt mức log của Kaldi/Vosk (−1 tắt hẳn; Vosk ghi log ra stderr).
    pub fn set_log_level(&self, level: i32) {
        // SAFETY: hàm chỉ đặt một biến toàn cục của libvosk.
        unsafe { (self.set_log_level)(level) }
    }

    /// Đường dẫn thư viện đã nạp.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// # Safety
/// `T` phải là kiểu con trỏ hàm khớp chữ ký C của ký hiệu `name`.
unsafe fn sym<T: Copy>(
    lib: &libloading::Library,
    raw: &'static [u8],
    name: &'static str,
) -> Result<T, VoskError> {
    // SAFETY: do người gọi bảo đảm kiểu khớp chữ ký.
    let s: libloading::Symbol<'_, T> =
        unsafe { lib.get(raw) }.map_err(|source| VoskError::Symbol { name, source })?;
    Ok(*s)
}

/// Model Vosk đã nạp (giải phóng khi drop).
pub struct VoskModel {
    lib: Arc<VoskLibrary>,
    ptr: NonNull<c_void>,
}

impl VoskModel {
    /// Nạp model từ thư mục (`vosk_model_new`).
    pub fn new(lib: &Arc<VoskLibrary>, dir: &Path) -> Result<Self, VoskError> {
        let c = CString::new(dir.to_string_lossy().as_bytes()).map_err(|_| VoskError::Nul)?;
        // SAFETY: `c` là chuỗi C hợp lệ sống tới hết lệnh gọi; hàm trả NULL khi lỗi.
        let raw = unsafe { (lib.model_new)(c.as_ptr()) };
        let ptr =
            NonNull::new(raw).ok_or_else(|| VoskError::ModelLoad(dir.display().to_string()))?;
        Ok(Self {
            lib: Arc::clone(lib),
            ptr,
        })
    }
}

impl Drop for VoskModel {
    fn drop(&mut self) {
        // SAFETY: `ptr` do vosk_model_new trả, chỉ giải phóng một lần ở đây. Vosk đếm tham chiếu model,
        // nên recognizer còn sống vẫn an toàn.
        unsafe { (self.lib.model_free)(self.ptr.as_ptr()) }
    }
}

/// Bộ nhận dạng theo ngữ pháp (một luồng dùng; không `Send`/`Sync` vì giữ con trỏ thô).
pub struct VoskRecognizer {
    lib: Arc<VoskLibrary>,
    ptr: NonNull<c_void>,
}

impl VoskRecognizer {
    /// Tạo bộ nhận dạng ngữ pháp (`vosk_recognizer_new_grm`). `grammar_json` là mảng JSON các câu.
    pub fn with_grammar(
        model: &VoskModel,
        sample_rate: f32,
        grammar_json: &str,
    ) -> Result<Self, VoskError> {
        let g = CString::new(grammar_json).map_err(|_| VoskError::Nul)?;
        // SAFETY: model còn sống (mượn `&VoskModel`), chuỗi C hợp lệ; hàm trả NULL khi lỗi.
        let raw = unsafe { (model.lib.rec_new_grm)(model.ptr.as_ptr(), sample_rate, g.as_ptr()) };
        let ptr = NonNull::new(raw).ok_or(VoskError::RecognizerCreate)?;
        Ok(Self {
            lib: Arc::clone(&model.lib),
            ptr,
        })
    }

    /// Bật/tắt trả từng từ kèm độ tin cậy (`conf`) trong JSON kết quả.
    pub fn set_words(&mut self, on: bool) {
        // SAFETY: con trỏ recognizer hợp lệ cho tới drop.
        unsafe { (self.lib.rec_set_words)(self.ptr.as_ptr(), c_int::from(on)) }
    }

    /// Đưa PCM16 vào; `Ok(true)` khi Vosk thấy hết câu (đọc `result()`).
    pub fn accept_waveform(&mut self, pcm: &[i16]) -> Result<bool, VoskError> {
        let len = c_int::try_from(pcm.len()).map_err(|_| VoskError::FrameTooLong(pcm.len()))?;
        // SAFETY: `pcm` sống suốt lệnh gọi, `len` đúng số phần tử i16 (`short` 16 bit trên mọi nền hỗ trợ).
        let r = unsafe { (self.lib.rec_accept)(self.ptr.as_ptr(), pcm.as_ptr(), len) };
        match r {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(VoskError::Accept),
        }
    }

    /// JSON kết quả câu vừa xong (`vosk_recognizer_result`).
    pub fn result(&mut self) -> String {
        // SAFETY: hàm trả chuỗi C do recognizer sở hữu, hợp lệ tới lần gọi kế; chép ngay sang String.
        unsafe { owned((self.lib.rec_result)(self.ptr.as_ptr())) }
    }

    /// JSON kết quả cuối khi hết luồng (`vosk_recognizer_final_result`).
    pub fn final_result(&mut self) -> String {
        // SAFETY: như `result`.
        unsafe { owned((self.lib.rec_final_result)(self.ptr.as_ptr())) }
    }

    /// Xoá trạng thái để bắt đầu câu mới.
    pub fn reset(&mut self) {
        // SAFETY: con trỏ recognizer hợp lệ.
        unsafe { (self.lib.rec_reset)(self.ptr.as_ptr()) }
    }
}

impl Drop for VoskRecognizer {
    fn drop(&mut self) {
        // SAFETY: `ptr` do vosk_recognizer_new_grm trả, giải phóng đúng một lần.
        unsafe { (self.lib.rec_free)(self.ptr.as_ptr()) }
    }
}

/// # Safety
/// `p` là NULL hoặc chuỗi C hợp lệ.
unsafe fn owned(p: *const c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: do người gọi bảo đảm.
    unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_missing_library_reports_path() {
        let missing = Path::new("/khong-co/thu-muc-nay/libvosk-ka71-khong-ton-tai.so");
        let err = VoskLibrary::load(missing).expect_err("thư viện không tồn tại phải báo lỗi");
        let msg = err.to_string();
        assert!(msg.contains("libvosk-ka71-khong-ton-tai.so"), "{msg}");
    }

    #[test]
    fn default_name_matches_platform() {
        let n = default_library_file_name();
        assert!(n.starts_with("libvosk."), "{n}");
    }
}
