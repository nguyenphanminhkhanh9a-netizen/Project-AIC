import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  ActiveSingingState,
  SidecarConnectionInfo,
  SongEntry,
  SongKind,
  SongbookSettings,
} from '../lib/types';
import { IconMusicNote, IconTrash } from './Icons';

export interface SongbookSectionProps {
  characterId: string;
  connection: SidecarConnectionInfo | null;
  activeSinging?: ActiveSingingState | null;
  onPlaySongPreview?: (song: SongEntry) => void | Promise<void>;
  onStopSinging?: () => void;
  onNotify?: (notice: { variant: 'info' | 'success' | 'error'; title: string; subtitle?: string }) => void;
}

const DEFAULT_SETTINGS: SongbookSettings = {
  humming_easter_egg_enabled: true,
  humming_probability: 0.25,
  humming_volume: 0.65,
  song_volume: 0.85,
};

const MOOD_PRESET_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'comforting,calm,gentle', label: 'An ủi & nhẹ nhàng' },
  { value: 'happy,gentle', label: 'Vui vẻ' },
  { value: 'calm,sad', label: 'Hoài niệm' },
];

export const SongbookSection: React.FC<SongbookSectionProps> = ({
  characterId,
  connection,
  activeSinging = null,
  onPlaySongPreview,
  onStopSinging,
  onNotify,
}) => {
  const client = useMemo(
    () => (connection ? new SidecarApiClient(connection) : null),
    [connection],
  );
  const [songs, setSongs] = useState<SongEntry[]>([]);
  const [hummingCount, setHummingCount] = useState(0);
  const [fullSongCount, setFullSongCount] = useState(0);
  const [settings, setSettings] = useState<SongbookSettings>(DEFAULT_SETTINGS);
  const [isLoading, setIsLoading] = useState(false);
  const [isUploading, setIsUploading] = useState(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [songTitle, setSongTitle] = useState('');
  const [songKind, setSongKind] = useState<SongKind>('full_song');
  const [songMood, setSongMood] = useState<string>('comforting,calm,gentle');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadSongbook = useCallback(async () => {
    if (!client) {
      return;
    }
    setIsLoading(true);
    try {
      const res = await client.getCharacterSongs(characterId);
      setSongs(res.songs);
      setHummingCount(res.humming_count);
      setFullSongCount(res.full_song_count);
      setSettings(res.settings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tải Sổ Nhạc.';
      onNotify?.({ variant: 'error', title: 'Lỗi tải Sổ Nhạc', subtitle: msg });
    } finally {
      setIsLoading(false);
    }
  }, [characterId, client, onNotify]);

  useEffect(() => {
    void loadSongbook();
  }, [loadSongbook]);

  const handleSaveSettings = async (patch: Partial<SongbookSettings>) => {
    const optimistic = { ...settings, ...patch };
    setSettings(optimistic);
    if (!client) {
      return;
    }
    try {
      const saved = await client.updateSongbookSettings(characterId, patch);
      setSettings(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể lưu cài đặt Sổ Nhạc.';
      onNotify?.({ variant: 'error', title: 'Lỗi lưu cài đặt', subtitle: msg });
    }
  };

  const handleUpload = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!client || !selectedFile) {
      return;
    }
    setIsUploading(true);
    try {
      const titleToUse =
        songTitle.trim() || selectedFile.name.replace(/\.[^.]+$/, '') || 'Bài hát mới';
      await client.uploadCharacterSong(characterId, {
        file: selectedFile,
        title: titleToUse,
        kind: songKind,
        moods: songMood,
      });
      setSelectedFile(null);
      setSongTitle('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      await loadSongbook();
      onNotify?.({
        variant: 'success',
        title: 'Đã thêm vào sổ nhạc',
        subtitle: titleToUse,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tải tệp âm thanh.';
      onNotify?.({ variant: 'error', title: 'Tải lên thất bại', subtitle: msg });
    } finally {
      setIsUploading(false);
    }
  };

  const handleDelete = async (song: SongEntry) => {
    if (!client) {
      return;
    }
    if (activeSinging?.songId === song.id) {
      onStopSinging?.();
    }
    try {
      await client.deleteCharacterSong(characterId, song.id);
      await loadSongbook();
      onNotify?.({
        variant: 'info',
        title: 'Đã xóa khỏi sổ nhạc',
        subtitle: song.title,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể xóa bài hát.';
      onNotify?.({ variant: 'error', title: 'Xóa thất bại', subtitle: msg });
    }
  };

  return (
    <section className="wardrobe-top-card songbook-section" aria-label="Sổ Nhạc và Ngân Nga">
      <div className="songbook-header">
        <div className="songbook-title-row">
          <IconMusicNote size={16} />
          <span className="wardrobe-section-label">Sổ Nhạc &amp; Ngân Nga</span>
        </div>
        <span className="songbook-stats-pill">
          {hummingCount} ngân nga · {fullSongCount} bài hát
        </span>
      </div>

      <div className="songbook-easter-egg-box">
        <label className="vn-toggle-switch">
          <input
            type="checkbox"
            className="vn-toggle-switch-input"
            checked={settings.humming_easter_egg_enabled}
            onChange={(e) => {
              void handleSaveSettings({ humming_easter_egg_enabled: e.target.checked });
            }}
          />
          <span
            className={`vn-toggle-switch-track ${
              settings.humming_easter_egg_enabled ? 'is-on' : ''
            }`}
            aria-hidden="true"
          >
            <span className="vn-toggle-switch-thumb" />
          </span>
          <span className="vn-toggle-switch-copy">
            <span className="vn-toggle-switch-title">
              Ngâm nga ngẫu nhiên lúc rảnh (Easter Egg)
            </span>
            <span className="vn-toggle-switch-sub">
              Chỉ khẽ ngân nga khi im lặng lâu, không bao giờ tự bật bài có lời
            </span>
          </span>
        </label>

        <label className="settings-field songbook-prob-field">
          <span className="settings-field-label">
            Tỉ lệ ngân nga khi rảnh: {Math.round(settings.humming_probability * 100)}%
          </span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            aria-label="Tỉ lệ ngân nga ngẫu nhiên lúc rảnh"
            value={Math.round(settings.humming_probability * 100)}
            disabled={!settings.humming_easter_egg_enabled}
            onChange={(e) => {
              void handleSaveSettings({ humming_probability: Number(e.target.value) / 100 });
            }}
          />
        </label>
      </div>

      <form className="songbook-upload-form" onSubmit={(e) => void handleUpload(e)}>
        <div className="songbook-upload-row">
          <input
            ref={fileInputRef}
            type="file"
            accept=".mp3,.wav,.ogg,.flac"
            aria-label="Chọn tệp nhạc (.mp3, .wav, .ogg, .flac)"
            className="songbook-file-input"
            onChange={(e) => {
              const file = e.target.files?.[0] ?? null;
              setSelectedFile(file);
              if (file && !songTitle.trim()) {
                setSongTitle(file.name.replace(/\.[^.]+$/, ''));
              }
            }}
          />
          <input
            type="text"
            className="settings-input songbook-title-input"
            placeholder="Tên bài hát hoặc giai điệu..."
            aria-label="Tên bài hát"
            value={songTitle}
            onChange={(e) => setSongTitle(e.target.value)}
          />
        </div>

        <div className="songbook-upload-row">
          <select
            className="settings-input"
            aria-label="Loại bản thu"
            value={songKind}
            onChange={(e) => setSongKind(e.target.value as SongKind)}
          >
            <option value="full_song">Bài hát có lời</option>
            <option value="humming">Ngân nga lúc rảnh</option>
          </select>

          <select
            className="settings-input"
            aria-label="Tâm trạng bài hát"
            value={songMood}
            onChange={(e) => setSongMood(e.target.value)}
          >
            {MOOD_PRESET_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <button
            type="submit"
            className="overlay-btn-secondary"
            disabled={!selectedFile || isUploading || !client}
          >
            {isUploading ? 'Đang tải…' : 'Thêm vào sổ nhạc'}
          </button>
        </div>
      </form>

      {isLoading ? (
        <p className="settings-hint">Đang tải danh sách sổ nhạc…</p>
      ) : songs.length === 0 ? (
        <p className="settings-hint">
          Chưa có bài nào trong sổ nhạc. Bạn có thể nạp file .mp3/.wav/.ogg/.flac hoặc đặt vào thư mục songs/ của gói VN.
        </p>
      ) : (
        <ul className="songbook-list" aria-label="Danh sách bài hát trong sổ nhạc">
          {songs.map((song) => {
            const isPlayingThis = activeSinging?.songId === song.id;
            return (
              <li key={song.id} className="songbook-item">
                <div className="songbook-item-info">
                  <strong className="songbook-item-title">{song.title}</strong>
                  <div className="songbook-item-badges">
                    <span className="onnx-status-pill">
                      {song.kind === 'humming' ? 'Ngân nga' : 'Bài hát'}
                    </span>
                    <span className="onnx-status-pill">
                      {song.source === 'uploaded'
                        ? 'Đã tải lên'
                        : song.source === 'vn_pack'
                          ? 'Từ gói VN'
                          : 'Mặc định'}
                    </span>
                  </div>
                </div>
                <div className="songbook-item-actions">
                  <button
                    type="button"
                    className="overlay-btn-secondary"
                    onClick={() => {
                      if (isPlayingThis) {
                        onStopSinging?.();
                      } else {
                        void onPlaySongPreview?.(song);
                      }
                    }}
                  >
                    {isPlayingThis ? 'Dừng' : 'Nghe thử'}
                  </button>
                  {song.source === 'uploaded' && (
                    <button
                      type="button"
                      className="settings-danger-btn"
                      aria-label={`Xóa ${song.title}`}
                      onClick={() => {
                        void handleDelete(song);
                      }}
                    >
                      <IconTrash size={14} />
                      <span>Xóa</span>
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
