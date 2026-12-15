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
});
