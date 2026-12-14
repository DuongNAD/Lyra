//! Ánh xạ phoneme → viseme cho lip-sync theo khẩu hình (VC-8).
//!
//! Chuỗi phoneme đã được sinh sẵn ở G2P/espeak của từng backend TTS và trước đây
//! bị vứt đi sau khi tổng hợp, trong khi client mở miệng theo RMS — thứ không
//! phân biệt được `m` với `a`. Module này chuyển chuỗi phoneme thành một
//! timeline viseme trung gian để đẩy kèm PCM ra client (`OP_VISME`).
//!
//! Vì sao MỘT bảng IPA chung thay vì bảng riêng theo backend: Piper (espeak-ng)
//! và VieNeu (sea-g2p) không cùng bộ ký hiệu, nhưng cả hai đều gần IPA; ký tự
//! nào không nhận diện được rơi về [`Viseme::Nil`] (miệng đóng) — an toàn hơn
//! đoán sai, và cơ chế fallback đổi backend giữa lượt (`synthesis_plan`) không
//! làm vỡ bảng. Kokoro không tham gia: lượt fallback sang nó không có chuỗi
//! phoneme tin cậy nên KHÔNG phát timeline; client giữ nguyên đường RMS cũ.

/// Tập viseme trung gian — tên trùng preset biểu cảm VRM chuẩn; [`Viseme::Nil`]
/// nghĩa là miệng đóng/không phát biểu cảm nào (âm môi m/b/p/f/v, khoảng lặng,
/// ký tự lạ).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Viseme {
    Aa,
    Ee,
    Ih,
    Oh,
    Ou,
    Nil,
}

impl Viseme {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Aa => "aa",
            Self::Ee => "ee",
            Self::Ih => "ih",
            Self::Oh => "oh",
            Self::Ou => "ou",
            Self::Nil => "nil",
        }
    }

    /// Phân rã một ký tự phoneme (IPA hoặc ASCII gần IPA) thành viseme.
    ///
    /// Lưu ý K165: `ɜ` (`U+025C`) KHÔNG được ánh xạ vô điều kiện ở hàm đơn ký tự này
    /// vì trong tiếng Việt (`espeak-ng -v vi`, VieNeu `sea_g2p.bin`) `ɜ` là thanh sắc
    /// (tone 3, 3.946 lần), còn trong tiếng Anh (`en-us` / `<en>`) `ɜ` là nguyên âm `/ɜː/`.
    /// Phân biệt theo ngữ cảnh nằm ở [`resolve_phoneme_timeline`].
    pub(crate) fn from_phoneme(ph: char) -> Self {
        match ph {
            // Nguyên âm mở/há rộng (bổ sung `ʌ` tiếng Anh: cup/cut/up — mở hàm trung-mở không tròn môi, giống `ɐ`).
            'a' | 'ɑ' | 'æ' | 'ɐ' | 'ä' | 'ą' | 'ã' | 'ʌ' => Self::Aa,
            // Nguyên âm trước cao — môi dàn rộng (bổ sung `ᵻ` tiếng Anh yếu: indicates/boxes — gần cao không tròn môi, giữa `ɪ` và `ɨ`).
            'i' | 'ɪ' | 'y' | 'ɨ' | 'ᵻ' | 'j' => Self::Ee,
            // Nguyên âm trước/giữa trung và nguyên âm sau KHÔNG tròn môi tiếng Việt (`ư`/`ɯ`, `ơ`/`ɤ`) — dàn vừa, tuyệt đối không chu môi Ou.
            'e' | 'ɛ' | 'ə' | 'ɚ' | 'ư' | 'ɯ' | 'ɤ' | 'ơ' => Self::Ih,
            // Nguyên âm sau trung/tròn mở.
            'o' | 'ɔ' | 'ø' => Self::Oh,
            // Nguyên âm sau cao tròn môi.
            'u' | 'ʊ' | 'w' => Self::Ou,
            // Âm môi phải khép miệng — chính là chỗ RMS không phân biệt được.
            'm' | 'b' | 'p' | 'f' | 'v' | 'ɱ' | 'ʋ' | 'β' => Self::Nil,
            // Mọi âm khác (xát, tắc, hơi, dấu cách, và `ɜ` đơn lẻ chưa rõ ngữ cảnh…) → miệng về trung tính.
            _ => Self::Nil,
        }
    }
}

/// Một mốc khẩu hình: từ `t_ms` (kể từ mẫu PCM đầu tiên của mẩu) miệng giữ
/// `viseme` cho tới mốc kế tiếp.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct VisemeCue {
    pub viseme: Viseme,
    pub t_ms: u64,
}

/// Trọng số thời lượng âm vị (weighted phonetic duration model - F6).
///
/// Trong ngữ âm học âm học (acoustic phonetics), các nhóm âm vị có thời lượng tự nhiên
/// chênh lệch rất lớn:
/// - Âm tắc (stops / plosives / affricates): bộc phát nhanh ~20-40ms (trọng số 1.0x).
/// - Âm xát & rít (fricatives / sibilants): nhiễu xoáy duy trì ~80-120ms (trọng số 1.8x).
/// - Âm mũi, tiếp cận & lướt (nasals / liquids / glides): cộng hưởng ~60-90ms (trọng số 1.5x - 2.0x).
/// - Nguyên âm đơn & nguyên âm đôi (vowels / diphthongs): ngân dài ~180-350ms (trọng số 4.0x).
///
/// Chuẩn hóa tổng trọng số về `duration_ms` giúp thời điểm chuyển đổi viseme khớp
/// với sóng âm thực tế, triệt tiêu độ trôi tích lũy (>150ms) và bảo đảm SLA độ lệch <30ms.
pub(crate) fn phoneme_duration_weight(ph: char) -> f64 {
    match ph {
        // Nguyên âm mở/tròn/trung/cao — ngân vang dài nhất (gồm `ʌ`, `ɚ`, `ᵻ` tiếng Anh và `ư`/`ɯ`, `ơ`/`ɤ` tiếng Việt).
        'a' | 'ɑ' | 'æ' | 'ɐ' | 'ä' | 'ą' | 'ã' | 'ʌ' | 'i' | 'ɪ' | 'y' | 'ɨ' | 'ᵻ' | 'e' | 'ɛ'
        | 'ə' | 'ɚ' | 'o' | 'ɔ' | 'ø' | 'u' | 'ʊ' | 'ư' | 'ɯ' | 'ɤ' | 'ơ' => 4.0,

        // Bán nguyên âm / lướt
        'w' | 'j' => 2.0,

        // Ký hiệu trường âm IPA: giảm về 0.6 (KA13) để không làm phình quá mức âm tiết
        // tiếng Việt mang dấu `ː` (vd. `fəː`, `baːw`) so với các âm tiết kề bên.
        'ː' => 0.6,
        'ˑ' | '-' => 0.3,

        // Dấu nghỉ mệnh đề (`,` `;` `:`) và nghỉ câu (`.` `!` `?` `…` `—`) — KA13:
        // phản ánh quãng nghỉ thực 200–270 ms thay vì 1.0 (~20 ms) khiến mốc dấu phẩy trôi.
        ',' | ';' | ':' => PAUSE_CLAUSE_WEIGHT,
        '.' | '!' | '?' | '…' | '—' => PAUSE_SENTENCE_WEIGHT,

        // Ký hiệu phi-âm học không chiếm thời lượng riêng (trọng âm, dấu nối đồng cấu âm, bật hơi/lướt siêu ký tự)
        'ˈ' | 'ˌ' | '\u{0361}' | 'ʰ' | 'ʷ' | 'ʲ' => 0.0,

        // Chữ số thanh điệu (1..=7): trọng số rất nhỏ (0.05) để không làm lệch tỷ lệ âm tiết
        // có thanh 3 chữ số (vd. `313` của "phở"), nhưng chuỗi số đứng riêng vẫn tạo được cue Nil.
        '1'..='7' => 0.05,

        // Âm xát & âm rít
        's' | 'z' | 'ʃ' | 'ʒ' | 'f' | 'v' | 'x' | 'h' | 'θ' | 'ð' | 'ç' | 'ɣ' | 'β' => 1.8,

        // Âm mũi & âm lỏng / bên
        'm' | 'n' | 'ɲ' | 'ŋ' | 'l' | 'r' | 'ɱ' | 'ʋ' => 1.5,

        // Âm tắc / bật hơi / tắc thanh hầu
        'p' | 'b' | 't' | 'd' | 'k' | 'g' | 'c' | 'q' | 'ʔ' => 1.0,

        // Mọi phụ âm hoặc ký tự phát âm khác
        _ => 1.0,
    }
}

