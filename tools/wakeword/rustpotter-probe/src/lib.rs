use rustpotter::{
    Rustpotter, RustpotterConfig, ScoreMode, VADMode, WakewordRef, WakewordRefBuildFromFiles,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const WAKE_KEYWORD: &str = "HEY LIVA";
pub const MAX_WAV_FILE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_SAMPLE_RATE_HZ: u32 = 192_000;
const SAMPLE_RATE: u32 = 16_000;
const CHANNELS: u16 = 1;
const MFCC_SIZE: u16 = 16;

#[derive(Clone, Debug)]
pub struct PersonalWakeConfig {
    pub threshold: f32,
    pub avg_threshold: f32,
    pub min_scores: usize,
}

impl Default for PersonalWakeConfig {
    fn default() -> Self {
        Self {
            threshold: 0.5,
            avg_threshold: 0.2,
            min_scores: 5,
        }
    }
}

pub struct PersonalWakeDetector {
    detector: Rustpotter,
}

impl PersonalWakeDetector {
    pub fn enroll(enrollment: &[PathBuf], config: &PersonalWakeConfig) -> Result<Self, String> {
        if !(3..=8).contains(&enrollment.len()) {
            return Err(format!(
                "personal wake enrollment requires 3 to 8 WAV files, got {}",
                enrollment.len()
            ));
        }
        let enrollment = enrollment
            .iter()
            .map(|path| path_string(path))
            .collect::<Result<Vec<_>, _>>()?;
        let wakeword = WakewordRef::new_from_sample_files(
            WAKE_KEYWORD.to_owned(),
            None,
            None,
            enrollment,
            MFCC_SIZE,
        )?;

        let mut native = RustpotterConfig::default();
        native.fmt.sample_rate = SAMPLE_RATE as usize;
        native.fmt.channels = CHANNELS;
        native.detector.threshold = config.threshold;
        native.detector.avg_threshold = config.avg_threshold;
        native.detector.min_scores = config.min_scores;
        native.detector.score_mode = ScoreMode::P50;
        native.detector.vad_mode = Some(VADMode::Medium);
        native.detector.eager = false;

        let mut detector = Rustpotter::new(&native)?;
        detector.add_wakeword_ref("hey_liva", wakeword)?;
        Ok(Self { detector })
    }

    pub fn detect_clip(&mut self, samples: &[f32]) -> bool {
        self.detector.reset();
        let frame_size = self.detector.get_samples_per_frame();
        if frame_size == 0 || samples.is_empty() {
            return false;
        }

        let mut frame = vec![0.0_f32; frame_size];
        for chunk in samples.chunks(frame_size) {
            frame.fill(0.0);
            frame[..chunk.len()].copy_from_slice(chunk);
            if self.detector.process_samples(frame.clone()).is_some() {
                return true;
            }
        }

        // Flush the partial-detection window after a finite clip.
        for _ in 0..(SAMPLE_RATE as usize / frame_size + 1) {
            if self
                .detector
                .process_samples(vec![0.0_f32; frame_size])
                .is_some()
            {
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Serialize)]
pub struct PersonalWakeMetrics {
    pub keyword: &'static str,
    pub enrollment_total: usize,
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

pub fn benchmark(
    detector: &mut PersonalWakeDetector,
    enrollment: &[PathBuf],
    positives: &[PathBuf],
    negatives: &[PathBuf],
) -> Result<PersonalWakeMetrics, String> {
    let started = Instant::now();
    let enrollment_paths = enrollment
        .iter()
        .filter_map(|path| path.canonicalize().ok())
        .collect::<HashSet<_>>();
    let positives = positives
        .iter()
        .filter(|path| {
            path.canonicalize()
                .map(|resolved| !enrollment_paths.contains(&resolved))
                .unwrap_or(true)
        })
        .collect::<Vec<_>>();

    let mut true_positive = 0;
    for path in &positives {
        let clip = read_wav(path)?;
        if detector.detect_clip(&clip.samples) {
            true_positive += 1;
        }
    }

    let mut false_positive = 0;
    let mut negative_audio_seconds = 0.0;
    for path in negatives {
        let clip = read_wav(path)?;
        negative_audio_seconds += clip.samples.len() as f64 / SAMPLE_RATE as f64;
        if detector.detect_clip(&clip.samples) {
            false_positive += 1;
        }
    }

    let positive_total = positives.len();
    let negative_total = negatives.len();
    let negative_audio_hours = negative_audio_seconds / 3600.0;
    Ok(PersonalWakeMetrics {
        keyword: WAKE_KEYWORD,
        enrollment_total: enrollment.len(),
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
        .map_err(|error| format!("cannot read WAV directory {}: {error}", directory.display()))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|value| value.to_str())
                .is_some_and(|value| value.eq_ignore_ascii_case("wav"))
        })
        .collect::<Vec<_>>();
    files.sort();
    Ok(limit.map_or(files.clone(), |limit| even_sample(files, limit)))
}

pub fn even_sample<T>(items: Vec<T>, limit: usize) -> Vec<T> {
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
        .collect::<HashSet<_>>();
    items
        .into_iter()
        .enumerate()
        .filter_map(|(index, item)| selected.contains(&index).then_some(item))
        .collect()
}

struct AudioClip {
    samples: Vec<f32>,
}

fn validate_wav_spec(path: &Path, spec: hound::WavSpec) -> Result<(), String> {
    if spec.sample_rate == 0 || spec.sample_rate > MAX_SAMPLE_RATE_HZ {
        return Err(format!(
            "WAV sample rate out of range 1..={MAX_SAMPLE_RATE_HZ} ({} is {} Hz)",
            path.display(),
            spec.sample_rate
        ));
    }
    if spec.sample_rate != SAMPLE_RATE || spec.channels != CHANNELS {
        return Err(format!(
            "WAV must be 16 kHz mono ({} is {} Hz, {} channels)",
            path.display(),
            spec.sample_rate,
            spec.channels
        ));
    }
    if !matches!(spec.bits_per_sample, 8 | 16 | 24 | 32) {
        return Err(format!(
            "WAV bits_per_sample must be one of 8, 16, 24, 32 ({} is {})",
            path.display(),
            spec.bits_per_sample
        ));
    }
    if spec.sample_format == hound::SampleFormat::Float && spec.bits_per_sample != 32 {
        return Err(format!(
            "float WAV must be 32-bit ({} is {} bits)",
            path.display(),
            spec.bits_per_sample
        ));
    }
    Ok(())
}

fn read_wav(path: &Path) -> Result<AudioClip, String> {
    let file = std::fs::File::open(path)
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
    if metadata.len() > MAX_WAV_FILE_BYTES {
        return Err(format!(
            "WAV file exceeds maximum size of {} bytes ({} is {} bytes)",
            MAX_WAV_FILE_BYTES,
            path.display(),
            metadata.len()
        ));
    }
    let mut reader = hound::WavReader::new(std::io::BufReader::new(file))
        .map_err(|error| format!("cannot read WAV {}: {error}", path.display()))?;
    let spec = reader.spec();
    validate_wav_spec(path, spec)?;
    let samples = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .samples::<f32>()
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("invalid float WAV {}: {error}", path.display()))?,
        hound::SampleFormat::Int => {
            let scale = ((1_i64 << (spec.bits_per_sample - 1)) - 1) as f32;
            reader
                .samples::<i32>()
                .map(|sample| sample.map(|value| value as f32 / scale))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| format!("invalid PCM WAV {}: {error}", path.display()))?
        }
    };
    Ok(AudioClip { samples })
}

