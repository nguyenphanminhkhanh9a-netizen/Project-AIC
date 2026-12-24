import React, { useState } from 'react';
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

  it('renders only compact mini-disc trigger when activeMusic is null (and hides when showIdleTrigger=false)', () => {
    const { container, rerender } = render(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={basePlayback}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.getByTestId('music-disc-mini-trigger')).toBeInTheDocument();
    expect(screen.queryByTestId('music-disc-widget')).toBeNull();

    rerender(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={basePlayback}
        showIdleTrigger={false}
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
    expect(screen.getByText(/Midnight Rain/)).toBeInTheDocument();
    expect(screen.getByText(/Êm dịu/)).toBeInTheDocument();
    expect(screen.getByText(/Giảm nhẹ khi nói/i)).toBeInTheDocument();
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    fireEvent.click(screen.getByLabelText('Tạm dừng nhạc'));
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Bài tiếp theo'));
    expect(onNext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Tắt nhạc'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('supports skip-back (Bài trước) in mini-strip and 440px morphed player card plus coral stop button', async () => {
    const onPrev = vi.fn();
    const onStop = vi.fn();

    const { container } = render(
      <MusicDiscWidget
        activeMusic={baseTrack}
        playbackState={basePlayback}
        onTogglePause={vi.fn()}
        onStop={onStop}
        onNext={vi.fn()}
        onPrev={onPrev}
        onSeek={vi.fn()}
        onVolumeChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('Bài trước'));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    // Open morphed drawer + player card
    fireEvent.click(screen.getByTitle('Mở danh sách hộp nhạc'));
    await waitFor(() => {
      expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
    });

    const coralStopBtn = container.querySelector('.bh-music-stop-coral') as HTMLButtonElement;
    expect(coralStopBtn).not.toBeNull();
    expect(coralStopBtn).toHaveAttribute('aria-label', 'Tắt nhạc');

    fireEvent.click(screen.getByLabelText('Bài trước'));
    expect(onPrev).toHaveBeenCalledTimes(2);

    fireEvent.click(coralStopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('renders V4 two-layer vinyl with tonearm and clean Đang phát / Tạm dừng subtitle (no Tự giảm khi)', async () => {
    const { container, rerender } = render(
      <MusicDiscWidget
        activeMusic={baseTrack}
        playbackState={{ ...basePlayback, isDucked: false, isPlaying: true }}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTitle('Mở danh sách hộp nhạc'));
    await waitFor(() => {
      expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
    });

    expect(screen.queryByText(/Tự giảm khi/i)).toBeNull();
    expect(screen.getByText(/Êm dịu · Đang phát/)).toBeInTheDocument();
    expect(container.querySelector('.bh-music-vinyl-v4.is-playing')).not.toBeNull();
    expect(container.querySelector('.bh-music-tonearm')).not.toBeNull();

    rerender(
      <MusicDiscWidget
        activeMusic={baseTrack}
        playbackState={{ ...basePlayback, isDucked: false, isPlaying: false }}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
      />,
    );
    expect(screen.getByText(/Êm dịu · Tạm dừng/)).toBeInTheDocument();
    expect(container.querySelector('.bh-music-vinyl-v4.is-paused')).not.toBeNull();

    rerender(
      <MusicDiscWidget
        activeMusic={baseTrack}
        playbackState={{ ...basePlayback, isDucked: true, isPlaying: true }}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
      />,
    );
    expect(screen.getByText(/Êm dịu · Giảm nhẹ khi nói/)).toBeInTheDocument();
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

    expect(screen.getByText('Hộp nhạc đồng hành')).toBeInTheDocument();
    expect(screen.getByText('DANH SÁCH PHÁT')).toBeInTheDocument();
    expect(screen.getByText('Phát')).toBeInTheDocument();
    expect(screen.getByText('Tên bài hát')).toBeInTheDocument();
    expect(screen.getByText('Tâm trạng')).toBeInTheDocument();
    expect(screen.getByText('Xoá')).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: /^phát$/i }));
    expect(onPlayMusicEntry).toHaveBeenCalledTimes(1);
  });

  it('renders monochrome playing state and circular Dừng button when activeMusic matches songId', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/songs')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: [
              {
                id: 'local_playing_1',
                title: 'Under your spell',
                artist: 'Snow Strippers',
                mood: 'upbeat',
                mood_source: 'auto',
                source: 'uploaded',
                aliases: [],
                duration_s: 190,
                audio_url: '/api/v1/characters/miku_nakano/songs/local_playing_1/audio',
              },
            ],
            settings: {
              comfort_offer_enabled: true,
              music_volume: 0.75,
              has_local_music_dir: false,
              local_music_folder_name: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const onStopMusic = vi.fn();

    const { container } = render(
      <SongbookSection
        characterId="miku_nakano"
        connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
        activeMusic={{
          songId: 'local_playing_1',
          title: 'Under your spell',
          artist: 'Snow Strippers',
          mood: 'upbeat',
          trigger: 'manual',
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 12,
          durationS: 190,
          volume: 0.75,
          loop: false,
        }}
        onStopMusic={onStopMusic}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Đang phát · Snow Strippers · Sôi động · Tự phân loại/)).toBeInTheDocument();
    });
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    const stopBtn = screen.getByRole('button', { name: /^dừng$/i });
    expect(stopBtn).toHaveClass('bh-song-play-btn', 'is-playing');
    fireEvent.click(stopBtn);
    expect(onStopMusic).toHaveBeenCalledTimes(1);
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

  it('supports loop option in play() and setLoop()', async () => {
    const mockAudio = {
      preload: 'auto',
      volume: 1,
      loop: false,
      paused: false,
      ended: false,
      currentTime: 0,
      duration: 60,
      src: '',
      play: vi.fn(async () => {}),
      pause: vi.fn(),
      ontimeupdate: null,
      onended: null,
      onerror: null,
      onplay: null,
      onpause: null,
    };

    globalThis.Audio = vi.fn(() => mockAudio) as unknown as typeof Audio;
    globalThis.fetch = vi.fn(
      async () => new Response(new Blob(['RIFF'], { type: 'audio/wav' }), { status: 200 }),
    ) as unknown as typeof fetch;
    URL.createObjectURL = vi.fn(() => 'blob:mock-loop');
    URL.revokeObjectURL = vi.fn();

    const player = new CompanionMusicPlayer();
    await player.play('http://127.0.0.1:8000/bgm.wav', 'tok', {
      volume: 0.5,
      fadeInMs: 0,
      loop: true,
    });
    expect(mockAudio.loop).toBe(true);

    player.setLoop(false);
    expect(mockAudio.loop).toBe(false);
    player.dispose();
  });
});

