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
  it('switches between BYOK Gemini STT and Local faster-whisper, and invokes callbacks cleanly', async () => {
    const onSaveSttByok = vi.fn().mockResolvedValue(true);
    const onSaveAndTestSttLocal = vi.fn().mockResolvedValue(true);

    render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={LLM_MODES}
        sttAccessModes={STT_MODES}
        supportedModels={{ gemini: ['gemini-2.5-flash'], faster_whisper: ['tiny', 'base', 'small'] }}
        config={CONFIG}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveSttByok={onSaveSttByok}
        onSaveAndTestSttLocal={onSaveAndTestSttLocal}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Switch to Giọng nói & lắng nghe sub-tab
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & lắng nghe/i }));

    const langSelect = screen.getByLabelText('Ngôn ngữ bạn nói') as HTMLSelectElement;
    expect(langSelect.value).toBe('vi');

    // Open Advanced STT drawer to pick Gemini Audio & save
    fireEvent.click(screen.getByText(/Mô hình nhận diện & phần cứng/i));
    fireEvent.change(screen.getByLabelText('Dịch vụ nhận diện qua mạng'), {
      target: { value: 'gemini' },
    });
    fireEvent.click(screen.getByRole('button', { name: /lưu cài đặt micro/i }));
    await waitFor(() => {
      expect(onSaveSttByok).toHaveBeenCalledWith('vi');
    });

    // Change preferred language to 'ja' and switch to Local faster-whisper
    fireEvent.change(langSelect, { target: { value: 'ja' } });
    fireEvent.click(screen.getByRole('radio', { name: /Trên máy \(riêng tư\)/i }));
    fireEvent.change(screen.getByLabelText('Kích thước mô hình nhận diện'), {
      target: { value: 'base' },
    });
    fireEvent.change(screen.getByLabelText('Thiết bị chạy nhận diện cục bộ'), {
      target: { value: 'cpu' },
    });

    fireEvent.click(screen.getByRole('button', { name: /lưu cài đặt micro/i }));
    await waitFor(() => {
      expect(onSaveAndTestSttLocal).toHaveBeenCalledWith({
        modelSize: 'base',
        device: 'cpu',
        sttLanguage: 'ja',
      });
    });

    // Dead Managed Gateway radio is never rendered
    const sttRadiogroup = screen.getByRole('radiogroup', { name: 'Cách nhận diện giọng nói' });
    expect(sttRadiogroup.querySelector('button.locked')).toBeNull();
  });
});
