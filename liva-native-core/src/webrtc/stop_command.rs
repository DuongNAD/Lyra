//! R5-2: lệnh dừng ngắn ("dừng", "thôi", "stop"…) lúc Lyra đang nói.
//!
//! N24 chỉ coi là ngắt lời khi thời lượng tiếng nói thật vượt ngưỡng nên câu
//! một âm tiết bị bỏ. Khi một đoạn ngắn đã KẾT THÚC lúc `TtsSpeaking`, actor
//! chạy STT một lần trên đoạn đó và hỏi module này: cả câu có đúng là một lệnh
//! dừng không. Module chỉ chứa hằng và hàm thuần để test không cần model.
//!
//! So khớp giữ nguyên dấu thanh: chỉ hạ chữ thường, gộp NFC, bỏ dấu câu. Không
//! bỏ dấu thanh tự động trên mọi từ vì "dừng" (dừng lại) và "đúng" (tiếng đệm
//! xác nhận) cùng thành "dung" khi bỏ dấu. Mọi dạng không dấu không mơ hồ của
//! lệnh dừng tiếng Việt ("dung lai", "dung di", "ngung", "ngung lai", "thoi",
//! "thoi di", "thoi nhe", "du roi", "im di", "im lang", "im lang di") đều có
//! mặt tường minh trong `STOP_COMMANDS`, còn "dung" đứng một mình cố ý bị loại
//! để không ngắt nhầm "đúng".

use unicode_normalization::UnicodeNormalization;

/// Cả câu phải bằng đúng một mục (sau chuẩn hoá) mới là lệnh dừng.
pub const STOP_COMMANDS: &[&str] = &[
    // Tiếng Việt có dấu (12)
    "dừng",
    "dừng lại",
    "dừng đi",
    "ngừng",
    "ngừng lại",
    "thôi",
    "thôi đi",
    "thôi nhé",
    "đủ rồi",
    "im đi",
    "im lặng",
    "im lặng đi",
    // Tiếng Việt không dấu không mơ hồ (11 — cố ý loại "dung" vì trùng "đúng")
    "dung lai",
    "dung di",
    "ngung",
    "ngung lai",
    "thoi",
    "thoi di",
    "thoi nhe",
    "du roi",
    "im di",
    "im lang",
    "im lang di",
    // Tiếng Anh (7)
    "stop",
    "stop it",
    "stop talking",
    "that's enough",
    "enough",
    "be quiet",
    "shut up",
];

/// Tiếng đệm / xác nhận: không bao giờ là lệnh dừng, TTS chạy tiếp.
pub const BACKCHANNELS: &[&str] = &[
    // Tiếng Việt có dấu
    "ừ",
    "ừm",
    "ờ",
    "ừ ừ",
    "à",
    "ồ",
    "vâng",
    "dạ",
    "đúng",
    "đúng rồi",
    // Tiếng Việt không dấu không mơ hồ
    "vang",
    "da",
    "dung roi",
    "um",
    // Tiếng Anh / cảm thán chung
    "ok",
    "okay",
    "uh",
    "uh huh",
    "mm",
    "hmm",
    "yeah",
    "yes",
];

/// Đoạn ngắn lúc `TtsSpeaking` dài hơn chừng này thì không chạy STT lệnh dừng
/// (lệnh một hai âm tiết; chặn chi phí STT trên đoạn lạ). Chọn tay, chưa đo;
/// tính bằng mẫu ở 16 kHz.
pub const STOP_CHECK_MAX_SAMPLES: usize = 2 * 16_000;

/// N76 (K40 §3.1): thời lượng tiếng nói tối đa (ms) để còn xét là ngắt lời giả.
/// Lời nói dài hơn ngưỡng này gần như chắc chắn là câu hỏi/chỉ đạo mới.
pub const FALSE_BARGE_IN_MAX_SPEECH_MS: u64 = 1_200;

