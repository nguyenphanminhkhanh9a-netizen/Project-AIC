import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import { analyzeAudioDsp } from '../lib/audioAnalyzer';
import type {
  ActiveMusicState,
  MusicMood,
  SidecarConnectionInfo,
  SongbookSettings,
  SongEntry,
} from '../lib/types';

export interface SongbookSectionProps {
  characterId: string;
  characterShortName?: string;
  connection?: SidecarConnectionInfo | null;
  activeMusic?: ActiveMusicState | null;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onStopMusic?: () => void;
  onMusicVolumeSync?: (volume: number) => void;
  onNotify?: (notice: {
    variant: 'info' | 'success' | 'error';
    title: string;
    subtitle?: string;
  }) => void;
}

const DEFAULT_SETTINGS: SongbookSettings = {
  comfort_offer_enabled: true,
  music_volume: 0.75,
  local_music_dir: null,
  has_local_music_dir: false,
  local_music_folder_name: null,
};

const MOOD_LABELS_VI: Record<MusicMood, string> = {
  soothing: 'Êm dịu',
  melancholy: 'Trầm lắng',
  chill: 'Thư giãn',
  upbeat: 'Sôi động',
};

const MOOD_OPTIONS: MusicMood[] = ['soothing', 'melancholy', 'chill', 'upbeat'];

