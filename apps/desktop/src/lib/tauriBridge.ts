import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AppUpdateStatus,
  AudioInputMuteInfo,
  AudioOutputRouteInfo,
  AudioVoicePreferences,
  NativeVoiceFramePayload,
  NativeVoiceStatus,
  OverlayGeometry,
  OverlayState,
  SidecarConnectionInfo,
  SidecarStatus,
} from './types';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

const DEFAULT_OVERLAY_STATE: OverlayState = {
  visible: false,
  alwaysOnTop: true,
  clickThrough: false,
  autoShowOnMinimize: true,
  width: 420,
  height: 640,
};

export const DEFAULT_APP_UPDATE_STATUS: AppUpdateStatus = {
  state: 'unconfigured',
  currentVersion: '0.5.0',
  latestVersion: null,
  releaseNotes: null,
  publishedAt: null,
  downloadedBytes: 0,
  totalBytes: null,
  percent: 0,
  autoCheckOnStartup: true,
  signingConfigured: false,
  lastCheckedAt: null,
  message:
    'Chức năng tự cập nhật chỉ khả dụng khi chạy trong ứng dụng desktop đã ký số.',
  errorMessage: null,
};

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

export async function getSidecarConnection(): Promise<SidecarConnectionInfo> {
  if (!isTauriRuntime()) {
    throw new Error(
      'Ứng dụng đang chạy ngoài Tauri shell. Hãy mở qua `npm run tauri dev` để tự khởi chạy Python sidecar.',
    );
  }
  return invoke<SidecarConnectionInfo>('get_sidecar_connection');
}

export async function getSidecarStatus(): Promise<SidecarStatus> {
  if (!isTauriRuntime()) {
    return {
      state: 'stopped',
      host: null,
      port: null,
      version: null,
      errorMessage: 'Chưa kết nối Tauri runtime.',
      recentStderr: [],
    };
  }
  return invoke<SidecarStatus>('get_sidecar_status');
}

export async function restartSidecar(): Promise<SidecarConnectionInfo> {
  if (!isTauriRuntime()) {
    throw new Error('Không thể khởi động lại sidecar ngoài Tauri runtime.');
  }
  return invoke<SidecarConnectionInfo>('restart_sidecar');
}

export async function getOverlayState(): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE };
  }
  return invoke<OverlayState>('get_overlay_state');
}

export async function showOverlay(): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, visible: true };
  }
  return invoke<OverlayState>('show_overlay');
}

export async function hideOverlay(): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, visible: false };
  }
  return invoke<OverlayState>('hide_overlay');
}

export async function toggleOverlay(): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, visible: true };
  }
  return invoke<OverlayState>('toggle_overlay');
}

export async function focusMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('focus_main_window');
}

export async function setOverlayAlwaysOnTop(enabled: boolean): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, alwaysOnTop: enabled };
  }
  return invoke<OverlayState>('set_overlay_always_on_top', { enabled });
}

export async function setOverlayClickThrough(enabled: boolean): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, clickThrough: enabled };
  }
  return invoke<OverlayState>('set_overlay_click_through', { enabled });
}

export async function listenOverlayStateChanged(
  handler: (state: OverlayState) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<OverlayState>('overlay-state-changed', (event) => {
    handler(event.payload);
  });
}

export async function startCurrentWindowDragging(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().startDragging();
  } catch {
    // Ignore outside native window drag contexts
  }
}

export async function minimizeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().minimize();
  } catch {
    // Ignore outside native window contexts
  }
}

export async function toggleMaximizeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().toggleMaximize();
  } catch {
    // Ignore outside native window contexts
  }
}

export async function closeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().close();
  } catch {
    // Ignore outside native window contexts
  }
}

export async function isMainWindowMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return await getCurrentWindow().isMaximized();
  } catch {
    return false;
  }
}

export async function listenMainWindowResized(
  handler: (maximized: boolean) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const appWindow = getCurrentWindow();
    return await appWindow.onResized(() => {
      void appWindow.isMaximized().then(handler).catch(() => {});
    });
  } catch {
    return () => {};
  }
}

export async function beginOverlayDrag(): Promise<OverlayGeometry> {
  if (!isTauriRuntime()) {
    return {
      x: 0,
      y: 0,
      width: typeof window !== 'undefined' ? window.innerWidth || 420 : 420,
      height: typeof window !== 'undefined' ? window.innerHeight || 640 : 640,
    };
  }
  return invoke<OverlayGeometry>('begin_overlay_drag');
}

export async function updateOverlayDrag(x: number, y: number): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return invoke<boolean>('update_overlay_drag', { x, y });
}

export async function finishOverlayDrag(x: number, y: number): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE };
  }
  return invoke<OverlayState>('finish_overlay_drag', { x, y });
}

export async function setOverlaySize(width: number, height: number): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, width, height };
  }
  return invoke<OverlayState>('set_overlay_size', { width, height });
}

