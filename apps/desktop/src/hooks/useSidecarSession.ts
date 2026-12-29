import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient, SidecarApiError } from '../lib/apiClient';
import { AudioQueuePlayer } from '../lib/audioQueue';
import { playGentleReminderChime } from '../lib/proactiveChime';
import { CompanionMusicPlayer } from '../lib/songPlayer';
import {
  emitStageStateSync,
  emitStageSyncRequest,
  listenStageStateSync,
  listenStageSyncRequest,
  type StageSyncSnapshot,
} from '../lib/stageSyncBridge';
import {
  getSidecarConnection,
  getSidecarStatus,
  restartSidecar,
} from '../lib/tauriBridge';
import type {
  ActiveMusicState,
  ActiveProactiveNotice,
  AppActionEventPayload,
  CharacterAssetSummary,
  CharacterSummary,
  ConversationSummary,
  DialogueHistoryEntry,
  EmotionKey,
  HealthResponse,
  MoodPreset,
  MouthLevel,
  MusicPlaybackState,
  MusicPlayPayload,
  MusicTrigger,
  ProactiveMessagePayload,
  ProactiveTriggerKind,
  PublicConfigResponse,
  ScenePresetId,
  SidecarConnectionInfo,
  SidecarStatus,
  SongEntry,
  StoredMessage,
  TurnLatencyMetrics,
  VisualStatePayload,
  VnRenderState,
  VnRigManifestPublic,
} from '../lib/types';
import { SidecarWsClient } from '../lib/wsClient';

export const MOOD_PRESETS: Record<EmotionKey, MoodPreset> = {
  neutral: {
    emotion: 'neutral',
    labelVi: 'Bình tĩnh',
    badgeText: 'Bình tĩnh · neutral',
    state: 'idle',
    intensity: 0.5,
    dialogueJa: '「…うん、準備はできてるよ。今日もゆっくり進めよう。」',
    dialogueVi: '“…Ừm, mình sẵn sàng rồi. Hôm nay mình cứ làm từ từ nhé.”',
  },
  shy: {
    emotion: 'shy',
    labelVi: 'Ngại ngùng',
    badgeText: 'Ngại ngùng · blush',
    state: 'speaking',
    intensity: 0.75,
    dialogueJa: '「おかえりなさい… 静かなブルーアワーだね。今日はどんな一日だった？」',
    dialogueVi:
      '“Chào mừng cậu về nhà… Đêm giờ xanh yên tĩnh quá nhỉ. Hôm nay cậu thấy thế nào?”',
  },
  happy: {
    emotion: 'happy',
    labelVi: 'Vui vẻ',
    badgeText: 'Vui vẻ · happy',
    state: 'speaking',
    intensity: 0.7,
    dialogueJa: '「えへへ、ちゃんと動いてるね！次はどんなことをしようか？」',
    dialogueVi: '“Hehe, mọi thứ chạy mượt mà rồi này! Tiếp theo tụi mình làm gì đây?”',
  },
  pout: {
    emotion: 'pout',
    labelVi: 'Giận dỗi',
    badgeText: 'Giận dỗi · pout',
    state: 'idle',
    intensity: 0.8,
    dialogueJa: '「むぅ… あまり放っておくと、本当に怒るからね？」',
    dialogueVi: '“Hứm… Cậu mà bỏ mặc mình lâu quá là mình giận thật đấy nhé?”',
  },
  comforting: {
    emotion: 'comforting',
    labelVi: 'An ủi',
    badgeText: 'An ủi · comforting',
    state: 'speaking',
    intensity: 0.7,
    dialogueJa: '「大丈夫だよ。無理しないで、私のそばで少し休もうね。」',
    dialogueVi: '“Không sao đâu mà. Đừng cố quá sức nhé, lại đây nghỉ một chút với mình nào.”',
  },
  sad: {
    emotion: 'sad',
    labelVi: 'Buồn bã',
    badgeText: 'Buồn bã · sad',
    state: 'idle',
    intensity: 0.65,
    dialogueJa: '「…少しだけ、寂しいな。そばにいてくれる？」',
    dialogueVi: '“…Mình hơi buồn một chút. Cậu ở bên mình thêm lát nữa nhé?”',
  },
  surprised: {
    emotion: 'surprised',
    labelVi: 'Ngạc nhiên',
    badgeText: 'Ngạc nhiên · surprised',
    state: 'speaking',
    intensity: 0.8,
    dialogueJa: '「えっ！？本当なの？びっくりしちゃった！」',
    dialogueVi: '“Hả!? Thật vậy sao? Làm mình giật cả mình luôn đó!”',
  },
  thinking: {
    emotion: 'thinking',
    labelVi: 'Suy nghĩ',
    badgeText: 'Suy nghĩ · thinking',
    state: 'idle',
    intensity: 0.55,
    dialogueJa: '「うーん…ちょっと考えさせてね。どうするのが一番いいかな？」',
    dialogueVi: '“Ưm… để mình nghĩ một chút nhé. Làm cách nào thì tốt nhất nhỉ?”',
  },
  angry: {
    emotion: 'angry',
    labelVi: 'Tức giận',
    badgeText: 'Tức giận · angry',
    state: 'speaking',
    intensity: 0.85,
    dialogueJa: '「もう！約束と違うじゃない！ちゃんと説明してよ！」',
    dialogueVi: '“Này nhé! Khác với lời hứa rồi đấy! Giải thích đàng hoàng xem nào!”',
  },
};

const DEFAULT_CONVERSATION_ID = 'm0-main-stage-session';
const VALID_EMOTIONS: ReadonlySet<string> = new Set([
  'neutral',
  'shy',
  'happy',
  'pout',
  'comforting',
  'sad',
  'surprised',
  'thinking',
  'angry',
]);

const EMOTION_SYNONYMS: Record<string, EmotionKey> = {
  excited: 'happy',
  smile: 'happy',
  joy: 'happy',
  blush: 'shy',
  embarrassed: 'shy',
  upset: 'pout',
  annoyed: 'pout',
  shock: 'surprised',
  shocked: 'surprised',
  curious: 'thinking',
  ponder: 'thinking',
  mad: 'angry',
  furious: 'angry',
};

function normalizeEmotionKey(raw: string | undefined): EmotionKey {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned) {
    return 'neutral';
  }
  if (VALID_EMOTIONS.has(cleaned)) {
    return cleaned as EmotionKey;
  }
  return EMOTION_SYNONYMS[cleaned] ?? 'neutral';
}

function getVnStateIdentityKey(vn: VnRenderState | null | undefined): string {
  if (!vn) {
    return '';
  }
  return `${vn.outfit_id}|${vn.pose_id}|${vn.variant_id}|${vn.emotion}|${vn.intensity}|${vn.body_path}`;
}

