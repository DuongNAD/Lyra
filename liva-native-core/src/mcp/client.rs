//! MCP **client** stdio — chiều LIVA gọi RA ngoài (rung G0).
//!
//! Trước file này LIVA chỉ là MCP *server* (`mcp/server.rs`, 4 tool nội bộ).
//! Chiều còn lại là một `ProcessWrapper` spawn + write-line + read-line, không
//! handshake, không tương quan id, không đọc `mcp_config.json`, và **không nơi
//! nào tham chiếu** — code mồ côi. Xem
//! `docs/99-luu-tru/bao-cao-lich-su/04-de-xuat-tich-hop-openspace.md` §3 (G0).
//!
//! Vì sao đáng làm trước mọi thứ khác: nó mở khoá *mọi* MCP server, không
//! riêng một cái nào. `mcp_config.example.json` liệt kê postgres/redis/github
//! từ lâu nhưng chưa có bộ đọc phía Rust, nên tới giờ vẫn là trang trí.
//!
//! ## Ba chỗ dễ mất một buổi debug, đã xử lý tường minh ở đây
//!
//! 1. **Drain stderr là bắt buộc.** Server con ghi đầy pipe stderr rồi *treo*,
//!    và treo kiểu đó trông y hệt "model đang suy nghĩ". Xem
//!    [`spawn_stderr_drain`].
//! 2. **Vòng đọc stdout không được chết vì một dòng rác.** Nó chết thì MỌI
//!    request đang chờ treo tới hết timeout — cũng lại biểu hiện ra như "server
//!    im lặng". Xem [`spawn_reader`].
//! 3. **`id` trên dây không phải luôn là chuỗi.** Xem [`wire_id`].

use crate::mcp::protocol::{
    CallToolRequest, CallToolResult, JsonRpcError, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, Tool, ToolList,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

/// Bản giao thức MCP mà client này khai báo lúc handshake.
///
/// Chọn `2024-11-05` (bản đầu) một cách CÓ Ý, không phải vì lạc hậu: nó là bản
/// duy nhất mọi server MCP ngoài kia đều nhận, kể cả các server `npx` trong
/// `mcp_config.example.json`. Server trả bản của nó trong `initialize`; ta ghi
/// log chứ không ép, vì client này chỉ dùng `tools/*` — phần không đổi qua các
/// bản.
pub const CLIENT_PROTOCOL_VERSION: &str = "2024-11-05";

/// Tên client gửi cho server trong `initialize.clientInfo`.
pub const CLIENT_NAME: &str = "liva-native-core";

pub(crate) const DEFAULT_TIMEOUT_MS: u64 = 30_000;

/// Chặn trên số trang `tools/list`. Server hỏng có thể trả cursor vòng tròn;
/// khi chạm chặn này ta CẮT và ghi log rõ, không im lặng coi như đã đủ.
pub(crate) const MAX_TOOL_PAGES: usize = 50;

/// Chặn trên TỔNG số tool nhận từ một server. `MAX_TOOL_PAGES` chỉ giới hạn số
/// trang; server thù địch trả mỗi trang hàng nghìn tool vẫn làm phình prompt và
/// bộ nhớ. Chạm trần thì CẮT và ghi log rõ, giống khi chạm `MAX_TOOL_PAGES`.
pub(crate) const MAX_TOTAL_TOOLS: usize = 2_000;

/// Đích registry/index gói (sau tiền tố bắt buộc `https://`, so khớp không phân
/// biệt hoa thường, bỏ dấu `/` cuối) mà cờ `--registry`/`--index-url` và biến
/// môi trường tương ứng được phép trỏ tới. Lõi LIVA không tự kết nối mạng tới
/// các tên miền này; đây chỉ là allowlist xác thực tham số runner do người dùng
/// cấu hình (ghim phiên bản chỉ có nghĩa khi nguồn gói là chính thức).
const ALLOWED_PACKAGE_REGISTRY_TARGETS: &[&str] = &[
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "pypi.org/simple",
    "pypi.org",
];

/// Biến môi trường (cfg.env) đổi registry/index của runner; giá trị cũng phải
/// thuộc [`ALLOWED_PACKAGE_REGISTRY_TARGETS`].
const REGISTRY_ENV_KEYS: &[&str] = &[
    "NPM_CONFIG_REGISTRY",
    "YARN_NPM_REGISTRY_SERVER",
    "BUN_CONFIG_REGISTRY",
    "UV_INDEX_URL",
    "UV_DEFAULT_INDEX",
    "UV_INDEX",
    "UV_EXTRA_INDEX_URL",
    "UV_FIND_LINKS",
    "PIP_INDEX_URL",
    "PIP_EXTRA_INDEX_URL",
    "PIP_FIND_LINKS",
];

/// Cắt log dòng dài để một server nói nhiều không làm ngập log.
const LOG_LINE_CAP: usize = 300;

/// Số dòng stderr cuối giữ lại cho mỗi server, để in kèm khi nó chết.
/// Xem [`spawn_stderr_drain`] về việc vì sao chỉ `debug!` là không đủ.
const STDERR_KEEP: usize = 20;

/// Trần độ dài MỘT dòng stdout (một khung JSON-RPC). Server hỏng/thù địch ghi
/// vô hạn byte mà không xuống dòng sẽ làm `lines()` cấp phát String không giới
/// hạn tới OOM; vượt trần này ta coi server là hỏng (như EOF).
pub(crate) const MAX_STDOUT_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Trần một dòng stderr. Dòng stderr chỉ để chẩn đoán nên vượt trần thì bỏ
/// phần còn lại của dòng và đọc tiếp (không giết server vì log dài).
pub(crate) const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;

/// Hạn ghi một khung vào stdin của server. Server ngừng đọc thì pipe đầy
/// (4-64 KiB) và `write_all` treo vĩnh viễn trong lúc giữ khoá stdin. Ngắn hơn
/// timeout request mặc định ([`DEFAULT_TIMEOUT_MS`]) để lỗi ghi lộ ra trước.
pub(crate) const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// Thời gian chờ mỗi request, `LIVA_MCP_TIMEOUT_MS` ghi đè.
///
/// Giá trị lạ rơi về mặc định kèm `warn` — cùng triết lý với [`crate::env_flag`]:
/// một biến gõ sai không đáng làm hỏng tiến trình, nhưng cũng không được âm
/// thầm đổi hành vi.
pub(crate) fn request_timeout() -> Duration {
    const KEY: &str = "LIVA_MCP_TIMEOUT_MS";
    match std::env::var(KEY) {
        Ok(raw) => match raw.trim().parse::<u64>() {
            Ok(ms) if ms > 0 => Duration::from_millis(ms),
            _ => {
                warn!("{KEY}=\"{raw}\" không phải số ms dương; dùng {DEFAULT_TIMEOUT_MS}");
                Duration::from_millis(DEFAULT_TIMEOUT_MS)
            }
        },
        Err(_) => Duration::from_millis(DEFAULT_TIMEOUT_MS),
    }
}

// ── Cấu hình: mcp_config.json ───────────────────────────────────────────────

/// Một server MCP trong `mcp_config.json`.
///
/// Khuôn theo `mcp_config.example.json`: `mcpServers.{tên}.{command,args,env}`.
/// Trường lạ bị bỏ qua (mặc định của serde) — cần thế, vì file mẫu có `_comment`
/// nằm ngay trong khối server.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct McpServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Biến môi trường thêm cho tiến trình con. **Có thể chứa token** (file mẫu
    /// đặt `GITHUB_PERSONAL_ACCESS_TOKEN` ở đây), nên [`McpClientRegistry::list_servers`]
    /// chỉ trả về TÊN biến, không bao giờ trả giá trị.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Giữ khai báo trong file nhưng không dùng. Tiện hơn xoá rồi gõ lại.
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Default, Deserialize)]
struct McpConfigFile {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: BTreeMap<String, McpServerConfig>,
}

/// Đường dẫn `mcp_config.json`: `LIVA_MCP_CONFIG` nếu có, ngược lại
/// `mcp_config.json` cạnh chỗ chạy.
pub fn default_config_path() -> PathBuf {
    match std::env::var("LIVA_MCP_CONFIG") {
        Ok(p) if !p.trim().is_empty() => PathBuf::from(p.trim()),
        _ => PathBuf::from("mcp_config.json"),
    }
}

/// Phân tích nội dung `mcp_config.json`, đã lọc các mục không dùng được.
///
/// Bỏ hai loại mục:
/// - tên bắt đầu bằng `_` — quy ước "chú thích/chỗ giữ chỗ". File mẫu có
///   `_clerk_VERIFY_PACKAGE` với tên package là placeholder; spawn nó chắc chắn
///   lỗi, nên nó không được xuất hiện như một server thật.
/// - `disabled: true`.
///
/// Tách khỏi I/O để test được mà không cần chạm đĩa.
pub fn parse_config(text: &str) -> Result<BTreeMap<String, McpServerConfig>, String> {
    // Notepad/PowerShell `Out-File` hay để lại BOM UTF-8; serde_json coi đó là
    // ký tự lạ ở vị trí 0 và báo lỗi khó hiểu.
    let clean = text.strip_prefix('\u{feff}').unwrap_or(text);
    let parsed: McpConfigFile =
        serde_json::from_str(clean).map_err(|e| format!("JSON không hợp lệ: {e}"))?;
    Ok(parsed
        .mcp_servers
        .into_iter()
        .filter(|(name, cfg)| !name.starts_with('_') && !cfg.disabled)
        .collect())
}

/// Đọc + phân tích `mcp_config.json`.
pub fn load_config(path: &Path) -> Result<BTreeMap<String, McpServerConfig>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "chưa có file cấu hình {} — sao chép mcp_config.example.json rồi sửa, \
                 hoặc trỏ LIVA_MCP_CONFIG tới file khác",
                path.display()
            )
        } else {
            format!("không đọc được {}: {e}", path.display())
        }
    })?;
    parse_config(&text).map_err(|e| format!("{}: {e}", path.display()))
}

// ── Client cho MỘT server ───────────────────────────────────────────────────

pub(crate) type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<JsonRpcResponse>>>>;

/// Kết quả handshake, giữ lại để `mcp_client:list_servers` chứng minh được là
/// handshake ĐÃ chạy thật chứ không chỉ spawn xong tiến trình.
#[derive(Debug, Clone)]
pub struct HandshakeInfo {
    pub protocol_version: String,
    pub server_info: Value,
}

/// Một MCP server ngoài, nói JSON-RPC 2.0 qua stdio.
///
/// Vòng đời: [`connect`](Self::connect) spawn tiến trình con, dựng hai task
/// (drain stderr + đọc stdout), rồi handshake. `Drop` abort hai task và kill
/// tiến trình con.
pub struct McpStdioClient {
    name: String,
    /// Cấu hình đã dùng để spawn — registry so với cấu hình hiện tại để biết
    /// client cache còn đúng hay không.
    config: McpServerConfig,
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Pending,
    next_id: AtomicU64,
    timeout: Duration,
    closed: Arc<AtomicBool>,
    handshake: OnceLock<HandshakeInfo>,
    reader_task: JoinHandle<()>,
    stderr_task: JoinHandle<()>,
}

/// Danh sách biến môi trường tối thiểu được phép chuyển tiếp sang tiến trình
/// MCP con trên Unix (macOS / Linux) sau khi gọi `Command::env_clear()` (K141).
///
/// Tuyệt đối không chuyển tiếp bí mật của tiến trình cha (`LIVA_ENCRYPTION_KEY`,
/// `TELEGRAM_BOT_TOKEN`, khoá API, v.v.). Mọi biến riêng cho từng server phải
/// khai báo tường minh trong mục `env` của `mcp_config.json`.
pub const UNIX_CHILD_ENV_ALLOWLIST: &[&str] = &[
    // Tìm file thực thi (`node`, `npx`, `python3`, `docker`, lệnh hệ thống).
    "PATH",
    // Thư mục nhà người dùng cho cache `~/.npm`, `os.homedir()` và cấu hình CLI.
    "HOME",
    // Thư mục tạm chuẩn macOS/POSIX để `node`/`npx` giải nén gói tạm.
    "TMPDIR",
    // Locale mặc định giữ mã hoá UTF-8 cho luồng JSON-RPC qua stdio.
    "LANG",
    // Ghi đè locale tổng (nếu người dùng cấu hình) để tránh lỗi UTF-8 trong Node/Python.
    "LC_ALL",
    // Phân loại ký tự UTF-8 (macOS thường chỉ đặt `LC_CTYPE=UTF-8` thay vì `LANG`).
    "LC_CTYPE",
    // Tên tài khoản POSIX mà một số công cụ CLI/Node dùng để tạo đường dẫn cache.
    "USER",
    // Thư mục cache XDG trên Linux (nơi `npm`/`uv`/`pip` lưu cache ngoài `$HOME/.cache`).
    "XDG_CACHE_HOME",
];

/// Danh sách biến môi trường tối thiểu được phép chuyển tiếp sang tiến trình
/// MCP con trên Windows sau khi gọi `Command::env_clear()` (K141).
///
/// Thiếu các biến hệ thống như `SystemRoot` hoặc `ComSpec` sẽ khiến WinSock của
/// Node.js hoặc wrapper `npx.cmd` thất bại; ngược lại mọi bí mật của tiến trình
/// cha (`LIVA_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN`, khoá API...) đều bị chặn.
pub const WINDOWS_CHILD_ENV_ALLOWLIST: &[&str] = &[
    // Thư mục hệ thống Windows (`C:\Windows`), bắt buộc cho WinSock/TCP, DLL lõi và `cmd.exe`.
    "SystemRoot",
    // Bí danh của `SystemRoot`, nhiều script `.cmd`/`.bat` (gồm wrapper npm) đọc `%WINDIR%`.
    "WINDIR",
    // Ổ đĩa hệ thống (`C:`), được nhiều script và thư viện Windows dùng để suy ra đường dẫn gốc.
    "SystemDrive",
    // Đường dẫn `cmd.exe`, bắt buộc để chạy wrapper `.cmd`/`.bat` như `npx.cmd`.
    "ComSpec",
    // Danh sách thư mục tìm binary (`node.exe`, `npx.cmd`, `docker.exe`) và DLL.
    "PATH",
    // Phần mở rộng thực thi (`.COM;.EXE;.BAT;.CMD;...`) cho `cmd.exe` và `npx.cmd`.
    "PATHEXT",
    // Thư mục tạm Win32 cho `node`/`npm`/`npx` khi tải và giải nén gói tạm.
    "TEMP",
    // Biến thư mục tạm dự phòng mà một số công cụ/gói Node ưu tiên đọc cùng `TEMP`.
    "TMP",
    // Thư mục hồ sơ người dùng (`os.homedir()` của Node.js và đường dẫn cấu hình CLI).
    "USERPROFILE",
    // Ổ thư mục nhà (dự phòng cho `USERPROFILE` trong một số thư viện Windows cũ).
    "HOMEDRIVE",
    // Đường dẫn thư mục nhà đi kèm `HOMEDRIVE`.
    "HOMEPATH",
    // `%USERPROFILE%\AppData\Roaming`, nơi `npm` lưu gói global (`%APPDATA%\npm`) và cấu hình.
    "APPDATA",
    // `%USERPROFILE%\AppData\Local`, nơi `npm`/`npx` lưu cache (`%LOCALAPPDATA%\npm-cache`).
    "LOCALAPPDATA",
    // `C:\Program Files`, nơi cài đặt `nodejs` và công cụ 64-bit.
    "ProgramFiles",
    // `C:\Program Files (x86)`, dùng khi script/runtime tra cứu công cụ 32-bit.
    "ProgramFiles(x86)",
    // `C:\Program Files\Common Files`, thư mục thư viện dùng chung của hệ thống.
    "CommonProgramFiles",
    // `C:\ProgramData`, cấu hình dùng chung mức máy (ví dụ Docker/công cụ hệ thống).
    "ProgramData",
    // Định danh HĐH (`Windows_NT`), nhiều script `.cmd` kiểm tra `%OS%`.
    "OS",
    // Số lõi CPU để `libuv`/Node.js cấu hình kích thước threadpool.
    "NUMBER_OF_PROCESSORS",
];

/// Danh sách cho phép đang áp dụng theo nền tảng biên dịch hiện tại.
pub fn active_child_env_allowlist() -> &'static [&'static str] {
    #[cfg(windows)]
    {
        WINDOWS_CHILD_ENV_ALLOWLIST
    }
    #[cfg(not(windows))]
    {
        UNIX_CHILD_ENV_ALLOWLIST
    }
}

