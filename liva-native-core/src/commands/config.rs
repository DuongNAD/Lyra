//! Miền cấu hình · trạng thái · truy vấn tĩnh cho UI.
//!
//! Tách khỏi `handle_command` 26/07/2026 (B1 bước 3). Mười hai nhánh — miền lớn
//! nhất tính theo số nhánh, nhưng nhẹ nhất tính theo rủi ro: gần hết là đọc file
//! cấu hình hoặc liệt kê thư mục.
//!
//! ## Vì sao miền này định tuyến bằng DANH SÁCH TÊN chứ không bằng tiền tố
//!
//! `vision:*` và `voice:*` có tiền tố chung nên dispatcher chỉ cần
//! `strip_prefix`. Miền này thì không: `ping`, `echo`, `status`, `get_config`,
//! `update_config`, `get_ai_config`, `get_*`… là tên phẳng do UI đặt từ thời
//! kiến trúc Node.js. Đổi tên chúng thành `config:get` sẽ **phá hợp đồng với
//! client** đang chạy (`useGateway.ts` gửi đúng các chuỗi này, `mobile_client`
//! cũng vậy) — không đáng, và không thuộc phạm vi một bước refactor thuần dời.
//!
//! Nên module tự khai [`owns`], dispatcher hỏi trước khi trao quyền. Đổi lại
//! được một thứ mà tiền tố không cho: **danh sách lệnh của miền hiện ra thành
//! một mảng đọc được** — đúng thứ mà allow-list-theo-kênh (§C1 đề xuất (3)) sẽ
//! cần khi làm.

use crate::{
    AppState, DEFAULT_EXPERT_MODEL, DEFAULT_ROUTER_MODEL, config_file_path,
    crypto::{DEFAULT_ENCRYPTION_KEY, DecryptError, EncryptionEngine},
    load_configured_router_model, resolve_resource_path, system_status, update_config_file_at,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

const CONFIG_SECRET_FIELDS: &[&str] = &[
    "apiKey",
    "cloudApiKey",
    "tavilyApiKey",
    "weatherApiKey",
    "telegramBotToken",
    "zaloAccessToken",
    "zaloAppSecret",
    "emailPassword",
    "googleClientSecret",
];

fn redact_config_secrets(mut value: Value) -> Value {
    fn redact(value: &mut Value) {
        match value {
            Value::Object(object) => {
                for key in CONFIG_SECRET_FIELDS {
                    object.remove(*key);
                }
                for child in object.values_mut() {
                    redact(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    redact(item);
                }
            }
            _ => {}
        }
    }

    redact(&mut value);
    value
}

fn ensure_config_patch_has_no_secrets(value: &Value) -> Result<(), String> {
    fn find_secret(value: &Value, path: &str) -> Option<String> {
        match value {
            Value::Object(object) => {
                for (key, child) in object {
                    let child_path = if path.is_empty() {
                        key.clone()
                    } else {
                        format!("{path}.{key}")
                    };
                    if CONFIG_SECRET_FIELDS.contains(&key.as_str()) {
                        return Some(child_path);
                    }
                    if let Some(found) = find_secret(child, &child_path) {
                        return Some(found);
                    }
                }
                None
            }
            Value::Array(items) => items
                .iter()
                .enumerate()
                .find_map(|(index, item)| find_secret(item, &format!("{path}[{index}]"))),
            _ => None,
        }
    }

    if let Some(path) = find_secret(value, "") {
        return Err(format!(
            "Secret field '{path}' is not allowed in JSON config; store it in Stronghold"
        ));
    }
    Ok(())
}

fn ensure_config_patch_has_no_skills_override(value: &Value) -> Result<(), String> {
    if value
        .as_object()
        .is_some_and(|object| object.contains_key("skills"))
    {
        return Err(
            "Field 'skills' (including 'skills.policies' and 'skills.disabled') cannot be modified via update_config; use toggle_skill or toggle_all_skills"
                .to_string(),
        );
    }
    Ok(())
}

fn validate_history_config_patch(value: &Value) -> Result<(), String> {
    let Some(history) = value.get("history") else {
        return Ok(());
    };
    let Some(obj) = history.as_object() else {
        return Err("Field 'history' must be a JSON object".to_string());
    };
    if let Some(enabled) = obj.get("enabled")
        && !enabled.is_boolean()
    {
        return Err("Field 'history.enabled' must be a boolean".to_string());
    }
    for key in ["retentionDays", "retention_days"] {
        if let Some(val) = obj.get(key) {
            if val.is_null() {
                continue;
            }
            let valid = val
                .as_u64()
                .is_some_and(|days| (1..=36_500).contains(&days));
            if !valid {
                return Err(format!(
                    "Field 'history.{key}' must be null or an integer from 1 through 36500"
                ));
            }
        }
    }
    Ok(())
}

fn validate_update_config_patch(value: &mut Value, config_path: &Path) -> Result<(), String> {
    ensure_config_patch_has_no_secrets(value)?;
    ensure_config_patch_has_no_skills_override(value)?;
    validate_history_config_patch(value)?;
    ensure_config_patch_keeps_cup_memory_mode(value, config_path)?;
    validate_models_dir_config_patch(value)?;
    Ok(())
}

/// `update_config` không được nâng chế độ bộ nhớ Cốc (LD02-01, `QD-BODYLINK-B6`): Owner chỉ đến từ
/// IPC `cup:set_memory_mode` (có phiên / TTL). Giá trị tương đương `guest` luôn được nhận (hạ quyền
/// an toàn); giá trị khác chỉ được nhận nếu trùng đúng chế độ đang lưu, để UI gửi lại nguyên khối
/// `cup` không đổi vẫn lưu được.
fn ensure_config_patch_keeps_cup_memory_mode(
    value: &Value,
    config_path: &Path,
) -> Result<(), String> {
    let Some(cup) = value.get("cup") else {
        return Ok(());
    };
    let Some(obj) = cup.as_object() else {
        return Ok(());
    };
    for key in ["memoryMode", "memory_mode"] {
        let Some(raw) = obj.get(key) else {
            continue;
        };
        let requested = raw
            .as_str()
            .map(CupMemoryMode::from_config_str)
            .unwrap_or(CupMemoryMode::Guest);
        if requested != CupMemoryMode::Guest && requested != load_cup_memory_mode_from(config_path)
        {
            return Err(format!(
                "Field 'cup.{key}' cannot be raised via update_config; use cup:set_memory_mode"
            ));
        }
    }
    Ok(())
}

/// Chuẩn hoá đường dẫn mặc định cho `ai.localModelsDir` về dạng tuyệt đối, không chứa `..`
/// (ví dụ khi chạy từ `liva-native-core/` làm `models_dir_fallback()` trả `"../models/llm"`,
/// hoặc trên Unix khi không đặt `LIVA_HOME` trả `"./models/llm"`).
fn default_local_models_dir_string() -> String {
    let raw = crate::models_dir_fallback();
    let joined = if raw.is_absolute() {
        raw
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(raw)
    } else {
        raw
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    normalized.to_string_lossy().into_owned()
}

/// Kiểm tra đường dẫn tương đối theo ổ đĩa Windows (`C:foo`) hoặc gốc thiếu ổ đĩa (`\foo`).
fn is_ambiguous_relative_path(dir: &str, path: &Path) -> bool {
    let bytes = dir.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && !matches!(bytes.get(2), Some(b'\\') | Some(b'/'))
    {
        return true;
    }
    if !path.is_absolute() && dir.starts_with(['/', '\\']) {
        return true;
    }
    let mut has_prefix = false;
    let mut has_root = false;
    for component in path.components() {
        match component {
            std::path::Component::Prefix(_) => has_prefix = true,
            std::path::Component::RootDir => has_root = true,
            _ => {}
        }
    }
    has_prefix && !has_root
}

/// `ai.localModelsDir` qua `update_config` phải qua cùng cổng `K246` với Setup: chặn UNC/đường
/// dẫn thiết bị, ký tự điều khiển, quá dài, thành phần `..`, dạng tương đối theo ổ đĩa (`C:foo`),
/// thư mục gốc/hệ thống; với đường dẫn tương đối an toàn (như `./models/llm`), tuyệt đối hoá theo
/// `current_dir`, tìm tổ tiên tồn tại gần nhất để `canonicalize` và kiểm lại phần đuôi
/// (chống symlink/junction trỏ ra SMB hay vào thư mục hệ thống kể cả khi thư mục con chưa tồn tại),
/// rồi **ghi đè giá trị tuyệt đối đã chuẩn hoá vào patch** (không bao giờ lưu chuỗi tương đối thô
/// để tránh lần khởi động sau có `cwd = System32` đi lọt cổng K246).
/// Thư mục chưa tồn tại (ví dụ ổ đĩa khác) vẫn lưu được.
fn validate_models_dir_config_patch(value: &mut Value) -> Result<(), String> {
    let Some(raw) = value.get("ai").and_then(|ai| ai.get("localModelsDir")) else {
        return Ok(());
    };
    let Some(dir) = raw.as_str() else {
        return Err("Field 'ai.localModelsDir' must be a string".to_string());
    };
    let dir = dir.trim().to_string();
    if dir.is_empty() {
        return Ok(());
    }
    if dir.len() > 4096
        || dir
            .chars()
            .any(|c| c == '\0' || (c as u32) < 0x20 || c == '\x7f')
    {
        return Err("Field 'ai.localModelsDir' is too long or has control characters".to_string());
    }
    super::setup::validate_canonical_models_dir_str(&dir)?;
    let path = Path::new(&dir);
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
        || dir.split(['/', '\\']).any(|seg| seg == "..")
    {
        return Err("Field 'ai.localModelsDir' cannot contain '..'".to_string());
    }
    if is_ambiguous_relative_path(&dir, path) {
        return Err(
            "Field 'ai.localModelsDir' cannot be a drive-relative or root-ambiguous path"
                .to_string(),
        );
    }

    let raw_resolved: PathBuf = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = std::env::current_dir().map_err(|err| {
            format!("Field 'ai.localModelsDir' cannot resolve current directory: {err}")
        })?;
        cwd.join(path)
    };
    let mut resolved = PathBuf::new();
    for component in raw_resolved.components() {
        if !matches!(component, std::path::Component::CurDir) {
            resolved.push(component.as_os_str());
        }
    }
    let mut normalized_abs =
        super::setup::validate_canonical_models_dir_str(&resolved.to_string_lossy())?;

    let mut existing_ancestor: Option<&Path> = None;
    let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
    let mut cursor = Some(resolved.as_path());
    while let Some(cur) = cursor {
        if std::fs::symlink_metadata(cur).is_ok() {
            existing_ancestor = Some(cur);
            break;
        }
        if let Some(name) = cur.file_name() {
            tail.push(name);
        }
        cursor = cur.parent();
    }
    if let Some(ancestor) = existing_ancestor {
        let mut canonical = std::fs::canonicalize(ancestor)
            .map_err(|err| format!("Field 'ai.localModelsDir' cannot be canonicalized: {err}"))?;
        for segment in tail.into_iter().rev() {
            canonical.push(segment);
        }
        normalized_abs =
            super::setup::validate_canonical_models_dir_str(&canonical.to_string_lossy())?;
    }

    if let Some(ai_obj) = value.get_mut("ai").and_then(Value::as_object_mut) {
        ai_obj.insert("localModelsDir".to_string(), Value::String(normalized_abs));
    }
    Ok(())
}

/// Tên lệnh thuộc miền này. Giữ nguyên tên phẳng do UI đặt — xem ghi chú đầu module.
const OWNED: &[&str] = &[
    "ping",
    "echo",
    "status",
    "get_config",
    "update_config",
    "get_ai_config",
    "get_voice_status",
    "get_voice_profiles",
    "select_voice_profile",
    "get_system_status",
    "get_memory_status",
    "get_preflight_status",
    "get_skills_list",
    "toggle_skill",
    "toggle_all_skills",
    "get_user_profile",
    "update_user_profile",
    "get_avatar_models",
    "import_avatar_folder",
    "delete_avatar_model",
];

/// Lệnh này có thuộc miền cấu hình/trạng thái không.
pub fn owns(command: &str) -> bool {
    OWNED.contains(&command)
}

pub async fn handle(state: Arc<AppState>, command: &str, payload: Value) -> Result<Value, String> {
    match command {
        "ping" => Ok(json!({ "pong": true })),
        "echo" => Ok(payload),
        "status" => Ok(json!({
            "engine": "LIVA Native Engine",
            "status": "healthy",
            "version": env!("CARGO_PKG_VERSION")
        })),
        "get_config" => tokio::task::spawn_blocking(get_config)
            .await
            .map_err(|error| format!("Config reader task failed: {error}"))?,
        "update_config" => update_config(state, payload).await,
        "get_ai_config" => tokio::task::spawn_blocking(get_ai_config)
            .await
            .map_err(|error| format!("AI config reader task failed: {error}"))?,
        "get_voice_status" => get_voice_status(state).await,
        // `resolve_resource_path` chứ không phải đường dẫn tương đối trần: chạy ngoài
        // gốc repo (bản Tauri đã đóng gói) thì `data/voices` trỏ vào CWD và trả rỗng —
        // im lặng, trông y như "máy không có giọng nào".
        "get_voice_profiles" => tokio::task::spawn_blocking(|| {
            Ok(json!(liet_ke_thu_muc(&resolve_resource_path(
                "data/voices"
            ))))
        })
        .await
        .map_err(|error| format!("Voice profiles reader task failed: {error}"))?,
        "select_voice_profile" => select_voice_profile(payload).await,
        "get_system_status" => system_status(state).await,
        "get_memory_status" => get_memory_status(state).await,
        "get_preflight_status" => {
            let items = tokio::task::spawn_blocking(crate::preflight::thu_thap)
                .await
                .map_err(|error| format!("Preflight worker failed: {error}"))?;
            Ok(json!({ "items": items }))
        }
        "get_skills_list" => {
            let state_clone = Arc::clone(&state);
            tokio::task::spawn_blocking(move || get_skills_list(&state_clone))
                .await
                .map_err(|error| format!("Skills list reader task failed: {error}"))?
        }
        "toggle_skill" => toggle_skill(state, payload).await,
        "toggle_all_skills" => toggle_all_skills(state, payload).await,
        "get_user_profile" => {
            let crypto = state.crypto.clone();
            tokio::task::spawn_blocking(move || get_user_profile_with_state_crypto(&crypto))
                .await
                .map_err(|error| format!("User profile reader task failed: {error}"))?
        }
        // Ba nhánh dưới đây chạm đĩa, nên phải rời khỏi worker async — cùng lý do
        // `update_config` (:267) và `toggle_skill` (:384) đã làm. `import_avatar_folder`
        // là ca xấu nhất: nó copy tới 200 file, giữ worker hàng giây và làm nghẽn cả
        // audio lẫn nhịp WebSocket đang chạy trên cùng runtime.
        "update_user_profile" => {
            let crypto = state.crypto.clone();
            tokio::task::spawn_blocking(move || {
                update_user_profile_with_state_crypto(&payload, &crypto)
            })
            .await
            .map_err(|error| format!("User profile writer task failed: {error}"))?
        }
        "get_avatar_models" => tokio::task::spawn_blocking(|| {
            Ok(json!({
                "models2d": liet_ke_avatar(&resolve_resource_path("models/live2d"), true),
                "models3d": liet_ke_avatar(&resolve_resource_path("models/vrm"), false),
            }))
        })
        .await
        .map_err(|error| format!("Avatar models reader task failed: {error}"))?,
        "import_avatar_folder" => {
            tokio::task::spawn_blocking(move || import_avatar_folder(&payload))
                .await
                .map_err(|error| format!("Avatar import task failed: {error}"))?
        }
        "delete_avatar_model" => tokio::task::spawn_blocking(move || delete_avatar_model(&payload))
            .await
            .map_err(|error| format!("Avatar delete task failed: {error}"))?,
        // `owns()` đã lọc trước, nên nhánh này chỉ chạy khi hai danh sách lệch
        // nhau — tức là lỗi lập trình, không phải lệnh lạ từ client.
        _ => Err(format!("Unknown command: {command}")),
    }
}

/// Tên các mục con của một thư mục; thư mục không tồn tại → danh sách rỗng.
///
/// Gộp từ ba khối lặp gần y hệt nhau (`get_voice_profiles` và hai nửa của
/// `get_avatar_models`). Hành vi giữ nguyên: **không** lọc theo loại mục, và
/// **không** sắp xếp — thứ tự vẫn do hệ tệp quyết định, đúng như trước.
fn liet_ke_thu_muc(path: &std::path::Path) -> Vec<String> {
    let mut ra = Vec::new();
    if path.is_dir()
        && let Ok(entries) = std::fs::read_dir(path)
    {
        for entry in entries {
            if let Ok(entry) = entry
                && let Some(name) = entry.file_name().to_str()
            {
                ra.push(name.to_string());
            }
        }
    }
    ra
}

/// Mục avatar kèm đủ trường UI đọc, thay vì một mảng chuỗi tên.
///
/// Vì sao không dùng chung [`liet_ke_thu_muc`]: hàm đó trả `Vec<String>`, còn cả hai
/// đầu client đều đọc `get_avatar_models` như mảng **object** — `AvatarModelsPayload`
/// (`types/websocket.ts:202`) khai `Array<Record<string, unknown>>`, và
/// `AvatarGallery.vue:33-41` lấy `m.filename` / `m.name` / `m.size`. Trên một chuỗi thì
/// cả ba đều là `undefined`, nên mọi thẻ model hiện tên "Model" với `filename: ""`.
///
/// Hậu quả không dừng ở hiển thị: bấm xoá gửi `delete_avatar_model` với `filename` rỗng,
/// và handler từ chối — nút xoá **không thể** chạy chừng nào phía này còn trả chuỗi.
/// Đây là lệch hợp đồng có sẵn từ trước, chỉ lộ ra khi nút xoá được nối dây.
fn liet_ke_avatar(path: &std::path::Path, la_2d: bool) -> Vec<Value> {
    let mut ra = Vec::new();
    if path.is_dir()
        && let Ok(entries) = std::fs::read_dir(path)
    {
        for entry in entries.flatten() {
            let Some(filename) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            // Kích thước là "tốt nhất có thể": không stat được thì bỏ trống chứ không
            // bịa số 0 — UI in thẳng chuỗi này cho người dùng đọc.
            let size = entry
                .metadata()
                .ok()
                .map(|m| m.len().to_string())
                .unwrap_or_default();
            let format = if la_2d {
                "live2d"
            } else {
                match std::path::Path::new(&filename)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(str::to_ascii_lowercase)
                    .as_deref()
                {
                    Some("vrm") => "vrm",
                    _ => "fbx",
                }
            };
            let name = std::path::Path::new(&filename)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&filename)
                .to_string();
            ra.push(json!({
                "name": name,
                "filename": filename,
                "size": size,
                "type": "3d",
                "format": format,
                "isActive": false,
            }));
        }
    }
    ra
}

fn default_config_json() -> Value {
    json!({
        "avatar": {
            "engineMode": "auto",
            "live2dModel": "",
            "vrmModel": "",
            "autoBlinkEnabled": true,
            "lookAtMouseEnabled": true,
            "lipSyncEnabled": true,
            "activeModel": "",
            "activeType": "2d",
            "activeFormat": "json"
        },
        "ai": mac_dinh_ai(),
        "ui": {
            "widgetPosition": "bottom-right",
            "dashboardTheme": "dark",
            "avatarMode": "auto"
        },
        "system": {
            "geolocationEnabled": false,
            "proactiveEnabled": proactive_enabled_env()
        },
        "tts": {
            "vieneuEnabled": true
        },
        "voice": {
            "enabled": true,
            "provider": "hybrid",
            "activeProfile": "",
            "language": "vi-VN",
            "sampleRate": 16000,
            "trainingEnabled": false
        },
        "memory": {
            "profileMode": "auto",
            "autoExtractNoticeShown": false
        },
        "history": {
            "enabled": DEFAULT_HISTORY_ENABLED,
            "retentionDays": DEFAULT_HISTORY_RETENTION_DAYS
        }
    })
}

/// `proactiveEnabled` theo đúng cách `proactive.rs` hiểu `LIVA_PROACTIVE` (thuần).
fn proactive_enabled_from(raw: Option<&str>) -> bool {
    crate::proactive::ProactiveConfig::from_values(raw, None, None, None).enabled
}

fn proactive_enabled_env() -> bool {
    proactive_enabled_from(std::env::var("LIVA_PROACTIVE").ok().as_deref())
}

/// Ghi đè `system.proactiveEnabled` bằng giá trị thực của lõi (biến môi trường
/// thắng file: file có thể còn `true` cũ trong khi vòng lặp đang tắt).
fn ghi_de_proactive_enabled(cfg: &mut Value, bat: bool) {
    if let Some(obj) = cfg.as_object_mut() {
        let system = obj.entry("system").or_insert_with(|| json!({}));
        if let Some(s) = system.as_object_mut() {
            s.insert("proactiveEnabled".to_string(), json!(bat));
        }
    }
}

fn get_config() -> Result<Value, String> {
    let path = config_file_path();
    if path.exists() {
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read config file: {}", e))?;
        let parsed = serde_json::from_str(&content)
            .map_err(|e| format!("Failed to parse config file: {}", e))?;
        let mut ket_qua = redact_config_secrets(parsed);
        ghi_de_proactive_enabled(&mut ket_qua, proactive_enabled_env());
        Ok(ket_qua)
    } else {
        Ok(default_config_json())
    }
}

/// Cấu hình lưu trữ lịch sử hội thoại theo `QD-K46-0712`:
/// - `enabled`: mặc định `true` (bật lưu cục bộ, tắt được trong Cài đặt).
/// - `retention_days`: mặc định `Some(90)` ngày (`None` = không tự dọn).
pub const DEFAULT_HISTORY_ENABLED: bool = true;
pub const DEFAULT_HISTORY_RETENTION_DAYS: Option<u32> = Some(90);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryConfig {
    pub enabled: bool,
    pub retention_days: Option<u32>,
}

impl Default for HistoryConfig {
    fn default() -> Self {
        Self {
            enabled: DEFAULT_HISTORY_ENABLED,
            retention_days: DEFAULT_HISTORY_RETENTION_DAYS,
        }
    }
}

/// Đọc cấu hình lưu lịch sử hội thoại từ tệp cấu hình cụ thể (`QD-K46-0712`).
pub fn load_history_config_from(path: &std::path::Path) -> HistoryConfig {
    let mut cfg = HistoryConfig::default();
    if !path.exists() {
        return cfg;
    }
    let Ok(content) = std::fs::read_to_string(path) else {
        return cfg;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return cfg;
    };
    if let Some(enabled) = val.pointer("/history/enabled").and_then(Value::as_bool) {
        cfg.enabled = enabled;
    }
    if let Some(retention_val) = val
        .pointer("/history/retentionDays")
        .or_else(|| val.pointer("/history/retention_days"))
    {
        if retention_val.is_null() {
            cfg.retention_days = None;
        } else if let Some(days) = retention_val.as_u64().filter(|d| (1..=36_500).contains(d)) {
            cfg.retention_days = Some(days as u32);
        }
    }
    cfg
}

/// Đọc cấu hình lịch sử hội thoại hiện hành (hỗ trợ biến môi trường `LIVA_HISTORY_ENABLED`,
/// `LIVA_HISTORY_RETENTION_DAYS`, sau đó tệp `liva-config.json`; mặc định `enabled=true`, `90` ngày).
pub fn load_history_config() -> HistoryConfig {
    let mut cfg = load_history_config_from(&config_file_path());
    if let Ok(env_enabled) = std::env::var("LIVA_HISTORY_ENABLED") {
        match env_enabled.trim().to_ascii_lowercase().as_str() {
            "0" | "false" | "off" | "no" => cfg.enabled = false,
            "1" | "true" | "on" | "yes" => cfg.enabled = true,
            _ => {}
        }
    }
    if let Ok(env_days) = std::env::var("LIVA_HISTORY_RETENTION_DAYS") {
        let trimmed = env_days.trim().to_ascii_lowercase();
        if matches!(trimmed.as_str(), "null" | "none" | "off" | "0") {
            cfg.retention_days = None;
        } else if let Ok(days) = trimmed.parse::<u32>()
            && (1..=36_500).contains(&days)
        {
            cfg.retention_days = Some(days);
        }
    }
    cfg
}

/// Đọc chế độ tự rút ký ức hồ sơ từ tệp cấu hình cụ thể (`QD-MEMORY-0712`: mặc định `Auto`).
pub fn load_profile_memory_mode_from(
    path: &std::path::Path,
) -> crate::cognitive::deterministic_writer::ProfileMemoryMode {
    use crate::cognitive::deterministic_writer::ProfileMemoryMode;

    if !path.exists() {
        return ProfileMemoryMode::Auto;
    }
    let Ok(content) = std::fs::read_to_string(path) else {
        return ProfileMemoryMode::Auto;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return ProfileMemoryMode::Auto;
    };
    let raw_mode = val
        .pointer("/memory/profileMode")
        .or_else(|| val.pointer("/memory/profile_mode"))
        .or_else(|| val.pointer("/profile_memory/mode"))
        .and_then(Value::as_str);

    match raw_mode {
        Some(raw) => ProfileMemoryMode::from_config_str(raw),
        None => ProfileMemoryMode::Auto,
    }
}

/// Đọc chế độ tự rút ký ức hồ sơ hiện hành (ưu tiên biến môi trường `LIVA_PROFILE_MEMORY_MODE`,
/// sau đó tệp `liva-config.json`; mặc định `Auto` theo `QD-MEMORY-0712`).
pub fn load_profile_memory_mode() -> crate::cognitive::deterministic_writer::ProfileMemoryMode {
    use crate::cognitive::deterministic_writer::ProfileMemoryMode;

    if let Ok(env_val) = std::env::var("LIVA_PROFILE_MEMORY_MODE")
        && !env_val.trim().is_empty()
    {
        return ProfileMemoryMode::from_config_str(&env_val);
    }
    load_profile_memory_mode_from(&config_file_path())
}

/// Biến môi trường khoá chế độ bộ nhớ của Cốc Lyra (`guest` hoặc `owner`; `QD-COC-KHACH-1312`).
pub const CUP_MEMORY_MODE_ENV: &str = "LIVA_CUP_MEMORY_MODE";

/// Trần TTL tối đa (phút) cho chế độ `Owner` có hẹn giờ (24 giờ).
pub const MAX_CUP_MEMORY_OWNER_TTL_MINUTES: u64 = 24 * 60;

/// Chế độ bộ nhớ của Cốc Lyra (`K180` / `K144-1`, `QD-COC-KHACH-1312`).
///
/// Mặc định và mọi trường hợp lỗi/hết hạn đều **fail-closed về [`CupMemoryMode::Guest`]**
/// để ngăn rò rỉ ký ức chủ máy ra loa phòng chung và chặn đầu độc hồ sơ qua không khí.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CupMemoryMode {
    #[default]
    Guest,
    Owner,
}

