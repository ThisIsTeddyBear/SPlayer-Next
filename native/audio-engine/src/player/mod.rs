use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

use anyhow::Result;
use ffmpeg_audio::HttpCancelHandle;
use parking_lot::Mutex;
use tracing::{debug, info};

use crate::audio_output::{AudioOutput, OutputFailureCallback};
use crate::decoder;
use crate::equalizer::{Equalizer, EQ_BAND_COUNT};
use crate::fft::FftAnalyzer;
use crate::playback::PlaybackHandle;
use crate::shared::Shared;
use crate::tempo::StretchProcessor;

mod background;
mod events;
mod transition;

#[cfg(test)]
use events::playback_completion_event;
pub use events::{EventEmitter, PlayerEvent, PlayerState};
pub use transition::{LoadedPlayback, SeekTake};

struct ProcessingState {
    volume: f32,
    fade_duration_ms: u64,
    normalization_enabled: bool,
    equalizer_enabled: bool,
    speed: f32,
    pitch: i8,
    pitch_sync: bool,
}

pub struct InnerPlayer {
    output: Option<AudioOutput>,
    playback: Option<Arc<PlaybackHandle>>,
    shared: Option<Arc<Shared>>,
    decoder_thread: Option<JoinHandle<decoder::DecoderData>>,
    fft: Arc<FftAnalyzer>,
    audio_duration: f64,
    cover_raw: Option<Vec<u8>>,
    state: PlayerState,
    seek_base: f64,
    current_source: Option<String>,
    target_volume: f32,
    fade_duration_ms: u64,
    cover_cache_dir: Option<String>,
    event_callback: Option<EventEmitter>,
    position_timer_stop: Option<Arc<AtomicBool>>,
    position_timer_handle: Option<JoinHandle<()>>,
    fade_cancel: Option<Arc<AtomicBool>>,
    fade_handle: Option<JoinHandle<()>>,
    fft_enabled: Arc<AtomicBool>,
    fft_timer_stop: Option<Arc<AtomicBool>>,
    fft_timer_handle: Option<JoinHandle<()>>,
    selected_device: Option<String>,
    exclusive_audio: bool,
    normalization_enabled: bool,
    equalizer: Arc<Mutex<Equalizer>>,
    tempo: Arc<Mutex<StretchProcessor>>,
    load_token: Arc<AtomicU64>,
    output_generation: Arc<AtomicU64>,
    original_sample_rate: u32,
    original_channels: u16,
    original_bits_per_sample: u32,
    pending_load_handle: Option<HttpCancelHandle>,
    pending_shared: Option<Arc<Shared>>,
    exclusive_restore: Option<ProcessingState>,
}

const _: fn() = || {
    fn assert_send<T: Send>() {}
    assert_send::<InnerPlayer>();
};

