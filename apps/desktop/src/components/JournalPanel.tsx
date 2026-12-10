import React, { useMemo, useState } from 'react';
import { groupJournalEntriesByDate } from '../lib/journalGrouping';
import type { DialogueHistoryEntry } from '../lib/types';

interface JournalPanelProps {
  conversationId: string;
  characterName?: string;
  history: DialogueHistoryEntry[];
  onNewConversation: () => void;
  onBackToStage: () => void;
}

export const JournalPanel: React.FC<JournalPanelProps> = ({
  conversationId,
  characterName = 'Nakano Miku',
  history,
  onNewConversation,
  onBackToStage,
}) => {
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const dayGroups = useMemo(() => groupJournalEntriesByDate(history), [history]);

  const toggleDay = (dateKey: string, defaultExpanded: boolean) => {
    setExpandedOverrides((prev) => {
      const current = prev[dateKey] ?? defaultExpanded;
      return { ...prev, [dateKey]: !current };
    });
  };

  return (
    <section className="dock-panel-overlay journal-panel" aria-label="Nhật ký hội thoại">
      <div className="settings-header-row">
        <div>
          <span className="panel-eyebrow">Nhật ký theo ngày · Lưu cục bộ trên SQLite</span>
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

      <div className="journal-list" role="log" aria-label="Danh sách tin nhắn đã lưu">
        {dayGroups.length === 0 ? (
          <div className="journal-empty">
            Chưa có lịch sử hội thoại cho {characterName}. Hãy quay lại Sân khấu và trò chuyện nhé!
          </div>
        ) : (
          dayGroups.map((group, idx) => {
            const defaultExpanded = idx < 2;
            const isExpanded = expandedOverrides[group.dateKey] ?? defaultExpanded;
            return (
              <div key={group.dateKey} className="journal-day-group">
                <button
                  type="button"
                  className="journal-day-toggle"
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
                    {group.entries.map((entry) => (
                      <article
                        key={entry.id}
                        className={`journal-item ${entry.role === 'user' ? 'journal-item-user' : 'journal-item-assistant'}`}
                      >
                        <div className="journal-item-meta">
                          <span className="journal-speaker">
                            {entry.role === 'user' || entry.speaker === entry.emotionLabel
                              ? entry.speaker
                              : `${entry.speaker} · ${entry.emotionLabel}`}
                          </span>
                          <span className="history-time">{entry.timestamp}</span>
                        </div>
                        {entry.role !== 'user' && entry.textJa !== entry.textVi && (
                          <p className="journal-text-ja">{entry.textJa}</p>
                        )}
                        <p className="journal-text-vi">{entry.textVi}</p>
                      </article>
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
