import React, { useEffect, useRef, useState } from 'react';
import type { UseAppUpdaterResult } from '../hooks/useAppUpdater';
import type { UseAudioOutputRouteResult } from '../hooks/useAudioOutputRoute';
import type { UseProactiveResult } from '../hooks/useProactive';
import type {
  LlmBrainProvider,
  ProviderFeedback,
  SaveAndTestParams,
  SaveSttLocalParams,
  SaveTtsOnnxParams,
  SttLanguageOption,
} from '../hooks/useProviderSettings';
import type {
  AccessModeDescriptor,
  AIAccessMode,
  AudioOutputModePref,
  EmotionKey,
  MusicMicDuckModePref,
  OnnxBertStatus,
  OnnxCatalogEntryPublic,
  OnnxInstallStatus,
  OnnxProsodyMode,
  OnnxVoicePackInspection,
  PreviewOnnxVoiceRequest,
  ProviderProfilePublic,
  ProviderProfileStatus,
  PublicConfigResponse,
} from '../lib/types';
import { AppUpdatePanel } from './AppUpdatePanel';
import { FloatingToastBanner } from './FloatingToast';
import {
  IconArrowLeft,
  IconBell,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCpu,
  IconExternalLink,
  IconLayers,
  IconMic,
  IconRefresh,
  IconShield,
  IconSliders,
  IconTrash,
  IconUndo,
} from './Icons';
import { ProactivePanel } from './ProactivePanel';

export type SettingsSubTabId = 'brain' | 'voice' | 'sticker' | 'proactive' | 'updates';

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
  onSaveAndTestTtsOnnx?: (params: SaveTtsOnnxParams) => Promise<boolean>;
  onnxPackInspection?: OnnxVoicePackInspection | null;
  onnxCatalog?: OnnxCatalogEntryPublic[];
  onnxInstallStatus?: OnnxInstallStatus | null;
  onnxBertStatus?: OnnxBertStatus | null;
  isOnnxBusy?: boolean;
  onInspectOnnxVoicePack?: (
    characterId: string,
    voicePackDir?: string | null,
    bertModelDir?: string | null,
    options?: { silent?: boolean },
  ) => Promise<OnnxVoicePackInspection | null>;
  onImportOnnxVoicePack?: (
    characterId: string,
    file: File,
  ) => Promise<OnnxVoicePackInspection | null>;
  onPreviewOnnxVoice?: (payload: PreviewOnnxVoiceRequest) => Promise<Blob | null>;
  onInstallOnnxVoicePack?: (
    characterId: string,
    targetDir?: string | null,
  ) => Promise<OnnxInstallStatus | null>;
  onCancelOnnxInstall?: (characterId: string) => Promise<OnnxInstallStatus | null>;
  onRefreshOnnxBertStatus?: (bertModelDir?: string | null) => Promise<OnnxBertStatus | null>;
  onDownloadOnnxBert?: (targetDir?: string | null) => Promise<OnnxBertStatus | null>;
  onCancelOnnxBertDownload?: () => Promise<OnnxBertStatus | null>;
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
  appUpdater?: UseAppUpdaterResult;
  audioOutput?: UseAudioOutputRouteResult;
  initialTab?: SettingsSubTabId;
  tabNavNonce?: number;
  onBackToStage: () => void;
}

const DEFAULT_PROFILE_ID = 'llm_gemini_default';

interface BrainPreset {
  provider: LlmBrainProvider;
  profileId: string;
  accessMode: AIAccessMode;
  label: string;
  shortName: string;
  defaultModel: string;
  defaultBaseUrl: string;
  keyUrl: string | null;
  keyLinkText: string | null;
  keyPlaceholder: string;
}

const BRAIN_PRESETS: Record<LlmBrainProvider, BrainPreset> = {
  groq: {
    provider: 'groq',
    profileId: 'llm_groq_default',
    accessMode: 'byok_direct',
    label: 'Groq — Miễn phí & Siêu nhanh',
    shortName: 'Groq Cloud',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    keyLinkText: 'Lấy khóa Groq miễn phí',
    keyPlaceholder: 'Nhập khóa API Groq (ví dụ: gsk_...)',
  },
  gemini: {
    provider: 'gemini',
    profileId: 'llm_gemini_default',
    accessMode: 'byok_direct',
    label: 'Google Gemini',
    shortName: 'Gemini Cloud',
    defaultModel: 'gemini-2.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLinkText: 'Google AI Studio',
    keyPlaceholder: 'Nhập khóa API Gemini (ví dụ: AIza...)',
  },
  openrouter: {
    provider: 'openrouter',
    profileId: 'llm_openrouter_default',
    accessMode: 'byok_direct',
    label: 'OpenRouter (Free Tier)',
    shortName: 'OpenRouter',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    keyLinkText: 'Lấy khóa OpenRouter',
    keyPlaceholder: 'Nhập khóa API OpenRouter (ví dụ: sk-or-...)',
  },
  ollama: {
    provider: 'ollama',
    profileId: 'llm_ollama_default',
    accessMode: 'local',
    label: 'Ollama (Chạy trên máy)',
    shortName: 'Local Ollama',
    defaultModel: 'qwen2.5:7b',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    keyUrl: null,
    keyLinkText: null,
    keyPlaceholder: '',
  },
};

const STATUS_LABELS: Record<ProviderProfileStatus, { label: string; tone: string }> = {
  missing: { label: 'Chưa cấu hình', tone: 'status-pill-missing' },
  configured: { label: 'Đã kết nối', tone: 'status-pill-configured' },
  connection_failed: { label: 'Lỗi kết nối', tone: 'status-pill-error' },
  needs_reauth: { label: 'Cần xác thực lại', tone: 'status-pill-warn' },
};

const SUB_TABS: Array<{
  id: SettingsSubTabId;
  label: string;
  subtitle: string;
  icon: React.ReactNode;
}> = [
  {
    id: 'brain',
    label: 'Bộ não AI',
    subtitle: 'Groq · Gemini · Ollama',
    icon: <IconCpu size={16} />,
  },
  {
    id: 'voice',
    label: 'Giọng nói & Micro',
    subtitle: 'Giọng Miku · Ngôn ngữ nói',
    icon: <IconMic size={16} />,
  },
  {
    id: 'sticker',
    label: 'Sticker màn hình',
    subtitle: 'Tự hiện khi thu nhỏ · Cỡ gốc',
    icon: <IconLayers size={16} />,
  },
  {
    id: 'proactive',
    label: 'Lời nhắc & Chủ động',
    subtitle: 'Hẹn giờ · Giờ yên lặng',
    icon: <IconBell size={16} />,
  },
  {
    id: 'updates',
    label: 'Cập nhật ứng dụng',
    subtitle: 'Phiên bản · Kiểm tra bản mới',
    icon: <IconRefresh size={16} />,
  },
];

function inferFrontendProsodyMode(extra: Record<string, unknown>): OnnxProsodyMode {
  if (extra.prosody_mode === 'auto' || extra.prosody_mode === 'custom') {
    return extra.prosody_mode;
  }
  const hasCustomLength =
    typeof extra.length_scale === 'number' && Math.abs(extra.length_scale - 1.0) > 1e-6;
  const hasCustomSdp =
    typeof extra.sdp_ratio === 'number' &&
    Math.abs(extra.sdp_ratio - 0.2) > 1e-6 &&
    Math.abs(extra.sdp_ratio - 0.45) > 1e-6;
  return hasCustomLength || hasCustomSdp ? 'custom' : 'auto';
}

