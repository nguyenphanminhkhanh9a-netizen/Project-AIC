import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { BlueHourSnowCanvas } from '../components/BlueHourSnowCanvas';
import { ChatBubble } from '../components/ChatBubble';
import { CompanionStage } from '../components/CompanionStage';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import { TopGlassHeader } from '../components/TopGlassHeader';

describe('Blue Hour v2 + Option A2 Redesign', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders FloatingLeftDock as Dashboard Drawer PA2 with 4 nav items, companion card, and NO phim/chat switch inside', async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();
    const onClose = vi.fn();

    render(
      <FloatingLeftDock
        activeTab="stage"
        onSelectTab={onSelectTab}
        isOpen={true}
        onClose={onClose}
        characterName="Nakano Miku"
        activeMemoryCount={24}
      />,
    );

    const drawer = screen.getByRole('dialog', { name: 'Menu điều hướng' });
    expect(drawer).toHaveClass('bh-dashboard-drawer');
    const nav = screen.getByRole('navigation', { name: 'Điều hướng chính' });
    expect(within(nav).getByRole('button', { name: 'Trang chủ' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Ký ức' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Nhân vật' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Cài đặt' })).toBeInTheDocument();
    expect(within(drawer).queryByRole('button', { name: /phim/i })).not.toBeInTheDocument();
    expect(within(drawer).getByText('Ctrl + B')).toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: 'Ký ức' }));
    expect(onSelectTab).toHaveBeenCalledWith('memory');
    expect(onClose).not.toHaveBeenCalled();

    await user.click(within(nav).getByRole('button', { name: 'Trang chủ' }));
    expect(onSelectTab).toHaveBeenCalledWith('stage');
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders BlueHourRightPanel (Option A2) with Scene + Scrim + Memories and ZERO emotion buttons', async () => {
    const user = userEvent.setup();
    const onSelectScene = vi.fn();
    const onChangeScrimOpacity = vi.fn();
    const onOpenMemories = vi.fn();

    render(
      <BlueHourRightPanel
        activeScene="default"
        scrimOpacity={0.25}
        activeMemoryCount={24}
        characterShortName="Miku"
        onSelectScene={onSelectScene}
        onChangeScrimOpacity={onChangeScrimOpacity}
        onOpenMemories={onOpenMemories}
      />,
    );

    const panel = screen.getByLabelText('Bảng không gian sân khấu');
    // Option A2 strictly excludes emotion control buttons on Stage
    expect(within(panel).queryByRole('button', { name: 'Bình tĩnh' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Ngại ngùng' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Vui vẻ' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Giận dỗi' })).not.toBeInTheDocument();

    // Scene switching
    await user.click(within(panel).getByRole('button', { name: 'Sương mù' }));
    expect(onSelectScene).toHaveBeenCalledWith('cozy_study');

    // Adaptive backdrop scrim slider
    const slider = within(panel).getByLabelText('Độ tối lớp phủ bảo vệ nền');
    fireEvent.change(slider, { target: { value: '45' } });
    expect(onChangeScrimOpacity).toHaveBeenCalledWith(0.45);

    // Memory link
    expect(within(panel).getByText('24')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: /24/ }));
    expect(onOpenMemories).toHaveBeenCalledTimes(1);

    // Collapse & reopen
    await user.click(within(panel).getByRole('button', { name: 'Ẩn bảng không gian' }));
    expect(screen.queryByLabelText('Bảng không gian sân khấu')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mở bảng không gian' }));
    expect(screen.getByLabelText('Bảng không gian sân khấu')).toBeInTheDocument();
  });

  it('applies adaptive scrim alpha and renders snow canvas on default and sunset_warm scenes only', () => {
    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="An ủi"
        scene="default"
        scrimOpacity={0.4}
      />,
    );

    const stage = container.querySelector('.stage-backdrop');
    expect(stage).toHaveStyle('--bh-scrim-alpha: 0.4');
    expect(container.querySelector('.bh-stage-scrim')).not.toBeNull();
    expect(container.querySelector('.bh-stage-bottom-fog')).not.toBeNull();
    expect(container.querySelector('.bh-snow-canvas')).not.toBeNull();

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="An ủi"
        scene="sunset_warm"
        scrimOpacity={0.2}
      />,
    );
    expect(container.querySelector('.bh-snow-canvas')).not.toBeNull();

    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="An ủi"
        scene="cozy_study"
        scrimOpacity={0.2}
      />,
    );
    expect(container.querySelector('.bh-snow-canvas')).toBeNull();
  });

  it('makes assistant ChatBubble with Japanese text keyboard-focusable so hover/focus reveal works accessibly', () => {
    const { container } = render(
      <>
        <ChatBubble
          characterName="Nakano Miku"
          entry={{
            id: 'a-1',
            timestamp: '21:26',
            role: 'assistant',
            speaker: 'Nakano Miku',
            textVi: 'Nghỉ ngơi đi nhé.',
            textJa: 'ゆっくり休んでね。',
            emotionLabel: 'An ủi',
          }}
        />
        <ChatBubble
          characterName="Nakano Miku"
          entry={{
            id: 'u-1',
            timestamp: '21:25',
            role: 'user',
            speaker: 'Bạn',
            textVi: 'Mình mệt quá',
            textJa: 'Mình mệt quá',
            emotionLabel: 'Bạn',
          }}
        />
      </>,
    );

    const rows = container.querySelectorAll('article.chat-bubble-row');
    expect(rows[0]).toHaveAttribute('tabindex', '0');
    expect(rows[1]).not.toHaveAttribute('tabindex');
  });

  it('guards BlueHourSnowCanvas against duplicate requestAnimationFrame loops across visibilitychange events', () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0');
    const mockCtx = {
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillStyle: '',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    let nextId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => nextId++);
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const { unmount } = render(<BlueHourSnowCanvas active={true} />);
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Repeated visibilitychange while visible must NOT schedule duplicate rAF loops
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Hiding cancels the pending rAF; becoming visible again schedules exactly 1 new frame
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(rafSpy).toHaveBeenCalledTimes(2);

    unmount();
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });

  it('renders inline BlueHourSceneBackdrop pine forest and moon as collapsed single-path SVG layers', () => {
    const { container } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
      />,
    );

    const defaultLayer = container.querySelector('[data-scene-layer="default"]');
    expect(defaultLayer?.querySelector('.bh-scene-moon')).not.toBeNull();
    const farPath = defaultLayer?.querySelector('.bh-trees-far path');
    const nearPath = defaultLayer?.querySelector('.bh-trees-near path');
    expect(farPath).toHaveAttribute('data-tree-count', '46');
    expect(nearPath).toHaveAttribute('data-tree-count', '22');
    expect(farPath?.getAttribute('d')?.length ?? 0).toBeGreaterThan(200);
    expect(nearPath?.getAttribute('d')?.length ?? 0).toBeGreaterThan(200);
    // Regression guard: collapsed path architecture keeps DOM lightweight (0 individual <polygon> nodes)
    expect(container.querySelectorAll('.bh-scene-trees polygon')).toHaveLength(0);
  });

  it('renders Voice-First Dynamic Morph Style 2 when chatCollapsed=true, expands quick-text on Nhắn chữ, blocks concurrent submits, and keeps dialogueJa scoped to Film Mode', async () => {
    const user = userEvent.setup();
    const onSendMessage = vi.fn();

    const { rerender } = render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="An ủi"
        dialogueVi="Đừng ép mình quá nhé."
        dialogueJa="無理しないでね。"
        lastUserMessage="Hôm nay mình mệt quá"
        chatCollapsed={true}
        isThinking={false}
        onSendMessage={onSendMessage}
      />,
    );

    expect(screen.getByText('無理しないでね。')).toBeInTheDocument();
    expect(screen.getByText('“Hôm nay mình mệt quá”')).toBeInTheDocument();
    expect(screen.queryByLabelText('Nhắn nhanh với Miku')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Nhắn chữ/i }));
    const input = screen.getByLabelText('Nhắn nhanh với Miku');
    await user.type(input, 'Chào Miku{Enter}');
    expect(onSendMessage).toHaveBeenCalledWith('Chào Miku');

    // Thinking state must disable Film Mode input & submit to prevent concurrent turns
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="An ủi"
        dialogueVi="Đừng ép mình quá nhé."
        dialogueJa="無理しないでね。"
        lastUserMessage="Hôm nay mình mệt quá"
        chatCollapsed={true}
        isThinking={true}
        onSendMessage={onSendMessage}
      />,
    );
    expect(screen.getByLabelText('Nhắn nhanh với Miku')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Gửi tin nhắn nhanh' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng trả lời' })).toHaveClass('bh-stop-circle-btn');

    // Pressing Escape collapses back to Voice-First mode
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByLabelText('Nhắn nhanh với Miku')).not.toBeInTheDocument();

    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="An ủi"
        dialogueVi="Đừng ép mình quá nhé."
        dialogueJa="無理しないでね。"
        lastUserMessage="Hôm nay mình mệt quá"
        chatCollapsed={false}
        isThinking={false}
        onSendMessage={onSendMessage}
      />,
    );

    expect(screen.queryByText('無理しないでね。')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Nhắn nhanh với Miku')).not.toBeInTheDocument();
  });

  it('supports BlueHourRightPanel defaultCollapsed=true and closes on outside click and Escape', async () => {
    const user = userEvent.setup();
    render(
      <BlueHourRightPanel
        activeScene="default"
        scrimOpacity={0.1}
        activeMemoryCount={12}
        characterShortName="Miku"
        defaultCollapsed={true}
        onSelectScene={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onOpenMemories={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('Bảng không gian sân khấu')).not.toBeInTheDocument();
    const reopenBtn = screen.getByRole('button', { name: 'Mở bảng không gian' });
    await user.click(reopenBtn);
    expect(screen.getByLabelText('Bảng không gian sân khấu')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByLabelText('Bảng không gian sân khấu')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Mở bảng không gian' }));
    expect(screen.getByLabelText('Bảng không gian sân khấu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByLabelText('Bảng không gian sân khấu')).not.toBeInTheDocument();
  });

  it('pulses Dynamic Morph Mic V2 for 2400ms on mount/enable and cancels cleanly on Mic OFF or Nhắn chữ', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          dialogueVi="Mình đang lắng nghe."
          chatCollapsed={true}
          handsFreeEnabled={true}
          onToggleHandsFree={vi.fn()}
        />,
      );

      const micBtn = screen.getByRole('button', { name: 'Micro tự động: BẬT' });
      expect(micBtn).toHaveAttribute('data-morph-state', 'pulse');
      expect(screen.getByText('Đang lắng nghe')).toBeInTheDocument();
      expect(screen.getByText('nói chuyện tự động')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(2400);
      });
      expect(micBtn).toHaveAttribute('data-morph-state', 'rest');
      expect(screen.getByText('đang lắng nghe')).toBeInTheDocument();

      // Toggling false -> true triggers a fresh 2400ms pulse, cancelled immediately by Nhắn chữ
      rerender(
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          dialogueVi="Mình đang lắng nghe."
          chatCollapsed={true}
          handsFreeEnabled={false}
          onToggleHandsFree={vi.fn()}
        />,
      );
      expect(screen.getByRole('button', { name: 'Micro tự động: TẮT' })).toHaveAttribute('data-morph-state', 'off');

      rerender(
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          dialogueVi="Mình đang lắng nghe."
          chatCollapsed={true}
          handsFreeEnabled={true}
          onToggleHandsFree={vi.fn()}
        />,
      );
      expect(screen.getByRole('button', { name: 'Micro tự động: BẬT' })).toHaveAttribute('data-morph-state', 'pulse');

      fireEvent.click(screen.getByRole('button', { name: /Nhắn chữ/i }));
      expect(screen.getByRole('button', { name: 'Micro tự động: BẬT' })).toHaveAttribute('data-morph-state', 'compact');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens quick-text pill via / shortcut when focus is not in an input and skips when an aria-modal dialog is open', () => {
    render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Mình đang lắng nghe."
        chatCollapsed={true}
        handsFreeEnabled={false}
        onSendMessage={vi.fn()}
      />,
    );

    // When an aria-modal dialog/drawer is open, pressing / must NOT open quick-text
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      fireEvent.keyDown(window, { key: '/' });
      expect(screen.queryByLabelText('Nhắn nhanh với Miku')).not.toBeInTheDocument();
    } finally {
      modal.remove();
    }

    fireEvent.keyDown(window, { key: '/' });
    expect(screen.getByLabelText('Nhắn nhanh với Miku')).toBeInTheDocument();
  });

  it('closes Sticker Popover on outside click, reopens via caret without toggling overlay, and toggles overlay via Hiện Sticker row', async () => {
    const user = userEvent.setup();
    const onToggleOverlay = vi.fn();

    render(
      <TopGlassHeader
        characterName="Nakano Miku"
        sidecarState="ready"
        host="127.0.0.1"
        port={18080}
        health={{
          status: 'healthy',
          version: '0.5.0',
          environment: 'test',
          active_sessions: 1,
        }}
        overlayState={{
          visible: true,
          alwaysOnTop: true,
          clickThrough: false,
          autoShowOnMinimize: true,
        }}
        onToggleOverlay={onToggleOverlay}
        onToggleAlwaysOnTop={vi.fn()}
        onToggleClickThrough={vi.fn()}
      />,
    );

    // Popover stays closed by default even when Sticker is visible; clicking main button toggles without opening popover
    expect(screen.queryByRole('region', { name: 'Tùy chọn Sticker trên màn hình' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Ẩn Sticker' }));
    expect(onToggleOverlay).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: 'Tùy chọn Sticker trên màn hình' })).not.toBeInTheDocument();

    // Separate caret button opens popover without toggling overlay
    await user.click(screen.getByRole('button', { name: 'Mở tùy chọn Sticker' }));
    expect(screen.getByRole('region', { name: 'Tùy chọn Sticker trên màn hình' })).toBeInTheDocument();
    expect(onToggleOverlay).toHaveBeenCalledTimes(1);

    // Outside mousedown dismisses popover
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('region', { name: 'Tùy chọn Sticker trên màn hình' })).not.toBeInTheDocument();

    // Caret reopens popover and clicking "Hiện Sticker" row inside popover triggers onToggleOverlay
    await user.click(screen.getByRole('button', { name: 'Mở tùy chọn Sticker' }));
    await user.click(screen.getByRole('button', { name: 'Hiện Sticker' }));
    expect(onToggleOverlay).toHaveBeenCalledTimes(2);
  });

  it('renders FloatingLeftDock in pinnedMode without scrim, aria-modal, or Escape-to-close', async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();
    const onClose = vi.fn();

    const { container } = render(
      <FloatingLeftDock
        activeTab="memory"
        onSelectTab={onSelectTab}
        isOpen={true}
        pinnedMode={true}
        onClose={onClose}
        characterName="Nakano Miku"
        activeMemoryCount={12}
      />,
    );

    expect(container.querySelector('.bh-drawer-scrim')).toBeNull();
    const navAside = screen.getByRole('navigation', { name: 'Menu điều hướng' });
    expect(navAside).toHaveClass('bh-dashboard-drawer--pinned');
    expect(navAside).not.toHaveAttribute('aria-modal');

    // Escape does not close pinned menu
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    // Selecting another subpage does not auto-close pinned menu
    await user.click(screen.getByRole('button', { name: 'Nhân vật' }));
    expect(onSelectTab).toHaveBeenCalledWith('character');
    expect(onClose).not.toHaveBeenCalled();
  });
});
