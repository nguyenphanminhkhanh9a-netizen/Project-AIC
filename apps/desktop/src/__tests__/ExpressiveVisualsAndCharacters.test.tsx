import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnimatedCharacterSprite } from '../components/AnimatedCharacterSprite';
import { CharactersPanel } from '../components/CharactersPanel';
import { OverlayApp } from '../OverlayApp';
import { computeOverlaySubtitleFadeMs } from '../lib/characterTheme';
import type { CharacterSummary } from '../lib/types';

const mockUseSidecarSession = vi.fn();

vi.mock('../hooks/useSidecarSession', () => ({
  useSidecarSession: (...args: unknown[]) => mockUseSidecarSession(...args),
}));

vi.mock('../lib/tauriBridge', () => ({
  focusMainWindow: vi.fn().mockResolvedValue(undefined),
  getOverlayState: vi.fn().mockResolvedValue({
    visible: true,
    alwaysOnTop: true,
    clickThrough: false,
  }),
  hideOverlay: vi.fn().mockResolvedValue(undefined),
  listenOverlayStateChanged: vi.fn().mockResolvedValue(() => {}),
  setOverlayAlwaysOnTop: vi.fn().mockResolvedValue({
    visible: true,
    alwaysOnTop: true,
    clickThrough: false,
  }),
}));

const SAMPLE_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Trầm lắng, thích lịch sử Chiến Quốc.',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 2,
  outfits: ['school_uniform'],
  assets: [
    {
      asset_id: 'miku_core_idle_neutral',
      path: 'assets/core/neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'idle',
      asset_type: 'sprite_full',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
    {
      asset_id: 'miku_core_speaking_shy',
      path: 'assets/core/shy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'shy',
      intensity: 0.8,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'speaking',
      asset_type: 'sprite_full',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
  ],
  fallbacks: {
    default_asset_id: 'miku_core_idle_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
};

describe('M3 Task 3.1: Expressive Visuals, Overlay Auto-Fade & CharactersPanel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockUseSidecarSession.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('crossfades sprite layers and revokes previous blob URL only after transition completes', () => {
    const onReleased = vi.fn();
    const { rerender, container } = render(
      <AnimatedCharacterSprite
        spriteUrl="blob:sprite-1"
        alt="Nakano Miku"
        transitionMs={280}
        onPreviousUrlReleased={onReleased}
      />,
    );

    expect(container.querySelectorAll('img')).toHaveLength(1);

    rerender(
      <AnimatedCharacterSprite
        spriteUrl="blob:sprite-2"
        alt="Nakano Miku"
        transitionMs={280}
        onPreviousUrlReleased={onReleased}
      />,
    );

    // During transition, both outgoing and incoming layers exist and old URL is NOT released yet
    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(onReleased).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(280);
    });

    expect(onReleased).toHaveBeenCalledTimes(1);
    expect(onReleased).toHaveBeenCalledWith('blob:sprite-1');
    expect(container.querySelectorAll('img')).toHaveLength(1);
  });

  it('auto-fades Overlay Vietnamese subtitle after reading timeout and resets on new subtitle', () => {
    const firstSub = 'Hôm nay cậu có mệt không?';
    const secondSub = 'Mình pha trà matcha cho cậu nhé!';

    mockUseSidecarSession.mockReturnValue({
      character: SAMPLE_CHARACTER,
      activePreset: { labelVi: 'Ngại ngùng' },
      dialogueVi: firstSub,
      subtitleRevision: 1,
      spriteUrl: 'blob:miku-1',
      transitionMs: 260,
      releaseSpriteUrl: vi.fn(),
    });

    const { rerender, container } = render(<OverlayApp />);

    expect(screen.getByText(firstSub)).toBeInTheDocument();
    // Minimal overlay MUST NOT render Main Window emotion effects layer
    expect(container.querySelector('.emotion-effects-layer')).toBeNull();

    // Advance 3000ms (< 5000ms minimum), then send a new subtitle to reset timer
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText(firstSub)).toBeInTheDocument();

    mockUseSidecarSession.mockReturnValue({
      character: SAMPLE_CHARACTER,
      activePreset: { labelVi: 'Vui vẻ' },
      dialogueVi: secondSub,
      subtitleRevision: 2,
      spriteUrl: 'blob:miku-1',
      transitionMs: 260,
      releaseSpriteUrl: vi.fn(),
    });

    rerender(<OverlayApp />);
    expect(screen.getByText(secondSub)).toBeInTheDocument();

    // Advance past old timer remainder (2500ms) -> second subtitle still visible because timer reset!
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByText(secondSub)).toBeInTheDocument();

    // Advance full fade timeout for second subtitle
    act(() => {
      vi.advanceTimersByTime(computeOverlaySubtitleFadeMs(secondSub));
    });
    expect(screen.queryByText(secondSub)).toBeNull();
  });

  it('renders real Character Pack metadata & Expression Gallery and triggers preview on click', () => {
    const onPreviewAsset = vi.fn();
    const onOpenSettings = vi.fn();
    const onBackToStage = vi.fn();

    render(
      <CharactersPanel
        character={SAMPLE_CHARACTER}
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="configured"
        onPreviewAsset={onPreviewAsset}
        onOpenSettings={onOpenSettings}
        onBackToStage={onBackToStage}
      />,
    );

    expect(screen.getByText('Nhân vật & Tủ ảnh biểu cảm')).toBeInTheDocument();
    expect(screen.getByText('Nakano Miku')).toBeInTheDocument();
    expect(screen.getByText('Giọng nói: Sẵn sàng')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Ngại ngùng/i }));
    const shyPreviewBtn = screen.getByRole('button', {
      name: 'Xem thử Mặc định trên Sân khấu',
    });
    fireEvent.click(shyPreviewBtn);

    expect(onPreviewAsset).toHaveBeenCalledTimes(1);
    expect(onPreviewAsset).toHaveBeenCalledWith(SAMPLE_CHARACTER.assets[1]);
  });
});
