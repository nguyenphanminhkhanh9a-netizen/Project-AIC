import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { useSidecarSession } from '../hooks/useSidecarSession';
import { SidecarApiError } from '../lib/apiClient';
import type {
  CharacterSummary,
  MouthLevel,
  VnRenderState,
  VnRigManifestPublic,
} from '../lib/types';

let capturedWsHandlers: Record<string, (...args: unknown[]) => void> = {};
const sendVisualStateSpy = vi.fn(() => true);

vi.mock('../lib/tauriBridge', () => ({
  getSidecarConnection: vi.fn(async () => ({
    host: '127.0.0.1',
    port: 19999,
    sessionToken: 'test-token',
    version: '0.5.0',
  })),
  getSidecarStatus: vi.fn(async () => ({
    state: 'ready',
    host: '127.0.0.1',
    port: 19999,
    version: '0.5.0',
    errorMessage: null,
    recentStderr: [],
  })),
  restartSidecar: vi.fn(),
}));

vi.mock('../lib/wsClient', () => {
  class FakeSidecarWsClient {
    private readonly handlers: Record<string, (...args: unknown[]) => void>;

    constructor(
      _conn: unknown,
      _conversationId: string,
      handlers: Record<string, (...args: unknown[]) => void>,
    ) {
      this.handlers = handlers;
      capturedWsHandlers = handlers;
    }

    connect(): void {
      this.handlers.onConnectionChange?.(true);
    }

    disconnect(): void {}

    close(): void {}

    sendUserTextSubmit(): boolean {
      return true;
    }

    sendUserTurnCancel(): boolean {
      return true;
    }

    sendVisualState(payload: unknown): boolean {
      sendVisualStateSpy(payload);
      return true;
    }
  }
  return { SidecarWsClient: FakeSidecarWsClient };
});

function makeStaticCharacter(overrides: Partial<CharacterSummary> = {}): CharacterSummary {
  return {
    character_id: 'miku_nakano',
    display_name: 'Nakano Miku',
    schema_version: '1.0',
    default_locale: 'ja-JP',
    default_outfit: 'default',
    description: 'Nhân vật đồng hành',
    default_asset_id: 'miku_core_idle_neutral',
    asset_count: 1,
    outfits: ['default'],
    assets: [
      {
        asset_id: 'miku_core_idle_neutral',
        path: 'assets/core/idle_neutral.webp',
        format: 'webp',
        state: 'idle',
        emotion: 'neutral',
        intensity: 0.5,
        outfit: 'default',
        pose: 'front',
        action: 'idle',
        asset_type: 'sprite',
        is_core: true,
        status: 'ready',
        tags: [],
        priority: 100,
      },
    ],
    fallbacks: {
      default_asset_id: 'miku_core_idle_neutral',
      emotion_fallbacks: {},
      state_fallbacks: {},
    },
    render_mode: 'static',
    vn_pack_configured: false,
    ...overrides,
  };
}

function makeVnCharacter(overrides: Partial<CharacterSummary> = {}): CharacterSummary {
  return makeStaticCharacter({
    render_mode: 'vn_layered',
    vn_pack_configured: true,
    vn_pack_folder_name: 'miku-vn-pack',
    active_vn_outfit: 'school',
    vn_schedule_enabled: false,
    vn_outfits: [
      { outfit_id: 'school', label: 'Đồng phục' },
      { outfit_id: 'bluedress_day', label: 'Váy xanh ban ngày' },
    ],
    vn_rig_summary: {
      schema_version: '1.0',
      default_outfit: 'school',
      idle_decay_seconds: 25,
      outfit_count: 2,
      pose_count: 6,
    },
    ...overrides,
  });
}

