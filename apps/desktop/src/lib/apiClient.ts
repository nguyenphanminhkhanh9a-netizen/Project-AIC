import type {
  ActiveCharacterResponse,
  AmbientBgmKind,
  AmbientBgmListResponse,
  AmbientBgmPreference,
  AmbientBgmPreferenceUpdate,
  AmbientBgmTrack,
  CharacterJournalResponse,
  CharactersListResponse,
  CharacterSummary,
  ConversationMessagesResponse,
  ConversationsListResponse,
  ConversationSummary,
  CreateMemoryRequest,
  CreateReminderRequest,
  CustomSceneEntry,
  CustomSceneListResponse,
  DeleteMemoryResponse,
  DeleteReminderResponse,
  HealthResponse,
  M4MemoryStatus,
  M4MemoryType,
  MemoriesListResponse,
  MemoryChangelogResponse,
  MemoryExportResponse,
  MemoryPublic,
  MusicMood,
  OnnxBertStatus,
  OnnxCatalogResponse,
  OnnxInstallStatus,
  OnnxSoulSetupStateResponse,
  OnnxVoicePackInspection,
  SongbookListResponse,
  SongbookSettings,
  SongEntry,
  SongEntryUpdate,
  PreviewOnnxVoiceRequest,
  ProactiveDecisionKind,
  ProactiveEvaluateResponse,
  ProactiveEventsListResponse,
  ProactiveSettingsPublic,
  ProactiveTriggerKind,
  ProviderProfilePublic,
  ProviderProfilesResponse,
  ProviderTestResponse,
  PublicConfigResponse,
  RelationshipProfilePublic,
  ReminderPublic,
  RemindersListResponse,
  ReminderStatus,
  ScenePreferenceResponse,
  ScenePreferenceUpdateRequest,
  SetVnOutfitRequest,
  SidecarConnectionInfo,
  UpdateMemoryRequest,
  UpdateProactiveSettingsRequest,
  UpdateReminderRequest,
  UpsertProviderProfileRequest,
  UserAddressingProfile,
  UserAddressingUpdateRequest,
  VnRigManifestPublic,
  VoiceTurnResponse,
} from './types';

export class SidecarApiError extends Error {
  readonly status: number;
  readonly errorCode: string | null;
  readonly category: string | null;

  constructor(
    message: string,
    status: number,
    errorCode: string | null = null,
    category: string | null = null,
  ) {
    super(message);
    this.name = 'SidecarApiError';
    this.status = status;
    this.errorCode = errorCode;
    this.category = category;
  }
}

export class SidecarApiClient {
  private readonly baseUrl: string;
  private readonly sessionToken: string;

  constructor(connection: SidecarConnectionInfo) {
    this.baseUrl = `http://${connection.host}:${connection.port}`;
    this.sessionToken = connection.sessionToken;
  }

  private authHeaders(): HeadersInit {
    return {
      'X-AIC-Session-Token': this.sessionToken,
      Accept: 'application/json',
    };
  }

