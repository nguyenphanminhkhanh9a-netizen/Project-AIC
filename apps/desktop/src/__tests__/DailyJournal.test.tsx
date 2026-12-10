import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import {
  buildConversationSessionGroups,
  formatEntryDayLabelVi,
  getEntryLocalDateKey,
  groupJournalEntriesByDate,
} from '../lib/journalGrouping';
import type { ConversationSummary, DialogueHistoryEntry } from '../lib/types';

describe('Daily Journal Grouping & Messenger History', () => {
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

  it('builds session groups by day and lets MessengerChatPanel switch sessions in Lịch sử view', () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0).toISOString();
    const conversations: ConversationSummary[] = [
      {
        id: 'conv-1',
        character_id: 'miku_nakano',
        title: 'Cuộc trò chuyện mới',
        status: 'active',
        created_at: todayIso,
        updated_at: todayIso,
      },
      {
        id: 'conv-empty',
        character_id: 'miku_nakano',
        title: 'Phiên nháp rỗng',
        status: 'active',
        created_at: todayIso,
        updated_at: todayIso,
      },
    ];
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

    expect(getEntryLocalDateKey(entries[0], now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatEntryDayLabelVi(entries[0], now)).toMatch(/^Hôm nay ·/);

    const sessionGroups = buildConversationSessionGroups(conversations, entries, 'conv-1', now);
    expect(sessionGroups).toHaveLength(1);
    expect(sessionGroups[0].sessions).toHaveLength(1);
    expect(sessionGroups[0].sessions[0].title).toBe('Xin chào Miku');
    expect(sessionGroups[0].sessions[0].isCurrent).toBe(true);

    const onSelectConversation = vi.fn();
    render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        dialogueVi="Xin chào!"
        isThinking={false}
        missingKeyError={null}
        history={entries}
        journalEntries={entries}
        conversations={conversations}
        activeConversationId="conv-1"
        onSendMessage={vi.fn()}
        onSelectConversation={onSelectConversation}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Lịch sử' }));
    const historyView = screen.getByLabelText('Lịch sử phiên trò chuyện');
    expect(screen.getByText('1 phiên đã lưu')).toBeInTheDocument();
    expect(within(historyView).getByText('1 phiên')).toBeInTheDocument();
    expect(within(historyView).queryByText('Phiên nháp rỗng')).toBeNull();

    fireEvent.click(within(historyView).getByRole('button', { name: /Xin chào Miku/i }));
    expect(onSelectConversation).toHaveBeenCalledWith('conv-1');
  });
});
