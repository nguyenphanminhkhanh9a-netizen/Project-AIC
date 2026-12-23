import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OverlayApp } from '../OverlayApp';
import { CharactersPanel } from '../components/CharactersPanel';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import { useSidecarSession } from '../hooks/useSidecarSession';
import type {
  CharacterSummary,
  ConversationSummary,
  DialogueHistoryEntry,
} from '../lib/types';
import * as stageSyncBridge from '../lib/stageSyncBridge';
import * as tauriBridge from '../lib/tauriBridge';

const SAMPLE_CHARACTER: CharacterSummary = {
  character_id: 'miku_nakano',
  display_name: 'Nakano Miku',
  schema_version: '1.0',
  default_locale: 'ja-JP',
  default_outfit: 'school_uniform',
  description: 'Trầm lắng nhưng chân thành.',
  default_asset_id: 'miku_core_neutral',
  asset_count: 5,
  outfits: ['school_uniform'],
  assets: [],
  fallbacks: {
    default_asset_id: 'miku_core_neutral',
    emotion_fallbacks: {},
    state_fallbacks: {},
  },
};

describe('Messenger Stage Redesign & Unified Journal (PR #38)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('renders MessengerChatPanel with chronological oldest->newest order, 2-sided bubbles, typing indicator, send & auto-mic toggle', async () => {
    const onSendMessage = vi.fn();
    const onToggleHandsFree = vi.fn();
    const onToggleMute = vi.fn();
    const onNewConversation = vi.fn();

    // useSidecarSession stores history newest-first
    const newestFirstHistory: DialogueHistoryEntry[] = [
      {
        id: 'm-2',
        timestamp: '10:02',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: '抹茶ラテが好きだよ。',
        textVi: 'Mình thích trà sữa matcha nhất đấy.',
        emotionLabel: 'Vui vẻ',
      },
      {
        id: 'm-1',
        timestamp: '10:01',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Miku thích uống gì?',
        textVi: 'Miku thích uống gì?',
        emotionLabel: 'Bạn',
      },
    ];

    const user = userEvent.setup();
    render(
      <>
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Vui vẻ"
          dialogueVi="Mình thích trà sữa matcha nhất đấy."
          isSpeakingAudio={true}
          handsFreeEnabled={true}
          voiceState="listening"
          onToggleHandsFree={onToggleHandsFree}
        />
        <MessengerChatPanel
          characterId="miku_nakano"
          characterDisplayName="Nakano Miku"
          dialogueVi="Mình thích trà sữa matcha nhất đấy."
          isThinking={true}
          isSpeakingAudio={true}
          isMuted={false}
          voiceState="listening"
          missingKeyError={null}
          history={newestFirstHistory}
          onSendMessage={onSendMessage}
          onToggleMute={onToggleMute}
          onNewConversation={onNewConversation}
          onOpenSettings={vi.fn()}
          onPlaceholderAction={vi.fn()}
        />
      </>,
    );

    // StageSubtitleStrip renders compactly with active waveform & Micro tự động button
    const subtitleStrip = screen.getByLabelText('Phụ đề sân khấu');
    expect(within(subtitleStrip).getByText('Miku')).toBeInTheDocument();
    expect(within(subtitleStrip).getByText('Vui vẻ')).toBeInTheDocument();
    expect(within(subtitleStrip).getByTestId('speaking-waveform')).toHaveClass('waveform--speaking');
    const autoMicBtn = within(subtitleStrip).getByRole('button', { name: 'Micro tự động: BẬT' });

    // Micro tự động MUST NOT be inside MessengerChatPanel composer
    const messengerPanel = screen.getByLabelText('Khung nhắn tin với Nakano Miku');
    expect(
      within(messengerPanel).queryByRole('button', { name: /Micro tự động/i }),
    ).not.toBeInTheDocument();

    // Old 3-block FloatingRightHud is not present
    expect(screen.queryByLabelText('Bảng trạng thái đồng hành')).not.toBeInTheDocument();

    // Messenger thread reverses newest-first -> oldest on top, newest at bottom
    const log = screen.getByRole('log', { name: 'Luồng tin nhắn' });
    const bubbles = Array.from(log.querySelectorAll('article.chat-bubble-row'));
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toHaveAttribute('data-role', 'user');
    expect(bubbles[0]).toHaveTextContent('Miku thích uống gì?');
    expect(bubbles[1]).toHaveAttribute('data-role', 'assistant');
    expect(bubbles[1]).toHaveTextContent('Mình thích trà sữa matcha nhất đấy.');
    expect(bubbles[1]).toHaveTextContent('抹茶ラテが好きだよ。');

    // Typing indicator visible when isThinking=true
    expect(screen.getByTestId('messenger-typing-indicator')).toBeInTheDocument();

    // Auto-mic toggle in StageSubtitleStrip & mute & new conversation actions
    await user.click(autoMicBtn);
    expect(onToggleHandsFree).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Giọng: Bật' }));
    expect(onToggleMute).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '+ Mới' }));
    expect(onNewConversation).toHaveBeenCalledTimes(1);
  });

  it('supports in-chat Lịch sử session switcher, hides composer in history mode, searches, and switches session', async () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).toISOString();
    const yesterdayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 20, 0, 0).toISOString();

    const conversations: ConversationSummary[] = [
      {
        id: 'conv-1',
        character_id: 'miku_nakano',
        title: 'Cuộc trò chuyện mới',
        status: 'active',
        created_at: todayIso,
        updated_at: todayIso,
      },
      {
        id: 'conv-old',
        character_id: 'miku_nakano',
        title: 'Ôn thi lịch sử Nhật Bản',
        status: 'active',
        created_at: yesterdayIso,
        updated_at: yesterdayIso,
      },
    ];

    const journalEntries: DialogueHistoryEntry[] = [
      {
        id: 'ij-1',
        timestamp: '10:00',
        createdAt: todayIso,
        conversationId: 'conv-1',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: '抹茶が好き。',
        textVi: 'Mình thích trà xanh matcha.',
        emotionLabel: 'Vui vẻ',
      },
      {
        id: 'ij-2',
        timestamp: '10:02',
        createdAt: todayIso,
        conversationId: 'conv-1',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Còn bánh ngọt thì sao?',
        textVi: 'Còn bánh ngọt thì sao?',
        emotionLabel: 'Bạn',
      },
      {
        id: 'ij-3',
        timestamp: '20:00',
        createdAt: yesterdayIso,
        conversationId: 'conv-old',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: '歴史の勉強しよう。',
        textVi: 'Hôm qua chúng ta ôn bài rất tốt.',
        emotionLabel: 'Bình tĩnh',
      },
    ];

    const onSelectConversation = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        dialogueVi="Xin chào!"
        isThinking={false}
        missingKeyError={null}
        history={[]}
        journalEntries={journalEntries}
        conversations={conversations}
        activeConversationId="conv-1"
        onSendMessage={vi.fn()}
        onSelectConversation={onSelectConversation}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );

    expect(container.querySelector('.messenger-composer')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Lịch sử' }));
    // Composer must be completely hidden when viewing history, and no Nhật ký đầy đủ button
    expect(container.querySelector('.messenger-composer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Nhật ký đầy đủ' })).toBeNull();
    expect(screen.getByText('Chọn phiên để mở & chat tiếp')).toBeInTheDocument();
    expect(screen.getByText('2 phiên đã lưu')).toBeInTheDocument();

    const historyView = screen.getByLabelText('Lịch sử phiên trò chuyện');
    const dayLabels = Array.from(historyView.querySelectorAll('.messenger-history-day-label')).map(
      (el) => el.textContent ?? '',
    );
    expect(dayLabels.some((label) => /Hôm nay/.test(label))).toBe(true);
    expect(dayLabels.some((label) => /Hôm qua/.test(label))).toBe(true);
    expect(within(historyView).getAllByText('1 phiên')).toHaveLength(2);
    expect(within(historyView).getByText('Đang mở')).toBeInTheDocument();
    expect(historyView.querySelector('.bh-history-day-bar')).toBeInTheDocument();
    expect(historyView.querySelector('.bh-history-day-line')).toBeInTheDocument();
    expect(historyView.querySelector('.bh-session-active-dot')).toBeInTheDocument();
    expect(within(historyView).getByText('VI / JP')).toBeInTheDocument();

    const search = within(historyView).getByLabelText('Tìm kiếm phiên trò chuyện');
    fireEvent.change(search, { target: { value: 'ôn bài' } });
    expect(within(historyView).getByText('Ôn thi lịch sử Nhật Bản')).toBeInTheDocument();
    expect(within(historyView).queryByText('Còn bánh ngọt thì sao?')).not.toBeInTheDocument();
    const clearSearchBtn = within(historyView).getByRole('button', { name: 'Xoá từ khoá tìm kiếm' });
    fireEvent.click(clearSearchBtn);
    expect((search as HTMLInputElement).value).toBe('');
    expect(within(historyView).getByText('Còn bánh ngọt thì sao?')).toBeInTheDocument();

    await user.click(within(historyView).getByRole('button', { name: /Ôn thi lịch sử Nhật Bản/i }));
    expect(onSelectConversation).toHaveBeenCalledWith('conv-old');
    expect(screen.queryByLabelText('Lịch sử phiên trò chuyện')).not.toBeInTheDocument();
    expect(container.querySelector('.messenger-composer')).toBeInTheDocument();
  });

  it('renders chronological date dividers in active Messenger chat when messages span multiple days', () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 30, 0).toISOString();
    const yesterdayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 21, 15, 0).toISOString();

    // Newest-first as stored in useSidecarSession
    const newestFirst: DialogueHistoryEntry[] = [
      {
        id: 'm-today',
        timestamp: '09:30',
        createdAt: todayIso,
        conversationId: 'conv-1',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: 'おはよう！',
        textVi: 'Chào buổi sáng!',
        emotionLabel: 'Vui vẻ',
      },
      {
        id: 'm-yesterday',
        timestamp: '21:15',
        createdAt: yesterdayIso,
        conversationId: 'conv-1',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Chào Miku tối nay nhé',
        textVi: 'Chào Miku tối nay nhé',
        emotionLabel: 'Bạn',
      },
    ];

    render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        dialogueVi="Chào buổi sáng!"
        isThinking={false}
        missingKeyError={null}
        history={newestFirst}
        onSendMessage={vi.fn()}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );

    const log = screen.getByRole('log', { name: 'Luồng tin nhắn' });
    const dividers = Array.from(log.querySelectorAll('.chat-date-divider'));
    expect(dividers).toHaveLength(2);
    expect(dividers[0]).toHaveTextContent(/Hôm qua ·/);
    expect(dividers[1]).toHaveTextContent(/Hôm nay ·/);
  });

  it('shows collapsed error banner with Mở Cài đặt API Key inside StageSubtitleStrip when chatCollapsed=true', async () => {
    const onOpenSettings = vi.fn();
    const user = userEvent.setup();

    render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Chào bạn"
        chatCollapsed={true}
        missingKeyError="Chưa có API key."
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(screen.getByText('Chưa có API key.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mở Cài đặt API Key' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('supports collapsing/reopening Messenger panel (centering character) and resizing width with safe clamp', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    const user = userEvent.setup();
    render(<App />);

    const mainEl = document.querySelector('main.stage-workspace') as HTMLElement;
    expect(mainEl).toHaveClass('stage-workspace--centered');

    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    expect(mainEl).toHaveClass('stage-workspace--messenger');
    expect(mainEl.style.getPropertyValue('--messenger-width')).toBe('388px');

    // Resize via keyboard ArrowLeft/ArrowRight on separator
    const separator = screen.getByRole('separator', {
      name: 'Kéo để thay đổi kích thước khung chat',
    });
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(mainEl.style.getPropertyValue('--messenger-width')).toBe('412px');

    // Collapse chat -> stage-workspace--centered + Mở khung chat FAB appears
    await user.click(screen.getByRole('button', { name: 'Thu gọn khung chat' }));
    await waitFor(() => {
      expect(mainEl).toHaveClass('stage-workspace--centered');
    });
    expect(screen.queryByLabelText('Khung nhắn tin với Nakano Miku')).not.toBeInTheDocument();

    const reopenBtn = screen.getByRole('button', { name: 'Mở khung chat' });
    await user.click(reopenBtn);
    await waitFor(() => {
      expect(mainEl).toHaveClass('stage-workspace--messenger');
    });
    expect(screen.getByLabelText('Khung nhắn tin với Nakano Miku')).toBeInTheDocument();
  });

  it('sends user text message from MessengerChatPanel composer when not thinking', async () => {
    const onSendMessage = vi.fn();
    const user = userEvent.setup();

    render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        dialogueVi="Xin chào!"
        isThinking={false}
        missingKeyError={null}
        history={[]}
        onSendMessage={onSendMessage}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );

    const input = screen.getByLabelText('Nhập tin nhắn cho Nakano Miku');
    await user.type(input, 'Hôm nay trời đẹp quá{enter}');
    expect(onSendMessage).toHaveBeenCalledWith('Hôm nay trời đẹp quá');
  });

  it('renders consolidated Tâm trạng hiện tại (Bond Lv + 4 emotion buttons) and Cảnh nền Sân khấu inside CharactersPanel', async () => {
    const onSelectEmotion = vi.fn();
    const onSelectScene = vi.fn();
    const user = userEvent.setup();

    render(
      <CharactersPanel
        character={SAMPLE_CHARACTER}
        characters={[SAMPLE_CHARACTER]}
        activeCharacterId="miku_nakano"
        activeEmotion="shy"
        activePreset={{
          key: 'shy',
          labelVi: 'Ngại ngùng',
          badgeText: 'Ngại ngùng · shy',
          dialogueJa: '…',
          dialogueVi: '…',
        }}
        activeAssetId="miku_core_neutral"
        activeScene="default"
        relationshipProfile={{
          character_id: 'miku_nakano',
          bond_level: 6,
          bond_xp: 48,
          total_turns: 22,
          preferred_topics: [],
          memory_enabled: true,
          version: 1,
          updated_at: '2026-12-10T00:00:00Z',
        }}
        onnxVoicePackStatus="unconfigured"
        onPreviewAsset={vi.fn()}
        onSelectEmotion={onSelectEmotion}
        onSelectScene={onSelectScene}
        onOpenSettings={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const charPanel = screen.getByLabelText('Hồ sơ nhân vật');
    expect(within(charPanel).getByText('Đang ở cùng bạn')).toBeInTheDocument();
    expect(within(charPanel).queryByText(/Thân thiết Lv/i)).not.toBeInTheDocument();

    await user.click(within(charPanel).getAllByRole('button', { name: /vui vẻ/i })[0]);
    expect(onSelectEmotion).toHaveBeenCalledWith('happy');

    await user.click(screen.getByRole('button', { name: /hoàng hôn/i }));
    expect(onSelectScene).toHaveBeenCalledWith('sunset_warm');
  });

  it('switches conversation from Lịch sử while verifying 4-tab Dock (no Nhật ký tab) and syncing Overlay conversationId', async () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 11, 0, 0).toISOString();
    const yesterdayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 20, 0, 0).toISOString();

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
    const emitSyncSpy = vi.spyOn(stageSyncBridge, 'emitStageStateSync').mockResolvedValue(undefined);

    class StubWs {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        window.setTimeout(() => this.onopen?.(), 0);
      }
      send() {}
      close() {}
    }
    vi.stubGlobal('WebSocket', StubWs as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-miku');
    URL.revokeObjectURL = vi.fn();

    const cleanupCalls: string[] = [];
    const createCalls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/conversations/empty') && init?.method === 'DELETE') {
          cleanupCalls.push(url);
          return new Response(JSON.stringify({ deleted_count: 1 }), { status: 200 });
        }
        if (url.endsWith('/api/v1/conversations') && init?.method === 'POST') {
          createCalls.push(url);
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (url.includes('/api/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', version: '0.5.0' }), { status: 200 });
        }
        if (url.includes('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['vi-VN'],
              access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/providers')) {
          return new Response(
            JSON.stringify({
              profiles: [],
              access_modes: [],
              supported_models: {},
              vault_available: true,
              vault_error: null,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/memories')) {
          return new Response(
            JSON.stringify({
              memories: [],
              total: 0,
              relationship_profile: null,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/proactive')) {
          return new Response(
            JSON.stringify({
              settings: null,
              reminders: [],
              events: [],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/characters') && !url.includes('/assets')) {
          return new Response(JSON.stringify({ characters: [SAMPLE_CHARACTER] }), { status: 200 });
        }
        if (url.includes('/api/v1/conversations?') || url.endsWith('/api/v1/conversations')) {
          return new Response(
            JSON.stringify({
              conversations: [
                {
                  id: 'm0-main-stage-session',
                  character_id: 'miku_nakano',
                  title: 'Phiên hôm nay',
                  status: 'active',
                  created_at: todayIso,
                  updated_at: todayIso,
                },
                {
                  id: 'conv-yesterday',
                  character_id: 'miku_nakano',
                  title: 'Phiên hôm qua',
                  status: 'active',
                  created_at: yesterdayIso,
                  updated_at: yesterdayIso,
                },
              ],
              total: 2,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/conversations/m0-main-stage-session/messages')) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: 'm0-main-stage-session',
                character_id: 'miku_nakano',
                title: 'Phiên hôm nay',
                status: 'active',
                created_at: todayIso,
                updated_at: todayIso,
              },
              messages: [
                {
                  id: 'msg-today-1',
                  conversation_id: 'm0-main-stage-session',
                  role: 'assistant',
                  text: '今日もよろしくね。',
                  locale: 'ja-JP',
                  metadata_json: { emotion: 'happy', subtitle_vi: 'Hôm nay cũng cố gắng nhé.' },
                  created_at: todayIso,
                },
              ],
              total: 1,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/conversations/conv-yesterday/messages')) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: 'conv-yesterday',
                character_id: 'miku_nakano',
                title: 'Phiên hôm qua',
                status: 'active',
                created_at: yesterdayIso,
                updated_at: yesterdayIso,
              },
              messages: [
                {
                  id: 'msg-old-1',
                  conversation_id: 'conv-yesterday',
                  role: 'user',
                  text: 'Tối qua mình học sử Nhật đó',
                  locale: 'vi-VN',
                  metadata_json: {},
                  created_at: yesterdayIso,
                },
                {
                  id: 'msg-old-2',
                  conversation_id: 'conv-yesterday',
                  role: 'assistant',
                  text: '戦国時代は面白いよね。',
                  locale: 'ja-JP',
                  metadata_json: {
                    emotion: 'happy',
                    subtitle_vi: 'Thời Chiến Quốc thú vị lắm đúng không.',
                  },
                  created_at: yesterdayIso,
                },
              ],
              total: 2,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/conversations/journal')) {
          return new Response(
            JSON.stringify({
              character_id: 'miku_nakano',
              messages: [
                {
                  id: 'msg-old-1',
                  conversation_id: 'conv-yesterday',
                  role: 'user',
                  text: 'Tối qua mình học sử Nhật đó',
                  locale: 'vi-VN',
                  metadata_json: {},
                  created_at: yesterdayIso,
                },
                {
                  id: 'msg-old-2',
                  conversation_id: 'conv-yesterday',
                  role: 'assistant',
                  text: '戦国時代は面白いよね。',
                  locale: 'ja-JP',
                  metadata_json: {
                    emotion: 'happy',
                    subtitle_vi: 'Thời Chiến Quốc thú vị lắm đúng không.',
                  },
                  created_at: yesterdayIso,
                },
                {
                  id: 'msg-today-1',
                  conversation_id: 'm0-main-stage-session',
                  role: 'assistant',
                  text: '今日もよろしくね。',
                  locale: 'ja-JP',
                  metadata_json: { emotion: 'happy', subtitle_vi: 'Hôm nay cũng cố gắng nhé.' },
                  created_at: todayIso,
                },
              ],
              total: 3,
              conversation_count: 2,
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(emitSyncSpy).toHaveBeenCalled();
    });
    // Startup begins with a fresh empty chat (open Messenger panel to verify empty thread)
    await user.click(screen.getByRole('button', { name: 'Mở khung chat' }));
    const chatLog = screen.getByRole('log', { name: 'Luồng tin nhắn' });
    expect(chatLog.querySelectorAll('article.chat-bubble-row')).toHaveLength(0);
    expect(screen.queryByText('Hôm nay cũng cố gắng nhé.')).not.toBeInTheDocument();
    expect(createCalls).toHaveLength(0);
    expect(emitSyncSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: expect.not.stringMatching(/^m0-main-stage-session$/),
      }),
    );

    // Open Menu drawer and verify 4 tabs (Sân khấu, Ký ức, Nhân vật, Cài đặt) and NO Nhật ký tab
    await user.click(screen.getByRole('button', { name: /Menu/i }));
    const dock = screen.getByLabelText('Điều hướng chính');
    const dockButtons = within(dock).getAllByRole('button');
    expect(dockButtons.map((btn) => btn.getAttribute('aria-label'))).toEqual([
      'Trang chủ',
      'Ký ức',
      'Nhân vật',
      'Cài đặt',
    ]);
    expect(within(dock).queryByRole('button', { name: 'Nhật ký' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Đóng menu' }));

    // Open Lịch sử in Messenger panel and verify composer is hidden & no Nhật ký đầy đủ button
    await user.click(screen.getByRole('button', { name: 'Lịch sử' }));
    expect(document.querySelector('.messenger-composer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Nhật ký đầy đủ' })).toBeNull();
    expect(screen.getByText('Chọn phiên để mở & chat tiếp')).toBeInTheDocument();
    expect(screen.getByText('2 phiên đã lưu')).toBeInTheDocument();

    const historyView = screen.getByLabelText('Lịch sử phiên trò chuyện');
    await user.click(within(historyView).getByRole('button', { name: /^Phiên hôm qua/i }));

    await waitFor(() => {
      expect(screen.getAllByText('Thời Chiến Quốc thú vị lắm đúng không.').length).toBeGreaterThanOrEqual(1);
    });
    expect(document.querySelector('.messenger-composer')).toBeInTheDocument();
    expect(screen.getByText('Tối qua mình học sử Nhật đó')).toBeInTheDocument();
    expect(emitSyncSpy).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-yesterday' }),
    );
    await waitFor(() => {
      expect(cleanupCalls.some((u) => u.includes('exclude_conversation_id=conv-yesterday'))).toBe(true);
    });

    // Clicking + Mới creates a lazy RAM session (no POST /api/v1/conversations), and clicking again reuses it
    await user.click(screen.getByRole('button', { name: '+ Mới' }));
    await waitFor(() => {
      expect(screen.getByText('Đã bắt đầu cuộc hội thoại mới.')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: '+ Mới' }));
    await waitFor(() => {
      expect(screen.getByText('Đang ở sẵn một cuộc trò chuyện mới.')).toBeInTheDocument();
    });
    expect(createCalls).toHaveLength(0);
  });

  it('syncs OverlayApp WebSocket to Main Window fresh startup UUID without generating a mismatched room', async () => {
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

    let syncListener: ((snapshot: stageSyncBridge.StageSyncSnapshot) => void) | undefined;
    vi.spyOn(stageSyncBridge, 'listenStageStateSync').mockImplementation(async (cb) => {
      syncListener = cb;
      return () => {};
    });

    const wsUrls: string[] = [];
    class RecordingWs {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        wsUrls.push(url);
        window.setTimeout(() => this.onopen?.(), 0);
      }
      send() {}
      close() {}
    }
    vi.stubGlobal('WebSocket', RecordingWs as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-overlay');
    URL.revokeObjectURL = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', version: '0.5.0' }), { status: 200 });
        }
        if (url.includes('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['vi-VN'],
              access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/characters') && !url.includes('/assets')) {
          return new Response(JSON.stringify({ characters: [SAMPLE_CHARACTER] }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    render(<OverlayApp />);

    await waitFor(() => {
      expect(wsUrls.some((u) => u.includes('/api/v1/ws/conversations/m0-main-stage-session'))).toBe(
        true,
      );
    });
    const initialCount = wsUrls.length;

    act(() => {
      syncListener?.({
        conversationId: 'fresh-uuid-from-main',
        characterId: 'miku_nakano',
        emotion: 'neutral',
        assetId: 'miku_core_neutral',
        dialogueVi: 'Chào buổi chiều!',
        transitionMs: 250,
        subtitleRevision: 1,
        updatedAt: Date.now(),
      });
    });

    await waitFor(() => {
      expect(
        wsUrls
          .slice(initialCount)
          .some((u) => u.includes('/api/v1/ws/conversations/fresh-uuid-from-main')),
      ).toBe(true);
    });
  });

  it('preserves the active conversationId when retryConnect() restarts sidecar mid-session', async () => {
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
    vi.spyOn(tauriBridge, 'restartSidecar').mockResolvedValue({
      host: '127.0.0.1',
      port: 54322,
      sessionToken: 'ram-only-token-2',
      version: '0.5.0',
    });

    class StubWs {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        window.setTimeout(() => this.onopen?.(), 0);
      }
      send() {}
      close() {}
    }
    vi.stubGlobal('WebSocket', StubWs as unknown as typeof WebSocket);
    URL.createObjectURL = vi.fn(() => 'blob:mock-sprite');
    URL.revokeObjectURL = vi.fn();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', version: '0.5.0' }), { status: 200 });
        }
        if (url.includes('/api/v1/config')) {
          return new Response(
            JSON.stringify({
              default_output_language: 'ja-JP',
              default_subtitle_languages: ['vi-VN'],
              access_mode: 'byok_direct',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/v1/characters') && !url.includes('/assets')) {
          return new Response(JSON.stringify({ characters: [SAMPLE_CHARACTER] }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const { result } = renderHook(() => useSidecarSession({ enableAudioPlayback: true }));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    const initialConvId = result.current.conversationId;
    expect(initialConvId).not.toBe('m0-main-stage-session');

    await act(async () => {
      await result.current.retryConnect();
    });

    expect(result.current.conversationId).toBe(initialConvId);
  });

  it('supports 2-step delete confirmation in Lịch sử without window.confirm and switches to Stop button when thinking/speaking', async () => {
    const onDeleteConversation = vi.fn().mockResolvedValue(true);
    const onCancelTurn = vi.fn();

    const { rerender } = render(
      <>
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Vui vẻ"
          dialogueVi="Chào cậu!"
          isThinking={true}
          isSpeakingAudio={false}
          handsFreeEnabled={true}
          voiceState="listening"
          onCancelTurn={onCancelTurn}
        />
        <MessengerChatPanel
          characterId="miku_nakano"
          characterDisplayName="Nakano Miku"
          dialogueVi="Chào cậu!"
          isThinking={true}
          isSpeakingAudio={false}
          history={[]}
          conversations={[
            {
              id: 'conv-delete-1',
              character_id: 'miku_nakano',
              title: 'Phiên cần xóa',
              status: 'active',
              created_at: '2026-12-10T08:00:00Z',
              updated_at: '2026-12-10T08:05:00Z',
            },
          ]}
          journalEntries={[
            {
              id: 'm-del-1',
              conversationId: 'conv-delete-1',
              speaker: 'Bạn',
              textVi: 'Tin nhắn trong phiên cần xóa',
              textJa: '',
              emotionLabel: 'Người dùng',
              timestamp: '08:05',
              createdAtIso: '2026-12-10T08:05:00Z',
            },
          ]}
          activeConversationId="conv-delete-1"
          onSendMessage={vi.fn()}
          onCancelTurn={onCancelTurn}
          onDeleteConversation={onDeleteConversation}
          onOpenSettings={vi.fn()}
          onPlaceholderAction={vi.fn()}
        />
      </>,
    );

    // 1. Both StageSubtitleStrip and MessengerChatPanel show S1 Stop button while thinking
    const stopButtons = screen.getAllByRole('button', { name: 'Dừng trả lời' });
    expect(stopButtons).toHaveLength(2);
    expect(stopButtons[1].querySelector('.bh-stop-orbit')).toBeInTheDocument();
    expect(stopButtons[1].querySelector('.bh-stop-square')).toBeInTheDocument();
    fireEvent.click(stopButtons[0]);
    fireEvent.click(stopButtons[1]);
    expect(onCancelTurn).toHaveBeenCalledTimes(2);

    // 1b. When StageSubtitleStrip is in collapsed Voice-First mode and Quick Input is expanded while thinking,
    // S1 circle stop replaces the Send button
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Chào cậu!"
        chatCollapsed={true}
        isThinking={true}
        isSpeakingAudio={false}
        handsFreeEnabled={true}
        voiceState="listening"
        onCancelTurn={onCancelTurn}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Nhắn chữ/i }));
    expect(screen.queryByRole('button', { name: 'Gửi tin nhắn nhanh' })).toBeNull();
    const quickStopBtn = document.querySelector('.bh-stop-circle-btn');
    expect(quickStopBtn).toBeInTheDocument();
    expect(quickStopBtn?.querySelector('.bh-stop-orbit')).toBeInTheDocument();
    expect(quickStopBtn?.querySelector('.bh-stop-square')).toBeInTheDocument();

    // 2. When idle (not thinking & not speaking), MessengerChatPanel returns to Gửi and StageSubtitleStrip hides Stop
    rerender(
      <>
        <StageSubtitleStrip
          characterDisplayName="Nakano Miku"
          emotionLabel="Vui vẻ"
          dialogueVi="Chào cậu!"
          isThinking={false}
          isSpeakingAudio={false}
          handsFreeEnabled={true}
          voiceState="listening"
          onCancelTurn={onCancelTurn}
        />
        <MessengerChatPanel
          characterId="miku_nakano"
          characterDisplayName="Nakano Miku"
          dialogueVi="Chào cậu!"
          isThinking={false}
          isSpeakingAudio={false}
          history={[]}
          conversations={[
            {
              id: 'conv-delete-1',
              character_id: 'miku_nakano',
              title: 'Phiên cần xóa',
              status: 'active',
              created_at: '2026-12-10T08:00:00Z',
              updated_at: '2026-12-10T08:05:00Z',
            },
          ]}
          journalEntries={[
            {
              id: 'm-del-1',
              conversationId: 'conv-delete-1',
              speaker: 'Bạn',
              textVi: 'Tin nhắn trong phiên cần xóa',
              textJa: '',
              emotionLabel: 'Người dùng',
              timestamp: '08:05',
              createdAtIso: '2026-12-10T08:05:00Z',
            },
          ]}
          activeConversationId="conv-delete-1"
          onSendMessage={vi.fn()}
          onCancelTurn={onCancelTurn}
          onDeleteConversation={onDeleteConversation}
          onOpenSettings={vi.fn()}
          onPlaceholderAction={vi.fn()}
        />
      </>,
    );

    expect(screen.queryByRole('button', { name: 'Dừng trả lời' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gửi' })).toBeInTheDocument();

    // 3. Open Lịch sử -> 2-step delete flow (Cancel keeps, Confirm deletes)
    fireEvent.click(screen.getByRole('button', { name: 'Lịch sử' }));
    const deleteBtn = screen.getByRole('button', { name: /Xóa phiên Phiên cần xóa/i });
    fireEvent.click(deleteBtn);

    expect(screen.getByRole('button', { name: 'Xác nhận xóa' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(onDeleteConversation).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Xác nhận xóa' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Xóa phiên Phiên cần xóa/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận xóa' }));
    expect(onDeleteConversation).toHaveBeenCalledWith('conv-delete-1');
  });
});
