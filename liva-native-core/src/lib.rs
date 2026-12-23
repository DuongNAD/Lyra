pub mod active_recall;
pub mod agent;
mod artifact_trust;
pub mod authorization;
pub mod boot;
pub mod cognitive;
pub mod commands;
pub mod consent;
pub mod crypto;
pub mod cup;
pub mod db;
pub mod db_actor;
pub mod eval;
#[cfg(feature = "experimental")]
pub mod evolution;
pub mod governor;
pub mod integrations;
pub mod keystore;
pub mod llm;
pub mod logging;
pub mod mcp;
pub mod memory_consolidation;
pub mod memory_retention;
pub mod messaging;
pub mod openai_api;
#[cfg(feature = "experimental")]
pub mod passive;
mod paths;
pub mod persistence_backup;
pub mod preflight;
pub mod proactive;
pub mod reports;
pub mod setup;
pub mod skills;
pub mod smart_drive;
pub mod stt;
pub mod sysinfo;
mod system_status;
pub mod telegram;
pub mod tts;
pub mod vision;
pub mod visual_memory;
pub mod wake;
pub use liva_wake_engine as wake_model;
pub mod webrtc;

pub use webrtc::voice_coordinator::{VoiceCoordinator, VoiceIpcEvent, WakeProbeResponse};

pub use artifact_trust::{
    embedded_file_hash, embedded_model_hash, embedded_runtime_artifact_hash, verify_model_artifact,
    verify_model_artifact_async, verify_trusted_file,
};
pub use authorization::{
    CapabilityGrant, CapabilityToken, CommandPrincipal, DelegationStep, DynamicToolPruner,
    EmergencyKillSwitch, ExecutorPolicy, Principal, SessionModeGovernor, authorize_command,
};
pub use crypto::EncryptionEngine;
pub use db::DatabasePool;
pub use db_actor::{DbActorError, DbActorHandle};
pub use liva_cua::{
    CuaAction, CuaActionResult, CuaConfig, CuaDeliveryMode, CuaEngine, CuaError, CuaStatus,
    CuaWindowInfo, PermissionMode,
};
pub use llm::LlamaRouterManager;
pub(crate) use paths::update_config_file_at;
pub use paths::{
    APP_DATA_DIR_NAME, DEFAULT_EXPERT_MODEL, DEFAULT_MODELS_DIR, DEFAULT_ROUTER_MODEL,
    config_file_path, configured_expert_model_path, configured_mmproj_path, configured_models_dir,
    configured_router_model_path, data_dir, default_vault_path, exe_dir, models_dir_fallback,
    resolve_resource_path, resource_candidate_paths, resource_write_root, stray_database_paths,
    user_home_dir, validate_model_path,
};
use std::sync::Arc;
pub use stt::SttManager;
pub use system_status::system_status;
pub use tts::TtsManager;
pub use tts::audio::TtsAudioPlayer;
pub use vision::{
    VisionConfig, VisionManager,
    capture::{Frame, PixelFormat, ScreenCapturer},
    diff::{DiffEngine, RegionDiffResult, ScreenRegion},
};

pub struct AppState {
    pub db: DatabasePool,
    pub crypto: EncryptionEngine,
    pub stt: tokio::sync::Mutex<SttManager>,
    pub tts: tokio::sync::Mutex<Option<TtsManager>>,
    pub tts_player: TtsAudioPlayer,
    /// Actor sinh văn bản + engine llama.cpp mà actor đó dùng. Xem `llm::service`.
    pub llm: llm::LlmService,
    pub vad: tokio::sync::Mutex<Option<webrtc::vad::VadEngine>>,
    pub denoiser: tokio::sync::Mutex<Option<webrtc::denoise::GtcrnDenoiser>>,
    pub turn_shadow: tokio::sync::Mutex<Option<webrtc::turn_shadow::SmartTurnClassifier>>,
    pub aec: tokio::sync::Mutex<Option<webrtc::aec::SelfEchoCanceller>>,
    pub mcp_server: Arc<mcp::server::NativeMcpServer>,
    pub vision: tokio::sync::Mutex<VisionManager>,
    /// Model embedding chuyên dụng cho bộ nhớ dài hạn (RAG).
    ///
    /// `None` khi chưa tải model về — khi đó recall/persist bị bỏ qua và hệ
    /// thống hành xử **đúng như trước khi có RAG**, không lỗi. Xem
    /// `llm::embedder` để biết vì sao nó tách khỏi model chat.
    ///
    /// Đã loại bỏ hoàn toàn tokio::sync::RwLock: truy cập trực tiếp phi khóa với zero lock contention.
    pub embedder: Option<Arc<llm::embedder::EmbeddingEngine>>,
    pub active_recall: Arc<active_recall::ActiveRecallManager>,
    /// Native Computer-Use Agent (CUA) desktop automation engine.
    pub cua: Arc<liva_cua::CuaEngine>,
}

impl AppState {
    /// LLM cho kiểm thử: engine thật nhưng CHƯA nạp model, nên mọi lệnh cần model
    /// trả "No model loaded" — đúng hành vi của một máy chưa có file GGUF. Riêng
    /// actor không có backend và vẫn trả `"Simulated response to: …"`.
    pub fn mock_llm() -> llm::LlmService {
        let (tx, rx) = tokio::sync::mpsc::channel(32);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(liva_llm::LlmActor::new(rx).run());
        } else {
            std::thread::spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    rt.block_on(liva_llm::LlmActor::new(rx).run());
                }
            });
        }
        let actor = liva_llm::LlmActorHandle::new(tx);
        match llm::LlamaRouterManager::new(512, 0) {
            Ok(engine) => llm::LlmService::new(actor, Arc::new(tokio::sync::Mutex::new(engine))),
            Err(_) => actor.into(),
        }
    }

    pub fn empty_embedder() -> Option<Arc<llm::embedder::EmbeddingEngine>> {
        None
    }

    /// Creates a mock CuaEngine instance backed by MockCuaDriver for testing.
    ///
    /// Stops the physical Esc poller thread to avoid background OS threads in test fixtures.
    pub fn mock_cua() -> Arc<liva_cua::CuaEngine> {
        let driver = Arc::new(liva_cua::MockCuaDriver::new());
        let engine = liva_cua::CuaEngine::new_with_driver(liva_cua::CuaConfig::default(), driver);
        engine.kill_switch.stop_poller();
        Arc::new(engine)
    }

    /// Access the shared VisualGovernor for VLM memory management (750 MB VRAM ceiling).
    pub fn visual_governor(&self) -> Arc<crate::governor::VisualGovernor> {
        static DEFAULT_VISUAL_GOVERNOR: std::sync::OnceLock<Arc<crate::governor::VisualGovernor>> =
            std::sync::OnceLock::new();
        DEFAULT_VISUAL_GOVERNOR
            .get_or_init(|| Arc::new(crate::governor::VisualGovernor::default()))
            .clone()
    }

    /// Creates a default VisualGovernor instance for testing or initialization.
    pub fn default_visual_governor() -> Arc<crate::governor::VisualGovernor> {
        Arc::new(crate::governor::VisualGovernor::default())
    }
}

#[derive(serde::Serialize)]
struct IpcTokenChunkData<'a> {
    token: &'a str,
    #[serde(rename = "textChunk")]
    text_chunk: &'a str,
    done: bool,
    #[serde(rename = "isThought")]
    is_thought: bool,
}

#[derive(serde::Serialize)]
struct IpcTokenChunkRef<'a> {
    id: &'a str,
    status: &'static str,
    data: IpcTokenChunkData<'a>,
}

/// Đọc một biến môi trường dạng cờ bật/tắt.
///
/// Chấp nhận (không phân biệt hoa thường, bỏ khoảng trắng thừa):
/// - bật : `1`, `true`, `yes`, `on`
/// - tắt : `0`, `false`, `no`, `off`
/// - biến không tồn tại, rỗng, hoặc giá trị lạ → trả `default`
///
/// Vì sao cần: trước đây mỗi nơi tự đọc một kiểu. `LIVA_DB_IN_MEMORY` dùng
/// `.is_ok()` nên `LIVA_DB_IN_MEMORY=false` — đúng y như `.env.example` hướng
/// dẫn — lại bật DB in-memory và **xoá sạch dữ liệu người dùng mỗi lần khởi
/// động**. Các cờ khác thì chỉ nhận đúng chuỗi `"1"`, ai viết `=true` bị âm
/// thầm bỏ qua. Một hàm duy nhất diệt cả lớp lỗi đó.
///
/// Giá trị lạ trả `default` thay vì panic: một biến gõ sai không đáng làm hỏng
/// cả tiến trình, nhưng cũng không được im lặng đổi hành vi.
pub fn env_flag(key: &str, default: bool) -> bool {
    match std::env::var(key) {
        Ok(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => true,
            "0" | "false" | "no" | "off" => false,
            "" => default,
            other => {
                tracing::warn!(
                    "{}=\"{}\" không phải giá trị bật/tắt hợp lệ (1/true/yes/on hoặc 0/false/no/off); dùng mặc định {}",
                    key,
                    other,
                    default
                );
                default
            }
        },
        Err(_) => default,
    }
}

