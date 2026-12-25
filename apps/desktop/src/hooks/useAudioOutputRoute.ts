import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EffectiveAudioOutputRoute } from '../lib/smartBargeIn';
import * as tauriBridge from '../lib/tauriBridge';
import type { AudioInputMuteInfo, AudioOutputRouteInfo, AudioVoicePreferences } from '../lib/types';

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

const FALLBACK_ROUTE: AudioOutputRouteInfo = {
  route: 'unknown',
  deviceName: null,
  formFactor: null,
  source: 'fallback',
};

const FALLBACK_INPUT_MUTE: AudioInputMuteInfo = {
  muted: false,
  volumeLevel: null,
  deviceName: null,
  source: 'fallback',
};

const DEFAULT_PREFS: AudioVoicePreferences = {
  outputMode: 'auto',
  smartBargeInEnabled: true,
  musicDuckMode: 'auto',
};

const REFRESH_DEBOUNCE_MS = 250;

export interface UseAudioOutputRouteResult {
  detectedRoute: AudioOutputRouteInfo;
  inputMicMute: AudioInputMuteInfo;
  isOsMicMuted: boolean;
  preferences: AudioVoicePreferences;
  effectiveOutputRoute: EffectiveAudioOutputRoute;
  shouldDuckMusicOnMic: boolean;
  isTauriDesktop: boolean;
  isSaving: boolean;
  refreshRoute: () => Promise<void>;
  updatePreferences: (patch: Partial<AudioVoicePreferences>) => Promise<void>;
}

