import React, { useEffect, useState } from 'react';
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
  setOverlayAlwaysOnTop,
} from './lib/tauriBridge';

export interface OverlayAppProps {
  subtitleColorOverride?: string;
}

export const OverlayApp: React.FC<OverlayAppProps> = ({ subtitleColorOverride }) => {
  // ADR-008 Single-Owner Audio Playback: Overlay NEVER downloads or plays audio.
  const {
    character,
    activePreset,
    dialogueVi,
    subtitleRevision,
    spriteUrl,
    transitionMs,
    releaseSpriteUrl,
  } = useSidecarSession({
    enableAudioPlayback: false,
  });
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const [subtitleVisible, setSubtitleVisible] = useState(false);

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
      .then((state) => setAlwaysOnTop(state.alwaysOnTop))
      .catch(() => {});
    void listenOverlayStateChanged((state) => setAlwaysOnTop(state.alwaysOnTop))
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, []);

  const characterName = character?.display_name ?? 'Nakano Miku';
  const subtitleColor = resolveOverlaySubtitleColor(
    character?.character_id,
    subtitleColorOverride,
  );

  return (
    <CharacterOverlay
      characterName={characterName}
      spriteUrl={spriteUrl}
      emotionLabel={activePreset.labelVi}
      subtitleVi={dialogueVi}
      subtitleVisible={subtitleVisible}
      subtitleColor={subtitleColor}
      transitionMs={transitionMs}
      alwaysOnTop={alwaysOnTop}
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
      onHideOverlay={() => {
        void hideOverlay();
      }}
    />
  );
};

export default OverlayApp;
