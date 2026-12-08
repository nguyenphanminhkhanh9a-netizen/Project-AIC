import { invoke } from '@tauri-apps/api/core';
import type { SidecarConnectionInfo, SidecarStatus } from './types';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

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
