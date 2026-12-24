//! Bộ đồ nhân vật đang mặc trên cốc.
//!
//! Hồ sơ Chromium của kiosk nằm trong RAM nên trang quên bộ đang mặc mỗi lần mở lại. Cầu nối giữ hộ
//! xuống đĩa và gửi lại (`outfit_memory`) khi trang nối vào. Cầu không biết có những bộ nào: danh sách
//! nằm trong tủ đồ của trang, nên bộ lạ do trang tự bỏ qua.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use tracing::warn;

use crate::store::BridgeStore;

/// Trang khai tên này trong `?caps=` khi biết thay đồ và nhớ bộ đang mặc.
pub const CAPABILITY_OUTFIT: &str = "outfit_v1";

const MAX_CHARACTERS: usize = 16;
const MAX_ID_CHARS: usize = 64;

/// Nhân vật → id bộ đang mặc.
pub type OutfitSelection = BTreeMap<String, String>;

pub(crate) struct OutfitMemory {
    store: BridgeStore,
    worn: Mutex<OutfitSelection>,
}

impl OutfitMemory {
    /// Tệp hỏng thì coi như chưa nhớ bộ nào: nhân vật mặc đồ gốc, cầu nối vẫn chạy.
    pub(crate) fn load(store: BridgeStore) -> Self {
        let worn = store
            .load_outfit_selection()
            .map_err(|err| warn!(error = %err, "không đọc được bộ đồ đã nhớ; mặc đồ gốc"))
            .unwrap_or_default();
        Self {
            store,
            worn: Mutex::new(if is_valid(&worn) {
                worn
            } else {
                OutfitSelection::new()
            }),
        }
    }

    pub(crate) fn selection(&self) -> OutfitSelection {
        self.worn.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Nhớ lựa chọn mới trang gửi lên. Bộ không đổi thì không ghi đĩa (thẻ SD).
    pub(crate) async fn remember(self: &Arc<Self>, selection: OutfitSelection) {
        if !is_valid(&selection) {
            warn!("bỏ qua lựa chọn bộ đồ sai khuôn từ trang cốc");
            return;
        }
        let memory = Arc::clone(self);
        let saved = tokio::task::spawn_blocking(move || {
            let mut worn = memory.worn.lock().unwrap_or_else(|p| p.into_inner());
            if *worn == selection {
                return Ok(());
            }
            *worn = selection;
            memory.store.save_outfit_selection(&worn)
        })
        .await;
        if let Ok(Err(err)) = saved {
            warn!(error = %err, "không lưu được bộ đồ đang mặc; khởi động lại sẽ quên");
        }
    }
}

fn is_valid(selection: &OutfitSelection) -> bool {
    let is_id = |s: &str| {
        !s.trim().is_empty() && s.chars().count() <= MAX_ID_CHARS && !s.contains(char::is_control)
    };
    selection.len() <= MAX_CHARACTERS && selection.iter().all(|(who, id)| is_id(who) && is_id(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wearing(id: &str) -> OutfitSelection {
        OutfitSelection::from([("lyra".to_string(), id.to_string())])
    }

    #[tokio::test]
    async fn remembers_across_restart_and_ignores_bad_input() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BridgeStore::new(dir.path().to_path_buf());
        let memory = Arc::new(OutfitMemory::load(store.clone()));
        assert!(memory.selection().is_empty());

        memory.remember(wearing("cy-noel")).await;
        assert_eq!(
            OutfitMemory::load(store.clone()).selection(),
            wearing("cy-noel")
        );

        memory.remember(wearing("")).await;
        memory
            .remember(wearing(&"x".repeat(MAX_ID_CHARS + 1)))
            .await;
        memory.remember(wearing("cy\nnoel")).await;
        assert_eq!(memory.selection(), wearing("cy-noel"));

        // Về đồ gốc: lựa chọn rỗng cũng phải được nhớ.
        memory.remember(OutfitSelection::new()).await;
        assert!(OutfitMemory::load(store).selection().is_empty());
    }

    #[test]
    fn broken_file_means_default_outfit() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("outfit_state.json"), "{hỏng").expect("write");
        let store = BridgeStore::new(dir.path().to_path_buf());
        assert!(OutfitMemory::load(store).selection().is_empty());
    }
}
