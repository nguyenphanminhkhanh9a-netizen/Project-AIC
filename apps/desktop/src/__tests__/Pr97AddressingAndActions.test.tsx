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
import {
  buildGreetingPreview,
  pickDynamicGreeting,
  resolveGreetingTimeSlot,
} from '../lib/greetings';
import type { SidecarConnectionInfo, UserAddressingProfile } from '../lib/types';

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

  it('renders Cách xưng hô tab in ProviderSettingsPanel and saves changes', async () => {
    const user = userEvent.setup();
    const saveAddressing = vi.fn(async () => true);

    render(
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
        initialTab="addressing"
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
          feedback: null,
          needsFirstRunSetup: false,
          saveAddressing,
          dismissFirstRunSetup: vi.fn(),
          applyRemoteProfile: vi.fn(),
          clearFeedback: vi.fn(),
        }}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: /Cách xưng hô/i })).toBeInTheDocument();
    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)') as HTMLInputElement;
    expect(nameInput.value).toBe('Minh');
    await user.clear(nameInput);
    await user.type(nameInput, 'Khánh');
    await user.click(screen.getByRole('button', { name: 'Lưu cách xưng hô' }));

    await waitFor(() => {
      expect(saveAddressing).toHaveBeenCalledWith({
        user_name: 'Khánh',
        user_pronoun: 'anh',
        assistant_pronoun: 'em',
        has_configured: true,
      });
    });
  });
});

function prevOrFirst(_i: number, prev: string): string {
  return prev;
}
