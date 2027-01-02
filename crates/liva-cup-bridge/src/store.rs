//! Lưu trữ an toàn quyền `0600` trên thiết bị Pi và so sánh bí mật thời gian hằng.
//!
//! Thiết bị nhúng như Raspberry Pi OS Lite thường chưa gắn phần cứng TPM/OS keystore,
//! nên danh tính tự ký, `auth_token` ghép đôi và session token cục bộ được ghi nguyên tử
//! vào tệp quyền `0600` (thư mục cha `0700` trên Unix).

use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use liva_body_link::{CertFingerprint, IdentityRole, SelfSignedIdentity, parse_fingerprint_hex};
use rand::RngCore;
use rand::rngs::OsRng;
use rustls_pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::BridgeError;
use crate::outfit::OutfitSelection;

const IDENTITY_FILE_NAME: &str = "cup_identity.json";
const PAIRED_SERVER_FILE_NAME: &str = "paired_server.json";
const MIC_MUTE_FILE_NAME: &str = "mic_mute_state.json";
const OUTFIT_FILE_NAME: &str = "outfit_state.json";

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct StoredIdentityJson {
    cert_der_hex: String,
    key_pkcs8_der_hex: String,
}

#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct StoredPairedJson {
    host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pinned_host: Option<String>,
    port: u16,
    server_fp_hex: String,
    device_id: String,
    auth_token: String,
}

#[derive(Serialize, Deserialize)]
struct StoredMicMuteJson {
    mic_muted: bool,
}

/// Hồ sơ máy chủ LIVA đã ghép đôi (chứa `auth_token` nhạy cảm được bọc `Zeroizing`).
///
/// - `host`: địa chỉ đang dùng để nối hiện tại (có thể tự cập nhật khi LIVA đổi IP LAN — K195).
/// - `pinned_host`: địa chỉ gốc lúc ghép đôi SPAKE2 (giữ nguyên để đối chiếu trong `--health` và thử lại ưu tiên).
#[derive(Clone, PartialEq, Eq)]
pub struct PairedServerRecord {
    pub host: String,
    pub pinned_host: String,
    pub port: u16,
    pub server_fp: CertFingerprint,
    pub server_fp_hex: String,
    pub device_id: String,
    pub auth_token: Zeroizing<String>,
}

impl fmt::Debug for PairedServerRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairedServerRecord")
            .field("host", &self.host)
            .field("pinned_host", &self.pinned_host)
            .field("port", &self.port)
            .field("server_fp_hex", &self.server_fp_hex)
            .field("device_id", &self.device_id)
            .field("auth_token", &"[REDACTED]")
            .finish()
    }
}

/// Quản lý tệp trạng thái `0600` cho `liva-cup-bridge`.
#[derive(Debug, Clone)]
pub struct BridgeStore {
    state_dir: PathBuf,
}

impl BridgeStore {
    /// Tạo store trỏ vào `state_dir`.
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    /// Nạp danh tính ECDSA P-256 của cốc từ `cup_identity.json` hoặc sinh mới nếu chưa có.
    pub fn load_or_generate_identity(
        &self,
        device_name: &str,
    ) -> Result<SelfSignedIdentity, BridgeError> {
        let path = self.state_dir.join(IDENTITY_FILE_NAME);
        if path.exists() {
            ensure_parent_dir(&self.state_dir, true)?;
            let raw = Zeroizing::new(fs::read(&path)?);
            let parsed: StoredIdentityJson = serde_json::from_slice(&raw)?;
            let cert_bytes = hex::decode(parsed.cert_der_hex.trim())
                .map_err(|e| BridgeError::Store(format!("hex cert_der hỏng: {e}")))?;
            // Truyền thẳng Vec<u8> vào SelfSignedIdentity::from_der (nơi bọc Zeroizing ngay khi nhận,
            // không sao chép thêm bản rõ trên heap; SEC-CUP-03).
            let key_bytes = hex::decode(parsed.key_pkcs8_der_hex.trim())
                .map_err(|e| BridgeError::Store(format!("hex key_pkcs8 hỏng: {e}")))?;
            return SelfSignedIdentity::from_der(CertificateDer::from(cert_bytes), key_bytes)
                .map_err(|e| BridgeError::Tls(e.to_string()));
        }

        if self.state_dir.join(PAIRED_SERVER_FILE_NAME).exists() {
            return Err(BridgeError::Store(
                "phát hiện paired_server.json nhưng thiếu cup_identity.json — từ chối sinh định danh mới"
                    .to_string(),
            ));
        }

        let identity = SelfSignedIdentity::generate(device_name, IdentityRole::Client)
            .map_err(|e| BridgeError::Tls(e.to_string()))?;
        let payload = StoredIdentityJson {
            cert_der_hex: hex::encode(identity.cert_der().as_ref()),
            key_pkcs8_der_hex: hex::encode(identity.private_key_pkcs8_der_bytes()),
        };
        let json_bytes = Zeroizing::new(serde_json::to_vec_pretty(&payload)?);
        write_secret_file_atomic(&path, &json_bytes, true)?;
        Ok(identity)
    }

