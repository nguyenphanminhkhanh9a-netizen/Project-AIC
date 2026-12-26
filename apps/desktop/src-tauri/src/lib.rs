pub mod audio_device;
pub mod native_voice;
pub mod sidecar;
pub mod updater;

use audio_device::{
    detect_default_audio_input_mute, detect_default_audio_output_route, load_audio_prefs,
    save_audio_prefs, AudioInputMuteInfo, AudioOutputRouteInfo, AudioRouteWatcher,
    AudioVoicePreferences,
};
use native_voice::{NativeVoiceManager, NativeVoiceStatus};
use serde::{Deserialize, Serialize};
use sidecar::{SidecarConnectionInfo, SidecarManager, SidecarStatus};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Monitor, RunEvent, WebviewWindow,
    WindowEvent,
};
use updater::{AppUpdateStatus, AppUpdaterManager};

const DEFAULT_OVERLAY_WIDTH: f64 = 420.0;
const DEFAULT_OVERLAY_HEIGHT: f64 = 640.0;
const MIN_OVERLAY_WIDTH: f64 = 220.0;
const MAX_OVERLAY_WIDTH: f64 = 640.0;
const MIN_OVERLAY_HEIGHT: f64 = 320.0;
const MAX_OVERLAY_HEIGHT: f64 = 920.0;
const MIN_VISIBLE_STICKER_PX: f64 = 96.0;
const DISMISS_WINDOW_SIZE: f64 = 136.0;
const DISMISS_BOTTOM_OFFSET: f64 = 156.0;
const DISMISS_RADIUS_PX: f64 = 96.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayState {
    pub visible: bool,
    pub always_on_top: bool,
    pub click_through: bool,
    pub auto_show_on_minimize: bool,
    pub width: f64,
    pub height: f64,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            visible: false,
            always_on_top: true,
            click_through: false,
            auto_show_on_minimize: true,
            width: DEFAULT_OVERLAY_WIDTH,
            height: DEFAULT_OVERLAY_HEIGHT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct OverlayPreferences {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: f64,
    pub height: f64,
    pub auto_show_on_minimize: bool,
}

impl Default for OverlayPreferences {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: DEFAULT_OVERLAY_WIDTH,
            height: DEFAULT_OVERLAY_HEIGHT,
            auto_show_on_minimize: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DismissHoverPayload {
    hovered: bool,
}

#[derive(Debug, Default)]
struct OverlayDragContext {
    pre_drag_x: f64,
    pre_drag_y: f64,
    width: f64,
    height: f64,
    dismiss_center_x: f64,
    dismiss_center_y: f64,
    last_hovered: bool,
}

fn clamp_overlay_size(width: f64, height: f64) -> (f64, f64) {
    let safe_w = if width.is_finite() {
        width.clamp(MIN_OVERLAY_WIDTH, MAX_OVERLAY_WIDTH)
    } else {
        DEFAULT_OVERLAY_WIDTH
    };
    let safe_h = if height.is_finite() {
        height.clamp(MIN_OVERLAY_HEIGHT, MAX_OVERLAY_HEIGHT)
    } else {
        DEFAULT_OVERLAY_HEIGHT
    };
    (safe_w, safe_h)
}

#[allow(clippy::too_many_arguments)]
fn clamp_position_to_monitor(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    mon_x: f64,
    mon_y: f64,
    mon_w: f64,
    mon_h: f64,
) -> (f64, f64) {
    let safe_w = if w.is_finite() && w > 0.0 {
        w
    } else {
        DEFAULT_OVERLAY_WIDTH
    };
    let safe_h = if h.is_finite() && h > 0.0 {
        h
    } else {
        DEFAULT_OVERLAY_HEIGHT
    };
    let visible_x = MIN_VISIBLE_STICKER_PX.min(safe_w).min(mon_w);
    let visible_y = MIN_VISIBLE_STICKER_PX.min(safe_h).min(mon_h);

    let min_x = mon_x - safe_w + visible_x;
    let max_x = mon_x + mon_w - visible_x;
    let min_y = mon_y - safe_h + visible_y;
    let max_y = mon_y + mon_h - visible_y;

    let safe_x = if x.is_finite() { x } else { mon_x };
    let safe_y = if y.is_finite() { y } else { mon_y };

    (
        safe_x.clamp(min_x, max_x.max(min_x)),
        safe_y.clamp(min_y, max_y.max(min_y)),
    )
}

fn is_inside_dismiss_zone(
    sticker_center_x: f64,
    sticker_center_y: f64,
    zone_center_x: f64,
    zone_center_y: f64,
    radius_px: f64,
) -> bool {
    if !sticker_center_x.is_finite()
        || !sticker_center_y.is_finite()
        || !zone_center_x.is_finite()
        || !zone_center_y.is_finite()
        || !radius_px.is_finite()
        || radius_px <= 0.0
    {
        return false;
    }
    let dx = sticker_center_x - zone_center_x;
    let dy = sticker_center_y - zone_center_y;
    (dx * dx + dy * dy) <= (radius_px * radius_px)
}

fn should_auto_show_overlay_on_minimize(
    was_minimized: bool,
    is_minimized: bool,
    overlay_visible: bool,
    auto_show_enabled: bool,
) -> bool {
    auto_show_enabled && !was_minimized && is_minimized && !overlay_visible
}

fn should_auto_hide_overlay_on_restore(
    was_minimized: bool,
    is_minimized: bool,
    overlay_visible: bool,
) -> bool {
    was_minimized && !is_minimized && overlay_visible
}

fn overlay_prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("overlay_prefs.json"))
}

