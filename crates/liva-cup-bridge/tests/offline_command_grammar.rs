//! Bộ test dữ liệu ngữ pháp Vosk K105/K106 cho `liva_cup_bridge::offline_command`.
//!
//! Đọc toàn bộ danh sách câu và giá trị mong đợi do `sinh_ngu_phap.py` sinh tự động
//! (`tests/data/vosk_ngu_phap_mong_doi.jsonl`, không gõ tay), kiểm tra từng câu theo
//! giới hạn sản phẩm `MIN_TIMER_SECS..=MAX_TIMER_SECS` (`5 s..=24 h`), cùng các cặp bẫy
//! và bộ 60 câu ngoài miền của K105.

use liva_cup_bridge::offline_command::{
    DEFAULT_VOLUME_DELTA, MAX_TIMER_SECS, MIN_TIMER_SECS, OfflineCommand, TimerCommand,
    VolumeCommand, parse_offline_command,
};
use serde::Deserialize;

const GRAMMAR_JSONL: &str = include_str!("data/vosk_ngu_phap_mong_doi.jsonl");
const EXPECTED_SCRIPT_SHA256: &str =
    "15abf3c45bc724a4de7eb1b300b60d4be11a596fcbefa0f4aefc00717863f265";

#[derive(Debug, Deserialize)]
struct GrammarRow {
    cau: String,
    y: String,
    giay: Option<u32>,
    dang: String,
}

fn expected_command_for_row(row: &GrammarRow) -> Option<OfflineCommand> {
    match row.y.as_str() {
        "hoi_gio" => Some(OfflineCommand::GetTime),
        "tang_am_luong" => Some(OfflineCommand::Volume(VolumeCommand::Delta(
            DEFAULT_VOLUME_DELTA,
        ))),
        "giam_am_luong" => Some(OfflineCommand::Volume(VolumeCommand::Delta(
            -DEFAULT_VOLUME_DELTA,
        ))),
        "hen_gio" => {
            let secs = row.giay.expect("dòng hen_gio phải có trường giay");
            if (MIN_TIMER_SECS..=MAX_TIMER_SECS).contains(&secs) {
                Some(OfflineCommand::Timer(TimerCommand::Set {
                    duration_secs: secs,
                }))
            } else {
                None
            }
        }
        other => panic!("ý mong đợi không hợp lệ trong dữ liệu thử: {other:?}"),
    }
}

