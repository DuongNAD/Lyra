//! Cửa sổ nhân vật trên máy nhiều màn hình: liệt kê màn, chuyển màn, báo khi đổi màn.
//!
//! Toạ độ là pixel vật lý như Tauri trả. Riêng macOS, mỗi màn được nhân theo tỉ lệ
//! của chính nó nên muốn so hai màn phải chia lại tỉ lệ. Giao diện nhận `widget:monitor-changed`
//! cho mọi lần đổi màn: từ khay, từ lệnh, do người dùng dời cửa sổ hoặc rút màn.

use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

const WIDGET: &str = "widget";
const MONITOR_CHANGED_EVENT: &str = "widget:monitor-changed";
/// Sai số khi so cửa sổ với vùng làm việc (làm tròn tỉ lệ phóng).
const COVER_TOLERANCE_PX: i64 = 4;
const COVER_POLL: Duration = Duration::from_millis(15);
const COVER_TIMEOUT: Duration = Duration::from_secs(2);
const LOCK_WAIT: Duration = Duration::from_millis(200);
/// macOS: tao nhân toạ độ điểm toàn cục với tỉ lệ của từng màn (và của cửa sổ, con trỏ).
/// Windows: mọi thứ đã nằm chung một mặt phẳng pixel vật lý.
pub(crate) const PER_MONITOR_SCALE: bool = cfg!(target_os = "macos");

/// Chỉ cho một lần chuyển màn tại một thời điểm; luồng theo dõi cũng nhường khi đang chuyển.
static MOVING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Luồng theo dõi chỉ giữ khoá vài mili giây, nên chờ một chút thay vì bỏ lượt chuyển.
async fn lock_moving() -> Option<tokio::sync::MutexGuard<'static, ()>> {
    tokio::time::timeout(LOCK_WAIT, MOVING.lock()).await.ok()
}

/// Màn hình Lyra đang đứng, theo lần báo gần nhất.
#[derive(Default)]
pub struct CurrentMonitor(Mutex<Option<String>>);

