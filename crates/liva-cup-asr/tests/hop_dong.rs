//! Test hợp đồng stdin/stdout của `liva-cup-asr` bằng PCM tổng hợp và engine giả (không cần model).
//!
//! Engine giả chia câu theo năng lượng: mẫu |x| ≥ 1000 là "đang nói", 0,3 s im lặng thì chốt câu.
//! Biên độ của câu (đỉnh) chọn văn bản, để kiểm thứ tự, ranh giới byte lẻ và chốt câu khi đóng stdin.
#![forbid(unsafe_code)]

use std::io::{self, Read};

use liva_cup_asr::{AsrEngine, MAX_LINE_BYTES, StreamError, Utterance, run_stream};
use liva_cup_bridge::offline_command::{OfflineCommand, VolumeCommand, parse_offline_command};
use liva_cup_bridge::offline_mode::SidecarTranscriptLine;

const SPEECH_THRESHOLD: i32 = 1000;
const END_SILENCE_SAMPLES: usize = 4800; // 0,3 s ở 16 kHz

#[derive(Default)]
struct EnergyEngine {
    in_speech: bool,
    peak: i32,
    silence: usize,
    long_text: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("lỗi engine giả")]
struct FakeError;

impl EnergyEngine {
    fn text_for_peak(&self) -> String {
        if self.long_text {
            return "mấy giờ rồi ".repeat(800);
        }
        match self.peak {
            p if p >= 12_000 => "[unk]".to_string(),
            p if p >= 6_000 => "tăng âm lượng".to_string(),
            _ => "mấy giờ rồi".to_string(),
        }
    }

    fn close(&mut self) -> Option<Utterance> {
        if !self.in_speech {
            return None;
        }
        let u = Utterance {
            text: self.text_for_peak(),
            confidence: 0.9,
        };
        self.in_speech = false;
        self.peak = 0;
        self.silence = 0;
        Some(u)
    }
}

impl AsrEngine for EnergyEngine {
    type Error = FakeError;

    fn accept(&mut self, pcm: &[i16]) -> Result<Option<Utterance>, FakeError> {
        let mut out = None;
        for &s in pcm {
            let a = i32::from(s).abs();
            if a >= SPEECH_THRESHOLD {
                self.in_speech = true;
                self.peak = self.peak.max(a);
                self.silence = 0;
            } else if self.in_speech {
                self.silence += 1;
                if self.silence >= END_SILENCE_SAMPLES && out.is_none() {
                    out = self.close();
                }
            }
        }
        Ok(out)
    }

    fn finish(&mut self) -> Result<Option<Utterance>, FakeError> {
        Ok(self.close())
    }
}

/// Engine luôn lỗi ở khúc đầu.
struct BrokenEngine;

impl AsrEngine for BrokenEngine {
    type Error = FakeError;
    fn accept(&mut self, _pcm: &[i16]) -> Result<Option<Utterance>, FakeError> {
        Err(FakeError)
    }
    fn finish(&mut self) -> Result<Option<Utterance>, FakeError> {
        Ok(None)
    }
}

fn tone(amplitude: i16, ms: usize) -> Vec<i16> {
    let n = 16 * ms;
    (0..n)
        .map(|i| {
            let t = i as f32 / 16_000.0;
            (f32::from(amplitude) * (2.0 * std::f32::consts::PI * 220.0 * t).sin()) as i16
        })
        .collect()
}

fn silence(ms: usize) -> Vec<i16> {
    vec![0; 16 * ms]
}

fn to_bytes(samples: &[i16]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// Đọc lần lượt 1, 2, 3, 1, 2, 3… byte mỗi lần, để mọi mẫu đều có lúc bị cắt giữa hai byte.
struct DribbleReader {
    data: Vec<u8>,
    pos: usize,
    step: usize,
}

impl Read for DribbleReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.data.len() {
            return Ok(0);
        }
        self.step = self.step % 3 + 1;
        let n = self.step.min(buf.len()).min(self.data.len() - self.pos);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

fn run(input: impl Read, engine: &mut impl AsrEngine) -> (Vec<String>, liva_cup_asr::StreamStats) {
    let mut out = Vec::new();
    let stats = run_stream(input, &mut out, engine).expect("run_stream không lỗi");
    let text = String::from_utf8(out).expect("stdout là UTF-8");
    (text.lines().map(str::to_string).collect(), stats)
}

fn two_commands_pcm() -> Vec<i16> {
    let mut pcm = silence(200);
    pcm.extend(tone(3000, 600)); // "mấy giờ rồi"
    pcm.extend(silence(500));
    pcm.extend(tone(8000, 600)); // "tăng âm lượng"
    pcm.extend(silence(500));
    pcm
}

#[test]
fn each_utterance_is_one_bridge_compatible_json_line_in_order() {
    let pcm = two_commands_pcm();
    let (lines, stats) = run(&to_bytes(&pcm)[..], &mut EnergyEngine::default());
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert_eq!(stats.lines_out, 2);
    assert_eq!(stats.samples_in, pcm.len() as u64);

    let parsed: Vec<SidecarTranscriptLine> = lines
        .iter()
        .map(|l| serde_json::from_str(l).expect("dòng phải khớp SidecarTranscriptLine của cầu nối"))
        .collect();
    assert_eq!(parsed[0].text, "mấy giờ rồi");
    assert_eq!(parsed[1].text, "tăng âm lượng");
    assert!((parsed[0].confidence - 0.9).abs() < 1e-6);
    for l in &lines {
        let v: serde_json::Value = serde_json::from_str(l).expect("JSON");
        let keys: Vec<&str> = v
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            ["confidence", "decode_ms", "text"],
            "đúng ba trường của hợp đồng"
        );
        assert!(v["decode_ms"].is_u64());
    }
    assert_eq!(
        parse_offline_command(&parsed[0].text),
        Some(OfflineCommand::GetTime)
    );
    assert!(matches!(
        parse_offline_command(&parsed[1].text),
        Some(OfflineCommand::Volume(VolumeCommand::Delta(d))) if d > 0
    ));
}

