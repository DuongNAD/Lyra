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
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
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

/// Báo cáo kết quả chuyển đổi / xoay khoá mã hoá đồ thị tri thức L3 (`K170-3`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct L3GraphRekeyReport {
    /// Số dòng `l3_nodes` đã được nâng từ plaintext hoặc xoay từ khoá cũ sang khoá hiện tại.
    pub migrated_nodes: usize,
    /// Số dòng `l3_edges` đã được nâng từ plaintext hoặc xoay từ khoá cũ sang khoá hiện tại.
    pub migrated_edges: usize,
    /// Số dòng `l3_nodes` bị khoá (không khoá nào giải mã được); bản gốc được giữ nguyên trên đĩa.
    pub locked_nodes: usize,
    /// Số dòng `l3_edges` bị khoá (quan hệ hoặc nút đầu cuối bị khoá); bản gốc được giữ nguyên trên đĩa.
    pub locked_edges: usize,
    /// Có tạo tệp sao lưu `<db_path>.pre-l3-enc.bak` trước khi nâng cấp dữ liệu plaintext hay không.
    pub backup_created: bool,
}

fn l3_tables_ready_for_rekey(conn: &Connection) -> Result<bool, rusqlite::Error> {
    let mut stmt = conn.prepare("PRAGMA table_info(l3_edges)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    Ok(cols.iter().any(|c| c == "relation_enc"))
}

pub(crate) fn main_db_file_path(conn: &Connection) -> Result<Option<String>, rusqlite::Error> {
    let mut stmt = conn.prepare("PRAGMA database_list")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?))
    })?;
    for row in rows {
        let (name, file) = row?;
        if name == "main" && !file.is_empty() && Path::new(&file).is_file() {
            return Ok(Some(file));
        }
    }
    Ok(None)
}

fn is_empty_props(props: &str) -> bool {
    let trimmed = props.trim();
    trimmed.is_empty() || trimmed == "{}"
}

fn merge_node_metadata(
    existing: &mut (String, String),
    incoming_label: &str,
    incoming_props: &str,
) {
    if is_empty_props(&existing.1) && !is_empty_props(incoming_props) {
        existing.1 = incoming_props.to_string();
    }
    let existing_has_upper = existing.0.chars().any(char::is_uppercase);
    let incoming_has_upper = incoming_label.chars().any(char::is_uppercase);
    if existing.0.trim().is_empty()
        || (!existing_has_upper && incoming_has_upper && !incoming_label.trim().is_empty())
    {
        existing.0 = incoming_label.to_string();
    }
}

fn decode_node_with_keys(
    raw_id: &str,
    raw_label: &str,
    raw_props: &str,
    live: &EncryptionEngine,
    extra_decryptors: &[&EncryptionEngine],
) -> Option<(String, String)> {
    if let L3NodeDecode::Ok { label, properties } =
        decrypt_l3_node(Some(live), raw_id, raw_label, raw_props)
    {
        return Some((label, properties));
    }
    for dec in extra_decryptors {
        if let L3NodeDecode::Ok { label, properties } =
            decrypt_l3_node(Some(dec), raw_id, raw_label, raw_props)
        {
            return Some((label, properties));
        }
    }
    None
}

fn decode_relation_with_keys(
    raw_relation: &str,
    raw_relation_enc: &str,
    live: &EncryptionEngine,
    extra_decryptors: &[&EncryptionEngine],
) -> Option<String> {
    if let L3RelationDecode::Ok(plain) =
        decrypt_l3_relation(Some(live), raw_relation, raw_relation_enc)
    {
        return Some(plain);
    }
    for dec in extra_decryptors {
        if let L3RelationDecode::Ok(plain) =
            decrypt_l3_relation(Some(dec), raw_relation, raw_relation_enc)
        {
            return Some(plain);
        }
    }
    None
}

struct PlannedEdgeRewrite {
    old_rowid: i64,
    new_source: String,
    new_target: String,
    new_relation_key: String,
    new_relation_enc: String,
    weight: f64,
    obsolete: i64,
    owner_domain: String,
    category: String,
    source_vec_id: String,
    created_at: i64,
    valid_to: Option<i64>,
}

