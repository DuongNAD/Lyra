//! Miền `vision:*` — chụp màn hình, vùng theo dõi, và hỏi-đáp đa phương thức.
//!
//! Tách khỏi `handle_command` 26/07/2026 (B1, miền đầu tiên). Sáu nhánh, chuyển
//! **nguyên văn** — không sửa hành vi nào trong đợt này, để nếu có hồi quy thì
//! biết chắc nó đến từ việc dời chứ không từ việc sửa.

use crate::{AppState, DiffEngine, Frame, RegionDiffResult, ScreenRegion, VisionConfig};
use serde_json::{Value, json};
use std::sync::Arc;

/// `verb` là phần sau `vision:` — `"capture"`, `"ask"`, …
pub async fn handle(state: Arc<AppState>, verb: &str, payload: Value) -> Result<Value, String> {
    match verb {
        "capture" => capture(state).await,
        "add_region" => add_region(state, payload).await,
        "remove_region" => remove_region(state, payload).await,
        "get_changed_regions" => get_changed_regions(state).await,
        "set_config" => set_config(state, payload).await,
        "ask" => ask(state, payload).await,
        "governor_status" => {
            let gov = state.visual_governor();
            let should_unload = gov.should_unload_vlm();
            let unload_outcome = if should_unload {
                state.llm.unload_vlm_projector_guarded(&gov).await
            } else {
                crate::llm::VlmUnloadOutcome::SkippedByGovernor
            };
            Ok(json!({
                "is_active": gov.is_active(),
                "is_dormant": gov.is_dormant(),
                "should_unload": should_unload,
                "active_count": gov.active_count(),
                "projector_loaded": state.llm.is_vlm_projector_loaded(),
                "unloaded_now": unload_outcome == crate::llm::VlmUnloadOutcome::Unloaded,
            }))
        }
        _ => Err(format!("Unknown command: vision:{verb}")),
    }
}

async fn capture(state: Arc<AppState>) -> Result<Value, String> {
    use base64::Engine;

    let capturer = {
        let vision = state.vision.lock().await;
        vision.capturer()
    };
    let frame = tokio::task::spawn_blocking(move || capturer.capture().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("Join error: {}", e))??;

    {
        let mut vision = state.vision.lock().await;
        vision.update_last_frame(frame.clone());
    }

    // Nén PNG thay vì base64 pixel thô.
    //
    // Bản trước base64 thẳng `frame.data`: ở 1920x1080 BGRA đó là
    // 8,3 MB thô -> **~11 MB base64** nhét trong MỘT thông điệp JSON.
    // Đủ để làm nghẽn socket và ngốn bộ nhớ cả hai đầu.
    //
    // PNG không tốn thêm dependency nào: `image` đã nằm sẵn trong cây
    // phụ thuộc qua `xcap` (thư viện chụp màn hình), và nó vốn đã kéo
    // theo codec `png`.
    //
    // CẢ BA bước đều nặng CPU và đều phải nằm trong `spawn_blocking`:
    // đổi định dạng pixel (~8 MB), nén PNG, rồi base64. Để bất kỳ bước
    // nào chạy thẳng trên luồng async là chặn cả runtime — nghĩa là mọi
    // phiên thoại đang chạy đứng hình trong lúc xử lý một khung full-HD.
    let (width, height) = (frame.width, frame.height);
    let raw_len = frame.data.len();
    let (png_len, b64_data) =
        tokio::task::spawn_blocking(move || -> Result<(usize, String), String> {
            let (w, h, rgb) = crate::vision::capture::frame_to_rgb(&frame);
            let buf = image::RgbImage::from_raw(w, h, rgb)
                .ok_or_else(|| format!("Kich thuoc RGB khong khop {}x{}", w, h))?;
            let mut out = std::io::Cursor::new(Vec::new());
            buf.write_to(&mut out, image::ImageFormat::Png)
                .map_err(|e| format!("Ma hoa PNG that bai: {}", e))?;
            let png = out.into_inner();
            let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
            Ok((png.len(), b64))
        })
        .await
        .map_err(|e| format!("Join error: {}", e))??;

    Ok(json!({
        "width": width,
        "height": height,
        // "png" — KHÔNG còn là tên biến thể PixelFormat như bản trước.
        // Client cũ đọc trường này để biết cách bóc pixel; nay `data`
        // là một file PNG hoàn chỉnh, giải bằng bộ giải ảnh thông thường.
        "format": "png",
        "data": b64_data,
        // Để đo được mức lợi mà không phải đoán.
        "raw_bytes": raw_len,
        "png_bytes": png_len,
    }))
}