/// Filter log cho `tracing`, đọc từ `RUST_LOG`.
///
/// Dùng CHUNG cho cả `main.rs` (gateway) lẫn vỏ Tauri để không trôi dạt — cùng
/// lý do [`resolve_and_rekey`] nằm ở đây.
///
/// ## Vì sao cần
///
/// Trước 26/07/2026 cả hai chỗ đều dựng subscriber bằng
/// `.with_max_level(Level::INFO)` **cứng**, không có `EnvFilter`. Hệ quả không ai
/// để ý: `RUST_LOG` bị bỏ qua hoàn toàn, nên **mọi `debug!` trong crate này là
/// code chết** — không bao giờ hiện ra ở bất kỳ cấu hình nào. Phát hiện khi kiểm
/// MCP client với server ngoài thật: server con crash, in stack trace ra stderr,
/// drain đọc được, mà log tuyệt đối im (xem [`mcp::client`]).
///
/// ## Hành vi
///
/// - `RUST_LOG` không đặt → `info`, **giữ đúng hành vi cũ**, không phải thay đổi
///   ngầm cho ai đang chạy.
/// - `RUST_LOG` đặt và hợp lệ → dùng nguyên.
/// - `RUST_LOG` đặt nhưng SAI cú pháp → `eprintln!` cảnh báo rồi rơi về `info`.
///   Không im lặng bỏ qua: một biến gõ sai đổi hành vi log mà không nói gì là
///   đúng loại bẫy đã sinh ra chính hàm này. Chưa có logger ở thời điểm gọi nên
///   phải dùng `eprintln!`.
///
/// Lưu ý cú pháp `EnvFilter`: directive tường minh **thay thế** mặc định, nên
/// `RUST_LOG=liva_native_core::mcp=debug` cho **chỉ** mcp ở debug và tắt phần
/// còn lại. Muốn giữ cả info thì viết
/// `RUST_LOG=info,liva_native_core::mcp=debug`.
pub fn tracing_env_filter() -> tracing_subscriber::EnvFilter {
    const MAC_DINH: &str = "info";
    match std::env::var("RUST_LOG") {
        Ok(raw) if !raw.trim().is_empty() => match tracing_subscriber::EnvFilter::try_new(&raw) {
            Ok(f) => f,
            Err(e) => {
                eprintln!("RUST_LOG=\"{raw}\" sai cú pháp ({e}); dùng mặc định \"{MAC_DINH}\"");
                tracing_subscriber::EnvFilter::new(MAC_DINH)
            }
        },
        _ => tracing_subscriber::EnvFilter::new(MAC_DINH),
    }
}

/// Kết quả resolve khoá mã hoá lúc boot (xem [`resolve_and_rekey`]).
pub struct BootKey {
    /// Engine mã hoá THẬT để đặt vào `AppState.crypto`.
    pub engine: EncryptionEngine,
    /// `Some(hex)` nếu khoá vừa được SINH mới ⇒ boot phải ESCROW (hiện 1 lần
    /// cho người dùng sao lưu, vì DPAPI là điểm hỏng đơn). `None` nếu lấy từ env
    /// hoặc keystore đã có.
    pub escrow_hex: Option<String>,
    /// Số fact được mã hoá lại về khoá hiện tại (từ khoá mặc định / KEY_OLD).
    pub rekeyed: usize,
    /// Số fact KHÔNG khoá nào mở được (khoá-chết) — để cảnh báo, không mất.
    pub locked: usize,
    /// Số checkpoint + conversation turn được mã hóa mới hoặc đổi sang khóa hiện tại.
    pub personal_data_rekeyed: usize,
    /// Số checkpoint + conversation turn không khóa nào mở được; bản gốc được giữ nguyên.
    pub personal_data_locked: usize,
    /// Nguồn khoá, để log: `"env"` | `"device-key"` | `"device-key (mới)"` | `"in-memory"`.
    pub source: &'static str,
}

/// Resolve khoá mã hoá THẬT lúc boot (BỎ KHOÁ MẶC ĐỊNH) rồi rekey facts về nó.
///
/// Dùng CHUNG cho cả `main.rs` (gateway) lẫn vỏ Tauri để không trôi dạt (M4).
///
/// Thứ tự khoá:
/// 1. `LIVA_ENCRYPTION_KEY` nếu set và **≠ mặc định** → dùng nguyên
///    (power-user/CI/khôi phục); không đụng keystore, không escrow.
/// 2. ngược lại (chưa set, HOẶC == mặc định) → **khoá thiết bị DPAPI**
///    ([`keystore::load_or_create_device_key`]); sinh mới nếu chưa có (→ escrow).
///
/// Khoá MẶC ĐỊNH `"0"×32` KHÔNG bao giờ là khoá GHI: `== mặc định` bị coi như
/// chưa set. Nhưng nó (và `LIVA_ENCRYPTION_KEY_OLD`) làm **khoá phụ để CỨU**
/// dữ liệu: rekey giải bằng chúng rồi mã lại dưới khoá live — nên máy đang chạy
/// khoá mặc định nâng cấp lên là facts tự chuyển sang khoá thật, không mất.
///
/// `in_memory=true` (test/CI, `LIVA_DB_IN_MEMORY=1`): không có dữ liệu-at-rest
/// nên KHÔNG sinh khoá thiết bị/DPAPI — dùng thẳng env (cho phép cả mặc định).
pub fn resolve_and_rekey(
    db: &DatabasePool,
    db_path: &std::path::Path,
    in_memory: bool,
) -> Result<BootKey, String> {
    let env_key = std::env::var("LIVA_ENCRYPTION_KEY")
        .ok()
        .filter(|k| !k.is_empty());
    let real_env = env_key
        .clone()
        .filter(|k| k != crypto::DEFAULT_ENCRYPTION_KEY);

    let (passphrase, escrow_hex, source) = if let Some(k) = real_env {
        (k, None, "env")
    } else if in_memory {
        // Không có dữ liệu-at-rest → cho phép env (kể cả mặc định), không DPAPI.
        (
            env_key.unwrap_or_else(|| crypto::DEFAULT_ENCRYPTION_KEY.to_string()),
            None,
            "in-memory",
        )
    } else {
        let (hex, generated) = keystore::load_or_create_device_key(db_path)
            .map_err(|e| format!("không lấy được khoá thiết bị: {e}"))?;
        let escrow = if generated { Some(hex.clone()) } else { None };
        (
            hex,
            escrow,
            if generated {
                "device-key (mới)"
            } else {
                "device-key"
            },
        )
    };

    let live = EncryptionEngine::new(&passphrase);

    // Khoá phụ CỨU dữ liệu: mặc định (máy đang chạy "0"×32) + KEY_OLD (xoay khoá).
    let default_engine = EncryptionEngine::new_rescue(crypto::DEFAULT_ENCRYPTION_KEY);
    let old_engine = std::env::var("LIVA_ENCRYPTION_KEY_OLD")
        .ok()
        .filter(|k| !k.is_empty() && *k != passphrase)
        .map(|k| EncryptionEngine::new_rescue(&k));
    let mut extra: Vec<&EncryptionEngine> = vec![&default_engine];
    if let Some(ref o) = old_engine {
        extra.push(o);
    }

    let conn = db
        .writer
        .get()
        .map_err(|e| format!("không lấy được connection để rekey: {e}"))?;
    let (rekeyed, locked) = db::rekey_facts_encryption(&conn, &live, &extra)
        .map_err(|e| format!("rekey facts thất bại: {e}"))?;
    let personal = db::rekey_personal_data_encryption(&conn, &live, &extra)
        .map_err(|e| format!("rekey checkpoint/conversation thất bại: {e}"))?;
    if !in_memory && (personal.rekeyed > 0 || personal.fts_removed > 0) {
        db::purge_personal_data_plaintext_remnants(&conn)
            .map_err(|e| format!("không dọn được plaintext cũ khỏi SQLite/WAL: {e}"))?;
    }

    Ok(BootKey {
        engine: live,
        escrow_hex,
        rekeyed,
        locked,
        personal_data_rekeyed: personal.rekeyed,
        personal_data_locked: personal.locked,
        source,
    })
}

