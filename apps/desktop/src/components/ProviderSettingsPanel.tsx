import React, { useEffect, useRef, useState } from 'react';
import type { UseAppUpdaterResult } from '../hooks/useAppUpdater';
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
  EmotionKey,
  GptSovitsEmotionRefEntry,
  GptSovitsServerStatus,
  OnnxBertStatus,
  OnnxCatalogEntryPublic,
  OnnxInstallStatus,
  OnnxProsodyMode,
  OnnxVoicePackInspection,
  PreviewGptSovitsVoiceRequest,
  PreviewOnnxVoiceRequest,
  ProviderProfilePublic,
  ProviderProfileStatus,
  PublicConfigResponse,
  StartGptSovitsServerRequest,
  VoicePackInspectionResult,
} from '../lib/types';
import { AppUpdatePanel } from './AppUpdatePanel';
import { FloatingToastBanner } from './FloatingToast';
import {
  IconArrowLeft,
  IconBell,
  IconCheck,
  IconCpu,
  IconExternalLink,
  IconLayers,
  IconMic,
  IconRefresh,
  IconShield,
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
  onSaveAndTestTtsLocal?: (params: SaveTtsLocalParams) => Promise<boolean>;
  onSaveAndTestTtsOnnx?: (params: SaveTtsOnnxParams) => Promise<boolean>;
  onSaveAndTestTtsCloud?: (params: SaveTtsCloudParams) => Promise<boolean>;
  gptSovitsPack?: VoicePackInspectionResult | null;
  gptSovitsServerStatus?: GptSovitsServerStatus | null;
  isGptSovitsBusy?: boolean;
  onInspectGptSovitsPack?: (packDir: string) => Promise<VoicePackInspectionResult | null>;
  onRefreshGptSovitsServerStatus?: (baseUrl?: string) => Promise<GptSovitsServerStatus | null>;
  onStartGptSovitsServer?: (
    payload: StartGptSovitsServerRequest,
  ) => Promise<GptSovitsServerStatus | null>;
  onStopGptSovitsServer?: (port?: number) => Promise<GptSovitsServerStatus | null>;
  onPreviewGptSovitsVoice?: (payload: PreviewGptSovitsVoiceRequest) => Promise<Blob | null>;
  onnxPackInspection?: OnnxVoicePackInspection | null;
  onnxCatalog?: OnnxCatalogEntryPublic[];
  onnxInstallStatus?: OnnxInstallStatus | null;
  onnxBertStatus?: OnnxBertStatus | null;
  isOnnxBusy?: boolean;
  onInspectOnnxVoicePack?: (
    characterId: string,
    voicePackDir?: string | null,
    bertModelDir?: string | null,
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

const PREVIEW_EMOTION_SAMPLES: Record<
  'neutral' | 'happy' | 'shy' | 'pout' | 'comforting',
  string
> = {
  neutral: 'こんにちは、中野三玖です。今日もよろしくね。',
  happy: 'ふふっ、今日はすごく楽しいね！一緒にいられて嬉しいよ。',
  shy: 'えっと…あの、そんなに近くで見られると、ちょっと恥ずかしいかも…',
  comforting: '大丈夫だよ。無理しすぎないで、少しだけ一緒に休もうね。',
  pout: 'もうっ…いつまで待たせるつもりなの？ちゃんとこっち見てよ。',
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
  onSaveAndTestTtsLocal,
  onSaveAndTestTtsOnnx,
  onSaveAndTestTtsCloud,
  gptSovitsPack = null,
  gptSovitsServerStatus = null,
  isGptSovitsBusy = false,
  onInspectGptSovitsPack,
  onRefreshGptSovitsServerStatus,
  onStartGptSovitsServer,
  onStopGptSovitsServer,
  onPreviewGptSovitsVoice,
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
    Boolean((activeTtsProfile?.extra_config as { tts_enabled?: boolean } | undefined)?.tts_enabled),
  );
  const [ttsMode, setTtsMode] = useState<AIAccessMode>(
    activeTtsProfile?.access_mode === 'byok_direct' ? 'byok_direct' : 'local',
  );
  const [localTtsEngine, setLocalTtsEngine] = useState<'onnx_sbv2' | 'gpt_sovits'>(
    activeTtsProfile?.provider === 'onnx_sbv2' ? 'onnx_sbv2' : 'gpt_sovits',
  );
  const ttsExtra = (ttsLocalProfile?.extra_config ?? {}) as Record<string, unknown>;
  const [ttsLocalUrl, setTtsLocalUrl] = useState<string>(
    ttsLocalProfile?.base_url ?? 'http://127.0.0.1:9880',
  );
  const [ttsRefAudioPath, setTtsRefAudioPath] = useState<string>(
    String(ttsExtra.ref_audio_path ?? ''),
  );
  const [ttsPromptText, setTtsPromptText] = useState<string>(
    String(ttsExtra.prompt_text ?? ''),
  );
  const [ttsPackDir, setTtsPackDir] = useState<string>(String(ttsExtra.pack_dir ?? ''));
  const [ttsVariant, setTtsVariant] = useState<string>(String(ttsExtra.variant ?? 'A'));
  const [ttsPrecision, setTtsPrecision] = useState<'fp32' | 'fp16'>(
    ttsExtra.precision === 'fp16' ? 'fp16' : 'fp32',
  );
  const [ttsSelectedRefName, setTtsSelectedRefName] = useState<string>('');
  const [ttsSyncFirstAudio, setTtsSyncFirstAudio] = useState<boolean>(
    ttsExtra.sync_first_audio_with_text !== false,
  );
  const [ttsAutoStartServer, setTtsAutoStartServer] = useState<boolean>(
    ttsExtra.auto_start_server !== false,
  );
  const [ttsEmotionProsodyEnabled, setTtsEmotionProsodyEnabled] = useState<boolean>(
    ttsExtra.emotion_prosody_enabled !== false,
  );
  const [previewEmotion, setPreviewEmotion] = useState<
    'neutral' | 'happy' | 'shy' | 'pout' | 'comforting'
  >('neutral');
  const [ttsTopK, setTtsTopK] = useState<number>(
    typeof ttsExtra.top_k === 'number' ? ttsExtra.top_k : 20,
  );
  const [ttsTopP, setTtsTopP] = useState<number>(
    typeof ttsExtra.top_p === 'number' ? ttsExtra.top_p : 0.85,
  );
  const [ttsTemperature, setTtsTemperature] = useState<number>(
    typeof ttsExtra.temperature === 'number' ? ttsExtra.temperature : 0.75,
  );
  const [ttsSpeedFactor, setTtsSpeedFactor] = useState<number>(
    typeof ttsExtra.speed_factor === 'number' ? ttsExtra.speed_factor : 1.0,
  );
  const [ttsEmotionRefs, setTtsEmotionRefs] = useState<Record<string, GptSovitsEmotionRefEntry>>(
    () => {
      const raw = ttsExtra.emotion_refs;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, GptSovitsEmotionRefEntry>;
      }
      return {};
    },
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

  useEffect(() => {
    if (activeSubTab !== 'voice' || ttsMode !== 'local' || localTtsEngine !== 'gpt_sovits') {
      return;
    }
    const trimmedUrl = ttsLocalUrl.trim();
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(trimmedUrl)) {
      return;
    }
    const timer = window.setTimeout(() => {
      void onRefreshGptSovitsServerStatus?.(trimmedUrl);
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeSubTab, ttsMode, localTtsEngine, ttsLocalUrl, onRefreshGptSovitsServerStatus]);

  const currentServerState = gptSovitsServerStatus?.state;
  useEffect(() => {
    if (
      activeSubTab !== 'voice' ||
      ttsMode !== 'local' ||
      localTtsEngine !== 'gpt_sovits' ||
      currentServerState !== 'starting'
    ) {
      return;
    }
    const trimmedUrl = ttsLocalUrl.trim();
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(trimmedUrl)) {
      return;
    }
    const intervalId = window.setInterval(() => {
      void onRefreshGptSovitsServerStatus?.(trimmedUrl);
    }, 1500);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    activeSubTab,
    ttsMode,
    localTtsEngine,
    currentServerState,
    ttsLocalUrl,
    onRefreshGptSovitsServerStatus,
  ]);

  const handleInspectPack = async () => {
    if (!onInspectGptSovitsPack) {
      return;
    }
    const inspected = await onInspectGptSovitsPack(ttsPackDir);
    if (!inspected) {
      return;
    }
    setTtsPackDir(inspected.pack_dir);
    setTtsVariant(inspected.recommended_variant || 'A');
    setTtsPrecision(inspected.recommended_precision || 'fp32');
    const chosenRef =
      inspected.references.find((r) => r.name === inspected.recommended_reference) ??
      inspected.references[0];
    if (chosenRef) {
      setTtsSelectedRefName(chosenRef.name);
      setTtsRefAudioPath(chosenRef.audio_path);
      setTtsPromptText(chosenRef.prompt_text);
    }
  };

  const handleSelectReference = (refName: string) => {
    setTtsSelectedRefName(refName);
    const found = gptSovitsPack?.references.find((r) => r.name === refName);
    if (found) {
      setTtsRefAudioPath(found.audio_path);
      setTtsPromptText(found.prompt_text);
    }
  };

  const handlePreviewVoice = async () => {
    if (isPreviewPlaying) {
      stopPreviewAudio();
      return;
    }
    if (!onPreviewGptSovitsVoice) {
      return;
    }
    const emoOverride = previewEmotion !== 'neutral' ? ttsEmotionRefs[previewEmotion] : undefined;
    const useEmoRef = Boolean(emoOverride?.ref_audio_path?.trim());
    const effectiveRefPath = useEmoRef
      ? (emoOverride?.ref_audio_path.trim() ?? '')
      : ttsRefAudioPath.trim();
    const effectivePromptText = useEmoRef
      ? emoOverride?.prompt_text.trim() || ttsPromptText.trim()
      : ttsPromptText.trim();

    const blob = await onPreviewGptSovitsVoice({
      base_url: ttsLocalUrl.trim() || 'http://127.0.0.1:9880',
      text: PREVIEW_EMOTION_SAMPLES[previewEmotion],
      ref_audio_path: effectiveRefPath,
      prompt_text: effectivePromptText,
      top_k: ttsTopK,
      top_p: ttsTopP,
      temperature: ttsTemperature,
      repetition_penalty: 1.35,
      speed_factor: ttsSpeedFactor,
      text_split_method: 'cut0',
      emotion: previewEmotion,
      intensity: 0.85,
      emotion_prosody_enabled: ttsEmotionProsodyEnabled,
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

  const parsedPortFromUrl = (() => {
    try {
      const u = new URL(ttsLocalUrl.trim() || 'http://127.0.0.1:9880');
      const p = Number(u.port || '9880');
      return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 9880;
    } catch {
      return 9880;
    }
  })();

  const serverRunning =
    gptSovitsServerStatus?.state === 'running' ||
    gptSovitsServerStatus?.state === 'external_running';
  const serverStarting = gptSovitsServerStatus?.state === 'starting';
  const [ttsCloudProvider, setTtsCloudProvider] = useState<
    'openai_tts' | 'fish_audio' | 'gemini_tts'
  >((ttsCloudProfile?.provider as 'openai_tts' | 'fish_audio' | 'gemini_tts') ?? 'openai_tts');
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
      const localExtra = (ttsLocalProfile.extra_config ?? {}) as Record<string, unknown>;
      setTtsRefAudioPath(String(localExtra.ref_audio_path ?? ''));
      setTtsPromptText(String(localExtra.prompt_text ?? ''));
      setTtsPackDir(String(localExtra.pack_dir ?? ''));
      setTtsVariant(String(localExtra.variant ?? 'A'));
      setTtsPrecision(localExtra.precision === 'fp16' ? 'fp16' : 'fp32');
      setTtsSyncFirstAudio(localExtra.sync_first_audio_with_text !== false);
      setTtsAutoStartServer(localExtra.auto_start_server !== false);
      setTtsEmotionProsodyEnabled(localExtra.emotion_prosody_enabled !== false);
      if (typeof localExtra.top_k === 'number') {
        setTtsTopK(localExtra.top_k);
      }
      if (typeof localExtra.top_p === 'number') {
        setTtsTopP(localExtra.top_p);
      }
      if (typeof localExtra.temperature === 'number') {
        setTtsTemperature(localExtra.temperature);
      }
      if (typeof localExtra.speed_factor === 'number') {
        setTtsSpeedFactor(localExtra.speed_factor);
      }
      if (
        localExtra.emotion_refs &&
        typeof localExtra.emotion_refs === 'object' &&
        !Array.isArray(localExtra.emotion_refs)
      ) {
        setTtsEmotionRefs(localExtra.emotion_refs as Record<string, GptSovitsEmotionRefEntry>);
      } else {
        setTtsEmotionRefs({});
      }
    }
    if (ttsOnnxProfile) {
      const onnxExtra = (ttsOnnxProfile.extra_config ?? {}) as Record<string, unknown>;
      setOnnxVoicePackDir(String(onnxExtra.voice_pack_dir ?? ''));
      setOnnxBertDir(String(onnxExtra.bert_model_dir ?? ''));
      setOnnxSoulEngineEnabled(onnxExtra.soul_engine_enabled !== false);
      setOnnxEmotionProsodyEnabled(onnxExtra.emotion_prosody_enabled !== false);
      setOnnxProsodyMode(inferFrontendProsodyMode(onnxExtra));
      setOnnxLengthScale(
        typeof onnxExtra.length_scale === 'number' ? onnxExtra.length_scale : 1.0,
      );
      setOnnxSdpRatio(typeof onnxExtra.sdp_ratio === 'number' ? onnxExtra.sdp_ratio : 0.45);
    }
    if (ttsCloudProfile) {
      setTtsCloudProvider(
        ttsCloudProfile.provider as 'openai_tts' | 'fish_audio' | 'gemini_tts',
      );
      setTtsDisclosureAccepted(ttsCloudProfile.disclosure_accepted);
    }
  }, [activeTtsProfile, ttsLocalProfile, ttsOnnxProfile, ttsCloudProfile]);

  useEffect(() => {
    if (localTtsEngine === 'onnx_sbv2' && onRefreshOnnxBertStatus) {
      void onRefreshOnnxBertStatus(onnxBertDirRef.current.trim() || null);
    }
  }, [localTtsEngine, onRefreshOnnxBertStatus]);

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
              {onSaveAndTestTtsLocal && onSaveAndTestTtsCloud && (
                <div className="settings-section" aria-label="Cấu hình Giọng nói TTS">
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">Giọng nói của Miku</h3>
                      <p className="settings-section-subtitle">
                        Đọc thoại tiếng Nhật tự nhiên, có thể phối trộn độc lập với bộ não AI.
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

                  <div
                    className="settings-mode-grid-2"
                    role="radiogroup"
                    aria-label="Chế độ kết nối TTS"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={ttsMode === 'local'}
                      className={`access-mode-card ${ttsMode === 'local' ? 'active' : ''}`}
                      onClick={() => setTtsMode('local')}
                    >
                      <div className="access-mode-top">
                        <span className="access-mode-label">Chạy trên máy</span>
                        <span className="access-mode-badge">Ngoại tuyến</span>
                      </div>
                      <p className="access-mode-desc">
                        Đọc giọng trực tiếp trên máy bằng gói ONNX hoặc GPT-SoVITS cục bộ.
                      </p>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={ttsMode === 'byok_direct'}
                      className={`access-mode-card ${ttsMode === 'byok_direct' ? 'active' : ''}`}
                      onClick={() => setTtsMode('byok_direct')}
                    >
                      <div className="access-mode-top">
                        <span className="access-mode-label">Dịch vụ đám mây</span>
                        <span className="access-mode-badge">Khóa cá nhân</span>
                      </div>
                      <p className="access-mode-desc">
                        Kết nối OpenAI TTS, Fish Audio hoặc Google Gemini TTS bằng khóa riêng.
                      </p>
                    </button>
                  </div>

                  {ttsMode === 'local' ? (
                    <div className="settings-byok-form">
                      <div
                        className="settings-mode-grid-2"
                        role="radiogroup"
                        aria-label="Chọn động cơ Local TTS"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={localTtsEngine === 'onnx_sbv2'}
                          className={`access-mode-card ${
                            localTtsEngine === 'onnx_sbv2' ? 'active' : ''
                          }`}
                          onClick={() => setLocalTtsEngine('onnx_sbv2')}
                        >
                          <div className="access-mode-top">
                            <span className="access-mode-label">ONNX Nhẹ máy</span>
                            <span className="access-mode-badge">Khuyên dùng</span>
                          </div>
                          <p className="access-mode-desc">
                            Dùng trực tiếp voice.onnx trong gói nhân vật, tự đổi sắc thái cảm xúc.
                          </p>
                        </button>

                        <button
                          type="button"
                          role="radio"
                          aria-checked={localTtsEngine === 'gpt_sovits'}
                          className={`access-mode-card ${
                            localTtsEngine === 'gpt_sovits' ? 'active' : ''
                          }`}
                          onClick={() => setLocalTtsEngine('gpt_sovits')}
                        >
                          <div className="access-mode-top">
                            <span className="access-mode-label">GPT-SoVITS Cao cấp</span>
                            <span className="access-mode-badge">Máy chủ riêng</span>
                          </div>
                          <p className="access-mode-desc">
                            Kết nối máy chủ GPT-SoVITS cục bộ qua http://127.0.0.1:9880.
                          </p>
                        </button>
                      </div>

                      {localTtsEngine === 'onnx_sbv2' ? (
                        <div className="onnx-studio-stack">
                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
                                Gói giọng ONNX (Style-Bert-VITS2)
                              </span>
                              <span
                                className={`onnx-status-pill ${
                                  onnxPackInspection?.ready
                                    ? 'onnx-status-pill--ok'
                                    : onnxPackInspection
                                      ? 'onnx-status-pill--warn'
                                      : ''
                                }`}
                              >
                                {onnxPackInspection
                                  ? onnxPackInspection.ready
                                    ? 'Sẵn sàng'
                                    : 'Cần bổ sung'
                                  : 'Chưa quét'}
                              </span>
                            </div>

                            <div className="settings-field">
                              <span className="settings-field-label">Đường dẫn gói giọng chuẩn</span>
                              <code className="settings-input">
                                {`characters/${characterId}/voice/voice.onnx`}
                              </code>
                            </div>

                            <div className="settings-field">
                              <label className="settings-field-label" htmlFor="onnx-pack-dir-input">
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
                                  disabled={isSubmitting || isOnnxBusy || !onInspectOnnxVoicePack}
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
                                  className="overlay-btn-secondary"
                                  disabled={isSubmitting || isOnnxBusy || !onImportOnnxVoicePack}
                                  onClick={() => onnxArchiveInputRef.current?.click()}
                                >
                                  Nhập gói giọng (.zip / .aicvoice)
                                </button>
                              </div>
                            </div>

                            {onnxPackInspection && (
                              <div className="onnx-status-pills">
                                <span className="onnx-status-pill">
                                  Nguồn: {onnxPackInspection.source_kind}
                                </span>
                                <span className="onnx-status-pill">
                                  Runtime: {onnxPackInspection.active_providers.join(' / ') || 'CPU'}
                                </span>
                                <span
                                  className={`onnx-status-pill ${
                                    onnxPackInspection.g2p_ready
                                      ? 'onnx-status-pill--ok'
                                      : 'onnx-status-pill--warn'
                                  }`}
                                >
                                  G2P: {onnxPackInspection.g2p_ready ? 'Sẵn sàng' : 'Thiếu'}
                                </span>
                                <span className="onnx-status-pill">
                                  SHA-256:{' '}
                                  {onnxPackInspection.sha256_verified
                                    ? 'Đã xác minh'
                                    : 'Chưa có manifest'}
                                </span>
                                {onnxPackInspection.available_styles.length > 0 && (
                                  <span className="onnx-status-pill">
                                    Phong cách: {onnxPackInspection.available_styles.join(', ')}
                                  </span>
                                )}
                              </div>
                            )}

                            {lastImportedOnnxOk && onnxBertStatus && !onnxBertStatus.ready && (
                              <div className="onnx-post-import-hint" role="status">
                                <span className="onnx-post-import-copy">
                                  Đã nhập gói giọng xong. Tải thêm bộ não ngữ điệu DeBERTa để nhân
                                  vật nói có hồn và nhấn nhá tự nhiên nhất.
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

                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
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
                            <label className="settings-field" htmlFor="onnx-bert-dir-input">
                              <span className="settings-field-label">
                                Thư mục DeBERTa ONNX tùy chọn (nếu đã có sẵn trên ổ đĩa)
                              </span>
                              <input
                                id="onnx-bert-dir-input"
                                type="text"
                                className="settings-input vn-mod-pack-input"
                                value={onnxBertDir}
                                onChange={(e) => setOnnxBertDir(e.target.value)}
                                placeholder="Ví dụ: D:\Voices\sbv2-tools\deberta-jp-onnx"
                              />
                            </label>
                            <div className="vn-mod-pack-input-row">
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
                              {!onnxBertStatus?.ready && (
                                <>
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
                                </>
                              )}
                            </div>
                          </div>

                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
                                Biểu cảm giọng 9 cảm xúc &amp; Ngữ điệu
                              </span>
                            </div>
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
                                    onnxPackInspection?.effective_default_prosody
                                  ) {
                                    setOnnxLengthScale(
                                      onnxPackInspection.effective_default_prosody.length_scale,
                                    );
                                    setOnnxSdpRatio(
                                      onnxPackInspection.effective_default_prosody.sdp_ratio,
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
                                  {onnxPackInspection?.prosody_source === 'pack_manifest'
                                    ? 'Chuẩn từ gói mod'
                                    : 'Chuẩn ứng dụng'}
                                </span>
                                <span className="settings-hint">
                                  Tốc độ:{' '}
                                  {(
                                    onnxPackInspection?.effective_default_prosody?.length_scale ??
                                    1.0
                                  ).toFixed(2)}{' '}
                                  · Ngữ điệu:{' '}
                                  {(
                                    onnxPackInspection?.effective_default_prosody?.sdp_ratio ?? 0.45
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
                                      const eff = onnxPackInspection?.effective_default_prosody;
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

                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
                                Nghe thử giọng ONNX theo 9 cảm xúc
                              </span>
                            </div>
                            <div className="vn-mod-pack-input-row">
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
                              <input
                                type="text"
                                className="settings-input vn-mod-pack-input"
                                aria-label="Câu tiếng Nhật nghe thử ONNX"
                                value={onnxPreviewText}
                                onChange={(e) => setOnnxPreviewText(e.target.value)}
                              />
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

                          {onnxCatalog.length > 0 && (
                            <div className="gpt-sovits-card">
                              <div className="gpt-sovits-card-head">
                                <span className="gpt-sovits-card-title">
                                  Tải gói giọng mặc định chính thức
                                </span>
                              </div>
                              <div className="onnx-studio-stack">
                                {onnxCatalog.map((item) => (
                                  <div key={item.character_id} className="vn-mod-pack-input-row">
                                    <span>
                                      {item.label} ({item.size_mb} MB · {item.license})
                                    </span>
                                    {onnxInstallStatus?.character_id === item.character_id &&
                                    onnxInstallStatus.state === 'downloading' ? (
                                      <button
                                        type="button"
                                        className="overlay-btn-secondary"
                                        onClick={() =>
                                          void onCancelOnnxInstall?.(item.character_id)
                                        }
                                      >
                                        Hủy tải ({onnxInstallStatus.percent}%)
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
                                ))}
                              </div>
                            </div>
                          )}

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
                            Bấm nút này để lưu đường dẫn gói giọng và kích hoạt ONNX làm bộ đọc chính
                            (tự khởi động sẵn khi mở app).
                          </p>
                        </div>
                      ) : (
                        <div className="gpt-sovits-manager-stack">
                          {/* Khối 1: Thư mục gói giọng & Máy chủ */}
                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
                                Thư mục gói giọng (BYOV) &amp; Máy chủ
                              </span>
                              <span
                                className={`gpt-sovits-status-pill ${
                                  serverRunning
                                    ? 'is-running'
                                    : serverStarting
                                      ? 'is-starting'
                                      : 'is-stopped'
                                }`}
                                data-testid="gpt-sovits-server-badge"
                              >
                                <span className="gpt-sovits-status-dot" aria-hidden="true" />
                                <span>
                                  {serverRunning
                                    ? 'Đang chạy'
                                    : serverStarting
                                      ? 'Đang khởi động...'
                                      : 'Chưa bật'}
                                </span>
                              </span>
                            </div>

                            <label className="settings-field">
                              <span className="settings-field-label">
                                Thư mục gói giọng (Voice Pack)
                              </span>
                              <div className="settings-key-row">
                                <input
                                  type="text"
                                  className="settings-input"
                                  aria-label="Thư mục gói giọng"
                                  value={ttsPackDir}
                                  onChange={(e) => setTtsPackDir(e.target.value)}
                                  placeholder="Ví dụ: D:\Voices\miku-gpt-sovits (dán đường dẫn vào đây)"
                                />
                                <button
                                  type="button"
                                  className="overlay-btn-secondary"
                                  disabled={
                                    isSubmitting ||
                                    isGptSovitsBusy ||
                                    !ttsPackDir.trim() ||
                                    !onInspectGptSovitsPack
                                  }
                                  onClick={() => {
                                    void handleInspectPack();
                                  }}
                                >
                                  Quét gói giọng
                                </button>
                              </div>
                            </label>

                            <label className="disclosure-checkbox-row">
                              <input
                                type="checkbox"
                                checked={ttsAutoStartServer}
                                onChange={(e) => setTtsAutoStartServer(e.target.checked)}
                              />
                              <span>Tự động bật máy chủ giọng khi mở ứng dụng</span>
                            </label>

                            <div className="settings-actions-row">
                              {!serverRunning ? (
                                <button
                                  type="button"
                                  className="settings-primary-btn"
                                  disabled={
                                    isSubmitting ||
                                    isGptSovitsBusy ||
                                    serverStarting ||
                                    !ttsPackDir.trim() ||
                                    !onStartGptSovitsServer
                                  }
                                  onClick={() => {
                                    void onStartGptSovitsServer?.({
                                      pack_dir: ttsPackDir.trim(),
                                      variant: ttsVariant,
                                      precision: ttsPrecision,
                                      device: 'cuda',
                                      port: parsedPortFromUrl,
                                    });
                                  }}
                                >
                                  Bật máy chủ giọng
                                </button>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="settings-danger-btn"
                                    disabled={
                                      isSubmitting || isGptSovitsBusy || !onStopGptSovitsServer
                                    }
                                    onClick={() => {
                                      void onStopGptSovitsServer?.(parsedPortFromUrl);
                                    }}
                                  >
                                    Tắt máy chủ
                                  </button>
                                  {ttsPackDir.trim() && onStartGptSovitsServer && (
                                    <button
                                      type="button"
                                      className="overlay-btn-secondary"
                                      disabled={isSubmitting || isGptSovitsBusy}
                                      onClick={() => {
                                        void onStartGptSovitsServer({
                                          pack_dir: ttsPackDir.trim(),
                                          variant: ttsVariant,
                                          precision: ttsPrecision,
                                          device: 'cuda',
                                          port: parsedPortFromUrl,
                                        });
                                      }}
                                    >
                                      Áp dụng phiên bản / Khởi động lại
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>

                          {/* Khối 2: Chọn giọng & Chất lượng âm thanh */}
                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">
                                Chọn giọng &amp; Chất lượng âm thanh
                              </span>
                            </div>

                            <div className="settings-fields-row">
                              <label className="settings-field">
                                <span className="settings-field-label">
                                  Phiên bản giọng (Variant)
                                </span>
                                <select
                                  className="settings-select"
                                  aria-label="Phiên bản giọng"
                                  value={ttsVariant}
                                  onChange={(e) => setTtsVariant(e.target.value)}
                                >
                                  {gptSovitsPack && gptSovitsPack.variants.length > 0 ? (
                                    gptSovitsPack.variants.map((v) => (
                                      <option key={v.id} value={v.id}>
                                        {v.id === 'A'
                                          ? 'A — Tự nhiên, rõ tiếng (Khuyên dùng)'
                                          : v.id}
                                      </option>
                                    ))
                                  ) : (
                                    <option value={ttsVariant || 'A'}>
                                      {ttsVariant === 'A' || !ttsVariant
                                        ? 'A — Tự nhiên, rõ tiếng (Khuyên dùng)'
                                        : ttsVariant}
                                    </option>
                                  )}
                                </select>
                              </label>

                              <label className="settings-field">
                                <span className="settings-field-label">Độ sạch âm thanh</span>
                                <select
                                  className="settings-select"
                                  aria-label="Độ sạch âm thanh"
                                  value={ttsPrecision}
                                  onChange={(e) =>
                                    setTtsPrecision(e.target.value === 'fp16' ? 'fp16' : 'fp32')
                                  }
                                >
                                  <option value="fp32">
                                    FP32 — Trong trẻo, chống rè (Khuyên dùng)
                                  </option>
                                  <option value="fp16">FP16 — Nhẹ VRAM</option>
                                </select>
                              </label>
                            </div>

                            {gptSovitsPack && gptSovitsPack.references.length > 0 && (
                              <label className="settings-field">
                                <span className="settings-field-label">Mẫu giọng mặc định</span>
                                <select
                                  className="settings-select"
                                  aria-label="Mẫu giọng mặc định"
                                  value={ttsSelectedRefName}
                                  onChange={(e) => handleSelectReference(e.target.value)}
                                >
                                  {gptSovitsPack.references.map((r) => (
                                    <option key={r.name} value={r.name}>
                                      {`${r.name}${r.seconds ? ` (${r.seconds.toFixed(1)}s)` : ''} — ${
                                        r.prompt_text.slice(0, 42) || r.audio_path
                                      }`}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}

                            <label className="disclosure-checkbox-row">
                              <input
                                type="checkbox"
                                checked={ttsSyncFirstAudio}
                                onChange={(e) => setTtsSyncFirstAudio(e.target.checked)}
                              />
                              <span>
                                Đồng bộ chữ và giọng nói — Chờ câu đầu sẵn sàng để chữ hiện ra
                                cùng lúc Miku cất tiếng.
                              </span>
                            </label>

                            <label className="disclosure-checkbox-row">
                              <input
                                type="checkbox"
                                checked={ttsEmotionProsodyEnabled}
                                onChange={(e) => setTtsEmotionProsodyEnabled(e.target.checked)}
                              />
                              <span>
                                Tự động điều chỉnh ngữ điệu &amp; tốc độ theo cảm xúc
                              </span>
                            </label>
                          </div>

                          {/* Khối 3: Nút hành động chính */}
                          <div className="settings-actions-row">
                            <button
                              type="button"
                              className="settings-primary-btn"
                              disabled={isSubmitting}
                              onClick={() => {
                                const cleanedEmotionRefs: Record<string, GptSovitsEmotionRefEntry> =
                                  {};
                                for (const [emo, entry] of Object.entries(ttsEmotionRefs)) {
                                  if (entry.ref_audio_path.trim()) {
                                    cleanedEmotionRefs[emo] = {
                                      ref_audio_path: entry.ref_audio_path.trim(),
                                      prompt_text: entry.prompt_text.trim(),
                                    };
                                  }
                                }
                                void onSaveAndTestTtsLocal({
                                  ttsEnabled,
                                  baseUrl: ttsLocalUrl,
                                  refAudioPath: ttsRefAudioPath,
                                  promptText: ttsPromptText,
                                  packDir: ttsPackDir,
                                  variant: ttsVariant,
                                  precision: ttsPrecision,
                                  topK: ttsTopK,
                                  topP: ttsTopP,
                                  temperature: ttsTemperature,
                                  repetitionPenalty: 1.35,
                                  speedFactor: ttsSpeedFactor,
                                  textSplitMethod: 'cut0',
                                  syncFirstAudioWithText: ttsSyncFirstAudio,
                                  autoStartServer: ttsAutoStartServer,
                                  emotionProsodyEnabled: ttsEmotionProsodyEnabled,
                                  emotionRefs: cleanedEmotionRefs,
                                });
                              }}
                            >
                              Lưu &amp; Kiểm tra kết nối
                            </button>

                            <select
                              className="settings-select gpt-sovits-preview-select"
                              aria-label="Cảm xúc nghe thử"
                              value={previewEmotion}
                              onChange={(e) =>
                                setPreviewEmotion(
                                  e.target.value as
                                    | 'neutral'
                                    | 'happy'
                                    | 'shy'
                                    | 'pout'
                                    | 'comforting',
                                )
                              }
                            >
                              <option value="neutral">Bình tĩnh</option>
                              <option value="happy">Vui vẻ</option>
                              <option value="shy">Ngại ngùng</option>
                              <option value="comforting">An ủi</option>
                              <option value="pout">Giận dỗi</option>
                            </select>

                            <button
                              type="button"
                              className="overlay-btn-secondary"
                              disabled={isGptSovitsBusy || !onPreviewGptSovitsVoice}
                              onClick={() => {
                                void handlePreviewVoice();
                              }}
                            >
                              {isPreviewPlaying ? 'Dừng nghe thử' : 'Nghe thử giọng'}
                            </button>
                          </div>

                          {/* Khối 4: Tinh chỉnh nâng cao */}
                          <div className="gpt-sovits-card">
                            <div className="gpt-sovits-card-head">
                              <span className="gpt-sovits-card-title">Tinh chỉnh nâng cao</span>
                            </div>

                            <label className="settings-field">
                              <span className="settings-field-label">
                                Địa chỉ GPT-SoVITS cục bộ (127.0.0.1)
                              </span>
                              <input
                                type="text"
                                className="settings-input"
                                aria-label="Địa chỉ máy chủ GPT-SoVITS"
                                value={ttsLocalUrl}
                                onChange={(e) => setTtsLocalUrl(e.target.value)}
                                placeholder="http://127.0.0.1:9880"
                              />
                            </label>

                            <div className="settings-fields-row">
                              <label className="settings-field">
                                <span className="settings-field-label">
                                  Đường dẫn file mẫu (.wav) thủ công
                                </span>
                                <input
                                  type="text"
                                  className="settings-input"
                                  aria-label="Đường dẫn file mẫu (.wav) thủ công"
                                  value={ttsRefAudioPath}
                                  onChange={(e) => setTtsRefAudioPath(e.target.value)}
                                  placeholder="D:\voices\miku_ref.wav"
                                />
                              </label>
                              <label className="settings-field">
                                <span className="settings-field-label">
                                  Câu thoại mẫu tiếng Nhật
                                </span>
                                <input
                                  type="text"
                                  className="settings-input"
                                  aria-label="Câu thoại mẫu tiếng Nhật"
                                  value={ttsPromptText}
                                  onChange={(e) => setTtsPromptText(e.target.value)}
                                  placeholder="こんにちは、中野三玖です。"
                                />
                              </label>
                            </div>

                            <div className="gpt-sovits-params-grid">
                              <label className="settings-field">
                                <span className="settings-field-label">top_k</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={100}
                                  step={1}
                                  className="settings-input"
                                  value={ttsTopK}
                                  onChange={(e) =>
                                    setTtsTopK(Math.max(1, Math.min(100, Number(e.target.value) || 20)))
                                  }
                                />
                              </label>
                              <label className="settings-field">
                                <span className="settings-field-label">top_p</span>
                                <input
                                  type="number"
                                  min={0.1}
                                  max={1.0}
                                  step={0.05}
                                  className="settings-input"
                                  value={ttsTopP}
                                  onChange={(e) =>
                                    setTtsTopP(
                                      Math.max(0.1, Math.min(1.0, Number(e.target.value) || 0.85)),
                                    )
                                  }
                                />
                              </label>
                              <label className="settings-field">
                                <span className="settings-field-label">temperature</span>
                                <input
                                  type="number"
                                  min={0.1}
                                  max={1.5}
                                  step={0.05}
                                  className="settings-input"
                                  value={ttsTemperature}
                                  onChange={(e) =>
                                    setTtsTemperature(
                                      Math.max(0.1, Math.min(1.5, Number(e.target.value) || 0.75)),
                                    )
                                  }
                                />
                              </label>
                              <label className="settings-field">
                                <span className="settings-field-label">speed_factor</span>
                                <input
                                  type="number"
                                  min={0.5}
                                  max={2.0}
                                  step={0.05}
                                  className="settings-input"
                                  value={ttsSpeedFactor}
                                  onChange={(e) =>
                                    setTtsSpeedFactor(
                                      Math.max(0.5, Math.min(2.0, Number(e.target.value) || 1.0)),
                                    )
                                  }
                                />
                              </label>
                            </div>

                            <div className="gpt-sovits-emotion-refs">
                              <span className="settings-field-label">
                                Mẫu giọng riêng theo cảm xúc (để trống sẽ dùng mẫu mặc định)
                              </span>
                              {(
                                [
                                  { key: 'happy', label: 'Vui vẻ' },
                                  { key: 'shy', label: 'Ngại ngùng' },
                                  { key: 'comforting', label: 'An ủi' },
                                  { key: 'pout', label: 'Giận dỗi' },
                                ] as const
                              ).map(({ key, label }) => {
                                const entry = ttsEmotionRefs[key] ?? {
                                  ref_audio_path: '',
                                  prompt_text: '',
                                };
                                return (
                                  <div key={key} className="gpt-sovits-emotion-block">
                                    <div className="gpt-sovits-emotion-row">
                                      <span className="gpt-sovits-emotion-label">{label}</span>
                                      <input
                                        type="text"
                                        className="settings-input"
                                        aria-label={`Mẫu giọng ${label}`}
                                        value={entry.ref_audio_path}
                                        placeholder="Đường dẫn .wav (tùy chọn)"
                                        onChange={(e) =>
                                          setTtsEmotionRefs((prev) => ({
                                            ...prev,
                                            [key]: {
                                              ref_audio_path: e.target.value,
                                              prompt_text: entry.prompt_text,
                                            },
                                          }))
                                        }
                                      />
                                      <input
                                        type="text"
                                        className="settings-input"
                                        aria-label={`Câu thoại mẫu ${label}`}
                                        value={entry.prompt_text}
                                        placeholder="Câu thoại mẫu (tùy chọn)"
                                        onChange={(e) =>
                                          setTtsEmotionRefs((prev) => ({
                                            ...prev,
                                            [key]: {
                                              ref_audio_path: entry.ref_audio_path,
                                              prompt_text: e.target.value,
                                            },
                                          }))
                                        }
                                      />
                                    </div>
                                    {gptSovitsPack && gptSovitsPack.references.length > 0 && (
                                      <select
                                        className="settings-select gpt-sovits-emotion-quick-select"
                                        aria-label={`Chọn nhanh mẫu ${label}`}
                                        value={
                                          gptSovitsPack.references.find(
                                            (r) => r.audio_path === entry.ref_audio_path,
                                          )?.name ?? ''
                                        }
                                        onChange={(e) => {
                                          const pickedName = e.target.value;
                                          if (!pickedName) {
                                            setTtsEmotionRefs((prev) => ({
                                              ...prev,
                                              [key]: { ref_audio_path: '', prompt_text: '' },
                                            }));
                                            return;
                                          }
                                          const refItem = gptSovitsPack.references.find(
                                            (r) => r.name === pickedName,
                                          );
                                          if (refItem) {
                                            setTtsEmotionRefs((prev) => ({
                                              ...prev,
                                              [key]: {
                                                ref_audio_path: refItem.audio_path,
                                                prompt_text: refItem.prompt_text,
                                              },
                                            }));
                                          }
                                        }}
                                      >
                                        <option value="">-- Dùng mẫu mặc định --</option>
                                        {gptSovitsPack.references.map((r) => (
                                          <option key={r.name} value={r.name}>
                                            {`Chọn nhanh từ gói giọng: ${r.name}${
                                              r.prompt_text
                                                ? ` — ${r.prompt_text.slice(0, 32)}`
                                                : ''
                                            }`}
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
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
                          <option value="openai_tts">OpenAI TTS (gpt-4o-mini-tts)</option>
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
                          Đồng ý gửi văn bản tiếng Nhật tới Cloud TTS bằng khóa cá nhân lưu trong
                          Windows Credential Manager.
                        </span>
                      </label>
                      <label className="settings-field">
                        <span className="settings-field-label">Khóa API Cloud TTS</span>
                        <input
                          type="password"
                          className="settings-input"
                          autoComplete="off"
                          spellCheck={false}
                          value={ttsApiKeyInput}
                          onChange={(e) => setTtsApiKeyInput(e.target.value)}
                          placeholder="Nhập khóa API Cloud TTS..."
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
                          <IconTrash size={14} />
                          <span>Xóa khóa TTS</span>
                        </button>
                      </div>
                    </div>
                  )}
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
