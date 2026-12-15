import type {
  ActiveCharacterResponse,
  AutoBootstrapAssetsResponse,
  AutoDiscoverAssetRequest,
  CharacterJournalResponse,
  CharactersListResponse,
  CharacterSummary,
  ConversationMessagesResponse,
  ConversationsListResponse,
  ConversationSummary,
  CreateMemoryRequest,
  CreateReminderRequest,
  CustomAssetImportResponse,
  CustomAssetSlot,
  DeleteCustomAssetResponse,
  DeleteMemoryResponse,
  DeleteReminderResponse,
  EmotionKey,
  GptSovitsServerStatus,
  HealthResponse,
  M4MemoryStatus,
  M4MemoryType,
  MemoriesListResponse,
  MemoryChangelogResponse,
  MemoryExportResponse,
  MemoryPublic,
  OnnxCatalogResponse,
  OnnxInstallStatus,
  OnnxVoicePackInspection,
  PreviewGptSovitsVoiceRequest,
  PreviewOnnxVoiceRequest,
  ProactiveDecisionKind,
  ProactiveEvaluateResponse,
  ProactiveEventsListResponse,
  ProactiveSettingsPublic,
  ProactiveTriggerKind,
  ProviderProfilePublic,
  ResetDiscoveryHistoryResponse,
  RotationSettingsResponse,
  StartGptSovitsServerRequest,
  UndoCustomAssetResponse,
  UpdateRotationSettingsRequest,
  VoicePackInspectionResult,
  ProviderProfilesResponse,
  ProviderTestResponse,
  PublicConfigResponse,
  RelationshipProfilePublic,
  ReminderPublic,
  RemindersListResponse,
  ReminderStatus,
  RotateVariantsResponse,
  SetVnOutfitRequest,
  SidecarConnectionInfo,
  UpdateMemoryRequest,
  UpdateProactiveSettingsRequest,
  UpdateReminderRequest,
  UpsertProviderProfileRequest,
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
        const errorCode = typeof data.detail.error === 'string' ? data.detail.error : null;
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
  ): Promise<VoiceTurnResponse> {
    const encodedId = encodeURIComponent(conversationId);
    const formData = new FormData();
    formData.append('audio', audioBlob, 'utterance.webm');
    formData.append('character_id', characterId);
    formData.append('duration_ms', String(Math.max(0, Math.round(durationMs))));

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

  async importCharacterAsset(
    characterId: string,
    file: File,
    emotion: EmotionKey,
    removeBackground = true,
    conversationId?: string,
    slot?: CustomAssetSlot,
  ): Promise<CustomAssetImportResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const formData = new FormData();
    formData.append('file', file);
    formData.append('emotion', emotion);
    formData.append('remove_background', removeBackground ? 'true' : 'false');
    if (conversationId) {
      formData.append('conversation_id', conversationId);
    }
    if (slot) {
      formData.append('slot', slot);
    }

    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/assets/import`, {
      method: 'POST',
      headers: {
        'X-AIC-Session-Token': this.sessionToken,
        Accept: 'application/json',
      },
      body: formData,
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể nạp & tách nền ảnh anime'));
    }
    return (await res.json()) as CustomAssetImportResponse;
  }

  async autoDiscoverCharacterAsset(
    characterId: string,
    payload: AutoDiscoverAssetRequest,
  ): Promise<CustomAssetImportResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(`${this.baseUrl}/api/v1/characters/${encodedChar}/assets/auto-discover`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tự tìm ảnh biểu cảm'));
    }
    return (await res.json()) as CustomAssetImportResponse;
  }

  async autoBootstrapCharacterAssets(
    characterId: string,
    options?: {
      removeBackground?: boolean;
      conversationId?: string;
    },
  ): Promise<AutoBootstrapAssetsResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/auto-bootstrap`,
      {
        method: 'POST',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          remove_background: options?.removeBackground ?? true,
          ...(options?.conversationId ? { conversation_id: options.conversationId } : {}),
        }),
      },
    );
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể tự động nạp ảnh biểu cảm'),
      );
    }
    return (await res.json()) as AutoBootstrapAssetsResponse;
  }

  async rotateCharacterVariants(
    characterId: string,
    options?: {
      maxAgeHours?: number;
      removeBackground?: boolean;
      conversationId?: string;
    },
  ): Promise<RotateVariantsResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/rotate-variants`,
      {
        method: 'POST',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          max_age_hours: options?.maxAgeHours ?? 24.0,
          remove_background: options?.removeBackground ?? true,
          ...(options?.conversationId ? { conversation_id: options.conversationId } : {}),
        }),
      },
    );
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể làm mới biến thể biểu cảm'),
      );
    }
    return (await res.json()) as RotateVariantsResponse;
  }

  async deleteCustomCharacterAsset(
    characterId: string,
    assetId: string,
    options?: {
      autoRefill?: boolean;
      removeBackground?: boolean;
      conversationId?: string | null;
    },
  ): Promise<DeleteCustomAssetResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedAsset = encodeURIComponent(assetId);
    const params = new URLSearchParams();
    if (options?.autoRefill) {
      params.set('auto_refill', 'true');
    }
    if (typeof options?.removeBackground === 'boolean') {
      params.set('remove_background', options.removeBackground ? 'true' : 'false');
    }
    if (options?.conversationId) {
      params.set('conversation_id', options.conversationId);
    }
    const query = params.toString();
    const suffix = query ? `?${query}` : '';
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/custom/${encodedAsset}${suffix}`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể xóa ảnh custom'));
    }
    return (await res.json()) as DeleteCustomAssetResponse;
  }

  async undoLastCustomAsset(
    characterId: string,
    conversationId?: string | null,
  ): Promise<UndoCustomAssetResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const query = conversationId
      ? `?conversation_id=${encodeURIComponent(conversationId)}`
      : '';
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/custom/undo-last${query}`,
      {
        method: 'POST',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể hoàn tác ảnh trước đó'));
    }
    return (await res.json()) as UndoCustomAssetResponse;
  }

  async resetDiscoveryHistory(characterId: string): Promise<ResetDiscoveryHistoryResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/discovery-history`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể mở lại ảnh đã ẩn'));
    }
    return (await res.json()) as ResetDiscoveryHistoryResponse;
  }

  async updateCharacterRotationSettings(
    characterId: string,
    payload: UpdateRotationSettingsRequest,
  ): Promise<RotationSettingsResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/rotation-settings`,
      {
        method: 'PATCH',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể cập nhật cài đặt tự tìm ảnh mới'),
      );
    }
    return (await res.json()) as RotationSettingsResponse;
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

  async inspectGptSovitsPack(packDir: string): Promise<VoicePackInspectionResult> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/gpt-sovits/inspect-pack`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pack_dir: packDir }),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể quét thư mục gói giọng'));
    }
    return (await res.json()) as VoicePackInspectionResult;
  }

  async getGptSovitsServerStatus(baseUrl?: string): Promise<GptSovitsServerStatus> {
    const params = new URLSearchParams();
    if (baseUrl && baseUrl.trim()) {
      params.set('base_url', baseUrl.trim());
    }
    const qs = params.toString();
    const url = `${this.baseUrl}/api/v1/providers/tts/gpt-sovits/server/status${qs ? `?${qs}` : ''}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        await this.extractErrorMessage(res, 'Không thể kiểm tra trạng thái máy chủ giọng'),
      );
    }
    return (await res.json()) as GptSovitsServerStatus;
  }

  async startGptSovitsServer(
    payload: StartGptSovitsServerRequest,
  ): Promise<GptSovitsServerStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/gpt-sovits/server/start`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể bật máy chủ giọng nói'));
    }
    return (await res.json()) as GptSovitsServerStatus;
  }

  async stopGptSovitsServer(port?: number): Promise<GptSovitsServerStatus> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/gpt-sovits/server/stop`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(port !== undefined ? { port } : {}),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tắt máy chủ giọng nói'));
    }
    return (await res.json()) as GptSovitsServerStatus;
  }

  async previewGptSovitsVoice(payload: PreviewGptSovitsVoiceRequest): Promise<Blob> {
    const res = await fetch(`${this.baseUrl}/api/v1/providers/tts/gpt-sovits/preview`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.extractErrorMessage(res, 'Không thể tạo đoạn nghe thử giọng nói'));
    }
    return res.blob();
  }

  async inspectOnnxVoicePack(
    characterId: string,
    voicePackDir?: string | null,
  ): Promise<OnnxVoicePackInspection> {
    const params = new URLSearchParams({ character_id: characterId });
    if (voicePackDir && voicePackDir.trim()) {
      params.set('voice_pack_dir', voicePackDir.trim());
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
}
