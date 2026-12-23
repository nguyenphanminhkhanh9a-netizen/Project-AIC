import type { ScenePresetId } from './types';

export type LightDirection = 'top-right' | 'ambient-top' | 'horizon-warm' | 'ambient';
export type OutfitToneClass = 'bright' | 'balanced' | 'dark';

export interface OutfitLuminanceMetrics {
  /** Tỷ lệ pixel không trong suốt có độ sáng Y >= 0.74 (áo trắng / đồ ban ngày chói) */
  highlightShare: number;
  /** Tỷ lệ pixel không trong suốt có độ sáng Y <= 0.24 (áo khoác đen / đồ tối ban đêm) */
  darkShare: number;
  /** Phân vị 85% độ sáng Y trong vùng không trong suốt */
  p85Luminance: number;
  /** Độ sáng trung bình Y trong vùng không trong suốt */
  meanLuminance: number;
  /** Số pixel mẫu không trong suốt (alpha >= 24) */
  opaqueSampleCount: number;
  /** true nếu đo từ ảnh thực, false nếu dùng fallback trung tính (JSDOM / lỗi CORS / ảnh rỗng) */
  isMeasured: boolean;
}

export interface AdaptiveLightingOptions {
  /**
   * Độ sáng nền tuỳ chỉnh trong tương lai (0.0 = đêm đen .. 1.0 = ban ngày trắng sáng).
   * null/undefined => dùng độ sáng mặc định của preset hiện tại.
   */
  backdropLuminance?: number | null;
  /** Cho phép nền tuỳ chỉnh trong tương lai ép ánh sáng tản đều khi không có nguồn sáng định hướng */
  lightDirectionOverride?: LightDirection | null;
}

export interface AdaptiveLightingProfile {
  scene: ScenePresetId;
  /** Cường độ hoà ánh sáng thực tế [0..1] (0 khi nền sáng ban ngày hoặc tắt) */
  strength: number;
  /** Phân loại trang phục: 'bright' | 'balanced' | 'dark' */
  outfitTone: OutfitToneClass;
  /** Hướng nguồn sáng thực tế: 'top-right' (Giờ xanh) | 'ambient-top' (Sương mù) | 'horizon-warm' (Hoàng hôn) | 'ambient' */
  lightDirection: LightDirection;
  /** Chuỗi 8 giá trị bảng cho SVG <feFuncR/G/B type="table"> (format 3 chữ số thập phân) */
  tableR: string;
  tableG: string;
  tableB: string;
  /** Thông số viền sáng tách khối (SVG feOffset + feGaussianBlur + feFlood) */
  rimDx: number;
  rimDy: number;
  rimBlur: number;
  rimColor: string;
  rimOpacity: number;
  /** Bóng mềm tiếp đất trong SVG feDropShadow */
  dropShadowColor: string;
  dropShadowOpacity: number;
  /** CSS radial-gradient cho vầng sáng đêm tách lưng (.bh-stage-character-halo) */
  haloBackground: string;
  haloOpacity: number;
}

export const DEFAULT_OUTFIT_METRICS: OutfitLuminanceMetrics = {
  highlightShare: 0.3,
  darkShare: 0.18,
  p85Luminance: 0.84,
  meanLuminance: 0.52,
  opaqueSampleCount: 0,
  isMeasured: false,
};

const MAX_CACHE_ENTRIES = 32;
const ANALYSIS_SIZE = 64;
const ALPHA_THRESHOLD = 24;
const HISTOGRAM_BINS = 64;
const IDENTITY_STOPS = [0.0, 0.143, 0.286, 0.429, 0.571, 0.714, 0.857, 1.0];

const luminanceCache = new Map<string, OutfitLuminanceMetrics>();
let sharedAnalysisCanvas: HTMLCanvasElement | null = null;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function getCachedMetrics(cacheKey: string): OutfitLuminanceMetrics | null {
  const existing = luminanceCache.get(cacheKey);
  if (!existing) {
    return null;
  }
  luminanceCache.delete(cacheKey);
  luminanceCache.set(cacheKey, existing);
  return existing;
}

function setCachedMetrics(cacheKey: string, metrics: OutfitLuminanceMetrics): void {
  if (luminanceCache.has(cacheKey)) {
    luminanceCache.delete(cacheKey);
  } else if (luminanceCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = luminanceCache.keys().next().value;
    if (oldestKey !== undefined) {
      luminanceCache.delete(oldestKey);
    }
  }
  luminanceCache.set(cacheKey, metrics);
}

export function clearOutfitLuminanceCache(): void {
  luminanceCache.clear();
}