/// N76 (K40 §3.1): cửa sổ tối đa (ms) kể từ lúc tạm dừng TTS để cho phép nói tiếp.
/// Quá hạn này thì coi như lượt đã dừng hẳn để tránh tự đọc lại sau nhiều giây im lặng.
pub const FALSE_BARGE_IN_RESUME_WINDOW_MS: u64 = 2_500;

/// N76 (K40 §2.2 & §3.1): các cụm lệnh tạm dừng ngắn bổ sung từ bộ K40
/// (ưu tiên dừng tuyệt đối, không bao giờ là tiếng đệm).
pub const K40_PAUSE_STOP_COMMANDS: &[&str] = &[
    "khoan",
    "khoan đã",
    "khoan da",
    "chờ chút",
    "cho chut",
    "đợi chút",
    "doi chut",
];

/// N76 (K40 §3.1): tập từ dừng / tạm ngưng đơn từ (gồm biến thể gần âm `"rừng"`
/// khi đứng một mình mà Parakeet-vi đo ra trên `"dừng"` ở K40 §2.2).
pub const FALSE_BARGE_IN_STOP_KEYWORDS: &[&str] = &[
    "dừng", "thôi", "tắt", "im", "ngừng", "khoan", "chờ", "đợi", "stop", "cancel", "ngung", "thoi",
    "tat", "cho", "doi",
];

/// N76 (K40 §3.1): tập đóng tiếng đệm backchannel tiếng Việt (1–3 âm tiết,
/// kèm các biến thể gần âm Parakeet-vi đã đo thực nghiệm ở K40 §2.1).
/// Hoàn toàn tách rời khỏi `STOP_COMMANDS` và `K40_PAUSE_STOP_COMMANDS`.
pub const K40_FILLER_PHRASES: &[&str] = &[
    // Đơn âm tiết bổ sung ngoài BACKCHANNELS
    "rồi",
    "roi",
    "oke",
    "ôk",
    "ủa",
    "ua",
    // Hai–ba âm tiết (có dấu & không dấu & biến thể gần âm K40)
    "hiểu rồi",
    "hieu roi",
    "thiểu rồi",
    "thieu roi",
    "thế à",
    "the a",
    "thếào",
    "vậy à",
    "vay a",
    "vậy hả",
    "vay ha",
    "thấy hả",
    "thay ha",
    "thật à",
    "that a",
    "được rồi",
    "duoc roi",
    "ừ đúng rồi",
    "u dung roi",
    "dạ vâng",
    "da vang",
    "rồi rồi",
    "roi roi",
    "nghe rồi",
    "nghe roi",
    "tiếp đi",
    "tiep di",
    "nói tiếp đi",
    "noi tiep di",
];

/// Kết quả phân loại bản chép của một lượt ngắt lời lúc `TtsSpeaking` (N76 / K40 §3.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BargeInUtteranceClass {
    /// Tiếng đệm backchannel hợp lệ trong ngưỡng thời lượng → nói tiếp từ đầu mệnh đề dở.
    FalseBargeIn,
    /// Lệnh dừng / tạm ngưng thật (N35 / K40) → giữ trạng thái huỷ, không gọi LLM và không nói tiếp.
    StopCommand,
    /// Lời nói thật hoặc chuỗi rỗng / vượt ngưỡng thời lượng → xử lý theo đường lượt thường.
    RealBargeIn,
}

/// Kiểm tra một câu ngắn lúc `TtsSpeaking` (dưới ngưỡng N24) có phải lệnh dừng không:
/// bao gồm đủ 30 lệnh N35 (`STOP_COMMANDS`) và các cụm tạm dừng K40 (`"khoan đã"`, `"chờ chút"`…).
pub fn is_short_stop_command(transcript: &str) -> bool {
    let n = normalize(transcript);
    if n.is_empty() {
        return false;
    }
    if classify(&n) == StopCheck::Command || is_stop_call(&n) || sounds_like_stop(&n) {
        return true;
    }
    K40_PAUSE_STOP_COMMANDS.iter().any(|c| normalize(c) == n)
}

