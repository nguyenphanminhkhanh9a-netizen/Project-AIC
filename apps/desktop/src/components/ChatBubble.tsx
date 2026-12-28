import React, { useEffect, useRef, useState } from 'react';
import { resolveCharacterShortKanji } from '../lib/characterDisplay';
import type { DialogueHistoryEntry } from '../lib/types';

export interface ChatBubbleProps {
  entry: DialogueHistoryEntry;
  characterName: string;
  characterId?: string;
  avatarUrl?: string | null;
  isFirstInGroup?: boolean;
  isLastInGroup?: boolean;
}

export const ChatBubble: React.FC<ChatBubbleProps> = ({
  entry,
  characterName,
  characterId,
  avatarUrl = null,
  isFirstInGroup = true,
  isLastInGroup = true,
}) => {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const isUser = entry.role === 'user';
  const shortKanji = resolveCharacterShortKanji(characterId, characterName);
  const showJapanese = !isUser && Boolean(entry.textJa) && entry.textJa !== entry.textVi;
  const showVoiceBadge = isUser && entry.emotionLabel === 'Giọng nói';
  const showEmotionBadge = !isUser && Boolean(entry.emotionLabel) && entry.emotionLabel !== entry.speaker;

  const handleCopy = () => {
    try {
      const clipboard = navigator?.clipboard;
      if (clipboard && typeof clipboard.writeText === 'function') {
        void clipboard.writeText(entry.textVi).catch(() => {});
      }
    } catch {
      // Ignore clipboard failures in restricted environments
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1600);
  };

  return (
    <article
      className={`chat-bubble-row ${isUser ? 'chat-bubble-row--user' : 'chat-bubble-row--assistant'} ${
        isFirstInGroup ? 'chat-bubble-row--group-start' : 'chat-bubble-row--grouped'
      } ${isLastInGroup ? 'chat-bubble-row--group-end' : 'chat-bubble-row--group-mid'}`}
      data-role={isUser ? 'user' : 'assistant'}
      tabIndex={showJapanese ? 0 : undefined}
    >
      {!isUser &&
        (isLastInGroup ? (
          <div className="chat-bubble-avatar" aria-hidden="true">
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt=""
                className="chat-bubble-avatar-img"
              />
            ) : (
              <span className="chat-bubble-avatar-fallback">{shortKanji}</span>
            )}
          </div>
        ) : (
          <div className="chat-bubble-avatar-spacer" aria-hidden="true" />
        ))}

      <div className={`chat-bubble-content ${isUser ? 'chat-bubble-content--user' : 'chat-bubble-content--assistant'}`}>
        <div className={`chat-bubble ${isUser ? 'chat-bubble--user' : 'chat-bubble--assistant'}`}>
          <p className="chat-bubble-text-vi">{entry.textVi}</p>
          {showJapanese && <p className="chat-bubble-text-ja">{entry.textJa}</p>}
        </div>

        {isLastInGroup && (
          <div className={`chat-bubble-meta ${isUser ? 'chat-bubble-meta--user' : 'chat-bubble-meta--assistant'}`}>
            {showVoiceBadge && <span className="chat-bubble-tag">Giọng nói</span>}
            {showEmotionBadge && <span className="chat-bubble-tag">{entry.emotionLabel}</span>}
            <span className="history-time">{entry.timestamp}</span>
            {!isUser && (
              <button
                type="button"
                className="chat-copy-btn"
                aria-label="Sao chép tin nhắn"
                onClick={handleCopy}
              >
                {copied ? 'Đã chép' : 'Sao chép'}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
};
