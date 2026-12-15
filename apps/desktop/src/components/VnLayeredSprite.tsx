import React, { useEffect, useMemo, useRef, useState } from 'react';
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

  const [currentShell, setCurrentShell] = useState<ShellSnapshot>({ poseKey, vnState });
  const [outgoingShell, setOutgoingShell] = useState<ShellSnapshot | null>(null);
  const [fadingIn, setFadingIn] = useState(false);
  const [blinkFrameIndex, setBlinkFrameIndex] = useState(0);
  const [decayedToNeutral, setDecayedToNeutral] = useState(false);
  const [assetVersion, setAssetVersion] = useState(0);

  const poseCacheRef = useRef<Map<string, Map<string, string>>>(new Map());
  const currentShellRef = useRef<ShellSnapshot>(currentShell);
  const outgoingShellRef = useRef<ShellSnapshot | null>(null);
  const poseTransitionTimerRef = useRef<number | null>(null);
  const poseRafRef = useRef<number | null>(null);
  const loadErrorCbRef = useRef(onLoadError);
  loadErrorCbRef.current = onLoadError;
  const idleDecayCbRef = useRef(onIdleDecay);
  idleDecayCbRef.current = onIdleDecay;
  const mountedRef = useRef(true);

  const safeRevokeUrl = (url: string) => {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  };

  const revokePoseUrls = (targetPoseKey: string) => {
    const map = poseCacheRef.current.get(targetPoseKey);
    if (!map) {
      return;
    }
    for (const url of map.values()) {
      safeRevokeUrl(url);
    }
    poseCacheRef.current.delete(targetPoseKey);
  };

  // Preload all pose assets for zero-flicker eye/mouth switching
  useEffect(() => {
    let cancelled = false;
    const paths = new Set<string>([
      vnState.body_path,
      ...vnState.eye_paths,
      ...vnState.mouth_paths,
      ...(vnState.pose_preload_paths ?? []),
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
        } catch {
          if (!cancelled && relPath === vnState.body_path) {
            loadErrorCbRef.current?.();
          }
        }
      }),
    );

    return () => {
      cancelled = true;
    };
  }, [characterId, loadVnAssetBlob, poseKey, vnState]);

  // Handle same-pose 0ms update vs cross-pose full-shell crossfade (no ghosting)
  useEffect(() => {
    setDecayedToNeutral(false);
    const prev = currentShellRef.current;

    if (prev.poseKey === poseKey) {
      const updated: ShellSnapshot = { poseKey, vnState };
      currentShellRef.current = updated;
      setCurrentShell(updated);
      return;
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

    const nextShell: ShellSnapshot = { poseKey, vnState };
    outgoingShellRef.current = prev;
    currentShellRef.current = nextShell;
    setOutgoingShell(prev);
    setCurrentShell(nextShell);
    setFadingIn(false);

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
    }, 200);
  }, [poseKey, vnState]);

  // Auto-Blink loop (2800-5200ms)
  useEffect(() => {
    setBlinkFrameIndex(0);
    const eyeCount = vnState.eye_paths.length;
    if (!vnState.blink || eyeCount <= 1) {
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
  }, [vnState.blink, vnState.eye_paths.length, vnState.variant_id, poseKey]);

  // Idle Decay after strong emotion when silent
  useEffect(() => {
    if (isSpeaking || !shouldIdleDecay(vnState)) {
      return;
    }
    const decayMs = Math.max(5, vnState.idle_decay_seconds ?? 25) * 1000;
    const timer = window.setTimeout(() => {
      setDecayedToNeutral(true);
      idleDecayCbRef.current?.();
    }, decayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isSpeaking, vnState]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    const poseCache = poseCacheRef.current;
    return () => {
      mountedRef.current = false;
      if (poseTransitionTimerRef.current !== null) {
        window.clearTimeout(poseTransitionTimerRef.current);
      }
      if (poseRafRef.current !== null) {
        window.cancelAnimationFrame(poseRafRef.current);
      }
      for (const map of poseCache.values()) {
        for (const url of map.values()) {
          if (typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(url);
          }
        }
      }
      poseCache.clear();
    };
  }, []);

  const activeMouthIndex = useMemo(() => {
    const count = currentShell.vnState.mouth_paths.length;
    if (count <= 1) {
      return 0;
    }
    if (!isSpeaking && mouthLevel === 0) {
      return 0;
    }
    return Math.max(0, Math.min(mouthLevel, count - 1));
  }, [currentShell.vnState.mouth_paths.length, isSpeaking, mouthLevel]);

  const resolveUrl = (targetPoseKey: string, relPath: string): string | undefined => {
    void assetVersion;
    return poseCacheRef.current.get(targetPoseKey)?.get(relPath);
  };

  const renderShell = (shell: ShellSnapshot, shellRole: 'current' | 'outgoing') => {
    const state = shell.vnState;
    const isCurrent = shellRole === 'current';
    const eyeIdx = isCurrent
      ? Math.min(blinkFrameIndex, Math.max(0, state.eye_paths.length - 1))
      : 0;
    const mouthIdx = isCurrent ? activeMouthIndex : 0;

    const bodySrc = resolveUrl(shell.poseKey, state.body_path);
    const eyeSrc = resolveUrl(shell.poseKey, state.eye_paths[eyeIdx] ?? state.eye_paths[0]);
    const mouthSrc = resolveUrl(shell.poseKey, state.mouth_paths[mouthIdx] ?? state.mouth_paths[0]);

    const motionClass =
      isCurrent && !decayedToNeutral && state.motion && state.motion !== 'none'
        ? `vn-motion--${state.motion}`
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
        key={`${shellRole}-${shell.poseKey}-${isCurrent ? state.variant_id : 'out'}`}
        className={`vn-layered-shell vn-breathe ${motionClass} ${shellStateClass}`}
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
