//! Tải model lần đầu — **trong ứng dụng**, không cần Node, Rust hay Git.
//!
//! # Vì sao module này tồn tại
//!
//! Weight bị gitignore và nặng 2,28 GB ở mức tối thiểu (3,65 GB nếu lấy cả phần
//! tuỳ chọn), nên không thể nhét vào bộ cài. Trước module này, cách duy nhất để có model là `npm run setup:models`
//! — một script Node chạy từ cây mã nguồn. Người cài bản `.exe` không có cây mã
//! nguồn, không có `scripts/`, và gần như chắc chắn không có Node. Với họ,
//! "thiếu model" không phải trạng thái sửa được: LIVA khởi động, nhận lệnh, rồi
//! im lặng không nghe không nói không nhớ.
//!
//! Danh sách model KHÔNG được chép lại ở đây. Nó nằm ở `data/models-manifest.json`
//! và được `scripts/models.mjs` đọc cùng — hai bản danh sách song song thì sớm
//! muộn cũng lệch, và bên lệch là bên người dùng chạy.
//!
//! # Ranh giới
//!
//! - **Không chặn runtime.** Tải bằng `reqwest` bất đồng bộ và `tokio::fs`;
//!   không có `std::fs::write` nào trên đường tải, không `block_on`.
//! - **Nối lại được.** Ghi vào `<đích>.dangtai` rồi mới `rename`, và gửi
//!   `Range:` khi chạy lại. Đối tượng dùng nó tải vài GB qua mạng gia đình; rớt
//!   ở phút thứ 20 mà phải tải lại từ đầu thì tính năng này coi như không có.
//! - **Không tự ý tải.** Gọi từ lệnh `setup:fetch`, do người dùng bấm.
//! - **Không tin kích thước.** Mỗi file bị băm SHA-256 theo dòng và chỉ được
//!   `rename` vào đường dẫn thật khi hash khớp manifest. Kích thước không phải
//!   bằng chứng: 28/07/2026 có bốn file trên máy dev đúng từng byte mà nội dung
//!   khác nguồn — ba trong số đó khớp tới từng byte một.

pub mod tim_san;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Tên file manifest, tính từ gốc tài nguyên. Đóng gói kèm bộ cài.
pub const MANIFEST_REL: &str = "data/models-manifest.json";

/// Đuôi file tạm khi đang tải. Trùng với `scripts/models.mjs` để hai bên nối
/// tiếp được phần tải dở của nhau.
const DUOI_TAM: &str = ".dangtai";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Group {
    pub name: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub broken: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFile {
    pub group: String,
    pub profile: String,
    #[serde(default)]
    pub llm: bool,
    pub dest: String,
    #[serde(default)]
    pub url: Option<String>,
    pub bytes: u64,
    #[serde(default)]
    pub exact_size: bool,
    #[serde(default)]
    pub manual: Option<String>,
    /// SHA-256 hex của nội dung. **Bắt buộc** khi có `url` — xem [`parse_manifest`].
    #[serde(default)]
    pub sha256: Option<String>,
    /// Mã giấy phép (SPDX hoặc `LicenseRef-…`) để màn cài cho người dùng xem trước khi tải.
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default, rename = "license_url")]
    pub license_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Manifest {
    pub groups: std::collections::HashMap<String, Group>,
    pub files: Vec<ModelFile>,
}

/// Ba trạng thái, cố ý KHÔNG gộp "lệch kích thước" vào "hỏng" — cùng lý lẽ với
/// `soKichThuoc` trong `scripts/models.mjs`: `bytes` phần lớn là số đo tham
/// chiếu, nên báo đỏ khi nguồn ra bản mới hợp lệ là báo oan, và một cảnh báo hay
/// báo oan thì vài lần là người ta bỏ qua luôn cả cái đúng.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileState {
    /// Có, đúng kích thước tham chiếu.
    Ok,
    /// Không có file.
    Missing,
    /// Có nhưng sai kích thước, và nguồn đã được đối chiếu ⇒ hỏng thật.
    Corrupt,
    /// Có nhưng lệch kích thước tham chiếu — cảnh báo, không phải lỗi.
    Drifted,
}

impl FileState {
    /// Có cần tải (lại) không. `Drifted` chỉ tải lại khi người dùng ép.
    pub fn needs_download(self, force: bool) -> bool {
        match self {
            FileState::Missing | FileState::Corrupt => true,
            FileState::Drifted => force,
            FileState::Ok => false,
        }
    }
}

/// Trạng thái một file, tính từ kích thước thực tế trên đĩa.
///
/// Thuần (nhận `actual`) để test được toàn bộ bảng quyết định mà không phải tạo
/// file thật cho từng nhánh.
pub fn file_state(actual: Option<u64>, f: &ModelFile) -> FileState {
    match actual {
        None => FileState::Missing,
        Some(n) if n == f.bytes => FileState::Ok,
        Some(_) if f.exact_size => FileState::Corrupt,
        Some(_) => FileState::Drifted,
    }
}

/// Kiểm tra `ModelFile.dest` là đường dẫn tương đối an toàn nằm gọn trong thư mục đích (LD11-03).
///
/// Chặn rỗng, ký tự điều khiển/`\0`, `\`, `:` (ổ đĩa Windows / ADS), đường dẫn tuyệt đối,
/// `..`, `.` và phân đoạn rỗng (`//`).
pub fn validate_manifest_dest(dest: &str) -> Result<(), String> {
    if dest.is_empty() || dest.trim() != dest {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} rỗng hoặc có khoảng trắng đầu/cuối"
        ));
    }
    if dest
        .chars()
        .any(|c| c == '\0' || (c as u32) < 0x20 || c == '\x7f')
    {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} chứa ký tự điều khiển không hợp lệ"
        ));
    }
    if dest.contains('\\') || dest.contains(':') || dest.starts_with('/') {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} không phải đường dẫn tương đối hợp lệ"
        ));
    }
    let path = Path::new(dest);
    if path.is_absolute() {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} không được là đường dẫn tuyệt đối"
        ));
    }
    if dest
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} chứa phân đoạn rỗng, '.' hoặc '..'"
        ));
    }
    let mut normal_count = 0usize;
    for comp in path.components() {
        match comp {
            std::path::Component::Normal(_) => normal_count += 1,
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_)
            | std::path::Component::CurDir => {
                return Err(format!(
                    "danh sách model hỏng: dest {dest:?} chứa thành phần đường dẫn bị cấm"
                ));
            }
        }
    }
    if normal_count == 0 {
        return Err(format!(
            "danh sách model hỏng: dest {dest:?} không có tên tệp"
        ));
    }
    Ok(())
}

/// Đường dẫn thật của một file model.
///
/// Hai gốc khác nhau là có chủ đích: GGUF thường nằm ở ổ khác (vài GB, người
/// dùng hay để riêng), còn ONNX đi kèm ứng dụng.
///
/// Defense-in-depth (LD11-03): nếu `f.dest` không đạt [`validate_manifest_dest`] (ví dụ
/// dựng trực tiếp `ModelFile` mà không qua `parse_manifest`), không bao giờ cho thoát ra
/// ngoài `llm_dir` / `resource_root`.
pub fn target_path(f: &ModelFile, llm_dir: &Path, resource_root: &Path) -> PathBuf {
    let base = if f.llm { llm_dir } else { resource_root };
    if validate_manifest_dest(&f.dest).is_err() {
        return base.join("__invalid_manifest_dest__");
    }
    base.join(&f.dest)
}

/// Gói mặc định thay giọng Trúc Ly (0,57 GB) bằng Piper (63 MB), cho máy ít chỗ.
/// Piper tiếng Việt được tinh chỉnh từ giọng Lessac (dữ liệu chỉ cho dùng phi thương
/// mại) nên chỉ tải khi người dùng chọn đúng gói này, không nằm trong gói mặc định.
/// Màn cài hiện tên là "Gói gọn".
pub const PROFILE_GON: &str = "gọn";
const NHOM_GIONG_TRUC_LY: &str = "tts-premium";
const NHOM_GIONG_PIPER_VI: &str = "tts-vi";

