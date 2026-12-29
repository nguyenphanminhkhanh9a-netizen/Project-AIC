export type SidecarLifecycleState = 'starting' | 'ready' | 'crashed' | 'stopped';

export interface SidecarConnectionInfo {
  host: string;
  port: number;
  sessionToken: string;
  version: string;
}

export interface SidecarStatus {
  state: SidecarLifecycleState;
  host: string | null;
  port: number | null;
  version: string | null;
  errorMessage: string | null;
  recentStderr: string[];
}

export interface HealthResponse {
  status: 'healthy' | 'degraded' | 'unhealthy';
  version: string;
  environment: string;
  uptime_seconds: number;
  active_sessions: number;
}

export interface PublicConfigResponse {
  version: string;
  environment: string;
  default_output_language: string;
  default_subtitle_languages: string[];
  ai_access_mode: string;
}

export interface CharacterAssetSummary {
  asset_id: string;
  path: string;
  format: string;
  state: string;
  emotion: string;
  intensity: number;
  outfit: string;
  pose: string;
  action: string;
  asset_type: string;
  is_core: boolean;
  status: 'ready' | 'missing' | 'pending' | 'invalid';
  tags: string[];
  priority: number;
}

export interface FallbackConfig {
  default_asset_id: string;
  emotion_fallbacks: Record<string, string>;
  state_fallbacks: Record<string, string>;
}

export interface VnOutfitOption {
  outfit_id: string;
  label: string;
}

export interface VnCanvasSize {
  width: number;
  height: number;
}

export interface VnLayerRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type VnMotion =
  | 'none'
  | 'hop_soft'
  | 'hop_double'
  | 'sway'
  | 'pout_shake'
  | 'sad_drop'
  | 'surprised_jump';

export type MouthLevel = 0 | 1 | 2;

export interface VnRenderState {
  render_mode: 'vn_layered';
  outfit_id: string;
  pose_id: string;
  variant_id: string;
  emotion: EmotionKey | string;
  intensity: number;
  motion: VnMotion;
  blink: boolean;
  idle_decay_seconds: number;
  canvas: VnCanvasSize;
  eye_rect: VnLayerRect;
  mouth_rect: VnLayerRect;
  body_path: string;
  eye_paths: string[];
  mouth_paths: string[];
  neutral_eye_paths?: string[];
  neutral_mouth_paths?: string[];
  neutral_blink?: boolean;
  pose_preload_paths: string[];
}

export interface VnExpressionVariantPublic {
  id: string;
  min_intensity: number;
  max_intensity: number;
  blink: boolean;
  eyes: string[];
  mouth: string[];
  motion: VnMotion;
}

export interface VnPoseConfigPublic {
  canvas: VnCanvasSize;
  body: string;
  layers: {
    eye_rect: VnLayerRect;
    mouth_rect: VnLayerRect;
  };
  expressions: Record<string, VnExpressionVariantPublic[]>;
}

export interface VnOutfitConfigPublic {
  label: string;
  default_pose: string;
  emotion_to_poses: Record<string, string[]>;
  poses: Record<string, VnPoseConfigPublic>;
}

export interface VnRigManifestPublic {
  schema_version: '1.0';
  character_id: string;
  render_mode: 'vn_layered';
  default_outfit: string;
  idle_decay_seconds: number;
  outfit_schedule?: {
    enabled: boolean;
    slots: Array<{ start_hour: number; end_hour: number; outfit_id: string }>;
  };
  outfits: Record<string, VnOutfitConfigPublic>;
}

export interface CharacterSummary {
  character_id: string;
  display_name: string;
  schema_version: string;
  default_locale: string;
  default_outfit: string;
  description: string;
  default_asset_id: string;
  asset_count: number;
  outfits: string[];
  assets: CharacterAssetSummary[];
  fallbacks: FallbackConfig;
  undo_count?: number;
  auto_rotate_all?: boolean;
  paused_rotation_emotions?: string[];
  render_mode?: 'static' | 'vn_layered';
  vn_pack_configured?: boolean;
  vn_outfits?: VnOutfitOption[];
  vn_rig_summary?: Record<string, unknown> | null;
  active_vn_outfit?: string | null;
  vn_schedule_enabled?: boolean;
  vn_pack_folder_name?: string | null;
  has_custom_avatar?: boolean;
}

