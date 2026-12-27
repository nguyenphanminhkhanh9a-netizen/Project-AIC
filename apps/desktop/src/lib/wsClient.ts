import type {
  AppActionEventPayload,
  AssistantResponsePayload,
  AssistantThinkingPayload,
  EventEnvelope,
  MusicPlayPayload,
  MusicStopPayload,
  ProactiveMessagePayload,
  SidecarConnectionInfo,
  SttFinalPayload,
  SubtitleSegmentPayload,
  TtsAudioChunkPayload,
  TtsAudioCompletedPayload,
  TurnCompletedPayload,
  VisualStatePayload,
} from './types';

export interface SessionWsCallbacks {
  onReady?: (envelope: EventEnvelope) => void;
  onSttFinal?: (payload: SttFinalPayload, envelope: EventEnvelope) => void;
  onAssistantThinking?: (payload: AssistantThinkingPayload, envelope: EventEnvelope) => void;
  onAssistantResponse?: (payload: AssistantResponsePayload, envelope: EventEnvelope) => void;
  onSubtitleSegment?: (payload: SubtitleSegmentPayload, envelope: EventEnvelope) => void;
  onVisualState?: (payload: VisualStatePayload, envelope: EventEnvelope) => void;
  onProactiveMessage?: (payload: ProactiveMessagePayload, envelope: EventEnvelope) => void;
  onMusicPlay?: (payload: MusicPlayPayload, envelope: EventEnvelope) => void;
  onMusicStop?: (payload: MusicStopPayload, envelope: EventEnvelope) => void;
  onAppAction?: (payload: AppActionEventPayload, envelope: EventEnvelope) => void;
  onMemoryUpdated?: (
    payload: { character_id: string; created_count?: number },
    envelope: EventEnvelope,
  ) => void;
  onTtsAudioChunk?: (payload: TtsAudioChunkPayload, envelope: EventEnvelope) => void;
  onTtsAudioCompleted?: (payload: TtsAudioCompletedPayload, envelope: EventEnvelope) => void;
  onTurnCompleted?: (payload: TurnCompletedPayload, envelope: EventEnvelope) => void;
  onPong?: (envelope: EventEnvelope) => void;
  onErrorEvent?: (code: string, message: string, nonFatal?: boolean) => void;
  onConnectionChange?: (connected: boolean) => void;
}

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 12000];