/// Lọc theo profile: [`PROFILE_GON`] là `minimal` đổi giọng Trúc Ly lấy Piper, `minimal` là bộ tối thiểu để LIVA dùng được, `full` gồm đúng
/// các mục thuộc `minimal` và `full` (loại `"none"` và `"optional"` — model thay thế
/// hoặc phi thương mại/chưa rõ giấy phép chỉ tải khi người dùng chọn rõ).
pub fn for_profile<'a>(m: &'a Manifest, profile: &str) -> Vec<&'a ModelFile> {
    m.files
        .iter()
        .filter(|f| {
            if profile == "full" {
                f.profile == "minimal" || f.profile == "full"
            } else if profile == PROFILE_GON {
                f.group == NHOM_GIONG_PIPER_VI
                    || (f.profile == "minimal" && f.group != NHOM_GIONG_TRUC_LY)
            } else {
                f.profile == "minimal"
            }
        })
        .collect()
}

/// Một file trong báo cáo trạng thái.
#[derive(Debug, Clone, Serialize)]
pub struct FileReport {
    pub group: String,
    pub dest: String,
    pub state: FileState,
    pub bytes: u64,
    /// `false` khi không có nguồn tải công khai (tự train / tự export).
    pub downloadable: bool,
    pub manual: Option<String>,
}

/// Báo cáo cho UI: nhóm nào sẵn sàng, thiếu bao nhiêu byte, có chặn dùng không.
#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub profile: String,
    pub llm_dir: String,
    pub resource_root: String,
    pub groups: Vec<GroupReport>,
    pub missing: Vec<FileReport>,
    pub missing_bytes: u64,
    /// `true` khi còn thiếu file thuộc nhóm BẮT BUỘC ⇒ LIVA chưa dùng được.
    pub blocking: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct GroupReport {
    pub key: String,
    pub name: String,
    pub required: bool,
    pub ready: bool,
    pub broken: String,
    pub note: String,
    /// Tệp còn thiếu khiến nhóm chưa `ready` MÀ không nằm trong profile đang chọn
    /// (hiện chỉ nhóm `wake`, xem [`WAKE_BAT_BUOC`]). Rỗng với mọi nhóm khác. Trường
    /// thêm mới (N95): UI cũ bỏ qua.
    #[serde(default)]
    pub missing_files: Vec<String>,
}

/// Ba tệp để nhóm gọi tên (wake) thật sự chạy được: hai model nền của openWakeWord
/// và classifier mặc định. Chỉ có melspec thì không nghe được gì, nên nhóm không
/// được báo "sẵn sàng" (N95). Hai tệp sau thuộc profile `optional`, nên không nằm
/// trong `for_profile` và phải soi riêng trên đĩa.
pub const WAKE_BAT_BUOC: [&str; 3] = [
    "models/wakeword_melspec.onnx",
    "models/wakeword_embedding.onnx",
    "models/wake_liva_en_v3.onnx",
];

/// Đọc manifest đã đóng gói kèm ứng dụng.
pub fn load_manifest() -> Result<Manifest, String> {
    let path = crate::resolve_resource_path(MANIFEST_REL);
    let raw = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "không đọc được danh sách model tại {}: {e}. File này phải được đóng gói \
             kèm ứng dụng (bundle.resources trong tauri.conf.json)",
            path.display()
        )
    })?;
    parse_manifest(&raw)
}

/// Đúng 64 chữ số hex, không hoa không thường lẫn lộn cũng được.
pub fn la_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// SHA-256 của một khối byte, dạng hex.
///
/// Chỉ dùng trong test: đường tải thật băm theo dòng (`Sha256` cập nhật từng
/// chunk) để không phải nạp 1 GB vào RAM, nên nó không gọi hàm này.
#[cfg(test)]
fn hex_sha256(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

/// So hash mong đợi với nội dung thật.
///
/// Chỉ dùng trong test — nhưng nó và đường tải thật **dùng chung** [`loi_hash`],
/// nên phép so trong test không thể trôi khỏi thông báo mà người dùng nhận.
#[cfg(test)]
fn kiem_hash(mong_doi: &str, data: &[u8]) -> Result<(), String> {
    let thuc = hex_sha256(data);
    if thuc.eq_ignore_ascii_case(mong_doi) {
        return Ok(());
    }
    Err(loi_hash(mong_doi, &thuc))
}

/// Thông báo phải nói cả hai phía: người nhận cần phân biệt "tải dở/hỏng mạng"
/// với "file mình vừa nhận KHÔNG phải file dự án công bố".
fn loi_hash(mong_doi: &str, thuc: &str) -> String {
    format!(
        "SHA-256 KHÔNG khớp — file nhận được không phải file LIVA công bố. \
         Mong đợi {mong_doi}, nhận {thuc}. File đã bị xoá; nếu chạy lại vẫn lệch, \
         đừng dùng nó."
    )
}

/// Tách khỏi I/O để test được bằng chuỗi.
///
/// **Fail closed**: entry có `url` mà thiếu `sha256`, hoặc `sha256` không phải 64
/// chữ số hex, thì cả manifest bị từ chối. Chấp nhận một entry không hash nghĩa là
/// mở đúng một khe cho thứ ta đang chặn — và khe đó sẽ nằm ở file mà người thêm
/// nó vội nhất.
pub fn parse_manifest(raw: &str) -> Result<Manifest, String> {
    let m: Manifest =
        serde_json::from_str(raw).map_err(|e| format!("danh sách model hỏng: {e}"))?;
    for f in &m.files {
        validate_manifest_dest(&f.dest)?;
        if !m.groups.contains_key(&f.group) {
            return Err(format!(
                "danh sách model hỏng: {} thuộc nhóm \"{}\" chưa khai báo",
                f.dest, f.group
            ));
        }
        if f.url.is_some() {
            match f.sha256.as_deref() {
                None => {
                    return Err(format!(
                        "danh sách model hỏng: {} có url nhưng THIẾU sha256 — \
                         không tải khi chưa có gì để đối chiếu",
                        f.dest
                    ));
                }
                Some(h) if !la_hex_sha256(h) => {
                    return Err(format!(
                        "danh sách model hỏng: {} có sha256 sai định dạng \
                         (cần đúng 64 chữ số hex, nhận {} ký tự)",
                        f.dest,
                        h.len()
                    ));
                }
                Some(_) => {}
            }
        }
    }
    Ok(m)
}

/// Kích thước file trên đĩa, `None` khi không có.
fn kich_thuoc(p: &Path) -> Option<u64> {
    std::fs::metadata(p).ok().map(|m| m.len())
}

/// Tệp trong [`WAKE_BAT_BUOC`] chưa có trên đĩa (hoặc không khai báo trong manifest).
fn wake_thieu_tep(m: &Manifest, llm_dir: &Path, resource_root: &Path) -> Vec<String> {
    WAKE_BAT_BUOC
        .iter()
        .filter(|dest| match m.files.iter().find(|f| f.dest == **dest) {
            Some(f) => {
                let st = file_state(kich_thuoc(&target_path(f, llm_dir, resource_root)), f);
                !(st == FileState::Ok || st == FileState::Drifted)
            }
            None => true,
        })
        .map(|d| d.to_string())
        .collect()
}

/// Soi đĩa và dựng báo cáo. Đây là thứ `setup:status` trả về.
pub fn status(m: &Manifest, profile: &str, llm_dir: &Path, resource_root: &Path) -> Status {
    let ds = for_profile(m, profile);

    let mut missing = Vec::new();
    let mut missing_bytes = 0u64;
    let mut blocking = false;

    let mut theo_nhom: std::collections::HashMap<&str, bool> = std::collections::HashMap::new();
    for f in &ds {
        let path = target_path(f, llm_dir, resource_root);
        let st = file_state(kich_thuoc(&path), f);
        let ready = st == FileState::Ok || st == FileState::Drifted;
        let e = theo_nhom.entry(f.group.as_str()).or_insert(true);
        *e = *e && ready;
        if !ready {
            missing_bytes += f.bytes;
            missing.push(FileReport {
                group: f.group.clone(),
                dest: f.dest.clone(),
                state: st,
                bytes: f.bytes,
                downloadable: f.url.is_some(),
                manual: f.manual.clone(),
            });
            if m.groups.get(&f.group).map(|g| g.required).unwrap_or(false) {
                blocking = true;
            }
        }
    }

    let mut groups: Vec<GroupReport> = theo_nhom
        .into_iter()
        .map(|(k, ready)| {
            let g = m.groups.get(k);
            let thieu_them = if k == "wake" {
                wake_thieu_tep(m, llm_dir, resource_root)
            } else {
                Vec::new()
            };
            let ready = ready && thieu_them.is_empty();
            GroupReport {
                missing_files: thieu_them,
                key: k.to_string(),
                name: g.map(|g| g.name.clone()).unwrap_or_else(|| k.to_string()),
                required: g.map(|g| g.required).unwrap_or(false),
                ready,
                broken: g.map(|g| g.broken.clone()).unwrap_or_default(),
                note: g.map(|g| g.note.clone()).unwrap_or_default(),
            }
        })
        .collect();
    // Thứ tự ổn định: bắt buộc-chưa-xong lên đầu, rồi theo tên. UI đọc thẳng
    // mảng này nên nó không được đổi thứ tự giữa hai lần gọi.
    groups.sort_by(|a, b| {
        (!a.required, a.ready, a.key.clone()).cmp(&(!b.required, b.ready, b.key.clone()))
    });

    Status {
        profile: profile.to_string(),
        llm_dir: llm_dir.display().to_string(),
        resource_root: resource_root.display().to_string(),
        groups,
        missing,
        missing_bytes,
        blocking,
    }
}

/// Tiến độ một lần tải, đủ để UI vẽ mà không phải tự suy ra gì.
#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    /// File thứ mấy trên tổng số (1-based).
    pub index: usize,
    pub total_files: usize,
    pub dest: String,
    pub downloaded: u64,
    /// `0` khi máy chủ không cho biết tổng.
    pub total: u64,
    /// Byte đã tải của TOÀN bộ lượt, để vẽ thanh tổng.
    pub overall_downloaded: u64,
    pub overall_total: u64,
    /// Byte thực sự tải qua mạng trong phiên hiện tại (không tính phần có sẵn từ `.dangtai`).
    pub session_downloaded: u64,
}

