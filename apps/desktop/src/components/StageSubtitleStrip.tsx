import React from 'react';
import { resolveCharacterShortName } from '../lib/characterDisplay';
import type { VoicePipelineState } from '../lib/types';

export interface StageSubtitleStripProps {
  characterDisplayName: string;
  emotionLabel: string;
  dialogueVi: string;
  isSpeakingAudio?: boolean;
  isThinking?: boolean;
  handsFreeEnabled?: boolean;
  voiceState?: VoicePipelineState;
  micLevel?: number;
  voiceError?: string | null;
  missingKeyError?: string | null;
  chatCollapsed?: boolean;
  onToggleHandsFree?: () => void;
  onCancelTurn?: () => void;
  onOpenSettings?: () => void;
  onPlaceholderAction?: (message: string) => void;
}

const WAVE_HEIGHTS = [5, 11, 16, 10, 14, 7];

function resolveCompanionStatus(
  voiceState: VoicePipelineState,
  isThinking: boolean,
  isSpeakingAudio: boolean,
): string | null {
  if (voiceState === 'hearing_speech') {
    return 'Đang nghe bạn nói…';
  }
  if (voiceState === 'transcribing') {
    return 'Đang nhận diện…';
  }
  if (isThinking) {
    return 'Đang suy nghĩ…';
  }
  if (isSpeakingAudio) {
    return 'Đang nói…';
  }
  return null;
}

export const StageSubtitleStrip: React.FC<StageSubtitleStripProps> = ({
  characterDisplayName,
  emotionLabel,
  dialogueVi,
  isSpeakingAudio = false,
  isThinking = false,
  handsFreeEnabled = false,
  voiceState = 'off',
  micLevel = 0,
  voiceError = null,
  missingKeyError = null,
  chatCollapsed = false,
  onToggleHandsFree,
  onCancelTurn,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const shortName = resolveCharacterShortName(characterDisplayName);
  const waveActive = isSpeakingAudio || voiceState === 'hearing_speech';
  const statusText = resolveCompanionStatus(voiceState, isThinking, isSpeakingAudio);
  const ringScale = 1 + Math.min(0.35, micLevel * 0.35);

  return (
    <div
      className={`stage-subtitle-strip ${waveActive ? 'stage-subtitle-strip--active' : ''}`}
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

      <div className="stage-companion-capsule">
        <div className="stage-companion-left">
          <div className="stage-subtitle-meta">
            <span className="stage-subtitle-speaker">{shortName}</span>
            <span className="stage-subtitle-emotion">{emotionLabel}</span>
            <div
              className={`waveform stage-subtitle-wave ${waveActive ? 'waveform--speaking' : ''}`}
              data-testid="speaking-waveform"
              aria-hidden="true"
            >
              {WAVE_HEIGHTS.map((height, idx) => (
                <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
              ))}
            </div>
            {statusText && (
              <span className="stage-subtitle-status" role="status" aria-live="polite">
                {statusText}
              </span>
            )}
          </div>
          <p className="stage-subtitle-text">{dialogueVi}</p>
        </div>

        <div className="stage-companion-divider" aria-hidden="true" />

        <div className="stage-companion-right">
          {(isThinking || isSpeakingAudio) && (
            <button
              type="button"
              className="stage-stop-pill"
              aria-label="Dừng trả lời"
              title="Dừng Miku đang suy nghĩ hoặc đang nói"
              onClick={() => onCancelTurn?.()}
            >
              ⏹ Dừng
            </button>
          )}
          <button
            type="button"
            className={`stage-mic-pill ptt-btn handsfree-btn ${
              handsFreeEnabled ? 'handsfree-btn--active' : ''
            } ${voiceState === 'hearing_speech' ? 'handsfree-btn--hearing' : ''}`}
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
              } else if (onPlaceholderAction) {
                onPlaceholderAction('Micro tự động chưa sẵn sàng.');
              }
            }}
          >
            <svg
              className="stage-mic-icon"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
            <span className="stage-mic-dot" aria-hidden="true" />
            <span>{handsFreeEnabled ? 'Micro tự động: BẬT' : 'Micro tự động: TẮT'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