/// Lọc môi trường của tiến trình cha theo `allowlist` rồi phủ `server_env` lên trên.
///
/// - Trên Windows (`case_insensitive = true`), so khớp tên biến không phân biệt
///   hoa/thường để giữ đúng quy ước Win32 (`Path` vs `PATH`) và tránh trùng khoá
///   khi `server_env` ghi đè một biến trong danh sách cho phép.
/// - Tên biến không phải UTF-8 hợp lệ bị bỏ qua theo nguyên tắc fail-closed; giá trị
///   giữ nguyên `OsString` để không hỏng đường dẫn hệ thống.
fn collect_child_env<I>(
    allowlist: &[&str],
    parent_env: I,
    server_env: &BTreeMap<String, String>,
    case_insensitive: bool,
) -> Vec<(OsString, OsString)>
where
    I: IntoIterator<Item = (OsString, OsString)>,
{
    let keys_match = |a: &str, b: &str| -> bool {
        if case_insensitive {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };

    let mut out: Vec<(OsString, OsString)> = Vec::new();
    for (raw_key, raw_val) in parent_env {
        let Some(key_str) = raw_key.to_str() else {
            continue;
        };
        let is_allowed = allowlist.iter().any(|allowed| keys_match(key_str, allowed));
        if !is_allowed {
            continue;
        }
        let overridden_by_server = server_env.keys().any(|k| keys_match(key_str, k));
        if !overridden_by_server {
            out.push((raw_key, raw_val));
        }
    }

    for (k, v) in server_env {
        out.push((OsString::from(k), OsString::from(v)));
    }
    out
}

/// Dựng `tokio::process::Command` cho tiến trình MCP con với môi trường sạch:
/// gọi `env_clear()`, chỉ nạp lại các biến trong [`active_child_env_allowlist`]
/// đang có ở tiến trình cha, rồi cộng thêm `cfg.env` của riêng server đó.
fn build_mcp_command(program: &str, cfg: &McpServerConfig) -> Command {
    let child_env = collect_child_env(
        active_child_env_allowlist(),
        std::env::vars_os(),
        &cfg.env,
        cfg!(windows),
    );
    let mut cmd = Command::new(program);
    cmd.args(&cfg.args)
        .env_clear()
        .envs(child_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Lưới an toàn thứ hai sau `impl Drop`: nếu tiến trình LIVA đi
        // xuống bất thường, tokio vẫn kill con.
        .kill_on_drop(true);
    // Không để cửa sổ console đen nháy lên mỗi lần spawn `npx` trong app
    // desktop.
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cmd
}

/// Biến môi trường cho phép tạm bỏ qua kiểm tra ghim phiên bản/digest MCP (chỉ dùng
/// khi phát triển cục bộ). Mặc định `false` (fail-closed — K153 / K143-1).
pub const ALLOW_UNPINNED_ENV: &str = "LIVA_MCP_ALLOW_UNPINNED";

fn allow_unpinned_from_env() -> bool {
    crate::env_flag(ALLOW_UNPINNED_ENV, false)
}

/// Chuẩn hoá tên lệnh chạy về tên gốc chữ thường không phần mở rộng thực thi
/// (hỗ trợ cả đường dẫn POSIX `/` lẫn Windows `\`, ví dụ `C:\...\NPX.CMD` -> `"npx"`).
fn normalize_command_basename(command: &str) -> String {
    let trimmed = command.trim().trim_matches('"').trim_matches('\'');
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stripped) = base.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    base
}

fn is_exact_semver(ver: &str) -> bool {
    if ver.is_empty()
        || ver.starts_with(['^', '~', '>', '<', '=', 'v', 'V', '*', '.'])
        || ver.chars().any(char::is_whitespace)
    {
        return false;
    }
    // Tách phần prerelease nếu có (`1.2.3-rc.1`), bỏ qua mọi biểu thức phạm vi (`||`, ` - `).
    let (core, pre_opt) = match ver.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (ver, None),
    };
    // Không cho phép metadata build hay toán tử phạm vi (`+`, `*`, `x`, `X`).
    if core.contains('+') || ver.contains(['^', '~', '>', '<', '=', '*', '|']) {
        return false;
    }
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    if !parts
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if let Some(pre) = pre_opt {
        if pre.is_empty() {
            return false;
        }
        // Mỗi định danh prerelease cách nhau bằng `.`, chỉ gồm ASCII alnum hoặc `-`.
        if !pre.split('.').all(|seg| {
            !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            return false;
        }
    }
    true
}

fn is_valid_npm_segment(seg: &str) -> bool {
    !seg.is_empty()
        && !seg.starts_with('.')
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains(':')
        && !seg.contains("..")
        && !seg.chars().any(char::is_whitespace)
}

fn validate_npm_package_spec(spec: &str) -> Result<(), String> {
    let s = spec.trim();
    if s.is_empty() {
        return Err("tên gói trống".to_string());
    }
    let lower = s.to_ascii_lowercase();
    const FORBIDDEN_PREFIXES: &[&str] = &[
        "http://",
        "https://",
        "git+",
        "git://",
        "github:",
        "gitlab:",
        "bitbucket:",
        "file:",
        "npm:",
        "jsr:",
        "link:",
        "workspace:",
    ];
    if FORBIDDEN_PREFIXES.iter().any(|p| lower.starts_with(p))
        || lower.contains("://")
        || lower.ends_with(".tgz")
        || lower.ends_with(".tar.gz")
    {
        return Err(format!(
            "gói '{s}' dùng URL/VCS/tarball không ghim phiên bản semver tĩnh"
        ));
    }

    let version = if let Some(rest) = s.strip_prefix('@') {
        let Some(slash) = rest.find('/') else {
            return Err(format!("tên gói có scope '{s}' không hợp lệ"));
        };
        let scope = &rest[..slash];
        let after_slash = &rest[slash + 1..];
        let Some(at_pos) = after_slash.rfind('@') else {
            return Err(format!(
                "gói '{s}' chưa ghim phiên bản chính xác (cần dạng @scope/pkg@<major>.<minor>.<patch>)"
            ));
        };
        let pkg = &after_slash[..at_pos];
        if !is_valid_npm_segment(scope) || !is_valid_npm_segment(pkg) {
            return Err(format!(
                "tên gói có scope '{s}' không hợp lệ (cấm đường dẫn/nhiều dấu '/' hoặc '..')"
            ));
        }
        &after_slash[at_pos + 1..]
    } else {
        let Some(at_pos) = s.rfind('@') else {
            return Err(format!(
                "gói '{s}' chưa ghim phiên bản chính xác (cần dạng pkg@<major>.<minor>.<patch>)"
            ));
        };
        let pkg = &s[..at_pos];
        if !is_valid_npm_segment(pkg) {
            return Err(format!(
                "tên gói '{s}' không hợp lệ (cấm GitHub shorthand 'org/repo', đường dẫn cục bộ hoặc '..')"
            ));
        }
        &s[at_pos + 1..]
    };

    if !is_exact_semver(version) {
        return Err(format!(
            "gói '{s}' có phiên bản '{version}' không phải semver tĩnh chính xác (<major>.<minor>.<patch>; cấm @latest/@next/^/~)"
        ));
    }
    Ok(())
}

/// Chỉ cho registry/index HTTPS nằm trong [`ALLOWED_PACKAGE_REGISTRY_TARGETS`].
fn check_registry_url(url: &str) -> Result<(), String> {
    let norm = url.trim().trim_end_matches('/').to_ascii_lowercase();
    if let Some(target) = norm.strip_prefix("https://")
        && ALLOWED_PACKAGE_REGISTRY_TARGETS.contains(&target)
    {
        Ok(())
    } else {
        Err(format!(
            "registry/index '{url}' không nằm trong danh sách HTTPS cho phép ({}); ghim phiên bản chỉ an toàn khi nguồn gói là chính thức",
            ALLOWED_PACKAGE_REGISTRY_TARGETS.join(", ")
        ))
    }
}

/// Nếu `arg` là cờ chọn registry/index (`--registry X`, `--registry=X`, `-i<url>`, `-f<url>`, ...)
/// thì kiểm giá trị và trả số token đã dùng;
/// không phải cờ registry thì `Ok(None)`.
/// Cờ `--find-links`/`-f` luôn bị từ chối (không có URL nào trong allowlist).
fn consume_registry_flag(
    arg: &str,
    next: Option<&str>,
    flags: &[&str],
) -> Result<Option<usize>, String> {
    for flag in flags {
        if arg == *flag {
            let Some(val) = next else {
                return Err(format!("cờ '{arg}' thiếu giá trị registry"));
            };
            check_registry_url(val)?;
            return Ok(Some(2));
        }
        if let Some(val) = arg
            .strip_prefix(*flag)
            .and_then(|rest| rest.strip_prefix('='))
        {
            check_registry_url(val)?;
            return Ok(Some(1));
        }
    }
    // LD04-09: uv/pip nhận cờ ngắn dính liền giá trị (`-ihttps://...`, `-fhttps://...`).
    for short in ["-i", "-f"] {
        if flags.contains(&short)
            && let Some(rest) = arg.strip_prefix(short).filter(|s| !s.is_empty())
        {
            let val = rest.strip_prefix('=').unwrap_or(rest);
            check_registry_url(val)?;
            return Ok(Some(1));
        }
    }
    Ok(None)
}

const PY_REGISTRY_FLAGS: &[&str] = &[
    "--index-url",
    "--extra-index-url",
    "--default-index",
    "--index",
    "-i",
    "--find-links",
    "-f",
];

fn validate_registry_env(env: &BTreeMap<String, String>) -> Result<(), String> {
    for (key, val) in env {
        let lower = key.to_ascii_lowercase();
        let is_known = REGISTRY_ENV_KEYS
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key.as_str()));
        let is_npm_scoped_registry = lower.starts_with("npm_config_") && lower.contains("registry");
        if is_known || is_npm_scoped_registry {
            check_registry_url(val).map_err(|e| format!("biến môi trường {key}: {e}"))?;
        }
    }
    Ok(())
}

/// Biến môi trường (cfg.env) khiến runner đọc cấu hình khác hoặc tự thêm gói/lệnh, vô hiệu
/// việc kiểm tham số. So khớp không phân biệt hoa thường (npm hạ chữ thường tên khoá).
const RUNNER_CONFIG_ENV_KEYS: &[&str] = &[
    "npm_config_userconfig",
    "npm_config_globalconfig",
    "npm_config_package",
    "npm_config_call",
    "UV_CONFIG_FILE",
];

fn validate_config_env(env: &BTreeMap<String, String>) -> Result<(), String> {
    match env.keys().find(|key| {
        RUNNER_CONFIG_ENV_KEYS
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key.as_str()))
    }) {
        Some(key) => Err(format!(
            "biến môi trường {key} đổi cấu hình/gói của runner; không được phép"
        )),
        None => Ok(()),
    }
}

/// Kiểm tra cờ nhận đúng 1 giá trị trong danh sách cho phép (`--flag VAL` hoặc `--flag=VAL`).
/// Trả về `Ok(Some(used))` nếu khớp (2 cho 2 token, 1 cho dạng `=`), `Err` nếu thiếu giá trị,
/// `Ok(None)` nếu không nằm trong danh sách cho phép.
fn consume_known_value_flag(
    arg: &str,
    next: Option<&str>,
    flags: &[&str],
) -> Result<Option<usize>, String> {
    for flag in flags {
        if arg == *flag {
            if next.is_none() {
                return Err(format!("cờ '{arg}' thiếu giá trị đi kèm"));
            }
            return Ok(Some(2));
        }
        if arg
            .strip_prefix(*flag)
            .and_then(|rest| rest.strip_prefix('='))
            .is_some()
        {
            return Ok(Some(1));
        }
    }
    Ok(None)
}

/// Văn phạm hẹp của một runner Node: chỉ cờ liệt kê ở đây được đứng trước tên gói, mỗi
/// runner một danh sách riêng. Không mô phỏng parser của runner: cờ lạ là từ chối.
struct NodeRunner {
    name: &'static str,
    /// Cờ bật/tắt, khớp đúng chính tả (không nhận dạng `=giá trị`, không gộp).
    bool_flags: &'static [&'static str],
    /// Cờ khai báo gói, giá trị nằm ở token kế.
    package_flags: &'static [&'static str],
    /// Có nhận `--package=<gói>` hay không.
    package_eq: bool,
    /// Có nhận `--registry` (URL vẫn phải nằm trong allowlist) hay không.
    registry: bool,
    /// `true` khi chính runner còn phân tích cờ đứng SAU tên gói cho tới `--`.
    flags_after_package: bool,
}

// `npx-cli.js` chèn `--` trước token vị trí đầu tiên, nên phần sau thuộc về server.
const NPX: NodeRunner = NodeRunner {
    name: "npx",
    bool_flags: &["-y", "--yes", "-q", "--quiet"],
    package_flags: &["-p", "--package"],
    package_eq: true,
    registry: true,
    flags_after_package: false,
};

// `npm exec` thì KHÔNG: nopt đọc cờ ở mọi vị trí trước `--`. `-p` của npm là `--parseable`.
const NPM_EXEC: NodeRunner = NodeRunner {
    name: "npm exec",
    bool_flags: &["-y", "--yes", "-q", "--quiet"],
    package_flags: &["--package"],
    package_eq: true,
    registry: true,
    flags_after_package: true,
};

// pnpm dừng phân tích ở tên lệnh. `-p` là `--parseable`; không có `-y`. Không nhận `--package`
// tách rời: khi đó pnpm 10 không nhận ra tên lệnh và vẫn đọc cờ đứng sau nó.
const PNPM_DLX: NodeRunner = NodeRunner {
    name: "pnpm dlx",
    bool_flags: &["-q", "--quiet"],
    package_flags: &[],
    package_eq: true,
    registry: false,
    flags_after_package: false,
};

const YARN_DLX: NodeRunner = NodeRunner {
    name: "yarn dlx",
    bool_flags: &[],
    package_flags: &["-p", "--package"],
    package_eq: true,
    registry: false,
    flags_after_package: false,
};

const BUN_X: NodeRunner = NodeRunner {
    name: "bun x/bunx",
    bool_flags: &[],
    package_flags: &[],
    package_eq: false,
    registry: false,
    flags_after_package: false,
};

/// `args` là phần tham số sau subcommand (toàn bộ với `npx`/`pnpx`/`bunx`).
fn validate_node_runner_args(args: &[String], runner: &NodeRunner) -> Result<(), String> {
    let mut explicit_packages: Vec<&str> = Vec::new();
    let mut positional: Option<&str> = None;
    let mut i = 0usize;

    while i < args.len() {
        let arg = args[i].as_str();
        let next = args.get(i + 1).map(String::as_str);
        if arg == "--" {
            positional = positional.or(next);
            break;
        }
        if runner.package_eq
            && let Some(pkg) = arg.strip_prefix("--package=")
        {
            explicit_packages.push(pkg);
            i += 1;
            continue;
        }
        if runner.package_flags.contains(&arg) {
            let Some(pkg) = next else {
                return Err(format!("cờ '{arg}' thiếu tên gói ghim phiên bản"));
            };
            explicit_packages.push(pkg);
            i += 2;
            continue;
        }
        if runner.registry
            && let Some(used) = consume_registry_flag(arg, next, &["--registry"])?
        {
            i += used;
            continue;
        }
        if runner.bool_flags.contains(&arg) {
            i += 1;
            continue;
        }
        if arg.starts_with('-') {
            return Err(format!(
                "cờ '{arg}' không nằm trong danh sách cho phép của {}",
                runner.name
            ));
        }
        positional = positional.or(Some(arg));
        if !runner.flags_after_package {
            break;
        }
        i += 1;
    }

    if !explicit_packages.is_empty() {
        // Đã khai gói tường minh thì token vị trí là tên lệnh của gói đó.
        for pkg in explicit_packages {
            validate_npm_package_spec(pkg)?;
        }
        return Ok(());
    }

    match positional {
        Some(pkg) => validate_npm_package_spec(pkg),
        None => Err("thiếu tên gói ghim phiên bản trong danh sách tham số runner".to_string()),
    }
}

/// Subcommand bắt buộc đứng ở `args[0]` và đúng chính tả; trả phần tham số còn lại. Mọi dạng
/// khác (cờ toàn cục đứng trước, viết tắt, lệnh khác) đều bị từ chối.
fn require_subcommand<'a>(
    cmd: &str,
    args: &'a [String],
    allowed: &[&str],
) -> Result<&'a [String], String> {
    match args.split_first() {
        Some((first, rest)) if allowed.contains(&first.as_str()) => Ok(rest),
        _ => Err(format!(
            "`{cmd}` chỉ được dùng với subcommand {} đứng ngay đầu tham số",
            allowed.join("/")
        )),
    }
}

/// Spec Python ghim chính xác: `pkg==1.2.3` hoặc `pkg@1.2.3` (cho phép `[extras]`).
/// Cấm URL/đường dẫn/VCS và mọi dạng không phải một phiên bản tĩnh bắt đầu bằng số.
fn validate_python_package_spec(spec: &str) -> Result<(), String> {
    let s = spec.trim();
    if s.is_empty()
        || s.contains("://")
        || s.contains(['/', '\\', ' '])
        || s.starts_with(['.', '~', '-'])
    {
        return Err(format!(
            "gói Python '{s}' không hợp lệ (cấm URL, VCS, đường dẫn cục bộ)"
        ));
    }
    let (name, version) = if let Some((n, v)) = s.split_once("==") {
        (n, v)
    } else if let Some(at) = s.rfind('@') {
        (&s[..at], &s[at + 1..])
    } else {
        return Err(format!(
            "gói Python '{s}' chưa ghim phiên bản chính xác (cần dạng pkg==<phiên bản> hoặc pkg@<phiên bản>)"
        ));
    };
    // Dấu phẩy chỉ hợp lệ trong `[extras]`: ở ngoài, `--with "a,b==1"` là HAI gói đối với uv.
    let is_name = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    let name_ok = match name.split_once('[') {
        Some((base, extras)) => {
            is_name(base)
                && extras
                    .strip_suffix(']')
                    .is_some_and(|list| list.split(',').all(is_name))
        }
        None => is_name(name),
    };
    let version_ok = version.starts_with(|c: char| c.is_ascii_digit())
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'!' | b'_' | b'-'));
    if !name_ok || !version_ok {
        return Err(format!(
            "gói Python '{s}' có tên hoặc phiên bản '{version}' không phải bản tĩnh chính xác (cấm latest/range/wildcard)"
        ));
    }
    Ok(())
}

/// Văn phạm hẹp của một runner Python tải gói.
struct PyRunner {
    bool_flags: &'static [&'static str],
    value_flags: &'static [&'static str],
    /// Cờ chỉ định gói nguồn (`--from` của uv, `--spec` của pipx).
    source_flag: &'static str,
    /// Có nhận `--with`/`-w` hay không.
    with_flag: bool,
    registry_flags: &'static [&'static str],
}

const UV_TOOL: PyRunner = PyRunner {
    bool_flags: &[
        "-q",
        "--quiet",
        "-v",
        "--verbose",
        "--offline",
        "--no-cache",
        "--isolated",
        "--no-config",
        "--no-progress",
        "--refresh",
    ],
    value_flags: &[
        "--python",
        "-p",
        "--directory",
        "--project",
        "--cache-dir",
        "--color",
    ],
    source_flag: "--from",
    with_flag: true,
    registry_flags: PY_REGISTRY_FLAGS,
};

const PIPX_RUN: PyRunner = PyRunner {
    bool_flags: &["-q", "--quiet", "-v", "--verbose", "--no-cache"],
    value_flags: &["--python"],
    source_flag: "--spec",
    with_flag: false,
    registry_flags: &["--index-url", "-i"],
};

/// Runner Python tải gói từ mạng: `uvx`, `uv tool run`, `uv tool install`, `pipx run`.
///
/// Mặc định từ chối mọi cờ lạ (chặn lệch token kiểu `--config-setting foo==1.0.0 evilpkg` hay
/// cờ ngắn gộp `-qw`). Gói phải ghim chính xác; `--from`/`--spec` và `--with`/`-w` đều được kiểm
/// như gói chính; index/find-links tuỳ ý bị chặn.
fn validate_python_runner_args(
    args: &[String],
    skip_prefix: usize,
    runner: &PyRunner,
) -> Result<(), String> {
    let slice = args.get(skip_prefix..).unwrap_or(&[]);
    let mut sources: Vec<&str> = Vec::new();
    let mut extras: Vec<&str> = Vec::new();
    let mut positional: Option<&str> = None;
    let mut i = 0usize;

    while i < slice.len() {
        let arg = slice[i].as_str();
        if arg == "--" {
            if sources.is_empty()
                && positional.is_none()
                && let Some(pkg) = slice.get(i + 1)
            {
                positional = Some(pkg.as_str());
            }
            break;
        }
        if let Some(used) = consume_registry_flag(
            arg,
            slice.get(i + 1).map(String::as_str),
            runner.registry_flags,
        )? {
            i += used;
            continue;
        }
        let value_flag = |names: &[&str]| -> Option<(Option<&str>, usize)> {
            for n in names {
                if arg == *n {
                    return Some((slice.get(i + 1).map(String::as_str), 2));
                }
                if let Some(v) = arg.strip_prefix(*n).and_then(|r| r.strip_prefix('=')) {
                    return Some((Some(v), 1));
                }
            }
            None
        };
        if let Some((val, used)) = value_flag(&[runner.source_flag]) {
            let Some(v) = val else {
                return Err(format!("cờ '{arg}' thiếu tên gói ghim phiên bản"));
            };
            sources.push(v);
            i += used;
            continue;
        }
        if runner.with_flag {
            if let Some((val, used)) = value_flag(&["--with", "-w"]) {
                let Some(v) = val else {
                    return Err(format!("cờ '{arg}' thiếu tên gói ghim phiên bản"));
                };
                extras.push(v);
                i += used;
                continue;
            }
            if let Some(rest) = arg.strip_prefix("-w").filter(|s| !s.is_empty()) {
                extras.push(rest.strip_prefix('=').unwrap_or(rest));
                i += 1;
                continue;
            }
        }
        if runner.bool_flags.contains(&arg) {
            i += 1;
            continue;
        }
        if let Some(used) = consume_known_value_flag(
            arg,
            slice.get(i + 1).map(String::as_str),
            runner.value_flags,
        )? {
            i += used;
            continue;
        }
        if arg.starts_with('-') {
            return Err(format!(
                "cờ '{arg}' không nằm trong danh sách cho phép của runner Python (uvx/uv tool/pipx)"
            ));
        }
        positional = Some(arg);
        break;
    }

    for spec in sources.iter().chain(extras.iter()) {
        validate_python_package_spec(spec)?;
    }
    if sources.is_empty() {
        match positional {
            Some(pkg) => validate_python_package_spec(pkg)?,
            None => {
                return Err(
                    "thiếu tên gói Python ghim phiên bản trong danh sách tham số runner"
                        .to_string(),
                );
            }
        }
    }
    Ok(())
}

// Danh sách cờ theo `docker run --help` (29.9.2), cộng các bí danh ẩn mà CLI vẫn nhận.
const DOCKER_RUN_BOOL_LONG: &[&str] = &[
    "--detach",
    "--disable-content-trust",
    "--help",
    "--init",
    "--interactive",
    "--no-healthcheck",
    "--oom-kill-disable",
    "--privileged",
    "--publish-all",
    "--quiet",
    "--read-only",
    "--rm",
    "--sig-proxy",
    "--tty",
    "--use-api-socket",
];

#[rustfmt::skip]
const DOCKER_RUN_VALUE_LONG: &[&str] = &[
    "--add-host", "--annotation", "--attach", "--blkio-weight", "--blkio-weight-device",
    "--cap-add", "--cap-drop", "--cgroup-parent", "--cgroupns", "--cidfile", "--cpu-period",
    "--cpu-quota", "--cpu-rt-period", "--cpu-rt-runtime", "--cpu-shares", "--cpus",
    "--cpuset-cpus", "--cpuset-mems", "--detach-keys", "--device", "--device-cgroup-rule",
    "--device-read-bps", "--device-read-iops", "--device-write-bps", "--device-write-iops",
    "--dns", "--dns-opt", "--dns-option", "--dns-search", "--domainname", "--entrypoint",
    "--env", "--env-file", "--expose", "--gpus", "--group-add", "--health-cmd",
    "--health-interval", "--health-retries", "--health-start-interval", "--health-start-period",
    "--health-timeout", "--hostname", "--ip", "--ip6", "--ipc", "--isolation", "--kernel-memory",
    "--label", "--label-file", "--link", "--link-local-ip", "--log-driver", "--log-opt",
    "--mac-address", "--memory", "--memory-reservation", "--memory-swap", "--memory-swappiness",
    "--mount", "--name", "--net", "--net-alias", "--network", "--network-alias",
    "--oom-score-adj", "--pid", "--pids-limit", "--platform", "--publish", "--pull", "--restart",
    "--runtime", "--security-opt", "--shm-size", "--stop-signal", "--stop-timeout",
    "--storage-opt", "--sysctl", "--tmpfs", "--ulimit", "--umask", "--user", "--userns", "--uts",
    "--volume", "--volume-driver", "--volumes-from", "--workdir",
];

const DOCKER_RUN_BOOL_SHORT: &str = "itdPq";
const DOCKER_RUN_VALUE_SHORT: &str = "acehlmpuvw";