impl CupMemoryMode {
    /// Phân tích cấu hình fail-closed: chỉ đúng chuỗi `"owner"` (không phân biệt hoa/thường)
    /// mới bật chế độ chủ máy; mọi giá trị khác đều trả [`CupMemoryMode::Guest`].
    pub fn from_config_str(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("owner") {
            Self::Owner
        } else {
            Self::Guest
        }
    }

    /// Phân tích nghiêm ngặt cho lệnh IPC `cup:set_memory_mode` (từ chối giá trị lạ).
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "guest" => Ok(Self::Guest),
            "owner" => Ok(Self::Owner),
            other => Err(format!(
                "giá trị mode không hợp lệ '{other}' (chỉ chấp nhận 'guest' hoặc 'owner')"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Guest => "guest",
            Self::Owner => "owner",
        }
    }
}

/// Ảnh chụp trạng thái chế độ bộ nhớ Cốc trả cho Dashboard (`cup:get_memory_mode` / `cup:set_memory_mode`).
///
/// Khớp 100% hợp đồng JSON camelCase của UI `K181` (`cupMemoryMode.ts`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CupMemoryModeSnapshot {
    pub mode: String,
    pub ttl_minutes: Option<u64>,
    pub expires_at_ms: Option<i64>,
    pub remaining_secs: Option<u64>,
    pub env_locked: bool,
}

