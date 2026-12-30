import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { MusicDiscWidget } from '../components/MusicDiscWidget';
import { MusicPanel } from '../components/MusicPanel';
import { ScenesPanel } from '../components/ScenesPanel';
import { useAmbientBgm, type UseAmbientBgmResult } from '../hooks/useAmbientBgm';
import { AmbientBgmPlayer } from '../lib/ambientBgmPlayer';
import { SidecarApiClient } from '../lib/apiClient';
import type { AmbientBgmTrack, CharacterSummary, CustomSceneEntry, SidecarConnectionInfo } from '../lib/types';

const MOCK_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  description: 'Dịu dàng.',
  render_mode: 'static',
  assets: [],
};

const TRACK_MUSIC: AmbientBgmTrack = {
  track_id: 'builtin_rain_lofi_pad',
  title: 'Mưa phố đêm',
  subtitle: 'Rhodes trầm · tiếng mưa nhẹ',
  kind: 'music',
  mime_type: 'audio/ogg',
  file_name: 'rain_lofi_pad.ogg',
  duration_s: 96,
  file_size_bytes: 1270720,
  is_builtin: true,
  created_at: null,
};

const TRACK_NATURE: AmbientBgmTrack = {
  track_id: 'builtin_rain_thunder',
  title: 'Mưa & sấm xa',
  subtitle: 'Tiếng mưa · thiên nhiên',
  kind: 'nature',
  mime_type: 'audio/ogg',
  file_name: 'rain_thunder.ogg',
  duration_s: 96,
  file_size_bytes: 902985,
  is_builtin: true,
  created_at: null,
};

const TRACK_CUSTOM: AmbientBgmTrack = {
  track_id: 'custom_piano_01',
  title: 'Đêm đàn piano',
  subtitle: 'Tự thêm',
  kind: 'music',
  mime_type: 'audio/wav',
  file_name: 'custom_piano_01.wav',
  duration_s: 60,
  file_size_bytes: 204800,
  is_builtin: false,
  created_at: '2026-12-29T00:00:00Z',
};

function makeAmbientBgm(overrides: Partial<UseAmbientBgmResult> = {}): UseAmbientBgmResult {
  return {
    tracks: [TRACK_MUSIC, TRACK_NATURE],
    activeTrackId: null,
    activeTrack: null,
    isPlaying: false,
    isPaused: false,
    isYieldedToSongbook: false,
    isLayeredWithSongbook: false,
    isDucked: false,
    currentTimeS: 0,
    durationS: 0,
    volume: 0.35,
    playMode: 'loop_one',
    autoResume: true,
    isUploading: false,
    playTrack: vi.fn(async () => {}),
    togglePause: vi.fn(async () => {}),
    stop: vi.fn(),
    nextTrack: vi.fn(),
    prevTrack: vi.fn(),
    setVolume: vi.fn(),
    setPlayMode: vi.fn(),
    setAutoResume: vi.fn(),
    setMicDucked: vi.fn(),
    uploadTrack: vi.fn(async () => TRACK_CUSTOM),
    updateTrack: vi.fn(async () => TRACK_CUSTOM),
    deleteTrack: vi.fn(async () => {}),
    applyRemoteAction: vi.fn(),
    ...overrides,
  };
}

