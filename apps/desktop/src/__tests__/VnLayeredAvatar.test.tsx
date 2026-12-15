import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvatarStage } from '../components/AvatarStage';
import { VnLayeredSprite } from '../components/VnLayeredSprite';
import { AudioQueuePlayer } from '../lib/audioQueue';
import { LipSyncAnalyser, mapRmsToMouthLevel } from '../lib/lipSyncAnalyser';
import { emitStageStateSync, listenStageStateSync } from '../lib/stageSyncBridge';
import type { MouthLevel, VnRenderState } from '../lib/types';

function makeVnState(overrides: Partial<VnRenderState> = {}): VnRenderState {
  return {
    render_mode: 'vn_layered',
    outfit_id: 'school',
    pose_id: 'front',
    variant_id: 'v1',
    emotion: 'happy',
    intensity: 0.8,
    motion: 'hop_soft',
    blink: true,
    idle_decay_seconds: 25,
    canvas: { width: 1000, height: 1500 },
    eye_rect: { x: 250, y: 300, w: 500, h: 150 },
    mouth_rect: { x: 400, y: 600, w: 200, h: 150 },
    body_path: 'outfits/school/poses/front/body.png',
    eye_paths: [
      'outfits/school/poses/front/eyes/open.png',
      'outfits/school/poses/front/eyes/half.png',
      'outfits/school/poses/front/eyes/closed.png',
    ],
    mouth_paths: [
      'outfits/school/poses/front/mouths/closed.png',
      'outfits/school/poses/front/mouths/half.png',
      'outfits/school/poses/front/mouths/open.png',
    ],
    neutral_eye_paths: [
      'outfits/school/poses/front/eyes/neutral_open.png',
      'outfits/school/poses/front/eyes/neutral_half.png',
      'outfits/school/poses/front/eyes/neutral_closed.png',
    ],
    neutral_mouth_paths: [
      'outfits/school/poses/front/mouths/neutral_closed.png',
      'outfits/school/poses/front/mouths/neutral_half.png',
      'outfits/school/poses/front/mouths/neutral_open.png',
    ],
    neutral_blink: true,
    pose_preload_paths: [
      'outfits/school/poses/front/body.png',
      'outfits/school/poses/front/eyes/open.png',
      'outfits/school/poses/front/eyes/half.png',
      'outfits/school/poses/front/eyes/closed.png',
      'outfits/school/poses/front/mouths/closed.png',
      'outfits/school/poses/front/mouths/half.png',
      'outfits/school/poses/front/mouths/open.png',
      'outfits/school/poses/front/eyes/neutral_open.png',
      'outfits/school/poses/front/eyes/neutral_half.png',
      'outfits/school/poses/front/eyes/neutral_closed.png',
      'outfits/school/poses/front/mouths/neutral_closed.png',
      'outfits/school/poses/front/mouths/neutral_half.png',
      'outfits/school/poses/front/mouths/neutral_open.png',
    ],
    ...overrides,
  };
}

