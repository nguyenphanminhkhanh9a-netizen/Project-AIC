import type {
  AssistantResponsePayload,
  AssistantThinkingPayload,
  CharacterSingingPayload,
  CharacterSingingStopPayload,
  EventEnvelope,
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
  onCharacterSinging?: (payload: CharacterSingingPayload, envelope: EventEnvelope) => void;
  onCharacterSingingStop?: (payload: CharacterSingingStopPayload, envelope: EventEnvelope) => void;
  onTtsAudioChunk?: (payload: TtsAudioChunkPayload, envelope: EventEnvelope) => void;
  onTtsAudioCompleted?: (payload: TtsAudioCompletedPayload, envelope: EventEnvelope) => void;
  onTurnCompleted?: (payload: TurnCompletedPayload, envelope: EventEnvelope) => void;
  onPong?: (envelope: EventEnvelope) => void;
  onErrorEvent?: (code: string, message: string, nonFatal?: boolean) => void;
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
        case 'character.singing':
          this.callbacks.onCharacterSinging?.(
            envelope.payload as unknown as CharacterSingingPayload,
            envelope,
          );
          break;
        case 'character.singing.stop':
          this.callbacks.onCharacterSingingStop?.(
            envelope.payload as unknown as CharacterSingingStopPayload,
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
    if (this.ws) {
      this.ws.close(1000, 'Main window closing');
      this.ws = null;
    }
  }
}
