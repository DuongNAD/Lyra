//! Cầu âm thanh phiên người dùng (N89 phần 2).
//!
//! Bridge hệ thống chạy `User=liva` với `ProtectHome=true` nên không với tới socket PipeWire của phiên
//! kiosk (`/run/user/<uid>`, mode 0700, thuộc user kiosk): mọi lệnh `wpctl` từ bridge đều lỗi
//! "Could not connect to PipeWire". Giải pháp: cùng binary chạy thêm một chế độ nhỏ
//! (`liva-cup-bridge --session-audio-helper`) bên trong phiên người dùng (unit `systemd --user`),
//! nghe một Unix socket ở thư mục chung hai bên đều vào được (`/run/liva-cup-audio`). Bridge chỉ gửi
//! lệnh CÓ KIỂU (không có chuỗi lệnh tự do); helper tự dựng argv `wpctl` từ các trường đã kiểm.
//!
//! Giao thức (v1): mỗi kết nối một yêu cầu một dòng JSON `{"v":1,"op":"...",...}` (tối đa
//! [`MAX_LINE_BYTES`] byte) và một dòng JSON trả lời, rồi đóng.
//!
//! | `op` | trường | tác dụng |
//! |---|---|---|
//! | `ping` | | helper còn sống |
//! | `inspect_default` | `role`: `sink`/`source` | `node.name`, `node.description` của thiết bị mặc định |
//! | `volume` | `cmd`: `{"kind":"set_percent","value":0..=100}` / `{"kind":"delta","value":-100..=100}` / `{"kind":"set_output_mute","muted":bool}` | chỉnh âm lượng sink mặc định, sau cổng chặn XVF3800 (KA87) |
//!
//! Helper chỉ nhận kết nối từ đúng uid của user bridge (`SO_PEERCRED` qua `peer_cred`).
//!
//! Chỉ chạy trên Unix (socket Unix + `SO_PEERCRED`). Trên nền khác module vẫn biên dịch để crate
//! build được (CI Windows): client trả [`SessionAudioError::HelperAbsent`], `run_helper` trả
//! `ErrorKind::Unsupported`, nên phần mã chỉ Unix dùng tới nằm im ở đó.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Semaphore;

use crate::health::{AudioProbe, NodeInspect, inspect_default_node};
use crate::offline_command::{MAX_VOLUME_PERCENT, VolumeCommand};
use crate::offline_mode::{
    VolumeExecutor, execute_volume_with_wpctl_with_timeout, format_volume_result_text,
};

/// Phiên bản giao thức đang nói.
pub const PROTOCOL_VERSION: u32 = 1;
/// Đường dẫn socket mặc định (thư mục do `tmpfiles.d` tạo, `lyra:liva` mode 2770).
pub const DEFAULT_SOCKET_PATH: &str = "/run/liva-cup-audio/audio.sock";
/// Trần tổng thời gian một yêu cầu phía bridge (nối + gửi + nhận). Phải lớn hơn tổng hạn lệnh con của helper.
pub const CLIENT_TIMEOUT: Duration = Duration::from_secs(4);
/// Hạn mỗi lệnh con `wpctl`/`pactl` ở helper (tối đa hai lệnh mỗi yêu cầu, nên tổng < [`CLIENT_TIMEOUT`]).
pub const HELPER_CMD_TIMEOUT: Duration = Duration::from_millis(1500);
/// Hạn đọc yêu cầu ở helper (chống kết nối treo).
pub const HELPER_READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Độ dài tối đa một dòng yêu cầu/trả lời.
pub const MAX_LINE_BYTES: usize = 4096;
/// Số kết nối xử lý đồng thời tối đa ở helper.
pub const MAX_CONCURRENT_CONNS: usize = 8;

/// Vai trò thiết bị cần dò.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Sink,
    Source,
}

/// Lệnh âm lượng trên dây (tương ứng 1-1 với [`VolumeCommand`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WireVolume {
    SetPercent { value: u8 },
    Delta { value: i8 },
    SetOutputMute { muted: bool },
}

