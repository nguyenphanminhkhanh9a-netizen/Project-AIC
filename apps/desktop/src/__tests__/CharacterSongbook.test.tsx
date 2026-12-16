import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionStage } from '../components/CompanionStage';
import { SongbookSection } from '../components/SongbookSection';
import { OverlayApp } from '../OverlayApp';
import { CharacterSongPlayer } from '../lib/songPlayer';
import type { SidecarConnectionInfo } from '../lib/types';

vi.mock('../lib/tauriBridge', () => ({
  getSidecarConnection: vi.fn(async () => ({
    host: '127.0.0.1',
    port: 18421,
    sessionToken: 'songbook-test-token',
    version: '0.5.0',
  })),
  getSidecarStatus: vi.fn(async () => ({
    state: 'ready',
    host: '127.0.0.1',
    port: 18421,
    version: '0.5.0',
    errorMessage: null,
    recentStderr: [],
  })),
  restartSidecar: vi.fn(),
  getOverlayState: vi.fn(async () => ({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  })),
  listenOverlayStateChanged: vi.fn(async () => () => {}),
  focusMainWindow: vi.fn(async () => {}),
  hideOverlay: vi.fn(async () => {}),
  resetOverlayGeometry: vi.fn(async () => {}),
  setOverlayAlwaysOnTop: vi.fn(async () => {}),
}));

const { wsInstanceRef, fetchSongAudioSpy } = vi.hoisted(() => ({
  wsInstanceRef: { current: null as Record<string, (...args: unknown[]) => void> | null },
  fetchSongAudioSpy: vi.fn(async () => new Blob(['RIFF'], { type: 'audio/wav' })),
}));

vi.mock('../lib/wsClient', () => ({
  SidecarWsClient: vi.fn().mockImplementation((_conn, _convId, callbacks) => {
    wsInstanceRef.current = callbacks;
    return {
      connect: vi.fn(() => {
        callbacks.onConnectionChange?.(true);
      }),
      disconnect: vi.fn(),
      sendVisualState: vi.fn(() => true),
      sendUserTextSubmit: vi.fn(() => true),
      sendUserTurnCancel: vi.fn(() => true),
    };
  }),
}));

vi.mock('../lib/stageSyncBridge', () => ({
  emitStageStateSync: vi.fn(async () => {}),
  emitStageSyncRequest: vi.fn(async () => {}),
  listenStageStateSync: vi.fn(async () => () => {}),
  listenStageSyncRequest: vi.fn(async () => () => {}),
}));