/// "Dừng" và "stop" nói cụt hay bị nghe thành chữ gần âm. Danh sách lấy từ 54 câu của ba giọng máy qua cả
/// hai bộ nghe (24/12/2026): "dừng" ra "rừng", "râng", "chân"; "dừng lại" ra "rừng lài", "từng lại";
/// "Lai ra, dừng" ra "tay ra dừng", "Liza dừng".
///
/// 25/12/2026 thêm "thôi dừng" ra "thôi rừng" (lần nào cũng vậy), và chữ lạ sau "dừng lại" khi khử vọng gọt
/// mất đuôi câu ("dừng lại đi" ra "dừng lại nghi").
///
/// Chỉ dùng cho câu chen ngang lúc Lyra đang nói: lúc đó cả câu chỉ có chừng ấy chữ thì gần như chắc là
/// bảo dừng (90 đoạn ngắn cắt từ tiếng người đọc: không đoạn nào khớp). Lúc khác "sốt" hay "rừng" là câu
/// trả lời thật.
fn sounds_like_stop(n: &str) -> bool {
    const NAME_END: [&str; 9] = [
        "ra", "rà", "già", "liza", "lisa", "laisa", "lyra", "laira", "lira",
    ];
    const DUNG: [&str; 24] = [
        "dừng",
        "rừng",
        "râng",
        "dâng",
        "dùng",
        "rung",
        "rồng",
        "chừng",
        "trân",
        "chân",
        "dựng",
        "đừng",
        "giừng",
        "giường",
        "từng",
        "lừng",
        "ngừng",
        "dưng",
        "dứng",
        "vừng",
        "dự",
        "dử",
        "dồng",
        "giâng",
    ];
    const STOP: [&str; 10] = [
        "stop", "sốt", "sốc", "sóc", "tốp", "tóp", "xốp", "stốp", "súp", "tóc",
    ];
    let words: Vec<&str> = n.split(' ').collect();
    let after_name = (1..words.len().min(4))
        .rev()
        .find(|&i| NAME_END.contains(&words[i - 1]))
        .unwrap_or(0);
    match &words[after_name..] {
        [w] => DUNG.contains(w) || STOP.contains(w),
        ["thôi" | "th" | "ôi" | "ô", w] => DUNG.contains(w),
        ["dừng" | "rừng", "lại", _] => true,
        [w, "lại" | "lài" | "lái" | "là" | "đi"]
        | [w, "lại" | "nói" | "đọc", "đi"]
        | [w, "nói" | "đọc", "nữa"] => DUNG.contains(w),
        _ => false,
    }
}

/// Bảo Lyra dừng nói theo cách nói thật: "Lyra dừng", "stop stop", "dừng lại đi", "thôi dừng đi",
/// "đừng nói nữa". Mọi từ trong câu phải thuộc nhóm lệnh dừng, nên "dừng xe ở đâu", "dừng nhạc",
/// "nút stop ở đâu" không phải.
pub fn is_stop_call(transcript: &str) -> bool {
    const NAME: [&str; 10] = [
        "lyra", "laira", "lira", "hey", "hây", "hi", "ơi", "ê", "này", "à",
    ];
    const STOP: [&str; 3] = ["dừng", "ngừng", "stop"];
    const TAIL: [&str; 19] = [
        "lại", "đi", "nhé", "nha", "nào", "ngay", "luôn", "ạ", "nói", "đọc", "thôi", "đã", "rồi",
        "được", "it", "talking", "please", "now", "nữa",
    ];
    let n = normalize(transcript);
    let mut words: Vec<&str> = n.split(' ').filter(|w| !NAME.contains(w)).collect();
    // Bộ nghe tiếng Việt chép "Lyra" thành hai chữ.
    if let ["lai" | "lại" | "ly" | "li", "ra" | "rà", ..] = words[..] {
        words.drain(..2);
    }
    // "Dừng lại" nói nhanh hay bị nghe thành "rừng lại", mà cả câu chỉ có vậy thì không ai nói về rừng.
    if let ["rừng", "lại" | "đi", ..] = words[..] {
        words[0] = "dừng";
    }
    if words.is_empty() || words.len() > 6 {
        return false;
    }
    let words = words.strip_prefix(&["thôi"]).unwrap_or(&words);
    matches!(
        words,
        ["đừng", "nói" | "đọc", "nữa"] | ["im"] | ["im", "đi" | "lặng"] | ["im", "lặng", "đi"]
    ) || (words.first().is_some_and(|w| STOP.contains(w))
        && words.iter().all(|w| STOP.contains(w) || TAIL.contains(w)))
}

