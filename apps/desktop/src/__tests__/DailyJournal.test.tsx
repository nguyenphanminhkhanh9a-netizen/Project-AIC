import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JournalPanel } from '../components/JournalPanel';
import { groupJournalEntriesByDate } from '../lib/journalGrouping';
import type { DialogueHistoryEntry } from '../lib/types';

describe('Daily Journal Grouping & JournalPanel', () => {
  afterEach(() => {
    cleanup();
  });

  it('groups multiple sessions on the same day under Hôm nay / Hôm qua / older dates', () => {
    const now = new Date(2026, 11, 10, 14, 0, 0);
    const entries: DialogueHistoryEntry[] = [
      {
        id: 'old-1',
        timestamp: '10:00',
        createdAt: new Date(2026, 11, 7, 10, 0, 0).toISOString(),
        conversationId: 'conv-old',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Tin nhắn cũ',
        textVi: 'Tin nhắn cũ',
        emotionLabel: 'Bạn',
      },
      {
        id: 'yest-1',
        timestamp: '20:00',
        createdAt: new Date(2026, 11, 9, 20, 0, 0).toISOString(),
        conversationId: 'conv-yest',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: 'おやすみ',
        textVi: 'Chúc ngủ ngon',
        emotionLabel: 'An ủi',
      },
      {
        id: 'today-s2',
        timestamp: '11:30',
        createdAt: new Date(2026, 11, 10, 11, 30, 0).toISOString(),
        conversationId: 'conv-today-2',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: 'こんにちは',
        textVi: 'Chào buổi trưa',
        emotionLabel: 'Vui vẻ',
      },
      {
        id: 'today-s1',
        timestamp: '08:15',
        createdAt: new Date(2026, 11, 10, 8, 15, 0).toISOString(),
        conversationId: 'conv-today-1',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Chào buổi sáng',
        textVi: 'Chào buổi sáng',
        emotionLabel: 'Bạn',
      },
    ];

    const groups = groupJournalEntriesByDate(entries, now);
    expect(groups).toHaveLength(3);
    expect(groups[0].label).toBe('Hôm nay · 10/12/2026');
    expect(groups[0].messageCount).toBe(2);
    expect(groups[0].sessionCount).toBe(2);
    // Chronological morning -> midday inside the day
    expect(groups[0].entries.map((e) => e.id)).toEqual(['today-s1', 'today-s2']);

    expect(groups[1].label).toBe('Hôm qua · 09/12/2026');
    expect(groups[1].messageCount).toBe(1);
    expect(groups[1].sessionCount).toBe(1);

    expect(groups[2].label).toContain('07/12/2026');
  });

  it('supports collapsing/expanding day groups and renders clean eyebrow without Milestone M1', () => {
    const todayIso = new Date().toISOString();
    const entries: DialogueHistoryEntry[] = [
      {
        id: 'e-1',
        timestamp: '09:00',
        createdAt: todayIso,
        conversationId: 'conv-1',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Xin chào Miku',
        textVi: 'Xin chào Miku',
        emotionLabel: 'Bạn',
      },
    ];

    render(
      <JournalPanel
        conversationId="conv-1"
        characterName="Nakano Miku"
        history={entries}
        onNewConversation={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Nhật ký theo ngày · Đồng bộ Messenger')).toBeInTheDocument();
    expect(screen.queryByText(/Milestone M1/i)).toBeNull();

    const dayToggle = screen.getByRole('button', { name: /Hôm nay/i });
    expect(dayToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText('Xin chào Miku').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(dayToggle);
    expect(dayToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Xin chào Miku')).toBeNull();

    fireEvent.click(dayToggle);
    expect(dayToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText('Xin chào Miku').length).toBeGreaterThanOrEqual(1);
  });
});
