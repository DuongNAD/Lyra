//! MCP Client chạy trên phiên Body Link v1 đã xác thực mTLS (M26 `B7`).
//!
//! Tuân thủ `QD-BODYLINK` Q7, `QD-M26-B7` & `QD-D21-CUP-MCP`:
//! - Server cố định tên `"cup"` chỉ xuất hiện khi cốc chủ động mở TLS + xác thực +
//!   khai capability `"mcp_2024_11_05"`.
//! - Chỉ chấp nhận các tool có tiền tố `"cup_"` (chống giả mạo tool nội bộ).
//! - Giới hạn cứng tối đa `MAX_CUP_MCP_IN_FLIGHT = 16` lời gọi đang bay (`try_acquire_owned`).
//! - Ngắt kết nối là huỷ toàn bộ `pending` qua [`fail_all`] dưới 100 ms.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use liva_body_link::{BodyLinkMessage, MAX_PAYLOAD_BYTES, McpMessage};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Semaphore, mpsc, oneshot};
use tracing::{debug, info, warn};

use crate::mcp::client::{
    CLIENT_NAME, CLIENT_PROTOCOL_VERSION, DynamicMcpClient, HandshakeInfo, MAX_TOOL_PAGES,
    McpBoxFuture, Pending, fail_all, route_response,
};
use crate::mcp::protocol::{
    CallToolRequest, CallToolResult, JsonRpcNotification, JsonRpcRequest, Tool, ToolList,
};

pub const CUP_MCP_SERVER_NAME: &str = "cup";
pub const CUP_MCP_CAPABILITY: &str = "mcp_2024_11_05";
pub const MAX_CUP_MCP_IN_FLIGHT: usize = 16;
pub const CUP_MCP_TOOL_PREFIX: &str = "cup_";
pub const MAX_CUP_TOOL_NAME_LEN: usize = 64;
pub const CUP_MCP_SET_OUTFIT_TOOL: &str = "cup_set_outfit";
pub const CUP_MCP_AUTO_TOOLS: &[&str] = &[
    "cup_set_expression",
    "cup_set_led",
    CUP_MCP_SET_OUTFIT_TOOL,
    "cup_get_status",
];
pub const CUP_MCP_TAKE_PHOTO_TOOL: &str = "cup_take_photo";

/// Kiểm tra tên tool đến từ Body Link: bắt buộc tiền tố `cup_`, dài 5..=64, `[a-z0-9_]`.
pub fn is_valid_cup_tool_name(name: &str) -> bool {
    name.starts_with(CUP_MCP_TOOL_PREFIX)
        && (5..=MAX_CUP_TOOL_NAME_LEN).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Từ khoá gợi ý truy hồi semantic cho các tool cốc v1 (`DEFAULT_TOP_K = 11`, `QD-M26-B7` Q1).
pub fn cup_retrieval_examples() -> &'static [(&'static str, &'static str)] {
    &[
        (
            "cup_set_expression",
            "đổi vẻ mặt cốc, biểu cảm cốc, khuôn mặt vui buồn ngạc nhiên trên cốc, cup expression",
        ),
        (
            "cup_set_led",
            "đổi màu đèn LED cốc, bật tắt vòng LED WLED trên cốc, nháy đèn cốc, cup LED color",
        ),
        (
            CUP_MCP_SET_OUTFIT_TOOL,
            "thay đồ, đổi trang phục, mặc áo khác, mặc bộ Noel, đổi quần áo nhân vật, change outfit",
        ),
        (
            "cup_get_status",
            "đang mặc bộ gì, có những bộ đồ nào, kiểm tra trạng thái cốc, nhiệt độ pin kết nối phần cứng cốc, cup hardware status",
        ),
    ]
}

/// Xoá mục `pending[id]` khi `request` kết thúc hoặc bị huỷ. Tokio `Mutex` không `await` được trong
/// `Drop`: thử `try_lock` (không chặn) trước, bận thì giao việc xoá cho một task ngắn.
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

/// Client MCP giao tiếp JSON-RPC 2.0 đơn qua khung `0x30 MCP_MESSAGE` của Body Link.
pub struct BodyLinkMcpClient {
    device_id: String,
    outbound_tx: mpsc::Sender<BodyLinkMessage>,
    pending: Pending,
    in_flight: Arc<Semaphore>,
    next_id: AtomicU64,
    timeout: Duration,
    closed: Arc<AtomicBool>,
    handshake: OnceLock<HandshakeInfo>,
}

