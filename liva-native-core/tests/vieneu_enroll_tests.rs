//! Unit & integration tests for VieNeu-TTS v3 Turbo voice cloning core (U17b PR A).

use liva_native_core::crypto::EncryptionEngine;
use liva_native_core::tts::vieneu::enroll::{
    CustomVoiceEntry, CustomVoicesFile, ENCRYPTED_CUSTOM_VOICES_VERSION, MAX_WAV_BYTES,
    MOSS_DOWNSAMPLE, delete_custom_voice_entry_with_crypto, is_custom_voices_file_encrypted,
    load_custom_voices, load_custom_voices_with_crypto, migrate_plaintext_custom_voices,
    read_wav_bytes, read_wav_file, resample_audio, save_custom_voices_atomic_with_crypto,
    trim_and_cap_speech, truncate_moss_pad_frame, validate_safe_input_path, validate_voice_name,
    write_wav_pcm16,
};
use liva_native_core::tts::vieneu::fbank::extract_kaldi_fbank_flat;
use liva_native_core::tts::vieneu::{list_voices, list_voices_with_custom_and_crypto};
use std::collections::BTreeMap;
use std::f64::consts::PI;
use std::path::Path;

fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    assert_eq!(a.len(), b.len());
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for (&x, &y) in a.iter().zip(b.iter()) {
        let xd = f64::from(x);
        let yd = f64::from(y);
        dot += xd * yd;
        na += xd * xd;
        nb += yd * yd;
    }
    dot / (na.sqrt() * nb.sqrt())
}

fn synth_wav_bytes_pcm16(samples: &[f32], sample_rate: u32, channels: u16) -> Vec<u8> {
    let mut buf = Vec::with_capacity(44 + samples.len() * usize::from(channels) * 2);
    let data_bytes = (samples.len() * usize::from(channels) * 2) as u32;
    let byte_rate = sample_rate * u32::from(channels) * 2;
    let block_align = channels * 2;
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes());
    buf.extend_from_slice(&channels.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&block_align.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        let q = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        for _ in 0..channels {
            buf.extend_from_slice(&q.to_le_bytes());
        }
    }
    buf
}

fn temp_test_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "liva_u17b_{tag}_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

#[test]
fn vieneu_enroll_kaldi_fbank_matches_golden_reference() {
    let sr = 16_000.0f64;
    let wav: Vec<f32> = (0..800)
        .map(|i| {
            let t = i as f64 / sr;
            (0.5 * (2.0 * PI * 440.0 * t).sin() + 0.3 * (2.0 * PI * 1200.0 * t).cos()) as f32
        })
        .collect();

    let (n_frames, normed) = extract_kaldi_fbank_flat(&wav, true).expect("mean_norm fbank");
    assert_eq!(n_frames, 3);
    assert_eq!(normed.len(), 240);

    // Golden un-normalized first 8 bins of frame 0 from Python Kaldi formula
    let (_, raw) = extract_kaldi_fbank_flat(&wav, false).expect("raw fbank");
    let expected_raw_f0_first8 = [
        -11.667123f32,
        -11.131802,
        -11.80267,
        -12.741593,
        -10.417287,
        -9.104187,
        -8.182139,
        -7.728509,
    ];
    for (got, exp) in raw[..8].iter().zip(expected_raw_f0_first8.iter()) {
        assert!(
            (got - exp).abs() < 1e-4,
            "raw fbank mismatch: got={got}, expected={exp}"
        );
    }

    // Compare mean-normalized frame 0 first 28 bins against Python golden vector (cos >= 0.9999)
    #[allow(clippy::excessive_precision)]
    let expected_norm_f0_0_28 = [
        -0.6097679f32,
        -0.8577604,
        -1.0738115,
        -0.7191095,
        0.04981899,
        -0.03571415,
        -0.09604263,
        -0.11166048,
        -0.15774059,
        0.0454154,
        -0.00147724,
        -0.00354362,
        -0.00037199,
        0.00011182,
        -4.768e-5,
        1.788e-5,
        0.00024417,
        0.00193834,
        0.00255346,
        -0.02756405,
        -0.01585579,
        0.02562428,
        -0.14851284,
        -0.13530159,
        0.00265217,
        -0.06023645,
        -0.06879473,
        -0.00275183,
    ];
    let cos = cosine_similarity(&normed[..28], &expected_norm_f0_0_28);
    assert!(
        cos >= 0.9999,
        "Kaldi Fbank cosine similarity with reference too low: {cos}"
    );

    // Every mel bin mean across time must be ~0 when mean_norm = true
    for bin in 0..80 {
        let col_mean = (0..n_frames).map(|t| normed[t * 80 + bin]).sum::<f32>() / n_frames as f32;
        assert!(
            col_mean.abs() < 1e-4,
            "bin {bin} mean after mean_norm should be ~0, got {col_mean}"
        );
    }
}

