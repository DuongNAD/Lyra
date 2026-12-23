//! Tìm tệp model đã có sẵn trên máy (Hugging Face, LM Studio, Ollama, thư mục Tải
//! xuống) để người dùng khỏi tải lại vài GB.
//!
//! - Chỉ chạy khi người dùng bấm. Bước tìm chỉ đọc tên thư mục và dung lượng tệp,
//!   không mở nội dung tệp nào.
//! - Nhận diện bằng dung lượng, rồi so SHA-256 với manifest nhúng khi chép. Tên tệp
//!   không dùng để quyết định: Ollama đặt tên theo hash, người dùng hay đổi tên.
//! - Chép chứ không trỏ tới chỗ cũ: ứng dụng kia xoá hoặc đổi tệp thì Lyra không hỏng.
//! - Không đi theo liên kết, không đụng tệp chỉ nằm trên đám mây (OneDrive sẽ tải về).

use super::{ModelFile, la_hex_sha256, loi_hash};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Trần số mục đọc cho mỗi nơi, để thư mục Tải xuống khổng lồ không làm treo màn cài.
const TRAN_MUC: usize = 50_000;
/// Đuôi tệp đang chép. Khác `.dangtai` để không trộn với phần tải dở qua mạng.
const DUOI_CHEP: &str = ".dangchep";

/// Một nơi hay chứa model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoiTim {
    pub ten: &'static str,
    pub dir: PathBuf,
    /// Số tầng thư mục con được đi xuống.
    pub sau: usize,
}

/// Một tệp có dung lượng trùng với model còn thiếu. Chưa kiểm nội dung.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TepCoSan {
    pub dest: String,
    pub bytes: u64,
    pub place: &'static str,
    pub path: PathBuf,
}

/// Các nơi cần tìm, tính từ biến môi trường (`env` tách ra để test không đụng máy thật).
pub fn noi_tim(env: impl Fn(&str) -> Option<PathBuf>) -> Vec<NoiTim> {
    let lay = |k: &str| env(k).filter(|p| p.is_absolute());
    let nha = lay(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let trong_nha = |con: &str| nha.as_ref().map(|n| n.join(con));

    let hf = lay("HF_HUB_CACHE")
        .or_else(|| lay("HF_HOME").map(|p| p.join("hub")))
        .or_else(|| trong_nha(".cache/huggingface/hub"));
    let ollama = lay("OLLAMA_MODELS").or_else(|| trong_nha(".ollama/models"));
    [
        ("Hugging Face", hf, 8),
        ("LM Studio", trong_nha(".lmstudio/models"), 4),
        ("LM Studio", trong_nha(".cache/lm-studio/models"), 4),
        ("Ollama", ollama.map(|p| p.join("blobs")), 0),
        ("Tải xuống", trong_nha("Downloads"), 3),
    ]
    .into_iter()
    .filter_map(|(ten, dir, sau)| dir.map(|dir| NoiTim { ten, dir, sau }))
    .collect()
}

/// Tệp chỉ nằm trên đám mây: đọc nội dung sẽ kéo cả tệp về.
#[cfg(windows)]
fn chi_tren_may_chu(m: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
    m.file_attributes() & (0x1000 | 0x0004_0000 | 0x0040_0000) != 0
}

#[cfg(not(windows))]
fn chi_tren_may_chu(_: &std::fs::Metadata) -> bool {
    false
}

/// Tìm trong `noi` các tệp trùng dung lượng với `can`. Lỗi đọc một thư mục thì bỏ qua
/// thư mục đó. Mỗi model có thể có nhiều ứng viên; thứ tự theo `noi`.
pub fn quet(can: &[&ModelFile], noi: &[NoiTim]) -> Vec<TepCoSan> {
    let mut theo_co: HashMap<u64, Vec<&ModelFile>> = HashMap::new();
    for f in can {
        // Không có SHA-256 thì không có gì để đối chiếu, nên không nhận.
        if f.sha256.as_deref().is_some_and(la_hex_sha256) {
            theo_co.entry(f.bytes).or_default().push(f);
        }
    }
    let mut thay = Vec::new();
    if theo_co.is_empty() {
        return thay;
    }
    for n in noi {
        let mut con_lai = TRAN_MUC;
        // Đi theo tầng để giới hạn số mục cắt phần sâu nhất, không cắt phần đầu.
        let mut hang = std::collections::VecDeque::from([(n.dir.clone(), 0usize)]);
        'noi: while let Some((dir, tang)) = hang.pop_front() {
            let Ok(muc) = std::fs::read_dir(&dir) else {
                continue;
            };
            for e in muc.flatten() {
                if con_lai == 0 {
                    break 'noi;
                }
                con_lai -= 1;
                let Ok(loai) = e.file_type() else { continue };
                if loai.is_symlink() {
                    continue;
                }
                if loai.is_dir() {
                    if tang < n.sau {
                        hang.push_back((e.path(), tang + 1));
                    }
                    continue;
                }
                let Ok(md) = e.metadata() else { continue };
                if chi_tren_may_chu(&md) {
                    continue;
                }
                for f in theo_co.get(&md.len()).into_iter().flatten() {
                    thay.push(TepCoSan {
                        dest: f.dest.clone(),
                        bytes: f.bytes,
                        place: n.ten,
                        path: e.path(),
                    });
                }
            }
        }
    }
    thay
}

