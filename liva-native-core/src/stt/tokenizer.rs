use std::path::Path;
use tokenizers::Tokenizer;

/// Các khoá cấp cao nhất mà `tokenizers` hiểu.
const KNOWN_KEYS: [&str; 9] = [
    "version",
    "truncation",
    "padding",
    "added_tokens",
    "normalizer",
    "pre_tokenizer",
    "post_processor",
    "decoder",
    "model",
];

/// Đọc `tokenizer.json`, bỏ các khoá cấp cao nhất mà `tokenizers` không biết.
///
/// Bản gốc của Nemotron có thêm khoá `pretokenizer` (viết liền). `tokenizers` 0.21 gặp khoá lạ
/// thì không đọc bỏ giá trị của nó nên báo lỗi cú pháp ở khoá kế tiếp hoặc cuối tệp, và máy cài
/// mới không nghe được dù tệp tải về đúng mã băm. Bỏ khoá đó không đổi kết quả: `decode` bên dưới
/// chỉ tra bảng từ.
fn parse_tokenizer(bytes: &[u8]) -> Result<Tokenizer, String> {
    let mut json: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| format!("Failed to load tokenizer: {}", e))?;
    if let Some(map) = json.as_object_mut() {
        map.retain(|key, _| KNOWN_KEYS.contains(&key.as_str()));
    }
    serde_json::from_value(json).map_err(|e| format!("Failed to load tokenizer: {}", e))
}

pub struct SttTokenizer {
    tokenizer: Tokenizer,
    blank_id: u32,
}

impl SttTokenizer {
    pub fn load<P: AsRef<Path>>(model_dir: P) -> Result<Self, String> {
        let tokenizer_path = model_dir.as_ref().join("tokenizer.json");
        if !tokenizer_path.exists() {
            return Err(format!(
                "tokenizer.json not found in {:?}",
                model_dir.as_ref()
            ));
        }

        let bytes = std::fs::read(&tokenizer_path)
            .map_err(|e| format!("Failed to read {:?}: {}", tokenizer_path, e))?;
        let tokenizer = parse_tokenizer(&bytes)?;

        // Standard blank ID for Nemotron is 13087
        let blank_id = 13087;

        Ok(Self {
            tokenizer,
            blank_id,
        })
    }

    /// SentencePiece-correct decode: `▁` marks a word boundary, every other
    /// piece concatenates directly onto the previous one. The generic
    /// `Tokenizer::decode` joined ALL pieces with spaces, which shredded
    /// Vietnamese ("Xin chào" → "X in ch à o") since diacritic-bearing text
    /// splits into many sub-word pieces. Also assembles `<0xNN>` byte-fallback
    /// runs and drops control/locale tokens like `<vi-VN>`.
    pub fn decode(&self, ids: &[u32]) -> Result<String, String> {
        let mut out = String::new();
        let mut byte_buf: Vec<u8> = Vec::new();

        for &id in ids {
            if id == self.blank_id {
                continue;
            }
            let Some(tok) = self.tokenizer.id_to_token(id) else {
                continue;
            };

            // Byte-fallback piece: accumulate, flush as UTF-8 on the next
            // non-byte piece so multi-byte characters reassemble correctly.
            if let Some(hex) = tok.strip_prefix("<0x").and_then(|t| t.strip_suffix('>'))
                && let Ok(b) = u8::from_str_radix(hex, 16)
            {
                byte_buf.push(b);
                continue;
            }
            if !byte_buf.is_empty() {
                out.push_str(&String::from_utf8_lossy(&byte_buf));
                byte_buf.clear();
            }

            // Control / locale tokens (<vi-VN>, <pad>, …) are not text.
            if tok.starts_with('<') && tok.ends_with('>') {
                continue;
            }

            if let Some(rest) = tok.strip_prefix('▁') {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(rest);
            } else {
                out.push_str(&tok);
            }
        }

        if !byte_buf.is_empty() {
            out.push_str(&String::from_utf8_lossy(&byte_buf));
        }

        Ok(out.trim().to_string())
    }

    #[allow(dead_code)]
    pub fn blank_id(&self) -> u32 {
        self.blank_id
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cùng hình dạng với bản gốc của Nemotron: khoá lạ `pretokenizer` nằm cuối tệp.
    const UPSTREAM_SHAPE: &str = r#"{
  "version": "1.0",
  "truncation": null,
  "padding": null,
  "added_tokens": [],
  "normalizer": { "type": "Replace", "pattern": { "String": " " }, "content": "▁" },
  "pre_tokenizer": null,
  "post_processor": null,
  "decoder": null,
  "model": {
    "type": "Unigram",
    "unk_id": 0,
    "vocab": [["<unk>", 0.0], ["▁X", -1.0], ["in", -1.5], ["▁ch", -2.0], ["à", -2.5], ["o", -3.0]]
  },
  "pretokenizer": {
    "pretokenizers": [{ "type": "Metaspace", "add_prefix_space": false }]
  }
}"#;

    #[test]
    fn load_accepts_upstream_file_with_unknown_top_level_key() {
        // Thư viện tự nó không đọc được. Khi nâng `tokenizers` mà dòng này hỏng thì bỏ được bộ lọc.
        assert!(Tokenizer::from_bytes(UPSTREAM_SHAPE).is_err());

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("tokenizer.json"), UPSTREAM_SHAPE).unwrap();
        let tk = SttTokenizer::load(dir.path()).expect("load tokenizer");
        assert_eq!(tk.decode(&[1, 2, 3, 4, 5]).unwrap(), "Xin chào");
    }

    #[test]
    fn load_reports_broken_json_instead_of_panicking() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("tokenizer.json"), "{\"version\": ").unwrap();
        let err = SttTokenizer::load(dir.path()).err().expect("must fail");
        assert!(err.starts_with("Failed to load tokenizer"), "{err}");
    }

    /// Round-trips Vietnamese text through the real model tokenizer when the
    /// model directory is present (skipped otherwise, e.g. in CI).
    #[test]
    fn decode_reassembles_vietnamese_pieces() {
        let model_dir = std::path::Path::new("models/nemotron-asr");
        let model_dir = if model_dir.join("tokenizer.json").exists() {
            model_dir.to_path_buf()
        } else {
            let alt = std::path::Path::new("../models/nemotron-asr");
            if !alt.join("tokenizer.json").exists() {
                eprintln!("skipping: nemotron tokenizer not on disk");
                return;
            }
            alt.to_path_buf()
        };

        let tk = SttTokenizer::load(&model_dir).expect("load tokenizer");
        let text = "Xin chào, tôi là trợ lý ảo Liva";
        let enc = {
            // Encode with the underlying HF tokenizer to obtain piece ids.
            let bytes = std::fs::read(model_dir.join("tokenizer.json")).unwrap();
            let raw = parse_tokenizer(&bytes).unwrap();
            raw.encode(text, false).unwrap().get_ids().to_vec()
        };
        let decoded = tk.decode(&enc).expect("decode");
        assert_eq!(decoded, text);
    }
}
