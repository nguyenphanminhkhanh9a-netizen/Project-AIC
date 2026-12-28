import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueHourRightPanel } from '../components/BlueHourRightPanel';
import { CharactersPanel } from '../components/CharactersPanel';
import { ChatBubble } from '../components/ChatBubble';
import { FloatingLeftDock } from '../components/FloatingLeftDock';
import { FramelessTitlebar } from '../components/FramelessTitlebar';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import * as tauriBridge from '../lib/tauriBridge';
import {
  DIALOGUE_FONT_KEY,
  readDialogueFont,
  readStageDialogueStyle,
  STAGE_DIALOGUE_STYLE_KEY,
  writeDialogueFont,
  writeStageDialogueStyle,
} from '../lib/stageAppearance';
import type { CharacterSummary, DialogueHistoryEntry } from '../lib/types';

function makeCharacter(overrides?: Partial<CharacterSummary>): CharacterSummary {
  return {
    character_id: 'miku_nakano',
    display_name: 'Nakano Miku',
    schema_version: '1.0',
    default_locale: 'ja-JP',
    default_outfit: 'default',
    description: 'Miku test pack',
    default_asset_id: 'miku_core_idle_neutral',
    asset_count: 1,
    outfits: ['default'],
    assets: [
      {
        asset_id: 'miku_core_idle_neutral',
        path: 'assets/neutral.webp',
        format: 'webp',
        state: 'idle',
        emotion: 'neutral',
        intensity: 0.5,
        outfit: 'default',
        pose: 'standing',
        action: 'idle',
        asset_type: 'sprite_full',
        is_core: true,
        status: 'ready',
        tags: [],
        priority: 100,
      },
    ],
    fallbacks: {
      default_asset_id: 'miku_core_idle_neutral',
      emotion_fallbacks: {},
      state_fallbacks: {},
    },
    has_custom_avatar: false,
    ...overrides,
  };
}

function makeMsg(
  id: string,
  role: 'user' | 'assistant',
  textVi: string,
  extra?: Partial<DialogueHistoryEntry>,
): DialogueHistoryEntry {
  return {
    id,
    role,
    timestamp: '10:00',
    createdAt: '2026-12-28T03:00:00.000Z',
    speaker: role === 'user' ? 'Bạn' : 'Nakano Miku',
    textVi,
    textJa: role === 'user' ? textVi : 'テストです。',
    emotionLabel: role === 'user' ? '' : 'Vui vẻ',
    ...extra,
  };
}