/// Dòng escrow hiện khoá thiết bị MỘT LẦN để người dùng sao lưu. Trả về khối
/// văn bản; caller in ra stderr (standalone) hoặc dialog (Tauri). Tách thuần để
/// test được.
pub fn escrow_message(hex_key: &str) -> String {
    format!(
        "\n╔══════════════════════════════════════════════════════════════════╗\n\
         ║  LIVA vừa SINH khoá mã hoá thiết bị mới cho dữ liệu của bạn.        ║\n\
         ║  HÃY SAO LƯU khoá này ở nơi an toàn (trình quản lý mật khẩu…).      ║\n\
         ║  Nếu Windows bị cài lại / reset mật khẩu, đây là cách DUY NHẤT để   ║\n\
         ║  đọc lại ký ức: đặt biến môi trường LIVA_ENCRYPTION_KEY = khoá này. ║\n\
         ╚══════════════════════════════════════════════════════════════════╝\n\
         LIVA_ENCRYPTION_KEY={hex_key}\n"
    )
}

/// Hướng khắc phục thêm cho lỗi khởi tạo DB, hoặc rỗng nếu không nhận ra.
///
/// Lỗi DB thường quy về một nguyên nhân mà thông điệp gốc giấu kín: lỗi khởi tạo
/// `sqlite-vec` (`vec0`, đã biên dịch tĩnh qua `crates/liva-storage`). Tách thuần
/// (nhận `&str`) để cả gateway standalone (`main.rs::die_db`) lẫn vỏ Tauri
/// (`liva-desktop/src-tauri/src/lib.rs#die_tauri_boot`) dùng chung — tránh trôi dạt (M4).
pub fn db_error_hint(err: &str) -> &'static str {
    let normalized = err.to_ascii_lowercase();
    if normalized.contains("vec0")
        || normalized.contains("sqlite-vec")
        || normalized.contains("no such module")
    {
        "\n\nPhần mở rộng vector `sqlite-vec` (`vec0`) đã được biên dịch tĩnh trực tiếp \
         vào tệp thực thi LIVA qua crate `liva-storage` (không dùng DLL rời hay gói npm). \
         Với bản đã cài, chạy Repair hoặc cài lại đúng bộ cài LIVA chính thức (không tải \
         DLL rời từ nguồn lạ). Với bản dev, kiểm tra trình biên dịch C và chạy \
         `cargo clean -p liva-storage && cargo build` để dựng lại `sqlite-vec` tích hợp sẵn."
    } else if normalized.contains("database disk image is malformed")
        || normalized.contains("file is not a database")
    {
        "\n\nCơ sở dữ liệu có dấu hiệu hỏng. Không xóa hoặc ghi đè file gốc. \
         Sao lưu nguyên file hiện tại, rồi khôi phục một backup đã qua \
         `quick_check` theo `docs/03-phat-trien-van-hanh/05-sao-luu-va-xu-ly-su-co.md` (mục 3)."
    } else if normalized.contains("unable to open database file")
        || normalized.contains("readonly")
        || normalized.contains("read-only")
        || normalized.contains("permission denied")
        || normalized.contains("access denied")
    {
        "\n\nLIVA không có quyền ghi vào thư mục dữ liệu. Kiểm tra quyền ghi của \
         `%LOCALAPPDATA%\\com.liva.cognitive-os`, hoặc đặt `LIVA_HOME` tới một \
         thư mục riêng mà tài khoản hiện tại sở hữu."
    } else if normalized.contains("database or disk is full") || normalized.contains("disk full") {
        "\n\nỔ chứa dữ liệu LIVA đã đầy. Giải phóng dung lượng trên ổ của \
         `LIVA_HOME` rồi khởi động lại; không xóa thủ công file `-wal` khi app \
         còn chạy."
    } else {
        ""
    }
}

/// Kết quả một lần nạp model router đã cấu hình (N95).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouterLoadOutcome {
    /// Vừa nạp xong (kèm làm nóng) một model mới vào engine.
    Loaded,
    /// Engine đã có model và không cần đổi, nên không nạp lại.
    AlreadyLoaded,
    /// Không có gì để nạp (provider không phải `local`, hoặc actor không có engine).
    Skipped(String),
}

#[cfg(test)]
mod db_error_hint_tests {
    use super::db_error_hint;

    /// N97 / C11: đường dẫn tài liệu trong thông báo DB hỏng phải là tệp có thật
    /// trong repo — thông báo từng dẫn tới `docs/02-van-hanh/…` chỉ còn ở lưu trữ.
    #[test]
    fn n97_thong_bao_db_hong_dan_toi_tai_lieu_co_that() {
        let goi_y = db_error_hint("database disk image is malformed");
        let duong_dan = goi_y
            .split('`')
            .find(|doan| doan.starts_with("docs/") && doan.ends_with(".md"))
            .unwrap_or_else(|| panic!("thông báo không nêu đường dẫn docs/*.md: {goi_y}"));
        let goc_repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("liva-native-core nằm trong thư mục gốc repo");
        let tep = goc_repo.join(duong_dan);
        assert!(
            tep.is_file(),
            "thông báo dẫn tới tệp không tồn tại: {}",
            tep.display()
        );
        // Tài liệu đó phải thật sự nói về khôi phục, không chỉ trùng tên.
        let noi_dung = std::fs::read_to_string(&tep).unwrap();
        assert!(
            noi_dung.contains("restore_database"),
            "{} không mô tả khôi phục",
            tep.display()
        );
        assert!(
            db_error_hint("file is not a database").contains(duong_dan),
            "hai dạng lỗi hỏng DB phải cùng một hướng dẫn"
        );
    }
}

/// Load the configured router model into the LLM engine. `force=false` only
/// fills an empty engine (startup autoload); `force=true` also swaps when the
/// configured file differs from the loaded one (after update_config).
///
/// Chỉ ghi nhật ký lỗi; chỗ cần biết lý do cụ thể (Setup sau khi tải xong) gọi
/// [`try_load_configured_router_model`].
pub async fn load_configured_router_model(state: Arc<AppState>, force: bool) {
    // Lỗi đã được `try_…` ghi nhật ký tại chỗ xảy ra.
    let _ = try_load_configured_router_model(state, force).await;
}

/// Quyết định nạp router (hàm thuần, để test bảng).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouterLoadDecision {
    /// Engine rỗng, hoặc đang giữ model khác mà người gọi được phép tráo.
    LoadNew,
    /// Engine đã giữ đúng model cấu hình.
    AlreadyLoaded,
    /// Engine giữ model khác và người gọi (autoload) không được tráo ngầm.
    Refuse(&'static str),
}

/// `loaded`: đường dẫn model engine đang giữ (None khi engine rỗng). `force`:
/// `true` cho Setup sau khi tải và `update_config` (được tráo); `false` cho
/// autoload lúc khởi động (chỉ điền engine rỗng, không tráo ngầm).
pub fn decide_router_load(
    loaded: Option<&std::path::Path>,
    configured: &std::path::Path,
    force: bool,
) -> RouterLoadDecision {
    match loaded {
        None => RouterLoadDecision::LoadNew,
        Some(p) if p == configured => RouterLoadDecision::AlreadyLoaded,
        Some(_) if force => RouterLoadDecision::LoadNew,
        Some(_) => {
            RouterLoadDecision::Refuse("Model đang chạy khác cấu hình. Hãy kiểm tra model đã chọn.")
        }
    }
}

#[cfg(test)]
mod decide_router_load_tests {
    use super::{RouterLoadDecision as D, decide_router_load as dec};
    use std::path::Path;

    #[test]
    fn ac01_bang_quyet_dinh_nap_router() {
        let a = Path::new("a.gguf");
        let b = Path::new("b.gguf");
        // Engine rỗng: nạp, bất kể force.
        assert_eq!(dec(None, b, false), D::LoadNew);
        assert_eq!(dec(None, b, true), D::LoadNew);
        // Cùng đường dẫn: không nạp lại.
        assert_eq!(dec(Some(b), b, false), D::AlreadyLoaded);
        assert_eq!(dec(Some(b), b, true), D::AlreadyLoaded);
        // Khác đường dẫn từ Setup/update_config (force): tráo sang model cấu hình.
        assert_eq!(dec(Some(a), b, true), D::LoadNew);
        // Khác đường dẫn từ autoload: từ chối, không tráo ngầm, không báo sẵn sàng.
        assert!(matches!(dec(Some(a), b, false), D::Refuse(_)));
    }

