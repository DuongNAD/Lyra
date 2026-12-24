//! Tool thời tiết — nguồn duy nhất đi ra Internet trong catalog tool.
//!
//! # Vì sao một tool ĐÁM MÂY lại nằm trong một sản phẩm offline-first
//!
//! LIVA chạy hoàn toàn cục bộ, và mọi thứ đi ra Internet là **ngoại lệ cần lý
//! do**, không phải mặc định. Lý do ở đây: thời tiết là dữ liệu *thay đổi theo
//! giờ và theo vị trí* — không model cục bộ nào biết được, và không cách nào
//! đóng gói sẵn. Đây đúng loại việc mà một tool tồn tại để làm.
//!
//! Ba ràng buộc bù lại cho ngoại lệ đó, cả ba đều bắt buộc:
//!
//! 1. **Không khoá API, không đăng ký, không định danh người dùng.** Dùng
//!    Open-Meteo — gửi đi đúng một toạ độ, không kèm gì khác. Một API cần khoá
//!    sẽ buộc người dùng tạo tài khoản, và khoá đó thành một bí mật nữa phải
//!    quản; một API miễn phí đổi lấy telemetry thì còn tệ hơn.
//! 2. **Hỏng thì phải NÓI RÕ là mất mạng**, không được im lặng hay treo. Người
//!    dùng LIVA có thể đang offline hoàn toàn — đó là kịch bản BÌNH THƯỜNG của
//!    sản phẩm này, không phải sự cố.
//! 3. **Hạn chờ cứng.** Một tool treo sẽ kéo theo cả lượt chat, và bài học
//!    `smart_home` trong dự án này là fail-closed nhanh hơn fail-silent chậm.

use super::dia_danh;
pub use liva_core_types::WeatherArgs;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Hạn chờ mỗi lượt gọi mạng. Ngắn có chủ đích: nếu máy đang offline thì
/// `reqwest` thường lỗi ngay, còn mạng chậm tới mức quá ngưỡng này thì việc
/// đúng là trả lời "không lấy được" chứ không bắt người dùng chờ.
const HAN_CHO: Duration = Duration::from_secs(6);

/// Mã thời tiết WMO → mô tả tiếng Việt.
///
/// Chỉ gom nhóm, không dịch đủ 100 mã: người dùng hỏi "hôm nay thế nào" cần
/// biết *có mưa không, nóng hay lạnh*, không cần phân biệt "mưa phùn nhẹ" với
/// "mưa phùn vừa". Mã lạ rơi về một câu trung tính thay vì để trống.
fn mo_ta_wmo(ma: i64) -> &'static str {
    match ma {
        0 => "trời quang",
        1..=3 => "có mây",
        45 | 48 => "sương mù",
        51..=57 => "mưa phùn",
        61..=67 => "mưa",
        71..=77 => "tuyết",
        80..=82 => "mưa rào",
        85 | 86 => "mưa tuyết",
        95..=99 => "dông",
        _ => "không rõ dạng thời tiết",
    }
}

/// Mã thời tiết WMO → kiểu nền dưới chân nhân vật (`liva-ui/src/utils/avatarGroundPatch.ts`).
/// Mã lạ trả `None` để giao diện quay về nền theo giờ máy, không đoán.
fn kieu_nen(ma: i64) -> Option<&'static str> {
    match ma {
        0 | 1 => Some("clear"),
        2 | 3 => Some("cloudy"),
        45 | 48 => Some("fog"),
        51..=67 | 80..=82 => Some("rain"),
        71..=77 | 85 | 86 => Some("snow"),
        95..=99 => Some("storm"),
        _ => None,
    }
}

/// Kết quả còn mới thì dùng lại, không gọi mạng.
const NEN_CON_MOI: Duration = Duration::from_secs(25 * 60);
/// Quá mức này thì coi như không biết thời tiết.
const NEN_HET_HAN: Duration = Duration::from_secs(2 * 60 * 60);
/// Khoảng cách tối thiểu giữa hai lần gọi, kể cả khi lần trước hỏng (máy offline).
const NEN_CHO_THU_LAI: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Copy, PartialEq)]
struct ThoiTiet {
    nhiet: f64,
    am: Option<f64>,
    ma: i64,
    ban_ngay: bool,
}

#[derive(Debug, Default)]
struct BoNhoNen {
    gan_nhat: Option<(Instant, ThoiTiet)>,
    lan_goi: Option<Instant>,
}

static BO_NHO_NEN: Mutex<BoNhoNen> = Mutex::new(BoNhoNen {
    gan_nhat: None,
    lan_goi: None,
});

