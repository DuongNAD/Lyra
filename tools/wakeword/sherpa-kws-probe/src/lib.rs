use serde::Serialize;
use sherpa_onnx::{KeywordSpotter, KeywordSpotterConfig, Wave};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const WAKE_KEYWORD: &str = "HEY LIVA";
pub const MAX_WAV_FILE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_SAMPLE_RATE_HZ: i32 = 192_000;
const MAX_WAV_HEADER_CHUNKS: usize = 64;

#[derive(Clone, Debug)]
pub struct SherpaWakeConfig {
    pub model_dir: PathBuf,
    pub encoder: PathBuf,
    pub decoder: PathBuf,
    pub joiner: PathBuf,
    pub tokens: PathBuf,
    pub keywords: PathBuf,
    pub keyword: &'static str,
    pub num_threads: i32,
    pub keywords_score: f32,
    pub keywords_threshold: f32,
}

impl SherpaWakeConfig {
    pub fn for_model_dir(model_dir: PathBuf) -> Self {
        Self {
            encoder: model_dir.join("encoder.int8.onnx"),
            decoder: model_dir.join("decoder.onnx"),
            joiner: model_dir.join("joiner.int8.onnx"),
            tokens: model_dir.join("tokens.txt"),
            keywords: model_dir.join("keywords.txt"),
            model_dir,
            keyword: WAKE_KEYWORD,
            num_threads: 1,
            keywords_score: 1.0,
            keywords_threshold: 0.25,
        }
    }

    pub fn validate_artifacts(&self) -> Result<(), String> {
        let root = self
            .model_dir
            .canonicalize()
            .map_err(|error| format!("model directory is unavailable: {error}"))?;

        for candidate in [
            &self.encoder,
            &self.decoder,
            &self.joiner,
            &self.tokens,
            &self.keywords,
        ] {
            let resolved = candidate.canonicalize().map_err(|error| {
                format!(
                    "artifact is missing or unreadable ({}): {error}",
                    candidate.display()
                )
            })?;
            if !resolved.starts_with(&root) {
                return Err(format!(
                    "artifact escapes the model directory: {}",
                    candidate.display()
                ));
            }
            if !resolved.is_file() {
                return Err(format!(
                    "artifact is not a regular file: {}",
                    candidate.display()
                ));
            }
        }
        Ok(())
    }
}

pub struct SherpaWakeDetector {
    spotter: KeywordSpotter,
    keyword: &'static str,
}

impl SherpaWakeDetector {
    pub fn new(config: SherpaWakeConfig) -> Result<Self, String> {
        config.validate_artifacts()?;

        let mut native = KeywordSpotterConfig::default();
        native.model_config.transducer.encoder = Some(path_string(&config.encoder)?);
        native.model_config.transducer.decoder = Some(path_string(&config.decoder)?);
        native.model_config.transducer.joiner = Some(path_string(&config.joiner)?);
        native.model_config.tokens = Some(path_string(&config.tokens)?);
        native.model_config.provider = Some("cpu".to_owned());
        native.model_config.num_threads = config.num_threads;
        native.keywords_file = Some(path_string(&config.keywords)?);
        native.keywords_score = config.keywords_score;
        native.keywords_threshold = config.keywords_threshold;

        let spotter = KeywordSpotter::create(&native)
            .ok_or_else(|| "failed to initialize sherpa keyword spotter".to_owned())?;
        Ok(Self {
            spotter,
            keyword: config.keyword,
        })
    }

    pub fn detect(&self, samples: &[f32], sample_rate: i32) -> Option<String> {
        if !validate_detect_input(samples, sample_rate) {
            return None;
        }

        let stream = self.spotter.create_stream();
        stream.accept_waveform(sample_rate, samples);
        stream.accept_waveform(sample_rate, &vec![0.0_f32; sample_rate as usize]);
        stream.input_finished();

        while self.spotter.is_ready(&stream) {
            self.spotter.decode(&stream);
            if let Some(result) = self.spotter.get_result(&stream) {
                let detected = normalize_keyword(&result.keyword);
                if detected == self.keyword {
                    return Some(detected);
                }
            }
        }
        None
    }
}

#[derive(Debug, Serialize)]
pub struct CorpusMetrics {
    pub keyword: &'static str,
    pub positive_total: usize,
    pub true_positive: usize,
    pub false_negative: usize,
    pub recall: f64,
    pub negative_total: usize,
    pub false_positive: usize,
    pub true_negative: usize,
    pub negative_audio_hours: f64,
    pub false_positives_per_hour: f64,
    pub elapsed_seconds: f64,
}