    #[test]
    fn ac01_ly_do_tu_choi_khong_lo_duong_dan() {
        let D::Refuse(why) = dec(
            Some(Path::new("/x/y/a.gguf")),
            Path::new("/x/y/b.gguf"),
            false,
        ) else {
            panic!("phải từ chối")
        };
        assert!(!why.contains('/') && !why.contains('\\') && !why.contains(".gguf"));
    }
}

/// Như [`load_configured_router_model`] nhưng trả lý do khi nạp lỗi, để Setup
/// không báo "sẵn sàng" khi model chưa thật sự nạp.
pub async fn try_load_configured_router_model(
    state: Arc<AppState>,
    force: bool,
) -> Result<RouterLoadOutcome, String> {
    let Some(model_path) = configured_router_model_path() else {
        tracing::info!("LLM provider is not 'local'; skipping router model load");
        return Ok(RouterLoadOutcome::Skipped(
            "nhà cung cấp LLM không phải local nên không có model cục bộ để nạp".to_string(),
        ));
    };
    let Some(router) = state.llm.router() else {
        tracing::warn!("LLM service has no engine (test actor); skipping router model load");
        return Ok(RouterLoadOutcome::Skipped(
            "dịch vụ LLM không có engine".to_string(),
        ));
    };
    let models_dir = configured_models_dir();
    let model_path = match verify_model_artifact_async(models_dir.clone(), model_path.clone()).await
    {
        Ok(path) => path,
        Err(error) => {
            tracing::error!("Từ chối nạp router model {:?}: {}", model_path, error);
            return Err("Xác minh tệp model thất bại. Hãy kiểm tra lại gói tải.".to_string());
        }
    };
    let mmproj_path = match configured_mmproj_path() {
        Some(path) => match verify_model_artifact_async(models_dir.clone(), path.clone()).await {
            Ok(verified) => Some(verified),
            Err(error) => {
                tracing::error!("Từ chối nạp mmproj {:?}: {}", path, error);
                None
            }
        },
        None => None,
    };
    // Khoá sở hữu (owned) để giữ engine liên tục từ lúc nạp tới hết bước làm nóng,
    // vốn phải chạy trên luồng blocking.
    let mut llm_manager = Arc::clone(router).lock_owned().await;
    // Keep the vision projector path current so `vision:ask` can lazily build
    // the multimodal context for a VL model.
    llm_manager.set_mmproj_path(mmproj_path);
    let loaded = llm_manager
        .engine
        .is_some()
        .then(|| llm_manager.current_model_path.clone());
    match decide_router_load(loaded.as_deref(), &model_path, force) {
        RouterLoadDecision::AlreadyLoaded => return Ok(RouterLoadOutcome::AlreadyLoaded),
        RouterLoadDecision::Refuse(why) => {
            tracing::warn!(
                "Từ chối tráo ngầm router model: đang chạy {:?}, cấu hình {:?}",
                loaded,
                model_path
            );
            return Err(why.to_string());
        }
        RouterLoadDecision::LoadNew => {}
    }
    tracing::info!("Loading router model {:?}...", model_path);
    match llm_manager.swap_model(&model_path, None, None, None).await {
        Ok(()) => {
            tracing::info!("Router model loaded: {:?}", model_path);
            warm_up_router_prefix(llm_manager).await;
            Ok(RouterLoadOutcome::Loaded)
        }
        Err(e) => {
            tracing::error!("Failed to load router model {:?}: {}", model_path, e);
            Err("Không nạp được model vào engine. Kiểm tra nhật ký cục bộ.".to_string())
        }
    }
}

/// Prefill persona vào KV cache ngay sau khi nạp model, trên luồng blocking và
/// vẫn giữ khoá engine, để câu hỏi đầu tiên không phải trả giá prefill nguội.
/// Xem [`llm::LlamaRouterManager::warm_up_prefix`]. Tắt bằng `LIVA_LLM_WARMUP=0`.
async fn warm_up_router_prefix(
    mut llm_manager: tokio::sync::OwnedMutexGuard<llm::LlamaRouterManager>,
) {
    if std::env::var("LIVA_LLM_WARMUP").is_ok_and(|v| v.trim() == "0") {
        return;
    }
    let started = std::time::Instant::now();
    match tokio::task::spawn_blocking(move || {
        llm_manager.warm_up_prefix(llm::persona::PERSONA_LIVA)
    })
    .await
    {
        Ok(Ok(tokens)) => tracing::info!(
            "LLM warm-up: prefilled {tokens} persona tokens in {} ms",
            started.elapsed().as_millis()
        ),
        Ok(Err(e)) => tracing::warn!("LLM warm-up skipped: {e}"),
        Err(e) => tracing::warn!("LLM warm-up task failed: {e}"),
    }
}

/// Reload the currently-loaded router LLM with a different GPU-layer count.
///
/// Used by the game-aware GPU governor: when a foreground game is detected we
/// reload the model with fewer (or zero) GPU layers to free VRAM for the game,
/// then restore full offload once the game exits. This is a real model reload
/// (~seconds, resets the KV cache), so the caller must only invoke it on an
/// actual game-mode transition — never on every poll.
///
/// Returns `true` once a model is loaded and now sits at `n_gpu_layers` (either
/// just reloaded there or already matching); returns `false` when no model is
/// loaded yet, so the caller can retry on a later poll instead of latching the
/// game state prematurely (e.g. a game already running at startup while the
/// autoload is still in flight).
pub async fn reload_llm_gpu_layers(state: Arc<AppState>, n_gpu_layers: u32) -> bool {
    let Some(router) = state.llm.router() else {
        return false; // no engine at all — nothing will ever load
    };
    let mut llm = Arc::clone(router).lock_owned().await;
    if llm.engine.is_none() {
        return false; // model not loaded yet — caller should retry
    }
    let path = llm.current_model_path.clone();
    if llm.n_gpu_layers == n_gpu_layers || path.as_os_str().is_empty() {
        return true; // already at target (or no path to reload from)
    }
    let n_ctx = llm.n_ctx;
    let vocab_only = llm.vocab_only;
    let from = llm.n_gpu_layers;
    tracing::info!(
        "Game-aware GPU: reloading {:?} (n_gpu_layers {} -> {})",
        path,
        from,
        n_gpu_layers
    );
    match llm
        .swap_model(&path, Some(n_ctx), Some(n_gpu_layers), Some(vocab_only))
        .await
    {
        Ok(()) => {
            tracing::info!("Game-aware GPU: reloaded (n_gpu_layers={})", n_gpu_layers);
            // Nạp lại đã xoá KV cache; làm nóng lại để lượt kế tiếp không nguội.
            warm_up_router_prefix(llm).await;
        }
        Err(e) => tracing::error!("Game-aware GPU reload failed: {}", e),
    }
    true
}

/// Ghi một dòng `turn_telemetry` bất đồng bộ; lỗi ghi chỉ cảnh báo.
fn spawn_chat_telemetry(db: &db::DatabasePool, record: db::TurnTelemetryRecord) {
    let db = db.clone();
    tokio::spawn(async move {
        if let Err(e) = db
            .spawn_writer(move |conn| db::record_turn_telemetry(conn, &record))
            .await
        {
            tracing::warn!("Failed to record turn telemetry: {e}");
        }
    });
}

/// Log `dropped_slice_ids` và `n_ctx` của lượt chat (N10b). Đo lại ngân sách
/// bằng đúng bộ dựng/tokenizer mà engine dùng; lỗi đo chỉ bỏ qua dòng log,
/// không ảnh hưởng lượt sinh.
fn log_chat_prompt_budget(
    manager: &llm::engine::LlamaRouterManager,
    slices: &[llm::PromptSlice],
    selection: &llm::prompt::dynamic_prompt::PromptSelection,
) {
    use llm::prompt::dynamic_prompt::{ContextTokenBudget, DynamicPromptAssembler};
    let Some(engine) = manager.engine.as_ref() else {
        return;
    };
    let Ok(budget) = ContextTokenBudget::new(manager.n_ctx, llm::engine::RESERVE_FOR_COMPLETION)
    else {
        return;
    };
    let compiled = DynamicPromptAssembler::compile_exact_budgeted_prompt(
        slices,
        selection,
        &budget,
        llm::prompt::compile_prompt,
        |prompt| {
            engine
                .model
                .str_to_token(prompt, llama_cpp_2::model::AddBos::Always)
                .map(|tokens| tokens.len())
                .map_err(|_| "Token measurement failed".to_string())
        },
    );
    if let Ok(compiled) = compiled {
        tracing::info!(
            dropped_slice_ids = ?compiled.dropped_slice_ids,
            n_ctx = manager.n_ctx,
            "chat prompt budget"
        );
    }
}

