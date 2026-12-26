import { useCallback, useEffect, useMemo, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  SidecarConnectionInfo,
  UserAddressingProfile,
  UserAddressingUpdateRequest,
} from '../lib/types';

export const ADDRESSING_PROMPT_DISMISSED_KEY = 'aic.profile.addressingPromptDismissed';

export const DEFAULT_ADDRESSING_PROFILE: UserAddressingProfile = {
  user_name: '',
  user_pronoun: 'cậu',
  assistant_pronoun: 'mình',
  ja_honorific: 'auto',
  has_configured: false,
};

export interface AddressingFeedback {
  kind: 'success' | 'error';
  message: string;
}

export interface UseUserAddressingResult {
  profile: UserAddressingProfile;
  hasLoadedFromBackend: boolean;
  isSaving: boolean;
  feedback: AddressingFeedback | null;
  needsFirstRunSetup: boolean;
  saveAddressing: (patch: UserAddressingUpdateRequest) => Promise<boolean>;
  dismissFirstRunSetup: () => void;
  applyRemoteProfile: (next: UserAddressingProfile) => void;
  clearFeedback: () => void;
}

function isValidAddressingResponse(data: unknown): data is UserAddressingProfile {
  if (!data || typeof data !== 'object') {
    return false;
  }
  const obj = data as Record<string, unknown>;
  return (
    typeof obj.has_configured === 'boolean' &&
    typeof obj.user_pronoun === 'string' &&
    typeof obj.assistant_pronoun === 'string'
  );
}

function isPromptDismissedLocally(): boolean {
  try {
    return window.localStorage.getItem(ADDRESSING_PROMPT_DISMISSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function markPromptDismissedLocally(): void {
  try {
    window.localStorage.setItem(ADDRESSING_PROMPT_DISMISSED_KEY, 'true');
  } catch {
    // Ignore storage errors
  }
}

export function useUserAddressing(
  connection: SidecarConnectionInfo | null,
): UseUserAddressingResult {
  const [profile, setProfile] = useState<UserAddressingProfile>(DEFAULT_ADDRESSING_PROFILE);
  const [hasLoadedFromBackend, setHasLoadedFromBackend] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [feedback, setFeedback] = useState<AddressingFeedback | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => isPromptDismissedLocally());

  const api = useMemo(() => (connection ? new SidecarApiClient(connection) : null), [connection]);

  useEffect(() => {
    if (!api) {
      return;
    }
    let cancelled = false;
    void api
      .getUserAddressing()
      .then((data) => {
        if (cancelled || !isValidAddressingResponse(data)) {
          return;
        }
        setProfile({
          user_name: typeof data.user_name === 'string' ? data.user_name : '',
          user_pronoun: data.user_pronoun,
          assistant_pronoun: data.assistant_pronoun,
          ja_honorific:
            data.ja_honorific === 'none' ||
            data.ja_honorific === 'san' ||
            data.ja_honorific === 'kun' ||
            data.ja_honorific === 'chan'
              ? data.ja_honorific
              : 'auto',
          has_configured: data.has_configured,
        });
        setHasLoadedFromBackend(true);
      })
      .catch(() => {
        // Keep safe defaults and NEVER trigger first-run modal if endpoint fails or is unmocked
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const saveAddressing = useCallback(
    async (patch: UserAddressingUpdateRequest): Promise<boolean> => {
      if (!api) {
        setFeedback({
          kind: 'error',
          message: 'Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.',
        });
        return false;
      }
      setIsSaving(true);
      setFeedback(null);
      try {
        const saved = await api.updateUserAddressing(patch);
        if (isValidAddressingResponse(saved)) {
          setProfile(saved);
          setHasLoadedFromBackend(true);
          if (saved.has_configured) {
            setDismissed(true);
            markPromptDismissedLocally();
          }
        }
        setFeedback({ kind: 'success', message: 'Đã lưu cách xưng hô.' });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể lưu cách xưng hô.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSaving(false);
      }
    },
    [api],
  );

  const dismissFirstRunSetup = useCallback(() => {
    setDismissed(true);
    markPromptDismissedLocally();
    if (api) {
      void api.updateUserAddressing({ has_configured: true }).catch(() => {
        // Best-effort server persistence; local flag already prevents re-prompting
      });
    }
  }, [api]);

  const applyRemoteProfile = useCallback((next: UserAddressingProfile) => {
    if (!isValidAddressingResponse(next)) {
      return;
    }
    setProfile(next);
    setHasLoadedFromBackend(true);
    if (next.has_configured) {
      setDismissed(true);
      markPromptDismissedLocally();
    }
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  const needsFirstRunSetup =
    hasLoadedFromBackend && !profile.has_configured && !dismissed;

  return useMemo(
    () => ({
      profile,
      hasLoadedFromBackend,
      isSaving,
      feedback,
      needsFirstRunSetup,
      saveAddressing,
      dismissFirstRunSetup,
      applyRemoteProfile,
      clearFeedback,
    }),
    [
      profile,
      hasLoadedFromBackend,
      isSaving,
      feedback,
      needsFirstRunSetup,
      saveAddressing,
      dismissFirstRunSetup,
      applyRemoteProfile,
      clearFeedback,
    ],
  );
}
