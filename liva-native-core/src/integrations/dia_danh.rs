//! Địa danh Việt Nam hay hỏi thời tiết, kèm toạ độ.
//!
//! Tra tên qua Open-Meteo rồi lấy kết quả đầu là sai với nhiều địa danh Việt Nam (đo 23/12/2026):
//! "sài gòn" ra Hồng Kông, "sapa" ra Romania, "lâm đồng" ra một nơi ở Hải Phòng, "tphcm" không thấy.
//! Lọc `countryCode=VN` không đủ vì nhiều làng trùng tên tỉnh.
//!
//! Toạ độ lấy từ chính API đó ngày 23/12/2026, chọn đô thị đông dân nhất đúng tỉnh. Hai chỗ chọn tay:
//! Ninh Bình (API ghi tên mới là Hoa Lư) và Tam Đảo (thị trấn trên núi, cao 943 m, thay vì huyện lỵ
//! 51 m dưới chân núi).

use crate::wake::normalize_for_match;
use std::collections::HashMap;
use std::sync::LazyLock;

/// (tỉnh, nơi tra, vĩ độ, kinh độ, bí danh đã bỏ dấu). Tỉnh để trống khi trùng tên nơi tra. Có cả tên
/// tỉnh trước sáp nhập 2025 vì người dùng vẫn hỏi bằng tên cũ.
type DiaDanh = (
    &'static str,
    &'static str,
    f64,
    f64,
    &'static [&'static str],
);

