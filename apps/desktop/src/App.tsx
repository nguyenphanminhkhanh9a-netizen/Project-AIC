import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BlueHourRightPanel } from './components/BlueHourRightPanel';
import { CharactersPanel, type OnnxVoicePackStatus } from './components/CharactersPanel';
import {
  FloatingToastBanner,
  ToastProvider,
  ToastViewport,
} from './components/FloatingToast';
import { CompanionStage } from './components/CompanionStage';
import { FloatingLeftDock } from './components/FloatingLeftDock';
import { FramelessTitlebar } from './components/FramelessTitlebar';
import { IconAlert, IconChatBubble, IconX } from './components/Icons';
import { MemoryPanel } from './components/MemoryPanel';
import { MessengerChatPanel } from './components/MessengerChatPanel';
import { MusicPanel } from './components/MusicPanel';
import { ProviderSettingsPanel, type SettingsSubTabId } from './components/ProviderSettingsPanel';
import { ScenesPanel } from './components/ScenesPanel';
import { SidecarStatusBanner } from './components/SidecarStatusBanner';
import { AddressingSetupModal } from './components/AddressingSetupModal';
import { SoulEngineSetupModal } from './components/SoulEngineSetupModal';
import { StageSubtitleStrip } from './components/StageSubtitleStrip';
import { StartupBootCurtain } from './components/StartupBootCurtain';
import { TopGlassHeader } from './components/TopGlassHeader';
import { useAppUpdater } from './hooks/useAppUpdater';
import { useAmbientBgm } from './hooks/useAmbientBgm';
import { useAudioOutputRoute } from './hooks/useAudioOutputRoute';
import { useCustomScenes } from './hooks/useCustomScenes';
import { useHandsFreeVoice } from './hooks/useHandsFreeVoice';
import { useMemories } from './hooks/useMemories';
import { useProactive } from './hooks/useProactive';
import { useProviderSettings } from './hooks/useProviderSettings';
import { useSidecarSession } from './hooks/useSidecarSession';
import { useUserAddressing } from './hooks/useUserAddressing';
import { pickDynamicGreeting } from './lib/greetings';
import {
  DIALOGUE_FONT_CSS_MAP,
  readDialogueFont,
  readStageDialogueStyle,
  writeDialogueFont,
  writeStageDialogueStyle,
  type DialogueFontId,
  type StageDialogueStyle,
} from './lib/stageAppearance';
import {
  BOOT_VARIANT_STORAGE_KEY,
  getBootVariantByIndex,
  getNextBootVariantIndex,
  resolveBootVariantIndex,
} from './lib/bootCurtainRenderer';
import {
  getOverlayState,
  listenOverlayStateChanged,
  resetOverlayGeometry,
  setOverlayAlwaysOnTop,
  setOverlayAutoShow,
  setOverlayClickThrough,
  toggleOverlay,
} from './lib/tauriBridge';
import type {
  AppActionEventPayload,
  DockTabId,
  OverlayState,
  ProactiveMessagePayload,
  ScenePresetId,
} from './lib/types';

