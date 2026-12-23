//! Binary `liva-cup-wake` (N86 PR 2, KA95).
//!
//! Đọc PCM16LE 16 kHz mono từ stdin, kiểm SHA-256 cả ba tệp model **trước khi** tạo phiên ORT,
//! phát JSON mỗi dòng (`ready`, `wake`, `stats`) ra stdout. Log lỗi ra stderr không in đường dẫn đầy đủ.
//!
//! Mã thoát:
//! - 0: hết luồng bình thường.
//! - 1: lỗi trong khi đọc stdin / chạy suy luận / ghi stdout.
//! - 2: sai đối số CLI (thiếu cờ bắt buộc, ngưỡng ngoài `[0.30, 0.95]`, tên tệp không hợp lệ).
//! - 3: xác minh SHA-256 thất bại hoặc không nạp được model ONNX.
#![forbid(unsafe_code)]

use std::io;
use std::path::PathBuf;
use std::process::ExitCode;

use liva_cup_wake::{
    DEFAULT_CLASSIFIER_FILE, DEFAULT_REFRACTORY_MS, DetectorConfig, OnnxWakeScorer, SidecarEvent,
    WakeModelHashes, read_and_verify_three_models, resolve_model_paths, run_stream, write_event,
};
use liva_wake_engine::{DEFAULT_WAKE_THRESHOLD, validate_wake_threshold};

const USAGE: &str = "dùng: liva-cup-wake --model-dir <thư mục> --melspec-sha256 <hex64> --embedding-sha256 <hex64> --classifier-sha256 <hex64> [--classifier-name <tên.onnx>] [--threshold <0.30..=0.95>] [--refractory-ms <ms>]";

#[derive(Debug, PartialEq)]
struct Args {
    model_dir: PathBuf,
    hashes: WakeModelHashes,
    classifier_name: String,
    config: DetectorConfig,
}

fn next_value(it: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    it.next().ok_or_else(|| format!("thiếu giá trị sau {flag}"))
}

