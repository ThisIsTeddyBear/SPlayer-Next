use std::fs::File;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use ffmpeg_audio::{
    sys, AudioError, AudioReader, HttpAudioSource, HttpCancelHandle, ResampleOptions, Resampler,
    SeekMode,
};
use parking_lot::Mutex;
use tracing::debug;

use crate::equalizer::Equalizer;
use crate::error::{AudioErrorKind, AudioResultExt};
use crate::loudness::LoudnessAnalyzer;
use crate::metadata::{self, AudioMetadata};
use crate::priority;
use crate::shared::{AudioChunk, Shared};
use crate::tempo::StretchProcessor;

pub const DEFAULT_OUTPUT_CHANNELS: u16 = 2;

pub const DEFAULT_TARGET_SAMPLE_RATE: u32 = 48_000;

pub const FFT_TARGET_SAMPLE_RATE: u32 = 48_000;

const FFT_CHANNELS: u16 = 2;

const AVERROR_EIO: i32 = sys::averror(libc::EIO);

const OUTPUT_CEILING: f32 = 0.98;
const LIMITER_RELEASE: f32 = 0.0005;

struct OutputLimiter {
    gain: f32,
}

impl OutputLimiter {
    fn new() -> Self {
        Self { gain: 1.0 }
    }

    fn process(&mut self, samples: &mut [f32], channels: u16) {
        let channels = usize::from(channels);
        debug_assert!(channels > 0 && samples.len().is_multiple_of(channels));
        for frame in samples.chunks_exact_mut(channels) {
            let peak = frame
                .iter()
                .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
            let target_gain = if peak > OUTPUT_CEILING {
                OUTPUT_CEILING / peak
            } else {
                1.0
            };
            if peak * self.gain >= OUTPUT_CEILING {
                self.gain = target_gain;
            } else {
                self.gain += (1.0 - self.gain) * LIMITER_RELEASE;
            }
            for sample in frame {
                *sample *= self.gain;
            }
        }
    }
}

pub struct DecoderData {
    reader: AudioReader,
    player_resampler: Resampler,
    fft_resampler: Resampler,
    cancel_handle: Option<HttpCancelHandle>,
}

pub struct PreparedDecoder {
    reader: AudioReader,
    metadata: AudioMetadata,
    replay_gain_db: Option<f32>,
    cancel_handle: Option<HttpCancelHandle>,
}

impl PreparedDecoder {
    pub fn original_sample_rate(&self) -> u32 {
        self.metadata.original_sample_rate
    }

    pub fn original_channels(&self) -> u16 {
        self.metadata.channels
    }

    pub fn bits_per_sample(&self) -> u32 {
        self.metadata.bits_per_sample
    }

    /// 在解码线程启动前定位到指定秒数，供双 deck 异步预载使用
    pub fn seek(&mut self, position_secs: f64) -> bool {
        let Ok(target) = Duration::try_from_secs_f64(position_secs.max(0.0)) else {
            return false;
        };
        if self.reader.seek(target, SeekMode::Accurate).is_ok() {
            return true;
        }
        self.reader.seek(target, SeekMode::Coarse).is_ok()
    }
}

fn finish_decode_thread(shared: &Shared, panicked: bool) {
    if panicked {
        shared.mark_decode_failed();
    }
    shared.mark_eof();
}

fn run_decode_safely(shared: &Shared, decode: impl FnOnce()) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(decode));
    finish_decode_thread(shared, result.is_err());
}

impl DecoderData {
    pub fn seek(&mut self, position_secs: f64) -> bool {
        let Ok(target) = Duration::try_from_secs_f64(position_secs) else {
            return false;
        };
        if self.reader.seek(target, SeekMode::Accurate).is_err()
            && self.reader.seek(target, SeekMode::Coarse).is_err()
        {
            return false;
        }
        let _ = self.player_resampler.flush();
        let _ = self.fft_resampler.flush();
        true
    }

    pub fn cancel_handle(&self) -> Option<HttpCancelHandle> {
        self.cancel_handle.clone()
    }

    pub fn reconfigure_player_output(&mut self, sample_rate: u32, channels: u16) -> Result<()> {
        self.player_resampler = build_player_resampler(&self.reader, sample_rate, channels)?;
        Ok(())
    }
}