export class SidecarWsClient {
  private ws: WebSocket | null = null;
  private readonly url: string;
  private readonly sessionToken: string;
  private readonly conversationId: string;
  private readonly callbacks: SessionWsCallbacks;
  private closedByClient = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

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

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.closedByClient ||
      this.reconnectTimer !== null ||
      this.reconnectAttempts >= RECONNECT_DELAYS_MS.length
    ) {
      return;
    }
    const delayMs = RECONNECT_DELAYS_MS[this.reconnectAttempts];
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByClient) {
        this.openSocket();
      }
    }, delayMs);
  }

  connect(): void {
    this.closedByClient = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.openSocket();
  }

  private openSocket(): void {
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      prev.onopen = null;
      prev.onmessage = null;
      prev.onclose = null;
      prev.onerror = null;
      prev.close(1000, 'Reconnecting');
    }
    const socket = new WebSocket(this.url);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) {
        return;
      }
      socket.send(
        JSON.stringify({
          type: 'auth',
          token: this.sessionToken,
          conversation_id: this.conversationId,
        }),
      );
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) {
        return;
      }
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
          this.reconnectAttempts = 0;
          this.callbacks.onConnectionChange?.(true);
          this.callbacks.onReady?.(envelope);
          break;
        case 'stt.final':
          this.callbacks.onSttFinal?.(
            envelope.payload as unknown as SttFinalPayload,
            envelope,
          );
          break;
        case 'assistant.thinking':
          this.callbacks.onAssistantThinking?.(
            envelope.payload as unknown as AssistantThinkingPayload,
            envelope,
          );
          break;
        case 'assistant.response':
          this.callbacks.onAssistantResponse?.(
            envelope.payload as unknown as AssistantResponsePayload,
            envelope,
          );
          break;
        case 'subtitle.segment':
          this.callbacks.onSubtitleSegment?.(
            envelope.payload as unknown as SubtitleSegmentPayload,
            envelope,
          );
          break;
        case 'visual.state':
          this.callbacks.onVisualState?.(
            envelope.payload as unknown as VisualStatePayload,
            envelope,
          );
          break;
        case 'proactive.message':
          this.callbacks.onProactiveMessage?.(
            envelope.payload as unknown as ProactiveMessagePayload,
            envelope,
          );
          break;
        case 'music.play':
          this.callbacks.onMusicPlay?.(
            envelope.payload as unknown as MusicPlayPayload,
            envelope,
          );
          break;
        case 'music.stop':
          this.callbacks.onMusicStop?.(
            envelope.payload as unknown as MusicStopPayload,
            envelope,
          );
          break;
        case 'app.action':
          this.callbacks.onAppAction?.(
            envelope.payload as unknown as AppActionEventPayload,
            envelope,
          );
          break;
        case 'memory.updated':
          this.callbacks.onMemoryUpdated?.(
            envelope.payload as unknown as { character_id: string; created_count?: number },
            envelope,
          );
          break;
        case 'tts.audio.chunk':
          this.callbacks.onTtsAudioChunk?.(
            envelope.payload as unknown as TtsAudioChunkPayload,
            envelope,
          );
          break;
        case 'tts.audio.completed':
          this.callbacks.onTtsAudioCompleted?.(
            envelope.payload as unknown as TtsAudioCompletedPayload,
            envelope,
          );
          break;
        case 'turn.completed':
          this.callbacks.onTurnCompleted?.(
            envelope.payload as unknown as TurnCompletedPayload,
            envelope,
          );
          break;
        case 'server.pong':
          this.callbacks.onPong?.(envelope);
          break;
        case 'error': {
          const code = String(envelope.payload?.code ?? 'ws_error');
          const msg = String(envelope.payload?.message ?? 'Lỗi WebSocket từ backend.');
          if (envelope.payload?.non_fatal !== undefined) {
            this.callbacks.onErrorEvent?.(code, msg, Boolean(envelope.payload.non_fatal));
          } else {
            this.callbacks.onErrorEvent?.(code, msg);
          }
          break;
        }
        default:
          break;
      }
    };

    socket.onclose = (event) => {
      if (this.ws !== socket) {
        return;
      }
      this.ws = null;
      this.callbacks.onConnectionChange?.(false);
      if (
        !this.closedByClient &&
        event.code !== 1000 &&
        event.code !== 1008 &&
        this.reconnectAttempts < RECONNECT_DELAYS_MS.length
      ) {
        this.scheduleReconnect();
      }
    };

    socket.onerror = () => {
      if (this.ws !== socket) {
        return;
      }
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

  sendUserTextSubmit(text: string, characterId = 'miku_nakano'): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const envelope: EventEnvelope<{ text: string; character_id: string }> = {
      schema_version: '1.0',
      event_id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      conversation_id: this.conversationId,
      turn_id: crypto.randomUUID(),
      type: 'user.text.submit',
      payload: {
        text,
        character_id: characterId,
      },
    };
    this.ws.send(JSON.stringify(envelope));
    return true;
  }

  sendUserTurnCancel(turnId: string | null = null): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const envelope: EventEnvelope<{ reason: string }> = {
      schema_version: '1.0',
      event_id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      conversation_id: this.conversationId,
      turn_id: turnId,
      type: 'user.turn.cancel',
      payload: { reason: 'barge_in' },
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
    this.clearReconnectTimer();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close(1000, 'Main window closing');
    }
  }
}
