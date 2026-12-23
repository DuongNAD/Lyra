//! Coarse, opt-in location resolution for tools that otherwise need to ask the user.
//!
//! The external service sees the public IP as part of the HTTPS request, but LIVA never
//! requests the IP field, never stores it, never logs it, and never sends it to the LLM.

use serde::Deserialize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
const IP_LOCATION_URL: &str = "https://ipwho.is/?fields=success,message,city,region,country";

#[derive(Debug, Clone)]
struct CachedLocation {
    value: String,
    stored_at: Instant,
}

#[derive(Debug, Deserialize)]
struct IpLocationResponse {
    success: bool,
    message: Option<String>,
    city: Option<String>,
    region: Option<String>,
    country: Option<String>,
}

static LOCATION_CACHE: OnceLock<Mutex<Option<CachedLocation>>> = OnceLock::new();

fn non_empty(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Applies the privacy-preserving precedence contract without touching the network.
pub(crate) fn choose_known_location(
    explicit: Option<&str>,
    profile: Option<&str>,
    geolocation_enabled: bool,
    cached: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(location) = non_empty(explicit) {
        return Ok(Some(location));
    }
    if let Some(location) = non_empty(profile) {
        return Ok(Some(location));
    }
    if !geolocation_enabled {
        return Err(
            "Chưa có địa điểm đã lưu và định vị IP đang tắt; hãy cho biết thành phố hoặc bật định vị trong Cài đặt."
                .to_string(),
        );
    }
    Ok(non_empty(cached))
}

fn saved_profile_location() -> Option<String> {
    let path = crate::commands::config::user_profile_path();
    let value = crate::commands::config::read_user_profile_readonly(&path).ok()??;
    non_empty(value.get("location").and_then(serde_json::Value::as_str))
}

/// `true` khi kết quả thời tiết của địa điểm này nói về chỗ người dùng đang ở: họ không nêu địa
/// điểm, hoặc nêu đúng thành phố trong hồ sơ. Hồ sơ chưa có thành phố thì không biết nơi được
/// hỏi có phải nhà không, nên không tính.
pub(crate) fn is_home_location(explicit: Option<&str>) -> bool {
    matches_home(explicit, saved_profile_location().as_deref())
}

fn matches_home(explicit: Option<&str>, profile: Option<&str>) -> bool {
    match (non_empty(explicit), non_empty(profile)) {
        (None, _) => true,
        (Some(asked), Some(home)) => asked.to_lowercase() == home.to_lowercase(),
        (Some(_), None) => false,
    }
}

fn geolocation_enabled_from_config(raw_env: Option<&str>, config_json: Option<&str>) -> bool {
    if let Some(raw) = raw_env {
        return matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
    }

    config_json
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|config| config.get("system")?.get("geolocationEnabled")?.as_bool())
        .unwrap_or(false)
}

fn geolocation_enabled() -> bool {
    let raw_env = std::env::var("LIVA_GEOLOCATION_ENABLED").ok();
    let config_raw = std::fs::read_to_string(crate::config_file_path()).ok();
    geolocation_enabled_from_config(raw_env.as_deref(), config_raw.as_deref())
}

fn cached_location() -> Option<String> {
    let cache = LOCATION_CACHE.get_or_init(|| Mutex::new(None));
    let guard = cache.lock().ok()?;
    let cached = guard.as_ref()?;
    (cached.stored_at.elapsed() < CACHE_TTL).then(|| cached.value.clone())
}

fn store_cached_location(location: String) {
    let cache = LOCATION_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(CachedLocation {
            value: location,
            stored_at: Instant::now(),
        });
    }
}

fn clean_component(value: Option<String>) -> Option<String> {
    let value: String = value?
        .chars()
        .filter(|character| !character.is_control())
        .take(80)
        .collect();
    non_empty(Some(&value))
}

