import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import { extractVideoPosterMetadata } from '../lib/sceneMediaHelper';
import type {
  CustomSceneEntry,
  ScenePreferenceUpdateRequest,
  ScenePresetId,
  SidecarConnectionInfo,
} from '../lib/types';

export const ACTIVE_CUSTOM_SCENE_KEY = 'aic.stage.activeCustomSceneId';
export const ACTIVE_SCENE_PRESET_KEY = 'aic.stage.activeScenePreset';
export const LIVE_SCENE_MOTION_KEY = 'aic.stage.liveSceneMotion';

function readStoredString(key: string): string | null {
  try {
    const val = window.localStorage.getItem(key);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

function readStoredPreset(): ScenePresetId {
  const val = readStoredString(ACTIVE_SCENE_PRESET_KEY);
  if (val === 'default' || val === 'cozy_study' || val === 'sunset_warm') {
    return val;
  }
  return 'default';
}

function readStoredBool(key: string, defaultValue: boolean): boolean {
  try {
    const val = window.localStorage.getItem(key);
    if (val === 'true') return true;
    if (val === 'false') return false;
    return defaultValue;
  } catch {
    return defaultValue;
  }
}

function safeRevoke(url: string | null | undefined): void {
  if (!url) {
    return;
  }
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {
    // Ignore revoke errors in test environments
  }
}

export interface UseCustomScenesOptions {
  onHydratePresetScene?: (preset: ScenePresetId) => void;
}

export interface UseCustomScenesResult {
  customScenes: CustomSceneEntry[];
  activeCustomSceneId: string | null;
  activeCustomScene: CustomSceneEntry | null;
  thumbUrls: Record<string, string>;
  activeMediaUrl: string | null;
  activeThumbUrl: string | null;
  liveSceneMotionEnabled: boolean;
  isUploading: boolean;
  selectCustomScene: (sceneId: string | null) => void;
  syncCustomSceneFromServer: (sceneId: string | null) => void;
  persistPresetScene: (preset: ScenePresetId) => void;
  uploadScene: (file: File, title?: string) => Promise<CustomSceneEntry>;
  deleteScene: (sceneId: string) => Promise<void>;
  setLiveSceneMotionEnabled: (enabled: boolean) => void;
}

export function useCustomScenes(
  connection: SidecarConnectionInfo | null,
  options?: UseCustomScenesOptions,
): UseCustomScenesResult {
  const [customScenes, setCustomScenes] = useState<CustomSceneEntry[]>([]);
  const [activeCustomSceneId, setActiveCustomSceneId] = useState<string | null>(() =>
    readStoredString(ACTIVE_CUSTOM_SCENE_KEY),
  );
  const [liveSceneMotionEnabled, setLiveSceneMotionEnabledState] = useState<boolean>(() =>
    readStoredBool(LIVE_SCENE_MOTION_KEY, true),
  );
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [activeMedia, setActiveMedia] = useState<{ sceneId: string; url: string } | null>(null);
  const [isUploading, setIsUploading] = useState(false);

  const thumbUrlsRef = useRef<Record<string, string>>({});
  thumbUrlsRef.current = thumbUrls;
  const activeMediaRef = useRef<{ sceneId: string; url: string } | null>(null);
  activeMediaRef.current = activeMedia;
  const activeSceneIdRef = useRef<string | null>(activeCustomSceneId);
  activeSceneIdRef.current = activeCustomSceneId;
  const liveMotionRef = useRef<boolean>(liveSceneMotionEnabled);
  liveMotionRef.current = liveSceneMotionEnabled;
  const onHydratePresetSceneRef = useRef(options?.onHydratePresetScene);
  onHydratePresetSceneRef.current = options?.onHydratePresetScene;
  const prefSaveChainRef = useRef<Promise<void>>(Promise.resolve());

  const api = useMemo(() => (connection ? new SidecarApiClient(connection) : null), [connection]);

  const persistScenePreference = useCallback(
    (patch: ScenePreferenceUpdateRequest) => {
      if (!api || typeof api.updateScenePreference !== 'function') {
        return;
      }
      const run = async () => {
        try {
          await api.updateScenePreference(patch);
        } catch {
          // Keep local UI state responsive even if backend persistence fails transiently
        }
      };
      prefSaveChainRef.current = prefSaveChainRef.current.then(run, run);
    },
    [api],
  );

  const applyLocalCustomScene = useCallback((sceneId: string | null) => {
    setActiveCustomSceneId(sceneId);
    try {
      if (sceneId) {
        window.localStorage.setItem(ACTIVE_CUSTOM_SCENE_KEY, sceneId);
      } else {
        window.localStorage.removeItem(ACTIVE_CUSTOM_SCENE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  const selectCustomScene = useCallback(
    (sceneId: string | null) => {
      applyLocalCustomScene(sceneId);
      persistScenePreference({ custom_scene_id: sceneId });
    },
    [applyLocalCustomScene, persistScenePreference],
  );

  const persistPresetScene = useCallback(
    (preset: ScenePresetId) => {
      applyLocalCustomScene(null);
      try {
        window.localStorage.setItem(ACTIVE_SCENE_PRESET_KEY, preset);
      } catch {
        // Ignore storage errors
      }
      persistScenePreference({ preset_scene: preset, custom_scene_id: null });
    },
    [applyLocalCustomScene, persistScenePreference],
  );

  const setLiveSceneMotionEnabled = useCallback(
    (enabled: boolean) => {
      setLiveSceneMotionEnabledState(enabled);
      try {
        window.localStorage.setItem(LIVE_SCENE_MOTION_KEY, String(enabled));
      } catch {
        // Ignore storage errors
      }
      persistScenePreference({ live_motion_enabled: enabled });
    },
    [persistScenePreference],
  );

  // Load custom scene list & SQLite scene preference when sidecar connection becomes available
  useEffect(() => {
    if (!api) {
      return;
    }
    let cancelled = false;
    const prefPromise =
      typeof api.getScenePreference === 'function'
        ? api.getScenePreference().catch(() => null)
        : Promise.resolve(null);

    void Promise.all([api.listCustomScenes(), prefPromise])
      .then(([scenes, pref]) => {
        if (cancelled) {
          return;
        }
        setCustomScenes(scenes);

        const hasValidPrefShape =
          pref !== null &&
          typeof pref === 'object' &&
          typeof pref.has_saved_preference === 'boolean';

        if (hasValidPrefShape && pref.has_saved_preference) {
          const nextPreset: ScenePresetId =
            pref.preset_scene === 'cozy_study' || pref.preset_scene === 'sunset_warm'
              ? pref.preset_scene
              : 'default';
          onHydratePresetSceneRef.current?.(nextPreset);
          try {
            window.localStorage.setItem(ACTIVE_SCENE_PRESET_KEY, nextPreset);
          } catch {
            // Ignore storage errors
          }

          if (typeof pref.live_motion_enabled === 'boolean') {
            setLiveSceneMotionEnabledState(pref.live_motion_enabled);
            try {
              window.localStorage.setItem(LIVE_SCENE_MOTION_KEY, String(pref.live_motion_enabled));
            } catch {
              // Ignore storage errors
            }
          }

          const nextCustomId =
            pref.custom_scene_id && scenes.some((item) => item.scene_id === pref.custom_scene_id)
              ? pref.custom_scene_id
              : null;
          applyLocalCustomScene(nextCustomId);
          return;
        }

        const currentId = activeSceneIdRef.current;
        const validId =
          currentId && scenes.some((item) => item.scene_id === currentId) ? currentId : null;
        if (currentId && !validId) {
          applyLocalCustomScene(null);
        }
        if (hasValidPrefShape && !pref.has_saved_preference) {
          persistScenePreference({
            preset_scene: readStoredPreset(),
            custom_scene_id: validId,
            live_motion_enabled: liveMotionRef.current,
          });
        }
      })
      .catch(() => {
        // Keep stage smooth even if custom scene list fails to load
      });
    return () => {
      cancelled = true;
    };
  }, [api, applyLocalCustomScene, persistScenePreference]);

  // Fetch thumbnail blob URLs lazily for entries with thumbnails
  useEffect(() => {
    if (!api) {
      return;
    }
    let cancelled = false;
    const missing = customScenes.filter(
      (scene) => scene.has_thumbnail && !thumbUrlsRef.current[scene.scene_id],
    );
    if (missing.length === 0) {
      return;
    }
    for (const scene of missing) {
      void api
        .fetchCustomSceneThumbBlob(scene.scene_id)
        .then((blob) => {
          if (cancelled) {
            return;
          }
          const url = URL.createObjectURL(blob);
          setThumbUrls((prev) => {
            if (prev[scene.scene_id]) {
              safeRevoke(url);
              return prev;
            }
            return { ...prev, [scene.scene_id]: url };
          });
        })
        .catch(() => {
          // Ignore missing thumbnail gracefully
        });
    }
    return () => {
      cancelled = true;
    };
  }, [api, customScenes]);

  const activeSceneExists = Boolean(
    activeCustomSceneId && customScenes.some((item) => item.scene_id === activeCustomSceneId),
  );

  // Fetch original media blob ONLY for the currently active custom scene
  useEffect(() => {
    if (!api || !activeCustomSceneId) {
      if (activeMediaRef.current) {
        safeRevoke(activeMediaRef.current.url);
        activeMediaRef.current = null;
      }
      setActiveMedia(null);
      return;
    }
    if (activeMediaRef.current && activeMediaRef.current.sceneId !== activeCustomSceneId) {
      safeRevoke(activeMediaRef.current.url);
      activeMediaRef.current = null;
      setActiveMedia(null);
    }
    if (!activeSceneExists) {
      return;
    }

    let cancelled = false;
    void api
      .fetchCustomSceneMediaBlob(activeCustomSceneId)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        setActiveMedia((prev) => {
          if (prev && prev.url !== nextUrl) {
            safeRevoke(prev.url);
          }
          return { sceneId: activeCustomSceneId, url: nextUrl };
        });
      })
      .catch(() => {
        if (!cancelled) {
          setActiveMedia((prev) => {
            if (prev) {
              safeRevoke(prev.url);
            }
            return null;
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [api, activeCustomSceneId, activeSceneExists]);

  // Revoke all blob URLs on unmount
  useEffect(() => {
    return () => {
      for (const url of Object.values(thumbUrlsRef.current)) {
        safeRevoke(url);
      }
      thumbUrlsRef.current = {};
      if (activeMediaRef.current) {
        safeRevoke(activeMediaRef.current.url);
        activeMediaRef.current = null;
      }
    };
  }, []);

  const uploadScene = useCallback(
    async (file: File, title?: string): Promise<CustomSceneEntry> => {
      if (!api) {
        throw new Error('Máy chủ nền chưa sẵn sàng để thêm hình nền.');
      }
      setIsUploading(true);
      try {
        const isVideo =
          file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name || '');
        const videoMeta = isVideo
          ? await extractVideoPosterMetadata(file)
          : { thumbnail: null, width: null, height: null, durationS: null };

        const created = await api.uploadCustomScene(file, {
          title,
          thumbnail: videoMeta.thumbnail,
          width: videoMeta.width,
          height: videoMeta.height,
          durationS: videoMeta.durationS,
        });

        setCustomScenes((prev) => [...prev, created]);
        selectCustomScene(created.scene_id);
        return created;
      } finally {
        setIsUploading(false);
      }
    },
    [api, selectCustomScene],
  );

  const deleteScene = useCallback(
    async (sceneId: string): Promise<void> => {
      if (!api) {
        throw new Error('Máy chủ nền chưa sẵn sàng để xoá hình nền.');
      }
      await api.deleteCustomScene(sceneId);
      setCustomScenes((prev) => prev.filter((item) => item.scene_id !== sceneId));
      setThumbUrls((prev) => {
        const existing = prev[sceneId];
        if (!existing) {
          return prev;
        }
        safeRevoke(existing);
        const next = { ...prev };
        delete next[sceneId];
        return next;
      });
      if (activeSceneIdRef.current === sceneId) {
        selectCustomScene(null);
      }
    },
    [api, selectCustomScene],
  );

  const activeCustomScene = useMemo(() => {
    if (!activeCustomSceneId) {
      return null;
    }
    return customScenes.find((item) => item.scene_id === activeCustomSceneId) ?? null;
  }, [activeCustomSceneId, customScenes]);

  const activeThumbUrl = activeCustomScene ? (thumbUrls[activeCustomScene.scene_id] ?? null) : null;
  const activeMediaUrl =
    activeMedia && activeMedia.sceneId === activeCustomSceneId ? activeMedia.url : null;

  return {
    customScenes,
    activeCustomSceneId,
    activeCustomScene,
    thumbUrls,
    activeMediaUrl,
    activeThumbUrl,
    liveSceneMotionEnabled,
    isUploading,
    selectCustomScene,
    syncCustomSceneFromServer: applyLocalCustomScene,
    persistPresetScene,
    uploadScene,
    deleteScene,
    setLiveSceneMotionEnabled,
  };
}