    /// Nạp thông tin máy chủ LIVA đã ghép đôi từ `paired_server.json`, trả `None` nếu chưa ghép.
    pub fn load_paired_server(&self) -> Result<Option<PairedServerRecord>, BridgeError> {
        let path = self.state_dir.join(PAIRED_SERVER_FILE_NAME);
        if !path.exists() {
            return Ok(None);
        }
        let raw = Zeroizing::new(fs::read(&path)?);
        let mut parsed: StoredPairedJson = serde_json::from_slice(&raw)?;
        let server_fp = parse_fingerprint_hex(&parsed.server_fp_hex)
            .map_err(|e| BridgeError::Store(format!("server_fp_hex không hợp lệ: {e}")))?;
        let canonical_fp_hex = liva_body_link::fingerprint_to_hex(&server_fp);
        if parsed.host.trim().is_empty()
            || parsed.port == 0
            || parsed.device_id.trim().is_empty()
            || parsed.auth_token.is_empty()
        {
            return Err(BridgeError::Store(
                "paired_server.json thiếu trường bắt buộc".to_string(),
            ));
        }
        let host = std::mem::take(&mut parsed.host);
        let pinned_host = parsed
            .pinned_host
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| host.clone());
        Ok(Some(PairedServerRecord {
            host,
            pinned_host,
            port: parsed.port,
            server_fp,
            server_fp_hex: canonical_fp_hex,
            device_id: std::mem::take(&mut parsed.device_id),
            auth_token: Zeroizing::new(std::mem::take(&mut parsed.auth_token)),
        }))
    }

    /// Lưu thông tin máy chủ đã ghép đôi xuống đĩa với quyền `0600`.
    pub fn save_paired_server(&self, record: &PairedServerRecord) -> Result<(), BridgeError> {
        let path = self.state_dir.join(PAIRED_SERVER_FILE_NAME);
        let pinned_host = if record.pinned_host.trim().is_empty() {
            record.host.clone()
        } else {
            record.pinned_host.clone()
        };
        let payload = StoredPairedJson {
            host: record.host.clone(),
            pinned_host: Some(pinned_host),
            port: record.port,
            server_fp_hex: record.server_fp_hex.clone(),
            device_id: record.device_id.clone(),
            auth_token: record.auth_token.to_string(),
        };
        let json_bytes = Zeroizing::new(serde_json::to_vec_pretty(&payload)?);
        write_secret_file_atomic(&path, &json_bytes, true)
    }

    /// Cập nhật nguyên tử `host` đang dùng khi tự tìm lại máy chủ LIVA trong LAN (K195).
    ///
    /// Giữ nguyên `pinned_host` gốc, `port`, `server_fp`, `device_id`, `auth_token` và quyền tệp `0600`.
    /// Chỉ cập nhật `record` trong bộ nhớ sau khi ghi đĩa nguyên tử thành công.
    pub fn update_active_host_atomic(
        &self,
        record: &mut PairedServerRecord,
        new_host: String,
    ) -> Result<(), BridgeError> {
        self.update_active_endpoint_atomic(record, new_host, record.port)
    }

    /// Cập nhật nguyên tử địa chỉ `(host, port)` đang dùng (ở production `port` luôn giữ nguyên `record.port`).
    pub fn update_active_endpoint_atomic(
        &self,
        record: &mut PairedServerRecord,
        new_host: String,
        new_port: u16,
    ) -> Result<(), BridgeError> {
        let trimmed = new_host.trim();
        if trimmed.is_empty() || new_port == 0 {
            return Err(BridgeError::Store(
                "địa chỉ máy chủ mới không hợp lệ khi cập nhật paired_server.json".to_string(),
            ));
        }
        let mut updated = record.clone();
        if updated.pinned_host.trim().is_empty() {
            updated.pinned_host = updated.host.clone();
        }
        updated.host = trimmed.to_string();
        updated.port = new_port;
        self.save_paired_server(&updated)?;
        *record = updated;
        Ok(())
    }

    /// Xoá hồ sơ máy chủ đã ghép (dùng khi `unpair`) và `fsync` thư mục cha để bền qua mất điện.
    pub fn delete_paired_server(&self) -> Result<(), BridgeError> {
        let path = self.state_dir.join(PAIRED_SERVER_FILE_NAME);
        if path.exists() {
            fs::remove_file(&path)?;
            fsync_dir(&self.state_dir)?;
        }
        Ok(())
    }

    /// Nạp trạng thái tắt mic đã lưu từ `mic_mute_state.json` (chưa có tệp trả `false`).
    pub fn load_mic_muted(&self) -> Result<bool, BridgeError> {
        let path = self.state_dir.join(MIC_MUTE_FILE_NAME);
        if !path.exists() {
            return Ok(false);
        }
        let raw = fs::read(&path)?;
        let parsed: StoredMicMuteJson = serde_json::from_slice(&raw)?;
        Ok(parsed.mic_muted)
    }

    /// Lưu trạng thái tắt mic nguyên tử xuống `mic_mute_state.json` với quyền `0600`.
    pub fn save_mic_muted(&self, mic_muted: bool) -> Result<(), BridgeError> {
        let path = self.state_dir.join(MIC_MUTE_FILE_NAME);
        let payload = StoredMicMuteJson { mic_muted };
        let json_bytes = serde_json::to_vec_pretty(&payload)?;
        write_secret_file_atomic(&path, &json_bytes, true)
    }

    /// Nạp bộ đồ đang mặc từ `outfit_state.json` (chưa có tệp trả rỗng).
    pub fn load_outfit_selection(&self) -> Result<OutfitSelection, BridgeError> {
        let path = self.state_dir.join(OUTFIT_FILE_NAME);
        if !path.exists() {
            return Ok(OutfitSelection::new());
        }
        Ok(serde_json::from_slice(&fs::read(&path)?)?)
    }

    /// Lưu bộ đồ đang mặc nguyên tử xuống `outfit_state.json` với quyền `0600`.
    pub fn save_outfit_selection(&self, selection: &OutfitSelection) -> Result<(), BridgeError> {
        let path = self.state_dir.join(OUTFIT_FILE_NAME);
        write_secret_file_atomic(&path, &serde_json::to_vec_pretty(selection)?, true)
    }
}

