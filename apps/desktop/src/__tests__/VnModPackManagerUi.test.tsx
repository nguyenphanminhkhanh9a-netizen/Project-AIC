import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { SidecarApiError } from '../lib/apiClient';
import type { CharacterSummary } from '../lib/types';

function makeStaticCharacter(overrides: Partial<CharacterSummary> = {}): CharacterSummary {
  return {
    character_id: 'miku_nakano',
    display_name: 'Nakano Miku',
    schema_version: '1.0',
    default_locale: 'ja-JP',
    default_outfit: 'default',
    description: 'Nhân vật đồng hành',
    default_asset_id: 'miku_core_idle_neutral',
    asset_count: 1,
    outfits: ['default'],
    assets: [
      {
        asset_id: 'miku_core_idle_neutral',
        path: 'assets/core/idle_neutral.webp',
        format: 'webp',
        state: 'idle',
        emotion: 'neutral',
        intensity: 0.5,
        outfit: 'default',
        pose: 'front',
        action: 'idle',
        asset_type: 'sprite',
        is_core: true,
        status: 'ready',
        tags: [],
        priority: 100,
      },
    ],
    fallbacks: {
      default_asset_id: 'miku_core_idle_neutral',
      emotion_fallbacks: {},
      state_fallbacks: {},
    },
    render_mode: 'static',
    vn_pack_configured: false,
    ...overrides,
  };
}

function makeVnCharacter(overrides: Partial<CharacterSummary> = {}): CharacterSummary {
  return makeStaticCharacter({
    render_mode: 'vn_layered',
    vn_pack_configured: true,
    vn_pack_folder_name: 'miku-vn-pack',
    active_vn_outfit: 'school',
    vn_schedule_enabled: false,
    vn_outfits: [
      { outfit_id: 'school', label: 'Đồng phục' },
      { outfit_id: 'bluedress_day', label: 'Váy xanh ban ngày' },
    ],
    vn_rig_summary: {
      schema_version: '1.0',
      default_outfit: 'school',
      idle_decay_seconds: 25,
      outfit_count: 2,
      pose_count: 6,
    },
    ...overrides,
  });
}

describe('VnModPackManagerUi (PR #2 / ADR-016)', () => {
  it('renders static mode badge, configures VN mod pack path with success toast, and keeps FIFO wardrobe', async () => {
    const onConfigureVnPackPath = vi.fn(async () => makeVnCharacter());

    render(
      <CharactersPanel
        character={makeStaticCharacter()}
        characters={[makeStaticCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onConfigureVnPackPath={onConfigureVnPackPath}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Ảnh tĩnh mặc định')).toBeInTheDocument();
    expect(screen.getByText('Tủ ảnh biểu cảm')).toBeInTheDocument();

    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Characters\\miku-vn-pack' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng gói VN' }));
    });

    expect(onConfigureVnPackPath).toHaveBeenCalledWith('D:\\Characters\\miku-vn-pack');
    expect(screen.getByText(/Đã bật gói Visual Novel/i)).toBeInTheDocument();
  });

  it('renders VN mode controls (outfits, schedule, 9 mood buttons), collapses FIFO wardrobe by default, and handles clear/error', async () => {
    const onConfigureVnPackPath = vi
      .fn()
      .mockRejectedValueOnce(
        new SidecarApiError('Thư mục thiếu vn_rig.json', 400, 'invalid_vn_pack'),
      )
      .mockResolvedValueOnce(makeStaticCharacter());
    const onSelectVnOutfit = vi.fn(async () =>
      makeVnCharacter({ active_vn_outfit: 'bluedress_day' }),
    );

    render(
      <CharactersPanel
        character={makeVnCharacter()}
        characters={[makeVnCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectEmotion={vi.fn()}
        onConfigureVnPackPath={onConfigureVnPackPath}
        onSelectVnOutfit={onSelectVnOutfit}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('VN 3 lớp · Đang bật')).toBeInTheDocument();
    expect(screen.getByText('miku-vn-pack')).toBeInTheDocument();
    expect(screen.getByText('2 trang phục')).toBeInTheDocument();
    expect(screen.getByText('6 tư thế')).toBeInTheDocument();

    // 9 mood buttons are rendered in VN mode
    for (const label of [
      'Bình tĩnh',
      'Vui vẻ',
      'Ngại ngùng',
      'Giận dỗi',
      'An ủi',
      'Buồn bã',
      'Ngạc nhiên',
      'Suy nghĩ',
      'Tức giận',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    // FIFO wardrobe is collapsed by default until expanded
    expect(screen.queryByRole('heading', { name: 'Tủ ảnh biểu cảm' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tủ ảnh tĩnh dự phòng' }));
    expect(screen.getByRole('heading', { name: 'Tủ ảnh biểu cảm' })).toBeInTheDocument();

    // Outfit selection
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Váy xanh ban ngày' }));
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith('bluedress_day', false);

    // Schedule toggle
    const scheduleCheckbox = screen.getByRole('checkbox', {
      name: /Tự đổi trang phục theo khung giờ/i,
    });
    await act(async () => {
      fireEvent.click(scheduleCheckbox);
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith(null, true);

    // Error toast on invalid VN pack path (first mock call rejects 400)
    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Invalid\\Path' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng gói VN' }));
    });
    expect(screen.getByText(/Thư mục thiếu vn_rig\.json/i)).toBeInTheDocument();

    // Clear VN pack (second mock call resolves static)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Gỡ gói VN' }));
    });
    expect(onConfigureVnPackPath).toHaveBeenLastCalledWith(null);
  });
});
