import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoicePipelineState } from '../lib/types';
import { computeRms, type VadConfig, VoiceActivityDetector } from '../lib/voiceVad';

export interface UseHandsFreeVoiceOptions {
  isSpeakingAudio: boolean;
  isThinking: boolean;
  echoGuardEnabled?: boolean;
  autoStart?: boolean;
  autoStartReady?: boolean;
  bargeInThresholdMultiplier?: number;
  echoGuardReleaseMs?: number;
  vadConfig?: VadConfig;
  onBargeIn: () => void;
  onUtteranceReady: (audioBlob: Blob, durationMs: number) => Promise<void>;
}

export interface UseHandsFreeVoiceResult {
  handsFreeEnabled: boolean;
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

export function useHandsFreeVoice(
  options: UseHandsFreeVoiceOptions,
): UseHandsFreeVoiceResult {
  const {
    isSpeakingAudio,
    isThinking,
    echoGuardEnabled = true,
    autoStart = false,
    autoStartReady = false,
    bargeInThresholdMultiplier = 2.2,
    echoGuardReleaseMs = 250,
    vadConfig,
    onBargeIn,
    onUtteranceReady,
  } = options;

  const [handsFreeEnabled, setHandsFreeEnabled] = useState(false);
  const [voiceState, setVoiceState] = useState<VoicePipelineState>('off');
  const [micLevel, setMicLevel] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const enabledRef = useRef(false);
  const hasAutoStartedRef = useRef(false);
  const isAssistantBusyRef = useRef(false);
  const isSpeakingAudioRef = useRef(false);
  const echoGuardEnabledRef = useRef(echoGuardEnabled);
  const bargeInMultiplierRef = useRef(2.2);
  const echoGuardReleaseMsRef = useRef(250);
  const lastSpeakingEndedMsRef = useRef(0);
  const prevSpeakingAudioRef = useRef(false);
  const isTranscribingRef = useRef(false);
  const utteranceSeqRef = useRef(0);
  const onBargeInRef = useRef(onBargeIn);
  const onUtteranceReadyRef = useRef(onUtteranceReady);

  if (prevSpeakingAudioRef.current && !isSpeakingAudio) {
    lastSpeakingEndedMsRef.current = Date.now();
  }
  prevSpeakingAudioRef.current = isSpeakingAudio;

  isSpeakingAudioRef.current = isSpeakingAudio;
  echoGuardEnabledRef.current = echoGuardEnabled;
  bargeInMultiplierRef.current = bargeInThresholdMultiplier;
  echoGuardReleaseMsRef.current = echoGuardReleaseMs;
  isAssistantBusyRef.current = isSpeakingAudio || isThinking || isTranscribingRef.current;
  onBargeInRef.current = onBargeIn;
  onUtteranceReadyRef.current = onUtteranceReady;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardNextStopRef = useRef(false);
  const pendingDurationMsRef = useRef(0);
  const vadRef = useRef<VoiceActivityDetector>(new VoiceActivityDetector(vadConfig));

  const cleanupResources = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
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
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    vadRef.current.reset();
    isTranscribingRef.current = false;
    utteranceSeqRef.current += 1;
    setMicLevel(0);
  }, []);

  const disableHandsFree = useCallback(() => {
    enabledRef.current = false;
    setHandsFreeEnabled(false);
    cleanupResources();
    setVoiceState('off');
  }, [cleanupResources]);

  const startRecorderSegment = useCallback((stream: MediaStream) => {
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
      if (audioBlob.size === 0) {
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
    };

    recorderRef.current = recorder;
    recorder.start(100);
  }, []);

  const stopRecorderSegment = useCallback((discard: boolean, durationMs: number) => {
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
  }, []);

  const enableHandsFree = useCallback(async (opts?: { silentOnError?: boolean }) => {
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

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Không hỗ trợ Web Audio API AudioContext.');
      }

      const audioCtx = new AudioCtx();
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);

      const sampleBuffer = new Float32Array(analyser.fftSize);
      vadRef.current = new VoiceActivityDetector(vadConfig);

      enabledRef.current = true;
      setHandsFreeEnabled(true);
      setVoiceState('listening');

      pollTimerRef.current = window.setInterval(() => {
        if (!enabledRef.current) {
          return;
        }
        const now = Date.now();
        if (echoGuardEnabledRef.current) {
          const withinRelease =
            lastSpeakingEndedMsRef.current > 0 &&
            now - lastSpeakingEndedMsRef.current < echoGuardReleaseMsRef.current;
          if (isSpeakingAudioRef.current || withinRelease) {
            setMicLevel(0);
            if (vadRef.current.isSpeaking) {
              stopRecorderSegment(true, 0);
              vadRef.current.reset();
              setVoiceState('listening');
            } else {
              vadRef.current.reset();
            }
            return;
          }
        }

        analyser.getFloatTimeDomainData(sampleBuffer);
        const rms = computeRms(sampleBuffer);
        const normalizedLevel = Math.min(1, rms * 8);
        setMicLevel(normalizedLevel);

        const activeMultiplier =
          isSpeakingAudioRef.current && !echoGuardEnabledRef.current
            ? bargeInMultiplierRef.current
            : 1.0;
        const step = vadRef.current.processFrame(rms, now, activeMultiplier);
        if (step.transition === 'speech_start') {
          const wasBusy =
            isAssistantBusyRef.current || isTranscribingRef.current;
          utteranceSeqRef.current += 1;
          isTranscribingRef.current = false;
          if (wasBusy) {
            onBargeInRef.current();
          }
          setVoiceState('hearing_speech');
          startRecorderSegment(stream);
        } else if (
          step.transition === 'speech_end' ||
          step.transition === 'max_duration_reached'
        ) {
          stopRecorderSegment(false, step.durationMs);
        } else if (step.transition === 'speech_discarded') {
          stopRecorderSegment(true, 0);
          setVoiceState('listening');
        }
      }, 50);
    } catch (err) {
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
  }, [cleanupResources, startRecorderSegment, stopRecorderSegment, vadConfig]);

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
    voiceState,
    micLevel,
    voiceError,
    toggleHandsFree,
    disableHandsFree,
    clearVoiceError,
  };
}
