import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import {
  FloatingToastBanner,
  ToastProvider,
  ToastViewport,
} from '../components/FloatingToast';
import type { CharacterSummary } from '../lib/types';

const TEST_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhẹ nhàng · Hay ngại ngùng',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 2,
  undo_count: 2,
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
      asset_id: 'miku_core_idle_neutral',
      path: 'assets/core/idle_neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.3,
      outfit: 'school_uniform',
      pose: 'portrait',
      action: 'none',
      asset_type: 'sprite_2d',
      is_core: true,
      status: 'ready',
      tags: ['core', 'neutral'],
      priority: 100,
    },
  ],
  fallbacks: {
    default_asset: 'miku_core_idle_neutral',
    state_fallbacks: {},
  },
};

afterEach(() => {
  vi.useRealTimers();
});

describe('PR #44: Unified FloatingToast & Wardrobe Undo / Unhide', () => {
  it('renders FloatingToast in top-right viewport, pauses on hover, and auto-dismisses', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onUndo = vi.fn();

    const { container } = render(
      <ToastProvider>
        <ToastViewport />
        <FloatingToastBanner
          toastId="test-toast"
          variant="success"
          title="Đã cập nhật ảnh Mặc định cho biểu cảm Vui vẻ"
          subtitle="Sẵn sàng hiển thị trên Sân khấu"
          action={{ label: 'Hoàn tác (3)', onClick: onUndo, icon: 'undo' }}
          onDismiss={onDismiss}
        />
      </ToastProvider>,
    );

    const viewport = container.querySelector('.floating-toast-viewport');
    expect(viewport).toBeTruthy();
    const statusEl = screen.getByRole('status');
    expect(statusEl).toHaveTextContent('Đã cập nhật ảnh Mặc định cho biểu cảm Vui vẻ');
    expect(container.querySelector('.floating-toast-progress-bar--success')).toBeTruthy();

    // Hovering pauses auto-dismiss timer
    fireEvent.mouseEnter(statusEl);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Mouse leave resumes 4500ms timer
    fireEvent.mouseLeave(statusEl);
    act(() => {
      vi.advanceTimersByTime(4500);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('hides Hoàn tác when undoCount is 0, shows Hoàn tác (N) + Mở lại ảnh đã ẩn tooltip, and switches emotion on undo', async () => {
    const user = userEvent.setup();
    const onUndoLastAsset = vi.fn().mockResolvedValue({
      restored: true,
      asset: {
        asset_id: 'custom_shy',
        path: 'custom_assets/custom_shy.webp',
        format: 'webp',
        state: 'speaking',
        emotion: 'shy',
        intensity: 0.7,
        outfit: 'school_uniform',
        pose: 'portrait',
        action: 'none',
        asset_type: 'sprite_2d',
        is_core: false,
        status: 'ready',
        tags: ['custom', 'shy'],
        priority: 200,
      },
      remaining_undo_count: 1,
    });
    const onResetDiscoveryHistory = vi.fn().mockResolvedValue({ cleared_count: 4 });

    const { rerender } = render(
      <CharactersPanel
        character={TEST_CHARACTER}
        characters={[TEST_CHARACTER]}
        activeCharacterId="miku_nakano"
        activeEmotion="happy"
        activeAssetId="custom_happy"
        onnxVoicePackStatus="configured"
        undoCount={0}
        onPreviewAsset={vi.fn()}
        onUndoLastAsset={onUndoLastAsset}
        onResetDiscoveryHistory={onResetDiscoveryHistory}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: /Hoàn tác/i })).toBeNull();

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent(
      'Cho phép hiện lại những ảnh bạn từng bỏ qua hoặc xóa khi đổi ảnh mới.',
    );

    rerender(
      <CharactersPanel
        character={TEST_CHARACTER}
        characters={[TEST_CHARACTER]}
        activeCharacterId="miku_nakano"
        activeEmotion="happy"
        activeAssetId="custom_happy"
        onnxVoicePackStatus="configured"
        undoCount={2}
        onPreviewAsset={vi.fn()}
        onUndoLastAsset={onUndoLastAsset}
        onResetDiscoveryHistory={onResetDiscoveryHistory}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Mở lại ảnh đã ẩn/i }));
    await waitFor(() => {
      expect(onResetDiscoveryHistory).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Đã mở lại 4 ảnh từng ẩn — lần tìm tiếp theo có thể hiện lại.',
    );

    await user.click(screen.getAllByRole('button', { name: /Hoàn tác \(2\)/i })[0]);
    await waitFor(() => {
      expect(onUndoLastAsset).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getAllByRole('button', { name: /Hoàn tác \(1\)/i }).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('tab', { name: /Ngại ngùng/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('contains zero OS emojis in FloatingToast.tsx and CharactersPanel.tsx', () => {
    const toastSrc = fs.readFileSync(
      path.resolve(__dirname, '../components/FloatingToast.tsx'),
      'utf-8',
    );
    const charSrc = fs.readFileSync(
      path.resolve(__dirname, '../components/CharactersPanel.tsx'),
      'utf-8',
    );
    const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    expect(emojiRegex.test(toastSrc)).toBe(false);
    expect(emojiRegex.test(charSrc)).toBe(false);
  });

  it('does not prematurely dismiss toast under React.StrictMode or inline action re-renders', () => {
    const onDismiss = vi.fn();
    const onUndo = vi.fn();

    const { rerender } = render(
      <React.StrictMode>
        <ToastProvider>
          <ToastViewport />
          <FloatingToastBanner
            toastId="strict-toast"
            variant="success"
            title="Đã cập nhật ảnh"
            action={{ label: 'Hoàn tác (2)', onClick: onUndo, icon: 'undo' }}
            onDismiss={onDismiss}
          />
        </ToastProvider>
      </React.StrictMode>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Đã cập nhật ảnh');
    expect(onDismiss).not.toHaveBeenCalled();

    // Re-render with a fresh inline action object reference
    rerender(
      <React.StrictMode>
        <ToastProvider>
          <ToastViewport />
          <FloatingToastBanner
            toastId="strict-toast"
            variant="success"
            title="Đã cập nhật ảnh"
            action={{ label: 'Hoàn tác (2)', onClick: () => onUndo(), icon: 'undo' }}
            onDismiss={onDismiss}
          />
        </ToastProvider>
      </React.StrictMode>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Đã cập nhật ảnh');
    expect(screen.getByRole('button', { name: 'Hoàn tác (2)' })).toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('PR #44 hotfix: triggers autoRefill=true on variant delete, false on default reset, and uses info toast during AI loading', async () => {
    const user = userEvent.setup();
    const charWithV2: CharacterSummary = {
      ...TEST_CHARACTER,
      assets: [
        ...TEST_CHARACTER.assets,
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
          tags: ['custom', 'variant', 'happy'],
          priority: 200,
        },
      ],
    };

    const onDeleteCustomAsset = vi.fn().mockResolvedValue({
      deleted: true,
      asset_id: 'custom_happy_v2',
      can_undo: true,
      undo_count: 3,
      auto_refill_scheduled: true,
    });

    let resolveDiscover!: (val: unknown) => void;
    const onAutoDiscoverAsset = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDiscover = resolve;
        }),
    );

    const Harness: React.FC = () => {
      const [charState, setCharState] = React.useState<CharacterSummary>(charWithV2);
      const handleDelete = async (
        assetId: string,
        opts?: { autoRefill?: boolean; removeBackground?: boolean },
      ) => {
        onDeleteCustomAsset(assetId, opts);
        setCharState((prev) => ({
          ...prev,
          assets: prev.assets.filter((a) => a.asset_id !== assetId),
        }));
        return {
          deleted: true,
          asset_id: assetId,
          can_undo: true,
          undo_count: 3,
          auto_refill_scheduled: Boolean(opts?.autoRefill),
        };
      };

      return (
        <ToastProvider>
          <ToastViewport />
          <CharactersPanel
            character={charState}
            characters={[charState]}
            activeCharacterId="miku_nakano"
            activeEmotion="happy"
            activeAssetId="custom_happy"
            onnxVoicePackStatus="configured"
            undoCount={2}
            onPreviewAsset={vi.fn()}
            onDeleteCustomAsset={handleDelete}
            onAutoDiscoverAsset={onAutoDiscoverAsset}
            onUndoLastAsset={vi.fn()}
            onOpenSettings={vi.fn()}
            onBackToStage={vi.fn()}
          />
        </ToastProvider>
      );
    };

    render(<Harness />);

    // 1. Delete Biến thể 2 -> calls autoRefill: true, shows refilling state & info toast with Undo
    await user.click(screen.getByRole('button', { name: 'Xóa biến thể v2' }));
    await waitFor(() => {
      expect(onDeleteCustomAsset).toHaveBeenCalledWith('custom_happy_v2', {
        autoRefill: true,
        removeBackground: true,
      });
    });

    expect(screen.getByText('Đang tự tìm ảnh thay thế…')).toBeInTheDocument();
    const infoToast = screen.getByRole('status');
    expect(infoToast).toHaveClass('floating-toast--info');
    expect(infoToast).toHaveTextContent('Đã ẩn ảnh không ưng ý (180 ngày)');
    expect(screen.getAllByRole('button', { name: /Hoàn tác \(3\)/i }).length).toBeGreaterThanOrEqual(
      1,
    );

    // 2. Reset Mặc định -> MUST NOT trigger autoRefill
    await user.click(screen.getByRole('button', { name: 'Khôi phục ảnh mặc định' }));
    await waitFor(() => {
      expect(onDeleteCustomAsset).toHaveBeenCalledWith('custom_happy', {
        autoRefill: false,
      });
    });

    // 3. AI discover loading -> info toast (no progress bar / durationMs=0), then success toast (8000ms)
    const aiButtons = screen.getAllByRole('button', { name: 'Đổi ảnh AI' });
    await user.click(aiButtons[0]);
    const loadingToast = screen.getByRole('status');
    expect(loadingToast).toHaveClass('floating-toast--info');
    expect(loadingToast).toHaveTextContent(/Đang tìm ảnh AI mới/);
    expect(loadingToast.querySelector('.floating-toast-progress-bar')).toBeNull();

    await act(async () => {
      resolveDiscover({
        asset: charWithV2.assets[0],
        bg_removal_engine: 'isnet_directml',
        width: 1024,
        height: 1536,
        can_undo: true,
        undo_count: 4,
      });
    });

    await waitFor(() => {
      const doneToast = screen.getByRole('status');
      expect(doneToast).toHaveClass('floating-toast--success');
      expect(doneToast.querySelector('.floating-toast-progress-bar')).toHaveStyle({
        animationDuration: '8000ms',
      });
    });
  });

  it('PR #45: toggles global & per-emotion auto-discovery lock, shows Giữ nguyên ảnh này, and passes autoRefill=false when locked', async () => {
    const user = userEvent.setup();
    const shyChar: CharacterSummary = {
      ...TEST_CHARACTER,
      auto_rotate_all: true,
      paused_rotation_emotions: [],
      assets: [
        ...TEST_CHARACTER.assets,
        {
          asset_id: 'custom_shy_v1',
          path: 'custom_assets/custom_shy_v1.webp',
          format: 'webp',
          state: 'speaking',
          emotion: 'shy',
          intensity: 0.7,
          outfit: 'school_uniform',
          pose: 'portrait',
          action: 'none',
          asset_type: 'sprite_2d',
          is_core: false,
          status: 'ready',
          tags: ['custom', 'variant', 'shy'],
          priority: 200,
        },
        {
          asset_id: 'custom_shy_v2',
          path: 'custom_assets/custom_shy_v2.webp',
          format: 'webp',
          state: 'speaking',
          emotion: 'shy',
          intensity: 0.7,
          outfit: 'school_uniform',
          pose: 'portrait',
          action: 'none',
          asset_type: 'sprite_2d',
          is_core: false,
          status: 'ready',
          tags: ['custom', 'variant', 'shy'],
          priority: 200,
        },
      ],
    };

    const onUpdateRotationSettings = vi.fn();
    const onDeleteCustomAsset = vi.fn();

    const Harness: React.FC = () => {
      const [charState, setCharState] = React.useState<CharacterSummary>(shyChar);
      return (
        <ToastProvider>
          <ToastViewport />
          <CharactersPanel
            character={charState}
            characters={[charState]}
            activeCharacterId="miku_nakano"
            activeEmotion="shy"
            activeAssetId="custom_shy_v1"
            onnxVoicePackStatus="configured"
            undoCount={1}
            onPreviewAsset={vi.fn()}
            onRotateVariants={vi.fn()}
            onUpdateRotationSettings={async (payload) => {
              onUpdateRotationSettings(payload);
              const nextAll = payload.auto_rotate_all ?? charState.auto_rotate_all ?? true;
              const nextPaused =
                payload.paused_emotions ?? charState.paused_rotation_emotions ?? [];
              setCharState((prev) => ({
                ...prev,
                auto_rotate_all: nextAll,
                paused_rotation_emotions: nextPaused,
              }));
              return {
                character_id: 'miku_nakano',
                auto_rotate_all: nextAll,
                paused_emotions: nextPaused,
              };
            }}
            onDeleteCustomAsset={async (assetId, opts) => {
              onDeleteCustomAsset(assetId, opts);
              setCharState((prev) => ({
                ...prev,
                assets: prev.assets.filter((a) => a.asset_id !== assetId),
              }));
              return {
                deleted: true,
                asset_id: assetId,
                can_undo: true,
                undo_count: 2,
                auto_refill_scheduled: false,
              };
            }}
            onOpenSettings={vi.fn()}
            onBackToStage={vi.fn()}
          />
        </ToastProvider>
      );
    };

    render(<Harness />);

    const globalSwitch = screen.getByRole('switch', {
      name: 'Tự tìm ảnh mới cho tất cả biểu cảm',
    });
    const emotionSwitch = screen.getByRole('switch', {
      name: /Tự tìm ảnh "Ngại ngùng"/i,
    });
    expect(globalSwitch).toHaveAttribute('aria-checked', 'true');
    expect(emotionSwitch).toHaveAttribute('aria-checked', 'true');

    // Toggle off per-emotion Ngại ngùng
    await user.click(emotionSwitch);
    await waitFor(() => {
      expect(onUpdateRotationSettings).toHaveBeenCalledWith({ paused_emotions: ['shy'] });
    });

    expect(emotionSwitch).toHaveAttribute('aria-checked', 'false');
    expect(screen.getAllByText('Giữ nguyên ảnh này').length).toBe(2);

    // Deleting v2 of locked Ngại ngùng MUST pass autoRefill: false
    await user.click(screen.getByRole('button', { name: 'Xóa biến thể v2' }));
    await waitFor(() => {
      expect(onDeleteCustomAsset).toHaveBeenCalledWith('custom_shy_v2', { autoRefill: false });
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      /Không tự tìm ảnh thay thế do biểu cảm này đang tắt tự tìm ảnh mới/,
    );

    // Toggle off global switch -> row 2 switch disabled + Làm mới biến thể disabled
    await user.click(globalSwitch);
    await waitFor(() => {
      expect(onUpdateRotationSettings).toHaveBeenCalledWith({ auto_rotate_all: false });
    });
    expect(globalSwitch).toHaveAttribute('aria-checked', 'false');
    const disabledRow2 = screen.getByRole('switch', { name: /Đang tắt tìm ảnh mới/i });
    expect(disabledRow2).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Làm mới biến thể' })).toBeDisabled();

    // 0 OS emojis in Icons.tsx & CharactersPanel.tsx
    const iconsSrc = fs.readFileSync(
      path.resolve(__dirname, '../components/Icons.tsx'),
      'utf-8',
    );
    const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    expect(emojiRegex.test(iconsSrc)).toBe(false);
  });
});
