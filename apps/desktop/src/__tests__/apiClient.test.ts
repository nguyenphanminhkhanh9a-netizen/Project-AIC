import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidecarApiClient } from '../lib/apiClient';
import type { SidecarConnectionInfo } from '../lib/types';

const CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 54321,
  sessionToken: 'ephemeral-test-token-1234',
  version: '0.5.0',
};

describe('SidecarApiClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends X-AIC-Session-Token header without leaking token in URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          version: '0.5.0',
          environment: 'development',
          default_output_language: 'ja-JP',
          default_subtitle_languages: ['ja-JP', 'vi-VN'],
          ai_access_mode: 'byok_direct',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new SidecarApiClient(CONNECTION);
    const config = await client.getPublicConfig();

    expect(config.default_output_language).toBe('ja-JP');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/api/v1/config');
    expect(url).not.toContain(CONNECTION.sessionToken);
    expect((init.headers as Record<string, string>)['X-AIC-Session-Token']).toBe(
      CONNECTION.sessionToken,
    );
  });

  it('fetches authenticated character asset blob without token in query string', async () => {
    const payload = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(payload, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new SidecarApiClient(CONNECTION);
    const blob = await client.fetchCharacterAssetBlob('miku_nakano', 'miku_core_idle_neutral');

    expect(blob.size).toBe(4);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://127.0.0.1:54321/api/v1/characters/miku_nakano/assets/miku_core_idle_neutral',
    );
    expect(url).not.toContain(CONNECTION.sessionToken);
    expect((init.headers as Record<string, string>)['X-AIC-Session-Token']).toBe(
      CONNECTION.sessionToken,
    );
  });

  it('throws readable error on non-2xx responses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 })));
    const client = new SidecarApiClient(CONNECTION);
    await expect(client.getCharacters()).rejects.toThrow('Characters fetch failed with status 401');
  });
});
