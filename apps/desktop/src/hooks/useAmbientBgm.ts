import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AMBIENT_CYCLE_FADE_IN_MS,
  AmbientBgmPlayer,
} from '../lib/ambientBgmPlayer';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  ActiveMusicState,
  AmbientBgmKind,
  AmbientBgmPlayMode,
  AmbientBgmPreferenceUpdate,
  AmbientBgmTrack,
  AppActionEventPayload,
  SidecarConnectionInfo,
} from '../lib/types';

export const AMBIENT_BGM_ACTIVE_KEY = 'aic.ambientBgm.activeTrackId';
export const AMBIENT_BGM_VOLUME_KEY = 'aic.ambientBgm.volume';
export const AMBIENT_BGM_MODE_KEY = 'aic.ambientBgm.playMode';
export const AMBIENT_BGM_AUTO_RESUME_KEY = 'aic.ambientBgm.autoResume';

function readStoredString(key: string): string | null {
  try {
    const val = window.localStorage.getItem(key);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

function readStoredNumber(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

function readStoredPlayMode(): AmbientBgmPlayMode {
  return readStoredString(AMBIENT_BGM_MODE_KEY) === 'sequence' ? 'sequence' : 'loop_one';
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

export interface UseAmbientBgmOptions {
  activeMusic: ActiveMusicState | null;
  songbookIsPlaying: boolean;
  isSpeakingAudio: boolean;
  isMuted: boolean;
  onStopSongbook?: () => void;
}

export interface UseAmbientBgmResult {
  tracks: AmbientBgmTrack[];
  activeTrackId: string | null;
  activeTrack: AmbientBgmTrack | null;
  isPlaying: boolean;
  isPaused: boolean;
  isYieldedToSongbook: boolean;
  isLayeredWithSongbook: boolean;
  isDucked: boolean;
  currentTimeS: number;
  durationS: number;
  volume: number;
  playMode: AmbientBgmPlayMode;
  autoResume: boolean;
  isUploading: boolean;
  playTrack: (trackId: string, options?: { fromAutoResume?: boolean; fadeInMs?: number }) => Promise<void>;
  togglePause: () => Promise<void>;
  stop: () => void;
  nextTrack: () => void;
  prevTrack: () => void;
  setVolume: (volume: number) => void;
  setPlayMode: (mode: AmbientBgmPlayMode) => void;
  setAutoResume: (enabled: boolean) => void;
  setMicDucked: (ducked: boolean) => void;
  uploadTrack: (
    file: File,
    options?: { title?: string; kind?: AmbientBgmKind; durationS?: number | null },
  ) => Promise<AmbientBgmTrack>;
  updateTrack: (
    trackId: string,
    patch: { title?: string; kind?: AmbientBgmKind },
  ) => Promise<AmbientBgmTrack>;
  deleteTrack: (trackId: string) => Promise<void>;
  applyRemoteAction: (payload: AppActionEventPayload) => void;
}

export function useAmbientBgm(
  connection: SidecarConnectionInfo | null,
  options: UseAmbientBgmOptions,
): UseAmbientBgmResult {
  const { activeMusic, songbookIsPlaying, isSpeakingAudio, isMuted, onStopSongbook } = options;

  const [tracks, setTracks] = useState<AmbientBgmTrack[]>([]);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(() =>
    readStoredString(AMBIENT_BGM_ACTIVE_KEY),
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isYieldedToSongbook, setIsYieldedToSongbook] = useState(false);
  const [isMicDucked, setIsMicDucked] = useState(false);
  const [currentTimeS, setCurrentTimeS] = useState(0);
  const [durationS, setDurationS] = useState(0);
  const [volume, setVolumeState] = useState<number>(() =>
    readStoredNumber(AMBIENT_BGM_VOLUME_KEY, 0.35),
  );
  const [playMode, setPlayModeState] = useState<AmbientBgmPlayMode>(() => readStoredPlayMode());
  const [autoResume, setAutoResumeState] = useState<boolean>(() =>
    readStoredBool(AMBIENT_BGM_AUTO_RESUME_KEY, true),
  );
  const [isUploading, setIsUploading] = useState(false);

  const tracksRef = useRef<AmbientBgmTrack[]>(tracks);
  tracksRef.current = tracks;
  const activeTrackIdRef = useRef<string | null>(activeTrackId);
  activeTrackIdRef.current = activeTrackId;
  const volumeRef = useRef<number>(volume);
  volumeRef.current = volume;
  const playRequestTokenRef = useRef<number>(0);
  const playModeRef = useRef<AmbientBgmPlayMode>(playMode);
  playModeRef.current = playMode;
  const isMutedRef = useRef(isMuted);
  isMutedRef.current = isMuted;
  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const isYieldedRef = useRef(isYieldedToSongbook);
  isYieldedRef.current = isYieldedToSongbook;
  const onStopSongbookRef = useRef(onStopSongbook);
  onStopSongbookRef.current = onStopSongbook;
  const userStoppedOrPausedRef = useRef(false);
  const prevSongbookActiveRef = useRef(false);
  const autoplayDetachRef = useRef<(() => void) | null>(null);
  const prefSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const hydratedConnKeyRef = useRef<string | null>(null);
  const playerRef = useRef<AmbientBgmPlayer | null>(null);

  const api = useMemo(() => (connection ? new SidecarApiClient(connection) : null), [connection]);
  const apiRef = useRef<SidecarApiClient | null>(api);
  apiRef.current = api;

  const activeTrack = useMemo(
    () => (activeTrackId ? (tracks.find((t) => t.track_id === activeTrackId) ?? null) : null),
    [activeTrackId, tracks],
  );
  const activeTrackRef = useRef<AmbientBgmTrack | null>(activeTrack);
  activeTrackRef.current = activeTrack;

  const isSongbookActive = Boolean(activeMusic && songbookIsPlaying);
  const isSongbookActiveRef = useRef(isSongbookActive);
  isSongbookActiveRef.current = isSongbookActive;
  const hasActiveSongbookRef = useRef(Boolean(activeMusic));
  hasActiveSongbookRef.current = Boolean(activeMusic);
  const isLayeredWithSongbook = Boolean(
    activeTrack?.kind === 'nature' && isSongbookActive && isPlaying && !isPaused,
  );

  const detachAutoplayWakeup = useCallback(() => {
    if (autoplayDetachRef.current) {
      autoplayDetachRef.current();
      autoplayDetachRef.current = null;
    }
  }, []);

  const persistPref = useCallback((patch: AmbientBgmPreferenceUpdate) => {
    const client = apiRef.current;
    if (!client || typeof client.updateAmbientBgmPreference !== 'function') {
      return;
    }
    const run = async () => {
      try {
        await client.updateAmbientBgmPreference(patch);
      } catch {
        // Keep local state responsive even if backend persistence fails transiently
      }
    };
    prefSaveChainRef.current = prefSaveChainRef.current.then(run, run);
  }, []);

  const writeLocalString = (key: string, val: string | null) => {
    try {
      if (val) window.localStorage.setItem(key, val);
      else window.localStorage.removeItem(key);
    } catch {
      // Ignore storage errors
    }
  };

  const attachAutoplayWakeup = useCallback(
    (resumeFn: () => void) => {
      detachAutoplayWakeup();
      const onGesture = () => {
        detachAutoplayWakeup();
        if (!userStoppedOrPausedRef.current && !isMutedRef.current) {
          resumeFn();
        }
      };
      window.addEventListener('pointerdown', onGesture, { once: true });
      window.addEventListener('keydown', onGesture, { once: true });
      autoplayDetachRef.current = () => {
        window.removeEventListener('pointerdown', onGesture);
        window.removeEventListener('keydown', onGesture);
      };
    },
    [detachAutoplayWakeup],
  );

  const playTrackRef = useRef<
    (trackId: string, opts?: { fromAutoResume?: boolean; fadeInMs?: number }) => Promise<void>
  >(async () => {});

  const ensurePlayer = useCallback(() => {
    if (!playerRef.current) {
      playerRef.current = new AmbientBgmPlayer({
        onPlayStateChange: (playing) => {
          setIsPlaying(playing);
        },
        onTimeUpdate: (cur, dur) => {
          setCurrentTimeS(cur);
          if (dur > 0) {
            setDurationS(dur);
          }
        },
        onTrackCycleEnded: () => {
          const list = tracksRef.current;
          const currentId = activeTrackIdRef.current;
          if (!currentId || userStoppedOrPausedRef.current) {
            return;
          }
          if (playModeRef.current === 'sequence' && list.length > 1) {
            const idx = list.findIndex((t) => t.track_id === currentId);
            const next = list[(idx + 1) % list.length];
            if (next) {
              void playTrackRef.current(next.track_id, { fadeInMs: AMBIENT_CYCLE_FADE_IN_MS });
            }
            return;
          }
          void playerRef.current?.replayCurrent(AMBIENT_CYCLE_FADE_IN_MS);
        },
      });
      playerRef.current.setVolume(volumeRef.current);
      playerRef.current.setMuted(isMutedRef.current);
    }
    return playerRef.current;
  }, []);

  const playTrack = useCallback(
    async (trackId: string, opts?: { fromAutoResume?: boolean; fadeInMs?: number }) => {
      const client = apiRef.current;
      const target = tracksRef.current.find((t) => t.track_id === trackId) ?? null;
      if (!client || !trackId) {
        return;
      }

      if (
        !opts?.fromAutoResume &&
        activeTrackIdRef.current === trackId &&
        isPlayingRef.current &&
        !isPausedRef.current &&
        !isYieldedRef.current &&
        !(target?.kind === 'music' && hasActiveSongbookRef.current)
      ) {
        return;
      }

      if (!opts?.fromAutoResume && target?.kind === 'music' && hasActiveSongbookRef.current) {
        onStopSongbookRef.current?.();
      } else if (
        opts?.fromAutoResume &&
        target?.kind === 'music' &&
        isSongbookActiveRef.current
      ) {
        activeTrackIdRef.current = trackId;
        setActiveTrackId(trackId);
        setIsYieldedToSongbook(true);
        return;
      }

      detachAutoplayWakeup();
      const requestToken = ++playRequestTokenRef.current;
      userStoppedOrPausedRef.current = false;
      activeTrackIdRef.current = trackId;
      setActiveTrackId(trackId);
      setIsPaused(false);
      setIsYieldedToSongbook(false);
      setCurrentTimeS(0);
      setDurationS(target?.duration_s ?? 0);
      writeLocalString(AMBIENT_BGM_ACTIVE_KEY, trackId);
      if (!opts?.fromAutoResume) {
        persistPref({ active_track_id: trackId });
      }

      try {
        const blob = await client.fetchAmbientBgmAudioBlob(trackId);
        if (
          playRequestTokenRef.current !== requestToken ||
          activeTrackIdRef.current !== trackId ||
          userStoppedOrPausedRef.current
        ) {
          return;
        }
        if (target?.kind === 'music' && isSongbookActiveRef.current) {
          setIsYieldedToSongbook(true);
          setIsPlaying(false);
          return;
        }
        const player = ensurePlayer();
        const result = await player.playBlob(blob, {
          fadeInMs: opts?.fadeInMs,
          fadeOutPreviousMs: opts?.fromAutoResume ? 0 : 250,
        });
        if (result === 'autoplay_blocked') {
          setIsPlaying(false);
          attachAutoplayWakeup(() => {
            void player.resume(opts?.fadeInMs ?? 700);
          });
        }
      } catch {
        setIsPlaying(false);
      }
    },
    [attachAutoplayWakeup, detachAutoplayWakeup, ensurePlayer, persistPref],
  );
  playTrackRef.current = playTrack;

  const togglePause = useCallback(async () => {
    const player = playerRef.current;
    const currentId = activeTrackIdRef.current;
    if (!currentId) {
      return;
    }
    if (!player || !player.hasLoadedTrack()) {
      await playTrack(currentId);
      return;
    }
    if (isPausedRef.current || !player.isPlaying() || isYieldedRef.current) {
      if (activeTrackRef.current?.kind === 'music' && hasActiveSongbookRef.current) {
        onStopSongbookRef.current?.();
      }
      detachAutoplayWakeup();
      userStoppedOrPausedRef.current = false;
      setIsPaused(false);
      setIsYieldedToSongbook(false);
      await player.resume(700);
    } else {
      detachAutoplayWakeup();
      userStoppedOrPausedRef.current = true;
      setIsPaused(true);
      await player.pause(600);
    }
  }, [detachAutoplayWakeup, playTrack]);

  const stop = useCallback(() => {
    detachAutoplayWakeup();
    playRequestTokenRef.current += 1;
    userStoppedOrPausedRef.current = true;
    activeTrackIdRef.current = null;
    setActiveTrackId(null);
    setIsPaused(false);
    setIsPlaying(false);
    setIsYieldedToSongbook(false);
    setCurrentTimeS(0);
    setDurationS(0);
    writeLocalString(AMBIENT_BGM_ACTIVE_KEY, null);
    persistPref({ active_track_id: null });
    void playerRef.current?.stop(600);
  }, [detachAutoplayWakeup, persistPref]);

  const nextTrack = useCallback(() => {
    const list = tracksRef.current;
    if (list.length === 0) return;
    const idx = list.findIndex((t) => t.track_id === activeTrackIdRef.current);
    const next = list[(idx + 1 + list.length) % list.length];
    if (next) {
      void playTrack(next.track_id);
    }
  }, [playTrack]);

  const prevTrack = useCallback(() => {
    const list = tracksRef.current;
    if (list.length === 0) return;
    const idx = list.findIndex((t) => t.track_id === activeTrackIdRef.current);
    const prev = list[(idx - 1 + list.length) % list.length];
    if (prev) {
      void playTrack(prev.track_id);
    }
  }, [playTrack]);

  const setVolume = useCallback(
    (nextVol: number) => {
      const clamped = Number.isFinite(nextVol) ? Math.max(0, Math.min(1, nextVol)) : 0.35;
      volumeRef.current = clamped;
      setVolumeState(clamped);
      playerRef.current?.setVolume(clamped);
      writeLocalString(AMBIENT_BGM_VOLUME_KEY, String(clamped));
      persistPref({ volume: clamped });
    },
    [persistPref],
  );

  const setPlayMode = useCallback(
    (mode: AmbientBgmPlayMode) => {
      setPlayModeState(mode);
      writeLocalString(AMBIENT_BGM_MODE_KEY, mode);
      persistPref({ play_mode: mode });
    },
    [persistPref],
  );

  const setAutoResume = useCallback(
    (enabled: boolean) => {
      setAutoResumeState(enabled);
      writeLocalString(AMBIENT_BGM_AUTO_RESUME_KEY, String(enabled));
      persistPref({ auto_resume: enabled });
    },
    [persistPref],
  );

  const setMicDucked = useCallback((ducked: boolean) => {
    setIsMicDucked(ducked);
    playerRef.current?.setMicDucked(ducked);
  }, []);

  const uploadTrack = useCallback(
    async (
      file: File,
      uploadOpts?: { title?: string; kind?: AmbientBgmKind; durationS?: number | null },
    ): Promise<AmbientBgmTrack> => {
      const client = apiRef.current;
      if (!client) {
        throw new Error('Chưa kết nối tới Backend sidecar.');
      }
      setIsUploading(true);
      try {
        const created = await client.uploadAmbientBgmTrack(file, uploadOpts);
        setTracks((prev) => [...prev, created]);
        return created;
      } finally {
        setIsUploading(false);
      }
    },
    [],
  );

  const updateTrack = useCallback(
    async (
      trackId: string,
      patch: { title?: string; kind?: AmbientBgmKind },
    ): Promise<AmbientBgmTrack> => {
      const client = apiRef.current;
      if (!client) {
        throw new Error('Chưa kết nối tới Backend sidecar.');
      }
      const updated = await client.updateAmbientBgmTrack(trackId, patch);
      setTracks((prev) => prev.map((t) => (t.track_id === trackId ? updated : t)));
      return updated;
    },
    [],
  );

  const deleteTrack = useCallback(
    async (trackId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        throw new Error('Chưa kết nối tới Backend sidecar.');
      }
      await client.deleteAmbientBgmTrack(trackId);
      setTracks((prev) => prev.filter((t) => t.track_id !== trackId));
      if (activeTrackIdRef.current === trackId) {
        stop();
      }
    },
    [stop],
  );

  const applyRemoteAction = useCallback(
    (payload: AppActionEventPayload) => {
      if (payload.action === 'bgm.set') {
        void playTrack(payload.track_id);
      } else if (payload.action === 'bgm.stop') {
        stop();
      } else if (payload.action === 'bgm.volume') {
        setVolume(payload.volume);
      }
    },
    [playTrack, setVolume, stop],
  );

  // Hydrate tracks & persisted preference when connection becomes ready
  useEffect(() => {
    if (!api || !connection) {
      return;
    }
    const connKey = `${connection.host}:${connection.port}`;
    if (hydratedConnKeyRef.current === connKey) {
      return;
    }
    let cancelled = false;

    const listPromise =
      typeof api.listAmbientBgmTracks === 'function'
        ? api.listAmbientBgmTracks().catch(() => null)
        : Promise.resolve(null);
    const prefPromise =
      typeof api.getAmbientBgmPreference === 'function'
        ? api.getAmbientBgmPreference().catch(() => null)
        : Promise.resolve(null);

    void Promise.all([listPromise, prefPromise]).then(([loadedTracks, pref]) => {
      if (cancelled || !loadedTracks) {
        return;
      }
      hydratedConnKeyRef.current = connKey;
      setTracks(loadedTracks);
      tracksRef.current = loadedTracks;

      let resolvedTrackId = activeTrackIdRef.current;
      let resolvedAutoResume = readStoredBool(AMBIENT_BGM_AUTO_RESUME_KEY, true);

      if (pref && pref.has_saved_preference) {
        resolvedTrackId = pref.active_track_id;
        resolvedAutoResume = pref.auto_resume;
        setVolumeState(pref.volume);
        volumeRef.current = pref.volume;
        playerRef.current?.setVolume(pref.volume);
        writeLocalString(AMBIENT_BGM_VOLUME_KEY, String(pref.volume));
        setPlayModeState(pref.play_mode);
        writeLocalString(AMBIENT_BGM_MODE_KEY, pref.play_mode);
        setAutoResumeState(pref.auto_resume);
        writeLocalString(AMBIENT_BGM_AUTO_RESUME_KEY, String(pref.auto_resume));
        activeTrackIdRef.current = resolvedTrackId;
        setActiveTrackId(resolvedTrackId);
        writeLocalString(AMBIENT_BGM_ACTIVE_KEY, resolvedTrackId);
      }

      if (
        resolvedAutoResume &&
        resolvedTrackId &&
        loadedTracks.some((t) => t.track_id === resolvedTrackId) &&
        !isMutedRef.current
      ) {
        void playTrackRef.current(resolvedTrackId, { fromAutoResume: true });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [api, connection]);

  // Sync TTS ducking & global mute
  useEffect(() => {
    playerRef.current?.setDucked(isSpeakingAudio);
  }, [isSpeakingAudio]);

  useEffect(() => {
    playerRef.current?.setMuted(isMuted);
  }, [isMuted]);

  // 2-layer Songbook coexistence: music yields & resumes; nature layers continuously
  useEffect(() => {
    const wasActive = prevSongbookActiveRef.current;
    prevSongbookActiveRef.current = isSongbookActive;
    if (wasActive === isSongbookActive) {
      return;
    }

    const current = activeTrackRef.current;
    if (!current || current.kind !== 'music') {
      if (!isSongbookActive && isYieldedRef.current) {
        setIsYieldedToSongbook(false);
      }
      return;
    }

    if (isSongbookActive && !isPausedRef.current) {
      playRequestTokenRef.current += 1;
      setIsYieldedToSongbook(true);
      void playerRef.current?.yieldToSongbook(300);
    } else if (!isSongbookActive && isYieldedRef.current && !userStoppedOrPausedRef.current) {
      setIsYieldedToSongbook(false);
      void playerRef.current?.resumeFromSongbook(800);
    }
  }, [isSongbookActive]);

  // Full cleanup on unmount
  useEffect(() => {
    return () => {
      detachAutoplayWakeup();
      playerRef.current?.dispose();
      playerRef.current = null;
    };
  }, [detachAutoplayWakeup]);

  return {
    tracks,
    activeTrackId,
    activeTrack,
    isPlaying,
    isPaused,
    isYieldedToSongbook,
    isLayeredWithSongbook,
    isDucked: isSpeakingAudio || isMicDucked,
    currentTimeS,
    durationS,
    volume,
    playMode,
    autoResume,
    isUploading,
    playTrack,
    togglePause,
    stop,
    nextTrack,
    prevTrack,
    setVolume,
    setPlayMode,
    setAutoResume,
    setMicDucked,
    uploadTrack,
    updateTrack,
    deleteTrack,
    applyRemoteAction,
  };
}
