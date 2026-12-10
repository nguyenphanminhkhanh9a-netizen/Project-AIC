import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayApp } from '../OverlayApp';
import { OverlayDismissApp } from '../OverlayDismissApp';
import { CharacterOverlay } from '../components/CharacterOverlay';
import { MOOD_PRESETS } from '../hooks/useSidecarSession';
import { resolveOverlaySubtitleColor } from '../lib/characterTheme';
import { emitStageStateSync } from '../lib/stageSyncBridge';
import * as tauriBridge from '../lib/tauriBridge';

class FakeOverlayWebSocket {
  static OPEN = 1;
  static instances: FakeOverlayWebSocket[] = [];

  readonly url: string;
  readyState = FakeOverlayWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeOverlayWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-08T00:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 2 },
          }),
        }),
      );
    });
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitVisualState(emotion: string, assetId: string): void {
    this.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          schema_version: '1.0',
          event_id: 'evt-sync',
          timestamp: '2026-12-08T00:00:01Z',
          conversation_id: 'm0-main-stage-session',
          turn_id: null,
          type: 'visual.state',
          payload: {
            character_id: 'miku_nakano',
            state: 'speaking',
            emotion,
            intensity: 0.7,
            scene: 'default',
            asset_id: assetId,
            effects: [],
            transition_ms: 250,
          },
        }),
      }),
    );
  }
}

function dispatchPointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  opts: { button?: number; pointerId?: number; screenX?: number; screenY?: number },
): void {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: opts.button ?? 0,
    screenX: opts.screenX ?? 0,
    screenY: opts.screenY ?? 0,
  });
  Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
  target.dispatchEvent(ev);
}