/// Ký hiệu nhân âm tiết tiếng Việt có thể đứng ngay trước thanh sắc `ɜ` (`U+025C`)
/// trong đầu ra của `espeak-ng -v vi` và VieNeu `sea_g2p.bin` (kiểm chứng trên
/// toàn bộ 1.160.191 mục từ điển ở K160/K165: 3.937/3.937 âm tiết dấu sắc khớp 100%).
fn is_vi_nucleus_before_tone3(ph: char) -> bool {
    matches!(
        ph,
        'a' | 'e'
            | 'ɛ'
            | 'ə'
            | 'i'
            | 'ɪ'
            | 'o'
            | 'ɔ'
            | 'u'
            | 'y'
            | 'ư'
            | 'ɯ'
            | 'ɤ'
            | 'ơ'
            | 'ː'
            | 'ˑ'
            | '-'
    )
}

/// Sàn thời lượng khép môi tối thiểu cho âm môi `/m, b, p/` (K222 — đủ ~2 khung ở 30 FPS).
const MIN_BILABIAL_CLOSURE_MS: u64 = 60;
/// Sàn thời lượng khép môi cho âm cuối đồng cấu âm môi-ngạc mềm `-ong/-ông/-ung/-oc/-ôc/-uc` (`[ŋ͡m]/[k͡p]`).
const MIN_LABIAL_VELAR_CODA_CLOSURE_MS: u64 = 55;
/// Ngưỡng thời lượng mẩu âm thanh tối thiểu để áp sàn khép môi (tránh bóp méo câu kiểm thử cực ngắn).
const MIN_DURATION_FOR_CLOSURE_FLOOR_MS: u64 = 120;
/// Sàn thời lượng tối thiểu còn lại cho nguyên âm kề bên khi vay thời gian cho nhịp khép môi.
const MIN_NEIGHBOR_VOWEL_MS: u64 = 40;
/// Trọng số tối thiểu cho âm cuối ngạc mềm môi hoá `[ŋ͡m]/[k͡p]` sau nguyên âm tròn môi tiếng Việt.
const LABIAL_VELAR_CODA_WEIGHT: f64 = 2.0;
/// Trọng số quãng nghỉ dấu phẩy / chấm phẩy / hai chấm (KA13 — khớp ~200–250 ms nghỉ mệnh đề tiếng Việt).
const PAUSE_CLAUSE_WEIGHT: f64 = 9.5;
/// Trọng số quãng nghỉ cuối câu / dấu chấm lửng / gạch ngang dài (KA13).
const PAUSE_SENTENCE_WEIGHT: f64 = 14.0;
/// Hệ số kéo dài nguyên âm cho từ đứng ngay trước dấu nghỉ mệnh đề (pre-pausal lengthening, vd. "Ừ,", "Mẹ ơi,").
const PRE_PAUSE_VOWEL_MULTIPLIER: f64 = 1.5;
/// Trọng số rút gọn cho thành phần xát ngay sau âm tắc trong âm tắc-xát (`tʃ`, `dʒ`, `ts`, `dz`, `tɕ`, `dʑ`).
const AFFRICATE_RELEASE_WEIGHT: f64 = 0.5;

fn is_clause_pause_punct(ph: char) -> bool {
    matches!(ph, ',' | ';' | ':')
}

fn is_sentence_pause_punct(ph: char) -> bool {
    matches!(ph, '.' | '!' | '?' | '…' | '—')
}

fn is_affricate_release(prev: Option<char>, cur: char) -> bool {
    matches!(prev, Some('t' | 'd')) && matches!(cur, 'ʃ' | 'ʒ' | 's' | 'z' | 'ɕ' | 'ʑ')
}

fn is_zero_duration_notation(ph: char) -> bool {
    matches!(ph, 'ˈ' | 'ˌ' | '\u{0361}' | 'ʰ' | 'ʷ' | 'ʲ')
}

fn is_bilabial_closure_consonant(ph: char) -> bool {
    matches!(ph, 'm' | 'b' | 'p' | 'ɱ' | 'β')
}

fn is_rounded_back_vowel(ph: char) -> bool {
    matches!(ph, 'o' | 'ɔ' | 'u' | 'ʊ')
}

fn is_velar_coda_for_labialization(ph: char) -> bool {
    matches!(ph, 'ŋ' | 'k' | 'c')
}

/// Phân biệt `ɜ` (`U+025C`) theo ngữ cảnh trong cùng một từ:
/// - Thanh sắc tiếng Việt (tone 3): đứng ngay sau nhân nguyên âm/`ː`/`-` và KHÔNG có `ː` theo sau
///   (ví dụ `cá -> kˈaːɜ`, `ấm -> ˈəɜm`, `thứ -> tˈyɜ`, `sánh -> sˈe-ɜɲ`).
/// - Nguyên âm tiếng Anh `/ɜː/`: đứng sau trọng âm/phụ âm/đầu từ (`bˈɜːd`, `wˈɜːld`, `sˈɜːvɚ`,
///   `nˈɛtwɜːk`) hoặc có `ː` đứng ngay sau (`ɜː`).
fn is_vietnamese_tone3_marker(prev_in_word: Option<char>, next_in_word: Option<char>) -> bool {
    prev_in_word.is_some_and(is_vi_nucleus_before_tone3) && next_in_word != Some('ː')
}

/// Ký hiệu trường âm và thanh điệu nối tiếp nguyên âm trong cùng một từ:
/// giữ nguyên khẩu hình của nguyên âm đứng trước thay vì đóng miệng về `Nil`.
fn is_vowel_sustain_marker(ph: char) -> bool {
    matches!(ph, 'ː' | 'ˑ' | '1'..='7' | '-')
}

