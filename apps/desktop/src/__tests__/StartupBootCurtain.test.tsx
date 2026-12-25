import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { AvatarStage } from '../components/AvatarStage';
import { StartupBootCurtain } from '../components/StartupBootCurtain';
import { VnLayeredSprite } from '../components/VnLayeredSprite';
import {
  BOOT_VARIANTS,
  BOOT_VARIANT_STORAGE_KEY,
  getBootVariantByIndex,
  getNextBootVariantIndex,
  resolveBootVariantIndex,
} from '../lib/bootCurtainRenderer';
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
      vi.advanceTimersByTime(759);
    });
    expect(onRevealed).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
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

  it('cycles boot variant indices 0 -> 1 -> 2 -> 3 -> 4 -> 0 safely for null, negative, and invalid values', () => {
    expect(resolveBootVariantIndex(null)).toBe(0);
    expect(resolveBootVariantIndex('abc')).toBe(0);
    expect(resolveBootVariantIndex('-5')).toBe(0);
    expect(resolveBootVariantIndex('5')).toBe(0);
    expect(resolveBootVariantIndex('6')).toBe(1);

    expect(getBootVariantByIndex(0)).toBe('a1');
    expect(getBootVariantByIndex(1)).toBe('a2');
    expect(getBootVariantByIndex(2)).toBe('a3');
    expect(getBootVariantByIndex(3)).toBe('a4');
    expect(getBootVariantByIndex(4)).toBe('a5');
    expect(getBootVariantByIndex(5)).toBe('a1');
    expect(getBootVariantByIndex(-1)).toBe('a5');

    expect(getNextBootVariantIndex(0)).toBe(1);
    expect(getNextBootVariantIndex(1)).toBe(2);
    expect(getNextBootVariantIndex(2)).toBe(3);
    expect(getNextBootVariantIndex(3)).toBe(4);
    expect(getNextBootVariantIndex(4)).toBe(0);
  });

  it('renders all 5 variants (a1..a5) with kanji, 01/03 counter, zero dialog/status roles, and null-canvas safety', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    for (const variant of BOOT_VARIANTS) {
      const { unmount } = render(
        <StartupBootCurtain
          ready={false}
          step={1}
          hasError={false}
          timedOut={false}
          characterName="Nakano Miku"
          variant={variant}
          onRetry={vi.fn()}
          onSkip={vi.fn()}
        />,
      );

      const curtain = screen.getByTestId('startup-boot-curtain');
      expect(curtain).toHaveAttribute('data-boot-variant', variant);
      expect(screen.getByText('中野 三玖')).toBeInTheDocument();
      expect(screen.getByText('01 / 03')).toBeInTheDocument();
      if (variant === 'a5') {
        expect(screen.getByText('MẪU 5 / 5 · CHÂN TRỜI SỰ KIỆN')).toBeInTheDocument();
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
      unmount();
    }
  });

  it('never writes boot variant to localStorage on mount or click, and persists next index only on pagehide', () => {
    vi.useRealTimers();
    const store = new Map<string, string>();
    const setItemMock = vi.fn((k: string, v: string) => {
      store.set(k, v);
    });
    const mockStorage = {
      getItem: vi.fn((k: string) => store.get(k) ?? null),
      setItem: setItemMock,
      removeItem: vi.fn((k: string) => {
        store.delete(k);
      }),
      clear: vi.fn(() => store.clear()),
      key: vi.fn(() => null),
      get length() {
        return store.size;
      },
    } as unknown as Storage;

    const origDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });

    try {
      const { unmount } = render(<App />);
      const curtain = screen.getByTestId('startup-boot-curtain');
      expect(curtain).toHaveAttribute('data-boot-variant', 'a1');

      fireEvent.click(curtain);
      expect(setItemMock).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(setItemMock).toHaveBeenCalledTimes(1);
      expect(setItemMock).toHaveBeenCalledWith(BOOT_VARIANT_STORAGE_KEY, '1');

      // Second pagehide in the same session is a no-op
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(setItemMock).toHaveBeenCalledTimes(1);

      unmount();
    } finally {
      if (origDescriptor) {
        Object.defineProperty(window, 'localStorage', origDescriptor);
      }
    }
  });

  it('M-1: keeps single canvas engine instance across step 1 -> 2 -> 3 -> revealing without progress regression', () => {
    vi.useFakeTimers();
    const gradientStub = { addColorStop: vi.fn() };
    const ctxStub = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      rect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      setLineDash: vi.fn(),
      createRadialGradient: vi.fn(() => gradientStub),
      createLinearGradient: vi.fn(() => gradientStub),
      globalCompositeOperation: 'source-over',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      filter: 'none',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctxStub);
    let rafTs = 0;
    let pendingRaf: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingRaf = cb;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      pendingRaf = null;
    });

    const stepFrame = (ms: number) => {
      rafTs += ms;
      const cb = pendingRaf;
      pendingRaf = null;
      cb?.(rafTs);
    };

    const { container, rerender } = render(
      <StartupBootCurtain
        ready={false}
        step={1}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a1"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    expect(getContextSpy).toHaveBeenCalledTimes(1);
    const pctEl = container.querySelector('.bh-boot-pct') as HTMLElement;
    const fillEl = container.querySelector('.bh-boot-progress-fill') as HTMLElement;

    act(() => {
      stepFrame(16);
      stepFrame(50);
    });
    const pctStep1 = Number.parseInt(pctEl.textContent || '0', 10);
    expect(pctStep1).toBeGreaterThanOrEqual(4);

    rerender(
      <StartupBootCurtain
        ready={false}
        step={2}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a1"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
      />,
    );
    act(() => {
      stepFrame(50);
    });
    const pctStep2 = Number.parseInt(pctEl.textContent || '0', 10);
    expect(pctStep2).toBeGreaterThanOrEqual(pctStep1);

    rerender(
      <StartupBootCurtain
        ready={true}
        step={3}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a1"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
      />,
    );
    expect(screen.getByTestId('startup-boot-curtain')).toHaveClass('is-revealing');
    expect(getContextSpy).toHaveBeenCalledTimes(1);

    act(() => {
      stepFrame(50);
    });
    const pctReveal = Number.parseInt(pctEl.textContent || '0', 10);
    expect(pctReveal).toBeGreaterThanOrEqual(pctStep2);
    expect(Number.parseFloat(fillEl.style.width || '0')).toBeGreaterThanOrEqual(pctStep2);
  });

  it('guarantees strictly monotonic progress (0 regressions) from 0s -> 10s in Step 1 through Step 2, 3, and ready=true', () => {
    vi.useFakeTimers();
    const gradientStub = { addColorStop: vi.fn() };
    const ctxStub = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      rect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      setLineDash: vi.fn(),
      createRadialGradient: vi.fn(() => gradientStub),
      createLinearGradient: vi.fn(() => gradientStub),
      globalCompositeOperation: 'source-over',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      filter: 'none',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxStub);

    let rafTs = 0;
    let pendingRaf: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingRaf = cb;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      pendingRaf = null;
    });
    const stepFrame = (ms: number) => {
      rafTs += ms;
      const cb = pendingRaf;
      pendingRaf = null;
      cb?.(rafTs);
    };

    const { container, rerender } = render(
      <StartupBootCurtain
        ready={false}
        step={1}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a1"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const pctEl = container.querySelector('.bh-boot-pct') as HTMLElement;
    const fillEl = container.querySelector('.bh-boot-progress-fill') as HTMLElement;

    let prevPct = Number.parseInt(pctEl.textContent || '0', 10);
    let prevFill = Number.parseFloat(fillEl.style.width || '0');

    // Simulate 10 seconds in Step 1 (200 frames * 50ms)
    let pctAt5s = 0;
    for (let i = 0; i < 200; i += 1) {
      act(() => {
        stepFrame(50);
      });
      const curPct = Number.parseInt(pctEl.textContent || '0', 10);
      const curFill = Number.parseFloat(fillEl.style.width || '0');
      expect(curPct).toBeGreaterThanOrEqual(prevPct);
      expect(curFill).toBeGreaterThanOrEqual(prevFill);
      if (i === 99) {
        pctAt5s = curPct;
      }
      prevPct = curPct;
      prevFill = curFill;
    }
    expect(pctAt5s).toBeGreaterThanOrEqual(38);
    expect(pctAt5s).toBeLessThanOrEqual(44);

    for (const next of [
      { step: 2 as const, ready: false },
      { step: 3 as const, ready: false },
      { step: 3 as const, ready: true },
    ]) {
      rerender(
        <StartupBootCurtain
          ready={next.ready}
          step={next.step}
          hasError={false}
          timedOut={false}
          characterName="Nakano Miku"
          variant="a1"
          onRetry={vi.fn()}
          onSkip={vi.fn()}
        />,
      );
      for (let i = 0; i < 15; i += 1) {
        act(() => {
          stepFrame(50);
        });
        const curPct = Number.parseInt(pctEl.textContent || '0', 10);
        const curFill = Number.parseFloat(fillEl.style.width || '0');
        expect(curPct).toBeGreaterThanOrEqual(prevPct);
        expect(curFill).toBeGreaterThanOrEqual(prevFill);
        prevPct = curPct;
        prevFill = curFill;
      }
    }
    expect(prevPct).toBeGreaterThanOrEqual(95);
  });

  it('AvatarStage with preferVnLayered=true and vnState=null stays empty and never fires fallback onVisualReady', () => {
    vi.useRealTimers();
    const onVisualReady = vi.fn();
    const { container } = render(
      <AvatarStage
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        spriteUrl="blob:fallback-sprite"
        vnState={null}
        preferVnLayered={true}
        onVisualReady={onVisualReady}
      />,
    );

    expect(container.firstChild).toBeNull();
    expect(onVisualReady).not.toHaveBeenCalled();
  });

  it('VnLayeredSprite loads Critical-3 before secondary pose_preload_paths and hides behind .vn-layered-shell--loading until decoded', async () => {
    vi.useRealTimers();
    const requestedOrder: string[] = [];
    const resolvers = new Map<string, (b: Blob) => void>();

    const loadVnAssetBlob = vi.fn(
      (_charId: string, relPath: string) =>
        new Promise<Blob>((resolve) => {
          requestedOrder.push(relPath);
          resolvers.set(relPath, resolve);
        }),
    );
    URL.createObjectURL = vi.fn(() => `blob:mock-${Math.random()}`);
    URL.revokeObjectURL = vi.fn();

    const decodeMock = vi.fn(async () => {});
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: decodeMock,
    });

    try {
      const vnState: VnRenderState = {
        render_mode: 'vn_layered',
        outfit_id: 'uniform',
        pose_id: 'stand',
        variant_id: 'v0',
        emotion: 'neutral',
        intensity: 0.5,
        body_path: 'body.png',
        eye_paths: ['eye_open.png', 'eye_half.png'],
        mouth_paths: ['mouth_closed.png', 'mouth_open.png'],
        pose_preload_paths: ['preload_extra.png'],
        eye_rect: { x: 10, y: 10, w: 20, h: 10 },
        mouth_rect: { x: 12, y: 24, w: 16, h: 8 },
        canvas: { width: 100, height: 200 },
        blink: false,
        idle_decay_seconds: 25,
      };

      const { container } = render(
        <VnLayeredSprite
          vnState={vnState}
          characterId="miku_nakano"
          characterName="Nakano Miku"
          emotionLabel="Bình tĩnh"
          isSpeaking={false}
          mouthLevel={0}
          loadVnAssetBlob={loadVnAssetBlob}
        />,
      );

      // Stage 1: ONLY Critical-3 requested first!
      expect(requestedOrder).toEqual(['body.png', 'eye_open.png', 'mouth_closed.png']);
      expect(container.querySelector('.vn-layered-shell--loading')).not.toBeNull();

      await act(async () => {
        resolvers.get('body.png')?.(new Blob(['b'], { type: 'image/png' }));
        resolvers.get('eye_open.png')?.(new Blob(['e'], { type: 'image/png' }));
      });
      // Still missing mouth_closed.png -> remains --loading!
      expect(container.querySelector('.vn-layered-shell--loading')).not.toBeNull();

      await act(async () => {
        resolvers.get('mouth_closed.png')?.(new Blob(['m'], { type: 'image/png' }));
      });

      await waitFor(() => {
        expect(container.querySelector('.vn-layered-shell--loading')).toBeNull();
        expect(container.querySelector('.vn-layered-shell--visible')).not.toBeNull();
        expect(requestedOrder).toContain('preload_extra.png');
      });
      expect(decodeMock).toHaveBeenCalled();
    } finally {
      delete (HTMLImageElement.prototype as unknown as { decode?: unknown }).decode;
    }
  });

  it('PR #90 Test A: renders a5 Gargantua without ctx.filter and runs destination-out portal dive reveal', () => {
    vi.useFakeTimers();
    const gradientStub = { addColorStop: vi.fn() };
    const compositeHistory: string[] = [];
    let currentComposite = 'source-over';
    const ctxStub = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      rect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      setLineDash: vi.fn(),
      createRadialGradient: vi.fn(() => gradientStub),
      createLinearGradient: vi.fn(() => gradientStub),
      get globalCompositeOperation() {
        return currentComposite;
      },
      set globalCompositeOperation(val: string) {
        currentComposite = val;
        compositeHistory.push(val);
      },
      globalAlpha: 1,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      filter: 'none',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxStub);
    let rafTs = 0;
    let pendingRaf: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingRaf = cb;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      pendingRaf = null;
    });
    const stepFrame = (ms: number) => {
      rafTs += ms;
      const cb = pendingRaf;
      pendingRaf = null;
      cb?.(rafTs);
    };

    const onRevealed = vi.fn();
    const { container, rerender, queryByTestId } = render(
      <StartupBootCurtain
        ready={false}
        step={1}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a5"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
        onRevealed={onRevealed}
      />,
    );

    const pctEl = container.querySelector('.bh-boot-pct') as HTMLElement;
    act(() => {
      stepFrame(16);
      stepFrame(40);
      stepFrame(40);
    });
    expect(Number.parseInt(pctEl.textContent || '0', 10)).toBeGreaterThanOrEqual(4);
    expect(ctxStub.filter).toBe('none');
    expect(compositeHistory).not.toContain('destination-out');

    compositeHistory.length = 0;
    rerender(
      <StartupBootCurtain
        ready={true}
        step={3}
        hasError={false}
        timedOut={false}
        characterName="Nakano Miku"
        variant="a5"
        onRetry={vi.fn()}
        onSkip={vi.fn()}
        onRevealed={onRevealed}
      />,
    );
    expect(screen.getByTestId('startup-boot-curtain')).toHaveClass('is-revealing');

    // Run 10 frames * 40ms = 400ms (inside the 120ms -> 740ms portal cutout window)
    act(() => {
      for (let i = 0; i < 10; i += 1) {
        stepFrame(40);
      }
    });
    expect(compositeHistory).toContain('destination-out');
    expect(currentComposite).toBe('source-over');
    expect(ctxStub.filter).toBe('none');

    act(() => {
      vi.advanceTimersByTime(759);
    });
    expect(onRevealed).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(queryByTestId('startup-boot-curtain')).toBeNull();
  });

  it('PR #90 Test B: immediately reveals and unmounts a5 when prefers-reduced-motion is reduce', () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion: reduce'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      })),
    });

    try {
      const onRevealed = vi.fn();
      const { rerender, queryByTestId } = render(
        <StartupBootCurtain
          ready={false}
          step={1}
          hasError={false}
          timedOut={false}
          characterName="Nakano Miku"
          variant="a5"
          onRetry={vi.fn()}
          onSkip={vi.fn()}
          onRevealed={onRevealed}
        />,
      );

      expect(screen.getByTestId('startup-boot-curtain')).toBeInTheDocument();

      rerender(
        <StartupBootCurtain
          ready={true}
          step={3}
          hasError={false}
          timedOut={false}
          characterName="Nakano Miku"
          variant="a5"
          onRetry={vi.fn()}
          onSkip={vi.fn()}
          onRevealed={onRevealed}
        />,
      );

      expect(onRevealed).toHaveBeenCalledTimes(1);
      expect(queryByTestId('startup-boot-curtain')).toBeNull();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });
});
