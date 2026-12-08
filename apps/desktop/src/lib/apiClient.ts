import type {
  CharactersListResponse,
  HealthResponse,
  ProviderProfilePublic,
  ProviderProfilesResponse,
  ProviderTestResponse,
  PublicConfigResponse,
  SidecarConnectionInfo,
  UpsertProviderProfileRequest,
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
}
