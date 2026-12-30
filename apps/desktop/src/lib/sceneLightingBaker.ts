import type { AdaptiveLightingProfile } from './sceneLighting';

export type BakedBottomMaskMode = 'none' | 'stage' | 'preview';

export interface BakeLightingOptions {
  profile: AdaptiveLightingProfile | null;
  lightingActive: boolean;
  /** true for body / static sprite (needs rim light + soft shadow); false for eye/mouth inside face */
  includeRimAndShadow: boolean;
  /** true to pre-bake soft shadow when lightingActive=false (replaces 60fps CSS drop-shadow(26px)) */
  bakeOffDropShadow?: boolean;
  /** 'stage' (84%->94%->100%) for Trang chủ, 'preview' (74%->90%->100%) for Khung cảnh, 'none' default */
  bottomMask?: BakedBottomMaskMode;
}

function applyBottomFadeMask(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  mode: BakedBottomMaskMode,
): boolean {
  if (mode === 'none') {
    return true;
  }
  if (typeof ctx.createLinearGradient !== 'function') {
    return false;
  }
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  if (!grad || typeof grad.addColorStop !== 'function') {
    return false;
  }
  if (mode === 'stage') {
    grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.84, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.94, 'rgba(0, 0, 0, 0.52)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  } else {
    grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.74, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.9, 'rgba(0, 0, 0, 0.48)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  }
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
  return true;
}

export function buildLightingProfileKey(
  profile: AdaptiveLightingProfile | null,
  lightingActive: boolean,
): string {
  if (!lightingActive || !profile) {
    return 'off';
  }
  return [
    profile.tableR,
    profile.tableG,
    profile.tableB,
    profile.rimDx,
    profile.rimDy,
    profile.rimBlur,
    profile.rimColor,
    profile.rimOpacity.toFixed(3),
    profile.dropShadowColor,
    profile.dropShadowOpacity.toFixed(3),
  ].join('|');
}

export function buildLut256(tableStr: string): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256);
  const tokens = tableStr
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const stops: number[] = [];
  for (const token of tokens) {
    const parsed = Number(token);
    if (Number.isFinite(parsed)) {
      stops.push(Math.max(0, Math.min(1, parsed)));
    }
  }

  if (stops.length < 2) {
    for (let i = 0; i < 256; i += 1) {
      lut[i] = i;
    }
    return lut;
  }

  const n = stops.length;
  for (let i = 0; i < 256; i += 1) {
    const c = i / 255;
    const scaled = c * (n - 1);
    const k = Math.min(n - 2, Math.floor(scaled));
    const t = scaled - k;
    const val = stops[k] + (stops[k + 1] - stops[k]) * t;
    lut[i] = Math.round(Math.max(0, Math.min(1, val)) * 255);
  }
  return lut;
}