/// Chuyển đổi nguyên tử đồ thị tri thức L3 (`l3_nodes`, `l3_edges`) từ plaintext cũ sang
/// mã hoá `k3:`/`r3:`/`v2:` và xoay khoá từ `extra_decryptors` sang `live` (`K170-3`).
///
/// Đặc tính an toàn bắt buộc:
/// 1. **Sao lưu trước khi sửa đĩa:** Nếu là DB trên đĩa có ít nhất 1 dòng L3 plaintext và chưa
///    có tệp `<db_path>.pre-l3-enc.bak`, tự động tạo bản sao SQLite độc lập (`VACUUM INTO`)
///    trước khi mở giao dịch chuyển đổi.
/// 2. **Nguyên tử + tôn trọng `PRAGMA foreign_keys = ON`:** Chạy đúng 3 bước trong cùng giao dịch:
///    (A) Chèn/cập nhật toàn bộ nút đích `k3:` mới (gộp trùng chuẩn NFC/hoa-thường như `"Trâm"`/`"trâm"`);
///    (B) Viết lại cạnh sang `(k3_source, k3_target, r3_relation, v2_relation_enc)` và gộp trùng
///    `PRIMARY KEY(source, target, relation)` giữ cạnh còn hiệu lực (`obsolete = 0`) & trọng số lớn hơn;
///    (C) Xoá các nút ID cũ đã đổi khi không còn cạnh nào tham chiếu (`NOT EXISTS`).
/// 3. **Bảo toàn tuyệt đối dữ liệu `Locked`:** Dòng không mở được bằng `live` hay `extra_decryptors`
///    không bao giờ bị sửa/xoá trên đĩa; cạnh gắn với nút `Locked` cũng giữ nguyên để khôi phục về sau.
/// 4. **Idempotent:** Chạy lại lần 2 dưới cùng khoá `live` trả `migrated_nodes == 0 && migrated_edges == 0`
///    với **0 câu ghi SQLite**.
pub fn rekey_l3_graph_encryption(
    conn: &Connection,
    live: &EncryptionEngine,
    extra_decryptors: &[&EncryptionEngine],
) -> Result<L3GraphRekeyReport, rusqlite::Error> {
    if !l3_tables_ready_for_rekey(conn)? {
        return Ok(L3GraphRekeyReport::default());
    }

    let encryption_error = |ctx: &str, err: String| {
        rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(format!(
            "rekey_l3_graph_encryption ({ctx}): {err}"
        ))))
    };

    let mut report = L3GraphRekeyReport::default();
    let mut has_legacy_plaintext = false;

    // Bản đồ ánh xạ old_id -> new_id cho mọi nút cần đổi ID (plaintext hoặc khoá cũ).
    let mut id_map: HashMap<String, String> = HashMap::new();
    // Các nút đã mã hoá sẵn dưới khoá live (lưu plaintext tạm trong RAM để giữ metadata nếu có nút cũ gộp trùng vào).
    let mut live_nodes_plain: HashMap<String, (String, String)> = HashMap::new();
    // Tập nút bị khoá (không khoá nào giải được) — giữ nguyên trên đĩa.
    let mut locked_node_ids: HashSet<String> = HashSet::new();
    // Các nút đích cần chèn/cập nhật trong Bước A (new_id -> (label_plain, props_plain)).
    let mut nodes_to_upsert: BTreeMap<String, (String, String)> = BTreeMap::new();
    // Các ID cũ cần xoá ở Bước C sau khi viết lại cạnh.
    let mut old_node_ids_to_delete: Vec<String> = Vec::new();

    // 1. Quét toàn bộ l3_nodes (chỉ đọc).
    {
        let mut stmt =
            conn.prepare("SELECT id, label, properties FROM l3_nodes ORDER BY id ASC")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?
                    .unwrap_or_else(|| "{}".to_string()),
            ))
        })?;

        for row in rows {
            let (old_id, raw_label, raw_props) = row?;

            // Nhánh idempotent: đã là k3: + v2: mở được bằng chính khoá live -> bỏ qua 0 ghi.
            if is_encrypted_node_id(&old_id)
                && raw_label.starts_with(V2_CIPHER_PREFIX)
                && raw_props.starts_with(V2_CIPHER_PREFIX)
                && let (Ok(plain_label), Ok(plain_props)) =
                    (live.try_decrypt(&raw_label), live.try_decrypt(&raw_props))
            {
                if let Some(existing) = nodes_to_upsert.get_mut(&old_id) {
                    merge_node_metadata(existing, &plain_label, &plain_props);
                } else {
                    live_nodes_plain.insert(old_id, (plain_label, plain_props));
                }
                continue;
            }

            let Some((plain_label, plain_props)) =
                decode_node_with_keys(&old_id, &raw_label, &raw_props, live, extra_decryptors)
            else {
                report.locked_nodes += 1;
                locked_node_ids.insert(old_id);
                continue;
            };

            if !is_encrypted_node_id(&old_id) {
                has_legacy_plaintext = true;
            }

            let entity_for_id = if plain_label.trim().is_empty() {
                old_id.as_str()
            } else {
                plain_label.as_str()
            };
            let new_id = l3_node_id(live, entity_for_id);
            let final_label = if plain_label.trim().is_empty() {
                entity_for_id.to_string()
            } else {
                plain_label
            };

            if let Some(existing) = nodes_to_upsert.get_mut(&new_id) {
                merge_node_metadata(existing, &final_label, &plain_props);
            } else if let Some((live_label, live_props)) = live_nodes_plain.remove(&new_id) {
                let mut merged = (live_label, live_props);
                merge_node_metadata(&mut merged, &final_label, &plain_props);
                nodes_to_upsert.insert(new_id.clone(), merged);
            } else {
                nodes_to_upsert.insert(new_id.clone(), (final_label, plain_props));
            }

            if old_id != new_id {
                old_node_ids_to_delete.push(old_id.clone());
                id_map.insert(old_id, new_id);
            }
            report.migrated_nodes += 1;
        }
    }

    // 2. Quét toàn bộ l3_edges (chỉ đọc).
    let mut edges_to_rewrite: Vec<PlannedEdgeRewrite> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT rowid, source, target, relation, relation_enc, weight, obsolete,
                    owner_domain, category, source_vec_id, created_at, valid_to
             FROM l3_edges
             ORDER BY rowid ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, f64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, i64>(10)?,
                row.get::<_, Option<i64>>(11)?,
            ))
        })?;

        for row in rows {
            let (
                rowid,
                source,
                target,
                relation,
                relation_enc,
                weight,
                obsolete,
                owner_domain,
                category,
                source_vec_id,
                created_at,
                valid_to,
            ) = row?;

            // Cạnh nối vào nút Locked phải giữ nguyên hoàn toàn trên đĩa để bảo toàn FK và khả năng cứu dữ liệu.
            if locked_node_ids.contains(&source) || locked_node_ids.contains(&target) {
                report.locked_edges += 1;
                continue;
            }

            let new_source = id_map
                .get(&source)
                .cloned()
                .unwrap_or_else(|| source.clone());
            let new_target = id_map
                .get(&target)
                .cloned()
                .unwrap_or_else(|| target.clone());

            let rel_already_live = is_encrypted_relation_key(&relation)
                && relation_enc.starts_with(V2_CIPHER_PREFIX)
                && live.try_decrypt(&relation_enc).is_ok();

            // Nhánh idempotent: cả 2 đầu nút lẫn quan hệ đều đã mã hoá đúng khoá live -> bỏ qua 0 ghi.
            if rel_already_live && new_source == source && new_target == target {
                continue;
            }

            let Some(plain_relation) =
                decode_relation_with_keys(&relation, &relation_enc, live, extra_decryptors)
            else {
                report.locked_edges += 1;
                continue;
            };

            if !is_encrypted_relation_key(&relation) {
                has_legacy_plaintext = true;
            }

            let new_relation_key = l3_relation_key(live, &plain_relation);
            let new_relation_enc = live
                .encrypt(&plain_relation)
                .map_err(|e| encryption_error("relation_enc", e))?;

            edges_to_rewrite.push(PlannedEdgeRewrite {
                old_rowid: rowid,
                new_source,
                new_target,
                new_relation_key,
                new_relation_enc,
                weight,
                obsolete,
                owner_domain,
                category,
                source_vec_id,
                created_at,
                valid_to,
            });
            report.migrated_edges += 1;
        }
    }

    if nodes_to_upsert.is_empty()
        && edges_to_rewrite.is_empty()
        && old_node_ids_to_delete.is_empty()
    {
        if report.locked_nodes > 0 || report.locked_edges > 0 {
            tracing::warn!(
                locked_nodes = report.locked_nodes,
                locked_edges = report.locked_edges,
                "rekey_l3_graph_encryption: giữ nguyên các bản ghi L3 bị khoá (sai khoá hoặc chưa cung cấp LIVA_ENCRYPTION_KEY_OLD)"
            );
        }
        return Ok(report);
    }

    // Mã hoá trước payload nút để nếu lỗi mã hoá xảy ra thì chưa hề tạo backup hay ghi đĩa.
    let mut encrypted_nodes: Vec<(String, String, String)> =
        Vec::with_capacity(nodes_to_upsert.len());
    for (new_id, (plain_label, plain_props)) in &nodes_to_upsert {
        let label_enc = live
            .encrypt(plain_label)
            .map_err(|e| encryption_error("node_label", e))?;
        let props_enc = live
            .encrypt(plain_props)
            .map_err(|e| encryption_error("node_properties", e))?;
        encrypted_nodes.push((new_id.clone(), label_enc, props_enc));
    }

    // 3. Tạo bản sao lưu an toàn `<db_path>.pre-l3-enc.bak` trước khi nâng cấp dữ liệu plaintext trên đĩa.
    if has_legacy_plaintext && let Some(db_file) = main_db_file_path(conn)? {
        let backup_path = format!("{db_file}.pre-l3-enc.bak");
        if !Path::new(&backup_path).exists() {
            if conn.is_autocommit() {
                conn.execute("VACUUM INTO ?1", [&backup_path])?;
            } else {
                std::fs::copy(&db_file, &backup_path).map_err(|e| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(
                        format!("không tạo được bản sao lưu {backup_path}: {e}"),
                    )))
                })?;
            }
            report.backup_created = true;
            tracing::info!(
                backup = %backup_path,
                "rekey_l3_graph_encryption: đã tạo bản sao lưu trước khi mã hoá đồ thị L3"
            );
        }
    }

    // 4. Thực thi nguyên tử 3 bước trong cùng giao dịch (tôn trọng PRAGMA foreign_keys = ON).
    conn.execute_batch("PRAGMA secure_delete = ON;")?;
    let tx = if conn.is_autocommit() {
        Some(Transaction::new_unchecked(
            conn,
            TransactionBehavior::Immediate,
        )?)
    } else {
        None
    };

    // Bước A: Chèn/cập nhật mọi nút đích `k3:`.
    {
        let mut upsert_node = conn.prepare(
            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET
                 label = excluded.label,
                 properties = excluded.properties",
        )?;
        for (new_id, label_enc, props_enc) in &encrypted_nodes {
            upsert_node.execute(params![new_id, label_enc, props_enc])?;
        }
    }

    // Bước B: Viết lại mọi cạnh sang ID/quan hệ mới, gộp trùng an toàn theo PRIMARY KEY(source, target, relation).
    {
        let mut delete_old_edge = conn.prepare("DELETE FROM l3_edges WHERE rowid = ?1")?;
        let mut upsert_edge = conn.prepare(
            "INSERT INTO l3_edges (
                 source, target, relation, relation_enc, weight, obsolete,
                 owner_domain, category, source_vec_id, created_at, valid_to
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(source, target, relation) DO UPDATE SET
                 relation_enc = CASE
                     WHEN l3_edges.relation_enc = '' THEN excluded.relation_enc
                     WHEN excluded.obsolete < l3_edges.obsolete THEN excluded.relation_enc
                     WHEN excluded.obsolete = l3_edges.obsolete AND excluded.created_at >= l3_edges.created_at THEN excluded.relation_enc
                     ELSE l3_edges.relation_enc
                 END,
                 weight = MAX(l3_edges.weight, excluded.weight),
                 obsolete = MIN(l3_edges.obsolete, excluded.obsolete),
                 valid_to = CASE
                     WHEN MIN(l3_edges.obsolete, excluded.obsolete) = 0 THEN NULL
                     WHEN excluded.created_at >= l3_edges.created_at THEN excluded.valid_to
                     ELSE l3_edges.valid_to
                 END,
                 owner_domain = CASE
                     WHEN excluded.obsolete < l3_edges.obsolete THEN excluded.owner_domain
                     WHEN excluded.obsolete = l3_edges.obsolete AND excluded.created_at >= l3_edges.created_at THEN excluded.owner_domain
                     ELSE l3_edges.owner_domain
                 END,
                 category = CASE
                     WHEN excluded.obsolete < l3_edges.obsolete THEN excluded.category
                     WHEN excluded.obsolete = l3_edges.obsolete AND excluded.created_at >= l3_edges.created_at THEN excluded.category
                     ELSE l3_edges.category
                 END,
                 source_vec_id = CASE
                     WHEN excluded.obsolete < l3_edges.obsolete THEN excluded.source_vec_id
                     WHEN excluded.obsolete = l3_edges.obsolete AND excluded.created_at >= l3_edges.created_at THEN excluded.source_vec_id
                     ELSE l3_edges.source_vec_id
                 END,
                 created_at = MAX(l3_edges.created_at, excluded.created_at)",
        )?;

        for edge in &edges_to_rewrite {
            delete_old_edge.execute([edge.old_rowid])?;
            upsert_edge.execute(params![
                edge.new_source,
                edge.new_target,
                edge.new_relation_key,
                edge.new_relation_enc,
                edge.weight,
                edge.obsolete,
                edge.owner_domain,
                edge.category,
                edge.source_vec_id,
                edge.created_at,
                edge.valid_to,
            ])?;
        }
    }

    // Bước C: Xoá các nút ID cũ không còn bất kỳ cạnh nào tham chiếu (an toàn 100% với FK và cạnh Locked).
    {
        let mut delete_old_node = conn.prepare(
            "DELETE FROM l3_nodes
             WHERE id = ?1
               AND NOT EXISTS (SELECT 1 FROM l3_edges WHERE source = ?1 OR target = ?1)",
        )?;
        for old_id in &old_node_ids_to_delete {
            delete_old_node.execute([old_id])?;
        }
    }

    if let Some(t) = tx {
        t.commit()?;
    }

    crate::db::csr_graph::mark_l3_graph_mutated(conn);

    tracing::info!(
        migrated_nodes = report.migrated_nodes,
        migrated_edges = report.migrated_edges,
        locked_nodes = report.locked_nodes,
        locked_edges = report.locked_edges,
        backup_created = report.backup_created,
        "rekey_l3_graph_encryption: hoàn tất nâng cấp/xoay khoá đồ thị tri thức L3"
    );

    Ok(report)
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

    #[test]
    fn k170_3_migrate_plaintext_db_gop_trung_nfc_tao_backup_va_sach_byte_dia() {
        use crate::db::csr_graph::CsrGraph;
        use crate::db::{
            DatabasePool, purge_personal_data_plaintext_remnants, rekey_personal_data_encryption,
        };

        let path = std::env::temp_dir().join(format!(
            "liva_k170_3_plain_mig_{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let backup_path = format!("{}.pre-l3-enc.bak", path.display());
        let live = test_engine("k170-3-live-key-plaintext-mig-32");

        {
            let pool = DatabasePool::new(&path).expect("tao db");
            let conn = pool.writer.get().expect("writer");
            // Chèn dữ liệu L3 plaintext cũ gồm cả nút trùng hoa-thường ("Trâm" & "trâm") và nút mồ côi.
            conn.execute_batch(
                "INSERT INTO l3_nodes (id, label, properties) VALUES
                    ('Trâm', 'Trâm', '{}'),
                    ('trâm', 'trâm', '{\"role\":\"engineer\"}'),
                    ('Zeta Labs', 'Zeta Labs', '{}'),
                    ('Đà Nẵng', 'Đà Nẵng', '{}'),
                    ('OrphanSecretEntity', 'OrphanSecretEntity', '{}');
                 INSERT INTO l3_edges (source, target, relation, weight, obsolete, owner_domain, category, source_vec_id, created_at, valid_to) VALUES
                    ('Trâm', 'Zeta Labs', 'works_at', 0.9, 0, 'memory_owner:local', 'conversation:c2', 'v2', 2000, NULL),
                    ('trâm', 'Zeta Labs', 'works_at', 0.6, 1, 'memory_owner:local', 'conversation:c1', 'v1', 1000, 1500),
                    ('Zeta Labs', 'Đà Nẵng', 'located_in', 0.85, 0, 'memory_owner:local', 'conversation:c2', 'v2', 2000, NULL);",
            )
            .expect("seed legacy plaintext L3");

            // Chạy đúng luồng production: rekey_personal_data_encryption -> purge_personal_data_plaintext_remnants.
            let personal = rekey_personal_data_encryption(&conn, &live, &[])
                .expect("rekey_personal_data_encryption");
            assert!(
                personal.rekeyed >= 8,
                "phải ghi nhận rekey 5 nút + 3 cạnh L3, got {}",
                personal.rekeyed
            );
            assert_eq!(personal.locked, 0);
            purge_personal_data_plaintext_remnants(&conn).expect("purge plaintext remnants");

            // Kiểm tra tệp sao lưu .pre-l3-enc.bak tồn tại và giữ nguyên snapshot plaintext cũ.
            assert!(
                Path::new(&backup_path).is_file(),
                "phải tạo bản sao lưu trước migration tại {backup_path}"
            );
            {
                let bak_conn = Connection::open(&backup_path).expect("mo backup sqlite");
                let bak_cnt: i64 = bak_conn
                    .query_row(
                        "SELECT count(*) FROM l3_nodes WHERE id = 'Trâm'",
                        [],
                        |r| r.get(0),
                    )
                    .expect("doc backup");
                assert_eq!(bak_cnt, 1, "bản sao lưu phải chứa nguyên bản plaintext cũ");
            }

            // Trên DB chính: Trâm + trâm gộp thành 1 nút k3: -> tổng 4 nút, 0 ID plaintext còn lại.
            let node_count: i64 = conn
                .query_row("SELECT count(*) FROM l3_nodes", [], |r| r.get(0))
                .unwrap();
            assert_eq!(node_count, 4, "Trâm + trâm phải gộp trùng còn 4 nút");

            let plain_nodes: i64 = conn
                .query_row(
                    "SELECT count(*) FROM l3_nodes WHERE id NOT LIKE 'k3:%'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(plain_nodes, 0, "không được còn nút plaintext sau migration");

            // Hai cạnh trùng (Trâm/trâm -> Zeta Labs, works_at) gộp thành 1 cạnh active (obsolete=0, weight=0.9).
            let edge_count: i64 = conn
                .query_row("SELECT count(*) FROM l3_edges", [], |r| r.get(0))
                .unwrap();
            assert_eq!(edge_count, 2, "cạnh trùng sau gộp phải còn 2 cạnh");

            let tram_id = l3_node_id(&live, "Trâm");
            let zeta_id = l3_node_id(&live, "Zeta Labs");
            let works_r3 = l3_relation_key(&live, "works_at");
            let (obs, weight, vt, rel_enc): (i64, f64, Option<i64>, String) = conn
                .query_row(
                    "SELECT obsolete, weight, valid_to, relation_enc
                     FROM l3_edges WHERE source = ?1 AND target = ?2 AND relation = ?3",
                    params![&tram_id, &zeta_id, &works_r3],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .expect("cạnh works_at đã mã hoá phải tồn tại");
            assert_eq!(
                obs, 0,
                "gộp trùng phải giữ cạnh đang hiệu lực (obsolete = 0)"
            );
            assert!((weight - 0.9).abs() < 1e-6);
            assert_eq!(vt, None);
            assert!(rel_enc.starts_with("v2:"));

            // CsrGraph đọc bằng khoá live trả đúng plaintext và thuộc tính đã gộp.
            let graph = CsrGraph::from_db_with_crypto(&conn, Some(&live)).expect("from_db");
            let danang_id = l3_node_id(&live, "Đà Nẵng");
            let triples = graph.edges_among(&[tram_id.clone(), zeta_id, danang_id]);
            assert!(
                triples
                    .iter()
                    .any(|(s, r, o)| s == "Trâm" && r == "works_at" && o == "Zeta Labs"),
                "CsrGraph thiếu Trâm works_at Zeta Labs: {triples:?}"
            );
            assert!(
                triples
                    .iter()
                    .any(|(s, r, o)| s == "Zeta Labs" && r == "located_in" && o == "Đà Nẵng"),
                "CsrGraph thiếu Zeta Labs located_in Đà Nẵng: {triples:?}"
            );
            let tram_idx = graph.get_node_index(&tram_id).expect("tram idx");
            assert_eq!(
                graph.get_node_properties(tram_idx),
                Some(r#"{"role":"engineer"}"#),
                "gộp trùng Trâm/trâm phải bảo toàn properties không rỗng"
            );

            // Chạy lại lần 2 (idempotent): 0 nút/cạnh phải ghi lại, không tạo lại backup.
            let second = rekey_l3_graph_encryption(&conn, &live, &[]).expect("second run");
            assert_eq!(
                second,
                L3GraphRekeyReport::default(),
                "chạy lại lần 2 dưới cùng khoá phải là no-op 0 ghi"
            );
        }

        // Quét byte thô trên file SQLite chính sau khi đóng pool: 0 còn bất kỳ chuỗi plaintext nào!
        let db_bytes = std::fs::read(&path).expect("doc raw sqlite bytes");
        for secret in [
            "Trâm",
            "trâm",
            "Zeta Labs",
            "Đà Nẵng",
            "works_at",
            "located_in",
            "OrphanSecretEntity",
            "engineer",
        ] {
            assert!(
                !db_bytes
                    .windows(secret.len())
                    .any(|w| w == secret.as_bytes()),
                "Vẫn còn sót byte plaintext '{secret}' trong tệp SQLite sau migration + VACUUM"
            );
        }

        for p in [
            path.display().to_string(),
            format!("{}-wal", path.display()),
            format!("{}-shm", path.display()),
            backup_path,
        ] {
            let _ = std::fs::remove_file(p);
        }
    }

    #[test]
    fn k170_3_key_rotation_rekey_id_source_target_relation_va_idempotent() {
        use crate::db::DatabasePool;
        use crate::db::csr_graph::CsrGraph;

        let pool = DatabasePool::new_in_memory().expect("in-memory db");
        let conn = pool.writer.get().expect("writer");
        let key_old = test_engine("k170-3-old-key-rotation-32-bytes");
        let key_new = test_engine("k170-3-new-key-rotation-32-bytes");

        let n1_old = encrypt_l3_node(&key_old, "Lan", "Lan", r#"{"team":"ai"}"#).unwrap();
        let n2_old = encrypt_l3_node(&key_old, "Nova Labs", "Nova Labs", "{}").unwrap();
        let e_old = encrypt_l3_edge(&key_old, "Lan", "Nova Labs", "works_at").unwrap();

        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)",
            params![&n1_old.id, &n1_old.label_enc, &n1_old.properties_enc],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3)",
            params![&n2_old.id, &n2_old.label_enc, &n2_old.properties_enc],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, relation_enc, weight, obsolete, owner_domain, category, source_vec_id, created_at, valid_to)
             VALUES (?1, ?2, ?3, ?4, 0.95, 0, 'memory_owner:local', 'conversation:c1', 'turn_1', 42000, NULL)",
            params![&e_old.source_id, &e_old.target_id, &e_old.relation_key, &e_old.relation_enc],
        )
        .unwrap();

        let report =
            rekey_l3_graph_encryption(&conn, &key_new, &[&key_old]).expect("rekey old -> new");
        assert_eq!(report.migrated_nodes, 2);
        assert_eq!(report.migrated_edges, 1);
        assert_eq!(report.locked_nodes, 0);
        assert_eq!(report.locked_edges, 0);

        // Khoá cũ không còn bất kỳ nút/cạnh nào trên đĩa và đọc bằng key_old phải fail-closed (0 nút).
        let old_remaining: i64 = conn
            .query_row(
                "SELECT count(*) FROM l3_nodes WHERE id IN (?1, ?2)",
                params![&n1_old.id, &n2_old.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_remaining, 0, "nút mã khoá cũ phải bị xoá sau xoay khoá");

        let g_old = CsrGraph::from_db_with_crypto(&conn, Some(&key_old)).expect("read old");
        assert_eq!(g_old.node_count(), 0);

        // Khoá mới đọc lại đủ thực thể + quan hệ + thuộc tính.
        let g_new = CsrGraph::from_db_with_crypto(&conn, Some(&key_new)).expect("read new");
        assert_eq!(g_new.node_count(), 2);
        let lan_new = l3_node_id(&key_new, "Lan");
        let nova_new = l3_node_id(&key_new, "Nova Labs");
        let triples = g_new.edges_among(&[lan_new.clone(), nova_new]);
        assert!(
            triples
                .iter()
                .any(|(s, r, o)| s == "Lan" && r == "works_at" && o == "Nova Labs"),
            "thiếu cạnh sau xoay khoá: {triples:?}"
        );
        let lan_idx = g_new.get_node_index(&lan_new).expect("lan idx");
        assert_eq!(g_new.get_node_properties(lan_idx), Some(r#"{"team":"ai"}"#));

        // Chạy lại lần 2 -> idempotent 0 ghi.
        let rerun = rekey_l3_graph_encryption(&conn, &key_new, &[&key_old]).expect("rerun");
        assert_eq!(rerun, L3GraphRekeyReport::default());
    }

    #[test]
    fn k170_3_bao_toan_locked_rows_tren_dia_va_an_fail_closed() {
        use crate::db::DatabasePool;
        use crate::db::csr_graph::CsrGraph;

        let pool = DatabasePool::new_in_memory().expect("in-memory db");
        let conn = pool.writer.get().expect("writer");
        let key_live = test_engine("k170-3-live-key-with-locked-32b!");
        let key_lost = test_engine("k170-3-lost-key-unopenable-32b!!");

        // 1. Nút + cạnh plaintext bình thường (sẽ nâng lên key_live).
        conn.execute_batch(
            "INSERT INTO l3_nodes (id, label, properties) VALUES
                ('Minh', 'Minh', '{}'),
                ('Huế', 'Huế', '{}');
             INSERT INTO l3_edges (source, target, relation, weight, obsolete) VALUES
                ('Minh', 'Huế', 'located_in', 1.0, 0);",
        )
        .unwrap();

        // 2. Nút + cạnh bị khoá bằng key_lost (không truyền vào extra_decryptors).
        let lock_n1 = encrypt_l3_node(&key_lost, "Bí Mật", "Bí Mật", "{}").unwrap();
        let lock_n2 = encrypt_l3_node(&key_lost, "Ẩn Danh", "Ẩn Danh", "{}").unwrap();
        let lock_e = encrypt_l3_edge(&key_lost, "Bí Mật", "Ẩn Danh", "works_at").unwrap();
        conn.execute(
            "INSERT INTO l3_nodes (id, label, properties) VALUES (?1, ?2, ?3), (?4, ?5, ?6)",
            params![
                &lock_n1.id,
                &lock_n1.label_enc,
                &lock_n1.properties_enc,
                &lock_n2.id,
                &lock_n2.label_enc,
                &lock_n2.properties_enc,
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO l3_edges (source, target, relation, relation_enc, weight, obsolete)
             VALUES (?1, ?2, ?3, ?4, 1.0, 0)",
            params![
                &lock_e.source_id,
                &lock_e.target_id,
                &lock_e.relation_key,
                &lock_e.relation_enc,
            ],
        )
        .unwrap();

        let report = rekey_l3_graph_encryption(&conn, &key_live, &[]).expect("rekey without lost");
        assert_eq!(report.migrated_nodes, 2);
        assert_eq!(report.migrated_edges, 1);
        assert_eq!(report.locked_nodes, 2);
        assert_eq!(report.locked_edges, 1);

        // Bản ghi Locked phải còn nguyên vẹn từng byte trên đĩa.
        let (stored_lbl, stored_props): (String, String) = conn
            .query_row(
                "SELECT label, properties FROM l3_nodes WHERE id = ?1",
                [&lock_n1.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("locked node phải còn nguyên trên đĩa");
        assert_eq!(stored_lbl, lock_n1.label_enc);
        assert_eq!(stored_props, lock_n1.properties_enc);

        // CsrGraph dưới key_live chỉ thấy Minh -> Huế, ẩn hoàn toàn 2 nút Locked (fail-closed).
        let g1 = CsrGraph::from_db_with_crypto(&conn, Some(&key_live)).expect("graph live");
        assert_eq!(g1.node_count(), 2);
        assert!(g1.get_node_index(&lock_n1.id).is_none());
        assert!(g1.get_node_index(&lock_n2.id).is_none());

        // Khi người dùng cung cấp lại key_lost qua LIVA_ENCRYPTION_KEY_OLD -> cứu được trọn bộ.
        let recover =
            rekey_l3_graph_encryption(&conn, &key_live, &[&key_lost]).expect("recover with lost");
        assert_eq!(recover.migrated_nodes, 2);
        assert_eq!(recover.migrated_edges, 1);
        assert_eq!(recover.locked_nodes, 0);
        assert_eq!(recover.locked_edges, 0);

        let g2 = CsrGraph::from_db_with_crypto(&conn, Some(&key_live)).expect("graph recovered");
        assert_eq!(g2.node_count(), 4);
        let secret_id = l3_node_id(&key_live, "Bí Mật");
        let anon_id = l3_node_id(&key_live, "Ẩn Danh");
        let triples = g2.edges_among(&[secret_id, anon_id]);
        assert!(
            triples
                .iter()
                .any(|(s, r, o)| s == "Bí Mật" && r == "works_at" && o == "Ẩn Danh"),
            "phải cứu được cạnh Locked khi cung cấp đúng khoá cũ: {triples:?}"
        );
    }
}
