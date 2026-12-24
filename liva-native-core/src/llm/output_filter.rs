use serde::{Deserialize, Serialize};

pub const OPEN_TAGS: &[&str] = &[
    "<think>",
    "<thought>",
    "<analysis>",
    "<reasoning>",
    "<channel_thought>",
    "<|channel>analysis",
    "<|channel>thought",
    "<|channel|>analysis<|message|>",
    "<|channel|>analysis",
    "<|channel|>thought<|message|>",
    "<|channel|>thought",
];

pub const CLOSE_TAGS: &[&str] = &[
    "</think>",
    "</thought>",
    "</analysis>",
    "</reasoning>",
    "</channel_thought>",
    "<channel|>",
    "<|channel>final",
    "<|channel|>final<|message|>",
    "<|channel|>final",
];

/// Các cặp thẻ khối dữ liệu nội bộ của LIVA (K162 / K159-1).
///
/// Toàn bộ thẻ và nội dung bên trong bị tước bỏ hoàn toàn khỏi cả `VisibleText`
/// lẫn `Reasoning` (fail-closed khi mở mà chưa đóng ở EOF).
pub const INTERNAL_BLOCK_TAGS: &[(&str, &str)] = &[
    ("<recalled_memory>", "</recalled_memory>"),
    ("<user_profile>", "</user_profile>"),
    ("<tool_result>", "</tool_result>"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum StreamState {
    #[default]
    Visible,
    Thought,
    /// Đang ở bên trong khối nội bộ bị tước bỏ hoàn toàn (không phát sang UI).
    Suppressed {
        close_tag: &'static str,
        resume_in_thought: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MatchedAction {
    EnterThought,
    ExitThought,
    EnterSuppressed(&'static str),
    StripStrayClose,
}

/// Strongly-typed stream chunk representing demuxed token channels.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum StreamChunk {
    /// Internal reasoning token piece (from inside <think>...</think>).
    Reasoning(String),
    /// User-visible content piece.
    VisibleText(String),
    /// Control signal / heartbeat.
    Heartbeat,
}

/// Tauri IPC streaming payload matching the frontend `ai_stream_chunk` event format for `WidgetApp.vue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TauriIpcChunk {
    #[serde(rename = "textChunk")]
    pub text_chunk: String,
    #[serde(rename = "isThought")]
    pub is_thought: bool,
}

impl StreamChunk {
    /// Convert a stream chunk to a Tauri IPC compatible payload if applicable.
    pub fn to_tauri_ipc_chunk(&self) -> Option<TauriIpcChunk> {
        match self {
            StreamChunk::Reasoning(s) => Some(TauriIpcChunk {
                text_chunk: s.clone(),
                is_thought: true,
            }),
            StreamChunk::VisibleText(s) => Some(TauriIpcChunk {
                text_chunk: s.clone(),
                is_thought: false,
            }),
            StreamChunk::Heartbeat => None,
        }
    }
}

/// Real-time streaming Chain-of-Thought (CoT) and Visible Text Demuxer.
#[derive(Debug, Default)]
pub struct ReasoningStreamSplitter {
    state: StreamState,
    pending: String,
    byte_buffer: Vec<u8>,
}

impl ReasoningStreamSplitter {
    /// Create a new splitter starting in visible text mode.
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a splitter with explicit initial reasoning state.
    pub fn with_initial_thought(in_thought: bool) -> Self {
        Self {
            state: if in_thought {
                StreamState::Thought
            } else {
                StreamState::Visible
            },
            pending: String::new(),
            byte_buffer: Vec::new(),
        }
    }

    /// Detect chat templates that already opened a reasoning channel in the
    /// assistant prefix (e.g. `assistant\n<think>\n`), so generation begins in thought mode.
    pub fn from_prompt_tail(prompt: &str) -> Self {
        let prompt = prompt.trim_end().to_ascii_lowercase();
        let in_thought = OPEN_TAGS.iter().any(|marker| prompt.ends_with(marker));
        Self::with_initial_thought(in_thought)
    }

    /// Return true if the demuxer is currently inside a reasoning block.
    pub fn is_in_thought(&self) -> bool {
        matches!(
            self.state,
            StreamState::Thought
                | StreamState::Suppressed {
                    resume_in_thought: true,
                    ..
                }
        )
    }

    /// Process a stream token string and produce typed `StreamChunk`s.
    pub fn process_token(&mut self, token: &str) -> Vec<StreamChunk> {
        self.pending.push_str(token);
        self.extract_chunks()
    }

    /// Process raw streaming bytes with UTF-8 split boundary resilience.
    pub fn process_bytes(&mut self, bytes: &[u8]) -> Vec<StreamChunk> {
        self.byte_buffer.extend_from_slice(bytes);

        // Find longest valid UTF-8 prefix in byte_buffer
        let mut valid_up_to = 0;
        let total_len = self.byte_buffer.len();

        while valid_up_to < total_len {
            match std::str::from_utf8(&self.byte_buffer[valid_up_to..]) {
                Ok(_) => {
                    valid_up_to = total_len;
                    break;
                }
                Err(e) => {
                    let valid_len = e.valid_up_to();
                    valid_up_to += valid_len;
                    if e.error_len().is_none() {
                        // Incomplete UTF-8 character at the end of the buffer (1-3 bytes)
                        break;
                    } else {
                        // Invalid byte: skip it safely
                        valid_up_to += 1;
                    }
                }
            }
        }

        if valid_up_to > 0 {
            if let Ok(valid_str) = std::str::from_utf8(&self.byte_buffer[..valid_up_to]) {
                self.pending.push_str(valid_str);
            }
            self.byte_buffer.drain(..valid_up_to);
        }

        self.extract_chunks()
    }

    /// Extract chunks from `self.pending`.
    fn extract_chunks(&mut self) -> Vec<StreamChunk> {
        let mut chunks = Vec::new();

        loop {
            match self.state {
                StreamState::Suppressed {
                    close_tag,
                    resume_in_thought,
                } => {
                    if let Some((pos, len)) = earliest_marker(&self.pending, &[close_tag]) {
                        self.pending.drain(..pos + len);
                        self.state = if resume_in_thought {
                            StreamState::Thought
                        } else {
                            StreamState::Visible
                        };
                        continue;
                    }
                    let retained = marker_prefix_suffix_len(&self.pending, &[close_tag]);
                    let mut drop_len = self.pending.len().saturating_sub(retained);
                    drop_len = floor_char_boundary(&self.pending, drop_len);
                    if drop_len > 0 {
                        self.pending.drain(..drop_len);
                    }
                    break;
                }
                StreamState::Visible | StreamState::Thought => {
                    let in_thought = self.state == StreamState::Thought;
                    if let Some((pos, len, action)) =
                        earliest_state_marker(&self.pending, in_thought)
                    {
                        if pos > 0 {
                            let text = self.pending[..pos].to_string();
                            if in_thought {
                                chunks.push(StreamChunk::Reasoning(text));
                            } else {
                                chunks.push(StreamChunk::VisibleText(text));
                            }
                        }
                        self.pending.drain(..pos + len);
                        match action {
                            MatchedAction::EnterThought => self.state = StreamState::Thought,
                            MatchedAction::ExitThought => self.state = StreamState::Visible,
                            MatchedAction::EnterSuppressed(close_tag) => {
                                self.state = StreamState::Suppressed {
                                    close_tag,
                                    resume_in_thought: in_thought,
                                };
                            }
                            MatchedAction::StripStrayClose => {}
                        }
                        continue;
                    }

                    let retained = state_marker_prefix_suffix_len(&self.pending, in_thought);
                    let mut emit_len = self.pending.len().saturating_sub(retained);
                    emit_len = floor_char_boundary(&self.pending, emit_len);

                    if emit_len > 0 {
                        let text = self.pending[..emit_len].to_string();
                        if in_thought {
                            chunks.push(StreamChunk::Reasoning(text));
                        } else {
                            chunks.push(StreamChunk::VisibleText(text));
                        }
                        self.pending.drain(..emit_len);
                    }
                    break;
                }
            }
        }

        chunks
    }

    /// Flush remaining buffer at EOF with fail-closed protocol tag protection.
    pub fn flush(&mut self) -> Vec<StreamChunk> {
        let mut chunks = Vec::new();

        // Process any remaining bytes if valid UTF-8
        if !self.byte_buffer.is_empty() {
            if let Ok(s) = std::str::from_utf8(&self.byte_buffer) {
                self.pending.push_str(s);
            }
            self.byte_buffer.clear();
            chunks.extend(self.extract_chunks());
        }

        if !self.pending.is_empty() {
            match self.state {
                StreamState::Suppressed { .. } => {
                    // Fail-closed: khối thẻ nội bộ mở mà chưa đóng ở EOF bị huỷ toàn bộ.
                }
                StreamState::Thought => {
                    // If in thought mode and pending ends with a partial close or internal tag, strip that partial tag
                    let matched_len = state_marker_prefix_suffix_len(&self.pending, true);
                    let mut emit_len = self.pending.len().saturating_sub(matched_len);
                    emit_len = floor_char_boundary(&self.pending, emit_len);
                    if emit_len > 0 {
                        chunks.push(StreamChunk::Reasoning(self.pending[..emit_len].to_string()));
                    }
                }
                StreamState::Visible => {
                    // If in visible mode, drop an ambiguous open/internal tag prefix fail-closed.
                    let lower = self.pending.to_ascii_lowercase();
                    let is_open_prefix = OPEN_TAGS.iter().any(|m| m.starts_with(&lower))
                        || INTERNAL_BLOCK_TAGS.iter().any(|(open, close)| {
                            open.starts_with(&lower) || close.starts_with(&lower)
                        });
                    if !is_open_prefix {
                        chunks.push(StreamChunk::VisibleText(std::mem::take(&mut self.pending)));
                    }
                }
            }
            self.pending.clear();
        }

        chunks
    }
}

/// Backward-compatible filter that exposes only visible text to downstream consumers.
#[derive(Debug, Default)]
pub struct VisibleOutputFilter {
    splitter: ReasoningStreamSplitter,
}

impl VisibleOutputFilter {
    /// Detect chat templates that already opened a reasoning channel in the
    /// assistant prefix, so the first generated token remains private.
    pub fn from_prompt_tail(prompt: &str) -> Self {
        Self {
            splitter: ReasoningStreamSplitter::from_prompt_tail(prompt),
        }
    }

    /// Model đang viết phần nghĩ, chưa tới câu trả lời.
    pub fn is_in_thought(&self) -> bool {
        self.splitter.is_in_thought()
    }

    /// Consume one raw token piece and return only user-visible output.
    pub fn push(&mut self, chunk: &str) -> String {
        let chunks = self.splitter.process_token(chunk);
        let mut visible = String::new();
        for piece in chunks {
            if let StreamChunk::VisibleText(s) = piece {
                visible.push_str(&s);
            }
        }
        visible
    }

    /// Finish fail-closed: an unfinished control-marker prefix is discarded.
    pub fn finish(&mut self) -> String {
        let chunks = self.splitter.flush();
        let mut visible = String::new();
        for piece in chunks {
            if let StreamChunk::VisibleText(s) = piece {
                visible.push_str(&s);
            }
        }
        visible
    }
}

pub(crate) fn forward_filtered_piece<F>(
    filter: &mut VisibleOutputFilter,
    piece: &str,
    callback: &mut F,
) -> bool
where
    F: FnMut(&str) -> bool,
{
    let visible = filter.push(piece);
    callback(&visible)
}

fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn earliest_marker(input: &str, markers: &[&str]) -> Option<(usize, usize)> {
    let input = input.to_ascii_lowercase();
    markers
        .iter()
        .filter_map(|marker| input.find(marker).map(|position| (position, marker.len())))
        .min_by_key(|(position, _)| *position)
}

fn earliest_state_marker(input: &str, in_thought: bool) -> Option<(usize, usize, MatchedAction)> {
    let lower = input.to_ascii_lowercase();
    let mut best: Option<(usize, usize, MatchedAction)> = None;
    let mut consider = |marker: &str, action: MatchedAction| {
        if let Some(pos) = lower.find(marker) {
            let len = marker.len();
            let replace = match best {
                None => true,
                Some((best_pos, best_len, _)) => {
                    pos < best_pos || (pos == best_pos && len > best_len)
                }
            };
            if replace {
                best = Some((pos, len, action));
            }
        }
    };

    if in_thought {
        for &m in CLOSE_TAGS {
            consider(m, MatchedAction::ExitThought);
        }
    } else {
        for &m in OPEN_TAGS {
            consider(m, MatchedAction::EnterThought);
        }
    }
    for &(open, close) in INTERNAL_BLOCK_TAGS {
        consider(open, MatchedAction::EnterSuppressed(close));
        consider(close, MatchedAction::StripStrayClose);
    }
    best
}

fn marker_prefix_suffix_len(input: &str, markers: &[&str]) -> usize {
    let input = input.to_ascii_lowercase();
    let input = input.as_bytes();
    markers
        .iter()
        .map(|marker| marker.as_bytes())
        .flat_map(|marker| {
            let max_len = input.len().min(marker.len().saturating_sub(1));
            (1..=max_len)
                .rev()
                .find(|&len| input.ends_with(&marker[..len]))
        })
        .max()
        .unwrap_or(0)
}

fn state_marker_prefix_suffix_len(input: &str, in_thought: bool) -> usize {
    let primary = if in_thought { CLOSE_TAGS } else { OPEN_TAGS };
    let mut best = marker_prefix_suffix_len(input, primary);
    let lower = input.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for &(open, close) in INTERNAL_BLOCK_TAGS {
        for marker in [open.as_bytes(), close.as_bytes()] {
            let max_len = bytes.len().min(marker.len().saturating_sub(1));
            if let Some(len) = (1..=max_len)
                .rev()
                .find(|&len| bytes.ends_with(&marker[..len]))
                && len > best
            {
                best = len;
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thought_tag_bi_chia_nhieu_chunk_khong_lo_noi_suy_luan() {
        let mut filter = VisibleOutputFilter::default();
        let mut visible = String::new();

        for chunk in ["<thi", "nk>bi mat", "</th", "ink>Ket ", "qua"] {
            visible.push_str(&filter.push(chunk));
        }
        visible.push_str(&filter.finish());

        assert_eq!(visible, "Ket qua");
    }

    #[test]
    fn analysis_channel_bi_an_con_final_channel_duoc_giu() {
        let mut filter = VisibleOutputFilter::default();
        let mut visible = String::new();

        for chunk in [
            "<|chan",
            "nel|>analysis<|message|>secret",
            "<|channel|>fi",
            "nal<|message|>Answer",
        ] {
            visible.push_str(&filter.push(chunk));
        }
        visible.push_str(&filter.finish());

        assert_eq!(visible, "Answer");
    }

    #[test]
    fn cac_tag_reasoning_da_co_trong_client_deu_bi_an_khong_phan_biet_hoa_thuong() {
        for raw in [
            "<THOUGHT>secret</THOUGHT>Answer",
            "<|channel>thoughtsecret</channel_thought>Answer",
            "<analysis>secret</analysis>Answer",
            "<reasoning>secret</reasoning>Answer",
        ] {
            let mut filter = VisibleOutputFilter::default();
            let mut visible = filter.push(raw);
            visible.push_str(&filter.finish());
            assert_eq!(visible, "Answer", "raw={raw}");
        }
    }

    #[test]
    fn callback_van_duoc_goi_de_huy_turn_trong_luc_model_dang_suy_luan_an() {
        let mut filter = VisibleOutputFilter::default();
        let mut callbacks = 0;

        let keep_running = forward_filtered_piece(&mut filter, "<think>secret", &mut |visible| {
            callbacks += 1;
            assert!(visible.is_empty());
            false
        });

        assert!(!keep_running);
        assert_eq!(callbacks, 1);
    }

    #[test]
    fn prompt_da_mo_think_channel_thi_token_dau_tien_mac_dinh_la_noi_bo() {
        let mut filter = VisibleOutputFilter::from_prompt_tail("assistant\n<THINK>\n");
        let mut visible = filter.push("secret reasoning</think>Final answer");
        visible.push_str(&filter.finish());

        assert_eq!(visible, "Final answer");
    }

    #[test]
    fn stream_ket_thuc_giua_control_tag_thi_bo_fail_closed() {
        let mut filter = VisibleOutputFilter::default();
        let mut visible = filter.push("Answer<thi");
        visible.push_str(&filter.finish());

        assert_eq!(visible, "Answer");
    }

    #[test]
    fn splitter_multi_byte_vietnamese_characters_no_panic() {
        let mut splitter = ReasoningStreamSplitter::new();
        // Vietnamese string: "Đang suy nghĩ về giải pháp..."
        let pieces = [
            "Đang",
            " ",
            "<think>",
            "suy nghĩ",
            " ",
            "về",
            " ",
            "giải pháp",
            "</think>",
            "Xong!",
        ];

        let mut emitted = Vec::new();
        for p in pieces {
            emitted.extend(splitter.process_token(p));
        }
        emitted.extend(splitter.flush());

        let visible: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::VisibleText(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();

        let reasoning: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::Reasoning(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();

        assert_eq!(visible, "Đang Xong!");
        assert_eq!(reasoning, "suy nghĩ về giải pháp");
    }

    #[test]
    fn splitter_byte_by_byte_utf8_streaming_no_panic() {
        let mut splitter = ReasoningStreamSplitter::new();
        let input = "Chào <think>đang tính toán</think> bạn nhé!";
        let mut emitted = Vec::new();

        for b in input.as_bytes() {
            emitted.extend(splitter.process_bytes(&[*b]));
        }
        emitted.extend(splitter.flush());

        let visible: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::VisibleText(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();

        let reasoning: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::Reasoning(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();

        assert_eq!(visible, "Chào  bạn nhé!");
        assert_eq!(reasoning, "đang tính toán");
    }

    fn collect_visible_and_reasoning(chunks: &[StreamChunk]) -> (String, String) {
        let mut visible = String::new();
        let mut reasoning = String::new();
        for c in chunks {
            match c {
                StreamChunk::VisibleText(s) => visible.push_str(s),
                StreamChunk::Reasoning(s) => reasoning.push_str(s),
                StreamChunk::Heartbeat => {}
            }
        }
        (visible, reasoning)
    }

    #[test]
    fn k162_tuoc_sach_ba_cap_the_noi_bo_nguyen_khoi_khong_day_sang_reasoning() {
        for (open, close) in [
            ("<recalled_memory>", "</recalled_memory>"),
            ("<user_profile>", "</user_profile>"),
            ("<tool_result>", "</tool_result>"),
        ] {
            let raw = format!(
                "Chào bạn! {open}Ký ức bí mật tiếng Việt ư ơ â ă{close} Mình giúp được gì?"
            );
            let mut splitter = ReasoningStreamSplitter::new();
            let mut emitted = splitter.process_token(&raw);
            emitted.extend(splitter.flush());

            let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
            assert_eq!(visible, "Chào bạn!  Mình giúp được gì?", "open={open}");
            assert!(
                reasoning.is_empty(),
                "Nội dung thẻ nội bộ tuyệt đối không được chuyển sang Reasoning: {reasoning:?}"
            );
            assert!(!visible.contains("Ký ức bí mật"));
            assert!(!visible.contains(open));
            assert!(!visible.contains(close));

            // Kiểm tra tương đương qua VisibleOutputFilter
            let mut filter = VisibleOutputFilter::default();
            let mut v = filter.push(&raw);
            v.push_str(&filter.finish());
            assert_eq!(v, "Chào bạn!  Mình giúp được gì?", "filter open={open}");
        }
    }

    #[test]
    fn k162_tuoc_the_noi_bo_khong_phan_biet_hoa_thuong() {
        let cases = [
            "Đầu <RECALLED_MEMORY>bí mật</ReCaLlEd_MeMoRy> Cuối",
            "Đầu <User_Profile>Tên: Minh</USER_PROFILE> Cuối",
            "Đầu <tOoL_rEsUlT>token=xyz</TOOL_RESULT> Cuối",
        ];
        for raw in cases {
            let mut splitter = ReasoningStreamSplitter::new();
            let mut emitted = splitter.process_token(raw);
            emitted.extend(splitter.flush());
            let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
            assert_eq!(visible, "Đầu  Cuối", "raw={raw}");
            assert!(reasoning.is_empty(), "raw={raw}");
        }
    }

    #[test]
    fn k162_tuoc_the_noi_bo_chia_chunk_tung_byte_utf8_tieng_viet() {
        let input = "Xin chào <recalled_memory>Ghi nhớ tiếng Việt: ư ơ â ă đ</recalled_memory> \
                     tiếp <USER_PROFILE>Hồ sơ cá nhân</user_profile> \
                     và <tool_result>Kết quả công cụ</tool_result> xong!";
        let mut splitter = ReasoningStreamSplitter::new();
        let mut emitted = Vec::new();
        for &b in input.as_bytes() {
            emitted.extend(splitter.process_bytes(&[b]));
        }
        emitted.extend(splitter.flush());

        let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
        assert_eq!(visible, "Xin chào  tiếp  và  xong!");
        assert!(reasoning.is_empty());
    }

    #[test]
    fn k162_the_noi_bo_mo_khong_dong_o_eof_fail_closed() {
        for (open, _) in [
            ("<recalled_memory>", "</recalled_memory>"),
            ("<user_profile>", "</user_profile>"),
            ("<tool_result>", "</tool_result>"),
        ] {
            let raw = format!("Phần an toàn{open}Nội dung nội bộ chưa đóng đến hết luồng");
            let mut splitter = ReasoningStreamSplitter::new();
            let mut emitted = Vec::new();
            for &b in raw.as_bytes() {
                emitted.extend(splitter.process_bytes(&[b]));
            }
            emitted.extend(splitter.flush());

            let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
            assert_eq!(visible, "Phần an toàn", "open={open}");
            assert!(reasoning.is_empty(), "open={open}");
        }

        // Tiền tố thẻ nội bộ cụt ngay trước EOF cũng bị bỏ fail-closed
        let mut splitter = ReasoningStreamSplitter::new();
        let mut emitted = splitter.process_token("Phần an toàn<recalled_mem");
        emitted.extend(splitter.flush());
        let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
        assert_eq!(visible, "Phần an toàn");
        assert!(reasoning.is_empty());
    }

    #[test]
    fn k162_the_noi_bo_trong_think_bi_tuoc_ca_khoi_reasoning_va_the_dong_lac_bi_bo() {
        let raw = "<think>suy luận <recalled_memory>ký ức bí mật</recalled_memory> tiếp</think>\
                   Trả lời</user_profile> bình thường</tool_result>.";
        let mut splitter = ReasoningStreamSplitter::new();
        let mut emitted = Vec::new();
        for &b in raw.as_bytes() {
            emitted.extend(splitter.process_bytes(&[b]));
        }
        emitted.extend(splitter.flush());

        let (visible, reasoning) = collect_visible_and_reasoning(&emitted);
        assert_eq!(visible, "Trả lời bình thường.");
        assert_eq!(reasoning, "suy luận  tiếp");
        assert!(!reasoning.contains("ký ức bí mật"));
    }

    #[test]
    fn k162_van_ban_thuong_chua_dau_nho_hon_khong_bi_cat_nham() {
        let text = "Nếu x < 5 và a < b thì 2 < 3, thẻ lạ <khong_phai_the> vẫn giữ nguyên.";
        // Chạy cả nguyên khối lẫn từng byte UTF-8
        let mut whole = ReasoningStreamSplitter::new();
        let mut e1 = whole.process_token(text);
        e1.extend(whole.flush());
        let (v1, r1) = collect_visible_and_reasoning(&e1);
        assert_eq!(v1, text);
        assert!(r1.is_empty());

        let mut by_byte = ReasoningStreamSplitter::new();
        let mut e2 = Vec::new();
        for &b in text.as_bytes() {
            e2.extend(by_byte.process_bytes(&[b]));
        }
        e2.extend(by_byte.flush());
        let (v2, r2) = collect_visible_and_reasoning(&e2);
        assert_eq!(v2, text);
        assert!(r2.is_empty());
    }

    #[test]
    fn k173_2_gemma4_nemotron_channel_thought_dong_bang_channel_pipe_khong_mat_cau_tra_loi() {
        // Chia nhỏ qua nhiều chunk (gồm cắt đôi thẻ `<channel|>` và hoa/thường lẫn lộn)
        let mut splitter = ReasoningStreamSplitter::new();
        let mut emitted = Vec::new();
        for piece in [
            "<|chan",
            "nel>thought\nphân tích bí mật",
            "<cha",
            "nnel|>Xin chào bạn!",
            "<|channel>THOUGHT\nnghĩ tiếp",
            "<CHANNEL|> Kết thúc.",
        ] {
            emitted.extend(splitter.process_token(piece));
        }
        emitted.extend(splitter.flush());

        let visible: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::VisibleText(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        let reasoning: String = emitted
            .iter()
            .filter_map(|c| match c {
                StreamChunk::Reasoning(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();

        assert_eq!(visible, "Xin chào bạn! Kết thúc.");
        assert_eq!(reasoning, "\nphân tích bí mật\nnghĩ tiếp");
        assert!(!splitter.is_in_thought());

        // Trường hợp prompt đã mở sẵn `<|channel>thought` ở đuôi và model đóng bằng `<channel|>`
        let mut filter = VisibleOutputFilter::from_prompt_tail("<|turn>model\n<|channel>thought\n");
        let mut out = filter.push("suy luận nội bộ<channel|>Câu trả lời hiển thị");
        out.push_str(&filter.finish());
        assert_eq!(out, "Câu trả lời hiển thị");

        // Fail-closed khi EOF cắt giữa `<channel|>` trong lúc đang ở chế độ suy luận
        let mut eof_splitter = ReasoningStreamSplitter::with_initial_thought(true);
        let mut eof_chunks = eof_splitter.process_token("đang nghĩ<chann");
        eof_chunks.extend(eof_splitter.flush());
        let eof_visible: String = eof_chunks
            .iter()
            .filter_map(|c| match c {
                StreamChunk::VisibleText(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        let eof_reasoning: String = eof_chunks
            .iter()
            .filter_map(|c| match c {
                StreamChunk::Reasoning(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert!(eof_visible.is_empty());
        assert_eq!(eof_reasoning, "đang nghĩ");
    }
}