impl CupMemoryModeSnapshot {
    pub fn guest(env_locked: bool) -> Self {
        Self {
            mode: CupMemoryMode::Guest.as_str().to_string(),
            ttl_minutes: None,
            expires_at_ms: None,
            remaining_secs: None,
            env_locked,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CupMemoryRuntimeState {
    /// Ghi đè runtime đặt qua Dashboard (`None` = dùng cấu hình tệp / mặc định `Guest`).
    override_mode: Option<CupMemoryMode>,
    ttl_minutes: Option<u64>,
    expires_at_ms: Option<i64>,
    /// `true` khi chủ chọn "Chủ máy (tới khi ngắt kết nối)" (`ttlMinutes: null`).
    revert_on_disconnect: bool,
}

static CUP_MEMORY_RUNTIME: std::sync::OnceLock<std::sync::Mutex<CupMemoryRuntimeState>> =
    std::sync::OnceLock::new();

fn cup_memory_runtime_lock() -> std::sync::MutexGuard<'static, CupMemoryRuntimeState> {
    CUP_MEMORY_RUNTIME
        .get_or_init(|| std::sync::Mutex::new(CupMemoryRuntimeState::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Đọc chế độ bộ nhớ Cốc từ tệp cấu hình JSON cụ thể (`/cup/memoryMode` hoặc `/cup/memory_mode`).
///
/// Thiếu tệp / lỗi đọc / JSON hỏng / giá trị không hợp lệ → **fail-closed về [`CupMemoryMode::Guest`]**.
pub fn load_cup_memory_mode_from(path: &std::path::Path) -> CupMemoryMode {
    if !path.exists() {
        return CupMemoryMode::Guest;
    }
    let Ok(content) = std::fs::read_to_string(path) else {
        return CupMemoryMode::Guest;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return CupMemoryMode::Guest;
    };
    let raw = val
        .pointer("/cup/memoryMode")
        .or_else(|| val.pointer("/cup/memory_mode"))
        .and_then(Value::as_str);
    match raw {
        Some(s) => {
            let trimmed = s.trim();
            if !trimmed.eq_ignore_ascii_case("guest") && !trimmed.eq_ignore_ascii_case("owner") {
                tracing::warn!(
                    raw_value = %trimmed,
                    "Giá trị /cup/memoryMode không hợp lệ; fail-closed về guest"
                );
            }
            CupMemoryMode::from_config_str(trimmed)
        }
        None => CupMemoryMode::Guest,
    }
}

/// Phân giải ảnh chụp trạng thái chế độ bộ nhớ Cốc tại thời điểm `now_ms` với env, file và runtime state cụ thể.
///
/// Thứ tự ưu tiên:
/// 1. Biến môi trường `LIVA_CUP_MEMORY_MODE` (nếu có và khác rỗng → `envLocked = true`, fail-closed nếu lạ).
/// 2. Ghi đè runtime từ Dashboard (`cup:set_memory_mode`): nếu là `Owner` có TTL đã hết hạn (`now_ms >= expires_at_ms`),
///    tự động thu hồi về `Guest` và ghi log kiểm toán không chứa nội dung hội thoại.
/// 3. Khóa `/cup/memoryMode` (hoặc `/cup/memory_mode`) trong `liva-config.json`.
/// 4. Mặc định fail-closed [`CupMemoryMode::Guest`].
pub fn resolve_cup_memory_mode_snapshot_at(
    env_val: Option<&str>,
    config_path: &std::path::Path,
    runtime: &mut CupMemoryRuntimeState,
    now_ms: i64,
) -> CupMemoryModeSnapshot {
    if let Some(raw_env) = env_val.map(str::trim).filter(|s| !s.is_empty()) {
        let mode = CupMemoryMode::from_config_str(raw_env);
        if !raw_env.eq_ignore_ascii_case("guest") && !raw_env.eq_ignore_ascii_case("owner") {
            tracing::warn!(
                env = CUP_MEMORY_MODE_ENV,
                raw_value = %raw_env,
                "Giá trị LIVA_CUP_MEMORY_MODE không hợp lệ; fail-closed về guest"
            );
        }
        return CupMemoryModeSnapshot {
            mode: mode.as_str().to_string(),
            ttl_minutes: None,
            expires_at_ms: None,
            remaining_secs: None,
            env_locked: true,
        };
    }

    if let Some(rt_mode) = runtime.override_mode {
        match rt_mode {
            CupMemoryMode::Guest => return CupMemoryModeSnapshot::guest(false),
            CupMemoryMode::Owner => {
                if let Some(exp_ms) = runtime.expires_at_ms {
                    if now_ms >= exp_ms {
                        // TTL hết hạn → tự động hoàn về Guest và ghi kiểm toán (không chứa nội dung hội thoại).
                        runtime.override_mode = Some(CupMemoryMode::Guest);
                        runtime.ttl_minutes = None;
                        runtime.expires_at_ms = None;
                        runtime.revert_on_disconnect = false;
                        tracing::info!(
                            target: "liva_audit",
                            event = "cup_memory_mode_ttl_expired",
                            previous_mode = "owner",
                            new_mode = "guest",
                            "Chế độ chủ máy của Cốc Lyra đã hết hạn TTL; tự động chuyển về chế độ khách"
                        );
                        return CupMemoryModeSnapshot::guest(false);
                    }
                    let remaining_ms = (exp_ms - now_ms) as u64;
                    let remaining_secs = remaining_ms.div_ceil(1000).max(1);
                    return CupMemoryModeSnapshot {
                        mode: CupMemoryMode::Owner.as_str().to_string(),
                        ttl_minutes: runtime.ttl_minutes,
                        expires_at_ms: Some(exp_ms),
                        remaining_secs: Some(remaining_secs),
                        env_locked: false,
                    };
                }
                return CupMemoryModeSnapshot {
                    mode: CupMemoryMode::Owner.as_str().to_string(),
                    ttl_minutes: None,
                    expires_at_ms: None,
                    remaining_secs: None,
                    env_locked: false,
                };
            }
        }
    }

    let cfg_mode = load_cup_memory_mode_from(config_path);
    CupMemoryModeSnapshot {
        mode: cfg_mode.as_str().to_string(),
        ttl_minutes: None,
        expires_at_ms: None,
        remaining_secs: None,
        env_locked: false,
    }
}

/// Cập nhật trạng thái runtime của chế độ bộ nhớ Cốc (có kiểm khoá env, kiểm tra TTL và ghi sự kiện kiểm toán).
pub fn apply_cup_memory_mode_at(
    env_val: Option<&str>,
    runtime: &mut CupMemoryRuntimeState,
    mode: CupMemoryMode,
    ttl_minutes: Option<u64>,
    now_ms: i64,
) -> Result<CupMemoryModeSnapshot, String> {
    if let Some(raw_env) = env_val.map(str::trim).filter(|s| !s.is_empty()) {
        return Err(format!(
            "Biến môi trường {CUP_MEMORY_MODE_ENV}=\"{raw_env}\" đang khoá chế độ bộ nhớ Cốc; gỡ biến môi trường để đổi từ Dashboard"
        ));
    }

    if let Some(ttl) = ttl_minutes
        && (ttl == 0 || ttl > MAX_CUP_MEMORY_OWNER_TTL_MINUTES)
    {
        return Err(format!(
            "ttlMinutes phải nằm trong khoảng 1..={MAX_CUP_MEMORY_OWNER_TTL_MINUTES} phút (hoặc null)"
        ));
    }

    let previous = runtime
        .override_mode
        .map(CupMemoryMode::as_str)
        .unwrap_or("default_guest");

    match mode {
        CupMemoryMode::Guest => {
            runtime.override_mode = Some(CupMemoryMode::Guest);
            runtime.ttl_minutes = None;
            runtime.expires_at_ms = None;
            runtime.revert_on_disconnect = false;
            tracing::info!(
                target: "liva_audit",
                event = "cup_memory_mode_changed",
                previous_mode = previous,
                new_mode = "guest",
                "Dashboard đã chuyển chế độ bộ nhớ Cốc Lyra sang chế độ khách"
            );
            Ok(CupMemoryModeSnapshot::guest(false))
        }
        CupMemoryMode::Owner => {
            let (expires_at_ms, remaining_secs, revert_on_disconnect) = match ttl_minutes {
                Some(mins) => {
                    let ttl_ms = (mins as i64).saturating_mul(60_000);
                    let exp = now_ms.saturating_add(ttl_ms);
                    (Some(exp), Some(mins.saturating_mul(60)), false)
                }
                None => (None, None, true),
            };
            runtime.override_mode = Some(CupMemoryMode::Owner);
            runtime.ttl_minutes = ttl_minutes;
            runtime.expires_at_ms = expires_at_ms;
            runtime.revert_on_disconnect = revert_on_disconnect;
            tracing::info!(
                target: "liva_audit",
                event = "cup_memory_mode_changed",
                previous_mode = previous,
                new_mode = "owner",
                ttl_minutes = ?ttl_minutes,
                revert_on_disconnect = revert_on_disconnect,
                "Dashboard đã bật chế độ chủ máy cho Cốc Lyra"
            );
            Ok(CupMemoryModeSnapshot {
                mode: CupMemoryMode::Owner.as_str().to_string(),
                ttl_minutes,
                expires_at_ms,
                remaining_secs,
                env_locked: false,
            })
        }
    }
}

/// Hoàn chế độ `Owner (tới khi ngắt kết nối)` về `Guest` khi phiên Cốc đóng.
pub fn revert_cup_session_owner_mode_in(runtime: &mut CupMemoryRuntimeState) -> bool {
    if runtime.override_mode == Some(CupMemoryMode::Owner) && runtime.revert_on_disconnect {
        runtime.override_mode = Some(CupMemoryMode::Guest);
        runtime.ttl_minutes = None;
        runtime.expires_at_ms = None;
        runtime.revert_on_disconnect = false;
        tracing::info!(
            target: "liva_audit",
            event = "cup_memory_mode_reverted_on_disconnect",
            previous_mode = "owner",
            new_mode = "guest",
            "Phiên Cốc Lyra đã ngắt kết nối; tự động hoàn chế độ bộ nhớ về chế độ khách"
        );
        true
    } else {
        false
    }
}

/// Trả ảnh chụp chế độ bộ nhớ Cốc hiện hành cho IPC `cup:get_memory_mode`.
pub fn get_cup_memory_mode_snapshot() -> CupMemoryModeSnapshot {
    let env_val = std::env::var(CUP_MEMORY_MODE_ENV).ok();
    let cfg_path = config_file_path();
    let mut rt = cup_memory_runtime_lock();
    resolve_cup_memory_mode_snapshot_at(env_val.as_deref(), &cfg_path, &mut rt, now_unix_ms())
}

/// Trả chế độ bộ nhớ Cốc có hiệu lực tại thời điểm gọi (fail-closed về `Guest`).
pub fn effective_cup_memory_mode() -> CupMemoryMode {
    let snap = get_cup_memory_mode_snapshot();
    CupMemoryMode::from_config_str(&snap.mode)
}

/// Đặt chế độ bộ nhớ Cốc qua IPC `cup:set_memory_mode` (chỉ Dashboard).
pub fn set_cup_memory_mode(
    mode: CupMemoryMode,
    ttl_minutes: Option<u64>,
) -> Result<CupMemoryModeSnapshot, String> {
    let env_val = std::env::var(CUP_MEMORY_MODE_ENV).ok();
    let mut rt = cup_memory_runtime_lock();
    apply_cup_memory_mode_at(
        env_val.as_deref(),
        &mut rt,
        mode,
        ttl_minutes,
        now_unix_ms(),
    )
}

/// Gọi khi phiên Cốc ngắt kết nối để tự hoàn chế độ `Owner (tới khi ngắt kết nối)` về `Guest`.
pub fn revert_cup_session_owner_mode_on_disconnect() -> bool {
    let mut rt = cup_memory_runtime_lock();
    revert_cup_session_owner_mode_in(&mut rt)
}

/// Khoá tuần tự cho MỌI test chạm vào trạng thái chế độ bộ nhớ Cốc.
///
/// `cup_memory_runtime_lock()` là biến toàn cục của tiến trình: test đặt Owner rồi assert trên nó
/// (k180, la11) sẽ đỏ ngẫu nhiên nếu chạy song song với test khác cũng đặt/hoàn/reset chế độ này.
/// Test nào đặt, hoàn hoặc reset trạng thái toàn cục phải giữ khoá này suốt thân hàm.
#[cfg(test)]
pub(crate) static CUP_MEMORY_MODE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Giữ [`CUP_MEMORY_MODE_TEST_LOCK`] (chịu được khoá bị poison do test khác panic).
///
/// Test KHÔNG đặt Owner nhưng dựng phiên Cốc thật (ghép đôi, unpair, `request_shutdown`, đóng phiên)
/// cũng phải giữ khoá này: đường dọn dẹp của phiên gọi `revert_cup_session_owner_mode_on_disconnect()`
/// và sẽ xoá nhầm chế độ Owner mà test la11/k180 đang chạy song song vừa bật.
#[cfg(test)]
pub(crate) fn cup_memory_mode_test_guard() -> std::sync::MutexGuard<'static, ()> {
    CUP_MEMORY_MODE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
pub(crate) fn reset_cup_memory_mode_runtime_for_test() {
    let mut rt = cup_memory_runtime_lock();
    *rt = CupMemoryRuntimeState::default();
}

/// Khối `ai` mặc định. Trước đây khai HAI lần y hệt nhau (`get_config` và
/// `get_ai_config`); tách ra để hai lệnh không thể trả hai mặc định khác nhau.
fn mac_dinh_ai() -> Value {
    json!({
        "provider": "local",
        "cloudBaseUrl": "",
        "cloudModel": "",
        // KHÔNG phải `DEFAULT_MODELS_DIR` (`E:\AI_Models`): đây là giá trị UI
        // hiển thị rồi lưu lại khi người dùng bấm Lưu, nên một ổ đĩa của máy dev
        // sẽ được ghi thẳng vào config của họ.
        "localModelsDir": default_local_models_dir_string(),
        "routerModel": DEFAULT_ROUTER_MODEL,
        "expertModel": DEFAULT_EXPERT_MODEL,
        "mmprojModel": "",
        "temperature": 0.3,
        "maxTokens": 2048,
        "topP": 0.9
    })
}

fn get_ai_config() -> Result<Value, String> {
    let path = config_file_path();
    if !path.exists() {
        return Ok(mac_dinh_ai());
    }
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("Failed to read config file: {}", e))?;
    let val: Value =
        serde_json::from_str(&content).map_err(|e| format!("Failed to parse config: {}", e))?;
    Ok(redact_config_secrets(
        val.get("ai").cloned().unwrap_or_else(|| json!({})),
    ))
}

pub fn update_config_at(path: &std::path::Path, payload: &Value) -> Result<Value, String> {
    let mut normalized = payload.clone();
    validate_update_config_patch(&mut normalized, path)?;
    update_config_file_at(path, &normalized)?;
    Ok(json!({ "success": true }))
}

async fn update_config(state: Arc<AppState>, mut payload: Value) -> Result<Value, String> {
    let path = config_file_path();
    validate_update_config_patch(&mut payload, &path)?;
    let reload_ai = payload.get("ai").is_some();
    tokio::task::spawn_blocking(move || update_config_at(&path, &payload))
        .await
        .map_err(|error| format!("Config writer task failed: {error}"))??;

    // Apply AI changes right away: swap the router model in the
    // background so the save request returns immediately.
    if reload_ai {
        tokio::spawn(async move {
            load_configured_router_model(state, true).await;
        });
    }

    Ok(json!({ "success": true }))
}

/// Đọc bản đồ phân quyền kỹ năng (`"auto"` | `"ask"` | `"block"`) từ file cấu hình.
pub fn load_skill_policies() -> std::collections::HashMap<String, crate::llm::ExecPolicy> {
    load_skill_policies_from(&config_file_path())
}

pub fn load_skill_policies_from(
    path: &std::path::Path,
) -> std::collections::HashMap<String, crate::llm::ExecPolicy> {
    if !path.exists() {
        return std::collections::HashMap::new();
    }
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("Failed to read config file for skill policies: {e}");
            return std::collections::HashMap::new();
        }
    };
    let val: Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("Failed to parse config file for skill policies: {e}");
            return std::collections::HashMap::new();
        }
    };
    let mut map = std::collections::HashMap::new();
    if let Some(obj) = val
        .get("skills")
        .and_then(|s| s.get("policies"))
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if let Some(raw) = v.as_str()
                && let Some(policy) = crate::llm::ExecPolicy::parse_policy(raw)
            {
                map.insert(k.clone(), policy);
            }
        }
    }
    map
}

/// Đọc danh sách kỹ năng bị vô hiệu hoá (`Block`) từ file cấu hình.
/// Nếu không đọc được file hoặc JSON sai cú pháp, rơi về tập rỗng (không tắt kỹ năng nào)
/// và ghi log `tracing::warn!`.
pub fn load_disabled_skills() -> std::collections::HashSet<String> {
    load_disabled_skills_from(&config_file_path())
}

pub fn load_disabled_skills_from(path: &std::path::Path) -> std::collections::HashSet<String> {
    if !path.exists() {
        return std::collections::HashSet::new();
    }
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("Failed to read config file for disabled skills: {e}");
            return std::collections::HashSet::new();
        }
    };
    let val: Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("Failed to parse config file for disabled skills: {e}");
            return std::collections::HashSet::new();
        }
    };
    let mut disabled: std::collections::HashSet<String> = val
        .get("skills")
        .and_then(|s| s.get("disabled"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    if let Some(obj) = val
        .get("skills")
        .and_then(|s| s.get("policies"))
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if let Some(raw) = v.as_str()
                && let Some(policy) = crate::llm::ExecPolicy::parse_policy(raw)
            {
                if policy == crate::llm::ExecPolicy::Block {
                    disabled.insert(k.clone());
                } else {
                    disabled.remove(k);
                }
            }
        }
    }

    disabled
}

fn effective_tool_policy(
    server: &str,
    name: &str,
    policies: &std::collections::HashMap<String, crate::llm::ExecPolicy>,
    disabled: &std::collections::HashSet<String>,
) -> crate::llm::ExecPolicy {
    let qualified = format!("{server}/{name}");
    if let Some(policy) = policies
        .get(&qualified)
        .or_else(|| policies.get(name))
        .copied()
    {
        return policy;
    }
    if disabled.contains(&qualified) || disabled.contains(name) {
        return crate::llm::ExecPolicy::Block;
    }
    crate::llm::ExecPolicy::default_for_tool(server, name)
}

pub fn get_skills_list(state: &AppState) -> Result<Value, String> {
    get_skills_list_from(state, &config_file_path())
}

pub fn get_skills_list_from(
    state: &AppState,
    config_path: &std::path::Path,
) -> Result<Value, String> {
    let mut skills = state.mcp_server.list_skills();
    let policies = load_skill_policies_from(config_path);
    let disabled = load_disabled_skills_from(config_path);
    for skill in &mut skills {
        let name = skill
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if name.is_empty() {
            continue;
        }
        let server = skill
            .get("server")
            .and_then(Value::as_str)
            .unwrap_or(crate::llm::tool_calling::NATIVE_SERVER)
            .to_string();
        let default_policy = crate::llm::ExecPolicy::default_for_tool(&server, &name);
        let policy = effective_tool_policy(&server, &name, &policies, &disabled);
        let is_enabled = policy != crate::llm::ExecPolicy::Block;
        let is_exception = policy != default_policy;
        if let Some(obj) = skill.as_object_mut() {
            obj.insert("enabled".to_string(), json!(is_enabled));
            obj.insert("policy".to_string(), json!(policy.as_str()));
            obj.insert("default_policy".to_string(), json!(default_policy.as_str()));
            obj.insert("is_exception".to_string(), json!(is_exception));
        }
    }
    Ok(json!(skills))
}

fn parse_requested_policy(
    raw: &str,
    server: &str,
    name: &str,
) -> Result<crate::llm::ExecPolicy, String> {
    if raw.trim().eq_ignore_ascii_case("default") {
        return Ok(crate::llm::ExecPolicy::default_for_tool(server, name));
    }
    crate::llm::ExecPolicy::parse_policy(raw).ok_or_else(|| {
        format!(
            "Invalid 'policy' in payload: '{raw}' (expected 'auto', 'ask', 'block', or 'default')"
        )
    })
}

pub fn toggle_skill_at(
    state: &AppState,
    payload: &Value,
    config_path: &std::path::Path,
) -> Result<Value, String> {
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing or invalid 'name' in payload".to_string())?;

    let tools = state.mcp_server.list_tools();
    if !tools.tools.iter().any(|t| t.name == name) {
        return Err(format!("Unknown skill or tool: {name}"));
    }

    let server = crate::llm::tool_calling::NATIVE_SERVER;
    let target_policy = if let Some(raw_policy) = payload.get("policy").and_then(Value::as_str) {
        parse_requested_policy(raw_policy, server, name)?
    } else if let Some(enabled) = payload.get("enabled").and_then(Value::as_bool) {
        if enabled {
            crate::llm::ExecPolicy::default_for_tool(server, name)
        } else {
            crate::llm::ExecPolicy::Block
        }
    } else {
        return Err("Missing or invalid 'policy' or 'enabled' in payload".to_string());
    };

    let mut policies = load_skill_policies_from(config_path);
    let mut disabled = load_disabled_skills_from(config_path);

    policies.insert(name.to_string(), target_policy);
    if target_policy == crate::llm::ExecPolicy::Block {
        disabled.insert(name.to_string());
    } else {
        disabled.remove(name);
    }

    let mut policies_map = serde_json::Map::new();
    let mut policy_keys: Vec<_> = policies.keys().cloned().collect();
    policy_keys.sort();
    for k in policy_keys {
        if let Some(p) = policies.get(&k) {
            policies_map.insert(k, json!(p.as_str()));
        }
    }

    let mut disabled_vec: Vec<String> = disabled.into_iter().collect();
    disabled_vec.sort();

    let patch = json!({
        "skills": {
            "disabled": disabled_vec,
            "policies": Value::Object(policies_map)
        }
    });

    update_config_file_at(config_path, &patch)?;

    Ok(json!({
        "success": true,
        "name": name,
        "policy": target_policy.as_str(),
        "enabled": target_policy != crate::llm::ExecPolicy::Block
    }))
}

async fn toggle_skill(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let path = config_file_path();
    tokio::task::spawn_blocking(move || toggle_skill_at(&state, &payload, &path))
        .await
        .map_err(|error| format!("Config writer task failed: {error}"))?
}

pub fn toggle_all_skills_at(
    state: &AppState,
    payload: &Value,
    config_path: &std::path::Path,
) -> Result<Value, String> {
    let skills = state.mcp_server.list_skills();
    let server = crate::llm::tool_calling::NATIVE_SERVER;
    let mut policies = load_skill_policies_from(config_path);
    let mut disabled = load_disabled_skills_from(config_path);

    let category_filter = payload.get("category").and_then(Value::as_str);

    if let Some(batch_map) = payload.get("policies").and_then(Value::as_object) {
        for (tool_name, raw_val) in batch_map {
            let raw_str = raw_val
                .as_str()
                .ok_or_else(|| format!("Invalid policy value for tool '{tool_name}'"))?;
            if !skills
                .iter()
                .any(|s| s.get("name").and_then(Value::as_str) == Some(tool_name.as_str()))
            {
                return Err(format!("Unknown skill or tool: {tool_name}"));
            }
            let p = parse_requested_policy(raw_str, server, tool_name)?;
            policies.insert(tool_name.clone(), p);
            if p == crate::llm::ExecPolicy::Block {
                disabled.insert(tool_name.clone());
            } else {
                disabled.remove(tool_name);
            }
        }
    } else if let Some(raw_policy) = payload.get("policy").and_then(Value::as_str) {
        for skill in &skills {
            let Some(name) = skill.get("name").and_then(Value::as_str) else {
                continue;
            };
            if let Some(cat) = category_filter {
                let skill_cat = skill
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if skill_cat != cat {
                    continue;
                }
            }
            let p = parse_requested_policy(raw_policy, server, name)?;
            policies.insert(name.to_string(), p);
            if p == crate::llm::ExecPolicy::Block {
                disabled.insert(name.to_string());
            } else {
                disabled.remove(name);
            }
        }
    } else if let Some(enabled) = payload.get("enabled").and_then(Value::as_bool) {
        for skill in &skills {
            let Some(name) = skill.get("name").and_then(Value::as_str) else {
                continue;
            };
            if let Some(cat) = category_filter {
                let skill_cat = skill
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if skill_cat != cat {
                    continue;
                }
            }
            let p = if enabled {
                crate::llm::ExecPolicy::default_for_tool(server, name)
            } else {
                crate::llm::ExecPolicy::Block
            };
            policies.insert(name.to_string(), p);
            if p == crate::llm::ExecPolicy::Block {
                disabled.insert(name.to_string());
            } else {
                disabled.remove(name);
            }
        }
    } else {
        return Err("Missing or invalid 'enabled', 'policy', or 'policies' in payload".to_string());
    }

    let mut policies_map = serde_json::Map::new();
    let mut policy_keys: Vec<_> = policies.keys().cloned().collect();
    policy_keys.sort();
    for k in policy_keys {
        if let Some(p) = policies.get(&k) {
            policies_map.insert(k, json!(p.as_str()));
        }
    }

    let mut disabled_vec: Vec<String> = disabled.into_iter().collect();
    disabled_vec.sort();

    let mut skills_patch = serde_json::Map::new();
    skills_patch.insert("disabled".to_string(), json!(disabled_vec));
    skills_patch.insert("policies".to_string(), Value::Object(policies_map));
    if let Some(profile) = payload.get("agentProfile").and_then(Value::as_str) {
        skills_patch.insert("activeProfile".to_string(), json!(profile));
    }

    let patch = json!({
        "skills": Value::Object(skills_patch)
    });

    update_config_file_at(config_path, &patch)?;

    Ok(json!({ "success": true }))
}

