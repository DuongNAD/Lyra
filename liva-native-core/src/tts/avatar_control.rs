/// Mọi tag mà LLM được phép phát ra.
///
/// Danh sách này phải TRÙNG KHỚP `AVATAR_EMOTIONS` + `AVATAR_ACTIONS` trong
/// `liva-ui/src/utils/avatarControlTags.ts`. Lệch một tên là hỏng một chiều:
/// UI nuốt tag mà TTS vẫn đọc lên, hoặc ngược lại.
const AVATAR_CONTROL_TAGS: [&str; 11] = [
    // Cảm xúc
    "happy",
    "sad",
    "angry",
    "surprised",
    "neutral",
    "relaxed",
    // Hành động
    "wave",
    "nod",
    "jump",
    "come_closer",
    "step_back",
];

/// Các thẻ cảm xúc đứng đầu [`AVATAR_CONTROL_TAGS`].
const EMOTION_TAG_COUNT: usize = 6;

fn is_control_tag(tag: &str) -> bool {
    AVATAR_CONTROL_TAGS.contains(&tag) || is_animation_tag_syntax(tag)
}

fn is_animation_tag_syntax(tag: &str) -> bool {
    let Some(id) = tag.strip_prefix("anim:") else {
        return false;
    };
    !id.is_empty() && id.len() <= 6 && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// `partial` còn có thể lớn lên thành một tag thật không? Dùng để chặn việc
/// giữ văn bản lại vô hạn khi gặp một ngoặc mở không bao giờ đóng.
fn is_viable_tag_prefix(partial: &str) -> bool {
    AVATAR_CONTROL_TAGS
        .iter()
        .any(|tag| tag.starts_with(partial))
        || "anim:".starts_with(partial)
        || partial
            .strip_prefix("anim:")
            .is_some_and(|id| id.len() <= 6 && id.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Độ dài tối đa (ký tự) của phần giữa hai ngoặc mà ở chế độ tiền tố vẫn còn
/// được coi là một thẻ điều khiển (`come_closer` = 11, `anim:999999` = 11).
const MAX_PREFIX_TAG_LEN: usize = 16;

/// Phần giữa ngoặc có "dáng" một thẻ điều khiển không: ngắn, chỉ gồm chữ/số/
/// `_`/`:`, không khoảng trắng. `[Lưu ý: xem bên dưới]` hay `[2 + 2 = 4`
/// không phải thẻ, nên không được nuốt.
fn looks_like_control_tag(inner: &str) -> bool {
    inner.len() <= MAX_PREFIX_TAG_LEN
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b':')
}

/// Lọc tag điều khiển avatar ra khỏi văn bản trước khi đưa vào TTS.
///
/// Hai chế độ, khác nhau có chủ đích:
///
/// - **Tiền tố** (trước khi có chữ hiển thị): nuốt *mọi* cụm ngắn dạng thẻ
///   (`looks_like_control_tag`) trong ngoặc vuông, quen hay lạ. Ngoặc mở không
///   bao giờ đóng, hoặc nội dung không giống thẻ, được đọc như chữ thường —
///   không bao giờ nuốt cả câu trả lời (LD09-09). Một `[dance]` do model bịa ra tuyệt đối không được đọc lên,
///   và ở đầu câu trả lời thì không có ngoặc hợp lệ nào cần bảo vệ.
/// - **Thân** (sau khi đã có chữ): chỉ nuốt ngoặc có nội dung khớp danh sách
///   trắng. Đây là thứ cho phép đổi cảm xúc giữa lượt trả lời, mà
///   `Kết quả [2 + 2] là 4.` vẫn được đọc nguyên vẹn.
#[derive(Debug)]
pub(crate) struct AvatarSpeechFilter {
    pending: String,
    reading_control_prefix: bool,
    cue: AvatarCue,
}

/// Nét mặt và động tác model gắn cho đoạn chữ sắp đọc. Thẻ sau đè thẻ trước.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AvatarCue {
    pub(crate) emotion: Option<&'static str>,
    pub(crate) action: Option<&'static str>,
}

impl AvatarCue {
    fn note(&mut self, tag: &str) {
        let Some(index) = AVATAR_CONTROL_TAGS.iter().position(|known| *known == tag) else {
            return;
        };
        let known = Some(AVATAR_CONTROL_TAGS[index]);
        if index < EMOTION_TAG_COUNT {
            self.emotion = known;
        } else {
            self.action = known;
        }
    }
}

impl Default for AvatarSpeechFilter {
    fn default() -> Self {
        Self {
            pending: String::new(),
            reading_control_prefix: true,
            cue: AvatarCue::default(),
        }
    }
}

impl AvatarSpeechFilter {
    /// Lấy các thẻ đã lọc kể từ lần gọi trước.
    pub(crate) fn take_cue(&mut self) -> AvatarCue {
        std::mem::take(&mut self.cue)
    }

    pub(crate) fn push(&mut self, chunk: &str) -> String {
        self.pending.push_str(chunk);

        while self.reading_control_prefix {
            let trimmed_len = self.pending.len() - self.pending.trim_start().len();
            if trimmed_len > 0 {
                self.pending.drain(..trimmed_len);
            }
            if self.pending.is_empty() {
                return String::new();
            }
            if !self.pending.starts_with('[') {
                self.reading_control_prefix = false;
                break;
            }

            let Some(closing_bracket) = self.pending.find(']') else {
                // Chưa có `]`: chỉ giữ lại khi còn có thể là một thẻ ngắn đang
                // bị cắt giữa chừng; còn lại coi `[` là chữ thường.
                if looks_like_control_tag(&self.pending[1..]) {
                    return String::new();
                }
                self.reading_control_prefix = false;
                break;
            };
            if !looks_like_control_tag(&self.pending[1..closing_bracket]) {
                self.reading_control_prefix = false;
                break;
            }
            self.cue.note(&self.pending[1..closing_bracket]);
            self.pending.drain(..=closing_bracket);
        }

        let mut out = String::new();
        self.drain_body(&mut out);
        out
    }

    /// Lọc theo danh sách trắng trên phần thân câu trả lời.
    fn drain_body(&mut self, out: &mut String) {
        loop {
            let Some(open) = self.pending.find('[') else {
                out.push_str(&self.pending);
                self.pending.clear();
                return;
            };

            // `[` và `]` đều là ASCII nên mọi chỉ số dưới đây rơi đúng biên ký tự.
            let Some(rel_closing) = self.pending[open + 1..].find(']') else {
                // Chưa thấy `]`. Chỉ giữ phần đuôi lại khi nó còn có thể trở
                // thành tag, để luồng bị cắt kiểu `…[ha` + `ppy] …` vẫn ghép
                // đúng — còn `Kết quả [2 + 2` thì phát ra ngay, không bắt TTS
                // chờ một ngoặc sẽ không bao giờ đóng.
                if is_viable_tag_prefix(&self.pending[open + 1..]) {
                    out.push_str(&self.pending[..open]);
                    self.pending.drain(..open);
                } else {
                    out.push_str(&self.pending);
                    self.pending.clear();
                }
                return;
            };

            let closing = open + 1 + rel_closing;
            out.push_str(&self.pending[..open]);
            if is_control_tag(&self.pending[open + 1..closing]) {
                self.cue.note(&self.pending[open + 1..closing]);
            } else {
                // Ngoặc thật trong văn bản — trả lại nguyên vẹn.
                out.push_str(&self.pending[open..=closing]);
            }
            self.pending.drain(..=closing);
        }
    }

    /// Hết luồng. Phần còn treo chỉ có thể là một ngoặc tiền tố chưa đóng hoặc
    /// một đoạn tag còn dở đang được giữ lại — không bao giờ là văn bản thường,
    /// vì `drain_body` đã nhả mọi thứ không thể thành tag. Nên chỗ này đóng an
    /// toàn: `[ha` bị cắt cụt thì bỏ, chứ không đọc lên thành "ha".
    pub(crate) fn finish(&mut self) -> String {
        self.pending.clear();
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{AVATAR_CONTROL_TAGS, AvatarSpeechFilter};

    #[test]
    fn action_tag_bi_cat_doi_khong_di_vao_tts() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(filter.push("[wa"), "");
        assert_eq!(filter.push("ve]Xin chào."), "Xin chào.");
    }

    #[test]
    fn nhieu_tag_va_tag_la_o_dau_cau_deu_bi_loai() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(
            filter.push("[happy] [jump] [dance] Tuyệt quá!"),
            "Tuyệt quá!"
        );
    }

    #[test]
    fn dau_ngoac_sau_khi_van_ban_bat_dau_duoc_giu_nguyen() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(
            filter.push("Kết quả [2 + 2] là 4."),
            "Kết quả [2 + 2] là 4."
        );
    }

    #[test]
    fn stream_ket_thuc_giua_tag_thi_bo_fail_closed() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(filter.push("[ju"), "");
        assert_eq!(filter.finish(), "");
    }

    // ── U26: tag giữa câu ────────────────────────────────────────────────────

    #[test]
    fn tag_giua_cau_bi_loai_khoi_tts() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(
            filter.push("Chào bạn. [happy] Vui quá!"),
            "Chào bạn.  Vui quá!"
        );
    }

    #[test]
    fn animation_id_hop_le_va_khong_ro_deu_khong_bi_doc_len() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(
            filter.push("[anim:201]Xin chào[anim:999999] bạn."),
            "Xin chào bạn."
        );
    }

    #[test]
    fn nhieu_tag_giua_cau_deu_bi_loai() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(
            filter.push("Xong rồi[nod], nhưng hỏng[sad] mất."),
            "Xong rồi, nhưng hỏng mất."
        );
    }

    #[test]
    fn tag_la_giua_cau_duoc_giu_lai_khac_voi_o_tien_to() {
        let mut filter = AvatarSpeechFilter::default();

        // Ở tiền tố, `[dance]` bị nuốt (xem nhieu_tag_va_tag_la_o_dau_cau_deu_bi_loai).
        // Ở giữa câu thì KHÔNG — nếu nuốt, mọi ngoặc vuông hợp lệ đều biến mất.
        assert_eq!(
            filter.push("Nhạc nền [dance mix] rất hay."),
            "Nhạc nền [dance mix] rất hay."
        );
    }

    #[test]
    fn tag_giua_cau_bi_cat_doi_giua_hai_chunk_van_ghep_dung() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(filter.push("Chào bạn. [wa"), "Chào bạn. ");
        assert_eq!(filter.push("ve] Hẹn gặp lại."), " Hẹn gặp lại.");
    }

    #[test]
    fn ngoac_khong_the_thanh_tag_khong_lam_nghen_luong() {
        let mut filter = AvatarSpeechFilter::default();

        // `2 + 2` không thể lớn lên thành tag nào ⇒ nhả ngay, TTS không phải đợi
        // dấu `]` ở chunk sau. Đây là khác biệt so với `[wa` ở test trên.
        assert_eq!(filter.push("Kết quả [2 + 2"), "Kết quả [2 + 2");
        assert_eq!(filter.push("] là 4."), "] là 4.");
    }

    #[test]
    fn tag_dang_do_o_cuoi_luong_bi_bo_chu_khong_doc_len() {
        let mut filter = AvatarSpeechFilter::default();

        assert_eq!(filter.push("Chào bạn. [ha"), "Chào bạn. ");
        assert_eq!(filter.finish(), "");
    }

    #[test]
    fn ka17_chuyen_cam_xuc_ranh_gioi_cau_tieng_viet_khong_ro_the_vao_tts() {
        let mut filter = AvatarSpeechFilter::default();
        let chunks = [
            "[sad] Nghe thật nặng nề. [re",
            "laxed] Hãy nghỉ một chút. [sur",
            "prised] Kết quả [2 + 2] vẫn giữ nguyên.",
        ];
        let mut spoken = String::new();
        for chunk in chunks {
            spoken.push_str(&filter.push(chunk));
        }
        spoken.push_str(&filter.finish());
        assert_eq!(
            spoken,
            "Nghe thật nặng nề.  Hãy nghỉ một chút.  Kết quả [2 + 2] vẫn giữ nguyên."
        );
        for tag in AVATAR_CONTROL_TAGS {
            assert!(
                !spoken.contains(&format!("[{tag}]")),
                "không được để rò thẻ [{tag}] vào TTS: {spoken}"
            );
        }
    }

    /// Bảng ca kiểm dùng CHUNG với `liva-ui/tests/utils/avatarControlTags.test.ts`.
    /// Hai bản cài đặt phải cho ra cùng một văn bản còn lại; lệch là TTS đọc lên
    /// một tag mà UI đã nuốt, hoặc ngược lại.
    #[test]
    fn bang_ca_kiem_chung_voi_ban_typescript() {
        let cases: [(&str, &str); 11] = [
            ("[happy] Xin chào.", "Xin chào."),
            ("[happy] [jump] [dance] Tuyệt quá!", "Tuyệt quá!"),
            ("Kết quả [2 + 2] là 4.", "Kết quả [2 + 2] là 4."),
            ("Chào bạn. [happy] Vui quá!", "Chào bạn.  Vui quá!"),
            (
                "Xong rồi[nod], nhưng hỏng[sad] mất.",
                "Xong rồi, nhưng hỏng mất.",
            ),
            (
                "Nhạc nền [dance mix] rất hay.",
                "Nhạc nền [dance mix] rất hay.",
            ),
            (
                "[come_closer]Lại đây[step_back] rồi lùi.",
                "Lại đây rồi lùi.",
            ),
            ("Không có tag nào cả.", "Không có tag nào cả."),
            (
                "[sad] Nghe thật nặng nề. [relaxed] Hãy nghỉ một chút.",
                "Nghe thật nặng nề.  Hãy nghỉ một chút.",
            ),
            // LD09-09
            (
                "[Lưu ý rằng kết quả này chưa chắc chắn. Mình nói tiếp nhé.",
                "[Lưu ý rằng kết quả này chưa chắc chắn. Mình nói tiếp nhé.",
            ),
            (
                "[Lưu ý: xem bên dưới] rồi nói tiếp.",
                "[Lưu ý: xem bên dưới] rồi nói tiếp.",
            ),
        ];

        for (input, expected) in cases {
            let mut filter = AvatarSpeechFilter::default();
            let got = format!("{}{}", filter.push(input), filter.finish());
            assert_eq!(got, expected, "đầu vào: {input:?}");
        }
    }

    // ── LD09-09: ngoặc mở không đóng không được nuốt cả câu trả lời ─────────

    #[test]
    fn ld09_09_ngoac_mo_khong_dong_o_dau_cau_van_doc_duoc() {
        let mut filter = AvatarSpeechFilter::default();
        let mut spoken = filter.push("[Lưu ý rằng kết quả này chưa chắc chắn. Mình nói tiếp nhé.");
        spoken.push_str(&filter.push(" Còn nữa."));
        spoken.push_str(&filter.finish());
        assert_eq!(
            spoken,
            "[Lưu ý rằng kết quả này chưa chắc chắn. Mình nói tiếp nhé. Còn nữa."
        );
    }

    #[test]
    fn ld09_09_ngoac_dau_cau_noi_dung_dai_co_dong_van_doc_duoc() {
        let mut filter = AvatarSpeechFilter::default();
        assert_eq!(
            filter.push("[Lưu ý: xem bên dưới] rồi nói tiếp."),
            "[Lưu ý: xem bên dưới] rồi nói tiếp."
        );
    }

    #[test]
    fn ld09_09_the_dau_cau_bi_cat_doi_van_ghep_dung_va_ngoac_ngan_chua_dong_duoc_nha() {
        let mut filter = AvatarSpeechFilter::default();
        assert_eq!(filter.push("[hap"), "");
        assert_eq!(filter.push("py] Chào!"), "Chào!");

        let mut filter = AvatarSpeechFilter::default();
        assert_eq!(filter.push("[2 + 2"), "[2 + 2");
    }

    #[test]
    fn danh_sach_tag_khong_rong_va_khong_trung() {
        let mut sorted = AVATAR_CONTROL_TAGS;
        sorted.sort_unstable();
        let mut deduped = sorted.to_vec();
        deduped.dedup();
        assert_eq!(
            deduped.len(),
            AVATAR_CONTROL_TAGS.len(),
            "có tag trùng nhau"
        );
        assert!(AVATAR_CONTROL_TAGS.iter().all(|tag| !tag.is_empty()));
    }
}
