import React, { useEffect, useRef, useState } from 'react';
import type { UseAppUpdaterResult } from '../hooks/useAppUpdater';
import type { UseAudioOutputRouteResult } from '../hooks/useAudioOutputRoute';
import type { UseProactiveResult } from '../hooks/useProactive';
import type { UseUserAddressingResult } from '../hooks/useUserAddressing';
import {
  isSttLanguageOption,
  type LlmBrainProvider,
  type ProviderFeedback,
  type SaveAndTestParams,
  type SaveTtsOnnxParams,
  STT_LANGUAGE_OPTIONS,
  type SttLanguageOption,
} from '../hooks/useProviderSettings';
import type {
  AccessModeDescriptor,
  AIAccessMode,
  AudioOutputModePref,
  EmotionKey,
  LlmResponseMode,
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
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconStop,
  IconTrash,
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
  isRefreshingModels?: boolean;
  liveModelProviders?: Record<string, true>;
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
  onSaveSttByok?: (
    sttLanguage?: SttLanguageOption,
    opts?: { background?: boolean },
  ) => Promise<boolean>;
  onSaveSttGroq?: (
    sttLanguage?: SttLanguageOption,
    opts?: { background?: boolean },
  ) => Promise<boolean>;
  onSaveModelOnly?: (params: {
    profileId: string;
    provider?: LlmBrainProvider;
    accessMode?: AIAccessMode;
    baseUrl?: string;
    modelId: string;
    disclosureAccepted: boolean;
    extraConfig?: Record<string, unknown>;
  }) => Promise<boolean>;
  onRefreshModels?: (
    profileId: string,
    provider?: LlmBrainProvider,
    options?: { silent?: boolean; onModelsLoaded?: (models: string[]) => void },
  ) => Promise<boolean>;
  onDeleteCredential: (profileId: string) => Promise<boolean>;
  overlayAutoShowOnMinimize?: boolean;
  overlayAlwaysOnTop?: boolean;
  overlayClickThrough?: boolean;
  onToggleOverlayAutoShow?: (enabled: boolean) => void | Promise<void>;
  onToggleOverlayAlwaysOnTop?: () => void | Promise<void>;
  onToggleOverlayClickThrough?: () => void | Promise<void>;
  onResetOverlayGeometry?: () => void | Promise<void>;
  proactive?: UseProactiveResult;
  appUpdater?: UseAppUpdaterResult;
  audioOutput?: UseAudioOutputRouteResult;
  userAddressing?: UseUserAddressingResult;
  initialTab?: SettingsSubTabId;
  tabNavNonce?: number;
  scrollToRemindersNonce?: number;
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
  defaultDeepModel: string;
  defaultBaseUrl: string;
  keyUrl: string | null;
  keyLinkText: string | null;
  keyPlaceholder: string;
}

const MODEL_SPEED_LABELS: Record<string, string> = {
  'llama-3.3-70b-versatile': 'llama-3.3-70b-versatile · Nhanh',
  'llama-3.1-8b-instant': 'llama-3.1-8b-instant · Siêu nhanh',
  'openai/gpt-oss-120b': 'openai/gpt-oss-120b · Suy luận sâu',
  'qwen/qwen3-32b': 'qwen/qwen3-32b · Suy luận',
  'gemini-2.5-flash': 'gemini-2.5-flash · Nhanh',
  'gemini-2.5-pro': 'gemini-2.5-pro · Suy luận sâu',
  'meta-llama/llama-3.3-70b-instruct:free': 'meta-llama/llama-3.3-70b-instruct:free · Nhanh',
  'qwen/qwen3-32b:free': 'qwen/qwen3-32b:free · Suy luận',
};

const GEMINI_NON_CHAT_TOKENS = [
  'embedding',
  'aqa',
  'imagen',
  'veo',
  'tts',
  'transcribe',
  'audio',
  'robotics',
  'computer-use',
  'deep-research',
  'nano-banana',
  'omni',
  'gemma',
  'learnlm',
  'lyria',
  'chirp',
  'bison',
  'gecko',
  'palm',
  '-image',
  'customtools',
] as const;

const GROQ_NON_CHAT_TOKENS = [
  'safeguard',
  'guard',
  'whisper',
  'tts',
  'playai',
  'orpheus',
  'moderation',
  'embedding',
  'transcribe',
  'audio',
  'speech',
] as const;

const GENERIC_OAI_NON_CHAT_TOKENS = [
  'embedding',
  'embed',
  'whisper',
  'tts',
  'moderation',
  'rerank',
] as const;

function isNonChatGeminiModel(modelId: string): boolean {
  const lowered = modelId.trim().toLowerCase();
  return (
    !lowered ||
    !lowered.startsWith('gemini-') ||
    GEMINI_NON_CHAT_TOKENS.some((tok) => lowered.includes(tok))
  );
}

function filterChatModels(provider: LlmBrainProvider, models: string[]): string[] {
  if (provider === 'gemini') {
    return models.filter((m) => !isNonChatGeminiModel(m));
  }
  const tokens = provider === 'groq' ? GROQ_NON_CHAT_TOKENS : GENERIC_OAI_NON_CHAT_TOKENS;
  return models.filter((m) => {
    const lowered = m.trim().toLowerCase();
    return lowered.length > 0 && !tokens.some((tok) => lowered.includes(tok));
  });
}

function classifyChatModelTier(modelId: string): 'fast' | 'deep' | 'balanced' {
  const lowered = modelId.trim().toLowerCase();
  if (!lowered || lowered.includes('allam')) {
    return 'balanced';
  }
  const tokens = new Set(lowered.split(/[^a-z0-9]+/).filter(Boolean));
  const isTiny =
    ['mini', 'nano', '8b', '7b', '4b'].some((t) => tokens.has(t)) ||
    lowered.includes('flash-lite');
  if (!isTiny) {
    const deepSignals = [
      'gpt-oss',
      'qwen3',
      'deepseek-r1',
      'qwq',
      'thinking',
      'reason',
      '/o1',
      '/o3',
      'maverick',
      'opus',
      'sonnet',
      'ultra',
      '120b',
    ];
    if (deepSignals.some((sig) => lowered.includes(sig)) || tokens.has('pro')) {
      return 'deep';
    }
    if (lowered.includes('70b') && !lowered.includes('versatile') && !lowered.includes('instruct')) {
      return 'deep';
    }
  }
  const fastSignals = ['flash-lite', 'flash', 'instant', 'haiku', 'scout', 'versatile'];
  if (fastSignals.some((sig) => lowered.includes(sig))) {
    return 'fast';
  }
  if (
    tokens.has('mini') ||
    tokens.has('nano') ||
    tokens.has('lite') ||
    tokens.has('8b') ||
    tokens.has('7b') ||
    tokens.has('4b')
  ) {
    return 'fast';
  }
  return 'balanced';
}

function isPreviewLike(modelId: string): boolean {
  const lowered = modelId.trim().toLowerCase();
  return lowered.includes('preview') || lowered.includes('exp') || lowered.includes('latest');
}

function parseGeminiVersionKey(modelId: string): [number, number] {
  const match = modelId.trim().toLowerCase().match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (!match) {
    return [0, 0];
  }
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] ? Number.parseInt(match[2], 10) : 0;
  return [-major, -minor];
}