/// Kết quả một lượt tải.
#[derive(Debug, Clone, Serialize)]
pub struct FetchSummary {
    pub downloaded: usize,
    pub skipped_manual: Vec<String>,
    pub failed: Vec<String>,
}

/// Đang tải mà chừng này không nhận thêm byte nào thì coi như mất mạng.
const CHO_BYTE_TIEP: std::time::Duration = std::time::Duration::from_secs(30);

/// Không đặt timeout tổng: một file 1 GB trên mạng chậm là bình thường, và timeout tổng sẽ giết đúng những
/// lượt tải cần nhất. Chỉ chặn khâu kết nối và quãng không nhận được byte nào: rút mạng giữa chừng thì
/// kết nối không tự báo lỗi, màn tải đứng yên mãi.
fn may_tai(cho_byte_tiep: std::time::Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .read_timeout(cho_byte_tiep)
        .build()
        .unwrap_or_default()
}

/// Tải một file, có RESUME và RETRY.
///
/// Không dùng `bytes()` gộp cả file vào RAM: file lớn nhất ở đây 1,03 GB (bật
/// Parakeet thì 2,4 GB) — nạp trọn vào bộ nhớ là chết đúng ở file quan trọng nhất.
async fn tai_mot_file(
    client: &reqwest::Client,
    url: &str,
    dich: &Path,
    sha256: &str,
    so_lan: u32,
    mut bao_tien_do: impl FnMut(u64, u64, u64),
) -> Result<u64, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;

    // `<tên đầy đủ>.dangtai`, không phải `with_extension` — với `foo.onnx.data`
    // thì `with_extension` thay phần sau dấu chấm CUỐI và cho `foo.onnx.dangtai`,
    // đè lên file tạm của `foo.onnx`. Trùng tên tạm giữa hai file thật là cách
    // êm nhất để trộn nội dung hai model vào nhau.
    let tam = match dich.file_name() {
        Some(n) => dich.with_file_name(format!("{}{DUOI_TAM}", n.to_string_lossy())),
        None => return Err(format!("đường dẫn đích không hợp lệ: {}", dich.display())),
    };
    if let Some(cha) = dich.parent() {
        tokio::fs::create_dir_all(cha)
            .await
            .map_err(|e| format!("không tạo được thư mục {}: {e}", cha.display()))?;
    }

    let mut loi_cuoi = String::new();
    for lan in 1..=so_lan {
        let da_co = tokio::fs::metadata(&tam)
            .await
            .map(|m| m.len())
            .unwrap_or(0);

        let mut req = client.get(url);
        if da_co > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={da_co}-"));
        }

        // `Some(_)` = hash lệch ⇒ phải XOÁ file tạm trước khi thử lại. Giữ lại một
        // file tạm đã sai nội dung rồi `Range:` ghi tiếp lên nó là cách chắc chắn
        // nhất để mọi lần thử sau đều lệch vì đúng cái lý do cũ.
        let mut hash_lech: Option<String> = None;

        let ket_qua: Result<u64, String> = async {
            let res = req.send().await.map_err(|e| e.to_string())?;

            // 416 = "không còn byte nào sau vị trí đó" ⇒ phần tạm đã đủ. Vẫn phải
            // băm rồi mới nhận: "đủ số byte" chưa bao giờ là bằng chứng về nội dung.
            if res.status().as_u16() == 416 && da_co > 0 {
                let mut h = Sha256::new();
                doc_vao_hash(&tam, &mut h).await?;
                let thuc = hex::encode(h.finalize());
                if !thuc.eq_ignore_ascii_case(sha256) {
                    hash_lech = Some(loi_hash(sha256, &thuc));
                    return Err(hash_lech.clone().unwrap_or_default());
                }
                tokio::fs::rename(&tam, dich)
                    .await
                    .map_err(|e| e.to_string())?;
                return Ok(da_co);
            }
            if !res.status().is_success() {
                return Err(format!("HTTP {}", res.status()));
            }

            // 206 = máy chủ chấp nhận Range ⇒ ghi tiếp. 200 = không ⇒ làm lại từ đầu.
            let tiep_tuc = res.status().as_u16() == 206 && da_co > 0;
            let tong = res
                .content_length()
                .map(|con_lai| {
                    if tiep_tuc {
                        da_co.saturating_add(con_lai)
                    } else {
                        con_lai
                    }
                })
                .unwrap_or(0);

            // Băm TOÀN BỘ file, kể cả phần đã tải từ lần trước — nếu không, một
            // lượt tải nối tiếp sẽ chỉ băm phần đuôi và cổng hash mất tác dụng
            // đúng vào lúc nó cần nhất.
            let mut h = Sha256::new();
            if tiep_tuc {
                doc_vao_hash(&tam, &mut h).await?;
            }

            let mut f = tokio::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(tiep_tuc)
                .truncate(!tiep_tuc)
                .open(&tam)
                .await
                .map_err(|e| format!("không mở được {}: {e}", tam.display()))?;

            let mut da_ghi = if tiep_tuc { da_co } else { 0 };
            let mut res = res;
            while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
                h.update(&chunk);
                f.write_all(&chunk).await.map_err(|e| e.to_string())?;
                let chunk_bytes = chunk.len() as u64;
                da_ghi += chunk_bytes;
                bao_tien_do(da_ghi, tong, chunk_bytes);
            }
            f.flush().await.map_err(|e| e.to_string())?;
            drop(f);

            // Băm TRƯỚC khi đổi tên: file ở đường dẫn thật là file các bộ nạp
            // C++/ONNX sẽ mở, nên không có gì chưa kiểm được phép tới đó.
            let thuc = hex::encode(h.finalize());
            if !thuc.eq_ignore_ascii_case(sha256) {
                hash_lech = Some(loi_hash(sha256, &thuc));
                return Err(hash_lech.clone().unwrap_or_default());
            }

            tokio::fs::rename(&tam, dich)
                .await
                .map_err(|e| format!("không đổi tên được sang {}: {e}", dich.display()))?;
            Ok(da_ghi)
        }
        .await;

        match ket_qua {
            Ok(n) => return Ok(n),
            Err(e) => {
                loi_cuoi = e;
                if hash_lech.is_some() {
                    let _ = tokio::fs::remove_file(&tam).await;
                }
                // Lỗi mạng thì GIỮ `.dangtai` để lần sau nối tiếp.
                if lan < so_lan {
                    tokio::time::sleep(std::time::Duration::from_secs(2 * lan as u64)).await;
                }
            }
        }
    }
    Err(loi_cuoi)
}