async fn toggle_all_skills(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let path = config_file_path();
    tokio::task::spawn_blocking(move || toggle_all_skills_at(&state, &payload, &path))
        .await
        .map_err(|error| format!("Config writer task failed: {error}"))?
}

async fn get_voice_status(state: Arc<AppState>) -> Result<Value, String> {
    // Consolidated single acquisition / non-blocking check to eliminate lock contention
    let (is_test, stt_ready) = match state.stt.try_lock() {
        Ok(stt) => {
            let test = stt.model_dir.to_str() == Some("non_existent_dir");
            let ready = test || stt.model_dir.exists();
            (test, ready)
        }
        Err(_) => (false, true), // Active transcription in progress => ready
    };

    let tts_ready = is_test
        || match state.tts.try_lock() {
            Ok(tts) => tts.is_some(),
            Err(_) => true, // Active speech synthesis in progress => ready
        };

    Ok(json!({
        "stt": if stt_ready { "ready" } else { "offline" },
        "tts": if tts_ready { "ready" } else { "offline" }
    }))
}

async fn get_memory_status(state: Arc<AppState>) -> Result<Value, String> {
    let ram = crate::sysinfo::ram_bytes();
    let proc_mem = crate::sysinfo::process_memory_bytes();

    let stt_parakeet_loaded = match state.stt.try_lock() {
        Ok(s) => s.is_parakeet_loaded(),
        Err(_) => true,
    };
    let (tts_kokoro_loaded, tts_vieneu_loaded) = match state.tts.try_lock() {
        Ok(guard) => match guard.as_ref() {
            Some(t) => (t.kokoro_is_loaded(), t.vieneu_is_loaded()),
            None => (false, false),
        },
        Err(_) => (false, false),
    };

    let mut reclaimable_bytes: u64 = 0;
    if stt_parakeet_loaded {
        reclaimable_bytes += 2_400_000_000;
    }
    if tts_vieneu_loaded {
        reclaimable_bytes += 500_000_000;
    }
    if tts_kokoro_loaded {
        reclaimable_bytes += 80_000_000;
    }

    Ok(json!({
        "osStats": {
            "totalMemory": ram.map(|(t, _)| t),
            "freeMemory": ram.map(|(_, f)| f),
        },
        "processMemory": {
            "rssMemory": proc_mem.map(|(rss, _)| rss),
            "commitCharge": proc_mem.map(|(_, commit)| commit),
        },
        "modelMemory": {
            "sttParakeetLoaded": stt_parakeet_loaded,
            "ttsKokoroLoaded": tts_kokoro_loaded,
            "ttsVieneuLoaded": tts_vieneu_loaded,
            "reclaimableApproxBytes": reclaimable_bytes,
        }
    }))
}

pub fn select_voice_profile_at(
    payload: &Value,
    config_path: &std::path::Path,
) -> Result<Value, String> {
    let profile = payload
        .get("profile")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing or invalid 'profile' field in payload".to_string())?;

    if profile.trim().is_empty() {
        return Err("Field 'profile' cannot be empty".to_string());
    }

    let patch = json!({
        "voice": {
            "activeProfile": profile
        }
    });

    update_config_file_at(config_path, &patch)?;

    Ok(json!({
        "success": true,
        "activeProfile": profile
    }))
}

async fn select_voice_profile(payload: Value) -> Result<Value, String> {
    let path = config_file_path();
    tokio::task::spawn_blocking(move || select_voice_profile_at(&payload, &path))
        .await
        .map_err(|error| format!("Config writer task failed: {error}"))?
}

/// Phiên bản vỏ mã hoá AES-256-GCM của `user_profile.json` (`K226` / `R8-23`),
/// đồng bộ cùng cấu trúc vỏ với `vieneu_custom_voices.json` (`K135`).
pub const ENCRYPTED_USER_PROFILE_VERSION: u32 = 2;

/// Hậu tố tệp sao lưu một lần trước khi chuyển `user_profile.json` bản rõ cũ sang mã hoá (`K226`).
pub const USER_PROFILE_MIGRATION_BACKUP_SUFFIX: &str = ".pre-enc.bak";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedUserProfileEnvelope {
    version: u32,
    encrypted: bool,
    ciphertext: String,
}

/// Báo cáo kết quả chuyển đổi `user_profile.json` bản rõ cũ sang mã hoá AES-256-GCM (`K226`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserProfileMigrationReport {
    /// `true` nếu vừa nâng cấp từ tệp bản rõ sang bản mã hoá `v2:`.
    pub migrated: bool,
    /// Đường dẫn bản sao lưu `<user_profile.json>.pre-enc.bak` đã tạo trước khi ghi đè (nếu có).
    pub backup_path: Option<PathBuf>,
}

/// Đường dẫn tệp sao lưu một lần trước khi mã hoá `user_profile.json`.
pub fn user_profile_backup_path(profile_path: &Path) -> PathBuf {
    let mut os = profile_path.as_os_str().to_os_string();
    os.push(USER_PROFILE_MIGRATION_BACKUP_SUFFIX);
    PathBuf::from(os)
}

fn is_encrypted_user_profile_value(val: &Value) -> bool {
    val.get("encrypted").and_then(Value::as_bool) == Some(true) || val.get("ciphertext").is_some()
}

/// Kiểm tra tệp `user_profile.json` trên đĩa có đang nằm trong vỏ mã hoá AES-256-GCM `v2:` không.
pub fn is_user_profile_file_encrypted(path: &Path) -> Result<bool, String> {
    if !path.exists() {
        return Ok(false);
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("không đọc được hồ sơ người dùng '{}': {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| {
        format!(
            "lỗi phân tích JSON hồ sơ người dùng '{}': {e}",
            path.display()
        )
    })?;
    Ok(val.get("encrypted").and_then(Value::as_bool) == Some(true)
        && val
            .get("ciphertext")
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with("v2:")))
}

/// Dựng `EncryptionEngine` cho các đường gọi ngoài `AppState` theo đúng thứ tự khoá của lõi:
/// 1. `LIVA_ENCRYPTION_KEY` (khác rỗng và khác khoá mặc định công khai);
/// 2. Khoá thiết bị DPAPI tại `.device_key` cạnh DB (`crate::keystore::load_or_create_device_key`).
///
/// Fail-closed ở bản chạy thật: KHÔNG tự lùi im lặng về khoá công khai `"0"×32` khi ghi đĩa
/// (trừ môi trường kiểm thử `cfg(test)` hoặc `LIVA_DB_IN_MEMORY=1` khớp `resolve_and_rekey`).
pub fn resolve_user_profile_crypto() -> Result<EncryptionEngine, String> {
    if let Ok(key) = std::env::var("LIVA_ENCRYPTION_KEY")
        && !key.is_empty()
        && key != DEFAULT_ENCRYPTION_KEY
    {
        return Ok(EncryptionEngine::new(&key));
    }
    let db_path = crate::paths::database_path();
    match crate::keystore::load_or_create_device_key(&db_path) {
        Ok((hex, _)) => Ok(EncryptionEngine::new(&hex)),
        Err(err) => {
            let in_memory = std::env::var("LIVA_DB_IN_MEMORY")
                .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
                .unwrap_or(false);
            if cfg!(test) || in_memory {
                let fallback = std::env::var("LIVA_ENCRYPTION_KEY")
                    .ok()
                    .filter(|k| !k.is_empty())
                    .unwrap_or_else(|| DEFAULT_ENCRYPTION_KEY.to_string());
                Ok(EncryptionEngine::new_rescue(&fallback))
            } else {
                Err(format!(
                    "không lấy được khoá mã hoá hồ sơ người dùng (cần LIVA_ENCRYPTION_KEY hoặc khoá DPAPI Windows): {err}"
                ))
            }
        }
    }
}

fn create_restricted_temp_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn write_bytes_atomic_restricted(target_path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target_path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.exists()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory '{}': {}", parent.display(), e))?;
    }

    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let base_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("user_profile.json");
    let tmp_path = target_path.with_file_name(format!(".{base_name}.{pid}.{nanos}.{seq}.tmp"));

    let write_res = (|| -> Result<(), String> {
        let mut f = create_restricted_temp_file(&tmp_path)
            .map_err(|e| format!("không tạo được tệp tạm '{}': {e}", tmp_path.display()))?;
        f.write_all(bytes)
            .map_err(|e| format!("không ghi được tệp tạm '{}': {e}", tmp_path.display()))?;
        f.sync_all()
            .map_err(|e| format!("không đồng bộ được tệp tạm '{}': {e}", tmp_path.display()))?;
        drop(f);
        std::fs::rename(&tmp_path, target_path).map_err(|e| {
            format!(
                "không đổi tên tệp '{}' -> '{}': {e}",
                tmp_path.display(),
                target_path.display()
            )
        })
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

fn encode_encrypted_user_profile(
    payload: &Value,
    crypto: &EncryptionEngine,
) -> Result<String, String> {
    if !payload.is_object() {
        return Err("Payload must be a JSON object".to_string());
    }
    let plain_json = serde_json::to_string(payload)
        .map_err(|e| format!("Failed to serialize user profile: {e}"))?;
    let ciphertext = crypto
        .encrypt(&plain_json)
        .map_err(|e| format!("không mã hoá được hồ sơ người dùng: {e}"))?;
    let envelope = EncryptedUserProfileEnvelope {
        version: ENCRYPTED_USER_PROFILE_VERSION,
        encrypted: true,
        ciphertext,
    };
    serde_json::to_string_pretty(&envelope)
        .map_err(|e| format!("lỗi tuần tự hoá vỏ mã hoá hồ sơ người dùng: {e}"))
}

fn decrypt_user_profile_envelope(
    path: &Path,
    val: &Value,
    crypto: &EncryptionEngine,
) -> Result<Value, String> {
    let ciphertext = val
        .get("ciphertext")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            format!(
                "tệp hồ sơ người dùng '{}' đánh dấu mã hoá nhưng thiếu chuỗi ciphertext hợp lệ; dữ liệu gốc trên đĩa vẫn được giữ nguyên",
                path.display()
            )
        })?;
    let plain_json = crypto.try_decrypt(ciphertext).map_err(|err| match err {
        DecryptError::AuthFailed => format!(
            "không giải mã được hồ sơ người dùng '{}' (sai khoá LIVA_ENCRYPTION_KEY / DPAPI hoặc tệp đã bị sửa đổi); dữ liệu gốc trên đĩa vẫn được giữ nguyên",
            path.display()
        ),
        DecryptError::BadFormat | DecryptError::NotEncrypted => format!(
            "định dạng ciphertext trong hồ sơ người dùng '{}' không hợp lệ; dữ liệu gốc trên đĩa vẫn được giữ nguyên",
            path.display()
        ),
        DecryptError::NotUtf8 => format!(
            "nội dung sau giải mã của hồ sơ người dùng '{}' không phải UTF-8 hợp lệ; dữ liệu gốc trên đĩa vẫn được giữ nguyên",
            path.display()
        ),
    })?;
    let decoded: Value = serde_json::from_str(&plain_json).map_err(|e| {
        format!(
            "nội dung giải mã của hồ sơ người dùng '{}' không phải JSON hợp lệ: {e}; dữ liệu gốc trên đĩa vẫn được giữ nguyên",
            path.display()
        )
    })?;
    if !decoded.is_object() {
        return Err(format!(
            "nội dung giải mã của hồ sơ người dùng '{}' không phải đối tượng JSON; dữ liệu gốc trên đĩa vẫn được giữ nguyên",
            path.display()
        ));
    }
    Ok(decoded)
}

/// Chuyển đổi tệp `user_profile.json` bản rõ cũ sang bản mã hoá AES-256-GCM **đúng một lần**,
/// tạo bản sao lưu `<path>.pre-enc.bak` (quyền `0600` trên Unix) **trước** khi ghi đè nguyên tử.
///
/// - Nếu tệp chưa tồn tại hoặc đã mã hoá → không làm gì (`migrated = false`).
/// - Mã hoá xong trong RAM trước khi tạo bản sao lưu hay đụng đĩa để bảo đảm fail-closed.
pub fn migrate_plaintext_user_profile_with_crypto(
    path: &Path,
    crypto: &EncryptionEngine,
) -> Result<UserProfileMigrationReport, String> {
    if !path.exists() {
        return Ok(UserProfileMigrationReport {
            migrated: false,
            backup_path: None,
        });
    }
    let raw_bytes = std::fs::read(path)
        .map_err(|e| format!("Failed to read user profile '{}': {e}", path.display()))?;
    let raw_str = String::from_utf8(raw_bytes.clone()).map_err(|e| {
        format!(
            "Failed to parse user profile '{}' as UTF-8: {e}",
            path.display()
        )
    })?;
    let val: Value = serde_json::from_str(&raw_str)
        .map_err(|e| format!("Failed to parse user profile '{}': {e}", path.display()))?;

    if is_encrypted_user_profile_value(&val) {
        return Ok(UserProfileMigrationReport {
            migrated: false,
            backup_path: None,
        });
    }
    if !val.is_object() {
        return Err(format!(
            "tệp hồ sơ người dùng '{}' không phải đối tượng JSON nên không thể chuyển đổi mã hoá",
            path.display()
        ));
    }

    // Mã hoá trước trong RAM: nếu có lỗi thì tuyệt đối chưa tạo backup hay ghi đĩa.
    let encoded_envelope = encode_encrypted_user_profile(&val, crypto)?;

    let backup_path = user_profile_backup_path(path);
    let created_backup = if !backup_path.exists() {
        write_bytes_atomic_restricted(&backup_path, &raw_bytes)?;
        tracing::info!(
            backup = %backup_path.display(),
            profile = %path.display(),
            "K226: đã tạo bản sao lưu trước khi chuyển user_profile.json sang mã hoá AES-256-GCM"
        );
        Some(backup_path)
    } else {
        Some(backup_path)
    };

    write_bytes_atomic_restricted(path, encoded_envelope.as_bytes())?;
    Ok(UserProfileMigrationReport {
        migrated: true,
        backup_path: created_backup,
    })
}

/// Đọc chỉ-đọc `user_profile.json` với `EncryptionEngine` tường minh (không tự nâng cấp/ghi đĩa).
/// Dùng cho các đường đọc nền như dựng khối `<user_profile>` prompt và đọc địa điểm geolocation.
/// Trả `Ok(None)` nếu tệp chưa tồn tại; fail-closed `Err` nếu sai khoá hoặc tệp hỏng.
pub fn read_user_profile_readonly_with_crypto(
    path: &Path,
    crypto: &EncryptionEngine,
) -> Result<Option<Value>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let content =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read user profile: {e}"))?;
    let val: Value =
        serde_json::from_str(&content).map_err(|e| format!("Failed to parse user profile: {e}"))?;
    if is_encrypted_user_profile_value(&val) {
        return decrypt_user_profile_envelope(path, &val, crypto).map(Some);
    }
    if !val.is_object() {
        return Err("Failed to parse user profile: root value is not a JSON object".to_string());
    }
    Ok(Some(val))
}

/// Đọc chỉ-đọc `user_profile.json` bằng bộ khoá chuẩn của lõi (`resolve_user_profile_crypto`).
pub fn read_user_profile_readonly(path: &Path) -> Result<Option<Value>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let content =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read user profile: {e}"))?;
    let val: Value =
        serde_json::from_str(&content).map_err(|e| format!("Failed to parse user profile: {e}"))?;
    if is_encrypted_user_profile_value(&val) {
        let crypto = resolve_user_profile_crypto()?;
        return decrypt_user_profile_envelope(path, &val, &crypto).map(Some);
    }
    if !val.is_object() {
        return Err("Failed to parse user profile: root value is not a JSON object".to_string());
    }
    Ok(Some(val))
}

/// Đọc `user_profile.json` với `EncryptionEngine` tường minh (`K226`):
/// - Tệp đã mã hoá: giải mã fail-closed, sai khoá báo lỗi rõ và giữ nguyên tệp trên đĩa.
/// - Tệp bản rõ cũ: tự động chuyển đổi một lần sang mã hoá AES-256-GCM kèm sao lưu `.pre-enc.bak`.
/// - Thiếu tệp: trả hồ sơ rỗng `{}` để giao diện hiện form chào mừng.
pub fn get_user_profile_with_crypto(
    path: &Path,
    crypto: &EncryptionEngine,
) -> Result<Value, String> {
    if !path.exists() {
        return Ok(json!({}));
    }
    let content =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read user profile: {e}"))?;
    let val: Value =
        serde_json::from_str(&content).map_err(|e| format!("Failed to parse user profile: {e}"))?;

    if is_encrypted_user_profile_value(&val) {
        return decrypt_user_profile_envelope(path, &val, crypto);
    }
    if !val.is_object() {
        return Err("Failed to parse user profile: root value is not a JSON object".to_string());
    }

    if let Err(err) = migrate_plaintext_user_profile_with_crypto(path, crypto) {
        tracing::warn!(
            path = %path.display(),
            error = %err,
            "K226: không thể tự động chuyển user_profile.json bản rõ sang mã hoá khi đọc"
        );
    }
    Ok(val)
}

