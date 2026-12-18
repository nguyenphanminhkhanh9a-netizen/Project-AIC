import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import { useProviderSettings } from '../hooks/useProviderSettings';
import type {
  AccessModeDescriptor,
  ProviderProfilePublic,
  PublicConfigResponse,
  SidecarConnectionInfo,
} from '../lib/types';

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
    label: 'Character Pack ONNX (Style-Bert-VITS2)',
    status: 'available',
    description: 'Local ONNX TTS',
  },
];

const CONFIG: PublicConfigResponse = {
  version: '0.5.0',
  environment: 'test',
  default_output_language: 'ja-JP',
  default_subtitle_languages: ['vi-VN'],
  ai_access_mode: 'byok_direct',
};

describe('Character Pack ONNX TTS Settings (ProviderSettingsPanel)', () => {
  it('renders streamlined 4-block ONNX voice UI with Advanced drawer collapsed by default', async () => {
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);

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
          source_kind: 'imported',
          pack_folder_name: 'miku_nakano_voice',
          sampling_rate: 44100,
          available_styles: ['Neutral', 'Happy', 'Shy'],
          mapped_emotions: {},
          has_manifest_sha256: true,
          sha256_verified: true,
          onnx_size_mb: 120,
          onnxruntime_ready: true,
          g2p_ready: true,
          active_providers: ['CPUExecutionProvider'],
          missing_files: [],
          message: 'Sẵn sàng',
        }}
        onnxCatalog={[
          {
            character_id: 'miku_nakano',
            label: 'Miku ONNX',
            version: '1.0.0',
            size_mb: 120,
            license: 'MIT',
            installed: true,
            install_status: {
              character_id: 'miku_nakano',
              state: 'completed',
              downloaded_bytes: 100,
              total_bytes: 100,
              percent: 100,
              error: null,
            },
          },
        ]}
        onnxBertStatus={{
          ready: false,
          source_kind: 'missing',
          state: 'idle',
          progress_percent: 0,
          downloaded_bytes: 0,
          total_bytes: 0,
          model_size_mb: 0,
          active_providers: ['CPUExecutionProvider'],
          message: 'Chưa có bộ não',
          error: null,
        }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onImportOnnxVoicePack={vi.fn().mockResolvedValue(null)}
        onDownloadOnnxBert={vi.fn().mockResolvedValue(null)}
        onPreviewOnnxVoice={vi.fn().mockResolvedValue(null)}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Switch to Giọng nói & Micro sub-tab -> streamlined 4 main blocks visible immediately
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    expect(screen.getByLabelText('Bật giọng nói tiếng Nhật (TTS)')).toBeInTheDocument();
    expect(screen.getByText(/Gói giọng ONNX \(Style-Bert-VITS2\)/i)).toBeInTheDocument();
    expect(screen.getByText('Sẵn sàng')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Nhập gói giọng \(\.zip \/ \.aicvoice\)/i })).toBeInTheDocument();
    expect(screen.getByText(/Miku ONNX \(120 MB · MIT\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Bộ não Ngữ điệu & Thổi hồn/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Thổi hồn ngữ điệu/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tải bộ não ngữ điệu/i })).toBeInTheDocument();
    expect(screen.getByText('Nghe thử nhanh giọng nói')).toBeInTheDocument();
    expect(screen.getByLabelText(/Cảm xúc nghe thử ONNX/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Nghe thử giọng ONNX/i })).toBeInTheDocument();

    // Advanced drawer is collapsed by default
    const advancedBtn = screen.getByRole('button', { name: /Tùy chỉnh nâng cao/i });
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');

    // Technical details & legacy selectors MUST NOT be in DOM while collapsed
    expect(screen.queryByText('characters/miku_nakano/voice/voice.onnx')).toBeNull();
    expect(screen.queryByLabelText(/Thư mục gói giọng ngoài ổ đĩa/i)).toBeNull();
    expect(screen.queryByLabelText(/Thư mục DeBERTa ONNX tùy chọn/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Quét gói ONNX/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Quét bộ não/i })).toBeNull();
    expect(screen.queryByText(/Nguồn:/i)).toBeNull();
    expect(screen.queryByText(/Runtime:/i)).toBeNull();
    expect(screen.queryByText(/G2P:/i)).toBeNull();
    expect(screen.queryByText(/SHA-256:/i)).toBeNull();
    expect(screen.queryByText(/Phong cách:/i)).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /Biểu cảm 9 cảm xúc tự động/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /Chuẩn gói giọng \(Tự động\)/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /Tùy chỉnh thủ công/i })).toBeNull();
    expect(screen.queryByText(/length_scale:/i)).toBeNull();
    expect(screen.queryByText(/sdp_ratio:/i)).toBeNull();
    expect(screen.queryByLabelText(/Câu tiếng Nhật nghe thử ONNX/i)).toBeNull();
    expect(screen.queryByText(/GPT-SoVITS/i)).toBeNull();
    expect(screen.queryByText(/Cloud TTS/i)).toBeNull();
    expect(screen.queryByText(/Dịch vụ đám mây/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kích hoạt ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith({
        ttsEnabled: false,
        characterId: 'miku_nakano',
      });
    });
  });

  it('expands Advanced drawer for scanning external ONNX folder, custom preview text, prosody controls, and preserves state on toggle', async () => {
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
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onInspectOnnxVoicePack={onInspectOnnxVoicePack}
        onImportOnnxVoicePack={onImportOnnxVoicePack}
        onPreviewOnnxVoice={onPreviewOnnxVoice}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    expect(screen.getByText('Sẵn sàng')).toBeInTheDocument();
    // Since onnxPackInspection already matches miku_nakano, auto-inspect must NOT fire redundantly
    expect(onInspectOnnxVoicePack).not.toHaveBeenCalled();

    // Open Advanced drawer -> aria-expanded becomes true and technical details appear
    const advancedBtn = screen.getByRole('button', { name: /Tùy chỉnh nâng cao/i });
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(advancedBtn);
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('characters/miku_nakano/voice/voice.onnx')).toBeInTheDocument();
    expect(screen.getByText(/Phong cách: Neutral, Happy, Shy/i)).toBeInTheDocument();

    // 1. Scan external directory (manual call without silent flag)
    const dirInput = screen.getByLabelText(/Thư mục gói giọng ngoài ổ đĩa/i);
    fireEvent.change(dirInput, { target: { value: 'D:\\Voices\\miku-onnx' } });
    const customPreviewInput = screen.getByLabelText(/Câu tiếng Nhật nghe thử ONNX/i);
    fireEvent.change(customPreviewInput, { target: { value: 'テストだよ！' } });

    // Close and reopen Advanced drawer -> in-progress inputs MUST be preserved
    fireEvent.click(advancedBtn);
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(advancedBtn);
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'true');
    expect(
      (screen.getByLabelText(/Thư mục gói giọng ngoài ổ đĩa/i) as HTMLInputElement).value,
    ).toBe('D:\\Voices\\miku-onnx');
    expect(
      (screen.getByLabelText(/Câu tiếng Nhật nghe thử ONNX/i) as HTMLInputElement).value,
    ).toBe('テストだよ！');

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

    // 3. Preview emotion uses custom text entered inside Advanced drawer
    const emoSelect = screen.getByLabelText(/Cảm xúc nghe thử ONNX/i);
    fireEvent.change(emoSelect, { target: { value: 'shy' } });
    fireEvent.click(screen.getByRole('button', { name: /Nghe thử giọng ONNX/i }));
    await waitFor(() => {
      expect(onPreviewOnnxVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          character_id: 'miku_nakano',
          emotion: 'shy',
          text: 'テストだよ！',
          voice_pack_dir: 'D:\\Voices\\miku-onnx',
        }),
      );
      expect(playMock).toHaveBeenCalledTimes(1);
    });

    // 4. Toggle prosody switch & save
    const prosodySwitch = screen.getByRole('checkbox', { name: /Biểu cảm 9 cảm xúc tự động/i });
    fireEvent.click(prosodySwitch);
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kích hoạt ONNX/i }));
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

  it('preserves asynchronously loaded advanced ttsOnnxProfile fields when saving while Advanced drawer stays closed', async () => {
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);
    const baseProps = {
      accessModes: LLM_MODES,
      ttsAccessModes: TTS_MODES,
      supportedModels: { gemini: ['gemini-2.5-flash'], onnx_sbv2: ['style-bert-vits2-onnx'] },
      config: CONFIG,
      vaultAvailable: true,
      vaultError: null,
      isLoading: false,
      isSubmitting: false,
      feedback: null,
      characterId: 'miku_nakano',
      onSaveAndTest: vi.fn().mockResolvedValue(true),
      onSaveAndTestTtsOnnx,
      onDeleteCredential: vi.fn().mockResolvedValue(true),
      onBackToStage: vi.fn(),
    };

    const { rerender } = render(<ProviderSettingsPanel profiles={[]} {...baseProps} />);

    const loadedProfile: ProviderProfilePublic = {
      profile_id: 'tts_onnx_default',
      capability: 'tts',
      provider: 'onnx_sbv2',
      model_id: 'style-bert-vits2-onnx',
      access_mode: 'local',
      base_url: 'local://onnx-sbv2',
      status: 'configured',
      has_credential: false,
      disclosure_accepted: true,
      extra_config: {
        tts_enabled: true,
        character_id: 'miku_nakano',
        voice_pack_dir: 'D:\\Voices\\miku-onnx',
        bert_model_dir: 'D:\\Voices\\deberta-jp-onnx',
        length_scale: 1.15,
        sdp_ratio: 0.35,
        emotion_prosody_enabled: false,
      },
      created_at: '2026-12-16T00:00:00Z',
      updated_at: '2026-12-16T00:00:00Z',
    };

    rerender(<ProviderSettingsPanel profiles={[loadedProfile]} {...baseProps} />);

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    // Keep Advanced drawer CLOSED -> badge indicates custom settings are active
    const advancedBtn = screen.getByRole('button', { name: /Tùy chỉnh nâng cao/i });
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Đang dùng tùy chỉnh')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Thư mục gói giọng ngoài ổ đĩa/i)).toBeNull();

    // Save directly without opening drawer -> all persisted advanced fields are preserved
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kích hoạt ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith(
        expect.objectContaining({
          ttsEnabled: true,
          characterId: 'miku_nakano',
          voicePackDir: 'D:\\Voices\\miku-onnx',
          bertModelDir: 'D:\\Voices\\deberta-jp-onnx',
          prosodyMode: 'custom',
          lengthScale: 1.15,
          sdpRatio: 0.35,
          emotionProsodyEnabled: false,
        }),
      );
    });
  });

  it('auto-inspects ONNX voice pack silently once when opening Voice tab with null inspection and does not loop on null', async () => {
    const onInspectOnnxVoicePack = vi.fn().mockResolvedValue(null);

    const { rerender } = render(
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
        onnxPackInspection={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={vi.fn().mockResolvedValue(true)}
        onInspectOnnxVoicePack={onInspectOnnxVoicePack}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Still on Brain tab -> must not call auto-inspect yet
    expect(onInspectOnnxVoicePack).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    await waitFor(() => {
      expect(onInspectOnnxVoicePack).toHaveBeenCalledTimes(1);
      expect(onInspectOnnxVoicePack).toHaveBeenCalledWith('miku_nakano', null, null, {
        silent: true,
      });
    });

    // Must not stay stuck on "Đang kiểm tra…" after null resolution
    await waitFor(() => {
      expect(screen.getByText('Chưa kiểm tra')).toBeInTheDocument();
    });

    // Re-rendering with same props must NOT trigger an infinite loop
    rerender(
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
        onnxPackInspection={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={vi.fn().mockResolvedValue(true)}
        onInspectOnnxVoicePack={onInspectOnnxVoicePack}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );
    expect(onInspectOnnxVoicePack).toHaveBeenCalledTimes(1);
  });

  it('resets isAutoInspecting cleanly when switching away from Voice tab mid-flight (M-1) and hides stale cross-character inspection (M-2)', async () => {
    let resolveInspect: ((value: null) => void) | null = null;
    const onInspectOnnxVoicePack = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          resolveInspect = resolve;
        }),
    );

    const mikuInspection = {
      character_id: 'miku_nakano',
      ready: true,
      source_kind: 'imported' as const,
      pack_folder_name: 'miku_pack',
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
      message: 'Sẵn sàng',
    };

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
        characterId="sora_kurosaki"
        onnxPackInspection={mikuInspection}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={vi.fn().mockResolvedValue(true)}
        onInspectOnnxVoicePack={onInspectOnnxVoicePack}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    // Opening Voice tab for sora_kurosaki while onnxPackInspection belongs to miku_nakano:
    // MUST NOT display Miku's "Sẵn sàng" or "miku_pack", and MUST start silent auto-inspect for Sora
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));
    expect(screen.queryByText('Sẵn sàng')).toBeNull();
    expect(screen.queryByText(/miku_pack/i)).toBeNull();
    expect(screen.getByText('Đang kiểm tra…')).toBeInTheDocument();
    expect(onInspectOnnxVoicePack).toHaveBeenCalledWith('sora_kurosaki', null, null, {
      silent: true,
    });

    // Switch away mid-flight, resolve pending promise to null, then return to Voice tab:
    // Badge MUST show "Chưa kiểm tra" (NEVER stuck forever on "Đang kiểm tra…")
    fireEvent.click(screen.getByRole('tab', { name: /Bộ não AI/i }));
    await act(async () => {
      resolveInspect?.(null);
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));
    expect(screen.getByText('Chưa kiểm tra')).toBeInTheDocument();
    expect(screen.queryByText('Đang kiểm tra…')).toBeNull();
  });

  it('renders DeBERTa Soul Engine card, supports scan/download/cancel, and forwards bertModelDir & soulEngineEnabled', async () => {
    const onRefreshOnnxBertStatus = vi.fn().mockResolvedValue({
      ready: false,
      source_kind: 'missing',
      state: 'idle',
      progress_percent: 0,
      downloaded_bytes: 0,
      total_bytes: 0,
      model_size_mb: 0,
      active_providers: ['CPUExecutionProvider'],
      message: 'Chưa có bộ não',
      error: null,
    });
    const onDownloadOnnxBert = vi.fn().mockResolvedValue({
      ready: false,
      source_kind: 'missing',
      state: 'downloading',
      progress_percent: 42,
      downloaded_bytes: 250,
      total_bytes: 600,
      model_size_mb: 0,
      active_providers: ['CPUExecutionProvider'],
      message: 'Đang tải...',
      error: null,
    });
    const onCancelOnnxBertDownload = vi.fn().mockResolvedValue({
      ready: false,
      source_kind: 'missing',
      state: 'cancelled',
      progress_percent: 0,
      downloaded_bytes: 0,
      total_bytes: 0,
      model_size_mb: 0,
      active_providers: ['CPUExecutionProvider'],
      message: 'Đã hủy',
      error: null,
    });
    const onPreviewOnnxVoice = vi.fn().mockResolvedValue(new Blob(['RIFF'], { type: 'audio/wav' }));
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:onnx-soul-preview-wav'),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal(
      'Audio',
      vi.fn(() => ({
        play: vi.fn(async () => undefined),
        pause: vi.fn(),
        currentTime: 0,
        onended: null,
        onerror: null,
      })),
    );

    const { rerender } = render(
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
        onnxBertStatus={{
          ready: false,
          source_kind: 'missing',
          state: 'idle',
          progress_percent: 0,
          downloaded_bytes: 0,
          total_bytes: 0,
          model_size_mb: 0,
          active_providers: ['CPUExecutionProvider'],
          message: 'Chưa có bộ não',
          error: null,
        }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onPreviewOnnxVoice={onPreviewOnnxVoice}
        onRefreshOnnxBertStatus={onRefreshOnnxBertStatus}
        onDownloadOnnxBert={onDownloadOnnxBert}
        onCancelOnnxBertDownload={onCancelOnnxBertDownload}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    expect(screen.getByText(/Bộ não Ngữ điệu & Thổi hồn/i)).toBeInTheDocument();
    expect(screen.getByText('Chưa có bộ não ngữ điệu')).toBeInTheDocument();

    // Open Advanced drawer to access custom DeBERTa folder & scan button
    fireEvent.click(screen.getByRole('button', { name: /Tùy chỉnh nâng cao/i }));

    const bertInput = screen.getByLabelText(/Thư mục DeBERTa ONNX tùy chọn/i);
    fireEvent.change(bertInput, { target: { value: 'D:\\Voices\\sbv2-tools\\deberta-jp-onnx' } });
    fireEvent.click(screen.getByRole('button', { name: /Quét bộ não/i }));
    await waitFor(() => {
      expect(onRefreshOnnxBertStatus).toHaveBeenCalledWith(
        'D:\\Voices\\sbv2-tools\\deberta-jp-onnx',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Tải bộ não ngữ điệu/i }));
    await waitFor(() => {
      expect(onDownloadOnnxBert).toHaveBeenCalledWith('D:\\Voices\\sbv2-tools\\deberta-jp-onnx');
    });

    // Rerender with downloading status to verify Cancel button
    rerender(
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
        onnxBertStatus={{
          ready: false,
          source_kind: 'missing',
          state: 'downloading',
          progress_percent: 42,
          downloaded_bytes: 250,
          total_bytes: 600,
          model_size_mb: 0,
          active_providers: ['CPUExecutionProvider'],
          message: 'Đang tải...',
          error: null,
        }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onPreviewOnnxVoice={onPreviewOnnxVoice}
        onRefreshOnnxBertStatus={onRefreshOnnxBertStatus}
        onDownloadOnnxBert={onDownloadOnnxBert}
        onCancelOnnxBertDownload={onCancelOnnxBertDownload}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Hủy tải \(42%\)/i }));
    await waitFor(() => {
      expect(onCancelOnnxBertDownload).toHaveBeenCalledTimes(1);
    });

    // Toggle Soul Engine switch, preview and save
    const soulToggle = screen.getByRole('checkbox', { name: /Thổi hồn ngữ điệu/i });
    fireEvent.click(soulToggle);
    fireEvent.click(screen.getByRole('button', { name: /Nghe thử giọng ONNX/i }));
    await waitFor(() => {
      expect(onPreviewOnnxVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          bert_model_dir: 'D:\\Voices\\sbv2-tools\\deberta-jp-onnx',
          soul_engine_enabled: false,
        }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kích hoạt ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith(
        expect.objectContaining({
          bertModelDir: 'D:\\Voices\\sbv2-tools\\deberta-jp-onnx',
          soulEngineEnabled: false,
        }),
      );
    });
  });
});