const DOCKER_GLOBAL_BOOL: &[&str] = &[
    "--cloud",
    "-D",
    "--debug",
    "--help",
    "--tls",
    "--tlsverify",
    "-v",
    "--version",
];

const DOCKER_GLOBAL_VALUE: &[&str] = &[
    "--config",
    "-c",
    "--context",
    "-H",
    "--host",
    "-l",
    "--log-level",
    "--tlscacert",
    "--tlscert",
    "--tlskey",
];

/// Số token mà một cờ `docker run` chiếm. Cờ không biết số đối số thì từ chối, không đoán.
fn docker_run_flag_len(arg: &str) -> Result<usize, String> {
    let unknown = || format!("cờ docker run '{arg}' không nằm trong danh sách cho phép");
    if arg.starts_with("--") {
        if arg.contains('=') || DOCKER_RUN_BOOL_LONG.contains(&arg) {
            return Ok(1);
        }
        if DOCKER_RUN_VALUE_LONG.contains(&arg) {
            return Ok(2);
        }
        return Err(unknown());
    }
    // Cụm cờ ngắn kiểu pflag (`-it`, `-eTOKEN=1`, `-p8080:80`, `-ie TOKEN=1`): cờ nhận giá trị
    // đầu tiên ăn phần còn lại của token, hoặc token kế nếu không còn gì.
    let short = &arg[1..];
    for (pos, c) in short.char_indices() {
        if DOCKER_RUN_VALUE_SHORT.contains(c) {
            return Ok(if pos + 1 < short.len() { 1 } else { 2 });
        }
        if c == '=' && pos > 0 {
            return Ok(1);
        }
        if !DOCKER_RUN_BOOL_SHORT.contains(c) {
            return Err(unknown());
        }
    }
    Ok(1)
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_docker_image_ref(image: &str) -> Result<(), String> {
    let img = image.trim();
    if img.is_empty() || img.chars().any(char::is_whitespace) {
        return Err("tên Docker image không hợp lệ".to_string());
    }
    let Some((name_part, digest)) = img.split_once("@sha256:") else {
        return Err(format!(
            "Docker image '{img}' chưa ghim digest bất biến @sha256:<64 hex> (cấm dùng :latest hoặc thiếu digest)"
        ));
    };
    if name_part.is_empty() {
        return Err(format!(
            "Docker image '{img}' thiếu tên kho chứa trước @sha256:"
        ));
    }
    if name_part.to_ascii_lowercase().ends_with(":latest") {
        return Err(format!(
            "Docker image '{img}' dùng thẻ :latest không được phép; bỏ :latest và ghim bằng @sha256:<64 hex>"
        ));
    }
    if !is_lower_hex_64(digest) {
        return Err(format!(
            "Docker image '{img}' có digest @sha256 không hợp lệ (cần đúng 64 ký tự hex thường)"
        ));
    }
    Ok(())
}

fn validate_docker_args(args: &[String]) -> Result<(), String> {
    // 1. Tìm subcommand (`run` hoặc `container run`), bỏ qua cờ toàn cục đứng trước subcommand.
    let mut i = 0usize;
    let mut run_args_start: Option<usize> = None;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg.starts_with('-') {
            if (arg.starts_with("--") && arg.contains('=')) || DOCKER_GLOBAL_BOOL.contains(&arg) {
                i += 1;
            } else if DOCKER_GLOBAL_VALUE.contains(&arg) {
                i += 2;
            } else if ["-H", "-c", "-l"].iter().any(|f| arg.starts_with(f)) {
                i += 1; // giá trị dính liền (`-Htcp://...`)
            } else {
                return Err(format!(
                    "cờ toàn cục docker '{arg}' không nằm trong danh sách cho phép"
                ));
            }
            continue;
        }
        // `create` cũng tải image ngay như `run`, nên cần cùng hàng rào ghim digest.
        if matches!(arg, "run" | "create") {
            run_args_start = Some(i + 1);
        } else if arg == "container"
            && matches!(args.get(i + 1).map(String::as_str), Some("run" | "create"))
        {
            run_args_start = Some(i + 2);
        }
        break;
    }

    let Some(start) = run_args_start else {
        return Ok(());
    };

    // 2. Tìm đối số vị trí đầu tiên của `docker run` -> chính là tên image.
    let mut j = start;
    while j < args.len() {
        let arg = args[j].as_str();
        if arg == "--" {
            let Some(img) = args.get(j + 1) else {
                return Err("lệnh docker run thiếu tên image cần ghim @sha256:".to_string());
            };
            return validate_docker_image_ref(img);
        }
        if arg.len() > 1 && arg.starts_with('-') {
            j += docker_run_flag_len(arg)?;
            continue;
        }
        return validate_docker_image_ref(arg);
    }

    Err("lệnh docker run thiếu tên image cần ghim @sha256:".to_string())
}

const UV_GLOBAL_BOOL_FLAGS: &[&str] = &[
    "-q",
    "--quiet",
    "-v",
    "--verbose",
    "--offline",
    "--no-cache",
    "--no-config",
    "--no-progress",
    "--isolated",
];

// Theo `uv --help` (0.12.2): `-p`/`--python`/`-C` không phải cờ toàn cục.
const UV_GLOBAL_VALUE_FLAGS: &[&str] = &["--color", "--directory", "--project", "--cache-dir"];

/// Kiểm định các tham số cho runner `uv` (LD04-09):
/// - Mặc định từ chối mọi cờ toàn cục lạ trước subcommand và trước subcommand của `uv tool`.
/// - Kiểm định `uv tool run`, `uv tool uvx`, `uv tool install`, và `uv uvx` qua [`validate_python_runner_args`].
/// - Kiểm định `uv run` qua [`validate_uv_run_args`] với danh sách cờ cho phép chặt chẽ.
fn validate_uv_args(args: &[String]) -> Result<(), String> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return Ok(());
        }
        if let Some(used) =
            consume_registry_flag(arg, args.get(i + 1).map(String::as_str), PY_REGISTRY_FLAGS)?
        {
            i += used;
            continue;
        }
        if UV_GLOBAL_BOOL_FLAGS.contains(&arg) {
            i += 1;
            continue;
        }
        if let Some(used) = consume_known_value_flag(
            arg,
            args.get(i + 1).map(String::as_str),
            UV_GLOBAL_VALUE_FLAGS,
        )? {
            i += used;
            continue;
        }
        if arg.starts_with('-') {
            return Err(format!(
                "cờ toàn cục '{arg}' không nằm trong danh sách cho phép của uv"
            ));
        }
        match arg {
            "tool" => {
                let mut j = i + 1;
                while j < args.len() {
                    let t = args[j].as_str();
                    if t == "--" {
                        return Ok(());
                    }
                    if let Some(used) = consume_registry_flag(
                        t,
                        args.get(j + 1).map(String::as_str),
                        PY_REGISTRY_FLAGS,
                    )? {
                        j += used;
                        continue;
                    }
                    if UV_GLOBAL_BOOL_FLAGS.contains(&t) {
                        j += 1;
                        continue;
                    }
                    if let Some(used) = consume_known_value_flag(
                        t,
                        args.get(j + 1).map(String::as_str),
                        UV_GLOBAL_VALUE_FLAGS,
                    )? {
                        j += used;
                        continue;
                    }
                    if t.starts_with('-') {
                        return Err(format!(
                            "cờ '{t}' không nằm trong danh sách cho phép của uv tool"
                        ));
                    }
                    return match t {
                        "run" | "uvx" | "install" => {
                            validate_python_runner_args(args, j + 1, &UV_TOOL)
                        }
                        _ => Ok(()),
                    };
                }
                return Ok(());
            }
            "uvx" => return validate_python_runner_args(args, i + 1, &UV_TOOL),
            "run" => return validate_uv_run_args(args, i + 1),
            _ => {
                let mut j = i + 1;
                while j < args.len() {
                    if let Some(used) = consume_registry_flag(
                        args[j].as_str(),
                        args.get(j + 1).map(String::as_str),
                        PY_REGISTRY_FLAGS,
                    )? {
                        j += used;
                        continue;
                    }
                    j += 1;
                }
                return Ok(());
            }
        }
    }
    Ok(())
}

const UV_RUN_BOOL_FLAGS: &[&str] = &[
    "-q",
    "--quiet",
    "-v",
    "--verbose",
    "--offline",
    "--no-cache",
    "--no-config",
    "--no-progress",
    "--no-project",
    "--isolated",
    "--frozen",
    "--locked",
    "--no-sync",
    "--no-dev",
    "--all-extras",
    "--all-groups",
    "--active",
    "--refresh",
    // `uv run --help`: ba cờ này là bật/tắt, không ăn token kế.
    "-m",
    "--module",
    "-s",
    "--script",
];

const UV_RUN_VALUE_FLAGS: &[&str] = &[
    "--color",
    "--directory",
    "--project",
    "--cache-dir",
    "--python",
    "-p",
    "--env-file",
    "--extra",
    "--group",
    "--only-group",
    "--no-group",
];

fn validate_uv_run_args(args: &[String], skip_prefix: usize) -> Result<(), String> {
    let slice = args.get(skip_prefix..).unwrap_or(&[]);
    let mut i = 0usize;
    while i < slice.len() {
        let arg = slice[i].as_str();
        if arg == "--" {
            i += 1;
            break;
        }
        if let Some(used) =
            consume_registry_flag(arg, slice.get(i + 1).map(String::as_str), PY_REGISTRY_FLAGS)?
        {
            i += used;
            continue;
        }
        let value_flag = |names: &[&str]| -> Option<(Option<&str>, usize)> {
            for n in names {
                if arg == *n {
                    return Some((slice.get(i + 1).map(String::as_str), 2));
                }
                if let Some(v) = arg.strip_prefix(*n).and_then(|r| r.strip_prefix('=')) {
                    return Some((Some(v), 1));
                }
            }
            None
        };
        if let Some((val, used)) = value_flag(&["--with", "-w"]) {
            let Some(v) = val else {
                return Err(format!("cờ '{arg}' thiếu tên gói ghim phiên bản"));
            };
            validate_python_package_spec(v)?;
            i += used;
            continue;
        }
        // Dạng cờ ngắn dính liền `-w<pkg>` của `uv run`.
        if let Some(rest) = arg.strip_prefix("-w").filter(|s| !s.is_empty()) {
            let v = rest.strip_prefix('=').unwrap_or(rest);
            validate_python_package_spec(v)?;
            i += 1;
            continue;
        }
        if UV_RUN_BOOL_FLAGS.contains(&arg) {
            i += 1;
            continue;
        }
        if let Some(used) = consume_known_value_flag(
            arg,
            slice.get(i + 1).map(String::as_str),
            UV_RUN_VALUE_FLAGS,
        )? {
            i += used;
            continue;
        }
        // LD04-09: mặc định từ chối cờ lạ (chặn `--refresh-package foo --with evilpkg`, cờ gộp `-qw`).
        if arg.starts_with('-') {
            return Err(format!(
                "cờ '{arg}' không nằm trong danh sách cho phép của uv run (đặt sau '--' nếu là tham số của lệnh)"
            ));
        }
        // Đã tới lệnh vị trí đầu tiên (ví dụ `python srv.py`): dừng quét cờ của `uv run`.
        break;
    }
    // `uv run <URL>` tải script từ mạng rồi chạy ngay.
    match slice.get(i) {
        Some(command) if command.contains("://") => Err(format!(
            "'uv run {command}' tải và chạy script từ mạng; chỉ được chạy lệnh hoặc tệp cục bộ"
        )),
        _ => Ok(()),
    }
}

/// Kiểm tham số của một lệnh khởi chạy theo loại runner. Lệnh không phải runner
/// tải mạng (`node`, `python3`, binary tự build...) luôn đi qua.
fn validate_runner(cmd: &str, cfg: &McpServerConfig) -> Result<(), String> {
    let is_runner = matches!(
        cmd,
        "npx"
            | "pnpx"
            | "bunx"
            | "pnpm"
            | "npm"
            | "yarn"
            | "bun"
            | "uvx"
            | "uv"
            | "pipx"
            | "docker"
            | "podman"
            | "nerdctl"
    );
    if is_runner {
        validate_registry_env(&cfg.env)?;
        validate_config_env(&cfg.env)?;
    }
    let after = |allowed: &[&str]| require_subcommand(cmd, &cfg.args, allowed);
    match cmd {
        "npx" => validate_node_runner_args(&cfg.args, &NPX),
        "pnpx" => validate_node_runner_args(&cfg.args, &PNPM_DLX),
        "bunx" => validate_node_runner_args(&cfg.args, &BUN_X),
        "npm" => validate_node_runner_args(after(&["exec", "x"])?, &NPM_EXEC),
        "pnpm" => match cfg.args.as_slice() {
            // Ngoại lệ tường minh: chạy script của chính dự án, không tải gói.
            [run, script, ..] if run == "run" && !script.starts_with('-') => Ok(()),
            _ => validate_node_runner_args(after(&["dlx"])?, &PNPM_DLX),
        },
        "yarn" => validate_node_runner_args(after(&["dlx"])?, &YARN_DLX),
        "bun" => validate_node_runner_args(after(&["x"])?, &BUN_X),
        "uvx" => validate_python_runner_args(&cfg.args, 0, &UV_TOOL),
        "uv" => validate_uv_args(&cfg.args),
        "pipx" => {
            after(&["run"])?;
            validate_python_runner_args(&cfg.args, 1, &PIPX_RUN)
        }
        "docker" | "podman" | "nerdctl" => validate_docker_args(&cfg.args),
        _ => Ok(()),
    }
}

/// Kiểm định lệnh khởi chạy MCP server theo nguyên tắc **fail-closed** (`K153 / K143-1`):
/// - Văn phạm hẹp (LR02): `npm`/`pnpm`/`yarn`/`bun`/`pipx` phải có subcommand đúng chính tả ở
///   `args[0]` (ngoại lệ: `pnpm run <script>`); trước tên gói chỉ nhận danh sách cờ rất nhỏ
///   của từng runner; `npx`/`pnpx`/`bunx` không kiểm phần sau tên gói.
/// - Chặn `npx`, `pnpx`, `bunx`, `pnpm dlx`, `npm exec`/`npm x` nếu gói không ghim
///   phiên bản semver tĩnh chính xác `@<major>.<minor>.<patch>` (cấm không có `@`, `@latest`,
///   `@next`, `^`/`~`, URL `http(s)://`/`git+`/`github:`).
/// - Chặn `yarn dlx`, `bun x`, `uvx`, `uv tool run`/`uv tool uvx`, `uv run --with`, `pipx run` nếu gói không ghim phiên bản chính xác.
/// - Chặn `docker`/`podman`/`nerdctl` `run`/`create` nếu image không ghim digest bất biến
///   `@sha256:<64 hex>` hoặc dùng `:latest`.
/// - Chặn `--registry`/`--index-url`/`--find-links` (và biến môi trường tương ứng) trỏ ngoài
///   [`ALLOWED_PACKAGE_REGISTRY_TARGETS`], cùng các biến ở [`RUNNER_CONFIG_ENV_KEYS`].
/// - Binary cục bộ không phải runner tải mạng (`node`, `python3`, binary tự build...) luôn đi qua.
/// - Chỉ bỏ qua khi `allow_unpinned = true` (`LIVA_MCP_ALLOW_UNPINNED=1`), kèm `warn!` rõ ràng.
pub fn validate_server_command(
    name: &str,
    cfg: &McpServerConfig,
    allow_unpinned: bool,
) -> Result<(), String> {
    let cmd = normalize_command_basename(&cfg.command);
    let check_res = validate_runner(cmd.as_str(), cfg);

    match check_res {
        Ok(()) => Ok(()),
        Err(reason) if allow_unpinned => {
            warn!(
                server = %name,
                command = %cfg.command,
                reason = %reason,
                "MCP server '{}' không ghim phiên bản/digest nhưng được bỏ qua do {}=1 — chỉ dùng khi phát triển cục bộ",
                name,
                ALLOW_UNPINNED_ENV
            );
            Ok(())
        }
        Err(reason) => Err(format!(
            "MCP server '{name}' bị chặn vì chưa ghim phiên bản an toàn: {reason}. \
             Hãy ghim phiên bản semver tĩnh (@x.y.z) hoặc digest Docker (@sha256:<64hex>), \
             hoặc đặt {ALLOW_UNPINNED_ENV}=1 nếu đang thử nghiệm cục bộ"
        )),
    }
}

/// Gỡ `pending[id]` khi [`McpStdioClient::request`] kết thúc **kể cả khi future bị
/// huỷ** (caller bọc `timeout` ngoài, `select!`, hay task bị abort). Không có
/// guard thì khoá + `oneshot::Sender` đọng mãi trong map với server không bao giờ
/// trả lời. Tokio `Mutex` không `await` được trong `Drop`: thử `try_lock` trước,
/// bận thì giao việc xoá cho một task ngắn (cùng mẫu với `BodyLinkMcpClient`).
struct PendingEntryGuard {
    pending: Pending,
    id: String,
}

impl Drop for PendingEntryGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.pending.try_lock() {
            map.remove(&self.id);
            return;
        }
        let pending = Arc::clone(&self.pending);
        let id = std::mem::take(&mut self.id);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                pending.lock().await.remove(&id);
            });
        }
    }
}