pub fn prepare_decode(
    source: &str,
    cover_cache_dir: Option<&str>,
    cancel_handle: HttpCancelHandle,
) -> Result<PreparedDecoder> {
    let (reader, cancel_handle) = open_source(source, cancel_handle)?;

    let info = reader.source_info();
    let duration_secs = reader.duration().map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let stream_info = metadata::extract_stream_info(info);
    ensure!(stream_info.channels > 0, "源音频没有有效声道");
    let source_channels = u16::try_from(stream_info.channels)
        .context("Source audio channel count is out of range")?;
    let codec = info.codec_name.clone().unwrap_or_default();

    let raw_metadata = reader.metadata();
    let tags = metadata::extract_tags(&raw_metadata);
    let cover =
        cover_cache_dir.and_then(|dir| metadata::extract_cover_thumbnail(&reader, source, dir));
    let cover_raw = metadata::read_cover_raw(&reader, source);
    let embedded_lyric = metadata::extract_embedded_lyric(&raw_metadata);
    let external_lyrics = metadata::find_all_external_lyrics(source);
    let replay_gain_db = metadata::extract_replay_gain(&raw_metadata);

    let metadata = AudioMetadata {
        title: tags.title,
        artist: tags.artist,
        album: tags.album,
        comment: tags.comment,
        duration_secs,
        sample_rate: stream_info.sample_rate,
        channels: source_channels,
        original_sample_rate: stream_info.sample_rate,
        bits_per_sample: stream_info.bits_per_sample,
        bit_rate: stream_info.bit_rate,
        codec,
        embedded_lyric,
        external_lyrics,
        cover,
        cover_raw,
    };

    Ok(PreparedDecoder {
        reader,
        metadata,
        replay_gain_db,
        cancel_handle,
    })
}

pub fn start_prepared_decode(
    prepared: PreparedDecoder,
    shared: Arc<Shared>,
    equalizer: Arc<Mutex<Equalizer>>,
    tempo: Arc<Mutex<StretchProcessor>>,
) -> Result<(
    AudioMetadata,
    JoinHandle<DecoderData>,
    Option<HttpCancelHandle>,
)> {
    configure_processing(&shared, &equalizer, &tempo)?;
    let PreparedDecoder {
        reader,
        mut metadata,
        replay_gain_db,
        cancel_handle,
    } = prepared;
    let target_rate = shared.sample_rate();
    let (player_resampler, fft_resampler) =
        build_resamplers(&reader, target_rate, shared.channels())?;
    metadata.sample_rate = target_rate;

    if let Some(db) = replay_gain_db {
        shared.set_normalization_gain(metadata::db_to_linear(db));
        shared.set_has_replay_gain(true);
    }
    if let Some(handle) = &cancel_handle {
        shared.bind_cancel_handle(handle.clone());
    }

    let data = DecoderData {
        reader,
        player_resampler,
        fft_resampler,
        cancel_handle: cancel_handle.clone(),
    };

    let decode_shared = Arc::clone(&shared);
    let handle = thread::Builder::new()
        .name("audio-decoder".to_string())
        .spawn(move || {
            priority::boost_current_audio_thread("audio-decoder");
            let mut data = data;
            let dsp_shared = Arc::clone(&decode_shared);
            let dsp_handle =
                thread::Builder::new()
                    .name("audio-dsp".to_string())
                    .spawn(move || {
                        priority::boost_current_audio_thread("audio-dsp");
                        run_dsp_safely(dsp_shared, equalizer, tempo);
                    });
            let Ok(dsp_handle) = dsp_handle else {
                decode_shared.mark_decode_failed();
                decode_shared.mark_output_eof();
                return data;
            };
            run_decode_safely(&decode_shared, || {
                run_decoding_loop(&mut data, &decode_shared);
            });
            if dsp_handle.join().is_err() {
                decode_shared.mark_decode_failed();
                decode_shared.mark_output_eof();
            }
            data
        })
        .context("Failed to start the decoder thread")
        .with_audio_kind(AudioErrorKind::DecodeFailed)?;

    shared.wait_for_playback_ready();
    Ok((metadata, handle, cancel_handle))
}