/// N2-T2: Phân loại độ khó đường chat; dùng lại `embedder` có sẵn nếu đã nạp
/// (tương tự đường thoại ở `agent::graph::pipeline`), còn `None` giữ nguyên heuristic cũ.
pub fn phan_loai_do_kho_chat(
    text: &str,
    embedder: Option<&dyn llm::tool_calling::ToolEmbedder>,
) -> agent::graph::DoKho {
    agent::graph::phan_loai_do_kho_with_embedder(text, embedder)
}

/// Tham số sinh của một lượt `chat:completion` sau khi phân giải theo thứ tự:
/// payload yêu cầu → `LivaConfig` (`data/liva-config.json`, khối `ai`) → hằng mặc định.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChatGenerationParams {
    pub temperature: f32,
    pub top_p: f32,
    pub max_tokens: Option<usize>,
}

fn parse_valid_temperature(value: &serde_json::Value) -> Option<f32> {
    let v = value.as_f64()?;
    if v.is_finite() && (0.0..=2.0).contains(&v) {
        Some(v as f32)
    } else {
        None
    }
}

fn parse_valid_top_p(value: &serde_json::Value) -> Option<f32> {
    let v = value.as_f64()?;
    if v.is_finite() && v > 0.0 && v <= 1.0 {
        Some(v as f32)
    } else {
        None
    }
}

fn parse_valid_max_tokens(value: &serde_json::Value) -> Option<usize> {
    let n = value.as_u64()?;
    let n = usize::try_from(n).ok()?;
    (n > 0).then_some(n)
}

/// Phân giải `(temperature, top_p, max_tokens)` từ `payload` và JSON `LivaConfig` (nếu có).
///
/// Thứ tự ưu tiên cho từng trường độc lập:
/// 1. Giá trị hợp lệ trong `payload` (`temperature`, `top_p`/`topP`, `max_tokens`/`maxTokens`).
/// 2. Giá trị hợp lệ trong `config["ai"]` (`temperature`, `topP`/`top_p`, `maxTokens`/`max_tokens`).
/// 3. Hằng mặc định (`TEMP_DEFAULT = 0.7`, `TOP_P_DEFAULT = 0.9`, `max_tokens = None`).
pub fn resolve_chat_generation_params_from_config(
    payload: &serde_json::Value,
    config: Option<&serde_json::Value>,
) -> ChatGenerationParams {
    let ai = config.and_then(|c| c.get("ai"));

    let temperature = payload
        .get("temperature")
        .and_then(parse_valid_temperature)
        .or_else(|| {
            ai.and_then(|a| a.get("temperature"))
                .and_then(parse_valid_temperature)
        })
        .unwrap_or(llm::persona::TEMP_DEFAULT);

    let top_p = payload
        .get("top_p")
        .and_then(parse_valid_top_p)
        .or_else(|| payload.get("topP").and_then(parse_valid_top_p))
        .or_else(|| {
            ai.and_then(|a| {
                a.get("topP")
                    .and_then(parse_valid_top_p)
                    .or_else(|| a.get("top_p").and_then(parse_valid_top_p))
            })
        })
        .unwrap_or(llm::persona::TOP_P_DEFAULT);

    let max_tokens = payload
        .get("max_tokens")
        .and_then(parse_valid_max_tokens)
        .or_else(|| payload.get("maxTokens").and_then(parse_valid_max_tokens))
        .or_else(|| {
            ai.and_then(|a| {
                a.get("maxTokens")
                    .and_then(parse_valid_max_tokens)
                    .or_else(|| a.get("max_tokens").and_then(parse_valid_max_tokens))
            })
        });

    ChatGenerationParams {
        temperature,
        top_p,
        max_tokens,
    }
}

/// Đọc `LivaConfig` tại `config_path` (nếu thiếu hoặc hỏng JSON thì coi như không có config)
/// rồi gọi [`resolve_chat_generation_params_from_config`].
pub fn resolve_chat_generation_params_at(
    payload: &serde_json::Value,
    config_path: &std::path::Path,
) -> ChatGenerationParams {
    let config = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    resolve_chat_generation_params_from_config(payload, config.as_ref())
}

/// Giới hạn phần lịch sử đứng trước tin `user` mới nhất trong mảng `messages` của
/// `chat:completion` còn tối đa `max_prior_messages` tin không phải `system` (mặc định
/// từ [`agent::state::max_history_messages`] = `20` tin ≈ `10` lượt hỏi–đáp).
///
/// - Chỉ giữ tin `system` đầu tiên (nếu có), bỏ các tin `system` lặp lại.
/// - Nếu lịch sử vượt trần, giữ `max_prior_messages` tin gần nhất rồi căn đầu lịch sử
///   vào đúng ranh giới tin `user` đầu tiên để không để lơ lửng tin `assistant` mồ côi.
/// - Luôn giữ nguyên tin `user` cuối cùng và mọi tin sau nó; trả về `(messages, latest_user_idx)`.
pub fn cap_chat_history_messages(
    raw_messages: Vec<llm::ChatMessage>,
    max_prior_messages: usize,
) -> Result<(Vec<llm::ChatMessage>, usize), String> {
    let latest_user_idx = raw_messages
        .iter()
        .rposition(|m| m.role == "user")
        .ok_or_else(|| "No user message in conversation".to_string())?;

    let mut first_system: Option<llm::ChatMessage> = None;
    let mut prior: Vec<llm::ChatMessage> = Vec::new();
    let mut tail: Vec<llm::ChatMessage> = Vec::new();

    for (idx, msg) in raw_messages.into_iter().enumerate() {
        if msg.role == "system" {
            if first_system.is_none() {
                first_system = Some(msg);
            }
            continue;
        }
        if idx < latest_user_idx {
            prior.push(msg);
        } else {
            tail.push(msg);
        }
    }

    if max_prior_messages == 0 {
        prior.clear();
    } else if prior.len() > max_prior_messages {
        let drop_count = prior.len() - max_prior_messages;
        prior.drain(..drop_count);
        if let Some(first_user) = prior.iter().position(|m| m.role == "user") {
            if first_user > 0 {
                prior.drain(..first_user);
            }
        } else {
            prior.clear();
        }
    }

    let mut out =
        Vec::with_capacity(usize::from(first_system.is_some()) + prior.len() + tail.len());
    if let Some(sys) = first_system {
        out.push(sys);
    }
    out.extend(prior);
    let new_latest_user_idx = out.len();
    out.extend(tail);
    Ok((out, new_latest_user_idx))
}

/// Điểm vào đường chữ kèm [`Principal`] tường minh của chủ thể lượt (N2-T4a / K276).
/// Lược đồ công cụ (khi `LIVA_TOOL_CALLING=1`) đi qua `DynamicToolPruner::prune_tools`
/// theo đúng `principal` để tránh lộ công cụ chỉ dành cho chủ sang Telegram/OpenAI.
pub async fn handle_chat_completion_for_principal(
    state: Arc<AppState>,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
    memory_scope: agent::graph::ConversationMemoryScope,
    entry_path: &'static str,
    principal: Principal,
) -> Result<serde_json::Value, String> {
    let config_path = paths::config_file_path();
    handle_chat_completion_for_principal_with_config_path(
        state,
        payload,
        tx,
        req_id,
        memory_scope,
        entry_path,
        principal,
        &config_path,
    )
    .await
}

/// Điểm vào chung của đường chữ. `entry_path` là một trong
/// `turn_record::{CHAT,TELEGRAM,OPENAI}_ENTRY_PATH`; được ghi vào cả
/// `turn_telemetry` lẫn `turn_ledger`. Chủ thể mặc định suy ra fail-closed
/// qua [`DynamicToolPruner::principal_for_entry_path`].
pub async fn handle_chat_completion_scoped(
    state: Arc<AppState>,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
    memory_scope: agent::graph::ConversationMemoryScope,
    entry_path: &'static str,
) -> Result<serde_json::Value, String> {
    let config_path = paths::config_file_path();
    handle_chat_completion_scoped_with_config_path(
        state,
        payload,
        tx,
        req_id,
        memory_scope,
        entry_path,
        &config_path,
    )
    .await
}