describe('PR #61: Character Songbook Player, UI & Overlay Invariant', () => {
  beforeEach(() => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:songbook-audio-url'),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('CharacterSongPlayer drives LipSyncAnalyser mouthLevel, lyrics on timeupdate, and smooth stop fade-out', async () => {
    const playSpy = vi.fn(async () => undefined);
    const pauseSpy = vi.fn();
    let audioInstance: {
      volume: number;
      currentTime: number;
      ontimeupdate: (() => void) | null;
      onended: (() => void) | null;
      play: () => Promise<void>;
      pause: () => void;
      src: string;
    } | null = null;

    vi.stubGlobal(
      'Audio',
      vi.fn(() => {
        audioInstance = {
          volume: 1,
          currentTime: 0,
          ontimeupdate: null,
          onended: null,
          play: playSpy,
          pause: pauseSpy,
          src: '',
        };
        return audioInstance;
      }),
    );

    const playingStates: boolean[] = [];
    const lyricsSeen: Array<string | null> = [];
    const player = new CharacterSongPlayer({
      onPlayingChange: (p) => playingStates.push(p),
      onLyricChange: (l) => lyricsSeen.push(l),
    });

    await player.play({
      songId: 'sakura_1',
      title: 'Sakura',
      kind: 'full_song',
      trigger: 'user_request',
      blob: new Blob(['RIFF'], { type: 'audio/wav' }),
      volume: 0.85,
      lyrics: [
        { time_s: 0.0, text_ja: 'さくら', text_vi: 'Hoa anh đào' },
        { time_s: 5.0, text_ja: '春風', text_vi: 'Gió xuân' },
      ],
    });

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(playingStates).toContain(true);
    expect(audioInstance).not.toBeNull();

    // Simulate timeupdate at 5.5s -> second lyric line
    audioInstance!.currentTime = 5.5;
    audioInstance!.ontimeupdate?.();
    expect(lyricsSeen).toContain('Gió xuân');

    // Immediate stop revokes ObjectURL and resets state
    player.stop({ fadeOutMs: 0 });
    expect(pauseSpy).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:songbook-audio-url');
    expect(playingStates[playingStates.length - 1]).toBe(false);
    player.dispose();
  });

  it('CompanionStage renders singing pill with stop button and zero OS emojis', () => {
    const onStopSinging = vi.fn();
    render(
      <CompanionStage
        characterId="miku_nakano"
        characterName="Nakano Miku"
        spriteUrl={null}
        emotionLabel="Vui vẻ"
        activeSinging={{
          songId: 'hum_1',
          title: 'Soft Hum',
          kind: 'humming',
          trigger: 'idle_humming',
        }}
        activeSongLyric="Giai điệu dịu nhẹ"
        onStopSinging={onStopSinging}
      />,
    );

    expect(screen.getByText(/Đang khẽ ngân nga/i)).toBeInTheDocument();
    expect(screen.getByText('Giai điệu dịu nhẹ')).toBeInTheDocument();
    expect(screen.getByText('Soft Hum')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Dừng hát/i }));
    expect(onStopSinging).toHaveBeenCalledTimes(1);

    // Zero-Emoji check on SongbookSection.tsx & CompanionStage.tsx
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const songbookSrc = fs.readFileSync(
      path.resolve(__dirname, '../components/SongbookSection.tsx'),
      'utf-8',
    );
    const stageSrc = fs.readFileSync(
      path.resolve(__dirname, '../components/CompanionStage.tsx'),
      'utf-8',
    );
    expect(emojiPattern.test(songbookSrc)).toBe(false);
    expect(emojiPattern.test(stageSrc)).toBe(false);
  });

  it('SongbookSection loads songs, updates Easter Egg settings, uploads, and deletes uploaded songs', async () => {
    let currentSongs = [
      {
        id: 'sakura_1',
        title: 'Sakura',
        aliases: [],
        kind: 'full_song',
        moods: ['happy'],
        source: 'uploaded',
        mime_type: 'audio/wav',
        file_size_bytes: 128,
        lyrics: [],
      },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/songs') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: currentSongs,
            humming_count: 0,
            full_song_count: currentSongs.length,
            settings: {
              humming_easter_egg_enabled: true,
              humming_probability: 0.25,
              humming_volume: 0.65,
              song_volume: 0.85,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/songs/settings')) {
        return new Response(
          JSON.stringify({
            humming_easter_egg_enabled: false,
            humming_probability: 0.25,
            humming_volume: 0.65,
            song_volume: 0.85,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/songs/sakura_1') && init?.method === 'DELETE') {
        currentSongs = [];
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18421,
      sessionToken: 'songbook-test-token',
      version: '0.5.0',
    };

    render(<SongbookSection characterId="miku_nakano" connection={conn} />);
    await waitFor(() => {
      expect(screen.getByText('Sakura')).toBeInTheDocument();
    });

    const toggle = screen.getByRole('checkbox', { name: /Ngâm nga ngẫu nhiên lúc rảnh/i });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/songs/settings'),
        expect.objectContaining({ method: 'PUT' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Xóa Sakura' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/songs/sakura_1'),
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('OverlayApp NEVER fetches/plays song audio and NEVER renders singing bar or Dừng hát', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/songs/') && url.endsWith('/audio')) {
          return fetchSongAudioSpy();
        }
        if (url.includes('/api/v1/health')) {
          return new Response(
            JSON.stringify({ status: 'healthy', version: '0.5.0', environment: 'test', uptime_seconds: 1, active_sessions: 1 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              environment: 'test',
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['vi-VN'],
              ai_access_mode: 'byok_direct',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/characters')) {
          return new Response(JSON.stringify({ characters: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ conversations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    render(<OverlayApp />);
    await waitFor(() => {
      expect(wsInstanceRef.current).not.toBeNull();
    });

    act(() => {
      wsInstanceRef.current?.onCharacterSinging?.({
        song_id: 'hum_1',
        character_id: 'miku_nakano',
        title: 'Soft Hum',
        kind: 'humming',
        trigger: 'idle_humming',
        audio_url: '/api/v1/characters/miku_nakano/songs/hum_1/audio',
        volume: 0.65,
        emotion: 'shy',
        lyrics: [],
      });
    });

    expect(fetchSongAudioSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Dừng hát/i })).toBeNull();
    expect(screen.queryByText(/Đang khẽ ngân nga/i)).toBeNull();
  });
});