export function analyzeOutfitLuminanceFromImageData(
  data: Uint8ClampedArray,
): OutfitLuminanceMetrics {
  const histogram = new Uint32Array(HISTOGRAM_BINS);
  let opaqueSampleCount = 0;
  let sumY = 0;
  let highlightCount = 0;
  let darkCount = 0;

  for (let i = 0; i + 3 < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha < ALPHA_THRESHOLD) {
      continue;
    }
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

    opaqueSampleCount += 1;
    sumY += y;
    if (y >= 0.74) {
      highlightCount += 1;
    }
    if (y <= 0.24) {
      darkCount += 1;
    }

    const bin = Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(y * HISTOGRAM_BINS)));
    histogram[bin] += 1;
  }

  if (opaqueSampleCount === 0) {
    return DEFAULT_OUTFIT_METRICS;
  }

  const p85Target = opaqueSampleCount * 0.85;
  let cumulative = 0;
  let p85Luminance = 0.84;
  for (let bin = 0; bin < HISTOGRAM_BINS; bin += 1) {
    cumulative += histogram[bin];
    if (cumulative >= p85Target) {
      p85Luminance = (bin + 0.5) / HISTOGRAM_BINS;
      break;
    }
  }

  return {
    highlightShare: highlightCount / opaqueSampleCount,
    darkShare: darkCount / opaqueSampleCount,
    p85Luminance,
    meanLuminance: sumY / opaqueSampleCount,
    opaqueSampleCount,
    isMeasured: true,
  };
}