pub(crate) async fn handle_chat_completion_scoped_with_config_path(
    state: Arc<AppState>,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
    memory_scope: agent::graph::ConversationMemoryScope,
    entry_path: &'static str,
    config_path: &std::path::Path,
) -> Result<serde_json::Value, String> {
    let principal = DynamicToolPruner::principal_for_entry_path(entry_path);
    handle_chat_completion_for_principal_with_config_path(
        state,
        payload,
        tx,
        req_id,
        memory_scope,
        entry_path,
        principal,
        config_path,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_chat_completion_for_principal_with_config_path(
    state: Arc<AppState>,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
    memory_scope: agent::graph::ConversationMemoryScope,
    entry_path: &'static str,
    principal: Principal,
    config_path: &std::path::Path,
) -> Result<serde_json::Value, String> {
    use agent::graph::partial_reply_for_ledger;
    use agent::graph::turn_record::{
        ChatTurnGuard, chat_close, chat_close_with_partial, classify_error,
    };
    use db::turn_ledger::TurnOutcome;

    let raw_messages_val = payload["messages"]
        .as_array()
        .ok_or_else(|| "Missing or invalid 'messages' array".to_string())?;

    let mut raw_messages = Vec::with_capacity(raw_messages_val.len());
    for value in raw_messages_val {
        let message: llm::ChatMessage = serde_json::from_value(value.clone())
            .map_err(|e| format!("Invalid message object: {e}"))?;
        raw_messages.push(message);
    }

    let (raw_messages, latest_user_idx) =
        cap_chat_history_messages(raw_messages, agent::state::max_history_messages())?;

    let last_user_text = raw_messages[latest_user_idx].content.clone();

    // Thiết kế A (N10b) + N2-T4a (K276): persona (+ lược đồ tool đã lọc theo
    // `Principal` qua `DynamicToolPruner::prune_tools` nếu bật `LIVA_TOOL_CALLING`)
    // đứng đầu và ổn định giữa các lượt; khi cờ tắt (mặc định `QD-U12-GIU-TAT`)
    // trả thẳng `None`, giữ nguyên 100% hành vi.
    let tools_schema = if llm::tool_calling::enabled() {
        let catalog_tools: Vec<crate::llm::tool_calling::CatalogTool> = state
            .mcp_server
            .list_tools()
            .tools
            .into_iter()
            .map(|t| crate::llm::tool_calling::CatalogTool {
                server: "native".into(),
                name: t.name,
                description: t.description,
                input_schema: serde_json::to_value(&t.input_schema).unwrap_or_default(),
                embed_extra: String::new(),
            })
            .collect();
        DynamicToolPruner::build_compact_schema(&catalog_tools, &principal, true)
    } else {
        None
    };
    let memories =
        agent::graph::recall_context_scoped(&state, &last_user_text, &memory_scope).await;
    let llm::prompt::chat_prompt::ChatPromptSlices {
        slices: mut prompt_slices,
        selection: mut prompt_selection,
    } = llm::prompt::chat_prompt::build_chat_prompt_slices(
        raw_messages,
        latest_user_idx,
        memories.as_deref(),
        tools_schema,
    );

    let gen_params = resolve_chat_generation_params_at(&payload, config_path);
    let temperature = gen_params.temperature;
    let top_p = gen_params.top_p;
    let stream = payload["stream"].as_bool().unwrap_or(false);

    // U22: Active Recall (Spaced Retrieval) can thiệp trước khi gọi LLM (0 token cost).
    let session_id = format!(
        "{}:{}",
        memory_scope.storage_domain(),
        memory_scope.storage_category()
    );
    if let Some(recall_reply) = state.active_recall.try_intercept_turn(
        &last_user_text,
        &session_id,
        &state.db,
        &state.crypto,
    ) {
        if let (true, Some(tx_chan), Some(req_id_str)) = (stream, tx, req_id) {
            let chunk_response = IpcTokenChunkRef {
                id: &req_id_str,
                status: "ok",
                data: IpcTokenChunkData {
                    token: &recall_reply,
                    text_chunk: &recall_reply,
                    done: false,
                    is_thought: false,
                },
            };
            let _ = crate::llm::nen_sinh_tiep_async(&tx_chan, &chunk_response).await;
            let done_chunk = IpcTokenChunkRef {
                id: &req_id_str,
                status: "ok",
                data: IpcTokenChunkData {
                    token: "",
                    text_chunk: "",
                    done: true,
                    is_thought: false,
                },
            };
            let _ = crate::llm::nen_sinh_tiep_async(&tx_chan, &done_chunk).await;
        }
        return Ok(serde_json::json!({ "text": recall_reply }));
    }

    // Từ đây chắc chắn có lượt sinh: mở dòng sổ. Đường active-recall ở trên trả
    // lời không qua LLM (0 token) nên không mở lượt. Mọi lối thoát bên dưới
    // phải `finish`; guard bị drop sót sẽ tự đóng thành `aborted`.
    let turn_guard = ChatTurnGuard::open(&state.db, entry_path);

    let router = match state.llm.require_router() {
        Ok(router) => router,
        Err(err) => {
            turn_guard.finish(chat_close(
                TurnOutcome::Error,
                Some(classify_error(&err)),
                "",
                None,
            ));
            return Err(err);
        }
    };
    let do_kho = phan_loai_do_kho_chat(
        &last_user_text,
        state
            .embedder
            .as_deref()
            .map(|e| e as &dyn llm::tool_calling::ToolEmbedder),
    );

    let start_instant = std::time::Instant::now();
    let (model_tx, model_rx) = tokio::sync::oneshot::channel();
    // Vé huỷ theo lượt: cấp trước khi chạy công cụ và trước khi chờ khoá engine.
    let turn_ticket = llm::engine::issue_turn_ticket();

    let tool_event_tx = tx.as_ref().filter(|_| stream);
    if let Some(ket_qua) = llm::tool_calling::weather_for_typed_turn(
        &state,
        &last_user_text,
        &principal,
        tool_event_tx,
    )
    .await
    {
        llm::prompt::chat_prompt::push_tool_result(
            &mut prompt_slices,
            &mut prompt_selection,
            ket_qua,
        );
    }

    // Sinh trên luồng blocking, giữ khoá engine suốt lượt: `generate_budgeted_completion_from_slices_dual_channel`
    // cắt prompt theo ngân sách context (thay vì để llama.cpp từ chối prompt quá dài)
    // và trả số token thật cho telemetry. Callback stream chạy trên luồng này nên
    // `blocking_send` trong `CompletionStream` là hợp lệ.
    let done_tx = if stream { tx.clone() } else { None };
    let done_req_id = if stream { req_id.clone() } else { None };
    let slices_for_inference = prompt_slices;
    let selection_for_inference = prompt_selection;
    // N14 / K264: Trần token sinh lấy từ payload (`max_tokens`/`maxTokens`), nếu thiếu
    // đọc từ `LivaConfig` (`ai.maxTokens`), chỉ về `None` khi cả hai đều thiếu hoặc sai.
    let request_cap = gen_params.max_tokens;
    let completion_res = tokio::task::spawn_blocking(move || {
        let _ticket_scope = llm::engine::adopt_turn_ticket(turn_ticket);
        let mut llm_manager = router.blocking_lock();
        // U14: Tự động tráo đổi router <-> expert model theo do_kho và chính sách chống dao động
        // Thực hiện NGAY trong khi đang giữ lock, loại bỏ hoàn toàn race condition check-then-act.
        if let Err(e) = llm_manager.maybe_auto_swap_blocking(do_kho) {
            tracing::warn!("[AutoSwap] Tráo model thất bại, dùng model hiện có nếu còn: {e}");
        }
        let _ = model_tx.send(llm_manager.current_model_path.to_string_lossy().to_string());
        log_chat_prompt_budget(
            &llm_manager,
            &slices_for_inference,
            &selection_for_inference,
        );
        let mut partial_buf = String::new();
        let mut partial_chars: usize = 0;
        let result = if stream {
            match (tx, req_id) {
                (Some(tx_inner), Some(req_id_inner)) => {
                    let mut stream_state = llm::engine::CompletionStream::new(&tx_inner);
                    // N14: Đặt trần token sinh từ request ngay trước khi gọi generate.
                    llm_manager.request_max_tokens = request_cap;
                    let completion = llm_manager
                        .generate_budgeted_completion_from_slices_dual_channel(
                            &slices_for_inference,
                            &selection_for_inference,
                            temperature,
                            top_p,
                            |piece, is_thought| {
                                let chunk_response = IpcTokenChunkRef {
                                    id: &req_id_inner,
                                    status: "ok",
                                    data: IpcTokenChunkData {
                                        token: piece,
                                        text_chunk: piece,
                                        done: false,
                                        is_thought,
                                    },
                                };
                                let keep_going = stream_state.forward(piece, &chunk_response);
                                if keep_going {
                                    push_partial_reply_piece(
                                        &mut partial_buf,
                                        &mut partial_chars,
                                        piece,
                                        is_thought,
                                    );
                                }
                                keep_going
                            },
                        );
                    stream_state.finish(completion)
                }
                (None, _) => Err("IPC output channel missing for streaming".to_string()),
                (Some(_), None) => Err("Request ID missing for streaming".to_string()),
            }
        } else {
            llm_manager.request_max_tokens = request_cap;
            llm_manager.generate_budgeted_completion_from_slices_dual_channel(
                &slices_for_inference,
                &selection_for_inference,
                temperature,
                top_p,
                |piece, is_thought| {
                    if llm::engine::is_cancel_requested() {
                        false
                    } else {
                        push_partial_reply_piece(
                            &mut partial_buf,
                            &mut partial_chars,
                            piece,
                            is_thought,
                        );
                        true
                    }
                },
            )
        };
        // N14: dù lượt sinh có dừng sớm bằng lỗi, không để trần của request này rò sang người gọi sau.
        llm_manager.request_max_tokens = None;
        (result, partial_buf)
    })
    .await;

    if let (Ok((Ok(_), _)), Some(tx_chan), Some(req_id_str)) =
        (&completion_res, &done_tx, &done_req_id)
    {
        let done_chunk = IpcTokenChunkRef {
            id: req_id_str,
            status: "ok",
            data: IpcTokenChunkData {
                token: "",
                text_chunk: "",
                done: true,
                is_thought: false,
            },
        };
        let _ = crate::llm::nen_sinh_tiep_async(tx_chan, &done_chunk).await;
    }

    let model_id = model_rx.await.unwrap_or_default();
    let latency_ms = start_instant.elapsed().as_millis() as i64;
    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let completion_output = match completion_res {
        Ok((Ok(out), partial_buf)) => {
            // Không stream: huỷ theo vé làm callback dừng sớm và engine vẫn trả
            // `Ok`, nên phải kiểm vé/`CallbackStopped` để sổ ghi `aborted`.
            let aborted = llm::engine::is_ticket_cancelled(turn_ticket)
                || out.stop_reason == llm::engine::StopReason::CallbackStopped;
            let outcome = if aborted {
                TurnOutcome::Aborted
            } else if out.stop_reason == llm::engine::StopReason::MaxTokens {
                TurnOutcome::MaxTokens
            } else {
                TurnOutcome::Completed
            };
            // Đường chữ không mang chuỗi lỗi khi huỷ theo vé, nên nhãn mặc định
            // là `user_cancelled`; lượt `Completed`/`MaxTokens` giữ `err_kind` và
            // `partial_reply` rỗng.
            let abort_kind = aborted.then(|| text_abort_err_kind(None));
            let partial_enc = if aborted {
                let partial_src = if !partial_buf.trim().is_empty() {
                    partial_buf.as_str()
                } else {
                    out.text.as_str()
                };
                partial_reply_for_ledger(&state.crypto, partial_src)
            } else {
                None
            };
            turn_guard.finish(chat_close_with_partial(
                outcome,
                abort_kind,
                &model_id,
                Some(&out),
                partial_enc,
            ));
            spawn_chat_telemetry(
                &state.db,
                db::TurnTelemetryRecord {
                    id: None,
                    event_id: None,
                    ts: now_ts,
                    entry_path: entry_path.to_string(),
                    model_id: model_id.clone(),
                    prompt_tokens: out.prompt_tokens as i64,
                    completion_tokens: out.completion_tokens as i64,
                    latency_ms,
                    outcome: if aborted { "aborted" } else { "ok" }.to_string(),
                    err_kind: abort_kind.map(str::to_string),
                },
            );
            out
        }
        Ok((Err(err), partial_buf)) => {
            // Lượt bị huỷ theo vé hoặc đóng kênh stream riêng (Telegram/OpenAI hết
            // ngân sách thời gian, client ngắt SSE) là "aborted", không lẫn với lỗi thật.
            let stream_cancelled = err.starts_with(llm::engine::ERR_LLM_STREAM_CANCELLED_PREFIX);
            let abort_kind = (llm::engine::is_ticket_cancelled(turn_ticket) || stream_cancelled)
                .then(|| text_abort_err_kind(Some(&err)));
            let close = match abort_kind {
                Some(kind) => {
                    let partial_enc = partial_reply_for_ledger(&state.crypto, &partial_buf);
                    chat_close_with_partial(
                        TurnOutcome::Aborted,
                        Some(kind),
                        &model_id,
                        None,
                        partial_enc,
                    )
                }
                None => chat_close(
                    TurnOutcome::Error,
                    Some(classify_error(&err)),
                    &model_id,
                    None,
                ),
            };
            turn_guard.finish(close);
            let (outcome, err_kind) = err_turn_outcome(abort_kind);
            spawn_chat_telemetry(
                &state.db,
                db::TurnTelemetryRecord {
                    id: None,
                    event_id: None,
                    ts: now_ts,
                    entry_path: entry_path.to_string(),
                    model_id,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    latency_ms,
                    outcome: outcome.to_string(),
                    err_kind: err_kind.map(str::to_string),
                },
            );
            return Err(err);
        }
        Err(e) => {
            turn_guard.finish(chat_close(
                TurnOutcome::Error,
                Some("panic"),
                &model_id,
                None,
            ));
            spawn_chat_telemetry(
                &state.db,
                db::TurnTelemetryRecord {
                    id: None,
                    event_id: None,
                    ts: now_ts,
                    entry_path: entry_path.to_string(),
                    model_id,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    latency_ms,
                    outcome: "err".to_string(),
                    err_kind: Some(format!("panic: {e}")),
                },
            );
            return Err(format!("Blocking task panicked: {e}"));
        }
    };

    agent::graph::persist_turn_scoped(
        &state,
        &last_user_text,
        &completion_output.text,
        &memory_scope,
    )
    .await;

    Ok(serde_json::json!({
        "text": completion_output.text,
        "done": true,
        "stop_reason": serde_json::to_value(&completion_output.stop_reason)
            .unwrap_or(serde_json::Value::Null),
        "usage": {
            "prompt_tokens": completion_output.prompt_tokens,
            "completion_tokens": completion_output.completion_tokens,
            "total_tokens": completion_output.prompt_tokens + completion_output.completion_tokens
        }
    }))
}

fn parse_untrusted_memory_search_filter(
    payload: &serde_json::Value,
) -> Result<db::MetadataFilter, String> {
    let filter_value = payload
        .get("filter")
        .filter(|value| !value.is_null())
        .ok_or_else(|| {
            "`memory:search_hybrid` requires explicit non-conversation `filter.type`; \
             conversation_turn requires authenticated owner scope"
                .to_string()
        })?;
    let filter: db::MetadataFilter = serde_json::from_value(filter_value.clone())
        .map_err(|error| format!("Invalid filter: {error}"))?;

    match filter.r#type.as_deref().map(str::trim) {
        Some(memory_type)
            if !memory_type.is_empty()
                && !memory_type.eq_ignore_ascii_case("conversation_turn") =>
        {
            Ok(filter)
        }
        _ => Err(
            "`memory:search_hybrid` cannot query conversation_turn without authenticated owner \
             scope; provide an explicit non-conversation `filter.type`"
                .to_string(),
        ),
    }
}

pub async fn handle_command_as(
    principal: CommandPrincipal,
    state: Arc<AppState>,
    command: &str,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
) -> Result<serde_json::Value, String> {
    authorize_command(principal, command)?;
    handle_command_with_principal(
        DynamicToolPruner::principal_from_command_principal(principal),
        state,
        command,
        payload,
        tx,
        req_id,
    )
    .await
}

pub async fn handle_command(
    state: Arc<AppState>,
    command: &str,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
) -> Result<serde_json::Value, String> {
    handle_command_with_principal(Principal::Owner, state, command, payload, tx, req_id).await
}

async fn handle_command_with_principal(
    turn_principal: Principal,
    state: Arc<AppState>,
    command: &str,
    payload: serde_json::Value,
    tx: Option<tokio::sync::mpsc::Sender<String>>,
    req_id: Option<String>,
) -> Result<serde_json::Value, String> {
    // Định tuyến theo MIỀN trước khi vào `match` phẳng. Miền nào đã tách thì
    // thêm lệnh mới cho nó chỉ đụng đúng file của miền đó — xem `commands/mod.rs`.
    if let Some(verb) = command.strip_prefix("vision:") {
        return commands::vision::handle(state, verb, payload).await;
    }
    if let Some(verb) = command.strip_prefix("voice:") {
        return commands::voice::handle(state, verb, payload).await;
    }
    // Cổng đồng ý U20. Nằm ở đây, trong build MẶC ĐỊNH — không phải sau
    // `experimental` như `passive/`: một cổng chỉ tồn tại ở build thử nghiệm thì
    // không chặn được gì trong bản giao cho người dùng.
    if let Some(verb) = command.strip_prefix("consent:") {
        return commands::consent::handle(state, verb, payload).await;
    }
    if let Some(verb) = command.strip_prefix("diagnostics:") {
        return commands::diagnostics::handle(verb).await;
    }
    // CUA desktop automation monitoring and control
    if let Some(verb) = command.strip_prefix("cua:") {
        return commands::cua::handle(state, verb, payload).await;
    }
    // Body Link v1 ("Lyra trong cốc") — vòng đời, ghép đôi & trạng thái
    if let Some(verb) = command.strip_prefix("cup:") {
        return commands::cup::handle(state, verb, payload).await;
    }
    if command == "audio_play_started" || command == "audio_play_finished" {
        return Ok(serde_json::json!({ "status": "ok" }));
    }
    // Miền cấu hình/trạng thái dùng tên PHẲNG (`ping`, `get_config`, …) do UI
    // đặt từ thời kiến trúc Node.js, nên hỏi module thay vì cắt tiền tố — đổi
    // tên chúng sẽ phá hợp đồng với client đang chạy.
    if commands::config::owns(command) {
        return commands::config::handle(state, command, payload).await;
    }
    if commands::task::owns(command) {
        return commands::task::handle(state, command, payload).await;
    }
    // Hai miền nhận `tx`/`req_id` vì cả hai đều stream: `llm` đẩy từng mẩu chữ
    // trong lúc sinh, `setup` đẩy tiến độ tải model (3,7 GB — không có tiến độ
    // thì người dùng không phân biệt được "đang tải" với "treo").
    if commands::llm::owns(command) {
        return commands::llm::handle_for_principal(
            state,
            command,
            payload,
            tx,
            req_id,
            turn_principal,
        )
        .await;
    }
    if commands::setup::owns(command) {
        return commands::setup::handle(state, command, payload, tx, req_id).await;
    }
    if commands::memory::owns(command) {
        return commands::memory::handle(state, command, payload).await;
    }
    if commands::integrations::owns(command) {
        return commands::integrations::handle(state, command, payload).await;
    }
    if commands::reports::owns(command) {
        return commands::reports::handle(state, command, payload).await;
    }
    if commands::messaging::owns(command) {
        return commands::messaging::handle(state, command, payload).await;
    }
    if commands::smart_drive::owns(command) {
        return commands::smart_drive::handle(state, command, payload).await;
    }
    if commands::skill_store::owns(command) {
        return commands::skill_store::handle(state, command, payload).await;
    }

    if commands::mcp::owns(command) {
        return commands::mcp::handle(state, command, payload).await;
    }

    Err(format!("Unknown command: {}", command))
}

/// N13 (đuôi): gom mẩu văn bản hiển thị (`!is_thought`) cho cột `turn_ledger.partial_reply`
/// của đường chữ, chặn sớm ở trần [`agent::graph::heard_reply::MAX_PARTIAL_REPLY_CHARS`] ký tự
/// để bộ đệm trong luồng sinh không phình vô hạn. Phần suy nghĩ ẩn (`is_thought = true`) luôn bỏ qua.
fn push_partial_reply_piece(
    buf: &mut String,
    char_count: &mut usize,
    piece: &str,
    is_thought: bool,
) {
    if is_thought || piece.is_empty() {
        return;
    }
    let limit = agent::graph::MAX_PARTIAL_REPLY_CHARS;
    if *char_count >= limit {
        return;
    }
    let remaining = limit - *char_count;
    for ch in piece.chars().take(remaining) {
        buf.push(ch);
        *char_count += 1;
    }
}

/// Telemetry cho lượt chat lỗi: huỷ theo vé → ("aborted", nhãn lý do huỷ); lỗi
/// thật → ("err", "llm_error"). Nhãn suy ra từ trạng thái huỷ lúc xử lý lỗi,
/// không từ nguyên nhân lỗi (hiếm khi lệch).
fn err_turn_outcome(abort_kind: Option<&'static str>) -> (&'static str, Option<&'static str>) {
    match abort_kind {
        Some(kind) => ("aborted", Some(kind)),
        None => ("err", Some("llm_error")),
    }
}

/// Nhãn lý do huỷ cho đường chữ: giữ đúng nhãn nếu chuỗi lỗi mang lý do huỷ
/// thuộc [`db::turn_ledger::ABORT_ERR_KINDS`]; mọi trường hợp khác trả
/// `"user_cancelled"`. Mặc định này đúng vì ở đường chữ chỉ lệnh huỷ của
/// người dùng (`commands::llm` gọi `request_cancel`) tạo ra lượt bị huỷ.
fn text_abort_err_kind(err: Option<&str>) -> &'static str {
    use agent::graph::turn_record::classify_error;
    use db::turn_ledger::ABORT_ERR_KINDS;
    match err {
        Some(err) => {
            let kind = classify_error(err);
            if ABORT_ERR_KINDS.contains(&kind) {
                kind
            } else {
                "user_cancelled"
            }
        }
        None => "user_cancelled",
    }
}