export const ProviderSettingsPanel: React.FC<ProviderSettingsPanelProps> = ({
  profiles,
  supportedModels,
  config,
  vaultAvailable,
  vaultError,
  isLoading,
  isSubmitting,
  feedback,
  onSaveAndTest,
  onSaveAndTestTtsOnnx,
  onnxPackInspection = null,
  onnxCatalog = [],
  onnxInstallStatus = null,
  onnxBertStatus = null,
  isOnnxBusy = false,
  onInspectOnnxVoicePack,
  onImportOnnxVoicePack,
  onPreviewOnnxVoice,
  onInstallOnnxVoicePack,
  onCancelOnnxInstall,
  onRefreshOnnxBertStatus,
  onDownloadOnnxBert,
  onCancelOnnxBertDownload,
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
  appUpdater,
  audioOutput,
  initialTab = 'brain',
  tabNavNonce = 0,
  onBackToStage,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<SettingsSubTabId>(initialTab);
  const [dismissedFeedback, setDismissedFeedback] = useState<ProviderFeedback | null>(null);
  const activeFeedback = feedback && feedback !== dismissedFeedback ? feedback : null;

  useEffect(() => {
    if (tabNavNonce > 0) {
      setActiveSubTab(initialTab);
    }
  }, [initialTab, tabNavNonce]);

  const handleSelectSubTab = (tabId: SettingsSubTabId) => {
    if (tabId !== activeSubTab && feedback) {
      setDismissedFeedback(feedback);
    }
    setActiveSubTab(tabId);
  };

  const llmProfiles = profiles.filter((p) => p.capability === 'llm');
  const activeLlmProfile =
    llmProfiles.find(
      (p) => (p.extra_config as { llm_active?: boolean } | undefined)?.llm_active === true,
    ) ??
    llmProfiles.find((p) => p.profile_id === DEFAULT_PROFILE_ID) ??
    llmProfiles[0] ??
    null;

  const ttsOnnxProfile =
    profiles.find((p) => p.profile_id === 'tts_onnx_default') ??
    profiles.find((p) => p.capability === 'tts' && p.provider === 'onnx_sbv2') ??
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

  const [sttMode, setSttMode] = useState<AIAccessMode>(
    activeSttProfile?.access_mode === 'local' ? 'local' : 'byok_direct',
  );
  const [sttModelSize, setSttModelSize] = useState<'tiny' | 'base' | 'small'>(
    (sttLocalProfile?.model_id as 'tiny' | 'base' | 'small' | undefined) ?? 'small',
  );
  const [sttDevice, setSttDevice] = useState<'auto' | 'cpu' | 'cuda'>(
    (sttLocalProfile?.extra_config as { device?: 'auto' | 'cpu' | 'cuda' } | undefined)?.device ??
      'auto',
  );
  const [sttLanguage, setSttLanguage] = useState<SttLanguageOption>(
    parseSttLanguage(
      (activeSttProfile?.extra_config as { stt_language?: unknown } | undefined)?.stt_language,
    ),
  );

  useEffect(() => {
    if (activeSttProfile) {
      setSttMode(activeSttProfile.access_mode === 'local' ? 'local' : 'byok_direct');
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

  const availableBrainModels = supportedModels[selectedProvider] ?? [currentPreset.defaultModel];

  const [ttsEnabled, setTtsEnabled] = useState<boolean>(
    Boolean((ttsOnnxProfile?.extra_config as { tts_enabled?: boolean } | undefined)?.tts_enabled),
  );
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const onnxExtra = (ttsOnnxProfile?.extra_config as Record<string, unknown> | undefined) ?? {};
  const [onnxVoicePackDir, setOnnxVoicePackDir] = useState<string>(
    typeof onnxExtra.voice_pack_dir === 'string' ? onnxExtra.voice_pack_dir : '',
  );
  const [onnxBertDir, setOnnxBertDir] = useState<string>(
    typeof onnxExtra.bert_model_dir === 'string' ? onnxExtra.bert_model_dir : '',
  );
  const onnxBertDirRef = useRef<string>(onnxBertDir);
  onnxBertDirRef.current = onnxBertDir;
  const [onnxSoulEngineEnabled, setOnnxSoulEngineEnabled] = useState<boolean>(
    typeof onnxExtra.soul_engine_enabled === 'boolean' ? onnxExtra.soul_engine_enabled : true,
  );
  const [onnxEmotionProsodyEnabled, setOnnxEmotionProsodyEnabled] = useState<boolean>(
    typeof onnxExtra.emotion_prosody_enabled === 'boolean'
      ? onnxExtra.emotion_prosody_enabled
      : true,
  );
  const [onnxProsodyMode, setOnnxProsodyMode] = useState<OnnxProsodyMode>(() =>
    inferFrontendProsodyMode(onnxExtra),
  );
  const [onnxLengthScale, setOnnxLengthScale] = useState<number>(
    typeof onnxExtra.length_scale === 'number' ? onnxExtra.length_scale : 1.0,
  );
  const [onnxSdpRatio, setOnnxSdpRatio] = useState<number>(
    typeof onnxExtra.sdp_ratio === 'number' ? onnxExtra.sdp_ratio : 0.45,
  );
  const [lastImportedOnnxOk, setLastImportedOnnxOk] = useState<boolean>(false);
  const [onnxAdvancedOpen, setOnnxAdvancedOpen] = useState<boolean>(false);
  const [isAutoInspecting, setIsAutoInspecting] = useState<boolean>(false);
  const lastAutoInspectKeyRef = useRef<string | null>(null);
  const [onnxPreviewEmotion, setOnnxPreviewEmotion] = useState<EmotionKey>('happy');
  const [onnxPreviewText, setOnnxPreviewText] = useState<string>(
    'こんにちは！今日も一緒に頑張ろうね！',
  );
  const onnxArchiveInputRef = useRef<HTMLInputElement | null>(null);

  const stopPreviewAudio = () => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setIsPreviewPlaying(false);
  };

  useEffect(() => {
    return () => {
      stopPreviewAudio();
    };
  }, []);

  const handlePreviewOnnxVoice = async () => {
    if (isPreviewPlaying) {
      stopPreviewAudio();
      return;
    }
    if (!onPreviewOnnxVoice) {
      return;
    }
    const blob = await onPreviewOnnxVoice({
      character_id: characterId,
      voice_pack_dir: onnxVoicePackDir.trim() || null,
      bert_model_dir: onnxBertDir.trim() || null,
      soul_engine_enabled: onnxSoulEngineEnabled,
      text: onnxPreviewText.trim() || 'こんにちは！今日も一緒に頑張ろうね！',
      emotion: onnxPreviewEmotion,
      intensity: 0.8,
      prosody_mode: onnxProsodyMode,
      ...(onnxProsodyMode === 'custom'
        ? {
            length_scale: onnxLengthScale,
            sdp_ratio: onnxSdpRatio,
          }
        : {}),
      emotion_prosody_enabled: onnxEmotionProsodyEnabled,
    });
    if (!blob) {
      return;
    }
    stopPreviewAudio();
    const objectUrl = URL.createObjectURL(blob);
    previewUrlRef.current = objectUrl;
    const audio = new Audio(objectUrl);
    previewAudioRef.current = audio;
    audio.onended = () => stopPreviewAudio();
    audio.onerror = () => stopPreviewAudio();
    setIsPreviewPlaying(true);
    try {
      await audio.play();
    } catch {
      stopPreviewAudio();
    }
  };

  const handleSaveOnnxSettings = async () => {
    if (!onSaveAndTestTtsOnnx) {
      return;
    }
    const trimmedDir = onnxVoicePackDir.trim();
    const trimmedBertDir = onnxBertDir.trim();
    const isUntouchedDefault =
      !ttsOnnxProfile &&
      onnxProsodyMode === 'auto' &&
      !trimmedDir &&
      !trimmedBertDir &&
      onnxEmotionProsodyEnabled === true &&
      onnxSoulEngineEnabled === true;
    if (isUntouchedDefault) {
      await onSaveAndTestTtsOnnx({ ttsEnabled, characterId });
      return;
    }
    if (onnxProsodyMode === 'auto') {
      await onSaveAndTestTtsOnnx({
        ttsEnabled,
        characterId,
        voicePackDir: trimmedDir,
        bertModelDir: trimmedBertDir,
        soulEngineEnabled: onnxSoulEngineEnabled,
        emotionProsodyEnabled: onnxEmotionProsodyEnabled,
        prosodyMode: 'auto',
      });
      return;
    }
    await onSaveAndTestTtsOnnx({
      ttsEnabled,
      characterId,
      voicePackDir: trimmedDir,
      bertModelDir: trimmedBertDir,
      soulEngineEnabled: onnxSoulEngineEnabled,
      emotionProsodyEnabled: onnxEmotionProsodyEnabled,
      prosodyMode: 'custom',
      lengthScale: onnxLengthScale,
      sdpRatio: onnxSdpRatio,
    });
  };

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
    if (ttsOnnxProfile) {
      const nextOnnxExtra = (ttsOnnxProfile.extra_config ?? {}) as Record<string, unknown>;
      setTtsEnabled(Boolean(nextOnnxExtra.tts_enabled));
      setOnnxVoicePackDir(String(nextOnnxExtra.voice_pack_dir ?? ''));
      setOnnxBertDir(String(nextOnnxExtra.bert_model_dir ?? ''));
      setOnnxSoulEngineEnabled(nextOnnxExtra.soul_engine_enabled !== false);
      setOnnxEmotionProsodyEnabled(nextOnnxExtra.emotion_prosody_enabled !== false);
      setOnnxProsodyMode(inferFrontendProsodyMode(nextOnnxExtra));
      setOnnxLengthScale(
        typeof nextOnnxExtra.length_scale === 'number' ? nextOnnxExtra.length_scale : 1.0,
      );
      setOnnxSdpRatio(
        typeof nextOnnxExtra.sdp_ratio === 'number' ? nextOnnxExtra.sdp_ratio : 0.45,
      );
    }
  }, [ttsOnnxProfile]);

  useEffect(() => {
    if (activeSubTab === 'voice' && onRefreshOnnxBertStatus) {
      void onRefreshOnnxBertStatus(onnxBertDirRef.current.trim() || null);
    }
  }, [activeSubTab, onRefreshOnnxBertStatus]);

  const savedVoicePackDir =
    typeof onnxExtra.voice_pack_dir === 'string' ? onnxExtra.voice_pack_dir.trim() : '';
  const savedBertDir =
    typeof onnxExtra.bert_model_dir === 'string' ? onnxExtra.bert_model_dir.trim() : '';
  const inspectedCharacterId = onnxPackInspection?.character_id ?? null;

  useEffect(() => {
    if (activeSubTab !== 'voice' || !onInspectOnnxVoicePack) {
      return;
    }
    const autoInspectKey = `${characterId}|${savedVoicePackDir}|${savedBertDir}`;
    if (lastAutoInspectKeyRef.current === null && inspectedCharacterId === characterId) {
      lastAutoInspectKeyRef.current = autoInspectKey;
      return;
    }
    if (lastAutoInspectKeyRef.current === autoInspectKey) {
      return;
    }
    lastAutoInspectKeyRef.current = autoInspectKey;
    let cancelled = false;
    setIsAutoInspecting(true);
    void Promise.resolve(
      onInspectOnnxVoicePack(
        characterId,
        savedVoicePackDir || null,
        savedBertDir || null,
        { silent: true },
      ),
    )
      .catch(() => {
        // Keep silent auto-inspect non-fatal and always clear the checking badge.
      })
      .finally(() => {
        if (!cancelled) {
          setIsAutoInspecting(false);
        }
      });
    return () => {
      cancelled = true;
      setIsAutoInspecting(false);
    };
  }, [
    activeSubTab,
    characterId,
    savedVoicePackDir,
    savedBertDir,
    inspectedCharacterId,
    onInspectOnnxVoicePack,
  ]);

  const activeOnnxPackInspection =
    onnxPackInspection?.character_id === characterId ? onnxPackInspection : null;

  const hasCustomAdvancedOnnx =
    onnxProsodyMode === 'custom' ||
    onnxVoicePackDir.trim().length > 0 ||
    onnxBertDir.trim().length > 0 ||
    !onnxEmotionProsodyEnabled;

  const onnxPackStatusLabel = activeOnnxPackInspection
    ? activeOnnxPackInspection.ready
      ? 'Sẵn sàng'
      : activeOnnxPackInspection.source_kind === 'missing'
        ? 'Cần cài gói giọng'
        : 'Cần bổ sung'
    : isAutoInspecting
      ? 'Đang kiểm tra…'
      : 'Chưa kiểm tra';

  const onnxPackSummaryText = activeOnnxPackInspection?.ready
    ? activeOnnxPackInspection.pack_folder_name &&
      activeOnnxPackInspection.available_styles.length > 0
      ? `Gói "${activeOnnxPackInspection.pack_folder_name}" đã sẵn sàng (${activeOnnxPackInspection.available_styles.length} sắc thái cảm xúc).`
      : activeOnnxPackInspection.pack_folder_name
        ? `Gói "${activeOnnxPackInspection.pack_folder_name}" đã sẵn sàng sử dụng.`
        : activeOnnxPackInspection.available_styles.length > 0
          ? `Gói giọng đã sẵn sàng (${activeOnnxPackInspection.available_styles.length} sắc thái cảm xúc).`
          : 'Gói giọng đã sẵn sàng sử dụng.'
    : !activeOnnxPackInspection || activeOnnxPackInspection.source_kind === 'missing'
      ? 'Chọn tệp gói giọng (.zip / .aicvoice) hoặc tải gói mặc định bên dưới.'
      : 'Gói giọng đang thiếu thành phần cần thiết — hãy nhập lại tệp gói chuẩn hoặc mở Tùy chỉnh nâng cao để xem chi tiết.';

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

  const handleSelectSourceMode = (mode: 'byok_direct' | 'local') => {
    if (mode === 'local') {
      handleSelectBrain('ollama');
      return;
    }
    if (selectedProvider === 'ollama') {
      handleSelectBrain('groq');
    } else {
      setSelectedMode('byok_direct');
    }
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

  const statusChipLabel = isLoading
    ? 'Đang tải…'
    : currentStatus === 'configured'
      ? currentPreset.shortName
      : statusInfo.label;

  return (
    <section className="dock-panel-overlay settings-byok-panel" aria-label="Cài đặt ứng dụng">
      <div className="settings-header-row">
        <div>
          <h2 className="panel-heading">Cài đặt ứng dụng</h2>
          <p className="settings-section-subtitle">
            Tùy chỉnh bộ não AI, giọng nói, Sticker màn hình và lời nhắc
          </p>
        </div>
        <button type="button" className="overlay-btn-secondary" onClick={onBackToStage}>
          <IconArrowLeft size={14} />
          <span>Quay lại Sân khấu</span>
        </button>
      </div>

      {!vaultAvailable && (
        <div className="settings-alert settings-alert-error" role="alert">
          <strong>Windows Credential Manager không khả dụng:</strong>{' '}
          {vaultError ?? 'Không thể truy cập kho lưu khóa hệ điều hành (từ chối lưu plaintext).'}
        </div>
      )}

      <div className="settings-shell">
        <aside className="settings-sidebar" aria-label="Danh mục cài đặt">
          <div className="settings-nav-list" role="tablist" aria-label="Nhóm cài đặt">
            {SUB_TABS.map((tab) => {
              const isActive = activeSubTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`settings-nav-item ${isActive ? 'settings-nav-item--active' : ''}`}
                  onClick={() => handleSelectSubTab(tab.id)}
                >
                  <span className="settings-nav-icon">{tab.icon}</span>
                  <span className="settings-nav-text">
                    <span className="settings-nav-title">{tab.label}</span>
                    <span className="settings-nav-sub">{tab.subtitle}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="settings-vault-card">
            <span className="settings-vault-icon">
              <IconShield size={16} />
            </span>
            <span>
              Khóa API được mã hóa và lưu trực tiếp trong Windows Credential Manager trên máy của
              bạn.
            </span>
          </div>
        </aside>

        <div className="settings-content" role="tabpanel" aria-label={SUB_TABS.find((t) => t.id === activeSubTab)?.label}>
          {activeFeedback && (
            <FloatingToastBanner
              toastId={`settings-feedback-${activeSubTab}`}
              variant={activeFeedback.kind === 'error' ? 'error' : 'success'}
              title={activeFeedback.message}
              onDismiss={() => setDismissedFeedback(activeFeedback)}
            />
          )}

          {activeSubTab === 'brain' && (
            <>
              <div className="settings-section">
                <div className="settings-section-head">
                  <div>
                    <h3 className="settings-section-title">Nguồn xử lý trí tuệ AI</h3>
                    <p className="settings-section-subtitle">
                      Chọn cách Miku suy nghĩ — phản hồi nhanh, không cần thiết lập phức tạp
                    </p>
                  </div>
                  <span
                    className={`settings-status-chip ${
                      currentStatus === 'configured'
                        ? ''
                        : currentStatus === 'connection_failed'
                          ? 'settings-status-chip--error'
                          : 'settings-status-chip--missing'
                    }`}
                    data-testid="provider-status-badge"
                  >
                    <span className="settings-status-chip-dot" aria-hidden="true" />
                    <span>{statusChipLabel}</span>
                  </span>
                </div>

                <div
                  className="settings-mode-grid-2"
                  role="radiogroup"
                  aria-label="Nguồn xử lý trí tuệ AI"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!isLocalOllama}
                    className={`access-mode-card ${!isLocalOllama ? 'active' : ''}`}
                    onClick={() => handleSelectSourceMode('byok_direct')}
                  >
                    <div className="access-mode-top">
                      <span className="access-mode-label">Dùng khóa API cá nhân</span>
                      <span className="access-mode-badge">Khuyên dùng</span>
                    </div>
                    <p className="access-mode-desc">
                      Kết nối trực tiếp tới Groq, Google Gemini hoặc OpenRouter bằng khóa của bạn.
                    </p>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={isLocalOllama}
                    className={`access-mode-card ${isLocalOllama ? 'active' : ''}`}
                    onClick={() => handleSelectSourceMode('local')}
                  >
                    <div className="access-mode-top">
                      <span className="access-mode-label">Chạy trực tiếp trên máy (Local)</span>
                      <span className="access-mode-badge">Ngoại tuyến</span>
                    </div>
                    <p className="access-mode-desc">
                      Dùng mô hình cài sẵn qua Ollama (127.0.0.1). Riêng tư tuyệt đối, phù hợp máy
                      có RAM/GPU mạnh.
                    </p>
                  </button>
                </div>
              </div>

              <form className="settings-section settings-byok-form" onSubmit={handleSubmit}>
                <div className="settings-section-head">
                  <div>
                    <h3 className="settings-section-title">Nhà cung cấp &amp; Khóa kết nối</h3>
                    <p className="settings-section-subtitle">
                      Tự động trả lời nhanh câu chào và suy luận sâu với câu hỏi khó
                    </p>
                  </div>
                  {currentPreset.keyUrl && currentPreset.keyLinkText && (
                    <a
                      className="settings-external-link"
                      href={currentPreset.keyUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      <span>{currentPreset.keyLinkText}</span>
                      <IconExternalLink size={13} />
                    </a>
                  )}
                </div>

                <div className="settings-fields-row">
                  <label className="settings-field">
                    <span className="settings-field-label">Nhà cung cấp</span>
                    <select
                      className="settings-select"
                      aria-label="Nhà cung cấp"
                      value={selectedProvider}
                      onChange={(e) => handleSelectBrain(e.target.value as LlmBrainProvider)}
                    >
                      <option value="groq">Groq — Miễn phí &amp; Siêu nhanh</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openrouter">OpenRouter (Free Tier)</option>
                      <option value="ollama">Ollama Local (127.0.0.1)</option>
                    </select>
                  </label>

                  <label className="settings-field">
                    <span className="settings-field-label">Mô hình suy luận</span>
                    <div className="settings-model-row">
                      <input
                        type="text"
                        list={selectedProvider === 'gemini' ? 'gemini-models-list' : 'llm-models-list'}
                        className="settings-input"
                        aria-label="Mô hình mặc định"
                        value={selectedModel}
                        onChange={(e) => setSelectedModel(e.target.value)}
                        placeholder={currentPreset.defaultModel}
                      />
                      {(isLocalOllama || hasCredential) && onRefreshModels && (
                        <button
                          type="button"
                          className="settings-icon-btn"
                          title="Làm mới danh sách model"
                          aria-label="Làm mới danh sách model"
                          disabled={(!isLocalOllama && !vaultAvailable) || isSubmitting}
                          onClick={() => {
                            void onRefreshModels(profileId, selectedProvider);
                          }}
                        >
                          <IconRefresh size={14} />
                        </button>
                      )}
                    </div>
                    <datalist
                      id={selectedProvider === 'gemini' ? 'gemini-models-list' : 'llm-models-list'}
                    >
                      {availableBrainModels.map((model) => (
                        <option key={model} value={model} />
                      ))}
                    </datalist>
                  </label>
                </div>

                {isLocalOllama ? (
                  <label className="settings-field">
                    <span className="settings-field-label">Địa chỉ máy chủ cục bộ</span>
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
                    <label className="settings-field">
                      <span className="settings-field-label">
                        Khóa API {currentPreset.label}{' '}
                        {hasCredential ? '(Đã lưu an toàn · nhập mới để thay thế)' : ''}
                      </span>
                      <div className="settings-key-row">
                        <input
                          type="password"
                          className="settings-input"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder={
                            hasCredential
                              ? '•••••••••••••••••••••••• (đã lưu trong Windows Credential Manager)'
                              : currentPreset.keyPlaceholder
                          }
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="settings-primary-btn"
                          disabled={!canSubmit}
                        >
                          {isSubmitting ? 'Đang kiểm tra…' : 'Lưu & Kiểm tra'}
                        </button>
                      </div>
                    </label>

                    <label className="disclosure-checkbox-row">
                      <input
                        type="checkbox"
                        checked={disclosureAccepted}
                        onChange={(e) => setDisclosureAccepted(e.target.checked)}
                      />
                      <span>
                        Cho phép gửi nội dung trò chuyện tới máy chủ nhà cung cấp AI đã chọn
                        ({currentPreset.label}).
                      </span>
                    </label>
                  </>
                )}

                <div className="settings-actions-row">
                  {isLocalOllama && (
                    <button type="submit" className="settings-primary-btn" disabled={!canSubmit}>
                      {isSubmitting ? 'Đang kiểm tra…' : 'Lưu & Kiểm tra Ollama Local'}
                    </button>
                  )}
                  {(isLocalOllama || hasCredential) && onSaveModelOnly && (
                    <button
                      type="button"
                      className="overlay-btn-secondary"
                      disabled={
                        (!isLocalOllama && !vaultAvailable) ||
                        isSubmitting ||
                        !selectedModel.trim()
                      }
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
                  {!isLocalOllama && hasCredential && (
                    <button
                      type="button"
                      className="settings-danger-btn"
                      disabled={isSubmitting || !vaultAvailable}
                      onClick={handleDelete}
                    >
                      <IconTrash size={14} />
                      <span>Xóa khóa</span>
                    </button>
                  )}
                </div>

                {!activeFeedback && currentStatus === 'configured' && (
                  <div
                    className="settings-ok-bar"
                    role="status"
                    aria-live="polite"
                  >
                    <div className="settings-ok-bar-left">
                      <span className="settings-ok-badge" aria-hidden="true">
                        <IconCheck size={12} />
                      </span>
                      <span>{`Kết nối ổn định · ${currentPreset.shortName}`}</span>
                    </div>
                  </div>
                )}
              </form>

              <div className="settings-section" aria-label="Cài đặt nâng cao">
                <div className="settings-section-head">
                  <div>
                    <h3 className="settings-section-title">Cài đặt nâng cao</h3>
                    <p className="settings-section-subtitle">
                      Địa chỉ máy chủ API và thông tin vận hành hệ thống
                    </p>
                  </div>
                </div>
                {!isLocalOllama && (
                  <label className="settings-field">
                    <span className="settings-field-label">Địa chỉ máy chủ (Base URL)</span>
                    <input
                      type="url"
                      className="settings-input"
                      value={selectedBaseUrl}
                      onChange={(e) => setSelectedBaseUrl(e.target.value)}
                      placeholder={currentPreset.defaultBaseUrl}
                    />
                  </label>
                )}
                {config && (
                  <div className="settings-runtime-footer">
                    <span>Ngôn ngữ thoại: {config.default_output_language}</span>
                    <span>Phụ đề: {config.default_subtitle_languages.join(', ')}</span>
                    <span>Phiên bản máy chủ: v{config.version}</span>
                  </div>
                )}
              </div>
            </>
          )}

          {activeSubTab === 'voice' && (
            <>
              {onSaveAndTestTtsOnnx && (
                <div className="settings-section" aria-label="Cấu hình Giọng nói TTS">
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">Giọng nói của Miku</h3>
                      <p className="settings-section-subtitle">
                        Đọc thoại tiếng Nhật tự nhiên ngay trên máy — cài gói giọng 1 lần là dùng
                        ngay.
                      </p>
                    </div>
                    <label className="disclosure-checkbox-row">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={ttsEnabled}
                        checked={ttsEnabled}
                        onChange={(e) => setTtsEnabled(e.target.checked)}
                      />
                      <span>Bật giọng nói tiếng Nhật (TTS)</span>
                    </label>
                  </div>

                  <div className="settings-byok-form">
                    <div className="onnx-studio-stack">
                      {/* Card 1: Gói giọng ONNX + Catalog cài nhanh */}
                      <div className="voice-settings-card">
                        <div className="voice-settings-card-head">
                          <span className="voice-settings-card-title">
                            Gói giọng ONNX (Style-Bert-VITS2)
                          </span>
                          <span
                            className={`onnx-status-pill ${
                              activeOnnxPackInspection?.ready
                                ? 'onnx-status-pill--ok'
                                : activeOnnxPackInspection
                                  ? 'onnx-status-pill--warn'
                                  : ''
                            }`}
                          >
                            {onnxPackStatusLabel}
                          </span>
                        </div>

                        <p className="onnx-voice-summary">{onnxPackSummaryText}</p>

                        <div className="settings-actions-row">
                          <input
                            ref={onnxArchiveInputRef}
                            type="file"
                            accept=".zip,.aicvoice"
                            hidden
                            aria-label="Chọn tệp gói giọng ONNX (.zip hoặc .aicvoice)"
                            onChange={(e) => {
                              const picked = e.target.files?.[0];
                              e.target.value = '';
                              if (picked && onImportOnnxVoicePack) {
                                void onImportOnnxVoicePack(characterId, picked).then((res) => {
                                  if (res?.ready) {
                                    setLastImportedOnnxOk(true);
                                  }
                                });
                              }
                            }}
                          />
                          <button
                            type="button"
                            className={
                              activeOnnxPackInspection?.ready
                                ? 'overlay-btn-secondary'
                                : 'settings-primary-btn'
                            }
                            disabled={isSubmitting || isOnnxBusy || !onImportOnnxVoicePack}
                            onClick={() => onnxArchiveInputRef.current?.click()}
                          >
                            Nhập gói giọng (.zip / .aicvoice)
                          </button>
                        </div>

                        {onnxCatalog.length > 0 && (
                          <div className="onnx-catalog-block">
                            <span className="settings-field-label">
                              Tải gói giọng mặc định chính thức
                            </span>
                            <div className="onnx-studio-stack">
                              {onnxCatalog.map((item) => {
                                const isThisItemStatus =
                                  onnxInstallStatus?.character_id === item.character_id;
                                const isInstallingThis =
                                  isThisItemStatus &&
                                  (onnxInstallStatus.state === 'downloading' ||
                                    onnxInstallStatus.state === 'verifying' ||
                                    onnxInstallStatus.state === 'extracting');
                                const installError =
                                  isThisItemStatus &&
                                  onnxInstallStatus.state === 'error' &&
                                  onnxInstallStatus.error
                                    ? onnxInstallStatus.error
                                    : null;
                                return (
                                  <div key={item.character_id} className="onnx-catalog-item">
                                    <div className="onnx-catalog-row">
                                      <span className="onnx-catalog-label">
                                        {item.label} ({item.size_mb} MB · {item.license})
                                      </span>
                                      {isInstallingThis ? (
                                        <button
                                          type="button"
                                          className="overlay-btn-secondary"
                                          onClick={() =>
                                            void onCancelOnnxInstall?.(item.character_id)
                                          }
                                        >
                                          Hủy tải ({Math.round(onnxInstallStatus.percent)}%)
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          className="overlay-btn-secondary"
                                          disabled={item.installed || isOnnxBusy}
                                          onClick={() =>
                                            void onInstallOnnxVoicePack?.(item.character_id)
                                          }
                                        >
                                          {item.installed ? 'Đã cài' : 'Tải gói giọng'}
                                        </button>
                                      )}
                                    </div>
                                    {installError && (
                                      <p className="onnx-inline-error" role="alert">
                                        {installError}
                                      </p>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {lastImportedOnnxOk && onnxBertStatus && !onnxBertStatus.ready && (
                          <div className="onnx-post-import-hint" role="status">
                            <span className="onnx-post-import-copy">
                              Đã nhập gói giọng xong. Tải thêm bộ não ngữ điệu DeBERTa để nhân vật
                              nói có hồn và nhấn nhá tự nhiên nhất.
                            </span>
                            {onnxBertStatus.state === 'downloading' ||
                            onnxBertStatus.state === 'verifying' ? (
                              <button
                                type="button"
                                className="overlay-btn-secondary"
                                onClick={() => {
                                  void onCancelOnnxBertDownload?.();
                                }}
                              >
                                Hủy tải ({Math.round(onnxBertStatus.progress_percent)}%)
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="settings-primary-btn"
                                disabled={isOnnxBusy || !onDownloadOnnxBert}
                                onClick={() => {
                                  void onDownloadOnnxBert?.(onnxBertDir.trim() || null);
                                }}
                              >
                                Tải bộ não ngữ điệu (623 MB)
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Card 2: Bộ não Ngữ điệu & Thổi hồn (DeBERTa ONNX) */}
                      <div className="voice-settings-card">
                        <div className="voice-settings-card-head">
                          <span className="voice-settings-card-title">
                            Bộ não Ngữ điệu &amp; Thổi hồn (DeBERTa ONNX)
                          </span>
                          <span
                            className={`onnx-status-pill ${
                              onnxBertStatus?.ready && onnxSoulEngineEnabled
                                ? 'onnx-status-pill--ok'
                                : 'onnx-status-pill--warn'
                            }`}
                          >
                            {onnxBertStatus?.ready
                              ? onnxSoulEngineEnabled
                                ? 'Đã bật (Thổi hồn)'
                                : 'Đang tắt'
                              : 'Chưa có bộ não ngữ điệu'}
                          </span>
                        </div>
                        <label className="vn-toggle-switch">
                          <input
                            type="checkbox"
                            className="vn-toggle-switch-input"
                            checked={onnxSoulEngineEnabled}
                            onChange={(e) => setOnnxSoulEngineEnabled(e.target.checked)}
                          />
                          <span
                            className={`vn-toggle-switch-track ${
                              onnxSoulEngineEnabled ? 'is-on' : ''
                            }`}
                            aria-hidden="true"
                          >
                            <span className="vn-toggle-switch-thumb" />
                          </span>
                          <span className="vn-toggle-switch-copy">
                            <span className="vn-toggle-switch-title">
                              Thổi hồn ngữ điệu (DeBERTa + 9 cảm xúc tự nhiên)
                            </span>
                            <span className="vn-toggle-switch-sub">
                              Đọc hiểu dấu câu, nhấn nhá ngữ cảnh tiếng Nhật và 9 sắc thái diễn xuất
                            </span>
                          </span>
                        </label>
                        {!onnxBertStatus?.ready && (
                          <div className="settings-actions-row">
                            {onnxBertStatus?.state === 'downloading' ||
                            onnxBertStatus?.state === 'verifying' ? (
                              <button
                                type="button"
                                className="overlay-btn-secondary"
                                onClick={() => {
                                  void onCancelOnnxBertDownload?.();
                                }}
                              >
                                Hủy tải ({Math.round(onnxBertStatus.progress_percent)}%)
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="overlay-btn-secondary"
                                disabled={isOnnxBusy || !onDownloadOnnxBert}
                                onClick={() => {
                                  void onDownloadOnnxBert?.(onnxBertDir.trim() || null);
                                }}
                              >
                                Tải bộ não ngữ điệu (623 MB · dùng chung)
                              </button>
                            )}
                          </div>
                        )}
                        {!onnxBertStatus?.ready &&
                          onnxBertStatus?.state === 'failed' &&
                          onnxBertStatus.error && (
                            <p className="onnx-inline-error" role="alert">
                              {onnxBertStatus.error}
                            </p>
                          )}
                      </div>

                      {/* Card 3: Nghe thử nhanh giọng nói */}
                      <div className="voice-settings-card">
                        <div className="voice-settings-card-head">
                          <span className="voice-settings-card-title">
                            Nghe thử nhanh giọng nói
                          </span>
                        </div>
                        <div className="onnx-preview-row">
                          <select
                            className="settings-input"
                            aria-label="Cảm xúc nghe thử ONNX"
                            value={onnxPreviewEmotion}
                            onChange={(e) =>
                              setOnnxPreviewEmotion(e.target.value as EmotionKey)
                            }
                          >
                            <option value="neutral">Bình tĩnh (neutral)</option>
                            <option value="happy">Vui vẻ (happy)</option>
                            <option value="shy">Ngại ngùng (shy)</option>
                            <option value="pout">Giận dỗi (pout)</option>
                            <option value="comforting">An ủi (comforting)</option>
                            <option value="sad">Buồn bã (sad)</option>
                            <option value="surprised">Ngạc nhiên (surprised)</option>
                            <option value="thinking">Suy nghĩ (thinking)</option>
                            <option value="angry">Tức giận (angry)</option>
                          </select>
                          <button
                            type="button"
                            className="overlay-btn-secondary"
                            disabled={isOnnxBusy || !onPreviewOnnxVoice}
                            onClick={() => {
                              void handlePreviewOnnxVoice();
                            }}
                          >
                            {isPreviewPlaying ? 'Dừng nghe thử' : 'Nghe thử giọng ONNX'}
                          </button>
                        </div>
                      </div>

                      {/* Ngăn gập: Tùy chỉnh nâng cao (đóng mặc định) */}
                      <div className="settings-advanced-wrap">
                        <button
                          type="button"
                          className="settings-advanced-toggle"
                          aria-expanded={onnxAdvancedOpen}
                          aria-controls="onnx-advanced-settings-body"
                          onClick={() => setOnnxAdvancedOpen((prev) => !prev)}
                        >
                          <span className="settings-advanced-toggle-left">
                            <IconSliders size={14} />
                            <span>Tùy chỉnh nâng cao</span>
                            {hasCustomAdvancedOnnx && (
                              <span className="onnx-status-pill onnx-status-pill--warn">
                                Đang dùng tùy chỉnh
                              </span>
                            )}
                          </span>
                          {onnxAdvancedOpen ? (
                            <IconChevronDown size={15} />
                          ) : (
                            <IconChevronRight size={15} />
                          )}
                        </button>

                        {onnxAdvancedOpen && (
                          <div id="onnx-advanced-settings-body" className="settings-advanced-body">
                            {/* Nhóm 1: Đường dẫn & Chẩn đoán kỹ thuật */}
                            <div className="onnx-advanced-group">
                              <span className="onnx-advanced-group-title">
                                Đường dẫn &amp; Chẩn đoán kỹ thuật
                              </span>

                              <div className="settings-field">
                                <span className="settings-field-label">
                                  Đường dẫn gói giọng chuẩn
                                </span>
                                <code className="settings-input">
                                  {`characters/${characterId}/voice/voice.onnx`}
                                </code>
                              </div>

                              <div className="settings-field">
                                <label
                                  className="settings-field-label"
                                  htmlFor="onnx-pack-dir-input"
                                >
                                  Thư mục gói giọng ngoài ổ đĩa (tùy chọn)
                                </label>
                                <div className="vn-mod-pack-input-row">
                                  <input
                                    id="onnx-pack-dir-input"
                                    type="text"
                                    className="settings-input vn-mod-pack-input"
                                    placeholder="Ví dụ: D:\Voices\miku-onnx"
                                    value={onnxVoicePackDir}
                                    disabled={isSubmitting || isOnnxBusy}
                                    onChange={(e) => setOnnxVoicePackDir(e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    className="overlay-btn-secondary"
                                    disabled={
                                      isSubmitting || isOnnxBusy || !onInspectOnnxVoicePack
                                    }
                                    onClick={() => {
                                      const trimmedBert = onnxBertDir.trim();
                                      if (trimmedBert) {
                                        void onInspectOnnxVoicePack?.(
                                          characterId,
                                          onnxVoicePackDir.trim() || null,
                                          trimmedBert,
                                        );
                                      } else {
                                        void onInspectOnnxVoicePack?.(
                                          characterId,
                                          onnxVoicePackDir.trim() || null,
                                        );
                                      }
                                    }}
                                  >
                                    {isOnnxBusy ? 'Đang quét…' : 'Quét gói ONNX'}
                                  </button>
                                </div>
                              </div>

                              <div className="settings-field">
                                <label
                                  className="settings-field-label"
                                  htmlFor="onnx-bert-dir-input"
                                >
                                  Thư mục DeBERTa ONNX tùy chọn (nếu đã có sẵn trên ổ đĩa)
                                </label>
                                <div className="vn-mod-pack-input-row">
                                  <input
                                    id="onnx-bert-dir-input"
                                    type="text"
                                    className="settings-input vn-mod-pack-input"
                                    value={onnxBertDir}
                                    onChange={(e) => setOnnxBertDir(e.target.value)}
                                    placeholder="Ví dụ: D:\Voices\sbv2-tools\deberta-jp-onnx"
                                  />
                                  <button
                                    type="button"
                                    className="overlay-btn-secondary"
                                    disabled={isOnnxBusy || !onRefreshOnnxBertStatus}
                                    onClick={() => {
                                      void onRefreshOnnxBertStatus?.(onnxBertDir.trim() || null);
                                    }}
                                  >
                                    Quét bộ não
                                  </button>
                                </div>
                              </div>

                              {activeOnnxPackInspection && (
                                <div className="onnx-status-pills">
                                  <span className="onnx-status-pill">
                                    Nguồn: {activeOnnxPackInspection.source_kind}
                                  </span>
                                  <span className="onnx-status-pill">
                                    Runtime:{' '}
                                    {activeOnnxPackInspection.active_providers.join(' / ') || 'CPU'}
                                  </span>
                                  <span
                                    className={`onnx-status-pill ${
                                      activeOnnxPackInspection.g2p_ready
                                        ? 'onnx-status-pill--ok'
                                        : 'onnx-status-pill--warn'
                                    }`}
                                  >
                                    G2P: {activeOnnxPackInspection.g2p_ready ? 'Sẵn sàng' : 'Thiếu'}
                                  </span>
                                  <span className="onnx-status-pill">
                                    SHA-256:{' '}
                                    {activeOnnxPackInspection.sha256_verified
                                      ? 'Đã xác minh'
                                      : 'Chưa có manifest'}
                                  </span>
                                  {activeOnnxPackInspection.available_styles.length > 0 && (
                                    <span className="onnx-status-pill">
                                      Phong cách:{' '}
                                      {activeOnnxPackInspection.available_styles.join(', ')}
                                    </span>
                                  )}
                                </div>
                              )}
                              {activeOnnxPackInspection &&
                                !activeOnnxPackInspection.ready &&
                                activeOnnxPackInspection.message && (
                                  <p className="settings-hint onnx-diagnostic-note">
                                    {activeOnnxPackInspection.message}
                                  </p>
                                )}
                            </div>

                            {/* Nhóm 2: Biểu cảm 9 cảm xúc & Ngữ điệu chi tiết */}
                            <div className="onnx-advanced-group">
                              <span className="onnx-advanced-group-title">
                                Biểu cảm 9 cảm xúc &amp; Ngữ điệu chi tiết
                              </span>

                              <label className="vn-toggle-switch">
                                <input
                                  type="checkbox"
                                  className="vn-toggle-switch-input"
                                  checked={onnxEmotionProsodyEnabled}
                                  onChange={(e) => setOnnxEmotionProsodyEnabled(e.target.checked)}
                                />
                                <span
                                  className={`vn-toggle-switch-track ${
                                    onnxEmotionProsodyEnabled ? 'is-on' : ''
                                  }`}
                                  aria-hidden="true"
                                >
                                  <span className="vn-toggle-switch-thumb" />
                                </span>
                                <span className="vn-toggle-switch-copy">
                                  <span className="vn-toggle-switch-title">
                                    Biểu cảm 9 cảm xúc tự động
                                  </span>
                                  <span className="vn-toggle-switch-sub">
                                    Tự đổi sắc thái giọng và nhấn nhá theo tâm trạng khi trò chuyện
                                  </span>
                                </span>
                              </label>

                              <div
                                className="onnx-prosody-mode-group"
                                role="radiogroup"
                                aria-label="Chế độ tinh chỉnh ngữ điệu ONNX"
                              >
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={onnxProsodyMode === 'auto'}
                                  className={`onnx-prosody-mode-btn ${
                                    onnxProsodyMode === 'auto' ? 'is-active' : ''
                                  }`}
                                  onClick={() => setOnnxProsodyMode('auto')}
                                >
                                  Chuẩn gói giọng (Tự động)
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={onnxProsodyMode === 'custom'}
                                  className={`onnx-prosody-mode-btn ${
                                    onnxProsodyMode === 'custom' ? 'is-active' : ''
                                  }`}
                                  onClick={() => {
                                    if (
                                      onnxProsodyMode === 'auto' &&
                                      inferFrontendProsodyMode(onnxExtra) === 'auto' &&
                                      activeOnnxPackInspection?.effective_default_prosody
                                    ) {
                                      setOnnxLengthScale(
                                        activeOnnxPackInspection.effective_default_prosody
                                          .length_scale,
                                      );
                                      setOnnxSdpRatio(
                                        activeOnnxPackInspection.effective_default_prosody
                                          .sdp_ratio,
                                      );
                                    }
                                    setOnnxProsodyMode('custom');
                                  }}
                                >
                                  Tùy chỉnh thủ công
                                </button>
                              </div>

                              {onnxProsodyMode === 'auto' ? (
                                <div className="onnx-prosody-auto-summary">
                                  <span className="onnx-status-pill onnx-status-pill--ok">
                                    {activeOnnxPackInspection?.prosody_source === 'pack_manifest'
                                      ? 'Chuẩn từ gói mod'
                                      : 'Chuẩn ứng dụng'}
                                  </span>
                                  <span className="settings-hint">
                                    Tốc độ:{' '}
                                    {(
                                      activeOnnxPackInspection?.effective_default_prosody
                                        ?.length_scale ?? 1.0
                                    ).toFixed(2)}{' '}
                                    · Ngữ điệu:{' '}
                                    {(
                                      activeOnnxPackInspection?.effective_default_prosody
                                        ?.sdp_ratio ?? 0.45
                                    ).toFixed(2)}
                                  </span>
                                </div>
                              ) : (
                                <>
                                  <div className="onnx-slider-grid">
                                    <label className="settings-field">
                                      <span className="settings-field-label">
                                        Tốc độ nói (length_scale: {onnxLengthScale.toFixed(2)})
                                      </span>
                                      <input
                                        type="range"
                                        min={0.75}
                                        max={1.35}
                                        step={0.05}
                                        value={onnxLengthScale}
                                        onChange={(e) => setOnnxLengthScale(Number(e.target.value))}
                                      />
                                    </label>
                                    <label className="settings-field">
                                      <span className="settings-field-label">
                                        Nhấn nhá ngữ điệu (sdp_ratio: {onnxSdpRatio.toFixed(2)})
                                      </span>
                                      <input
                                        type="range"
                                        min={0}
                                        max={0.8}
                                        step={0.05}
                                        value={onnxSdpRatio}
                                        onChange={(e) => setOnnxSdpRatio(Number(e.target.value))}
                                      />
                                    </label>
                                  </div>
                                  <div className="onnx-prosody-reset-row">
                                    <button
                                      type="button"
                                      className="overlay-btn-secondary"
                                      onClick={() => {
                                        const eff =
                                          activeOnnxPackInspection?.effective_default_prosody;
                                        setOnnxLengthScale(eff?.length_scale ?? 1.0);
                                        setOnnxSdpRatio(eff?.sdp_ratio ?? 0.45);
                                        setOnnxProsodyMode('auto');
                                      }}
                                    >
                                      Khôi phục chuẩn gói giọng
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>

                            {/* Nhóm 3: Câu tiếng Nhật nghe thử tùy chỉnh */}
                            <div className="onnx-advanced-group">
                              <label className="settings-field">
                                <span className="onnx-advanced-group-title">
                                  Câu tiếng Nhật nghe thử tùy chỉnh
                                </span>
                                <input
                                  type="text"
                                  className="settings-input"
                                  aria-label="Câu tiếng Nhật nghe thử ONNX"
                                  value={onnxPreviewText}
                                  onChange={(e) => setOnnxPreviewText(e.target.value)}
                                />
                              </label>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Hành động Lưu & Kích hoạt */}
                      <div className="settings-actions-row">
                        <button
                          type="button"
                          className="settings-primary-btn"
                          disabled={isSubmitting || !onSaveAndTestTtsOnnx}
                          onClick={() => {
                            void handleSaveOnnxSettings();
                          }}
                        >
                          {isSubmitting ? 'Đang lưu & kiểm tra…' : 'Lưu & Kích hoạt ONNX'}
                        </button>
                      </div>
                      <p className="settings-hint onnx-save-hint">
                        Lưu thiết lập và kích hoạt giọng ONNX cho nhân vật (tự làm nóng sẵn khi mở
                        ứng dụng).
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {onSaveSttByok && onSaveAndTestSttLocal && (
                <div className="settings-section" aria-label="Nhận diện giọng nói Micro">
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">Nhận diện giọng nói Micro</h3>
                      <p className="settings-section-subtitle">
                        Nếu đang dùng Groq hoặc Gemini cho Bộ não, Micro tự động dùng chung khóa API
                        đã lưu.
                      </p>
                    </div>
                  </div>

                  <div className="settings-fields-row">
                    <label className="settings-field">
                      <span className="settings-field-label">
                        Ngôn ngữ nói ưu tiên (Chống nghe nhầm)
                      </span>
                      <select
                        className="settings-select"
                        aria-label="Ngôn ngữ nói ưu tiên"
                        value={sttLanguage}
                        onChange={(e) => setSttLanguage(e.target.value as SttLanguageOption)}
                      >
                        <option value="vi">Tiếng Việt (Khuyên dùng)</option>
                        <option value="auto">Tự động nhận diện (Việt / Anh / Nhật)</option>
                        <option value="en">Tiếng Anh (English)</option>
                        <option value="ja">Tiếng Nhật (日本語)</option>
                      </select>
                    </label>
                  </div>

                  <div
                    className="settings-mode-grid-2"
                    role="radiogroup"
                    aria-label="Chế độ kết nối STT"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={sttMode === 'byok_direct'}
                      className={`access-mode-card ${sttMode === 'byok_direct' ? 'active' : ''}`}
                      onClick={() => setSttMode('byok_direct')}
                    >
                      <div className="access-mode-top">
                        <span className="access-mode-label">Dùng mây · Nhanh</span>
                        <span className="access-mode-badge">Khuyên dùng</span>
                      </div>
                      <p className="access-mode-desc">
                        Nhận diện siêu nhanh qua Groq Whisper hoặc Google Gemini Audio STT.
                      </p>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={sttMode === 'local'}
                      className={`access-mode-card ${sttMode === 'local' ? 'active' : ''}`}
                      onClick={() => setSttMode('local')}
                    >
                      <div className="access-mode-top">
                        <span className="access-mode-label">Chạy trên máy · Whisper Local</span>
                        <span className="access-mode-badge">Ngoại tuyến</span>
                      </div>
                      <p className="access-mode-desc">
                        Chạy offline hoàn toàn bằng faster-whisper trên CPU hoặc GPU của bạn.
                      </p>
                    </button>
                  </div>

                  {sttMode === 'local' ? (
                    <div className="settings-byok-form">
                      <div className="settings-fields-row">
                        <label className="settings-field">
                          <span className="settings-field-label">Kích thước Model Whisper</span>
                          <select
                            className="settings-select"
                            aria-label="Kích thước Model Whisper"
                            value={sttModelSize}
                            onChange={(e) =>
                              setSttModelSize(e.target.value as 'tiny' | 'base' | 'small')
                            }
                          >
                            <option value="tiny">tiny (siêu nhẹ)</option>
                            <option value="base">base (cân bằng)</option>
                            <option value="small">small (khuyên dùng · chính xác)</option>
                          </select>
                        </label>

                        <label className="settings-field">
                          <span className="settings-field-label">Thiết bị chạy Local STT</span>
                          <select
                            className="settings-select"
                            aria-label="Thiết bị chạy Local STT"
                            value={sttDevice}
                            onChange={(e) =>
                              setSttDevice(e.target.value as 'auto' | 'cpu' | 'cuda')
                            }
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
                    <div className="settings-actions-row">
                      {onSaveSttGroq && (
                        <button
                          type="button"
                          className="settings-primary-btn"
                          disabled={isSubmitting}
                          onClick={() => {
                            void onSaveSttGroq(sttLanguage);
                          }}
                        >
                          {isSubmitting ? 'Đang lưu…' : 'Dùng Groq Whisper STT (Siêu nhanh)'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="overlay-btn-secondary"
                        disabled={isSubmitting}
                        onClick={() => {
                          void onSaveSttByok(sttLanguage);
                        }}
                      >
                        {isSubmitting ? 'Đang lưu…' : 'Dùng Gemini Audio STT'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {audioOutput && (
                <div
                  className="settings-section"
                  aria-label="Thiết bị nghe và Ngắt lời thông minh"
                >
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">
                        Thiết bị nghe &amp; Ngắt lời thông minh
                      </h3>
                      <p className="settings-section-subtitle" data-testid="audio-route-status">
                        {!audioOutput.isTauriDesktop &&
                        audioOutput.detectedRoute.route === 'unknown'
                          ? 'Mặc định an toàn: Loa ngoài'
                          : audioOutput.detectedRoute.route === 'headphone'
                            ? `Windows đang phát hiện: Tai nghe${
                                audioOutput.detectedRoute.deviceName
                                  ? ` (${audioOutput.detectedRoute.deviceName})`
                                  : ''
                              }`
                            : audioOutput.detectedRoute.route === 'speaker'
                              ? `Windows đang phát hiện: Loa ngoài${
                                  audioOutput.detectedRoute.deviceName
                                    ? ` (${audioOutput.detectedRoute.deviceName})`
                                    : ''
                                }`
                              : 'Windows đang phát hiện: Chưa xác định (mặc định an toàn: Loa ngoài)'}
                      </p>
                    </div>
                  </div>

                  <div className="settings-fields-row">
                    <label className="settings-field">
                      <span className="settings-field-label">Thiết bị nghe</span>
                      <select
                        className="settings-select"
                        aria-label="Thiết bị nghe"
                        disabled={audioOutput.isSaving}
                        value={audioOutput.preferences.outputMode}
                        onChange={(e) => {
                          void audioOutput.updatePreferences({
                            outputMode: e.target.value as AudioOutputModePref,
                          });
                        }}
                      >
                        <option value="auto">Tự động theo Windows (Khuyên dùng)</option>
                        <option value="headphone">Tai nghe</option>
                        <option value="speaker">Loa ngoài</option>
                      </select>
                    </label>

                    <label className="settings-field">
                      <span className="settings-field-label">Nhạc nền khi bạn nói</span>
                      <select
                        className="settings-select"
                        aria-label="Nhạc nền khi bạn nói"
                        disabled={audioOutput.isSaving}
                        value={audioOutput.preferences.musicDuckMode}
                        onChange={(e) => {
                          void audioOutput.updatePreferences({
                            musicDuckMode: e.target.value as MusicMicDuckModePref,
                          });
                        }}
                      >
                        <option value="auto">
                          Tự động (Tai nghe giữ 100% · Loa ngoài hạ nhỏ)
                        </option>
                        <option value="keep_full">Luôn giữ nguyên 100% âm lượng nhạc</option>
                        <option value="always_duck">Luôn hạ nhỏ nhạc khi nói</option>
                      </select>
                    </label>
                  </div>

                  {audioOutput.preferences.musicDuckMode === 'keep_full' &&
                    audioOutput.effectiveOutputRoute === 'speaker' && (
                      <p className="settings-hint" role="note">
                        Khi dùng loa ngoài, giữ 100% âm lượng nhạc có thể khiến micro nghe nhầm lời
                        bài hát.
                      </p>
                    )}

                  <div className="settings-actions-row">
                    <label className="disclosure-checkbox-row">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="Ngắt lời thông minh 2 nhịp"
                        aria-checked={audioOutput.preferences.smartBargeInEnabled}
                        checked={audioOutput.preferences.smartBargeInEnabled}
                        disabled={audioOutput.isSaving}
                        onChange={(e) => {
                          void audioOutput.updatePreferences({
                            smartBargeInEnabled: e.target.checked,
                          });
                        }}
                      />
                      <span>
                        Ngắt lời thông minh 2 nhịp — hạ nhỏ giọng Miku trước 150ms rồi mới cắt lời
                        khi chắc chắn bạn đang nói
                      </span>
                    </label>
                  </div>
                </div>
              )}
            </>
          )}

          {activeSubTab === 'sticker' && (
            <div className="settings-section" aria-label="Sticker Overlay trên màn hình">
              <div className="settings-section-head">
                <div>
                  <h3 className="settings-section-title">Sticker Overlay trên màn hình</h3>
                  <p className="settings-section-subtitle">
                    Miku đồng hành trực tiếp trên màn hình nền Windows của bạn
                  </p>
                </div>
              </div>

              <ul className="settings-guide-list">
                <li>Kéo thả Sticker tự do tới bất kỳ góc nào trên màn hình mà không bị hút mép.</li>
                <li>Kéo xuống vòng tròn X giữa đáy màn hình hoặc chuột phải để ẩn Sticker.</li>
                <li>Kéo góc dưới-phải hoặc giữ Ctrl + lăn chuột để phóng to / thu nhỏ Sticker.</li>
              </ul>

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
              </div>

              {onResetOverlayGeometry && (
                <div className="settings-actions-row">
                  <button
                    type="button"
                    className="overlay-btn-secondary"
                    onClick={() => {
                      void onResetOverlayGeometry();
                    }}
                  >
                    <IconUndo size={14} />
                    <span>Đặt lại vị trí &amp; kích cỡ mặc định</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {activeSubTab === 'proactive' && (
            proactive ? (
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
            ) : (
              <div className="settings-section">
                <h3 className="settings-section-title">Lời nhắc &amp; Chủ động</h3>
                <p className="settings-section-subtitle">
                  Đang kết nối dữ liệu lời nhắc với máy chủ cục bộ…
                </p>
              </div>
            )
          )}

          {activeSubTab === 'updates' && appUpdater && (
            <AppUpdatePanel
              status={appUpdater.status}
              isBusy={appUpdater.isBusy}
              onCheckForUpdates={appUpdater.checkForUpdates}
              onDownloadUpdate={appUpdater.downloadUpdate}
              onRestartToUpdate={appUpdater.restartToUpdate}
              onToggleAutoCheck={appUpdater.toggleAutoCheck}
            />
          )}
        </div>
      </div>
    </section>
  );
};
