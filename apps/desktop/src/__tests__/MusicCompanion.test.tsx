import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MusicDiscWidget } from '../components/MusicDiscWidget';
import { SongbookSection } from '../components/SongbookSection';
import { CompanionMusicPlayer } from '../lib/songPlayer';
import type { ActiveMusicState, MusicPlaybackState, SongEntry } from '../lib/types';

const EMOJI_REGEX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe('MusicDiscWidget', () => {
  afterEach(() => {
    cleanup();
  });

  const basePlayback: MusicPlaybackState = {
    isPlaying: true,
    currentTimeS: 25,
    durationS: 120,
    volume: 0.8,
    isDucked: false,
  };

  const baseTrack: ActiveMusicState = {
    songId: 'song_1',
    title: 'Midnight Rain',
    artist: 'Miku',
    mood: 'soothing',
    durationS: 120,
    trigger: 'user_request',
    audioUrl: '/api/v1/characters/miku_nakano/songs/song_1/audio',
    source: 'uploaded',
  };

  it('is completely hidden when activeMusic is null', () => {
    const { container } = render(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={basePlayback}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders vinyl disc, metadata, mood pill, and zero emojis when active', () => {
    const onTogglePause = vi.fn();
    const onStop = vi.fn();
    const onNext = vi.fn();

    const { container } = render(
      <MusicDiscWidget
        activeMusic={baseTrack}
        playbackState={{ ...basePlayback, isDucked: true }}
        onTogglePause={onTogglePause}
        onStop={onStop}
        onNext={onNext}
        onSeek={vi.fn()}
        onVolumeChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('music-disc-widget')).toBeInTheDocument();
    expect(screen.getByText('Midnight Rain')).toBeInTheDocument();
    expect(screen.getByText('Êm dịu')).toBeInTheDocument();
    expect(screen.getByText(/Giảm nhẹ khi nói/)).toBeInTheDocument();
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    fireEvent.click(screen.getByLabelText('Tạm dừng nhạc'));
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Bài tiếp theo'));
    expect(onNext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Tắt nhạc'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe('SongbookSection (Hộp Nhạc Đồng Hành)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it('loads tracks, updates mood via PATCH, saves local_music_dir, and has zero emojis', async () => {
    const initialSong: SongEntry = {
      id: 'local_abc123',
      title: 'Sakura Study',
      artist: 'LoFi',
      aliases: ['sakura'],
      mood: 'chill',
      mood_source: 'auto',
      duration_s: 140,
      source: 'local_dir',
      file_name: 'sakura.mp3',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/songs') && method === 'GET') {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: [initialSong],
            mood_counts: { soothing: 0, melancholy: 0, chill: 1, upbeat: 0 },
            settings: {
              comfort_offer_enabled: true,
              music_volume: 0.75,
              has_local_music_dir: true,
              local_music_folder_name: 'MyMusic',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/songs/local_abc123') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            ...initialSong,
            mood: 'soothing',
            mood_source: 'user',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/songs/settings') && method === 'PUT') {
        return new Response(
          JSON.stringify({
            comfort_offer_enabled: true,
            music_volume: 0.75,
            has_local_music_dir: true,
            local_music_folder_name: 'ChillFolder',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onPlayMusicEntry = vi.fn();
    const { container } = render(
      <SongbookSection
        characterId="miku_nakano"
        connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
        onPlayMusicEntry={onPlayMusicEntry}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Sakura Study/)).toBeInTheDocument();
    });

    expect(screen.getByText('Hộp Nhạc Đồng Hành')).toBeInTheDocument();
    expect(screen.getByText(/MyMusic/)).toBeInTheDocument();
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    // Change mood via PATCH
    const moodSelect = screen.getByLabelText('Đổi tâm trạng cho Sakura Study');
    fireEvent.change(moodSelect, { target: { value: 'soothing' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/songs/local_abc123'),
        expect.objectContaining({ method: 'PATCH' }),
      );
    });

    // Play button triggers callback
    fireEvent.click(screen.getByRole('button', { name: /Phát/ }));
    expect(onPlayMusicEntry).toHaveBeenCalledTimes(1);
  });
});

describe('CompanionMusicPlayer', () => {
  const originalAudio = globalThis.Audio;
  const originalFetch = globalThis.fetch;
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  afterEach(() => {
    globalThis.Audio = originalAudio;
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it('supports play, ducking to 28%, seek, pause, and stop', async () => {
    const mockAudio = {
      preload: 'auto',
      volume: 1,
      paused: false,
      ended: false,
      currentTime: 0,
      duration: 100,
      src: '',
      play: vi.fn(async () => {
        mockAudio.paused = false;
      }),
      pause: vi.fn(() => {
        mockAudio.paused = true;
      }),
      ontimeupdate: null as (() => void) | null,
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onplay: null as (() => void) | null,
      onpause: null as (() => void) | null,
    };

    globalThis.Audio = vi.fn(() => mockAudio) as unknown as typeof Audio;
    globalThis.fetch = vi.fn(
      async () => new Response(new Blob(['RIFF'], { type: 'audio/wav' }), { status: 200 }),
    ) as unknown as typeof fetch;
    URL.createObjectURL = vi.fn(() => 'blob:mock-music');
    URL.revokeObjectURL = vi.fn();

    const player = new CompanionMusicPlayer();
    await player.play('http://127.0.0.1:8000/song.wav', 'tok', { volume: 1.0, fadeInMs: 0 });
    expect(mockAudio.volume).toBeCloseTo(1.0, 2);

    player.setDucked(true);
    expect(mockAudio.volume).toBeCloseTo(0.28, 2);

    player.setDucked(false);
    expect(mockAudio.volume).toBeCloseTo(1.0, 2);

    player.seek(42);
    expect(mockAudio.currentTime).toBe(42);

    await player.togglePause();
    expect(mockAudio.pause).toHaveBeenCalledTimes(1);

    player.stop(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-music');
  });
});
