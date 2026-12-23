use crate::integrations::dia_danh;

/// Ý định mà node `router` suy ra từ câu của người dùng.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    /// Hỏi về nội dung màn hình → nhánh vision.
    Vision,
    /// Hỏi thời tiết / nhiệt độ / trời mưa → nhánh mcp_tool_exec get_weather.
    Weather { location: Option<String> },
    /// Điều khiển thiết bị → nhánh tool_exec.
    SmartHome {
        device: &'static str,
        action: &'static str,
    },
    /// Điều khiển chính máy này: âm lượng / phát nhạc (U19) → `mcp_tool_exec`.
    ///
    /// Vì sao đi đường nhanh thay vì để LLM chọn: đo trên Qwen3-VL-2B
    /// (26/07/2026) cho thấy model trượt đúng những câu **đa nghĩa** —
    /// *"bật nhạc lên"* rơi sang chỉnh âm lượng, *"chuyển bài khác"* chọn đúng
    /// tool nhưng sai hướng. Đó là trần của model 2B, không sửa được bằng cách
    /// viết lại prompt. Bảng từ khoá thì không đa nghĩa, không tốn token nào,
    /// và cho cùng một kết quả mọi lần.
    OsControl {
        /// `control_volume` hoặc `control_media`.
        tool: &'static str,
        action: &'static str,
    },
    /// Nhắn tin cho người trong danh bạ → nhánh `message_draft`.
    ///
    /// Mang `String` chứ không `&'static str` như hai nhánh trên: tên người và
    /// nội dung tin lấy ra từ chính câu nói, không thể là hằng.
    ///
    /// `body` được phép RỖNG — "nhắn cho Hiến đi" là câu hợp lệ, chỉ là chưa nói
    /// nội dung. Nhánh thi hành sẽ hỏi lại thay vì gửi một tin trống.
    SendMessage {
        recipient: String,
        body: String,
        platform: Option<String>,
    },
    /// Còn lại → trả lời bằng LLM.
    Chat,
}