impl From<VolumeCommand> for WireVolume {
    fn from(cmd: VolumeCommand) -> Self {
        match cmd {
            VolumeCommand::SetPercent(p) => Self::SetPercent {
                value: p.min(MAX_VOLUME_PERCENT),
            },
            VolumeCommand::Delta(d) => Self::Delta {
                value: d.clamp(-(MAX_VOLUME_PERCENT as i8), MAX_VOLUME_PERCENT as i8),
            },
            VolumeCommand::SetOutputMute(m) => Self::SetOutputMute { muted: m },
        }
    }
}

impl WireVolume {
    /// Kiểm biên và đổi sang lệnh nội bộ; giá trị ngoài biên bị TỪ CHỐI (không kẹp ngầm).
    pub fn validate(self) -> Result<VolumeCommand, String> {
        match self {
            Self::SetPercent { value } if value <= MAX_VOLUME_PERCENT => {
                Ok(VolumeCommand::SetPercent(value))
            }
            Self::SetPercent { value } => Err(format!("set_percent ngoài khoảng 0..=100: {value}")),
            Self::Delta { value } if value.unsigned_abs() <= MAX_VOLUME_PERCENT => {
                Ok(VolumeCommand::Delta(value))
            }
            Self::Delta { value } => Err(format!("delta ngoài khoảng -100..=100: {value}")),
            Self::SetOutputMute { muted } => Ok(VolumeCommand::SetOutputMute(muted)),
        }
    }
}

/// Thao tác helper chấp nhận. Mọi thứ khác (op lạ, trường lạ) bị từ chối.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    Ping,
    InspectDefault { role: Role },
    Volume { cmd: WireVolume },
}

/// Trả lời của helper.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Response {
    pub v: u32,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl Response {
    fn ok() -> Self {
        Self {
            v: PROTOCOL_VERSION,
            ok: true,
            ..Self::default()
        }
    }
    fn err(msg: impl Into<String>) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            ok: false,
            error: Some(msg.into()),
            ..Self::default()
        }
    }
}

/// Tách một dòng yêu cầu thành [`Op`]: kiểm `v`, từ chối op/trường lạ và giá trị ngoài biên.
pub fn parse_request_line(line: &str) -> Result<Op, String> {
    let mut value: serde_json::Value =
        serde_json::from_str(line.trim()).map_err(|e| format!("JSON không hợp lệ: {e}"))?;
    let obj = value
        .as_object_mut()
        .ok_or_else(|| "yêu cầu phải là một đối tượng JSON".to_string())?;
    match obj.remove("v").and_then(|v| v.as_u64()) {
        Some(v) if v == u64::from(PROTOCOL_VERSION) => {}
        Some(v) => return Err(format!("phiên bản giao thức {v} không được hỗ trợ")),
        None => return Err("thiếu trường v".to_string()),
    }
    // serde bỏ qua trường thừa ở biến thể đơn vị của enum gắn thẻ nội bộ: kiểm tay cho `ping`.
    if obj.get("op").and_then(|o| o.as_str()) == Some("ping") && obj.len() != 1 {
        return Err("ping không nhận thêm trường".to_string());
    }
    let op: Op = serde_json::from_value(value).map_err(|e| format!("yêu cầu không hợp lệ: {e}"))?;
    if let Op::Volume { cmd } = op {
        cmd.validate()?;
    }
    Ok(op)
}

fn encode_request(op: &Op) -> String {
    let mut value = serde_json::to_value(op).unwrap_or(serde_json::Value::Null);
    if let Some(obj) = value.as_object_mut() {
        obj.insert("v".to_string(), PROTOCOL_VERSION.into());
    }
    format!("{value}\n")
}

