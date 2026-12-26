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
import * as tauriBridge from '../lib/tauriBridge';
import type { SidecarConnectionInfo, VoicePipelineState } from '../lib/types';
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
const MUSIC_START_THRESHOLD_MULTIPLIER = 1.2;
const TRACK_RESTART_DEBOUNCE_MS = 350;
const TRACK_RESTART_WINDOW_MS = 10_000;
const TRACK_MAX_RESTARTS_PER_WINDOW = 2;
const TRACK_STABILITY_RESET_MS = 5_000;
const VOICE_STREAM_AUTH_TIMEOUT_MS = 3_000;

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = window.atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function canUseNativeVoiceBridge(
  conn: SidecarConnectionInfo | null | undefined,
): conn is SidecarConnectionInfo {
  if (conn == null) {
    return false;
  }
  try {
    return (
      typeof tauriBridge.isTauriRuntime === 'function' &&
      tauriBridge.isTauriRuntime() &&
      typeof tauriBridge.startNativeVoiceCapture === 'function' &&
      typeof tauriBridge.listenNativeVoiceFrame === 'function'
    );
  } catch {
    return false;
  }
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
  sidecarConnection?: SidecarConnectionInfo | null;
  onBargeIn: () => void;
  onUtteranceReady: (
    audioBlob: Blob,
    durationMs: number,
    options?: { vadPreverified?: boolean },
  ) => Promise<void>;
  onUserSpeechActiveChange?: (active: boolean) => void;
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
    sidecarConnection = null,
    onBargeIn,
    onUtteranceReady,
    onUserSpeechActiveChange,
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
  const ttsSoftDuckedRef = useRef(false);
  const onBargeInRef = useRef(onBargeIn);
  const onUtteranceReadyRef = useRef(onUtteranceReady);
  const onUserSpeechActiveChangeRef = useRef(onUserSpeechActiveChange);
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
  onTtsSoftDuckChangeRef.current = onTtsSoftDuckChange;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const nativeModeActiveRef = useRef(false);
  const nativeUnlistenRef = useRef<(() => void) | null>(null);
  const voiceStreamWsRef = useRef<WebSocket | null>(null);
  const sidecarConnectionRef = useRef<SidecarConnectionInfo | null>(sidecarConnection);
  sidecarConnectionRef.current = sidecarConnection;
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

  const setTtsSoftDucked = useCallback((ducked: boolean) => {
    if (ttsSoftDuckedRef.current === ducked) {
      return;
    }
    ttsSoftDuckedRef.current = ducked;
    onTtsSoftDuckChangeRef.current?.(ducked);
  }, []);

  const dispatchAudioBlob = useCallback(
    (audioBlob: Blob, durationMs: number, vadPreverified = false) => {
      if (!enabledRef.current || audioBlob.size === 0) {
        if (enabledRef.current) {
          setVoiceState('listening');
        }
        return;
      }

      const utteranceSeq = ++utteranceSeqRef.current;
      isTranscribingRef.current = true;
      setVoiceState('transcribing');
      const callPromise = vadPreverified
        ? onUtteranceReadyRef.current(audioBlob, durationMs, { vadPreverified: true })
        : onUtteranceReadyRef.current(audioBlob, durationMs);
      void callPromise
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
    },
    [],
  );

  const cleanupResources = useCallback(() => {
    setupSeqRef.current += 1;
    smartBargeInRef.current.reset();
    bargeInSuppressReleaseRef.current = false;
    setTtsSoftDucked(false);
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

    if (nativeUnlistenRef.current) {
      try {
        nativeUnlistenRef.current();
      } catch {
        // Ignore unlisten teardown errors
      }
      nativeUnlistenRef.current = null;
    }
    if (voiceStreamWsRef.current) {
      const ws = voiceStreamWsRef.current;
      voiceStreamWsRef.current = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore socket close errors during teardown
      }
    }
    if (nativeModeActiveRef.current) {
      nativeModeActiveRef.current = false;
      try {
        if (typeof tauriBridge.stopNativeVoiceCapture === 'function') {
          void tauriBridge.stopNativeVoiceCapture().catch(() => {});
        }
      } catch {
        // Ignore missing optional mock export
      }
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
  }, [setTtsSoftDucked, setUserSpeechActive]);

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

  const sendVoiceStreamConfig = useCallback((ws: WebSocket | null) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      ws.send(
        JSON.stringify({
          type: 'config',
          is_speaking_audio: isSpeakingAudioRef.current,
          is_music_playing: isMusicPlayingRef.current,
          effective_output_route: effectiveOutputRouteRef.current,
          smart_barge_in_enabled: smartBargeInEnabledRef.current,
        }),
      );
    } catch {
      // Ignore transient WS send errors
    }
  }, []);

  const tryStartNativeVoiceMode = useCallback(
    async (mySetupSeq: number): Promise<boolean> => {
      const conn = sidecarConnectionRef.current;
      if (!canUseNativeVoiceBridge(conn) || typeof WebSocket === 'undefined') {
        return false;
      }

      const wsUrl = `ws://${conn.host}:${conn.port}/api/v1/ws/voice-stream`;
      let localWs: WebSocket | null = null;
      let localUnlisten: (() => void) | null = null;
      let captureStarted = false;

      const teardownAttempt = () => {
        if (localUnlisten) {
          try {
            localUnlisten();
          } catch {
            // Ignore unlisten error
          }
          localUnlisten = null;
        }
        if (localWs) {
          localWs.onopen = null;
          localWs.onmessage = null;
          localWs.onerror = null;
          localWs.onclose = null;
          try {
            localWs.close();
          } catch {
            // Ignore close error
          }
          localWs = null;
        }
        if (captureStarted && typeof tauriBridge.stopNativeVoiceCapture === 'function') {
          captureStarted = false;
          void tauriBridge.stopNativeVoiceCapture().catch(() => {});
        }
      };

      try {
        const ws = await new Promise<WebSocket>((resolve, reject) => {
          const socket = new WebSocket(wsUrl);
          localWs = socket;
          let settled = false;
          const timer = window.setTimeout(() => {
            if (settled) {
              return;
            }
            settled = true;
            reject(new Error('Voice stream auth timeout'));
          }, VOICE_STREAM_AUTH_TIMEOUT_MS);

          const fail = (err: unknown) => {
            if (settled) {
              return;
            }
            settled = true;
            window.clearTimeout(timer);
            reject(err instanceof Error ? err : new Error('Voice stream connection failed'));
          };

          socket.onopen = () => {
            try {
              socket.send(JSON.stringify({ type: 'auth', token: conn.sessionToken }));
            } catch (err) {
              fail(err);
            }
          };

          socket.onmessage = (event: MessageEvent<unknown>) => {
            if (settled || typeof event.data !== 'string') {
              return;
            }
            try {
              const parsed = JSON.parse(event.data) as { type?: string };
              if (parsed.type === 'voice_stream.ready') {
                settled = true;
                window.clearTimeout(timer);
                resolve(socket);
              }
            } catch {
              // Ignore malformed pre-ready frame
            }
          };

          socket.onerror = () => fail(new Error('Voice stream WebSocket error'));
          socket.onclose = () => fail(new Error('Voice stream WebSocket closed before ready'));
        });

        if (mySetupSeq !== setupSeqRef.current) {
          teardownAttempt();
          return false;
        }

        voiceStreamWsRef.current = ws;
        sendVoiceStreamConfig(ws);

        ws.onmessage = (event: MessageEvent<unknown>) => {
          if (!enabledRef.current || voiceStreamWsRef.current !== ws) {
            return;
          }
          if (typeof event.data !== 'string') {
            return;
          }
          let msg: {
            type?: string;
            wav_b64?: string;
            duration_ms?: number;
          };
          try {
            msg = JSON.parse(event.data) as typeof msg;
          } catch {
            return;
          }

          switch (msg.type) {
            case 'soft_duck_start':
              setTtsSoftDucked(true);
              break;
            case 'soft_duck_cancel':
              setTtsSoftDucked(false);
              break;
            case 'hard_barge_in':
              setTtsSoftDucked(false);
              // Duck speaker music BEFORE cancelling TTS to prevent 28% -> 100% -> 18% pop.
              setUserSpeechActive(true);
              onBargeInRef.current();
              utteranceSeqRef.current += 1;
              isTranscribingRef.current = false;
              setVoiceState('hearing_speech');
              break;
            case 'speech_start':
              utteranceSeqRef.current += 1;
              isTranscribingRef.current = false;
              setUserSpeechActive(true);
              setVoiceState('hearing_speech');
              break;
            case 'speech_discarded':
              setUserSpeechActive(false);
              setVoiceState('listening');
              break;
            case 'utterance_ready': {
              setUserSpeechActive(false);
              if (typeof msg.wav_b64 === 'string' && msg.wav_b64.length > 0) {
                const wavBytes = decodeBase64ToBytes(msg.wav_b64);
                const copy = new Uint8Array(wavBytes.byteLength);
                copy.set(wavBytes);
                const wavBlob = new Blob([copy.buffer], { type: 'audio/wav' });
                dispatchAudioBlob(
                  wavBlob,
                  typeof msg.duration_ms === 'number' ? msg.duration_ms : 0,
                  true,
                );
              } else {
                setVoiceState('listening');
              }
              break;
            }
            default:
              break;
          }
        };

        ws.onclose = () => {
          if (voiceStreamWsRef.current !== ws) {
            return;
          }
          voiceStreamWsRef.current = null;
          if (!enabledRef.current) {
            return;
          }
          setUserSpeechActive(false);
          setTtsSoftDucked(false);
          const nowTs = Date.now();
          trackRestartTimestampsRef.current = trackRestartTimestampsRef.current.filter(
            (ts) => nowTs - ts < TRACK_RESTART_WINDOW_MS,
          );
          if (trackRestartTimestampsRef.current.length >= TRACK_MAX_RESTARTS_PER_WINDOW) {
            enabledRef.current = false;
            setHandsFreeEnabled(false);
            cleanupResources();
            setVoiceError(
              'Kết nối thu âm native bị ngắt liên tục. Vui lòng kiểm tra thiết bị và bật lại micro.',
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

        const unlisten = await tauriBridge.listenNativeVoiceFrame((frame) => {
          if (!enabledRef.current || voiceStreamWsRef.current !== ws) {
            return;
          }
          setMicLevel(Math.min(1, Math.max(0, frame.rms) * 6));
          const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
          if (ws.readyState === WebSocket.OPEN && buffered < 65_536 && frame.pcm16B64) {
            try {
              ws.send(decodeBase64ToBytes(frame.pcm16B64));
            } catch {
              // Ignore transient frame encode/send errors
            }
          }
        });
        localUnlisten = unlisten;

        if (mySetupSeq !== setupSeqRef.current) {
          teardownAttempt();
          return false;
        }
        nativeUnlistenRef.current = unlisten;

        const aecEnabled = effectiveOutputRouteRef.current !== 'headphone';
        const status = await tauriBridge.startNativeVoiceCapture(aecEnabled);
        if (!status.supported) {
          nativeUnlistenRef.current = null;
          voiceStreamWsRef.current = null;
          teardownAttempt();
          return false;
        }
        captureStarted = true;

        if (mySetupSeq !== setupSeqRef.current) {
          nativeUnlistenRef.current = null;
          voiceStreamWsRef.current = null;
          teardownAttempt();
          return false;
        }

        nativeModeActiveRef.current = true;
        enabledRef.current = true;
        const latestAecEnabled = effectiveOutputRouteRef.current !== 'headphone';
        if (latestAecEnabled !== aecEnabled) {
          try {
            if (typeof tauriBridge.setNativeVoiceAecEnabled === 'function') {
              void tauriBridge.setNativeVoiceAecEnabled(latestAecEnabled).catch(() => {});
            }
          } catch {
            // Ignore missing optional mock export
          }
        }
        sendVoiceStreamConfig(ws);
        setHandsFreeEnabled(true);
        setIsTrackMuted(false);
        setVoiceState('listening');
        if (trackStabilityTimerRef.current !== null) {
          window.clearTimeout(trackStabilityTimerRef.current);
        }
        trackStabilityTimerRef.current = window.setTimeout(() => {
          trackStabilityTimerRef.current = null;
          if (enabledRef.current && nativeModeActiveRef.current) {
            trackRestartTimestampsRef.current = [];
          }
        }, TRACK_STABILITY_RESET_MS);
        return true;
      } catch {
        if (voiceStreamWsRef.current === localWs) {
          voiceStreamWsRef.current = null;
        }
        if (nativeUnlistenRef.current === localUnlisten) {
          nativeUnlistenRef.current = null;
        }
        teardownAttempt();
        return false;
      }
    },
    [
      cleanupResources,
      dispatchAudioBlob,
      sendVoiceStreamConfig,
      setTtsSoftDucked,
      setUserSpeechActive,
    ],
  );

  const enableHandsFree = useCallback(
    async (opts?: { silentOnError?: boolean }) => {
      const silentOnError = opts?.silentOnError ?? false;
      setVoiceError(null);
      cleanupResources();
      const mySetupSeq = ++setupSeqRef.current;

      if (canUseNativeVoiceBridge(sidecarConnectionRef.current)) {
        const startedNative = await tryStartNativeVoiceMode(mySetupSeq);
        if (startedNative || mySetupSeq !== setupSeqRef.current) {
          return;
        }
      }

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
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        localStream = stream;
        if (mySetupSeq !== setupSeqRef.current) {
          releaseLocalIfDetached();
          return;
        }
        streamRef.current = stream;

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
              setUserSpeechActive(false);
              pcmRingBufferRef.current?.clear();
              stopRecorderSegment(true, 0);
              vadRef.current.reset();
              setVoiceState('listening');
              return;
            }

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
              const bargeStep = smartBargeInRef.current.processFrame(
                rms,
                now,
                vadRef.current.getBaseStartThreshold(),
                effectiveOutputRouteRef.current,
                spectral,
              );
              if (bargeStep.transition === 'soft_duck_start') {
                setTtsSoftDucked(true);
              } else if (bargeStep.transition === 'soft_duck_cancel') {
                setTtsSoftDucked(false);
              } else if (bargeStep.transition === 'hard_barge_in') {
                setTtsSoftDucked(false);
                smartBargeInRef.current.reset();
                bargeInSuppressReleaseRef.current = true;
                lastSpeakingEndedMsRef.current = 0;
                utteranceSeqRef.current += 1;
                isTranscribingRef.current = false;
                // Duck speaker music BEFORE cancelling TTS so music transitions 28% -> 18% without popping to 100%.
                setUserSpeechActive(true);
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
            setUserSpeechActive(true);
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
            setUserSpeechActive(false);
            stopRecorderSegment(false, step.durationMs);
          } else if (step.transition === 'speech_discarded') {
            setUserSpeechActive(false);
            stopRecorderSegment(true, 0);
            setVoiceState('listening');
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
      setTtsSoftDucked,
      setUserSpeechActive,
      startRecorderSegment,
      stopRecorderSegment,
      tryStartNativeVoiceMode,
      vadConfig,
    ],
  );
  enableHandsFreeRef.current = enableHandsFree;

  useEffect(() => {
    if (!nativeModeActiveRef.current) {
      return;
    }
    sendVoiceStreamConfig(voiceStreamWsRef.current);
  }, [
    isSpeakingAudio,
    isMusicPlaying,
    effectiveOutputRoute,
    smartBargeInEnabled,
    sendVoiceStreamConfig,
  ]);

  useEffect(() => {
    if (!nativeModeActiveRef.current) {
      return;
    }
    try {
      if (typeof tauriBridge.setNativeVoiceAecEnabled === 'function') {
        void tauriBridge
          .setNativeVoiceAecEnabled(effectiveOutputRoute !== 'headphone')
          .catch(() => {});
      }
    } catch {
      // Ignore missing optional mock export
    }
  }, [effectiveOutputRoute]);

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
