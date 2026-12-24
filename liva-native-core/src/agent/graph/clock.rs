//! Model không tự biết giờ. Câu nào hỏi giờ hay ngày thì gắn một dòng đồng hồ máy cạnh ký ức của
//! lượt đó, nên tiền tố prompt (và KV cache) không đổi.

const ASKS: [&str; 18] = [
    "mấy giờ",
    "giờ rồi",
    "bây giờ là",
    "giờ hiện tại",
    "hôm nay",
    "ngày mấy",
    "ngày bao nhiêu",
    "thứ mấy",
    "mùng mấy",
    "tháng mấy",
    "năm nay",
    "năm bao nhiêu",
    "what time",
    "the time",
    "what day",
    "what date",
    "the date",
    "today",
];
const WEEKDAYS: [&str; 7] = [
    "Chủ nhật",
    "thứ Hai",
    "thứ Ba",
    "thứ Tư",
    "thứ Năm",
    "thứ Sáu",
    "thứ Bảy",
];

fn asks_clock(text: &str) -> bool {
    let text = text.to_lowercase();
    ASKS.iter().any(|ask| text.contains(ask))
}

/// Dòng đồng hồ theo giờ máy, hoặc `None` khi câu không hỏi giờ, ngày.
pub fn clock_line(text: &str) -> Option<String> {
    if !asks_clock(text) {
        return None;
    }
    // SQLite đã đọc múi giờ của máy ở mọi hệ điều hành (`db/reports.rs` cũng dùng cách này).
    let now: String = rusqlite::Connection::open_in_memory()
        .and_then(|db| {
            db.query_row(
                "SELECT strftime('%H:%M|%w|%d/%m/%Y', 'now', 'localtime')",
                [],
                |row| row.get(0),
            )
        })
        .ok()?;
    let mut parts = now.split('|');
    let (time, weekday, date) = (parts.next()?, parts.next()?, parts.next()?);
    let weekday = WEEKDAYS.get(weekday.parse::<usize>().ok()?)?;
    Some(format!(
        "Đồng hồ máy, đúng lúc này: {time}, {weekday}, ngày {date}."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hoi_gio_hoi_ngay_thi_co_dong_ho() {
        for text in [
            "Bây giờ là mấy giờ?",
            "Hôm nay thứ mấy",
            "What time is it?",
            "Mấy giờ rồi",
        ] {
            let line = clock_line(text).unwrap();
            assert!(WEEKDAYS.iter().any(|day| line.contains(day)), "{line}");
            assert!(line.contains(':') && line.contains("/20"), "{line}");
        }
    }

    #[test]
    fn cau_khac_thi_khong() {
        for text in ["Kể cho tôi một câu chuyện ngắn", "hôm qua tôi nói gì", ""] {
            assert_eq!(clock_line(text), None, "{text}");
        }
    }
}