/// Vì sao một lần chép không xong.
#[derive(Debug, PartialEq, Eq)]
pub enum LoiChep {
    Huy,
    Khac(String),
}

/// Giữ quyền chép cho một lượt; `None` khi lượt khác đang chép. Hai lượt cùng ghi một tệp tạm
/// thì tệp đích có thể hỏng mà mã băm (tính trên dữ liệu đọc) vẫn khớp.
pub fn giu_luot_chep() -> Option<std::sync::MutexGuard<'static, ()>> {
    use std::sync::{Mutex, TryLockError};
    static LUOT: Mutex<()> = Mutex::new(());
    match LUOT.try_lock() {
        Ok(giu) => Some(giu),
        Err(TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}

/// Chép `nguon` sang `dich`, băm trong lúc chép. Chỉ đổi sang tên thật khi SHA-256 khớp;
/// mọi đường ra khác đều xoá tệp tạm. Tệp nguồn không bị đụng tới.
pub fn chep_va_kiem(
    nguon: &Path,
    dich: &Path,
    sha256: &str,
    da_huy: &dyn Fn() -> bool,
    mut bao: impl FnMut(u64),
) -> Result<u64, LoiChep> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};

    let ten = dich
        .file_name()
        .ok_or_else(|| LoiChep::Khac(format!("đường dẫn đích không hợp lệ: {}", dich.display())))?
        .to_string_lossy()
        .into_owned();
    let tam = dich.with_file_name(format!("{ten}{DUOI_CHEP}"));
    let loi = |e: std::io::Error| LoiChep::Khac(e.to_string());

    let ket = (|| {
        if let Some(cha) = dich.parent() {
            std::fs::create_dir_all(cha).map_err(loi)?;
        }
        let mut doc = std::fs::File::open(nguon).map_err(loi)?;
        let mut ghi = std::fs::File::create(&tam).map_err(loi)?;
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 1024 * 1024];
        let mut tong = 0u64;
        loop {
            if da_huy() {
                return Err(LoiChep::Huy);
            }
            let n = doc.read(&mut buf).map_err(loi)?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
            ghi.write_all(&buf[..n]).map_err(loi)?;
            tong += n as u64;
            bao(tong);
        }
        ghi.sync_all().map_err(loi)?;
        drop(ghi);
        let thuc = hex::encode(h.finalize());
        if !thuc.eq_ignore_ascii_case(sha256) {
            return Err(LoiChep::Khac(loi_hash(sha256, &thuc)));
        }
        std::fs::rename(&tam, dich).map_err(loi)?;
        Ok(tong)
    })();
    if ket.is_err() {
        let _ = std::fs::remove_file(&tam);
    } else {
        // Phần tải dở qua mạng của chính tệp này không còn dùng nữa.
        let _ = std::fs::remove_file(dich.with_file_name(format!("{ten}{}", super::DUOI_TAM)));
    }
    ket
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chi_mot_luot_chep_mot_luc() {
        let luot_mot = giu_luot_chep().expect("chưa ai chép");
        assert!(
            std::thread::spawn(|| giu_luot_chep().is_none())
                .join()
                .unwrap(),
            "lượt hai phải bị từ chối khi lượt một còn chép"
        );
        drop(luot_mot);
        assert!(giu_luot_chep().is_some(), "xong lượt một thì chép được");
    }

    fn model(dest: &str, noi_dung: &[u8]) -> ModelFile {
        ModelFile {
            group: "stt".into(),
            profile: "minimal".into(),
            llm: false,
            dest: dest.into(),
            url: Some("https://x/y".into()),
            bytes: noi_dung.len() as u64,
            exact_size: true,
            manual: None,
            sha256: Some(super::super::hex_sha256(noi_dung)),
            license: None,
            license_url: None,
        }
    }

    fn ghi(p: &Path, d: &[u8]) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, d).unwrap();
    }

    #[test]
    fn noi_tim_theo_bien_moi_truong_va_bo_duong_tuong_doi() {
        let goc = tempfile::tempdir().unwrap();
        let g = goc.path().to_path_buf();
        let nha = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let mac_dinh = noi_tim(|k| (k == nha).then(|| g.clone()));
        assert_eq!(mac_dinh.len(), 5);
        assert_eq!(mac_dinh[0].dir, g.join(".cache/huggingface/hub"));

        let rieng = noi_tim(|k| match k {
            "HF_HOME" => Some(g.join("hf")),
            "OLLAMA_MODELS" => Some("tuong/doi".into()),
            _ => None,
        });
        assert_eq!(
            rieng.len(),
            1,
            "không có thư mục nhà, đường tương đối bị bỏ"
        );
        assert_eq!(rieng[0].dir, g.join("hf").join("hub"));
    }

    #[test]
    fn quet_theo_dung_luong_khong_theo_ten_va_ton_trong_do_sau() {
        let t = tempfile::tempdir().unwrap();
        let m = model("models/a.onnx", b"noi dung that");
        ghi(&t.path().join("x/sha256-doi-ten"), b"noi dung that");
        ghi(&t.path().join("x/y/z/qua-sau"), b"noi dung that");
        ghi(&t.path().join("a.onnx"), b"trung ten, khac co");
        let noi = |sau| NoiTim {
            ten: "Thử",
            dir: t.path().into(),
            sau,
        };
        let thay = quet(&[&m], &[noi(1)]);
        assert_eq!(thay.len(), 1);
        assert_eq!(thay[0].path, t.path().join("x").join("sha256-doi-ten"));
        assert_eq!(quet(&[&m], &[noi(3)]).len(), 2);
        assert!(quet(&[&m], &[]).is_empty());
        let mut khong_ma = m.clone();
        khong_ma.sha256 = None;
        assert!(
            quet(&[&khong_ma], &[noi(3)]).is_empty(),
            "không có mã thì không nhận"
        );
    }

    #[cfg(unix)]
    #[test]
    fn quet_khong_di_theo_lien_ket() {
        let t = tempfile::tempdir().unwrap();
        let ngoai = tempfile::tempdir().unwrap();
        let m = model("models/a.onnx", b"noi dung that");
        ghi(&ngoai.path().join("a"), b"noi dung that");
        std::os::unix::fs::symlink(ngoai.path(), t.path().join("ra-ngoai")).unwrap();
        std::os::unix::fs::symlink(ngoai.path().join("a"), t.path().join("tep")).unwrap();
        let noi = NoiTim {
            ten: "Thử",
            dir: t.path().into(),
            sau: 5,
        };
        assert!(quet(&[&m], &[noi]).is_empty());
    }

    #[test]
    fn chep_dung_ma_thi_nhan_va_don_phan_tai_do() {
        let t = tempfile::tempdir().unwrap();
        let m = model("a", b"noi dung that");
        let (nguon, dich) = (t.path().join("nguon"), t.path().join("con/a.onnx"));
        ghi(&nguon, b"noi dung that");
        ghi(&t.path().join("con/a.onnx.dangtai"), b"noi");
        let n = chep_va_kiem(
            &nguon,
            &dich,
            m.sha256.as_deref().unwrap(),
            &|| false,
            |_| {},
        );
        assert_eq!(n, Ok(13));
        assert_eq!(std::fs::read(&dich).unwrap(), b"noi dung that");
        assert!(nguon.exists(), "tệp của ứng dụng kia phải còn nguyên");
        assert_eq!(
            std::fs::read_dir(t.path().join("con")).unwrap().count(),
            1,
            "không để lại tệp tạm"
        );
    }

    #[test]
    fn sai_ma_hoac_huy_thi_khong_de_lai_gi_va_giu_tep_cu() {
        let t = tempfile::tempdir().unwrap();
        let m = model("a", b"noi dung that");
        let ma = m.sha256.as_deref().unwrap();
        let (nguon, dich) = (t.path().join("nguon"), t.path().join("con/a.onnx"));
        ghi(&nguon, b"noi dung GIA!");
        ghi(&dich, b"cu");
        assert!(matches!(
            chep_va_kiem(&nguon, &dich, ma, &|| false, |_| {}),
            Err(LoiChep::Khac(_))
        ));
        assert_eq!(
            chep_va_kiem(&nguon, &dich, ma, &|| true, |_| {}),
            Err(LoiChep::Huy)
        );
        assert_eq!(std::fs::read(&dich).unwrap(), b"cu");
        assert_eq!(std::fs::read_dir(t.path().join("con")).unwrap().count(), 1);
    }
}