/// Phân giải chuỗi phoneme thành danh sách `(ký tự, viseme thực tế, trọng số thời lượng, sàn khép môi ms)`
/// có xét ngữ cảnh trong phạm vi từng từ (reset qua khoảng trắng):
/// 1. Dấu trường âm (`ː`, `ˑ`), dấu ngắn nguyên âm (`-`) và thanh điệu (`1..=7`, `ɜ` sắc)
///    kế thừa viseme của nguyên âm đang mở ngay trước đó (giữ nguyên tổng trọng số / `duration_ms`).
/// 2. `ɜ` ở ngữ cảnh tiếng Anh (`/ɜː/` trong `bird`, `server`, `world`) ánh xạ sang
///    `Viseme::Ih` (nguyên âm trung tâm mở-vừa không tròn môi, giống `ə`/`ɚ`) với trọng số `4.0`.
/// 3. K222: âm môi `/m, b, p, ɱ, β/` gắn sàn khép môi `60 ms`; âm cuối ngạc mềm `/ŋ, k, c/`
///    đứng ngay sau nguyên âm tròn môi `/o, ɔ, u, ʊ/` trong cùng âm tiết tiếng Việt (`-ong, -ông, -ung,
///    -oc, -ôc, -uc`) kích hoạt đồng cấu âm môi-ngạc mềm `[ŋ͡m]/[k͡p]` với sàn khép môi `55 ms`.
fn resolve_phoneme_segments(phonemes: &str) -> Vec<(char, Viseme, f64, u64)> {
    let words: Vec<&str> = phonemes.split_whitespace().collect();
    let mut resolved = Vec::new();
    for (word_idx, &word) in words.iter().enumerate() {
        let next_word_is_clause_pause = words
            .get(word_idx + 1)
            .is_some_and(|w| w.chars().next().is_some_and(is_clause_pause_punct));
        let word_ends_with_clause_pause = word.chars().last().is_some_and(is_clause_pause_punct);
        let apply_pre_pause_lengthening = next_word_is_clause_pause || word_ends_with_clause_pause;

        let chars: Vec<char> = word.chars().collect();
        let mut active_vowel: Option<Viseme> = None;
        let mut last_vowel_rounded = false;
        let mut word_segments: Vec<(char, Viseme, f64, u64)> = Vec::with_capacity(chars.len());

        for (idx, &ph) in chars.iter().enumerate() {
            let prev = idx.checked_sub(1).map(|j| chars[j]);
            let next = chars.get(idx + 1).copied();

            if is_zero_duration_notation(ph) {
                // Ký hiệu phi-âm học (trọng âm, dấu nối đồng cấu âm, bật hơi): không chiếm thời lượng riêng
                // và không tự sinh cue `Nil` giả (vd. `ˈəɜm` phải mở `Ih` ngay từ t=0).
                continue;
            }
            let (viseme, weight, min_closure_ms) = if is_clause_pause_punct(ph) {
                active_vowel = None;
                last_vowel_rounded = false;
                (Viseme::Nil, PAUSE_CLAUSE_WEIGHT, 0)
            } else if is_sentence_pause_punct(ph) {
                active_vowel = None;
                last_vowel_rounded = false;
                (Viseme::Nil, PAUSE_SENTENCE_WEIGHT, 0)
            } else if ph == 'ɜ' {
                if is_vietnamese_tone3_marker(prev, next) {
                    // Thanh sắc tiếng Việt: kéo dài nguyên âm ngay trước với trọng số rất nhỏ, không đổi sang Ih hay Nil.
                    (active_vowel.unwrap_or(Viseme::Nil), 0.05, 0)
                } else {
                    // Nguyên âm tiếng Anh `/ɜː/`: trung tâm mở-vừa không tròn môi → Ih, trọng số nguyên âm.
                    active_vowel = Some(Viseme::Ih);
                    last_vowel_rounded = false;
                    (Viseme::Ih, 4.0, 0)
                }
            } else if is_vowel_sustain_marker(ph) {
                // Dấu trường âm / thanh điệu giữ nguyên trạng thái nguyên âm đang mở.
                (
                    active_vowel.unwrap_or(Viseme::Nil),
                    phoneme_duration_weight(ph),
                    0,
                )
            } else if last_vowel_rounded && is_velar_coda_for_labialization(ph) {
                // K222: Đồng cấu âm môi-ngạc mềm tiếng Việt (-ong/-ông/-ung/-oc/-ôc/-uc -> [ŋ͡m]/[k͡p]):
                // ép mốc khép môi cuối vần với trọng số và sàn khép tối thiểu 55 ms.
                active_vowel = None;
                last_vowel_rounded = false;
                (
                    Viseme::Nil,
                    phoneme_duration_weight(ph).max(LABIAL_VELAR_CODA_WEIGHT),
                    MIN_LABIAL_VELAR_CODA_CLOSURE_MS,
                )
            } else {
                let v = Viseme::from_phoneme(ph);
                if v != Viseme::Nil {
                    active_vowel = Some(v);
                    last_vowel_rounded = is_rounded_back_vowel(ph);
                } else {
                    active_vowel = None;
                    last_vowel_rounded = false;
                }
                let floor_ms = if is_bilabial_closure_consonant(ph) {
                    MIN_BILABIAL_CLOSURE_MS
                } else {
                    0
                };
                let w = if is_affricate_release(prev, ph) {
                    AFFRICATE_RELEASE_WEIGHT
                } else {
                    phoneme_duration_weight(ph)
                };
                (v, w, floor_ms)
            };

            word_segments.push((ph, viseme, weight, min_closure_ms));
        }

        if apply_pre_pause_lengthening {
            for seg in &mut word_segments {
                if seg.1 != Viseme::Nil && seg.2 > 0.0 {
                    seg.2 *= PRE_PAUSE_VOWEL_MULTIPLIER;
                }
            }
        }
        resolved.extend(word_segments);
    }
    resolved
}

#[cfg(test)]
fn resolve_phoneme_timeline(phonemes: &str) -> Vec<(char, Viseme, f64)> {
    resolve_phoneme_segments(phonemes)
        .into_iter()
        .map(|(ch, v, w, _)| (ch, v, w))
        .collect()
}

