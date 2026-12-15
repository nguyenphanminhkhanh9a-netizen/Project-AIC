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
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kiểm tra kết nối/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsLocal).toHaveBeenCalledTimes(1);
    });
  });

  it('supports scanning external ONNX folder, importing .zip, previewing 9 emotions, and saving prosody', async () => {
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);
    const onInspectOnnxVoicePack = vi.fn().mockResolvedValue({
      character_id: 'miku_nakano',
      ready: true,
      source_kind: 'external',
      pack_folder_name: 'miku-onnx',
      sampling_rate: 44100,
      available_styles: ['Neutral', 'Happy', 'Shy'],
      mapped_emotions: { neutral: 'Neutral', happy: 'Happy', shy: 'Shy' },
      has_manifest_sha256: true,
      sha256_verified: true,
      onnx_size_mb: 120,
      onnxruntime_ready: true,
      g2p_ready: true,
      active_providers: ['DmlExecutionProvider', 'CPUExecutionProvider'],
      missing_files: [],
      message: 'Sẵn sàng',
    });
    const onImportOnnxVoicePack = vi.fn().mockResolvedValue({
      character_id: 'miku_nakano',
      ready: true,
      source_kind: 'imported',
      pack_folder_name: 'miku_nakano_voice',
      sampling_rate: 44100,
      available_styles: ['Neutral', 'Happy'],
      mapped_emotions: {},
      has_manifest_sha256: true,
      sha256_verified: true,
      onnx_size_mb: 120,
      onnxruntime_ready: true,
      g2p_ready: true,
      active_providers: ['CPUExecutionProvider'],
      missing_files: [],
      message: 'Đã nhập gói giọng',
    });
    const onPreviewOnnxVoice = vi
      .fn()
      .mockResolvedValue(new Blob(['RIFF'], { type: 'audio/wav' }));

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:onnx-preview-wav'),
      revokeObjectURL: vi.fn(),
    });
    const playMock = vi.fn(async () => undefined);
    const pauseMock = vi.fn();
    vi.stubGlobal(
      'Audio',
      vi.fn(() => ({
        play: playMock,
        pause: pauseMock,
        currentTime: 0,
        onended: null,
        onerror: null,
      })),
    );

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
        onnxPackInspection={{
          character_id: 'miku_nakano',
          ready: true,
          source_kind: 'external',
          pack_folder_name: 'miku-onnx',
          sampling_rate: 44100,
          available_styles: ['Neutral', 'Happy', 'Shy'],
          mapped_emotions: {},
          has_manifest_sha256: true,
          sha256_verified: true,
          onnx_size_mb: 120,
          onnxruntime_ready: true,
          g2p_ready: true,
          active_providers: ['DmlExecutionProvider', 'CPUExecutionProvider'],
          missing_files: [],
          message: 'Sẵn sàng',
        }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsLocal={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
        onInspectOnnxVoicePack={onInspectOnnxVoicePack}
        onImportOnnxVoicePack={onImportOnnxVoicePack}
        onPreviewOnnxVoice={onPreviewOnnxVoice}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ONNX Nhẹ máy/i }));

    expect(screen.getByText('Sẵn sàng')).toBeInTheDocument();
    expect(screen.getByText(/Phong cách: Neutral, Happy, Shy/i)).toBeInTheDocument();

    // 1. Scan external directory
    const dirInput = screen.getByLabelText(/Thư mục gói giọng ngoài ổ đĩa/i);
    fireEvent.change(dirInput, { target: { value: 'D:\\Voices\\miku-onnx' } });
    fireEvent.click(screen.getByRole('button', { name: /Quét gói ONNX/i }));
    await waitFor(() => {
      expect(onInspectOnnxVoicePack).toHaveBeenCalledWith('miku_nakano', 'D:\\Voices\\miku-onnx');
    });

    // 2. Import .zip file
    const fileInput = screen.getByLabelText(/Chọn tệp gói giọng ONNX/i);
    const zipFile = new File(['zip'], 'miku_voice.zip', { type: 'application/zip' });
    fireEvent.change(fileInput, { target: { files: [zipFile] } });
    await waitFor(() => {
      expect(onImportOnnxVoicePack).toHaveBeenCalledWith('miku_nakano', zipFile);
    });

    // 3. Preview emotion
    const emoSelect = screen.getByLabelText(/Cảm xúc nghe thử ONNX/i);
    fireEvent.change(emoSelect, { target: { value: 'shy' } });
    fireEvent.click(screen.getByRole('button', { name: /Nghe thử giọng ONNX/i }));
    await waitFor(() => {
      expect(onPreviewOnnxVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          character_id: 'miku_nakano',
          emotion: 'shy',
          voice_pack_dir: 'D:\\Voices\\miku-onnx',
        }),
      );
      expect(playMock).toHaveBeenCalledTimes(1);
    });

    // 4. Toggle prosody switch & save
    const prosodySwitch = screen.getByRole('checkbox', { name: /Biểu cảm 9 cảm xúc tự động/i });
    fireEvent.click(prosodySwitch);
    fireEvent.click(screen.getByRole('button', { name: /Kiểm tra Voice Pack ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith(
        expect.objectContaining({
          characterId: 'miku_nakano',
          voicePackDir: 'D:\\Voices\\miku-onnx',
          emotionProsodyEnabled: false,
        }),
      );
    });
  });
});