export function hexToRgba(hex: string, alpha: number): string {
  const safeAlpha = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;
  const trimmed = hex.trim();
  const matchShort = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (matchShort) {
    const [rHex, gHex, bHex] = matchShort[1].split('');
    const r = parseInt(rHex + rHex, 16);
    const g = parseInt(gHex + gHex, 16);
    const b = parseInt(bHex + bHex, 16);
    return `rgba(${r}, ${g}, ${b}, ${safeAlpha})`;
  }
  const matchFull = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
  if (matchFull) {
    const full = matchFull[1];
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${safeAlpha})`;
  }
  return `rgba(0, 0, 0, ${safeAlpha})`;
}

export async function canvasToBlobUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  if (
    typeof canvas.toBlob !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }
  return new Promise<string | null>((resolve) => {
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        try {
          resolve(URL.createObjectURL(blob));
        } catch {
          resolve(null);
        }
      }, 'image/png');
    } catch {
      resolve(null);
    }
  });
}

export async function bakeLightingBitmap(
  sourceImg: HTMLImageElement,
  options: BakeLightingOptions,
): Promise<string | null> {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    !sourceImg ||
    !sourceImg.complete ||
    sourceImg.naturalWidth <= 0 ||
    sourceImg.naturalHeight <= 0
  ) {
    return null;
  }

  const {
    profile,
    lightingActive,
    includeRimAndShadow,
    bakeOffDropShadow = false,
    bottomMask = 'none',
  } = options;
  const isOn = Boolean(lightingActive && profile);
  if (!isOn && (!bakeOffDropShadow || !includeRimAndShadow)) {
    return null;
  }

  const w = sourceImg.naturalWidth;
  const h = sourceImg.naturalHeight;

  try {
    if (isOn && profile) {
      const gradedCanvas = document.createElement('canvas');
      gradedCanvas.width = w;
      gradedCanvas.height = h;
      if (typeof gradedCanvas.toBlob !== 'function') {
        return null;
      }

      const gCtx =
        gradedCanvas.getContext('2d', { willReadFrequently: true }) ??
        gradedCanvas.getContext('2d');
      if (
        !gCtx ||
        typeof gCtx.drawImage !== 'function' ||
        typeof gCtx.getImageData !== 'function' ||
        typeof gCtx.putImageData !== 'function'
      ) {
        return null;
      }

      gCtx.drawImage(sourceImg, 0, 0, w, h);
      const imgData = gCtx.getImageData(0, 0, w, h);
      const { data } = imgData;
      const lutR = buildLut256(profile.tableR);
      const lutG = buildLut256(profile.tableG);
      const lutB = buildLut256(profile.tableB);

      for (let i = 0; i + 3 < data.length; i += 4) {
        if (data[i + 3] > 0) {
          data[i] = lutR[data[i]];
          data[i + 1] = lutG[data[i + 1]];
          data[i + 2] = lutB[data[i + 2]];
        }
      }
      gCtx.putImageData(imgData, 0, 0);

      if (!includeRimAndShadow) {
        return await canvasToBlobUrl(gradedCanvas);
      }

      const rimCanvas = document.createElement('canvas');
      rimCanvas.width = w;
      rimCanvas.height = h;
      const rCtx = rimCanvas.getContext('2d');
      if (!rCtx) {
        return null;
      }
      rCtx.drawImage(sourceImg, 0, 0, w, h);
      rCtx.globalCompositeOperation = 'destination-out';
      rCtx.drawImage(sourceImg, profile.rimDx, profile.rimDy, w, h);
      rCtx.globalCompositeOperation = 'source-in';
      rCtx.fillStyle = hexToRgba(profile.rimColor, profile.rimOpacity);
      rCtx.fillRect(0, 0, w, h);

      const mergedCanvas = document.createElement('canvas');
      mergedCanvas.width = w;
      mergedCanvas.height = h;
      const mCtx = mergedCanvas.getContext('2d');
      if (!mCtx) {
        return null;
      }
      mCtx.drawImage(gradedCanvas, 0, 0);
      mCtx.save();
      mCtx.globalCompositeOperation = 'screen';
      mCtx.filter = `blur(${profile.rimBlur}px)`;
      mCtx.drawImage(rimCanvas, 0, 0);
      mCtx.restore();

      const finalCanvas = document.createElement('canvas');
      finalCanvas.width = w;
      finalCanvas.height = h;
      const fCtx = finalCanvas.getContext('2d');
      if (!fCtx) {
        return null;
      }
      fCtx.save();
      fCtx.shadowColor = hexToRgba(profile.dropShadowColor, profile.dropShadowOpacity);
      fCtx.shadowBlur = 14;
      fCtx.shadowOffsetX = 0;
      fCtx.shadowOffsetY = 6;
      fCtx.drawImage(mergedCanvas, 0, 0);
      fCtx.restore();

      if (!applyBottomFadeMask(fCtx, w, h, bottomMask)) {
        return null;
      }

      return await canvasToBlobUrl(finalCanvas);
    }

    if (!isOn && bakeOffDropShadow && includeRimAndShadow) {
      const finalCanvas = document.createElement('canvas');
      finalCanvas.width = w;
      finalCanvas.height = h;
      if (typeof finalCanvas.toBlob !== 'function') {
        return null;
      }
      const fCtx = finalCanvas.getContext('2d');
      if (!fCtx || typeof fCtx.drawImage !== 'function') {
        return null;
      }
      fCtx.save();
      fCtx.shadowColor = 'rgba(4, 8, 16, 0.36)';
      fCtx.shadowBlur = 16;
      fCtx.shadowOffsetX = 0;
      fCtx.shadowOffsetY = 6;
      fCtx.drawImage(sourceImg, 0, 0, w, h);
      fCtx.restore();
      if (!applyBottomFadeMask(fCtx, w, h, bottomMask)) {
        return null;
      }
      return await canvasToBlobUrl(finalCanvas);
    }

    return null;
  } catch {
    return null;
  }
}

export async function loadRawImageElement(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined' || !url) {
    return null;
  }
  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    let settled = false;

    const finalizeLoaded = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (typeof img.decode === 'function') {
        void img
          .decode()
          .then(
            () => {
              resolve(img.naturalWidth > 0 ? img : null);
            },
            () => {
              resolve(img.complete && img.naturalWidth > 0 ? img : null);
            },
          );
        return;
      }
      resolve(img.complete && img.naturalWidth > 0 ? img : null);
    };

    img.onload = () => {
      finalizeLoaded();
    };
    img.onerror = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(null);
    };
    img.src = url;

    if (img.complete && img.naturalWidth > 0) {
      finalizeLoaded();
    }
  });
}
