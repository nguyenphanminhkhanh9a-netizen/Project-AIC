import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import { resolveOverlaySubtitleColor } from '../lib/characterTheme';
import * as tauriBridge from '../lib/tauriBridge';
import type {
  CharacterSummary,
  MemoryPublic,
  ProactiveEventPublic,
  ProactiveSettingsPublic,
  RelationshipProfilePublic,
  ReminderPublic,
} from '../lib/types';

class MultiCharFakeWebSocket {
  static OPEN = 1;
  static instances: MultiCharFakeWebSocket[] = [];

  readonly url: string;
  readyState = MultiCharFakeWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MultiCharFakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      const convId = url.split('/').pop() ?? 'm0-main-stage-session';
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-09T11:00:00Z',
            conversation_id: convId,
            turn_id: null,
            type: 'session.ready',
            payload: { status: 'ready', active_windows: 2 },
          }),
        }),
      );
    });
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  emitVisualState(characterId: string, emotion: string, assetId: string): void {
    this.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          schema_version: '1.0',
          event_id: `evt-visual-${characterId}`,
          timestamp: '2026-12-09T11:00:02Z',
          conversation_id: 'm0-main-stage-session',
          turn_id: null,
          type: 'visual.state',
          payload: {
            character_id: characterId,
            state: 'speaking',
            emotion,
            intensity: 0.7,
            scene: 'default',
            asset_id: assetId,
            effects: [],
            transition_ms: 250,
          },
        }),
      }),
    );
  }

  close(): void {
    this.readyState = 3;
  }
}

const MIKU_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Nhân vật đồng hành trầm lắng, thích lịch sử Chiến Quốc và trà matcha.',
  default_asset_id: 'miku_core_idle_neutral',
  asset_count: 5,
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
      tags: ['core'],
      priority: 100,
    },
    {
      asset_id: 'miku_core_blush_shy',
      path: 'assets/core/blush_shy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'shy',
      intensity: 0.75,
      outfit: 'school_uniform',
      pose: 'standing',
      action: 'idle',
      asset_type: 'sprite_full',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
  ],
};

