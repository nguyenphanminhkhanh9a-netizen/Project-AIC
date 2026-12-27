import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { MemoryPanel } from '../components/MemoryPanel';
import { useMemories } from '../hooks/useMemories';
import * as tauriBridge from '../lib/tauriBridge';
import type { MemoryChangeLogPublic, RelationshipProfilePublic } from '../lib/types';

class Pr101FakeWebSocket {
  static OPEN = 1;
  static instances: Pr101FakeWebSocket[] = [];

  readonly url: string;
  readyState = Pr101FakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    Pr101FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-27T10:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 1 },
          }),
        }),
      );
    });
  }

  send(): void {
    // no-op
  }

  emitServerEnvelope(envelope: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
  }

  close(): void {
    this.readyState = 3;
  }
}

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('PR #101 Smart Memory & Minimalist Toasts', () => {
  let memoriesFetchCount = 0;
  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    Pr101FakeWebSocket.instances = [];
    memoriesFetchCount = 0;
    vi.stubGlobal('WebSocket', Pr101FakeWebSocket as unknown as typeof WebSocket);
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock-url'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    vi.spyOn(tauriBridge, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 18765,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });
    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 18765,
      sessionToken: 'test-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getAudioOutputRoute').mockResolvedValue({
      route: 'speaker',
      endpoint_name: 'Speakers',
      is_bluetooth: false,
      is_headphone_jack: false,
      form_factor: 'Speakers',
      detected_at_ms: 0,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const path = url.pathname;
        if (path === '/api/v1/health') {
          return createJsonResponse({
            status: 'healthy',
            version: '0.5.0',
            environment: 'development',
            uptime_seconds: 1,
            active_sessions: 1,
          });
        }
        if (path === '/api/v1/config') {
          return createJsonResponse({
            version: '0.5.0',
            environment: 'development',
            default_output_language: 'ja-JP',
            default_subtitle_languages: ['ja-JP', 'vi-VN'],
            ai_access_mode: 'byok_direct',
          });
        }
        if (path === '/api/v1/characters') {
          return createJsonResponse({
            total: 1,
            characters: [
              {
                character_id: 'miku_nakano',
                display_name: 'Nakano Miku',
                schema_version: '1.0',
                default_locale: 'ja-JP',
                default_outfit: 'school_uniform',
                description: 'Third sister',
                default_asset_id: 'miku_core_idle_neutral',
                asset_count: 1,
                outfits: ['school_uniform'],
                fallbacks: {
                  default_asset_id: 'miku_core_idle_neutral',
                  emotion_fallbacks: {},
                  state_fallbacks: {},
                },
                render_mode: 'static',
                has_vn_rig: false,
                vn_outfits: [],
                assets: [],
              },
            ],
          });
        }
        if (path === '/api/v1/characters/miku_nakano') {
          return createJsonResponse({
            character_id: 'miku_nakano',
            display_name: 'Nakano Miku',
            schema_version: '1.0',
            default_locale: 'ja-JP',
            default_outfit: 'school_uniform',
            description: 'Third sister',
            default_asset_id: 'miku_core_idle_neutral',
            asset_count: 0,
            outfits: ['school_uniform'],
            fallbacks: {
              default_asset_id: 'miku_core_idle_neutral',
              emotion_fallbacks: {},
              state_fallbacks: {},
            },
            render_mode: 'static',
            has_vn_rig: false,
            vn_outfits: [],
            assets: [],
          });
        }
        if (path === '/api/v1/memories') {
          memoriesFetchCount += 1;
          return createJsonResponse({
            memories: [],
            relationship_profile: {
              character_id: 'miku_nakano',
              bond_level: 1,
              total_turns: 5,
              companion_days: 14,
              preferred_topics: ['Trà ô long'],
              memory_enabled: true,
              auto_extract_enabled: true,
              updated_at: '2026-12-27T10:00:00Z',
            },
            changelog: [],
          });
        }
        if (path === '/api/v1/providers/profiles') {
          return createJsonResponse({
            profiles: [],
            active_mode: 'byok_direct',
            supported_providers: [],
          });
        }
        if (path === '/api/v1/providers') {
          return createJsonResponse({
            providers: [],
            profiles: [],
            active_mode: 'byok_direct',
          });
        }
        if (path === '/api/v1/proactive') {
          return createJsonResponse({
            settings: {
              character_id: 'miku_nakano',
              enabled: true,
              quiet_hours_enabled: false,
              quiet_hours_start: '23:00',
              quiet_hours_end: '07:00',
              bedtime_enabled: false,
              bedtime_time: '23:30',
              inactivity_enabled: false,
              inactivity_minutes: 60,
              timezone: 'Asia/Ho_Chi_Minh',
            },
            rules: {
              character_id: 'miku_nakano',
              enabled: true,
              quiet_hours_enabled: false,
              quiet_hours_start: '23:00',
              quiet_hours_end: '07:00',
              bedtime_enabled: false,
              bedtime_time: '23:30',
              inactivity_enabled: false,
              inactivity_minutes: 60,
              timezone: 'Asia/Ho_Chi_Minh',
            },
            reminders: [],
            pending_events: [],
          });
        }
        if (path === '/api/v1/addressing') {
          return createJsonResponse({
            user_name: 'Khánh',
            user_pronoun: 'anh',
            assistant_pronoun: 'em',
            ja_honorific: 'san',
            onboarding_completed: true,
          });
        }
        if (path === '/api/v1/scenes') {
          return createJsonResponse({
            active_preset_scene: 'default',
            active_custom_scene_id: null,
            scenes: [],
          });
        }
        if (path === '/api/v1/songs') {
          return createJsonResponse({
            songs: [],
            settings: { music_volume: 0.7, comfort_offer_enabled: true },
          });
        }
        if (path.startsWith('/api/v1/characters/miku_nakano/assets/')) {
          return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), {
            status: 200,
          });
        }
        return createJsonResponse({});
      }),
    );
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: origCreateObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: origRevokeObjectURL,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prefers backend companion_days over local fallback in MemoryPanel', () => {
    const profile: RelationshipProfilePublic = {
      character_id: 'miku_nakano',
      bond_level: 2,
      total_turns: 3,
      companion_days: 42,
      preferred_topics: ['Matcha'],
      memory_enabled: true,
      auto_extract_enabled: true,
      updated_at: '2026-12-27T10:00:00Z',
    };

    render(
      <MemoryPanel
        characterName="Nakano Miku"
        memories={[]}
        relationshipProfile={profile}
        changelog={[]}
        statusFilter="active"
        typeFilter="all"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        feedbackMessage={null}
        onStatusFilterChange={vi.fn()}
        onTypeFilterChange={vi.fn()}
        onCreateMemory={vi.fn().mockResolvedValue(true)}
        onUpdateMemory={vi.fn().mockResolvedValue(true)}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={vi.fn().mockResolvedValue(true)}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.getByText('42')).toBeInTheDocument();
  });

  it('renders minimalist info toast for reminder.create/update and navigates to Reminders on click', async () => {
    render(<App />);
    await waitFor(() => expect(Pr101FakeWebSocket.instances.length).toBeGreaterThan(0));
    const ws = Pr101FakeWebSocket.instances[0];

    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'evt-rem-1',
      timestamp: '2026-12-27T10:01:00Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't-1',
      type: 'app.action',
      payload: {
        action: 'reminder.create',
        reminder: {
          id: 'rem-1',
          title: 'Uống nước',
          due_at: '2026-12-27T12:00:00Z',
          repeat_rule: 'none',
          status: 'pending',
        },
      },
    });

    const toastTitle = await screen.findByText('Đã tạo nhắc nhở');
    const toastEl = toastTitle.closest('.floating-toast');
    expect(toastEl).not.toBeNull();
    expect(toastEl?.classList.contains('floating-toast--info')).toBe(true);

    fireEvent.click(toastTitle);
    await waitFor(() => {
      expect(screen.getAllByText(/Nhắc nhở/i).length).toBeGreaterThan(0);
    });
  });

  it('refreshes memories and shows clickable info toast for memory.create/update/delete', async () => {
    render(<App />);
    await waitFor(() => expect(Pr101FakeWebSocket.instances.length).toBeGreaterThan(0));
    await waitFor(() => expect(memoriesFetchCount).toBeGreaterThan(0));
    const initialCount = memoriesFetchCount;
    const ws = Pr101FakeWebSocket.instances[0];

    ws.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'evt-mem-1',
      timestamp: '2026-12-27T10:02:00Z',
      conversation_id: 'm0-main-stage-session',
      turn_id: 't-2',
      type: 'app.action',
      payload: {
        action: 'memory.create',
        memory: {
          id: 'mem-1',
          content: 'Nuôi mèo mun',
          memory_type: 'fact',
        },
      },
    });

    const toastTitle = await screen.findByText('Đã ghi nhớ');
    const toastEl = toastTitle.closest('.floating-toast');
    expect(toastEl?.classList.contains('floating-toast--info')).toBe(true);
    await waitFor(() => expect(memoriesFetchCount).toBeGreaterThan(initialCount));

    fireEvent.click(toastTitle);
    await waitFor(() => {
      expect(screen.getByText('14')).toBeInTheDocument();
    });
  });

  it('orders MemoryPanel timeline groups strictly newest-first (Hôm nay -> Hôm qua -> Tuần này -> 30 ngày qua -> Tháng)', () => {
    const now = new Date();
    const makeLocalIso = (daysAgo: number, hour: number, minute: number) => {
      const d = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - daysAgo,
        hour,
        minute,
        0,
      );
      return d.toISOString();
    };

    const baseMemory = {
      character_id: 'miku_nakano',
      memory_type: 'fact' as const,
      memory_key: null,
      confidence: 0.9,
      sensitivity: 'non_sensitive' as const,
      status: 'active' as const,
      source_message_ids: [],
    };

    const memories = [
      {
        ...baseMemory,
        id: 'm-45d',
        content: 'Kỷ niệm 45 ngày trước',
        importance: 0.95,
        created_at: makeLocalIso(45, 12, 0),
        updated_at: makeLocalIso(45, 12, 0),
      },
      {
        ...baseMemory,
        id: 'm-today-early',
        content: 'Sáng sớm chạy bộ',
        importance: 0.5,
        created_at: makeLocalIso(0, 9, 0),
        updated_at: makeLocalIso(0, 9, 0),
      },
      {
        ...baseMemory,
        id: 'm-18d',
        content: 'Chuyện 18 ngày trước',
        importance: 0.9,
        created_at: makeLocalIso(18, 15, 0),
        updated_at: makeLocalIso(18, 15, 0),
      },
      {
        ...baseMemory,
        id: 'm-week',
        content: 'Ôn thi AWS tuần này',
        importance: 0.95,
        created_at: makeLocalIso(5, 14, 0),
        updated_at: makeLocalIso(5, 14, 0),
      },
      {
        ...baseMemory,
        id: 'm-yesterday',
        content: 'Hôm qua uống matcha',
        importance: 0.6,
        created_at: makeLocalIso(1, 16, 0),
        updated_at: makeLocalIso(1, 16, 0),
      },
      {
        ...baseMemory,
        id: 'm-today-evening',
        content: 'Pha trà ấm buổi tối',
        importance: 0.7,
        created_at: makeLocalIso(0, 20, 30),
        updated_at: makeLocalIso(0, 20, 30),
      },
    ];

    const { container } = render(
      <MemoryPanel
        characterName="Nakano Miku"
        memories={memories}
        relationshipProfile={null}
        changelog={[]}
        statusFilter="active"
        typeFilter="all"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        feedbackMessage={null}
        onStatusFilterChange={vi.fn()}
        onTypeFilterChange={vi.fn()}
        onCreateMemory={vi.fn().mockResolvedValue(true)}
        onUpdateMemory={vi.fn().mockResolvedValue(true)}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={vi.fn().mockResolvedValue(true)}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    const text = container.textContent ?? '';
    expect(text).not.toContain('Tối nay');
    const idxToday = text.indexOf('Hôm nay');
    const idxYesterday = text.indexOf('Hôm qua');
    const idxThisWeek = text.indexOf('Tuần này');
    const idx30Days = text.indexOf('30 ngày qua');
    const idxMonth = text.indexOf('Tháng ');
    expect(idxToday).toBeGreaterThan(-1);
    expect(idxYesterday).toBeGreaterThan(idxToday);
    expect(idxThisWeek).toBeGreaterThan(idxYesterday);
    expect(idx30Days).toBeGreaterThan(idxThisWeek);
    expect(idxMonth).toBeGreaterThan(idx30Days);

    // Within Hôm nay, 20:30 must come before 09:00
    const idxEvening = text.indexOf('Pha trà ấm buổi tối');
    const idxEarly = text.indexOf('Sáng sớm chạy bộ');
    expect(idxEvening).toBeGreaterThan(-1);
    expect(idxEarly).toBeGreaterThan(idxEvening);
  });

  it('shows quoted changelog content with Vietnamese reasons and hides Edit/Delete on deleted memories', () => {
    const nowIso = new Date().toISOString();
    const deletedMemory = {
      id: 'm-del-1',
      character_id: 'miku_nakano',
      memory_type: 'preference' as const,
      memory_key: null,
      content: 'vua thích uống trà ô long',
      importance: 0.7,
      confidence: 0.9,
      sensitivity: 'non_sensitive' as const,
      status: 'deleted' as const,
      source_message_ids: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    const changelog: MemoryChangeLogPublic[] = [
      {
        log_id: 'log-del-1',
        memory_id: 'm-del-1',
        action: 'delete',
        actor: 'assistant',
        version: 2,
        reason: 'chat_action_delete',
        previous_snapshot_json: { content: 'vua thích uống trà ô long' },
        new_snapshot_json: null,
        created_at: nowIso,
      },
      {
        log_id: 'log-upd-1',
        memory_id: 'm-upd-1',
        action: 'update',
        actor: 'assistant',
        version: 2,
        reason: 'chat_action_update',
        previous_snapshot_json: { content: 'Uống trà sáng' },
        new_snapshot_json: { content: 'Uống matcha sáng' },
        created_at: nowIso,
      },
    ];

    render(
      <MemoryPanel
        characterName="Nakano Miku"
        memories={[deletedMemory]}
        relationshipProfile={null}
        changelog={changelog}
        statusFilter="deleted"
        typeFilter="all"
        isLoading={false}
        isSaving={false}
        errorMessage={null}
        feedbackMessage={null}
        onStatusFilterChange={vi.fn()}
        onTypeFilterChange={vi.fn()}
        onCreateMemory={vi.fn().mockResolvedValue(true)}
        onUpdateMemory={vi.fn().mockResolvedValue(true)}
        onDeleteMemory={vi.fn().mockResolvedValue(true)}
        onUndoChange={vi.fn().mockResolvedValue(true)}
        onToggleMemoryEnabled={vi.fn().mockResolvedValue(true)}
        onExportJson={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Sửa' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xoá' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Lịch sử chỉnh sửa & Hoàn tác/i }));
    expect(screen.getByText('“vua thích uống trà ô long”')).toBeInTheDocument();
    expect(screen.getByText('“Uống trà sáng” → “Uống matcha sáng”')).toBeInTheDocument();
    expect(screen.getByText(/xoá qua trò chuyện/i)).toBeInTheDocument();
    expect(screen.getByText(/sửa qua trò chuyện/i)).toBeInTheDocument();
    expect(screen.queryByText(/chat_action_delete/i)).toBeNull();
    expect(screen.queryByText(/chat_action_update/i)).toBeNull();
  });

  it('defaults useMemories statusFilter to active and avoids duplicate active list fetch', async () => {
    const memoryUrls: string[] = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(input);
        const url = new URL(urlStr);
        if (url.pathname === '/api/v1/memories') {
          memoryUrls.push(urlStr);
        }
        return (baseFetch as typeof fetch)(input, init);
      }),
    );

    const conn = {
      host: '127.0.0.1',
      port: 18765,
      sessionToken: 'test-token',
      version: '0.5.0',
    };
    const { result } = renderHook(() => useMemories(conn, 'miku_nakano'));

    expect(result.current.statusFilter).toBe('active');
    await waitFor(() => expect(memoryUrls.length).toBe(1));
    expect(memoryUrls[0]).toContain('status=active');
    expect(memoryUrls[0]).not.toContain('limit=4');
  });
});
