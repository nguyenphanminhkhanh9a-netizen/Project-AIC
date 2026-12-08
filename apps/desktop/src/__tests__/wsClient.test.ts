import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidecarConnectionInfo } from '../lib/types';
import { SidecarWsClient } from '../lib/wsClient';

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.(new Event('close') as CloseEvent);
  }

  emitOpen(): void {
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

const CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 55555,
  sessionToken: 'ws-secret-token-xyz',
  version: '0.5.0',
};

describe('SidecarWsClient', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('authenticates via first-frame auth without token in URL and dispatches visual.state', () => {
    const onReady = vi.fn();
    const onVisualState = vi.fn();
    const onConnectionChange = vi.fn();

    const client = new SidecarWsClient(CONNECTION, 'conv-1', {
      onReady,
      onVisualState,
      onConnectionChange,
    });
    client.connect();

    const socket = MockWebSocket.instances[0];
    expect(socket.url).toBe('ws://127.0.0.1:55555/api/v1/ws/conversations/conv-1');
    expect(socket.url).not.toContain(CONNECTION.sessionToken);

    socket.emitOpen();
    expect(socket.sentFrames).toHaveLength(1);
    expect(JSON.parse(socket.sentFrames[0])).toEqual({
      type: 'auth',
      token: CONNECTION.sessionToken,
      conversation_id: 'conv-1',
    });

    socket.emitMessage({
      schema_version: '1.0',
      event_id: 'evt-1',
      timestamp: '2026-12-08T00:00:00Z',
      conversation_id: 'conv-1',
      turn_id: null,
      type: 'session.ready',
      payload: { status: 'ready', active_windows: 1 },
    });

    expect(onConnectionChange).toHaveBeenCalledWith(true);
    expect(onReady).toHaveBeenCalledTimes(1);

    const sent = client.sendVisualState({
      character_id: 'miku_nakano',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      scene: 'default',
      asset_id: 'miku_core_happy',
      effects: [],
      transition_ms: 250,
    });
    expect(sent).toBe(true);
    expect(socket.sentFrames).toHaveLength(2);
    const outbound = JSON.parse(socket.sentFrames[1]);
    expect(outbound.type).toBe('visual.state');
    expect(outbound.conversation_id).toBe('conv-1');
    expect(outbound.payload.emotion).toBe('happy');

    socket.emitMessage(outbound);
    expect(onVisualState).toHaveBeenCalledTimes(1);
    expect(onVisualState.mock.calls[0][0].emotion).toBe('happy');
  });

  it('surfaces structured server error events', () => {
    const onErrorEvent = vi.fn();
    const client = new SidecarWsClient(CONNECTION, 'conv-2', { onErrorEvent });
    client.connect();

    const socket = MockWebSocket.instances[0];
    socket.emitMessage({
      schema_version: '1.0',
      event_id: 'evt-err',
      timestamp: '2026-12-08T00:00:00Z',
      conversation_id: 'conv-2',
      turn_id: null,
      type: 'error',
      payload: { code: 'invalid_visual_state', message: 'Bad intensity' },
    });

    expect(onErrorEvent).toHaveBeenCalledWith('invalid_visual_state', 'Bad intensity');
  });
});
