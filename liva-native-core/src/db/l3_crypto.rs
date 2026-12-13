//! Bộ mã hoá / giải mã đồ thị tri thức L3 (`l3_nodes`, `l3_edges`) — K170-1.
//!
//! Thiết kế mật mã:
//! - `l3_nodes.id` và `l3_edges.source`/`target`: blind index có khoá dạng
//!   `"k3:" + keyed_blake3_hex("l3-node-id-v1", [canonical_l3_entity])` (67 ký tự ASCII),
//!   giữ nguyên ràng buộc `PRIMARY KEY`, `FOREIGN KEY` và `UNIQUE` trên SQLite mà không
//!   lộ tên thực thể plaintext trên đĩa.
//! - `l3_nodes.label`, `l3_nodes.properties`: AES-256-GCM `v2:salt:iv:tag:cipher`
//!   ngẫu nhiên hoá theo từng bản ghi.
//! - `l3_edges.relation`: blind index có khoá `"r3:" + keyed_blake3_hex("l3-relation-v1", ...)`
//!   để `UNIQUE(source, target, relation)` và `supersede_l3_edges` giữ `O(log N)`.
//! - `l3_edges.relation_enc` (cột migration v21): AES-256-GCM `v2:...` chứa tên quan hệ gốc
//!   để `CsrGraph` giải mã khi nạp vào RAM.
//! - Đường đọc **fail-closed** và hỗ trợ song song (dual-read) cả bản ghi plaintext cũ lẫn
//!   bản mã hoá mới: bản ghi sai khoá / hỏng / thiếu khoá trả `Locked` và bị bỏ qua (không
//!   bao giờ nạp ciphertext hay mã băm `k3:`/`r3:` vào `CsrGraph`).

use crate::crypto::{DecryptError, EncryptionEngine, FactRead};
use unicode_normalization::UnicodeNormalization;

/// Tiền tố phân biệt khoá nút L3 đã băm bằng keyed BLAKE3 với ID plaintext cũ.
pub const L3_NODE_ID_PREFIX: &str = "k3:";
/// Tiền tố phân biệt nhãn quan hệ L3 đã băm bằng keyed BLAKE3 với relation plaintext cũ.
pub const L3_RELATION_KEY_PREFIX: &str = "r3:";

const L3_NODE_ID_DOMAIN: &str = "l3-node-id-v1";
const L3_RELATION_KEY_DOMAIN: &str = "l3-relation-v1";
const V2_CIPHER_PREFIX: &str = "v2:";
const ENCRYPTED_KEY_TOTAL_LEN: usize = 3 + 64;

/// Chuẩn hoá tên thực thể L3 về dạng chính tắc để tính blind index: cắt khoảng trắng biên,
/// chuẩn NFC (đồng nhất tiếng Việt tổ hợp/dựng sẵn) rồi chữ thường.
pub fn canonical_l3_entity(raw: &str) -> String {
    raw.trim().nfc().collect::<String>().to_lowercase()
}

/// Chuẩn hoá tên quan hệ L3 về dạng chính tắc trước khi tính blind index `r3:`.
pub fn canonical_l3_relation(raw: &str) -> String {
    raw.trim().nfc().collect::<String>().to_lowercase()
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Kiểm tra chặt định dạng ID nút L3 đã mã hoá: `"k3:"` + đúng 64 ký tự hex thường.
pub fn is_encrypted_node_id(id: &str) -> bool {
    id.len() == ENCRYPTED_KEY_TOTAL_LEN
        && id.starts_with(L3_NODE_ID_PREFIX)
        && is_lower_hex_64(&id[L3_NODE_ID_PREFIX.len()..])
}

/// Kiểm tra chặt định dạng khoá quan hệ L3 đã mã hoá: `"r3:"` + đúng 64 ký tự hex thường.
pub fn is_encrypted_relation_key(rel: &str) -> bool {
    rel.len() == ENCRYPTED_KEY_TOTAL_LEN
        && rel.starts_with(L3_RELATION_KEY_PREFIX)
        && is_lower_hex_64(&rel[L3_RELATION_KEY_PREFIX.len()..])
}

/// Sinh khoá định danh tất định có khoá (`k3:<64hex>`) cho một thực thể L3.
pub fn l3_node_id(crypto: &EncryptionEngine, entity: &str) -> String {
    let canonical = canonical_l3_entity(entity);
    let mac = crypto.keyed_blake3_hex(L3_NODE_ID_DOMAIN, &[canonical.as_bytes()]);
    format!("{L3_NODE_ID_PREFIX}{mac}")
}

/// Sinh khoá chỉ mục tất định có khoá (`r3:<64hex>`) cho một quan hệ L3.
pub fn l3_relation_key(crypto: &EncryptionEngine, relation: &str) -> String {
    let canonical = canonical_l3_relation(relation);
    let mac = crypto.keyed_blake3_hex(L3_RELATION_KEY_DOMAIN, &[canonical.as_bytes()]);
    format!("{L3_RELATION_KEY_PREFIX}{mac}")
}

/// Bản ghi nút `l3_nodes` đã mã hoá sẵn sàng ghi xuống SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedL3Node {
    pub id: String,
    pub label_enc: String,
    pub properties_enc: String,
}

