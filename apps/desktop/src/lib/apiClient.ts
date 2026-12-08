import type {
  CharactersListResponse,
  HealthResponse,
  PublicConfigResponse,
  SidecarConnectionInfo,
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
}