#[cfg(test)]
mod lib_tests;

#[cfg(test)]
mod cancel_outcome_tests {
    use super::{err_turn_outcome, text_abort_err_kind};
    use crate::agent::graph::turn_record::{ChatTurnGuard, chat_close};
    use crate::db::DatabasePool;
    use crate::db::turn_ledger::{ABORT_ERR_KINDS, TurnOutcome};

    #[test]
    fn cancel_outcome_aborted_vs_err() {
        assert_eq!(
            err_turn_outcome(Some("user_cancelled")),
            ("aborted", Some("user_cancelled"))
        );
        assert_eq!(err_turn_outcome(None), ("err", Some("llm_error")));
    }

    /// (a) Ba chuỗi lỗi mẫu (lấy từ `classify_error`) cho ra ba nhãn khác nhau.
    #[test]
    fn text_abort_err_kind_ba_chuoi_mau() {
        assert_eq!(
            text_abort_err_kind(Some("LLM stream aborted: session cancelled")),
            "session_cancelled"
        );
        assert_eq!(
            text_abort_err_kind(Some("LLM generation cancelled: requested by user")),
            "user_cancelled"
        );
        assert_eq!(
            text_abort_err_kind(Some("LLM cancelled before lock")),
            "cancelled_before_generation"
        );
    }

