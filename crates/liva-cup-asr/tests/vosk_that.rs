//! Chạy `liva-cup-asr` thật với libvosk + `vosk-model-small-vn-0.4` trên bộ câu K105 đọc bằng Piper.
//!
//! Chỉ chạy khi có đủ biến môi trường (CI không có model nên tự bỏ qua):
//! - `LIVA_CUP_ASR_VOSK_LIB`   đường dẫn libvosk (`.so`/`.dylib`)
//! - `LIVA_CUP_ASR_VOSK_MODEL` thư mục model Vosk
//! - `LIVA_CUP_ASR_BO_CAU`     `bo_cau_thu.json` của K105
//! - `LIVA_CUP_ASR_WAV_DIR`    thư mục `<id>.wav` (PCM16 16 kHz mono)
//! - `LIVA_CUP_ASR_BAO_CAO`    (tuỳ chọn) nơi ghi JSON kết quả từng câu
//!
//! Giọng tổng hợp một giọng Bắc, âm thanh sạch: KHÔNG đại diện giọng thật ba miền.
#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use liva_cup_bridge::offline_command::{
    MAX_TIMER_SECS, MIN_TIMER_SECS, OfflineCommand, TimerCommand, VolumeCommand,
    parse_offline_command,
};
use liva_cup_bridge::offline_mode::SidecarTranscriptLine;
use serde::Deserialize;

#[derive(Deserialize)]
struct Row {
    id: String,
    nhom: String,
    cau: String,
    y_mong_doi: Option<String>,
    giay_mong_doi: Option<u32>,
    smoke: u8,
}

fn env_path(k: &str) -> Option<PathBuf> {
    std::env::var_os(k).map(PathBuf::from)
}

/// Đọc WAV PCM16 mono 16 kHz, trả byte dữ liệu thô.
fn read_wav_pcm(p: &Path) -> Vec<u8> {
    let b = std::fs::read(p).expect("đọc WAV");
    assert_eq!(&b[0..4], b"RIFF", "{}", p.display());
    let mut i = 12;
    let mut fmt_ok = false;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
        let body = &b[i + 8..(i + 8 + len).min(b.len())];
        if id == b"fmt " {
            let fmt = u16::from_le_bytes([body[0], body[1]]);
            let ch = u16::from_le_bytes([body[2], body[3]]);
            let rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            let bits = u16::from_le_bytes([body[14], body[15]]);
            assert_eq!((fmt, ch, rate, bits), (1, 1, 16_000, 16), "{}", p.display());
            fmt_ok = true;
        } else if id == b"data" {
            assert!(fmt_ok, "thiếu fmt trước data");
            return body.to_vec();
        }
        i += 8 + len + (len & 1);
    }
    panic!("WAV không có data: {}", p.display());
}

fn expected(r: &Row) -> Option<OfflineCommand> {
    match r.y_mong_doi.as_deref() {
        Some("hoi_gio") => Some(OfflineCommand::GetTime),
        Some("tang_am_luong") => Some(OfflineCommand::Volume(VolumeCommand::Delta(15))),
        Some("giam_am_luong") => Some(OfflineCommand::Volume(VolumeCommand::Delta(-15))),
        Some("hen_gio") => {
            let s = r.giay_mong_doi?;
            (MIN_TIMER_SECS..=MAX_TIMER_SECS)
                .contains(&s)
                .then_some(OfflineCommand::Timer(TimerCommand::Set {
                    duration_secs: s,
                }))
        }
        _ => None,
    }
}

