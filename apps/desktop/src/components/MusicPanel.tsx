import React, { useCallback, useState } from 'react';
import type {
  ActiveMusicState,
  AmbientBgmKind,
  AmbientBgmPlayMode,
  AmbientBgmTrack,
  MusicPlaybackState,
  SidecarConnectionInfo,
  SongEntry,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import {
  IconArrowLeft,
  IconPause,
  IconPlay,
  IconSkipBack,
  IconSkipForward,
  IconVolume,
} from './Icons';
import { SongbookSection } from './SongbookSection';

export interface MusicPanelProps {
  characterId: string;
  characterShortName: string;
  connection: SidecarConnectionInfo | null;
  activeMusic: ActiveMusicState | null;
  songbookPlaybackState?: MusicPlaybackState;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onStopMusic?: () => void;
  onMusicVolumeSync?: (volume: number) => void;
  bgmTracks: AmbientBgmTrack[];
  bgmActiveTrack: AmbientBgmTrack | null;
  bgmIsPlaying: boolean;
  bgmIsPaused: boolean;
  bgmIsYieldedToSongbook: boolean;
  bgmIsLayeredWithSongbook: boolean;
  bgmVolume: number;
  bgmPlayMode: AmbientBgmPlayMode;
  bgmAutoResume: boolean;
  bgmIsUploading?: boolean;
  onPlayBgmTrack: (trackId: string) => void | Promise<void>;
  onToggleBgmPause: () => void | Promise<void>;
  onPrevBgmTrack?: () => void;
  onNextBgmTrack?: () => void;
  onStopBgm: () => void;
  onBgmVolumeChange: (volume: number) => void;
  onBgmPlayModeChange: (mode: AmbientBgmPlayMode) => void;
  onBgmAutoResumeChange: (enabled: boolean) => void;
  onUploadBgmTrack: (
    file: File,
    options?: { title?: string; kind?: AmbientBgmKind },
  ) => Promise<AmbientBgmTrack>;
  onUpdateBgmTrack: (
    trackId: string,
    patch: { title?: string; kind?: AmbientBgmKind },
  ) => Promise<AmbientBgmTrack>;
  onDeleteBgmTrack: (trackId: string) => Promise<void>;
  onBackToStage: () => void;
}

type MusicSubTab = 'bgm' | 'songbook';

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
    return '--:--';
  }
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const MusicPanel: React.FC<MusicPanelProps> = ({
  characterId,
  characterShortName,
  connection,
  activeMusic,
  songbookPlaybackState,
  onPlayMusicEntry,
  onStopMusic,
  onMusicVolumeSync,
  bgmTracks,
  bgmActiveTrack,
  bgmIsPlaying,
  bgmIsPaused,
  bgmIsYieldedToSongbook,
  bgmIsLayeredWithSongbook,
  bgmVolume,
  bgmPlayMode,
  bgmAutoResume,
  bgmIsUploading = false,
  onPlayBgmTrack,
  onToggleBgmPause,
  onPrevBgmTrack,
  onNextBgmTrack,
  onStopBgm,
  onBgmVolumeChange,
  onBgmPlayModeChange,
  onBgmAutoResumeChange,
  onUploadBgmTrack,
  onUpdateBgmTrack,
  onDeleteBgmTrack,
  onBackToStage,
}) => {
  const [subTab, setSubTab] = useState<MusicSubTab>('bgm');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadIsNature, setUploadIsNature] = useState(false);
  const [statusToast, setStatusToast] = useState<{
    variant: 'info' | 'success';
    title: string;
    subtitle?: string;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const bgmVolPct = Math.round(bgmVolume * 100);
  const songVolPct = Math.round((songbookPlaybackState?.volume ?? 0.75) * 100);
  const isSongbookLive = Boolean(activeMusic && (songbookPlaybackState?.isPlaying ?? true));

  const bgmStateLabel = !bgmActiveTrack
    ? 'Tắt'
    : bgmIsYieldedToSongbook
      ? 'Nhường Tủ nhạc'
      : bgmIsLayeredWithSongbook
        ? `Chạy nền · ${bgmVolPct}%`
        : bgmIsPaused
          ? 'Tạm dừng'
          : `Đang phát · ${bgmVolPct}%`;

  const handleSongbookNotify = useCallback(
    (notice: { variant: 'info' | 'success' | 'error'; title: string; subtitle?: string }) => {
      if (notice.variant === 'error') {
        setErrorMessage(notice.subtitle ?? notice.title);
      } else {
        setErrorMessage(null);
        setStatusToast({
          variant: notice.variant,
          title: notice.title,
          subtitle: notice.subtitle,
        });
      }
    },
    [],
  );

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadFile) {
      setErrorMessage('Vui lòng chọn tệp âm thanh MP3, OGG, WAV hoặc FLAC.');
      return;
    }
    try {
      setErrorMessage(null);
      const created = await onUploadBgmTrack(uploadFile, {
        title: uploadTitle.trim() || undefined,
        kind: uploadIsNature ? 'nature' : 'music',
      });
      setUploadFile(null);
      setUploadTitle('');
      setUploadIsNature(false);
      setUploadOpen(false);
      setStatusToast({
        variant: 'success',
        title: 'Đã thêm nhạc nền mới.',
        subtitle: created.title,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể thêm bài nhạc nền này.',
      );
    }
  };

  return (
    <section
      className="dock-panel-overlay settings-byok-panel music-panel"
      aria-label="Âm nhạc"
    >
      <div className="settings-header-row">
        <div>
          <h2 className="panel-heading">Âm nhạc</h2>
          <p className="settings-section-subtitle">
            Chọn nhạc nền không khí chạy liên tục và quản lý tủ nhạc cá nhân của {characterShortName}.
          </p>
        </div>
        <button type="button" className="overlay-btn-secondary" onClick={onBackToStage}>
          <IconArrowLeft size={14} />
          <span>Về Trang chủ</span>
        </button>
      </div>

      {errorMessage && (
        <FloatingToastBanner
          toastId="music-error-toast"
          variant="error"
          title="Không thể cập nhật âm nhạc"
          subtitle={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      )}

      {statusToast && (
        <FloatingToastBanner
          toastId="music-status-toast"
          variant={statusToast.variant}
          title={statusToast.title}
          subtitle={statusToast.subtitle}
          onDismiss={() => setStatusToast(null)}
        />
      )}

      <div className="settings-shell">
        <aside className="settings-sidebar" aria-label="Danh mục âm nhạc">
          <div className="settings-nav-list" role="tablist" aria-label="Nhóm âm nhạc">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'bgm'}
              className={`settings-nav-item ${subTab === 'bgm' ? 'settings-nav-item--active' : ''}`}
              onClick={() => setSubTab('bgm')}
            >
              <span className="settings-nav-text">
                <span className="settings-nav-title">Nhạc nền</span>
                <span className="settings-nav-sub">
                  {bgmTracks.length} bài mặc định &amp; tự thêm
                </span>
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'songbook'}
              className={`settings-nav-item ${subTab === 'songbook' ? 'settings-nav-item--active' : ''}`}
              onClick={() => setSubTab('songbook')}
            >
              <span className="settings-nav-text">
                <span className="settings-nav-title">Tủ nhạc</span>
                <span className="settings-nav-sub">
                  Bài hát · {characterShortName} bật theo yêu cầu
                </span>
              </span>
            </button>
          </div>

          <div className="bh-audio-layers-card" aria-label="Trạng thái 2 lớp âm thanh">
            <span className="bh-audio-layers-kicker">ĐANG PHÁT</span>

            <div className="bh-audio-layer-item">
              <div className="bh-audio-layer-top">
                <span className="bh-audio-layer-label">Nhạc nền</span>
                <span
                  className={`bh-audio-layer-state ${
                    bgmActiveTrack && !bgmIsPaused && !bgmIsYieldedToSongbook ? 'is-live' : ''
                  }`}
                >
                  {bgmStateLabel}
                </span>
              </div>
              <span className={`bh-audio-layer-track ${bgmActiveTrack ? '' : 'is-idle'}`}>
                {bgmActiveTrack ? bgmActiveTrack.title : 'Chưa bật bài nào'}
              </span>
            </div>

            <div className="bh-audio-layer-item">
              <div className="bh-audio-layer-top">
                <span className="bh-audio-layer-label">Tủ nhạc</span>
                <span className={`bh-audio-layer-state ${isSongbookLive ? 'is-live' : ''}`}>
                  {isSongbookLive ? `Đang phát · ${songVolPct}%` : 'Đang tắt'}
                </span>
              </div>
              <span className={`bh-audio-layer-track ${activeMusic ? '' : 'is-idle'}`}>
                {activeMusic ? activeMusic.title : 'Chưa phát bài hát nào'}
              </span>
            </div>
          </div>

          <div className="settings-vault-card">
            <span>
              Nhạc nền giai điệu tự tạm dừng khi phát Tủ nhạc. Tiếng mưa &amp; thiên nhiên vẫn giữ chạy nhẹ bên dưới.
            </span>
          </div>
        </aside>

        <div className="settings-content" role="tabpanel">
          {subTab === 'bgm' ? (
            <>
              <section className="bh-char-section" aria-label="Điều khiển nhạc nền">
                <h3 className="bh-section-heading">
                  <span className="bh-section-heading-text">Điều khiển phát</span>
                  <span className="bh-section-heading-line" aria-hidden="true" />
                  <span className="bh-section-heading-meta">
                    {!bgmActiveTrack
                      ? 'Đã tắt'
                      : bgmIsYieldedToSongbook
                        ? 'Đang nhường Tủ nhạc'
                        : bgmIsLayeredWithSongbook
                          ? 'Chạy song song Tủ nhạc'
                          : bgmIsPaused
                            ? 'Tạm dừng'
                            : 'Đang phát'}
                  </span>
                </h3>

                <div className="bh-bgm-nowbar" role="region" aria-label="Thanh phát nhạc nền">
                  <div className="bh-bgm-nowbar-info">
                    <span
                      className={`bh-music-vinyl-shell bh-music-vinyl-shell--sm ${
                        bgmActiveTrack && bgmIsPlaying && !bgmIsPaused && !bgmIsYieldedToSongbook
                          ? 'is-playing'
                          : 'is-paused'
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
                    <div className="bh-bgm-nowbar-copy">
                      <span className="bh-bgm-nowbar-title">
                        {bgmActiveTrack ? bgmActiveTrack.title : 'Chưa chọn nhạc nền'}
                      </span>
                      <span className="bh-bgm-nowbar-sub">
                        {!bgmActiveTrack
                          ? 'Chọn một bài bên dưới để bắt đầu'
                          : bgmIsYieldedToSongbook
                            ? 'Tự tạm dừng vì Tủ nhạc đang phát'
                            : bgmIsLayeredWithSongbook
                              ? 'Âm thanh thiên nhiên · chạy song song'
                              : bgmActiveTrack.subtitle || 'Nhạc nền không khí'}
                      </span>
                    </div>
                  </div>

                  <div className="bh-bgm-nowbar-transport">
                    <button
                      type="button"
                      className="bh-bgm-nowbar-skip"
                      aria-label="Bài nhạc nền trước"
                      disabled={!bgmActiveTrack || bgmTracks.length <= 1 || !onPrevBgmTrack}
                      onClick={() => onPrevBgmTrack?.()}
                    >
                      <IconSkipBack size={14} />
                    </button>
                    <button
                      type="button"
                      className="bh-bgm-nowbar-play"
                      aria-label={
                        bgmActiveTrack && bgmIsPlaying && !bgmIsPaused
                          ? 'Tạm dừng nhạc nền'
                          : 'Phát nhạc nền'
                      }
                      disabled={!bgmActiveTrack && bgmTracks.length === 0}
                      onClick={() => {
                        if (bgmActiveTrack) {
                          void onToggleBgmPause();
                        } else if (bgmTracks[0]) {
                          void onPlayBgmTrack(bgmTracks[0].track_id);
                        }
                      }}
                    >
                      {bgmActiveTrack && bgmIsPlaying && !bgmIsPaused ? (
                        <IconPause size={15} />
                      ) : (
                        <IconPlay size={15} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="bh-bgm-nowbar-skip"
                      aria-label="Bài nhạc nền tiếp"
                      disabled={!bgmActiveTrack || bgmTracks.length <= 1 || !onNextBgmTrack}
                      onClick={() => onNextBgmTrack?.()}
                    >
                      <IconSkipForward size={14} />
                    </button>
                  </div>

                  <div className="bh-bgm-nowbar-right">
                    <IconVolume size={14} />
                    <input
                      type="range"
                      aria-label="Âm lượng nhạc nền"
                      className="bh-mono-range bh-bgm-nowbar-vol"
                      min={0}
                      max={100}
                      step={5}
                      value={bgmVolPct}
                      onChange={(e) => onBgmVolumeChange(Number(e.target.value) / 100)}
                    />
                    <span className="bh-song-volume-pct">{bgmVolPct}%</span>
                    <span className="bh-bgm-nowbar-sep" aria-hidden="true" />
                    <button
                      type="button"
                      className="bh-bgm-nowbar-stop"
                      disabled={!bgmActiveTrack}
                      onClick={onStopBgm}
                    >
                      Tắt
                    </button>
                  </div>
                </div>

                <div className="bh-hairline-row">
                  <div className="bh-hairline-copy">
                    <span className="bh-hairline-title">Bật nhạc nền</span>
                    <span className="bh-hairline-sub">
                      {bgmActiveTrack
                        ? 'Đang bật · gạt tắt để dừng hẳn và không tự phát lại'
                        : 'Đã tắt hẳn · gạt bật để phát ngay nhạc nền mặc định'}
                    </span>
                  </div>
                  <label className="bh-switch-label">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-checked={Boolean(bgmActiveTrack)}
                      aria-label="Bật nhạc nền"
                      className="bh-switch-input"
                      checked={Boolean(bgmActiveTrack)}
                      disabled={!bgmActiveTrack && bgmTracks.length === 0}
                      onChange={(e) => {
                        if (e.target.checked) {
                          if (bgmTracks[0]) {
                            void onPlayBgmTrack(bgmTracks[0].track_id);
                          }
                        } else {
                          onStopBgm();
                        }
                      }}
                    />
                  </label>
                </div>

                <div className="bh-hairline-row">
                  <div className="bh-hairline-copy">
                    <span className="bh-hairline-title">Chế độ phát</span>
                    <span className="bh-hairline-sub">
                      Nhỏ dần 3 giây cuối bài rồi mới lặp hoặc chuyển bài kế
                    </span>
                  </div>
                  <div className="bh-bgm-mode-seg" role="group" aria-label="Chế độ phát">
                    <button
                      type="button"
                      className={`bh-bgm-mode-btn ${bgmPlayMode === 'loop_one' ? 'is-active' : ''}`}
                      aria-pressed={bgmPlayMode === 'loop_one'}
                      onClick={() => onBgmPlayModeChange('loop_one')}
                    >
                      Lặp 1 bài
                    </button>
                    <button
                      type="button"
                      className={`bh-bgm-mode-btn ${bgmPlayMode === 'sequence' ? 'is-active' : ''}`}
                      aria-pressed={bgmPlayMode === 'sequence'}
                      onClick={() => onBgmPlayModeChange('sequence')}
                    >
                      Phát lần lượt
                    </button>
                  </div>
                </div>

                <div className="bh-hairline-row">
                  <div className="bh-hairline-copy">
                    <span className="bh-hairline-title">Tự bật lại khi mở ứng dụng</span>
                    <span className="bh-hairline-sub">
                      Tự phát tiếp bài đang bật lần trước · đã tắt hẳn thì không tự bật
                    </span>
                  </div>
                  <label className="bh-switch-label">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-checked={bgmAutoResume}
                      aria-label="Tự bật lại khi mở ứng dụng"
                      className="bh-switch-input"
                      checked={bgmAutoResume}
                      onChange={(e) => onBgmAutoResumeChange(e.target.checked)}
                    />
                  </label>
                </div>
              </section>

              <section className="bh-char-section" aria-label="Danh sách nhạc nền">
                <h3 className="bh-section-heading">
                  <span className="bh-section-heading-text">Danh sách nhạc nền</span>
                  <span className="bh-section-heading-line" aria-hidden="true" />
                  <span className="bh-section-heading-meta">{bgmTracks.length} bài</span>
                </h3>

                <div className="bh-song-tray">
                  <div className="bh-bgm-col-head" aria-hidden="true">
                    <span style={{ textAlign: 'center' }}>Phát</span>
                    <span>Tên bài</span>
                    <span>Phân loại</span>
                    <span style={{ textAlign: 'right' }}>Thời lượng</span>
                  </div>
                  <ul className="bh-song-list">
                    {bgmTracks.map((track, idx) => {
                      const isSelected = bgmActiveTrack?.track_id === track.track_id;
                      const isRowPlaying = isSelected && bgmIsPlaying && !bgmIsPaused && !bgmIsYieldedToSongbook;
                      const subBase = track.subtitle || (track.is_builtin ? 'Nhạc nền' : 'Tự thêm từ máy');
                      return (
                        <li
                          key={track.track_id}
                          className={`bh-bgm-row ${isSelected ? 'is-playing' : ''}`}
                        >
                          <button
                            type="button"
                            className={`bh-song-play-btn ${isRowPlaying ? 'is-playing' : ''}`}
                            aria-label={isRowPlaying ? `Tạm dừng ${track.title}` : `Phát ${track.title}`}
                            onClick={() => {
                              if (isSelected) {
                                void onToggleBgmPause();
                              } else {
                                void onPlayBgmTrack(track.track_id);
                              }
                            }}
                          >
                            {isRowPlaying ? (
                              <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
                                <rect x="2.2" y="1.8" width="2.2" height="8.4" rx="0.6" fill="currentColor" />
                                <rect x="7.6" y="1.8" width="2.2" height="8.4" rx="0.6" fill="currentColor" />
                              </svg>
                            ) : (
                              <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
                                <path d="M3 1.8l7.2 4.2L3 10.2z" fill="currentColor" />
                              </svg>
                            )}
                          </button>

                          <div className="bh-song-info">
                            <span className="bh-song-title">{track.title}</span>
                            <span className={`bh-song-sub ${isSelected ? 'is-playing' : ''}`}>
                              {isSelected ? (
                                <>
                                  <span className="bh-song-playing-dot" aria-hidden="true" />
                                  <span>
                                    {bgmIsPaused
                                      ? 'Tạm dừng'
                                      : bgmIsYieldedToSongbook
                                        ? 'Tạm nhường Tủ nhạc'
                                        : 'Đang phát'}{' '}
                                    · {subBase}
                                  </span>
                                </>
                              ) : (
                                <span>
                                  {String(idx + 1).padStart(2, '0')} · {subBase}
                                </span>
                              )}
                            </span>
                          </div>

                          {track.is_builtin ? (
                            <span
                              className={`bh-bgm-kind-label ${
                                track.kind === 'nature' ? 'is-nature' : ''
                              }`}
                            >
                              {track.kind === 'nature' ? 'Thiên nhiên · chạy nền' : 'Nhạc nền mặc định'}
                            </span>
                          ) : (
                            <select
                              className="bh-song-mood-select"
                              aria-label={`Phân loại ${track.title}`}
                              value={track.kind}
                              onChange={(e) => {
                                void onUpdateBgmTrack(track.track_id, {
                                  kind: e.target.value as AmbientBgmKind,
                                });
                              }}
                            >
                              <option value="music">Nhạc nền</option>
                              <option value="nature">Thiên nhiên · chạy nền</option>
                            </select>
                          )}

                          <div className="bh-bgm-end-cell">
                            <span className="bh-bgm-dur">{formatDuration(track.duration_s)}</span>
                            {!track.is_builtin && (
                              <button
                                type="button"
                                className="bh-text-action bh-text-action--danger bh-song-delete-btn"
                                aria-label={`Xoá ${track.title}`}
                                onClick={() => {
                                  void onDeleteBgmTrack(track.track_id).catch((err) => {
                                    setErrorMessage(
                                      err instanceof Error ? err.message : 'Không thể xoá bài này.',
                                    );
                                  });
                                }}
                              >
                                Xoá
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                <div className="bh-song-footer">
                  <button
                    type="button"
                    className="bh-pill-outline bh-song-add-btn"
                    onClick={() => setUploadOpen((prev) => !prev)}
                  >
                    {uploadOpen ? '− Thu gọn thêm nhạc nền' : '+ Thêm nhạc nền từ máy'}
                  </button>

                  {uploadOpen && (
                    <form
                      className="bh-song-upload-form"
                      onSubmit={(e) => {
                        void handleUploadSubmit(e);
                      }}
                    >
                      <div className="bh-song-upload-file-row">
                        <input
                          type="file"
                          className="songbook-file-input"
                          aria-label="Chọn tệp nhạc nền"
                          accept=".mp3,.ogg,.wav,.flac,audio/mpeg,audio/ogg,audio/wav,audio/flac"
                          onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                        />
                      </div>
                      <div className="bh-song-upload-row">
                        <input
                          type="text"
                          className="bh-line-input"
                          placeholder="Tên bài nhạc nền (MP3 / OGG / WAV / FLAC)"
                          value={uploadTitle}
                          onChange={(e) => setUploadTitle(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="bh-pill-primary"
                          disabled={bgmIsUploading}
                        >
                          {bgmIsUploading ? 'Đang lưu…' : 'Lưu vào nhạc nền'}
                        </button>
                      </div>
                      <label className="bh-bgm-checkbox-row">
                        <input
                          type="checkbox"
                          checked={uploadIsNature}
                          onChange={(e) => setUploadIsNature(e.target.checked)}
                        />
                        <span>
                          Giữ chạy song song khi phát Tủ nhạc (chọn cho tiếng mưa, gió, thiên nhiên)
                        </span>
                      </label>
                    </form>
                  )}
                </div>
              </section>
            </>
          ) : (
            <>
              <SongbookSection
                characterId={characterId}
                characterShortName={characterShortName}
                connection={connection}
                activeMusic={activeMusic}
                onPlayMusicEntry={onPlayMusicEntry}
                onStopMusic={onStopMusic}
                onMusicVolumeSync={onMusicVolumeSync}
                onNotify={handleSongbookNotify}
              />
              <div className="bh-song-voice-tip">
                <span>
                  <strong>Gọi nhạc bằng giọng nói hoặc chat:</strong> nói «bật nhạc thư giãn», «mở bài sôi động» hoặc tên bài bất kỳ — {characterShortName} sẽ tự tìm trong Tủ nhạc và tạm nhường Nhạc nền.
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
};