impl BodyLinkMcpClient {
    pub fn new(
        device_id: String,
        outbound_tx: mpsc::Sender<BodyLinkMessage>,
        timeout: Duration,
    ) -> Self {
        Self {
            device_id,
            outbound_tx,
            pending: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Semaphore::new(MAX_CUP_MCP_IN_FLIGHT)),
            next_id: AtomicU64::new(1),
            timeout,
            closed: Arc::new(AtomicBool::new(false)),
            handshake: OnceLock::new(),
        }
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    pub async fn close_now(&self, reason: &str) {
        self.mark_closed();
        fail_all(CUP_MCP_SERVER_NAME, &self.pending, reason).await;
    }

    /// Nhận khung `MCP_MESSAGE` từ cốc: kiểm khuôn `McpMessage::validate()`, định tuyến theo `id`.
    pub async fn handle_incoming(&self, msg: McpMessage) {
        if let Err(err) = msg.validate() {
            warn!(
                device_id = %self.device_id,
                "bỏ khung MCP_MESSAGE sai khuôn trên Body Link: {err}"
            );
            return;
        }
        if msg.payload.get("method").is_some() {
            debug!(
                device_id = %self.device_id,
                "bỏ qua notification/request từ phía cốc trên kênh MCP"
            );
            return;
        }
        route_response(CUP_MCP_SERVER_NAME, &self.pending, &msg.payload).await;
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        if self.is_closed() {
            return Err("server MCP 'cup' đã đóng kết nối".to_string());
        }

        let _permit = Arc::clone(&self.in_flight)
            .try_acquire_owned()
            .map_err(|_| {
                format!(
                    "[cup] quá tải: tối đa {MAX_CUP_MCP_IN_FLIGHT} lời gọi MCP đang chạy (CUP_MCP_BUSY)"
                )
            })?;

        let id = self.next_id.fetch_add(1, Ordering::SeqCst).to_string();
        let req = JsonRpcRequest::new(id.clone(), method.to_string(), params);
        let payload = serde_json::to_value(&req)
            .map_err(|e| format!("[cup] không tuần tự hoá được JSON-RPC {method}: {e}"))?;
        let msg = McpMessage { payload };
        msg.validate().map_err(|e| format!("[cup] {e}"))?;

        let wire_bytes = serde_json::to_vec(&msg.payload)
            .map_err(|e| format!("[cup] lỗi đo kích thước payload {method}: {e}"))?;
        if wire_bytes.len() > MAX_PAYLOAD_BYTES {
            return Err(format!(
                "[cup] payload {method} vượt giới hạn {} bytes",
                MAX_PAYLOAD_BYTES
            ));
        }

        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            if self.is_closed() {
                return Err("server MCP 'cup' đã đóng kết nối".to_string());
            }
            pending.insert(id.clone(), tx);
        }
        // Từ đây mọi đường thoát (kể cả future bị huỷ/drop giữa chừng) đều xoá mục `pending` của `id`.
        let _pending_guard = PendingEntryGuard {
            pending: Arc::clone(&self.pending),
            id: id.clone(),
        };

