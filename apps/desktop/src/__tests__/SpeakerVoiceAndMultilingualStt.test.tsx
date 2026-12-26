import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderSettingsPanel } from '../components/ProviderSettingsPanel';
import {
  buildMicAudioConstraints,
  useHandsFreeVoice,
} from '../hooks/useHandsFreeVoice';
import { STT_LANGUAGE_OPTIONS } from '../hooks/useProviderSettings';
import type { EffectiveAudioOutputRoute } from '../lib/smartBargeIn';
import type { ProviderProfilePublic } from '../lib/types';

function createMockAudioHarness() {
  let currentRms = 0;
  let voiceSpectrum = false;
  const applyConstraints = vi.fn(async () => {});
  const mockTrack = {
    muted: false,
    onmute: null as (() => void) | null,
    onunmute: null as (() => void) | null,
    onended: null as (() => void) | null,
    stop: vi.fn(),
    applyConstraints,
  };
  const mockStream = {
    getTracks: () => [mockTrack],
    getAudioTracks: () => [mockTrack],
  } as unknown as MediaStream;

  const getUserMedia = vi.fn(async () => mockStream);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia },
  });

  class MockAudioContext {
    state = 'running';
    sampleRate = 16000;
    destination = {};
    onstatechange: (() => void) | null = null;
    resume = vi.fn(async () => {});
    close = vi.fn(async () => {});
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
    createScriptProcessor = () => ({
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    });
    createAnalyser = () => ({
      fftSize: 1024,
      frequencyBinCount: 512,
      getFloatTimeDomainData: (buf: Float32Array) => {
        buf.fill(currentRms);
      },
      getFloatFrequencyData: (buf: Float32Array) => {
        buf.fill(voiceSpectrum ? -80 : -35);
        if (voiceSpectrum) {
          // 120–3400 Hz bins (binHz = 16000 / 1024 = 15.625)
          for (let i = 10; i < 60; i += 1) {
            buf[i] = i % 2 === 0 ? -20 : -50;
          }
        }
      },
    });
  }
  vi.stubGlobal('AudioContext', MockAudioContext);

  return {
    getUserMedia,
    applyConstraints,
    mockTrack,
    setFrame: (rms: number, voiceLike: boolean) => {
      currentRms = rms;
      voiceSpectrum = voiceLike;
    },
  };
}

