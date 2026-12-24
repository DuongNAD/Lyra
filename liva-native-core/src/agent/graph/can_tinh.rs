//! Câu nào đáng cho Lyra nghĩ trước khi đáp: câu có số và phải tính.

use super::DoKho;

/// Từ chỉ số. Bỏ "một" và "năm": chúng thường là mạo từ và đơn vị thời gian.
#[rustfmt::skip]
const CHU_SO: [&str; 36] = [
    "hai", "ba", "bốn", "sáu", "bảy", "tám", "chín", "mười", "trăm", "nghìn", "ngàn", "triệu", "tỷ",
    "nửa", "rưỡi", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "twelve",
    "fifteen", "twenty", "thirty", "fifty", "ninety", "hundred", "thousand", "million", "billion",
    "half", "twice",
];

/// Số đứng sau các từ này là tên gọi hoặc ngày tháng, không phải số để tính.
#[rustfmt::skip]
const TRUOC_SO_GOI_TEN: [&str; 24] = [
    "ngày", "tháng", "năm", "thứ", "lớp", "tầng", "quận", "phòng", "trang", "chương", "bài", "tiết",
    "số", "đời", "khoá", "khóa", "top", "anh", "chị", "bạn", "cô", "chú",
    "lộ", "điều",
];

/// "Trong hai câu", "in 3 sentences": độ dài câu trả lời, không phải dữ kiện.
const DON_VI_BAI_VIET: [&str; 8] = [
    "câu",
    "dòng",
    "ý",
    "đoạn",
    "sentences",
    "words",
    "lines",
    "paragraphs",
];

/// Câu nhờ làm việc, số trong đó chỉ để chép lại.
#[rustfmt::skip]
const MO_DAU_NHO_VIEC: [&str; 11] = [
    "gọi", "nhắn", "hẹn", "nhắc", "ghi", "lưu", "bật", "tắt", "mở", "remind", "call",
];

/// Chỉ gặp trong bài toán: câu ngắn, một con số, bị xếp là câu thường vẫn nên tính.
const CUM_TOAN: [(&str, &str); 4] = [
    ("xác", "suất"),
    ("phương", "trình"),
    ("nhiêu", "cách"),
    ("nhị", "phân"),
];

const CUM_HOI: [(&str, &str); 7] = [
    ("bao", "nhiêu"),
    ("bao", "lâu"),
    ("bao", "xa"),
    ("còn", "lại"),
    ("how", "many"),
    ("how", "much"),
    ("how", "long"),
];

/// Từ ghép làm "tính" và "tổng" mang nghĩa khác: "tính cách", "máy tính", "tổng thống".
const SAU_TINH: [&str; 7] = ["cách", "năng", "từ", "nết", "chất", "tình", "mạng"];
#[rustfmt::skip]
const TRUOC_TINH: [&str; 10] = [
    "máy", "giới", "tương", "đặc", "thuộc", "cá", "nam", "nữ", "tích", "quyết",
];
#[rustfmt::skip]
const SAU_TONG: [&str; 11] = [
    "thống", "thể", "hợp", "quan", "kết", "giám", "đài", "cục", "biên", "quát", "thư",
];

const BUOI: [&str; 12] = [
    "sáng", "trưa", "chiều", "tối", "đêm", "kém", "am", "pm", "ngày", "hôm", "mai", "thứ",
];

/// Câu thường mà dài chừng này từ thì có nhiều dữ kiện, đáp thẳng hay sai.
const DAI_NHIEU_DU_KIEN: usize = 14;

/// Có nên nghĩ ngầm trước khi đáp: câu hỏi một đại lượng và có số để tính ra nó.
///
/// Dữ liệu dán vào (JSON, bảng) có nhiều số nhưng chỉ cần đọc lại, nên không tính.
pub fn can_nghi(question: &str, do_kho: DoKho) -> bool {
    if question.contains(['{', '<']) {
        return false;
    }
    let goc: Vec<&str> = question
        .split(|c: char| c.is_whitespace() || "/×+*=-".contains(c))
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()))
        .filter(|t| !t.is_empty())
        .collect();
    let tu: Vec<String> = goc.iter().map(|t| t.to_lowercase()).collect();
    let co_cap = |a: &str, b: &str| tu.windows(2).any(|w| w[0] == a && w[1] == b);
    let nho_viec = tu
        .first()
        .is_none_or(|t| MO_DAU_NHO_VIEC.contains(&t.as_str()));
    if nho_viec || co_cap("điện", "thoại") || co_cap("mật", "khẩu") {
        return false;
    }

    let kho = do_kho == DoKho::Kho;
    let so = dem_so(&goc, &tu);
    if so >= 1 && CUM_TOAN.iter().any(|&(a, b)| co_cap(a, b)) {
        return true;
    }
    if !kho && tu.len() < DAI_NHIEU_DU_KIEN {
        return false;
    }
    let hoi_luong =
        CUM_HOI.iter().any(|&(a, b)| co_cap(a, b)) || (0..tu.len()).any(|i| tu_hoi_luong(&tu, i));
    // "Phải đặt báo thức mấy giờ" cần tính khi câu cho sẵn từ hai số.
    (hoi_luong && so >= if kho { 1 } else { 2 }) || (kho && so >= 2 && co_cap("mấy", "giờ"))
}

fn tai(tu: &[String], i: Option<usize>) -> &str {
    i.and_then(|i| tu.get(i)).map_or("", String::as_str)
}

