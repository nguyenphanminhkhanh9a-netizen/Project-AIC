use serde::{Deserialize, Serialize};
use sonora::config::{
    AdaptiveDigital, EchoCanceller, EchoCanceller3Config, FixedDigital, GainController2,
    HighPassFilter, NoiseSuppression, NoiseSuppressionLevel, TransparentModeType,
};
use sonora::{AudioProcessing, Config, StreamConfig};

pub const NATIVE_VOICE_SAMPLE_RATE: u32 = 16_000;
pub const NATIVE_VOICE_APM_FRAME_SAMPLES: usize = 160; // 10 ms @ 16 kHz
pub const NATIVE_VOICE_EMIT_FRAME_SAMPLES: usize = 512; // 32 ms @ 16 kHz (Silero VAD v5)
pub const NATIVE_VOICE_MAX_RENDER_FIFO_SAMPLES: usize = 640; // 40 ms drift cap
pub const NATIVE_VOICE_MAX_MIC_FIFO_SAMPLES: usize = 8_000; // 500 ms post-sleep cap

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeVoiceStatus {
    pub supported: bool,
    pub running: bool,
    pub aec_enabled: bool,
    pub loopback_active: bool,
    pub sample_rate: u32,
    pub frame_samples: usize,
    pub capture_device_name: Option<String>,
    pub error_message: Option<String>,
}

impl NativeVoiceStatus {
    pub fn unsupported() -> Self {
        Self {
            supported: false,
            running: false,
            aec_enabled: false,
            loopback_active: false,
            sample_rate: NATIVE_VOICE_SAMPLE_RATE,
            frame_samples: NATIVE_VOICE_EMIT_FRAME_SAMPLES,
            capture_device_name: None,
            error_message: Some(
                "Thu âm Native WASAPI + AEC3 chỉ được hỗ trợ trên Windows.".to_string(),
            ),
        }
    }