async fn add_region(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let region: ScreenRegion =
        serde_json::from_value(payload).map_err(|e| format!("Invalid region payload: {}", e))?;
    let mut vision = state.vision.lock().await;
    vision.add_region(region)?;
    Ok(json!({ "success": true }))
}

async fn remove_region(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let id = payload["id"]
        .as_str()
        .ok_or_else(|| "Missing 'id' in payload".to_string())?;
    let mut vision = state.vision.lock().await;
    vision.remove_region(id)?;
    Ok(json!({ "success": true }))
}

async fn get_changed_regions(state: Arc<AppState>) -> Result<Value, String> {
    let (capturer, last_frame, regions, color_tolerance) = {
        let vision = state.vision.lock().await;
        (
            vision.capturer(),
            vision.last_frame(),
            vision.regions(),
            vision.color_tolerance(),
        )
    };

    let (current_frame, results) =
        tokio::task::spawn_blocking(move || -> Result<(Frame, Vec<RegionDiffResult>), String> {
            let current_frame = capturer.capture().map_err(|e| e.to_string())?;
            let prev_frame = match &last_frame {
                Some(f) => f,
                None => {
                    let baseline = regions
                        .iter()
                        .map(|r| RegionDiffResult {
                            region_id: r.id.clone(),
                            name: r.name.clone(),
                            difference: 1.0,
                            is_changed: true,
                        })
                        .collect();
                    return Ok((current_frame, baseline));
                }
            };

            let mut results = Vec::with_capacity(regions.len());
            for region in &regions {
                let res =
                    DiffEngine::diff_region(prev_frame, &current_frame, region, color_tolerance)?;
                results.push(res);
            }
            Ok((current_frame, results))
        })
        .await
        .map_err(|e| format!("Join error: {}", e))??;

    {
        let mut vision = state.vision.lock().await;
        vision.update_last_frame(current_frame);
    }

    serde_json::to_value(results).map_err(|e| e.to_string())
}

async fn set_config(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let config: VisionConfig =
        serde_json::from_value(payload).map_err(|e| format!("Invalid config payload: {}", e))?;
    let mut vision = state.vision.lock().await;
    vision.set_config(config);
    Ok(json!({ "success": true }))
}

/// RAII guard for visual slot mutual exclusion and automatic cooldown release.
pub struct VisualSlotGuard<'a>(&'a crate::governor::VisualGovernor);

impl<'a> Drop for VisualSlotGuard<'a> {
    fn drop(&mut self) {
        self.0.release_visual_slot();
    }
}

/// Tên biến môi trường đặt trần token sinh riêng cho `vision:ask` (K62 / TK E).
pub const VISION_MAX_TOKENS_ENV: &str = "LIVA_VISION_MAX_TOKENS";
/// Trần mặc định cho `vision:ask`, khớp `RESERVE_FOR_COMPLETION` (512) của `answer_with_image`.
pub const DEFAULT_VISION_MAX_TOKENS: usize = 512;
/// Giới hạn cứng trên cho `vision:ask` (không vượt ngân sách nội bộ của lõi đa phương thức).
pub const MAX_VISION_TOKENS_HARD_CAP: usize = 512;
const MAX_VISION_QUESTION_BYTES: usize = 8 * 1024;
const MAX_VISION_IMAGE_BASE64_BYTES: usize = 20 * 1024 * 1024;

/// Tính trần token hiệu lực cho `vision:ask` từ payload request (`max_tokens`) và biến môi trường
/// `LIVA_VISION_MAX_TOKENS`. Nếu cả hai đều hợp lệ thì lấy giá trị nhỏ hơn; kẹp trong `[1, 512]`.
fn resolve_vision_max_tokens_from(payload: &Value, env_val: Option<&str>) -> usize {
    let payload_cap = payload["max_tokens"]
        .as_u64()
        .filter(|&n| n > 0)
        .and_then(|n| usize::try_from(n).ok());

    let env_cap = env_val.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "0" {
            return None;
        }
        match trimmed.parse::<usize>() {
            Ok(n) if n > 0 => Some(n),
            _ => {
                tracing::warn!(
                    "{VISION_MAX_TOKENS_ENV}='{trimmed}' không phải số nguyên dương — bỏ qua, dùng mặc định {DEFAULT_VISION_MAX_TOKENS}"
                );
                None
            }
        }
    });

    let effective = match (payload_cap, env_cap) {
        (Some(req), Some(env)) => req.min(env),
        (Some(req), None) => req,
        (None, Some(env)) => env,
        (None, None) => DEFAULT_VISION_MAX_TOKENS,
    };
    effective.clamp(1, MAX_VISION_TOKENS_HARD_CAP)
}