const SORA_CHARACTER: CharacterSummary = {
  character_id: 'sora_kurosaki',
  display_name: 'Sora Kurosaki',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'autumn_coat',
  description: 'Điềm tĩnh, ấm áp, yêu thiên văn học và cà phê pour-over.',
  default_asset_id: 'sora_core_idle_neutral',
  asset_count: 5,
  outfits: ['autumn_coat'],
  fallbacks: {
    default_asset_id: 'sora_core_idle_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
  assets: [
    {
      asset_id: 'sora_core_idle_neutral',
      path: 'assets/core/idle_neutral.webp',
      format: 'webp',
      state: 'idle',
      emotion: 'neutral',
      intensity: 0.5,
      outfit: 'autumn_coat',
      pose: 'standing',
      action: 'idle',
      asset_type: 'sprite_full',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
    {
      asset_id: 'sora_core_happy',
      path: 'assets/core/happy.webp',
      format: 'webp',
      state: 'speaking',
      emotion: 'happy',
      intensity: 0.7,
      outfit: 'autumn_coat',
      pose: 'standing',
      action: 'idle',
      asset_type: 'sprite_full',
      is_core: true,
      status: 'ready',
      tags: ['core'],
      priority: 100,
    },
  ],
};

interface IsolatedBackendState {
  activeCharacterId: string;
  activeSwitchCalls: Array<{ character_id: string; conversation_id?: string }>;
  conversationQueries: string[];
  memoryQueries: string[];
  proactiveQueries: string[];
  requestedAssets: string[];
  emitVisualStateOnActiveSwitch?: boolean;
  soraPersistedMessages?: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    subtitle_vi?: string;
    emotion?: string;
    asset_id?: string;
  }>;
}

function createFetchStub(state: IsolatedBackendState) {
  const profilesByChar: Record<string, RelationshipProfilePublic> = {
    miku_nakano: {
      character_id: 'miku_nakano',
      bond_level: 5,
      bond_xp: 82,
      total_turns: 24,
      preferred_topics: ['matcha'],
      memory_enabled: true,
      version: 4,
      updated_at: '2026-12-09T11:00:00Z',
    },
    sora_kurosaki: {
      character_id: 'sora_kurosaki',
      bond_level: 2,
      bond_xp: 35,
      total_turns: 4,
      preferred_topics: ['thiên văn'],
      memory_enabled: true,
      version: 1,
      updated_at: '2026-12-09T11:00:00Z',
    },
  };

  const memoriesByChar: Record<string, MemoryPublic[]> = {
    miku_nakano: [
      {
        id: 'mem-miku-1',
        character_id: 'miku_nakano',
        memory_type: 'preference',
        memory_key: 'miku_drink',
        content: 'Thích uống matcha latte cùng Miku',
        source_message_ids: [],
        confidence: 0.95,
        importance: 0.85,
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'user',
        change_reason: 'manual_create',
        created_at: '2026-12-09T10:00:00Z',
        updated_at: '2026-12-09T10:00:00Z',
      },
    ],
    sora_kurosaki: [
      {
        id: 'mem-sora-1',
        character_id: 'sora_kurosaki',
        memory_type: 'preference',
        memory_key: 'sora_hobby',
        content: 'Thích ngắm sao và uống cà phê pour-over cùng Sora',
        source_message_ids: [],
        confidence: 0.9,
        importance: 0.8,
        status: 'active',
        sensitivity: 'safe',
        version: 1,
        updated_by: 'user',
        change_reason: 'manual_create',
        created_at: '2026-12-09T10:30:00Z',
        updated_at: '2026-12-09T10:30:00Z',
      },
    ],
  };

  const proactiveSettingsByChar: Record<string, ProactiveSettingsPublic> = {
    miku_nakano: {
      character_id: 'miku_nakano',
      enabled: true,
      timezone: 'Asia/Ho_Chi_Minh',
      quiet_hours_start: '23:00',
      quiet_hours_end: '07:00',
      max_messages_per_day: 3,
      cooldown_minutes: 60,
      inactivity_enabled: true,
      inactivity_minutes: 120,
      reminders_enabled: true,
      bedtime_enabled: true,
      bedtime_time: '23:30',
      updated_at: '2026-12-09T10:00:00Z',
    },
    sora_kurosaki: {
      character_id: 'sora_kurosaki',
      enabled: false,
      timezone: 'Asia/Tokyo',
      quiet_hours_start: '22:00',
      quiet_hours_end: '06:30',
      max_messages_per_day: 2,
      cooldown_minutes: 90,
      inactivity_enabled: false,
      inactivity_minutes: 180,
      reminders_enabled: true,
      bedtime_enabled: false,
      bedtime_time: '23:00',
      updated_at: '2026-12-09T10:30:00Z',
    },
  };

  const remindersByChar: Record<string, ReminderPublic[]> = {
    miku_nakano: [
      {
        id: 'rem-miku-1',
        character_id: 'miku_nakano',
        title: 'Pha trà chiều cùng Miku',
        reminder_type: 'scheduled',
        due_at: '2026-12-09T15:00:00Z',
        repeat_rule: 'none',
        status: 'pending',
        snoozed_until: null,
        last_triggered_at: null,
        created_at: '2026-12-09T10:00:00Z',
        updated_at: '2026-12-09T10:00:00Z',
      },
    ],
    sora_kurosaki: [
      {
        id: 'rem-sora-1',
        character_id: 'sora_kurosaki',
        title: 'Ngắm mưa sao băng tối nay',
        reminder_type: 'custom',
        due_at: '2026-12-09T21:00:00Z',
        repeat_rule: 'none',
        status: 'pending',
        snoozed_until: null,
        last_triggered_at: null,
        created_at: '2026-12-09T10:30:00Z',
        updated_at: '2026-12-09T10:30:00Z',
      },
    ],
  };

  const eventsByChar: Record<string, ProactiveEventPublic[]> = {
    miku_nakano: [],
    sora_kurosaki: [],
  };

  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const parsedUrl = new URL(String(input));
    const path = parsedUrl.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (path === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 2.0,
          active_sessions: 2,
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

    if (path === '/api/v1/characters' && method === 'GET') {
      return new Response(
        JSON.stringify({
          total: 2,
          characters: [MIKU_CHARACTER, SORA_CHARACTER],
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/characters/active' && method === 'GET') {
      const pack =
        state.activeCharacterId === 'sora_kurosaki' ? SORA_CHARACTER : MIKU_CHARACTER;
      return new Response(
        JSON.stringify({
          character_id: pack.character_id,
          display_name: pack.display_name,
          default_asset_id: pack.default_asset_id,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/characters/active' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        character_id: string;
        conversation_id?: string;
      };
      state.activeCharacterId = body.character_id;
      state.activeSwitchCalls.push(body);
      const pack =
        body.character_id === 'sora_kurosaki' ? SORA_CHARACTER : MIKU_CHARACTER;
      if (state.emitVisualStateOnActiveSwitch) {
        for (const ws of MultiCharFakeWebSocket.instances) {
          if (ws.readyState === MultiCharFakeWebSocket.OPEN) {
            ws.emitVisualState(pack.character_id, 'neutral', pack.default_asset_id);
          }
        }
      }
      return new Response(
        JSON.stringify({
          character_id: pack.character_id,
          display_name: pack.display_name,
          default_asset_id: pack.default_asset_id,
        }),
        { status: 200 },
      );
    }

    if (path.includes('/assets/')) {
      state.requestedAssets.push(path);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }

    if (path === '/api/v1/conversations' && method === 'GET') {
      state.conversationQueries.push(`${path}${parsedUrl.search}`);
      const filterCharId = parsedUrl.searchParams.get('character_id');
      const allConversations = [
        {
          id: 'conv-sora-isolated',
          character_id: 'sora_kurosaki',
          title: 'Trò chuyện cùng Sora',
          status: 'active',
          created_at: '2026-12-09T10:30:00Z',
          updated_at: '2026-12-09T10:30:00Z',
        },
      ];
      const filtered = filterCharId
        ? allConversations.filter((conv) => conv.character_id === filterCharId)
        : allConversations;
      return new Response(
        JSON.stringify({
          total: filtered.length,
          conversations: filtered,
        }),
        { status: 200 },
      );
    }

    if (path.startsWith('/api/v1/conversations/') && path.endsWith('/messages')) {
      if (
        path.includes('/conv-sora-isolated/') &&
        state.soraPersistedMessages &&
        state.soraPersistedMessages.length > 0
      ) {
        return new Response(
          JSON.stringify({
            conversation: {
              id: 'conv-sora-isolated',
              character_id: 'sora_kurosaki',
              title: 'Trò chuyện cùng Sora',
              status: 'active',
              created_at: '2026-12-09T10:30:00Z',
              updated_at: '2026-12-09T10:30:00Z',
            },
            messages: state.soraPersistedMessages.map((msg) => ({
              id: msg.id,
              conversation_id: 'conv-sora-isolated',
              role: msg.role,
              text: msg.text,
              locale: 'ja-JP',
              metadata_json: {
                subtitle_vi: msg.subtitle_vi,
                emotion: msg.emotion,
                asset_id: msg.asset_id,
              },
              created_at: '2026-12-09T10:31:00Z',
            })),
            total: state.soraPersistedMessages.length,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ detail: { error: 'conversation_not_found' } }), {
        status: 404,
      });
    }

    if (path === '/api/v1/providers/profiles') {
      return new Response(
        JSON.stringify({
          profiles: [],
          access_modes: [
            {
              mode: 'byok_direct',
              label: 'BYOK Direct',
              status: 'available',
              description: 'BYOK',
            },
          ],
          supported_models: { gemini: ['gemini-2.5-flash'] },
          vault_available: true,
          vault_error: null,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/memories' && method === 'GET') {
      const charId = parsedUrl.searchParams.get('character_id') ?? 'miku_nakano';
      state.memoryQueries.push(`${path}${parsedUrl.search}`);
      const list = memoriesByChar[charId] ?? [];
      return new Response(
        JSON.stringify({
          memories: list,
          relationship_profile: profilesByChar[charId] ?? profilesByChar.miku_nakano,
          total: list.length,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/memories/changelog' && method === 'GET') {
      const charId = parsedUrl.searchParams.get('character_id') ?? 'miku_nakano';
      state.memoryQueries.push(`${path}${parsedUrl.search}`);
      return new Response(
        JSON.stringify({
          character_id: charId,
          entries: [],
          total: 0,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/proactive/settings' && method === 'GET') {
      const charId = parsedUrl.searchParams.get('character_id') ?? 'miku_nakano';
      state.proactiveQueries.push(`${path}${parsedUrl.search}`);
      return new Response(
        JSON.stringify(proactiveSettingsByChar[charId] ?? proactiveSettingsByChar.miku_nakano),
        { status: 200 },
      );
    }

    if (path === '/api/v1/proactive/reminders' && method === 'GET') {
      const charId = parsedUrl.searchParams.get('character_id') ?? 'miku_nakano';
      state.proactiveQueries.push(`${path}${parsedUrl.search}`);
      const reminders = remindersByChar[charId] ?? [];
      return new Response(
        JSON.stringify({
          reminders,
          total: reminders.length,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/proactive/events' && method === 'GET') {
      const charId = parsedUrl.searchParams.get('character_id') ?? 'miku_nakano';
      state.proactiveQueries.push(`${path}${parsedUrl.search}`);
      const events = eventsByChar[charId] ?? [];
      return new Response(
        JSON.stringify({
          character_id: charId,
          events,
          total: events.length,
        }),
        { status: 200 },
      );
    }

    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  });
}

describe('M6 Task 6.1: Multi-Character Switcher & Per-Character Overlay Theme', () => {
  beforeEach(() => {
    MultiCharFakeWebSocket.instances = [];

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
      visible: true,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', MultiCharFakeWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-character-sprite');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves distinct subtitle color tokens for miku_nakano and sora_kurosaki with safe undefined fallback', () => {
    expect(resolveOverlaySubtitleColor('miku_nakano')).toBe('#ffe8f0');
    expect(resolveOverlaySubtitleColor('sora_kurosaki')).toBe('#e6f6ff');
    expect(resolveOverlaySubtitleColor('unknown_char')).toBeUndefined();
  });

  it('switches from miku_nakano to sora_kurosaki in CharactersPanel and isolates HUD, MemoryPanel, ProactivePanel, and Header', async () => {
    const state: IsolatedBackendState = {
      activeCharacterId: 'miku_nakano',
      activeSwitchCalls: [],
      conversationQueries: [],
      memoryQueries: [],
      proactiveQueries: [],
      requestedAssets: [],
    };
    vi.stubGlobal('fetch', createFetchStub(state));
    const user = userEvent.setup();

    render(<App />);

    // Initial state: Nakano Miku active
    await waitFor(() => {
      expect(screen.getByText('Nakano Miku · Companion Stage')).toBeInTheDocument();
    });
    const hud = await screen.findByLabelText('Bảng trạng thái đồng hành');
    await waitFor(() => {
      expect(within(hud).getByText('Ký ức Miku nhớ về bạn')).toBeInTheDocument();
      expect(within(hud).getByText('Độ thân thiết · Bond Lv.5')).toBeInTheDocument();
      expect(within(hud).getByText(/Thích uống matcha latte cùng Miku/)).toBeInTheDocument();
    });

    // Open Nhân vật tab -> Character Pack Switcher shows Miku & Sora
    await user.click(screen.getByRole('button', { name: /Nhân vật/i }));
    const soraCard = await screen.findByLabelText('Thẻ nhân vật Sora Kurosaki');
    const mikuCard = screen.getByLabelText('Thẻ nhân vật Nakano Miku');
    expect(within(mikuCard).getByText('Đang chọn')).toBeInTheDocument();

    // Switch to Sora Kurosaki via 1-click button
    await user.click(within(soraCard).getByRole('button', { name: 'Chọn nhân vật' }));

    await waitFor(() => {
      expect(state.activeSwitchCalls).toContainEqual({
        character_id: 'sora_kurosaki',
        conversation_id: 'm0-main-stage-session',
      });
      expect(screen.getByText('Sora Kurosaki · Companion Stage')).toBeInTheDocument();
    });

    // HUD must reflect Sora's isolated memories & Bond Lv with zero Miku data
    await waitFor(() => {
      expect(within(hud).getByText('Ký ức Sora nhớ về bạn')).toBeInTheDocument();
      expect(within(hud).getByText('Độ thân thiết · Bond Lv.2')).toBeInTheDocument();
      expect(within(hud).getByText('35%')).toBeInTheDocument();
      expect(
        within(hud).getByText(/Thích ngắm sao và uống cà phê pour-over cùng Sora/),
      ).toBeInTheDocument();
    });
    expect(within(hud).queryByText(/matcha latte/i)).not.toBeInTheDocument();
    expect(within(hud).queryByText('Độ thân thiết · Bond Lv.5')).not.toBeInTheDocument();

    // CharactersPanel active metadata switched to Sora
    expect(screen.getByText('sora_kurosaki')).toBeInTheDocument();
    expect(screen.getByText('autumn_coat')).toBeInTheDocument();
    expect(within(soraCard).getByText('Đang chọn')).toBeInTheDocument();

    // MemoryPanel queries character_id=sora_kurosaki and shows zero Miku memories
    await user.click(screen.getByRole('button', { name: 'Ký ức' }));
    const memoryPanel = await screen.findByLabelText('Ký ức & Hồ sơ Quan hệ');
    await waitFor(() => {
      expect(
        state.memoryQueries.some((q) => q.includes('/api/v1/memories?character_id=sora_kurosaki')),
      ).toBe(true);
      expect(
        within(memoryPanel).getByText('Thích ngắm sao và uống cà phê pour-over cùng Sora'),
      ).toBeInTheDocument();
    });
    expect(within(memoryPanel).queryByText(/matcha latte/i)).not.toBeInTheDocument();

    // ProactivePanel queries character_id=sora_kurosaki and shows zero Miku reminders
    await user.click(screen.getByRole('button', { name: 'Cài đặt' }));
    const proactiveSection = await screen.findByLabelText('Đồng hành chủ động & Lời nhắc');
    await waitFor(() => {
      expect(
        state.proactiveQueries.some((q) =>
          q.includes('/api/v1/proactive/settings?character_id=sora_kurosaki'),
        ),
      ).toBe(true);
      expect(
        state.proactiveQueries.some((q) =>
          q.includes('/api/v1/proactive/reminders?character_id=sora_kurosaki'),
        ),
      ).toBe(true);
      expect(
        within(proactiveSection).getByText('Ngắm mưa sao băng tối nay'),
      ).toBeInTheDocument();
    });
    expect(within(proactiveSection).queryByText('Pha trà chiều cùng Miku')).not.toBeInTheDocument();

    // Stage dialogue speaker badge reflects Sora Kurosaki
    const dock = screen.getByLabelText('Điều hướng chính');
    await user.click(within(dock).getByRole('button', { name: 'Sân khấu' }));
    expect(screen.getByText('黒崎 蒼 · Sora Kurosaki')).toBeInTheDocument();
  });

  it('updates OverlayApp --overlay-subtitle-color to #e6f6ff on visual.state character switch while preserving minimal transparent design', async () => {
    const state: IsolatedBackendState = {
      activeCharacterId: 'miku_nakano',
      activeSwitchCalls: [],
      conversationQueries: [],
      memoryQueries: [],
      proactiveQueries: [],
      requestedAssets: [],
    };
    vi.stubGlobal('fetch', createFetchStub(state));

    const { container } = render(<OverlayApp />);

    await waitFor(() => {
      expect(MultiCharFakeWebSocket.instances).toHaveLength(1);
    });

    const overlayRoot = container.querySelector('.overlay-root') as HTMLElement;
    await waitFor(() => {
      expect(overlayRoot.style.getPropertyValue('--overlay-subtitle-color')).toBe('#ffe8f0');
    });

    // Minimal design check: zero visible buttons, only sprite + 1 Vietnamese subtitle
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(container.querySelector('.overlay-subtitle')).toBeInTheDocument();

    // Emit SessionHub visual.state switching character to sora_kurosaki
    act(() => {
      MultiCharFakeWebSocket.instances[0].emitVisualState('sora_kurosaki', 'happy', 'sora_core_happy');
    });

    await waitFor(() => {
      expect(overlayRoot.style.getPropertyValue('--overlay-subtitle-color')).toBe('#e6f6ff');
      expect(
        state.requestedAssets.some((path) =>
          path.includes('/api/v1/characters/sora_kurosaki/assets/sora_core_happy'),
        ),
      ).toBe(true);
      expect(screen.getByRole('img', { name: 'Sora Kurosaki (Vui vẻ)' })).toBeInTheDocument();
    });

    // Minimal design remains strictly preserved after character switch
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(container.querySelector('.emotion-effects-layer')).toBeNull();
  });

  it('preserves restored Sora dialogue, emotion, and history when POST /characters/active emits neutral visual.state over WebSocket (Medium-1 & Low-1)', async () => {
    const state: IsolatedBackendState = {
      activeCharacterId: 'miku_nakano',
      activeSwitchCalls: [],
      conversationQueries: [],
      memoryQueries: [],
      proactiveQueries: [],
      requestedAssets: [],
      emitVisualStateOnActiveSwitch: true,
      soraPersistedMessages: [
        {
          id: 'sora-msg-1',
          role: 'user',
          text: 'Chào Sora tối nay trời nhiều sao quá',
        },
        {
          id: 'sora-msg-2',
          role: 'assistant',
          text: '「星がきれいだね。珈琲でも飲みながら見ようか。」',
          subtitle_vi: 'Bầu trời đêm nay nhiều sao đẹp quá nhỉ. Mình vừa uống cà phê vừa ngắm nhé.',
          emotion: 'happy',
          asset_id: 'sora_core_happy',
        },
      ],
    };
    vi.stubGlobal('fetch', createFetchStub(state));
    const user = userEvent.setup();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Nakano Miku · Companion Stage')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Nhân vật/i }));
    const soraCard = await screen.findByLabelText('Thẻ nhân vật Sora Kurosaki');
    await user.click(within(soraCard).getByRole('button', { name: 'Chọn nhân vật' }));

    await waitFor(() => {
      expect(screen.getByText('Sora Kurosaki · Companion Stage')).toBeInTheDocument();
    });

    // Low-1: conversations lookup must filter by character_id
    expect(state.conversationQueries).toContain('/api/v1/conversations?character_id=sora_kurosaki');

    // Return to Stage and verify restored Sora state was NOT clobbered by MOOD_PRESETS.neutral
    const dock = screen.getByLabelText('Điều hướng chính');
    await user.click(within(dock).getByRole('button', { name: 'Sân khấu' }));

    expect(
      screen.getByText('Bầu trời đêm nay nhiều sao đẹp quá nhỉ. Mình vừa uống cà phê vừa ngắm nhé.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Vui vẻ · happy')).toBeInTheDocument();
    expect(screen.queryByText('Bình tĩnh · neutral')).not.toBeInTheDocument();
    expect(
      screen.queryByText('“…Ừm, mình sẵn sàng rồi. Hôm nay mình cứ làm từ từ nhé.”'),
    ).not.toBeInTheDocument();
  });

  it('reconnects OverlayApp back to m0-main-stage-session when switching back to miku_nakano with no persisted SQLite conversation row (Medium-2)', async () => {
    const state: IsolatedBackendState = {
      activeCharacterId: 'miku_nakano',
      activeSwitchCalls: [],
      conversationQueries: [],
      memoryQueries: [],
      proactiveQueries: [],
      requestedAssets: [],
    };
    vi.stubGlobal('fetch', createFetchStub(state));

    const { container } = render(<OverlayApp />);

    await waitFor(() => {
      expect(MultiCharFakeWebSocket.instances).toHaveLength(1);
    });
    expect(MultiCharFakeWebSocket.instances[0].url).toBe(
      'ws://127.0.0.1:54321/api/v1/ws/conversations/m0-main-stage-session',
    );

    // 1. Switch Overlay to sora_kurosaki -> should reconnect WS to conv-sora-isolated
    act(() => {
      MultiCharFakeWebSocket.instances[0].emitVisualState('sora_kurosaki', 'happy', 'sora_core_happy');
    });

    await waitFor(() => {
      expect(MultiCharFakeWebSocket.instances).toHaveLength(2);
    });
    expect(MultiCharFakeWebSocket.instances[1].url).toBe(
      'ws://127.0.0.1:54321/api/v1/ws/conversations/conv-sora-isolated',
    );
    const overlayRoot = container.querySelector('.overlay-root') as HTMLElement;
    expect(overlayRoot.style.getPropertyValue('--overlay-subtitle-color')).toBe('#e6f6ff');

    // 2. Switch Overlay back to miku_nakano -> getConversations('miku_nakano') returns [] -> must fall back to m0-main-stage-session
    act(() => {
      MultiCharFakeWebSocket.instances[1].emitVisualState('miku_nakano', 'shy', 'miku_core_blush_shy');
    });

    await waitFor(() => {
      expect(MultiCharFakeWebSocket.instances).toHaveLength(3);
    });
    expect(MultiCharFakeWebSocket.instances[2].url).toBe(
      'ws://127.0.0.1:54321/api/v1/ws/conversations/m0-main-stage-session',
    );
    expect(overlayRoot.style.getPropertyValue('--overlay-subtitle-color')).toBe('#ffe8f0');
    expect(state.conversationQueries).toContain('/api/v1/conversations?character_id=miku_nakano');
  });
});