export function useAudioOutputRoute(): UseAudioOutputRouteResult {
  const [detectedRoute, setDetectedRoute] = useState<AudioOutputRouteInfo>({ ...FALLBACK_ROUTE });
  const [inputMicMute, setInputMicMute] = useState<AudioInputMuteInfo>({ ...FALLBACK_INPUT_MUTE });
  const [preferences, setPreferences] = useState<AudioVoicePreferences>({ ...DEFAULT_PREFS });
  const [isSaving, setIsSaving] = useState(false);

  const isTauriDesktop = checkTauriRuntime();
  const isMountedRef = useRef(true);
  const preferencesRef = useRef<AudioVoicePreferences>(preferences);
  const refreshTimerRef = useRef<number | null>(null);
  preferencesRef.current = preferences;

  const refreshRoute = useCallback(async () => {
    if (
      'getAudioOutputRoute' in tauriBridge &&
      typeof tauriBridge.getAudioOutputRoute === 'function'
    ) {
      try {
        const next = await tauriBridge.getAudioOutputRoute();
        if (isMountedRef.current && next) {
          setDetectedRoute(next);
        }
      } catch {
        // Non-fatal: keep last known safe audio route
      }
    }
    if (
      'getAudioInputMute' in tauriBridge &&
      typeof tauriBridge.getAudioInputMute === 'function'
    ) {
      try {
        const nextMute = await tauriBridge.getAudioInputMute();
        if (isMountedRef.current && nextMute) {
          setInputMicMute(nextMute);
        }
      } catch {
        // Non-fatal: keep last known mute state
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const inTauri = checkTauriRuntime();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let unlistenMute: (() => void) | undefined;

    if (
      'getAudioOutputRoute' in tauriBridge &&
      typeof tauriBridge.getAudioOutputRoute === 'function'
    ) {
      void tauriBridge
        .getAudioOutputRoute()
        .then((next) => {
          if (!cancelled && isMountedRef.current && next) {
            setDetectedRoute(next);
          }
        })
        .catch(() => {});
    }

    if (
      'getAudioInputMute' in tauriBridge &&
      typeof tauriBridge.getAudioInputMute === 'function'
    ) {
      void tauriBridge
        .getAudioInputMute()
        .then((nextMute) => {
          if (!cancelled && isMountedRef.current && nextMute) {
            setInputMicMute(nextMute);
          }
        })
        .catch(() => {});
    }

    if (
      'getAudioPreferences' in tauriBridge &&
      typeof tauriBridge.getAudioPreferences === 'function'
    ) {
      void tauriBridge
        .getAudioPreferences()
        .then((loaded) => {
          if (!cancelled && isMountedRef.current && loaded) {
            setPreferences(loaded);
          }
        })
        .catch(() => {});
    }

    if (
      'listenAudioOutputRouteChanged' in tauriBridge &&
      typeof tauriBridge.listenAudioOutputRouteChanged === 'function'
    ) {
      void tauriBridge
        .listenAudioOutputRouteChanged((next) => {
          if (!cancelled && isMountedRef.current && next) {
            setDetectedRoute(next);
          }
        })
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    }

    if (
      'listenAudioInputMuteChanged' in tauriBridge &&
      typeof tauriBridge.listenAudioInputMuteChanged === 'function'
    ) {
      void tauriBridge
        .listenAudioInputMuteChanged((nextMute) => {
          if (!cancelled && isMountedRef.current && nextMute) {
            setInputMicMute(nextMute);
          }
        })
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlistenMute = fn;
          }
        })
        .catch(() => {});
    }

    const scheduleDebouncedRefresh = () => {
      if (!inTauri || cancelled || !isMountedRef.current) {
        return;
      }
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        if (!cancelled && isMountedRef.current) {
          void refreshRoute();
        }
      }, REFRESH_DEBOUNCE_MS);
    };

    const mediaDevices =
      typeof navigator !== 'undefined' && navigator.mediaDevices ? navigator.mediaDevices : null;
    if (inTauri) {
      window.addEventListener('focus', scheduleDebouncedRefresh);
      if (mediaDevices && typeof mediaDevices.addEventListener === 'function') {
        mediaDevices.addEventListener('devicechange', scheduleDebouncedRefresh);
      }
    }

    return () => {
      cancelled = true;
      isMountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      if (inTauri) {
        window.removeEventListener('focus', scheduleDebouncedRefresh);
        if (mediaDevices && typeof mediaDevices.removeEventListener === 'function') {
          mediaDevices.removeEventListener('devicechange', scheduleDebouncedRefresh);
        }
      }
      unlisten?.();
      unlistenMute?.();
    };
  }, [refreshRoute]);

  const updatePreferences = useCallback(async (patch: Partial<AudioVoicePreferences>) => {
    const optimistic: AudioVoicePreferences = {
      ...preferencesRef.current,
      ...patch,
    };
    preferencesRef.current = optimistic;
    setPreferences(optimistic);

    if (
      !('setAudioPreferences' in tauriBridge) ||
      typeof tauriBridge.setAudioPreferences !== 'function'
    ) {
      return;
    }

    setIsSaving(true);
    try {
      const saved = await tauriBridge.setAudioPreferences(optimistic);
      if (isMountedRef.current && saved) {
        preferencesRef.current = saved;
        setPreferences(saved);
      }
    } catch {
      // Keep optimistic in-memory state cleanly; never fall back to WebStorage
    } finally {
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  }, []);

  const effectiveOutputRoute: EffectiveAudioOutputRoute = useMemo(() => {
    if (preferences.outputMode === 'auto') {
      return detectedRoute.route === 'headphone' ? 'headphone' : 'speaker';
    }
    return preferences.outputMode;
  }, [preferences.outputMode, detectedRoute.route]);

  const shouldDuckMusicOnMic: boolean = useMemo(() => {
    if (preferences.musicDuckMode === 'always_duck') {
      return true;
    }
    if (preferences.musicDuckMode === 'keep_full') {
      return false;
    }
    return effectiveOutputRoute === 'speaker';
  }, [preferences.musicDuckMode, effectiveOutputRoute]);

  const isOsMicMuted = useMemo(() => {
    if (inputMicMute.muted) {
      return true;
    }
    return (
      inputMicMute.source !== 'fallback' &&
      typeof inputMicMute.volumeLevel === 'number' &&
      Number.isFinite(inputMicMute.volumeLevel) &&
      inputMicMute.volumeLevel <= 0.001
    );
  }, [inputMicMute]);

  return {
    detectedRoute,
    inputMicMute,
    isOsMicMuted,
    preferences,
    effectiveOutputRoute,
    shouldDuckMusicOnMic,
    isTauriDesktop,
    isSaving,
    refreshRoute,
    updatePreferences,
  };
}
