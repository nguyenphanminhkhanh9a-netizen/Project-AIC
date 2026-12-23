import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CharacterOverlay } from '../components/CharacterOverlay';
import { CompanionStage } from '../components/CompanionStage';
import {
  analyzeImageElementLuminance,
  analyzeOutfitLuminanceFromImageData,
  clearOutfitLuminanceCache,
  computeAdaptiveLightingProfile,
  DEFAULT_OUTFIT_METRICS,
} from '../lib/sceneLighting';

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
});