#[rustfmt::skip]
const DIA_DANH: [DiaDanh; 80] = [
    ("An Giang", "Long Xuyên", 10.38639, 105.43518, &[]),
    ("Bà Rịa - Vũng Tàu", "Vũng Tàu", 10.34599, 107.08426, &[]),
    ("", "Bắc Giang", 21.27307, 106.1946, &[]),
    ("", "Bắc Kạn", 22.14701, 105.83481, &[]),
    ("", "Bạc Liêu", 9.29414, 105.72776, &[]),
    ("", "Bắc Ninh", 21.18608, 106.07631, &[]),
    ("", "Bến Tre", 10.24147, 106.37585, &[]),
    ("Bình Định", "Quy Nhơn", 13.77648, 109.22367, &[]),
    ("Bình Dương", "Thủ Dầu Một", 10.9804, 106.6519, &[]),
    ("Bình Phước", "Đồng Xoài", 11.53495, 106.88324, &[]),
    ("Bình Thuận", "Phan Thiết", 10.92889, 108.10208, &[]),
    ("", "Cà Mau", 9.17682, 105.15242, &[]),
    ("", "Cao Bằng", 22.66568, 106.25786, &[]),
    ("Đắk Lắk", "Buôn Ma Thuột", 12.66747, 108.03775, &["buon me thuot", "ban me thuot", "daklak", "dac lac"]),
    ("Đắk Nông", "Gia Nghĩa", 12.00423, 107.69074, &["dac nong"]),
    ("Điện Biên", "Điện Biên Phủ", 21.38602, 103.02301, &[]),
    ("Đồng Nai", "Biên Hòa", 10.94469, 106.82432, &[]),
    ("Đồng Tháp", "Cao Lãnh", 10.46017, 105.63294, &[]),
    ("Gia Lai", "Pleiku", 13.98333, 108.0, &["play cu", "plei cu"]),
    ("", "Hà Giang", 22.82333, 104.98357, &[]),
    ("Hà Nam", "Phủ Lý", 20.54531, 105.91221, &[]),
    ("", "Hà Tĩnh", 18.34282, 105.90569, &[]),
    ("", "Hải Dương", 20.94099, 106.33302, &[]),
    ("Hậu Giang", "Vị Thanh", 9.78449, 105.47012, &[]),
    ("", "Hòa Bình", 20.81717, 105.33759, &[]),
    ("", "Hưng Yên", 20.64637, 106.05112, &[]),
    ("Khánh Hòa", "Nha Trang", 12.24507, 109.19432, &[]),
    ("Kiên Giang", "Rạch Giá", 10.01245, 105.08091, &[]),
    ("", "Kon Tum", 14.35451, 108.00759, &["kontum"]),
    ("", "Lai Châu", 22.39644, 103.45824, &[]),
    ("Lâm Đồng", "Đà Lạt", 11.94646, 108.44193, &[]),
    ("", "Lạng Sơn", 21.85264, 106.76101, &[]),
    ("", "Lào Cai", 22.48556, 103.97066, &[]),
    ("Long An", "Tân An", 10.53589, 106.41366, &[]),
    ("", "Nam Định", 20.43389, 106.17729, &[]),
    ("Nghệ An", "Vinh", 18.67337, 105.69232, &[]),
    ("", "Ninh Bình", 20.25809, 105.97965, &[]),
    ("Ninh Thuận", "Phan Rang-Tháp Chàm", 11.56432, 108.98858, &["phan rang"]),
    ("Phú Thọ", "Việt Trì", 21.32274, 105.40198, &[]),
    ("Phú Yên", "Tuy Hòa", 13.09546, 109.32094, &[]),
    ("Quảng Bình", "Đồng Hới", 17.46885, 106.62226, &[]),
    ("Quảng Nam", "Tam Kỳ", 15.57364, 108.47403, &[]),
    ("", "Quảng Ngãi", 15.12047, 108.79232, &[]),
    ("Quảng Ninh", "Hạ Long", 20.95045, 107.07336, &[]),
    ("Quảng Trị", "Đông Hà", 16.81625, 107.10031, &[]),
    ("", "Sóc Trăng", 9.59995, 105.97193, &[]),
    ("", "Sơn La", 21.3256, 103.91882, &[]),
    ("", "Tây Ninh", 11.31004, 106.09828, &[]),
    ("", "Thái Bình", 20.45, 106.34002, &[]),
    ("", "Thái Nguyên", 21.59422, 105.84817, &[]),
    ("", "Thanh Hóa", 19.8, 105.76667, &[]),
    ("Tiền Giang", "Mỹ Tho", 10.36004, 106.35996, &[]),
    ("", "Trà Vinh", 9.94719, 106.34225, &[]),
    ("", "Tuyên Quang", 21.82356, 105.21424, &[]),
    ("", "Vĩnh Long", 10.25369, 105.9722, &[]),
    ("Vĩnh Phúc", "Vĩnh Yên", 21.30891, 105.60489, &[]),
    ("", "Yên Bái", 21.72288, 104.9113, &[]),
    ("", "Hà Nội", 21.0245, 105.84117, &["hanoi"]),
    ("", "Hồ Chí Minh", 10.82302, 106.62965, &["hcm", "tphcm", "hcmc", "sai gon", "saigon", "ho chi minh city"]),
    ("", "Đà Nẵng", 16.06778, 108.22083, &["danang"]),
    ("", "Hải Phòng", 20.86481, 106.68345, &[]),
    ("", "Cần Thơ", 10.03711, 105.78825, &[]),
    ("", "Huế", 16.4619, 107.59546, &["thua thien hue"]),
    ("", "Bà Rịa", 10.49626, 107.1685, &[]),
    ("", "Mũi Né", 10.93314, 108.28327, &[]),
    ("", "Hội An", 15.87944, 108.335, &[]),
    ("", "Tam Đảo", 21.457, 105.645, &[]),
    ("", "Sa Pa", 22.34023, 103.84415, &["sapa"]),
    ("", "Cát Bà", 20.72779, 107.04819, &[]),
    ("", "Đồ Sơn", 20.71361, 106.78944, &[]),
    ("", "Phú Quốc", 10.22409, 103.97156, &[]),
    ("", "Côn Đảo", 8.70287, 106.64892, &[]),
    ("", "Lý Sơn", 15.37198, 109.11891, &[]),
    ("", "Mộc Châu", 20.85199, 104.62177, &[]),
    ("", "Thủ Đức", 10.84863, 106.77209, &[]),
    ("", "Châu Đốc", 10.7, 105.11667, &[]),
    ("", "Hà Tiên", 10.3831, 104.48753, &[]),
    ("", "Bảo Lộc", 11.54798, 107.80772, &[]),
    ("", "Cam Ranh", 11.92144, 109.15913, &[]),
    ("", "Đồng Văn", 23.27841, 105.36291, &[]),
];