fn resolve_vision_max_tokens(payload: &Value) -> usize {
    let env_val = std::env::var(VISION_MAX_TOKENS_ENV).ok();
    resolve_vision_max_tokens_from(payload, env_val.as_deref())
}

/// Bộ đếm trần token hiển thị cho `vision:ask` đi qua callback của `answer_with_image`.
///
/// Mỗi mảnh hiển thị khác rỗng đã được nối vào `text` trước khi gọi callback; khi đạt
/// `limit`, `on_piece` đánh dấu `truncated = true` và trả `false` để `answer_with_image`
/// dừng ngay vòng giải mã mà không sinh thêm token nào nữa.
struct VisionTokenBudget {
    limit: usize,
    emitted: usize,
    truncated: bool,
}

impl VisionTokenBudget {
    fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            emitted: 0,
            truncated: false,
        }
    }

    fn on_piece(&mut self, piece: &str) -> bool {
        if piece.is_empty() {
            return true;
        }
        self.emitted += 1;
        if self.emitted >= self.limit {
            self.truncated = true;
            return false;
        }
        true
    }

    #[cfg(test)]
    fn stop_reason(&self) -> &'static str {
        if self.truncated {
            "max_tokens"
        } else {
            "end_of_turn"
        }
    }
}

/// N2-T7 / K281: Hợp nhất lý do dừng từ lõi `answer_with_image` (`StopReason`)
/// và cờ cắt hiển thị `VisionTokenBudget`: chỉ cần một trong hai chạm trần token
/// thì báo `"max_tokens"`, đồng thời bảo toàn `"byte_limit"` / `"callback_stopped"`
/// thay vì gán cứng `"end_of_turn"`.
fn resolve_vision_stop_reason(
    engine_stop: crate::llm::engine::StopReason,
    budget_truncated: bool,
) -> &'static str {
    use crate::llm::engine::StopReason;
    if budget_truncated || engine_stop == StopReason::MaxTokens {
        "max_tokens"
    } else {
        match engine_stop {
            StopReason::EndOfTurn => "end_of_turn",
            StopReason::MaxTokens => "max_tokens",
            StopReason::CallbackStopped => "callback_stopped",
            StopReason::ByteLimit => "byte_limit",
        }
    }
}

