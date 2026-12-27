import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MessengerChatPanel } from '../components/MessengerChatPanel';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { StageSubtitleStrip } from '../components/StageSubtitleStrip';
import { VisualNovelDialogueBox } from '../components/VisualNovelDialogueBox';
import type { ProviderProfilePublic } from '../lib/types';

const GROQ_PROFILE: ProviderProfilePublic = {
  profile_id: 'llm_groq_default',
  capability: 'llm',
  provider: 'groq',
  model_id: 'llama-3.3-70b-versatile',
  access_mode: 'byok_direct',
  credential_ref: 'byok:groq:llm_groq_default',
  base_url: 'https://api.groq.com/openai/v1',
  status: 'configured',
  has_credential: true,
  disclosure_accepted: true,
  extra_config: {
    llm_active: true,
    stt_shared_with_groq: true,
    response_mode: 'auto',
    fast_model_id: 'llama-3.3-70b-versatile',
    deep_model_id: 'openai/gpt-oss-120b',
  },
  created_at: '2026-12-25T00:00:00Z',
  updated_at: '2026-12-25T00:00:00Z',
};

describe('PR #92 Brain 2-Lane Routing & Deep Thinking Status', () => {
  it('switches Tự động / Luôn nhanh / Luôn sâu, hides deep selector when not auto, and saves extraConfig', async () => {
    const user = userEvent.setup();
    const onSaveModelOnly = vi.fn(async () => true);

    render(
      <ProviderSettingsPanel
        profiles={[GROQ_PROFILE]}
        accessModes={[]}
        supportedModels={{
          groq: [
            'llama-3.3-70b-versatile',
            'openai/gpt-oss-120b',
            'llama-3.1-8b-instant',
          ],
          gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
        }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onSaveModelOnly={onSaveModelOnly}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Default auto mode shows both selectors with exact primary aria-label="Mô hình"
    expect(screen.getByRole('radiogroup', { name: 'Chế độ trả lời' })).toBeInTheDocument();
    expect(screen.getByLabelText('Mô hình')).toBeInTheDocument();
    expect(screen.getByLabelText('Mô hình suy nghĩ kỹ')).toBeInTheDocument();

    // Switch to Nhanh -> hides deep model selector & auto-saves immediately
    await user.click(screen.getByRole('radio', { name: 'Nhanh' }));
    expect(screen.queryByLabelText('Mô hình suy nghĩ kỹ')).toBeNull();
    expect(onSaveModelOnly).toHaveBeenCalledTimes(1);
    expect(onSaveModelOnly).toHaveBeenLastCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'llama-3.3-70b-versatile',
        extraConfig: {
          response_mode: 'fast',
          fast_model_id: 'llama-3.3-70b-versatile',
          deep_model_id: 'openai/gpt-oss-120b',
        },
      }),
    );

    // Switch back to Tự động -> auto-saves & restores deep selector
    await user.click(screen.getByRole('radio', { name: 'Tự động' }));
    expect(screen.getByLabelText('Mô hình suy nghĩ kỹ')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Lưu mô hình' })).toBeNull();
    expect(onSaveModelOnly).toHaveBeenCalledTimes(2);
    expect(onSaveModelOnly).toHaveBeenLastCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'llama-3.3-70b-versatile',
        extraConfig: {
          response_mode: 'auto',
          fast_model_id: 'llama-3.3-70b-versatile',
          deep_model_id: 'openai/gpt-oss-120b',
        },
      }),
    );

    // Switching provider to Gemini resets deep model cleanly (no Groq leak)
    await user.selectOptions(screen.getByLabelText('Dịch vụ'), 'gemini');
    expect(
      (screen.getByLabelText('Mô hình suy nghĩ kỹ') as HTMLSelectElement).value,
    ).toBe('gemini-2.5-flash');
  });

  it('shows "Đang suy nghĩ kỹ hơn…" when thinkingLane === "deep"', () => {
    const { rerender } = render(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Xin chào"
        isThinking={true}
        thinkingLane="deep"
      />,
    );
    expect(screen.getByText('Đang suy nghĩ kỹ hơn…')).toBeInTheDocument();

    rerender(
      <StageSubtitleStrip
        characterDisplayName="Nakano Miku"
        emotionLabel="Bình tĩnh"
        dialogueVi="Xin chào"
        isThinking={true}
        thinkingLane="fast"
      />,
    );
    expect(screen.getByText('Đang suy nghĩ…')).toBeInTheDocument();

    render(
      <MessengerChatPanel
        characterDisplayName="Nakano Miku"
        dialogueVi="Xin chào"
        isThinking={true}
        thinkingLane="deep"
        missingKeyError={null}
        history={[]}
        onSendMessage={vi.fn()}
        onOpenSettings={vi.fn()}
        onPlaceholderAction={vi.fn()}
      />,
    );
    expect(screen.getAllByText('Đang suy nghĩ kỹ hơn…').length).toBeGreaterThanOrEqual(1);

    render(
      <VisualNovelDialogueBox
        characterDisplayName="Nakano Miku"
        dialogueJa="こんにちは"
        dialogueVi="Xin chào"
        isThinking={true}
        thinkingLane="deep"
        missingKeyError={null}
        history={[]}
        onSendMessage={vi.fn()}
      />,
    );
    expect(screen.getByText('Miku đang suy nghĩ kỹ hơn…')).toBeInTheDocument();
  });

  it('normalizes legacy Groq openai/gpt-oss-120b profile into fast + deep lanes without corrupting fast_model_id', async () => {
    const user = userEvent.setup();
    const onSaveModelOnly = vi.fn(async () => true);
    const legacyGroq: ProviderProfilePublic = {
      ...GROQ_PROFILE,
      model_id: 'openai/gpt-oss-120b',
      extra_config: {
        llm_active: true,
        stt_shared_with_groq: true,
      },
    };

    render(
      <ProviderSettingsPanel
        profiles={[legacyGroq]}
        accessModes={[]}
        supportedModels={{
          groq: [
            'llama-3.3-70b-versatile',
            'openai/gpt-oss-120b',
            'qwen/qwen3-32b',
            'llama-3.1-8b-instant',
          ],
          gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
        }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onSaveModelOnly={onSaveModelOnly}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    expect((screen.getByLabelText('Mô hình') as HTMLSelectElement).value).toBe(
      'llama-3.3-70b-versatile',
    );
    expect((screen.getByLabelText('Mô hình suy nghĩ kỹ') as HTMLSelectElement).value).toBe(
      'openai/gpt-oss-120b',
    );

    await user.selectOptions(screen.getByLabelText('Mô hình suy nghĩ kỹ'), 'qwen/qwen3-32b');
    expect(screen.queryByRole('button', { name: 'Lưu mô hình' })).toBeNull();
    expect(onSaveModelOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'llama-3.3-70b-versatile',
        extraConfig: {
          response_mode: 'auto',
          fast_model_id: 'llama-3.3-70b-versatile',
          deep_model_id: 'qwen/qwen3-32b',
        },
      }),
    );
  });

  it('edits and saves deep_model_id from primary selector in "Luôn sâu" mode while preserving fast_model_id', async () => {
    const user = userEvent.setup();
    const onSaveModelOnly = vi.fn(async () => true);

    render(
      <ProviderSettingsPanel
        profiles={[GROQ_PROFILE]}
        accessModes={[]}
        supportedModels={{
          groq: [
            'llama-3.3-70b-versatile',
            'openai/gpt-oss-120b',
            'qwen/qwen3-32b',
            'llama-3.1-8b-instant',
          ],
          gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
        }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn(async () => true)}
        onSaveModelOnly={onSaveModelOnly}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: 'Suy nghĩ kỹ' }));
    expect(screen.queryByLabelText('Mô hình suy nghĩ kỹ')).toBeNull();
    expect(onSaveModelOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'openai/gpt-oss-120b',
        extraConfig: {
          response_mode: 'deep',
          fast_model_id: 'llama-3.3-70b-versatile',
          deep_model_id: 'openai/gpt-oss-120b',
        },
      }),
    );
    expect((screen.getByLabelText('Mô hình') as HTMLSelectElement).value).toBe(
      'openai/gpt-oss-120b',
    );

    await user.selectOptions(screen.getByLabelText('Mô hình'), 'qwen/qwen3-32b');
    expect(screen.queryByRole('button', { name: 'Lưu mô hình' })).toBeNull();

    expect(onSaveModelOnly).toHaveBeenLastCalledWith(
      expect.objectContaining({
        profileId: 'llm_groq_default',
        provider: 'groq',
        modelId: 'qwen/qwen3-32b',
        extraConfig: {
          response_mode: 'deep',
          fast_model_id: 'llama-3.3-70b-versatile',
          deep_model_id: 'qwen/qwen3-32b',
        },
      }),
    );
  });
});