  async getHealth(): Promise<HealthResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Health check failed with status ${res.status}`);
    }
    return (await res.json()) as HealthResponse;
  }

  async getPublicConfig(): Promise<PublicConfigResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/config`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Config fetch failed with status ${res.status}`);
    }
    return (await res.json()) as PublicConfigResponse;
  }

  async getCharacters(): Promise<CharactersListResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/characters`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Characters fetch failed with status ${res.status}`);
    }
    return (await res.json()) as CharactersListResponse;
  }

  async getActiveCharacter(): Promise<ActiveCharacterResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/characters/active`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải nhân vật đang hoạt động');
    }
    return (await res.json()) as ActiveCharacterResponse;
  }

  async setActiveCharacter(
    characterId: string,
    conversationId?: string,
  ): Promise<ActiveCharacterResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/characters/active`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        character_id: characterId,
        ...(conversationId ? { conversation_id: conversationId } : {}),
      }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể chuyển nhân vật');
    }
    return (await res.json()) as ActiveCharacterResponse;
  }

  async fetchCharacterAssetBlob(characterId: string, assetId: string): Promise<Blob> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedAsset = encodeURIComponent(assetId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/${encodedAsset}`,
      {
        method: 'GET',
        headers: {
          'X-AIC-Session-Token': this.sessionToken,
        },
      },
    );
    if (!res.ok) {
      throw new Error(`Asset fetch failed with status ${res.status}`);
    }
    return res.blob();
  }

  async fetchCharacterAvatarBlob(characterId: string): Promise<Blob> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/avatar`, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
      },
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải ảnh đại diện');
    }
    return res.blob();
  }

  async uploadCharacterAvatar(characterId: string, file: File): Promise<CharacterSummary> {
    const encodedChar = encodeURIComponent(characterId);
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/avatar`, {
      method: 'PUT',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
      },
      body: form,
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật ảnh đại diện');
    }
    return (await res.json()) as CharacterSummary;
  }

  async resetCharacterAvatar(characterId: string): Promise<CharacterSummary> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/avatar`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể đặt lại ảnh đại diện');
    }
    return (await res.json()) as CharacterSummary;
  }

  buildVnAssetUrl(characterId: string, relPath: string): string {
    const encodedChar = encodeURIComponent(characterId);
    const encodedPath = encodeURIComponent(relPath);
    return `${this.baseUrl}/api/v1/characters/${encodedChar}/vn-asset?path=${encodedPath}`;
  }

  async fetchCharacterVnAssetBlob(characterId: string, relPath: string): Promise<Blob> {
    const res = await fetch(this.buildVnAssetUrl(characterId, relPath), {
      method: 'GET',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
      },
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải ảnh Visual Novel');
    }
    return res.blob();
  }

  async getCharacterVnRig(characterId: string): Promise<VnRigManifestPublic> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/vn-rig`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải cấu hình Visual Novel');
    }
    return (await res.json()) as VnRigManifestPublic;
  }

  async setCharacterVnPackPath(
    characterId: string,
    path: string | null,
  ): Promise<CharacterSummary> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/vn-pack-path`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật gói Visual Novel');
    }
    return (await res.json()) as CharacterSummary;
  }

  async setCharacterVnOutfit(
    characterId: string,
    payload: SetVnOutfitRequest,
  ): Promise<CharacterSummary> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/vn-outfit`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể đổi trang phục Visual Novel');
    }
    return (await res.json()) as CharacterSummary;
  }

  async importCharacterVnPackArchive(
    characterId: string,
    file: File,
  ): Promise<CharacterSummary> {
    const encodedChar = encodeURIComponent(characterId);
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/vn-pack-import`,
      {
        method: 'POST',
        headers: {
          'X-AIC-Session-Token': this.sessionToken,
        },
        body: form,
      },
    );
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể nhập gói .aicpack');
    }
    return (await res.json()) as CharacterSummary;
  }

  private async buildApiError(res: Response, fallback: string): Promise<SidecarApiError> {
    try {
      const data = (await res.json()) as {
        detail?:
          | { error?: string; category?: string; message?: string }
          | string;
      };
      if (typeof data?.detail === 'string') {
        return new SidecarApiError(data.detail, res.status);
      }
      if (data?.detail && typeof data.detail === 'object') {
        const errorCode =
          typeof data.detail.error === 'string'
            ? data.detail.error
            : typeof (data.detail as { code?: unknown }).code === 'string'
              ? ((data.detail as { code: string }).code)
              : null;
        const category = typeof data.detail.category === 'string' ? data.detail.category : null;
        const message =
          typeof data.detail.message === 'string'
            ? data.detail.message
            : `${fallback} (HTTP ${res.status})`;
        return new SidecarApiError(message, res.status, errorCode, category);
      }
    } catch {
      // Ignore JSON parse failure and fall back to status text
    }
    return new SidecarApiError(`${fallback} (HTTP ${res.status})`, res.status);
  }

  private async extractErrorMessage(res: Response, fallback: string): Promise<string> {
    const err = await this.buildApiError(res, fallback);
    return err.message;
  }

  async getProviderProfiles(): Promise<ProviderProfilesResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/profiles`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tải cấu hình AI Provider'));
    }
    return (await res.json()) as ProviderProfilesResponse;
  }

  async upsertProviderProfile(
    payload: UpsertProviderProfileRequest,
  ): Promise<ProviderProfilePublic> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/profiles`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể lưu cấu hình AI Provider'));
    }
    return (await res.json()) as ProviderProfilePublic;
  }

  async testProviderProfile(profileId: string): Promise<ProviderTestResponse> {
    const encodedId = encodeURIComponent(profileId);
    const res = await fetch(`${this.baseUrl}/api/v1/providers/profiles/${encodedId}/test`, {
      method: 'POST',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Kiểm tra kết nối thất bại'));
    }
    return (await res.json()) as ProviderTestResponse;
  }

  async deleteProviderCredential(profileId: string): Promise<ProviderProfilePublic> {
    const encodedId = encodeURIComponent(profileId);
    const res = await fetch(`${this.baseUrl}/api/v1/providers/profiles/${encodedId}/credential`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể xóa API Key'));
    }
    return (await res.json()) as ProviderProfilePublic;
  }

  async getConversations(characterId?: string): Promise<ConversationsListResponse> {
    const query = characterId ? `?character_id=${encodeURIComponent(characterId)}` : '';
    const res = await fetch(`${this.baseUrl}/api/v1/conversations${query}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tải danh sách hội thoại'));
    }
    return (await res.json()) as ConversationsListResponse;
  }

  async createConversation(
    characterId = 'miku_nakano',
    title?: string,
  ): Promise<ConversationSummary> {
    const res = await fetch(`${this.baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ character_id: characterId, ...(title ? { title } : {}) }),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tạo cuộc hội thoại mới'));
    }
    return (await res.json()) as ConversationSummary;
  }

  async cleanupEmptyConversations(
    characterId?: string,
    excludeConversationId?: string,
  ): Promise<{ deleted_count: number }> {
    const params = new URLSearchParams();
    if (characterId) {
      params.set('character_id', characterId);
    }
    if (excludeConversationId) {
      params.set('exclude_conversation_id', excludeConversationId);
    }
    const qs = params.toString();
    const res = await fetch(
      `${this.baseUrl}/api/v1/conversations/empty${qs ? `?${qs}` : ''}`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể dọn các phiên trò chuyện trống'));
    }
    return (await res.json()) as { deleted_count: number };
  }

  async deleteConversation(
    conversationId: string,
    characterId?: string,
  ): Promise<{ deleted: boolean; conversation_id: string }> {
    const encodedId = encodeURIComponent(conversationId);
    const params = new URLSearchParams();
    if (characterId) {
      params.set('character_id', characterId);
    }
    const qs = params.toString();
    const res = await fetch(
      `${this.baseUrl}/api/v1/conversations/${encodedId}${qs ? `?${qs}` : ''}`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể xóa phiên trò chuyện'));
    }
    return (await res.json()) as { deleted: boolean; conversation_id: string };
  }

  async getConversationMessages(
    conversationId: string,
  ): Promise<ConversationMessagesResponse | null> {
    const encodedId = encodeURIComponent(conversationId);
    const res = await fetch(`${this.baseUrl}/api/v1/conversations/${encodedId}/messages`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tải lịch sử hội thoại'));
    }
    return (await res.json()) as ConversationMessagesResponse;
  }

  async getCharacterJournal(
    characterId: string,
    limit = 300,
  ): Promise<CharacterJournalResponse | null> {
    const params = new URLSearchParams({
      character_id: characterId,
      limit: String(limit),
    });
    const res = await fetch(`${this.baseUrl}/api/v1/conversations/journal?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tải nhật ký hội thoại'));
    }
    return (await res.json()) as CharacterJournalResponse;
  }

  async submitConversationTurn(
    conversationId: string,
    text: string,
    characterId = 'miku_nakano',
  ): Promise<{
    turn_id: string;
    text: string;
    subtitle_translations: Record<string, string>;
    emotion: string;
    asset_id: string;
  }> {
    const encodedId = encodeURIComponent(conversationId);
    const res = await fetch(`${this.baseUrl}/api/v1/conversations/${encodedId}/turns`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text, character_id: characterId }),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể gửi tin nhắn'));
    }
    return (await res.json()) as {
      turn_id: string;
      text: string;
      subtitle_translations: Record<string, string>;
      emotion: string;
      asset_id: string;
    };
  }

  async fetchAudioBlob(audioId: string): Promise<Blob> {
    const encodedId = encodeURIComponent(audioId);
    const res = await fetch(`${this.baseUrl}/api/v1/audio/${encodedId}`, {
      method: 'GET',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
      },
    });
    if (!res.ok) {
      throw new Error(`Audio fetch failed with status ${res.status}`);
    }
    return res.blob();
  }

  async submitVoiceTurn(
    conversationId: string,
    audioBlob: Blob,
    characterId = 'miku_nakano',
    durationMs = 0,
    vadPreverified = false,
  ): Promise<VoiceTurnResponse> {
    const encodedId = encodeURIComponent(conversationId);
    const formData = new FormData();
    const uploadFilename = audioBlob.type.toLowerCase().includes('wav')
      ? 'utterance.wav'
      : 'utterance.webm';
    formData.append('audio', audioBlob, uploadFilename);
    formData.append('character_id', characterId);
    formData.append('duration_ms', String(Math.max(0, Math.round(durationMs))));
    if (vadPreverified === true) {
      formData.append('vad_preverified', 'true');
    }

    const res = await fetch(`${this.baseUrl}/api/v1/conversations/${encodedId}/voice-turn`, {
      method: 'POST',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
        Accept: 'application/json',
      },
      body: formData,
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể gửi lượt nói giọng nói'));
    }
    return (await res.json()) as VoiceTurnResponse;
  }

  async listMemories(
    characterId: string,
    options?: {
      status?: M4MemoryStatus;
      memoryType?: M4MemoryType;
      limit?: number;
      offset?: number;
    },
  ): Promise<MemoriesListResponse> {
    const params = new URLSearchParams({ character_id: characterId });
    if (options?.status) {
      params.set('status', options.status);
    }
    if (options?.memoryType) {
      params.set('memory_type', options.memoryType);
    }
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    if (options?.offset !== undefined) {
      params.set('offset', String(options.offset));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/memories?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải danh sách ký ức');
    }
    return (await res.json()) as MemoriesListResponse;
  }

  async createMemory(payload: CreateMemoryRequest): Promise<MemoryPublic> {
    const res = await fetch(`${this.baseUrl}/api/v1/memories`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu ký ức mới');
    }
    return (await res.json()) as MemoryPublic;
  }

  async updateMemory(memoryId: string, payload: UpdateMemoryRequest): Promise<MemoryPublic> {
    const encodedId = encodeURIComponent(memoryId);
    const res = await fetch(`${this.baseUrl}/api/v1/memories/${encodedId}`, {
      method: 'PATCH',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật ký ức');
    }
    return (await res.json()) as MemoryPublic;
  }

  async deleteMemory(memoryId: string): Promise<DeleteMemoryResponse> {
    const encodedId = encodeURIComponent(memoryId);
    const res = await fetch(`${this.baseUrl}/api/v1/memories/${encodedId}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xóa ký ức');
    }
    return (await res.json()) as DeleteMemoryResponse;
  }

  async listMemoryChangelog(
    characterId: string,
    options?: {
      memoryId?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<MemoryChangelogResponse> {
    const params = new URLSearchParams({ character_id: characterId });
    if (options?.memoryId) {
      params.set('memory_id', options.memoryId);
    }
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    if (options?.offset !== undefined) {
      params.set('offset', String(options.offset));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/memories/changelog?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải lịch sử thay đổi ký ức');
    }
    return (await res.json()) as MemoryChangelogResponse;
  }

  async undoMemoryChange(logId: string, reason = 'user_undo'): Promise<MemoryPublic> {
    const encodedLogId = encodeURIComponent(logId);
    const res = await fetch(`${this.baseUrl}/api/v1/memories/undo/${encodedLogId}`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể hoàn tác thay đổi ký ức');
    }
    return (await res.json()) as MemoryPublic;
  }

  async updateMemorySettings(
    characterId: string,
    memoryEnabled: boolean,
  ): Promise<RelationshipProfilePublic> {
    const res = await fetch(`${this.baseUrl}/api/v1/memories/settings`, {
      method: 'PATCH',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        character_id: characterId,
        memory_enabled: memoryEnabled,
      }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật cài đặt ghi nhớ');
    }
    return (await res.json()) as RelationshipProfilePublic;
  }

  async exportMemories(characterId: string): Promise<MemoryExportResponse> {
    const params = new URLSearchParams({ character_id: characterId });
    const res = await fetch(`${this.baseUrl}/api/v1/memories/export?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xuất dữ liệu ký ức');
    }
    return (await res.json()) as MemoryExportResponse;
  }

  async getProactiveSettings(characterId = 'miku_nakano'): Promise<ProactiveSettingsPublic> {
    const params = new URLSearchParams({ character_id: characterId });
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/settings?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải cài đặt đồng hành chủ động');
    }
    return (await res.json()) as ProactiveSettingsPublic;
  }

  async updateProactiveSettings(
    payload: UpdateProactiveSettingsRequest,
  ): Promise<ProactiveSettingsPublic> {
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/settings`, {
      method: 'PATCH',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu cài đặt đồng hành chủ động');
    }
    return (await res.json()) as ProactiveSettingsPublic;
  }

  async listReminders(
    characterId = 'miku_nakano',
    options?: {
      status?: ReminderStatus;
      limit?: number;
      offset?: number;
    },
  ): Promise<RemindersListResponse> {
    const params = new URLSearchParams({ character_id: characterId });
    if (options?.status) {
      params.set('status', options.status);
    }
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    if (options?.offset !== undefined) {
      params.set('offset', String(options.offset));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải danh sách lời nhắc');
    }
    return (await res.json()) as RemindersListResponse;
  }

  async createReminder(payload: CreateReminderRequest): Promise<ReminderPublic> {
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tạo lời nhắc mới');
    }
    return (await res.json()) as ReminderPublic;
  }

  async updateReminder(
    reminderId: string,
    payload: UpdateReminderRequest,
  ): Promise<ReminderPublic> {
    const encodedId = encodeURIComponent(reminderId);
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders/${encodedId}`, {
      method: 'PATCH',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật lời nhắc');
    }
    return (await res.json()) as ReminderPublic;
  }

  async deleteReminder(reminderId: string): Promise<DeleteReminderResponse> {
    const encodedId = encodeURIComponent(reminderId);
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders/${encodedId}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xóa lời nhắc');
    }
    return (await res.json()) as DeleteReminderResponse;
  }

  async completeReminder(reminderId: string): Promise<ReminderPublic> {
    const encodedId = encodeURIComponent(reminderId);
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders/${encodedId}/complete`, {
      method: 'POST',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể hoàn tất lời nhắc');
    }
    return (await res.json()) as ReminderPublic;
  }

  async snoozeReminder(reminderId: string, minutes = 30): Promise<ReminderPublic> {
    const encodedId = encodeURIComponent(reminderId);
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/reminders/${encodedId}/snooze`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ minutes }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể hoãn lời nhắc');
    }
    return (await res.json()) as ReminderPublic;
  }

  async listProactiveEvents(
    characterId = 'miku_nakano',
    options?: {
      decision?: ProactiveDecisionKind;
      triggerType?: ProactiveTriggerKind;
      limit?: number;
      offset?: number;
    },
  ): Promise<ProactiveEventsListResponse> {
    const params = new URLSearchParams({ character_id: characterId });
    if (options?.decision) {
      params.set('decision', options.decision);
    }
    if (options?.triggerType) {
      params.set('trigger_type', options.triggerType);
    }
    if (options?.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    if (options?.offset !== undefined) {
      params.set('offset', String(options.offset));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/events?${params.toString()}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải lịch sử sự kiện chủ động');
    }
    return (await res.json()) as ProactiveEventsListResponse;
  }

  async evaluateProactiveTriggers(
    characterId = 'miku_nakano',
    now?: string,
  ): Promise<ProactiveEvaluateResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/proactive/evaluate`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        character_id: characterId,
        ...(now ? { now } : {}),
      }),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể kiểm tra kích hoạt chủ động');
    }
    return (await res.json()) as ProactiveEvaluateResponse;
  }

  async inspectOnnxVoicePack(
    characterId: string,
    voicePackDir?: string | null,
    bertModelDir?: string | null,
  ): Promise<OnnxVoicePackInspection> {
    const params = new URLSearchParams({ character_id: characterId });
    if (voicePackDir && voicePackDir.trim()) {
      params.set('voice_pack_dir', voicePackDir.trim());
    }
    if (bertModelDir && bertModelDir.trim()) {
      params.set('bert_model_dir', bertModelDir.trim());
    }
    const res = await fetch(
      `${this.baseUrl}/api/v1/providers/tts/onnx/inspect?${params.toString()}`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể kiểm tra Voice Pack ONNX'));
    }
    return (await res.json()) as OnnxVoicePackInspection;
  }

  async importOnnxVoicePack(
    characterId: string,
    file: File,
  ): Promise<OnnxVoicePackInspection> {
    const form = new FormData();
    form.append('character_id', characterId);
    form.append('file', file);
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/import`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể nhập gói giọng ONNX'));
    }
    return (await res.json()) as OnnxVoicePackInspection;
  }

  async previewOnnxVoice(payload: PreviewOnnxVoiceRequest): Promise<Blob> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/preview`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể nghe thử giọng ONNX'));
    }
    return res.blob();
  }

  async getOnnxVoiceCatalog(): Promise<OnnxCatalogResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/catalog`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tải danh mục giọng ONNX'));
    }
    return (await res.json()) as OnnxCatalogResponse;
  }

  async installOnnxVoicePack(
    characterId: string,
    targetDir?: string | null,
  ): Promise<OnnxInstallStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/install`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        character_id: characterId,
        target_dir: targetDir ?? null,
      }),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể cài đặt gói giọng ONNX'));
    }
    return (await res.json()) as OnnxInstallStatus;
  }

  async getOnnxInstallStatus(characterId: string): Promise<OnnxInstallStatus> {
    const params = new URLSearchParams({ character_id: characterId });
    const res = await fetch(
      `${this.baseUrl}/api/v1/providers/tts/onnx/install/status?${params.toString()}`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể lấy trạng thái tải ONNX'));
    }
    return (await res.json()) as OnnxInstallStatus;
  }

  async cancelOnnxInstall(characterId: string): Promise<OnnxInstallStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/install/cancel`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ character_id: characterId }),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể hủy tải gói giọng ONNX'));
    }
    return (await res.json()) as OnnxInstallStatus;
  }

  async getOnnxBertStatus(bertModelDir?: string | null): Promise<OnnxBertStatus> {
    const params = new URLSearchParams();
    if (bertModelDir && bertModelDir.trim()) {
      params.set('bert_model_dir', bertModelDir.trim());
    }
    const qs = params.toString();
    const res = await fetch(
      `${this.baseUrl}/api/v1/providers/tts/onnx/bert/status${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể kiểm tra bộ não ngữ điệu DeBERTa ONNX'),
      );
    }
    return (await res.json()) as OnnxBertStatus;
  }

  async downloadOnnxBert(targetDir?: string | null): Promise<OnnxBertStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/bert/download`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target_dir: targetDir ?? null }),
    });
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể tải bộ não ngữ điệu DeBERTa ONNX'),
      );
    }
    return (await res.json()) as OnnxBertStatus;
  }

  async cancelOnnxBertDownload(): Promise<OnnxBertStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/bert/download/cancel`, {
      method: 'POST',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể hủy tải bộ não ngữ điệu DeBERTa ONNX'),
      );
    }
    return (await res.json()) as OnnxBertStatus;
  }

  async getOnnxSoulSetupState(): Promise<OnnxSoulSetupStateResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/setup-state`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể đọc trạng thái thiết lập DeBERTa ONNX'),
      );
    }
    return (await res.json()) as OnnxSoulSetupStateResponse;
  }

  async setOnnxSoulSetupDismissed(dismissed: boolean): Promise<OnnxSoulSetupStateResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/onnx/setup-state`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dismissed }),
    });
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể lưu trạng thái thiết lập DeBERTa ONNX'),
      );
    }
    return (await res.json()) as OnnxSoulSetupStateResponse;
  }

  async getCharacterSongs(characterId: string): Promise<SongbookListResponse> {
    const encodedId = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedId}/songs`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải Hộp Nhạc nhân vật');
    }
    return (await res.json()) as SongbookListResponse;
  }

  async updateSongbookSettings(
    characterId: string,
    patch: Partial<Pick<SongbookSettings, 'comfort_offer_enabled' | 'music_volume' | 'local_music_dir'>>,
  ): Promise<SongbookSettings> {
    const encodedId = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedId}/songs/settings`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu cài đặt Hộp Nhạc');
    }
    return (await res.json()) as SongbookSettings;
  }

  async uploadCharacterSong(
    characterId: string,
    payload: {
      file: File;
      title?: string;
      artist?: string;
      mood?: MusicMood;
      aliases?: string;
      dspBpm?: number | null;
      dspRms?: number | null;
      dspBrightnessHz?: number | null;
      dspDurationS?: number | null;
    },
  ): Promise<SongEntry> {
    const encodedId = encodeURIComponent(characterId);
    const form = new FormData();
    form.append('file', payload.file);
    if (payload.title) {
      form.append('title', payload.title);
    }
    if (payload.artist) {
      form.append('artist', payload.artist);
    }
    if (payload.mood) {
      form.append('mood', payload.mood);
    }
    if (payload.aliases) {
      form.append('aliases', payload.aliases);
    }
    if (payload.dspBpm != null && Number.isFinite(payload.dspBpm)) {
      form.append('dsp_bpm', String(payload.dspBpm));
    }
    if (payload.dspRms != null && Number.isFinite(payload.dspRms)) {
      form.append('dsp_rms', String(payload.dspRms));
    }
    if (payload.dspBrightnessHz != null && Number.isFinite(payload.dspBrightnessHz)) {
      form.append('dsp_brightness_hz', String(payload.dspBrightnessHz));
    }
    if (payload.dspDurationS != null && Number.isFinite(payload.dspDurationS)) {
      form.append('dsp_duration_s', String(payload.dspDurationS));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedId}/songs/upload`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải bài nhạc lên Hộp Nhạc');
    }
    return (await res.json()) as SongEntry;
  }

  async updateCharacterSong(
    characterId: string,
    songId: string,
    patch: SongEntryUpdate,
  ): Promise<SongEntry> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedSong = encodeURIComponent(songId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/songs/${encodedSong}`,
      {
        method: 'PATCH',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(patch),
      },
    );
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật thông tin bài nhạc');
    }
    return (await res.json()) as SongEntry;
  }

  async deleteCharacterSong(characterId: string, songId: string): Promise<void> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedSong = encodeURIComponent(songId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/songs/${encodedSong}`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xóa bài hát khỏi Sổ Nhạc');
    }
  }

  async fetchCharacterSongAudioBlob(characterId: string, songId: string): Promise<Blob> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedSong = encodeURIComponent(songId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/songs/${encodedSong}/audio`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải âm thanh bài hát');
    }
    return res.blob();
  }

  async listCustomScenes(): Promise<CustomSceneEntry[]> {
    const res = await fetch(`${this.baseUrl}/api/v1/scenes`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải danh sách hình nền tuỳ chỉnh');
    }
    const data = (await res.json()) as CustomSceneListResponse;
    return Array.isArray(data.scenes) ? data.scenes : [];
  }

  async uploadCustomScene(
    file: File,
    options?: {
      title?: string;
      thumbnail?: Blob | null;
      width?: number | null;
      height?: number | null;
      durationS?: number | null;
    },
  ): Promise<CustomSceneEntry> {
    const form = new FormData();
    form.append('file', file);
    if (options?.title?.trim()) {
      form.append('title', options.title.trim());
    }
    if (options?.thumbnail) {
      form.append('thumbnail', options.thumbnail, 'poster.jpg');
    }
    if (options?.width != null && Number.isFinite(options.width)) {
      form.append('width', String(Math.round(options.width)));
    }
    if (options?.height != null && Number.isFinite(options.height)) {
      form.append('height', String(Math.round(options.height)));
    }
    if (options?.durationS != null && Number.isFinite(options.durationS)) {
      form.append('duration_s', String(options.durationS));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/upload`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể thêm hình nền mới');
    }
    return (await res.json()) as CustomSceneEntry;
  }

  async fetchCustomSceneMediaBlob(sceneId: string): Promise<Blob> {
    const encodedId = encodeURIComponent(sceneId);
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/${encodedId}/media`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải tệp hình nền');
    }
    return res.blob();
  }

  async fetchCustomSceneThumbBlob(sceneId: string): Promise<Blob> {
    const encodedId = encodeURIComponent(sceneId);
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/${encodedId}/thumb`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải ảnh xem trước hình nền');
    }
    return res.blob();
  }

  async deleteCustomScene(sceneId: string): Promise<void> {
    const encodedId = encodeURIComponent(sceneId);
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/${encodedId}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xoá hình nền tuỳ chỉnh');
    }
  }

  async getScenePreference(): Promise<ScenePreferenceResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/preference`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể đọc cấu hình hình nền');
    }
    return (await res.json()) as ScenePreferenceResponse;
  }

  async updateScenePreference(
    patch: ScenePreferenceUpdateRequest,
  ): Promise<ScenePreferenceResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/scenes/preference`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu cấu hình hình nền');
    }
    return (await res.json()) as ScenePreferenceResponse;
  }

  async listAmbientBgmTracks(): Promise<AmbientBgmTrack[]> {
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải danh sách nhạc nền');
    }
    const data = (await res.json()) as AmbientBgmListResponse;
    return Array.isArray(data.tracks) ? data.tracks : [];
  }

  async getAmbientBgmPreference(): Promise<AmbientBgmPreference> {
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm/preference`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể đọc cấu hình nhạc nền');
    }
    return (await res.json()) as AmbientBgmPreference;
  }

  async updateAmbientBgmPreference(
    patch: AmbientBgmPreferenceUpdate,
  ): Promise<AmbientBgmPreference> {
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm/preference`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu cấu hình nhạc nền');
    }
    return (await res.json()) as AmbientBgmPreference;
  }

  async uploadAmbientBgmTrack(
    file: File,
    options?: {
      title?: string;
      kind?: AmbientBgmKind;
      durationS?: number | null;
    },
  ): Promise<AmbientBgmTrack> {
    const form = new FormData();
    form.append('file', file);
    if (options?.title?.trim()) {
      form.append('title', options.title.trim());
    }
    if (options?.kind) {
      form.append('kind', options.kind);
    }
    if (options?.durationS != null && Number.isFinite(options.durationS) && options.durationS > 0) {
      form.append('duration_s', String(options.durationS));
    }
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm/upload`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể thêm nhạc nền mới');
    }
    return (await res.json()) as AmbientBgmTrack;
  }

  async updateAmbientBgmTrack(
    trackId: string,
    patch: { title?: string; kind?: AmbientBgmKind },
  ): Promise<AmbientBgmTrack> {
    const encodedId = encodeURIComponent(trackId);
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm/${encodedId}`, {
      method: 'PATCH',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể cập nhật nhạc nền');
    }
    return (await res.json()) as AmbientBgmTrack;
  }

  async deleteAmbientBgmTrack(trackId: string): Promise<void> {
    const encodedId = encodeURIComponent(trackId);
    const res = await fetch(`${this.baseUrl}/api/v1/ambient-bgm/${encodedId}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể xoá nhạc nền');
    }
  }

  getAmbientBgmAudioUrl(trackId: string): string {
    return `${this.baseUrl}/api/v1/ambient-bgm/${encodeURIComponent(trackId)}/audio`;
  }

  async fetchAmbientBgmAudioBlob(trackId: string): Promise<Blob> {
    const res = await fetch(this.getAmbientBgmAudioUrl(trackId), {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể tải tệp âm thanh nhạc nền');
    }
    return res.blob();
  }

  async getUserAddressing(): Promise<UserAddressingProfile> {
    const res = await fetch(`${this.baseUrl}/api/v1/profile/addressing`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể đọc cách xưng hô');
    }
    return (await res.json()) as UserAddressingProfile;
  }

  async updateUserAddressing(
    patch: UserAddressingUpdateRequest,
  ): Promise<UserAddressingProfile> {
    const res = await fetch(`${this.baseUrl}/api/v1/profile/addressing`, {
      method: 'PUT',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      throw await this.buildApiError(res, 'Không thể lưu cách xưng hô');
    }
    return (await res.json()) as UserAddressingProfile;
  }
}
