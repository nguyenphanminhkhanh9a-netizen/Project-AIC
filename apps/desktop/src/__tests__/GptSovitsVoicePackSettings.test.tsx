import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import type { GptSovitsServerStatus, VoicePackInspectionResult } from '../lib/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MOCK_PACK: VoicePackInspectionResult = {
  pack_dir: 'D:\\Voices\\miku-gpt-sovits',
  character: 'Nakano Miku',
  architecture: 'gpt-sovits-v2',
  default_variant: 'G2',
  variants: [
    {
      id: 'A',
      gpt_path: 'D:\\Voices\\miku-gpt-sovits\\weights\\mikuA.ckpt',
      sovits_path: 'D:\\Voices\\miku-gpt-sovits\\weights\\mikuA.pth',
      exists: true,
    },
    {
      id: 'G2',
      gpt_path: 'D:\\Voices\\miku-gpt-sovits\\weights\\mikuG2.ckpt',
      sovits_path: 'D:\\Voices\\miku-gpt-sovits\\weights\\mikuG2.pth',
      exists: true,
    },
  ],
  references: [
    {
      name: 'reference1',
      audio_path: 'D:\\Voices\\miku-gpt-sovits\\references\\reference1.wav',
      prompt_text: 'こんにちは。',
      seconds: 3.2,
      exists: true,
    },
    {
      name: 'reference3',
      audio_path: 'D:\\Voices\\miku-gpt-sovits\\references\\reference3.wav',
      prompt_text: '風太郎、今日も頑張ろうね。',
      seconds: 4.8,
      exists: true,
    },
  ],
  recommended_variant: 'A',
  recommended_reference: 'reference3',
  recommended_precision: 'fp32',
  python_executable: 'D:\\Voices\\miku-gpt-sovits\\.venv\\Scripts\\python.exe',
};

