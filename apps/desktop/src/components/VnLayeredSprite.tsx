import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AdaptiveLightingProfile } from '../lib/sceneLighting';
import {
  type BakedBottomMaskMode,
  bakeLightingBitmap,
  buildLightingProfileKey,
  loadRawImageElement,
} from '../lib/sceneLightingBaker';
import type { MouthLevel, VnRenderState } from '../lib/types';

export interface VnLayeredSpriteProps {
  vnState: VnRenderState;
  characterId: string;
  characterName: string;
  emotionLabel: string;
  isSpeaking: boolean;
  mouthLevel: MouthLevel;
  loadVnAssetBlob: (characterId: string, relPath: string) => Promise<Blob>;
  className?: string;
  draggable?: boolean;
  lightingProfile?: AdaptiveLightingProfile | null;
  adaptiveLightingActive?: boolean;
  enableBakedLighting?: boolean;
  bakedBottomMask?: BakedBottomMaskMode;
  animationsPaused?: boolean;
  onLoadError?: () => void;
  onIdleDecay?: () => void;
  onVisualReady?: (key: string) => void;
  onLightingSourceReady?: (img: HTMLImageElement, cacheKey: string) => void;
}

interface ShellSnapshot {
  poseKey: string;
  vnState: VnRenderState;
}

function toPercentStyle(
  rect: { x: number; y: number; w: number; h: number },
  canvas: { width: number; height: number },
  zIndex: number,
): React.CSSProperties {
  const safeW = Math.max(1, canvas.width);
  const safeH = Math.max(1, canvas.height);
  return {
    left: `${(rect.x / safeW) * 100}%`,
    top: `${(rect.y / safeH) * 100}%`,
    width: `${(rect.w / safeW) * 100}%`,
    height: `${(rect.h / safeH) * 100}%`,
    zIndex,
  };
}

function shouldIdleDecay(vnState: VnRenderState): boolean {
  if (vnState.emotion === 'surprised' || vnState.emotion === 'angry' || vnState.emotion === 'pout') {
    return true;
  }
  return vnState.emotion === 'happy' && vnState.intensity >= 0.7;
}

function supportsImageDecode(): boolean {
  return (
    typeof HTMLImageElement !== 'undefined' &&
    typeof HTMLImageElement.prototype.decode === 'function'
  );
}

async function predecodeBlobUrl(url: string): Promise<void> {
  if (typeof Image === 'undefined') {
    return;
  }
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    // Fallback to browser <img> decode on render if synthetic blob decode fails
  }
}

const MAX_BAKED_ENTRIES = 24;
const MAX_RAW_IMAGE_CACHE_ENTRIES = 24;

const isValidOffDomRawImg = (
  img: HTMLImageElement | null | undefined,
  rawUrl: string,
  liveDomImg?: HTMLImageElement | null,
): img is HTMLImageElement =>
  Boolean(
    img &&
      img !== liveDomImg &&
      !img.isConnected &&
      img.complete &&
      img.naturalWidth > 0 &&
      img.dataset?.isBaked !== 'true' &&
      (!img.getAttribute || img.getAttribute('src') === rawUrl) &&
      (!rawUrl.startsWith('blob:') || img.src === rawUrl),
  );

