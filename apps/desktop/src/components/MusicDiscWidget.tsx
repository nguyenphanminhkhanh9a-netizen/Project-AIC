import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import { resolveCharacterShortName } from '../lib/characterDisplay';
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
  IconX,
} from './Icons';

export interface MusicDiscWidgetProps {
  activeMusic: ActiveMusicState | null;
  playbackState: MusicPlaybackState;
  characterId?: string;
  characterName?: string;
  connection?: SidecarConnectionInfo | null;
  showIdleTrigger?: boolean;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onTogglePause: () => void | Promise<void>;
  onStop: () => void;
  onNext?: () => void | Promise<void>;
  onSeek?: (timeS: number) => void;
  onVolumeChange?: (volume: number) => void;
}

const MOOD_LABELS_LOWER: Record<MusicMood, string> = {
  soothing: 'êm dịu',
  melancholy: 'trầm lắng',
  chill: 'thư giãn',
  upbeat: 'sôi động',
};

const MOOD_LABELS_PREVIEW: Record<MusicMood, string> = {
  soothing: 'Êm dịu',
  melancholy: 'Trầm lắng',
  chill: 'Thư giãn',
  upbeat: 'Sôi động',
};

export const MusicDiscWidget: React.FC<MusicDiscWidgetProps> = ({
  activeMusic,
  playbackState,
  characterId = 'miku_nakano',
  characterName = 'Nakano Miku',
  connection = null,
  showIdleTrigger = true,
  onPlayMusicEntry,
  onTogglePause,
  onStop,
  onNext,
  onVolumeChange,
}) => {
  const shortLower = resolveCharacterShortName(characterName).toLowerCase();
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSongs, setDrawerSongs] = useState<SongEntry[]>([]);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [selectedMood, setSelectedMood] = useState<'all' | MusicMood>('all');
  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const prevSongIdRef = useRef<string | null>(activeMusic?.songId ?? null);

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
    const nextId = activeMusic?.songId ?? null;
    if (nextId !== prevSongIdRef.current) {
      if (nextId !== null) {
        setDrawerOpen(false);
        setIsCollapsed(false);
      } else {
        setIsCollapsed(false);
      }
      prevSongIdRef.current = nextId;
    }
  }, [activeMusic?.songId]);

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

  const moodTabs = useMemo(() => {
    const tabs: Array<{ id: 'all' | MusicMood; label: string }> = [
      { id: 'all', label: 'tất cả' },
      { id: 'chill', label: 'thư giãn' },
      { id: 'upbeat', label: 'sôi động' },
    ];
    if (drawerSongs.some((s) => s.mood === 'soothing')) {
      tabs.push({ id: 'soothing', label: 'êm dịu' });
    }
    if (drawerSongs.some((s) => s.mood === 'melancholy')) {
      tabs.push({ id: 'melancholy', label: 'trầm lắng' });
    }
    return tabs;
  }, [drawerSongs]);

  const filteredDrawerSongs = useMemo(() => {
    if (selectedMood === 'all') {
      return drawerSongs;
    }
    return drawerSongs.filter((song) => song.mood === selectedMood);
  }, [drawerSongs, selectedMood]);

  const renderDrawer = () => {
    if (!drawerOpen) {
      return null;
    }
    return (
      <div
        className="bh-music-drawer music-quick-drawer"
        role="dialog"
        aria-label="Chọn bài nhạc phát nhanh"
        data-testid="music-quick-drawer"
      >
        <div className="bh-music-drawer-head">
          <span className="bh-music-drawer-title">hộp nhạc</span>
          <button
            type="button"
            className="music-disc-btn"
            aria-label="Đóng danh sách nhạc"
            onClick={() => setDrawerOpen(false)}
          >
            <IconX size={13} />
          </button>
        </div>

        <div className="bh-music-drawer-tabs" role="tablist" aria-label="Lọc nhạc theo tâm trạng">
          {moodTabs.map((tab) => {
            const isActive = selectedMood === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`bh-music-drawer-tab ${isActive ? 'is-active' : ''}`}
                onClick={() => setSelectedMood(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {drawerLoading ? (
          <p className="music-quick-drawer-empty">Đang tải bài nhạc…</p>
        ) : filteredDrawerSongs.length === 0 ? (
          <p className="music-quick-drawer-empty">
            Chưa có bài nhạc nào. Hãy thêm nhạc trong tab Nhân vật.
          </p>
        ) : (
          <ul className="bh-music-drawer-list">
            {filteredDrawerSongs.map((song) => {
              const isCurrent = activeMusic?.songId === song.id;
              const subLabel =
                song.artist || (song.source === 'builtin' ? 'mặc định' : 'thư mục máy');
              return (
                <li key={song.id} className="bh-music-drawer-li">
                  <button
                    type="button"
                    className={`bh-music-drawer-row ${isCurrent ? 'is-playing' : ''}`}
                    onClick={() => {
                      setDrawerOpen(false);
                      void onPlayMusicEntry?.(song);
                    }}
                  >
                    <span className="bh-music-drawer-row-copy">
                      <span className="bh-music-drawer-row-title">{song.title}</span>
                      <span className="bh-music-drawer-row-sub">{subLabel}</span>
                    </span>
                    <span className="bh-music-drawer-row-status">
                      {isCurrent ? '● đang phát' : MOOD_LABELS_LOWER[song.mood]}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  };

  if (!activeMusic) {
    if (!showIdleTrigger) {
      return null;
    }
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        {renderDrawer()}
        <button
          type="button"
          className="music-disc-mini-trigger"
          aria-label="Mở hộp nhạc"
          aria-expanded={drawerOpen}
          data-testid="music-disc-mini-trigger"
          onClick={() => setDrawerOpen((prev) => !prev)}
        >
          <IconMusicNote size={16} />
        </button>
      </div>
    );
  }

  if (isCollapsed) {
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        {renderDrawer()}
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
      </div>
    );
  }

  const moodPreview = MOOD_LABELS_PREVIEW[activeMusic.mood] ?? 'Thư giãn';
  const moodLower = MOOD_LABELS_LOWER[activeMusic.mood] ?? 'thư giãn';
  const subText = playbackState.isDucked
    ? `${moodPreview} · Giảm nhẹ khi nói`
    : `${moodLower} · tự giảm khi ${shortLower} nói`;

  return (
    <div className="music-disc-idle-anchor bh-music-anchor" ref={drawerRootRef}>
      {renderDrawer()}
      <aside
        className="bh-music-strip music-disc-widget"
        aria-label="Hộp Nhạc Đồng Hành đang phát"
        data-testid="music-disc-widget"
      >
        <button
          type="button"
          className="bh-music-strip-track"
          aria-expanded={drawerOpen}
          title="Mở danh sách hộp nhạc"
          onClick={() => setDrawerOpen((prev) => !prev)}
        >
          <span
            className={`music-disc-vinyl ${playbackState.isPlaying ? 'is-spinning' : ''}`}
            aria-hidden="true"
          >
            <span className="music-disc-core">
              <IconMusicNote size={13} />
            </span>
          </span>

          <span className="bh-music-strip-meta">
            <strong className="bh-music-strip-title" title={activeMusic.title}>
              {activeMusic.title}
              {activeMusic.artist ? ` — ${activeMusic.artist}` : ''}
            </strong>
            <span className="bh-music-strip-sub">{subText}</span>
          </span>
        </button>

        <div className="bh-music-strip-controls">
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
            <input
              type="range"
              className="bh-music-strip-vol"
              aria-label="Âm lượng nhạc nền"
              min={0}
              max={100}
              value={Math.round(playbackState.volume * 100)}
              onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
            />
          )}

          <button
            type="button"
            className="music-disc-btn"
            aria-label="Thu gọn trình phát nhạc"
            onClick={() => setIsCollapsed(true)}
          >
            <IconChevronDown size={13} />
          </button>
        </div>
      </aside>
    </div>
  );
};
