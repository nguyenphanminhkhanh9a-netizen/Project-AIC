import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import * as tauriBridge from '../lib/tauriBridge';
import type { ProviderProfilePublic } from '../lib/types';

class Pr103FakeWebSocket {
  static OPEN = 1;
  static instances: Pr103FakeWebSocket[] = [];

  readonly url: string;
  readyState = Pr103FakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    Pr103FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-27T10:00:00Z',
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

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('PR #103 Live Model Discovery, Auto-Save & Failover Toast', () => {
  beforeEach(() => {
    Pr103FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', Pr103FakeWebSocket as unknown as typeof WebSocket);
    vi.spyOn(tauriBridge, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 18765,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });
    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 18765,
      sessionToken: 'test-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getAudioOutputRoute').mockResolvedValue({
      route: 'speaker',
      endpoint_name: 'Speakers',
      is_bluetooth: false,
      is_headphone_jack: false,
      form_factor: 'Speakers',
      detected_at_ms: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('auto-saves when switching between configured providers and skips unconfigured ones', async () => {
    const geminiProfile: ProviderProfilePublic = {
      profile_id: 'llm_gemini_default',
      capability: 'llm',
      provider: 'gemini',
      model_id: 'gemini-3.5-flash-lite',
      access_mode: 'byok_direct',
      credential_ref: 'byok:gemini:llm_gemini_default',
      base_url: 'https://generativelanguage.googleapis.com',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: { llm_active: true, response_mode: 'auto' },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };
    const groqProfile: ProviderProfilePublic = {
      profile_id: 'llm_groq_default',
      capability: 'llm',
      provider: 'groq',
      model_id: 'qwen/qwen3.8-27b',
      access_mode: 'byok_direct',
      credential_ref: 'byok:groq:llm_groq_default',
      base_url: 'https://api.groq.com/openai/v1',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: {
        llm_active: false,
        response_mode: 'auto',
        fast_model_id: 'qwen/qwen3.8-27b',
        deep_model_id: 'openai/gpt-oss-120b',
      },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };
    const onSaveModelOnly = vi.fn().mockResolvedValue(true);
    const onRefreshModels = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[geminiProfile, groqProfile]}
        accessModes={[]}
        supportedModels={{
          gemini: ['gemini-3.5-flash-lite'],
          groq: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
          openrouter: ['meta-llama/llama-3.3-70b-instruct:free'],
        }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveModelOnly={onSaveModelOnly}
        onRefreshModels={onRefreshModels}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    const providerSelect = screen.getByLabelText('Dịch vụ');
    await user.selectOptions(providerSelect, 'groq');
    expect(onSaveModelOnly).toHaveBeenCalledTimes(1);
    expect(onSaveModelOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'qwen/qwen3.8-27b',
      }),
    );

    // Switching to unconfigured OpenRouter must NOT call onSaveModelOnly
    await user.selectOptions(providerSelect, 'openrouter');
    expect(onSaveModelOnly).toHaveBeenCalledTimes(1);
  });

  it('filters dead/non-chat models on live discovery and auto-recovers dead saved model', async () => {
    const geminiProfile: ProviderProfilePublic = {
      profile_id: 'llm_gemini_default',
      capability: 'llm',
      provider: 'gemini',
      model_id: 'gemini-2.5-flash',
      access_mode: 'byok_direct',
      credential_ref: 'byok:gemini:llm_gemini_default',
      base_url: 'https://generativelanguage.googleapis.com',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: {
        llm_active: true,
        response_mode: 'auto',
        fast_model_id: 'gemini-2.5-flash',
        deep_model_id: 'gemini-2.5-flash',
      },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };
    const onSaveModelOnly = vi.fn().mockResolvedValue(true);
    const onRefreshModels = vi.fn(
      async (
        _profileId: string,
        _provider?: string,
        options?: { silent?: boolean; onModelsLoaded?: (models: string[]) => void },
      ) => {
        options?.onModelsLoaded?.([
          'gemini-nano-banana-pro',
          'gemini-3.5-flash-lite',
          'gemini-3.5-flash',
        ]);
        return true;
      },
    );

    render(
      <ProviderSettingsPanel
        profiles={[geminiProfile]}
        accessModes={[]}
        supportedModels={{
          gemini: ['gemini-nano-banana-pro', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'],
        }}
        liveModelProviders={{ gemini: true }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveModelOnly={onSaveModelOnly}
        onRefreshModels={onRefreshModels}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onRefreshModels).toHaveBeenCalledWith(
        'llm_gemini_default',
        'gemini',
        expect.objectContaining({ silent: true }),
      );
      expect(onSaveModelOnly).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: 'llm_gemini_default',
          provider: 'gemini',
          modelId: 'gemini-3.5-flash-lite',
        }),
      );
    });

    expect(
      screen.getByText(/Mô hình cũ không còn khả dụng, đã tự chuyển sang gemini-3\.5-flash-lite/i),
    ).toBeInTheDocument();

    const fastOpts = Array.from(screen.getByLabelText('Mô hình').querySelectorAll('option')).map(
      (o) => o.getAttribute('value'),
    );
    const deepOpts = Array.from(
      screen.getByLabelText('Mô hình suy nghĩ kỹ').querySelectorAll('option'),
    ).map((o) => o.getAttribute('value'));
    expect(fastOpts).toEqual(['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
    expect(deepOpts).toEqual(['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
    expect(fastOpts).not.toContain('gemini-nano-banana-pro');
    expect(deepOpts).not.toContain('gemini-2.5-flash');
  });

  it('shows toast for llm.failover WS event and opens Settings Brain tab on click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const path = url.pathname;
        if (path === '/api/v1/health') {
          return createJsonResponse({
            status: 'healthy',
            version: '0.5.0',
            environment: 'development',
            uptime_seconds: 1,
            active_sessions: 1,
          });
        }
        if (path === '/api/v1/config') {
          return createJsonResponse({
            version: '0.5.0',
            environment: 'development',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          });
        }
        if (path === '/api/v1/characters') {
          return createJsonResponse({
            total: 1,
            characters: [
              {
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
                render_mode: 'static',
                has_vn_rig: false,
                vn_outfits: [],
                assets: [],
              },
            ],
          });
        }
        if (path === '/api/v1/characters/miku_nakano') {
          return createJsonResponse({
            character_id: 'miku_nakano',
            display_name: 'Nakano Miku',
            schema_version: '1.0',
            default_locale: 'ja-JP',
            default_outfit: 'school_uniform',
            description: 'Third sister',
            default_asset_id: 'miku_core_idle_neutral',
            asset_count: 0,
            outfits: ['school_uniform'],
            fallbacks: {
              default_asset_id: 'miku_core_idle_neutral',
              emotion_fallbacks: {},
              state_fallbacks: {},
            },
            render_mode: 'static',
            has_vn_rig: false,
            vn_outfits: [],
            assets: [],
          });
        }
        if (path === '/api/v1/memories') {
          return createJsonResponse({
            memories: [],
            relationship_profile: {
              character_id: 'miku_nakano',
              bond_level: 1,
              total_turns: 5,
              companion_days: 14,
              preferred_topics: [],
              memory_enabled: true,
              auto_extract_enabled: true,
              updated_at: '2026-12-27T10:00:00Z',
            },
            changelog: [],
          });
        }
        if (path === '/api/v1/providers/profiles') {
          return createJsonResponse({
            profiles: [],
            access_modes: [],
            supported_models: { groq: ['qwen/qwen3.8-27b'] },
            vault_available: true,
            vault_error: null,
          });
        }
        if (path === '/api/v1/proactive') {
          return createJsonResponse({
            settings: {
              character_id: 'miku_nakano',
              enabled: true,
              quiet_hours_enabled: false,
              quiet_hours_start: '23:00',
              quiet_hours_end: '07:00',
              bedtime_enabled: false,
              bedtime_time: '23:30',
              inactivity_enabled: false,
              inactivity_minutes: 60,
              timezone: 'Asia/Ho_Chi_Minh',
            },
            rules: {
              character_id: 'miku_nakano',
              enabled: true,
              quiet_hours_enabled: false,
              quiet_hours_start: '23:00',
              quiet_hours_end: '07:00',
              bedtime_enabled: false,
              bedtime_time: '23:30',
              inactivity_enabled: false,
              inactivity_minutes: 60,
              timezone: 'Asia/Ho_Chi_Minh',
            },
            reminders: [],
            pending_events: [],
          });
        }
        if (path === '/api/v1/addressing') {
          return createJsonResponse({
            user_name: 'Khánh',
            user_pronoun: 'anh',
            assistant_pronoun: 'em',
            ja_honorific: 'san',
            has_configured: true,
          });
        }
        if (path === '/api/v1/scenes') {
          return createJsonResponse({
            active_preset_scene: 'default',
            active_custom_scene_id: null,
            scenes: [],
          });
        }
        if (path === '/api/v1/songs') {
          return createJsonResponse({
            songs: [],
            settings: { music_volume: 0.7, comfort_offer_enabled: true },
          });
        }
        return createJsonResponse({});
      }),
    );

    render(<App />);
    await waitFor(() => expect(Pr103FakeWebSocket.instances.length).toBeGreaterThan(0));
    const ws = Pr103FakeWebSocket.instances[0];

    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'evt-failover-1',
      timestamp: '2026-12-27T10:05:00Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't-f1',
      type: 'app.action',
      payload: {
        action: 'llm.failover',
        from_provider: 'gemini',
        from_model: 'gemini-3.5-flash',
        to_provider: 'groq',
        to_model: 'qwen/qwen3.8-27b',
        reason_code: 'quota_exceeded',
      },
    });

    const toastTitle = await screen.findByText('Đã tự đổi mô hình');
    expect(
      screen.getByText('Đang dùng Groq · qwen/qwen3.8-27b (hết hạn mức)'),
    ).toBeInTheDocument();

    fireEvent.click(toastTitle);
    await waitFor(() => {
      expect(screen.getByLabelText('Dịch vụ')).toBeInTheDocument();
    });
  });

  it('serializes Save -> Refresh on provider switch and avoids racing POST /test', async () => {
    const geminiProfile: ProviderProfilePublic = {
      profile_id: 'llm_gemini_default',
      capability: 'llm',
      provider: 'gemini',
      model_id: 'gemini-3.5-flash-lite',
      access_mode: 'byok_direct',
      credential_ref: 'byok:gemini:llm_gemini_default',
      base_url: 'https://generativelanguage.googleapis.com',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: { llm_active: true, response_mode: 'auto' },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };
    const groqProfile: ProviderProfilePublic = {
      profile_id: 'llm_groq_default',
      capability: 'llm',
      provider: 'groq',
      model_id: 'qwen/qwen3.8-27b',
      access_mode: 'byok_direct',
      credential_ref: 'byok:groq:llm_groq_default',
      base_url: 'https://api.groq.com/openai/v1',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: {
        llm_active: false,
        response_mode: 'auto',
        fast_model_id: 'qwen/qwen3.8-27b',
        deep_model_id: 'openai/gpt-oss-120b',
      },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };

    let resolveSave!: (ok: boolean) => void;
    const onSaveModelOnly = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onRefreshModels = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[geminiProfile, groqProfile]}
        accessModes={[]}
        supportedModels={{
          gemini: ['gemini-3.5-flash-lite'],
          groq: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
        }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveModelOnly={onSaveModelOnly}
        onRefreshModels={onRefreshModels}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onRefreshModels).toHaveBeenCalledWith('llm_gemini_default', 'gemini', expect.anything());
    });
    onRefreshModels.mockClear();

    await user.selectOptions(screen.getByLabelText('Dịch vụ'), 'groq');
    expect(onSaveModelOnly).toHaveBeenCalledTimes(1);
    expect(onRefreshModels).not.toHaveBeenCalled();

    resolveSave(true);
    await waitFor(() => {
      expect(onRefreshModels).toHaveBeenCalledWith(
        'llm_groq_default',
        'groq',
        expect.objectContaining({ silent: true }),
      );
    });
  });

  it('recovers dead saved model on manual refresh button click', async () => {
    const geminiProfile: ProviderProfilePublic = {
      profile_id: 'llm_gemini_default',
      capability: 'llm',
      provider: 'gemini',
      model_id: 'gemini-2.5-flash',
      access_mode: 'byok_direct',
      credential_ref: 'byok:gemini:llm_gemini_default',
      base_url: 'https://generativelanguage.googleapis.com',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: {
        llm_active: true,
        response_mode: 'auto',
        fast_model_id: 'gemini-2.5-flash',
        deep_model_id: 'gemini-2.5-flash',
      },
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    };
    const onSaveModelOnly = vi.fn().mockResolvedValue(true);
    const onRefreshModels = vi.fn(
      async (
        _profileId: string,
        _provider?: string,
        options?: { silent?: boolean; onModelsLoaded?: (models: string[]) => void },
      ) => {
        if (!options?.silent) {
          options?.onModelsLoaded?.(['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
        }
        return true;
      },
    );
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[geminiProfile]}
        accessModes={[]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveModelOnly={onSaveModelOnly}
        onRefreshModels={onRefreshModels}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    await waitFor(() => expect(onRefreshModels).toHaveBeenCalledTimes(1));
    expect(onSaveModelOnly).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Làm mới danh sách mô hình' }));
    await waitFor(() => {
      expect(onSaveModelOnly).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: 'llm_gemini_default',
          provider: 'gemini',
          modelId: 'gemini-3.5-flash-lite',
        }),
      );
    });
  });

  it('deduplicates identical consecutive llm.failover toasts and shows new toast on target change', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/health') {
          return createJsonResponse({
            status: 'healthy',
            version: '0.5.0',
            environment: 'development',
            uptime_seconds: 1,
            active_sessions: 1,
          });
        }
        if (path === '/api/v1/config') {
          return createJsonResponse({
            version: '0.5.0',
            environment: 'development',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          });
        }
        if (path === '/api/v1/characters') {
          return createJsonResponse({ total: 0, characters: [] });
        }
        if (path === '/api/v1/memories') {
          return createJsonResponse({
            memories: [],
            relationship_profile: {
              character_id: 'miku_nakano',
              bond_level: 1,
              total_turns: 1,
              companion_days: 1,
              preferred_topics: [],
              memory_enabled: true,
              auto_extract_enabled: true,
              updated_at: '2026-12-27T10:00:00Z',
            },
            changelog: [],
          });
        }
        if (path === '/api/v1/providers/profiles') {
          return createJsonResponse({
            profiles: [],
            access_modes: [],
            supported_models: {},
            vault_available: true,
            vault_error: null,
          });
        }
        if (path === '/api/v1/proactive') {
          return createJsonResponse({ settings: null, rules: null, reminders: [], pending_events: [] });
        }
        if (path === '/api/v1/addressing') {
          return createJsonResponse({
            user_name: '',
            user_pronoun: 'anh',
            assistant_pronoun: 'em',
            ja_honorific: 'san',
            has_configured: true,
          });
        }
        if (path === '/api/v1/scenes') {
          return createJsonResponse({ active_preset_scene: 'default', active_custom_scene_id: null, scenes: [] });
        }
        if (path === '/api/v1/songs') {
          return createJsonResponse({ songs: [], settings: { music_volume: 0.7, comfort_offer_enabled: true } });
        }
        return createJsonResponse({});
      }),
    );

    render(<App />);
    await waitFor(() => expect(Pr103FakeWebSocket.instances.length).toBeGreaterThan(0));
    const ws = Pr103FakeWebSocket.instances[0];

    const sendFailover = (eventId: string, toModel: string) => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: eventId,
        timestamp: '2026-12-27T10:05:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: eventId,
        type: 'app.action',
        payload: {
          action: 'llm.failover',
          from_provider: 'gemini',
          from_model: 'gemini-3.5-flash',
          to_provider: 'groq',
          to_model: toModel,
          reason_code: 'quota_exceeded',
        },
      });
    };

    sendFailover('evt-f-1', 'qwen/qwen3.8-27b');
    await waitFor(() => {
      expect(
        screen.getAllByText('Đang dùng Groq · qwen/qwen3.8-27b (hết hạn mức)'),
      ).toHaveLength(1);
    });

    // Identical failover event must be deduplicated
    sendFailover('evt-f-2', 'qwen/qwen3.8-27b');
    await waitFor(() => {
      expect(
        screen.getAllByText('Đang dùng Groq · qwen/qwen3.8-27b (hết hạn mức)'),
      ).toHaveLength(1);
    });

    // Different target model must emit a new toast
    sendFailover('evt-f-3', 'openai/gpt-oss-120b');
    await waitFor(() => {
      expect(
        screen.getByText('Đang dùng Groq · openai/gpt-oss-120b (hết hạn mức)'),
      ).toBeInTheDocument();
    });
  });

  it('refreshes profiles on same-provider 404 failover and clears stale feedback banner', async () => {
    let profileFetchCount = 0;
    let currentModel = 'gemini-2.5-flash';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/health') {
          return createJsonResponse({
            status: 'healthy',
            version: '0.5.0',
            environment: 'development',
            uptime_seconds: 1,
            active_sessions: 1,
          });
        }
        if (path === '/api/v1/config') {
          return createJsonResponse({
            version: '0.5.0',
            environment: 'development',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          });
        }
        if (path === '/api/v1/characters') {
          return createJsonResponse({ total: 0, characters: [] });
        }
        if (path === '/api/v1/memories') {
          return createJsonResponse({
            memories: [],
            relationship_profile: {
              character_id: 'miku_nakano',
              bond_level: 1,
              total_turns: 1,
              companion_days: 1,
              preferred_topics: [],
              memory_enabled: true,
              auto_extract_enabled: true,
              updated_at: '2026-12-27T10:00:00Z',
            },
            changelog: [],
          });
        }
        if (path === '/api/v1/providers/profiles') {
          profileFetchCount += 1;
          return createJsonResponse({
            profiles: [
              {
                profile_id: 'llm_gemini_default',
                capability: 'llm',
                provider: 'gemini',
                model_id: currentModel,
                access_mode: 'byok_direct',
                credential_ref: 'byok:gemini:llm_gemini_default',
                base_url: 'https://generativelanguage.googleapis.com',
                status: 'configured',
                has_credential: true,
                disclosure_accepted: true,
                extra_config: {
                  llm_active: true,
                  response_mode: 'auto',
                  fast_model_id: currentModel,
                  deep_model_id: currentModel,
                },
                created_at: '2026-12-27T00:00:00Z',
                updated_at: '2026-12-27T00:00:00Z',
              },
            ],
            access_modes: [],
            supported_models: { gemini: ['gemini-3.5-flash-lite', 'gemini-2.5-flash'] },
            vault_available: true,
            vault_error: null,
          });
        }
        if (path === '/api/v1/providers/profiles/llm_gemini_default/test') {
          return createJsonResponse({
            profile: {
              profile_id: 'llm_gemini_default',
              capability: 'llm',
              provider: 'gemini',
              model_id: currentModel,
              access_mode: 'byok_direct',
              credential_ref: 'byok:gemini:llm_gemini_default',
              base_url: 'https://generativelanguage.googleapis.com',
              status: 'configured',
              has_credential: true,
              disclosure_accepted: true,
              extra_config: {
                llm_active: true,
                response_mode: 'auto',
                fast_model_id: currentModel,
                deep_model_id: currentModel,
              },
              created_at: '2026-12-27T00:00:00Z',
              updated_at: '2026-12-27T00:00:00Z',
            },
            probe: {
              ok: true,
              status: 'configured',
              error_code: null,
              message: 'OK',
              checked_at: '2026-12-27T10:06:00Z',
              available_models: ['gemini-3.5-flash-lite'],
            },
          });
        }
        if (path === '/api/v1/proactive') {
          return createJsonResponse({ settings: null, rules: null, reminders: [], pending_events: [] });
        }
        if (path === '/api/v1/addressing') {
          return createJsonResponse({
            user_name: '',
            user_pronoun: 'anh',
            assistant_pronoun: 'em',
            ja_honorific: 'san',
            has_configured: true,
          });
        }
        if (path === '/api/v1/scenes') {
          return createJsonResponse({ active_preset_scene: 'default', active_custom_scene_id: null, scenes: [] });
        }
        if (path === '/api/v1/songs') {
          return createJsonResponse({ songs: [], settings: { music_volume: 0.7, comfort_offer_enabled: true } });
        }
        return createJsonResponse({});
      }),
    );

    render(<App />);
    await waitFor(() => expect(Pr103FakeWebSocket.instances.length).toBeGreaterThan(0));
    await waitFor(() => expect(profileFetchCount).toBeGreaterThanOrEqual(1));
    const initialCount = profileFetchCount;
    currentModel = 'gemini-3.5-flash-lite';

    const ws = Pr103FakeWebSocket.instances[0];
    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'evt-404-persist',
      timestamp: '2026-12-27T10:06:00Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't-404',
      type: 'app.action',
      payload: {
        action: 'llm.failover',
        from_provider: 'gemini',
        from_model: 'gemini-2.5-flash',
        to_provider: 'gemini',
        to_model: 'gemini-3.5-flash-lite',
        reason_code: 'model_not_found',
      },
    });

    await waitFor(() => expect(profileFetchCount).toBeGreaterThan(initialCount));
    const toastTitle = await screen.findByText('Đã tự đổi mô hình');
    fireEvent.click(toastTitle);

    await waitFor(() => {
      const modelSelect = screen.getByLabelText('Mô hình') as HTMLSelectElement;
      expect(modelSelect.value).toBe('gemini-3.5-flash-lite');
    });
    expect(screen.queryByText(/Đã chuyển sang mô hình 'gemini-2\.5-flash'/i)).toBeNull();
  });
});