/// Hỏi-đáp đa phương thức trên một ảnh, bằng lõi VL hợp nhất (Qwen3-VL / Gemma 4).
/// Nguồn ảnh: `image` base64 (png/jpg) nếu có, không thì chụp màn hình chính.
async fn ask(state: Arc<AppState>, payload: Value) -> Result<Value, String> {
    let question = payload["question"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Trên màn hình đang hiển thị gì? Mô tả ngắn gọn bằng tiếng Việt.")
        .to_string();
    if question.len() > MAX_VISION_QUESTION_BYTES {
        return Err(format!(
            "'question' vượt giới hạn kích thước ({MAX_VISION_QUESTION_BYTES} byte)"
        ));
    }

    let image_b64 = match payload.get("image") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| "Invalid 'image': expected base64 string".to_string())?;
            if s.len() > MAX_VISION_IMAGE_BASE64_BYTES {
                return Err(format!(
                    "'image' vượt giới hạn kích thước ({MAX_VISION_IMAGE_BASE64_BYTES} byte)"
                ));
            }
            Some(s.to_string())
        }
    };

    let temperature = match payload.get("temperature") {
        None | Some(Value::Null) => 0.7_f32,
        Some(v) => {
            let t = v
                .as_f64()
                .ok_or_else(|| "Invalid 'temperature': expected finite number".to_string())?;
            if !t.is_finite() || !(0.0..=2.0).contains(&t) {
                return Err("Invalid 'temperature': must be finite in [0.0, 2.0]".to_string());
            }
            t as f32
        }
    };

    let top_p = match payload.get("top_p") {
        None | Some(Value::Null) => 0.8_f32,
        Some(v) => {
            let p = v
                .as_f64()
                .ok_or_else(|| "Invalid 'top_p': expected finite number".to_string())?;
            if !p.is_finite() || p <= 0.0 || p > 1.0 {
                return Err("Invalid 'top_p': must be finite in (0.0, 1.0]".to_string());
            }
            p as f32
        }
    };

    let max_tokens = resolve_vision_max_tokens(&payload);

    let gov = state.visual_governor();
    gov.acquire_visual_slot();
    let _slot_guard = VisualSlotGuard(&gov);

    // Ảnh phải thật sự tới được model qua `answer_with_image` (mmproj). Một prompt
    // chữ "Vision query: …" gửi cho actor thì model không hề nhìn thấy màn hình.
    let router = state.llm.require_router()?;
    let (output, stop_reason) = tokio::task::spawn_blocking(
        move || -> Result<(crate::llm::CompletionOutput, &'static str), String> {
            use base64::Engine as _;
            let mut llm_manager = router.blocking_lock();
            let mut budget = VisionTokenBudget::new(max_tokens);
            let output = if let Some(b64) = image_b64 {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64.as_bytes())
                    .map_err(|e| format!("Invalid base64 image: {}", e))?;
                // N27: lượt thị giác xoá KV chuỗi chính; chụp trước, khôi phục sau.
                // N2-T7 / K281: truyền trần token request vào `answer_with_image` để
                // vòng giải mã tự dừng và trả `StopReason::MaxTokens`.
                let res = llm_manager.with_kv_snapshot(|m| {
                    m.request_max_tokens = Some(max_tokens);
                    m.answer_with_image(
                        &question,
                        crate::llm::engine::VisionImage::Encoded(&bytes),
                        temperature,
                        top_p,
                        |piece| budget.on_piece(piece),
                    )
                });
                llm_manager.request_max_tokens = None;
                res?
            } else {
                // Context-aware capture with SIMD Diff ROI & 720p co-scale fallback.
                let (width, height, rgb, patch_opt) =
                    crate::vision::capture::capture_for_vision_with_meta()?;
                if let Some(ref patch) = patch_opt {
                    tracing::debug!(
                        "vision:ask captured ROI patch: raw={:?}, padded={:?}, co_scaled={}, area_ratio={:.2}%",
                        patch.raw_bounding_box,
                        patch.padded_bounding_box,
                        patch.is_co_scaled,
                        patch.area_ratio * 100.0
                    );
                }
                let res = llm_manager.with_kv_snapshot(|m| {
                    m.request_max_tokens = Some(max_tokens);
                    m.answer_with_image(
                        &question,
                        crate::llm::engine::VisionImage::Rgb {
                            width,
                            height,
                            data: &rgb,
                        },
                        temperature,
                        top_p,
                        |piece| budget.on_piece(piece),
                    )
                });
                llm_manager.request_max_tokens = None;
                res?
            };
            let stop_reason = resolve_vision_stop_reason(output.stop_reason.clone(), budget.truncated);
            Ok((output, stop_reason))
        },
    )
    .await
    .map_err(|e| format!("Blocking task panicked: {}", e))??;

    Ok(json!({
        "text": output.text,
        "stop_reason": stop_reason,
        "max_tokens": max_tokens,
        "usage": {
            "prompt_tokens": output.prompt_tokens,
            "completion_tokens": output.completion_tokens
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vision_max_tokens_mac_dinh_va_uu_tien_min_payload_env() {
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({}), None),
            DEFAULT_VISION_MAX_TOKENS
        );
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": 96 }), None),
            96
        );
        assert_eq!(resolve_vision_max_tokens_from(&json!({}), Some("128")), 128);
        // Cả payload lẫn env đều đặt -> lấy min để không vượt bất kỳ trần nào
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": 200 }), Some("64")),
            64
        );
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": 48 }), Some("128")),
            48
        );
        // Giá trị 0 / âm / chuỗi rác bị bỏ qua; vượt trần cứng bị kẹp về MAX_VISION_TOKENS_HARD_CAP
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": 0 }), Some("0")),
            DEFAULT_VISION_MAX_TOKENS
        );
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": -5 }), Some("abc")),
            DEFAULT_VISION_MAX_TOKENS
        );
        assert_eq!(
            resolve_vision_max_tokens_from(&json!({ "max_tokens": 9999 }), Some("2048")),
            MAX_VISION_TOKENS_HARD_CAP
        );
    }

    #[test]
    fn vision_token_budget_dung_dung_tran_va_dat_stop_reason_max_tokens() {
        let mut budget = VisionTokenBudget::new(4);
        let pieces = ["Một", "", " hai", " ba", " bốn", " năm", " sáu"];
        let mut collected = String::new();
        for piece in pieces {
            collected.push_str(piece);
            if !budget.on_piece(piece) {
                break;
            }
        }
        assert!(budget.truncated, "đạt trần 4 mảnh phải đánh dấu truncated");
        assert_eq!(budget.emitted, 4);
        assert_eq!(budget.stop_reason(), "max_tokens");
        assert_eq!(collected, "Một hai ba bốn");

        // Dưới trần -> không cắt, stop_reason = end_of_turn
        let mut generous = VisionTokenBudget::new(10);
        let mut out = String::new();
        for piece in ["Xin", " chào"] {
            out.push_str(piece);
            assert!(generous.on_piece(piece));
        }
        assert!(!generous.truncated);
        assert_eq!(generous.emitted, 2);
        assert_eq!(generous.stop_reason(), "end_of_turn");
        assert_eq!(out, "Xin chào");
    }

    #[test]
    fn k281_resolve_vision_stop_reason_giu_max_tokens_tu_engine_va_budget() {
        use crate::llm::engine::StopReason;
        assert_eq!(
            resolve_vision_stop_reason(StopReason::MaxTokens, false),
            "max_tokens"
        );
        assert_eq!(
            resolve_vision_stop_reason(StopReason::CallbackStopped, true),
            "max_tokens"
        );
        assert_eq!(
            resolve_vision_stop_reason(StopReason::EndOfTurn, false),
            "end_of_turn"
        );
        assert_eq!(
            resolve_vision_stop_reason(StopReason::CallbackStopped, false),
            "callback_stopped"
        );
        assert_eq!(
            resolve_vision_stop_reason(StopReason::ByteLimit, false),
            "byte_limit"
        );
    }

    #[tokio::test]
    async fn ld02_09_vision_ask_rejects_oversized_image_and_invalid_sampling_before_router() {
        let db = crate::db::DatabasePool::new_in_memory().expect("in-memory db");
        let mock_capturer = Arc::new(crate::vision::capture::MockScreenCapturer::new(
            16,
            16,
            crate::vision::capture::PixelFormat::Rgba,
        ));
        let state = Arc::new(AppState {
            db,
            crypto: crate::crypto::EncryptionEngine::new("00000000000000000000000000000000"),
            stt: tokio::sync::Mutex::new(crate::stt::SttManager::new("nonexistent")),
            tts: tokio::sync::Mutex::new(None),
            tts_player: crate::tts::audio::TtsAudioPlayer::new(None),
            llm: AppState::mock_llm(),
            vad: tokio::sync::Mutex::new(None),
            denoiser: tokio::sync::Mutex::new(None),
            turn_shadow: tokio::sync::Mutex::new(None),
            aec: tokio::sync::Mutex::new(None),
            mcp_server: Arc::new(crate::mcp::server::NativeMcpServer::new("test_vault")),
            embedder: AppState::empty_embedder(),
            vision: tokio::sync::Mutex::new(crate::vision::VisionManager::new(
                mock_capturer,
                crate::vision::VisionConfig::default(),
            )),
            active_recall: Arc::new(crate::active_recall::ActiveRecallManager::new()),
            cua: AppState::mock_cua(),
        });

        let err_img = handle(
            state.clone(),
            "ask",
            json!({ "question": "Đây là gì?", "image": "A".repeat(21 * 1024 * 1024) }),
        )
        .await
        .expect_err("LD02-09: ảnh base64 vượt trần phải bị từ chối trước router");
        assert!(
            err_img.contains("image") || err_img.contains("giới hạn"),
            "LD02-09: lỗi phải nêu giới hạn image, nhận: {err_img}"
        );

        let err_temp = handle(
            state,
            "ask",
            json!({ "question": "Đây là gì?", "temperature": 9.5 }),
        )
        .await
        .expect_err("LD02-09: temperature ngoài biên phải bị từ chối trước router");
        assert!(
            err_temp.contains("temperature"),
            "LD02-09: lỗi phải nêu temperature, nhận: {err_temp}"
        );
    }
}
