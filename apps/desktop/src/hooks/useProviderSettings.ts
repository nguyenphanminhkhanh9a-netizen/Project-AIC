import { useCallback, useEffect, useMemo, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import type {
  AccessModeDescriptor,
  AIAccessMode,
  ProviderProfilePublic,
  SidecarConnectionInfo,
} from '../lib/types';

export type LlmBrainProvider = 'gemini' | 'groq' | 'openrouter' | 'ollama';
export type SttLanguageOption = 'vi' | 'auto' | 'en' | 'ja';

export interface ProviderFeedback {
  kind: 'success' | 'error' | 'info';
  message: string;
}

export interface SaveAndTestParams {
  profileId: string;
  provider?: LlmBrainProvider;
  accessMode?: AIAccessMode;
  baseUrl?: string;
  modelId: string;
  apiKey: string;
  disclosureAccepted: boolean;
  extraConfig?: Record<string, unknown>;
}

export interface SaveTtsLocalParams {
  ttsEnabled: boolean;
  baseUrl: string;
  refAudioPath: string;
  promptText: string;
}

export interface SaveTtsOnnxParams {
  ttsEnabled: boolean;
  characterId: string;
}

export interface SaveTtsCloudParams {
  ttsEnabled: boolean;
  provider: 'openai_tts' | 'fish_audio' | 'gemini_tts';
  apiKey: string;
  disclosureAccepted: boolean;
}

export interface SaveSttLocalParams {
  modelSize: 'tiny' | 'base' | 'small';
  device: 'auto' | 'cpu' | 'cuda';
  sttLanguage?: SttLanguageOption;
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
    label: 'Local AI (Chạy trên máy · Ollama / ONNX / Whisper)',
    status: 'available',
    description:
      'Chạy hoàn toàn trên máy bạn qua Ollama Local LLM (127.0.0.1), Local TTS và Local STT.',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Tương lai · Chưa mở ở Milestone M0/M1 (ADR-014).',
  },
];

const DEFAULT_TTS_ACCESS_MODES: AccessModeDescriptor[] = [
  {
    mode: 'local',
    label: 'Local GPU (GPT-SoVITS)',
    status: 'available',
    description:
      'Chạy GPT-SoVITS trên GPU máy bạn qua loopback (127.0.0.1), không gửi audio ra ngoài.',
  },
  {
    mode: 'byok_direct',
    label: 'Cloud TTS (BYOK)',
    status: 'available',
    description:
      'Gọi Cloud TTS trực tiếp bằng API key riêng lưu trong Windows Credential Vault.',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Tương lai · Chưa mở ở Milestone M0/M1 (ADR-014).',
  },
];

const DEFAULT_STT_ACCESS_MODES: AccessModeDescriptor[] = [
  {
    mode: 'byok_direct',
    label: 'BYOK Direct (Google Gemini Audio STT)',
    status: 'available',
    description:
      'Dùng luôn API Key Google Gemini đã lưu để nhận diện Việt/Anh/Nhật (không cần GPU).',
  },
  {
    mode: 'local',
    label: 'Local (faster-whisper Offline)',
    status: 'available',
    description: 'Chạy offline trên CPU/GPU máy bạn (tùy chọn cài `uv sync --extra stt-local`).',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Tương lai · Chưa mở (ADR-014).',
  },
];

const CLOUD_TTS_MODELS: Record<string, { modelId: string; baseUrl: string }> = {
  openai_tts: { modelId: 'gpt-4o-mini-tts', baseUrl: 'https://api.openai.com' },
  fish_audio: { modelId: 'speech-1.5', baseUrl: 'https://api.fish.audio' },
  gemini_tts: {
    modelId: 'gemini-2.5-flash-preview-tts',
    baseUrl: 'https://generativelanguage.googleapis.com',
  },
};

