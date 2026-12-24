//! Bộ phân loại Thường/Khó học trên embedding `multilingual-e5-small` (hàng U14a).
//!
//! Trọng số sinh từ `data/eval/router_vi.json` bằng `scripts/eval/train-router-do-kho.py --ghi`.
//! Chúng chỉ có nghĩa với đúng model embedding đó. Người dùng đổi model embedding được, nên
//! [`phan_loai`] trả `None` khi vector không giống họ vector đã học, để nơi gọi dùng cách cũ.

use super::complexity::{ComplexityCentroids, DoKho, EMBEDDING_DIM};
use std::sync::OnceLock;

/// Mọi câu qua `multilingual-e5-small` đều nằm gần một hướng chung: đo được thấp nhất 0,824 trên
/// 479 câu của bộ dữ liệu. Model khác có hướng chung khác nên rơi xuống dưới ngưỡng này.
const NGUONG_GIONG_E5: f32 = 0.7;

#[derive(serde::Deserialize)]
struct TrongSo {
    nguong_logit: f32,
    bias: f32,
    trong_so: Vec<f32>,
    tam_e5: Vec<f32>,
}

fn trong_so() -> Option<&'static TrongSo> {
    static TRONG_SO: OnceLock<Option<TrongSo>> = OnceLock::new();
    TRONG_SO
        .get_or_init(|| {
            serde_json::from_str::<TrongSo>(include_str!("data/do_kho_e5.json"))
                .ok()
                .filter(|t| t.trong_so.len() == EMBEDDING_DIM && t.tam_e5.len() == EMBEDDING_DIM)
        })
        .as_ref()
}

fn diem(t: &TrongSo, vector: &[f32]) -> f32 {
    ComplexityCentroids::cosine_similarity(vector, &t.trong_so) + t.bias
}

/// `None` nếu vector không đến từ `multilingual-e5-small`.
pub(super) fn phan_loai(vector: &[f32]) -> Option<DoKho> {
    let t = trong_so()?;
    // Viết xuôi chiều để vector NaN cũng bị loại.
    let la_e5 = vector.len() == EMBEDDING_DIM
        && ComplexityCentroids::cosine_similarity(vector, &t.tam_e5) >= NGUONG_GIONG_E5;
    if !la_e5 {
        return None;
    }
    Some(if diem(t, vector) > t.nguong_logit {
        DoKho::Kho
    } else {
        DoKho::Thuong
    })
}

#[cfg(test)]
mod tests {
    use super::super::complexity::{DeterministicSemanticEmbedder, phan_loai_do_kho_with_embedder};
    use super::*;
    use crate::llm::tool_calling::ToolEmbedder;

    #[derive(serde::Deserialize)]
    struct Mau {
        cau: String,
        vector: Vec<f32>,
        diem: f32,
    }

    fn mau() -> Vec<Mau> {
        serde_json::from_str(include_str!("data/do_kho_e5_mau.json")).unwrap()
    }

    struct TraVector(Vec<f32>);
    impl ToolEmbedder for TraVector {
        fn embed_query_vec(&self, _: &str) -> Result<Vec<f32>, String> {
            Ok(self.0.clone())
        }
        fn embed_passage_vec(&self, _: &str) -> Result<Vec<f32>, String> {
            Ok(self.0.clone())
        }
    }

    #[test]
    fn diem_khop_ban_python_da_huan_luyen() {
        let t = trong_so().expect("tệp trọng số phải đọc được");
        for m in mau() {
            let d = diem(t, &m.vector);
            assert!((d - m.diem).abs() < 0.01, "{}: {d} khác {}", m.cau, m.diem);
        }
    }

    #[test]
    fn vector_khong_phai_e5_thi_nhuong_cach_cu() {
        let v = DeterministicSemanticEmbedder
            .embed_query_vec("Phân tích kiến trúc hệ thống")
            .unwrap();
        assert_eq!(phan_loai(&v), None);
        assert_eq!(phan_loai(&[]), None);
        assert_eq!(phan_loai(&vec![f32::NAN; EMBEDDING_DIM]), None);
    }

    /// Với E5, từ khoá không được lật kết quả của bộ học: "so sánh" từng đẩy nhầm câu này.
    #[test]
    fn voi_e5_tu_khoa_khong_lat_ket_qua() {
        let thuong = mau()
            .into_iter()
            .find(|m| phan_loai(&m.vector) == Some(DoKho::Thuong))
            .expect("bộ mẫu phải có câu Thường");
        let kq = phan_loai_do_kho_with_embedder(
            "so sánh gì mà so sánh hoài",
            Some(&TraVector(thuong.vector)),
        );
        assert_eq!(kq, DoKho::Thuong);
    }

    /// Chấm trên model embedding thật. Chạy tay vì CI không có tệp model:
    /// `LIVA_EMBEDDING_MODEL_DIR=<thư mục> cargo test -p liva-native-core --lib cham_tap_test -- --ignored --nocapture`
    #[test]
    #[ignore = "cần model embedding thật"]
    fn cham_tap_test_bang_model_that() {
        #[derive(serde::Deserialize)]
        struct Cau {
            cau: String,
            nhan: String,
        }
        #[derive(serde::Deserialize)]
        struct Bo {
            test: Vec<Cau>,
        }
        let dir = std::env::var("LIVA_EMBEDDING_MODEL_DIR").expect("đặt LIVA_EMBEDDING_MODEL_DIR");
        let engine = crate::llm::embedder::EmbeddingEngine::load(std::path::Path::new(&dir))
            .expect("nạp được model embedding");
        let bo: Bo =
            serde_json::from_str(include_str!("../../../../data/eval/router_vi.json")).unwrap();
        let dung = bo
            .test
            .iter()
            .filter(|c| {
                let kq = phan_loai_do_kho_with_embedder(&c.cau, Some(&engine));
                (kq == DoKho::Kho) == (c.nhan == "kho")
            })
            .count();
        println!("đúng {dung}/{}", bo.test.len());
        assert!(dung * 100 >= bo.test.len() * 78, "tụt dưới 78%: {dung}");
    }
}
