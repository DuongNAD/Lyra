//! Tìm câu gọi "hây lai ra" ngay trên xác suất từng khung của Parakeet.
//!
//! "Hey Lyra" đọc kiểu Việt là ba âm không có trong từ điển, nên bộ chép chữ mỗi lần ghi một kiểu
//! ("Hơi lai ra", "Hãy lại ra", "Hayai ra"...). So chữ thì hoặc trượt gần hết, hoặc phải nhận cả câu
//! nói thường. Ở đây chấm thẳng từng cụm: điểm = log P(đường CTC tốt nhất đọc đúng cụm) trừ log
//! P(đường tự do tốt nhất trên cùng các khung). 0 là model nghe đúng cụm đó, càng âm càng xa.

/// Các cách viết một từ bằng mảnh BPE của model, mỗi cách là các mảnh cách nhau bằng dấu trắng.
type Spellings = &'static [&'static str];

const HEY: Spellings = &[
    "▁h ây", "▁h ay", "▁hay", "▁hãy", "▁h ai", "▁h ơi", "▁h ê", "▁h e", "▁H ây", "▁H ay",
];
const LY: Spellings = &["▁l ai", "▁lại", "▁l ay", "▁l ây", "▁L ai"];
const RA: Spellings = &["▁ra", "▁r a"];
/// "Lyra" đọc gần tiếng Anh thì Parakeet nghe âm cuối thành các chữ này. Chỉ ghép với [`LAI`]: đi với
/// "lại" thì thành câu nói thường ("hay lại già rồi", "hai lại giờ này mới về").
const LAI: Spellings = &["▁l ai", "▁l ay", "▁l ây", "▁L ai"];
const RA_LOAI: Spellings = &[
    "▁già",
    "▁gi à",
    "▁r à",
    "▁rà",
    "▁r ơ",
    "▁r ờ",
    "▁giờ",
    "▁gi ờ",
    "▁d à",
    "▁rồi",
    "sa",
    "s a",
];
/// "Hey Lyra" đọc kiểu Anh dính thành một từ "Heli ra", "Helir". Riêng "he li" là câu nói thường
/// ("Hello mọi người", "heo lai"), nên phải có âm cuối.
const HE: Spellings = &["▁h ê", "▁h e", "▁H e", "▁H ê"];
const LI: Spellings = &["li", "l i"];
const RA_SAU_LI: Spellings = &["▁ra", "▁r a", "▁rồi", "r"];
const CHAO: Spellings = &["▁ch ào", "▁C h ào"];
const OI: Spellings = &["▁ơi", "▁ ơi"];

/// Số khung (80 ms) không có chữ nào ngay trước cụm. Gọi tên thì có ngắt hơi; "anh ấy hay lại ra
/// ngoài" thì không. Đầu clip cũng tính là lặng. Đo trên 62 câu có "hay lại ra" ở giữa: 0 khung nhầm
/// 53, 3 khung nhầm 6, 4 khung nhầm 1; số lần nhận câu gọi như nhau từ 3 đến 6 khung.
const QUIET_FRAMES: usize = 4;

/// (tên để ghi log, các từ, điểm thấp nhất được nhận).
///
/// Đo 24/12/2026 trên 72 câu gọi (6 câu giọng thật, còn lại giọng máy Việt và Anh) và 256 câu nói
/// thường cố ý chọn gần âm: thêm ba cụm "hây lai rà", "hây li ra", "hê li ra" thì nhận 62 câu gọi, nhận
/// nhầm 19 câu thường.
///
/// "Lai ra ơi" chặt hơn: 25/12/2026 Lyra tự thức hai lần trong 45 phút, cả hai do cụm này ở -7,3 và
/// -7,5. Siết về -5,5 thì câu "Lai ra ơi" đọc bằng giọng máy tụt từ 3/8 còn 2/8,
/// "Hây lai ra ơi" từ 10/10 còn 9/10, "Hây lai ra" không đổi.
const PHRASES: &[(&str, &[Spellings], f32)] = &[
    ("hây lai ra", &[HEY, LY, RA], -8.0),
    ("hây lai rà", &[HEY, LAI, RA_LOAI], -8.0),
    ("hây li ra", &[HEY, LI, RA], -6.0),
    ("hê li ra", &[HE, LI, RA_SAU_LI], -4.0),
    ("lai ra ơi", &[LY, RA, OI], -5.5),
    ("chào lai ra", &[CHAO, LY, RA], -8.0),
];

