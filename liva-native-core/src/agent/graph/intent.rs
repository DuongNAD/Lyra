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
const TU_DEM_HOI_DO: [&str; 42] = [
    "hôm", "nay", "hiện", "tại", "bây", "giờ", "lúc", "này", "ngoài", "trong", "trời", "đang", "là",
    "thì", "ở", "nhiệt", "độ", "bao", "nhiêu", "mấy", "khoảng", "cho", "tôi", "mình", "biết", "xem",
    "hỏi", "vậy", "thế", "nhỉ", "nhé", "ạ", "c", "lyra",
    "ơi", "bạn", "à", "hả", "ngay", "rồi", "đây",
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

/// Từ đứng ngay sau "nhiệt độ" cho biết đang nói về một vật, không phải ngoài trời.
#[rustfmt::skip]
const NHIET_DO_CUA_VAT: [&str; 15] = [
    "cpu", "gpu", "card", "chip", "ổ", "máy", "pin", "lò", "nước", "cơ", "thân", "sôi",
    "tủ", "phòng", "màu",
];

/// "Trên 30 độ", "có 30 độ không": hỏi có tới mức đó không, chưa phải số đo.
#[rustfmt::skip]
const TRUOC_MUC_HOI: [&str; 13] = [
    "trên", "dưới", "quá", "hơn", "tới", "đến", "lên", "xuống", "khoảng", "có", "được", "đạt", "vượt",
];

/// Có hỏi "nhiệt độ" ngoài trời. Câu tự đưa số đo ("sáng 22 độ, trưa tăng 9 độ") là bài toán, và
/// "nhiệt độ CPU" là nhiệt độ của một vật.
fn hoi_nhiet_do_troi(tokens: &[String]) -> bool {
    let so_do: Vec<usize> = (0..tokens.len().saturating_sub(1))
        .filter(|&i| tokens[i + 1] == "độ" && tokens[i].starts_with(|c: char| c.is_ascii_digit()))
        .collect();
    let la_bai_toan = match so_do[..] {
        [] => false,
        [i] => i == 0 || !TRUOC_MUC_HOI.contains(&tokens[i - 1].as_str()),
        _ => true,
    };
    let cua_vat = |i: usize| match tokens.get(i).map(String::as_str) {
        // "Đông Hà", "nóng nhất hôm nay" vẫn là hỏi trời.
        Some("đông") => tokens.get(i + 1).is_some_and(|t| t == "đặc" || t == "đá"),
        Some("nóng") => tokens.get(i + 1).is_some_and(|t| t == "chảy"),
        Some(sau) => NHIET_DO_CUA_VAT.contains(&sau),
        None => false,
    };
    !la_bai_toan
        && tokens
            .windows(2)
            .enumerate()
            .any(|(i, w)| w[0] == "nhiệt" && w[1] == "độ" && !cua_vat(i + 2))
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
        || hoi_nhiet_do_troi(tokens)
        || has_phrase(tokens, &["mưa", "không"])
        || has_phrase(tokens, &["có", "mưa"])
        || (has_word(tokens, "mưa")
            && (has_word(tokens, "hôm") || has_word(tokens, "mai") || has_word(tokens, "trời")))
        || has_word(tokens, "weather");

    if !la_thoi_tiet {
        return None;
    }

    Some(chon_noi(text, nghe_nham))
}

/// Từ được bỏ qua giữa "thời tiết" hoặc "ở" và tên nơi.
#[rustfmt::skip]
const TU_CHEN_TRUOC_TEN: [&str; 23] = [
    "hôm", "nay", "ngày", "mai", "tối", "sáng", "chiều", "trưa", "đêm", "bây", "giờ", "hiện", "tuần",
    "này", "cuối", "ở", "tại", "khu", "vực", "của", "thành", "phố", "tỉnh",
];

/// Cụm viết thường đứng sau "ở" mà mở đầu bằng các từ này thì không phải tên nơi: dùng nơi đã đặt.
#[rustfmt::skip]
const KHONG_PHAI_TEN_NOI: [&str; 54] = [
    "nhà", "đây", "đó", "đấy", "kia", "ngoài", "trong", "trên", "dưới", "bên", "chỗ", "quê", "cơ",
    "công", "trường", "lớp", "chợ", "đường", "đâu", "nơi", "vùng", "phòng", "mình", "tôi", "tớ",
    "thế", "ra", "như", "có", "sao", "sẽ", "đang", "đẹp", "xấu", "tốt", "nóng", "lạnh", "mát", "khá",
    "rất", "quá", "gì", "kiểu", "nào", "thì", "là", "được", "không", "đi", "mưa", "nắng", "tổ", "cổ", "thời",
];

/// "Thời tiết se lạnh" tả trời, không phải tên nơi.
const TA_TROI: [&str; 9] = ["se", "lạnh", "nóng", "ấm", "mát", "ẩm", "oi", "khô", "hanh"];

/// Chỉ dò nơi trong chừng này ký tự đầu: người dùng có thể dán cả bài viết vào ô chat.
const DO_DAI_DO_NOI: usize = 400;

/// Số từ chỉ cấp hành chính bắt đầu ở `i`: "quận" là 1, "thủ đô" là 2. "Quận 1" là cả cái tên.
fn cap_hanh_chinh(thuong: &[String], i: usize) -> usize {
    let ke = thuong.get(i + 1).map_or("", String::as_str);
    match (thuong[i].as_str(), ke) {
        ("thành", "phố") | ("thị", "xã" | "trấn") | ("thủ", "đô") => 2,
        ("tỉnh" | "quận" | "huyện" | "phường" | "xã" | "nước", _)
            if !ke.starts_with(|c: char| c.is_ascii_digit()) =>
        {
            1
        }
        _ => 0,
    }
}

/// Hết tên nơi khi gặp các từ này (không xét từ đầu cụm: "mai châu").
#[rustfmt::skip]
const HET_TEN_NOI: [&str; 37] = [
    "hôm", "nay", "ngày", "mai", "mốt", "tối", "sáng", "chiều", "trưa", "đêm", "bây", "giờ", "hiện",
    "tuần", "cuối", "lúc", "có", "không", "thế", "như", "ra", "sao", "nào", "và", "còn", "thì", "nhỉ",
    "nhé", "ạ", "à", "vậy", "đang", "chưa", "rồi", "hay", "mưa", "nắng",
];

/// Nơi người dùng hỏi thời tiết. `None` là dùng nơi ở đã đặt.
///
/// Có chữ "tiết" thì lấy nơi đầu tiên sau nó, trừ "từ A vào B" là hỏi B. Không có thì lấy nơi cuối cùng
/// trong vế nhắc tới mưa nắng, rồi mới tới nơi cuối câu.
fn chon_noi(text: &str, nghe_nham: bool) -> Option<String> {
    let text = text
        .char_indices()
        .nth(DO_DAI_DO_NOI)
        .map_or(text, |(i, _)| &text[..i]);
    let tu = dia_danh::tach_tu(text);
    let thuong: Vec<String> = tu.iter().map(|(_, t)| t.to_lowercase()).collect();
    let het = |i: usize| tu[i].0 + tu[i].1.len();
    let hoa = |i: usize| tu[i].1.starts_with(char::is_uppercase);
    // Hai từ liền nhau không có dấu câu ở giữa.
    let lien = |i: usize| {
        i + 1 < tu.len()
            && text[het(i)..tu[i + 1].0]
                .chars()
                .all(|c| c.is_whitespace() || matches!(c, '-' | '\'' | '’'))
    };
    let mut noi = dia_danh::tim_trong_cau(text);
    let tiet =
        (1..tu.len()).find(|&i| thuong[i] == "tiết" && (thuong[i - 1] == "thời" || nghe_nham));

    let mut viet_thuong = None;
    for moc in (0..tu.len()).filter(|&i| {
        Some(i) == tiet
            || matches!(thuong[i].as_str(), "ở" | "tại")
            || (thuong[i] == "vực" && i > 0 && thuong[i - 1] == "khu")
    }) {
        let mut dau = moc + 1;
        let mut phuong_xa = false;
        while dau < tu.len() && lien(dau - 1) {
            let cap = cap_hanh_chinh(&thuong, dau);
            if cap > 0 {
                phuong_xa |= matches!(thuong[dau].as_str(), "phường" | "xã");
                dau += cap;
                continue;
            }
            if hoa(dau) {
                break;
            }
            // "mai" trong "mai châu" không phải từ chỉ thời gian.
            if !TU_CHEN_TRUOC_TEN.contains(&thuong[dau].as_str())
                || (thuong[dau] == "mai" && thuong.get(dau + 1).is_some_and(|t| t == "châu"))
            {
                break;
            }
            dau += 1;
        }
        if dau >= tu.len() || !lien(dau - 1) {
            continue;
        }
        let ten_rieng = hoa(dau);
        let mut cuoi = dau;
        while lien(cuoi) {
            let ke = &thuong[cuoi + 1];
            let so_quan = ke.bytes().all(|b| b.is_ascii_digit())
                && matches!(thuong[cuoi].as_str(), "quận" | "phường");
            if !so_quan
                && (hoa(cuoi + 1) != ten_rieng
                    || cap_hanh_chinh(&thuong, cuoi + 1) > 0
                    || (!ten_rieng && HET_TEN_NOI.contains(&ke.as_str())))
            {
                break;
            }
            cuoi += 1;
        }
        let trong_bang = noi
            .iter()
            .filter(|r| r.end > tu[dau].0 && r.start < het(cuoi))
            .map(|r| r.start)
            .min()
            // "Mai Châu Hoà Bình": Hoà Bình, Vinh cũng là từ thường nên `tim_trong_cau` bỏ qua khi đứng
            // sau một tên khác. Ở đây đã biết cả cụm là nơi chốn.
            .or_else(|| {
                (dau + 2..=cuoi)
                    .find(|&i| ten_rieng && dia_danh::tra(&text[tu[i].0..het(cuoi)]).is_some())
                    .map(|i| tu[i].0)
            });
        if ten_rieng {
            // "Mai Châu Hoà Bình" là Mai Châu; "Vịnh Hạ Long", "Phường Bến Nghé Hồ Chí Minh" lấy tên
            // trong bảng.
            let truoc_bang = trong_bang.map_or(cuoi + 1, |p| {
                (dau..=cuoi).find(|&i| tu[i].0 >= p).unwrap_or(dau)
            });
            let cap_nho = phuong_xa
                || matches!(
                    thuong[dau].as_str(),
                    "quận" | "phường" | "đường" | "phố" | "bán"
                );
            let goi_ten = thuong.get(cuoi + 1).is_some_and(|t| t == "ơi");
            let du_dai = trong_bang.is_none() || (truoc_bang >= dau + 2 && !cap_nho);
            if truoc_bang > dau && du_dai && !goi_ten {
                noi.push(tu[dau].0..het(truoc_bang - 1));
            }
        } else if trong_bang.is_none()
            && cuoi - dau < 4
            && !KHONG_PHAI_TEN_NOI.contains(&thuong[dau].as_str())
            && !(dau..=cuoi).any(|i| TA_TROI.contains(&thuong[i].as_str()))
        {
            viet_thuong.get_or_insert(tu[dau].0..het(cuoi));
        }
    }
    noi.sort_by_key(|r| r.start);
    // "tiết" và "ở" có thể cùng dẫn tới một tên.
    noi.dedup_by(|sau, truoc| sau.start < truoc.end);

    let ve = |vi_tri: usize| text[..vi_tri].matches([',', '.', '?', '!', ';']).count();
    let nhac_troi = |i: usize| {
        matches!(
            thuong[i].as_str(),
            "tiết" | "mưa" | "nắng" | "nóng" | "lạnh" | "độ"
        )
    };
    let sau_tiet = tiet
        .and_then(|i| noi.iter().position(|r| r.start > tu[i].0))
        .map(|k| {
            // "từ Hà Nội vào Đà Nẵng"
            let ke = noi.get(k + 1).filter(|sau| {
                let giua = text.get(noi[k].end..sau.start).unwrap_or_default();
                let giua = giua.trim().to_lowercase();
                let truoc = tu.iter().rposition(|(p, _)| *p < noi[k].start);
                matches!(
                    giua.as_str(),
                    "vào" | "ra" | "đến" | "tới" | "về" | "đi" | "lên" | "xuống"
                ) && truoc.is_some_and(|i| thuong[i] == "từ")
            });
            ke.unwrap_or(&noi[k])
        });
    sau_tiet
        .or_else(|| {
            let ve_troi: Vec<usize> = (0..tu.len())
                .filter(|&i| nhac_troi(i))
                .map(|i| ve(tu[i].0))
                .collect();
            noi.iter().rfind(|r| ve_troi.contains(&ve(r.start)))
        })
        .or(viet_thuong.as_ref())
        .or(noi.last())
        .and_then(|r| text.get(r.clone()))
        .map(str::to_string)
}

/// Động từ của câu bảo thay đồ. Bộ nghe hay chép "đổi" thành "nổi"; "trở lại đồ cũ", "quay về đồ cũ".
const TU_DOI_DO: [&str; 6] = ["mặc", "đổi", "nổi", "thay", "trở", "quay"];

/// Từ được đứng trước [`TU_DOI_DO`] trong câu bảo Lyra thay đồ. Có từ ngoài bảng thì câu đang kể chuyện
/// khác ("hôm qua mẹ mặc áo dài", "nhắc tôi thay bộ lọc"). Tên Lyra có cả các kiểu nghe nhầm.
#[rustfmt::skip]
const TU_TRUOC_DOI_DO: [&str; 60] = [
    "lyra", "laira", "lai", "lay", "lại", "ra", "lyla", "em", "bạn", "cậu", "hey", "hây", "ê", "này", "nào", "à", "ừ",
    "ờ", "ok", "oke", "okay", "được", "rồi", "vậy", "thế", "thôi", "giờ", "bây", "hãy", "thử", "đi",
    "lên", "luôn", "giúp", "hộ", "cho", "xem", "nhìn", "thấy", "muốn", "thích", "có", "thể", "hôm", "nay",
    "sắp", "tới", "đến", "trời", "lạnh", "noel", "nô", "en", "giáng", "sinh", "tôi", "mình", "tớ", "anh",
    "là",
];

const NGUOI_NOI: [&str; 4] = ["tôi", "mình", "tớ", "anh"];

/// Từ được chen giữa động từ và tên món đồ: "đổi lại sang bộ…", "mặc thử cho mình xem cái áo…".
const TU_CHEN_TRUOC_DO: [&str; 14] = [
    "lại", "thử", "cái", "luôn", "sang", "qua", "về", "thành", "cho", "tôi", "mình", "xem", "một",
    "chiếc",
];

const MON_DO: [&str; 9] = [
    "đồ", "bộ", "áo", "váy", "đầm", "quần", "trang", "hoodie", "parka",
];

/// "Đổi bộ nhớ", "thay đồ ăn", "quay lại bộ phim" không phải thay quần áo.
#[rustfmt::skip]
const KHONG_PHAI_MON_DO: [&str; 30] = [
    "nhớ", "lọc", "nguồn", "sạc", "phận", "máy", "gõ", "phát", "chuyển", "xử", "vi", "mã", "ăn", "uống",
    "chơi", "họa", "hoạ", "thị", "án", "đạc", "vật", "dùng", "web", "chủ",
    "phim", "truyện", "sách", "ảnh", "bài", "tranh",
];

/// Có một trong các từ này thì câu đang hỏi hoặc đang kể, không phải bảo.
const TU_HOI_KE_DOI_DO: [&str; 13] = [
    "gì", "sao", "mấy", "bao", "chưa", "đâu", "ai", "hay", "hơn", "xong", "hả", "ư", "đừng",
];

/// Câu bảo Lyra thay trang phục: `Some(phần tả bộ đồ)`, ví dụ "đồ noel đi".
///
/// Đi đường nhanh cùng lý do với [`Intent::OsControl`], nhưng không nằm trong [`route_intent`]: câu này
/// chỉ có nghĩa khi có cốc biết thay đồ đang nối, còn không thì phải rơi về Chat như cũ.
pub(crate) fn tach_doi_do(text: &str) -> Option<String> {
    let tokens = tokenize(text);
    // Gọi tên xong mới tới lệnh: "Lai ra ơi, …" (tên bị nghe thành đủ kiểu).
    let dau = tokens.iter().rposition(|t| t == "ơi").map_or(0, |i| i + 1);
    let tu = &tokens[dau..];
    if tu.len() > 20 || TU_HOI_KE_DOI_DO.iter().any(|t| has_word(tu, t)) {
        return None;
    }
    let nho_va = has_phrase(tu, &["được", "không"]) || has_phrase(tu, &["có", "thể"]);
    if has_word(tu, "không") && !nho_va {
        return None;
    }

    let mon_sau = |i: usize| {
        let mon = (i + 1..tu.len()).find(|&k| !TU_CHEN_TRUOC_DO.contains(&tu[k].as_str()))?;
        let ke = tu.get(mon + 1).map_or("", String::as_str);
        let la_do = MON_DO.contains(&tu[mon].as_str())
            && !KHONG_PHAI_MON_DO.contains(&ke)
            && (tu[mon] != "trang" || ke == "phục");
        la_do.then_some(mon)
    };
    let (lenh, mon) = (0..tu.len())
        .filter(|&i| TU_DOI_DO.contains(&tu[i].as_str()))
        .find_map(|i| mon_sau(i).map(|mon| (i, mon)))?;

    let truoc = &tu[..lenh];
    if !truoc.iter().all(|t| TU_TRUOC_DOI_DO.contains(&t.as_str())) {
        return None;
    }
    // "Tôi đi thay đồ đây" nói về người nói; "tôi muốn em mặc…", "giúp tôi đổi đồ" thì bảo Lyra.
    let ve_minh = (0..lenh).rfind(|&i| {
        NGUOI_NOI.contains(&truoc[i].as_str())
            && !(i > 0 && matches!(truoc[i - 1].as_str(), "giúp" | "hộ" | "cho"))
    });
    if ve_minh.is_some_and(|i| {
        !truoc[i..]
            .iter()
            .any(|t| matches!(t.as_str(), "em" | "bạn" | "cậu" | "lyra" | "laira"))
    }) {
        return None;
    }
    // "Thay đồ rồi à": hỏi việc đã làm. "Bộ nào đẹp hơn": hỏi, còn "đổi đồ đi nào" thì bảo.
    let duoi = &tu[mon..];
    if has_word(duoi, "rồi") || duoi.iter().rev().skip(1).any(|t| t == "nào") {
        return None;
    }
    Some(tu[lenh + 1..].join(" ").chars().take(80).collect())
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
    fn cau_bao_thay_do_lay_dung_phan_ta_bo_do() {
        for (cau, mong) in [
            ("mặc đồ Noel đi", "đồ noel đi"),
            ("Lai-ra ơi, mặc áo khoác đen vào", "áo khoác đen vào"),
            ("đổi bộ khác đi nào", "bộ khác đi nào"),
            ("Lyra thay đồ đi", "đồ đi"),
            ("em mặc lại đồ cũ nhé", "lại đồ cũ nhé"),
            ("đổi sang bộ đồ đua", "sang bộ đồ đua"),
            (
                "thôi đổi về trang phục thường ngày",
                "về trang phục thường ngày",
            ),
            ("em có thể mặc đồ Noel không?", "đồ noel không"),
            ("đổi đồ được không", "đồ được không"),
            ("tôi muốn em mặc áo Noel", "áo noel"),
            ("giúp mình đổi trang phục", "trang phục"),
            ("trở lại đồ thường ngày nhé", "lại đồ thường ngày nhé"),
            ("quay về bộ lúc nãy đi", "về bộ lúc nãy đi"),
            // Chữ bộ nghe chép ra từ "Lai ra, mặc áo Noel", "đổi bộ khác đi".
            ("Lay ra mặc áo nôen", "áo nôen"),
            ("Nổi bộ khác đi.", "bộ khác đi"),
            ("hôm nay Noel, mặc đồ Noel đi em", "đồ noel đi em"),
            ("Lyra ơi giờ là Noel rồi mặc đồ Noel đi", "đồ noel đi"),
            (
                "mặc thử cái áo gió cho mình xem",
                "thử cái áo gió cho mình xem",
            ),
        ] {
            assert_eq!(tach_doi_do(cau).as_deref(), Some(mong), "{cau}");
            assert_eq!(route_intent(cau), Intent::Chat, "{cau}");
        }
    }

    #[test]
    fn cau_ke_hoac_hoi_ve_quan_ao_khong_phai_lenh_thay_do() {
        for cau in [
            "hôm nay tôi nên mặc áo gì",
            "tôi đi thay đồ đây",
            "tôi muốn mặc áo khoác",
            "mình vừa thay đồ xong",
            "hôm qua mẹ mặc áo dài",
            "mặc áo khoác có nóng không",
            "em đang mặc bộ gì thế",
            "sao em lại mặc áo khoác",
            "đừng đổi đồ nữa",
            "nhắc tôi thay bộ lọc nước",
            "thay bộ lọc đi",
            "đổi bộ nhớ sang 32 GB",
            "đổi đồ ăn đi",
            "đổi trang web khác đi",
            "quay lại bộ phim hôm trước",
            "trở lại trang trước đi",
            "mặc kệ đi",
            "mặc dù trời mưa",
            "đổi giọng khác đi",
            "bộ nào đẹp nhất",
            "đổi đồ rồi à",
            "mặc áo Noel hay áo khoác thì đẹp",
        ] {
            assert_eq!(tach_doi_do(cau), None, "{cau}");
        }
    }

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
            ("Nhiệt độ hôm nay có trên 30 độ không", None),
            ("Nhiệt độ Đông Hà hôm nay thế nào", Some("Đông Hà")),
            (
                "Nhiệt độ nóng nhất hôm nay ở Hà Nội là bao nhiêu",
                Some("Hà Nội"),
            ),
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
            "Nhiệt độ buổi sáng là 22 độ C, trưa tăng 9 độ C, tối giảm 6 độ C. Buổi tối là mấy độ?",
            "Kiểm tra giúp tôi nhiệt độ CPU ngay lúc này là bao nhiêu độ",
            "Nhiệt độ sôi của nước là bao nhiêu",
            "Nhiệt độ đông đặc của rượu là bao nhiêu",
            "Nhiệt độ nóng chảy của sắt là bao nhiêu",
            "Nhiệt độ sáng nay 22 độ, trưa tăng thêm 9 thì là bao nhiêu",
            "Trời, tiết kiệm điện kiểu gì",
        ] {
            assert!(
                !matches!(route_intent(cau), Intent::Weather { .. }),
                "nhận nhầm: {cau}"
            );
        }
    }

    /// Hồ sơ release đặt `panic = "abort"`: một câu làm hàm này sập là tắt cả app.
    #[test]
    fn chon_noi_khong_sap_voi_cau_ghep_bat_ky() {
        #[rustfmt::skip]
        const MANH: [&str; 58] = [
            "thời tiết", "Thời tiết", "hời tiết", "ở", "tại", "khu vực", "hôm nay", "mai", "ngày mai",
            "có mưa không", "trời", "nóng", "lạnh", "từ", "vào", "ra", "đến", "và", "còn", "thế nào",
            "Hà Nội", "hà nội", "ha noi", "Đà Nẵng", "Hoà Bình", "Vinh", "vinh", "Hạ Long", "Hồ Chí Minh",
            "Mai Châu", "mai châu", "Sóc Sơn", "Ba Vì", "Paris", "New York", "Saint-Denis", "東京", "İzmir",
            "quận", "Quận", "huyện", "phường", "xã", "Thành phố", "thủ đô", "nước", "1", "12", "ơi", "anh",
            "hỏi", "nhà", "đây", "se", "đường", "Đường", "Điện Biên Phủ", "🙂",
        ];
        const NOI: [&str; 6] = [" ", " ", " ", ", ", ". ", " - "];
        let mut hat = 20261223_u64;
        let mut chon = |n: usize| {
            hat = hat
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (hat >> 33) as usize % n
        };
        for _ in 0..1500 {
            let mut cau = String::from(MANH[chon(MANH.len())]);
            for _ in 0..chon(8) {
                cau.push_str(NOI[chon(NOI.len())]);
                cau.push_str(MANH[chon(MANH.len())]);
            }
            for nghe_nham in [false, true] {
                let noi = chon_noi(&cau, nghe_nham);
                assert!(
                    noi.iter().all(|n| !n.is_empty() && cau.contains(n)),
                    "{cau}: {noi:?}"
                );
            }
        }
        // Dán cả bài viết dài.
        assert_eq!(chon_noi(&"thời tiết ở ".repeat(20_000), false), None);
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
            ("Thời tiết ở Mai Châu, Hoà Bình", Some("Mai Châu")),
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
            ("Khánh Hoà ơi, mai có mưa không?", None),
            ("Anh Thái Nguyên hỏi trời có mưa không", None),
            // Nơi không có trong bảng.
            ("Thời tiết ở Bắc Kinh hôm nay", Some("Bắc Kinh")),
            ("Thời tiết ở Bắc Kinh, tôi đang ở Hà Nội", Some("Bắc Kinh")),
            ("Thời tiết Paris hôm nay, còn Hà Nội thì sao", Some("Paris")),
            ("Thời tiết Seoul và Hà Nội hôm nay", Some("Seoul")),
            ("Thời tiết hôm nay ở New York thế nào", Some("New York")),
            ("thời tiết bắc kinh thế nào", Some("bắc kinh")),
            ("ở mai châu có mưa không", Some("mai châu")),
            ("Thời tiết ở Mai Châu Hoà Bình", Some("Mai Châu")),
            ("Thời tiết Vịnh Hạ Long", Some("Hạ Long")),
            ("Nguyễn Hoà Bình hỏi mai có mưa không", None),
            // "Tiết" và "ở" cùng dẫn tới một tên: bản trước sập ở đây.
            ("Thời tiết ở Sóc Sơn Hà Nội", Some("Sóc Sơn")),
            ("Thời tiết hôm nay ở Ba Vì Hà Nội", Some("Ba Vì")),
            // Từ chỉ cấp hành chính không phải tên nơi.
            ("Thời tiết ở quận Cầu Giấy thế nào", Some("Cầu Giấy")),
            ("Thời tiết huyện Mai Châu", Some("Mai Châu")),
            ("Thời tiết thị trấn Mèo Vạc hôm nay", Some("Mèo Vạc")),
            ("Thời tiết ở thủ đô Paris", Some("Paris")),
            ("Thời tiết ở nước Nhật", Some("Nhật")),
            ("Thời tiết Thành phố Thủ Đức hôm nay", Some("Thủ Đức")),
            ("Thời tiết Quận 1 hôm nay", Some("Quận 1")),
            ("thời tiết quận 1 hôm nay", Some("quận 1")),
            ("Thời tiết Quận 1 Hồ Chí Minh", Some("Hồ Chí Minh")),
            ("Thời tiết ở phường Bến Nghé", Some("Bến Nghé")),
            ("Thời tiết ở quận hôm nay", None),
            ("Tôi thích thời tiết se lạnh", None),
            // Hai nơi, câu không có chữ "tiết" ngay trước.
            ("Đà Nẵng có mưa không, tôi đang ở Hà Nội", Some("Đà Nẵng")),
            ("Thời tiết từ Hà Nội vào Đà Nẵng thế nào", Some("Đà Nẵng")),
            // "Ở" không đi với tên nơi.
            ("Tối nay ở nhà có mưa không", None),
            ("Ở đây có mưa không", None),
            ("Ở đó có mưa không", None),
            ("Ngoài đường có mưa không", None),
            ("Thời tiết ở chỗ này thế nào", None),
            ("Ở quê hôm nay có mưa không", None),
            ("Ở cơ quan có mưa không", None),
            ("Thời tiết đẹp quá", None),
            ("Thời tiết thế nào Lyra", None),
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