describe('PR #93 Speaker Voice & Multilingual STT', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('buildMicAudioConstraints disables AEC on headphone and enables it on speaker', () => {
    expect(buildMicAudioConstraints('headphone')).toEqual({
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
    });
    expect(buildMicAudioConstraints('speaker')).toEqual({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
  });

  it('applies hot-plug constraints via applyConstraints without re-calling getUserMedia and falls back on OverconstrainedError', async () => {
    const audio = createMockAudioHarness();
    const { rerender } = render(
      (() => {
        return null;
      })(),
    );

    function Harness({ route }: { route: EffectiveAudioOutputRoute }) {
      const voice = useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        effectiveOutputRoute: route,
        smartBargeInEnabled: true,
        autoStart: true,
        autoStartReady: true,
        onBargeIn: vi.fn(),
        onUtteranceReady: vi.fn(async () => {}),
      });
      return <span data-testid="enabled">{String(voice.handsFreeEnabled)}</span>;
    }

    rerender(<Harness route="headphone" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
    expect(audio.getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    // Hot-plug headphone -> speaker -> headphone
    rerender(<Harness route="speaker" />);
    rerender(<Harness route="headphone" />);
    expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
    expect(audio.applyConstraints).toHaveBeenCalledTimes(2);
    expect(audio.applyConstraints).toHaveBeenNthCalledWith(1, {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    expect(audio.applyConstraints).toHaveBeenNthCalledWith(2, {
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
    });

    // Rejecting applyConstraints must not crash
    audio.applyConstraints.mockRejectedValueOnce(new Error('driver rejected'));
    rerender(<Harness route="speaker" />);
    await act(async () => {
      await Promise.resolve();
    });

    // OverconstrainedError falls back once to { audio: true }
    vi.unstubAllGlobals();
    const fallbackAudio = createMockAudioHarness();
    fallbackAudio.getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error('bad constraint'), { name: 'OverconstrainedError' }),
    );
    render(<Harness route="speaker" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fallbackAudio.getUserMedia).toHaveBeenCalledTimes(2);
    expect(fallbackAudio.getUserMedia).toHaveBeenNthCalledWith(2, { audio: true });
  });

  it('fires Frame-1 early music pre-ducking, cancels false clicks, and preserves flicker-free speech_start order', async () => {
    vi.useFakeTimers();
    const audio = createMockAudioHarness();
    const events: string[] = [];

    function Harness() {
      const voice = useHandsFreeVoice({
        isSpeakingAudio: false,
        isThinking: false,
        isMusicPlaying: true,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        autoStart: true,
        autoStartReady: true,
        onBargeIn: () => events.push('barge_in'),
        onUtteranceReady: async () => {},
        onUserSpeechActiveChange: (active) => events.push(`mic:${active}`),
        onEarlySpeechCandidateChange: (active) => events.push(`early:${active}`),
      });
      return <span data-testid="state">{voice.voiceState}</span>;
    }

    render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });

    // Frame 1 (50ms) voice candidate on music -> early:true immediately
    audio.setFrame(0.08, true);
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(events).toEqual(['early:true']);

    // Frame 2 is false click -> cancels early:false immediately
    audio.setFrame(0.0, false);
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(events).toEqual(['early:true', 'early:false']);

    // 3 consecutive voice frames -> early:true, then mic:true BEFORE early:false (no flicker)
    events.length = 0;
    audio.setFrame(0.08, true);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(events).toEqual(['early:true', 'mic:true', 'early:false']);
  });

  it('allows normal voice (rms=0.095) to barge in over speaker music even with elevated noise floor', async () => {
    vi.useFakeTimers();
    const audio = createMockAudioHarness();
    const events: string[] = [];

    function Harness({ speaking }: { speaking: boolean }) {
      useHandsFreeVoice({
        isSpeakingAudio: speaking,
        isThinking: false,
        isMusicPlaying: true,
        effectiveOutputRoute: 'speaker',
        smartBargeInEnabled: true,
        autoStart: true,
        autoStartReady: true,
        onBargeIn: () => events.push('barge_in'),
        onUtteranceReady: async () => {},
        onUserSpeechActiveChange: (active) => events.push(`mic_active:${active}`),
        onEarlySpeechCandidateChange: (active) => events.push(`early:${active}`),
        onTtsSoftDuckChange: (ducked) => events.push(`soft_duck:${ducked}`),
      });
      return null;
    }

    const { rerender } = render(<Harness speaking={false} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Push VAD noise floor up to ~0.07 via sustained flat speaker music
    audio.setFrame(0.07, false);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    events.length = 0;

    // Now Miku starts speaking; user speaks normally at rms=0.095
    rerender(<Harness speaking={true} />);
    audio.setFrame(0.095, true);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(events).toEqual(['soft_duck:true', 'early:true']);

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(events).toEqual([
      'soft_duck:true',
      'early:true',
      'soft_duck:false',
      'mic_active:true',
      'early:false',
      'barge_in',
    ]);
  });

  it('renders all 10 multilingual STT options, syncs saved ko profile, and saves selected language', async () => {
    const user = userEvent.setup();
    const onSaveSttGroq = vi.fn(async () => true);
    const sttProfile: ProviderProfilePublic = {
      profile_id: 'stt_groq_default',
      capability: 'stt',
      provider: 'groq',
      model_id: 'whisper-large-v3-turbo',
      access_mode: 'byok_direct',
      credential_ref: 'byok:groq:stt_groq_default',
      base_url: 'https://api.groq.com/openai/v1',
      status: 'configured',
      has_credential: true,
      disclosure_accepted: true,
      extra_config: { stt_active: true, stt_language: 'ko' },
      created_at: '2026-12-26T00:00:00Z',
      updated_at: '2026-12-26T00:00:00Z',
    };

    render(
      <ProviderSettingsPanel
        profiles={[sttProfile]}
        accessModes={[]}
        supportedModels={{}}
        config={null}
        vaultAvailable={true}
        vaultError={null}
        isLoading={false}
        isSubmitting={false}
        feedback={null}
        initialTab="voice"
        onSaveAndTest={vi.fn(async () => true)}
        onSaveSttByok={vi.fn(async () => true)}
        onSaveSttGroq={onSaveSttGroq}
        onSaveAndTestSttLocal={vi.fn(async () => true)}
        onDeleteCredential={vi.fn(async () => true)}
        onBackToStage={vi.fn()}
      />,
    );

    const langSelect = screen.getByLabelText('Ngôn ngữ bạn nói') as HTMLSelectElement;
    expect(langSelect.options.length).toBe(STT_LANGUAGE_OPTIONS.length);
    expect(langSelect.options.length).toBe(10);
    expect(langSelect.value).toBe('ko');

    await user.selectOptions(langSelect, 'zh');
    await user.click(screen.getByRole('button', { name: 'Lưu cài đặt micro' }));
    expect(onSaveSttGroq).toHaveBeenCalledWith('zh');

    await user.selectOptions(langSelect, 'auto');
    await user.click(screen.getByRole('button', { name: 'Lưu cài đặt micro' }));
    expect(onSaveSttGroq).toHaveBeenLastCalledWith('auto');
  });
});