describe('Round 2 UI Regression Guards', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it('Quét thư mục rescans existing folder without wiping local_music_dir, volume commits on pointerUp, and builtin select is disabled', async () => {
    const builtinSong: SongEntry = {
      id: 'builtin_1',
      title: 'Default Theme',
      aliases: [],
      mood: 'soothing',
      mood_source: 'auto',
      duration_s: 90,
      source: 'builtin',
      file_name: 'theme.wav',
    };

    let getCalls = 0;
    const putBodies: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/songs') && method === 'GET') {
        getCalls += 1;
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: [builtinSong],
            mood_counts: { soothing: 1, melancholy: 0, chill: 0, upbeat: 0 },
            settings: {
              comfort_offer_enabled: true,
              music_volume: 0.75,
              has_local_music_dir: true,
              local_music_folder_name: 'SavedMusic',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/songs/settings') && method === 'PUT') {
        putBodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({
            comfort_offer_enabled: true,
            music_volume: 0.5,
            has_local_music_dir: true,
            local_music_folder_name: 'SavedMusic',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    render(
      <SongbookSection
        characterId="miku_nakano"
        connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Default Theme')).toBeInTheDocument();
    });

    // Builtin track mood select must be disabled
    expect(screen.getByLabelText('Đổi tâm trạng cho Default Theme')).toBeDisabled();

    // Open folder editor via "đổi", then click "Quét thư mục" with empty input to rescan via GET without wiping local_music_dir
    fireEvent.click(screen.getByRole('button', { name: 'Đổi' }));
    const callsBefore = getCalls;
    fireEvent.click(screen.getByRole('button', { name: 'Quét thư mục' }));
    await waitFor(() => {
      expect(getCalls).toBeGreaterThan(callsBefore);
    });
    expect(putBodies.some((b) => b.includes('local_music_dir'))).toBe(false);

    // Volume slider updates smoothly on change without PUT, then commits once on pointerUp
    const slider = screen.getByLabelText('Âm lượng nhạc nền mặc định');
    fireEvent.change(slider, { target: { value: '50' } });
    expect(putBodies.length).toBe(0);
    fireEvent.pointerUp(slider);
    await waitFor(() => {
      expect(putBodies.length).toBe(1);
    });
    expect(putBodies[0]).toContain('"music_volume":0.5');
  });

  it('MusicDiscWidget supports idle mini-disc quick drawer and collapse/expand badge', async () => {
    const quickSong: SongEntry = {
      id: 's_quick',
      title: 'Night Walk',
      aliases: [],
      mood: 'chill',
      mood_source: 'auto',
      duration_s: 120,
      source: 'uploaded',
      file_name: 'night.wav',
    };

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          songs: [quickSong],
          mood_counts: { soothing: 0, melancholy: 0, chill: 1, upbeat: 0 },
          settings: {
            comfort_offer_enabled: true,
            music_volume: 0.75,
            has_local_music_dir: false,
            local_music_folder_name: null,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const onPlayMusicEntry = vi.fn();
    const playback: MusicPlaybackState = {
      isPlaying: true,
      currentTimeS: 10,
      durationS: 120,
      volume: 0.75,
      isDucked: false,
    };

    const { rerender, container } = render(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={playback}
        connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
        onPlayMusicEntry={onPlayMusicEntry}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByTestId('music-disc-mini-trigger')).toBeInTheDocument();
    expect(screen.queryByTestId('music-quick-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId('music-disc-mini-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
      expect(screen.getByText('Night Walk')).toBeInTheDocument();
    });
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    fireEvent.click(screen.getByText('Night Walk'));
    expect(onPlayMusicEntry).toHaveBeenCalledWith(quickSong);

    // Active state (morph Hướng A keeps drawer open on track selection -> close to inspect mini strip)
    rerender(
      <MusicDiscWidget
        activeMusic={{
          songId: 's_quick',
          title: 'Night Walk',
          mood: 'chill',
          durationS: 120,
          trigger: 'manual',
          audioUrl: '/audio',
        }}
        playbackState={playback}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('music-disc-widget')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Đóng danh sách nhạc'));
    expect(screen.queryByTestId('music-quick-drawer')).toBeNull();

    fireEvent.click(screen.getByLabelText('Thu gọn trình phát nhạc'));
    expect(screen.getByTestId('music-disc-collapsed-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('music-disc-widget')).toBeNull();

    fireEvent.click(screen.getByTestId('music-disc-collapsed-badge'));
    expect(screen.getByTestId('music-disc-widget')).toBeInTheDocument();

    // R2-L1: resetting to idle and playing again must start expanded (not collapsed)
    fireEvent.click(screen.getByLabelText('Thu gọn trình phát nhạc'));
    expect(screen.getByTestId('music-disc-collapsed-badge')).toBeInTheDocument();

    rerender(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={playback}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    rerender(
      <MusicDiscWidget
        activeMusic={{
          songId: 's_quick',
          title: 'Night Walk',
          mood: 'chill',
          durationS: 120,
          trigger: 'manual',
          audioUrl: '/audio',
        }}
        playbackState={playback}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.getByTestId('music-disc-widget')).toBeInTheDocument();
  });

  it('R2-H1: SongbookSection calls GET /songs strictly once even when parent state updates on onMusicVolumeSync and passes inline onNotify', async () => {
    let getCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/songs') && method === 'GET') {
        getCalls += 1;
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: [],
            mood_counts: { soothing: 0, melancholy: 0, chill: 0, upbeat: 0 },
            settings: {
              comfort_offer_enabled: true,
              music_volume: 0.65,
              has_local_music_dir: false,
              local_music_folder_name: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const ParentHarness: React.FC = () => {
      const [, setParentState] = useState<{ vol: number }>({ vol: 0.75 });
      return (
        <SongbookSection
          characterId="miku_nakano"
          connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
          onMusicVolumeSync={(vol) => setParentState({ vol })}
          onNotify={() => {}}
        />
      );
    };

    render(<ParentHarness />);

    await waitFor(() => {
      expect(getCalls).toBe(1);
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(getCalls).toBe(1);
  });

  it('supports Hướng A morph-in-place, 2-song collapse/expand, >=6 quick search, seek & mute with zero emojis', async () => {
    const eightSongs: SongEntry[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `song_${idx + 1}`,
      title: idx === 5 ? 'Shibuya Twilight' : `Blue Track ${idx + 1}`,
      artist: idx === 5 ? 'Miku Band' : 'Studio',
      aliases: [],
      mood: idx % 2 === 0 ? 'chill' : 'upbeat',
      mood_source: 'auto',
      duration_s: 180 + idx * 10,
      source: 'local_dir',
      file_name: `track_${idx + 1}.mp3`,
    }));

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          songs: eightSongs,
          mood_counts: { soothing: 0, melancholy: 0, chill: 4, upbeat: 4 },
          settings: {
            comfort_offer_enabled: true,
            music_volume: 0.7,
            has_local_music_dir: true,
            local_music_folder_name: 'Music',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const onPlayMusicEntry = vi.fn();
    const onSeek = vi.fn();
    const onVolumeChange = vi.fn();
    const onTogglePause = vi.fn();
    const playback: MusicPlaybackState = {
      isPlaying: true,
      currentTimeS: 45,
      durationS: 180,
      volume: 0.7,
      isDucked: false,
    };

    const { container } = render(
      <MusicDiscWidget
        activeMusic={{
          songId: 'song_1',
          title: 'Blue Track 1',
          artist: 'Studio',
          mood: 'chill',
          durationS: 180,
          trigger: 'manual',
          audioUrl: '/audio',
        }}
        playbackState={playback}
        connection={{ host: '127.0.0.1', port: 8000, sessionToken: 'tok' }}
        onPlayMusicEntry={onPlayMusicEntry}
        onTogglePause={onTogglePause}
        onStop={vi.fn()}
        onSeek={onSeek}
        onVolumeChange={onVolumeChange}
      />,
    );

    // Mini dock strip shown initially
    expect(screen.getByTestId('music-disc-widget')).toHaveClass('bh-music-strip');
    fireEvent.click(screen.getByTitle('Mở danh sách hộp nhạc'));

    // Hướng A morph: mini dock strip disappears (only 1 pause button), drawer + player card appear
    await waitFor(() => {
      expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
      expect(screen.getByText('Xem thêm 6 bài')).toBeInTheDocument();
    });
    expect(container.querySelector('.bh-music-strip')).toBeNull();
    expect(screen.getAllByLabelText('Tạm dừng nhạc')).toHaveLength(1);
    expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(2);
    expect(EMOJI_REGEX.test(container.textContent || '')).toBe(false);

    // Expand to all 8 songs, then collapse back to 2
    fireEvent.click(screen.getByRole('button', { name: /Xem thêm 6 bài/i }));
    expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: /Thu gọn/i }));
    expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(2);

    // Quick search (>= 6 songs) auto-expands and filters by artist/title
    fireEvent.click(screen.getByRole('button', { name: 'Tìm nhanh bài hát' }));
    const searchInput = screen.getByLabelText('Tìm nhanh bài hát theo tên hoặc nghệ sĩ');
    fireEvent.change(searchInput, { target: { value: 'Miku Band' } });
    expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(1);
    expect(screen.getByText('Shibuya Twilight')).toBeInTheDocument();

    // Seek & mute/unmute
    fireEvent.change(screen.getByLabelText('Tua thời lượng bài nhạc'), { target: { value: '90' } });
    expect(onSeek).toHaveBeenCalledWith(90);
    fireEvent.click(screen.getByLabelText('Tắt tiếng nhạc nền'));
    expect(onVolumeChange).toHaveBeenCalledWith(0);

    // Closing & reopening resets expanded/search state back to 2 songs
    fireEvent.click(screen.getByLabelText('Đóng danh sách nhạc'));
    expect(screen.queryByTestId('music-quick-drawer')).toBeNull();
    fireEvent.click(screen.getByTitle('Mở danh sách hộp nhạc'));
    await waitFor(() => {
      expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(2);
    });
  });
});