impl BoNhoNen {
    fn nen_goi_mang(&self, luc: Instant) -> bool {
        let qua = |moc: Instant, han: Duration| luc.saturating_duration_since(moc) >= han;
        self.gan_nhat.is_none_or(|(moc, _)| qua(moc, NEN_CON_MOI))
            && self.lan_goi.is_none_or(|moc| qua(moc, NEN_CHO_THU_LAI))
    }

    fn tra_loi(&self, luc: Instant) -> serde_json::Value {
        let con_han = self
            .gan_nhat
            .filter(|(moc, _)| luc.saturating_duration_since(*moc) < NEN_HET_HAN)
            .and_then(|(_, tt)| kieu_nen(tt.ma).map(|kieu| (kieu, tt)));
        match con_han {
            Some((kieu, tt)) => serde_json::json!({
                "available": true,
                "kind": kieu,
                "isDay": tt.ban_ngay,
                "temperatureC": tt.nhiet,
            }),
            None => serde_json::json!({ "available": false }),
        }
    }
}

fn bo_nho_nen() -> std::sync::MutexGuard<'static, BoNhoNen> {
    BO_NHO_NEN.lock().unwrap_or_else(|e| e.into_inner())
}

/// Lệnh `weather:current`: dạng thời tiết để vẽ nền dưới chân nhân vật.
///
/// `refresh = false` **không bao giờ** ra mạng: chỉ đọc lại kết quả của lần gọi trước, kể cả lần
/// người dùng tự hỏi qua `get_weather`. `refresh = true` chỉ được gửi khi người dùng đã bật nền
/// "Theo thời tiết". Hỏng mạng hay chưa có thành phố thì trả `available: false`, không báo lỗi:
/// đây là phần trang trí, giao diện tự quay về nền ngày/đêm.
pub async fn current_for_ground(refresh: bool) -> serde_json::Value {
    let can_goi = refresh && {
        let mut nho = bo_nho_nen();
        let can = nho.nen_goi_mang(Instant::now());
        if can {
            nho.lan_goi = Some(Instant::now());
        }
        can
    };
    if can_goi && let Err(e) = lay_thoi_tiet(None).await {
        tracing::debug!("Chưa cập nhật được nền thời tiết: {e}");
    }
    bo_nho_nen().tra_loi(Instant::now())
}

/// `detail` của STATE Idle gửi xuống cốc: `weather:{"kind":…,"isDay":…,"temperatureC":…}`.
///
/// Chỉ đọc bộ nhớ (không gọi mạng) và chỉ chép đúng ba trường này: tên nơi ở không bao giờ đi xuống
/// cốc. Bộ nhớ chỉ có khi người dùng đã hỏi thời tiết hoặc bật nền "Theo thời tiết".
pub fn cup_weather_detail() -> Option<String> {
    detail_cho_coc(&bo_nho_nen().tra_loi(Instant::now()))
}

fn detail_cho_coc(tra_loi: &serde_json::Value) -> Option<String> {
    let kind = tra_loi.get("kind")?.as_str()?;
    let is_day = tra_loi.get("isDay")?.as_bool()?;
    let mut gon = serde_json::json!({ "kind": kind, "isDay": is_day });
    if let Some(nhiet) = tra_loi
        .get("temperatureC")
        .and_then(serde_json::Value::as_f64)
    {
        gon["temperatureC"] = serde_json::json!(nhiet.round() as i64);
    }
    Some(format!("weather:{gon}"))
}

fn loi_mang(ngu_canh: &str, e: impl std::fmt::Display) -> String {
    // Nói thẳng "cần Internet" trong thông điệp: người dùng LIVA hoàn toàn có
    // thể đang offline có chủ đích, và họ cần biết đây là giới hạn chứ không
    // phải LIVA hỏng.
    format!(
        "Không lấy được thời tiết ({ngu_canh}) — tool này cần Internet, mọi phần \
         khác của LIVA vẫn chạy offline bình thường. Chi tiết: {e}"
    )
}

/// Trần cho một phản hồi của Open-Meteo; phản hồi thật nhỏ hơn nhiều (tra toạ độ xin tối đa 20 nơi).
const TRAN_PHAN_HOI: usize = 256 * 1024;