pub fn resume_decode(
    data: DecoderData,
    shared: Arc<Shared>,
    equalizer: Arc<Mutex<Equalizer>>,
    tempo: Arc<Mutex<StretchProcessor>>,
) -> Result<JoinHandle<DecoderData>> {
    configure_processing(&shared, &equalizer, &tempo)?;
    if let Some(handle) = data.cancel_handle() {
        shared.bind_cancel_handle(handle);
    }
    let decode_shared = Arc::clone(&shared);
    let handle = thread::Builder::new()
        .name("audio-decoder".to_string())
        .spawn(move || {
            priority::boost_current_audio_thread("audio-decoder");
            let mut data = data;
            let dsp_shared = Arc::clone(&decode_shared);
            let dsp_handle =
                thread::Builder::new()
                    .name("audio-dsp".to_string())
                    .spawn(move || {
                        priority::boost_current_audio_thread("audio-dsp");
                        run_dsp_safely(dsp_shared, equalizer, tempo);
                    });
            let Ok(dsp_handle) = dsp_handle else {
                decode_shared.mark_decode_failed();
                decode_shared.mark_output_eof();
                return data;
            };
            run_decode_safely(&decode_shared, || {
                run_decoding_loop(&mut data, &decode_shared);
            });
            if dsp_handle.join().is_err() {
                decode_shared.mark_decode_failed();
                decode_shared.mark_output_eof();
            }
            data
        })
        .context("Failed to start the decoder thread")
        .with_audio_kind(AudioErrorKind::DecodeFailed)?;
    shared.wait_for_playback_ready();
    Ok(handle)
}

fn configure_processing(
    shared: &Shared,
    equalizer: &Mutex<Equalizer>,
    tempo: &Mutex<StretchProcessor>,
) -> Result<()> {
    // 在处理器锁内检查取消状态，防止旧的解码任务覆盖新音源格式。
    {
        let mut equalizer = equalizer.lock();
        ensure!(
            !shared.is_stopping(),
            "[Cancelled] playback preparation was superseded"
        );
        equalizer.set_output_format(shared.sample_rate(), shared.channels());
        equalizer.reset_state();
    }
    {
        let mut tempo = tempo.lock();
        ensure!(
            !shared.is_stopping(),
            "[Cancelled] playback preparation was superseded"
        );
        tempo.set_output_format(shared.sample_rate(), shared.channels());
        tempo.reset();
    }
    Ok(())
}

fn process_audio_chunk(
    mut chunk: AudioChunk,
    equalizer: &Mutex<Equalizer>,
    tempo: &Mutex<StretchProcessor>,
    limiter: &mut OutputLimiter,
    tempo_scratch: &mut Vec<f32>,
    shared: &Shared,
) -> Option<AudioChunk> {
    if shared.is_stopping() {
        return None;
    }
    if chunk.player_samples.is_empty() || shared.is_bit_perfect() {
        return Some(chunk);
    }

    {
        let mut equalizer = equalizer.lock();
        if shared.is_stopping() {
            return None;
        }
        equalizer.process_interleaved(&mut chunk.player_samples);
    }

    {
        let mut tempo = tempo.lock();
        if shared.is_stopping() {
            return None;
        }
        if tempo.is_bypass() {
            drop(tempo);
            limiter.process(&mut chunk.player_samples, shared.channels());
            return Some(chunk);
        }
        tempo_scratch.clear();
        tempo.process(&chunk.player_samples, tempo_scratch);
    }
    limiter.process(tempo_scratch, shared.channels());
    std::mem::swap(&mut chunk.player_samples, tempo_scratch);
    Some(chunk)
}

fn run_dsp_loop(shared: &Shared, equalizer: &Mutex<Equalizer>, tempo: &Mutex<StretchProcessor>) {
    let mut limiter = OutputLimiter::new();
    let mut tempo_scratch = shared.take_player_buffer();
    let has_replay_gain = shared.has_replay_gain();
    let mut loudness = LoudnessAnalyzer::new(shared.sample_rate(), shared.channels());
    loudness.set_has_replay_gain(has_replay_gain);
    let mut applied_normalization_gain = 1.0;
    while let Some(mut chunk) = shared.pop_decoded() {
        if shared.is_stopping() {
            break;
        }
        for sample in &mut chunk.player_samples {
            if !sample.is_finite() {
                *sample = 0.0;
            }
        }
        apply_normalization(
            &mut chunk.player_samples,
            shared,
            &mut loudness,
            has_replay_gain,
            &mut applied_normalization_gain,
        );
        let Some(chunk) = process_audio_chunk(
            chunk,
            equalizer,
            tempo,
            &mut limiter,
            &mut tempo_scratch,
            shared,
        ) else {
            break;
        };
        shared.push_output(chunk);
        if shared.is_stopping() {
            break;
        }
    }
    shared.recycle_player_buffer(tempo_scratch);
}

