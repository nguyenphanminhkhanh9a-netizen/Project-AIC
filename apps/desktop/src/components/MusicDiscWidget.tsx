import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  IconChevronUp,
  IconMusicNote,
  IconPause,
  IconPlay,
  IconSearch,
  IconSkipBack,
  IconSkipForward,
  IconStop,
  IconVolume,
  IconVolumeOff,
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
  onPrev?: () => void | Promise<void>;
  onSeek?: (timeS: number) => void;
  onVolumeChange?: (volume: number) => void;
}

const MOOD_LABELS_PREVIEW: Record<MusicMood, string> = {
  soothing: 'Êm dịu',
  melancholy: 'Trầm lắng',
  chill: 'Thư giãn',
  upbeat: 'Sôi động',
};

function formatMusicTime(seconds: number | null | undefined, fallbackEmpty = '--:--'): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return fallbackEmpty;
  }
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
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
  onPrev,
  onSeek,
  onVolumeChange,
}) => {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSongs, setDrawerSongs] = useState<SongEntry[]>([]);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [selectedMood, setSelectedMood] = useState<'all' | MusicMood>('all');
  const [listExpanded, setListExpanded] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);

  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollListRef = useRef<HTMLUListElement | null>(null);
  const activeSongRowRef = useRef<HTMLLIElement | null>(null);
  const prevSongIdRef = useRef<string | null>(activeMusic?.songId ?? null);
  const lastNonZeroVolumeRef = useRef<number>(playbackState.volume > 0 ? playbackState.volume : 0.7);

  if (playbackState.volume > 0) {
    lastNonZeroVolumeRef.current = playbackState.volume;
  }

  const updateScrollFades = useCallback(() => {
    const el = scrollListRef.current;
    if (!el || !listExpanded) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    setFadeTop(el.scrollTop > 4);
    setFadeBottom(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  }, [listExpanded]);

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
      setIsCollapsed(false);
      prevSongIdRef.current = nextId;
    }
  }, [activeMusic?.songId]);

  useEffect(() => {
    if (!drawerOpen) {
      setListExpanded(false);
      setSearchOpen(false);
      setSearchQuery('');
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    void loadDrawerSongs();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (drawerRootRef.current && !drawerRootRef.current.contains(event.target as Node)) {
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

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  const moodTabs = useMemo(() => {
    const tabs: Array<{ id: 'all' | MusicMood; label: string }> = [
      { id: 'all', label: 'Tất cả' },
      { id: 'chill', label: 'Thư giãn' },
      { id: 'upbeat', label: 'Sôi động' },
    ];
    if (drawerSongs.some((s) => s.mood === 'soothing')) {
      tabs.push({ id: 'soothing', label: 'Êm dịu' });
    }
    if (drawerSongs.some((s) => s.mood === 'melancholy')) {
      tabs.push({ id: 'melancholy', label: 'Trầm lắng' });
    }
    return tabs;
  }, [drawerSongs]);

  const filteredDrawerSongs = useMemo(() => {
    const byMood =
      selectedMood === 'all'
        ? drawerSongs
        : drawerSongs.filter((song) => song.mood === selectedMood);
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return byMood;
    }
    return byMood.filter((song) => {
      const haystack = `${song.title} ${song.artist ?? ''} ${(song.aliases ?? []).join(' ')}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [drawerSongs, searchQuery, selectedMood]);

  const visibleSongs = useMemo(() => {
    if (listExpanded || filteredDrawerSongs.length <= 2) {
      return filteredDrawerSongs;
    }
    const activeIdx = activeMusic
      ? filteredDrawerSongs.findIndex((s) => s.id === activeMusic.songId)
      : -1;
    if (activeIdx >= 2) {
      return [
        filteredDrawerSongs[activeIdx],
        filteredDrawerSongs[(activeIdx + 1) % filteredDrawerSongs.length],
      ];
    }
    return filteredDrawerSongs.slice(0, 2);
  }, [activeMusic, filteredDrawerSongs, listExpanded]);

  useEffect(() => {
    if (!drawerOpen || !listExpanded) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    activeSongRowRef.current?.scrollIntoView?.({ block: 'nearest' });
    updateScrollFades();
  }, [drawerOpen, filteredDrawerSongs.length, listExpanded, updateScrollFades]);

  const effectiveDuration =
    playbackState.durationS > 0
      ? playbackState.durationS
      : (activeMusic?.durationS ?? 0);
  const clampedCurrent =
    effectiveDuration > 0
      ? Math.max(0, Math.min(playbackState.currentTimeS, effectiveDuration))
      : 0;
  const seekPct =
    effectiveDuration > 0
      ? Math.max(0, Math.min(100, (clampedCurrent / effectiveDuration) * 100))
      : 0;
  const volumePct = Math.max(0, Math.min(100, Math.round(playbackState.volume * 100)));

  const handleToggleMute = () => {
    if (!onVolumeChange) {
      return;
    }
    if (playbackState.volume <= 0) {
      onVolumeChange(lastNonZeroVolumeRef.current > 0 ? lastNonZeroVolumeRef.current : 0.7);
    } else {
      lastNonZeroVolumeRef.current = playbackState.volume;
      onVolumeChange(0);
    }
  };

  const renderQueueCard = (morphed: boolean) => {
    const canSearch = drawerSongs.length >= 6;
    const canExpand = !drawerLoading && filteredDrawerSongs.length > 2;

    return (
      <div className="bh-music-card bh-music-card--queue">
        <div className="bh-music-card-head">
          <span className="bh-music-drawer-title">Hộp nhạc</span>
          <div className="bh-music-head-actions">
            <span className="bh-music-count">{filteredDrawerSongs.length} bài</span>
            {canSearch && (
              <button
                type="button"
                className={`bh-music-icon-circle ${searchOpen ? 'is-active' : ''}`}
                aria-label="Tìm nhanh bài hát"
                aria-expanded={searchOpen}
                onClick={() => {
                  setSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setListExpanded(true);
                    } else {
                      setSearchQuery('');
                    }
                    return next;
                  });
                }}
              >
                <IconSearch size={12} />
              </button>
            )}
            {!morphed && (
              <button
                type="button"
                className="bh-music-icon-bare"
                aria-label="Đóng danh sách nhạc"
                onClick={() => setDrawerOpen(false)}
              >
                <IconX size={13} />
              </button>
            )}
          </div>
        </div>

        {canSearch && searchOpen && (
          <div className="bh-music-search-bar">
            <IconSearch size={12} className="bh-music-search-icon" />
            <input
              ref={searchInputRef}
              type="search"
              className="bh-music-search-input"
              aria-label="Tìm nhanh bài hát theo tên hoặc nghệ sĩ"
              placeholder="Tìm tên bài hoặc nghệ sĩ…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                className="bh-music-search-clear"
                aria-label="Xoá từ khoá tìm nhạc"
                onClick={() => setSearchQuery('')}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        )}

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
        ) : visibleSongs.length === 0 ? (
          <p className="music-quick-drawer-empty">
            {searchQuery.trim()
              ? `Không tìm thấy bài phù hợp với "${searchQuery.trim()}".`
              : 'Chưa có bài nhạc nào. Hãy thêm nhạc trong tab Nhân vật.'}
          </p>
        ) : (
          <div
            className={`bh-music-scroll-wrap ${fadeTop ? 'has-fade-top' : ''} ${
              fadeBottom ? 'has-fade-bottom' : ''
            }`.trim()}
          >
            <ul
              ref={scrollListRef}
              className={`bh-music-drawer-list ${listExpanded ? 'is-expanded' : ''}`.trim()}
              onScroll={updateScrollFades}
            >
              {visibleSongs.map((song) => {
                const isCurrent = activeMusic?.songId === song.id;
                const subSource =
                  song.artist || (song.source === 'builtin' ? 'Mặc định' : 'Thư mục máy');
                const moodText = MOOD_LABELS_PREVIEW[song.mood];
                const durationLabel =
                  song.duration_s != null && song.duration_s > 0
                    ? formatMusicTime(song.duration_s)
                    : '';

                return (
                  <li
                    key={song.id}
                    ref={isCurrent ? activeSongRowRef : undefined}
                    className="bh-music-drawer-li"
                  >
                    <button
                      type="button"
                      className={`bh-music-drawer-row ${isCurrent ? 'is-playing' : ''}`}
                      onClick={() => {
                        void onPlayMusicEntry?.(song);
                      }}
                    >
                      <span
                        className={`bh-music-row-icon ${isCurrent ? 'is-playing' : ''}`}
                        aria-hidden="true"
                      >
                        {isCurrent ? (
                          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
                            <rect x="1.5" y="4" width="2" height="6" rx="0.8" fill="currentColor" />
                            <rect x="5" y="2" width="2" height="8" rx="0.8" fill="currentColor" />
                            <rect x="8.5" y="5" width="2" height="5" rx="0.8" fill="currentColor" />
                          </svg>
                        ) : (
                          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
                            <path d="M3 1.8l7.2 4.2L3 10.2z" fill="currentColor" />
                          </svg>
                        )}
                      </span>
                      <span className="bh-music-drawer-row-copy">
                        <span className="bh-music-drawer-row-title">{song.title}</span>
                        <span className="bh-music-drawer-row-sub">
                          {moodText} · {subSource}
                        </span>
                      </span>
                      {durationLabel && <span className="bh-music-row-dur">{durationLabel}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {canExpand && (
          <button
            type="button"
            className="bh-music-expand-bar"
            aria-expanded={listExpanded}
            onClick={() => setListExpanded((prev) => !prev)}
          >
            {listExpanded ? (
              <>
                <span>Thu gọn</span>
                <IconChevronDown size={13} />
              </>
            ) : (
              <>
                <span>Xem thêm {filteredDrawerSongs.length - 2} bài</span>
                <IconChevronUp size={13} />
              </>
            )}
          </button>
        )}
      </div>
    );
  };

  const renderPlayerCard = () => {
    if (!activeMusic) {
      return null;
    }
    const moodPreview = MOOD_LABELS_PREVIEW[activeMusic.mood] ?? 'Thư giãn';
    const playerSub = playbackState.isDucked
      ? `${moodPreview} · Giảm nhẹ khi nói`
      : `${moodPreview} · ${playbackState.isPlaying ? 'Đang phát' : 'Tạm dừng'}`;
    const fullTitle = activeMusic.artist
      ? `${activeMusic.title} — ${activeMusic.artist}`
      : activeMusic.title;

    return (
      <aside
        className="bh-music-card bh-music-card--player"
        aria-label="Hộp Nhạc Đồng Hành đang phát"
        data-testid="music-disc-widget"
      >
        <div className="bh-music-player-head">
          <span
            className={`bh-music-vinyl-v4 ${playbackState.isPlaying ? 'is-playing' : 'is-paused'}`}
            aria-hidden="true"
          >
            <span className="bh-music-vinyl-shell bh-music-vinyl-shell--lg">
              <span className="bh-music-vinyl-rotor">
                <span className="bh-music-vinyl-label">
                  <span className="bh-music-vinyl-spindle" />
                </span>
              </span>
              <span className="bh-music-vinyl-sheen" />
            </span>
            <svg
              className="bh-music-tonearm"
              width="52"
              height="52"
              viewBox="0 0 52 52"
              aria-hidden="true"
            >
              <g className="bh-music-tonearm-pivot">
                <circle
                  cx="46"
                  cy="7.5"
                  r="3"
                  fill="#18253a"
                  stroke="rgba(236, 239, 244, 0.72)"
                  strokeWidth="1"
                />
                <path
                  d="M46 10.5 L43 27.5 L37.5 34.5"
                  fill="none"
                  stroke="rgba(236, 239, 244, 0.88)"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <rect
                  x="35"
                  y="33.3"
                  width="4.2"
                  height="2.4"
                  rx="0.8"
                  transform="rotate(-48 37 34.5)"
                  fill="#f4f7fc"
                />
              </g>
            </svg>
          </span>

          <div className="bh-music-player-meta">
            <strong className="bh-music-player-title" title={fullTitle}>
              {fullTitle}
            </strong>
            <span className="bh-music-player-sub">{playerSub}</span>
          </div>

          <div className="bh-music-player-head-btns">
            <button
              type="button"
              className="bh-music-stop-coral"
              aria-label="Tắt nhạc"
              title="Dừng hẳn nhạc & đóng máy phát"
              onClick={onStop}
            >
              <IconStop size={11} />
            </button>
            <button
              type="button"
              className="bh-music-collapse-box"
              aria-label="Đóng danh sách nhạc"
              title="Thu gọn về thanh phát nhỏ"
              onClick={() => setDrawerOpen(false)}
            >
              <IconChevronDown size={15} />
            </button>
          </div>
        </div>

        <div className="bh-music-seek-block">
          <input
            type="range"
            className="bh-music-seek-range"
            aria-label="Tua thời lượng bài nhạc"
            min={0}
            max={effectiveDuration > 0 ? Math.ceil(effectiveDuration) : 100}
            value={Math.floor(clampedCurrent)}
            disabled={!onSeek || effectiveDuration <= 0}
            style={{ '--seek-pct': `${seekPct}%` } as React.CSSProperties}
            onChange={(e) => onSeek?.(Number(e.target.value))}
          />
          <div className="bh-music-seek-times">
            <span>{formatMusicTime(clampedCurrent, '00:00')}</span>
            <span>{effectiveDuration > 0 ? formatMusicTime(effectiveDuration) : '--:--'}</span>
          </div>
        </div>

        <div className="bh-music-player-controls">
          <div className="bh-music-vol-group">
            {onVolumeChange && (
              <>
                <button
                  type="button"
                  className="bh-music-icon-bare"
                  aria-label={playbackState.volume <= 0 ? 'Bật tiếng nhạc nền' : 'Tắt tiếng nhạc nền'}
                  onClick={handleToggleMute}
                >
                  {playbackState.volume <= 0 ? <IconVolumeOff size={14} /> : <IconVolume size={14} />}
                </button>
                <input
                  type="range"
                  className="bh-music-strip-vol"
                  aria-label="Âm lượng nhạc nền"
                  min={0}
                  max={100}
                  value={volumePct}
                  style={{ '--vol-pct': `${volumePct}%` } as React.CSSProperties}
                  onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
                />
              </>
            )}
          </div>

          <div className="bh-music-transport">
            <button
              type="button"
              className="bh-music-skip-btn"
              aria-label="Bài trước"
              title="Bài trước"
              disabled={!onPrev}
              onClick={() => void onPrev?.()}
            >
              <IconSkipBack size={15} />
            </button>

            <button
              type="button"
              className="bh-music-play-primary"
              aria-label={playbackState.isPlaying ? 'Tạm dừng nhạc' : 'Tiếp tục phát nhạc'}
              onClick={() => void onTogglePause()}
            >
              {playbackState.isPlaying ? <IconPause size={18} /> : <IconPlay size={18} />}
            </button>

            <button
              type="button"
              className="bh-music-skip-btn"
              aria-label="Bài tiếp theo"
              title="Bài tiếp theo"
              disabled={!onNext}
              onClick={() => void onNext?.()}
            >
              <IconSkipForward size={15} />
            </button>
          </div>

          <div className="bh-music-vol-pct-wrap">
            {onVolumeChange && <span className="bh-music-vol-pct">{volumePct}%</span>}
          </div>
        </div>
      </aside>
    );
  };

  const renderDrawer = (morphed: boolean) => {
    if (!drawerOpen) {
      return null;
    }
    return (
      <div
        className={`bh-music-drawer music-quick-drawer ${
          morphed ? 'bh-music-drawer--morphed' : ''
        }`.trim()}
        role="dialog"
        aria-label="Chọn bài nhạc phát nhanh"
        data-testid="music-quick-drawer"
      >
        {renderQueueCard(morphed)}
        {morphed && renderPlayerCard()}
      </div>
    );
  };

  if (!activeMusic) {
    if (!showIdleTrigger) {
      return null;
    }
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        {renderDrawer(false)}
        <button
          type="button"
          className="music-disc-mini-trigger"
          aria-label="Mở hộp nhạc"
          aria-expanded={drawerOpen}
          data-testid="music-disc-mini-trigger"
          onClick={() => setDrawerOpen((prev) => !prev)}
        >
          <IconMusicNote size={19} />
        </button>
      </div>
    );
  }

  if (isCollapsed) {
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        {renderDrawer(false)}
        <button
          type="button"
          className="music-disc-collapsed-badge"
          aria-label="Mở rộng trình phát nhạc"
          data-testid="music-disc-collapsed-badge"
          title={activeMusic.title}
          onClick={() => setIsCollapsed(false)}
        >
          <span
            className={`bh-music-vinyl-shell bh-music-vinyl-shell--badge ${
              playbackState.isPlaying ? 'is-playing' : 'is-paused'
            }`}
            aria-hidden="true"
          >
            <span className="bh-music-vinyl-rotor">
              <span className="bh-music-vinyl-label">
                <span className="bh-music-vinyl-spindle" />
              </span>
            </span>
            <span className="bh-music-vinyl-sheen" />
          </span>
        </button>
      </div>
    );
  }

  if (drawerOpen) {
    return (
      <div className="music-disc-idle-anchor bh-music-anchor" ref={drawerRootRef}>
        {renderDrawer(true)}
      </div>
    );
  }

  const moodPreview = MOOD_LABELS_PREVIEW[activeMusic.mood] ?? 'Thư giãn';
  const stripSub = playbackState.isDucked
    ? `${moodPreview} · Giảm nhẹ khi nói`
    : effectiveDuration > 0
      ? `${formatMusicTime(clampedCurrent, '00:00')} · ${moodPreview}`
      : moodPreview;

  return (
    <div className="music-disc-idle-anchor bh-music-anchor" ref={drawerRootRef}>
      <aside
        className="bh-music-strip music-disc-widget"
        aria-label="Hộp Nhạc Đồng Hành đang phát"
        data-testid="music-disc-widget"
      >
        <button
          type="button"
          className="bh-music-strip-track"
          aria-expanded={false}
          title="Mở danh sách hộp nhạc"
          onClick={() => setDrawerOpen(true)}
        >
          <span
            className={`bh-music-vinyl-shell bh-music-vinyl-shell--sm ${
              playbackState.isPlaying ? 'is-playing' : 'is-paused'
            }`}
            aria-hidden="true"
          >
            <span className="bh-music-vinyl-rotor">
              <span className="bh-music-vinyl-label">
                <span className="bh-music-vinyl-spindle" />
              </span>
            </span>
            <span className="bh-music-vinyl-sheen" />
          </span>

          <span className="bh-music-strip-meta">
            <strong className="bh-music-strip-title" title={activeMusic.title}>
              {activeMusic.title}
              {activeMusic.artist ? ` — ${activeMusic.artist}` : ''}
            </strong>
            <span className="bh-music-strip-sub">{stripSub}</span>
          </span>
        </button>

        <span className="bh-music-strip-sep" aria-hidden="true" />

        <div className="bh-music-strip-controls">
          {onPrev && (
            <button
              type="button"
              className="music-disc-btn"
              aria-label="Bài trước"
              onClick={() => void onPrev()}
            >
              <IconSkipBack size={13} />
            </button>
          )}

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

          <button
            type="button"
            className="music-disc-btn"
            aria-label="Thu gọn trình phát nhạc"
            onClick={() => setIsCollapsed(true)}
          >
            <IconChevronDown size={13} />
          </button>
        </div>

        <span className="bh-music-strip-progress" aria-hidden="true">
          <span
            className="bh-music-strip-progress-fill"
            style={{ width: `${seekPct}%` }}
          />
        </span>
      </aside>
    </div>
  );
};