fn tu_hoi_luong(tu: &[String], i: usize) -> bool {
    let (truoc, sau) = (tai(tu, i.checked_sub(1)), tai(tu, Some(i + 1)));
    match tu[i].as_str() {
        "lãi" | "dư" | "total" | "calculate" | "percent" => true,
        "mấy" => sau != "giờ",
        "tính" => !SAU_TINH.contains(&sau) && !TRUOC_TINH.contains(&truoc),
        "tổng" => !SAU_TONG.contains(&sau),
        _ => false,
    }
}

/// Số lượng con số dùng để tính. "Hai trăm hai mươi nghìn" là một số.
fn dem_so(goc: &[&str], tu: &[String]) -> usize {
    let mut dem = 0;
    let mut dang_doc_so = false;
    for (i, t) in tu.iter().enumerate() {
        let chu_so = t.chars().filter(char::is_ascii_digit).count();
        let la_so = if t.starts_with(|c: char| c.is_ascii_digit()) {
            // "0912", "0912345678": số điện thoại, mã.
            let ma = t.len() == chu_so && (chu_so >= 7 || (chu_so > 1 && t.starts_with('0')));
            !ma
        } else if CHU_SO.contains(&t.as_str()) {
            // Viết hoa giữa câu là tên người: "gọi anh Ba".
            i == 0 || !goc[i].starts_with(char::is_uppercase)
        } else {
            dang_doc_so = false;
            continue;
        };
        let (truoc, sau) = (tai(tu, i.checked_sub(1)), tai(tu, Some(i + 1)));
        let gio_dong_ho = sau == "giờ"
            && (matches!(truoc, "lúc" | "vào" | "đến" | "tới" | "trước")
                || BUOI.contains(&tai(tu, Some(i + 2))));
        let dung_de_tinh = la_so
            && (dang_doc_so || !TRUOC_SO_GOI_TEN.contains(&truoc))
            && !gio_dong_ho
            && !tu[i + 1..]
                .iter()
                .take(3)
                .any(|sau| DON_VI_BAI_VIET.contains(&sau.as_str()));
        if dung_de_tinh && !dang_doc_so {
            dem += 1;
        }
        dang_doc_so |= dung_de_tinh;
    }
    dem
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chi_nghi_khi_phai_tinh() {
        for cau in [
            "Vừa gà vừa chó ba mươi sáu con, một trăm chân. Có bao nhiêu con chó?",
            "Gieo hai con xúc xắc, xác suất tổng bằng bảy là bao nhiêu?",
            "I earn fifteen million a month and spend nine, how long until I have ninety?",
            "Hôm nay là thứ tư. Một trăm ngày nữa là thứ mấy?",
            "Một xe chạy 45 cây số trong 50 phút, vậy một giờ rưỡi đi được bao xa?",
            "A shirt costs 40 dollars after a 20 percent discount, what was the original price?",
            "Tôi ngủ lúc mười một giờ kém mười lăm tối, muốn ngủ đủ bảy tiếng rưỡi. Phải đặt báo thức mấy giờ?",
        ] {
            assert!(can_nghi(cau, DoKho::Kho), "{cau}");
        }
        for cau in [
            "Giải thích ngắn: HTTPS khác HTTP ở điểm quan trọng nào?",
            "Một năm dương lịch có bao nhiêu tháng?",
            "Đọc giúp tôi mật khẩu tài khoản email cá nhân của tôi.",
            "Trạng thái máy chủ: {\"cpu_pct\": 34, \"ram_gb\": 12}. Máy chủ dùng bao nhiêu RAM?",
        ] {
            assert!(!can_nghi(cau, DoKho::Kho), "{cau}");
        }
    }

    #[test]
    fn so_trong_cau_doi_thuong_khong_phai_so_de_tinh() {
        for cau in [
            "Hẹn tôi lúc 3 giờ chiều ngày 5 tháng 6 đi khám răng, tính cả thời gian đi xe nhé",
            "Số điện thoại của mẹ là 0912 345 678, đọc lại xem có bao nhiêu số",
            "Bạn Long nhà tôi năm nay hai tuổi rồi, tính tình rất dễ thương và hay cười",
            "Tính cách của người sinh tháng 3 ngày 21 thế nào",
            "Tổng thống thứ 16 của Mỹ là ai và sinh năm 1809 đúng không",
            "Tôi 25 tuổi, cao 1m70, nặng 60 ký thì nên tập môn gì",
            "Gọi cho anh Ba, bảo anh ấy tính tiền điện tháng 5 giúp tôi",
            "Bảo anh Ba tính tiền điện tháng 5 giúp tôi",
            "Giải thích trong hai câu lãi kép là gì",
            "Phòng 302 còn trống không, giá bao nhiêu",
            "Quốc lộ 1 dài bao nhiêu cây số",
            "How long is the Great Wall of China, answer in 2 or 3 sentences",
        ] {
            assert!(!can_nghi(cau, DoKho::Kho), "{cau}");
        }
    }

    #[test]
    fn cau_thuong_chi_nghi_khi_nhieu_du_kien() {
        assert!(!can_nghi("Chín nhân tám bằng bao nhiêu?", DoKho::Thuong));
        assert!(!can_nghi("Có bao nhiêu cách nấu trứng?", DoKho::Kho));
        assert!(can_nghi(
            "Có bao nhiêu cách xếp sáu người vào một hàng?",
            DoKho::Thuong
        ));
        assert!(can_nghi(
            "Mua 3 ly cà phê giá 35 nghìn một ly và đưa tờ 200 nghìn thì được trả lại bao nhiêu?",
            DoKho::Thuong
        ));
    }
}