function compareSortTuples(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function pickSmartBrainPair(
  provider: LlmBrainProvider,
  liveModels: string[],
): { fastModel: string; deepModel: string } {
  const unique = Array.from(new Set(liveModels.map((m) => m.trim()).filter(Boolean)));
  if (unique.length === 0) {
    const preset = BRAIN_PRESETS[provider];
    return { fastModel: preset.defaultModel, deepModel: preset.defaultDeepModel };
  }
  const sortKey = (modelId: string, lane: 'fast' | 'deep'): number[] => {
    const lowered = modelId.toLowerCase();
    if (lowered.includes('allam')) {
      return [3, 0, 0, 0, 0];
    }
    const tier = classifyChatModelTier(modelId);
    const previewPen = isPreviewLike(lowered) ? 1 : 0;
    const [verMajor, verMinor] = parseGeminiVersionKey(lowered);
    const tokens = new Set(lowered.split(/[^a-z0-9]+/).filter(Boolean));
    if (lane === 'fast') {
      if (tier === 'fast') {
        const sub =
          provider === 'gemini'
            ? lowered.includes('flash-lite')
              ? 0
              : lowered.includes('flash')
                ? 1
                : 2
            : lowered.includes('instant')
              ? 0
              : lowered.includes('versatile')
                ? 1
                : 2;
        return [0, previewPen, sub, verMajor, verMinor];
      }
      if (tier === 'balanced') {
        return [1, previewPen, 0, verMajor, verMinor];
      }
      const sub =
        lowered.includes('qwen3') || lowered.includes('27b') || lowered.includes('32b')
          ? 0
          : lowered.includes('70b') || lowered.includes('maverick') || lowered.includes('sonnet')
            ? 1
            : lowered.includes('gpt-oss-20b') || (lowered.includes('gpt-oss') && tokens.has('20b'))
              ? 3
              : 2;
      return [2, sub, previewPen, verMajor, verMinor];
    }
    if (tier === 'deep') {
      if (lowered.includes('gpt-oss-20b') || (lowered.includes('gpt-oss') && tokens.has('20b'))) {
        return [0, 3, previewPen, verMajor, verMinor];
      }
      if (lowered.includes('120b') || lowered.includes('opus') || lowered.includes('ultra')) {
        return [0, 0, previewPen, verMajor, verMinor];
      }
      if (tokens.has('pro')) {
        return [0, previewPen ? 2 : 0, previewPen, verMajor, verMinor];
      }
      if (
        ['qwen3', 'deepseek-r1', 'qwq', '70b', 'maverick', 'sonnet'].some((sig) =>
          lowered.includes(sig),
        )
      ) {
        return [0, 1, previewPen, verMajor, verMinor];
      }
      return [0, 2, previewPen, verMajor, verMinor];
    }
    if (tier === 'balanced') {
      return [1, previewPen, 0, verMajor, verMinor];
    }
    const sub = lowered.includes('flash-lite') ? 0 : lowered.includes('flash') ? 1 : 2;
    return [2, previewPen, sub, verMajor, verMinor];
  };
  const fastRanked = [...unique].sort((a, b) =>
    compareSortTuples(sortKey(a, 'fast'), sortKey(b, 'fast')),
  );
  const deepRanked = [...unique].sort((a, b) =>
    compareSortTuples(sortKey(a, 'deep'), sortKey(b, 'deep')),
  );
  return { fastModel: fastRanked[0], deepModel: deepRanked[0] };
}

function formatModelOptionLabel(modelId: string, lane: 'fast' | 'deep' = 'deep'): string {
  const tier = classifyChatModelTier(modelId);
  if (lane === 'fast') {
    if (isReasoningModelId(modelId) || tier === 'deep') {
      return `${modelId} · Chế độ nhanh`;
    }
    if (MODEL_SPEED_LABELS[modelId]) {
      return MODEL_SPEED_LABELS[modelId];
    }
    if (tier === 'fast') {
      return `${modelId} · Nhanh`;
    }
    return modelId;
  }
  if (MODEL_SPEED_LABELS[modelId]) {
    return MODEL_SPEED_LABELS[modelId];
  }
  if (tier === 'fast') {
    return `${modelId} · Nhanh`;
  }
  if (tier === 'deep') {
    return `${modelId} · Suy luận`;
  }
  return modelId;
}

const REASONING_MODEL_TOKENS = ['gpt-oss', 'qwen3', 'deepseek-r1', 'qwq', '/o1', '/o3'] as const;

function isReasoningModelId(modelId: string): boolean {
  const lowered = modelId.trim().toLowerCase();
  if (!lowered) {
    return false;
  }
  return REASONING_MODEL_TOKENS.some((token) => lowered.includes(token));
}

function resolveInitialLaneModels(
  provider: LlmBrainProvider,
  profile: ProviderProfilePublic | null,
  preset: BrainPreset,
): { fastModel: string; deepModel: string } {
  const extra = (profile?.extra_config ?? {}) as Record<string, unknown>;
  const savedFast =
    typeof extra.fast_model_id === 'string' && extra.fast_model_id.trim()
      ? extra.fast_model_id.trim()
      : null;
  const savedDeep =
    typeof extra.deep_model_id === 'string' && extra.deep_model_id.trim()
      ? extra.deep_model_id.trim()
      : null;
  const rawModel = profile?.model_id?.trim() || '';

  if (provider === 'groq' || provider === 'openrouter') {
    if (rawModel && isReasoningModelId(rawModel)) {
      return {
        fastModel: savedFast ?? preset.defaultModel,
        deepModel: savedDeep ?? rawModel,
      };
    }
    return {
      fastModel: savedFast ?? (rawModel || preset.defaultModel),
      deepModel: savedDeep ?? preset.defaultDeepModel,
    };
  }

  return {
    fastModel: savedFast ?? (rawModel || preset.defaultModel),
    deepModel: savedDeep ?? (rawModel || preset.defaultDeepModel),
  };
}

const RESPONSE_MODE_OPTIONS: ReadonlyArray<{
  mode: LlmResponseMode;
  label: string;
  hint: string;
}> = [
  {
    mode: 'auto',
    label: 'Tự động',
    hint: 'Trò chuyện thường trả lời nhanh; câu khó hoặc tâm sự tự chuyển sang suy nghĩ kỹ',
  },
  {
    mode: 'fast',
    label: 'Nhanh',
    hint: 'Ưu tiên phản hồi nhanh cho mọi cuộc trò chuyện',
  },
  {
    mode: 'deep',
    label: 'Suy nghĩ kỹ',
    hint: 'Luôn dùng mô hình mạnh để phân tích và trả lời sâu hơn',
  },
];

const BRAIN_PRESETS: Record<LlmBrainProvider, BrainPreset> = {
  groq: {
    provider: 'groq',
    profileId: 'llm_groq_default',
    accessMode: 'byok_direct',
    label: 'Groq — Miễn phí & Siêu nhanh',
    shortName: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultDeepModel: 'openai/gpt-oss-120b',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    keyLinkText: 'Lấy khoá Groq miễn phí',
    keyPlaceholder: 'Nhập khoá Groq (gsk_…)',
  },
  gemini: {
    provider: 'gemini',
    profileId: 'llm_gemini_default',
    accessMode: 'byok_direct',
    label: 'Google Gemini',
    shortName: 'Gemini',
    defaultModel: 'gemini-2.5-flash',
    defaultDeepModel: 'gemini-2.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLinkText: 'Lấy khoá Gemini miễn phí',
    keyPlaceholder: 'Nhập khoá Gemini (AIza…)',
  },
  openrouter: {
    provider: 'openrouter',
    profileId: 'llm_openrouter_default',
    accessMode: 'byok_direct',
    label: 'OpenRouter (Free Tier)',
    shortName: 'OpenRouter',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    defaultDeepModel: 'qwen/qwen3-32b:free',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    keyLinkText: 'Lấy khoá OpenRouter',
    keyPlaceholder: 'Nhập khoá OpenRouter (sk-or-…)',
  },
  ollama: {
    provider: 'ollama',
    profileId: 'llm_ollama_default',
    accessMode: 'local',
    label: 'Ollama (Chạy trên máy)',
    shortName: 'Ollama',
    defaultModel: 'qwen2.5:7b',
    defaultDeepModel: 'qwen2.5:7b',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    keyUrl: null,
    keyLinkText: null,
    keyPlaceholder: '',
  },
};

const STATUS_LABELS: Record<ProviderProfileStatus, { label: string }> = {
  missing: { label: 'Chưa lưu' },
  configured: { label: 'Đã kết nối' },
  connection_failed: { label: 'Lỗi kết nối' },
  needs_reauth: { label: 'Cần xác thực lại' },
};

const VOICE_PREVIEW_CHIPS: Array<{ emotion: EmotionKey; label: string }> = [
  { emotion: 'neutral', label: 'Bình tĩnh' },
  { emotion: 'happy', label: 'Vui vẻ' },
  { emotion: 'sad', label: 'Buồn' },
  { emotion: 'shy', label: 'Ngại ngùng' },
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

const IconSlidersInline: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M2.5 4.5h11M2.5 11.5h11" />
    <circle cx="5.5" cy="4.5" r="1.5" fill="var(--bg-canvas, #080c14)" />
    <circle cx="10.5" cy="11.5" r="1.5" fill="var(--bg-canvas, #080c14)" />
  </svg>
);

const IconEyeInline: React.FC<{ open: boolean }> = ({ open }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M1.5 8C2.9 5.1 5.3 3.7 8 3.7C10.7 3.7 13.1 5.1 14.5 8C13.1 10.9 10.7 12.3 8 12.3C5.3 12.3 2.9 10.9 1.5 8Z"
      stroke="currentColor"
      strokeWidth="1.2"
    />
    <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.2" />
    {!open && <path d="M2.5 13.5L13.5 2.5" stroke="currentColor" strokeWidth="1.2" />}
  </svg>
);

export const ProviderSettingsPanel: React.FC<ProviderSettingsPanelProps> = ({
  profiles,
  supportedModels,
  config,
  vaultAvailable,
  vaultError,
  isLoading,
  isSubmitting,
  isRefreshingModels = false,
  liveModelProviders = {},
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
  onSaveModelOnly,
  onRefreshModels,
  onDeleteCredential,
  overlayAutoShowOnMinimize = true,
  overlayAlwaysOnTop = true,
  overlayClickThrough = false,
  onToggleOverlayAutoShow,
  onToggleOverlayAlwaysOnTop,
  onToggleOverlayClickThrough,
  onResetOverlayGeometry,
  proactive,
  appUpdater,
  audioOutput,
  userAddressing,
  initialTab = 'brain',
  tabNavNonce = 0,
  scrollToRemindersNonce = 0,
  onBackToStage,
}) => {
  const shortName = characterId === 'sora_kurosaki' ? 'Sora' : 'Miku';

  const subTabs: Array<{ id: SettingsSubTabId; label: string; subtitle: string }> = [
    {
      id: 'brain',
      label: `Cách ${shortName} suy nghĩ`,
      subtitle: 'Bộ não AI · Cách xưng hô',
    },
    {
      id: 'voice',
      label: 'Giọng nói & lắng nghe',
      subtitle: `Giọng ${shortName} · Micro`,
    },
    {
      id: 'sticker',
      label: 'Sticker màn hình',
      subtitle: 'Tự hiện · Luôn nổi · Khoá chạm',
    },
    {
      id: 'proactive',
      label: 'Nhắc nhở nhẹ nhàng',
      subtitle: 'Giờ yên tĩnh · Hẹn giờ',
    },
    {
      id: 'updates',
      label: 'Cập nhật',
      subtitle: 'Phiên bản · Có gì mới',
    },
  ];

  const [activeSubTab, setActiveSubTab] = useState<SettingsSubTabId>(initialTab);
  const [addrUserName, setAddrUserName] = useState(userAddressing?.profile.user_name ?? '');
  const [addrUserPronoun, setAddrUserPronoun] = useState(
    userAddressing?.profile.user_pronoun ?? 'cậu',
  );
  const [addrAssistantPronoun, setAddrAssistantPronoun] = useState(
    userAddressing?.profile.assistant_pronoun ?? 'mình',
  );

  const hasUserAddressing = Boolean(userAddressing);
  const syncedAddrName = userAddressing?.profile.user_name ?? '';
  const syncedAddrUserPronoun = userAddressing?.profile.user_pronoun ?? 'cậu';
  const syncedAddrAssistantPronoun = userAddressing?.profile.assistant_pronoun ?? 'mình';
  const focusedAddrFieldRef = useRef<'name' | 'userPronoun' | 'assistantPronoun' | null>(null);
  const lastSavedAddrRef = useRef({
    name: syncedAddrName,
    userPronoun: syncedAddrUserPronoun,
    assistantPronoun: syncedAddrAssistantPronoun,
  });

  useEffect(() => {
    if (!hasUserAddressing) return;
    lastSavedAddrRef.current.name = syncedAddrName;
    if (focusedAddrFieldRef.current !== 'name') {
      setAddrUserName(syncedAddrName);
    }
  }, [hasUserAddressing, syncedAddrName]);

  useEffect(() => {
    if (!hasUserAddressing) return;
    lastSavedAddrRef.current.userPronoun = syncedAddrUserPronoun;
    if (focusedAddrFieldRef.current !== 'userPronoun') {
      setAddrUserPronoun(syncedAddrUserPronoun);
    }
  }, [hasUserAddressing, syncedAddrUserPronoun]);

  useEffect(() => {
    if (!hasUserAddressing) return;
    lastSavedAddrRef.current.assistantPronoun = syncedAddrAssistantPronoun;
    if (focusedAddrFieldRef.current !== 'assistantPronoun') {
      setAddrAssistantPronoun(syncedAddrAssistantPronoun);
    }
  }, [hasUserAddressing, syncedAddrAssistantPronoun]);

  const handleAddressingBlur = () => {
    if (!userAddressing) {
      return;
    }
    const trimmedName = addrUserName.trim();
    const trimmedUserPronoun = addrUserPronoun.trim();
    const trimmedAssistantPronoun = addrAssistantPronoun.trim();

    if (trimmedUserPronoun.length === 0) {
      setAddrUserPronoun(lastSavedAddrRef.current.userPronoun);
      return;
    }
    if (trimmedAssistantPronoun.length === 0) {
      setAddrAssistantPronoun(lastSavedAddrRef.current.assistantPronoun);
      return;
    }
    if (
      trimmedName === lastSavedAddrRef.current.name &&
      trimmedUserPronoun === lastSavedAddrRef.current.userPronoun &&
      trimmedAssistantPronoun === lastSavedAddrRef.current.assistantPronoun
    ) {
      return;
    }

    const prevSaved = { ...lastSavedAddrRef.current };
    lastSavedAddrRef.current = {
      name: trimmedName,
      userPronoun: trimmedUserPronoun,
      assistantPronoun: trimmedAssistantPronoun,
    };
    setAddrUserName(trimmedName);
    setAddrUserPronoun(trimmedUserPronoun);
    setAddrAssistantPronoun(trimmedAssistantPronoun);

    void userAddressing
      .saveAddressing({
        user_name: trimmedName,
        user_pronoun: trimmedUserPronoun,
        assistant_pronoun: trimmedAssistantPronoun,
        has_configured: true,
      })
      .then((ok) => {
        if (!ok) {
          lastSavedAddrRef.current = prevSaved;
        }
      });
  };
  const [dismissedFeedback, setDismissedFeedback] = useState<ProviderFeedback | null>(null);
  const activeFeedback = feedback && feedback !== dismissedFeedback ? feedback : null;

  useEffect(() => {
    if (tabNavNonce > 0) {
      setActiveSubTab(initialTab);
    }
  }, [initialTab, tabNavNonce]);

  const handleSelectSubTab = (tabId: SettingsSubTabId) => {
    if (tabId !== activeSubTab) {
      if (feedback) {
        setDismissedFeedback(feedback);
      }
      userAddressing?.clearFeedback();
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

  const sttGroqProfile = profiles.find((p) => p.profile_id === 'stt_groq_default') ?? null;
  const sttByokProfile = profiles.find((p) => p.profile_id === 'stt_gemini_default') ?? null;
  const activeSttProfile =
    profiles.find(
      (p) =>
        p.capability === 'stt' &&
        p.access_mode !== 'local' &&
        p.profile_id !== 'stt_local_default' &&
        (p.extra_config as { stt_active?: boolean } | undefined)?.stt_active !== false,
    ) ??
    sttGroqProfile ??
    sttByokProfile ??
    null;

  const hasKeyedGeminiLlmProfile = llmProfiles.some(
    (p) => p.provider === 'gemini' && p.access_mode === 'byok_direct' && p.has_credential,
  );

  const parseSttLanguage = (raw: unknown): SttLanguageOption =>
    isSttLanguageOption(raw) ? raw : 'vi';

  const [sttCloudEngine, setSttCloudEngine] = useState<'groq' | 'gemini'>(
    activeSttProfile
      ? activeSttProfile.profile_id === 'stt_gemini_default'
        ? 'gemini'
        : 'groq'
      : hasKeyedGeminiLlmProfile || activeLlmProfile?.provider === 'gemini'
        ? 'gemini'
        : 'groq',
  );
  const [sttLanguage, setSttLanguage] = useState<SttLanguageOption>(
    parseSttLanguage(
      (activeSttProfile?.extra_config as { stt_language?: unknown } | undefined)?.stt_language,
    ),
  );
  const [sttAdvancedOpen, setSttAdvancedOpen] = useState(false);

  useEffect(() => {
    if (activeSttProfile) {
      if (activeSttProfile.profile_id === 'stt_gemini_default') {
        setSttCloudEngine('gemini');
      } else if (activeSttProfile.profile_id === 'stt_groq_default') {
        setSttCloudEngine('groq');
      }
      const savedLang = (activeSttProfile.extra_config as { stt_language?: unknown } | undefined)
        ?.stt_language;
      if (isSttLanguageOption(savedLang)) {
        setSttLanguage(savedLang);
      }
      return;
    }
    if (hasKeyedGeminiLlmProfile || activeLlmProfile?.provider === 'gemini') {
      setSttCloudEngine('gemini');
    } else if (activeLlmProfile?.provider === 'groq') {
      setSttCloudEngine('groq');
    }
  }, [activeSttProfile, hasKeyedGeminiLlmProfile, activeLlmProfile?.provider]);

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
  const selectedBrainExtra = (selectedBrainProfile?.extra_config ?? {}) as Record<string, unknown>;
  const parseResponseMode = (raw: unknown): LlmResponseMode =>
    raw === 'fast' || raw === 'deep' || raw === 'auto' ? raw : 'auto';
  const [responseMode, setResponseMode] = useState<LlmResponseMode>(
    parseResponseMode(selectedBrainExtra.response_mode),
  );
  const initialLaneModels = resolveInitialLaneModels(
    selectedProvider,
    selectedBrainProfile,
    currentPreset,
  );
  const [selectedModel, setSelectedModel] = useState<string>(initialLaneModels.fastModel);
  const [selectedDeepModel, setSelectedDeepModel] = useState<string>(initialLaneModels.deepModel);
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string>(
    selectedBrainProfile?.base_url ?? currentPreset.defaultBaseUrl,
  );
  const [disclosureAccepted, setDisclosureAccepted] = useState<boolean>(
    selectedBrainProfile?.disclosure_accepted ?? false,
  );
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [deadModelNotice, setDeadModelNotice] = useState<string | null>(null);
  const selectedProviderRef = useRef<LlmBrainProvider>(selectedProvider);
  selectedProviderRef.current = selectedProvider;
  const autoRefreshedProfilesRef = useRef<Set<string>>(new Set());
  const pendingSwitchProfileRef = useRef<string | null>(null);

  const hasLiveModels = Boolean(liveModelProviders[selectedProvider]);
  const rawAvailableBrainModels = supportedModels[selectedProvider] ?? [currentPreset.defaultModel];
  const availableBrainModels = filterChatModels(selectedProvider, rawAvailableBrainModels);
  const modelOptions =
    hasLiveModels && availableBrainModels.length > 0
      ? availableBrainModels
      : availableBrainModels.includes(selectedModel)
        ? availableBrainModels
        : [selectedModel, ...availableBrainModels].filter((m) => m.trim().length > 0);
  const deepModelOptions =
    hasLiveModels && availableBrainModels.length > 0
      ? availableBrainModels
      : Array.from(
          new Set([selectedDeepModel, currentPreset.defaultDeepModel, ...availableBrainModels]),
        ).filter((m) => m.trim().length > 0);

  const autoSaveBrainModels = (next: {
    responseMode?: LlmResponseMode;
    fastModel?: string;
    deepModel?: string;
  }) => {
    if (
      !(isLocalOllama || hasCredential) ||
      !onSaveModelOnly ||
      !(isLocalOllama || vaultAvailable) ||
      isSubmitting
    ) {
      return;
    }
    const nextRm = next.responseMode ?? responseMode;
    const nextFast = (next.fastModel ?? selectedModel).trim();
    const nextDeep = (next.deepModel ?? selectedDeepModel).trim();
    const nextPrimary = nextRm === 'deep' && !isLocalOllama ? nextDeep : nextFast;
    if (!nextPrimary) {
      return;
    }
    void onSaveModelOnly({
      profileId,
      provider: selectedProvider,
      accessMode: isLocalOllama ? 'local' : 'byok_direct',
      baseUrl: selectedBaseUrl,
      modelId: nextPrimary,
      disclosureAccepted: isLocalOllama ? true : disclosureAccepted,
      extraConfig: {
        response_mode: nextRm,
        fast_model_id: nextFast,
        deep_model_id: isLocalOllama ? nextFast : nextDeep,
      },
    });
  };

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
    const nextExtra = (selectedBrainProfile?.extra_config ?? {}) as Record<string, unknown>;
    const laneModels = resolveInitialLaneModels(selectedProvider, selectedBrainProfile, preset);
    setSelectedMode(preset.accessMode);
    setSelectedModel(laneModels.fastModel);
    setSelectedBaseUrl(selectedBrainProfile?.base_url ?? preset.defaultBaseUrl);
    setDisclosureAccepted(selectedBrainProfile?.disclosure_accepted ?? false);
    const nextRm = nextExtra.response_mode;
    setResponseMode(nextRm === 'fast' || nextRm === 'deep' || nextRm === 'auto' ? nextRm : 'auto');
    setSelectedDeepModel(laneModels.deepModel);
  }, [
    selectedProvider,
    selectedBrainProfile?.profile_id,
    selectedBrainProfile?.model_id,
    selectedBrainProfile?.base_url,
    selectedBrainProfile?.disclosure_accepted,
    selectedBrainProfile?.extra_config,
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
      .catch(() => {})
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

  const voiceReadyStatusText = activeOnnxPackInspection
    ? activeOnnxPackInspection.ready
      ? 'Sẵn sàng'
      : 'Cần nhập gói giọng'
    : isAutoInspecting
      ? 'Đang kiểm tra…'
      : 'Sẵn sàng khi cài gói giọng';

  const currentStatus: ProviderProfileStatus = selectedBrainProfile?.status ?? 'missing';
  const statusInfo = STATUS_LABELS[currentStatus];
  const hasCredential = selectedBrainProfile?.has_credential ?? false;
  const profileId = selectedBrainProfile?.profile_id ?? currentPreset.profileId;
  const isLocalOllama = selectedProvider === 'ollama';
  const isEditingDeepInPrimary = responseMode === 'deep' && !isLocalOllama;
  const effectivePrimaryModel = isEditingDeepInPrimary ? selectedDeepModel : selectedModel;

  const canSubmit =
    !isSubmitting &&
    (isLocalOllama
      ? selectedModel.trim().length > 0
      : vaultAvailable &&
        selectedMode === 'byok_direct' &&
        (apiKeyInput.trim().length > 0 ? disclosureAccepted : hasCredential));

  const isSelectedProfileReady =
    selectedBrainProfile != null &&
    (selectedProvider === 'ollama'
      ? selectedBrainProfile.status === 'configured'
      : selectedBrainProfile.has_credential && selectedBrainProfile.disclosure_accepted);

  const handleLiveModelsLoaded = (
    brain: LlmBrainProvider,
    targetProfile: ProviderProfilePublic | null,
    rawLiveModels: string[],
  ) => {
    const filtered = filterChatModels(brain, rawLiveModels);
    if (filtered.length === 0) {
      return;
    }
    const preset = BRAIN_PRESETS[brain];
    const extra = (targetProfile?.extra_config ?? {}) as Record<string, unknown>;
    const rm = parseResponseMode(extra.response_mode);
    const lanes = resolveInitialLaneModels(brain, targetProfile, preset);
    const isOllama = brain === 'ollama';

    const fastDead = !filtered.includes(lanes.fastModel);
    const deepDead = !isOllama && !filtered.includes(lanes.deepModel);
    if (!fastDead && !deepDead) {
      return;
    }
    const smartPair = pickSmartBrainPair(brain, filtered);
    const recoveredFast = fastDead ? smartPair.fastModel : lanes.fastModel;
    const recoveredDeep = isOllama
      ? recoveredFast
      : deepDead
        ? smartPair.deepModel
        : lanes.deepModel;
    if (selectedProviderRef.current === brain) {
      setSelectedModel(recoveredFast);
      setSelectedDeepModel(recoveredDeep);
      setDeadModelNotice(
        `Mô hình cũ không còn khả dụng, đã tự chuyển sang ${recoveredFast}.`,
      );
    }
    if (targetProfile && onSaveModelOnly && (isOllama || vaultAvailable)) {
      const nextPrimary = rm === 'deep' && !isOllama ? recoveredDeep : recoveredFast;
      void onSaveModelOnly({
        profileId: targetProfile.profile_id,
        provider: brain,
        accessMode: isOllama ? 'local' : 'byok_direct',
        baseUrl: targetProfile.base_url,
        modelId: nextPrimary,
        disclosureAccepted: isOllama ? true : targetProfile.disclosure_accepted,
        extraConfig: {
          response_mode: rm,
          fast_model_id: recoveredFast,
          deep_model_id: recoveredDeep,
        },
      });
    }
  };

  const triggerSilentModelRefresh = (
    brain: LlmBrainProvider,
    targetProfile: ProviderProfilePublic,
  ) => {
    if (!onRefreshModels) {
      return;
    }
    if (autoRefreshedProfilesRef.current.has(targetProfile.profile_id)) {
      return;
    }
    autoRefreshedProfilesRef.current.add(targetProfile.profile_id);

    void onRefreshModels(targetProfile.profile_id, brain, {
      silent: true,
      onModelsLoaded: (rawLiveModels) => {
        handleLiveModelsLoaded(brain, targetProfile, rawLiveModels);
      },
    });
  };

  useEffect(() => {
    if (activeSubTab !== 'brain' || !isSelectedProfileReady || !selectedBrainProfile) {
      return;
    }
    if (pendingSwitchProfileRef.current === selectedBrainProfile.profile_id) {
      return;
    }
    triggerSilentModelRefresh(selectedProvider, selectedBrainProfile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSubTab, selectedProvider, selectedBrainProfile?.profile_id, isSelectedProfileReady]);

  const handleSelectBrain = (brain: LlmBrainProvider) => {
    setSelectedProvider(brain);
    setApiKeyInput('');
    setDeadModelNotice(null);

    const nextPreset = BRAIN_PRESETS[brain];
    const targetProfile =
      llmProfiles.find((p) => p.profile_id === nextPreset.profileId) ??
      llmProfiles.find((p) => p.provider === brain) ??
      null;
    const isOllama = brain === 'ollama';
    const isTargetReady =
      targetProfile != null &&
      (isOllama
        ? targetProfile.status === 'configured'
        : targetProfile.has_credential && targetProfile.disclosure_accepted);

    if (!isTargetReady || !targetProfile) {
      return;
    }

    const isTargetAlreadyActive =
      (targetProfile.extra_config as { llm_active?: boolean } | undefined)?.llm_active === true;

    if (!isTargetAlreadyActive && onSaveModelOnly && (isOllama || vaultAvailable)) {
      const nextExtra = (targetProfile.extra_config ?? {}) as Record<string, unknown>;
      const nextRespMode = parseResponseMode(nextExtra.response_mode);
      const nextLanes = resolveInitialLaneModels(brain, targetProfile, nextPreset);
      let nextFast = nextLanes.fastModel;
      let nextDeep = isOllama ? nextLanes.fastModel : nextLanes.deepModel;
      if (liveModelProviders[brain]) {
        const liveFiltered = filterChatModels(brain, supportedModels[brain] ?? []);
        if (liveFiltered.length > 0) {
          const smart = pickSmartBrainPair(brain, liveFiltered);
          if (!liveFiltered.includes(nextFast)) {
            nextFast = smart.fastModel;
          }
          if (!isOllama && !liveFiltered.includes(nextDeep)) {
            nextDeep = smart.deepModel;
          }
        }
      }
      const nextPrimary = nextRespMode === 'deep' && !isOllama ? nextDeep : nextFast;
      const switchingProfileId = targetProfile.profile_id;
      pendingSwitchProfileRef.current = switchingProfileId;
      void onSaveModelOnly({
        profileId: switchingProfileId,
        provider: brain,
        accessMode: isOllama ? 'local' : 'byok_direct',
        baseUrl: targetProfile.base_url,
        modelId: nextPrimary,
        disclosureAccepted: isOllama ? true : targetProfile.disclosure_accepted,
        extraConfig: {
          response_mode: nextRespMode,
          fast_model_id: nextFast,
          deep_model_id: nextDeep,
        },
      })
        .then((savedOk) => {
          if (pendingSwitchProfileRef.current === switchingProfileId) {
            pendingSwitchProfileRef.current = null;
          }
          if (savedOk && selectedProviderRef.current === brain) {
            triggerSilentModelRefresh(brain, {
              ...targetProfile,
              model_id: nextPrimary,
              extra_config: {
                ...nextExtra,
                llm_active: true,
                response_mode: nextRespMode,
                fast_model_id: nextFast,
                deep_model_id: nextDeep,
              },
            });
          }
        })
        .finally(() => {
          if (pendingSwitchProfileRef.current === switchingProfileId) {
            pendingSwitchProfileRef.current = null;
          }
        });
      return;
    }

    triggerSilentModelRefresh(brain, targetProfile);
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

  const submitBrainSettings = () => {
    void onSaveAndTest({
      profileId,
      provider: selectedProvider,
      accessMode: isLocalOllama ? 'local' : 'byok_direct',
      baseUrl: selectedBaseUrl,
      modelId: effectivePrimaryModel,
      apiKey: isLocalOllama ? '' : apiKeyInput,
      disclosureAccepted: isLocalOllama ? true : disclosureAccepted,
      extraConfig: {
        response_mode: responseMode,
        fast_model_id: selectedModel,
        deep_model_id: isLocalOllama ? selectedModel : selectedDeepModel,
      },
    }).then((ok) => {
      if (ok) {
        setApiKeyInput('');
      }
    });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    submitBrainSettings();
  };

  const handleDelete = () => {
    void onDeleteCredential(profileId).then((ok) => {
      if (ok) {
        setApiKeyInput('');
      }
    });
  };

  const handleSaveStt = () => {
    if (sttCloudEngine === 'gemini' || !onSaveSttGroq) {
      void onSaveSttByok?.(sttLanguage);
      return;
    }
    void onSaveSttGroq(sttLanguage);
  };

  const statusOnlyLabel = isLoading ? 'Đang tải…' : statusInfo.label;

  return (
    <section className="dock-panel-overlay settings-byok-panel" aria-label="Cài đặt">
      <div className="settings-header-row">
        <div>
          <h2 className="panel-heading">Cài đặt</h2>
          <p className="settings-section-subtitle">
            Tùy chỉnh cách đồng hành, giọng nói, sticker màn hình và lời nhắc.
          </p>
        </div>
        <button type="button" className="overlay-btn-secondary" onClick={onBackToStage}>
          <IconArrowLeft size={14} />
          <span>Về Trang chủ</span>
        </button>
      </div>

      {!vaultAvailable && (
        <div className="settings-alert settings-alert-error" role="alert">
          <span>
            Kho lưu khoá an toàn trên Windows chưa sẵn sàng:{' '}
            {vaultError ?? 'Không thể truy cập kho lưu khoá hệ điều hành.'}
          </span>
        </div>
      )}

      <div className="settings-shell">
        <aside className="settings-sidebar" aria-label="Danh mục cài đặt">
          <div className="settings-nav-list" role="tablist" aria-label="Nhóm cài đặt">
            {subTabs.map((tab) => {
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
                  <span className="settings-nav-text">
                    <span className="settings-nav-title">{tab.label}</span>
                    <span className="settings-nav-sub">{tab.subtitle}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="settings-vault-card">
            <span>Khoá kết nối được lưu an toàn ngay trên máy của bạn.</span>
          </div>
        </aside>

        <div
          className="settings-content"
          role="tabpanel"
          aria-label={subTabs.find((t) => t.id === activeSubTab)?.label}
        >
          {activeFeedback && (
            <FloatingToastBanner
              toastId={`settings-feedback-${activeSubTab}`}
              variant={activeFeedback.kind === 'error' ? 'error' : 'success'}
              title={activeFeedback.message}
              onDismiss={() => setDismissedFeedback(activeFeedback)}
            />
          )}
          {userAddressing?.feedback && (
            <FloatingToastBanner
              toastId="settings-addressing-feedback"
              variant={userAddressing.feedback.kind === 'error' ? 'error' : 'success'}
              title={userAddressing.feedback.message}
              onDismiss={() => userAddressing.clearFeedback()}
            />
          )}

          {activeSubTab === 'brain' && (
            <>
              <div
                className="settings-mode-grid-2"
                role="radiogroup"
                aria-label="Cách suy nghĩ"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={!isLocalOllama}
                  className={`access-mode-card ${!isLocalOllama ? 'active' : ''}`}
                  onClick={() => handleSelectSourceMode('byok_direct')}
                >
                  <div className="access-mode-top">
                    <span className="access-mode-label">Qua mạng (khuyên dùng)</span>
                  </div>
                  <p className="access-mode-desc">
                    Phản hồi nhanh, dùng khoá cá nhân từ Groq, Gemini hoặc OpenRouter.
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
                    <span className="access-mode-label">Chạy trên máy này</span>
                  </div>
                  <p className="access-mode-desc">
                    Dùng Ollama hoàn toàn riêng tư, không gửi dữ liệu ra ngoài.
                  </p>
                </button>
              </div>

              <form className="settings-section settings-byok-form" onSubmit={handleSubmit}>
                {!isLocalOllama && (
                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Dịch vụ</span>
                      <span className="bh-setting-row-sub">{currentPreset.label}</span>
                    </div>
                    <div className="bh-setting-row-control">
                      <select
                        className="bh-inline-select"
                        aria-label="Dịch vụ"
                        value={selectedProvider}
                        onChange={(e) => handleSelectBrain(e.target.value as LlmBrainProvider)}
                      >
                        <option value="groq">Groq</option>
                        <option value="gemini">Gemini</option>
                        <option value="openrouter">OpenRouter</option>
                      </select>
                    </div>
                  </div>
                )}

                <div className="bh-setting-row">
                  <div className="bh-setting-row-copy">
                    <span className="bh-setting-row-title">Chế độ trả lời</span>
                    <span className="bh-setting-row-sub">
                      {RESPONSE_MODE_OPTIONS.find((opt) => opt.mode === responseMode)?.hint}
                    </span>
                  </div>
                  <div className="bh-setting-row-control">
                    <div
                      className="bh-segmented-group bh-segmented-track"
                      role="radiogroup"
                      aria-label="Chế độ trả lời"
                    >
                      {RESPONSE_MODE_OPTIONS.map((opt) => {
                        const isActive = responseMode === opt.mode;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            role="radio"
                            aria-checked={isActive}
                            className={`bh-segmented-btn ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              if (opt.mode === responseMode) {
                                return;
                              }
                              setResponseMode(opt.mode);
                              autoSaveBrainModels({ responseMode: opt.mode });
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="bh-setting-row">
                  <div className="bh-setting-row-copy">
                    <span className="bh-setting-row-title">
                      {responseMode === 'auto' && !isLocalOllama
                        ? 'Mô hình trả lời nhanh'
                        : isEditingDeepInPrimary
                          ? 'Mô hình suy nghĩ kỹ'
                          : 'Mô hình'}
                    </span>
                    <span className="bh-setting-row-sub">
                      {responseMode === 'auto' && !isLocalOllama
                        ? 'Mô hình nhanh dùng cho trò chuyện thường'
                        : isEditingDeepInPrimary
                          ? 'Mô hình dùng cố định cho chế độ suy nghĩ kỹ'
                          : 'Chọn mô hình phù hợp với tốc độ phản hồi bạn muốn'}
                    </span>
                    {!isEditingDeepInPrimary && !isLocalOllama && isReasoningModelId(selectedModel) && (
                      <span className="bh-setting-row-sub">
                        Mô hình này sẽ tự hạ mức suy nghĩ để trả lời nhanh hơn.
                      </span>
                    )}
                    {isRefreshingModels && (
                      <span className="bh-setting-row-sub">Đang tải danh sách mô hình…</span>
                    )}
                    {deadModelNotice && (
                      <span className="bh-setting-row-sub">{deadModelNotice}</span>
                    )}
                  </div>
                  <div className="bh-setting-row-control">
                    <select
                      className="bh-inline-select bh-brain-model-select"
                      aria-label="Mô hình"
                      value={isEditingDeepInPrimary ? selectedDeepModel : selectedModel}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        if (isEditingDeepInPrimary) {
                          setSelectedDeepModel(nextVal);
                          autoSaveBrainModels({ deepModel: nextVal });
                        } else {
                          setSelectedModel(nextVal);
                          autoSaveBrainModels({ fastModel: nextVal });
                        }
                      }}
                    >
                      {(isEditingDeepInPrimary ? deepModelOptions : modelOptions).map((model) => (
                        <option key={model} value={model}>
                          {formatModelOptionLabel(model, isEditingDeepInPrimary ? 'deep' : 'fast')}
                        </option>
                      ))}
                    </select>
                    {(isLocalOllama || hasCredential) && onRefreshModels && (
                      <button
                        type="button"
                        className="settings-icon-btn"
                        title="Làm mới danh sách mô hình"
                        aria-label="Làm mới danh sách mô hình"
                        disabled={(!isLocalOllama && !vaultAvailable) || isSubmitting}
                        onClick={() => {
                          void onRefreshModels(profileId, selectedProvider, {
                            onModelsLoaded: (rawLiveModels) => {
                              handleLiveModelsLoaded(
                                selectedProvider,
                                selectedBrainProfile,
                                rawLiveModels,
                              );
                            },
                          });
                        }}
                      >
                        <IconRefresh size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {responseMode === 'auto' && !isLocalOllama && (
                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Mô hình suy nghĩ kỹ</span>
                      <span className="bh-setting-row-sub">
                        Tự dùng cho câu hỏi khó, lập trình/toán hoặc khi bạn cần tâm sự
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <select
                        className="bh-inline-select bh-brain-model-select"
                        aria-label="Mô hình suy nghĩ kỹ"
                        value={selectedDeepModel}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setSelectedDeepModel(nextVal);
                          autoSaveBrainModels({ deepModel: nextVal });
                        }}
                      >
                        {deepModelOptions.map((model) => (
                          <option key={model} value={model}>
                            {formatModelOptionLabel(model, 'deep')}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {isLocalOllama ? (
                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Địa chỉ máy chủ cục bộ</span>
                      <span className="bh-setting-row-sub">
                        Mặc định http://127.0.0.1:11434/v1
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <span
                        className={`bh-row-status ${
                          isLoading
                            ? 'is-muted'
                            : currentStatus === 'configured'
                              ? 'is-ready'
                              : currentStatus === 'connection_failed'
                                ? 'is-error'
                                : 'is-warn'
                        }`}
                        data-testid="provider-status-badge"
                      >
                        <span className="bh-ring-dot" aria-hidden="true" />
                        <span>{statusOnlyLabel}</span>
                      </span>
                      <span className="bh-row-status-sep" aria-hidden="true" />
                      <input
                        type="url"
                        className="bh-inline-input bh-inline-input--lg"
                        aria-label="Địa chỉ máy chủ cục bộ"
                        value={selectedBaseUrl}
                        onChange={(e) => setSelectedBaseUrl(e.target.value)}
                        placeholder="http://127.0.0.1:11434/v1"
                      />
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="bh-setting-row">
                      <div className="bh-setting-row-copy">
                        <span className="bh-setting-row-title">Khoá kết nối</span>
                        <span className="bh-setting-row-sub">
                          Lưu cục bộ và mã hoá an toàn ngay trên máy của bạn
                        </span>
                      </div>
                      <div className="bh-setting-row-control">
                        <span
                          className={`bh-row-status ${
                            isLoading
                              ? 'is-muted'
                              : currentStatus === 'configured'
                                ? 'is-ready'
                                : currentStatus === 'connection_failed'
                                  ? 'is-error'
                                  : 'is-warn'
                          }`}
                          data-testid="provider-status-badge"
                        >
                          <span className="bh-ring-dot" aria-hidden="true" />
                          <span>{statusOnlyLabel}</span>
                        </span>
                        <span className="bh-row-status-sep" aria-hidden="true" />
                        <div className="bh-key-input-wrap">
                          <input
                            type={showApiKey ? 'text' : 'password'}
                            aria-label="Khoá kết nối"
                            className="bh-inline-input bh-inline-input--lg"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              hasCredential
                                ? '•••••••••••••• (đã lưu an toàn)'
                                : currentPreset.keyPlaceholder
                            }
                            value={apiKeyInput}
                            onChange={(e) => setApiKeyInput(e.target.value)}
                          />
                          <button
                            type="button"
                            className="settings-icon-btn"
                            aria-label="Hiện hoặc ẩn khoá kết nối"
                            onClick={() => setShowApiKey((prev) => !prev)}
                          >
                            <IconEyeInline open={showApiKey} />
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="bh-setting-row">
                      <div className="bh-setting-row-copy">
                        <span className="bh-setting-row-title">
                          Gửi nội dung trò chuyện tới dịch vụ đã chọn
                        </span>
                        <span className="bh-setting-row-sub">
                          Cần bật để {shortName} trả lời khi dùng qua mạng ({currentPreset.shortName})
                        </span>
                      </div>
                      <div className="bh-setting-row-control">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-checked={disclosureAccepted}
                          className="bh-switch-input"
                          aria-label={`Gửi nội dung trò chuyện tới dịch vụ đã chọn (${currentPreset.shortName})`}
                          checked={disclosureAccepted}
                          onChange={(e) => setDisclosureAccepted(e.target.checked)}
                        />
                      </div>
                    </div>
                  </>
                )}

                <div className="settings-actions-row">
                  <button type="submit" className="settings-primary-btn" disabled={!canSubmit}>
                    {isSubmitting ? 'Đang kiểm tra…' : 'Lưu và thử kết nối'}
                  </button>

                  {!isLocalOllama && (currentPreset.keyUrl || hasCredential) && (
                    <div className="settings-actions-group">
                      {currentPreset.keyUrl && currentPreset.keyLinkText && (
                        <a
                          className="settings-external-link"
                          href={currentPreset.keyUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          <span>{currentPreset.keyLinkText}</span>
                          <IconExternalLink size={12} />
                        </a>
                      )}
                      {hasCredential && (
                        <button
                          type="button"
                          className="settings-danger-btn"
                          disabled={isSubmitting || !vaultAvailable}
                          onClick={handleDelete}
                        >
                          <IconTrash size={13} />
                          <span>Xoá khoá</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </form>

              {userAddressing && (
                <div className="settings-section" aria-label="Cách xưng hô">
                  <h3 className="bh-section-heading bh-section-heading--spaced">
                    <span className="bh-section-heading-text">Cách {shortName} gọi bạn</span>
                    <span className="bh-section-heading-line" aria-hidden="true" />
                  </h3>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Tên của bạn (tùy chọn)</span>
                      <span className="bh-setting-row-sub">
                        Để trống nếu chỉ muốn gọi bằng đại từ
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <input
                        type="text"
                        className="settings-input bh-inline-select--stt"
                        aria-label="Tên của bạn (tùy chọn)"
                        placeholder="Nhập tên của bạn"
                        maxLength={40}
                        value={addrUserName}
                        onChange={(e) => setAddrUserName(e.target.value)}
                        onFocus={() => {
                          focusedAddrFieldRef.current = 'name';
                        }}
                        onBlur={() => {
                          if (focusedAddrFieldRef.current === 'name') {
                            focusedAddrFieldRef.current = null;
                          }
                          handleAddressingBlur();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                  </div>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Nhân vật gọi bạn là</span>
                      <span className="bh-setting-row-sub">
                        Ví dụ: anh, cậu, bạn, chị…
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <input
                        type="text"
                        className="settings-input bh-inline-select--stt"
                        aria-label="Nhân vật gọi bạn là"
                        placeholder="Ví dụ: anh, cậu, bạn…"
                        maxLength={24}
                        value={addrUserPronoun}
                        onChange={(e) => setAddrUserPronoun(e.target.value)}
                        onFocus={() => {
                          focusedAddrFieldRef.current = 'userPronoun';
                        }}
                        onBlur={() => {
                          if (focusedAddrFieldRef.current === 'userPronoun') {
                            focusedAddrFieldRef.current = null;
                          }
                          handleAddressingBlur();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                  </div>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Nhân vật tự xưng là</span>
                      <span className="bh-setting-row-sub">
                        Ví dụ: em, mình, tớ…
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <input
                        type="text"
                        className="settings-input bh-inline-select--stt"
                        aria-label="Nhân vật tự xưng là"
                        placeholder="Ví dụ: em, mình, tớ…"
                        maxLength={24}
                        value={addrAssistantPronoun}
                        onChange={(e) => setAddrAssistantPronoun(e.target.value)}
                        onFocus={() => {
                          focusedAddrFieldRef.current = 'assistantPronoun';
                        }}
                        onBlur={() => {
                          if (focusedAddrFieldRef.current === 'assistantPronoun') {
                            focusedAddrFieldRef.current = null;
                          }
                          handleAddressingBlur();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}

              <details className="bh-advanced-details" aria-label="Cài đặt nâng cao">
                <summary className="bh-advanced-summary">
                  <IconSlidersInline />
                  <span className="bh-adv-pill-title">Nâng cao</span>
                  <span className="bh-adv-pill-sub">· Địa chỉ máy chủ, chẩn đoán</span>
                  <IconChevronRight size={14} className="bh-adv-chevron" />
                </summary>
                <div className="settings-advanced-body">
                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Tên mô hình tuỳ chỉnh</span>
                      <span className="bh-setting-row-sub">
                        Nhập trực tiếp mã mô hình nếu chưa có trong danh sách
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <input
                        type="text"
                        aria-label="Tên mô hình tuỳ chỉnh"
                        className="bh-inline-input bh-inline-input--md"
                        value={selectedModel}
                        onChange={(e) => setSelectedModel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.currentTarget.blur();
                          }
                        }}
                        onBlur={() => {
                          const trimmed = selectedModel.trim();
                          if (trimmed && trimmed !== (selectedBrainProfile?.model_id ?? '').trim()) {
                            autoSaveBrainModels({ fastModel: trimmed });
                          }
                        }}
                        placeholder={currentPreset.defaultModel}
                      />
                    </div>
                  </div>
                  {!isLocalOllama && (
                    <div className="bh-setting-row">
                      <div className="bh-setting-row-copy">
                        <span className="bh-setting-row-title">Địa chỉ máy chủ (Base URL)</span>
                        <span className="bh-setting-row-sub">
                          Chỉ đổi khi dùng máy chủ trung gian tương thích
                        </span>
                      </div>
                      <div className="bh-setting-row-control">
                        <input
                          type="url"
                          aria-label="Địa chỉ máy chủ (Base URL)"
                          className="bh-inline-input bh-inline-input--lg"
                          value={selectedBaseUrl}
                          onChange={(e) => setSelectedBaseUrl(e.target.value)}
                          placeholder={currentPreset.defaultBaseUrl}
                        />
                      </div>
                    </div>
                  )}
                  <div className="settings-actions-row">
                    <button
                      type="button"
                      className="bh-btn-secondary-crisp"
                      disabled={!canSubmit}
                      onClick={submitBrainSettings}
                    >
                      {isSubmitting ? 'Đang kiểm tra…' : 'Áp dụng và thử kết nối'}
                    </button>
                  </div>
                  {config && (
                    <div className="bh-spec-grid bh-spec-grid--3">
                      <div className="bh-spec-cell">
                        <span className="bh-spec-label">Ngôn ngữ thoại</span>
                        <span className="bh-spec-value">{config.default_output_language}</span>
                      </div>
                      <div className="bh-spec-cell">
                        <span className="bh-spec-label">Phụ đề</span>
                        <span className="bh-spec-value">
                          {config.default_subtitle_languages.join(', ')}
                        </span>
                      </div>
                      <div className="bh-spec-cell">
                        <span className="bh-spec-label">Phiên bản máy chủ</span>
                        <span className="bh-spec-value">v{config.version}</span>
                      </div>
                    </div>
                  )}
                </div>
              </details>
            </>
          )}

          {activeSubTab === 'voice' && (
            <>
              {onSaveAndTestTtsOnnx && (
                <div className="settings-section" aria-label={`Giọng của ${shortName}`}>
                  <h3 className="bh-section-heading">
                    <span className="bh-section-heading-text">Giọng của {shortName}</span>
                    <span className="bh-section-heading-line" aria-hidden="true" />
                  </h3>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Nói thành tiếng</span>
                      <span className="bh-setting-row-sub">
                        {shortName} đọc câu trả lời bằng tiếng Nhật có ngữ điệu
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      <span
                        className={`bh-row-status ${
                          activeOnnxPackInspection?.ready
                            ? 'is-ready'
                            : isAutoInspecting
                              ? 'is-muted'
                              : 'is-warn'
                        }`}
                      >
                        <span className="bh-ring-dot" aria-hidden="true" />
                        <span>{voiceReadyStatusText}</span>
                      </span>
                      <span className="bh-row-status-sep" aria-hidden="true" />
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="Nói thành tiếng"
                        className="bh-switch-input"
                        aria-checked={ttsEnabled}
                        checked={ttsEnabled}
                        onChange={(e) => setTtsEnabled(e.target.checked)}
                      />
                    </div>
                  </div>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Ngữ điệu tự nhiên</span>
                      <span className="bh-setting-row-sub">
                        Phân tích ngữ cảnh câu để giọng đọc nhấn nhá tự nhiên hơn
                      </span>
                    </div>
                    <div className="bh-setting-row-control">
                      {onnxBertStatus?.ready ? (
                        <>
                          <span className="bh-row-status is-ready">
                            <span className="bh-ring-dot" aria-hidden="true" />
                            <span>Đã sẵn sàng</span>
                          </span>
                          <span className="bh-row-status-sep" aria-hidden="true" />
                        </>
                      ) : (
                        onDownloadOnnxBert &&
                        (onnxBertStatus?.state === 'downloading' ||
                        onnxBertStatus?.state === 'verifying' ? (
                          <button
                            type="button"
                            className="bh-btn-secondary-crisp"
                            onClick={() => {
                              void onCancelOnnxBertDownload?.();
                            }}
                          >
                            Hủy tải ({Math.round(onnxBertStatus.progress_percent)}%)
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="bh-btn-secondary-crisp"
                            disabled={isOnnxBusy}
                            onClick={() => {
                              void onDownloadOnnxBert(onnxBertDir.trim() || null);
                            }}
                          >
                            Tải bộ cảm xúc (623 MB)
                          </button>
                        ))
                      )}
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="Ngữ điệu tự nhiên"
                        className="bh-switch-input"
                        aria-checked={onnxSoulEngineEnabled}
                        checked={onnxSoulEngineEnabled}
                        onChange={(e) => setOnnxSoulEngineEnabled(e.target.checked)}
                      />
                    </div>
                  </div>

                  <div className="bh-setting-row">
                    <div className="bh-setting-row-copy">
                      <span className="bh-setting-row-title">Nghe thử</span>
                      <span className="bh-setting-row-sub">Chọn cảm xúc rồi bấm nghe</span>
                    </div>
                    <div className="bh-setting-row-control">
                      <div className="bh-emotion-tray" role="group" aria-label="Chọn cảm xúc nghe thử">
                        {VOICE_PREVIEW_CHIPS.map((chip) => {
                          const isSelected = onnxPreviewEmotion === chip.emotion;
                          return (
                            <button
                              key={chip.emotion}
                              type="button"
                              className={`bh-chip ${isSelected ? 'is-active' : ''}`}
                              aria-pressed={isSelected}
                              onClick={() => setOnnxPreviewEmotion(chip.emotion)}
                            >
                              {chip.label}
                            </button>
                          );
                        })}
                      </div>
                      <span className="bh-control-divider" aria-hidden="true" />
                      <button
                        type="button"
                        className="bh-btn-secondary-crisp"
                        disabled={isOnnxBusy || !onPreviewOnnxVoice}
                        onClick={() => {
                          void handlePreviewOnnxVoice();
                        }}
                      >
                        {isPreviewPlaying ? <IconStop size={12} /> : <IconPlay size={12} />}
                        <span>{isPreviewPlaying ? 'Dừng' : 'Nghe thử'}</span>
                      </button>
                    </div>
                  </div>

                  <input
                    ref={onnxArchiveInputRef}
                    type="file"
                    accept=".zip,.aicvoice"
                    hidden
                    aria-label="Chọn tệp gói giọng (.zip hoặc .aicvoice)"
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

                  <div className="settings-actions-row">
                    <button
                      type="button"
                      className="settings-primary-btn"
                      disabled={isSubmitting || !onSaveAndTestTtsOnnx}
                      onClick={() => {
                        void handleSaveOnnxSettings();
                      }}
                    >
                      {isSubmitting ? 'Đang lưu…' : 'Lưu cài đặt giọng'}
                    </button>

                    {(!activeOnnxPackInspection?.ready || lastImportedOnnxOk) && (
                      <button
                        type="button"
                        className="bh-btn-secondary-crisp"
                        disabled={isSubmitting || isOnnxBusy || !onImportOnnxVoicePack}
                        onClick={() => onnxArchiveInputRef.current?.click()}
                      >
                        Nhập gói giọng…
                      </button>
                    )}
                  </div>

                  <details
                    className="bh-advanced-details"
                    open={onnxAdvancedOpen}
                  >
                    <summary
                      className="bh-advanced-summary"
                      onClick={(e) => {
                        e.preventDefault();
                        setOnnxAdvancedOpen((prev) => !prev);
                      }}
                    >
                      <IconSlidersInline />
                      <span className="bh-adv-pill-title">Nâng cao</span>
                      <span className="bh-adv-pill-sub">
                        · Gói giọng, thư mục &amp; tốc độ đọc
                        {hasCustomAdvancedOnnx ? ' · Đang tuỳ chỉnh' : ''}
                      </span>
                      <IconChevronRight size={14} className="bh-adv-chevron" />
                    </summary>

                    {onnxAdvancedOpen && (
                      <div className="settings-advanced-body">
                        <div className="onnx-advanced-group">
                          <span className="bh-adv-kicker">
                            Gói giọng &amp; Bộ cảm xúc trên ổ đĩa
                          </span>

                          <div className="bh-setting-row">
                            <div className="bh-setting-row-copy">
                              <span className="bh-setting-row-title">Nhập tệp gói giọng</span>
                              <span className="bh-setting-row-sub">
                                Định dạng .zip hoặc .aicvoice · mặc định characters/{characterId}/voice/voice.onnx
                              </span>
                            </div>
                            <div className="bh-setting-row-control">
                              <button
                                type="button"
                                className="bh-btn-secondary-crisp"
                                disabled={isSubmitting || isOnnxBusy || !onImportOnnxVoicePack}
                                onClick={() => onnxArchiveInputRef.current?.click()}
                              >
                                Nhập gói (.zip / .aicvoice)
                              </button>
                            </div>
                          </div>

                          {onnxCatalog.length > 0 && (
                            <div className="onnx-catalog-block">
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
                                  <div key={item.character_id} className="bh-setting-row-top">
                                    <span className="bh-setting-row-sub">
                                      {item.label} ({item.size_mb} MB · {item.license})
                                    </span>
                                    {isInstallingThis ? (
                                      <button
                                        type="button"
                                        className="bh-btn-secondary-crisp"
                                        onClick={() =>
                                          void onCancelOnnxInstall?.(item.character_id)
                                        }
                                      >
                                        Hủy tải ({Math.round(onnxInstallStatus.percent)}%)
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="bh-btn-secondary-crisp"
                                        disabled={item.installed || isOnnxBusy}
                                        onClick={() =>
                                          void onInstallOnnxVoicePack?.(item.character_id)
                                        }
                                      >
                                        {item.installed ? 'Đã cài' : 'Tải gói giọng'}
                                      </button>
                                    )}
                                    {installError && (
                                      <p className="onnx-inline-error" role="alert">
                                        {installError}
                                      </p>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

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
                                className="bh-btn-secondary-crisp"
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
                                {isOnnxBusy ? 'Đang quét…' : 'Quét gói'}
                              </button>
                            </div>
                          </div>

                          <div className="settings-field">
                            <label
                              className="settings-field-label"
                              htmlFor="onnx-bert-dir-input"
                            >
                              Thư mục bộ cảm xúc DeBERTa ngoài ổ đĩa (tùy chọn)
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
                                className="bh-btn-secondary-crisp"
                                disabled={isOnnxBusy || !onRefreshOnnxBertStatus}
                                onClick={() => {
                                  void onRefreshOnnxBertStatus?.(onnxBertDir.trim() || null);
                                }}
                              >
                                Quét bộ cảm xúc
                              </button>
                            </div>
                          </div>

                          {activeOnnxPackInspection && (
                            <div className="bh-spec-grid">
                              <div className="bh-spec-cell">
                                <span className="bh-spec-label">Nguồn gói</span>
                                <span className="bh-spec-value">
                                  {activeOnnxPackInspection.source_kind}
                                </span>
                              </div>
                              <div className="bh-spec-cell">
                                <span className="bh-spec-label">Runtime</span>
                                <span className="bh-spec-value">
                                  {activeOnnxPackInspection.active_providers.join(' / ') || 'CPU'}
                                </span>
                              </div>
                              <div className="bh-spec-cell">
                                <span className="bh-spec-label">Bộ phát âm (G2P)</span>
                                <span className="bh-spec-status">
                                  <span
                                    className={`bh-spec-dot ${
                                      activeOnnxPackInspection.g2p_ready ? '' : 'is-warn'
                                    }`}
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {activeOnnxPackInspection.g2p_ready ? 'Sẵn sàng' : 'Thiếu'}
                                  </span>
                                </span>
                              </div>
                              <div className="bh-spec-cell">
                                <span className="bh-spec-label">Toàn vẹn SHA-256</span>
                                <span className="bh-spec-status">
                                  <span
                                    className={`bh-spec-dot ${
                                      activeOnnxPackInspection.sha256_verified ? '' : 'is-warn'
                                    }`}
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {activeOnnxPackInspection.sha256_verified
                                      ? 'Đã xác minh'
                                      : 'Chưa có manifest'}
                                  </span>
                                </span>
                              </div>
                              {activeOnnxPackInspection.available_styles.length > 0 && (
                                <div className="bh-spec-cell bh-spec-cell--full">
                                  <span className="bh-spec-label">Sắc thái hỗ trợ</span>
                                  <span className="bh-spec-value">
                                    {activeOnnxPackInspection.available_styles.join(' · ')}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="onnx-advanced-group">
                          <span className="bh-adv-kicker">
                            Ngữ điệu &amp; Tốc độ đọc chi tiết
                          </span>

                          <div className="bh-setting-row">
                            <div className="bh-setting-row-copy">
                              <span className="bh-setting-row-title">
                                Biểu cảm 9 cảm xúc tự động
                              </span>
                              <span className="bh-setting-row-sub">
                                Tự chọn ngữ điệu đọc khớp với cảm xúc câu trả lời
                              </span>
                            </div>
                            <div className="bh-setting-row-control">
                              <input
                                type="checkbox"
                                role="switch"
                                aria-label="Biểu cảm 9 cảm xúc tự động"
                                aria-checked={onnxEmotionProsodyEnabled}
                                className="bh-switch-input"
                                checked={onnxEmotionProsodyEnabled}
                                onChange={(e) => setOnnxEmotionProsodyEnabled(e.target.checked)}
                              />
                            </div>
                          </div>

                          <div className="bh-setting-row">
                            <div className="bh-setting-row-copy">
                              <span className="bh-setting-row-title">
                                Chế độ tốc độ &amp; ngữ điệu
                              </span>
                              <span className="bh-setting-row-sub">
                                {activeOnnxPackInspection?.prosody_source === 'pack_manifest'
                                  ? 'Chuẩn từ gói mod'
                                  : 'Đang dùng chuẩn gói'}{' '}
                                · Tốc độ{' '}
                                {(
                                  activeOnnxPackInspection?.effective_default_prosody
                                    ?.length_scale ?? 1.0
                                ).toFixed(2)}{' '}
                                · Ngữ điệu{' '}
                                {(
                                  activeOnnxPackInspection?.effective_default_prosody
                                    ?.sdp_ratio ?? 0.45
                                ).toFixed(2)}
                              </span>
                            </div>
                            <div className="bh-setting-row-control">
                              <div
                                className="onnx-prosody-mode-group bh-segmented-group"
                                role="radiogroup"
                                aria-label="Chế độ tinh chỉnh ngữ điệu"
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
                            </div>
                          </div>

                          {onnxProsodyMode === 'custom' && (
                            <>
                              <div className="onnx-slider-grid">
                                <label className="settings-field">
                                  <span className="settings-field-label">
                                    Tốc độ nói ({onnxLengthScale.toFixed(2)})
                                  </span>
                                  <input
                                    type="range"
                                    className="settings-range"
                                    min={0.75}
                                    max={1.35}
                                    step={0.05}
                                    value={onnxLengthScale}
                                    onChange={(e) => setOnnxLengthScale(Number(e.target.value))}
                                  />
                                </label>
                                <label className="settings-field">
                                  <span className="settings-field-label">
                                    Nhấn nhá ngữ điệu ({onnxSdpRatio.toFixed(2)})
                                  </span>
                                  <input
                                    type="range"
                                    className="settings-range"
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
                                  className="bh-btn-secondary-crisp"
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

                        <div className="onnx-advanced-group">
                          <span className="bh-adv-kicker">Nghe thử mở rộng</span>
                          <div className="bh-setting-row">
                            <div className="bh-setting-row-copy">
                              <span className="bh-setting-row-title">Cảm xúc nghe thử đầy đủ</span>
                            </div>
                            <div className="bh-setting-row-control">
                              <select
                                className="bh-inline-select"
                                aria-label="Cảm xúc nghe thử đầy đủ"
                                value={onnxPreviewEmotion}
                                onChange={(e) =>
                                  setOnnxPreviewEmotion(e.target.value as EmotionKey)
                                }
                              >
                                <option value="neutral">Bình tĩnh</option>
                                <option value="happy">Vui vẻ</option>
                                <option value="shy">Ngại ngùng</option>
                                <option value="pout">Giận dỗi</option>
                                <option value="comforting">An ủi</option>
                                <option value="sad">Buồn bã</option>
                                <option value="surprised">Ngạc nhiên</option>
                                <option value="thinking">Suy nghĩ</option>
                                <option value="angry">Tức giận</option>
                              </select>
                            </div>
                          </div>
                          <label className="settings-field">
                            <span className="onnx-advanced-group-title">
                              Câu tiếng Nhật nghe thử tùy chỉnh
                            </span>
                            <input
                              type="text"
                              className="settings-input"
                              aria-label="Câu tiếng Nhật nghe thử"
                              value={onnxPreviewText}
                              onChange={(e) => setOnnxPreviewText(e.target.value)}
                            />
                          </label>
                        </div>
                      </div>
                    )}
                  </details>
                </div>
              )}

              {(onSaveSttByok || audioOutput) && (
                <div className="settings-section" aria-label="Micro & Nhận diện giọng nói">
                  <h3 className="bh-section-heading bh-section-heading--spaced">
                    <span className="bh-section-heading-text">Micro &amp; Nhận diện giọng nói</span>
                    <span className="bh-section-heading-line" aria-hidden="true" />
                  </h3>

                  {onSaveSttByok && (
                    <>
                      <div className="bh-setting-row">
                        <div className="bh-setting-row-copy">
                          <span className="bh-setting-row-title">Dịch vụ nhận diện</span>
                          <span className="bh-setting-row-sub">
                            Dùng lại API key ở Bộ não AI · tự chuyển sang dịch vụ còn lại nếu đã nhập cả 2 key
                          </span>
                        </div>
                        <div className="bh-setting-row-control">
                          <select
                            className="bh-inline-select bh-inline-select--stt"
                            aria-label="Dịch vụ nhận diện"
                            value={sttCloudEngine}
                            onChange={(e) => {
                              const nextEngine = e.target.value as 'groq' | 'gemini';
                              setSttCloudEngine(nextEngine);
                              if (nextEngine === 'gemini' || !onSaveSttGroq) {
                                void onSaveSttByok(sttLanguage, { background: true });
                              } else {
                                void onSaveSttGroq(sttLanguage, { background: true });
                              }
                            }}
                          >
                            <option value="gemini">Gemini Audio</option>
                            <option value="groq">Groq Whisper</option>
                          </select>
                        </div>
                      </div>

                      <div className="bh-setting-row">
                        <div className="bh-setting-row-copy">
                          <span className="bh-setting-row-title">Ngôn ngữ bạn nói</span>
                          <span className="bh-setting-row-sub">
                            Chọn Tự động để nhận diện nhiều ngôn ngữ
                          </span>
                        </div>
                        <div className="bh-setting-row-control">
                          <select
                            className="bh-inline-select bh-inline-select--stt"
                            aria-label="Ngôn ngữ bạn nói"
                            value={sttLanguage}
                            onChange={(e) => {
                              const nextLang = e.target.value as SttLanguageOption;
                              setSttLanguage(nextLang);
                              if (sttCloudEngine === 'gemini' || !onSaveSttGroq) {
                                void onSaveSttByok(nextLang, { background: true });
                              } else {
                                void onSaveSttGroq(nextLang, { background: true });
                              }
                            }}
                          >
                            {STT_LANGUAGE_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </>
                  )}

                  {audioOutput && (
                    <>
                      <div className="bh-setting-row">
                        <div className="bh-setting-row-copy">
                          <span className="bh-setting-row-title">Thiết bị nghe</span>
                          <span className="bh-setting-row-sub" data-testid="audio-route-status">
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
                                  : 'Windows đang phát hiện: Chưa xác định (mặc định: Loa ngoài)'}
                          </span>
                        </div>
                        <div className="bh-setting-row-control">
                          <select
                            className="bh-inline-select bh-inline-select--stt"
                            aria-label="Thiết bị nghe"
                            disabled={audioOutput.isSaving}
                            value={audioOutput.preferences.outputMode}
                            onChange={(e) => {
                              void audioOutput.updatePreferences({
                                outputMode: e.target.value as AudioOutputModePref,
                              });
                            }}
                          >
                            <option value="auto">Tự động</option>
                            <option value="headphone">Tai nghe</option>
                            <option value="speaker">Loa ngoài</option>
                          </select>
                        </div>
                      </div>

                      <div className="bh-setting-row">
                        <div className="bh-setting-row-copy">
                          <span className="bh-setting-row-title">
                            Tự giảm nhạc nền khi bạn nói
                          </span>
                          <span className="bh-setting-row-sub">
                            {audioOutput.preferences.musicDuckMode === 'keep_full' &&
                            audioOutput.effectiveOutputRoute === 'speaker'
                              ? 'Khi dùng loa ngoài, giữ 100% âm lượng nhạc có thể khiến micro nghe nhầm lời bài hát.'
                              : 'Tai nghe giữ nguyên · loa ngoài tự hạ nhỏ'}
                          </span>
                        </div>
                        <div className="bh-setting-row-control">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label="Tự giảm nhạc nền khi bạn nói"
                            className="bh-switch-input"
                            aria-checked={audioOutput.preferences.musicDuckMode !== 'keep_full'}
                            checked={audioOutput.preferences.musicDuckMode !== 'keep_full'}
                            disabled={audioOutput.isSaving}
                            onChange={(e) => {
                              void audioOutput.updatePreferences({
                                musicDuckMode: e.target.checked ? 'auto' : 'keep_full',
                              });
                            }}
                          />
                        </div>
                      </div>

                      <div className="bh-setting-row">
                        <div className="bh-setting-row-copy">
                          <span className="bh-setting-row-title">
                            Cho phép ngắt lời khi {shortName} đang nói
                          </span>
                          <span className="bh-setting-row-sub">
                            Hạ nhỏ giọng rồi dừng lại khi bạn nói chen vào
                          </span>
                        </div>
                        <div className="bh-setting-row-control">
                          <input
                            type="checkbox"
                            role="switch"
                            className="bh-switch-input"
                            aria-label={`Cho phép ngắt lời khi ${shortName} đang nói`}
                            aria-checked={audioOutput.preferences.smartBargeInEnabled}
                            checked={audioOutput.preferences.smartBargeInEnabled}
                            disabled={audioOutput.isSaving}
                            onChange={(e) => {
                              void audioOutput.updatePreferences({
                                smartBargeInEnabled: e.target.checked,
                              });
                            }}
                          />
                        </div>
                      </div>
                    </>
                  )}

                  {onSaveSttByok && (
                    <>
                      <div className="settings-actions-row">
                        <button
                          type="button"
                          className="settings-primary-btn"
                          disabled={isSubmitting}
                          onClick={handleSaveStt}
                        >
                          {isSubmitting ? 'Đang lưu…' : 'Lưu cài đặt micro'}
                        </button>
                      </div>

                      <details
                        className="bh-advanced-details"
                        open={sttAdvancedOpen}
                      >
                        <summary
                          className="bh-advanced-summary"
                          onClick={(e) => {
                            e.preventDefault();
                            setSttAdvancedOpen((prev) => !prev);
                          }}
                        >
                          <IconSlidersInline />
                          <span className="bh-adv-pill-title">Nâng cao</span>
                          <span className="bh-adv-pill-sub">
                            · Mô hình nhận diện &amp; nhạc nền
                          </span>
                          <IconChevronRight size={14} className="bh-adv-chevron" />
                        </summary>
                        <div className="settings-advanced-body">
                          <div className="bh-setting-row">
                            <div className="bh-setting-row-copy">
                              <span className="bh-setting-row-title">Mô hình nhận diện</span>
                              <span className="bh-setting-row-sub">
                                {sttCloudEngine === 'gemini'
                                  ? 'Gemini 3.1 Flash Lite · tiếng Việt & đa ngôn ngữ'
                                  : 'Groq Whisper Large v3 · nhanh & chuẩn tiếng Anh'}
                              </span>
                            </div>
                          </div>

                          {audioOutput && (
                            <div className="bh-setting-row">
                              <div className="bh-setting-row-copy">
                                <span className="bh-setting-row-title">
                                  Chế độ nhạc nền chi tiết
                                </span>
                              </div>
                              <div className="bh-setting-row-control">
                                <select
                                  className="bh-inline-select"
                                  aria-label="Chế độ nhạc nền khi bạn nói"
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
                                  <option value="keep_full">Luôn giữ nguyên 100%</option>
                                  <option value="always_duck">Luôn hạ nhỏ khi nói</option>
                                </select>
                              </div>
                            </div>
                          )}
                        </div>
                      </details>
                    </>
                  )}
                </div>
              )}
            </>
          )}

          {activeSubTab === 'sticker' && (
            <div className="settings-section" aria-label="Sticker màn hình">
              <div className="bh-setting-row">
                <div className="bh-setting-row-copy">
                  <span className="bh-setting-row-title">Tự hiện Sticker khi thu nhỏ cửa sổ</span>
                  <span className="bh-setting-row-sub">
                    Nhân vật tự xuất hiện ở góc màn hình khi bạn làm việc khác
                  </span>
                </div>
                <div className="bh-setting-row-control">
                  <input
                    type="checkbox"
                    role="switch"
                    className="bh-switch-input"
                    aria-label="Tự hiện Sticker khi thu nhỏ cửa sổ"
                    aria-checked={overlayAutoShowOnMinimize}
                    checked={overlayAutoShowOnMinimize}
                    disabled={!onToggleOverlayAutoShow}
                    onChange={(e) => {
                      void onToggleOverlayAutoShow?.(e.target.checked);
                    }}
                  />
                </div>
              </div>

              <div className="bh-setting-row">
                <div className="bh-setting-row-copy">
                  <span className="bh-setting-row-title">Luôn nổi trên các cửa sổ khác</span>
                  <span className="bh-setting-row-sub">
                    Giữ Sticker không bị che bởi trình duyệt hay ứng dụng khác
                  </span>
                </div>
                <div className="bh-setting-row-control">
                  <input
                    type="checkbox"
                    role="switch"
                    className="bh-switch-input"
                    aria-label="Luôn nổi trên các cửa sổ khác"
                    aria-checked={overlayAlwaysOnTop}
                    checked={overlayAlwaysOnTop}
                    disabled={!onToggleOverlayAlwaysOnTop}
                    onChange={() => {
                      void onToggleOverlayAlwaysOnTop?.();
                    }}
                  />
                </div>
              </div>

              <div className="bh-setting-row">
                <div className="bh-setting-row-copy">
                  <span className="bh-setting-row-title">Khoá chạm xuyên chuột</span>
                  <span className="bh-setting-row-sub">
                    Bật để không vô tình kéo trúng Sticker — tắt lại ngay tại đây bất cứ lúc nào
                  </span>
                </div>
                <div className="bh-setting-row-control">
                  <input
                    type="checkbox"
                    role="switch"
                    className="bh-switch-input"
                    aria-label="Khoá chạm xuyên chuột"
                    aria-checked={overlayClickThrough}
                    checked={overlayClickThrough}
                    disabled={!onToggleOverlayClickThrough}
                    onChange={() => {
                      void onToggleOverlayClickThrough?.();
                    }}
                  />
                </div>
              </div>

              <div className="bh-setting-row">
                <div className="bh-setting-row-copy">
                  <span className="bh-setting-row-title">Vị trí &amp; kích cỡ Sticker</span>
                  <span className="bh-setting-row-sub">
                    Đưa Sticker về góc màn hình mặc định nếu bị kéo ra ngoài tầm nhìn
                  </span>
                </div>
                <div className="bh-setting-row-control">
                  <button
                    type="button"
                    className="bh-btn-secondary-crisp"
                    disabled={!onResetOverlayGeometry}
                    onClick={() => {
                      void onResetOverlayGeometry?.();
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M3.5 6.5A5 5 0 1 1 4.2 11.2M3.5 3.5V6.5H6.5"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>Đặt lại mặc định</span>
                  </button>
                </div>
              </div>

              <p className="settings-guide-note">
                Mẹo: kéo nhân vật để di chuyển, cuộn chuột để đổi cỡ, nhấn chuột phải để mở menu
                nhanh.
              </p>
            </div>
          )}

          {activeSubTab === 'proactive' && (
            proactive ? (
              <ProactivePanel
                characterShortName={shortName}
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
                onUpdateReminder={proactive.updateReminder}
                onCompleteReminder={proactive.completeReminder}
                onSnoozeReminder={proactive.snoozeReminder}
                onDeleteReminder={proactive.deleteReminder}
                onEvaluateTriggers={proactive.evaluateTriggers}
                scrollToRemindersNonce={scrollToRemindersNonce}
              />
            ) : (
              <div className="settings-section">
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
