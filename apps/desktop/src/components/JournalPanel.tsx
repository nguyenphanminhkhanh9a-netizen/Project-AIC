import React, { useMemo, useState } from 'react';
import {
  groupDayEntriesBySession,
  groupJournalEntriesByDate,
} from '../lib/journalGrouping';
import type { ConversationSummary, DialogueHistoryEntry } from '../lib/types';
import { ChatBubble } from './ChatBubble';

interface JournalPanelProps {
  conversationId: string;
  characterId?: string;
  characterName?: string;
  avatarUrl?: string | null;
  history: DialogueHistoryEntry[];
  conversations?: ConversationSummary[];
  onNewConversation: () => void;
  onResumeConversation?: (conversationId: string) => void;
  onBackToStage: () => void;
}

export const JournalPanel: React.FC<JournalPanelProps> = ({
  conversationId,
  characterId,
  characterName = 'Nakano Miku',
  avatarUrl = null,
  history,
  conversations = [],
  onNewConversation,
  onResumeConversation,
  onBackToStage,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!normalizedQuery) {
      return history;
    }
    return history.filter((entry) => {
      const haystacks = [
        entry.textVi,
        entry.textJa,
        entry.emotionLabel,
        entry.speaker,
      ];
      return haystacks.some((item) => item.toLowerCase().includes(normalizedQuery));
    });
  }, [history, normalizedQuery]);

  const dayGroups = useMemo(
    () => groupJournalEntriesByDate(filteredEntries),
    [filteredEntries],
  );

  const toggleDay = (dateKey: string, defaultExpanded: boolean) => {
    setExpandedOverrides((prev) => {
      const current = prev[dateKey] ?? defaultExpanded;
      return { ...prev, [dateKey]: !current };
    });
  };

  const handleExpandAll = () => {
    const next: Record<string, boolean> = {};
    dayGroups.forEach((group) => {
      next[group.dateKey] = true;
    });
    setExpandedOverrides(next);
  };

  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    dayGroups.forEach((group) => {
      next[group.dateKey] = false;
    });
    setExpandedOverrides(next);
  };

  return (
    <section className="dock-panel-overlay journal-panel" aria-label="Nhật ký hội thoại">
      <div className="settings-header-row">
        <div>
          <span className="panel-eyebrow">Nhật ký theo ngày · Đồng bộ Messenger</span>
          <h2 className="panel-heading">Nhật ký hội thoại</h2>
          <p className="panel-desc">
            Nhân vật: {characterName} · Phiên hiện tại: <code>{conversationId}</code> · Tự động
            gộp các phiên theo từng ngày.
          </p>
        </div>
        <div className="journal-actions">
          <button type="button" className="settings-primary-btn" onClick={onNewConversation}>
            Hội thoại mới
          </button>
          <button type="button" className="overlay-btn" onClick={onBackToStage}>
            Quay lại Sân khấu
          </button>
        </div>
      </div>

      <div className="journal-toolbar">
        <div className="journal-search-wrap">
          <input
            type="search"
            className="settings-input journal-search-input"
            aria-label="Tìm kiếm trong nhật ký"
            placeholder="Tìm trong nhật ký (tiếng Việt, tiếng Nhật, cảm xúc)…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              className="journal-search-clear"
              aria-label="Xóa từ khóa tìm kiếm"
              onClick={() => setSearchQuery('')}
            >
              ✕
            </button>
          )}
        </div>

        {normalizedQuery && (
          <span className="journal-search-count" role="status">
            {filteredEntries.length} kết quả
          </span>
        )}

        <div className="journal-expand-actions">
          <button
            type="button"
            className="btn-glass-subtle"
            disabled={dayGroups.length === 0}
            onClick={handleExpandAll}
          >
            Mở rộng tất cả
          </button>
          <button
            type="button"
            className="btn-glass-subtle"
            disabled={dayGroups.length === 0}
            onClick={handleCollapseAll}
          >
            Thu gọn tất cả
          </button>
        </div>
      </div>

      <div className="journal-list" role="log" aria-label="Danh sách tin nhắn đã lưu">
        {dayGroups.length === 0 ? (
          <div className="journal-empty">
            {normalizedQuery
              ? `Không tìm thấy tin nhắn nào khớp với "${searchQuery.trim()}" cho ${characterName}.`
              : `Chưa có lịch sử hội thoại cho ${characterName}. Hãy quay lại Sân khấu và trò chuyện nhé!`}
          </div>
        ) : (
          dayGroups.map((group, idx) => {
            const defaultExpanded = normalizedQuery ? true : idx < 2;
            const isExpanded = expandedOverrides[group.dateKey] ?? defaultExpanded;
            return (
              <div key={group.dateKey} className="journal-day-group">
                <button
                  type="button"
                  className="journal-day-toggle journal-day-pill"
                  aria-expanded={isExpanded}
                  onClick={() => toggleDay(group.dateKey, defaultExpanded)}
                >
                  <span className="journal-day-title">{group.label}</span>
                  <span className="journal-day-meta">
                    {group.messageCount} tin nhắn · {group.sessionCount} phiên
                    <span className="journal-day-chevron" aria-hidden="true">
                      {isExpanded ? ' ▾' : ' ▸'}
                    </span>
                  </span>
                </button>

                {isExpanded && (
                  <div className="journal-day-items">
                    {groupDayEntriesBySession(group.entries, conversations).map((slice) => (
                      <div key={slice.conversationId} className="journal-session-block">
                        <div className="journal-session-header">
                          <div className="journal-session-title-wrap">
                            <span className="journal-session-title">{slice.title}</span>
                            <span className="journal-session-count">
                              {slice.messageCount} tin
                            </span>
                          </div>
                          {onResumeConversation && slice.conversationId !== 'default-session' && (
                            <button
                              type="button"
                              className="btn-glass-subtle journal-resume-btn"
                              onClick={() => onResumeConversation(slice.conversationId)}
                            >
                              Mở phiên &amp; chat tiếp →
                            </button>
                          )}
                        </div>
                        {slice.entries.map((entry) => (
                          <ChatBubble
                            key={entry.id}
                            entry={entry}
                            characterName={characterName}
                            characterId={characterId}
                            avatarUrl={avatarUrl}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};