export function useProviderSettings(connection: SidecarConnectionInfo | null) {
  const [profiles, setProfiles] = useState<ProviderProfilePublic[]>([]);
  const [accessModes, setAccessModes] = useState<AccessModeDescriptor[]>(DEFAULT_ACCESS_MODES);
  const [ttsAccessModes, setTtsAccessModes] = useState<AccessModeDescriptor[]>(
    DEFAULT_TTS_ACCESS_MODES,
  );
  const [sttAccessModes, setSttAccessModes] = useState<AccessModeDescriptor[]>(
    DEFAULT_STT_ACCESS_MODES,
  );
  const [supportedModels, setSupportedModels] = useState<Record<string, string[]>>({
    gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    groq: ['llama-3.3-70b-versatile', 'qwen/qwen3-32b', 'llama-3.1-8b-instant'],
    openrouter: [
      'meta-llama/llama-3.3-70b-instruct:free',
      'google/gemma-3-27b-it:free',
      'qwen/qwen3-32b:free',
    ],
    ollama: ['qwen2.5:7b', 'gemma3:4b', 'llama3.1:8b'],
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
      const nextTtsModes = data.capability_access_modes?.tts;
      setTtsAccessModes(
        nextTtsModes && nextTtsModes.length > 0 ? nextTtsModes : DEFAULT_TTS_ACCESS_MODES,
      );
      const nextSttModes = data.capability_access_modes?.stt;
      setSttAccessModes(
        nextSttModes && nextSttModes.length > 0 ? nextSttModes : DEFAULT_STT_ACCESS_MODES,
      );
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
      const next = exists
        ? prev.map((item) => (item.profile_id === updated.profile_id ? updated : item))
        : [...prev, updated];

      if (
        updated.capability === 'llm' &&
        (updated.extra_config as { llm_active?: boolean } | undefined)?.llm_active === true
      ) {
        return next.map((item) => {
          if (item.capability === 'llm' && item.profile_id !== updated.profile_id) {
            return {
              ...item,
              extra_config: { ...(item.extra_config ?? {}), llm_active: false },
            };
          }
          return item;
        });
      }
      return next;
    });
  }, []);

  const saveAndTestProfile = useCallback(
    async ({
      profileId,
      provider = 'gemini',
      accessMode = provider === 'ollama' ? 'local' : 'byok_direct',
      baseUrl,
      modelId,
      apiKey,
      disclosureAccepted,
      extraConfig,
    }: SaveAndTestParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }

      const trimmedKey = apiKey.trim();
      if (accessMode === 'byok_direct' && trimmedKey.length > 0 && !disclosureAccepted) {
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
          provider,
          model_id: modelId,
          access_mode: accessMode,
          ...(baseUrl && baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
          disclosure_accepted: accessMode === 'local' ? true : disclosureAccepted,
          extra_config: { ...(extraConfig ?? {}), llm_active: true },
          ...(accessMode === 'byok_direct' && trimmedKey.length > 0 ? { api_key: trimmedKey } : {}),
        });
        upsertLocalProfile(saved);

        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        if (tested.probe.available_models && tested.probe.available_models.length > 0) {
          setSupportedModels((prev) => ({
            ...prev,
            [provider]: tested.probe.available_models,
          }));
        }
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

  const saveModelOnly = useCallback(
    async ({
      profileId,
      provider = 'gemini',
      accessMode = provider === 'ollama' ? 'local' : 'byok_direct',
      baseUrl,
      modelId,
      disclosureAccepted,
    }: {
      profileId: string;
      provider?: LlmBrainProvider;
      accessMode?: AIAccessMode;
      baseUrl?: string;
      modelId: string;
      disclosureAccepted: boolean;
    }): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      const cleanModel = modelId.trim();
      if (!cleanModel) {
        setFeedback({ kind: 'error', message: 'Tên model không được để trống.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: profileId,
          capability: 'llm',
          provider,
          model_id: cleanModel,
          access_mode: accessMode,
          ...(baseUrl && baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
          disclosure_accepted: accessMode === 'local' ? true : disclosureAccepted,
          extra_config: { llm_active: true },
        });
        upsertLocalProfile(saved);
        setFeedback({
          kind: 'success',
          message:
            accessMode === 'local'
              ? `Đã kích hoạt Local Ollama model '${saved.model_id}'.`
              : `Đã lưu & kích hoạt model '${saved.model_id}' (giữ nguyên API key trong Windows Vault).`,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể lưu model mặc định.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const refreshAvailableModels = useCallback(
    async (profileId: string, provider: LlmBrainProvider = 'gemini'): Promise<boolean> => {
      if (!client) {
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const tested = await client.testProviderProfile(profileId);
        upsertLocalProfile(tested.profile);
        if (tested.probe.available_models && tested.probe.available_models.length > 0) {
          setSupportedModels((prev) => ({
            ...prev,
            [provider]: tested.probe.available_models,
          }));
          setFeedback({
            kind: 'success',
            message: `Đã nạp ${tested.probe.available_models.length} model khả dụng từ ${provider}.`,
          });
        } else {
          setFeedback({
            kind: tested.probe.ok ? 'success' : 'error',
            message: tested.probe.message,
          });
        }
        return tested.probe.ok;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể làm mới danh sách model.';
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

  const saveAndTestTtsLocal = useCallback(
    async ({
      ttsEnabled,
      baseUrl,
      refAudioPath,
      promptText,
    }: SaveTtsLocalParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'tts_local_default',
          capability: 'tts',
          provider: 'gpt_sovits',
          model_id: 'gpt-sovits-v2',
          access_mode: 'local',
          base_url: baseUrl.trim() || 'http://127.0.0.1:9880',
          disclosure_accepted: true,
          extra_config: {
            tts_enabled: ttsEnabled,
            ref_audio_path: refAudioPath.trim(),
            prompt_text: promptText.trim(),
          },
        });
        upsertLocalProfile(saved);
        if (!ttsEnabled) {
          setFeedback({ kind: 'info', message: 'Đã tắt giọng nói TTS.' });
          return true;
        }
        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        setFeedback({
          kind: tested.probe.ok ? 'success' : 'error',
          message: tested.probe.message,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Kiểm tra Local TTS thất bại.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const saveAndTestTtsOnnx = useCallback(
    async ({ ttsEnabled, characterId }: SaveTtsOnnxParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'tts_onnx_default',
          capability: 'tts',
          provider: 'onnx_sbv2',
          model_id: 'style-bert-vits2-onnx',
          access_mode: 'local',
          base_url: 'local://onnx-sbv2',
          disclosure_accepted: true,
          extra_config: {
            tts_enabled: ttsEnabled,
            character_id: characterId,
          },
        });
        upsertLocalProfile(saved);
        if (!ttsEnabled) {
          setFeedback({
            kind: 'info',
            message: 'Đã lưu cấu hình Character Pack ONNX (đang tắt phát giọng nói).',
          });
          return true;
        }
        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        setFeedback({
          kind: tested.probe.ok ? 'success' : 'error',
          message: tested.probe.message,
        });
        return tested.probe.ok;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Kiểm tra Voice Pack ONNX thất bại.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const saveAndTestTtsCloud = useCallback(
    async ({
      ttsEnabled,
      provider,
      apiKey,
      disclosureAccepted,
    }: SaveTtsCloudParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      const trimmedKey = apiKey.trim();
      if (trimmedKey.length > 0 && !disclosureAccepted) {
        setFeedback({
          kind: 'error',
          message: 'Vui lòng tick xác nhận minh bạch dữ liệu trước khi lưu Cloud TTS API key.',
        });
        return false;
      }
      const defaults = CLOUD_TTS_MODELS[provider] ?? CLOUD_TTS_MODELS.openai_tts;
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'tts_byok_default',
          capability: 'tts',
          provider,
          model_id: defaults.modelId,
          access_mode: 'byok_direct',
          base_url: defaults.baseUrl,
          disclosure_accepted: disclosureAccepted,
          extra_config: { tts_enabled: ttsEnabled },
          ...(trimmedKey.length > 0 ? { api_key: trimmedKey } : {}),
        });
        upsertLocalProfile(saved);
        if (!ttsEnabled) {
          setFeedback({ kind: 'info', message: 'Đã lưu cấu hình Cloud TTS (đang tắt phát giọng nói).' });
          return true;
        }
        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        setFeedback({
          kind: tested.probe.ok ? 'success' : 'error',
          message: tested.probe.message,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Lưu hoặc kiểm tra Cloud TTS thất bại.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const saveSttByok = useCallback(
    async (sttLanguage: SttLanguageOption = 'vi'): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'stt_gemini_default',
          capability: 'stt',
          provider: 'gemini',
          model_id: 'gemini-2.5-flash',
          access_mode: 'byok_direct',
          base_url: 'https://generativelanguage.googleapis.com',
          disclosure_accepted: true,
          extra_config: {
            stt_active: true,
            stt_shared_with_gemini: true,
            stt_language: sttLanguage,
          },
        });
        upsertLocalProfile(saved);
        setFeedback({
          kind: 'success',
          message: 'Đã chuyển STT sang Google Gemini Audio STT (BYOK).',
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể lưu cấu hình STT BYOK.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const saveSttGroq = useCallback(
    async (sttLanguage: SttLanguageOption = 'vi'): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'stt_groq_default',
          capability: 'stt',
          provider: 'groq',
          model_id: 'whisper-large-v3-turbo',
          access_mode: 'byok_direct',
          base_url: 'https://api.groq.com/openai/v1',
          disclosure_accepted: true,
          extra_config: {
            stt_active: true,
            stt_shared_with_groq: true,
            stt_language: sttLanguage,
          },
        });
        upsertLocalProfile(saved);
        setFeedback({
          kind: 'success',
          message: 'Đã chuyển STT sang Groq Whisper (whisper-large-v3-turbo · Siêu nhanh).',
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Không thể lưu cấu hình Groq STT.';
        setFeedback({ kind: 'error', message: msg });
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [client, upsertLocalProfile],
  );

  const saveAndTestSttLocal = useCallback(
    async ({ modelSize, device, sttLanguage = 'vi' }: SaveSttLocalParams): Promise<boolean> => {
      if (!client) {
        setFeedback({ kind: 'error', message: 'Sidecar chưa sẵn sàng.' });
        return false;
      }
      setIsSubmitting(true);
      setFeedback(null);
      try {
        const saved = await client.upsertProviderProfile({
          profile_id: 'stt_local_default',
          capability: 'stt',
          provider: 'faster_whisper',
          model_id: modelSize,
          access_mode: 'local',
          base_url: 'local://faster-whisper',
          disclosure_accepted: true,
          extra_config: { device, stt_active: true, stt_language: sttLanguage },
        });
        upsertLocalProfile(saved);
        const tested = await client.testProviderProfile(saved.profile_id);
        upsertLocalProfile(tested.profile);
        setFeedback({
          kind: tested.probe.ok ? 'success' : 'error',
          message: tested.probe.message,
        });
        return tested.probe.ok;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Kiểm tra Local STT thất bại.';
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
    ttsAccessModes,
    sttAccessModes,
    supportedModels,
    vaultAvailable,
    vaultError,
    isLoading,
    isSubmitting,
    feedback,
    refresh,
    saveAndTestProfile,
    saveAndTestTtsLocal,
    saveAndTestTtsOnnx,
    saveAndTestTtsCloud,
    saveSttByok,
    saveSttGroq,
    saveAndTestSttLocal,
    saveModelOnly,
    refreshAvailableModels,
    deleteCredential,
  };
}