/// Tách "nhắn cho X bảo Y" thành `(X, Y)`.
///
/// ## Vì sao không để LLM làm
///
/// Cùng lý do với `OsControl`: model 2B trượt đúng những câu đa nghĩa, và ở đây
/// cái giá của việc trượt cao hơn nhiều — không phải bật nhầm đèn mà là gửi
/// nhầm chữ cho người khác. Bảng từ khoá không đa nghĩa, không tốn token, và ra
/// cùng kết quả mọi lần. Phần *diễn đạt lại cho tự nhiên* mới là việc của LLM,
/// và nó nằm sau bước xác nhận.
///
/// ## Quy tắc
///
/// 1. **Cò:** (`nhắn`|`gửi`) [`tin`] [`nhắn`] `cho`. So khớp trên dạng đã bỏ dấu
///    nên "nhan cho" từ STT vẫn ăn.
/// 2. **Mốc nội dung:** từ đầu tiên trong {`bảo`, `rằng`, `là`, `nói`, `hỏi`} hoặc dấu
///    hai chấm. Trước mốc là tên, sau mốc là nội dung.
/// 3. **Bỏ đại từ mở đầu nội dung:** "bảo **nó** ngủ đi" → "ngủ đi".
///
/// Không có mốc thì toàn bộ phần sau cò là tên, nội dung rỗng.
pub(super) fn tach_nhan_tin(text: &str) -> Option<(String, String, Option<String>)> {
    let goc: Vec<&str> = text.split_whitespace().collect();
    if goc.is_empty() {
        return None;
    }
    // Dạng bỏ dấu của từng token, giữ nguyên chỉ số để cắt lại trên bản gốc.
    let gap: Vec<String> = goc
        .iter()
        .map(|t| crate::wake::normalize_for_match(t))
        .collect();

    // ── 1. Tìm cò ────────────────────────────────────────────────────────────
    let mut sau_co = None;
    for i in 0..gap.len() {
        if gap[i] != "nhan" && gap[i] != "gui" {
            continue;
        }
        let mut j = i + 1;
        // Nuốt "tin", "nhắn" ở giữa: "gửi tin nhắn cho", "nhắn tin cho".
        while j < gap.len() && (gap[j] == "tin" || gap[j] == "nhan") {
            j += 1;
        }
        if j < gap.len() && gap[j] == "cho" {
            sau_co = Some(j + 1);
            break;
        }
    }
    let bat_dau = sau_co?;
    if bat_dau >= goc.len() {
        return None; // "nhắn cho" rồi hết câu — không có người nhận
    }

    // ── 2. Tìm mốc nội dung ──────────────────────────────────────────────────
    //
    // Mốc so khớp theo dấu HAY không tuỳ câu, và đây không phải cầu kỳ vô cớ —
    // nó là bản vá cho một lỗi đo được: "nhắn cho Người **Lạ** Hoắc bảo alo".
    // Bỏ dấu thì `lạ` và `là` cùng ra `la`, nên tên bị cắt còn "Người" và nội
    // dung thành "Hoắc bảo alo". Cùng bẫy đó rình mọi tên có `La/Lá/Lã`, và
    // `Bảo` là tên người rất phổ biến.
    //
    // Quy tắc: câu CÓ dấu thì đòi mốc đúng dấu (`là`, `bảo`, `rằng`, `nói`);
    // câu KHÔNG dấu nào — tức STT trả về trần — mới chấp nhận mốc không dấu.
    // Người gõ có dấu thì gõ có dấu cả câu; người đọc cho STT thì mất dấu cả
    // câu. Trường hợp lẫn lộn hiếm, và nếu trượt thì thẻ xác nhận đỡ.
    const MOC_CO_DAU: [&str; 5] = ["bảo", "rằng", "là", "nói", "hỏi"];
    const MOC_KHONG_DAU: [&str; 5] = ["bao", "rang", "la", "noi", "hoi"];
    let cau_co_dau = goc.iter().any(|t| {
        t.chars().any(|c| {
            crate::wake::normalize_for_match(&c.to_string()) != c.to_lowercase().to_string()
        })
    });

    let mut moc = None;
    for k in bat_dau..goc.len() {
        // Dấu hai chấm dính cuối token: "Hiến: ngủ đi".
        if goc[k].ends_with(':') {
            moc = Some((k, true));
            break;
        }
        // Token đầu ngay sau "cho" LUÔN thuộc về tên: người nhận không thể
        // rỗng. Không có dòng này thì "nhắn cho **Bảo** rằng mai đi học" ra tên
        // rỗng rồi trả None — tức mất trắng câu, tệ hơn cả tách sai.
        if k == bat_dau {
            continue;
        }
        let la_moc = if cau_co_dau {
            let thuong = goc[k].to_lowercase();
            MOC_CO_DAU.contains(&thuong.trim_matches(|c: char| !c.is_alphanumeric()))
        } else {
            MOC_KHONG_DAU.contains(&gap[k].as_str())
        };
        if la_moc {
            moc = Some((k, false));
            break;
        }
    }

    let (het_ten, dau_noi_dung) = match moc {
        Some((k, dinh_hai_cham)) => {
            if dinh_hai_cham {
                (k + 1, k + 1) // token có dấu ':' vẫn thuộc về tên
            } else {
                (k, k + 1)
            }
        }
        None => (goc.len(), goc.len()),
    };

    // Nền tảng là hậu tố tùy chọn của tên: "Minh Hiền bằng Messenger".
    // Chỉ cắt khi cả cụm nằm sát mốc nội dung để không nuốt các tên có từ
    // "bằng"/"qua" ở giữa.
    let mut het_nguoi_nhan = het_ten;
    let mut platform = None;
    if het_ten >= bat_dau + 3 {
        for k in (bat_dau + 1)..(het_ten - 1) {
            let la_tu_noi = matches!(gap[k].as_str(), "bang" | "qua" | "tren");
            if !la_tu_noi || k + 2 != het_ten {
                continue;
            }
            platform = match gap[k + 1].as_str() {
                "messenger" | "messager" | "facebook" => Some("messenger".to_string()),
                "telegram" => Some("telegram".to_string()),
                _ => None,
            };
            if platform.is_some() {
                het_nguoi_nhan = k;
            }
            break;
        }
    }

    let ten = goc[bat_dau..het_nguoi_nhan]
        .join(" ")
        .trim_end_matches(':')
        .trim()
        .to_string();
    if ten.is_empty() {
        return None;
    }

    // ── 3. Bỏ đại từ mở đầu nội dung ─────────────────────────────────────────
    let mut i = dau_noi_dung;
    if i < gap.len() {
        if gap[i] == "no" {
            i += 1;
        } else if matches!(
            gap[i].as_str(),
            "anh" | "chi" | "em" | "cau" | "ban" | "ong" | "ba"
        ) && i + 1 < gap.len()
            && matches!(gap[i + 1].as_str(), "ay" | "ta")
        {
            i += 2;
        }
    }
    let noi_dung = goc.get(i..).unwrap_or(&[]).join(" ").trim().to_string();

    Some((ten, noi_dung, platform))
}