fn load_overlay_prefs(app: &AppHandle) -> OverlayPreferences {
    let Some(path) = overlay_prefs_path(app) else {
        return OverlayPreferences::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return OverlayPreferences::default();
    };
    let mut parsed: OverlayPreferences = serde_json::from_str(&raw).unwrap_or_default();
    let (w, h) = clamp_overlay_size(parsed.width, parsed.height);
    parsed.width = w;
    parsed.height = h;
    parsed
}

fn save_overlay_prefs(app: &AppHandle, prefs: &OverlayPreferences) {
    let Some(path) = overlay_prefs_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(path, serialized);
    }
}

fn monitor_logical_bounds(monitor: &Monitor) -> (f64, f64, f64, f64) {
    let scale = monitor.scale_factor();
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pos = monitor.position().to_logical::<f64>(safe_scale);
    let size = monitor.size().to_logical::<f64>(safe_scale);
    (pos.x, pos.y, size.width, size.height)
}

fn resolve_monitor_for_overlay(overlay: &WebviewWindow) -> (f64, f64, f64, f64) {
    if let Ok(Some(mon)) = overlay.current_monitor() {
        return monitor_logical_bounds(&mon);
    }
    if let Ok(Some(mon)) = overlay.primary_monitor() {
        return monitor_logical_bounds(&mon);
    }
    (0.0, 0.0, 1920.0, 1080.0)
}

fn position_is_on_any_monitor(overlay: &WebviewWindow, x: f64, y: f64, w: f64, h: f64) -> bool {
    let Ok(monitors) = overlay.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    monitors.iter().any(|mon| {
        let (mx, my, mw, mh) = monitor_logical_bounds(mon);
        let visible_x = MIN_VISIBLE_STICKER_PX.min(w).min(mw);
        let visible_y = MIN_VISIBLE_STICKER_PX.min(h).min(mh);
        x + w >= mx + visible_x
            && x <= mx + mw - visible_x
            && y + h >= my + visible_y
            && y <= my + mh - visible_y
    })
}

fn default_sticker_position(mon_x: f64, mon_y: f64, mon_w: f64, mon_h: f64, w: f64, h: f64) -> (f64, f64) {
    let x = mon_x + (mon_w - w - 24.0).max(0.0);
    let y = mon_y + (mon_h - h - 48.0).max(0.0);
    clamp_position_to_monitor(x, y, w, h, mon_x, mon_y, mon_w, mon_h)
}

fn get_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("overlay")
        .ok_or_else(|| "Không tìm thấy cửa sổ Character Overlay.".to_string())
}

fn get_overlay_geometry(overlay: &WebviewWindow, state: &OverlayState) -> OverlayGeometry {
    let scale = overlay.scale_factor().unwrap_or(1.0);
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pos = overlay
        .outer_position()
        .map(|p| p.to_logical::<f64>(safe_scale))
        .unwrap_or(LogicalPosition::new(0.0, 0.0));
    let size = overlay
        .outer_size()
        .map(|s| s.to_logical::<f64>(safe_scale))
        .unwrap_or(LogicalSize::new(state.width, state.height));
    let (w, h) = clamp_overlay_size(size.width, size.height);
    OverlayGeometry {
        x: pos.x,
        y: pos.y,
        width: w,
        height: h,
    }
}

fn apply_overlay_flags(overlay: &WebviewWindow, state: &OverlayState) -> Result<(), String> {
    overlay
        .set_always_on_top(state.always_on_top)
        .map_err(|err| format!("Không thể cập nhật Always on Top cho Overlay: {}", err))?;
    overlay
        .set_ignore_cursor_events(state.click_through)
        .map_err(|err| format!("Không thể cập nhật chế độ xuyên chuột cho Overlay: {}", err))?;
    Ok(())
}

