import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import * as tauriBridge from '../lib/tauriBridge';

class E2eFakeWebSocket {
  static OPEN = 1;
  static instances: E2eFakeWebSocket[] = [];

  readonly url: string;
  readyState = E2eFakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    E2eFakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== E2eFakeWebSocket.OPEN) {
        return;
      }
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready-e2e',
            timestamp: '2026-12-18T00:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 2 },
          }),
        }),
      );
    });
  }

  send(): void {}

  emitServerEnvelope(envelope: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
  }

  close(): void {
    this.readyState = 3;
  }
}

class E2eMockAudioElement {
  static instances: E2eMockAudioElement[] = [];
  src: string;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn();

  constructor(src: string) {
    this.src = src;
    E2eMockAudioElement.instances.push(this);
  }
}

describe('PR #71 Post-Removal E2E: Streamlined ONNX Voice Settings & Dual-Window Single-Owner Audio', () => {
  const revokeSpy = vi.fn();
  const localSetSpy = vi.fn();
  const sessionSetSpy = vi.fn();
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    E2eFakeWebSocket.instances = [];
    E2eMockAudioElement.instances = [];
    revokeSpy.mockReset();
    localSetSpy.mockReset();
    sessionSetSpy.mockReset();

    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: localSetSpy,
      removeItem: vi.fn(),
      clear: vi.fn(),
      length: 0,
      key: vi.fn(() => null),
    });
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(() => null),
      setItem: sessionSetSpy,
      removeItem: vi.fn(),
      clear: vi.fn(),
      length: 0,
      key: vi.fn(() => null),
    });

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
      sessionToken: 'ram-only-e2e-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', E2eFakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('Audio', E2eMockAudioElement as unknown as typeof Audio);
    URL.createObjectURL = vi.fn(() => 'blob:e2e-audio-url');
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('auto-inspects ONNX voice cleanly, preserves hidden advanced settings on save, and enforces single-owner audio across App + OverlayApp with zero legacy calls', async () => {
    const requestedUrls: string[] = [];
    const audioFetchCalls: string[] = [];
    const postProfileBodies: Array<Record<string, unknown>> = [];
    let inspectCalls = 0;

    const initialOnnxProfile = {
      profile_id: 'tts_onnx_default',
      capability: 'tts',
      provider: 'onnx_sbv2',
      model_id: 'style-bert-vits2-onnx',
      access_mode: 'local',
      credential_ref: 'byok:onnx_sbv2:tts_onnx_default',
      base_url: 'local://onnx-sbv2',
      status: 'configured',
      has_credential: false,
      disclosure_accepted: true,
      extra_config: {
        tts_enabled: true,
        character_id: 'miku_nakano',
        voice_pack_dir: 'D:\\Voices\\miku-onnx',
        prosody_mode: 'custom',
        length_scale: 1.15,
        sdp_ratio: 0.35,
        soul_engine_enabled: true,
        emotion_prosody_enabled: true,
      },
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      requestedUrls.push(url);

      if (url.endsWith('/api/v1/health')) {
        return new Response(
          JSON.stringify({
            status: 'healthy',
            version: '0.5.0',
            environment: 'test',
            uptime_seconds: 1,
            active_sessions: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/config')) {
        return new Response(
          JSON.stringify({
            version: '0.5.0',
            environment: 'test',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/characters')) {
        return new Response(
          JSON.stringify({
            total: 1,
            active_character_id: 'miku_nakano',
            characters: [
              {
                character_id: 'miku_nakano',
                display_name: 'Nakano Miku',
                schema_version: '1.0',
                default_locale: 'ja-JP',
                default_outfit: 'school_uniform',
                description: 'Third sister',
                default_asset_id: 'miku_core_idle_neutral',
                available_emotions: ['neutral', 'happy', 'shy'],
                assets: [
                  {
                    asset_id: 'miku_core_idle_neutral',
                    emotion: 'neutral',
                    path: 'assets/core/idle_neutral.webp',
                    status: 'ready',
                    priority: 100,
                    is_custom: false,
                  },
                ],
                render_mode: 'static',
                vn_rig: null,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/characters/miku_nakano/songs')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            songs: [],
            mood_counts: { soothing: 0, melancholy: 0, chill: 0, upbeat: 0 },
            settings: {
              comfort_offer_enabled: true,
              music_volume: 0.45,
              has_local_music_dir: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/characters/miku_nakano/assets/')) {
        return new Response(new Blob([new Uint8Array([82, 73, 70, 70])]), { status: 200 });
      }
      if (url.endsWith('/api/v1/providers/profiles') && method === 'GET') {
        return new Response(
          JSON.stringify({
            profiles: [initialOnnxProfile],
            access_modes: [
              {
                mode: 'byok_direct',
                label: 'BYOK Direct',
                status: 'available',
                description: 'BYOK',
              },
            ],
            capability_access_modes: {
              llm: [
                {
                  mode: 'byok_direct',
                  label: 'BYOK Direct',
                  status: 'available',
                  description: 'BYOK',
                },
              ],
              tts: [
                {
                  mode: 'local',
                  label: 'Character Pack ONNX (Style-Bert-VITS2)',
                  status: 'available',
                  description: 'Local ONNX TTS',
                },
              ],
              stt: [
                {
                  mode: 'byok_direct',
                  label: 'BYOK STT',
                  status: 'available',
                  description: 'Cloud STT',
                },
              ],
            },
            supported_models: {
              gemini: ['gemini-2.5-flash'],
              onnx_sbv2: ['style-bert-vits2-onnx'],
            },
            vault_available: true,
            vault_error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postProfileBodies.push(parsed);
        return new Response(
          JSON.stringify({
            ...initialOnnxProfile,
            extra_config: parsed.extra_config ?? initialOnnxProfile.extra_config,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles/tts_onnx_default/test') && method === 'POST') {
        return new Response(
          JSON.stringify({
            profile: initialOnnxProfile,
            probe: {
              ok: true,
              status: 'configured',
              error_code: null,
              message: 'Gói giọng ONNX sẵn sàng.',
              checked_at: '2026-12-18T00:00:01Z',
              available_models: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/tts/onnx/catalog')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/providers/tts/onnx/bert/status')) {
        return new Response(
          JSON.stringify({
            ready: true,
            source_kind: 'managed',
            state: 'completed',
            progress_percent: 100,
            downloaded_bytes: 600,
            total_bytes: 600,
            model_size_mb: 623.0,
            active_providers: ['CPUExecutionProvider'],
            message: 'Sẵn sàng',
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/bert/setup-state')) {
        return new Response(JSON.stringify({ dismissed: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/providers/tts/onnx/inspect')) {
        inspectCalls += 1;
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            ready: true,
            source_kind: 'external',
            pack_folder_name: 'miku-onnx',
            sampling_rate: 44100,
            available_styles: ['Neutral', 'Happy', 'Shy'],
            mapped_emotions: { neutral: 'Neutral', happy: 'Happy', shy: 'Shy' },
            has_manifest_sha256: true,
            sha256_verified: true,
            onnx_size_mb: 120,
            onnxruntime_ready: true,
            g2p_ready: true,
            bert_ready: true,
            bert_source_kind: 'managed',
            soul_engine_active: true,
            prosody_source: 'pack_manifest',
            effective_default_prosody: {
              length_scale: 1.0,
              sdp_ratio: 0.45,
              noise_scale: 0.6,
              noise_scale_w: 0.82,
            },
            active_providers: ['DmlExecutionProvider', 'CPUExecutionProvider'],
            missing_files: [],
            message: 'Sẵn sàng',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/memories')) {
        return new Response(
          JSON.stringify({
            memories: [],
            relationship_profile: {
              character_id: 'miku_nakano',
              bond_level: 1,
              bond_xp: 0,
              total_turns: 0,
              preferred_topics: [],
              memory_enabled: true,
              version: 1,
              updated_at: '2026-12-18T00:00:00Z',
            },
            total: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/proactive/settings')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            enabled: false,
            inactivity_enabled: false,
            reminders_enabled: false,
            bedtime_enabled: false,
            quiet_hours_start: '23:00',
            quiet_hours_end: '07:00',
            timezone: 'Asia/Ho_Chi_Minh',
            cooldown_minutes: 60,
            max_messages_per_day: 3,
            inactivity_minutes: 120,
            bedtime_hour: '23:00',
            snoozed_until: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/proactive/reminders')) {
        return new Response(JSON.stringify({ reminders: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/proactive/events')) {
        return new Response(JSON.stringify({ events: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/conversations')) {
        return new Response(JSON.stringify({ conversations: [], messages: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/audio/')) {
        audioFetchCalls.push(url);
        return new Response(new Blob([new Uint8Array([82, 73, 70, 70])]), { status: 200 });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    const { unmount } = render(
      <>
        <App />
        <OverlayApp />
      </>,
    );

    // Wait for both Main Window and OverlayApp WebSockets & initial boot fetches to settle
    await waitFor(() => {
      expect(E2eFakeWebSocket.instances).toHaveLength(2);
      expect(screen.getByRole('button', { name: /Menu/i })).toBeInTheDocument();
    });

    // 1. Open Settings -> Giọng nói & lắng nghe: silent auto-inspect fires automatically -> "sẵn sàng"
    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: /Cài đặt/i }));
    await user.click(screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i }));

    await waitFor(() => {
      expect(inspectCalls).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(/^sẵn sàng$/i)).toBeInTheDocument();
    });

    // Main surface MUST be clean of legacy/technical details while Advanced drawer is closed
    const advancedSummary = screen.getByText(/Gói giọng, thư mục & tốc độ đọc/i);
    const advancedDetails = advancedSummary.closest('details') as HTMLDetailsElement;
    expect(advancedDetails.open).toBe(false);
    expect(screen.queryByText(/GPT-SoVITS/i)).toBeNull();
    expect(screen.queryByText(/Cloud TTS/i)).toBeNull();
    expect(screen.queryByText(/voice\.onnx/i)).toBeNull();
    expect(screen.queryByText(/Runtime:/i)).toBeNull();
    expect(screen.queryByText(/G2P:/i)).toBeNull();
    expect(screen.queryByText(/SHA-256:/i)).toBeNull();

    // 2. Advanced badge visible while collapsed; saving preserves all persisted advanced fields
    expect(screen.getByText(/đang tuỳ chỉnh/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /lưu cài đặt giọng/i }));
    await waitFor(() => {
      expect(postProfileBodies).toHaveLength(1);
    });
    const savedExtra = postProfileBodies[0]?.extra_config as Record<string, unknown>;
    expect(savedExtra.tts_enabled).toBe(true);
    expect(savedExtra.voice_pack_dir).toBe('D:\\Voices\\miku-onnx');
    expect(savedExtra.prosody_mode).toBe('custom');
    expect(savedExtra.length_scale).toBe(1.15);
    expect(savedExtra.sdp_ratio).toBe(0.35);

    // Expand Advanced drawer -> technical path & diagnostics appear -> close -> return to Stage
    await user.click(advancedSummary);
    expect(advancedDetails.open).toBe(true);
    expect(screen.getByText(/characters\/miku_nakano\/voice\/voice\.onnx/)).toBeInTheDocument();
    expect(screen.getByText(/DmlExecutionProvider \/ CPUExecutionProvider/i)).toBeInTheDocument();
    expect(screen.getByText('Bộ phát âm (G2P)')).toBeInTheDocument();
    expect(screen.getByText('Toàn vẹn SHA-256')).toBeInTheDocument();
    expect(screen.getByText('Đã xác minh')).toBeInTheDocument();

    await user.click(advancedSummary);
    expect(advancedDetails.open).toBe(false);
    await user.click(screen.getByRole('button', { name: /Về Trang chủ/i }));

    await waitFor(() => {
      expect(screen.getByTestId('speaking-waveform')).toBeInTheDocument();
    });

    // 3. Broadcast live chat + TTS audio chunk to BOTH Main Window & OverlayApp -> Single-Owner Audio
    const responseEnvelope = {
      schema_version: '1.0',
      event_id: 'evt-resp-e2e',
      timestamp: '2026-12-18T00:00:02Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 'turn-e2e-1',
      type: 'assistant.response',
      payload: {
        turn_id: 'turn-e2e-1',
        character_id: 'miku_nakano',
        text: 'こんにちは、中野三玖です。',
        output_language: 'ja-JP',
        subtitle_translations: { 'vi-VN': 'Xin chào, mình là Nakano Miku.' },
        emotion: { label: 'happy', intensity: 0.7 },
        asset_id: 'miku_core_idle_neutral',
      },
    };
    const subtitleEnvelope = {
      schema_version: '1.0',
      event_id: 'evt-sub-e2e',
      timestamp: '2026-12-18T00:00:02Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 'turn-e2e-1',
      type: 'subtitle.segment',
      payload: {
        turn_id: 'turn-e2e-1',
        locale: 'vi-VN',
        text: 'Xin chào, mình là Nakano Miku.',
        is_final: true,
      },
    };
    const chunkEnvelope = {
      schema_version: '1.0',
      event_id: 'evt-tts-e2e',
      timestamp: '2026-12-18T00:00:03Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 'turn-e2e-1',
      type: 'tts.audio.chunk',
      payload: {
        turn_id: 'turn-e2e-1',
        chunk_index: 0,
        total_chunks: 1,
        is_final: true,
        audio_id: 'audio-e2e-uuid-1',
        mime_type: 'audio/wav',
      },
    };

    await act(async () => {
      E2eFakeWebSocket.instances[0].emitServerEnvelope(responseEnvelope);
      E2eFakeWebSocket.instances[1].emitServerEnvelope(responseEnvelope);
      E2eFakeWebSocket.instances[0].emitServerEnvelope(subtitleEnvelope);
      E2eFakeWebSocket.instances[1].emitServerEnvelope(subtitleEnvelope);
      E2eFakeWebSocket.instances[0].emitServerEnvelope(chunkEnvelope);
      E2eFakeWebSocket.instances[1].emitServerEnvelope(chunkEnvelope);
    });

    await waitFor(() => {
      expect(audioFetchCalls).toHaveLength(1);
      expect(E2eMockAudioElement.instances).toHaveLength(1);
      // Both Main Window and OverlayApp actively received the live turn subtitle
      expect(screen.getAllByText('Xin chào, mình là Nakano Miku.').length).toBeGreaterThanOrEqual(2);
    });
    expect(E2eMockAudioElement.instances[0].play).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('speaking-waveform').className).toContain('waveform--speaking');

    await act(async () => {
      E2eMockAudioElement.instances[0].onended?.();
    });

    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith('blob:e2e-audio-url');
      expect(screen.getByTestId('speaking-waveform').className).not.toContain('waveform--speaking');
    });

    // Zero legacy TTS URLs requested and zero WebStorage writes
    expect(
      requestedUrls.some((u) => /gpt-sovits|gpt_sovits|cloud-tts|cloud_tts/i.test(u)),
    ).toBe(false);
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();

    unmount();
  });
});