/// Lệnh dừng chép ra đúng chữ, không tính các chữ nghe lệch. Dùng cho tiếng mic chưa khử vọng, vì ở đó
/// còn lẫn tiếng Lyra.
pub fn is_exact_stop_command(transcript: &str) -> bool {
    classify(transcript) == StopCheck::Command || is_stop_call(transcript)
}

/// Kiểm tra một câu đã chuẩn hoá có khớp tập đóng tiếng đệm K40 + N35 `BACKCHANNELS` không.
/// Luôn từ chối nếu câu thuộc lệnh dừng.
pub fn is_k40_filler(transcript: &str) -> bool {
    let n = normalize(transcript);
    if n.is_empty() || is_stop_barge_in_normalized(&n) {
        return false;
    }
    if n.split_whitespace().count() > 3 {
        return false;
    }
    if BACKCHANNELS.iter().any(|b| normalize(b) == n) {
        return true;
    }
    K40_FILLER_PHRASES.iter().any(|f| normalize(f) == n)
}

fn is_stop_barge_in_normalized(n: &str) -> bool {
    if n.is_empty() {
        return false;
    }
    if classify(n) == StopCheck::Command || is_stop_call(n) || sounds_like_stop(n) {
        return true;
    }
    if K40_PAUSE_STOP_COMMANDS.iter().any(|c| normalize(c) == n) {
        return true;
    }
    // Biến thể gần âm đơn từ đo được ở K40 §2.2 ("dừng" -> Parakeet "Rừng.")
    if n == "rừng" {
        return true;
    }
    FALSE_BARGE_IN_STOP_KEYWORDS
        .iter()
        .any(|k| normalize(k) == n)
}

/// Ước lượng thời lượng tiếng nói hoạt động (ms) ở 16 kHz sau khi cắt biên im lặng
/// tuyệt đối / gần-0 do bộ đệm pre-roll và hangover của Silero VAD thêm vào.
pub fn estimate_active_speech_ms(audio_16k: &[f32]) -> u64 {
    const SILENCE_AMP: f32 = 0.005;
    let Some(first) = audio_16k.iter().position(|s| s.abs() >= SILENCE_AMP) else {
        return 0;
    };
    let last = audio_16k
        .iter()
        .rposition(|s| s.abs() >= SILENCE_AMP)
        .unwrap_or(first);
    let active_samples = last.saturating_sub(first) + 1;
    (active_samples as u64 * 1_000) / 16_000
}

/// Phân loại bản chép sau `SpeechSustained` + `VadEnd` theo thiết kế K40 §3.1 (N76):
/// 1. Ưu tiên tuyệt đối lệnh dừng/tạm ngưng (N35 + K40, kể cả `"rừng"` đơn từ) → `StopCommand`.
/// 2. Chuỗi rỗng/khoảng trắng → `RealBargeIn` (không ép nói tiếp mù, đường gọi sẽ về `Idle` và không gọi LLM).
/// 3. Thời lượng tiếng nói > [`FALSE_BARGE_IN_MAX_SPEECH_MS`] (`1 200 ms`) → `RealBargeIn`.
/// 4. Khớp tập đóng tiếng đệm K40 (`BACKCHANNELS` + `K40_FILLER_PHRASES`) → `FalseBargeIn`.
/// 5. Mọi câu khác (kể cả câu chứa từ dừng kèm nội dung khác) → `RealBargeIn`.
pub fn classify_barge_in_utterance(
    transcript: Option<&str>,
    vad_speech_ms: u64,
) -> BargeInUtteranceClass {
    let raw = transcript.unwrap_or("");
    let n = normalize(raw);
    if n.is_empty() {
        return BargeInUtteranceClass::RealBargeIn;
    }
    if is_stop_barge_in_normalized(&n) {
        return BargeInUtteranceClass::StopCommand;
    }
    if vad_speech_ms > FALSE_BARGE_IN_MAX_SPEECH_MS {
        return BargeInUtteranceClass::RealBargeIn;
    }
    if is_k40_filler(&n) {
        return BargeInUtteranceClass::FalseBargeIn;
    }
    BargeInUtteranceClass::RealBargeIn
}

