//! Ghép câu nói tiếp vào lượt vừa chốt khi Lyra chưa phát tiếng nào.
//!
//! VAD chốt lượt ở một chỗ nghỉ giữa câu thì phần trước đã thành một câu hỏi. Người dùng nói
//! tiếp trước tiếng đầu của câu trả lời thì [`TurnMerge`] giữ tiếng đầu lại, chờ bản chép:
//! không ra chữ có nghĩa thì thả cho câu trả lời phát như thường; ra lời thật thì bỏ lượt
//! trước, nối âm thanh hai đoạn và chép lại một lần.
//!
//! Không ghép khi lượt trước đã phát tiếng hoặc đã gọi công cụ có tác dụng phụ
//! ([`crate::agent::graph::SpokenTracker::try_drop_turn`]).

use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Trần từ lúc dứt lời tới lúc nói tiếp. Dài hơn thì coi là câu mới. Chọn tay: dài hơn thời
/// gian ra tiếng đầu đo trên máy có GPU (1,1 tới 2,5 giây) và chừa phần cho máy chậm.
pub const MERGE_MAX_GAP: Duration = Duration::from_secs(4);

/// Trần âm thanh của một lượt đã ghép, để thời gian chép lại và bộ nhớ không tăng mãi.
pub const MERGE_MAX_SAMPLES: usize = 30 * 16_000;

/// Trần thời gian giữ tiếng đầu: người nói tiếp lâu hơn, tivi nói liên tục, hoặc mất sự kiện dứt
/// lời. Hết trần thì xử như ngắt lời thường. Chọn tay, chưa đo: đủ cho một câu nói tiếp dài.
const HOLD_MAX: Duration = Duration::from_secs(12);

/// Sức chứa kênh chữ khi bật ghép: tiếng bị giữ thì model vẫn sinh tiếp, không được nghẽn.
pub const HELD_TOKEN_CAPACITY: usize = 4096;

/// Cờ `LIVA_TURN_MERGE_ENABLED`, mặc định bật.
pub fn turn_merge_enabled() -> bool {
    crate::env_flag("LIVA_TURN_MERGE_ENABLED", true)
}

/// Lượt cũ mà lượt ghép thay thế.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replaced {
    /// Epoch và chữ của `voice:user_text` đã phát cho lượt cũ.
    pub epoch: u64,
    pub text: String,
}

struct OpenTurn {
    epoch: u64,
    audio: Vec<f32>,
    ended_at: Instant,
    text: Option<String>,
    replaces: Option<Replaced>,
    /// Chữ dùng khi bản chép của âm thanh ghép hỏng hoặc rỗng.
    fallback: Option<String>,
}

/// Đoạn nói tiếp đang chờ bản chép.
struct Segment {
    id: u64,
    audio: Vec<f32>,
    started_at: Instant,
    ended_at: Instant,
}

/// Âm thanh đã nối, sẵn sàng chép lại.
pub struct MergedTurn {
    pub audio: Vec<f32>,
    pub ended_at: Instant,
    replaces: Option<Replaced>,
    fallback: String,
}

pub struct TurnMerge {
    enabled: bool,
    open: Option<OpenTurn>,
    segments: Vec<Segment>,
    next_id: u64,
    hold: Arc<AtomicBool>,
}

impl TurnMerge {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            open: None,
            segments: Vec::new(),
            next_id: 0,
            hold: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// Lượt mới vừa dứt lời, từ đây tới tiếng đầu thì còn ghép được.
    pub fn open(&mut self, epoch: u64, audio: &[f32], ended_at: Instant) {
        self.close();
        if self.enabled && audio.len() <= MERGE_MAX_SAMPLES {
            self.open = Some(OpenTurn {
                epoch,
                audio: audio.to_vec(),
                ended_at,
                text: None,
                replaces: None,
                fallback: None,
            });
        }
    }

    pub fn open_merged(&mut self, epoch: u64, merged: &MergedTurn) {
        self.open(epoch, &merged.audio, merged.ended_at);
        if let Some(open) = &mut self.open {
            open.replaces.clone_from(&merged.replaces);
            open.fallback = Some(merged.fallback.clone());
        }
    }

