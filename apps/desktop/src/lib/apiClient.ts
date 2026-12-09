import type {
  AutoDiscoverAssetRequest,
  CharactersListResponse,
  ConversationMessagesResponse,
  ConversationsListResponse,
  ConversationSummary,
  CustomAssetImportResponse,
  DeleteCustomAssetResponse,
  EmotionKey,
  HealthResponse,
  ProviderProfilePublic,
  ProviderProfilesResponse,
  ProviderTestResponse,
  PublicConfigResponse,
  SidecarConnectionInfo,
  UpsertProviderProfileRequest,
  VoiceTurnResponse,
} from './types';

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

  private async extractErrorMessage(res: Response, fallback: string): Promise<string> {
    try {
      const data = (await res.json()) as { detail?: { message?: string } | string };
      if (typeof data?.detail === 'string') {
        return data.detail;
      }
      if (data?.detail && typeof data.detail.message === 'string') {
        return data.detail.message;
      }
    } catch {
      // Ignore JSON parse failure and fall back to status text
    }
    return `${fallback} (HTTP ${res.status})`;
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

  async getConversations(): Promise<ConversationsListResponse> {
    const res = await fetch(`${this.baseUrl}/api/v1/conversations`, {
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
  ): Promise<CustomAssetImportResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const formData = new FormData();
    formData.append('file', file);
    formData.append('emotion', emotion);
    formData.append('remove_background', removeBackground ? 'true' : 'false');
    if (conversationId) {
      formData.append('conversation_id', conversationId);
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

  async deleteCustomCharacterAsset(
    characterId: string,
    assetId: string,
  ): Promise<DeleteCustomAssetResponse> {
    const encodedChar = encodeURIComponent(characterId);
    const encodedAsset = encodeURIComponent(assetId);
    const res = await fetch(
      `${this.baseUrl}/api/v1/characters/${encodedChar}/assets/custom/${encodedAsset}`,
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
}
