//! Miền lệnh `diagnostics:*` — xuất thông tin log cục bộ (R6-5).
//!
//! Chỉ trả đường dẫn thư mục log và danh sách file; người dùng tự mở thư mục
//! và tự đính kèm. Không đọc nội dung, không có đường gửi ra mạng.

use serde_json::Value;

pub async fn handle(verb: &str) -> Result<Value, String> {
    match verb {
        "log_info" => Ok(crate::logging::log_info_json(&crate::logging::log_dir())),
        other => Err(format!("lệnh diagnostics:{other} không tồn tại")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn log_info_returns_expected_local_metadata_contract() {
        let val = handle("log_info")
            .await
            .expect("diagnostics:log_info should succeed");
        let obj = val.as_object().expect("response must be a JSON object");

        assert!(obj.get("dir").and_then(Value::as_str).is_some());
        assert!(obj.get("files").and_then(Value::as_array).is_some());
        assert!(
            obj.get("maxFileBytes")
                .and_then(Value::as_u64)
                .is_some_and(|n| n > 0)
        );
        assert!(
            obj.get("maxFiles")
                .and_then(Value::as_u64)
                .is_some_and(|n| n > 0)
        );
        assert_eq!(
            obj.get("autoUpload").and_then(Value::as_bool),
            Some(false),
            "diagnostics:log_info must never advertise autoUpload=true"
        );
    }

    #[tokio::test]
    async fn unknown_verb_returns_clear_vietnamese_error() {
        for bad in ["", "export", "../secret", "LOG_INFO"] {
            let err = handle(bad)
                .await
                .expect_err("unknown diagnostics verb must return Err");
            assert_eq!(err, format!("lệnh diagnostics:{bad} không tồn tại"));
        }
    }
}
