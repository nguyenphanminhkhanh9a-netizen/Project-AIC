import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { useProviderSettings } from '../hooks/useProviderSettings';
import * as tauriBridge from '../lib/tauriBridge';
import type { SidecarConnectionInfo } from '../lib/types';

class TtsFakeWebSocket {
  static OPEN = 1;
  static instances: TtsFakeWebSocket[] = [];

  readonly url: string;
  readyState = TtsFakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    TtsFakeWebSocket.instances.push(this);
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
            payload: { status: 'ready', active_windows: 1 },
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

class MockAudioElement {
  static instances: MockAudioElement[] = [];
  src: string;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn();

  constructor(src: string) {
    this.src = src;
    MockAudioElement.instances.push(this);
  }
}

function TtsSettingsHarness({ connection }: { connection: SidecarConnectionInfo }) {
  const settings = useProviderSettings(connection);
  return (
    <ProviderSettingsPanel
      profiles={settings.profiles}
      accessModes={settings.accessModes}
      ttsAccessModes={settings.ttsAccessModes}
      supportedModels={settings.supportedModels}
      config={null}
      vaultAvailable={settings.vaultAvailable}
      vaultError={settings.vaultError}
      isLoading={settings.isLoading}
      isSubmitting={settings.isSubmitting}
      feedback={settings.feedback}
      onSaveAndTest={settings.saveAndTestProfile}
      onSaveAndTestTtsLocal={settings.saveAndTestTtsLocal}
      onSaveAndTestTtsCloud={settings.saveAndTestTtsCloud}
      onDeleteCredential={settings.deleteCredential}
      onBackToStage={() => {}}
    />
  );
}

describe('Single-Owner Audio Playback & TTS Settings (M1 Task 1.3)', () => {
  const revokeSpy = vi.fn();
  const localSetSpy = vi.fn();
  const sessionSetSpy = vi.fn();

  beforeEach(() => {
    TtsFakeWebSocket.instances = [];
    MockAudioElement.instances = [];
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
      sessionToken: 'ram-only-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', TtsFakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('Audio', MockAudioElement as unknown as typeof Audio);
    URL.createObjectURL = vi.fn(() => 'blob:mock-audio-url');
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays audio ONLY in Main Window, animates waveform, revokes blob URL, and NEVER plays in Overlay', async () => {
    const audioFetchCalls: string[] = [];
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
              environment: 'development',
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['ja-JP', 'vi-VN'],
              ai_access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/characters')) {
          return new Response(JSON.stringify({ total: 0, characters: [] }), { status: 200 });
        }
        if (url.endsWith('/api/v1/providers/profiles')) {
          return new Response(
            JSON.stringify({
              profiles: [],
              access_modes: [],
              supported_models: { gemini: ['gemini-2.5-flash'] },
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/audio/')) {
          audioFetchCalls.push(url);
          return new Response(new Blob([new Uint8Array([82, 73, 70, 70])]), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    render(
      <>
        <App />
        <OverlayApp />
      </>,
    );

    await waitFor(() => {
      expect(TtsFakeWebSocket.instances.length).toBe(2);
    });

    const chunkEnvelope = {
      schema_version: '1.0',
      event_id: 'tts-1',
      timestamp: '2026-12-08T00:00:01Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 'turn-tts-1',
      type: 'tts.audio.chunk',
      payload: {
        turn_id: 'turn-tts-1',
        audio_id: 'audio-uuid-1',
        mime_type: 'audio/wav',
      },
    };

    // Broadcast to BOTH Main Window (index 0) and Overlay (index 1)
    TtsFakeWebSocket.instances[0].emitServerEnvelope(chunkEnvelope);
    TtsFakeWebSocket.instances[1].emitServerEnvelope(chunkEnvelope);

    await waitFor(() => {
      expect(audioFetchCalls).toHaveLength(1);
      expect(MockAudioElement.instances).toHaveLength(1);
    });
    expect(MockAudioElement.instances[0].play).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('speaking-waveform').className).toContain('waveform--speaking');

    // Simulate audio playback end -> stops waveform & revokes object URL
    MockAudioElement.instances[0].onended?.();
    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-audio-url');
      expect(screen.getByTestId('speaking-waveform').className).not.toContain('waveform--speaking');
    });
  });

  it('allows configuring Local GPU (GPT-SoVITS) and Cloud TTS (BYOK) independently without WebStorage', async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'GET') {
          return new Response(
            JSON.stringify({
              profiles: [],
              access_modes: [],
              capability_access_modes: {
                llm: [],
                tts: [
                  {
                    mode: 'local',
                    label: 'Local GPU (GPT-SoVITS)',
                    status: 'available',
                    description: 'Loopback local GPU',
                  },
                  {
                    mode: 'byok_direct',
                    label: 'Cloud TTS (BYOK)',
                    status: 'available',
                    description: 'Cloud BYOK',
                  },
                  {
                    mode: 'managed_gateway',
                    label: 'Managed Gateway (Gói đám mây)',
                    status: 'disabled',
                    description: 'Tương lai · Chưa mở.',
                  },
                ],
              },
              supported_models: { gemini: ['gemini-2.5-flash'] },
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          postBodies.push(parsed);
          return new Response(
            JSON.stringify({
              profile_id: parsed.profile_id,
              capability: parsed.capability,
              provider: parsed.provider,
              model_id: parsed.model_id,
              access_mode: parsed.access_mode,
              credential_ref: 'project-aic:byok:test',
              base_url: parsed.base_url ?? 'http://127.0.0.1:9880',
              status: 'missing',
              has_credential: parsed.access_mode === 'byok_direct',
              disclosure_accepted: true,
              extra_config: parsed.extra_config ?? {},
              created_at: '2026-12-08T00:00:00Z',
              updated_at: '2026-12-08T00:00:00Z',
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/test')) {
          return new Response(
            JSON.stringify({
              profile: {
                profile_id: 'tts_local_default',
                capability: 'tts',
                provider: 'gpt_sovits',
                model_id: 'gpt-sovits-v2',
                access_mode: 'local',
                credential_ref: 'project-aic:byok:gpt_sovits:tts_local_default',
                base_url: 'http://127.0.0.1:9880',
                status: 'configured',
                has_credential: false,
                disclosure_accepted: true,
                extra_config: { tts_enabled: true },
                created_at: '2026-12-08T00:00:00Z',
                updated_at: '2026-12-08T00:00:00Z',
              },
              probe: {
                ok: true,
                status: 'configured',
                error_code: null,
                message: 'Đã kết nối thành công tới Local GPT-SoVITS.',
                checked_at: '2026-12-08T00:00:01Z',
                available_models: [],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const user = userEvent.setup();
    render(
      <TtsSettingsHarness
        connection={{
          host: '127.0.0.1',
          port: 54321,
          sessionToken: 'ram-only-token',
          version: '0.5.0',
        }}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    await waitFor(() => {
      expect(screen.getByText('GPT-SoVITS Cao cấp')).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText('Bật giọng nói tiếng Nhật (TTS)'));
    await user.click(screen.getByRole('button', { name: /Lưu & Kiểm tra kết nối Local TTS/i }));

    await waitFor(() => {
      expect(postBodies[0]?.profile_id).toBe('tts_local_default');
    });

    // Switch TTS mode to Cloud TTS and verify key clears & WebStorage untouched
    await user.click(screen.getByRole('radio', { name: /Dịch vụ đám mây/i }));
    const ttsKeyInput = screen.getByPlaceholderText('Nhập khóa API Cloud TTS...') as HTMLInputElement;
    await user.type(ttsKeyInput, 'sk-proj-TestCloudTtsKey1234567890');
    await user.click(
      screen.getByLabelText(/Đồng ý gửi văn bản tiếng Nhật tới Cloud TTS/i),
    );
    await user.click(screen.getByRole('button', { name: /Lưu & Kiểm tra Cloud TTS/i }));

    await waitFor(() => {
      expect(ttsKeyInput.value).toBe('');
    });
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();
  });
});