impl CurrentMonitor {
    fn get(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// `true` khi đây là một lần đổi màn thật. Lần ghi đầu tiên chỉ là khởi tạo.
    fn update(&self, id: &str) -> bool {
        let mut current = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_deref() == Some(id) {
            return false;
        }
        current.replace(id.to_string()).is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MonitorInfo {
    id: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Neighbours {
    left: Option<String>,
    right: Option<String>,
    up: Option<String>,
    down: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonitorLayout {
    current: String,
    monitors: Vec<MonitorInfo>,
    neighbours: Neighbours,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

#[derive(Debug, Clone, Serialize)]
pub struct MoveResult {
    moved: bool,
    current: String,
}

/// Màn kề theo hướng cho trước: phải chồng ít nhất 1 px trên cạnh chung. Ưu tiên màn
/// gần nhất, rồi tới màn chồng nhiều nhất. So trong mặt phẳng chung của hệ điều hành.
fn neighbour_index(monitors: &[MonitorInfo], current: usize, to: Direction) -> Option<usize> {
    // (đầu, cuối) theo trục di chuyển và theo trục vuông góc với nó.
    let spans = |m: &MonitorInfo| {
        let (left, top, width, height) = shared_rect(m);
        let (x, y) = ((left, left + width), (top, top + height));
        match to {
            Direction::Left | Direction::Right => (x, y),
            Direction::Up | Direction::Down => (y, x),
        }
    };
    let (along, across) = spans(monitors.get(current)?);
    monitors
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != current)
        .filter_map(|(i, m)| {
            let (a, c) = spans(m);
            let gap = match to {
                Direction::Right | Direction::Down => a.0 - along.1,
                Direction::Left | Direction::Up => along.0 - a.1,
            };
            let overlap = across.1.min(c.1) - across.0.max(c.0);
            (overlap >= 1 && gap > -(a.1 - a.0) / 2).then_some((gap.max(0), -overlap, i))
        })
        .min()
        .map(|(_, _, i)| i)
}

/// Khung `(x, y, rộng, cao)` trong mặt phẳng chung của mọi màn hình.
fn shared_rect(m: &MonitorInfo) -> (i64, i64, i64, i64) {
    let unit = if PER_MONITOR_SCALE { m.scale } else { 1.0 };
    let to = |v: f64| (v / unit).round() as i64;
    (
        to(m.x.into()),
        to(m.y.into()),
        to(m.width.into()),
        to(m.height.into()),
    )
}

/// macOS đặt tên màn theo mã kiểu máy, nên hai màn giống nhau trùng tên: thêm vị trí
/// vào tên để còn phân biệt được khi đổi màn và khi rút một màn.
fn disambiguate(monitors: &mut [MonitorInfo]) {
    let names: Vec<String> = monitors.iter().map(|m| m.id.clone()).collect();
    for m in monitors {
        if names.iter().filter(|name| **name == m.id).count() > 1 {
            m.id = format!("{}@{},{}", m.id, m.x, m.y);
        }
    }
}

/// Đang kéo: chỉ sang màn mà con trỏ thật sự nằm trên đó. Con trỏ ra ngoài cửa sổ chưa
/// đủ, vì cửa sổ chỉ phủ work area nên thanh menu và Dock vẫn thuộc màn đang đứng.
/// `cursor` ở mặt phẳng chung.
fn drag_target(monitors: &[MonitorInfo], current: usize, cursor: (f64, f64)) -> Option<usize> {
    monitors
        .iter()
        .position(|m| {
            let (x, y, width, height) = shared_rect(m);
            (x as f64..(x + width) as f64).contains(&cursor.0)
                && (y as f64..(y + height) as f64).contains(&cursor.1)
        })
        .filter(|i| *i != current)
}

fn cursor_target(window: &tauri::WebviewWindow, s: &Snapshot) -> Result<Option<usize>, String> {
    let at = window.cursor_position().map_err(|e| e.to_string())?;
    // macOS nhân con trỏ theo tỉ lệ màn chính.
    let unit = if PER_MONITOR_SCALE {
        s.infos[s.primary].scale
    } else {
        1.0
    };
    Ok(drag_target(&s.infos, s.current, (at.x / unit, at.y / unit)))
}

fn neighbours(monitors: &[MonitorInfo], current: usize) -> Neighbours {
    let id = |to| neighbour_index(monitors, current, to).map(|i| monitors[i].id.clone());
    Neighbours {
        left: id(Direction::Left),
        right: id(Direction::Right),
        up: id(Direction::Up),
        down: id(Direction::Down),
    }
}

/// Màn kế tiếp theo thứ tự trái → phải, trên → dưới, hết thì quay vòng.
/// `None` khi chỉ có một màn hình.
fn next_index(monitors: &[MonitorInfo], current: usize) -> Option<usize> {
    if monitors.len() < 2 {
        return None;
    }
    let mut order: Vec<usize> = (0..monitors.len()).collect();
    order.sort_by_key(|&i| shared_rect(&monitors[i]));
    let at = order.iter().position(|&i| i == current)?;
    Some(order[(at + 1) % order.len()])
}

/// Cửa sổ `(x, y, rộng, cao)` đã phủ kín vùng làm việc chưa.
fn covers(window: (i32, i32, u32, u32), area: (i32, i32, u32, u32)) -> bool {
    let edges = |(x, y, w, h): (i32, i32, u32, u32)| {
        let (x, y) = (i64::from(x), i64::from(y));
        (x, y, x + i64::from(w), y + i64::from(h))
    };
    let (w, a) = (edges(window), edges(area));
    w.0 <= a.0 + COVER_TOLERANCE_PX
        && w.1 <= a.1 + COVER_TOLERANCE_PX
        && w.2 >= a.2 - COVER_TOLERANCE_PX
        && w.3 >= a.3 - COVER_TOLERANCE_PX
}

fn authorize_widget(window_label: &str, command: &str) -> Result<(), String> {
    if window_label == WIDGET {
        Ok(())
    } else {
        Err(format!(
            "Cửa sổ '{window_label}' không được phép gọi lệnh '{command}'"
        ))
    }
}

/// Ảnh chụp các màn hình; `infos` và `raw` cùng thứ tự.
struct Snapshot {
    raw: Vec<tauri::Monitor>,
    infos: Vec<MonitorInfo>,
    current: usize,
    primary: usize,
}

fn info(m: &tauri::Monitor) -> MonitorInfo {
    let (at, size) = (m.position(), m.size());
    MonitorInfo {
        id: m
            .name()
            .cloned()
            .unwrap_or_else(|| format!("{},{}", at.x, at.y)),
        x: at.x,
        y: at.y,
        width: size.width,
        height: size.height,
        scale: m.scale_factor(),
    }
}

fn widget(handle: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    handle
        .get_webview_window(WIDGET)
        .ok_or_else(|| "Không thấy cửa sổ widget".to_string())
}

fn snapshot(window: &tauri::WebviewWindow) -> Result<Snapshot, String> {
    let raw = window.available_monitors().map_err(|e| e.to_string())?;
    if raw.is_empty() {
        return Err("Hệ điều hành không báo màn hình nào".to_string());
    }
    let mut infos: Vec<MonitorInfo> = raw.iter().map(info).collect();
    disambiguate(&mut infos);
    let find = |m: Option<tauri::Monitor>| {
        m.and_then(|m| {
            raw.iter()
                .position(|other| other.position() == m.position())
        })
    };
    let primary = find(window.primary_monitor().map_err(|e| e.to_string())?).unwrap_or(0);
    let current = find(window.current_monitor().map_err(|e| e.to_string())?).unwrap_or(primary);
    Ok(Snapshot {
        raw,
        infos,
        current,
        primary,
    })
}

fn report(handle: &tauri::AppHandle, id: &str) {
    if handle.state::<CurrentMonitor>().update(id) {
        let payload = serde_json::json!({ "current": id });
        if let Err(e) = handle.emit_to(WIDGET, MONITOR_CHANGED_EVENT, payload) {
            tracing::warn!("[LIVA Tauri] Không báo được đổi màn hình: {e}");
        }
    }
}

/// macOS: không dùng `maximize`. Với cửa sổ không viền, tao phóng nó ra `NSScreen.mainScreen`
/// (màn đang giữ bàn phím) chứ không phải màn cửa sổ đang đứng; và `set_position` vật lý
/// bị đổi theo tỉ lệ của màn CŨ. Vì vậy đặt thẳng khung theo điểm của màn đích.
#[cfg(target_os = "macos")]
fn place(
    window: &tauri::WebviewWindow,
    area: &tauri::PhysicalRect<i32, u32>,
    scale: f64,
) -> tauri::Result<()> {
    window.set_size(area.size.to_logical::<f64>(scale))?;
    window.set_position(area.position.to_logical::<f64>(scale))
}

#[cfg(not(target_os = "macos"))]
fn place(
    window: &tauri::WebviewWindow,
    area: &tauri::PhysicalRect<i32, u32>,
    _scale: f64,
) -> tauri::Result<()> {
    // Cửa sổ đang phóng to thì hệ điều hành bỏ qua `set_position`: phải thu về trước.
    window.unmaximize()?;
    window.set_position(area.position)?;
    window.maximize()
}

/// Đưa cửa sổ sang `target` và chờ tới khi nó phủ kín màn đó. Người gọi giữ khoá `MOVING`.
async fn move_to(
    handle: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    target: &tauri::Monitor,
    id: &str,
) -> Result<String, String> {
    let area = target.work_area();
    place(window, area, target.scale_factor()).map_err(|e| e.to_string())?;

    let area = (
        area.position.x,
        area.position.y,
        area.size.width,
        area.size.height,
    );
    let deadline = tokio::time::Instant::now() + COVER_TIMEOUT;
    loop {
        let at = window.inner_position().map_err(|e| e.to_string())?;
        let size = window.inner_size().map_err(|e| e.to_string())?;
        if covers((at.x, at.y, size.width, size.height), area) {
            report(handle, id);
            return Ok(id.to_string());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "Cửa sổ chưa phủ kín màn hình mới sau {} giây",
                COVER_TIMEOUT.as_secs()
            ));
        }
        tokio::time::sleep(COVER_POLL).await;
    }
}

#[tauri::command]
pub fn widget_monitors(window: tauri::WebviewWindow) -> Result<MonitorLayout, String> {
    authorize_widget(window.label(), "widget_monitors")?;
    let s = snapshot(&window)?;
    Ok(MonitorLayout {
        current: s.infos[s.current].id.clone(),
        neighbours: neighbours(&s.infos, s.current),
        monitors: s.infos,
    })
}

/// Không có màn kề, hoặc đang chuyển dở, thì `moved = false` chứ không phải lỗi.
/// `at_cursor` (đang kéo): đích là màn chứa con trỏ, `direction` không quyết định.
#[tauri::command]
pub async fn widget_move_to_monitor(
    window: tauri::WebviewWindow,
    direction: Direction,
    at_cursor: Option<bool>,
) -> Result<MoveResult, String> {
    authorize_widget(window.label(), "widget_move_to_monitor")?;
    let moving = lock_moving().await;
    let s = snapshot(&window)?;
    let target = if at_cursor == Some(true) {
        cursor_target(&window, &s)?
    } else {
        neighbour_index(&s.infos, s.current, direction)
    };
    match (moving, target) {
        (Some(_guard), Some(i)) => Ok(MoveResult {
            moved: true,
            current: move_to(window.app_handle(), &window, &s.raw[i], &s.infos[i].id).await?,
        }),
        _ => Ok(MoveResult {
            moved: false,
            current: s.infos[s.current].id.clone(),
        }),
    }
}

/// Mục khay "Chuyển Lyra sang màn hình khác".
pub fn move_to_next(handle: &tauri::AppHandle) {
    spawn_move(handle, |s| next_index(&s.infos, s.current));
}

fn spawn_move(handle: &tauri::AppHandle, pick: fn(&Snapshot) -> Option<usize>) {
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let Some(_guard) = lock_moving().await else {
            return;
        };
        let result = async {
            let window = widget(&handle)?;
            let s = snapshot(&window)?;
            match pick(&s) {
                Some(i) => move_to(&handle, &window, &s.raw[i], &s.infos[i].id)
                    .await
                    .map(|_| ()),
                None => Ok(()),
            }
        };
        if let Err(e) = result.await {
            tracing::warn!("[LIVA Tauri] Không chuyển được Lyra sang màn hình khác: {e}");
        }
    });
}

/// Gọi định kỳ từ luồng hit-test: báo khi cửa sổ sang màn khác không qua lệnh của ta,
/// và đưa Lyra về màn chính khi màn đang đứng bị rút.
pub fn watch(handle: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let Ok(guard) = MOVING.try_lock() else {
        return;
    };
    let Ok(s) = snapshot(window) else {
        return;
    };
    let last = handle.state::<CurrentMonitor>().get();
    if last.is_some_and(|id| s.infos.iter().all(|m| m.id != id)) {
        drop(guard);
        spawn_move(handle, |s| Some(s.primary));
    } else {
        report(handle, &s.infos[s.current].id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(id: &str, x: i32, y: i32, width: u32, height: u32) -> MonitorInfo {
        MonitorInfo {
            id: id.to_string(),
            x,
            y,
            width,
            height,
            scale: 1.0,
        }
    }

    #[test]
    fn next_cycles_left_to_right_top_to_bottom_and_wraps() {
        // Màn chính liệt kê trước, màn phụ bên TRÁI có toạ độ âm.
        let row = [
            at("giua", 0, 0, 1920, 1080),
            at("trai", -1920, 0, 1920, 1080),
            at("phai", 1920, 0, 1920, 1080),
        ];
        assert_eq!(next_index(&row, 1), Some(0));
        assert_eq!(next_index(&row, 0), Some(2));
        assert_eq!(next_index(&row, 2), Some(1));
        let stacked = [
            at("duoi", 0, 1080, 1920, 1080),
            at("tren", 0, 0, 1920, 1080),
        ];
        assert_eq!(next_index(&stacked, 1), Some(0));
        assert_eq!(next_index(&stacked, 0), Some(1));
        assert_eq!(next_index(&row[..1], 0), None);
    }

    #[test]
    fn neighbours_need_a_shared_edge() {
        let stacked = [
            at("tren", 0, 0, 1920, 1080),
            at("duoi", 0, 1080, 1920, 1080),
        ];
        assert_eq!(
            neighbours(&stacked, 0),
            Neighbours {
                down: Some("duoi".into()),
                ..Default::default()
            }
        );
        assert_eq!(
            neighbours(&stacked, 1),
            Neighbours {
                up: Some("tren".into()),
                ..Default::default()
            }
        );
        // Chỉ chạm góc: không có màn kề nào.
        let corner = [at("a", 0, 0, 1920, 1080), at("b", 1920, 1080, 1920, 1080)];
        assert_eq!(neighbours(&corner, 0), Neighbours::default());
        // Chồng đúng 1 px trên cạnh phải là đủ.
        let touch = [at("a", 0, 0, 1920, 1080), at("b", 1920, 1079, 1920, 1080)];
        assert_eq!(neighbours(&touch, 0).right.as_deref(), Some("b"));
        assert_eq!(neighbours(&touch, 1).left.as_deref(), Some("a"));
    }

    #[test]
    fn neighbour_prefers_nearest_then_largest_overlap() {
        // Hai màn cùng kề bên phải: chọn màn chồng nhiều hơn.
        let two = [
            at("chinh", 0, 0, 1920, 1080),
            at("it", 1920, -900, 1080, 1100),
            at("nhieu", 1920, 200, 1920, 1080),
        ];
        assert_eq!(neighbour_index(&two, 0, Direction::Right), Some(2));
        // Ba màn một hàng: đi từng màn, không nhảy cóc.
        let row = [
            at("1", 0, 0, 1920, 1080),
            at("3", 3840, 0, 1920, 1080),
            at("2", 1920, 0, 1920, 1080),
        ];
        assert_eq!(neighbour_index(&row, 0, Direction::Right), Some(2));
        assert_eq!(neighbour_index(&row, 1, Direction::Left), Some(2));
        assert_eq!(neighbour_index(&row, 0, Direction::Left), None);
        assert_eq!(neighbour_index(&[], 0, Direction::Left), None);
    }

    /// Toạ độ đúng như tao trả trên macOS: điểm toàn cục nhân tỉ lệ của CHÍNH màn đó.
    #[cfg(target_os = "macos")]
    fn mac(id: &str, x: i32, y: i32, width: u32, height: u32, scale: u32) -> MonitorInfo {
        let s = scale as i32;
        MonitorInfo {
            scale: f64::from(scale),
            ..at(id, x * s, y * s, width * scale, height * scale)
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn retina_next_to_a_1x_screen_still_has_neighbours() {
        // MacBook 2x làm màn chính, màn ngoài 1x bên phải.
        let row = [
            mac("retina", 0, 0, 1512, 982, 2),
            mac("ngoai", 1512, 0, 1920, 1080, 1),
        ];
        assert_eq!(neighbours(&row, 0).right.as_deref(), Some("ngoai"));
        assert_eq!(neighbours(&row, 1).left.as_deref(), Some("retina"));
        // Màn ngoài 1x nằm DƯỚI màn Retina, lệch sang trái.
        let stacked = [
            mac("retina", 0, 0, 1512, 982, 2),
            mac("ngoai", -200, 982, 1920, 1080, 1),
        ];
        assert_eq!(neighbours(&stacked, 0).down.as_deref(), Some("ngoai"));
        assert_eq!(neighbours(&stacked, 1).up.as_deref(), Some("retina"));
        // Màn ngoài là màn chính, Retina bên phải và thấp hơn.
        let lower = [
            mac("ngoai", 0, 0, 1920, 1080, 1),
            mac("retina", 1920, 600, 1512, 982, 2),
        ];
        assert_eq!(neighbours(&lower, 0).right.as_deref(), Some("retina"));
        assert_eq!(neighbours(&lower, 1).left.as_deref(), Some("ngoai"));
    }

    #[test]
    fn drag_moves_only_when_the_cursor_is_on_another_screen() {
        // Cửa sổ chỉ phủ work area: thanh menu và Dock vẫn thuộc màn đang đứng.
        let row = [
            at("a", 0, 0, 1920, 1080),
            at("b", 1920, 0, 1920, 1080),
            at("tren", 0, -1080, 1920, 1080),
        ];
        assert_eq!(drag_target(&row, 0, (900.0, 5.0)), None, "thanh menu");
        assert_eq!(drag_target(&row, 0, (900.0, 1075.0)), None, "Dock");
        assert_eq!(drag_target(&row, 0, (1919.5, 500.0)), None);
        assert_eq!(drag_target(&row, 0, (1920.0, 500.0)), Some(1));
        assert_eq!(drag_target(&row, 0, (900.0, -1.0)), Some(2));
        assert_eq!(drag_target(&row, 0, (-5.0, 500.0)), None, "ngoài mọi màn");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn drag_target_uses_the_shared_point_plane() {
        let row = [
            mac("retina", 0, 0, 1512, 982, 2),
            mac("ngoai", 1512, 0, 1920, 1080, 1),
        ];
        assert_eq!(drag_target(&row, 0, (1500.0, 500.0)), None);
        assert_eq!(drag_target(&row, 0, (1600.0, 500.0)), Some(1));
    }

    #[test]
    fn twin_monitors_get_distinct_ids() {
        let mut twins = [
            at("Monitor #1", 0, 0, 1920, 1080),
            at("Monitor #1", 1920, 0, 1920, 1080),
            at("khac", -1920, 0, 1920, 1080),
        ];
        disambiguate(&mut twins);
        assert_ne!(twins[0].id, twins[1].id);
        assert_eq!(twins[2].id, "khac");
    }

    #[test]
    fn covers_needs_the_whole_work_area() {
        let area = (0, 1080, 1920, 1020);
        assert!(covers((0, 1080, 1920, 1080), area));
        assert!(covers((2, 1082, 1916, 1016), area));
        // Còn ở màn cũ, hoặc đã sang nhưng chưa phóng to.
        assert!(!covers((0, 0, 1920, 1080), area));
        assert!(!covers((0, 1080, 1280, 720), area));
    }

    #[test]
    fn current_monitor_reports_only_real_changes() {
        let state = CurrentMonitor::default();
        assert!(!state.update("a"), "lần đầu chỉ là khởi tạo");
        assert!(!state.update("a"));
        assert!(state.update("b"));
        assert_eq!(state.get().as_deref(), Some("b"));
    }

    #[test]
    fn only_widget_may_call_and_directions_are_lowercase() {
        assert!(authorize_widget("widget", "widget_monitors").is_ok());
        for label in ["dashboard", "setup", ""] {
            assert!(authorize_widget(label, "widget_monitors").is_err());
        }
        let parse = |s: &str| serde_json::from_str::<Direction>(s).ok();
        assert_eq!(parse("\"left\""), Some(Direction::Left));
        assert_eq!(parse("\"right\""), Some(Direction::Right));
        assert_eq!(parse("\"up\""), Some(Direction::Up));
        assert_eq!(parse("\"down\""), Some(Direction::Down));
        assert_eq!(parse("\"north\""), None);
    }

    #[test]
    fn layout_serializes_the_shape_the_widget_reads() {
        let monitors = vec![at("a", 0, 0, 1920, 1080)];
        let layout = MonitorLayout {
            current: "a".into(),
            neighbours: neighbours(&monitors, 0),
            monitors,
        };
        assert_eq!(
            serde_json::to_value(layout).unwrap(),
            serde_json::json!({
                "current": "a",
                "monitors": [{ "id": "a", "x": 0, "y": 0, "width": 1920, "height": 1080, "scale": 1.0 }],
                "neighbours": { "left": null, "right": null, "up": null, "down": null }
            })
        );
    }
}
