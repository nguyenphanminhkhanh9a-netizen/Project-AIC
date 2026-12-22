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
import { IconFolder, IconMusicNote, IconPlay, IconStop } from './Icons';

export interface SongbookSectionProps {
  characterId: string;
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
  const api = useMemo(
    () =>
      connHost && connPort != null && connToken
        ? new SidecarApiClient({ host: connHost, port: connPort, sessionToken: connToken })
        : null,
    [connHost, connPort, connToken],
  );

  const [songs, setSongs] = useState<SongEntry[]>([]);
  const [settings, setSettings] = useState<SongbookSettings>(DEFAULT_SETTINGS);
  const [volumeDraft, setVolumeDraft] = useState<number>(DEFAULT_SETTINGS.music_volume);
  const [loading, setLoading] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);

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
        title: `Đã đổi tâm trạng "${updated.title}" -> ${MOOD_LABELS_VI[updated.mood]}`,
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
        title: `Đã xóa bài nhạc: ${song.title}`,
      });
    } catch (err: unknown) {
      onNotifyRef.current?.({
        variant: 'error',
        title: 'Không thể xóa bài nhạc',
        subtitle: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const canScanLocalDir = Boolean(localDirInput.trim()) || settings.has_local_music_dir;
  const safeVolumePct = Number.isFinite(volumeDraft) ? Math.round(volumeDraft * 100) : 75;

  return (
    <section className="wardrobe-top-card songbook-section" aria-label="Hộp Nhạc Đồng Hành">
      <div className="songbook-header">
        <div className="songbook-title-row">
          <IconMusicNote size={16} />
          <h4>Hộp Nhạc Đồng Hành</h4>
        </div>
        <span className="songbook-stats-pill">{songs.length} bài nhạc</span>
      </div>

      <div className="songbook-settings-box">
        <div className="settings-toggle-row">
          <div>
            <strong>Đề xuất nhạc an ủi khi buồn sâu hoặc mệt mỏi</strong>
            <p className="settings-hint">
              Nhân vật chỉ hỏi ý kiến trước khi bật nhạc êm dịu/trầm lắng, không tự ý phát nhạc.
            </p>
          </div>
          <label className="obsidian-switch">
            <input
              type="checkbox"
              aria-label="Đề xuất nhạc an ủi khi buồn sâu"
              checked={settings.comfort_offer_enabled}
              disabled={savingSettings || !api}
              onChange={(e) =>
                void handleSaveSettings({ comfort_offer_enabled: e.target.checked })
              }
            />
            <span
              className={`obsidian-switch-track ${settings.comfort_offer_enabled ? 'is-on' : ''}`}
            >
              <span className="obsidian-switch-thumb" />
            </span>
          </label>
        </div>

        <label className="settings-field songbook-volume-field">
          <span className="settings-field-label">
            Âm lượng nhạc nền mặc định: {safeVolumePct}%
          </span>
          <input
            type="range"
            className="settings-range"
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
        </label>

        <div className="songbook-local-dir-row">
          <span className="settings-field-label">
            <IconFolder size={13} /> Thư mục nhạc cục bộ trên máy
            {settings.has_local_music_dir && settings.local_music_folder_name
              ? ` (${settings.local_music_folder_name})`
              : ''}
          </span>
          <div className="songbook-upload-row">
            <input
              type="text"
              className="settings-input songbook-title-input"
              aria-label="Đường dẫn thư mục nhạc cục bộ"
              placeholder="Ví dụ: D:\\Music\\Chill"
              value={localDirInput}
              onChange={(e) => setLocalDirInput(e.target.value)}
            />
            <button
              type="button"
              className="btn-glass-subtle"
              disabled={savingSettings || !api || !canScanLocalDir}
              onClick={handleScanLocalDir}
            >
              Quét thư mục
            </button>
            {settings.has_local_music_dir && (
              <button
                type="button"
                className="btn-glass-subtle"
                disabled={savingSettings || !api}
                onClick={() => void handleSaveSettings({ local_music_dir: '' })}
              >
                Gỡ thư mục
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="songbook-add-wrap">
        <button
          type="button"
          className="overlay-btn-secondary songbook-add-toggle"
          aria-expanded={uploadOpen}
          onClick={() => setUploadOpen((prev) => !prev)}
        >
          {uploadOpen ? '− Thu gọn thêm bài nhạc' : '+ Thêm bài nhạc'}
        </button>

        {uploadOpen && (
          <form className="songbook-upload-form" onSubmit={(e) => void handleUpload(e)}>
            <div className="songbook-upload-row">
              <input
                ref={fileInputRef}
                type="file"
                accept=".wav,.mp3,.ogg,.flac,audio/wav,audio/mpeg,audio/ogg,audio/flac"
                aria-label="Chọn tệp nhạc (.wav, .mp3, .ogg, .flac)"
                className="songbook-file-input"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              />
              <input
                type="text"
                className="settings-input songbook-title-input"
                placeholder="Tên bài nhạc (để trống sẽ tự đọc từ thẻ nhạc)"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
              />
            </div>
            <div className="songbook-upload-row">
              <input
                type="text"
                className="settings-input"
                placeholder="Nghệ sĩ (tùy chọn)"
                value={artistInput}
                onChange={(e) => setArtistInput(e.target.value)}
              />
              <select
                className="settings-select"
                aria-label="Tâm trạng bài nhạc"
                value={moodInput}
                onChange={(e) => setMoodInput(e.target.value)}
              >
                <option value="">Tự phân loại bằng sóng âm (DSP)</option>
                {MOOD_OPTIONS.map((m) => (
                  <option key={m} value={m}>
                    {MOOD_LABELS_VI[m]}
                  </option>
                ))}
              </select>
              <input
                type="text"
                className="settings-input"
                placeholder="Tên gọi phụ (cách nhau dấu phẩy)"
                value={aliasesInput}
                onChange={(e) => setAliasesInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn-accent"
                disabled={!api || !selectedFile || uploading}
              >
                {uploading ? 'Đang phân tích & tải...' : 'Thêm bài nhạc'}
              </button>
            </div>
          </form>
        )}
      </div>

      {loading ? (
        <p className="settings-hint">Đang tải danh sách nhạc...</p>
      ) : songs.length === 0 ? (
        <p className="settings-hint">
          Chưa có bài nhạc nào. Hãy tải tệp âm thanh hoặc trỏ thư mục nhạc cục bộ ở trên.
        </p>
      ) : (
        <ul className="songbook-list" aria-label="Danh sách bài nhạc trong hộp nhạc">
          {songs.map((song) => {
            const isPlayingThis = activeMusic?.songId === song.id;
            const isReadOnly = song.source === 'builtin' || song.source === 'vn_pack';
            return (
              <li key={song.id} className="songbook-item">
                <div className="songbook-item-info">
                  <strong className="songbook-item-title">
                    {song.title}
                    {song.artist ? ` — ${song.artist}` : ''}
                  </strong>
                  <div className="songbook-item-badges">
                    <span className={`music-mood-pill music-mood-pill--${song.mood}`}>
                      {MOOD_LABELS_VI[song.mood]}
                    </span>
                    <span className="wardrobe-source-badge">
                      {song.mood_source === 'auto' ? 'Tự phân loại' : 'Tự chọn'}
                    </span>
                    {song.source === 'local_dir' && (
                      <span className="wardrobe-source-badge">Thư mục máy</span>
                    )}
                    {isReadOnly && (
                      <span className="wardrobe-source-badge">Mặc định</span>
                    )}
                  </div>
                </div>
                <div className="songbook-item-actions">
                  <select
                    className="settings-select songbook-mood-select"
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
                  {isPlayingThis ? (
                    <button
                      type="button"
                      className="bh-text-action"
                      onClick={() => onStopMusic?.()}
                    >
                      <IconStop size={13} /> Dừng
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="bh-text-action"
                      disabled={!onPlayMusicEntry}
                      onClick={() => void onPlayMusicEntry?.(song)}
                    >
                      <IconPlay size={13} /> Phát
                    </button>
                  )}
                  {song.source === 'uploaded' && (
                    <button
                      type="button"
                      className="bh-text-action bh-text-action--danger"
                      onClick={() => void handleDelete(song)}
                    >
                      Xóa
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
