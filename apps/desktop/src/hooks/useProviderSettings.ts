import { useCallback, useEffect, useMemo, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  AccessModeDescriptor,
  ProviderProfilePublic,
  SidecarConnectionInfo,
} from '../lib/types';

export interface ProviderFeedback {
  kind: 'success' | 'error' | 'info';
  message: string;
}

export interface SaveAndTestParams {
  profileId: string;
  modelId: string;
  apiKey: string;
  disclosureAccepted: boolean;
}

const DEFAULT_ACCESS_MODES: AccessModeDescriptor[] = [
  {
    mode: 'byok_direct',
    label: 'BYOK Direct (Tự dùng API Key)',
    status: 'available',
    description:
      'Kết nối trực tiếp từ máy bạn tới Google Gemini bằng API key lưu trong Windows Credential Vault.',
  },
  {
    mode: 'local',
    label: 'Local GPU (Chạy trên máy)',
    status: 'opt_in_planned',
    description: 'Sẽ mở cho Local TTS (GPT-SoVITS) ở Task 1.4.',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Tương lai · Chưa mở ở Milestone M0/M1 (ADR-014).',
  },
];

export function useProviderSettings(connection: SidecarConnectionInfo | null) {
  const [profiles, setProfiles] = useState<ProviderProfilePublic[]>([]);
  const [accessModes, setAccessModes] = useState<AccessModeDescriptor[]>(DEFAULT_ACCESS_MODES);
  const [supportedModels, setSupportedModels] = useState<Record<string, string[]>>({
    gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  });
  const [vaultAvailable, setVaultAvailable] = useState(true);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<ProviderFeedback | null>(null);

  const client = useMemo(
    () => (connection ? new SidecarApiClient(connection) : null),
    [connection],
  );

  const refresh = useCallback(async () => {
    if (!client) {
      return;
    }
    setIsLoading(true);
    try {
      const data = await client.getProviderProfiles();
      setProfiles(data.profiles);
      setAccessModes(data.access_modes.length > 0 ? data.access_modes : DEFAULT_ACCESS_MODES);
      if (data.supported_models && Object.keys(data.supported_models).length > 0) {
        setSupportedModels(data.supported_models);
      }
      setVaultAvailable(data.vault_available);
      setVaultError(data.vault_error);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tải cấu hình AI Provider.';
      setFeedback({ kind: 'error', message: msg });
    } finally {
      setIsLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const upsertLocalProfile = useCallback((updated: ProviderProfilePublic) => {
    setProfiles((prev) => {
      const exists = prev.some((item) => item.profile_id === updated.profile_id);
      if (!exists) {
        return [...prev, updated];
      }
      return prev.map((item) => (item.profile_id === updated.profile_id ? updated : item));
    });
  }, []);

  const saveAndTestProfile = useCallback(
    async ({ profileId, modelId, apiKey, disclosureAccepted }: SaveAndTestParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }

      const trimmedKey = apiKey.trim();
      if (trimmedKey.length > 0 && !disclosureAccepted) {
        setFeedback({
          kind: 'error',
          message: 'Vui lòng tick xác nhận khung minh bạch dữ liệu & chi phí trước khi lưu API key.',
        });
        return false;
      }

      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: profileId,
          capability: 'llm',
          provider: 'gemini',
          model_id: modelId,
          access_mode: 'byok_direct',
          disclosure_accepted: disclosureAccepted,
          ...(trimmedKey.length > 0 ? { api_key: trimmedKey } : {}),
        });
        upsertLocalProfile(saved);

        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        setFeedback({
          kind: tested.probe.ok ? 'success' : 'error',
          message: tested.probe.message,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Lưu hoặc kiểm tra kết nối thất bại.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const deleteCredential = useCallback(
    async (profileId: string): Promise<boolean> => {
      if (!client) {
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const updated = await client.deleteProviderCredential(profileId);
        upsertLocalProfile(updated);
        setFeedback({
          kind: 'info',
          message: 'Đã xóa API Key khỏi Windows Credential Vault. Trạng thái trở về Chưa cấu hình.',
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể xóa API Key.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  return {
    profiles,
    accessModes,
    supportedModels,
    vaultAvailable,
    vaultError,
    isLoading,
    isSubmitting,
    feedback,
    refresh,
    saveAndTestProfile,
    deleteCredential,
  };
}