/// Đọc JSON theo từng mảnh và dừng ngay khi vượt trần, kể cả khi máy chủ không báo độ dài.
async fn doc_json(mut res: reqwest::Response) -> Result<serde_json::Value, String> {
    let mut than = Vec::new();
    while let Some(manh) = res.chunk().await.map_err(|e| e.to_string())? {
        if than.len() + manh.len() > TRAN_PHAN_HOI {
            return Err(format!("phản hồi quá lớn (hơn {TRAN_PHAN_HOI} byte)"));
        }
        than.extend_from_slice(&manh);
    }
    serde_json::from_slice(&than).map_err(|e| e.to_string())
}

/// Tra toạ độ từ tên địa điểm. Địa danh Việt Nam hay hỏi có sẵn toạ độ nên không phải gọi mạng.
async fn tim_toa_do(client: &reqwest::Client, ten: &str) -> Result<(f64, f64, String), String> {
    if let Some(co_san) = dia_danh::tra(ten) {
        return Ok(co_san);
    }
    let ten = dia_danh::ten_quoc_te(ten).unwrap_or_else(|| dia_danh::ten_de_tra(ten));
    let url = "https://geocoding-api.open-meteo.com/v1/search";
    let res = client
        .get(url)
        .query(&[("name", ten), ("count", "20"), ("language", "vi")])
        .timeout(HAN_CHO)
        .send()
        .await
        .map_err(|e| loi_mang("tra toạ độ", e))?;
    let body = doc_json(res)
        .await
        .map_err(|e| loi_mang("đọc kết quả toạ độ", e))?;
    let hit = body["results"]
        .as_array()
        .and_then(|ds| dia_danh::chon(ten, ds))
        .ok_or_else(|| format!("Không tìm thấy địa điểm '{ten}'."))?;
    let lat = hit["latitude"]
        .as_f64()
        .ok_or_else(|| "Kết quả toạ độ thiếu latitude".to_string())?;
    let lon = hit["longitude"]
        .as_f64()
        .ok_or_else(|| "Kết quả toạ độ thiếu longitude".to_string())?;
    // Tên chuẩn hoá do API trả về, kèm quốc gia — để người dùng phát hiện ngay
    // khi nó tra nhầm thành phố trùng tên.
    let nhan = match hit["country"].as_str() {
        Some(qg) if !qg.is_empty() => format!("{}, {qg}", hit["name"].as_str().unwrap_or(ten)),
        _ => hit["name"].as_str().unwrap_or(ten).to_string(),
    };
    Ok((lat, lon, nhan))
}

/// Lấy thời tiết hiện tại. Trả về một câu tiếng Việt đọc lên được — đầu ra này
/// đi thẳng vào lượt nói của LIVA nên không được là JSON thô.
pub async fn get_weather(arguments: serde_json::Value) -> Result<String, String> {
    let args: WeatherArgs = serde_json::from_value(arguments)
        .map_err(|e| format!("Tham số get_weather không hợp lệ: {e}"))?;
    let (nhan, tt) = lay_thoi_tiet(args.location.as_deref()).await?;

    let mut cau = format!("{nhan}: {:.0}°C, {}", tt.nhiet, mo_ta_wmo(tt.ma));
    if let Some(am) = tt.am {
        cau.push_str(&format!(", độ ẩm {:.0}%", am));
    }
    cau.push('.');
    Ok(cau)
}