#[test]
fn real_vosk_on_k105_piper_set() {
    let (Some(lib), Some(model), Some(bo_cau), Some(wav_dir)) = (
        env_path("LIVA_CUP_ASR_VOSK_LIB"),
        env_path("LIVA_CUP_ASR_VOSK_MODEL"),
        env_path("LIVA_CUP_ASR_BO_CAU"),
        env_path("LIVA_CUP_ASR_WAV_DIR"),
    ) else {
        eprintln!("bỏ qua real_vosk_on_k105_piper_set: thiếu biến môi trường LIVA_CUP_ASR_*");
        return;
    };
    let bin = env!("CARGO_BIN_EXE_liva-cup-asr");
    let rows: Vec<Row> =
        serde_json::from_str(&std::fs::read_to_string(&bo_cau).expect("đọc bộ câu"))
            .expect("JSON bộ câu");
    let mut report = Vec::new();
    let (mut n_in, mut ok_in, mut n_out, mut false_out) = (0, 0, 0, 0);
    let mut decode = Vec::new();
    let mut wall = Vec::new();
    for r in rows.iter().filter(|r| r.smoke == 1) {
        let wav = wav_dir.join(format!("{}.wav", r.id));
        if !wav.is_file() {
            continue;
        }
        let pcm = read_wav_pcm(&wav);
        let t = Instant::now();
        let mut child = Command::new(bin)
            .args(["--vosk-lib"])
            .arg(&lib)
            .arg("--model-dir")
            .arg(&model)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear()
            .spawn()
            .expect("chạy liva-cup-asr");
        {
            let mut stdin = child.stdin.take().expect("stdin");
            for chunk in pcm.chunks(8000) {
                stdin.write_all(chunk).expect("ghi PCM");
            }
            // thêm 0,5 s im lặng như cuối câu nói thật
            stdin.write_all(&vec![0u8; 16_000]).expect("ghi im lặng");
        }
        let mut out = String::new();
        child
            .stdout
            .take()
            .expect("stdout")
            .read_to_string(&mut out)
            .expect("đọc stdout");
        let mut err = String::new();
        child
            .stderr
            .take()
            .expect("stderr")
            .read_to_string(&mut err)
            .expect("đọc stderr");
        let status = child.wait().expect("chờ tiến trình");
        let wall_ms = t.elapsed().as_secs_f64() * 1000.0;
        assert!(status.success(), "{} thoát {status}: {err}", r.id);
        let lines: Vec<SidecarTranscriptLine> = out
            .lines()
            .map(|l| {
                assert!(l.len() < 4096);
                serde_json::from_str(l).expect("dòng JSON hợp đồng")
            })
            .collect();
        let got = lines
            .iter()
            .rev()
            .find_map(|l| parse_offline_command(&l.text));
        let want = expected(r);
        let correct = got == want;
        if r.nhom == "ngoai_mien" {
            n_out += 1;
            if got.is_some() {
                false_out += 1;
            }
        } else {
            n_in += 1;
            if correct {
                ok_in += 1;
            }
        }
        decode.extend(lines.iter().map(|l| l.decode_ms));
        wall.push(wall_ms);
        report.push(serde_json::json!({
            "id": r.id, "nhom": r.nhom, "cau": r.cau,
            "ra": lines.iter().map(|l| l.text.clone()).collect::<Vec<_>>(),
            "confidence": lines.iter().map(|l| l.confidence).collect::<Vec<_>>(),
            "decode_ms": lines.iter().map(|l| l.decode_ms).collect::<Vec<_>>(),
            "lenh": format!("{got:?}"), "mong_doi": format!("{want:?}"), "dung": correct,
            "wall_ms": wall_ms,
        }));
    }
    decode.sort_unstable();
    wall.sort_by(f64::total_cmp);
    let pct = |v: &[u64], p: f64| {
        v.get(((v.len() as f64 * p).ceil() as usize).saturating_sub(1))
            .copied()
    };
    let pctf = |v: &[f64], p: f64| {
        v.get(((v.len() as f64 * p).ceil() as usize).saturating_sub(1))
            .copied()
    };
    let summary = serde_json::json!({
        "trong_mien_dung": format!("{ok_in}/{n_in}"),
        "ngoai_mien_nhan_nham": format!("{false_out}/{n_out}"),
        "decode_ms_p50": pct(&decode, 0.5), "decode_ms_p95": pct(&decode, 0.95),
        "wall_ms_p50_gom_nap_model": pctf(&wall, 0.5), "wall_ms_p95_gom_nap_model": pctf(&wall, 0.95),
        "so_dong": decode.len(),
    });
    eprintln!("KẾT QUẢ KA71: {summary}");
    if let Some(out) = env_path("LIVA_CUP_ASR_BAO_CAO") {
        std::fs::write(
            out,
            serde_json::to_string_pretty(&serde_json::json!({"tom_tat": summary, "cau": report}))
                .expect("json"),
        )
        .expect("ghi báo cáo");
    }
    assert!(n_in > 0, "không có WAV nào trong {}", wav_dir.display());
    assert!(ok_in > 0, "chương trình thật không ra lệnh đúng nào");
}