describe('PR #107 — Ambient BGM & 6-Item Navigation', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders 6 navigation items with hairline divider in FloatingLeftDock', () => {
    const { container } = render(
      <FloatingLeftDock
        activeTab="stage"
        isOpen={true}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        characterName="Nakano Miku"
        sidecarStatusText="Đã kết nối"
        isOnline={true}
        activeMemoryCount={0}
      />,
    );

    const dock = screen.getByLabelText('Điều hướng chính');
    const labels = within(dock)
      .getAllByRole('button')
      .map((btn) => btn.getAttribute('aria-label'));
    expect(labels).toEqual([
      'Trang chủ',
      'Ký ức',
      'Nhân vật',
      'Khung cảnh',
      'Âm nhạc',
      'Cài đặt',
    ]);
    expect(container.querySelector('.bh-drawer-divider')).not.toBeNull();
  });

  it('removes scenes and songbook sections from balanced CharactersPanel', () => {
    const { container } = render(
      <CharactersPanel
        character={MOCK_CHARACTER}
        characters={[MOCK_CHARACTER]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activePreset={{
          key: 'neutral',
          labelVi: 'Bình tĩnh',
          badgeText: 'Bình tĩnh',
          dialogueJa: '…',
          dialogueVi: '…',
        }}
        onnxVoicePackStatus="unconfigured"
        onSelectEmotion={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(container.querySelector('.characters-panel--balanced')).not.toBeNull();
    expect(container.querySelector('#bh-scenes-section')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Hộp nhạc đồng hành' })).toBeNull();
  });

  it('renders ScenesPanel hero preview with hide/show character toggle, dialogue styles, and fonts', async () => {
    const user = userEvent.setup();
    const onChangeDialogueStyle = vi.fn();
    const onChangeDialogueFont = vi.fn();
    const onToggleAdaptiveLighting = vi.fn();

    render(
      <ScenesPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        characterShortName="Miku"
        activeScene="default"
        customScenes={[]}
        activeCustomSceneId={null}
        customSceneThumbUrls={{}}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.15}
        adaptiveLightingEnabled={true}
        dialogueStyle="capsule_pill"
        dialogueFont="be_vietnam"
        spriteUrl="blob:miku-sprite"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onUploadCustomScene={vi.fn()}
        onDeleteCustomScene={vi.fn(async () => {})}
        onToggleLiveSceneMotion={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={onToggleAdaptiveLighting}
        onChangeDialogueStyle={onChangeDialogueStyle}
        onChangeDialogueFont={onChangeDialogueFont}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Thử nhép môi' })).toBeNull();
    const toggleCharBtn = screen.getByRole('button', { name: 'Ẩn nhân vật' });
    await user.click(toggleCharBtn);
    expect(screen.getByRole('button', { name: 'Hiện nhân vật' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Tắt' }));
    expect(onToggleAdaptiveLighting).toHaveBeenCalledWith(false);

    await user.click(screen.getByRole('button', { name: 'Khung kính' }));
    expect(onChangeDialogueStyle).toHaveBeenCalledWith('glass_card');

    await user.click(screen.getByRole('button', { name: 'Lora' }));
    expect(onChangeDialogueFont).toHaveBeenCalledWith('lora');
  });

  it('renders MusicPanel with 2 vertical sub-tabs, live layer card, and track controls', async () => {
    const user = userEvent.setup();
    const onPlayBgmTrack = vi.fn(async () => {});
    const onDeleteBgmTrack = vi.fn(async () => {});

    render(
      <MusicPanel
        characterId="miku_nakano"
        characterShortName="Miku"
        connection={null}
        activeMusic={null}
        bgmTracks={[TRACK_MUSIC, TRACK_NATURE, TRACK_CUSTOM]}
        bgmActiveTrack={TRACK_MUSIC}
        bgmIsPlaying={true}
        bgmIsPaused={false}
        bgmIsYieldedToSongbook={false}
        bgmIsLayeredWithSongbook={false}
        bgmVolume={0.4}
        bgmPlayMode="loop_one"
        bgmAutoResume={true}
        onPlayBgmTrack={onPlayBgmTrack}
        onToggleBgmPause={vi.fn(async () => {})}
        onStopBgm={vi.fn()}
        onBgmVolumeChange={vi.fn()}
        onBgmPlayModeChange={vi.fn()}
        onBgmAutoResumeChange={vi.fn()}
        onUploadBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onUpdateBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onDeleteBgmTrack={onDeleteBgmTrack}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('Trạng thái 2 lớp âm thanh')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Nhạc nền/ })).toHaveAttribute('aria-selected', 'true');

    await user.click(screen.getByRole('button', { name: 'Phát Mưa & sấm xa' }));
    expect(onPlayBgmTrack).toHaveBeenCalledWith('builtin_rain_thunder');

    await user.click(screen.getByRole('button', { name: 'Xoá Đêm đàn piano' }));
    expect(onDeleteBgmTrack).toHaveBeenCalledWith('custom_piano_01');

    // Switch to Songbook sub-tab
    await user.click(screen.getByRole('tab', { name: /Tủ nhạc/ }));
    expect(screen.getByRole('region', { name: 'Hộp Nhạc Đồng Hành' })).toBeInTheDocument();
  });

  it('renders MusicDiscWidget across idle, 42px ambient-only badge, 2-tab drawer, and layered songbook strip', async () => {
    const user = userEvent.setup();
    const idlePlayback = {
      isPlaying: false,
      isPaused: false,
      isDucked: false,
      currentTimeS: 0,
      durationS: 0,
      volume: 0.7,
    };

    // 1. Both off -> idle trigger
    const { rerender } = render(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={idlePlayback}
        ambientBgm={makeAmbientBgm()}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.getByTestId('music-disc-mini-trigger')).toBeInTheDocument();

    // 2. Ambient BGM only -> 42px collapsed circular disc badge
    const ambientOnly = makeAmbientBgm({
      activeTrackId: TRACK_MUSIC.track_id,
      activeTrack: TRACK_MUSIC,
      isPlaying: true,
      volume: 0.4,
    });
    rerender(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={idlePlayback}
        ambientBgm={ambientOnly}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    const badge = screen.getByTestId('music-disc-collapsed-badge');
    expect(badge.className).toContain('music-disc-collapsed-badge--ambient');
    expect(badge).toHaveAttribute('title', 'Mưa phố đêm · 40%');

    // Clicking badge opens 2-tab morphed drawer with ambient player
    await user.click(badge);
    expect(screen.getByTestId('music-quick-drawer')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Nhạc nền' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('music-disc-ambient-player')).toBeInTheDocument();

    // Collapse back to badge
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn bảng nhạc nền' }));
    expect(screen.getByTestId('music-disc-collapsed-badge')).toBeInTheDocument();

    // 3. Songbook active + nature ambient layered -> strip shows "+ title"
    const layeredAmbient = makeAmbientBgm({
      activeTrackId: TRACK_NATURE.track_id,
      activeTrack: TRACK_NATURE,
      isPlaying: true,
      isLayeredWithSongbook: true,
      volume: 0.3,
    });
    rerender(
      <MusicDiscWidget
        activeMusic={{
          songId: 's1',
          title: 'Blue Bird',
          artist: 'Ikimonogakari',
          mood: 'upbeat',
          durationS: 200,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 20,
          durationS: 200,
          volume: 0.7,
        }}
        ambientBgm={layeredAmbient}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    const widget = screen.getByTestId('music-disc-widget');
    expect(widget.textContent).toContain('+ Mưa & sấm xa');

    // Opening drawer from Songbook strip selects Tủ nhạc tab and shows layer bar
    await user.click(widget.querySelector('.bh-music-strip-track') as HTMLElement);
    expect(screen.getByRole('tab', { name: 'Tủ nhạc' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Chạy nền: Mưa & sấm xa · 30%/)).toBeInTheDocument();
  });

  it('F6: shows yielded status bar on Tủ nhạc tab and tonearm + duration on ambient player card', async () => {
    const user = userEvent.setup();
    const onStopSongbook = vi.fn();
    const yieldedAmbient = makeAmbientBgm({
      activeTrackId: TRACK_MUSIC.track_id,
      activeTrack: TRACK_MUSIC,
      isPlaying: false,
      isPaused: false,
      isYieldedToSongbook: true,
      currentTimeS: 12,
      durationS: 96,
      volume: 0.35,
    });

    render(
      <MusicDiscWidget
        activeMusic={{
          songId: 's1',
          title: 'Blue Bird',
          artist: 'Ikimonogakari',
          mood: 'upbeat',
          durationS: 200,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 20,
          durationS: 200,
          volume: 0.7,
        }}
        ambientBgm={yieldedAmbient}
        onTogglePause={vi.fn()}
        onStop={onStopSongbook}
      />,
    );

    const widget = screen.getByTestId('music-disc-widget');
    await user.click(widget.querySelector('.bh-music-strip-track') as HTMLElement);
    expect(screen.getByRole('tab', { name: 'Tủ nhạc' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Tạm nhường: Mưa phố đêm')).toBeInTheDocument();

    const stopBtn = screen.getByRole('button', { name: 'Dừng Tủ nhạc' });
    await user.click(stopBtn);
    expect(onStopSongbook).toHaveBeenCalledTimes(1);

    // Switch to Nhạc nền tab and verify tonearm + read-only duration
    await user.click(screen.getByRole('tab', { name: 'Nhạc nền' }));
    const ambientCard = screen.getByTestId('music-disc-ambient-player');
    expect(ambientCard.querySelector('.bh-music-tonearm')).not.toBeNull();
    expect(within(ambientCard).getByText('00:12')).toBeInTheDocument();
    expect(within(ambientCard).getByText('01:36')).toBeInTheDocument();
  });

  it('F1 & F2: useAmbientBgm syncs activeTrackIdRef on playTrack/stop and exposes isMicDucked in isDucked', async () => {
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18765,
      sessionToken: 'tok',
      version: '0.5.0',
    };
    const fakeBlob = new Blob(['ogg'], { type: 'audio/ogg' });
    vi.spyOn(SidecarApiClient.prototype, 'listAmbientBgmTracks').mockResolvedValue([TRACK_MUSIC]);
    vi.spyOn(SidecarApiClient.prototype, 'getAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });
    vi.spyOn(SidecarApiClient.prototype, 'updateAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });
    const fetchBlobSpy = vi
      .spyOn(SidecarApiClient.prototype, 'fetchAmbientBgmAudioBlob')
      .mockResolvedValue(fakeBlob);
    const playBlobSpy = vi
      .spyOn(AmbientBgmPlayer.prototype, 'playBlob')
      .mockResolvedValue('playing');

    const { result } = renderHook(() =>
      useAmbientBgm(conn, {
        activeMusic: null,
        songbookIsPlaying: false,
        isSpeakingAudio: false,
        isMuted: false,
      }),
    );

    // F1a: immediate microtask resolution still calls playBlob
    await act(async () => {
      await result.current.playTrack('builtin_rain_lofi_pad');
    });
    expect(fetchBlobSpy).toHaveBeenCalledWith('builtin_rain_lofi_pad');
    expect(playBlobSpy).toHaveBeenCalledTimes(1);

    // F1b: stop() while fetch is pending cancels playback
    let resolvePendingBlob!: (b: Blob) => void;
    fetchBlobSpy.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolvePendingBlob = resolve;
        }),
    );
    playBlobSpy.mockClear();

    let pendingPlay!: Promise<void>;
    act(() => {
      pendingPlay = result.current.playTrack('builtin_rain_lofi_pad');
    });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      resolvePendingBlob(fakeBlob);
      await pendingPlay;
    });
    expect(playBlobSpy).not.toHaveBeenCalled();

    // F2: isDucked reflects mic ducking when isSpeakingAudio is false
    expect(result.current.isDucked).toBe(false);
    act(() => {
      result.current.setMicDucked(true);
    });
    expect(result.current.isDucked).toBe(true);
    act(() => {
      result.current.setMicDucked(false);
    });
    expect(result.current.isDucked).toBe(false);
  });

  it('R3-2: renders Lorem ipsum sample copy across all 3 dialogue styles in ScenesPanel', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ScenesPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        characterShortName="Miku"
        activeScene="default"
        customScenes={[]}
        activeCustomSceneId={null}
        customSceneThumbUrls={{}}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.15}
        adaptiveLightingEnabled={true}
        dialogueStyle="capsule_pill"
        dialogueFont="lora"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onUploadCustomScene={vi.fn()}
        onDeleteCustomScene={vi.fn(async () => {})}
        onToggleLiveSceneMotion={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={vi.fn()}
        onChangeDialogueStyle={vi.fn()}
        onChangeDialogueFont={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText(/Lorem ipsum dolor sit amet, consectetur adipiscing elit/)).toBeInTheDocument();

    rerender(
      <ScenesPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        characterShortName="Miku"
        activeScene="default"
        customScenes={[]}
        activeCustomSceneId={null}
        customSceneThumbUrls={{}}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.15}
        adaptiveLightingEnabled={true}
        dialogueStyle="glass_card"
        dialogueFont="lora"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onUploadCustomScene={vi.fn()}
        onDeleteCustomScene={vi.fn(async () => {})}
        onToggleLiveSceneMotion={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={vi.fn()}
        onChangeDialogueStyle={vi.fn()}
        onChangeDialogueFont={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );
    expect(screen.getByText('Bạn: Lorem ipsum dolor sit amet')).toBeInTheDocument();

    rerender(
      <ScenesPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        characterShortName="Miku"
        activeScene="default"
        customScenes={[]}
        activeCustomSceneId={null}
        customSceneThumbUrls={{}}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.15}
        adaptiveLightingEnabled={true}
        dialogueStyle="live_stream"
        dialogueFont="lora"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onUploadCustomScene={vi.fn()}
        onDeleteCustomScene={vi.fn(async () => {})}
        onToggleLiveSceneMotion={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={vi.fn()}
        onChangeDialogueStyle={vi.fn()}
        onChangeDialogueFont={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );
    expect(screen.getByText('Lorem ipsum dolor sit amet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Ẩn nhân vật' }));
    expect(screen.getByRole('button', { name: 'Hiện nhân vật' })).toBeInTheDocument();
  });

  it('R3-3: renders PA 1 3-zone now-playing bar with prev/pause/next and Tắt button (no 4th square button)', async () => {
    const user = userEvent.setup();
    const onPrevBgmTrack = vi.fn();
    const onToggleBgmPause = vi.fn(async () => {});
    const onNextBgmTrack = vi.fn();
    const onStopBgm = vi.fn();

    render(
      <MusicPanel
        characterId="miku_nakano"
        characterShortName="Miku"
        connection={null}
        activeMusic={null}
        bgmTracks={[TRACK_MUSIC, TRACK_NATURE]}
        bgmActiveTrack={TRACK_MUSIC}
        bgmIsPlaying={true}
        bgmIsPaused={false}
        bgmIsYieldedToSongbook={false}
        bgmIsLayeredWithSongbook={false}
        bgmVolume={0.35}
        bgmPlayMode="loop_one"
        bgmAutoResume={true}
        onPlayBgmTrack={vi.fn(async () => {})}
        onToggleBgmPause={onToggleBgmPause}
        onPrevBgmTrack={onPrevBgmTrack}
        onNextBgmTrack={onNextBgmTrack}
        onStopBgm={onStopBgm}
        onBgmVolumeChange={vi.fn()}
        onBgmPlayModeChange={vi.fn()}
        onBgmAutoResumeChange={vi.fn()}
        onUploadBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onUpdateBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onDeleteBgmTrack={vi.fn(async () => {})}
        onBackToStage={vi.fn()}
      />,
    );

    const nowBar = screen.getByRole('region', { name: 'Thanh phát nhạc nền' });
    const transport = nowBar.querySelector('.bh-bgm-nowbar-transport');
    expect(transport).not.toBeNull();
    expect(transport!.querySelectorAll('button')).toHaveLength(3);

    await user.click(within(nowBar).getByRole('button', { name: 'Bài nhạc nền trước' }));
    expect(onPrevBgmTrack).toHaveBeenCalledTimes(1);

    await user.click(within(nowBar).getByRole('button', { name: 'Tạm dừng nhạc nền' }));
    expect(onToggleBgmPause).toHaveBeenCalledTimes(1);

    await user.click(within(nowBar).getByRole('button', { name: 'Bài nhạc nền tiếp' }));
    expect(onNextBgmTrack).toHaveBeenCalledTimes(1);

    await user.click(within(nowBar).getByRole('button', { name: 'Tắt' }));
    expect(onStopBgm).toHaveBeenCalledTimes(1);
  });

  it('R3-5: MusicDiscWidget collapses 9 ambient tracks to 3 with search/expand and nests tabs & layer bars inside cards', async () => {
    const user = userEvent.setup();
    const nineTracks: AmbientBgmTrack[] = Array.from({ length: 9 }, (_, i) => ({
      ...TRACK_MUSIC,
      track_id: `builtin_track_${i + 1}`,
      title: i === 8 ? 'Mưa & sấm xa' : `Giai điệu đêm ${i + 1}`,
      kind: i === 8 ? 'nature' : 'music',
    }));

    const ambient = makeAmbientBgm({
      tracks: nineTracks,
      activeTrackId: nineTracks[0].track_id,
      activeTrack: nineTracks[0],
      isPlaying: true,
      volume: 0.35,
    });

    const { rerender } = render(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={{
          isPlaying: false,
          isPaused: false,
          isDucked: false,
          currentTimeS: 0,
          durationS: 0,
          volume: 0.7,
        }}
        ambientBgm={ambient}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('music-disc-collapsed-badge'));
    const drawer = screen.getByTestId('music-quick-drawer');
    const queueCard = drawer.querySelector('.bh-music-card--queue')!;
    expect(queueCard.querySelector('.bh-music-source-tabs')).not.toBeNull();
    expect(queueCard.querySelectorAll('.bh-music-drawer-li')).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: /Xem thêm 6 bài/i }));
    expect(queueCard.querySelectorAll('.bh-music-drawer-li')).toHaveLength(9);

    await user.click(screen.getByRole('button', { name: 'Tìm nhanh nhạc nền' }));
    const searchInput = screen.getByLabelText('Tìm nhanh nhạc nền theo tên');
    await user.type(searchInput, 'sấm xa');
    expect(queueCard.querySelectorAll('.bh-music-drawer-li')).toHaveLength(1);
    expect(within(queueCard as HTMLElement).getByText('Mưa & sấm xa')).toBeInTheDocument();

    // Verify layer bar sits INSIDE .bh-music-card--player for layered & yielded states
    rerender(
      <MusicDiscWidget
        activeMusic={{
          songId: 's1',
          title: 'Blue Bird',
          artist: 'Ikimonogakari',
          mood: 'upbeat',
          durationS: 200,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 10,
          durationS: 200,
          volume: 0.7,
        }}
        ambientBgm={makeAmbientBgm({
          tracks: nineTracks,
          activeTrackId: nineTracks[8].track_id,
          activeTrack: nineTracks[8],
          isPlaying: true,
          isLayeredWithSongbook: true,
          volume: 0.3,
        })}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    const widget = screen.getByTestId('music-disc-widget');
    await user.click(widget.querySelector('.bh-music-strip-track') as HTMLElement);
    const playerCard = screen.getByTestId('music-quick-drawer').querySelector('.bh-music-card--player')!;
    expect(playerCard.querySelector('.bh-music-layer-bar')).not.toBeNull();
    expect(within(playerCard as HTMLElement).getByText('Chạy nền: Mưa & sấm xa · 30%')).toBeInTheDocument();
  });

  it('F8: useAmbientBgm hydrates all 9 tracks cleanly under React.StrictMode without duplicate fetch', async () => {
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18766,
      sessionToken: 'tok-strict',
      version: '0.5.0',
    };
    const nineTracks: AmbientBgmTrack[] = Array.from({ length: 9 }, (_, i) => ({
      ...TRACK_MUSIC,
      track_id: `builtin_strict_${i + 1}`,
      title: `Track ${i + 1}`,
      kind: i === 8 ? 'nature' : 'music',
    }));
    const listSpy = vi
      .spyOn(SidecarApiClient.prototype, 'listAmbientBgmTracks')
      .mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(nineTracks), 10)),
      );
    vi.spyOn(SidecarApiClient.prototype, 'getAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });

    const { result, rerender } = renderHook(
      () =>
        useAmbientBgm(conn, {
          activeMusic: null,
          songbookIsPlaying: false,
          isSpeakingAudio: false,
          isMuted: false,
        }),
      { wrapper: React.StrictMode },
    );

    await waitFor(() => {
      expect(result.current.tracks).toHaveLength(9);
    });
    const callsAfterHydrate = listSpy.mock.calls.length;
    rerender();
    await waitFor(() => {
      expect(result.current.tracks).toHaveLength(9);
    });
    expect(listSpy.mock.calls.length).toBe(callsAfterHydrate);
  });

  it('F9 & F10: ScenesPanel applies adaptive lighting SVG filter and uses real stage dialogue classes', () => {
    const baseProps = {
      characterId: 'miku_nakano',
      characterDisplayName: 'Nakano Miku',
      characterShortName: 'Miku',
      activeScene: 'default' as const,
      customScenes: [],
      activeCustomSceneId: null,
      customSceneThumbUrls: {},
      liveSceneMotionEnabled: true,
      scrimOpacity: 0.1,
      spriteUrl: 'blob:miku',
      characterAvatarUrl: 'blob:miku-avatar',
      dialogueFont: 'lora' as const,
      onSelectScene: vi.fn(),
      onSelectCustomScene: vi.fn(),
      onUploadCustomScene: vi.fn(),
      onDeleteCustomScene: vi.fn(async () => {}),
      onToggleLiveSceneMotion: vi.fn(),
      onChangeScrimOpacity: vi.fn(),
      onToggleAdaptiveLighting: vi.fn(),
      onChangeDialogueStyle: vi.fn(),
      onChangeDialogueFont: vi.fn(),
      onBackToStage: vi.fn(),
    };

    const { container, rerender } = render(
      <ScenesPanel {...baseProps} adaptiveLightingEnabled={true} dialogueStyle="capsule_pill" />,
    );

    // F9: SVG filter & auto lighting attribute present
    expect(container.querySelector('svg.bh-lighting-svg-defs')).not.toBeNull();
    const filterEl = container.querySelector('filter[id^="bh-scenes-preview-lighting-"]');
    expect(filterEl).not.toBeNull();
    expect(container.querySelector('[data-adaptive-lighting="auto"]')).not.toBeNull();

    // F10: capsule_pill uses real stage classes & zero legacy classes
    expect(container.querySelector('.bh-cap-wrap')).not.toBeNull();
    expect(container.querySelector('.bh-cap-identity')).not.toBeNull();
    expect(container.querySelector('.bh-cap-pill')).not.toBeNull();
    expect(container.querySelector('.bh-cap-text')).not.toBeNull();
    expect(container.querySelector('.bh-stage-avatar')).not.toBeNull();
    expect(container.querySelector('.bh-scene-preview-sub-pill')).toBeNull();

    // F9 off + F10 glass_card
    rerender(
      <ScenesPanel {...baseProps} adaptiveLightingEnabled={false} dialogueStyle="glass_card" />,
    );
    expect(container.querySelector('svg.bh-lighting-svg-defs')).toBeNull();
    expect(container.querySelector('[data-adaptive-lighting="off"]')).not.toBeNull();
    expect(container.querySelector('.bh-glass-card')).not.toBeNull();
    expect(container.querySelector('.bh-glass-head')).not.toBeNull();
    expect(container.querySelector('.bh-glass-identity')).not.toBeNull();
    expect(container.querySelector('.bh-glass-user-echo')).not.toBeNull();
    expect(container.querySelector('.bh-glass-text')).not.toBeNull();
    expect(container.querySelector('.bh-stage-avatar')).not.toBeNull();
    expect(container.querySelector('.bh-scene-preview-glass')).toBeNull();

    // F10 live_stream
    rerender(
      <ScenesPanel {...baseProps} adaptiveLightingEnabled={false} dialogueStyle="live_stream" />,
    );
    expect(container.querySelector('.bh-live-stream-dock')).not.toBeNull();
    expect(container.querySelector('.bh-stream-bubble--user')).not.toBeNull();
    expect(container.querySelector('.bh-stream-bubble--miku-latest')).not.toBeNull();
    expect(container.querySelector('.bh-stream-miku-head')).not.toBeNull();
    expect(container.querySelector('.bh-stage-avatar')).not.toBeNull();
    expect(container.querySelector('.bh-scene-preview-stream')).toBeNull();
  });

  it('F11: prevents overlap on togglePause, in-flight fetch yield, and rapid AmbientBgmPlayer.playBlob', async () => {
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18767,
      sessionToken: 'tok-f11',
      version: '0.5.0',
    };
    const fakeBlob = new Blob(['ogg'], { type: 'audio/ogg' });
    const onStopSongbook = vi.fn();

    vi.spyOn(SidecarApiClient.prototype, 'listAmbientBgmTracks').mockResolvedValue([TRACK_MUSIC]);
    vi.spyOn(SidecarApiClient.prototype, 'getAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });
    vi.spyOn(SidecarApiClient.prototype, 'updateAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });

    // F11a: togglePause() resumes music BGM -> must stop Songbook first
    const playBlobSpy = vi
      .spyOn(AmbientBgmPlayer.prototype, 'playBlob')
      .mockResolvedValue('playing');
    const resumeSpy = vi
      .spyOn(AmbientBgmPlayer.prototype, 'resume')
      .mockResolvedValue('playing');
    vi.spyOn(AmbientBgmPlayer.prototype, 'hasLoadedTrack').mockReturnValue(true);
    vi.spyOn(AmbientBgmPlayer.prototype, 'isPlaying').mockReturnValue(false);
    vi.spyOn(AmbientBgmPlayer.prototype, 'pause').mockResolvedValue(undefined);
    const fetchSpy = vi
      .spyOn(SidecarApiClient.prototype, 'fetchAmbientBgmAudioBlob')
      .mockResolvedValue(fakeBlob);

    const activeSong = {
      songId: 's1',
      title: 'Blue Bird',
      artist: 'Ikimonogakari',
      mood: 'upbeat' as const,
      durationS: 200,
      source: 'manual' as const,
    };

    const { result, rerender } = renderHook(
      (props: { activeMusic: typeof activeSong | null; songbookIsPlaying: boolean }) =>
        useAmbientBgm(conn, {
          activeMusic: props.activeMusic,
          songbookIsPlaying: props.songbookIsPlaying,
          isSpeakingAudio: false,
          isMuted: false,
          onStopSongbook,
        }),
      {
        initialProps: { activeMusic: null as typeof activeSong | null, songbookIsPlaying: false },
      },
    );

    await waitFor(() => {
      expect(result.current.tracks).toHaveLength(1);
    });

    // Load track while Songbook is off, then pause it
    await act(async () => {
      await result.current.playTrack('builtin_rain_lofi_pad');
    });
    await act(async () => {
      await result.current.togglePause();
    });

    // Load paused Songbook and resume BGM via togglePause -> onStopSongbook must be called
    rerender({ activeMusic: activeSong, songbookIsPlaying: false });
    onStopSongbook.mockClear();
    resumeSpy.mockClear();
    await act(async () => {
      await result.current.togglePause();
    });
    expect(onStopSongbook).toHaveBeenCalledTimes(1);
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // F11b: Songbook starts while playTrack fetch is in-flight -> must stop cleanly and NOT call playBlob
    let resolveBlob!: (b: Blob) => void;
    fetchSpy.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolveBlob = resolve;
        }),
    );
    playBlobSpy.mockClear();

    rerender({ activeMusic: null, songbookIsPlaying: false });
    act(() => {
      result.current.stop();
    });

    let pendingPlay!: Promise<void>;
    act(() => {
      pendingPlay = result.current.playTrack('builtin_rain_lofi_pad');
    });
    rerender({ activeMusic: activeSong, songbookIsPlaying: true });
    await act(async () => {
      resolveBlob(fakeBlob);
      await pendingPlay;
    });
    expect(playBlobSpy).not.toHaveBeenCalled();
    expect(result.current.activeTrackId).toBeNull();
    expect(result.current.isYieldedToSongbook).toBe(false);

    // F11c: Rapid playBlob calls on real AmbientBgmPlayer cancel the first without hanging
    vi.restoreAllMocks();
    const createdAudios: Array<{ paused: boolean; volume: number }> = [];
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:mock-${createdAudios.length}`);
    URL.revokeObjectURL = vi.fn();

    class MockAudio {
      src: string;
      loop = false;
      preload = 'auto';
      volume = 1;
      paused = true;
      ended = false;
      duration = 96;
      currentTime = 0;
      onplay: (() => void) | null = null;
      onpause: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(url: string) {
        this.src = url;
        createdAudios.push(this);
      }
      async play() {
        this.paused = false;
        this.onplay?.();
      }
      pause() {
        this.paused = true;
        this.onpause?.();
      }
    }
    globalThis.Audio = MockAudio as unknown as typeof Audio;

    try {
      const player = new AmbientBgmPlayer();
      expect(await player.playBlob(fakeBlob, { fadeInMs: 0 })).toBe('playing');
      const p1 = player.playBlob(fakeBlob, { fadeInMs: 0, fadeOutPreviousMs: 250 });
      const p2 = player.playBlob(fakeBlob, { fadeInMs: 0, fadeOutPreviousMs: 250 });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe('cancelled');
      expect(r2).toBe('playing');
      expect(createdAudios.filter((a) => !a.paused)).toHaveLength(1);
      player.dispose();
    } finally {
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });

  it('F12 & F13: shows songbook search button with 2 songs and animates eq bars (active vs paused)', async () => {
    const user = userEvent.setup();
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18768,
      sessionToken: 'tok-f12',
      version: '0.5.0',
    };
    const twoSongs = [
      {
        id: 'song-1',
        title: 'Snowfall',
        artist: 'Oneheart',
        mood: 'chill' as const,
        source: 'builtin' as const,
        duration_s: 120,
        file_name: 'snowfall.ogg',
      },
      {
        id: 'song-2',
        title: 'Blue Bird',
        artist: 'Ikimonogakari',
        mood: 'upbeat' as const,
        source: 'builtin' as const,
        duration_s: 200,
        file_name: 'blue_bird.ogg',
      },
    ];
    vi.spyOn(SidecarApiClient.prototype, 'getCharacterSongs').mockResolvedValue({
      character_id: 'miku_nakano',
      settings: {
        comfort_suggest_enabled: false,
        default_volume: 0.75,
        local_folder_path: null,
      },
      songs: twoSongs,
    });

    const { rerender, container } = render(
      <MusicDiscWidget
        activeMusic={{
          songId: 'song-1',
          title: 'Snowfall',
          artist: 'Oneheart',
          mood: 'chill',
          durationS: 120,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 10,
          durationS: 120,
          volume: 0.7,
        }}
        connection={conn}
        ambientBgm={makeAmbientBgm()}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    const widget = screen.getByTestId('music-disc-widget');
    await user.click(widget.querySelector('.bh-music-strip-track') as HTMLElement);

    // F13: active playing eq bars (3 bars, not paused)
    await waitFor(() => {
      expect(container.querySelector('.bh-music-eq-bars')).not.toBeNull();
    });
    const eqBars = container.querySelector('.bh-music-eq-bars')!;
    expect(eqBars.querySelectorAll('.bh-music-eq-bar')).toHaveLength(3);
    expect(eqBars.classList.contains('is-paused')).toBe(false);

    // F12: search button present with only 2 songs and filters cleanly
    await user.click(screen.getByRole('button', { name: 'Tìm nhanh bài hát' }));
    const searchInput = screen.getByLabelText('Tìm nhanh bài hát theo tên hoặc nghệ sĩ');
    await user.type(searchInput, 'Blue Bird');
    expect(container.querySelectorAll('.bh-music-drawer-li')).toHaveLength(1);
    expect(screen.getByText('Blue Bird')).toBeInTheDocument();

    // F13: paused state adds .is-paused
    await user.clear(searchInput);
    rerender(
      <MusicDiscWidget
        activeMusic={{
          songId: 'song-1',
          title: 'Snowfall',
          artist: 'Oneheart',
          mood: 'chill',
          durationS: 120,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: false,
          isPaused: true,
          isDucked: false,
          currentTimeS: 10,
          durationS: 120,
          volume: 0.7,
        }}
        connection={conn}
        ambientBgm={makeAmbientBgm()}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('.bh-music-eq-bars.is-paused')).not.toBeNull();
    });
  });

  it('Round 6: keeps bottom player on tab switch, pauses on current BGM row click, resumes BGM only on full Songbook stop, and toggles master BGM switch', async () => {
    const user = userEvent.setup();
    const toggleBgmPause = vi.fn(async () => {});
    const playBgmTrack = vi.fn(async () => {});

    // 1. MusicDiscWidget keeps Songbook bottom player visible on Nhạc nền tab when BGM is null
    const { rerender: rerenderWidget } = render(
      <MusicDiscWidget
        activeMusic={{
          songId: 'song-1',
          title: 'Snowfall',
          artist: 'Oneheart',
          mood: 'chill',
          durationS: 120,
          source: 'manual',
        }}
        playbackState={{
          isPlaying: true,
          isPaused: false,
          isDucked: false,
          currentTimeS: 10,
          durationS: 120,
          volume: 0.7,
        }}
        ambientBgm={makeAmbientBgm({
          tracks: [TRACK_MUSIC, TRACK_NATURE],
          activeTrackId: null,
          activeTrack: null,
          togglePause: toggleBgmPause,
          playTrack: playBgmTrack,
        })}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    const widget = screen.getByTestId('music-disc-widget');
    await user.click(widget.querySelector('.bh-music-strip-track') as HTMLElement);
    await user.click(screen.getByRole('tab', { name: 'Nhạc nền' }));
    expect(screen.getByTestId('music-disc-widget')).toBeInTheDocument();

    // 2. Clicking current BGM row calls togglePause() instead of playTrack()
    rerenderWidget(
      <MusicDiscWidget
        activeMusic={null}
        playbackState={{
          isPlaying: false,
          isPaused: false,
          isDucked: false,
          currentTimeS: 0,
          durationS: 0,
          volume: 0.7,
        }}
        ambientBgm={makeAmbientBgm({
          tracks: [TRACK_MUSIC, TRACK_NATURE],
          activeTrackId: TRACK_MUSIC.track_id,
          activeTrack: TRACK_MUSIC,
          isPlaying: true,
          togglePause: toggleBgmPause,
          playTrack: playBgmTrack,
        })}
        onTogglePause={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Mưa phố đêm/i }));
    expect(toggleBgmPause).toHaveBeenCalledTimes(1);
    expect(playBgmTrack).not.toHaveBeenCalled();

    cleanup();

    // 3. useAmbientBgm stops music BGM symmetrically when Songbook plays (never auto-resumes), keeps nature layering
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 18769,
      sessionToken: 'tok-r6',
      version: '0.5.0',
    };
    const fakeBlob = new Blob(['ogg'], { type: 'audio/ogg' });
    vi.spyOn(SidecarApiClient.prototype, 'listAmbientBgmTracks').mockResolvedValue([
      TRACK_MUSIC,
      TRACK_NATURE,
    ]);
    vi.spyOn(SidecarApiClient.prototype, 'getAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });
    vi.spyOn(SidecarApiClient.prototype, 'updateAmbientBgmPreference').mockResolvedValue({
      active_track_id: null,
      volume: 0.35,
      play_mode: 'loop_one',
      auto_resume: false,
      has_saved_preference: true,
    });
    vi.spyOn(SidecarApiClient.prototype, 'fetchAmbientBgmAudioBlob').mockResolvedValue(fakeBlob);
    vi.spyOn(AmbientBgmPlayer.prototype, 'playBlob').mockResolvedValue('playing');
    const stopSpy = vi
      .spyOn(AmbientBgmPlayer.prototype, 'stop')
      .mockResolvedValue(undefined);
    const resumeSpy = vi
      .spyOn(AmbientBgmPlayer.prototype, 'resumeFromSongbook')
      .mockResolvedValue('playing');

    const activeSong = {
      songId: 's1',
      title: 'Blue Bird',
      artist: 'Ikimonogakari',
      mood: 'upbeat' as const,
      durationS: 200,
      source: 'manual' as const,
    };

    const { result, rerender } = renderHook(
      (props: { activeMusic: typeof activeSong | null; songbookIsPlaying: boolean }) =>
        useAmbientBgm(conn, {
          activeMusic: props.activeMusic,
          songbookIsPlaying: props.songbookIsPlaying,
          isSpeakingAudio: false,
          isMuted: false,
        }),
      {
        initialProps: { activeMusic: null as typeof activeSong | null, songbookIsPlaying: false },
      },
    );

    await waitFor(() => {
      expect(result.current.tracks).toHaveLength(2);
    });
    await act(async () => {
      await result.current.playTrack('builtin_rain_lofi_pad');
    });

    // Songbook plays -> music BGM stops completely
    rerender({ activeMusic: activeSong, songbookIsPlaying: true });
    expect(stopSpy).toHaveBeenCalledWith(200);
    expect(result.current.activeTrackId).toBeNull();
    expect(result.current.isYieldedToSongbook).toBe(false);

    // Songbook pauses then stops completely -> stays silent (never auto-resumes)
    rerender({ activeMusic: activeSong, songbookIsPlaying: false });
    rerender({ activeMusic: null, songbookIsPlaying: false });
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(result.current.activeTrackId).toBeNull();

    // Nature track keeps layering when Songbook plays
    await act(async () => {
      await result.current.playTrack('builtin_rain_thunder');
    });
    stopSpy.mockClear();
    rerender({ activeMusic: activeSong, songbookIsPlaying: true });
    expect(stopSpy).not.toHaveBeenCalled();
    expect(result.current.activeTrackId).toBe('builtin_rain_thunder');

    // 4. MusicPanel master "Bật nhạc nền" switch
    const onStopBgm = vi.fn();
    const onPlayPanelBgm = vi.fn(async () => {});
    const { rerender: rerenderPanel } = render(
      <MusicPanel
        characterId="miku_nakano"
        characterShortName="Miku"
        connection={null}
        activeMusic={null}
        bgmTracks={[TRACK_MUSIC, TRACK_NATURE]}
        bgmActiveTrack={TRACK_MUSIC}
        bgmIsPlaying={true}
        bgmIsPaused={false}
        bgmIsYieldedToSongbook={false}
        bgmIsLayeredWithSongbook={false}
        bgmVolume={0.35}
        bgmPlayMode="loop_one"
        bgmAutoResume={true}
        onPlayBgmTrack={onPlayPanelBgm}
        onToggleBgmPause={vi.fn(async () => {})}
        onStopBgm={onStopBgm}
        onBgmVolumeChange={vi.fn()}
        onBgmPlayModeChange={vi.fn()}
        onBgmAutoResumeChange={vi.fn()}
        onUploadBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onUpdateBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onDeleteBgmTrack={vi.fn(async () => {})}
        onBackToStage={vi.fn()}
      />,
    );

    const masterSwitch = screen.getByRole('switch', { name: 'Bật nhạc nền' });
    expect(masterSwitch).toHaveAttribute('aria-checked', 'true');
    await user.click(masterSwitch);
    expect(onStopBgm).toHaveBeenCalledTimes(1);

    rerenderPanel(
      <MusicPanel
        characterId="miku_nakano"
        characterShortName="Miku"
        connection={null}
        activeMusic={null}
        bgmTracks={[TRACK_MUSIC, TRACK_NATURE]}
        bgmActiveTrack={null}
        bgmIsPlaying={false}
        bgmIsPaused={false}
        bgmIsYieldedToSongbook={false}
        bgmIsLayeredWithSongbook={false}
        bgmVolume={0.35}
        bgmPlayMode="loop_one"
        bgmAutoResume={true}
        onPlayBgmTrack={onPlayPanelBgm}
        onToggleBgmPause={vi.fn(async () => {})}
        onStopBgm={onStopBgm}
        onBgmVolumeChange={vi.fn()}
        onBgmPlayModeChange={vi.fn()}
        onBgmAutoResumeChange={vi.fn()}
        onUploadBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onUpdateBgmTrack={vi.fn(async () => TRACK_CUSTOM)}
        onDeleteBgmTrack={vi.fn(async () => {})}
        onBackToStage={vi.fn()}
      />,
    );
    const masterSwitchOff = screen.getByRole('switch', { name: 'Bật nhạc nền' });
    expect(masterSwitchOff).toHaveAttribute('aria-checked', 'false');
    await user.click(masterSwitchOff);
    expect(onPlayPanelBgm).toHaveBeenCalledWith(TRACK_MUSIC.track_id);
  });

  it('PR #108: ScenesPanel live preview <video> integrates cleanly with PR #107 hide/show character, adaptive lighting, and dialogue styles', async () => {
    const user = userEvent.setup();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const customVideo: CustomSceneEntry = {
      scene_id: 'builtin_rainy_highrise',
      title: 'Đêm mưa cao tầng',
      kind: 'video',
      mime_type: 'video/mp4',
      file_name: 'media.mp4',
      thumb_file_name: 'thumb.webp',
      has_thumbnail: true,
      luminance: 0.18,
      width: 1920,
      height: 1080,
      duration_s: 18,
      file_size_bytes: 5_100_000,
      created_at: '2026-12-30T00:00:00Z',
      is_builtin: true,
    };

    const onToggleAdaptiveLighting = vi.fn();
    const onChangeDialogueStyle = vi.fn();
    const onChangeDialogueFont = vi.fn();

    const baseProps = {
      characterId: 'miku_nakano',
      characterDisplayName: 'Nakano Miku',
      characterShortName: 'Miku',
      activeScene: 'default' as const,
      customScenes: [customVideo],
      activeCustomSceneId: customVideo.scene_id,
      customSceneThumbUrls: { [customVideo.scene_id]: 'blob:thumb-highrise' },
      activeCustomSceneMediaUrl: 'blob:video-highrise',
      liveSceneMotionEnabled: true,
      scrimOpacity: 0.15,
      spriteUrl: 'blob:miku-sprite',
      characterAvatarUrl: 'blob:miku-avatar',
      onSelectScene: vi.fn(),
      onSelectCustomScene: vi.fn(),
      onUploadCustomScene: vi.fn(),
      onDeleteCustomScene: vi.fn(async () => {}),
      onToggleLiveSceneMotion: vi.fn(),
      onChangeScrimOpacity: vi.fn(),
      onToggleAdaptiveLighting,
      onChangeDialogueStyle,
      onChangeDialogueFont,
      onBackToStage: vi.fn(),
    };

    const { container, rerender } = render(
      <ScenesPanel
        {...baseProps}
        adaptiveLightingEnabled={true}
        dialogueStyle="capsule_pill"
        dialogueFont="be_vietnam"
      />,
    );

    // Live preview video renders and starts playing alongside PR #107 hero controls
    const previewVideo = container.querySelector('video.bh-preview-custom-bg') as HTMLVideoElement;
    expect(previewVideo).not.toBeNull();
    expect(previewVideo).toHaveAttribute('src', 'blob:video-highrise');
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-adaptive-lighting="auto"]')).not.toBeNull();
    expect(container.querySelector('.bh-cap-wrap')).not.toBeNull();

    // Hide/show character toggle leaves preview video intact
    await user.click(screen.getByRole('button', { name: 'Ẩn nhân vật' }));
    expect(screen.getByRole('button', { name: 'Hiện nhân vật' })).toBeInTheDocument();
    expect(container.querySelector('video.bh-preview-custom-bg')).toBe(previewVideo);

    await user.click(screen.getByRole('button', { name: 'Hiện nhân vật' }));
    expect(screen.getByRole('button', { name: 'Ẩn nhân vật' })).toBeInTheDocument();
    expect(container.querySelector('[data-adaptive-lighting="auto"]')).not.toBeNull();

    // Adaptive lighting toggle & dialogue style switches coexist with preview video
    await user.click(screen.getByRole('button', { name: 'Tắt' }));
    expect(onToggleAdaptiveLighting).toHaveBeenCalledWith(false);
    await user.click(screen.getByRole('button', { name: 'Khung kính' }));
    expect(onChangeDialogueStyle).toHaveBeenCalledWith('glass_card');
    await user.click(screen.getByRole('button', { name: 'Lora' }));
    expect(onChangeDialogueFont).toHaveBeenCalledWith('lora');

    rerender(
      <ScenesPanel
        {...baseProps}
        adaptiveLightingEnabled={false}
        dialogueStyle="live_stream"
        dialogueFont="lora"
      />,
    );
    expect(container.querySelector('video.bh-preview-custom-bg')).toBe(previewVideo);
    expect(container.querySelector('[data-adaptive-lighting="off"]')).not.toBeNull();
    expect(container.querySelector('.bh-live-stream-dock')).not.toBeNull();
  });
});