describe('CharacterOverlay (Minimal Transparent Spec)', () => {
  it('renders only sprite + Vietnamese subtitle with zero visible buttons or boxes', () => {
    const { container } = render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Ngại ngùng"
        subtitleVi="Chào cậu nhé"
        subtitleColor="#ffd1dc"
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onHideOverlay={vi.fn()}
      />,
    );

    const img = screen.getByRole('img', { name: 'Nakano Miku (Ngại ngùng)' });
    expect(img).toHaveAttribute('src', 'blob:miku-sprite');
    expect(screen.getByText('Chào cậu nhé')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    const root = container.querySelector('.overlay-root') as HTMLElement;
    expect(root.style.getPropertyValue('--overlay-subtitle-color')).toBe('#ffd1dc');
    expect(root.querySelector('[data-tauri-drag-region]')).not.toBeInTheDocument();
  });

  it('hides subtitle line completely when subtitleVi is empty', () => {
    const { container } = render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Bình tĩnh"
        subtitleVi="   "
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onHideOverlay={vi.fn()}
      />,
    );

    expect(container.querySelector('.overlay-subtitle')).not.toBeInTheDocument();
  });

  it('opens compact right-click context menu and dismisses on outside pointerdown', async () => {
    const user = userEvent.setup();
    const onFocusMainWindow = vi.fn();
    const onToggleAlwaysOnTop = vi.fn();
    const onHideOverlay = vi.fn();

    const { container } = render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:miku-sprite"
        emotionLabel="Ngại ngùng"
        subtitleVi="Phụ đề tiếng Việt"
        alwaysOnTop={true}
        onFocusMainWindow={onFocusMainWindow}
        onToggleAlwaysOnTop={onToggleAlwaysOnTop}
        onHideOverlay={onHideOverlay}
      />,
    );

    const root = container.querySelector('.overlay-root') as HTMLElement;
    fireEvent.contextMenu(root, { clientX: 80, clientY: 120 });

    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Mở Cửa sổ Chính' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Tắt Ghim trên cùng' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Ẩn Overlay' })).toBeInTheDocument();

    fireEvent.pointerDown(window);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.contextMenu(root, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.contextMenu(root, { clientX: 80, clientY: 120 });
    await user.click(screen.getByRole('menuitem', { name: 'Mở Cửa sổ Chính' }));
    expect(onFocusMainWindow).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('resolves per-character subtitle color tokens cleanly', () => {
    expect(resolveOverlaySubtitleColor('miku_nakano')).toBe('#ffe8f0');
    expect(resolveOverlaySubtitleColor('miku_nakano', '#a5f3fc')).toBe('#a5f3fc');
    expect(resolveOverlaySubtitleColor('unknown_char')).toBeUndefined();
  });
});

describe('OverlayApp (Dual-Window SessionHub Sync)', () => {
  beforeEach(() => {
    FakeOverlayWebSocket.instances = [];

    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 54321,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });

    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 54321,
      sessionToken: 'ram-only-overlay-token',
      version: '0.5.0',
    });

    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });

    vi.stubGlobal('WebSocket', FakeOverlayWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:overlay-miku-sprite');
    URL.revokeObjectURL = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/v1/health')) {
          return new Response(
            JSON.stringify({
              status: 'healthy',
              version: '0.5.0',
              environment: 'development',
              uptime_seconds: 2.0,
              active_sessions: 2,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              environment: 'development',
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['ja-JP', 'vi-VN'],
              ai_access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/characters')) {
          return new Response(
            JSON.stringify({
              total: 2,
              characters: [
                {
                  character_id: 'miku_nakano',
                  display_name: 'Nakano Miku',
                  schema_version: '1.0',
                  default_locale: 'ja-JP',
                  default_outfit: 'school_uniform',
                  description: 'Third sister',
                  default_asset_id: 'miku_core_idle_neutral',
                  asset_count: 5,
                  outfits: ['school_uniform'],
                  fallbacks: {
                    default_asset_id: 'miku_core_idle_neutral',
                    emotion_fallbacks: {},
                    state_fallbacks: {},
                  },
                  assets: [
                    {
                      asset_id: 'miku_core_blush_shy',
                      path: 'assets/core/blush_shy.webp',
                      format: 'webp',
                      state: 'speaking',
                      emotion: 'shy',
                      intensity: 0.75,
                      outfit: 'school_uniform',
                      pose: 'standing',
                      action: 'idle',
                      asset_type: 'sprite_full',
                      is_core: true,
                      status: 'ready',
                      tags: [],
                      priority: 100,
                    },
                    {
                      asset_id: 'miku_core_happy',
                      path: 'assets/core/happy.webp',
                      format: 'webp',
                      state: 'speaking',
                      emotion: 'happy',
                      intensity: 0.7,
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
                },
                {
                  character_id: 'sora_kurosaki',
                  display_name: 'Sora Kurosaki',
                  schema_version: '1.0',
                  default_locale: 'ja-JP',
                  default_outfit: 'autumn_coat',
                  description: 'Stargazer',
                  default_asset_id: 'sora_core_neutral',
                  asset_count: 1,
                  outfits: ['autumn_coat'],
                  fallbacks: {
                    default_asset_id: 'sora_core_neutral',
                    emotion_fallbacks: {},
                    state_fallbacks: {},
                  },
                  assets: [
                    {
                      asset_id: 'sora_core_happy',
                      path: 'assets/core/happy.webp',
                      format: 'webp',
                      state: 'speaking',
                      emotion: 'happy',
                      intensity: 0.75,
                      outfit: 'autumn_coat',
                      pose: 'standing',
                      action: 'idle',
                      asset_type: 'sprite_full',
                      is_core: true,
                      status: 'ready',
                      tags: [],
                      priority: 100,
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('syncs Vietnamese subtitle and asset from SessionHub visual.state without showing Japanese text', async () => {
    render(<OverlayApp />);

    await waitFor(() => {
      expect(FakeOverlayWebSocket.instances).toHaveLength(1);
    });

    const ws = FakeOverlayWebSocket.instances[0];
    expect(ws.url).toBe('ws://127.0.0.1:54321/api/v1/ws/conversations/m0-main-stage-session');
    expect(ws.url).not.toContain('ram-only-overlay-token');

    await waitFor(() => {
      expect(screen.getByText(MOOD_PRESETS.shy.dialogueVi)).toBeInTheDocument();
    });
    expect(screen.queryByText(MOOD_PRESETS.shy.dialogueJa)).not.toBeInTheDocument();

    ws.emitVisualState('happy', 'miku_core_happy');

    await waitFor(() => {
      expect(screen.getByText(MOOD_PRESETS.happy.dialogueVi)).toBeInTheDocument();
    });
    expect(screen.queryByText(MOOD_PRESETS.happy.dialogueJa)).not.toBeInTheDocument();
  });

  it('syncs conversationId, new variant asset (custom_shy_v1), and subtitle from Main Window stageSyncBridge without playing audio', async () => {
    render(<OverlayApp />);

    await waitFor(() => {
      expect(FakeOverlayWebSocket.instances).toHaveLength(1);
    });

    await emitStageStateSync({
      conversationId: 'conv-new-from-main',
      characterId: 'miku_nakano',
      emotion: 'shy',
      assetId: 'custom_shy_v1',
      dialogueVi: 'Phụ đề đồng bộ tức thì từ Sảnh chính!',
      subtitleRevision: 5,
      transitionMs: 260,
      updatedAt: Date.now(),
    });

    await waitFor(() => {
      expect(
        FakeOverlayWebSocket.instances.some(
          (inst) => inst.url === 'ws://127.0.0.1:54321/api/v1/ws/conversations/conv-new-from-main',
        ),
      ).toBe(true);
      expect(screen.getByText('Phụ đề đồng bộ tức thì từ Sảnh chính!')).toBeInTheDocument();
    });
    expect(
      vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/assets/custom_shy_v1')),
    ).toBe(true);
  });

  it('syncs cross-character switch (miku_nakano -> sora_kurosaki) via stageSyncBridge without throwing', async () => {
    render(<OverlayApp />);

    await waitFor(() => {
      expect(FakeOverlayWebSocket.instances).toHaveLength(1);
    });

    await emitStageStateSync({
      conversationId: 'conv-sora-1',
      characterId: 'sora_kurosaki',
      emotion: 'happy',
      assetId: 'sora_core_happy',
      dialogueVi: 'Chào bạn, mình là Sora đây.',
      subtitleRevision: 8,
      transitionMs: 260,
      updatedAt: Date.now(),
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Sora Kurosaki')).toBeInTheDocument();
      expect(screen.getByText('Chào bạn, mình là Sora đây.')).toBeInTheDocument();
    });
    expect(
      vi.mocked(fetch).mock.calls.some(([u]) =>
        String(u).includes('/characters/sora_kurosaki/assets/sora_core_happy'),
      ),
    ).toBe(true);
  });

  it('uses custom pointer drag (begin/update/finish) without startCurrentWindowDragging and opens menu on right click', async () => {
    const startWindowDragSpy = vi
      .spyOn(tauriBridge, 'startCurrentWindowDragging')
      .mockResolvedValue(undefined);
    const beginSpy = vi
      .spyOn(tauriBridge, 'beginOverlayDrag')
      .mockResolvedValue({ x: 100, y: 200, width: 420, height: 640 });
    const updateSpy = vi.spyOn(tauriBridge, 'updateOverlayDrag').mockResolvedValue(true);
    const finishSpy = vi.spyOn(tauriBridge, 'finishOverlayDrag').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });
    const onResetGeometry = vi.fn();

    const { container } = render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:overlay-drag-test"
        emotionLabel="Ngại ngùng"
        subtitleVi="Kéo thả tự do"
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onResetGeometry={onResetGeometry}
        onHideOverlay={vi.fn()}
      />,
    );

    const root = container.querySelector('.overlay-root') as HTMLElement;
    act(() => {
      dispatchPointer(root, 'pointerdown', { button: 0, pointerId: 1, screenX: 10, screenY: 20 });
    });
    await waitFor(() => {
      expect(beginSpy).toHaveBeenCalledTimes(1);
    });

    act(() => {
      dispatchPointer(root, 'pointermove', { pointerId: 1, screenX: 50, screenY: 90 });
    });
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(140, 270);
    });
    expect(root.className).toContain('overlay-root--dismiss-armed');

    act(() => {
      dispatchPointer(root, 'pointerup', { pointerId: 1, screenX: 55, screenY: 95 });
    });
    expect(finishSpy).toHaveBeenCalledWith(145, 275);
    expect(startWindowDragSpy).not.toHaveBeenCalled();

    fireEvent.contextMenu(root, { clientX: 80, clientY: 90 });
    expect(screen.getByRole('menu', { name: 'Điều khiển Character Overlay' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Ẩn Overlay' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Đặt lại kích cỡ mặc định' }));
    expect(onResetGeometry).toHaveBeenCalledTimes(1);
  });

  it('resizes Sticker via bottom-right handle drag and Ctrl+wheel keeping 420/640 ratio', async () => {
    const setSizeSpy = vi.spyOn(tauriBridge, 'setOverlaySize').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
      width: 444,
      height: 677,
    });

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 420 });

    render(
      <CharacterOverlay
        characterName="Nakano Miku"
        spriteUrl="blob:overlay-resize-test"
        emotionLabel="Vui vẻ"
        subtitleVi="Co giãn tự do"
        alwaysOnTop={true}
        onFocusMainWindow={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onHideOverlay={vi.fn()}
      />,
    );

    const handle = screen.getByLabelText('Kéo để thay đổi kích cỡ Sticker');
    act(() => {
      dispatchPointer(handle, 'pointerdown', { button: 0, pointerId: 2, screenX: 400 });
      dispatchPointer(handle, 'pointermove', { pointerId: 2, screenX: 440 });
      dispatchPointer(handle, 'pointerup', { pointerId: 2, screenX: 440 });
    });

    await waitFor(() => {
      expect(setSizeSpy).toHaveBeenCalledWith(460, Math.round(460 / (420 / 640)));
    });

    const spriteStage = screen.getByLabelText('Nakano Miku');
    fireEvent.wheel(spriteStage, { ctrlKey: true, deltaY: -100 });
    expect(setSizeSpy).toHaveBeenCalledWith(444, Math.round(444 / (420 / 640)));
  });

  it('updates OverlayDismissApp hover state when receiving overlay-dismiss-hover events', async () => {
    let hoverListener: ((hovered: boolean) => void) | null = null;
    vi.spyOn(tauriBridge, 'listenOverlayDismissHover').mockImplementation(async (handler) => {
      hoverListener = handler;
      return () => {};
    });

    render(<OverlayDismissApp />);

    await waitFor(() => {
      expect(hoverListener).not.toBeNull();
    });

    expect(screen.queryByText('Thả để ẩn')).not.toBeInTheDocument();
    act(() => {
      hoverListener?.(true);
    });
    expect(screen.getByText('Thả để ẩn')).toBeInTheDocument();

    act(() => {
      hoverListener?.(false);
    });
    expect(screen.queryByText('Thả để ẩn')).not.toBeInTheDocument();
  });
});
