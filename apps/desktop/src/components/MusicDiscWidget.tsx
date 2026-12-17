import React from 'react';
import type { ActiveMusicState, MusicMood, MusicPlaybackState } from '../lib/types';
import {
  IconMusicNote,
  IconPause,
  IconPlay,
  IconSkipForward,
  IconStop,
  IconVolume,
} from './Icons';

export interface MusicDiscWidgetProps {
  activeMusic: ActiveMusicState | null;
  playbackState: MusicPlaybackState;
  onTogglePause: () => void | Promise<void>;
  onStop: () => void;
  onNext?: () => void | Promise<void>;
  onSeek?: (timeS: number) => void;
  onVolumeChange?: (volume: number) => void;
}

const MOOD_LABELS_VI: Record<MusicMood, string> = {
  soothing: 'Êm dịu',
  melancholy: 'Trầm lắng',
  chill: 'Thư giãn',
  upbeat: 'Sôi động',
};

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '0:00';
  }
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const MusicDiscWidget: React.FC<MusicDiscWidgetProps> = ({
  activeMusic,
  playbackState,
  onTogglePause,
  onStop,
  onNext,
  onSeek,
  onVolumeChange,
}) => {
  if (!activeMusic) {
    return null;
  }

  const totalDuration =
    playbackState.durationS > 0 ? playbackState.durationS : (activeMusic.durationS ?? 0);
  const currentTime = Math.min(playbackState.currentTimeS, totalDuration || playbackState.currentTimeS);
  const moodLabel = MOOD_LABELS_VI[activeMusic.mood] ?? 'Thư giãn';

  return (
    <aside
      className="music-disc-widget"
      aria-label="Hộp Nhạc Đồng Hành đang phát"
      data-testid="music-disc-widget"
    >
      <div
        className={`music-disc-vinyl ${playbackState.isPlaying ? 'is-spinning' : ''}`}
        aria-hidden="true"
      >
        <div className="music-disc-core">
          <IconMusicNote size={14} />
        </div>
      </div>

      <div className="music-disc-body">
        <div className="music-disc-meta">
          <strong className="music-disc-title" title={activeMusic.title}>
            {activeMusic.title}
          </strong>
          <span className="music-disc-sub">
            {activeMusic.artist ? `${activeMusic.artist} · ` : ''}
            <span className={`music-mood-pill music-mood-pill--${activeMusic.mood}`}>
              {moodLabel}
            </span>
            {playbackState.isDucked && (
              <span className="music-ducked-tag"> · Giảm nhẹ khi nói</span>
            )}
          </span>
        </div>

        <div className="music-disc-progress-row">
          <span className="music-disc-time">{formatTime(currentTime)}</span>
          <input
            type="range"
            className="music-disc-seek"
            aria-label="Tua thời gian bài nhạc"
            min={0}
            max={totalDuration > 0 ? Math.ceil(totalDuration) : 100}
            value={totalDuration > 0 ? Math.floor(currentTime) : 0}
            disabled={totalDuration <= 0 || !onSeek}
            onChange={(e) => onSeek?.(Number(e.target.value))}
          />
          <span className="music-disc-time">{formatTime(totalDuration)}</span>
        </div>

        <div className="music-disc-controls">
          <button
            type="button"
            className="music-disc-btn"
            aria-label={playbackState.isPlaying ? 'Tạm dừng nhạc' : 'Tiếp tục phát nhạc'}
            onClick={() => void onTogglePause()}
          >
            {playbackState.isPlaying ? <IconPause size={13} /> : <IconPlay size={13} />}
          </button>

          {onNext && (
            <button
              type="button"
              className="music-disc-btn"
              aria-label="Bài tiếp theo"
              onClick={() => void onNext()}
            >
              <IconSkipForward size={13} />
            </button>
          )}

          <button
            type="button"
            className="music-disc-btn music-disc-btn--stop"
            aria-label="Tắt nhạc"
            onClick={onStop}
          >
            <IconStop size={13} />
          </button>

          {onVolumeChange && (
            <label className="music-disc-volume" aria-label="Âm lượng nhạc nền">
              <IconVolume size={13} />
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(playbackState.volume * 100)}
                onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
              />
            </label>
          )}
        </div>
      </div>
    </aside>
  );
};