export interface SetVnOutfitRequest {
  outfit_id?: string | null;
  schedule_enabled?: boolean | null;
}

export interface CharactersListResponse {
  characters: CharacterSummary[];
  total: number;
}

export interface ActiveCharacterResponse {
  character_id: string;
  display_name: string;
  default_asset_id: string;
}

export interface VisualStatePayload {
  character_id: string;
  state: string;
  emotion: string;
  intensity: number;
  scene: string;
  asset_id: string;
  effects: string[];
  transition_ms: number;
  vn_state?: VnRenderState | null;
}

export interface EventEnvelope<TPayload = Record<string, unknown>> {
  schema_version: string;
  event_id: string;
  timestamp: string;
  conversation_id: string;
  turn_id: string | null;
  type: string;
  payload: TPayload;
}

export type DockTabId = 'stage' | 'memory' | 'character' | 'scenes' | 'music' | 'settings';

export type EmotionKey =
  | 'neutral'
  | 'shy'
  | 'happy'
  | 'pout'
  | 'comforting'
  | 'sad'
  | 'surprised'
  | 'thinking'
  | 'angry';

export interface MoodPreset {
  emotion: EmotionKey;
  labelVi: string;
  badgeText: string;
  state: string;
  intensity: number;
  dialogueJa: string;
  dialogueVi: string;
}

export interface DialogueHistoryEntry {
  id: string;
  timestamp: string;
  createdAt?: string;
  conversationId?: string;
  role?: 'user' | 'assistant';
  speaker: string;
  textJa: string;
  textVi: string;
  emotionLabel: string;
}

export interface OverlayState {
  visible: boolean;
  alwaysOnTop: boolean;
  clickThrough: boolean;
  autoShowOnMinimize?: boolean;
  width?: number;
  height?: number;
}

export interface OverlayGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AIAccessMode = 'byok_direct' | 'local' | 'managed_gateway';

export type AICapability = 'llm' | 'stt' | 'tts' | 'embedding';

export type ProviderProfileStatus =
  | 'missing'
  | 'configured'
  | 'connection_failed'
  | 'needs_reauth';

export interface AccessModeDescriptor {
  mode: AIAccessMode;
  label: string;
  status: 'available' | 'opt_in_planned' | 'disabled';
  description: string;
}

