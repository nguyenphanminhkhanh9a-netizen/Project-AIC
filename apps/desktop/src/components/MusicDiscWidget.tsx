import React, { useCallback, useEffect, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  ActiveMusicState,
  MusicMood,
  MusicPlaybackState,
  SidecarConnectionInfo,
  SongEntry,
} from '../lib/types';
import {
  IconChevronDown,
  IconMusicNote,
  IconPause,
  IconPlay,
  IconSkipForward,
  IconStop,
  IconVolume,
  IconX,
} from './Icons';

export interface MusicDiscWidgetProps {
  activeMusic: ActiveMusicState | null;
  playbackState: MusicPlaybackState;
  characterId?: string;
  connection?: SidecarConnectionInfo | null;
  showIdleTrigger?: boolean;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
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
  characterId = 'miku_nakano',
  connection = null,
  showIdleTrigger = true,
  onPlayMusicEntry,
  onTogglePause,
  onStop,
  onNext,
  onSeek,
  onVolumeChange,
}) => {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSongs, setDrawerSongs] = useState<SongEntry[]>([]);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const drawerRootRef = useRef<HTMLDivElement | null>(null);

  const loadDrawerSongs = useCallback(async () => {
    if (!connection) {
      setDrawerSongs([]);
      return;
    }
    setDrawerLoading(true);
    try {
      const api = new SidecarApiClient(connection);
      const res = await api.getCharacterSongs(characterId);
      setDrawerSongs(res.songs);
    } catch {
      setDrawerSongs([]);
    } finally {
      setDrawerLoading(false);
    }
  }, [characterId, connection]);

  useEffect(() => {
    if (activeMusic) {
      setDrawerOpen(false);
    } else {
      setIsCollapsed(false);
    }
  }, [activeMusic]);

  useEffect(() => {
    if (!drawerOpen) {
      return;
    }
    void loadDrawerSongs();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (
        drawerRootRef.current &&
        !drawerRootRef.current.contains(event.target as Node)
      ) {
        setDrawerOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [drawerOpen, loadDrawerSongs]);

  if (!activeMusic) {
    if (!showIdleTrigger) {
      return null;
    }
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        <button
          type="button"
          className="music-disc-mini-trigger"
          aria-label="Mở Hộp Nhạc nhanh"
          aria-expanded={drawerOpen}
          data-testid="music-disc-mini-trigger"
          onClick={() => setDrawerOpen((prev) => !prev)}
        >
          <IconMusicNote size={16} />
        </button>

        {drawerOpen && (
          <div
            className="music-quick-drawer"
            role="dialog"
            aria-label="Chọn bài nhạc phát nhanh"
            data-testid="music-quick-drawer"
          >
            <div className="music-quick-drawer-header">
              <strong>Hộp Nhạc Đồng Hành</strong>
              <button
                type="button"
                className="music-disc-btn"
                aria-label="Đóng danh sách nhạc"
                onClick={() => setDrawerOpen(false)}
              >
                <IconX size={13} />
              </button>
            </div>
            {drawerLoading ? (
              <p className="music-quick-drawer-empty">Đang tải bài nhạc...</p>
            ) : drawerSongs.length === 0 ? (
              <p className="music-quick-drawer-empty">
                Chưa có bài nhạc nào. Hãy thêm nhạc trong tab Nhân vật.
              </p>
            ) : (
              <ul className="music-quick-drawer-list">
                {drawerSongs.map((song) => (
                  <li key={song.id}>
                    <button
                      type="button"
                      className="music-quick-drawer-item"
                      onClick={() => {
                        setDrawerOpen(false);
                        void onPlayMusicEntry?.(song);
                      }}
                    >
                      <span className="music-quick-drawer-item-title">{song.title}</span>
                      <span className={`music-mood-pill music-mood-pill--${song.mood}`}>
                        {MOOD_LABELS_VI[song.mood]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    );
  }

  if (isCollapsed) {
    return (
      <button
        type="button"
        className="music-disc-collapsed-badge"
        aria-label="Mở rộng trình phát nhạc"
        data-testid="music-disc-collapsed-badge"
        title={activeMusic.title}
        onClick={() => setIsCollapsed(false)}
      >
        <span
          className={`music-disc-vinyl music-disc-vinyl--mini ${
            playbackState.isPlaying ? 'is-spinning' : ''
          }`}
          aria-hidden="true"
        >
          <span className="music-disc-core">
            <IconMusicNote size={12} />
          </span>
        </span>
      </button>
    );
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
        <div className="music-disc-meta-row">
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
          <button
            type="button"
            className="music-disc-btn music-disc-collapse-btn"
            aria-label="Thu gọn trình phát nhạc"
            onClick={() => setIsCollapsed(true)}
          >
            <IconChevronDown size={13} />
          </button>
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
