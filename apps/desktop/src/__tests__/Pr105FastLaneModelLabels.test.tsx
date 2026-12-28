import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import type { AccessModeDescriptor, ProviderProfilePublic } from '../lib/types';

const GROQ_MODELS = [
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'llama-3.3-70b-versatile',
  'allam-2-7b',
];

const LLM_ACCESS_MODES: AccessModeDescriptor[] = [
  {
    mode: 'byok_direct',
    label: 'Tự dùng API Key',
    status: 'available',
    description: 'Kết nối trực tiếp bằng API key của bạn.',
  },
];

function makeGroqProfile(): ProviderProfilePublic {
  return {
    profile_id: 'llm_groq_default',
    capability: 'llm',
    provider: 'groq',
    model_id: 'openai/gpt-oss-20b',
    access_mode: 'byok_direct',
    credential_ref: 'cred_groq',
    base_url: 'https://api.groq.com/openai/v1',
    status: 'configured',
    has_credential: true,
    disclosure_accepted: true,
    extra_config: {
      llm_active: true,
      response_mode: 'auto',
      fast_model_id: 'openai/gpt-oss-20b',
      deep_model_id: 'openai/gpt-oss-120b',
    },
    created_at: '2026-12-28T00:00:00Z',
    updated_at: '2026-12-28T00:00:00Z',
  };
}

describe('PR #105 Fast-Lane Model Labels in ProviderSettingsPanel', () => {
  it('labels reasoning models as Chế độ nhanh in fast lane, keeps deep labels in deep lane, and toggles helper note', async () => {
    const user = userEvent.setup();

    render(
      <ProviderSettingsPanel
        profiles={[makeGroqProfile()]}
        accessModes={LLM_ACCESS_MODES}
        supportedModels={{ groq: GROQ_MODELS }}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(null)}
        onSaveModelOnly={vi.fn().mockResolvedValue(undefined)}
        onDeleteCredential={vi.fn().mockResolvedValue(undefined)}
        onBackToStage={vi.fn()}
        initialTab="brain"
      />,
    );

    const fastSelect = screen.getByLabelText('Mô hình') as HTMLSelectElement;
    const deepSelect = screen.getByLabelText('Mô hình suy nghĩ kỹ') as HTMLSelectElement;

    const fastLabels = Array.from(fastSelect.options).map((opt) => ({
      value: opt.value,
      text: opt.textContent,
    }));
    expect(fastLabels.find((o) => o.value === 'openai/gpt-oss-20b')?.text).toBe(
      'openai/gpt-oss-20b · Chế độ nhanh',
    );
    expect(fastLabels.find((o) => o.value === 'qwen/qwen3.8-27b')?.text).toBe(
      'qwen/qwen3.8-27b · Chế độ nhanh',
    );
    expect(fastLabels.find((o) => o.value === 'openai/gpt-oss-120b')?.text).toBe(
      'openai/gpt-oss-120b · Chế độ nhanh',
    );
    expect(fastLabels.find((o) => o.value === 'llama-3.3-70b-versatile')?.text).toBe(
      'llama-3.3-70b-versatile · Nhanh',
    );
    expect(fastLabels.find((o) => o.value === 'allam-2-7b')?.text).toBe('allam-2-7b');
    expect(fastLabels.every((o) => !o.text?.includes('Suy luận'))).toBe(true);

    const deepLabels = Array.from(deepSelect.options).map((opt) => ({
      value: opt.value,
      text: opt.textContent,
    }));
    expect(deepLabels.find((o) => o.value === 'openai/gpt-oss-120b')?.text).toBe(
      'openai/gpt-oss-120b · Suy luận sâu',
    );
    expect(deepLabels.find((o) => o.value === 'qwen/qwen3.8-27b')?.text).toBe(
      'qwen/qwen3.8-27b · Suy luận',
    );

    // Note visible when reasoning model is selected in fast lane
    expect(
      screen.getByText('Mô hình này sẽ tự hạ mức suy nghĩ để trả lời nhanh hơn.'),
    ).toBeInTheDocument();

    // Switching fast model to non-reasoning hides the note
    await user.selectOptions(fastSelect, 'llama-3.3-70b-versatile');
    expect(
      screen.queryByText('Mô hình này sẽ tự hạ mức suy nghĩ để trả lời nhanh hơn.'),
    ).not.toBeInTheDocument();

    // Switch back to reasoning model, then switch mode to 'Suy nghĩ kỹ'
    await user.selectOptions(fastSelect, 'openai/gpt-oss-20b');
    expect(
      screen.getByText('Mô hình này sẽ tự hạ mức suy nghĩ để trả lời nhanh hơn.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Suy nghĩ kỹ' }));
    expect(
      screen.queryByText('Mô hình này sẽ tự hạ mức suy nghĩ để trả lời nhanh hơn.'),
    ).not.toBeInTheDocument();

    const primaryDeepSelect = screen.getByLabelText('Mô hình') as HTMLSelectElement;
    const primaryDeepLabels = Array.from(primaryDeepSelect.options).map((opt) => ({
      value: opt.value,
      text: opt.textContent,
    }));
    expect(primaryDeepLabels.find((o) => o.value === 'openai/gpt-oss-120b')?.text).toBe(
      'openai/gpt-oss-120b · Suy luận sâu',
    );
    expect(primaryDeepLabels.find((o) => o.value === 'qwen/qwen3.8-27b')?.text).toBe(
      'qwen/qwen3.8-27b · Suy luận',
    );
  });
});
