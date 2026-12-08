import React, { useEffect, useState } from 'react';
import { CharacterOverlay } from './components/CharacterOverlay';
import { useSidecarSession } from './hooks/useSidecarSession';
import { resolveOverlaySubtitleColor } from './lib/characterTheme';
import {
  focusMainWindow,
  getOverlayState,
  hideOverlay,
  setOverlayAlwaysOnTop,
} from './lib/tauriBridge';

export interface OverlayAppProps {
  subtitleColorOverride?: string;
}

export const OverlayApp: React.FC<OverlayAppProps> = ({ subtitleColorOverride }) => {
  const { character, activePreset, spriteUrl } = useSidecarSession();
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);

  useEffect(() => {
    void getOverlayState()
      .then((state) => setAlwaysOnTop(state.alwaysOnTop))
      .catch(() => {});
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
      subtitleVi={activePreset.dialogueVi}
      subtitleColor={subtitleColor}
      alwaysOnTop={alwaysOnTop}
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
