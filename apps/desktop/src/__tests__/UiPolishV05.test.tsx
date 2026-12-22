import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharactersPanel } from '../components/CharactersPanel';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import { MemoryPanel } from '../components/MemoryPanel';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { TopGlassHeader } from '../components/TopGlassHeader';
import { useMemories } from '../hooks/useMemories';
import type { ProactiveStateHandle } from '../hooks/useProactive';
import type { CharacterSummary, SidecarConnectionInfo } from '../lib/types';

const TEST_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhân vật đồng hành trung tâm.',
  default_asset_id: 'neutral',
  asset_count: 1,
  outfits: ['school_uniform'],
  assets: [
    {
      asset_id: 'neutral',
      path: 'assets/core/neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'school_uniform',
      pose: 'default',
      action: 'none',
      asset_type: 'sprite',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
  ],
  fallbacks: {
    default_asset_id: 'neutral',
    emotion_fallbacks: { neutral: 'neutral' },
    state_fallbacks: { idle: 'neutral' },
  },
};

const CONNECTION: SidecarConnectionInfo = {
  host: '127.0.0.1',
  port: 8765,
  sessionToken: 'test-session-token-v05',
  version: '0.5.0',
};

const STUB_PROACTIVE: ProactiveStateHandle = {
  settings: null,
  reminders: [],
  events: [],
  lastEvaluateResult: null,
  isLoading: false,
  isSaving: false,
  errorMessage: null,
  feedbackMessage: null,
  clearMessages: vi.fn(),
  refresh: vi.fn(async () => {}),
  saveSettings: vi.fn(async () => true),
  createReminder: vi.fn(async () => true),
  completeReminder: vi.fn(async () => true),
  snoozeReminder: vi.fn(async () => true),
  deleteReminder: vi.fn(async () => true),
  evaluateNow: vi.fn(async () => null),
};

const MemoryHarness: React.FC<{ connection: SidecarConnectionInfo }> = ({ connection }) => {
  const mem = useMemories(connection, 'miku_nakano');
  return (
    <MemoryPanel
      memories={mem.memories}
      relationshipProfile={mem.relationshipProfile}
      changelog={mem.changelog}
      statusFilter={mem.statusFilter}
      typeFilter={mem.typeFilter}
      isLoading={mem.isLoading}
      isSaving={mem.isSaving}
      errorMessage={mem.errorMessage}
      lastErrorCode={mem.lastErrorCode}
      feedbackMessage={mem.feedbackMessage}
      onStatusFilterChange={mem.setStatusFilter}
      onTypeFilterChange={mem.setTypeFilter}
      onCreateMemory={mem.createMemory}
      onUpdateMemory={mem.updateMemory}
      onDeleteMemory={mem.deleteMemory}
      onUndoChange={mem.undoChange}
      onToggleMemoryEnabled={mem.toggleMemoryEnabled}
      onExportJson={mem.exportJson}
      onBackToStage={vi.fn()}
    />
  );
};