fn run_dsp_safely(
    shared: Arc<Shared>,
    equalizer: Arc<Mutex<Equalizer>>,
    tempo: Arc<Mutex<StretchProcessor>>,
) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_dsp_loop(&shared, &equalizer, &tempo);
    }));
    if result.is_err() {
        shared.mark_decode_failed();
    }
    shared.mark_output_eof();
}

fn apply_gain_ramp(samples: &mut [f32], channels: u16, from: f32, to: f32) {
    if from == 1.0 && to == 1.0 {
        return;
    }
    let channels = usize::from(channels);
    let frame_count = samples.len() / channels;
    if frame_count == 0 {
        return;
    }
    for (index, frame) in samples.chunks_exact_mut(channels).enumerate() {
        let progress = (index + 1) as f32 / frame_count as f32;
        let gain = from + (to - from) * progress;
        for sample in frame {
            *sample *= gain;
        }
    }
}

fn apply_normalization(
    samples: &mut [f32],
    shared: &Shared,
    loudness: &mut LoudnessAnalyzer,
    has_replay_gain: bool,
    applied_gain: &mut f32,
) {
    if shared.is_bit_perfect() || samples.is_empty() {
        return;
    }
    let target_gain = if !shared.is_normalization_enabled() {
        1.0
    } else if has_replay_gain {
        shared.normalization_gain()
    } else {
        loudness.process(samples)
    };
    apply_gain_ramp(samples, shared.channels(), *applied_gain, target_gain);
    *applied_gain = target_gain;
}

pub(crate) fn open_source(
    source: &str,
    cancel_handle: HttpCancelHandle,
) -> Result<(AudioReader, Option<HttpCancelHandle>)> {
    let (reader, cancel) = if source.starts_with("http://") || source.starts_with("https://") {
        let http = HttpAudioSource::new_with_cancel_handle(source, &cancel_handle)?;
        let reader = AudioReader::new(http)
            .with_context(|| format!("Failed to open network audio: {source}"))?;
        (reader, Some(cancel_handle))
    } else {
        let file =
            File::open(source).with_context(|| format!("Failed to open local file: {source}"))?;
        let reader = AudioReader::new(file)
            .with_context(|| format!("Failed to open local audio: {source}"))?;
        (reader, None)
    };

    Ok((reader, cancel))
}

fn build_player_resampler(
    reader: &AudioReader,
    target_rate: u32,
    target_channels: u16,
) -> Result<Resampler> {
    let player_opts = ResampleOptions::new()
        .sample_rate(target_rate as i32)
        .channels(i32::from(target_channels))
        .format::<f32>();
    reader
        .build_resampler(player_opts)
        .with_context(|| "Failed to create the playback resampler")
}

fn build_resamplers(
    reader: &AudioReader,
    target_rate: u32,
    target_channels: u16,
) -> Result<(Resampler, Resampler)> {
    let player_resampler = build_player_resampler(reader, target_rate, target_channels)?;

    let fft_opts = ResampleOptions::new()
        .sample_rate(FFT_TARGET_SAMPLE_RATE as i32)
        .channels(i32::from(FFT_CHANNELS))
        .format::<f32>();
    let fft_resampler = reader
        .build_resampler(fft_opts)
        .with_context(|| "Failed to create the FFT resampler")?;

    Ok((player_resampler, fft_resampler))
}

