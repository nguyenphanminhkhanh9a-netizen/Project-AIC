import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveCharacterShortKanji, resolveCharacterShortName } from '../lib/characterDisplay';
import type { StageDialogueStyle } from '../lib/stageAppearance';
import type { DialogueHistoryEntry, LlmLane, VoicePipelineState } from '../lib/types';
import { IconKeyboard, IconMic, IconMicOff, IconX } from './Icons';

export interface StageSubtitleStripProps {
  characterDisplayName: string;
  emotionLabel: string;
  dialogueVi: string;
  dialogueJa?: string;
  lastUserMessage?: string | null;
  isSpeakingAudio?: boolean;
  isThinking?: boolean;
  thinkingLane?: LlmLane | null;
  handsFreeEnabled?: boolean;
  isSystemMicMuted?: boolean;
  voiceState?: VoicePipelineState;
  micLevel?: number;
  voiceError?: string | null;
  missingKeyError?: string | null;
  chatCollapsed?: boolean;
  dialogueStyle?: StageDialogueStyle;
  avatarUrl?: string | null;
  recentMessages?: DialogueHistoryEntry[];
  onOpenChat?: () => void;
  onSendMessage?: (text: string) => void;
  onToggleHandsFree?: () => void;
  onCancelTurn?: () => void;
  onOpenSettings?: () => void;
  onPlaceholderAction?: (message: string) => void;
}

const WAVE_HEIGHTS = [4, 10, 7, 12, 5];
const MORPH_PULSE_DURATION_MS = 2400;

function resolveCompanionStatus(
  voiceState: VoicePipelineState,
  isThinking: boolean,
  isSpeakingAudio: boolean,
  thinkingLane: LlmLane | null,
): string | null {
  if (voiceState === 'hearing_speech') {
    return 'Đang nghe bạn nói…';
  }
  if (voiceState === 'transcribing') {
    return 'Đang nhận diện…';
  }
  if (isThinking) {
    return thinkingLane === 'deep' ? 'Đang suy nghĩ kỹ hơn…' : 'Đang suy nghĩ…';
  }
  if (isSpeakingAudio) {
    return 'Đang nói…';
  }
  return null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return target.isContentEditable;
}

