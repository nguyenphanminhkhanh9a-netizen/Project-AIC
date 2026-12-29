import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UseAmbientBgmResult } from '../hooks/useAmbientBgm';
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
  ambientBgm?: UseAmbientBgmResult;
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
  ambientBgm,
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
  const [drawerSourceTab, setDrawerSourceTab] = useState<'ambient' | 'songbook'>(
    activeMusic ? 'songbook' : ambientBgm?.activeTrack ? 'ambient' : 'songbook',
  );
  const [drawerSongs, setDrawerSongs] = useState<SongEntry[]>([]);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [selectedMood, setSelectedMood] = useState<'all' | MusicMood>('all');
  const [listExpanded, setListExpanded] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [bgmListExpanded, setBgmListExpanded] = useState(false);
  const [bgmSearchOpen, setBgmSearchOpen] = useState(false);
  const [bgmSearchQuery, setBgmSearchQuery] = useState('');
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);

  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const bgmSearchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollListRef = useRef<HTMLUListElement | null>(null);
  const activeSongRowRef = useRef<HTMLLIElement | null>(null);
  const prevSongIdRef = useRef<string | null>(activeMusic?.songId ?? null);
  const lastNonZeroVolumeRef = useRef<number>(playbackState.volume > 0 ? playbackState.volume : 0.7);
  const lastNonZeroBgmVolumeRef = useRef<number>(
    ambientBgm && ambientBgm.volume > 0 ? ambientBgm.volume : 0.35,
  );

  if (playbackState.volume > 0) {
    lastNonZeroVolumeRef.current = playbackState.volume;
  }
  if (ambientBgm && ambientBgm.volume > 0) {
    lastNonZeroBgmVolumeRef.current = ambientBgm.volume;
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
      if (nextId) {
        setDrawerSourceTab('songbook');
      }
      prevSongIdRef.current = nextId;
    }
  }, [activeMusic?.songId]);

  const ambientActiveTrack = ambientBgm?.activeTrack ?? null;
  const ambientIsRunning = Boolean(
    ambientBgm &&
      ambientActiveTrack &&
      (ambientBgm.isPlaying || ambientBgm.isPaused || ambientBgm.isYieldedToSongbook),
  );
  const ambientOnlyActive = !activeMusic && ambientIsRunning;
  const ambientVolumePct = ambientBgm ? Math.max(0, Math.min(100, Math.round(ambientBgm.volume * 100))) : 0;

  const handleToggleBgmMute = () => {
    if (!ambientBgm) return;
    if (ambientBgm.volume <= 0) {
      ambientBgm.setVolume(lastNonZeroBgmVolumeRef.current > 0 ? lastNonZeroBgmVolumeRef.current : 0.35);
    } else {
      lastNonZeroBgmVolumeRef.current = ambientBgm.volume;
      ambientBgm.setVolume(0);
    }
  };

  const openDrawerWithDefaultTab = () => {
    if (ambientBgm) {
      if (!activeMusic && ambientIsRunning) {
        setDrawerSourceTab('ambient');
      } else if (activeMusic) {
        setDrawerSourceTab('songbook');
      }
    }
    setDrawerOpen(true);
  };

  useEffect(() => {
    if (!drawerOpen) {
      setListExpanded(false);
      setSearchOpen(false);
      setSearchQuery('');
      setBgmListExpanded(false);
      setBgmSearchOpen(false);
      setBgmSearchQuery('');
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

  useEffect(() => {
    if (bgmSearchOpen) {
      bgmSearchInputRef.current?.focus();
    }
  }, [bgmSearchOpen]);

  useEffect(() => {
    setBgmListExpanded(false);
    setBgmSearchOpen(false);
    setBgmSearchQuery('');
  }, [drawerSourceTab]);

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

  const filteredBgmTracks = useMemo(() => {
    const allTracks = ambientBgm?.tracks ?? [];
    const q = bgmSearchQuery.trim().toLowerCase();
    if (!q) {
      return allTracks;
    }
    return allTracks.filter((track) => {
      const haystack = `${track.title} ${track.subtitle ?? ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [ambientBgm?.tracks, bgmSearchQuery]);

  const visibleBgmTracks = useMemo(() => {
    if (bgmListExpanded || filteredBgmTracks.length <= 3) {
      return filteredBgmTracks;
    }
    const activeIdx = ambientActiveTrack
      ? filteredBgmTracks.findIndex((t) => t.track_id === ambientActiveTrack.track_id)
      : -1;
    if (activeIdx >= 3) {
      return [
        filteredBgmTracks[activeIdx],
        ...filteredBgmTracks.filter((_, i) => i !== activeIdx).slice(0, 2),
      ];
    }
    return filteredBgmTracks.slice(0, 3);
  }, [ambientActiveTrack, bgmListExpanded, filteredBgmTracks]);

  const renderPlayingEqBars = (activelyPlaying: boolean) => (
    <span
      className={`bh-music-eq-bars${activelyPlaying ? '' : ' is-paused'}`}
      aria-hidden="true"
    >
      <span className="bh-music-eq-bar" />
      <span className="bh-music-eq-bar" />
      <span className="bh-music-eq-bar" />
    </span>
  );

  const renderQueueCard = (morphed: boolean) => {
    const canSearch = drawerSongs.length > 0;
    const canExpand = !drawerLoading && filteredDrawerSongs.length > 2;

    return (
      <div className="bh-music-card bh-music-card--queue">
        <div className="bh-music-card-head">
          <span className="bh-music-drawer-title">{ambientBgm ? 'Âm nhạc' : 'Hộp nhạc'}</span>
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

        {renderSourceTabs()}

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
                        if (isCurrent) {
                          void onTogglePause();
                          return;
                        }
                        void onPlayMusicEntry?.(song);
                      }}
                    >
                      <span
                        className={`bh-music-row-icon ${isCurrent ? 'is-playing' : ''}`}
                        aria-hidden="true"
                      >
                        {isCurrent ? (
                          renderPlayingEqBars(playbackState.isPlaying && !playbackState.isPaused)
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

        {renderSecondaryLayerBar('songbook')}
      </aside>
    );
  };

  const renderSecondaryLayerBar = (mode: 'songbook' | 'ambient') => {
    if (!ambientBgm) {
      return null;
    }
    if (mode === 'songbook') {
      const layeredTrack = ambientBgm.isLayeredWithSongbook ? ambientBgm.activeTrack : null;
      if (layeredTrack) {
        return (
          <div className="bh-music-layer-bar" role="status">
            <span className="bh-music-layer-bar-left">
              <span className="bh-music-source-dot" aria-hidden="true" />
              <span className="bh-music-layer-bar-text">
                Chạy nền: {layeredTrack.title} · {ambientVolumePct}%
              </span>
            </span>
            <button
              type="button"
              className="bh-music-layer-btn"
              onClick={ambientBgm.stop}
            >
              {layeredTrack.kind === 'nature' ? 'Tắt mưa' : 'Tắt nền'}
            </button>
          </div>
        );
      }
    }
    if (ambientBgm.isYieldedToSongbook && ambientActiveTrack && activeMusic) {
      return (
        <div className="bh-music-layer-bar" role="status">
          <span className="bh-music-layer-bar-left">
            <span className="bh-music-source-dot bh-music-source-dot--dim" aria-hidden="true" />
            <span className="bh-music-layer-bar-text">
              Tạm nhường: {ambientActiveTrack.title}
            </span>
          </span>
          <button
            type="button"
            className="bh-music-layer-btn"
            onClick={onStop}
          >
            Dừng Tủ nhạc
          </button>
        </div>
      );
    }
    return null;
  };

  const renderSourceTabs = () => {
    if (!ambientBgm) {
      return null;
    }
    const ambientDim = ambientBgm.isPaused || ambientBgm.isYieldedToSongbook;
    return (
      <div className="bh-music-source-tabs" role="tablist" aria-label="Nguồn âm thanh">
        <button
          type="button"
          role="tab"
          aria-selected={drawerSourceTab === 'ambient'}
          className={`bh-music-source-tab ${drawerSourceTab === 'ambient' ? 'is-active' : ''}`}
          onClick={() => setDrawerSourceTab('ambient')}
        >
          {ambientIsRunning && (
            <span
              className={`bh-music-source-dot ${ambientDim ? 'bh-music-source-dot--dim' : ''}`.trim()}
              aria-hidden="true"
            />
          )}
          <span>Nhạc nền</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={drawerSourceTab === 'songbook'}
          className={`bh-music-source-tab ${drawerSourceTab === 'songbook' ? 'is-active' : ''}`}
          onClick={() => setDrawerSourceTab('songbook')}
        >
          {activeMusic && (
            <span
              className={`bh-music-source-dot ${!playbackState.isPlaying ? 'bh-music-source-dot--dim' : ''}`.trim()}
              aria-hidden="true"
            />
          )}
          <span>Tủ nhạc</span>
        </button>
      </div>
    );
  };

  const renderAmbientQueueCard = (morphed: boolean) => {
    if (!ambientBgm) {
      return null;
    }
    const allBgmTracks = ambientBgm.tracks;
    const canSearchBgm = allBgmTracks.length > 0;
    const canExpandBgm = filteredBgmTracks.length > 3;
    return (
      <div className="bh-music-card bh-music-card--queue">
        <div className="bh-music-card-head">
          <span className="bh-music-drawer-title">Âm nhạc</span>
          <div className="bh-music-head-actions">
            <span className="bh-music-count">{filteredBgmTracks.length} bài</span>
            {canSearchBgm && (
              <button
                type="button"
                className={`bh-music-icon-circle ${bgmSearchOpen ? 'is-active' : ''}`}
                aria-label="Tìm nhanh nhạc nền"
                aria-expanded={bgmSearchOpen}
                onClick={() => {
                  setBgmSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setBgmListExpanded(true);
                    } else {
                      setBgmSearchQuery('');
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
                aria-label="Đóng danh sách nhạc nền"
                onClick={() => setDrawerOpen(false)}
              >
                <IconX size={13} />
              </button>
            )}
          </div>
        </div>

        {renderSourceTabs()}

        {canSearchBgm && bgmSearchOpen && (
          <div className="bh-music-search-bar">
            <IconSearch size={12} className="bh-music-search-icon" />
            <input
              ref={bgmSearchInputRef}
              type="search"
              className="bh-music-search-input"
              aria-label="Tìm nhanh nhạc nền theo tên"
              placeholder="Tìm tên nhạc nền…"
              value={bgmSearchQuery}
              onChange={(e) => setBgmSearchQuery(e.target.value)}
            />
            {bgmSearchQuery.length > 0 && (
              <button
                type="button"
                className="bh-music-search-clear"
                aria-label="Xoá từ khoá tìm nhạc nền"
                onClick={() => setBgmSearchQuery('')}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        )}

        {visibleBgmTracks.length === 0 ? (
          <p className="music-quick-drawer-empty">
            {bgmSearchQuery.trim()
              ? `Không tìm thấy bài phù hợp với "${bgmSearchQuery.trim()}".`
              : 'Chưa có bài nhạc nền nào. Hãy mở tab Âm nhạc để thêm bài mới.'}
          </p>
        ) : (
          <div className="bh-music-scroll-wrap">
            <ul
              className={`bh-music-drawer-list ${bgmListExpanded ? 'is-expanded' : ''}`.trim()}
            >
              {visibleBgmTracks.map((track) => {
                const isCurrent = ambientActiveTrack?.track_id === track.track_id;
                const kindLabel = track.kind === 'nature' ? 'Âm tự nhiên' : 'Nhạc không lời';
                const durationLabel =
                  track.duration_s != null && track.duration_s > 0
                    ? formatMusicTime(track.duration_s)
                    : '';
                return (
                  <li key={track.track_id} className="bh-music-drawer-li">
                    <button
                      type="button"
                      className={`bh-music-drawer-row ${isCurrent ? 'is-playing' : ''}`}
                      onClick={() => {
                        if (isCurrent) {
                          void ambientBgm.togglePause();
                          return;
                        }
                        void ambientBgm.playTrack(track.track_id);
                      }}
                    >
                      <span
                        className={`bh-music-row-icon ${isCurrent ? 'is-playing' : ''}`}
                        aria-hidden="true"
                      >
                        {isCurrent ? (
                          renderPlayingEqBars(
                            ambientBgm.isPlaying &&
                              !ambientBgm.isPaused &&
                              !ambientBgm.isYieldedToSongbook,
                          )
                        ) : (
                          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
                            <path d="M3 1.8l7.2 4.2L3 10.2z" fill="currentColor" />
                          </svg>
                        )}
                      </span>
                      <span className="bh-music-drawer-row-copy">
                        <span className="bh-music-drawer-row-title">{track.title}</span>
                        <span className="bh-music-drawer-row-sub">
                          {kindLabel}
                          {track.is_builtin ? ' · Mặc định' : ''}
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

        {canExpandBgm && (
          <button
            type="button"
            className="bh-music-expand-bar"
            aria-expanded={bgmListExpanded}
            onClick={() => setBgmListExpanded((prev) => !prev)}
          >
            {bgmListExpanded ? (
              <>
                <span>Thu gọn</span>
                <IconChevronDown size={13} />
              </>
            ) : (
              <>
                <span>Xem thêm {filteredBgmTracks.length - 3} bài</span>
                <IconChevronUp size={13} />
              </>
            )}
          </button>
        )}
      </div>
    );
  };

  const renderAmbientPlayerCard = () => {
    if (!ambientBgm || !ambientActiveTrack) {
      return null;
    }
    const kindLabel = ambientActiveTrack.kind === 'nature' ? 'Âm tự nhiên' : 'Nhạc không lời';
    const subText = ambientBgm.isYieldedToSongbook
      ? `${kindLabel} · Tạm nhường Tủ nhạc`
      : ambientBgm.isDucked
        ? `${kindLabel} · Giảm nhẹ khi nói`
        : `${kindLabel} · ${ambientBgm.isPlaying ? 'Đang phát' : 'Tạm dừng'}`;
    const effectiveBgmDuration =
      ambientBgm.durationS > 0
        ? ambientBgm.durationS
        : (ambientActiveTrack.duration_s ?? 0);
    const clampedBgmCurrent =
      effectiveBgmDuration > 0
        ? Math.max(0, Math.min(ambientBgm.currentTimeS, effectiveBgmDuration))
        : 0;
    const bgmSeekPct =
      effectiveBgmDuration > 0
        ? Math.max(0, Math.min(100, (clampedBgmCurrent / effectiveBgmDuration) * 100))
        : 0;

    return (
      <aside
        className="bh-music-card bh-music-card--player"
        aria-label="Nhạc nền đang phát"
        data-testid="music-disc-ambient-player"
      >
        <div className="bh-music-player-head">
          <span
            className={`bh-music-vinyl-v4 ${ambientBgm.isPlaying ? 'is-playing' : 'is-paused'}`}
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
            <strong className="bh-music-player-title" title={ambientActiveTrack.title}>
              {ambientActiveTrack.title}
            </strong>
            <span className="bh-music-player-sub">{subText}</span>
          </div>

          <div className="bh-music-player-head-btns">
            <button
              type="button"
              className="bh-music-stop-coral"
              aria-label="Tắt nhạc nền"
              title="Dừng nhạc nền"
              onClick={ambientBgm.stop}
            >
              <IconStop size={11} />
            </button>
            <button
              type="button"
              className="bh-music-collapse-box"
              aria-label="Thu gọn bảng nhạc nền"
              title="Thu gọn về đĩa nhỏ"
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
            aria-label="Tiến độ nhạc nền"
            min={0}
            max={effectiveBgmDuration > 0 ? Math.ceil(effectiveBgmDuration) : 100}
            value={Math.floor(clampedBgmCurrent)}
            disabled
            style={{ '--seek-pct': `${bgmSeekPct}%` } as React.CSSProperties}
            onChange={() => {}}
          />
          <div className="bh-music-seek-times">
            <span>{formatMusicTime(clampedBgmCurrent, '00:00')}</span>
            <span>{effectiveBgmDuration > 0 ? formatMusicTime(effectiveBgmDuration) : '--:--'}</span>
          </div>
        </div>

        <div className="bh-music-player-controls">
          <div className="bh-music-vol-group">
            <button
              type="button"
              className="bh-music-icon-bare"
              aria-label={ambientBgm.volume <= 0 ? 'Bật tiếng nhạc nền không khí' : 'Tắt tiếng nhạc nền không khí'}
              onClick={handleToggleBgmMute}
            >
              {ambientBgm.volume <= 0 ? <IconVolumeOff size={14} /> : <IconVolume size={14} />}
            </button>
            <input
              type="range"
              className="bh-music-strip-vol"
              aria-label="Âm lượng nhạc nền không khí"
              min={0}
              max={100}
              value={ambientVolumePct}
              style={{ '--vol-pct': `${ambientVolumePct}%` } as React.CSSProperties}
              onChange={(e) => ambientBgm.setVolume(Number(e.target.value) / 100)}
            />
          </div>

          <div className="bh-music-transport">
            <button
              type="button"
              className="bh-music-skip-btn"
              aria-label="Bài nhạc nền trước"
              onClick={ambientBgm.prevTrack}
            >
              <IconSkipBack size={15} />
            </button>
            <button
              type="button"
              className="bh-music-play-primary"
              aria-label={ambientBgm.isPlaying ? 'Tạm dừng nhạc nền' : 'Tiếp tục nhạc nền'}
              onClick={() => void ambientBgm.togglePause()}
            >
              {ambientBgm.isPlaying ? <IconPause size={18} /> : <IconPlay size={18} />}
            </button>
            <button
              type="button"
              className="bh-music-skip-btn"
              aria-label="Bài nhạc nền tiếp"
              onClick={ambientBgm.nextTrack}
            >
              <IconSkipForward size={15} />
            </button>
          </div>

          <div className="bh-music-vol-pct-wrap">
            <span className="bh-music-vol-pct">{ambientVolumePct}%</span>
          </div>
        </div>

        {renderSecondaryLayerBar('ambient')}
      </aside>
    );
  };

  const renderDrawer = (morphed: boolean) => {
    if (!drawerOpen) {
      return null;
    }
    const showAmbientTab = Boolean(ambientBgm) && drawerSourceTab === 'ambient';
    const bottomPlayer = !morphed
      ? null
      : showAmbientTab
        ? ambientActiveTrack
          ? renderAmbientPlayerCard()
          : activeMusic
            ? renderPlayerCard()
            : null
        : activeMusic
          ? renderPlayerCard()
          : ambientActiveTrack
            ? renderAmbientPlayerCard()
            : null;
    return (
      <div
        className={`bh-music-drawer music-quick-drawer ${
          morphed ? 'bh-music-drawer--morphed' : ''
        }`.trim()}
        role="dialog"
        aria-label="Chọn bài nhạc phát nhanh"
        data-testid="music-quick-drawer"
      >
        {showAmbientTab ? renderAmbientQueueCard(morphed) : renderQueueCard(morphed)}
        {bottomPlayer}
      </div>
    );
  };

  if (!activeMusic && ambientOnlyActive && ambientBgm && ambientActiveTrack) {
    if (drawerOpen) {
      return (
        <div className="music-disc-idle-anchor bh-music-anchor" ref={drawerRootRef}>
          {renderDrawer(true)}
        </div>
      );
    }
    return (
      <div className="music-disc-idle-anchor" ref={drawerRootRef}>
        <button
          type="button"
          className="music-disc-collapsed-badge music-disc-collapsed-badge--ambient"
          aria-label="Mở trình phát nhạc nền"
          aria-expanded={false}
          data-testid="music-disc-collapsed-badge"
          title={`${ambientActiveTrack.title} · ${ambientVolumePct}%`}
          onClick={openDrawerWithDefaultTab}
        >
          <span
            className={`bh-music-vinyl-shell bh-music-vinyl-shell--badge ${
              ambientBgm.isPlaying ? 'is-playing' : 'is-paused'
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
  const layeredSuffix =
    ambientBgm?.isLayeredWithSongbook && ambientBgm.activeTrack
      ? ` + ${ambientBgm.activeTrack.title}`
      : '';
  const stripSub = playbackState.isDucked
    ? `${moodPreview} · Giảm nhẹ khi nói${layeredSuffix}`
    : effectiveDuration > 0
      ? `${formatMusicTime(clampedCurrent, '00:00')} · ${moodPreview}${layeredSuffix}`
      : `${moodPreview}${layeredSuffix}`;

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
          onClick={openDrawerWithDefaultTab}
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