/// Giao diện lưu/nạp trạng thái tắt mic để kiểm thử lỗi ghi đĩa một cách tất định (kể cả khi chạy root).
pub trait MicMuteStore: Send + Sync + 'static {
    fn load_mute_state(&self) -> Result<bool, BridgeError>;
    fn save_mute_state(&self, mic_muted: bool) -> Result<(), BridgeError>;
    fn check_writable(&self) -> Result<(), BridgeError>;
}

impl MicMuteStore for BridgeStore {
    fn load_mute_state(&self) -> Result<bool, BridgeError> {
        self.load_mic_muted()
    }

    fn save_mute_state(&self, mic_muted: bool) -> Result<(), BridgeError> {
        self.save_mic_muted(mic_muted)
    }

    fn check_writable(&self) -> Result<(), BridgeError> {
        let mut suffix = [0u8; 8];
        OsRng.fill_bytes(&mut suffix);
        let probe_path = self
            .state_dir
            .join(format!(".mic_mute_probe.{}.tmp", hex::encode(suffix)));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let write_res = (|| -> Result<(), std::io::Error> {
            let mut file = opts.open(&probe_path)?;
            file.write_all(b"1")?;
            file.sync_all()?;
            Ok(())
        })();
        let _ = fs::remove_file(&probe_path);
        write_res.map_err(BridgeError::from)
    }
}

