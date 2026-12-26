import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import * as tauriBridge from '../lib/tauriBridge';
import type {
  M4MemoryStatus,
  M4MemoryType,
  MemoryChangeLogPublic,
  MemoryPublic,
  RelationshipProfilePublic,
} from '../lib/types';

class MemoryTestWebSocket {
  static OPEN = 1;
  static instances: MemoryTestWebSocket[] = [];

  readonly url: string;
  readyState = MemoryTestWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MemoryTestWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-09T09:00:00Z',
            conversation_id: 'm0-main-stage-session',
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 1 },
          }),
        }),
      );
    });
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  emitServerEnvelope(envelope: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
  }

  close(): void {
    this.readyState = 3;
  }
}

interface MockMemoryStore {
  profile: RelationshipProfilePublic;
  memories: MemoryPublic[];
  changelog: MemoryChangeLogPublic[];
  listCalls: string[];
  createBodies: Array<Record<string, unknown>>;
  patchBodies: Array<{ id: string; body: Record<string, unknown> }>;
  deletedIds: string[];
  undoLogIds: string[];
  settingsBodies: Array<Record<string, unknown>>;
  exportCalls: number;
  blockSensitiveMode: boolean;
}

function createInitialStore(overrides?: Partial<MockMemoryStore>): MockMemoryStore {
  return {
    profile: {
      character_id: 'miku_nakano',
      bond_level: 4,
      bond_xp: 64,
      total_turns: 18,
      preferred_topics: ['trà matcha', 'âm nhạc'],
      memory_enabled: true,
      version: 3,
      updated_at: '2026-12-09T09:00:00Z',
    },
    memories: [
      {
        id: 'mem-1',
        character_id: 'miku_nakano',
        memory_type: 'preference',
        memory_key: 'favorite_drink',
        content: 'Thích uống matcha latte ít đường vào buổi chiều',
        source_message_ids: ['msg-1'],
        confidence: 0.92,
        importance: 0.8,
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'auto_extractor',
        change_reason: 'extracted_from_turn',
        created_at: '2026-12-09T08:00:00Z',
        updated_at: '2026-12-09T08:00:00Z',
      },
      {
        id: 'mem-2',
        character_id: 'miku_nakano',
        memory_type: 'goal',
        memory_key: 'jlpt_goal',
        content: 'Đang ôn thi JLPT N2 trong năm nay',
        source_message_ids: ['msg-2'],
        confidence: 0.88,
        importance: 0.9,
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'user',
        change_reason: 'manual_create',
        created_at: '2026-12-09T08:10:00Z',
        updated_at: '2026-12-09T08:10:00Z',
      },
      {
        id: 'mem-3',
        character_id: 'miku_nakano',
        memory_type: 'fact',
        memory_key: 'hometown_old',
        content: 'Từng sống ở Đà Nẵng',
        source_message_ids: [],
        confidence: 0.55,
        importance: 0.4,
        status: 'low_confidence',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'auto_extractor',
        change_reason: 'extracted_from_turn',
        created_at: '2026-12-09T08:20:00Z',
        updated_at: '2026-12-09T08:20:00Z',
      },
    ],
    changelog: [
      {
        log_id: 'log-1',
        memory_id: 'mem-1',
        action: 'create',
        actor: 'auto_extractor',
        version: 1,
        reason: 'extracted_from_turn',
        previous_snapshot_json: null,
        new_snapshot_json: { content: 'Thích uống matcha latte ít đường vào buổi chiều' },
        created_at: '2026-12-09T08:00:00Z',
      },
    ],
    listCalls: [],
    createBodies: [],
    patchBodies: [],
    deletedIds: [],
    undoLogIds: [],
    settingsBodies: [],
    exportCalls: 0,
    blockSensitiveMode: false,
    ...overrides,
  };
}

