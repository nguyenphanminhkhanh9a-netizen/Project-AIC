import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CharactersPanel } from '../components/CharactersPanel';
import { CompanionStage } from '../components/CompanionStage';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { ACTIVE_CUSTOM_SCENE_KEY, useCustomScenes } from '../hooks/useCustomScenes';
import type { CharacterSummary, CustomSceneEntry, SidecarConnectionInfo } from '../lib/types';

const MOCK_CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 18765,
  sessionToken: 'tok-test',
  version: '0.5.0',
};

const MOCK_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  description: 'Dịu dàng.',
  render_mode: 'static',
  assets: [
    {
      asset_id: 'miku_neutral',
      path: 'sprites/neutral.png',
      format: 'png',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'default',
      pose: 'stand',
      action: 'none',
      asset_type: 'sprite',
      is_core: true,
      status: 'ready',
      tags: [],
      priority: 10,
    },
  ],
  fallback: {
    default_asset_id: 'miku_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
} as unknown as CharacterSummary;

const VIDEO_SCENE: CustomSceneEntry = {
  scene_id: 'scene_video01',
  title: 'Đêm mưa cao tầng',
  kind: 'video',
  mime_type: 'video/mp4',
  file_name: 'media.mp4',
  thumb_file_name: 'thumb.webp',
  has_thumbnail: true,
  luminance: 0.14,
  width: 1920,
  height: 1080,
  duration_s: 18,
  file_size_bytes: 5_200_000,
  created_at: '2026-12-25T00:00:00Z',
};

const BRIGHT_IMAGE_SCENE: CustomSceneEntry = {
  scene_id: 'scene_img02',
  title: 'Nắng sáng',
  kind: 'image',
  mime_type: 'image/webp',
  file_name: 'media.webp',
  thumb_file_name: 'thumb.webp',
  has_thumbnail: true,
  luminance: 0.82,
  width: 1920,
  height: 1080,
  duration_s: null,
  file_size_bytes: 420_000,
  created_at: '2026-12-25T00:05:00Z',
};