    pub fn idle(supported: bool, aec_enabled: bool) -> Self {
        Self {
            supported,
            running: false,
            aec_enabled,
            loopback_active: false,
            sample_rate: NATIVE_VOICE_SAMPLE_RATE,
            frame_samples: NATIVE_VOICE_EMIT_FRAME_SAMPLES,
            capture_device_name: None,
            error_message: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVoiceFramePayload {
    pub seq: u64,
    pub pcm16_b64: String,
    pub rms: f32,
    pub aec_active: bool,
    pub loopback_active: bool,
}

/// Pure RFC 4648 standard Base64 encoder with `=` padding (zero external crate).
pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if bytes.is_empty() {
        return String::new();
    }
    let out_len = bytes.len().div_ceil(3) * 4;
    let mut out = String::with_capacity(out_len);
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | (bytes[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    match bytes.len() - i {
        1 => {
            let n = (bytes[i] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasapiSampleFormat {
    IeeeFloat32,
    Pcm16,
    Pcm24,
    Pcm32,
}

impl WasapiSampleFormat {
    pub fn bytes_per_sample(self) -> usize {
        match self {
            Self::IeeeFloat32 => 4,
            Self::Pcm16 => 2,
            Self::Pcm24 => 3,
            Self::Pcm32 => 4,
        }
    }
}

/// Decodes interleaved WASAPI PCM/float samples into clamped mono `f32` in `[-1.0, 1.0]`.
/// When `is_silent` is true, returns `frames` zeroes without touching `raw`.
pub fn decode_wasapi_samples_to_mono(
    raw: &[u8],
    format: WasapiSampleFormat,
    channels: usize,
    frames: usize,
    is_silent: bool,
) -> Vec<f32> {
    if frames == 0 || channels == 0 || channels > 8 {
        return Vec::new();
    }
    if is_silent {
        return vec![0.0; frames];
    }
    let bps = format.bytes_per_sample();
    let frame_bytes = channels.saturating_mul(bps);
    if frame_bytes == 0 {
        return Vec::new();
    }
    let available_frames = frames.min(raw.len() / frame_bytes);
    let mut out = Vec::with_capacity(available_frames);
    let inv_ch = 1.0 / (channels as f32);

    for f in 0..available_frames {
        let base = f * frame_bytes;
        let mut sum = 0.0f32;
        for c in 0..channels {
            let off = base + c * bps;
            let sample = match format {
                WasapiSampleFormat::IeeeFloat32 => {
                    let s = f32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    if s.is_finite() {
                        s
                    } else {
                        0.0
                    }
                }
                WasapiSampleFormat::Pcm16 => {
                    let s = i16::from_le_bytes([raw[off], raw[off + 1]]);
                    (s as f32) / 32_768.0
                }
                WasapiSampleFormat::Pcm24 => {
                    let raw24 = (raw[off] as i32)
                        | ((raw[off + 1] as i32) << 8)
                        | ((raw[off + 2] as i32) << 16);
                    let signed = (raw24 << 8) >> 8;
                    (signed as f32) / 8_388_608.0
                }
                WasapiSampleFormat::Pcm32 => {
                    let s = i32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    (s as f32) / 2_147_483_648.0
                }
            };
            sum += sample;
        }
        let mono = (sum * inv_ch).clamp(-1.0, 1.0);
        out.push(if mono.is_finite() { mono } else { 0.0 });
    }
    out
}

/// Stateful mono streaming resampler with a 1-pole anti-aliasing pre-LPF when downsampling.
pub struct StreamingMonoResampler {
    src_rate: u32,
    dst_rate: u32,
    step: f64,
    phase: f64,
    prev_sample: f32,
    has_prev: bool,
    lpf_state: f32,
    lpf_alpha: f32,
    use_lpf: bool,
}

impl StreamingMonoResampler {
    pub fn new(src_rate: u32, dst_rate: u32) -> Self {
        let safe_src = src_rate.clamp(8_000, 192_000);
        let safe_dst = dst_rate.clamp(8_000, 192_000);
        let use_lpf = safe_src > safe_dst;
        let lpf_alpha = if use_lpf {
            let cutoff_hz = (safe_dst as f64) * 0.45; // 7200 Hz for 16 kHz target
            let rc = 1.0 / (2.0 * std::f64::consts::PI * cutoff_hz);
            let dt = 1.0 / (safe_src as f64);
            (dt / (rc + dt)) as f32
        } else {
            1.0
        };
        Self {
            src_rate: safe_src,
            dst_rate: safe_dst,
            step: (safe_src as f64) / (safe_dst as f64),
            phase: 0.0,
            prev_sample: 0.0,
            has_prev: false,
            lpf_state: 0.0,
            lpf_alpha,
            use_lpf,
        }
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
        self.prev_sample = 0.0;
        self.has_prev = false;
        self.lpf_state = 0.0;
    }

    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if input.is_empty() {
            return;
        }
        if self.src_rate == self.dst_rate {
            out.extend_from_slice(input);
            return;
        }

        let n = input.len();
        let mut filtered: Vec<f32> = Vec::with_capacity(n);
        if self.use_lpf {
            let alpha = self.lpf_alpha;
            let mut y = self.lpf_state;
            for &x in input {
                y += alpha * (x - y);
                filtered.push(y);
            }
            self.lpf_state = y;
        } else {
            filtered.extend_from_slice(input);
        }

        let mut pos = self.phase;
        let n_f = n as f64;
        while pos < n_f {
            let idx = pos.floor() as isize;
            let frac = (pos - (idx as f64)) as f32;
            let s0 = if idx < 0 {
                if self.has_prev {
                    self.prev_sample
                } else {
                    filtered[0]
                }
            } else {
                filtered[(idx as usize).min(n - 1)]
            };
            let next_idx = idx + 1;
            let s1 = if next_idx < 0 {
                self.prev_sample
            } else {
                filtered[(next_idx as usize).min(n - 1)]
            };
            out.push((s0 + (s1 - s0) * frac).clamp(-1.0, 1.0));
            pos += self.step;
        }
        self.phase = pos - n_f;
        self.prev_sample = filtered[n - 1];
        self.has_prev = true;
    }
}

/// Builds a tuned `sonora = "0.3.0"` WebRTC APM pipeline for speaker (AEC3 ON) or headphone (clean).
pub fn build_sonora_apm(aec_enabled: bool) -> AudioProcessing {
    let gain_controller2 = Some(GainController2 {
        input_volume_controller: false,
        adaptive_digital: Some(AdaptiveDigital {
            headroom_db: 6.0,
            max_gain_db: 12.0,
            initial_gain_db: 3.0,
            max_gain_change_db_per_second: 6.0,
            max_output_noise_level_dbfs: -52.0,
        }),
        fixed_digital: FixedDigital { gain_db: 0.0 },
    });

    let noise_suppression = Some(NoiseSuppression {
        level: NoiseSuppressionLevel::High,
        analyze_linear_aec_output_when_available: true,
    });

    if aec_enabled {
        let mut aec3_cfg = EchoCanceller3Config::default();
        aec3_cfg.echo_removal_control.has_clock_drift = true;
        aec3_cfg.suppressor.dominant_nearend_detection.snr_threshold = 12.0;

        let config = Config {
            pre_amplifier: None,
            high_pass_filter: Some(HighPassFilter::default()),
            echo_canceller: Some(EchoCanceller {
                enforce_high_pass_filtering: true,
                transparent_mode: TransparentModeType::Hmm,
            }),
            noise_suppression,
            gain_controller2,
            ..Default::default()
        };
        let stream_cfg = make_stream_config_16k_mono();
        AudioProcessing::builder()
            .capture_config(stream_cfg)
            .render_config(stream_cfg)
            .config(config)
            .echo_canceller3_config(aec3_cfg)
            .build()
    } else {
        let config = Config {
            pre_amplifier: None,
            high_pass_filter: Some(HighPassFilter::default()),
            echo_canceller: None,
            noise_suppression,
            gain_controller2,
            ..Default::default()
        };
        let stream_cfg = make_stream_config_16k_mono();
        AudioProcessing::builder()
            .capture_config(stream_cfg)
            .render_config(stream_cfg)
            .config(config)
            .build()
    }
}

pub fn make_stream_config_16k_mono() -> StreamConfig {
    StreamConfig::new(NATIVE_VOICE_SAMPLE_RATE, 1)
}

pub fn compute_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|&s| {
            let v = s as f64;
            v * v
        })
        .sum();
    (sum_sq / (samples.len() as f64)).sqrt() as f32
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};
    use windows::core::GUID;
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, eConsole, eMultimedia, eRender, IAudioCaptureClient,
        IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
        AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
        WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };

    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 0x0003;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    const KSDATAFORMAT_SUBTYPE_PCM: GUID =
        GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

    const BUFFER_DURATION_100NS: i64 = 1_000_000; // 100 ms shared buffer
    const LOOP_IDLE_SLEEP_MS: u64 = 5;
    const REOPEN_RETRY_MS: u64 = 250;
    const LOOPBACK_REOPEN_RETRY_MS: u64 = 1_000;
    const REOPEN_SLICE_MS: u64 = 25;

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(format!("Không thể khởi tạo COM ({:?}).", hr))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct CoTaskMemGuard(*mut WAVEFORMATEX);

    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CoTaskMemFree(Some(self.0 as *const c_void));
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }

    fn parse_wave_format(fmt_ptr: *const WAVEFORMATEX) -> Result<(WasapiSampleFormat, usize, u32), String> {
        if fmt_ptr.is_null() {
            return Err("WASAPI GetMixFormat trả về null.".to_string());
        }
        let wf = unsafe { std::ptr::read_unaligned(fmt_ptr) };
        let format_tag: u16 = wf.wFormatTag;
        let channels = wf.nChannels as usize;
        let sample_rate = wf.nSamplesPerSec;
        let bits = wf.wBitsPerSample;
        if channels == 0 || channels > 8 {
            return Err(format!("Số kênh âm thanh không được hỗ trợ: {}.", channels));
        }

        let format = match format_tag {
            WAVE_FORMAT_IEEE_FLOAT_TAG if bits == 32 => WasapiSampleFormat::IeeeFloat32,
            tag if tag == WAVE_FORMAT_PCM as u16 => match bits {
                16 => WasapiSampleFormat::Pcm16,
                24 => WasapiSampleFormat::Pcm24,
                32 => WasapiSampleFormat::Pcm32,
                _ => return Err(format!("Độ sâu bit PCM không hỗ trợ: {}.", bits)),
            },
            WAVE_FORMAT_EXTENSIBLE_TAG => {
                if (wf.cbSize as usize) < 22 {
                    return Err("WAVEFORMATEXTENSIBLE quá ngắn.".to_string());
                }
                let ext = unsafe { std::ptr::read_unaligned(fmt_ptr as *const WAVEFORMATEXTENSIBLE) };
                let sub = unsafe { std::ptr::read_unaligned(std::ptr::addr_of!(ext.SubFormat)) };
                if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                    WasapiSampleFormat::IeeeFloat32
                } else if sub == KSDATAFORMAT_SUBTYPE_PCM {
                    match bits {
                        16 => WasapiSampleFormat::Pcm16,
                        24 => WasapiSampleFormat::Pcm24,
                        32 => WasapiSampleFormat::Pcm32,
                        _ => return Err(format!("Độ sâu bit PCM mở rộng không hỗ trợ: {}.", bits)),
                    }
                } else {
                    return Err(format!("SubFormat WASAPI không hỗ trợ (bits={}).", bits));
                }
            }
            other => {
                return Err(format!(
                    "Định dạng WASAPI không hỗ trợ (tag=0x{:04X}, bits={}).",
                    other, bits
                ))
            }
        };

        Ok((format, channels, sample_rate))
    }

    struct CaptureSession {
        audio_client: IAudioClient,
        capture_client: IAudioCaptureClient,
        format: WasapiSampleFormat,
        channels: usize,
        resampler: StreamingMonoResampler,
        device_name: Option<String>,
    }

    impl Drop for CaptureSession {
        fn drop(&mut self) {
            unsafe {
                let _ = self.audio_client.Stop();
            }
        }
    }

    fn open_mic_session(enumerator: &IMMDeviceEnumerator) -> Result<CaptureSession, String> {
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications) }
            .or_else(|_| unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) })
            .or_else(|_| unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eMultimedia) })
            .map_err(|err| format!("Không tìm thấy micro mặc định: {}", err))?;

        let device_name = unsafe { device.OpenPropertyStore(STGM_READ) }
            .ok()
            .and_then(|store| unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok())
            .map(|prop| prop.to_string().trim().to_string())
            .filter(|name| !name.is_empty());

        let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|err| format!("Không thể mở IAudioClient cho micro: {}", err))?;

        let mix_fmt_ptr = unsafe { audio_client.GetMixFormat() }
            .map_err(|err| format!("Không thể đọc GetMixFormat của micro: {}", err))?;
        let mix_guard = CoTaskMemGuard(mix_fmt_ptr);
        let (format, channels, sample_rate) = parse_wave_format(mix_guard.0)?;

        unsafe {
            audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                0,
                BUFFER_DURATION_100NS,
                0,
                mix_guard.0,
                None,
            )
        }
        .map_err(|err| format!("Không thể khởi tạo micro WASAPI: {}", err))?;

        let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
            .map_err(|err| format!("Không thể lấy IAudioCaptureClient cho micro: {}", err))?;

        unsafe { audio_client.Start() }
            .map_err(|err| format!("Không thể bắt đầu thu micro WASAPI: {}", err))?;

        Ok(CaptureSession {
            audio_client,
            capture_client,
            format,
            channels,
            resampler: StreamingMonoResampler::new(sample_rate, NATIVE_VOICE_SAMPLE_RATE),
            device_name,
        })
    }

    fn open_loopback_session(enumerator: &IMMDeviceEnumerator) -> Result<CaptureSession, String> {
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) }
            .or_else(|_| unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) })
            .map_err(|err| format!("Không tìm thấy loa mặc định cho Loopback: {}", err))?;

        let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|err| format!("Không thể mở IAudioClient cho Loopback: {}", err))?;

        let mix_fmt_ptr = unsafe { audio_client.GetMixFormat() }
            .map_err(|err| format!("Không thể đọc GetMixFormat cho Loopback: {}", err))?;
        let mix_guard = CoTaskMemGuard(mix_fmt_ptr);
        let (format, channels, sample_rate) = parse_wave_format(mix_guard.0)?;

        unsafe {
            audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                BUFFER_DURATION_100NS,
                0,
                mix_guard.0,
                None,
            )
        }
        .map_err(|err| format!("Không thể khởi tạo WASAPI Loopback: {}", err))?;

        let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
            .map_err(|err| format!("Không thể lấy IAudioCaptureClient cho Loopback: {}", err))?;

        unsafe { audio_client.Start() }
            .map_err(|err| format!("Không thể bắt đầu WASAPI Loopback: {}", err))?;

        Ok(CaptureSession {
            audio_client,
            capture_client,
            format,
            channels,
            resampler: StreamingMonoResampler::new(sample_rate, NATIVE_VOICE_SAMPLE_RATE),
            device_name: None,
        })
    }

    enum DrainResult {
        Ok,
        DeviceInvalidated,
        Error,
    }

    fn drain_session(session: &mut CaptureSession, dst_fifo: &mut VecDeque<f32>) -> DrainResult {
        let mut resampled = Vec::new();
        loop {
            let next_frames = match unsafe { session.capture_client.GetNextPacketSize() } {
                Ok(n) => n,
                Err(err) => {
                    if err.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                        return DrainResult::DeviceInvalidated;
                    }
                    return DrainResult::Error;
                }
            };
            if next_frames == 0 {
                break;
            }

            let mut data_ptr: *mut u8 = std::ptr::null_mut();
            let mut frames_to_read: u32 = 0;
            let mut flags: u32 = 0;
            let res = unsafe {
                session.capture_client.GetBuffer(
                    &mut data_ptr,
                    &mut frames_to_read,
                    &mut flags,
                    None,
                    None,
                )
            };
            if let Err(err) = res {
                if err.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                    return DrainResult::DeviceInvalidated;
                }
                return DrainResult::Error;
            }

            let is_silent =
                (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0 || data_ptr.is_null();
            let frame_count = frames_to_read as usize;
            let mono = if is_silent {
                decode_wasapi_samples_to_mono(&[], session.format, session.channels, frame_count, true)
            } else {
                let byte_len = frame_count
                    .saturating_mul(session.channels)
                    .saturating_mul(session.format.bytes_per_sample());
                let slice = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                decode_wasapi_samples_to_mono(slice, session.format, session.channels, frame_count, false)
            };

            let rel_res = unsafe { session.capture_client.ReleaseBuffer(frames_to_read) };
            if let Err(err) = rel_res {
                if err.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                    return DrainResult::DeviceInvalidated;
                }
                return DrainResult::Error;
            }

            if !mono.is_empty() {
                resampled.clear();
                session.resampler.process(&mono, &mut resampled);
                dst_fifo.extend(resampled.iter().copied());
            }
        }
        DrainResult::Ok
    }

    fn sleep_interruptible(stop_flag: &AtomicBool, total_ms: u64) {
        let mut elapsed = 0u64;
        while elapsed < total_ms {
            if stop_flag.load(Ordering::SeqCst) {
                return;
            }
            let step = REOPEN_SLICE_MS.min(total_ms - elapsed);
            thread::sleep(Duration::from_millis(step));
            elapsed += step;
        }
    }

    fn update_status(status: &Arc<Mutex<NativeVoiceStatus>>, f: impl FnOnce(&mut NativeVoiceStatus)) {
        if let Ok(mut guard) = status.lock() {
            f(&mut guard);
        }
    }

    fn capture_thread_main(
        app: AppHandle,
        stop_flag: Arc<AtomicBool>,
        aec_flag: Arc<AtomicBool>,
        status: Arc<Mutex<NativeVoiceStatus>>,
        init_tx: mpsc::SyncSender<Result<NativeVoiceStatus, String>>,
    ) {
        let _com = match ComGuard::init() {
            Ok(g) => g,
            Err(msg) => {
                update_status(&status, |s| {
                    s.running = false;
                    s.error_message = Some(msg.clone());
                });
                let _ = init_tx.send(Err(msg));
                return;
            }
        };

        let enumerator: IMMDeviceEnumerator =
            match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
                Ok(e) => e,
                Err(err) => {
                    let msg = format!("Không thể tạo MMDeviceEnumerator: {}", err);
                    update_status(&status, |s| {
                        s.running = false;
                        s.error_message = Some(msg.clone());
                    });
                    let _ = init_tx.send(Err(msg));
                    return;
                }
            };

        let mut active_aec = aec_flag.load(Ordering::SeqCst);
        let mut mic = match open_mic_session(&enumerator) {
            Ok(m) => m,
            Err(msg) => {
                update_status(&status, |s| {
                    s.running = false;
                    s.error_message = Some(msg.clone());
                });
                let _ = init_tx.send(Err(msg));
                return;
            }
        };

        let mut loopback: Option<CaptureSession> = if active_aec {
            open_loopback_session(&enumerator).ok()
        } else {
            None
        };

        let mut apm = build_sonora_apm(active_aec);
        let mut last_loopback_retry = Instant::now();
        let mut last_loopback_packet_at: Option<Instant> = None;

        let initial_snapshot = {
            let mut guard = status.lock().unwrap_or_else(|e| e.into_inner());
            guard.supported = true;
            guard.running = true;
            guard.aec_enabled = active_aec;
            guard.loopback_active = loopback.is_some();
            guard.capture_device_name = mic.device_name.clone();
            guard.error_message = None;
            guard.clone()
        };
        let _ = init_tx.send(Ok(initial_snapshot));

        let mut mic_fifo: VecDeque<f32> = VecDeque::with_capacity(4096);
        let mut ren_fifo: VecDeque<f32> = VecDeque::with_capacity(2048);
        let mut emit_buf: Vec<f32> = Vec::with_capacity(1024);
        let mut mic_160 = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut ren_160 = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut ren_scratch = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut cap_out = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut pcm16_bytes = [0u8; NATIVE_VOICE_EMIT_FRAME_SAMPLES * 2];
        let mut seq: u64 = 0;

        while !stop_flag.load(Ordering::SeqCst) {
            let desired_aec = aec_flag.load(Ordering::SeqCst);
            if desired_aec != active_aec {
                active_aec = desired_aec;
                apm = build_sonora_apm(active_aec);
                ren_fifo.clear();
                last_loopback_packet_at = None;
                loopback = if active_aec {
                    last_loopback_retry = Instant::now();
                    open_loopback_session(&enumerator).ok()
                } else {
                    None
                };
                let lb_active = loopback.is_some();
                update_status(&status, |s| {
                    s.aec_enabled = active_aec;
                    s.loopback_active = lb_active;
                });
            }

            let mic_res = drain_session(&mut mic, &mut mic_fifo);
            let need_reopen = match mic_res {
                DrainResult::Ok => false,
                DrainResult::DeviceInvalidated | DrainResult::Error => true,
            };

            if need_reopen {
                drop(loopback.take());
                mic_fifo.clear();
                ren_fifo.clear();
                emit_buf.clear();
                last_loopback_packet_at = None;
                update_status(&status, |s| {
                    s.loopback_active = false;
                });
                sleep_interruptible(&stop_flag, REOPEN_RETRY_MS);
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                match open_mic_session(&enumerator) {
                    Ok(new_mic) => {
                        mic = new_mic;
                        loopback = if active_aec {
                            open_loopback_session(&enumerator).ok()
                        } else {
                            None
                        };
                        apm = build_sonora_apm(active_aec);
                        let new_name = mic.device_name.clone();
                        let lb_active = loopback.is_some();
                        update_status(&status, |s| {
                            s.capture_device_name = new_name;
                            s.loopback_active = lb_active;
                            s.error_message = None;
                        });
                    }
                    Err(err_msg) => {
                        update_status(&status, |s| {
                            s.error_message = Some(err_msg);
                        });
                    }
                }
                continue;
            }

            while mic_fifo.len() > NATIVE_VOICE_MAX_MIC_FIFO_SAMPLES {
                let _ = mic_fifo.pop_front();
            }

            if active_aec {
                if let Some(lb) = loopback.as_mut() {
                    let prev_ren_len = ren_fifo.len();
                    match drain_session(lb, &mut ren_fifo) {
                        DrainResult::Ok => {
                            if ren_fifo.len() > prev_ren_len {
                                last_loopback_packet_at = Some(Instant::now());
                            }
                        }
                        DrainResult::DeviceInvalidated | DrainResult::Error => {
                            drop(loopback.take());
                            ren_fifo.clear();
                            last_loopback_packet_at = None;
                            last_loopback_retry = Instant::now();
                            update_status(&status, |s| {
                                s.loopback_active = false;
                            });
                        }
                    }
                    while ren_fifo.len() > NATIVE_VOICE_MAX_RENDER_FIFO_SAMPLES {
                        let _ = ren_fifo.pop_front();
                    }
                } else if last_loopback_retry.elapsed()
                    >= Duration::from_millis(LOOPBACK_REOPEN_RETRY_MS)
                {
                    last_loopback_retry = Instant::now();
                    if let Ok(new_lb) = open_loopback_session(&enumerator) {
                        loopback = Some(new_lb);
                        ren_fifo.clear();
                        last_loopback_packet_at = None;
                        apm = build_sonora_apm(true);
                        update_status(&status, |s| {
                            s.loopback_active = true;
                        });
                    }
                }
            }

            let mut processed_any = false;
            while mic_fifo.len() >= NATIVE_VOICE_APM_FRAME_SAMPLES {
                if active_aec
                    && loopback.is_some()
                    && ren_fifo.len() < NATIVE_VOICE_APM_FRAME_SAMPLES
                    && last_loopback_packet_at
                        .is_some_and(|t| t.elapsed() < Duration::from_millis(30))
                    && mic_fifo.len() < NATIVE_VOICE_APM_FRAME_SAMPLES * 3
                {
                    break;
                }
                processed_any = true;
                for slot in &mut mic_160 {
                    *slot = mic_fifo.pop_front().unwrap_or(0.0);
                }

                if active_aec {
                    if ren_fifo.len() >= NATIVE_VOICE_APM_FRAME_SAMPLES {
                        for slot in &mut ren_160 {
                            *slot = ren_fifo.pop_front().unwrap_or(0.0);
                        }
                    } else {
                        ren_160.fill(0.0);
                    }
                    let _ = apm.process_render_f32(&[&ren_160], &mut [&mut ren_scratch]);
                }

                let _ = apm.process_capture_f32(&[&mic_160], &mut [&mut cap_out]);
                emit_buf.extend_from_slice(&cap_out);
            }

            while emit_buf.len() >= NATIVE_VOICE_EMIT_FRAME_SAMPLES {
                let frame = &emit_buf[..NATIVE_VOICE_EMIT_FRAME_SAMPLES];
                let rms = compute_rms(frame);
                for (idx, &sample) in frame.iter().enumerate() {
                    let s = (sample.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
                    let bytes = s.to_le_bytes();
                    pcm16_bytes[idx * 2] = bytes[0];
                    pcm16_bytes[idx * 2 + 1] = bytes[1];
                }
                seq = seq.wrapping_add(1);
                let payload = NativeVoiceFramePayload {
                    seq,
                    pcm16_b64: encode_base64(&pcm16_bytes),
                    rms,
                    aec_active: active_aec,
                    loopback_active: loopback.is_some(),
                };
                let _ = app.emit_to("main", "native-voice-frame", &payload);
                emit_buf.drain(..NATIVE_VOICE_EMIT_FRAME_SAMPLES);
            }

            if !processed_any {
                thread::sleep(Duration::from_millis(LOOP_IDLE_SLEEP_MS));
            }
        }

        drop(loopback);
        drop(mic);
        update_status(&status, |s| {
            s.running = false;
            s.loopback_active = false;
        });
    }

    struct WorkerHandle {
        stop_flag: Arc<AtomicBool>,
        aec_flag: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    pub struct NativeVoiceManager {
        worker: Mutex<Option<WorkerHandle>>,
        status: Arc<Mutex<NativeVoiceStatus>>,
    }

    impl Default for NativeVoiceManager {
        fn default() -> Self {
            Self::new()
        }
    }

    impl NativeVoiceManager {
        pub fn new() -> Self {
            Self {
                worker: Mutex::new(None),
                status: Arc::new(Mutex::new(NativeVoiceStatus::idle(true, true))),
            }
        }

        pub fn start(&self, app: AppHandle, aec_enabled: bool) -> Result<NativeVoiceStatus, String> {
            self.stop();

            let stop_flag = Arc::new(AtomicBool::new(false));
            let aec_flag = Arc::new(AtomicBool::new(aec_enabled));
            let status_clone = Arc::clone(&self.status);
            let thread_stop = Arc::clone(&stop_flag);
            let thread_aec = Arc::clone(&aec_flag);
            let (init_tx, init_rx) = mpsc::sync_channel::<Result<NativeVoiceStatus, String>>(1);

            let join = thread::Builder::new()
                .name("native-voice-wasapi".to_string())
                .spawn(move || {
                    capture_thread_main(app, thread_stop, thread_aec, status_clone, init_tx);
                })
                .map_err(|err| format!("Không thể khởi tạo luồng thu âm native: {}", err))?;

            match init_rx.recv_timeout(Duration::from_secs(4)) {
                Ok(Ok(initial_status)) => {
                    if let Ok(mut guard) = self.worker.lock() {
                        *guard = Some(WorkerHandle {
                            stop_flag,
                            aec_flag,
                            join: Some(join),
                        });
                    }
                    Ok(initial_status)
                }
                Ok(Err(err_msg)) => {
                    stop_flag.store(true, Ordering::SeqCst);
                    let _ = join.join();
                    Err(err_msg)
                }
                Err(_) => {
                    stop_flag.store(true, Ordering::SeqCst);
                    let _ = join.join();
                    Err("Quá thời gian chờ mở thiết bị micro WASAPI.".to_string())
                }
            }
        }

        pub fn stop(&self) {
            let handle = self.worker.lock().ok().and_then(|mut g| g.take());
            if let Some(mut h) = handle {
                h.stop_flag.store(true, Ordering::SeqCst);
                if let Some(join) = h.join.take() {
                    let _ = join.join();
                }
            }
            update_status(&self.status, |s| {
                s.running = false;
                s.loopback_active = false;
            });
        }

        pub fn shutdown(&self) {
            self.stop();
        }

        pub fn set_aec_enabled(&self, enabled: bool) -> NativeVoiceStatus {
            if let Ok(guard) = self.worker.lock() {
                if let Some(h) = guard.as_ref() {
                    h.aec_flag.store(enabled, Ordering::SeqCst);
                }
            }
            update_status(&self.status, |s| {
                s.aec_enabled = enabled;
            });
            self.get_status()
        }

        pub fn get_status(&self) -> NativeVoiceStatus {
            self.status
                .lock()
                .map(|s| s.clone())
                .unwrap_or_else(|_| NativeVoiceStatus::idle(true, true))
        }
    }

    impl Drop for NativeVoiceManager {
        fn drop(&mut self) {
            self.shutdown();
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod fallback_impl {
    use super::NativeVoiceStatus;
    use tauri::AppHandle;

    pub struct NativeVoiceManager;

    impl Default for NativeVoiceManager {
        fn default() -> Self {
            Self::new()
        }
    }

    impl NativeVoiceManager {
        pub fn new() -> Self {
            Self
        }

        pub fn start(&self, _app: AppHandle, _aec_enabled: bool) -> Result<NativeVoiceStatus, String> {
            Ok(NativeVoiceStatus::unsupported())
        }

        pub fn stop(&self) {}

        pub fn shutdown(&self) {}

        pub fn set_aec_enabled(&self, enabled: bool) -> NativeVoiceStatus {
            let mut status = NativeVoiceStatus::unsupported();
            status.aec_enabled = enabled;
            status
        }

        pub fn get_status(&self) -> NativeVoiceStatus {
            NativeVoiceStatus::unsupported()
        }
    }
}

#[cfg(target_os = "windows")]
pub use windows_impl::NativeVoiceManager;

#[cfg(not(target_os = "windows"))]
pub use fallback_impl::NativeVoiceManager;

#[cfg(test)]
mod tests {
    use super::{
        build_sonora_apm, compute_rms, decode_wasapi_samples_to_mono, encode_base64,
        StreamingMonoResampler, WasapiSampleFormat, NATIVE_VOICE_APM_FRAME_SAMPLES,
        NATIVE_VOICE_SAMPLE_RATE,
    };

    #[test]
    fn encode_base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");

        let buf = vec![0xA5u8; 1024];
        let b64 = encode_base64(&buf);
        assert_eq!(b64.len(), 1368);
        assert!(b64.ends_with("=="));
    }

    #[test]
    fn decode_wasapi_handles_all_formats_silent_and_bounds() {
        // IEEE Float32 stereo -> mono
        let mut f32_bytes = Vec::new();
        for s in [0.5f32, -0.1f32, 0.25f32, 0.75f32] {
            f32_bytes.extend_from_slice(&s.to_le_bytes());
        }
        let mono_f32 =
            decode_wasapi_samples_to_mono(&f32_bytes, WasapiSampleFormat::IeeeFloat32, 2, 2, false);
        assert_eq!(mono_f32.len(), 2);
        assert!((mono_f32[0] - 0.2).abs() < 1e-5);
        assert!((mono_f32[1] - 0.5).abs() < 1e-5);

        // PCM 16-bit mono
        let mut p16_bytes = Vec::new();
        for s in [16_384i16, -16_384i16] {
            p16_bytes.extend_from_slice(&s.to_le_bytes());
        }
        let mono_p16 =
            decode_wasapi_samples_to_mono(&p16_bytes, WasapiSampleFormat::Pcm16, 1, 2, false);
        assert!((mono_p16[0] - 0.5).abs() < 1e-4);
        assert!((mono_p16[1] + 0.5).abs() < 1e-4);

        // PCM 24-bit mono (+0.5 ~= 0x400000, -0.5 ~= 0xC00000)
        let p24_bytes = [0x00u8, 0x00, 0x40, 0x00, 0x00, 0xC0];
        let mono_p24 =
            decode_wasapi_samples_to_mono(&p24_bytes, WasapiSampleFormat::Pcm24, 1, 2, false);
        assert!((mono_p24[0] - 0.5).abs() < 1e-4);
        assert!((mono_p24[1] + 0.5).abs() < 1e-4);

        // PCM 32-bit mono
        let mut p32_bytes = Vec::new();
        p32_bytes.extend_from_slice(&(1_073_741_824i32).to_le_bytes());
        let mono_p32 =
            decode_wasapi_samples_to_mono(&p32_bytes, WasapiSampleFormat::Pcm32, 1, 1, false);
        assert!((mono_p32[0] - 0.5).abs() < 1e-4);

        // Silent flag ignores raw pointer contents
        let silent =
            decode_wasapi_samples_to_mono(&[], WasapiSampleFormat::IeeeFloat32, 2, 16, true);
        assert_eq!(silent, vec![0.0f32; 16]);

        // Invalid channel counts return empty
        assert!(
            decode_wasapi_samples_to_mono(&p16_bytes, WasapiSampleFormat::Pcm16, 0, 2, false)
                .is_empty()
        );
        assert!(
            decode_wasapi_samples_to_mono(&p16_bytes, WasapiSampleFormat::Pcm16, 9, 2, false)
                .is_empty()
        );
    }

    #[test]
    fn streaming_resampler_handles_48k_44k1_and_16k_passthrough() {
        let mut r48 = StreamingMonoResampler::new(48_000, NATIVE_VOICE_SAMPLE_RATE);
        let mut out48 = Vec::new();
        // Feed 4800 samples in fragmented 160-sample packets
        for chunk_idx in 0..30 {
            let chunk: Vec<f32> = (0..160)
                .map(|i| {
                    let t = ((chunk_idx * 160 + i) as f32) / 48_000.0;
                    (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.25
                })
                .collect();
            r48.process(&chunk, &mut out48);
        }
        assert_eq!(out48.len(), 1600);
        assert!(out48.iter().all(|s| s.is_finite()));

        let mut r44 = StreamingMonoResampler::new(44_100, NATIVE_VOICE_SAMPLE_RATE);
        let mut out44 = Vec::new();
        let src44: Vec<f32> = (0..44_100)
            .map(|i| (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / 44_100.0).sin() * 0.25)
            .collect();
        r44.process(&src44, &mut out44);
        assert!((out44.len() as isize - 16_000).abs() <= 2);

        let mut r16 = StreamingMonoResampler::new(16_000, NATIVE_VOICE_SAMPLE_RATE);
        let src16 = vec![0.1f32, -0.2f32, 0.3f32];
        let mut out16 = Vec::new();
        r16.process(&src16, &mut out16);
        assert_eq!(out16, src16);
    }

    #[test]
    fn sonora_apm_speaker_and_headphone_run_cleanly_and_suppress_echo() {
        let mut aec_apm = build_sonora_apm(true);
        let mut clean_apm = build_sonora_apm(false);
        let mut ren_scratch = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut cap_out = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let mut clean_out = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
        let silence = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];

        let mut input_echo_rms_tail = 0.0f32;
        let mut output_echo_rms_tail = 0.0f32;

        // Deterministic PRNG for broadband speaker echo + room noise
        let mut rng_state: u32 = 0x1234_5678;
        let mut next_noise = || -> f32 {
            rng_state = rng_state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((rng_state >> 8) as f32 / 8_388_608.0) - 1.0
        };

        for frame_idx in 0..120 {
            let mut render = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
            let mut mic = [0.0f32; NATIVE_VOICE_APM_FRAME_SAMPLES];
            for i in 0..NATIVE_VOICE_APM_FRAME_SAMPLES {
                let sample_idx = frame_idx * NATIVE_VOICE_APM_FRAME_SAMPLES + i;
                let t = (sample_idx as f32) / (NATIVE_VOICE_SAMPLE_RATE as f32);
                let music = 0.30 * (2.0 * std::f32::consts::PI * 300.0 * t).sin()
                    + 0.18 * (2.0 * std::f32::consts::PI * 950.0 * t).sin()
                    + 0.10 * next_noise();
                render[i] = music;
                // Simulated acoustic echo leaked back into mic + faint room noise
                mic[i] = music * 0.25 + 0.002 * next_noise();
            }

            let _ = aec_apm.process_render_f32(&[&render], &mut [&mut ren_scratch]);
            let _ = aec_apm.process_capture_f32(&[&mic], &mut [&mut cap_out]);
            assert!(cap_out.iter().all(|s| s.is_finite() && s.abs() <= 1.0));

            let _ = clean_apm.process_capture_f32(&[&silence], &mut [&mut clean_out]);
            assert!(clean_out.iter().all(|s| s.is_finite() && s.abs() < 1e-4));

            if frame_idx >= 95 {
                input_echo_rms_tail += compute_rms(&mic);
                output_echo_rms_tail += compute_rms(&cap_out);
            }
        }

        // After AEC3 converges, echo-only residual should drop below 45% of input RMS (> 7 dB).
        assert!(
            output_echo_rms_tail < input_echo_rms_tail * 0.45,
            "expected strong echo suppression: out={output_echo_rms_tail}, in={input_echo_rms_tail}"
        );
    }
}