/// Nạp nội dung `p` vào hasher theo khối 1 MiB.
///
/// Không `read_to_end`: phần đã tải dở có thể là 1 GB, và nạp trọn vào RAM ở đây
/// sẽ giết đúng lượt tải mà tính năng nối-tiếp sinh ra để cứu.
async fn doc_vao_hash(p: &Path, h: &mut sha2::Sha256) -> Result<(), String> {
    use sha2::Digest;
    use tokio::io::AsyncReadExt;

    let mut f = tokio::fs::File::open(p)
        .await
        .map_err(|e| format!("không đọc lại được {}: {e}", p.display()))?;
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(())
}

/// Đối chiếu một mục từ manifest trên đĩa với neo tin cậy bất biến trong binary
/// (`crate::artifact_trust::EMBEDDED_MANIFEST`, K41 / BL-38 / R6-8).
///
/// Chọn lối **từ chối cả URL lẫn SHA-256 lệch** (fail-closed) thay vì âm thầm lấy URL nhúng:
/// nếu manifest trên đĩa đã bị sửa sang host lạ, phải chặn ngay trước khi mở kết nối mạng
/// để không rò request ra ngoài và báo rõ bất thường cho người dùng.
#[cfg(test)]
fn doi_chieu_manifest_nhung(
    f: &ModelFile,
) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String> {
    doi_chieu_voi_neo(f, crate::artifact_trust::embedded_download_spec)
}

fn doi_chieu_voi_neo(
    f: &ModelFile,
    tra_neo: impl FnOnce(&str) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String>,
) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String> {
    let embedded = tra_neo(&f.dest)?;

    let disk_sha = f.sha256.as_deref().unwrap_or_default();
    if !disk_sha.eq_ignore_ascii_case(&embedded.sha256) {
        return Err(format!(
            "từ chối tải '{}': SHA-256 trong manifest trên đĩa ({}) không khớp manifest nhúng ({})",
            f.dest, disk_sha, embedded.sha256
        ));
    }

    let disk_url = f.url.as_deref().map(str::trim).unwrap_or_default();
    if disk_url != embedded.url {
        return Err(format!(
            "từ chối tải '{}': URL trong manifest trên đĩa ({}) không khớp manifest nhúng ({})",
            f.dest, disk_url, embedded.url
        ));
    }

    Ok(embedded)
}

/// Tệp của `profile` còn thiếu và có SHA-256, tức có thể nhận từ nơi khác trên máy.
pub fn con_thieu<'a>(
    m: &'a Manifest,
    profile: &str,
    llm_dir: &Path,
    resource_root: &Path,
) -> Vec<&'a ModelFile> {
    for_profile(m, profile)
        .into_iter()
        .filter(|f| {
            let co = kich_thuoc(&target_path(f, llm_dir, resource_root));
            f.sha256.is_some() && file_state(co, f).needs_download(false)
        })
        .collect()
}

/// Kết quả một lượt chép từ nơi khác trên máy.
#[derive(Debug, Clone, Default, Serialize)]
pub struct CopySummary {
    pub copied: Vec<String>,
    pub failed: Vec<String>,
    pub cancelled: bool,
}

/// Chép các tệp `tim_san` tìm được vào chỗ của Lyra. Mã SHA-256 lấy từ manifest nhúng
/// (K41), không lấy từ manifest trên đĩa. Một model có nhiều ứng viên thì thử lần lượt.
///
/// Chặn luồng gọi (đọc, băm, ghi vài GB): gọi trong `spawn_blocking`.
pub fn chep_tu_may(
    can: &[&ModelFile],
    thay: &[tim_san::TepCoSan],
    llm_dir: &Path,
    resource_root: &Path,
    tra_neo: impl Fn(&str) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String>,
    da_huy: &dyn Fn() -> bool,
    mut bao_tien_do: impl FnMut(Progress),
) -> CopySummary {
    let ds: Vec<(&ModelFile, Vec<&tim_san::TepCoSan>)> = can
        .iter()
        .map(|f| (*f, thay.iter().filter(|t| t.dest == f.dest).collect()))
        .filter(|(_, u): &(_, Vec<_>)| !u.is_empty())
        .collect();
    let overall_total: u64 = ds.iter().map(|(f, _)| f.bytes).sum();
    let mut ket = CopySummary::default();
    let mut xong = 0u64;
    for (i, (f, ung_vien)) in ds.iter().enumerate() {
        let mut loi_cuoi = String::new();
        let mut duoc = false;
        match validate_manifest_dest(&f.dest).and_then(|()| doi_chieu_voi_neo(f, &tra_neo)) {
            Err(e) => loi_cuoi = e,
            Ok(neo) => {
                let dich = target_path(f, llm_dir, resource_root);
                for u in ung_vien {
                    let kq = tim_san::chep_va_kiem(&u.path, &dich, &neo.sha256, da_huy, |da| {
                        bao_tien_do(Progress {
                            index: i + 1,
                            total_files: ds.len(),
                            dest: f.dest.clone(),
                            downloaded: da,
                            total: f.bytes,
                            overall_downloaded: xong.saturating_add(da),
                            overall_total,
                            session_downloaded: xong.saturating_add(da),
                        });
                    });
                    match kq {
                        Ok(_) => {
                            duoc = true;
                            break;
                        }
                        Err(tim_san::LoiChep::Huy) => {
                            ket.cancelled = true;
                            return ket;
                        }
                        Err(tim_san::LoiChep::Khac(e)) => loi_cuoi = e,
                    }
                }
            }
        }
        xong += f.bytes;
        if duoc {
            ket.copied.push(f.dest.clone());
        } else {
            ket.failed.push(format!("{}: {loi_cuoi}", f.dest));
        }
    }
    ket
}

/// Tải mọi file còn thiếu của `profile`.
///
/// `bao_tien_do` được gọi rất nhiều lần; người gọi tự giảm tần suất trước khi
/// đẩy ra socket. Luôn đối chiếu URL và SHA-256 với `EMBEDDED_MANIFEST` nhúng trong binary (K41).
pub async fn fetch_missing(
    m: &Manifest,
    profile: &str,
    llm_dir: &Path,
    resource_root: &Path,
    force: bool,
    bao_tien_do: impl FnMut(Progress),
) -> FetchSummary {
    fetch_missing_with_trust_resolver(
        m,
        profile,
        llm_dir,
        resource_root,
        force,
        crate::artifact_trust::embedded_download_spec,
        bao_tien_do,
    )
    .await
}

/// Chỉ biên dịch trong `#[cfg(test)]`: cho phép test cục bộ (như `k36_full_profile_fetch_stops_cleanly_after_first_file`)
/// nạp bảng neo tin cậy khớp mock HTTP server nội bộ mà không làm yếu ranh giới K41 của bản phát hành.
#[cfg(test)]
pub(crate) async fn fetch_missing_for_test_with_trust(
    m: &Manifest,
    profile: &str,
    llm_dir: &Path,
    resource_root: &Path,
    force: bool,
    tra_neo: impl Fn(&str) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String>,
    bao_tien_do: impl FnMut(Progress),
) -> FetchSummary {
    fetch_missing_with_trust_resolver(
        m,
        profile,
        llm_dir,
        resource_root,
        force,
        tra_neo,
        bao_tien_do,
    )
    .await
}

