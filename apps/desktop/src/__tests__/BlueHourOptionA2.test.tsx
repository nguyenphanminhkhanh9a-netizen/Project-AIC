import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CompanionStage } from '../components/CompanionStage';
import { FloatingLeftDock } from '../components/FloatingLeftDock';

describe('Blue Hour v2 + Option A2 Redesign', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders FloatingLeftDock in Option A monochrome monolith layout with quick phim/chat switch on stage', async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();
    const onToggleChatCollapsed = vi.fn();

    render(
      <FloatingLeftDock
        activeTab="stage"
        onSelectTab={onSelectTab}
        chatCollapsed={false}
        onToggleChatCollapsed={onToggleChatCollapsed}
      />,
    );

    const dockContainer = screen.getByRole('navigation', { name: 'Điều hướng chính' }).parentElement!;
    expect(dockContainer).toHaveClass('bh-option-a-left');
    const nav = screen.getByRole('navigation', { name: 'Điều hướng chính' });
    expect(within(nav).getByRole('button', { name: 'Sân khấu' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Ký ức' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Nhân vật' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Cài đặt' })).toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: 'Ký ức' }));
    expect(onSelectTab).toHaveBeenCalledWith('memory');

    const modeBtn = within(dockContainer).getByRole('button', { name: /phim/i });
    await user.click(modeBtn);
    expect(onToggleChatCollapsed).toHaveBeenCalledTimes(1);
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

  it('applies adaptive scrim alpha and renders snow canvas on Blue Hour scene only', () => {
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
        scene="cozy_study"
        scrimOpacity={0.2}
      />,
    );
    expect(container.querySelector('.bh-snow-canvas')).toBeNull();
  });
});
