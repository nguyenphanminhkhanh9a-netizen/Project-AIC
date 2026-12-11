import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { MemoryPanel } from '../components/MemoryPanel';
import type { CharacterSummary, CustomAssetImportResponse } from '../lib/types';

const WARDROBE_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhẹ nhàng · Hay ngại ngùng',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 4,
  outfits: ['school_uniform'],
  assets: [
    {
      asset_id: 'custom_happy',
      path: 'custom_assets/custom_happy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'portrait',
      action: 'none',
      asset_type: 'sprite_2d',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'happy'],
      priority: 200,
    },
    {
      asset_id: 'custom_happy_v1',
      path: 'custom_assets/custom_happy_v1.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'portrait',
      action: 'none',
      asset_type: 'sprite_2d',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'variant', 'happy'],
      priority: 200,
    },
    {
      asset_id: 'custom_happy_v2',
      path: 'custom_assets/custom_happy_v2.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'school_uniform',
      pose: 'portrait',
      action: 'none',
      asset_type: 'sprite_2d',
      is_core: false,
      status: 'ready',
      tags: ['custom', 'variant', 'user_uploaded', 'happy'],
      priority: 200,
    },
    {
      asset_id: 'miku_core_idle_neutral',
      path: 'assets/core/idle_neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'none',
      asset_type: 'sprite_2d',
      is_core: true,
      status: 'ready',
      tags: ['core', 'neutral'],
      priority: 100,
    },
  ],
  fallbacks: {
    default_asset_id: 'miku_core_idle_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
};