#[test]
fn vieneu_enroll_truncates_moss_extra_pad_frame_issue_198() {
    let n_frames = 5usize;
    let n_padded = n_frames * MOSS_DOWNSAMPLE;
    // Simulate encoder returning T_out = n_frames + 1 with trailing pad codebook-0 = 455
    let mut raw_codes = vec![vec![12i64; 16]; n_frames];
    let mut pad_frame = vec![0i64; 16];
    pad_frame[0] = 455;
    raw_codes.push(pad_frame);

    let trimmed =
        truncate_moss_pad_frame(raw_codes, n_padded).expect("truncate trailing pad frame");
    assert_eq!(trimmed.len(), n_frames);
    assert!(trimmed.iter().all(|row| row[0] == 12));
}

#[test]
fn vieneu_enroll_rejects_invalid_wav_and_traversal_inputs() {
    assert!(validate_safe_input_path(Path::new("../secret.wav")).is_err());
    assert!(validate_safe_input_path(Path::new("")).is_err());
    assert!(read_wav_file(Path::new("sub/../bad.wav")).is_err());

    assert!(read_wav_bytes(&[]).is_err());
    let short = synth_wav_bytes_pcm16(&vec![0.1f32; 16_000], 16_000, 1); // 1.0s < 1.5s
    assert!(read_wav_bytes(&short).is_err());

    let silent = vec![0.0f32; 32_000];
    assert!(trim_and_cap_speech(&silent, 16_000).is_err());

    let too_big = vec![0u8; MAX_WAV_BYTES + 1];
    assert!(read_wav_bytes(&too_big).is_err());

    assert!(validate_voice_name("").is_err());
    assert!(validate_voice_name("bad/name").is_err());
    assert!(validate_voice_name(&"a".repeat(41)).is_err());
}