/// Tách câu thành các "từ" theo ranh giới ký tự chữ-số Unicode.
///
/// Dùng `is_alphanumeric` chứ không phải `is_ascii_alphanumeric` để giữ nguyên
/// chữ tiếng Việt có dấu — `đèn`, `bật`, `tắt` phải là một token trọn vẹn.
pub(super) fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

/// Câu có chứa cụm từ (dãy token liên tiếp) này không?
pub(super) fn has_phrase(tokens: &[String], phrase: &[&str]) -> bool {
    if phrase.is_empty() || tokens.len() < phrase.len() {
        return false;
    }
    tokens
        .windows(phrase.len())
        .any(|w| w.iter().zip(phrase).all(|(a, b)| a == b))
}

/// Câu có chứa **nguyên** từ này không (không phải chuỗi con).
pub(super) fn has_word(tokens: &[String], word: &str) -> bool {
    tokens.iter().any(|t| t == word)
}

/// STT hay làm rơi hoặc nghe nhầm phụ âm đầu của "thời" khi câu mở đầu bằng "thời tiết".
/// Không nhận "hỏi": "hỏi tiết 3 học gì" là chuyện khác.
const THOI_NGHE_NHAM: [&str; 5] = ["hời", "ời", "thơi", "thới", "trời"];

/// "Trời tiết lộ…", "trời tiết kiệm…" là từ ghép khác.
const TU_GHEP_SAU_TIET: [&str; 6] = ["lộ", "kiệm", "chế", "học", "mục", "canh"];

/// Từ được phép đứng cạnh "bao nhiêu độ" / "mấy độ" trong câu hỏi về trời.
#[rustfmt::skip]
const TU_DEM_HOI_DO: [&str; 41] = [
    "hôm", "nay", "hiện", "tại", "bây", "giờ", "lúc", "này", "ngoài", "trong", "trời", "đang", "là",
    "thì", "ở", "nhiệt", "độ", "bao", "nhiêu", "mấy", "khoảng", "cho", "tôi", "mình", "biết", "xem",
    "hỏi", "vậy", "thế", "nhỉ", "nhé", "ạ", "c", "lyra",
    "ơi", "bạn", "à", "hả", "ngay", "rồi",
    // "Ở" bị nghe thành "tổ".
    "tổ",
];

/// Câu hỏi nhiệt độ ngoài trời: `Some(địa điểm)` khi MỌI từ ngoài câu hỏi đều là từ đệm hoặc tên
/// riêng. Nhiều thứ khác cũng tính bằng độ (lò nướng, rượu, độ chai pin, sốt), nên có một từ lạ là
/// bỏ qua: nhận nhầm thì người dùng nhận thẻ thời tiết cho câu hỏi khác.
fn hoi_do_ngoai_troi(text: &str) -> Option<Option<String>> {
    let tu: Vec<(&str, String)> = text
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()))
        .filter(|t| !t.is_empty())
        .map(|t| (t, t.to_lowercase()))
        .collect();
    let co = |cum: &[&str]| {
        tu.windows(cum.len())
            .any(|w| w.iter().map(|(_, t)| t.as_str()).eq(cum.iter().copied()))
    };
    if !(co(&["bao", "nhiêu", "độ"]) || co(&["mấy", "độ"])) {
        return None;
    }
    // "Nóng", "lạnh" chỉ là từ đệm khi câu có địa danh, "trời" hoặc "ngoài": "hôm nay nóng mấy độ"
    // có thể là hỏi cơn sốt.
    let ta_nhiet = |i: usize| matches!(tu[i].1.as_str(), "nóng" | "lạnh");
    let ten: Vec<usize> = (0..tu.len())
        .filter(|&i| !TU_DEM_HOI_DO.contains(&tu[i].1.as_str()) && !ta_nhiet(i))
        .collect();
    let (Some(&dau), Some(&cuoi)) = (ten.first(), ten.last()) else {
        let ngoai_troi = co(&["trời"]) || co(&["ngoài"]);
        let bay_gio = co(&["hôm", "nay"]) || co(&["hiện", "tại"]) || co(&["bây", "giờ"]);
        return (ngoai_troi || (bay_gio && !(0..tu.len()).any(ta_nhiet))).then_some(None);
    };
    if cuoi - dau + 1 != ten.len() {
        return None;
    }
    let cum: Vec<&str> = tu[dau..=cuoi].iter().map(|(t, _)| *t).collect();
    let cum = cum.join(" ");
    // Đứng đầu câu thì chữ hoa không phân biệt được với từ thường, nên một tiếng là chưa đủ.
    let viet_hoa = (ten.len() > 1 || dau > 0)
        && ten
            .iter()
            .all(|&i| tu[i].0.chars().next().is_some_and(char::is_uppercase));
    (viet_hoa || dia_danh::tra(&cum).is_some()).then_some(Some(cum))
}

