import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppUpdatePanel } from '../components/AppUpdatePanel';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { TopGlassHeader } from '../components/TopGlassHeader';
import { useAppUpdater } from '../hooks/useAppUpdater';
import { OverlayApp } from '../OverlayApp';
import type { AppUpdateStatus, OverlayState } from '../lib/types';

const {
  isTauriRuntimeMock,
  getAppUpdateStatusMock,
  setUpdaterAutoCheckMock,
  checkForAppUpdateMock,
  downloadAppUpdateMock,
  restartToApplyUpdateMock,
  listenAppUpdateStateChangedMock,
  updateListenerRef,
} = vi.hoisted(() => ({
  isTauriRuntimeMock: vi.fn(() => true),
  getAppUpdateStatusMock: vi.fn(),
  setUpdaterAutoCheckMock: vi.fn(),
  checkForAppUpdateMock: vi.fn(),
  downloadAppUpdateMock: vi.fn(),
  restartToApplyUpdateMock: vi.fn(async () => {}),
  listenAppUpdateStateChangedMock: vi.fn(),
  updateListenerRef: { current: null as ((status: AppUpdateStatus) => void) | null },
}));

vi.mock('../lib/tauriBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/tauriBridge')>();
  return {
    ...actual,
    isTauriRuntime: isTauriRuntimeMock,
    getAppUpdateStatus: getAppUpdateStatusMock,
    setUpdaterAutoCheck: setUpdaterAutoCheckMock,
    checkForAppUpdate: checkForAppUpdateMock,
    downloadAppUpdate: downloadAppUpdateMock,
    restartToApplyUpdate: restartToApplyUpdateMock,
    listenAppUpdateStateChanged: listenAppUpdateStateChangedMock,
    getSidecarConnection: vi.fn(async () => ({
      host: '127.0.0.1',
      port: 18422,
      sessionToken: 'updater-test-token',
      version: '0.5.0',
    })),
    getSidecarStatus: vi.fn(async () => ({
      state: 'ready',
      host: '127.0.0.1',
      port: 18422,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    })),
    getOverlayState: vi.fn(async () => ({
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
      autoShowOnMinimize: true,
      width: 420,
      height: 640,
    })),
    listenOverlayStateChanged: vi.fn(async () => () => {}),
  };
});

vi.mock('../lib/wsClient', () => ({
  SidecarWsClient: vi.fn().mockImplementation((_conn, _convId, callbacks) => ({
    connect: vi.fn(() => {
      callbacks.onConnectionChange?.(true);
    }),
    disconnect: vi.fn(),
    sendVisualState: vi.fn(() => true),
    sendUserTextSubmit: vi.fn(() => true),
    sendUserTurnCancel: vi.fn(() => true),
  })),
}));

vi.mock('../lib/stageSyncBridge', () => ({
  emitStageStateSync: vi.fn(async () => {}),
  emitStageSyncRequest: vi.fn(async () => {}),
  listenStageStateSync: vi.fn(async () => () => {}),
  listenStageSyncRequest: vi.fn(async () => () => {}),
}));

function makeStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    state: 'idle',
    currentVersion: '0.5.0',
    latestVersion: null,
    releaseNotes: null,
    publishedAt: null,
    downloadedBytes: 0,
    totalBytes: null,
    percent: 0,
    autoCheckOnStartup: true,
    signingConfigured: true,
    lastCheckedAt: null,
    message: null,
    errorMessage: null,
    ...overrides,
  };
}

const BASE_OVERLAY_STATE: OverlayState = {
  visible: false,
  alwaysOnTop: true,
  clickThrough: false,
  autoShowOnMinimize: true,
  width: 420,
  height: 640,
};