export function App() {
  const [activeTab, setActiveTab] = useState<DockTabId>('stage');
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsSubTabId>('brain');
  const [settingsTabNavNonce, setSettingsTabNavNonce] = useState(0);
  const [chatCollapsed, setChatCollapsed] = useState(true);
  const [hasUnreadProactiveCheckin, setHasUnreadProactiveCheckin] = useState(false);
  const activeTabRef = useRef<DockTabId>(activeTab);
  const chatCollapsedRef = useRef<boolean>(chatCollapsed);
  activeTabRef.current = activeTab;
  chatCollapsedRef.current = chatCollapsed;
  const [menuOpen, setMenuOpen] = useState(false);
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(true);
  const [dialogueStyle, setDialogueStyle] = useState<StageDialogueStyle>(() =>
    readStageDialogueStyle(),
  );
  const [dialogueFont, setDialogueFont] = useState<DialogueFontId>(() =>
    readDialogueFont(),
  );
  const handleChangeDialogueStyle = useCallback((nextStyle: StageDialogueStyle) => {
    setDialogueStyle(nextStyle);
    writeStageDialogueStyle(nextStyle);
  }, []);
  const handleChangeDialogueFont = useCallback((nextFont: DialogueFontId) => {
    setDialogueFont(nextFont);
    writeDialogueFont(nextFont);
  }, []);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width: 1180px)').matches;
  });
  const [chatWidthPx, setChatWidthPx] = useState(388);
  const [isResizingChat, setIsResizingChat] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sceneButtonRef = useRef<HTMLButtonElement>(null);
  const [bootDismissed, setBootDismissed] = useState(false);
  const [bootSkipped, setBootSkipped] = useState(false);
  const [bootTimedOut, setBootTimedOut] = useState(false);
  const [bootRetryNonce, setBootRetryNonce] = useState(0);
  const [readyVisualKey, setReadyVisualKey] = useState<string | null>(null);
  const [vnFallbackReady, setVnFallbackReady] = useState(false);
  const [vnSpriteFailed, setVnSpriteFailed] = useState(false);
  const [nullSpriteReady, setNullSpriteReady] = useState(false);
  const [bootVariantIdx] = useState<number>(() => {
    try {
      return resolveBootVariantIndex(
        window.localStorage?.getItem(BOOT_VARIANT_STORAGE_KEY) ?? null,
      );
    } catch {
      return 0;
    }
  });
  const bootVariant = getBootVariantByIndex(bootVariantIdx);
  const persistedBootNextRef = useRef(false);
  useEffect(() => {
    const persistNext = () => {
      if (persistedBootNextRef.current) {
        return;
      }
      persistedBootNextRef.current = true;
      try {
        window.localStorage?.setItem(
          BOOT_VARIANT_STORAGE_KEY,
          String(getNextBootVariantIndex(bootVariantIdx)),
        );
      } catch {
        // ignore storage write errors
      }
    };
    window.addEventListener('pagehide', persistNext);
    window.addEventListener('beforeunload', persistNext);
    return () => {
      window.removeEventListener('pagehide', persistNext);
      window.removeEventListener('beforeunload', persistNext);
    };
  }, [bootVariantIdx]);
  const [backdropScrim, setBackdropScrim] = useState<number>(() => {
    try {
      const saved = window.localStorage?.getItem('aic_backdrop_scrim');
      if (saved !== null && saved.trim() !== '') {
        const parsed = Number(saved);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 0.7) {
          return parsed;
        }
      }
    } catch {
      // ignore storage read errors in restricted environments
    }
    return 0.1;
  });

  const handleBackdropScrimChange = useCallback((nextOpacity: number) => {
    const clamped = Math.max(0, Math.min(0.7, Math.round(nextOpacity * 100) / 100));
    setBackdropScrim(clamped);
    try {
      window.localStorage?.setItem('aic_backdrop_scrim', String(clamped));
    } catch {
      // ignore storage write errors
    }
  }, []);
  const [adaptiveLightingEnabled, setAdaptiveLightingEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage?.getItem('aic_adaptive_lighting');
      if (saved === 'false' || saved === '0') {
        return false;
      }
    } catch {
      // ignore storage read errors in restricted environments
    }
    return true;
  });

  const handleAdaptiveLightingChange = useCallback((enabled: boolean) => {
    setAdaptiveLightingEnabled(enabled);
    try {
      window.localStorage?.setItem('aic_adaptive_lighting', enabled ? 'true' : 'false');
    } catch {
      // ignore storage write errors
    }
  }, []);
  const [overlayState, setOverlayState] = useState<OverlayState>({
    visible: false,
    alwaysOnTop: true,
    clickThrough: false,
  });

  const clampChatWidth = useCallback((rawWidth: number) => {
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const maxW = Math.max(320, Math.min(680, Math.floor(viewportW * 0.56)));
    return Math.max(320, Math.min(maxW, Math.round(rawWidth)));
  }, []);

  const {
    connection,
    conversationId,
    sidecarStatus,
    health,
    config,
    characters,
    activeCharacterId,
    character,
    wsConnected,
    activeEmotion,
    activeScene,
    activeEffects,
    transitionMs,
    activeAssetId,
    activePreset,
    dialogueJa,
    dialogueVi,
    isThinking,
    thinkingLane,
    isSpeakingAudio,
    isMuted,
    lastTurnLatency,
    turnCompletedCount,
    missingKeyError,
    spriteUrl,
    avatarUrl,
    characterAvatarUrls,
    history,
    journalEntries,
    conversations,
    activeProactiveNotice,
    activeMusic,
    musicPlaybackState,
    toastNotice,
    soulEngineDegradedReason,
    isLoading,
    dismissProactiveNotice,
    selectEmotion,
    selectScene,
    hydrateActiveScene,
    applyDynamicGreeting,
    previewAsset,
    refreshCharacters,
    switchCharacter,
    loadAssetThumbnail,
    uploadCharacterAvatar,
    resetCharacterAvatar,
    loadVnAssetBlob,
    configureVnPackPath,
    importVnPackArchive,
    selectVnOutfit,
    cycleVnVariant,
    activeVnState,
    vnRigFailed,
    mouthLevel,
    releaseSpriteUrl,
    sendMessage,
    submitVoiceTurn,
    cancelActiveTurn,
    startNewConversation,
    switchConversation,
    deleteConversation,
    toggleMute,
    setTtsSoftDucked,
    playMusicEntry,
    toggleMusicPause,
    stopMusic,
    setMusicVolume,
    setMusicMicDucked,
    seekMusic,
    playNextMusic,
    playPrevMusic,
    clearMissingKeyError,
    notifyPlaceholder,
    clearToastMessage,
    clearSoulEngineDegraded,
    retryConnect,
    broadcastStageSync,
  } = useSidecarSession({
    enableAudioPlayback: true,
    onAppAction: (payload: AppActionEventPayload) => {
      appActionHandlerRef.current(payload);
    },
    onMemoryUpdated: (payload: { character_id: string; created_count?: number }) => {
      memoryUpdatedHandlerRef.current(payload);
    },
    onProactiveDelivered: (payload: ProactiveMessagePayload) => {
      proactiveDeliveredHandlerRef.current(payload);
    },
    getDynamicGreeting: (charId: string) => dynamicGreetingGetterRef.current(charId),
  });

  const appActionHandlerRef = useRef<(payload: AppActionEventPayload) => void>(() => {});
  const memoryUpdatedHandlerRef = useRef<
    (payload: { character_id: string; created_count?: number }) => void
  >(() => {});
  const proactiveDeliveredHandlerRef = useRef<(payload: ProactiveMessagePayload) => void>(() => {});
  const dynamicGreetingGetterRef = useRef<
    (charId: string) => ReturnType<typeof pickDynamicGreeting> | null
  >(() => null);
  const lastAppliedGreetingSigRef = useRef<string | null>(null);

  const userAddressing = useUserAddressing(connection);
  const appUpdater = useAppUpdater();
  const audioOutput = useAudioOutputRoute();
  const customSceneState = useCustomScenes(connection, {
    onHydratePresetScene: hydrateActiveScene,
  });
  const ambientBgm = useAmbientBgm(connection, {
    activeMusic,
    songbookIsPlaying: musicPlaybackState.isPlaying,
    isSpeakingAudio,
    isMuted,
    onStopSongbook: () => stopMusic(260),
  });
  const { selectCustomScene, persistPresetScene } = customSceneState;
  const [scrollToRemindersNonce, setScrollToRemindersNonce] = useState(0);

  const handleSelectPresetScene = useCallback(
    (preset: ScenePresetId) => {
      selectScene(preset);
      persistPresetScene(preset);
    },
    [selectScene, persistPresetScene],
  );

  const handleSelectCustomScene = useCallback(
    (sceneId: string) => {
      selectCustomScene(sceneId);
    },
    [selectCustomScene],
  );
  const shouldDuckMusicOnMicRef = useRef(audioOutput.shouldDuckMusicOnMic);
  const userSpeechActiveRef = useRef(false);
  shouldDuckMusicOnMicRef.current = audioOutput.shouldDuckMusicOnMic;

  const handleUserSpeechActiveChange = useCallback(
    (active: boolean) => {
      userSpeechActiveRef.current = active;
      const shouldDuck = active && shouldDuckMusicOnMicRef.current;
      setMusicMicDucked(shouldDuck);
      ambientBgm.setMicDucked(shouldDuck);
    },
    [ambientBgm, setMusicMicDucked],
  );

  useEffect(() => {
    const shouldDuck = userSpeechActiveRef.current && audioOutput.shouldDuckMusicOnMic;
    setMusicMicDucked(shouldDuck);
    ambientBgm.setMicDucked(shouldDuck);
  }, [ambientBgm, audioOutput.shouldDuckMusicOnMic, setMusicMicDucked]);

  const {
    handsFreeEnabled,
    isTrackMuted,
    voiceState,
    micLevel,
    voiceError,
    toggleHandsFree,
  } = useHandsFreeVoice({
    isSpeakingAudio,
    isThinking,
    isMusicPlaying: musicPlaybackState.isPlaying || ambientBgm.isPlaying,
    effectiveOutputRoute: audioOutput.effectiveOutputRoute,
    smartBargeInEnabled: audioOutput.preferences.smartBargeInEnabled,
    echoGuardEnabled: !audioOutput.preferences.smartBargeInEnabled,
    autoStart: false,
    autoStartReady: !isLoading && wsConnected,
    sidecarConnection: connection,
    onBargeIn: cancelActiveTurn,
    onUtteranceReady: submitVoiceTurn,
    onUserSpeechActiveChange: handleUserSpeechActiveChange,
    onTtsSoftDuckChange: setTtsSoftDucked,
  });

  const currentCharacterId = character?.character_id ?? activeCharacterId;
  const providerSettings = useProviderSettings(connection);
  const lastFailoverToastKeyRef = useRef<string | null>(null);
  const memoryState = useMemories(connection, currentCharacterId);
  const { refresh: refreshMemories } = memoryState;
  const proactiveState = useProactive(connection, currentCharacterId);
  const { refresh: refreshProactive } = proactiveState;
  memoryUpdatedHandlerRef.current = (payload: { character_id: string; created_count?: number }) => {
    if (!payload.character_id || payload.character_id === currentCharacterId) {
      void refreshMemories();
    }
  };
  useEffect(() => {
    if (activeTab === 'memory') {
      void refreshMemories();
    }
  }, [activeTab, refreshMemories]);
  proactiveDeliveredHandlerRef.current = (payload: ProactiveMessagePayload) => {
    void refreshProactive();
    if (
      payload.trigger_type !== 'reminder' &&
      (chatCollapsedRef.current || activeTabRef.current !== 'stage')
    ) {
      setHasUnreadProactiveCheckin(true);
    }
  };

  useEffect(() => {
    if ((activeTab === 'stage' && !chatCollapsed) || isThinking) {
      setHasUnreadProactiveCheckin(false);
    }
  }, [activeTab, chatCollapsed, isThinking]);

  dynamicGreetingGetterRef.current = (charId: string) => {
    if (!userAddressing.hasLoadedFromBackend) {
      return null;
    }
    return pickDynamicGreeting(userAddressing.profile, { characterId: charId });
  };

  const handleOpenRemindersSection = useCallback(() => {
    setSettingsInitialTab('proactive');
    setSettingsTabNavNonce((n) => n + 1);
    setScrollToRemindersNonce((n) => n + 1);
    setActiveTab('settings');
    setMenuOpen(!isCompactViewport);
  }, [isCompactViewport]);

  appActionHandlerRef.current = (payload: AppActionEventPayload) => {
    if (payload.action === 'scene.switch') {
      hydrateActiveScene(payload.preset_scene);
      customSceneState.syncCustomSceneFromServer(payload.custom_scene_id ?? null);
      notifyPlaceholder('Đã đổi khung cảnh');
      return;
    }
    if (payload.action === 'outfit.switch') {
      void refreshCharacters();
      notifyPlaceholder('Đã đổi trang phục');
      return;
    }
    if (payload.action === 'music.volume') {
      setMusicVolume(payload.volume);
      notifyPlaceholder('Đã chỉnh âm lượng nhạc');
      return;
    }
    if (payload.action === 'bgm.set') {
      ambientBgm.applyRemoteAction(payload);
      notifyPlaceholder('Đã đổi nhạc nền');
      return;
    }
    if (payload.action === 'bgm.stop') {
      ambientBgm.applyRemoteAction(payload);
      notifyPlaceholder('Đã tắt nhạc nền');
      return;
    }
    if (payload.action === 'bgm.volume') {
      ambientBgm.applyRemoteAction(payload);
      notifyPlaceholder('Đã chỉnh âm lượng nhạc nền');
      return;
    }
    if (payload.action === 'profile.update_addressing') {
      userAddressing.applyRemoteProfile(payload.profile);
      notifyPlaceholder('Đã đổi cách xưng hô');
      return;
    }
    if (payload.action === 'reminder.create') {
      void refreshProactive();
      notifyPlaceholder({
        title: 'Đã tạo nhắc nhở',
        subtitle: payload.reminder?.title || undefined,
        variant: 'info',
        onClick: handleOpenRemindersSection,
      });
      return;
    }
    if (payload.action === 'reminder.update') {
      void refreshProactive();
      notifyPlaceholder({
        title: 'Đã cập nhật lời nhắc',
        subtitle: payload.reminder?.title || undefined,
        variant: 'info',
        onClick: handleOpenRemindersSection,
      });
      return;
    }
    if (payload.action === 'reminder.delete') {
      void refreshProactive();
      notifyPlaceholder({
        title:
          payload.deleted_count > 1
            ? `Đã xoá ${payload.deleted_count} lời nhắc`
            : 'Đã xoá lời nhắc',
        variant: 'info',
        onClick: handleOpenRemindersSection,
      });
      return;
    }
    if (payload.action === 'memory.create') {
      void refreshMemories();
      const rawContent = payload.memory?.content?.trim() ?? '';
      notifyPlaceholder({
        title: 'Đã ghi nhớ',
        subtitle: rawContent.length > 80 ? `${rawContent.slice(0, 79)}…` : rawContent || undefined,
        variant: 'info',
        onClick: () => {
          setActiveTab('memory');
          setMenuOpen(!isCompactViewport);
        },
      });
      return;
    }
    if (payload.action === 'memory.update') {
      void refreshMemories();
      const rawContent = payload.memory?.content?.trim() ?? '';
      notifyPlaceholder({
        title: 'Đã cập nhật ký ức',
        subtitle: rawContent.length > 80 ? `${rawContent.slice(0, 79)}…` : rawContent || undefined,
        variant: 'info',
        onClick: () => {
          setActiveTab('memory');
          setMenuOpen(!isCompactViewport);
        },
      });
      return;
    }
    if (payload.action === 'memory.delete') {
      void refreshMemories();
      const rawContent = payload.memory?.content?.trim() ?? '';
      notifyPlaceholder({
        title: 'Đã quên ký ức',
        subtitle: rawContent.length > 80 ? `${rawContent.slice(0, 79)}…` : rawContent || undefined,
        variant: 'info',
        onClick: () => {
          setActiveTab('memory');
          setMenuOpen(!isCompactViewport);
        },
      });
      return;
    }
    if (payload.action === 'llm.failover') {
      providerSettings.clearFeedback();
      if (
        payload.reason_code === 'model_not_found' &&
        payload.from_provider === payload.to_provider
      ) {
        void providerSettings.refresh();
      }
      const toastKey = `${payload.from_provider}:${payload.from_model}->${payload.to_provider}:${payload.to_model}:${payload.reason_code}`;
      if (lastFailoverToastKeyRef.current === toastKey) {
        return;
      }
      lastFailoverToastKeyRef.current = toastKey;
      const reasonLabel =
        payload.reason_code === 'quota_exceeded'
          ? 'hết hạn mức'
          : payload.reason_code === 'model_not_found'
            ? 'mô hình không còn khả dụng'
            : 'lỗi kết nối';
      const providerLabel =
        payload.to_provider === 'groq'
          ? 'Groq'
          : payload.to_provider === 'gemini'
            ? 'Gemini'
            : payload.to_provider === 'openrouter'
              ? 'OpenRouter'
              : payload.to_provider === 'ollama'
                ? 'Ollama'
                : payload.to_provider;
      notifyPlaceholder({
        title: 'Đã tự đổi mô hình',
        subtitle: `Đang dùng ${providerLabel} · ${payload.to_model} (${reasonLabel})`,
        variant: 'info',
        onClick: () => {
          providerSettings.clearFeedback();
          setSettingsInitialTab('brain');
          setSettingsTabNavNonce((n) => n + 1);
          setActiveTab('settings');
          setMenuOpen(!isCompactViewport);
        },
      });
    }
  };

  useEffect(() => {
    if (isLoading || !userAddressing.hasLoadedFromBackend) {
      return;
    }
    const sig = `${currentCharacterId}|${userAddressing.profile.user_name}|${userAddressing.profile.user_pronoun}|${userAddressing.profile.assistant_pronoun}`;
    if (lastAppliedGreetingSigRef.current === sig) {
      return;
    }
    lastAppliedGreetingSigRef.current = sig;
    const g = pickDynamicGreeting(userAddressing.profile, {
      characterId: currentCharacterId,
    });
    applyDynamicGreeting(g);
  }, [
    applyDynamicGreeting,
    currentCharacterId,
    isLoading,
    userAddressing.hasLoadedFromBackend,
    userAddressing.profile,
  ]);

  const handleStageVisualReady = useCallback((key: string) => {
    setReadyVisualKey(key);
  }, []);

  const sidecarReady = sidecarStatus.state === 'ready' && health !== null;
  const dataHydrated =
    sidecarReady &&
    !isLoading &&
    (character !== null || characters.length > 0) &&
    !memoryState.isLoading;

  useEffect(() => {
    if (bootDismissed || !dataHydrated || character?.render_mode !== 'vn_layered' || activeVnState !== null) {
      setVnFallbackReady(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setVnFallbackReady(true);
    }, 3000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeVnState, bootDismissed, character?.render_mode, dataHydrated]);

  const expectedVnKey =
    character?.render_mode === 'vn_layered' && activeVnState
      ? `${currentCharacterId}:${activeVnState.outfit_id}:${activeVnState.pose_id}:${activeVnState.body_path}`
      : null;

  useEffect(() => {
    setVnSpriteFailed(false);
  }, [currentCharacterId, expectedVnKey]);

  const vnFallbackAllowed = vnRigFailed || vnSpriteFailed || vnFallbackReady;

  useEffect(() => {
    if (
      bootDismissed ||
      !dataHydrated ||
      (character?.render_mode === 'vn_layered' && !vnFallbackAllowed) ||
      spriteUrl !== null
    ) {
      setNullSpriteReady(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setNullSpriteReady(true);
    }, 200);
    return () => {
      window.clearTimeout(timer);
    };
  }, [bootDismissed, character?.render_mode, dataHydrated, spriteUrl, vnFallbackAllowed]);

  const visualReady = dataHydrated
    ? character?.render_mode === 'vn_layered'
      ? expectedVnKey && !vnSpriteFailed
        ? readyVisualKey === expectedVnKey
        : vnFallbackAllowed && (spriteUrl ? readyVisualKey === spriteUrl : nullSpriteReady)
      : spriteUrl
        ? readyVisualKey === spriteUrl
        : nullSpriteReady
    : false;

  const bootReady = bootSkipped || (sidecarReady && dataHydrated && visualReady);
  const bootStep: 1 | 2 | 3 = !sidecarReady ? 1 : !dataHydrated ? 2 : 3;
  const bootHasError =
    !isLoading && (sidecarStatus.state === 'crashed' || sidecarStatus.state === 'stopped');

  useEffect(() => {
    if (bootDismissed || bootReady) {
      setBootTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setBootTimedOut(true);
    }, 15_000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [bootDismissed, bootReady, bootRetryNonce]);

  useEffect(() => {
    if (turnCompletedCount > 0) {
      void refreshMemories();
    }
  }, [turnCompletedCount, refreshMemories]);

  const activeProactiveEventId = activeProactiveNotice?.event_id ?? null;
  useEffect(() => {
    if (activeProactiveEventId) {
      void refreshProactive();
    }
  }, [activeProactiveEventId, refreshProactive]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getOverlayState()
      .then((state) => {
        setOverlayState(state);
        if (state.visible) {
          broadcastStageSync();
        }
      })
      .catch(() => {});
    void listenOverlayStateChanged((state) => {
      setOverlayState(state);
      if (state.visible) {
        broadcastStageSync();
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [broadcastStageSync]);

  useEffect(() => {
    if (!isResizingChat) {
      return;
    }
    const handlePointerMove = (event: PointerEvent) => {
      const nextWidth = window.innerWidth - event.clientX;
      setChatWidthPx(clampChatWidth(nextWidth));
    };
    const handlePointerUp = () => {
      setIsResizingChat(false);
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [isResizingChat, clampChatWidth]);

  const handleChatResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsResizingChat(true);
  };

  const handleChatResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setChatWidthPx((prev) => clampChatWidth(prev + 24));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setChatWidthPx((prev) => clampChatWidth(prev - 24));
    }
  };

  const handleToggleOverlay = () => {
    void toggleOverlay()
      .then((nextState) => {
        setOverlayState(nextState);
        notifyPlaceholder(
          nextState.visible
            ? { title: 'Đã hiện Sticker trên màn hình.', variant: 'success' }
            : { title: 'Đã ẩn Sticker.', variant: 'info' },
        );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Không thể chuyển trạng thái Sticker.';
        notifyPlaceholder(msg);
      });
  };

  const handleToggleAlwaysOnTop = () => {
    const nextEnabled = !overlayState.alwaysOnTop;
    void setOverlayAlwaysOnTop(nextEnabled)
      .then((nextState) => setOverlayState(nextState))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Không thể cập nhật Ghim trên cùng.';
        notifyPlaceholder(msg);
      });
  };

  const handleToggleClickThrough = () => {
    const nextEnabled = !overlayState.clickThrough;
    void setOverlayClickThrough(nextEnabled)
      .then((nextState) => {
        setOverlayState(nextState);
        notifyPlaceholder(
          nextState.clickThrough
            ? {
                title: 'Đã khoá chạm Sticker.',
                subtitle: 'Có thể mở lại tại menu Sticker hoặc Cài đặt',
                variant: 'info',
              }
            : {
                title: 'Đã mở khoá chạm Sticker.',
                subtitle: 'Bạn có thể kéo thả hoặc chuột phải vào nhân vật',
                variant: 'info',
              },
        );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Không thể cập nhật khoá chạm Sticker.';
        notifyPlaceholder(msg);
      });
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setMenuOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(max-width: 1180px)');
    const update = () => {
      setIsCompactViewport(mq.matches);
      if (mq.matches) {
        setMenuOpen(false);
      }
    };
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    mq.addListener(update);
    return () => mq.removeListener(update);
  }, []);

  const handleSelectTab = useCallback(
    (nextTab: DockTabId) => {
      setActiveTab(nextTab);
      setMenuOpen(nextTab !== 'stage' && !isCompactViewport);
    },
    [isCompactViewport],
  );

  const handleOpenSceneManager = useCallback(() => {
    setRightPanelCollapsed(true);
    handleSelectTab('scenes');
  }, [handleSelectTab]);

  useEffect(() => {
    if (activeTab !== 'stage' || !chatCollapsed) {
      setRightPanelCollapsed(true);
    }
  }, [activeTab, chatCollapsed]);

  const characterName = character?.display_name ?? 'Nakano Miku';

  const onnxProfile = providerSettings.profiles.find(
    (profile) => profile.capability === 'tts' && profile.provider === 'onnx_sbv2',
  );
  const onnxAssignedCharacterId =
    typeof onnxProfile?.extra_config?.character_id === 'string' &&
    onnxProfile.extra_config.character_id.trim().length > 0
      ? onnxProfile.extra_config.character_id.trim()
      : null;
  const onnxExtra = (onnxProfile?.extra_config as Record<string, unknown> | undefined) ?? {};
  const onnxTtsNotDisabled = onnxExtra.tts_enabled !== false;
  const onnxSoulNotDisabled = onnxExtra.soul_engine_enabled !== false;
  const onnxBertReady = providerSettings.onnxBertStatus?.ready === true;

  const prevBertReadyRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (providerSettings.onnxBertStatus === null) {
      return;
    }
    const currentReady = providerSettings.onnxBertStatus.ready;
    if (prevBertReadyRef.current === false && currentReady) {
      notifyPlaceholder({
        title: 'Đã bật Ngữ điệu tự nhiên — sẵn sàng trò chuyện.',
        variant: 'success',
      });
      clearSoulEngineDegraded();
    }
    prevBertReadyRef.current = currentReady;
  }, [providerSettings.onnxBertStatus, notifyPlaceholder, clearSoulEngineDegraded]);

  const showSoulSetupModal =
    !isLoading &&
    sidecarStatus.state === 'ready' &&
    providerSettings.onnxSoulSetupDismissed === false &&
    providerSettings.onnxBertStatus !== null &&
    !providerSettings.onnxBertStatus.ready &&
    onnxTtsNotDisabled &&
    onnxSoulNotDisabled &&
    activeTab !== 'settings';

  const showDegradedNotice =
    soulEngineDegradedReason !== null &&
    (!onnxBertReady || soulEngineDegradedReason !== 'missing_model');
  const onnxMatchesActiveCharacter =
    !onnxAssignedCharacterId || onnxAssignedCharacterId === currentCharacterId;
  const onnxVoicePackStatus: OnnxVoicePackStatus =
    !onnxMatchesActiveCharacter
      ? 'unconfigured'
      : onnxProfile?.status === 'configured'
        ? 'configured'
        : onnxProfile?.status === 'connection_failed' || onnxProfile?.status === 'needs_reauth'
          ? 'failed'
          : 'unconfigured';

  const activeLlmProfile =
    providerSettings.profiles.find(
      (profile) =>
        profile.capability === 'llm' &&
        (profile.extra_config as { llm_active?: boolean } | undefined)?.llm_active === true,
    ) ??
    providerSettings.profiles.find((profile) => profile.capability === 'llm') ??
    null;

  const activeLlmProfileKey = `${activeLlmProfile?.profile_id ?? ''}:${activeLlmProfile?.model_id ?? ''}:${activeLlmProfile?.updated_at ?? ''}`;
  useEffect(() => {
    lastFailoverToastKeyRef.current = null;
  }, [activeLlmProfileKey]);

  const lastUserMessage =
    history.find((entry) => entry.role === 'user')?.textVi?.trim() ?? null;

  const DRAWER_PROVIDER_NAMES: Record<string, string> = {
    groq: 'Groq',
    openrouter: 'OpenRouter',
    ollama: 'Ollama',
    gemini: 'Gemini',
  };
  const drawerProviderLabel = activeLlmProfile?.provider
    ? (DRAWER_PROVIDER_NAMES[activeLlmProfile.provider] ?? activeLlmProfile.provider)
    : null;
  const activeMemoryCount = memoryState.memories.filter((item) => item.status === 'active').length;
  const isSidecarOnline = sidecarStatus.state === 'ready' && health?.status === 'healthy';
  const drawerStatusText = isSidecarOnline
    ? drawerProviderLabel
      ? `Đã kết nối · ${drawerProviderLabel}`
      : 'Đã kết nối'
    : sidecarStatus.state === 'starting'
      ? 'Đang khởi chạy…'
      : 'Mất kết nối';

  const isMenuPinned = activeTab !== 'stage' && menuOpen && !isCompactViewport;

  return (
    <ToastProvider>
      <div
        className={`app-shell ${activeTab !== 'stage' ? 'app-shell--subpage' : ''}`}
        data-menu-pinned={isMenuPinned ? 'true' : undefined}
        data-dialogue-font={dialogueFont}
        style={{ '--font-dialogue': DIALOGUE_FONT_CSS_MAP[dialogueFont] } as React.CSSProperties}
      >
        <FramelessTitlebar />
        <ToastViewport />
        <TopGlassHeader
        characterName={characterName}
        activeScene={activeScene}
        sidecarState={sidecarStatus.state}
        host={connection?.host ?? sidecarStatus.host}
        port={connection?.port ?? sidecarStatus.port}
        health={health}
        config={config}
        activeLlmProvider={activeLlmProfile?.provider ?? null}
        activeLlmAccessMode={activeLlmProfile?.access_mode ?? null}
        wsConnected={wsConnected}
        handsFreeEnabled={handsFreeEnabled}
        voiceState={voiceState}
        overlayState={overlayState}
        appUpdateStatus={appUpdater.status}
        menuOpen={menuOpen}
        hideMenuButton={isMenuPinned}
        onToggleMenu={() => setMenuOpen((prev) => !prev)}
        menuButtonRef={menuButtonRef}
        showSceneButton={activeTab === 'stage' && chatCollapsed}
        scenePanelOpen={!rightPanelCollapsed}
        onToggleScenePanel={() => setRightPanelCollapsed((prev) => !prev)}
        sceneButtonRef={sceneButtonRef}
        onOpenUpdatesTab={() => {
          setSettingsInitialTab('updates');
          setSettingsTabNavNonce((n) => n + 1);
          handleSelectTab('settings');
        }}
        onRestartToUpdate={() => {
          void appUpdater.restartToUpdate();
        }}
        onToggleOverlay={handleToggleOverlay}
        onToggleAlwaysOnTop={handleToggleAlwaysOnTop}
        onToggleClickThrough={handleToggleClickThrough}
      />

      <SidecarStatusBanner
        status={sidecarStatus}
        isLoading={isLoading}
        onRetry={() => {
          void retryConnect();
        }}
      />

      {toastNotice && (
        <FloatingToastBanner
          toastId="stage-placeholder-toast"
          variant={toastNotice.variant ?? 'info'}
          title={toastNotice.title}
          subtitle={toastNotice.subtitle}
          durationMs={toastNotice.onClick ? 5000 : 4000}
          onClick={toastNotice.onClick}
          onDismiss={clearToastMessage}
        />
      )}

      {showDegradedNotice && (
        <div className="soul-degraded-banner" role="status" aria-live="polite">
          <div className="soul-degraded-banner-copy">
            <IconAlert size={15} />
            <span>Ngữ điệu tự nhiên đang tạm ngưng — giọng nói chạy ở chế độ cơ bản.</span>
          </div>
          <div className="soul-degraded-banner-actions">
            <button
              type="button"
              className="overlay-btn-secondary"
              onClick={() => {
                setSettingsInitialTab('voice');
                setSettingsTabNavNonce((n) => n + 1);
                handleSelectTab('settings');
                clearSoulEngineDegraded();
              }}
            >
              Khôi phục trong Cài đặt
            </button>
            <button
              type="button"
              className="btn-glass-subtle"
              aria-label="Đóng cảnh báo giọng nói"
              onClick={clearSoulEngineDegraded}
            >
              <IconX size={14} />
            </button>
          </div>
        </div>
      )}

      {showSoulSetupModal && providerSettings.onnxBertStatus && (
        <SoulEngineSetupModal
          bertStatus={providerSettings.onnxBertStatus}
          isBusy={providerSettings.isOnnxBusy}
          onDownload={() => {
            void providerSettings.downloadOnnxBert(
              typeof onnxExtra.bert_model_dir === 'string' && onnxExtra.bert_model_dir.trim()
                ? onnxExtra.bert_model_dir.trim()
                : null,
            );
          }}
          onCancelDownload={() => {
            void providerSettings.cancelOnnxBertDownload();
          }}
          onDismiss={() => {
            void providerSettings.dismissOnnxSoulSetup();
          }}
        />
      )}

      {dataHydrated && !showSoulSetupModal && userAddressing.needsFirstRunSetup && (
        <AddressingSetupModal
          shortName={characterName === 'Nakano Miku' ? 'Miku' : characterName.split(' ')[0] || characterName}
          profile={userAddressing.profile}
          isSaving={userAddressing.isSaving}
          errorMessage={
            userAddressing.feedback?.kind === 'error' ? userAddressing.feedback.message : null
          }
          onSave={userAddressing.saveAddressing}
          onDismiss={userAddressing.dismissFirstRunSetup}
        />
      )}

      <main
        className={`stage-workspace ${
          activeTab === 'stage'
            ? chatCollapsed
              ? `stage-workspace--centered${dialogueStyle === 'live_stream' ? ' stage-workspace--live-stream' : ''}`
              : 'stage-workspace--messenger'
            : ''
        } ${isResizingChat ? 'stage-workspace--resizing' : ''}`}
        style={{ '--messenger-width': `${chatWidthPx}px` } as React.CSSProperties}
      >
        <CompanionStage
          characterId={currentCharacterId}
          characterName={characterName}
          spriteUrl={spriteUrl}
          vnState={activeVnState}
          preferVnLayered={character?.render_mode === 'vn_layered' && !vnRigFailed}
          isSpeaking={isSpeakingAudio}
          mouthLevel={mouthLevel}
          emotionLabel={activePreset.labelVi}
          scene={activeScene}
          scrimOpacity={backdropScrim}
          subpageActive={activeTab !== 'stage'}
          effects={activeEffects}
          transitionMs={transitionMs}
          loadVnAssetBlob={loadVnAssetBlob}
          onPreviousUrlReleased={releaseSpriteUrl}
          onVisualReady={handleStageVisualReady}
          onVnLoadError={() => setVnSpriteFailed(true)}
          adaptiveLightingEnabled={adaptiveLightingEnabled}
          activeCustomScene={customSceneState.activeCustomScene}
          customSceneMediaUrl={customSceneState.activeMediaUrl}
          customSceneThumbUrl={customSceneState.activeThumbUrl}
          liveSceneMotionEnabled={customSceneState.liveSceneMotionEnabled}
          activeMusic={activeTab === 'stage' ? activeMusic : null}
          musicPlaybackState={musicPlaybackState}
          ambientBgm={ambientBgm}
          connection={connection}
          showMusicWidget={activeTab === 'stage'}
          onPlayMusicEntry={(song) => playMusicEntry(song, 'manual')}
          onToggleMusicPause={toggleMusicPause}
          onStopMusic={() => stopMusic(260)}
          onNextMusic={playNextMusic}
          onPrevMusic={playPrevMusic}
          onSeekMusic={seekMusic}
          onMusicVolumeChange={setMusicVolume}
        />

        {activeTab === 'stage' && (
          <StageSubtitleStrip
            characterDisplayName={characterName}
            emotionLabel={activePreset.labelVi}
            dialogueVi={dialogueVi}
            dialogueJa={dialogueJa}
            lastUserMessage={lastUserMessage}
            isSpeakingAudio={isSpeakingAudio}
            isThinking={isThinking}
            thinkingLane={thinkingLane}
            handsFreeEnabled={handsFreeEnabled}
            isSystemMicMuted={handsFreeEnabled && (audioOutput.isOsMicMuted || isTrackMuted)}
            voiceState={voiceState}
            micLevel={micLevel}
            voiceError={voiceError}
            missingKeyError={missingKeyError}
            chatCollapsed={chatCollapsed}
            dialogueStyle={dialogueStyle}
            avatarUrl={avatarUrl}
            recentMessages={history}
            onOpenChat={() => setChatCollapsed(false)}
            onSendMessage={sendMessage}
            onToggleHandsFree={() => {
              void toggleHandsFree();
            }}
            onCancelTurn={cancelActiveTurn}
            onOpenSettings={() => {
              clearMissingKeyError();
              handleSelectTab('settings');
            }}
            onPlaceholderAction={notifyPlaceholder}
          />
        )}

        {activeProactiveNotice && (() => {
          const shortName =
            characterName === 'Nakano Miku'
              ? 'Miku'
              : characterName.split(' ')[0] || characterName;
          const noticeTag =
            activeProactiveNotice.trigger_type === 'reminder'
              ? `${shortName} · Lời nhắc`
              : activeProactiveNotice.trigger_type === 'bedtime'
                ? `${shortName} · Nhắc đi ngủ`
                : `${shortName} · Hỏi thăm`;
          return (
            <div
              className="proactive-notice-banner"
              role="region"
              aria-label="Thông báo đồng hành chủ động"
            >
              <div className="proactive-notice-content">
                <span className="proactive-notice-tag">{noticeTag}</span>
                <p className="proactive-notice-text">{activeProactiveNotice.subtitle_vi}</p>
              </div>
              <div className="proactive-notice-actions">
                <button
                  type="button"
                  className="settings-primary-btn proactive-notice-btn"
                  disabled={proactiveState.isSaving}
                  onClick={() => {
                    const reminderId = activeProactiveNotice.reminder_id;
                    if (reminderId) {
                      void proactiveState.completeReminder(reminderId).finally(() => {
                        dismissProactiveNotice();
                      });
                    } else {
                      dismissProactiveNotice();
                      void refreshProactive();
                    }
                  }}
                >
                  Đã hiểu
                </button>
                {activeProactiveNotice.reminder_id && (
                  <button
                    type="button"
                    className="btn-glass-subtle"
                    disabled={proactiveState.isSaving}
                    onClick={() => {
                      const reminderId = activeProactiveNotice.reminder_id;
                      if (reminderId) {
                        void proactiveState.snoozeReminder(reminderId, 15).then((ok) => {
                          if (ok) {
                            dismissProactiveNotice();
                          }
                        });
                      }
                    }}
                  >
                    Hoãn 15 phút
                  </button>
                )}
              </div>
            </div>
          );
        })()}

        <FloatingLeftDock
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          isOpen={menuOpen}
          pinnedMode={activeTab !== 'stage' && !isCompactViewport}
          onClose={() => setMenuOpen(false)}
          returnFocusRef={menuButtonRef}
          characterName={characterName}
          characterSpriteUrl={spriteUrl}
          characterAvatarUrl={avatarUrl}
          sidecarStatusText={drawerStatusText}
          isOnline={isSidecarOnline}
          activeMemoryCount={activeMemoryCount}
          activeScene={activeScene}
          activeCustomSceneTitle={customSceneState.activeCustomScene?.title ?? null}
          activeCustomSceneKind={customSceneState.activeCustomScene?.kind ?? null}
          hasUnreadStageNotice={hasUnreadProactiveCheckin && activeTab !== 'stage'}
        />

        {activeTab === 'stage' && chatCollapsed && (
          <button
            type="button"
            className="bh-stage-chat-fab"
            aria-label="Mở khung chat"
            title="Mở khung trò chuyện"
            onClick={() => setChatCollapsed(false)}
          >
            {(isThinking || hasUnreadProactiveCheckin) && (
              <span className="messenger-reopen-dot" aria-hidden="true" />
            )}
            <IconChatBubble size={15} />
            <span>Trò chuyện</span>
          </button>
        )}

        {activeTab === 'settings' ? (
          <ProviderSettingsPanel
            profiles={providerSettings.profiles}
            accessModes={providerSettings.accessModes}
            ttsAccessModes={providerSettings.ttsAccessModes}
            sttAccessModes={providerSettings.sttAccessModes}
            supportedModels={providerSettings.supportedModels}
            config={config}
            vaultAvailable={providerSettings.vaultAvailable}
            vaultError={providerSettings.vaultError}
            isLoading={providerSettings.isLoading}
            isSubmitting={providerSettings.isSubmitting}
            isRefreshingModels={providerSettings.isRefreshingModels}
            liveModelProviders={providerSettings.liveModelProviders}
            feedback={providerSettings.feedback}
            onSaveAndTest={providerSettings.saveAndTestProfile}
            onSaveAndTestTtsOnnx={providerSettings.saveAndTestTtsOnnx}
            onnxPackInspection={providerSettings.onnxPackInspection}
            onnxCatalog={providerSettings.onnxCatalog}
            onnxInstallStatus={providerSettings.onnxInstallStatus}
            onnxBertStatus={providerSettings.onnxBertStatus}
            isOnnxBusy={providerSettings.isOnnxBusy}
            onInspectOnnxVoicePack={providerSettings.inspectOnnxVoicePack}
            onImportOnnxVoicePack={providerSettings.importOnnxVoicePack}
            onPreviewOnnxVoice={providerSettings.previewOnnxVoice}
            onInstallOnnxVoicePack={providerSettings.installOnnxVoicePack}
            onCancelOnnxInstall={providerSettings.cancelOnnxInstall}
            onRefreshOnnxBertStatus={providerSettings.refreshOnnxBertStatus}
            onDownloadOnnxBert={providerSettings.downloadOnnxBert}
            onCancelOnnxBertDownload={providerSettings.cancelOnnxBertDownload}
            characterId={currentCharacterId}
            onSaveSttByok={providerSettings.saveSttByok}
            onSaveSttGroq={providerSettings.saveSttGroq}
            onSaveModelOnly={providerSettings.saveModelOnly}
            onRefreshModels={providerSettings.refreshAvailableModels}
            onDeleteCredential={providerSettings.deleteCredential}
            overlayAutoShowOnMinimize={overlayState.autoShowOnMinimize ?? true}
            overlayAlwaysOnTop={overlayState.alwaysOnTop}
            overlayClickThrough={overlayState.clickThrough}
            onToggleOverlayAutoShow={(enabled) => {
              void setOverlayAutoShow(enabled).then(setOverlayState);
            }}
            onToggleOverlayAlwaysOnTop={handleToggleAlwaysOnTop}
            onToggleOverlayClickThrough={handleToggleClickThrough}
            onResetOverlayGeometry={() => {
              void resetOverlayGeometry().then(setOverlayState);
            }}
            proactive={proactiveState}
            appUpdater={appUpdater}
            audioOutput={audioOutput}
            userAddressing={userAddressing}
            initialTab={settingsInitialTab}
            tabNavNonce={settingsTabNavNonce}
            scrollToRemindersNonce={scrollToRemindersNonce}
            onBackToStage={() => {
              providerSettings.clearFeedback();
              clearMissingKeyError();
              handleSelectTab('stage');
            }}
          />
        ) : activeTab === 'character' ? (
          <CharactersPanel
            character={character}
            characters={characters}
            activeCharacterId={currentCharacterId}
            activeEmotion={activeEmotion}
            activePreset={activePreset}
            activeAssetId={activeAssetId}
            relationshipProfile={memoryState.relationshipProfile}
            onnxVoicePackStatus={onnxVoicePackStatus}
            onPreviewAsset={previewAsset}
            onSelectEmotion={selectEmotion}
            onSwitchCharacter={switchCharacter}
            onLoadThumbnail={loadAssetThumbnail}
            characterAvatarUrls={characterAvatarUrls}
            onUploadAvatar={uploadCharacterAvatar}
            onResetAvatar={resetCharacterAvatar}
            onConfigureVnPackPath={configureVnPackPath}
            onImportVnPackArchive={importVnPackArchive}
            onSelectVnOutfit={selectVnOutfit}
            activeVnState={activeVnState}
            spriteUrl={spriteUrl}
            isSpeaking={isSpeakingAudio}
            mouthLevel={mouthLevel}
            loadVnAssetBlob={loadVnAssetBlob}
            onCycleVnVariant={cycleVnVariant}
            onOpenSettings={() => handleSelectTab('settings')}
            onBackToStage={() => handleSelectTab('stage')}
          />
        ) : activeTab === 'scenes' ? (
          <ScenesPanel
            characterId={currentCharacterId}
            characterDisplayName={characterName}
            characterShortName={characterName === 'Nakano Miku' ? 'Miku' : characterName.split(' ')[0] || characterName}
            activeScene={activeScene}
            customScenes={customSceneState.customScenes}
            activeCustomSceneId={customSceneState.activeCustomSceneId}
            customSceneThumbUrls={customSceneState.thumbUrls}
            activeCustomSceneMediaUrl={customSceneState.activeMediaUrl}
            liveSceneMotionEnabled={customSceneState.liveSceneMotionEnabled}
            isUploadingScene={customSceneState.isUploading}
            scrimOpacity={backdropScrim}
            adaptiveLightingEnabled={adaptiveLightingEnabled}
            dialogueStyle={dialogueStyle}
            dialogueFont={dialogueFont}
            spriteUrl={spriteUrl}
            characterAvatarUrl={avatarUrl}
            activeVnState={activeVnState}
            preferVnLayered={character?.render_mode === 'vn_layered' && !vnRigFailed}
            loadVnAssetBlob={loadVnAssetBlob}
            onSelectScene={handleSelectPresetScene}
            onSelectCustomScene={handleSelectCustomScene}
            onUploadCustomScene={customSceneState.uploadScene}
            onDeleteCustomScene={customSceneState.deleteScene}
            onToggleLiveSceneMotion={customSceneState.setLiveSceneMotionEnabled}
            onChangeScrimOpacity={handleBackdropScrimChange}
            onToggleAdaptiveLighting={handleAdaptiveLightingChange}
            onChangeDialogueStyle={handleChangeDialogueStyle}
            onChangeDialogueFont={handleChangeDialogueFont}
            onBackToStage={() => handleSelectTab('stage')}
          />
        ) : activeTab === 'music' ? (
          <MusicPanel
            characterId={currentCharacterId}
            characterShortName={characterName === 'Nakano Miku' ? 'Miku' : characterName.split(' ')[0] || characterName}
            connection={connection}
            activeMusic={activeMusic}
            songbookPlaybackState={musicPlaybackState}
            onPlayMusicEntry={(song) => playMusicEntry(song, 'manual')}
            onStopMusic={() => stopMusic(260)}
            onMusicVolumeSync={setMusicVolume}
            bgmTracks={ambientBgm.tracks}
            bgmActiveTrack={ambientBgm.activeTrack}
            bgmIsPlaying={ambientBgm.isPlaying}
            bgmIsPaused={ambientBgm.isPaused}
            bgmIsYieldedToSongbook={ambientBgm.isYieldedToSongbook}
            bgmIsLayeredWithSongbook={ambientBgm.isLayeredWithSongbook}
            bgmVolume={ambientBgm.volume}
            bgmPlayMode={ambientBgm.playMode}
            bgmAutoResume={ambientBgm.autoResume}
            bgmIsUploading={ambientBgm.isUploading}
            onPlayBgmTrack={ambientBgm.playTrack}
            onToggleBgmPause={ambientBgm.togglePause}
            onPrevBgmTrack={ambientBgm.prevTrack}
            onNextBgmTrack={ambientBgm.nextTrack}
            onStopBgm={ambientBgm.stop}
            onBgmVolumeChange={ambientBgm.setVolume}
            onBgmPlayModeChange={ambientBgm.setPlayMode}
            onBgmAutoResumeChange={ambientBgm.setAutoResume}
            onUploadBgmTrack={ambientBgm.uploadTrack}
            onUpdateBgmTrack={ambientBgm.updateTrack}
            onDeleteBgmTrack={ambientBgm.deleteTrack}
            onBackToStage={() => handleSelectTab('stage')}
          />
        ) : activeTab === 'memory' ? (
          <MemoryPanel
            characterName={characterName}
            memories={memoryState.memories}
            relationshipProfile={memoryState.relationshipProfile}
            changelog={memoryState.changelog}
            statusFilter={memoryState.statusFilter}
            typeFilter={memoryState.typeFilter}
            isLoading={memoryState.isLoading}
            isSaving={memoryState.isSaving}
            errorMessage={memoryState.errorMessage}
            lastErrorCode={memoryState.lastErrorCode}
            feedbackMessage={memoryState.feedbackMessage}
            feedbackSubtitle={memoryState.feedbackSubtitle}
            onStatusFilterChange={memoryState.setStatusFilter}
            onTypeFilterChange={memoryState.setTypeFilter}
            onCreateMemory={memoryState.createMemory}
            onUpdateMemory={memoryState.updateMemory}
            onDeleteMemory={memoryState.deleteMemory}
            onUndoChange={memoryState.undoChange}
            onToggleMemoryEnabled={memoryState.toggleMemoryEnabled}
            onExportJson={memoryState.exportJson}
            onBackToStage={() => handleSelectTab('stage')}
          />
        ) : chatCollapsed ? (
          <BlueHourRightPanel
            activeScene={activeScene}
            customScenes={customSceneState.customScenes}
            activeCustomSceneId={customSceneState.activeCustomSceneId}
            thumbUrls={customSceneState.thumbUrls}
            scrimOpacity={backdropScrim}
            activeMemoryCount={activeMemoryCount}
            characterShortName={characterName === 'Nakano Miku' ? 'Miku' : characterName.split(' ')[0] || characterName}
            defaultCollapsed={true}
            collapsed={rightPanelCollapsed}
            onCollapsedChange={setRightPanelCollapsed}
            hideTrigger={true}
            triggerRef={sceneButtonRef}
            onSelectScene={handleSelectPresetScene}
            onSelectCustomScene={handleSelectCustomScene}
            onOpenSceneManager={handleOpenSceneManager}
            onChangeScrimOpacity={handleBackdropScrimChange}
            adaptiveLightingEnabled={adaptiveLightingEnabled}
            onToggleAdaptiveLighting={handleAdaptiveLightingChange}
            dialogueStyle={dialogueStyle}
            onChangeDialogueStyle={handleChangeDialogueStyle}
            dialogueFont={dialogueFont}
            onChangeDialogueFont={handleChangeDialogueFont}
            onOpenMemories={() => handleSelectTab('memory')}
          />
        ) : (
          <MessengerChatPanel
            characterId={currentCharacterId}
            characterDisplayName={characterName}
            spriteUrl={spriteUrl}
            avatarUrl={avatarUrl}
            dialogueVi={dialogueVi}
            isThinking={isThinking}
            thinkingLane={thinkingLane}
            isSpeakingAudio={isSpeakingAudio}
            isMuted={isMuted}
            voiceState={voiceState}
            voiceError={voiceError}
            lastTurnLatency={lastTurnLatency}
            missingKeyError={missingKeyError}
            history={history}
            journalEntries={journalEntries}
            conversations={conversations}
            activeConversationId={conversationId}
            onSendMessage={sendMessage}
            onCancelTurn={cancelActiveTurn}
            onToggleMute={toggleMute}
            onNewConversation={() => {
              void startNewConversation();
            }}
            onSelectConversation={(targetConvId) => {
              void switchConversation(targetConvId);
            }}
            onDeleteConversation={deleteConversation}
            onCollapseChat={() => setChatCollapsed(true)}
            onResizeStart={handleChatResizeStart}
            onResizeKeyDown={handleChatResizeKeyDown}
            onOpenSettings={() => {
              clearMissingKeyError();
              handleSelectTab('settings');
            }}
            onPlaceholderAction={notifyPlaceholder}
          />
        )}
      </main>
      {!bootDismissed && (
        <StartupBootCurtain
          ready={bootReady}
          step={bootStep}
          hasError={bootHasError}
          timedOut={bootTimedOut}
          characterName={characterName}
          version={health?.version ?? sidecarStatus.version ?? '0.5.0'}
          variant={bootVariant}
          onRetry={() => {
            setBootTimedOut(false);
            setBootRetryNonce((n) => n + 1);
            void retryConnect();
          }}
          onSkip={() => {
            setBootSkipped(true);
          }}
          onRevealed={() => {
            setBootDismissed(true);
          }}
        />
      )}
      </div>
    </ToastProvider>
  );
}

export default App;