/// Lỗi phía bridge khi nói chuyện với helper.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SessionAudioError {
    #[error(
        "tiến trình âm thanh trong phiên người dùng không chạy (không nối được {0}); \
         kiểm tra dịch vụ liva-cup-audio của user kiosk (systemctl --user status liva-cup-audio)"
    )]
    HelperAbsent(String),
    #[error("không đủ quyền nối tới socket âm thanh của phiên người dùng {0}")]
    PermissionDenied(String),
    #[error("tiến trình âm thanh trong phiên người dùng không trả lời trong {0} ms")]
    Timeout(u128),
    #[error("tiến trình âm thanh trong phiên người dùng trả lời sai giao thức: {0}")]
    Protocol(String),
    /// Helper từ chối hoặc lệnh `wpctl` lỗi: giữ nguyên lời của helper.
    #[error("{0}")]
    Refused(String),
}

fn classify_io(err: &std::io::Error, path: &Path) -> SessionAudioError {
    use std::io::ErrorKind::*;
    let p = path.display().to_string();
    match err.kind() {
        NotFound | ConnectionRefused => SessionAudioError::HelperAbsent(p),
        PermissionDenied => SessionAudioError::PermissionDenied(p),
        WouldBlock | TimedOut => SessionAudioError::Timeout(0),
        _ => SessionAudioError::Protocol(err.to_string()),
    }
}

#[cfg(not(unix))]
fn request_inner(
    path: &Path,
    _op: &Op,
    _io_timeout: Duration,
) -> Result<Response, SessionAudioError> {
    Err(SessionAudioError::HelperAbsent(path.display().to_string()))
}

#[cfg(unix)]
fn request_inner(
    path: &Path,
    op: &Op,
    io_timeout: Duration,
) -> Result<Response, SessionAudioError> {
    let mut stream = StdUnixStream::connect(path).map_err(|e| classify_io(&e, path))?;
    stream
        .set_read_timeout(Some(io_timeout))
        .and_then(|()| stream.set_write_timeout(Some(io_timeout)))
        .map_err(|e| SessionAudioError::Protocol(e.to_string()))?;
    stream
        .write_all(encode_request(op).as_bytes())
        .map_err(|e| classify_io(&e, path))?;
    let mut line = String::new();
    let n = BufReader::new((&stream).take(MAX_LINE_BYTES as u64))
        .read_line(&mut line)
        .map_err(|e| classify_io(&e, path))?;
    if n == 0 {
        return Err(SessionAudioError::Protocol(
            "helper đóng kết nối mà không trả lời".to_string(),
        ));
    }
    let resp: Response = serde_json::from_str(line.trim())
        .map_err(|e| SessionAudioError::Protocol(e.to_string()))?;
    if resp.v != PROTOCOL_VERSION {
        return Err(SessionAudioError::Protocol(format!(
            "helper nói phiên bản {} (bridge nói {PROTOCOL_VERSION})",
            resp.v
        )));
    }
    if resp.ok {
        Ok(resp)
    } else {
        Err(SessionAudioError::Refused(resp.error.unwrap_or_else(
            || "helper từ chối không nêu lý do".to_string(),
        )))
    }
}

/// Gửi một yêu cầu có kiểu tới helper; tổng thời gian bị chặn trần `timeout` (nối + gửi + nhận).
/// Chặn luồng gọi (dùng cho `AudioProbe` đồng bộ); phía async dùng `spawn_blocking`.
pub fn request_blocking(
    path: &Path,
    op: &Op,
    timeout: Duration,
) -> Result<Response, SessionAudioError> {
    let (tx, rx) = std::sync::mpsc::channel();
    let path_owned = path.to_path_buf();
    let op = *op;
    // Luồng riêng để cả `connect` (có thể kẹt khi hàng đợi helper đầy) cũng bị chặn trần.
    std::thread::spawn(move || {
        let _ = tx.send(request_inner(&path_owned, &op, timeout));
    });
    match rx.recv_timeout(timeout + Duration::from_millis(100)) {
        Ok(Err(SessionAudioError::Timeout(_))) | Err(_) => {
            Err(SessionAudioError::Timeout(timeout.as_millis()))
        }
        Ok(r) => r,
    }
}

/// Bộ thực thi âm lượng của bridge: gửi lệnh có kiểu tới helper trong phiên người dùng.
#[derive(Debug, Clone)]
pub struct SessionAudioVolumeExecutor {
    socket: PathBuf,
    timeout: Duration,
}