#[test]
fn vosk_grammar_dataset_has_reproducible_header_and_matches_parser_zero_errors() {
    let mut header_lines = Vec::new();
    let mut rows = Vec::new();

    for (line_no, raw) in GRAMMAR_JSONL.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('#') {
            header_lines.push(trimmed);
            continue;
        }
        let row: GrammarRow = serde_json::from_str(trimmed)
            .unwrap_or_else(|err| panic!("lỗi đọc JSONL dòng {}: {err}", line_no + 1));
        rows.push(row);
    }

    assert!(
        header_lines
            .iter()
            .any(|line| line.contains("sinh_ngu_phap.py") && line.contains("Lệnh sinh")),
        "đầu tệp dữ liệu phải ghi lệnh sinh từ sinh_ngu_phap.py"
    );
    assert!(
        header_lines
            .iter()
            .any(|line| line.contains(EXPECTED_SCRIPT_SHA256)),
        "đầu tệp dữ liệu phải ghi SHA-256 của sinh_ngu_phap.py"
    );
    assert!(
        GRAMMAR_JSONL.len() <= 200 * 1024,
        "tệp dữ liệu phải <= 200 KB (hiện {} byte)",
        GRAMMAR_JSONL.len()
    );
    assert_eq!(rows.len(), 1511, "ngữ pháp K105 phải đủ 1511 câu");

    let mut chuc_in_range = 0usize;
    let mut ham_in_range = 0usize;
    let mut gon_mot_in_range = 0usize;
    let mut out_of_range = 0usize;
    let mut mismatches = Vec::new();

    for row in &rows {
        let expected = expected_command_for_row(row);
        if row.y == "hen_gio" && expected.is_none() {
            out_of_range += 1;
        }
        let form_tag = row.dang.split('|').next().unwrap_or("");
        if expected.is_some() {
            match form_tag {
                "chuc" => chuc_in_range += 1,
                "ham" => ham_in_range += 1,
                "gon_mot" => gon_mot_in_range += 1,
                _ => {}
            }
        }

        let actual = parse_offline_command(&row.cau);
        if actual != expected {
            mismatches.push(format!(
                "[{}] {:?} -> mong đợi {:?}, thực tế {:?}",
                row.dang, row.cau, expected, actual
            ));
        }
    }

    assert_eq!(chuc_in_range, 62, "số câu dạng chục trong biên 5s..=24h");
    assert_eq!(ham_in_range, 68, "số câu dạng hăm trong biên 5s..=24h");
    assert_eq!(
        gon_mot_in_range, 52,
        "số câu dạng nói gọn <x> mốt trong biên 5s..=24h"
    );
    assert_eq!(out_of_range, 480, "số câu ngữ pháp ngoài biên 5s..=24h");

    assert!(
        mismatches.is_empty(),
        "sai {}/{} câu ngữ pháp; 10 ví dụ đầu:\n{}",
        mismatches.len(),
        rows.len(),
        mismatches
            .iter()
            .take(10)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
fn k105_trap_pairs_and_k106_ambiguity_guards_pass() {
    let set = |secs: u32| {
        Some(OfflineCommand::Timer(TimerCommand::Set {
            duration_secs: secs,
        }))
    };

    // Đủ 12 câu bẫy K105
    let k105_traps: &[(&str, Option<OfflineCommand>)] = &[
        ("hẹn giờ năm phút", set(300)),
        ("năm nay", None),
        ("hẹn giờ sáu mươi giây", set(60)),
        ("hẹn giờ sau mười giây", set(10)),
        ("hẹn giờ mười lăm phút", set(900)),
        ("hẹn giờ năm mươi phút", set(3000)),
        ("mười lăm", None),
        ("năm mươi", None),
        ("hẹn giờ sau sáu mươi giây", set(60)),
        ("hẹn giờ sau mười giây", set(10)),
        ("hẹn giờ sáu giây", set(6)),
        ("hẹn giờ sau sáu giây", set(6)),
    ];
    for &(utterance, expected) in k105_traps {
        assert_eq!(
            parse_offline_command(utterance),
            expected,
            "câu bẫy K105: {utterance:?}"
        );
    }

    // Chốt chặn mơ hồ riêng cho 3 dạng số K106 ("chục", "hăm", "<x> mốt")
    let rejected_ambiguous = [
        // "năm mốt" ngoài ngữ cảnh lệnh có đơn vị thời gian phải trả None
        "năm mốt",
        "hẹn năm mốt",
        "hẹn giờ năm mốt",
        "hẹn gặp lại năm mốt",
        // Phân biệt "mốt" (sắc) với "một" (nặng) / không dấu ở dạng nói gọn
        "hẹn giờ hai một giây",
        "hẹn giờ năm một giây",
        "hen gio hai mot giay",
        "hen gio nam mot giay",
        // "mốt" không bao giờ đứng lẻ hoặc sau "mười" / "linh" / làm hàng chục
        "hẹn giờ mốt phút",
        "hẹn giờ mốt giây",
        "hẹn giờ sau mốt phút",
        "hẹn giờ mười mốt phút",
        "hẹn giờ một trăm linh mốt giây",
        "hẹn giờ mốt chục giây",
        "hẹn giờ một mốt giây",
        "hẹn giờ không mốt giây",
        // "chục" không đứng lẻ, không đi với 0, không nối thêm chữ số đơn vị
        "hẹn giờ chục phút",
        "hẹn giờ sau chục phút",
        "hẹn giờ không chục giây",
        "hẹn giờ hai chục năm giây",
        // "hăm" không đứng lẻ (chặn đồng âm bỏ dấu & câu lỗi vòng lặp từ Vosk)
        "hẹn giờ hăm phút",
        "hẹn sau hăm phút",
        "hẹn giờ hăm không giây",
        // NFD "sấu" (dấu mũ + sắc) không bị nhận nhầm thành "sáu"
        "hẹn giờ sa\u{0302}\u{0301}u phút",
    ];
    for utterance in rejected_ambiguous {
        assert_eq!(
            parse_offline_command(utterance),
            None,
            "phải từ chối câu mơ hồ/sai luật số: {utterance:?}"
        );
    }

    // Dạng tổ hợp NFD / hoa cho "mốt", "sáu", "hăm", "chục"
    assert_eq!(
        parse_offline_command("hẹn giờ sa\u{0301}u mo\u{0302}\u{0301}t giây"),
        set(61)
    );
    assert_eq!(
        parse_offline_command("HẸN GIỜ HĂM MO\u{0302}\u{0301}T GIÂY"),
        set(21)
    );
    assert_eq!(parse_offline_command("hẹn giờ sau sáu chục giây"), set(60));
    assert_eq!(
        parse_offline_command("đặt âm lượng năm mốt phần trăm"),
        Some(OfflineCommand::Volume(VolumeCommand::SetPercent(51)))
    );
    assert_eq!(
        parse_offline_command("đặt âm lượng hăm lăm"),
        Some(OfflineCommand::Volume(VolumeCommand::SetPercent(25)))
    );
    assert_eq!(
        parse_offline_command("đặt âm lượng ba chục"),
        Some(OfflineCommand::Volume(VolumeCommand::SetPercent(30)))
    );
}

#[test]
fn k105_out_of_domain_60_utterances_return_none() {
    let ngoai_mien = [
        "năm nay",
        "sau này",
        "hẹn gặp lại",
        "hẹn gặp lại bạn nhé",
        "mở nhạc đi",
        "tắt đèn phòng khách",
        "hôm nay trời đẹp quá",
        "tôi năm nay hai mươi tuổi",
        "sáu giờ sáng mai",
        "anh ấy về sau năm giờ",
        "mười lăm người đã đến",
        "năm mươi nghìn đồng",
        "giờ mình đi đâu",
        "cho tôi một cốc cà phê",
        "bạn tên là gì",
        "kể chuyện cười đi",
        "thời tiết hôm nay thế nào",
        "phát bài hát mới nhất",
        "gọi điện cho mẹ",
        "đọc tin tức buổi sáng",
        "mình đói bụng rồi",
        "chúc ngủ ngon",
        "cảm ơn bạn nhiều",
        "xin chào",
        "tạm biệt",
        "học tiếng anh mỗi ngày",
        "giá xăng tăng rồi",
        "nhiệt độ giảm mạnh",
        "chiếc xe màu đỏ",
        "con mèo đang ngủ",
        "ba mẹ đi làm",
        "em bé khóc to quá",
        "tiếng chim hót buổi sáng",
        "đồng hồ treo tường bị hỏng",
        "phút cuối trận đấu",
        "giây phút hạnh phúc",
        "hẹn hò cuối tuần",
        "sau giờ học đi chơi",
        "chín giờ tối nay họp",
        "bảy ngày một tuần",
        "tám con gà trong sân",
        "hai mươi tư giờ mỗi ngày",
        "một trăm phần trăm",
        "trời mưa to lắm",
        "đi ngủ sớm đi",
        "mai là thứ mấy",
        "bật quạt lên",
        "nước sôi rồi",
        "lấy giúp mình cái điện thoại",
        "âm nhạc thật tuyệt",
        "nhỏ ơi lại đây",
        "to gan thật",
        "tăng ca tối nay",
        "giảm cân khó quá",
        "tiền điện tháng này",
        "năm phút nữa mình tới",
        "hẹn em sáu giờ",
        "mười giây quảng cáo",
        "vặn vòi nước",
        "xem phim hoạt hình",
    ];
    assert_eq!(ngoai_mien.len(), 60);
    for utterance in ngoai_mien {
        assert_eq!(
            parse_offline_command(utterance),
            None,
            "câu ngoài miền K105 phải trả None: {utterance:?}"
        );
    }
}
