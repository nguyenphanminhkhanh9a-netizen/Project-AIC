import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import type { AccessModeDescriptor, PublicConfigResponse } from '../lib/types';

const LLM_MODES: AccessModeDescriptor[] = [
  {
    mode: 'byok_direct',
    label: 'BYOK Direct (Tự dùng API Key)',
    status: 'available',
    description: 'BYOK Gemini',
  },
  {
    mode: 'local',
    label: 'Local GPU',
    status: 'opt_in_planned',
    description: 'Planned',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway',
    status: 'disabled',
    description: 'Disabled',
  },
];

const STT_MODES: AccessModeDescriptor[] = [
  {
    mode: 'byok_direct',
    label: 'BYOK Direct (Google Gemini Audio STT)',
    status: 'available',
    description: 'Dùng luôn API Key Google Gemini đã lưu.',
  },
  {
    mode: 'local',
    label: 'Local (faster-whisper Offline)',
    status: 'available',
    description: 'Chạy offline trên CPU/GPU máy bạn.',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Tương lai · Chưa mở',
  },
];

const CONFIG: PublicConfigResponse = {
  version: '0.5.0',
  environment: 'test',
  default_output_language: 'ja-JP',
  default_subtitle_languages: ['vi-VN'],
  ai_access_mode: 'byok_direct',
};

describe('STT Settings Section (M2 Task 2.3)', () => {
  it('shows cloud-only STT settings without local faster-whisper controls and invokes callbacks cleanly', async () => {
    const onSaveSttByok = vi.fn().mockResolvedValue(true);
    const onSaveSttGroq = vi.fn().mockResolvedValue(true);

    render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={LLM_MODES}
        sttAccessModes={STT_MODES}
        supportedModels={{ gemini: ['gemini-3.1-flash-lite-preview'], groq: ['whisper-large-v3'] }}
        config={CONFIG}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveSttByok={onSaveSttByok}
        onSaveSttGroq={onSaveSttGroq}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Switch to Giọng nói & lắng nghe sub-tab
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i }));

    // Local STT mode toggle and hardware controls are completely removed
    expect(screen.queryByRole('radiogroup', { name: 'Cách nhận diện giọng nói' })).toBeNull();
    expect(screen.queryByRole('radio', { name: /^Trên máy$/i })).toBeNull();
    expect(screen.queryByLabelText('Kích thước mô hình nhận diện')).toBeNull();
    expect(screen.queryByLabelText('Thiết bị chạy nhận diện cục bộ')).toBeNull();

    const langSelect = screen.getByLabelText('Ngôn ngữ bạn nói') as HTMLSelectElement;
    expect(langSelect.value).toBe('vi');

    const engineSelect = screen.getByLabelText('Dịch vụ nhận diện') as HTMLSelectElement;
    fireEvent.change(engineSelect, { target: { value: 'gemini' } });
    fireEvent.click(screen.getByRole('button', { name: /lưu cài đặt micro/i }));
    await waitFor(() => {
      expect(onSaveSttByok).toHaveBeenCalledWith('vi');
    });

    // Switch to Groq Whisper and change language to 'ja'
    fireEvent.change(engineSelect, { target: { value: 'groq' } });
    fireEvent.change(langSelect, { target: { value: 'ja' } });
    fireEvent.click(screen.getByRole('button', { name: /lưu cài đặt micro/i }));
    await waitFor(() => {
      expect(onSaveSttGroq).toHaveBeenCalledWith('ja');
    });

    // Advanced drawer shows updated Groq Whisper Large v3 description
    fireEvent.click(screen.getByText(/Mô hình nhận diện & nhạc nền/i));
    expect(screen.getByText(/Groq Whisper Large v3 · nhanh & chuẩn tiếng Anh/i)).toBeInTheDocument();
  });
});
