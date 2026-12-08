import type {
  EventEnvelope,
  SidecarConnectionInfo,
  VisualStatePayload,
} from './types';

export interface SessionWsCallbacks {
  onReady?: (envelope: EventEnvelope) => void;
  onVisualState?: (payload: VisualStatePayload, envelope: EventEnvelope) => void;
  onPong?: (envelope: EventEnvelope) => void;
  onErrorEvent?: (code: string, message: string) => void;
  onConnectionChange?: (connected: boolean) => void;
}

export class SidecarWsClient {
  private ws: WebSocket | null = null;
  private readonly url: string;
  private readonly sessionToken: string;
  private readonly conversationId: string;
  private readonly callbacks: SessionWsCallbacks;
  private closedByClient = false;

  constructor(
    connection: SidecarConnectionInfo,
    conversationId: string,
    callbacks: SessionWsCallbacks,
  ) {
    // Never pass sessionToken in query string — authenticate via first-frame handshake.
    this.url = `ws://${connection.host}:${connection.port}/api/v1/ws/conversations/${encodeURIComponent(conversationId)}`;
    this.sessionToken = connection.sessionToken;
    this.conversationId = conversationId;
    this.callbacks = callbacks;
  }

  connect(): void {
    this.closedByClient = false;
    const socket = new WebSocket(this.url);
    this.ws = socket;

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          type: 'auth',
          token: this.sessionToken,
          conversation_id: this.conversationId,
        }),
      );
    };

    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') {
        return;
      }
      let envelope: EventEnvelope;
      try {
        envelope = JSON.parse(event.data) as EventEnvelope;
      } catch {
        this.callbacks.onErrorEvent?.('invalid_json', 'Nhận frame JSON không hợp lệ từ SessionHub.');
        return;
      }

      switch (envelope.type) {
        case 'session.ready':
          this.callbacks.onConnectionChange?.(true);
          this.callbacks.onReady?.(envelope);
          break;
        case 'visual.state':
          this.callbacks.onVisualState?.(
            envelope.payload as unknown as VisualStatePayload,
            envelope,
          );
          break;
        case 'server.pong':
          this.callbacks.onPong?.(envelope);
          break;
        case 'error': {
          const code = String(envelope.payload?.code ?? 'ws_error');
          const msg = String(envelope.payload?.message ?? 'Lỗi WebSocket từ backend.');
          this.callbacks.onErrorEvent?.(code, msg);
          break;
        }
        default:
          break;
      }
    };

    socket.onclose = () => {
      this.callbacks.onConnectionChange?.(false);
      if (!this.closedByClient) {
        this.ws = null;
      }
    };

    socket.onerror = () => {
      this.callbacks.onConnectionChange?.(false);
    };
  }

  sendVisualState(payload: VisualStatePayload): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const envelope: EventEnvelope<VisualStatePayload> = {
      schema_version: '1.0',
      event_id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      conversation_id: this.conversationId,
      turn_id: null,
      type: 'visual.state',
      payload,
    };
    this.ws.send(JSON.stringify(envelope));
    return true;
  }

  sendPing(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const envelope: EventEnvelope = {
      schema_version: '1.0',
      event_id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      conversation_id: this.conversationId,
      turn_id: null,
      type: 'client.ping',
      payload: { source: 'main_window' },
    };
    this.ws.send(JSON.stringify(envelope));
    return true;
  }

  disconnect(): void {
    this.closedByClient = true;
    if (this.ws) {
      this.ws.close(1000, 'Main window closing');
      this.ws = null;
    }
  }
}
