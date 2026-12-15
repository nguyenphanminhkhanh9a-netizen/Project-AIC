import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { useSidecarSession } from '../hooks/useSidecarSession';
import { SidecarApiError } from '../lib/apiClient';
import type { CharacterSummary, MouthLevel, VnRenderState } from '../lib/types';

let capturedWsHandlers: Record<string, (...args: unknown[]) => void> = {};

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

    sendVisualState(): boolean {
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
    vi.useRealTimers();
    vi.restoreAllMocks();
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

    expect(screen.getByText('Ảnh tĩnh mặc định')).toBeInTheDocument();
    expect(screen.getByText('Tủ ảnh biểu cảm')).toBeInTheDocument();

    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Characters\\miku-vn-pack' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng gói VN' }));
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

    expect(screen.getByText('VN 3 lớp · Đang bật')).toBeInTheDocument();
    expect(screen.getByText('miku-vn-pack')).toBeInTheDocument();
    expect(screen.getByText('2 trang phục')).toBeInTheDocument();
    expect(screen.getByText('6 tư thế')).toBeInTheDocument();

    // 9 mood buttons are rendered in VN mode
    for (const label of [
      'Bình tĩnh',
      'Vui vẻ',
      'Ngại ngùng',
      'Giận dỗi',
      'An ủi',
      'Buồn bã',
      'Ngạc nhiên',
      'Suy nghĩ',
      'Tức giận',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    // FIFO wardrobe is collapsed by default until expanded
    expect(screen.queryByRole('heading', { name: 'Tủ ảnh biểu cảm' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tủ ảnh tĩnh dự phòng' }));
    expect(screen.getByRole('heading', { name: 'Tủ ảnh biểu cảm' })).toBeInTheDocument();

    // Outfit selection
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Váy xanh ban ngày' }));
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith('bluedress_day', false);

    // Schedule toggle
    const scheduleCheckbox = screen.getByRole('checkbox', {
      name: /Tự đổi trang phục theo khung giờ/i,
    });
    await act(async () => {
      fireEvent.click(scheduleCheckbox);
    });
    expect(onSelectVnOutfit).toHaveBeenCalledWith(null, true);

    // Error toast on invalid VN pack path (first mock call rejects 400)
    const input = screen.getByLabelText('Đường dẫn thư mục gói Visual Novel');
    fireEvent.change(input, { target: { value: 'D:\\Invalid\\Path' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Áp dụng gói VN' }));
    });
    expect(screen.getByText(/Thư mục thiếu vn_rig\.json/i)).toBeInTheDocument();

    // Clear VN pack (second mock call resolves static)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Gỡ gói VN' }));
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
});
