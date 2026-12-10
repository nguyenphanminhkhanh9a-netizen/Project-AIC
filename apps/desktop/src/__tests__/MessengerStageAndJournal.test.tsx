import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { CharactersPanel } from '../components/CharactersPanel';
import { JournalPanel } from '../components/JournalPanel';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import type { CharacterSummary, DialogueHistoryEntry } from '../lib/types';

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

    await user.click(screen.getByRole('button', { name: 'Âm thanh: BẬT' }));
    expect(onToggleMute).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '+ Mới' }));
    expect(onNewConversation).toHaveBeenCalledTimes(1);
  });

  it('supports in-chat Nhật ký view toggle, daily grouping, search, and returning to chat', async () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).toISOString();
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
    ];

    const user = userEvent.setup();
    render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        dialogueVi="Xin chào!"
        isThinking={false}
        missingKeyError={null}
        history={[]}
        journalEntries={journalEntries}
        onSendMessage={vi.fn()}
        onOpenFullJournal={vi.fn()}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Nhật ký' }));
    const inChatJournal = screen.getByLabelText('Nhật ký nhanh trong khung chat');
    const dayPill = within(inChatJournal).getByRole('button', { name: /Hôm nay/i });
    expect(dayPill).toHaveAttribute('aria-expanded', 'false');
    expect(within(inChatJournal).queryByText('Mình thích trà xanh matcha.')).not.toBeInTheDocument();

    await user.click(dayPill);
    expect(dayPill).toHaveAttribute('aria-expanded', 'true');
    expect(within(inChatJournal).getByText('Mình thích trà xanh matcha.')).toBeInTheDocument();

    const search = within(inChatJournal).getByLabelText('Tìm nhanh trong nhật ký');
    fireEvent.change(search, { target: { value: 'bánh ngọt' } });
    expect(within(inChatJournal).getByText('Còn bánh ngọt thì sao?')).toBeInTheDocument();
    expect(within(inChatJournal).queryByText('Mình thích trà xanh matcha.')).not.toBeInTheDocument();

    await user.click(within(inChatJournal).getByRole('button', { name: '← Quay lại chat' }));
    expect(screen.queryByLabelText('Nhật ký nhanh trong khung chat')).not.toBeInTheDocument();
    expect(screen.getByRole('log', { name: 'Luồng tin nhắn' })).toBeInTheDocument();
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

    const moodSection = screen.getByLabelText('Tâm trạng hiện tại và Độ thân thiết');
    expect(within(moodSection).getByText('Ngại ngùng · shy')).toBeInTheDocument();
    expect(within(moodSection).getByText('Độ thân thiết · Bond Lv.6')).toBeInTheDocument();
    expect(within(moodSection).getByText('48%')).toBeInTheDocument();

    await user.click(within(moodSection).getByRole('button', { name: 'Vui vẻ' }));
    expect(onSelectEmotion).toHaveBeenCalledWith('happy');

    await user.click(screen.getByRole('button', { name: 'Hoàng Hôn Ấm' }));
    expect(onSelectScene).toHaveBeenCalledWith('sunset_warm');
  });

  it('supports JournalPanel unified ChatBubble view, day grouping, expand/collapse all, and keyword search', async () => {
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0).toISOString();
    const oldIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 20, 0, 0).toISOString();

    const entries: DialogueHistoryEntry[] = [
      {
        id: 'j-1',
        timestamp: '09:00',
        createdAt: todayIso,
        conversationId: 'conv-today',
        role: 'user',
        speaker: 'Bạn',
        textJa: 'Hôm nay học gì đây?',
        textVi: 'Hôm nay học gì đây?',
        emotionLabel: 'Bạn',
      },
      {
        id: 'j-2',
        timestamp: '09:01',
        createdAt: todayIso,
        conversationId: 'conv-today',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: '歴史の勉強をしよう。',
        textVi: 'Chúng ta cùng học lịch sử nhé.',
        emotionLabel: 'Vui vẻ',
      },
      {
        id: 'j-3',
        timestamp: '20:00',
        createdAt: oldIso,
        conversationId: 'conv-old',
        role: 'assistant',
        speaker: 'Nakano Miku',
        textJa: 'おやすみ。',
        textVi: 'Chúc ngủ ngon.',
        emotionLabel: 'An ủi',
      },
    ];

    const user = userEvent.setup();
    render(
      <JournalPanel
        conversationId="conv-today"
        characterId="miku_nakano"
        characterName="Nakano Miku"
        history={entries}
        onNewConversation={vi.fn()}
        onBackToStage={vi.fn()}
      />,
    );

    const log = screen.getByRole('log', { name: 'Danh sách tin nhắn đã lưu' });
    expect(log.querySelectorAll('article.chat-bubble-row')).toHaveLength(3);
    expect(log.querySelector('article[data-role="user"]')).toHaveTextContent('Hôm nay học gì đây?');
    expect(log.querySelector('article[data-role="assistant"]')).toHaveTextContent('Chúng ta cùng học lịch sử nhé.');

    // Collapse all -> Expand all
    await user.click(screen.getByRole('button', { name: 'Thu gọn tất cả' }));
    expect(screen.queryByText('Chúc ngủ ngon.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Mở rộng tất cả' }));
    expect(screen.getByText('Chúc ngủ ngon.')).toBeInTheDocument();

    // Keyword search filters entries and updates match count
    const searchInput = screen.getByLabelText('Tìm kiếm trong nhật ký');
    fireEvent.change(searchInput, { target: { value: 'lịch sử' } });
    expect(screen.getByText('1 kết quả')).toBeInTheDocument();
    expect(screen.getByText('Chúng ta cùng học lịch sử nhé.')).toBeInTheDocument();
    expect(screen.queryByText('Chúc ngủ ngon.')).not.toBeInTheDocument();

    // Clear search restores all entries
    await user.click(screen.getByRole('button', { name: 'Xóa từ khóa tìm kiếm' }));
    expect(screen.getByText('Chúc ngủ ngon.')).toBeInTheDocument();
  });
});
