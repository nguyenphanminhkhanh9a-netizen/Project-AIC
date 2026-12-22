import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MemoryPanel } from '../components/MemoryPanel';

describe('PR #43 Phase 2: Memory Notebook & Zero-Emoji UI', () => {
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
    await user.click(screen.getByRole('button', { name: /\+ Thêm ký ức/i }));
    const importanceGroup = screen.getByRole('radiogroup', { name: 'Độ quan trọng' });
    await user.click(within(importanceGroup).getByRole('radio', { name: 'Rất quan trọng' }));
    await user.type(screen.getByLabelText('Nội dung ký ức'), 'Thích nghe nhạc piano nhẹ');
    await user.click(screen.getByRole('button', { name: /^lưu$/i }));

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
    expect(screen.getByText(/Đã thêm · bạn/i)).toBeInTheDocument();
    expect(screen.getByText(/thêm thủ công/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^hoàn tác$/i }));
    expect(onUndoChange).toHaveBeenCalledWith('log-10');
  });

  it('renders conflicted memory with mâu thuẫn badge and resolves it via giữ cái này', async () => {
    const user = userEvent.setup();
    const onUpdateMemory = vi.fn().mockResolvedValue(true);

    render(
      <MemoryPanel
        characterName="Nakano Miku"
        memories={[
          {
            id: 'mem-conflict-1',
            character_id: 'miku_nakano',
            memory_type: 'routine',
            memory_key: 'sleep_time',
            content: 'Bạn thích thức khuya chơi game.',
            confidence: 0.75,
            importance: 0.7,
            status: 'conflict',
            sensitivity: 'non_sensitive',
            version: 1,
            updated_by: 'auto_extractor',
            change_reason: 'auto_extract',
            created_at: '2026-12-10T21:00:00Z',
            updated_at: '2026-12-10T21:00:00Z',
          },
        ]}
        relationshipProfile={null}
        changelog={[]}
        statusFilter="all"
        typeFilter="all"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        feedbackMessage={null}
        onStatusFilterChange={vi.fn()}
        onTypeFilterChange={vi.fn()}
        onCreateMemory={vi.fn().mockResolvedValue(true)}
        onUpdateMemory={onUpdateMemory}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={vi.fn().mockResolvedValue(true)}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Mâu thuẫn')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Giữ cái này' }));
    expect(onUpdateMemory).toHaveBeenCalledWith('mem-conflict-1', {
      status: 'active',
      reason: 'resolve_conflict',
    });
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

  it('supports PA 1 collapsible composer (Esc close) and >30-day monthly timeline collapse/expand', async () => {
    const user = userEvent.setup();
    const recentIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const recentMemory = {
      id: 'mem-recent-1',
      character_id: 'miku_nakano',
      memory_type: 'preference' as const,
      memory_key: null,
      content: 'Thích uống trà matcha ấm',
      confidence: 0.9,
      importance: 0.7,
      status: 'active' as const,
      sensitivity: 'non_sensitive' as const,
      version: 1,
      updated_by: 'user' as const,
      change_reason: 'manual_create',
      created_at: recentIso,
      updated_at: recentIso,
    };
    const oldMemory = {
      ...recentMemory,
      id: 'mem-old-1',
      content: 'Kỷ niệm cũ từ hơn 1 tháng trước',
      created_at: oldIso,
      updated_at: oldIso,
    };

    render(
      <MemoryPanel
        characterName="Nakano Miku"
        memories={[recentMemory, oldMemory]}
        relationshipProfile={null}
        changelog={[]}
        typeFilter="all"
        statusFilter="active"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        lastErrorCode={null}
        feedbackMessage={null}
        onTypeFilterChange={vi.fn()}
        onStatusFilterChange={vi.fn()}
        onCreateMemory={vi.fn().mockResolvedValue(true)}
        onUpdateMemory={vi.fn().mockResolvedValue(true)}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={vi.fn().mockResolvedValue(true)}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Composer collapsed by default, opens on + Thêm ký ức, closes on Escape
    expect(screen.queryByLabelText('Nội dung ký ức')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /\+ Thêm ký ức/i }));
    const input = screen.getByLabelText('Nội dung ký ức');
    expect(input).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Nội dung ký ức')).not.toBeInTheDocument();

    // >30 day memory collapsed by default into monthly group, expands on click
    const collapseBtn = screen.getByRole('button', { name: /1 ký ức đã thu gọn/i });
    expect(screen.queryByText('Kỷ niệm cũ từ hơn 1 tháng trước')).not.toBeInTheDocument();
    await user.click(collapseBtn);
    expect(screen.getByText('Kỷ niệm cũ từ hơn 1 tháng trước')).toBeInTheDocument();
  });
});
