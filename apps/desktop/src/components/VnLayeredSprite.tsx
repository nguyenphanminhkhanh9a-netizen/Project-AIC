import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  onLoadError?: () => void;
  onIdleDecay?: () => void;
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
  onLoadError,
  onIdleDecay,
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

  const poseCacheRef = useRef<Map<string, Map<string, string>>>(new Map());
  const currentShellRef = useRef<ShellSnapshot>(currentShell);
  const outgoingShellRef = useRef<ShellSnapshot | null>(null);
  const poseTransitionTimerRef = useRef<number | null>(null);
  const preloadFallbackTimerRef = useRef<number | null>(null);
  const pendingPreloadPoseRef = useRef<{ poseKey: string; bodyPath: string } | null>(null);
  const poseRafRef = useRef<number | null>(null);
  const prevEmotionRef = useRef<string>(vnState.emotion);
  const motionTimerRef = useRef<number | null>(null);
  const loadErrorCbRef = useRef(onLoadError);
  loadErrorCbRef.current = onLoadError;
  const idleDecayCbRef = useRef(onIdleDecay);
  idleDecayCbRef.current = onIdleDecay;
  const mountedRef = useRef(true);

  const safeRevokeUrl = useCallback((url: string) => {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }, []);

  const revokePoseUrls = useCallback(
    (targetPoseKey: string) => {
      const map = poseCacheRef.current.get(targetPoseKey);
      if (!map) {
        return;
      }
      for (const url of map.values()) {
        safeRevokeUrl(url);
      }
      poseCacheRef.current.delete(targetPoseKey);
    },
    [safeRevokeUrl],
  );

  const startCrossfade = useCallback(() => {
    if (preloadFallbackTimerRef.current !== null) {
      window.clearTimeout(preloadFallbackTimerRef.current);
      preloadFallbackTimerRef.current = null;
    }
    if (poseTransitionTimerRef.current !== null) {
      window.clearTimeout(poseTransitionTimerRef.current);
      poseTransitionTimerRef.current = null;
    }
    if (poseRafRef.current !== null) {
      window.cancelAnimationFrame(poseRafRef.current);
      poseRafRef.current = null;
    }
    pendingPreloadPoseRef.current = null;

    poseRafRef.current = window.requestAnimationFrame(() => {
      setFadingIn(true);
    });

    poseTransitionTimerRef.current = window.setTimeout(() => {
      const finishedOutgoing = outgoingShellRef.current;
      outgoingShellRef.current = null;
      setOutgoingShell(null);
      setFadingIn(false);
      if (finishedOutgoing && finishedOutgoing.poseKey !== currentShellRef.current.poseKey) {
        revokePoseUrls(finishedOutgoing.poseKey);
      }
      poseTransitionTimerRef.current = null;
    }, 220);
  }, [revokePoseUrls]);

  const startCrossfadeRef = useRef(startCrossfade);
  startCrossfadeRef.current = startCrossfade;

  // Preload all pose assets for zero-flicker eye/mouth switching (keyed on stable primitive preloadKey)
  useEffect(() => {
    let cancelled = false;
    const activeState = vnStateRef.current;
    const paths = new Set<string>([
      activeState.body_path,
      ...activeState.eye_paths,
      ...activeState.mouth_paths,
      ...(activeState.neutral_eye_paths ?? []),
      ...(activeState.neutral_mouth_paths ?? []),
      ...(activeState.pose_preload_paths ?? []),
    ]);

    let poseMap = poseCacheRef.current.get(poseKey);
    if (!poseMap) {
      poseMap = new Map<string, string>();
      poseCacheRef.current.set(poseKey, poseMap);
    }

    const missing = Array.from(paths).filter((rel) => rel && !poseMap?.has(rel));
    if (missing.length === 0) {
      return;
    }

    void Promise.all(
      missing.map(async (relPath) => {
        try {
          const blob = await loadVnAssetBlob(characterId, relPath);
          const url = URL.createObjectURL(blob);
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
          if (
            pendingPreloadPoseRef.current?.poseKey === poseKey &&
            pendingPreloadPoseRef.current?.bodyPath === relPath
          ) {
            startCrossfadeRef.current();
          }
        } catch {
          if (!cancelled && relPath === activeState.body_path) {
            loadErrorCbRef.current?.();
          }
        }
      }),
    );

    return () => {
      cancelled = true;
    };
  }, [characterId, loadVnAssetBlob, poseKey, preloadKey, safeRevokeUrl]);

  // Handle same-pose 0ms update vs cross-pose Preload-Before-Dissolve (keyed on vnIdentityKey)
  useEffect(() => {
    const activeState = vnStateRef.current;
    setDecayedToNeutral(false);
    const prev = currentShellRef.current;

    if (prev.poseKey === poseKey) {
      const updated: ShellSnapshot = { poseKey, vnState: activeState };
      currentShellRef.current = updated;
      setCurrentShell(updated);
      return;
    }

    if (preloadFallbackTimerRef.current !== null) {
      window.clearTimeout(preloadFallbackTimerRef.current);
      preloadFallbackTimerRef.current = null;
    }
    if (poseTransitionTimerRef.current !== null) {
      window.clearTimeout(poseTransitionTimerRef.current);
      poseTransitionTimerRef.current = null;
    }
    if (poseRafRef.current !== null) {
      window.cancelAnimationFrame(poseRafRef.current);
      poseRafRef.current = null;
    }

    if (outgoingShellRef.current && outgoingShellRef.current.poseKey !== poseKey) {
      revokePoseUrls(outgoingShellRef.current.poseKey);
    }

    const nextShell: ShellSnapshot = { poseKey, vnState: activeState };
    outgoingShellRef.current = prev;
    currentShellRef.current = nextShell;
    setOutgoingShell(prev);
    setCurrentShell(nextShell);
    setFadingIn(false);

    const bodyAlreadyCached = Boolean(
      poseCacheRef.current.get(poseKey)?.has(activeState.body_path),
    );
    if (bodyAlreadyCached) {
      startCrossfade();
    } else {
      pendingPreloadPoseRef.current = { poseKey, bodyPath: activeState.body_path };
      preloadFallbackTimerRef.current = window.setTimeout(() => {
        if (pendingPreloadPoseRef.current?.poseKey === poseKey) {
          startCrossfade();
        }
      }, 150);
    }
  }, [poseKey, vnIdentityKey, revokePoseUrls, startCrossfade]);

  // Trigger ATL micro-reaction ONLY when emotion actually changes (not on mount or pose/variant switch)
  useEffect(() => {
    if (decayedToNeutral) {
      if (motionTimerRef.current !== null) {
        window.clearTimeout(motionTimerRef.current);
        motionTimerRef.current = null;
      }
      setActiveMotion('');
      prevEmotionRef.current = vnState.emotion;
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
    if (!effectiveBlink || eyeCount <= 1) {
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
  }, [effectiveBlink, effectiveEyePaths.length, vnIdentityKey, decayedToNeutral]);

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
    return () => {
      mountedRef.current = false;
      if (preloadFallbackTimerRef.current !== null) {
        window.clearTimeout(preloadFallbackTimerRef.current);
      }
      if (poseTransitionTimerRef.current !== null) {
        window.clearTimeout(poseTransitionTimerRef.current);
      }
      if (motionTimerRef.current !== null) {
        window.clearTimeout(motionTimerRef.current);
      }
      if (poseRafRef.current !== null) {
        window.cancelAnimationFrame(poseRafRef.current);
      }
      for (const map of poseCache.values()) {
        for (const url of map.values()) {
          safeRevokeUrl(url);
        }
      }
      poseCache.clear();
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

    const motionClass =
      isCurrent && !decayedToNeutral && activeMotion ? `vn-motion--${activeMotion}` : '';

    const shellRoleClass = isCurrent ? 'vn-layered-shell--current' : 'vn-layered-shell--outgoing';
    const shellAnimationClasses = isCurrent
      ? `vn-breathe ${motionClass}`.trim()
      : '';
    const shellStateClass = isCurrent
      ? outgoingShell && !fadingIn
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
        {bodySrc && (
          <img
            src={bodySrc}
            alt={isCurrent ? `${characterName} (${emotionLabel})` : ''}
            draggable={draggable}
            className="vn-layered-layer vn-layered-layer--body"
            data-vn-layer="body"
            style={{ zIndex: 1 }}
          />
        )}
        {eyeSrc && (
          <img
            src={eyeSrc}
            alt=""
            aria-hidden="true"
            draggable={draggable}
            className="vn-layered-layer vn-layered-layer--eye"
            data-vn-layer="eye"
            data-eye-frame={eyeIdx}
            style={toPercentStyle(state.eye_rect, state.canvas, 2)}
          />
        )}
        {mouthSrc && (
          <img
            src={mouthSrc}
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
    );
  };

  return (
    <div
      className={`vn-layered-stage ${className}`.trim()}
      data-testid="vn-layered-stage"
      data-vn-emotion={decayedToNeutral ? 'neutral' : currentShell.vnState.emotion}
      style={{
        aspectRatio: `${currentShell.vnState.canvas.width} / ${currentShell.vnState.canvas.height}`,
      }}
    >
      {outgoingShell && renderShell(outgoingShell, 'outgoing')}
      {renderShell(currentShell, 'current')}
    </div>
  );
};
