#![forbid(unsafe_code)]
//! `liva-cup-bridge --print-offline-model-sha256 <thư mục>` (KA71): in đúng mã băm mà cầu nối kiểm
//! trước khi chạy sidecar ASR, để `install.sh --offline-asr` ghi vào `--offline-asr-model-sha256`.

use std::process::Command;

use liva_cup_bridge::compute_model_dir_sha256;

fn bridge_bin() -> &'static str {
    env!("CARGO_BIN_EXE_liva-cup-bridge")
}

#[test]
fn prints_the_same_hash_the_bridge_verifies() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(dir.path().join("am")).expect("mkdir");
    std::fs::write(dir.path().join("am/final.mdl"), b"mo-hinh-thu-ka71").expect("write");
    std::fs::write(dir.path().join("README"), b"vosk").expect("write");
    let expected = compute_model_dir_sha256(dir.path()).expect("hash");

    let out = Command::new(bridge_bin())
        .arg("--print-offline-model-sha256")
        .arg(dir.path())
        .output()
        .expect("chạy liva-cup-bridge");
    assert!(out.status.success(), "{out:?}");
    let printed = String::from_utf8(out.stdout).expect("utf8");
    assert_eq!(printed.trim(), expected);
    assert_eq!(printed.trim().len(), 64);
}

#[test]
fn empty_or_missing_model_dir_fails_closed() {
    let empty = tempfile::tempdir().expect("tempdir");
    let out = Command::new(bridge_bin())
        .arg("--print-offline-model-sha256")
        .arg(empty.path())
        .output()
        .expect("chạy liva-cup-bridge");
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());

    let out = Command::new(bridge_bin())
        .arg("--print-offline-model-sha256")
        .arg(empty.path().join("khong-co"))
        .output()
        .expect("chạy liva-cup-bridge");
    assert_eq!(out.status.code(), Some(2));
}
