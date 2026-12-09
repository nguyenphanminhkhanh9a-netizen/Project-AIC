import React, { useState } from 'react';
import type { DialogueHistoryEntry, TurnLatencyMetrics, VoicePipelineState } from '../lib/types';

interface VisualNovelDialogueBoxProps {
  characterDisplayName: string;
  dialogueJa: string;
  dialogueVi: string;
  isThinking: boolean;
  isSpeakingAudio?: boolean;
  isMuted?: boolean;
  handsFreeEnabled?: boolean;
  echoGuardEnabled?: boolean;
  voiceState?: VoicePipelineState;
  micLevel?: number;
  voiceError?: string | null;
  lastTurnLatency?: TurnLatencyMetrics | null;
  missingKeyError: string | null;
  history: DialogueHistoryEntry[];
  onSendMessage: (text: string) => void;
  onToggleHandsFree?: () => void;
  onToggleEchoGuard?: () => void;
  onToggleMute?: () => void;
  onOpenSettings: () => void;
  onPlaceholderAction: (message: string) => void;
}

const WAVE_HEIGHTS = [6, 14, 20, 12, 18, 8, 14];

function formatLatencyBadge(metrics: TurnLatencyMetrics | null | undefined): string | null {
  if (!metrics) {
    return null;
  }
  const parts: string[] = [];
  if (metrics.sttMs !== null && metrics.sttMs >= 0) {
    parts.push(`STT ${(metrics.sttMs / 1000).toFixed(1)}s`);
  }
  if (metrics.llmMs !== null && metrics.llmMs >= 0) {
    parts.push(`LLM ${(metrics.llmMs / 1000).toFixed(1)}s`);
  }
  if (metrics.ttsFirstAudioMs !== null && metrics.ttsFirstAudioMs >= 0) {
    parts.push(`TTS ${(metrics.ttsFirstAudioMs / 1000).toFixed(1)}s`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function resolveCharacterShortName(displayName: string): string {
  if (displayName === 'Nakano Miku') {
    return 'Miku';
  }
  const firstToken = displayName.trim().split(/\s+/)[0];
  return firstToken || displayName;
}

function resolveCharacterKanji(displayName: string): string {
  if (displayName === 'Nakano Miku') {
    return '中野 三玖';
  }
  if (displayName.includes('Sora Kurosaki')) {
    return '黒崎 蒼';
  }
  return '';
}

function resolveVoiceStatusLabel(
  voiceState: VoicePipelineState,
  isThinking: boolean,
  isSpeakingAudio: boolean,
  shortName: string,
): string | null {
  if (voiceState === 'hearing_speech') {
    return 'Đang nghe bạn nói…';
  }
  if (voiceState === 'transcribing') {
    return 'Đang nhận diện giọng nói…';
  }
  if (isThinking) {
    return `${shortName} đang suy nghĩ…`;
  }
  if (isSpeakingAudio) {
    return `${shortName} đang nói…`;
  }
  if (voiceState === 'listening') {
    return 'Đang lắng nghe rảnh tay';
  }
  return null;
}

export const VisualNovelDialogueBox: React.FC<VisualNovelDialogueBoxProps> = ({
  characterDisplayName,
  dialogueJa,
  dialogueVi,
  isThinking,
  isSpeakingAudio = false,
  isMuted = false,
  handsFreeEnabled = false,
  echoGuardEnabled = false,
  voiceState = 'off',
  micLevel = 0,
  voiceError = null,
  lastTurnLatency = null,
  missingKeyError,
  history,
  onSendMessage,
  onToggleHandsFree,
  onToggleEchoGuard,
  onToggleMute,
  onOpenSettings,
  onPlaceholderAction,
}) => {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draftText, setDraftText] = useState('');
  const shortName = resolveCharacterShortName(characterDisplayName);
  const kanjiName = resolveCharacterKanji(characterDisplayName);
  const speakerBadgeText = kanjiName ? `${kanjiName} · ${characterDisplayName}` : characterDisplayName;
  const liveStatusLabel = resolveVoiceStatusLabel(
    voiceState,
    isThinking,
    isSpeakingAudio,
    shortName,
  );
  const latencyLabel = formatLatencyBadge(lastTurnLatency);
  const waveActive = isSpeakingAudio || voiceState === 'hearing_speech';
  const ringScale = 1 + Math.min(0.35, micLevel * 0.35);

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
            <span className="speaker-badge">{speakerBadgeText}</span>
            <div
              className={`waveform ${waveActive ? 'waveform--speaking' : ''}`}
              data-testid="speaking-waveform"
              aria-hidden="true"
            >
              {WAVE_HEIGHTS.map((height, idx) => (
                <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
              ))}
            </div>
            {liveStatusLabel && (
              <span className="vn-thinking-indicator" role="status" aria-live="polite">
                {liveStatusLabel}
              </span>
            )}
            {latencyLabel && (
              <span className="vn-latency-pill" data-testid="latency-pill" title="Độ trễ phản hồi (NFR-03)">
                {latencyLabel}
              </span>
            )}
          </div>

          <div className="vn-header-actions">
            {onToggleEchoGuard && (
              <button
                type="button"
                className={`history-toggle ${echoGuardEnabled ? 'echo-guard-btn--active' : ''}`}
                aria-pressed={echoGuardEnabled}
                title={`Tạm ngưng mic khi ${shortName} đang nói để chống vọng loa ngoài (+250ms nhả tiếng)`}
                onClick={onToggleEchoGuard}
              >
                {echoGuardEnabled ? 'Chống vọng loa: BẬT' : 'Chống vọng loa'}
              </button>
            )}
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
            isThinking
              ? `${shortName} đang trả lời…`
              : `Nói chuyện hoặc nhắn gì đó với ${shortName}…`
          }
          aria-label={`Nhập tin nhắn cho ${characterDisplayName}`}
        />
        <div className="composer-actions">
          <button
            type="button"
            className={`ptt-btn handsfree-btn ${handsFreeEnabled ? 'handsfree-btn--active' : ''} ${voiceState === 'hearing_speech' ? 'handsfree-btn--hearing' : ''}`}
            aria-pressed={handsFreeEnabled}
            style={
              handsFreeEnabled
                ? ({ '--mic-ring-scale': String(ringScale) } as React.CSSProperties)
                : undefined
            }
            onClick={() => {
              if (onToggleHandsFree) {
                onToggleHandsFree();
              } else {
                onPlaceholderAction('Chế độ Rảnh tay chỉ khả dụng trong Cửa sổ Chính.');
              }
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" x2="12" y1="19" y2="22" />
            </svg>
            <span>{handsFreeEnabled ? 'Rảnh tay: BẬT' : 'Rảnh tay: TẮT'}</span>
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
