import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CompanionStage } from '../components/CompanionStage';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { ScenesPanel } from '../components/ScenesPanel';
import { ACTIVE_CUSTOM_SCENE_KEY, ACTIVE_SCENE_PRESET_KEY, useCustomScenes } from '../hooks/useCustomScenes';
import { useSidecarSession } from '../hooks/useSidecarSession';
import * as tauriBridge from '../lib/tauriBridge';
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

  it('renders custom scenes, video badge, upload tile, live preview bg, and delete fallback in ScenesPanel', async () => {
    const user = userEvent.setup();
    const onSelectScene = vi.fn();
    const onSelectCustomScene = vi.fn();
    const onUploadCustomScene = vi.fn(async () => BRIGHT_IMAGE_SCENE);
    const onDeleteCustomScene = vi.fn(async () => {});
    const onToggleLiveSceneMotion = vi.fn();

    render(
      <ScenesPanel
        characterId={MOCK_CHARACTER.character_id}
        characterDisplayName={MOCK_CHARACTER.display_name}
        characterShortName="Miku"
        activeScene="default"
        customScenes={[VIDEO_SCENE]}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        customSceneThumbUrls={{ [VIDEO_SCENE.scene_id]: 'blob:thumb-video' }}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.1}
        adaptiveLightingEnabled={true}
        dialogueStyle="capsule_pill"
        dialogueFont="be_vietnam"
        onSelectScene={onSelectScene}
        onSelectCustomScene={onSelectCustomScene}
        onUploadCustomScene={onUploadCustomScene}
        onDeleteCustomScene={onDeleteCustomScene}
        onToggleLiveSceneMotion={onToggleLiveSceneMotion}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={vi.fn()}
        onChangeDialogueStyle={vi.fn()}
        onChangeDialogueFont={vi.fn()}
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
    const motionSwitch = screen.getByRole('switch', { name: 'Phát hình nền động' });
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
      <ScenesPanel
        characterId={MOCK_CHARACTER.character_id}
        characterDisplayName={MOCK_CHARACTER.display_name}
        characterShortName="Miku"
        activeScene="default"
        customScenes={[BUILTIN_SCENE, USER_SCENE]}
        activeCustomSceneId={BUILTIN_SCENE.scene_id}
        customSceneThumbUrls={{
          [BUILTIN_SCENE.scene_id]: 'blob:thumb-builtin',
          [USER_SCENE.scene_id]: 'blob:thumb-user',
        }}
        liveSceneMotionEnabled={true}
        scrimOpacity={0.1}
        adaptiveLightingEnabled={true}
        dialogueStyle="capsule_pill"
        dialogueFont="be_vietnam"
        onSelectScene={vi.fn()}
        onSelectCustomScene={vi.fn()}
        onUploadCustomScene={vi.fn(async () => BRIGHT_IMAGE_SCENE)}
        onDeleteCustomScene={vi.fn(async () => {})}
        onToggleLiveSceneMotion={vi.fn()}
        onChangeScrimOpacity={vi.fn()}
        onToggleAdaptiveLighting={vi.fn()}
        onChangeDialogueStyle={vi.fn()}
        onChangeDialogueFont={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const section = screen.getByRole('region', { name: 'Khung cảnh nền' });
    expect(within(section).getByRole('button', { name: /ĐỘNG Đêm mưa cao tầng/ })).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: 'Xoá hình nền Đêm mưa cao tầng' })).toBeNull();
    expect(within(section).getByRole('button', { name: 'Cảnh người dùng' })).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Xoá hình nền Cảnh người dùng' })).toBeInTheDocument();
  });

  it('hydrates scene preference from SQLite API and persists preset/custom changes via PUT', async () => {
    const onHydratePresetScene = vi.fn();
    const putCalls: Array<Record<string, unknown>> = [];

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-pref');
    URL.revokeObjectURL = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/scenes') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ scenes: [VIDEO_SCENE] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/scenes/preference') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            preset_scene: 'cozy_study',
            custom_scene_id: VIDEO_SCENE.scene_id,
            live_motion_enabled: false,
            has_saved_preference: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/scenes/preference') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putCalls.push(body);
        return new Response(
          JSON.stringify({
            preset_scene: body.preset_scene ?? 'cozy_study',
            custom_scene_id: body.custom_scene_id ?? null,
            live_motion_enabled: body.live_motion_enabled ?? false,
            has_saved_preference: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(new Blob(['ok']), { status: 200 });
    });

    const { result } = renderHook(() => useCustomScenes(MOCK_CONNECTION, { onHydratePresetScene }));
    await waitFor(() => {
      expect(result.current.customScenes).toHaveLength(1);
      expect(result.current.activeCustomSceneId).toBe(VIDEO_SCENE.scene_id);
      expect(result.current.liveSceneMotionEnabled).toBe(false);
    });
    expect(onHydratePresetScene).toHaveBeenCalledWith('cozy_study');

    act(() => {
      result.current.persistPresetScene('sunset_warm');
    });
    await waitFor(() => {
      expect(putCalls.some((p) => p.preset_scene === 'sunset_warm' && p.custom_scene_id === null)).toBe(true);
    });

    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('ignores visual.state default scene overwrite when envelope carries a turn_id', async () => {
    window.localStorage.setItem(ACTIVE_SCENE_PRESET_KEY, 'sunset_warm');

    class MockWebSocket {
      static instances: MockWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readyState = 1;
      constructor(public url: string) {
        MockWebSocket.instances.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }

    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 18765,
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue(MOCK_CONNECTION);
    vi.stubGlobal('WebSocket', MockWebSocket);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-sprite');
    URL.revokeObjectURL = vi.fn();

    const fullChar = {
      character_id: 'miku_nakano',
      display_name: 'Nakano Miku',
      schema_version: '1.0',
      default_locale: 'ja-JP',
      default_outfit: 'school_uniform',
      description: 'Third sister',
      default_asset_id: 'miku_core_idle_neutral',
      asset_count: 1,
      outfits: ['school_uniform'],
      fallbacks: {
        default_asset_id: 'miku_core_idle_neutral',
        emotion_fallbacks: {},
        state_fallbacks: {},
      },
      assets: [
        {
          asset_id: 'miku_core_idle_neutral',
          path: 'assets/core/idle_neutral.webp',
          format: 'webp',
          state: 'idle',
          emotion: 'neutral',
          intensity: 0.5,
          outfit: 'school_uniform',
          pose: 'standing',
          action: 'idle',
          asset_type: 'sprite_full',
          is_core: true,
          status: 'ready',
          tags: [],
          priority: 100,
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/v1/health')) {
          return new Response(
            JSON.stringify({ status: 'ok', version: '0.5.0', environment: 'test' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/config') || url.endsWith('/api/v1/config/public')) {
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
        if (url.endsWith('/api/v1/characters/active')) {
          return new Response(
            JSON.stringify({ character_id: 'miku_nakano', character: fullChar }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/characters')) {
          return new Response(
            JSON.stringify({
              total: 1,
              active_character_id: 'miku_nakano',
              characters: [fullChar],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/conversations')) {
          return new Response(JSON.stringify({ conversations: [], total: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(new Blob(['ok']), { status: 200 });
      }),
    );

    const { result, unmount } = renderHook(() => useSidecarSession({ enableAudioPlayback: false }));
    await waitFor(() => {
      expect(result.current.activeScene).toBe('sunset_warm');
      expect(MockWebSocket.instances.length).toBeGreaterThan(0);
    });

    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          schema_version: '1.0',
          type: 'visual.state',
          conversation_id: 'conv-1',
          turn_id: 'turn-123',
          payload: {
            character_id: 'miku_nakano',
            state: 'idle',
            emotion: 'happy',
            scene: 'default',
            effects: [],
            transition_ms: 200,
          },
        }),
      });
    });

    // Turn-scoped default scene from AI must NOT reset user's persisted sunset_warm
    expect(result.current.activeScene).toBe('sunset_warm');

    // Explicit non-turn visual.state (user command) CAN reset to default
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          schema_version: '1.0',
          type: 'visual.state',
          conversation_id: 'conv-1',
          turn_id: null,
          payload: {
            character_id: 'miku_nakano',
            state: 'idle',
            emotion: 'neutral',
            scene: 'default',
            effects: [],
            transition_ms: 200,
          },
        }),
      });
    });
    await waitFor(() => {
      expect(result.current.activeScene).toBe('default');
    });

    unmount();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    vi.unstubAllGlobals();
  });

  it('sets autoplay when shouldPlayCustomVideo is true and retries play() once via pointerdown/keydown wakeup with unmount cleanup', async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    // 1. When play() resolves, autoplay attribute is present and play() is called once
    const { container, rerender, unmount } = render(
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

    const videoEl = container.querySelector('video.bh-custom-scene-media') as HTMLVideoElement;
    expect(videoEl).not.toBeNull();
    expect(videoEl).toHaveAttribute('autoplay');
    expect(playSpy).toHaveBeenCalledTimes(1);

    // When motion disabled, autoplay attribute is removed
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
    expect(videoEl).not.toHaveAttribute('autoplay');
    unmount();

    // 2. When play() rejects, 1-shot pointerdown retries play() once
    playSpy.mockReset();
    playSpy
      .mockRejectedValueOnce(new Error('Autoplay blocked'))
      .mockResolvedValue(undefined);

    const mountPointer = render(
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
    expect(playSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });

    playSpy.mockClear();
    fireEvent.pointerDown(window);
    expect(playSpy).toHaveBeenCalledTimes(1);

    // 1-shot: second pointerdown / keydown does not re-invoke play()
    fireEvent.pointerDown(window);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(playSpy).toHaveBeenCalledTimes(1);
    mountPointer.unmount();

    // 3. When play() rejects, 1-shot keydown retries play(), and unmount cleans up pending listeners
    playSpy.mockReset();
    playSpy
      .mockRejectedValueOnce(new Error('Autoplay blocked'))
      .mockResolvedValue(undefined);

    const mountKey = render(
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
    await act(async () => {
      await Promise.resolve();
    });
    playSpy.mockClear();
    fireEvent.keyDown(window, { key: ' ' });
    expect(playSpy).toHaveBeenCalledTimes(1);
    mountKey.unmount();

    // 4. Unmounting before user interaction removes wakeup listeners cleanly
    playSpy.mockReset();
    playSpy.mockRejectedValue(new Error('Autoplay blocked'));

    const mountCleanup = render(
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
    await act(async () => {
      await Promise.resolve();
    });
    playSpy.mockClear();
    mountCleanup.unmount();
    fireEvent.pointerDown(window);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(playSpy).not.toHaveBeenCalled();
  });

  it('renders <video class="bh-preview-custom-bg"> in ScenesPanel when activeCustomSceneMediaUrl is provided, syncs play/pause, and falls back to <img>', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const baseProps = {
      characterId: MOCK_CHARACTER.character_id,
      characterDisplayName: MOCK_CHARACTER.display_name,
      characterShortName: 'Miku',
      activeScene: 'default' as const,
      customScenes: [VIDEO_SCENE, BRIGHT_IMAGE_SCENE],
      customSceneThumbUrls: {
        [VIDEO_SCENE.scene_id]: 'blob:thumb-video',
        [BRIGHT_IMAGE_SCENE.scene_id]: 'blob:thumb-bright',
      },
      scrimOpacity: 0.1,
      adaptiveLightingEnabled: true,
      dialogueStyle: 'capsule_pill' as const,
      dialogueFont: 'be_vietnam' as const,
      onSelectScene: vi.fn(),
      onSelectCustomScene: vi.fn(),
      onUploadCustomScene: vi.fn(async () => BRIGHT_IMAGE_SCENE),
      onDeleteCustomScene: vi.fn(async () => {}),
      onToggleLiveSceneMotion: vi.fn(),
      onChangeScrimOpacity: vi.fn(),
      onToggleAdaptiveLighting: vi.fn(),
      onChangeDialogueStyle: vi.fn(),
      onChangeDialogueFont: vi.fn(),
      onBackToStage: vi.fn(),
    };

    const { container, rerender } = render(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        activeCustomSceneMediaUrl="blob:preview-video"
        liveSceneMotionEnabled={true}
      />,
    );

    const previewVideo = container.querySelector('video.bh-preview-custom-bg') as HTMLVideoElement;
    expect(previewVideo).not.toBeNull();
    expect(previewVideo).toHaveAttribute('src', 'blob:preview-video');
    expect(previewVideo).toHaveAttribute('autoplay');
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Toggling liveSceneMotionEnabled to false pauses preview video
    pauseSpy.mockClear();
    rerender(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        activeCustomSceneMediaUrl="blob:preview-video"
        liveSceneMotionEnabled={false}
      />,
    );
    expect(previewVideo).not.toHaveAttribute('autoplay');
    expect(pauseSpy).toHaveBeenCalled();

    // Toggling liveSceneMotionEnabled back to true resumes playback
    playSpy.mockClear();
    rerender(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        activeCustomSceneMediaUrl="blob:preview-video"
        liveSceneMotionEnabled={true}
      />,
    );
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Fallback to <img> when activeCustomSceneMediaUrl is null
    rerender(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        activeCustomSceneMediaUrl={null}
        liveSceneMotionEnabled={true}
      />,
    );
    expect(container.querySelector('video.bh-preview-custom-bg')).toBeNull();
    const fallbackImgNull = container.querySelector('img.bh-preview-custom-bg');
    expect(fallbackImgNull).not.toBeNull();
    expect(fallbackImgNull).toHaveAttribute('src', 'blob:thumb-video');

    // Fallback to <img> when activeCustomSceneMediaUrl is omitted
    rerender(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={VIDEO_SCENE.scene_id}
        liveSceneMotionEnabled={true}
      />,
    );
    expect(container.querySelector('video.bh-preview-custom-bg')).toBeNull();
    expect(container.querySelector('img.bh-preview-custom-bg')).toHaveAttribute('src', 'blob:thumb-video');

    // Fallback to <img> when active scene kind === 'image', even if activeCustomSceneMediaUrl is passed
    rerender(
      <ScenesPanel
        {...baseProps}
        activeCustomSceneId={BRIGHT_IMAGE_SCENE.scene_id}
        activeCustomSceneMediaUrl="blob:preview-image"
        liveSceneMotionEnabled={true}
      />,
    );
    expect(container.querySelector('video.bh-preview-custom-bg')).toBeNull();
    expect(container.querySelector('img.bh-preview-custom-bg')).toHaveAttribute('src', 'blob:thumb-bright');
  });
});