describe('PR #43 Phase 2: Dynamic Wardrobe (Kiểu 1) & Memory Notebook', () => {
  it('supports per-slot actions (default/v1/v2), preview click, rotate-variants, and dynamic v3+ rendering', async () => {
    const user = userEvent.setup();
    const mockResp: CustomAssetImportResponse = {
      asset: WARDROBE_CHARACTER.assets[1],
      bg_removal_engine: 'isnet_cpu',
      width: 1024,
      height: 1536,
    };
    const onPreviewAsset = vi.fn();
    const onImportCustomAsset = vi.fn().mockResolvedValue(mockResp);
    const onAutoDiscoverAsset = vi.fn().mockResolvedValue(mockResp);
    const onDeleteCustomAsset = vi.fn().mockResolvedValue(undefined);
    const onRotateVariants = vi.fn().mockResolvedValue({
      rotated: true,
      character_id: 'miku_nakano',
      emotion: 'happy',
      slot: 'v1',
      asset_id: 'custom_happy_v1',
      reason: 'rotated',
    });

    const { rerender } = render(
      <CharactersPanel
        character={WARDROBE_CHARACTER}
        activeEmotion="happy"
        activeAssetId="custom_happy"
        onnxVoicePackStatus="configured"
        onPreviewAsset={onPreviewAsset}
        onImportCustomAsset={onImportCustomAsset}
        onAutoDiscoverAsset={onAutoDiscoverAsset}
        onDeleteCustomAsset={onDeleteCustomAsset}
        onRotateVariants={onRotateVariants}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    // 1. No dashed Kiểu 2 demo cards in real app
    expect(screen.queryByText(/\+ Ngạc nhiên/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Lưới tự mở rộng/i)).not.toBeInTheDocument();

    // 2. Preview portrait click on Biến thể 1
    await user.click(screen.getByRole('button', { name: 'Xem thử Biến thể 1 trên Sân khấu' }));
    expect(onPreviewAsset).toHaveBeenCalledWith(WARDROBE_CHARACTER.assets[1]);

    // 3. Upload file into v1 slot
    const v1Input = screen.getByLabelText('Tải ảnh Biến thể 1 từ máy');
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'v1.png', {
      type: 'image/png',
    });
    await user.upload(v1Input, file);
    await waitFor(() => {
      expect(onImportCustomAsset).toHaveBeenCalledWith('happy', file, true, 'v1');
    });

    // 4. Auto-discover into v2 slot
    const v2Card = screen.getByLabelText('Biến thể 2 · Vui vẻ');
    await user.click(within(v2Card).getByRole('button', { name: 'Đổi ảnh AI' }));
    await waitFor(() => {
      expect(onAutoDiscoverAsset).toHaveBeenCalledWith('happy', true, 'v2');
    });

    // 5. Delete v1 variant
    await user.click(screen.getByRole('button', { name: 'Xóa biến thể v1' }));
    await waitFor(() => {
      expect(onDeleteCustomAsset).toHaveBeenCalledWith('custom_happy_v1', {
        autoRefill: true,
        removeBackground: true,
      });
    });

    // 6. Rotate variants button
    await user.click(screen.getByRole('button', { name: 'Làm mới biến thể' }));
    await waitFor(() => {
      expect(onRotateVariants).toHaveBeenCalledTimes(1);
    });

    // 7. Data-driven dynamic rendering when v3 exists in character.assets
    const extendedCharacter: CharacterSummary = {
      ...WARDROBE_CHARACTER,
      assets: [
        ...WARDROBE_CHARACTER.assets,
        {
          asset_id: 'custom_happy_v3',
          path: 'custom_assets/custom_happy_v3.webp',
          format: 'webp',
          state: 'speaking',
          emotion: 'happy',
          intensity: 0.7,
          outfit: 'school_uniform',
          pose: 'portrait',
          action: 'none',
          asset_type: 'sprite_2d',
          is_core: false,
          status: 'ready',
          tags: ['custom', 'variant', 'happy'],
          priority: 200,
        },
      ],
    };

    rerender(
      <CharactersPanel
        character={extendedCharacter}
        activeEmotion="happy"
        activeAssetId="custom_happy"
        onnxVoicePackStatus="configured"
        onPreviewAsset={onPreviewAsset}
        onImportCustomAsset={onImportCustomAsset}
        onAutoDiscoverAsset={onAutoDiscoverAsset}
        onDeleteCustomAsset={onDeleteCustomAsset}
        onRotateVariants={onRotateVariants}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Biến thể 3')).toBeInTheDocument();
  });

  it('renders clean Memory Notebook (3-level importance, no memory_key/Milestone M4, local search, collapsible changelog)', async () => {
    const user = userEvent.setup();
    const onCreateMemory = vi.fn().mockResolvedValue(true);
    const onUndoChange = vi.fn().mockResolvedValue(true);

    render(
      <MemoryPanel
        memories={[
          {
            id: 'mem-1',
            character_id: 'miku_nakano',
            memory_type: 'preference',
            memory_key: 'fav_tea',
            content: 'Thích uống trà matcha ấm',
            confidence: 0.9,
            importance: 0.95,
            status: 'active',
            sensitivity: 'non_sensitive',
            version: 1,
            updated_by: 'user',
            change_reason: 'manual_create',
            created_at: '2026-12-10T10:00:00Z',
            updated_at: '2026-12-10T10:00:00Z',
          },
          {
            id: 'mem-2',
            character_id: 'miku_nakano',
            memory_type: 'goal',
            memory_key: 'jlpt',
            content: 'Luyện thi JLPT N2',
            confidence: 0.85,
            importance: 0.7,
            status: 'active',
            sensitivity: 'non_sensitive',
            version: 1,
            updated_by: 'automation',
            change_reason: 'auto_extract',
            created_at: '2026-12-10T11:00:00Z',
            updated_at: '2026-12-10T11:00:00Z',
          },
        ]}
        relationshipProfile={null}
        changelog={[
          {
            log_id: 'log-10',
            memory_id: 'mem-1',
            action: 'create',
            actor: 'user',
            version: 1,
            reason: 'manual_create',
            created_at: '2026-12-10T10:00:00Z',
          },
        ]}
        statusFilter="all"
        typeFilter="all"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        feedbackMessage={null}
        onStatusFilterChange={vi.fn()}
        onTypeFilterChange={vi.fn()}
        onCreateMemory={onCreateMemory}
        onUpdateMemory={vi.fn().mockResolvedValue(true)}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={onUndoChange}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // No technical jargon or memory_key field
    expect(screen.queryByText(/Milestone M4/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\(preference\)/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\(active\)/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Khóa ký ức/i)).not.toBeInTheDocument();

    // Select "Rất quan trọng" (0.95) and submit
    const importanceGroup = screen.getByRole('radiogroup', { name: 'Độ quan trọng' });
    await user.click(within(importanceGroup).getByRole('radio', { name: 'Rất quan trọng' }));
    await user.type(screen.getByLabelText('Nội dung ký ức'), 'Thích nghe nhạc piano nhẹ');
    await user.click(screen.getByRole('button', { name: 'Lưu ký ức' }));

    await waitFor(() => {
      expect(onCreateMemory).toHaveBeenCalledWith({
        memory_type: 'preference',
        content: 'Thích nghe nhạc piano nhẹ',
        importance: 0.95,
        memory_key: null,
      });
    });

    // Local search filters visible cards
    await user.type(screen.getByLabelText('Tìm trong ký ức'), 'JLPT');
    expect(screen.getByText('Luyện thi JLPT N2')).toBeInTheDocument();
    expect(screen.queryByText('Thích uống trà matcha ấm')).not.toBeInTheDocument();

    // Collapsible changelog starts closed, opens on click, and triggers Undo
    const toggle = screen.getByRole('button', { name: /Lịch sử chỉnh sửa & Hoàn tác \(1\)/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Đã thêm · Bạn/)).toBeInTheDocument();
    expect(screen.getByText(/Thêm thủ công/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Hoàn tác' }));
    expect(onUndoChange).toHaveBeenCalledWith('log-10');
  });

  it('contains zero OS emojis in CharactersPanel.tsx and MemoryPanel.tsx', () => {
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const charsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/CharactersPanel.tsx'),
      'utf-8',
    );
    const memSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/MemoryPanel.tsx'),
      'utf-8',
    );
    expect(emojiPattern.test(charsSrc)).toBe(false);
    expect(emojiPattern.test(memSrc)).toBe(false);
  });
});