function renderVoicePanel(overrides?: {
  gptSovitsPack?: VoicePackInspectionResult | null;
  gptSovitsServerStatus?: GptSovitsServerStatus | null;
  feedback?: { kind: 'success' | 'error' | 'info'; message: string } | null;
  onInspectGptSovitsPack?: ReturnType<typeof vi.fn>;
  onStartGptSovitsServer?: ReturnType<typeof vi.fn>;
  onStopGptSovitsServer?: ReturnType<typeof vi.fn>;
  onPreviewGptSovitsVoice?: ReturnType<typeof vi.fn>;
  onSaveAndTestTtsLocal?: ReturnType<typeof vi.fn>;
}) {
  const onInspectGptSovitsPack = overrides?.onInspectGptSovitsPack ?? vi.fn().mockResolvedValue(MOCK_PACK);
  const onStartGptSovitsServer =
    overrides?.onStartGptSovitsServer ??
    vi.fn().mockResolvedValue({
      state: 'running',
      managed: true,
      base_url: 'http://127.0.0.1:9880',
      pack_dir: MOCK_PACK.pack_dir,
      variant: 'A',
      precision: 'fp32',
      pid: 1234,
      last_error: null,
    });
  const onStopGptSovitsServer =
    overrides?.onStopGptSovitsServer ??
    vi.fn().mockResolvedValue({
      state: 'stopped',
      managed: false,
      base_url: 'http://127.0.0.1:9880',
      pack_dir: MOCK_PACK.pack_dir,
      variant: 'A',
      precision: 'fp32',
      pid: null,
      last_error: null,
    });
  const onPreviewGptSovitsVoice =
    overrides?.onPreviewGptSovitsVoice ??
    vi.fn().mockResolvedValue(new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' }));
  const onSaveAndTestTtsLocal = overrides?.onSaveAndTestTtsLocal ?? vi.fn().mockResolvedValue(true);

  const utils = render(
    <ProviderSettingsPanel
        initialTab="voice"
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={overrides?.feedback ?? null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsLocal={onSaveAndTestTtsLocal}
        onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
        gptSovitsPack={overrides?.gptSovitsPack ?? null}
        gptSovitsServerStatus={overrides?.gptSovitsServerStatus ?? null}
        onInspectGptSovitsPack={onInspectGptSovitsPack}
        onRefreshGptSovitsServerStatus={vi.fn().mockResolvedValue(null)}
        onStartGptSovitsServer={onStartGptSovitsServer}
        onStopGptSovitsServer={onStopGptSovitsServer}
        onPreviewGptSovitsVoice={onPreviewGptSovitsVoice}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
  );

  // Switch to GPT-SoVITS Cao cấp engine
  fireEvent.click(screen.getByRole('radio', { name: /GPT-SoVITS Cao cấp/i }));

  return {
    ...utils,
    onInspectGptSovitsPack,
    onStartGptSovitsServer,
    onStopGptSovitsServer,
    onPreviewGptSovitsVoice,
    onSaveAndTestTtsLocal,
  };
}

describe('GPT-SoVITS Voice Pack Manager UI', () => {
  it('inspects voice pack and auto-fills variant, FP32 precision, and reference3', async () => {
    const { onInspectGptSovitsPack, rerender } = renderVoicePanel();

    const packInput = screen.getByLabelText('Thư mục gói giọng') as HTMLInputElement;
    fireEvent.change(packInput, { target: { value: MOCK_PACK.pack_dir } });
    fireEvent.click(screen.getByRole('button', { name: 'Quét gói giọng' }));

    await waitFor(() => {
      expect(onInspectGptSovitsPack).toHaveBeenCalledWith(MOCK_PACK.pack_dir);
    });

    rerender(
      <ProviderSettingsPanel
          initialTab="voice"
          profiles={[]}
          accessModes={[]}
          supportedModels={{}}
          config={null}
          vaultAvailable={true}
          vaultError={null}
          isLoading={false}
          isSubmitting={false}
          feedback={null}
          onSaveAndTest={vi.fn().mockResolvedValue(true)}
          onSaveAndTestTtsLocal={vi.fn().mockResolvedValue(true)}
          onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
          gptSovitsPack={MOCK_PACK}
          gptSovitsServerStatus={null}
          onInspectGptSovitsPack={onInspectGptSovitsPack}
          onRefreshGptSovitsServerStatus={vi.fn().mockResolvedValue(null)}
          onDeleteCredential={vi.fn().mockResolvedValue(true)}
          onBackToStage={vi.fn()}
        />,
    );

    expect((screen.getByLabelText('Phiên bản giọng') as HTMLSelectElement).value).toBe('A');
    expect((screen.getByLabelText('Độ sạch âm thanh') as HTMLSelectElement).value).toBe('fp32');
    expect((screen.getByLabelText('Đường dẫn file mẫu (.wav) thủ công') as HTMLInputElement).value).toBe(
      MOCK_PACK.references[1].audio_path,
    );
    expect((screen.getByLabelText('Câu thoại mẫu tiếng Nhật') as HTMLInputElement).value).toBe(
      MOCK_PACK.references[1].prompt_text,
    );
  });

  it('shows server status badge and toggles start/stop server actions', async () => {
    const { onStartGptSovitsServer } = renderVoicePanel({
      gptSovitsServerStatus: {
        state: 'stopped',
        managed: false,
        base_url: 'http://127.0.0.1:9880',
        pack_dir: null,
        variant: null,
        precision: null,
        pid: null,
        last_error: null,
      },
    });

    expect(screen.getByTestId('gpt-sovits-server-badge').textContent).toContain('Chưa bật');
    fireEvent.change(screen.getByLabelText('Thư mục gói giọng'), {
      target: { value: MOCK_PACK.pack_dir },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Bật máy chủ giọng' }));

    await waitFor(() => {
      expect(onStartGptSovitsServer).toHaveBeenCalledWith({
        pack_dir: MOCK_PACK.pack_dir,
        variant: 'A',
        precision: 'fp32',
        device: 'cuda',
        port: 9880,
      });
    });

    cleanup();
    const onRestartServer = vi.fn().mockResolvedValue({
      state: 'running',
      managed: true,
      base_url: 'http://127.0.0.1:9880',
      pack_dir: MOCK_PACK.pack_dir,
      variant: 'A',
      precision: 'fp32',
      pid: 4444,
      last_error: null,
    });
    const { onStopGptSovitsServer } = renderVoicePanel({
      gptSovitsServerStatus: {
        state: 'running',
        managed: true,
        base_url: 'http://127.0.0.1:9880',
        pack_dir: MOCK_PACK.pack_dir,
        variant: 'A',
        precision: 'fp32',
        pid: 4444,
        last_error: null,
      },
      onStartGptSovitsServer: onRestartServer,
    });

    expect(screen.getByTestId('gpt-sovits-server-badge').textContent).toContain('Đang chạy');
    fireEvent.change(screen.getByLabelText('Thư mục gói giọng'), {
      target: { value: MOCK_PACK.pack_dir },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng phiên bản / Khởi động lại' }));
    await waitFor(() => {
      expect(onRestartServer).toHaveBeenCalledWith({
        pack_dir: MOCK_PACK.pack_dir,
        variant: 'A',
        precision: 'fp32',
        device: 'cuda',
        port: 9880,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Tắt máy chủ' }));
    await waitFor(() => {
      expect(onStopGptSovitsServer).toHaveBeenCalledWith(9880);
    });
  });

  it('previews voice and displays error feedback via Floating Toast', async () => {
    const createObjectUrlMock = vi.fn().mockReturnValue('blob:mock-wav');
    const revokeObjectUrlMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock,
    });
    const playMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'Audio',
      vi.fn().mockImplementation(() => ({
        play: playMock,
        pause: vi.fn(),
        currentTime: 0,
        onended: null,
        onerror: null,
      })),
    );

    const { onPreviewGptSovitsVoice } = renderVoicePanel({
      feedback: { kind: 'error', message: 'Không thể tạo đoạn nghe thử giọng nói' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Nghe thử giọng' }));
    await waitFor(() => {
      expect(onPreviewGptSovitsVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          base_url: 'http://127.0.0.1:9880',
          top_k: 20,
          top_p: 0.85,
          temperature: 0.75,
          text_split_method: 'cut0',
        }),
      );
    });
    expect(createObjectUrlMock).toHaveBeenCalled();
    expect(playMock).toHaveBeenCalled();
    expect(screen.getByText('Không thể tạo đoạn nghe thử giọng nói')).toBeTruthy();
  });

  it('saves all refined inference parameters and sync_first_audio_with_text', async () => {
    const { onSaveAndTestTtsLocal } = renderVoicePanel();

    fireEvent.change(screen.getByLabelText('Thư mục gói giọng'), {
      target: { value: MOCK_PACK.pack_dir },
    });
    fireEvent.change(screen.getByLabelText('Đường dẫn file mẫu (.wav) thủ công'), {
      target: { value: MOCK_PACK.references[1].audio_path },
    });
    fireEvent.change(screen.getByLabelText('Câu thoại mẫu tiếng Nhật'), {
      target: { value: MOCK_PACK.references[1].prompt_text },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu & Kiểm tra kết nối' }));
    await waitFor(() => {
      expect(onSaveAndTestTtsLocal).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'http://127.0.0.1:9880',
          packDir: MOCK_PACK.pack_dir,
          variant: 'A',
          precision: 'fp32',
          topK: 20,
          topP: 0.85,
          temperature: 0.75,
          repetitionPenalty: 1.35,
          speedFactor: 1.0,
          textSplitMethod: 'cut0',
          syncFirstAudioWithText: true,
          autoStartServer: true,
        }),
      );
    });

    const autoStartCheckbox = screen.getByLabelText(
      'Tự động bật máy chủ giọng khi mở ứng dụng',
    ) as HTMLInputElement;
    expect(autoStartCheckbox.checked).toBe(true);
    fireEvent.click(autoStartCheckbox);
    expect(autoStartCheckbox.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & Kiểm tra kết nối' }));
    await waitFor(() => {
      expect(onSaveAndTestTtsLocal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          autoStartServer: false,
        }),
      );
    });
  });

  it('auto-polls server status every 1500ms while state is starting and stops when running', () => {
    vi.useFakeTimers();
    const onRefresh = vi.fn().mockResolvedValue(null);

    const { rerender } = render(
      <ProviderSettingsPanel
        initialTab="voice"
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsLocal={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
        gptSovitsServerStatus={{
          state: 'starting',
          managed: true,
          base_url: 'http://127.0.0.1:9880',
          pack_dir: MOCK_PACK.pack_dir,
          variant: 'A',
          precision: 'fp32',
          pid: 1234,
          last_error: null,
        }}
        onRefreshGptSovitsServerStatus={onRefresh}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    vi.advanceTimersByTime(3100);
    expect(onRefresh).toHaveBeenCalledTimes(3); // 400ms debounce + 1500ms + 3000ms

    rerender(
      <ProviderSettingsPanel
        initialTab="voice"
        profiles={[]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        onSaveAndTest={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsLocal={vi.fn().mockResolvedValue(true)}
        onSaveAndTestTtsCloud={vi.fn().mockResolvedValue(true)}
        gptSovitsServerStatus={{
          state: 'running',
          managed: true,
          base_url: 'http://127.0.0.1:9880',
          pack_dir: MOCK_PACK.pack_dir,
          variant: 'A',
          precision: 'fp32',
          pid: 1234,
          last_error: null,
        }}
        onRefreshGptSovitsServerStatus={onRefresh}
        onDeleteCredential={vi.fn().mockResolvedValue(true)}
        onBackToStage={vi.fn()}
      />,
    );

    vi.advanceTimersByTime(4500);
    expect(onRefresh).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('toggles emotionProsodyEnabled, quick-selects emotion ref from pack, and previews with emotion sample', async () => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue('blob:mock-emo'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    vi.stubGlobal(
      'Audio',
      vi.fn().mockImplementation(() => ({
        play: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
        currentTime: 0,
        onended: null,
        onerror: null,
      })),
    );

    const { onSaveAndTestTtsLocal, onPreviewGptSovitsVoice } = renderVoicePanel({
      gptSovitsPack: MOCK_PACK,
    });

    // Quick-select a scanned reference for Vui vẻ (happy) in Khối 4
    const happyQuickSelect = screen.getByLabelText('Chọn nhanh mẫu Vui vẻ') as HTMLSelectElement;
    fireEvent.change(happyQuickSelect, { target: { value: 'reference1' } });
    expect((screen.getByLabelText('Mẫu giọng Vui vẻ') as HTMLInputElement).value).toBe(
      MOCK_PACK.references[0].audio_path,
    );
    expect((screen.getByLabelText('Câu thoại mẫu Vui vẻ') as HTMLInputElement).value).toBe(
      MOCK_PACK.references[0].prompt_text,
    );

    // Select Vui vẻ for preview and click Nghe thử giọng
    fireEvent.change(screen.getByLabelText('Cảm xúc nghe thử'), { target: { value: 'happy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nghe thử giọng' }));
    await waitFor(() => {
      expect(onPreviewGptSovitsVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          emotion: 'happy',
          emotion_prosody_enabled: true,
          ref_audio_path: MOCK_PACK.references[0].audio_path,
          prompt_text: MOCK_PACK.references[0].prompt_text,
          text: 'ふふっ、今日はすごく楽しいね！一緒にいられて嬉しいよ。',
        }),
      );
    });

    // Toggle emotion prosody off and verify Save passes emotionProsodyEnabled: false
    const prosodyToggle = screen.getByLabelText(
      'Tự động điều chỉnh ngữ điệu & tốc độ theo cảm xúc',
    ) as HTMLInputElement;
    expect(prosodyToggle.checked).toBe(true);
    fireEvent.click(prosodyToggle);
    expect(prosodyToggle.checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Lưu & Kiểm tra kết nối' }));
    await waitFor(() => {
      expect(onSaveAndTestTtsLocal).toHaveBeenCalledWith(
        expect.objectContaining({
          emotionProsodyEnabled: false,
        }),
      );
    });
  });
});