describe('VnLayeredSprite, AvatarStage, LipSync & StageSync', () => {
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;
  let blobCounter = 0;

  beforeEach(() => {
    blobCounter = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        blobCounter += 1;
        return `blob:vn-test-${blobCounter}`;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectUrl,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: originalRevokeObjectUrl,
    });
  });

  it('positions eye and mouth layers strictly by canvas percentages and switches mouth by mouthLevel', async () => {
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    const vnState = makeVnState();

    const { rerender, container } = render(
      <VnLayeredSprite
        vnState={vnState}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const stage = screen.getByTestId('vn-layered-stage');
    expect(stage.style.aspectRatio).toBe('1000 / 1500');

    const eyeImg = container.querySelector('[data-vn-layer="eye"]') as HTMLImageElement;
    const mouthImg = container.querySelector('[data-vn-layer="mouth"]') as HTMLImageElement;
    expect(eyeImg).not.toBeNull();
    expect(mouthImg).not.toBeNull();

    expect(eyeImg.style.left).toBe('25%');
    expect(eyeImg.style.top).toBe('20%');
    expect(eyeImg.style.width).toBe('50%');
    expect(eyeImg.style.height).toBe('10%');

    expect(mouthImg.style.left).toBe('40%');
    expect(mouthImg.style.top).toBe('40%');
    expect(mouthImg.style.width).toBe('20%');
    expect(mouthImg.style.height).toBe('10%');
    expect(mouthImg.getAttribute('data-mouth-frame')).toBe('0');

    rerender(
      <VnLayeredSprite
        vnState={vnState}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={true}
        mouthLevel={2}
        loadVnAssetBlob={loader}
      />,
    );

    const updatedMouth = container.querySelector('[data-vn-layer="mouth"]') as HTMLImageElement;
    expect(updatedMouth.getAttribute('data-mouth-frame')).toBe('2');
  });

  it('runs auto-blink when blink=true, suppresses when blink=false, and triggers idle decay at 25s', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    const onIdleDecay = vi.fn();

    const { container, rerender } = render(
      <VnLayeredSprite
        vnState={makeVnState({ emotion: 'surprised', blink: true, idle_decay_seconds: 25 })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngạc nhiên"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
        onIdleDecay={onIdleDecay}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const getEyeFrame = () =>
      container.querySelector('[data-vn-layer="eye"]')?.getAttribute('data-eye-frame');
    expect(getEyeFrame()).toBe('0');

    // 2800ms delay -> half(1) -> +60ms -> closed(2)
    await act(async () => {
      vi.advanceTimersByTime(2800);
    });
    expect(getEyeFrame()).toBe('1');
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(getEyeFrame()).toBe('2');

    // Idle decay fires at 25000ms and switches eyes/mouth to neutral_eye_paths/neutral_mouth_paths
    const eyeBeforeDecay = container
      .querySelector('[data-vn-layer="eye"]')
      ?.getAttribute('src');
    const mouthBeforeDecay = container
      .querySelector('[data-vn-layer="mouth"]')
      ?.getAttribute('src');
    await act(async () => {
      vi.advanceTimersByTime(25_000);
    });
    expect(onIdleDecay).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('vn-layered-stage').getAttribute('data-vn-emotion')).toBe('neutral');
    const eyeAfterDecay = container
      .querySelector('[data-vn-layer="eye"]')
      ?.getAttribute('src');
    const mouthAfterDecay = container
      .querySelector('[data-vn-layer="mouth"]')
      ?.getAttribute('src');
    expect(eyeAfterDecay).not.toBe(eyeBeforeDecay);
    expect(mouthAfterDecay).not.toBe(mouthBeforeDecay);

    // When blink=false, eye stays on frame 0
    rerender(
      <VnLayeredSprite
        vnState={makeVnState({ emotion: 'surprised', blink: false, variant_id: 'no_blink' })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngạc nhiên"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(getEyeFrame()).toBe('0');
    randomSpy.mockRestore();
  });

  it('crossfades entire 3-layer shell on pose change without ghosting eye/mouth', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

    const { container, rerender } = render(
      <VnLayeredSprite
        vnState={makeVnState({ pose_id: 'pose_a' })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll('.vn-layered-shell')).toHaveLength(1);

    rerender(
      <VnLayeredSprite
        vnState={makeVnState({
          pose_id: 'pose_b',
          body_path: 'outfits/school/poses/pose_b/body.png',
        })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll('.vn-layered-shell')).toHaveLength(2);
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(container.querySelectorAll('.vn-layered-shell')).toHaveLength(1);
    expect(container.querySelector('.vn-layered-shell')?.getAttribute('data-vn-pose')).toBe('pose_b');
  });

  it('AvatarStage selects VnLayeredSprite when vnState is valid and falls back to AnimatedCharacterSprite on error or null', async () => {
    const failingLoader = vi.fn(async () => {
      throw new Error('broken vn asset');
    });

    const { rerender } = render(
      <AvatarStage
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        spriteUrl="blob:static-fallback"
        vnState={makeVnState()}
        loadVnAssetBlob={failingLoader}
      />,
    );

    expect(screen.getByTestId('vn-layered-stage')).toBeInTheDocument();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // After body_path load error, AvatarStage automatically falls back to AnimatedCharacterSprite
    expect(screen.queryByTestId('vn-layered-stage')).not.toBeInTheDocument();
    expect(screen.getByAltText('Nakano Miku (Vui vẻ)')).toHaveAttribute(
      'src',
      'blob:static-fallback',
    );

    // Explicit null vnState uses AnimatedCharacterSprite
    rerender(
      <AvatarStage
        characterId="sora_kurosaki"
        characterName="Sora Kurosaki"
        emotionLabel="Bình tĩnh"
        spriteUrl="blob:sora-static"
        vnState={null}
      />,
    );
    expect(screen.getByAltText('Sora Kurosaki (Bình tĩnh)')).toHaveAttribute(
      'src',
      'blob:sora-static',
    );
  });

  it('LipSyncAnalyser & AudioQueuePlayer fall back gracefully without AudioContext and reset mouthLevel=0 on stop', async () => {
    vi.useFakeTimers();
    expect(mapRmsToMouthLevel(0.01)).toBe(0);
    expect(mapRmsToMouthLevel(0.04)).toBe(1);
    expect(mapRmsToMouthLevel(0.12)).toBe(2);

    const levels: MouthLevel[] = [];
    const analyser = new LipSyncAnalyser();
    const fakeAudio = {
      play: vi.fn(async () => undefined),
      pause: vi.fn(),
    } as unknown as HTMLAudioElement;

    analyser.attach(fakeAudio, (lvl) => levels.push(lvl));
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(levels.some((lvl) => lvl > 0)).toBe(true);
    analyser.stop();
    expect(levels[levels.length - 1]).toBe(0);
    analyser.dispose();

    const queueLevels: MouthLevel[] = [];
    const OriginalAudio = globalThis.Audio;
    globalThis.Audio = vi.fn(() => ({
      play: vi.fn(async () => undefined),
      pause: vi.fn(),
      onended: null,
      onerror: null,
    })) as unknown as typeof Audio;

    try {
      const player = new AudioQueuePlayer({
        fetchAudioBlob: vi.fn(async () => new Blob(['wav'], { type: 'audio/wav' })),
        onSpeakingChange: vi.fn(),
        onMouthLevelChange: (lvl) => queueLevels.push(lvl),
      });
      player.enqueue({ turnId: 't1', chunkIndex: 0, audioId: 'a1', isFinal: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        vi.advanceTimersByTime(200);
      });
      player.cancelTurn('t1');
      expect(queueLevels[queueLevels.length - 1]).toBe(0);
      player.dispose();
    } finally {
      globalThis.Audio = OriginalAudio;
    }
  });

  it('does not re-run preload or reset pose when receiving cloned vnState objects with identical identity key', async () => {
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    const { rerender } = render(
      <VnLayeredSprite
        vnState={makeVnState()}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={true}
        mouthLevel={1}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialCallCount = loader.mock.calls.length;
    rerender(
      <VnLayeredSprite
        vnState={makeVnState()}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={true}
        mouthLevel={2}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(loader.mock.calls.length).toBe(initialCallCount);
  });

  it('stageSyncBridge forwards vnState, isSpeaking, and mouthLevel snapshots cleanly', async () => {
    const received: Array<{ vnPose?: string; mouthLevel?: MouthLevel; isSpeaking?: boolean }> = [];
    const unlisten = await listenStageStateSync((snap) => {
      received.push({
        vnPose: snap.vnState?.pose_id,
        mouthLevel: snap.mouthLevel,
        isSpeaking: snap.isSpeaking,
      });
    });

    await emitStageStateSync({
      conversationId: 'conv-1',
      characterId: 'miku_nakano',
      emotion: 'happy',
      assetId: 'core_happy',
      dialogueVi: 'Xin chào!',
      subtitleRevision: 1,
      transitionMs: 260,
      updatedAt: Date.now(),
      vnState: makeVnState({ pose_id: 'pose_sync_test' }),
      isSpeaking: true,
      mouthLevel: 2,
    });

    unlisten();
    expect(received).toContainEqual({
      vnPose: 'pose_sync_test',
      mouthLevel: 2,
      isSpeaking: true,
    });
  });

  it('keeps shell mounted with zero wobble on mount and same-emotion variant/pose switch', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

    const { container, rerender } = render(
      <VnLayeredSprite
        vnState={makeVnState({
          emotion: 'shy',
          motion: 'sway',
          pose_id: 'pose_wide',
          variant_id: 'v1',
          canvas: { width: 851, height: 1200 },
        })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngại ngùng"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialShell = container.querySelector('.vn-layered-shell--current') as HTMLElement;
    expect(initialShell).not.toBeNull();
    expect(initialShell.classList.contains('vn-motion--sway')).toBe(false);

    // Same-pose variant switch: keeps exact DOM node reference, no motion triggered
    rerender(
      <VnLayeredSprite
        vnState={makeVnState({
          emotion: 'shy',
          motion: 'sway',
          pose_id: 'pose_wide',
          variant_id: 'v2',
          canvas: { width: 851, height: 1200 },
        })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngại ngùng"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    const samePoseShell = container.querySelector('.vn-layered-shell--current') as HTMLElement;
    expect(samePoseShell).toBe(initialShell);
    expect(samePoseShell.classList.contains('vn-motion--sway')).toBe(false);

    // Same-emotion pose switch: outgoing has no breathe/motion and keeps old aspectRatio, current has no motion
    rerender(
      <VnLayeredSprite
        vnState={makeVnState({
          emotion: 'shy',
          motion: 'sway',
          pose_id: 'pose_narrow',
          variant_id: 'v3',
          body_path: 'outfits/school/poses/narrow/body.png',
          canvas: { width: 377, height: 1200 },
        })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngại ngùng"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const outgoingShell = container.querySelector('.vn-layered-shell--outgoing') as HTMLElement;
    const currentShell = container.querySelector('.vn-layered-shell--current') as HTMLElement;
    expect(outgoingShell).not.toBeNull();
    expect(outgoingShell.classList.contains('vn-breathe')).toBe(false);
    expect(outgoingShell.className).not.toMatch(/vn-motion--/);
    expect(outgoingShell.style.aspectRatio).toBe('851 / 1200');
    expect(currentShell.style.aspectRatio).toBe('377 / 1200');
    expect(currentShell.classList.contains('vn-motion--sway')).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(container.querySelector('.vn-layered-shell--outgoing')).toBeNull();
  });

  it('triggers one-shot ATL motion ONLY when emotion changes and auto-clears after 450ms', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

    const { container, rerender } = render(
      <VnLayeredSprite
        vnState={makeVnState({ emotion: 'shy', motion: 'sway' })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngại ngùng"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('.vn-layered-shell--current')?.classList.contains('vn-motion--sway'),
    ).toBe(false);

    // Emotion changes shy -> happy with hop_soft
    rerender(
      <VnLayeredSprite
        vnState={makeVnState({ emotion: 'happy', motion: 'hop_soft' })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    expect(
      container
        .querySelector('.vn-layered-shell--current')
        ?.classList.contains('vn-motion--hop_soft'),
    ).toBe(true);

    // Auto-clears after 450ms
    await act(async () => {
      vi.advanceTimersByTime(460);
    });
    expect(
      container
        .querySelector('.vn-layered-shell--current')
        ?.classList.contains('vn-motion--hop_soft'),
    ).toBe(false);

    // Trigger idle decay (25s), then change emotion to surprised -> ATL motion must still fire
    await act(async () => {
      vi.advanceTimersByTime(25_000);
    });
    expect(screen.getByTestId('vn-layered-stage').getAttribute('data-vn-emotion')).toBe('neutral');

    rerender(
      <VnLayeredSprite
        vnState={makeVnState({ emotion: 'surprised', motion: 'surprised_jump' })}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Ngạc nhiên"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );
    expect(
      container
        .querySelector('.vn-layered-shell--current')
        ?.classList.contains('vn-motion--surprised_jump'),
    ).toBe(true);
  });

  it('enforces zero rotate() in VN keyframes and bottom-center max-width:none on outgoing shell', () => {
    const cssPath = path.resolve(__dirname, '../styles/global.css');
    const css = fs.readFileSync(cssPath, 'utf-8');

    const keyframeMatches = css.match(/@keyframes\s+vn(?:Breathe|Motion\w+)\s*\{[\s\S]*?\n\}/g);
    expect(keyframeMatches).not.toBeNull();
    expect(keyframeMatches!.length).toBeGreaterThanOrEqual(7);
    for (const block of keyframeMatches!) {
      expect(block).not.toContain('rotate(');
    }

    const outgoingMatch = /\.vn-layered-shell--outgoing\s*\{[\s\S]*?\}/.exec(css);
    expect(outgoingMatch).not.toBeNull();
    expect(outgoingMatch![0]).toContain('max-width: none');
    expect(outgoingMatch![0]).toContain('bottom: 0');
    expect(outgoingMatch![0]).not.toContain('inset: 0');
  });

  it('keeps previous pose visible until next pose essential assets resolve (True Preload-Before-Swap)', async () => {
    vi.useFakeTimers();
    const pendingResolvers: Array<() => void> = [];
    const loader = vi.fn((_charId: string, relPath: string) => {
      if (relPath.includes('/pose_b/')) {
        return new Promise<Blob>((resolve) => {
          pendingResolvers.push(() => resolve(new Blob(['png'], { type: 'image/png' })));
        });
      }
      return Promise.resolve(new Blob(['png'], { type: 'image/png' }));
    });

    const poseA = makeVnState({
      pose_id: 'pose_a',
      body_path: 'outfits/school/poses/pose_a/body.png',
      eye_paths: ['outfits/school/poses/pose_a/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/pose_a/mouths/closed.png'],
      pose_preload_paths: [
        'outfits/school/poses/pose_a/body.png',
        'outfits/school/poses/pose_a/eyes/open.png',
        'outfits/school/poses/pose_a/mouths/closed.png',
      ],
    });
    const poseB = makeVnState({
      pose_id: 'pose_b',
      body_path: 'outfits/school/poses/pose_b/body.png',
      eye_paths: ['outfits/school/poses/pose_b/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/pose_b/mouths/closed.png'],
      pose_preload_paths: [
        'outfits/school/poses/pose_b/body.png',
        'outfits/school/poses/pose_b/eyes/open.png',
        'outfits/school/poses/pose_b/mouths/closed.png',
      ],
    });

    const { container, rerender } = render(
      <VnLayeredSprite
        vnState={poseA}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to pose_b while its assets are still pending
    rerender(
      <VnLayeredSprite
        vnState={poseB}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    // Wait past 150ms fallback window — pose_a MUST remain rendered with valid body img and NO outgoing shell
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const currentBeforeResolve = container.querySelector('.vn-layered-shell--current');
    expect(currentBeforeResolve?.getAttribute('data-vn-pose')).toBe('pose_a');
    expect(
      currentBeforeResolve?.querySelector('[data-vn-layer="body"]')?.getAttribute('src'),
    ).toBeTruthy();
    expect(container.querySelector('.vn-layered-shell--outgoing')).toBeNull();

    // Now resolve all pose_b assets -> crossfade commits with both shells visible
    await act(async () => {
      for (const resolveFn of pendingResolvers) {
        resolveFn();
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('.vn-layered-shell--outgoing')?.getAttribute('data-vn-pose'),
    ).toBe('pose_a');
    const currentAfterResolve = container.querySelector('.vn-layered-shell--current');
    expect(currentAfterResolve?.getAttribute('data-vn-pose')).toBe('pose_b');
    expect(
      currentAfterResolve?.querySelector('[data-vn-layer="body"]')?.getAttribute('src'),
    ).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(container.querySelectorAll('.vn-layered-shell')).toHaveLength(1);
    expect(container.querySelector('.vn-layered-shell')?.getAttribute('data-vn-pose')).toBe(
      'pose_b',
    );
  });

  it('keeps recent poses in LRU cache (zero refetch on toggle back) and revokes all URLs on unmount', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

    const poseA = makeVnState({
      pose_id: 'pose_a',
      body_path: 'outfits/school/poses/pose_a/body.png',
      eye_paths: ['outfits/school/poses/pose_a/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/pose_a/mouths/closed.png'],
      pose_preload_paths: [
        'outfits/school/poses/pose_a/body.png',
        'outfits/school/poses/pose_a/eyes/open.png',
        'outfits/school/poses/pose_a/mouths/closed.png',
      ],
    });
    const poseB = makeVnState({
      pose_id: 'pose_b',
      body_path: 'outfits/school/poses/pose_b/body.png',
      eye_paths: ['outfits/school/poses/pose_b/eyes/open.png'],
      mouth_paths: ['outfits/school/poses/pose_b/mouths/closed.png'],
      pose_preload_paths: [
        'outfits/school/poses/pose_b/body.png',
        'outfits/school/poses/pose_b/eyes/open.png',
        'outfits/school/poses/pose_b/mouths/closed.png',
      ],
    });

    const { rerender, unmount } = render(
      <VnLayeredSprite
        vnState={poseA}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const poseACallsAfterInit = loader.mock.calls.filter((c) =>
      String(c[1]).includes('/pose_a/'),
    ).length;
    expect(poseACallsAfterInit).toBeGreaterThan(0);

    // Switch pose_a -> pose_b
    rerender(
      <VnLayeredSprite
        vnState={poseB}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(220);
    });

    // Switch back pose_b -> pose_a: must NOT refetch pose_a assets
    rerender(
      <VnLayeredSprite
        vnState={poseA}
        characterId="miku_nakano"
        characterName="Nakano Miku"
        emotionLabel="Vui vẻ"
        isSpeaking={false}
        mouthLevel={0}
        loadVnAssetBlob={loader}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(220);
    });

    const poseACallsAfterToggleBack = loader.mock.calls.filter((c) =>
      String(c[1]).includes('/pose_a/'),
    ).length;
    expect(poseACallsAfterToggleBack).toBe(poseACallsAfterInit);

    const createdUrls = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results.map(
      (r) => r.value as string,
    );
    unmount();
    const revokedUrls = (URL.revokeObjectURL as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as string,
    );
    for (const url of createdUrls) {
      expect(revokedUrls).toContain(url);
    }
  });
});
