import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import { SidecarApiClient, SidecarApiError } from '../lib/apiClient';
import * as tauriBridge from '../lib/tauriBridge';
import type {
  ProactiveEventPublic,
  ProactiveSettingsPublic,
  ReminderPublic,
  ReminderStatus,
  ReminderType,
  RepeatRule,
  SidecarConnectionInfo,
} from '../lib/types';
import { SidecarWsClient } from '../lib/wsClient';

class ProactiveTestWebSocket {
  static OPEN = 1;
  static instances: ProactiveTestWebSocket[] = [];

  readonly url: string;
  readyState = ProactiveTestWebSocket.OPEN;
  sentFrames: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    ProactiveTestWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.(new Event('open'));
      this.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            schema_version: '1.0',
            event_id: 'evt-ready',
            timestamp: '2026-12-09T10:00:00Z',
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

interface MockProactiveStore {
  settings: ProactiveSettingsPublic;
  reminders: ReminderPublic[];
  events: ProactiveEventPublic[];
  settingsPatchBodies: Array<Record<string, unknown>>;
  createReminderBodies: Array<Record<string, unknown>>;
  updateReminderBodies: Array<{ id: string; body: Record<string, unknown> }>;
  completedReminderIds: string[];
  snoozedCalls: Array<{ id: string; minutes: number }>;
  deletedReminderIds: string[];
  evaluateCalls: number;
  requestedAssetIds: string[];
  seenHeaders: Array<Record<string, string>>;
}

function createProactiveStore(overrides?: Partial<MockProactiveStore>): MockProactiveStore {
  return {
    settings: {
      character_id: 'miku_nakano',
      enabled: false,
      timezone: 'Asia/Ho_Chi_Minh',
      quiet_hours_enabled: true,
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
    reminders: [
      {
        id: 'rem-1',
        character_id: 'miku_nakano',
        title: 'Nghỉ mắt & uống nước',
        reminder_type: 'break',
        due_at: '2026-12-09T15:00:00Z',
        repeat_rule: 'none',
        status: 'pending',
        snoozed_until: null,
        last_triggered_at: null,
        created_at: '2026-12-09T09:00:00Z',
        updated_at: '2026-12-09T09:00:00Z',
      },
      {
        id: 'rem-2',
        character_id: 'miku_nakano',
        title: 'Ôn từ vựng JLPT',
        reminder_type: 'scheduled',
        due_at: '2026-12-09T19:00:00Z',
        repeat_rule: 'daily',
        status: 'pending',
        snoozed_until: null,
        last_triggered_at: null,
        created_at: '2026-12-09T09:10:00Z',
        updated_at: '2026-12-09T09:10:00Z',
      },
    ],
    events: [
      {
        id: 'ev-1',
        character_id: 'miku_nakano',
        trigger_type: 'reminder',
        dedupe_key: 'reminder:rem-1:2026-12-09T15:00:00Z',
        decision: 'delivered',
        reason_code: 'allowed',
        reminder_id: 'rem-1',
        message_ja: '少し休憩しない？',
        subtitle_vi: 'Nghỉ giải lao một chút nhé?',
        emotion: 'comforting',
        created_at: '2026-12-09T10:05:00Z',
      },
      {
        id: 'ev-2',
        character_id: 'miku_nakano',
        trigger_type: 'bedtime',
        dedupe_key: 'bedtime:miku_nakano:2026-12-09',
        decision: 'deferred',
        reason_code: 'quiet_hours',
        reminder_id: null,
        message_ja: '',
        subtitle_vi: '',
        emotion: 'neutral',
        created_at: '2026-12-09T10:04:00Z',
      },
      {
        id: 'ev-3',
        character_id: 'miku_nakano',
        trigger_type: 'inactivity',
        dedupe_key: 'inactivity:miku_nakano:2026-12-09T08:00:00Z',
        decision: 'deferred',
        reason_code: 'daily_cap_reached',
        reminder_id: null,
        message_ja: '',
        subtitle_vi: '',
        emotion: 'neutral',
        created_at: '2026-12-09T10:03:00Z',
      },
      {
        id: 'ev-4',
        character_id: 'miku_nakano',
        trigger_type: 'reminder',
        dedupe_key: 'reminder:rem-2:2026-12-09T19:00:00Z',
        decision: 'deferred',
        reason_code: 'snoozed',
        reminder_id: 'rem-2',
        message_ja: '',
        subtitle_vi: '',
        emotion: 'neutral',
        created_at: '2026-12-09T10:02:00Z',
      },
      {
        id: 'ev-5',
        character_id: 'miku_nakano',
        trigger_type: 'inactivity',
        dedupe_key: 'inactivity:miku_nakano:2026-12-09T07:00:00Z',
        decision: 'dropped',
        reason_code: 'global_disabled',
        reminder_id: null,
        message_ja: '',
        subtitle_vi: '',
        emotion: 'neutral',
        created_at: '2026-12-09T10:01:00Z',
      },
    ],
    settingsPatchBodies: [],
    createReminderBodies: [],
    updateReminderBodies: [],
    completedReminderIds: [],
    snoozedCalls: [],
    deletedReminderIds: [],
    evaluateCalls: 0,
    requestedAssetIds: [],
    seenHeaders: [],
    ...overrides,
  };
}

function installStatefulFetchStub(store: MockProactiveStore) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    const parsedUrl = new URL(urlStr);
    const path = parsedUrl.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
      store.seenHeaders.push(init.headers as Record<string, string>);
    }

