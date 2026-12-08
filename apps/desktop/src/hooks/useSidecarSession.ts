import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient } from '../lib/apiClient';
import {
  getSidecarConnection,
  getSidecarStatus,
  restartSidecar,
} from '../lib/tauriBridge';
import type {
  CharacterAssetSummary,
  CharacterSummary,
  DialogueHistoryEntry,
  EmotionKey,
  HealthResponse,
  MoodPreset,
  PublicConfigResponse,
  SidecarConnectionInfo,
  SidecarStatus,
  VisualStatePayload,
} from '../lib/types';
import { SidecarWsClient } from '../lib/wsClient';

export const MOOD_PRESETS: Record<EmotionKey, MoodPreset> = {
  neutral: {
    emotion: 'neutral',
    labelVi: 'Bình tĩnh',
    badgeText: 'Bình tĩnh · neutral',
    state: 'idle',
    intensity: 0.5,
    dialogueJa: '「…うん、準備はできてるよ。今日もゆっくり進めよう。」',
    dialogueVi: '“…Ừm, mình sẵn sàng rồi. Hôm nay mình cứ làm từ từ nhé.”',
  },
  shy: {
    emotion: 'shy',
    labelVi: 'Ngại ngùng',
    badgeText: 'Ngại ngùng · blush',
    state: 'speaking',
    intensity: 0.75,
    dialogueJa: '「おかえりなさい… このピンクとダークの色合い、すごく落ち着くね。少しお話しよ？」',
    dialogueVi: '“Chào mừng cậu về nhà… Tông hồng trên nền tối này nhìn êm mắt quá nhỉ. Mình trò chuyện một chút nhé?”',
  },
  happy: {
    emotion: 'happy',
    labelVi: 'Vui vẻ',
    badgeText: 'Vui vẻ · happy',
    state: 'speaking',
    intensity: 0.7,
    dialogueJa: '「えへへ、ちゃんと動いてるね！次はどんなことをしようか？」',
    dialogueVi: '“Hehe, mọi thứ chạy mượt mà rồi này! Tiếp theo tụi mình làm gì đây?”',
  },
  pout: {
    emotion: 'pout',
    labelVi: 'Giận dỗi',
    badgeText: 'Giận dỗi · pout',
    state: 'idle',
    intensity: 0.8,
    dialogueJa: '「むぅ… あまり放っておくと、本当に怒るからね？」',
    dialogueVi: '“Hứm… Cậu mà bỏ mặc mình lâu quá là mình giận thật đấy nhé?”',
  },
};

const DEFAULT_CONVERSATION_ID = 'm0-main-stage-session';

export function resolveCharacterAssetForEmotion(
  character: CharacterSummary | null,
  emotion: EmotionKey,
): CharacterAssetSummary | null {
  if (!character || character.assets.length === 0) {
    return null;
  }

  const direct = character.assets.find(
    (asset) => asset.emotion === emotion && asset.status === 'ready',
  );
  if (direct) {
    return direct;
  }

  const fallbackEmotion = character.fallbacks?.emotion_fallbacks?.[emotion];
  if (fallbackEmotion) {
    const viaFallback = character.assets.find(
      (asset) => asset.emotion === fallbackEmotion && asset.status === 'ready',
    );
    if (viaFallback) {
      return viaFallback;
    }
  }

  return (
    character.assets.find((asset) => asset.asset_id === character.default_asset_id) ??
    character.assets[0] ??
    null
  );
}

export interface UseSidecarSessionResult {
  connection: SidecarConnectionInfo | null;
  sidecarStatus: SidecarStatus;
  health: HealthResponse | null;
  config: PublicConfigResponse | null;
  character: CharacterSummary | null;
  wsConnected: boolean;
  activeEmotion: EmotionKey;
  activePreset: MoodPreset;
  spriteUrl: string | null;
  history: DialogueHistoryEntry[];
  toastMessage: string | null;
  isLoading: boolean;
  selectEmotion: (emotion: EmotionKey) => void;
  notifyPlaceholder: (message: string) => void;
  retryConnect: () => Promise<void>;
}

