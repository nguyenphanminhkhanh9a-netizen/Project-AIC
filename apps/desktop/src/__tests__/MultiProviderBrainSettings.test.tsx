import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { TopGlassHeader } from '../components/TopGlassHeader';
import { useProviderSettings } from '../hooks/useProviderSettings';
import type { SidecarConnectionInfo } from '../lib/types';

function MultiBrainHarness({ connection }: { connection: SidecarConnectionInfo }) {
  const settings = useProviderSettings(connection);
  return (
    <ProviderSettingsPanel
      profiles={settings.profiles}
      accessModes={settings.accessModes}
      sttAccessModes={settings.sttAccessModes}
      supportedModels={settings.supportedModels}
      config={{
        version: '0.5.0',
        environment: 'test',
        default_output_language: 'ja-JP',
        default_subtitle_languages: ['vi-VN'],
        ai_access_mode: 'byok_direct',
      }}
      vaultAvailable={settings.vaultAvailable}
      vaultError={settings.vaultError}
      isLoading={settings.isLoading}
      isSubmitting={settings.isSubmitting}
      feedback={settings.feedback}
      onSaveAndTest={settings.saveAndTestProfile}
      onSaveSttByok={settings.saveSttByok}
      onSaveSttGroq={settings.saveSttGroq}
      onSaveAndTestSttLocal={settings.saveAndTestSttLocal}
      onSaveModelOnly={settings.saveModelOnly}
      onRefreshModels={settings.refreshAvailableModels}
      onDeleteCredential={settings.deleteCredential}
      onBackToStage={() => {}}
    />
  );
}

describe('Multi-Provider Fast Brain Settings & Header Indicator', () => {
  const connection: SidecarConnectionInfo = {
    host: '127.0.0.1',
    port: 54321,
    sessionToken: 'ram-only-token',
    version: '0.5.0',
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('switches to Ollama Local (no API key field) and Groq Whisper STT cleanly', async () => {
    const upsertCalls: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/providers/profiles') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              profiles: [],
              access_modes: [
                {
                  mode: 'byok_direct',
                  label: 'BYOK Direct (Tự dùng API Key)',
                  status: 'available',
                  description: 'BYOK',
                },
                {
                  mode: 'local',
                  label: 'Local AI (Chạy trên máy · Ollama / ONNX / Whisper)',
                  status: 'available',
                  description: 'Local',
                },
              ],
              supported_models: {
                gemini: ['gemini-2.5-flash'],
                groq: ['llama-3.3-70b-versatile', 'qwen/qwen3-32b'],
                openrouter: ['meta-llama/llama-3.3-70b-instruct:free'],
                ollama: ['qwen2.5:7b', 'gemma3:4b'],
              },
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }

        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          upsertCalls.push(parsed);
          return new Response(
            JSON.stringify({
              profile_id: parsed.profile_id,
              capability: parsed.capability,
              provider: parsed.provider,
              model_id: parsed.model_id,
              access_mode: parsed.access_mode,
              credential_ref: 'project-aic:byok:test',
              base_url: parsed.base_url ?? 'http://127.0.0.1:11434/v1',
              status: 'missing',
              has_credential: false,
              disclosure_accepted: true,
              extra_config: parsed.extra_config ?? {},
              created_at: '2026-12-10T00:00:00Z',
              updated_at: '2026-12-10T00:00:00Z',
            }),
            { status: 200 },
          );
        }

        if (url.endsWith('/api/v1/providers/profiles/llm_ollama_default/test')) {
          return new Response(
            JSON.stringify({
              profile: {
                profile_id: 'llm_ollama_default',
                capability: 'llm',
                provider: 'ollama',
                model_id: 'qwen2.5:7b',
                access_mode: 'local',
                credential_ref: 'project-aic:byok:ollama:llm_ollama_default',
                base_url: 'http://127.0.0.1:11434/v1',
                status: 'configured',
                has_credential: false,
                disclosure_accepted: true,
                extra_config: { llm_active: true },
                created_at: '2026-12-10T00:00:00Z',
                updated_at: '2026-12-10T00:00:00Z',
              },
              probe: {
                ok: true,
                status: 'configured',
                error_code: null,
                message: 'Đã kết nối thành công tới Ollama Local (12.3 ms, tìm thấy 2 model).',
                checked_at: '2026-12-10T00:00:00Z',
                available_models: ['qwen2.5:7b', 'gemma3:4b'],
                latency_ms: 12.3,
              },
            }),
            { status: 200 },
          );
        }

        return new Response('{}', { status: 404 });
      }),
    );

    const user = userEvent.setup();
    render(<MultiBrainHarness connection={connection} />);

    // Click Ollama Local source radio & verify no API key field
    const ollamaRadio = await screen.findByRole('radio', { name: /Chạy trên máy này/i });
    await user.click(ollamaRadio);

    expect(screen.getByLabelText(/Địa chỉ máy chủ cục bộ/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Nhập khoá/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /lưu và thử kết nối/i }));

    await waitFor(() => {
      expect(screen.getByText(/Đã kết nối thành công tới Ollama Local/i)).toBeInTheDocument();
    });

    // Switch to Giọng nói & lắng nghe sub-tab, select 'auto' and save mic settings
    await user.click(screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i }));
    const langSelect = screen.getByLabelText('Ngôn ngữ bạn nói') as HTMLSelectElement;
    expect(langSelect.value).toBe('vi');
    await user.selectOptions(langSelect, 'auto');

    await user.click(screen.getByRole('button', { name: /lưu cài đặt micro/i }));
    await waitFor(() => {
      expect(
        upsertCalls.some(
          (c) =>
            c.profile_id === 'stt_groq_default' &&
            c.provider === 'groq' &&
            (c.extra_config as { stt_language?: string } | undefined)?.stt_language === 'auto',
        ),
      ).toBe(true);
    });
  });

  it('displays active Cloud BYOK vs Local Ollama clearly in TopGlassHeader', () => {
    const baseProps = {
      characterName: 'Nakano Miku',
      sidecarState: 'ready' as const,
      host: '127.0.0.1',
      port: 8000,
      health: { status: 'healthy' as const, version: '0.5.0', uptime_seconds: 10 },
      config: {
        version: '0.5.0',
        environment: 'test',
        default_output_language: 'ja-JP',
        default_subtitle_languages: ['vi-VN'],
        ai_access_mode: 'byok_direct' as const,
      },
      wsConnected: true,
      overlayState: { visible: false, alwaysOnTop: true, clickThrough: false },
      onToggleOverlay: () => {},
      onToggleAlwaysOnTop: () => {},
      onToggleClickThrough: () => {},
    };

    const { rerender } = render(
      <TopGlassHeader {...baseProps} activeLlmProvider="groq" activeLlmAccessMode="byok_direct" />,
    );
    expect(screen.getByText('Đã kết nối · Groq')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hiện Sticker/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mở tùy chọn Sticker' })).toBeInTheDocument();
    expect(screen.queryByText(/BYOK Direct/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/127\.0\.0\.1:/)).not.toBeInTheDocument();

    rerender(
      <TopGlassHeader {...baseProps} activeLlmProvider="ollama" activeLlmAccessMode="local" />,
    );
    expect(screen.getByText('Đã kết nối · Ollama')).toBeInTheDocument();
  });
});