/// Bản ghi cạnh `l3_edges` đã mã hoá sẵn sàng ghi xuống SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedL3Edge {
    pub source_id: String,
    pub target_id: String,
    pub relation_key: String,
    pub relation_enc: String,
}

/// Mã hoá một nút `l3_nodes` (`id` -> `k3:...`, `label` & `properties` -> `v2:...`).
pub fn encrypt_l3_node(
    crypto: &EncryptionEngine,
    raw_entity_or_id: &str,
    raw_label: &str,
    raw_properties: &str,
) -> Result<EncryptedL3Node, String> {
    let id = l3_node_id(crypto, raw_entity_or_id);
    let label_enc = crypto.encrypt(raw_label)?;
    let properties_enc = crypto.encrypt(raw_properties)?;
    Ok(EncryptedL3Node {
        id,
        label_enc,
        properties_enc,
    })
}

/// Mã hoá một cạnh `l3_edges` (`source`/`target` -> `k3:...`, `relation` -> `r3:...`,
/// `relation_enc` -> `v2:...`).
pub fn encrypt_l3_edge(
    crypto: &EncryptionEngine,
    raw_source: &str,
    raw_target: &str,
    raw_relation: &str,
) -> Result<EncryptedL3Edge, String> {
    let source_id = l3_node_id(crypto, raw_source);
    let target_id = l3_node_id(crypto, raw_target);
    let relation_key = l3_relation_key(crypto, raw_relation);
    let relation_enc = crypto.encrypt(raw_relation)?;
    Ok(EncryptedL3Edge {
        source_id,
        target_id,
        relation_key,
        relation_enc,
    })
}

/// Kết quả giải mã một nút `l3_nodes` trên đường đọc fail-closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L3NodeDecode {
    Ok { label: String, properties: String },
    Locked { reason: &'static str },
}

/// Kết quả giải mã nhãn quan hệ `l3_edges` trên đường đọc fail-closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L3RelationDecode {
    Ok(String),
    Locked { reason: &'static str },
}

/// Giải mã một trường văn bản L3 fail-closed:
/// - Chuỗi bắt đầu bằng `"v2:"` BẮT BUỘC phải giải mã thành công bằng `try_decrypt`;
///   mọi lỗi (thiếu khoá, sai khoá, hỏng định dạng, không phải UTF-8) đều trả `Err`,
///   tuyệt đối không passthrough chuỗi `"v2:..."` vào RAM/prompt.
/// - Chuỗi không mang tiền tố `"v2:"`: nếu có khoá, đi qua `read_fact` (giải mã v1 fail-closed
///   và passthrough plaintext cũ); nếu không có khoá, giữ nguyên plaintext cũ.
fn decode_l3_field(crypto: Option<&EncryptionEngine>, raw: &str) -> Result<String, &'static str> {
    if raw.starts_with(V2_CIPHER_PREFIX) {
        let Some(engine) = crypto else {
            return Err("no_key");
        };
        return match engine.try_decrypt(raw) {
            Ok(plain) => Ok(plain),
            Err(DecryptError::AuthFailed) => Err("auth_failed"),
            Err(DecryptError::NotUtf8) => Err("not_utf8"),
            Err(DecryptError::BadFormat) | Err(DecryptError::NotEncrypted) => Err("bad_format"),
        };
    }

    match crypto {
        Some(engine) => match engine.read_fact(raw) {
            FactRead::Ok(plain) => Ok(plain),
            FactRead::Locked { reason } => Err(reason),
        },
        None => Ok(raw.to_string()),
    }
}

