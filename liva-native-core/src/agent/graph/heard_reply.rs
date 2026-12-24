//! N23 (R1-1): lịch sử hội thoại chỉ chứa phần người dùng đã nghe khi lượt bị
//! ngắt lời.
//!
//! Đơn vị là **mệnh đề** (đơn vị của `TtsChunker`): mỗi mệnh đề đã tổng hợp
//! kèm `seq_id` của gói âm thanh CUỐI CÙNG của nó. Mệnh đề được tính là "đã
//! nghe" khi mốc đã phát >= `seq_id` cuối đó. Mốc đã phát là cận trên (gói đã
//! vào hàng đợi loa) cho tới khi client gửi `OP_ACK_PLAYING` và lõi đọc nó.
//!
//! Cờ "bị ngắt lời" lưu NGOÀI nội dung tin (`context["interrupted_turn"]`),
//! nội dung tin không chứa chữ đánh dấu nào.
//!
//! Không dùng `seq_id` quấn vòng (`u32::wrapping_add` ở đường thoại): một lượt
//! không tới 2^32 gói, và so sánh `<=` chỉ đúng trong một lượt.

use super::super::state::AgentState;
use crate::crypto::EncryptionEngine;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

/// Khoá trong `AgentState.context` đánh dấu lượt bị ngắt lời.
pub const INTERRUPTED_TURN_KEY: &str = "interrupted_turn";

/// Số ký tự tối đa của phần trả lời dở ghi vào `turn_ledger.partial_reply`
/// (trước khi mã hoá). Chọn tay, chưa đo. Chỉ áp cho bản ghi `partial_reply`;
/// tin `assistant` trong checkpoint/lịch sử KHÔNG bị cắt bởi hằng này (nó đã
/// bị giới hạn bởi số mệnh đề đã nghe và bởi `trim_history`).
pub const MAX_PARTIAL_REPLY_CHARS: usize = 2000;

/// Một mệnh đề đã đưa cho TTS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpokenClause {
    pub text: String,
    /// `seq_id` của gói âm thanh đầu; biết được thì tính được phần đã nghe của một câu phát dở.
    pub first_seq_id: Option<u32>,
    /// `seq_id` của gói âm thanh cuối của mệnh đề; `None` nếu chưa tổng hợp
    /// xong (chưa có gói nào để người dùng nghe trọn mệnh đề).
    pub last_seq_id: Option<u32>,
}

impl SpokenClause {
    pub fn new(text: impl Into<String>, last_seq_id: Option<u32>) -> Self {
        Self {
            text: text.into(),
            first_seq_id: None,
            last_seq_id,
        }
    }

    /// Phần chữ đã nghe của câu đang phát dở, lùi về dấu phẩy gần nhất đã qua, và phần còn lại.
    /// Tính theo tỉ lệ gói đã phát trên số từ. Chưa qua dấu phẩy nào thì phần đã nghe rỗng.
    fn split_heard(&self, played: u32) -> (&str, &str) {
        let text = self.text.trim();
        let (Some(first), Some(last)) = (self.first_seq_id, self.last_seq_id) else {
            return ("", text);
        };
        if played < first || last < first {
            return ("", text);
        }
        let packets = u64::from(last - first) + 1;
        let heard = (u64::from(played - first) + 1).min(packets);
        let heard_words = text.split_whitespace().count() as u64 * heard / packets;
        let cut = text
            .char_indices()
            .filter(|&(_, c)| matches!(c, ',' | ';' | ':' | '—'))
            .map(|(i, c)| i + c.len_utf8())
            .take_while(|&end| text[..end].split_whitespace().count() as u64 <= heard_words)
            .last()
            .unwrap_or(0);
        (&text[..cut], text[cut..].trim_start())
    }
}

/// Kết quả của [`heard_assistant_message`].
#[derive(Debug, Clone, PartialEq)]
pub struct HeardReply {
    /// Tin `assistant` rút gọn, để ghi vào lịch sử. Không chứa chữ đánh dấu.
    pub message: Value,
    /// Số mệnh đề (k) đã nghe.
    pub clauses: usize,
}

/// Phần chữ đã nghe: các mệnh đề (theo thứ tự) có `last_seq_id <= played_upto`.
/// Dừng ở mệnh đề đầu tiên chưa nghe hết (không nhảy cóc). Mệnh đề toàn khoảng
/// trắng không tính vào k.
fn heard_parts(clauses: &[SpokenClause], played_upto: Option<u32>) -> Vec<&str> {
    let Some(played) = played_upto else {
        return Vec::new();
    };
    clauses
        .iter()
        .filter(|c| !c.text.trim().is_empty())
        .take_while(|c| c.last_seq_id.is_some_and(|s| s <= played))
        .map(|c| c.text.trim())
        .filter(|t| !t.is_empty())
        .collect()
}