describe('PR #104 Visual Polish', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, String(value));
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        get length() {
          return store.size;
        },
      },
    });
    vi.restoreAllMocks();
  });

  it('FramelessTitlebar renders 3 window controls, handles clicks & double-click, and stays safe outside Tauri', async () => {
    const user = userEvent.setup();
    const minSpy = vi.spyOn(tauriBridge, 'minimizeMainWindow').mockResolvedValue();
    const maxSpy = vi.spyOn(tauriBridge, 'toggleMaximizeMainWindow').mockResolvedValue();
    const closeSpy = vi.spyOn(tauriBridge, 'closeMainWindow').mockResolvedValue();
    const isMaxSpy = vi.spyOn(tauriBridge, 'isMainWindowMaximized').mockResolvedValue(false);
    const listenSpy = vi
      .spyOn(tauriBridge, 'listenMainWindowResized')
      .mockResolvedValue(() => {});

    const { container } = render(<FramelessTitlebar />);
    expect(isMaxSpy).toHaveBeenCalledTimes(1);
    expect(listenSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Thu nhỏ cửa sổ' }));
    expect(minSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Phóng to cửa sổ' }));
    expect(maxSpy).toHaveBeenCalledTimes(1);

    const dragArea = container.querySelector('.bh-titlebar-drag-area') as HTMLElement;
    fireEvent.doubleClick(dragArea);
    expect(maxSpy).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: 'Đóng ứng dụng' }));
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Inside Tauri runtime, double-click on drag area must NOT double-toggle (native drag.js handles it)
    const runtimeSpy = vi.spyOn(tauriBridge, 'isTauriRuntime').mockReturnValue(true);
    fireEvent.doubleClick(dragArea);
    expect(maxSpy).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Phóng to cửa sổ' }));
    expect(maxSpy).toHaveBeenCalledTimes(3);
    runtimeSpy.mockRestore();
  });

  it('BlueHourRightPanel exposes Kiểu lời thoại and Kiểu chữ without Tự lưu badge and persists via stageAppearance', async () => {
    const user = userEvent.setup();
    const onChangeStyle = vi.fn((s) => writeStageDialogueStyle(s));
    const onChangeFont = vi.fn((f) => writeDialogueFont(f));

    render(
      <BlueHourRightPanel
        activeScene="default"
        scrimOpacity={0.1}
        activeMemoryCount={3}
        characterShortName="Miku"
        dialogueStyle="capsule_pill"
        onChangeDialogueStyle={onChangeStyle}
        dialogueFont="lora"
        onChangeDialogueFont={onChangeFont}
        onSelectScene={() => {}}
        onChangeScrimOpacity={() => {}}
        onOpenMemories={() => {}}
      />,
    );

    expect(screen.queryByText(/Tự lưu/i)).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Kiểu lời thoại' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Kiểu chữ' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Luồng tin' }));
    expect(onChangeStyle).toHaveBeenCalledWith('live_stream');
    expect(window.localStorage.getItem(STAGE_DIALOGUE_STYLE_KEY)).toBe('live_stream');
    expect(readStageDialogueStyle()).toBe('live_stream');

    await user.click(screen.getByRole('button', { name: 'Lexend' }));
    expect(onChangeFont).toHaveBeenCalledWith('lexend');
    expect(window.localStorage.getItem(DIALOGUE_FONT_KEY)).toBe('lexend');
    expect(readDialogueFont()).toBe('lexend');
  });

  it('StageSubtitleStrip supports capsule_pill, glass_card, live_stream when collapsed and reverts to original strip when chat is open', async () => {
    const user = userEvent.setup();
    const onOpenChat = vi.fn();
    const longText =
      'Đây là một câu nói khá dài của Miku để kiểm tra giới hạn dòng hiển thị và bảo đảm chỉ xuất hiện đúng một nút Xem thêm ở cuối khung lời thoại mà không bao giờ làm phồng khung sân khấu.';

    const { rerender, container } = render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi={longText}
        dialogueJa="長いメッセージです。"
        lastUserMessage="Kể chuyện đi"
        chatCollapsed={true}
        dialogueStyle="capsule_pill"
        avatarUrl="blob:kimono-avatar"
        onOpenChat={onOpenChat}
      />,
    );

    expect(container.querySelector('[data-dialogue-style="capsule_pill"]')).toBeInTheDocument();
    const expandBtns = screen.getAllByRole('button', { name: 'Xem thêm ›' });
    expect(expandBtns).toHaveLength(1);
    await user.click(expandBtns[0]);
    expect(onOpenChat).toHaveBeenCalledTimes(1);

    // Short 2-line message must NOT show Xem thêm ›
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi={'Chào bạn.\nHôm nay ổn chứ?'}
        chatCollapsed={true}
        dialogueStyle="capsule_pill"
        onOpenChat={onOpenChat}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Xem thêm ›' })).not.toBeInTheDocument();

    // 4-line message exceeding 3-line clamp MUST show exactly 1 Xem thêm ›
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi={'Dòng 1\nDòng 2\nDòng 3\nDòng 4'}
        chatCollapsed={true}
        dialogueStyle="capsule_pill"
        onOpenChat={onOpenChat}
      />,
    );
    expect(screen.getAllByRole('button', { name: 'Xem thêm ›' })).toHaveLength(1);

    // Thinking state in capsule_pill shows 3 dots
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi={longText}
        chatCollapsed={true}
        dialogueStyle="capsule_pill"
        isThinking={true}
      />,
    );
    expect(container.querySelector('.bh-think-dots')).toBeInTheDocument();

    // glass_card shows user echo and hearing label
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Mình nghe đây."
        lastUserMessage="Hôm nay trời mưa"
        chatCollapsed={true}
        dialogueStyle="glass_card"
      />,
    );
    expect(container.querySelector('[data-dialogue-style="glass_card"]')).toBeInTheDocument();
    expect(screen.getByText('Bạn: Hôm nay trời mưa')).toBeInTheDocument();

    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Mình nghe đây."
        lastUserMessage="Hôm nay trời mưa"
        chatCollapsed={true}
        dialogueStyle="glass_card"
        voiceState="hearing_speech"
      />,
    );
    expect(screen.getByText('Đang nghe…')).toBeInTheDocument();

    // live_stream caps to 4 recent entries and shows wave-only draft bubble while hearing
    const sixMessages = [
      makeMsg('m6', 'assistant', 'Tin 6'),
      makeMsg('m5', 'user', 'Tin 5'),
      makeMsg('m4', 'assistant', 'Tin 4'),
      makeMsg('m3', 'user', 'Tin 3'),
      makeMsg('m2', 'assistant', 'Tin 2'),
      makeMsg('m1', 'user', 'Tin 1'),
    ];
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Tin 6"
        chatCollapsed={true}
        dialogueStyle="live_stream"
        recentMessages={sixMessages}
        voiceState="hearing_speech"
      />,
    );
    expect(container.querySelector('[data-dialogue-style="live_stream"]')).toBeInTheDocument();
    expect(screen.queryByText('Tin 1')).not.toBeInTheDocument();
    expect(screen.getByText('Tin 6')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Đang nghe giọng nói' })).toBeInTheDocument();
    expect(screen.queryByText('Đang nghe bạn nói…')).not.toBeInTheDocument();

    // When chat is OPEN, disable all 3 styles and restore original 2-line strip
    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Tin 6"
        chatCollapsed={false}
        dialogueStyle="live_stream"
        isThinking={true}
        thinkingLane="deep"
      />,
    );
    expect(container.querySelector('[data-dialogue-style]')).not.toBeInTheDocument();
    expect(screen.getByText('Đang suy nghĩ kỹ hơn…')).toBeInTheDocument();
  });

  it('MessengerChatPanel groups consecutive messages, preserves Japanese hover, and ChatBubble copies textVi', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    // history is newest-first
    const messages: DialogueHistoryEntry[] = [
      makeMsg('a2', 'assistant', 'Tin trợ lý thứ 2'),
      makeMsg('a1', 'assistant', 'Tin trợ lý thứ 1'),
      makeMsg('u1', 'user', 'Chào bạn'),
    ];

    const { container } = render(
      <MessengerChatPanel
        characterId="miku_nakano"
        characterDisplayName="Nakano Miku"
        spriteUrl="blob:stage-sprite"
        avatarUrl="blob:fixed-kimono"
        dialogueVi="Chào bạn"
        isThinking={false}
        missingKeyError={null}
        history={messages}
        onSendMessage={() => {}}
        onOpenSettings={() => {}}
        onPlaceholderAction={() => {}}
      />,
    );

    const rows = container.querySelectorAll('article.chat-bubble-row');
    expect(rows).toHaveLength(3);
    // Assistant msg 1 (grouped start/mid) uses spacer instead of avatar
    expect(rows[1].querySelector('.chat-bubble-avatar-spacer')).toBeInTheDocument();
    expect(rows[1].querySelector('.chat-bubble-avatar')).not.toBeInTheDocument();
    // Assistant msg 2 (group end) shows fixed avatar
    const endAvatar = rows[2].querySelector('.chat-bubble-avatar-img') as HTMLImageElement;
    expect(endAvatar.src).toBe('blob:fixed-kimono');
    // Header avatar also uses fixed avatar
    const headerAvatar = container.querySelector('.messenger-avatar-img') as HTMLImageElement;
    expect(headerAvatar.src).toBe('blob:fixed-kimono');

    const copyBtn = screen.getByRole('button', { name: 'Sao chép tin nhắn' });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith('Tin trợ lý thứ 2');
    expect(copyBtn).toHaveTextContent('Đã chép');

    act(() => {
      vi.advanceTimersByTime(1700);
    });
    expect(copyBtn).toHaveTextContent('Sao chép');
    vi.useRealTimers();

    // Direct ChatBubble keeps tabIndex and Japanese text
    const { container: singleContainer } = render(
      <ChatBubble
        entry={makeMsg('s1', 'assistant', 'Chào', { textJa: 'こんにちは' })}
        characterName="Nakano Miku"
        avatarUrl="blob:fixed-kimono"
      />,
    );
    const article = singleContainer.querySelector('article.chat-bubble-row');
    expect(article).toHaveAttribute('tabindex', '0');
    expect(singleContainer.querySelector('.chat-bubble-text-ja')).toHaveTextContent('こんにちは');
  });

  it('CharactersPanel shows Đổi ảnh / conditional Mặc định and FloatingLeftDock prefers static avatarUrl', async () => {
    const onUploadAvatar = vi.fn().mockResolvedValue(makeCharacter({ has_custom_avatar: true }));
    const onResetAvatar = vi.fn().mockResolvedValue(makeCharacter({ has_custom_avatar: false }));

    const { rerender, container } = render(
      <CharactersPanel
        character={makeCharacter({ has_custom_avatar: false })}
        characters={[makeCharacter({ has_custom_avatar: false })]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        onnxVoicePackStatus="configured"
        characterAvatarUrls={{ miku_nakano: 'blob:static-kimono' }}
        onUploadAvatar={onUploadAvatar}
        onResetAvatar={onResetAvatar}
        onOpenSettings={() => {}}
        onBackToStage={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: 'Đổi ảnh' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mặc định' })).not.toBeInTheDocument();

    const fileInput = screen.getByLabelText('Chọn ảnh đại diện nhân vật') as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: 'Đổi ảnh' }));
    const file = new File(['abc'], 'avatar.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => {
      expect(onUploadAvatar).toHaveBeenCalledWith('miku_nakano', file);
    });

    rerender(
      <CharactersPanel
        character={makeCharacter({ has_custom_avatar: true })}
        characters={[makeCharacter({ has_custom_avatar: true })]}
        activeCharacterId="miku_nakano"
        activeEmotion="neutral"
        onnxVoicePackStatus="configured"
        characterAvatarUrls={{ miku_nakano: 'blob:custom-avatar' }}
        onUploadAvatar={onUploadAvatar}
        onResetAvatar={onResetAvatar}
        onOpenSettings={() => {}}
        onBackToStage={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: 'Mặc định' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mặc định' }));
    await waitFor(() => {
      expect(onResetAvatar).toHaveBeenCalledWith('miku_nakano');
    });

    const cardImg = container.querySelector('.bh-char-portrait-img') as HTMLImageElement;
    expect(cardImg.src).toBe('blob:custom-avatar');

    const { container: dockContainer } = render(
      <FloatingLeftDock
        activeTab="stage"
        onSelectTab={() => {}}
        characterName="Nakano Miku"
        characterSpriteUrl="blob:stage-sprite"
        characterAvatarUrl="blob:static-kimono"
      />,
    );
    const dockImg = dockContainer.querySelector('.bh-drawer-avatar img') as HTMLImageElement;
    expect(dockImg.src).toBe('blob:static-kimono');
  });

  it('Round 3 visual parity: renders visible JA line in capsule_pill and glass_card, removes bottom mask-image, and syncs --font-dialogue on open chat', () => {
    const { rerender, container } = render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Chào buổi tối."
        dialogueJa="こんばんは。"
        chatCollapsed={true}
        dialogueStyle="capsule_pill"
      />,
    );
    const capJa = container.querySelector('.bh-cap-footer .bh-stage-ja-line');
    expect(capJa).toBeInTheDocument();
    expect(capJa).toHaveTextContent('こんばんは。');

    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Vui vẻ"
        dialogueVi="Chào buổi tối."
        dialogueJa="こんばんは。"
        chatCollapsed={true}
        dialogueStyle="glass_card"
      />,
    );
    const glassJa = container.querySelector('.bh-glass-footer .bh-stage-ja-line');
    expect(glassJa).toBeInTheDocument();
    expect(glassJa).toHaveTextContent('こんばんは。');

    const stylesDir = resolve(__dirname, '..', 'styles');
    const blueHourCss = readFileSync(resolve(stylesDir, 'blue-hour.css'), 'utf-8');
    const stageShellCss = readFileSync(resolve(stylesDir, 'blue-hour-stage-shell.css'), 'utf-8');

    expect(stageShellCss).toMatch(/\.stage-workspace--centered\s+\.character-stage-slot\s*\{[^}]*bottom:\s*0;/);
    expect(blueHourCss).toMatch(/\.vn-layered-stage[\s\S]{0,220}mask-image:[\s\S]{0,120}#000 84%/);
    expect(stageShellCss).toMatch(/\.bh-stream-bubble--user\s*\{[^}]*rgba\(50,\s*65,\s*90,\s*0\.86\)/);
    expect(stageShellCss).toMatch(/\.bh-stream-hearing-wave\s+\.wave-bar\s*\{[^}]*#eef3fb/);
    expect(blueHourCss).toMatch(/\.stage-subtitle-text\.bh-sub-her\s*\{[^}]*font-family:\s*var\(--font-dialogue\)/);
    expect(stageShellCss).toMatch(/\.stage-subtitle-text\.bh-sub-her\s*\{[^}]*font-family:\s*var\(--font-dialogue\)/);
    expect(stageShellCss).toMatch(/\.bh-right-panel\s+\.bh-lighting-seg-btn\.bh-font-opt--lora/);
    expect(stageShellCss).toMatch(/\.chat-bubble-row--group-end\s+\.chat-bubble-avatar\s*\{[^}]*margin-bottom:\s*20px/);
  });
});