export const VnLayeredSprite: React.FC<VnLayeredSpriteProps> = ({
  vnState,
  characterId,
  characterName,
  emotionLabel,
  isSpeaking,
  mouthLevel,
  loadVnAssetBlob,
  className = '',
  draggable = false,
  lightingProfile = null,
  adaptiveLightingActive = false,
  enableBakedLighting = false,
  bakedBottomMask = 'none',
  animationsPaused = false,
  onLoadError,
  onIdleDecay,
  onVisualReady,
  onLightingSourceReady,
}) => {
  const poseKey = `${characterId}:${vnState.outfit_id}:${vnState.pose_id}`;
  const vnIdentityKey = `${poseKey}|${vnState.variant_id}|${vnState.emotion}|${vnState.intensity}|${vnState.body_path}`;
  const preloadKey = `${poseKey}|${vnState.body_path}|${vnState.eye_paths.join(',')}|${vnState.mouth_paths.join(',')}|${(vnState.pose_preload_paths ?? []).join(',')}`;
  const idleDecayKey = `${vnIdentityKey}|${vnState.idle_decay_seconds}`;

  const vnStateRef = useRef<VnRenderState>(vnState);
  vnStateRef.current = vnState;

  const [currentShell, setCurrentShell] = useState<ShellSnapshot>({ poseKey, vnState });
  const [outgoingShell, setOutgoingShell] = useState<ShellSnapshot | null>(null);
  const [fadingIn, setFadingIn] = useState(false);
  const [blinkFrameIndex, setBlinkFrameIndex] = useState(0);
  const [decayedToNeutral, setDecayedToNeutral] = useState(false);
  const [activeMotion, setActiveMotion] = useState<string>('');
  const [assetVersion, setAssetVersion] = useState(0);
  const [bakeVersion, setBakeVersion] = useState(0);

  const poseCacheRef = useRef<Map<string, Map<string, string>>>(new Map());
  const bakedCacheRef = useRef<Map<string, string>>(new Map());
  const rawImageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const rawBodyImgRef = useRef<{ src: string; img: HTMLImageElement } | null>(null);
  const currentShellRef = useRef<ShellSnapshot>(currentShell);
  const outgoingShellRef = useRef<ShellSnapshot | null>(null);
  const pendingNextShellRef = useRef<ShellSnapshot | null>(null);
  const poseTransitionTimerRef = useRef<number | null>(null);
  const poseRafRef = useRef<number | null>(null);
  const poseRaf2Ref = useRef<number | null>(null);
  const prevEmotionRef = useRef<string>(vnState.emotion);
  const motionTimerRef = useRef<number | null>(null);
  const loadErrorCbRef = useRef(onLoadError);
  loadErrorCbRef.current = onLoadError;
  const idleDecayCbRef = useRef(onIdleDecay);
  idleDecayCbRef.current = onIdleDecay;
  const visualReadyCbRef = useRef(onVisualReady);
  visualReadyCbRef.current = onVisualReady;
  const lightingSourceReadyCbRef = useRef(onLightingSourceReady);
  lightingSourceReadyCbRef.current = onLightingSourceReady;
  const lastReportedLightingKeyRef = useRef<string | null>(null);
  const lastReportedReadyKeyRef = useRef<string | null>(null);
  const currentBodyImgRef = useRef<HTMLImageElement | null>(null);
  const hasRevealedInitialRef = useRef(false);
  const readyRaf1Ref = useRef<number | null>(null);
  const readyRaf2Ref = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const safeRevokeUrl = useCallback((url: string) => {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }, []);

  const lightingKey = buildLightingProfileKey(lightingProfile, adaptiveLightingActive);
  const lightingKeyRef = useRef<string>(lightingKey);
  lightingKeyRef.current = lightingKey;
  const bakedBottomMaskRef = useRef<BakedBottomMaskMode>(bakedBottomMask);
  bakedBottomMaskRef.current = bakedBottomMask;

  const collectProtectedBakedKeys = useCallback(
    (activeKey: string, activeBottomMask: BakedBottomMaskMode): Set<string> => {
      const protectedKeys = new Set<string>();
      const addShellKeys = (shell: ShellSnapshot | null) => {
        if (!shell) {
          return;
        }
        const poseMap = poseCacheRef.current.get(shell.poseKey);
        if (!poseMap) {
          return;
        }
        const bodyUrl = poseMap.get(shell.vnState.body_path);
        if (bodyUrl) {
          protectedKeys.add(`${bodyUrl}|${activeKey}|body|${activeBottomMask}`);
        }
        const faceRelPaths = [
          ...shell.vnState.eye_paths,
          ...shell.vnState.mouth_paths,
          ...(shell.vnState.neutral_eye_paths ?? []),
          ...(shell.vnState.neutral_mouth_paths ?? []),
        ];
        for (const rel of faceRelPaths) {
          const faceUrl = poseMap.get(rel);
          if (faceUrl) {
            protectedKeys.add(`${faceUrl}|${activeKey}|face|none`);
          }
        }
      };
      addShellKeys(currentShellRef.current);
      addShellKeys(outgoingShellRef.current);
      return protectedKeys;
    },
    [],
  );

  const storeBakedUrl = useCallback(
    (cacheKey: string, bakedUrl: string) => {
      const cache = bakedCacheRef.current;
      if (cache.has(cacheKey)) {
        const existing = cache.get(cacheKey);
        if (existing && existing !== bakedUrl) {
          safeRevokeUrl(existing);
        }
        cache.delete(cacheKey);
      } else if (cache.size >= MAX_BAKED_ENTRIES) {
        const protectedKeys = collectProtectedBakedKeys(
          lightingKeyRef.current,
          bakedBottomMaskRef.current,
        );
        for (const oldKey of Array.from(cache.keys())) {
          if (cache.size < MAX_BAKED_ENTRIES) {
            break;
          }
          if (protectedKeys.has(oldKey)) {
            continue;
          }
          const oldUrl = cache.get(oldKey);
          cache.delete(oldKey);
          if (oldUrl) {
            safeRevokeUrl(oldUrl);
          }
        }
      }
      cache.set(cacheKey, bakedUrl);
    },
    [collectProtectedBakedKeys, safeRevokeUrl],
  );

  const revokePoseUrls = useCallback(
    (targetPoseKey: string) => {
      const map = poseCacheRef.current.get(targetPoseKey);
      if (!map) {
        return;
      }
      for (const rawUrl of map.values()) {
        rawImageCacheRef.current.delete(rawUrl);
        if (rawBodyImgRef.current?.src === rawUrl) {
          rawBodyImgRef.current = null;
        }
        const bakedPrefix = `${rawUrl}|`;
        for (const [bakedKey, bakedUrl] of Array.from(bakedCacheRef.current.entries())) {
          if (bakedKey.startsWith(bakedPrefix)) {
            safeRevokeUrl(bakedUrl);
            bakedCacheRef.current.delete(bakedKey);
          }
        }
        safeRevokeUrl(rawUrl);
      }
      poseCacheRef.current.delete(targetPoseKey);
    },
    [safeRevokeUrl],
  );

  const touchPoseLru = useCallback((targetPoseKey: string) => {
    const map = poseCacheRef.current.get(targetPoseKey);
    if (!map) {
      return;
    }
    poseCacheRef.current.delete(targetPoseKey);
    poseCacheRef.current.set(targetPoseKey, map);
  }, []);

  const evictExcessPoses = useCallback(() => {
    const MAX_CACHED_POSES = 6;
    const cache = poseCacheRef.current;
    if (cache.size <= MAX_CACHED_POSES) {
      return;
    }
    const protectedKeys = new Set<string>([currentShellRef.current.poseKey]);
    if (outgoingShellRef.current) {
      protectedKeys.add(outgoingShellRef.current.poseKey);
    }
    if (pendingNextShellRef.current) {
      protectedKeys.add(pendingNextShellRef.current.poseKey);
    }
    for (const key of Array.from(cache.keys())) {
      if (cache.size <= MAX_CACHED_POSES) {
        break;
      }
      if (!protectedKeys.has(key)) {
        revokePoseUrls(key);
      }
    }
  }, [revokePoseUrls]);

  const isPoseReady = useCallback((targetPoseKey: string, state: VnRenderState): boolean => {
    const poseMap = poseCacheRef.current.get(targetPoseKey);
    if (!poseMap || !poseMap.has(state.body_path)) {
      return false;
    }
    if (state.eye_paths[0] && !poseMap.has(state.eye_paths[0])) {
      return false;
    }
    if (state.mouth_paths[0] && !poseMap.has(state.mouth_paths[0])) {
      return false;
    }
    return true;
  }, []);

  const commitPoseSwap = useCallback(
    (nextShell: ShellSnapshot) => {
      if (poseTransitionTimerRef.current !== null) {
        window.clearTimeout(poseTransitionTimerRef.current);
        poseTransitionTimerRef.current = null;
      }
      if (poseRafRef.current !== null) {
        window.cancelAnimationFrame(poseRafRef.current);
        poseRafRef.current = null;
      }
      if (poseRaf2Ref.current !== null) {
        window.cancelAnimationFrame(poseRaf2Ref.current);
        poseRaf2Ref.current = null;
      }

      const prev = currentShellRef.current;
      if (prev.poseKey === nextShell.poseKey) {
        currentShellRef.current = nextShell;
        setCurrentShell(nextShell);
        return;
      }

      outgoingShellRef.current = prev;
      currentShellRef.current = nextShell;
      touchPoseLru(nextShell.poseKey);
      setOutgoingShell(prev);
      setCurrentShell(nextShell);
      setFadingIn(false);

      poseRafRef.current = window.requestAnimationFrame(() => {
        poseRafRef.current = null;
        poseRaf2Ref.current = window.requestAnimationFrame(() => {
          poseRaf2Ref.current = null;
          setFadingIn(true);
        });
      });

      poseTransitionTimerRef.current = window.setTimeout(() => {
        outgoingShellRef.current = null;
        setOutgoingShell(null);
        setFadingIn(false);
        evictExcessPoses();
        poseTransitionTimerRef.current = null;
      }, 220);
    },
    [evictExcessPoses, touchPoseLru],
  );

  const commitPoseSwapRef = useRef(commitPoseSwap);
  commitPoseSwapRef.current = commitPoseSwap;

  // Preload all pose assets in 2 stages: Critical-3 first, then secondary frames in background
  useEffect(() => {
    let cancelled = false;
    const activeState = vnStateRef.current;

    const criticalPaths: string[] = [];
    const pushUnique = (list: string[], rel: string | undefined) => {
      if (rel && !list.includes(rel)) {
        list.push(rel);
      }
    };
    pushUnique(criticalPaths, activeState.body_path);
    pushUnique(criticalPaths, activeState.eye_paths[0]);
    pushUnique(criticalPaths, activeState.mouth_paths[0]);

    const secondaryPaths: string[] = [];
    for (const rel of [
      ...activeState.eye_paths.slice(1),
      ...activeState.mouth_paths.slice(1),
      ...(activeState.neutral_eye_paths ?? []),
      ...(activeState.neutral_mouth_paths ?? []),
      ...(activeState.pose_preload_paths ?? []),
    ]) {
      if (rel && !criticalPaths.includes(rel)) {
        pushUnique(secondaryPaths, rel);
      }
    }

    let poseMap = poseCacheRef.current.get(poseKey);
    if (!poseMap) {
      poseMap = new Map<string, string>();
      poseCacheRef.current.set(poseKey, poseMap);
    } else {
      touchPoseLru(poseKey);
    }

    const fetchAndStore = async (relPath: string, isCritical: boolean) => {
      try {
        const blob = await loadVnAssetBlob(characterId, relPath);
        const url = URL.createObjectURL(blob);
        if (supportsImageDecode()) {
          await predecodeBlobUrl(url);
        }
        if (cancelled || !mountedRef.current) {
          safeRevokeUrl(url);
          return;
        }
        const activeMap = poseCacheRef.current.get(poseKey);
        if (!activeMap) {
          safeRevokeUrl(url);
          return;
        }
        const prevUrl = activeMap.get(relPath);
        if (prevUrl) {
          safeRevokeUrl(prevUrl);
        }
        activeMap.set(relPath, url);
        setAssetVersion((v) => v + 1);

        const pending = pendingNextShellRef.current;
        if (pending && pending.poseKey === poseKey && isPoseReady(poseKey, pending.vnState)) {
          pendingNextShellRef.current = null;
          commitPoseSwapRef.current(pending);
        }
      } catch {
        if (isCritical && !cancelled && relPath === activeState.body_path) {
          if (pendingNextShellRef.current?.poseKey === poseKey) {
            pendingNextShellRef.current = null;
          }
          loadErrorCbRef.current?.();
        }
      }
    };

    const criticalMissing = criticalPaths.filter((rel) => !poseMap?.has(rel));
    const secondaryMissing = secondaryPaths.filter((rel) => !poseMap?.has(rel));

    if (criticalMissing.length === 0) {
      const pending = pendingNextShellRef.current;
      if (pending && pending.poseKey === poseKey && isPoseReady(poseKey, pending.vnState)) {
        pendingNextShellRef.current = null;
        commitPoseSwapRef.current(pending);
      }
      if (secondaryMissing.length > 0) {
        void Promise.all(secondaryMissing.map((relPath) => fetchAndStore(relPath, false)));
      }
      return () => {
        cancelled = true;
      };
    }

    void Promise.all(criticalMissing.map((relPath) => fetchAndStore(relPath, true))).then(() => {
      if (cancelled || !mountedRef.current || secondaryMissing.length === 0) {
        return;
      }
      const activeMap = poseCacheRef.current.get(poseKey);
      const remainingSecondary = secondaryMissing.filter((rel) => !activeMap?.has(rel));
      if (remainingSecondary.length > 0) {
        void Promise.all(remainingSecondary.map((relPath) => fetchAndStore(relPath, false)));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [characterId, isPoseReady, loadVnAssetBlob, poseKey, preloadKey, safeRevokeUrl, touchPoseLru]);

  // Handle same-pose 0ms update vs cross-pose True Preload-Before-Swap (keyed on vnIdentityKey)
  useEffect(() => {
    const activeState = vnStateRef.current;
    setDecayedToNeutral(false);
    const prev = currentShellRef.current;

    if (prev.poseKey === poseKey) {
      pendingNextShellRef.current = null;
      const updated: ShellSnapshot = { poseKey, vnState: activeState };
      currentShellRef.current = updated;
      setCurrentShell(updated);
      return;
    }

    const nextShell: ShellSnapshot = { poseKey, vnState: activeState };
    if (isPoseReady(poseKey, activeState)) {
      pendingNextShellRef.current = null;
      commitPoseSwap(nextShell);
    } else {
      pendingNextShellRef.current = nextShell;
    }
  }, [poseKey, vnIdentityKey, isPoseReady, commitPoseSwap]);

  // Trigger ATL micro-reaction ONLY when emotion actually changes (not on mount or pose/variant switch)
  useEffect(() => {
    if (decayedToNeutral) {
      if (motionTimerRef.current !== null) {
        window.clearTimeout(motionTimerRef.current);
        motionTimerRef.current = null;
      }
      setActiveMotion('');
      return;
    }

    const emotionChanged = vnState.emotion !== prevEmotionRef.current;
    prevEmotionRef.current = vnState.emotion;

    if (!emotionChanged) {
      return;
    }

    if (motionTimerRef.current !== null) {
      window.clearTimeout(motionTimerRef.current);
      motionTimerRef.current = null;
    }

    if (vnState.motion && vnState.motion !== 'none') {
      setActiveMotion(vnState.motion);
      motionTimerRef.current = window.setTimeout(() => {
        setActiveMotion('');
        motionTimerRef.current = null;
      }, 450);
    } else {
      setActiveMotion('');
    }
  }, [vnState.emotion, vnState.motion, decayedToNeutral]);

  const effectiveEyePaths = useMemo(() => {
    const state = currentShell.vnState;
    if (decayedToNeutral && state.neutral_eye_paths && state.neutral_eye_paths.length > 0) {
      return state.neutral_eye_paths;
    }
    return state.eye_paths;
  }, [currentShell.vnState, decayedToNeutral]);

  const effectiveMouthPaths = useMemo(() => {
    const state = currentShell.vnState;
    if (decayedToNeutral && state.neutral_mouth_paths && state.neutral_mouth_paths.length > 0) {
      return state.neutral_mouth_paths;
    }
    return state.mouth_paths;
  }, [currentShell.vnState, decayedToNeutral]);

  const effectiveBlink = decayedToNeutral
    ? (currentShell.vnState.neutral_blink ?? true)
    : currentShell.vnState.blink;

  // Auto-Blink loop (2800-5200ms)
  useEffect(() => {
    setBlinkFrameIndex(0);
    const eyeCount = effectiveEyePaths.length;
    if (animationsPaused || !effectiveBlink || eyeCount <= 1) {
      return;
    }

    let cancelled = false;
    const timers: number[] = [];

    const scheduleNextBlink = () => {
      if (cancelled) {
        return;
      }
      const delay = 2800 + Math.floor(Math.random() * 2400);
      const waitTimer = window.setTimeout(() => {
        if (cancelled) {
          return;
        }
        if (eyeCount >= 3) {
          setBlinkFrameIndex(1);
          timers.push(
            window.setTimeout(() => {
              if (cancelled) return;
              setBlinkFrameIndex(2);
              timers.push(
                window.setTimeout(() => {
                  if (cancelled) return;
                  setBlinkFrameIndex(1);
                  timers.push(
                    window.setTimeout(() => {
                      if (cancelled) return;
                      setBlinkFrameIndex(0);
                      scheduleNextBlink();
                    }, 60),
                  );
                }, 85),
              );
            }, 60),
          );
        } else {
          setBlinkFrameIndex(1);
          timers.push(
            window.setTimeout(() => {
              if (cancelled) return;
              setBlinkFrameIndex(0);
              scheduleNextBlink();
            }, 85),
          );
        }
      }, delay);
      timers.push(waitTimer);
    };

    scheduleNextBlink();

    return () => {
      cancelled = true;
      for (const id of timers) {
        window.clearTimeout(id);
      }
    };
  }, [animationsPaused, effectiveBlink, effectiveEyePaths.length, vnIdentityKey, decayedToNeutral]);

  // Idle Decay after strong emotion when silent (keyed on stable idleDecayKey)
  useEffect(() => {
    const activeState = vnStateRef.current;
    if (isSpeaking || !shouldIdleDecay(activeState)) {
      return;
    }
    const decayMs = Math.max(5, activeState.idle_decay_seconds ?? 25) * 1000;
    const timer = window.setTimeout(() => {
      setDecayedToNeutral(true);
      idleDecayCbRef.current?.();
    }, decayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isSpeaking, idleDecayKey]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    const poseCache = poseCacheRef.current;
    const bakedCache = bakedCacheRef.current;
    const rawImageCache = rawImageCacheRef.current;
    return () => {
      mountedRef.current = false;
      pendingNextShellRef.current = null;
      if (poseTransitionTimerRef.current !== null) {
        window.clearTimeout(poseTransitionTimerRef.current);
      }
      if (motionTimerRef.current !== null) {
        window.clearTimeout(motionTimerRef.current);
      }
      if (poseRafRef.current !== null) {
        window.cancelAnimationFrame(poseRafRef.current);
      }
      if (poseRaf2Ref.current !== null) {
        window.cancelAnimationFrame(poseRaf2Ref.current);
      }
      for (const map of poseCache.values()) {
        for (const url of map.values()) {
          safeRevokeUrl(url);
        }
      }
      poseCache.clear();
      for (const url of bakedCache.values()) {
        safeRevokeUrl(url);
      }
      bakedCache.clear();
      rawImageCache.clear();
      rawBodyImgRef.current = null;
    };
  }, [safeRevokeUrl]);

  const activeMouthIndex = useMemo(() => {
    const count = effectiveMouthPaths.length;
    if (count <= 1) {
      return 0;
    }
    if (!isSpeaking && mouthLevel === 0) {
      return 0;
    }
    return Math.max(0, Math.min(mouthLevel, count - 1));
  }, [effectiveMouthPaths.length, isSpeaking, mouthLevel]);

  const resolveUrl = (targetPoseKey: string, relPath: string): string | undefined => {
    void assetVersion;
    return poseCacheRef.current.get(targetPoseKey)?.get(relPath);
  };

  const currentReadyKey = `${characterId}:${currentShell.vnState.outfit_id}:${currentShell.vnState.pose_id}:${currentShell.vnState.body_path}`;
  const currentBodySrc = resolveUrl(currentShell.poseKey, currentShell.vnState.body_path);
  const currentBodySrcRef = useRef<string | undefined>(currentBodySrc);
  currentBodySrcRef.current = currentBodySrc;
  const currentPoseBlobsReady = isPoseReady(currentShell.poseKey, currentShell.vnState);

  if (currentPoseBlobsReady) {
    hasRevealedInitialRef.current = true;
  }

  useEffect(() => {
    hasRevealedInitialRef.current = false;
  }, [characterId]);

  const cancelReadyRafs = useCallback(() => {
    if (readyRaf1Ref.current !== null) {
      window.cancelAnimationFrame(readyRaf1Ref.current);
      readyRaf1Ref.current = null;
    }
    if (readyRaf2Ref.current !== null) {
      window.cancelAnimationFrame(readyRaf2Ref.current);
      readyRaf2Ref.current = null;
    }
  }, []);

  useEffect(() => () => cancelReadyRafs(), [cancelReadyRafs]);

  const reportCurrentVisualReady = useCallback(() => {
    if (!currentPoseBlobsReady) {
      return;
    }
    if (lastReportedReadyKeyRef.current === currentReadyKey) {
      return;
    }
    lastReportedReadyKeyRef.current = currentReadyKey;
    visualReadyCbRef.current?.(currentReadyKey);
  }, [currentPoseBlobsReady, currentReadyKey]);

  const getSafeRawBodyImg = useCallback(
    (fallbackEl?: HTMLImageElement | null): HTMLImageElement | null => {
      const activeBodySrc = currentBodySrcRef.current;
      if (!activeBodySrc) {
        return null;
      }
      if (
        rawBodyImgRef.current?.src === activeBodySrc &&
        isValidOffDomRawImg(rawBodyImgRef.current.img, activeBodySrc, currentBodyImgRef.current)
      ) {
        return rawBodyImgRef.current.img;
      }
      const cached = rawImageCacheRef.current.get(activeBodySrc);
      if (isValidOffDomRawImg(cached, activeBodySrc, currentBodyImgRef.current)) {
        rawBodyImgRef.current = { src: activeBodySrc, img: cached };
        return cached;
      }
      if (!enableBakedLighting) {
        const candidate = fallbackEl ?? currentBodyImgRef.current;
        if (
          candidate &&
          candidate.dataset.isBaked !== 'true' &&
          candidate.getAttribute('src') === activeBodySrc &&
          candidate.complete &&
          candidate.naturalWidth > 0
        ) {
          return candidate;
        }
      }
      return null;
    },
    [enableBakedLighting],
  );

  const reportLightingSource = useCallback(
    (imgEl: HTMLImageElement | null) => {
      const rawImg = getSafeRawBodyImg(imgEl);
      if (!rawImg) {
        return;
      }
      if (lastReportedLightingKeyRef.current === currentReadyKey) {
        return;
      }
      lastReportedLightingKeyRef.current = currentReadyKey;
      lightingSourceReadyCbRef.current?.(rawImg, currentReadyKey);
    },
    [currentReadyKey, getSafeRawBodyImg],
  );

  const scheduleAtomicVisualReady = useCallback(
    (imgEl: HTMLImageElement | null) => {
      if (!currentPoseBlobsReady) {
        return;
      }
      reportLightingSource(imgEl);
      if (!supportsImageDecode()) {
        reportCurrentVisualReady();
        return;
      }
      cancelReadyRafs();
      readyRaf1Ref.current = window.requestAnimationFrame(() => {
        readyRaf1Ref.current = null;
        readyRaf2Ref.current = window.requestAnimationFrame(() => {
          readyRaf2Ref.current = null;
          reportCurrentVisualReady();
        });
      });
    },
    [cancelReadyRafs, currentPoseBlobsReady, reportCurrentVisualReady, reportLightingSource],
  );

  useEffect(() => {
    if (!currentBodySrc) {
      return;
    }
    const rawImg = getSafeRawBodyImg();
    if (rawImg) {
      reportLightingSource(rawImg);
    }
  }, [currentBodySrc, currentReadyKey, getSafeRawBodyImg, reportLightingSource]);

  useEffect(() => {
    if (!currentPoseBlobsReady || !currentBodySrc) {
      return;
    }
    const imgEl = currentBodyImgRef.current;
    const rawImg = getSafeRawBodyImg(imgEl);
    if ((imgEl && imgEl.complete && imgEl.naturalWidth > 0) || !supportsImageDecode()) {
      scheduleAtomicVisualReady(rawImg);
      return () => {
        cancelReadyRafs();
      };
    }
    const fallbackTimer = window.setTimeout(() => {
      scheduleAtomicVisualReady(getSafeRawBodyImg());
    }, 1200);
    return () => {
      window.clearTimeout(fallbackTimer);
      cancelReadyRafs();
    };
  }, [
    cancelReadyRafs,
    currentBodySrc,
    currentPoseBlobsReady,
    getSafeRawBodyImg,
    scheduleAtomicVisualReady,
  ]);

  // Pre-bake body (and all active pose eye/mouth frames when lighting is active) once per pose/profile
  useEffect(() => {
    if (!enableBakedLighting || !currentBodySrc) {
      return;
    }
    let cancelled = false;
    const cache = bakedCacheRef.current;

    const cacheRawImage = (rawUrl: string, img: HTMLImageElement) => {
      const rawCache = rawImageCacheRef.current;
      if (rawCache.has(rawUrl)) {
        rawCache.delete(rawUrl);
      } else if (rawCache.size >= MAX_RAW_IMAGE_CACHE_ENTRIES) {
        const oldest = rawCache.keys().next().value;
        if (oldest !== undefined) {
          rawCache.delete(oldest);
        }
      }
      rawCache.set(rawUrl, img);
    };

    const resolveRawImage = async (rawUrl: string): Promise<HTMLImageElement | null> => {
      if (
        rawBodyImgRef.current?.src === rawUrl &&
        isValidOffDomRawImg(rawBodyImgRef.current.img, rawUrl, currentBodyImgRef.current)
      ) {
        return rawBodyImgRef.current.img;
      }
      const cachedRaw = rawImageCacheRef.current.get(rawUrl);
      if (isValidOffDomRawImg(cachedRaw, rawUrl, currentBodyImgRef.current)) {
        return cachedRaw;
      }
      const loaded = await loadRawImageElement(rawUrl);
      if (
        loaded &&
        !cancelled &&
        mountedRef.current &&
        isValidOffDomRawImg(loaded, rawUrl, currentBodyImgRef.current)
      ) {
        cacheRawImage(rawUrl, loaded);
        if (rawUrl === currentBodySrc) {
          rawBodyImgRef.current = { src: rawUrl, img: loaded };
        }
      }
      return loaded;
    };

    interface BakeTarget {
      rawUrl: string;
      role: 'body' | 'face';
      includeRimAndShadow: boolean;
      bakeOffDropShadow: boolean;
      cacheKey: string;
    }

    const targets: BakeTarget[] = [
      {
        rawUrl: currentBodySrc,
        role: 'body',
        includeRimAndShadow: true,
        bakeOffDropShadow: true,
        cacheKey: `${currentBodySrc}|${lightingKey}|body|${bakedBottomMask}`,
      },
    ];

    if (adaptiveLightingActive && lightingProfile) {
      const poseMap = poseCacheRef.current.get(currentShell.poseKey);
      const seenFaceUrls = new Set<string>();
      for (const rel of [...effectiveEyePaths, ...effectiveMouthPaths]) {
        const faceUrl = poseMap?.get(rel);
        if (faceUrl && !seenFaceUrls.has(faceUrl)) {
          seenFaceUrls.add(faceUrl);
          targets.push({
            rawUrl: faceUrl,
            role: 'face',
            includeRimAndShadow: false,
            bakeOffDropShadow: false,
            cacheKey: `${faceUrl}|${lightingKey}|face|none`,
          });
        }
      }
    }

    const missingTargets: BakeTarget[] = [];
    for (const target of targets) {
      const existing = cache.get(target.cacheKey);
      if (existing) {
        cache.delete(target.cacheKey);
        cache.set(target.cacheKey, existing);
      } else {
        missingTargets.push(target);
      }
    }

    if (missingTargets.length === 0) {
      if (lastReportedLightingKeyRef.current !== currentReadyKey) {
        void resolveRawImage(currentBodySrc).then((rawImg) => {
          if (!cancelled && mountedRef.current && rawImg) {
            reportLightingSource(rawImg);
          }
        });
      }
      return () => {
        cancelled = true;
      };
    }

    void Promise.all(
      missingTargets.map(async (target) => {
        const rawImg = await resolveRawImage(target.rawUrl);
        if (cancelled || !mountedRef.current || !rawImg) {
          return false;
        }
        if (target.role === 'body' && target.rawUrl === currentBodySrc) {
          reportLightingSource(rawImg);
        }
        const bakedUrl = await bakeLightingBitmap(rawImg, {
          profile: lightingProfile,
          lightingActive: adaptiveLightingActive,
          includeRimAndShadow: target.includeRimAndShadow,
          bakeOffDropShadow: target.bakeOffDropShadow,
          bottomMask: target.role === 'body' ? bakedBottomMask : 'none',
        });
        if (!bakedUrl) {
          return false;
        }
        if (cancelled || !mountedRef.current) {
          safeRevokeUrl(bakedUrl);
          return false;
        }
        storeBakedUrl(target.cacheKey, bakedUrl);
        return true;
      }),
    ).then((results) => {
      if (!cancelled && mountedRef.current && results.some(Boolean)) {
        setBakeVersion((v) => v + 1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    enableBakedLighting,
    bakedBottomMask,
    lightingKey,
    lightingProfile,
    adaptiveLightingActive,
    currentBodySrc,
    effectiveEyePaths,
    effectiveMouthPaths,
    assetVersion,
    currentShell.poseKey,
    currentReadyKey,
    safeRevokeUrl,
    storeBakedUrl,
    reportLightingSource,
  ]);

  const getBakedUrl = (rawUrl: string | undefined, role: 'body' | 'face'): string | undefined => {
    void bakeVersion;
    if (!enableBakedLighting || !rawUrl) {
      return undefined;
    }
    const maskKey = role === 'body' ? bakedBottomMask : 'none';
    return bakedCacheRef.current.get(`${rawUrl}|${lightingKey}|${role}|${maskKey}`);
  };

  const isShellBakedReady = (shell: ShellSnapshot, isCurrent: boolean): boolean => {
    if (!enableBakedLighting) {
      return false;
    }
    const state = shell.vnState;
    const shellEyes = isCurrent ? effectiveEyePaths : state.eye_paths;
    const shellMouths = isCurrent ? effectiveMouthPaths : state.mouth_paths;
    const eyeIdx = isCurrent
      ? Math.min(blinkFrameIndex, Math.max(0, shellEyes.length - 1))
      : 0;
    const mouthIdx = isCurrent ? activeMouthIndex : 0;

    const bodySrc = resolveUrl(shell.poseKey, state.body_path);
    const eyeSrc = resolveUrl(shell.poseKey, shellEyes[eyeIdx] ?? shellEyes[0]);
    const mouthSrc = resolveUrl(shell.poseKey, shellMouths[mouthIdx] ?? shellMouths[0]);

    if (!bodySrc || !getBakedUrl(bodySrc, 'body')) {
      return false;
    }
    if (adaptiveLightingActive) {
      if (eyeSrc && !getBakedUrl(eyeSrc, 'face')) {
        return false;
      }
      if (mouthSrc && !getBakedUrl(mouthSrc, 'face')) {
        return false;
      }
    }
    return true;
  };

  const currentShellBakedReady = isShellBakedReady(currentShell, true);

  const renderShell = (shell: ShellSnapshot, shellRole: 'current' | 'outgoing') => {
    const state = shell.vnState;
    const isCurrent = shellRole === 'current';
    const shellEyes = isCurrent ? effectiveEyePaths : state.eye_paths;
    const shellMouths = isCurrent ? effectiveMouthPaths : state.mouth_paths;

    const eyeIdx = isCurrent
      ? Math.min(blinkFrameIndex, Math.max(0, shellEyes.length - 1))
      : 0;
    const mouthIdx = isCurrent ? activeMouthIndex : 0;

    const bodySrc = resolveUrl(shell.poseKey, state.body_path);
    const eyeSrc = resolveUrl(shell.poseKey, shellEyes[eyeIdx] ?? shellEyes[0]);
    const mouthSrc = resolveUrl(shell.poseKey, shellMouths[mouthIdx] ?? shellMouths[0]);

    const bakedBodySrc = getBakedUrl(bodySrc, 'body');
    const bakedEyeSrc = adaptiveLightingActive ? getBakedUrl(eyeSrc, 'face') : undefined;
    const bakedMouthSrc = adaptiveLightingActive ? getBakedUrl(mouthSrc, 'face') : undefined;

    const shellBakedReady = isShellBakedReady(shell, isCurrent);
    const useBaked = isCurrent
      ? currentShellBakedReady
      : currentShellBakedReady && shellBakedReady;

    const displayBodySrc = useBaked && bakedBodySrc ? bakedBodySrc : bodySrc;
    const displayEyeSrc = useBaked && adaptiveLightingActive && bakedEyeSrc ? bakedEyeSrc : eyeSrc;
    const displayMouthSrc =
      useBaked && adaptiveLightingActive && bakedMouthSrc ? bakedMouthSrc : mouthSrc;

    const motionClass =
      isCurrent && !decayedToNeutral && activeMotion ? `vn-motion--${activeMotion}` : '';

    const shellRoleClass = isCurrent ? 'vn-layered-shell--current' : 'vn-layered-shell--outgoing';
    const shellAnimationClasses = isCurrent
      ? `vn-breathe ${motionClass}`.trim()
      : '';
    const isInitialHidden =
      isCurrent &&
      !outgoingShell &&
      !hasRevealedInitialRef.current &&
      !isPoseReady(shell.poseKey, shell.vnState);

    const shellStateClass = isCurrent
      ? isInitialHidden
        ? 'vn-layered-shell--loading'
        : outgoingShell && !fadingIn
          ? 'vn-layered-shell--entering'
          : 'vn-layered-shell--visible'
      : fadingIn
        ? 'vn-layered-shell--fading-out'
        : 'vn-layered-shell--visible';

    return (
      <div
        key={`${shellRole}-${shell.poseKey}`}
        className={`vn-layered-shell ${shellRoleClass} ${shellAnimationClasses} ${shellStateClass}`
          .replace(/\s+/g, ' ')
          .trim()}
        style={{
          aspectRatio: `${state.canvas.width} / ${state.canvas.height}`,
        }}
        data-vn-pose={state.pose_id}
        data-vn-outfit={state.outfit_id}
        data-vn-variant={state.variant_id}
        data-vn-decayed={isCurrent && decayedToNeutral ? 'true' : 'false'}
        aria-hidden={!isCurrent}
      >
        <div className="vn-layered-art">
          {displayBodySrc && (
            <img
              ref={isCurrent ? currentBodyImgRef : undefined}
              src={displayBodySrc}
              alt={isCurrent ? `${characterName} (${emotionLabel})` : ''}
              draggable={draggable}
              className="vn-layered-layer vn-layered-layer--body"
              data-vn-layer="body"
              data-is-baked={useBaked ? 'true' : 'false'}
              onLoad={
                isCurrent
                  ? (e) => {
                      const img = e.currentTarget;
                      const rawImgForReady = getSafeRawBodyImg(
                        !enableBakedLighting && !useBaked ? img : null,
                      );
                      scheduleAtomicVisualReady(rawImgForReady);
                    }
                  : undefined
              }
              onError={isCurrent ? reportCurrentVisualReady : undefined}
              style={{ zIndex: 1 }}
            />
          )}
          {displayEyeSrc && (
            <img
              src={displayEyeSrc}
              alt=""
              aria-hidden="true"
              draggable={draggable}
              className="vn-layered-layer vn-layered-layer--eye"
              data-vn-layer="eye"
              data-eye-frame={eyeIdx}
              style={toPercentStyle(state.eye_rect, state.canvas, 2)}
            />
          )}
          {displayMouthSrc && (
            <img
              src={displayMouthSrc}
              alt=""
              aria-hidden="true"
              draggable={draggable}
              className="vn-layered-layer vn-layered-layer--mouth"
              data-vn-layer="mouth"
              data-mouth-frame={mouthIdx}
              style={toPercentStyle(state.mouth_rect, state.canvas, 3)}
            />
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className={`vn-layered-stage ${className}`.trim()}
      data-testid="vn-layered-stage"
      data-vn-emotion={decayedToNeutral ? 'neutral' : currentShell.vnState.emotion}
      data-lighting-baked={currentShellBakedReady ? 'true' : 'false'}
      data-bottom-mask-baked={
        currentShellBakedReady && bakedBottomMask !== 'none' ? 'true' : 'false'
      }
      style={{
        aspectRatio: `${currentShell.vnState.canvas.width} / ${currentShell.vnState.canvas.height}`,
      }}
    >
      {outgoingShell && renderShell(outgoingShell, 'outgoing')}
      {renderShell(currentShell, 'current')}
    </div>
  );
};