    /// Đã có tiếng, đã xong hoặc đã huỷ: hết ghép được.
    pub fn close(&mut self) {
        self.open = None;
        self.segments.clear();
        self.hold.store(false, Ordering::SeqCst);
    }

    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }

    /// Giữ tiếng đầu khi người dùng đang nói tiếp hoặc còn đoạn chờ bản chép.
    pub fn refresh_hold(&self, user_speaking: bool) {
        let held = self.open.is_some() && (user_speaking || !self.segments.is_empty());
        self.hold.store(held, Ordering::SeqCst);
    }

    pub fn hold_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.hold)
    }

    /// Ghi một đoạn nói tiếp, trả mã của nó.
    pub fn push_segment(&mut self, audio: &[f32], started_at: Instant) -> u64 {
        self.next_id += 1;
        if self.open.is_some() {
            self.segments.push(Segment {
                id: self.next_id,
                audio: audio.to_vec(),
                started_at,
                ended_at: Instant::now(),
            });
        }
        self.next_id
    }

    /// Đoạn không có lời thật.
    pub fn forget_segment(&mut self, id: u64) {
        self.segments.retain(|s| s.id != id);
    }

    /// Lấy riêng một đoạn khi nó thành câu mới.
    pub fn take_segment(&mut self, id: u64) -> Option<(Vec<f32>, Instant)> {
        let at = self.segments.iter().position(|s| s.id == id)?;
        let segment = self.segments.remove(at);
        Some((segment.audio, segment.ended_at))
    }

    /// Còn trong trần thời gian và trần độ dài.
    pub fn can_merge(&self, id: u64) -> bool {
        let (Some(open), Some(segment)) = (&self.open, self.segments.iter().find(|s| s.id == id))
        else {
            return false;
        };
        let added: usize = self
            .segments
            .iter()
            .filter(|s| s.id >= id)
            .map(|s| s.audio.len())
            .sum();
        segment.started_at.saturating_duration_since(open.ended_at) <= MERGE_MAX_GAP
            && open.audio.len() + added <= MERGE_MAX_SAMPLES
    }

    /// Đồ thị của lượt đang mở đã chạy chưa (đã có chữ).
    pub fn has_text(&self) -> bool {
        self.open.as_ref().is_some_and(|o| o.text.is_some())
    }

    /// Nối lượt đang mở với đoạn `id` và mọi đoạn sau nó. Tiếng của lượt cũ vẫn bị giữ tới
    /// [`Self::close`], gọi sau khi epoch đã tăng.
    pub fn take_merged(&mut self, id: u64, segment_text: &str) -> Option<MergedTurn> {
        let open = self.open.take()?;
        let mut audio = open.audio;
        let mut ended_at = open.ended_at;
        for segment in self.segments.drain(..).filter(|s| s.id >= id) {
            audio.extend_from_slice(&segment.audio);
            ended_at = segment.ended_at;
        }
        // Lượt mở chưa có chữ (chính nó là lượt ghép đang chép): thứ cần thay là lượt trước nữa.
        let replaces = match &open.text {
            Some(text) => Some(Replaced {
                epoch: open.epoch,
                text: text.clone(),
            }),
            None => open.replaces,
        };
        let before = open.text.or(open.fallback).unwrap_or_default();
        Some(MergedTurn {
            audio,
            ended_at,
            replaces,
            fallback: format!("{before} {segment_text}").trim().to_string(),
        })
    }

    /// Bản chép của âm thanh ghép hỏng hoặc rỗng thì dùng chữ đã có, không để người dùng chờ
    /// một câu trả lời không tới.
    pub fn rescue(
        &self,
        epoch: u64,
        result: Result<Option<String>, String>,
    ) -> Result<Option<String>, String> {
        if matches!(&result, Ok(Some(text)) if !text.trim().is_empty()) {
            return result;
        }
        match self.open.as_ref().filter(|o| o.epoch == epoch) {
            Some(open) if open.fallback.is_some() => Ok(open.fallback.clone()),
            _ => result,
        }
    }

    /// Ghi chữ của lượt đang mở, trả lượt cũ mà nó thay thế.
    pub fn set_text(&mut self, epoch: u64, text: &str) -> Option<Replaced> {
        let open = self.open.as_mut().filter(|o| o.epoch == epoch)?;
        open.text = Some(text.to_string());
        open.replaces.take()
    }
}