impl SessionAudioVolumeExecutor {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            timeout: CLIENT_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
}

impl VolumeExecutor for SessionAudioVolumeExecutor {
    fn execute<'a>(
        &'a self,
        cmd: VolumeCommand,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            let socket = self.socket.clone();
            let timeout = self.timeout;
            let op = Op::Volume { cmd: cmd.into() };
            let res = tokio::task::spawn_blocking(move || request_blocking(&socket, &op, timeout))
                .await
                .map_err(|e| format!("luồng gọi helper âm thanh lỗi: {e}"))?;
            match res {
                Ok(_) => Ok(format_volume_result_text(cmd)),
                Err(e) => Err(e.to_string()),
            }
        })
    }
}

/// Bộ dò thiết bị âm thanh mặc định của bridge, hỏi helper trong phiên người dùng.
#[derive(Debug)]
pub struct SessionAudioProbe {
    socket: PathBuf,
    timeout: Duration,
    /// Lần quá hạn gần nhất: trong [`TIMEOUT_FAST_FAIL`] sau đó báo lỗi ngay, để `--health` (ba lần dò
    /// liên tiếp) không phải chờ ba lần hạn khi helper treo.
    last_timeout: std::sync::Mutex<Option<std::time::Instant>>,
}

/// Sau một lần quá hạn, các lần dò kế tiếp trong khoảng này báo lỗi ngay thay vì chờ hạn nữa.
pub const TIMEOUT_FAST_FAIL: Duration = Duration::from_secs(10);

impl Default for SessionAudioProbe {
    fn default() -> Self {
        Self::new(DEFAULT_SOCKET_PATH)
    }
}

impl SessionAudioProbe {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            timeout: CLIENT_TIMEOUT,
            last_timeout: std::sync::Mutex::new(None),
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    fn inspect(&self, role: Role) -> Result<Response, SessionAudioError> {
        if let Ok(guard) = self.last_timeout.lock()
            && guard.is_some_and(|t| t.elapsed() < TIMEOUT_FAST_FAIL)
        {
            return Err(SessionAudioError::Timeout(self.timeout.as_millis()));
        }
        let res = request_blocking(&self.socket, &Op::InspectDefault { role }, self.timeout);
        if let Ok(mut guard) = self.last_timeout.lock() {
            *guard =
                matches!(res, Err(SessionAudioError::Timeout(_))).then(std::time::Instant::now);
        }
        res
    }
}

impl AudioProbe for SessionAudioProbe {
    fn default_audio_device(&self) -> String {
        match self.inspect(Role::Sink) {
            Ok(r) => match (r.node_description, r.node_name) {
                (Some(d), Some(n)) => format!("{d} ({n})"),
                (Some(d), None) => d,
                (None, Some(n)) => n,
                (None, None) => {
                    "không khả dụng (PipeWire của phiên người dùng chưa có sink mặc định)"
                        .to_string()
                }
            },
            Err(e) => format!("không đo được: {e}"),
        }
    }

    fn default_sink_node_name(&self) -> Option<String> {
        self.inspect(Role::Sink).ok().and_then(|r| r.node_name)
    }

    fn default_source_node_name(&self) -> Option<String> {
        self.inspect(Role::Source).ok().and_then(|r| r.node_name)
    }
}

/// Cấu hình helper trong phiên người dùng.
#[derive(Debug, Clone)]
pub struct HelperConfig {
    pub socket_path: PathBuf,
    /// uid duy nhất được nối (user chạy bridge).
    pub allowed_uid: u32,
    pub wpctl_bin: PathBuf,
    pub pactl_bin: PathBuf,
}

impl HelperConfig {
    pub fn new(socket_path: impl Into<PathBuf>, allowed_uid: u32) -> Self {
        Self {
            socket_path: socket_path.into(),
            allowed_uid,
            wpctl_bin: PathBuf::from("wpctl"),
            pactl_bin: PathBuf::from("pactl"),
        }
    }
}