        let deadline = tokio::time::Instant::now() + self.timeout;
        match tokio::time::timeout_at(
            deadline,
            self.outbound_tx.send(BodyLinkMessage::McpMessage(msg)),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                return Err(format!(
                    "[cup] không gửi được {method} lên kênh Body Link: {err}"
                ));
            }
            Err(_) => {
                return Err(format!(
                    "[cup] {method}: quá {} ms gửi lên kênh Body Link",
                    self.timeout.as_millis()
                ));
            }
        }

        match tokio::time::timeout_at(deadline, rx).await {
            Ok(Ok(resp)) => match resp.error {
                Some(err) => Err(format!("[cup] {method} lỗi {}: {}", err.code, err.message)),
                None => Ok(resp.result.unwrap_or(Value::Null)),
            },
            Ok(Err(_)) => Err(format!("[cup] {method}: kênh hồi âm đã đóng")),
            Err(_) => Err(format!(
                "[cup] {method}: quá {} ms không hồi âm",
                self.timeout.as_millis()
            )),
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        if self.is_closed() {
            return Err("server MCP 'cup' đã đóng kết nối".to_string());
        }
        let note = JsonRpcNotification {
            jsonrpc: "2.0".to_string(),
            method: method.to_string(),
            params,
        };
        let payload = serde_json::to_value(&note)
            .map_err(|e| format!("[cup] không dựng được notification {method}: {e}"))?;
        let msg = McpMessage { payload };
        msg.validate().map_err(|e| format!("[cup] {e}"))?;

        let wire_bytes = serde_json::to_vec(&msg.payload)
            .map_err(|e| format!("[cup] lỗi đo kích thước notification {method}: {e}"))?;
        if wire_bytes.len() > MAX_PAYLOAD_BYTES {
            return Err(format!(
                "[cup] payload notification {method} vượt giới hạn {} bytes",
                MAX_PAYLOAD_BYTES
            ));
        }

        match tokio::time::timeout(
            self.timeout,
            self.outbound_tx.send(BodyLinkMessage::McpMessage(msg)),
        )
        .await
        {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => Err(format!("[cup] không gửi được notification {method}: {e}")),
            Err(_) => Err(format!(
                "[cup] notification {method}: quá {} ms gửi lên kênh Body Link",
                self.timeout.as_millis()
            )),
        }
    }

    /// Bắt tay MCP `initialize` -> `notifications/initialized` -> `tools/list` (lọc `cup_*`).
    pub async fn initialize_and_discover(&self) -> Result<Vec<Tool>, String> {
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

        let list = self.fetch_filtered_tools().await?;
        info!(
            device_id = %self.device_id,
            tool_count = list.tools.len(),
            "MCP Body Link handshake xong — giao thức {protocol_version}"
        );
        Ok(list.tools)
    }

    async fn fetch_filtered_tools(&self) -> Result<ToolList, String> {
        let mut tools: Vec<Tool> = Vec::new();
        let mut cursor: Option<String> = None;

        for page in 0..MAX_TOOL_PAGES {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let res = self.request("tools/list", Some(params)).await?;
            let this_page: ToolList = serde_json::from_value(res.clone())
                .map_err(|e| format!("[cup] tools/list trả về khuôn lạ: {e}"))?;
            for t in this_page.tools {
                if is_valid_cup_tool_name(&t.name) {
                    tools.push(t);
                } else {
                    warn!(
                        device_id = %self.device_id,
                        spoofed_tool = %t.name,
                        "từ chối tool từ Body Link không mang tiền tố hợp lệ 'cup_'"
                    );
                }
            }
            cursor = res
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_string);
            if cursor.is_none() {
                return Ok(ToolList { tools });
            }
            debug!(
                device_id = %self.device_id,
                "cup tools/list xong trang {}, còn cursor",
                page + 1
            );
        }

        warn!(
            "[cup] tools/list vượt {MAX_TOOL_PAGES} trang — cắt danh sách ở {} tool",
            tools.len()
        );
        Ok(ToolList { tools })
    }
}

impl DynamicMcpClient for BodyLinkMcpClient {
    fn name(&self) -> &str {
        CUP_MCP_SERVER_NAME
    }

