import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CharacterOverlay } from '../components/CharacterOverlay';
import { CharactersPanel } from '../components/CharactersPanel';
import { CompanionStage } from '../components/CompanionStage';
import { FloatingRightHud } from '../components/FloatingRightHud';
import { MOOD_PRESETS } from '../hooks/useSidecarSession';
import type { CharacterSummary, CustomAssetImportResponse } from '../lib/types';

const SAMPLE_CHARACTER_WITH_CUSTOM: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nakano Miku',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 2,
  outfits: ['school_uniform'],
  assets: [
    {
      asset_id: 'miku_core_idle_neutral',
      path: 'assets/core/idle_neutral.webp',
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
      asset_id: 'custom_shy',
      path: 'custom_assets/custom_shy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'shy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'speaking',
      asset_type: 'sprite_full',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'shy'],
      priority: 200,
    },
  ],
  fallbacks: {
    default_asset_id: 'miku_core_idle_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
};

describe('M3 Task 3.2: Custom Anime Asset Import & Scene Switching', () => {
  it('uploads anime file with IS-Net flag, reports engine, and shows delete button only for custom assets', async () => {
    const mockImportResponse: CustomAssetImportResponse = {
      asset: SAMPLE_CHARACTER_WITH_CUSTOM.assets[1],
      bg_removal_engine: 'isnet_directml',
      width: 1024,
      height: 1536,
    };
    const onImportCustomAsset = vi.fn().mockResolvedValue(mockImportResponse);
    const onAutoDiscoverAsset = vi.fn().mockResolvedValue(mockImportResponse);
    const onDeleteCustomAsset = vi.fn().mockResolvedValue(undefined);

    render(
      <CharactersPanel
        character={SAMPLE_CHARACTER_WITH_CUSTOM}
        activeEmotion="shy"
        activeAssetId="custom_shy"
        activeScene="default"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectScene={vi.fn()}
        onImportCustomAsset={onImportCustomAsset}
        onAutoDiscoverAsset={onAutoDiscoverAsset}
        onDeleteCustomAsset={onDeleteCustomAsset}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    // Only 1 slot (`shy`) has custom_shy -> only 1 "Xóa ảnh custom" button should render
    const deleteButtons = screen.getAllByRole('button', { name: 'Xóa ảnh custom' });
    expect(deleteButtons).toHaveLength(1);
    expect(screen.getByText('Ảnh Anime Custom')).toBeInTheDocument();

    // Upload an anime image for `Bình tĩnh` (`neutral`)
    const fileInput = screen.getByLabelText('Chọn file ảnh anime cho Bình tĩnh');
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'miku.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(onImportCustomAsset).toHaveBeenCalledWith('neutral', file, true);
    });
    expect(await screen.findByRole('status')).toHaveTextContent('IS-Net DirectML (GPU)');

    // Click "Xóa ảnh custom" for shy
    fireEvent.click(deleteButtons[0]);
    await waitFor(() => {
      expect(onDeleteCustomAsset).toHaveBeenCalledWith('custom_shy');
    });
  });

  it('switches Main Window scene preset while keeping CharacterOverlay completely transparent', () => {
    const onSelectScene = vi.fn();

    const { rerender, container } = render(
      <>
        <CompanionStage
          characterName="Nakano Miku"
          spriteUrl="blob:miku"
          emotionLabel="Bình tĩnh"
          scene="default"
        />
        <FloatingRightHud
          activeEmotion="neutral"
          activePreset={MOOD_PRESETS.neutral}
          activeScene="default"
          onSelectEmotion={vi.fn()}
          onSelectScene={onSelectScene}
        />
        <CharacterOverlay
          characterName="Nakano Miku"
          spriteUrl="blob:miku"
          emotionLabel="Bình tĩnh"
          subtitleVi="Xin chào!"
          alwaysOnTop={true}
          onFocusMainWindow={vi.fn()}
          onToggleAlwaysOnTop={vi.fn()}
          onHideOverlay={vi.fn()}
        />
      </>,
    );

    expect(container.querySelector('.stage-backdrop')).toHaveAttribute('data-scene', 'default');

    fireEvent.click(screen.getByRole('button', { name: 'Góc Học Tập Đêm' }));
    expect(onSelectScene).toHaveBeenCalledWith('cozy_study');

    rerender(
      <>
        <CompanionStage
          characterName="Nakano Miku"
          spriteUrl="blob:miku"
          emotionLabel="Bình tĩnh"
          scene="cozy_study"
        />
        <FloatingRightHud
          activeEmotion="neutral"
          activePreset={MOOD_PRESETS.neutral}
          activeScene="cozy_study"
          onSelectEmotion={vi.fn()}
          onSelectScene={onSelectScene}
        />
        <CharacterOverlay
          characterName="Nakano Miku"
          spriteUrl="blob:miku"
          emotionLabel="Bình tĩnh"
          subtitleVi="Xin chào!"
          alwaysOnTop={true}
          onFocusMainWindow={vi.fn()}
          onToggleAlwaysOnTop={vi.fn()}
          onHideOverlay={vi.fn()}
        />
      </>,
    );

    const stage = container.querySelector('.stage-backdrop');
    expect(stage).toHaveAttribute('data-scene', 'cozy_study');
    expect(stage?.className).toContain('stage-scene--cozy_study');

    // Overlay remains strictly transparent with zero stage scene classes
    const overlayRoot = container.querySelector('.overlay-root');
    expect(overlayRoot).not.toBeNull();
    expect(overlayRoot?.querySelector('.stage-scene--cozy_study')).toBeNull();
  });
});
