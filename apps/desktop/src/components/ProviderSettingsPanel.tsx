import React, { useEffect, useState } from 'react';
import type { UseProactiveResult } from '../hooks/useProactive';
import type {
  LlmBrainProvider,
  ProviderFeedback,
  SaveAndTestParams,
  SaveSttLocalParams,
  SaveTtsCloudParams,
  SaveTtsLocalParams,
  SaveTtsOnnxParams,
  SttLanguageOption,
} from '../hooks/useProviderSettings';
import type {
  AccessModeDescriptor,
  AIAccessMode,
  ProviderProfilePublic,
  ProviderProfileStatus,
  PublicConfigResponse,
} from '../lib/types';
import { ProactivePanel } from './ProactivePanel';

interface ProviderSettingsPanelProps {
  profiles: ProviderProfilePublic[];
  accessModes: AccessModeDescriptor[];
  ttsAccessModes?: AccessModeDescriptor[];
  sttAccessModes?: AccessModeDescriptor[];
  supportedModels: Record<string, string[]>;
  config: PublicConfigResponse | null;
  vaultAvailable: boolean;
  vaultError: string | null;
  isLoading: boolean;
  isSubmitting: boolean;
  feedback: ProviderFeedback | null;
  onSaveAndTest: (params: SaveAndTestParams) => Promise<boolean>;
  onSaveAndTestTtsLocal?: (params: SaveTtsLocalParams) => Promise<boolean>;
  onSaveAndTestTtsOnnx?: (params: SaveTtsOnnxParams) => Promise<boolean>;
  onSaveAndTestTtsCloud?: (params: SaveTtsCloudParams) => Promise<boolean>;
  characterId?: string;
  onSaveSttByok?: (sttLanguage?: SttLanguageOption) => Promise<boolean>;
  onSaveSttGroq?: (sttLanguage?: SttLanguageOption) => Promise<boolean>;
  onSaveAndTestSttLocal?: (params: SaveSttLocalParams) => Promise<boolean>;
  onSaveModelOnly?: (params: {
    profileId: string;
    provider?: LlmBrainProvider;
    accessMode?: AIAccessMode;
    baseUrl?: string;
    modelId: string;
    disclosureAccepted: boolean;
  }) => Promise<boolean>;
  onRefreshModels?: (profileId: string, provider?: LlmBrainProvider) => Promise<boolean>;
  onDeleteCredential: (profileId: string) => Promise<boolean>;
  overlayAutoShowOnMinimize?: boolean;
  onToggleOverlayAutoShow?: (enabled: boolean) => void | Promise<void>;
  onResetOverlayGeometry?: () => void | Promise<void>;
  proactive?: UseProactiveResult;
  onBackToStage: () => void;
}

const DEFAULT_PROFILE_ID = 'llm_gemini_default';

interface BrainPreset {
  provider: LlmBrainProvider;
  profileId: string;
  accessMode: AIAccessMode;
  label: string;
  badge: string;
  defaultModel: string;
  defaultBaseUrl: string;
  keyUrl: string | null;
  keyLabel: string | null;
  keyPlaceholder: string;
  description: string;
}

const BRAIN_PRESETS: Record<LlmBrainProvider, BrainPreset> = {
  groq: {
    provider: 'groq',
    profileId: 'llm_groq_default',
    accessMode: 'byok_direct',
    label: 'Groq (Siêu nhanh · Miễn phí)',
    badge: 'Cloud BYOK · <1s',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    keyLabel: 'Lấy API Key miễn phí tại Groq Console (console.groq.com/keys) ↗',
    keyPlaceholder: 'Nhập Groq API Key (ví dụ: gsk_...)',
    description: 'Tốc độ phản hồi cực nhanh trên Groq LPU, phù hợp hội thoại tự nhiên.',
  },
  ollama: {
    provider: 'ollama',
    profileId: 'llm_ollama_default',
    accessMode: 'local',
    label: 'Ollama Local (RTX 4050 · Offline)',
    badge: 'Local · Không cần Key',
    defaultModel: 'qwen2.5:7b',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    keyUrl: null,
    keyLabel: null,
    keyPlaceholder: '',
    description: 'Chạy 100% trên GPU/CPU máy bạn qua loopback 127.0.0.1, không gửi dữ liệu ra ngoài.',
  },
  openrouter: {
    provider: 'openrouter',
    profileId: 'llm_openrouter_default',
    accessMode: 'byok_direct',
    label: 'OpenRouter (Model Free)',
    badge: 'Cloud BYOK · Free Tier',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    keyLabel: 'Lấy API Key tại OpenRouter (openrouter.ai/keys) ↗',
    keyPlaceholder: 'Nhập OpenRouter API Key (ví dụ: sk-or-...)',
    description: 'Truy cập nhiều model miễn phí (:free) thông qua một API Key duy nhất.',
  },
  gemini: {
    provider: 'gemini',
    profileId: 'llm_gemini_default',
    accessMode: 'byok_direct',
    label: 'Google Gemini',
    badge: 'Cloud BYOK',
    defaultModel: 'gemini-2.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLabel: 'Lấy hoặc quản lý API Key tại Google AI Studio (aistudio.google.com/apikey) ↗',
    keyPlaceholder: 'Nhập API Key (ví dụ: AIza...)',
    description: 'Kết nối trực tiếp tới Google Gemini API với thinkingBudget=0 tối ưu tốc độ.',
  },
};

