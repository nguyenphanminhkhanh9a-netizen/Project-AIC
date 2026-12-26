import { useCallback, useEffect, useRef, useState } from 'react';
import {
  downsampleFloat32,
  encodePcm16Wav,
  PcmRingBuffer,
} from '../lib/pcmWavEncoder';
import {
  type EffectiveAudioOutputRoute,
  SmartBargeInDetector,
} from '../lib/smartBargeIn';
import type { VoicePipelineState } from '../lib/types';
import {
  computeRms,
  computeSpectralFeatures,
  type SpectralFrameFeatures,
  type VadConfig,
  VoiceActivityDetector,
} from '../lib/voiceVad';

const PCM_PRE_ROLL_SECONDS = 0.4;
const PCM_TARGET_SAMPLE_RATE = 16000;
const PCM_MAX_CAPTURE_SECONDS = 60;
const MUSIC_START_THRESHOLD_MULTIPLIER = 1.08;
const SPEAKER_BARGE_IN_BASE_START_CAP_WITH_MUSIC = 0.055;
const TRACK_RESTART_DEBOUNCE_MS = 350;
const TRACK_RESTART_WINDOW_MS = 10_000;
const TRACK_MAX_RESTARTS_PER_WINDOW = 2;
const TRACK_STABILITY_RESET_MS = 5_000;

export function buildMicAudioConstraints(
  route: EffectiveAudioOutputRoute,
): MediaTrackConstraints {
  return {
    echoCancellation: route !== 'headphone',
    noiseSuppression: true,
    autoGainControl: true,
  };
}

export interface UseHandsFreeVoiceOptions {
  isSpeakingAudio: boolean;
  isThinking: boolean;
  isMusicPlaying?: boolean;
  effectiveOutputRoute?: EffectiveAudioOutputRoute;
  smartBargeInEnabled?: boolean;
  echoGuardEnabled?: boolean;
  autoStart?: boolean;
  autoStartReady?: boolean;
  bargeInThresholdMultiplier?: number;
  echoGuardReleaseMs?: number;
  vadConfig?: VadConfig;
  onBargeIn: () => void;
  onUtteranceReady: (audioBlob: Blob, durationMs: number) => Promise<void>;
  onUserSpeechActiveChange?: (active: boolean) => void;
  onEarlySpeechCandidateChange?: (active: boolean) => void;
  onTtsSoftDuckChange?: (ducked: boolean) => void;
}

export interface UseHandsFreeVoiceResult {
  handsFreeEnabled: boolean;
  isTrackMuted: boolean;
  voiceState: VoicePipelineState;
  micLevel: number;
  voiceError: string | null;
  toggleHandsFree: () => Promise<void>;
  disableHandsFree: () => void;
  clearVoiceError: () => void;
}

function mapMicErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name: unknown }).name);
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Quyền truy cập micro bị từ chối. Bạn vẫn có thể gõ tin nhắn bình thường hoặc cấp quyền micro cho Project AIC.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'Không tìm thấy thiết bị micro trên máy. Bạn vẫn có thể sử dụng khung gõ chữ bên cạnh.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Micro đang được ứng dụng khác sử dụng hoặc không thể đọc tín hiệu âm thanh.';
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Không thể khởi động micro tự động.';
}

function pickSupportedRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return undefined;
}

function mergeFloat32Chunks(chunks: Float32Array[], totalSamples: number): Float32Array {
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= totalSamples) {
      break;
    }
    const remaining = totalSamples - offset;
    if (chunk.length <= remaining) {
      merged.set(chunk, offset);
      offset += chunk.length;
    } else {
      merged.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return merged;
}

