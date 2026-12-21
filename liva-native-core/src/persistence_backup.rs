//! Transactionally safe SQLite backup and offline restore.

use crate::db::DatabasePool;
use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MANIFEST_VERSION: u32 = 2;

#[derive(Debug)]
pub struct BackupRestoreError(String);

impl BackupRestoreError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl Display for BackupRestoreError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for BackupRestoreError {}

impl From<std::io::Error> for BackupRestoreError {
    fn from(error: std::io::Error) -> Self {
        Self(error.to_string())
    }
}

impl From<rusqlite::Error> for BackupRestoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self(error.to_string())
    }
}

impl From<serde_json::Error> for BackupRestoreError {
    fn from(error: serde_json::Error) -> Self {
        Self(error.to_string())
    }
}

impl From<r2d2::Error> for BackupRestoreError {
    fn from(error: r2d2::Error) -> Self {
        Self(error.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupMetadata {
    pub manifest_version: u32,
    pub created_unix_ms: u128,
    pub bytes: u64,
    pub sha256: String,
    pub schema_version: i64,
    /// Fingerprint không bí mật của khóa mã hóa cần để đọc dữ liệu trong backup.
    pub key_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreOutcome {
    pub restored_bytes: u64,
    pub rollback_path: Option<PathBuf>,
}

struct RemoveOnDrop {
    path: PathBuf,
    armed: bool,
}

impl RemoveOnDrop {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub fn backup_manifest_path(backup_path: &Path) -> PathBuf {
    let mut name = backup_path.as_os_str().to_os_string();
    name.push(".manifest.json");
    PathBuf::from(name)
}

fn temporary_sibling(path: &Path, label: &str) -> Result<PathBuf, BackupRestoreError> {
    let parent = path
        .parent()
        .ok_or_else(|| BackupRestoreError::new("path has no parent directory"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| BackupRestoreError::new("path has no UTF-8 file name"))?;
    Ok(parent.join(format!(".{file_name}.{label}.{}.tmp", uuid::Uuid::new_v4())))
}

fn sha256_file(path: &Path) -> Result<(u64, String), BackupRestoreError> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut bytes = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        bytes += count as u64;
    }
    Ok((bytes, hex::encode(digest.finalize())))
}

fn validate_sqlite(path: &Path) -> Result<i64, BackupRestoreError> {
    // SQLite's FTS5 quick_check invokes its internal `integrity-check` command,
    // which requires a writable handle even though it does not persist changes.
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let quick_check: String = connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    if quick_check != "ok" {
        return Err(BackupRestoreError::new(format!(
            "SQLite quick_check failed: {quick_check}"
        )));
    }

    let mut foreign_key_check = connection.prepare("PRAGMA foreign_key_check")?;
    let mut violations = foreign_key_check.query([])?;
    if let Some(row) = violations.next()? {
        let table: String = row.get(0)?;
        return Err(BackupRestoreError::new(format!(
            "SQLite foreign_key_check failed in table {table}"
        )));
    }
    drop(violations);
    drop(foreign_key_check);

    connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(Into::into)
}

fn sync_file(path: &Path) -> Result<(), BackupRestoreError> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?
        .sync_all()?;
    Ok(())
}

fn is_valid_key_id(key_id: &str) -> bool {
    key_id.len() == 32 && key_id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn ensure_not_symlink(path: &Path, label: &str) -> Result<(), BackupRestoreError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(BackupRestoreError::new(format!(
            "{label} must not be a symlink: {}",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

fn copy_and_sha256_file(
    source: &Path,
    destination: &Path,
) -> Result<(u64, String), BackupRestoreError> {
    let mut reader = File::open(source)?;
    let mut writer = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    let mut digest = Sha256::new();
    let mut bytes = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        writer.write_all(&buffer[..count])?;
        digest.update(&buffer[..count]);
        bytes += count as u64;
    }
    writer.sync_all()?;
    Ok((bytes, hex::encode(digest.finalize())))
}

pub fn backup_database(
    pool: &DatabasePool,
    destination: &Path,
    key_id: &str,
) -> Result<BackupMetadata, BackupRestoreError> {
    if !is_valid_key_id(key_id) {
        return Err(BackupRestoreError::new(
            "invalid encryption key id; expected 16-byte hex fingerprint",
        ));
    }
    let manifest_path = backup_manifest_path(destination);
    if destination.exists() || manifest_path.exists() {
        return Err(BackupRestoreError::new(
            "backup destination or manifest already exists",
        ));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| BackupRestoreError::new("backup path has no parent"))?;
    std::fs::create_dir_all(parent)?;

    let temporary_database = temporary_sibling(destination, "backup")?;
    let temporary_manifest = temporary_sibling(&manifest_path, "manifest")?;
    let mut database_guard = RemoveOnDrop::new(temporary_database.clone());
    let mut manifest_guard = RemoveOnDrop::new(temporary_manifest.clone());

    let temp_db_path = temporary_database.clone();
    pool.writer_actor
        .blocking_execute(move |source| {
            source
                .backup(DatabaseName::Main, &temp_db_path, None)
                .map_err(|error| format!("online backup failed: {error}"))
        })
        .map_err(BackupRestoreError::new)?;
    let schema_version = validate_sqlite(&temporary_database)
        .map_err(|error| BackupRestoreError::new(format!("backup validation failed: {error}")))?;
    sync_file(&temporary_database)
        .map_err(|error| BackupRestoreError::new(format!("backup fsync failed: {error}")))?;
    let (bytes, sha256) = sha256_file(&temporary_database)
        .map_err(|error| BackupRestoreError::new(format!("backup hash failed: {error}")))?;
    let metadata = BackupMetadata {
        manifest_version: MANIFEST_VERSION,
        created_unix_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| BackupRestoreError::new(error.to_string()))?
            .as_millis(),
        bytes,
        sha256,
        schema_version,
        key_id: key_id.to_ascii_lowercase(),
    };

    let manifest_json = serde_json::to_vec_pretty(&metadata)?;
    {
        let mut manifest = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary_manifest)?;
        manifest.write_all(&manifest_json)?;
        manifest.sync_all()?;
    }

    std::fs::rename(&temporary_database, destination).map_err(|error| {
        BackupRestoreError::new(format!("backup atomic rename failed: {error}"))
    })?;
    database_guard.disarm();
    if let Err(error) = std::fs::rename(&temporary_manifest, &manifest_path) {
        let _ = std::fs::remove_file(destination);
        return Err(error.into());
    }
    manifest_guard.disarm();
    Ok(metadata)
}

fn sidecar_path(database: &Path, suffix: &str) -> PathBuf {
    let mut path = database.as_os_str().to_os_string();
    path.push(suffix);
    PathBuf::from(path)
}

pub fn restore_database(
    backup: &Path,
    target: &Path,
    expected_key_id: &str,
) -> Result<RestoreOutcome, BackupRestoreError> {
    if !is_valid_key_id(expected_key_id) {
        return Err(BackupRestoreError::new(
            "invalid expected encryption key id; expected 16-byte hex fingerprint",
        ));
    }
    let manifest_path = backup_manifest_path(backup);
    ensure_not_symlink(backup, "backup file")?;
    ensure_not_symlink(&manifest_path, "backup manifest")?;
    ensure_not_symlink(target, "restore target")?;

    let manifest: BackupMetadata = serde_json::from_slice(&std::fs::read(&manifest_path)?)?;
    if manifest.manifest_version != MANIFEST_VERSION {
        return Err(BackupRestoreError::new(
            "unsupported backup manifest version",
        ));
    }
    if !is_valid_key_id(&manifest.key_id) || !manifest.key_id.eq_ignore_ascii_case(expected_key_id)
    {
        return Err(BackupRestoreError::new(
            "encryption key does not match backup manifest",
        ));
    }

    let parent = target
        .parent()
        .ok_or_else(|| BackupRestoreError::new("restore target has no parent"))?;
    if !parent.as_os_str().is_empty() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary_target = temporary_sibling(target, "restore")?;
    let mut temporary_guard = RemoveOnDrop::new(temporary_target.clone());

    // LD24-03: sao chép từ một handle mở duy nhất đồng thời băm SHA-256 trên đúng luồng byte đã ghi
    // (triệt tiêu TOCTOU giữa bước băm và bước restore, đồng thời hỗ trợ tệp backup chỉ-đọc).
    let (bytes, digest) = copy_and_sha256_file(backup, &temporary_target)?;
    if bytes != manifest.bytes || !digest.eq_ignore_ascii_case(&manifest.sha256) {
        return Err(BackupRestoreError::new(
            "backup size or SHA-256 does not match manifest",
        ));
    }
    let schema_version = validate_sqlite(&temporary_target)?;
    if schema_version != manifest.schema_version {
        return Err(BackupRestoreError::new(
            "backup schema version does not match manifest",
        ));
    }
    sync_file(&temporary_target)?;

    let mut moved_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
    let rollback_path = if target.exists() {
        let rollback = temporary_sibling(target, "pre-restore")?.with_extension("sqlite.rollback");
        std::fs::rename(target, &rollback)?;
        for suffix in ["-wal", "-shm"] {
            let source_sidecar = sidecar_path(target, suffix);
            if source_sidecar.exists() {
                let rollback_sidecar = sidecar_path(&rollback, suffix);
                if let Err(error) = std::fs::rename(&source_sidecar, &rollback_sidecar) {
                    let mut rollback_errs = Vec::new();
                    for (original, moved) in moved_sidecars.iter().rev() {
                        if let Err(rb_err) = std::fs::rename(moved, original) {
                            rollback_errs.push(format!("{}: {rb_err}", moved.display()));
                        }
                    }
                    if let Err(rb_err) = std::fs::rename(&rollback, target) {
                        rollback_errs.push(format!(
                            "cannot restore {} to {}: {rb_err}",
                            rollback.display(),
                            target.display()
                        ));
                    }
                    let extra = if rollback_errs.is_empty() {
                        String::new()
                    } else {
                        format!(
                            "; rollback ALSO FAILED (manual recovery at {}): {}",
                            rollback.display(),
                            rollback_errs.join("; ")
                        )
                    };
                    return Err(BackupRestoreError::new(format!(
                        "failed to preserve SQLite sidecar {}: {error}{extra}",
                        source_sidecar.display()
                    )));
                }
                moved_sidecars.push((source_sidecar, rollback_sidecar));
            }
        }
        Some(rollback)
    } else {
        for suffix in ["-wal", "-shm"] {
            let orphan = sidecar_path(target, suffix);
            if orphan.exists() {
                let _ = std::fs::remove_file(&orphan);
            }
        }
        None
    };

    if let Err(error) = std::fs::rename(&temporary_target, target) {
        let mut rollback_errs = Vec::new();
        for (original, moved) in moved_sidecars.iter().rev() {
            if let Err(rb_err) = std::fs::rename(moved, original) {
                rollback_errs.push(format!("{}: {rb_err}", moved.display()));
            }
        }
        if let Some(rollback) = &rollback_path
            && let Err(rb_err) = std::fs::rename(rollback, target)
        {
            rollback_errs.push(format!(
                "cannot restore {} to {}: {rb_err}",
                rollback.display(),
                target.display()
            ));
        }
        if !rollback_errs.is_empty() {
            let rb_hint = rollback_path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "<none>".to_string());
            return Err(BackupRestoreError::new(format!(
                "restore rename failed ({error}); rollback ALSO FAILED (manual recovery at {rb_hint}): {}",
                rollback_errs.join("; ")
            )));
        }
        return Err(error.into());
    }
    temporary_guard.disarm();

    Ok(RestoreOutcome {
        restored_bytes: bytes,
        rollback_path,
    })
}

#[cfg(test)]
mod ld24_tests {
    use super::*;

    #[test]
    fn ld24_06_restore_rejects_empty_expected_key_id() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pool = DatabasePool::new_in_memory().expect("in-memory db");
        let backup = dir.path().join("snap.sqlite");
        let key_id = "0123456789abcdef0123456789abcdef";
        let mut meta = backup_database(&pool, &backup, key_id).expect("backup");
        meta.key_id = String::new();
        std::fs::write(
            backup_manifest_path(&backup),
            serde_json::to_vec_pretty(&meta).unwrap(),
        )
        .expect("rewrite forged manifest");

        let target = dir.path().join("restored.sqlite");
        let err = restore_database(&backup, &target, "");
        assert!(
            err.is_err(),
            "restore_database phải từ chối expected_key_id rỗng hoặc không đủ 32 hex"
        );
    }

    #[test]
    fn ld24_03_restore_works_on_readonly_backup_and_uppercase_manifest_sha256() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pool = DatabasePool::new_in_memory().expect("in-memory db");
        let backup = dir.path().join("readonly_snap.sqlite");
        let key_id = "0123456789abcdef0123456789abcdef";
        let mut meta = backup_database(&pool, &backup, key_id).expect("backup");
        meta.sha256 = meta.sha256.to_ascii_uppercase();
        std::fs::write(
            backup_manifest_path(&backup),
            serde_json::to_vec_pretty(&meta).unwrap(),
        )
        .expect("rewrite manifest uppercase sha256");

        let mut perms = std::fs::metadata(&backup).expect("meta").permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&backup, perms).expect("set readonly");

        let target = dir.path().join("restored_ro.sqlite");
        let res = restore_database(&backup, &target, &key_id.to_ascii_uppercase());

        // Mở lại quyền ghi trước khi tempdir drop trên Windows.
        let mut restore_perms = std::fs::metadata(&backup).expect("meta2").permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        restore_perms.set_readonly(false);
        let _ = std::fs::set_permissions(&backup, restore_perms);

        assert!(
            res.is_ok(),
            "restore_database phải đọc được backup chỉ-đọc qua một handle duy nhất và chấp nhận SHA-256 hex hoa: {res:?}"
        );
    }
}