/// Kết quả phân loại bản chép của đoạn ngắn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopCheck {
    /// Cả câu là lệnh dừng.
    Command,
    /// Tiếng đệm: không ngắt.
    Backchannel,
    /// Rỗng hoặc câu khác: giữ hành vi N24.
    Other,
}

/// Chữ thường + NFC, ký tự không phải chữ/số thành khoảng trắng (giữ `'`),
/// gộp khoảng trắng.
pub fn normalize(text: &str) -> String {
    let lowered: String = text.nfc().collect::<String>().to_lowercase();
    let spaced: String = lowered
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '\'' {
                c
            } else {
                ' '
            }
        })
        .collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Phân loại bản chép của một đoạn ngắn.
pub fn classify(transcript: &str) -> StopCheck {
    let n = normalize(transcript);
    if n.is_empty() {
        return StopCheck::Other;
    }
    let hit = |list: &[&str]| list.iter().any(|c| normalize(c) == n);
    if hit(STOP_COMMANDS) {
        StopCheck::Command
    } else if hit(BACKCHANNELS) {
        StopCheck::Backchannel
    } else {
        StopCheck::Other
    }
}

/// Bỏ dấu tiếng Việt (chuyển `đ`/`Đ` thành `d` và loại dấu tổ hợp Unicode
/// `U+0300..=U+036F` sau khi tách NFD). Chỉ dùng cho bước chống tiếng vọng khi
/// bản chép STT không có dấu (`t.is_ascii()`), không dùng cho `classify`.
fn strip_vietnamese_diacritics(text: &str) -> String {
    text.nfd()
        .filter(|c| !('\u{0300}'..='\u{036F}').contains(c))
        .map(|c| match c {
            'đ' | 'Đ' => 'd',
            other => other,
        })
        .collect()
}

