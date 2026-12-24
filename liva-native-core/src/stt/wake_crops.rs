//! Nghe riêng từng khúc ngắn trượt dọc clip để tìm tên gọi khi trong phòng có tiếng người khác.
//!
//! Mel của Parakeet được chuẩn hoá trên cả clip, nên chỉ cần có tiếng TV hay người khác trong cùng clip
//! là không còn nghe ra "hây lai ra". Đo 24/12/2026 với 9 lần gọi giọng thật chen giữa tiếng người đọc:
//! nghe cả clip nhận 1 đến 3, nghe khúc trượt 1 s thì nhận 8 đến 9 (bước 0,25 s và 0,5 s như nhau);
//! tiếng người đọc đè lên thì nhận 4 đến 5.

const LEN: usize = 16_000;
const STEP: usize = 8_000;
const PAD: usize = 4_800;
/// Khúc nhỏ hơn mức này là phòng im, không đáng nghe.
const MIN_LEVEL: f32 = 0.004;

/// Mẫu đầu của từng khúc cần nghe. Clip đã qua cắt câu nên dài nhất 10 s, tức nhiều nhất 19 khúc.
pub fn starts(audio: &[f32]) -> impl Iterator<Item = usize> + '_ {
    let last = audio.len().saturating_sub(LEN);
    // Khúc cuối sát mép, để tên gọi nằm cuối clip không bị cụt.
    (0..last)
        .step_by(STEP)
        .chain(std::iter::once(last))
        .filter(|&from| {
            let part = &audio[from..(from + LEN).min(audio.len())];
            let energy: f32 = part.iter().map(|s| s * s).sum();
            energy > MIN_LEVEL * MIN_LEVEL * part.len() as f32
        })
}

/// Khúc bắt đầu ở `from`, thêm chút tiếng nền rất nhỏ hai đầu. Trả kèm mẫu của clip ứng với đầu khúc
/// (âm: nằm trong phần đệm).
pub fn crop(audio: &[f32], from: usize) -> (Vec<f32>, isize) {
    // Im tuyệt đối làm lệch chuẩn hoá mel, nên đệm bằng nhiễu cỡ 3e-4 như phòng yên.
    let mut seed = 0x2545_F491_u32;
    let mut noise = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        (seed as f32 / u32::MAX as f32 - 0.5) * 1e-3
    };
    let mut out: Vec<f32> = (0..PAD).map(|_| noise()).collect();
    out.extend_from_slice(&audio[from..(from + LEN).min(audio.len())]);
    out.extend((0..PAD).map(|_| noise()));
    (out, from as isize - PAD as isize)
}

/// Cả clip chép ra rõ một câu thường có "... hay lại ra ..." ở giữa. Cắt khúc ngay trước cụm đó thì
/// phần đệm giả làm khoảng lặng, và cụm bị tưởng là lời gọi.
///
/// Đo 25/12/2026: 62 câu "anh ấy hay lại ra ngoài" nghe cả clip nhầm 1, thêm khúc trượt thì nhầm 45,
/// bỏ khúc trượt khi gặp câu như vậy thì còn 2. 25 clip có lời gọi thật chen giữa tiếng người đọc mà
/// chỉ khúc trượt mới nghe ra: không clip nào bị chặn.
pub fn is_plain_sentence(whole_clip: &str) -> bool {
    const LY: [&str; 8] = ["lại", "lai", "lái", "lay", "lây", "loại", "lãi", "lài"];
    let text = whole_clip.to_lowercase();
    let words: Vec<&str> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    // "Hây lai ra" ở đầu câu thì vẫn có thể là lời gọi.
    let called = words
        .first()
        .is_some_and(|w| w.starts_with('h') || matches!(*w, "ê" | "e"));
    let first = if called { 2 } else { 1 };
    words
        .windows(2)
        .skip(first)
        .any(|w| LY.contains(&w[0]) && (w[1].starts_with(['r', 'd']) || w[1].starts_with("gi")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crops_cover_the_whole_clip_and_skip_silence() {
        let audio = [vec![0.0; 40_000], vec![0.1; 25_000]].concat();
        let found: Vec<usize> = starts(&audio).collect();
        assert_eq!(found.last(), Some(&(audio.len() - LEN)));
        assert!(found[0] + LEN > 40_000, "phòng im thì bỏ qua: {found:?}");
        assert!(found.windows(2).all(|w| w[1] - w[0] <= STEP));
        assert_eq!(starts(&vec![0.0; 48_000]).count(), 0);
        assert_eq!(starts(&[]).count(), 0);
        assert_eq!(starts(&vec![0.1; 8_000]).collect::<Vec<_>>(), [0]);
        assert_eq!(starts(&vec![0.1; 160_000]).count(), 19);
    }

    #[test]
    fn crop_maps_back_to_the_clip() {
        let audio: Vec<f32> = (0..64_000).map(|i| i as f32 / 64_000.0).collect();
        let (clip, origin) = crop(&audio, 32_000);
        assert_eq!(origin, 32_000 - PAD as isize);
        assert_eq!(clip.len(), LEN + 2 * PAD);
        assert_eq!(clip[PAD], audio[(origin + PAD as isize) as usize]);
        assert_eq!(crop(&audio[..8_000], 0).0.len(), 8_000 + 2 * PAD);
    }

    #[test]
    fn cau_thuong_co_hay_lai_ra_o_giua_thi_khong_cat_khuc() {
        for text in [
            "Anh ấy hay lại ra ngoài hút thuốc.",
            "Máy hay loại ra tiếng kêu lạ.",
            "Hôm nay lại ra muộn.",
            "Ông hay lái ra biển câu cá.",
            "Cửa hàng hay lại gia mẫu mới.",
        ] {
            assert!(is_plain_sentence(text), "{text}");
        }
        for text in [
            "",
            "Hây lai ra",
            "Hãy lại ra.",
            "Ê lai ra, mở nhạc đi",
            "Hay là rồi.",
            "Số người có mặt quá rõ việc mọi.",
            "Lại ra",
            "Anh ấy đã quay lại đây",
        ] {
            assert!(!is_plain_sentence(text), "{text}");
        }
    }
}
