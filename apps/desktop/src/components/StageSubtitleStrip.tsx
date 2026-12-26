import React, { useCallback, useEffect, useRef, useState } from 'react';
import { resolveCharacterShortName } from '../lib/characterDisplay';
import type { LlmLane, VoicePipelineState } from '../lib/types';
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
  const waveActive = isSpeakingAudio || voiceState === 'hearing_speech';
  const statusText = resolveCompanionStatus(voiceState, isThinking, isSpeakingAudio, thinkingLane);
  const ringScale = 1 + Math.min(0.35, micLevel * 0.35);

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

      {/* Borderless Filmic State + Subtitles floating over bottom fog */}
      <div className="bh-sub-block">
        <div className="stage-subtitle-meta bh-sub-state">
          <div
            className={`waveform stage-subtitle-wave ${waveActive ? 'waveform--speaking' : ''}`}
            data-testid="speaking-waveform"
            aria-hidden="true"
          >
            {WAVE_HEIGHTS.map((height, idx) => (
              <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
            ))}
          </div>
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

        {chatCollapsed && lastUserMessage && (
          <p className="bh-sub-you">“{lastUserMessage}”</p>
        )}

        <p className="stage-subtitle-text bh-sub-her">{dialogueVi}</p>

        {chatCollapsed && dialogueJa && dialogueJa.trim().length > 0 && (
          <p className="bh-sub-ja" lang="ja">
            {dialogueJa}
          </p>
        )}
      </div>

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
