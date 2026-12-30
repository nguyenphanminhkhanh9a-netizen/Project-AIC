import React, { useEffect, useRef, useState } from 'react';
import { CharacterOverlay } from './components/CharacterOverlay';
import { useSidecarSession } from './hooks/useSidecarSession';
import {
  computeOverlaySubtitleFadeMs,
  resolveOverlaySubtitleColor,
} from './lib/characterTheme';
import {
  focusMainWindow,
  getOverlayState,
  hideOverlay,
  listenOverlayStateChanged,
  resetOverlayGeometry,
  setOverlayAlwaysOnTop,
} from './lib/tauriBridge';

export interface OverlayAppProps {
  subtitleColorOverride?: string;
}

export const OverlayApp: React.FC<OverlayAppProps> = ({ subtitleColorOverride }) => {
  // ADR-008 Single-Owner Audio Playback: Overlay NEVER downloads or plays audio.
  const {
    character,
    activeCharacterId,
    activePreset,
    dialogueVi,
    subtitleRevision,
    spriteUrl,
    activeVnState,
    isSpeakingAudio,
    mouthLevel,
    loadVnAssetBlob,
    transitionMs,
    releaseSpriteUrl,
    requestStageSync,
  } = useSidecarSession({
    enableAudioPlayback: false,
  });
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const [overlayVisible, setOverlayVisible] = useState(false);
  const [subtitleVisible, setSubtitleVisible] = useState(false);
  const wasVisibleRef = useRef(false);
  const dialogueViRef = useRef(dialogueVi);
  dialogueViRef.current = dialogueVi;

  useEffect(() => {
    const trimmed = dialogueVi.trim();
    if (!trimmed) {
      setSubtitleVisible(false);
      return;
    }

    setSubtitleVisible(true);
    const fadeDelayMs = computeOverlaySubtitleFadeMs(trimmed);
    const timerId = window.setTimeout(() => {
      setSubtitleVisible(false);
    }, fadeDelayMs);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [dialogueVi, subtitleRevision]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getOverlayState()
      .then((state) => {
        setAlwaysOnTop(state.alwaysOnTop);
        setOverlayVisible(Boolean(state.visible));
        wasVisibleRef.current = state.visible;
        if (state.visible) {
          requestStageSync();
        }
      })
      .catch(() => {});
    void listenOverlayStateChanged((state) => {
      setAlwaysOnTop(state.alwaysOnTop);
      setOverlayVisible(Boolean(state.visible));
      if (state.visible && !wasVisibleRef.current) {
        requestStageSync();
        if (dialogueViRef.current.trim().length > 0) {
          setSubtitleVisible(true);
        }
      }
      wasVisibleRef.current = state.visible;
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [requestStageSync]);

  const characterName = character?.display_name ?? 'Nakano Miku';
  const subtitleColor = resolveOverlaySubtitleColor(
    character?.character_id,
    subtitleColorOverride,
  );

  return (
    <CharacterOverlay
      characterId={character?.character_id ?? activeCharacterId}
      characterName={characterName}
      spriteUrl={spriteUrl}
      vnState={activeVnState}
      isSpeaking={isSpeakingAudio}
      mouthLevel={mouthLevel}
      emotionLabel={activePreset.labelVi}
      subtitleVi={dialogueVi}
      subtitleVisible={subtitleVisible}
      subtitleColor={subtitleColor}
      transitionMs={transitionMs}
      alwaysOnTop={alwaysOnTop}
      isVisible={overlayVisible}
      loadVnAssetBlob={loadVnAssetBlob}
      onPreviousUrlReleased={releaseSpriteUrl}
      onFocusMainWindow={() => {
        void focusMainWindow();
      }}
      onToggleAlwaysOnTop={() => {
        const next = !alwaysOnTop;
        void setOverlayAlwaysOnTop(next).then((updated) => {
          setAlwaysOnTop(updated.alwaysOnTop);
        });
      }}
      onResetGeometry={() => {
        void resetOverlayGeometry();
      }}
      onHideOverlay={() => {
        void hideOverlay();
      }}
    />
  );
};

export default OverlayApp;