/// Bỏ dấu, viết thường, bỏ phần sau dấu phẩy ("Hà Nội, Việt Nam") và cấp hành chính đứng trước.
pub(super) fn khoa(ten: &str) -> String {
    let ten = ten.split(',').next().unwrap_or(ten).replace('Ð', "Đ");
    let k = normalize_for_match(&ten);
    // "Quận 1" giữ nguyên: bỏ "quận" thì chỉ còn con số.
    [
        "thanh pho ",
        "tp ",
        "tinh ",
        "huyen ",
        "quan ",
        "thi xa ",
        "thi tran ",
    ]
    .iter()
    .find_map(|cap| k.strip_prefix(cap))
    .filter(|con| con.starts_with(char::is_alphabetic))
    .unwrap_or(&k)
    .to_string()
}

/// Tên để hỏi API: bỏ cấp hành chính và tỉnh đứng sau dấu phẩy, giữ nguyên dấu.
pub(super) fn ten_de_tra(ten: &str) -> &str {
    let dau = ten.split(',').next().unwrap_or(ten).trim();
    let tu = tach_tu(dau);
    let giu = tach_tu(&khoa(dau)).len();
    tu.len()
        .checked_sub(giu)
        .and_then(|i| tu.get(i))
        .map_or(dau, |(vi_tri, _)| &dau[*vi_tri..])
}

/// Các từ trong câu, kèm vị trí byte.
pub(crate) fn tach_tu(cau: &str) -> Vec<(usize, &str)> {
    cau.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| (t.as_ptr() as usize - cau.as_ptr() as usize, t))
        .collect()
}

/// Tách thanh khỏi âm tiết, để "hoà" và "hòa" là một còn "vinh" và "vịnh" là hai.
fn tach_thanh(tu: &str) -> (String, usize) {
    const HANG: [&str; 12] = [
        "aàáảãạ",
        "ăằắẳẵặ",
        "âầấẩẫậ",
        "eèéẻẽẹ",
        "êềếểễệ",
        "iìíỉĩị",
        "oòóỏõọ",
        "ôồốổỗộ",
        "ơờớởỡợ",
        "uùúủũụ",
        "ưừứửữự",
        "yỳýỷỹỵ",
    ];
    let mut thanh = 0;
    let goc = tu
        .replace('Ð', "Đ")
        .to_lowercase()
        .chars()
        .map(|c| {
            for hang in HANG {
                if let Some(i) = hang.chars().position(|h| h == c) {
                    thanh = thanh.max(i);
                    return hang.chars().next().unwrap_or(c);
                }
            }
            c
        })
        .collect();
    (goc, thanh)
}

/// Tên nơi cũng là từ thường hoặc tên người: chỉ nhận khi vị trí trong câu cho thấy là nơi chốn.
const TRUNG_TU_THUONG: [&str; 3] = ["vinh", "hoa binh", "thai binh"];

/// Một tên trong bảng, đã chuẩn hoá sẵn từng từ.
struct TenSan {
    khong_dau: Vec<String>,
    thanh: Vec<(String, usize)>,
    la_bi_danh: bool,
}