impl InnerPlayer {
    fn ensure_output(&mut self, requested_sample_rate: Option<u32>) -> Result<&AudioOutput> {
        if self.output.is_none() {
            let generation = self.reserve_output_generation();
            let on_failure = self.make_failure_callback(generation);
            self.output = Some(AudioOutput::new(
                self.selected_device.as_deref(),
                requested_sample_rate,
                None,
                None,
                self.exclusive_audio,
                generation,
                on_failure,
            )?);
        }
        self.output
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("ensure_output postcondition was violated"))
    }

    pub fn make_failure_callback(&self, generation: u64) -> OutputFailureCallback {
        let Some(cb) = self.event_callback.as_ref().map(Arc::clone) else {
            return std::sync::Arc::new(|| {});
        };
        let active_generation = Arc::clone(&self.output_generation);
        std::sync::Arc::new(move || {
            if active_generation.load(Ordering::Acquire) == generation {
                cb(PlayerEvent::OutputFailed);
            }
        })
    }

    pub fn reserve_output_generation(&self) -> u64 {
        self.output_generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn is_output_generation_current(&self, generation: u64) -> bool {
        self.output_generation.load(Ordering::Acquire) == generation
    }

    pub fn output_sample_rate(&self) -> u32 {
        self.output
            .as_ref()
            .map(|out| out.sample_rate())
            .unwrap_or(decoder::DEFAULT_TARGET_SAMPLE_RATE)
    }

    pub fn output_channels(&self) -> u16 {
        self.output
            .as_ref()
            .map(AudioOutput::channels)
            .unwrap_or(decoder::DEFAULT_OUTPUT_CHANNELS)
    }

    pub fn new() -> Result<Self> {
        let output = None;
        let initial_rate = decoder::DEFAULT_TARGET_SAMPLE_RATE;
        debug!("InnerPlayer created");

        Ok(Self {
            output,
            playback: None,
            shared: None,
            decoder_thread: None,
            fft: Arc::new(FftAnalyzer::new()),
            audio_duration: 0.0,
            cover_raw: None,
            state: PlayerState::Idle,
            seek_base: 0.0,
            current_source: None,
            target_volume: 1.0,
            fade_duration_ms: 200,
            cover_cache_dir: None,
            event_callback: None,
            position_timer_stop: None,
            position_timer_handle: None,
            fade_cancel: None,
            fade_handle: None,
            fft_enabled: Arc::new(AtomicBool::new(false)),
            fft_timer_stop: None,
            fft_timer_handle: None,
            selected_device: None,
            exclusive_audio: false,
            normalization_enabled: false,
            equalizer: Arc::new(Mutex::new(Equalizer::new(
                initial_rate,
                decoder::DEFAULT_OUTPUT_CHANNELS,
            ))),
            tempo: Arc::new(Mutex::new(StretchProcessor::new(
                decoder::DEFAULT_OUTPUT_CHANNELS,
                initial_rate,
            ))),
            load_token: Arc::new(AtomicU64::new(0)),
            output_generation: Arc::new(AtomicU64::new(0)),
            original_sample_rate: decoder::DEFAULT_TARGET_SAMPLE_RATE,
            original_channels: decoder::DEFAULT_OUTPUT_CHANNELS,
            original_bits_per_sample: 24,
            pending_load_handle: None,
            pending_shared: None,
            exclusive_restore: None,
        })
    }

    pub fn set_output_device(&mut self, device_id: Option<String>) {
        info!(device = ?device_id, "Switching output device");
        if self.selected_device != device_id {
            self.reserve_output_generation();
        }
        self.selected_device = device_id;
    }

    pub fn selected_device(&self) -> Option<&str> {
        self.selected_device.as_deref()
    }

    pub fn set_exclusive_audio(&mut self, enabled: bool) {
        if enabled == self.exclusive_audio {
            return;
        }
        self.reserve_output_generation();
        self.exclusive_audio = enabled;
        if enabled {
            let equalizer_enabled = self.equalizer.lock().enabled();
            let (speed, pitch, pitch_sync) = {
                let tempo = self.tempo.lock();
                (tempo.speed(), tempo.pitch(), tempo.pitch_sync())
            };
            self.exclusive_restore = Some(ProcessingState {
                volume: self.target_volume,
                fade_duration_ms: self.fade_duration_ms,
                normalization_enabled: self.normalization_enabled,
                equalizer_enabled,
                speed,
                pitch,
                pitch_sync,
            });
            self.cancel_fade();
            self.target_volume = 1.0;
            self.fade_duration_ms = 0;
            if let Some(playback) = &self.playback {
                playback.set_volume(1.0);
            }
            self.set_normalization_enabled(false);
            self.equalizer.lock().set_enabled(false);
            self.equalizer.lock().reset_state();
            let mut tempo = self.tempo.lock();
            tempo.set_speed(1.0);
            tempo.set_pitch(0);
            tempo.set_pitch_sync(true);
            tempo.reset();
        } else if let Some(state) = self.exclusive_restore.take() {
            self.target_volume = state.volume;
            self.fade_duration_ms = state.fade_duration_ms;
            self.set_normalization_enabled(state.normalization_enabled);
            let mut equalizer = self.equalizer.lock();
            equalizer.set_enabled(state.equalizer_enabled);
            equalizer.reset_state();
            drop(equalizer);
            let mut tempo = self.tempo.lock();
            tempo.set_speed(state.speed);
            tempo.set_pitch(state.pitch);
            tempo.set_pitch_sync(state.pitch_sync);
            tempo.reset();
        }
    }

    pub fn exclusive_audio(&self) -> bool {
        self.exclusive_audio
    }

    pub fn bit_perfect_active(&self) -> bool {
        self.exclusive_audio
            && self
                .shared
                .as_ref()
                .is_some_and(|shared| shared.is_bit_perfect())
            && self
                .output
                .as_ref()
                .is_some_and(AudioOutput::is_bit_perfect)
    }

    pub fn set_event_callback(&mut self, cb: EventEmitter) {
        self.stop_position_timer();
        self.stop_fft_timer();
        self.cancel_fade();
        self.event_callback = Some(cb);
    }

    fn emit(&self, event: PlayerEvent) {
        if let Some(cb) = &self.event_callback {
            cb(event);
        }
    }

    pub fn emit_source_error(&self) {
        self.emit(PlayerEvent::SourceError);
    }

    pub fn set_cover_cache_dir(&mut self, dir: String) {
        self.cover_cache_dir = Some(dir);
    }

    pub fn cover_cache_dir(&self) -> Option<&str> {
        self.cover_cache_dir.as_deref()
    }

    pub fn current_source(&self) -> Option<&str> {
        self.current_source.as_deref()
    }

    pub fn play(&mut self) -> Result<Option<String>> {
        if self.state == PlayerState::Playing && self.is_finished() {
            self.stop_internal();
            self.state = PlayerState::Stopped;
        }

        match self.state {
            PlayerState::Playing => Ok(None),
            PlayerState::Paused => {
                if self.playback.is_none() || self.decoder_thread.is_none() {
                    return Ok(self.current_source.clone());
                }

                self.cancel_fade();
                let mut fade_from = 0.0;
                if let Some(ref playback) = self.playback {
                    if self.exclusive_audio {
                        playback.set_volume(1.0);
                    } else {
                        fade_from = playback.volume();
                    }
                    playback.play()?;
                }

                self.state = PlayerState::Playing;
                self.emit(PlayerEvent::StateChanged {
                    state: PlayerState::Playing,
                });
                self.start_position_timer();
                self.start_fft_timer();

                if !self.exclusive_audio {
                    self.start_fade(fade_from, self.target_volume, None);
                }
                Ok(None)
            }
            PlayerState::Stopped | PlayerState::Idle => Ok(self.current_source.clone()),
        }
    }

    pub fn pause(&mut self) {
        if self.state != PlayerState::Playing {
            return;
        }
        if self.exclusive_audio {
            self.pause_immediately();
            return;
        }

        self.cancel_fade();
        self.state = PlayerState::Paused;
        self.emit(PlayerEvent::StateChanged {
            state: PlayerState::Paused,
        });

        let fade_from = self
            .playback
            .as_ref()
            .map_or(self.target_volume, |playback| playback.volume());
        let playback_for_callback = self.playback.as_ref().map(Arc::clone);
        self.start_fade(
            fade_from,
            0.0,
            Some(Box::new(move || {
                if let Some(playback) = playback_for_callback {
                    playback.pause();
                }
            })),
        );

        self.stop_position_timer();
        self.stop_fft_timer();
    }

    pub fn pause_immediately(&mut self) {
        if self.state != PlayerState::Playing {
            return;
        }
        self.cancel_fade();
        if let Some(ref playback) = self.playback {
            playback.pause();
        }
        self.state = PlayerState::Paused;
        self.emit(PlayerEvent::StateChanged {
            state: PlayerState::Paused,
        });
        self.stop_position_timer();
        self.stop_fft_timer();
    }

    pub fn enter_paused_for_recovery(&mut self) {
        if self.state != PlayerState::Paused {
            self.state = PlayerState::Paused;
            self.emit(PlayerEvent::StateChanged {
                state: PlayerState::Paused,
            });
        }
    }

    pub fn stop(&mut self) {
        self.load_token.fetch_add(1, Ordering::AcqRel);
        self.output_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(handle) = self.pending_load_handle.take() {
            handle.cancel();
        }
        self.stop_internal();
        self.current_source = None;
        self.state = PlayerState::Stopped;
        self.emit(PlayerEvent::StateChanged {
            state: PlayerState::Stopped,
        });
    }

    fn stop_internal(&mut self) {
        self.stop_pending_playback();
        self.cancel_fade();
        self.stop_position_timer();
        self.stop_fft_timer();
        if let Some(ref shared) = self.shared {
            shared.stop();
        }
        if let Some(playback) = self.playback.take() {
            playback.stop();
        }
        if let Some(handle) = self.decoder_thread.take() {
            let _ = handle.join();
        }
        if let Some(ref shared) = self.shared {
            shared.drain_buffer();
        }
        self.shared = None;
        self.cover_raw = None;
        self.seek_base = 0.0;
    }

    fn stop_pending_playback(&mut self) {
        if let Some(shared) = self.pending_shared.take() {
            shared.stop();
        }
    }

    pub fn set_volume(&mut self, volume: f32) {
        if self.exclusive_audio {
            self.target_volume = 1.0;
            if let Some(playback) = &self.playback {
                playback.set_volume(1.0);
            }
            return;
        }
        if !volume.is_finite() {
            return;
        }
        let volume = volume.clamp(0.0, 1.0);
        self.target_volume = volume;
        if let Some(ref playback) = self.playback {
            playback.set_volume(volume);
        }
    }

    pub fn volume(&self) -> f32 {
        self.target_volume
    }

    pub fn set_fade_duration(&mut self, duration_ms: u64) {
        if self.exclusive_audio {
            self.fade_duration_ms = 0;
            return;
        }
        self.fade_duration_ms = duration_ms;
    }

    pub fn fade_duration(&self) -> u64 {
        self.fade_duration_ms
    }

    pub fn position(&self) -> f64 {
        match &self.shared {
            Some(shared) => self.seek_base + shared.consumed_position(),
            None => self.seek_base,
        }
    }

    pub fn duration(&self) -> f64 {
        self.audio_duration
    }

    pub fn state(&self) -> PlayerState {
        if self.state == PlayerState::Playing && self.is_finished() {
            PlayerState::Stopped
        } else {
            self.state
        }
    }

    pub fn fft_data(&self) -> (Vec<f32>, Vec<f32>) {
        self.fft.analyze()
    }

    pub fn cover_raw(&self) -> Option<&[u8]> {
        self.cover_raw.as_deref()
    }

    pub fn is_finished(&self) -> bool {
        match (&self.shared, &self.playback) {
            (Some(shared), Some(_)) => shared.is_all_consumed(),
            _ => false,
        }
    }

    pub fn set_normalization_enabled(&mut self, enabled: bool) {
        let enabled = enabled && !self.exclusive_audio;
        self.normalization_enabled = enabled;
        for shared in [self.shared.as_ref(), self.pending_shared.as_ref()]
            .into_iter()
            .flatten()
        {
            shared.set_normalization_enabled(enabled);
        }
    }

    pub fn normalization_enabled(&self) -> bool {
        self.normalization_enabled
    }

    pub fn set_equalizer_enabled(&mut self, enabled: bool) {
        if self.exclusive_audio {
            self.equalizer.lock().set_enabled(false);
            return;
        }
        self.equalizer.lock().set_enabled(enabled);
    }

    pub fn equalizer_enabled(&self) -> bool {
        self.equalizer.lock().enabled()
    }

    pub fn set_equalizer_bands(&mut self, gains_db: &[f32]) {
        self.equalizer.lock().set_band_gains(gains_db);
    }

    pub fn equalizer_bands(&self) -> [f32; EQ_BAND_COUNT] {
        self.equalizer.lock().band_gains_db()
    }

    pub fn set_preamp_gain(&mut self, db: f32) {
        self.equalizer.lock().set_preamp_db(db);
    }

    pub fn preamp_gain(&self) -> f32 {
        self.equalizer.lock().preamp_db()
    }

    pub fn set_speed(&mut self, speed: f32) {
        if self.exclusive_audio {
            return;
        }
        self.tempo.lock().set_speed(speed);
    }

    pub fn set_pitch(&mut self, semitones: i8) {
        if self.exclusive_audio {
            return;
        }
        self.tempo.lock().set_pitch(semitones);
    }

    pub fn set_pitch_sync(&mut self, sync: bool) {
        if self.exclusive_audio {
            return;
        }
        self.tempo.lock().set_pitch_sync(sync);
    }

    pub fn speed(&self) -> f32 {
        self.tempo.lock().speed()
    }

    pub fn pitch(&self) -> i8 {
        self.tempo.lock().pitch()
    }

    pub fn pitch_sync(&self) -> bool {
        self.tempo.lock().pitch_sync()
    }

    pub fn stream_info(&self) -> Option<crate::bindings::JsAudioStreamInfo> {
        let output = self.output.as_ref()?;
        let tempo = self.tempo.lock();
        let is_tempo_active = !tempo.is_bypass();
        let speed = f64::from(tempo.speed());
        drop(tempo);
        let bit_perfect_active = self.bit_perfect_active();
        Some(crate::bindings::JsAudioStreamInfo {
            is_exclusive: output.is_exclusive(),
            bit_perfect_active,
            output_sample_rate: output.sample_rate(),
            output_channels: u32::from(output.channels()),
            output_bits: output.output_bits(),
            output_format: output.output_format(),
            source_sample_rate: self.original_sample_rate,
            source_channels: u32::from(self.original_channels),
            source_bits: self.original_bits_per_sample,
            is_resampling: output.sample_rate() != self.original_sample_rate,
            is_equalizer_active: self.equalizer.lock().enabled(),
            is_tempo_active,
            is_normalization_active: self.normalization_enabled,
            is_limiter_active: !bit_perfect_active,
            speed,
        })
    }
}

