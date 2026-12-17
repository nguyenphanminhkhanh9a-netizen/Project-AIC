use crate::sidecar::SidecarManager;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const DEFAULT_UPDATER_ENDPOINT: &str =
    "https://github.com/nguyenphanminhkhanh9a-netizen/Project-AIC/releases/latest/download/latest.json";
pub const UPDATER_EVENT_NAME: &str = "app-update-state-changed";
const EMIT_THROTTLE_BYTES: u64 = 128 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AppUpdateLifecycleState {
    Idle,
    Unconfigured,
    Checking,
    UpToDate,
    Available,
    Downloading,
    ReadyToRestart,
    Restarting,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateStatus {
    pub state: AppUpdateLifecycleState,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: u8,
    pub auto_check_on_startup: bool,
    pub signing_configured: bool,
    pub last_checked_at: Option<String>,
    pub message: Option<String>,
    pub error_message: Option<String>,
}

impl Default for AppUpdateStatus {
    fn default() -> Self {
        let signing_configured = resolve_updater_pubkey().is_some();
        Self {
            state: if signing_configured {
                AppUpdateLifecycleState::Idle
            } else {
                AppUpdateLifecycleState::Unconfigured
            },
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            latest_version: None,
            release_notes: None,
            published_at: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: 0,
            auto_check_on_startup: true,
            signing_configured,
            last_checked_at: None,
            message: if signing_configured {
                None
            } else {
                Some(unconfigured_message().to_string())
            },
            error_message: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct UpdaterPreferences {
    pub auto_check_on_startup: bool,
}

impl Default for UpdaterPreferences {
    fn default() -> Self {
        Self {
            auto_check_on_startup: true,
        }
    }
}

struct PendingDownloadedUpdate {
    update: Update,
    verified_bytes: Option<Vec<u8>>,
}

struct InFlightGuard<'a>(&'a AtomicBool);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn unconfigured_message() -> &'static str {
    "Bản phát triển chưa gắn khóa chữ ký phát hành (Signing Public Key). Tính năng tự cập nhật chỉ kích hoạt trên bản phát hành đã ký số ed25519."
}

pub fn validate_updater_endpoint(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Địa chỉ kiểm tra bản cập nhật không được để trống.".to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|err| format!("Địa chỉ máy chủ cập nhật không hợp lệ: {}", err))?;
    let Some(host) = parsed.host_str() else {
        return Err("Địa chỉ máy chủ cập nhật thiếu tên miền hợp lệ.".to_string());
    };
    if host.is_empty() {
        return Err("Địa chỉ máy chủ cập nhật thiếu tên miền hợp lệ.".to_string());
    }

    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            #[cfg(debug_assertions)]
            {
                if host == "127.0.0.1" || host == "localhost" {
                    return Ok(parsed);
                }
                Err("Chỉ cho phép HTTP loopback (127.0.0.1 / localhost) ở chế độ debug.".to_string())
            }
            #[cfg(not(debug_assertions))]
            {
                Err("Bản phát hành bắt buộc sử dụng HTTPS cho máy chủ cập nhật.".to_string())
            }
        }
        _ => Err("Chỉ hỗ trợ giao thức HTTPS cho máy chủ cập nhật.".to_string()),
    }
}

pub fn resolve_updater_endpoint() -> Result<url::Url, String> {
    if let Ok(raw) = std::env::var("AIC_UPDATER_ENDPOINT") {
        if !raw.trim().is_empty() {
            return validate_updater_endpoint(&raw);
        }
    }
    validate_updater_endpoint(DEFAULT_UPDATER_ENDPOINT)
}

pub fn resolve_pubkey_from(compile_time: Option<&str>, runtime: Option<&str>) -> Option<String> {
    if let Some(val) = compile_time {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(val) = runtime {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn resolve_updater_pubkey() -> Option<String> {
    let runtime = std::env::var("AIC_UPDATER_PUBKEY").ok();
    resolve_pubkey_from(option_env!("AIC_UPDATER_PUBKEY"), runtime.as_deref())
}

pub fn compute_download_percent(downloaded: u64, total: Option<u64>) -> u8 {
    let Some(total_bytes) = total else {
        return 0;
    };
    if total_bytes == 0 {
        return 0;
    }
    let scaled = (downloaded.saturating_mul(100)) / total_bytes;
    scaled.min(100) as u8
}

pub fn can_apply_restart(status: &AppUpdateStatus, has_verified_bytes: bool) -> bool {
    status.state == AppUpdateLifecycleState::ReadyToRestart && has_verified_bytes
}

fn format_utc_timestamp_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date from Unix days (Howard Hinnant algorithm)
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, minute, second
    )
}

fn updater_prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("updater_prefs.json"))
}