fn run_decoding_loop(data: &mut DecoderData, shared: &Shared) {
    let mut had_success = false;

    loop {
        if !shared.wait_for_space() {
            return;
        }

        match data.reader.receive_frame() {
            Ok(Some(frame)) => {
                if data.player_resampler.process::<f32>(Some(&frame)).is_err() {
                    debug!("Playback resampler processing failed; ending decode");
                    shared.mark_decode_failed();
                    return;
                }
                let mut player_samples = shared.take_player_buffer();
                player_samples.extend_from_slice(data.player_resampler.output_as::<f32>());

                if data.fft_resampler.process::<f32>(Some(&frame)).is_err() {
                    debug!("FFT resampler processing failed; ending decode");
                    shared.recycle_player_buffer(player_samples);
                    shared.mark_decode_failed();
                    return;
                }
                let mut fft_samples = shared.take_fft_buffer();
                fft_samples.extend_from_slice(data.fft_resampler.output_as::<f32>());

                if player_samples.is_empty() && fft_samples.is_empty() {
                    shared.recycle_player_buffer(player_samples);
                    shared.recycle_fft_buffer(fft_samples);
                    continue;
                }
                had_success = true;

                shared.push(AudioChunk {
                    source_sample_count: player_samples.len() as u64,
                    player_samples,
                    fft_samples,
                });
            }
            Ok(None) | Err(AudioError::Eof) => {
                let _ = data.player_resampler.process::<f32>(None);
                let _ = data.fft_resampler.process::<f32>(None);
                let mut player_samples = shared.take_player_buffer();
                player_samples.extend_from_slice(data.player_resampler.output_as::<f32>());
                let mut fft_samples = shared.take_fft_buffer();
                fft_samples.extend_from_slice(data.fft_resampler.output_as::<f32>());
                if !player_samples.is_empty() || !fft_samples.is_empty() {
                    shared.push(AudioChunk {
                        source_sample_count: player_samples.len() as u64,
                        player_samples,
                        fft_samples,
                    });
                } else {
                    shared.recycle_player_buffer(player_samples);
                    shared.recycle_fft_buffer(fft_samples);
                }
                return;
            }
            Err(e) => {
                if shared.is_stopping() {
                    debug!(error = %e, "Decoder thread exited after receiving a stop signal");
                    return;
                }
                let io_failure = match &e {
                    AudioError::Io(_) => true,
                    AudioError::FFmpeg(code, _) => *code == AVERROR_EIO,
                    _ => false,
                };
                shared.mark_decode_failed();
                debug!(error = %e, had_success, io_failure, "Decoder thread ended unexpectedly");
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::PopResult;
    use std::io::Cursor;

    fn mono_wav() -> Vec<u8> {
        let sample_rate = 48_000_u32;
        let frames = 1024_u32;
        let data_size = frames * 2;
        let mut bytes = Vec::with_capacity(44 + data_size as usize);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_size).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16_u32.to_le_bytes());
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        bytes.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        bytes.extend_from_slice(&2_u16.to_le_bytes());
        bytes.extend_from_slice(&16_u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_size.to_le_bytes());
        bytes.resize(44 + data_size as usize, 0);
        bytes
    }

    #[test]
    fn panic_marks_decode_failed_and_finishes_source() {
        let shared = Shared::new(48_000, DEFAULT_OUTPUT_CHANNELS);

        run_decode_safely(&shared, || panic!("模拟解码 panic"));

        assert!(shared.is_decode_failed());
        assert!(shared.pop_decoded().is_none());
        shared.mark_output_eof();
        assert!(matches!(shared.try_pop(), PopResult::Finished));
    }

    #[test]
    fn normal_completion_does_not_mark_decode_failed() {
        let shared = Shared::new(48_000, DEFAULT_OUTPUT_CHANNELS);

        run_decode_safely(&shared, || {});

        assert!(!shared.is_decode_failed());
        assert!(shared.pop_decoded().is_none());
        shared.mark_output_eof();
        assert!(matches!(shared.try_pop(), PopResult::Finished));
    }

    #[test]
    fn dsp_applies_equalizer_and_limiter_before_output() {
        let equalizer = Mutex::new(Equalizer::new(48_000, 2));
        equalizer.lock().set_enabled(true);
        equalizer.lock().set_preamp_db(12.0);
        let tempo = Mutex::new(StretchProcessor::new(2, 48_000));
        let shared = Shared::new(48_000, 2);
        let mut limiter = OutputLimiter::new();
        let mut scratch = Vec::new();

        let processed = process_audio_chunk(
            AudioChunk {
                player_samples: vec![0.8, -0.8],
                fft_samples: Vec::new(),
                source_sample_count: 2,
            },
            &equalizer,
            &tempo,
            &mut limiter,
            &mut scratch,
            &shared,
        )
        .unwrap();

        assert!(processed
            .player_samples
            .iter()
            .all(|sample| sample.abs() <= OUTPUT_CEILING + 1e-6));
    }

    #[test]
    fn tempo_changes_output_length_but_preserves_source_count() {
        let equalizer = Mutex::new(Equalizer::new(48_000, 2));
        let tempo = Mutex::new(StretchProcessor::new(2, 48_000));
        let shared = Shared::new(48_000, 2);
        tempo.lock().set_speed(2.0);
        let mut limiter = OutputLimiter::new();
        let mut scratch = Vec::new();
        let input = vec![0.1; 4096];

        let processed = process_audio_chunk(
            AudioChunk {
                source_sample_count: input.len() as u64,
                player_samples: input,
                fft_samples: Vec::new(),
            },
            &equalizer,
            &tempo,
            &mut limiter,
            &mut scratch,
            &shared,
        )
        .unwrap();

        assert_eq!(processed.source_sample_count, 4096);
        assert_eq!(processed.player_samples.len(), 2048);
    }

    #[test]
    fn cancelled_decoder_cannot_configure_or_process_shared_dsp() {
        let equalizer = Mutex::new(Equalizer::new(48_000, 2));
        let tempo = Mutex::new(StretchProcessor::new(2, 48_000));
        let obsolete = Shared::new(44_100, 1);
        let current = Shared::new(48_000, 2);
        obsolete.stop();

        configure_processing(&current, &equalizer, &tempo).unwrap();
        assert!(configure_processing(&obsolete, &equalizer, &tempo).is_err());

        let mut limiter = OutputLimiter::new();
        let mut scratch = Vec::new();
        assert!(process_audio_chunk(
            AudioChunk {
                player_samples: vec![0.25],
                fft_samples: Vec::new(),
                source_sample_count: 1,
            },
            &equalizer,
            &tempo,
            &mut limiter,
            &mut scratch,
            &obsolete,
        )
        .is_none());
    }

    #[test]
    fn limiter_uses_one_gain_for_the_whole_multichannel_frame() {
        let mut limiter = OutputLimiter::new();
        let original = [2.0_f32, 1.0, 0.5, -0.5, -1.0, -2.0];
        let mut samples = original;

        limiter.process(&mut samples, 6);

        let gain = samples[0] / original[0];
        for (actual, input) in samples.iter().zip(original) {
            assert!((actual / input - gain).abs() < 1e-6);
        }
        assert!(samples.iter().all(|sample| sample.abs() <= OUTPUT_CEILING));
    }

    #[test]
    fn normalization_gain_changes_are_ramped_per_frame() {
        let mut samples = [1.0_f32; 8];

        apply_gain_ramp(&mut samples, 2, 1.0, 0.5);

        assert_eq!(samples[0], samples[1]);
        assert_eq!(samples[6], samples[7]);
        assert!((samples[0] - 0.875).abs() < 1e-6);
        assert!((samples[6] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn unity_gain_preserves_samples_bit_for_bit() {
        let original = [0.0_f32, -0.0, 0.123, -0.456, f32::MIN_POSITIVE, 1.0];
        let mut samples = original;

        apply_gain_ramp(&mut samples, 2, 1.0, 1.0);

        assert_eq!(samples.map(f32::to_bits), original.map(f32::to_bits));
    }

    #[test]
    fn playback_and_fft_resamplers_use_independent_channel_counts() {
        let mut reader = AudioReader::new(Cursor::new(mono_wav())).unwrap();
        assert_eq!(reader.source_info().channels, 1);
        let (mut player_resampler, mut fft_resampler) =
            build_resamplers(&reader, 48_000, 6).unwrap();
        let frame = reader.receive_frame().unwrap().unwrap();

        player_resampler.process::<f32>(Some(&frame)).unwrap();
        fft_resampler.process::<f32>(Some(&frame)).unwrap();

        let player_samples = player_resampler.output_as::<f32>();
        let fft_samples = fft_resampler.output_as::<f32>();
        assert!(!player_samples.is_empty());
        assert!(!fft_samples.is_empty());
        assert_eq!(player_samples.len() % 6, 0);
        assert_eq!(fft_samples.len() % usize::from(FFT_CHANNELS), 0);
    }
}
