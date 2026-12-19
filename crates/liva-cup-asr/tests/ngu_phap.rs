//! Ngữ pháp Vosk nhúng trong sidecar phải khớp bộ câu K105/K106 và parser của cầu nối.
#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use liva_cup_asr::GRAMMAR_VI_JSON;
use liva_cup_bridge::offline_command::{
    MAX_TIMER_SECS, MIN_TIMER_SECS, OfflineCommand, TimerCommand, VolumeCommand,
    parse_offline_command,
};
use serde::Deserialize;

const BRIDGE_DATASET: &str =
    include_str!("../../liva-cup-bridge/tests/data/vosk_ngu_phap_mong_doi.jsonl");

#[derive(Deserialize)]
struct Row {
    cau: String,
    y: String,
    giay: Option<u32>,
}

fn rows() -> Vec<Row> {
    BRIDGE_DATASET
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| serde_json::from_str(l).expect("dòng JSONL hợp lệ"))
        .collect()
}

fn grammar() -> Vec<String> {
    serde_json::from_str(GRAMMAR_VI_JSON).expect("ngữ pháp là mảng JSON chuỗi")
}

#[test]
fn grammar_is_the_k105_sentence_set_plus_unk() {
    let g = grammar();
    assert_eq!(
        g.last().map(String::as_str),
        Some("[unk]"),
        "phần tử cuối là [unk]"
    );
    let phrases: BTreeSet<&str> = g[..g.len() - 1].iter().map(String::as_str).collect();
    assert_eq!(phrases.len(), g.len() - 1, "không có câu trùng");
    let dataset: BTreeSet<String> = rows().into_iter().map(|r| r.cau).collect();
    let dataset: BTreeSet<&str> = dataset.iter().map(String::as_str).collect();
    assert_eq!(
        phrases, dataset,
        "ngữ pháp và bộ câu mong đợi của cầu nối phải cùng một tập"
    );
    assert_eq!(phrases.len(), 1511);
}

#[test]
fn every_grammar_phrase_parses_to_its_expected_command() {
    let mut checked = 0usize;
    for r in rows() {
        let expected = match r.y.as_str() {
            "hoi_gio" => Some(OfflineCommand::GetTime),
            "tang_am_luong" | "giam_am_luong" => {
                let got = parse_offline_command(&r.cau);
                let up = r.y == "tang_am_luong";
                assert!(
                    matches!(got, Some(OfflineCommand::Volume(VolumeCommand::Delta(d))) if (d > 0) == up),
                    "{:?} -> {got:?}",
                    r.cau
                );
                checked += 1;
                continue;
            }
            "hen_gio" => {
                let s = r.giay.expect("hen_gio có giay");
                (MIN_TIMER_SECS..=MAX_TIMER_SECS)
                    .contains(&s)
                    .then_some(OfflineCommand::Timer(TimerCommand::Set {
                        duration_secs: s,
                    }))
            }
            other => panic!("ý lạ {other}"),
        };
        assert_eq!(parse_offline_command(&r.cau), expected, "{:?}", r.cau);
        checked += 1;
    }
    assert_eq!(checked, 1511);
}