/// Tên theo từ đầu đã bỏ dấu. Hàm dò chạy ở mỗi câu hỏi thời tiết, chuẩn hoá lại cả bảng ở từng từ thì
/// mất hơn 1 ms (bản debug).
static TEN_THEO_TU_DAU: LazyLock<HashMap<String, Vec<TenSan>>> = LazyLock::new(|| {
    let mut bang: HashMap<String, Vec<TenSan>> = HashMap::new();
    for &(tinh, noi, _, _, bi_danh) in &DIA_DANH {
        for (ten, la_bi_danh) in [(tinh, false), (noi, false)]
            .into_iter()
            .chain(bi_danh.iter().map(|b| (*b, true)))
        {
            let tu = tach_tu(ten);
            let khong_dau: Vec<String> = tu.iter().map(|(_, t)| normalize_for_match(t)).collect();
            if let Some(dau) = khong_dau.first() {
                bang.entry(dau.clone()).or_default().push(TenSan {
                    thanh: tu.iter().map(|(_, t)| tach_thanh(t)).collect(),
                    khong_dau,
                    la_bi_danh,
                });
            }
        }
    }
    bang
});

/// Vị trí byte của mọi địa danh trong bảng có mặt trong câu, mỗi chỗ lấy tên dài nhất.
///
/// STT hay nghe nhầm chữ đứng trước tên ("ở Đà Nẵng" thành "tổ Đà Nẵng"), nên tìm chính cái tên thay
/// vì dựa vào giới từ.
pub(crate) fn tim_trong_cau(cau: &str) -> Vec<std::ops::Range<usize>> {
    let tu = tach_tu(cau);
    let khong_dau: Vec<String> = tu.iter().map(|(_, t)| normalize_for_match(t)).collect();
    let thuong: Vec<String> = tu.iter().map(|(_, t)| t.to_lowercase()).collect();
    let khop = |i: usize, ten: &TenSan| -> Option<usize> {
        let n = ten.khong_dau.len();
        let doan = tu.get(i..i + n)?;
        if ten.khong_dau[..] != khong_dau[i..i + n] {
            return None;
        }
        let dung_dau = ten
            .thanh
            .iter()
            .zip(doan)
            .all(|(a, (_, b))| *a == tach_thanh(b));
        let viet_hoa = doan.iter().all(|(_, t)| t.starts_with(char::is_uppercase));
        let chac = ten.la_bi_danh
            || dung_dau
            || doan.iter().all(|(_, t)| t.is_ascii())
            || (n > 1 && viet_hoa);
        if !chac {
            return None;
        }
        // Tên người: "Khánh Hoà ơi", "anh Thái Nguyên hỏi".
        let ke = thuong.get(i + n).map(String::as_str);
        let xung_ho = i > 0
            && matches!(
                thuong[i - 1].as_str(),
                "anh" | "chị" | "bạn" | "em" | "cô" | "chú" | "bác" | "ông" | "bà"
            );
        if ke == Some("ơi") || (xung_ho && matches!(ke, Some("hỏi" | "nói" | "bảo" | "nhờ")))
        {
            return None;
        }
        if TRUNG_TU_THUONG.contains(&khong_dau[i..i + n].join(" ").as_str()) {
            let truoc = i.checked_sub(1).map(|j| thuong[j].as_str());
            let noi_chon = matches!(
                truoc,
                Some("ở" | "tại" | "tiết" | "phố" | "tỉnh" | "tổ" | "trời")
            );
            let di_chuyen = matches!(
                truoc,
                None | Some(
                    "đi" | "vào" | "ra" | "về" | "tới" | "đến" | "và" | "hay" | "nay" | "mai"
                )
            );
            if ke == Some("à") || !(noi_chon || (viet_hoa && di_chuyen)) {
                return None;
            }
        }
        Some(n)
    };
    let mut thay = Vec::new();
    let mut i = 0;
    while i < tu.len() {
        let dai = TEN_THEO_TU_DAU
            .get(&khong_dau[i])
            .and_then(|ds| ds.iter().filter_map(|ten| khop(i, ten)).max());
        // "Đường Điện Biên Phủ" là tên đường.
        if let Some(n) = dai
            && (i == 0 || thuong[i - 1] != "đường")
        {
            let (cuoi, t) = tu[i + n - 1];
            thay.push(tu[i].0..cuoi + t.len());
        }
        i += dai.unwrap_or(1);
    }
    thay
}

