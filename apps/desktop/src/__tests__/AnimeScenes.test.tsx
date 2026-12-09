import { cleanup, render } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharacterOverlay } from '../components/CharacterOverlay';
import { CompanionStage } from '../components/CompanionStage';

describe('Anime Visual Novel Stage Scenes & Minimal Overlay Invariant', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders all 3 crossfading Anime VN scene layers + vignette and activates the selected scene', () => {
    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Bình tĩnh"
        scene="default"
      />,
    );

    const layers = container.querySelectorAll('.stage-scene-layer');
    expect(layers).toHaveLength(3);
    expect(container.querySelector('.stage-vignette')).not.toBeNull();
    expect(container.querySelector('[data-scene-layer="default"]')).toHaveClass('is-active');
    expect(container.querySelector('[data-scene-layer="cozy_study"]')).not.toHaveClass('is-active');
    expect(container.querySelector('[data-scene-layer="sunset_warm"]')).not.toHaveClass('is-active');

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Bình tĩnh"
        scene="cozy_study"
      />,
    );
    expect(container.querySelector('[data-scene-layer="cozy_study"]')).toHaveClass('is-active');
    expect(container.querySelector('[data-scene-layer="default"]')).not.toHaveClass('is-active');

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Bình tĩnh"
        scene="sunset_warm"
      />,
    );
    expect(container.querySelector('[data-scene-layer="sunset_warm"]')).toHaveClass('is-active');
  });

  it('keeps CharacterOverlay 100% transparent with zero scene layers or vignette', () => {
    const { container } = render(
      <CharacterOverlay
        characterId="miku_nakano"
        characterName="Nakano Miku"
        spriteUrl="blob:miku-overlay"
        subtitleVi="Chào buổi tối!"
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onHideOverlay={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('.stage-scene-layer')).toHaveLength(0);
    expect(container.querySelector('.stage-vignette')).toBeNull();
    expect(container.querySelector('img')).not.toBeNull();
  });
});
