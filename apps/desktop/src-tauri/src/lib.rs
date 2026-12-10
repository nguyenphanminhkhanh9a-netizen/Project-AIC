pub mod sidecar;

use serde::{Deserialize, Serialize};
use sidecar::{SidecarConnectionInfo, SidecarManager, SidecarStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindow, WindowEvent};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayState {
    pub visible: bool,
    pub always_on_top: bool,
    pub click_through: bool,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            visible: false,
            always_on_top: true,
            click_through: false,
        }
    }
}

fn get_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("overlay")
        .ok_or_else(|| "Không tìm thấy cửa sổ Character Overlay.".to_string())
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
fn get_sidecar_connection(
    manager: tauri::State<'_, Arc<SidecarManager>>,
) -> Result<SidecarConnectionInfo, String> {
    manager.get_connection()
}

#[tauri::command]
fn get_sidecar_status(manager: tauri::State<'_, Arc<SidecarManager>>) -> SidecarStatus {
    manager.get_status()
}

#[tauri::command]
fn restart_sidecar(
    manager: tauri::State<'_, Arc<SidecarManager>>,
) -> Result<SidecarConnectionInfo, String> {
    manager.restart()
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
    apply_overlay_flags(&overlay, &guard)?;
    overlay
        .show()
        .map_err(|err| format!("Không thể hiển thị Overlay: {}", err))?;
    // Do NOT call overlay.set_focus() — avoid stealing focus from user's active app.
    guard.visible = true;
    let _ = app.emit("overlay-state-changed", &*guard);
    Ok(guard.clone())
}

fn should_auto_show_overlay_on_minimize(
    was_minimized: bool,
    is_minimized: bool,
    overlay_visible: bool,
) -> bool {
    !was_minimized && is_minimized && !overlay_visible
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

fn should_auto_hide_overlay_on_restore(
    was_minimized: bool,
    is_minimized: bool,
    overlay_visible: bool,
) -> bool {
    was_minimized && !is_minimized && overlay_visible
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar_manager = Arc::new(SidecarManager::new());
    let overlay_state = Arc::new(Mutex::new(OverlayState::default()));
    let app_exiting = Arc::new(AtomicBool::new(false));
    let main_was_minimized = Arc::new(AtomicBool::new(false));
    let setup_manager = Arc::clone(&sidecar_manager);
    let event_manager = Arc::clone(&sidecar_manager);
    let window_overlay_state = Arc::clone(&overlay_state);
    let window_app_exiting = Arc::clone(&app_exiting);
    let exit_app_flag = Arc::clone(&app_exiting);

    let app = tauri::Builder::default()
        .manage(sidecar_manager)
        .manage(overlay_state)
        .setup(move |_app| {
            // Single shared Python sidecar for both Main Window and Character Overlay.
            // Non-fatal on startup error so Main Window opens with a diagnostic banner.
            let _ = setup_manager.start();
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
                        let overlay_visible = window_overlay_state
                            .lock()
                            .map(|g| g.visible)
                            .unwrap_or(false);
                        if !window_app_exiting.load(Ordering::SeqCst) {
                            if should_auto_show_overlay_on_minimize(
                                prev_minimized,
                                is_minimized,
                                overlay_visible,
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
            set_overlay_click_through
        ])
        .build(tauri::generate_context!())
        .expect("error while building Project AIC desktop application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            exit_app_flag.store(true, Ordering::SeqCst);
            event_manager.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        should_auto_hide_overlay_on_restore, should_auto_show_overlay_on_minimize, OverlayState,
    };

    #[test]
    fn overlay_default_state_disables_click_through_and_enables_always_on_top() {
        let state = OverlayState::default();
        assert!(!state.visible);
        assert!(state.always_on_top);
        assert!(!state.click_through);
    }

    #[test]
    fn auto_show_overlay_triggers_only_on_unminimized_to_minimized_when_hidden() {
        assert!(should_auto_show_overlay_on_minimize(false, true, false));
        assert!(!should_auto_show_overlay_on_minimize(false, true, true));
        assert!(!should_auto_show_overlay_on_minimize(true, true, false));
        assert!(!should_auto_show_overlay_on_minimize(true, false, false));
        assert!(!should_auto_show_overlay_on_minimize(false, false, false));
    }

    #[test]
    fn auto_hide_overlay_triggers_only_on_minimized_to_restored_when_visible() {
        assert!(should_auto_hide_overlay_on_restore(true, false, true));
        assert!(!should_auto_hide_overlay_on_restore(true, false, false));
        assert!(!should_auto_hide_overlay_on_restore(false, false, true));
        assert!(!should_auto_hide_overlay_on_restore(true, true, true));
        assert!(!should_auto_hide_overlay_on_restore(false, true, true));
    }
}