/// Tra uid của user theo tên trong `/etc/passwd` (không dùng `unsafe`/libc).
pub fn lookup_uid(user: &str) -> Option<u32> {
    lookup_uid_in(&std::fs::read_to_string("/etc/passwd").ok()?, user)
}

fn lookup_uid_in(passwd: &str, user: &str) -> Option<u32> {
    passwd.lines().find_map(|l| {
        let mut f = l.split(':');
        (f.next()? == user).then(|| f.nth(1)?.parse().ok())?
    })
}

async fn handle_op(cfg: &HelperConfig, op: Op) -> Response {
    match op {
        Op::Ping => Response::ok(),
        Op::InspectDefault { role } => {
            let (wpctl_target, pactl_sub) = match role {
                Role::Sink => ("@DEFAULT_AUDIO_SINK@", "get-default-sink"),
                Role::Source => ("@DEFAULT_AUDIO_SOURCE@", "get-default-source"),
            };
            let wpctl = cfg.wpctl_bin.to_string_lossy().into_owned();
            let pactl = cfg.pactl_bin.to_string_lossy().into_owned();
            let res = tokio::task::spawn_blocking(move || {
                inspect_default_node(&wpctl, &pactl, wpctl_target, pactl_sub, HELPER_CMD_TIMEOUT)
            })
            .await
            .unwrap_or_default();
            let NodeInspect {
                node_name,
                node_description,
            } = res;
            if node_name.is_none() && node_description.is_none() {
                return Response::err(
                    "không dò được thiết bị mặc định (wpctl/pactl không trả lời hoặc PipeWire chưa chạy trong phiên này)",
                );
            }
            Response {
                node_name,
                node_description,
                ..Response::ok()
            }
        }
        Op::Volume { cmd } => match cmd.validate() {
            Err(e) => Response::err(e),
            Ok(cmd) => match tokio::time::timeout(
                CLIENT_TIMEOUT.saturating_sub(Duration::from_millis(300)),
                execute_volume_with_wpctl_with_timeout(&cfg.wpctl_bin, cmd, HELPER_CMD_TIMEOUT),
            )
            .await
            {
                Ok(Ok(msg)) => Response {
                    message: Some(msg),
                    ..Response::ok()
                },
                Ok(Err(e)) => Response::err(e),
                Err(_) => Response::err("wpctl không trả lời kịp (quá hạn)"),
            },
        },
    }
}

#[cfg(unix)]
async fn serve_conn(cfg: Arc<HelperConfig>, mut stream: UnixStream) {
    let resp = match stream.peer_cred() {
        Ok(cred) if cred.uid() == cfg.allowed_uid => {
            let mut line = String::new();
            let read = tokio::time::timeout(HELPER_READ_TIMEOUT, async {
                let mut rd = tokio::io::BufReader::new((&mut stream).take(MAX_LINE_BYTES as u64));
                rd.read_line(&mut line).await
            })
            .await;
            match read {
                Ok(Ok(n)) if n > 0 && line.ends_with('\n') => match parse_request_line(&line) {
                    Ok(op) => handle_op(&cfg, op).await,
                    Err(e) => Response::err(e),
                },
                Ok(Ok(_)) => Response::err("yêu cầu rỗng hoặc dài quá giới hạn"),
                Ok(Err(e)) => Response::err(format!("đọc yêu cầu lỗi: {e}")),
                Err(_) => Response::err("quá hạn đọc yêu cầu"),
            }
        }
        Ok(cred) => {
            tracing::warn!(peer_uid = cred.uid(), "từ chối kết nối âm thanh từ uid lạ");
            Response::err("uid của bên gọi không được phép")
        }
        Err(e) => Response::err(format!("không đọc được SO_PEERCRED: {e}")),
    };
    let mut out = serde_json::to_string(&resp).unwrap_or_default();
    out.push('\n');
    let _ = tokio::time::timeout(HELPER_READ_TIMEOUT, stream.write_all(out.as_bytes())).await;
    let _ = stream.shutdown().await;
}