export async function setOverlayAutoShow(enabled: boolean): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE, autoShowOnMinimize: enabled };
  }
  return invoke<OverlayState>('set_overlay_auto_show', { enabled });
}

export async function resetOverlayGeometry(): Promise<OverlayState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_OVERLAY_STATE };
  }
  return invoke<OverlayState>('reset_overlay_geometry');
}

export async function listenOverlayDismissHover(
  handler: (hovered: boolean) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<{ hovered?: boolean }>('overlay-dismiss-hover', (event) => {
    handler(Boolean(event.payload?.hovered));
  });
}

export async function getAppUpdateStatus(): Promise<AppUpdateStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_APP_UPDATE_STATUS };
  }
  return invoke<AppUpdateStatus>('get_app_update_status');
}

export async function setUpdaterAutoCheck(enabled: boolean): Promise<AppUpdateStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_APP_UPDATE_STATUS, autoCheckOnStartup: enabled };
  }
  return invoke<AppUpdateStatus>('set_updater_auto_check', { enabled });
}

export async function checkForAppUpdate(): Promise<AppUpdateStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_APP_UPDATE_STATUS };
  }
  return invoke<AppUpdateStatus>('check_for_app_update');
}

export async function downloadAppUpdate(): Promise<AppUpdateStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_APP_UPDATE_STATUS };
  }
  return invoke<AppUpdateStatus>('download_app_update');
}

export async function restartToApplyUpdate(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('restart_to_apply_update');
}

export const DEFAULT_AUDIO_OUTPUT_ROUTE: AudioOutputRouteInfo = {
  route: 'unknown',
  deviceName: null,
  formFactor: null,
  source: 'fallback',
};

export const DEFAULT_AUDIO_VOICE_PREFERENCES: AudioVoicePreferences = {
  outputMode: 'auto',
  smartBargeInEnabled: true,
  musicDuckMode: 'auto',
};

export async function listenAppUpdateStateChanged(
  handler: (status: AppUpdateStatus) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<AppUpdateStatus>('app-update-state-changed', (event) => {
    handler(event.payload);
  });
}

export const DEFAULT_AUDIO_INPUT_MUTE: AudioInputMuteInfo = {
  muted: false,
  volumeLevel: null,
  deviceName: null,
  source: 'fallback',
};

export async function getAudioOutputRoute(): Promise<AudioOutputRouteInfo> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_AUDIO_OUTPUT_ROUTE };
  }
  return invoke<AudioOutputRouteInfo>('get_audio_output_route');
}

export async function getAudioInputMute(): Promise<AudioInputMuteInfo> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_AUDIO_INPUT_MUTE };
  }
  return invoke<AudioInputMuteInfo>('get_audio_input_mute');
}

export async function listenAudioInputMuteChanged(
  handler: (info: AudioInputMuteInfo) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<AudioInputMuteInfo>('audio-input-mute-changed', (event) => {
    handler(event.payload);
  });
}

export async function listenAudioOutputRouteChanged(
  handler: (routeInfo: AudioOutputRouteInfo) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<AudioOutputRouteInfo>('audio-output-route-changed', (event) => {
    handler(event.payload);
  });
}

export async function getAudioPreferences(): Promise<AudioVoicePreferences> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_AUDIO_VOICE_PREFERENCES };
  }
  return invoke<AudioVoicePreferences>('get_audio_preferences');
}

export async function setAudioPreferences(
  preferences: AudioVoicePreferences,
): Promise<AudioVoicePreferences> {
  if (!isTauriRuntime()) {
    return { ...preferences };
  }
  return invoke<AudioVoicePreferences>('set_audio_preferences', { preferences });
}

export const DEFAULT_NATIVE_VOICE_STATUS: NativeVoiceStatus = {
  supported: false,
  running: false,
  aecEnabled: false,
  loopbackActive: false,
  sampleRate: 16000,
  frameSamples: 512,
  captureDeviceName: null,
  errorMessage: null,
};

export async function startNativeVoiceCapture(
  aecEnabled: boolean,
): Promise<NativeVoiceStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_NATIVE_VOICE_STATUS };
  }
  return invoke<NativeVoiceStatus>('start_native_voice_capture', { aecEnabled });
}

export async function stopNativeVoiceCapture(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('stop_native_voice_capture');
}

export async function setNativeVoiceAecEnabled(
  enabled: boolean,
): Promise<NativeVoiceStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_NATIVE_VOICE_STATUS, aecEnabled: enabled };
  }
  return invoke<NativeVoiceStatus>('set_native_voice_aec_enabled', { enabled });
}

export async function getNativeVoiceStatus(): Promise<NativeVoiceStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_NATIVE_VOICE_STATUS };
  }
  return invoke<NativeVoiceStatus>('get_native_voice_status');
}

export async function listenNativeVoiceFrame(
  handler: (frame: NativeVoiceFramePayload) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<NativeVoiceFramePayload>('native-voice-frame', (event) => {
    handler(event.payload);
  });
}