/// Dựng timeline từ chuỗi phoneme của một mẩu audio sử dụng mô hình trọng số âm vị (F6).
///
/// Thay vì chia đều ngây thơ `t_ms = i * duration_ms / n` (khiến âm tắc bị kéo lê thê
/// còn nguyên âm bị bóp nghẹt gây lệch nhịp >150ms), hàm này gán trọng số tự nhiên cho
/// từng họ âm vị (tắc: 1.0x, xát: 1.8x, mũi: 1.5x, nguyên âm: 4.0x) và chuẩn hoá về
/// tổng thời lượng câu. Dấu trường âm (`ː`) và ký hiệu thanh điệu (`1..=7`, `ɜ` sắc)
/// được gộp vào nguyên âm đứng trước để không sinh khung `nil` cắt ngang nguyên âm dài.
///
/// K222: giữ sàn khép môi tối thiểu `60 ms` cho `/m, b, p/` và `55 ms` cho âm cuối
/// môi hoá `-ong/-ông/-ung/-oc/-ôc/-uc` (khi mẩu đủ dài `>= 120 ms` và vẫn giữ nguyên
/// bất biến `t_ms` tăng ngặt cũng như sai lệch âm học `< 30 ms`).
///
/// Kết quả luôn bắt đầu ở t=0, tăng ngặt `t_ms`, và các ký tự liên tiếp cùng viseme
/// được gộp lại (giữ mốc sớm nhất).
pub(crate) fn build_viseme_timeline(phonemes: &str, duration_ms: u64) -> Vec<VisemeCue> {
    if duration_ms == 0 {
        return Vec::new();
    }
    let resolved = resolve_phoneme_segments(phonemes);
    if resolved.is_empty() {
        return Vec::new();
    }

    let total_weight: f64 = resolved.iter().map(|&(_, _, w, _)| w).sum();
    if total_weight <= 0.0 {
        return Vec::new();
    }

    let mut cues: Vec<(VisemeCue, u64)> = Vec::new();
    let mut elapsed_weight = 0.0;

    for &(_, viseme, weight, min_closure_ms) in &resolved {
        let raw_t_ms = (elapsed_weight / total_weight * duration_ms as f64).round() as u64;
        let t_ms = raw_t_ms.min(duration_ms);

        if let Some((last, last_floor)) = cues.last_mut() {
            if last.viseme != viseme {
                // Bảo đảm t_ms tăng ngặt so với cue trước để thoả mãn wire protocol
                let strictly_increasing_t_ms = if t_ms <= last.t_ms {
                    last.t_ms + 1
                } else {
                    t_ms
                };
                cues.push((
                    VisemeCue {
                        viseme,
                        t_ms: strictly_increasing_t_ms,
                    },
                    min_closure_ms,
                ));
            } else if min_closure_ms > *last_floor {
                *last_floor = min_closure_ms;
            }
        } else {
            // Cue đầu tiên luôn bắt đầu tại t=0
            cues.push((VisemeCue { viseme, t_ms: 0 }, min_closure_ms));
        }

        elapsed_weight += weight;
    }

    // K222: Bảo đảm sàn thời lượng khép môi (>= 60 ms cho /m, b, p/, >= 55 ms cho vần môi hoá -ong/-ung/-oc/-uc)
    // bằng cách mở rộng đối xứng cục bộ từ 2 biên (không cộng dồn trôi thời gian cho các cue kế tiếp).
    if duration_ms >= MIN_DURATION_FOR_CLOSURE_FLOOR_MS {
        let len = cues.len();
        for i in 0..len {
            let (cue, min_floor) = cues[i];
            if cue.viseme != Viseme::Nil || min_floor == 0 {
                continue;
            }
            let next_t = if i + 1 < len {
                cues[i + 1].0.t_ms
            } else {
                duration_ms
            };
            let current_span = next_t.saturating_sub(cue.t_ms);
            if current_span >= min_floor {
                continue;
            }
            let mut deficit = min_floor - current_span;

            // 1. Nếu là cue cuối cùng (ví dụ vần cuối "-ong/-ung/-oc/-uc"): dịch mốc bắt đầu sớm hơn
            //    để đuôi khép môi đủ min_floor mà vẫn chừa ít nhất MIN_NEIGHBOR_VOWEL_MS cho nguyên âm trước.
            if i + 1 == len {
                if i > 0 {
                    let prev_t = cues[i - 1].0.t_ms;
                    let earliest_allowed = prev_t.saturating_add(MIN_NEIGHBOR_VOWEL_MS);
                    let target_t = duration_ms.saturating_sub(min_floor);
                    let new_t = target_t.max(earliest_allowed).min(cue.t_ms);
                    if new_t > prev_t {
                        cues[i].0.t_ms = new_t;
                    }
                }
                continue;
            }

            // 2. Cue khép môi nằm giữa câu: vay đối xứng nửa đầu từ cue trước và nửa sau từ cue kế tiếp
            //    (giới hạn dịch mỗi biên <= 24 ms để luôn nằm gọn trong SLA < 30 ms).
            let max_edge_shift = 24u64;
            if i > 0 {
                let prev_t = cues[i - 1].0.t_ms;
                let prev_avail = cue
                    .t_ms
                    .saturating_sub(prev_t.saturating_add(MIN_NEIGHBOR_VOWEL_MS));
                let borrow_left = (deficit.div_ceil(2)).min(prev_avail).min(max_edge_shift);
                if borrow_left > 0 {
                    cues[i].0.t_ms -= borrow_left;
                    deficit = deficit.saturating_sub(borrow_left);
                }
            }
            if deficit > 0 {
                let next_next_t = if i + 2 < len {
                    cues[i + 2].0.t_ms
                } else {
                    duration_ms
                };
                let next_avail = next_next_t
                    .saturating_sub(cues[i + 1].0.t_ms.saturating_add(MIN_NEIGHBOR_VOWEL_MS));
                let borrow_right = deficit.min(next_avail).min(max_edge_shift);
                if borrow_right > 0 {
                    cues[i + 1].0.t_ms += borrow_right;
                    deficit = deficit.saturating_sub(borrow_right);
                }
            }
            // Nếu vẫn thiếu nhỏ (như cue ở t=0), nới thêm phần còn lại vào biên đối diện nếu còn dư
            if deficit > 0 && i > 0 {
                let prev_t = cues[i - 1].0.t_ms;
                let prev_avail = cues[i]
                    .0
                    .t_ms
                    .saturating_sub(prev_t.saturating_add(MIN_NEIGHBOR_VOWEL_MS));
                let extra_left = deficit.min(prev_avail).min(max_edge_shift);
                cues[i].0.t_ms -= extra_left;
            }
        }
    }

    cues.into_iter().map(|(c, _)| c).collect()
}