/// Khoá của [`tra`]: nơi tra, tỉnh và bí danh.
static NOI_THEO_KHOA: LazyLock<HashMap<String, (f64, f64, String)>> = LazyLock::new(|| {
    let mut bang = HashMap::new();
    for &(tinh, noi, lat, lon, bi_danh) in &DIA_DANH {
        let mut them = |k: String, nhan: String| {
            bang.entry(k).or_insert((lat, lon, nhan));
        };
        them(khoa(noi), noi.to_string());
        if !tinh.is_empty() {
            them(khoa(tinh), format!("{noi}, {tinh}"));
        }
        for b in bi_danh {
            them(b.to_string(), noi.to_string());
        }
    }
    bang
});

/// Toạ độ và tên để đọc lên. Hỏi cả tỉnh thì ghi rõ thành phố đã tra: "Đà Lạt, Lâm Đồng".
pub(crate) fn tra(ten: &str) -> Option<(f64, f64, String)> {
    NOI_THEO_KHOA.get(&khoa(ten)).cloned()
}

/// Tên nước ngoài viết theo tiếng Việt mà Open-Meteo không biết hoặc hiểu nhầm.
pub(super) fn ten_quoc_te(ten: &str) -> Option<&'static str> {
    match khoa(ten).as_str() {
        "bang coc" => Some("Bangkok"),
        "vieng chan" => Some("Vientiane"),
        _ => None,
    }
}