/// Tách ý định và địa điểm thời tiết nếu có.
///
/// Bỏ sót một câu hỏi thời tiết không chỉ là thiếu tính năng: câu rơi xuống LLM và model tự bịa
/// nhiệt độ (đo trên E4B ngày 23/12/2026: 7/8 lượt với "Hời tiết Hà Nội hôm nay thế nào").
pub(super) fn tach_thoi_tiet(text: &str, tokens: &[String]) -> Option<Option<String>> {
    if let Some(dia_diem) = hoi_do_ngoai_troi(text) {
        return Some(dia_diem);
    }
    let nghe_nham = tokens.windows(2).enumerate().any(|(i, w)| {
        w[1] == "tiết"
            && THOI_NGHE_NHAM.contains(&w[0].as_str())
            && !tokens
                .get(i + 2)
                .is_some_and(|sau| TU_GHEP_SAU_TIET.contains(&sau.as_str()))
    });
    let la_thoi_tiet = nghe_nham
        || has_phrase(tokens, &["thời", "tiết"])
        || has_phrase(tokens, &["dự", "báo", "thời", "tiết"])
        || has_phrase(tokens, &["nhiệt", "độ"])
        || has_phrase(tokens, &["mưa", "không"])
        || has_phrase(tokens, &["có", "mưa"])
        || (has_word(tokens, "mưa")
            && (has_word(tokens, "hôm") || has_word(tokens, "mai") || has_word(tokens, "trời")))
        || has_word(tokens, "weather");

    if !la_thoi_tiet {
        return None;
    }

    let theo_gioi_tu = dia_diem_theo_gioi_tu(text, nghe_nham);
    let Some(trong_bang) = dia_danh_trong_cau(text) else {
        return Some(theo_gioi_tu);
    };
    // "Mai Châu, Hoà Bình": hỏi Mai Châu, tên trong bảng chỉ là tỉnh đứng sau.
    let noi_nho_hon = theo_gioi_tu.filter(|t| {
        t.split_once(',').is_some_and(|(dau, _)| {
            dia_danh::tim_trong_cau(dau).is_empty()
                && dia_danh::tach_tu(t)
                    .iter()
                    .all(|(_, tu)| tu.starts_with(char::is_uppercase))
        })
    });
    Some(Some(noi_nho_hon.unwrap_or(trong_bang)))
}

/// Địa danh người dùng hỏi: tên đầu tiên sau chữ "tiết"; không có thì tên cuối câu, vì "từ Hà Nội
/// vào Đà Nẵng, trời có mưa không" là hỏi nơi đến.
fn dia_danh_trong_cau(text: &str) -> Option<String> {
    let thay = dia_danh::tim_trong_cau(text);
    let sau_tiet = dia_danh::tach_tu(text)
        .iter()
        .find(|(_, t)| t.to_lowercase() == "tiết")
        .and_then(|(vi_tri, _)| thay.iter().find(|r| r.start > *vi_tri));
    sau_tiet
        .or(thay.last())
        .map(|r| text[r.clone()].to_string())
}

