import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { MusicDiscWidget } from '../components/MusicDiscWidget';
import { MusicPanel } from '../components/MusicPanel';
import { ScenesPanel } from '../components/ScenesPanel';
import type { UseAmbientBgmResult } from '../hooks/useAmbientBgm';
import type { AmbientBgmTrack, CharacterSummary } from '../lib/types';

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
});