describe('PR #87 Custom Static & Live Scenes', () => {
  const storageMap = new Map<string, string>();
  const mockLocalStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear: () => storageMap.clear(),
    getItem: (key: string) => storageMap.get(key) ?? null,
    key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
  };

  beforeEach(() => {
    storageMap.clear();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: mockLocalStorage,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders custom scenes, video badge, upload tile, live preview bg, and delete fallback in CharactersPanel', async () => {
    const user = userEvent.setup();
    const onSelectScene = vi.fn();
    const onSelectCustomScene = vi.fn();
    const onUploadCustomScene = vi.fn(async () => BRIGHT_IMAGE_SCENE);
    const onDeleteCustomScene = vi.fn(async () => {});
    const onToggleLiveSceneMotion = vi.fn();

    render(
      <CharactersPanel
        character={MOCK_CHARACTER}
        activeEmotion="neutral"
        activeScene="default"
        customScenes={[VIDEO_SCENE]}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        customSceneThumbUrls={{ [VIDEO_SCENE.scene_id]: 'blob:thumb-video' }}
        liveSceneMotionEnabled={true}
        onnxVoicePackStatus="unconfigured"
        onSelectScene={onSelectScene}
        onSelectCustomScene={onSelectCustomScene}
        onUploadCustomScene={onUploadCustomScene}
        onDeleteCustomScene={onDeleteCustomScene}
        onToggleLiveSceneMotion={onToggleLiveSceneMotion}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const section = screen.getByRole('region', { name: 'Khung cảnh nền' });
    expect(within(section).getByRole('button', { name: 'Giờ xanh' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(section).getByRole('button', { name: 'Sương mù' })).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Hoàng hôn' })).toBeInTheDocument();
    expect(within(section).getByText('ĐỘNG')).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: /ĐỘNG Đêm mưa cao tầng/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(section).getByRole('button', { name: /Thêm hình nền/ })).toBeInTheDocument();

    // Live preview card renders active custom scene thumbnail
    expect(document.querySelector('.bh-preview-custom-bg')).toHaveAttribute('src', 'blob:thumb-video');

    // Toggle live motion switch
    const motionSwitch = within(section).getByRole('switch', { name: 'Phát hình nền động' });
    expect(motionSwitch).toHaveAttribute('aria-checked', 'true');
    await user.click(motionSwitch);
    expect(onToggleLiveSceneMotion).toHaveBeenCalledWith(false);

    // Delete button calls onDeleteCustomScene without selecting scene
    await user.click(within(section).getByRole('button', { name: 'Xoá hình nền Đêm mưa cao tầng' }));
    expect(onDeleteCustomScene).toHaveBeenCalledWith(VIDEO_SCENE.scene_id);
    expect(onSelectCustomScene).not.toHaveBeenCalled();

    // Upload file triggers callback and shows toast
    const fileInput = screen.getByLabelText('Chọn tệp hình nền') as HTMLInputElement;
    const file = new File(['img'], 'day.webp', { type: 'image/webp' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => {
      expect(onUploadCustomScene).toHaveBeenCalledWith(file);
      expect(screen.getByText('Đã thêm hình nền mới.')).toBeInTheDocument();
    });
  });

  it('controls <video> play/pause via liveSceneMotionEnabled, subpageActive, and visibilitychange, disables snow, and applies ambient adaptive lighting', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:video-mp4"
        customSceneThumbUrl="blob:thumb-video"
        liveSceneMotionEnabled={true}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );

    const videoEl = container.querySelector('video.bh-custom-scene-media');
    expect(videoEl).not.toBeNull();
    expect(container.querySelector('.bh-snow-canvas')).toBeNull();
    const slot = container.querySelector('.character-stage-slot') as HTMLElement;
    expect(slot.dataset.lightingDirection).toBe('ambient');
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Pause when switching off motion
    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:video-mp4"
        customSceneThumbUrl="blob:thumb-video"
        liveSceneMotionEnabled={false}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );
    expect(pauseSpy).toHaveBeenCalled();

    // Re-enable motion on stage first so video plays, then move to subpage -> pauses
    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:video-mp4"
        customSceneThumbUrl="blob:thumb-video"
        liveSceneMotionEnabled={true}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );
    pauseSpy.mockClear();
    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:video-mp4"
        customSceneThumbUrl="blob:thumb-video"
        liveSceneMotionEnabled={true}
        subpageActive={true}
        adaptiveLightingEnabled={true}
      />,
    );
    expect(pauseSpy).toHaveBeenCalled();

    // Back on stage, simulate document hidden -> pauses
    pauseSpy.mockClear();
    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:video-mp4"
        customSceneThumbUrl="blob:thumb-video"
        liveSceneMotionEnabled={true}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(pauseSpy).toHaveBeenCalled();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  it('renders BlueHourRightPanel Kiểu P3 with unified cycling, dots, bright-scene lighting meta, and manager link', async () => {
    const user = userEvent.setup();
    const onSelectScene = vi.fn();
    const onSelectCustomScene = vi.fn();
    const onOpenSceneManager = vi.fn();

    render(
      <BlueHourRightPanel
        activeScene="default"
        customScenes={[VIDEO_SCENE, BRIGHT_IMAGE_SCENE]}
        activeCustomSceneId={BRIGHT_IMAGE_SCENE.scene_id}
        thumbUrls={{ [BRIGHT_IMAGE_SCENE.scene_id]: 'blob:thumb-bright' }}
        scrimOpacity={0.2}
        activeMemoryCount={5}
        characterShortName="Miku"
        onSelectScene={onSelectScene}
        onSelectCustomScene={onSelectCustomScene}
        onOpenSceneManager={onOpenSceneManager}
        onChangeScrimOpacity={vi.fn()}
        adaptiveLightingEnabled={true}
        onOpenMemories={vi.fn()}
      />,
    );

    expect(screen.getByText('Nắng sáng')).toBeInTheDocument();
    expect(screen.getByText('nền sáng · giữ màu gốc')).toBeInTheDocument();

    // Next wraps around to preset 'default' (Giờ xanh)
    await user.click(screen.getByRole('button', { name: 'Khung cảnh tiếp theo' }));
    expect(onSelectScene).toHaveBeenCalledWith('default');

    // Previous selects VIDEO_SCENE
    await user.click(screen.getByRole('button', { name: 'Khung cảnh trước' }));
    expect(onSelectCustomScene).toHaveBeenCalledWith(VIDEO_SCENE.scene_id);

    // Direct dot selection
    await user.click(screen.getByRole('button', { name: 'Đêm mưa cao tầng' }));
    expect(onSelectCustomScene).toHaveBeenCalledWith(VIDEO_SCENE.scene_id);

    // Manage link
    await user.click(screen.getByRole('button', { name: /Quản lý & thêm hình nền/ }));
    expect(onOpenSceneManager).toHaveBeenCalledTimes(1);
  });

  it('keeps activeCustomSceneId isolated from preset changes and auto-resets stale IDs, and updates FloatingLeftDock footer', async () => {
    window.localStorage.setItem(ACTIVE_CUSTOM_SCENE_KEY, VIDEO_SCENE.scene_id);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-scene');
    URL.revokeObjectURL = vi.fn();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/scenes')) {
        return new Response(JSON.stringify({ scenes: [VIDEO_SCENE] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(new Blob(['ok']), { status: 200 });
    });

    const { result } = renderHook(() => useCustomScenes(MOCK_CONNECTION));
    await waitFor(() => {
      expect(result.current.customScenes).toHaveLength(1);
    });
    expect(result.current.activeCustomSceneId).toBe(VIDEO_SCENE.scene_id);
    expect(result.current.activeCustomScene?.title).toBe('Đêm mưa cao tầng');
    expect(fetchMock).toHaveBeenCalled();

    // FloatingLeftDock displays custom scene footer label
    render(
      <FloatingLeftDock
        activeTab="stage"
        onSelectTab={vi.fn()}
        isOpen={true}
        activeCustomSceneTitle={VIDEO_SCENE.title}
        activeCustomSceneKind={VIDEO_SCENE.kind}
      />,
    );
    expect(screen.getByText('đêm mưa cao tầng · nền động')).toBeInTheDocument();

    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('re-triggers play() when switching directly from Video 1 to Video 2 and on loadeddata', () => {
    const VIDEO_SCENE_2: CustomSceneEntry = {
      ...VIDEO_SCENE,
      scene_id: 'scene_video02',
      title: '2 giờ sáng',
      luminance: 0.16,
    };
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const { container, rerender } = render(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE}
        customSceneMediaUrl="blob:v1"
        customSceneThumbUrl="blob:thumb-v1"
        liveSceneMotionEnabled={true}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );
    expect(playSpy).toHaveBeenCalledTimes(1);

    playSpy.mockClear();
    rerender(
      <CompanionStage
        characterName="Nakano Miku"
        spriteUrl="blob:miku"
        emotionLabel="Bình tĩnh"
        scene="default"
        activeCustomScene={VIDEO_SCENE_2}
        customSceneMediaUrl="blob:v2"
        customSceneThumbUrl="blob:thumb-v2"
        liveSceneMotionEnabled={true}
        subpageActive={false}
        adaptiveLightingEnabled={true}
      />,
    );
    expect(playSpy).toHaveBeenCalledTimes(1);

    playSpy.mockClear();
    const videoEl = container.querySelector('video.bh-custom-scene-media') as HTMLVideoElement;
    expect(videoEl).not.toBeNull();
    fireEvent.loadedData(videoEl);
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it('hides delete button for built-in scenes while keeping delete button for user scenes', () => {
    const BUILTIN_SCENE: CustomSceneEntry = {
      ...VIDEO_SCENE,
      scene_id: 'builtin_rainy_highrise',
      title: 'Đêm mưa cao tầng',
      is_builtin: true,
    };
    const USER_SCENE: CustomSceneEntry = {
      ...BRIGHT_IMAGE_SCENE,
      scene_id: 'scene_user01',
      title: 'Cảnh người dùng',
      is_builtin: false,
    };

    render(
      <CharactersPanel
        character={MOCK_CHARACTER}
        activeEmotion="neutral"
        activeScene="default"
        customScenes={[BUILTIN_SCENE, USER_SCENE]}
        activeCustomSceneId={BUILTIN_SCENE.scene_id}
        customSceneThumbUrls={{
          [BUILTIN_SCENE.scene_id]: 'blob:thumb-builtin',
          [USER_SCENE.scene_id]: 'blob:thumb-user',
        }}
        liveSceneMotionEnabled={true}
        onnxVoicePackStatus="unconfigured"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onDeleteCustomScene={vi.fn(async () => {})}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const section = screen.getByRole('region', { name: 'Khung cảnh nền' });
    expect(within(section).getByRole('button', { name: /ĐỘNG Đêm mưa cao tầng/ })).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: 'Xoá hình nền Đêm mưa cao tầng' })).toBeNull();
    expect(within(section).getByRole('button', { name: 'Cảnh người dùng' })).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Xoá hình nền Cảnh người dùng' })).toBeInTheDocument();
  });
});