/// Hàm thuần: danh sách mệnh đề kèm `seq_id` cuối và mốc đã phát → tin
/// `assistant` chứa đúng phần đã nghe, gồm cả các vế đã nghe trọn của câu đang phát dở. `None` khi
/// k = 0 (không thêm tin).
pub fn heard_assistant_message(
    clauses: &[SpokenClause],
    played_upto: Option<u32>,
) -> Option<HeardReply> {
    let mut parts = heard_parts(clauses, played_upto);
    let current = clauses
        .iter()
        .filter(|c| !c.text.trim().is_empty())
        .nth(parts.len());
    if let (Some(clause), Some(played)) = (current, played_upto) {
        let (heard, _) = clause.split_heard(played);
        if !heard.is_empty() {
            parts.push(heard);
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(HeardReply {
        message: json!({ "role": "assistant", "content": parts.join(" ") }),
        clauses: parts.len(),
    })
}

/// Cắt phần trả lời dở về [`MAX_PARTIAL_REPLY_CHARS`] ký tự rồi mã hoá bằng
/// cùng bộ mã hoá của DB, như `turn_ledger` dặn cho `partial_reply`. Lỗi mã
/// hoá thì trả `None`: thà không lưu còn hơn lưu plaintext.
pub fn partial_reply_for_ledger(crypto: &EncryptionEngine, text: &str) -> Option<String> {
    if text.trim().is_empty() {
        return None;
    }
    let cut: String = text.chars().take(MAX_PARTIAL_REPLY_CHARS).collect();
    crypto.encrypt(&cut).ok()
}

#[derive(Debug, Default)]
struct TrackerInner {
    clauses: Vec<SpokenClause>,
    played_upto: Option<u32>,
    /// Luồng TTS đã tổng hợp và phát hết toàn bộ mệnh đề của lượt.
    tts_finished: bool,
    /// Nút `chat_completion` (hoặc `vision`) đã trả `Ok` và lưu bản trả lời
    /// đầy đủ vào checkpoint; dùng để đồng bộ lại nếu người dùng ngắt lời trong
    /// lúc TTS vẫn đang phát sau khi LLM đã sinh xong (N23 post-LLM).
    full_reply_saved: bool,
    completed_turn_id: Option<String>,
    completed_turn_close: Option<tokio::task::JoinHandle<()>>,
    /// Lý do huỷ lượt thoại (N13j): `Some(true)` = ngắt lời bằng giọng (`barge_in`),
    /// `Some(false)` = huỷ không phải ngắt lời (`session_cancelled`), `None` = chưa đánh dấu.
    /// Chỉ ghi lần đầu khi actor huỷ lượt cũ.
    barge_in_cancel: Option<bool>,
    /// Câu nói trong lúc model nghĩ. Người dùng nghe thấy, nhưng không thuộc câu trả lời.
    filler: Option<&'static str>,
    fate: TurnFate,
    /// Đã bắt đầu chạy một công cụ có tác dụng phụ.
    side_effect: bool,
    fate_changed: Arc<tokio::sync::Notify>,
}

impl TrackerInner {
    /// Phần của mệnh đề thuộc câu trả lời. Rỗng nếu cả mệnh đề là câu nói lúc chờ; mệnh đề rỗng
    /// không được tính là đã nghe và không được nói tiếp.
    fn reply_part(&self, clause: String) -> String {
        match self.filler.and_then(|f| clause.trim().strip_prefix(f)) {
            Some(rest) => rest.trim_start().to_string(),
            None => clause,
        }
    }
}

/// Lượt có được ghi vào trí nhớ dài hạn không.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum TurnFate {
    /// Không ai trì hoãn: ghi ngay.
    #[default]
    Kept,
    /// Chưa phát tiếng nào, còn có thể bị ghép vào câu nói tiếp.
    Undecided,
    /// Đã ghép vào lượt sau.
    Dropped,
}

/// Bộ ghi dùng chung giữa nơi phát (đường thoại) và đồ thị: nơi phát ghi
/// mệnh đề đã tổng hợp và mốc đã phát; đồ thị đọc khi lượt bị huỷ. Bản mặc
/// định rỗng ⇒ k = 0 ⇒ hành vi như trước N23.
#[derive(Debug, Clone, Default)]
pub struct SpokenTracker {
    inner: Arc<Mutex<TrackerInner>>,
}

impl SpokenTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, TrackerInner> {
        // Mutex bị nhiễm độc chỉ vì một luồng khác panic; dữ liệu vẫn dùng được.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Báo trước câu sẽ nói trong lúc model nghĩ, để nó không vào lịch sử hội thoại.
    pub fn set_filler(&self, filler: &'static str) {
        self.lock().filler = Some(filler.trim());
    }

    pub fn is_filler(&self, text: &str) -> bool {
        self.lock().filler.is_some_and(|f| f == text.trim())
    }

    pub fn record_clause(&self, text: impl Into<String>, last_seq_id: Option<u32>) {
        let mut g = self.lock();
        let text = g.reply_part(text.into());
        g.clauses.push(SpokenClause::new(text, last_seq_id));
    }

    /// Bắt đầu gửi tiếng của một mệnh đề. Ghi ngay từ gói đầu: bị ngắt lời lúc còn đang tổng hợp
    /// thì mệnh đề vẫn nằm trong phần cần nói tiếp. Chưa có `last_seq_id` nên chưa tính là đã nghe.
    pub fn begin_clause(&self, text: impl Into<String>, first_seq_id: u32) {
        let mut g = self.lock();
        let mut clause = SpokenClause::new(g.reply_part(text.into()), None);
        clause.first_seq_id = Some(first_seq_id);
        g.clauses.push(clause);
    }

    /// Gửi xong mệnh đề mở bằng [`Self::begin_clause`].
    pub fn finish_clause(&self, last_seq_id: Option<u32>) {
        if let Some(clause) = self.lock().clauses.last_mut() {
            clause.last_seq_id = last_seq_id;
        }
    }

    /// Nâng mốc đã phát (chỉ tăng, không lùi).
    pub fn mark_played(&self, seq_id: u32) {
        let mut g = self.lock();
        g.played_upto = Some(g.played_upto.map_or(seq_id, |p| p.max(seq_id)));
    }

    pub fn snapshot(&self) -> (Vec<SpokenClause>, Option<u32>) {
        let g = self.lock();
        (g.clauses.clone(), g.played_upto)
    }

    /// Tin `assistant` của phần đã nghe, nếu k >= 1.
    pub fn heard_reply(&self) -> Option<HeardReply> {
        let (clauses, played) = self.snapshot();
        heard_assistant_message(&clauses, played)
    }

    /// Đánh dấu luồng TTS đã tổng hợp xong toàn bộ mệnh đề của lượt.
    pub fn mark_tts_finished(&self) {
        self.lock().tts_finished = true;
    }

    /// Ghi nhận đồ thị đã hoàn tất nút sinh và lưu bản trả lời đầy đủ vào checkpoint.
    pub fn record_turn_completed(
        &self,
        turn_id: Option<String>,
        close_handle: Option<tokio::task::JoinHandle<()>>,
    ) {
        let mut g = self.lock();
        g.full_reply_saved = true;
        g.completed_turn_id = turn_id;
        g.completed_turn_close = close_handle;
    }

    /// Trả `true` nếu lượt này đã hoàn tất nút sinh (và lưu bản trả lời đầy đủ vào checkpoint).
    pub fn was_full_reply_saved(&self) -> bool {
        self.lock().full_reply_saved
    }

    /// Trả `true` chỉ khi TTS đã phát xong toàn bộ mệnh đề VÀ mọi mệnh đề không
    /// rỗng đều đã có `last_seq_id <= played_upto`.
    pub fn all_clauses_heard(&self) -> bool {
        let g = self.lock();
        if !g.tts_finished {
            return false;
        }
        let non_empty_count = g
            .clauses
            .iter()
            .filter(|c| !c.text.trim().is_empty())
            .count();
        if non_empty_count == 0 {
            return false;
        }
        heard_parts(&g.clauses, g.played_upto).len() == non_empty_count
    }

    /// Lấy một lần `turn_id` và `JoinHandle` đóng sổ của lượt đã hoàn tất nút sinh.
    pub(crate) fn take_completed_turn_meta(
        &self,
    ) -> (Option<String>, Option<tokio::task::JoinHandle<()>>) {
        let mut g = self.lock();
        (g.completed_turn_id.take(), g.completed_turn_close.take())
    }

    /// Đánh dấu lý do huỷ lượt (chỉ ghi lần đầu; các lần sau giữ nguyên).
    pub fn mark_cancel_reason(&self, is_barge_in: bool) {
        self.lock().barge_in_cancel.get_or_insert(is_barge_in);
    }

    /// Lượt này bị huỷ do ngắt lời bằng giọng (`true`) hay lý do khác (`false`).
    pub fn is_barge_in_cancel(&self) -> bool {
        self.lock().barge_in_cancel.unwrap_or(false)
    }

    /// Hoãn ghi trí nhớ dài hạn tới khi biết lượt này không bị ghép vào câu nói tiếp.
    pub fn defer_turn(&self) {
        self.lock().fate = TurnFate::Undecided;
    }

    pub fn is_turn_undecided(&self) -> bool {
        self.lock().fate == TurnFate::Undecided
    }

    /// Lượt đã có tiếng, đã xong hoặc bị huỷ theo cách khác: giữ như thường.
    pub fn keep_turn(&self) {
        let mut g = self.lock();
        if g.fate == TurnFate::Undecided {
            g.fate = TurnFate::Kept;
            g.fate_changed.notify_waiters();
        }
    }

    /// Bỏ lượt để ghép vào câu nói tiếp. `false` khi đã phát tiếng hoặc công cụ có tác dụng
    /// phụ đã chạy.
    pub fn try_drop_turn(&self) -> bool {
        let mut g = self.lock();
        if g.fate != TurnFate::Undecided || g.side_effect {
            return false;
        }
        g.fate = TurnFate::Dropped;
        g.fate_changed.notify_waiters();
        true
    }

    /// Gọi ngay trước khi chạy công cụ có tác dụng phụ. `false` thì không được chạy: lượt đã
    /// bị ghép. Cùng khoá với [`Self::try_drop_turn`] nên hai việc không xảy ra cùng lúc.
    pub fn begin_side_effect(&self) -> bool {
        let mut g = self.lock();
        if g.fate == TurnFate::Dropped {
            return false;
        }
        g.side_effect = true;
        true
    }

    /// Chờ tới khi biết số phận của lượt; `true` là được ghi trí nhớ.
    pub async fn turn_kept(&self) -> bool {
        let changed = Arc::clone(&self.lock().fate_changed);
        loop {
            let notified = changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let fate = self.lock().fate;
            match fate {
                TurnFate::Undecided => notified.await,
                fate => return fate == TurnFate::Kept,
            }
        }
    }

    /// N76: tách danh sách mệnh đề hiện tại theo đúng ranh giới "đã nghe" của N23:
    /// trả về `(already_heard, remaining)` trong đó `remaining` bắt đầu ngay từ
    /// đầu mệnh đề đầu tiên chưa được client xác nhận phát xong (`last_seq_id > played_upto`
    /// hoặc chưa có `played_upto`). Câu đang phát dở được cắt ở dấu phẩy gần nhất đã qua. Mệnh đề
    /// toàn khoảng trắng bị bỏ qua như `heard_parts`.
    pub fn split_for_resume(&self) -> (Vec<String>, Vec<String>) {
        let g = self.lock();
        let non_empty: Vec<&SpokenClause> = g
            .clauses
            .iter()
            .filter(|c| !c.text.trim().is_empty())
            .collect();
        let heard_count = match g.played_upto {
            Some(played) => non_empty
                .iter()
                .take_while(|c| c.last_seq_id.is_some_and(|s| s <= played))
                .count(),
            None => 0,
        };
        let mut already_heard: Vec<String> = non_empty[..heard_count]
            .iter()
            .map(|c| c.text.trim().to_string())
            .collect();
        let mut remaining: Vec<String> = non_empty[heard_count..]
            .iter()
            .map(|c| c.text.trim().to_string())
            .collect();
        if let (Some(clause), Some(played)) = (non_empty.get(heard_count), g.played_upto) {
            let (heard, rest) = clause.split_heard(played);
            if !heard.is_empty() && !rest.is_empty() {
                already_heard.push(heard.to_string());
                remaining[0] = rest.to_string();
            }
        }
        (already_heard, remaining)
    }

    /// N76 × N23: dựng `SpokenTracker` cho pha nói tiếp sau ngắt lời giả.
    /// Các mệnh đề đã nghe trước lúc tạm dừng được ghi ở `seq_id = 0` (`played_upto = Some(0)`),
    /// còn phần mệnh đề phát lại phải được phát với `seq_id >= 1` để phần sẽ đọc lại
    /// **không** bị tính là "đã nghe" cho tới khi client gửi `AckPlaying` thật.
    pub fn from_resumed_heard(already_heard: &[String], was_full_reply_saved: bool) -> Self {
        let tracker = Self::new();
        {
            let mut g = tracker.lock();
            for clause in already_heard {
                if !clause.trim().is_empty() {
                    g.clauses.push(SpokenClause::new(clause.trim(), Some(0)));
                }
            }
            if !g.clauses.is_empty() {
                g.played_upto = Some(0);
            }
            g.full_reply_saved = was_full_reply_saved;
        }
        tracker
    }
}

/// Hàm thuần (N23 post-LLM): đồng bộ lại `AgentState` đã lưu checkpoint khi LLM
/// sinh xong sớm nhưng người dùng ngắt lời lúc TTS vẫn đang phát.
///
/// - Nếu người dùng đã nghe đủ mọi mệnh đề (`all_clauses_heard`) hoặc nút sinh
///   chưa từng lưu bản đầy đủ (`!was_full_reply_saved`): giữ nguyên, trả `false`.
/// - Nếu đã nghe `k >= 1` mệnh đề: thay tin `assistant` cuối bằng đúng `k` mệnh
///   đề đã nghe và gắn `context["interrupted_turn"] = {"clauses": k}` (không thêm
///   chữ đánh dấu vào `content`).
/// - Nếu `k == 0`: gỡ tin `assistant` chưa nghe khỏi cuối `messages` và xoá cờ
///   `interrupted_turn`.
pub fn reconcile_interrupted_state(state: &mut AgentState, tracker: &SpokenTracker) -> bool {
    if !tracker.was_full_reply_saved() || tracker.all_clauses_heard() {
        return false;
    }

    let last_is_assistant = state
        .messages
        .last()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        == Some("assistant");

    match (last_is_assistant, tracker.heard_reply()) {
        (true, Some(heard)) => {
            if let Some(last) = state.messages.last_mut() {
                *last = heard.message;
            }
            state.context.insert(
                INTERRUPTED_TURN_KEY.to_string(),
                json!({ "clauses": heard.clauses }),
            );
            state.trim_history();
            state.current_node = "__END__".to_string();
            true
        }
        (true, None) => {
            state.messages.pop();
            state.context.remove(INTERRUPTED_TURN_KEY);
            state.current_node = "__END__".to_string();
            true
        }
        (false, Some(heard)) => {
            state.messages.push(heard.message);
            state.context.insert(
                INTERRUPTED_TURN_KEY.to_string(),
                json!({ "clauses": heard.clauses }),
            );
            state.trim_history();
            state.current_node = "__END__".to_string();
            true
        }
        (false, None) => false,
    }
}

/// Tải checkpoint của `thread_id`, áp [`reconcile_interrupted_state`] và lưu lại
/// nếu có thay đổi.
pub async fn reconcile_interrupted_checkpoint(
    cp: &super::super::memory::SqliteCheckpointer,
    thread_id: &str,
    tracker: &SpokenTracker,
) -> Result<bool, String> {
    if !tracker.was_full_reply_saved() || tracker.all_clauses_heard() {
        return Ok(false);
    }
    let Some(mut saved) = cp.load_checkpoint(thread_id).await? else {
        return Ok(false);
    };
    if !reconcile_interrupted_state(&mut saved, tracker) {
        return Ok(false);
    }
    cp.save_checkpoint(thread_id, &saved).await?;
    Ok(true)
}

/// Đồng bộ cả checkpoint hội thoại lẫn dòng `turn_ledger` (với `partial_reply`
/// cắt độ dài và mã hoá) khi lượt bị ngắt lời trong lúc TTS phát sau khi LLM đã
/// sinh xong.
pub async fn reconcile_interrupted_turn(
    state_shared: &crate::AppState,
    thread_id: &str,
    tracker: &SpokenTracker,
) -> Result<bool, String> {
    if !tracker.was_full_reply_saved() || tracker.all_clauses_heard() {
        return Ok(false);
    }
    let cp = super::super::memory::SqliteCheckpointer::new(
        Arc::new(state_shared.db.clone()),
        state_shared.crypto.clone(),
    );
    let cp_updated = reconcile_interrupted_checkpoint(&cp, thread_id, tracker).await?;

    let (turn_id, close_handle) = tracker.take_completed_turn_meta();
    let ledger_updated = if let Some(tid) = turn_id {
        let partial_encrypted = tracker
            .heard_reply()
            .and_then(|h| {
                h.message
                    .get("content")
                    .and_then(|c| c.as_str())
                    .map(str::to_string)
            })
            .and_then(|text| partial_reply_for_ledger(&state_shared.crypto, &text));
        super::turn_record::reconcile_completed_turn_interrupted(
            &state_shared.db,
            &tid,
            close_handle,
            partial_encrypted,
        )
        .await?
    } else {
        false
    };

    Ok(cp_updated || ledger_updated)
}

/// N76 × N23: khôi phục bản trả lời đầy đủ trong checkpoint (gỡ cờ `interrupted_turn`)
/// khi pha nói tiếp sau ngắt lời giả đã phát xong trọn vẹn phần mệnh đề còn lại.
pub async fn restore_resumed_checkpoint_full_reply(
    state_shared: &crate::AppState,
    thread_id: &str,
    full_content: &str,
) -> Result<bool, String> {
    if full_content.trim().is_empty() {
        return Ok(false);
    }
    let cp = super::super::memory::SqliteCheckpointer::new(
        Arc::new(state_shared.db.clone()),
        state_shared.crypto.clone(),
    );
    let Some(mut saved) = cp.load_checkpoint(thread_id).await? else {
        return Ok(false);
    };
    let full_msg = json!({ "role": "assistant", "content": full_content.trim() });
    let last_is_assistant = saved
        .messages
        .last()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        == Some("assistant");
    if last_is_assistant {
        if let Some(last) = saved.messages.last_mut() {
            *last = full_msg;
        }
    } else {
        saved.messages.push(full_msg);
    }
    saved.context.remove(INTERRUPTED_TURN_KEY);
    saved.trim_history();
    saved.current_node = "__END__".to_string();
    cp.save_checkpoint(thread_id, &saved).await?;
    Ok(true)
}

/// Móc phục hồi cho `StateGraph::set_error_recovery`: nút trả `Err` (lượt bị
/// huỷ) mà người dùng đã nghe k >= 1 mệnh đề thì state lưu checkpoint có thêm
/// tin `assistant` gồm đúng k mệnh đề; k = 0 thì không đổi gì (`None`).
pub fn interrupted_turn_recovery(
    tracker: SpokenTracker,
) -> impl Fn(AgentState, &str) -> Option<AgentState> + Send + Sync + 'static {
    move |mut state: AgentState, _err: &str| {
        let heard = tracker.heard_reply()?;
        state.messages.push(heard.message);
        state.context.insert(
            INTERRUPTED_TURN_KEY.to_string(),
            json!({ "clauses": heard.clauses }),
        );
        state.trim_history();
        state.current_node = "__END__".to_string();
        Some(state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn luot_bi_ghep_khong_ghi_tri_nho_con_luot_co_tieng_thi_ghi() {
        assert!(
            SpokenTracker::new().turn_kept().await,
            "không hoãn thì ghi ngay"
        );

        for (merged, expected) in [(true, false), (false, true)] {
            let t = SpokenTracker::new();
            t.defer_turn();
            let waiter = tokio::spawn({
                let t = t.clone();
                async move { t.turn_kept().await }
            });
            tokio::task::yield_now().await;
            assert!(!waiter.is_finished());
            if merged {
                assert!(t.try_drop_turn());
            }
            t.keep_turn();
            assert_eq!(waiter.await.unwrap(), expected);
        }
    }

    #[test]
    fn cong_cu_co_tac_dung_phu_va_viec_ghep_loai_tru_nhau() {
        let t = SpokenTracker::new();
        t.defer_turn();
        assert!(t.begin_side_effect());
        assert!(!t.try_drop_turn(), "đã gọi công cụ thì không ghép");

        let t = SpokenTracker::new();
        t.defer_turn();
        assert!(t.try_drop_turn());
        assert!(!t.begin_side_effect(), "đã ghép thì không gọi công cụ nữa");

        let t = SpokenTracker::new();
        t.defer_turn();
        t.keep_turn();
        assert!(!t.try_drop_turn(), "đã có tiếng thì không ghép");
    }

    #[test]
    fn cau_dang_phat_do_van_con_trong_phan_noi_tiep_va_giu_ve_da_nghe() {
        let cau = "Hà Nội hôm nay có mây, trời khá lạnh, bạn nhớ mặc thêm áo ấm.";
        let t = SpokenTracker::new();
        t.begin_clause(cau, 10);
        t.mark_played(12);
        // Còn đang tổng hợp: chưa biết dài bao nhiêu nên chưa tính là đã nghe, nhưng không được mất.
        assert_eq!(t.heard_reply(), None);
        assert_eq!(t.split_for_resume(), (vec![], vec![cau.to_string()]));

        t.finish_clause(Some(24));
        assert_eq!(t.heard_reply(), None, "chưa qua dấu phẩy nào");
        t.mark_played(17);
        let heard = t.heard_reply().expect("đã nghe trọn vế đầu");
        assert_eq!(heard.message["content"], "Hà Nội hôm nay có mây,");
        assert_eq!(
            t.split_for_resume(),
            (
                vec!["Hà Nội hôm nay có mây,".to_string()],
                vec!["trời khá lạnh, bạn nhớ mặc thêm áo ấm.".to_string()]
            )
        );
        t.mark_tts_finished();
        assert!(!t.all_clauses_heard());
        t.mark_played(24);
        assert!(t.all_clauses_heard());
        assert_eq!(t.heard_reply().unwrap().message["content"], cau);
    }

    #[test]
    fn cau_noi_luc_cho_khong_vao_lich_su_va_khong_noi_lai() {
        let t = SpokenTracker::new();
        t.set_filler("Để tôi nghĩ một chút. ");
        assert!(t.is_filler("Để tôi nghĩ một chút. "));
        t.begin_clause("Để tôi nghĩ một chút.", 0);
        t.finish_clause(Some(2));
        t.mark_played(2);
        assert_eq!(t.heard_reply(), None);
        assert_eq!(t.split_for_resume(), (vec![], vec![]));

        t.record_clause("Hết 890 nghìn.", Some(5));
        t.mark_played(5);
        t.mark_tts_finished();
        assert_eq!(
            t.heard_reply().unwrap().message["content"],
            "Hết 890 nghìn."
        );
        assert!(t.all_clauses_heard());

        // Bộ cắt câu có thể gộp câu chờ với câu trả lời đầu.
        let t = SpokenTracker::new();
        t.set_filler("Để tôi nghĩ một chút.");
        t.record_clause("Để tôi nghĩ một chút. Hết 890 nghìn.", Some(1));
        t.mark_played(1);
        assert_eq!(
            t.heard_reply().unwrap().message["content"],
            "Hết 890 nghìn."
        );
    }

    #[test]
    fn dung_o_menh_de_dau_tien_chua_nghe() {
        let c = vec![
            SpokenClause::new("a", Some(1)),
            SpokenClause::new("b", Some(9)),
            SpokenClause::new("c", Some(3)),
        ];
        let r = heard_assistant_message(&c, Some(5)).unwrap();
        assert_eq!(r.clauses, 1, "không nhảy cóc qua mệnh đề b");
        assert_eq!(r.message["content"], "a");
    }

    #[test]
    fn menh_de_trong_chua_xong_khong_chan_cac_menh_de_sau() {
        let c = vec![
            SpokenClause::new("a", Some(1)),
            SpokenClause::new("  ", None),
            SpokenClause::new("b", Some(2)),
        ];
        let r = heard_assistant_message(&c, Some(5)).unwrap();
        assert_eq!(r.clauses, 2);
        assert_eq!(r.message["content"], "a b");
    }

    #[test]
    fn mark_played_chi_tang() {
        let t = SpokenTracker::new();
        t.mark_played(7);
        t.mark_played(3);
        assert_eq!(t.snapshot().1, Some(7));
    }

    #[test]
    fn partial_reply_cat_do_dai_va_ma_hoa() {
        let crypto = EncryptionEngine::new("n23-partial-reply-test-key-32-by");
        let dai = "ê".repeat(MAX_PARTIAL_REPLY_CHARS + 50);
        let enc = partial_reply_for_ledger(&crypto, &dai).expect("mã hoá được");
        assert!(enc.starts_with("v2:"), "phải là bản mã, không plaintext");
        let plain = crypto.try_decrypt(&enc).expect("giải mã được");
        assert_eq!(plain.chars().count(), MAX_PARTIAL_REPLY_CHARS);
        assert!(partial_reply_for_ledger(&crypto, "  ").is_none());
    }

    #[test]
    fn reconcile_state_cat_ve_dung_k_menh_de_va_go_khi_k_bang_0() {
        let mut st = AgentState {
            messages: vec![
                json!({"role": "user", "content": "kể chuyện cổ tích"}),
                json!({"role": "assistant", "content": "Câu một. Câu hai. Câu ba."}),
            ],
            current_node: "__END__".to_string(),
            context: Default::default(),
        };

        // Chưa lưu bản đầy đủ -> no-op
        let unsaved = SpokenTracker::new();
        unsaved.record_clause("Câu một.", Some(1));
        assert!(!reconcile_interrupted_state(&mut st, &unsaved));
        assert_eq!(st.messages[1]["content"], "Câu một. Câu hai. Câu ba.");

        // Đã lưu bản đầy đủ, TTS đã tổng hợp 3 mệnh đề, người dùng mới nghe 1 mệnh đề (k=1)
        let t_k1 = SpokenTracker::new();
        t_k1.record_clause("Câu một.", Some(1));
        t_k1.record_clause("Câu hai.", Some(4));
        t_k1.record_clause("Câu ba.", Some(8));
        t_k1.mark_tts_finished();
        t_k1.mark_played(1);
        t_k1.record_turn_completed(None, None);
        assert!(!t_k1.all_clauses_heard());
        assert!(reconcile_interrupted_state(&mut st, &t_k1));
        assert_eq!(st.messages.len(), 2);
        assert_eq!(st.messages[1]["content"], "Câu một.");
        assert_eq!(st.context[INTERRUPTED_TURN_KEY]["clauses"], 1);
        assert!(st.messages[1].get("interrupted").is_none());

        // k = 0 -> gỡ tin assistant chưa nghe và bỏ cờ interrupted_turn
        let mut st_k0 = AgentState {
            messages: vec![
                json!({"role": "user", "content": "kể chuyện"}),
                json!({"role": "assistant", "content": "Câu một. Câu hai."}),
            ],
            current_node: "__END__".to_string(),
            context: Default::default(),
        };
        let t_k0 = SpokenTracker::new();
        t_k0.record_clause("Câu một.", Some(1));
        t_k0.record_turn_completed(None, None);
        assert!(reconcile_interrupted_state(&mut st_k0, &t_k0));
        assert_eq!(st_k0.messages.len(), 1);
        assert_eq!(st_k0.messages[0]["role"], "user");
        assert!(!st_k0.context.contains_key(INTERRUPTED_TURN_KEY));
    }

    #[test]
    fn reconcile_state_giu_nguyen_khi_da_nghe_du_va_cat_khi_tts_chua_xong() {
        // TTS chưa kết thúc mệnh đề cuối -> dù đã ack 2 mệnh đề đầu vẫn phải cắt (chưa nghe hết)
        let t_partial_tts = SpokenTracker::new();
        t_partial_tts.record_clause("Câu một.", Some(1));
        t_partial_tts.record_clause("Câu hai.", Some(4));
        t_partial_tts.mark_played(4);
        t_partial_tts.record_turn_completed(None, None);
        assert!(!t_partial_tts.all_clauses_heard());

        let mut st = AgentState {
            messages: vec![
                json!({"role": "user", "content": "kể tiếp"}),
                json!({"role": "assistant", "content": "Câu một. Câu hai. Câu ba."}),
            ],
            current_node: "__END__".to_string(),
            context: Default::default(),
        };
        assert!(reconcile_interrupted_state(&mut st, &t_partial_tts));
        assert_eq!(st.messages[1]["content"], "Câu một. Câu hai.");
        assert_eq!(st.context[INTERRUPTED_TURN_KEY]["clauses"], 2);

        // TTS đã kết thúc đủ 3 mệnh đề và client đã ack tới seq cuối -> giữ nguyên toàn bộ
        let t_all = SpokenTracker::new();
        t_all.record_clause("Câu một.", Some(1));
        t_all.record_clause("Câu hai.", Some(4));
        t_all.record_clause("Câu ba.", Some(8));
        t_all.mark_tts_finished();
        t_all.mark_played(8);
        t_all.record_turn_completed(None, None);
        assert!(t_all.all_clauses_heard());

        let mut st_full = AgentState {
            messages: vec![
                json!({"role": "user", "content": "kể tiếp"}),
                json!({"role": "assistant", "content": "Câu một. Câu hai. Câu ba."}),
            ],
            current_node: "__END__".to_string(),
            context: Default::default(),
        };
        assert!(!reconcile_interrupted_state(&mut st_full, &t_all));
        assert_eq!(st_full.messages[1]["content"], "Câu một. Câu hai. Câu ba.");
        assert!(!st_full.context.contains_key(INTERRUPTED_TURN_KEY));
    }

    #[test]
    fn cancel_reason_defaults_to_false_and_first_mark_wins() {
        let default_tracker = SpokenTracker::new();
        assert!(!default_tracker.is_barge_in_cancel());

        let barge_in_tracker = SpokenTracker::new();
        barge_in_tracker.mark_cancel_reason(true);
        barge_in_tracker.mark_cancel_reason(false);
        assert!(barge_in_tracker.is_barge_in_cancel());

        let session_tracker = SpokenTracker::new();
        session_tracker.mark_cancel_reason(false);
        session_tracker.mark_cancel_reason(true);
        assert!(!session_tracker.is_barge_in_cancel());
    }

    #[test]
    fn split_for_resume_and_from_resumed_heard_preserve_n23_invariant() {
        let orig = SpokenTracker::new();
        orig.record_clause("Mệnh đề một.", Some(1));
        orig.record_clause("Mệnh đề hai.", Some(4));
        orig.record_clause("Mệnh đề ba.", Some(7));
        // Người dùng mới nghe xong Mệnh đề một (seq 1), đang ở giữa Mệnh đề hai (seq 2 < 4)
        orig.mark_played(2);
        orig.record_turn_completed(None, None);

        let (heard, remaining) = orig.split_for_resume();
        assert_eq!(heard, vec!["Mệnh đề một.".to_string()]);
        assert_eq!(
            remaining,
            vec!["Mệnh đề hai.".to_string(), "Mệnh đề ba.".to_string()]
        );

        // N23: dựng tracker pha nói tiếp; các mệnh đề phát lại có seq_id >= 1 KHÔNG được
        // tính là "đã nghe" trước khi client gửi AckPlaying.
        let resumed = SpokenTracker::from_resumed_heard(&heard, orig.was_full_reply_saved());
        resumed.record_clause("Mệnh đề hai.", Some(3));
        resumed.record_clause("Mệnh đề ba.", Some(6));
        assert!(resumed.was_full_reply_saved());

        let before_ack = resumed.heard_reply().expect("phải giữ Mệnh đề một");
        assert_eq!(before_ack.clauses, 1);
        assert_eq!(before_ack.message["content"], "Mệnh đề một.");

        // Sau khi client ack hết Mệnh đề hai (seq 3): cộng dồn đúng 2 mệnh đề, không lặp.
        resumed.mark_played(3);
        let after_ack = resumed.heard_reply().expect("phải có 2 mệnh đề");
        assert_eq!(after_ack.clauses, 2);
        assert_eq!(after_ack.message["content"], "Mệnh đề một. Mệnh đề hai.");

        // Khi k = 0 (chưa nghe gì): remaining gồm cả 3 mệnh đề, heard_reply trước ack là None.
        let zero = SpokenTracker::new();
        zero.record_clause("Một.", Some(2));
        zero.record_clause("Hai.", Some(5));
        let (h0, r0) = zero.split_for_resume();
        assert!(h0.is_empty());
        assert_eq!(r0, vec!["Một.".to_string(), "Hai.".to_string()]);
        let resumed0 = SpokenTracker::from_resumed_heard(&h0, false);
        resumed0.record_clause("Một.", Some(2));
        assert!(resumed0.heard_reply().is_none());
    }
}
