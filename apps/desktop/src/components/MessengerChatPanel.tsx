import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLatencyBadge,
  resolveCharacterShortKanji,
  resolveCharacterShortName,
} from '../lib/characterDisplay';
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
  handsFreeEnabled?: boolean;
  voiceState?: VoicePipelineState;
  micLevel?: number;
  voiceError?: string | null;
  lastTurnLatency?: TurnLatencyMetrics | null;
  missingKeyError: string | null;
  history: DialogueHistoryEntry[];
  onSendMessage: (text: string) => void;
  onToggleHandsFree?: () => void;
  onToggleMute?: () => void;
  onNewConversation?: () => void;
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
  handsFreeEnabled = false,
  voiceState = 'off',
  micLevel = 0,
  voiceError = null,
  lastTurnLatency = null,
  missingKeyError,
  history,
  onSendMessage,
  onToggleHandsFree,
  onToggleMute,
  onNewConversation,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [draftText, setDraftText] = useState('');
  const threadRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);

  const shortName = resolveCharacterShortName(characterDisplayName);
  const shortKanji = resolveCharacterShortKanji(characterId, characterDisplayName);
  const statusLabel = resolveMessengerStatus(voiceState, isThinking, isSpeakingAudio);
  const latencyLabel = formatLatencyBadge(lastTurnLatency);
  const ringScale = 1 + Math.min(0.35, micLevel * 0.35);

  // `history` from useSidecarSession is newest-first; reverse for natural top->bottom chat order.
  const chronologicalMessages = useMemo(() => [...history].reverse(), [history]);

  const handleThreadScroll = () => {
    const el = threadRef.current;
    if (!el) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceFromBottom <= 72;
  };

  useEffect(() => {
    const el = threadRef.current;
    if (!el || !isNearBottomRef.current) {
      return;
    }
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [chronologicalMessages.length, isThinking]);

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
    isNearBottomRef.current = true;
    onSendMessage(trimmed);
    setDraftText('');
  };

  return (
    <aside className="messenger-panel" aria-label={`Khung nhắn tin với ${characterDisplayName}`}>
      <header className="messenger-header">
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
          {latencyLabel && (
            <span
              className="vn-latency-pill"
              data-testid="latency-pill"
              title="Độ trễ phản hồi (NFR-03)"
            >
              {latencyLabel}
            </span>
          )}
          {onToggleMute && (
            <button
              type="button"
              className="messenger-icon-btn"
              aria-pressed={isMuted}
              onClick={onToggleMute}
            >
              {isMuted ? 'Âm thanh: TẮT' : 'Âm thanh: BẬT'}
            </button>
          )}
          {onNewConversation && (
            <button
              type="button"
              className="messenger-icon-btn"
              title="Bắt đầu cuộc hội thoại mới"
              onClick={onNewConversation}
            >
              + Mới
            </button>
          )}
        </div>
      </header>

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
              Nhắn tin hoặc bật Micro tự động để trò chuyện cùng {shortName} nhé!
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

      <form className="messenger-composer" onSubmit={handleSubmit}>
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
        <div className="messenger-composer-actions">
          <button
            type="button"
            className={`ptt-btn handsfree-btn ${handsFreeEnabled ? 'handsfree-btn--active' : ''} ${
              voiceState === 'hearing_speech' ? 'handsfree-btn--hearing' : ''
            }`}
            aria-pressed={handsFreeEnabled}
            title="Micro tự động lắng nghe khi bạn nói (không cần giữ nút). Bấm để tắt hoặc bật."
            style={
              handsFreeEnabled
                ? ({ '--mic-ring-scale': String(ringScale) } as React.CSSProperties)
                : undefined
            }
            onClick={() => {
              if (onToggleHandsFree) {
                onToggleHandsFree();
              } else {
                onPlaceholderAction('Micro tự động chưa sẵn sàng.');
              }
            }}
          >
            {handsFreeEnabled ? 'Micro tự động: BẬT' : 'Micro tự động: TẮT'}
          </button>
          <button
            type="submit"
            className="send-btn"
            disabled={isThinking || draftText.trim().length === 0}
          >
            Gửi
          </button>
        </div>
      </form>
    </aside>
  );
};
