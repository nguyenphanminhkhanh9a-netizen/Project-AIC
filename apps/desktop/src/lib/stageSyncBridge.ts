import { emit, listen } from '@tauri-apps/api/event';
import type { EmotionKey, MouthLevel, VnRenderState } from './types';

function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

export interface StageSyncSnapshot {
  conversationId: string;
  characterId: string;
  emotion: EmotionKey;
  assetId: string | null;
  dialogueVi: string;
  subtitleRevision: number;
  transitionMs: number;
  updatedAt: number;
  vnState?: VnRenderState | null;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
}

const STAGE_STATE_SYNC_EVENT = 'stage-state-sync';
const STAGE_SYNC_REQUEST_EVENT = 'stage-sync-request';
const BROADCAST_CHANNEL_NAME = 'project-aic-stage-sync';

type SyncListener = (snapshot: StageSyncSnapshot) => void;
type RequestListener = () => void;

const inMemorySyncListeners = new Set<SyncListener>();
const inMemoryRequestListeners = new Set<RequestListener>();

interface BridgeEnvelope {
  kind: 'state-sync' | 'sync-request';
  snapshot?: StageSyncSnapshot;
}

function getBroadcastChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    return new BroadcastChannel(BROADCAST_CHANNEL_NAME);
  } catch {
    return null;
  }
}

export async function emitStageStateSync(snapshot: StageSyncSnapshot): Promise<void> {
  if (hasTauriRuntime()) {
    try {
      await emit(STAGE_STATE_SYNC_EVENT, snapshot);
    } catch {
      // Ignore transient Tauri event emit errors
    }
  }

  const channel = getBroadcastChannel();
  if (channel) {
    try {
      const payload: BridgeEnvelope = { kind: 'state-sync', snapshot };
      channel.postMessage(payload);
    } finally {
      channel.close();
    }
  }

  inMemorySyncListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Isolate listener errors
    }
  });
}

export async function listenStageStateSync(
  handler: (snapshot: StageSyncSnapshot) => void,
): Promise<() => void> {
  let unlistenTauri: (() => void) | undefined;
  if (hasTauriRuntime()) {
    try {
      unlistenTauri = await listen<StageSyncSnapshot>(STAGE_STATE_SYNC_EVENT, (event) => {
        if (event.payload && typeof event.payload === 'object') {
          handler(event.payload);
        }
      });
    } catch {
      unlistenTauri = undefined;
    }
  }

  const channel = getBroadcastChannel();
  const handleChannelMessage = (event: MessageEvent<BridgeEnvelope>) => {
    if (event.data?.kind === 'state-sync' && event.data.snapshot) {
      handler(event.data.snapshot);
    }
  };
  if (channel) {
    channel.addEventListener('message', handleChannelMessage);
  }

  inMemorySyncListeners.add(handler);

  return () => {
    unlistenTauri?.();
    if (channel) {
      channel.removeEventListener('message', handleChannelMessage);
      channel.close();
    }
    inMemorySyncListeners.delete(handler);
  };
}

export async function emitStageSyncRequest(): Promise<void> {
  if (hasTauriRuntime()) {
    try {
      await emit(STAGE_SYNC_REQUEST_EVENT, { requestedAt: Date.now() });
    } catch {
      // Ignore transient Tauri event emit errors
    }
  }

  const channel = getBroadcastChannel();
  if (channel) {
    try {
      const payload: BridgeEnvelope = { kind: 'sync-request' };
      channel.postMessage(payload);
    } finally {
      channel.close();
    }
  }

  inMemoryRequestListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Isolate listener errors
    }
  });
}

export async function listenStageSyncRequest(handler: () => void): Promise<() => void> {
  let unlistenTauri: (() => void) | undefined;
  if (hasTauriRuntime()) {
    try {
      unlistenTauri = await listen(STAGE_SYNC_REQUEST_EVENT, () => {
        handler();
      });
    } catch {
      unlistenTauri = undefined;
    }
  }

  const channel = getBroadcastChannel();
  const handleChannelMessage = (event: MessageEvent<BridgeEnvelope>) => {
    if (event.data?.kind === 'sync-request') {
      handler();
    }
  };
  if (channel) {
    channel.addEventListener('message', handleChannelMessage);
  }

  inMemoryRequestListeners.add(handler);

  return () => {
    unlistenTauri?.();
    if (channel) {
      channel.removeEventListener('message', handleChannelMessage);
      channel.close();
    }
    inMemoryRequestListeners.delete(handler);
  };
}
