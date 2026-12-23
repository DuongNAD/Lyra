use rustfft::{FftPlanner, num_complex::Complex};

fn hann_window(size: usize) -> Vec<f32> {
    (0..size)
        .map(|i| 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / (size as f32 - 1.0)).cos()))
        .collect()
}

pub fn extract_style_vector(audio_data: &[f32]) -> Vec<f32> {
    let window_size = 512;
    let hop_length = 256;

    let mut padded_audio = audio_data.to_vec();
    if padded_audio.len() < window_size {
        padded_audio.resize(window_size, 0.0);
    }

    let num_frames = 1 + (padded_audio.len().saturating_sub(window_size)) / hop_length;
    let mut planner = FftPlanner::new();
    let fft = planner.plan_fft_forward(window_size);
    let window = hann_window(window_size);

    let mut magnitudes_sum = vec![0.0f32; 256];
    let mut frame_count = 0;

    for i in 0..num_frames {
        let start = i * hop_length;
        let mut buffer: Vec<Complex<f32>> = padded_audio[start..start + window_size]
            .iter()
            .zip(&window)
            .map(|(&x, &w)| Complex { re: x * w, im: 0.0 })
            .collect();

        fft.process(&mut buffer);

        for j in 0..256 {
            magnitudes_sum[j] += buffer[j].norm();
        }
        frame_count += 1;
    }

    let mut style_vector: Vec<f32> = magnitudes_sum
        .iter()
        .map(|&sum| sum / frame_count as f32)
        .collect();

    let is_silent =
        style_vector.iter().all(|&x| x == 0.0) || style_vector.iter().any(|x| x.is_nan());
    if is_silent {
        style_vector = vec![0.1f32; 256];
    }

    let mean: f32 = style_vector.iter().sum::<f32>() / 256.0;
    let variance: f32 = style_vector
        .iter()
        .map(|&x| (x - mean).powi(2))
        .sum::<f32>()
        / 256.0;
    let std_dev = variance.sqrt();

    for x in style_vector.iter_mut() {
        if std_dev > 1e-6 {
            *x = (*x - mean) / std_dev;
        } else {
            *x -= mean;
        }
        *x = *x * 0.185 - 0.005;
    }

    let mut final_profile = Vec::with_capacity(511 * 256);
    for _ in 0..511 {
        final_profile.extend_from_slice(&style_vector);
    }

    final_profile
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPECTED_LEN: usize = 511 * 256;

    #[test]
    fn empty_and_short_silent_audio_produce_exact_tiled_fallback_profile() {
        for input in [Vec::new(), vec![0.0_f32; 128], vec![0.0_f32; 1024]] {
            let profile = extract_style_vector(&input);
            assert_eq!(profile.len(), EXPECTED_LEN);
            assert!(profile.iter().all(|v| v.is_finite()));
            for &v in &profile {
                assert!(
                    (v - (-0.005_f32)).abs() < 1e-6,
                    "silent fallback must map constant vector to -0.005, got {v}"
                );
            }
        }
    }

    #[test]
    fn nan_audio_triggers_silent_fallback_without_propagating_nan() {
        let mut audio = vec![0.25_f32; 600];
        audio[42] = f32::NAN;
        let profile = extract_style_vector(&audio);
        assert_eq!(profile.len(), EXPECTED_LEN);
        assert!(
            profile.iter().all(|v| v.is_finite()),
            "NaN input must fall back cleanly to finite style vector"
        );
        for &v in &profile {
            assert!((v - (-0.005_f32)).abs() < 1e-6);
        }
    }

    #[test]
    fn sine_wave_produces_normalized_deterministic_511x256_profile() {
        let sample_rate = 24_000.0_f32;
        let make_sine = |freq: f32| -> Vec<f32> {
            (0..2048)
                .map(|i| (2.0 * std::f32::consts::PI * freq * (i as f32) / sample_rate).sin())
                .collect()
        };

        let low = extract_style_vector(&make_sine(220.0));
        let low_repeat = extract_style_vector(&make_sine(220.0));
        let high = extract_style_vector(&make_sine(1_760.0));

        assert_eq!(low.len(), EXPECTED_LEN);
        assert_eq!(low, low_repeat, "style extraction must be deterministic");
        assert!(low.iter().all(|v| v.is_finite()));

        // All 511 frames must be identical copies of the first 256-dim frame.
        let frame0 = &low[..256];
        for idx in 1..511 {
            assert_eq!(&low[idx * 256..(idx + 1) * 256], frame0);
        }

        // Normalized frame has mean ~= -0.005 and std_dev ~= 0.185.
        let mean: f32 = frame0.iter().sum::<f32>() / 256.0;
        let var: f32 = frame0.iter().map(|&x| (x - mean).powi(2)).sum::<f32>() / 256.0;
        let std_dev = var.sqrt();
        assert!((mean - (-0.005)).abs() < 1e-4, "unexpected mean: {mean}");
        assert!(
            (std_dev - 0.185).abs() < 1e-3,
            "unexpected std_dev: {std_dev}"
        );

        // Distinct frequencies should yield distinct spectral style vectors.
        assert_ne!(frame0, &high[..256]);
    }

    #[test]
    fn large_finite_input_stays_finite_without_nan_leak() {
        let huge = vec![1e38_f32; 512];
        let profile = extract_style_vector(&huge);
        assert_eq!(profile.len(), EXPECTED_LEN);
        assert!(
            profile.iter().all(|v| v.is_finite()),
            "finite f32 audio should not overflow style_vector into NaN/Inf"
        );
    }
}