/// Giải mã nút `l3_nodes` theo chế độ đọc song song (plaintext cũ + bản mã hoá `k3:`/`v2:`).
/// Trả `Locked` (fail-closed) nếu bản ghi mã hoá không thể mở bằng khoá hiện tại.
pub fn decrypt_l3_node(
    crypto: Option<&EncryptionEngine>,
    raw_id: &str,
    raw_label: &str,
    raw_properties: &str,
) -> L3NodeDecode {
    if is_encrypted_node_id(raw_id) && crypto.is_none() {
        return L3NodeDecode::Locked { reason: "no_key" };
    }
    let label = match decode_l3_field(crypto, raw_label) {
        Ok(s) => s,
        Err(reason) => return L3NodeDecode::Locked { reason },
    };
    let properties = match decode_l3_field(crypto, raw_properties) {
        Ok(s) => s,
        Err(reason) => return L3NodeDecode::Locked { reason },
    };
    L3NodeDecode::Ok { label, properties }
}

/// Giải mã quan hệ cạnh `l3_edges` theo chế độ đọc song song:
/// - Ưu tiên giải mã `relation_enc` khi khác rỗng.
/// - Nếu `relation_enc` rỗng nhưng `relation` là blind index `r3:...` → `Locked` (không rò hash).
/// - Nếu `relation_enc` rỗng và `relation` là plaintext cũ → trả về plaintext (hoặc `Locked` nếu là ciphertext hỏng).
pub fn decrypt_l3_relation(
    crypto: Option<&EncryptionEngine>,
    raw_relation: &str,
    raw_relation_enc: &str,
) -> L3RelationDecode {
    if !raw_relation_enc.trim().is_empty() {
        if is_encrypted_relation_key(raw_relation) && crypto.is_none() {
            return L3RelationDecode::Locked { reason: "no_key" };
        }
        return match decode_l3_field(crypto, raw_relation_enc) {
            Ok(plain) => L3RelationDecode::Ok(plain),
            Err(reason) => L3RelationDecode::Locked { reason },
        };
    }

    if is_encrypted_relation_key(raw_relation) {
        return L3RelationDecode::Locked {
            reason: "missing_relation_enc",
        };
    }

    match decode_l3_field(crypto, raw_relation) {
        Ok(plain) => L3RelationDecode::Ok(plain),
        Err(reason) => L3RelationDecode::Locked { reason },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_engine(seed: &str) -> EncryptionEngine {
        EncryptionEngine::new_rescue(seed)
    }

    #[test]
    fn canonical_va_blind_index_nhat_quan_nfc_hoa_thuong() {
        let crypto = test_engine("k170-1-secret-key-alpha-32-bytes");
        // NFC "Trâm" vs chữ thường "trâm" vs NFD ("Tra" + dấu mũ U+0302 + khoảng trắng biên)
        let nfc_upper = "  Tr\u{00E2}m  ";
        let nfc_lower = "tr\u{00E2}m";
        let nfd_mixed = "TRa\u{0302}m";

        assert_eq!(
            canonical_l3_entity(nfc_upper),
            canonical_l3_entity(nfc_lower)
        );
        assert_eq!(
            canonical_l3_entity(nfc_upper),
            canonical_l3_entity(nfd_mixed)
        );

        let id1 = l3_node_id(&crypto, nfc_upper);
        let id2 = l3_node_id(&crypto, nfc_lower);
        let id3 = l3_node_id(&crypto, nfd_mixed);
        assert_eq!(id1, id2);
        assert_eq!(id2, id3);
        assert!(is_encrypted_node_id(&id1));
        assert_eq!(id1.len(), 67);
        assert!(!id1.contains("trâm"));

        // Khác khoá -> blind index phải khác hoàn toàn (chống bảng cầu vồng)
        let other = test_engine("k170-1-secret-key-beta-32-bytes!");
        assert_ne!(id1, l3_node_id(&other, nfc_lower));

        // Tách miền giữa node_id và relation_key dù cùng chuỗi đầu vào
        let rel_key = l3_relation_key(&crypto, "trâm");
        assert!(is_encrypted_relation_key(&rel_key));
        assert!(!is_encrypted_node_id(&rel_key));
        assert_ne!(&id1[3..], &rel_key[3..]);
    }

    #[test]
    fn kiem_tra_dinh_dang_k3_r3_chat_che() {
        let crypto = test_engine("k170-1-format-key");
        assert!(is_encrypted_node_id(&l3_node_id(&crypto, "Zeta Labs")));
        assert!(is_encrypted_relation_key(&l3_relation_key(
            &crypto, "works_at"
        )));

        // Plaintext tình cờ bắt đầu bằng k3:/r3: không được nhận nhầm là hash
        assert!(!is_encrypted_node_id("k3:tram"));
        assert!(!is_encrypted_node_id("k3:ZZZZ"));
        assert!(!is_encrypted_relation_key("r3:works_at"));
    }

    #[test]
    fn roundtrip_encrypt_decrypt_va_fail_closed_khi_sai_hoac_thieu_khoa() {
        let key_ok = test_engine("k170-1-roundtrip-key-good");
        let key_wrong = test_engine("k170-1-roundtrip-key-wrong");

        let enc_node =
            encrypt_l3_node(&key_ok, "Trâm", "Trâm", r#"{"role":"engineer"}"#).expect("enc node");
        assert!(is_encrypted_node_id(&enc_node.id));
        assert!(enc_node.label_enc.starts_with("v2:"));
        assert!(enc_node.properties_enc.starts_with("v2:"));
        assert!(!enc_node.label_enc.contains("Trâm"));
        assert!(!enc_node.properties_enc.contains("engineer"));

        // Đúng khoá -> giải mã khớp nguyên văn
        assert_eq!(
            decrypt_l3_node(
                Some(&key_ok),
                &enc_node.id,
                &enc_node.label_enc,
                &enc_node.properties_enc
            ),
            L3NodeDecode::Ok {
                label: "Trâm".to_string(),
                properties: r#"{"role":"engineer"}"#.to_string(),
            }
        );

        // Sai khoá -> Locked (auth_failed)
        assert_eq!(
            decrypt_l3_node(
                Some(&key_wrong),
                &enc_node.id,
                &enc_node.label_enc,
                &enc_node.properties_enc
            ),
            L3NodeDecode::Locked {
                reason: "auth_failed"
            }
        );

        // Thiếu khoá (None) -> Locked (no_key)
        assert_eq!(
            decrypt_l3_node(
                None,
                &enc_node.id,
                &enc_node.label_enc,
                &enc_node.properties_enc
            ),
            L3NodeDecode::Locked { reason: "no_key" }
        );

        // Ciphertext v2 bị hỏng định dạng -> Locked (bad_format), không passthrough
        assert_eq!(
            decrypt_l3_node(Some(&key_ok), &enc_node.id, "v2:corrupted", "{}"),
            L3NodeDecode::Locked {
                reason: "bad_format"
            }
        );

        // Cạnh mã hoá roundtrip + fail-closed
        let enc_edge = encrypt_l3_edge(&key_ok, "Trâm", "Zeta Labs", "works_at").expect("enc edge");
        assert!(is_encrypted_relation_key(&enc_edge.relation_key));
        assert!(enc_edge.relation_enc.starts_with("v2:"));
        assert!(!enc_edge.relation_enc.contains("works_at"));

        assert_eq!(
            decrypt_l3_relation(
                Some(&key_ok),
                &enc_edge.relation_key,
                &enc_edge.relation_enc
            ),
            L3RelationDecode::Ok("works_at".to_string())
        );
        assert_eq!(
            decrypt_l3_relation(
                Some(&key_wrong),
                &enc_edge.relation_key,
                &enc_edge.relation_enc
            ),
            L3RelationDecode::Locked {
                reason: "auth_failed"
            }
        );
        assert_eq!(
            decrypt_l3_relation(None, &enc_edge.relation_key, &enc_edge.relation_enc),
            L3RelationDecode::Locked { reason: "no_key" }
        );
        assert_eq!(
            decrypt_l3_relation(Some(&key_ok), &enc_edge.relation_key, ""),
            L3RelationDecode::Locked {
                reason: "missing_relation_enc"
            }
        );
    }

    #[test]
    fn dual_read_giu_nguyen_ban_ghi_plaintext_cu() {
        let key = test_engine("k170-1-legacy-key");
        assert_eq!(
            decrypt_l3_node(Some(&key), "tram", "Trâm", "{}"),
            L3NodeDecode::Ok {
                label: "Trâm".to_string(),
                properties: "{}".to_string(),
            }
        );
        assert_eq!(
            decrypt_l3_node(None, "tram", "Trâm", "{}"),
            L3NodeDecode::Ok {
                label: "Trâm".to_string(),
                properties: "{}".to_string(),
            }
        );
        assert_eq!(
            decrypt_l3_relation(Some(&key), "works_at", ""),
            L3RelationDecode::Ok("works_at".to_string())
        );
        assert_eq!(
            decrypt_l3_relation(None, "works_at", ""),
            L3RelationDecode::Ok("works_at".to_string())
        );
    }
}
