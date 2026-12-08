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
}

export interface CharactersListResponse {
  characters: CharacterSummary[];
  total: number;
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

export type DockTabId = 'stage' | 'journal' | 'memory' | 'character' | 'settings';

export type EmotionKey = 'neutral' | 'shy' | 'happy' | 'pout';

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
  speaker: string;
  textJa: string;
  textVi: string;
  emotionLabel: string;
}

export interface OverlayState {
  visible: boolean;
  alwaysOnTop: boolean;
  clickThrough: boolean;
}