/// Sinh session token cục bộ CSPRNG 32 byte dạng 64 ký tự hex thường (bọc `Zeroizing`, `SEC-CUP-03`).
pub fn generate_session_token() -> Zeroizing<String> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(&mut *bytes);
    Zeroizing::new(hex::encode(*bytes))
}

/// Ghi token phiên ra tệp chỉ định với quyền `0600` (không đổi quyền thư mục cha có sẵn).
pub fn write_session_token_file(path: &Path, token: &str) -> Result<(), BridgeError> {
    write_secret_file_atomic(path, token.as_bytes(), false)
}

/// So sánh hai chuỗi bí mật bằng hàm thời gian hằng `subtle::ConstantTimeEq`.
pub fn ct_eq_str(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

/// Ghi tệp nhạy cảm theo mẫu tạo tạm nguyên tử `0600` -> `sync_all` -> `rename`.
///
/// Khi `create_private_parent == true` (`state_dir`), tự tạo và luôn siết quyền `0700` trên Unix
/// kể cả khi thư mục đã tồn tại sẵn với quyền rộng hơn (`SEC-CUP-05`).
/// Khi `create_private_parent == false` (`session_token_file`), không đổi quyền thư mục cha có sẵn
/// (tránh làm hỏng quyền `/tmp` hay `/run`).
pub fn write_secret_file_atomic(
    path: &Path,
    contents: &[u8],
    create_private_parent: bool,
) -> Result<(), BridgeError> {
    let parent = path.parent().ok_or_else(|| {
        BridgeError::Store(format!(
            "đường dẫn '{}' không có thư mục cha",
            path.display()
        ))
    })?;
    ensure_parent_dir(parent, create_private_parent)?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| BridgeError::Store("tên tệp không hợp lệ".to_string()))?;

    let mut suffix = [0u8; 8];
    OsRng.fill_bytes(&mut suffix);
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", hex::encode(suffix)));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = opts.open(&tmp_path)?;
        file.write_all(contents)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }

    fsync_dir(parent)?;
    Ok(())
}