fn load_updater_prefs(app: &AppHandle) -> UpdaterPreferences {
    let Some(path) = updater_prefs_path(app) else {
        return UpdaterPreferences::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return UpdaterPreferences::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_updater_prefs(app: &AppHandle, prefs: &UpdaterPreferences) {
    let Some(path) = updater_prefs_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(path, serialized);
    }
}

fn emit_status(app: &AppHandle, status: &AppUpdateStatus) {
    let _ = app.emit(UPDATER_EVENT_NAME, status);
}

fn sanitize_updater_error(prefix: &str, err: impl std::fmt::Display) -> String {
    let raw = err.to_string();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        prefix.to_string()
    } else {
        format!("{}: {}", prefix, trimmed)
    }
}

pub struct AppUpdaterManager {
    status: Mutex<AppUpdateStatus>,
    pending_update: tauri::async_runtime::Mutex<Option<PendingDownloadedUpdate>>,
    in_flight: AtomicBool,
}

impl Default for AppUpdaterManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AppUpdaterManager {
    pub fn new() -> Self {
        Self {
            status: Mutex::new(AppUpdateStatus::default()),
            pending_update: tauri::async_runtime::Mutex::new(None),
            in_flight: AtomicBool::new(false),
        }
    }

    pub fn init_from_app(&self, app: &AppHandle) {
        let prefs = load_updater_prefs(app);
        let signing_configured = resolve_updater_pubkey().is_some();
        if let Ok(mut guard) = self.status.lock() {
            guard.auto_check_on_startup = prefs.auto_check_on_startup;
            guard.signing_configured = signing_configured;
            if !signing_configured {
                guard.state = AppUpdateLifecycleState::Unconfigured;
                guard.message = Some(unconfigured_message().to_string());
            } else if guard.state == AppUpdateLifecycleState::Unconfigured {
                guard.state = AppUpdateLifecycleState::Idle;
                guard.message = None;
            }
        }
    }

    pub fn get_status(&self) -> Result<AppUpdateStatus, String> {
        self.status
            .lock()
            .map(|g| g.clone())
            .map_err(|_| "Updater state lock poisoned".to_string())
    }

