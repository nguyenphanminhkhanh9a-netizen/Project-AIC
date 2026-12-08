import React, { useState } from 'react';
import { CompanionStage } from './components/CompanionStage';
import { DockPlaceholderPanel } from './components/DockPlaceholderPanel';
import { FloatingLeftDock } from './components/FloatingLeftDock';
import { FloatingRightHud } from './components/FloatingRightHud';
import { SidecarStatusBanner } from './components/SidecarStatusBanner';
import { TopGlassHeader } from './components/TopGlassHeader';
import { VisualNovelDialogueBox } from './components/VisualNovelDialogueBox';
import { useSidecarSession } from './hooks/useSidecarSession';
import type { DockTabId } from './lib/types';

export function App() {
  const [activeTab, setActiveTab] = useState<DockTabId>('stage');
  const {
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
  } = useSidecarSession();

  const characterName = character?.display_name ?? 'Nakano Miku';

  return (
    <div className="app-shell">
      <TopGlassHeader
        characterName={characterName}
        sidecarState={sidecarStatus.state}
        host={connection?.host ?? sidecarStatus.host}
        port={connection?.port ?? sidecarStatus.port}
        health={health}
        config={config}
        wsConnected={wsConnected}
        onOpenOverlayClick={() =>
          notifyPlaceholder(
            'Character Overlay (cửa sổ nhân vật tách rời) sẽ được triển khai ở Milestone M0 — Task 0.8.',
          )
        }
      />

      <SidecarStatusBanner
        status={sidecarStatus}
        isLoading={isLoading}
        onRetry={() => {
          void retryConnect();
        }}
      />

      {toastMessage && (
        <div className="toast-notice" role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}

      <main className="stage-workspace">
        <CompanionStage
          characterName={characterName}
          spriteUrl={spriteUrl}
          emotionLabel={activePreset.labelVi}
        />

        <FloatingLeftDock activeTab={activeTab} onSelectTab={setActiveTab} />

        {activeTab !== 'stage' ? (
          <DockPlaceholderPanel
            tab={activeTab}
            character={character}
            config={config}
            onBackToStage={() => setActiveTab('stage')}
          />
        ) : (
          <VisualNovelDialogueBox
            characterDisplayName={characterName}
            activePreset={activePreset}
            history={history}
            onPlaceholderAction={notifyPlaceholder}
          />
        )}

        <FloatingRightHud
          activeEmotion={activeEmotion}
          activePreset={activePreset}
          onSelectEmotion={selectEmotion}
        />
      </main>
    </div>
  );
}

export default App;