/// Đồng bộ mục thư mục xuống đĩa sau `rename`/`unlink` theo `fsync(2)` (N92 / KA83).
pub(crate) fn fsync_dir(dir: &Path) -> Result<(), std::io::Error> {
    if dir.as_os_str().is_empty() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let f = fs::File::open(dir)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

pub(crate) fn ensure_parent_dir(
    dir: &Path,
    create_private_parent: bool,
) -> Result<(), BridgeError> {
    if dir.as_os_str().is_empty() {
        return Ok(());
    }
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    #[cfg(unix)]
    if create_private_parent {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return Err(BridgeError::Store(format!(
                "đường dẫn '{}' không phải thư mục hợp lệ",
                dir.display()
            )));
        }
        if (meta.permissions().mode() & 0o077) != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    #[cfg(not(unix))]
    let _ = create_private_parent;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_roundtrip_and_unix_permissions_0600() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BridgeStore::new(dir.path().to_path_buf());

        let id1 = store.load_or_generate_identity("cup-test").expect("gen id");
        let id2 = store
            .load_or_generate_identity("cup-test")
            .expect("reload id");
        assert_eq!(id1.fingerprint(), id2.fingerprint());

        let record = PairedServerRecord {
            host: "127.0.0.1".to_string(),
            pinned_host: "127.0.0.1".to_string(),
            port: 9443,
            server_fp: id1.fingerprint(),
            server_fp_hex: id1.fingerprint_hex(),
            device_id: "cup-1".to_string(),
            auth_token: Zeroizing::new("secret-device-token".to_string()),
        };
        store.save_paired_server(&record).expect("save paired");

        let debug_str = format!("{record:?}");
        assert!(!debug_str.contains("secret-device-token"));
        assert!(debug_str.contains("[REDACTED]"));

        let loaded = store
            .load_paired_server()
            .expect("load paired")
            .expect("present");
        assert_eq!(loaded, record);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let id_mode = fs::metadata(dir.path().join(IDENTITY_FILE_NAME))
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            let paired_mode = fs::metadata(dir.path().join(PAIRED_SERVER_FILE_NAME))
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(id_mode, 0o600);
            assert_eq!(paired_mode, 0o600);
        }

        store.delete_paired_server().expect("delete paired");
        assert!(store.load_paired_server().expect("after delete").is_none());
    }

    #[test]
    fn constant_time_compare_and_token_gen() {
        let tok1 = generate_session_token();
        let tok2 = generate_session_token();
        assert_eq!(tok1.len(), 64);
        assert!(tok1.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(ct_eq_str(&tok1, &tok1));
        assert!(!ct_eq_str(&tok1, &tok2));
        assert!(!ct_eq_str(&tok1, "short"));
    }

    #[cfg(unix)]
    #[test]
    fn token_file_does_not_chmod_preexisting_parent_dir() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        let token_path = dir.path().join("session.token");
        write_session_token_file(&token_path, "abcdef").expect("write token");

        let dir_mode = fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
        let tok_mode = fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o755);
        assert_eq!(tok_mode, 0o600);
    }

    #[test]
    fn sec_cup_03_stored_secret_structs_implement_zeroize_on_drop() {
        fn assert_zeroize_on_drop<T: Zeroize + ZeroizeOnDrop>() {}
        assert_zeroize_on_drop::<StoredIdentityJson>();
        assert_zeroize_on_drop::<StoredPairedJson>();

        let mut id_json = StoredIdentityJson {
            cert_der_hex: "aa".repeat(16),
            key_pkcs8_der_hex: "bb".repeat(32),
        };
        id_json.zeroize();
        assert!(id_json.key_pkcs8_der_hex.is_empty());

        let mut paired_json = StoredPairedJson {
            host: "192.168.1.50".to_string(),
            pinned_host: Some("192.168.1.49".to_string()),
            port: 9443,
            server_fp_hex: "cc".repeat(32),
            device_id: "cup-1".to_string(),
            auth_token: "secret-auth-token-value".to_string(),
        };
        paired_json.zeroize();
        assert!(paired_json.auth_token.is_empty());
        assert!(paired_json.pinned_host.is_none());
    }

    #[test]
    fn k195_legacy_paired_json_backfills_pinned_host_and_atomic_update_preserves_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BridgeStore::new(dir.path().to_path_buf());
        let id = SelfSignedIdentity::generate("liva-k195-store", IdentityRole::Server)
            .expect("gen server id");

        // 1. Tệp paired_server.json kiểu cũ không có trường `pinned_host`
        let legacy_json = serde_json::json!({
            "host": "192.168.1.49",
            "port": 9443,
            "server_fp_hex": id.fingerprint_hex(),
            "device_id": "cup-k195",
            "auth_token": "tok-legacy-preserve-01234567"
        });
        fs::write(
            dir.path().join(PAIRED_SERVER_FILE_NAME),
            serde_json::to_vec_pretty(&legacy_json).unwrap(),
        )
        .expect("write legacy json");

        let mut loaded = store
            .load_paired_server()
            .expect("load legacy")
            .expect("present");
        assert_eq!(loaded.host, "192.168.1.49");
        assert_eq!(loaded.pinned_host, "192.168.1.49");

        // 2. Cập nhật nguyên tử host mới khi LIVA đổi IP -> giữ nguyên pinned_host & bí mật
        store
            .update_active_host_atomic(&mut loaded, "192.168.1.88".to_string())
            .expect("atomic update host");
        assert_eq!(loaded.host, "192.168.1.88");
        assert_eq!(loaded.pinned_host, "192.168.1.49");

        let reloaded = store
            .load_paired_server()
            .expect("reload updated")
            .expect("present");
        assert_eq!(reloaded.host, "192.168.1.88");
        assert_eq!(reloaded.pinned_host, "192.168.1.49");
        assert_eq!(reloaded.port, 9443);
        assert_eq!(reloaded.server_fp, id.fingerprint());
        assert_eq!(reloaded.auth_token.as_str(), "tok-legacy-preserve-01234567");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join(PAIRED_SERVER_FILE_NAME))
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 3. Không được để sót tệp tạm `.tmp`
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "không được để sót tệp .tmp: {leftovers:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn sec_cup_05_preexisting_broad_state_dir_tightened_to_0700() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        assert_eq!(
            fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777,
            0o755
        );

        let store = BridgeStore::new(dir.path().to_path_buf());
        store
            .load_or_generate_identity("cup-sec-05")
            .expect("generate identity");

        let mode_after_create = fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode_after_create, 0o700,
            "state_dir có sẵn quyền 0755 phải được siết về 0700 (SEC-CUP-05)"
        );

        // Nới quyền lại 0755 và nạp lại danh tính đã có sẵn -> vẫn phải siết về 0700
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        store
            .load_or_generate_identity("cup-sec-05")
            .expect("reload identity");
        let mode_after_reload = fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode_after_reload, 0o700);
    }

    #[test]
    fn ka83_refuses_new_identity_when_paired_server_exists_and_allows_first_boot() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BridgeStore::new(dir.path().to_path_buf());

        // Lần chạy đầu (chưa có tệp nào): vẫn sinh định danh bình thường
        let id = store
            .load_or_generate_identity("cup-first-boot")
            .expect("first boot should generate identity");
        assert!(dir.path().join(IDENTITY_FILE_NAME).exists());

        // Ghi hồ sơ ghép đôi rồi xoá cup_identity.json để mô phỏng mất định danh trên cốc đã ghép
        let server_id =
            SelfSignedIdentity::generate("srv-ka83", IdentityRole::Server).expect("srv");
        store
            .save_paired_server(&PairedServerRecord {
                host: "127.0.0.1".to_string(),
                pinned_host: "127.0.0.1".to_string(),
                port: 9443,
                server_fp: server_id.fingerprint(),
                server_fp_hex: server_id.fingerprint_hex(),
                device_id: "cup-ka83".to_string(),
                auth_token: Zeroizing::new("tok-ka83".to_string()),
            })
            .expect("save paired");
        fs::remove_file(dir.path().join(IDENTITY_FILE_NAME)).expect("remove id");

        let err = store
            .load_or_generate_identity("cup-first-boot")
            .expect_err("must refuse regenerating identity when paired_server.json exists");
        assert!(err.to_string().contains("paired_server.json"), "{err}");
        assert!(
            !dir.path().join(IDENTITY_FILE_NAME).exists(),
            "không được tạo lại cup_identity.json"
        );
        let _ = id;
    }

    #[test]
    fn ka83_atomic_write_readback_and_delete_paired_server() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BridgeStore::new(dir.path().to_path_buf());
        store.save_mic_muted(true).expect("save mic muted");
        assert!(store.load_mic_muted().expect("load mic muted"));
        let server_id =
            SelfSignedIdentity::generate("srv-ka83-del", IdentityRole::Server).expect("srv");
        store
            .save_paired_server(&PairedServerRecord {
                host: "127.0.0.1".to_string(),
                pinned_host: "127.0.0.1".to_string(),
                port: 9443,
                server_fp: server_id.fingerprint(),
                server_fp_hex: server_id.fingerprint_hex(),
                device_id: "cup-ka83-del".to_string(),
                auth_token: Zeroizing::new("tok-del".to_string()),
            })
            .expect("save paired");
        assert!(store.load_paired_server().expect("load").is_some());
        store.delete_paired_server().expect("delete paired");
        assert!(
            store
                .load_paired_server()
                .expect("load after del")
                .is_none()
        );
    }
}