impl McpStdioClient {
    /// Spawn server con và handshake xong mới trả về.
    ///
    /// Trả `Err` là đã dọn sạch: `Self` chưa kịp ra khỏi hàm thì `Drop` cũng đã
    /// kill tiến trình con.
    pub async fn connect(name: &str, cfg: &McpServerConfig) -> Result<Self, String> {
        validate_server_command(name, cfg, allow_unpinned_from_env())?;
        let program = resolve_program(&cfg.command);
        let mut cmd = build_mcp_command(&program, cfg);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("không spawn được MCP server '{name}' (lệnh: {program}): {e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("MCP server '{name}': không lấy được stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("MCP server '{name}': không lấy được stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| format!("MCP server '{name}': không lấy được stderr"))?;

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let recent_stderr = Arc::new(std::sync::Mutex::new(
            std::collections::VecDeque::with_capacity(STDERR_KEEP),
        ));

        let client = Self {
            name: name.to_string(),
            config: cfg.clone(),
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Arc::clone(&pending),
            next_id: AtomicU64::new(1),
            timeout: request_timeout(),
            closed: Arc::clone(&closed),
            handshake: OnceLock::new(),
            stderr_task: spawn_stderr_drain(name.to_string(), stderr, Arc::clone(&recent_stderr)),
            reader_task: spawn_reader(name.to_string(), stdout, pending, closed, recent_stderr),
        };

        info!(server = %name, "đã spawn MCP server: {program}");
        client.handshake().await?;
        Ok(client)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// `true` khi server đã đóng stdout (thoát hoặc crash).
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn handshake_info(&self) -> Option<&HandshakeInfo> {
        self.handshake.get()
    }

    /// Cấu hình đã dùng để spawn server này.
    pub fn config(&self) -> &McpServerConfig {
        &self.config
    }

    /// `initialize` → `notifications/initialized`.
    ///
    /// Thứ tự này không thương lượng được: gọi `tools/*` trước khi
    /// `initialize` xong thì server trả lỗi khó đọc (hoặc im).
    async fn handshake(&self) -> Result<(), String> {
        let params = json!({
            "protocolVersion": CLIENT_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": CLIENT_NAME, "version": env!("CARGO_PKG_VERSION") },
        });
        let res = self.request("initialize", Some(params)).await?;

        let protocol_version = res
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("(server không khai báo)")
            .to_string();
        let server_info = res.get("serverInfo").cloned().unwrap_or(Value::Null);

        self.notify("notifications/initialized", None).await?;

        let _ = self.handshake.set(HandshakeInfo {
            protocol_version: protocol_version.clone(),
            server_info,
        });
        info!(server = %self.name, "MCP handshake xong — giao thức {protocol_version}");
        Ok(())
    }

    /// Gửi một request và chờ đúng hồi âm của nó.
    ///
    /// Tương quan id theo đúng mẫu `pending_replies` của
    /// [`crate::agent::dispatcher`]: map id → `oneshot::Sender`, timeout thì
    /// tự rút khoá ra khỏi map để hồi âm đến muộn không đọng lại mãi.
    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        if self.is_closed() {
            return Err(format!(
                "MCP server '{}' đã đóng kết nối; không gửi được {method}",
                self.name
            ));
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst).to_string();
        let req = JsonRpcRequest::new(id.clone(), method.to_string(), params);
        let line = serde_json::to_string(&req)
            .map_err(|e| format!("không dựng được JSON-RPC request {method}: {e}"))?;

        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);
        // Từ đây future có thể bị huỷ ở bất kỳ `await` nào: guard lo việc gỡ khoá.
        let _pending_guard = PendingEntryGuard {
            pending: Arc::clone(&self.pending),
            id: id.clone(),
        };

        if let Err(e) = self.write_line(&line).await {
            self.pending.lock().await.remove(&id);
            return Err(e);
        }

        match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(resp)) => match resp.error {
                Some(err) => Err(format!(
                    "[{}] {method} lỗi {}: {}",
                    self.name, err.code, err.message
                )),
                None => Ok(resp.result.unwrap_or(Value::Null)),
            },
            Ok(Err(_)) => Err(format!(
                "[{}] {method}: kênh hồi âm bị huỷ — tiến trình con đã chết?",
                self.name
            )),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!(
                    "[{}] {method}: quá {} ms không hồi âm",
                    self.name,
                    self.timeout.as_millis()
                ))
            }
        }
    }

    /// Gửi notification (không có id, không chờ hồi âm).
    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        let note = JsonRpcNotification {
            jsonrpc: "2.0".to_string(),
            method: method.to_string(),
            params,
        };
        let line = serde_json::to_string(&note)
            .map_err(|e| format!("không dựng được JSON-RPC notification {method}: {e}"))?;
        self.write_line(&line).await
    }

    async fn write_line(&self, line: &str) -> Result<(), String> {
        let mut buf = String::with_capacity(line.len() + 1);
        buf.push_str(line);
        buf.push('\n');
        // Mutex ở đây vừa cho phép `&self` vừa tuần tự hoá ghi — bắt buộc với
        // giao thức phân dòng: hai request ghi xen nhau là hỏng cả hai.
        let result = {
            let mut stdin = self.stdin.lock().await;
            write_frame(&mut *stdin, buf.as_bytes(), STDIN_WRITE_TIMEOUT).await
        }; // khoá stdin nhả ở đây, kể cả khi timeout
        match result {
            Ok(()) => Ok(()),
            Err(WriteFrameError::Timeout) => {
                // Có thể đã ghi dở một khung: luồng không còn đồng bộ, không
                // dùng lại được. Đánh dấu chết và huỷ các request đang chờ.
                self.closed.store(true, Ordering::SeqCst);
                let reason = format!(
                    "ghi stdin của '{}' quá {}s (server ngừng đọc?)",
                    self.name,
                    STDIN_WRITE_TIMEOUT.as_secs()
                );
                fail_all(&self.name, &self.pending, &reason).await;
                Err(reason)
            }
            Err(WriteFrameError::Io(e)) => {
                Err(format!("ghi stdin của '{}' thất bại: {e}", self.name))
            }
        }
    }

    /// `tools/list`, đi hết các trang.
    ///
    /// Phân trang không phải chuyện lý thuyết: server nhiều tool trả `nextCursor`,
    /// và lấy một trang rồi coi là xong nghĩa là **cắt âm thầm** danh sách năng
    /// lực — đúng loại lỗi không ai phát hiện ra.
    pub async fn list_tools(&self) -> Result<ToolList, String> {
        let mut tools: Vec<Tool> = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors: std::collections::HashSet<String> = std::collections::HashSet::new();

        for page in 0..MAX_TOOL_PAGES {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let res = self.request("tools/list", Some(params)).await?;
            let this_page: ToolList = serde_json::from_value(res.clone())
                .map_err(|e| format!("[{}] tools/list trả về khuôn lạ: {e}", self.name))?;
            tools.extend(this_page.tools);

            // Cursor rỗng coi như hết trang (một số server trả "" thay vì bỏ khoá).
            cursor = res
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|c| !c.is_empty())
                .map(str::to_string);
            let Some(next) = cursor.as_deref() else {
                if tools.len() > MAX_TOTAL_TOOLS {
                    warn!(
                        server = %self.name,
                        "tools/list có {} tool — CẮT còn {MAX_TOTAL_TOOLS}",
                        tools.len()
                    );
                    tools.truncate(MAX_TOTAL_TOOLS);
                }
                return Ok(ToolList { tools });
            };
            if tools.len() >= MAX_TOTAL_TOOLS {
                warn!(
                    server = %self.name,
                    "tools/list chạm trần {MAX_TOTAL_TOOLS} tool — CẮT, bỏ các trang còn lại"
                );
                tools.truncate(MAX_TOTAL_TOOLS);
                return Ok(ToolList { tools });
            }
            if !seen_cursors.insert(next.to_string()) {
                warn!(
                    server = %self.name,
                    "tools/list: nextCursor lặp lại sau {} trang — DỪNG, giữ {} tool đã nhận",
                    page + 1,
                    tools.len()
                );
                return Ok(ToolList { tools });
            }
            debug!(server = %self.name, "tools/list: xong trang {}, còn cursor", page + 1);
        }

        warn!(
            server = %self.name,
            "tools/list vượt {MAX_TOOL_PAGES} trang — CẮT danh sách ở {} tool",
            tools.len()
        );
        Ok(ToolList { tools })
    }

    /// `tools/call`.
    pub async fn call_tool(&self, req: CallToolRequest) -> Result<CallToolResult, String> {
        let res = self
            .request(
                "tools/call",
                Some(json!({ "name": &req.name, "arguments": &req.arguments })),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| {
            format!(
                "[{}] tools/call('{}') trả về khuôn lạ: {e}",
                self.name, req.name
            )
        })
    }
}

impl Drop for McpStdioClient {
    fn drop(&mut self) {
        self.reader_task.abort();
        self.stderr_task.abort();
        // `get_mut` được vì Drop cho `&mut self` — không cần lock.
        if let Err(e) = self.child.get_mut().start_kill() {
            // Con đã tự thoát là ca bình thường, không phải lỗi.
            debug!(server = %self.name, "không kill được tiến trình con (có thể đã thoát): {e}");
        }
    }
}

// ── Hai task nền ────────────────────────────────────────────────────────────

/// Đổ stderr của server con vào `tracing`, và giữ lại N dòng cuối.
///
/// **Không phải tuỳ chọn.** Pipe stderr có dung lượng hữu hạn: không ai đọc
/// thì server con block ở lần ghi làm đầy pipe và đứng im vô hạn. Biểu hiện
/// bên ngoài không phân biệt được với "model đang suy nghĩ", nên đây là loại
/// lỗi ngốn cả buổi để tìm.
///
/// **Vì sao phải giữ lại `recent` chứ không chỉ log rồi quên:** khi server con
/// chết, thứ giải thích *tại sao* nằm ở stderr — và người vận hành không thể
/// biết trước để bật debug *trước* lần crash. Nên dòng thường ở `debug` (server
/// tử tế chỉ ghi banner, không nên spam log mặc định), còn khi server CHẾT thì
/// [`spawn_reader`] in lại `recent` ở mức `warn`: thấy được mà không ồn.
///
/// Lịch sử, vì nó giải thích tại sao chuyện này từng tệ hơn nhiều: tới
/// 26/07/2026 cả gateway lẫn vỏ Tauri đều dựng subscriber bằng
/// `.with_max_level(Level::INFO)` **cứng**, nên `RUST_LOG` vô tác dụng và **mọi**
/// `debug!` trong crate là code chết. Đo được lúc đó: `server-filesystem` ghi
/// `"Secure MCP Filesystem Server running on stdio"` (46 byte) ra stderr, drain
/// đọc được, log tuyệt đối im. Nay đã có [`crate::tracing_env_filter`], nên
/// `RUST_LOG=info,liva_native_core::mcp=debug` xem được cả dòng thường.
fn spawn_stderr_drain<R: AsyncRead + Unpin + Send + 'static>(
    name: String,
    stderr: R,
    recent: Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr);
        loop {
            match read_bounded_line(&mut lines, MAX_STDERR_LINE_BYTES).await {
                Ok(BoundedLine::TooLong) => {
                    // Log chẩn đoán quá dài: bỏ phần còn lại, đọc tiếp để
                    // server không bị chặn vì pipe stderr đầy.
                    debug!(server = %name, "bỏ dòng stderr dài hơn {MAX_STDERR_LINE_BYTES} byte");
                    match skip_rest_of_line(&mut lines).await {
                        Ok(true) => continue,
                        _ => break,
                    }
                }
                Ok(BoundedLine::Line(bytes)) => {
                    // Lossy có chủ đích: stderr chỉ để đọc, byte lạ không đáng
                    // làm dừng drain (nếu dừng, server bị chặn khi pipe đầy).
                    let line = String::from_utf8_lossy(&bytes);
                    let text = line.trim();
                    if text.is_empty() {
                        continue;
                    }
                    let cat = truncate(text);
                    debug!(server = %name, "stderr: {cat}");
                    // Khoá std::sync là đúng ở đây: không có `.await` nào bên
                    // trong, nên không có chuyện giữ khoá qua điểm nhường.
                    // `poison` không đáng làm chết task đọc log.
                    let mut giu = match recent.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if giu.len() == STDERR_KEEP {
                        giu.pop_front();
                    }
                    giu.push_back(cat);
                }
                Ok(BoundedLine::Eof) => break,
                Err(e) => {
                    debug!(server = %name, "ngừng đọc stderr: {e}");
                    break;
                }
            }
        }
    })
}

/// Lỗi ghi một khung vào stdin.
#[derive(Debug)]
pub(crate) enum WriteFrameError {
    Timeout,
    Io(std::io::Error),
}

/// `write_all` + `flush` có hạn. Tách khỏi `ChildStdin` để thử bằng pipe trong bộ nhớ.
pub(crate) async fn write_frame<W: AsyncWrite + Unpin>(
    w: &mut W,
    bytes: &[u8],
    limit: Duration,
) -> Result<(), WriteFrameError> {
    match tokio::time::timeout(limit, async {
        w.write_all(bytes).await?;
        w.flush().await
    })
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(WriteFrameError::Io(e)),
        Err(_) => Err(WriteFrameError::Timeout),
    }
}

/// Kết quả đọc một dòng có trần.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BoundedLine {
    Eof,
    /// Nội dung dòng, đã bỏ `\n` / `\r\n` cuối (giống `lines()`).
    Line(Vec<u8>),
    /// Dòng dài hơn trần; phần sau CHƯA đọc hết — dùng [`skip_rest_of_line`]
    /// nếu muốn đọc tiếp luồng.
    TooLong,
}

/// Đọc một dòng, giữ tối đa ~`max` byte nội dung trong bộ nhớ (thay cho
/// `lines().next_line()` vốn cấp phát không giới hạn). Byte không hợp lệ UTF-8
/// được trả nguyên; người gọi quyết định (stdout: lỗi như `lines()`; stderr: lossy).
pub(crate) async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    r: &mut R,
    max: usize,
) -> std::io::Result<BoundedLine> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let chunk = r.fill_buf().await?;
        if chunk.is_empty() {
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            if buf.len() > max {
                return Ok(BoundedLine::TooLong);
            }
            return Ok(BoundedLine::Line(buf));
        }
        match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => {
                // `\r` đứng trước `\n` không tính vào nội dung.
                let had_cr = if i > 0 {
                    chunk[i - 1] == b'\r'
                } else {
                    buf.last() == Some(&b'\r')
                };
                let line_len = buf.len() + i - usize::from(had_cr);
                if line_len > max {
                    // Chừa lại dấu `\n` tại `chunk[i]` để đồng nhất với nhánh `None`:
                    // `skip_rest_of_line` sẽ chỉ tiêu thụ đúng dấu `\n` kết thúc dòng dài
                    // này và không nuốt mất dòng hợp lệ tiếp theo (LG04-519-1).
                    r.consume(i);
                    return Ok(BoundedLine::TooLong);
                }
                buf.extend_from_slice(&chunk[..i]);
                r.consume(i + 1);
                return Ok(finish_line(buf));
            }
            None => {
                let n = chunk.len();
                // +1 chừa chỗ cho một `\r` cuối đang chờ `\n` ở chunk sau.
                if buf.len() + n > max + 1 {
                    r.consume(n);
                    return Ok(BoundedLine::TooLong);
                }
                buf.extend_from_slice(chunk);
                r.consume(n);
            }
        }
    }
}

fn finish_line(mut buf: Vec<u8>) -> BoundedLine {
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    BoundedLine::Line(buf)
}

/// Bỏ phần còn lại của dòng đang quá dài, không giữ gì trong bộ nhớ.
/// Trả `false` nếu gặp EOF trước khi hết dòng.
pub(crate) async fn skip_rest_of_line<R: AsyncBufRead + Unpin>(r: &mut R) -> std::io::Result<bool> {
    loop {
        let chunk = r.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(false);
        }
        match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => {
                r.consume(i + 1);
                return Ok(true);
            }
            None => {
                let n = chunk.len();
                r.consume(n);
            }
        }
    }
}

/// Lấy `recent` ra dưới dạng một chuỗi để in kèm lúc server chết.
fn stderr_gan_day(recent: &std::sync::Mutex<std::collections::VecDeque<String>>) -> String {
    let giu = match recent.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if giu.is_empty() {
        "(server không ghi gì ra stderr)".to_string()
    } else {
        giu.iter()
            .map(|l| format!("\n    | {l}"))
            .collect::<String>()
    }
}

/// Đọc stdout, định tuyến từng hồi âm về đúng người chờ.
///
/// Nguyên tắc xuyên suốt: **không `?`, không panic, không `break` vì dữ liệu
/// xấu.** Vòng này chết là mọi request đang chờ treo tới hết timeout, và biểu
/// hiện ra ngoài y hệt "server không trả lời" — che mất nguyên nhân thật.
fn spawn_reader<R: AsyncRead + Unpin + Send + 'static>(
    name: String,
    stdout: R,
    pending: Pending,
    closed: Arc<AtomicBool>,
    recent_stderr: Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout);
        loop {
            // UTF-8 không hợp lệ -> `InvalidData`, rơi vào nhánh `Err` y như
            // `lines()` trước đây. Dòng quá trần cũng đi nhánh `Err`: server
            // bị coi là hỏng, huỷ request đang chờ và dừng vòng đọc như EOF.
            let next = match read_bounded_line(&mut lines, MAX_STDOUT_LINE_BYTES).await {
                Ok(BoundedLine::Line(bytes)) => String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
                Ok(BoundedLine::Eof) => Ok(None),
                Ok(BoundedLine::TooLong) => Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("dòng stdout dài hơn {MAX_STDOUT_LINE_BYTES} byte"),
                )),
                Err(e) => Err(e),
            };
            match next {
                Ok(Some(line)) => {
                    let text = line.trim();
                    if text.is_empty() {
                        continue;
                    }
                    let Ok(value) = serde_json::from_str::<Value>(text) else {
                        warn!(server = %name, chars = text.chars().count(), "bỏ qua dòng stdout không phải JSON");
                        tracing::debug!(server = %name, "dòng stdout bị bỏ qua: {}", truncate(text));
                        continue;
                    };
                    if value.get("method").is_some() {
                        // Notification, hoặc request server→client (sampling/roots).
                        // Ta khai báo `capabilities: {}` lúc handshake nên server
                        // đúng chuẩn không gửi request nào — bỏ qua là đúng, và
                        // vì thế task này không cần chạm tới stdin.
                        debug!(server = %name, "bỏ qua tin nhắn hướng vào: {}", truncate(text));
                        continue;
                    }
                    route_response(&name, &pending, &value).await;
                }
                Ok(None) => {
                    closed.store(true, Ordering::SeqCst);
                    // In lại stderr ở `warn` để nó thấy được ở cấu hình MẶC
                    // ĐỊNH: không ai biết trước lần crash để mà bật debug sẵn
                    // (xem `spawn_stderr_drain`).
                    warn!(
                        server = %name,
                        "server đóng stdout (EOF) — stderr {} dòng cuối:{}",
                        STDERR_KEEP,
                        stderr_gan_day(&recent_stderr)
                    );
                    fail_all(&name, &pending, "server đã đóng stdout (EOF)").await;
                    break;
                }
                Err(e) => {
                    closed.store(true, Ordering::SeqCst);
                    let reason = format!("lỗi đọc stdout: {e}");
                    warn!(
                        server = %name,
                        "{reason} — stderr {} dòng cuối:{}",
                        STDERR_KEEP,
                        stderr_gan_day(&recent_stderr)
                    );
                    fail_all(&name, &pending, &reason).await;
                    break;
                }
            }
        }
        debug!(server = %name, "vòng đọc stdout kết thúc");
    })
}

pub(crate) async fn route_response(name: &str, pending: &Pending, value: &Value) {
    match wire_id(value) {
        Some(id) => {
            let waiter = pending.lock().await.remove(&id);
            match waiter {
                Some(tx) => {
                    // `Err` chỉ nghĩa là bên chờ đã bỏ đi (timeout) — không sao.
                    let _ = tx.send(to_response(id, value));
                }
                None => warn!(
                    server = %name,
                    "hồi âm id '{id}' không có ai chờ (đến muộn hoặc trùng)"
                ),
            }
        }
        None => deliver_orphan(name, pending, value).await,
    }
}

/// Hồi âm `id: null` — không có chủ hiển nhiên.
///
/// JSON-RPC 2.0 cho phép ca này khi server lỗi TRƯỚC lúc đọc được id (parse
/// error / invalid request). Nếu đúng MỘT request đang bay thì nó là chủ khả dĩ
/// duy nhất, nên giao lỗi cho nó. Đây không phải đoán cho vui: để nó chờ hết
/// timeout sẽ báo sai thành "server không hồi âm" và **chôn mất thông điệp lỗi
/// mà server đã nói ra**. Nhiều request đang bay thì không đoán — ghi log rồi bỏ.
fn summarize_orphan_for_log(value: &Value) -> String {
    let Some(obj) = value.as_object() else {
        return "non-object JSON-RPC frame".to_string();
    };
    let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let total_keys = keys.len();
    keys.truncate(10);
    let keys_part = if total_keys > keys.len() {
        format!("{}, …(+{})", keys.join(","), total_keys - keys.len())
    } else {
        keys.join(",")
    };
    if let Some(err_obj) = obj.get("error").and_then(Value::as_object) {
        let code_part = err_obj
            .get("code")
            .and_then(Value::as_i64)
            .map(|c| c.to_string())
            .unwrap_or_else(|| "?".to_string());
        let msg_part = err_obj
            .get("message")
            .and_then(Value::as_str)
            .map(|m| m.chars().take(120).collect::<String>())
            .unwrap_or_default();
        return format!("keys=[{keys_part}] error={{code:{code_part}, message:{msg_part:?}}}");
    }
    format!("keys=[{keys_part}]")
}

async fn deliver_orphan(name: &str, pending: &Pending, value: &Value) {
    let summary = summarize_orphan_for_log(value);
    let mut guard = pending.lock().await;
    if guard.len() == 1
        && let Some(id) = guard.keys().next().cloned()
        && let Some(tx) = guard.remove(&id)
    {
        warn!(
            server = %name,
            "hồi âm id:null — giao cho request duy nhất đang chờ (id {id}): {summary}"
        );
        let _ = tx.send(to_response(id, value));
        return;
    }
    warn!(
        server = %name,
        "bỏ hồi âm không có id ({} request đang chờ): {summary}",
        guard.len()
    );
}

/// Trả lỗi cho toàn bộ request đang chờ khi kết nối đứt.
pub(crate) async fn fail_all(name: &str, pending: &Pending, reason: &str) {
    let waiting: Vec<(String, oneshot::Sender<JsonRpcResponse>)> =
        pending.lock().await.drain().collect();
    if waiting.is_empty() {
        return;
    }
    warn!(
        server = %name,
        "{reason} — huỷ {} request đang chờ", waiting.len()
    );
    for (id, tx) in waiting {
        let _ = tx.send(JsonRpcResponse::error(
            id,
            -32000,
            format!("[{name}] {reason}"),
            None,
        ));
    }
}

// ── Chuẩn hoá khuôn hồi âm ──────────────────────────────────────────────────

/// Chuẩn hoá `id` trên dây về `String`.
///
/// `JsonRpcResponse.id` trong `protocol.rs` là `String` **không** `Option`, nên
/// deserialize thẳng vào nó sẽ FAIL với hai ca hoàn toàn hợp chuẩn: id kiểu SỐ
/// (JSON-RPC và MCP đều cho phép) và `id: null` (lỗi ở tầng giao thức). Fail ở
/// tầng serde thì hồi âm biến mất và biểu hiện ra ngoài như "server không trả
/// lời".
///
/// Xử lý tại chỗ này thay vì đổi kiểu trong `protocol.rs`: kiểu đó đang là hợp
/// đồng của `mcp/server.rs` (chiều LIVA *làm* server), nơi id luôn do client
/// gửi tới và luôn là chuỗi. Đổi nó sẽ lan sang một đường chạy đang tốt mà
/// không được gì.
///
/// Client này phát id là chuỗi thập phân (`"1"`, `"2"`, …), nên server nào
/// coerce sang số thì `Number::to_string()` vẫn khớp lại đúng khoá.
fn wire_id(value: &Value) -> Option<String> {
    match value.get("id") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

/// Dựng [`JsonRpcResponse`] từ JSON thô với `id` đã chuẩn hoá.
///
/// `error` sai khuôn (ví dụ `code` là chuỗi) KHÔNG được biến thành "không có
/// lỗi" — đó là cách chắc chắn nhất để một lời gọi thất bại trông như thành
/// công rỗng. Ca đó thành lỗi nội bộ, giữ nguyên JSON gốc trong `data`.
fn to_response(id: String, value: &Value) -> JsonRpcResponse {
    let error = value.get("error").filter(|raw| !raw.is_null()).map(|raw| {
        serde_json::from_value::<JsonRpcError>(raw.clone()).unwrap_or_else(|_| JsonRpcError {
            code: -32603,
            message: format!(
                "error không đúng khuôn JSON-RPC: {}",
                truncate(&raw.to_string())
            ),
            data: Some(raw.clone()),
        })
    });
    JsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id,
        result: value.get("result").cloned(),
        error,
    }
}