/// Địa điểm đứng sau "ở", "tại", "khu vực" hoặc ngay sau "thời tiết", cho nơi không có trong bảng.
fn dia_diem_theo_gioi_tu(text: &str, nghe_nham: bool) -> Option<String> {
    let goc: Vec<&str> = text.split_whitespace().collect();
    let gap: Vec<String> = goc
        .iter()
        .map(|t| crate::wake::normalize_for_match(t))
        .collect();

    // 1. Tìm sau "ở", "tại", "khu vực"
    for i in 0..gap.len() {
        if gap[i] == "o"
            || gap[i] == "tai"
            || (gap[i] == "khu" && i + 1 < gap.len() && gap[i + 1] == "vuc")
        {
            let start = if gap[i] == "khu" { i + 2 } else { i + 1 };
            if start < goc.len() {
                let mut end = goc.len();
                while end > start {
                    let last_norm = &gap[end - 1];
                    if matches!(
                        last_norm.as_str(),
                        "hom" | "nay" | "the" | "nao" | "nhi" | "khong" | "nhe" | "a"
                    ) {
                        end -= 1;
                    } else {
                        break;
                    }
                }
                if end > start {
                    let loc = goc[start..end]
                        .join(" ")
                        .trim_matches(|c: char| !c.is_alphanumeric())
                        .to_string();
                    if !loc.is_empty() {
                        return Some(loc);
                    }
                }
            }
        }
    }

    // 2. Tìm ngay sau cụm "thời tiết" nếu từ kế tiếp không phải từ chỉ thời gian / câu hỏi
    for i in 0..gap.len().saturating_sub(1) {
        if gap[i + 1] == "tiet" && (gap[i] == "thoi" || nghe_nham) {
            let start = i + 2;
            if start < goc.len() {
                let mut end = goc.len();
                while end > start {
                    let last_norm = &gap[end - 1];
                    if matches!(
                        last_norm.as_str(),
                        "hom"
                            | "nay"
                            | "the"
                            | "nao"
                            | "nhi"
                            | "khong"
                            | "nhe"
                            | "a"
                            | "mai"
                            | "sao"
                            | "chua"
                    ) {
                        end -= 1;
                    } else {
                        break;
                    }
                }
                if end > start {
                    let first_norm = &gap[start];
                    if !matches!(
                        first_norm.as_str(),
                        "hom" | "nay" | "mai" | "the" | "ra" | "gio" | "bay" | "sao"
                    ) {
                        let loc = goc[start..end]
                            .join(" ")
                            .trim_matches(|c: char| !c.is_alphanumeric())
                            .to_string();
                        if !loc.is_empty() {
                            return Some(loc);
                        }
                    }
                }
            }
        }
    }

    None
}