#[tauri::command]
async fn get_sidecar_connection(
    manager: tauri::State<'_, Arc<SidecarManager>>,
) -> Result<SidecarConnectionInfo, String> {
    let manager_arc = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || {
        manager_arc.wait_for_connection(std::time::Duration::from_secs(25))
    })
    .await
    .map_err(|err| format!("Lỗi luồng chờ sidecar: {}", err))?
}

#[tauri::command]
fn get_sidecar_status(manager: tauri::State<'_, Arc<SidecarManager>>) -> SidecarStatus {
    manager.get_status()
}

#[tauri::command]
async fn restart_sidecar(
    manager: tauri::State<'_, Arc<SidecarManager>>,
) -> Result<SidecarConnectionInfo, String> {
    let manager_arc = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || manager_arc.restart())
        .await
        .map_err(|err| format!("Lỗi luồng khởi động lại sidecar: {}", err))?
}

#[tauri::command]
fn get_overlay_state(state: tauri::State<'_, Arc<Mutex<OverlayState>>>) -> Result<OverlayState, String> {
    state
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Overlay state lock poisoned".to_string())
}

fn show_overlay_internal(
    app: &AppHandle,
    state: &Arc<Mutex<OverlayState>>,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(app)?;
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    let (w, h) = clamp_overlay_size(guard.width, guard.height);
    guard.width = w;
    guard.height = h;
    let _ = overlay.set_size(LogicalSize::new(w, h));
    apply_overlay_flags(&overlay, &guard)?;
    overlay
        .show()
        .map_err(|err| format!("Không thể hiển thị Overlay: {}", err))?;
    // Do NOT call overlay.set_focus() — avoid stealing focus from user's active app.
    guard.visible = true;
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

fn hide_overlay_internal(
    app: &AppHandle,
    state: &Arc<Mutex<OverlayState>>,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(app)?;
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    overlay
        .hide()
        .map_err(|err| format!("Không thể ẩn Overlay: {}", err))?;
    guard.visible = false;
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

#[tauri::command]
fn show_overlay(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
) -> Result<OverlayState, String> {
    show_overlay_internal(&app, state.inner())
}

#[tauri::command]
fn hide_overlay(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
) -> Result<OverlayState, String> {
    hide_overlay_internal(&app, state.inner())
}

#[tauri::command]
fn toggle_overlay(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(&app)?;
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    if guard.visible {
        overlay
            .hide()
            .map_err(|err| format!("Không thể ẩn Overlay: {}", err))?;
        guard.visible = false;
    } else {
        let (w, h) = clamp_overlay_size(guard.width, guard.height);
        guard.width = w;
        guard.height = h;
        let _ = overlay.set_size(LogicalSize::new(w, h));
        apply_overlay_flags(&overlay, &guard)?;
        overlay
            .show()
            .map_err(|err| format!("Không thể hiển thị Overlay: {}", err))?;
        guard.visible = true;
    }
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

#[tauri::command]
fn focus_main_window(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
) -> Result<(), String> {
    let main_window = app
        .get_webview_window("main")
        .ok_or_else(|| "Không tìm thấy Cửa sổ Chính.".to_string())?;
    main_window
        .unminimize()
        .map_err(|err| format!("Không thể khôi phục Cửa sổ Chính: {}", err))?;
    main_window
        .show()
        .map_err(|err| format!("Không thể hiển thị Cửa sổ Chính: {}", err))?;
    main_window
        .set_focus()
        .map_err(|err| format!("Không thể chuyển focus về Cửa sổ Chính: {}", err))?;
    let _ = hide_overlay_internal(&app, state.inner());
    Ok(())
}

#[tauri::command]
fn set_overlay_always_on_top(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    enabled: bool,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(&app)?;
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    guard.always_on_top = enabled;
    overlay
        .set_always_on_top(enabled)
        .map_err(|err| format!("Không thể cập nhật Always on Top: {}", err))?;
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

#[tauri::command]
fn set_overlay_click_through(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    enabled: bool,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(&app)?;
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    guard.click_through = enabled;
    overlay
        .set_ignore_cursor_events(enabled)
        .map_err(|err| format!("Không thể cập nhật xuyên chuột: {}", err))?;
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

#[tauri::command]
fn begin_overlay_drag(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    drag_ctx: tauri::State<'_, Arc<Mutex<OverlayDragContext>>>,
) -> Result<OverlayGeometry, String> {
    let overlay = get_overlay_window(&app)?;
    let state_snapshot = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?
        .clone();
    let geometry = get_overlay_geometry(&overlay, &state_snapshot);
    let (mon_x, mon_y, mon_w, mon_h) = resolve_monitor_for_overlay(&overlay);
    let dismiss_x = mon_x + (mon_w - DISMISS_WINDOW_SIZE) / 2.0;
    let dismiss_y = mon_y + mon_h - DISMISS_BOTTOM_OFFSET;
    let dismiss_cx = dismiss_x + DISMISS_WINDOW_SIZE / 2.0;
    let dismiss_cy = dismiss_y + DISMISS_WINDOW_SIZE / 2.0;

    if let Ok(mut ctx) = drag_ctx.lock() {
        ctx.pre_drag_x = geometry.x;
        ctx.pre_drag_y = geometry.y;
        ctx.width = geometry.width;
        ctx.height = geometry.height;
        ctx.dismiss_center_x = dismiss_cx;
        ctx.dismiss_center_y = dismiss_cy;
        ctx.last_hovered = false;
    }

    if let Some(dismiss_win) = app.get_webview_window("overlay-dismiss") {
        let _ = dismiss_win.set_position(LogicalPosition::new(dismiss_x, dismiss_y));
        let _ = dismiss_win.set_ignore_cursor_events(true);
        let _ = app.emit("overlay-dismiss-hover", DismissHoverPayload { hovered: false });
        let _ = dismiss_win.show();
    }

    Ok(geometry)
}

#[tauri::command]
fn update_overlay_drag(
    app: AppHandle,
    drag_ctx: tauri::State<'_, Arc<Mutex<OverlayDragContext>>>,
    x: f64,
    y: f64,
) -> Result<bool, String> {
    let overlay = get_overlay_window(&app)?;
    if x.is_finite() && y.is_finite() {
        overlay
            .set_position(LogicalPosition::new(x, y))
            .map_err(|err| format!("Không thể di chuyển Overlay: {}", err))?;
    }

    let mut hovered = false;
    let mut emit_change = false;
    if let Ok(mut ctx) = drag_ctx.lock() {
        let sticker_cx = x + ctx.width / 2.0;
        let sticker_cy = y + ctx.height / 2.0;
        hovered = is_inside_dismiss_zone(
            sticker_cx,
            sticker_cy,
            ctx.dismiss_center_x,
            ctx.dismiss_center_y,
            DISMISS_RADIUS_PX,
        );
        if hovered != ctx.last_hovered {
            ctx.last_hovered = hovered;
            emit_change = true;
        }
    }

    if emit_change {
        let _ = app.emit("overlay-dismiss-hover", DismissHoverPayload { hovered });
    }

    Ok(hovered)
}

#[tauri::command]
fn finish_overlay_drag(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    drag_ctx: tauri::State<'_, Arc<Mutex<OverlayDragContext>>>,
    x: f64,
    y: f64,
) -> Result<OverlayState, String> {
    if let Some(dismiss_win) = app.get_webview_window("overlay-dismiss") {
        let _ = dismiss_win.hide();
    }
    let _ = app.emit("overlay-dismiss-hover", DismissHoverPayload { hovered: false });

    let (pre_x, pre_y, width, height, dismiss_cx, dismiss_cy) = drag_ctx
        .lock()
        .map(|ctx| {
            (
                ctx.pre_drag_x,
                ctx.pre_drag_y,
                ctx.width,
                ctx.height,
                ctx.dismiss_center_x,
                ctx.dismiss_center_y,
            )
        })
        .unwrap_or((x, y, DEFAULT_OVERLAY_WIDTH, DEFAULT_OVERLAY_HEIGHT, 0.0, 0.0));

    let sticker_cx = x + width / 2.0;
    let sticker_cy = y + height / 2.0;
    let in_dismiss =
        is_inside_dismiss_zone(sticker_cx, sticker_cy, dismiss_cx, dismiss_cy, DISMISS_RADIUS_PX);

    let overlay = get_overlay_window(&app)?;
    if in_dismiss {
        let next_state = hide_overlay_internal(&app, state.inner())?;
        let _ = overlay.set_position(LogicalPosition::new(pre_x, pre_y));
        return Ok(next_state);
    }

    let (mon_x, mon_y, mon_w, mon_h) = resolve_monitor_for_overlay(&overlay);
    let (clamped_x, clamped_y) =
        clamp_position_to_monitor(x, y, width, height, mon_x, mon_y, mon_w, mon_h);
    let _ = overlay.set_position(LogicalPosition::new(clamped_x, clamped_y));

    let mut prefs = load_overlay_prefs(&app);
    prefs.x = Some(clamped_x);
    prefs.y = Some(clamped_y);
    save_overlay_prefs(&app, &prefs);

    state
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Overlay state lock poisoned".to_string())
}

#[tauri::command]
fn set_overlay_size(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    width: f64,
    height: f64,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(&app)?;
    let (clamped_w, clamped_h) = clamp_overlay_size(width, height);
    overlay
        .set_size(LogicalSize::new(clamped_w, clamped_h))
        .map_err(|err| format!("Không thể đổi kích cỡ Sticker Overlay: {}", err))?;

    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    guard.width = clamped_w;
    guard.height = clamped_h;
    let _ = app.emit("overlay-state-changed", &*guard);

    let mut prefs = load_overlay_prefs(&app);
    prefs.width = clamped_w;
    prefs.height = clamped_h;
    save_overlay_prefs(&app, &prefs);

    Ok(guard.clone())
}

#[tauri::command]
fn set_overlay_auto_show(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
    enabled: bool,
) -> Result<OverlayState, String> {
    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    guard.auto_show_on_minimize = enabled;
    let _ = app.emit("overlay-state-changed", &*guard);

    let mut prefs = load_overlay_prefs(&app);
    prefs.auto_show_on_minimize = enabled;
    save_overlay_prefs(&app, &prefs);

    Ok(guard.clone())
}

#[tauri::command]
fn reset_overlay_geometry(
    app: AppHandle,
    state: tauri::State<'_, Arc<Mutex<OverlayState>>>,
) -> Result<OverlayState, String> {
    let overlay = get_overlay_window(&app)?;
    let (w, h) = (DEFAULT_OVERLAY_WIDTH, DEFAULT_OVERLAY_HEIGHT);
    let _ = overlay.set_size(LogicalSize::new(w, h));

    let (mon_x, mon_y, mon_w, mon_h) = overlay
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| monitor_logical_bounds(&m))
        .unwrap_or_else(|| resolve_monitor_for_overlay(&overlay));
    let (default_x, default_y) = default_sticker_position(mon_x, mon_y, mon_w, mon_h, w, h);
    let _ = overlay.set_position(LogicalPosition::new(default_x, default_y));

    let mut guard = state
        .lock()
        .map_err(|_| "Overlay state lock poisoned".to_string())?;
    guard.width = w;
    guard.height = h;
    let _ = app.emit("overlay-state-changed", &*guard);

    let mut prefs = load_overlay_prefs(&app);
    prefs.x = Some(default_x);
    prefs.y = Some(default_y);
    prefs.width = w;
    prefs.height = h;
    save_overlay_prefs(&app, &prefs);

    Ok(guard.clone())
}

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Chỉ Cửa sổ Chính mới được phép điều khiển cập nhật ứng dụng.".to_string());
    }
    Ok(())
}

fn ensure_main_window_for(window: &WebviewWindow, action: &str) -> Result<(), String> {
    if window.label() != "main" {
        return Err(format!("Chỉ Cửa sổ Chính mới được phép {}.", action));
    }
    Ok(())
}

#[tauri::command]
fn start_native_voice_capture(
    app: AppHandle,
    window: WebviewWindow,
    manager: tauri::State<'_, Arc<NativeVoiceManager>>,
    aec_enabled: bool,
) -> Result<NativeVoiceStatus, String> {
    ensure_main_window_for(&window, "bật thu âm micro native")?;
    manager.start(app, aec_enabled)
}

#[tauri::command]
fn stop_native_voice_capture(
    window: WebviewWindow,
    manager: tauri::State<'_, Arc<NativeVoiceManager>>,
) -> Result<(), String> {
    ensure_main_window_for(&window, "tắt thu âm micro native")?;
    manager.stop();
    Ok(())
}

#[tauri::command]
fn set_native_voice_aec_enabled(
    window: WebviewWindow,
    manager: tauri::State<'_, Arc<NativeVoiceManager>>,
    enabled: bool,
) -> Result<NativeVoiceStatus, String> {
    ensure_main_window_for(&window, "đổi chế độ khử vọng AEC3")?;
    Ok(manager.set_aec_enabled(enabled))
}

#[tauri::command]
fn get_native_voice_status(
    manager: tauri::State<'_, Arc<NativeVoiceManager>>,
) -> NativeVoiceStatus {
    manager.get_status()
}

#[tauri::command]
fn get_app_update_status(
    window: WebviewWindow,
    updater: tauri::State<'_, Arc<AppUpdaterManager>>,
) -> Result<AppUpdateStatus, String> {
    ensure_main_window(&window)?;
    updater.get_status()
}

#[tauri::command]
fn set_updater_auto_check(
    app: AppHandle,
    window: WebviewWindow,
    updater: tauri::State<'_, Arc<AppUpdaterManager>>,
    enabled: bool,
) -> Result<AppUpdateStatus, String> {
    ensure_main_window(&window)?;
    updater.set_auto_check(&app, enabled)
}

#[tauri::command]
async fn check_for_app_update(
    app: AppHandle,
    window: WebviewWindow,
    updater: tauri::State<'_, Arc<AppUpdaterManager>>,
) -> Result<AppUpdateStatus, String> {
    ensure_main_window(&window)?;
    updater.check_for_update(&app).await
}

#[tauri::command]
async fn download_app_update(
    app: AppHandle,
    window: WebviewWindow,
    updater: tauri::State<'_, Arc<AppUpdaterManager>>,
) -> Result<AppUpdateStatus, String> {
    ensure_main_window(&window)?;
    updater.download_update(&app).await
}

#[tauri::command]
async fn restart_to_apply_update(
    app: AppHandle,
    window: WebviewWindow,
    updater: tauri::State<'_, Arc<AppUpdaterManager>>,
    sidecar_manager: tauri::State<'_, Arc<SidecarManager>>,
    app_exiting: tauri::State<'_, Arc<AtomicBool>>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    updater
        .restart_to_apply_update(&app, sidecar_manager.inner(), app_exiting.inner())
        .await
}

#[tauri::command]
fn get_audio_output_route() -> AudioOutputRouteInfo {
    detect_default_audio_output_route()
}

#[tauri::command]
fn get_audio_input_mute() -> AudioInputMuteInfo {
    detect_default_audio_input_mute()
}

#[tauri::command]
fn get_audio_preferences(
    prefs_state: tauri::State<'_, Arc<Mutex<AudioVoicePreferences>>>,
) -> Result<AudioVoicePreferences, String> {
    prefs_state
        .lock()
        .map(|p| p.clone())
        .map_err(|_| "Audio preferences lock poisoned".to_string())
}

#[tauri::command]
fn set_audio_preferences(
    app: AppHandle,
    window: WebviewWindow,
    prefs_state: tauri::State<'_, Arc<Mutex<AudioVoicePreferences>>>,
    preferences: AudioVoicePreferences,
) -> Result<AudioVoicePreferences, String> {
    ensure_main_window(&window)?;
    let mut guard = prefs_state
        .lock()
        .map_err(|_| "Audio preferences lock poisoned".to_string())?;
    *guard = preferences;
    save_audio_prefs(&app, &guard);
    let _ = app.emit("audio-preferences-changed", &*guard);
    Ok(guard.clone())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar_manager = Arc::new(SidecarManager::new());
    let updater_manager = Arc::new(AppUpdaterManager::new());
    let audio_route_watcher = Arc::new(AudioRouteWatcher::new());
    let native_voice_manager = Arc::new(NativeVoiceManager::new());
    let audio_prefs_state = Arc::new(Mutex::new(AudioVoicePreferences::default()));
    let overlay_state = Arc::new(Mutex::new(OverlayState::default()));
    let overlay_drag_ctx = Arc::new(Mutex::new(OverlayDragContext::default()));
    let app_exiting = Arc::new(AtomicBool::new(false));
    let main_was_minimized = Arc::new(AtomicBool::new(false));
    let setup_manager = Arc::clone(&sidecar_manager);
    let setup_updater = Arc::clone(&updater_manager);
    let setup_audio_watcher = Arc::clone(&audio_route_watcher);
    let setup_audio_prefs = Arc::clone(&audio_prefs_state);
    let setup_overlay_state = Arc::clone(&overlay_state);
    let event_manager = Arc::clone(&sidecar_manager);
    let event_audio_watcher = Arc::clone(&audio_route_watcher);
    let event_native_voice = Arc::clone(&native_voice_manager);
    let window_overlay_state = Arc::clone(&overlay_state);
    let window_app_exiting = Arc::clone(&app_exiting);
    let exit_app_flag = Arc::clone(&app_exiting);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(sidecar_manager)
        .manage(updater_manager)
        .manage(audio_route_watcher)
        .manage(Arc::clone(&native_voice_manager))
        .manage(audio_prefs_state)
        .manage(Arc::clone(&app_exiting))
        .manage(overlay_state)
        .manage(overlay_drag_ctx)
        .setup(move |app| {
            // Single shared Python sidecar for both Main Window and Character Overlay.
            // Starts asynchronously in background so Win32 message loop never freezes.
            setup_manager.start_in_background();
            setup_updater.init_from_app(app.handle());

            let loaded_audio_prefs = load_audio_prefs(app.handle());
            if let Ok(mut guard) = setup_audio_prefs.lock() {
                *guard = loaded_audio_prefs;
            }
            setup_audio_watcher.start(app.handle().clone());

            let prefs = load_overlay_prefs(app.handle());
            if let Ok(mut guard) = setup_overlay_state.lock() {
                guard.width = prefs.width;
                guard.height = prefs.height;
                guard.auto_show_on_minimize = prefs.auto_show_on_minimize;
            }
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.set_size(LogicalSize::new(prefs.width, prefs.height));
                if let (Some(px), Some(py)) = (prefs.x, prefs.y) {
                    if position_is_on_any_monitor(&overlay, px, py, prefs.width, prefs.height) {
                        let _ = overlay.set_position(LogicalPosition::new(px, py));
                    } else {
                        let (mx, my, mw, mh) = resolve_monitor_for_overlay(&overlay);
                        let (dx, dy) = default_sticker_position(
                            mx,
                            my,
                            mw,
                            mh,
                            prefs.width,
                            prefs.height,
                        );
                        let _ = overlay.set_position(LogicalPosition::new(dx, dy));
                    }
                } else {
                    let (mx, my, mw, mh) = resolve_monitor_for_overlay(&overlay);
                    let (dx, dy) =
                        default_sticker_position(mx, my, mw, mh, prefs.width, prefs.height);
                    let _ = overlay.set_position(LogicalPosition::new(dx, dy));
                }
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "overlay" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !window_app_exiting.load(Ordering::SeqCst) {
                        // Closing overlay by user only hides it; never stops or respawns the single backend.
                        api.prevent_close();
                        let _ = window.hide();
                        if let Ok(mut guard) = window_overlay_state.lock() {
                            guard.visible = false;
                            let _ = window.app_handle().emit("overlay-state-changed", &*guard);
                        }
                    }
                }
                return;
            }

            if window.label() == "main" {
                match event {
                    WindowEvent::Resized(_) => {
                        let is_minimized = window.is_minimized().unwrap_or(false);
                        let prev_minimized =
                            main_was_minimized.swap(is_minimized, Ordering::SeqCst);
                        let (overlay_visible, auto_show_enabled) = window_overlay_state
                            .lock()
                            .map(|g| (g.visible, g.auto_show_on_minimize))
                            .unwrap_or((false, true));
                        if !window_app_exiting.load(Ordering::SeqCst) {
                            if should_auto_show_overlay_on_minimize(
                                prev_minimized,
                                is_minimized,
                                overlay_visible,
                                auto_show_enabled,
                            ) {
                                let _ = show_overlay_internal(
                                    window.app_handle(),
                                    &window_overlay_state,
                                );
                            } else if should_auto_hide_overlay_on_restore(
                                prev_minimized,
                                is_minimized,
                                overlay_visible,
                            ) {
                                let _ = hide_overlay_internal(
                                    window.app_handle(),
                                    &window_overlay_state,
                                );
                            }
                        }
                    }
                    WindowEvent::Destroyed => {
                        window_app_exiting.store(true, Ordering::SeqCst);
                        if let Some(overlay) = window.app_handle().get_webview_window("overlay") {
                            let _ = overlay.destroy();
                        }
                        if let Some(dismiss_win) =
                            window.app_handle().get_webview_window("overlay-dismiss")
                        {
                            let _ = dismiss_win.destroy();
                        }
                        if let Some(watcher) = window.try_state::<Arc<AudioRouteWatcher>>() {
                            watcher.shutdown();
                        }
                        if let Some(nv) = window.try_state::<Arc<NativeVoiceManager>>() {
                            nv.shutdown();
                        }
                        if let Some(manager) = window.try_state::<Arc<SidecarManager>>() {
                            manager.shutdown();
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_sidecar_connection,
            get_sidecar_status,
            restart_sidecar,
            get_overlay_state,
            show_overlay,
            hide_overlay,
            toggle_overlay,
            focus_main_window,
            set_overlay_always_on_top,
            set_overlay_click_through,
            begin_overlay_drag,
            update_overlay_drag,
            finish_overlay_drag,
            set_overlay_size,
            set_overlay_auto_show,
            reset_overlay_geometry,
            get_app_update_status,
            set_updater_auto_check,
            check_for_app_update,
            download_app_update,
            restart_to_apply_update,
            get_audio_output_route,
            get_audio_input_mute,
            get_audio_preferences,
            set_audio_preferences,
            start_native_voice_capture,
            stop_native_voice_capture,
            set_native_voice_aec_enabled,
            get_native_voice_status
        ])
        .build(tauri::generate_context!())
        .expect("error while building Project AIC desktop application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            exit_app_flag.store(true, Ordering::SeqCst);
            event_native_voice.shutdown();
            event_audio_watcher.shutdown();
            event_manager.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_overlay_size, clamp_position_to_monitor, is_inside_dismiss_zone,
        should_auto_hide_overlay_on_restore, should_auto_show_overlay_on_minimize,
        OverlayPreferences, OverlayState,
    };

    #[test]
    fn overlay_default_state_disables_click_through_and_enables_always_on_top() {
        let state = OverlayState::default();
        assert!(!state.visible);
        assert!(state.always_on_top);
        assert!(!state.click_through);
        assert!(state.auto_show_on_minimize);
        assert_eq!(state.width, 420.0);
        assert_eq!(state.height, 640.0);
    }

    #[test]
    fn auto_show_overlay_triggers_only_when_enabled_and_minimizing() {
        assert!(should_auto_show_overlay_on_minimize(false, true, false, true));
        assert!(!should_auto_show_overlay_on_minimize(false, true, false, false));
        assert!(!should_auto_show_overlay_on_minimize(false, true, true, true));
        assert!(!should_auto_show_overlay_on_minimize(true, true, false, true));
        assert!(!should_auto_show_overlay_on_minimize(true, false, false, true));
    }

    #[test]
    fn auto_hide_overlay_triggers_only_on_minimized_to_restored_when_visible() {
        assert!(should_auto_hide_overlay_on_restore(true, false, true));
        assert!(!should_auto_hide_overlay_on_restore(true, false, false));
        assert!(!should_auto_hide_overlay_on_restore(false, false, true));
        assert!(!should_auto_hide_overlay_on_restore(true, true, true));
        assert!(!should_auto_hide_overlay_on_restore(false, true, true));
    }

    #[test]
    fn clamp_overlay_size_enforces_bounds_and_handles_non_finite() {
        assert_eq!(clamp_overlay_size(100.0, 200.0), (220.0, 320.0));
        assert_eq!(clamp_overlay_size(900.0, 1200.0), (640.0, 920.0));
        assert_eq!(clamp_overlay_size(350.0, 533.0), (350.0, 533.0));
        assert_eq!(clamp_overlay_size(f64::NAN, f64::INFINITY), (420.0, 640.0));
    }

    #[test]
    fn clamp_position_allows_four_corners_and_recovers_offscreen_monitors() {
        // Flush top-left corner and flush bottom-right corner stay untouched
        assert_eq!(
            clamp_position_to_monitor(0.0, 0.0, 420.0, 640.0, 0.0, 0.0, 1920.0, 1080.0),
            (0.0, 0.0)
        );
        assert_eq!(
            clamp_position_to_monitor(1500.0, 440.0, 420.0, 640.0, 0.0, 0.0, 1920.0, 1080.0),
            (1500.0, 440.0)
        );
        // Far offscreen (e.g., unplugged secondary monitor at x=3000) is clamped back keeping 96px visible
        assert_eq!(
            clamp_position_to_monitor(3000.0, 2000.0, 420.0, 640.0, 0.0, 0.0, 1920.0, 1080.0),
            (1824.0, 984.0)
        );
    }

    #[test]
    fn dismiss_zone_hit_testing_respects_radius() {
        assert!(is_inside_dismiss_zone(960.0, 980.0, 960.0, 992.0, 96.0));
        assert!(is_inside_dismiss_zone(1056.0, 992.0, 960.0, 992.0, 96.0));
        assert!(!is_inside_dismiss_zone(1060.0, 992.0, 960.0, 992.0, 96.0));
        assert!(!is_inside_dismiss_zone(f64::NAN, 992.0, 960.0, 992.0, 96.0));
    }

    #[test]
    fn overlay_preferences_serde_roundtrip_and_defaults() {
        let empty_json = "{}";
        let defaulted: OverlayPreferences = serde_json::from_str(empty_json).unwrap();
        assert_eq!(defaulted, OverlayPreferences::default());

        let custom = OverlayPreferences {
            x: Some(120.5),
            y: Some(80.0),
            width: 360.0,
            height: 548.5,
            auto_show_on_minimize: false,
        };
        let raw = serde_json::to_string(&custom).unwrap();
        let restored: OverlayPreferences = serde_json::from_str(&raw).unwrap();
        assert_eq!(restored, custom);
    }

    #[test]
    fn tauri_conf_main_window_is_maximized_without_fullscreen() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let windows = parsed["app"]["windows"]
            .as_array()
            .expect("app.windows must be an array");
        let main_win = windows
            .iter()
            .find(|w| w.get("label").and_then(|v| v.as_str()) == Some("main"))
            .expect("main window must exist in tauri.conf.json");
        assert_eq!(main_win.get("maximized").and_then(|v| v.as_bool()), Some(true));
        assert_ne!(main_win.get("fullscreen").and_then(|v| v.as_bool()), Some(true));
    }
}