const STATUS_LABELS: Record<ProviderProfileStatus, { label: string; tone: string }> = {
  missing: { label: 'Chưa cấu hình', tone: 'status-pill-missing' },
  configured: { label: 'Đã kết nối', tone: 'status-pill-configured' },
  connection_failed: { label: 'Lỗi kết nối', tone: 'status-pill-error' },
  needs_reauth: { label: 'Cần xác thực lại', tone: 'status-pill-warn' },
};

export const ProviderSettingsPanel: React.FC<ProviderSettingsPanelProps> = ({
  profiles,
  accessModes,
  ttsAccessModes = [],
  sttAccessModes = [],
  supportedModels,
  config,
  vaultAvailable,
  vaultError,
  isLoading,
  isSubmitting,
  feedback,
  onSaveAndTest,
  onSaveAndTestTtsLocal,
  onSaveAndTestTtsOnnx,
  onSaveAndTestTtsCloud,
  characterId = 'miku_nakano',
  onSaveSttByok,
  onSaveSttGroq,
  onSaveAndTestSttLocal,
  onSaveModelOnly,
  onRefreshModels,
  onDeleteCredential,
  overlayAutoShowOnMinimize = true,
  onToggleOverlayAutoShow,
  onResetOverlayGeometry,
  proactive,
  onBackToStage,
}) => {
  const llmProfiles = profiles.filter((p) => p.capability === 'llm');
  const activeLlmProfile =
    llmProfiles.find((p) => (p.extra_config as { llm_active?: boolean } | undefined)?.llm_active === true) ??
    llmProfiles.find((p) => p.profile_id === DEFAULT_PROFILE_ID) ??
    llmProfiles[0] ??
    null;

  const ttsLocalProfile = profiles.find((p) => p.profile_id === 'tts_local_default') ?? null;
  const ttsOnnxProfile = profiles.find((p) => p.profile_id === 'tts_onnx_default') ?? null;
  const ttsCloudProfile = profiles.find((p) => p.profile_id === 'tts_byok_default') ?? null;
  const activeTtsProfile =
    profiles.find(
      (p) =>
        p.capability === 'tts' &&
        Boolean((p.extra_config as { tts_enabled?: boolean } | undefined)?.tts_enabled),
    ) ??
    ttsOnnxProfile ??
    ttsLocalProfile ??
    ttsCloudProfile ??
    null;

  const sttLocalProfile = profiles.find((p) => p.profile_id === 'stt_local_default') ?? null;
  const sttGroqProfile = profiles.find((p) => p.profile_id === 'stt_groq_default') ?? null;
  const sttByokProfile = profiles.find((p) => p.profile_id === 'stt_gemini_default') ?? null;
  const activeSttProfile =
    profiles.find(
      (p) =>
        p.capability === 'stt' &&
        (p.extra_config as { stt_active?: boolean } | undefined)?.stt_active !== false,
    ) ??
    sttGroqProfile ??
    sttLocalProfile ??
    sttByokProfile ??
    null;

  const parseSttLanguage = (raw: unknown): SttLanguageOption =>
    raw === 'auto' || raw === 'en' || raw === 'ja' || raw === 'vi' ? raw : 'vi';

  const [sttMode, setSttMode] = useState<AIAccessMode>(activeSttProfile?.access_mode ?? 'byok_direct');
  const [sttModelSize, setSttModelSize] = useState<'tiny' | 'base' | 'small'>(
    ((sttLocalProfile?.model_id as 'tiny' | 'base' | 'small' | undefined) ?? 'small'),
  );
  const [sttDevice, setSttDevice] = useState<'auto' | 'cpu' | 'cuda'>(
    ((sttLocalProfile?.extra_config as { device?: 'auto' | 'cpu' | 'cuda' } | undefined)?.device ??
      'auto'),
  );
  const [sttLanguage, setSttLanguage] = useState<SttLanguageOption>(
    parseSttLanguage((activeSttProfile?.extra_config as { stt_language?: unknown } | undefined)?.stt_language),
  );

  useEffect(() => {
    if (activeSttProfile) {
      setSttMode(activeSttProfile.access_mode);
      const savedLang = (activeSttProfile.extra_config as { stt_language?: unknown } | undefined)
        ?.stt_language;
      if (savedLang === 'vi' || savedLang === 'auto' || savedLang === 'en' || savedLang === 'ja') {
        setSttLanguage(savedLang);
      }
    }
    if (sttLocalProfile) {
      const m = sttLocalProfile.model_id;
      if (m === 'tiny' || m === 'base' || m === 'small') {
        setSttModelSize(m);
      }
      const dev = (sttLocalProfile.extra_config as { device?: string } | undefined)?.device;
      if (dev === 'auto' || dev === 'cpu' || dev === 'cuda') {
        setSttDevice(dev);
      }
    }
  }, [activeSttProfile, sttLocalProfile]);

  const initialBrain: LlmBrainProvider =
    activeLlmProfile?.provider === 'groq' ||
    activeLlmProfile?.provider === 'openrouter' ||
    activeLlmProfile?.provider === 'ollama'
      ? activeLlmProfile.provider
      : 'gemini';

  const [selectedProvider, setSelectedProvider] = useState<LlmBrainProvider>(initialBrain);
  const currentPreset = BRAIN_PRESETS[selectedProvider];
  const selectedBrainProfile =
    llmProfiles.find((p) => p.profile_id === currentPreset.profileId) ??
    llmProfiles.find((p) => p.provider === selectedProvider) ??
    null;

  const [selectedMode, setSelectedMode] = useState<AIAccessMode>(currentPreset.accessMode);
  const [selectedModel, setSelectedModel] = useState<string>(
    selectedBrainProfile?.model_id ?? currentPreset.defaultModel,
  );
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string>(
    selectedBrainProfile?.base_url ?? currentPreset.defaultBaseUrl,
  );
  const [disclosureAccepted, setDisclosureAccepted] = useState<boolean>(
    selectedBrainProfile?.disclosure_accepted ?? false,
  );
  const [apiKeyInput, setApiKeyInput] = useState<string>('');

  const availableBrainModels =
    supportedModels[selectedProvider] ?? [currentPreset.defaultModel];

  // TTS capability state (independent from LLM per ADR-014)
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(
    Boolean((activeTtsProfile?.extra_config as { tts_enabled?: boolean } | undefined)?.tts_enabled),
  );
  const [ttsMode, setTtsMode] = useState<AIAccessMode>(
    activeTtsProfile?.access_mode === 'byok_direct' ? 'byok_direct' : 'local',
  );
  const [localTtsEngine, setLocalTtsEngine] = useState<'onnx_sbv2' | 'gpt_sovits'>(
    activeTtsProfile?.provider === 'onnx_sbv2' ? 'onnx_sbv2' : 'gpt_sovits',
  );
  const [ttsLocalUrl, setTtsLocalUrl] = useState<string>(
    ttsLocalProfile?.base_url ?? 'http://127.0.0.1:9880',
  );
  const [ttsRefAudioPath, setTtsRefAudioPath] = useState<string>(
    String(
      (ttsLocalProfile?.extra_config as { ref_audio_path?: string } | undefined)?.ref_audio_path ??
        '',
    ),
  );
  const [ttsPromptText, setTtsPromptText] = useState<string>(
    String(
      (ttsLocalProfile?.extra_config as { prompt_text?: string } | undefined)?.prompt_text ?? '',
    ),
  );
  const [ttsCloudProvider, setTtsCloudProvider] = useState<'openai_tts' | 'fish_audio' | 'gemini_tts'>(
    (ttsCloudProfile?.provider as 'openai_tts' | 'fish_audio' | 'gemini_tts') ?? 'openai_tts',
  );
  const [ttsDisclosureAccepted, setTtsDisclosureAccepted] = useState<boolean>(
    ttsCloudProfile?.disclosure_accepted ?? false,
  );
  const [ttsApiKeyInput, setTtsApiKeyInput] = useState<string>('');

  const activeLlmProvider = activeLlmProfile?.provider;
  useEffect(() => {
    if (activeLlmProvider) {
      const nextProv: LlmBrainProvider =
        activeLlmProvider === 'groq' ||
        activeLlmProvider === 'openrouter' ||
        activeLlmProvider === 'ollama'
          ? activeLlmProvider
          : 'gemini';
      setSelectedProvider(nextProv);
      setSelectedMode(BRAIN_PRESETS[nextProv].accessMode);
    }
  }, [activeLlmProvider]);

  useEffect(() => {
    const preset = BRAIN_PRESETS[selectedProvider];
    setSelectedMode(preset.accessMode);
    setSelectedModel(selectedBrainProfile?.model_id ?? preset.defaultModel);
    setSelectedBaseUrl(selectedBrainProfile?.base_url ?? preset.defaultBaseUrl);
    setDisclosureAccepted(selectedBrainProfile?.disclosure_accepted ?? false);
  }, [
    selectedProvider,
    selectedBrainProfile?.profile_id,
    selectedBrainProfile?.model_id,
    selectedBrainProfile?.base_url,
    selectedBrainProfile?.disclosure_accepted,
  ]);

  useEffect(() => {
    if (activeTtsProfile) {
      setTtsEnabled(
        Boolean(
          (activeTtsProfile.extra_config as { tts_enabled?: boolean } | undefined)?.tts_enabled,
        ),
      );
      setTtsMode(activeTtsProfile.access_mode === 'byok_direct' ? 'byok_direct' : 'local');
      if (activeTtsProfile.provider === 'onnx_sbv2') {
        setLocalTtsEngine('onnx_sbv2');
      } else if (activeTtsProfile.provider === 'gpt_sovits') {
        setLocalTtsEngine('gpt_sovits');
      }
    }
    if (ttsLocalProfile) {
      setTtsLocalUrl(ttsLocalProfile.base_url);
      const localExtra = ttsLocalProfile.extra_config as
        | { ref_audio_path?: string; prompt_text?: string }
        | undefined;
      setTtsRefAudioPath(String(localExtra?.ref_audio_path ?? ''));
      setTtsPromptText(String(localExtra?.prompt_text ?? ''));
    }
    if (ttsCloudProfile) {
      setTtsCloudProvider(
        ttsCloudProfile.provider as 'openai_tts' | 'fish_audio' | 'gemini_tts',
      );
      setTtsDisclosureAccepted(ttsCloudProfile.disclosure_accepted);
    }
  }, [activeTtsProfile, ttsLocalProfile, ttsCloudProfile]);

  const currentStatus: ProviderProfileStatus = selectedBrainProfile?.status ?? 'missing';
  const statusInfo = STATUS_LABELS[currentStatus];
  const hasCredential = selectedBrainProfile?.has_credential ?? false;
  const profileId = selectedBrainProfile?.profile_id ?? currentPreset.profileId;
  const isLocalOllama = selectedProvider === 'ollama';

  const canSubmit =
    !isSubmitting &&
    (isLocalOllama
      ? selectedModel.trim().length > 0
      : vaultAvailable &&
        selectedMode === 'byok_direct' &&
        (apiKeyInput.trim().length > 0 ? disclosureAccepted : hasCredential));

  const handleSelectBrain = (brain: LlmBrainProvider) => {
    setSelectedProvider(brain);
    setApiKeyInput('');
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void onSaveAndTest({
      profileId,
      provider: selectedProvider,
      accessMode: isLocalOllama ? 'local' : 'byok_direct',
      baseUrl: selectedBaseUrl,
      modelId: selectedModel,
      apiKey: isLocalOllama ? '' : apiKeyInput,
      disclosureAccepted: isLocalOllama ? true : disclosureAccepted,
    }).then((ok) => {
      if (ok) {
        setApiKeyInput('');
      }
    });
  };

  const handleDelete = () => {
    void onDeleteCredential(profileId).then((ok) => {
      if (ok) {
        setApiKeyInput('');
      }
    });
  };

  return (
    <section className="dock-panel-overlay settings-byok-panel" aria-label="Cài đặt AI Provider">
      <div className="settings-header-row">
        <div>
          <span className="panel-eyebrow">Milestone M1 · Task 1.1 · BYOK & Credential Vault</span>
          <h2 className="panel-heading">Cài đặt AI Provider</h2>
        </div>
        <button type="button" className="overlay-btn" onClick={onBackToStage}>
          Quay lại Sân khấu
        </button>
      </div>

      {!vaultAvailable && (
        <div className="settings-alert settings-alert-error" role="alert">
          <strong>Windows Credential Vault không khả dụng:</strong>{' '}
          {vaultError ?? 'Không thể truy cập kho lưu khóa hệ điều hành (từ chối lưu plaintext).'}
        </div>
      )}

      <div className="settings-section">
        <div className="settings-section-head">
          <h3 className="settings-section-title">Chế độ kết nối AI (Access Mode · LLM)</h3>
          <span className="capability-tag">LLM · BYOK Direct</span>
        </div>
        <div className="access-mode-grid" role="radiogroup" aria-label="Bộ chọn chế độ Access Mode">
          {accessModes.map((descriptor) => {
            const isSelected = selectedMode === descriptor.mode;
            const isDisabled = descriptor.status === 'disabled';
            const isPlanned = descriptor.status === 'opt_in_planned';
            const badgeText =
              descriptor.status === 'available'
                ? 'Đang hoạt động'
                : isPlanned
                  ? 'Local TTS & STT sẵn sàng'
                  : 'Tương lai · Chưa mở';
            const descriptionText =
              descriptor.mode === 'local' && descriptor.description.includes('Task 1.4')
                ? 'Đã hỗ trợ Local TTS (ONNX giọng nhúng / GPT-SoVITS) và Local STT (faster-whisper) ở các mục bên dưới.'
                : descriptor.description;

            return (
              <button
                key={descriptor.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={isDisabled}
                className={`access-mode-card ${isSelected ? 'active' : ''} ${
                  isDisabled ? 'locked' : ''
                } ${isPlanned ? 'planned' : ''}`}
                onClick={() => {
                  if (!isDisabled) {
                    setSelectedMode(descriptor.mode);
                  }
                }}
              >
                <div className="access-mode-top">
                  <span className="access-mode-label">{descriptor.label}</span>
                  <span className="access-mode-badge">{badgeText}</span>
                </div>
                <p className="access-mode-desc">{descriptionText}</p>
              </button>
            );
          })}
        </div>

        {selectedMode === 'local' && (
          <div className="settings-alert settings-alert-info" role="status">
            <strong>Local AI đã sẵn sàng:</strong> Bạn có thể chọn{' '}
            <strong>Ollama Local (RTX 4050)</strong> cho bộ não LLM bên dưới, hoặc dùng Local TTS
            / Local STT offline hoàn toàn trên máy.
          </div>
        )}
      </div>

      <form className="settings-section settings-byok-form" onSubmit={handleSubmit}>
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">Cấu hình Bộ não AI ({currentPreset.label})</h3>
            <p className="settings-section-subtitle">
              {isLocalOllama
                ? 'Chạy trực tiếp qua Ollama loopback (127.0.0.1:11434) — không cần API Key.'
                : 'Khóa API được mã hóa bởi Windows Credential Manager, không lưu vào SQLite hay trình duyệt.'}
            </p>
          </div>
          <div className="settings-badges-group">
            <span className="capability-tag">
              LLM · {isLocalOllama ? 'Local' : 'BYOK Direct'}
            </span>
            <span className={`status-pill ${statusInfo.tone}`} data-testid="provider-status-badge">
              {isLoading ? 'Đang tải...' : statusInfo.label}
            </span>
          </div>
        </div>

        <div className="access-mode-grid" role="radiogroup" aria-label="Chọn bộ não AI (LLM)">
          {(Object.keys(BRAIN_PRESETS) as LlmBrainProvider[]).map((brainKey) => {
            const preset = BRAIN_PRESETS[brainKey];
            const isSelected = selectedProvider === brainKey;
            return (
              <button
                key={brainKey}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={`access-mode-card ${isSelected ? 'active' : ''}`}
                onClick={() => handleSelectBrain(brainKey)}
              >
                <div className="access-mode-top">
                  <span className="access-mode-label">{preset.label}</span>
                  <span className="access-mode-badge">{preset.badge}</span>
                </div>
                <p className="access-mode-desc">{preset.description}</p>
              </button>
            );
          })}
        </div>

        <div className="settings-fields-row">
          <label className="settings-field">
            <span className="settings-field-label">Nhà cung cấp (Provider)</span>
            <select
              className="settings-select"
              value={selectedProvider}
              onChange={(e) => handleSelectBrain(e.target.value as LlmBrainProvider)}
            >
              <option value="groq">Groq (Siêu nhanh · Miễn phí)</option>
              <option value="ollama">Ollama Local (127.0.0.1)</option>
              <option value="openrouter">OpenRouter (Free Tier)</option>
              <option value="gemini">Google Gemini</option>
            </select>
          </label>

          <label className="settings-field">
            <span className="settings-field-label">Mô hình mặc định (Model · chọn hoặc gõ tay)</span>
            <input
              type="text"
              list={selectedProvider === 'gemini' ? 'gemini-models-list' : 'llm-models-list'}
              className="settings-input"
              aria-label="Mô hình mặc định"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              placeholder={currentPreset.defaultModel}
            />
            <datalist id={selectedProvider === 'gemini' ? 'gemini-models-list' : 'llm-models-list'}>
              {availableBrainModels.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>
        </div>

        {isLocalOllama ? (
          <label className="settings-field">
            <span className="settings-field-label">Ollama Loopback URL</span>
            <input
              type="url"
              className="settings-input"
              aria-label="Ollama Loopback URL"
              value={selectedBaseUrl}
              onChange={(e) => setSelectedBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:11434/v1"
            />
          </label>
        ) : (
          <>
            <div className="disclosure-box">
              <div className="disclosure-title">Minh bạch dữ liệu &amp; chi phí (ADR-012)</div>
              <p className="disclosure-text">
                Khi sử dụng BYOK Direct, ngữ cảnh hội thoại của bạn được gửi trực tiếp từ máy tính
                tới <strong>{currentPreset.label}</strong> qua kết nối HTTPS. Bạn tự quản lý quota
                và chi phí trên tài khoản của mình.
              </p>
              {currentPreset.keyUrl && currentPreset.keyLabel && (
                <a
                  className="disclosure-link"
                  href={currentPreset.keyUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {currentPreset.keyLabel}
                </a>
              )}
              <label className="disclosure-checkbox-row">
                <input
                  type="checkbox"
                  checked={disclosureAccepted}
                  onChange={(e) => setDisclosureAccepted(e.target.checked)}
                />
                <span>
                  Tôi đã đọc và đồng ý gửi ngữ cảnh hội thoại trực tiếp tới{' '}
                  {currentPreset.label} bằng API key cá nhân.
                </span>
              </label>
            </div>

            <label className="settings-field">
              <span className="settings-field-label">
                {currentPreset.label} API Key{' '}
                {hasCredential
                  ? '(Đã lưu trong Windows Vault — nhập mới để thay thế)'
                  : '(Bắt buộc)'}
              </span>
              <input
                type="password"
                className="settings-input"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  hasCredential
                    ? '•••••••••••••••••••••••• (đã lưu an toàn trong Vault)'
                    : currentPreset.keyPlaceholder
                }
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
              />
            </label>
          </>
        )}

        {feedback && (
          <div
            className={`settings-alert settings-alert-${feedback.kind}`}
            role="status"
            aria-live="polite"
          >
            {feedback.message}
          </div>
        )}

        <div className="settings-actions-row">
          <button type="submit" className="settings-primary-btn" disabled={!canSubmit}>
            {isSubmitting
              ? 'Đang kiểm tra...'
              : isLocalOllama
                ? 'Lưu & Kiểm tra Ollama Local'
                : 'Lưu & Kiểm tra kết nối'}
          </button>
          {(isLocalOllama || hasCredential) && onSaveModelOnly && (
            <button
              type="button"
              className="overlay-btn"
              disabled={(!isLocalOllama && !vaultAvailable) || isSubmitting || !selectedModel.trim()}
              onClick={() => {
                void onSaveModelOnly({
                  profileId,
                  provider: selectedProvider,
                  accessMode: isLocalOllama ? 'local' : 'byok_direct',
                  baseUrl: selectedBaseUrl,
                  modelId: selectedModel,
                  disclosureAccepted: isLocalOllama ? true : disclosureAccepted,
                });
              }}
            >
              Lưu Model
            </button>
          )}
          {(isLocalOllama || hasCredential) && onRefreshModels && (
            <button
              type="button"
              className="overlay-btn"
              disabled={(!isLocalOllama && !vaultAvailable) || isSubmitting}
              onClick={() => {
                void onRefreshModels(profileId, selectedProvider);
              }}
            >
              Làm mới danh sách model
            </button>
          )}
          {!isLocalOllama && (
            <button
              type="button"
              className="settings-danger-btn"
              disabled={!hasCredential || isSubmitting || !vaultAvailable}
              onClick={handleDelete}
            >
              Xóa API Key
            </button>
          )}
        </div>
      </form>

      {onSaveAndTestTtsLocal && onSaveAndTestTtsCloud && (
        <div className="settings-section" aria-label="Cấu hình Giọng nói TTS">
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">Cấu hình Giọng nói (TTS · Tiếng Nhật ja-JP)</h3>
              <p className="settings-section-subtitle">
                Chỉ đọc thoại tiếng Nhật của Miku (ADR-003). Có thể phối trộn độc lập với LLM BYOK.
              </p>
            </div>
            <label className="disclosure-checkbox-row">
              <input
                type="checkbox"
                checked={ttsEnabled}
                onChange={(e) => setTtsEnabled(e.target.checked)}
              />
              <span>Bật giọng nói tiếng Nhật (TTS)</span>
            </label>
          </div>

          <div className="access-mode-grid" role="radiogroup" aria-label="Chế độ kết nối TTS">
            {ttsAccessModes.map((descriptor) => {
              const isSelected = ttsMode === descriptor.mode;
              const isDisabled = descriptor.status === 'disabled';
              return (
                <button
                  key={`tts-${descriptor.mode}`}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={isDisabled}
                  className={`access-mode-card ${isSelected ? 'active' : ''} ${
                    isDisabled ? 'locked' : ''
                  }`}
                  onClick={() => {
                    if (!isDisabled) {
                      setTtsMode(descriptor.mode);
                    }
                  }}
                >
                  <div className="access-mode-top">
                    <span className="access-mode-label">{descriptor.label}</span>
                    <span className="access-mode-badge">
                      {descriptor.status === 'available' ? 'Sẵn sàng' : 'Tương lai · Chưa mở'}
                    </span>
                  </div>
                  <p className="access-mode-desc">{descriptor.description}</p>
                </button>
              );
            })}
          </div>

          {ttsMode === 'local' ? (
            <div className="settings-byok-form">
              <div
                className="access-mode-grid"
                role="radiogroup"
                aria-label="Chọn động cơ Local TTS"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={localTtsEngine === 'onnx_sbv2'}
                  className={`access-mode-card ${localTtsEngine === 'onnx_sbv2' ? 'active' : ''}`}
                  onClick={() => setLocalTtsEngine('onnx_sbv2')}
                >
                  <div className="access-mode-top">
                    <span className="access-mode-label">
                      Character Pack ONNX (Style-Bert-VITS2 · Khuyên dùng, 0 cài server)
                    </span>
                    <span className="access-mode-badge">
                      {ttsOnnxProfile?.status === 'configured' ? 'Sẵn sàng' : 'Opt-in'}
                    </span>
                  </div>
                  <p className="access-mode-desc">
                    Đọc trực tiếp voice.onnx trong thư mục nhân vật bằng DirectML/CPU, tự đổi sắc thái theo cảm xúc.
                  </p>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={localTtsEngine === 'gpt_sovits'}
                  className={`access-mode-card ${localTtsEngine === 'gpt_sovits' ? 'active' : ''}`}
                  onClick={() => setLocalTtsEngine('gpt_sovits')}
                >
                  <div className="access-mode-top">
                    <span className="access-mode-label">GPT-SoVITS Server (Local HTTP)</span>
                    <span className="access-mode-badge">Loopback</span>
                  </div>
                  <p className="access-mode-desc">
                    Kết nối tới server GPT-SoVITS cục bộ qua http://127.0.0.1:9880.
                  </p>
                </button>
              </div>

              {localTtsEngine === 'onnx_sbv2' ? (
                <div className="settings-byok-form">
                  <div className="settings-field">
                    <span className="settings-field-label">Đường dẫn Voice Pack chuẩn</span>
                    <code className="settings-input">
                      {`characters/${characterId}/voice/voice.onnx`}
                    </code>
                  </div>
                  <div className="settings-actions-row">
                    <button
                      type="button"
                      className="settings-primary-btn"
                      disabled={isSubmitting || !onSaveAndTestTtsOnnx}
                      onClick={() => {
                        void onSaveAndTestTtsOnnx?.({ ttsEnabled, characterId });
                      }}
                    >
                      {isSubmitting ? 'Đang kiểm tra…' : 'Kiểm tra Voice Pack ONNX'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <label className="settings-field">
                    <span className="settings-field-label">Local GPT-SoVITS URL (chỉ loopback)</span>
                    <input
                      type="text"
                      className="settings-input"
                      value={ttsLocalUrl}
                      onChange={(e) => setTtsLocalUrl(e.target.value)}
                      placeholder="http://127.0.0.1:9880"
                    />
                  </label>
                  <div className="settings-fields-row">
                    <label className="settings-field">
                      <span className="settings-field-label">Đường dẫn file mẫu (.wav) trên máy</span>
                      <input
                        type="text"
                        className="settings-input"
                        value={ttsRefAudioPath}
                        onChange={(e) => setTtsRefAudioPath(e.target.value)}
                        placeholder="D:\voices\miku_ref.wav"
                      />
                    </label>
                    <label className="settings-field">
                      <span className="settings-field-label">Câu thoại mẫu tiếng Nhật (prompt_text)</span>
                      <input
                        type="text"
                        className="settings-input"
                        value={ttsPromptText}
                        onChange={(e) => setTtsPromptText(e.target.value)}
                        placeholder="こんにちは、中野三玖です。"
                      />
                    </label>
                  </div>
                  <div className="settings-actions-row">
                    <button
                      type="button"
                      className="settings-primary-btn"
                      disabled={isSubmitting}
                      onClick={() => {
                        void onSaveAndTestTtsLocal({
                          ttsEnabled,
                          baseUrl: ttsLocalUrl,
                          refAudioPath: ttsRefAudioPath,
                          promptText: ttsPromptText,
                        });
                      }}
                    >
                      Lưu &amp; Kiểm tra kết nối Local TTS
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="settings-byok-form">
              <label className="settings-field">
                <span className="settings-field-label">Nhà cung cấp Cloud TTS</span>
                <select
                  className="settings-select"
                  value={ttsCloudProvider}
                  onChange={(e) =>
                    setTtsCloudProvider(
                      e.target.value as 'openai_tts' | 'fish_audio' | 'gemini_tts',
                    )
                  }
                >
                  <option value="openai_tts">OpenAI TTS (tts-1 / gpt-4o-mini-tts)</option>
                  <option value="fish_audio">Fish Audio TTS</option>
                  <option value="gemini_tts">Google Gemini TTS</option>
                </select>
              </label>
              <label className="disclosure-checkbox-row">
                <input
                  type="checkbox"
                  checked={ttsDisclosureAccepted}
                  onChange={(e) => setTtsDisclosureAccepted(e.target.checked)}
                />
                <span>
                  Tôi đồng ý gửi văn bản tiếng Nhật tới Cloud TTS bằng API key riêng (lưu trong Windows Vault).
                </span>
              </label>
              <label className="settings-field">
                <span className="settings-field-label">Cloud TTS API Key</span>
                <input
                  type="password"
                  className="settings-input"
                  autoComplete="off"
                  spellCheck={false}
                  value={ttsApiKeyInput}
                  onChange={(e) => setTtsApiKeyInput(e.target.value)}
                  placeholder="Nhập Cloud TTS API Key..."
                />
              </label>
              <div className="settings-actions-row">
                <button
                  type="button"
                  className="settings-primary-btn"
                  disabled={
                    isSubmitting ||
                    !vaultAvailable ||
                    (ttsApiKeyInput.trim().length > 0 && !ttsDisclosureAccepted)
                  }
                  onClick={() => {
                    void onSaveAndTestTtsCloud({
                      ttsEnabled,
                      provider: ttsCloudProvider,
                      apiKey: ttsApiKeyInput,
                      disclosureAccepted: ttsDisclosureAccepted,
                    }).then((ok) => {
                      if (ok) {
                        setTtsApiKeyInput('');
                      }
                    });
                  }}
                >
                  Lưu &amp; Kiểm tra Cloud TTS
                </button>
                <button
                  type="button"
                  className="settings-danger-btn"
                  disabled={isSubmitting || !(ttsCloudProfile?.has_credential ?? false)}
                  onClick={() => {
                    void onDeleteCredential('tts_byok_default').then((ok) => {
                      if (ok) {
                        setTtsApiKeyInput('');
                      }
                    });
                  }}
                >
                  Xóa API Key TTS
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {onSaveSttByok && onSaveAndTestSttLocal && sttAccessModes.length > 0 && (
        <div className="settings-section" aria-label="Cấu hình Nhận diện Giọng nói STT">
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">
                Nhận diện Giọng nói (STT · Đa ngôn ngữ Việt/Anh/Nhật)
              </h3>
              <p className="settings-section-subtitle">
                Nếu đang dùng Groq hoặc Gemini cho Bộ não, Micro sẽ tự động dùng chung API Key đã
                lưu (hoặc chạy offline qua Local faster-whisper).
              </p>
            </div>
          </div>

          <div className="access-mode-grid" role="radiogroup" aria-label="Chế độ kết nối STT">
            {sttAccessModes.map((descriptor) => {
              const isSelected = sttMode === descriptor.mode;
              const isDisabled = descriptor.status === 'disabled';
              return (
                <button
                  key={`stt-${descriptor.mode}`}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={isDisabled}
                  className={`access-mode-card ${isSelected ? 'active' : ''} ${
                    isDisabled ? 'locked' : ''
                  }`}
                  onClick={() => {
                    if (!isDisabled) {
                      setSttMode(descriptor.mode);
                    }
                  }}
                >
                  <div className="access-mode-top">
                    <span className="access-mode-label">{descriptor.label}</span>
                    <span className="access-mode-badge">
                      {descriptor.status === 'available' ? 'Sẵn sàng' : 'Tương lai · Chưa mở'}
                    </span>
                  </div>
                  <p className="access-mode-desc">{descriptor.description}</p>
                </button>
              );
            })}
          </div>

          <div className="settings-fields-row">
            <label className="settings-field">
              <span className="settings-field-label">Ngôn ngữ nói ưu tiên (Chống nghe nhầm)</span>
              <select
                className="settings-select"
                aria-label="Ngôn ngữ nói ưu tiên"
                value={sttLanguage}
                onChange={(e) => setSttLanguage(e.target.value as SttLanguageOption)}
              >
                <option value="vi">Tiếng Việt (Khuyên dùng · Chống ảo giác tiếng Anh)</option>
                <option value="auto">Tự động nhận diện (Việt / Anh / Nhật)</option>
                <option value="en">Tiếng Anh (English)</option>
                <option value="ja">Tiếng Nhật (日本語)</option>
              </select>
            </label>
          </div>

          {sttMode === 'local' ? (
            <div className="settings-byok-form">
              <div className="settings-fields-row">
                <label className="settings-field">
                  <span className="settings-field-label">Kích thước Model Whisper</span>
                  <select
                    className="settings-input"
                    aria-label="Kích thước Model Whisper"
                    value={sttModelSize}
                    onChange={(e) => setSttModelSize(e.target.value as 'tiny' | 'base' | 'small')}
                  >
                    <option value="tiny">tiny (siêu nhẹ)</option>
                    <option value="base">base (cân bằng)</option>
                    <option value="small">small (khuyên dùng · chính xác)</option>
                  </select>
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">Thiết bị chạy Local STT</span>
                  <select
                    className="settings-input"
                    aria-label="Thiết bị chạy Local STT"
                    value={sttDevice}
                    onChange={(e) => setSttDevice(e.target.value as 'auto' | 'cpu' | 'cuda')}
                  >
                    <option value="auto">auto (tự chọn)</option>
                    <option value="cpu">cpu (int8)</option>
                    <option value="cuda">cuda (GPU float16)</option>
                  </select>
                </label>
              </div>

              <div className="settings-actions-row">
                <button
                  type="button"
                  className="settings-primary-btn"
                  disabled={isSubmitting}
                  onClick={() => {
                    void onSaveAndTestSttLocal({
                      modelSize: sttModelSize,
                      device: sttDevice,
                      sttLanguage,
                    });
                  }}
                >
                  {isSubmitting ? 'Đang kiểm tra…' : 'Kiểm tra Local STT'}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-byok-form">
              <p className="settings-section-subtitle">
                Dùng chung API Key đã lưu cho LLM (Gemini hoặc Groq Whisper{' '}
                <code>whisper-large-v3-turbo</code> siêu nhanh).
              </p>
              <div className="settings-actions-row">
                <button
                  type="button"
                  className="settings-primary-btn"
                  disabled={isSubmitting}
                  onClick={() => {
                    void onSaveSttByok(sttLanguage);
                  }}
                >
                  {isSubmitting ? 'Đang lưu…' : 'Dùng Gemini Audio STT (BYOK)'}
                </button>
                {onSaveSttGroq && (
                  <button
                    type="button"
                    className="overlay-btn"
                    disabled={isSubmitting}
                    onClick={() => {
                      void onSaveSttGroq(sttLanguage);
                    }}
                  >
                    {isSubmitting ? 'Đang lưu…' : 'Dùng Groq Whisper STT (Siêu nhanh)'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {(onToggleOverlayAutoShow || onResetOverlayGeometry) && (
        <div className="settings-section" aria-label="Sticker Overlay trên màn hình">
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">Sticker Overlay trên màn hình</h3>
              <p className="settings-section-subtitle">
                Kéo thả Sticker tự do mọi góc · Kéo xuống nút ✕ giữa đáy màn hình hoặc chuột phải
                để ẩn · Kéo góc dưới-phải hoặc Ctrl + lăn chuột để đổi kích cỡ.
              </p>
            </div>
          </div>

          <div className="settings-actions-row">
            {onToggleOverlayAutoShow && (
              <label className="disclosure-checkbox-row">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={overlayAutoShowOnMinimize}
                  checked={overlayAutoShowOnMinimize}
                  onChange={(e) => {
                    void onToggleOverlayAutoShow(e.target.checked);
                  }}
                />
                <span>Tự động hiện Sticker Overlay khi thu nhỏ ứng dụng</span>
              </label>
            )}
            {onResetOverlayGeometry && (
              <button
                type="button"
                className="overlay-btn"
                onClick={() => {
                  void onResetOverlayGeometry();
                }}
              >
                Đặt lại vị trí &amp; kích cỡ mặc định
              </button>
            )}
          </div>
        </div>
      )}

      {proactive && (
        <ProactivePanel
          settings={proactive.settings}
          reminders={proactive.reminders}
          events={proactive.events}
          lastEvaluateResult={proactive.lastEvaluateResult}
          isLoading={proactive.isLoading}
          isSaving={proactive.isSaving}
          errorMessage={proactive.errorMessage}
          feedbackMessage={proactive.feedbackMessage}
          onSaveSettings={proactive.saveSettings}
          onCreateReminder={proactive.createReminder}
          onCompleteReminder={proactive.completeReminder}
          onSnoozeReminder={proactive.snoozeReminder}
          onDeleteReminder={proactive.deleteReminder}
          onEvaluateTriggers={proactive.evaluateTriggers}
        />
      )}

      {config && (
        <div className="settings-runtime-footer">
          <span>Output: {config.default_output_language}</span>
          <span>Phụ đề: {config.default_subtitle_languages.join(', ')}</span>
          <span>Sidecar v{config.version}</span>
        </div>
      )}
    </section>
  );
};