describe('PR #62: In-App Updater UI, Hook & Security Invariants', () => {
  beforeEach(() => {
    isTauriRuntimeMock.mockReturnValue(true);
    updateListenerRef.current = null;
    listenAppUpdateStateChangedMock.mockImplementation(async (handler: (s: AppUpdateStatus) => void) => {
      updateListenerRef.current = handler;
      return () => {
        updateListenerRef.current = null;
      };
    });
    getAppUpdateStatusMock.mockResolvedValue(makeStatus());
    setUpdaterAutoCheckMock.mockImplementation(async (enabled: boolean) =>
      makeStatus({ autoCheckOnStartup: enabled }),
    );
    checkForAppUpdateMock.mockResolvedValue(makeStatus({ state: 'up_to_date' }));
    downloadAppUpdateMock.mockResolvedValue(
      makeStatus({ state: 'ready_to_restart', latestVersion: '0.6.0', percent: 100 }),
    );
    restartToApplyUpdateMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('TopGlassHeader renders contextual update pills and hides them on idle/up_to_date/unconfigured', () => {
    const onOpenUpdatesTab = vi.fn();
    const onRestartToUpdate = vi.fn();

    const { rerender } = render(
      <TopGlassHeader
        characterName="Nakano Miku"
        sidecarState="ready"
        host="127.0.0.1"
        port={18422}
        health={{ status: 'healthy', version: '0.5.0', environment: 'test', uptime_seconds: 1, active_sessions: 1 }}
        config={null}
        wsConnected
        overlayState={BASE_OVERLAY_STATE}
        appUpdateStatus={makeStatus({ state: 'ready_to_restart', latestVersion: '0.6.0' })}
        onOpenUpdatesTab={onOpenUpdatesTab}
        onRestartToUpdate={onRestartToUpdate}
        onToggleOverlay={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onToggleClickThrough={vi.fn()}
      />,
    );

    const restartBtn = screen.getByRole('button', { name: /Khởi động lại để cập nhật/i });
    fireEvent.click(restartBtn);
    expect(onRestartToUpdate).toHaveBeenCalledTimes(1);

    rerender(
      <TopGlassHeader
        characterName="Nakano Miku"
        sidecarState="ready"
        host="127.0.0.1"
        port={18422}
        health={null}
        config={null}
        wsConnected
        overlayState={BASE_OVERLAY_STATE}
        appUpdateStatus={makeStatus({ state: 'available', latestVersion: '0.6.0' })}
        onOpenUpdatesTab={onOpenUpdatesTab}
        onRestartToUpdate={onRestartToUpdate}
        onToggleOverlay={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onToggleClickThrough={vi.fn()}
      />,
    );

    const availBtn = screen.getByRole('button', { name: /Có bản mới v0\.6\.0/i });
    fireEvent.click(availBtn);
    expect(onOpenUpdatesTab).toHaveBeenCalledTimes(1);

    rerender(
      <TopGlassHeader
        characterName="Nakano Miku"
        sidecarState="ready"
        host="127.0.0.1"
        port={18422}
        health={null}
        config={null}
        wsConnected
        overlayState={BASE_OVERLAY_STATE}
        appUpdateStatus={makeStatus({ state: 'downloading', percent: 64 })}
        onToggleOverlay={vi.fn()}
        onToggleAlwaysOnTop={vi.fn()}
        onToggleClickThrough={vi.fn()}
      />,
    );
    expect(screen.getByText(/Đang tải cập nhật 64%/i)).toBeInTheDocument();

    for (const hiddenState of ['idle', 'up_to_date', 'unconfigured'] as const) {
      rerender(
        <TopGlassHeader
          characterName="Nakano Miku"
          sidecarState="ready"
          host="127.0.0.1"
          port={18422}
          health={null}
          config={null}
          wsConnected
          overlayState={BASE_OVERLAY_STATE}
          appUpdateStatus={makeStatus({ state: hiddenState })}
          onToggleOverlay={vi.fn()}
          onToggleAlwaysOnTop={vi.fn()}
          onToggleClickThrough={vi.fn()}
        />,
      );
      expect(screen.queryByText(/Khởi động lại để cập nhật/i)).toBeNull();
      expect(screen.queryByText(/Có bản mới/i)).toBeNull();
      expect(screen.queryByText(/Đang tải cập nhật/i)).toBeNull();
    }
  });

  it('AppUpdatePanel & ProviderSettingsPanel tab updates cover full update lifecycle and error/unconfigured states', () => {
    const onCheck = vi.fn();
    const onDownload = vi.fn();
    const onRestart = vi.fn();
    const onToggleAuto = vi.fn();

    const makeUpdater = (status: AppUpdateStatus) => ({
      status,
      isBusy: status.state === 'checking' || status.state === 'downloading' || status.state === 'restarting',
      checkForUpdates: async () => {
        onCheck();
        return status;
      },
      downloadUpdate: async () => {
        onDownload();
        return status;
      },
      restartToUpdate: async () => {
        onRestart();
      },
      toggleAutoCheck: async (enabled: boolean) => {
        onToggleAuto(enabled);
      },
    });

    const { rerender } = render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
        initialTab="updates"
        appUpdater={makeUpdater(makeStatus({ state: 'idle' }))}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /kiểm tra bản mới/i }));
    expect(onCheck).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('switch'));
    expect(onToggleAuto).toHaveBeenCalledWith(false);

    rerender(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
        initialTab="updates"
        appUpdater={makeUpdater(
          makeStatus({
            state: 'available',
            latestVersion: '0.6.0',
            releaseNotes: 'Cải thiện Songbook và hiệu năng.',
          }),
        )}
      />,
    );
    expect(screen.getByText(/Phiên bản mới v0\.6\.0/i)).toBeInTheDocument();
    expect(screen.getByText(/Cải thiện Songbook và hiệu năng\./i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Tải bản cập nhật/i }));
    expect(onDownload).toHaveBeenCalledTimes(1);

    rerender(
      <AppUpdatePanel
        status={makeStatus({
          state: 'downloading',
          percent: 55,
          downloadedBytes: 5_500_000,
          totalBytes: 10_000_000,
        })}
        isBusy
        onCheckForUpdates={onCheck}
        onDownloadUpdate={onDownload}
        onRestartToUpdate={onRestart}
        onToggleAutoCheck={onToggleAuto}
      />,
    );
    const progressbar = screen.getByRole('progressbar');
    expect(progressbar).toHaveAttribute('aria-valuenow', '55');

    rerender(
      <AppUpdatePanel
        status={makeStatus({ state: 'ready_to_restart', latestVersion: '0.6.0', percent: 100 })}
        isBusy={false}
        onCheckForUpdates={onCheck}
        onDownloadUpdate={onDownload}
        onRestartToUpdate={onRestart}
        onToggleAutoCheck={onToggleAuto}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Khởi động lại để cập nhật/i }));
    expect(onRestart).toHaveBeenCalledTimes(1);

    rerender(
      <AppUpdatePanel
        status={makeStatus({ state: 'unconfigured', signingConfigured: false })}
        isBusy={false}
        onCheckForUpdates={onCheck}
        onDownloadUpdate={onDownload}
        onRestartToUpdate={onRestart}
        onToggleAutoCheck={onToggleAuto}
      />,
    );
    expect(screen.getByText(/Đang chạy bản phát triển/i)).toBeInTheDocument();

    rerender(
      <AppUpdatePanel
        status={makeStatus({ state: 'up_to_date', message: 'Bạn đang sử dụng phiên bản mới nhất.' })}
        isBusy={false}
        onCheckForUpdates={onCheck}
        onDownloadUpdate={onDownload}
        onRestartToUpdate={onRestart}
        onToggleAutoCheck={onToggleAuto}
      />,
    );
    expect(screen.getByText(/Bạn đang sử dụng phiên bản mới nhất\./i)).toBeInTheDocument();

    rerender(
      <AppUpdatePanel
        status={makeStatus({ state: 'error', errorMessage: 'Mất kết nối máy chủ.' })}
        isBusy={false}
        onCheckForUpdates={onCheck}
        onDownloadUpdate={onDownload}
        onRestartToUpdate={onRestart}
        onToggleAutoCheck={onToggleAuto}
      />,
    );
    expect(screen.getByText(/Mất kết nối máy chủ\./i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Thử kiểm tra lại/i }));
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it('useAppUpdater handles realtime events, respects autoCheckOnStartup=false, and auto-checks after 4s when enabled', async () => {
    vi.useFakeTimers();

    function HookHarness() {
      const updater = useAppUpdater();
      return (
        <div>
          <span data-testid="upd-state">{updater.status.state}</span>
          <span data-testid="upd-pct">{updater.status.percent}</span>
          <button
            type="button"
            onClick={() => {
              void updater.toggleAutoCheck(false);
            }}
          >
            disable-auto-check
          </button>
        </div>
      );
    }

    // 1. autoCheckOnStartup = false -> never auto-checks after 4s
    getAppUpdateStatusMock.mockResolvedValueOnce(
      makeStatus({ autoCheckOnStartup: false, signingConfigured: true }),
    );
    render(<HookHarness />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getAppUpdateStatusMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(checkForAppUpdateMock).not.toHaveBeenCalled();

    // Realtime progress event updates state
    act(() => {
      updateListenerRef.current?.(makeStatus({ state: 'downloading', percent: 72 }));
    });
    expect(screen.getByTestId('upd-state').textContent).toBe('downloading');
    expect(screen.getByTestId('upd-pct').textContent).toBe('72');

    cleanup();

    // 2. toggleAutoCheck(false) before 4s cancels the scheduled startup check
    getAppUpdateStatusMock.mockResolvedValueOnce(
      makeStatus({ autoCheckOnStartup: true, signingConfigured: true }),
    );
    render(<HookHarness />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: 'disable-auto-check' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(checkForAppUpdateMock).not.toHaveBeenCalled();

    cleanup();

    // 3. autoCheckOnStartup = true && signingConfigured = true -> auto-checks after 4000ms
    getAppUpdateStatusMock.mockResolvedValueOnce(
      makeStatus({ autoCheckOnStartup: true, signingConfigured: true }),
    );
    checkForAppUpdateMock.mockResolvedValueOnce(
      makeStatus({ state: 'available', latestVersion: '0.6.0' }),
    );
    render(<HookHarness />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(checkForAppUpdateMock).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(checkForAppUpdateMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('upd-state').textContent).toBe('available');
  });

  it('OverlayApp NEVER invokes updater commands and NEVER renders updater buttons/pills', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/v1/health')) {
          return new Response(
            JSON.stringify({ status: 'healthy', version: '0.5.0', environment: 'test', uptime_seconds: 1, active_sessions: 1 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              environment: 'test',
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['vi-VN'],
              ai_access_mode: 'byok_direct',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/characters')) {
          return new Response(JSON.stringify({ characters: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ conversations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    render(<OverlayApp />);
    await waitFor(() => {
      expect(screen.getByLabelText('Nakano Miku')).toBeInTheDocument();
    });

    expect(getAppUpdateStatusMock).not.toHaveBeenCalled();
    expect(checkForAppUpdateMock).not.toHaveBeenCalled();
    expect(downloadAppUpdateMock).not.toHaveBeenCalled();
    expect(restartToApplyUpdateMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/Khởi động lại để cập nhật/i)).toBeNull();
    expect(screen.queryByText(/Có bản mới/i)).toBeNull();
  });

  it('Zero-Emoji check passes across AppUpdatePanel.tsx, TopGlassHeader.tsx, useAppUpdater.ts, and releaseNotes.ts', () => {
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for (const relPath of [
      '../components/AppUpdatePanel.tsx',
      '../components/TopGlassHeader.tsx',
      '../hooks/useAppUpdater.ts',
      '../lib/releaseNotes.ts',
    ]) {
      const src = fs.readFileSync(path.resolve(__dirname, relPath), 'utf-8');
      expect(emojiPattern.test(src)).toBe(false);
    }
  });

  it('PR #65: renders release notes safely in available/downloading/ready_to_restart and shows current changelog', () => {
    const markdownNotes = [
      '## Tính năng mới',
      '- Đọc tên bài hát tiếng Anh bằng Katakana tự nhiên.',
      '- <script>alert(1)</script><img src=x onerror=alert(1)>',
    ].join('\n');

    const { container, rerender } = render(
      <AppUpdatePanel
        status={makeStatus({
          state: 'available',
          latestVersion: '0.6.0',
          releaseNotes: markdownNotes,
        })}
        isBusy={false}
        onCheckForUpdates={vi.fn()}
        onDownloadUpdate={vi.fn()}
        onRestartToUpdate={vi.fn()}
        onToggleAutoCheck={vi.fn()}
      />,
    );

    expect(screen.getByText(/Thay đổi trong bản cập nhật v0\.6\.0/i)).toBeInTheDocument();
    expect(screen.getByText(/Đọc tên bài hát tiếng Anh bằng Katakana tự nhiên\./i)).toBeInTheDocument();
    expect(screen.getByText(/có gì mới ở phiên bản v0\.5\.0/i)).toBeInTheDocument();
    expect(screen.queryByText(/ed25519/i)).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();

    rerender(
      <AppUpdatePanel
        status={makeStatus({
          state: 'ready_to_restart',
          latestVersion: '0.6.0',
          releaseNotes: markdownNotes,
        })}
        isBusy={false}
        onCheckForUpdates={vi.fn()}
        onDownloadUpdate={vi.fn()}
        onRestartToUpdate={vi.fn()}
        onToggleAutoCheck={vi.fn()}
      />,
    );

    expect(screen.getByText(/Thay đổi trong bản cập nhật v0\.6\.0/i)).toBeInTheDocument();
    expect(screen.getByText(/Đọc tên bài hát tiếng Anh bằng Katakana tự nhiên\./i)).toBeInTheDocument();
  });
});