/// Trượt ngưỡng không quá chừng này thì ghi log, để biết vì sao phải gọi lần hai.
const NEAR_MISS: f32 = 6.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WakeHit {
    pub phrase: &'static str,
    pub score: f32,
    /// Điểm vượt ngưỡng bao nhiêu, lấy theo cụm vượt nhiều nhất.
    pub margin: f32,
    /// Khung ngay sau cụm.
    pub end: usize,
}

struct Phrase {
    name: &'static str,
    /// Từng từ → từng cách viết → chuỗi trạng thái CTC (mảnh, blank, mảnh...).
    words: Vec<Vec<Vec<usize>>>,
    threshold: f32,
}

pub struct WakeSpotter {
    phrases: Vec<Phrase>,
    /// Mảnh có thể thuộc câu lệnh: `Some(mở đầu một từ?)`. Dấu câu và "ơi" là `None`.
    command_piece: Vec<Option<bool>>,
    vocab_len: usize,
}

impl WakeSpotter {
    /// Cách viết nào có mảnh không nằm trong `vocab` thì bỏ; từ nào không còn cách viết thì bỏ cả cụm.
    pub fn new(vocab: &[String]) -> Self {
        let blank = vocab.len();
        let id = |piece: &str| vocab.iter().position(|v| v == piece);
        let compile = |spelling: &&str| -> Option<Vec<usize>> {
            let mut states = Vec::new();
            for piece in spelling.split(' ') {
                if !states.is_empty() {
                    states.push(blank);
                }
                states.push(id(piece)?);
            }
            Some(states)
        };
        let phrases = PHRASES
            .iter()
            .filter_map(|(name, words, threshold)| {
                let words: Vec<Vec<Vec<usize>>> = words
                    .iter()
                    .map(|w| w.iter().filter_map(compile).collect())
                    .collect();
                (!words.iter().any(Vec::is_empty)).then_some(Phrase {
                    name,
                    words,
                    threshold: *threshold,
                })
            })
            .collect();
        let command_piece = vocab
            .iter()
            .map(|p| {
                let letters = p.trim_start_matches('▁');
                (letters != "ơi" && letters.chars().any(char::is_alphanumeric))
                    .then_some(p.starts_with('▁'))
            })
            .collect();
        Self {
            phrases,
            command_piece,
            vocab_len: vocab.len(),
        }
    }

    /// `logprobs` là `[t_frames, vocab_size]`, blank ở cột cuối.
    pub fn detect(&self, logprobs: &[f32], t_frames: usize, vocab_size: usize) -> Option<WakeHit> {
        if vocab_size != self.vocab_len + 1 {
            return None;
        }
        // Khung có NaN thì cho điểm "không thể", để không lọt qua phép so sánh.
        let rows: Vec<(&[f32], f32)> = logprobs
            .chunks_exact(vocab_size)
            .take(t_frames)
            .map(|row| (row, row.iter().copied().fold(f32::NEG_INFINITY, f32::max)))
            .collect();
        let at = |t: usize, state: usize| {
            let (row, best) = rows[t];
            let s = row[state] - best;
            if s.is_finite() { s } else { f32::NEG_INFINITY }
        };
        let blank = vocab_size - 1;
        let start = quiet_starts(rows.iter().map(|(row, best)| row[blank] >= *best));
        let hits: Vec<WakeHit> = self
            .phrases
            .iter()
            .map(|p| {
                let (score, end) = phrase_score(&p.words, start.clone(), blank, &at);
                WakeHit {
                    phrase: p.name,
                    score,
                    margin: score - p.threshold,
                    end,
                }
            })
            .collect();
        let clearest = hits.iter().max_by(|a, b| a.margin.total_cmp(&b.margin))?;
        let found = hits
            .iter()
            .filter(|hit| hit.margin >= 0.0)
            .max_by(|a, b| a.score.total_cmp(&b.score))
            .map(|hit| WakeHit {
                margin: clearest.margin,
                ..*hit
            });
        if found.is_none() && clearest.margin >= -NEAR_MISS {
            tracing::info!(
                score = clearest.score,
                phrase = clearest.phrase,
                "Suýt nghe ra tên gọi"
            );
        }
        found
    }

