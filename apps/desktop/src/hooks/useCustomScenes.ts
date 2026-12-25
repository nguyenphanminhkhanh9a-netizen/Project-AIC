import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import { extractVideoPosterMetadata } from '../lib/sceneMediaHelper';
import type { CustomSceneEntry, SidecarConnectionInfo } from '../lib/types';

export const ACTIVE_CUSTOM_SCENE_KEY = 'aic.stage.activeCustomSceneId';
export const LIVE_SCENE_MOTION_KEY = 'aic.stage.liveSceneMotion';

function readStoredString(key: string): string | null {
  try {
    const val = window.localStorage.getItem(key);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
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
  uploadScene: (file: File, title?: string) => Promise<CustomSceneEntry>;
  deleteScene: (sceneId: string) => Promise<void>;
  setLiveSceneMotionEnabled: (enabled: boolean) => void;
}

export function useCustomScenes(
  connection: SidecarConnectionInfo | null,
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

  const api = useMemo(() => (connection ? new SidecarApiClient(connection) : null), [connection]);

  const selectCustomScene = useCallback((sceneId: string | null) => {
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

  const setLiveSceneMotionEnabled = useCallback((enabled: boolean) => {
    setLiveSceneMotionEnabledState(enabled);
    try {
      window.localStorage.setItem(LIVE_SCENE_MOTION_KEY, String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, []);

  // Load custom scene list when sidecar connection becomes available (non-blocking)
  useEffect(() => {
    if (!api) {
      return;
    }
    let cancelled = false;
    void api
      .listCustomScenes()
      .then((scenes) => {
        if (cancelled) {
          return;
        }
        setCustomScenes(scenes);
        const currentId = activeSceneIdRef.current;
        if (currentId && !scenes.some((item) => item.scene_id === currentId)) {
          selectCustomScene(null);
        }
      })
      .catch(() => {
        // Keep stage smooth even if custom scene list fails to load
      });
    return () => {
      cancelled = true;
    };
  }, [api, selectCustomScene]);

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
    uploadScene,
    deleteScene,
    setLiveSceneMotionEnabled,
  };
}