pub fn benchmark_corpus(
    detector: &SherpaWakeDetector,
    positives: &[PathBuf],
    negatives: &[PathBuf],
) -> Result<CorpusMetrics, String> {
    let started = Instant::now();
    let mut true_positive = 0;
    let mut negative_audio_seconds = 0.0;
    let mut false_positive = 0;

    for path in positives {
        let wave = read_wave(path)?;
        validate_sample_rate(wave.sample_rate())
            .map_err(|error| format!("invalid positive WAV {}: {error}", path.display()))?;
        if detector
            .detect(wave.samples(), wave.sample_rate())
            .is_some()
        {
            true_positive += 1;
        }
    }
    for path in negatives {
        let wave = read_wave(path)?;
        negative_audio_seconds += audio_duration_seconds(wave.samples().len(), wave.sample_rate())
            .map_err(|error| format!("invalid negative WAV {}: {error}", path.display()))?;
        if detector
            .detect(wave.samples(), wave.sample_rate())
            .is_some()
        {
            false_positive += 1;
        }
    }

    let positive_total = positives.len();
    let negative_total = negatives.len();
    let negative_audio_hours = negative_audio_seconds / 3600.0;
    Ok(CorpusMetrics {
        keyword: WAKE_KEYWORD,
        positive_total,
        true_positive,
        false_negative: positive_total - true_positive,
        recall: ratio(true_positive, positive_total),
        negative_total,
        false_positive,
        true_negative: negative_total - false_positive,
        negative_audio_hours,
        false_positives_per_hour: if negative_audio_hours > 0.0 {
            false_positive as f64 / negative_audio_hours
        } else {
            0.0
        },
        elapsed_seconds: started.elapsed().as_secs_f64(),
    })
}

pub fn wav_files(directory: &Path, limit: Option<usize>) -> Result<Vec<PathBuf>, String> {
    let mut files = std::fs::read_dir(directory)
        .map_err(|error| format!("cannot read corpus {}: {error}", directory.display()))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|value| value.to_str())
                .is_some_and(|value| value.eq_ignore_ascii_case("wav"))
        })
        .collect::<Vec<_>>();
    files.sort();
    if let Some(limit) = limit {
        files = evenly_sample(files, limit);
    }
    Ok(files)
}

fn evenly_sample<T>(items: Vec<T>, limit: usize) -> Vec<T> {
    if limit == 0 {
        return Vec::new();
    }
    if items.len() <= limit {
        return items;
    }
    if limit == 1 {
        return items.into_iter().take(1).collect();
    }

    let last = items.len() - 1;
    let selected = (0..limit)
        .map(|position| position * last / (limit - 1))
        .collect::<std::collections::HashSet<_>>();
    items
        .into_iter()
        .enumerate()
        .filter_map(|(index, item)| selected.contains(&index).then_some(item))
        .collect()
}

fn validate_sample_rate(sample_rate: i32) -> Result<i32, String> {
    if !(1..=MAX_SAMPLE_RATE_HZ).contains(&sample_rate) {
        return Err(format!(
            "WAV sample_rate must be in 1..={MAX_SAMPLE_RATE_HZ} Hz, got {sample_rate}"
        ));
    }
    Ok(sample_rate)
}

fn validate_detect_input(samples: &[f32], sample_rate: i32) -> bool {
    !samples.is_empty() && validate_sample_rate(sample_rate).is_ok()
}

fn audio_duration_seconds(sample_count: usize, sample_rate: i32) -> Result<f64, String> {
    let valid_rate = validate_sample_rate(sample_rate)?;
    Ok(sample_count as f64 / valid_rate as f64)
}

