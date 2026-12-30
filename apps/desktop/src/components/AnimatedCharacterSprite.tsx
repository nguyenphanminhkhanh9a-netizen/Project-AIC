import React, { useEffect, useRef, useState } from 'react';

export interface AnimatedCharacterSpriteProps {
  spriteUrl: string | null;
  alt: string;
  className?: string;
  transitionMs?: number;
  draggable?: boolean;
  onPreviousUrlReleased?: (url: string) => void;
  onVisualReady?: (url: string) => void;
  onLightingSourceReady?: (img: HTMLImageElement, cacheKey: string) => void;
}

export const AnimatedCharacterSprite: React.FC<AnimatedCharacterSpriteProps> = ({
  spriteUrl,
  alt,
  className = 'character-sprite-img',
  transitionMs = 260,
  draggable = false,
  onPreviousUrlReleased,
  onVisualReady,
  onLightingSourceReady,
}) => {
  const [currentUrl, setCurrentUrl] = useState<string | null>(spriteUrl);
  const [previousUrl, setPreviousUrl] = useState<string | null>(null);
  const [fadingIn, setFadingIn] = useState(false);

  const currentUrlRef = useRef<string | null>(spriteUrl);
  const previousUrlRef = useRef<string | null>(null);
  const releaseCallbackRef = useRef(onPreviousUrlReleased);
  releaseCallbackRef.current = onPreviousUrlReleased;
  const visualReadyCbRef = useRef(onVisualReady);
  visualReadyCbRef.current = onVisualReady;
  const lightingSourceReadyCbRef = useRef(onLightingSourceReady);
  lightingSourceReadyCbRef.current = onLightingSourceReady;
  const incomingImgRef = useRef<HTMLImageElement | null>(null);
  const lastReportedUrlRef = useRef<string | null>(null);
  const lastReportedLightingUrlRef = useRef<string | null>(null);

  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (spriteUrl === currentUrlRef.current) {
      return;
    }

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    // Release any lingering older layer before starting a new transition
    if (previousUrlRef.current && previousUrlRef.current !== spriteUrl) {
      releaseCallbackRef.current?.(previousUrlRef.current);
      previousUrlRef.current = null;
    }

    const outgoingUrl = currentUrlRef.current;
    currentUrlRef.current = spriteUrl;
    setCurrentUrl(spriteUrl);

    if (outgoingUrl && spriteUrl) {
      previousUrlRef.current = outgoingUrl;
      setPreviousUrl(outgoingUrl);
      setFadingIn(false);

      const safeDuration = Math.max(120, Math.min(600, transitionMs));
      rafRef.current = window.requestAnimationFrame(() => {
        setFadingIn(true);
      });

      timerRef.current = window.setTimeout(() => {
        const toRelease = previousUrlRef.current;
        previousUrlRef.current = null;
        setPreviousUrl(null);
        setFadingIn(false);
        if (toRelease) {
          releaseCallbackRef.current?.(toRelease);
        }
        timerRef.current = null;
      }, safeDuration);
    } else {
      if (outgoingUrl) {
        releaseCallbackRef.current?.(outgoingUrl);
      }
      previousUrlRef.current = null;
      setPreviousUrl(null);
      setFadingIn(true);
    }
  }, [spriteUrl, transitionMs]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!currentUrl) {
      return;
    }
    const reportReady = () => {
      if (lastReportedUrlRef.current === currentUrl) {
        return;
      }
      lastReportedUrlRef.current = currentUrl;
      visualReadyCbRef.current?.(currentUrl);
    };
    const imgEl = incomingImgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      reportReady();
      if (lastReportedLightingUrlRef.current !== currentUrl) {
        lastReportedLightingUrlRef.current = currentUrl;
        lightingSourceReadyCbRef.current?.(imgEl, currentUrl);
      }
      return;
    }
    const fallbackTimer = window.setTimeout(reportReady, 300);
    return () => {
      window.clearTimeout(fallbackTimer);
    };
  }, [currentUrl]);

  if (!currentUrl && !previousUrl) {
    return null;
  }

  const durationStyle: React.CSSProperties = {
    transitionDuration: `${Math.max(120, Math.min(600, transitionMs))}ms`,
  };

  return (
    <div className="sprite-crossfade-shell miku-breathe">
      <div className="sprite-crossfade-art">
        {previousUrl && (
          <img
            src={previousUrl}
            alt=""
            aria-hidden="true"
            draggable={draggable}
            style={durationStyle}
            className={`${className} sprite-layer sprite-layer-outgoing ${
              fadingIn ? 'is-fading-out' : ''
            }`}
          />
        )}
        {currentUrl && (
          <img
            ref={incomingImgRef}
            src={currentUrl}
            alt={alt}
            draggable={draggable}
            style={durationStyle}
            onLoad={(e) => {
              if (lastReportedUrlRef.current !== currentUrl) {
                lastReportedUrlRef.current = currentUrl;
                visualReadyCbRef.current?.(currentUrl);
              }
              const img = e.currentTarget;
              if (
                img.complete &&
                img.naturalWidth > 0 &&
                lastReportedLightingUrlRef.current !== currentUrl
              ) {
                lastReportedLightingUrlRef.current = currentUrl;
                lightingSourceReadyCbRef.current?.(img, currentUrl);
              }
            }}
            onError={() => {
              if (lastReportedUrlRef.current !== currentUrl) {
                lastReportedUrlRef.current = currentUrl;
                visualReadyCbRef.current?.(currentUrl);
              }
            }}
            className={`${className} sprite-layer sprite-layer-incoming ${
              previousUrl && !fadingIn ? 'is-entering' : 'is-visible'
            }`}
          />
        )}
      </div>
    </div>
  );
};