export interface ProviderProfilePublic {
  profile_id: string;
  capability: AICapability;
  provider: string;
  model_id: string;
  access_mode: AIAccessMode;
  credential_ref: string;
  base_url: string;
  status: ProviderProfileStatus;
  has_credential: boolean;
  disclosure_accepted: boolean;
  extra_config?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ProviderProfilesResponse {
  profiles: ProviderProfilePublic[];
  access_modes: AccessModeDescriptor[];
  capability_access_modes?: Record<string, AccessModeDescriptor[]>;
  supported_models: Record<string, string[]>;
  vault_available: boolean;
  vault_error: string | null;
}

export interface UpsertProviderProfileRequest {
  profile_id: string;
  capability: AICapability;
  provider: string;
  model_id: string;
  access_mode: AIAccessMode;
  base_url?: string;
  disclosure_accepted: boolean;
  extra_config?: Record<string, unknown>;
  api_key?: string;
}

export interface ProviderProbeResult {
  ok: boolean;
  status: Exclude<ProviderProfileStatus, 'missing'>;
  error_code: 'invalid_api_key' | 'quota_exceeded' | 'network_error' | null;
  message: string;
  checked_at: string;
  available_models: string[];
  latency_ms?: number | null;
}

export interface ProviderTestResponse {
  profile: ProviderProfilePublic;
  probe: ProviderProbeResult;
}

export interface ConversationSummary {
  id: string;
  character_id: string;
  title: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ConversationsListResponse {
  conversations: ConversationSummary[];
  total: number;
}

export interface StoredMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | string;
  text: string;
  locale: string;
  metadata_json: Record<string, unknown>;
  created_at: string;
}

export interface ConversationMessagesResponse {
  conversation: ConversationSummary;
  messages: StoredMessage[];
  total: number;
}

export interface CharacterJournalResponse {
  character_id: string;
  messages: StoredMessage[];
  total: number;
  conversation_count: number;
}

export type LlmResponseMode = 'auto' | 'fast' | 'deep';
export type LlmLane = 'fast' | 'deep';

export interface AssistantThinkingPayload {
  character_id: string;
  status: string;
  lane?: LlmLane;
}

export interface AssistantResponsePayload {
  turn_id: string;
  character_id: string;
  text: string;
  output_language: string;
  subtitle_translations: Record<string, string>;
  emotion: {
    label: string;
    intensity: number;
  };
  asset_id: string;
}

export interface SubtitleSegmentPayload {
  turn_id: string;
  locale: string;
  text: string;
  is_final: boolean;
}

export interface TurnCompletedPayload {
  turn_id: string;
  character_id: string;
  status: string;
  stt_latency_ms?: number | null;
  llm_latency_ms?: number;
  tts_first_audio_ms?: number | null;
  tts_latency_ms?: number | null;
  end_to_end_ms?: number;
  audio_id?: string | null;
  llm_lane?: LlmLane;
  llm_model_id?: string;
}

export interface TurnLatencyMetrics {
  sttMs: number | null;
  llmMs: number | null;
  ttsFirstAudioMs: number | null;
  endToEndMs: number | null;
}

export interface TtsAudioChunkPayload {
  turn_id: string;
  audio_id: string;
  mime_type: string;
  tts_latency_ms?: number;
  tts_first_audio_ms?: number;
  chunk_index?: number;
  total_chunks?: number;
  is_final?: boolean;
  pause_after_ms?: number;
  soul_engine_degraded?: boolean;
  soul_engine_degraded_reason?: string | null;
}

export interface TtsAudioCompletedPayload {
  turn_id: string;
  audio_id: string;
  total_chunks?: number;
  tts_first_audio_ms?: number;
  tts_total_ms?: number;
  tts_latency_ms?: number;
}

export interface SttFinalPayload {
  turn_id: string;
  text: string;
  detected_language: string;
  confidence?: number | null;
  provider: string;
  stt_latency_ms?: number;
}

export interface VoiceTurnResponse {
  conversation_id: string;
  turn_id: string;
  character_id: string;
  ignored_empty: boolean;
  cancelled?: boolean;
  transcript_text: string;
  detected_language: string;
  confidence?: number | null;
  stt_latency_ms?: number;
  assistant_text?: string | null;
  subtitle_translations?: Record<string, string>;
  emotion?: string | null;
  asset_id?: string | null;
  audio_id?: string | null;
}

export type VoicePipelineState =
  | 'off'
  | 'listening'
  | 'hearing_speech'
  | 'transcribing'
  | 'error';

export type ScenePresetId = 'default' | 'cozy_study' | 'sunset_warm';

export type M4MemoryStatus =
  | 'active'
  | 'low_confidence'
  | 'conflict'
  | 'superseded'
  | 'deleted';

export type M4MemoryType =
  | 'preference'
  | 'fact'
  | 'goal'
  | 'routine'
  | 'relationship';

export interface MemoryPublic {
  id: string;
  character_id: string;
  memory_type: M4MemoryType;
  memory_key: string;
  content: string;
  source_message_ids: string[];
  confidence: number;
  importance: number;
  status: M4MemoryStatus;
  sensitivity: string;
  version: number;
  updated_by: string;
  change_reason: string;
  created_at: string;
  updated_at: string;
}

export interface RelationshipProfilePublic {
  character_id: string;
  bond_level: number;
  bond_xp: number;
  total_turns: number;
  companion_days?: number;
  preferred_topics: string[];
  memory_enabled: boolean;
  version: number;
  updated_at: string;
}

export interface MemoriesListResponse {
  memories: MemoryPublic[];
  relationship_profile: RelationshipProfilePublic;
  total: number;
}

export interface CreateMemoryRequest {
  character_id?: string;
  memory_type: M4MemoryType;
  memory_key?: string | null;
  content: string;
  importance?: number;
  reason?: string;
}

export interface UpdateMemoryRequest {
  content?: string | null;
  status?: M4MemoryStatus | null;
  importance?: number | null;
  reason?: string;
}

export interface DeleteMemoryResponse {
  deleted: boolean;
  memory: MemoryPublic;
}

export interface MemoryChangeLogPublic {
  log_id: string;
  memory_id: string;
  action: string;
  actor: string;
  version: number;
  reason: string;
  previous_snapshot_json?: Record<string, unknown> | null;
  new_snapshot_json?: Record<string, unknown> | null;
  created_at: string;
}

export interface MemoryChangelogResponse {
  character_id: string;
  entries: MemoryChangeLogPublic[];
  total: number;
}

export interface MemoryExportResponse {
  character_id: string;
  exported_at: string;
  relationship_profile: RelationshipProfilePublic;
  memories: Array<Record<string, unknown>>;
  change_log: Array<Record<string, unknown>>;
}

export type ReminderType = 'scheduled' | 'bedtime' | 'break' | 'custom';

export type RepeatRule = 'none' | 'daily';

export type ReminderStatus = 'pending' | 'snoozed' | 'completed' | 'dismissed';

export type ProactiveTriggerKind = 'inactivity' | 'reminder' | 'bedtime';

export type ProactiveDecisionKind = 'delivered' | 'deferred' | 'dropped';

export interface ProactiveSettingsPublic {
  character_id: string;
  enabled: boolean;
  timezone: string;
  quiet_hours_enabled?: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  max_messages_per_day: number;
  cooldown_minutes: number;
  inactivity_enabled: boolean;
  inactivity_minutes: number;
  reminders_enabled: boolean;
  bedtime_enabled: boolean;
  bedtime_time: string;
  updated_at: string;
}

export interface UpdateProactiveSettingsRequest {
  character_id?: string;
  enabled?: boolean;
  timezone?: string;
  quiet_hours_enabled?: boolean;
  quiet_hours_start?: string;
  quiet_hours_end?: string;
  max_messages_per_day?: number;
  cooldown_minutes?: number;
  inactivity_enabled?: boolean;
  inactivity_minutes?: number;
  reminders_enabled?: boolean;
  bedtime_enabled?: boolean;
  bedtime_time?: string;
}

export interface ReminderPublic {
  id: string;
  character_id: string;
  title: string;
  reminder_type: ReminderType;
  due_at: string;
  repeat_rule: RepeatRule;
  status: ReminderStatus;
  snoozed_until: string | null;
  last_triggered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RemindersListResponse {
  reminders: ReminderPublic[];
  total: number;
}

export interface CreateReminderRequest {
  character_id?: string;
  title: string;
  reminder_type?: ReminderType;
  due_at: string;
  repeat_rule?: RepeatRule;
}

export interface UpdateReminderRequest {
  title?: string | null;
  reminder_type?: ReminderType | null;
  due_at?: string | null;
  repeat_rule?: RepeatRule | null;
  status?: ReminderStatus | null;
  snoozed_until?: string | null;
}

export interface DeleteReminderResponse {
  deleted: boolean;
  reminder_id: string;
}

export interface ProactiveEventPublic {
  id: string;
  character_id: string;
  trigger_type: ProactiveTriggerKind;
  dedupe_key: string;
  decision: ProactiveDecisionKind;
  reason_code: string;
  reminder_id: string | null;
  message_ja: string;
  subtitle_vi: string;
  emotion: string;
  created_at: string;
}

export interface ProactiveEventsListResponse {
  character_id: string;
  events: ProactiveEventPublic[];
  total: number;
}

export interface EvaluatedTriggerOutcomePublic {
  trigger_type: string;
  dedupe_key: string;
  allowed: boolean;
  decision: string;
  reason_code: string;
  reminder_id: string | null;
  event_id: string | null;
  logged: boolean;
}

export interface ProactiveEvaluateResponse {
  character_id: string;
  evaluated_at: string;
  evaluated_count: number;
  delivered_count: number;
  deferred_count: number;
  dropped_count: number;
  broadcast_deliveries: number;
  outcomes: EvaluatedTriggerOutcomePublic[];
}

export interface ProactiveMessagePayload {
  event_id: string;
  character_id: string;
  trigger_type: ProactiveTriggerKind;
  reminder_id: string | null;
  reply_ja: string;
  subtitle_vi: string;
  emotion: string;
  intensity: number;
  audio_id?: string | null;
}

export interface ActiveProactiveNotice {
  event_id: string;
  character_id: string;
  trigger_type: ProactiveTriggerKind;
  reminder_id: string | null;
  reply_ja: string;
  subtitle_vi: string;
  emotion: EmotionKey;
  intensity: number;
  audio_id?: string | null;
}

export type OnnxProsodyMode = 'auto' | 'custom';

export interface OnnxVoiceRecommendedProsody {
  length_scale: number;
  sdp_ratio: number;
  noise_scale: number;
  noise_scale_w: number;
  soul_engine_enabled?: boolean | null;
  emotion_prosody_enabled?: boolean | null;
}

export interface OnnxSoulSetupStateResponse {
  dismissed: boolean;
}

export interface OnnxVoicePackInspection {
  character_id: string;
  ready: boolean;
  source_kind: 'external' | 'imported' | 'builtin' | 'missing';
  pack_folder_name?: string | null;
  sampling_rate: number;
  available_styles: string[];
  mapped_emotions: Record<string, string>;
  has_manifest_sha256: boolean;
  sha256_verified: boolean;
  onnx_size_mb: number;
  onnxruntime_ready: boolean;
  g2p_ready: boolean;
  bert_ready?: boolean;
  bert_source_kind?: 'external' | 'managed' | 'bundled' | 'missing';
  soul_engine_active?: boolean;
  recommended_prosody?: OnnxVoiceRecommendedProsody | null;
  effective_default_prosody?: OnnxVoiceRecommendedProsody;
  prosody_source?: 'pack_manifest' | 'app_default';
  active_providers: string[];
  missing_files: string[];
  message: string;
}

export interface PreviewOnnxVoiceRequest {
  character_id?: string;
  voice_pack_dir?: string | null;
  bert_model_dir?: string | null;
  soul_engine_enabled?: boolean;
  text?: string;
  emotion?: EmotionKey;
  intensity?: number;
  prosody_mode?: OnnxProsodyMode;
  length_scale?: number;
  sdp_ratio?: number;
  noise_scale?: number;
  noise_scale_w?: number;
  emotion_prosody_enabled?: boolean;
}

export interface OnnxBertStatus {
  ready: boolean;
  source_kind: 'external' | 'managed' | 'bundled' | 'missing';
  state: 'idle' | 'downloading' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  progress_percent: number;
  downloaded_bytes: number;
  total_bytes: number;
  model_size_mb: number;
  active_providers: string[];
  message: string;
  error?: string | null;
}

export type MusicMood = 'soothing' | 'melancholy' | 'chill' | 'upbeat';
export type MusicMoodSource = 'auto' | 'user';
export type MusicTrigger = 'user_request' | 'comfort_accepted' | 'manual';
export type MusicSource = 'uploaded' | 'local_dir' | 'vn_pack' | 'builtin';

export interface SongEntry {
  id: string;
  title: string;
  artist?: string | null;
  aliases: string[];
  mood: MusicMood;
  mood_source: MusicMoodSource;
  duration_s?: number | null;
  source: MusicSource;
  file_name: string;
}

export interface SongEntryUpdate {
  title?: string;
  artist?: string | null;
  mood?: MusicMood;
  aliases?: string[];
}

export interface SongbookSettings {
  comfort_offer_enabled: boolean;
  music_volume: number;
  local_music_dir?: string | null;
  has_local_music_dir: boolean;
  local_music_folder_name?: string | null;
}

export interface SongbookListResponse {
  character_id: string;
  songs: SongEntry[];
  mood_counts: Record<MusicMood, number>;
  settings: SongbookSettings;
}

export interface MusicPlayPayload {
  song_id: string;
  character_id: string;
  title: string;
  artist?: string | null;
  mood: MusicMood;
  duration_s?: number | null;
  source?: MusicSource;
  trigger: Exclude<MusicTrigger, 'manual'>;
  audio_url: string;
  volume: number;
  emotion: string;
  turn_id?: string | null;
}

export interface MusicStopPayload {
  character_id?: string;
  reason?: string;
}

export interface ActiveMusicState {
  songId: string;
  title: string;
  artist?: string | null;
  mood: MusicMood;
  durationS: number | null;
  trigger: MusicTrigger;
  audioUrl: string;
  source?: MusicSource;
}

export interface MusicPlaybackState {
  isPlaying: boolean;
  currentTimeS: number;
  durationS: number;
  volume: number;
  isDucked: boolean;
}

export interface OnnxInstallStatus {
  character_id: string;
  state: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'completed' | 'cancelled' | 'error';
  downloaded_bytes: number;
  total_bytes: number;
  percent: number;
  error?: string | null;
}

export interface OnnxCatalogEntryPublic {
  character_id: string;
  label: string;
  version: string;
  size_mb: number;
  license: string;
  installed: boolean;
  install_status: OnnxInstallStatus;
}

export interface OnnxCatalogResponse {
  items: OnnxCatalogEntryPublic[];
}

export type AppUpdateLifecycleState =
  | 'idle'
  | 'unconfigured'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'ready_to_restart'
  | 'restarting'
  | 'error';

export interface AppUpdateStatus {
  state: AppUpdateLifecycleState;
  currentVersion: string;
  latestVersion: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number;
  autoCheckOnStartup: boolean;
  signingConfigured: boolean;
  lastCheckedAt: string | null;
  message: string | null;
  errorMessage: string | null;
}

export type AudioOutputRouteKind = 'headphone' | 'speaker' | 'unknown';

export interface AudioOutputRouteInfo {
  route: AudioOutputRouteKind;
  deviceName: string | null;
  formFactor: number | null;
  source: string;
}

export interface AudioInputMuteInfo {
  muted: boolean;
  volumeLevel: number | null;
  deviceName: string | null;
  source: string;
}

export type AudioOutputModePref = 'auto' | 'headphone' | 'speaker';
export type MusicMicDuckModePref = 'auto' | 'always_duck' | 'keep_full';

export interface AudioVoicePreferences {
  outputMode: AudioOutputModePref;
  smartBargeInEnabled: boolean;
  musicDuckMode: MusicMicDuckModePref;
}

export interface NativeVoiceStatus {
  supported: boolean;
  running: boolean;
  aecEnabled: boolean;
  loopbackActive: boolean;
  sampleRate: number;
  frameSamples: number;
  captureDeviceName: string | null;
  errorMessage: string | null;
}

export interface NativeVoiceFramePayload {
  seq: number;
  pcm16B64: string;
  rms: number;
  aecActive: boolean;
  loopbackActive: boolean;
}

export type CustomSceneKind = 'image' | 'video';

export interface CustomSceneEntry {
  scene_id: string;
  title: string;
  kind: CustomSceneKind;
  mime_type: string;
  file_name: string;
  thumb_file_name: string | null;
  has_thumbnail: boolean;
  luminance: number;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  file_size_bytes: number;
  created_at: string;
  is_builtin?: boolean;
}

export interface CustomSceneListResponse {
  scenes: CustomSceneEntry[];
}

export interface ScenePreferenceResponse {
  preset_scene: ScenePresetId;
  custom_scene_id: string | null;
  live_motion_enabled: boolean;
  has_saved_preference: boolean;
}

export interface ScenePreferenceUpdateRequest {
  preset_scene?: ScenePresetId | null;
  custom_scene_id?: string | null;
  live_motion_enabled?: boolean | null;
}

export type JaHonorific = 'auto' | 'none' | 'san' | 'kun' | 'chan';

export interface UserAddressingProfile {
  user_name: string;
  user_pronoun: string;
  assistant_pronoun: string;
  ja_honorific: JaHonorific;
  has_configured: boolean;
}

export interface UserAddressingUpdateRequest {
  user_name?: string | null;
  user_pronoun?: string | null;
  assistant_pronoun?: string | null;
  ja_honorific?: JaHonorific | null;
  has_configured?: boolean | null;
}

export type AmbientBgmKind = 'music' | 'nature';
export type AmbientBgmPlayMode = 'loop_one' | 'sequence';

export interface AmbientBgmTrack {
  track_id: string;
  title: string;
  subtitle: string;
  kind: AmbientBgmKind;
  mime_type: string;
  file_name: string;
  duration_s: number | null;
  file_size_bytes: number;
  is_builtin: boolean;
  created_at: string | null;
}

export interface AmbientBgmListResponse {
  tracks: AmbientBgmTrack[];
}

export interface AmbientBgmPreference {
  active_track_id: string | null;
  volume: number;
  play_mode: AmbientBgmPlayMode;
  auto_resume: boolean;
  has_saved_preference: boolean;
}

export interface AmbientBgmPreferenceUpdate {
  active_track_id?: string | null;
  volume?: number | null;
  play_mode?: AmbientBgmPlayMode | null;
  auto_resume?: boolean | null;
}

export interface AmbientBgmPlaybackState {
  isPlaying: boolean;
  isPaused: boolean;
  isDucked: boolean;
  isYieldedToSongbook: boolean;
  isLayeredWithSongbook: boolean;
  currentTimeS: number;
  durationS: number;
  volume: number;
}

export type AppActionEventPayload =
  | {
      action: 'scene.switch';
      preset_scene: ScenePresetId;
      custom_scene_id: string | null;
      label: string;
    }
  | {
      action: 'outfit.switch';
      character_id: string;
      outfit_id: string | null;
      schedule_enabled: boolean;
      label: string;
    }
  | {
      action: 'music.volume';
      character_id: string;
      volume: number;
    }
  | {
      action: 'bgm.set';
      track_id: string;
      title: string;
      kind: AmbientBgmKind;
      audio_url: string;
    }
  | {
      action: 'bgm.stop';
    }
  | {
      action: 'bgm.volume';
      volume: number;
    }
  | {
      action: 'profile.update_addressing';
      profile: UserAddressingProfile;
    }
  | {
      action: 'reminder.create';
      reminder: {
        id: string;
        title: string;
        due_at: string;
        repeat_rule: string;
      };
    }
  | {
      action: 'reminder.update';
      reminder: {
        id: string;
        title: string;
        due_at: string;
        repeat_rule: string;
        status: string;
      };
    }
  | {
      action: 'reminder.delete';
      deleted_count: number;
      reminder_ids: string[];
      titles: string[];
    }
  | {
      action: 'memory.create' | 'memory.update' | 'memory.delete';
      memory: {
        id: string;
        content: string;
        memory_type: M4MemoryType;
      };
    }
  | {
      action: 'llm.failover';
      from_provider: string;
      from_model: string;
      to_provider: string;
      to_model: string;
      reason_code: 'quota_exceeded' | 'model_not_found' | 'network_error';
    };