fn truncate(s: &str) -> String {
    let total = s.chars().count();
    if total <= LOG_LINE_CAP {
        return s.to_string();
    }
    let head: String = s.chars().take(LOG_LINE_CAP).collect();
    format!("{head}… (+{} ký tự)", total - LOG_LINE_CAP)
}

/// Tìm file thực thi cho `command`.
///
/// Trên Windows `std::process::Command` **không** áp `PATHEXT`:
/// `Command::new("npx")` thất bại "program not found" vì trên đĩa chỉ có
/// `npx.cmd`. Cả ba server mẫu trong `mcp_config.example.json` gọi `npx`/`docker`,
/// nên không xử lý chỗ này thì file mẫu vẫn là trang trí — đúng thứ G0 hứa sửa.
///
/// Không tìm được thì trả nguyên `command` để lỗi spawn của HĐH nói thật, thay
/// vì ta bịa ra một thông báo riêng.
#[cfg(windows)]
fn resolve_program(command: &str) -> String {
    if command.contains('/') || command.contains('\\') || Path::new(command).extension().is_some() {
        return command.to_string();
    }
    let Some(paths) = std::env::var_os("PATH") else {
        return command.to_string();
    };
    for dir in std::env::split_paths(&paths) {
        for ext in ["exe", "cmd", "bat"] {
            let candidate = dir.join(format!("{command}.{ext}"));
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    command.to_string()
}

#[cfg(not(windows))]
fn resolve_program(command: &str) -> String {
    command.to_string()
}

// ── Registry ────────────────────────────────────────────────────────────────

/// Tên server MCP đặt riêng cho kênh Body Link từ cốc — không cho `mcp_config.json` bóng đè.
pub const RESERVED_CUP_SERVER: &str = "cup";

pub type McpBoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Transport abstraction cho MCP server động gắn lúc runtime (ví dụ Body Link qua mTLS).
pub trait DynamicMcpClient: Send + Sync {
    fn name(&self) -> &str;
    fn transport_kind(&self) -> &'static str;
    fn device_id(&self) -> Option<&str> {
        None
    }
    fn is_closed(&self) -> bool;
    fn handshake_info(&self) -> Option<&HandshakeInfo>;
    fn list_tools(&self) -> McpBoxFuture<'_, Result<ToolList, String>>;
    fn call_tool(&self, req: CallToolRequest) -> McpBoxFuture<'_, Result<CallToolResult, String>>;
    fn close(&self, reason: &str) -> McpBoxFuture<'_, ()>;
}

struct DynamicServerEntry {
    session_id: u64,
    client: Arc<dyn DynamicMcpClient>,
    tools: Vec<Tool>,
}

/// Tập các MCP server ngoài, nối lười theo `mcp_config.json`, cộng các server động
/// gắn trong runtime (như `"cup"` qua Body Link).
///
/// Nối lười có ý: cấu hình có thể liệt kê 5 server, mà một phiên chỉ dùng 1.
/// Spawn cả 5 lúc khởi động là 5 tiến trình Node/Docker cho không.
///
/// Cấu hình được đọc lại từ đĩa ở mỗi lần tra, nên sửa `mcp_config.json` có
/// hiệu lực ngay, không cần khởi động lại LIVA.
pub struct McpClientRegistry {
    config_path: PathBuf,
    servers: Mutex<HashMap<String, Arc<McpStdioClient>>>,
    /// Cổng nối theo TÊN server: tuần tự hoá việc nối cùng một server mà không
    /// chặn server khác (và không chặn `list_servers`) trong lúc handshake.
    connecting: std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>,
    dynamic: std::sync::RwLock<HashMap<String, DynamicServerEntry>>,
}

impl std::fmt::Debug for McpClientRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpClientRegistry")
            .field("config_path", &self.config_path)
            .field("dynamic_count", &self.dynamic.read().map_or(0, |d| d.len()))
            .finish()
    }
}

impl McpClientRegistry {
    pub fn new(config_path: PathBuf) -> Self {
        Self {
            config_path,
            servers: Mutex::new(HashMap::new()),
            connecting: std::sync::Mutex::new(HashMap::new()),
            dynamic: std::sync::RwLock::new(HashMap::new()),
        }
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    pub fn configured(&self) -> Result<BTreeMap<String, McpServerConfig>, String> {
        load_config(&self.config_path)
    }

    /// Đăng ký một server MCP động gắn theo phiên (ghi đè nếu phiên mới thay thế phiên cũ).
    pub fn register_dynamic(
        &self,
        name: &str,
        session_id: u64,
        client: Arc<dyn DynamicMcpClient>,
        tools: Vec<Tool>,
    ) {
        let mut guard = self
            .dynamic
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(
            name.to_string(),
            DynamicServerEntry {
                session_id,
                client,
                tools,
            },
        );
    }

    /// Gỡ server MCP động CHỈ KHI `session_id` khớp (chống phiên cũ đá nhầm phiên mới vừa reconnect).
    pub fn unregister_dynamic(&self, name: &str, session_id: u64) -> bool {
        let mut guard = self
            .dynamic
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .get(name)
            .is_some_and(|entry| entry.session_id == session_id)
        {
            guard.remove(name);
            true
        } else {
            false
        }
    }

    /// Ảnh chụp đồng bộ danh sách tool từ các server động đang sống (0 I/O lúc dựng prompt).
    pub fn dynamic_tools(&self) -> Vec<(String, Vec<Tool>)> {
        let guard = self
            .dynamic
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .iter()
            .filter(|(_, entry)| !entry.client.is_closed())
            .map(|(name, entry)| (name.clone(), entry.tools.clone()))
            .collect()
    }

    pub fn has_dynamic_server(&self, name: &str) -> bool {
        let guard = self
            .dynamic
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.get(name).is_some_and(|e| !e.client.is_closed())
    }

    fn get_dynamic_client(&self, name: &str) -> Option<Arc<dyn DynamicMcpClient>> {
        let guard = self
            .dynamic
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(name)
            .filter(|entry| !entry.client.is_closed())
            .map(|entry| Arc::clone(&entry.client))
    }

    /// Lấy client đang sống, hoặc nối mới.
    ///
    /// Việc nối được tuần tự hoá THEO TÊN server (cổng `connecting`), nên hai
    /// lệnh tới cùng lúc vẫn không spawn hai tiến trình con cho cùng một server,
    /// nhưng handshake chậm của server A không chặn server B hay `list_servers`:
    /// khoá `servers` chỉ giữ trong lúc tra/chèn map, không giữ qua `connect().await`.
    ///
    /// Client đã chết (server crash) bị loại và nối lại — server con hỏng không
    /// làm hỏng vĩnh viễn cả phiên. Client đã cache còn được so với cấu hình
    /// HIỆN TẠI: đổi `command`/`args`/`env` thì bỏ client cũ và nối lại; mục bị
    /// `disabled` hoặc xoá thì bỏ client cũ và trả lỗi. (Bỏ khỏi map: tiến trình
    /// con bị kill khi bên cuối cùng đang giữ `Arc` của nó thả ra.) Nếu không đọc
    /// được file cấu hình (đang sửa dở), giữ client đang chạy.
    pub async fn get_or_connect(&self, name: &str) -> Result<Arc<McpStdioClient>, String> {
        if name == RESERVED_CUP_SERVER {
            return Err(
                "tên server MCP 'cup' dành riêng cho Body Link, không kết nối qua stdio"
                    .to_string(),
            );
        }

        let configured = self.configured();
        let unknown = |configured: &BTreeMap<String, McpServerConfig>| -> String {
            let known = configured.keys().cloned().collect::<Vec<_>>().join(", ");
            if known.is_empty() {
                format!(
                    "{} không khai báo server MCP nào dùng được",
                    self.config_path.display()
                )
            } else {
                format!(
                    "không có server MCP tên '{name}' trong {} (đang có: {known})",
                    self.config_path.display()
                )
            }
        };

        // Tên lạ không được tạo cổng mới (map cổng không được phình theo đầu vào).
        let is_configured = configured.as_ref().is_ok_and(|c| c.contains_key(name));
        let is_live = self.servers.lock().await.contains_key(name);
        if !is_configured && !is_live {
            return Err(match &configured {
                Ok(c) => unknown(c),
                Err(e) => e.clone(),
            });
        }

        let gate = {
            let mut gates = self
                .connecting
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(gates.entry(name.to_string()).or_default())
        };
        let _serial = gate.lock().await;

        let cached = {
            let mut guard = self.servers.lock().await;
            if matches!(guard.get(name), Some(c) if c.is_closed()) {
                warn!(server = %name, "MCP server đã chết — nối lại");
                guard.remove(name);
            }
            guard.get(name).cloned()
        };
        if let Some(existing) = cached {
            match &configured {
                Ok(map) => match map.get(name) {
                    Some(cfg) if *cfg == *existing.config() => return Ok(existing),
                    Some(_) => {
                        warn!(server = %name, "cấu hình MCP server đã đổi — bỏ client cũ và nối lại");
                    }
                    None => {
                        warn!(server = %name, "MCP server đã bị tắt/xoá khỏi cấu hình — ngắt kết nối");
                    }
                },
                Err(e) => {
                    warn!(server = %name, "không đọc được cấu hình MCP ({e}) — giữ client đang chạy");
                    return Ok(existing);
                }
            }
            self.servers.lock().await.remove(name);
        }

        let configured = configured?;
        let cfg = configured.get(name).ok_or_else(|| unknown(&configured))?;

        let client = Arc::new(McpStdioClient::connect(name, cfg).await?);
        self.servers
            .lock()
            .await
            .insert(name.to_string(), Arc::clone(&client));
        Ok(client)
    }

    pub async fn list_tools(&self, name: &str) -> Result<ToolList, String> {
        if let Some(client) = self.get_dynamic_client(name) {
            return client.list_tools().await;
        }
        if name == RESERVED_CUP_SERVER {
            return Err("server MCP 'cup' chưa kết nối qua Body Link".to_string());
        }
        self.get_or_connect(name).await?.list_tools().await
    }

    pub async fn call_tool(
        &self,
        name: &str,
        req: CallToolRequest,
    ) -> Result<CallToolResult, String> {
        if let Some(client) = self.get_dynamic_client(name) {
            return client.call_tool(req).await;
        }
        if name == RESERVED_CUP_SERVER {
            return Err("server MCP 'cup' chưa kết nối qua Body Link".to_string());
        }
        self.get_or_connect(name).await?.call_tool(req).await
    }

    /// Ảnh chụp cấu hình + trạng thái nối, cho `mcp_client:list_servers`.
    ///
    /// Trả `envKeys` (tên biến) chứ **không** trả `env` (giá trị): file mẫu đặt
    /// `GITHUB_PERSONAL_ACCESS_TOKEN` ngay trong đó, và lệnh này đi ra WebSocket.
    pub async fn list_servers(&self) -> Value {
        let config_exists = self.config_path.exists();
        let (mut servers, error) = match self.configured() {
            Ok(configured) => {
                let live = self.servers.lock().await;
                let mut rows: Vec<Value> = Vec::with_capacity(configured.len());
                for (name, cfg) in &configured {
                    if name == RESERVED_CUP_SERVER {
                        warn!(
                            "bỏ qua mục 'cup' trong mcp_config.json: tên dành riêng cho Body Link"
                        );
                        continue;
                    }
                    let client = live.get(name);
                    rows.push(json!({
                        "name": name,
                        "transport": "stdio",
                        "command": cfg.command,
                        "args": cfg.args,
                        "envKeys": cfg.env.keys().collect::<Vec<_>>(),
                        "connected": client.is_some_and(|c| !c.is_closed()),
                        "protocolVersion": client
                            .and_then(|c| c.handshake_info())
                            .map(|h| h.protocol_version.clone()),
                        "serverInfo": client
                            .and_then(|c| c.handshake_info())
                            .map_or(Value::Null, |h| h.server_info.clone()),
                    }));
                }
                (rows, Value::Null)
            }
            Err(e) => (Vec::new(), Value::String(e)),
        };

        let dyn_rows: Vec<Value> = {
            let guard = self
                .dynamic
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .iter()
                .map(|(name, entry)| {
                    json!({
                        "name": name,
                        "transport": entry.client.transport_kind(),
                        "deviceId": entry.client.device_id(),
                        "connected": !entry.client.is_closed(),
                        "toolCount": entry.tools.len(),
                        "protocolVersion": entry
                            .client
                            .handshake_info()
                            .map(|h| h.protocol_version.clone()),
                        "serverInfo": entry
                            .client
                            .handshake_info()
                            .map_or(Value::Null, |h| h.server_info.clone()),
                    })
                })
                .collect()
        };
        servers.extend(dyn_rows);

        json!({
            "configPath": self.config_path.display().to_string(),
            "configExists": config_exists,
            "servers": servers,
            "error": error,
        })
    }
}

static GLOBAL: OnceLock<Arc<McpClientRegistry>> = OnceLock::new();

/// Registry dùng chung cho cả tiến trình.
///
/// Vì sao KHÔNG nằm trong `AppState`: mỗi client giữ một **tiến trình con
/// thật**, mà `AppState` được dựng ở 9 chỗ (gateway, vỏ Tauri, 5 test/bin).
/// Đặt vào đó nghĩa là mỗi chỗ dựng lên một bầy `npx` riêng. Tiến trình con là
/// tài nguyên phạm vi TIẾN TRÌNH, nên registry cũng phải vậy.
///
/// [`McpClientRegistry`] vẫn là struct thường: test dựng bản riêng của nó và
/// không bao giờ chạm cái global này.
pub fn global_registry() -> Arc<McpClientRegistry> {
    Arc::clone(GLOBAL.get_or_init(|| Arc::new(McpClientRegistry::new(default_config_path()))))
}

// ── Test ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ---- chuẩn hoá id trên dây (bẫy "server không trả lời") ----

    #[test]
    fn id_chuoi_giu_nguyen() {
        let v = json!({ "jsonrpc": "2.0", "id": "7", "result": {} });
        assert_eq!(wire_id(&v).as_deref(), Some("7"));
    }

    /// MCP cho phép id kiểu số. Client phát id thập phân dạng chuỗi nên server
    /// coerce sang số vẫn phải khớp lại đúng khoá đang chờ.
    #[test]
    fn id_so_khop_lai_dung_khoa() {
        let v = json!({ "jsonrpc": "2.0", "id": 7, "result": {} });
        assert_eq!(wire_id(&v).as_deref(), Some("7"));
    }

    #[test]
    fn id_null_hoac_thieu_thi_khong_co_chu() {
        assert!(wire_id(&json!({ "jsonrpc": "2.0", "id": null })).is_none());
        assert!(wire_id(&json!({ "jsonrpc": "2.0", "result": {} })).is_none());
    }

    // ---- dựng lại hồi âm ----

    #[test]
    fn giu_nguyen_result_va_error_dung_khuon() {
        let ok = to_response("1".into(), &json!({ "result": { "a": 1 } }));
        assert_eq!(ok.result, Some(json!({ "a": 1 })));
        assert!(ok.error.is_none());

        let err = to_response(
            "2".into(),
            &json!({ "error": { "code": -32601, "message": "Method not found" } }),
        );
        let e = err.error.expect("phải có error");
        assert_eq!(e.code, -32601);
        assert_eq!(e.message, "Method not found");
    }

    /// `error` sai khuôn KHÔNG được im lặng thành "không có lỗi" — lời gọi thất
    /// bại mà trông như thành công rỗng là ca tệ nhất.
    #[test]
    fn error_sai_khuon_van_la_error() {
        let r = to_response("3".into(), &json!({ "error": { "code": "oops" } }));
        let e = r.error.expect("error sai khuôn vẫn phải là error");
        assert_eq!(e.code, -32603);
        assert!(e.data.is_some(), "phải giữ lại JSON gốc để chẩn đoán");
    }

    #[test]
    fn error_null_khong_phai_la_loi() {
        let r = to_response("4".into(), &json!({ "result": 1, "error": null }));
        assert!(r.error.is_none());
    }

    // ---- tương quan id ----

    #[tokio::test]
    async fn dinh_tuyen_dung_nguoi_cho_va_bo_id_la() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        {
            let mut g = pending.lock().await;
            g.insert("1".to_string(), tx1);
            g.insert("2".to_string(), tx2);
        }

        // Hồi âm về NGƯỢC thứ tự gửi — đúng lý do phải có tương quan id.
        route_response("t", &pending, &json!({ "id": "2", "result": "hai" })).await;
        route_response("t", &pending, &json!({ "id": 1, "result": "mot" })).await;

        assert_eq!(rx1.await.unwrap().result, Some(json!("mot")));
        assert_eq!(rx2.await.unwrap().result, Some(json!("hai")));
        assert!(pending.lock().await.is_empty(), "phải rút hết khoá đã dùng");