impl Drop for InnerPlayer {
    fn drop(&mut self) {
        self.load_token.fetch_add(1, Ordering::AcqRel);
        self.output_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(handle) = self.pending_load_handle.take() {
            handle.cancel();
        }
        self.stop_internal();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn dropping_player_stops_shared_playback() {
        let shared = Shared::new(48_000, 2);
        let mut player = InnerPlayer::new().unwrap();
        player.shared = Some(Arc::clone(&shared));

        drop(player);

        assert!(shared.is_stopping());
    }

    #[test]
    fn superseded_seek_cannot_reset_the_cancel_handle() {
        let mut player = InnerPlayer::new().unwrap();
        let handle = HttpCancelHandle::new();
        let (_, token) = player.take_for_async_load(handle.clone());
        assert!(player.prepare_decoder_seek(token, Some(handle.clone())));

        player.stop();
        assert!(!player.prepare_decoder_seek(token, Some(handle)));
    }

    #[test]
    fn superseded_pending_playback_is_stopped_before_the_next_dsp_setup() {
        let mut player = InnerPlayer::new().unwrap();
        let (_, first_token) = player.take_for_async_load(HttpCancelHandle::new());
        let first = Shared::new(44_100, 2);
        assert!(player.register_pending_playback(first_token, &first));

        let (_, second_token) = player.take_for_async_load(HttpCancelHandle::new());
        let second = Shared::new(48_000, 2);
        assert!(first.is_stopping());
        assert!(!player.register_pending_playback(first_token, &first));
        assert!(player.register_pending_playback(second_token, &second));
        player.set_normalization_enabled(true);
        assert!(second.is_normalization_enabled());

        player.stop();
        assert!(second.is_stopping());
        assert!(player.pending_shared.is_none());
    }

    #[test]
    fn output_configuration_changes_invalidate_inflight_output() {
        let mut player = InnerPlayer::new().unwrap();
        let (_, token) = player.take_for_async_load(HttpCancelHandle::new());
        let generation = player.reserve_output_generation();
        player.set_output_device(Some("test-device".into()));
        assert!(!player.is_output_generation_current(generation));
        assert!(player.is_load_token_current(token));

        let generation = player.reserve_output_generation();
        player.set_exclusive_audio(true);
        assert!(!player.is_output_generation_current(generation));
        assert!(player.is_load_token_current(token));
    }

    #[test]
    fn fft_timer_exits_after_natural_completion() {
        use std::thread;
        use std::time::{Duration, Instant};

        let shared = Shared::new(48_000, 2);
        let mut player = InnerPlayer::new().unwrap();
        player.shared = Some(Arc::clone(&shared));
        player.set_event_callback(Arc::new(|_| {}));
        player.set_fft_enabled(true);
        player.start_fft_timer();

        shared.mark_all_consumed();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !player.fft_timer_handle.as_ref().unwrap().is_finished() && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(10));
        }
        let finished = player.fft_timer_handle.as_ref().unwrap().is_finished();
        player.stop_fft_timer();
        assert!(finished);
    }

    #[test]
    fn decode_failure_mid_stream_emits_source_error() {
        let shared = Shared::new(48_000, 2);
        shared.mark_decode_failed();

        assert!(matches!(
            playback_completion_event(&shared, 120.0, 30.0),
            PlayerEvent::SourceError
        ));
    }

    #[test]
    fn decode_failure_near_end_is_treated_as_ended() {
        let shared = Shared::new(48_000, 2);
        shared.mark_decode_failed();

        assert!(matches!(
            playback_completion_event(&shared, 120.0, 118.0),
            PlayerEvent::Ended
        ));
    }

    #[test]
    fn unknown_duration_failure_emits_source_error() {
        let shared = Shared::new(48_000, 2);
        shared.mark_decode_failed();

        assert!(matches!(
            playback_completion_event(&shared, 0.0, 30.0),
            PlayerEvent::SourceError
        ));
    }

    #[test]
    fn stale_output_failure_callback_is_ignored() {
        let mut player = InnerPlayer::new().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_event = Arc::clone(&calls);
        player.set_event_callback(Arc::new(move |event| {
            if matches!(event, PlayerEvent::OutputFailed) {
                calls_for_event.fetch_add(1, Ordering::Relaxed);
            }
        }));

        let generation = player.reserve_output_generation();
        let callback = player.make_failure_callback(generation);
        callback();
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        player.stop();
        callback();
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn exclusive_mode_restores_processing_settings_when_disabled() {
        let mut player = InnerPlayer::new().unwrap();
        player.set_volume(0.4);
        player.set_fade_duration(350);
        player.set_normalization_enabled(true);
        player.set_equalizer_enabled(true);
        player.set_speed(1.25);
        player.set_pitch(3);
        player.set_pitch_sync(true);

        player.set_exclusive_audio(true);
        assert_eq!(player.volume(), 1.0);
        assert_eq!(player.fade_duration(), 0);
        assert!(!player.normalization_enabled());
        assert!(!player.equalizer_enabled());
        assert_eq!(player.speed(), 1.0);

        player.set_exclusive_audio(false);
        assert_eq!(player.volume(), 0.4);
        assert_eq!(player.fade_duration(), 350);
        assert!(player.normalization_enabled());
        assert!(player.equalizer_enabled());
        assert_eq!(player.speed(), 1.25);
        assert_eq!(player.pitch(), 3);
        assert!(player.pitch_sync());
    }
}
