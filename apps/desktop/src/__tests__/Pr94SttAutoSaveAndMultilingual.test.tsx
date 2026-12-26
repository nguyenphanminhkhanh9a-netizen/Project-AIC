import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import {
  STT_LANGUAGE_OPTIONS,
  useProviderSettings,
} from '../hooks/useProviderSettings';
import type { ProviderProfilePublic, SidecarConnectionInfo } from '../lib/types';

const GROQ_STT_PROFILE: ProviderProfilePublic = {
  profile_id: 'stt_groq_default',
  capability: 'stt',
  provider: 'groq',
  model_id: 'whisper-large-v3-turbo',
  access_mode: 'byok_direct',
  credential_ref: 'byok:groq:stt_groq_default',
  base_url: 'https://api.groq.com/openai/v1',
  status: 'configured',
  has_credential: true,
  disclosure_accepted: true,
  extra_config: { stt_active: true, stt_shared_with_groq: true, stt_language: 'ko' },
  created_at: '2026-12-26T00:00:00Z',
  updated_at: '2026-12-26T00:00:00Z',
};

describe('PR #94 STT Auto-Save, 10 Languages & Active Sibling Sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('auto-saves language and online engine directly in main section without disabling save button', async () => {
    const user = userEvent.setup();
    const onSaveSttByok = vi.fn(async () => true);
    const onSaveSttGroq = vi.fn(async () => true);

    render(
      <ProviderSettingsPanel
        profiles={[GROQ_STT_PROFILE]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="voice"
        onSaveAndTest={vi.fn(async () => true)}
        onSaveSttByok={onSaveSttByok}
        onSaveSttGroq={onSaveSttGroq}
        onSaveAndTestSttLocal={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    const langSelect = screen.getByLabelText('Ngôn ngữ bạn nói') as HTMLSelectElement;
    const engineSelect = screen.getByLabelText('Dịch vụ nhận diện qua mạng') as HTMLSelectElement;
    const modeRow = screen.getByRole('radiogroup', { name: 'Cách nhận diện giọng nói' });
    const saveBtn = screen.getByRole('button', { name: 'Lưu cài đặt micro' });

    // Clean heading without AI-slop
    expect(screen.getByText('Micro & Nhận diện giọng nói')).toBeInTheDocument();
    expect(screen.queryByText(/Lắng nghe bạn/i)).toBeNull();

    // Parent -> Child -> Detail DOM order
    const childrenTree = screen.getByTestId('stt-mode-children');
    expect(childrenTree).toContainElement(engineSelect);
    expect(childrenTree).toContainElement(langSelect);
    expect(childrenTree).not.toContainElement(modeRow);
    expect(modeRow.compareDocumentPosition(engineSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(engineSelect.compareDocumentPosition(langSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Clean option labels without parentheses
    expect(Array.from(engineSelect.options).map((o) => o.text)).toEqual([
      'Gemini Audio',
      'Groq Whisper',
    ]);
    expect(Array.from(langSelect.options).find((o) => o.value === 'auto')?.text).toBe('Tự động');

    // Both controls visible immediately (no need to expand Advanced)
    expect(langSelect.options.length).toBe(STT_LANGUAGE_OPTIONS.length);
    expect(langSelect.options.length).toBe(10);
    expect(langSelect.value).toBe('ko');
    expect(engineSelect.value).toBe('groq');

    // Changing language auto-saves immediately in background
    await user.selectOptions(langSelect, 'auto');
    expect(onSaveSttGroq).toHaveBeenCalledWith('auto', { background: true });
    expect(saveBtn).not.toBeDisabled();

    // Switching engine to Gemini auto-saves immediately in background
    await user.selectOptions(engineSelect, 'gemini');
    expect(onSaveSttByok).toHaveBeenCalledWith('auto', { background: true });
    expect(saveBtn).not.toBeDisabled();
  });

  it('saveSttByok sends gemini-3.1-flash-lite-preview and disables stt_active on sibling STT profile', async () => {
    const upsertCalls: Array<Record<string, unknown>> = [];
    const connection: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 8765,
      sessionToken: 'pr94-fe-tok',
      baseUrl: 'http://127.0.0.1:8765',
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/providers/profiles') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              profiles: [GROQ_STT_PROFILE],
              access_modes: [],
              supported_models: {},
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          upsertCalls.push(body);
          return new Response(
            JSON.stringify({
              profile_id: body.profile_id,
              capability: body.capability,
              provider: body.provider,
              model_id: body.model_id,
              access_mode: body.access_mode,
              credential_ref: 'byok:gemini:stt_gemini_default',
              base_url: body.base_url,
              status: 'configured',
              has_credential: true,
              disclosure_accepted: true,
              extra_config: body.extra_config,
              created_at: '2026-12-26T00:00:00Z',
              updated_at: '2026-12-26T00:00:01Z',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const { result } = renderHook(() => useProviderSettings(connection));
    await waitFor(() => {
      expect(result.current.profiles.length).toBe(1);
    });

    await act(async () => {
      await result.current.saveSttByok('auto', { background: true });
    });

    expect(upsertCalls.length).toBe(1);
    expect(upsertCalls[0].model_id).toBe('gemini-3.1-flash-lite-preview');

    await act(async () => {
      await result.current.saveSttGroq('auto', { background: true });
    });

    expect(upsertCalls.length).toBe(2);
    expect(upsertCalls[1].model_id).toBe('whisper-large-v3');

    const groqSibling = result.current.profiles.find((p) => p.profile_id === 'stt_groq_default');
    const geminiSaved = result.current.profiles.find((p) => p.profile_id === 'stt_gemini_default');
    expect((groqSibling?.extra_config as { stt_active?: boolean } | undefined)?.stt_active).toBe(true);
    expect((geminiSaved?.extra_config as { stt_active?: boolean } | undefined)?.stt_active).toBe(false);
  });

  it('serializes concurrent saveSttByok calls FIFO and ignores stale responses', async () => {
    const connection: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 8765,
      sessionToken: 'pr94-fe-fifo',
      baseUrl: 'http://127.0.0.1:8765',
    };

    const pendingPosts: Array<{
      body: Record<string, unknown>;
      resolve: (res: Response) => void;
    }> = [];

    const makeProfileResponse = (body: Record<string, unknown>) =>
      new Response(
        JSON.stringify({
          profile_id: body.profile_id,
          capability: body.capability,
          provider: body.provider,
          model_id: body.model_id,
          access_mode: body.access_mode,
          credential_ref: 'byok:gemini:stt_gemini_default',
          base_url: body.base_url,
          status: 'configured',
          has_credential: true,
          disclosure_accepted: true,
          extra_config: body.extra_config,
          created_at: '2026-12-26T00:00:00Z',
          updated_at: '2026-12-26T00:00:01Z',
        }),
        { status: 200 },
      );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/providers/profiles') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              profiles: [GROQ_STT_PROFILE],
              access_modes: [],
              supported_models: {},
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return new Promise<Response>((resolve) => {
            pendingPosts.push({ body, resolve });
          });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const { result } = renderHook(() => useProviderSettings(connection));
    await waitFor(() => {
      expect(result.current.profiles.length).toBe(1);
    });

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.saveSttByok('vi', { background: true });
      p2 = result.current.saveSttByok('auto', { background: true });
    });

    await waitFor(() => {
      expect(pendingPosts.length).toBe(1);
    });
    expect(
      (pendingPosts[0].body.extra_config as { stt_language?: string } | undefined)?.stt_language,
    ).toBe('vi');

    act(() => {
      pendingPosts[0].resolve(makeProfileResponse(pendingPosts[0].body));
    });

    await waitFor(() => {
      expect(pendingPosts.length).toBe(2);
    });
    expect(
      (pendingPosts[1].body.extra_config as { stt_language?: string } | undefined)?.stt_language,
    ).toBe('auto');
    expect(
      result.current.profiles.find((p) => p.profile_id === 'stt_gemini_default'),
    ).toBeUndefined();

    act(() => {
      pendingPosts[1].resolve(makeProfileResponse(pendingPosts[1].body));
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);

    const finalGemini = result.current.profiles.find(
      (p) => p.profile_id === 'stt_gemini_default',
    );
    expect(
      (finalGemini?.extra_config as { stt_language?: string } | undefined)?.stt_language,
    ).toBe('auto');
  });
});