export const StageSubtitleStrip: React.FC<StageSubtitleStripProps> = ({
  characterDisplayName,
  emotionLabel,
  dialogueVi,
  dialogueJa = '',
  lastUserMessage = null,
  isSpeakingAudio = false,
  isThinking = false,
  thinkingLane = null,
  handsFreeEnabled = false,
  isSystemMicMuted = false,
  voiceState = 'off',
  micLevel = 0,
  voiceError = null,
  missingKeyError = null,
  chatCollapsed = false,
  dialogueStyle = 'capsule_pill',
  avatarUrl = null,
  recentMessages = [],
  onOpenChat,
  onSendMessage,
  onToggleHandsFree,
  onCancelTurn,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [filmDraft, setFilmDraft] = useState('');
  const [textExpanded, setTextExpanded] = useState(false);
  const [isPulsing, setIsPulsing] = useState(false);

  const pulseTimerRef = useRef<number | null>(null);
  const prevHandsFreeRef = useRef<boolean | null>(null);
  const textExpandedRef = useRef(textExpanded);
  const quickInputRef = useRef<HTMLInputElement | null>(null);

  textExpandedRef.current = textExpanded;

  const shortName = resolveCharacterShortName(characterDisplayName);
  const shortKanji = resolveCharacterShortKanji(undefined, characterDisplayName);
  const waveActive = isSpeakingAudio || voiceState === 'hearing_speech';
  const statusText = resolveCompanionStatus(voiceState, isThinking, isSpeakingAudio, thinkingLane);
  const ringScale = 1 + Math.min(0.35, micLevel * 0.35);

  const isLongDialogue = (text: string, threshold = 135, maxLines = 3) =>
    text.trim().length > threshold || text.split('\n').length > maxLines;

  const isSingleLineCapsule =
    !isThinking && dialogueVi.trim().length < 56 && !dialogueVi.includes('\n');

  const streamEntries = useMemo<DialogueHistoryEntry[]>(() => {
    if (recentMessages && recentMessages.length > 0) {
      return [...recentMessages.slice(0, 4)].reverse();
    }
    const synthetic: DialogueHistoryEntry[] = [];
    if (lastUserMessage) {
      synthetic.push({
        id: 'stream-user-fallback',
        timestamp: '',
        role: 'user',
        speaker: 'Bạn',
        textJa: lastUserMessage,
        textVi: lastUserMessage,
        emotionLabel: '',
      });
    }
    if (dialogueVi) {
      synthetic.push({
        id: 'stream-assistant-fallback',
        timestamp: '',
        role: 'assistant',
        speaker: characterDisplayName,
        textJa: dialogueJa,
        textVi: dialogueVi,
        emotionLabel,
      });
    }
    return synthetic;
  }, [recentMessages, lastUserMessage, dialogueVi, dialogueJa, emotionLabel, characterDisplayName]);

  const latestAssistantStreamIdx = useMemo(() => {
    for (let i = streamEntries.length - 1; i >= 0; i -= 1) {
      if (streamEntries[i].role !== 'user') {
        return i;
      }
    }
    return -1;
  }, [streamEntries]);

  const renderStageAvatar = (sizePx: 16 | 18 | 20) => (
    <span
      className={`bh-stage-avatar bh-stage-avatar--${sizePx}`}
      aria-hidden="true"
    >
      {avatarUrl ? (
        <img src={avatarUrl} alt="" className="bh-stage-avatar-img" />
      ) : (
        <span className="bh-stage-avatar-fallback">{shortKanji}</span>
      )}
    </span>
  );

  const renderThinkingDots = () => (
    <>
      <span className="bh-think-dots" aria-hidden="true">
        <span className="bh-think-dot" />
        <span className="bh-think-dot" />
        <span className="bh-think-dot" />
      </span>
      <span className="sr-only" role="status" aria-live="polite">
        {statusText ?? 'Đang suy nghĩ…'}
      </span>
    </>
  );

  const renderWaveform = () => (
    <div
      className={`waveform stage-subtitle-wave ${waveActive ? 'waveform--speaking' : ''}`}
      data-testid="speaking-waveform"
      aria-hidden="true"
    >
      {WAVE_HEIGHTS.map((height, idx) => (
        <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
      ))}
    </div>
  );

  const cancelPulse = useCallback(() => {
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = null;
    }
    setIsPulsing(false);
  }, []);

  const triggerPulse = useCallback(() => {
    cancelPulse();
    setIsPulsing(true);
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setIsPulsing(false);
    }, MORPH_PULSE_DURATION_MS);
  }, [cancelPulse]);

  useEffect(() => {
    const prev = prevHandsFreeRef.current;
    prevHandsFreeRef.current = handsFreeEnabled;

    if (!chatCollapsed || !handsFreeEnabled || isSystemMicMuted || textExpandedRef.current) {
      cancelPulse();
      return;
    }

    if (prev === null || prev === false) {
      triggerPulse();
    }
  }, [chatCollapsed, handsFreeEnabled, isSystemMicMuted, cancelPulse, triggerPulse]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!chatCollapsed) {
      setTextExpanded(false);
    }
  }, [chatCollapsed]);

  useEffect(() => {
    if (textExpanded) {
      quickInputRef.current?.focus();
    }
  }, [textExpanded]);

  useEffect(() => {
    if (!chatCollapsed) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (textExpanded) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setTextExpanded(false);
        }
        return;
      }
      if (
        event.key === '/' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        document.querySelector('[aria-modal="true"]') === null &&
        !isEditableTarget(event.target)
      ) {
        event.preventDefault();
        cancelPulse();
        setTextExpanded(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [chatCollapsed, textExpanded, cancelPulse]);

  const handleFilmSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = filmDraft.trim();
    if (!trimmed || isThinking) {
      return;
    }
    if (onSendMessage) {
      onSendMessage(trimmed);
      setFilmDraft('');
    } else if (onPlaceholderAction) {
      onPlaceholderAction('Chưa kết nối phiên trò chuyện.');
    }
  };

  const handleMicClick = () => {
    if (onToggleHandsFree) {
      onToggleHandsFree();
    } else if (onPlaceholderAction) {
      onPlaceholderAction('Micro tự động chưa sẵn sàng.');
    }
  };

  const isOsMutedActive = handsFreeEnabled && isSystemMicMuted;
  const morphState = !handsFreeEnabled
    ? 'off'
    : textExpanded
      ? 'compact'
      : isPulsing && !isOsMutedActive
        ? 'pulse'
        : 'rest';

  return (
    <div
      className={`stage-subtitle-strip bh-film-stage ${waveActive ? 'stage-subtitle-strip--active' : ''} ${
        chatCollapsed ? 'bh-film-stage--full' : 'bh-film-stage--chat-open'
      }`}
      aria-label="Phụ đề sân khấu"
    >
      {chatCollapsed && (voiceError || missingKeyError) && (
        <div className="stage-collapsed-alerts">
          {voiceError && (
            <div className="vn-missing-key-banner" role="alert">
              <span>{voiceError}</span>
            </div>
          )}
          {missingKeyError && (
            <div className="vn-missing-key-banner" role="alert">
              <span>{missingKeyError}</span>
              {onOpenSettings && (
                <button type="button" className="overlay-btn" onClick={onOpenSettings}>
                  Mở Cài đặt API Key
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Stage Dialogue: 3 selectable styles when chat collapsed; original borderless 2-line strip when chat open */}
      {!chatCollapsed ? (
        <div className="bh-sub-block">
          <div className="stage-subtitle-meta bh-sub-state">
            {renderWaveform()}
            <span className="stage-subtitle-speaker">{shortName}</span>
            <span className="bh-sub-dot" aria-hidden="true">·</span>
            <span className="stage-subtitle-emotion">{emotionLabel}</span>
            {statusText && (
              <>
                <span className="bh-sub-dot" aria-hidden="true">·</span>
                <span className="stage-subtitle-status" role="status" aria-live="polite">
                  {statusText}
                </span>
              </>
            )}
          </div>

          <p className="stage-subtitle-text bh-sub-her">{dialogueVi}</p>
        </div>
      ) : dialogueStyle === 'glass_card' ? (
        (() => {
          const showJa =
            Boolean(dialogueJa && dialogueJa.trim().length > 0 && dialogueJa !== dialogueVi);
          const showGlassSeeMore = isLongDialogue(dialogueVi, 135, 3) && Boolean(onOpenChat);
          return (
            <div className="bh-glass-card" data-dialogue-style="glass_card">
              <div className="bh-glass-head">
                <div className="bh-glass-identity">
                  {renderStageAvatar(20)}
                  <span className="stage-subtitle-speaker bh-stage-name">{shortName}</span>
                  <span className="bh-sub-dot" aria-hidden="true">·</span>
                  <span className="stage-subtitle-emotion bh-stage-emotion">{emotionLabel}</span>
                  {renderWaveform()}
                </div>
                {voiceState === 'hearing_speech' ? (
                  <span className="bh-stage-hearing-tag">
                    <span className="bh-stage-hearing-dot" aria-hidden="true" />
                    Đang nghe…
                  </span>
                ) : lastUserMessage ? (
                  <span className="bh-glass-user-echo">Bạn: {lastUserMessage}</span>
                ) : null}
              </div>
              <div className="bh-glass-body">
                {isThinking ? (
                  renderThinkingDots()
                ) : (
                  <p className="stage-subtitle-text bh-glass-text">{dialogueVi}</p>
                )}
              </div>
              {!isThinking && (showJa || showGlassSeeMore) && (
                <div className="bh-glass-footer">
                  {showJa ? (
                    <span className="bh-stage-ja-line" lang="ja">{dialogueJa}</span>
                  ) : (
                    <span />
                  )}
                  {showGlassSeeMore && (
                    <button
                      type="button"
                      className="bh-stage-expand-btn"
                      onClick={onOpenChat}
                    >
                      Xem thêm ›
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })()
      ) : dialogueStyle === 'live_stream' ? (
        <div className="bh-live-stream-dock" data-dialogue-style="live_stream">
          {streamEntries.map((item, idx) => {
            const distFromEnd = streamEntries.length - 1 - idx;
            const depthClass =
              distFromEnd <= 1
                ? 'bh-stream-depth--0'
                : distFromEnd === 2
                  ? 'bh-stream-depth--2'
                  : 'bh-stream-depth--3';
            const isUser = item.role === 'user';
            if (isUser) {
              return (
                <div
                  key={item.id}
                  className={`bh-stream-bubble bh-stream-bubble--user ${depthClass}`}
                >
                  <p className="bh-stream-user-text">{item.textVi}</p>
                </div>
              );
            }
            const isLatestMiku = idx === latestAssistantStreamIdx;
            const itemEmotion = item.emotionLabel || emotionLabel;
            const itemShowJa =
              isLatestMiku &&
              Boolean(item.textJa && item.textJa.trim().length > 0 && item.textJa !== item.textVi);
            const itemShowSeeMore = isLongDialogue(item.textVi, 170, 4) && Boolean(onOpenChat);
            return (
              <div
                key={item.id}
                className={`bh-stream-bubble bh-stream-bubble--miku ${
                  isLatestMiku ? 'bh-stream-bubble--miku-latest' : 'bh-stream-bubble--miku-prev'
                } ${depthClass}`}
              >
                <div className="bh-stream-miku-head">
                  {renderStageAvatar(18)}
                  <span className="bh-stage-name">{shortName}</span>
                  <span className="bh-sub-dot" aria-hidden="true">·</span>
                  <span className="bh-stage-emotion">{itemEmotion}</span>
                  {isLatestMiku && renderWaveform()}
                </div>
                <p className="bh-stream-miku-text">{item.textVi}</p>
                {isLatestMiku && (itemShowJa || itemShowSeeMore) ? (
                  <div className="bh-stream-miku-footer">
                    {itemShowJa ? (
                      <span className="bh-stage-ja-line" lang="ja">{item.textJa}</span>
                    ) : (
                      <span />
                    )}
                    {itemShowSeeMore && (
                      <button
                        type="button"
                        className="bh-stage-expand-btn"
                        onClick={onOpenChat}
                      >
                        Xem thêm ›
                      </button>
                    )}
                  </div>
                ) : itemShowSeeMore ? (
                  <button
                    type="button"
                    className="bh-stage-expand-btn"
                    onClick={onOpenChat}
                  >
                    Xem thêm ›
                  </button>
                ) : null}
              </div>
            );
          })}
          {isThinking && (
            <div className="bh-stream-bubble bh-stream-bubble--miku bh-stream-bubble--thinking bh-stream-depth--0">
              <div className="bh-stream-miku-head">
                {renderStageAvatar(18)}
                <span className="bh-stage-name">{shortName}</span>
              </div>
              {renderThinkingDots()}
            </div>
          )}
          {voiceState === 'hearing_speech' && (
            <div
              className="bh-stream-bubble bh-stream-bubble--user bh-stream-hearing-draft bh-stream-depth--0"
              role="status"
              aria-label="Đang nghe giọng nói"
            >
              <span className="waveform waveform--speaking bh-stream-hearing-wave" aria-hidden="true">
                {WAVE_HEIGHTS.map((height, idx) => (
                  <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
                ))}
              </span>
            </div>
          )}
        </div>
      ) : (
        (() => {
          const showJa =
            Boolean(dialogueJa && dialogueJa.trim().length > 0 && dialogueJa !== dialogueVi);
          const showCapSeeMore = isLongDialogue(dialogueVi, 135, 3) && Boolean(onOpenChat);
          return (
            <div className="bh-cap-wrap" data-dialogue-style="capsule_pill">
              <div className="bh-cap-identity">
                {renderStageAvatar(16)}
                <span className="stage-subtitle-speaker bh-stage-name">{shortName}</span>
                <span className="bh-sub-dot" aria-hidden="true">·</span>
                <span className="stage-subtitle-emotion bh-stage-emotion">{emotionLabel}</span>
                {renderWaveform()}
                {voiceState === 'hearing_speech' ? (
                  <>
                    <span className="bh-sub-dot" aria-hidden="true">·</span>
                    <span className="bh-stage-hearing-tag">
                      <span className="bh-stage-hearing-dot" aria-hidden="true" />
                      Đang nghe…
                    </span>
                    <span className="sr-only" role="status" aria-live="polite">
                      {statusText}
                    </span>
                  </>
                ) : voiceState === 'transcribing' ? (
                  <>
                    <span className="bh-sub-dot" aria-hidden="true">·</span>
                    <span className="bh-stage-hearing-tag" role="status" aria-live="polite">
                      Đang nhận diện…
                    </span>
                  </>
                ) : null}
              </div>
              <div className={`bh-cap-pill${isSingleLineCapsule ? ' is-single-line' : ''}`}>
                {isThinking ? (
                  renderThinkingDots()
                ) : (
                  <>
                    <p className="stage-subtitle-text bh-cap-text">{dialogueVi}</p>
                    {(showJa || showCapSeeMore) && (
                      <div className="bh-cap-footer">
                        {showJa && (
                          <span className="bh-stage-ja-line" lang="ja">{dialogueJa}</span>
                        )}
                        {showCapSeeMore && (
                          <button
                            type="button"
                            className="bh-stage-expand-btn"
                            onClick={onOpenChat}
                          >
                            Xem thêm ›
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
              {lastUserMessage && <span className="sr-only">“{lastUserMessage}”</span>}
            </div>
          );
        })()
      )}

      {/* Voice-First Dynamic Morph Style 2 (Chat Collapsed) */}
      {chatCollapsed ? (
        <div className="bh-vf-dock">
          <div className="bh-vf-row">
            <button
              type="button"
              className={`bh-vf-mic-btn ptt-btn handsfree-btn ${
                handsFreeEnabled ? 'handsfree-btn--active' : ''
              } ${isOsMutedActive ? 'handsfree-btn--os-muted' : ''} ${
                voiceState === 'hearing_speech' && !isOsMutedActive ? 'handsfree-btn--hearing' : ''
              } ${isPulsing && !textExpanded && !isOsMutedActive ? 'is-pulsing' : ''} ${
                textExpanded ? 'is-compact' : ''
              }`}
              data-morph-state={morphState}
              aria-pressed={handsFreeEnabled}
              aria-label={
                isOsMutedActive
                  ? 'Micro máy tính đang tắt tiếng'
                  : handsFreeEnabled
                    ? 'Micro tự động: BẬT'
                    : 'Micro tự động: TẮT'
              }
              title={
                isOsMutedActive
                  ? 'Micro trên Windows đang bị tắt tiếng. Bật lại trên bàn phím hoặc Sound Settings.'
                  : 'Micro tự động lắng nghe khi bạn nói (không cần giữ nút). Bấm để tắt hoặc bật.'
              }
              style={
                handsFreeEnabled && !isOsMutedActive
                  ? ({ '--mic-ring-scale': String(ringScale) } as React.CSSProperties)
                  : undefined
              }
              onClick={handleMicClick}
            >
              {handsFreeEnabled && (
                <>
                  {!isOsMutedActive && <span className="bh-vf-ring-2" aria-hidden="true" />}
                  <span className="bh-vf-ring-1" aria-hidden="true" />
                </>
              )}
              <span className="bh-vf-inner">
                <span className="bh-vf-core-slot" aria-hidden="true">
                  <span
                    className={`bh-vf-mic-core ${
                      isOsMutedActive ? 'is-os-muted' : handsFreeEnabled ? 'is-on' : 'is-off'
                    }`}
                  >
                    {handsFreeEnabled && !isOsMutedActive ? (
                      <IconMic size={17} />
                    ) : (
                      <IconMicOff size={17} />
                    )}
                  </span>
                </span>
                <span
                  className="bh-vf-pulse-copy"
                  aria-hidden={!(handsFreeEnabled && isPulsing && !textExpanded)}
                >
                  <span className="bh-vf-pulse-title">Đang lắng nghe</span>
                  <span className="bh-vf-pulse-sub">
                    <span className="bh-vf-coral-dot" aria-hidden="true" />
                    <span>nói chuyện tự động</span>
                  </span>
                </span>
              </span>
            </button>

            {!textExpanded ? (
              <>
                <button
                  type="button"
                  className="bh-vf-type-chip"
                  title="Mở ô nhắn nhanh (phím /)"
                  onClick={() => {
                    cancelPulse();
                    setTextExpanded(true);
                  }}
                >
                  <IconKeyboard size={14} />
                  <span>Nhắn chữ</span>
                </button>
                {(isThinking || isSpeakingAudio) && (
                  <button
                    type="button"
                    className="stage-stop-pill"
                    aria-label="Dừng trả lời"
                    title="Dừng Miku đang suy nghĩ hoặc đang nói"
                    onClick={() => onCancelTurn?.()}
                  >
                    <span className="bh-stop-square bh-stop-square--sm" aria-hidden="true" />
                    <span>Dừng</span>
                  </button>
                )}
              </>
            ) : (
              <form className="bh-vf-text-form" onSubmit={handleFilmSubmit}>
                <input
                  ref={quickInputRef}
                  type="text"
                  className="bh-vf-text-input"
                  aria-label={`Nhắn nhanh với ${shortName}`}
                  placeholder={
                    isThinking
                      ? `${shortName} đang suy nghĩ…`
                      : `Nói gì đó với ${shortName}…`
                  }
                  disabled={isThinking}
                  value={filmDraft}
                  onChange={(e) => setFilmDraft(e.target.value)}
                />
                {isThinking || isSpeakingAudio ? (
                  <button
                    type="button"
                    className="bh-stop-circle-btn"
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
                    className="bh-film-send-btn"
                    aria-label="Gửi tin nhắn nhanh"
                    disabled={!filmDraft.trim()}
                    title="Gửi tin nhắn"
                  >
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M8 12.5V3.5M4 7.5L8 3.5l4 4" />
                    </svg>
                  </button>
                )}
                <span className="bh-vf-send-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="bh-vf-text-close"
                  aria-label="Đóng ô nhắn chữ"
                  title="Thu gọn (Esc)"
                  onClick={() => setTextExpanded(false)}
                >
                  <IconX size={13} />
                </button>
              </form>
            )}
          </div>

          {!textExpanded && !(handsFreeEnabled && isPulsing && !isOsMutedActive) && (
            <>
              <div className={`bh-vf-caption ${isOsMutedActive ? 'bh-vf-caption--os-muted' : ''}`}>
                {isOsMutedActive ? (
                  <>
                    <span className="bh-vf-rose-dot" aria-hidden="true" />
                    <span>Micro máy tính đang tắt tiếng</span>
                  </>
                ) : handsFreeEnabled ? (
                  <>
                    <span className="bh-vf-coral-dot bh-vf-coral-dot--sm" aria-hidden="true" />
                    <span>đang lắng nghe</span>
                  </>
                ) : (
                  <span>micro đang tắt</span>
                )}
              </div>
              {isOsMutedActive && (
                <div className="bh-vf-muted-hint">
                  Bấm phím mở micro trên bàn phím hoặc Sound Settings · tự sáng lại ngay khi bật
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="bh-stage-controls-row">
          <button
            type="button"
            className={`stage-mic-pill ptt-btn handsfree-btn ${
              handsFreeEnabled ? 'handsfree-btn--active' : ''
            } ${isOsMutedActive ? 'handsfree-btn--os-muted' : ''} ${
              voiceState === 'hearing_speech' && !isOsMutedActive ? 'handsfree-btn--hearing' : ''
            }`}
            aria-pressed={handsFreeEnabled}
            title={
              isOsMutedActive
                ? 'Micro trên Windows đang bị tắt tiếng. Bật lại trên bàn phím hoặc Sound Settings.'
                : 'Micro tự động lắng nghe khi bạn nói (không cần giữ nút). Bấm để tắt hoặc bật.'
            }
            style={
              handsFreeEnabled && !isOsMutedActive
                ? ({ '--mic-ring-scale': String(ringScale) } as React.CSSProperties)
                : undefined
            }
            onClick={handleMicClick}
          >
            <span
              className={`bh-chat-mic-badge ${
                isOsMutedActive ? 'is-os-muted' : handsFreeEnabled ? 'is-on' : 'is-off'
              }`}
              aria-hidden="true"
            >
              {handsFreeEnabled && !isOsMutedActive ? (
                <IconMic size={12} />
              ) : (
                <IconMicOff size={12} />
              )}
            </span>
            <span>
              {isOsMutedActive
                ? 'Micro máy đang tắt tiếng'
                : handsFreeEnabled
                  ? 'Micro tự động: BẬT'
                  : 'Micro tự động: TẮT'}
            </span>
          </button>

          {(isThinking || isSpeakingAudio) && (
            <button
              type="button"
              className="stage-stop-pill"
              aria-label="Dừng trả lời"
              title="Dừng Miku đang suy nghĩ hoặc đang nói"
              onClick={() => onCancelTurn?.()}
            >
              <span className="bh-stop-square bh-stop-square--sm" aria-hidden="true" />
              <span>Dừng</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
