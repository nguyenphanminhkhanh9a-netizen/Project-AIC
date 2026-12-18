use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::AppHandle;
#[cfg(target_os = "windows")]
use tauri::Emitter;
use tauri::Manager;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioOutputRouteKind {
    Headphone,
    Speaker,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputRouteInfo {
    pub route: AudioOutputRouteKind,
    pub device_name: Option<String>,
    pub form_factor: Option<u32>,
    pub source: String,
}

impl AudioOutputRouteInfo {
    pub fn fallback() -> Self {
        Self {
            route: AudioOutputRouteKind::Unknown,
            device_name: None,
            form_factor: None,
            source: "fallback".to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum AudioOutputModePref {
    #[default]
    Auto,
    Headphone,
    Speaker,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum MusicMicDuckModePref {
    #[default]
    Auto,
    AlwaysDuck,
    KeepFull,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct AudioVoicePreferences {
    pub output_mode: AudioOutputModePref,
    pub smart_barge_in_enabled: bool,
    pub music_duck_mode: MusicMicDuckModePref,
}

impl Default for AudioVoicePreferences {
    fn default() -> Self {
        Self {
            output_mode: AudioOutputModePref::Auto,
            smart_barge_in_enabled: true,
            music_duck_mode: MusicMicDuckModePref::Auto,
        }
    }
}

const HEADPHONE_SUBSTRING_KEYWORDS: &[&str] = &[
    "headphone",
    "headset",
    "earbud",
    "earphone",
    "airpod",
    "in-ear",
    "hands-free",
    "tai nghe",
];

const HEADPHONE_WORD_KEYWORDS: &[&str] = &["iem", "tws", "buds"];

const SPEAKER_SUBSTRING_KEYWORDS: &[&str] = &[
    "speaker",
    "monitor",
    "hdmi",
    "displayport",
    "soundbar",
    "realtek digital",
];

const SPEAKER_WORD_KEYWORDS: &[&str] = &["loa"];

fn matches_word_boundary(lower: &str, keyword: &str) -> bool {
    lower
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| tok == keyword)
}

/// Pure classification mapping Windows WASAPI EndpointFormFactor & friendly device name
/// into normalized `AudioOutputRouteKind` and provenance `source`.
pub fn classify_audio_output_route(
    form_factor: Option<u32>,
    device_name: Option<&str>,
) -> (AudioOutputRouteKind, &'static str) {
    match form_factor {
        // Headphones (3), Headset (5)
        Some(3) | Some(5) => return (AudioOutputRouteKind::Headphone, "wasapi_form_factor"),
        // Speakers (1), LineLevel (2), Handset (6), UnknownDigitalPassthrough (7), SPDIF (8), DigitalAudioDisplayDevice (9)
        Some(1) | Some(2) | Some(6) | Some(7) | Some(8) | Some(9) => {
            return (AudioOutputRouteKind::Speaker, "wasapi_form_factor")
        }
        _ => {}
    }

    if let Some(raw_name) = device_name {
        let lower = raw_name.trim().to_lowercase();
        if !lower.is_empty() {
            if HEADPHONE_SUBSTRING_KEYWORDS
                .iter()
                .any(|kw| lower.contains(kw))
                || HEADPHONE_WORD_KEYWORDS
                    .iter()
                    .any(|kw| matches_word_boundary(&lower, kw))
            {
                return (AudioOutputRouteKind::Headphone, "device_name_heuristic");
            }
            if SPEAKER_SUBSTRING_KEYWORDS
                .iter()
                .any(|kw| lower.contains(kw))
                || SPEAKER_WORD_KEYWORDS
                    .iter()
                    .any(|kw| matches_word_boundary(&lower, kw))
            {
                return (AudioOutputRouteKind::Speaker, "device_name_heuristic");
            }
        }
    }

    (AudioOutputRouteKind::Unknown, "fallback")
}

fn audio_prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("audio_prefs.json"))
}

pub fn load_audio_prefs(app: &AppHandle) -> AudioVoicePreferences {
    let Some(path) = audio_prefs_path(app) else {
        return AudioVoicePreferences::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return AudioVoicePreferences::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_audio_prefs(app: &AppHandle, prefs: &AudioVoicePreferences) {
    let Some(path) = audio_prefs_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(prefs) {
        let _ = fs::write(path, serialized);
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use windows::core::{implement, PCWSTR};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{PROPERTYKEY, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Media::Audio::{
        eMultimedia, eRender, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
        IMMNotificationClient_Impl, MMDeviceEnumerator, PKEY_AudioEndpoint_FormFactor,
        DEVICE_STATE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        STGM_READ,
    };

    const WATCHER_DEBOUNCE_MS: u64 = 120;

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init() -> Result<Self, ()> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                // Thread already initialized COM in another apartment; never call CoUninitialize.
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(())
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    pub fn detect_default_audio_output_route() -> AudioOutputRouteInfo {
        let Ok(_com) = ComGuard::init() else {
            return AudioOutputRouteInfo::fallback();
        };

        let enumerator: IMMDeviceEnumerator =
            match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
                Ok(e) => e,
                Err(_) => return AudioOutputRouteInfo::fallback(),
            };

        let device = match unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) } {
            Ok(d) => d,
            Err(_) => return AudioOutputRouteInfo::fallback(),
        };

        let store = match unsafe { device.OpenPropertyStore(STGM_READ) } {
            Ok(s) => s,
            Err(_) => return AudioOutputRouteInfo::fallback(),
        };

        let form_factor = unsafe { store.GetValue(&PKEY_AudioEndpoint_FormFactor) }
            .ok()
            .and_then(|prop| u32::try_from(&prop).ok());

        let device_name = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }
            .ok()
            .map(|prop| prop.to_string().trim().to_string())
            .filter(|name| !name.is_empty());

        let (route, source) = classify_audio_output_route(form_factor, device_name.as_deref());
        AudioOutputRouteInfo {
            route,
            device_name,
            form_factor,
            source: source.to_string(),
        }
    }

    enum WatcherCmd {
        Refresh,
        Stop,
    }

    #[implement(IMMNotificationClient)]
    struct AudioEndpointNotificationClient {
        tx: mpsc::Sender<WatcherCmd>,
    }

    impl IMMNotificationClient_Impl for AudioEndpointNotificationClient_Impl {
        fn OnDeviceStateChanged(
            &self,
            _pwstrdeviceid: &PCWSTR,
            _dwnewstate: DEVICE_STATE,
        ) -> windows::core::Result<()> {
            let _ = self.tx.send(WatcherCmd::Refresh);
            Ok(())
        }

        fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let _ = self.tx.send(WatcherCmd::Refresh);
            Ok(())
        }

        fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let _ = self.tx.send(WatcherCmd::Refresh);
            Ok(())
        }

        fn OnDefaultDeviceChanged(
            &self,
            _flow: EDataFlow,
            _role: ERole,
            _pwstrdefaultdeviceid: &PCWSTR,
        ) -> windows::core::Result<()> {
            let _ = self.tx.send(WatcherCmd::Refresh);
            Ok(())
        }

        fn OnPropertyValueChanged(
            &self,
            _pwstrdeviceid: &PCWSTR,
            _key: &PROPERTYKEY,
        ) -> windows::core::Result<()> {
            let _ = self.tx.send(WatcherCmd::Refresh);
            Ok(())
        }
    }

    struct WatcherHandle {
        tx: mpsc::Sender<WatcherCmd>,
        join: Option<JoinHandle<()>>,
    }

    pub struct AudioRouteWatcher {
        inner: Mutex<Option<WatcherHandle>>,
    }

    impl AudioRouteWatcher {
        pub fn new() -> Self {
            Self {
                inner: Mutex::new(None),
            }
        }

        pub fn start(&self, app: AppHandle) {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if guard.is_some() {
                return;
            }

            let (tx, rx) = mpsc::channel::<WatcherCmd>();
            let cb_tx = tx.clone();

            let Ok(join) = thread::Builder::new()
                .name("aic-wasapi-route-watcher".to_string())
                .spawn(move || {
                    let Ok(_com) = ComGuard::init() else {
                        return;
                    };

                    let enumerator: IMMDeviceEnumerator = match unsafe {
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    } {
                        Ok(e) => e,
                        Err(_) => return,
                    };

                    let client: IMMNotificationClient =
                        AudioEndpointNotificationClient { tx: cb_tx }.into();
                    if unsafe { enumerator.RegisterEndpointNotificationCallback(&client) }.is_err() {
                        drop(client);
                        drop(enumerator);
                        return;
                    }

                    let mut last_emitted = detect_default_audio_output_route();
                    let debounce = Duration::from_millis(WATCHER_DEBOUNCE_MS);

                    'outer: while let Ok(cmd) = rx.recv() {
                        match cmd {
                            WatcherCmd::Stop => break 'outer,
                            WatcherCmd::Refresh => {
                                // Debounce burst WASAPI notifications cleanly before re-querying.
                                loop {
                                    match rx.recv_timeout(debounce) {
                                        Ok(WatcherCmd::Refresh) => continue,
                                        Ok(WatcherCmd::Stop)
                                        | Err(RecvTimeoutError::Disconnected) => break 'outer,
                                        Err(RecvTimeoutError::Timeout) => break,
                                    }
                                }
                                let next = detect_default_audio_output_route();
                                if next != last_emitted {
                                    last_emitted = next;
                                    let _ = app.emit("audio-output-route-changed", &last_emitted);
                                }
                            }
                        }
                    }

                    let _ = unsafe { enumerator.UnregisterEndpointNotificationCallback(&client) };
                    drop(client);
                    drop(enumerator);
                })
            else {
                return;
            };

            *guard = Some(WatcherHandle {
                tx,
                join: Some(join),
            });
        }

        pub fn shutdown(&self) {
            let handle = {
                let Ok(mut guard) = self.inner.lock() else {
                    return;
                };
                guard.take()
            };
            if let Some(mut h) = handle {
                let _ = h.tx.send(WatcherCmd::Stop);
                if let Some(join) = h.join.take() {
                    let _ = join.join();
                }
            }
        }
    }

    impl Drop for AudioRouteWatcher {
        fn drop(&mut self) {
            self.shutdown();
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod fallback_impl {
    use super::*;

    pub fn detect_default_audio_output_route() -> AudioOutputRouteInfo {
        AudioOutputRouteInfo::fallback()
    }

    pub struct AudioRouteWatcher {
        _inner: Mutex<()>,
    }

    impl AudioRouteWatcher {
        pub fn new() -> Self {
            Self {
                _inner: Mutex::new(()),
            }
        }

        pub fn start(&self, _app: AppHandle) {}

        pub fn shutdown(&self) {}
    }
}

#[cfg(target_os = "windows")]
pub use windows_impl::{detect_default_audio_output_route, AudioRouteWatcher};

#[cfg(not(target_os = "windows"))]
pub use fallback_impl::{detect_default_audio_output_route, AudioRouteWatcher};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_audio_output_route_covers_wasapi_form_factors_and_heuristics() {
        // Direct WASAPI form factors
        assert_eq!(
            classify_audio_output_route(Some(3), Some("Realtek Audio")),
            (AudioOutputRouteKind::Headphone, "wasapi_form_factor")
        );
        assert_eq!(
            classify_audio_output_route(Some(5), Some("USB Audio")),
            (AudioOutputRouteKind::Headphone, "wasapi_form_factor")
        );
        for speaker_ff in [1u32, 2, 6, 7, 8, 9] {
            assert_eq!(
                classify_audio_output_route(Some(speaker_ff), Some("Headset Name Ignored")),
                (AudioOutputRouteKind::Speaker, "wasapi_form_factor")
            );
        }

        // UnknownFormFactor (10) or None -> device name heuristics
        assert_eq!(
            classify_audio_output_route(Some(10), Some("Sony WF-1000XM5 Buds")),
            (AudioOutputRouteKind::Headphone, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(None, Some("AirPods Pro Hands-Free AG Audio")),
            (AudioOutputRouteKind::Headphone, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(Some(10), Some("Tai nghe chụp tai Gaming")),
            (AudioOutputRouteKind::Headphone, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(Some(10), Some("LG UltraGear Monitor (HDMI)")),
            (AudioOutputRouteKind::Speaker, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(None, Some("Realtek Digital Output")),
            (AudioOutputRouteKind::Speaker, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(None, Some("Loa ngoài phòng khách")),
            (AudioOutputRouteKind::Speaker, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(Some(10), Some("Moondrop IEM")),
            (AudioOutputRouteKind::Headphone, "device_name_heuristic")
        );
        assert_eq!(
            classify_audio_output_route(Some(10), Some("TWS Earbuds")),
            (AudioOutputRouteKind::Headphone, "device_name_heuristic")
        );

        // Word-boundary false-positive guards ("Offload" contains "loa", "Siemens" contains "iem")
        assert_eq!(
            classify_audio_output_route(Some(10), Some("Intel Smart Sound Audio Offload")),
            (AudioOutputRouteKind::Unknown, "fallback")
        );
        assert_eq!(
            classify_audio_output_route(None, Some("Siemens Audio Device")),
            (AudioOutputRouteKind::Unknown, "fallback")
        );

        // Unknown fallback
        assert_eq!(
            classify_audio_output_route(Some(10), Some("Virtual Cable 1")),
            (AudioOutputRouteKind::Unknown, "fallback")
        );
        assert_eq!(
            classify_audio_output_route(None, None),
            (AudioOutputRouteKind::Unknown, "fallback")
        );
    }

    #[test]
    fn audio_voice_preferences_serde_defaults_and_camel_case_roundtrip() {
        let defaulted: AudioVoicePreferences = serde_json::from_str("{}").unwrap();
        assert_eq!(defaulted, AudioVoicePreferences::default());
        assert_eq!(defaulted.output_mode, AudioOutputModePref::Auto);
        assert!(defaulted.smart_barge_in_enabled);
        assert_eq!(defaulted.music_duck_mode, MusicMicDuckModePref::Auto);

        let custom = AudioVoicePreferences {
            output_mode: AudioOutputModePref::Headphone,
            smart_barge_in_enabled: false,
            music_duck_mode: MusicMicDuckModePref::KeepFull,
        };
        let raw = serde_json::to_string(&custom).unwrap();
        assert!(raw.contains("\"outputMode\":\"headphone\""));
        assert!(raw.contains("\"smartBargeInEnabled\":false"));
        assert!(raw.contains("\"musicDuckMode\":\"keep_full\""));
        let restored: AudioVoicePreferences = serde_json::from_str(&raw).unwrap();
        assert_eq!(restored, custom);
    }

    #[test]
    fn detect_default_audio_output_route_never_panics() {
        let info = detect_default_audio_output_route();
        assert!(matches!(
            info.source.as_str(),
            "wasapi_form_factor" | "device_name_heuristic" | "fallback"
        ));
    }
}