    /// (b) Không có chuỗi lỗi hoặc chuỗi lạ → `user_cancelled`.
    #[test]
    fn text_abort_err_kind_mac_dinh_user_cancelled() {
        assert_eq!(text_abort_err_kind(None), "user_cancelled");
        assert_eq!(text_abort_err_kind(Some("decode failed")), "user_cancelled");
    }

    /// (c) Mọi giá trị hàm trả đều thuộc tập đóng `ABORT_ERR_KINDS`.
    #[test]
    fn text_abort_err_kind_luon_thuoc_tap_dong() {
        for err in [
            None,
            Some("LLM stream aborted: session cancelled"),
            Some("LLM generation cancelled: requested by user"),
            Some("LLM cancelled before lock"),
            Some("decode failed"),
        ] {
            assert!(
                ABORT_ERR_KINDS.contains(&text_abort_err_kind(err)),
                "{err:?} phải cho nhãn thuộc ABORT_ERR_KINDS"
            );
        }
    }

    /// (d) Ghi một lượt đường chữ bị huỷ vào DB rồi đọc lại `err_kind` từ
    /// `turn_ledger`, dùng `ChatTurnGuard::open` + `finish(chat_close(...))`.
    #[tokio::test]
    async fn luot_duong_chu_bi_huy_giu_err_kind_trong_ledger() {
        let db = DatabasePool::new_in_memory().expect("db");
        let guard = ChatTurnGuard::open(&db, crate::agent::graph::turn_record::CHAT_ENTRY_PATH);
        guard.finish(chat_close(
            TurnOutcome::Aborted,
            Some(text_abort_err_kind(None)),
            "m.gguf",
            None,
        ));

        // `finish` ghi qua tác vụ nền; chờ tới khi dòng được đóng (outcome khác NULL).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let row = loop {
            let row: Option<(Option<String>, Option<String>)> = db
                .spawn_writer(|conn| {
                    Ok(conn
                        .query_row(
                            "SELECT outcome, err_kind FROM turn_ledger \
                             ORDER BY started_at DESC LIMIT 1",
                            [],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .ok())
                })
                .await
                .expect("query");
            match row {
                Some((Some(outcome), err_kind)) => break (outcome, err_kind),
                _ if std::time::Instant::now() >= deadline => {
                    panic!("lượt đường chữ chưa được đóng trong 5s")
                }
                _ => tokio::time::sleep(std::time::Duration::from_millis(10)).await,
            }
        };
        assert_eq!(
            row,
            ("aborted".to_string(), Some("user_cancelled".to_string()))
        );
    }
}
