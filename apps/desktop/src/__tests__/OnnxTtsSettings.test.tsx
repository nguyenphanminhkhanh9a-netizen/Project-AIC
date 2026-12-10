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
];

const TTS_MODES: AccessModeDescriptor[] = [
  {
    mode: 'local',
    label: 'Local GPU (GPT-SoVITS / ONNX)',
    status: 'available',
    description: 'Local TTS',
  },
  {
    mode: 'byok_direct',
    label: 'Cloud TTS (BYOK)',
    status: 'available',
    description: 'Cloud TTS',
  },
  {
    mode: 'managed_gateway',
    label: 'Managed Gateway (Gói đám mây)',
    status: 'disabled',
    description: 'Disabled',
  },
];

const CONFIG: PublicConfigResponse = {
  version: '0.5.0',
  environment: 'test',
  default_output_language: 'ja-JP',
  default_subtitle_languages: ['vi-VN'],
  ai_access_mode: 'byok_direct',
};

describe('Character Pack ONNX TTS Selector (ProviderSettingsPanel)', () => {
  it('allows switching between Character Pack ONNX and GPT-SoVITS Server', async () => {
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);
    const onSaveAndTestTtsLocal = vi.fn().mockResolvedValue(true);

    render(
      <ProviderSettingsPanel
        profiles={[]}
        accessModes={LLM_MODES}
        ttsAccessModes={TTS_MODES}
        supportedModels={{ gemini: ['gemini-2.5-flash'], onnx_sbv2: ['style-bert-vits2-onnx'] }}
        config={CONFIG}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        characterId="miku_nakano"
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsLocal={onSaveAndTestTtsLocal}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Switch to Giọng nói & Micro sub-tab, then switch to ONNX Nhẹ máy
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ONNX Nhẹ máy/i }));
    expect(screen.getByText('characters/miku_nakano/voice/voice.onnx')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Kiểm tra Voice Pack ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith({
        ttsEnabled: false,
        characterId: 'miku_nakano',
      });
    });

    // Switch back to GPT-SoVITS Cao cấp
    fireEvent.click(screen.getByRole('radio', { name: /GPT-SoVITS Cao cấp/i }));
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kiểm tra kết nối Local TTS/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsLocal).toHaveBeenCalledTimes(1);
    });
  });
});