/// Chọn kết quả tra tên: ưu tiên nơi ở Việt Nam đúng tên, trừ khi kết quả đầu là thành phố nước ngoài
/// từ một triệu dân ("Bắc Kinh" cũng là một làng ở Hà Tĩnh).
pub(super) fn chon<'a>(
    ten: &str,
    ket_qua: &'a [serde_json::Value],
) -> Option<&'a serde_json::Value> {
    let dan = |h: &serde_json::Value| h["population"].as_u64().unwrap_or(0);
    let o_vn = |h: &serde_json::Value| h["country_code"] == "VN";
    let dau = ket_qua.first()?;
    if !o_vn(dau) && dan(dau) >= 1_000_000 {
        return Some(dau);
    }
    let k = khoa(ten);
    // Đúng cả dấu đứng trước: "Mai Châu" (Phú Thọ) khác "Mai Chầu" (Hà Nội).
    let thuong = |n: &str| n.replace('Ð', "Đ").to_lowercase();
    let dung_dau = |h: &serde_json::Value| {
        h["name"]
            .as_str()
            .is_some_and(|n| thuong(n) == thuong(ten.trim()))
    };
    let do_thi = |h: &serde_json::Value| {
        h["feature_code"]
            .as_str()
            .is_some_and(|c| c.starts_with("PPLA") || c == "PPLC")
    };
    ket_qua
        .iter()
        .rev() // `max_by_key` lấy phần tử cuối khi bằng nhau; đảo để giữ thứ tự của API
        .filter(|h| o_vn(h) && h["name"].as_str().is_some_and(|n| khoa(n) == k))
        .max_by_key(|h| (dung_dau(h), do_thi(h), dan(h)))
        .or(Some(dau))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ten_de_tra_bo_cap_hanh_chinh_va_tinh() {
        for (hoi, tra) in [
            ("huyện Mai Châu", "Mai Châu"),
            ("Mai Châu, Hoà Bình", "Mai Châu"),
            ("thị trấn Mèo Vạc", "Mèo Vạc"),
            ("Quận 1", "Quận 1"),
            ("Tokyo", "Tokyo"),
            ("", ""),
        ] {
            assert_eq!(ten_de_tra(hoi), tra, "{hoi}");
        }
    }

    #[test]
    fn tra_dung_noi_cho_ten_tinh_bi_danh_va_ten_khong_dau() {
        for (hoi, nhan) in [
            ("sài gòn", "Hồ Chí Minh"),
            ("TP.HCM", "Hồ Chí Minh"),
            ("tphcm", "Hồ Chí Minh"),
            ("thành phố Hồ Chí Minh", "Hồ Chí Minh"),
            ("sapa", "Sa Pa"),
            ("ha noi", "Hà Nội"),
            ("Hà Nội, Việt Nam", "Hà Nội"),
            ("tỉnh lâm đồng", "Đà Lạt, Lâm Đồng"),
            ("đà lạt", "Đà Lạt"),
            ("quảng ninh", "Hạ Long, Quảng Ninh"),
            ("Đắk Lắk", "Buôn Ma Thuột, Đắk Lắk"),
            ("đắc lắc", "Buôn Ma Thuột"),
            ("bà rịa vũng tàu", "Vũng Tàu, Bà Rịa - Vũng Tàu"),
            ("Bình Dương", "Thủ Dầu Một, Bình Dương"),
            ("Ninh Bình", "Ninh Bình"),
        ] {
            assert_eq!(tra(hoi).map(|t| t.2).as_deref(), Some(nhan), "câu: {hoi}");
        }
        assert!(tra("Tokyo").is_none());
        assert!(tra("Củ Chi").is_none());
    }

    #[test]
    fn bang_khong_trung_khoa_va_toa_do_deu_o_viet_nam() {
        let mut da_co = std::collections::HashMap::new();
        for &(tinh, noi, lat, lon, bi_danh) in &DIA_DANH {
            assert!(
                (8.0..23.5).contains(&lat) && (102.0..110.0).contains(&lon),
                "{noi}"
            );
            let mut khoa_dong = vec![khoa(noi)];
            khoa_dong.extend((!tinh.is_empty()).then(|| khoa(tinh)));
            khoa_dong.extend(bi_danh.iter().map(|b| b.to_string()));
            for k in khoa_dong {
                if let Some(cu) = da_co.insert(k.clone(), noi) {
                    panic!("khoá '{k}' trùng ở {cu} và {noi}");
                }
            }
        }
    }

    #[test]
    fn uu_tien_noi_o_viet_nam_nhung_khong_lan_voi_thanh_pho_lon_nuoc_ngoai() {
        let noi = |ten: &str, nuoc: &str, ma: &str, dan: u64, lat: f64| json!({"name": ten, "country_code": nuoc, "feature_code": ma, "population": dan, "latitude": lat});
        let bac_kinh = [
            noi("Bắc Kinh", "CN", "PPLC", 18_960_744, 39.9),
            noi("Bắc Kinh", "VN", "PPL", 0, 18.4),
        ];
        assert_eq!(chon("Bắc Kinh", &bac_kinh).unwrap()["latitude"], 39.9);
        let mai_chau = [
            noi("Mai Châu", "CN", "PPLA2", 992_351, 24.3),
            noi("Mai Chầu", "VN", "PPL", 0, 21.1),
            noi("Mai Châu", "VN", "PPL", 0, 20.7),
        ];
        assert_eq!(chon("mai châu", &mai_chau).unwrap()["latitude"], 20.7);
        let bac_ha = [
            noi("Bắc Hà", "VN", "PPL", 0, 17.9),
            noi("Bắc Hà", "VN", "PPLA2", 0, 22.5),
        ];
        assert_eq!(chon("Bắc Hà", &bac_ha).unwrap()["latitude"], 22.5);
        let nho = [noi("Ghent", "BE", "PPLA", 231_493, 51.0)];
        assert_eq!(chon("Gent", &nho).unwrap()["latitude"], 51.0);
        assert!(chon("abc", &[]).is_none());
    }
}