export function analyzeImageElementLuminance(
  img: HTMLImageElement,
  cacheKey: string,
): OutfitLuminanceMetrics {
  const cached = getCachedMetrics(cacheKey);
  if (cached) {
    return cached;
  }

  if (
    typeof document === 'undefined' ||
    !img ||
    !img.complete ||
    img.naturalWidth <= 0 ||
    img.naturalHeight <= 0
  ) {
    return DEFAULT_OUTFIT_METRICS;
  }

  try {
    if (!sharedAnalysisCanvas) {
      sharedAnalysisCanvas = document.createElement('canvas');
      sharedAnalysisCanvas.width = ANALYSIS_SIZE;
      sharedAnalysisCanvas.height = ANALYSIS_SIZE;
    }
    const ctx = sharedAnalysisCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return DEFAULT_OUTFIT_METRICS;
    }
    ctx.clearRect(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    ctx.drawImage(img, 0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    const imageData = ctx.getImageData(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    const metrics = analyzeOutfitLuminanceFromImageData(imageData.data);
    setCachedMetrics(cacheKey, metrics);
    return metrics;
  } catch {
    return DEFAULT_OUTFIT_METRICS;
  }
}

export function computeAdaptiveStrength(metrics: OutfitLuminanceMetrics): {
  strength: number;
  outfitTone: OutfitToneClass;
} {
  const highlightFactor = clamp01((metrics.highlightShare - 0.12) / 0.26);
  const p85Factor = clamp01((metrics.p85Luminance - 0.56) / 0.34);
  const darkGuard = 1 - 0.65 * clamp01((metrics.darkShare - 0.28) / 0.34);
  const raw = (highlightFactor * 0.72 + p85Factor * 0.28) * darkGuard;
  const strength = clamp01(0.24 + raw * 0.76);

  let outfitTone: OutfitToneClass = 'balanced';
  if (metrics.darkShare >= 0.38 && metrics.highlightShare < 0.22) {
    outfitTone = 'dark';
  } else if (metrics.highlightShare >= 0.26 || strength >= 0.68) {
    outfitTone = 'bright';
  }

  return { strength, outfitTone };
}

function buildInterpolatedTable(
  targetStops: readonly number[],
  effectiveStrength: number,
  shadowLift: number,
): string {
  const result: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    let val = IDENTITY_STOPS[i] + (targetStops[i] - IDENTITY_STOPS[i]) * effectiveStrength;
    if (i === 0 && shadowLift > 0) {
      val += shadowLift;
    }
    result.push(clamp01(val).toFixed(3));
  }
  return result.join(' ');
}

interface ScenePresetCurve {
  targetR: readonly number[];
  targetG: readonly number[];
  targetB: readonly number[];
  defaultDirection: LightDirection;
  rimDx: number;
  rimDy: number;
  rimBlur: number;
  rimBlurDark: number;
  rimColor: string;
  rimColorDark: string;
  rimOpacity: number;
  rimOpacityDark: number;
  dropShadowColor: string;
  dropShadowOpacity: number;
  haloBackground: string;
  haloOpacity: number;
  haloOpacityDark: number;
}

const SCENE_PRESET_CURVES: Record<ScenePresetId, ScenePresetCurve> = {
  default: {
    targetR: [0.0, 0.11, 0.25, 0.4, 0.54, 0.66, 0.74, 0.8],
    targetG: [0.01, 0.13, 0.28, 0.44, 0.59, 0.72, 0.81, 0.86],
    targetB: [0.03, 0.16, 0.33, 0.5, 0.66, 0.79, 0.88, 0.94],
    defaultDirection: 'top-right',
    rimDx: -3.0,
    rimDy: 1.5,
    rimBlur: 1.4,
    rimBlurDark: 1.6,
    rimColor: '#cbe0ff',
    rimColorDark: '#d4e5ff',
    rimOpacity: 0.54,
    rimOpacityDark: 0.64,
    dropShadowColor: '#040812',
    dropShadowOpacity: 0.45,
    haloBackground:
      'radial-gradient(ellipse 48% 46% at 54% 46%, rgba(186, 210, 248, 0.16), rgba(120, 152, 204, 0.04) 55%, transparent 100%)',
    haloOpacity: 0.82,
    haloOpacityDark: 1.0,
  },
  sunset_warm: {
    targetR: [0.04, 0.17, 0.33, 0.49, 0.65, 0.78, 0.88, 0.94],
    targetG: [0.02, 0.13, 0.27, 0.42, 0.56, 0.69, 0.79, 0.85],
    targetB: [0.03, 0.14, 0.27, 0.41, 0.54, 0.66, 0.76, 0.83],
    defaultDirection: 'horizon-warm',
    rimDx: -2.4,
    rimDy: 1.2,
    rimBlur: 1.6,
    rimBlurDark: 1.6,
    rimColor: '#f2c4b4',
    rimColorDark: '#f2c4b4',
    rimOpacity: 0.54,
    rimOpacityDark: 0.62,
    dropShadowColor: '#0d0914',
    dropShadowOpacity: 0.42,
    haloBackground:
      'radial-gradient(ellipse 48% 46% at 52% 46%, rgba(233, 183, 168, 0.18), rgba(202, 148, 140, 0.04) 55%, transparent 100%)',
    haloOpacity: 0.84,
    haloOpacityDark: 1.0,
  },
  cozy_study: {
    targetR: [0.02, 0.14, 0.28, 0.42, 0.56, 0.69, 0.8, 0.88],
    targetG: [0.02, 0.14, 0.29, 0.43, 0.57, 0.7, 0.81, 0.89],
    targetB: [0.03, 0.15, 0.3, 0.45, 0.59, 0.72, 0.83, 0.91],
    defaultDirection: 'ambient-top',
    rimDx: 0,
    rimDy: 2.2,
    rimBlur: 2.4,
    rimBlurDark: 2.4,
    rimColor: '#d8e0eb',
    rimColorDark: '#d8e0eb',
    rimOpacity: 0.34,
    rimOpacityDark: 0.46,
    dropShadowColor: '#0a0d14',
    dropShadowOpacity: 0.34,
    haloBackground:
      'radial-gradient(ellipse 46% 44% at 50% 46%, rgba(214, 222, 232, 0.13), rgba(164, 174, 188, 0.03) 55%, transparent 100%)',
    haloOpacity: 0.72,
    haloOpacityDark: 0.92,
  },
};

export function computeAdaptiveLightingProfile(
  scene: ScenePresetId,
  metrics: OutfitLuminanceMetrics,
  options?: AdaptiveLightingOptions,
): AdaptiveLightingProfile {
  const preset = SCENE_PRESET_CURVES[scene] ?? SCENE_PRESET_CURVES.default;
  const { strength: baseStrength, outfitTone } = computeAdaptiveStrength(metrics);

  const darknessFactor =
    typeof options?.backdropLuminance === 'number' && Number.isFinite(options.backdropLuminance)
      ? clamp01((0.68 - options.backdropLuminance) / 0.46)
      : 1.0;

  const effectiveStrength = clamp01(baseStrength * darknessFactor);
  const darkShadowLift = outfitTone === 'dark' && darknessFactor > 0 ? 0.016 * darknessFactor : 0;
  const darkBlueLift =
    outfitTone === 'dark' && darknessFactor > 0 && scene === 'default'
      ? 0.022 * darknessFactor
      : darkShadowLift;

  const tableR = buildInterpolatedTable(preset.targetR, effectiveStrength, darkShadowLift);
  const tableG = buildInterpolatedTable(preset.targetG, effectiveStrength, darkShadowLift);
  const tableB = buildInterpolatedTable(preset.targetB, effectiveStrength, darkBlueLift);

  let lightDirection: LightDirection = options?.lightDirectionOverride ?? preset.defaultDirection;
  let rimDx = preset.rimDx;
  let rimDy = preset.rimDy;
  let rimBlur = outfitTone === 'dark' ? preset.rimBlurDark : preset.rimBlur;
  const rimColor = outfitTone === 'dark' ? preset.rimColorDark : preset.rimColor;
  let rimOpacity =
    (outfitTone === 'dark' ? preset.rimOpacityDark : preset.rimOpacity) * darknessFactor;

  if (options?.lightDirectionOverride === 'ambient') {
    lightDirection = 'ambient';
    rimDx = 0;
    rimDy = 2.0;
    rimBlur = 2.4;
    rimOpacity *= 0.72;
  }

  return {
    scene,
    strength: effectiveStrength,
    outfitTone,
    lightDirection,
    tableR,
    tableG,
    tableB,
    rimDx,
    rimDy,
    rimBlur,
    rimColor,
    rimOpacity,
    dropShadowColor: preset.dropShadowColor,
    dropShadowOpacity: preset.dropShadowOpacity * darknessFactor,
    haloBackground: preset.haloBackground,
    haloOpacity:
      (outfitTone === 'dark' ? preset.haloOpacityDark : preset.haloOpacity) * darknessFactor,
  };
}