/// Bản chép có phải tiếng vọng của mệnh đề Lyra đang phát không: chuỗi từ của
/// nó nằm trọn (liền nhau) trong một mệnh đề. Bảo thủ: lệnh trùng một từ trong
/// câu Lyra đang nói thì không ngắt. Nếu bản chép STT không có dấu (ASCII, ví
/// dụ `"dung lai"`), so thêm với mệnh đề đã bỏ dấu để tiếng vọng mất dấu vẫn bị
/// chặn, trong khi lệnh có dấu (`"dừng"`) không bị chặn nhầm bởi từ khác dấu
/// (`"đúng"`).
pub fn echoes_spoken<S: AsRef<str>>(transcript: &str, spoken_clauses: &[S]) -> bool {
    let t = normalize(transcript);
    if t.is_empty() {
        return false;
    }
    let tw: Vec<&str> = t.split(' ').collect();
    let fold_for_ascii = t.is_ascii();
    spoken_clauses.iter().any(|c| {
        let cn = normalize(c.as_ref());
        let cw: Vec<&str> = cn.split(' ').collect();
        if cw.windows(tw.len()).any(|w| w == tw.as_slice()) {
            return true;
        }
        if fold_for_ascii {
            let folded = normalize(&strip_vietnamese_diacritics(c.as_ref()));
            let fw: Vec<&str> = folded.split(' ').collect();
            return fw.windows(tw.len()).any(|w| w == tw.as_slice());
        }
        false
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_list_content_is_locked() {
        assert_eq!(STOP_COMMANDS.len(), 30);
        for must in [
            "dừng",
            "dừng lại",
            "dừng đi",
            "ngừng",
            "ngừng lại",
            "thôi",
            "đủ rồi",
            "dung lai",
            "dung di",
            "ngung",
            "ngung lai",
            "thoi",
            "thoi di",
            "thoi nhe",
            "du roi",
            "im di",
            "im lang",
            "im lang di",
            "stop",
        ] {
            assert!(STOP_COMMANDS.contains(&must), "{must}");
        }
        assert_eq!(BACKCHANNELS.len(), 22);
        for must in [
            "ừ",
            "ừm",
            "vâng",
            "dạ",
            "ok",
            "đúng",
            "đúng rồi",
            "vang",
            "da",
            "dung roi",
            "um",
        ] {
            assert!(BACKCHANNELS.contains(&must), "{must}");
        }
        for (i, c) in STOP_COMMANDS.iter().enumerate() {
            assert!(!BACKCHANNELS.contains(c), "trùng hai danh sách: {c}");
            assert!(
                !STOP_COMMANDS[..i].contains(c),
                "lặp trong STOP_COMMANDS: {c}"
            );
        }
        for (i, b) in BACKCHANNELS.iter().enumerate() {
            assert!(
                !BACKCHANNELS[..i].contains(b),
                "lặp trong BACKCHANNELS: {b}"
            );
        }
    }

    #[test]
    fn stop_call_accepts_name_repeats_and_politeness_only() {
        for text in [
            "Dừng.",
            "Stop!",
            "Lyra dừng",
            "Lyra ơi, dừng lại đi.",
            "Hey Lyra, stop.",
            "Dừng, dừng, dừng!",
            "stop stop",
            "Thôi dừng đi",
            "Ngừng nói đi",
            "Đừng nói nữa",
            "Thôi đừng đọc nữa",
            "Im đi Lyra",
            "lai ra dừng lại đi",
            "Hây lai ra, dừng.",
            "rừng lại",
            "Stop talking please",
        ] {
            assert!(is_stop_call(text), "{text}");
            assert!(is_short_stop_command(text), "{text}");
            assert_eq!(
                classify_barge_in_utterance(Some(text), 1_500),
                BargeInUtteranceClass::StopCommand,
                "{text}"
            );
        }
        for text in [
            "",
            "Lyra ơi",
            "đúng rồi",
            "Dừng xe ở đâu?",
            "Dừng nhạc",
            "Dừng hẹn giờ đi",
            "Nút stop ở đâu",
            "Đừng dừng lại",
            "Lyra nói tiếp đi",
            "Bao giờ thì dừng",
            "Stop là gì",
            "Đi thôi",
            "Rừng",
            "Rừng lại cháy rồi",
            "Lai ra",
            "Đừng nói nữa thì ai kể tiếp",
        ] {
            assert!(!is_stop_call(text), "{text}");
        }
    }

    #[test]
    fn misheard_stop_counts_only_while_lyra_is_talking() {
        for text in [
            "Sốt.",
            "Rừng",
            "đừng",
            "rừng lài",
            "rừng là",
            "Từng lại.",
            "tay ra dừng lại đi",
            "Liza dừng",
            "Lai già rừng.",
            "giường nói đi",
            "Thôi rừng.",
            "Th rừng.",
            "Dừng lại nghi.",
            "Dự.",
        ] {
            assert!(is_short_stop_command(text), "{text}");
            assert_eq!(
                classify_barge_in_utterance(Some(text), 400),
                BargeInUtteranceClass::StopCommand
            );
            assert!(!is_stop_call(text), "{text}: lượt thường thì phải trả lời");
        }
        for text in [
            "Sốt cao quá",
            "rừng ở đâu",
            "đừng quên nhé",
            "chân đau",
            "lai ra",
            "ra",
            "đúng rồi",
            "nói lại đi",
            "thôi được",
            "thôi mà",
            "dự báo thế nào",
            "dừng xe lại đi",
        ] {
            assert!(!is_short_stop_command(text), "{text}");
        }
    }

    #[test]
    fn classify_matches_whole_sentence_only() {
        assert_eq!(classify("Dừng!"), StopCheck::Command);
        assert_eq!(classify("  THÔI. "), StopCheck::Command);
        assert_eq!(classify("Stop"), StopCheck::Command);
        assert_eq!(classify("dừng lại đi"), StopCheck::Other);
        assert_eq!(classify("thôi đừng nói nữa"), StopCheck::Other);
        assert_eq!(classify("ừ"), StopCheck::Backchannel);
        assert_eq!(classify("Đúng"), StopCheck::Backchannel);
        assert_eq!(classify(""), StopCheck::Other);
        assert_eq!(classify("  ."), StopCheck::Other);
    }

    #[test]
    fn accented_and_unaccented_vietnamese_commands_are_recognized() {
        for cmd in [
            "dừng",
            "dừng lại",
            "dừng đi",
            "ngừng",
            "ngừng lại",
            "thôi",
            "thôi đi",
            "thôi nhé",
            "đủ rồi",
            "im đi",
            "im lặng",
            "im lặng đi",
            "Dung lai!",
            "dung di",
            "ngung",
            "NGUNG LAI.",
            "thoi",
            "thoi di",
            "thoi nhe",
            "du roi",
            "im di",
            "im lang",
            "im lang di",
        ] {
            assert_eq!(
                classify(cmd),
                StopCheck::Command,
                "lệnh dừng phải được nhận: {cmd}"
            );
        }
        for bc in [
            "ừ",
            "vâng",
            "dạ",
            "đúng",
            "đúng rồi",
            "vang",
            "da",
            "dung roi",
            "um",
        ] {
            assert_eq!(
                classify(bc),
                StopCheck::Backchannel,
                "tiếng đệm phải là Backchannel: {bc}"
            );
        }
    }

    #[test]
    fn tone_marks_are_not_folded() {
        // "đúng" (xác nhận) không được thành "dừng".
        assert_ne!(classify("đúng"), StopCheck::Command);
        assert_ne!(classify("dung"), StopCheck::Command);
        assert_eq!(classify("dung"), StopCheck::Other);
    }

    #[test]
    fn decomposed_unicode_is_composed() {
        let decomposed = "du\u{031B}\u{0300}ng"; // "dừng" dạng tổ hợp
        assert_eq!(classify(decomposed), StopCheck::Command);
    }

    #[test]
    fn echo_of_spoken_clause_detected() {
        let spoken = ["Mình sẽ dừng lại ở đây nhé.", "Còn gì nữa không?"];
        assert!(echoes_spoken("dừng", &spoken));
        assert!(echoes_spoken("dừng lại", &spoken));
        assert!(echoes_spoken("dung lai", &spoken));
        assert!(echoes_spoken("Ở đây nhé", &spoken));
        assert!(!echoes_spoken("thôi", &spoken));
        assert!(!echoes_spoken("", &spoken));
        let none: [&str; 0] = [];
        assert!(!echoes_spoken("dừng", &none));
        // Lệnh có dấu "dừng" không bị coi là tiếng vọng của "đúng".
        let ack_spoken = ["Câu trả lời đó đúng rồi."];
        assert!(!echoes_spoken("dừng", &ack_spoken));
        assert!(echoes_spoken("du roi", &["Như vậy là đủ rồi."]));
    }

    #[test]
    fn k40_filler_and_stop_lists_are_strictly_disjoint() {
        for (i, f) in K40_FILLER_PHRASES.iter().enumerate() {
            let nf = normalize(f);
            assert!(
                !K40_FILLER_PHRASES[..i]
                    .iter()
                    .any(|prev| normalize(prev) == nf),
                "lặp trong K40_FILLER_PHRASES: {f}"
            );
            assert!(
                !is_stop_barge_in_normalized(&nf),
                "tiếng đệm không được trùng lệnh dừng: {f}"
            );
            assert_eq!(
                classify_barge_in_utterance(Some(f), 450),
                BargeInUtteranceClass::FalseBargeIn,
                "tiếng đệm K40 phải là FalseBargeIn: {f}"
            );
        }
        for stop in [
            "dừng",
            "Dừng lại!",
            "rừng",
            "Rừng.",
            "thôi",
            "khoan",
            "Khoan đã.",
            "chờ",
            "Chờ chút.",
            "đợi chút",
            "tắt",
            "im đi",
            "stop",
            "cancel",
        ] {
            assert_eq!(
                classify_barge_in_utterance(Some(stop), 400),
                BargeInUtteranceClass::StopCommand,
                "lệnh dừng phải là StopCommand: {stop}"
            );
            assert!(
                !is_k40_filler(stop),
                "lệnh dừng không được là filler: {stop}"
            );
        }
    }

    #[test]
    fn k40_barge_in_classifier_respects_duration_empty_and_real_questions() {
        // Đủ 12 tiếng đệm K40 + biến thể gần âm Parakeet
        for filler in [
            "ừ",
            "ừm",
            "ờ",
            "à",
            "dạ",
            "vâng",
            "rồi",
            "Hiểu rồi.",
            "Thiểu rồi.",
            "Thế à?",
            "Vậy hả?",
            "Vậy à?",
            "Thấy hả?",
            "Được rồi.",
            "ok",
            "tiếp đi",
            "nói tiếp đi",
        ] {
            assert_eq!(
                classify_barge_in_utterance(Some(filler), 500),
                BargeInUtteranceClass::FalseBargeIn,
                "{filler} <= 1200 ms phải là FalseBargeIn"
            );
        }

        // Vượt ngưỡng 1200 ms -> RealBargeIn (tránh hồi sinh nhầm lời dài)
        assert_eq!(
            classify_barge_in_utterance(Some("hiểu rồi"), FALSE_BARGE_IN_MAX_SPEECH_MS),
            BargeInUtteranceClass::FalseBargeIn
        );
        assert_eq!(
            classify_barge_in_utterance(Some("hiểu rồi"), FALSE_BARGE_IN_MAX_SPEECH_MS + 1),
            BargeInUtteranceClass::RealBargeIn
        );

        // Lệnh dừng vượt 1200 ms vẫn ưu tiên là StopCommand
        assert_eq!(
            classify_barge_in_utterance(Some("dừng lại"), 1_500),
            BargeInUtteranceClass::StopCommand
        );

        // Chuỗi rỗng & câu hỏi thật không phải FalseBargeIn
        assert_eq!(
            classify_barge_in_utterance(None, 300),
            BargeInUtteranceClass::RealBargeIn
        );
        assert_eq!(
            classify_barge_in_utterance(Some("  "), 300),
            BargeInUtteranceClass::RealBargeIn
        );
        assert_eq!(
            classify_barge_in_utterance(Some("mấy giờ rồi?"), 500),
            BargeInUtteranceClass::RealBargeIn
        );
        assert_eq!(
            classify_barge_in_utterance(Some("kể tiếp chuyện khác đi"), 600),
            BargeInUtteranceClass::RealBargeIn
        );
    }

    #[test]
    fn estimate_active_speech_ms_trims_vad_silence_padding() {
        let mut buf = vec![0.0f32; 160 * 16]; // 160 ms pre-roll silence
        buf.extend(vec![0.1f32; 500 * 16]); // 500 ms active speech
        buf.extend(vec![0.0f32; 448 * 16]); // 448 ms hangover silence
        let ms = estimate_active_speech_ms(&buf);
        assert_eq!(ms, 500);
        assert_eq!(estimate_active_speech_ms(&vec![0.0f32; 1600]), 0);
    }
}
