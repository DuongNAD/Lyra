//! Test model thật của `liva-cup-wake` — chỉ chạy khi có biến môi trường trỏ tới tệp ngoài repo.
//!
//! Biến môi trường:
//! - `LIVA_CUP_WAKE_MODEL_DIR`: thư mục chứa `wakeword_melspec.onnx`, `wakeword_embedding.onnx` và classifier.
//! - `LIVA_CUP_WAKE_MELSPEC_SHA256`, `LIVA_CUP_WAKE_EMBEDDING_SHA256`, `LIVA_CUP_WAKE_CLASSIFIER_SHA256`
//! - `LIVA_CUP_WAKE_WAV`: tệp WAV PCM16 mono 16 kHz có từ đánh thức (ngoài repo).
//! - Tuỳ chọn: `LIVA_CUP_WAKE_CLASSIFIER_NAME`, `LIVA_CUP_WAKE_THRESHOLD`, `LIVA_CUP_WAKE_REFRACTORY_MS`.
#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use liva_cup_wake::SidecarEvent;

fn env_var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|s| !s.trim().is_empty())
}

fn read_wav_pcm16_mono(path: &Path) -> Vec<u8> {
    let bytes = std::fs::read(path).expect("đọc WAV");
    assert!(bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE");
    let mut pos = 12;
    let mut valid_fmt = false;
    let mut data = None;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        pos += 8;
        let end = pos.saturating_add(size).min(bytes.len());
        if id == b"fmt " && end - pos >= 16 {
            let fmt = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]);
            let ch = u16::from_le_bytes([bytes[pos + 2], bytes[pos + 3]]);
            let sr = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap());
            let bits = u16::from_le_bytes([bytes[pos + 14], bytes[pos + 15]]);
            assert!(
                fmt == 1 && ch == 1 && sr == 16_000 && bits == 16,
                "WAV phải là PCM16 mono 16 kHz"
            );
            valid_fmt = true;
        } else if id == b"data" {
            data = Some(bytes[pos..end].to_vec());
        }
        pos = end.saturating_add(size % 2);
    }
    assert!(valid_fmt, "thiếu chunk fmt");
    data.expect("thiếu chunk data")
}

#[test]
fn ka95_real_wake_sidecar_env_gated() {
    let (Some(model_dir), Some(mel_sha), Some(emb_sha), Some(cls_sha), Some(wav)) = (
        env_var("LIVA_CUP_WAKE_MODEL_DIR"),
        env_var("LIVA_CUP_WAKE_MELSPEC_SHA256"),
        env_var("LIVA_CUP_WAKE_EMBEDDING_SHA256"),
        env_var("LIVA_CUP_WAKE_CLASSIFIER_SHA256"),
        env_var("LIVA_CUP_WAKE_WAV"),
    ) else {
        eprintln!("bỏ qua ka95_real_wake_sidecar_env_gated: thiếu biến môi trường LIVA_CUP_WAKE_*");
        return;
    };

    let pcm = read_wav_pcm16_mono(&PathBuf::from(wav));
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_liva-cup-wake"));
    cmd.args([
        "--model-dir",
        &model_dir,
        "--melspec-sha256",
        &mel_sha,
        "--embedding-sha256",
        &emb_sha,
        "--classifier-sha256",
        &cls_sha,
    ]);
    if let Some(name) = env_var("LIVA_CUP_WAKE_CLASSIFIER_NAME") {
        cmd.args(["--classifier-name", &name]);
    }
    if let Some(thr) = env_var("LIVA_CUP_WAKE_THRESHOLD") {
        cmd.args(["--threshold", &thr]);
    }
    if let Some(refr) = env_var("LIVA_CUP_WAKE_REFRACTORY_MS") {
        cmd.args(["--refractory-ms", &refr]);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .spawn()
        .expect("chạy liva-cup-wake");
    {
        let mut stdin = child.stdin.take().expect("stdin");
        for chunk in pcm.chunks(6400) {
            stdin.write_all(chunk).expect("ghi PCM");
        }
    }
    let mut stdout = String::new();
    child
        .stdout
        .take()
        .expect("stdout")
        .read_to_string(&mut stdout)
        .expect("đọc stdout");
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut stderr)
        .expect("đọc stderr");
    let status = child.wait().expect("wait");
    assert!(status.success(), "thoát {status}: {stderr}");

    let events: Vec<SidecarEvent> = stdout
        .lines()
        .map(|l| serde_json::from_str(l).expect("JSON"))
        .collect();
    assert!(
        matches!(events.first(), Some(SidecarEvent::Ready { .. })),
        "dòng đầu phải là ready: {events:?}"
    );
    assert!(
        matches!(events.last(), Some(SidecarEvent::Stats { .. })),
        "dòng cuối phải là stats: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, SidecarEvent::Wake { .. })),
        "WAV có từ đánh thức phải phát ít nhất 1 wake: {events:?}"
    );
}
