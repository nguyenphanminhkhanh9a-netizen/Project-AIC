import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { useProviderSettings } from '../hooks/useProviderSettings';
import type { SidecarConnectionInfo } from '../lib/types';

function SettingsHarness({ connection }: { connection: SidecarConnectionInfo }) {
  const settings = useProviderSettings(connection);
  return (
    <ProviderSettingsPanel
      profiles={settings.profiles}
      accessModes={settings.accessModes}
      supportedModels={settings.supportedModels}
      config={{
        version: '0.5.0',
        environment: 'development',
        default_output_language: 'ja-JP',
        default_subtitle_languages: ['ja-JP', 'vi-VN'],
        ai_access_mode: 'byok_direct',
      }}
      vaultAvailable={settings.vaultAvailable}
      vaultError={settings.vaultError}
      isLoading={settings.isLoading}
      isSubmitting={settings.isSubmitting}
      feedback={settings.feedback}
      onSaveAndTest={settings.saveAndTestProfile}
      onSaveModelOnly={settings.saveModelOnly}
      onRefreshModels={settings.refreshAvailableModels}
      onDeleteCredential={settings.deleteCredential}
      onBackToStage={() => {}}
    />
  );
}

describe('ProviderSettingsPanel (M1 Task 1.1 BYOK & 3-Mode Access Mode)', () => {
  const localSetSpy = vi.fn();
  const sessionSetSpy = vi.fn();

  const connection: SidecarConnectionInfo = {
    host: '127.0.0.1',
    port: 54321,
    sessionToken: 'ram-only-token',
    version: '0.5.0',
  };

  beforeEach(() => {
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders 2 source modes (Cloud BYOK & Local) without dead Managed Gateway and switches cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            profiles: [],
            access_modes: [
              {
                mode: 'byok_direct',
                label: 'BYOK Direct (Tự dùng API Key)',
                status: 'available',
                description: 'Kết nối trực tiếp bằng API key.',
              },
              {
                mode: 'local',
                label: 'Local GPU (Chạy trên máy)',
                status: 'opt_in_planned',
                description: 'Local AI (Ollama / ONNX / Whisper).',
              },
            ],
            supported_models: { gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'] },
            vault_available: true,
            vault_error: null,
          }),
          { status: 200 },
        ),
      ),
    );

    render(<SettingsHarness connection={connection} />);

    await waitFor(() => {
      expect(screen.getByText('Qua mạng (khuyên dùng)')).toBeInTheDocument();
    });

    expect(screen.queryByText(/Managed Gateway/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Milestone M5|ADR-009/i)).not.toBeInTheDocument();

    const localBtn = screen.getByRole('radio', { name: /Chạy trên máy này/i });
    expect(localBtn).toBeEnabled();
    await userEvent.click(localBtn);
    expect(screen.getByLabelText(/Địa chỉ máy chủ cục bộ/i)).toBeInTheDocument();
  });

  it('requires disclosure checkbox, clears API key input after save+test, never uses WebStorage, and supports delete', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            profiles: [],
            access_modes: [],
            supported_models: { gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'] },
            vault_available: true,
            vault_error: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            profile_id: 'llm_gemini_default',
            capability: 'llm',
            provider: 'gemini',
            model_id: 'gemini-2.5-flash',
            access_mode: 'byok_direct',
            credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
            base_url: 'https://generativelanguage.googleapis.com',
            status: 'missing',
            has_credential: true,
            disclosure_accepted: true,
            created_at: '2026-12-08T00:00:00Z',
            updated_at: '2026-12-08T00:00:00Z',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles/llm_gemini_default/test')) {
        return new Response(
          JSON.stringify({
            profile: {
              profile_id: 'llm_gemini_default',
              capability: 'llm',
              provider: 'gemini',
              model_id: 'gemini-2.5-flash',
              access_mode: 'byok_direct',
              credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
              base_url: 'https://generativelanguage.googleapis.com',
              status: 'configured',
              has_credential: true,
              disclosure_accepted: true,
              created_at: '2026-12-08T00:00:00Z',
              updated_at: '2026-12-08T00:00:00Z',
            },
            probe: {
              ok: true,
              status: 'configured',
              error_code: null,
              message: 'Đã kết nối thành công tới Google Gemini API.',
              checked_at: '2026-12-08T00:00:01Z',
              available_models: ['gemini-2.5-flash'],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles/llm_gemini_default/credential')) {
        return new Response(
          JSON.stringify({
            profile_id: 'llm_gemini_default',
            capability: 'llm',
            provider: 'gemini',
            model_id: 'gemini-2.5-flash',
            access_mode: 'byok_direct',
            credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
            base_url: 'https://generativelanguage.googleapis.com',
            status: 'missing',
            has_credential: false,
            disclosure_accepted: true,
            created_at: '2026-12-08T00:00:00Z',
            updated_at: '2026-12-08T00:00:02Z',
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    render(<SettingsHarness connection={connection} />);

    const keyInput = screen.getByPlaceholderText(/Nhập khoá/i) as HTMLInputElement;
    expect(keyInput.type).toBe('password');

    const saveBtn = screen.getByRole('button', { name: 'Lưu và thử kết nối' });
    expect(saveBtn).toBeDisabled();

    await user.type(keyInput, 'AIzaSyMockFrontendTestKey1234567890');
    // Still disabled until disclosure switch is accepted
    expect(saveBtn).toBeDisabled();

    const disclosureCheckbox = screen.getByRole('switch');
    await user.click(disclosureCheckbox);
    expect(saveBtn).toBeEnabled();

    await user.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByTestId('provider-status-badge')).toHaveTextContent(/đã kết nối/i);
    });

    // API key input must be cleared immediately from React state
    expect(keyInput.value).toBe('');
    expect(screen.getByText('Đã kết nối thành công tới Google Gemini API.')).toBeInTheDocument();

    // Never persisted to localStorage or sessionStorage
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();

    // Delete credential
    const deleteBtn = screen.getByRole('button', { name: 'Xoá khoá' });
    await user.click(deleteBtn);

    await waitFor(() => {
      expect(screen.getByTestId('provider-status-badge')).toHaveTextContent(/chưa lưu/i);
    });
  });

  it('populates dynamic available_models and switches model without re-entering API key', async () => {
    const postPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'GET') {
          return new Response(
            JSON.stringify({
              profiles: [
                {
                  profile_id: 'llm_gemini_default',
                  capability: 'llm',
                  provider: 'gemini',
                  model_id: 'gemini-2.5-flash',
                  access_mode: 'byok_direct',
                  credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
                  base_url: 'https://generativelanguage.googleapis.com',
                  status: 'configured',
                  has_credential: true,
                  disclosure_accepted: true,
                  created_at: '2026-12-08T00:00:00Z',
                  updated_at: '2026-12-08T00:00:00Z',
                },
              ],
              access_modes: [],
              supported_models: { gemini: ['gemini-2.5-flash'] },
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles/llm_gemini_default/test')) {
          return new Response(
            JSON.stringify({
              profile: {
                profile_id: 'llm_gemini_default',
                capability: 'llm',
                provider: 'gemini',
                model_id: 'gemini-2.5-flash',
                access_mode: 'byok_direct',
                credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
                base_url: 'https://generativelanguage.googleapis.com',
                status: 'configured',
                has_credential: true,
                disclosure_accepted: true,
                created_at: '2026-12-08T00:00:00Z',
                updated_at: '2026-12-08T00:00:00Z',
              },
              probe: {
                ok: true,
                status: 'configured',
                error_code: null,
                message: 'OK',
                checked_at: '2026-12-08T00:00:01Z',
                available_models: ['gemini-2.5-flash', 'gemini-2.0-flash'],
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          postPayloads.push(parsed);
          return new Response(
            JSON.stringify({
              profile_id: 'llm_gemini_default',
              capability: 'llm',
              provider: 'gemini',
              model_id: parsed.model_id,
              access_mode: 'byok_direct',
              credential_ref: 'project-aic:byok:gemini:llm_gemini_default',
              base_url: 'https://generativelanguage.googleapis.com',
              status: 'configured',
              has_credential: true,
              disclosure_accepted: true,
              created_at: '2026-12-08T00:00:00Z',
              updated_at: '2026-12-08T00:00:02Z',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const user = userEvent.setup();
    render(<SettingsHarness connection={connection} />);

    const refreshBtn = await screen.findByRole('button', { name: 'Làm mới danh sách mô hình' });
    await user.click(refreshBtn);

    const modelSelect = screen.getByLabelText('Mô hình') as HTMLSelectElement;
    await waitFor(() => {
      const options = Array.from(modelSelect.querySelectorAll('option')).map((o) =>
        o.getAttribute('value'),
      );
      expect(options).toContain('gemini-2.0-flash');
    });

    await user.selectOptions(modelSelect, 'gemini-2.0-flash');

    const saveModelBtn = screen.getByRole('button', { name: 'Lưu mô hình' });
    await user.click(saveModelBtn);

    await waitFor(() => {
      expect(postPayloads[0]?.model_id).toBe('gemini-2.0-flash');
      expect(postPayloads[0]?.api_key).toBeUndefined();
    });
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();
  });

  it('renders Sticker Overlay auto-show switch and geometry reset button in settings', async () => {
    const onToggleOverlayAutoShow = vi.fn();
    const onResetOverlayGeometry = vi.fn();
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        overlayAutoShowOnMinimize={true}
        onToggleOverlayAutoShow={onToggleOverlayAutoShow}
        onResetOverlayGeometry={onResetOverlayGeometry}
        onBackToStage={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /Sticker màn hình/i }));

    const autoShowSwitch = screen.getByRole('switch', {
      name: /Tự hiện Sticker khi thu nhỏ cửa sổ/i,
    });
    expect(autoShowSwitch).toBeChecked();
    await user.click(autoShowSwitch);
    expect(onToggleOverlayAutoShow).toHaveBeenCalledWith(false);

    expect(screen.getByRole('switch', { name: /Luôn nổi trên các cửa sổ khác/i })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Khoá chạm xuyên chuột/i })).toBeInTheDocument();

    const resetBtn = screen.getByRole('button', {
      name: /đặt lại mặc định/i,
    });
    await user.click(resetBtn);
    expect(onResetOverlayGeometry).toHaveBeenCalledTimes(1);
  });

  it('switches cleanly across all 4 settings sub-tabs', async () => {
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onSaveTts={vi.fn().mockResolvedValue(true)}
        onSaveStt={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    const brainTab = screen.getByRole('tab', { name: /Cách Miku suy nghĩ/i });
    const voiceTab = screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i });
    const stickerTab = screen.getByRole('tab', { name: /Sticker màn hình/i });
    const proactiveTab = screen.getByRole('tab', { name: /Nhắc nhở nhẹ nhàng/i });

    expect(brainTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /Cách Miku suy nghĩ/i })).toBeInTheDocument();
    expect(screen.getByText(/Qua mạng \(khuyên dùng\)/i)).toBeInTheDocument();

    await user.click(voiceTab);
    expect(voiceTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /Giọng nói & lắng nghe/i })).toBeInTheDocument();

    await user.click(stickerTab);
    expect(stickerTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /Sticker màn hình/i })).toBeInTheDocument();
    expect(screen.getByText(/Tự hiện Sticker khi thu nhỏ cửa sổ/i)).toBeInTheDocument();

    await user.click(proactiveTab);
    expect(proactiveTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /Nhắc nhở nhẹ nhàng/i })).toBeInTheDocument();

    await user.click(brainTab);
    expect(brainTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: /Cách Miku suy nghĩ/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Địa chỉ máy chủ (Base URL)')).toBeInTheDocument();
  });

  it('displays feedback banner on active tab, allows dismissing via close button, and hides stale feedback on tab switch', async () => {
    const user = userEvent.setup();

    const { rerender } = render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        initialTab="voice"
        feedback={{ kind: 'success', message: 'Đã lưu cấu hình giọng nói TTS thành công.' }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onSaveTts={vi.fn().mockResolvedValue(true)}
        onSaveStt={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      'Đã lưu cấu hình giọng nói TTS thành công.',
    );

    // Clicking dismiss closes the banner immediately
    await user.click(screen.getByRole('button', { name: 'Đóng thông báo' }));
    expect(screen.queryByText('Đã lưu cấu hình giọng nói TTS thành công.')).not.toBeInTheDocument();

    // New feedback object appears again and auto-hides when switching to another sub-tab
    rerender(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        initialTab="voice"
        feedback={{ kind: 'error', message: 'Lỗi kết nối TTS.' }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onSaveTts={vi.fn().mockResolvedValue(true)}
        onSaveStt={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Lỗi kết nối TTS.');
    await user.click(screen.getByRole('tab', { name: /Sticker màn hình/i }));
    expect(screen.queryByText('Lỗi kết nối TTS.')).not.toBeInTheDocument();
  });
});