    /// Khung có âm đầu tiên của câu lệnh nói liền sau tên gọi ("Hây lai ra, mở nhạc đi"). Phải có từ
    /// hai từ trở lên: gọi xong rồi im hay bị chép thêm một mẩu, và mẩu đó không phải câu lệnh.
    pub fn command_after(&self, logprobs: &[f32], vocab_size: usize, end: usize) -> Option<usize> {
        let mut words = 0;
        let mut first = None;
        let mut previous = None;
        for (t, row) in logprobs.chunks_exact(vocab_size).enumerate().skip(end) {
            let best = (0..vocab_size).max_by(|&a, &b| row[a].total_cmp(&row[b]));
            let piece = best.and_then(|b| *self.command_piece.get(b)?);
            if best != previous
                && let Some(starts_word) = piece
            {
                words += usize::from(starts_word);
                first = first.or(Some(t));
            }
            previous = best;
        }
        first.filter(|_| words >= 2)
    }
}

/// Điểm vào ở từng khung: 0 nếu ngay trước đó là khoảng lặng, không thì "không thể".
fn quiet_starts(is_blank: impl Iterator<Item = bool>) -> Vec<f32> {
    let mut quiet = QUIET_FRAMES;
    let mut start = vec![0.0f32];
    for blank in is_blank {
        quiet = if blank { quiet + 1 } else { 0 };
        start.push(if quiet >= QUIET_FRAMES {
            0.0
        } else {
            f32::NEG_INFINITY
        });
    }
    start
}