async fn fetch_missing_with_trust_resolver(
    m: &Manifest,
    profile: &str,
    llm_dir: &Path,
    resource_root: &Path,
    force: bool,
    tra_neo: impl Fn(&str) -> Result<crate::artifact_trust::EmbeddedDownloadSpec, String>,
    mut bao_tien_do: impl FnMut(Progress),
) -> FetchSummary {
    let ds = for_profile(m, profile);
    let mut can_tai: Vec<&ModelFile> = Vec::new();
    let mut skipped_manual = Vec::new();

    for f in ds {
        let path = target_path(f, llm_dir, resource_root);
        if !file_state(kich_thuoc(&path), f).needs_download(force) {
            continue;
        }
        match f.url {
            Some(_) => can_tai.push(f),
            // Không có nguồn công khai: báo thẳng thay vì giả vờ làm được.
            None => skipped_manual.push(f.dest.clone()),
        }
    }

    let overall_total: u64 = can_tai.iter().map(|f| f.bytes).sum();
    let mut overall_done: u64 = 0;
    let mut session_downloaded: u64 = 0;
    let mut downloaded = 0usize;
    let mut failed = Vec::new();

    let client = may_tai(CHO_BYTE_TIEP);

    // Tệp trước vừa hỏng thì mạng có thể đã mất: các tệp sau chỉ thử một lần, để không phải chờ hết
    // quãng nghỉ giữa các lần thử của từng tệp rồi màn tải mới báo.
    let mut vua_hong = false;
    let tong_file = can_tai.len();
    for (i, f) in can_tai.iter().enumerate() {
        if let Err(e) = validate_manifest_dest(&f.dest) {
            overall_done += f.bytes;
            failed.push(format!("{}: {e}", f.dest));
            continue;
        }
        let dich = target_path(f, llm_dir, resource_root);
        let da_xong_truoc = overall_done;
        let dest = f.dest.clone();

        // K41 (BL-38 / R6-8): Manifest trên đĩa nằm trong thư mục cài người dùng ghi được.
        // Đối chiếu sự tồn tại, SHA-256 và URL với neo tin cậy nhúng trong binary
        // TRƯỚC khi gửi bất kỳ yêu cầu HTTP nào, rồi chỉ dùng URL và hash từ neo tin cậy.
        let trusted = match doi_chieu_voi_neo(f, &tra_neo) {
            Ok(spec) => spec,
            Err(e) => {
                overall_done += f.bytes;
                failed.push(format!("{}: {e}", f.dest));
                continue;
            }
        };

        let kq = tai_mot_file(
            &client,
            &trusted.url,
            &dich,
            &trusted.sha256,
            if vua_hong { 1 } else { 3 },
            |da, tong, chunk_bytes| {
                session_downloaded = session_downloaded.saturating_add(chunk_bytes);
                bao_tien_do(Progress {
                    index: i + 1,
                    total_files: tong_file,
                    dest: dest.clone(),
                    downloaded: da,
                    total: tong,
                    overall_downloaded: da_xong_truoc.saturating_add(da),
                    overall_total,
                    session_downloaded,
                });
            },
        )
        .await;

        vua_hong = kq.is_err();
        match kq {
            Ok(n) => {
                downloaded += 1;
                overall_done += n;
            }
            Err(e) => {
                overall_done += f.bytes;
                failed.push(format!("{}: {e}", f.dest));
            }
        }
    }

    FetchSummary {
        downloaded,
        skipped_manual,
        failed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(dest: &str, bytes: u64, exact: bool, llm: bool) -> ModelFile {
        ModelFile {
            group: "stt".into(),
            profile: "minimal".into(),
            llm,
            dest: dest.into(),
            url: Some("https://x/y".into()),
            bytes,
            exact_size: exact,
            manual: None,
            sha256: Some(hex_sha256(dest.as_bytes())),
            license: None,
            license_url: None,
        }
    }

    /// N95: nhóm wake chỉ "sẵn sàng" khi đủ melspec + embedding + classifier. Mã cũ
    /// chỉ xét tệp trong profile nên chỉ có melspec (thuộc `full`) đã báo sẵn sàng.
    #[test]
    fn n95_wake_chi_san_sang_khi_du_ba_model() {
        let m = load_manifest_that();
        let tmp = tempfile::tempdir().unwrap();
        let (llm, res) = (tmp.path().join("llm"), tmp.path().join("res"));
        let tao = |dest: &str| {
            let f = m.files.iter().find(|f| f.dest == dest).unwrap();
            let p = target_path(f, &llm, &res);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::File::create(p).unwrap().set_len(f.bytes).unwrap();
        };
        let wake = |st: &Status| st.groups.iter().find(|g| g.key == "wake").cloned().unwrap();

        // Chỉ có melspec: mọi tệp wake TRONG profile đều đủ, nhưng nhóm vẫn chưa sẵn sàng.
        tao("models/wakeword_melspec.onnx");
        let st = status(&m, "full", &llm, &res);
        assert!(
            st.missing.iter().all(|x| x.group != "wake"),
            "mã cũ coi là đủ"
        );
        let g = wake(&st);
        assert!(!g.ready, "chỉ có melspec mà báo sẵn sàng");
        assert_eq!(
            g.missing_files,
            vec![
                "models/wakeword_embedding.onnx",
                "models/wake_liva_en_v3.onnx"
            ]
        );

        tao("models/wakeword_embedding.onnx");
        assert!(
            !wake(&status(&m, "full", &llm, &res)).ready,
            "thiếu classifier"
        );

        tao("models/wake_liva_en_v3.onnx");
        let g = wake(&status(&m, "full", &llm, &res));
        assert!(g.ready && g.missing_files.is_empty());
    }

    fn load_manifest_that() -> Manifest {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap()
    }

    /// Bảng quyết định đầy đủ — đây là chỗ dễ viết sai nhất và cũng là chỗ quyết
    /// định người dùng có phải tải lại 1 GB vô ích hay không.
    #[test]
    fn trang_thai_file_phan_biet_hong_va_lech() {
        let chinh_xac = f("a", 100, true, false);
        let tham_chieu = f("b", 100, false, false);

        assert_eq!(file_state(None, &chinh_xac), FileState::Missing);
        assert_eq!(file_state(Some(100), &chinh_xac), FileState::Ok);
        assert_eq!(
            file_state(Some(99), &chinh_xac),
            FileState::Corrupt,
            "đã đối chiếu content-length thì lệch = hỏng thật"
        );
        assert_eq!(
            file_state(Some(99), &tham_chieu),
            FileState::Drifted,
            "kích thước chỉ là tham chiếu thì lệch KHÔNG được coi là hỏng"
        );
    }

    #[test]
    fn lech_kich_thuoc_khong_tai_lai_tru_khi_ep() {
        assert!(!FileState::Drifted.needs_download(false));
        assert!(FileState::Drifted.needs_download(true));
        assert!(FileState::Missing.needs_download(false));
        assert!(FileState::Corrupt.needs_download(false));
        assert!(!FileState::Ok.needs_download(true));
    }

    #[test]
    fn gguf_di_vao_thu_muc_llm_con_onnx_di_theo_tai_nguyen() {
        let llm = Path::new("D:/AI_Models");
        let res = Path::new("C:/Users/ai/AppData/Local/LIVA");
        assert_eq!(
            target_path(&f("q.gguf", 1, false, true), llm, res),
            llm.join("q.gguf")
        );
        assert_eq!(
            target_path(&f("models/vad.onnx", 1, false, false), llm, res),
            res.join("models/vad.onnx")
        );
    }

    /// Manifest thật trong repo phải parse được và khai đủ nhóm. Nếu ai sửa
    /// `data/models-manifest.json` sai, đây là chỗ đỏ — chứ không phải máy người
    /// dùng lúc bấm "Tải model".
    #[test]
    fn manifest_that_trong_repo_doc_duoc() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let raw = std::fs::read_to_string(&p).expect("đọc manifest repo");
        let m = parse_manifest(&raw).expect("manifest repo phải hợp lệ");

        assert!(m.files.len() >= 20, "manifest quá ngắn — {}", m.files.len());
        assert!(
            m.groups.values().any(|g| g.required),
            "phải có ít nhất một nhóm bắt buộc"
        );
        for f in &m.files {
            assert!(!f.dest.is_empty());
            assert!(f.bytes > 0, "{} thiếu kích thước tham chiếu", f.dest);
            if f.url.is_none() {
                assert!(
                    f.manual.is_some(),
                    "{} không tải tự động được thì phải có hướng dẫn",
                    f.dest
                );
            }
        }
    }

    /// Ràng buộc chịu lực giữa hai file: model router mặc định phải LÀ file mà
    /// trình tải tải về. Lệch là máy mới cài tải xong vẫn không chat được —
    /// đúng kiểu hỏng im lặng mà toàn bộ đợt này sinh ra để diệt.
    #[test]
    fn router_mac_dinh_khop_manifest() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let chat: Vec<&ModelFile> = m.files.iter().filter(|f| f.group == "chat").collect();
        assert_eq!(chat.len(), 1, "nhóm chat phải có đúng một model router");
        assert_eq!(
            chat[0].dest,
            crate::DEFAULT_ROUTER_MODEL,
            "DEFAULT_ROUTER_MODEL và manifest đang trỏ hai file khác nhau"
        );
        assert!(chat[0].llm, "model router phải nằm dưới thư mục LLM");
    }

    #[test]
    fn profile_minimal_la_tap_con_that_su_cua_full() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let it = for_profile(&m, "minimal").len();
        let het = for_profile(&m, "full").len();
        assert!(it > 0 && it < het, "minimal={it} full={het}");
    }

    #[test]
    fn moi_giong_piper_deu_tai_kem_tep_cau_hinh() {
        let m = load_manifest().expect("đọc manifest thật");
        let giong: Vec<_> = m
            .files
            .iter()
            .filter(|f| f.dest.starts_with("models/piper/") && f.dest.ends_with(".onnx"))
            .collect();
        assert!(!giong.is_empty());
        for f in giong {
            let cau_hinh = format!("{}.json", f.dest);
            assert!(
                m.files
                    .iter()
                    .any(|c| c.dest == cau_hinh && c.profile == f.profile && c.group == f.group),
                "thiếu {cau_hinh}: PiperVoice::load không nạp được giọng này trên bản cài"
            );
        }
    }

    #[test]
    fn goi_mac_dinh_co_giong_truc_ly_va_goi_gon_doi_giong_do_lay_piper() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let ten = |profile: &str| -> std::collections::BTreeSet<String> {
            for_profile(&m, profile)
                .iter()
                .map(|f| f.dest.clone())
                .collect()
        };
        let (mac_dinh, gon) = (ten("minimal"), ten(PROFILE_GON));
        let them: Vec<_> = gon.difference(&mac_dinh).collect();
        assert_eq!(them.len(), 2, "{them:?}");
        assert!(
            them.iter().all(|d| d.starts_with("models/piper/vi_VN-")),
            "{them:?}"
        );
        assert!(
            !mac_dinh.iter().any(|d| d.starts_with("models/piper/")),
            "gói mặc định không được có giọng dựa trên dữ liệu phi thương mại"
        );
        let bo: Vec<_> = mac_dinh.difference(&gon).collect();
        assert!(bo.iter().all(|d| d.starts_with("models/vieneu/")), "{bo:?}");
        // Bản cài không có cây nguồn: thiếu một trong các tệp này trong danh sách
        // tải thì giọng không nạp được dù đã tải 0,57 GB.
        for can in [
            "config.json",
            "tokenizer.json",
            "voices_v3_turbo.json",
            "vieneu_v3_heads.npz",
            "vieneu_prefill.onnx",
            "vieneu_decode_step.onnx",
            "vieneu_acoustic_cached.onnx",
            "vieneu_backbone_shared.data",
            "moss_audio_tokenizer_decode_full.onnx",
            "moss_audio_tokenizer_decode_shared.data",
            "sea_g2p.bin",
        ] {
            assert!(
                mac_dinh.contains(&format!("models/vieneu/{can}")),
                "danh sách tải thiếu {can}"
            );
        }

        // Thiếu giọng này không được chặn người dùng: vẫn trò chuyện bằng chữ, hoặc dùng Piper.
        assert!(!m.groups[NHOM_GIONG_TRUC_LY].required);
    }

    #[test]
    fn profile_full_khong_chua_none_va_minimal_giu_nguyen() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();

        let none_count = m.files.iter().filter(|f| f.profile == "none").count();
        assert!(
            none_count >= 3,
            "manifest phải có ít nhất 3 mục profile none (Qwen3-VL + SEA-LION)"
        );
        let optional_count = m.files.iter().filter(|f| f.profile == "optional").count();
        assert!(
            optional_count >= 1,
            "manifest phải có mục profile optional (vd. en_US-lessac-medium phi thương mại)"
        );

        let full = for_profile(&m, "full");
        assert!(
            full.iter()
                .all(|f| f.profile == "minimal" || f.profile == "full"),
            "profile full tuyệt đối không được kéo các mục profile none hoặc optional"
        );
        assert!(
            !full
                .iter()
                .any(|f| f.dest == "models/piper/en_US-lessac-medium.onnx"),
            "en_US-lessac-medium (phi thương mại) không được nằm trong profile full"
        );
        assert_eq!(full.len() + none_count + optional_count, m.files.len());

        let minimal = for_profile(&m, "minimal");
        assert!(
            minimal.iter().all(|f| f.profile == "minimal"),
            "profile minimal chỉ gồm các mục minimal"
        );
        assert_eq!(
            minimal.len(),
            m.files.iter().filter(|f| f.profile == "minimal").count()
        );
    }

    /// Thiếu file của nhóm BẮT BUỘC phải là `blocking` — đó là tín hiệu UI dùng
    /// để chặn màn hình chính và bắt tải trước.
    #[test]
    fn thieu_nhom_bat_buoc_thi_chan() {
        let raw = r#"{
          "version": 1,
          "groups": {
            "stt": {"name":"Nghe","required":true,"broken":"không nghe được","note":""},
            "wake": {"name":"Wake","required":false,"broken":"","note":""}
          },
          "files": [
            {"group":"stt","profile":"minimal","dest":"models/a.onnx","url":"https://x","bytes":10,
             "sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"},
            {"group":"wake","profile":"minimal","dest":"models/b.onnx","url":"https://x","bytes":20,
             "sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
          ]
        }"#;
        let m = parse_manifest(raw).unwrap();
        let trong = std::env::temp_dir().join("liva_setup_test_khong_ton_tai");
        let st = status(&m, "minimal", &trong, &trong);
        assert!(st.blocking, "thiếu model nhóm bắt buộc phải chặn");
        assert_eq!(st.missing.len(), 2);
        assert_eq!(st.missing_bytes, 30);
        assert_eq!(
            st.groups.first().map(|g| g.key.as_str()),
            Some("stt"),
            "nhóm bắt buộc chưa xong phải đứng đầu để UI hiện trước"
        );
    }

    /// Băm đúng chuẩn: vector thử của SHA-256 trên chuỗi rỗng và "abc".
    #[test]
    fn bam_sha256_dung_chuan() {
        assert_eq!(
            hex_sha256(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex_sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    /// **Bất biến chịu lực của cả đợt harden này:** file ĐÚNG KÍCH THƯỚC nhưng
    /// SAI NỘI DUNG phải bị từ chối.
    ///
    /// Đây không phải giả thiết. Ngày 28/07/2026, bốn file trên chính máy dev có
    /// đúng số byte manifest ghi mà hash khác nguồn — trong đó ba file VieNeu
    /// khớp kích thước tới từng byte. Cổng cũ (chỉ so kích thước) cho cả bốn đi qua.
    #[test]
    fn cung_kich_thuoc_khac_noi_dung_van_phai_bi_tu_choi() {
        let that = b"noi dung that";
        let gia = b"noi dung GIA!"; // cùng 13 byte
        assert_eq!(that.len(), gia.len(), "test phải dựng đúng tình huống");

        let mong_doi = hex_sha256(that);
        assert!(
            kiem_hash(&mong_doi, gia).is_err(),
            "cùng kích thước mà khác nội dung PHẢI là lỗi"
        );
        assert!(kiem_hash(&mong_doi, that).is_ok());
    }

    /// Thông báo lỗi phải nói được cả hai phía, nếu không người nhận không có
    /// cách nào biết mình đang bị tấn công hay chỉ tải dở.
    #[test]
    fn loi_hash_noi_ro_mong_doi_va_thuc_te() {
        let e = kiem_hash(&hex_sha256(b"a"), b"b").expect_err("phải lỗi");
        assert!(e.contains(&hex_sha256(b"a")), "thiếu hash mong đợi: {e}");
        assert!(e.contains(&hex_sha256(b"b")), "thiếu hash thực tế: {e}");
    }

    /// Manifest thiếu `sha256` cho entry có `url` ⇒ DỪNG, không tải mù.
    #[test]
    fn manifest_thieu_hash_thi_tu_choi() {
        let raw = r#"{"version":1,
            "groups":{"stt":{"name":"Nghe","required":true,"broken":"","note":""}},
            "files":[{"group":"stt","profile":"minimal","dest":"models/a.onnx",
                      "url":"https://x/a.onnx","bytes":10}]}"#;
        let e = parse_manifest(raw).expect_err("thiếu hash phải bị từ chối");
        assert!(e.contains("sha256"), "{e}");
    }

    /// Hash sai định dạng cũng phải chặn — một chuỗi 63 ký tự hay có ký tự lạ là
    /// dấu hiệu manifest bị sửa tay hỏng, và tin nó thì cổng coi như không có.
    #[test]
    fn manifest_hash_sai_dinh_dang_thi_tu_choi() {
        for xau in [
            "abc",
            "ZZZ6816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015a",
        ] {
            let raw = format!(
                r#"{{"version":1,
                "groups":{{"stt":{{"name":"N","required":true,"broken":"","note":""}}}},
                "files":[{{"group":"stt","profile":"minimal","dest":"models/a.onnx",
                          "url":"https://x/a.onnx","bytes":10,"sha256":"{xau}"}}]}}"#
            );
            let e = parse_manifest(&raw).expect_err("phải từ chối hash sai: {xau}");
            assert!(e.contains("sha256"), "{e}");
        }
    }

    /// Entry KHÔNG có url (tự train/tự export) thì không đòi hash — không có
    /// nguồn để đối chiếu, và đòi hash ở đó chỉ là nghi thức.
    #[test]
    fn entry_khong_co_url_thi_khong_doi_hash() {
        let raw = r#"{"version":1,
            "groups":{"wake":{"name":"W","required":false,"broken":"","note":""}},
            "files":[{"group":"wake","profile":"full","dest":"models/w.onnx",
                      "url":null,"bytes":10,"manual":"tự train"}]}"#;
        parse_manifest(raw).expect("entry thủ công vẫn hợp lệ");
    }

    /// Manifest THẬT phải có hash hợp lệ cho mọi entry tải được — đây là chỗ đỏ
    /// nếu ai thêm một model mới mà quên hash.
    #[test]
    fn manifest_that_co_du_hash() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let co_url = m.files.iter().filter(|f| f.url.is_some()).count();
        assert!(co_url >= 20, "chỉ {co_url} entry tải được?");
        for f in m.files.iter().filter(|f| f.url.is_some()) {
            let h = f.sha256.as_deref().unwrap_or("");
            assert!(la_hex_sha256(h), "{} có sha256 không hợp lệ", f.dest);
        }
    }

    /// URL phải đã ghim revision bất biến. Một URL trỏ `main`/`master` nghĩa là
    /// nội dung có thể đổi dưới chân ta — hash sẽ chặn được, nhưng chặn xong thì
    /// người dùng KHÔNG tải được gì nữa, nên đó vẫn là hỏng.
    #[test]
    fn url_khong_con_tro_nhanh_di_dong() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        for f in m.files.iter().filter_map(|f| f.url.as_deref()) {
            assert!(
                !f.contains("/resolve/main/") && !f.contains("/resolve/master/"),
                "URL HuggingFace còn trỏ nhánh di động: {f}"
            );
            assert!(
                !f.contains("/raw/main/") && !f.contains("/raw/master/"),
                "URL GitHub còn trỏ nhánh di động: {f}"
            );
        }
    }

    #[test]
    fn manifest_khai_nhom_khong_ton_tai_thi_bao_loi() {
        let raw = r#"{"version":1,"groups":{},"files":[
            {"group":"ma","profile":"minimal","dest":"x","url":null,"bytes":1}]}"#;
        let e = parse_manifest(raw).expect_err("phải từ chối");
        assert!(e.contains("chưa khai báo"), "{e}");
    }

    async fn start_mock_http_server(
        body: &'static [u8],
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local mock HTTP server");
        let addr = listener.local_addr().expect("mock server local_addr");
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();

        let handle = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 2048];
                let _ = stream.read(&mut req_buf).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(body).await;
                let _ = stream.shutdown().await;
            }
        });

        (
            format!("http://127.0.0.1:{}/evil.onnx", addr.port()),
            hits,
            handle,
        )
    }

    /// Mất mạng giữa chừng: máy chủ thôi gửi mà không đóng kết nối. Lượt tải phải báo lỗi và giữ phần đã có.
    #[tokio::test]
    async fn mat_mang_giua_chung_thi_bao_loi_va_giu_phan_da_tai() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/a.onnx", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.read(&mut [0u8; 2048]).await;
            let head = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n0123456789";
            stream.write_all(head).await.unwrap();
            std::future::pending::<()>().await;
        });
        let dir = tempfile::tempdir().unwrap();
        let dich = dir.path().join("a.onnx");
        let client = may_tai(std::time::Duration::from_millis(300));
        let ket = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            tai_mot_file(&client, &url, &dich, &"0".repeat(64), 1, |_, _, _| {}),
        )
        .await
        .expect("lượt tải phải tự dừng");
        server.abort();
        assert!(ket.is_err());
        assert!(!dich.exists());
        let tam = dir.path().join(format!("a.onnx{DUOI_TAM}"));
        assert_eq!(std::fs::read(tam).unwrap(), b"0123456789");
    }

    /// K41 / R6-8: Tái hiện kịch bản sửa URL + SHA-256 của một model ONNX thật trong manifest trên đĩa.
    /// Trước bản vá K41, `fetch_missing` tin manifest trên đĩa và tải payload giả mạo xuống đĩa;
    /// sau bản vá, `fetch_missing` PHẢI từ chối trước khi gửi bất kỳ request HTTP nào và không ghi file.
    #[tokio::test]
    async fn k41_sua_url_va_hash_model_onnx_tren_dia_bi_tu_choi() {
        use std::sync::atomic::Ordering;

        let fake_payload: &'static [u8] = b"FAKE-ONNX-ATTACKER-PAYLOAD-K41";
        let fake_hash = hex_sha256(fake_payload);
        let (evil_url, hits, server) = start_mock_http_server(fake_payload).await;

        let raw = format!(
            r#"{{
              "version": 1,
              "groups": {{
                "vad": {{"name":"VAD","required":true,"broken":"","note":""}}
              }},
              "files": [
                {{
                  "group": "vad",
                  "profile": "minimal",
                  "llm": false,
                  "dest": "models/silero_vad_v6.onnx",
                  "url": "{evil_url}",
                  "bytes": {},
                  "exactSize": true,
                  "sha256": "{fake_hash}"
                }}
              ]
            }}"#,
            fake_payload.len()
        );
        let tampered_disk_manifest =
            parse_manifest(&raw).expect("manifest đĩa giả mạo vẫn parse được");

        let tmp = tempfile::tempdir().expect("tạo tempdir");
        let llm_dir = tmp.path().join("llm");
        let res_root = tmp.path().join("res");
        let summary = fetch_missing(
            &tampered_disk_manifest,
            "minimal",
            &llm_dir,
            &res_root,
            false,
            |_| {},
        )
        .await;
        server.abort();

        assert_eq!(
            summary.downloaded, 0,
            "K41: không được phép tải file khi manifest trên đĩa bị sửa URL/hash (downloaded={})",
            summary.downloaded
        );
        assert_eq!(
            summary.failed.len(),
            1,
            "K41: phải báo lỗi rõ trong summary.failed: {:?}",
            summary.failed
        );
        let msg = &summary.failed[0];
        assert!(
            msg.contains("manifest nhúng") || msg.contains("EMBEDDED_MANIFEST"),
            "K41: thông báo lỗi phải nêu rõ manifest nhúng, nhận: {msg}"
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "K41: phải từ chối TRƯỚC khi mở kết nối HTTP tới URL bị tráo"
        );
        assert!(
            !res_root.join("models/silero_vad_v6.onnx").exists(),
            "K41: tuyệt đối không được ghi payload giả mạo xuống đĩa"
        );
    }

    /// K41: File có trong manifest trên đĩa nhưng KHÔNG có trong manifest nhúng ⇒ từ chối
    /// trước khi mở kết nối mạng.
    #[tokio::test]
    async fn k41_file_khong_co_trong_manifest_nhung_bi_tu_choi() {
        use std::sync::atomic::Ordering;

        let fake_payload: &'static [u8] = b"FAKE-UNLISTED-MODEL";
        let fake_hash = hex_sha256(fake_payload);
        let (evil_url, hits, server) = start_mock_http_server(fake_payload).await;

        let raw = format!(
            r#"{{
              "version": 1,
              "groups": {{ "stt": {{"name":"STT","required":true,"broken":"","note":""}} }},
              "files": [{{
                "group": "stt", "profile": "minimal", "llm": false,
                "dest": "models/injected_attacker_k41.onnx",
                "url": "{evil_url}", "bytes": {}, "exactSize": true, "sha256": "{fake_hash}"
              }}]
            }}"#,
            fake_payload.len()
        );
        let m = parse_manifest(&raw).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let summary = fetch_missing(&m, "minimal", tmp.path(), tmp.path(), false, |_| {}).await;
        server.abort();

        assert_eq!(summary.downloaded, 0);
        assert_eq!(summary.failed.len(), 1);
        assert!(
            summary.failed[0].contains("không tồn tại trong manifest nhúng"),
            "thông báo phải nói rõ không có trong manifest nhúng: {}",
            summary.failed[0]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert!(
            !tmp.path()
                .join("models/injected_attacker_k41.onnx")
                .exists()
        );
    }

    /// K41 / R6-8 ĐK (2): Giữ nguyên SHA-256 nhúng nhưng sửa URL trên đĩa sang máy chủ lạ ⇒
    /// phải bị từ chối TRƯỚC khi gửi request HTTP.
    #[tokio::test]
    async fn k41_chi_sua_url_khac_manifest_nhung_bi_tu_choi_truoc_khi_goi_mang() {
        use std::sync::atomic::Ordering;

        let embedded = crate::artifact_trust::embedded_download_spec("models/silero_vad_v6.onnx")
            .expect("silero_vad_v6 phải có trong manifest nhúng");
        let (evil_url, hits, server) = start_mock_http_server(b"irrelevant").await;

        let raw = format!(
            r#"{{
              "version": 1,
              "groups": {{ "vad": {{"name":"VAD","required":true,"broken":"","note":""}} }},
              "files": [{{
                "group": "vad", "profile": "minimal", "llm": false,
                "dest": "models/silero_vad_v6.onnx",
                "url": "{evil_url}", "bytes": 100, "exactSize": true, "sha256": "{}"
              }}]
            }}"#,
            embedded.sha256
        );
        let m = parse_manifest(&raw).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let summary = fetch_missing(&m, "minimal", tmp.path(), tmp.path(), false, |_| {}).await;
        server.abort();

        assert_eq!(summary.downloaded, 0);
        assert_eq!(summary.failed.len(), 1);
        assert!(
            summary.failed[0].contains("URL trong manifest trên đĩa")
                && summary.failed[0].contains("manifest nhúng"),
            "thông báo phải nêu lệch URL với manifest nhúng: {}",
            summary.failed[0]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    /// K41: Giữ nguyên URL nhúng nhưng sửa SHA-256 trên đĩa ⇒ phải bị từ chối trước khi gọi mạng.
    #[tokio::test]
    async fn k41_chi_sua_hash_khac_manifest_nhung_bi_tu_choi() {
        let embedded = crate::artifact_trust::embedded_download_spec("models/silero_vad_v6.onnx")
            .expect("silero_vad_v6 phải có trong manifest nhúng");
        let wrong_hash = "0".repeat(64);
        assert_ne!(wrong_hash, embedded.sha256);

        let raw = format!(
            r#"{{
              "version": 1,
              "groups": {{ "vad": {{"name":"VAD","required":true,"broken":"","note":""}} }},
              "files": [{{
                "group": "vad", "profile": "minimal", "llm": false,
                "dest": "models/silero_vad_v6.onnx",
                "url": "{}", "bytes": 100, "exactSize": true, "sha256": "{wrong_hash}"
              }}]
            }}"#,
            embedded.url
        );
        let m = parse_manifest(&raw).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let summary = fetch_missing(&m, "minimal", tmp.path(), tmp.path(), false, |_| {}).await;

        assert_eq!(summary.downloaded, 0);
        assert_eq!(summary.failed.len(), 1);
        assert!(
            summary.failed[0].contains("SHA-256 trong manifest trên đĩa")
                && summary.failed[0].contains(&embedded.sha256),
            "thông báo phải nêu hash nhúng: {}",
            summary.failed[0]
        );
    }

    /// K41: Mục thủ công (`url: null` trong manifest nhúng) bị chèn URL + hash trên đĩa ⇒ từ chối.
    #[tokio::test]
    async fn k41_muc_thu_cong_bi_chen_url_tren_dia_bi_tu_choi() {
        use std::sync::atomic::Ordering;

        let fake_payload: &'static [u8] = b"FAKE-WAKE-PAYLOAD";
        let fake_hash = hex_sha256(fake_payload);
        let (evil_url, hits, server) = start_mock_http_server(fake_payload).await;

        let raw = format!(
            r#"{{
              "version": 1,
              "groups": {{ "wake": {{"name":"Wake","required":false,"broken":"","note":""}} }},
              "files": [{{
                "group": "wake", "profile": "full", "llm": false,
                "dest": "models/wake_lyra_best_medium.onnx",
                "url": "{evil_url}", "bytes": {}, "exactSize": true, "sha256": "{fake_hash}"
              }}]
            }}"#,
            fake_payload.len()
        );
        let m = parse_manifest(&raw).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let summary = fetch_missing(&m, "full", tmp.path(), tmp.path(), false, |_| {}).await;
        server.abort();

        assert_eq!(summary.downloaded, 0);
        assert_eq!(summary.failed.len(), 1);
        assert!(
            summary.failed[0].contains("EMBEDDED_MANIFEST"),
            "{}",
            summary.failed[0]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    /// K41 dương tính: mọi mục tải được trong `data/models-manifest.json` đều khớp 100%
    /// với `EMBEDDED_MANIFEST` (không báo oan trên bản cài hợp lệ).
    #[test]
    fn k41_moi_entry_tai_duoc_trong_manifest_that_khop_manifest_nhung() {
        let mut p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push(MANIFEST_REL);
        let m = parse_manifest(&std::fs::read_to_string(&p).unwrap()).unwrap();
        let mut checked = 0usize;
        for f in m.files.iter().filter(|f| f.url.is_some()) {
            let spec = doi_chieu_manifest_nhung(f)
                .unwrap_or_else(|e| panic!("entry hợp lệ {} bị từ chối oan: {e}", f.dest));
            assert_eq!(spec.url, f.url.as_deref().unwrap());
            assert!(
                spec.sha256
                    .eq_ignore_ascii_case(f.sha256.as_deref().unwrap())
            );
            checked += 1;
        }
        assert!(checked >= 20, "chỉ kiểm {checked} entry?");
    }

    #[test]
    fn k41_doi_chieu_voi_neo_chap_nhan_khi_khop_url_va_hash_khong_phan_biet_hoa_thuong() {
        let mut entry = f("models/silero_vad_v6.onnx", 10, true, false);
        let sha_lower = hex_sha256(b"trusted-bytes");
        entry.url = Some("https://example.invalid/model.onnx".to_string());
        entry.sha256 = Some(sha_lower.to_uppercase());

        let spec = doi_chieu_voi_neo(&entry, |_| {
            Ok(crate::artifact_trust::EmbeddedDownloadSpec {
                url: "https://example.invalid/model.onnx".to_string(),
                sha256: sha_lower.clone(),
            })
        })
        .expect("khớp URL và hash (khác hoa/thường) phải qua");
        assert_eq!(spec.sha256, sha_lower);
    }

    #[test]
    fn lg07_ld11_03_parse_manifest_and_target_path_reject_traversal_and_absolute_dest() {
        for bad_dest in [
            "../../../../evil.bin",
            "models/../../evil.bin",
            "/etc/passwd",
            r"C:\Windows\win.ini",
            "C:evil.bin",
            r"models\subdir\evil.bin",
            "",
            "   ",
            ".",
            "..",
            "models/./evil.bin",
            "models//evil.bin",
            "models/evil\0.bin",
        ] {
            let escaped = serde_json::to_string(bad_dest).unwrap();
            let raw = format!(
                r#"{{
                  "version": 1,
                  "groups": {{ "g": {{"name":"G","required":false,"broken":"","note":""}} }},
                  "files": [{{
                    "group": "g", "profile": "minimal", "llm": true,
                    "dest": {escaped}, "bytes": 10
                  }}]
                }}"#
            );
            assert!(
                parse_manifest(&raw).is_err(),
                "LD11-03: parse_manifest phải từ chối dest không an toàn {bad_dest:?}"
            );
        }

        // Defense-in-depth: gọi trực tiếp target_path với ModelFile có dest độc hại không được thoát thư mục gốc.
        let tmp = tempfile::tempdir().unwrap();
        let llm = tmp.path().join("llm");
        let res = tmp.path().join("res");
        let traversal = f("../../../../evil.bin", 10, false, true);
        let p = target_path(&traversal, &llm, &res);
        assert!(
            p.starts_with(&llm)
                && !p
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir)),
            "LD11-03: target_path không được thoát khỏi llm_dir, nhận: {}",
            p.display()
        );
    }
}
