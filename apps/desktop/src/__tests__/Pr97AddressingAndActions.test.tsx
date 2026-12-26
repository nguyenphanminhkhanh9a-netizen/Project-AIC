import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressingSetupModal } from '../components/AddressingSetupModal';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import {
  ADDRESSING_PROMPT_DISMISSED_KEY,
  useUserAddressing,
} from '../hooks/useUserAddressing';
import { useSidecarSession } from '../hooks/useSidecarSession';
import {
  buildGreetingPreview,
  pickDynamicGreeting,
  resolveGreetingTimeSlot,
} from '../lib/greetings';
import { SidecarWsClient } from '../lib/wsClient';
import type {
  AppActionEventPayload,
  SidecarConnectionInfo,
  UserAddressingProfile,
} from '../lib/types';

const MOCK_CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 18765,
  sessionToken: 'tok-pr97',
  version: '0.5.0',
};

describe('PR #97 Dynamic Greetings, First-Run Addressing Modal & Settings Tab', () => {
  const storageMap = new Map<string, string>();
  const mockLocalStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear: () => storageMap.clear(),
    getItem: (key: string) => storageMap.get(key) ?? null,
    key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
  };

  beforeEach(() => {
    storageMap.clear();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: mockLocalStorage,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves all 5 time slots, formats custom addressing, and never repeats consecutive greetings', () => {
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T07:00:00'))).toBe('morning');
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T12:00:00'))).toBe('noon');
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T15:30:00'))).toBe('afternoon');
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T19:45:00'))).toBe('evening');
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T23:30:00'))).toBe('late_night');
    expect(resolveGreetingTimeSlot(new Date('2026-12-26T02:15:00'))).toBe('late_night');

    const profile: UserAddressingProfile = {
      user_name: 'Khánh',
      user_pronoun: 'anh',
      assistant_pronoun: 'em',
      ja_honorific: 'auto',
      has_configured: true,
    };

    const morningNow = new Date('2026-12-26T08:00:00');
    const preview = buildGreetingPreview(profile, { now: morningNow });
    expect(preview.vi).toContain('anh Khánh');

    const first = pickDynamicGreeting(profile, { characterId: 'miku_nakano', now: morningNow });
    for (let i = 0; i < 6; i += 1) {
      const next = pickDynamicGreeting(profile, { characterId: 'miku_nakano', now: morningNow });
      expect(next.vi).not.toBe(prevOrFirst(i, first.vi));
      first.vi = next.vi;
    }
  });

  it('shows AddressingSetupModal with 4 quick presets, live preview, free typing, save and dismiss', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => true);
    const onDismiss = vi.fn();

    render(
      <AddressingSetupModal
        shortName="Miku"
        profile={{
          user_name: '',
          user_pronoun: 'cậu',
          assistant_pronoun: 'mình',
          ja_honorific: 'auto',
          has_configured: false,
        }}
        onSave={onSave}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText('Cách Miku gọi bạn')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Anh – Em' }));
    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)') as HTMLInputElement;
    const userPronounInput = screen.getByLabelText('Nhân vật gọi bạn là') as HTMLInputElement;
    const selfPronounInput = screen.getByLabelText('Nhân vật tự xưng là') as HTMLInputElement;
    expect(userPronounInput.value).toBe('anh');
    expect(selfPronounInput.value).toBe('em');

    await user.type(nameInput, 'Khánh');
    expect(screen.getByLabelText('Xem trước câu chào').textContent).toContain('anh Khánh');

    await user.click(screen.getByRole('button', { name: 'Lưu cách xưng hô' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        user_name: 'Khánh',
        user_pronoun: 'anh',
        assistant_pronoun: 'em',
        has_configured: true,
      });
    });

    await user.click(screen.getByRole('button', { name: 'Để sau' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('does NOT trigger first-run modal when backend returns 404 or non-JSON (legacy tests safe)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Not Found', { status: 404 }),
    );
    const { result } = renderHook(() => useUserAddressing(MOCK_CONNECTION));
    await waitFor(() => {
      expect(result.current.hasLoadedFromBackend).toBe(false);
      expect(result.current.needsFirstRunSetup).toBe(false);
    });
  });

  it('triggers modal on has_configured=false, dismisses permanently, and supports remote apply', async () => {
    const putCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putCalls.push(body);
        return new Response(
          JSON.stringify({
            user_name: body.user_name ?? '',
            user_pronoun: body.user_pronoun ?? 'cậu',
            assistant_pronoun: body.assistant_pronoun ?? 'mình',
            ja_honorific: 'auto',
            has_configured: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          user_name: '',
          user_pronoun: 'cậu',
          assistant_pronoun: 'mình',
          ja_honorific: 'auto',
          has_configured: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { result } = renderHook(() => useUserAddressing(MOCK_CONNECTION));
    await waitFor(() => {
      expect(result.current.needsFirstRunSetup).toBe(true);
    });

    act(() => {
      result.current.dismissFirstRunSetup();
    });
    expect(result.current.needsFirstRunSetup).toBe(false);
    expect(window.localStorage.getItem(ADDRESSING_PROMPT_DISMISSED_KEY)).toBe('true');

    await waitFor(() => {
      expect(putCalls.length).toBeGreaterThanOrEqual(1);
      expect(putCalls[0].has_configured).toBe(true);
    });

    act(() => {
      result.current.applyRemoteProfile({
        user_name: 'Khánh',
        user_pronoun: 'anh',
        assistant_pronoun: 'em',
        ja_honorific: 'auto',
        has_configured: true,
      });
    });
    expect(result.current.profile.user_name).toBe('Khánh');
    expect(result.current.profile.user_pronoun).toBe('anh');
  });

  it('renders Cách Miku gọi bạn above Nâng cao with blur/Enter auto-save, no Save button, and Advanced apply button', async () => {
    const user = userEvent.setup();
    const saveAddressing = vi.fn(async () => true);
    const onSaveAndTest = vi.fn(async () => true);

    render(
      <ProviderSettingsPanel
        profiles={[
          {
            profile_id: 'llm_gemini_default',
            capability: 'llm',
            provider: 'gemini',
            model_id: 'gemini-2.5-flash',
            access_mode: 'byok_direct',
            base_url: 'https://generativelanguage.googleapis.com',
            status: 'configured',
            has_credential: true,
            disclosure_accepted: true,
            extra_config: { llm_active: true },
            created_at: '2026-12-26T00:00:00Z',
            updated_at: '2026-12-26T00:00:00Z',
          },
        ]}
        accessModes={[
          {
            mode: 'byok_direct',
            label: 'BYOK Direct',
            status: 'available',
            description: 'BYOK',
          },
        ]}
        supportedModels={{ gemini: ['gemini-2.5-flash'] }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="brain"
        userAddressing={{
          profile: {
            user_name: 'Minh',
            user_pronoun: 'anh',
            assistant_pronoun: 'em',
            ja_honorific: 'auto',
            has_configured: true,
          },
          hasLoadedFromBackend: true,
          isSaving: false,
          feedback: { kind: 'success', message: 'Đã lưu cách xưng hô.' },
          needsFirstRunSetup: false,
          saveAddressing,
          dismissFirstRunSetup: vi.fn(),
          applyRemoteProfile: vi.fn(),
          clearFeedback: vi.fn(),
        }}
        onSaveAndTest={onSaveAndTest}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    // No separate addressing tab exists (back to 5 tabs)
    expect(screen.getAllByRole('tab')).toHaveLength(5);
    expect(screen.queryByRole('tab', { name: /^Cách xưng hô/i })).toBeNull();

    // Addressing section sits inside brain tab ABOVE Cài đặt nâng cao
    const advDetails = screen.getByLabelText('Cài đặt nâng cao');
    const addrSection = screen.getByLabelText('Cách xưng hô');
    expect(
      addrSection.compareDocumentPosition(advDetails) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // No Save button, quick presets, or greeting preview inside addressing section
    expect(screen.queryByRole('button', { name: 'Lưu cách xưng hô' })).toBeNull();
    expect(screen.queryByText('Gợi ý nhanh')).toBeNull();
    expect(screen.queryByText('Xem trước câu chào')).toBeNull();

    // Feedback appears in FloatingToastBanner (status role outside addressing section)
    const toast = screen.getByRole('status');
    expect(toast.textContent).toContain('Đã lưu cách xưng hô.');
    expect(addrSection.contains(toast)).toBe(false);

    // Focusing and blurring without changes must NOT call saveAddressing
    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)') as HTMLInputElement;
    const pronounInput = screen.getByLabelText('Nhân vật gọi bạn là') as HTMLInputElement;
    expect(nameInput.value).toBe('Minh');
    await user.click(nameInput);
    await user.tab();
    expect(saveAddressing).not.toHaveBeenCalled();

    // Editing name and pressing Enter auto-saves once via blur
    await user.clear(nameInput);
    await user.type(nameInput, 'Khánh');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(saveAddressing).toHaveBeenCalledTimes(1);
      expect(saveAddressing).toHaveBeenCalledWith({
        user_name: 'Khánh',
        user_pronoun: 'anh',
        assistant_pronoun: 'em',
        has_configured: true,
      });
    });

    // Clearing required pronoun and blurring restores previous value and does NOT save empty
    await user.clear(pronounInput);
    await user.tab();
    expect(pronounInput.value).toBe('anh');
    expect(saveAddressing).toHaveBeenCalledTimes(1);

    // Advanced apply button submits updated baseUrl
    const baseUrlInput = screen.getByLabelText('Địa chỉ máy chủ (Base URL)') as HTMLInputElement;
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://custom-proxy.example.com');
    await user.click(screen.getByRole('button', { name: 'Áp dụng và thử kết nối' }));

    await waitFor(() => {
      expect(onSaveAndTest).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'https://custom-proxy.example.com',
        }),
      );
    });
  });

  it('H1 regression: applyDynamicGreeting updates dialogueVi/dialogueJa/activeEmotion/history[0] synchronously without force', () => {
    const { result, unmount } = renderHook(() =>
      useSidecarSession({ enableAudioPlayback: false }),
    );
    expect(result.current.history[0]?.id).toBe('init-1');

    act(() => {
      result.current.applyDynamicGreeting({
        emotion: 'happy',
        ja: 'おはようございます。',
        vi: 'Chào buổi sáng anh Khánh.',
      });
    });

    expect(result.current.activeEmotion).toBe('happy');
    expect(result.current.dialogueJa).toBe('おはようございます。');
    expect(result.current.dialogueVi).toBe('Chào buổi sáng anh Khánh.');
    expect(result.current.history[0]?.textVi).toBe('Chào buổi sáng anh Khánh.');
    expect(result.current.history[0]?.textJa).toBe('おはようございます。');
    unmount();
  });

  it('M1 regression: preserves in-progress typed text when parent passes a new userAddressing object reference', async () => {
    const user = userEvent.setup();
    const baseProfile: UserAddressingProfile = {
      user_name: 'Minh',
      user_pronoun: 'anh',
      assistant_pronoun: 'em',
      ja_honorific: 'auto',
      has_configured: true,
    };
    const makeAddressing = () => ({
      profile: { ...baseProfile },
      hasLoadedFromBackend: true,
      isSaving: false,
      feedback: null,
      needsFirstRunSetup: false,
      saveAddressing: vi.fn(async () => true),
      dismissFirstRunSetup: vi.fn(),
      applyRemoteProfile: vi.fn(),
      clearFeedback: vi.fn(),
    });

    const { rerender } = render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="brain"
        userAddressing={makeAddressing()}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)') as HTMLInputElement;
    const pronounInput = screen.getByLabelText('Nhân vật gọi bạn là') as HTMLInputElement;
    await user.clear(nameInput);
    await user.type(nameInput, 'Khánh');
    await user.clear(pronounInput);
    await user.type(pronounInput, 'chú');

    rerender(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="brain"
        userAddressing={makeAddressing()}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(nameInput.value).toBe('Khánh');
    expect(pronounInput.value).toBe('chú');

    // Cross-field safety: while focused on pronounInput, profile update from name save completion
    // must NOT overwrite the in-progress text in pronounInput
    rerender(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="brain"
        userAddressing={{
          ...makeAddressing(),
          profile: { ...baseProfile, user_name: 'Khánh M.' },
        }}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );
    expect(nameInput.value).toBe('Khánh M.');
    expect(pronounInput.value).toBe('chú');
  });

  it('dispatches WebSocket app.action events to onAppAction callback', () => {
    class MockWs {
      static last: MockWs | null = null;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        MockWs.last = this;
      }
      send(): void {}
      close(): void {}
    }

    vi.stubGlobal('WebSocket', MockWs);
    const onAppAction = vi.fn();
    const client = new SidecarWsClient(MOCK_CONNECTION, 'conv-pr97', { onAppAction });
    client.connect();

    const payload: AppActionEventPayload = {
      action: 'profile.update_addressing',
      profile: {
        user_name: 'Khánh',
        user_pronoun: 'anh',
        assistant_pronoun: 'em',
        ja_honorific: 'auto',
        has_configured: true,
      },
    };
    const envelope = {
      schema_version: '1.0',
      event_id: 'ev-1',
      timestamp: '2026-12-26T14:00:00Z',
      conversation_id: 'conv-pr97',
      turn_id: 'turn-1',
      type: 'app.action',
      payload,
    };

    MockWs.last?.onmessage?.({ data: JSON.stringify(envelope) });
    expect(onAppAction).toHaveBeenCalledTimes(1);
    expect(onAppAction).toHaveBeenCalledWith(payload, envelope);
    client.disconnect();
  });
});

function prevOrFirst(_i: number, prev: string): string {
  return prev;
}
