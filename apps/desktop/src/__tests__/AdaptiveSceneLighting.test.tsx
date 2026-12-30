import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnimatedCharacterSprite } from '../components/AnimatedCharacterSprite';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CharacterOverlay } from '../components/CharacterOverlay';
import { CompanionStage } from '../components/CompanionStage';
import { VnLayeredSprite } from '../components/VnLayeredSprite';
import {
  analyzeImageElementLuminance,
  analyzeOutfitLuminanceFromImageData,
  clearOutfitLuminanceCache,
  computeAdaptiveLightingProfile,
  DEFAULT_OUTFIT_METRICS,
} from '../lib/sceneLighting';
import * as sceneLightingBaker from '../lib/sceneLightingBaker';
import type { CustomSceneEntry, VnRenderState } from '../lib/types';

vi.mock('../lib/sceneLightingBaker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/sceneLightingBaker')>();
  return {
    ...actual,
    bakeLightingBitmap: vi.fn(actual.bakeLightingBitmap),
    loadRawImageElement: vi.fn(actual.loadRawImageElement),
  };
});

function makeRgbaBuffer(
  pixels: Array<[number, number, number, number]>,
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b, a], idx) => {
    const offset = idx * 4;
    buf[offset] = r;
    buf[offset + 1] = g;
    buf[offset + 2] = b;
    buf[offset + 3] = a;
  });
  return buf;
}

function parseTableStops(table: string): number[] {
  return table.split(' ').map(Number);
}