function installStatefulFetchStub(store: MockMemoryStore) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    const parsedUrl = new URL(urlStr);
    const path = parsedUrl.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (path === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 2.0,
          active_sessions: 1,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/config') {
      return new Response(
        JSON.stringify({
          version: '0.5.0',
          environment: 'development',
          default_output_language: 'ja-JP',
          default_subtitle_languages: ['ja-JP', 'vi-VN'],
          ai_access_mode: 'byok_direct',
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/characters') {
      return new Response(
        JSON.stringify({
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
              assets: [
                {
                  asset_id: 'miku_core_idle_neutral',
                  path: 'assets/core/idle_neutral.webp',
                  format: 'webp',
                  state: 'idle',
                  emotion: 'neutral',
                  intensity: 0.5,
                  outfit: 'school_uniform',
                  pose: 'standing',
                  action: 'idle',
                  asset_type: 'sprite_full',
                  is_core: true,
                  status: 'ready',
                  tags: [],
                  priority: 100,
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/providers/profiles') {
      return new Response(
        JSON.stringify({
          profiles: [],
          access_modes: [
            {
              mode: 'byok_direct',
              label: 'BYOK Direct (Tự dùng API Key)',
              status: 'available',
              description: 'Direct BYOK',
            },
          ],
          supported_models: { gemini: ['gemini-2.5-flash'] },
          vault_available: true,
          vault_error: null,
        }),
        { status: 200 },
      );
    }

    if (path.startsWith('/api/v1/conversations/') && path.endsWith('/messages')) {
      return new Response(JSON.stringify({ detail: { error: 'conversation_not_found' } }), {
        status: 404,
      });
    }

    // M4 Memory endpoints
    if (path === '/api/v1/memories' && method === 'GET') {
      store.listCalls.push(`${path}${parsedUrl.search}`);
      const statusParam = parsedUrl.searchParams.get('status') as M4MemoryStatus | null;
      const typeParam = parsedUrl.searchParams.get('memory_type') as M4MemoryType | null;
      const limitParam = parsedUrl.searchParams.get('limit');

      let filtered = [...store.memories];
      if (statusParam) {
        filtered = filtered.filter((m) => m.status === statusParam);
      }
      if (typeParam) {
        filtered = filtered.filter((m) => m.memory_type === typeParam);
      }
      if (limitParam) {
        const limitNum = Number(limitParam);
        if (!Number.isNaN(limitNum)) {
          filtered = filtered.slice(0, limitNum);
        }
      }

      return new Response(
        JSON.stringify({
          memories: filtered,
          relationship_profile: store.profile,
          total: filtered.length,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/memories' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.createBodies.push(body);
      const content = String(body.content ?? '');

      if (store.blockSensitiveMode || content.includes('AIzaSy')) {
        return new Response(
          JSON.stringify({
            detail: {
              error: 'sensitive_content_blocked',
              category: 'api_key',
              message: 'Sensitive content blocked by safety policy',
            },
          }),
          { status: 400 },
        );
      }

      const newMem: MemoryPublic = {
        id: `mem-new-${store.memories.length + 1}`,
        character_id: String(body.character_id ?? 'miku_nakano'),
        memory_type: (body.memory_type as M4MemoryType) ?? 'preference',
        memory_key: String(body.memory_key ?? `manual_${store.memories.length + 1}`),
        content,
        source_message_ids: [],
        confidence: 1.0,
        importance: Number(body.importance ?? 0.7),
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'user',
        change_reason: String(body.reason ?? 'manual_create'),
        created_at: '2026-12-09T09:05:00Z',
        updated_at: '2026-12-09T09:05:00Z',
      };
      store.memories = [newMem, ...store.memories];
      store.changelog = [
        {
          log_id: `log-create-${store.changelog.length + 1}`,
          memory_id: newMem.id,
          action: 'create',
          actor: 'user',
          version: 1,
          reason: newMem.change_reason,
          previous_snapshot_json: null,
          new_snapshot_json: { content: newMem.content },
          created_at: '2026-12-09T09:05:00Z',
        },
        ...store.changelog,
      ];
      return new Response(JSON.stringify(newMem), { status: 201 });
    }

    if (path === '/api/v1/memories/changelog' && method === 'GET') {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          entries: store.changelog,
          total: store.changelog.length,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/memories/settings' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.settingsBodies.push(body);
      store.profile = {
        ...store.profile,
        memory_enabled: Boolean(body.memory_enabled),
        version: store.profile.version + 1,
        updated_at: '2026-12-09T09:10:00Z',
      };
      return new Response(JSON.stringify(store.profile), { status: 200 });
    }

    if (path === '/api/v1/memories/export' && method === 'GET') {
      store.exportCalls += 1;
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          exported_at: '2026-12-09T09:12:00Z',
          relationship_profile: store.profile,
          memories: store.memories,
          change_log: store.changelog,
        }),
        { status: 200 },
      );
    }

    if (path.startsWith('/api/v1/memories/undo/') && method === 'POST') {
      const logId = decodeURIComponent(path.replace('/api/v1/memories/undo/', ''));
      store.undoLogIds.push(logId);
      const targetLog = store.changelog.find((c) => c.log_id === logId);
      const targetMem = store.memories.find((m) => m.id === targetLog?.memory_id) ?? store.memories[0];
      if (targetMem) {
        const restored: MemoryPublic = {
          ...targetMem,
          content: 'Thích uống trà xanh rang hojicha vào buổi tối',
          status: 'active',
          version: targetMem.version + 1,
          updated_by: 'user',
          change_reason: 'user_undo',
          updated_at: '2026-12-09T09:15:00Z',
        };
        store.memories = store.memories.map((m) => (m.id === restored.id ? restored : m));
        store.changelog = [
          {
            log_id: `log-undo-${store.changelog.length + 1}`,
            memory_id: restored.id,
            action: 'undo',
            actor: 'user',
            version: restored.version,
            reason: 'user_undo',
            previous_snapshot_json: { content: targetMem.content },
            new_snapshot_json: { content: restored.content },
            created_at: '2026-12-09T09:15:00Z',
          },
          ...store.changelog,
        ];
        return new Response(JSON.stringify(restored), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404 });
    }

    if (path.startsWith('/api/v1/memories/') && method === 'PATCH') {
      const memId = decodeURIComponent(path.replace('/api/v1/memories/', ''));
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.patchBodies.push({ id: memId, body });

      const existing = store.memories.find((m) => m.id === memId);
      if (!existing) {
        return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404 });
      }
      const updated: MemoryPublic = {
        ...existing,
        content: typeof body.content === 'string' ? body.content : existing.content,
        importance: typeof body.importance === 'number' ? body.importance : existing.importance,
        status: (body.status as M4MemoryStatus | undefined) ?? existing.status,
        version: existing.version + 1,
        updated_by: 'user',
        change_reason: String(body.reason ?? 'user_edit'),
        updated_at: '2026-12-09T09:08:00Z',
      };
      store.memories = store.memories.map((m) => (m.id === memId ? updated : m));
      store.changelog = [
        {
          log_id: `log-edit-${store.changelog.length + 1}`,
          memory_id: memId,
          action: 'update',
          actor: 'user',
          version: updated.version,
          reason: updated.change_reason,
          previous_snapshot_json: { content: existing.content },
          new_snapshot_json: { content: updated.content },
          created_at: '2026-12-09T09:08:00Z',
        },
        ...store.changelog,
      ];
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    if (path.startsWith('/api/v1/memories/') && method === 'DELETE') {
      const memId = decodeURIComponent(path.replace('/api/v1/memories/', ''));
      store.deletedIds.push(memId);
      const existing = store.memories.find((m) => m.id === memId);
      if (!existing) {
        return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404 });
      }
      const softDeleted: MemoryPublic = {
        ...existing,
        status: 'deleted',
        version: existing.version + 1,
        updated_by: 'user',
        change_reason: 'user_delete',
        updated_at: '2026-12-09T09:09:00Z',
      };
      store.memories = store.memories.map((m) => (m.id === memId ? softDeleted : m));
      store.changelog = [
        {
          log_id: `log-del-${store.changelog.length + 1}`,
          memory_id: memId,
          action: 'delete',
          actor: 'user',
          version: softDeleted.version,
          reason: 'user_delete',
          previous_snapshot_json: { status: existing.status },
          new_snapshot_json: { status: 'deleted' },
          created_at: '2026-12-09T09:09:00Z',
        },
        ...store.changelog,
      ];
      return new Response(JSON.stringify({ deleted: true, memory: softDeleted }), { status: 200 });
    }

    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
  });
}

describe('Memory Dashboard & Live Relationship HUD (M4 Task 4.2)', () => {
  beforeEach(() => {
    MemoryTestWebSocket.instances = [];

    vi.spyOn(tauriBridge, 'getSidecarStatus').mockResolvedValue({
      state: 'ready',
      host: '127.0.0.1',
      port: 54321,
      version: '0.5.0',
      errorMessage: null,
      recentStderr: [],
    });
    vi.spyOn(tauriBridge, 'getSidecarConnection').mockResolvedValue({
      host: '127.0.0.1',
      port: 54321,
      sessionToken: 'ram-only-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: false,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', MemoryTestWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders live journey stats and top active memories in Nhân vật & Ký ức without Bond Lv or M2 Preview fallbacks', async () => {
    const store = createInitialStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);

    expect(screen.queryByLabelText('Bảng trạng thái đồng hành')).not.toBeInTheDocument();

    // Nhân vật tab opens with pinned menu & zero Bond Lv
    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: /Nhân vật/i }));
    const charPanel = await screen.findByLabelText('Hồ sơ nhân vật');
    expect(within(charPanel).getByText('Đang ở cùng bạn')).toBeInTheDocument();
    expect(within(charPanel).queryByText(/Thân thiết Lv/i)).not.toBeInTheDocument();

    // Switch directly to Ký ức via pinned menu (no need to re-click Menu)
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const memPanel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');
    await waitFor(() => {
      expect(
        within(memPanel).getByText(/Thích uống matcha latte ít đường vào buổi chiều/),
      ).toBeInTheDocument();
      expect(within(memPanel).getByText(/Đang ôn thi JLPT N2 trong năm nay/)).toBeInTheDocument();
      const turnsStat = within(memPanel).getByText('trò chuyện').closest('.mem-journey-stat');
      expect(turnsStat).not.toBeNull();
      expect(within(turnsStat as HTMLElement).getByText('18')).toBeInTheDocument();
    });

    // Ensure Bond Lv and legacy M2 static fallbacks are completely gone
    expect(screen.queryByText(/M2 Preview/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Bond Lv/i)).not.toBeInTheDocument();
    expect(screen.queryByText('78%')).not.toBeInTheDocument();
  });

  it('shows paused switch in Ký ức when memory_enabled is false', async () => {
    const store = createInitialStore({
      profile: {
        character_id: 'miku_nakano',
        bond_level: 2,
        bond_xp: 25,
        total_turns: 5,
        preferred_topics: [],
        memory_enabled: false,
        version: 2,
        updated_at: '2026-12-09T09:00:00Z',
      },
      memories: [],
    });
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const panel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');
    await waitFor(() => {
      expect(within(panel).getByText('5')).toBeInTheDocument();
      expect(
        within(panel).getByRole('switch', { name: 'Bật/Tắt ghi nhớ tự động' }),
      ).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('supports MemoryPanel CRUD: create manual memory, filter by status/type, inline edit, and soft delete', async () => {
    const store = createInitialStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const panel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');

    // 1. Create manual memory (memory_key hidden -> always null)
    await user.click(within(panel).getByRole('button', { name: /\+ Thêm ký ức/i }));
    const typeRadios = within(panel).getByRole('radiogroup', { name: 'Loại ký ức' });
    await user.click(within(typeRadios).getByRole('radio', { name: 'Thói quen' }));
    await user.type(
      within(panel).getByLabelText('Nội dung ký ức'),
      'Thường nghe nhạc lofi lúc 22h tối',
    );
    await user.click(within(panel).getByRole('button', { name: /^lưu$/i }));

    await waitFor(() => {
      expect(store.createBodies.length).toBe(1);
    });
    expect(store.createBodies[0]).toMatchObject({
      character_id: 'miku_nakano',
      memory_type: 'routine',
      content: 'Thường nghe nhạc lofi lúc 22h tối',
    });
    expect(store.createBodies[0]?.memory_key).toBeUndefined();
    await waitFor(() => {
      expect(within(panel).getByText('Thường nghe nhạc lofi lúc 22h tối')).toBeInTheDocument();
    });

    // 2. Filter by status and memory_type
    await user.selectOptions(within(panel).getByLabelText('Lọc theo trạng thái'), 'low_confidence');
    await waitFor(() => {
      expect(
        store.listCalls.some(
          (call) => call.includes('status=low_confidence') && !call.includes('memory_type='),
        ),
      ).toBe(true);
      expect(within(panel).getByText('Từng sống ở Đà Nẵng')).toBeInTheDocument();
      expect(within(panel).queryByText('Thường nghe nhạc lofi lúc 22h tối')).not.toBeInTheDocument();
    });

    await user.selectOptions(within(panel).getByLabelText('Lọc theo trạng thái'), 'active');
    const typeFilterGroup = within(panel).getByRole('group', { name: 'Lọc theo loại' });
    await user.click(within(typeFilterGroup).getByRole('button', { name: 'Thói quen' }));
    await waitFor(() => {
      expect(
        store.listCalls.some(
          (call) => call.includes('status=active') && call.includes('memory_type=routine'),
        ),
      ).toBe(true);
      expect(within(panel).getByText('Thường nghe nhạc lofi lúc 22h tối')).toBeInTheDocument();
      expect(within(panel).queryByText('Đang ôn thi JLPT N2 trong năm nay')).not.toBeInTheDocument();
    });

    // Reset filter to all
    await user.selectOptions(within(panel).getByLabelText('Lọc theo trạng thái'), 'all');
    await user.click(within(typeFilterGroup).getByRole('button', { name: 'Tất cả' }));
    await waitFor(() => {
      expect(within(panel).getByText('Đang ôn thi JLPT N2 trong năm nay')).toBeInTheDocument();
    });

    // 3. Inline edit the newly created memory
    const targetCard = within(panel)
      .getByText('Thường nghe nhạc lofi lúc 22h tối')
      .closest('article') as HTMLElement;
    await user.click(within(targetCard).getByRole('button', { name: 'Sửa' }));

    const editInput = within(panel).getByLabelText('Chỉnh sửa nội dung ký ức');
    await user.clear(editInput);
    await user.type(editInput, 'Thường nghe nhạc jazz nhẹ lúc 22h30');
    await user.click(within(targetCard).getByRole('button', { name: 'Lưu' }));

    await waitFor(() => {
      expect(store.patchBodies.length).toBe(1);
    });
    expect(store.patchBodies[0].body).toMatchObject({
      content: 'Thường nghe nhạc jazz nhẹ lúc 22h30',
      reason: 'user_edit',
    });
    await waitFor(() => {
      expect(within(panel).getByText('Thường nghe nhạc jazz nhẹ lúc 22h30')).toBeInTheDocument();
    });

    // 4. Soft delete the memory
    const editedCard = within(panel)
      .getByText('Thường nghe nhạc jazz nhẹ lúc 22h30')
      .closest('article') as HTMLElement;
    await user.click(within(editedCard).getByRole('button', { name: 'Xoá' }));

    await waitFor(() => {
      expect(store.deletedIds).toContain(store.memories[0].id);
    });
    await waitFor(() => {
      expect(
        screen.getByText(/Đã xoá một ký ức\./),
      ).toBeInTheDocument();
      expect(screen.getByText('Có thể hoàn tác trong Lịch sử')).toBeInTheDocument();
    });

    // 5. Performing another memory action must clear the stale undo subtitle
    await user.click(
      within(panel).getByRole('switch', { name: 'Bật/Tắt ghi nhớ tự động' }),
    );
    await waitFor(() => {
      expect(screen.getByText('Đã tạm tắt ghi nhớ tự động.')).toBeInTheDocument();
    });
    expect(screen.queryByText('Có thể hoàn tác trong Lịch sử')).not.toBeInTheDocument();
  });

  it('handles 400 sensitive_content_blocked with Vietnamese safety alert and zero-echo guarantee', async () => {
    const store = createInitialStore({ blockSensitiveMode: true });
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    await screen.findByLabelText('Khung nhắn tin với Nakano Miku');

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const panel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');

    const sensitiveInput = 'AIzaSyFakeSecretKey1234567890';
    await user.click(within(panel).getByRole('button', { name: /\+ Thêm ký ức/i }));
    await user.type(within(panel).getByLabelText('Nội dung ký ức'), sensitiveInput);
    await user.click(within(panel).getByRole('button', { name: /^lưu$/i }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/bộ lọc an toàn/i);
    expect(alert.textContent).toMatch(/API key hoặc token bí mật/i);
    // Zero-echo: the sensitive token must NEVER appear in the alert, memory cards, or HUD
    expect(alert.textContent).not.toContain(sensitiveInput);
    expect(alert.textContent).not.toContain('AIzaSy');
    const cardsSection = panel.querySelector('.memory-cards-section') as HTMLElement;
    expect(cardsSection.textContent).not.toContain(sensitiveInput);
    expect(cardsSection.textContent).not.toContain('AIzaSy');
    expect(panel.textContent).not.toContain(sensitiveInput);
  });

  it('displays changelog entries, executes Undo, toggles memory_enabled, and exports JSON with Blob URL revocation', async () => {
    const store = createInitialStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const panel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');

    // 1. Collapsible Changelog & Undo
    const changelogToggle = within(panel).getByRole('button', {
      name: /Lịch sử chỉnh sửa & Hoàn tác/i,
    });
    expect(changelogToggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(changelogToggle);
    expect(changelogToggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(panel).getByText(/Đã thêm · tự động/i)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: /^hoàn tác$/i }));

    await waitFor(() => {
      expect(store.undoLogIds).toEqual(['log-1']);
      expect(
        within(panel).getByText('Thích uống trà xanh rang hojicha vào buổi tối'),
      ).toBeInTheDocument();
      expect(within(panel).getByText(/Đã hoàn tác · bạn/i)).toBeInTheDocument();
    });

    // 2. Toggle memory_enabled -> PATCH /api/v1/memories/settings
    const switchBtn = within(panel).getByRole('switch', {
      name: 'Bật/Tắt ghi nhớ tự động',
    });
    expect(switchBtn).toHaveAttribute('aria-checked', 'true');
    await user.click(switchBtn);

    await waitFor(() => {
      expect(store.settingsBodies).toEqual([
        { character_id: 'miku_nakano', memory_enabled: false },
      ]);
      expect(switchBtn).toHaveAttribute('aria-checked', 'false');
    });

    // 3. Export JSON -> GET /api/v1/memories/export + Blob URL create & immediate revoke
    const createObjSpy = URL.createObjectURL as unknown as ReturnType<typeof vi.fn>;
    const revokeObjSpy = URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>;
    createObjSpy.mockClear();
    revokeObjSpy.mockClear();

    await user.click(within(panel).getByRole('button', { name: /sao lưu \.json/i }));

    await waitFor(() => {
      expect(store.exportCalls).toBe(1);
      expect(createObjSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjSpy).toHaveBeenCalledTimes(1);
    });
    const createdArg = createObjSpy.mock.calls[0]?.[0];
    expect(createdArg).toBeInstanceOf(Blob);
    expect((createdArg as Blob).type).toBe('application/json');
    expect(revokeObjSpy).toHaveBeenCalledWith('blob:mock-url');
  });

  it('auto-refreshes memories and updates MemoryPanel on WebSocket turn.completed event', async () => {
    const store = createInitialStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);
    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const panel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');
    await waitFor(() => {
      const turnsStat = within(panel).getByText('trò chuyện').closest('.mem-journey-stat');
      expect(turnsStat).not.toBeNull();
      expect(within(turnsStat as HTMLElement).getByText('18')).toBeInTheDocument();
    });

    const listCallsBeforeTurn = store.listCalls.length;
    expect(MemoryTestWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    const ws = MemoryTestWebSocket.instances[0];

    // Simulate backend extracting a new memory & advancing bond during the chat turn
    store.profile = {
      ...store.profile,
      bond_level: 5,
      bond_xp: 12,
      total_turns: 19,
      version: 4,
    };
    store.memories = [
      {
        id: 'mem-turn-new',
        character_id: 'miku_nakano',
        memory_type: 'preference',
        memory_key: 'weekend_walk',
        content: 'Thích đi dạo công viên cuối tuần',
        source_message_ids: ['msg-19'],
        confidence: 0.95,
        importance: 0.85,
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'auto_extractor',
        change_reason: 'extracted_from_turn',
        created_at: '2026-12-09T09:20:00Z',
        updated_at: '2026-12-09T09:20:00Z',
      },
      ...store.memories,
    ];

    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-turn-done',
        timestamp: '2026-12-09T09:20:01Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-19',
        type: 'turn.completed',
        payload: {
          turn_id: 'turn-19',
          status: 'completed',
          llm_latency_ms: 420,
        },
      });
    });

    await waitFor(() => {
      expect(store.listCalls.length).toBeGreaterThan(listCallsBeforeTurn);
      const turnsStat = within(panel).getByText('trò chuyện').closest('.mem-journey-stat');
      expect(turnsStat).not.toBeNull();
      expect(within(turnsStat as HTMLElement).getByText('19')).toBeInTheDocument();
      expect(within(panel).getByText('Thích đi dạo công viên cuối tuần')).toBeInTheDocument();
    });
  });
});