describe('v0.5.0 UI Polish regressions (PR #29)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders CharactersPanel with dock-panel-overlay glass frame (never dock-placeholder-panel)', () => {
    const { container } = render(
      <CharactersPanel
        character={TEST_CHARACTER}
        characters={[TEST_CHARACTER]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        activeAssetId="neutral"
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const section = container.querySelector('section[aria-label="Hồ sơ nhân vật"]');
    expect(section).not.toBeNull();
    expect(section).toHaveClass('dock-panel-overlay');
    expect(section).toHaveClass('characters-panel');
    expect(section).not.toHaveClass('dock-placeholder-panel');
  });

  it('clears MemoryPanel input box immediately on 400 sensitive_content_blocked while keeping zero-echo alert', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/v1/memories/changelog')) {
        return new Response(JSON.stringify({ entries: [], total: 0 }), { status: 200 });
      }
      if (url.includes('/api/v1/memories') && method === 'POST') {
        return new Response(
          JSON.stringify({
            detail: {
              error: 'sensitive_content_blocked',
              category: 'password_pin_otp',
              message: 'Blocked sensitive content',
            },
          }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          memories: [],
          total: 0,
          relationship_profile: {
            character_id: 'miku_nakano',
            bond_level: 1,
            bond_xp: 0,
            total_turns: 0,
            preferred_topics: [],
            memory_enabled: true,
            version: 1,
            updated_at: '2026-12-09T00:00:00Z',
          },
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryHarness connection={CONNECTION} />);

    await userEvent.click(await screen.findByRole('button', { name: /\+ Thêm ký ức/i }));
    const textarea = await screen.findByLabelText('Nội dung ký ức');
    await userEvent.type(textarea, 'mat khau la 12345678');
    expect(textarea).toHaveValue('mat khau la 12345678');

    await userEvent.click(screen.getByRole('button', { name: /^lưu$/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('bộ lọc an toàn');
    });
    expect(screen.getByRole('alert')).not.toHaveTextContent('12345678');
    expect(textarea).toHaveValue('');
  });

  it('deduplicates ja-JP in TopGlassHeader, deduplicates Bạn in MessengerChatPanel, and removes Task 1.4 copy in Settings', () => {
    render(
      <>
        <TopGlassHeader
          characterName="Nakano Miku"
          sidecarState="ready"
          host="127.0.0.1"
          port={8000}
          health={{
            status: 'healthy',
            version: '0.5.0',
            environment: 'development',
            uptime_seconds: 10,
            active_sessions: 1,
          }}
          config={{
            version: '0.5.0',
            environment: 'development',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          }}
          wsConnected={true}
          overlayState={{ visible: false, alwaysOnTop: true, clickThrough: false }}
          onToggleOverlay={vi.fn()}
          onToggleAlwaysOnTop={vi.fn()}
          onToggleClickThrough={vi.fn()}
        />
        <MessengerChatPanel
          characterId="miku_nakano"
          characterDisplayName="Nakano Miku"
          dialogueVi="Xin chào!"
          isThinking={false}
          missingKeyError={null}
          history={[
            {
              id: 'm1',
              role: 'user',
              speaker: 'Bạn',
              emotionLabel: 'Bạn',
              textJa: 'Xin chào Miku',
              textVi: 'Xin chào Miku',
              timestamp: '20:30',
            },
          ]}
          onSendMessage={vi.fn()}
          onOpenSettings={vi.fn()}
          onPlaceholderAction={vi.fn()}
        />
        <ProviderSettingsPanel
          profiles={[]}
          accessModes={[
            {
              mode: 'byok_direct',
              label: 'BYOK Direct (Tự dùng API Key)',
              status: 'available',
              description: 'Kết nối trực tiếp bằng API key.',
            },
            {
              mode: 'local',
              label: 'Local GPU (Chạy trên máy)',
              status: 'opt_in_planned',
              description: 'Local AI (Ollama / ONNX / Whisper).',
            },
          ]}
          supportedModels={{ gemini: ['gemini-2.5-flash'] }}
          vaultAvailable={true}
          vaultError={null}
          isLoading={false}
          isSubmitting={false}
          feedback={null}
          onSaveAndTest={vi.fn(async () => true)}
          onDeleteCredential={vi.fn(async () => true)}
          proactive={STUB_PROACTIVE}
          onBackToStage={vi.fn()}
        />
      </>,
    );

    const statusPill = screen.getAllByRole('status')[0];
    expect(statusPill).toHaveTextContent('Đã kết nối');
    expect(statusPill.getAttribute('title')).toContain('ja-JP/vi-VN');
    expect(statusPill.getAttribute('title')).not.toContain('ja-JP/ja-JP');
    expect(screen.queryByText(/BYOK Direct/i)).not.toBeInTheDocument();

    expect(screen.getAllByText('Xin chào Miku').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Bạn · Bạn')).not.toBeInTheDocument();

    expect(screen.queryByText(/Task 1\.4/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Milestone M5|ADR-009|Managed Gateway/i)).not.toBeInTheDocument();
  });
});
