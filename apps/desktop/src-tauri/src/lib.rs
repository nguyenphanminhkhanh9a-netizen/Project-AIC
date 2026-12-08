pub mod sidecar;

use sidecar::{SidecarConnectionInfo, SidecarManager, SidecarStatus};
use std::sync::Arc;
use tauri::{Manager, RunEvent, WindowEvent};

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar_manager = Arc::new(SidecarManager::new());
    let setup_manager = Arc::clone(&sidecar_manager);
    let event_manager = Arc::clone(&sidecar_manager);

    let app = tauri::Builder::default()
        .manage(sidecar_manager)
        .setup(move |_app| {
            // Non-fatal on startup error so Main Window still opens and surfaces
            // a clear diagnostic banner with a one-click restart action.
            let _ = setup_manager.start();
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                if let Some(manager) = window.try_state::<Arc<SidecarManager>>() {
                    manager.shutdown();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_sidecar_connection,
            get_sidecar_status,
            restart_sidecar
        ])
        .build(tauri::generate_context!())
        .expect("error while building Project AIC desktop application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            event_manager.shutdown();
        }
    });
}
