import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLatencyBadge,
  resolveCharacterShortKanji,
  resolveCharacterShortName,
} from '../lib/characterDisplay';
import {
  buildConversationSessionGroups,
  formatEntryDayLabelVi,
  getEntryLocalDateKey,
} from '../lib/journalGrouping';
import type {
  ConversationSummary,
  DialogueHistoryEntry,
  LlmLane,
  TurnLatencyMetrics,
  VoicePipelineState,
} from '../lib/types';
import { ChatBubble } from './ChatBubble';
import { IconVolume, IconX } from './Icons';

export interface MessengerChatPanelProps {
  characterId?: string;
  characterDisplayName: string;
  spriteUrl?: string | null;
  avatarUrl?: string | null;
  dialogueVi: string;
  isThinking: boolean;
  thinkingLane?: LlmLane | null;
  isSpeakingAudio?: boolean;
  isMuted?: boolean;
  voiceState?: VoicePipelineState;
  voiceError?: string | null;
  lastTurnLatency?: TurnLatencyMetrics | null;
  missingKeyError: string | null;
  history: DialogueHistoryEntry[];
  journalEntries?: DialogueHistoryEntry[];
  conversations?: ConversationSummary[];
  activeConversationId?: string;
  onSendMessage: (text: string) => void;
  onCancelTurn?: () => void;
  onToggleMute?: () => void;
  onNewConversation?: () => void;
  onSelectConversation?: (conversationId: string) => void | Promise<void>;
  onDeleteConversation?: (conversationId: string) => void | Promise<unknown>;
  onCollapseChat?: () => void;
  onResizeStart?: (event: React.PointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  onOpenSettings: () => void;
  onPlaceholderAction: (message: string) => void;
}

function resolveMessengerStatus(
  voiceState: VoicePipelineState,
  isThinking: boolean,
  isSpeakingAudio: boolean,
  thinkingLane: LlmLane | null,
): string {
  if (voiceState === 'hearing_speech') {
    return 'Đang nghe bạn nói…';
  }
  if (voiceState === 'transcribing') {
    return 'Đang nhận diện giọng nói…';
  }
  if (isThinking) {
    return thinkingLane === 'deep' ? 'Đang suy nghĩ kỹ hơn…' : 'Đang suy nghĩ…';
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
  avatarUrl = null,
  dialogueVi,
  isThinking,
  thinkingLane = null,
  isSpeakingAudio = false,
  isMuted = false,
  voiceState = 'off',
  voiceError = null,
  lastTurnLatency = null,
  missingKeyError,
  history,
  journalEntries,
  conversations = [],
  activeConversationId = '',
  onSendMessage,
  onCancelTurn,
  onToggleMute,
  onNewConversation,
  onSelectConversation,
  onDeleteConversation,
  onCollapseChat,
  onResizeStart,
  onResizeKeyDown,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [draftText, setDraftText] = useState('');
  const [viewMode, setViewMode] = useState<'chat' | 'history'>('chat');
  const [historyQuery, setHistoryQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const isNearBottomRef = useRef(true);

  const shortName = resolveCharacterShortName(characterDisplayName);
  const shortKanji = resolveCharacterShortKanji(characterId, characterDisplayName);
  const effectiveAvatarUrl = avatarUrl ?? spriteUrl;
  const statusLabel =
    viewMode === 'history'
      ? 'Chọn phiên để mở & chat tiếp'
      : resolveMessengerStatus(voiceState, isThinking, isSpeakingAudio, thinkingLane);
  const latencyLabel = formatLatencyBadge(lastTurnLatency);

  // Reset to chat view when switching characters
  useEffect(() => {
    setViewMode('chat');
    setHistoryQuery('');
    setConfirmDeleteId(null);
  }, [characterId]);

  // Clear delete confirmation when leaving history view
  useEffect(() => {
    if (viewMode !== 'history') {
      setConfirmDeleteId(null);
    }
  }, [viewMode]);

  // `history` from useSidecarSession is newest-first; reverse for natural top->bottom chat order.
  const chronologicalMessages = useMemo(() => [...history].reverse(), [history]);

  const effectiveJournalEntries =
    journalEntries && journalEntries.length > 0 ? journalEntries : history;
  const normalizedHistoryQuery = historyQuery.trim().toLowerCase();

  const allSessionDayGroups = useMemo(
    () =>
      buildConversationSessionGroups(
        conversations,
        effectiveJournalEntries,
        activeConversationId,
      ),
    [conversations, effectiveJournalEntries, activeConversationId],
  );

  const totalSessionCount = useMemo(
    () => allSessionDayGroups.reduce((sum, group) => sum + group.sessions.length, 0),
    [allSessionDayGroups],
  );

  const sessionDayGroups = useMemo(() => {
    if (!normalizedHistoryQuery) {
      return allSessionDayGroups;
    }
    return allSessionDayGroups
      .map((group) => ({
        ...group,
        sessions: group.sessions.filter((session) => {
          if (
            session.title.toLowerCase().includes(normalizedHistoryQuery) ||
            session.lastMessagePreview.toLowerCase().includes(normalizedHistoryQuery)
          ) {
            return true;
          }
          return session.entries.some((entry) =>
            [entry.textVi, entry.textJa, entry.emotionLabel, entry.speaker].some((item) =>
              item.toLowerCase().includes(normalizedHistoryQuery),
            ),
          );
        }),
      }))
      .filter((group) => group.sessions.length > 0);
  }, [allSessionDayGroups, normalizedHistoryQuery]);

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

  const focusComposerInput = () => {
    window.setTimeout(() => {
      composerInputRef.current?.focus();
    }, 0);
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
        <div className="messenger-header-top">
          <div className="messenger-peer">
            <div className="messenger-avatar-wrap">
              {effectiveAvatarUrl ? (
                <img
                  src={effectiveAvatarUrl}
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
              <p
                className="messenger-peer-status"
                role="status"
                aria-live="polite"
                data-latency={latencyLabel ?? undefined}
                title={latencyLabel ? `Độ trễ phản hồi (NFR-03): ${latencyLabel}` : undefined}
              >
                {statusLabel}
              </p>
            </div>
          </div>

          {onCollapseChat && (
            <button
              type="button"
              className="messenger-collapse-btn"
              aria-label="Thu gọn khung chat"
              title="Thu gọn khung chat để đưa nhân vật ra giữa"
              onClick={onCollapseChat}
            >
              <span>Thu gọn</span>
              <span aria-hidden="true">›</span>
            </button>
          )}
        </div>

        <div className="messenger-header-toolbar">
          {onToggleMute && (
            <button
              type="button"
              className={`messenger-tool-btn ${!isMuted ? 'is-on' : ''}`}
              aria-pressed={isMuted}
              title={isMuted ? 'Bật lại âm thanh giọng nói' : 'Tắt âm thanh giọng nói'}
              onClick={onToggleMute}
            >
              <IconVolume size={13} />
              <span>{isMuted ? 'Giọng: Tắt' : 'Giọng: Bật'}</span>
            </button>
          )}
          <button
            type="button"
            className={`messenger-tool-btn ${viewMode === 'history' ? 'messenger-tool-btn--active' : ''}`}
            aria-pressed={viewMode === 'history'}
            title="Xem lịch sử các phiên trò chuyện theo ngày"
            onClick={() => {
              setViewMode((prev) => (prev === 'chat' ? 'history' : 'chat'));
            }}
          >
            Lịch sử
          </button>
          {onNewConversation && (
            <button
              type="button"
              className="messenger-tool-btn"
              title="Bắt đầu cuộc hội thoại mới"
              onClick={() => {
                setViewMode('chat');
                onNewConversation();
                focusComposerInput();
              }}
            >
              + Mới
            </button>
          )}
          {viewMode === 'history' && (
            <span className="messenger-history-count">
              {totalSessionCount} phiên đã lưu
            </span>
          )}
        </div>
      </header>

      {viewMode === 'history' ? (
        <div className="messenger-inchat-journal" aria-label="Lịch sử phiên trò chuyện">
          <div className="messenger-inchat-journal-bar">
            <button
              type="button"
              className="messenger-icon-btn"
              onClick={() => setViewMode('chat')}
            >
              ← Quay lại chat
            </button>
            <div className="messenger-inchat-search-wrap">
              <svg
                className="messenger-inchat-search-icon"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                type="search"
                className="messenger-inchat-search"
                aria-label="Tìm kiếm phiên trò chuyện"
                placeholder="Tìm cuộc trò chuyện…"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
              />
              {historyQuery.length > 0 ? (
                <button
                  type="button"
                  className="messenger-inchat-search-clear"
                  aria-label="Xoá từ khoá tìm kiếm"
                  onClick={() => setHistoryQuery('')}
                >
                  <IconX size={12} />
                </button>
              ) : (
                <span className="messenger-inchat-search-hint" aria-hidden="true">
                  VI / JP
                </span>
              )}
            </div>
          </div>

          <div ref={threadRef} className="messenger-thread" role="region" aria-label="Danh sách phiên trò chuyện theo ngày">
            {sessionDayGroups.length === 0 ? (
              <div className="messenger-empty-state">
                <p className="messenger-empty-hint">
                  {normalizedHistoryQuery
                    ? `Không tìm thấy phiên nào khớp "${historyQuery.trim()}".`
                    : `Chưa có phiên trò chuyện nào cho ${characterDisplayName}.`}
                </p>
              </div>
            ) : (
              sessionDayGroups.map((group) => {
                const [primaryDayLabel, secondaryDayDate] = group.label.split(' · ');
                return (
                <div key={group.dateKey} className="messenger-history-day-group">
                  <div className="messenger-history-day-header">
                    <span className="bh-history-day-bar" aria-hidden="true" />
                    <span className="messenger-history-day-label">{primaryDayLabel}</span>
                    {secondaryDayDate && (
                      <span className="bh-history-day-date">{secondaryDayDate}</span>
                    )}
                    <span className="bh-history-day-line" aria-hidden="true" />
                    <span className="messenger-history-day-count">
                      {group.sessions.length} phiên
                    </span>
                  </div>
                  <div className="messenger-history-sessions">
                    {group.sessions.map((session) => {
                      const isConfirming = confirmDeleteId === session.conversationId;
                      return (
                        <div
                          key={session.conversationId}
                          className={`messenger-session-card ${
                            session.isCurrent ? 'messenger-session-card--active' : ''
                          }`}
                        >
                          <div className="messenger-session-card-row">
                            <button
                              type="button"
                              className="messenger-session-open-btn"
                              aria-current={session.isCurrent ? 'true' : undefined}
                              onClick={() => {
                                setConfirmDeleteId(null);
                                void onSelectConversation?.(session.conversationId);
                                setViewMode('chat');
                              }}
                            >
                              <div className="messenger-session-card-top">
                                <span className="messenger-session-title">{session.title}</span>
                                {session.isCurrent ? (
                                  <span className="messenger-session-badge">
                                    <span className="bh-session-active-dot" aria-hidden="true" />
                                    <span>Đang mở</span>
                                  </span>
                                ) : (
                                  <span className="messenger-session-cta">Chat tiếp →</span>
                                )}
                              </div>
                              <p className="messenger-session-preview">{session.lastMessagePreview}</p>
                              <div className="messenger-session-meta">
                                <span>{session.messageCount} tin nhắn</span>
                                <span>{session.updatedTime}</span>
                              </div>
                            </button>
                            {onDeleteConversation && (
                              <button
                                type="button"
                                className="messenger-session-delete-btn"
                                aria-label={`Xóa phiên ${session.title}`}
                                title="Xóa phiên trò chuyện"
                                onClick={() => setConfirmDeleteId(session.conversationId)}
                              >
                                <svg
                                  width="14"
                                  height="14"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  aria-hidden="true"
                                >
                                  <path d="M3 6h18" />
                                  <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                                  <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                                </svg>
                              </button>
                            )}
                          </div>
                          {isConfirming && (
                            <div
                              className="messenger-session-confirm-bar"
                              role="region"
                              aria-label="Xác nhận xóa phiên trò chuyện"
                            >
                              <span className="messenger-session-confirm-text">Xóa phiên này?</span>
                              <div className="messenger-session-confirm-actions">
                                <button
                                  type="button"
                                  className="messenger-session-confirm-danger"
                                  onClick={() => {
                                    setConfirmDeleteId(null);
                                    void onDeleteConversation?.(session.conversationId);
                                  }}
                                >
                                  Xác nhận xóa
                                </button>
                                <button
                                  type="button"
                                  className="messenger-session-confirm-cancel"
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  Hủy
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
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
            chronologicalMessages.map((entry, idx) => {
              const dayKey = getEntryLocalDateKey(entry);
              const prevDayKey =
                idx > 0 ? getEntryLocalDateKey(chronologicalMessages[idx - 1]) : null;
              const showDivider = idx === 0 || dayKey !== prevDayKey;
              const nextEntry =
                idx < chronologicalMessages.length - 1 ? chronologicalMessages[idx + 1] : null;
              const nextHasDivider = nextEntry ? getEntryLocalDateKey(nextEntry) !== dayKey : true;
              const isFirstInGroup =
                showDivider || idx === 0 || chronologicalMessages[idx - 1].role !== entry.role;
              const isLastInGroup =
                nextHasDivider || !nextEntry || nextEntry.role !== entry.role;
              return (
                <React.Fragment key={entry.id}>
                  {showDivider && (
                    <div
                      className="chat-date-divider"
                      role="separator"
                      aria-label={formatEntryDayLabelVi(entry)}
                    >
                      <span>{formatEntryDayLabelVi(entry)}</span>
                    </div>
                  )}
                  <ChatBubble
                    entry={entry}
                    characterName={characterDisplayName}
                    characterId={characterId}
                    avatarUrl={effectiveAvatarUrl}
                    isFirstInGroup={isFirstInGroup}
                    isLastInGroup={isLastInGroup}
                  />
                </React.Fragment>
              );
            })
          )}

          {isThinking && (
            <div
              className="chat-bubble-row chat-bubble-row--assistant"
              data-testid="messenger-typing-indicator"
              role="status"
              aria-label={`${shortName} đang suy nghĩ`}
            >
              <div className="chat-bubble-avatar" aria-hidden="true">
                {effectiveAvatarUrl ? (
                  <img src={effectiveAvatarUrl} alt="" className="chat-bubble-avatar-img" />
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

      {viewMode === 'chat' && (
        <form className="messenger-composer messenger-composer--single-row" onSubmit={handleSubmit}>
          <input
            ref={composerInputRef}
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
          {isThinking || isSpeakingAudio ? (
            <button
              type="button"
              className="messenger-stop-circle-btn"
              aria-label="Dừng trả lời"
              title="Dừng Miku đang suy nghĩ hoặc đang nói"
              onClick={() => onCancelTurn?.()}
            >
              <svg
                className="bh-stop-orbit"
                width="38"
                height="38"
                viewBox="0 0 40 40"
                aria-hidden="true"
              >
                <circle
                  cx="20"
                  cy="20"
                  r="18"
                  fill="none"
                  stroke="rgba(236, 239, 244, 0.45)"
                  strokeWidth="1.3"
                  strokeDasharray="30 84"
                  strokeLinecap="round"
                />
              </svg>
              <span className="bh-stop-square" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              className="messenger-send-circle-btn"
              aria-label="Gửi"
              title="Gửi tin nhắn"
              disabled={draftText.trim().length === 0}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          )}
        </form>
      )}
    </aside>
  );
};