/// Nền không phải Unix không có socket Unix + `SO_PEERCRED`: helper không chạy được.
#[cfg(not(unix))]
pub async fn run_helper(
    _cfg: HelperConfig,
    _shutdown: impl std::future::Future<Output = ()>,
) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "helper âm thanh phiên người dùng chỉ chạy trên Unix",
    ))
}

/// Mở socket (xoá socket cũ còn sót, mode 0660) rồi phục vụ tới khi `shutdown` xong.
#[cfg(unix)]
pub async fn run_helper(
    cfg: HelperConfig,
    shutdown: impl std::future::Future<Output = ()>,
) -> std::io::Result<()> {
    if let Ok(meta) = std::fs::symlink_metadata(&cfg.socket_path) {
        use std::os::unix::fs::FileTypeExt;
        if meta.file_type().is_socket() {
            std::fs::remove_file(&cfg.socket_path)?;
        } else {
            return Err(std::io::Error::other(format!(
                "{} đã tồn tại và không phải socket",
                cfg.socket_path.display()
            )));
        }
    }
    let listener = UnixListener::bind(&cfg.socket_path)?;
    std::fs::set_permissions(&cfg.socket_path, std::fs::Permissions::from_mode(0o660))?;
    tracing::info!(socket = %cfg.socket_path.display(), uid = cfg.allowed_uid, "helper âm thanh phiên người dùng sẵn sàng");
    let cfg = Arc::new(cfg);
    let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS));
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            acc = listener.accept() => {
                let (stream, _) = acc?;
                let Ok(permit) = sem.clone().try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let cfg = cfg.clone();
                tokio::spawn(async move {
                    serve_conn(cfg, stream).await;
                    drop(permit);
                });
            }
        }
    }
    let _ = std::fs::remove_file(&cfg.socket_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_requests() {
        assert_eq!(parse_request_line(r#"{"v":1,"op":"ping"}"#), Ok(Op::Ping));
        assert_eq!(
            parse_request_line(r#"{"v":1,"op":"inspect_default","role":"source"}"#),
            Ok(Op::InspectDefault { role: Role::Source })
        );
        assert_eq!(
            parse_request_line(r#"{"v":1,"op":"volume","cmd":{"kind":"delta","value":-15}}"#),
            Ok(Op::Volume {
                cmd: WireVolume::Delta { value: -15 }
            })
        );
    }

    #[test]
    fn rejects_unknown_op_fields_version_and_out_of_range() {
        for bad in [
            r#"{"v":1,"op":"shell","cmd":"rm -rf /"}"#,
            r#"{"v":1,"op":"ping","extra":1}"#,
            r#"{"v":2,"op":"ping"}"#,
            r#"{"op":"ping"}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"set_percent","value":101}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"set_percent","value":-1}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"delta","value":101}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"delta","value":-128}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"set_output_mute","muted":"yes"}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"set_percent","value":5,"sink":"x"}}"#,
            r#"{"v":1,"op":"inspect_default","role":"@DEFAULT_AUDIO_SINK@"}"#,
            "[]",
            "không phải json",
        ] {
            assert!(parse_request_line(bad).is_err(), "phải từ chối: {bad}");
        }
    }

    #[test]
    fn volume_command_roundtrips_through_wire_type() {
        for cmd in [
            VolumeCommand::SetPercent(0),
            VolumeCommand::SetPercent(100),
            VolumeCommand::Delta(15),
            VolumeCommand::Delta(-100),
            VolumeCommand::SetOutputMute(true),
        ] {
            assert_eq!(WireVolume::from(cmd).validate(), Ok(cmd));
        }
    }

    #[test]
    fn lookup_uid_parses_passwd() {
        let pw = "root:x:0:0:r:/root:/bin/bash\nliva:x:998:998::/var/lib:/usr/sbin/nologin\n";
        assert_eq!(lookup_uid_in(pw, "liva"), Some(998));
        assert_eq!(lookup_uid_in(pw, "root"), Some(0));
        assert_eq!(lookup_uid_in(pw, "nobody"), None);
    }
}