/// Suy ý định từ câu của người dùng.
///
/// # Vì sao không dùng `contains()`
///
/// Bản trước khớp chuỗi con nên sai cả hai chiều:
/// - **Dương tính giả:** `contains("ac")` khớp "b**ac**k", "pl**ac**e";
///   `contains("on")` khớp "m**on**ey", "c**on**versation";
///   `contains("off")` khớp "c**off**ee", "**off**ice".
///   "back on track" từng bị hiểu thành lệnh bật điều hoà.
/// - **Âm tính giả:** không có một từ khoá tiếng Việt nào, nên "bật đèn giúp
///   mình" không khớp gì cả — đúng thứ người dùng Việt sẽ nói đầu tiên.
///
/// Giờ khớp theo **token trọn vẹn** và có cả từ khoá tiếng Việt. Đây vẫn là
/// định tuyến theo từ khoá, chưa phải tool-calling có schema do LLM sinh —
/// bước đó nằm ở lộ trình.
pub fn route_intent(text: &str) -> Intent {
    let tokens = tokenize(text);

    // Nhắn tin đứng TRƯỚC tất cả, kể cả vision. Vì nội dung tin nhắn là câu của
    // NGƯỜI KHÁC, và nó có thể chứa bất kỳ từ khoá nào của các nhánh dưới:
    // "nhắn cho Nam bật nhạc lên" mà rơi vào OsControl thì LIVA bật nhạc của
    // chính máy này thay vì nhắn — sai thầm lặng, người dùng tưởng đã nhắn.
    // Đặt đầu tiên là cách duy nhất để phần thân tin nhắn không bị nhánh khác
    // cướp. Đổi lại, cái giá phải trả là câu "chụp màn hình gửi cho Nam" sẽ
    // thành nhắn tin — chấp nhận được, vì bản nháp hiện ra để người dùng huỷ.
    if let Some((recipient, body, platform)) = tach_nhan_tin(text) {
        return Intent::SendMessage {
            recipient,
            body,
            platform,
        };
    }

    // Vision ưu tiên cao nhất: hỏi về màn hình thì không thể là lệnh thiết bị.
    if has_phrase(&tokens, &["màn", "hình"])
        || has_word(&tokens, "screen")
        || has_word(&tokens, "screenshot")
        || has_phrase(&tokens, &["trên", "màn"])
    {
        return Intent::Vision;
    }

    // ── Thời tiết / Nhiệt độ / Mưa ──────────────────────────────────────────
    if let Some(location) = tach_thoi_tiet(text, &tokens) {
        return Intent::Weather { location };
    }

    // ── Điều khiển máy: âm lượng / phát nhạc (U19) ─────────────────────────
    //
    // CỐ TÌNH chỉ nhận từ vựng TIẾNG VIỆT. Đường nhanh này tồn tại đúng vì
    // tiếng Việt là chỗ model 2B yếu nhất; tiếng Anh nó xử lý tốt nên nhường
    // cho LLM. Thêm danh từ tiếng Anh vào đây là tự rước lại bẫy
    // `"let's get back on track"` — `track` + `back` sẽ thành "quay lại bài
    // trước", đúng loại dương tính giả mà `khong_con_duong_tinh_gia` canh.
    //
    // Đặt TRƯỚC nhánh smart-home nhưng đòi một danh từ âm thanh/nhạc, nên nó
    // không thể cướp `"bật đèn"` / `"tắt quạt"`.
    let danh_tu_am_thanh = has_word(&tokens, "tiếng")
        || has_phrase(&tokens, &["âm", "lượng"])
        || has_word(&tokens, "loa");
    let danh_tu_nhac =
        has_word(&tokens, "nhạc") || has_word(&tokens, "bài") || has_word(&tokens, "hát");

    if danh_tu_am_thanh || danh_tu_nhac {
        // ĐỘ TO thắng ĐANG-PHÁT-GÌ: `"nhỏ nhạc lại"` có cả "nhạc" lẫn "nhỏ",
        // và ý người nói là âm lượng. Cùng ranh giới đã ghi trong mô tả tool.
        let am_luong =
            if has_word(&tokens, "to") || has_word(&tokens, "lớn") || has_word(&tokens, "tăng") {
                Some("up")
            } else if has_word(&tokens, "nhỏ")
                || has_word(&tokens, "bé")
                || has_word(&tokens, "giảm")
                || has_word(&tokens, "khẽ")
            {
                Some("down")
            } else if has_word(&tokens, "tắt") && danh_tu_am_thanh {
                // "tắt tiếng" = mute. "tắt nhạc" thì KHÁC — đó là dừng phát, nên
                // nhánh này đòi đúng danh từ âm thanh.
                Some("mute")
            } else {
                None
            };
        if let Some(action) = am_luong {
            return Intent::OsControl {
                tool: "control_volume",
                action,
            };
        }

        if danh_tu_nhac {
            let media = if has_word(&tokens, "trước")
                || has_phrase(&tokens, &["quay", "lại"])
                || has_word(&tokens, "lùi")
            {
                Some("previous")
            } else if has_word(&tokens, "khác")
                || has_word(&tokens, "kế")
                || has_word(&tokens, "chuyển")
                || has_phrase(&tokens, &["tiếp", "theo"])
            {
                Some("next")
            } else if has_word(&tokens, "dừng")
                || has_word(&tokens, "phát")
                || has_word(&tokens, "bật")
                || has_word(&tokens, "mở")
                || has_word(&tokens, "tắt")
            {
                Some("play_pause")
            } else {
                None
            };
            if let Some(action) = media {
                return Intent::OsControl {
                    tool: "control_media",
                    action,
                };
            }
        }
    }

    let device =
        if has_word(&tokens, "light") || has_word(&tokens, "lamp") || has_word(&tokens, "đèn") {
            Some("light")
        } else if has_word(&tokens, "ac")
            || has_phrase(&tokens, &["điều", "hoà"])
            || has_phrase(&tokens, &["điều", "hòa"])
            || has_phrase(&tokens, &["máy", "lạnh"])
        {
            Some("ac")
        } else if has_word(&tokens, "fan") || has_word(&tokens, "quạt") {
            Some("fan")
        } else {
            None
        };

    let action = if has_word(&tokens, "on") || has_word(&tokens, "bật") || has_word(&tokens, "mở")
    {
        Some("on")
    } else if has_word(&tokens, "off") || has_word(&tokens, "tắt") || has_word(&tokens, "đóng")
    {
        Some("off")
    } else {
        None
    };

    match (device, action) {
        (Some(device), Some(action)) => Intent::SmartHome { device, action },
        _ => Intent::Chat,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_weather_intent_routing() {
        assert_eq!(
            route_intent("check thời tiết nay"),
            Intent::Weather { location: None }
        );
        assert_eq!(
            route_intent("thời tiết hôm nay thế nào"),
            Intent::Weather { location: None }
        );
        assert_eq!(
            route_intent("ngoài trời có mưa không"),
            Intent::Weather { location: None }
        );
        assert_eq!(
            route_intent("nhiệt độ bây giờ bao nhiêu"),
            Intent::Weather { location: None }
        );
        assert_eq!(
            route_intent("thời tiết ở Đà Nẵng hôm nay"),
            Intent::Weather {
                location: Some("Đà Nẵng".to_string())
            }
        );
        assert_eq!(
            route_intent("dự báo thời tiết tại Hà Nội"),
            Intent::Weather {
                location: Some("Hà Nội".to_string())
            }
        );
    }

    #[test]
    fn thoi_tiet_nghe_nham_va_hoi_so_do_khong_roi_xuong_llm() {
        for (cau, dia_diem) in [
            ("Hời tiết Hà Nội hôm nay thế nào?", Some("Hà Nội")),
            ("Ời tiết hôm nay ra sao?", None),
            ("Trời tiết Đà Nẵng thế nào", Some("Đà Nẵng")),
            ("Hôm nay Hà Nội bao nhiêu độ?", Some("Hà Nội")),
            ("Cho tôi biết Đồ Sơn hôm nay mấy độ", Some("Đồ Sơn")),
            ("Trời ở Huế hôm nay bao nhiêu độ", Some("Huế")),
            ("Hôm nay bao nhiêu độ ở Đà Nẵng", Some("Đà Nẵng")),
            ("Ngoài trời đang mấy độ?", None),
            ("Huế hôm nay mấy độ", Some("Huế")),
            ("hà nội hôm nay bao nhiêu độ", Some("hà nội")),
            ("ha noi hôm nay bao nhiêu độ", Some("ha noi")),
            ("Sài gòn hôm nay mấy độ", Some("Sài gòn")),
            ("Lyra ơi, Hà Nội hôm nay bao nhiêu độ", Some("Hà Nội")),
            ("Hà Nội hôm nay bao nhiêu độ vậy bạn", Some("Hà Nội")),
            ("Cần Thơ nóng bao nhiêu độ", Some("Cần Thơ")),
            ("Đà Lạt lạnh mấy độ", Some("Đà Lạt")),
            (
                "thành phố hồ chí minh bây giờ mấy độ",
                Some("thành phố hồ chí minh"),
            ),
            ("Ngoài trời nóng mấy độ", None),
            (
                "Thành phố Hồ Chí Minh bây giờ nhiệt độ thế nào",
                Some("Hồ Chí Minh"),
            ),
        ] {
            assert_eq!(
                route_intent(cau),
                Intent::Weather {
                    location: dia_diem.map(str::to_string)
                },
                "{cau}"
            );
        }
        for cau in [
            "hỏi tiết 3 hôm nay học gì",
            "Tiết kiệm tiền thế nào?",
            "Nước sôi ở bao nhiêu độ?",
            "Hôm nay con sốt bao nhiêu độ thì phải đi khám?",
            "Góc vuông là bao nhiêu độ",
            "Hôm nay nên để điều hoà mấy độ",
            "Hôm nay bé nóng đến mấy độ?",
            "Hôm nay nóng mấy độ thì uống thuốc",
            "Hôm nay nóng mấy độ",
            "Bé nóng đến mấy độ hôm nay",
            "Lò nướng bây giờ bao nhiêu độ",
            "Hôm nay pha trà mấy độ thì ngon",
            "Rượu này mấy độ hôm nay",
            "Pin hôm nay còn mấy độ chai",
            "Trời tiết lộ cho tôi điều gì?",
            "Trời, tiết kiệm điện kiểu gì",
        ] {
            assert!(
                !matches!(route_intent(cau), Intent::Weather { .. }),
                "nhận nhầm: {cau}"
            );
        }
    }

    #[test]
    fn tim_ten_noi_o_bat_ky_dau_trong_cau() {
        for (cau, dia_diem) in [
            ("Thời tiết tổ Đà Nẵng hôm nay thế nào?", Some("Đà Nẵng")),
            ("Hôm nay tổ Đà Nẵng bao nhiêu độ?", Some("Đà Nẵng")),
            ("Thời tiết hôm nay ở Hà Nội thế nào rồi?", Some("Hà Nội")),
            ("Đà Nẵng mai có mưa không?", Some("Đà Nẵng")),
            ("mai da nang co mua không, trời mưa à", Some("da nang")),
            ("Trời Đà Nẳng có mưa không", Some("Đà Nẳng")),
            // Hai địa danh.
            ("Tôi ở Hà Nội, thời tiết Đà Nẵng thế nào?", Some("Đà Nẵng")),
            ("Từ Hà Nội vào Đà Nẵng, trời có mưa không?", Some("Đà Nẵng")),
            ("Thời tiết Hà Nội và Đà Nẵng hôm nay", Some("Hà Nội")),
            ("Thời tiết ở Mai Châu, Hoà Bình", Some("Mai Châu, Hoà Bình")),
            ("Thời tiết ở Đà Lạt, Lâm Đồng", Some("Đà Lạt")),
            ("Thời tiết Bà Rịa - Vũng Tàu", Some("Bà Rịa - Vũng Tàu")),
            ("Thời tiết đường Điện Biên Phủ, Hà Nội", Some("Hà Nội")),
            // Tên trùng từ thường hoặc tên người.
            ("Thời tiết ở Vinh hôm nay", Some("Vinh")),
            ("Vinh hôm nay có mưa không", Some("Vinh")),
            ("Vinh ơi, mai có mưa không?", None),
            ("Bạn Vinh hỏi trời có mưa không", None),
            ("Thời tiết Vĩnh Long thế nào", Some("Vĩnh Long")),
            ("Thời tiết Hòa Bình hôm nay", Some("Hòa Bình")),
            ("Mong thế giới hoà bình, mai có mưa không", None),
            ("Lễ hội hoa huệ mai có mưa không", None),
            // Nơi không có trong bảng vẫn đi đường cũ.
            ("Thời tiết ở Bắc Kinh hôm nay", Some("Bắc Kinh")),
        ] {
            assert_eq!(
                route_intent(cau),
                Intent::Weather {
                    location: dia_diem.map(str::to_string)
                },
                "{cau}"
            );
        }
    }

    #[test]
    fn bang_co_du_dia_danh_cua_danh_sach_cu() {
        #[rustfmt::skip]
        let cu = [
    "an giang", "ba ria", "vung tau", "ba ria vung tau", "bac giang", "bac kan", "bac lieu",
    "bac ninh", "ben tre", "binh dinh", "binh duong", "binh phuoc", "binh thuan", "ca mau",
    "can tho", "cao bang", "da nang", "dak lak", "dac lac", "dak nong", "dac nong", "dien bien",
    "dong nai", "dong thap", "gia lai", "ha giang", "ha nam", "ha noi", "ha tinh", "hai duong",
    "hai phong", "hau giang", "hoa binh", "hung yen", "khanh hoa", "kien giang", "kon tum",
    "lai chau", "lam dong", "lang son", "lao cai", "long an", "nam dinh", "nghe an", "ninh binh",
    "ninh thuan", "phu tho", "phu yen", "quang binh", "quang nam", "quang ngai", "quang ninh",
    "quang tri", "soc trang", "son la", "tay ninh", "thai binh", "thai nguyen", "thanh hoa",
    "thua thien hue", "hue", "tien giang", "tra vinh", "tuyen quang", "vinh long", "vinh phuc",
    "yen bai", "ho chi minh", "tp ho chi minh", "tphcm", "hcm", "tp hcm", "sai gon", "da lat",
    "nha trang", "phan thiet", "mui ne", "phan rang", "quy nhon", "hoi an", "tam dao", "sa pa",
    "sapa", "ha long", "cat ba", "do son", "phu quoc", "con dao", "ly son", "moc chau",
    "buon ma thuot", "buon me thuot", "pleiku", "vinh", "bien hoa", "thu duc", "my tho",
    "rach gia", "chau doc", "ha tien", "viet tri", "bao loc", "cam ranh", "dong hoi",
        ];
        for ten in cu {
            assert!(dia_danh::tra(ten).is_some(), "thiếu {ten}");
        }
    }
}