#[test]
fn vieneu_enroll_wav_roundtrip_and_resample_preserve_duration() {
    let dir = temp_test_dir("wav");
    let wav_path = dir.join("sample.wav");
    let samples: Vec<f32> = (0..44_100 * 2)
        .map(|i| (0.25 * (2.0 * PI * 220.0 * i as f64 / 44_100.0).sin()) as f32)
        .collect();
    write_wav_pcm16(&wav_path, &samples, 44_100).expect("write wav");

    let decoded = read_wav_file(&wav_path).expect("read wav back");
    assert_eq!(decoded.sample_rate, 44_100);
    assert_eq!(decoded.samples.len(), samples.len());

    let resampled = resample_audio(&decoded.samples, 44_100, 16_000);
    assert!((resampled.len() as isize - 32_000).abs() <= 4);

    let trimmed = trim_and_cap_speech(&resampled, 16_000).expect("trim valid speech");
    assert!(trimmed.len() >= 24_000);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn vieneu_enroll_custom_store_isolates_presets_and_hides_weights() {
    let dir = temp_test_dir("store");
    let preset_path = dir.join("voices_v3_turbo.json");
    let preset_raw = r#"{
        "default_voice": "Ngọc Huyền",
        "presets": {
            "Ngọc Huyền": {
                "description": "Nữ · Nam",
                "gender": "female",
                "region": "Nam",
                "style": "tu_nhien",
                "speaker_emb": [0.1, 0.2],
                "codes": [[1, 2]]
            }
        }
    }"#;
    std::fs::write(&preset_path, preset_raw).expect("write preset json");

    let custom_path = dir.join("vieneu_custom_voices.json");
    let mut store = CustomVoicesFile::default();
    let mut voices = BTreeMap::new();
    voices.insert(
        "Giọng Của Tôi".to_string(),
        CustomVoiceEntry {
            name: "Giọng Của Tôi".to_string(),
            description: "Bản thu thử".to_string(),
            gender: String::new(),
            region: String::new(),
            style: "tu_nhien".to_string(),
            created_at_utc: "2026-12-02T16:55:00Z".to_string(),
            consent_confirmed: true,
            denoised: true,
            speaker_emb: vec![0.42; 192],
            codes: vec![vec![7; 16]; 12],
        },
    );
    let crypto = EncryptionEngine::new("k135-test-voice-store-key-32-bytes!");
    store.voices = voices;
    save_custom_voices_atomic_with_crypto(&custom_path, &store, &crypto)
        .expect("atomic encrypted save custom store");

    let raw_on_disk = std::fs::read_to_string(&custom_path).expect("read encrypted custom store");
    assert!(!raw_on_disk.contains("speaker_emb"));
    assert!(!raw_on_disk.contains("Giọng Của Tôi"));

    let loaded = load_custom_voices_with_crypto(&custom_path, &crypto)
        .expect("reload encrypted custom store");
    assert_eq!(loaded.voices.len(), 1);
    assert!(loaded.voices["Giọng Của Tôi"].consent_confirmed);

    let catalog = list_voices_with_custom_and_crypto(&dir, &custom_path, &crypto)
        .expect("list preset + custom");
    assert_eq!(catalog.len(), 2);
    let serialized = serde_json::to_string(&catalog).expect("serialize VoiceInfo");
    assert!(!serialized.contains("speaker_emb"));
    assert!(!serialized.contains("codes"));
    assert!(
        catalog
            .iter()
            .any(|v| v.name == "Ngọc Huyền" && v.source == "preset")
    );
    assert!(
        catalog
            .iter()
            .any(|v| v.name == "Giọng Của Tôi" && v.source == "custom" && !v.is_default)
    );

    delete_custom_voice_entry_with_crypto(&custom_path, "Giọng Của Tôi", &crypto)
        .expect("delete custom voice");
    let after_del = list_voices(&dir).expect("presets remain intact");
    assert_eq!(after_del.len(), 1);
    assert_eq!(std::fs::read_to_string(&preset_path).unwrap(), preset_raw);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn vieneu_enroll_rejects_missing_consent_and_preset_collision_before_onnx() {
    let dir = temp_test_dir("consent");
    std::fs::write(
        dir.join("voices_v3_turbo.json"),
        r#"{"default_voice":"Ngọc Huyền","presets":{"Ngọc Huyền":{"speaker_emb":[0.1],"codes":[[1]]}}}"#,
    )
    .expect("write presets");
    let custom_path = dir.join("vieneu_custom_voices.json");
    let valid_wav = synth_wav_bytes_pcm16(&vec![0.1f32; 32_000], 16_000, 1);

    let err_consent = liva_native_core::tts::vieneu::enroll::enroll_custom_voice(
        &dir,
        &custom_path,
        "Giọng Mới",
        "",
        &valid_wav,
        false,
        false,
        2,
    )
    .expect_err("consent_confirmed=false must be rejected in core");
    assert!(err_consent.contains("consent_confirmed"));
    assert!(!custom_path.exists());

    let err_preset = liva_native_core::tts::vieneu::enroll::enroll_custom_voice(
        &dir,
        &custom_path,
        "Ngọc Huyền",
        "",
        &valid_wav,
        true,
        false,
        2,
    )
    .expect_err("preset name collision must be rejected");
    assert!(err_preset.contains("preset"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn vieneu_enroll_manifest_declares_optional_voice_clone_group() {
    let manifest_raw = include_str!("../../data/models-manifest.json");
    let manifest: serde_json::Value =
        serde_json::from_str(manifest_raw).expect("parse manifest json");
    let group = &manifest["groups"]["tts-voice-clone"];
    assert_eq!(group["required"], serde_json::Value::Bool(false));

    let clone_files: Vec<&serde_json::Value> = manifest["files"]
        .as_array()
        .expect("files array")
        .iter()
        .filter(|entry| entry["group"] == "tts-voice-clone")
        .collect();
    assert_eq!(clone_files.len(), 4);
    for entry in clone_files {
        let sha = entry["sha256"].as_str().expect("sha256 string");
        assert_eq!(sha.len(), 64);
        assert!(sha.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
    }
}

fn sample_custom_voice(name: &str, emb_val: f32, code_val: i64) -> CustomVoiceEntry {
    CustomVoiceEntry {
        name: name.to_string(),
        description: format!("Mẫu giọng riêng {name}"),
        gender: String::new(),
        region: String::new(),
        style: "tu_nhien".to_string(),
        created_at_utc: "2026-12-13T02:45:00Z".to_string(),
        consent_confirmed: true,
        denoised: true,
        speaker_emb: vec![emb_val; 192],
        codes: vec![vec![code_val; 16]; 8],
    }
}

#[test]
fn k135_luu_ma_hoa_aes_gcm_va_khong_lo_embedding_dang_ro_tren_dia() {
    let dir = temp_test_dir("k135_enc");
    let custom_path = dir.join("vieneu_custom_voices.json");
    let crypto = EncryptionEngine::new("k135-biometric-secret-key-32-bytes!");

    let mut store = CustomVoicesFile::default();
    store.voices.insert(
        "Giọng Riêng K135".to_string(),
        sample_custom_voice("Giọng Riêng K135", 0.4219, 777),
    );

    save_custom_voices_atomic_with_crypto(&custom_path, &store, &crypto)
        .expect("lưu tệp giọng mã hoá AES-256-GCM");

    assert!(
        is_custom_voices_file_encrypted(&custom_path).expect("kiểm vỏ mã hoá"),
        "tệp trên đĩa phải ở định dạng mã hoá v2"
    );

    let raw_disk_1 = std::fs::read_to_string(&custom_path).expect("đọc raw trên đĩa");
    let parsed_env: serde_json::Value =
        serde_json::from_str(&raw_disk_1).expect("vỏ mã hoá phải là JSON hợp lệ");
    assert_eq!(parsed_env["version"], ENCRYPTED_CUSTOM_VOICES_VERSION);
    assert_eq!(parsed_env["encrypted"], true);
    let ct1 = parsed_env["ciphertext"]
        .as_str()
        .expect("ciphertext dạng chuỗi");
    assert!(
        ct1.starts_with("v2:"),
        "phải dùng định dạng EncryptionEngine v2"
    );

    // Tuyệt đối không lộ embedding, mã MOSS hay tên giọng dạng rõ trên đĩa
    // (dùng "777," có dấu phẩy ngoài bảng hex để không trùng ngẫu nhiên trong ciphertext hex)
    for secret_needle in [
        "speaker_emb",
        "codes",
        "0.4219",
        "777,",
        "Giọng Riêng K135",
        "Mẫu giọng riêng",
    ] {
        assert!(
            !raw_disk_1.contains(secret_needle),
            "tệp trên đĩa không được chứa chuỗi rõ '{secret_needle}'"
        );
    }

    // Không sót tệp tạm .tmp trong thư mục
    let leftover_tmps: Vec<_> = std::fs::read_dir(&dir)
        .expect("read_dir")
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(
        leftover_tmps.is_empty(),
        "không được sót tệp .tmp sau khi lưu nguyên tử"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&custom_path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "tệp sinh trắc học phải đặt quyền 0600");
    }

    // Lưu lại lần 2 phải ra ciphertext khác (salt + IV ngẫu nhiên mỗi lần ghi)
    save_custom_voices_atomic_with_crypto(&custom_path, &store, &crypto).expect("lưu lần 2");
    let raw_disk_2 = std::fs::read_to_string(&custom_path).expect("đọc raw lần 2");
    assert_ne!(
        raw_disk_1, raw_disk_2,
        "salt/IV ngẫu nhiên phải cho ciphertext khác nhau"
    );

    // Giải mã đọc lại khớp nguyên vẹn toàn bộ embedding và codes
    let loaded = load_custom_voices_with_crypto(&custom_path, &crypto)
        .expect("đọc lại tệp mã hoá thành công");
    let entry = &loaded.voices["Giọng Riêng K135"];
    assert_eq!(entry.speaker_emb.len(), 192);
    assert!((entry.speaker_emb[0] - 0.4219).abs() < 1e-6);
    assert_eq!(entry.codes.len(), 8);
    assert_eq!(entry.codes[0][0], 777);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn k135_tep_cu_dang_ro_doc_duoc_ghi_lai_ma_hoa_va_xoa_ban_ro() {
    let dir = temp_test_dir("k135_legacy");
    let custom_path = dir.join("vieneu_custom_voices.json");
    let crypto = EncryptionEngine::new("k135-legacy-migration-key-32-bytes!");

    // Dựng tệp cũ dạng rõ (định dạng trước K135)
    let mut legacy = CustomVoicesFile::default();
    legacy.voices.insert(
        "Giọng Cũ".to_string(),
        sample_custom_voice("Giọng Cũ", 0.9137, 555),
    );
    legacy.voices.insert(
        "Giọng Sẽ Xoá".to_string(),
        sample_custom_voice("Giọng Sẽ Xoá", 0.1234, 333),
    );
    let legacy_plain = serde_json::to_string_pretty(&legacy).expect("serialize legacy plaintext");
    std::fs::write(&custom_path, &legacy_plain).expect("write legacy plaintext");
    assert!(
        !is_custom_voices_file_encrypted(&custom_path).expect("check unencrypted"),
        "tệp cũ trước khi lưu lại phải ở dạng rõ"
    );
    assert!(
        std::fs::read_to_string(&custom_path)
            .unwrap()
            .contains("speaker_emb")
    );

    // 1. Đọc được tệp cũ dạng rõ mà không lỗi
    let loaded = load_custom_voices_with_crypto(&custom_path, &crypto)
        .expect("phải đọc được tệp cũ dạng rõ");
    assert_eq!(loaded.voices.len(), 2);
    assert!((loaded.voices["Giọng Cũ"].speaker_emb[0] - 0.9137).abs() < 1e-6);

    // 2. Ở lần lưu kế tiếp (ví dụ xoá 1 giọng hoặc lưu lại), bản rõ bị thay hoàn toàn bằng bản mã hoá
    delete_custom_voice_entry_with_crypto(&custom_path, "Giọng Sẽ Xoá", &crypto)
        .expect("lần lưu kế tiếp phải thành công và mã hoá tệp");
    assert!(
        is_custom_voices_file_encrypted(&custom_path).expect("check migrated encrypted"),
        "sau lần lưu kế tiếp tệp phải ở dạng mã hoá v2"
    );
    let raw_after = std::fs::read_to_string(&custom_path).expect("đọc tệp sau khi lưu");
    assert!(!raw_after.contains("speaker_emb"));
    assert!(!raw_after.contains("0.9137"));
    assert!(!raw_after.contains("Giọng Cũ"));
    assert!(!raw_after.contains("Giọng Sẽ Xoá"));

    // Chỉ còn đúng 1 tệp (bản mã hoá) trong thư mục, không sót tệp rõ hay .tmp
    let entries: Vec<String> = std::fs::read_dir(&dir)
        .expect("read_dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries, vec!["vieneu_custom_voices.json".to_string()]);

    // Đọc lại bản đã mã hoá vẫn còn nguyên "Giọng Cũ"
    let reloaded =
        load_custom_voices_with_crypto(&custom_path, &crypto).expect("đọc lại sau migrate");
    assert_eq!(reloaded.voices.len(), 1);
    assert!((reloaded.voices["Giọng Cũ"].speaker_emb[0] - 0.9137).abs() < 1e-6);

    // migrate_plaintext_custom_voices trả false khi tệp đã mã hoá, và true khi gặp tệp rõ
    assert!(!migrate_plaintext_custom_voices(&custom_path, &crypto).expect("no-op on encrypted"));
    let legacy2 = dir.join("legacy_direct.json");
    std::fs::write(&legacy2, &legacy_plain).expect("write legacy2");
    assert!(migrate_plaintext_custom_voices(&legacy2, &crypto).expect("migrate legacy2"));
    assert!(is_custom_voices_file_encrypted(&legacy2).expect("legacy2 encrypted"));
    assert!(
        !std::fs::read_to_string(&legacy2)
            .unwrap()
            .contains("speaker_emb")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn k135_sai_khoa_hoac_sua_ciphertext_bao_loi_ro_khong_xoa_du_lieu() {
    let dir = temp_test_dir("k135_wrong_key");
    let custom_path = dir.join("vieneu_custom_voices.json");
    let key_a = EncryptionEngine::new("k135-correct-key-A-32-bytes-00001!");
    let key_b = EncryptionEngine::new("k135-wrong---key-B-32-bytes-00002!");

    let mut store = CustomVoicesFile::default();
    store.voices.insert(
        "Giọng Bảo Vệ".to_string(),
        sample_custom_voice("Giọng Bảo Vệ", 0.618, 901),
    );
    save_custom_voices_atomic_with_crypto(&custom_path, &store, &key_a).expect("save with key_a");
    let bytes_before = std::fs::read(&custom_path).expect("snapshot encrypted bytes");

    // 1. Đọc sai khoá -> báo lỗi rõ ràng, KHÔNG xoá hay sửa tệp trên đĩa
    let load_err = load_custom_voices_with_crypto(&custom_path, &key_b)
        .expect_err("sai khoá bắt buộc phải trả Err");
    assert!(
        load_err.contains("không giải mã được") && load_err.contains("giữ nguyên"),
        "thông báo lỗi phải rõ nguyên nhân và xác nhận giữ nguyên dữ liệu, nhận: {load_err}"
    );
    assert_eq!(
        std::fs::read(&custom_path).expect("bytes after failed load"),
        bytes_before,
        "đọc sai khoá tuyệt đối không được xoá hay sửa tệp gốc"
    );

    // 2. Xoá giọng khi sai khoá -> cũng fail-closed, KHÔNG ghi đè hay xoá tệp gốc
    let del_err = delete_custom_voice_entry_with_crypto(&custom_path, "Giọng Bảo Vệ", &key_b)
        .expect_err("xoá khi sai khoá phải trả Err");
    assert!(del_err.contains("không giải mã được"), "got: {del_err}");
    assert_eq!(
        std::fs::read(&custom_path).expect("bytes after failed delete"),
        bytes_before,
        "xoá thất bại do sai khoá tuyệt đối không được xoá tệp gốc"
    );

    // 3. Sửa 1 byte trong ciphertext (giả mạo/hỏng) -> AES-GCM tag phát hiện & từ chối
    let tampered_path = dir.join("tampered.json");
    let mut env_val: serde_json::Value =
        serde_json::from_slice(&bytes_before).expect("parse envelope");
    let orig_ct = env_val["ciphertext"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = orig_ct.chars().collect();
    let last = chars.last_mut().unwrap();
    *last = if *last == '0' { '1' } else { '0' };
    env_val["ciphertext"] = serde_json::Value::String(chars.into_iter().collect());
    std::fs::write(
        &tampered_path,
        serde_json::to_string_pretty(&env_val).unwrap(),
    )
    .expect("write tampered");
    let tamper_err = load_custom_voices_with_crypto(&tampered_path, &key_a)
        .expect_err("ciphertext bị sửa phải bị thẻ GCM từ chối");
    assert!(
        tamper_err.contains("không giải mã được"),
        "got: {tamper_err}"
    );

    // 4. Trả lại đúng key_a trên tệp gốc vẫn mở đọc được 100%
    let recovered = load_custom_voices_with_crypto(&custom_path, &key_a)
        .expect("khôi phục đúng khoá phải đọc lại được nguyên vẹn");
    assert_eq!(recovered.voices.len(), 1);
    assert!((recovered.voices["Giọng Bảo Vệ"].speaker_emb[0] - 0.618).abs() < 1e-6);

    // 5. Đường thiếu tệp không đòi khoá và trả kho rỗng
    let missing_path = dir.join("khong_ton_tai.json");
    let empty = load_custom_voices(&missing_path).expect("thiếu tệp trả rỗng không cần khoá");
    assert!(empty.voices.is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}