    if (path === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.5.0',
          environment: 'development',
          uptime_seconds: 5.0,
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
              asset_count: 3,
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
                {
                  asset_id: 'miku_core_shy',
                  path: 'assets/core/shy.webp',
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
                  tags: [],
                  priority: 100,
                },
                {
                  asset_id: 'miku_core_comforting',
                  path: 'assets/core/comforting.webp',
                  format: 'webp',
                  state: 'speaking',
                  emotion: 'comforting',
                  intensity: 0.7,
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

    if (path.startsWith('/api/v1/characters/miku_nakano/assets/')) {
      const assetId = decodeURIComponent(path.replace('/api/v1/characters/miku_nakano/assets/', ''));
      store.requestedAssetIds.push(assetId);
      return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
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

    if (path === '/api/v1/memories') {
      return new Response(
        JSON.stringify({
          memories: [],
          relationship_profile: {
            character_id: 'miku_nakano',
            bond_level: 1,
            bond_xp: 0,
            total_turns: 0,
            preferred_topics: [],
            memory_enabled: true,
            version: 1,
            updated_at: '2026-12-09T10:00:00Z',
          },
          total: 0,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/memories/changelog') {
      return new Response(
        JSON.stringify({ character_id: 'miku_nakano', entries: [], total: 0 }),
        { status: 200 },
      );
    }

    // M5 Proactive endpoints
    if (path === '/api/v1/proactive/settings' && method === 'GET') {
      return new Response(JSON.stringify(store.settings), { status: 200 });
    }

    if (path === '/api/v1/proactive/settings' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.settingsPatchBodies.push(body);
      store.settings = {
        ...store.settings,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : store.settings.enabled,
        timezone: typeof body.timezone === 'string' ? body.timezone : store.settings.timezone,
        quiet_hours_enabled:
          typeof body.quiet_hours_enabled === 'boolean'
            ? body.quiet_hours_enabled
            : store.settings.quiet_hours_enabled,
        quiet_hours_start:
          typeof body.quiet_hours_start === 'string'
            ? body.quiet_hours_start
            : store.settings.quiet_hours_start,
        quiet_hours_end:
          typeof body.quiet_hours_end === 'string'
            ? body.quiet_hours_end
            : store.settings.quiet_hours_end,
        max_messages_per_day:
          typeof body.max_messages_per_day === 'number'
            ? body.max_messages_per_day
            : store.settings.max_messages_per_day,
        cooldown_minutes:
          typeof body.cooldown_minutes === 'number'
            ? body.cooldown_minutes
            : store.settings.cooldown_minutes,
        inactivity_enabled:
          typeof body.inactivity_enabled === 'boolean'
            ? body.inactivity_enabled
            : store.settings.inactivity_enabled,
        inactivity_minutes:
          typeof body.inactivity_minutes === 'number'
            ? body.inactivity_minutes
            : store.settings.inactivity_minutes,
        reminders_enabled:
          typeof body.reminders_enabled === 'boolean'
            ? body.reminders_enabled
            : store.settings.reminders_enabled,
        bedtime_enabled:
          typeof body.bedtime_enabled === 'boolean'
            ? body.bedtime_enabled
            : store.settings.bedtime_enabled,
        bedtime_time:
          typeof body.bedtime_time === 'string' ? body.bedtime_time : store.settings.bedtime_time,
        updated_at: '2026-12-09T10:15:00Z',
      };
      return new Response(JSON.stringify(store.settings), { status: 200 });
    }

    if (path === '/api/v1/proactive/reminders' && method === 'GET') {
      return new Response(
        JSON.stringify({ reminders: store.reminders, total: store.reminders.length }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/proactive/reminders' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.createReminderBodies.push(body);
      const created: ReminderPublic = {
        id: `rem-new-${store.reminders.length + 1}`,
        character_id: String(body.character_id ?? 'miku_nakano'),
        title: String(body.title ?? ''),
        reminder_type: (body.reminder_type as ReminderType) ?? 'scheduled',
        due_at: String(body.due_at ?? '2026-12-09T16:00:00Z'),
        repeat_rule: (body.repeat_rule as RepeatRule) ?? 'none',
        status: 'pending',
        snoozed_until: null,
        last_triggered_at: null,
        created_at: '2026-12-09T10:20:00Z',
        updated_at: '2026-12-09T10:20:00Z',
      };
      store.reminders = [created, ...store.reminders];
      return new Response(JSON.stringify(created), { status: 200 });
    }

    if (path.startsWith('/api/v1/proactive/reminders/') && path.endsWith('/complete') && method === 'POST') {
      const id = decodeURIComponent(
        path.replace('/api/v1/proactive/reminders/', '').replace('/complete', ''),
      );
      store.completedReminderIds.push(id);
      const existing = store.reminders.find((r) => r.id === id);
      if (!existing) {
        return new Response(JSON.stringify({ detail: { error: 'reminder_not_found' } }), {
          status: 404,
        });
      }
      const completed: ReminderPublic = {
        ...existing,
        status: 'completed' as ReminderStatus,
        snoozed_until: null,
        updated_at: '2026-12-09T10:25:00Z',
      };
      store.reminders = store.reminders.map((r) => (r.id === id ? completed : r));
      return new Response(JSON.stringify(completed), { status: 200 });
    }

    if (path.startsWith('/api/v1/proactive/reminders/') && path.endsWith('/snooze') && method === 'POST') {
      const id = decodeURIComponent(
        path.replace('/api/v1/proactive/reminders/', '').replace('/snooze', ''),
      );
      const body = JSON.parse(String(init?.body ?? '{}')) as { minutes?: number };
      const minutes = typeof body.minutes === 'number' ? body.minutes : 30;
      store.snoozedCalls.push({ id, minutes });
      const existing = store.reminders.find((r) => r.id === id);
      if (!existing) {
        return new Response(JSON.stringify({ detail: { error: 'reminder_not_found' } }), {
          status: 404,
        });
      }
      const snoozed: ReminderPublic = {
        ...existing,
        status: 'snoozed' as ReminderStatus,
        snoozed_until: '2026-12-09T10:40:00Z',
        updated_at: '2026-12-09T10:25:00Z',
      };
      store.reminders = store.reminders.map((r) => (r.id === id ? snoozed : r));
      return new Response(JSON.stringify(snoozed), { status: 200 });
    }

    if (path.startsWith('/api/v1/proactive/reminders/') && method === 'PATCH') {
      const id = decodeURIComponent(path.replace('/api/v1/proactive/reminders/', ''));
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      store.updateReminderBodies.push({ id, body });
      const existing = store.reminders.find((r) => r.id === id);
      if (!existing) {
        return new Response(JSON.stringify({ detail: { error: 'reminder_not_found' } }), {
          status: 404,
        });
      }
      const updated: ReminderPublic = {
        ...existing,
        title: typeof body.title === 'string' ? body.title : existing.title,
        due_at: typeof body.due_at === 'string' ? body.due_at : existing.due_at,
        repeat_rule:
          body.repeat_rule === 'daily' || body.repeat_rule === 'none'
            ? body.repeat_rule
            : existing.repeat_rule,
        status:
          typeof body.status === 'string' ? (body.status as ReminderStatus) : existing.status,
        updated_at: '2026-12-09T12:00:00Z',
      };
      store.reminders = store.reminders.map((r) => (r.id === id ? updated : r));
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    if (path.startsWith('/api/v1/proactive/reminders/') && method === 'DELETE') {
      const id = decodeURIComponent(path.replace('/api/v1/proactive/reminders/', ''));
      store.deletedReminderIds.push(id);
      store.reminders = store.reminders.filter((r) => r.id !== id);
      return new Response(JSON.stringify({ deleted: true, reminder_id: id }), { status: 200 });
    }

    if (path === '/api/v1/proactive/events' && method === 'GET') {
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          events: store.events,
          total: store.events.length,
        }),
        { status: 200 },
      );
    }

    if (path === '/api/v1/proactive/evaluate' && method === 'POST') {
      store.evaluateCalls += 1;
      return new Response(
        JSON.stringify({
          character_id: 'miku_nakano',
          evaluated_at: '2026-12-09T10:30:00Z',
          evaluated_count: 2,
          delivered_count: 1,
          deferred_count: 1,
          dropped_count: 0,
          broadcast_deliveries: 1,
          outcomes: [
            {
              trigger_type: 'reminder',
              dedupe_key: 'reminder:rem-1:2026-12-09T15:00:00Z',
              allowed: true,
              decision: 'delivered',
              reason_code: 'allowed',
              reminder_id: 'rem-1',
              event_id: 'ev-eval-1',
              logged: true,
            },
          ],
        }),
        { status: 200 },
      );
    }

    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
  });
}

describe('Proactive Companion UI, Reminders & Live Delivery (M5 Task 5.2)', () => {
  beforeEach(() => {
    ProactiveTestWebSocket.instances = [];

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
      sessionToken: 'ram-only-proactive-token',
      version: '0.5.0',
    });
    vi.spyOn(tauriBridge, 'getOverlayState').mockResolvedValue({
      visible: false,
      alwaysOnTop: true,
      clickThrough: false,
    });
    vi.spyOn(tauriBridge, 'listenOverlayStateChanged').mockResolvedValue(() => {});

    vi.stubGlobal('WebSocket', ProactiveTestWebSocket as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reads & saves proactive settings (opt-in master switch, per-type toggles, quiet hours, cooldown, daily cap) and evaluates triggers', async () => {
    const store = createProactiveStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/Đã kết nối/);

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Cài đặt' }));
    await user.click(screen.getByRole('tab', { name: /Nhắc nhở nhẹ nhàng/i }));
    const section = await screen.findByRole('tabpanel', { name: 'Nhắc nhở nhẹ nhàng' });

    const masterSwitch = within(section).getByRole('switch', {
      name: 'Bật đồng hành chủ động',
    });
    expect(masterSwitch).toHaveAttribute('aria-checked', 'false');

    // Open advanced details for Lời nhắc theo lịch & Múi giờ
    await user.click(within(section).getByText(/nhật ký hỏi thăm & nâng cao/i));

    const inactivitySwitch = within(section).getByRole('switch', {
      name: 'Nhắc khi lâu không tương tác',
    });
    const remindersSwitch = within(section).getByRole('switch', {
      name: 'Lời nhắc theo lịch',
    });
    const bedtimeSwitch = within(section).getByRole('switch', {
      name: 'Nhắc đi ngủ',
    });
    expect(inactivitySwitch).toHaveAttribute('aria-checked', 'true');
    expect(remindersSwitch).toHaveAttribute('aria-checked', 'true');
    expect(bedtimeSwitch).toHaveAttribute('aria-checked', 'true');

    // Toggle master ON, toggle inactivity OFF (auto-saves immediately, no Lưu cài đặt button)
    expect(within(section).queryByRole('button', { name: 'Lưu cài đặt' })).not.toBeInTheDocument();

    const quietHoursSwitch = within(section).getByRole('switch', {
      name: 'Bật giờ yên tĩnh',
    });
    expect(quietHoursSwitch).toHaveAttribute('aria-checked', 'true');

    await user.click(masterSwitch);
    await waitFor(() => {
      expect(store.settingsPatchBodies.some((b) => b.enabled === true)).toBe(true);
    });
    await user.click(inactivitySwitch);
    await waitFor(() => {
      expect(store.settingsPatchBodies.some((b) => b.inactivity_enabled === false)).toBe(true);
    });
    expect(masterSwitch).toHaveAttribute('aria-checked', 'true');
    expect(inactivitySwitch).toHaveAttribute('aria-checked', 'false');

    // Verify quiet hours switch disables/enables the two time inputs and PATCHes quiet_hours_enabled
    const qStart = within(section).getByLabelText('Giờ yên tĩnh bắt đầu');
    const qEnd = within(section).getByLabelText('Giờ yên tĩnh kết thúc');
    expect(qStart).not.toBeDisabled();
    expect(qEnd).not.toBeDisabled();
    await user.click(quietHoursSwitch);
    await waitFor(() => {
      expect(store.settingsPatchBodies.some((b) => b.quiet_hours_enabled === false)).toBe(true);
    });
    expect(qStart).toBeDisabled();
    expect(qEnd).toBeDisabled();
    await user.click(quietHoursSwitch);
    await waitFor(() => {
      expect(quietHoursSwitch).toHaveAttribute('aria-checked', 'true');
    });
    expect(qStart).not.toBeDisabled();

    const tzInput = within(section).getByLabelText('Múi giờ');
    const bedtimeInput = within(section).getByLabelText('Giờ đi ngủ');
    const cooldownInput = within(section).getByLabelText('Thời gian nghỉ giữa 2 lần nhắc');
    const dailyCapInput = within(section).getByLabelText('Giới hạn tin nhắn mỗi ngày');

    await user.clear(qStart);
    await user.type(qStart, '22:30');
    await user.tab();
    await user.clear(qEnd);
    await user.type(qEnd, '06:30');
    await user.tab();
    await user.clear(tzInput);
    await user.type(tzInput, 'Asia/Tokyo');
    await user.tab();
    await user.clear(bedtimeInput);
    await user.type(bedtimeInput, '23:00');
    await user.tab();
    await user.clear(cooldownInput);
    await user.type(cooldownInput, '45');
    await user.tab();
    await user.clear(dailyCapInput);
    await user.type(dailyCapInput, '5');
    await user.tab();

    await waitFor(() => {
      expect(store.settings.timezone).toBe('Asia/Tokyo');
      expect(store.settings.quiet_hours_start).toBe('22:30');
      expect(store.settings.quiet_hours_end).toBe('06:30');
      expect(store.settings.bedtime_time).toBe('23:00');
      expect(store.settings.cooldown_minutes).toBe(45);
      expect(store.settings.max_messages_per_day).toBe(5);
    });
    expect(
      await screen.findByText('Đã lưu cài đặt đồng hành chủ động.'),
    ).toBeInTheDocument();

    // Evaluate triggers button
    await user.click(within(section).getByRole('button', { name: 'Kiểm tra điều kiện ngay' }));
    await waitFor(() => {
      expect(store.evaluateCalls).toBe(1);
      expect(
        screen.getByText(/Đã kiểm tra 2 điều kiện: 1 đã gửi, 1 hoãn, 0 bỏ qua/),
      ).toBeInTheDocument();
    });

    // Verify X-AIC-Session-Token was sent on proactive API calls
    expect(
      store.seenHeaders.some((hdr) => hdr['X-AIC-Session-Token'] === 'ram-only-proactive-token'),
    ).toBe(true);
  });

  it('supports reminder CRUD (create, complete, snooze 15m, delete) and displays Vietnamese policy event reasons', async () => {
    const store = createProactiveStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/Đã kết nối/);

    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Cài đặt' }));
    await user.click(screen.getByRole('tab', { name: /Nhắc nhở nhẹ nhàng/i }));
    const section = await screen.findByRole('tabpanel', { name: 'Nhắc nhở nhẹ nhàng' });

    // Open advanced details to inspect events list
    await user.click(within(section).getByText(/nhật ký hỏi thăm & nâng cao/i));

    // Verify events list with Vietnamese policy reasons
    const eventsList = within(section).getByLabelText('Lịch sử sự kiện chủ động');
    expect(within(eventsList).getByText(/Đã gửi/)).toBeInTheDocument();
    expect(within(eventsList).getByText(/Đang trong giờ yên tĩnh/)).toBeInTheDocument();
    expect(within(eventsList).getByText(/Đạt giới hạn ngày/)).toBeInTheDocument();
    expect(within(eventsList).getByText(/Đang hoãn/)).toBeInTheDocument();
    expect(within(eventsList).getByText(/Chưa bật đồng hành chủ động/)).toBeInTheDocument();

    // 1. Create a new reminder
    await user.type(within(section).getByLabelText('Tiêu đề lời nhắc'), 'Tập giãn cơ buổi tối');
    await user.selectOptions(within(section).getByLabelText('Loại lời nhắc'), 'break');
    await user.selectOptions(within(section).getByLabelText('Lặp lại lời nhắc'), 'daily');
    await user.click(within(section).getByRole('button', { name: 'Thêm' }));

    await waitFor(() => {
      expect(store.createReminderBodies).toHaveLength(1);
    });
    expect(store.createReminderBodies[0]).toMatchObject({
      character_id: 'miku_nakano',
      title: 'Tập giãn cơ buổi tối',
      reminder_type: 'break',
      repeat_rule: 'daily',
    });
    expect(await within(section).findByText('Tập giãn cơ buổi tối')).toBeInTheDocument();

    // 2. Snooze 15m on 'Nghỉ mắt & uống nước'
    const firstCard = within(section)
      .getByText('Nghỉ mắt & uống nước')
      .closest('article') as HTMLElement;
    await user.click(within(firstCard).getByRole('button', { name: 'Hoãn 15′' }));
    await waitFor(() => {
      expect(store.snoozedCalls).toEqual([{ id: 'rem-1', minutes: 15 }]);
      expect(within(firstCard).getByText(/đang hoãn/i)).toBeInTheDocument();
    });

    // 3. Complete 'Ôn từ vựng JLPT'
    const secondCard = within(section)
      .getByText('Ôn từ vựng JLPT')
      .closest('article') as HTMLElement;
    await user.click(within(secondCard).getByRole('button', { name: 'Xong' }));
    await waitFor(() => {
      expect(store.completedReminderIds).toContain('rem-2');
      expect(secondCard.classList.contains('proactive-card--completed')).toBe(true);
      expect(within(secondCard).queryByRole('button', { name: 'Xong' })).not.toBeInTheDocument();
      expect(within(secondCard).queryByRole('button', { name: 'Hoãn 15′' })).not.toBeInTheDocument();
      expect(within(secondCard).getByText('Đã xong')).toBeInTheDocument();
      expect(within(secondCard).getByRole('button', { name: 'Xoá' })).toBeInTheDocument();
    });

    // 4. Delete 'Tập giãn cơ buổi tối'
    const createdCard = within(section)
      .getByText('Tập giãn cơ buổi tối')
      .closest('article') as HTMLElement;
    await user.click(within(createdCard).getByRole('button', { name: 'Xoá' }));
    await waitFor(() => {
      expect(store.deletedReminderIds).toHaveLength(1);
      expect(within(section).queryByText('Tập giãn cơ buổi tối')).not.toBeInTheDocument();
    });
  });

  it('handles proactive.message WebSocket delivery on Main Window with frosted banner, asset/emotion sync, Snooze 15m, and Complete actions', async () => {
    const store = createProactiveStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/Đã kết nối/);

    await waitFor(() => {
      expect(ProactiveTestWebSocket.instances).toHaveLength(1);
    });
    const ws = ProactiveTestWebSocket.instances[0];

    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-proactive-1',
        timestamp: '2026-12-09T10:30:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-ev-1',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-1',
          reply_ja: '少し休憩しない？「Nghỉ mắt & uống nước」の時間だよ。',
          subtitle_vi: 'Nghỉ giải lao một chút nhé? Đến giờ "Nghỉ mắt & uống nước" rồi đấy.',
          emotion: 'comforting',
          intensity: 0.65,
        },
      });
    });

    const banner = await screen.findByRole('region', {
      name: 'Thông báo đồng hành chủ động',
    });
    expect(
      within(banner).getByText(
        'Nghỉ giải lao một chút nhé? Đến giờ "Nghỉ mắt & uống nước" rồi đấy.',
      ),
    ).toBeInTheDocument();

    // Syncs emotion & asset sprite & dialogue stage
    await waitFor(() => {
      const subtitleStrip = screen.getByLabelText('Phụ đề sân khấu');
      expect(within(subtitleStrip).getByText('An ủi')).toBeInTheDocument();
      expect(store.requestedAssetIds).toContain('miku_core_comforting');
    });
    expect(
      screen.getByText('少し休憩しない？「Nghỉ mắt & uống nước」の時間だよ。'),
    ).toBeInTheDocument();

    // Snooze 15 minutes from banner -> POST /snooze + dismiss banner
    await user.click(within(banner).getByRole('button', { name: 'Hoãn 15 phút' }));
    await waitFor(() => {
      expect(store.snoozedCalls).toEqual([{ id: 'rem-1', minutes: 15 }]);
      expect(
        screen.queryByRole('region', { name: 'Thông báo đồng hành chủ động' }),
      ).not.toBeInTheDocument();
    });

    // Emit another proactive.message and test Complete + Dismiss actions
    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-proactive-2',
        timestamp: '2026-12-09T10:35:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-ev-2',
          character_id: 'miku_nakano',
          trigger_type: 'reminder',
          reminder_id: 'rem-2',
          reply_ja: '約束の時間だよ。「Ôn từ vựng JLPT」を始めよう。',
          subtitle_vi: 'Đến giờ hẹn rồi này. Mình bắt đầu "Ôn từ vựng JLPT" nhé.',
          emotion: 'happy',
          intensity: 0.65,
        },
      });
    });

    const banner2 = await screen.findByRole('region', {
      name: 'Thông báo đồng hành chủ động',
    });
    expect(within(banner2).getByText('Miku · Lời nhắc')).toBeInTheDocument();
    expect(within(banner2).queryByRole('button', { name: 'Trả lời / Đã xem' })).not.toBeInTheDocument();
    await user.click(within(banner2).getByRole('button', { name: 'Đã hiểu' }));
    await waitFor(() => {
      expect(store.completedReminderIds).toContain('rem-2');
      expect(
        screen.queryByRole('region', { name: 'Thông báo đồng hành chủ động' }),
      ).not.toBeInTheDocument();
    });
  });

  it('preserves Overlay invariant on proactive.message: displays ONLY Vietnamese subtitle + sprite with zero buttons, boxes, or Japanese text', async () => {
    const store = createProactiveStore();
    vi.stubGlobal('fetch', installStatefulFetchStub(store));

    render(<OverlayApp />);

    await waitFor(() => {
      expect(ProactiveTestWebSocket.instances).toHaveLength(1);
    });
    const ws = ProactiveTestWebSocket.instances[0];

    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-overlay-proactive',
        timestamp: '2026-12-09T10:40:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: null,
        type: 'proactive.message',
        payload: {
          event_id: 'pro-ev-overlay',
          character_id: 'miku_nakano',
          trigger_type: 'bedtime',
          reminder_id: null,
          reply_ja: 'もう遅い時間だよ。無理しないで、そろそろ休もうね。',
          subtitle_vi: 'Khuya rồi đấy. Đừng cố quá, mình đi nghỉ ngơi nhé.',
          emotion: 'comforting',
          intensity: 0.7,
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.getByText('Khuya rồi đấy. Đừng cố quá, mình đi nghỉ ngơi nhé.'),
      ).toBeInTheDocument();
    });

    // BẤT BIẾN OVERLAY: zero Japanese text, zero buttons, zero notice banners
    expect(
      screen.queryByText('もう遅い時間だよ。無理しないで、そろそろ休もうね。'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'Thông báo đồng hành chủ động' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Hoãn 15 phút')).not.toBeInTheDocument();
    expect(screen.queryByText('Đã hiểu')).not.toBeInTheDocument();
  });

  it('verifies SidecarApiClient 10 proactive methods & SidecarWsClient proactive.message dispatch', async () => {
    const conn: SidecarConnectionInfo = {
      host: '127.0.0.1',
      port: 54321,
      sessionToken: 'unit-test-token',
      version: '0.5.0',
    };

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: { error: 'bad_request', message: 'Invalid' } }), {
        status: 400,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new SidecarApiClient(conn);
    await expect(api.getProactiveSettings()).rejects.toBeInstanceOf(SidecarApiError);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/api/v1/proactive/settings?character_id=miku_nakano');
    expect((init.headers as Record<string, string>)['X-AIC-Session-Token']).toBe('unit-test-token');

    const onProactiveMessage = vi.fn();
    const wsClient = new SidecarWsClient(conn, 'conv-pro', { onProactiveMessage });
    wsClient.connect();

    const sock = ProactiveTestWebSocket.instances[0];
    sock.emitServerEnvelope({
      schema_version: '1.0',
      event_id: 'evt-ws-pro',
      timestamp: '2026-12-09T10:45:00Z',
      conversation_id: 'conv-pro',
      turn_id: null,
      type: 'proactive.message',
      payload: {
        event_id: 'ev-ws',
        character_id: 'miku_nakano',
        trigger_type: 'inactivity',
        reminder_id: null,
        reply_ja: '…あの、少し静かだったから気になって。',
        subtitle_vi: '…À này, nãy giờ thấy im ắng nên mình hơi lo.',
        emotion: 'shy',
        intensity: 0.6,
      },
    });

    expect(onProactiveMessage).toHaveBeenCalledTimes(1);
    expect(onProactiveMessage.mock.calls[0][0].trigger_type).toBe('inactivity');
  });

  it('sorts reminders newest-first, filters by Tất cả/Sắp tới/Đã xong, supports numeric draft typing, and handles app.action reminder.delete', async () => {
    const store = createProactiveStore({
      reminders: [
        {
          id: 'rem-old-done',
          character_id: 'miku_nakano',
          title: 'Lời nhắc cũ đã xong',
          reminder_type: 'scheduled',
          due_at: '2026-12-08T08:00:00Z',
          repeat_rule: 'none',
          status: 'completed',
          snoozed_until: null,
          last_triggered_at: null,
          created_at: '2026-12-08T07:00:00Z',
          updated_at: '2026-12-08T08:05:00Z',
        },
        {
          id: 'rem-newest',
          character_id: 'miku_nakano',
          title: 'Lời nhắc mới nhất',
          reminder_type: 'scheduled',
          due_at: '2026-12-10T06:00:00Z',
          repeat_rule: 'daily',
          status: 'pending',
          snoozed_until: null,
          last_triggered_at: null,
          created_at: '2026-12-09T11:00:00Z',
          updated_at: '2026-12-09T11:00:00Z',
        },
      ],
    });
    vi.stubGlobal('fetch', installStatefulFetchStub(store));
    const user = userEvent.setup();

    render(<App />);
    await screen.findByText(/Đã kết nối/);
    await user.click(screen.getByRole('button', { name: /Menu/i }));
    await user.click(screen.getByRole('button', { name: 'Cài đặt' }));
    await user.click(screen.getByRole('tab', { name: /Nhắc nhở nhẹ nhàng/i }));
    const section = await screen.findByRole('tabpanel', { name: 'Nhắc nhở nhẹ nhàng' });

    // Newest-first ordering (without redundant "Mới nhất lên đầu" caption)
    expect(within(section).queryByText('Mới nhất lên đầu')).toBeNull();
    const cards = within(section).getByLabelText('Danh sách lời nhắc').querySelectorAll('article');
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('Lời nhắc mới nhất');
    expect(cards[1].textContent).toContain('Lời nhắc cũ đã xong');

    // Filter tabs
    const filterGroup = within(section).getByRole('radiogroup', { name: 'Lọc lời nhắc' });
    await user.click(within(filterGroup).getByRole('radio', { name: /Sắp tới/i }));
    expect(within(section).getByText('Lời nhắc mới nhất')).toBeInTheDocument();
    expect(within(section).queryByText('Lời nhắc cũ đã xong')).not.toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('radio', { name: /Đã xong/i }));
    expect(within(section).queryByText('Lời nhắc mới nhất')).not.toBeInTheDocument();
    expect(within(section).getByText('Lời nhắc cũ đã xong')).toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('radio', { name: /Tất cả/i }));

    // Numeric draft inputs allow clearing to empty, restore on blank blur, and save on new number blur
    const inactivityInput = within(section).getByLabelText(
      'Thời gian không tương tác',
    ) as HTMLInputElement;
    expect(inactivityInput.type).toBe('text');
    await user.clear(inactivityInput);
    expect(inactivityInput.value).toBe('');
    await user.tab();
    expect(inactivityInput.value).toBe('120');

    await user.clear(inactivityInput);
    await user.type(inactivityInput, '90');
    await user.tab();
    await waitFor(() => {
      expect(store.settingsPatchBodies.some((b) => b.inactivity_minutes === 90)).toBe(true);
    });

    // Time text inputs accept compact HHmm ("700" -> "07:00") and restore on invalid ("99:99" or blank)
    const qEndInput = within(section).getByLabelText('Giờ yên tĩnh kết thúc') as HTMLInputElement;
    expect(qEndInput.type).toBe('text');
    await user.clear(qEndInput);
    await user.type(qEndInput, '99:99');
    await user.tab();
    expect(qEndInput.value).toBe('07:00');
    await user.clear(qEndInput);
    await user.type(qEndInput, '830');
    await user.tab();
    expect(qEndInput.value).toBe('08:30');
    await waitFor(() => {
      expect(store.settingsPatchBodies.some((b) => b.quiet_hours_end === '08:30')).toBe(true);
    });

    // Inline reminder editing via circular pencil button
    const newestCard = within(section)
      .getByText('Lời nhắc mới nhất')
      .closest('article') as HTMLElement;
    await user.click(within(newestCard).getByRole('button', { name: 'Sửa' }));
    const editTitleInput = within(section).getByLabelText('Sửa tiêu đề lời nhắc');
    const editTimeInput = within(section).getByLabelText('Sửa giờ hẹn');
    const editDateInput = within(section).getByLabelText('Sửa ngày hẹn');
    const editRepeatSelect = within(section).getByLabelText('Sửa lặp lại lời nhắc');

    await user.clear(editTitleInput);
    await user.type(editTitleInput, 'Tập giãn cơ sáng');
    await user.clear(editTimeInput);
    await user.type(editTimeInput, '07:15');
    await user.clear(editDateInput);
    await user.type(editDateInput, '28/12/2026');
    await user.selectOptions(editRepeatSelect, 'daily');
    await user.click(within(section).getByRole('button', { name: 'Lưu' }));

    await waitFor(() => {
      expect(store.updateReminderBodies).toHaveLength(1);
    });
    expect(store.updateReminderBodies[0].id).toBe('rem-newest');
    expect(store.updateReminderBodies[0].body).toMatchObject({
      title: 'Tập giãn cơ sáng',
      repeat_rule: 'daily',
    });
    expect(await within(section).findByText('Tập giãn cơ sáng')).toBeInTheDocument();

    // WS app.action reminder.update triggers refresh & toast
    const ws = ProactiveTestWebSocket.instances[0];
    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-act-upd-1',
        timestamp: '2026-12-09T11:25:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-upd-1',
        type: 'app.action',
        payload: {
          action: 'reminder.update',
          reminder: {
            id: 'rem-newest',
            title: 'Tập giãn cơ sáng',
            due_at: '2026-12-28T00:15:00Z',
            repeat_rule: 'daily',
            status: 'pending',
          },
        },
      });
    });
    expect(await screen.findByText('Đã cập nhật lời nhắc')).toBeInTheDocument();

    // WS app.action reminder.delete triggers refresh & toast
    act(() => {
      ws.emitServerEnvelope({
        schema_version: '1.0',
        event_id: 'evt-act-del-1',
        timestamp: '2026-12-09T11:30:00Z',
        conversation_id: 'm0-main-stage-session',
        turn_id: 'turn-del-1',
        type: 'app.action',
        payload: {
          action: 'reminder.delete',
          deleted_count: 1,
          reminder_ids: ['rem-old-done'],
          titles: ['Lời nhắc cũ đã xong'],
        },
      });
    });
    expect(await screen.findByText('Đã xoá lời nhắc')).toBeInTheDocument();
  });
});