    pub fn set_auto_check(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<AppUpdateStatus, String> {
        save_updater_prefs(
            app,
            &UpdaterPreferences {
                auto_check_on_startup: enabled,
            },
        );
        let snapshot = {
            let mut guard = self
                .status
                .lock()
                .map_err(|_| "Updater state lock poisoned".to_string())?;
            guard.auto_check_on_startup = enabled;
            guard.clone()
        };
        emit_status(app, &snapshot);
        Ok(snapshot)
    }

    fn try_acquire_in_flight(&self) -> Result<InFlightGuard<'_>, String> {
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("Đang có một tiến trình kiểm tra hoặc tải bản cập nhật.".to_string());
        }
        Ok(InFlightGuard(&self.in_flight))
    }

    fn update_status<F>(&self, app: &AppHandle, mutate: F) -> Result<AppUpdateStatus, String>
    where
        F: FnOnce(&mut AppUpdateStatus),
    {
        let snapshot = {
            let mut guard = self
                .status
                .lock()
                .map_err(|_| "Updater state lock poisoned".to_string())?;
            mutate(&mut guard);
            guard.clone()
        };
        emit_status(app, &snapshot);
        Ok(snapshot)
    }

    pub async fn check_for_update(&self, app: &AppHandle) -> Result<AppUpdateStatus, String> {
        let _guard = self.try_acquire_in_flight()?;

        let Some(pubkey) = resolve_updater_pubkey() else {
            {
                let mut pending = self.pending_update.lock().await;
                *pending = None;
            }
            return self.update_status(app, |st| {
                st.state = AppUpdateLifecycleState::Unconfigured;
                st.signing_configured = false;
                st.latest_version = None;
                st.release_notes = None;
                st.published_at = None;
                st.downloaded_bytes = 0;
                st.total_bytes = None;
                st.percent = 0;
                st.message = Some(unconfigured_message().to_string());
                st.error_message = None;
            });
        };

        let endpoint = match resolve_updater_endpoint() {
            Ok(url) => url,
            Err(err_msg) => {
                return self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Error;
                    st.signing_configured = true;
                    st.error_message = Some(err_msg);
                    st.message = None;
                });
            }
        };

        self.update_status(app, |st| {
            st.state = AppUpdateLifecycleState::Checking;
            st.signing_configured = true;
            st.error_message = None;
            st.message = Some("Đang kiểm tra bản cập nhật mới…".to_string());
        })?;

        let builder = match app.updater_builder().endpoints(vec![endpoint]) {
            Ok(b) => b.pubkey(pubkey),
            Err(err) => {
                let msg = sanitize_updater_error("Không thể cấu hình máy chủ cập nhật", err);
                return self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Error;
                    st.error_message = Some(msg);
                    st.message = None;
                });
            }
        };

        let updater = match builder.build() {
            Ok(u) => u,
            Err(err) => {
                let msg = sanitize_updater_error("Không thể khởi tạo bộ cập nhật", err);
                return self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Error;
                    st.error_message = Some(msg);
                    st.message = None;
                });
            }
        };

        let checked_at = format_utc_timestamp_now();
        match updater.check().await {
            Ok(Some(update)) => {
                let latest_ver = update.version.clone();
                let notes = update.body.clone();
                let published = update.date.as_ref().map(|d| d.to_string());
                {
                    let mut pending = self.pending_update.lock().await;
                    *pending = Some(PendingDownloadedUpdate {
                        update,
                        verified_bytes: None,
                    });
                }
                self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Available;
                    st.latest_version = Some(latest_ver.clone());
                    st.release_notes = notes;
                    st.published_at = published;
                    st.downloaded_bytes = 0;
                    st.total_bytes = None;
                    st.percent = 0;
                    st.last_checked_at = Some(checked_at);
                    st.error_message = None;
                    st.message = Some(format!("Đã có phiên bản mới v{}.", latest_ver));
                })
            }
            Ok(None) => {
                {
                    let mut pending = self.pending_update.lock().await;
                    *pending = None;
                }
                self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::UpToDate;
                    st.latest_version = None;
                    st.release_notes = None;
                    st.published_at = None;
                    st.downloaded_bytes = 0;
                    st.total_bytes = None;
                    st.percent = 0;
                    st.last_checked_at = Some(checked_at);
                    st.error_message = None;
                    st.message = Some("Bạn đang sử dụng phiên bản mới nhất.".to_string());
                })
            }
            Err(err) => {
                let msg = sanitize_updater_error("Không thể kiểm tra bản cập nhật", err);
                self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Error;
                    st.last_checked_at = Some(checked_at);
                    st.error_message = Some(msg);
                    st.message = None;
                })
            }
        }
    }

    pub async fn download_update(&self, app: &AppHandle) -> Result<AppUpdateStatus, String> {
        let _guard = self.try_acquire_in_flight()?;

        let update = {
            let pending = self.pending_update.lock().await;
            let Some(entry) = pending.as_ref() else {
                return Err(
                    "Chưa có bản cập nhật nào sẵn sàng để tải. Hãy kiểm tra bản cập nhật trước."
                        .to_string(),
                );
            };
            if entry.verified_bytes.is_some() {
                return self.get_status();
            }
            entry.update.clone()
        };

        self.update_status(app, |st| {
            st.state = AppUpdateLifecycleState::Downloading;
            st.downloaded_bytes = 0;
            st.total_bytes = None;
            st.percent = 0;
            st.error_message = None;
            st.message = Some("Đang tải bản cập nhật và xác thực chữ ký số…".to_string());
        })?;

        let downloaded_acc = Mutex::new(0_u64);
        let last_emit_bytes = Mutex::new(0_u64);
        let last_emit_percent = Mutex::new(0_u8);

        let download_result = update
            .download(
                |chunk_len, content_len| {
                    let total_downloaded = {
                        let Ok(mut acc) = downloaded_acc.lock() else {
                            return;
                        };
                        *acc = acc.saturating_add(chunk_len as u64);
                        *acc
                    };
                    let pct = compute_download_percent(total_downloaded, content_len);
                    let should_emit = {
                        let Ok(mut prev_bytes) = last_emit_bytes.lock() else {
                            return;
                        };
                        let Ok(mut prev_pct) = last_emit_percent.lock() else {
                            return;
                        };
                        if pct != *prev_pct
                            || total_downloaded.saturating_sub(*prev_bytes) >= EMIT_THROTTLE_BYTES
                        {
                            *prev_bytes = total_downloaded;
                            *prev_pct = pct;
                            true
                        } else {
                            false
                        }
                    };
                    if should_emit {
                        let _ = self.update_status(app, |st| {
                            st.state = AppUpdateLifecycleState::Downloading;
                            st.downloaded_bytes = total_downloaded;
                            st.total_bytes = content_len;
                            st.percent = pct;
                        });
                    }
                },
                || {},
            )
            .await;

        match download_result {
            Ok(bytes) => {
                let final_len = bytes.len() as u64;
                {
                    let mut pending = self.pending_update.lock().await;
                    if let Some(entry) = pending.as_mut() {
                        entry.verified_bytes = Some(bytes);
                    } else {
                        *pending = Some(PendingDownloadedUpdate {
                            update,
                            verified_bytes: Some(bytes),
                        });
                    }
                }
                self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::ReadyToRestart;
                    st.downloaded_bytes = final_len;
                    st.total_bytes = Some(final_len);
                    st.percent = 100;
                    st.error_message = None;
                    st.message = Some(
                        "Đã tải và xác thực chữ ký số ed25519 thành công. Sẵn sàng khởi động lại để cập nhật."
                            .to_string(),
                    );
                })
            }
            Err(err) => {
                {
                    let mut pending = self.pending_update.lock().await;
                    if let Some(entry) = pending.as_mut() {
                        entry.verified_bytes = None;
                    }
                }
                let msg = sanitize_updater_error(
                    "Không thể tải hoặc xác thực chữ ký bản cập nhật",
                    err,
                );
                self.update_status(app, |st| {
                    st.state = AppUpdateLifecycleState::Error;
                    st.downloaded_bytes = 0;
                    st.percent = 0;
                    st.error_message = Some(msg);
                    st.message = None;
                })
            }
        }
    }

    pub async fn restart_to_apply_update(
        &self,
        app: &AppHandle,
        sidecar_manager: &Arc<SidecarManager>,
        app_exiting: &Arc<AtomicBool>,
    ) -> Result<(), String> {
        let _guard = self.try_acquire_in_flight()?;

        let current_status = self.get_status()?;
        let (update, verified_bytes) = {
            let mut pending = self.pending_update.lock().await;
            let has_bytes = pending
                .as_ref()
                .and_then(|p| p.verified_bytes.as_ref())
                .is_some_and(|b| !b.is_empty());
            if !can_apply_restart(&current_status, has_bytes) {
                return Err(
                    "Bản cập nhật chưa được tải và xác thực đầy đủ để khởi động lại.".to_string(),
                );
            }
            let taken = pending
                .take()
                .ok_or_else(|| "Không tìm thấy gói cập nhật đã xác thực.".to_string())?;
            let bytes = taken
                .verified_bytes
                .ok_or_else(|| "Thiếu dữ liệu bản cập nhật đã xác thực.".to_string())?;
            (taken.update, bytes)
        };

        self.update_status(app, |st| {
            st.state = AppUpdateLifecycleState::Restarting;
            st.error_message = None;
            st.message = Some("Đang đóng tiến trình nền và khởi động lại để cập nhật…".to_string());
        })?;

        app_exiting.store(true, Ordering::SeqCst);
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay.destroy();
        }
        if let Some(dismiss_win) = app.get_webview_window("overlay-dismiss") {
            let _ = dismiss_win.destroy();
        }
        sidecar_manager.shutdown();

        if let Err(err) = update.install(&verified_bytes) {
            app_exiting.store(false, Ordering::SeqCst);
            let _ = sidecar_manager.start();
            let msg = sanitize_updater_error("Cài đặt bản cập nhật thất bại", err);
            {
                let mut pending = self.pending_update.lock().await;
                *pending = Some(PendingDownloadedUpdate {
                    update,
                    verified_bytes: None,
                });
            }
            let _ = self.update_status(app, |st| {
                st.state = AppUpdateLifecycleState::Error;
                st.error_message = Some(msg.clone());
                st.message = None;
            });
            return Err(msg);
        }

        app.restart();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        can_apply_restart, compute_download_percent, resolve_pubkey_from,
        validate_updater_endpoint, AppUpdateLifecycleState, AppUpdateStatus,
        DEFAULT_UPDATER_ENDPOINT, UpdaterPreferences,
    };

    #[test]
    fn updater_status_defaults_and_serde_camel_case() {
        let status = AppUpdateStatus::default();
        let json_val = serde_json::to_value(&status).expect("serialize AppUpdateStatus");
        assert!(json_val.get("currentVersion").is_some());
        assert!(json_val.get("autoCheckOnStartup").is_some());
        assert!(json_val.get("signingConfigured").is_some());
        assert!(json_val.get("downloadedBytes").is_some());
        assert!(json_val.get("latestVersion").is_some());
        assert!(json_val.get("releaseNotes").is_some());
        assert!(json_val.get("lastCheckedAt").is_some());
        assert_eq!(
            json_val.get("autoCheckOnStartup").and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    #[test]
    fn updater_preferences_roundtrip_and_default_enabled() {
        let defaulted: UpdaterPreferences = serde_json::from_str("{}").unwrap();
        assert_eq!(defaulted, UpdaterPreferences::default());
        assert!(defaulted.auto_check_on_startup);

        let custom = UpdaterPreferences {
            auto_check_on_startup: false,
        };
        let encoded = serde_json::to_string(&custom).unwrap();
        let decoded: UpdaterPreferences = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, custom);
    }

    #[test]
    fn validate_updater_endpoint_enforces_https_and_rejects_untrusted_http() {
        let ok_https = validate_updater_endpoint(DEFAULT_UPDATER_ENDPOINT);
        assert!(ok_https.is_ok());

        let bad_http = validate_updater_endpoint("http://evil.example/latest.json");
        assert!(bad_http.is_err());

        let bad_empty = validate_updater_endpoint("   ");
        assert!(bad_empty.is_err());

        let bad_syntax = validate_updater_endpoint("not-a-valid-url");
        assert!(bad_syntax.is_err());
    }

    #[test]
    fn compute_download_percent_clamps_and_handles_zero_total() {
        assert_eq!(compute_download_percent(0, Some(1000)), 0);
        assert_eq!(compute_download_percent(500, Some(1000)), 50);
        assert_eq!(compute_download_percent(1000, Some(1000)), 100);
        assert_eq!(compute_download_percent(1500, Some(1000)), 100);
        assert_eq!(compute_download_percent(500, None), 0);
        assert_eq!(compute_download_percent(500, Some(0)), 0);
    }

    #[test]
    fn can_apply_restart_requires_ready_state_and_verified_bytes() {
        let mut status = AppUpdateStatus {
            state: AppUpdateLifecycleState::ReadyToRestart,
            ..AppUpdateStatus::default()
        };
        assert!(can_apply_restart(&status, true));
        assert!(!can_apply_restart(&status, false));

        for blocked_state in [
            AppUpdateLifecycleState::Idle,
            AppUpdateLifecycleState::Unconfigured,
            AppUpdateLifecycleState::Checking,
            AppUpdateLifecycleState::UpToDate,
            AppUpdateLifecycleState::Available,
            AppUpdateLifecycleState::Downloading,
            AppUpdateLifecycleState::Restarting,
            AppUpdateLifecycleState::Error,
        ] {
            status.state = blocked_state;
            assert!(!can_apply_restart(&status, true));
            assert!(!can_apply_restart(&status, false));
        }
    }

    #[test]
    fn resolve_pubkey_trims_and_fails_closed_on_empty() {
        assert_eq!(resolve_pubkey_from(None, None), None);
        assert_eq!(resolve_pubkey_from(Some("   "), Some("\t\n")), None);
        assert_eq!(
            resolve_pubkey_from(None, Some("  dW50cnVzdGVkIGNvbW1lbnQ=  ")),
            Some("dW50cnVzdGVkIGNvbW1lbnQ=".to_string())
        );
        assert_eq!(
            resolve_pubkey_from(Some("compile-key"), Some("runtime-key")),
            Some("compile-key".to_string())
        );
    }

    #[test]
    fn tauri_conf_updater_plugin_block_deserializes_cleanly() {
        let raw = include_str!("../tauri.conf.json");
        let root: serde_json::Value = serde_json::from_str(raw).expect("parse tauri.conf.json");
        let updater_val = root
            .get("plugins")
            .and_then(|p| p.get("updater"))
            .expect("tauri.conf.json must define plugins.updater")
            .clone();
        let cfg: tauri_plugin_updater::Config = serde_json::from_value(updater_val)
            .expect("plugins.updater must deserialize into tauri_plugin_updater::Config");
        assert!(cfg.pubkey.trim().is_empty());
        assert!(cfg
            .endpoints
            .iter()
            .any(|u| u.as_str() == DEFAULT_UPDATER_ENDPOINT));
    }
}