/// Chờ tới khi được phát tiếng đầu. `false` khi lượt đã bị huỷ.
pub fn wait_until_released(hold: &AtomicBool, is_cancelled: impl Fn() -> bool) -> bool {
    let started = Instant::now();
    while hold.load(Ordering::SeqCst) && started.elapsed() < HOLD_MAX {
        if is_cancelled() {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    !is_cancelled()
}

/// Bỏ lượt người dùng cuối cùng và mọi thứ sau nó, nếu đúng là câu đã được thay thế.
pub fn drop_replaced_turn(messages: &mut Vec<Value>, replaced_text: &str) -> bool {
    let is_user = |m: &Value| m.get("role").and_then(Value::as_str) == Some("user");
    let Some(last) = messages.iter().rposition(is_user) else {
        return false;
    };
    if messages[last].get("content").and_then(Value::as_str) != Some(replaced_text) {
        return false;
    }
    messages.truncate(last);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn opened(samples: usize) -> TurnMerge {
        let mut merge = TurnMerge::new(true);
        merge.open(1, &vec![0.1; samples], Instant::now());
        merge
    }

    #[test]
    fn noi_am_thanh_dung_thu_tu_va_bo_doan_dem_truoc_do() {
        let mut merge = opened(3);
        assert_eq!(merge.set_text(1, "Từ một tới"), None);
        let filler = merge.push_segment(&[0.2], Instant::now());
        let real = merge.push_segment(&[0.3, 0.3], Instant::now());
        let later = merge.push_segment(&[0.4], Instant::now());
        assert!(filler < real && real < later);
        assert!(merge.can_merge(real));
        let merged = merge.take_merged(real, "một trăm").unwrap();
        assert_eq!(merged.audio, [0.1, 0.1, 0.1, 0.3, 0.3, 0.4]);

        merge.open_merged(2, &merged);
        assert_eq!(
            merge.rescue(2, Ok(None)),
            Ok(Some("Từ một tới một trăm".into()))
        );
        assert_eq!(
            merge.set_text(2, "Từ một tới một trăm"),
            Some(Replaced {
                epoch: 1,
                text: "Từ một tới".into()
            })
        );
    }

    #[test]
    fn ghep_lan_hai_khi_chua_chep_xong_van_thay_dung_luot_da_hien() {
        let mut merge = opened(1);
        merge.set_text(1, "a");
        let s = merge.push_segment(&[0.2], Instant::now());
        let first = merge.take_merged(s, "b").unwrap();
        merge.open_merged(2, &first);
        let s = merge.push_segment(&[0.3], Instant::now());
        let second = merge.take_merged(s, "c").unwrap();
        merge.open_merged(3, &second);
        assert_eq!(
            merge.rescue(3, Err("hỏng".into())),
            Ok(Some("a b c".into()))
        );
        assert_eq!(
            merge.set_text(3, "a b c"),
            Some(Replaced {
                epoch: 1,
                text: "a".into()
            })
        );
    }

    #[test]
    fn qua_tran_thoi_gian_hoac_do_dai_thi_khong_ghep() {
        let mut merge = opened(1);
        let late = Instant::now() + MERGE_MAX_GAP + Duration::from_secs(1);
        let s = merge.push_segment(&[0.2], late);
        assert!(!merge.can_merge(s));

        let mut merge = opened(MERGE_MAX_SAMPLES);
        let s = merge.push_segment(&[0.2], Instant::now());
        assert!(!merge.can_merge(s));
    }

    #[test]
    fn tat_co_thi_khong_mo_va_khong_giu_tieng() {
        let mut merge = TurnMerge::new(false);
        merge.open(1, &[0.1], Instant::now());
        merge.refresh_hold(true);
        assert!(!merge.is_open());
        assert!(!merge.hold_flag().load(Ordering::SeqCst));
    }

    #[test]
    fn giu_tieng_khi_con_noi_hoac_con_doan_cho_chep() {
        let mut merge = opened(1);
        let hold = merge.hold_flag();
        merge.refresh_hold(true);
        assert!(hold.load(Ordering::SeqCst));
        assert!(
            !wait_until_released(&hold, || true),
            "đã huỷ thì không phát"
        );
        let s = merge.push_segment(&[0.2], Instant::now());
        merge.refresh_hold(false);
        assert!(hold.load(Ordering::SeqCst));
        merge.forget_segment(s);
        merge.refresh_hold(false);
        assert!(wait_until_released(&hold, || false));
    }

    #[test]
    fn chi_bo_dung_cau_da_thay() {
        let mut messages = vec![
            json!({"role": "user", "content": "chào"}),
            json!({"role": "assistant", "content": "chào bạn"}),
            json!({"role": "user", "content": "từ một tới"}),
            json!({"role": "assistant", "content": "từ một tới đâu?"}),
        ];
        assert!(!drop_replaced_turn(&mut messages, "câu khác"));
        assert_eq!(messages.len(), 4);
        assert!(drop_replaced_turn(&mut messages, "từ một tới"));
        assert_eq!(messages.len(), 2);
    }
}