/// Gọi Open-Meteo cho một địa điểm (`None` = chỗ người dùng đang ở) và ghi nhớ kết quả cho nền.
async fn lay_thoi_tiet(dia_diem: Option<&str>) -> Result<(String, ThoiTiet), String> {
    let ten = super::geolocation::resolve_location(dia_diem).await?;

    let client = reqwest::Client::builder()
        .timeout(HAN_CHO)
        .build()
        .map_err(|e| format!("Không dựng được HTTP client: {e}"))?;

    let (lat, lon, nhan) = tim_toa_do(&client, &ten).await?;

    let res = client
        .get("https://api.open-meteo.com/v1/forecast")
        .query(&[
            ("latitude", lat.to_string()),
            ("longitude", lon.to_string()),
            (
                "current",
                "temperature_2m,relative_humidity_2m,weather_code,is_day".to_string(),
            ),
            ("timezone", "auto".to_string()),
        ])
        .timeout(HAN_CHO)
        .send()
        .await
        .map_err(|e| loi_mang("gọi API thời tiết", e))?;
    let body = doc_json(res)
        .await
        .map_err(|e| loi_mang("đọc kết quả thời tiết", e))?;

    let cur = &body["current"];
    let nhiet = cur["temperature_2m"]
        .as_f64()
        .ok_or_else(|| "Kết quả thiếu nhiệt độ".to_string())?;
    let am = cur["relative_humidity_2m"].as_f64();
    let ma = cur["weather_code"].as_i64().unwrap_or(-1);
    let tt = ThoiTiet {
        nhiet,
        am,
        ma,
        ban_ngay: cur["is_day"].as_i64() != Some(0),
    };
    if super::geolocation::is_home_location(dia_diem) {
        bo_nho_nen().gan_nhat = Some((Instant::now(), tt));
    }
    Ok((nhan, tt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::geolocation::choose_known_location;

    #[test]
    fn detail_cho_coc_chi_mang_ba_truong_va_bo_khi_khong_biet() {
        let detail = detail_cho_coc(&serde_json::json!({
            "available": true, "kind": "rain", "isDay": false, "temperatureC": 24.6,
            "location": "Hà Nội",
        }))
        .expect("có thời tiết");
        let json: serde_json::Value =
            serde_json::from_str(detail.strip_prefix("weather:").expect("tiền tố")).expect("JSON");
        assert_eq!(
            json,
            serde_json::json!({ "kind": "rain", "isDay": false, "temperatureC": 25 })
        );
        assert_eq!(
            detail_cho_coc(&serde_json::json!({ "available": false })),
            None
        );
        assert_eq!(
            BoNhoNen::default().tra_loi(Instant::now())["available"],
            false
        );
    }

    #[test]
    fn vi_tri_nhap_tay_va_profile_co_uu_tien_hon_ip_cache() {
        assert_eq!(
            choose_known_location(Some("Đà Nẵng"), Some("Hà Nội"), true, Some("Tokyo")).unwrap(),
            Some("Đà Nẵng".to_string())
        );
        assert_eq!(
            choose_known_location(None, Some("Hà Nội"), true, Some("Tokyo")).unwrap(),
            Some("Hà Nội".to_string())
        );
    }

    /// Máy chủ một lượt trên loopback, trả thân `body` rồi đóng.
    async fn phan_hoi(body: Vec<u8>) -> reqwest::Response {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _ = sock.read(&mut [0u8; 1024]).await;
            // Không có Content-Length: trần phải chặn cả khi đang đọc dòng.
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                .await;
            let _ = sock.write_all(&body).await;
            let _ = sock.shutdown().await;
        });
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn phan_hoi_mang_qua_tran_bi_tu_choi() {
        let nho = doc_json(phan_hoi(br#"{"a":1}"#.to_vec()).await).await;
        assert_eq!(nho.unwrap()["a"], 1);
        let lon = format!("{{\"a\":\"{}\"}}", "x".repeat(1024 * 1024)).into_bytes();
        let loi = doc_json(phan_hoi(lon).await).await.unwrap_err();
        assert!(loi.contains("quá lớn"), "{loi}");
    }

    #[test]
    fn tat_opt_in_thi_khong_duoc_do_ip() {
        let err = choose_known_location(None, None, false, None).unwrap_err();
        assert!(err.contains("định vị IP"), "được: {err}");
    }

    #[test]
    fn weather_cho_phep_bo_trong_location_de_dung_fallback() {
        let args: WeatherArgs = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(args.location.is_none());
    }

    #[test]
    fn mo_ta_wmo_gom_nhom_dung_va_khong_de_trong_ma_la() {
        assert_eq!(mo_ta_wmo(0), "trời quang");
        assert_eq!(mo_ta_wmo(2), "có mây");
        assert_eq!(mo_ta_wmo(63), "mưa");
        assert_eq!(mo_ta_wmo(95), "dông");
        // Mã ngoài bảng KHÔNG được trả chuỗi rỗng: một câu trống đi thẳng vào
        // lượt nói của LIVA sẽ thành "Hà Nội: 30°C, ." — vô nghĩa mà không lỗi.
        assert_eq!(mo_ta_wmo(12345), "không rõ dạng thời tiết");
        assert_eq!(mo_ta_wmo(-1), "không rõ dạng thời tiết");
    }

    #[test]
    fn kieu_nen_phu_moi_nhom_ma_va_khong_doan_ma_la() {
        for (ma, kieu) in [
            (0, "clear"),
            (3, "cloudy"),
            (48, "fog"),
            (53, "rain"),
            (81, "rain"),
            (75, "snow"),
            (86, "snow"),
            (95, "storm"),
        ] {
            assert_eq!(kieu_nen(ma), Some(kieu), "mã {ma}");
        }
        assert_eq!(kieu_nen(-1), None);
        assert_eq!(kieu_nen(12345), None);
    }

    #[test]
    fn nen_dung_lai_ket_qua_moi_va_khong_goi_don_dap_khi_hong_mang() {
        let goc = Instant::now();
        let tt = ThoiTiet {
            nhiet: 20.0,
            am: None,
            ma: 61,
            ban_ngay: false,
        };
        let mut nho = BoNhoNen::default();
        assert!(nho.nen_goi_mang(goc));
        assert_eq!(nho.tra_loi(goc)["available"], false);

        nho.lan_goi = Some(goc);
        assert!(!nho.nen_goi_mang(goc + Duration::from_secs(60)));
        assert!(nho.nen_goi_mang(goc + NEN_CHO_THU_LAI));

        nho.gan_nhat = Some((goc, tt));
        assert!(!nho.nen_goi_mang(goc + Duration::from_secs(20 * 60)));
        assert!(nho.nen_goi_mang(goc + NEN_CON_MOI));
        let tra = nho.tra_loi(goc + Duration::from_secs(60 * 60));
        assert_eq!(
            (&tra["kind"], &tra["isDay"]),
            (&"rain".into(), &false.into())
        );
        assert_eq!(nho.tra_loi(goc + NEN_HET_HAN)["available"], false);
    }

    #[test]
    fn dia_diem_rong_va_khong_opt_in_bi_tu_choi_truoc_khi_cham_mang() {
        let err = choose_known_location(Some("   "), None, false, None).unwrap_err();
        assert!(err.contains("định vị IP"), "được: {err}");
    }

    #[tokio::test]
    async fn tham_so_sai_kieu_bi_tu_choi_ro_rang() {
        let err = get_weather(serde_json::json!({ "location": 42 }))
            .await
            .unwrap_err();
        assert!(err.contains("không hợp lệ"), "được: {err}");
    }

    /// Kiểm THẬT qua Internet. `#[ignore]` có chủ đích — chạy tay bằng
    /// `cargo test -- --ignored weather_that`.
    ///
    /// **Vì sao KHÔNG để nó chạy trong CI:** ngày 01/08/2026, bước UI Tests đỏ
    /// vì UnoCSS đi lấy font từ `fonts.googleapis.com` và hết hạn chờ — một
    /// cổng phụ thuộc mạng biến sự cố ngoài thành "mã hỏng". Bốn test trên đã
    /// phủ toàn bộ phần logic; phần còn lại là API của người khác, không phải
    /// thứ CI nên khẳng định.
    #[tokio::test]
    #[ignore = "chạm Internet — chạy tay, không để CI phụ thuộc mạng"]
    async fn weather_that_lay_duoc_nhiet_do_that() {
        let s = get_weather(serde_json::json!({ "location": "Hà Nội" }))
            .await
            .expect("phải lấy được thời tiết Hà Nội");
        assert!(s.contains("°C"), "được: {s}");
        assert!(s.contains("Hà Nội") || s.contains("Hanoi"), "được: {s}");
        println!("  → {s}");
    }

    /// Kiểm thật với địa danh ngoài bảng: nơi ở Việt Nam, thành phố nước ngoài, tên phiên âm.
    #[tokio::test]
    #[ignore = "chạm Internet — chạy tay, không để CI phụ thuộc mạng"]
    async fn dia_danh_ngoai_bang_tra_dung_nuoc() {
        let client = reqwest::Client::new();
        for (hoi, lat, lon) in [
            ("Củ Chi", 10.97, 106.49),
            ("Mai Châu", 20.67, 105.08),
            ("Bắc Hà", 22.54, 104.29),
            ("Tokyo", 35.69, 139.69),
            ("Paris", 48.85, 2.35),
            ("London", 51.51, -0.13),
            ("Bắc Kinh", 39.91, 116.40),
            ("Băng Cốc", 13.75, 100.50),
            ("Viêng Chăn", 17.97, 102.60),
        ] {
            let (la, lo, nhan) = tim_toa_do(&client, hoi).await.unwrap();
            assert!(
                (la - lat).abs() < 0.1 && (lo - lon).abs() < 0.1,
                "{hoi} ra {nhan} ({la}, {lo})"
            );
            println!("  {hoi} -> {nhan}");
        }
    }

    #[tokio::test]
    async fn truong_la_bi_tu_choi_deny_unknown_fields() {
        let err = get_weather(serde_json::json!({ "location": "Hà Nội", "api_key": "x" }))
            .await
            .unwrap_err();
        assert!(err.contains("không hợp lệ"), "được: {err}");
    }
}