#[test]
fn split_samples_across_reads_give_identical_output() {
    let bytes = to_bytes(&two_commands_pcm());
    let (whole, _) = run(&bytes[..], &mut EnergyEngine::default());
    let (dribbled, stats) = run(
        DribbleReader {
            data: bytes.clone(),
            pos: 0,
            step: 0,
        },
        &mut EnergyEngine::default(),
    );
    let strip = |v: &[String]| -> Vec<String> {
        v.iter()
            .map(|l| {
                serde_json::from_str::<SidecarTranscriptLine>(l)
                    .expect("JSON")
                    .text
            })
            .collect()
    };
    assert_eq!(strip(&whole), strip(&dribbled));
    assert_eq!(stats.bytes_in, bytes.len() as u64);
    assert_eq!(stats.samples_in, (bytes.len() / 2) as u64);
}

#[test]
fn closing_stdin_mid_utterance_flushes_last_sentence() {
    let mut pcm = silence(100);
    pcm.extend(tone(3000, 400)); // không có im lặng sau: chỉ chốt khi đóng stdin
    let (lines, _) = run(&to_bytes(&pcm)[..], &mut EnergyEngine::default());
    assert_eq!(lines.len(), 1, "{lines:?}");
    let l: SidecarTranscriptLine = serde_json::from_str(&lines[0]).expect("JSON");
    assert_eq!(l.text, "mấy giờ rồi");
}

#[test]
fn trailing_odd_byte_is_ignored_without_error() {
    let mut bytes = to_bytes(&tone(3000, 300));
    bytes.push(0x7f);
    let (lines, stats) = run(&bytes[..], &mut EnergyEngine::default());
    assert_eq!(lines.len(), 1);
    assert_eq!(stats.bytes_in, bytes.len() as u64);
    assert_eq!(stats.samples_in, ((bytes.len() - 1) / 2) as u64);
}

#[test]
fn unknown_only_utterances_are_not_written() {
    let mut pcm = tone(15_000, 400); // engine giả trả "[unk]"
    pcm.extend(silence(500));
    let (lines, stats) = run(&to_bytes(&pcm)[..], &mut EnergyEngine::default());
    assert!(lines.is_empty(), "{lines:?}");
    assert_eq!(stats.dropped_empty, 1);
}

#[test]
fn every_line_fits_the_bridge_4_kib_limit() {
    let mut pcm = tone(3000, 400);
    pcm.extend(silence(500));
    let mut eng = EnergyEngine {
        long_text: true,
        ..EnergyEngine::default()
    };
    let mut out = Vec::new();
    run_stream(&to_bytes(&pcm)[..], &mut out, &mut eng).expect("ok");
    assert!(!out.is_empty());
    assert!(out.len() <= MAX_LINE_BYTES, "dòng dài {} byte", out.len());
    assert_eq!(
        MAX_LINE_BYTES,
        liva_cup_bridge::offline_mode::MAX_SIDECAR_LINE_BYTES
    );
    let line = std::str::from_utf8(&out).expect("UTF-8 nguyên vẹn sau khi cắt");
    serde_json::from_str::<SidecarTranscriptLine>(line.trim_end()).expect("vẫn là JSON hợp lệ");
}

#[test]
fn silence_only_stream_writes_nothing() {
    let (lines, stats) = run(&to_bytes(&silence(2000))[..], &mut EnergyEngine::default());
    assert!(lines.is_empty());
    assert_eq!(stats.lines_out, 0);
}

#[test]
fn engine_error_is_reported_not_swallowed() {
    let bytes = to_bytes(&tone(3000, 100));
    let mut out = Vec::new();
    let err = run_stream(&bytes[..], &mut out, &mut BrokenEngine).expect_err("phải báo lỗi");
    assert!(matches!(err, StreamError::Engine(_)), "{err}");
    assert!(out.is_empty());
}