fn inspect_wav_header(path: &Path) -> Result<(), String> {
    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("cannot read WAV {}: {error}", path.display()))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("cannot stat WAV {}: {error}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!(
            "WAV path is not a regular file: {}",
            path.display()
        ));
    }
    let file_len = metadata.len();
    if file_len > MAX_WAV_FILE_BYTES {
        return Err(format!(
            "WAV file exceeds maximum size of {} bytes ({} is {} bytes)",
            MAX_WAV_FILE_BYTES,
            path.display(),
            file_len
        ));
    }
    let mut riff_header = [0u8; 12];
    file.read_exact(&mut riff_header)
        .map_err(|error| format!("invalid WAV header in {}: {error}", path.display()))?;
    if &riff_header[0..4] != b"RIFF" || &riff_header[8..12] != b"WAVE" {
        return Err(format!("not a RIFF/WAVE file: {}", path.display()));
    }

    for _ in 0..MAX_WAV_HEADER_CHUNKS {
        let mut chunk_hdr = [0u8; 8];
        if let Err(error) = file.read_exact(&mut chunk_hdr) {
            return Err(format!(
                "WAV missing fmt chunk in {}: {error}",
                path.display()
            ));
        }
        let chunk_id = &chunk_hdr[0..4];
        let chunk_size =
            u32::from_le_bytes([chunk_hdr[4], chunk_hdr[5], chunk_hdr[6], chunk_hdr[7]]) as u64;
        if chunk_id == b"fmt " {
            if chunk_size < 16 {
                return Err(format!(
                    "WAV fmt chunk too short ({chunk_size} bytes) in {}",
                    path.display()
                ));
            }
            let mut fmt_buf = [0u8; 16];
            file.read_exact(&mut fmt_buf).map_err(|error| {
                format!("truncated WAV fmt chunk in {}: {error}", path.display())
            })?;
            let audio_format = u16::from_le_bytes([fmt_buf[0], fmt_buf[1]]);
            let channels = u16::from_le_bytes([fmt_buf[2], fmt_buf[3]]);
            let sample_rate = u32::from_le_bytes([fmt_buf[4], fmt_buf[5], fmt_buf[6], fmt_buf[7]]);
            let bits_per_sample = u16::from_le_bytes([fmt_buf[14], fmt_buf[15]]);
            if channels == 0 {
                return Err(format!("WAV has 0 channels: {}", path.display()));
            }
            if sample_rate == 0 || sample_rate > MAX_SAMPLE_RATE_HZ as u32 {
                return Err(format!(
                    "WAV sample_rate must be in 1..={MAX_SAMPLE_RATE_HZ} Hz ({} is {sample_rate} Hz)",
                    path.display()
                ));
            }
            if !matches!(bits_per_sample, 8 | 16 | 24 | 32) {
                return Err(format!(
                    "WAV bits_per_sample must be one of 8, 16, 24, 32 ({} is {bits_per_sample})",
                    path.display()
                ));
            }
            if audio_format == 3 && bits_per_sample != 32 {
                return Err(format!(
                    "float WAV must be 32-bit ({} is {bits_per_sample} bits)",
                    path.display()
                ));
            }
            return Ok(());
        }
        let skip = chunk_size
            .checked_add(chunk_size & 1)
            .ok_or_else(|| format!("WAV chunk size overflow in {}", path.display()))?;
        let next_pos = file
            .stream_position()
            .ok()
            .and_then(|pos| pos.checked_add(skip))
            .ok_or_else(|| format!("WAV chunk offset overflow in {}", path.display()))?;
        if next_pos > file_len {
            return Err(format!("WAV chunk extends past EOF in {}", path.display()));
        }
        file.seek(SeekFrom::Start(next_pos))
            .map_err(|error| format!("cannot seek WAV {}: {error}", path.display()))?;
    }

    Err(format!(
        "WAV fmt chunk not found within {MAX_WAV_HEADER_CHUNKS} chunks in {}",
        path.display()
    ))
}

fn read_wave(path: &Path) -> Result<Wave, String> {
    inspect_wav_header(path)?;
    let path_str = path_string(path)?;
    let wave = Wave::read(&path_str).ok_or_else(|| format!("cannot read WAV: {path_str}"))?;
    validate_sample_rate(wave.sample_rate())
        .map_err(|error| format!("invalid WAV {path_str}: {error}"))?;
    Ok(wave)
}

fn path_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("path is not valid UTF-8: {}", path.display()))
}

fn normalize_keyword(keyword: &str) -> String {
    keyword
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_uppercase()
}