describe('useProviderSettings ONNX catalog & install status polling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads ONNX catalog on refresh and polls getOnnxInstallStatus until completed', async () => {
    vi.useFakeTimers();
    let statusCalls = 0;
    let catalogCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/providers/profiles')) {
        return new Response(
          JSON.stringify({
            profiles: [],
            access_modes: LLM_MODES,
            capability_access_modes: { tts: TTS_MODES, stt: [] },
            supported_models: { gemini: ['gemini-2.5-flash'] },
            vault_available: true,
            vault_error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/tts/onnx/catalog')) {
        catalogCalls += 1;
        return new Response(
          JSON.stringify({
            items: [
              {
                character_id: 'miku_nakano',
                label: 'Miku ONNX',
                version: '1.0.0',
                size_mb: 100,
                license: 'MIT',
                installed: statusCalls > 0,
                install_status: {
                  character_id: 'miku_nakano',
                  state: statusCalls > 0 ? 'completed' : 'idle',
                  progress_pct: statusCalls > 0 ? 100 : 0,
                  downloaded_bytes: 0,
                  total_bytes: 0,
                  message: '',
                  error: null,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/tts/onnx/install')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            state: 'downloading',
            progress_pct: 12,
            downloaded_bytes: 120,
            total_bytes: 1000,
            message: 'Đang tải...',
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/install/status')) {
        statusCalls += 1;
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            state: 'completed',
            progress_pct: 100,
            downloaded_bytes: 1000,
            total_bytes: 1000,
            message: 'Hoàn tất!',
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/inspect')) {
        return new Response(
          JSON.stringify({
            character_id: 'miku_nakano',
            ready: true,
            source_kind: 'managed',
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
            message: 'Sẵn sàng',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const conn: SidecarConnectionInfo = {
      baseUrl: 'http://127.0.0.1:18421',
      sessionToken: 'test-token',
      wsUrl: 'ws://127.0.0.1:18421/ws/v1',
    };

    const { result, unmount } = renderHook(() => useProviderSettings(conn));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(catalogCalls).toBeGreaterThanOrEqual(1);
    expect(result.current.onnxCatalog).toHaveLength(1);

    await act(async () => {
      await result.current.installOnnxVoicePack('miku_nakano');
    });
    expect(result.current.onnxInstallStatus?.state).toBe('downloading');
    expect(result.current.onnxInstallStatus?.progress_pct).toBe(12);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1050);
    });

    expect(statusCalls).toBe(1);
    expect(result.current.onnxInstallStatus?.state).toBe('completed');
    expect(result.current.onnxInstallStatus?.progress_pct).toBe(100);
    expect(catalogCalls).toBeGreaterThanOrEqual(2);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.onnxPackInspection?.ready).toBe(true);

    unmount();
  });

  it('triggers silent inspect after saveAndTestTtsOnnx probe succeeds without overwriting feedback (L-2)', async () => {
    let inspectCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            profiles: [],
            access_modes: [],
            capability_access_modes: {},
            supported_models: {},
            vault_available: true,
            vault_error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/tts/onnx/catalog')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/providers/profiles') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            profile_id: 'tts_onnx_default',
            capability: 'tts',
            provider: 'onnx_sbv2',
            model_id: 'style-bert-vits2-onnx',
            access_mode: 'local',
            base_url: 'local://onnx-sbv2',
            status: 'missing',
            has_credential: false,
            disclosure_accepted: true,
            extra_config: { tts_enabled: true, character_id: 'miku_nakano' },
            created_at: '2026-12-18T00:00:00Z',
            updated_at: '2026-12-18T00:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/providers/profiles/tts_onnx_default/test')) {
        return new Response(
          JSON.stringify({
            profile: {
              profile_id: 'tts_onnx_default',
              capability: 'tts',
              provider: 'onnx_sbv2',
              model_id: 'style-bert-vits2-onnx',
              access_mode: 'local',
              base_url: 'local://onnx-sbv2',
              status: 'configured',
              has_credential: false,
              disclosure_accepted: true,
              extra_config: { tts_enabled: true, character_id: 'miku_nakano' },
              created_at: '2026-12-18T00:00:00Z',
              updated_at: '2026-12-18T00:00:00Z',
            },
            probe: {
              ok: true,
              status: 'configured',
              error_code: null,
              message: 'Đã kích hoạt gói giọng ONNX.',
              checked_at: '2026-12-18T00:00:01Z',
              available_models: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/inspect')) {
        inspectCalls += 1;
        return new Response(
          JSON.stringify({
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
            message: 'Sẵn sàng',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const conn: SidecarConnectionInfo = {
      baseUrl: 'http://127.0.0.1:18421',
      sessionToken: 'test-token',
      wsUrl: 'ws://127.0.0.1:18421/ws/v1',
    };

    const { result, unmount } = renderHook(() => useProviderSettings(conn));
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      const ok = await result.current.saveAndTestTtsOnnx({
        ttsEnabled: true,
        characterId: 'miku_nakano',
      });
      expect(ok).toBe(true);
    });

    await waitFor(() => {
      expect(inspectCalls).toBe(1);
      expect(result.current.onnxPackInspection?.ready).toBe(true);
    });
    expect(result.current.feedback).toEqual({
      kind: 'success',
      message: 'Đã kích hoạt gói giọng ONNX.',
    });
    expect(result.current.isOnnxBusy).toBe(false);

    unmount();
  });

  it('polls DeBERTa download status while downloading in useProviderSettings', async () => {
    vi.useFakeTimers();
    let bertStatusCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/providers/profiles')) {
        return new Response(
          JSON.stringify({
            profiles: [],
            access_modes: [],
            capability_access_modes: {},
            supported_models: {},
            vault_available: true,
            vault_error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/catalog')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/providers/tts/onnx/bert/download')) {
        return new Response(
          JSON.stringify({
            ready: false,
            source_kind: 'missing',
            state: 'downloading',
            progress_percent: 25,
            downloaded_bytes: 150,
            total_bytes: 600,
            model_size_mb: 0,
            active_providers: ['CPUExecutionProvider'],
            message: 'Đang tải...',
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/providers/tts/onnx/bert/status')) {
        bertStatusCalls += 1;
        return new Response(
          JSON.stringify({
            ready: true,
            source_kind: 'managed',
            state: 'completed',
            progress_percent: 100,
            downloaded_bytes: 600,
            total_bytes: 600,
            model_size_mb: 623.0,
            active_providers: ['CPUExecutionProvider'],
            message: 'Sẵn sàng',
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const conn: SidecarConnectionInfo = {
      baseUrl: 'http://127.0.0.1:18421',
      sessionToken: 'test-token',
      wsUrl: 'ws://127.0.0.1:18421/ws/v1',
    };

    const { result, unmount } = renderHook(() => useProviderSettings(conn));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await result.current.downloadOnnxBert('D:\\CustomBert');
    });
    expect(result.current.onnxBertStatus?.state).toBe('downloading');
    const beforePoll = bertStatusCalls;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1050);
    });

    expect(bertStatusCalls).toBe(beforePoll + 1);
    expect(
      fetchMock.mock.calls.some((call) =>
        String(call[0]).includes('/api/v1/providers/tts/onnx/bert/status?bert_model_dir=D%3A%5CCustomBert'),
      ),
    ).toBe(true);
    expect(result.current.onnxBertStatus?.state).toBe('completed');
    expect(result.current.onnxBertStatus?.ready).toBe(true);

    unmount();
  });

  it('supports 2-mode prosody selector (auto pack_manifest -> custom -> reset) and post-import DeBERTa prompt', async () => {
    const onSaveAndTestTtsOnnx = vi.fn().mockResolvedValue(true);
    const onPreviewOnnxVoice = vi.fn().mockResolvedValue(new Blob(['RIFF'], { type: 'audio/wav' }));
    const onDownloadOnnxBert = vi.fn().mockResolvedValue({
      ready: false,
      source_kind: 'missing',
      state: 'downloading',
      progress_percent: 10,
      downloaded_bytes: 60,
      total_bytes: 600,
      model_size_mb: 0,
      active_providers: ['CPUExecutionProvider'],
      message: 'Đang tải...',
      error: null,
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
      bert_ready: false,
      bert_source_kind: 'missing',
      soul_engine_active: false,
      prosody_source: 'pack_manifest',
      effective_default_prosody: {
        length_scale: 1.08,
        sdp_ratio: 0.62,
        noise_scale: 0.6,
        noise_scale_w: 0.82,
      },
      active_providers: ['CPUExecutionProvider'],
      missing_files: [],
      message: 'Đã nhập gói giọng',
    });

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:onnx-auto-preview'),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal(
      'Audio',
      vi.fn(() => ({
        play: vi.fn(async () => undefined),
        pause: vi.fn(),
        currentTime: 0,
        onended: null,
        onerror: null,
      })),
    );

    const { unmount } = render(
      <ProviderSettingsPanel
        profiles={[
          {
            profile_id: 'tts_onnx_default',
            capability: 'tts',
            provider: 'onnx_sbv2',
            model_id: 'style-bert-vits2-onnx',
            access_mode: 'local',
            base_url: 'local://onnx-sbv2',
            status: 'configured',
            has_credential: false,
            disclosure_accepted: true,
            extra_config: {
              tts_enabled: true,
              character_id: 'miku_nakano',
              prosody_mode: 'auto',
            },
            created_at: '2026-12-17T00:00:00Z',
            updated_at: '2026-12-17T00:00:00Z',
          },
        ]}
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
          prosody_source: 'pack_manifest',
          effective_default_prosody: {
            length_scale: 1.08,
            sdp_ratio: 0.62,
            noise_scale: 0.6,
            noise_scale_w: 0.82,
          },
          active_providers: ['CPUExecutionProvider'],
          missing_files: [],
          message: 'Sẵn sàng',
        }}
        onnxBertStatus={{
          ready: false,
          source_kind: 'missing',
          state: 'idle',
          progress_percent: 0,
          downloaded_bytes: 0,
          total_bytes: 0,
          model_size_mb: 0,
          active_providers: ['CPUExecutionProvider'],
          message: 'Chưa có bộ não',
          error: null,
        }}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsOnnx={onSaveAndTestTtsOnnx}
        onImportOnnxVoicePack={onImportOnnxVoicePack}
        onPreviewOnnxVoice={onPreviewOnnxVoice}
        onDownloadOnnxBert={onDownloadOnnxBert}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Giọng nói & Micro/i }));

    // Open Advanced drawer to inspect 2-mode prosody controls
    fireEvent.click(screen.getByRole('button', { name: /Tùy chỉnh nâng cao/i }));

    // Auto mode hides sliders and shows pack_manifest badge
    expect(screen.getByText('Chuẩn từ gói mod')).toBeInTheDocument();
    expect(screen.queryByText(/Tốc độ nói \(length_scale:/i)).toBeNull();

    // Preview in auto mode sends prosody_mode: 'auto' without numeric overrides
    fireEvent.click(screen.getByRole('button', { name: /Nghe thử giọng ONNX/i }));
    await waitFor(() => {
      expect(onPreviewOnnxVoice).toHaveBeenCalledWith(
        expect.objectContaining({ prosody_mode: 'auto' }),
      );
      const arg = onPreviewOnnxVoice.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(arg.length_scale).toBeUndefined();
      expect(arg.sdp_ratio).toBeUndefined();
    });

    // Save in auto mode sends prosodyMode: 'auto' without lengthScale/sdpRatio
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Kích hoạt ONNX/i }));
    await waitFor(() => {
      expect(onSaveAndTestTtsOnnx).toHaveBeenCalledWith(
        expect.objectContaining({ prosodyMode: 'auto' }),
      );
      const savedArg = onSaveAndTestTtsOnnx.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(savedArg.lengthScale).toBeUndefined();
      expect(savedArg.sdpRatio).toBeUndefined();
    });

    // Switch to manual mode -> sliders seed from effective_default_prosody (1.08 / 0.62) -> reset returns to auto
    fireEvent.click(screen.getByRole('radio', { name: /Tùy chỉnh thủ công/i }));
    expect(screen.getByText(/Tốc độ nói \(length_scale: 1\.08\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Nhấn nhá ngữ điệu \(sdp_ratio: 0\.62\)/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Khôi phục chuẩn gói giọng/i }));
    expect(screen.queryByText(/Tốc độ nói \(length_scale:/i)).toBeNull();

    // Post-import 1-click DeBERTa prompt appears after importing pack when DeBERTa is missing
    const fileInput = screen.getByLabelText(/Chọn tệp gói giọng ONNX/i);
    const zipFile = new File(['zip'], 'miku_voice.zip', { type: 'application/zip' });
    fireEvent.change(fileInput, { target: { files: [zipFile] } });
    await waitFor(() => {
      expect(screen.getByText(/Đã nhập gói giọng xong/i)).toBeInTheDocument();
    });
    const promptBtns = screen.getAllByRole('button', { name: /Tải bộ não ngữ điệu \(623 MB\)/i });
    fireEvent.click(promptBtns[0]);
    await waitFor(() => {
      expect(onDownloadOnnxBert).toHaveBeenCalled();
    });
    unmount();
  });
});