fn coarse_location(response: IpLocationResponse) -> Result<String, String> {
    if !response.success {
        return Err(response
            .message
            .unwrap_or_else(|| "dịch vụ định vị từ chối yêu cầu".to_string()));
    }

    let mut parts = Vec::with_capacity(3);
    for part in [response.city, response.region, response.country]
        .into_iter()
        .filter_map(clean_component)
    {
        if !parts.iter().any(|existing| existing == &part) {
            parts.push(part);
        }
    }
    if parts.is_empty() {
        return Err("dịch vụ định vị không trả về thành phố hoặc quốc gia".to_string());
    }
    Ok(parts.join(", "))
}

async fn lookup_coarse_location() -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(LOOKUP_TIMEOUT)
        .build()
        .map_err(|error| format!("không dựng được HTTP client: {error}"))?;
    let response = client
        .get(IP_LOCATION_URL)
        .timeout(LOOKUP_TIMEOUT)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("không kết nối được dịch vụ định vị: {error}"))?
        .json::<IpLocationResponse>()
        .await
        .map_err(|error| format!("phản hồi định vị không hợp lệ: {error}"))?;
    coarse_location(response)
}

pub(crate) async fn resolve_location(explicit: Option<&str>) -> Result<String, String> {
    let profile = saved_profile_location();
    let cached = cached_location();
    if let Some(location) = choose_known_location(
        explicit,
        profile.as_deref(),
        geolocation_enabled(),
        cached.as_deref(),
    )? {
        return Ok(location);
    }

    let location = lookup_coarse_location()
        .await
        .map_err(|error| format!("Không xác định được vị trí gần đúng từ IP: {error}"))?;
    store_cached_location(location.clone());
    Ok(location)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hoi_thoi_tiet_noi_khac_khong_duoc_tinh_la_cho_dang_o() {
        assert!(matches_home(None, Some("Hà Nội")));
        assert!(matches_home(Some(" hà nội "), Some("Hà Nội")));
        // Chưa biết nhà ở đâu thì nơi được hỏi đích danh không được tính là nhà.
        assert!(!matches_home(Some("Đà Nẵng"), None));
        assert!(matches_home(None, None));
        assert!(!matches_home(Some("Tokyo"), Some("Hà Nội")));
    }

    #[test]
    fn chi_giu_thanh_pho_vung_quoc_gia_va_khong_co_ip() {
        let location = coarse_location(IpLocationResponse {
            success: true,
            message: None,
            city: Some("Hanoi".to_string()),
            region: Some("Hanoi".to_string()),
            country: Some("Vietnam".to_string()),
        })
        .unwrap();

        assert_eq!(location, "Hanoi, Vietnam");
    }

    #[test]
    fn k131_geolocation_mac_dinh_tat_opt_in_va_env_thang_cau_hinh() {
        assert!(!geolocation_enabled_from_config(None, None));
        assert!(!geolocation_enabled_from_config(None, Some("{}")));
        assert!(geolocation_enabled_from_config(
            None,
            Some(r#"{"system":{"geolocationEnabled":true}}"#)
        ));
        assert!(geolocation_enabled_from_config(
            Some("1"),
            Some(r#"{"system":{"geolocationEnabled":false}}"#)
        ));
        assert!(!geolocation_enabled_from_config(
            Some("0"),
            Some(r#"{"system":{"geolocationEnabled":true}}"#)
        ));

        let repo_cfg_path =
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../data/liva-config.json");
        let raw = std::fs::read_to_string(&repo_cfg_path).expect("đọc data/liva-config.json");
        assert!(
            !geolocation_enabled_from_config(None, Some(&raw)),
            "data/liva-config.json mặc định phải giữ geolocation ở trạng thái tắt (opt-in)"
        );

        let err = choose_known_location(None, None, false, Some("Hanoi, Vietnam"))
            .expect_err("khi geolocation tắt phải từ chối tra IP/cache");
        assert!(err.contains("định vị IP đang tắt"), "unexpected err: {err}");
    }

    #[tokio::test]
    #[ignore = "chạm Internet — chạy tay, không để CI phụ thuộc dịch vụ định vị"]
    async fn ip_lookup_that_chi_tra_ve_vi_tri_tho() {
        let location = lookup_coarse_location().await.unwrap();
        assert!(!location.trim().is_empty());
        assert!(location.split(',').count() <= 3);
        println!("coarse location: {location}");
    }
}
