import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AppUpdateStatus,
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
