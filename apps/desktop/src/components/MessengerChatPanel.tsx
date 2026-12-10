import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLatencyBadge,
  resolveCharacterShortKanji,
  resolveCharacterShortName,
} from '../lib/characterDisplay';
import { groupJournalEntriesByDate } from '../lib/journalGrouping';
import type {
  DialogueHistoryEntry,
  TurnLatencyMetrics,
  VoicePipelineState,
} from '../lib/types';
import { ChatBubble } from './ChatBubble';

export interface MessengerChatPanelProps {
  characterId?: string;
  characterDisplayName: string;
  spriteUrl?: string | null;
  dialogueVi: string;
  isThinking: boolean;
  isSpeakingAudio?: boolean;
  isMuted?: boolean;
  voiceState?: VoicePipelineState;
  voiceError?: string | null;
  lastTurnLatency?: TurnLatencyMetrics | null;
  missingKeyError: string | null;
  history: DialogueHistoryEntry[];
  journalEntries?: DialogueHistoryEntry[];
  onSendMessage: (text: string) => void;
  onToggleMute?: () => void;
  onNewConversation?: () => void;
  onCollapseChat?: () => void;
  onOpenFullJournal?: () => void;
  onResizeStart?: (event: React.PointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  onOpenSettings: () => void;
  onPlaceholderAction: (message: string) => void;
}

function resolveMessengerStatus(
  voiceState: VoicePipelineState,
  isThinking: boolean,
  isSpeakingAudio: boolean,
): string {
  if (voiceState === 'hearing_speech') {
    return 'Đang nghe bạn nói…';
  }
  if (voiceState === 'transcribing') {
    return 'Đang nhận diện giọng nói…';
  }
  if (isThinking) {
    return 'Đang suy nghĩ…';
  }
  if (isSpeakingAudio) {
    return 'Đang nói…';
  }
  if (voiceState === 'listening') {
    return 'Micro đang tự động lắng nghe';
  }
  return 'Đang hoạt động';
}

export const MessengerChatPanel: React.FC<MessengerChatPanelProps> = ({
  characterId,
  characterDisplayName,
  spriteUrl = null,
  dialogueVi,
  isThinking,
  isSpeakingAudio = false,
  isMuted = false,
  voiceState = 'off',
  voiceError = null,
  lastTurnLatency = null,
  missingKeyError,
  history,
  journalEntries,
  onSendMessage,
  onToggleMute,
  onNewConversation,
  onCollapseChat,
  onOpenFullJournal,
  onResizeStart,
  onResizeKeyDown,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [draftText, setDraftText] = useState('');
  const [viewMode, setViewMode] = useState<'chat' | 'journal'>('chat');
  const [journalQuery, setJournalQuery] = useState('');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const threadRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);

  const shortName = resolveCharacterShortName(characterDisplayName);
  const shortKanji = resolveCharacterShortKanji(characterId, characterDisplayName);
  const statusLabel = resolveMessengerStatus(voiceState, isThinking, isSpeakingAudio);
  const latencyLabel = formatLatencyBadge(lastTurnLatency);

  // Reset to chat view when switching characters
  useEffect(() => {
    setViewMode('chat');
    setJournalQuery('');
    setExpandedOverrides({});
  }, [characterId]);

  // `history` from useSidecarSession is newest-first; reverse for natural top->bottom chat order.
  const chronologicalMessages = useMemo(() => [...history].reverse(), [history]);

  const effectiveJournalEntries =
    journalEntries && journalEntries.length > 0 ? journalEntries : history;
  const normalizedJournalQuery = journalQuery.trim().toLowerCase();
  const filteredJournalEntries = useMemo(() => {
    if (!normalizedJournalQuery) {
      return effectiveJournalEntries;
    }
    return effectiveJournalEntries.filter((entry) =>
      [entry.textVi, entry.textJa, entry.emotionLabel, entry.speaker].some((item) =>
        item.toLowerCase().includes(normalizedJournalQuery),
      ),
    );
  }, [effectiveJournalEntries, normalizedJournalQuery]);

  const journalDayGroups = useMemo(
    () => groupJournalEntriesByDate(filteredJournalEntries),
    [filteredJournalEntries],
  );

  const handleThreadScroll = () => {
    const el = threadRef.current;
    if (!el || viewMode !== 'chat') {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceFromBottom <= 72;
  };

  useEffect(() => {
    const el = threadRef.current;
    if (!el || viewMode !== 'chat' || !isNearBottomRef.current) {
      return;
    }
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [chronologicalMessages.length, isThinking, viewMode]);

  const toggleJournalDay = (dateKey: string, defaultExpanded: boolean) => {
    setExpandedOverrides((prev) => {
      const current = prev[dateKey] ?? defaultExpanded;
      return { ...prev, [dateKey]: !current };
    });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed) {
      onPlaceholderAction('Hãy nhập nội dung tin nhắn để trò chuyện nhé.');
      return;
    }
    if (isThinking) {
      return;
    }
    setViewMode('chat');
    isNearBottomRef.current = true;
    onSendMessage(trimmed);
    setDraftText('');
  };

  return (
    <aside className="messenger-panel" aria-label={`Khung nhắn tin với ${characterDisplayName}`}>
      <div
        className="messenger-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Kéo để thay đổi kích thước khung chat"
        tabIndex={0}
        onPointerDown={onResizeStart}
        onKeyDown={onResizeKeyDown}
      />

      <header className="messenger-header">
        <div className="messenger-header-main">
          <div className="messenger-peer">
            <div className="messenger-avatar-wrap">
              {spriteUrl ? (
                <img
                  src={spriteUrl}
                  alt={characterDisplayName}
                  className="messenger-avatar-img"
                />
              ) : (
                <span className="messenger-avatar-fallback" aria-hidden="true">
                  {shortKanji}
                </span>
              )}
              <span className="messenger-online-dot" aria-hidden="true" />
            </div>
            <div className="messenger-peer-info">
              <h2 className="messenger-peer-name">{characterDisplayName}</h2>
              <p className="messenger-peer-status" role="status" aria-live="polite">
                {statusLabel}
              </p>
            </div>
          </div>

          <div className="messenger-header-actions">
            {onToggleMute && (
              <button
                type="button"
                className="messenger-icon-btn"
                aria-pressed={isMuted}
                title={isMuted ? 'Bật lại âm thanh giọng nói' : 'Tắt âm thanh giọng nói'}
                onClick={onToggleMute}
              >
                {isMuted ? 'Âm thanh: TẮT' : 'Âm thanh: BẬT'}
              </button>
            )}
            <button
              type="button"
              className={`messenger-icon-btn ${viewMode === 'journal' ? 'messenger-icon-btn--active' : ''}`}
              aria-pressed={viewMode === 'journal'}
              title="Xem nhanh nhật ký theo ngày ngay trong khung chat"
              onClick={() => {
                setExpandedOverrides({});
                setViewMode((prev) => (prev === 'chat' ? 'journal' : 'chat'));
              }}
            >
              Nhật ký
            </button>
            {onNewConversation && (
              <button
                type="button"
                className="messenger-icon-btn"
                title="Bắt đầu cuộc hội thoại mới"
                onClick={() => {
                  setViewMode('chat');
                  onNewConversation();
                }}
              >
                + Mới
              </button>
            )}
            {onCollapseChat && (
              <button
                type="button"
                className="messenger-icon-btn messenger-collapse-btn"
                aria-label="Thu gọn khung chat"
                title="Thu gọn khung chat để đưa nhân vật ra giữa"
                onClick={onCollapseChat}
              >
                »
              </button>
            )}
          </div>
        </div>

        {latencyLabel && (
          <div className="messenger-header-sub">
            <span
              className="vn-latency-pill"
              data-testid="latency-pill"
              title="Độ trễ phản hồi (NFR-03)"
            >
              {latencyLabel}
            </span>
          </div>
        )}
      </header>

      {viewMode === 'journal' ? (
        <div className="messenger-inchat-journal" aria-label="Nhật ký nhanh trong khung chat">
          <div className="messenger-inchat-journal-bar">
            <button
              type="button"
              className="messenger-icon-btn"
              onClick={() => setViewMode('chat')}
            >
              ← Quay lại chat
            </button>
            <input
              type="search"
              className="settings-input messenger-inchat-search"
              aria-label="Tìm nhanh trong nhật ký"
              placeholder="Tìm tiếng Việt / Nhật…"
              value={journalQuery}
              onChange={(e) => setJournalQuery(e.target.value)}
            />
            {onOpenFullJournal && (
              <button
                type="button"
                className="messenger-icon-btn"
                title="Mở tab Nhật ký toàn màn hình"
                onClick={onOpenFullJournal}
              >
                Mở rộng
              </button>
            )}
          </div>

          <div ref={threadRef} className="messenger-thread" role="log" aria-label="Nhật ký hội thoại thu gọn">
            {journalDayGroups.length === 0 ? (
              <div className="messenger-empty-state">
                <p className="messenger-empty-hint">
                  {normalizedJournalQuery
                    ? `Không tìm thấy kết quả khớp "${journalQuery.trim()}".`
                    : `Chưa có nhật ký nào cho ${characterDisplayName}.`}
                </p>
              </div>
            ) : (
              journalDayGroups.map((group) => {
                const defaultExpanded = Boolean(normalizedJournalQuery);
                const isExpanded = expandedOverrides[group.dateKey] ?? defaultExpanded;
                return (
                  <div key={group.dateKey} className="journal-day-group">
                    <button
                      type="button"
                      className="journal-day-toggle journal-day-pill"
                      aria-expanded={isExpanded}
                      onClick={() => toggleJournalDay(group.dateKey, defaultExpanded)}
                    >
                      <span className="journal-day-title">{group.label}</span>
                      <span className="journal-day-meta">
                        {group.messageCount} tin · {isExpanded ? '▾' : '▸'}
                      </span>
                    </button>
                    {isExpanded && (
                      <div className="journal-day-items">
                        {group.entries.map((entry) => (
                          <ChatBubble
                            key={entry.id}
                            entry={entry}
                            characterName={characterDisplayName}
                            characterId={characterId}
                            avatarUrl={spriteUrl}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div
          ref={threadRef}
          className="messenger-thread"
          role="log"
          aria-label="Luồng tin nhắn"
          onScroll={handleThreadScroll}
        >
          {chronologicalMessages.length === 0 ? (
            <div className="messenger-empty-state">
              <p className="messenger-empty-greeting">{dialogueVi}</p>
              <p className="messenger-empty-hint">
                Nhắn tin bên dưới hoặc bật Micro tự động ở thanh dưới chân {shortName} nhé!
              </p>
            </div>
          ) : (
            chronologicalMessages.map((entry) => (
              <ChatBubble
                key={entry.id}
                entry={entry}
                characterName={characterDisplayName}
                characterId={characterId}
                avatarUrl={spriteUrl}
              />
            ))
          )}

          {isThinking && (
            <div
              className="chat-bubble-row chat-bubble-row--assistant"
              data-testid="messenger-typing-indicator"
              role="status"
              aria-label={`${shortName} đang suy nghĩ`}
            >
              <div className="chat-bubble-avatar" aria-hidden="true">
                {spriteUrl ? (
                  <img src={spriteUrl} alt="" className="chat-bubble-avatar-img" />
                ) : (
                  <span className="chat-bubble-avatar-fallback">{shortKanji}</span>
                )}
              </div>
              <div className="chat-bubble chat-bubble--assistant chat-bubble--typing">
                <span className="typing-dots" aria-hidden="true">
                  <span className="typing-dot" />
                  <span className="typing-dot" />
                  <span className="typing-dot" />
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {(voiceError || missingKeyError) && (
        <div className="messenger-alerts">
          {voiceError && (
            <div className="vn-missing-key-banner" role="alert">
              <span>{voiceError}</span>
            </div>
          )}
          {missingKeyError && (
            <div className="vn-missing-key-banner" role="alert">
              <span>{missingKeyError}</span>
              <button type="button" className="overlay-btn" onClick={onOpenSettings}>
                Mở Cài đặt API Key
              </button>
            </div>
          )}
        </div>
      )}

      <form className="messenger-composer messenger-composer--single-row" onSubmit={handleSubmit}>
        <input
          type="text"
          className="composer-input"
          value={draftText}
          disabled={isThinking}
          onChange={(e) => setDraftText(e.target.value)}
          placeholder={
            isThinking
              ? `${shortName} đang trả lời…`
              : `Nhắn tin với ${shortName}…`
          }
          aria-label={`Nhập tin nhắn cho ${characterDisplayName}`}
        />
        <button
          type="submit"
          className="messenger-send-circle-btn"
          aria-label="Gửi"
          title="Gửi tin nhắn"
          disabled={isThinking || draftText.trim().length === 0}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M22 2 11 13" />
            <path d="m22 2-7 20-4-9-9-4Z" />
          </svg>
        </button>
      </form>
    </aside>
  );
};