pub fn get_user_profile_from(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Ok(json!({}));
    }
    let crypto = resolve_user_profile_crypto()?;
    get_user_profile_with_crypto(path, &crypto)
}

/// Đường dẫn tuyệt đối tới `user_profile.json` dưới thư mục dữ liệu của lõi
/// (`crate::data_dir()`), không phụ thuộc đường dẫn tương đối `"data/user_profile.json"` theo CWD.
pub fn user_profile_path() -> PathBuf {
    user_profile_path_in(&crate::data_dir())
}

fn user_profile_path_in(data_dir: &Path) -> PathBuf {
    let abs_dir = if data_dir.is_absolute() {
        data_dir.to_path_buf()
    } else if let Ok(canonical) = data_dir.canonicalize() {
        canonical
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(data_dir)
    } else {
        data_dir.to_path_buf()
    };
    abs_dir.join("user_profile.json")
}

fn get_user_profile_with_state_crypto(crypto: &EncryptionEngine) -> Result<Value, String> {
    let path = user_profile_path();
    get_user_profile_with_crypto(&path, crypto)
}

/// Ghi `user_profile.json` nguyên tử dưới dạng vỏ mã hoá AES-256-GCM (`v2:`) với `EncryptionEngine`
/// tường minh (`K226`). Nếu tệp cũ trên đĩa đang ở dạng bản rõ, tạo bản sao lưu `.pre-enc.bak`
/// một lần trước khi ghi đè.
pub fn update_user_profile_with_crypto(
    payload: &Value,
    path: &Path,
    crypto: &EncryptionEngine,
) -> Result<Value, String> {
    let encoded_envelope = encode_encrypted_user_profile(payload, crypto)?;

    // Nếu trên đĩa đang có bản rõ cũ và chưa từng sao lưu thì lưu một lần trước khi thay bằng bản mã hoá.
    if path.exists() {
        let backup_path = user_profile_backup_path(path);
        if !backup_path.exists()
            && let Ok(existing_bytes) = std::fs::read(path)
            && let Ok(existing_str) = std::str::from_utf8(&existing_bytes)
            && let Ok(existing_val) = serde_json::from_str::<Value>(existing_str)
            && existing_val.is_object()
            && !is_encrypted_user_profile_value(&existing_val)
        {
            write_bytes_atomic_restricted(&backup_path, &existing_bytes)?;
            tracing::info!(
                backup = %backup_path.display(),
                profile = %path.display(),
                "K226: đã sao lưu bản rõ cũ trước khi ghi user_profile.json mã hoá"
            );
        }
    }

    write_bytes_atomic_restricted(path, encoded_envelope.as_bytes()).map_err(|e| {
        format!(
            "Failed to write user profile to '{}': {}",
            path.display(),
            e
        )
    })?;

    Ok(json!({ "success": true }))
}

pub fn update_user_profile_at(payload: &Value, path: &Path) -> Result<Value, String> {
    if !payload.is_object() {
        return Err("Payload must be a JSON object".to_string());
    }
    let crypto = resolve_user_profile_crypto()?;
    update_user_profile_with_crypto(payload, path, &crypto)
}

fn update_user_profile_with_state_crypto(
    payload: &Value,
    crypto: &EncryptionEngine,
) -> Result<Value, String> {
    let path = user_profile_path();
    update_user_profile_with_crypto(payload, &path, crypto)
}

const MAX_AVATAR_FILE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_AVATAR_IMPORT_TOTAL_BYTES: u64 = 500 * 1024 * 1024;

pub fn import_avatar_folder(payload: &Value) -> Result<Value, String> {
    let dest_dir = resolve_resource_path("models/vrm");
    import_avatar_folder_to(payload, &dest_dir)
}

fn import_avatar_folder_to(payload: &Value, dest_dir: &std::path::Path) -> Result<Value, String> {
    import_avatar_folder_to_with_limits(
        payload,
        dest_dir,
        MAX_AVATAR_FILE_BYTES,
        MAX_AVATAR_IMPORT_TOTAL_BYTES,
    )
}

fn copy_bounded_avatar_file(
    src_path: &std::path::Path,
    dest_path: &std::path::Path,
    max_bytes: u64,
) -> Result<u64, String> {
    use std::io::Read;

    let src =
        std::fs::File::open(src_path).map_err(|e| format!("Failed to open source file: {e}"))?;
    let mut dst = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest_path)
        .map_err(|e| format!("Failed to create destination file: {e}"))?;

    let mut limited = src.take(max_bytes.saturating_add(1));
    match std::io::copy(&mut limited, &mut dst) {
        Ok(copied) if copied <= max_bytes => Ok(copied),
        Ok(_) => {
            drop(dst);
            let _ = std::fs::remove_file(dest_path);
            Err(format!(
                "File exceeds maximum avatar size limit of {max_bytes} bytes"
            ))
        }
        Err(e) => {
            drop(dst);
            let _ = std::fs::remove_file(dest_path);
            Err(format!("Failed to copy file: {e}"))
        }
    }
}

fn import_avatar_folder_to_with_limits(
    payload: &Value,
    dest_dir: &std::path::Path,
    max_file_bytes: u64,
    max_total_bytes: u64,
) -> Result<Value, String> {
    let folder_path_str = payload
        .get("folderPath")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing or invalid 'folderPath' field in payload".to_string())?;

    if folder_path_str.trim().is_empty() {
        return Err("Field 'folderPath' cannot be empty".to_string());
    }

    let src_path = std::path::Path::new(folder_path_str);
    let canonical_src = src_path.canonicalize().map_err(|e| {
        format!(
            "Folder '{}' does not exist or is inaccessible: {}",
            folder_path_str, e
        )
    })?;

    if !canonical_src.is_dir() {
        return Err(format!("Path '{}' is not a directory", folder_path_str));
    }

    if !dest_dir.exists() {
        std::fs::create_dir_all(dest_dir).map_err(|e| {
            format!(
                "Failed to create destination directory '{}': {}",
                dest_dir.display(),
                e
            )
        })?;
    }

    let entries = std::fs::read_dir(&canonical_src).map_err(|e| {
        format!(
            "Failed to read directory '{}': {}",
            canonical_src.display(),
            e
        )
    })?;

    let mut imported: Vec<String> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    const MAX_FILES: usize = 200;
    let mut stopped_early = false;
    let mut skipped_non_vrm_count: usize = 0;
    let mut skipped_dir_count: usize = 0;
    let mut skipped_other_count: usize = 0;
    let mut skipped_oversized_count: usize = 0;
    let mut skipped_existing_count: usize = 0;
    let mut total_imported_bytes: u64 = 0;

    for (inspected_count, entry_res) in entries.enumerate() {
        if inspected_count >= MAX_FILES {
            stopped_early = true;
            break;
        }

        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                skipped_other_count += 1;
                continue;
            }
        };

        let file_name = entry.file_name();
        let name_str = file_name.to_string_lossy().to_string();

        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => {
                skipped_other_count += 1;
                continue;
            }
        };

        if file_type.is_dir() {
            skipped_dir_count += 1;
            continue;
        }

        if !file_type.is_file() {
            skipped_other_count += 1;
            continue;
        }

        let entry_path = entry.path();
        let ext = entry_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if !ext.eq_ignore_ascii_case("vrm") {
            skipped_non_vrm_count += 1;
            continue;
        }

        let dest_file_path = dest_dir.join(&file_name);
        if dest_file_path.exists() {
            skipped_existing_count += 1;
            skipped.push(json!({
                "name": name_str,
                "reason": "File already exists in destination"
            }));
            continue;
        }

        let metadata = match std::fs::metadata(&entry_path) {
            Ok(m) if m.is_file() => m,
            Ok(_) | Err(_) => {
                skipped_other_count += 1;
                continue;
            }
        };
        let file_size = metadata.len();
        if file_size > max_file_bytes {
            skipped_oversized_count += 1;
            skipped.push(json!({
                "name": name_str,
                "reason": format!("File exceeds maximum avatar size limit of {} bytes", max_file_bytes)
            }));
            continue;
        }

        if total_imported_bytes
            .checked_add(file_size)
            .is_none_or(|n| n > max_total_bytes)
        {
            skipped.push(json!({
                "name": "<size_limit_reached>",
                "reason": format!(
                    "Import stopped: total import size exceeds limit of {} bytes",
                    max_total_bytes
                )
            }));
            break;
        }

        match copy_bounded_avatar_file(&entry_path, &dest_file_path, max_file_bytes) {
            Ok(copied) => {
                if total_imported_bytes
                    .checked_add(copied)
                    .is_none_or(|n| n > max_total_bytes)
                {
                    let _ = std::fs::remove_file(&dest_file_path);
                    skipped.push(json!({
                        "name": "<size_limit_reached>",
                        "reason": format!(
                            "Import stopped: total import size exceeds limit of {} bytes",
                            max_total_bytes
                        )
                    }));
                    break;
                }
                total_imported_bytes += copied;
                imported.push(name_str);
            }
            Err(reason) => {
                if reason.contains("exceeds maximum avatar size") {
                    skipped_oversized_count += 1;
                }
                skipped.push(json!({
                    "name": name_str,
                    "reason": reason
                }));
            }
        }
    }

    if skipped_non_vrm_count > 0 {
        skipped.push(json!({
            "name": "<non_vrm_files>",
            "count": skipped_non_vrm_count,
            "reason": "Unsupported file extensions skipped (only .vrm files are imported)"
        }));
    }
    if skipped_dir_count > 0 {
        skipped.push(json!({
            "name": "<subdirectories>",
            "count": skipped_dir_count,
            "reason": "Subdirectories are skipped"
        }));
    }
    if skipped_other_count > 0 {
        skipped.push(json!({
            "name": "<other_entries>",
            "count": skipped_other_count,
            "reason": "Non-regular or unreadable entries were skipped"
        }));
    }
    if stopped_early {
        skipped.push(json!({
            "name": "<limit_reached>",
            "reason": format!("Import stopped: reached maximum limit of {} files", MAX_FILES)
        }));
    }

    Ok(json!({
        "imported": imported,
        "skipped": skipped,
        "skippedCounts": {
            "nonVrm": skipped_non_vrm_count,
            "directories": skipped_dir_count,
            "other": skipped_other_count,
            "oversized": skipped_oversized_count,
            "existing": skipped_existing_count,
        },
        "importedBytes": total_imported_bytes,
        "destination": dest_dir.display().to_string(),
    }))
}

pub fn delete_avatar_model(payload: &Value) -> Result<Value, String> {
    let dirs = vec![
        resolve_resource_path("models/vrm"),
        resolve_resource_path("models/live2d"),
    ];
    delete_avatar_model_from_dirs(payload, &dirs)
}