fn parse_args(mut it: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut model_dir = None;
    let mut melspec_sha256 = None;
    let mut embedding_sha256 = None;
    let mut classifier_sha256 = None;
    let mut classifier_name = DEFAULT_CLASSIFIER_FILE.to_string();
    let mut threshold = DEFAULT_WAKE_THRESHOLD;
    let mut refractory_ms = DEFAULT_REFRACTORY_MS;

    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--model-dir" => model_dir = Some(PathBuf::from(next_value(&mut it, "--model-dir")?)),
            "--melspec-sha256" => melspec_sha256 = Some(next_value(&mut it, "--melspec-sha256")?),
            "--embedding-sha256" => {
                embedding_sha256 = Some(next_value(&mut it, "--embedding-sha256")?)
            }
            "--classifier-sha256" => {
                classifier_sha256 = Some(next_value(&mut it, "--classifier-sha256")?)
            }
            "--classifier-name" => classifier_name = next_value(&mut it, "--classifier-name")?,
            "--threshold" => {
                let raw = next_value(&mut it, "--threshold")?;
                let parsed: f32 = raw
                    .parse()
                    .map_err(|_| format!("giá trị --threshold không phải số thực: {raw}"))?;
                threshold = validate_wake_threshold(parsed)?;
            }
            "--refractory-ms" => {
                let raw = next_value(&mut it, "--refractory-ms")?;
                refractory_ms = raw.parse().map_err(|_| {
                    format!("giá trị --refractory-ms không phải số nguyên không âm: {raw}")
                })?;
            }
            "-h" | "--help" => return Err(USAGE.to_string()),
            other => return Err(format!("đối số không hỗ trợ: {other}\n{USAGE}")),
        }
    }

    let model_dir = model_dir.ok_or_else(|| format!("thiếu --model-dir\n{USAGE}"))?;
    let melspec_sha256 =
        melspec_sha256.ok_or_else(|| format!("thiếu --melspec-sha256\n{USAGE}"))?;
    let embedding_sha256 =
        embedding_sha256.ok_or_else(|| format!("thiếu --embedding-sha256\n{USAGE}"))?;
    let classifier_sha256 =
        classifier_sha256.ok_or_else(|| format!("thiếu --classifier-sha256\n{USAGE}"))?;

    // Kiểm sớm tên tệp và định dạng SHA-256 (64 hex) trước khi động tới hệ thống tệp (LD08-07).
    liva_cup_wake::validate_model_filename(&classifier_name)?;
    for (flag, raw) in [
        ("--melspec-sha256", melspec_sha256.as_str()),
        ("--embedding-sha256", embedding_sha256.as_str()),
        ("--classifier-sha256", classifier_sha256.as_str()),
    ] {
        let trimmed = raw.trim();
        if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("{flag} phải gồm đúng 64 ký tự hex"));
        }
    }

    Ok(Args {
        model_dir,
        hashes: WakeModelHashes {
            melspec_sha256,
            embedding_sha256,
            classifier_sha256,
        },
        classifier_name,
        config: DetectorConfig {
            threshold,
            refractory_ms,
        },
    })
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("liva-cup-wake: {msg}");
            return ExitCode::from(2);
        }
    };

    let paths = match resolve_model_paths(&args.model_dir, &args.classifier_name) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("liva-cup-wake: {e}");
            return ExitCode::from(2);
        }
    };

    // Bắt buộc đọc + xác minh SHA-256 cả ba tệp model một lần rồi nạp ORT từ chính buffer byte đó (chặn TOCTOU).
    let (verified, model_bytes) = match read_and_verify_three_models(&paths, &args.hashes) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("liva-cup-wake: xác minh model thất bại: {e}");
            return ExitCode::from(3);
        }
    };

    let mut scorer = match OnnxWakeScorer::from_verified_bytes(&model_bytes, args.config.threshold)
    {
        Ok(s) => s,
        Err(e) => {
            eprintln!("liva-cup-wake: không nạp được model: {e}");
            return ExitCode::from(3);
        }
    };

    let stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let ready = SidecarEvent::Ready {
        threshold: args.config.threshold,
        refractory_ms: args.config.refractory_ms,
        models: verified,
    };
    if let Err(e) = write_event(&mut stdout, &ready) {
        eprintln!("liva-cup-wake: lỗi ghi ready: {e}");
        return ExitCode::from(1);
    }

    match run_stream(stdin, stdout, &mut scorer, args.config) {
        Ok(_) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("liva-cup-wake: {e}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(ch: char) -> String {
        std::iter::repeat_n(ch, 64).collect()
    }

    fn parse(v: &[&str]) -> Result<Args, String> {
        parse_args(v.iter().map(|s| (*s).to_string()))
    }

    #[test]
    fn parses_required_and_optional_flags() {
        let a = parse(&[
            "--model-dir",
            "/tmp/wake",
            "--melspec-sha256",
            &hex('a'),
            "--embedding-sha256",
            &hex('b'),
            "--classifier-sha256",
            &hex('c'),
            "--classifier-name",
            "wake_lyra_best_medium.onnx",
            "--threshold",
            "0.85",
            "--refractory-ms",
            "2500",
        ])
        .expect("hợp lệ");
        assert_eq!(a.classifier_name, "wake_lyra_best_medium.onnx");
        assert_eq!(a.config.threshold, 0.85);
        assert_eq!(a.config.refractory_ms, 2500);
    }

    #[test]
    fn defaults_match_contract() {
        let a = parse(&[
            "--model-dir",
            "/tmp/wake",
            "--melspec-sha256",
            &hex('a'),
            "--embedding-sha256",
            &hex('b'),
            "--classifier-sha256",
            &hex('c'),
        ])
        .expect("hợp lệ");
        assert_eq!(a.classifier_name, DEFAULT_CLASSIFIER_FILE);
        assert_eq!(a.config.threshold, DEFAULT_WAKE_THRESHOLD);
        assert_eq!(a.config.refractory_ms, DEFAULT_REFRACTORY_MS);
    }

    #[test]
    fn rejects_missing_flags_bad_threshold_and_path_traversal() {
        assert!(parse(&[]).is_err());
        assert!(parse(&["--model-dir", "/tmp/wake"]).is_err());
        assert!(
            parse(&[
                "--model-dir",
                "/tmp/wake",
                "--melspec-sha256",
                &hex('a'),
                "--embedding-sha256",
                &hex('b'),
                "--classifier-sha256",
                &hex('c'),
                "--threshold",
                "0.29",
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "--model-dir",
                "/tmp/wake",
                "--melspec-sha256",
                &hex('a'),
                "--embedding-sha256",
                &hex('b'),
                "--classifier-sha256",
                &hex('c'),
                "--threshold",
                "0.96",
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "--model-dir",
                "/tmp/wake",
                "--melspec-sha256",
                &hex('a'),
                "--embedding-sha256",
                &hex('b'),
                "--classifier-sha256",
                &hex('c'),
                "--classifier-name",
                "../evil.onnx",
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "--model-dir",
                "/tmp/wake",
                "--melspec-sha256",
                "not-hex",
                "--embedding-sha256",
                &hex('b'),
                "--classifier-sha256",
                &hex('c'),
            ])
            .is_err()
        );
    }
}
