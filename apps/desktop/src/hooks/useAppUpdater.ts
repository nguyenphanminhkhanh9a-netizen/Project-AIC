import { useCallback, useEffect, useRef, useState } from 'react';
import * as tauriBridge from '../lib/tauriBridge';
import type { AppUpdateStatus } from '../lib/types';

function checkTauriRuntime(): boolean {
  if (
    'isTauriRuntime' in tauriBridge &&
    typeof tauriBridge.isTauriRuntime === 'function'
  ) {
    return tauriBridge.isTauriRuntime();
  }
  return (
    typeof window !== 'undefined' &&
    typeof (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined'
  );
}

const FALLBACK_UPDATE_STATUS: AppUpdateStatus = {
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

export interface UseAppUpdaterResult {
  status: AppUpdateStatus;
  isBusy: boolean;
  checkForUpdates: () => Promise<AppUpdateStatus | null>;
  downloadUpdate: () => Promise<AppUpdateStatus | null>;
  restartToUpdate: () => Promise<void>;
  toggleAutoCheck: (enabled: boolean) => Promise<void>;
}

const STARTUP_CHECK_DELAY_MS = 4000;

export function useAppUpdater(): UseAppUpdaterResult {
  const [status, setStatus] = useState<AppUpdateStatus>({ ...FALLBACK_UPDATE_STATUS });
  const isMountedRef = useRef(true);
  const startupTimerRef = useRef<number | null>(null);
  const manualTriggeredRef = useRef(false);

  const clearStartupTimer = useCallback(() => {
    if (startupTimerRef.current !== null) {
      window.clearTimeout(startupTimerRef.current);
      startupTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const inTauri = checkTauriRuntime();
    if (!inTauri) {
      return () => {
        isMountedRef.current = false;
        clearStartupTimer();
      };
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    if (
      'listenAppUpdateStateChanged' in tauriBridge &&
      typeof tauriBridge.listenAppUpdateStateChanged === 'function'
    ) {
      void tauriBridge
        .listenAppUpdateStateChanged((nextStatus) => {
          if (!cancelled && isMountedRef.current && nextStatus) {
            setStatus(nextStatus);
          }
        })
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {
          // Ignore listener setup failures outside native window
        });
    }

    if (
      'getAppUpdateStatus' in tauriBridge &&
      typeof tauriBridge.getAppUpdateStatus === 'function'
    ) {
      void tauriBridge
        .getAppUpdateStatus()
        .then((initialStatus) => {
          if (cancelled || !isMountedRef.current || !initialStatus) {
            return;
          }
          setStatus(initialStatus);
          if (
            initialStatus.autoCheckOnStartup &&
            initialStatus.signingConfigured &&
            !manualTriggeredRef.current &&
            'checkForAppUpdate' in tauriBridge &&
            typeof tauriBridge.checkForAppUpdate === 'function'
          ) {
            clearStartupTimer();
            startupTimerRef.current = window.setTimeout(() => {
              startupTimerRef.current = null;
              if (cancelled || !isMountedRef.current || manualTriggeredRef.current) {
                return;
              }
              void tauriBridge
                .checkForAppUpdate()
                .then((checked) => {
                  if (!cancelled && isMountedRef.current && checked) {
                    // Silent background check: avoid surfacing transient network errors on boot
                    if (checked.state === 'error') {
                      setStatus((prev) => ({
                        ...prev,
                        state: initialStatus.state === 'unconfigured' ? 'unconfigured' : 'idle',
                        errorMessage: null,
                        message: null,
                      }));
                    } else {
                      setStatus(checked);
                    }
                  }
                })
                .catch(() => {
                  // Ignore silent startup check error
                });
            }, STARTUP_CHECK_DELAY_MS);
          }
        })
        .catch(() => {
          // Ignore initial status error
        });
    }

    return () => {
      cancelled = true;
      isMountedRef.current = false;
      clearStartupTimer();
      unlisten?.();
    };
  }, [clearStartupTimer]);

  const checkForUpdates = useCallback(async (): Promise<AppUpdateStatus | null> => {
    manualTriggeredRef.current = true;
    clearStartupTimer();
    if (
      !('checkForAppUpdate' in tauriBridge) ||
      typeof tauriBridge.checkForAppUpdate !== 'function'
    ) {
      return null;
    }
    try {
      const next = await tauriBridge.checkForAppUpdate();
      if (isMountedRef.current && next) {
        setStatus(next);
      }
      return next ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể kiểm tra bản cập nhật.';
      if (isMountedRef.current) {
        setStatus((prev) => ({
          ...prev,
          state: 'error',
          errorMessage: msg,
          message: null,
        }));
      }
      return null;
    }
  }, [clearStartupTimer]);

  const downloadUpdate = useCallback(async (): Promise<AppUpdateStatus | null> => {
    if (
      !('downloadAppUpdate' in tauriBridge) ||
      typeof tauriBridge.downloadAppUpdate !== 'function'
    ) {
      return null;
    }
    try {
      const next = await tauriBridge.downloadAppUpdate();
      if (isMountedRef.current && next) {
        setStatus(next);
      }
      return next ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tải bản cập nhật.';
      if (isMountedRef.current) {
        setStatus((prev) => ({
          ...prev,
          state: 'error',
          errorMessage: msg,
          message: null,
        }));
      }
      return null;
    }
  }, []);

  const restartToUpdate = useCallback(async (): Promise<void> => {
    if (
      !('restartToApplyUpdate' in tauriBridge) ||
      typeof tauriBridge.restartToApplyUpdate !== 'function'
    ) {
      return;
    }
    try {
      await tauriBridge.restartToApplyUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể khởi động lại để cập nhật.';
      if (isMountedRef.current) {
        setStatus((prev) => ({
          ...prev,
          state: 'error',
          errorMessage: msg,
          message: null,
        }));
      }
    }
  }, []);

  const toggleAutoCheck = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!enabled) {
        clearStartupTimer();
      }
      if (
        !('setUpdaterAutoCheck' in tauriBridge) ||
        typeof tauriBridge.setUpdaterAutoCheck !== 'function'
      ) {
        return;
      }
      try {
        const next = await tauriBridge.setUpdaterAutoCheck(enabled);
        if (isMountedRef.current && next) {
          setStatus(next);
        }
      } catch {
        // Ignore transient preference error
      }
    },
    [clearStartupTimer],
  );

  const isBusy =
    status.state === 'checking' ||
    status.state === 'downloading' ||
    status.state === 'restarting';

  return {
    status,
    isBusy,
    checkForUpdates,
    downloadUpdate,
    restartToUpdate,
    toggleAutoCheck,
  };
}
