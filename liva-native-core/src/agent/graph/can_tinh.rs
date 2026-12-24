//! Câu nào đáng cho Lyra nghĩ trước khi đáp: câu có số và phải tính.

use super::DoKho;
use super::intent::{has_phrase, has_word, tokenize};

/// Từ chỉ số. Bỏ "một" và "năm": chúng thường là mạo từ và đơn vị thời gian.
#[rustfmt::skip]
const CHU_SO: [&str; 28] = [
    "hai", "ba", "bốn", "sáu", "bảy", "tám", "chín", "mười", "trăm", "nghìn", "ngàn", "triệu", "tỷ",
    "nửa", "rưỡi", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "hundred", "thousand", "half", "twice",
];

const TU_HOI: [&str; 9] = [
    "mấy",
    "tính",
    "lãi",
    "tổng",
    "total",
    "calculate",
    "many",
    "much",
    "long",
];

const CUM_HOI: [&[&str]; 4] = [
    &["bao", "nhiêu"],
    &["bao", "lâu"],
    &["xác", "suất"],
    &["còn", "lại"],
];

/// Câu thường mà dài chừng này từ thì có nhiều dữ kiện, đáp thẳng hay sai.
const DAI_NHIEU_DU_KIEN: usize = 14;

/// Có nên nghĩ ngầm trước khi đáp.
///
/// Dữ liệu dán vào (JSON, bảng) có nhiều số nhưng chỉ cần đọc lại, nên không tính.
pub fn can_nghi(question: &str, do_kho: DoKho) -> bool {
    if question.contains(['{', '<']) {
        return false;
    }
    let tokens = tokenize(question);
    let so = tokens
        .iter()
        .filter(|t| t.starts_with(|c: char| c.is_ascii_digit()) || CHU_SO.contains(&t.as_str()))
        .count();
    let hoi_luong = TU_HOI.iter().any(|t| has_word(&tokens, t))
        || CUM_HOI.iter().any(|c| has_phrase(&tokens, c));
    (so >= 3 || (so >= 1 && hoi_luong))
        && (do_kho == DoKho::Kho || tokens.len() >= DAI_NHIEU_DU_KIEN)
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
    fn cau_thuong_chi_nghi_khi_nhieu_du_kien() {
        assert!(!can_nghi("Chín nhân tám bằng bao nhiêu?", DoKho::Thuong));
        assert!(can_nghi(
            "Mua 3 ly cà phê giá 35 nghìn một ly và đưa tờ 200 nghìn thì được trả lại bao nhiêu?",
            DoKho::Thuong
        ));
    }
}
