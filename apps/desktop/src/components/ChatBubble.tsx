import React from 'react';
import { resolveCharacterShortKanji } from '../lib/characterDisplay';
import type { DialogueHistoryEntry } from '../lib/types';

export interface ChatBubbleProps {
  entry: DialogueHistoryEntry;
  characterName: string;
  characterId?: string;
  avatarUrl?: string | null;
}

export const ChatBubble: React.FC<ChatBubbleProps> = ({
  entry,
  characterName,
  characterId,
  avatarUrl = null,
}) => {
  const isUser = entry.role === 'user';
  const shortKanji = resolveCharacterShortKanji(characterId, characterName);
  const showJapanese = !isUser && Boolean(entry.textJa) && entry.textJa !== entry.textVi;
  const showVoiceBadge = isUser && entry.emotionLabel === 'Giọng nói';
  const showEmotionBadge = !isUser && Boolean(entry.emotionLabel) && entry.emotionLabel !== entry.speaker;

  return (
    <article
      className={`chat-bubble-row ${isUser ? 'chat-bubble-row--user' : 'chat-bubble-row--assistant'}`}
      data-role={isUser ? 'user' : 'assistant'}
      tabIndex={showJapanese ? 0 : undefined}
    >
      {!isUser && (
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
      )}

      <div className={`chat-bubble-content ${isUser ? 'chat-bubble-content--user' : 'chat-bubble-content--assistant'}`}>
        <div className={`chat-bubble ${isUser ? 'chat-bubble--user' : 'chat-bubble--assistant'}`}>
          <p className="chat-bubble-text-vi">{entry.textVi}</p>
          {showJapanese && <p className="chat-bubble-text-ja">{entry.textJa}</p>}
        </div>

        <div className={`chat-bubble-meta ${isUser ? 'chat-bubble-meta--user' : 'chat-bubble-meta--assistant'}`}>
          {showVoiceBadge && <span className="chat-bubble-tag">Giọng nói</span>}
          {showEmotionBadge && <span className="chat-bubble-tag">{entry.emotionLabel}</span>}
          <span className="history-time">{entry.timestamp}</span>
        </div>
      </div>
    </article>
  );
};
