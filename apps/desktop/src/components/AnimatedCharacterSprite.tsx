import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AdaptiveLightingProfile } from '../lib/sceneLighting';
import {
  type BakedBottomMaskMode,
  bakeLightingBitmap,
  buildLightingProfileKey,
  loadRawImageElement,
} from '../lib/sceneLightingBaker';

export interface AnimatedCharacterSpriteProps {
  spriteUrl: string | null;
  alt: string;
  className?: string;
  transitionMs?: number;
  draggable?: boolean;
  lightingProfile?: AdaptiveLightingProfile | null;
  adaptiveLightingActive?: boolean;
  enableBakedLighting?: boolean;
  bakedBottomMask?: BakedBottomMaskMode;
  onPreviousUrlReleased?: (url: string) => void;
  onVisualReady?: (url: string) => void;
  onLightingSourceReady?: (img: HTMLImageElement, cacheKey: string) => void;
}

const MAX_BAKED_ENTRIES = 16;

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

function safeRevokeUrl(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

export const AnimatedCharacterSprite: React.FC<AnimatedCharacterSpriteProps> = ({
  spriteUrl,
  alt,
  className = 'character-sprite-img',
  transitionMs = 260,
  draggable = false,
  lightingProfile = null,
  adaptiveLightingActive = false,
  enableBakedLighting = false,
  bakedBottomMask = 'none',
  onPreviousUrlReleased,
  onVisualReady,
  onLightingSourceReady,
}) => {
  const [currentUrl, setCurrentUrl] = useState<string | null>(spriteUrl);
  const [previousUrl, setPreviousUrl] = useState<string | null>(null);
  const [fadingIn, setFadingIn] = useState(false);
  const [bakeVersion, setBakeVersion] = useState(0);

  const currentUrlRef = useRef<string | null>(spriteUrl);
  const previousUrlRef = useRef<string | null>(null);
  const releaseCallbackRef = useRef(onPreviousUrlReleased);
  releaseCallbackRef.current = onPreviousUrlReleased;
  const visualReadyCbRef = useRef(onVisualReady);
  visualReadyCbRef.current = onVisualReady;
  const lightingSourceReadyCbRef = useRef(onLightingSourceReady);
  lightingSourceReadyCbRef.current = onLightingSourceReady;
  const incomingImgRef = useRef<HTMLImageElement | null>(null);
  const rawImgRef = useRef<{ src: string; img: HTMLImageElement } | null>(null);
  const bakedCacheRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const lastReportedUrlRef = useRef<string | null>(null);
  const lastReportedLightingRef = useRef<{ url: string; isOffDom: boolean } | null>(null);

  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const lightingKey = buildLightingProfileKey(
    lightingProfile ?? null,
    Boolean(adaptiveLightingActive),
  );
  const lightingKeyRef = useRef<string>(lightingKey);
  lightingKeyRef.current = lightingKey;
  const bakedBottomMaskRef = useRef<BakedBottomMaskMode>(bakedBottomMask);
  bakedBottomMaskRef.current = bakedBottomMask;

  const storeBakedUrl = useCallback((cacheKey: string, bakedUrl: string) => {
    const cache = bakedCacheRef.current;
    if (cache.has(cacheKey)) {
      const existing = cache.get(cacheKey);
      if (existing && existing !== bakedUrl) {
        safeRevokeUrl(existing);
      }
      cache.delete(cacheKey);
    } else if (cache.size >= MAX_BAKED_ENTRIES) {
      const activeKey = lightingKeyRef.current;
      const activeMask = bakedBottomMaskRef.current;
      const protectedKeys = new Set<string>();
      if (currentUrlRef.current) {
        protectedKeys.add(`${currentUrlRef.current}|${activeKey}|static|${activeMask}`);
      }
      if (previousUrlRef.current) {
        protectedKeys.add(`${previousUrlRef.current}|${activeKey}|static|${activeMask}`);
      }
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
  }, []);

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
    mountedRef.current = true;
    const bakedCache = bakedCacheRef.current;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      for (const url of bakedCache.values()) {
        safeRevokeUrl(url);
      }
      bakedCache.clear();
      rawImgRef.current = null;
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
    const offDomImg =
      rawImgRef.current?.src === currentUrl &&
      isValidOffDomRawImg(rawImgRef.current.img, currentUrl, imgEl)
        ? rawImgRef.current.img
        : null;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      reportReady();
      if (offDomImg) {
        if (
          !lastReportedLightingRef.current ||
          lastReportedLightingRef.current.url !== currentUrl ||
          !lastReportedLightingRef.current.isOffDom
        ) {
          lastReportedLightingRef.current = { url: currentUrl, isOffDom: true };
          lightingSourceReadyCbRef.current?.(offDomImg, currentUrl);
        }
      } else if (
        imgEl.dataset.isBaked !== 'true' &&
        imgEl.getAttribute('src') === currentUrl &&
        lastReportedLightingRef.current?.url !== currentUrl
      ) {
        lastReportedLightingRef.current = { url: currentUrl, isOffDom: false };
        lightingSourceReadyCbRef.current?.(imgEl, currentUrl);
      }
      return;
    }
    const fallbackTimer = window.setTimeout(reportReady, 300);
    return () => {
      window.clearTimeout(fallbackTimer);
    };
  }, [currentUrl, enableBakedLighting]);

  useEffect(() => {
    if (!enableBakedLighting || !currentUrl) {
      return;
    }
    let cancelled = false;
    const cache = bakedCacheRef.current;
    const cacheKey = `${currentUrl}|${lightingKey}|static|${bakedBottomMask}`;

    const resolveRawImage = async (): Promise<HTMLImageElement | null> => {
      if (
        rawImgRef.current?.src === currentUrl &&
        isValidOffDomRawImg(rawImgRef.current.img, currentUrl, incomingImgRef.current)
      ) {
        return rawImgRef.current.img;
      }
      const loaded = await loadRawImageElement(currentUrl);
      if (
        loaded &&
        !cancelled &&
        mountedRef.current &&
        isValidOffDomRawImg(loaded, currentUrl, incomingImgRef.current)
      ) {
        rawImgRef.current = { src: currentUrl, img: loaded };
      }
      return loaded;
    };

    const existing = cache.get(cacheKey);
    if (existing) {
      cache.delete(cacheKey);
      cache.set(cacheKey, existing);
      if (
        !lastReportedLightingRef.current ||
        lastReportedLightingRef.current.url !== currentUrl ||
        !lastReportedLightingRef.current.isOffDom
      ) {
        void resolveRawImage().then((rawImg) => {
          if (
            !cancelled &&
            mountedRef.current &&
            rawImg &&
            (!lastReportedLightingRef.current ||
              lastReportedLightingRef.current.url !== currentUrl ||
              !lastReportedLightingRef.current.isOffDom)
          ) {
            lastReportedLightingRef.current = { url: currentUrl, isOffDom: true };
            lightingSourceReadyCbRef.current?.(rawImg, currentUrl);
          }
        });
      }
      return () => {
        cancelled = true;
      };
    }

    void resolveRawImage().then(async (rawImg) => {
      if (cancelled || !mountedRef.current || !rawImg) {
        return;
      }
      if (
        !lastReportedLightingRef.current ||
        lastReportedLightingRef.current.url !== currentUrl ||
        !lastReportedLightingRef.current.isOffDom
      ) {
        lastReportedLightingRef.current = { url: currentUrl, isOffDom: true };
        lightingSourceReadyCbRef.current?.(rawImg, currentUrl);
      }
      const bakedUrl = await bakeLightingBitmap(rawImg, {
        profile: lightingProfile ?? null,
        lightingActive: Boolean(adaptiveLightingActive),
        includeRimAndShadow: true,
        bakeOffDropShadow: true,
        bottomMask: bakedBottomMask,
      });
      if (!bakedUrl) {
        return;
      }
      if (cancelled || !mountedRef.current) {
        safeRevokeUrl(bakedUrl);
        return;
      }
      storeBakedUrl(cacheKey, bakedUrl);
      setBakeVersion((v) => v + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [
    enableBakedLighting,
    bakedBottomMask,
    currentUrl,
    lightingKey,
    lightingProfile,
    adaptiveLightingActive,
    storeBakedUrl,
  ]);

  if (!currentUrl && !previousUrl) {
    return null;
  }

  void bakeVersion;
  const bakedCurrentUrl =
    enableBakedLighting && currentUrl
      ? (bakedCacheRef.current.get(`${currentUrl}|${lightingKey}|static|${bakedBottomMask}`) ?? null)
      : null;
  const bakedPreviousUrl =
    enableBakedLighting && previousUrl
      ? (bakedCacheRef.current.get(`${previousUrl}|${lightingKey}|static|${bakedBottomMask}`) ??
        null)
      : null;
  const outgoingSrc =
    bakedCurrentUrl && bakedPreviousUrl ? bakedPreviousUrl : previousUrl;

  const durationStyle: React.CSSProperties = {
    transitionDuration: `${Math.max(120, Math.min(600, transitionMs))}ms`,
  };

  return (
    <div
      className="sprite-crossfade-shell miku-breathe"
      data-lighting-baked={bakedCurrentUrl ? 'true' : 'false'}
      data-bottom-mask-baked={bakedCurrentUrl && bakedBottomMask !== 'none' ? 'true' : 'false'}
    >
      <div className="sprite-crossfade-art">
        {outgoingSrc && (
          <img
            src={outgoingSrc}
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
            src={bakedCurrentUrl ?? currentUrl}
            alt={alt}
            draggable={draggable}
            style={durationStyle}
            data-is-baked={bakedCurrentUrl ? 'true' : 'false'}
            onLoad={(e) => {
              if (lastReportedUrlRef.current !== currentUrl) {
                lastReportedUrlRef.current = currentUrl;
                visualReadyCbRef.current?.(currentUrl);
              }
              const img = e.currentTarget;
              const isBaked = Boolean(bakedCurrentUrl) || img.dataset.isBaked === 'true';
              if (
                !isBaked &&
                img.dataset.isBaked !== 'true' &&
                img.getAttribute('src') === currentUrl &&
                img.complete &&
                img.naturalWidth > 0 &&
                lastReportedLightingRef.current?.url !== currentUrl
              ) {
                lastReportedLightingRef.current = { url: currentUrl, isOffDom: false };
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