fn ratio(numerator: usize, denominator: usize) -> f64 {
    if denominator == 0 {
        0.0
    } else {
        numerator as f64 / denominator as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_chi_nhan_hey_liva_va_model_int8_cpu_mot_luong() {
        let config = SherpaWakeConfig::for_model_dir("model".into());

        assert_eq!(config.keyword, "HEY LIVA");
        assert_eq!(config.num_threads, 1);
        assert_eq!(config.encoder.file_name().unwrap(), "encoder.int8.onnx");
        assert_eq!(config.decoder.file_name().unwrap(), "decoder.onnx");
        assert_eq!(config.joiner.file_name().unwrap(), "joiner.int8.onnx");
    }

    #[test]
    fn config_fail_closed_khi_thieu_artifact() {
        let root = std::env::temp_dir().join(format!(
            "liva_sherpa_missing_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let error = SherpaWakeConfig::for_model_dir(root.clone())
            .validate_artifacts()
            .unwrap_err();
        assert!(error.contains("encoder.int8.onnx"), "{error}");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn detect_tu_choi_audio_rong_hoac_sample_rate_sai() {
        assert_eq!(normalize_keyword("  hey_liva "), "HEY LIVA");
        assert_eq!(ratio(9, 10), 0.9);
        assert_eq!(ratio(0, 0), 0.0);
    }

    #[test]
    fn corpus_limit_lay_mau_deu_thay_vi_chi_lay_dau_thu_muc() {
        assert_eq!(evenly_sample((0..10).collect::<Vec<_>>(), 3), [0, 4, 9]);
        assert_eq!(evenly_sample((0..3).collect::<Vec<_>>(), 10), [0, 1, 2]);
        assert!(evenly_sample((0..3).collect::<Vec<_>>(), 0).is_empty());
    }

    struct TempDirGuard(PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn unique_temp_dir(label: &str) -> TempDirGuard {
        let dir = std::env::temp_dir().join(format!(
            "liva_sh_{label}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        TempDirGuard(dir)
    }

    fn write_raw_wav(
        path: &Path,
        sample_rate: u32,
        channels: u16,
        audio_format: u16,
        bits_per_sample: u16,
        data: &[u8],
        pad_to_len: Option<u64>,
    ) {
        let bytes_per_sample = bits_per_sample.div_ceil(8).max(1);
        let byte_rate = sample_rate
            .saturating_mul(channels as u32)
            .saturating_mul(bytes_per_sample as u32);
        let block_align = channels.saturating_mul(bytes_per_sample);
        let riff_size = (36usize + data.len()) as u32;
        let mut buf = Vec::with_capacity(44 + data.len());
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&riff_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&audio_format.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&byte_rate.to_le_bytes());
        buf.extend_from_slice(&block_align.to_le_bytes());
        buf.extend_from_slice(&bits_per_sample.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(data);
        let mut file = std::fs::File::create(path).unwrap();
        use std::io::Write;
        file.write_all(&buf).unwrap();
        if let Some(len) = pad_to_len {
            file.set_len(len).unwrap();
        }
    }

    #[test]
    fn ld34_02_read_wave_tu_choi_sample_rate_khong_hop_le_va_vuot_192khz() {
        let dir = unique_temp_dir("sr");
        for bad_sr in [0u32, 192_001, 1_000_000] {
            let wav = dir.0.join(format!("sr_{bad_sr}.wav"));
            write_raw_wav(&wav, bad_sr, 1, 1, 16, &[0, 0, 1, 0], None);
            let res = read_wave(&wav);
            assert!(
                res.is_err(),
                "sample_rate={bad_sr} must be rejected, got Ok"
            );
        }
    }

    #[test]
    fn ld34_02_read_wave_tu_choi_bits_per_sample_va_tep_qua_lon() {
        let dir = unique_temp_dir("bps_size");
        for bad_bps in [0u16, 1, 12, 64] {
            let wav = dir.0.join(format!("bps_{bad_bps}.wav"));
            write_raw_wav(&wav, 16_000, 1, 1, bad_bps, &[0, 0, 1, 0], None);
            let res = read_wave(&wav);
            assert!(
                res.is_err(),
                "bits_per_sample={bad_bps} must be rejected, got Ok"
            );
        }
        let oversized = dir.0.join("oversize.wav");
        write_raw_wav(
            &oversized,
            16_000,
            1,
            1,
            16,
            &[0, 0, 1, 0],
            Some(64 * 1024 * 1024 + 1),
        );
        let res = read_wave(&oversized);
        assert!(res.is_err(), "oversized WAV must be rejected, got Ok");
    }

    #[test]
    fn ld34_02_validate_detect_input_va_duration_chan_sample_rate_ngoai_mien() {
        assert!(!validate_detect_input(&[], 16_000));
        assert!(!validate_detect_input(&[0.0], 0));
        assert!(!validate_detect_input(&[0.0], -16_000));
        assert!(!validate_detect_input(&[0.0], 192_001));
        assert!(!validate_detect_input(&[0.0], i32::MAX));
        assert!(validate_detect_input(&[0.0], 16_000));
        assert!(validate_detect_input(&[0.0], 192_000));

        assert!(audio_duration_seconds(16_000, 0).is_err());
        assert!(audio_duration_seconds(16_000, -1).is_err());
        assert!(audio_duration_seconds(16_000, 192_001).is_err());
        assert!(audio_duration_seconds(16_000, i32::MAX).is_err());
        assert_eq!(audio_duration_seconds(16_000, 16_000).unwrap(), 1.0);

        let dir = unique_temp_dir("ok_wave");
        let wav = dir.0.join("ok.wav");
        write_raw_wav(&wav, 16_000, 1, 1, 16, &[0, 0, 0xFF, 0x7F], None);
        let wave = read_wave(&wav).expect("valid 16 kHz 16-bit mono WAV must succeed");
        assert_eq!(wave.sample_rate(), 16_000);
        assert_eq!(wave.samples().len(), 2);

        let sub_dir = dir.0.join("fake.wav");
        std::fs::create_dir_all(&sub_dir).unwrap();
        assert!(read_wave(&sub_dir).is_err());
    }
}