    fn transport_kind(&self) -> &'static str {
        "body-link"
    }

    fn device_id(&self) -> Option<&str> {
        Some(&self.device_id)
    }

    fn is_closed(&self) -> bool {
        self.is_closed()
    }

    fn handshake_info(&self) -> Option<&HandshakeInfo> {
        self.handshake.get()
    }

    fn list_tools(&self) -> McpBoxFuture<'_, Result<ToolList, String>> {
        Box::pin(async move { self.fetch_filtered_tools().await })
    }

    fn call_tool(&self, req: CallToolRequest) -> McpBoxFuture<'_, Result<CallToolResult, String>> {
        Box::pin(async move {
            if !is_valid_cup_tool_name(&req.name) {
                return Err(format!(
                    "[cup] từ chối gọi tool '{}': chỉ chấp nhận tên hợp lệ bắt đầu bằng '{CUP_MCP_TOOL_PREFIX}'",
                    req.name
                ));
            }
            let res = self
                .request(
                    "tools/call",
                    Some(json!({ "name": &req.name, "arguments": &req.arguments })),
                )
                .await?;
            serde_json::from_value(res)
                .map_err(|e| format!("[cup] tools/call('{}') trả về khuôn lạ: {e}", req.name))
        })
    }

    fn close(&self, reason: &str) -> McpBoxFuture<'_, ()> {
        let reason = reason.to_string();
        Box::pin(async move {
            self.close_now(&reason).await;
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client() -> (BodyLinkMcpClient, mpsc::Receiver<BodyLinkMessage>) {
        let (tx, rx) = mpsc::channel(8);
        (
            BodyLinkMcpClient::new("cup-test".into(), tx, Duration::from_secs(30)),
            rx,
        )
    }

    /// Huỷ `request` giữa chừng (future bị drop) không được để rò mục trong `pending`.
    #[tokio::test]
    async fn cancelled_request_does_not_leak_pending_entry() {
        let (c, _rx) = client();
        let res =
            tokio::time::timeout(Duration::from_millis(50), c.request("tools/list", None)).await;
        assert!(res.is_err(), "request phải còn treo khi bị huỷ");
        // Cho task dọn dự phòng (nếu có) chạy.
        tokio::task::yield_now().await;
        assert!(
            c.pending.lock().await.is_empty(),
            "mục pending bị rò sau khi future bị huỷ"
        );
    }

    /// Đường timeout nội bộ và đường kênh gửi đóng vẫn dọn sạch `pending`.
    #[tokio::test]
    async fn timed_out_and_send_failed_requests_clean_pending() {
        let (tx, rx) = mpsc::channel(8);
        let c = BodyLinkMcpClient::new("cup-test".into(), tx, Duration::from_millis(30));
        let err = c.request("tools/list", None).await.unwrap_err();
        assert!(err.contains("không hồi âm"), "{err}");
        assert!(c.pending.lock().await.is_empty());
        drop(rx);
        let err = c.request("tools/list", None).await.unwrap_err();
        assert!(err.contains("không gửi được"), "{err}");
        assert!(c.pending.lock().await.is_empty());
    }

    /// LD01-02 (1): `request()` phải hết hạn theo `self.timeout` ngay cả khi kênh gửi đầy và
    /// không được treo vô hạn ngoài `timeout`, đồng thời dọn sạch `pending`.
    #[tokio::test]
    async fn ld01_02_request_times_out_when_outbound_channel_full() {
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(BodyLinkMessage::McpMessage(McpMessage {
            payload: json!({ "jsonrpc": "2.0", "method": "dummy" }),
        }))
        .expect("fill channel");
        let c = BodyLinkMcpClient::new("cup-test".into(), tx, Duration::from_millis(60));
        let outer =
            tokio::time::timeout(Duration::from_millis(400), c.request("tools/list", None)).await;
        let err = outer
            .expect("request không được treo quá self.timeout khi outbound_tx đầy")
            .expect_err("request phải trả Err khi outbound_tx hết hạn");
        assert!(err.contains("quá") || err.contains("hết hạn"), "{err}");
        assert!(c.pending.lock().await.is_empty());
    }

    /// LD01-02 (2): Đóng TOCTOU giữa `is_closed()` và `pending.lock()` với `close_now()` —
    /// nếu client bị đóng trong lúc chờ khoá `pending`, `request()` phải từ chối ngay và không gửi khung.
    #[tokio::test]
    async fn ld01_02_request_rechecks_closed_under_pending_lock() {
        let (tx, mut rx) = mpsc::channel(4);
        let c = Arc::new(BodyLinkMcpClient::new(
            "cup-test".into(),
            tx,
            Duration::from_secs(5),
        ));
        let guard = c.pending.lock().await;
        let c_task = Arc::clone(&c);
        let handle = tokio::spawn(async move { c_task.request("tools/list", None).await });
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        // Mô phỏng `close_now()` đặt cờ closed trước khi nhả khoá `pending`.
        c.mark_closed();
        drop(guard);

        let outer = tokio::time::timeout(Duration::from_millis(400), handle)
            .await
            .expect("request không được chờ tới timeout sau khi đã đóng")
            .expect("task join");
        let err = outer.expect_err("request phải lỗi khi client đã đóng dưới khoá pending");
        assert!(err.contains("đã đóng"), "{err}");
        assert!(
            rx.try_recv().is_err(),
            "không được đẩy khung lên outbound_tx sau khi client đã đóng"
        );
        assert!(c.pending.lock().await.is_empty());
    }

    /// LD01-02 (3a): `notify()` phải kiểm trần `MAX_PAYLOAD_BYTES` giống `request()`.
    #[tokio::test]
    async fn ld01_02_notify_rejects_oversized_payload() {
        let (tx, mut rx) = mpsc::channel(4);
        let c = BodyLinkMcpClient::new("cup-test".into(), tx, Duration::from_millis(100));
        let huge = "x".repeat(MAX_PAYLOAD_BYTES + 128);
        let err = c
            .notify("notifications/test", Some(json!({ "blob": huge })))
            .await
            .expect_err("notify vượt MAX_PAYLOAD_BYTES phải bị từ chối");
        assert!(err.contains("vượt giới hạn"), "{err}");
        assert!(rx.try_recv().is_err());
    }

    /// LD01-02 (3b): `notify()` phải có timeout khi `outbound_tx` đầy, không treo vô hạn.
    #[tokio::test]
    async fn ld01_02_notify_times_out_when_outbound_channel_full() {
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(BodyLinkMessage::McpMessage(McpMessage {
            payload: json!({ "jsonrpc": "2.0", "method": "dummy" }),
        }))
        .expect("fill channel");
        let c = BodyLinkMcpClient::new("cup-test".into(), tx, Duration::from_millis(60));
        let outer = tokio::time::timeout(
            Duration::from_millis(400),
            c.notify("notifications/initialized", None),
        )
        .await;
        let err = outer
            .expect("notify không được treo quá self.timeout khi outbound_tx đầy")
            .expect_err("notify phải trả Err khi outbound_tx hết hạn");
        assert!(err.contains("quá") || err.contains("hết hạn"), "{err}");
    }
}