fn path_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("path is not valid UTF-8: {}", path.display()))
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
    fn lay_mau_corpus_rai_deu() {
        assert_eq!(even_sample((0..10).collect(), 3), [0, 4, 9]);
        assert_eq!(even_sample((0..3).collect(), 10), [0, 1, 2]);
        assert!(even_sample((0..3).collect(), 0).is_empty());
    }

    #[test]
    fn enrollment_bat_buoc_tu_ba_den_tam_mau() {
        let error = PersonalWakeDetector::enroll(&[], &PersonalWakeConfig::default())
            .err()
            .expect("empty enrollment must fail");
        assert!(error.contains("3 to 8"), "{error}");
    }

    #[test]
    fn cau_goi_duy_nhat_la_hey_liva() {
        assert_eq!(WAKE_KEYWORD, "HEY LIVA");
        assert_eq!(PersonalWakeConfig::default().min_scores, 5);
    }

    struct TempDirGuard(PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn unique_temp_dir(label: &str) -> TempDirGuard {
        let dir = std::env::temp_dir().join(format!(
            "liva_rp_{label}_{}_{}",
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
    fn ld34_01_read_wav_tu_choi_bits_per_sample_ngoai_tap_hop_le() {
        let dir = unique_temp_dir("bps");
        for bad_bps in [0u16, 1, 12, 64] {
            let wav = dir.0.join(format!("bad_{bad_bps}.wav"));
            write_raw_wav(&wav, 16_000, 1, 1, bad_bps, &[1, 0, 2, 0], None);
            let res = read_wav(&wav);
            assert!(
                res.is_err(),
                "bits_per_sample={bad_bps} must be rejected, got Ok"
            );
        }
    }

    #[test]
    fn ld34_01_read_wav_tu_choi_tep_wav_vuot_tran_kich_thuoc() {
        let dir = unique_temp_dir("oversize");
        let wav = dir.0.join("oversize.wav");
        write_raw_wav(&wav, 16_000, 1, 1, 16, &[], Some(64 * 1024 * 1024 + 1));
        let err = read_wav(&wav)
            .err()
            .expect("oversized WAV file must be rejected");
        assert!(
            err.to_lowercase().contains("size")
                || err.to_lowercase().contains("large")
                || err.contains("64"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn ld34_01_validate_wav_spec_va_read_wav_hop_le() {
        let p = Path::new("sample.wav");
        for bad_bps in [0u16, 1, 7, 12, 20, 64] {
            let spec = hound::WavSpec {
                channels: 1,
                sample_rate: 16_000,
                bits_per_sample: bad_bps,
                sample_format: hound::SampleFormat::Int,
            };
            assert!(validate_wav_spec(p, spec).is_err());
        }
        for bad_sr in [0u32, 192_001, u32::MAX] {
            let spec = hound::WavSpec {
                channels: 1,
                sample_rate: bad_sr,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            };
            assert!(validate_wav_spec(p, spec).is_err());
        }
        for ok_bps in [8u16, 16, 24, 32] {
            let spec = hound::WavSpec {
                channels: 1,
                sample_rate: 16_000,
                bits_per_sample: ok_bps,
                sample_format: hound::SampleFormat::Int,
            };
            assert!(validate_wav_spec(p, spec).is_ok());
        }
        let dir = unique_temp_dir("ok_wav");
        let wav = dir.0.join("ok.wav");
        write_raw_wav(&wav, 16_000, 1, 1, 16, &[0, 0, 0xFF, 0x7F], None);
        let clip = read_wav(&wav).expect("valid 16 kHz 16-bit mono WAV must succeed");
        assert_eq!(clip.samples.len(), 2);
        assert!(clip.samples.iter().all(|s| s.is_finite()));
        let sub_dir = dir.0.join("fake.wav");
        std::fs::create_dir_all(&sub_dir).unwrap();
        assert!(read_wav(&sub_dir).is_err());
    }
}