export const SongbookSection: React.FC<SongbookSectionProps> = ({
  characterId,
  characterShortName = 'Miku',
  connection = null,
  activeMusic = null,
  onPlayMusicEntry,
  onStopMusic,
  onMusicVolumeSync,
  onNotify,
}) => {
  const connHost = connection?.host;
  const connPort = connection?.port;
  const connToken = connection?.sessionToken;
  const connVersion = connection?.version ?? '0.5.0';
  const api = useMemo(
    () =>
      connHost && connPort != null && connToken
        ? new SidecarApiClient({
            host: connHost,
            port: connPort,
            sessionToken: connToken,
            version: connVersion,
          })
        : null,
    [connHost, connPort, connToken, connVersion],
  );

  const [songs, setSongs] = useState<SongEntry[]>([]);
  const [settings, setSettings] = useState<SongbookSettings>(DEFAULT_SETTINGS);
  const [volumeDraft, setVolumeDraft] = useState<number>(DEFAULT_SETTINGS.music_volume);
  const [loading, setLoading] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);

  const [dirEditorOpen, setDirEditorOpen] = useState<boolean>(false);
  const [localDirInput, setLocalDirInput] = useState<string>('');
  const [uploadOpen, setUploadOpen] = useState<boolean>(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [titleInput, setTitleInput] = useState<string>('');
  const [artistInput, setArtistInput] = useState<string>('');
  const [moodInput, setMoodInput] = useState<string>('');
  const [aliasesInput, setAliasesInput] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onNotifyRef = useRef(onNotify);
  const onMusicVolumeSyncRef = useRef(onMusicVolumeSync);

  useEffect(() => {
    onNotifyRef.current = onNotify;
    onMusicVolumeSyncRef.current = onMusicVolumeSync;
  }, [onNotify, onMusicVolumeSync]);

  const loadMusicLibrary = useCallback(async () => {
    if (!api) {
      return;
    }
    setLoading(true);
    try {
      const res = await api.getCharacterSongs(characterId);
      setSongs(res.songs);
      setSettings(res.settings);
      setVolumeDraft(res.settings.music_volume);
      onMusicVolumeSyncRef.current?.(res.settings.music_volume);
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể tải Hộp Nhạc',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setLoading(false);
    }
  }, [api, characterId]);

  useEffect(() => {
    void loadMusicLibrary();
  }, [loadMusicLibrary]);

  const handleSaveSettings = async (
    patch: Partial<Pick<SongbookSettings, 'comfort_offer_enabled' | 'music_volume' | 'local_music_dir'>>,
  ) => {
    if (!api) {
      return;
    }
    setSavingSettings(true);
    try {
      const updated = await api.updateSongbookSettings(characterId, patch);
      setSettings(updated);
      setVolumeDraft(updated.music_volume);
      onMusicVolumeSyncRef.current?.(updated.music_volume);
      if ('local_music_dir' in patch) {
        setLocalDirInput('');
        setDirEditorOpen(false);
        await loadMusicLibrary();
      }
      onNotifyRef.current?.({
        variant: 'success',
        title: 'Đã lưu cài đặt Hộp Nhạc',
      });
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể lưu cài đặt Hộp Nhạc',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const commitVolumeDraft = () => {
    if (!api || Math.abs(volumeDraft - settings.music_volume) < 0.001) {
      return;
    }
    void handleSaveSettings({ music_volume: volumeDraft });
  };

  const handleScanLocalDir = () => {
    const trimmed = localDirInput.trim();
    if (trimmed) {
      void handleSaveSettings({ local_music_dir: trimmed });
      return;
    }
    if (settings.has_local_music_dir) {
      void loadMusicLibrary();
    }
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api || !selectedFile) {
      return;
    }
    setUploading(true);
    try {
      const dsp = await analyzeAudioDsp(selectedFile);
      const created = await api.uploadCharacterSong(characterId, {
        file: selectedFile,
        title: titleInput.trim() || undefined,
        artist: artistInput.trim() || undefined,
        mood: (moodInput as MusicMood) || undefined,
        aliases: aliasesInput.trim() || undefined,
        dspBpm: dsp.bpm,
        dspRms: dsp.rms,
        dspBrightnessHz: dsp.brightnessHz,
        dspDurationS: dsp.durationS,
      });
      setSongs((prev) => [...prev, created]);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setTitleInput('');
      setArtistInput('');
      setMoodInput('');
      setAliasesInput('');
      setUploadOpen(false);
      onNotifyRef.current?.({
        variant: 'success',
        title: `Đã thêm bài nhạc: ${created.title}`,
        subtitle: `Tâm trạng: ${MOOD_LABELS_VI[created.mood]}`,
      });
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể tải bài nhạc lên',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setUploading(false);
    }
  };

  const handleChangeMood = async (song: SongEntry, nextMood: MusicMood) => {
    if (!api || song.mood === nextMood) {
      return;
    }
    try {
      const updated = await api.updateCharacterSong(characterId, song.id, { mood: nextMood });
      setSongs((prev) => prev.map((item) => (item.id === song.id ? updated : item)));
      onNotifyRef.current?.({
        variant: 'info',
        title: `Đã đổi tâm trạng "${updated.title}" sang ${MOOD_LABELS_VI[updated.mood]}.`,
      });
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể đổi tâm trạng bài nhạc',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const handleDelete = async (song: SongEntry) => {
    if (!api) {
      return;
    }
    try {
      await api.deleteCharacterSong(characterId, song.id);
      setSongs((prev) => prev.filter((item) => item.id !== song.id));
      if (activeMusic?.songId === song.id) {
        onStopMusic?.();
      }
      onNotifyRef.current?.({
        variant: 'info',
        title: `Đã xoá bài nhạc: ${song.title}`,
      });
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể xoá bài nhạc',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const canScanLocalDir = Boolean(localDirInput.trim()) || settings.has_local_music_dir;
  const safeVolumePct = Number.isFinite(volumeDraft) ? Math.round(volumeDraft * 100) : 75;
  const folderDisplay = settings.has_local_music_dir
    ? `${settings.local_music_folder_name ?? settings.local_music_dir ?? 'Thư mục máy'} · ${songs.length} bài`
    : 'Chưa chọn thư mục nhạc';

  return (
    <section className="bh-char-section songbook-section" aria-label="Hộp Nhạc Đồng Hành">
      <h3 className="bh-section-heading">
        <span className="bh-section-heading-text">Hộp nhạc đồng hành</span>
        <span className="bh-section-heading-line" aria-hidden="true" />
        <span className="bh-section-heading-meta">{songs.length} bài nhạc</span>
      </h3>

      <div className="bh-hairline-row">
        <div className="bh-hairline-copy">
          <span className="bh-hairline-title">Gợi ý nhạc an ủi khi bạn buồn</span>
          <span className="bh-hairline-sub">{characterShortName} sẽ hỏi trước, không tự bật</span>
        </div>
        <label className="bh-switch-label">
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.comfort_offer_enabled}
            aria-label="Đề xuất nhạc an ủi khi buồn sâu"
            className="bh-switch-input"
            checked={settings.comfort_offer_enabled}
            disabled={savingSettings || !api}
            onChange={(e) =>
              void handleSaveSettings({ comfort_offer_enabled: e.target.checked })
            }
          />
        </label>
      </div>

      <div className="bh-hairline-row">
        <span className="bh-hairline-title">Âm lượng mặc định</span>
        <div className="bh-song-volume-inline">
          <input
            type="range"
            className="bh-mono-range"
            aria-label="Âm lượng nhạc nền mặc định"
            min={0}
            max={100}
            step={5}
            value={safeVolumePct}
            disabled={!api}
            onChange={(e) => {
              const nextVol = Number(e.target.value) / 100;
              setVolumeDraft(nextVol);
              onMusicVolumeSync?.(nextVol);
            }}
            onPointerUp={commitVolumeDraft}
            onKeyUp={commitVolumeDraft}
            onBlur={commitVolumeDraft}
          />
          <span className="bh-song-volume-pct">{safeVolumePct}%</span>
        </div>
      </div>

      <div className="bh-hairline-row bh-hairline-row--last">
        <div className="bh-hairline-copy">
          <span className="bh-hairline-title">Thư mục nhạc</span>
          <span className="bh-hairline-sub">{folderDisplay}</span>
        </div>
        <button
          type="button"
          className="bh-pill-subtle bh-pill-compact"
          aria-expanded={dirEditorOpen}
          onClick={() => setDirEditorOpen((prev) => !prev)}
        >
          Đổi
        </button>
      </div>

      {dirEditorOpen && (
        <div className="bh-inline-path-row">
          <input
            type="text"
            className="bh-line-input"
            aria-label="Đường dẫn thư mục nhạc cục bộ"
            placeholder="Ví dụ: D:\Music\Chill"
            value={localDirInput}
            onChange={(e) => setLocalDirInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleScanLocalDir();
              }
            }}
          />
          <button
            type="button"
            className="bh-pill-outline"
            disabled={savingSettings || !api || !canScanLocalDir}
            onClick={handleScanLocalDir}
          >
            Quét thư mục
          </button>
          {settings.has_local_music_dir && (
            <button
              type="button"
              className="bh-text-action bh-text-action--danger"
              disabled={savingSettings || !api}
              onClick={() => void handleSaveSettings({ local_music_dir: '' })}
            >
              Gỡ
            </button>
          )}
        </div>
      )}

      <div className="bh-song-list-head">
        <span className="bh-song-list-kicker">
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M9 18V5l12-2v13" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="16" r="3" />
          </svg>
          <span>DANH SÁCH PHÁT</span>
        </span>
        <span className="bh-song-list-hint">{songs.length} bài</span>
      </div>

      <div className="bh-song-tray">
        {loading ? (
          <p className="bh-song-empty">Đang tải danh sách nhạc…</p>
        ) : songs.length === 0 ? (
          <p className="bh-song-empty">
            Chưa có bài nhạc nào. Hãy thêm tệp âm thanh hoặc trỏ thư mục nhạc ở trên.
          </p>
        ) : (
          <>
            <div className="bh-song-col-head" aria-hidden="true">
              <span className="bh-song-col-head-center">Phát</span>
              <span>Tên bài hát</span>
              <span>Tâm trạng</span>
              <span className="bh-song-col-head-end">Xoá</span>
            </div>
            <ul className="bh-song-list" aria-label="Danh sách bài nhạc trong hộp nhạc">
              {songs.map((song, index) => {
                const isPlayingThis = activeMusic?.songId === song.id;
                const isReadOnly = song.source === 'builtin' || song.source === 'vn_pack';
                const subParts: string[] = [];
                if (song.artist) {
                  subParts.push(song.artist);
                } else if (isReadOnly) {
                  subParts.push('Mặc định');
                }
                subParts.push(MOOD_LABELS_VI[song.mood]);
                if (song.mood_source === 'auto') {
                  subParts.push('Tự phân loại');
                }

                return (
                  <li
                    key={song.id}
                    className={isPlayingThis ? 'bh-song-row is-playing' : 'bh-song-row'}
                  >
                    <button
                      type="button"
                      className={isPlayingThis ? 'bh-song-play-btn is-playing' : 'bh-song-play-btn'}
                      aria-label={isPlayingThis ? 'Dừng' : 'Phát'}
                      title={isPlayingThis ? `Dừng ${song.title}` : `Phát ${song.title}`}
                      disabled={!isPlayingThis && !onPlayMusicEntry}
                      onClick={() =>
                        isPlayingThis ? onStopMusic?.() : void onPlayMusicEntry?.(song)
                      }
                    >
                      {isPlayingThis ? (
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
                      <span className="bh-song-title">{song.title}</span>
                      <span className={isPlayingThis ? 'bh-song-sub is-playing' : 'bh-song-sub'}>
                        {isPlayingThis ? (
                          <>
                            <span className="bh-song-playing-dot" aria-hidden="true" />
                            <span>{`Đang phát · ${subParts.join(' · ')}`}</span>
                          </>
                        ) : (
                          <span>{`${String(index + 1).padStart(2, '0')} · ${subParts.join(' · ')}`}</span>
                        )}
                      </span>
                    </div>

                    <select
                      className="bh-song-mood-select"
                      aria-label={`Đổi tâm trạng cho ${song.title}`}
                      value={song.mood}
                      disabled={!api || isReadOnly}
                      title={isReadOnly ? 'Bài nhạc tích hợp sẵn chỉ đọc' : undefined}
                      onChange={(e) => void handleChangeMood(song, e.target.value as MusicMood)}
                    >
                      {MOOD_OPTIONS.map((m) => (
                        <option key={m} value={m}>
                          {MOOD_LABELS_VI[m]}
                        </option>
                      ))}
                    </select>

                    {song.source === 'uploaded' ? (
                      <button
                        type="button"
                        className="bh-text-action bh-text-action--danger bh-song-delete-btn"
                        onClick={() => void handleDelete(song)}
                      >
                        Xoá
                      </button>
                    ) : (
                      <span aria-hidden="true" />
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>

      <div className="bh-song-footer">
        <button
          type="button"
          className="bh-pill-outline bh-song-add-btn"
          aria-expanded={uploadOpen}
          onClick={() => setUploadOpen((prev) => !prev)}
        >
          {uploadOpen ? '− Thu gọn thêm nhạc' : '+ Thêm bài nhạc'}
        </button>

        {uploadOpen && (
          <form className="bh-song-upload-form" onSubmit={(e) => void handleUpload(e)}>
            <div className="bh-song-upload-file-row">
              <input
                ref={fileInputRef}
                type="file"
                accept=".wav,.mp3,.ogg,.flac,audio/wav,audio/mpeg,audio/ogg,audio/flac"
                aria-label="Chọn tệp nhạc (.wav, .mp3, .ogg, .flac)"
                className="songbook-file-input"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="bh-song-upload-grid">
              <label className="bh-song-field">
                <span className="bh-song-field-label">Tên bài nhạc</span>
                <input
                  type="text"
                  className="bh-line-input"
                  placeholder="Để trống tự đọc từ tệp âm thanh"
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                />
              </label>
              <label className="bh-song-field">
                <span className="bh-song-field-label">Nghệ sĩ (tuỳ chọn)</span>
                <input
                  type="text"
                  className="bh-line-input"
                  placeholder="Ví dụ: nghệ sĩ hoặc tác giả"
                  value={artistInput}
                  onChange={(e) => setArtistInput(e.target.value)}
                />
              </label>
              <label className="bh-song-field">
                <span className="bh-song-field-label">Tâm trạng bài nhạc</span>
                <select
                  className="bh-song-mood-select"
                  aria-label="Tâm trạng bài nhạc"
                  value={moodInput}
                  onChange={(e) => setMoodInput(e.target.value)}
                >
                  <option value="">Tự phân loại sóng âm</option>
                  {MOOD_OPTIONS.map((m) => (
                    <option key={m} value={m}>
                      {MOOD_LABELS_VI[m]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="bh-song-field">
                <span className="bh-song-field-label">Tên gọi phụ</span>
                <input
                  type="text"
                  className="bh-line-input"
                  placeholder="Cách nhau bởi dấu phẩy"
                  value={aliasesInput}
                  onChange={(e) => setAliasesInput(e.target.value)}
                />
              </label>
            </div>
            <div className="bh-song-upload-actions">
              <button
                type="button"
                className="bh-pill-subtle"
                onClick={() => setUploadOpen(false)}
              >
                Huỷ
              </button>
              <button
                type="submit"
                className="bh-pill-primary"
                disabled={!api || !selectedFile || uploading}
              >
                {uploading ? 'Đang tải…' : 'Lưu bài'}
              </button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
};