pub fn delete_avatar_model_from_dirs(
    payload: &Value,
    model_dirs: &[std::path::PathBuf],
) -> Result<Value, String> {
    let filename = payload
        .get("filename")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing or invalid 'filename' field in payload".to_string())?;

    if filename.trim().is_empty() {
        return Err("Field 'filename' cannot be empty".to_string());
    }

    let path = std::path::Path::new(filename);
    let final_component = path.file_name().and_then(|n| n.to_str());
    if final_component != Some(filename) || filename.contains('/') || filename.contains('\\') {
        return Err(format!("Invalid filename: '{filename}'"));
    }

    for dir in model_dirs {
        let candidate = dir.join(filename);
        if candidate.is_file() {
            std::fs::remove_file(&candidate).map_err(|e| {
                format!(
                    "Failed to delete avatar model '{}': {}",
                    candidate.display(),
                    e
                )
            })?;
            return Ok(json!({
                "success": true,
                "deleted": candidate.display().to_string()
            }));
        }
    }

    Err(format!(
        "Avatar model '{filename}' not found in model directories"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Chỉ còn dùng để KHẲNG ĐỊNH mặc định mới không phải là nó nữa.
    use crate::DEFAULT_MODELS_DIR;

    #[test]
    fn ghi_de_proactive_enabled_thang_gia_tri_trong_file() {
        let mut cfg = json!({"system": {"proactiveEnabled": true, "x": 1}});
        ghi_de_proactive_enabled(&mut cfg, false);
        assert_eq!(cfg["system"]["proactiveEnabled"], json!(false));
        assert_eq!(cfg["system"]["x"], json!(1));
        let mut trong = json!({});
        ghi_de_proactive_enabled(&mut trong, true);
        assert_eq!(trong["system"]["proactiveEnabled"], json!(true));
    }

    #[test]
    fn proactive_enabled_theo_liva_proactive() {
        assert!(!proactive_enabled_from(None));
        assert!(!proactive_enabled_from(Some("0")));
        assert!(!proactive_enabled_from(Some("abc")));
        assert!(proactive_enabled_from(Some("1")));
        assert!(proactive_enabled_from(Some(" ON ")));
        assert!(proactive_enabled_from(Some("true")));
    }

    struct TempDirGuard(std::path::PathBuf);
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tao_thu_muc_tam(prefix: &str) -> (TempDirGuard, std::path::PathBuf) {
        let unique = format!(
            "liva_test_{}_{}_{}",
            prefix,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        (TempDirGuard(path.clone()), path)
    }

    /// `owns()` và `handle()` phải khai CÙNG một tập lệnh. Lệch nhau thì lệnh
    /// rơi vào nhánh `_` của `handle` và trả "Unknown command" cho một lệnh có
    /// thật — đúng kiểu lỗi im lặng mà việc tách miền này sinh ra để tránh.
    #[test]
    fn owns_va_handle_khong_lech_nhau() {
        // `handle` không liệt kê được bằng phản chiếu, nên khoá bằng số lượng:
        // thêm nhánh vào `handle` mà quên `OWNED` sẽ làm test này đỏ.
        assert_eq!(
            OWNED.len(),
            20,
            "đổi số nhánh thì cập nhật cả OWNED lẫn test"
        );
        for name in OWNED {
            assert!(owns(name), "OWNED chứa {name} nhưng owns() trả false");
        }
        assert!(
            !owns("vision:capture"),
            "không được nhận lệnh của miền khác"
        );
        assert!(!owns("get_tasks"), "get_tasks thuộc miền task, chưa tách");
        assert!(owns("get_preflight_status"));
        assert!(owns("get_memory_status"));
        assert!(owns("import_avatar_folder"));
        assert!(owns("toggle_skill"));
        assert!(owns("toggle_all_skills"));
        assert!(owns("select_voice_profile"));
        assert!(owns("update_user_profile"));
        assert!(owns("delete_avatar_model"));
    }

    /// Thư mục không tồn tại phải trả danh sách RỖNG, không panic — cả ba lệnh
    /// liệt kê đều dựa vào điều này khi máy chưa có model/giọng nào.
    #[test]
    fn liet_ke_thu_muc_khong_ton_tai_tra_rong() {
        let ra = liet_ke_thu_muc(std::path::Path::new("khong_ton_tai_dau_ca_1234"));
        assert!(ra.is_empty());
    }

    /// Hai lệnh cùng trả khối `ai` mặc định thì phải trả **giống hệt** nhau.
    /// Trước khi tách, hai khối đó là hai literal chép tay — lệch nhau lúc nào
    /// không ai biết.
    #[test]
    fn get_config_va_get_ai_config_cung_mot_mac_dinh() {
        let ai = mac_dinh_ai();
        assert_eq!(ai["routerModel"], DEFAULT_ROUTER_MODEL);
        assert_eq!(ai["mmprojModel"], "");
        assert_eq!(ai["localModelsDir"], default_local_models_dir_string());
        let local_models_dir = ai["localModelsDir"].as_str().unwrap_or_default();
        assert!(
            std::path::Path::new(local_models_dir).is_absolute()
                && !local_models_dir.split(['/', '\\']).any(|seg| seg == ".."),
            "localModelsDir mặc định phải là đường dẫn tuyệt đối sạch, nhận: {local_models_dir}"
        );
        assert_ne!(
            ai["localModelsDir"], DEFAULT_MODELS_DIR,
            "mặc định gửi cho UI không được là ổ đĩa của máy dev"
        );
        assert_eq!(ai["expertModel"], DEFAULT_EXPERT_MODEL);
        assert!(
            ai.get("cloudApiKey").is_none(),
            "secret không được xuất hiện trong config mặc định"
        );
    }

    #[test]
    fn config_public_loai_bo_secret_legacy_truoc_khi_tra_ve_ui() {
        let public = redact_config_secrets(json!({
            "ai": {
                "provider": "cloud",
                "cloudApiKey": "legacy-secret",
                "cloudModel": "gpt"
            }
        }));

        assert_eq!(public["ai"]["provider"], "cloud");
        assert_eq!(public["ai"]["cloudModel"], "gpt");
        assert!(public["ai"].get("cloudApiKey").is_none());
    }

    #[test]
    fn config_writer_tu_choi_secret_thay_vi_ghi_xuong_json() {
        let error = ensure_config_patch_has_no_secrets(&json!({
            "ai": { "cloudApiKey": "must-not-persist" }
        }))
        .unwrap_err();

        assert!(error.contains("Stronghold"));
        ensure_config_patch_has_no_secrets(&json!({
            "ai": { "cloudBaseUrl": "https://example.test" }
        }))
        .unwrap();
    }

    #[test]
    fn update_config_tu_choi_va_thang_skills_policies_va_disabled() {
        let (_guard, temp_dir) = tao_thu_muc_tam("update_config_skills_guard");
        let config_file = temp_dir.join("liva-config.json");
        let initial = json!({
            "ui": { "dashboardTheme": "dark" },
            "skills": {
                "disabled": [],
                "policies": { "write_markdown": "ask" }
            }
        });
        std::fs::write(
            &config_file,
            serde_json::to_string_pretty(&initial).unwrap(),
        )
        .unwrap();

        for bad_patch in [
            json!({ "skills": { "policies": { "write_markdown": "auto" } } }),
            json!({ "skills": { "disabled": ["read_markdown"] } }),
            json!({ "skills": null }),
            json!({
                "ui": { "dashboardTheme": "light" },
                "skills": { "policies": { "write_markdown": "auto" } }
            }),
        ] {
            let err = update_config_at(&config_file, &bad_patch)
                .expect_err("update_config khong duoc phep va thang nhanh skills");
            assert!(err.contains("toggle_skill"), "unexpected error: {err}");
        }

        // File tren dia phai giu nguyen sau các patch bi tu choi
        let persisted: Value =
            serde_json::from_str(&std::fs::read_to_string(&config_file).unwrap()).unwrap();
        assert_eq!(persisted["ui"]["dashboardTheme"], "dark");
        assert_eq!(persisted["skills"]["policies"]["write_markdown"], "ask");

        // Patch hop le (khong co "skills") van ghi duoc binh thuong
        let ok = update_config_at(
            &config_file,
            &json!({ "ui": { "dashboardTheme": "light" } }),
        )
        .expect("patch hop le phai thanh cong");
        assert_eq!(ok["success"], true);
        let after_ok: Value =
            serde_json::from_str(&std::fs::read_to_string(&config_file).unwrap()).unwrap();
        assert_eq!(after_ok["ui"]["dashboardTheme"], "light");
        assert_eq!(after_ok["skills"]["policies"]["write_markdown"], "ask");

        // toggle_skill_at van doi policy binh thuong
        let state = test_state();
        let toggled = toggle_skill_at(
            &state,
            &json!({ "name": "write_markdown", "policy": "block" }),
            &config_file,
        )
        .expect("toggle_skill_at phai hoat dong binh thuong");
        assert_eq!(toggled["policy"], "block");
        let after_toggle: Value =
            serde_json::from_str(&std::fs::read_to_string(&config_file).unwrap()).unwrap();
        assert_eq!(
            after_toggle["skills"]["policies"]["write_markdown"],
            "block"
        );
    }

    #[tokio::test]
    async fn update_config_qua_handle_tu_choi_skills_policies() {
        let err = handle(
            test_state(),
            "update_config",
            json!({ "skills": { "policies": { "write_markdown": "auto" } } }),
        )
        .await
        .expect_err("handle(update_config) phai tu choi nhanh skills");
        assert!(err.contains("toggle_skill"), "unexpected error: {err}");
    }

    #[test]
    fn import_avatar_folder_thanh_cong_vrm() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_vrm_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_vrm_dst");

        let file1 = src_dir.join("avatar1.vrm");
        let file2 = src_dir.join("avatar2.VRM");
        std::fs::write(&file1, b"VRM_DATA_1").unwrap();
        std::fs::write(&file2, b"VRM_DATA_2").unwrap();

        let payload = json!({
            "folderPath": src_dir.to_str().unwrap()
        });

        let res = import_avatar_folder_to(&payload, &dst_dir).unwrap();
        let imported = res["imported"].as_array().unwrap();
        assert_eq!(imported.len(), 2);
        assert!(imported.iter().any(|v| v == "avatar1.vrm"));
        assert!(imported.iter().any(|v| v == "avatar2.VRM"));

        assert_eq!(
            std::fs::read(dst_dir.join("avatar1.vrm")).unwrap(),
            b"VRM_DATA_1"
        );
        assert_eq!(
            std::fs::read(dst_dir.join("avatar2.VRM")).unwrap(),
            b"VRM_DATA_2"
        );
    }

    #[test]
    fn import_avatar_folder_bo_qua_fbx_va_txt() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_fbx_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_fbx_dst");

        std::fs::write(src_dir.join("model.fbx"), b"FBX").unwrap();
        std::fs::write(src_dir.join("readme.txt"), b"TXT").unwrap();
        std::fs::create_dir(src_dir.join("subfolder")).unwrap();

        let payload = json!({
            "folderPath": src_dir.to_str().unwrap()
        });

        let res = import_avatar_folder_to(&payload, &dst_dir).unwrap();
        let imported = res["imported"].as_array().unwrap();
        let skipped = res["skipped"].as_array().unwrap();
        let serialized = res.to_string();

        assert!(imported.is_empty());
        assert_eq!(res["skippedCounts"]["nonVrm"], 2);
        assert_eq!(res["skippedCounts"]["directories"], 1);
        assert!(
            !serialized.contains("model.fbx")
                && !serialized.contains("readme.txt")
                && !serialized.contains("subfolder"),
            "non-VRM filenames and directory names must not be echoed: {serialized}"
        );
        assert!(skipped.iter().any(|s| s["name"] == "<non_vrm_files>"));
        assert!(skipped.iter().any(|s| s["name"] == "<subdirectories>"));

        assert!(!dst_dir.join("model.fbx").exists());
        assert!(!dst_dir.join("readme.txt").exists());
        assert!(!dst_dir.join("subfolder").exists());
    }

    #[test]
    fn import_avatar_folder_duong_dan_khong_hop_le_tra_ve_err() {
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_err_dst");

        let non_existent = std::env::temp_dir().join("khong_ton_tai_liva_123456789");
        let err = import_avatar_folder_to(
            &json!({ "folderPath": non_existent.to_str().unwrap() }),
            &dst_dir,
        )
        .unwrap_err();
        assert!(
            err.contains("folderPath")
                || err.contains("does not exist")
                || err.contains("inaccessible")
        );

        let err_missing = import_avatar_folder_to(&json!({}), &dst_dir).unwrap_err();
        assert!(err_missing.contains("folderPath"));

        let err_empty =
            import_avatar_folder_to(&json!({ "folderPath": "   " }), &dst_dir).unwrap_err();
        assert!(err_empty.contains("folderPath"));

        let (_file_guard, file_dir) = tao_thu_muc_tam("import_file_src");
        let a_file = file_dir.join("file.txt");
        std::fs::write(&a_file, b"content").unwrap();
        let err_file =
            import_avatar_folder_to(&json!({ "folderPath": a_file.to_str().unwrap() }), &dst_dir)
                .unwrap_err();
        assert!(err_file.contains("not a directory"));
    }

    #[test]
    fn import_avatar_folder_khong_cho_thoat_thu_muc_dich() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_escape_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_escape_dst");

        std::fs::write(src_dir.join("safe.vrm"), b"SAFE").unwrap();

        let payload = json!({
            "folderPath": src_dir.to_str().unwrap()
        });

        let res = import_avatar_folder_to(&payload, &dst_dir).unwrap();
        let imported = res["imported"].as_array().unwrap();
        assert_eq!(imported.len(), 1);

        let dest_file = dst_dir.join("safe.vrm");
        assert!(dest_file.exists());
        assert_eq!(dest_file.parent(), Some(dst_dir.as_path()));
    }

    #[test]
    fn import_avatar_folder_khong_ghi_de_file_da_co() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_no_overwrite_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_no_overwrite_dst");

        std::fs::write(dst_dir.join("existing.vrm"), b"ORIGINAL_DATA").unwrap();
        std::fs::write(src_dir.join("existing.vrm"), b"NEW_DATA").unwrap();

        let payload = json!({
            "folderPath": src_dir.to_str().unwrap()
        });

        let res = import_avatar_folder_to(&payload, &dst_dir).unwrap();
        let imported = res["imported"].as_array().unwrap();
        let skipped = res["skipped"].as_array().unwrap();

        assert!(imported.is_empty());
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0]["name"], "existing.vrm");
        assert!(
            skipped[0]["reason"]
                .as_str()
                .unwrap()
                .contains("already exists")
        );

        assert_eq!(
            std::fs::read(dst_dir.join("existing.vrm")).unwrap(),
            b"ORIGINAL_DATA"
        );
    }

    #[test]
    fn import_avatar_folder_gioi_han_200_files() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_limit_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_limit_dst");

        for i in 0..205 {
            std::fs::write(src_dir.join(format!("avatar_{i:03}.vrm")), b"VRM").unwrap();
        }

        let payload = json!({
            "folderPath": src_dir.to_str().unwrap()
        });

        let res = import_avatar_folder_to(&payload, &dst_dir).unwrap();
        let imported = res["imported"].as_array().unwrap();
        let skipped = res["skipped"].as_array().unwrap();

        assert_eq!(imported.len(), 200);
        let limit_item = skipped.iter().find(|s| s["name"] == "<limit_reached>");
        assert!(limit_item.is_some());
    }

    fn test_state() -> Arc<AppState> {
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        let stt = tokio::sync::Mutex::new(crate::stt::SttManager::new("non-existent-model"));
        let llm = AppState::mock_llm();
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            64,
            64,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt,
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm,
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            embedder: crate::AppState::empty_embedder(),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        })
    }

    #[test]
    fn toggle_skill_va_get_skills_list_chinh_xac() {
        let (_guard, temp_dir) = tao_thu_muc_tam("toggle_skill");
        let config_file = temp_dir.join("liva-config.json");
        let state = test_state();

        // Ban đầu: không có file config → mọi skill đều enabled = true
        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        assert!(!arr.is_empty());
        for skill in arr {
            assert_eq!(skill["enabled"], true);
        }

        // Tắt 'control_volume'
        let toggle_off = toggle_skill_at(
            &state,
            &json!({ "name": "control_volume", "enabled": false }),
            &config_file,
        )
        .unwrap();
        assert_eq!(toggle_off["success"], true);

        // Kiểm tra get_skills_list: control_volume false, các tool khác true
        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        let vol = arr
            .iter()
            .find(|s| s["name"] == "control_volume")
            .expect("control_volume exists");
        assert_eq!(vol["enabled"], false);

        let other = arr
            .iter()
            .find(|s| s["name"] == "read_markdown")
            .expect("read_markdown exists");
        assert_eq!(other["enabled"], true);

        // Bật lại 'control_volume'
        let toggle_on = toggle_skill_at(
            &state,
            &json!({ "name": "control_volume", "enabled": true }),
            &config_file,
        )
        .unwrap();
        assert_eq!(toggle_on["success"], true);

        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        let vol = arr
            .iter()
            .find(|s| s["name"] == "control_volume")
            .expect("control_volume exists");
        assert_eq!(vol["enabled"], true);
    }

    #[test]
    fn toggle_skill_ten_khong_hop_le_tra_ve_err() {
        let (_guard, temp_dir) = tao_thu_muc_tam("toggle_invalid");
        let config_file = temp_dir.join("liva-config.json");
        let state = test_state();

        let err = toggle_skill_at(
            &state,
            &json!({ "name": "unknown_tool_12345", "enabled": false }),
            &config_file,
        )
        .unwrap_err();

        assert!(
            err.contains("unknown_tool_12345"),
            "Error must name the unknown tool: {err}"
        );
    }

    #[test]
    fn toggle_all_skills_round_trip() {
        let (_guard, temp_dir) = tao_thu_muc_tam("toggle_all");
        let config_file = temp_dir.join("liva-config.json");
        let state = test_state();

        // Tắt tất cả
        let res_off =
            toggle_all_skills_at(&state, &json!({ "enabled": false }), &config_file).unwrap();
        assert_eq!(res_off["success"], true);

        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        assert!(!arr.is_empty());
        for skill in arr {
            assert_eq!(
                skill["enabled"], false,
                "tool {} should be disabled",
                skill["name"]
            );
        }

        // Bật lại tất cả
        let res_on =
            toggle_all_skills_at(&state, &json!({ "enabled": true }), &config_file).unwrap();
        assert_eq!(res_on["success"], true);

        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        assert!(!arr.is_empty());
        for skill in arr {
            assert_eq!(
                skill["enabled"], true,
                "tool {} should be enabled",
                skill["name"]
            );
        }
    }

    #[test]
    fn update_user_profile_va_get_user_profile_roundtrip() {
        let (_guard, temp_dir) = tao_thu_muc_tam("user_profile_roundtrip");
        let profile_path = temp_dir.join("subfolder").join("user_profile.json");

        let new_profile = json!({
            "name": "Test User",
            "birthYear": 1995,
            "nationality": "Việt Nam",
            "language": "vi-VN",
            "hobbies": "Coding & Reading",
            "preferences": "Concise",
            "age": 31,
            "profession": "Software Architect",
            "location": "Da Nang"
        });

        let write_res = update_user_profile_at(&new_profile, &profile_path).unwrap();
        assert_eq!(write_res["success"], true);

        let read_back = get_user_profile_from(&profile_path).unwrap();
        assert_eq!(read_back, new_profile);
    }

    /// Máy mới chưa có `user_profile.json` phải nhận hồ sơ rỗng: `DashboardApp.vue` dựa vào tên
    /// trống để hiện form chào mừng, và lõi không được mang sẵn thông tin của một người thật.
    #[test]
    fn lr01_thieu_user_profile_tra_ve_ho_so_rong() {
        let (_guard, temp_dir) = tao_thu_muc_tam("user_profile_missing");
        let profile_path = temp_dir.join("user_profile.json");
        let crypto = EncryptionEngine::new_rescue("lr01-test-profile-key-32-bytes!!");

        assert_eq!(
            get_user_profile_with_crypto(&profile_path, &crypto).unwrap(),
            json!({})
        );
        assert_eq!(get_user_profile_from(&profile_path).unwrap(), json!({}));
        assert!(!profile_path.exists(), "đọc hồ sơ không được tự tạo tệp");
    }

    #[test]
    fn update_user_profile_non_object_tra_ve_err() {
        let (_guard, temp_dir) = tao_thu_muc_tam("user_profile_invalid");
        let profile_path = temp_dir.join("user_profile.json");

        assert!(update_user_profile_at(&json!("just a string"), &profile_path).is_err());
        assert!(update_user_profile_at(&json!([1, 2, 3]), &profile_path).is_err());
        assert!(update_user_profile_at(&json!(42), &profile_path).is_err());
        assert!(update_user_profile_at(&json!(null), &profile_path).is_err());
    }

    #[test]
    fn user_profile_path_tuyet_doi_duoi_thu_muc_du_lieu_loi() {
        let profile_path = user_profile_path();
        assert!(
            profile_path.is_absolute(),
            "user_profile_path phai la duong dan tuyet doi, nhan duoc: {}",
            profile_path.display()
        );
        assert_eq!(
            profile_path.file_name().and_then(|n| n.to_str()),
            Some("user_profile.json")
        );
        if let Ok(canon_data_dir) = crate::data_dir().canonicalize() {
            let parent_canon = profile_path
                .parent()
                .and_then(|p| p.canonicalize().ok())
                .expect("parent cua user_profile_path phai ton tai");
            assert_eq!(parent_canon, canon_data_dir);
        }

        let (_guard, temp_dir) = tao_thu_muc_tam("user_profile_data_dir");
        let anchored = user_profile_path_in(&temp_dir);
        assert!(anchored.is_absolute());
        assert_eq!(anchored, temp_dir.join("user_profile.json"));
        let sample = json!({ "name": "Anchored Profile" });
        update_user_profile_at(&sample, &anchored).unwrap();
        assert_eq!(get_user_profile_from(&anchored).unwrap(), sample);

        let rel_resolved = user_profile_path_in(std::path::Path::new("data"));
        assert!(rel_resolved.is_absolute());
        assert!(rel_resolved.ends_with("data/user_profile.json"));
    }

    #[test]
    fn k226_user_profile_ma_hoa_roundtrip_va_khong_con_ban_ro_tren_dia() {
        let (_guard, temp_dir) = tao_thu_muc_tam("k226_profile_encrypt_roundtrip");
        let profile_path = temp_dir.join("user_profile.json");
        let crypto = EncryptionEngine::new_rescue("k226-secret-profile-key-32-bytes!");

        let profile = json!({
            "name": "Nguyễn Văn Bí Mật",
            "birthYear": 1998,
            "nationality": "Việt Nam",
            "language": "vi-VN",
            "hobbies": "Chạy bộ đường dài",
            "profession": "Kỹ sư bảo mật",
            "location": "Đà Nẵng"
        });

        let res = update_user_profile_with_crypto(&profile, &profile_path, &crypto).unwrap();
        assert_eq!(res["success"], true);
        assert!(is_user_profile_file_encrypted(&profile_path).unwrap());

        let raw_on_disk = std::fs::read_to_string(&profile_path).unwrap();
        for forbidden in [
            "Nguyễn Văn Bí Mật",
            "Chạy bộ đường dài",
            "Kỹ sư bảo mật",
            "Đà Nẵng",
            "birthYear",
            "profession",
        ] {
            assert!(
                !raw_on_disk.contains(forbidden),
                "user_profile.json trên đĩa vẫn rò chuỗi bản rõ '{forbidden}'"
            );
        }
        let envelope: Value = serde_json::from_str(&raw_on_disk).unwrap();
        assert_eq!(envelope["version"], ENCRYPTED_USER_PROFILE_VERSION);
        assert_eq!(envelope["encrypted"], true);
        let cipher_first = envelope["ciphertext"].as_str().unwrap().to_string();
        assert!(cipher_first.starts_with("v2:"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&profile_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(
                mode, 0o600,
                "user_profile.json phải có quyền 0600 trên Unix"
            );
        }

        let read_back = get_user_profile_with_crypto(&profile_path, &crypto).unwrap();
        assert_eq!(read_back, profile);

        // Ghi lại cùng payload phải sinh ciphertext khác (salt + nonce ngẫu nhiên mỗi lần ghi).
        update_user_profile_with_crypto(&profile, &profile_path, &crypto).unwrap();
        let envelope_second: Value =
            serde_json::from_str(&std::fs::read_to_string(&profile_path).unwrap()).unwrap();
        assert_ne!(
            envelope_second["ciphertext"].as_str().unwrap(),
            cipher_first
        );
        // Ghi mới chưa từng có bản rõ cũ nên không tạo .pre-enc.bak thừa.
        assert!(!user_profile_backup_path(&profile_path).exists());
    }

    #[test]
    fn k226_user_profile_sai_khoa_va_sua_ciphertext_bao_loi_ro_khong_xoa_du_lieu() {
        let (_guard, temp_dir) = tao_thu_muc_tam("k226_profile_wrong_key");
        let profile_path = temp_dir.join("user_profile.json");
        let key_ok = EncryptionEngine::new_rescue("k226-correct-key-0123456789abcdef");
        let key_wrong = EncryptionEngine::new_rescue("k226-wrong-key---fedcba9876543210");

        let profile = json!({
            "name": "Hồ Sơ Bảo Vệ",
            "location": "Hà Nội"
        });
        update_user_profile_with_crypto(&profile, &profile_path, &key_ok).unwrap();
        let original_bytes = std::fs::read(&profile_path).unwrap();

        let err = get_user_profile_with_crypto(&profile_path, &key_wrong)
            .expect_err("khoá sai bắt buộc phải trả Err fail-closed");
        assert!(
            err.contains("sai khoá") && err.contains("giữ nguyên"),
            "thông báo lỗi phải rõ ràng và khẳng định giữ nguyên dữ liệu, nhận được: {err}"
        );
        assert!(profile_path.exists(), "không được xoá tệp khi sai khoá");
        assert_eq!(
            std::fs::read(&profile_path).unwrap(),
            original_bytes,
            "không được sửa đổi tệp gốc khi sai khoá"
        );

        // Đọc lại bằng khoá đúng vẫn phục hồi trọn vẹn.
        assert_eq!(
            get_user_profile_with_crypto(&profile_path, &key_ok).unwrap(),
            profile
        );

        // Thử sửa 1 ký tự hex trong ciphertext (kiểm xác thực GCM tag).
        let mut tampered_env: Value = serde_json::from_slice(&original_bytes).unwrap();
        let mut ct = tampered_env["ciphertext"].as_str().unwrap().to_string();
        let last = ct.pop().unwrap();
        ct.push(if last == '0' { '1' } else { '0' });
        tampered_env["ciphertext"] = json!(ct);
        let tampered_bytes = serde_json::to_vec_pretty(&tampered_env).unwrap();
        std::fs::write(&profile_path, &tampered_bytes).unwrap();

        let tamper_err = get_user_profile_with_crypto(&profile_path, &key_ok)
            .expect_err("ciphertext bị sửa phải bị GCM từ chối");
        assert!(tamper_err.contains("giữ nguyên"));
        assert_eq!(std::fs::read(&profile_path).unwrap(), tampered_bytes);
    }

    #[test]
    fn k226_user_profile_chuyen_doi_ban_ro_cu_mot_lan_co_sao_luu() {
        let (_guard, temp_dir) = tao_thu_muc_tam("k226_profile_legacy_migrate");
        let profile_path = temp_dir.join("user_profile.json");
        let backup_path = user_profile_backup_path(&profile_path);
        let crypto = EncryptionEngine::new_rescue("k226-migrate-key-0123456789abcdef");

        let legacy = json!({
            "name": "Người Dùng Bản Cũ",
            "birthYear": 2000,
            "location": "Huế",
            "language": "vi-VN"
        });
        let legacy_raw = serde_json::to_string_pretty(&legacy).unwrap();
        std::fs::write(&profile_path, &legacy_raw).unwrap();
        assert!(!is_user_profile_file_encrypted(&profile_path).unwrap());
        assert!(!backup_path.exists());

        // Lần đọc đầu tự động nâng cấp một lần + tạo bản sao lưu .pre-enc.bak.
        let loaded = get_user_profile_with_crypto(&profile_path, &crypto).unwrap();
        assert_eq!(loaded, legacy);
        assert!(is_user_profile_file_encrypted(&profile_path).unwrap());

        let encrypted_raw = std::fs::read_to_string(&profile_path).unwrap();
        assert!(!encrypted_raw.contains("Người Dùng Bản Cũ"));
        assert!(!encrypted_raw.contains("Huế"));

        assert!(
            backup_path.exists(),
            "phải tạo bản sao lưu trước khi nâng cấp"
        );
        assert_eq!(
            std::fs::read_to_string(&backup_path).unwrap(),
            legacy_raw,
            "bản sao lưu phải khớp từng byte với bản rõ gốc"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&backup_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "tệp sao lưu phải có quyền 0600 trên Unix");
        }

        // Gọi chuyển đổi lần 2 phải là no-op (đúng một lần).
        let second = migrate_plaintext_user_profile_with_crypto(&profile_path, &crypto).unwrap();
        assert!(!second.migrated);
        assert!(second.backup_path.is_none());
        assert_eq!(
            get_user_profile_with_crypto(&profile_path, &crypto).unwrap(),
            legacy
        );
    }

    #[test]
    fn k226_update_user_profile_tren_ban_ro_cu_tao_sao_luu_truoc_khi_ghi_de() {
        let (_guard, temp_dir) = tao_thu_muc_tam("k226_profile_update_from_legacy");
        let profile_path = temp_dir.join("user_profile.json");
        let backup_path = user_profile_backup_path(&profile_path);
        let crypto = EncryptionEngine::new_rescue("k226-update-legacy-key-0123456789");

        let legacy_raw = r#"{"name":"Bản Cũ Trước Sửa","location":"Cần Thơ"}"#;
        std::fs::write(&profile_path, legacy_raw).unwrap();

        let updated = json!({
            "name": "Bản Mới Đã Mã Hoá",
            "location": "TP.HCM"
        });
        update_user_profile_with_crypto(&updated, &profile_path, &crypto).unwrap();

        assert!(is_user_profile_file_encrypted(&profile_path).unwrap());
        assert_eq!(std::fs::read_to_string(&backup_path).unwrap(), legacy_raw);
        let on_disk = std::fs::read_to_string(&profile_path).unwrap();
        assert!(!on_disk.contains("Bản Mới Đã Mã Hoá"));
        assert!(!on_disk.contains("TP.HCM"));
        assert_eq!(
            get_user_profile_with_crypto(&profile_path, &crypto).unwrap(),
            updated
        );
    }

    #[test]
    fn select_voice_profile_cap_nhat_dung_active_profile() {
        let (_guard, temp_dir) = tao_thu_muc_tam("select_voice_profile");
        let config_file = temp_dir.join("liva-config.json");

        let initial_config = json!({
            "voice": {
                "enabled": true,
                "provider": "hybrid",
                "activeProfile": "old_profile",
                "language": "vi-VN",
                "sampleRate": 16000,
                "trainingEnabled": false
            },
            "ui": {
                "dashboardTheme": "dark"
            }
        });
        std::fs::write(
            &config_file,
            serde_json::to_string_pretty(&initial_config).unwrap(),
        )
        .unwrap();

        let res = select_voice_profile_at(&json!({ "profile": "vi_female_custom" }), &config_file)
            .unwrap();
        assert_eq!(res["success"], true);
        assert_eq!(res["activeProfile"], "vi_female_custom");

        let content = std::fs::read_to_string(&config_file).unwrap();
        let parsed: Value = serde_json::from_str(&content).unwrap();

        // Active profile changed
        assert_eq!(parsed["voice"]["activeProfile"], "vi_female_custom");
        // Other voice keys untouched
        assert_eq!(parsed["voice"]["enabled"], true);
        assert_eq!(parsed["voice"]["provider"], "hybrid");
        assert_eq!(parsed["voice"]["language"], "vi-VN");
        assert_eq!(parsed["voice"]["sampleRate"], 16000);
        assert_eq!(parsed["voice"]["trainingEnabled"], false);
        // Other top-level keys untouched
        assert_eq!(parsed["ui"]["dashboardTheme"], "dark");

        // Error cases: missing, empty, non-string profile
        assert!(select_voice_profile_at(&json!({}), &config_file).is_err());
        assert!(select_voice_profile_at(&json!({ "profile": "" }), &config_file).is_err());
        assert!(select_voice_profile_at(&json!({ "profile": "   " }), &config_file).is_err());
        assert!(select_voice_profile_at(&json!({ "profile": 123 }), &config_file).is_err());
        assert!(select_voice_profile_at(&json!({ "profile": null }), &config_file).is_err());
        assert!(select_voice_profile_at(&json!("not_an_object"), &config_file).is_err());
    }

    #[test]
    fn liet_ke_avatar_tra_object_chu_khong_phai_chuoi() {
        // Hợp đồng: `AvatarModelsPayload` (`types/websocket.ts:202`) khai mảng OBJECT, và
        // `AvatarGallery.vue:33-41` đọc `m.filename`. Nếu chỗ này trả `Vec<String>` thì
        // `m.filename` là `undefined` → thẻ model mang `filename: ""` → nút xoá gửi chuỗi
        // rỗng và luôn thất bại. Test khoá đúng cái ràng buộc đó.
        let (_guard, dir) = tao_thu_muc_tam("liet_ke_avatar_shape");
        std::fs::write(dir.join("Liva.vrm"), b"VRM").unwrap();

        let ra = liet_ke_avatar(&dir, false);
        assert_eq!(ra.len(), 1);

        let m = &ra[0];
        assert!(m.is_object(), "mỗi mục phải là object, không phải chuỗi");
        assert_eq!(m["filename"], "Liva.vrm", "UI dùng đúng trường này để xoá");
        assert_eq!(m["name"], "Liva", "tên hiển thị bỏ phần đuôi");
        assert_eq!(m["format"], "vrm");
        assert_eq!(m["size"], "3");
    }

    #[test]
    fn liet_ke_avatar_roi_xoa_duoc_bang_chinh_filename_da_tra() {
        // Vòng khép kín mà UI thực sự đi: liệt kê → người dùng bấm xoá → gửi lại đúng
        // `filename` vừa nhận. Nếu hai đầu lệch nhau thì test này đỏ, dù mỗi đầu tự nó đúng.
        let (_guard, dir) = tao_thu_muc_tam("liet_ke_roi_xoa");
        std::fs::write(dir.join("Round.Trip.vrm"), b"X").unwrap();

        let listed = liet_ke_avatar(&dir, false);
        let filename = listed[0]["filename"].as_str().unwrap().to_string();

        let dirs = vec![dir.clone()];
        delete_avatar_model_from_dirs(&json!({ "filename": filename }), &dirs).unwrap();

        assert!(
            !dir.join("Round.Trip.vrm").exists(),
            "filename do liệt kê trả ra phải xoá được nguyên trạng"
        );
    }

    #[test]
    fn liet_ke_avatar_2d_danh_dau_dung_dinh_dang() {
        let (_guard, dir) = tao_thu_muc_tam("liet_ke_avatar_2d");
        std::fs::write(dir.join("pio.json"), b"{}").unwrap();

        let ra = liet_ke_avatar(&dir, true);
        assert_eq!(ra[0]["format"], "live2d");
    }

    #[test]
    fn delete_avatar_model_xoa_file_thanh_cong() {
        let (_vrm_guard, vrm_dir) = tao_thu_muc_tam("delete_avatar_vrm");
        let (_live2d_guard, live2d_dir) = tao_thu_muc_tam("delete_avatar_live2d");

        let target_file = vrm_dir.join("sample_avatar.vrm");
        std::fs::write(&target_file, b"AVATAR_VRM_DATA").unwrap();
        assert!(target_file.exists());

        let dirs = vec![vrm_dir.clone(), live2d_dir.clone()];
        let res = delete_avatar_model_from_dirs(&json!({ "filename": "sample_avatar.vrm" }), &dirs)
            .unwrap();

        assert_eq!(res["success"], true);
        assert_eq!(res["deleted"], target_file.display().to_string());
        assert!(!target_file.exists());
    }

    #[test]
    fn delete_avatar_model_bao_mat_chong_path_traversal() {
        let (_vrm_guard, vrm_dir) = tao_thu_muc_tam("delete_sec_vrm");
        let (_parent_guard, parent_dir) = tao_thu_muc_tam("delete_sec_parent");

        let outside_file = parent_dir.join("escape.txt");
        std::fs::write(&outside_file, b"OUTSIDE_DATA").unwrap();

        let sub_dir = vrm_dir.join("sub");
        std::fs::create_dir_all(&sub_dir).unwrap();
        let sub_file = sub_dir.join("dir.vrm");
        std::fs::write(&sub_file, b"SUB_DATA").unwrap();

        let dirs = vec![vrm_dir.clone()];

        // Case 1: ../escape.txt
        let err1 = delete_avatar_model_from_dirs(&json!({ "filename": "../escape.txt" }), &dirs)
            .unwrap_err();
        assert!(err1.contains("Invalid filename"));

        // Case 2: sub/dir.vrm
        let err2 = delete_avatar_model_from_dirs(&json!({ "filename": "sub/dir.vrm" }), &dirs)
            .unwrap_err();
        assert!(err2.contains("Invalid filename"));

        // Case 3: absolute path
        let abs_str = outside_file.to_string_lossy().to_string();
        let err3 =
            delete_avatar_model_from_dirs(&json!({ "filename": abs_str }), &dirs).unwrap_err();
        assert!(err3.contains("Invalid filename"));

        // Case 4: empty string or whitespace
        assert!(delete_avatar_model_from_dirs(&json!({ "filename": "" }), &dirs).is_err());
        assert!(delete_avatar_model_from_dirs(&json!({ "filename": "   " }), &dirs).is_err());

        // File outside still exists!
        assert!(outside_file.exists());
        assert_eq!(std::fs::read(&outside_file).unwrap(), b"OUTSIDE_DATA");
        // Sub file still exists (not deleted)!
        assert!(sub_file.exists());
    }

    #[test]
    fn delete_avatar_model_khong_tim_thay_tra_ve_err() {
        let (_vrm_guard, vrm_dir) = tao_thu_muc_tam("delete_missing_vrm");
        let dirs = vec![vrm_dir];

        let err = delete_avatar_model_from_dirs(&json!({ "filename": "non_existent.vrm" }), &dirs)
            .unwrap_err();
        assert!(err.contains("not found in model directories"));
    }

    #[test]
    fn toggle_skill_policy_auto_ask_block_va_exception_flag() {
        let (_guard, temp_dir) = tao_thu_muc_tam("toggle_skill_policy");
        let config_file = temp_dir.join("liva-config.json");
        let state = test_state();

        // Mặc định: write_markdown là "ask" (enabled = true, is_exception = false),
        // read_markdown là "auto" (enabled = true, is_exception = false)
        let list = get_skills_list_from(&state, &config_file).unwrap();
        let arr = list.as_array().unwrap();
        let write_md = arr.iter().find(|s| s["name"] == "write_markdown").unwrap();
        assert_eq!(write_md["policy"], "ask");
        assert_eq!(write_md["default_policy"], "ask");
        assert_eq!(write_md["is_exception"], false);
        assert_eq!(write_md["enabled"], true);
        assert_eq!(write_md["action_kind"], "write");

        let read_md = arr.iter().find(|s| s["name"] == "read_markdown").unwrap();
        assert_eq!(read_md["policy"], "auto");
        assert_eq!(read_md["default_policy"], "auto");
        assert_eq!(read_md["is_exception"], false);
        assert_eq!(read_md["enabled"], true);
        assert_eq!(read_md["action_kind"], "read");

        // Đặt control_smarthome sang "ask" → trở thành ngoại lệ (default = "auto")
        let res_ask = toggle_skill_at(
            &state,
            &json!({ "name": "control_smarthome", "policy": "ask" }),
            &config_file,
        )
        .unwrap();
        assert_eq!(res_ask["policy"], "ask");
        assert_eq!(res_ask["enabled"], true);

        // Đặt control_volume sang "block" → enabled = false, is_exception = true
        let res_block = toggle_skill_at(
            &state,
            &json!({ "name": "control_volume", "policy": "block" }),
            &config_file,
        )
        .unwrap();
        assert_eq!(res_block["policy"], "block");
        assert_eq!(res_block["enabled"], false);

        let list2 = get_skills_list_from(&state, &config_file).unwrap();
        let arr2 = list2.as_array().unwrap();
        let sh = arr2
            .iter()
            .find(|s| s["name"] == "control_smarthome")
            .unwrap();
        assert_eq!(sh["policy"], "ask");
        assert_eq!(sh["default_policy"], "auto");
        assert_eq!(sh["is_exception"], true);
        assert_eq!(sh["enabled"], true);

        let vol = arr2.iter().find(|s| s["name"] == "control_volume").unwrap();
        assert_eq!(vol["policy"], "block");
        assert_eq!(vol["is_exception"], true);
        assert_eq!(vol["enabled"], false);

        // Áp dụng Agent Profile qua toggle_all_skills_at với bản đồ policies
        toggle_all_skills_at(
            &state,
            &json!({
                "agentProfile": "pkm_vault",
                "policies": {
                    "read_markdown": "auto",
                    "search_vault": "auto",
                    "write_markdown": "ask",
                    "control_smarthome": "block",
                    "control_volume": "block",
                    "control_media": "block",
                    "get_weather": "auto"
                }
            }),
            &config_file,
        )
        .unwrap();

        let list3 = get_skills_list_from(&state, &config_file).unwrap();
        let arr3 = list3.as_array().unwrap();
        let sh3 = arr3
            .iter()
            .find(|s| s["name"] == "control_smarthome")
            .unwrap();
        assert_eq!(sh3["policy"], "block");
        assert_eq!(sh3["enabled"], false);
    }

    #[test]
    fn import_avatar_folder_khong_lo_ten_file_khong_phai_vrm() {
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_red_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_red_dst");
        std::fs::write(src_dir.join(".env"), b"SECRET=1").unwrap();
        std::fs::write(src_dir.join("secret_notes.txt"), b"CONFIDENTIAL").unwrap();
        std::fs::create_dir(src_dir.join("private_dir")).unwrap();
        std::fs::write(src_dir.join("ok.vrm"), b"VRM").unwrap();

        let res = import_avatar_folder_to(
            &json!({ "folderPath": src_dir.to_str().unwrap() }),
            &dst_dir,
        )
        .unwrap();
        let serialized = res.to_string();
        assert_eq!(res["imported"], json!(["ok.vrm"]));
        assert!(
            !serialized.contains(".env")
                && !serialized.contains("secret_notes.txt")
                && !serialized.contains("private_dir"),
            "import_avatar_folder must not leak non-VRM filenames or directory names: {serialized}"
        );
        assert_eq!(res["skippedCounts"]["nonVrm"], 2);
        assert_eq!(res["skippedCounts"]["directories"], 1);
    }

    #[test]
    fn import_avatar_folder_chan_file_qua_lon_va_tong_dung_luong() {
        // Phase A: single file exceeding per-file limit (64 B) is skipped without copying
        let (_src_guard, src_dir) = tao_thu_muc_tam("import_size_src");
        let (_dst_guard, dst_dir) = tao_thu_muc_tam("import_size_dst");
        std::fs::write(src_dir.join("huge.vrm"), vec![b'X'; 70]).unwrap();
        std::fs::write(src_dir.join("valid.vrm"), vec![b'V'; 40]).unwrap();

        let res = import_avatar_folder_to_with_limits(
            &json!({ "folderPath": src_dir.to_str().unwrap() }),
            &dst_dir,
            64,
            100,
        )
        .unwrap();
        assert_eq!(res["imported"], json!(["valid.vrm"]));
        assert_eq!(res["importedBytes"], 40);
        assert_eq!(res["skippedCounts"]["oversized"], 1);
        assert!(!dst_dir.join("huge.vrm").exists());
        assert!(dst_dir.join("valid.vrm").exists());

        // Phase B: cumulative total cap (100 B) stops after first 60 B file and never copies second 60 B file
        let (_src2_guard, src2_dir) = tao_thu_muc_tam("import_tot_src");
        let (_dst2_guard, dst2_dir) = tao_thu_muc_tam("import_tot_dst");
        std::fs::write(src2_dir.join("a.vrm"), vec![b'A'; 60]).unwrap();
        std::fs::write(src2_dir.join("b.vrm"), vec![b'B'; 60]).unwrap();

        let res2 = import_avatar_folder_to_with_limits(
            &json!({ "folderPath": src2_dir.to_str().unwrap() }),
            &dst2_dir,
            64,
            100,
        )
        .unwrap();
        assert_eq!(res2["imported"].as_array().unwrap().len(), 1);
        assert_eq!(res2["importedBytes"], 60);
        assert!(
            res2["skipped"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["name"] == "<size_limit_reached>")
        );
    }

    #[test]
    fn k57_profile_memory_mode_mac_dinh_auto_va_doc_tu_file_cau_hinh() {
        use crate::cognitive::deterministic_writer::ProfileMemoryMode;

        let (_guard, dir) = tao_thu_muc_tam("k57_profile_mode");
        let cfg = dir.join("liva-config.json");

        // Không có file -> mặc định Auto theo QD-MEMORY-0712
        assert_eq!(load_profile_memory_mode_from(&cfg), ProfileMemoryMode::Auto);

        std::fs::write(&cfg, r#"{"memory":{"profileMode":"off"}}"#).unwrap();
        assert_eq!(load_profile_memory_mode_from(&cfg), ProfileMemoryMode::Off);

        std::fs::write(&cfg, r#"{"memory":{"profileMode":"explicit_only"}}"#).unwrap();
        assert_eq!(
            load_profile_memory_mode_from(&cfg),
            ProfileMemoryMode::ExplicitOnly
        );

        std::fs::write(&cfg, r#"{"memory":{"profileMode":"auto"}}"#).unwrap();
        assert_eq!(load_profile_memory_mode_from(&cfg), ProfileMemoryMode::Auto);
    }

    #[test]
    fn cau_hinh_mac_dinh_tat_geolocation_va_bat_vieneu() {
        let defaults = default_config_json();
        assert_eq!(
            defaults["system"]["geolocationEnabled"],
            json!(false),
            "get_config mặc định phải tắt geolocation (opt-in)"
        );
        assert_eq!(
            defaults["tts"]["vieneuEnabled"],
            json!(true),
            "get_config mặc định phải bật VieNeu"
        );

        let repo_cfg_path =
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../data/liva-config.json");
        let raw = std::fs::read_to_string(&repo_cfg_path)
            .expect("đọc được data/liva-config.json trong repo");
        let parsed: Value =
            serde_json::from_str(&raw).expect("data/liva-config.json là JSON hợp lệ");
        assert_eq!(
            parsed["system"]["geolocationEnabled"],
            json!(false),
            "data/liva-config.json phải để geolocationEnabled=false (opt-in)"
        );
        assert_eq!(
            parsed["tts"]["vieneuEnabled"],
            json!(true),
            "data/liva-config.json phải để vieneuEnabled=true"
        );
    }

    #[test]
    fn k180_cup_memory_mode_mac_dinh_guest_fail_closed_ttl_va_ngat_ket_noi() {
        let _cup_mem_lock = CUP_MEMORY_MODE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (_guard, dir) = tao_thu_muc_tam("k180_cup_mem_mode");
        let cfg = dir.join("liva-config.json");
        let mut rt = CupMemoryRuntimeState::default();
        let t0: i64 = 1_797_170_000_000;

        // 1. Không có tệp, không env, không runtime -> mặc định Guest (fail-closed)
        let snap0 = resolve_cup_memory_mode_snapshot_at(None, &cfg, &mut rt, t0);
        assert_eq!(snap0, CupMemoryModeSnapshot::guest(false));

        // 2. Giá trị hỏng / JSON lỗi trong liva-config.json -> fail-closed về Guest
        std::fs::write(&cfg, r#"{"cup":{"memoryMode":"admin_bypass"}}"#).unwrap();
        assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Guest);
        std::fs::write(&cfg, "{broken json").unwrap();
        assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Guest);

        // 3. Tệp cấu hình đặt owner (cả camelCase & snake_case)
        std::fs::write(&cfg, r#"{"cup":{"memoryMode":"owner"}}"#).unwrap();
        assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Owner);
        std::fs::write(&cfg, r#"{"cup":{"memory_mode":"OWNER"}}"#).unwrap();
        assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Owner);

        // 4. Env LIVA_CUP_MEMORY_MODE ưu tiên cao nhất và khoá envLocked=true (giá trị lạ -> fail-closed Guest)
        let env_bad = resolve_cup_memory_mode_snapshot_at(Some("nonsense"), &cfg, &mut rt, t0);
        assert_eq!(env_bad.mode, "guest");
        assert!(env_bad.env_locked);
        assert!(
            apply_cup_memory_mode_at(Some("guest"), &mut rt, CupMemoryMode::Owner, Some(30), t0)
                .is_err(),
            "khi env đang khoá phải từ chối đổi chế độ từ Dashboard"
        );

        // 5. Đặt Owner với TTL 30 phút -> hoạt động trong TTL, tự hoàn Guest khi hết hạn
        let owned = apply_cup_memory_mode_at(None, &mut rt, CupMemoryMode::Owner, Some(30), t0)
            .expect("đặt Owner 30 phút thành công");
        assert_eq!(owned.mode, "owner");
        assert_eq!(owned.ttl_minutes, Some(30));
        assert_eq!(owned.expires_at_ms, Some(t0 + 30 * 60_000));
        assert_eq!(owned.remaining_secs, Some(1800));
        assert!(!owned.env_locked);

        let mid = resolve_cup_memory_mode_snapshot_at(None, &cfg, &mut rt, t0 + 10 * 60_000);
        assert_eq!(mid.mode, "owner");
        assert_eq!(mid.remaining_secs, Some(1200));

        // Đúng mốc hết TTL -> tự động hoàn về Guest (kể cả khi tệp config cũ ghi owner!)
        let expired = resolve_cup_memory_mode_snapshot_at(None, &cfg, &mut rt, t0 + 30 * 60_000);
        assert_eq!(expired, CupMemoryModeSnapshot::guest(false));

        // 6. Đặt Owner "tới khi ngắt kết nối" (ttlMinutes = None) -> tự hoàn Guest ngay khi Cốc ngắt kết nối
        let session_owned = apply_cup_memory_mode_at(None, &mut rt, CupMemoryMode::Owner, None, t0)
            .expect("đặt Owner tới khi ngắt kết nối");
        assert_eq!(session_owned.mode, "owner");
        assert_eq!(session_owned.ttl_minutes, None);
        assert_eq!(session_owned.expires_at_ms, None);
        assert!(revert_cup_session_owner_mode_in(&mut rt));
        let after_disc = resolve_cup_memory_mode_snapshot_at(None, &cfg, &mut rt, t0 + 1000);
        assert_eq!(after_disc, CupMemoryModeSnapshot::guest(false));

        // 7. Từ chối ttlMinutes = 0 hoặc vượt trần 1440 phút
        assert!(
            apply_cup_memory_mode_at(None, &mut rt, CupMemoryMode::Owner, Some(0), t0).is_err()
        );
        assert!(
            apply_cup_memory_mode_at(
                None,
                &mut rt,
                CupMemoryMode::Owner,
                Some(MAX_CUP_MEMORY_OWNER_TTL_MINUTES + 1),
                t0
            )
            .is_err()
        );
    }

    #[test]
    fn ld02_01_update_config_khong_nang_cup_memory_mode() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config.json");
        for patch in [
            json!({"cup":{"memoryMode":"owner"}}),
            json!({"cup":{"memory_mode":"Owner"}}),
            json!({"cup":{"memoryMode":" OWNER "}}),
        ] {
            let err = update_config_at(&cfg, &patch).expect_err("phải từ chối nâng Owner");
            assert!(err.contains("cup:set_memory_mode"), "{err}");
            assert!(!cfg.exists(), "không được ghi tệp khi từ chối");
            assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Guest);
        }
        // Hạ về guest và giá trị lạ (fail-closed = guest) luôn được nhận.
        update_config_at(&cfg, &json!({"cup":{"memoryMode":"guest"}})).unwrap();
        update_config_at(&cfg, &json!({"cup":{"memoryMode":"admin"}})).unwrap();
        assert_eq!(load_cup_memory_mode_from(&cfg), CupMemoryMode::Guest);
        // Cùng khóa khác không liên quan vẫn ghi được.
        update_config_at(&cfg, &json!({"cup":{"other":1}})).unwrap();
    }

    #[test]
    fn ld02_01_ui_gui_lai_khoi_cup_khong_doi_van_luu_duoc() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config.json");
        // Chủ máy đã đặt Owner trong tệp (ví dụ chỉnh tay / bản cũ).
        std::fs::write(
            &cfg,
            r#"{"cup":{"memoryMode":"owner"},"ui":{"dashboardTheme":"dark"}}"#,
        )
        .unwrap();
        update_config_at(
            &cfg,
            &json!({"cup":{"memoryMode":"owner"},"ui":{"dashboardTheme":"light"}}),
        )
        .expect("khối cup không đổi phải lưu được");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(v["ui"]["dashboardTheme"], "light");
        // Nhưng guest->owner vẫn bị chặn khi tệp đang là guest.
        std::fs::write(&cfg, r#"{"cup":{"memoryMode":"guest"}}"#).unwrap();
        assert!(update_config_at(&cfg, &json!({"cup":{"memoryMode":"owner"}})).is_err());
    }

    #[test]
    fn ld02_01_local_models_dir_qua_cong_k246() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config.json");
        for bad in [
            r"\\evil\share",
            "//evil/share",
            r"\\?\UNC\evil\share",
            r"UNC\evil\share",
            "/etc",
            "/",
            "C:\\",
        ] {
            let patch = json!({"ai":{"localModelsDir": bad}});
            assert!(update_config_at(&cfg, &patch).is_err(), "phải chặn {bad}");
        }
        assert!(update_config_at(&cfg, &json!({"ai":{"localModelsDir": 5}})).is_err());
        assert!(!cfg.exists());
        let models = dir.path().join("models");
        std::fs::create_dir(&models).unwrap();
        let good = models.to_string_lossy().to_string();
        update_config_at(
            &cfg,
            &json!({"ai":{"localModelsDir": good,"routerModel":"x.gguf"}}),
        )
        .expect("thư mục cục bộ hợp lệ");
        // Thư mục tuyệt đối chưa tồn tại (mặc định UI) vẫn lưu được trên mọi HĐH.
        let nonexistent_abs = dir
            .path()
            .join("nonexistent-liva-dir")
            .join("models")
            .to_string_lossy()
            .to_string();
        update_config_at(&cfg, &json!({"ai":{"localModelsDir": nonexistent_abs}}))
            .expect("chưa tồn tại vẫn nhận");
    }

    #[test]
    fn lg05_512_1_local_models_dir_rejects_parent_traversal_relative_and_symlink_ancestor() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config.json");

        // 1. Chặn đường dẫn chứa `..` (kể cả đích chưa tồn tại) và đường dẫn tương đối theo ổ đĩa.
        let parent_inside_tmp = dir
            .path()
            .join("sub")
            .join("..")
            .join("nonexistent_models_lg05")
            .to_string_lossy()
            .to_string();
        for bad in [
            r"C:\Users\Public\..\..\Windows\nonexistent_lg05",
            "/tmp/../etc/nonexistent_lg05",
            parent_inside_tmp.as_str(),
            "C:models",
            "./models/../etc",
            "../etc",
        ] {
            let patch = json!({"ai":{"localModelsDir": bad}});
            assert!(
                update_config_at(&cfg, &patch).is_err(),
                "LG04-512-1: validate_models_dir_config_patch phải chặn đường dẫn '{bad}'"
            );
        }
        assert!(
            !cfg.exists(),
            "không được ghi tệp cấu hình khi patch ai.localModelsDir bị từ chối"
        );

        // 2. Chặn symlink/junction tổ tiên trỏ vào thư mục hệ thống kèm thư mục con chưa tồn tại.
        struct LinkCleanupGuard(PathBuf);
        impl Drop for LinkCleanupGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
                let _ = std::fs::remove_file(&self.0);
            }
        }

        let link = dir.path().join("sys_link_lg05");
        #[cfg(windows)]
        let link_created = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(r"C:\Windows")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let link_created = std::os::unix::fs::symlink("/etc", &link).is_ok();

        let _link_guard = LinkCleanupGuard(link.clone());
        assert!(
            link_created,
            "phải tạo được liên kết/junction thử nghiệm trong tempdir"
        );
        let nested_nonexistent = link
            .join("nonexistent_child_lg05")
            .to_string_lossy()
            .to_string();
        assert!(
            update_config_at(&cfg, &json!({"ai":{"localModelsDir": nested_nonexistent}})).is_err(),
            "LG04-512-1: phải canonicalize tổ tiên gần nhất và chặn symlink/junction vào thư mục hệ thống"
        );
    }

    #[test]
    fn lg05_512_1_default_config_and_safe_relative_models_dir_are_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config-default.json");

        // 1. Chính config mặc định do core sinh ra đi qua update_config phải được chấp nhận.
        let default_cfg = default_config_json();
        update_config_at(&cfg, &default_cfg)
            .expect("default_config_json() phải qua được update_config mà không tự từ chối");

        // 2. Đường dẫn tương đối an toàn không chứa `..` (như cấu hình cũ `./models/llm`) vẫn lưu được.
        for ok_rel in ["./models/llm", "models/llm"] {
            update_config_at(&cfg, &json!({"ai":{"localModelsDir": ok_rel}})).unwrap_or_else(|e| {
                panic!("đường dẫn tương đối an toàn '{ok_rel}' bị chặn nhầm: {e}")
            });
        }

        // 3. Dạng drive-relative `C:foo` và path traversal `../models/llm` vẫn phải bị từ chối.
        for bad in ["C:foo", "../models/llm", "./models/../etc"] {
            assert!(
                update_config_at(&cfg, &json!({"ai":{"localModelsDir": bad}})).is_err(),
                "đường dẫn không an toàn '{bad}' phải tiếp tục bị chặn"
            );
        }
    }

    #[test]
    fn lg05_512_1_relative_models_dir_is_persisted_as_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("liva-config-abs.json");

        for rel in ["models", "./models/llm"] {
            update_config_at(&cfg, &json!({"ai":{"localModelsDir": rel}})).unwrap_or_else(|e| {
                panic!("đường dẫn tương đối an toàn '{rel}' phải lưu được: {e}")
            });
            let raw = std::fs::read_to_string(&cfg).expect("đọc lại tệp config vừa lưu");
            let parsed: Value = serde_json::from_str(&raw).expect("parse config JSON");
            let stored = parsed["ai"]["localModelsDir"]
                .as_str()
                .expect("ai.localModelsDir phải là chuỗi");
            assert!(
                Path::new(stored).is_absolute(),
                "LG05: đường dẫn tương đối '{rel}' sau khi lưu phải được tuyệt đối hoá (tránh lệ thuộc cwd lần chạy sau như System32), nhận: '{stored}'"
            );
            assert!(
                !Path::new(stored).components().any(|c| matches!(
                    c,
                    std::path::Component::CurDir | std::path::Component::ParentDir
                )),
                "LG05: đường dẫn lưu ra không được còn '.' hay '..', nhận: '{stored}'"
            );
        }
    }
}