describe('VnModPackManagerUi (PR #2 / ADR-016)', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    sendVisualStateSpy.mockClear();
  });

  it('renders static mode badge, configures VN mod pack path with success toast, and keeps FIFO wardrobe', async () => {
    const onConfigureVnPackPath = vi.fn(async () => makeVnCharacter());

    render(
      <CharactersPanel
        character={makeStaticCharacter()}
        characters={[makeStaticCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onConfigureVnPackPath={onConfigureVnPackPath}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Chưa cài gói mở rộng')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mở bảng tuỳ chỉnh xem trước' }));
    expect(screen.getByText(/Chế độ ảnh chuẩn/i)).toBeInTheDocument();
    expect(screen.queryByText(/Tự tìm ảnh mới/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Tự tách nền/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Mở lại ảnh đã ẩn/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Xoay vòng ảnh mới/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chọn thư mục…' }));
    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Characters\\miku-vn-pack' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng' }));
    });

    expect(onConfigureVnPackPath).toHaveBeenCalledWith('D:\\Characters\\miku-vn-pack');
    expect(screen.getByText(/Đã bật gói Visual Novel/i)).toBeInTheDocument();
  });

  it('renders VN mode controls (outfits, schedule, 9 mood buttons), collapses FIFO wardrobe by default, and handles clear/error', async () => {
    const onConfigureVnPackPath = vi
      .fn()
      .mockRejectedValueOnce(
        new SidecarApiError('Thư mục thiếu vn_rig.json', 400, 'invalid_vn_pack'),
      )
      .mockResolvedValueOnce(makeStaticCharacter());
    const onSelectVnOutfit = vi.fn(async () =>
      makeVnCharacter({ active_vn_outfit: 'bluedress_day' }),
    );

    render(
      <CharactersPanel
        character={makeVnCharacter()}
        characters={[makeVnCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectEmotion={vi.fn()}
        onConfigureVnPackPath={onConfigureVnPackPath}
        onSelectVnOutfit={onSelectVnOutfit}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText(/miku-vn-pack · 2 trang phục/)).toBeInTheDocument();

    // 9 mood buttons are rendered in VN mode
    for (const label of [
      /^bình tĩnh$/i,
      /^vui vẻ$/i,
      /^ngại ngùng$/i,
      /^giận dỗi$/i,
      /^an ủi$/i,
      /^buồn$/i,
      /^ngạc nhiên$/i,
      /^suy nghĩ$/i,
      /^tức giận$/i,
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    // Legacy FIFO wardrobe & IS-Net controls are permanently removed
    expect(screen.queryByRole('heading', { name: 'Tủ ảnh biểu cảm' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hiện tủ ảnh tĩnh dự phòng' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Chế độ ảnh tĩnh dự phòng/i)).not.toBeInTheDocument();

    // Outfit selection
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Váy xanh ban ngày' }));
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith('bluedress_day', false);

    // Schedule toggle
    const scheduleSwitch = screen.getByRole('switch', {
      name: /Tự đổi trang phục theo khung giờ/i,
    });
    await act(async () => {
      fireEvent.click(scheduleSwitch);
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith(null, true);

    // Error toast on invalid VN pack path (first mock call rejects 400)
    fireEvent.click(screen.getByRole('button', { name: 'Chọn thư mục…' }));
    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Invalid\\Path' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng' }));
    });
    expect(screen.getByText(/Thư mục thiếu vn_rig\.json/i)).toBeInTheDocument();

    // Clear VN pack (second mock call resolves static)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '× Gỡ gói' }));
    });
    expect(onConfigureVnPackPath).toHaveBeenLastCalledWith(null);
  });

  it('imports .aicpack archive via file input and shows success or 400 error toast', async () => {
    const onImportVnPackArchive = vi
      .fn()
      .mockResolvedValueOnce(makeVnCharacter({ vn_pack_folder_name: 'miku_custom_pack' }))
      .mockRejectedValueOnce(new SidecarApiError('Phát hiện Zip-Slip', 400, 'invalid_aicpack'));

    render(
      <CharactersPanel
        character={makeStaticCharacter()}
        characters={[makeStaticCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onImportVnPackArchive={onImportVnPackArchive}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const fileInput = screen.getByLabelText('Chọn file gói .aicpack hoặc .zip') as HTMLInputElement;
    const validFile = new File(['zipdata'], 'miku_custom_pack.aicpack', {
      type: 'application/zip',
    });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [validFile] } });
    });

    expect(onImportVnPackArchive).toHaveBeenCalledWith(validFile);
    expect(screen.getByText(/Đã nhập gói \.aicpack/i)).toBeInTheDocument();

    const badFile = new File(['bad'], 'evil.aicpack', { type: 'application/zip' });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [badFile] } });
    });
    expect(screen.getByText(/Phát hiện Zip-Slip/i)).toBeInTheDocument();
  });

  it('oscillates mouthLevel on assistant reply when isMuted=true in VN mode and resets to 0 after duration', async () => {
    const vnStateSample: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'happy',
      intensity: 0.7,
      motion: 'none',
      blink: true,
      idle_decay_seconds: 25,
      canvas: { width: 1000, height: 1500 },
      eye_rect: { x: 100, y: 100, w: 100, h: 50 },
      mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
      body_path: 'body.png',
      eye_paths: ['e0.png'],
      mouth_paths: ['m0.png', 'm1.png', 'm2.png'],
      pose_preload_paths: ['body.png', 'e0.png', 'm0.png', 'm1.png', 'm2.png'],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/health')) {
        return new Response(
          JSON.stringify({ status: 'healthy', version: '0.5.0', environment: 'dev', uptime_seconds: 1, active_sessions: 1 }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/config')) {
        return new Response(
          JSON.stringify({ version: '0.5.0', environment: 'dev', default_output_language: 'ja-JP', default_subtitle_languages: ['vi-VN'], ai_access_mode: 'byok_direct' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/characters')) {
        return new Response(JSON.stringify({ characters: [makeStaticCharacter()], total: 1 }), { status: 200 });
      }
      if (url.endsWith('/api/v1/characters/active')) {
        return new Response(
          JSON.stringify({ character_id: 'miku_nakano', display_name: 'Nakano Miku', default_asset_id: 'miku_core_idle_neutral' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ conversations: [], messages: [], total: 0 }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const observedLevels: MouthLevel[] = [];
    let latestSession: ReturnType<typeof useSidecarSession> | null = null;

    const Harness = () => {
      const session = useSidecarSession({ enableAudioPlayback: true });
      latestSession = session;
      observedLevels.push(session.mouthLevel);
      return <div data-testid="mouth-lvl">{session.mouthLevel}</div>;
    };

    render(<Harness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    vi.useFakeTimers();

    // Enable mute and simulate active VN visual state
    await act(async () => {
      latestSession?.toggleMute();
      capturedWsHandlers.onVisualState?.(
        {
          character_id: 'miku_nakano',
          state: 'speaking',
          emotion: 'happy',
          intensity: 0.7,
          scene: 'default',
          asset_id: 'miku_core_idle_neutral',
          effects: [],
          transition_ms: 250,
          vn_state: vnStateSample,
        },
        { turn_id: 'turn-1', event_id: 'ev-1', timestamp: new Date().toISOString(), conversation_id: 'c1', schema_version: '1.0', type: 'visual.state', payload: {} },
      );
    });

    // Deliver assistant reply while muted
    await act(async () => {
      capturedWsHandlers.onAssistantResponse?.(
        {
          turn_id: 'turn-1',
          character_id: 'miku_nakano',
          text: 'こんにちは、今日も一緒に頑張りましょうね！',
          output_language: 'ja-JP',
          subtitle_translations: { 'vi-VN': 'Xin chào, hôm nay cùng cố gắng nhé!' },
          emotion: { label: 'happy', intensity: 0.7 },
          asset_id: 'miku_core_idle_neutral',
        },
        { turn_id: 'turn-1', event_id: 'ev-2', timestamp: new Date().toISOString(), conversation_id: 'c1', schema_version: '1.0', type: 'assistant.text.final', payload: {} },
      );
    });

    expect(Number(screen.getByTestId('mouth-lvl').textContent)).toBeGreaterThan(0);

    await act(async () => {
      vi.advanceTimersByTime(115);
    });
    expect(screen.getByTestId('mouth-lvl').textContent).toBe('2');

    // After duration elapses, mouthLevel resets to 0
    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByTestId('mouth-lvl').textContent).toBe('0');
  });

  it('renders VnLivePreviewCard in vn_layered mode with pill, variant cycle, and stage button', () => {
    const vnStateSample: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'neutral',
      intensity: 0.5,
      motion: 'none',
      blink: true,
      idle_decay_seconds: 25,
      canvas: { width: 1000, height: 1500 },
      eye_rect: { x: 100, y: 100, w: 100, h: 50 },
      mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
      body_path: 'body.png',
      eye_paths: ['e0.png'],
      mouth_paths: ['m0.png', 'm1.png', 'm2.png'],
      pose_preload_paths: ['body.png', 'e0.png', 'm0.png', 'm1.png', 'm2.png'],
    };
    const loadVnAssetBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    const onCycleVnVariant = vi.fn();
    const onBackToStage = vi.fn();

    render(
      <CharactersPanel
        character={makeVnCharacter()}
        characters={[makeVnCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        activeVnState={vnStateSample}
        loadVnAssetBlob={loadVnAssetBlob}
        onCycleVnVariant={onCycleVnVariant}
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={onBackToStage}
      />,
    );

    expect(screen.getByText('Xem trước trực tiếp')).toBeInTheDocument();
    expect(screen.getByText('Đồng bộ Trang chủ')).toBeInTheDocument();
    expect(screen.getByText('Đồng phục · Bình tĩnh')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Chọn trang phục' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mở bảng tuỳ chỉnh xem trước' }));
    const cycleBtn = screen.getByRole('button', { name: 'Đổi dáng / ánh mắt' });
    const lipSyncBtn = screen.getByRole('button', { name: 'Thử nhép môi' });
    const stageBtn = screen.getByRole('button', { name: /Mở Trang chủ/i });

    expect(cycleBtn).toBeInTheDocument();
    expect(lipSyncBtn).toHaveAttribute('aria-pressed', 'false');
    expect(stageBtn).toBeInTheDocument();

    fireEvent.click(cycleBtn);
    expect(onCycleVnVariant).toHaveBeenCalledTimes(1);

    fireEvent.click(stageBtn);
    expect(onBackToStage).toHaveBeenCalledTimes(1);
  });

  it('renders static sprite preview in static mode and hides VN-only preview buttons', () => {
    const soraChar = makeStaticCharacter({
      character_id: 'sora_kurosaki',
      display_name: 'Sora Kurosaki',
      render_mode: 'static',
      vn_pack_configured: false,
    });

    render(
      <CharactersPanel
        character={soraChar}
        characters={[soraChar]}
        activeCharacterId="sora_kurosaki"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        spriteUrl="blob:sora-static"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('Xem trước trực tiếp')).toBeInTheDocument();
    expect(screen.getByText('Sora Kurosaki · Bình tĩnh')).toBeInTheDocument();
    const previewImg = screen.getByAltText('Sora Kurosaki (Bình tĩnh)') as HTMLImageElement;
    expect(previewImg).toHaveAttribute('src', 'blob:sora-static');
    fireEvent.click(screen.getByRole('button', { name: 'Mở bảng tuỳ chỉnh xem trước' }));
    expect(screen.queryByRole('button', { name: 'Đổi dáng / ánh mắt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thử nhép môi' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Mở Trang chủ/i })).toBeInTheDocument();
  });

  it('toggles schedule switch ON/OFF with dynamic subtitle and clears schedule when selecting outfit', async () => {
    const onSelectVnOutfit = vi.fn(async (outfitId: string | null, scheduleEnabled?: boolean) =>
      makeVnCharacter({
        active_vn_outfit: outfitId ?? 'school',
        vn_schedule_enabled: Boolean(scheduleEnabled),
      }),
    );

    const { rerender } = render(
      <CharactersPanel
        character={makeVnCharacter({ vn_schedule_enabled: false })}
        characters={[makeVnCharacter({ vn_schedule_enabled: false })]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectVnOutfit={onSelectVnOutfit}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const toggleOff = screen.getByRole('switch', {
      name: /Tự đổi trang phục theo khung giờ/i,
    }) as HTMLInputElement;
    expect(toggleOff.checked).toBe(false);
    expect(screen.getByText('đang giữ cố định trang phục bạn chọn')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(toggleOff);
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith(null, true);

    rerender(
      <CharactersPanel
        character={makeVnCharacter({ vn_schedule_enabled: true })}
        characters={[makeVnCharacter({ vn_schedule_enabled: true })]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectVnOutfit={onSelectVnOutfit}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const toggleOn = screen.getByRole('switch', {
      name: /Tự đổi trang phục theo khung giờ/i,
    }) as HTMLInputElement;
    expect(toggleOn.checked).toBe(true);
    expect(
      screen.getByText('sáng 6–12h · chiều 12–17h · hoàng hôn · đêm'),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(toggleOn);
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith(null, false);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Váy xanh ban ngày' }));
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith('bluedress_day', false);
  });

  it('oscillates mouth frames on Thử nhép môi toggle, cleans up timer, and cycles variants via cycleVnVariant()', async () => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:mock-layer'),
      revokeObjectURL: vi.fn(),
    });

    const vnStateSample: VnRenderState = {
      render_mode: 'vn_layered',
      outfit_id: 'school',
      pose_id: 'front',
      variant_id: 'v1',
      emotion: 'happy',
      intensity: 0.7,
      motion: 'none',
      blink: true,
      idle_decay_seconds: 25,
      canvas: { width: 1000, height: 1500 },
      eye_rect: { x: 100, y: 100, w: 100, h: 50 },
      mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
      body_path: 'body.png',
      eye_paths: ['e0.png'],
      mouth_paths: ['m0.png', 'm1.png', 'm2.png'],
      pose_preload_paths: ['body.png', 'e0.png', 'm0.png', 'm1.png', 'm2.png'],
    };
    const loadVnAssetBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

    const { unmount } = render(
      <CharactersPanel
        character={makeVnCharacter()}
        characters={[makeVnCharacter()]}
        activeCharacterId="miku_nakano"
        activeEmotion="happy"
        activeAssetId="miku_core_idle_neutral"
        activeVnState={vnStateSample}
        loadVnAssetBlob={loadVnAssetBlob}
        onCycleVnVariant={vi.fn()}
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Mở bảng tuỳ chỉnh xem trước' }));
    vi.useFakeTimers();
    const lipSyncBtn = screen.getByRole('button', { name: 'Thử nhép môi' });
    fireEvent.click(lipSyncBtn);
    expect(lipSyncBtn).toHaveAttribute('aria-pressed', 'true');

    const getMouthFrame = () =>
      document.querySelector('[data-vn-layer="mouth"]')?.getAttribute('data-mouth-frame');

    expect(getMouthFrame()).toBe('1');
    await act(async () => {
      vi.advanceTimersByTime(115);
    });
    expect(getMouthFrame()).toBe('2');
    await act(async () => {
      vi.advanceTimersByTime(115);
    });
    expect(getMouthFrame()).toBe('1');
    await act(async () => {
      vi.advanceTimersByTime(115);
    });
    expect(getMouthFrame()).toBe('0');

    // Toggle off resets mouth frame cleanly
    fireEvent.click(lipSyncBtn);
    expect(lipSyncBtn).toHaveAttribute('aria-pressed', 'false');
    expect(getMouthFrame()).toBe('0');

    // Re-enable and unmount while active — no errors on subsequent timer ticks
    fireEvent.click(lipSyncBtn);
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    // Now test useSidecarSession().cycleVnVariant() across multiple poses & variants
    vi.useRealTimers();
    const multiPoseRig: VnRigManifestPublic = {
      schema_version: '1.0',
      character_id: 'miku_nakano',
      render_mode: 'vn_layered',
      default_outfit: 'school',
      idle_decay_seconds: 25,
      outfits: {
        school: {
          label: 'Đồng phục',
          default_pose: 'pose_a',
          emotion_to_poses: { happy: ['pose_a', 'pose_b'] },
          poses: {
            pose_a: {
              body: 'a/body.png',
              canvas: { width: 1000, height: 1500 },
              layers: {
                eye_rect: { x: 100, y: 100, w: 100, h: 50 },
                mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
              },
              expressions: {
                neutral: [
                  {
                    id: 'n1',
                    min_intensity: 0,
                    max_intensity: 1,
                    eyes: ['a/e0.png'],
                    mouth: ['a/m0.png'],
                    motion: 'none',
                    blink: true,
                  },
                ],
                happy: [
                  {
                    id: 'v1',
                    min_intensity: 0,
                    max_intensity: 0.6,
                    eyes: ['a/e1.png'],
                    mouth: ['a/m0.png'],
                    motion: 'none',
                    blink: true,
                  },
                  {
                    id: 'v2',
                    min_intensity: 0.6,
                    max_intensity: 1,
                    eyes: ['a/e2.png'],
                    mouth: ['a/m0.png'],
                    motion: 'bounce',
                    blink: true,
                  },
                ],
              },
            },
            pose_b: {
              body: 'b/body.png',
              canvas: { width: 1000, height: 1500 },
              layers: {
                eye_rect: { x: 100, y: 100, w: 100, h: 50 },
                mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
              },
              expressions: {
                happy: [
                  {
                    id: 'v3',
                    min_intensity: 0,
                    max_intensity: 1,
                    eyes: ['b/e1.png'],
                    mouth: ['b/m0.png'],
                    motion: 'sway',
                    blink: true,
                  },
                ],
              },
            },
          },
        },
      },
    };

    const vnPackChar = makeVnCharacter();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/health')) {
        return new Response(
          JSON.stringify({
            status: 'healthy',
            version: '0.5.0',
            environment: 'dev',
            uptime_seconds: 1,
            active_sessions: 1,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/config')) {
        return new Response(
          JSON.stringify({
            version: '0.5.0',
            environment: 'dev',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['vi-VN'],
            ai_access_mode: 'byok_direct',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/characters')) {
        return new Response(JSON.stringify({ characters: [vnPackChar], total: 1 }), {
          status: 200,
        });
      }
      if (url.endsWith('/api/v1/characters/active')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            display_name: 'Nakano Miku',
            default_asset_id: 'miku_core_idle_neutral',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/characters/miku_nakano/vn-rig')) {
        return new Response(JSON.stringify(multiPoseRig), { status: 200 });
      }
      return new Response(JSON.stringify({ conversations: [], messages: [], total: 0 }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    let sessionRef: ReturnType<typeof useSidecarSession> | null = null;
    const CycleHarness = () => {
      const session = useSidecarSession({ enableAudioPlayback: true });
      sessionRef = session;
      return (
        <div data-testid="cycle-state">
          {session.activeVnState
            ? `${session.activeVnState.pose_id}:${session.activeVnState.variant_id}`
            : 'none'}
        </div>
      );
    };

    render(<CycleHarness />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Switch emotion to happy -> simulate Sidecar WS echo from sendVisualState
    await act(async () => {
      sessionRef?.selectEmotion('happy');
    });
    const lastSentPayload = sendVisualStateSpy.mock.calls.at(-1)?.[0] as
      | { vn_state?: VnRenderState }
      | undefined;
    expect(lastSentPayload?.vn_state?.pose_id).toBe('pose_a');
    expect(lastSentPayload?.vn_state?.variant_id).toBe('v2');

    await act(async () => {
      capturedWsHandlers.onVisualState?.(
        lastSentPayload,
        {
          turn_id: 't-happy',
          event_id: 'ev-happy',
          timestamp: new Date().toISOString(),
          conversation_id: 'c1',
          schema_version: '1.0',
          type: 'visual.state',
          payload: {},
        },
      );
    });
    expect(screen.getByTestId('cycle-state').textContent).toBe('pose_a:v2');

    // Cycle: pose_a:v2 -> pose_b:v3 -> pose_a:v1 -> pose_a:v2
    await act(async () => {
      sessionRef?.cycleVnVariant();
    });
    expect(screen.getByTestId('cycle-state').textContent).toBe('pose_b:v3');

    await act(async () => {
      sessionRef?.cycleVnVariant();
    });
    expect(screen.getByTestId('cycle-state').textContent).toBe('pose_a:v1');

    await act(async () => {
      sessionRef?.cycleVnVariant();
    });
    expect(screen.getByTestId('cycle-state').textContent).toBe('pose_a:v2');
    expect(sendVisualStateSpy).toHaveBeenCalled();
  });

  it('toggles Kiểu 2 preview Cận mặt / Toàn thân and right-edge rail open/close', () => {
    const vnChar = makeVnCharacter();
    const vnStateSample = {
      outfit_id: 'school',
      emotion: 'neutral',
      pose_id: 'pose_a',
      variant_id: 'v1',
      aspect_ratio: 0.75,
      eye_rect: { x: 100, y: 100, w: 80, h: 40 },
      mouth_rect: { x: 100, y: 200, w: 80, h: 40 },
      body_path: 'body.png',
      eye_paths: ['e0.png'],
      mouth_paths: ['m0.png', 'm1.png', 'm2.png'],
      pose_preload_paths: ['body.png', 'e0.png', 'm0.png', 'm1.png', 'm2.png'],
    };
    render(
      <CharactersPanel
        character={vnChar}
        characters={[vnChar]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="miku_core_idle_neutral"
        onnxVoicePackStatus="configured"
        activeVnState={vnStateSample}
        loadVnAssetBlob={vi.fn(async () => new Blob(['png'], { type: 'image/png' }))}
        onCycleVnVariant={vi.fn()}
        onPreviewAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('Bảng tuỳ chỉnh xem trước')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Góc nhìn xem trước' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mở bảng tuỳ chỉnh xem trước' }));
    expect(screen.getByLabelText('Bảng tuỳ chỉnh xem trước')).toBeInTheDocument();

    const closeUpBtn = screen.getByRole('button', { name: 'Cận mặt' });
    const fullBodyBtn = screen.getByRole('button', { name: 'Toàn thân' });
    expect(closeUpBtn).toHaveAttribute('aria-pressed', 'true');
    expect(fullBodyBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(fullBodyBtn);
    expect(closeUpBtn).toHaveAttribute('aria-pressed', 'false');
    expect(fullBodyBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn bảng tuỳ chỉnh xem trước' }));
    expect(screen.queryByLabelText('Bảng tuỳ chỉnh xem trước')).not.toBeInTheDocument();
  });
});