export function useHandsFreeVoice(
  options: UseHandsFreeVoiceOptions,
): UseHandsFreeVoiceResult {
  const {
    isSpeakingAudio,
    isMusicPlaying = false,
    effectiveOutputRoute = 'speaker',
    smartBargeInEnabled = false,
    echoGuardEnabled = true,
    autoStart = false,
    autoStartReady = false,
    bargeInThresholdMultiplier = 2.2,
    echoGuardReleaseMs = 250,
    vadConfig,
    onBargeIn,
    onUtteranceReady,
    onUserSpeechActiveChange,
    onEarlySpeechCandidateChange,
    onTtsSoftDuckChange,
  } = options;

  const [handsFreeEnabled, setHandsFreeEnabled] = useState(false);
  const [isTrackMuted, setIsTrackMuted] = useState(false);
  const [voiceState, setVoiceState] = useState<VoicePipelineState>('off');
  const [micLevel, setMicLevel] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const enabledRef = useRef(false);
  const setupSeqRef = useRef(0);
  const hasAutoStartedRef = useRef(false);
  const isSpeakingAudioRef = useRef(false);
  const isMusicPlayingRef = useRef(isMusicPlaying);
  const effectiveOutputRouteRef = useRef<EffectiveAudioOutputRoute>(effectiveOutputRoute);
  const smartBargeInEnabledRef = useRef(smartBargeInEnabled);
  const echoGuardEnabledRef = useRef(echoGuardEnabled);
  const bargeInMultiplierRef = useRef(2.2);
  const echoGuardReleaseMsRef = useRef(250);
  const lastSpeakingEndedMsRef = useRef(0);
  const bargeInSuppressReleaseRef = useRef(false);
  const prevSpeakingAudioRef = useRef(false);
  const isTranscribingRef = useRef(false);
  const utteranceSeqRef = useRef(0);
  const userSpeechActiveRef = useRef(false);
  const earlySpeechCandidateRef = useRef(false);
  const appliedMicRouteRef = useRef<EffectiveAudioOutputRoute | null>(null);
  const ttsSoftDuckedRef = useRef(false);
  const onBargeInRef = useRef(onBargeIn);
  const onUtteranceReadyRef = useRef(onUtteranceReady);
  const onUserSpeechActiveChangeRef = useRef(onUserSpeechActiveChange);
  const onEarlySpeechCandidateChangeRef = useRef(onEarlySpeechCandidateChange);
  const onTtsSoftDuckChangeRef = useRef(onTtsSoftDuckChange);

  if (prevSpeakingAudioRef.current && !isSpeakingAudio) {
    if (bargeInSuppressReleaseRef.current) {
      bargeInSuppressReleaseRef.current = false;
    } else {
      lastSpeakingEndedMsRef.current = Date.now();
    }
  } else if (!prevSpeakingAudioRef.current && isSpeakingAudio) {
    bargeInSuppressReleaseRef.current = false;
  }
  prevSpeakingAudioRef.current = isSpeakingAudio;

  isSpeakingAudioRef.current = isSpeakingAudio;
  isMusicPlayingRef.current = isMusicPlaying;
  effectiveOutputRouteRef.current = effectiveOutputRoute;
  smartBargeInEnabledRef.current = smartBargeInEnabled;
  echoGuardEnabledRef.current = echoGuardEnabled;
  bargeInMultiplierRef.current = bargeInThresholdMultiplier;
  echoGuardReleaseMsRef.current = echoGuardReleaseMs;
  onBargeInRef.current = onBargeIn;
  onUtteranceReadyRef.current = onUtteranceReady;
  onUserSpeechActiveChangeRef.current = onUserSpeechActiveChange;
  onEarlySpeechCandidateChangeRef.current = onEarlySpeechCandidateChange;
  onTtsSoftDuckChangeRef.current = onTtsSoftDuckChange;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const pcmModeActiveRef = useRef(false);
  const pcmCapturingRef = useRef(false);
  const pcmSampleRateRef = useRef(PCM_TARGET_SAMPLE_RATE);
  const pcmRingBufferRef = useRef<PcmRingBuffer | null>(null);
  const pcmCapturedChunksRef = useRef<Float32Array[]>([]);
  const pcmCapturedSamplesRef = useRef(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const wakeupDetachRef = useRef<(() => void) | null>(null);
  const trackRestartTimerRef = useRef<number | null>(null);
  const trackStabilityTimerRef = useRef<number | null>(null);
  const trackRestartTimestampsRef = useRef<number[]>([]);
  const enableHandsFreeRef = useRef<((opts?: { silentOnError?: boolean }) => Promise<void>) | null>(
    null,
  );
  const chunksRef = useRef<Blob[]>([]);
  const discardNextStopRef = useRef(false);
  const pendingDurationMsRef = useRef(0);
  const vadRef = useRef<VoiceActivityDetector>(new VoiceActivityDetector(vadConfig));
  const smartBargeInRef = useRef<SmartBargeInDetector>(new SmartBargeInDetector());

  const setUserSpeechActive = useCallback((active: boolean) => {
    if (userSpeechActiveRef.current === active) {
      return;
    }
    userSpeechActiveRef.current = active;
    onUserSpeechActiveChangeRef.current?.(active);
  }, []);

  const setEarlySpeechCandidate = useCallback((active: boolean) => {
    if (earlySpeechCandidateRef.current === active) {
      return;
    }
    earlySpeechCandidateRef.current = active;
    onEarlySpeechCandidateChangeRef.current?.(active);
  }, []);

  const setTtsSoftDucked = useCallback((ducked: boolean) => {
    if (ttsSoftDuckedRef.current === ducked) {
      return;
    }
    ttsSoftDuckedRef.current = ducked;
    onTtsSoftDuckChangeRef.current?.(ducked);
  }, []);

  const dispatchAudioBlob = useCallback((audioBlob: Blob, durationMs: number) => {
    if (!enabledRef.current || audioBlob.size === 0) {
      if (enabledRef.current) {
        setVoiceState('listening');
      }
      return;
    }

    const utteranceSeq = ++utteranceSeqRef.current;
    isTranscribingRef.current = true;
    setVoiceState('transcribing');
    void onUtteranceReadyRef
      .current(audioBlob, durationMs)
      .catch(() => {
        // Errors are surfaced via useSidecarSession
      })
      .finally(() => {
        if (utteranceSeq !== utteranceSeqRef.current) {
          return;
        }
        isTranscribingRef.current = false;
        if (enabledRef.current) {
          setVoiceState((prev) =>
            prev === 'error' || prev === 'hearing_speech' ? prev : 'listening',
          );
        }
      });
  }, []);

  const cleanupResources = useCallback(() => {
    setupSeqRef.current += 1;
    smartBargeInRef.current.reset();
    bargeInSuppressReleaseRef.current = false;
    appliedMicRouteRef.current = null;
    setTtsSoftDucked(false);
    setEarlySpeechCandidate(false);
    setUserSpeechActive(false);

    if (wakeupDetachRef.current) {
      wakeupDetachRef.current();
      wakeupDetachRef.current = null;
    }
    if (trackRestartTimerRef.current !== null) {
      window.clearTimeout(trackRestartTimerRef.current);
      trackRestartTimerRef.current = null;
    }
    if (trackStabilityTimerRef.current !== null) {
      window.clearTimeout(trackStabilityTimerRef.current);
      trackStabilityTimerRef.current = null;
    }

    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // Ignore worklet teardown errors
      }
      workletNodeRef.current = null;
    }
    if (scriptProcessorRef.current) {
      try {
        scriptProcessorRef.current.onaudioprocess = null;
        scriptProcessorRef.current.disconnect();
      } catch {
        // Ignore script processor teardown errors
      }
      scriptProcessorRef.current = null;
    }
    if (silentGainRef.current) {
      try {
        silentGainRef.current.disconnect();
      } catch {
        // Ignore gain teardown errors
      }
      silentGainRef.current = null;
    }
    if (mediaSourceRef.current) {
      try {
        mediaSourceRef.current.disconnect();
      } catch {
        // Ignore source teardown errors
      }
      mediaSourceRef.current = null;
    }
    pcmModeActiveRef.current = false;
    pcmCapturingRef.current = false;
    pcmCapturedChunksRef.current = [];
    pcmCapturedSamplesRef.current = 0;
    pcmRingBufferRef.current?.clear();
    pcmRingBufferRef.current = null;

    if (recorderRef.current) {
      try {
        discardNextStopRef.current = true;
        if (recorderRef.current.state !== 'inactive') {
          recorderRef.current.stop();
        }
      } catch {
        // Ignore recorder stop errors during teardown
      }
      recorderRef.current = null;
    }
    chunksRef.current = [];
    if (streamRef.current) {
      const tracks =
        typeof streamRef.current.getTracks === 'function' ? streamRef.current.getTracks() : [];
      for (const track of tracks) {
        if (track) {
          track.onmute = null;
          track.onunmute = null;
          track.onended = null;
          track.stop?.();
        }
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.onstatechange = null;
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    vadRef.current.reset();
    isTranscribingRef.current = false;
    utteranceSeqRef.current += 1;
    setIsTrackMuted(false);
    setMicLevel(0);
  }, [setEarlySpeechCandidate, setTtsSoftDucked, setUserSpeechActive]);

  const disableHandsFree = useCallback(() => {
    enabledRef.current = false;
    setHandsFreeEnabled(false);
    cleanupResources();
    setVoiceState('off');
  }, [cleanupResources]);

  const startRecorderSegment = useCallback(
    (stream: MediaStream) => {
      if (pcmModeActiveRef.current) {
        const preRoll = pcmRingBufferRef.current?.snapshot();
        pcmCapturedChunksRef.current = preRoll && preRoll.length > 0 ? [preRoll] : [];
        pcmCapturedSamplesRef.current = preRoll ? preRoll.length : 0;
        pcmCapturingRef.current = true;
        return;
      }

      if (typeof MediaRecorder === 'undefined') {
        return;
      }
      if (recorderRef.current && recorderRef.current.state === 'recording') {
        return;
      }

      chunksRef.current = [];
      discardNextStopRef.current = false;

      const mimeType = pickSupportedRecorderMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const shouldDiscard = discardNextStopRef.current;
        discardNextStopRef.current = false;
        const recordedChunks = chunksRef.current;
        chunksRef.current = [];
        const durationMs = pendingDurationMsRef.current;
        pendingDurationMsRef.current = 0;

        if (shouldDiscard || !enabledRef.current || recordedChunks.length === 0) {
          if (enabledRef.current) {
            setVoiceState('listening');
          }
          return;
        }

        const finalMime = recorder.mimeType || mimeType || 'audio/webm';
        const audioBlob = new Blob(recordedChunks, { type: finalMime });
        dispatchAudioBlob(audioBlob, durationMs);
      };

      recorderRef.current = recorder;
      recorder.start(100);
    },
    [dispatchAudioBlob],
  );

  const stopRecorderSegment = useCallback(
    (discard: boolean, durationMs: number) => {
      if (pcmModeActiveRef.current) {
        const capturedChunks = pcmCapturedChunksRef.current;
        const capturedSamples = pcmCapturedSamplesRef.current;
        pcmCapturingRef.current = false;
        pcmCapturedChunksRef.current = [];
        pcmCapturedSamplesRef.current = 0;

        if (discard || !enabledRef.current || capturedSamples <= 0) {
          if (enabledRef.current) {
            setVoiceState('listening');
          }
          return;
        }

        const merged = mergeFloat32Chunks(capturedChunks, capturedSamples);
        const pcm16k = downsampleFloat32(merged, pcmSampleRateRef.current, PCM_TARGET_SAMPLE_RATE);
        const wavBlob = encodePcm16Wav(pcm16k, PCM_TARGET_SAMPLE_RATE);
        dispatchAudioBlob(wavBlob, durationMs);
        return;
      }

      pendingDurationMsRef.current = durationMs;
      discardNextStopRef.current = discard;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Ignore stop race
        }
      }
    },
    [dispatchAudioBlob],
  );

  const enableHandsFree = useCallback(
    async (opts?: { silentOnError?: boolean }) => {
      const silentOnError = opts?.silentOnError ?? false;
      setVoiceError(null);
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        if (!silentOnError) {
          const msg = 'Trình duyệt/WebView hiện tại không hỗ trợ truy cập micro tự động.';
          setVoiceError(msg);
          setVoiceState('error');
        } else {
          setVoiceState('off');
        }
        return;
      }

      cleanupResources();
      const mySetupSeq = ++setupSeqRef.current;
      let localStream: MediaStream | null = null;
      let localAudioCtx: AudioContext | null = null;

      const releaseLocalIfDetached = () => {
        if (localStream && streamRef.current !== localStream) {
          for (const track of localStream.getTracks()) {
            track.stop();
          }
        }
        localStream = null;
        if (localAudioCtx && audioCtxRef.current !== localAudioCtx) {
          void localAudioCtx.close().catch(() => {});
        }
        localAudioCtx = null;
      };

      try {
        const initialRoute = effectiveOutputRouteRef.current;
        const micConstraints = buildMicAudioConstraints(initialRoute);
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints });
        } catch (firstErr) {
          if (
            firstErr &&
            typeof firstErr === 'object' &&
            'name' in firstErr &&
            String((firstErr as { name: unknown }).name) === 'OverconstrainedError'
          ) {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          } else {
            throw firstErr;
          }
        }
        localStream = stream;
        if (mySetupSeq !== setupSeqRef.current) {
          releaseLocalIfDetached();
          return;
        }
        streamRef.current = stream;
        appliedMicRouteRef.current = initialRoute;

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          throw new Error('Không hỗ trợ Web Audio API AudioContext.');
        }

        const audioCtx = new AudioCtx();
        localAudioCtx = audioCtx;
        audioCtxRef.current = audioCtx;

        const armAudioContextWakeup = (ctx: AudioContext) => {
          if (wakeupDetachRef.current) {
            wakeupDetachRef.current();
            wakeupDetachRef.current = null;
          }
          if (ctx.state !== 'suspended' || typeof window === 'undefined') {
            return;
          }
          const detachWakeup = () => {
            if (wakeupDetachRef.current) {
              wakeupDetachRef.current();
              wakeupDetachRef.current = null;
            }
          };
          const onGesture = () => {
            if (ctx.state === 'running') {
              detachWakeup();
              return;
            }
            if (typeof ctx.resume === 'function' && ctx.state === 'suspended') {
              void ctx
                .resume()
                .then(() => {
                  if (audioCtxRef.current === ctx && ctx.state === 'running') {
                    detachWakeup();
                  }
                })
                .catch(() => {});
            }
          };
          window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
          window.addEventListener('keydown', onGesture, { capture: true, passive: true });
          wakeupDetachRef.current = () => {
            window.removeEventListener('pointerdown', onGesture, { capture: true });
            window.removeEventListener('keydown', onGesture, { capture: true });
          };
        };

        armAudioContextWakeup(audioCtx);
        if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
          void audioCtx
            .resume()
            .then(() => {
              if (
                audioCtxRef.current === audioCtx &&
                audioCtx.state === 'running' &&
                wakeupDetachRef.current
              ) {
                wakeupDetachRef.current();
                wakeupDetachRef.current = null;
              }
            })
            .catch(() => {});
        }
        if ('onstatechange' in audioCtx) {
          audioCtx.onstatechange = () => {
            if (audioCtxRef.current !== audioCtx || !enabledRef.current) {
              return;
            }
            if (audioCtx.state === 'running' && wakeupDetachRef.current) {
              wakeupDetachRef.current();
              wakeupDetachRef.current = null;
            } else if (audioCtx.state === 'suspended') {
              if (typeof audioCtx.resume === 'function') {
                void audioCtx.resume().catch(() => {});
              }
              armAudioContextWakeup(audioCtx);
            }
          };
        }

        const audioTrack =
          (typeof stream.getAudioTracks === 'function'
            ? stream.getAudioTracks()[0]
            : stream.getTracks?.()[0]) ?? null;
        setIsTrackMuted(Boolean(audioTrack?.muted));
        if (audioTrack) {
          audioTrack.onmute = () => {
            if (streamRef.current === stream) {
              setIsTrackMuted(true);
            }
          };
          audioTrack.onunmute = () => {
            if (streamRef.current === stream) {
              setIsTrackMuted(false);
            }
          };
          audioTrack.onended = () => {
            if (!enabledRef.current || streamRef.current !== stream) {
              return;
            }
            const nowTs = Date.now();
            trackRestartTimestampsRef.current = trackRestartTimestampsRef.current.filter(
              (ts) => nowTs - ts < TRACK_RESTART_WINDOW_MS,
            );
            if (trackRestartTimestampsRef.current.length >= TRACK_MAX_RESTARTS_PER_WINDOW) {
              enabledRef.current = false;
              setHandsFreeEnabled(false);
              cleanupResources();
              setVoiceError(
                'Micro bị ngắt kết nối liên tục. Vui lòng kiểm tra thiết bị và bấm bật lại micro.',
              );
              setVoiceState('error');
              return;
            }
            trackRestartTimestampsRef.current.push(nowTs);
            if (trackRestartTimerRef.current !== null) {
              window.clearTimeout(trackRestartTimerRef.current);
            }
            trackRestartTimerRef.current = window.setTimeout(() => {
              trackRestartTimerRef.current = null;
              if (enabledRef.current) {
                void enableHandsFreeRef.current?.({ silentOnError: false });
              }
            }, TRACK_RESTART_DEBOUNCE_MS);
          };
        }
        const source = audioCtx.createMediaStreamSource(stream);
        mediaSourceRef.current = source;
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);

        const sampleRate =
          typeof audioCtx.sampleRate === 'number' && audioCtx.sampleRate > 0
            ? audioCtx.sampleRate
            : 0;
        const hasSpectralSupport =
          typeof analyser.getFloatFrequencyData === 'function' && sampleRate > 0;

        const sampleBuffer = new Float32Array(analyser.fftSize);
        const freqBuffer = hasSpectralSupport
          ? new Float32Array(analyser.frequencyBinCount ?? Math.floor(analyser.fftSize / 2))
          : null;

        vadRef.current = new VoiceActivityDetector({
          ...vadConfig,
          confirmFrames: vadConfig?.confirmFrames ?? (hasSpectralSupport ? 3 : 1),
        });
        smartBargeInRef.current.reset();

        pcmModeActiveRef.current = false;
        pcmCapturingRef.current = false;
        pcmCapturedChunksRef.current = [];
        pcmCapturedSamplesRef.current = 0;

        if (sampleRate > 0) {
          const preRollSamples = Math.max(1, Math.round(sampleRate * PCM_PRE_ROLL_SECONDS));
          const maxCaptureSamples = Math.max(
            preRollSamples,
            Math.round(sampleRate * PCM_MAX_CAPTURE_SECONDS),
          );
          const ringBuffer = new PcmRingBuffer(preRollSamples);
          pcmRingBufferRef.current = ringBuffer;
          pcmSampleRateRef.current = sampleRate;

          const pushPcmChunk = (chunk: Float32Array) => {
            if (!enabledRef.current || chunk.length === 0) {
              return;
            }
            ringBuffer.push(chunk);
            if (pcmCapturingRef.current && pcmCapturedSamplesRef.current < maxCaptureSamples) {
              pcmCapturedChunksRef.current.push(chunk);
              pcmCapturedSamplesRef.current += chunk.length;
            }
          };

          const hasWorklet =
            Boolean(audioCtx.audioWorklet) &&
            typeof audioCtx.audioWorklet.addModule === 'function' &&
            typeof AudioWorkletNode !== 'undefined';

          if (hasWorklet) {
            try {
              await audioCtx.audioWorklet.addModule('/pcm-capture-worklet.js');
              if (mySetupSeq !== setupSeqRef.current || audioCtxRef.current !== audioCtx) {
                releaseLocalIfDetached();
                return;
              }
              const workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-worklet');
              workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
                if (event.data instanceof Float32Array) {
                  pushPcmChunk(event.data);
                }
              };
              source.connect(workletNode);
              if (typeof audioCtx.createGain === 'function' && audioCtx.destination) {
                const silentGain = audioCtx.createGain();
                silentGain.gain.value = 0;
                workletNode.connect(silentGain);
                silentGain.connect(audioCtx.destination);
                silentGainRef.current = silentGain;
              }
              workletNodeRef.current = workletNode;
              pcmModeActiveRef.current = true;
            } catch {
              // Fall back cleanly to ScriptProcessorNode or MediaRecorder
            }
          }

          if (mySetupSeq !== setupSeqRef.current || audioCtxRef.current !== audioCtx) {
            releaseLocalIfDetached();
            return;
          }

          if (
            !pcmModeActiveRef.current &&
            typeof audioCtx.createScriptProcessor === 'function' &&
            typeof audioCtx.createGain === 'function' &&
            audioCtx.destination
          ) {
            try {
              const processor = audioCtx.createScriptProcessor(2048, 1, 1);
              const silentGain = audioCtx.createGain();
              silentGain.gain.value = 0;
              processor.onaudioprocess = (event: AudioProcessingEvent) => {
                const channel = event.inputBuffer.getChannelData(0);
                if (channel && channel.length > 0) {
                  pushPcmChunk(new Float32Array(channel));
                }
              };
              source.connect(processor);
              processor.connect(silentGain);
              silentGain.connect(audioCtx.destination);
              scriptProcessorRef.current = processor;
              silentGainRef.current = silentGain;
              pcmModeActiveRef.current = true;
            } catch {
              pcmModeActiveRef.current = false;
            }
          }
        }

        if (mySetupSeq !== setupSeqRef.current) {
          releaseLocalIfDetached();
          return;
        }

        enabledRef.current = true;
        setHandsFreeEnabled(true);
        setVoiceState('listening');
        if (trackStabilityTimerRef.current !== null) {
          window.clearTimeout(trackStabilityTimerRef.current);
        }
        trackStabilityTimerRef.current = window.setTimeout(() => {
          trackStabilityTimerRef.current = null;
          if (enabledRef.current && streamRef.current === stream) {
            trackRestartTimestampsRef.current = [];
          }
        }, TRACK_STABILITY_RESET_MS);

        const readFrameMetrics = (): { rms: number; spectral?: SpectralFrameFeatures } => {
          analyser.getFloatTimeDomainData(sampleBuffer);
          const rms = computeRms(sampleBuffer);
          setMicLevel(Math.min(1, rms * 8));
          let spectral: SpectralFrameFeatures | undefined;
          if (hasSpectralSupport && freqBuffer) {
            analyser.getFloatFrequencyData(freqBuffer);
            spectral = computeSpectralFeatures(freqBuffer, sampleRate, analyser.fftSize);
          }
          return { rms, spectral };
        };

        pollTimerRef.current = window.setInterval(() => {
          if (!enabledRef.current) {
            return;
          }
          const now = Date.now();
          const withinRelease =
            effectiveOutputRouteRef.current === 'speaker' &&
            lastSpeakingEndedMsRef.current > 0 &&
            now - lastSpeakingEndedMsRef.current < echoGuardReleaseMsRef.current;

          // Priority 1: Active user speech capture (including immediately after hard_barge_in).
          if (vadRef.current.isSpeaking) {
            if (
              !smartBargeInEnabledRef.current &&
              echoGuardEnabledRef.current &&
              (isSpeakingAudioRef.current || withinRelease)
            ) {
              setMicLevel(0);
              setEarlySpeechCandidate(false);
              setUserSpeechActive(false);
              pcmRingBufferRef.current?.clear();
              stopRecorderSegment(true, 0);
              vadRef.current.reset();
              setVoiceState('listening');
              return;
            }

            setEarlySpeechCandidate(false);
            const { rms, spectral } = readFrameMetrics();
            const step = vadRef.current.processFrame(rms, now, 1.0, spectral);
            if (step.transition === 'speech_end' || step.transition === 'max_duration_reached') {
              setUserSpeechActive(false);
              stopRecorderSegment(false, step.durationMs);
            } else if (step.transition === 'speech_discarded') {
              setUserSpeechActive(false);
              stopRecorderSegment(true, 0);
              setVoiceState('listening');
            }
            return;
          }

          // Priority 2: Assistant TTS is currently speaking (2-stage Smart Barge-In or legacy guard).
          if (isSpeakingAudioRef.current) {
            if (smartBargeInEnabledRef.current) {
              const { rms, spectral } = readFrameMetrics();
              const rawBaseStart = vadRef.current.getBaseStartThreshold();
              const bargeInBaseStart =
                isMusicPlayingRef.current && effectiveOutputRouteRef.current === 'speaker'
                  ? Math.min(SPEAKER_BARGE_IN_BASE_START_CAP_WITH_MUSIC, rawBaseStart)
                  : rawBaseStart;
              const bargeStep = smartBargeInRef.current.processFrame(
                rms,
                now,
                bargeInBaseStart,
                effectiveOutputRouteRef.current,
                spectral,
              );
              if (bargeStep.transition === 'soft_duck_start') {
                setTtsSoftDucked(true);
                if (isMusicPlayingRef.current) {
                  setEarlySpeechCandidate(true);
                }
              } else if (bargeStep.transition === 'soft_duck_cancel') {
                setTtsSoftDucked(false);
                setEarlySpeechCandidate(false);
              } else if (bargeStep.transition === 'hard_barge_in') {
                setTtsSoftDucked(false);
                smartBargeInRef.current.reset();
                bargeInSuppressReleaseRef.current = true;
                lastSpeakingEndedMsRef.current = 0;
                utteranceSeqRef.current += 1;
                isTranscribingRef.current = false;
                // Keep exact event order: soft_duck:false -> mic_active:true -> barge_in
                // and clear earlySpeechCandidate AFTER userSpeechActive so music stays at 18%.
                setUserSpeechActive(true);
                setEarlySpeechCandidate(false);
                onBargeInRef.current();
                vadRef.current.forceSpeechStart(bargeStep.startedAtMs, now);
                if (isMusicPlayingRef.current && effectiveOutputRouteRef.current === 'speaker') {
                  vadRef.current.scaleNoiseFloor(0.35);
                }
                setVoiceState('hearing_speech');
                startRecorderSegment(stream);
              }
              return;
            }

            smartBargeInRef.current.reset();
            setTtsSoftDucked(false);
            setEarlySpeechCandidate(false);
            if (echoGuardEnabledRef.current) {
              setMicLevel(0);
              setUserSpeechActive(false);
              pcmRingBufferRef.current?.clear();
              vadRef.current.reset();
              return;
            }
          } else {
            // Assistant is not speaking: clear any residual Smart Barge-In soft duck.
            smartBargeInRef.current.reset();
            setTtsSoftDucked(false);

            if (
              effectiveOutputRouteRef.current === 'speaker' &&
              (echoGuardEnabledRef.current || smartBargeInEnabledRef.current) &&
              withinRelease
            ) {
              setMicLevel(0);
              setEarlySpeechCandidate(false);
              setUserSpeechActive(false);
              pcmRingBufferRef.current?.clear();
              vadRef.current.reset();
              return;
            }
          }

          // Priority 3: Standard Adaptive Spectral VAD listening.
          const { rms, spectral } = readFrameMetrics();
          let activeMultiplier = 1.0;
          if (
            isSpeakingAudioRef.current &&
            !echoGuardEnabledRef.current &&
            !smartBargeInEnabledRef.current
          ) {
            activeMultiplier = bargeInMultiplierRef.current;
          } else if (
            isMusicPlayingRef.current &&
            effectiveOutputRouteRef.current === 'speaker'
          ) {
            activeMultiplier = MUSIC_START_THRESHOLD_MULTIPLIER;
          }

          const step = vadRef.current.processFrame(rms, now, activeMultiplier, spectral);
          if (step.transition === 'speech_start') {
            utteranceSeqRef.current += 1;
            isTranscribingRef.current = false;
            // Enable userSpeechActive BEFORE clearing earlySpeechCandidate so music stays at 18%.
            setUserSpeechActive(true);
            setEarlySpeechCandidate(false);
            if (isMusicPlayingRef.current && effectiveOutputRouteRef.current === 'speaker') {
              vadRef.current.scaleNoiseFloor(0.35);
            }
            // Only cancel active playback here when assistant audio is actively playing (legacy non-guard barge-in).
            // Never prematurely cancel an in-flight thinking/transcribing turn on ambient noise; backend cancels
            // older turns only once the new audio produces a real non-empty transcript.
            if (isSpeakingAudioRef.current) {
              onBargeInRef.current();
            }
            setVoiceState('hearing_speech');
            startRecorderSegment(stream);
          } else if (
            step.transition === 'speech_end' ||
            step.transition === 'max_duration_reached'
          ) {
            setEarlySpeechCandidate(false);
            setUserSpeechActive(false);
            stopRecorderSegment(false, step.durationMs);
          } else if (step.transition === 'speech_discarded') {
            setEarlySpeechCandidate(false);
            setUserSpeechActive(false);
            stopRecorderSegment(true, 0);
            setVoiceState('listening');
          } else {
            setEarlySpeechCandidate(isMusicPlayingRef.current && vadRef.current.isCandidatePending);
          }
        }, 50);
      } catch (err) {
        if (mySetupSeq !== setupSeqRef.current) {
          releaseLocalIfDetached();
          return;
        }
        cleanupResources();
        enabledRef.current = false;
        setHandsFreeEnabled(false);
        if (silentOnError) {
          setVoiceState('off');
          setVoiceError(null);
        } else {
          setVoiceState('error');
          setVoiceError(mapMicErrorMessage(err));
        }
      }
    },
    [
      cleanupResources,
      setEarlySpeechCandidate,
      setTtsSoftDucked,
      setUserSpeechActive,
      startRecorderSegment,
      stopRecorderSegment,
      vadConfig,
    ],
  );
  enableHandsFreeRef.current = enableHandsFree;

  useEffect(() => {
    if (
      !handsFreeEnabled ||
      !enabledRef.current ||
      !streamRef.current ||
      appliedMicRouteRef.current === effectiveOutputRoute
    ) {
      return;
    }
    const audioTrack =
      (typeof streamRef.current.getAudioTracks === 'function'
        ? streamRef.current.getAudioTracks()[0]
        : streamRef.current.getTracks?.()[0]) ?? null;
    appliedMicRouteRef.current = effectiveOutputRoute;
    if (audioTrack && typeof audioTrack.applyConstraints === 'function') {
      void Promise.resolve(
        audioTrack.applyConstraints(buildMicAudioConstraints(effectiveOutputRoute)),
      ).catch(() => {
        // Non-fatal: keep existing stream if driver/WebView rejects dynamic constraints
      });
    }
  }, [effectiveOutputRoute, handsFreeEnabled]);

  useEffect(() => {
    if (!autoStart || !autoStartReady || hasAutoStartedRef.current) {
      return;
    }
    hasAutoStartedRef.current = true;
    void enableHandsFree({ silentOnError: true });
  }, [autoStart, autoStartReady, enableHandsFree]);

  const toggleHandsFree = useCallback(async () => {
    if (enabledRef.current) {
      disableHandsFree();
      return;
    }
    await enableHandsFree();
  }, [disableHandsFree, enableHandsFree]);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
    if (!enabledRef.current) {
      setVoiceState('off');
    }
  }, []);

  useEffect(() => {
    return () => {
      enabledRef.current = false;
      cleanupResources();
    };
  }, [cleanupResources]);

  return {
    handsFreeEnabled,
    isTrackMuted,
    voiceState,
    micLevel,
    voiceError,
    toggleHandsFree,
    disableHandsFree,
    clearVoiceError,
  };
}