export function useSidecarSession(): UseSidecarSessionResult {
  const [connection, setConnection] = useState<SidecarConnectionInfo | null>(null);
  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatus>({
    state: 'starting',
    host: null,
    port: null,
    version: null,
    errorMessage: null,
    recentStderr: [],
  });
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [config, setConfig] = useState<PublicConfigResponse | null>(null);
  const [character, setCharacter] = useState<CharacterSummary | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [activeEmotion, setActiveEmotion] = useState<EmotionKey>('shy');
  const [spriteUrl, setSpriteUrl] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [history, setHistory] = useState<DialogueHistoryEntry[]>([
    {
      id: 'init-1',
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      speaker: 'Nakano Miku',
      textJa: MOOD_PRESETS.shy.dialogueJa,
      textVi: MOOD_PRESETS.shy.dialogueVi,
      emotionLabel: MOOD_PRESETS.shy.labelVi,
    },
  ]);

  const wsRef = useRef<SidecarWsClient | null>(null);
  const apiRef = useRef<SidecarApiClient | null>(null);
  const spriteUrlRef = useRef<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notifyPlaceholder = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 3800);
  }, []);

  const hydrateFromConnection = useCallback(
    async (conn: SidecarConnectionInfo) => {
      const api = new SidecarApiClient(conn);
      apiRef.current = api;

      const [healthRes, configRes, charactersRes] = await Promise.all([
        api.getHealth(),
        api.getPublicConfig(),
        api.getCharacters(),
      ]);

      setHealth(healthRes);
      setConfig(configRes);
      const primaryCharacter = charactersRes.characters[0] ?? null;
      setCharacter(primaryCharacter);

      wsRef.current?.disconnect();
      const wsClient = new SidecarWsClient(conn, DEFAULT_CONVERSATION_ID, {
        onConnectionChange: (connected) => {
          setWsConnected(connected);
        },
        onVisualState: (payload) => {
          const nextEmotion = (['neutral', 'shy', 'happy', 'pout'].includes(payload.emotion)
            ? payload.emotion
            : 'neutral') as EmotionKey;
          setActiveEmotion(nextEmotion);
          const preset = MOOD_PRESETS[nextEmotion];
          setHistory((prev) => [
            {
              id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
              timestamp: new Date().toLocaleTimeString('vi-VN', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              }),
              speaker: primaryCharacter?.display_name ?? 'Nakano Miku',
              textJa: preset.dialogueJa,
              textVi: preset.dialogueVi,
              emotionLabel: preset.labelVi,
            },
            ...prev.slice(0, 14),
          ]);
        },
        onErrorEvent: (_code, message) => {
          notifyPlaceholder(`WebSocket: ${message}`);
        },
      });
      wsRef.current = wsClient;
      wsClient.connect();
    },
    [notifyPlaceholder],
  );

  const initializeSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const status = await getSidecarStatus();
      setSidecarStatus(status);

      const conn = await getSidecarConnection();
      setConnection(conn);
      setSidecarStatus((prev) => ({
        ...prev,
        state: 'ready',
        host: conn.host,
        port: conn.port,
        version: conn.version,
        errorMessage: null,
      }));
      await hydrateFromConnection(conn);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể kết nối Python sidecar.';
      const latestStatus = await getSidecarStatus().catch(() => null);
      setSidecarStatus(
        latestStatus && latestStatus.errorMessage
          ? latestStatus
          : {
              state: 'crashed',
              host: null,
              port: null,
              version: null,
              errorMessage: msg,
              recentStderr: [],
            },
      );
    } finally {
      setIsLoading(false);
    }
  }, [hydrateFromConnection]);

  const retryConnect = useCallback(async () => {
    setIsLoading(true);
    try {
      const conn = await restartSidecar();
      setConnection(conn);
      setSidecarStatus({
        state: 'ready',
        host: conn.host,
        port: conn.port,
        version: conn.version,
        errorMessage: null,
        recentStderr: [],
      });
      await hydrateFromConnection(conn);
      notifyPlaceholder('Đã khởi động lại Python sidecar thành công.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Khởi động lại sidecar thất bại.';
      setSidecarStatus((prev) => ({
        ...prev,
        state: 'crashed',
        errorMessage: msg,
      }));
    } finally {
      setIsLoading(false);
    }
  }, [hydrateFromConnection, notifyPlaceholder]);

  useEffect(() => {
    void initializeSession();
    return () => {
      wsRef.current?.disconnect();
      if (spriteUrlRef.current) {
        URL.revokeObjectURL(spriteUrlRef.current);
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [initializeSession]);

  // Fetch authenticated sprite image whenever active character or emotion changes.
  useEffect(() => {
    let cancelled = false;
    const api = apiRef.current;
    if (!api || !character) {
      return;
    }
    const asset = resolveCharacterAssetForEmotion(character, activeEmotion);
    if (!asset) {
      return;
    }

    void api
      .fetchCharacterAssetBlob(character.character_id, asset.asset_id)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        if (spriteUrlRef.current) {
          URL.revokeObjectURL(spriteUrlRef.current);
        }
        spriteUrlRef.current = nextUrl;
        setSpriteUrl(nextUrl);
      })
      .catch(() => {
        // Keep existing sprite or graceful fallback if asset fetch fails transiently
      });

    return () => {
      cancelled = true;
    };
  }, [character, activeEmotion]);

  const selectEmotion = useCallback(
    (emotion: EmotionKey) => {
      const preset = MOOD_PRESETS[emotion];
      const targetCharacterId = character?.character_id ?? 'miku_nakano';
      const resolvedAsset = resolveCharacterAssetForEmotion(character, emotion);
      const payload: VisualStatePayload = {
        character_id: targetCharacterId,
        state: preset.state,
        emotion: preset.emotion,
        intensity: preset.intensity,
        scene: 'default',
        asset_id: resolvedAsset?.asset_id ?? character?.default_asset_id ?? 'miku_core_idle_neutral',
        effects: [],
        transition_ms: 250,
      };

      const sent = wsRef.current?.sendVisualState(payload) ?? false;
      if (!sent) {
        // Fallback local preview only if WS is disconnected (e.g. offline shell inspection)
        setActiveEmotion(emotion);
        notifyPlaceholder('Chưa kết nối SessionHub WebSocket — đang hiển thị trạng thái cục bộ.');
      }
    },
    [character, notifyPlaceholder],
  );

  const activePreset = useMemo(() => MOOD_PRESETS[activeEmotion], [activeEmotion]);

  return {
    connection,
    sidecarStatus,
    health,
    config,
    character,
    wsConnected,
    activeEmotion,
    activePreset,
    spriteUrl,
    history,
    toastMessage,
    isLoading,
    selectEmotion,
    notifyPlaceholder,
    retryConnect,
  };
}
