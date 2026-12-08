import React, { useState } from 'react';
import type { DialogueHistoryEntry } from '../lib/types';

interface VisualNovelDialogueBoxProps {
  characterDisplayName: string;
  dialogueJa: string;
  dialogueVi: string;
  isThinking: boolean;
  isSpeakingAudio?: boolean;
  isMuted?: boolean;
  missingKeyError: string | null;
  history: DialogueHistoryEntry[];
  onSendMessage: (text: string) => void;
  onToggleMute?: () => void;
  onOpenSettings: () => void;
  onPlaceholderAction: (message: string) => void;
}

const WAVE_HEIGHTS = [6, 14, 20, 12, 18, 8, 14];

export const VisualNovelDialogueBox: React.FC<VisualNovelDialogueBoxProps> = ({
  characterDisplayName,
  dialogueJa,
  dialogueVi,
  isThinking,
  isSpeakingAudio = false,
  isMuted = false,
  missingKeyError,
  history,
  onSendMessage,
  onToggleMute,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draftText, setDraftText] = useState('');

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed) {
      onPlaceholderAction('Hãy nhập nội dung hoặc dùng nút biểu cảm ở HUD bên phải.');
      return;
    }
    if (isThinking) {
      return;
    }
    onSendMessage(trimmed);
    setDraftText('');
  };

  return (
    <section className="vn-stage" aria-label="Hộp thoại Visual Novel">
      <div className="vn-dialogue-box">
        <div className="vn-header">
          <div className="speaker-group">
            <span className="speaker-badge">中野 三玖 · {characterDisplayName}</span>
            <div
              className={`waveform ${isSpeakingAudio ? 'waveform--speaking' : ''}`}
              data-testid="speaking-waveform"
              aria-hidden="true"
            >
              {WAVE_HEIGHTS.map((height, idx) => (
                <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
              ))}
            </div>
            {isThinking && (
              <span className="vn-thinking-indicator" role="status" aria-live="polite">
                Miku đang suy nghĩ…
              </span>
            )}
          </div>

          <div className="vn-header-actions">
            {onToggleMute && (
              <button
                type="button"
                className="history-toggle"
                aria-pressed={isMuted}
                onClick={onToggleMute}
              >
                {isMuted ? 'Âm thanh: TẮT' : 'Âm thanh: BẬT'}
              </button>
            )}
            <button
              type="button"
              className="history-toggle"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((prev) => !prev)}
            >
              Xem lịch sử hội thoại {historyOpen ? '▴' : '▾'}
            </button>
          </div>
        </div>

        <p className="vn-text-ja">{dialogueJa}</p>
        <p className="vn-text-vi">{dialogueVi}</p>

        {missingKeyError && (
          <div className="vn-missing-key-banner" role="alert">
            <span>{missingKeyError}</span>
            <button type="button" className="overlay-btn" onClick={onOpenSettings}>
              Mở Cài đặt API Key
            </button>
          </div>
        )}

        {historyOpen && (
          <div className="history-drawer" role="region" aria-label="Lịch sử sự kiện phiên">
            {history.length === 0 ? (
              <div className="history-row">
                <span>Chưa có tin nhắn nào trong phiên này.</span>
              </div>
            ) : (
              history.map((entry) => (
                <div key={entry.id} className="history-row">
                  <span>
                    [{entry.emotionLabel}] {entry.textVi}
                  </span>
                  <span className="history-time">{entry.timestamp}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <form className="composer-bar" onSubmit={handleSubmit}>
        <input
          type="text"
          className="composer-input"
          value={draftText}
          disabled={isThinking}
          onChange={(e) => setDraftText(e.target.value)}
          placeholder={
            isThinking ? 'Miku đang trả lời…' : 'Nói chuyện hoặc nhắn gì đó với Miku…'
          }
          aria-label="Nhập tin nhắn cho Nakano Miku"
        />
        <div className="composer-actions">
          <button
            type="button"
            className="ptt-btn"
            onClick={() =>
              onPlaceholderAction(
                'Push-to-Talk & Voice STT/TTS sẽ mở ở Task 1.4 & Milestone M2.',
              )
            }
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" x2="12" y1="19" y2="22" />
            </svg>
            <span>Giữ để nói</span>
          </button>

          <button
            type="submit"
            className="send-btn"
            aria-label="Gửi tin nhắn"
            disabled={isThinking}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="m22 2-7 20-4-9-9-4Z" />
              <path d="M22 2 11 13" />
            </svg>
          </button>
        </div>
      </form>
    </section>
  );
};