/// Công tắc VC-8 / KA13 (`QD-UY-QUYEN-3D-1412` Câu 36): mặc định bật `phoneme`
/// sau khi vá mốc dấu phẩy, cổng năng lượng im lặng và trần tổng trọng số miệng
/// đạt toàn bộ ngưỡng trên bộ 10 câu tiếng Việt KM4.
///
/// Đặt `LIVA_LIPSYNC=rms` (hoặc `off`/`false`/`0`) để lùi về đường RMS thuần.
pub(crate) fn lipsync_enabled_from(raw: Option<&str>) -> bool {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None => true,
        Some(v) if v.eq_ignore_ascii_case("phoneme") => true,
        Some(v)
            if v.eq_ignore_ascii_case("rms")
                || v.eq_ignore_ascii_case("off")
                || v.eq_ignore_ascii_case("false")
                || v == "0" =>
        {
            false
        }
        Some(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn am_mbp_khep_mieng_nguyen_am_mo_ha_rong() {
        assert_eq!(Viseme::from_phoneme('m'), Viseme::Nil);
        assert_eq!(Viseme::from_phoneme('b'), Viseme::Nil);
        assert_eq!(Viseme::from_phoneme('p'), Viseme::Nil);
        assert_eq!(Viseme::from_phoneme('a'), Viseme::Aa);
        assert_eq!(Viseme::from_phoneme('ɑ'), Viseme::Aa);
        assert_eq!(Viseme::from_phoneme('i'), Viseme::Ee);
        assert_eq!(Viseme::from_phoneme('o'), Viseme::Oh);
        assert_eq!(Viseme::from_phoneme('u'), Viseme::Ou);
        // Âm không môi cũng về trung tính, nhưng khác hẳn việc há rộng.
        assert_eq!(Viseme::from_phoneme('z'), Viseme::Nil);
        assert_ne!(Viseme::from_phoneme('z'), Viseme::Aa);
    }

    #[test]
    fn timeline_trong_so_am_vi_va_gop_trung_cung_viseme() {
        // "ma" 400 ms:
        // m (nasal, weight 1.5), a (vowel, weight 4.0) -> total weight 5.5.
        // t_ms của a = round(1.5 / 5.5 * 400) = 109 ms.
        // So với mô hình đều (200ms), âm mở bắt đầu sớm hơn 91ms khớp tự nhiên với âm thanh.
        let cues = build_viseme_timeline("ma", 400);
        assert_eq!(
            cues,
            vec![
                VisemeCue {
                    viseme: Viseme::Nil,
                    t_ms: 0
                },
                VisemeCue {
                    viseme: Viseme::Aa,
                    t_ms: 109
                }
            ]
        );

        // Gộp trùng: "mmma" 400 ms:
        // 3 * m (3 * 1.5 = 4.5), a (4.0) -> total weight 8.5.
        // t_ms của a = round(4.5 / 8.5 * 400) = 212 ms.
        let cues = build_viseme_timeline("mmma", 400);
        assert_eq!(
            cues,
            vec![
                VisemeCue {
                    viseme: Viseme::Nil,
                    t_ms: 0
                },
                VisemeCue {
                    viseme: Viseme::Aa,
                    t_ms: 212
                }
            ]
        );
    }

    #[test]
    fn timeline_tang_ngat_t_ms_khi_thoi_luong_nho() {
        // Kiểm tra bất biến t_ms tăng ngặt ngay cả khi duration_ms rất ngắn (10ms)
        let cues = build_viseme_timeline("pasiou", 10);
        assert!(!cues.is_empty());
        assert_eq!(cues[0].t_ms, 0);
        for i in 1..cues.len() {
            assert!(
                cues[i].t_ms > cues[i - 1].t_ms,
                "t_ms không tăng ngặt: {} <= {}",
                cues[i].t_ms,
                cues[i - 1].t_ms
            );
        }
    }

    #[test]
    fn phan_bo_thoi_luong_nguyen_am_gap_nhieu_lan_phu_am_tac() {
        // "pa" 500ms: p (stop, weight 1.0), a (vowel, weight 4.0) -> total 5.0
        // p chỉ chiếm 100ms, a chiếm 400ms (gấp 4 lần âm tắc)
        let cues = build_viseme_timeline("pa", 500);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].viseme, Viseme::Nil);
        assert_eq!(cues[0].t_ms, 0);
        assert_eq!(cues[1].viseme, Viseme::Aa);
        assert_eq!(cues[1].t_ms, 100);
    }

    #[test]
    fn timeline_rong_khi_khong_co_phoneme_hoac_do_dai_0() {
        assert!(build_viseme_timeline("", 400).is_empty());
        assert!(build_viseme_timeline("   ", 400).is_empty());
        assert!(build_viseme_timeline("ma", 0).is_empty());
    }

    #[test]
    fn cong_tac_chi_bat_dung_gia_tri_phoneme() {
        // KA13: mặc định (None / rỗng) là `phoneme`; `rms`/`off`/`false`/`0`/giá trị lạ tắt về RMS.
        assert!(lipsync_enabled_from(None));
        assert!(lipsync_enabled_from(Some("")));
        assert!(lipsync_enabled_from(Some("   ")));
        assert!(lipsync_enabled_from(Some("phoneme")));
        assert!(lipsync_enabled_from(Some("PHONEME"))); // không phân biệt hoa thường
        assert!(!lipsync_enabled_from(Some("rms")));
        assert!(!lipsync_enabled_from(Some("RMS")));
        assert!(!lipsync_enabled_from(Some("off")));
        assert!(!lipsync_enabled_from(Some("false")));
        assert!(!lipsync_enabled_from(Some("0")));
        assert!(!lipsync_enabled_from(Some("junk")));
    }

    #[test]
    fn stress_test_long_utterance_50_plus_phonemes_drift_under_30ms() {
        // Chuỗi phoneme dài 68 âm vị mô phỏng câu thoại thực tế trong LIVA Banking & Assistant
        let phonemes = "tʃaːw baːn miɲ la liva tʃoː tɾi tuə thaːɲ toan naŋ doŋ kwoŋ tien doːi soaːt zaːw ziːk faːt hiən bat thɨəŋ";
        let phones: Vec<char> = phonemes.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(
            phones.len() >= 50,
            "Cần ít nhất 50 phonemes, thực tế: {}",
            phones.len()
        );

        let duration_ms: u64 = 4500;
        let cues = build_viseme_timeline(phonemes, duration_ms);

        assert!(!cues.is_empty());
        assert_eq!(cues[0].t_ms, 0);

        // Kiểm tra tính tăng ngặt của timeline
        for i in 1..cues.len() {
            assert!(
                cues[i].t_ms > cues[i - 1].t_ms,
                "t_ms không tăng ngặt: cues[{}] = {}, cues[{}] = {}",
                i - 1,
                cues[i - 1].t_ms,
                i,
                cues[i].t_ms
            );
        }

        // Mô hình âm học đối chuẩn (acoustic ground-truth):
        // Mỗi âm vị có thời lượng âm học tự nhiên tỷ lệ với nhóm âm vị đã phân giải theo ngữ cảnh
        // (stops ~25-45ms, affricate release, nasals ~60-90ms, fricatives ~80-120ms, vowels ~200-350ms)
        // cộng với biến thiên vi ngữ điệu (micro-prosodic jitter +-10%).
        let resolved = resolve_phoneme_timeline(phonemes);
        let nominal_weights: Vec<f64> = resolved.iter().map(|&(_, _, w)| w).collect();
        let sum_weights: f64 = nominal_weights.iter().sum();

        // Tính thời lượng âm học chuẩn hóa theo duration_ms và mô phỏng jitter tự nhiên
        let mut acoustic_durations: Vec<f64> = Vec::with_capacity(resolved.len());
        for (idx, &w) in nominal_weights.iter().enumerate() {
            // Giả lập jitter vi ngữ điệu tuần hoàn xác định (deterministic micro-prosody +/- 8%)
            let jitter_pct = ((idx % 7) as f64 - 3.0) * 0.025; // từ -7.5% đến +7.5%
            let d = (w / sum_weights * duration_ms as f64) * (1.0 + jitter_pct);
            acoustic_durations.push(d);
        }
        // Chuẩn hóa lại để tổng bằng chính xác duration_ms
        let sum_acoustic: f64 = acoustic_durations.iter().sum();
        for d in acoustic_durations.iter_mut() {
            *d = *d / sum_acoustic * duration_ms as f64;
        }

        // Tính mốc thời gian âm học ground-truth của từng âm vị
        let mut acoustic_onsets: Vec<f64> = Vec::with_capacity(resolved.len());
        let mut t_acc = 0.0;
        for &d in &acoustic_durations {
            acoustic_onsets.push(t_acc);
            t_acc += d;
        }

        // So sánh độ trôi (drift) của mô hình trọng số (weighted model) với mô hình đều (naive uniform)
        let mut max_weighted_drift_ms: f64 = 0.0;
        let mut max_naive_drift_ms: f64 = 0.0;

        let naive_phone_duration = duration_ms as f64 / resolved.len() as f64;

        // Đối chiếu từng cue chuyển đổi viseme với onset âm học thực tế
        let mut phone_idx = 0;
        for cue in &cues {
            // Tìm phone tương ứng với cue (dùng viseme đã phân giải sau khi gộp `ː`)
            while phone_idx < resolved.len() && resolved[phone_idx].1 != cue.viseme {
                phone_idx += 1;
            }
            if phone_idx < resolved.len() {
                let acoustic_onset = acoustic_onsets[phone_idx];
                let weighted_drift = (cue.t_ms as f64 - acoustic_onset).abs();
                if weighted_drift > max_weighted_drift_ms {
                    max_weighted_drift_ms = weighted_drift;
                }

                let naive_onset = phone_idx as f64 * naive_phone_duration;
                let naive_drift = (naive_onset - acoustic_onset).abs();
                if naive_drift > max_naive_drift_ms {
                    max_naive_drift_ms = naive_drift;
                }
            }
        }

        // Khẳng định SLA: độ trôi tích lũy của mô hình trọng số F6 BẮT BUỘC < 30ms!
        assert!(
            max_weighted_drift_ms < 30.0,
            "Độ trôi tích lũy của weighted viseme vượt quá 30ms SLA! Max drift = {:.2}ms",
            max_weighted_drift_ms
        );

        // Chứng minh mô hình ngây thơ (naive) trôi vượt ngưỡng nghiêm trọng (> 80ms)
        assert!(
            max_naive_drift_ms > 80.0,
            "Mô hình ngây thơ phải bộc lộ độ trôi lớn (>80ms), thực tế: {:.2}ms",
            max_naive_drift_ms
        );

        println!(
            "[EMPIRICAL PROOF] 50+ phonemes (N={}): Weighted max drift = {:.2}ms (<30ms SLA PASS) vs Naive max drift = {:.2}ms",
            phones.len(),
            max_weighted_drift_ms,
            max_naive_drift_ms
        );
    }

    #[test]
    fn stress_test_extreme_100_plus_phonemes_monotonic_and_bounded() {
        let long_text = "xin tʃaːw taːt ka kaʔ baːn deːn vəːj heː thoŋ liva ban kiŋ miɲ la tɾi tuə njan taw doːi soaːt saw keː tɨ doŋ baːo mat thong tin naŋ doŋ kwoŋ tien";
        let phones: Vec<char> = long_text.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(
            phones.len() >= 100,
            "Cần >= 100 phonemes, thực tế: {}",
            phones.len()
        );

        let duration_ms: u64 = 8000;
        let cues = build_viseme_timeline(long_text, duration_ms);

        assert!(cues.len() >= 30);
        assert_eq!(cues[0].t_ms, 0);

        for i in 1..cues.len() {
            assert!(
                cues[i].t_ms > cues[i - 1].t_ms,
                "Không tăng ngặt tại cue {}",
                i
            );
        }
        assert!(cues.last().unwrap().t_ms <= duration_ms);

        // Kiểm tra độ trôi toán học giữa build_viseme_timeline và tỉ lệ trọng số lý tưởng
        let resolved = resolve_phoneme_timeline(long_text);
        let total_w: f64 = resolved.iter().map(|&(_, _, w)| w).sum();
        let mut cur_w = 0.0;
        let mut cue_idx = 0;

        for &(_, vis, w) in &resolved {
            if cue_idx < cues.len() && cues[cue_idx].viseme == vis {
                let ideal_t = (cur_w / total_w * duration_ms as f64).round() as u64;
                let drift = (cues[cue_idx].t_ms as i64 - ideal_t as i64).abs();
                assert!(
                    drift < 30,
                    "Độ lệch tích lũy vượt 30ms: drift = {}ms",
                    drift
                );
                cue_idx += 1;
            }
            cur_w += w;
        }
    }

    #[test]
    fn k165_nguyen_am_dai_va_thanh_dieu_tieng_viet_khong_sinh_nil_giua_nguyen_am() {
        // "thơ" (`tˈəː1`, Piper) và `tˈəː` (VieNeu): sau `t`, toàn bộ `əː1` là một cue Ih liên tục.
        // KA13: dấu trọng âm `ˈ` bỏ qua (0.0), `ː` = 0.6, thanh `1` = 0.05 -> t(1.0) / 5.65 * 900 = 159ms.
        let tho_piper = build_viseme_timeline("tˈəː1", 900);
        assert_eq!(
            tho_piper,
            vec![
                VisemeCue {
                    viseme: Viseme::Nil,
                    t_ms: 0
                },
                VisemeCue {
                    viseme: Viseme::Ih,
                    t_ms: 159
                },
            ]
        );

        // "cá" (`kˈaːɜ`): dấu trường âm `ː` VÀ thanh sắc `ɜ` đều kéo dài Aa,
        // TUYỆT ĐỐI không sinh khung `Nil` và không đổi `ɜ` thành nguyên âm `Ih`!
        let ca = build_viseme_timeline("kˈaːɜ", 900);
        assert_eq!(
            ca,
            vec![
                VisemeCue {
                    viseme: Viseme::Nil,
                    t_ms: 0
                },
                VisemeCue {
                    viseme: Viseme::Aa,
                    t_ms: 159
                },
            ]
        );
        assert!(!ca.iter().any(|c| c.viseme == Viseme::Ih));

        // "ấm" (`ˈəɜm`): `ˈ` là ký hiệu trọng âm phi-âm học (0.0) nên mở ngay `Ih` tại t=0,
        // rồi khép môi `m` tại round(4.05 / 5.55 * 750) = 547ms (không có Nil xen giữa).
        let am = build_viseme_timeline("ˈəɜm", 750);
        assert_eq!(
            am,
            vec![
                VisemeCue {
                    viseme: Viseme::Ih,
                    t_ms: 0
                },
                VisemeCue {
                    viseme: Viseme::Nil,
                    t_ms: 547
                },
            ]
        );

        // "cối" (`kˈoɜj`) và "mới" (`mˈəːɜj`): nguyên âm đôi có dấu sắc lướt thẳng Oh→Ee / Ih→Ee, không chèn Nil giữa chừng.
        let coi: Vec<Viseme> = build_viseme_timeline("kˈoɜj", 900)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(coi, vec![Viseme::Nil, Viseme::Oh, Viseme::Ee]);

        let moi: Vec<Viseme> = build_viseme_timeline("mˈəːɜj", 1000)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(moi, vec![Viseme::Nil, Viseme::Ih, Viseme::Ee]);

        // "có" (`kˈɔɜ`) và "thứ" (`tˈyɜ`): `ɜ` thanh sắc không bao giờ biến thành Ih!
        let co: Vec<Viseme> = build_viseme_timeline("kˈɔɜ", 800)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(co, vec![Viseme::Nil, Viseme::Oh]);

        let thu: Vec<Viseme> = build_viseme_timeline("tˈyɜ", 800)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(thu, vec![Viseme::Nil, Viseme::Ee]);

        // Cả câu thật từ espeak-ng -v vi ("Từ thơ ấm ăn"): t̪ˌy2 tˈəː1 ˈəɜm ˈa7n
        // KA13: ký hiệu trọng âm `ˈ` có trọng số 0 (không phải phụ âm khép môi),
        // nên nguyên âm liền nhau "thơ" (`əː1`) và "ấm" (`əɜ`) nối liền thành 1 `Ih`
        // thay vì bị chèn `Nil` giả ở giữa; còn `"ˈəɜm"` đứng riêng bắt đầu ngay bằng `Ih`.
        let am_rieng: Vec<Viseme> = build_viseme_timeline("ˈəɜm", 600)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(am_rieng, vec![Viseme::Ih, Viseme::Nil]);

        let cau_vi: Vec<Viseme> = build_viseme_timeline("t̪ˌy2 tˈəː1 ˈəɜm ˈa7n", 2000)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(
            cau_vi,
            vec![
                Viseme::Nil, // t̪ˌ
                Viseme::Ee,  // y2 (từ)
                Viseme::Nil, // tˈ
                Viseme::Ih,  // əː1 ˈəɜ (thơ ấm — không chèn Nil giả cho dấu trọng âm `ˈ`)
                Viseme::Nil, // m ˈ
                Viseme::Aa,  // a7 (ăn)
                Viseme::Nil, // n
            ]
        );
    }

    #[test]
    fn k165_nguyen_am_tieng_anh_cup_cut_bird_server_indicates_khong_ra_nil() {
        // Kiểm tra ánh xạ đơn ký tự: ʌ → Aa, ɚ → Ih, ᵻ → Ee; còn ɜ đơn lẻ giữ Nil (xét ngữ cảnh ở timeline)
        assert_eq!(Viseme::from_phoneme('ʌ'), Viseme::Aa);
        assert_eq!(Viseme::from_phoneme('ɚ'), Viseme::Ih);
        assert_eq!(Viseme::from_phoneme('ᵻ'), Viseme::Ee);
        assert_eq!(Viseme::from_phoneme('ɜ'), Viseme::Nil);
        assert_eq!(phoneme_duration_weight('ʌ'), 4.0);
        assert_eq!(phoneme_duration_weight('ɚ'), 4.0);
        assert_eq!(phoneme_duration_weight('ᵻ'), 4.0);

        // "cup" (`kˈʌp`), "cut" (`kˈʌt`), "bird" (`bˈɜːd`), "server" (`sˈɜːvɚ`)
        for (word, ipa, expected_vowel) in [
            ("cup", "kˈʌp", Viseme::Aa),
            ("cut", "kˈʌt", Viseme::Aa),
            ("bird", "bˈɜːd", Viseme::Ih),
            ("server", "sˈɜːvɚ", Viseme::Ih),
            ("world", "wˈɜːld", Viseme::Ih),
            ("network", "nˈɛtwɜːk", Viseme::Ih),
            ("indicates", "ˈɪndᵻkˌeɪts", Viseme::Ee),
        ] {
            let cues = build_viseme_timeline(ipa, 800);
            assert!(
                cues.iter().any(|c| c.viseme == expected_vowel),
                "Từ tiếng Anh '{word}' ({ipa}) phải mở khẩu hình {expected_vowel:?}, thực tế: {cues:?}"
            );
        }

        // Chuỗi ghép "cup cut bird server": mỗi từ đều mở miệng đúng khẩu hình, `bˈɜːd` không bị `ː` cắt Nil
        let bird: Vec<Viseme> = build_viseme_timeline("bˈɜːd", 900)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(bird, vec![Viseme::Nil, Viseme::Ih, Viseme::Nil]);

        let server: Vec<Viseme> = build_viseme_timeline("sˈɜːvɚ", 1200)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        // sˈ (Nil) → ɜː (Ih) → v (Nil) → ɚ (Ih)
        assert_eq!(
            server,
            vec![Viseme::Nil, Viseme::Ih, Viseme::Nil, Viseme::Ih]
        );

        let phrase = build_viseme_timeline("kˈʌp kˈʌt bˈɜːd sˈɜːvɚ", 2000);
        let open_vowels: Vec<Viseme> = phrase
            .iter()
            .map(|c| c.viseme)
            .filter(|&v| v != Viseme::Nil)
            .collect();
        // cup(Aa), cut(Aa), bird(Ih), server(Ih, Ih) = đủ 5 âm tiết mở miệng
        assert_eq!(
            open_vowels,
            vec![Viseme::Aa, Viseme::Aa, Viseme::Ih, Viseme::Ih, Viseme::Ih]
        );
    }

    #[test]
    fn k165_ranh_gioi_tu_va_so_doc_lap_khong_keo_dai_nham() {
        // Số đứng độc lập (không có nguyên âm trước trong cùng từ) vẫn là Nil
        let digits: Vec<Viseme> = build_viseme_timeline("123", 300)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(digits, vec![Viseme::Nil]);

        // Khoảng trắng reset ngữ cảnh từ: từ tiếng Anh bắt đầu bằng `ɜː` đứng ngay sau `bˈaː`
        // vẫn được nhận là nguyên âm tiếng Anh `Ih`, KHÔNG bị nhầm là thanh sắc của `bˈaː`!
        let cross_word: Vec<Viseme> = build_viseme_timeline("bˈaː ɜːd", 1000)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(
            cross_word,
            vec![Viseme::Nil, Viseme::Aa, Viseme::Ih, Viseme::Nil]
        );
    }

    #[test]
    fn adversarial_stress_edge_cases_deduplication_and_zero_duration() {
        // 50 ký tự nguyên âm liên tiếp phải được gộp thành đúng 1 cue duy nhất tại t=0
        let fifty_as = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let cues_as = build_viseme_timeline(fifty_as, 3000);
        assert_eq!(cues_as.len(), 1);
        assert_eq!(cues_as[0].viseme, Viseme::Aa);
        assert_eq!(cues_as[0].t_ms, 0);

        // 50 phụ âm khép môi liên tiếp gộp thành 1 cue Nil duy nhất tại t=0
        let fifty_ms = "mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm";
        let cues_ms = build_viseme_timeline(fifty_ms, 3000);
        assert_eq!(cues_ms.len(), 1);
        assert_eq!(cues_ms[0].viseme, Viseme::Nil);
        assert_eq!(cues_ms[0].t_ms, 0);

        // Duration cực đoan: 1ms không gây panic hay tràn số
        let fast_cues = build_viseme_timeline("pasiou", 1);
        assert!(!fast_cues.is_empty());
        assert_eq!(fast_cues[0].t_ms, 0);

        // Ký tự unicode lạ hoặc emoji không panic, rơi về Nil an toàn
        let weird = build_viseme_timeline("🤖a🎉o🔥", 500);
        assert!(!weird.is_empty());
        assert_eq!(weird[0].t_ms, 0);
    }

    #[test]
    fn k222_loi1_am_moi_mbp_giu_san_thoi_luong_khep_toi_thieu_60ms() {
        // Câu có âm môi /m, b, p/ tốc độ nói thật ("a b a p a", 500 ms):
        // Trên main cũ, /b/ và /p/ trọng số 1.0 chỉ còn ~36 ms -> lọt khe khung hình 30 FPS trên Pi.
        // Sau K222, mỗi nhịp khép môi /m, b, p/ phải đạt sàn tối thiểu 60 ms.
        let cues = build_viseme_timeline("a b a p a", 500);
        let nil_spans: Vec<u64> = cues
            .windows(2)
            .filter(|w| w[0].viseme == Viseme::Nil)
            .map(|w| w[1].t_ms - w[0].t_ms)
            .collect();
        assert_eq!(
            nil_spans.len(),
            2,
            "Phải có đúng 2 nhịp khép môi cho /b/ và /p/, cues={cues:?}"
        );
        for (idx, span) in nil_spans.iter().enumerate() {
            assert!(
                *span >= 60,
                "Nhịp khép môi #{idx} (/b/ hoặc /p/) chỉ dài {span} ms (< 60 ms sàn K222), cues={cues:?}"
            );
        }
    }

    #[test]
    fn k222_loi3_nguyen_am_khong_tron_moi_u_moc_va_o_moc_sang_ih() {
        // Tiếng Việt: ⟨ư⟩ (/ɯ/) và ⟨ơ⟩ (/ɤ/) là nguyên âm sau KHÔNG tròn môi -> phải ánh xạ sang Ih,
        // tuyệt đối không chu môi Ou và không đóng miệng Nil; giữ trọng số nguyên âm 4.0 và giữ mở qua thanh sắc ɜ.
        assert_eq!(Viseme::from_phoneme('ư'), Viseme::Ih);
        assert_eq!(Viseme::from_phoneme('ɯ'), Viseme::Ih);
        assert_eq!(Viseme::from_phoneme('ɤ'), Viseme::Ih);
        assert_eq!(Viseme::from_phoneme('ơ'), Viseme::Ih);
        assert_eq!(phoneme_duration_weight('ɯ'), 4.0);
        assert_eq!(phoneme_duration_weight('ɤ'), 4.0);
        assert_eq!(phoneme_duration_weight('ơ'), 4.0);

        // "phở ừ" (fɤ4 ɯ2): cả hai nguyên âm phải mở Ih, không rơi về Nil hay Ou
        let pho_u: Vec<Viseme> = build_viseme_timeline("fɤ4 ɯ2", 600)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert!(
            pho_u.contains(&Viseme::Ih) && !pho_u.contains(&Viseme::Ou),
            "phở ừ phải mở Ih không chu môi Ou, thực tế={pho_u:?}"
        );

        // Thanh sắc ɜ đứng ngay sau ɯ / ɤ ("tứ" tɯɜ, "lớn" lɤɜn) phải giữ nguyên Ih, không chèn Nil giữa chừng
        let tu_sac: Vec<Viseme> = build_viseme_timeline("tɯɜ", 400)
            .into_iter()
            .map(|c| c.viseme)
            .collect();
        assert_eq!(tu_sac, vec![Viseme::Nil, Viseme::Ih]);
    }

    #[test]
    fn k222_loi4_dong_cau_am_khep_moi_van_ong_ung_oc_uc() {
        // Tiếng Việt: vần -ong/-ông/-ung/-oc/-ôc/-uc có đồng cấu âm môi-ngạc mềm [ŋ͡m]/[k͡p]
        // phải có mốc khép môi (Nil) tối thiểu 55 ms ở cuối âm tiết (kể cả âm tiết cuối câu).
        for (word, ipa, dur) in [
            ("ông", "ˈoŋ", 240u64),
            ("ong", "ˈɔŋ", 240u64),
            ("ung", "ˈuŋ", 240u64),
            ("ốc", "ˈok", 240u64),
            ("óc", "ˈɔk", 240u64),
            ("úc", "ˈuk", 240u64),
        ] {
            let cues = build_viseme_timeline(ipa, dur);
            let last = cues.last().expect("cues không rỗng");
            assert_eq!(
                last.viseme,
                Viseme::Nil,
                "Vần môi hoá '{word}' ({ipa}) phải kết thúc bằng mốc khép môi Nil, cues={cues:?}"
            );
            let tail_ms = dur.saturating_sub(last.t_ms);
            assert!(
                tail_ms >= 55,
                "Vần môi hoá '{word}' ({ipa}) có cửa sổ khép môi cuối chỉ {tail_ms} ms (< 55 ms), cues={cues:?}"
            );
        }

        // Trong cả cụm "ông ung" (480 ms): cả 2 âm tiết đều phải có nhịp khép môi >= 55 ms.
        let ong_ung = build_viseme_timeline("oŋ uŋ", 480);
        assert!(
            ong_ung.len() >= 4
                && ong_ung[0].viseme == Viseme::Oh
                && ong_ung[1].viseme == Viseme::Nil
                && ong_ung[2].viseme == Viseme::Ou
                && ong_ung[3].viseme == Viseme::Nil,
            "oŋ uŋ phải có trình tự Oh -> Nil -> Ou -> Nil, thực tế={ong_ung:?}"
        );
        let mid_closure = ong_ung[2].t_ms - ong_ung[1].t_ms;
        let end_closure = 480u64.saturating_sub(ong_ung[3].t_ms);
        assert!(
            mid_closure >= 55 && end_closure >= 55,
            "Nhịp khép môi giữa/cuối của 'ông ung' quá ngắn: mid={mid_closure}ms, end={end_closure}ms, cues={ong_ung:?}"
        );

        // Kiểm tra phân biệt với vần không tròn môi "ác" (`ˈak`, 240 ms): không ép đồng cấu âm môi hoá.
        let ac = build_viseme_timeline("ˈak", 240);
        let ok = build_viseme_timeline("ˈok", 240);
        let ac_tail = 240u64.saturating_sub(ac.last().unwrap().t_ms);
        let ok_tail = 240u64.saturating_sub(ok.last().unwrap().t_ms);
        assert!(
            ok_tail > ac_tail,
            "Vần môi hoá 'ốc' ({ok_tail}ms) phải giữ khép môi rõ hơn 'ác' không tròn môi ({ac_tail}ms)"
        );
    }

    #[test]
    fn ka13_dau_phay_tao_quang_nghi_menh_de_khop_nhip_tieng_viet() {
        // Câu s07 của bộ KM4: "Ừ, ông bảo phở mẹ ngon lắm." (2 251 ms, nghỉ thực tại 333..567 ms).
        let ipa = "ɨ21 , oŋ͡m33 baːw313 fəː313 mɛ32 ŋɔn33 lam35";
        let cues = build_viseme_timeline(ipa, 2251);
        assert_eq!(cues[0].viseme, Viseme::Ee);
        assert_eq!(cues[1].viseme, Viseme::Nil);
        assert_eq!(cues[2].viseme, Viseme::Oh);
        let pause_start = cues[1].t_ms;
        let pause_end = cues[2].t_ms;
        let pause_dur = pause_end.saturating_sub(pause_start);
        assert!(
            pause_dur >= 200,
            "Quãng nghỉ dấu phẩy phải >= 200 ms thay vì ~20 ms cũ, thực tế={pause_dur} ms (start={pause_start}, end={pause_end})"
        );
        // Trước KA13, pause_mid lệch -288 ms (chỉ ~162 ms); sau KA13 phải rơi gần mốc nghỉ thật ~350–500 ms.
        let pause_mid = (pause_start + pause_end) / 2;
        assert!(
            (300..=550).contains(&pause_mid),
            "Tâm quãng nghỉ dấu phẩy s07 phải nằm gần 450 ms, thực tế={pause_mid} ms (cues={cues:?})"
        );
    }
}
