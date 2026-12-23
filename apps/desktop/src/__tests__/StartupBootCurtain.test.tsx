import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvatarStage } from '../components/AvatarStage';
import { StartupBootCurtain } from '../components/StartupBootCurtain';
import { VnLayeredSprite } from '../components/VnLayeredSprite';
import type { VnRenderState } from '../lib/types';

describe('StartupBootCurtain (Kiểu B1 · Tategaki Cinema Shutter)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('progresses 01/03 -> 02/03 -> 03/03, reveals and unmounts without dialog/status roles', () => {
    const onRevealed = vi.fn();
    const { rerender, queryByTestId } = render(
      <StartupBootCurtain
        ready={false}
        step={1}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        version="0.5.0"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
        onRevealed={onRevealed}
      />,
    );

    const curtain = screen.getByTestId('startup-boot-curtain');
    expect(curtain).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/Đã kết nối/)).toBeNull();
    expect(screen.getByText('01 / 03')).toBeInTheDocument();
    expect(screen.getByText('Đang đánh thức hệ thống…')).toBeInTheDocument();
    expect(screen.getByText('中野 三玖')).toBeInTheDocument();

    rerender(
      <StartupBootCurtain
        ready={false}
        step={2}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        version="0.5.0"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
        onRevealed={onRevealed}
      />,
    );
    expect(screen.getByText('02 / 03')).toBeInTheDocument();
    expect(screen.getByText('Đang đồng bộ ký ức & bối cảnh…')).toBeInTheDocument();

    rerender(
      <StartupBootCurtain
        ready={true}
        step={3}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        version="0.5.0"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
        onRevealed={onRevealed}
      />,
    );
    expect(curtain).toHaveClass('is-revealing');
    expect(onRevealed).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(520);
    });

    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(queryByTestId('startup-boot-curtain')).toBeNull();
  });

  it('shows Thử kết nối lại & Bỏ qua on crashed error or 15s timeout', () => {
    const onRetry = vi.fn();
    const onSkip = vi.fn();
    const { rerender } = render(
      <StartupBootCurtain
        ready={false}
        step={1}
        hasError={true}
        timedOut={false}
        characterName="Sora Kurosaki"
        onRetry={onRetry}
        onSkip={onSkip}
      />,
    );

    expect(screen.getByText('黒崎 蒼')).toBeInTheDocument();
    expect(screen.getByText('Không thể khởi động hệ thống nền.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Thử kết nối lại' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <StartupBootCurtain
        ready={false}
        step={2}
        hasError={false}
        timedOut={true}
        characterName="Sora Kurosaki"
        onRetry={onRetry}
        onSkip={onSkip}
      />,
    );
    expect(screen.getByText('Khởi động lâu hơn dự kiến.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ qua' }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('delays onVisualReady for vn_layered until 3-layer pose blobs finish loading', async () => {
    vi.useRealTimers();
    const onVisualReady = vi.fn();
    let resolveBody!: (b: Blob) => void;
    const loadVnAssetBlob = vi.fn(
      (_charId: string, relPath: string) =>
        new Promise<Blob>((resolve) => {
          if (relPath === 'body.png') {
            resolveBody = resolve;
          } else {
            resolve(new Blob(['ok'], { type: 'image/png' }));
          }
        }),
    );
    URL.createObjectURL = vi.fn(() => 'blob:mock-vn-layer');
    URL.revokeObjectURL = vi.fn();

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'uniform',
      pose_id: 'stand',
      variant_id: 'v0',
      emotion: 'neutral',
      intensity: 0.5,
      body_path: 'body.png',
      eye_paths: ['eye_open.png'],
      mouth_paths: ['mouth_closed.png'],
      eye_rect: { x: 10, y: 10, w: 20, h: 10 },
      mouth_rect: { x: 12, y: 24, w: 16, h: 8 },
      canvas: { width: 100, height: 200 },
      blink: false,
      idle_decay_seconds: 25,
    };

    render(
      <VnLayeredSprite
        vnState={vnState}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loadVnAssetBlob}
        onVisualReady={onVisualReady}
      />,
    );

    expect(onVisualReady).not.toHaveBeenCalled();

    await act(async () => {
      resolveBody(new Blob(['body'], { type: 'image/png' }));
    });

    await waitFor(() => {
      expect(onVisualReady).toHaveBeenCalledWith('miku_nakano:uniform:stand:body.png');
    });
  });

  it('M-1: does not fire onVisualReady on body img load until eye/mouth blobs are also ready', async () => {
    vi.useRealTimers();
    const onVisualReady = vi.fn();
    let resolveEye!: (b: Blob) => void;
    const loadVnAssetBlob = vi.fn(
      (_charId: string, relPath: string) =>
        new Promise<Blob>((resolve) => {
          if (relPath === 'eye_open.png') {
            resolveEye = resolve;
          } else {
            resolve(new Blob(['ok'], { type: 'image/png' }));
          }
        }),
    );
    URL.createObjectURL = vi.fn(() => 'blob:mock-vn-layer');
    URL.revokeObjectURL = vi.fn();

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'uniform',
      pose_id: 'stand',
      variant_id: 'v0',
      emotion: 'neutral',
      intensity: 0.5,
      body_path: 'body.png',
      eye_paths: ['eye_open.png'],
      mouth_paths: ['mouth_closed.png'],
      eye_rect: { x: 10, y: 10, w: 20, h: 10 },
      mouth_rect: { x: 12, y: 24, w: 16, h: 8 },
      canvas: { width: 100, height: 200 },
      blink: false,
      idle_decay_seconds: 25,
    };

    render(
      <VnLayeredSprite
        vnState={vnState}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loadVnAssetBlob}
        onVisualReady={onVisualReady}
      />,
    );

    const bodyImg = await waitFor(() => {
      const el = document.querySelector('img[data-vn-layer="body"]');
      expect(el).not.toBeNull();
      return el as HTMLImageElement;
    });

    fireEvent.load(bodyImg);
    expect(onVisualReady).not.toHaveBeenCalled();

    await act(async () => {
      resolveEye(new Blob(['eye'], { type: 'image/png' }));
    });

    await waitFor(() => {
      expect(onVisualReady).toHaveBeenCalledWith('miku_nakano:uniform:stand:body.png');
    });
  });

  it('M-2: fires onVisualReady(spriteUrl) when VnLayeredSprite fails body load and AvatarStage falls back to AnimatedCharacterSprite', async () => {
    vi.useRealTimers();
    const onVisualReady = vi.fn();
    const loadVnAssetBlob = vi.fn(async () => {
      throw new Error('body load failed');
    });

    const vnState: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'uniform',
      pose_id: 'stand',
      variant_id: 'v0',
      emotion: 'neutral',
      intensity: 0.5,
      body_path: 'missing_body.png',
      eye_paths: ['eye_open.png'],
      mouth_paths: ['mouth_closed.png'],
      eye_rect: { x: 10, y: 10, w: 20, h: 10 },
      mouth_rect: { x: 12, y: 24, w: 16, h: 8 },
      canvas: { width: 100, height: 200 },
      blink: false,
      idle_decay_seconds: 25,
    };

    render(
      <AvatarStage
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        spriteUrl="blob:fallback-sprite"
        vnState={vnState}
        loadVnAssetBlob={loadVnAssetBlob}
        onVisualReady={onVisualReady}
      />,
    );

    const fallbackImg = await waitFor(() => {
      const el = document.querySelector('img[src="blob:fallback-sprite"]');
      expect(el).not.toBeNull();
      return el as HTMLImageElement;
    });

    fireEvent.load(fallbackImg);
    expect(onVisualReady).toHaveBeenCalledWith('blob:fallback-sprite');
  });
});
