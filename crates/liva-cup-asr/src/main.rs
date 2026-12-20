//! `liva-cup-asr`: sidecar nhận lệnh ngoại tuyến của Cốc (N44, KA71).
//!
//! ```text
//! liva-cup-asr [--vosk-lib <libvosk>] [--grammar <ngu_phap.json>] [--vosk-log] --model-dir <thư mục model>
//! ```
//!
//! `liva-cup-bridge` chạy chương trình này với các đối số trong `--offline-asr-sidecar-arg`, rồi tự
//! thêm `--model-dir <thư mục đã kiểm SHA-256>`. Môi trường con bị dọn sạch (`env_clear`), nên mọi
//! cấu hình đi qua đối số, không qua biến môi trường.
//!
//! Tìm `libvosk` theo thứ tự: `--vosk-lib`; cạnh tệp thực thi; `../lib/` so với tệp thực thi;
//! cuối cùng là tên trần để hệ điều hành tự tìm.
//!
//! Mã thoát: 0 hết luồng bình thường; 2 sai đối số; 3 không nạp được thư viện, model hay ngữ pháp;
//! 1 lỗi khi đang chạy.
#![forbid(unsafe_code)]

use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use liva_cup_asr::vosk::VoskGrammarEngine;
use liva_cup_asr::{GRAMMAR_VI_JSON, read_grammar_file, run_stream};
use liva_vosk_ffi::default_library_file_name;

struct Args {
    model_dir: PathBuf,
    vosk_lib: Option<PathBuf>,
    grammar: Option<PathBuf>,
    vosk_log: bool,
}

const USAGE: &str = "dùng: liva-cup-asr [--vosk-lib <libvosk>] [--grammar <ngu_phap.json>] [--vosk-log] --model-dir <thư mục model>";

fn parse_args(mut it: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut model_dir = None;
    let mut vosk_lib = None;
    let mut grammar = None;
    let mut vosk_log = false;
    while let Some(a) = it.next() {
        match a.as_str() {
            "--model-dir" => {
                model_dir = Some(PathBuf::from(
                    it.next().ok_or("thiếu giá trị sau --model-dir")?,
                ))
            }
            "--vosk-lib" => {
                vosk_lib = Some(PathBuf::from(
                    it.next().ok_or("thiếu giá trị sau --vosk-lib")?,
                ))
            }
            "--grammar" => {
                grammar = Some(PathBuf::from(
                    it.next().ok_or("thiếu giá trị sau --grammar")?,
                ))
            }
            "--vosk-log" => vosk_log = true,
            "-h" | "--help" => return Err(USAGE.to_string()),
            other => return Err(format!("đối số không hỗ trợ: {other}\n{USAGE}")),
        }
    }
    Ok(Args {
        model_dir: model_dir.ok_or_else(|| format!("thiếu --model-dir\n{USAGE}"))?,
        vosk_lib,
        grammar,
        vosk_log,
    })
}

fn resolve_library(explicit: Option<&Path>) -> PathBuf {
    if let Some(p) = explicit {
        return p.to_path_buf();
    }
    let name = default_library_file_name();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for cand in [dir.join(name), dir.join("../lib").join(name)] {
            if cand.is_file() {
                return cand;
            }
        }
    }
    PathBuf::from(name)
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("liva-cup-asr: {msg}");
            return ExitCode::from(2);
        }
    };
    let grammar = match &args.grammar {
        Some(p) => match read_grammar_file(p) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("liva-cup-asr: không đọc được ngữ pháp {}: {e}", p.display());
                return ExitCode::from(3);
            }
        },
        None => GRAMMAR_VI_JSON.to_string(),
    };
    if serde_json::from_str::<Vec<String>>(&grammar).is_err() {
        eprintln!("liva-cup-asr: ngữ pháp phải là mảng JSON các câu");
        return ExitCode::from(3);
    }
    let lib = resolve_library(args.vosk_lib.as_deref());
    let mut engine = match VoskGrammarEngine::new(&lib, &args.model_dir, &grammar, !args.vosk_log) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("liva-cup-asr: {e}");
            return ExitCode::from(3);
        }
    };
    let stdin = io::stdin().lock();
    let stdout = io::stdout().lock();
    match run_stream(stdin, stdout, &mut engine) {
        Ok(_) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("liva-cup-asr: {e}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Result<Args, String> {
        parse_args(v.iter().map(|s| (*s).to_string()))
    }

    #[test]
    fn parses_bridge_style_arguments() {
        let a = args(&[
            "--vosk-lib",
            "/opt/liva/lib/libvosk.so",
            "--model-dir",
            "/m",
        ])
        .expect("hợp lệ");
        assert_eq!(a.model_dir, PathBuf::from("/m"));
        assert_eq!(a.vosk_lib, Some(PathBuf::from("/opt/liva/lib/libvosk.so")));
        assert!(!a.vosk_log);
    }

    #[test]
    fn rejects_missing_model_dir_and_unknown_flags() {
        assert!(args(&[]).is_err());
        assert!(args(&["--model-dir"]).is_err());
        assert!(args(&["--model-dir", "/m", "--mo-cong", "9000"]).is_err());
    }

    #[test]
    fn explicit_library_path_wins() {
        assert_eq!(
            resolve_library(Some(Path::new("/x/libvosk.so"))),
            PathBuf::from("/x/libvosk.so")
        );
    }
}