describe('Adaptive Scene Lighting (PR #84)', () => {
  beforeEach(() => {
    clearOutfitLuminanceCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. compresses bright daytime outfits without crushing darks', () => {
    const brightPixels: Array<[number, number, number, number]> = [
      ...Array.from({ length: 40 }, (): [number, number, number, number] => [242, 244, 248, 255]),
      ...Array.from({ length: 10 }, (): [number, number, number, number] => [44, 52, 68, 255]),
    ];
    const metrics = analyzeOutfitLuminanceFromImageData(makeRgbaBuffer(brightPixels));
    const profile = computeAdaptiveLightingProfile('default', metrics);

    expect(metrics.isMeasured).toBe(true);
    expect(profile.outfitTone).toBe('bright');
    expect(profile.strength).toBeGreaterThanOrEqual(0.8);

    const stopsR = parseTableStops(profile.tableR);
    expect(stopsR).toHaveLength(8);
    expect(stopsR[7]).toBeLessThanOrEqual(0.84);
    expect(stopsR[0]).toBeLessThanOrEqual(0.02);
  });

  it('2. protects dark jackets with bright anime faces from black crush and boosts rim light', () => {
    const darkJacketPixels: Array<[number, number, number, number]> = [
      ...Array.from({ length: 65 }, (): [number, number, number, number] => [26, 30, 38, 255]),
      ...Array.from({ length: 24 }, (): [number, number, number, number] => [110, 118, 132, 255]),
      ...Array.from({ length: 11 }, (): [number, number, number, number] => [246, 224, 212, 255]),
    ];
    const brightMetrics = analyzeOutfitLuminanceFromImageData(
      makeRgbaBuffer(
        Array.from({ length: 50 }, (): [number, number, number, number] => [240, 242, 248, 255]),
      ),
    );
    const darkMetrics = analyzeOutfitLuminanceFromImageData(makeRgbaBuffer(darkJacketPixels));

    const brightProfile = computeAdaptiveLightingProfile('default', brightMetrics);
    const darkProfile = computeAdaptiveLightingProfile('default', darkMetrics);

    expect(darkProfile.outfitTone).toBe('dark');
    expect(darkProfile.strength).toBeLessThanOrEqual(0.35);

    const darkStopsR = parseTableStops(darkProfile.tableR);
    expect(darkStopsR[7]).toBeGreaterThanOrEqual(0.9);
    expect(darkStopsR[0]).toBeGreaterThan(0);
    expect(darkProfile.rimOpacity).toBeGreaterThan(brightProfile.rimOpacity);
  });

  it('3. ignores transparent padding pixels (alpha < 24)', () => {
    const opaqueOnly: Array<[number, number, number, number]> = Array.from(
      { length: 15 },
      (): [number, number, number, number] => [236, 240, 245, 255],
    );
    const padded: Array<[number, number, number, number]> = [
      ...Array.from({ length: 85 }, (): [number, number, number, number] => [0, 0, 0, 0]),
      ...opaqueOnly,
    ];

    const m1 = analyzeOutfitLuminanceFromImageData(makeRgbaBuffer(opaqueOnly));
    const m2 = analyzeOutfitLuminanceFromImageData(makeRgbaBuffer(padded));

    expect(m2.opaqueSampleCount).toBe(15);
    expect(m2.highlightShare).toBeCloseTo(m1.highlightShare, 4);
    expect(m2.darkShare).toBeCloseTo(m1.darkShare, 4);
    expect(analyzeOutfitLuminanceFromImageData(makeRgbaBuffer([[255, 255, 255, 10]]))).toEqual(
      DEFAULT_OUTFIT_METRICS,
    );
  });

  it('4. maps scene presets to distinct directional rim lights and non-neon colors', () => {
    const night = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);
    const mist = computeAdaptiveLightingProfile('cozy_study', DEFAULT_OUTFIT_METRICS);
    const sunset = computeAdaptiveLightingProfile('sunset_warm', DEFAULT_OUTFIT_METRICS);

    expect(night.lightDirection).toBe('top-right');
    expect(night.rimDx).toBeLessThan(0);
    expect(night.rimColor).toBe('#cbe0ff');

    expect(mist.lightDirection).toBe('ambient-top');
    expect(mist.rimDx).toBe(0);

    expect(sunset.lightDirection).toBe('horizon-warm');
    expect(sunset.rimColor).toBe('#f2c4b4');
  });

  it('5. disables darkening on bright daytime backdrops and supports ambient override', () => {
    const daytime = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS, {
      backdropLuminance: 0.78,
      lightDirectionOverride: 'ambient',
    });

    expect(daytime.strength).toBe(0);
    expect(daytime.rimOpacity).toBe(0);
    expect(daytime.haloOpacity).toBe(0);
    expect(daytime.lightDirection).toBe('ambient');
    expect(daytime.tableR).toBe('0.000 0.143 0.286 0.429 0.571 0.714 0.857 1.000');
  });

  it('6. handles JSDOM null 2d context / SecurityError safely and caches LRU hits', () => {
    const fakeImg = {
      complete: true,
      naturalWidth: 100,
      naturalHeight: 100,
    } as unknown as HTMLImageElement;

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(null);
    expect(analyzeImageElementLuminance(fakeImg, 'jsdom-null')).toEqual(DEFAULT_OUTFIT_METRICS);

    getContextSpy.mockImplementation(() => {
      throw new DOMException('SecurityError');
    });
    expect(analyzeImageElementLuminance(fakeImg, 'jsdom-sec')).toEqual(DEFAULT_OUTFIT_METRICS);

    const getImageData = vi.fn(() => ({
      data: makeRgbaBuffer(
        Array.from({ length: 16 }, (): [number, number, number, number] => [240, 242, 248, 255]),
      ),
    }));
    getContextSpy.mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData,
    } as unknown as CanvasRenderingContext2D);

    const first = analyzeImageElementLuminance(fakeImg, 'cached-outfit');
    const second = analyzeImageElementLuminance(fakeImg, 'cached-outfit');
    expect(first.isMeasured).toBe(true);
    expect(second).toEqual(first);
    expect(getImageData).toHaveBeenCalledTimes(1);
  });

  it('7. integrates CompanionStage, BlueHourRightPanel, and isolates CharacterOverlay', () => {
    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="default"
        adaptiveLightingEnabled={true}
      />,
    );

    const slot = container.querySelector('.character-stage-slot') as HTMLElement;
    expect(slot.dataset.adaptiveLighting).toBe('auto');
    expect(slot.dataset.lightingDirection).toBe('top-right');
    expect(container.querySelector('.bh-lighting-svg-defs feComponentTransfer')).not.toBeNull();
    expect(container.querySelector('.bh-lighting-svg-defs feOffset')).not.toBeNull();
    expect(container.querySelector('.bh-lighting-svg-defs feBlend')).not.toBeNull();
    expect(container.querySelector('.bh-lighting-svg-defs feDropShadow')).not.toBeNull();
    expect(container.querySelector('.bh-stage-character-halo')).not.toBeNull();

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="default"
        adaptiveLightingEnabled={false}
      />,
    );
    expect(container.querySelector('.bh-lighting-svg-defs')).toBeNull();
    expect(slot.dataset.adaptiveLighting).toBe('off');

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="default"
        adaptiveLightingEnabled={true}
        subpageActive={true}
      />,
    );
    expect(container.querySelector('.bh-lighting-svg-defs')).toBeNull();
    expect(slot.dataset.adaptiveLighting).toBe('off');

    const onToggle = vi.fn();
    const { rerender: rerenderPanel } = render(
      <BlueHourRightPanel
        activeScene="default"
        scrimOpacity={0.1}
        activeMemoryCount={2}
        characterShortName="Miku"
        collapsed={false}
        onSelectScene={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        adaptiveLightingEnabled={true}
        onToggleAdaptiveLighting={onToggle}
        onOpenMemories={vi.fn()}
      />,
    );

    expect(screen.getByText('ánh trăng · tự động')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tắt' }));
    expect(onToggle).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Tự động' }));
    expect(onToggle).toHaveBeenCalledWith(true);

    rerenderPanel(
      <BlueHourRightPanel
        activeScene="cozy_study"
        scrimOpacity={0.1}
        activeMemoryCount={2}
        characterShortName="Miku"
        collapsed={false}
        onSelectScene={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        adaptiveLightingEnabled={true}
        onToggleAdaptiveLighting={onToggle}
        onOpenMemories={vi.fn()}
      />,
    );
    expect(screen.getByText('tản sương · tự động')).toBeInTheDocument();

    rerenderPanel(
      <BlueHourRightPanel
        activeScene="sunset_warm"
        scrimOpacity={0.1}
        activeMemoryCount={2}
        characterShortName="Miku"
        collapsed={false}
        onSelectScene={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        adaptiveLightingEnabled={false}
        onToggleAdaptiveLighting={onToggle}
        onOpenMemories={vi.fn()}
      />,
    );
    expect(screen.getByText('màu trang phục gốc')).toBeInTheDocument();

    const { container: overlayContainer } = render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-overlay"
        emotionLabel="Dịu dàng"
        subtitleVi="Xin chào!"
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onHideOverlay={vi.fn()}
      />,
    );
    expect(overlayContainer.querySelector('.bh-lighting-svg-defs')).toBeNull();
    expect(overlayContainer.querySelector('.bh-stage-character-halo')).toBeNull();
  });

  it('8. re-analyzes loaded sprite immediately when adaptiveLightingEnabled toggles false -> true', () => {
    const getImageData = vi.fn(() => ({
      data: makeRgbaBuffer(
        Array.from({ length: 16 }, (): [number, number, number, number] => [24, 28, 36, 255]),
      ),
    }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData,
    } as unknown as CanvasRenderingContext2D);

    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-dark-toggle"
        emotionLabel="Dịu dàng"
        scene="default"
        adaptiveLightingEnabled={false}
      />,
    );

    const img = container.querySelector('.character-sprite-img') as HTMLImageElement;
    Object.defineProperty(img, 'complete', { configurable: true, value: true });
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 120 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 240 });
    fireEvent.load(img);

    expect(getImageData).not.toHaveBeenCalled();

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-dark-toggle"
        emotionLabel="Dịu dàng"
        scene="default"
        adaptiveLightingEnabled={true}
      />,
    );

    expect(getImageData).toHaveBeenCalledTimes(1);
    const slot = container.querySelector('.character-stage-slot') as HTMLElement;
    expect(slot.dataset.outfitTone).toBe('dark');
  });

  it('9. isolates static lighting filters onto .vn-layered-art / .sprite-crossfade-art away from 60fps breathing shells', async () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    let blobIdx = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        blobIdx += 1;
        return `blob:vn-art-test-${blobIdx}`;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    try {
      const vnState: VnRenderState = {
        render_mode: 'vn_layered',
        outfit_id: 'school',
        pose_id: 'front',
        variant_id: 'v1',
        emotion: 'neutral',
        intensity: 0.4,
        motion: 'none',
        blink: false,
        idle_decay_seconds: 25,
        canvas: { width: 1000, height: 1500 },
        eye_rect: { x: 250, y: 300, w: 500, h: 150 },
        mouth_rect: { x: 400, y: 600, w: 200, h: 150 },
        body_path: 'outfits/school/poses/front/body.png',
        eye_paths: ['outfits/school/poses/front/eyes/open.png'],
        mouth_paths: ['outfits/school/poses/front/mouths/closed.png'],
      };
      const loadVnAssetBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

      const { container: vnContainer } = render(
        <VnLayeredSprite
          vnState={vnState}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
        />,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const vnShell = vnContainer.querySelector('.vn-layered-shell--current.vn-breathe');
      expect(vnShell).not.toBeNull();
      const vnArt = vnShell!.querySelector(':scope > .vn-layered-art');
      expect(vnArt).not.toBeNull();
      expect(vnArt!.querySelector('[data-vn-layer="body"]')).not.toBeNull();
      expect(vnArt!.querySelector('[data-vn-layer="eye"]')).not.toBeNull();
      expect(vnArt!.querySelector('[data-vn-layer="mouth"]')).not.toBeNull();

      const { container: spriteContainer } = render(
        <AnimatedCharacterSprite
          spriteUrl="blob:http://localhost/miku-art"
          alt="Nakano Miku"
        />,
      );
      const spriteShell = spriteContainer.querySelector('.sprite-crossfade-shell.miku-breathe');
      expect(spriteShell).not.toBeNull();
      const spriteArt = spriteShell!.querySelector(':scope > .sprite-crossfade-art');
      expect(spriteArt).not.toBeNull();
      expect(spriteArt!.querySelector('img.sprite-layer')).not.toBeNull();

      const stylesDir = path.resolve(__dirname, '../styles');
      const stageShellCss = fs.readFileSync(path.join(stylesDir, 'blue-hour-stage-shell.css'), 'utf-8');
      const pagesCss = fs.readFileSync(path.join(stylesDir, 'blue-hour-pages.css'), 'utf-8');
      const blueHourCss = fs.readFileSync(path.join(stylesDir, 'blue-hour.css'), 'utf-8');

      expect(stageShellCss).toMatch(
        /\.character-stage-slot\.has-adaptive-lighting\s*>\s*\.vn-layered-stage\s+\.vn-layered-art[\s\S]*?\.character-stage-slot\.has-adaptive-lighting\s*>\s*\.sprite-crossfade-shell\s+\.sprite-crossfade-art\s*\{[^}]*filter:\s*var\(--bh-stage-lighting-filter,\s*none\)/,
      );
      expect(stageShellCss).not.toMatch(
        /\.character-stage-slot\.has-adaptive-lighting\s*>\s*\.vn-layered-stage\s*,/,
      );
      expect(stageShellCss).not.toMatch(
        /\.character-stage-slot\.has-adaptive-lighting\s*>\s*\.sprite-crossfade-shell\s*\{/,
      );
      expect(stageShellCss).toMatch(
        /\.character-stage-slot\[data-adaptive-lighting='off'\]\s*>\s*\.vn-layered-stage\s+\.vn-layered-art\s*\{[^}]*filter:\s*drop-shadow/,
      );

      expect(pagesCss).toMatch(
        /\.bh-scene-preview-wide-vn\.has-adaptive-lighting\s*>\s*\.vn-layered-stage\s+\.vn-layered-art[\s\S]*?filter:\s*var\(--bh-preview-lighting-filter,\s*none\)/,
      );
      expect(pagesCss).not.toMatch(
        /\.bh-scene-preview-wide-vn\.has-adaptive-lighting\s*>\s*\.vn-layered-stage\s*,/,
      );
      expect(pagesCss).toMatch(
        /\.bh-scene-preview-wide-vn\[data-adaptive-lighting='off'\]\s*>\s*\.vn-layered-stage\s+\.vn-layered-art[\s\S]*?filter:\s*drop-shadow/,
      );
      expect(pagesCss).toMatch(
        /\.bh-preview-custom-bg\s*\{[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/,
      );
      expect(blueHourCss).toMatch(
        /\.bh-custom-scene-media\s*\{[^}]*transform:\s*translateZ\(0\);[^}]*backface-visibility:\s*hidden;/,
      );
      expect(blueHourCss).toMatch(/\.vn-layered-stage[\s\S]{0,220}mask-image:[\s\S]{0,120}#000 84%/);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectUrl,
      });
    }
  });

  it('10. sceneLightingBaker interpolates LUTs, builds profile keys, and bakes safely with 0 padding', async () => {
    const { buildLut256, buildLightingProfileKey, bakeLightingBitmap } = sceneLightingBaker;

    // buildLut256: interpolates start/mid/end stops accurately
    const lut = buildLut256('0.050 0.150 0.300 0.450 0.600 0.720 0.800 0.840');
    expect(lut).toHaveLength(256);
    expect(lut[0]).toBe(Math.round(0.05 * 255));
    expect(lut[255]).toBe(Math.round(0.84 * 255));
    expect(lut[128]).toBe(134); // between 0.450 and 0.600 stops

    // buildLut256: invalid / empty inputs fall back safely to identity 0..255
    for (const bad of ['', '   ', '0.5', 'not-a-number foo']) {
      const identity = buildLut256(bad);
      expect(identity).toHaveLength(256);
      expect(identity[0]).toBe(0);
      expect(identity[128]).toBe(128);
      expect(identity[255]).toBe(255);
    }

    // buildLightingProfileKey: 'off' when inactive/null, distinct across profiles
    const nightProfile = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);
    const sunsetProfile = computeAdaptiveLightingProfile('sunset_warm', DEFAULT_OUTFIT_METRICS);
    expect(buildLightingProfileKey(null, true)).toBe('off');
    expect(buildLightingProfileKey(nightProfile, false)).toBe('off');
    const nightKey = buildLightingProfileKey(nightProfile, true);
    const sunsetKey = buildLightingProfileKey(sunsetProfile, true);
    expect(nightKey).not.toBe('off');
    expect(sunsetKey).not.toBe('off');
    expect(nightKey).not.toBe(sunsetKey);

    // bakeLightingBitmap: JSDOM null getContext('2d') returns null without throwing
    const sourceImg = {
      complete: true,
      naturalWidth: 960,
      naturalHeight: 1440,
    } as unknown as HTMLImageElement;

    const getCtxNullSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(null);
    await expect(
      bakeLightingBitmap(sourceImg, {
        profile: nightProfile,
        lightingActive: true,
        includeRimAndShadow: true,
        bakeOffDropShadow: true,
      }),
    ).resolves.toBeNull();
    getCtxNullSpy.mockRestore();

    // bakeLightingBitmap: mocked 2D context + toBlob preserves exact naturalWidth x naturalHeight
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    let bakedBlobSeq = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        bakedBlobSeq += 1;
        return `blob:baked-canvas-${bakedBlobSeq}`;
      }),
    });

    const createdCanvases: Array<{ width: number; height: number }> = [];
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = originalCreateElement(tagName);
      if (tagName.toLowerCase() === 'canvas') {
        const canvas = el as HTMLCanvasElement;
        const origWidthDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
        const origHeightDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height');
        let w = canvas.width;
        let h = canvas.height;
        const record = { width: w, height: h };
        createdCanvases.push(record);
        Object.defineProperty(canvas, 'width', {
          configurable: true,
          get: () => w,
          set: (val: number) => {
            w = val;
            record.width = val;
            origWidthDesc?.set?.call(canvas, val);
          },
        });
        Object.defineProperty(canvas, 'height', {
          configurable: true,
          get: () => h,
          set: (val: number) => {
            h = val;
            record.height = val;
            origHeightDesc?.set?.call(canvas, val);
          },
        });
      }
      return el;
    }) as typeof document.createElement);

    const assignedFilters: string[] = [];
    const assignedShadowBlurs: number[] = [];
    const pixelBuffer = new Uint8ClampedArray([
      200, 200, 200, 255, // opaque pixel -> LUT applied
      123, 45, 67, 0, // transparent pixel -> untouched
    ]);

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      const ctx = {
        globalCompositeOperation: 'source-over',
        fillStyle: '',
        shadowColor: '',
        shadowOffsetX: 0,
        shadowOffsetY: 0,
        drawImage: vi.fn(),
        fillRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        getImageData: vi.fn(() => ({ data: pixelBuffer })),
        putImageData: vi.fn(),
      } as unknown as CanvasRenderingContext2D;
      Object.defineProperty(ctx, 'filter', {
        configurable: true,
        get: () => '',
        set: (val: string) => {
          assignedFilters.push(val);
        },
      });
      Object.defineProperty(ctx, 'shadowBlur', {
        configurable: true,
        get: () => 0,
        set: (val: number) => {
          assignedShadowBlurs.push(val);
        },
      });
      return ctx;
    });
    HTMLCanvasElement.prototype.toBlob = function mockToBlob(cb) {
      cb(new Blob(['png'], { type: 'image/png' }));
    };

    try {
      const bodyResult = await bakeLightingBitmap(sourceImg, {
        profile: nightProfile,
        lightingActive: true,
        includeRimAndShadow: true,
        bakeOffDropShadow: true,
      });
      expect(bodyResult).toBe('blob:baked-canvas-1');
      expect(createdCanvases.length).toBeGreaterThanOrEqual(4);
      for (const dims of createdCanvases) {
        expect(dims.width).toBe(960);
        expect(dims.height).toBe(1440);
      }
      expect(assignedFilters).toContain(`blur(${nightProfile.rimBlur}px)`);
      expect(assignedShadowBlurs).toContain(14);
      expect(pixelBuffer[4]).toBe(123);
      expect(pixelBuffer[5]).toBe(45);
      expect(pixelBuffer[6]).toBe(67);
      expect(pixelBuffer[7]).toBe(0);

      // face layers (includeRimAndShadow: false) skip rim/shadow pass
      const filtersBeforeFace = assignedFilters.length;
      const shadowsBeforeFace = assignedShadowBlurs.length;
      const faceResult = await bakeLightingBitmap(sourceImg, {
        profile: nightProfile,
        lightingActive: true,
        includeRimAndShadow: false,
      });
      expect(faceResult).toBe('blob:baked-canvas-2');
      expect(assignedFilters.length).toBe(filtersBeforeFace);
      expect(assignedShadowBlurs.length).toBe(shadowsBeforeFace);

      // lightingActive=false with bakeOffDropShadow=true bakes soft shadow for body
      const offBodyResult = await bakeLightingBitmap(sourceImg, {
        profile: null,
        lightingActive: false,
        includeRimAndShadow: true,
        bakeOffDropShadow: true,
      });
      expect(offBodyResult).toBe('blob:baked-canvas-3');
      expect(assignedShadowBlurs).toContain(16);

      // lightingActive=false without bakeOffDropShadow returns null
      await expect(
        bakeLightingBitmap(sourceImg, {
          profile: null,
          lightingActive: false,
          includeRimAndShadow: true,
          bakeOffDropShadow: false,
        }),
      ).resolves.toBeNull();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      HTMLCanvasElement.prototype.toBlob = originalToBlob;
    }
  });

  it('11. VnLayeredSprite swaps to pre-baked URLs, reports raw source to onLightingSourceReady, and revokes baked URLs on unmount', async () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const urlByRel = ['blob:raw-body', 'blob:raw-eye', 'blob:raw-mouth'];
    let createIdx = 0;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        const next = urlByRel[createIdx] ?? `blob:raw-extra-${createIdx}`;
        createIdx += 1;
        return next;
      }),
    });
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeSpy,
    });

    const rawImagesByUrl = new Map<string, HTMLImageElement>();
    const makeFakeImg = (url: string): HTMLImageElement =>
      ({
        src: url,
        complete: true,
        naturalWidth: 960,
        naturalHeight: 1440,
        dataset: {},
        getAttribute: (attr: string) => (attr === 'src' ? url : null),
      }) as unknown as HTMLImageElement;

    rawImagesByUrl.set('blob:raw-body', makeFakeImg('blob:raw-body'));
    rawImagesByUrl.set('blob:raw-eye', makeFakeImg('blob:raw-eye'));
    rawImagesByUrl.set('blob:raw-mouth', makeFakeImg('blob:raw-mouth'));

    const loadRawSpy = vi
      .mocked(sceneLightingBaker.loadRawImageElement)
      .mockImplementation(async (url: string) => rawImagesByUrl.get(url) ?? null);
    const bakeSpy = vi
      .mocked(sceneLightingBaker.bakeLightingBitmap)
      .mockImplementation(async (img, opts) => {
        if (opts.includeRimAndShadow) {
          return 'blob:baked-body';
        }
        if (img === rawImagesByUrl.get('blob:raw-eye')) {
          return 'blob:baked-eye';
        }
        if (img === rawImagesByUrl.get('blob:raw-mouth')) {
          return 'blob:baked-mouth';
        }
        return null;
      });

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'neutral',
      intensity: 0.4,
      motion: 'none',
      blink: false,
      idle_decay_seconds: 25,
      canvas: { width: 960, height: 1440 },
      eye_rect: { x: 240, y: 288, w: 480, h: 144 },
      mouth_rect: { x: 384, y: 576, w: 192, h: 144 },
      body_path: 'outfits/school/poses/front/body.png',
      eye_paths: ['outfits/school/poses/front/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/front/mouths/closed.png'],
    };

    const loadVnAssetBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    const onLightingSourceReady = vi.fn();
    const profile = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);

    try {
      const { container, unmount } = render(
        <VnLayeredSprite
          vnState={vnState}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={profile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          onLightingSourceReady={onLightingSourceReady}
        />,
      );

      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      const stage = screen.getByTestId('vn-layered-stage');
      expect(stage).toHaveAttribute('data-lighting-baked', 'true');

      const bodyImg = container.querySelector('[data-vn-layer="body"]') as HTMLImageElement;
      const eyeImg = container.querySelector('[data-vn-layer="eye"]') as HTMLImageElement;
      const mouthImg = container.querySelector('[data-vn-layer="mouth"]') as HTMLImageElement;
      expect(bodyImg.getAttribute('src')).toBe('blob:baked-body');
      expect(eyeImg.getAttribute('src')).toBe('blob:baked-eye');
      expect(mouthImg.getAttribute('src')).toBe('blob:baked-mouth');

      expect(onLightingSourceReady).toHaveBeenCalledTimes(1);
      expect(onLightingSourceReady.mock.calls[0][0]).toBe(rawImagesByUrl.get('blob:raw-body'));
      expect(onLightingSourceReady.mock.calls[0][0].src).toBe('blob:raw-body');

      unmount();
      const revoked = revokeSpy.mock.calls.map((c) => c[0]);
      expect(revoked).toContain('blob:baked-body');
      expect(revoked).toContain('blob:baked-eye');
      expect(revoked).toContain('blob:baked-mouth');
    } finally {
      const actualBaker = await vi.importActual<typeof import('../lib/sceneLightingBaker')>(
        '../lib/sceneLightingBaker',
      );
      loadRawSpy.mockImplementation(actualBaker.loadRawImageElement);
      bakeSpy.mockImplementation(actualBaker.bakeLightingBitmap);
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectUrl,
      });
    }
  });

  it('12. CompanionStage skips rendering hidden preset backdrop layers when activeCustomScene is active', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const VIDEO_SCENE: CustomSceneEntry = {
      scene_id: 'scene_rain_ny',
      title: 'Mưa đêm New York',
      kind: 'video',
      mime_type: 'video/mp4',
      file_name: 'media.mp4',
      thumb_file_name: 'thumb.webp',
      has_thumbnail: true,
      luminance: 0.16,
      width: 1920,
      height: 1080,
      duration_s: 16,
      file_size_bytes: 4_800_000,
      created_at: '2026-12-30T00:00:00Z',
    };

    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:http://localhost/rain-ny.mp4"
      />,
    );

    expect(
      container.querySelectorAll(
        '[data-scene-layer="default"], [data-scene-layer="cozy_study"], [data-scene-layer="sunset_warm"]',
      ),
    ).toHaveLength(0);
    expect(container.querySelector('[data-scene-layer="custom"]')).not.toBeNull();

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="default"
        activeCustomScene={null}
      />,
    );

    expect(
      container.querySelectorAll(
        '[data-scene-layer="default"], [data-scene-layer="cozy_study"], [data-scene-layer="sunset_warm"]',
      ),
    ).toHaveLength(3);
    expect(container.querySelector('[data-scene-layer="custom"]')).toBeNull();
  });

  it('13. CharacterOverlay applies overlay-root--hidden and data-overlay-visible="false" when isVisible=false', () => {
    const baseProps = {
      characterName: 'Nakano Miku',
      spriteUrl: 'blob:http://localhost/miku-overlay',
      emotionLabel: 'Dịu dàng',
      subtitleVi: 'Xin chào!',
      alwaysOnTop: true,
      onFocusMainWindow: vi.fn(),
      onToggleAlwaysOnTop: vi.fn(),
      onHideOverlay: vi.fn(),
    };

    const { container, rerender } = render(<CharacterOverlay {...baseProps} isVisible={false} />);
    const rootHidden = container.querySelector('.overlay-root') as HTMLElement;
    expect(rootHidden).toHaveClass('overlay-root--hidden');
    expect(rootHidden).toHaveAttribute('data-overlay-visible', 'false');

    rerender(<CharacterOverlay {...baseProps} isVisible={true} />);
    const rootVisible = container.querySelector('.overlay-root') as HTMLElement;
    expect(rootVisible).not.toHaveClass('overlay-root--hidden');
    expect(rootVisible).toHaveAttribute('data-overlay-visible', 'true');

    const { container: defaultContainer } = render(<CharacterOverlay {...baseProps} />);
    const rootDefault = defaultContainer.querySelector('.overlay-root') as HTMLElement;
    expect(rootDefault).not.toHaveClass('overlay-root--hidden');
    expect(rootDefault).toHaveAttribute('data-overlay-visible', 'true');
  });

  it('14. pose switch and lighting change never double-bake a baked DOM <img> or emit baked source to onLightingSourceReady', async () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const blobToUrl = new WeakMap<Blob, string>();
    const urlByRelPath: Record<string, string> = {
      'outfits/school/poses/front/body.png': 'blob:raw-a-body',
      'outfits/school/poses/front/eyes/open.png': 'blob:raw-a-eye',
      'outfits/school/poses/front/mouths/closed.png': 'blob:raw-a-mouth',
      'outfits/school/poses/side/body.png': 'blob:raw-b-body',
      'outfits/school/poses/side/eyes/open.png': 'blob:raw-b-eye',
      'outfits/school/poses/side/mouths/closed.png': 'blob:raw-b-mouth',
    };
    let extraUrlIdx = 0;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((blob: Blob) => {
        const mapped = blobToUrl.get(blob);
        if (mapped) {
          return mapped;
        }
        extraUrlIdx += 1;
        return `blob:raw-extra-${extraUrlIdx}`;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const rawImagesByUrl = new Map<string, HTMLImageElement>();
    const makeFakeOffDomImg = (url: string): HTMLImageElement =>
      ({
        src: url,
        isConnected: false,
        complete: true,
        naturalWidth: 960,
        naturalHeight: 1440,
        dataset: {},
        getAttribute: (attr: string) => (attr === 'src' ? url : null),
      }) as unknown as HTMLImageElement;

    for (const rawUrl of Object.values(urlByRelPath)) {
      rawImagesByUrl.set(rawUrl, makeFakeOffDomImg(rawUrl));
    }

    const nightProfile = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);
    const sunsetProfile = computeAdaptiveLightingProfile('sunset_warm', DEFAULT_OUTFIT_METRICS);

    let resolvePoseANightBody!: (url: string | null) => void;
    const poseANightBodyPromise = new Promise<string | null>((resolve) => {
      resolvePoseANightBody = resolve;
    });
    let deferredPoseANightBodyUsed = false;

    const loadRawSpy = vi
      .mocked(sceneLightingBaker.loadRawImageElement)
      .mockImplementation(async (url: string) => rawImagesByUrl.get(url) ?? null);

    const bakeSpy = vi
      .mocked(sceneLightingBaker.bakeLightingBitmap)
      .mockImplementation(async (img, opts) => {
        if (
          !deferredPoseANightBodyUsed &&
          img.src === 'blob:raw-a-body' &&
          opts.includeRimAndShadow &&
          opts.profile === nightProfile
        ) {
          deferredPoseANightBodyUsed = true;
          return poseANightBodyPromise;
        }
        const isSunset = opts.profile === sunsetProfile;
        if (img.src === 'blob:raw-a-body') {
          return isSunset ? 'blob:baked-a-sunset' : 'blob:baked-a-night';
        }
        if (img.src === 'blob:raw-a-eye') {
          return isSunset ? 'blob:baked-a-eye-sunset' : 'blob:baked-a-eye-night';
        }
        if (img.src === 'blob:raw-a-mouth') {
          return isSunset ? 'blob:baked-a-mouth-sunset' : 'blob:baked-a-mouth-night';
        }
        if (img.src === 'blob:raw-b-body') {
          return isSunset ? 'blob:baked-b-sunset' : 'blob:baked-b-night';
        }
        if (img.src === 'blob:raw-b-eye') {
          return isSunset ? 'blob:baked-b-eye-sunset' : 'blob:baked-b-eye-night';
        }
        if (img.src === 'blob:raw-b-mouth') {
          return isSunset ? 'blob:baked-b-mouth-sunset' : 'blob:baked-b-mouth-night';
        }
        return null;
      });

    const poseA: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'neutral',
      intensity: 0.4,
      motion: 'none',
      blink: false,
      idle_decay_seconds: 25,
      canvas: { width: 960, height: 1440 },
      eye_rect: { x: 240, y: 288, w: 480, h: 144 },
      mouth_rect: { x: 384, y: 576, w: 192, h: 144 },
      body_path: 'outfits/school/poses/front/body.png',
      eye_paths: ['outfits/school/poses/front/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/front/mouths/closed.png'],
    };

    const poseB: VnRenderState = {
      ...poseA,
      pose_id: 'side',
      body_path: 'outfits/school/poses/side/body.png',
      eye_paths: ['outfits/school/poses/side/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/side/mouths/closed.png'],
    };

    const loadVnAssetBlob = vi.fn(async (_characterId: string, relPath: string) => {
      const blob = new Blob(['png'], { type: 'image/png' });
      const mappedUrl = urlByRelPath[relPath];
      if (mappedUrl) {
        blobToUrl.set(blob, mappedUrl);
      }
      return blob;
    });
    const onLightingSourceReady = vi.fn();

    const flushMicrotasks = async (steps = 6) => {
      for (let i = 0; i < steps; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      const { container, rerender, unmount } = render(
        <VnLayeredSprite
          vnState={poseA}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={nightProfile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          onLightingSourceReady={onLightingSourceReady}
        />,
      );

      await flushMicrotasks();

      const poseABodyImg = container.querySelector(
        '.vn-layered-shell--current [data-vn-layer="body"]',
      ) as HTMLImageElement;
      expect(poseABodyImg).not.toBeNull();
      expect(poseABodyImg.getAttribute('src')).toBe('blob:raw-a-body');
      expect(poseABodyImg.dataset.isBaked).toBe('false');

      Object.defineProperty(poseABodyImg, 'complete', { configurable: true, value: true });
      Object.defineProperty(poseABodyImg, 'naturalWidth', { configurable: true, value: 960 });
      Object.defineProperty(poseABodyImg, 'naturalHeight', { configurable: true, value: 1440 });
      fireEvent.load(poseABodyImg);

      resolvePoseANightBody('blob:baked-a-night');
      await flushMicrotasks();

      expect(poseABodyImg.getAttribute('src')).toBe('blob:baked-a-night');
      expect(poseABodyImg.dataset.isBaked).toBe('true');

      rerender(
        <VnLayeredSprite
          vnState={poseB}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={nightProfile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          onLightingSourceReady={onLightingSourceReady}
        />,
      );

      await flushMicrotasks();

      const poseBBodyImg = container.querySelector(
        '.vn-layered-shell--current [data-vn-layer="body"]',
      ) as HTMLImageElement;
      expect(poseBBodyImg).not.toBeNull();
      Object.defineProperty(poseBBodyImg, 'complete', { configurable: true, value: true });
      Object.defineProperty(poseBBodyImg, 'naturalWidth', { configurable: true, value: 960 });
      Object.defineProperty(poseBBodyImg, 'naturalHeight', { configurable: true, value: 1440 });
      fireEvent.load(poseBBodyImg);
      await flushMicrotasks();

      rerender(
        <VnLayeredSprite
          vnState={poseA}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={sunsetProfile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          onLightingSourceReady={onLightingSourceReady}
        />,
      );

      await flushMicrotasks();

      const poseASunsetBodyImg = container.querySelector(
        '.vn-layered-shell--current [data-vn-layer="body"]',
      ) as HTMLImageElement;
      expect(poseASunsetBodyImg.getAttribute('src')).toBe('blob:baked-a-sunset');
      expect(poseASunsetBodyImg.dataset.isBaked).toBe('true');

      const poseABodyBakeCalls = bakeSpy.mock.calls.filter(
        ([img, opts]) => opts.includeRimAndShadow && img.src.includes('-a-'),
      );
      expect(poseABodyBakeCalls.length).toBeGreaterThanOrEqual(2);
      for (const [img] of poseABodyBakeCalls) {
        expect(img).toBe(rawImagesByUrl.get('blob:raw-a-body'));
        expect(img.src).toBe('blob:raw-a-body');
        expect(img.dataset?.isBaked).not.toBe('true');
        expect(img).not.toBe(poseABodyImg);
        expect(img).not.toBe(poseASunsetBodyImg);
      }

      for (const [img] of bakeSpy.mock.calls) {
        expect(img.src).toMatch(/^blob:raw-/);
        expect(img.src).not.toContain('blob:baked-');
        expect(img.dataset?.isBaked).not.toBe('true');
        expect(img.isConnected).toBe(false);
      }

      expect(onLightingSourceReady).toHaveBeenCalled();
      for (const [img] of onLightingSourceReady.mock.calls) {
        expect(img.dataset?.isBaked).not.toBe('true');
        expect(img.src).toMatch(/^blob:raw-/);
        expect(img.src).not.toMatch(/^blob:baked-/);
        expect(img.isConnected).toBe(false);
      }

      expect(() => unmount()).not.toThrow();
    } finally {
      const actualBaker = await vi.importActual<typeof import('../lib/sceneLightingBaker')>(
        '../lib/sceneLightingBaker',
      );
      loadRawSpy.mockImplementation(actualBaker.loadRawImageElement);
      bakeSpy.mockImplementation(actualBaker.bakeLightingBitmap);
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectUrl,
      });
    }
  });

  it('15. toggling adaptiveLightingEnabled false -> true analyzes outfit luminance from off-DOM image (isConnected === false)', async () => {
    const getImageData = vi.fn(() => ({
      data: makeRgbaBuffer(
        Array.from({ length: 16 }, (): [number, number, number, number] => [24, 28, 36, 255]),
      ),
    }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData,
    } as unknown as CanvasRenderingContext2D);

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const blobToUrl = new WeakMap<Blob, string>();
    const urlByRelPath: Record<string, string> = {
      'outfits/school/poses/front/body.png': 'blob:raw-f2-body',
      'outfits/school/poses/front/eyes/open.png': 'blob:raw-f2-eye',
      'outfits/school/poses/front/mouths/closed.png': 'blob:raw-f2-mouth',
    };
    let extraUrlIdx = 0;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((blob: Blob) => {
        const mapped = blobToUrl.get(blob);
        if (mapped) {
          return mapped;
        }
        extraUrlIdx += 1;
        return `blob:raw-f2-extra-${extraUrlIdx}`;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const rawImagesByUrl = new Map<string, HTMLImageElement>();
    const makeOffDomImg = (url: string): HTMLImageElement =>
      ({
        src: url,
        isConnected: false,
        complete: true,
        naturalWidth: 960,
        naturalHeight: 1440,
        dataset: {},
        getAttribute: (attr: string) => (attr === 'src' ? url : null),
      }) as unknown as HTMLImageElement;

    for (const rawUrl of Object.values(urlByRelPath)) {
      rawImagesByUrl.set(rawUrl, makeOffDomImg(rawUrl));
    }

    const loadRawSpy = vi
      .mocked(sceneLightingBaker.loadRawImageElement)
      .mockImplementation(async (url: string) => rawImagesByUrl.get(url) ?? null);
    const bakeSpy = vi
      .mocked(sceneLightingBaker.bakeLightingBitmap)
      .mockImplementation(async (_img, opts) =>
        opts.lightingActive ? 'blob:baked-f2-auto' : 'blob:baked-f2-off',
      );

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'neutral',
      intensity: 0.4,
      motion: 'none',
      blink: false,
      idle_decay_seconds: 25,
      canvas: { width: 960, height: 1440 },
      eye_rect: { x: 240, y: 288, w: 480, h: 144 },
      mouth_rect: { x: 384, y: 576, w: 192, h: 144 },
      body_path: 'outfits/school/poses/front/body.png',
      eye_paths: ['outfits/school/poses/front/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/front/mouths/closed.png'],
    };

    const loadVnAssetBlob = vi.fn(async (_characterId: string, relPath: string) => {
      const blob = new Blob(['png'], { type: 'image/png' });
      const mappedUrl = urlByRelPath[relPath];
      if (mappedUrl) {
        blobToUrl.set(blob, mappedUrl);
      }
      return blob;
    });

    const flushMicrotasks = async (steps = 6) => {
      for (let i = 0; i < steps; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      const { container, rerender } = render(
        <CompanionStage
          characterId="miku_nakano"
          characterName="Nakano Miku"
          spriteUrl={null}
          vnState={vnState}
          preferVnLayered={true}
          emotionLabel="Dịu dàng"
          scene="default"
          adaptiveLightingEnabled={false}
          loadVnAssetBlob={loadVnAssetBlob}
        />,
      );

      await flushMicrotasks();

      expect(getImageData).not.toHaveBeenCalled();
      const slot = container.querySelector('.character-stage-slot') as HTMLElement;
      expect(slot.dataset.adaptiveLighting).toBe('off');
      expect(slot.dataset.lightingStrength).toBe('0.00');

      rerender(
        <CompanionStage
          characterId="miku_nakano"
          characterName="Nakano Miku"
          spriteUrl={null}
          vnState={vnState}
          preferVnLayered={true}
          emotionLabel="Dịu dàng"
          scene="default"
          adaptiveLightingEnabled={true}
          loadVnAssetBlob={loadVnAssetBlob}
        />,
      );

      await flushMicrotasks();

      expect(getImageData).toHaveBeenCalledTimes(1);
      expect(slot.dataset.adaptiveLighting).toBe('auto');
      expect(slot.dataset.outfitTone).toBe('dark');
      expect(slot.dataset.lightingStrength).toBe('0.24');
    } finally {
      const actualBaker = await vi.importActual<typeof import('../lib/sceneLightingBaker')>(
        '../lib/sceneLightingBaker',
      );
      loadRawSpy.mockImplementation(actualBaker.loadRawImageElement);
      bakeSpy.mockImplementation(actualBaker.bakeLightingBitmap);
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectUrl,
      });
    }
  });

  it('16. CompanionStage does not leak sunset_warm tint onto custom/video scenes and restores it on preset', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const VIDEO_SCENE: CustomSceneEntry = {
      scene_id: 'scene_rain_highrise',
      title: 'Đêm mưa cao tầng',
      kind: 'video',
      mime_type: 'video/mp4',
      file_name: 'media.mp4',
      thumb_file_name: 'thumb.webp',
      has_thumbnail: true,
      luminance: 0.13,
      width: 1920,
      height: 1080,
      duration_s: 18,
      file_size_bytes: 2_447_485,
      created_at: '2026-12-30T00:00:00Z',
    };

    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="sunset_warm"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:http://localhost/rain-highrise.mp4"
        adaptiveLightingEnabled={true}
      />,
    );

    const customFlood = container.querySelector('.bh-lighting-svg-defs feFlood');
    expect(customFlood).not.toBeNull();
    expect(customFlood?.getAttribute('flood-color')).toBe('#cbe0ff');
    expect(customFlood?.getAttribute('flood-color')).not.toBe('#f2c4b4');

    const customHalo = container.querySelector('.bh-stage-character-halo') as HTMLElement;
    expect(customHalo).not.toBeNull();
    expect(customHalo.style.background).not.toContain('233, 183, 168');

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:http://localhost/miku-test"
        emotionLabel="Dịu dàng"
        scene="sunset_warm"
        activeCustomScene={null}
        adaptiveLightingEnabled={true}
      />,
    );

    const presetFlood = container.querySelector('.bh-lighting-svg-defs feFlood');
    expect(presetFlood).not.toBeNull();
    expect(presetFlood?.getAttribute('flood-color')).toBe('#f2c4b4');

    const presetHalo = container.querySelector('.bh-stage-character-halo') as HTMLElement;
    expect(presetHalo.style.background).toContain('233, 183, 168');
  });

  it('17. bakeLightingBitmap applies destination-in bottom fade gradient for stage/preview and returns null when createLinearGradient is missing', async () => {
    const { bakeLightingBitmap } = sceneLightingBaker;
    const nightProfile = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);

    const sourceImg = {
      complete: true,
      naturalWidth: 960,
      naturalHeight: 1440,
    } as HTMLImageElement;

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    let blobIdx = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        blobIdx += 1;
        return `blob:baked-mask-${blobIdx}`;
      }),
    });
    HTMLCanvasElement.prototype.toBlob = function mockToBlob(cb) {
      cb(new Blob(['png'], { type: 'image/png' }));
    };

    const recordedStops: Array<Array<[number, string]>> = [];
    const compositeOps: string[] = [];
    let supportLinearGradient = true;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      const ctx: Record<string, unknown> = {
        fillStyle: '',
        shadowColor: '',
        shadowBlur: 0,
        shadowOffsetX: 0,
        shadowOffsetY: 0,
        filter: '',
        drawImage: vi.fn(),
        fillRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([200, 200, 200, 255]) })),
        putImageData: vi.fn(),
      };
      let currentOp = 'source-over';
      Object.defineProperty(ctx, 'globalCompositeOperation', {
        configurable: true,
        get: () => currentOp,
        set: (val: string) => {
          currentOp = val;
          compositeOps.push(val);
        },
      });
      if (supportLinearGradient) {
        ctx.createLinearGradient = vi.fn(() => {
          const stops: Array<[number, string]> = [];
          recordedStops.push(stops);
          return {
            addColorStop: (offset: number, color: string) => {
              stops.push([offset, color]);
            },
          };
        });
      }
      return ctx as unknown as CanvasRenderingContext2D;
    });

    try {
      const stageResult = await bakeLightingBitmap(sourceImg, {
        profile: nightProfile,
        lightingActive: true,
        includeRimAndShadow: true,
        bottomMask: 'stage',
      });
      expect(stageResult).toBe('blob:baked-mask-1');
      expect(compositeOps).toContain('destination-in');
      expect(recordedStops[0]).toEqual([
        [0, 'rgba(0, 0, 0, 1)'],
        [0.84, 'rgba(0, 0, 0, 1)'],
        [0.94, 'rgba(0, 0, 0, 0.52)'],
        [1, 'rgba(0, 0, 0, 0)'],
      ]);

      const previewResult = await bakeLightingBitmap(sourceImg, {
        profile: nightProfile,
        lightingActive: true,
        includeRimAndShadow: true,
        bottomMask: 'preview',
      });
      expect(previewResult).toBe('blob:baked-mask-2');
      expect(recordedStops[1]).toEqual([
        [0, 'rgba(0, 0, 0, 1)'],
        [0.74, 'rgba(0, 0, 0, 1)'],
        [0.9, 'rgba(0, 0, 0, 0.48)'],
        [1, 'rgba(0, 0, 0, 0)'],
      ]);

      // Missing createLinearGradient => return null safely for both lighting-on and off-drop-shadow branches
      supportLinearGradient = false;
      await expect(
        bakeLightingBitmap(sourceImg, {
          profile: nightProfile,
          lightingActive: true,
          includeRimAndShadow: true,
          bottomMask: 'stage',
        }),
      ).resolves.toBeNull();
      await expect(
        bakeLightingBitmap(sourceImg, {
          profile: null,
          lightingActive: false,
          includeRimAndShadow: true,
          bakeOffDropShadow: true,
          bottomMask: 'stage',
        }),
      ).resolves.toBeNull();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      HTMLCanvasElement.prototype.toBlob = originalToBlob;
    }
  });

  it('18. VnLayeredSprite sets data-bottom-mask-baked and CSS removes blur/dynamic mask safely', async () => {
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const blobToUrl = new WeakMap<Blob, string>();
    const urlByRelPath: Record<string, string> = {
      'outfits/school/poses/front/body.png': 'blob:raw-mask-body',
      'outfits/school/poses/front/eyes/open.png': 'blob:raw-mask-eye',
      'outfits/school/poses/front/mouths/closed.png': 'blob:raw-mask-mouth',
    };
    let extraIdx = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((blob: Blob) => {
        const mapped = blobToUrl.get(blob);
        if (mapped) {
          return mapped;
        }
        extraIdx += 1;
        return `blob:raw-mask-extra-${extraIdx}`;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const rawImagesByUrl = new Map<string, HTMLImageElement>();
    for (const rawUrl of Object.values(urlByRelPath)) {
      rawImagesByUrl.set(
        rawUrl,
        ({
          src: rawUrl,
          isConnected: false,
          complete: true,
          naturalWidth: 960,
          naturalHeight: 1440,
          dataset: {},
          getAttribute: (attr: string) => (attr === 'src' ? rawUrl : null),
        }) as unknown as HTMLImageElement,
      );
    }

    const loadRawSpy = vi
      .mocked(sceneLightingBaker.loadRawImageElement)
      .mockImplementation(async (url: string) => rawImagesByUrl.get(url) ?? null);
    const bakeSpy = vi
      .mocked(sceneLightingBaker.bakeLightingBitmap)
      .mockImplementation(async (img, opts) => {
        if (opts.includeRimAndShadow) {
          return `blob:baked-body-${opts.bottomMask ?? 'none'}`;
        }
        if (img.src === 'blob:raw-mask-eye') {
          return 'blob:baked-eye';
        }
        if (img.src === 'blob:raw-mask-mouth') {
          return 'blob:baked-mouth';
        }
        return null;
      });

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'neutral',
      intensity: 0.4,
      motion: 'none',
      blink: false,
      idle_decay_seconds: 25,
      canvas: { width: 960, height: 1440 },
      eye_rect: { x: 240, y: 288, w: 480, h: 144 },
      mouth_rect: { x: 384, y: 576, w: 192, h: 144 },
      body_path: 'outfits/school/poses/front/body.png',
      eye_paths: ['outfits/school/poses/front/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/front/mouths/closed.png'],
    };

    const loadVnAssetBlob = vi.fn(async (_characterId: string, relPath: string) => {
      const blob = new Blob(['png'], { type: 'image/png' });
      const mapped = urlByRelPath[relPath];
      if (mapped) {
        blobToUrl.set(blob, mapped);
      }
      return blob;
    });
    const profile = computeAdaptiveLightingProfile('default', DEFAULT_OUTFIT_METRICS);

    const flushMicrotasks = async (steps = 6) => {
      for (let i = 0; i < steps; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      const { rerender, unmount } = render(
        <VnLayeredSprite
          vnState={vnState}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={profile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          bakedBottomMask="stage"
        />,
      );

      await flushMicrotasks();
      const stage = screen.getByTestId('vn-layered-stage');
      expect(stage).toHaveAttribute('data-lighting-baked', 'true');
      expect(stage).toHaveAttribute('data-bottom-mask-baked', 'true');

      rerender(
        <VnLayeredSprite
          vnState={vnState}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
          lightingProfile={profile}
          adaptiveLightingActive={true}
          enableBakedLighting={true}
          bakedBottomMask="none"
        />,
      );

      await flushMicrotasks();
      expect(stage).toHaveAttribute('data-lighting-baked', 'true');
      expect(stage).toHaveAttribute('data-bottom-mask-baked', 'false');

      unmount();

      const stylesDir = path.resolve(__dirname, '../styles');
      const globalCss = fs.readFileSync(path.join(stylesDir, 'global.css'), 'utf-8');
      const stageShellCss = fs.readFileSync(path.join(stylesDir, 'blue-hour-stage-shell.css'), 'utf-8');
      const pagesCss = fs.readFileSync(path.join(stylesDir, 'blue-hour-pages.css'), 'utf-8');
      const blueHourCss = fs.readFileSync(path.join(stylesDir, 'blue-hour.css'), 'utf-8');

      for (const cls of ['.effect-blush-glow', '.effect-warm-glow', '.effect-gentle-aura']) {
        const match = globalCss.match(new RegExp(`\\${cls}\\s*\\{[^}]*\\}`));
        expect(match).not.toBeNull();
        expect(match?.[0]).not.toContain('filter: blur(');
      }

      expect(stageShellCss).toMatch(
        /\[data-lighting-baked='true'\]\[data-bottom-mask-baked='true'\][\s\S]{0,200}mask-image:\s*none;/,
      );
      expect(pagesCss).toMatch(
        /\.bh-scene-preview-wide-vn:has\([\s\S]{0,120}\[data-lighting-baked='true'\]\[data-bottom-mask-baked='true'\][\s\S]{0,120}mask-image:\s*none;/,
      );
      expect(blueHourCss).toMatch(/\.vn-layered-stage[\s\S]{0,220}mask-image:[\s\S]{0,120}#000 84%/);
    } finally {
      const actualBaker = await vi.importActual<typeof import('../lib/sceneLightingBaker')>(
        '../lib/sceneLightingBaker',
      );
      loadRawSpy.mockImplementation(actualBaker.loadRawImageElement);
      bakeSpy.mockImplementation(actualBaker.bakeLightingBitmap);
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectUrl,
      });
    }
  });
});