/// Viterbi: cụm kết thúc ở khung bất kỳ. `enter[t]` là điểm tốt nhất để từ kế tiếp bắt đầu ở khung
/// `t`; phần tử cuối là sau khung cuối. Hai từ liền nhau không được chung mảnh ở chỗ nối (có test).
/// Trả điểm và khung ngay sau cụm.
fn phrase_score(
    words: &[Vec<Vec<usize>>],
    mut enter: Vec<f32>,
    blank: usize,
    at: &impl Fn(usize, usize) -> f32,
) -> (f32, usize) {
    let t_frames = enter.len() - 1;
    for (i, word) in words.iter().enumerate() {
        let mut leave = vec![f32::NEG_INFINITY; t_frames + 1];
        for states in word {
            let mut dp = vec![f32::NEG_INFINITY; states.len()];
            for t in 0..t_frames {
                for k in (0..states.len()).rev() {
                    let mut best = dp[k].max(if k == 0 { enter[t] } else { dp[k - 1] });
                    // Hai mảnh khác nhau thì được bỏ qua blank ở giữa.
                    if k >= 2 && states[k] != blank && states[k] != states[k - 2] {
                        best = best.max(dp[k - 2]);
                    }
                    dp[k] = best + at(t, states[k]);
                }
                leave[t + 1] = leave[t + 1].max(dp[states.len() - 1]);
            }
        }
        // Sau từ cuối thì thôi, để biết cụm dứt ở đâu.
        if i + 1 < words.len() {
            for t in 0..t_frames {
                leave[t + 1] = leave[t + 1].max(leave[t] + at(t, blank));
            }
        }
        enter = leave;
    }
    let score = enter.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    // Âm cuối kéo dài nhiều khung thì các khung đó cùng điểm: lấy khung sau cùng.
    let end = enter.iter().rposition(|s| *s >= score - 1e-3).unwrap_or(0);
    (score, end)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VOCAB: &[&str] = &[
        "▁h", "ây", "▁l", "ai", "▁lại", "▁ra", "▁ơi", "▁x", "▁ch", "ào", "▁y", "▁.", "▁già", "e",
        "li", "r",
    ];

    fn spotter() -> WakeSpotter {
        WakeSpotter::new(&VOCAB.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    /// Mỗi khung một mảnh chắc chắn; `None` là blank.
    fn frames(pieces: &[&str]) -> Vec<f32> {
        let v = VOCAB.len() + 1;
        let mut out = vec![-20.0f32; pieces.len() * v];
        for (t, p) in pieces.iter().enumerate() {
            let id = VOCAB.iter().position(|x| x == p).unwrap_or(v - 1);
            out[t * v + id] = 0.0;
        }
        out
    }

    fn detect(pieces: &[&str]) -> Option<WakeHit> {
        spotter().detect(&frames(pieces), pieces.len(), VOCAB.len() + 1)
    }

    #[test]
    fn nghe_ra_ten_goi_o_dau_giua_va_cuoi_cum() {
        for f in [
            &["▁h", "ây", "▁l", "ai", "▁ra"][..],
            &[
                "_", "▁h", "▁h", "_", "ây", "_", "▁lại", "▁lại", "_", "▁ra", "_",
            ],
            &[
                "▁x", "_", "_", "_", "_", "▁h", "ây", "▁l", "ai", "▁ra", "▁x",
            ],
        ] {
            let hit = detect(f).unwrap_or_else(|| panic!("phải nghe ra: {f:?}"));
            assert_eq!((hit.phrase, hit.score), ("hây lai ra", 0.0));
        }
        assert_eq!(detect(&["▁lại", "▁ra", "▁ơi"]).unwrap().phrase, "lai ra ơi");
        let chao = detect(&["▁ch", "ào", "▁l", "ai", "▁ra"]).unwrap();
        assert_eq!(chao.phrase, "chào lai ra");
    }

    #[test]
    fn cau_lenh_noi_lien_sau_ten_goi() {
        let after = |f: &[&str]| {
            let hit = detect(f).expect("phải nghe ra tên gọi");
            spotter().command_after(&frames(f), VOCAB.len() + 1, hit.end)
        };
        let goi = ["▁h", "ây", "▁l", "ai", "▁ra", "▁ra"];
        let with = |rest: &[&'static str]| [&goi[..], rest].concat();
        assert_eq!(after(&with(&["_", "▁x", "▁x", "▁y"])), Some(7));
        assert_eq!(after(&with(&["▁ơi", "_", "▁x", "▁y"])), Some(8));
        assert_eq!(after(&with(&["▁x", "_", "▁x"])), Some(6));
        // "mở" nghe mất đầu còn "ợ": vẫn phải giữ từ chỗ đó.
        assert_eq!(after(&with(&["ây", "▁x", "▁y"])), Some(6));
        // Gọi rồi im, gọi "ơi", hoặc chỉ một mẩu thừa thì không phải câu lệnh.
        for rest in [
            &[][..],
            &["_", "▁."],
            &["▁ơi", "▁."],
            &["_", "▁x", "▁x", "▁."],
        ] {
            assert_eq!(after(&with(rest)), None, "{rest:?}");
        }
    }

    /// "Lai ra ơi" nghe mập mờ thì bỏ, còn "hây lai ra" cùng mức đó vẫn nhận.
    #[test]
    fn lai_ra_oi_phai_nghe_ro_hon_hay_lai_ra() {
        let blurred = |pieces: &[&str], loss: f32| {
            let mut f = frames(pieces);
            let v = VOCAB.len() + 1;
            let last = pieces.len() - 1;
            let id = VOCAB.iter().position(|x| x == &pieces[last]).unwrap();
            f[last * v + id] = -loss;
            f[last * v + v - 1] = 0.0;
            spotter().detect(&f, pieces.len(), v)
        };
        let phrase = |hit: Option<WakeHit>| hit.map(|hit| hit.phrase);
        let near = blurred(&["▁lại", "▁ra", "▁ơi"], 5.0);
        assert_eq!(phrase(near), Some("lai ra ơi"));
        assert!((near.unwrap().margin - 0.5).abs() < 0.01, "{near:?}");
        assert_eq!(phrase(blurred(&["▁lại", "▁ra", "▁ơi"], 7.0)), None);
        assert_eq!(
            phrase(blurred(&["▁h", "ây", "▁l", "ai", "▁ra"], 7.0)),
            Some("hây lai ra")
        );
    }

    /// "Lại ra ngoài mua cà phê" là câu nói thường (C16), không được coi là gọi tên.
    #[test]
    fn lai_ra_tran_khong_phai_ten_goi() {
        assert_eq!(detect(&["▁lại", "▁ra", "▁x"]), None);
        assert_eq!(detect(&["▁h", "ây", "▁x", "▁x", "▁ra"]), None);
        assert_eq!(detect(&["_"; 6]), None);
        assert_eq!(detect(&[]), None);
    }

    /// "Hey Laira" đọc gần tiếng Anh: âm cuối thành "già", "rà"... Đi với "lại" thì là câu nói thường.
    #[test]
    fn doc_gan_tieng_anh_van_la_ten_goi() {
        assert_eq!(
            detect(&["▁h", "ây", "▁l", "ai", "▁già"]).unwrap().phrase,
            "hây lai rà"
        );
        assert_eq!(detect(&["▁h", "ây", "▁lại", "▁già"]), None);
        assert_eq!(detect(&["▁h", "e", "li", "r"]).unwrap().phrase, "hê li ra");
        assert_eq!(detect(&["▁h", "e", "li", "▁x"]), None);
    }

    /// "Anh ấy hây lai ra": cụm nằm liền giữa câu thì không phải gọi tên.
    #[test]
    fn cum_nam_giua_cau_khong_phai_goi_ten() {
        assert_eq!(detect(&["▁x", "▁h", "ây", "▁l", "ai", "▁ra"]), None);
        assert_eq!(
            detect(&["▁x", "_", "_", "_", "▁h", "ây", "▁l", "ai", "▁ra"]),
            None
        );
    }

    /// Hai mảnh giống nhau liền nhau phải có blank ở giữa, mà `phrase_score` không bắt điều đó ở chỗ
    /// nối hai từ. Cụm mới vi phạm thì điểm bị cao hơn đúng.
    #[test]
    fn hai_tu_lien_nhau_khong_chung_manh_o_cho_noi() {
        for (name, words, _) in PHRASES {
            for pair in words.windows(2) {
                for (a, b) in pair[0]
                    .iter()
                    .flat_map(|a| pair[1].iter().map(move |b| (a, b)))
                {
                    assert_ne!(a.split(' ').next_back(), b.split(' ').next(), "{name}");
                }
            }
        }
    }

    #[test]
    fn du_lieu_hong_khong_lam_nghe_nham() {
        let s = spotter();
        let v = VOCAB.len() + 1;
        assert_eq!(s.detect(&vec![f32::NAN; 6 * v], 6, v), None);
        // Model khác từ điển: im lặng, không đọc lệch cột.
        assert_eq!(s.detect(&vec![0.0; 6 * (v + 3)], 6, v + 3), None);
        assert!(WakeSpotter::new(&["▁h".to_string()]).phrases.is_empty());
    }
}
