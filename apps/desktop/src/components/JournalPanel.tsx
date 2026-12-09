import React from 'react';
import type { DialogueHistoryEntry } from '../lib/types';

interface JournalPanelProps {
  conversationId: string;
  history: DialogueHistoryEntry[];
  onNewConversation: () => void;
  onBackToStage: () => void;
}

export const JournalPanel: React.FC<JournalPanelProps> = ({
  conversationId,
  history,
  onNewConversation,
  onBackToStage,
}) => {
  const chronological = [...history].reverse();

  return (
    <section className="dock-panel-overlay journal-panel" aria-label="Nhật ký hội thoại">
      <div className="settings-header-row">
        <div>
          <span className="panel-eyebrow">Milestone M1 · SQLite Conversation History</span>
          <h2 className="panel-heading">Nhật ký hội thoại</h2>
          <p className="panel-desc">
            Phiên hiện tại: <code>{conversationId}</code> · Lưu trữ cục bộ trên SQLite.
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
        {chronological.length === 0 ? (
          <div className="journal-empty">
            Phiên hội thoại mới đang trống. Hãy quay lại Sân khấu và nhắn tin với Miku!
          </div>
        ) : (
          chronological.map((entry) => (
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
          ))
        )}
      </div>
    </section>
  );
};