function isHourInScheduleSlot(hour: number, startHour: number, endHour: number): boolean {
  if (startHour <= endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

function resolveScheduledOutfitId(rig: VnRigManifestPublic): string | null {
  const slots = rig.outfit_schedule?.slots ?? [];
  if (slots.length === 0) {
    return null;
  }
  const currentHour = new Date().getHours();
  for (const slot of slots) {
    if (
      isHourInScheduleSlot(currentHour, slot.start_hour, slot.end_hour) &&
      rig.outfits[slot.outfit_id]
    ) {
      return slot.outfit_id;
    }
  }
  return null;
}

type VnOutfitCfg = VnRigManifestPublic['outfits'][string];
type VnPoseCfg = VnOutfitCfg['poses'][string];
type VnVariantCfg = VnPoseCfg['expressions'][string][number];

interface VnExpressionCandidate {
  poseId: string;
  poseCfg: VnPoseCfg;
  variant: VnVariantCfg;
}

function resolveVnOutfitId(
  rig: VnRigManifestPublic,
  preferredOutfitId?: string | null,
  scheduleEnabled?: boolean,
): string {
  let outfitId = rig.default_outfit;
  const effectiveSchedule = scheduleEnabled ?? rig.outfit_schedule?.enabled ?? false;
  if (effectiveSchedule) {
    const scheduled = resolveScheduledOutfitId(rig);
    if (scheduled) {
      outfitId = scheduled;
    }
  } else if (preferredOutfitId && rig.outfits[preferredOutfitId]) {
    outfitId = preferredOutfitId;
  }
  return outfitId;
}

function collectVnCandidatesForEmotion(
  outfitCfg: VnOutfitCfg,
  emotion: EmotionKey,
): VnExpressionCandidate[] {
  const orderedPoseIds: string[] = [];
  const seenPoseIds = new Set<string>();
  const addPoseId = (poseId: string | undefined) => {
    if (poseId && !seenPoseIds.has(poseId) && outfitCfg.poses[poseId]) {
      seenPoseIds.add(poseId);
      orderedPoseIds.push(poseId);
    }
  };

  for (const poseId of outfitCfg.emotion_to_poses?.[emotion] ?? []) {
    addPoseId(poseId);
  }
  for (const [poseId, poseCfg] of Object.entries(outfitCfg.poses)) {
    if ((poseCfg.expressions[emotion]?.length ?? 0) > 0) {
      addPoseId(poseId);
    }
  }
  addPoseId(outfitCfg.default_pose);

  const candidates: VnExpressionCandidate[] = [];
  const seenCandidateKeys = new Set<string>();
  for (const poseId of orderedPoseIds) {
    const poseCfg = outfitCfg.poses[poseId];
    if (!poseCfg) {
      continue;
    }
    const variants = poseCfg.expressions[emotion] ?? [];
    for (const variant of variants) {
      const key = `${poseId}::${variant.id}`;
      if (!seenCandidateKeys.has(key)) {
        seenCandidateKeys.add(key);
        candidates.push({ poseId, poseCfg, variant });
      }
    }
  }

  if (candidates.length > 0) {
    return candidates;
  }

  const fallbackPoseId =
    orderedPoseIds[0] ?? outfitCfg.default_pose ?? Object.keys(outfitCfg.poses)[0];
  const fallbackPoseCfg = fallbackPoseId ? outfitCfg.poses[fallbackPoseId] : undefined;
  if (!fallbackPoseId || !fallbackPoseCfg) {
    return [];
  }
  const fallbackVariants =
    fallbackPoseCfg.expressions.neutral ??
    Object.values(fallbackPoseCfg.expressions).find((list) => list.length > 0) ??
    [];
  return fallbackVariants.map((variant) => ({
    poseId: fallbackPoseId,
    poseCfg: fallbackPoseCfg,
    variant,
  }));
}

function buildVnRenderStateFromCandidate(
  rig: VnRigManifestPublic,
  outfitId: string,
  candidate: VnExpressionCandidate,
  emotion: EmotionKey,
  intensity: number,
): VnRenderState {
  const { poseId, poseCfg, variant } = candidate;
  const neutralVariant = poseCfg.expressions.neutral?.[0];
  const preloadSet = new Set<string>([poseCfg.body]);
  for (const list of Object.values(poseCfg.expressions)) {
    for (const v of list) {
      v.eyes.forEach((p) => preloadSet.add(p));
      v.mouth.forEach((p) => preloadSet.add(p));
    }
  }
  return {
    render_mode: 'vn_layered',
    outfit_id: outfitId,
    pose_id: poseId,
    variant_id: variant.id,
    emotion,
    intensity,
    motion: variant.motion ?? 'none',
    blink: variant.blink ?? true,
    idle_decay_seconds: rig.idle_decay_seconds ?? 25,
    canvas: poseCfg.canvas,
    eye_rect: poseCfg.layers.eye_rect,
    mouth_rect: poseCfg.layers.mouth_rect,
    body_path: poseCfg.body,
    eye_paths: variant.eyes,
    mouth_paths: variant.mouth,
    neutral_eye_paths: neutralVariant ? neutralVariant.eyes : variant.eyes,
    neutral_mouth_paths: neutralVariant ? neutralVariant.mouth : variant.mouth,
    neutral_blink: neutralVariant ? neutralVariant.blink : true,
    pose_preload_paths: Array.from(preloadSet),
  };
}

function buildInitialVnStateFromRig(
  rig: VnRigManifestPublic,
  emotion: EmotionKey,
  intensity = 0.5,
  preferredOutfitId?: string | null,
  scheduleEnabled?: boolean,
): VnRenderState | null {
  const outfitId = resolveVnOutfitId(rig, preferredOutfitId, scheduleEnabled);
  const outfitCfg = rig.outfits[outfitId];
  if (!outfitCfg) {
    return null;
  }
  const candidates = collectVnCandidatesForEmotion(outfitCfg, emotion);
  if (candidates.length === 0) {
    return null;
  }
  const firstPoseId = candidates[0].poseId;
  const matchedByIntensity = candidates.filter(
    (item) =>
      item.poseId === firstPoseId &&
      intensity >= item.variant.min_intensity &&
      intensity <= item.variant.max_intensity,
  );
  const selected = matchedByIntensity[0] ?? candidates[0];
  return buildVnRenderStateFromCandidate(rig, outfitId, selected, emotion, intensity);
}

function computePreviewEffectsForEmotion(emotion: EmotionKey): string[] {
  switch (emotion) {
    case 'shy':
      return ['blush_glow', 'soft_sparkle'];
    case 'happy':
      return ['sakura_petals', 'warm_glow'];
    case 'pout':
      return ['pout_pulse'];
    case 'comforting':
      return ['gentle_aura'];
    default:
      return [];
  }
}

const VALID_SCENES: ReadonlySet<string> = new Set([
  'default',
  'cozy_study',
  'sunset_warm',
]);

function normalizeScenePreset(raw: string | undefined): ScenePresetId {
  if (raw && VALID_SCENES.has(raw)) {
    return raw as ScenePresetId;
  }
  return 'default';
}

export function resolveCharacterAssetForEmotion(
  character: CharacterSummary | null,
  emotion: EmotionKey,
): CharacterAssetSummary | null {
  if (!character || character.assets.length === 0) {
    return null;
  }

  const readyByPriority = character.assets
    .filter((asset) => asset.status === 'ready')
    .sort((a, b) => b.priority - a.priority);

  const direct = readyByPriority.find((asset) => asset.emotion === emotion);
  if (direct) {
    return direct;
  }

  const fallbackEmotion = character.fallbacks?.emotion_fallbacks?.[emotion];
  if (fallbackEmotion) {
    const viaFallback = readyByPriority.find((asset) => asset.emotion === fallbackEmotion);
    if (viaFallback) {
      return viaFallback;
    }
  }

  return (
    readyByPriority.find((asset) => asset.asset_id === character.default_asset_id) ??
    readyByPriority[0] ??
    character.assets[0] ??
    null
  );
}

function isCustomAsset(asset: CharacterAssetSummary | null | undefined): boolean {
  if (!asset) {
    return false;
  }
  return !asset.is_core || asset.asset_id.startsWith('custom_') || asset.priority >= 200;
}

function isVariantAsset(asset: CharacterAssetSummary | null | undefined): boolean {
  if (!asset) {
    return false;
  }
  return (
    asset.tags.includes('variant') ||
    asset.asset_id.endsWith('_v1') ||
    asset.asset_id.endsWith('_v2')
  );
}

export function resolvePreferredAssetId(
  character: CharacterSummary | null,
  emotion: EmotionKey,
  historicalAssetId?: string | null,
): string | null {
  if (!character) {
    return historicalAssetId ?? null;
  }

  const resolved = resolveCharacterAssetForEmotion(character, emotion);
  if (!resolved) {
    return historicalAssetId ?? character.default_asset_id ?? null;
  }

  if (!historicalAssetId) {
    return resolved.asset_id;
  }

  const historical = character.assets.find(
    (asset) => asset.asset_id === historicalAssetId && asset.status === 'ready',
  );
  if (!historical) {
    return resolved.asset_id;
  }

  if (
    resolved.priority > historical.priority ||
    (isCustomAsset(resolved) && !isCustomAsset(historical))
  ) {
    return resolved.asset_id;
  }

  return historical.asset_id;
}

function mapStoredMessageToHistoryEntry(
  msg: StoredMessage,
  characterDisplayName: string,
): DialogueHistoryEntry {
  const isUser = msg.role === 'user';
  const meta = msg.metadata_json ?? {};
  const emotionKey = normalizeEmotionKey(
    typeof meta.emotion === 'string' ? meta.emotion : 'neutral',
  );
  const subVi =
    typeof meta.subtitle_vi === 'string' && meta.subtitle_vi.trim()
      ? meta.subtitle_vi
      : msg.text;
  const formattedTime = new Date(msg.created_at).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return {
    id: msg.id,
    timestamp: formattedTime,
    createdAt: msg.created_at,
    conversationId: msg.conversation_id,
    role: isUser ? 'user' : 'assistant',
    speaker: isUser ? 'Bạn' : characterDisplayName,
    textJa: msg.text,
    textVi: isUser ? msg.text : subVi,
    emotionLabel: isUser ? 'Bạn' : MOOD_PRESETS[emotionKey].labelVi,
  };
}

export interface DynamicGreetingPayload {
  emotion: EmotionKey;
  ja: string;
  vi: string;
}

export interface UseSidecarSessionOptions {
  enableAudioPlayback?: boolean;
  onAppAction?: (payload: AppActionEventPayload) => void;
  onMemoryUpdated?: (payload: { character_id: string; created_count?: number }) => void;
  onProactiveDelivered?: (payload: ProactiveMessagePayload) => void;
  getDynamicGreeting?: (characterId: string) => DynamicGreetingPayload | null;
}

export interface ToastNoticePayload {
  title: string;
  subtitle?: string;
  variant?: 'info' | 'success' | 'error';
  onClick?: () => void;
}

export type ToastNoticeInput = string | ToastNoticePayload;

export const ACTIVE_SCENE_PRESET_KEY = 'aic.stage.activeScenePreset';

function readStoredScenePreset(): ScenePresetId {
  try {
    const raw = window.localStorage.getItem(ACTIVE_SCENE_PRESET_KEY);
    if (raw === 'default' || raw === 'cozy_study' || raw === 'sunset_warm') {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'default';
}

function writeStoredScenePreset(scene: ScenePresetId): void {
  try {
    window.localStorage.setItem(ACTIVE_SCENE_PRESET_KEY, scene);
  } catch {
    // Ignore storage errors
  }
}

export interface UseSidecarSessionResult {
  connection: SidecarConnectionInfo | null;
  conversationId: string;
  sidecarStatus: SidecarStatus;
  health: HealthResponse | null;
  config: PublicConfigResponse | null;
  characters: CharacterSummary[];
  activeCharacterId: string;
  character: CharacterSummary | null;
  wsConnected: boolean;
  activeEmotion: EmotionKey;
  activeScene: ScenePresetId;
  activeEffects: string[];
  transitionMs: number;
  activeAssetId: string | null;
  activePreset: MoodPreset;
  dialogueJa: string;
  dialogueVi: string;
  subtitleRevision: number;
  isThinking: boolean;
  thinkingLane: 'fast' | 'deep' | null;
  isSpeakingAudio: boolean;
  isMuted: boolean;
  lastTurnLatency: TurnLatencyMetrics | null;
  turnCompletedCount: number;
  missingKeyError: string | null;
  spriteUrl: string | null;
  avatarUrl: string | null;
  characterAvatarUrls: Record<string, string>;
  history: DialogueHistoryEntry[];
  journalEntries: DialogueHistoryEntry[];
  conversations: ConversationSummary[];
  activeProactiveNotice: ActiveProactiveNotice | null;
  activeMusic: ActiveMusicState | null;
  musicPlaybackState: MusicPlaybackState;
  toastMessage: string | null;
  toastNotice: ToastNoticePayload | null;
  soulEngineDegradedReason: string | null;
  isLoading: boolean;
  dismissProactiveNotice: () => void;
  selectEmotion: (emotion: EmotionKey) => void;
  selectScene: (scene: ScenePresetId) => void;
  hydrateActiveScene: (scene: ScenePresetId) => void;
  applyDynamicGreeting: (greeting: DynamicGreetingPayload, options?: { force?: boolean }) => void;
  previewAsset: (asset: CharacterAssetSummary) => void;
  refreshCharacters: () => Promise<void>;
  switchCharacter: (characterId: string) => Promise<void>;
  loadAssetThumbnail: (characterId: string, assetId: string) => Promise<string | null>;
  uploadCharacterAvatar: (characterId: string, file: File) => Promise<CharacterSummary>;
  resetCharacterAvatar: (characterId: string) => Promise<CharacterSummary>;
  loadVnAssetBlob: (characterId: string, relPath: string) => Promise<Blob>;
  configureVnPackPath: (path: string | null) => Promise<CharacterSummary>;
  importVnPackArchive: (file: File) => Promise<CharacterSummary>;
  selectVnOutfit: (
    outfitId: string | null,
    scheduleEnabled?: boolean,
  ) => Promise<CharacterSummary>;
  cycleVnVariant: () => void;
  activeVnState: VnRenderState | null;
  vnRigFailed: boolean;
  mouthLevel: MouthLevel;
  releaseSpriteUrl: (url: string) => void;
  sendMessage: (text: string) => void;
  submitVoiceTurn: (
    audioBlob: Blob,
    durationMs: number,
    options?: { vadPreverified?: boolean },
  ) => Promise<void>;
  cancelActiveTurn: () => void;
  startNewConversation: () => Promise<void>;
  switchConversation: (targetConversationId: string) => Promise<void>;
  deleteConversation: (targetConversationId: string) => Promise<boolean>;
  toggleMute: () => void;
  stopAudio: () => void;
  setTtsSoftDucked: (ducked: boolean) => void;
  playMusicEntry: (song: SongEntry, trigger?: MusicTrigger) => Promise<void>;
  toggleMusicPause: () => Promise<void>;
  stopMusic: (fadeOutMs?: number) => void;
  setMusicVolume: (volume: number) => void;
  setMusicMicDucked: (ducked: boolean) => void;
  seekMusic: (timeS: number) => void;
  playNextMusic: () => Promise<void>;
  playPrevMusic: () => Promise<void>;
  clearMissingKeyError: () => void;
  notifyPlaceholder: (message: ToastNoticeInput) => void;
  clearToastMessage: () => void;
  clearSoulEngineDegraded: () => void;
  retryConnect: () => Promise<void>;
  broadcastStageSync: () => void;
  requestStageSync: () => void;
}

export function useSidecarSession(
  options: UseSidecarSessionOptions = {},
): UseSidecarSessionResult {
  const enableAudioPlayback = options.enableAudioPlayback ?? false;
  const onAppActionRef = useRef(options.onAppAction);
  onAppActionRef.current = options.onAppAction;
  const onMemoryUpdatedRef = useRef(options.onMemoryUpdated);
  onMemoryUpdatedRef.current = options.onMemoryUpdated;
  const onProactiveDeliveredRef = useRef(options.onProactiveDelivered);
  onProactiveDeliveredRef.current = options.onProactiveDelivered;
  const getDynamicGreetingRef = useRef(options.getDynamicGreeting);
  getDynamicGreetingRef.current = options.getDynamicGreeting;
  const [connection, setConnection] = useState<SidecarConnectionInfo | null>(null);
  const [conversationId, setConversationId] = useState<string>(DEFAULT_CONVERSATION_ID);
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus>({
    state: 'starting',
    host: null,
    port: null,
    version: null,
    errorMessage: null,
    recentStderr: [],
  });
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [config, setConfig] = useState<PublicConfigResponse | null>(null);
  const [characters, setCharacters] = useState<CharacterSummary[]>([]);
  const [activeCharacterId, setActiveCharacterId] = useState<string>('miku_nakano');
  const [wsConnected, setWsConnected] = useState(false);
  const wsConnectedRef = useRef(false);
  const [activeEmotion, setActiveEmotion] = useState<EmotionKey>('shy');
  const [activeScene, setActiveScene] = useState<ScenePresetId>(() => readStoredScenePreset());
  const [spriteRefreshNonce, setSpriteRefreshNonce] = useState<number>(0);
  const [activeEffects, setActiveEffects] = useState<string[]>(() =>
    computePreviewEffectsForEmotion('shy'),
  );
  const [transitionMs, setTransitionMs] = useState<number>(280);
  const [activeAssetId, setActiveAssetId] = useState<string | null>(null);
  const [dialogueJa, setDialogueJa] = useState<string>(MOOD_PRESETS.shy.dialogueJa);
  const [dialogueVi, setDialogueVi] = useState<string>(MOOD_PRESETS.shy.dialogueVi);
  const [subtitleRevision, setSubtitleRevision] = useState<number>(0);
  const [isThinking, setIsThinking] = useState(false);
  const [thinkingLane, setThinkingLane] = useState<'fast' | 'deep' | null>(null);
  const [isSpeakingAudio, setIsSpeakingAudio] = useState(false);
  const [mouthLevel, setMouthLevel] = useState<MouthLevel>(0);
  const [activeVnState, setActiveVnState] = useState<VnRenderState | null>(null);
  const [vnRigFailed, setVnRigFailed] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [lastTurnLatency, setLastTurnLatency] = useState<TurnLatencyMetrics | null>(null);
  const [turnCompletedCount, setTurnCompletedCount] = useState<number>(0);
  const [missingKeyError, setMissingKeyError] = useState<string | null>(null);
  const [spriteUrl, setSpriteUrl] = useState<string | null>(null);
  const [characterAvatarUrls, setCharacterAvatarUrls] = useState<Record<string, string>>({});
  const [avatarVersionByChar, setAvatarVersionByChar] = useState<Record<string, number>>({});
  const [activeProactiveNotice, setActiveProactiveNotice] =
    useState<ActiveProactiveNotice | null>(null);
  const [activeMusic, setActiveMusic] = useState<ActiveMusicState | null>(null);
  const [musicPlaybackState, setMusicPlaybackState] = useState<MusicPlaybackState>({
    isPlaying: false,
    currentTimeS: 0,
    durationS: 0,
    volume: 0.75,
    isDucked: false,
  });
  const [toastNotice, setToastNotice] = useState<ToastNoticePayload | null>(null);
  const toastMessage = toastNotice?.title ?? null;
  const [soulEngineDegradedReason, setSoulEngineDegradedReason] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [history, setHistory] = useState<DialogueHistoryEntry[]>([
    {
      id: 'init-1',
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      role: 'assistant',
      speaker: 'Nakano Miku',
      textJa: MOOD_PRESETS.shy.dialogueJa,
      textVi: MOOD_PRESETS.shy.dialogueVi,
      emotionLabel: MOOD_PRESETS.shy.labelVi,
    },
  ]);
  const [journalEntries, setJournalEntries] = useState<DialogueHistoryEntry[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);

  const refreshConversations = useCallback(async (targetCharacterId?: string) => {
    const api = apiRef.current;
    const charId = targetCharacterId ?? activeCharacterIdRef.current;
    if (!api || typeof api.getConversations !== 'function' || !charId) {
      return;
    }
    try {
      const res = await api.getConversations(charId);
      if (!isMountedRef.current || activeCharacterIdRef.current !== charId) {
        return;
      }
      const list = Array.isArray(res?.conversations) ? res.conversations : [];
      setConversations(list.filter((conv) => conv.character_id === charId));
    } catch {
      // Non-fatal: keep existing conversations list
    }
  }, []);

  const cleanupAndRefreshConversations = useCallback(
    async (targetCharacterId?: string, excludeConversationId?: string) => {
      const api = apiRef.current;
      const charId = targetCharacterId ?? activeCharacterIdRef.current;
      if (!api || !charId) {
        return;
      }
      if (typeof api.cleanupEmptyConversations === 'function') {
        await api
          .cleanupEmptyConversations(charId, excludeConversationId)
          .catch(() => null);
      }
      if (!isMountedRef.current || activeCharacterIdRef.current !== charId) {
        return;
      }
      await refreshConversations(charId);
    },
    [refreshConversations],
  );

  const restoreVisualFromMessages = useCallback(
    (
      messages: StoredMessage[],
      targetPack: CharacterSummary | null,
      fallbackEmotion?: EmotionKey,
    ) => {
      const latestAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
      if (latestAssistant) {
        const meta = latestAssistant.metadata_json ?? {};
        setDialogueJa(latestAssistant.text);
        const subVi =
          typeof meta.subtitle_vi === 'string' && meta.subtitle_vi.trim()
            ? meta.subtitle_vi
            : latestAssistant.text;
        setDialogueVi(subVi);
        const restoredEmotion =
          typeof meta.emotion === 'string'
            ? normalizeEmotionKey(meta.emotion)
            : (fallbackEmotion ?? activeEmotionRef.current);
        if (typeof meta.emotion === 'string' || fallbackEmotion) {
          setActiveEmotion(restoredEmotion);
        }
        const preferredAssetId = resolvePreferredAssetId(
          targetPack,
          restoredEmotion,
          typeof meta.asset_id === 'string' ? meta.asset_id : null,
        );
        if (preferredAssetId) {
          setActiveAssetId(preferredAssetId);
        }
        return;
      }
      if (fallbackEmotion) {
        const dyn = getDynamicGreetingRef.current?.(
          targetPack?.character_id ?? activeCharacterIdRef.current,
        );
        if (dyn) {
          setActiveEmotion(dyn.emotion);
          setActiveAssetId(
            resolvePreferredAssetId(
              targetPack,
              dyn.emotion,
              targetPack?.default_asset_id ?? null,
            ),
          );
          setDialogueJa(dyn.ja);
          setDialogueVi(dyn.vi);
        } else {
          setActiveEmotion(fallbackEmotion);
          setActiveAssetId(
            resolvePreferredAssetId(
              targetPack,
              fallbackEmotion,
              targetPack?.default_asset_id ?? null,
            ),
          );
          setDialogueJa(MOOD_PRESETS[fallbackEmotion].dialogueJa);
          setDialogueVi(MOOD_PRESETS[fallbackEmotion].dialogueVi);
        }
      }
    },
    [],
  );

  const appendLiveHistoryEntry = useCallback((entry: DialogueHistoryEntry) => {
    setHistory((prev) => [entry, ...prev.slice(0, 49)]);
    setJournalEntries((prev) =>
      prev.some((item) => item.id === entry.id) ? prev : [entry, ...prev.slice(0, 299)],
    );
  }, []);

  const character = useMemo(
    () =>
      characters.find((item) => item.character_id === activeCharacterId) ??
      characters[0] ??
      null,
    [characters, activeCharacterId],
  );

  const wsRef = useRef<SidecarWsClient | null>(null);
  const apiRef = useRef<SidecarApiClient | null>(null);
  const connectionRef = useRef<SidecarConnectionInfo | null>(null);
  const charactersRef = useRef<CharacterSummary[]>([]);
  const activeCharacterIdRef = useRef<string>('miku_nakano');
  const activeEmotionRef = useRef<EmotionKey>('shy');
  const conversationIdRef = useRef<string>(DEFAULT_CONVERSATION_ID);
  const historyLengthRef = useRef<number>(0);
  const historyRef = useRef<DialogueHistoryEntry[]>([]);
  const characterRef = useRef<CharacterSummary | null>(null);
  const spriteUrlRef = useRef<string | null>(null);
  const allocatedBlobUrlsRef = useRef<Set<string>>(new Set());
  const avatarBlobUrlsRef = useRef<Map<string, string>>(new Map());
  const loadedAvatarSigRef = useRef<Map<string, string>>(new Map());
  const audioQueueRef = useRef<AudioQueuePlayer | null>(null);
  const musicPlayerRef = useRef<CompanionMusicPlayer | null>(null);
  const pendingMusicRef = useRef<MusicPlayPayload | null>(null);
  const isSpeakingAudioRef = useRef<boolean>(false);
  const isThinkingRef = useRef<boolean>(false);
  const isMicDuckedRef = useRef<boolean>(false);
  const proactiveAudioActiveRef = useRef<boolean>(false);
  const pendingProactiveAudioRef = useRef<
    Array<{ turnId: string; audioId: string | null; triggerType: ProactiveTriggerKind }>
  >([]);
  const proactiveChimeAbortRef = useRef<AbortController | null>(null);
  const proactiveChimeTimerRef = useRef<number | null>(null);
  const drainNextProactiveAudioRef = useRef<() => void>(() => {});
  const ttsActiveTurnsRef = useRef<Set<string>>(new Set());
  const musicPlayTokenRef = useRef<number>(0);
  const activeMusicRef = useRef<ActiveMusicState | null>(null);
  const musicVolumeRef = useRef<number>(0.75);
  const activeVnRigRef = useRef<VnRigManifestPublic | null>(null);
  const activeVnStateRef = useRef<VnRenderState | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  const isMutedRef = useRef<boolean>(false);
  const enableAudioPlaybackRef = useRef<boolean>(enableAudioPlayback);
  const toastTimerRef = useRef<number | null>(null);
  const pendingCharacterSwitchRef = useRef<string | null>(null);
  const muteLipSyncIntervalRef = useRef<number | null>(null);
  const muteLipSyncEndTimeoutRef = useRef<number | null>(null);
  const refreshCharactersRef = useRef<(() => Promise<void>) | null>(null);
  const isMountedRef = useRef(true);
  const connectSessionWsRef = useRef<
    ((conn: SidecarConnectionInfo, targetConversationId: string, characterDisplayName: string) => void) | null
  >(null);

  connectionRef.current = connection;
  charactersRef.current = characters;
  activeCharacterIdRef.current = activeCharacterId;
  activeEmotionRef.current = activeEmotion;
  conversationIdRef.current = conversationId;
  historyLengthRef.current = history.length;
  historyRef.current = history;
  characterRef.current = character;
  activeVnStateRef.current = activeVnState;
  enableAudioPlaybackRef.current = enableAudioPlayback;
  isMutedRef.current = isMuted;
  isThinkingRef.current = isThinking;

  const stopMuteTextLipSync = useCallback(() => {
    if (muteLipSyncIntervalRef.current !== null) {
      window.clearInterval(muteLipSyncIntervalRef.current);
      muteLipSyncIntervalRef.current = null;
    }
    if (muteLipSyncEndTimeoutRef.current !== null) {
      window.clearTimeout(muteLipSyncEndTimeoutRef.current);
      muteLipSyncEndTimeoutRef.current = null;
    }
    setMouthLevel(0);
  }, []);

  const startMuteTextLipSync = useCallback(
    (replyText: string) => {
      if (
        !enableAudioPlaybackRef.current ||
        !isMutedRef.current ||
        activeVnStateRef.current === null
      ) {
        return;
      }
      const trimmed = replyText.trim();
      if (!trimmed) {
        return;
      }
      stopMuteTextLipSync();
      const pattern: MouthLevel[] = [1, 2, 1, 0, 2, 1];
      let tick = 0;
      setMouthLevel(pattern[0]);
      muteLipSyncIntervalRef.current = window.setInterval(() => {
        tick += 1;
        setMouthLevel(pattern[tick % pattern.length]);
      }, 115);
      const durationMs = Math.min(4500, Math.max(900, trimmed.length * 45));
      muteLipSyncEndTimeoutRef.current = window.setTimeout(() => {
        stopMuteTextLipSync();
      }, durationMs);
    },
    [stopMuteTextLipSync],
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stopMuteTextLipSync();
      if (proactiveChimeAbortRef.current) {
        proactiveChimeAbortRef.current.abort();
        proactiveChimeAbortRef.current = null;
      }
      if (proactiveChimeTimerRef.current !== null) {
        window.clearTimeout(proactiveChimeTimerRef.current);
        proactiveChimeTimerRef.current = null;
      }
      pendingProactiveAudioRef.current = [];
      proactiveAudioActiveRef.current = false;
      audioQueueRef.current?.dispose();
      audioQueueRef.current = null;
      pendingMusicRef.current = null;
      musicPlayTokenRef.current += 1;
      musicPlayerRef.current?.dispose();
      musicPlayerRef.current = null;
    };
  }, [stopMuteTextLipSync]);

  const syncMusicDuckedState = useCallback(() => {
    const combinedDucked =
      isSpeakingAudioRef.current || isMicDuckedRef.current || proactiveAudioActiveRef.current;
    setMusicPlaybackState((prev) =>
      prev.isDucked === combinedDucked ? prev : { ...prev, isDucked: combinedDucked },
    );
  }, []);

  const clearProactiveAudioPlayback = useCallback(() => {
    if (proactiveChimeAbortRef.current) {
      proactiveChimeAbortRef.current.abort();
      proactiveChimeAbortRef.current = null;
    }
    if (proactiveChimeTimerRef.current !== null) {
      window.clearTimeout(proactiveChimeTimerRef.current);
      proactiveChimeTimerRef.current = null;
    }
    pendingProactiveAudioRef.current = [];
    proactiveAudioActiveRef.current = false;
    musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
    syncMusicDuckedState();
  }, [syncMusicDuckedState]);

  const setMusicMicDucked = useCallback(
    (ducked: boolean) => {
      if (isMicDuckedRef.current === ducked) {
        return;
      }
      isMicDuckedRef.current = ducked;
      musicPlayerRef.current?.setMicDucked(ducked);
      syncMusicDuckedState();
      if (!ducked) {
        drainNextProactiveAudioRef.current();
      }
    },
    [syncMusicDuckedState],
  );

  const stopMusic = useCallback((fadeOutMs = 240) => {
    pendingMusicRef.current = null;
    musicPlayTokenRef.current += 1;
    musicPlayerRef.current?.stop(fadeOutMs);
    activeMusicRef.current = null;
    setActiveMusic(null);
    setMusicPlaybackState((prev) => ({
      ...prev,
      isPlaying: false,
      currentTimeS: 0,
      durationS: 0,
    }));
  }, []);

  const ensureMusicPlayer = useCallback((): CompanionMusicPlayer | null => {
    if (!enableAudioPlaybackRef.current) {
      return null;
    }
    if (!musicPlayerRef.current) {
      musicPlayerRef.current = new CompanionMusicPlayer({
        onPlayStateChange: (playing) => {
          if (!isMountedRef.current) {
            return;
          }
          setMusicPlaybackState((prev) => ({ ...prev, isPlaying: playing }));
        },
        onTimeUpdate: (currentTimeS, durationS) => {
          if (!isMountedRef.current) {
            return;
          }
          setMusicPlaybackState((prev) => ({
            ...prev,
            currentTimeS,
            durationS: durationS > 0 ? durationS : prev.durationS,
          }));
        },
        onEnded: () => {
          if (!isMountedRef.current) {
            return;
          }
          activeMusicRef.current = null;
          setActiveMusic(null);
          setMusicPlaybackState((prev) => ({
            ...prev,
            isPlaying: false,
            currentTimeS: 0,
          }));
        },
        onError: () => {
          if (!isMountedRef.current) {
            return;
          }
          activeMusicRef.current = null;
          setActiveMusic(null);
          setMusicPlaybackState((prev) => ({
            ...prev,
            isPlaying: false,
            currentTimeS: 0,
          }));
        },
      });
    }
    return musicPlayerRef.current;
  }, []);

  const startMusicPlayback = useCallback(
    async (input: {
      songId: string;
      characterId: string;
      title: string;
      artist?: string | null;
      mood: SongEntry['mood'];
      durationS?: number | null;
      source?: SongEntry['source'];
      trigger: MusicTrigger;
      audioUrl: string;
      volume: number;
    }) => {
      const conn = connectionRef.current;
      if (!enableAudioPlaybackRef.current || isMutedRef.current || !conn) {
        return;
      }
      const player = ensureMusicPlayer();
      if (!player) {
        return;
      }
      const token = ++musicPlayTokenRef.current;
      const resolvedUrl = input.audioUrl.startsWith('http')
        ? input.audioUrl
        : `http://${conn.host}:${conn.port}${input.audioUrl}`;
      const nextActive: ActiveMusicState = {
        songId: input.songId,
        title: input.title,
        artist: input.artist ?? null,
        mood: input.mood,
        durationS: input.durationS ?? null,
        trigger: input.trigger,
        audioUrl: resolvedUrl,
        source: input.source,
      };
      activeMusicRef.current = nextActive;
      setActiveMusic(nextActive);
      setMusicPlaybackState((prev) => ({
        ...prev,
        isPlaying: true,
        currentTimeS: 0,
        durationS: input.durationS ?? 0,
        volume: input.volume,
        isDucked: isSpeakingAudioRef.current || isMicDuckedRef.current,
      }));
      player.setDucked(isSpeakingAudioRef.current);
      player.setMicDucked(isMicDuckedRef.current);
      await player.play(resolvedUrl, conn.sessionToken, {
        volume: input.volume,
        fadeInMs: 280,
      });
      if (musicPlayTokenRef.current !== token) {
        return;
      }
    },
    [ensureMusicPlayer],
  );

  const dismissProactiveNotice = useCallback(() => {
    setActiveProactiveNotice(null);
  }, []);

  const ensureAudioQueue = useCallback((): AudioQueuePlayer | null => {
    if (!enableAudioPlaybackRef.current) {
      return null;
    }
    if (!audioQueueRef.current) {
      audioQueueRef.current = new AudioQueuePlayer({
        fetchAudioBlob: (audioId) => {
          if (!apiRef.current) {
            return Promise.reject(new Error('API client unavailable'));
          }
          return apiRef.current.fetchAudioBlob(audioId);
        },
        onSpeakingChange: (speaking) => {
          isSpeakingAudioRef.current = speaking;
          setIsSpeakingAudio(speaking);
          musicPlayerRef.current?.setDucked(speaking);
          syncMusicDuckedState();
          if (!speaking) {
            setMouthLevel(0);
            ttsActiveTurnsRef.current.clear();
            const queued = pendingMusicRef.current;
            if (queued) {
              pendingMusicRef.current = null;
              void startMusicPlayback({
                songId: queued.song_id,
                characterId: queued.character_id,
                title: queued.title,
                artist: queued.artist,
                mood: queued.mood,
                durationS: queued.duration_s,
                source: queued.source,
                trigger: queued.trigger,
                audioUrl: queued.audio_url,
                volume: queued.volume,
              });
            }
          }
        },
        onMouthLevelChange: (level) => {
          setMouthLevel(level);
        },
        onQueueDrained: () => {
          ttsActiveTurnsRef.current.clear();
          isSpeakingAudioRef.current = false;
          proactiveAudioActiveRef.current = false;
          musicPlayerRef.current?.setDucked(false);
          syncMusicDuckedState();
          const queued = pendingMusicRef.current;
          if (queued && !isMutedRef.current) {
            pendingMusicRef.current = null;
            void startMusicPlayback({
              songId: queued.song_id,
              characterId: queued.character_id,
              title: queued.title,
              artist: queued.artist,
              mood: queued.mood,
              durationS: queued.duration_s,
              source: queued.source,
              trigger: queued.trigger,
              audioUrl: queued.audio_url,
              volume: queued.volume,
            });
          }
          drainNextProactiveAudioRef.current();
        },
      });
    }
    return audioQueueRef.current;
  }, [startMusicPlayback, syncMusicDuckedState]);

  const drainNextProactiveAudio = useCallback(() => {
    if (!enableAudioPlaybackRef.current) {
      pendingProactiveAudioRef.current = [];
      return;
    }
    if (isMutedRef.current) {
      pendingProactiveAudioRef.current = [];
      return;
    }
    if (
      isSpeakingAudioRef.current ||
      isThinkingRef.current ||
      activeTurnIdRef.current !== null ||
      isMicDuckedRef.current ||
      proactiveAudioActiveRef.current
    ) {
      return;
    }
    const nextItem = pendingProactiveAudioRef.current.shift();
    if (!nextItem) {
      return;
    }

    // PR #100: Gentle check-ins (inactivity / bedtime) skip the alarm chime completely.
    if (nextItem.triggerType !== 'reminder') {
      if (nextItem.audioId && apiRef.current) {
        const queue = ensureAudioQueue();
        if (queue) {
          proactiveAudioActiveRef.current = true;
          musicPlayerRef.current?.setDucked(true);
          syncMusicDuckedState();
          queue.enqueue({
            turnId: nextItem.turnId,
            chunkIndex: 0,
            audioId: nextItem.audioId,
            isFinal: true,
          });
          return;
        }
      }
      proactiveAudioActiveRef.current = false;
      musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
      syncMusicDuckedState();
      drainNextProactiveAudioRef.current();
      return;
    }

    proactiveAudioActiveRef.current = true;
    musicPlayerRef.current?.setDucked(true);
    syncMusicDuckedState();

    const controller = new AbortController();
    proactiveChimeAbortRef.current = controller;

    void (async () => {
      try {
        await playGentleReminderChime({ signal: controller.signal });
        if (controller.signal.aborted || !isMountedRef.current || isMutedRef.current) {
          if (proactiveChimeAbortRef.current === controller) {
            proactiveChimeAbortRef.current = null;
            proactiveAudioActiveRef.current = false;
            musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
            syncMusicDuckedState();
          }
          return;
        }
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            if (proactiveChimeTimerRef.current !== null) {
              window.clearTimeout(proactiveChimeTimerRef.current);
              proactiveChimeTimerRef.current = null;
            }
            resolve();
          };
          proactiveChimeTimerRef.current = window.setTimeout(() => {
            proactiveChimeTimerRef.current = null;
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, 320);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        if (controller.signal.aborted || !isMountedRef.current || isMutedRef.current) {
          if (proactiveChimeAbortRef.current === controller) {
            proactiveChimeAbortRef.current = null;
            proactiveAudioActiveRef.current = false;
            musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
            syncMusicDuckedState();
          }
          return;
        }
        if (proactiveChimeAbortRef.current === controller) {
          proactiveChimeAbortRef.current = null;
        }
        if (nextItem.audioId && apiRef.current) {
          const queue = ensureAudioQueue();
          if (queue) {
            queue.enqueue({
              turnId: nextItem.turnId,
              chunkIndex: 0,
              audioId: nextItem.audioId,
              isFinal: true,
            });
            return;
          }
        }
        proactiveAudioActiveRef.current = false;
        musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
        syncMusicDuckedState();
        drainNextProactiveAudioRef.current();
      } catch {
        if (proactiveChimeAbortRef.current === controller) {
          proactiveChimeAbortRef.current = null;
        }
        proactiveAudioActiveRef.current = false;
        musicPlayerRef.current?.setDucked(isSpeakingAudioRef.current);
        syncMusicDuckedState();
        drainNextProactiveAudioRef.current();
      }
    })();
  }, [ensureAudioQueue, syncMusicDuckedState]);

  drainNextProactiveAudioRef.current = drainNextProactiveAudio;

  const setTtsSoftDucked = useCallback((ducked: boolean) => {
    audioQueueRef.current?.setSoftDucked(ducked);
  }, []);

  const stopAudio = useCallback(() => {
    stopMuteTextLipSync();
    clearProactiveAudioPlayback();
    audioQueueRef.current?.setSoftDucked(false);
    audioQueueRef.current?.clear();
    isSpeakingAudioRef.current = false;
    ttsActiveTurnsRef.current.clear();
    setIsSpeakingAudio(false);
    setMouthLevel(0);
    musicPlayerRef.current?.setDucked(false);
    syncMusicDuckedState();
  }, [clearProactiveAudioPlayback, stopMuteTextLipSync, syncMusicDuckedState]);

  const playMusicEntry = useCallback(
    async (song: SongEntry, trigger: MusicTrigger = 'manual') => {
      const charId = activeCharacterIdRef.current;
      await startMusicPlayback({
        songId: song.id,
        characterId: charId,
        title: song.title,
        artist: song.artist,
        mood: song.mood,
        durationS: song.duration_s,
        source: song.source,
        trigger,
        audioUrl: `/api/v1/characters/${encodeURIComponent(charId)}/songs/${encodeURIComponent(song.id)}/audio`,
        volume: musicVolumeRef.current,
      });
    },
    [startMusicPlayback],
  );

  const toggleMusicPause = useCallback(async () => {
    const player = musicPlayerRef.current;
    if (!player) return;
    await player.togglePause();
  }, []);

  const setMusicVolume = useCallback((volume: number) => {
    const clamped = Math.max(0, Math.min(1, volume));
    musicVolumeRef.current = clamped;
    musicPlayerRef.current?.setVolume(clamped);
    setMusicPlaybackState((prev) =>
      Math.abs(prev.volume - clamped) < 1e-6 ? prev : { ...prev, volume: clamped },
    );
  }, []);

  const seekMusic = useCallback((timeS: number) => {
    musicPlayerRef.current?.seek(timeS);
  }, []);

  const playNextMusic = useCallback(async () => {
    if (!apiRef.current) return;
    try {
      const res = await apiRef.current.getCharacterSongs(activeCharacterIdRef.current);
      if (res.songs.length === 0) return;
      const currentId = activeMusicRef.current?.songId;
      const idx = currentId ? res.songs.findIndex((s) => s.id === currentId) : -1;
      const nextSong = res.songs[(idx + 1) % res.songs.length];
      if (nextSong) {
        await playMusicEntry(nextSong, 'manual');
      }
    } catch {
      // Ignore transient list errors
    }
  }, [playMusicEntry]);

  const playPrevMusic = useCallback(async () => {
    if (!apiRef.current) return;
    try {
      const res = await apiRef.current.getCharacterSongs(activeCharacterIdRef.current);
      if (res.songs.length === 0) return;
      const currentId = activeMusicRef.current?.songId;
      const idx = currentId ? res.songs.findIndex((s) => s.id === currentId) : -1;
      const prevIdx = idx <= 0 ? res.songs.length - 1 : idx - 1;
      const prevSong = res.songs[prevIdx];
      if (prevSong) {
        await playMusicEntry(prevSong, 'manual');
      }
    } catch {
      // Ignore transient list errors
    }
  }, [playMusicEntry]);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      isMutedRef.current = next;
      if (next) {
        stopAudio();
        stopMusic(260);
      } else {
        stopMuteTextLipSync();
      }
      return next;
    });
  }, [stopAudio, stopMusic, stopMuteTextLipSync]);

  const enqueueEphemeralAudioChunk = useCallback(
    (
      turnId: string,
      chunkIndex: number,
      audioId: string,
      isFinal?: boolean,
      pauseAfterMs?: number,
    ) => {
      if (!enableAudioPlaybackRef.current || isMutedRef.current || !apiRef.current) {
        return;
      }
      const queue = ensureAudioQueue();
      queue?.enqueue({ turnId, chunkIndex, audioId, isFinal, pauseAfterMs });
    },
    [ensureAudioQueue],
  );

  const notifyPlaceholder = useCallback((message: ToastNoticeInput) => {
    const payload: ToastNoticePayload =
      typeof message === 'string'
        ? { title: message, variant: 'info' }
        : { variant: 'info', ...message };
    setToastNotice(payload);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastNotice(null);
    }, payload.onClick ? 5000 : 3800);
  }, []);

  const clearToastMessage = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastNotice(null);
  }, []);

  const clearSoulEngineDegraded = useCallback(() => {
    setSoulEngineDegradedReason(null);
  }, []);

  const refreshCharacters = useCallback(async () => {
    const api = apiRef.current;
    if (!api) {
      return;
    }
    const charsRes = await api.getCharacters();
    charactersRef.current = charsRes.characters;
    setCharacters(charsRes.characters);
    const nextChar =
      charsRes.characters.find((item) => item.character_id === activeCharacterIdRef.current) ??
      charsRes.characters[0] ??
      null;
    characterRef.current = nextChar;
    if (nextChar && nextChar.character_id !== activeCharacterIdRef.current) {
      activeCharacterIdRef.current = nextChar.character_id;
      setActiveCharacterId(nextChar.character_id);
    }
    if (nextChar) {
      const preferred = resolveCharacterAssetForEmotion(nextChar, activeEmotionRef.current);
      if (preferred && isCustomAsset(preferred) && !isVariantAsset(preferred)) {
        setActiveAssetId((currentId) => {
          if (!currentId) {
            return preferred.asset_id;
          }
          const currentAsset = nextChar.assets.find((asset) => asset.asset_id === currentId);
          if (!currentAsset || !isCustomAsset(currentAsset)) {
            return preferred.asset_id;
          }
          return currentId;
        });
      }
    }
    setSpriteRefreshNonce((n) => n + 1);
  }, []);

  const connectSessionWs = useCallback(
    (
      conn: SidecarConnectionInfo,
      targetConversationId: string,
      characterDisplayName: string,
    ) => {
      wsRef.current?.disconnect();
      wsConnectedRef.current = false;
      const wsClient = new SidecarWsClient(conn, targetConversationId, {
        onConnectionChange: (connected) => {
          wsConnectedRef.current = connected;
          setWsConnected(connected);
        },
        onSttFinal: (payload, envelope) => {
          const cleanTranscript = payload.text?.trim();
          if (!cleanTranscript) {
            return;
          }
          appendLiveHistoryEntry({
            id: `voice-${envelope.turn_id ?? envelope.event_id}`,
            timestamp: new Date().toLocaleTimeString('vi-VN', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
            createdAt: envelope.timestamp || new Date().toISOString(),
            conversationId: envelope.conversation_id || conversationIdRef.current,
            role: 'user',
            speaker: 'Bạn',
            textJa: cleanTranscript,
            textVi: cleanTranscript,
            emotionLabel: 'Giọng nói',
          });
        },
        onAssistantThinking: (payload, envelope) => {
          activeTurnIdRef.current = envelope.turn_id ?? null;
          setIsThinking(true);
          setThinkingLane(payload.lane === 'deep' ? 'deep' : 'fast');
          setMissingKeyError(null);
        },
        onAssistantResponse: (payload, envelope) => {
          setIsThinking(false);
          setThinkingLane(null);
          const nextEmotion = normalizeEmotionKey(payload.emotion?.label);
          const subVi = payload.subtitle_translations?.['vi-VN'] ?? payload.text;
          const activeSpeaker = characterRef.current?.display_name ?? characterDisplayName;
          setActiveEmotion(nextEmotion);
          if (payload.asset_id) {
            setActiveAssetId(payload.asset_id);
          }
          setDialogueJa(payload.text);
          setDialogueVi(subVi);
          setSubtitleRevision((r) => r + 1);
          startMuteTextLipSync(payload.text);
          appendLiveHistoryEntry({
            id: envelope.turn_id ?? envelope.event_id,
            timestamp: new Date().toLocaleTimeString('vi-VN', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
            createdAt: envelope.timestamp || new Date().toISOString(),
            conversationId: envelope.conversation_id || conversationIdRef.current,
            role: 'assistant',
            speaker: activeSpeaker,
            textJa: payload.text,
            textVi: subVi,
            emotionLabel: MOOD_PRESETS[nextEmotion].labelVi,
          });
        },
        onSubtitleSegment: (payload) => {
          if (payload.locale === 'vi-VN' && payload.text) {
            setDialogueVi(payload.text);
            setSubtitleRevision((r) => r + 1);
          }
        },
        onVisualState: (payload, envelope) => {
          if (envelope.turn_id === 'auto-bootstrap-variant') {
            void refreshCharacters();
            return;
          }

          if (envelope.turn_id === 'auto-bootstrap') {
            void refreshCharacters();
            if (payload.character_id && payload.character_id === activeCharacterIdRef.current) {
              const readyEmotion = normalizeEmotionKey(payload.emotion);
              if (payload.asset_id && readyEmotion === activeEmotionRef.current) {
                setActiveAssetId(payload.asset_id);
                setSpriteRefreshNonce((n) => n + 1);
              }
            }
            return;
          }

          const isPendingMainSwitch =
            enableAudioPlaybackRef.current &&
            !envelope.turn_id &&
            pendingCharacterSwitchRef.current !== null &&
            payload.character_id === pendingCharacterSwitchRef.current &&
            normalizeEmotionKey(payload.emotion) === 'neutral';

          if (isPendingMainSwitch) {
            pendingCharacterSwitchRef.current = null;
            return;
          }

          if (payload.character_id && payload.character_id !== characterRef.current?.character_id) {
            const matched = charactersRef.current.find(
              (item) => item.character_id === payload.character_id,
            );
            activeCharacterIdRef.current = payload.character_id;
            setActiveCharacterId(payload.character_id);
            if (matched) {
              characterRef.current = matched;
            } else {
              void refreshCharacters();
            }
            if (!enableAudioPlaybackRef.current && apiRef.current && connectionRef.current) {
              const targetCharId = payload.character_id;
              const activeConn = connectionRef.current;
              void apiRef.current
                .getConversations(targetCharId)
                .catch(() => null)
                .then((listRes) => {
                  const nextConv = listRes?.conversations?.find(
                    (conv) => conv.character_id === targetCharId && conv.status !== 'archived',
                  );
                  const targetConvId =
                    nextConv?.id ??
                    (targetCharId === 'miku_nakano' ? DEFAULT_CONVERSATION_ID : null);
                  if (
                    targetConvId &&
                    targetConvId !== conversationIdRef.current &&
                    activeCharacterIdRef.current === targetCharId
                  ) {
                    conversationIdRef.current = targetConvId;
                    setConversationId(targetConvId);
                    connectSessionWsRef.current?.(
                      activeConn,
                      targetConvId,
                      matched?.display_name ?? targetCharId,
                    );
                  }
                });
            }
          }

          const nextEmotion = normalizeEmotionKey(payload.emotion);
          setActiveEmotion(nextEmotion);
          const resolvedPackForVn =
            (payload.character_id
              ? charactersRef.current.find((item) => item.character_id === payload.character_id)
              : null) ?? characterRef.current;
          if (payload.vn_state) {
            setActiveVnState(payload.vn_state);
          } else if (
            payload.vn_state === null &&
            resolvedPackForVn?.render_mode !== 'vn_layered'
          ) {
            setActiveVnState(null);
          }
          if (payload.scene) {
            const normalizedScene = normalizeScenePreset(payload.scene);
            if (!envelope.turn_id || normalizedScene !== 'default') {
              setActiveScene(normalizedScene);
            }
          }
          setActiveEffects(Array.isArray(payload.effects) ? payload.effects : []);
          setTransitionMs(
            typeof payload.transition_ms === 'number' && payload.transition_ms > 0
              ? payload.transition_ms
              : 250,
          );
          if (payload.asset_id) {
            const targetPack =
              (payload.character_id
                ? charactersRef.current.find((item) => item.character_id === payload.character_id)
                : null) ?? characterRef.current;
            const matchingAsset = targetPack?.assets.find(
              (asset) => asset.asset_id === payload.asset_id,
            );
            if (matchingAsset && matchingAsset.status !== 'ready') {
              const fallbackId =
                resolvePreferredAssetId(targetPack, nextEmotion, null) ?? payload.asset_id;
              setActiveAssetId(fallbackId);
            } else {
              setActiveAssetId(payload.asset_id);
              if (!matchingAsset && targetPack) {
                void refreshCharactersRef.current?.();
              }
            }
            setSpriteRefreshNonce((n) => n + 1);
          }
          // Preserve M0 manual mood-button synchronization when turn_id is null
          if (!envelope.turn_id) {
            const preset = MOOD_PRESETS[nextEmotion];
            const activeSpeaker = characterRef.current?.display_name ?? characterDisplayName;
            setDialogueJa(preset.dialogueJa);
            setDialogueVi(preset.dialogueVi);
            setSubtitleRevision((r) => r + 1);
            setHistory((prev) => [
              {
                id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
                timestamp: new Date().toLocaleTimeString('vi-VN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                }),
                role: 'assistant',
                speaker: activeSpeaker,
                textJa: preset.dialogueJa,
                textVi: preset.dialogueVi,
                emotionLabel: preset.labelVi,
              },
              ...prev.slice(0, 49),
            ]);
          }
        },
        onProactiveMessage: (payload, envelope) => {
          const nextEmotion = normalizeEmotionKey(payload.emotion);
          const replyJa = payload.reply_ja?.trim() || MOOD_PRESETS[nextEmotion].dialogueJa;
          const subtitleVi = payload.subtitle_vi?.trim() || replyJa;
          const eventId = payload.event_id || envelope.event_id;
          const intensity = typeof payload.intensity === 'number' ? payload.intensity : 0.65;
          const activeSpeaker = characterRef.current?.display_name ?? characterDisplayName;

          // PR #100: Only scheduled/manual reminders raise the floating popup banner.
          if (payload.trigger_type === 'reminder') {
            setActiveProactiveNotice({
              event_id: eventId,
              character_id:
                payload.character_id ||
                characterRef.current?.character_id ||
                activeCharacterIdRef.current,
              trigger_type: payload.trigger_type,
              reminder_id: payload.reminder_id ?? null,
              reply_ja: replyJa,
              subtitle_vi: subtitleVi,
              emotion: nextEmotion,
              intensity,
              audio_id: payload.audio_id ?? null,
            });
          }
          setActiveEmotion(nextEmotion);
          const resolvedAsset = resolveCharacterAssetForEmotion(characterRef.current, nextEmotion);
          if (resolvedAsset) {
            setActiveAssetId(resolvedAsset.asset_id);
          }
          if (activeVnRigRef.current) {
            const nextVn = buildInitialVnStateFromRig(
              activeVnRigRef.current,
              nextEmotion,
              intensity,
              characterRef.current?.active_vn_outfit ?? activeVnStateRef.current?.outfit_id,
              characterRef.current?.vn_schedule_enabled,
            );
            activeVnStateRef.current = nextVn;
            setActiveVnState(nextVn);
          }
          setActiveEffects(computePreviewEffectsForEmotion(nextEmotion));
          setDialogueJa(replyJa);
          setDialogueVi(subtitleVi);
          setSubtitleRevision((r) => r + 1);
          appendLiveHistoryEntry({
            id: `proactive-${eventId}`,
            timestamp: new Date().toLocaleTimeString('vi-VN', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
            createdAt: envelope.timestamp || new Date().toISOString(),
            conversationId: envelope.conversation_id || conversationIdRef.current,
            role: 'assistant',
            speaker: activeSpeaker,
            textJa: replyJa,
            textVi: subtitleVi,
            emotionLabel: MOOD_PRESETS[nextEmotion].labelVi,
          });
          onProactiveDeliveredRef.current?.(payload);
          if (enableAudioPlaybackRef.current && !isMutedRef.current) {
            pendingProactiveAudioRef.current.push({
              turnId: `proactive-${eventId}`,
              audioId: payload.audio_id ?? null,
              triggerType: payload.trigger_type,
            });
            if (pendingProactiveAudioRef.current.length > 3) {
              pendingProactiveAudioRef.current = pendingProactiveAudioRef.current.slice(-3);
            }
            drainNextProactiveAudioRef.current();
          }
        },
        onTurnCompleted: (payload) => {
          const prevTurnId = activeTurnIdRef.current;
          activeTurnIdRef.current = null;
          isThinkingRef.current = false;
          setIsThinking(false);
          setThinkingLane(null);
          if (payload.status === 'cancelled') {
            audioQueueRef.current?.cancelTurn(payload.turn_id ?? prevTurnId);
            if (payload.turn_id) {
              ttsActiveTurnsRef.current.delete(payload.turn_id);
            }
            if (
              pendingMusicRef.current &&
              (!pendingMusicRef.current.turn_id ||
                pendingMusicRef.current.turn_id === (payload.turn_id ?? prevTurnId))
            ) {
              pendingMusicRef.current = null;
            }
            if (!isSpeakingAudioRef.current) {
              drainNextProactiveAudioRef.current();
            }
            return;
          }
          if (!payload.audio_id && payload.turn_id) {
            ttsActiveTurnsRef.current.delete(payload.turn_id);
            const queued = pendingMusicRef.current;
            if (queued && queued.turn_id === payload.turn_id && !isSpeakingAudioRef.current) {
              pendingMusicRef.current = null;
              void startMusicPlayback({
                songId: queued.song_id,
                characterId: queued.character_id,
                title: queued.title,
                artist: queued.artist,
                mood: queued.mood,
                durationS: queued.duration_s,
                source: queued.source,
                trigger: queued.trigger,
                audioUrl: queued.audio_url,
                volume: queued.volume,
              });
            }
          }
          if (!isSpeakingAudioRef.current) {
            drainNextProactiveAudioRef.current();
          }
          setTurnCompletedCount((c) => c + 1);
          if (
            payload.llm_latency_ms !== undefined ||
            payload.tts_first_audio_ms !== undefined ||
            payload.stt_latency_ms !== undefined ||
            payload.end_to_end_ms !== undefined
          ) {
            setLastTurnLatency({
              sttMs: payload.stt_latency_ms ?? null,
              llmMs: payload.llm_latency_ms ?? null,
              ttsFirstAudioMs: payload.tts_first_audio_ms ?? null,
              endToEndMs: payload.end_to_end_ms ?? null,
            });
          }
        },
        onTtsAudioChunk: (payload, envelope) => {
          if (payload.soul_engine_degraded === true) {
            setSoulEngineDegradedReason(payload.soul_engine_degraded_reason ?? 'missing_model');
          } else if (payload.soul_engine_degraded === false) {
            setSoulEngineDegradedReason(null);
          }
          if (payload.audio_id) {
            const turnId = payload.turn_id || envelope.turn_id || 'default-turn';
            if (
              pendingMusicRef.current?.turn_id &&
              pendingMusicRef.current.turn_id !== turnId
            ) {
              pendingMusicRef.current = null;
            }
            ttsActiveTurnsRef.current.add(turnId);
            const chunkIndex = payload.chunk_index ?? 0;
            enqueueEphemeralAudioChunk(
              turnId,
              chunkIndex,
              payload.audio_id,
              payload.is_final,
              payload.pause_after_ms,
            );
          }
        },
        onMusicPlay: (payload) => {
          if (!enableAudioPlaybackRef.current || isMutedRef.current) {
            return;
          }
          const turnId = payload.turn_id ?? null;
          const shouldWaitForIntroTts =
            isSpeakingAudioRef.current ||
            (turnId !== null && ttsActiveTurnsRef.current.has(turnId));
          if (shouldWaitForIntroTts) {
            pendingMusicRef.current = payload;
            return;
          }
          void startMusicPlayback({
            songId: payload.song_id,
            characterId: payload.character_id,
            title: payload.title,
            artist: payload.artist,
            mood: payload.mood,
            durationS: payload.duration_s,
            source: payload.source,
            trigger: payload.trigger,
            audioUrl: payload.audio_url,
            volume: payload.volume,
          });
        },
        onMusicStop: () => {
          stopMusic(260);
        },
        onAppAction: (payload) => {
          onAppActionRef.current?.(payload);
        },
        onMemoryUpdated: (payload) => {
          onMemoryUpdatedRef.current?.(payload);
        },
        onErrorEvent: (code, message, nonFatal) => {
          if (nonFatal || code === 'tts_unavailable') {
            notifyPlaceholder(`Giọng nói: ${message}`);
            return;
          }
          setIsThinking(false);
          setThinkingLane(null);
          activeTurnIdRef.current = null;
          if (
            code === 'missing_credential' ||
            code === 'provider_not_configured' ||
            code === 'invalid_api_key'
          ) {
            setMissingKeyError(message);
          } else {
            notifyPlaceholder(`Kết nối trực tiếp: ${message}`);
          }
        },
      });
      wsRef.current = wsClient;
      wsClient.connect();
    },
    [
      appendLiveHistoryEntry,
      enqueueEphemeralAudioChunk,
      notifyPlaceholder,
      refreshCharacters,
      startMuteTextLipSync,
      startMusicPlayback,
      stopMusic,
    ],
  );

  connectSessionWsRef.current = connectSessionWs;

  const hydrateFromConnection = useCallback(
    async (
      conn: SidecarConnectionInfo,
      targetConversationId: string,
      options?: { preserveConversation?: boolean },
    ) => {
      const api = new SidecarApiClient(conn);
      apiRef.current = api;

      const [healthRes, configRes, charactersRes, activeCharRes] = await Promise.all([
        api.getHealth(),
        api.getPublicConfig(),
        api.getCharacters(),
        api.getActiveCharacter().catch(() => null),
      ]);

      setHealth(healthRes);
      setConfig(configRes);
      charactersRef.current = charactersRes.characters;
      setCharacters(charactersRes.characters);

      const backendActiveId =
        activeCharRes &&
        typeof activeCharRes.character_id === 'string' &&
        activeCharRes.character_id.trim()
          ? activeCharRes.character_id.trim()
          : null;
      const primaryCharacter =
        (backendActiveId
          ? charactersRes.characters.find((c) => c.character_id === backendActiveId)
          : undefined) ??
        charactersRes.characters[0] ??
        null;
      const resolvedCharId = primaryCharacter?.character_id ?? 'miku_nakano';

      activeCharacterIdRef.current = resolvedCharId;
      setActiveCharacterId(resolvedCharId);
      characterRef.current = primaryCharacter;
      const charDisplayName = primaryCharacter?.display_name ?? 'Nakano Miku';
      setVnRigFailed(false);

      const songsPromise =
        api && typeof api.getCharacterSongs === 'function'
          ? api.getCharacterSongs(resolvedCharId).catch(() => null)
          : Promise.resolve(null);
      const vnRigPromise =
        api &&
        primaryCharacter?.render_mode === 'vn_layered' &&
        typeof api.getCharacterVnRig === 'function'
          ? api.getCharacterVnRig(resolvedCharId).catch(() => null)
          : Promise.resolve(null);

      const preserveConversation = options?.preserveConversation ?? false;
      const startFreshSession = enableAudioPlaybackRef.current && !preserveConversation;
      const effectiveConversationId = startFreshSession
        ? crypto.randomUUID()
        : targetConversationId;

      conversationIdRef.current = effectiveConversationId;
      setConversationId(effectiveConversationId);
      void cleanupAndRefreshConversations(
        resolvedCharId,
        startFreshSession ? undefined : effectiveConversationId,
      );

      if (startFreshSession) {
        const dyn = getDynamicGreetingRef.current?.(resolvedCharId);
        const startEmotion = dyn ? dyn.emotion : 'neutral';
        const startJa = dyn ? dyn.ja : MOOD_PRESETS.neutral.dialogueJa;
        const startVi = dyn ? dyn.vi : MOOD_PRESETS.neutral.dialogueVi;
        const preferredAssetId = resolvePreferredAssetId(
          primaryCharacter,
          startEmotion,
          primaryCharacter?.default_asset_id ?? null,
        );
        setHistory([]);
        setActiveEmotion(startEmotion);
        activeEmotionRef.current = startEmotion;
        setActiveEffects([]);
        setActiveAssetId(preferredAssetId);
        setDialogueJa(startJa);
        setDialogueVi(startVi);
        setSubtitleRevision((r) => r + 1);

        const [journalRes, songRes, rig] = await Promise.all([
          typeof api.getCharacterJournal === 'function'
            ? api.getCharacterJournal(resolvedCharId, 300).catch(() => null)
            : Promise.resolve(null),
          songsPromise,
          vnRigPromise,
        ]);

        if (
          journalRes &&
          Array.isArray(journalRes.messages) &&
          activeCharacterIdRef.current === resolvedCharId
        ) {
          setJournalEntries(
            journalRes.messages
              .map((m) => mapStoredMessageToHistoryEntry(m, charDisplayName))
              .reverse(),
          );
        }

        if (songRes && isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
          const vol = songRes?.settings?.music_volume;
          if (typeof vol === 'number' && Number.isFinite(vol)) {
            const clamped = Math.max(0, Math.min(1, vol));
            musicVolumeRef.current = clamped;
            musicPlayerRef.current?.setVolume(clamped);
            setMusicPlaybackState((prev) =>
              Math.abs(prev.volume - clamped) < 1e-6 ? prev : { ...prev, volume: clamped },
            );
          }
        }

        if (
          primaryCharacter?.render_mode === 'vn_layered' &&
          typeof api.getCharacterVnRig === 'function'
        ) {
          if (rig && isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
            activeVnRigRef.current = rig;
            const initialVn = buildInitialVnStateFromRig(
              rig,
              activeEmotionRef.current,
              MOOD_PRESETS[activeEmotionRef.current].intensity,
              primaryCharacter.active_vn_outfit,
              primaryCharacter.vn_schedule_enabled,
            );
            if (initialVn) {
              setActiveVnState(initialVn);
              setVnRigFailed(false);
            } else {
              activeVnRigRef.current = null;
              setActiveVnState(null);
              setVnRigFailed(true);
            }
          } else if (isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
            activeVnRigRef.current = null;
            setActiveVnState(null);
            setVnRigFailed(true);
          }
        } else {
          activeVnRigRef.current = null;
          setActiveVnState(null);
          setVnRigFailed(false);
        }

        connectSessionWs(conn, effectiveConversationId, charDisplayName);
        void emitStageStateSync({
          conversationId: effectiveConversationId,
          characterId: resolvedCharId,
          emotion: startEmotion,
          assetId: preferredAssetId,
          dialogueVi: startVi,
          transitionMs: 250,
          subtitleRevision: 1,
          updatedAt: Date.now(),
        });
      } else {
        const [messagesRes, journalRes, songRes, rig] = await Promise.all([
          api.getConversationMessages(effectiveConversationId).catch(() => null),
          typeof api.getCharacterJournal === 'function'
            ? api.getCharacterJournal(resolvedCharId, 300).catch(() => null)
            : Promise.resolve(null),
          songsPromise,
          vnRigPromise,
        ]);

        if (
          journalRes &&
          Array.isArray(journalRes.messages) &&
          activeCharacterIdRef.current === resolvedCharId
        ) {
          setJournalEntries(
            journalRes.messages
              .map((m) => mapStoredMessageToHistoryEntry(m, charDisplayName))
              .reverse(),
          );
        }

        if (
          messagesRes &&
          Array.isArray(messagesRes.messages) &&
          messagesRes.messages.length > 0
        ) {
          const mapped = messagesRes.messages
            .map((m) => mapStoredMessageToHistoryEntry(m, charDisplayName))
            .reverse();
          setHistory(mapped);
          restoreVisualFromMessages(messagesRes.messages, primaryCharacter);
        } else if (resolvedCharId !== 'miku_nakano') {
          const dyn = getDynamicGreetingRef.current?.(resolvedCharId);
          const fallbackEmotion = dyn ? dyn.emotion : 'neutral';
          setActiveEmotion(fallbackEmotion);
          setActiveEffects([]);
          setActiveAssetId(
            resolvePreferredAssetId(
              primaryCharacter,
              fallbackEmotion,
              primaryCharacter?.default_asset_id ?? null,
            ),
          );
          setDialogueJa(dyn ? dyn.ja : MOOD_PRESETS.neutral.dialogueJa);
          setDialogueVi(dyn ? dyn.vi : MOOD_PRESETS.neutral.dialogueVi);
          setHistory([]);
        }

        if (songRes && isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
          const vol = songRes?.settings?.music_volume;
          if (typeof vol === 'number' && Number.isFinite(vol)) {
            const clamped = Math.max(0, Math.min(1, vol));
            musicVolumeRef.current = clamped;
            musicPlayerRef.current?.setVolume(clamped);
            setMusicPlaybackState((prev) =>
              Math.abs(prev.volume - clamped) < 1e-6 ? prev : { ...prev, volume: clamped },
            );
          }
        }

        if (
          primaryCharacter?.render_mode === 'vn_layered' &&
          typeof api.getCharacterVnRig === 'function'
        ) {
          if (rig && isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
            activeVnRigRef.current = rig;
            const initialVn = buildInitialVnStateFromRig(
              rig,
              activeEmotionRef.current,
              MOOD_PRESETS[activeEmotionRef.current].intensity,
              primaryCharacter.active_vn_outfit,
              primaryCharacter.vn_schedule_enabled,
            );
            if (initialVn) {
              setActiveVnState(initialVn);
              setVnRigFailed(false);
            } else {
              activeVnRigRef.current = null;
              setActiveVnState(null);
              setVnRigFailed(true);
            }
          } else if (isMountedRef.current && activeCharacterIdRef.current === resolvedCharId) {
            activeVnRigRef.current = null;
            setActiveVnState(null);
            setVnRigFailed(true);
          }
        } else {
          activeVnRigRef.current = null;
          setActiveVnState(null);
          setVnRigFailed(false);
        }

        connectSessionWs(conn, effectiveConversationId, charDisplayName);
      }
    },
    [cleanupAndRefreshConversations, connectSessionWs, restoreVisualFromMessages],
  );

  const initializeSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const status = await getSidecarStatus();
      setSidecarStatus(status);

      const conn = await getSidecarConnection();
      setConnection(conn);
      setSidecarStatus((prev) => ({
        ...prev,
        state: 'ready',
        host: conn.host,
        port: conn.port,
        version: conn.version,
        errorMessage: null,
      }));
      await hydrateFromConnection(conn, DEFAULT_CONVERSATION_ID, {
        preserveConversation: false,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể kết nối Python sidecar.';
      const latestStatus = await getSidecarStatus().catch(() => null);
      setSidecarStatus(
        latestStatus && latestStatus.errorMessage
          ? latestStatus
          : {
              state: 'crashed',
              host: null,
              port: null,
              version: null,
              errorMessage: msg,
              recentStderr: [],
            },
      );
    } finally {
      setIsLoading(false);
    }
  }, [hydrateFromConnection]);

  const retryConnect = useCallback(async () => {
    setIsLoading(true);
    try {
      const conn = await restartSidecar();
      setConnection(conn);
      setSidecarStatus({
        state: 'ready',
        host: conn.host,
        port: conn.port,
        version: conn.version,
        errorMessage: null,
        recentStderr: [],
      });
      await hydrateFromConnection(conn, conversationIdRef.current, {
        preserveConversation: true,
      });
      notifyPlaceholder('Đã khởi động lại kết nối ứng dụng.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể khởi động lại kết nối ứng dụng.';
      setSidecarStatus((prev) => ({
        ...prev,
        state: 'crashed',
        errorMessage: msg,
      }));
    } finally {
      setIsLoading(false);
    }
  }, [hydrateFromConnection, notifyPlaceholder]);

  useEffect(() => {
    const allocatedUrls = allocatedBlobUrlsRef.current;
    void initializeSession();
    return () => {
      wsRef.current?.disconnect();
      stopAudio();
      for (const blobUrl of allocatedUrls) {
        URL.revokeObjectURL(blobUrl);
      }
      allocatedUrls.clear();
      spriteUrlRef.current = null;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [initializeSession, stopAudio]);

  const releaseSpriteUrl = useCallback((url: string) => {
    if (!url || url === spriteUrlRef.current) {
      return;
    }
    if (allocatedBlobUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      allocatedBlobUrlsRef.current.delete(url);
    }
  }, []);

  // Fetch authenticated sprite image whenever active character, emotion, or asset_id changes.
  useEffect(() => {
    let cancelled = false;
    const api = apiRef.current;
    if (!api || !character) {
      return;
    }
    const exactById = activeAssetId
      ? character.assets.find((a) => a.asset_id === activeAssetId && a.status === 'ready')
      : null;
    const fallbackAsset = resolveCharacterAssetForEmotion(character, activeEmotion);
    const targetAssetId = exactById?.asset_id ?? activeAssetId ?? fallbackAsset?.asset_id;
    if (!targetAssetId) {
      return;
    }

    void api
      .fetchCharacterAssetBlob(character.character_id, targetAssetId)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        allocatedBlobUrlsRef.current.add(nextUrl);
        spriteUrlRef.current = nextUrl;
        setSpriteUrl(nextUrl);
      })
      .catch(() => {
        if (
          !cancelled &&
          fallbackAsset?.asset_id &&
          targetAssetId !== fallbackAsset.asset_id
        ) {
          void api
            .fetchCharacterAssetBlob(character.character_id, fallbackAsset.asset_id)
            .then((blob) => {
              if (cancelled) {
                return;
              }
              const nextUrl = URL.createObjectURL(blob);
              allocatedBlobUrlsRef.current.add(nextUrl);
              spriteUrlRef.current = nextUrl;
              setSpriteUrl(nextUrl);
            })
            .catch(() => {
              // Keep existing sprite or graceful fallback if asset fetch fails transiently
            });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [character, activeEmotion, activeAssetId, spriteRefreshNonce]);

  const switchCharacter = useCallback(
    async (characterId: string): Promise<void> => {
      if (!characterId || characterId === activeCharacterIdRef.current) {
        return;
      }
      const prevCharacterId = activeCharacterIdRef.current;
      const prevConversationId = conversationIdRef.current;
      stopAudio();
      stopMusic(260);
      activeTurnIdRef.current = null;
      setIsThinking(false);
      setThinkingLane(null);
      setMissingKeyError(null);
      setActiveProactiveNotice(null);
      setLastTurnLatency(null);

      const targetPack = charactersRef.current.find((item) => item.character_id === characterId);
      const charDisplayName = targetPack?.display_name ?? characterId;
      const nextConvId: string = crypto.randomUUID();

      activeCharacterIdRef.current = characterId;
      setActiveCharacterId(characterId);
      if (targetPack) {
        characterRef.current = targetPack;
      }
      conversationIdRef.current = nextConvId;
      setConversationId(nextConvId);
      const dyn = getDynamicGreetingRef.current?.(characterId);
      if (dyn) {
        setActiveEmotion(dyn.emotion);
        setActiveEffects([]);
        setActiveAssetId(
          resolvePreferredAssetId(
            targetPack ?? null,
            dyn.emotion,
            targetPack?.default_asset_id ?? null,
          ),
        );
        setDialogueJa(dyn.ja);
        setDialogueVi(dyn.vi);
      } else {
        setActiveEmotion('neutral');
        setActiveEffects([]);
        setActiveAssetId(
          resolvePreferredAssetId(
            targetPack ?? null,
            'neutral',
            targetPack?.default_asset_id ?? null,
          ),
        );
        setDialogueJa(MOOD_PRESETS.neutral.dialogueJa);
        setDialogueVi(MOOD_PRESETS.neutral.dialogueVi);
      }
      setSubtitleRevision((r) => r + 1);
      setHistory([]);
      setJournalEntries([]);
      setConversations([]);
      setSpriteRefreshNonce((n) => n + 1);

      const api = apiRef.current;
      let switchErrorMessage: string | null = null;

      if (api) {
        if (typeof api.cleanupEmptyConversations === 'function') {
          void api.cleanupEmptyConversations(prevCharacterId).catch(() => null);
        }
        void cleanupAndRefreshConversations(characterId);

        const journalRes =
          typeof api.getCharacterJournal === 'function'
            ? await api.getCharacterJournal(characterId, 300).catch(() => null)
            : null;
        if (activeCharacterIdRef.current !== characterId) {
          return;
        }
        if (journalRes && Array.isArray(journalRes.messages)) {
          setJournalEntries(
            journalRes.messages
              .map((m) => mapStoredMessageToHistoryEntry(m, charDisplayName))
              .reverse(),
          );
        }

        if (connectionRef.current) {
          connectSessionWs(connectionRef.current, nextConvId, charDisplayName);
        }

        pendingCharacterSwitchRef.current = characterId;
        try {
          await api.setActiveCharacter(characterId, prevConversationId);
        } catch (err) {
          if (err instanceof SidecarApiError && (err.errorCode || err.status >= 400)) {
            switchErrorMessage = err.message;
          } else if (err instanceof Error && !/json/i.test(err.message)) {
            switchErrorMessage = err.message;
          }
        }
        if (activeCharacterIdRef.current !== characterId) {
          return;
        }
      } else {
        if (connectionRef.current) {
          connectSessionWs(connectionRef.current, nextConvId, charDisplayName);
        }
      }

      if (switchErrorMessage) {
        pendingCharacterSwitchRef.current = null;
        notifyPlaceholder(`Không thể đồng bộ chuyển nhân vật: ${switchErrorMessage}`);
      } else {
        notifyPlaceholder(`Đã chuyển sang nhân vật ${charDisplayName}.`);
      }

      if (api && typeof api.getCharacterSongs === 'function') {
        void api
          .getCharacterSongs(characterId)
          .then((songRes) => {
            if (!isMountedRef.current || activeCharacterIdRef.current !== characterId) {
              return;
            }
            const vol = songRes?.settings?.music_volume;
            if (typeof vol === 'number' && Number.isFinite(vol)) {
              const clamped = Math.max(0, Math.min(1, vol));
              musicVolumeRef.current = clamped;
              musicPlayerRef.current?.setVolume(clamped);
              setMusicPlaybackState((prev) =>
                Math.abs(prev.volume - clamped) < 1e-6 ? prev : { ...prev, volume: clamped },
              );
            }
          })
          .catch(() => {});
      }

      if (
        api &&
        targetPack?.render_mode === 'vn_layered' &&
        typeof api.getCharacterVnRig === 'function'
      ) {
        setVnRigFailed(false);
        void api
          .getCharacterVnRig(characterId)
          .then((rig) => {
            if (!isMountedRef.current || activeCharacterIdRef.current !== characterId) {
              return;
            }
            activeVnRigRef.current = rig;
            const initialVn = buildInitialVnStateFromRig(
              rig,
              activeEmotionRef.current,
              MOOD_PRESETS[activeEmotionRef.current].intensity,
              targetPack.active_vn_outfit,
              targetPack.vn_schedule_enabled,
            );
            if (initialVn) {
              setActiveVnState(initialVn);
              setVnRigFailed(false);
            } else {
              activeVnRigRef.current = null;
              setActiveVnState(null);
              setVnRigFailed(true);
            }
          })
          .catch(() => {
            if (isMountedRef.current && activeCharacterIdRef.current === characterId) {
              activeVnRigRef.current = null;
              setActiveVnState(null);
              setVnRigFailed(true);
            }
          });
      } else {
        activeVnRigRef.current = null;
        setActiveVnState(null);
        setVnRigFailed(false);
      }
    },
    [cleanupAndRefreshConversations, connectSessionWs, notifyPlaceholder, stopAudio, stopMusic],
  );

  const loadAssetThumbnail = useCallback(
    async (characterId: string, assetId: string): Promise<string | null> => {
      const api = apiRef.current;
      if (!api) {
        return null;
      }
      try {
        const blob = await api.fetchCharacterAssetBlob(characterId, assetId);
        return URL.createObjectURL(blob);
      } catch {
        return null;
      }
    },
    [],
  );

  // Separate static avatar lifecycle: fetched only on Main Window, never changes on emotion updates
  useEffect(() => {
    const api = apiRef.current;
    if (!enableAudioPlayback || !api || characters.length === 0) {
      return;
    }
    let cancelled = false;
    const toFetch = characters.filter((pack) => {
      const version = avatarVersionByChar[pack.character_id] ?? 0;
      const sig = `${pack.character_id}:${version}`;
      return (
        loadedAvatarSigRef.current.get(pack.character_id) !== sig ||
        !avatarBlobUrlsRef.current.has(pack.character_id)
      );
    });
    if (toFetch.length === 0) {
      return;
    }

    for (const pack of toFetch) {
      const charId = pack.character_id;
      const version = avatarVersionByChar[charId] ?? 0;
      const sig = `${charId}:${version}`;
      if (typeof api.fetchCharacterAvatarBlob !== 'function') {
        continue;
      }
      void api
        .fetchCharacterAvatarBlob(charId)
        .then((blob) => {
          if (!blob) {
            return;
          }
          const nextUrl = URL.createObjectURL(blob);
          if (cancelled || !isMountedRef.current) {
            if (typeof URL.revokeObjectURL === 'function') {
              URL.revokeObjectURL(nextUrl);
            }
            return;
          }
          const prevUrl = avatarBlobUrlsRef.current.get(charId);
          avatarBlobUrlsRef.current.set(charId, nextUrl);
          loadedAvatarSigRef.current.set(charId, sig);
          if (prevUrl && prevUrl !== nextUrl && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(prevUrl);
          }
          setCharacterAvatarUrls((prev) =>
            prev[charId] === nextUrl ? prev : { ...prev, [charId]: nextUrl },
          );
        })
        .catch(() => {
          // Silent fallback so legacy tests without /avatar route and Overlay stay clean
        });
    }

    return () => {
      cancelled = true;
    };
  }, [enableAudioPlayback, characters, avatarVersionByChar]);

  useEffect(() => {
    const avatarMap = avatarBlobUrlsRef.current;
    const sigMap = loadedAvatarSigRef.current;
    return () => {
      if (typeof URL.revokeObjectURL === 'function') {
        for (const url of avatarMap.values()) {
          URL.revokeObjectURL(url);
        }
      }
      avatarMap.clear();
      sigMap.clear();
    };
  }, []);

  const uploadCharacterAvatar = useCallback(
    async (characterId: string, file: File): Promise<CharacterSummary> => {
      const api = apiRef.current;
      if (!api) {
        throw new Error('Sidecar chưa sẵn sàng.');
      }
      const updated = await api.uploadCharacterAvatar(characterId, file);
      const nextList = charactersRef.current.map((item) =>
        item.character_id === updated.character_id ? updated : item,
      );
      charactersRef.current = nextList;
      setCharacters(nextList);
      if (characterRef.current?.character_id === updated.character_id) {
        characterRef.current = updated;
      }
      setAvatarVersionByChar((prev) => ({
        ...prev,
        [characterId]: (prev[characterId] ?? 0) + 1,
      }));
      notifyPlaceholder({ title: 'Đã cập nhật ảnh đại diện.', variant: 'success' });
      return updated;
    },
    [notifyPlaceholder],
  );

  const resetCharacterAvatar = useCallback(
    async (characterId: string): Promise<CharacterSummary> => {
      const api = apiRef.current;
      if (!api) {
        throw new Error('Sidecar chưa sẵn sàng.');
      }
      const updated = await api.resetCharacterAvatar(characterId);
      const nextList = charactersRef.current.map((item) =>
        item.character_id === updated.character_id ? updated : item,
      );
      charactersRef.current = nextList;
      setCharacters(nextList);
      if (characterRef.current?.character_id === updated.character_id) {
        characterRef.current = updated;
      }
      setAvatarVersionByChar((prev) => ({
        ...prev,
        [characterId]: (prev[characterId] ?? 0) + 1,
      }));
      notifyPlaceholder({ title: 'Đã đặt lại ảnh mặc định.', variant: 'info' });
      return updated;
    },
    [notifyPlaceholder],
  );

  const avatarUrl = characterAvatarUrls[activeCharacterId] ?? null;

  const applyDynamicGreeting = useCallback(
    (greeting: DynamicGreetingPayload, opts?: { force?: boolean }) => {
      const shouldForce = Boolean(opts?.force);
      const currentHistory = historyRef.current;
      const onlyInit =
        currentHistory.length === 0 ||
        (currentHistory.length === 1 && currentHistory[0].id === 'init-1');
      if (!shouldForce && !onlyInit) {
        return;
      }
      setHistory((prev) => {
        if (prev.length === 1 && prev[0].id === 'init-1') {
          return [
            {
              ...prev[0],
              textJa: greeting.ja,
              textVi: greeting.vi,
              emotionLabel: MOOD_PRESETS[greeting.emotion].labelVi,
            },
          ];
        }
        return prev;
      });
      setActiveEmotion(greeting.emotion);
      setDialogueJa(greeting.ja);
      setDialogueVi(greeting.vi);
      setSubtitleRevision((r) => r + 1);
    },
    [],
  );

  const selectScene = useCallback(
    (scene: ScenePresetId) => {
      pendingCharacterSwitchRef.current = null;
      const preset = MOOD_PRESETS[activeEmotion];
      const targetCharacterId = character?.character_id ?? activeCharacterIdRef.current;
      const resolvedAsset =
        (activeAssetId
          ? character?.assets.find((a) => a.asset_id === activeAssetId && a.status === 'ready')
          : null) ?? resolveCharacterAssetForEmotion(character, activeEmotion);

      const payload: VisualStatePayload = {
        character_id: targetCharacterId,
        state: preset.state,
        emotion: activeEmotion,
        intensity: preset.intensity,
        scene,
        asset_id:
          resolvedAsset?.asset_id ?? character?.default_asset_id ?? 'miku_core_idle_neutral',
        effects: activeEffects,
        transition_ms: 280,
        ...(activeVnStateRef.current ? { vn_state: activeVnStateRef.current } : {}),
      };

      setActiveScene(scene);
      writeStoredScenePreset(scene);
      const sent = wsRef.current?.sendVisualState(payload) ?? false;
      if (!sent) {
        notifyPlaceholder('Đã đổi khung cảnh.');
      }
    },
    [activeAssetId, activeEffects, activeEmotion, character, notifyPlaceholder],
  );

  const hydrateActiveScene = useCallback((scene: ScenePresetId) => {
    setActiveScene(scene);
    writeStoredScenePreset(scene);
  }, []);

  const selectEmotion = useCallback(
    (emotion: EmotionKey) => {
      pendingCharacterSwitchRef.current = null;
      const preset = MOOD_PRESETS[emotion];
      const targetCharacterId = character?.character_id ?? activeCharacterIdRef.current;
      const resolvedAsset = resolveCharacterAssetForEmotion(character, emotion);
      const nextVnState = activeVnRigRef.current
        ? buildInitialVnStateFromRig(
            activeVnRigRef.current,
            emotion,
            preset.intensity,
            character?.active_vn_outfit ?? activeVnStateRef.current?.outfit_id,
            character?.vn_schedule_enabled,
          )
        : activeVnStateRef.current;
      const payload: VisualStatePayload = {
        character_id: targetCharacterId,
        state: preset.state,
        emotion: preset.emotion,
        intensity: preset.intensity,
        scene: activeScene,
        asset_id:
          resolvedAsset?.asset_id ?? character?.default_asset_id ?? 'miku_core_idle_neutral',
        effects: computePreviewEffectsForEmotion(emotion),
        transition_ms: 280,
        ...(nextVnState ? { vn_state: nextVnState } : {}),
      };

      const sent = wsRef.current?.sendVisualState(payload) ?? false;
      if (!sent) {
        setActiveEmotion(emotion);
        setActiveAssetId(payload.asset_id);
        if (nextVnState) {
          setActiveVnState(nextVnState);
        }
        setActiveEffects(payload.effects ?? []);
        setTransitionMs(payload.transition_ms ?? 280);
        setDialogueJa(preset.dialogueJa);
        setDialogueVi(preset.dialogueVi);
        setSubtitleRevision((r) => r + 1);
        notifyPlaceholder('Đang hiển thị xem trước cục bộ (chưa đồng bộ trực tiếp).');
      }
    },
    [activeScene, character, notifyPlaceholder],
  );

  const previewAsset = useCallback(
    (asset: CharacterAssetSummary) => {
      pendingCharacterSwitchRef.current = null;
      const emotionKey = normalizeEmotionKey(asset.emotion);
      const preset = MOOD_PRESETS[emotionKey];
      const targetCharacterId = character?.character_id ?? activeCharacterIdRef.current;
      const effects = computePreviewEffectsForEmotion(emotionKey);
      const payload: VisualStatePayload = {
        character_id: targetCharacterId,
        state: asset.state || preset.state,
        emotion: emotionKey,
        intensity: preset.intensity,
        scene: activeScene,
        asset_id: asset.asset_id,
        effects,
        transition_ms: 280,
      };

      const sent = wsRef.current?.sendVisualState(payload) ?? false;
      if (!sent) {
        setActiveEmotion(emotionKey);
        setActiveAssetId(asset.asset_id);
        setActiveEffects(effects);
        setTransitionMs(280);
        setDialogueJa(preset.dialogueJa);
        setDialogueVi(preset.dialogueVi);
        setSubtitleRevision((r) => r + 1);
        notifyPlaceholder('Đang hiển thị xem trước cục bộ (chưa đồng bộ trực tiếp).');
      }
    },
    [activeScene, character, notifyPlaceholder],
  );

  const sendMessage = useCallback(
    (text: string) => {
      const cleanText = text.trim();
      if (!cleanText) {
        return;
      }
      stopAudio();
      pendingCharacterSwitchRef.current = null;
      activeTurnIdRef.current = null;
      setMissingKeyError(null);
      const charId = character?.character_id ?? activeCharacterIdRef.current;

      appendLiveHistoryEntry({
        id: `user-${Date.now()}`,
        timestamp: new Date().toLocaleTimeString('vi-VN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
        createdAt: new Date().toISOString(),
        conversationId: conversationIdRef.current,
        role: 'user',
        speaker: 'Bạn',
        textJa: cleanText,
        textVi: cleanText,
        emotionLabel: 'Bạn',
      });

      const sent = wsRef.current?.sendUserTextSubmit(cleanText, charId) ?? false;
      if (!sent) {
        if (apiRef.current) {
          setIsThinking(true);
          const charDisplayName = character?.display_name ?? 'Nakano Miku';
          void apiRef.current
            .submitConversationTurn(conversationId, cleanText, charId)
            .then((res) => {
              const nextEmotion = normalizeEmotionKey(res.emotion);
              const subVi = res.subtitle_translations?.['vi-VN'] ?? res.text;
              setActiveEmotion(nextEmotion);
              setActiveAssetId(res.asset_id);
              setDialogueJa(res.text);
              setDialogueVi(subVi);
              appendLiveHistoryEntry({
                id: res.turn_id,
                timestamp: new Date().toLocaleTimeString('vi-VN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                }),
                createdAt: new Date().toISOString(),
                conversationId: conversationIdRef.current,
                role: 'assistant',
                speaker: charDisplayName,
                textJa: res.text,
                textVi: subVi,
                emotionLabel: MOOD_PRESETS[nextEmotion].labelVi,
              });
              setTurnCompletedCount((c) => c + 1);
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : 'Không thể gửi tin nhắn.';
              if (/api key|vault|chưa cấu hình/i.test(msg)) {
                setMissingKeyError(msg);
              } else {
                notifyPlaceholder(msg);
              }
            })
            .finally(() => {
              setIsThinking(false);
              setThinkingLane(null);
            });
        } else {
          notifyPlaceholder('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        }
      }
    },
    [appendLiveHistoryEntry, character, conversationId, notifyPlaceholder, stopAudio],
  );

  const cancelActiveTurn = useCallback(() => {
    const turnToCancel = activeTurnIdRef.current;
    stopMuteTextLipSync();
    clearProactiveAudioPlayback();
    audioQueueRef.current?.cancelTurn(turnToCancel);
    setIsSpeakingAudio(false);
    isThinkingRef.current = false;
    setIsThinking(false);
    setThinkingLane(null);
    wsRef.current?.sendUserTurnCancel(turnToCancel);
  }, [clearProactiveAudioPlayback, stopMuteTextLipSync]);

  const submitVoiceTurn = useCallback(
    async (
      audioBlob: Blob,
      durationMs: number,
      options?: { vadPreverified?: boolean },
    ) => {
      if (!apiRef.current) {
        notifyPlaceholder('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return;
      }
      clearProactiveAudioPlayback();
      setMissingKeyError(null);
      const charId = character?.character_id ?? activeCharacterIdRef.current;
      const charDisplayName = character?.display_name ?? 'Nakano Miku';
      try {
        const res = await apiRef.current.submitVoiceTurn(
          conversationId,
          audioBlob,
          charId,
          durationMs,
          Boolean(options?.vadPreverified),
        );
        if (res.ignored_empty || res.cancelled) {
          // Owner U2 decision: keep UI completely quiet on empty/filtered utterances.
          return;
        }
        if (!wsConnectedRef.current) {
          const nowIso = new Date().toISOString();
          const nowTime = new Date().toLocaleTimeString('vi-VN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
          const cleanTranscript = res.transcript_text?.trim();
          if (cleanTranscript) {
            appendLiveHistoryEntry({
              id: `voice-${res.turn_id}`,
              timestamp: nowTime,
              createdAt: nowIso,
              conversationId: res.conversation_id || conversationIdRef.current,
              role: 'user',
              speaker: 'Bạn',
              textJa: cleanTranscript,
              textVi: cleanTranscript,
              emotionLabel: 'Giọng nói',
            });
          }
          if (res.assistant_text) {
            const nextEmotion = normalizeEmotionKey(res.emotion);
            const subVi = res.subtitle_translations?.['vi-VN'] ?? res.assistant_text;
            setActiveEmotion(nextEmotion);
            if (res.asset_id) {
              setActiveAssetId(res.asset_id);
            }
            setDialogueJa(res.assistant_text);
            setDialogueVi(subVi);
            setSubtitleRevision((r) => r + 1);
            appendLiveHistoryEntry({
              id: res.turn_id,
              timestamp: nowTime,
              createdAt: nowIso,
              conversationId: res.conversation_id || conversationIdRef.current,
              role: 'assistant',
              speaker: charDisplayName,
              textJa: res.assistant_text,
              textVi: subVi,
              emotionLabel: MOOD_PRESETS[nextEmotion].labelVi,
            });
            if (res.audio_id) {
              enqueueEphemeralAudioChunk(res.turn_id, 0, res.audio_id, true);
            }
            setTurnCompletedCount((c) => c + 1);
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Không thể nhận diện giọng nói.';
        if (/api key|vault|chưa cấu hình/i.test(msg)) {
          setMissingKeyError(msg);
        } else {
          notifyPlaceholder(msg);
        }
      }
    },
    [
      appendLiveHistoryEntry,
      character,
      clearProactiveAudioPlayback,
      conversationId,
      enqueueEphemeralAudioChunk,
      notifyPlaceholder,
    ],
  );

  const startNewConversation = useCallback(async () => {
    stopAudio();
    pendingCharacterSwitchRef.current = null;
    activeTurnIdRef.current = null;
    setLastTurnLatency(null);
    const charName = character?.display_name ?? 'Nakano Miku';

    // Reuse current empty 0-message draft session instead of spawning extra IDs
    const reusingEmptySession = historyLengthRef.current === 0;
    const nextConvId: string = reusingEmptySession
      ? conversationIdRef.current
      : crypto.randomUUID();

    conversationIdRef.current = nextConvId;
    setConversationId(nextConvId);
    const dynamicGreeting = getDynamicGreetingRef.current?.(
      character?.character_id ?? activeCharacterIdRef.current,
    );
    if (dynamicGreeting) {
      setActiveEmotion(dynamicGreeting.emotion);
      setActiveAssetId(null);
      setDialogueJa(dynamicGreeting.ja);
      setDialogueVi(dynamicGreeting.vi);
      setSubtitleRevision((r) => r + 1);
    } else {
      setActiveEmotion('shy');
      setActiveAssetId(null);
      setDialogueJa(MOOD_PRESETS.shy.dialogueJa);
      setDialogueVi(MOOD_PRESETS.shy.dialogueVi);
    }
    setIsThinking(false);
    setThinkingLane(null);
    setMissingKeyError(null);
    setActiveProactiveNotice(null);
    setHistory([]);
    if (!reusingEmptySession && connection) {
      connectSessionWs(connection, nextConvId, charName);
    }
    notifyPlaceholder(
      reusingEmptySession
        ? 'Đang ở sẵn một cuộc trò chuyện mới.'
        : 'Đã bắt đầu cuộc hội thoại mới.',
    );
  }, [character, connectSessionWs, connection, notifyPlaceholder, stopAudio]);

  const switchConversation = useCallback(
    async (targetConversationId: string): Promise<void> => {
      const trimmedId = targetConversationId.trim();
      if (!trimmedId) {
        return;
      }
      const charId = character?.character_id ?? activeCharacterIdRef.current;
      const charName = character?.display_name ?? 'Nakano Miku';

      if (trimmedId === conversationIdRef.current) {
        if (connection && !wsConnected) {
          connectSessionWs(connection, trimmedId, charName);
        }
        return;
      }

      stopAudio();
      pendingCharacterSwitchRef.current = null;
      activeTurnIdRef.current = null;
      setLastTurnLatency(null);
      setIsThinking(false);
      setThinkingLane(null);
      setMissingKeyError(null);
      setActiveProactiveNotice(null);

      conversationIdRef.current = trimmedId;
      setConversationId(trimmedId);

      const api = apiRef.current;
      if (api) {
        const messagesRes = await api.getConversationMessages(trimmedId).catch(() => null);
        if (
          !isMountedRef.current ||
          conversationIdRef.current !== trimmedId ||
          activeCharacterIdRef.current !== charId
        ) {
          return;
        }
        const fallbackEmotion: EmotionKey = charId === 'miku_nakano' ? 'shy' : 'neutral';
        if (messagesRes && Array.isArray(messagesRes.messages) && messagesRes.messages.length > 0) {
          const mapped = messagesRes.messages
            .map((m) => mapStoredMessageToHistoryEntry(m, charName))
            .reverse();
          setHistory(mapped);
          restoreVisualFromMessages(messagesRes.messages, characterRef.current, fallbackEmotion);
        } else {
          setHistory([]);
          restoreVisualFromMessages([], characterRef.current, fallbackEmotion);
        }
        setSubtitleRevision((r) => r + 1);
        void cleanupAndRefreshConversations(charId, trimmedId);
      }

      if (connection) {
        connectSessionWs(connection, trimmedId, charName);
      }
    },
    [
      character,
      cleanupAndRefreshConversations,
      connectSessionWs,
      connection,
      restoreVisualFromMessages,
      stopAudio,
      wsConnected,
    ],
  );

  const deleteConversation = useCallback(
    async (targetConversationId: string): Promise<boolean> => {
      const trimmedId = targetConversationId.trim();
      const api = apiRef.current;
      if (!trimmedId || !api) {
        return false;
      }
      const activeCharId = character?.character_id ?? activeCharacterIdRef.current;
      const charDisplayName = character?.display_name ?? 'Nakano Miku';

      try {
        await api.deleteConversation(trimmedId, activeCharId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Không thể xóa phiên trò chuyện.';
        notifyPlaceholder(msg);
        return false;
      }

      setConversations((prev) => prev.filter((item) => item.id !== trimmedId));
      setJournalEntries((prev) => prev.filter((entry) => entry.conversationId !== trimmedId));

      if (trimmedId === conversationIdRef.current) {
        stopAudio();
        activeTurnIdRef.current = null;
        setIsThinking(false);
        setThinkingLane(null);
        setMissingKeyError(null);
        setActiveProactiveNotice(null);
        setLastTurnLatency(null);

        const nextConvId = crypto.randomUUID();
        const dyn = getDynamicGreetingRef.current?.(activeCharId);
        const nextEmotion = dyn ? dyn.emotion : 'neutral';
        const nextJa = dyn ? dyn.ja : MOOD_PRESETS.neutral.dialogueJa;
        const nextVi = dyn ? dyn.vi : MOOD_PRESETS.neutral.dialogueVi;
        const nextAssetId = resolvePreferredAssetId(
          characterRef.current,
          nextEmotion,
          characterRef.current?.default_asset_id ?? null,
        );
        const nextRevision = subtitleRevision + 1;

        conversationIdRef.current = nextConvId;
        setConversationId(nextConvId);
        setHistory([]);
        activeEmotionRef.current = nextEmotion;
        setActiveEmotion(nextEmotion);
        setActiveEffects([]);
        setActiveAssetId(nextAssetId);
        setDialogueJa(nextJa);
        setDialogueVi(nextVi);
        setSubtitleRevision(nextRevision);

        if (connectionRef.current) {
          connectSessionWs(connectionRef.current, nextConvId, charDisplayName);
        }
        void emitStageStateSync({
          characterId: activeCharId,
          conversationId: nextConvId,
          emotion: nextEmotion,
          assetId: nextAssetId,
          dialogueVi: nextVi,
          subtitleRevision: nextRevision,
          transitionMs,
          updatedAt: Date.now(),
        });
      }

      notifyPlaceholder('Đã xóa phiên trò chuyện.');
      return true;
    },
    [
      character,
      connectSessionWs,
      notifyPlaceholder,
      stopAudio,
      subtitleRevision,
      transitionMs,
    ],
  );

  useEffect(() => {
    if (turnCompletedCount > 0) {
      void refreshConversations();
    }
  }, [turnCompletedCount, refreshConversations]);

  const clearMissingKeyError = useCallback(() => {
    setMissingKeyError(null);
  }, []);

  const activePreset = useMemo(() => MOOD_PRESETS[activeEmotion], [activeEmotion]);

  const loadVnAssetBlob = useCallback(async (charId: string, relPath: string): Promise<Blob> => {
    const api = apiRef.current;
    if (!api || typeof api.fetchCharacterVnAssetBlob !== 'function') {
      throw new Error('VN asset loader unavailable');
    }
    return api.fetchCharacterVnAssetBlob(charId, relPath);
  }, []);

  const applyUpdatedCharacterSummary = useCallback((updated: CharacterSummary) => {
    const nextList = charactersRef.current.map((item) =>
      item.character_id === updated.character_id ? updated : item,
    );
    charactersRef.current = nextList;
    setCharacters(nextList);
    if (characterRef.current?.character_id === updated.character_id) {
      characterRef.current = updated;
    }
  }, []);

  const configureVnPackPath = useCallback(
    async (path: string | null): Promise<CharacterSummary> => {
      const api = apiRef.current;
      if (!api || typeof api.setCharacterVnPackPath !== 'function') {
        throw new Error('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
      }
      const targetCharId = characterRef.current?.character_id ?? activeCharacterIdRef.current;
      const updated = await api.setCharacterVnPackPath(targetCharId, path);
      applyUpdatedCharacterSummary(updated);

      setVnRigFailed(false);
      if (updated.render_mode === 'vn_layered' && typeof api.getCharacterVnRig === 'function') {
        const rig = await api.getCharacterVnRig(targetCharId);
        activeVnRigRef.current = rig;
        const emotionKey = activeEmotionRef.current;
        const preset = MOOD_PRESETS[emotionKey];
        const nextVn = buildInitialVnStateFromRig(
          rig,
          emotionKey,
          preset.intensity,
          updated.active_vn_outfit,
          updated.vn_schedule_enabled,
        );
        setActiveVnState(nextVn);
        setVnRigFailed(!nextVn);
        if (nextVn) {
          wsRef.current?.sendVisualState({
            character_id: targetCharId,
            state: preset.state,
            emotion: emotionKey,
            intensity: preset.intensity,
            scene: activeScene,
            asset_id: updated.default_asset_id,
            effects: activeEffects,
            transition_ms: 280,
            vn_state: nextVn,
          });
        }
      } else {
        activeVnRigRef.current = null;
        setActiveVnState(null);
      }

      return updated;
    },
    [activeEffects, activeScene, applyUpdatedCharacterSummary],
  );

  const importVnPackArchive = useCallback(
    async (file: File): Promise<CharacterSummary> => {
      const api = apiRef.current;
      if (!api || typeof api.importCharacterVnPackArchive !== 'function') {
        throw new Error('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
      }
      const targetCharId = characterRef.current?.character_id ?? activeCharacterIdRef.current;
      const updated = await api.importCharacterVnPackArchive(targetCharId, file);
      applyUpdatedCharacterSummary(updated);

      setVnRigFailed(false);
      if (updated.render_mode === 'vn_layered' && typeof api.getCharacterVnRig === 'function') {
        const rig = await api.getCharacterVnRig(targetCharId);
        activeVnRigRef.current = rig;
        const emotionKey = activeEmotionRef.current;
        const preset = MOOD_PRESETS[emotionKey];
        const nextVn = buildInitialVnStateFromRig(
          rig,
          emotionKey,
          preset.intensity,
          updated.active_vn_outfit,
          updated.vn_schedule_enabled,
        );
        setActiveVnState(nextVn);
        setVnRigFailed(!nextVn);
        if (nextVn) {
          wsRef.current?.sendVisualState({
            character_id: targetCharId,
            state: preset.state,
            emotion: emotionKey,
            intensity: preset.intensity,
            scene: activeScene,
            asset_id: updated.default_asset_id,
            effects: activeEffects,
            transition_ms: 280,
            vn_state: nextVn,
          });
        }
      }
      return updated;
    },
    [activeEffects, activeScene, applyUpdatedCharacterSummary],
  );

  const selectVnOutfit = useCallback(
    async (outfitId: string | null, scheduleEnabled?: boolean): Promise<CharacterSummary> => {
      const api = apiRef.current;
      if (!api || typeof api.setCharacterVnOutfit !== 'function') {
        throw new Error('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
      }
      const targetCharId = characterRef.current?.character_id ?? activeCharacterIdRef.current;
      const updated = await api.setCharacterVnOutfit(targetCharId, {
        outfit_id: outfitId,
        schedule_enabled: scheduleEnabled ?? null,
      });
      applyUpdatedCharacterSummary(updated);

      if (activeVnRigRef.current) {
        const emotionKey = activeEmotionRef.current;
        const preset = MOOD_PRESETS[emotionKey];
        const nextVn = buildInitialVnStateFromRig(
          activeVnRigRef.current,
          emotionKey,
          preset.intensity,
          updated.active_vn_outfit,
          updated.vn_schedule_enabled,
        );
        setActiveVnState(nextVn);
        if (nextVn) {
          wsRef.current?.sendVisualState({
            character_id: targetCharId,
            state: preset.state,
            emotion: emotionKey,
            intensity: preset.intensity,
            scene: activeScene,
            asset_id: updated.default_asset_id,
            effects: activeEffects,
            transition_ms: 280,
            vn_state: nextVn,
          });
        }
      }
      return updated;
    },
    [activeEffects, activeScene, applyUpdatedCharacterSummary],
  );

  const cycleVnVariant = useCallback(() => {
    const rig = activeVnRigRef.current;
    if (!rig) {
      return;
    }
    const currentVn = activeVnStateRef.current;
    const activeChar = characterRef.current;
    const outfitId =
      currentVn?.outfit_id && rig.outfits[currentVn.outfit_id]
        ? currentVn.outfit_id
        : resolveVnOutfitId(rig, activeChar?.active_vn_outfit, activeChar?.vn_schedule_enabled);
    const outfitCfg = rig.outfits[outfitId];
    if (!outfitCfg) {
      return;
    }

    const emotion = currentVn?.emotion ?? activeEmotionRef.current;
    const preset = MOOD_PRESETS[emotion];
    const intensity = currentVn?.intensity ?? preset.intensity;
    const candidates = collectVnCandidatesForEmotion(outfitCfg, emotion);
    if (candidates.length === 0) {
      return;
    }

    const currentIdx = currentVn
      ? candidates.findIndex(
          (item) => item.poseId === currentVn.pose_id && item.variant.id === currentVn.variant_id,
        )
      : -1;
    const nextCandidate = candidates[(currentIdx + 1) % candidates.length];
    const nextVn = buildVnRenderStateFromCandidate(rig, outfitId, nextCandidate, emotion, intensity);

    activeVnStateRef.current = nextVn;
    setActiveVnState(nextVn);

    const targetCharId = activeChar?.character_id ?? activeCharacterIdRef.current;
    const resolvedAsset = resolveCharacterAssetForEmotion(activeChar, emotion);
    wsRef.current?.sendVisualState({
      character_id: targetCharId,
      state: preset.state,
      emotion,
      intensity,
      scene: activeScene,
      asset_id: resolvedAsset?.asset_id ?? activeChar?.default_asset_id ?? 'miku_core_idle_neutral',
      effects: activeEffects,
      transition_ms: 220,
      vn_state: nextVn,
    });
  }, [activeEffects, activeScene]);

  const broadcastStageSync = useCallback(() => {
    if (!enableAudioPlaybackRef.current) {
      return;
    }
    const snapshot: StageSyncSnapshot = {
      conversationId: conversationIdRef.current,
      characterId: activeCharacterIdRef.current,
      emotion: activeEmotionRef.current,
      assetId: activeAssetId,
      dialogueVi,
      subtitleRevision,
      transitionMs,
      updatedAt: Date.now(),
      vnState: activeVnState,
      isSpeaking: isSpeakingAudio,
      mouthLevel,
    };
    void emitStageStateSync(snapshot);
  }, [
    activeAssetId,
    activeVnState,
    dialogueVi,
    isSpeakingAudio,
    mouthLevel,
    subtitleRevision,
    transitionMs,
  ]);

  const requestStageSync = useCallback(() => {
    if (enableAudioPlaybackRef.current) {
      return;
    }
    void emitStageSyncRequest();
  }, []);

  useEffect(() => {
    refreshCharactersRef.current = refreshCharacters;
  }, [refreshCharacters]);

  useEffect(() => {
    connectSessionWsRef.current = connectSessionWs;
  }, [connectSessionWs]);

  // Main Window: emit stage sync whenever state changes & respond to Overlay sync requests
  useEffect(() => {
    if (!enableAudioPlayback || isLoading) {
      return;
    }
    broadcastStageSync();
  }, [
    enableAudioPlayback,
    isLoading,
    conversationId,
    activeCharacterId,
    activeEmotion,
    activeAssetId,
    activeVnState,
    isSpeakingAudio,
    mouthLevel,
    dialogueVi,
    subtitleRevision,
    broadcastStageSync,
  ]);

  useEffect(() => {
    if (!enableAudioPlayback) {
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listenStageSyncRequest(() => {
      broadcastStageSync();
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [enableAudioPlayback, broadcastStageSync]);

  // Overlay Window: request sync after hydration & apply snapshots from Main Window
  useEffect(() => {
    if (enableAudioPlayback || isLoading) {
      return;
    }
    requestStageSync();
  }, [enableAudioPlayback, isLoading, requestStageSync]);

  useEffect(() => {
    if (enableAudioPlayback) {
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listenStageStateSync((snapshot) => {
      if (snapshot.conversationId && snapshot.conversationId !== conversationIdRef.current) {
        conversationIdRef.current = snapshot.conversationId;
        setConversationId(snapshot.conversationId);
        if (connectionRef.current) {
          connectSessionWsRef.current?.(
            connectionRef.current,
            snapshot.conversationId,
            characterRef.current?.display_name ?? 'Nakano Miku',
          );
        }
      }

      if (snapshot.characterId && snapshot.characterId !== activeCharacterIdRef.current) {
        activeCharacterIdRef.current = snapshot.characterId;
        setActiveCharacterId(snapshot.characterId);
        const matched = charactersRef.current.find(
          (item) => item.character_id === snapshot.characterId,
        );
        if (matched) {
          characterRef.current = matched;
        } else {
          void refreshCharactersRef.current?.();
        }
      }

      const nextEmotion = normalizeEmotionKey(snapshot.emotion);
      activeEmotionRef.current = nextEmotion;
      setActiveEmotion(nextEmotion);
      if (snapshot.transitionMs > 0) {
        setTransitionMs(snapshot.transitionMs);
      }
      if (snapshot.assetId) {
        setActiveAssetId(snapshot.assetId);
        setSpriteRefreshNonce((n) => n + 1);
      }
      if (
        snapshot.vnState !== undefined &&
        getVnStateIdentityKey(snapshot.vnState) !== getVnStateIdentityKey(activeVnStateRef.current)
      ) {
        setActiveVnState(snapshot.vnState ?? null);
      }
      if (typeof snapshot.isSpeaking === 'boolean') {
        setIsSpeakingAudio(snapshot.isSpeaking);
      }
      if (snapshot.mouthLevel === 0 || snapshot.mouthLevel === 1 || snapshot.mouthLevel === 2) {
        setMouthLevel(snapshot.mouthLevel);
      }
      if (typeof snapshot.dialogueVi === 'string') {
        setDialogueVi(snapshot.dialogueVi);
      }
      setSubtitleRevision((r) => Math.max(r + 1, snapshot.subtitleRevision));
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [enableAudioPlayback]);

  return {
    connection,
    conversationId,
    sidecarStatus,
    health,
    config,
    characters,
    activeCharacterId,
    character,
    wsConnected,
    activeEmotion,
    activeScene,
    activeEffects,
    transitionMs,
    activeAssetId,
    activePreset,
    dialogueJa,
    dialogueVi,
    subtitleRevision,
    isThinking,
    thinkingLane,
    isSpeakingAudio,
    isMuted,
    lastTurnLatency,
    turnCompletedCount,
    missingKeyError,
    spriteUrl,
    avatarUrl,
    characterAvatarUrls,
    history,
    journalEntries,
    conversations,
    activeProactiveNotice,
    activeMusic,
    musicPlaybackState,
    toastMessage,
    toastNotice,
    soulEngineDegradedReason,
    isLoading,
    dismissProactiveNotice,
    selectEmotion,
    selectScene,
    hydrateActiveScene,
    applyDynamicGreeting,
    previewAsset,
    refreshCharacters,
    switchCharacter,
    loadAssetThumbnail,
    uploadCharacterAvatar,
    resetCharacterAvatar,
    loadVnAssetBlob,
    configureVnPackPath,
    importVnPackArchive,
    selectVnOutfit,
    cycleVnVariant,
    activeVnState,
    vnRigFailed,
    mouthLevel,
    releaseSpriteUrl,
    sendMessage,
    submitVoiceTurn,
    cancelActiveTurn,
    startNewConversation,
    switchConversation,
    deleteConversation,
    toggleMute,
    stopAudio,
    setTtsSoftDucked,
    playMusicEntry,
    toggleMusicPause,
    stopMusic,
    setMusicVolume,
    setMusicMicDucked,
    seekMusic,
    playNextMusic,
    playPrevMusic,
    clearMissingKeyError,
    notifyPlaceholder,
    clearToastMessage,
    clearSoulEngineDegraded,
    retryConnect,
    broadcastStageSync,
    requestStageSync,
  };
}