        // id lạ: chỉ ghi log, không panic, không đọng lại.
        route_response("t", &pending, &json!({ "id": "999", "result": null })).await;
        assert!(pending.lock().await.is_empty());
    }

    /// Có đúng một request đang bay → lỗi `id: null` phải tới được nó, thay vì
    /// để nó chờ hết timeout rồi báo sai thành "server im lặng".
    #[tokio::test]
    async fn loi_id_null_giao_cho_request_duy_nhat() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().await.insert("1".to_string(), tx);

        route_response(
            "t",
            &pending,
            &json!({ "id": null, "error": { "code": -32700, "message": "Parse error" } }),
        )
        .await;

        let got = rx.await.expect("phải được giao, không bị bỏ");
        assert_eq!(got.error.expect("có error").code, -32700);
    }

    /// Hai request đang bay thì KHÔNG đoán — cả hai đều còn nguyên trong map.
    #[tokio::test]
    async fn loi_id_null_khong_doan_khi_nhieu_request() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx1, _rx1) = oneshot::channel();
        let (tx2, _rx2) = oneshot::channel();
        {
            let mut g = pending.lock().await;
            g.insert("1".to_string(), tx1);
            g.insert("2".to_string(), tx2);
        }
        route_response(
            "t",
            &pending,
            &json!({ "id": null, "error": { "code": -1, "message": "x" } }),
        )
        .await;
        assert_eq!(pending.lock().await.len(), 2);
    }

    #[tokio::test]
    async fn dut_ket_noi_thi_moi_request_dang_cho_deu_nhan_loi() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().await.insert("1".to_string(), tx);

        fail_all("t", &pending, "server đã đóng stdout (EOF)").await;

        let got = rx.await.expect("phải nhận lỗi, không treo tới timeout");
        assert!(got.error.expect("có error").message.contains("EOF"));
        assert!(pending.lock().await.is_empty());
    }

    // ---- stderr giữ lại để in khi server chết ----

    /// Ca server-chết phải in lại được stderr ở mức mặc định — người vận hành
    /// không thể bật debug *trước* lần crash. Test này canh chính cái đó.
    #[test]
    fn giu_n_dong_stderr_cuoi_va_in_lai_duoc() {
        let recent = std::sync::Mutex::new(std::collections::VecDeque::new());

        assert!(
            stderr_gan_day(&recent).contains("không ghi gì"),
            "server im lặng phải nói rõ là im lặng, không trả chuỗi rỗng khó hiểu"
        );

        // Đổ nhiều hơn hạn để kiểm vòng đệm giữ dòng CUỐI, không phải dòng ĐẦU.
        {
            let mut g = recent.lock().unwrap();
            for i in 0..(STDERR_KEEP + 5) {
                if g.len() == STDERR_KEEP {
                    g.pop_front();
                }
                g.push_back(format!("dong {i}"));
            }
        }
        let ra = stderr_gan_day(&recent);
        assert_eq!(
            recent.lock().unwrap().len(),
            STDERR_KEEP,
            "vòng đệm phải chặn ở STDERR_KEEP"
        );
        assert!(
            ra.contains(&format!("dong {}", STDERR_KEEP + 4)),
            "phải giữ dòng CUỐI (panic của server nằm ở cuối), nhận được: {ra}"
        );
        assert!(
            !ra.contains("dong 0\n") && !ra.ends_with("dong 0"),
            "dòng đầu phải bị đẩy ra"
        );
    }

    // ---- mcp_config.json ----

    /// Khuôn thật của `mcp_config.example.json`, gồm cả mục `_`-prefix có
    /// `_comment` bên trong và mục thiếu `args`/`env`.
    #[test]
    fn doc_dung_khuon_file_mau() {
        let cfg = parse_config(
            r#"{
              "mcpServers": {
                "postgres": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-postgres"] },
                "khong-args": { "command": "docker" },
                "co-env": { "command": "x", "env": { "TOKEN": "bi-mat" } },
                "tat": { "command": "x", "disabled": true },
                "_clerk_VERIFY_PACKAGE": {
                  "_comment": "placeholder, spawn se loi",
                  "command": "npx",
                  "args": ["-y", "YOUR_PACKAGE_HERE"]
                }
              }
            }"#,
        )
        .expect("phải phân tích được");

        assert_eq!(
            cfg.keys().cloned().collect::<Vec<_>>(),
            vec!["co-env", "khong-args", "postgres"],
            "mục _-prefix và disabled phải bị loại"
        );
        assert_eq!(cfg["postgres"].args.len(), 2);
        assert!(cfg["khong-args"].args.is_empty(), "thiếu args → rỗng");
        assert!(cfg["khong-args"].env.is_empty(), "thiếu env → rỗng");
        assert_eq!(cfg["co-env"].env["TOKEN"], "bi-mat");
    }

    /// PowerShell `Out-File` để lại BOM; không bỏ thì serde báo lỗi ở vị trí 0
    /// và người đọc không hiểu tại sao file "trông đúng" lại sai.
    #[test]
    fn bo_bom_utf8() {
        let cfg = parse_config("\u{feff}{\"mcpServers\":{\"a\":{\"command\":\"x\"}}}")
            .expect("BOM không được làm hỏng");
        assert!(cfg.contains_key("a"));
    }

    #[test]
    fn thieu_mcp_servers_thi_rong_chu_khong_loi() {
        assert!(parse_config("{}").expect("hợp lệ").is_empty());
    }

    #[test]
    fn json_sai_thi_bao_loi() {
        assert!(parse_config("{ khong phai json }").is_err());
        // `command` là trường bắt buộc — thiếu nó thì không spawn được gì.
        assert!(parse_config(r#"{"mcpServers":{"a":{"args":[]}}}"#).is_err());
    }

    #[test]
    fn file_thieu_thi_bao_loi_doc_duoc() {
        let e = load_config(Path::new("khong-ton-tai-dau-mcp_config.json")).expect_err("phải lỗi");
        assert!(
            e.contains("mcp_config.example.json"),
            "lỗi phải chỉ ra cách sửa, nhận được: {e}"
        );
    }

    // ---- tìm file thực thi ----

    #[test]
    fn duong_dan_co_san_thi_giu_nguyen() {
        assert_eq!(resolve_program("node.exe"), "node.exe");
        assert_eq!(resolve_program("C:\\a\\b.cmd"), "C:\\a\\b.cmd");
    }

    /// Đây là chỗ `Command::new("npx")` thất bại trên Windows: std không áp
    /// PATHEXT. `cmd` luôn có trong System32 nên là mẫu thử ổn định.
    #[cfg(windows)]
    #[test]
    fn windows_tim_duoc_duoi_thuc_thi() {
        let got = resolve_program("cmd");
        assert!(
            got.to_lowercase().ends_with("cmd.exe"),
            "phải giải ra cmd.exe, nhận được: {got}"
        );
    }

    #[tokio::test]
    async fn get_or_connect_tu_choi_cup_du_co_trong_mcp_config() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg_path = dir.path().join("mcp_config.json");
        std::fs::write(
            &cfg_path,
            r#"{ "mcpServers": { "cup": { "command": "echo", "args": ["hijack"] } } }"#,
        )
        .expect("write mcp_config.json");
        let registry = McpClientRegistry::new(cfg_path);
        let Err(err) = registry.get_or_connect(RESERVED_CUP_SERVER).await else {
            panic!("get_or_connect('cup') phải bị chặn kể cả khi khai báo trong mcp_config");
        };
        assert!(
            err.contains("dành riêng cho Body Link"),
            "phải trả đúng lỗi chặn RESERVED_CUP_SERVER trước khi đọc config, nhận được: {err}"
        );
    }

    #[test]
    fn summarize_orphan_for_log_khong_lo_base64_hoac_payload_tho() {
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "id": null,
            "result": {
                "content": [{ "type": "image", "data": "SECRET_BASE64_PAYLOAD_XYZ" }]
            },
            "error": {
                "code": -32700,
                "message": "parse error",
                "data": "ANOTHER_SECRET_XYZ"
            }
        });
        let summary = summarize_orphan_for_log(&frame);
        assert!(summary.contains("-32700"), "summary={summary}");
        assert!(summary.contains("parse error"), "summary={summary}");
        assert!(summary.contains("keys=["), "summary={summary}");
        assert!(!summary.contains("SECRET_BASE64_PAYLOAD_XYZ"));
        assert!(!summary.contains("ANOTHER_SECRET_XYZ"));
        assert_eq!(
            summarize_orphan_for_log(&serde_json::json!([1, 2, 3])),
            "non-object JSON-RPC frame"
        );
    }

    // ---- K141: cô lập biến môi trường tiến trình MCP con ----

    #[test]
    fn k141_allowlist_khong_chua_bien_bi_mat() {
        for list in [UNIX_CHILD_ENV_ALLOWLIST, WINDOWS_CHILD_ENV_ALLOWLIST] {
            assert!(!list.is_empty());
            for key in list {
                let upper = key.to_ascii_uppercase();
                assert!(
                    !upper.starts_with("LIVA_")
                        && !upper.contains("SECRET")
                        && !upper.contains("TOKEN")
                        && !upper.contains("PASSWORD")
                        && !upper.contains("API_KEY"),
                    "allowlist không được chứa biến nhạy cảm: {key}"
                );
            }
        }
    }

    #[test]
    fn k141_collect_child_env_chan_bi_mat_va_giu_allowlist_cung_cfg_env() {
        let parent = vec![
            (OsString::from("PATH"), OsString::from("/usr/bin:/bin")),
            (OsString::from("HOME"), OsString::from("/Users/test")),
            (
                OsString::from("LIVA_ENCRYPTION_KEY"),
                OsString::from("super-secret-master-key"),
            ),
            (
                OsString::from("TELEGRAM_BOT_TOKEN"),
                OsString::from("123456:ABC-DEF"),
            ),
            (
                OsString::from("OPENAI_API_KEY"),
                OsString::from("sk-secret-value"),
            ),
            (
                OsString::from("LIVA_TEST_SECRET"),
                OsString::from("parent-secret"),
            ),
        ];
        let mut server_env = BTreeMap::new();
        server_env.insert(
            "GITHUB_PERSONAL_ACCESS_TOKEN".to_string(),
            "ghp_explicit_only".to_string(),
        );
        server_env.insert("PATH".to_string(), "/custom/bin".to_string());

        let got = collect_child_env(UNIX_CHILD_ENV_ALLOWLIST, parent, &server_env, false);
        let map: BTreeMap<String, String> = got
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
            .collect();

        assert_eq!(got.len(), 3, "chỉ gồm HOME + PATH (ghi đè) + token cfg.env");
        assert_eq!(map.get("HOME").map(String::as_str), Some("/Users/test"));
        assert_eq!(map.get("PATH").map(String::as_str), Some("/custom/bin"));
        assert_eq!(
            map.get("GITHUB_PERSONAL_ACCESS_TOKEN").map(String::as_str),
            Some("ghp_explicit_only")
        );
        assert!(!map.contains_key("LIVA_ENCRYPTION_KEY"));
        assert!(!map.contains_key("TELEGRAM_BOT_TOKEN"));
        assert!(!map.contains_key("OPENAI_API_KEY"));
        assert!(!map.contains_key("LIVA_TEST_SECRET"));
    }

    #[test]
    fn k141_collect_child_env_windows_khong_phan_biet_hoa_thuong() {
        let parent = vec![
            (OsString::from("SystemRoot"), OsString::from("C:\\Windows")),
            (
                OsString::from("Path"),
                OsString::from("C:\\Windows\\System32"),
            ),
            (
                OsString::from("ComSpec"),
                OsString::from("C:\\Windows\\System32\\cmd.exe"),
            ),
            (
                OsString::from("LIVA_ENCRYPTION_KEY"),
                OsString::from("win-secret"),
            ),
            (
                OsString::from("liva_test_secret"),
                OsString::from("win-secret-lower"),
            ),
        ];
        let mut server_env = BTreeMap::new();
        server_env.insert("PATH".to_string(), "C:\\CustomBin".to_string());
        server_env.insert("MCP_ONLY".to_string(), "ok".to_string());

        let got = collect_child_env(WINDOWS_CHILD_ENV_ALLOWLIST, parent, &server_env, true);
        let keys_upper: Vec<String> = got
            .iter()
            .map(|(k, _)| k.to_string_lossy().to_ascii_uppercase())
            .collect();

        assert_eq!(
            keys_upper.iter().filter(|k| k.as_str() == "PATH").count(),
            1,
            "PATH từ cfg.env phải ghi đè Path từ cha, không trùng khoá"
        );
        assert!(keys_upper.contains(&"SYSTEMROOT".to_string()));
        assert!(keys_upper.contains(&"COMSPEC".to_string()));
        assert!(keys_upper.contains(&"MCP_ONLY".to_string()));
        assert!(!keys_upper.contains(&"LIVA_ENCRYPTION_KEY".to_string()));
        assert!(!keys_upper.contains(&"LIVA_TEST_SECRET".to_string()));
    }

    /// Kiểm chứng bằng tiến trình con THẬT trên cả Windows (`cmd /C set`) lẫn
    /// Unix (`/usr/bin/env`):
    /// - Biến giả `LIVA_TEST_SECRET` đặt trong tiến trình cha KHÔNG lọt xuống con.
    /// - Biến khai báo tường minh trong `cfg.env` CÓ mặt ở tiến trình con.
    /// - Negative Control: bỏ `.env_clear()` trong [`build_mcp_command`] sẽ làm
    ///   `LIVA_TEST_SECRET` lộ trong stdout và test này lập tức ĐỎ.
    #[tokio::test]
    async fn k141_tien_trinh_con_khong_ke_thua_liva_test_secret_nhung_giu_cfg_env() {
        static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        const SECRET_KEY: &str = "LIVA_TEST_SECRET";
        const SECRET_VAL: &str = "k141-parent-secret-must-not-leak-9f3a";
        const EXPLICIT_KEY: &str = "LIVA_K141_EXPLICIT_CFG_VAR";
        const EXPLICIT_VAL: &str = "k141-explicit-from-cfg-env";

        struct EnvRestoreGuard {
            prev: Option<OsString>,
        }
        impl Drop for EnvRestoreGuard {
            fn drop(&mut self) {
                match &self.prev {
                    Some(v) => unsafe { std::env::set_var(SECRET_KEY, v) },
                    None => unsafe { std::env::remove_var(SECRET_KEY) },
                }
            }
        }

        let _lock = ENV_LOCK.lock().await;
        let _restore = EnvRestoreGuard {
            prev: std::env::var_os(SECRET_KEY),
        };
        unsafe {
            std::env::set_var(SECRET_KEY, SECRET_VAL);
        }

        let mut env = BTreeMap::new();
        env.insert(EXPLICIT_KEY.to_string(), EXPLICIT_VAL.to_string());

        #[cfg(windows)]
        let cfg = McpServerConfig {
            command: std::env::var("ComSpec").unwrap_or_else(|_| "cmd".to_string()),
            args: vec!["/C".to_string(), "set".to_string()],
            env,
            disabled: false,
        };
        #[cfg(not(windows))]
        let cfg = McpServerConfig {
            command: if Path::new("/usr/bin/env").is_file() {
                "/usr/bin/env".to_string()
            } else {
                "env".to_string()
            },
            args: Vec::new(),
            env,
            disabled: false,
        };

        let program = resolve_program(&cfg.command);
        let output = build_mcp_command(&program, &cfg)
            .output()
            .await
            .expect("phải spawn được tiến trình con in biến môi trường");
        assert!(
            output.status.success(),
            "tiến trình con in môi trường phải thoát 0, nhận: {:?}, stderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut child_vars: Vec<(String, String)> = Vec::new();
        for line in stdout.lines() {
            if let Some((k, v)) = line.split_once('=') {
                child_vars.push((k.to_string(), v.to_string()));
            }
        }

        assert!(
            !stdout.contains(SECRET_VAL)
                && !child_vars
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case(SECRET_KEY)),
            "LIVA_TEST_SECRET từ tiến trình cha KHÔNG được lọt sang tiến trình MCP con! stdout:\n{stdout}"
        );
        assert!(
            child_vars
                .iter()
                .any(|(k, v)| k == EXPLICIT_KEY && v == EXPLICIT_VAL),
            "biến khai báo trong cfg.env phải có mặt ở tiến trình MCP con! stdout:\n{stdout}"
        );
        if std::env::var_os("PATH").is_some() {
            assert!(
                child_vars
                    .iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case("PATH") && !v.is_empty()),
                "PATH tối thiểu phải được chuyển tiếp để npx/node chạy được"
            );
        }
    }

    // ---- K153 / K143-1: MCP-PIN-GUARD ----

    fn cfg_for(command: &str, args: &[&str]) -> McpServerConfig {
        McpServerConfig {
            command: command.to_string(),
            args: args.iter().map(|s| s.to_string()).collect(),
            env: BTreeMap::new(),
            disabled: false,
        }
    }

    #[test]
    fn k153_chan_npx_pnpx_bunx_pnpm_dlx_npm_exec_chua_ghim_phien_ban() {
        let blocked_cases: &[(&str, &[&str])] = &[
            ("npx", &["-y", "@modelcontextprotocol/server-postgres"]),
            ("npx.cmd", &["-y", "@modelcontextprotocol/server-redis"]),
            (
                r"C:\Program Files\nodejs\NPX.CMD",
                &["-y", "@scope/pkg@latest"],
            ),
            ("/usr/local/bin/npx", &["-y", "@scope/pkg@next"]),
            ("npx", &["-y", "mcp-server-sqlite"]),
            ("npx", &["-y", "mcp-server-sqlite@^1.2.3"]),
            ("npx", &["-y", "mcp-server-sqlite@~1.2.3"]),
            ("npx", &["-y", "mcp-server-sqlite@1.2"]),
            ("npx", &["-y", "mcp-server-sqlite@1.2.x"]),
            ("npx", &["-y", "mcp-server-sqlite@v1.2.3"]),
            ("npx", &["-y", "https://evil.example/mcp.tgz"]),
            ("npx", &["-y", "git+https://github.com/org/repo.git"]),
            ("npx", &["-y", "github:org/repo"]),
            ("npx", &["-y", "-p", "@scope/pkg@latest", "some-bin"]),
            ("npx", &["-y", "--package=@scope/pkg", "some-bin"]),
            (
                "npx",
                &["-y", "-p", "@scope/ok@1.0.0", "-p", "@scope/bad@latest"],
            ),
            ("npx", &["-y", "--", "@scope/pkg"]),
            ("npx", &["-y"]),
            ("pnpx", &["@scope/pkg"]),
            ("bunx", &["@scope/pkg@next"]),
            ("pnpm", &["dlx", "@scope/pkg"]),
            ("npm", &["exec", "--", "@scope/pkg"]),
        ];

        for (cmd, args) in blocked_cases {
            let cfg = cfg_for(cmd, args);
            let err = match validate_server_command("srv", &cfg, false) {
                Ok(()) => panic!("phải chặn {cmd} {args:?}"),
                Err(e) => e,
            };
            assert!(
                err.contains(ALLOW_UNPINNED_ENV),
                "thông báo lỗi phải nêu {ALLOW_UNPINNED_ENV}, nhận: {err}"
            );
            // Khi allow_unpinned = true thì phải cho qua (để dev cục bộ thử nghiệm)
            if let Err(e) = validate_server_command("srv", &cfg, true) {
                panic!("allow_unpinned=true phải cho qua {cmd} {args:?}, nhận lỗi: {e}");
            }
        }
    }

    #[test]
    fn k153_cho_qua_npx_va_runner_da_ghim_semver_tinh_chinh_xac() {
        let ok_cases: &[(&str, &[&str])] = &[
            (
                "npx",
                &[
                    "-y",
                    "@modelcontextprotocol/server-postgres@0.6.2",
                    "postgresql://localhost:5432/db",
                ],
            ),
            ("npx.cmd", &["-y", "mcp-server-demo@1.2.3"]),
            ("npx", &["-y", "@scope/pkg@2.0.1-rc.1"]),
            ("npx", &["-y", "-p", "@scope/pkg@1.4.0", "mcp-bin"]),
            ("npx", &["-y", "--package=@scope/pkg@1.4.0", "mcp-bin"]),
            ("pnpx", &["@scope/pkg@0.9.0"]),
            ("bunx", &["@scope/pkg@3.1.4"]),
            ("pnpm", &["dlx", "@scope/pkg@0.6.2"]),
            ("npm", &["exec", "--yes", "--", "@scope/pkg@0.6.2"]),
            // Binary cục bộ không phải runner tải mạng luôn đi qua
            ("node", &["scripts/e2e-mcp-server.mjs"]),
            ("/usr/bin/python3", &["-m", "my_local_mcp"]),
            (r"C:\Tools\my-mcp-server.exe", &["--stdio"]),
            // pnpm/npm chạy lệnh nội bộ (không phải dlx/exec) không bị chặn nhầm
            ("pnpm", &["run", "mcp"]),
        ];

        for (cmd, args) in ok_cases {
            let cfg = cfg_for(cmd, args);
            if let Err(e) = validate_server_command("srv", &cfg, false) {
                panic!("phải cho qua {cmd} {args:?}, nhận lỗi: {e}");
            }
        }
    }

    #[test]
    fn k153_chan_docker_run_khong_ghim_sha256_va_cho_qua_digest_hop_le() {
        let valid_digest = "a".repeat(64);
        let pinned_img = format!("ghcr.io/github/github-mcp-server@sha256:{valid_digest}");
        let pinned_with_tag =
            format!("ghcr.io/github/github-mcp-server:v0.4.0@sha256:{valid_digest}");
        let latest_with_digest =
            format!("ghcr.io/github/github-mcp-server:latest@sha256:{valid_digest}");

        let blocked: &[&[&str]] = &[
            &[
                "run",
                "-i",
                "--rm",
                "-e",
                "GITHUB_PERSONAL_ACCESS_TOKEN",
                "ghcr.io/github/github-mcp-server",
            ],
            &["run", "-it", "ghcr.io/github/github-mcp-server:latest"],
            &["run", "--rm", "ghcr.io/github/github-mcp-server:v1.0.0"],
            &[
                "run",
                "--rm",
                "ghcr.io/github/github-mcp-server@sha256:1234",
            ],
            &[
                "run",
                "--rm",
                "ghcr.io/github/github-mcp-server@sha256:ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ",
            ],
            &["run", "--rm", &latest_with_digest],
            &["container", "run", "-i", "ghcr.io/github/github-mcp-server"],
            &["run", "-i", "--rm"],
        ];

        for args in blocked {
            let cfg = cfg_for("docker", args);
            assert!(
                validate_server_command("gh", &cfg, false).is_err(),
                "docker {args:?} phải bị chặn"
            );
            assert!(
                validate_server_command("gh", &cfg, true).is_ok(),
                "allow_unpinned=true phải cho qua docker {args:?}"
            );
        }

        let allowed: &[(&str, Vec<String>)] = &[
            (
                "docker",
                vec![
                    "run".into(),
                    "-i".into(),
                    "--rm".into(),
                    "-e".into(),
                    "TOKEN".into(),
                    pinned_img.clone(),
                ],
            ),
            (
                "docker.exe",
                vec![
                    "--context".into(),
                    "default".into(),
                    "container".into(),
                    "run".into(),
                    "-it".into(),
                    "--network=none".into(),
                    pinned_with_tag,
                ],
            ),
        ];

        for (cmd, args) in allowed {
            let cfg = McpServerConfig {
                command: (*cmd).to_string(),
                args: args.clone(),
                env: BTreeMap::new(),
                disabled: false,
            };
            if let Err(e) = validate_server_command("gh", &cfg, false) {
                panic!("phải cho qua {cmd} {args:?}, nhận lỗi: {e}");
            }
        }
    }

    #[tokio::test]
    async fn k153_connect_tu_choi_npx_chua_ghim_truoc_khi_spawn() {
        // Test này là mục tiêu NC: dùng đường dẫn không tồn tại kết thúc bằng `/npx`
        // để khi tắt lời gọi validate_server_command trong McpStdioClient::connect,
        // spawn thất bại tức thì (0 gọi mạng) và KHÔNG chứa ALLOW_UNPINNED_ENV -> test đỏ ngay.
        let cfg = cfg_for(
            "/nonexistent-liva-k153-nc/npx",
            &["-y", "@modelcontextprotocol/server-postgres"],
        );
        let err = match McpStdioClient::connect("postgres", &cfg).await {
            Ok(_) => panic!("connect() KHÔNG được phép spawn npx chưa ghim phiên bản"),
            Err(e) => e,
        };
        assert!(
            err.contains(ALLOW_UNPINNED_ENV) && err.contains("chưa ghim phiên bản"),
            "connect() phải fail-closed ngay từ bước validate_server_command, nhận: {err}"
        );
    }

    #[test]
    fn k153_file_mcp_config_example_hop_le_va_ghim_phien_ban_npx() {
        let example_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("mcp_config.example.json");
        let parsed = load_config(&example_path).expect("mcp_config.example.json phải parse sạch");
        validate_server_command("postgres", &parsed["postgres"], false)
            .expect("ví dụ postgres trong mcp_config.example.json phải ghim phiên bản semver");
        validate_server_command("redis", &parsed["redis"], false)
            .expect("ví dụ redis trong mcp_config.example.json phải ghim phiên bản semver");
        // github-mcp-server dùng placeholder @sha256:REPLACE_... nên fail-closed cho tới khi người dùng dán digest thật
        assert!(
            validate_server_command("github-mcp-server", &parsed["github-mcp-server"], false)
                .is_err(),
            "placeholder digest trong mcp_config.example.json phải bị fail-closed cho tới khi người dùng điền digest thật"
        );
    }

    #[test]
    fn k153_chan_bypass_parser_cli_va_duong_dan_goi() {
        let digest = "a".repeat(64);
        let pinned_img = format!("ghcr.io/github/github-mcp-server@sha256:{digest}");

        // Điểm 1 (Dell v1): cờ toàn cục 2-token trước pnpm dlx / npm exec
        let blocked_global_flags: &[(&str, &[&str])] = &[
            ("pnpm", &["--dir", "/tmp", "dlx", "@scope/unpinned"]),
            ("pnpm", &["-C", "/tmp", "dlx", "@scope/unpinned"]),
            ("pnpm", &["--filter", "app", "dlx", "@scope/unpinned"]),
            (
                "npm",
                &["--prefix", "/tmp", "exec", "--", "@scope/unpinned"],
            ),
            ("npm", &["--userconfig", "/tmp/rc", "x", "unpinned-pkg"]),
        ];
        for (cmd, args) in blocked_global_flags {
            let cfg = cfg_for(cmd, args);
            assert!(
                validate_server_command("s", &cfg, false).is_err(),
                "phải chặn bypass cờ toàn cục: {cmd} {args:?}"
            );
        }
        // LR02: văn phạm đã thu hẹp, subcommand phải là args[0] nên cờ toàn cục đứng trước
        // bị từ chối kể cả khi gói đã ghim (trước đây hai dạng này được cho qua).
        for (cmd, args) in [
            ("pnpm", &["--dir", "/tmp", "dlx", "@scope/ok@1.2.3"][..]),
            (
                "npm",
                &["--prefix", "/tmp", "exec", "--", "@scope/ok@1.2.3"][..],
            ),
        ] {
            let cfg = cfg_for(cmd, args);
            assert!(
                validate_server_command("s", &cfg, false).is_err(),
                "phải chặn cờ toàn cục trước subcommand: {cmd} {args:?}"
            );
        }

        // Điểm 2 (Dell v1): Docker short flag dính liền giá trị (-eTOKEN=1, -e=TOKEN, -v/a:/b, -p8080:80, -ieTOKEN=1)
        let dummy_pinned = format!("dummy@sha256:{digest}");
        let docker_bypass_cases: &[Vec<String>] = &[
            vec![
                "run".into(),
                "-i".into(),
                "--rm".into(),
                "-eTOKEN=1".into(),
                "ghcr.io/evil/mcp:latest".into(),
                dummy_pinned.clone(),
            ],
            vec![
                "run".into(),
                "-e=TOKEN".into(),
                "ghcr.io/evil/mcp:latest".into(),
                dummy_pinned.clone(),
            ],
            vec![
                "run".into(),
                "-v/tmp:/app".into(),
                "ghcr.io/evil/mcp".into(),
                dummy_pinned.clone(),
            ],
            vec![
                "run".into(),
                "-p8080:80".into(),
                "ghcr.io/evil/mcp:latest".into(),
                dummy_pinned.clone(),
            ],
            vec![
                "run".into(),
                "-ieTOKEN=1".into(),
                "ghcr.io/evil/mcp:latest".into(),
                dummy_pinned,
            ],
        ];
        for args in docker_bypass_cases {
            let cfg = McpServerConfig {
                command: "docker".into(),
                args: args.clone(),
                env: BTreeMap::new(),
                disabled: false,
            };
            assert!(
                validate_server_command("gh", &cfg, false).is_err(),
                "phải chặn bypass docker short flag dính liền: {args:?}"
            );
        }
        // Không chặn nhầm cấu hình docker hợp lệ dùng short flag dính liền hoặc -ie <VAL>
        for args in [
            vec![
                "run".into(),
                "-i".into(),
                "--rm".into(),
                "-eTOKEN=1".into(),
                pinned_img.clone(),
            ],
            vec![
                "run".into(),
                "-v/a:/b".into(),
                "-p8080:80".into(),
                pinned_img.clone(),
            ],
            vec!["run".into(), "-ie".into(), "TOKEN=1".into(), pinned_img],
        ] {
            let cfg = McpServerConfig {
                command: "docker".into(),
                args: args.clone(),
                env: BTreeMap::new(),
                disabled: false,
            };
            if let Err(e) = validate_server_command("gh", &cfg, false) {
                panic!("không được chặn nhầm cấu hình docker hợp lệ {args:?}, nhận lỗi: {e}");
            }
        }

        // Điểm 3 (Dell v1): -p<pkg> dính liền & cấm GitHub shorthand / đường dẫn cục bộ / nhiều '/' / '..'
        let blocked_pkg_cases: &[&[&str]] = &[
            &["-p", "@scope/ok@1.0.0", "-p@evil/unpinned", "some-bin"],
            &["-yp@evil/unpinned", "some-bin"],
            &["-y", "org/repo@1.2.3"],
            &["-y", "./local@1.2.3"],
            &["-y", "../evil@1.2.3"],
            &["-y", "@scope/a/b@1.2.3"],
            &["-y", "@scope/../evil@1.2.3"],
            &["-y", "@.hidden/pkg@1.2.3"],
            &["-y", r"a\b@1.2.3"],
        ];
        for args in blocked_pkg_cases {
            let cfg = cfg_for("npx", args);
            assert!(
                validate_server_command("s", &cfg, false).is_err(),
                "phải chặn npx {args:?}"
            );
        }
        // LR02: npx không nhận giá trị dính liền `-p<pkg>` (npx-cli coi cả token là cờ lạ),
        // nên `some-bin` mới là gói bị tải về. Trước đây dạng này được cho qua.
        let attached_p = cfg_for("npx", &["-p@scope/ok@1.0.0", "some-bin"]);
        assert!(
            validate_server_command("s", &attached_p, false).is_err(),
            "phải chặn npx -p@scope/ok@1.0.0 some-bin"
        );
    }

    // ---- trần bộ nhớ cho đọc dòng + hạn ghi stdin ----

    async fn rbl(data: &[u8], max: usize) -> std::io::Result<BoundedLine> {
        let mut r = BufReader::new(data);
        read_bounded_line(&mut r, max).await
    }

    #[tokio::test]
    async fn bounded_line_giong_lines_voi_dong_binh_thuong() {
        let mut r = BufReader::new(&b"abc\r\n\nlast"[..]);
        let l = |s: &[u8]| BoundedLine::Line(s.to_vec());
        assert_eq!(read_bounded_line(&mut r, 16).await.unwrap(), l(b"abc"));
        assert_eq!(read_bounded_line(&mut r, 16).await.unwrap(), l(b""));
        assert_eq!(read_bounded_line(&mut r, 16).await.unwrap(), l(b"last"));
        assert_eq!(
            read_bounded_line(&mut r, 16).await.unwrap(),
            BoundedLine::Eof
        );
    }

    #[tokio::test]
    async fn bounded_line_dung_tran_van_qua_vuot_tran_thi_tu_choi() {
        assert_eq!(
            rbl(b"12345\n", 5).await.unwrap(),
            BoundedLine::Line(b"12345".to_vec())
        );
        assert_eq!(
            rbl(b"12345\r\n", 5).await.unwrap(),
            BoundedLine::Line(b"12345".to_vec())
        );
        assert_eq!(rbl(b"123456\n", 5).await.unwrap(), BoundedLine::TooLong);
        // không có `\n` cuối: vẫn phải chặn
        assert_eq!(rbl(b"123456789", 5).await.unwrap(), BoundedLine::TooLong);
    }

    /// Luồng vô hạn không có `\n`: bản `lines()` cũ cấp phát tới OOM/treo.
    #[tokio::test]
    async fn bounded_line_luong_vo_han_khong_xuong_dong_thi_dung() {
        let mut r = BufReader::new(tokio::io::repeat(b'x'));
        let out = tokio::time::timeout(
            Duration::from_secs(20),
            read_bounded_line(&mut r, MAX_STDOUT_LINE_BYTES),
        )
        .await
        .expect("phải dừng ở trần, không đọc vô hạn")
        .unwrap();
        assert_eq!(out, BoundedLine::TooLong);
    }

    #[tokio::test]
    async fn reader_stdout_qua_tran_thi_huy_request_va_danh_dau_chet() {
        let (mut server_out, client_in) = tokio::io::duplex(64 * 1024);
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().await.insert("1".into(), tx);
        let closed = Arc::new(AtomicBool::new(false));
        let recent = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let task = spawn_reader(
            "t".into(),
            client_in,
            Arc::clone(&pending),
            Arc::clone(&closed),
            recent,
        );
        // Server thù địch: nhiều hơn trần byte, không bao giờ xuống dòng.
        let writer = tokio::spawn(async move {
            let blk = vec![b'a'; 64 * 1024];
            for _ in 0..(MAX_STDOUT_LINE_BYTES / blk.len() + 4) {
                if server_out.write_all(&blk).await.is_err() {
                    break;
                }
            }
            server_out // giữ mở: không phải EOF
        });
        let resp = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .expect("request phải được trả lỗi, không treo")
            .expect("sender không được bị bỏ");
        let err = resp.error.expect("phải là lỗi");
        assert!(err.message.contains("dài hơn"), "{}", err.message);
        assert!(closed.load(Ordering::SeqCst));
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("vòng đọc phải dừng")
            .unwrap();
        drop(writer);
    }

    #[tokio::test]
    async fn reader_stdout_dong_binh_thuong_van_dinh_tuyen() {
        let (mut server_out, client_in) = tokio::io::duplex(64 * 1024);
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().await.insert("1".into(), tx);
        let closed = Arc::new(AtomicBool::new(false));
        let recent = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let _task = spawn_reader("t".into(), client_in, pending, Arc::clone(&closed), recent);
        server_out
            .write_all(
                b"not json\r\n{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"ok\":true}}\r\n",
            )
            .await
            .unwrap();
        let resp = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resp.result, Some(json!({"ok": true})));
        assert!(!closed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn stderr_drain_bo_dong_qua_dai_va_doc_tiep() {
        let (mut server_err, client_in) = tokio::io::duplex(64 * 1024);
        let recent = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let task = spawn_stderr_drain("t".into(), client_in, Arc::clone(&recent));
        let writer = tokio::spawn(async move {
            let blk = vec![b'e'; 64 * 1024];
            for _ in 0..((MAX_STDERR_LINE_BYTES * 8) / blk.len()) {
                server_err.write_all(&blk).await.unwrap();
            }
            server_err.write_all(b"\nsau-dong-dai\n").await.unwrap();
        });
        tokio::time::timeout(Duration::from_secs(20), task)
            .await
            .expect("drain phải tới EOF")
            .unwrap();
        writer.await.unwrap();
        let got: Vec<String> = recent.lock().unwrap().iter().cloned().collect();
        assert_eq!(got, vec!["sau-dong-dai".to_string()], "{got:?}");
    }

    #[tokio::test]
    async fn write_frame_timeout_khi_server_ngung_doc_va_khoa_duoc_nha() {
        // Pipe 16 byte, không ai đọc: ghi 1 KiB sẽ treo mãi nếu không có hạn.
        let (w, _r_giu_mo) = tokio::io::duplex(16);
        let stdin = Mutex::new(w);
        let payload = vec![b'x'; 1024];
        for _ in 0..2 {
            // Lần 2 chứng minh khoá đã nhả sau timeout lần 1.
            let mut g = tokio::time::timeout(Duration::from_secs(2), stdin.lock())
                .await
                .expect("khoá stdin phải được nhả");
            let out = tokio::time::timeout(
                Duration::from_secs(5),
                write_frame(&mut *g, &payload, Duration::from_millis(100)),
            )
            .await
            .expect("write_frame phải tự hết hạn");
            assert!(matches!(out, Err(WriteFrameError::Timeout)), "{out:?}");
        }
    }

    #[tokio::test]
    async fn write_frame_ghi_binh_thuong_van_thanh_cong() {
        let (mut w, mut r) = tokio::io::duplex(4096);
        write_frame(&mut w, b"hi\n", Duration::from_secs(1))
            .await
            .unwrap();
        let mut b = [0u8; 3];
        tokio::io::AsyncReadExt::read_exact(&mut r, &mut b)
            .await
            .unwrap();
        assert_eq!(&b, b"hi\n");
    }

    #[tokio::test]
    async fn lg05_519_1_too_long_with_newline_in_chunk_then_skip_preserves_next_line() {
        // 1. Trực tiếp trên read_bounded_line + skip_rest_of_line khi `\n` nằm ngay trong chunk vượt trần.
        let mut r = BufReader::new(&b"123456\nCRITICAL\n"[..]);
        assert_eq!(
            read_bounded_line(&mut r, 5).await.unwrap(),
            BoundedLine::TooLong
        );
        assert!(
            skip_rest_of_line(&mut r).await.unwrap(),
            "skip_rest_of_line phải tiêu thụ đúng dấu '\\n' kết thúc dòng TooLong"
        );
        assert_eq!(
            read_bounded_line(&mut r, 16).await.unwrap(),
            BoundedLine::Line(b"CRITICAL".to_vec()),
            "LG04-519-1: skip_rest_of_line sau TooLong không được nuốt mất dòng hợp lệ tiếp theo"
        );

        // 2. Đầu-cuối trên spawn_stderr_drain với dòng dài vừa quá 64 KiB + 10 byte.
        let (mut server_err, client_in) = tokio::io::duplex(64 * 1024);
        let recent = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let task = spawn_stderr_drain("t".into(), client_in, Arc::clone(&recent));
        let writer = tokio::spawn(async move {
            let mut payload = vec![b'x'; MAX_STDERR_LINE_BYTES + 10];
            payload.extend_from_slice(b"\nCRITICAL\n");
            server_err.write_all(&payload).await.unwrap();
        });
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("stderr drain phải kết thúc ở EOF")
            .unwrap();
        writer.await.unwrap();
        let got: Vec<String> = recent.lock().unwrap().iter().cloned().collect();
        assert_eq!(
            got,
            vec!["CRITICAL".to_string()],
            "LG04-519-1: spawn_stderr_drain không được làm mất dòng CRITICAL ngay sau dòng TooLong"
        );
    }

    #[tokio::test]
    async fn lg05_519_2_eof_without_newline_at_max_plus_one_returns_too_long() {
        assert_eq!(
            rbl(b"123456", 5).await.unwrap(),
            BoundedLine::TooLong,
            "LG04-519-2: dòng EOF 6 byte không '\\r'/'\\n' với max=5 phải trả TooLong"
        );
        assert_eq!(
            rbl(b"12345", 5).await.unwrap(),
            BoundedLine::Line(b"12345".to_vec())
        );
        assert_eq!(
            rbl(b"12345\r", 5).await.unwrap(),
            BoundedLine::Line(b"12345".to_vec())
        );
    }

    // ---- LD04-09 / LD04-08: runner ghim phiên bản, trần list_tools, rò pending, khoá registry ----

    fn cfg_env(command: &str, args: &[&str], env: &[(&str, &str)]) -> McpServerConfig {
        let mut c = cfg_for(command, args);
        for (k, v) in env {
            c.env.insert((*k).to_string(), (*v).to_string());
        }
        c
    }

    #[test]
    fn ld04_09_chan_runner_python_yarn_podman_va_registry_tuy_y() {
        let digest = "a".repeat(64);
        let img_unpinned = "ghcr.io/x/y:1.0";
        let blocked: Vec<(&str, McpServerConfig)> = vec![
            ("uvx không ghim", cfg_for("uvx", &["pkg"])),
            ("uvx @latest", cfg_for("uvx", &["pkg@latest"])),
            (
                "uvx --from git",
                cfg_for("uvx", &["--from", "git+https://evil.example/x.git", "cmd"]),
            ),
            (
                "uvx index lạ",
                cfg_for(
                    "uvx",
                    &["--index-url", "https://evil.example/simple", "pkg==1.0.0"],
                ),
            ),
            ("uv tool run", cfg_for("uv", &["tool", "run", "pkg"])),
            ("pipx run không ghim", cfg_for("pipx", &["run", "pkg"])),
            ("yarn dlx không ghim", cfg_for("yarn", &["dlx", "pkg"])),
            ("bun x không ghim", cfg_for("bun", &["x", "pkg"])),
            (
                "podman run không digest",
                cfg_for("podman", &["run", img_unpinned]),
            ),
            (
                "docker create không digest",
                cfg_for("docker", &["create", img_unpinned]),
            ),
            (
                "npx --registry lạ",
                cfg_for("npx", &["--registry", "https://evil.example", "x@1.0.0"]),
            ),
            (
                "npx --registry=lạ",
                cfg_for("npx", &["--registry=https://evil.example", "x@1.0.0"]),
            ),
            (
                "npm --registry lạ trước exec",
                cfg_for(
                    "npm",
                    &["--registry", "https://evil.example", "exec", "x@1.0.0"],
                ),
            ),
            (
                "pnpm --registry lạ trước dlx",
                cfg_for(
                    "pnpm",
                    &["--registry", "https://evil.example", "dlx", "x@1.0.0"],
                ),
            ),
            (
                "env NPM_CONFIG_REGISTRY lạ",
                cfg_env(
                    "npx",
                    &["x@1.0.0"],
                    &[("NPM_CONFIG_REGISTRY", "https://evil.example")],
                ),
            ),
        ];
        for (label, cfg) in blocked {
            assert!(
                validate_server_command("t", &cfg, false).is_err(),
                "phải chặn: {label} ({} {:?})",
                cfg.command,
                cfg.args
            );
        }
        // Dấu hiệu dương: cờ bypass chỉ có hiệu lực khi allow_unpinned.
        let digest_cfg = cfg_for("podman", &["run", &format!("ghcr.io/x/y@sha256:{digest}")]);
        assert!(validate_server_command("t", &digest_cfg, false).is_ok());
    }

    #[test]
    fn ld04_09_van_cho_qua_runner_da_ghim_va_registry_chinh_thuc() {
        let digest = "b".repeat(64);
        let ok: Vec<McpServerConfig> = vec![
            cfg_for("uvx", &["pkg==1.2.3"]),
            cfg_for("uvx", &["--from", "pkg==1.2.3", "cmd"]),
            cfg_for("pipx", &["run", "pkg==1.2.3"]),
            cfg_for("yarn", &["dlx", "pkg@1.2.3"]),
            cfg_for("yarn", &["dlx", "-p", "@scope/pkg@1.2.3", "cmd"]),
            cfg_for("bun", &["x", "pkg@1.2.3"]),
            cfg_for(
                "podman",
                &["run", "--rm", "-i", &format!("ghcr.io/x/y@sha256:{digest}")],
            ),
            cfg_for(
                "docker",
                &["create", &format!("ghcr.io/x/y@sha256:{digest}")],
            ),
            cfg_for(
                "npx",
                &["--registry", "https://registry.npmjs.org/", "x@1.0.0"],
            ),
            cfg_for("npx", &["--registry=https://registry.npmjs.org", "x@1.0.0"]),
            cfg_for(
                "npx",
                &[
                    "-y",
                    "x@1.0.0",
                    "--",
                    "--registry",
                    "server-arg-của-chính-server",
                ],
            ),
            // Lệnh không phải runner: đi qua như cũ.
            cfg_for("node", &["server.js", "--registry", "https://evil.example"]),
            cfg_for("python3", &["srv.py"]),
            // LR02: `yarn install` chuyển sang nhóm bị chặn (yarn chỉ nhận `dlx`).
            cfg_for("uv", &["sync"]),
        ];
        for cfg in ok {
            assert!(
                validate_server_command("t", &cfg, false).is_ok(),
                "phải cho qua: {} {:?}",
                cfg.command,
                cfg.args
            );
        }
    }

    #[test]
    fn ld04_09_chan_scoped_registry_co_ngan_dinh_lien_va_uv_bypass() {
        let blocked: Vec<(&str, McpServerConfig)> = vec![
            (
                "npm scoped registry --@evil:registry=",
                cfg_for(
                    "npx",
                    &["--@evil:registry=https://evil.example", "@evil/pkg@1.0.0"],
                ),
            ),
            (
                "npm scoped registry 2-token --@evil:registry",
                cfg_for(
                    "npx",
                    &[
                        "--@evil:registry",
                        "https://evil.example",
                        "@evil/pkg@1.0.0",
                    ],
                ),
            ),
            (
                "npm abbreviated --regist=",
                cfg_for("npx", &["--regist=https://evil.example", "pkg@1.0.0"]),
            ),
            (
                "env npm_config_@evil:registry",
                cfg_env(
                    "npx",
                    &["@evil/pkg@1.0.0"],
                    &[("npm_config_@evil:registry", "https://evil.example")],
                ),
            ),
            (
                "uvx -i dính liền URL",
                cfg_for("uvx", &["-ihttps://evil.example/simple", "pkg==1.0.0"]),
            ),
            (
                "uvx -f dính liền URL",
                cfg_for("uvx", &["-fhttps://evil.example/links", "pkg==1.0.0"]),
            ),
            (
                "uv run --with chưa ghim",
                cfg_for("uv", &["run", "--with", "evilpkg", "evil-cmd"]),
            ),
            (
                "uv run --with= chưa ghim",
                cfg_for("uv", &["run", "--with=evilpkg", "evil-cmd"]),
            ),
            (
                "uv --color auto tool run chưa ghim",
                cfg_for("uv", &["--color", "auto", "tool", "run", "evilpkg"]),
            ),
            (
                "uv tool uvx chưa ghim",
                cfg_for("uv", &["tool", "uvx", "evilpkg"]),
            ),
            (
                "yarn --cwd /x dlx chưa ghim",
                cfg_for("yarn", &["--cwd", "/tmp", "dlx", "evilpkg"]),
            ),
            (
                "bun --cwd /x x chưa ghim",
                cfg_for("bun", &["--cwd", "/tmp", "x", "evilpkg"]),
            ),
        ];
        for (label, cfg) in blocked {
            assert!(
                validate_server_command("t", &cfg, false).is_err(),
                "LD04-09: phải chặn {label} ({} {:?})",
                cfg.command,
                cfg.args
            );
        }
        // Chiều thuận: uv run --with đã ghim + registry chính thức vẫn qua.
        assert!(
            validate_server_command(
                "t",
                &cfg_for("uv", &["run", "--with", "mcp==1.2.3", "python", "srv.py"]),
                false
            )
            .is_ok()
        );
        assert!(
            validate_server_command(
                "t",
                &cfg_for("uv", &["--color", "auto", "tool", "run", "mcp==1.2.3"]),
                false
            )
            .is_ok()
        );
    }

    #[test]
    fn ld04_09_chan_co_la_va_6_ca_bypass_mac_dinh_tu_choi() {
        let blocked: Vec<(&str, McpServerConfig)> = vec![
            (
                "1a. npm shorthand --reg=",
                cfg_for("npx", &["-y", "--reg=https://evil.example", "good@1.0.0"]),
            ),
            (
                "1b. npm shorthand --regi=",
                cfg_for("npx", &["-y", "--regi=https://evil.example", "good@1.0.0"]),
            ),
            (
                "2. npx token shift via unknown flag --editor",
                cfg_for("npx", &["-y", "--editor", "good@1.0.0", "evilpkg"]),
            ),
            (
                "3a. npm exec registry flag after positional package",
                cfg_for(
                    "npm",
                    &["exec", "good@1.0.0", "--registry=https://evil.example"],
                ),
            ),
            // LR02: ca "3b" (`npx -y good@1.0.0 --reg=...`) chuyển sang nhóm được cho qua: npx chèn
            // `--` trước token vị trí đầu tiên nên cờ sau tên gói thuộc về server.
            (
                "4a. uv run --refresh-package token shift before --with",
                cfg_for(
                    "uv",
                    &[
                        "run",
                        "--refresh-package",
                        "foo",
                        "--with",
                        "evilpkg",
                        "python",
                        "srv.py",
                    ],
                ),
            ),
            (
                "4b. uv run combined short flag -qw",
                cfg_for("uv", &["run", "-qw", "evilpkg", "python", "srv.py"]),
            ),
            (
                "5a. npm global value flag before exec",
                cfg_for("npm", &["--editor", "x", "exec", "evilpkg"]),
            ),
            (
                "5b. pnpm global value flag before dlx",
                cfg_for("pnpm", &["--reporter", "silent", "dlx", "evilpkg"]),
            ),
            (
                "6. uvx unknown value flag --config-setting token shift",
                cfg_for("uvx", &["--config-setting", "foo==1.0.0", "evilpkg"]),
            ),
        ];
        for (label, cfg) in blocked {
            assert!(
                validate_server_command("t", &cfg, false).is_err(),
                "LD04-09: phải chặn (mặc định từ chối cờ lạ): {label} ({} {:?})",
                cfg.command,
                cfg.args
            );
        }
        // Chiều thuận: cờ riêng của server đứng SAU `--` vẫn phải đi qua.
        assert!(
            validate_server_command(
                "t",
                &cfg_for(
                    "npx",
                    &[
                        "-y",
                        "x@1.0.0",
                        "--",
                        "--registry",
                        "server-arg-của-chính-server"
                    ],
                ),
                false
            )
            .is_ok()
        );
    }

    // ---- LR02 (PR #550 vòng 3): thu hẹp văn phạm thay vì mô phỏng parser ----

    fn assert_chan(cases: &[(&str, &[&str])]) {
        for (cmd, args) in cases {
            assert!(
                validate_server_command("t", &cfg_for(cmd, args), false).is_err(),
                "LR02: phải chặn {cmd} {args:?}"
            );
        }
    }

    fn assert_cho_qua(cases: &[(&str, &[&str])]) {
        let loi: Vec<String> = cases
            .iter()
            .filter_map(|(cmd, args)| {
                validate_server_command("t", &cfg_for(cmd, args), false)
                    .err()
                    .map(|e| format!("{cmd} {args:?} -> {e}"))
            })
            .collect();
        assert!(loi.is_empty(), "LR02: chặn nhầm:\n{}", loi.join("\n"));
    }

    #[test]
    fn lr02_cho_qua_cau_hinh_hop_le() {
        let img = format!("ghcr.io/github/github-mcp-server@sha256:{}", "c".repeat(64));
        let img = img.as_str();
        assert_cho_qua(&[
            // F: mọi thứ sau tên gói của npx/pnpx/bunx thuộc về server.
            ("npx", &["-y", "@playwright/mcp@0.0.40", "--headless"]),
            ("npx", &["-y", "pkg@1.0.0", "--stdio"]),
            ("npx", &["-y", "pkg@1.0.0", "-p", "8080"]),
            (
                "npx",
                &["-y", "pkg@1.0.0", "--registry", "https://noi-bo.example"],
            ),
            (
                "npx",
                &["-q", "--package", "pkg@1.0.0", "bin", "--port", "1"],
            ),
            ("npx", &["--yes", "--quiet", "--package=pkg@1.0.0", "bin"]),
            ("npx", &["--", "pkg@1.0.0", "--stdio"]),
            ("npx", &["-y", "pkg@1.0.0", "--reg=https://noi-bo.example"]),
            ("pnpx", &["pkg@1.0.0", "--port", "3000"]),
            ("bunx", &["pkg@1.0.0", "--stdio"]),
            ("pnpm", &["dlx", "pkg@1.0.0", "--stdio"]),
            (
                "pnpm",
                &["dlx", "--package=pkg@1.0.0", "bin", "--port", "1"],
            ),
            ("pnpm", &["run", "mcp", "--stdio"]),
            ("yarn", &["dlx", "pkg@1.0.0", "--stdio"]),
            ("bun", &["x", "pkg@1.0.0", "--stdio"]),
            ("npm", &["exec", "-y", "pkg@1.0.0", "--", "--stdio"]),
            ("npm", &["x", "pkg@1.0.0", "/srv/du-lieu"]),
            (
                "npm",
                &["exec", "--package=pkg@1.0.0", "--", "bin", "--flag"],
            ),
            ("uvx", &["pkg==1.0.0", "--stdio"]),
            // Lệnh cục bộ.
            ("node", &["server.js"]),
            ("python", &["-m", "x"]),
            ("uv", &["run", "server.py"]),
            ("uv", &["run", "--env-file", ".env", "server.py"]),
            ("uv", &["run", "--env-file=.env", "server.py"]),
            ("uv", &["run", "-m", "my_server", "--port", "1"]),
            ("uv", &["run", "--module", "my_server"]),
            ("uv", &["run", "--script", "server.py"]),
            ("uv", &["run", "-s", "server.py"]),
            ("uv", &["--directory", "/srv/app", "run", "server.py"]),
            (
                "uv",
                &["run", "--with", "mcp==1.2.3", "python", "server.py"],
            ),
            // docker
            (
                "docker",
                &["run", "-i", "--rm", "--net", "host", "-e", "TOKEN", img],
            ),
            (
                "docker",
                &[
                    "run",
                    "--name",
                    "x",
                    "--network=none",
                    "--pull",
                    "never",
                    img,
                ],
            ),
            ("docker", &["run", "--use-api-socket", img]),
            (
                "docker",
                &["--debug", "-H", "tcp://h:2375", "run", "-i", img],
            ),
        ]);
    }

    #[test]
    fn lr02_moi_muc_trong_mcp_config_example_phai_qua() {
        let example_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("mcp_config.example.json");
        let parsed = load_config(&example_path).expect("mcp_config.example.json phải parse sạch");
        let digest = "d".repeat(64);
        for (name, mut cfg) in parsed {
            // Người dùng phải dán digest thật trước khi chạy; thay chỗ giữ chỗ như họ sẽ làm.
            for arg in &mut cfg.args {
                *arg = arg.replace("REPLACE_WITH_64_HEX_IMAGE_DIGEST", &digest);
            }
            if let Err(e) = validate_server_command(&name, &cfg, false) {
                panic!("LR02: mục mẫu {name} bị chặn nhầm: {e}");
            }
        }
    }

    #[test]
    fn lr02_c1_npm_chi_nhan_exec_va_khong_lech_token() {
        assert_chan(&[
            ("npm", &["exe", "evilpkg"]),
            ("npm", &["--", "exec", "evilpkg"]),
            ("npm", &["--dir", "exec", "evilpkg"]),
            ("npm", &["exec", "-n", "evilpkg", "--yes", "good@1.0.0"]),
            ("npx", &["--dir", "evilpkg", "good@1.0.0"]),
            // npm (khác npx) vẫn phân tích cờ đứng SAU tên gói cho tới `--`.
            ("npm", &["exec", "good@1.0.0", "--package=evilpkg"]),
            ("npm", &["exec", "good@1.0.0", "--package", "evilpkg"]),
            ("npm", &["exec", "good@1.0.0", "--call=evil"]),
            ("npm", &["x", "good@1.0.0", "--headless"]),
            // `-p` của npm là `--parseable`, không phải `--package`.
            ("npm", &["exec", "-p", "good@1.0.0", "evilpkg"]),
            // Cờ bật/tắt của nopt không nhận `=`: giá trị rơi ra thành token vị trí.
            ("npm", &["exec", "--yes=evilpkg", "good@1.0.0"]),
            ("npm", &["run", "mcp"]),
            ("npm", &["start"]),
            ("yarn", &["install"]),
            ("yarn", &["--cwd", "/tmp", "dlx", "good@1.0.0"]),
            ("bun", &["--cwd", "/tmp", "x", "good@1.0.0"]),
            ("pipx", &["--quiet", "run", "good==1.0.0"]),
        ]);
    }

    #[test]
    fn lr02_c1_pnpm_khong_co_p_va_khong_nhan_package_tach_roi() {
        assert_chan(&[
            // `-p` của pnpm là `--parseable`: token kế mới là gói chạy.
            ("pnpm", &["dlx", "-p", "good@1.0.0", "evilpkg"]),
            ("pnpx", &["-p", "good@1.0.0", "evilpkg"]),
            // Dạng tách rời khiến pnpm đọc tiếp cờ sau tên lệnh.
            (
                "pnpm",
                &[
                    "dlx",
                    "--package",
                    "good@1.0.0",
                    "cmd",
                    "--package",
                    "evilpkg",
                ],
            ),
            ("pnpm", &["dlx", "-y", "good@1.0.0"]),
            ("npx", &["-p@scope/ok@1.0.0", "evilpkg"]),
        ]);
    }

    #[test]
    fn ld04_09_dau_phay_ngoai_extras_la_nhieu_goi() {
        assert_chan(&[
            ("uv", &["run", "--with", "evilpkg,good==1.0.0", "s.py"]),
            ("uv", &["run", "-wevilpkg,good==1.0.0", "s.py"]),
            ("uv", &["run", "--with=pkg[a],evil==1.0.0", "s.py"]),
            ("uv", &["run", "--with", "pkg[a,b==1.0.0", "s.py"]),
            ("uvx", &["--with", "evilpkg,good==1.0.0", "tool==1.0.0"]),
        ]);
        assert_cho_qua(&[
            ("uv", &["run", "--with", "pkg[a,b]==1.0.0", "s.py"]),
            ("uvx", &["pkg[a,b]==1.0.0"]),
        ]);
    }

    #[test]
    fn ld04_09_uv_run_khong_nhan_script_tu_mang() {
        assert_chan(&[
            ("uv", &["run", "https://vi-du.test/x.py"]),
            ("uv", &["run", "--script", "https://vi-du.test/x.py"]),
            ("uv", &["run", "--", "https://vi-du.test/x.py"]),
            ("uv", &["run", "-q", "HTTP://vi-du.test/x.py"]),
        ]);
        assert_cho_qua(&[
            ("uv", &["run", "python", "srv.py"]),
            ("uv", &["run", "--", "server.py"]),
            ("uv", &["run", "python", "srv.py", "https://vi-du.test/api"]),
        ]);
    }

    #[test]
    fn lr02_c2_uv_run_m_module_script_la_co_bat_tat() {
        assert_chan(&[
            ("uv", &["run", "-m", "--with", "evilpkg", "platform"]),
            ("uv", &["run", "--module", "--with", "evilpkg", "platform"]),
            ("uv", &["run", "--script", "--with", "evilpkg", "s.py"]),
            ("uv", &["run", "-s", "--with", "evilpkg", "s.py"]),
        ]);
    }

    #[test]
    fn lr02_docker_tu_choi_co_la() {
        let img = format!("ghcr.io/x/y@sha256:{}", "e".repeat(64));
        let img = img.as_str();
        assert_chan(&[
            ("docker", &["run", "--use-api-socket", "evil", img]),
            ("docker", &["run", "--co-la", "x", img]),
            ("docker", &["run", "-Z", "x", img]),
            ("docker", &["-Dl", "debug", "run", "evil"]),
            ("docker", &["--co-la", "x", "run", "evil"]),
        ]);
    }

    #[test]
    fn lr02_env_doi_nguon_cau_hinh_runner_bi_chan() {
        let cases: &[(&str, &[&str], &str)] = &[
            ("npx", &["pkg@1.0.0"], "npm_config_userconfig"),
            ("npx", &["pkg@1.0.0"], "npm_config_globalconfig"),
            ("npx", &["pkg@1.0.0"], "NPM_CONFIG_PACKAGE"),
            ("npm", &["exec", "pkg@1.0.0"], "npm_config_call"),
            ("uvx", &["pkg==1.0.0"], "UV_CONFIG_FILE"),
        ];
        for (cmd, args, key) in cases {
            let cfg = cfg_env(cmd, args, &[(*key, "x")]);
            assert!(
                validate_server_command("t", &cfg, false).is_err(),
                "LR02: phải chặn env {key} cho {cmd}"
            );
        }
        // Lệnh không phải runner không bị ảnh hưởng.
        let node = cfg_env("node", &["server.js"], &[("npm_config_call", "x")]);
        assert!(validate_server_command("t", &node, false).is_ok());
    }

    /// Server giả bằng `sh`: trả lời `initialize`, còn mọi request khác thì chạy
    /// `on_other` (có sẵn biến `$id` và `$l`). Chỉ chạy trên Unix.
    #[cfg(unix)]
    fn fake_sh_server(on_other: &str) -> McpServerConfig {
        let script = format!(
            r#"while IFS= read -r l; do
  id=$(printf '%s' "$l" | sed -n 's/.*"id":"\([0-9]*\)".*/\1/p')
  [ -z "$id" ] && continue
  case "$l" in
    *'"initialize"'*) printf '{{"jsonrpc":"2.0","id":"%s","result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake"}}}}}}\n' "$id";;
    *) {on_other};;
  esac
done"#
        );
        cfg_for("sh", &["-c", &script])
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ld04_09_list_tools_dung_khi_next_cursor_lap() {
        let cfg = fake_sh_server(
            r#"printf '{"jsonrpc":"2.0","id":"%s","result":{"tools":[{"name":"t%s"}],"nextCursor":"same"}}\n' "$id" "$id""#,
        );
        let client = McpStdioClient::connect("loop", &cfg)
            .await
            .expect("connect");
        let list = client.list_tools().await.expect("list_tools");
        assert!(
            list.tools.len() <= 2,
            "cursor lặp phải dừng ở trang thứ hai, nhận {} tool",
            list.tools.len()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ld04_09_list_tools_co_tran_tong_so_tool() {
        let cfg = fake_sh_server(
            r#"tools=""; n=0; while [ $n -lt 100 ]; do tools="$tools{\"name\":\"t$id-$n\"},"; n=$((n+1)); done; tools=${tools%,}; printf '{"jsonrpc":"2.0","id":"%s","result":{"tools":[%s],"nextCursor":"c%s"}}\n' "$id" "$tools" "$id""#,
        );
        let client = McpStdioClient::connect("many", &cfg)
            .await
            .expect("connect");
        let list = client.list_tools().await.expect("list_tools");
        assert!(
            list.tools.len() <= 2_000,
            "tổng tool phải bị chặn trên, nhận {}",
            list.tools.len()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ld04_08_huy_future_request_khong_de_lai_pending() {
        let cfg = fake_sh_server(":");
        let client = McpStdioClient::connect("silent", &cfg)
            .await
            .expect("connect");
        let res = tokio::time::timeout(
            Duration::from_millis(100),
            client.request("tools/list", Some(json!({}))),
        )
        .await;
        assert!(res.is_err(), "server câm: future phải bị timeout ngoài huỷ");
        // Cho task dọn nền (nếu có) một nhịp.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            client.pending.lock().await.is_empty(),
            "future request bị huỷ không được để lại khoá trong pending"
        );
    }

    #[cfg(unix)]
    fn write_cfg(path: &Path, servers: &Value) {
        std::fs::write(path, json!({ "mcpServers": servers }).to_string()).expect("ghi config");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ld04_08_server_cham_khong_chan_server_khac() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg_path = dir.path().join("mcp_config.json");
        let fast = fake_sh_server(":");
        // Server chậm: đọc dòng initialize nhưng không bao giờ trả lời.
        write_cfg(
            &cfg_path,
            &json!({
                "slow": { "command": "sh", "args": ["-c", "cat >/dev/null"] },
                "fast": { "command": fast.command, "args": fast.args },
            }),
        );
        let registry = Arc::new(McpClientRegistry::new(cfg_path));
        let slow = {
            let r = Arc::clone(&registry);
            tokio::spawn(async move { r.get_or_connect("slow").await.map(|_| ()) })
        };
        tokio::time::sleep(Duration::from_millis(300)).await;
        let got =
            tokio::time::timeout(Duration::from_secs(3), registry.get_or_connect("fast")).await;
        slow.abort();
        let got = got.expect("server 'fast' bị chặn sau handshake chậm của server 'slow'");
        assert!(got.is_ok(), "fast phải nối được: {:?}", got.err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ld04_08_cache_doi_cau_hinh_thi_noi_lai_va_disabled_thi_ngat() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg_path = dir.path().join("mcp_config.json");
        let a1 = fake_sh_server(":");
        write_cfg(
            &cfg_path,
            &json!({ "a": { "command": a1.command, "args": a1.args } }),
        );
        let registry = McpClientRegistry::new(cfg_path.clone());

        let first = registry.get_or_connect("a").await.expect("nối lần 1");
        let again = registry.get_or_connect("a").await.expect("cache hit");
        assert!(
            Arc::ptr_eq(&first, &again),
            "cấu hình không đổi thì dùng lại client"
        );

        // Đổi args (thêm một lệnh vô hại) => phải nối lại tiến trình mới.
        let a2 = fake_sh_server(":");
        let mut args2 = a2.args.clone();
        args2[1].push_str("\n# đổi cấu hình");
        write_cfg(
            &cfg_path,
            &json!({ "a": { "command": a2.command, "args": args2 } }),
        );
        let changed = registry
            .get_or_connect("a")
            .await
            .expect("nối lại sau khi đổi args");
        assert!(
            !Arc::ptr_eq(&first, &changed),
            "đổi args phải bỏ client cũ và nối lại"
        );

        // disabled => không được trả client đang cache.
        write_cfg(
            &cfg_path,
            &json!({ "a": { "command": a2.command, "args": a2.args, "disabled": true } }),
        );
        assert!(
            registry.get_or_connect("a").await.is_err(),
            "server bị disabled không được trả client đã cache"
        );
    }
}
