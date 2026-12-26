use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use ffmpeg_audio::HttpCancelHandle;
use parking_lot::Mutex;

use crate::audio_output::{AudioOutput, OutputSampleSource, OutputStream};
use crate::decoder::{self, DecoderData};
use crate::equalizer::Equalizer;
use crate::fft::FftAnalyzer;
use crate::metadata::AudioMetadata;
use crate::shared::Shared;
use crate::source::DecoderSource;
use crate::tempo::StretchProcessor;

use super::mixer::{
    bass_swap_gains, clamp_tempo_ratio, equal_power_gains, restore_speed, vocal_duck_gain,
    BassSplitter, MasterLimiter,
};

const BLOCK_FRAMES: usize = 256;
const COMMAND_ACK_TIMEOUT: Duration = Duration::from_millis(150);
const MONITOR_TICK: Duration = Duration::from_millis(50);
const POSITION_EVENT_INTERVAL: Duration = Duration::from_millis(200);

pub(crate) const PHASE_IDLE: u8 = 0;
pub(crate) const PHASE_PLAYING: u8 = 1;
pub(crate) const PHASE_MIXING: u8 = 2;
pub(crate) const PHASE_ENDED: u8 = 3;

#[derive(Clone, Debug)]
pub(crate) struct DjEvent {
    pub event_type: String,
    pub state: Option<String>,
    pub active_deck: Option<usize>,
    pub phase: Option<u8>,
    pub position_ms: Option<f64>,
    pub duration_ms: Option<f64>,
    pub progress: Option<f32>,
    pub transition_kind: Option<String>,
    pub track_id: Option<String>,
    pub outgoing_track_id: Option<String>,
    pub incoming_track_id: Option<String>,
}

impl DjEvent {
    pub fn state(state: &str) -> Self {
        Self {
            event_type: "stateChanged".to_string(),
            state: Some(state.to_string()),
            active_deck: None,
            phase: None,
            position_ms: None,
            duration_ms: None,
            progress: None,
            transition_kind: None,
            track_id: None,
            outgoing_track_id: None,
            incoming_track_id: None,
        }
    }
}

pub(crate) type DjEventEmitter = Arc<dyn Fn(DjEvent) + Send + Sync + 'static>;

#[derive(Default)]
struct DeckMonitorMeta {
    track_id: Option<String>,
    source: String,
    duration_ms: f64,
}

struct MonitorShared {
    decks: [DeckMonitorMeta; 2],
    active_deck: usize,
    transition_kind: Option<String>,
    playing: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct MixPlan {
    pub kind: String,
    pub duration_ms: f64,
    pub mix_start_ms: f64,
    pub incoming_tempo_ratio: f32,
    pub restore_tempo_ms: f64,
    pub bass_swap: bool,
    pub vocal_ducking: bool,
    pub fade_curve_exponent: f32,
    pub beat_matched: bool,
}

impl MixPlan {
    pub fn normalized(mut self) -> Self {
        if !self.duration_ms.is_finite() {
            self.duration_ms = 0.0;
        }
        self.duration_ms = self.duration_ms.max(0.0);
        if !self.mix_start_ms.is_finite() {
            self.mix_start_ms = 0.0;
        }
        self.mix_start_ms = self.mix_start_ms.max(0.0);
        self.incoming_tempo_ratio = clamp_tempo_ratio(self.incoming_tempo_ratio);
        if !self.restore_tempo_ms.is_finite() {
            self.restore_tempo_ms = 0.0;
        }
        self.restore_tempo_ms = self.restore_tempo_ms.clamp(0.0, 60_000.0);
        if !self.fade_curve_exponent.is_finite() {
            self.fade_curve_exponent = 1.0;
        }
        self
    }
}

pub(crate) struct DeckLoadOptions {
    pub source: String,
    pub start_ms: f64,
    pub cue: Option<(f64, f64)>,
    pub gain: f32,
    pub tempo: f32,
    pub track_id: Option<String>,
    pub activate: bool,
    pub cover_cache_dir: Option<String>,
}

pub(crate) struct LoadedDeckInfo {
    pub metadata: AudioMetadata,
    pub duration_ms: f64,
}

struct MixerDeck {
    cue_end_ms: Option<f64>,
    reader: DecoderSource,
    shared: Arc<Shared>,
    tempo_proc: Arc<Mutex<StretchProcessor>>,
    bass: BassSplitter,
    gain: f32,
    start_ms: f64,
    duration_ms: f64,
    source_ms: f64,
    tempo: f32,
    current_speed: f32,
    track_id: Option<String>,
    source: String,
    finished: bool,
}

impl MixerDeck {
    fn pull_frame(&mut self, channels: usize, out: &mut [f32]) -> bool {
        if self.finished || self.cue_end_ms.is_some_and(|end| self.source_ms >= end) {
            self.finished = true;
            out[..channels].fill(0.0);
            return false;
        }
        for sample in out.iter_mut().take(channels) {
            match self.reader.next() {
                Some(value) => *sample = if value.is_finite() { value } else { 0.0 },
                None => {
                    self.finished = true;
                    out[..channels].fill(0.0);
                    return false;
                }
            }
        }
        true
    }
}

enum MixCommand {
    SetDeck {
        epoch: u64,
        slot: usize,
        deck: MixerDeck,
    },
    Activate {
        epoch: u64,
        slot: usize,
    },
    Unload {
        epoch: u64,
        slot: usize,
    },
    Schedule {
        epoch: u64,
        outgoing: usize,
        incoming: usize,
        plan: MixPlan,
    },
    ClearAutomation {
        epoch: u64,
    },
    SetTempo {
        epoch: u64,
        slot: usize,
        tempo: f32,
    },
}

pub(crate) struct MixerTelemetry {
    pub phase: AtomicU8,
    pub active_deck: AtomicU8,
    pub pos_a_bits: AtomicU64,
    pub pos_b_bits: AtomicU64,
    pub progress_bits: AtomicU32,
    pub ended: AtomicBool,
    pub source_error: AtomicBool,
    pub output_failed: AtomicBool,
    pub transition_completed: AtomicBool,
    pub applied_epoch: AtomicU64,
}

impl MixerTelemetry {
    fn new() -> Self {
        Self {
            phase: AtomicU8::new(PHASE_IDLE),
            active_deck: AtomicU8::new(0),
            pos_a_bits: AtomicU64::new(0.0_f64.to_bits()),
            pos_b_bits: AtomicU64::new(0.0_f64.to_bits()),
            progress_bits: AtomicU32::new(0.0_f32.to_bits()),
            ended: AtomicBool::new(false),
            source_error: AtomicBool::new(false),
            output_failed: AtomicBool::new(false),
            transition_completed: AtomicBool::new(false),
            applied_epoch: AtomicU64::new(0),
        }
    }

    fn position_ms(&self, slot: usize) -> f64 {
        let bits = if slot == 0 {
            self.pos_a_bits.load(Ordering::Relaxed)
        } else {
            self.pos_b_bits.load(Ordering::Relaxed)
        };
        f64::from_bits(bits)
    }

    fn set_position_ms(&self, slot: usize, value: f64) {
        let bits = value.to_bits();
        if slot == 0 {
            self.pos_a_bits.store(bits, Ordering::Relaxed);
        } else {
            self.pos_b_bits.store(bits, Ordering::Relaxed);
        }
    }

    pub fn progress(&self) -> f32 {
        f32::from_bits(self.progress_bits.load(Ordering::Relaxed))
    }

    fn set_progress(&self, value: f32) {
        self.progress_bits
            .store(value.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    }
}

#[derive(Clone)]
struct PendingPlan {
    outgoing: usize,
    incoming: usize,
    plan: MixPlan,
}

struct ActiveTransition {
    outgoing: usize,
    incoming: usize,
    plan: MixPlan,
    elapsed_frames: u64,
    duration_frames: u64,
}

struct RestoreRamp {
    slot: usize,
    elapsed_frames: u64,
    duration_frames: u64,
    from: f32,
    to: f32,
}

struct MixerScratch {
    a: Vec<f32>,
    b: Vec<f32>,
    low_a: Vec<f32>,
    high_a: Vec<f32>,
    low_b: Vec<f32>,
    high_b: Vec<f32>,
    mix: Vec<f32>,
}

impl MixerScratch {
    fn new(channels: usize) -> Self {
        Self {
            a: vec![0.0; channels],
            b: vec![0.0; channels],
            low_a: vec![0.0; channels],
            high_a: vec![0.0; channels],
            low_b: vec![0.0; channels],
            high_b: vec![0.0; channels],
            mix: vec![0.0; channels],
        }
    }
}

struct MixSource {
    rx: Receiver<MixCommand>,
    telemetry: Arc<MixerTelemetry>,
    sample_rate: u32,
    channels: usize,
    slots: [Option<MixerDeck>; 2],
    active: usize,
    pending_plan: Option<PendingPlan>,
    transition: Option<ActiveTransition>,
    restore: Option<RestoreRamp>,
    limiter: MasterLimiter,
    scratch: MixerScratch,
    buffer: Vec<f32>,
    buffer_pos: usize,
    write_pos: usize,
    last_pos_ms: [f64; 2],
    last_epoch: u64,
}

impl MixSource {
    fn new(
        rx: Receiver<MixCommand>,
        telemetry: Arc<MixerTelemetry>,
        sample_rate: u32,
        channels: u16,
    ) -> Self {
        let channels = usize::from(channels.max(1));
        Self {
            rx,
            telemetry,
            sample_rate,
            channels,
            slots: [None, None],
            active: 0,
            pending_plan: None,
            transition: None,
            restore: None,
            limiter: MasterLimiter::new(),
            scratch: MixerScratch::new(channels),
            buffer: Vec::new(),
            buffer_pos: 0,
            write_pos: 0,
            last_pos_ms: [0.0; 2],
            last_epoch: 0,
        }
    }

    fn drain_commands(&mut self) {
        while let Ok(command) = self.rx.try_recv() {
            match command {
                MixCommand::SetDeck { epoch, slot, mut deck } => {
                    let involves_transition = self
                        .transition
                        .as_ref()
                        .is_some_and(|tr| tr.outgoing == slot || tr.incoming == slot);
                    if involves_transition {
                        self.transition = None;
                        self.restore = None;
                        self.telemetry
                            .transition_completed
                            .store(false, Ordering::Release);
                    }
                    if self.active == slot {
                        self.pending_plan = None;
                        self.restore = None;
                        self.telemetry.ended.store(false, Ordering::Relaxed);
                        self.telemetry.source_error.store(false, Ordering::Relaxed);
                        self.telemetry
                            .transition_completed
                            .store(false, Ordering::Release);
                        deck.source_ms = deck.start_ms;
                        deck.finished = false;
                        deck.current_speed = deck.tempo;
                    }
                    // 替换前保存旧 deck 的最后位置
                    if let Some(old) = self.slots[slot].take() {
                        self.last_pos_ms[slot] = old.source_ms;
                    }
                    self.slots[slot] = Some(deck);
                    self.last_epoch = self.last_epoch.max(epoch);
                }
                MixCommand::Activate { epoch, slot } => {
                    self.activate_slot(slot);
                    self.last_epoch = self.last_epoch.max(epoch);
                }
                MixCommand::Unload { epoch, slot } => {
                    let involves_transition = self
                        .transition
                        .as_ref()
                        .is_some_and(|tr| tr.outgoing == slot || tr.incoming == slot);
                    if involves_transition {
                        self.transition = None;
                        self.restore = None;
                        self.telemetry
                            .transition_completed
                            .store(false, Ordering::Release);
                    }
                    if let Some(old) = self.slots[slot].take() {
                        old.shared.stop();
                        self.last_pos_ms[slot] = old.source_ms;
                    }
                    if self.active == slot {
                        self.pending_plan = None;
                        self.restore = None;
                    }
                    self.last_epoch = self.last_epoch.max(epoch);
                }
                MixCommand::Schedule {
                    epoch,
                    outgoing,
                    incoming,
                    plan,
                } => {
                    if self.slots[incoming].is_some() && self.slots[outgoing].is_some() {
                        self.pending_plan = Some(PendingPlan {
                            outgoing,
                            incoming,
                            plan: plan.normalized(),
                        });
                    }
                    self.last_epoch = self.last_epoch.max(epoch);
                }
                MixCommand::ClearAutomation { epoch } => {
                    self.pending_plan = None;
                    self.last_epoch = self.last_epoch.max(epoch);
                }
                MixCommand::SetTempo { epoch, slot, tempo } => {
                    let ratio = clamp_tempo_ratio(tempo);
                    if let Some(deck) = self.slots[slot].as_mut() {
                        deck.tempo = ratio;
                        deck.current_speed = ratio;
                        deck.tempo_proc.lock().set_speed(ratio);
                    }
                    if self.restore.as_ref().is_some_and(|r| r.slot == slot) {
                        self.restore = None;
                    }
                    self.last_epoch = self.last_epoch.max(epoch);
                }
            }
        }
        self.telemetry
            .applied_epoch
            .store(self.last_epoch, Ordering::Release);
    }

    fn activate_slot(&mut self, slot: usize) {
        if self.slots[slot].is_none() {
            return;
        }
        if self.active != slot {
            if let Some(old) = self.slots[self.active].take() {
                old.shared.stop();
                self.last_pos_ms[self.active] = old.source_ms;
            }
        }
        self.active = slot;
        self.pending_plan = None;
        self.transition = None;
        self.restore = None;
        self.telemetry.ended.store(false, Ordering::Relaxed);
        self.telemetry.source_error.store(false, Ordering::Relaxed);
        if let Some(deck) = self.slots[slot].as_mut() {
            deck.finished = false;
            deck.current_speed = deck.tempo;
            deck.tempo_proc.lock().set_speed(deck.tempo);
        }
    }

    fn update_restore_ramp(&mut self) {
        let Some(mut restore) = self.restore.take() else {
            return;
        };
        let elapsed_ms = restore.elapsed_frames as f64 * 1000.0 / self.sample_rate as f64;
        let duration_ms = restore.duration_frames as f64 * 1000.0 / self.sample_rate as f64;
        let speed = restore_speed(elapsed_ms, duration_ms, restore.from, restore.to);
        if let Some(deck) = self.slots[restore.slot].as_mut() {
            deck.current_speed = speed;
            deck.tempo = speed;
            deck.tempo_proc.lock().set_speed(speed);
        }
        restore.elapsed_frames += BLOCK_FRAMES as u64;
        if restore.elapsed_frames < restore.duration_frames {
            self.restore = Some(restore);
        } else if let Some(deck) = self.slots[restore.slot].as_mut() {
            deck.current_speed = restore.to;
            deck.tempo = restore.to;
            deck.tempo_proc.lock().set_speed(restore.to);
        }
    }

    fn start_transition(&mut self, pending: PendingPlan, initial_progress: f64) {
        let outgoing = pending.outgoing;
        let incoming = pending.incoming;
        if outgoing != self.active
            || self.slots[outgoing].is_none()
            || self.slots[incoming].is_none()
        {
            return;
        }
        self.pending_plan = None;
        self.restore = None;
        self.telemetry
            .transition_completed
            .store(false, Ordering::Release);
        let ratio = pending.plan.incoming_tempo_ratio;
        if let Some(deck) = self.slots[outgoing].as_mut() {
            deck.current_speed = 1.0;
            deck.tempo = 1.0;
            deck.tempo_proc.lock().set_speed(1.0);
            deck.bass.reset();
        }
        if let Some(deck) = self.slots[incoming].as_mut() {
            deck.current_speed = ratio;
            deck.tempo = ratio;
            deck.tempo_proc.lock().set_speed(ratio);
            deck.bass.reset();
        }
        let duration_frames =
            ((pending.plan.duration_ms / 1000.0) * self.sample_rate as f64).round() as u64;
        let duration_frames = duration_frames.max(1);
        let elapsed_frames =
            ((initial_progress.clamp(0.0, 0.99)) * duration_frames as f64).round() as u64;
        self.transition = Some(ActiveTransition {
            outgoing,
            incoming,
            plan: pending.plan,
            elapsed_frames,
            duration_frames,
        });
    }

    fn render_active_frame(&mut self) {
        let channels = self.channels;
        self.scratch.mix[..channels].fill(0.0);
        let active = self.active;
        let mut eof = false;
        if let Some(deck) = self.slots[active].as_mut() {
            if deck.finished {
                eof = true;
            } else if deck.pull_frame(channels, &mut self.scratch.a) {
                let gain = deck.gain;
                for channel in 0..channels {
                    self.scratch.mix[channel] = self.scratch.a[channel] * gain;
                }
                deck.source_ms += f64::from(deck.current_speed) * 1000.0
                    / self.sample_rate as f64;
            } else {
                eof = true;
            }
        } else {
            eof = true;
        }
        if eof {
            self.handle_active_eof();
            if self.active != active {
                // 无缝切换时由新音轨填充当前帧，避免插入静音样本。
                self.render_active_frame();
                return;
            }
        }
        self.limiter.process_frame(&mut self.scratch.mix[..channels]);
        let start = self.write_pos;
        self.buffer[start..start + channels].copy_from_slice(&self.scratch.mix[..channels]);
        self.write_pos += channels;
    }

    fn handle_active_eof(&mut self) {
        let active = self.active;
        if let Some(deck) = self.slots[active].as_mut() {
            deck.finished = true;
            if deck.shared.is_decode_failed() {
                self.telemetry.source_error.store(true, Ordering::Release);
            }
        } else if self.transition.is_none() && self.pending_plan.is_none() {
            return;
        }
        if self.transition.is_some() {
            return;
        }
        if let Some(pending) = self.pending_plan.clone() {
            if pending.outgoing == active && self.slots[pending.incoming].is_some() {
                if pending.plan.duration_ms <= 0.0 {
                    self.pending_plan = None;
                    self.activate_slot(pending.incoming);
                    if let Some(deck) = self.slots[self.active].as_mut() {
                        deck.current_speed = 1.0;
                        deck.tempo = 1.0;
                        deck.tempo_proc.lock().set_speed(1.0);
                        deck.finished = false;
                    }
                    self.telemetry.ended.store(false, Ordering::Release);
                    return;
                }
                self.start_transition(pending, 0.5);
                return;
            }
        }
        self.telemetry.ended.store(true, Ordering::Release);
    }

    fn render_transition_frame(&mut self) {
        let Some(transition) = self.transition.take() else {
            self.render_active_frame();
            return;
        };
        let channels = self.channels;
        let outgoing = transition.outgoing;
        let incoming = transition.incoming;
        let progress = (transition.elapsed_frames as f64 / transition.duration_frames as f64)
            .clamp(0.0, 1.0) as f32;
        let plan = transition.plan.clone();

        let mut out_deck = self.slots[outgoing].take();
        let mut in_deck = self.slots[incoming].take();

        let out_available = if let Some(deck) = out_deck.as_mut() {
            deck.pull_frame(channels, &mut self.scratch.a)
        } else {
            self.scratch.a[..channels].fill(0.0);
            false
        };
        let in_available = if let Some(deck) = in_deck.as_mut() {
            deck.pull_frame(channels, &mut self.scratch.b)
        } else {
            self.scratch.b[..channels].fill(0.0);
            false
        };
        if !out_available {
            self.scratch.a[..channels].fill(0.0);
        }
        if !in_available {
            self.scratch.b[..channels].fill(0.0);
        }

        if out_available {
            if let Some(deck) = out_deck.as_mut() {
                deck.source_ms +=
                    f64::from(deck.current_speed) * 1000.0 / self.sample_rate as f64;
            }
        } else if let Some(deck) = out_deck.as_mut() {
            if deck.shared.is_decode_failed() {
                self.telemetry.source_error.store(true, Ordering::Release);
            }
        }
        if in_available {
            if let Some(deck) = in_deck.as_mut() {
                deck.source_ms +=
                    f64::from(deck.current_speed) * 1000.0 / self.sample_rate as f64;
            }
        } else if let Some(deck) = in_deck.as_mut() {
            if deck.shared.is_decode_failed() {
                self.telemetry.source_error.store(true, Ordering::Release);
            }
        }

        let (out_gain, in_gain) = equal_power_gains(progress, plan.fade_curve_exponent);
        let duck = vocal_duck_gain(progress, plan.vocal_ducking);
        self.scratch.mix[..channels].fill(0.0);
        if plan.bass_swap {
            let (out_bass, in_bass) = bass_swap_gains(progress);
            if let Some(deck) = out_deck.as_mut() {
                deck.bass.process_frame(
                    &self.scratch.a[..channels],
                    &mut self.scratch.low_a[..channels],
                    &mut self.scratch.high_a[..channels],
                );
                let gain = deck.gain;
                for channel in 0..channels {
                    let low = self.scratch.low_a[channel] * out_bass;
                    let high = self.scratch.high_a[channel] * out_gain * duck;
                    self.scratch.mix[channel] += (low + high) * gain;
                }
            }
            if let Some(deck) = in_deck.as_mut() {
                deck.bass.process_frame(
                    &self.scratch.b[..channels],
                    &mut self.scratch.low_b[..channels],
                    &mut self.scratch.high_b[..channels],
                );
                let gain = deck.gain;
                for channel in 0..channels {
                    let low = self.scratch.low_b[channel] * in_bass;
                    let high = self.scratch.high_b[channel] * in_gain * duck;
                    self.scratch.mix[channel] += (low + high) * gain;
                }
            }
        } else {
            if let Some(deck) = out_deck.as_mut() {
                let gain = deck.gain * out_gain * duck;
                for channel in 0..channels {
                    self.scratch.mix[channel] += self.scratch.a[channel] * gain;
                }
            }
            if let Some(deck) = in_deck.as_mut() {
                let gain = deck.gain * in_gain * duck;
                for channel in 0..channels {
                    self.scratch.mix[channel] += self.scratch.b[channel] * gain;
                }
            }
        }
        self.limiter.process_frame(&mut self.scratch.mix[..channels]);
        let start = self.write_pos;
        self.buffer[start..start + channels].copy_from_slice(&self.scratch.mix[..channels]);
        self.write_pos += channels;

        let mut transition = transition;
        transition.elapsed_frames += 1;
        let complete = transition.elapsed_frames >= transition.duration_frames;
        if complete {
            let ratio = clamp_tempo_ratio(plan.incoming_tempo_ratio);
            if let Some(deck) = out_deck.take() {
                deck.shared.stop();
                self.last_pos_ms[outgoing] = deck.source_ms;
            }
            if let Some(deck) = in_deck.as_mut() {
                deck.tempo = ratio;
                deck.current_speed = ratio;
                deck.tempo_proc.lock().set_speed(ratio);
            }
            self.slots[incoming] = in_deck;
            self.active = incoming;
            self.transition = None;
            self.pending_plan = None;
            if plan.restore_tempo_ms > 0.0 && (ratio - 1.0).abs() > 1e-4 {
                let duration_frames = ((plan.restore_tempo_ms / 1000.0)
                    * self.sample_rate as f64)
                    .round()
                    .max(1.0) as u64;
                self.restore = Some(RestoreRamp {
                    slot: incoming,
                    elapsed_frames: 0,
                    duration_frames,
                    from: ratio,
                    to: 1.0,
                });
            } else if let Some(deck) = self.slots[incoming].as_mut() {
                deck.current_speed = 1.0;
                deck.tempo = 1.0;
                deck.tempo_proc.lock().set_speed(1.0);
            }
            if self.slots[incoming].as_ref().is_some_and(|deck| deck.finished) {
                self.telemetry.ended.store(true, Ordering::Release);
            }
        } else {
            self.slots[outgoing] = out_deck;
            self.slots[incoming] = in_deck;
            self.transition = Some(transition);
        }
    }

    fn maybe_start_pending(&mut self) {
        if self.transition.is_some() {
            return;
        }
        let Some(pending) = self.pending_plan.clone() else {
            return;
        };
        if pending.outgoing != self.active {
            self.pending_plan = None;
            return;
        }
        if pending.plan.duration_ms <= 0.0 {
            return;
        }
        let active_state = self.slots[self.active]
            .as_ref()
            .map(|deck| (deck.source_ms, deck.finished));
        let Some((source_ms, finished)) = active_state else {
            return;
        };
        let reached_mix_point = source_ms >= pending.plan.mix_start_ms;
        if !reached_mix_point && !finished {
            return;
        }
        if self.slots[pending.incoming].is_none() {
            self.pending_plan = None;
            return;
        }
        self.pending_plan = None;
        let progress = if finished {
            0.5
        } else if pending.plan.duration_ms > 0.0 {
            ((source_ms - pending.plan.mix_start_ms) / pending.plan.duration_ms).clamp(0.0, 0.95)
        } else {
            0.0
        };
        self.start_transition(pending, progress);
    }

    fn update_telemetry(&mut self) {
        for slot in 0..2 {
            if let Some(deck) = self.slots[slot].as_ref() {
                self.last_pos_ms[slot] = deck.source_ms;
            }
            self.telemetry
                .set_position_ms(slot, self.last_pos_ms[slot]);
        }
        self.telemetry
            .active_deck
            .store(self.active as u8, Ordering::Release);
        let phase = if self.transition.is_some() {
            PHASE_MIXING
        } else if self.telemetry.ended.load(Ordering::Acquire) {
            PHASE_ENDED
        } else if self.slots[self.active].is_some() {
            PHASE_PLAYING
        } else if self.slots[0].is_some() || self.slots[1].is_some() {
            PHASE_PLAYING
        } else {
            PHASE_IDLE
        };
        self.telemetry.phase.store(phase, Ordering::Release);
        if let Some(transition) = self.transition.as_ref() {
            let progress =
                transition.elapsed_frames as f32 / transition.duration_frames.max(1) as f32;
            self.telemetry.set_progress(progress);
        } else if self.telemetry.phase.load(Ordering::Acquire) != PHASE_MIXING {
            self.telemetry.set_progress(0.0);
        }
    }

    fn fill_block(&mut self) {
        self.drain_commands();
        let outgoing = self.active;
        self.update_restore_ramp();
        self.buffer.clear();
        self.buffer.resize(BLOCK_FRAMES * self.channels, 0.0);
        self.write_pos = 0;
        for _ in 0..BLOCK_FRAMES {
            self.maybe_start_pending();
            if self.transition.is_some() {
                self.render_transition_frame();
            } else {
                self.render_active_frame();
            }
        }
        self.update_telemetry();
        // 仅渲染期间的换台属于自动交接，先发布新台的位置再通知监控线程。
        if self.active != outgoing {
            self.telemetry.transition_completed.store(true, Ordering::Release);
        }
        self.buffer_pos = 0;
    }
}

impl Iterator for MixSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        if self.buffer_pos >= self.buffer.len() {
            self.fill_block();
        }
        let sample = self.buffer.get(self.buffer_pos).copied().unwrap_or(0.0);
        self.buffer_pos += 1;
        Some(sample)
    }
}

impl OutputSampleSource for MixSource {}

struct EngineOutput {
    stream: OutputStream,
    volume: Arc<AtomicU32>,
    stopped: Arc<AtomicBool>,
    sample_rate: u32,
    channels: u16,
    _device: AudioOutput,
}

#[derive(Default)]
struct DeckRecord {
    cue: Option<(f64, f64)>,
    source: String,
    track_id: Option<String>,
    duration_ms: f64,
    gain: f32,
    tempo: f32,
    start_ms: f64,
    shared: Option<Arc<Shared>>,
    tempo_proc: Option<Arc<Mutex<StretchProcessor>>>,
    thread: Option<JoinHandle<DecoderData>>,
    cancel: Option<HttpCancelHandle>,
    cover_raw: Option<Vec<u8>>,
    loaded: bool,
}

/// 立即发出停止信号，把可能阻塞的线程回收放到后台，避免卡住主线程或音频回调
fn stop_deck_async(mut deck: DeckRecord) {
    if let Some(handle) = deck.cancel.take() {
        handle.cancel();
    }
    if let Some(shared) = deck.shared.take() {
        shared.stop();
    }
    deck.cover_raw = None;
    deck.loaded = false;
    if let Some(decode_thread) = deck.thread.take() {
        let spawned = thread::Builder::new()
            .name("autodj-deck-cleanup".to_string())
            .spawn(move || {
                let _ = decode_thread.join();
            });
        if let Err(error) = spawned {
            tracing::warn!(%error, "Failed to spawn Auto DJ deck cleanup thread");
        }
    }
}

struct EngineCore {
    device_id: Option<String>,
    output: Option<EngineOutput>,
    cmd_tx: Option<Sender<MixCommand>>,
    telemetry: Arc<MixerTelemetry>,
    decks: [DeckRecord; 2],
    active_deck: usize,
    playing: bool,
    master_volume: f32,
    next_epoch: u64,
    load_seq: [u64; 2],
    pending_cancels: [Option<HttpCancelHandle>; 2],
    emitter_slot: Arc<Mutex<Option<DjEventEmitter>>>,
    monitor_shared: Arc<Mutex<MonitorShared>>,
    monitor_stop: Option<Arc<AtomicBool>>,
    monitor_handle: Option<JoinHandle<()>>,
    cover_cache_dir: Option<String>,
    generation: u64,
    stopped: bool,
}

impl EngineCore {
    fn new() -> Self {
        let monitor_shared = Arc::new(Mutex::new(MonitorShared {
            decks: [
                DeckMonitorMeta::default(),
                DeckMonitorMeta::default(),
            ],
            active_deck: 0,
            transition_kind: None,
            playing: false,
        }));
        Self {
            device_id: None,
            output: None,
            cmd_tx: None,
            telemetry: Arc::new(MixerTelemetry::new()),
            decks: [DeckRecord::default(), DeckRecord::default()],
            active_deck: 0,
            playing: false,
            master_volume: 1.0,
            next_epoch: 1,
            load_seq: [0, 0],
            pending_cancels: [None, None],
            emitter_slot: Arc::new(Mutex::new(None)),
            monitor_shared,
            monitor_stop: None,
            monitor_handle: None,
            cover_cache_dir: None,
            generation: 0,
            stopped: false,
        }
    }

    fn ensure_stream(&mut self) -> Result<(u32, u16)> {
        if let Some(output) = self.output.as_ref() {
            return Ok((output.sample_rate, output.channels));
        }
        self.generation += 1;
        let generation = self.generation;
        let telemetry = Arc::clone(&self.telemetry);
        let on_failure: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            telemetry.output_failed.store(true, Ordering::Release);
        });
        let output = AudioOutput::new(
            self.device_id.as_deref(),
            Some(decoder::DEFAULT_TARGET_SAMPLE_RATE),
            None,
            None,
            false,
            generation,
            on_failure,
        )
        .with_context(|| "Failed to open Auto DJ audio output")?;
        let sample_rate = output.sample_rate();
        let channels = output.channels();
        let volume = Arc::new(AtomicU32::new(self.master_volume.to_bits()));
        let stopped = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let mix_source = MixSource::new(
            rx,
            Arc::clone(&self.telemetry),
            sample_rate,
            channels,
        );
        let stream = output
            .build_mix_stream(mix_source, Arc::clone(&volume), Arc::clone(&stopped))
            .with_context(|| "Failed to build Auto DJ output stream")?;
        self.telemetry.phase.store(PHASE_IDLE, Ordering::Release);
        self.telemetry.ended.store(false, Ordering::Release);
        self.telemetry.source_error.store(false, Ordering::Release);
        self.telemetry.output_failed.store(false, Ordering::Release);
        self.telemetry
            .transition_completed
            .store(false, Ordering::Release);
        self.telemetry.set_progress(0.0);
        self.telemetry.set_position_ms(0, 0.0);
        self.telemetry.set_position_ms(1, 0.0);
        self.output = Some(EngineOutput {
            stream,
            volume,
            stopped,
            sample_rate,
            channels,
            _device: output,
        });
        self.cmd_tx = Some(tx);
        self.playing = false;
        self.stopped = false;
        self.monitor_shared.lock().playing = false;
        Ok((sample_rate, channels))
    }

    fn ensure_monitor(&mut self) {
        if self.monitor_handle.is_some() {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        self.monitor_stop = Some(Arc::clone(&stop));
        let telemetry = Arc::clone(&self.telemetry);
        let emitter_slot = Arc::clone(&self.emitter_slot);
        let monitor_shared = Arc::clone(&self.monitor_shared);
        let handle = thread::Builder::new()
            .name("autodj-monitor".to_string())
            .spawn(move || {
                let mut last_phase = telemetry.phase.load(Ordering::Acquire);
                let mut last_ended = false;
                let mut last_source_error = false;
                let mut last_output_failed = false;
                let mut last_position_emit = Instant::now() - POSITION_EVENT_INTERVAL;
                while !stop.load(Ordering::Relaxed) {
                    let completed = telemetry.transition_completed.swap(false, Ordering::AcqRel);
                    let phase = telemetry.phase.load(Ordering::Acquire);
                    let active = telemetry.active_deck.load(Ordering::Acquire) as usize;
                    let progress = telemetry.progress();
                    let ended = telemetry.ended.load(Ordering::Acquire);
                    let source_error = telemetry.source_error.load(Ordering::Acquire);
                    let output_failed = telemetry.output_failed.load(Ordering::Acquire);
                    let (playing, transition_kind, track_ids, duration_ms) = {
                        let data = monitor_shared.lock();
                        (
                            data.playing,
                            data.transition_kind.clone(),
                            [
                                data.decks[0].track_id.clone(),
                                data.decks[1].track_id.clone(),
                            ],
                            data.decks[active].duration_ms,
                        )
                    };
                    let emit = |event: DjEvent| {
                        if let Some(emitter) = emitter_slot.lock().as_ref() {
                            emitter(event);
                        }
                    };
                    if phase == PHASE_MIXING && last_phase != PHASE_MIXING {
                        let outgoing = active % 2;
                        let incoming = 1 - outgoing;
                        emit(DjEvent {
                            event_type: "transitionStarted".to_string(),
                            state: None,
                            active_deck: Some(active),
                            phase: Some(phase),
                            position_ms: None,
                            duration_ms: None,
                            progress: Some(progress),
                            transition_kind: transition_kind.clone(),
                            track_id: track_ids[outgoing].clone(),
                            outgoing_track_id: track_ids[outgoing].clone(),
                            incoming_track_id: track_ids[incoming].clone(),
                        });
                    }
                    if completed && phase != PHASE_IDLE {
                        emit(DjEvent {
                            event_type: "transitionCompleted".to_string(),
                            state: None,
                            active_deck: Some(active),
                            phase: Some(phase),
                            position_ms: Some(telemetry.position_ms(active)),
                            duration_ms: Some(duration_ms),
                            progress: Some(0.0),
                            transition_kind: transition_kind.clone(),
                            track_id: track_ids[active].clone(),
                            outgoing_track_id: None,
                            incoming_track_id: None,
                        });
                    }
                    if phase == PHASE_ENDED && (!last_ended || (ended && last_phase != PHASE_ENDED)) {
                        emit(DjEvent {
                            event_type: "ended".to_string(),
                            state: Some("stopped".to_string()),
                            active_deck: Some(active),
                            phase: Some(phase),
                            position_ms: Some(telemetry.position_ms(active)),
                            duration_ms: Some(duration_ms),
                            progress: None,
                            transition_kind: None,
                            track_id: track_ids[active].clone(),
                            outgoing_track_id: None,
                            incoming_track_id: None,
                        });
                        last_ended = true;
                    } else if phase != PHASE_ENDED {
                        last_ended = false;
                    }
                    if source_error && !last_source_error {
                        emit(DjEvent {
                            event_type: "sourceError".to_string(),
                            state: None,
                            active_deck: Some(active),
                            phase: Some(phase),
                            position_ms: Some(telemetry.position_ms(active)),
                            duration_ms: Some(duration_ms),
                            progress: None,
                            transition_kind: None,
                            track_id: track_ids[active].clone(),
                            outgoing_track_id: None,
                            incoming_track_id: None,
                        });
                        last_source_error = true;
                    }
                    if output_failed && !last_output_failed {
                        emit(DjEvent {
                            event_type: "outputFailed".to_string(),
                            state: None,
                            active_deck: Some(active),
                            phase: Some(phase),
                            position_ms: Some(telemetry.position_ms(active)),
                            duration_ms: Some(duration_ms),
                            progress: None,
                            transition_kind: None,
                            track_id: track_ids[active].clone(),
                            outgoing_track_id: None,
                            incoming_track_id: None,
                        });
                        last_output_failed = true;
                    }
                    if playing && (phase == PHASE_PLAYING || phase == PHASE_MIXING) {
                        if last_position_emit.elapsed() >= POSITION_EVENT_INTERVAL {
                            emit(DjEvent {
                                event_type: "position".to_string(),
                                state: None,
                                active_deck: Some(active),
                                phase: Some(phase),
                                position_ms: Some(telemetry.position_ms(active)),
                                duration_ms: Some(duration_ms),
                                progress: Some(progress),
                                transition_kind: transition_kind.clone(),
                                track_id: track_ids[active].clone(),
                                outgoing_track_id: None,
                                incoming_track_id: None,
                            });
                            last_position_emit = Instant::now();
                        }
                    } else {
                        last_position_emit = Instant::now();
                    }
                    last_phase = phase;
                    thread::sleep(MONITOR_TICK);
                }
            })
            .ok();
        self.monitor_handle = handle;
    }

    fn emit(&self, event: DjEvent) {
        if let Some(emitter) = self.emitter_slot.lock().as_ref() {
            emitter(event);
        }
    }

    fn send_command(&mut self, build: impl FnOnce(u64) -> MixCommand, wait_ack: bool) {
        let epoch = self.next_epoch;
        self.next_epoch += 1;
        if let Some(tx) = self.cmd_tx.as_ref() {
            if tx.send(build(epoch)).is_ok() && wait_ack && self.playing {
                let deadline = Instant::now() + COMMAND_ACK_TIMEOUT;
                while self.telemetry.applied_epoch.load(Ordering::Acquire) < epoch {
                    if Instant::now() >= deadline {
                        break;
                    }
                    thread::sleep(Duration::from_millis(1));
                }
            }
        }
    }
}

pub(crate) struct DjEngine {
    core: Mutex<EngineCore>,
}

impl DjEngine {
    pub fn new() -> Self {
        Self {
            core: Mutex::new(EngineCore::new()),
        }
    }

    pub fn set_event_callback(&self, emitter: DjEventEmitter) {
        let mut core = self.core.lock();
        *core.emitter_slot.lock() = Some(emitter);
        core.ensure_monitor();
    }

    pub fn set_cover_cache_dir(&self, dir: String) {
        self.core.lock().cover_cache_dir = Some(dir);
    }

    pub fn set_output_device(&self, device_id: Option<String>) {
        self.core.lock().device_id = device_id;
    }

    pub fn set_master_volume(&self, volume: f32) -> f32 {
        let mut core = self.core.lock();
        let volume = if volume.is_finite() {
            volume.clamp(0.0, 1.0)
        } else {
            core.master_volume
        };
        core.master_volume = volume;
        if let Some(output) = core.output.as_ref() {
            output.volume.store(volume.to_bits(), Ordering::Relaxed);
        }
        volume
    }

    pub fn master_volume(&self) -> f32 {
        self.core.lock().master_volume
    }

    pub fn cover_raw(&self, slot: Option<usize>) -> Option<Vec<u8>> {
        let core = self.core.lock();
        let active = core.telemetry.active_deck.load(Ordering::Acquire) as usize;
        let slot = slot.map(|value| value.min(1)).unwrap_or(active);
        core.decks[slot].cover_raw.clone()
    }

    pub async fn load_deck(
        &self,
        slot: usize,
        options: DeckLoadOptions,
    ) -> Result<LoadedDeckInfo> {
        let slot = slot.min(1);
        let (sample_rate, channels, cover_dir, seq, generation, handle) = {
            let mut core = self.core.lock();
            if core.stopped {
                core.stopped = false;
            }
            let (sample_rate, channels) = core.ensure_stream()?;
            let generation = core.generation;
            let cover_dir = options
                .cover_cache_dir
                .clone()
                .or_else(|| core.cover_cache_dir.clone());
            core.load_seq[slot] += 1;
            let seq = core.load_seq[slot];
            if let Some(previous) = core.pending_cancels[slot].take() {
                previous.cancel();
            }
            let handle = HttpCancelHandle::new();
            core.pending_cancels[slot] = Some(handle.clone());
            (sample_rate, channels, cover_dir, seq, generation, handle)
        };

        let source = options.source.clone();
        let cue = options.cue;
        let start_ms = options.start_ms.max(0.0);
        let seek_ms = start_ms + cue.map_or(0.0, |(start, _)| start);
        let gain = if options.gain.is_finite() {
            options.gain.clamp(0.05, 4.0)
        } else {
            1.0
        };
        let tempo = clamp_tempo_ratio(options.tempo);
        let track_id = options.track_id.clone();

        let prepared = tokio::task::spawn_blocking(move || -> Result<(
            AudioMetadata,
            f64,
            MixerDeck,
            Arc<Shared>,
            Arc<Mutex<StretchProcessor>>,
            JoinHandle<DecoderData>,
            Option<HttpCancelHandle>,
        )> {
            let mut prepared = decoder::prepare_decode(&source, cover_dir.as_deref(), handle.clone())?;
            if seek_ms > 0.0 && !prepared.seek(seek_ms / 1000.0) {
                anyhow::bail!("Failed to seek Auto DJ source");
            }
            let shared = Shared::new(sample_rate, channels);
            let equalizer = Arc::new(Mutex::new(Equalizer::new(sample_rate, channels)));
            let tempo_proc = Arc::new(Mutex::new(StretchProcessor::new(channels, sample_rate)));
            tempo_proc.lock().set_force_process(true);
            tempo_proc.lock().set_speed(tempo);
            let (mut metadata, thread, cancel) = decoder::start_prepared_decode(
                prepared,
                Arc::clone(&shared),
                equalizer,
                Arc::clone(&tempo_proc),
            )?;
            if shared.is_decode_failed() {
                shared.stop();
                let _ = thread.join();
                anyhow::bail!("Failed to decode Auto DJ source: {source}");
            }
            if let Some((start, end)) = cue {
                metadata.duration_secs = (end - start) / 1000.0;
            }
            let duration_ms = metadata.duration_secs * 1000.0;
            let reader = DecoderSource::new(Arc::clone(&shared), Arc::new(FftAnalyzer::new()));
            let deck = MixerDeck {
                cue_end_ms: cue.map(|(start, end)| end - start),
                reader,
                shared: Arc::clone(&shared),
                tempo_proc: Arc::clone(&tempo_proc),
                bass: BassSplitter::new(sample_rate, channels),
                gain,
                start_ms,
                duration_ms,
                source_ms: start_ms,
                tempo,
                current_speed: tempo,
                track_id,
                source,
                finished: false,
            };
            Ok((
                metadata,
                duration_ms,
                deck,
                shared,
                tempo_proc,
                thread,
                cancel,
            ))
        })
        .await
        .map_err(|error| anyhow!("Auto DJ load task join error: {error}"))??;

        let (mut metadata, duration_ms, deck, shared, tempo_proc, decode_thread, cancel) = prepared;
        let cover_raw = metadata.cover_raw.take();
        let mut old_cleanup: Option<DeckRecord> = None;
        let result = {
            let mut core = self.core.lock();
            let current = core.load_seq[slot] == seq && core.generation == generation;
            if !current {
                shared.stop();
                let _ = thread::Builder::new()
                    .name("autodj-deck-cleanup".to_string())
                    .spawn(move || {
                        let _ = decode_thread.join();
                    });
                Err(anyhow!(
                    "[Cancelled] Auto DJ deck load was superseded by a newer load"
                ))
            } else {
                let activate = options.activate;
                let old = std::mem::take(&mut core.decks[slot]);
                if old.loaded || old.shared.is_some() {
                    old_cleanup = Some(old);
                }
                core.decks[slot] = DeckRecord {
                    cue,
                    source: options.source.clone(),
                    track_id: options.track_id.clone(),
                    duration_ms,
                    gain,
                    tempo,
                    start_ms,
                    shared: Some(Arc::clone(&shared)),
                    tempo_proc: Some(Arc::clone(&tempo_proc)),
                    thread: Some(decode_thread),
                    cancel,
                    cover_raw,
                    loaded: true,
                };
                core.telemetry.set_position_ms(slot, start_ms);
                core.send_command(
                    |epoch| MixCommand::SetDeck { epoch, slot, deck },
                    true,
                );
                if activate {
                    core.active_deck = slot;
                    core.send_command(|epoch| MixCommand::Activate { epoch, slot }, true);
                    core.telemetry
                        .active_deck
                        .store(slot as u8, Ordering::Release);
                    core.telemetry.phase.store(PHASE_PLAYING, Ordering::Release);
                    core.telemetry.set_progress(0.0);
                    core.telemetry.ended.store(false, Ordering::Release);
                }
                {
                    let mut monitor = core.monitor_shared.lock();
                    monitor.decks[slot] = DeckMonitorMeta {
                        track_id: options.track_id.clone(),
                        source: options.source.clone(),
                        duration_ms,
                    };
                    if activate {
                        monitor.active_deck = slot;
                    }
                }
                Ok(LoadedDeckInfo {
                    metadata,
                    duration_ms,
                })
            }
        };
        if let Some(old) = old_cleanup {
            stop_deck_async(old);
        }
        result
    }

    pub fn activate_deck(&self, slot: usize) -> Result<()> {
        let slot = slot.min(1);
        let mut core = self.core.lock();
        if !core.decks[slot].loaded {
            return Err(anyhow!("Auto DJ deck {slot} is not loaded"));
        }
        core.active_deck = slot;
        core.send_command(|epoch| MixCommand::Activate { epoch, slot }, true);
        core.telemetry
            .active_deck
            .store(slot as u8, Ordering::Release);
        core.telemetry.phase.store(PHASE_PLAYING, Ordering::Release);
        core.telemetry.ended.store(false, Ordering::Release);
        core.telemetry.set_progress(0.0);
        let position = core.decks[slot].started_position_ms();
        core.telemetry.set_position_ms(slot, position);
        core.monitor_shared.lock().active_deck = slot;
        Ok(())
    }

    pub fn unload_deck(&self, slot: usize) {
        let slot = slot.min(1);
        let mut core = self.core.lock();
        let old = std::mem::take(&mut core.decks[slot]);
        let was_active = core.telemetry.active_deck.load(Ordering::Acquire) as usize == slot;
        core.load_seq[slot] += 1;
        if let Some(handle) = core.pending_cancels[slot].take() {
            handle.cancel();
        }
        core.send_command(|epoch| MixCommand::Unload { epoch, slot }, false);
        if was_active {
            let other = 1 - slot;
            if core.decks[other].loaded {
                core.active_deck = other;
                core.send_command(|epoch| MixCommand::Activate { epoch, slot: other }, false);
                core.telemetry
                    .active_deck
                    .store(other as u8, Ordering::Release);
            } else {
                core.telemetry.phase.store(PHASE_IDLE, Ordering::Release);
            }
        }
        {
            let mut monitor = core.monitor_shared.lock();
            monitor.decks[slot] = DeckMonitorMeta::default();
        }
        drop(core);
        stop_deck_async(old);
    }

    pub fn play(&self) -> Result<()> {
        let mut core = self.core.lock();
        if core.output.is_none() {
            core.ensure_stream()?;
        }
        let play_result = match core.output.as_ref() {
            Some(output) => output
                .stream
                .play()
                .context("Failed to start Auto DJ output stream"),
            None => return Err(anyhow!("Auto DJ output is not available")),
        };
        play_result?;
        let was_playing = core.playing;
        core.playing = true;
        core.monitor_shared.lock().playing = true;
        if !was_playing {
            core.emit(DjEvent::state("playing"));
        }
        Ok(())
    }

    pub fn pause(&self) {
        let mut core = self.core.lock();
        let was_playing = core.playing;
        core.playing = false;
        core.monitor_shared.lock().playing = false;
        if let Some(output) = core.output.as_ref() {
            if let Err(error) = output.stream.pause() {
                tracing::warn!(error = %error, "Failed to pause Auto DJ stream");
            }
        }
        if was_playing {
            core.emit(DjEvent::state("paused"));
        }
    }

    pub fn stop(&self) {
        let mut core = self.core.lock();
        core.load_seq[0] += 1;
        core.load_seq[1] += 1;
        for handle in core.pending_cancels.iter_mut() {
            if let Some(handle) = handle.take() {
                handle.cancel();
            }
        }
        let tx = core.cmd_tx.clone();
        if let Some(tx) = tx {
            let epoch = core.next_epoch;
            core.next_epoch += 1;
            let _ = tx.send(MixCommand::ClearAutomation { epoch });
        }
        let was_playing = core.playing;
        core.playing = false;
        core.stopped = true;
        core.monitor_shared.lock().playing = false;
        core.output = None;
        core.cmd_tx = None;
        core.active_deck = 0;
        let decks = std::mem::take(&mut core.decks);
        core.telemetry.phase.store(PHASE_IDLE, Ordering::Release);
        core.telemetry.ended.store(false, Ordering::Release);
        core.telemetry
            .transition_completed
            .store(false, Ordering::Release);
        core.telemetry.set_progress(0.0);
        core.telemetry.set_position_ms(0, 0.0);
        core.telemetry.set_position_ms(1, 0.0);
        core.monitor_shared.lock().decks = [
            DeckMonitorMeta::default(),
            DeckMonitorMeta::default(),
        ];
        core.monitor_shared.lock().transition_kind = None;
        if was_playing {
            core.emit(DjEvent::state("stopped"));
        }
        drop(core);
        for deck in decks {
            stop_deck_async(deck);
        }
    }

    pub fn schedule_transition(
        &self,
        outgoing: usize,
        incoming: usize,
        plan: MixPlan,
    ) -> Result<()> {
        let outgoing = outgoing.min(1);
        let incoming = incoming.min(1);
        let mut core = self.core.lock();
        if outgoing == incoming {
            return Err(anyhow!("Auto DJ outgoing and incoming decks must differ"));
        }
        if !core.decks[incoming].loaded {
            return Err(anyhow!("Auto DJ incoming deck is not loaded"));
        }
        if !core.decks[outgoing].loaded {
            return Err(anyhow!("Auto DJ outgoing deck is not loaded"));
        }
        let plan = plan.normalized();
        core.monitor_shared.lock().transition_kind = Some(plan.kind.clone());
        core.telemetry.set_progress(0.0);
        core.send_command(
            |epoch| MixCommand::Schedule {
                epoch,
                outgoing,
                incoming,
                plan,
            },
            true,
        );
        Ok(())
    }

    pub fn cancel_transition(&self) {
        let mut core = self.core.lock();
        core.send_command(|epoch| MixCommand::ClearAutomation { epoch }, false);
        core.telemetry.set_progress(0.0);
    }

    pub fn set_deck_tempo(&self, slot: usize, tempo: f32) {
        let slot = slot.min(1);
        let mut core = self.core.lock();
        let ratio = clamp_tempo_ratio(tempo);
        if core.decks[slot].loaded {
            core.decks[slot].tempo = ratio;
        }
        core.send_command(|epoch| MixCommand::SetTempo { epoch, slot, tempo: ratio }, false);
    }

    pub fn get_status(&self) -> EngineStatusData {
        let core = self.core.lock();
        let telemetry = &core.telemetry;
        let phase = telemetry.phase.load(Ordering::Acquire);
        let active = telemetry.active_deck.load(Ordering::Acquire) as usize;
        let ended = telemetry.ended.load(Ordering::Acquire);
        let state = if core.output.is_none() {
            "idle"
        } else if ended || phase == PHASE_ENDED {
            "stopped"
        } else if core.playing {
            "playing"
        } else {
            "paused"
        };
        let deck_status = |slot: usize| DeckStatusData {
            loaded: core.decks[slot].loaded,
            source: if core.decks[slot].loaded {
                Some(core.decks[slot].source.clone())
            } else {
                None
            },
            track_id: core.decks[slot].track_id.clone(),
            position_ms: telemetry.position_ms(slot),
            duration_ms: core.decks[slot].duration_ms,
            gain: core.decks[slot].gain,
            tempo: core.decks[slot].tempo,
        };
        let active_duration = core.decks[active].duration_ms;
        let transition_kind = core.monitor_shared.lock().transition_kind.clone();
        let status = EngineStatusData {
            state: state.to_string(),
            active_deck: active,
            phase,
            position_ms: telemetry.position_ms(active),
            duration_ms: active_duration,
            transition_progress: telemetry.progress(),
            transition_kind,
            active_track_id: core.decks[active].track_id.clone(),
            deck_a: deck_status(0),
            deck_b: deck_status(1),
        };
        status
    }

    pub fn position_ms(&self) -> f64 {
        let core = self.core.lock();
        let active = core.telemetry.active_deck.load(Ordering::Acquire) as usize;
        core.telemetry.position_ms(active)
    }

    pub fn duration_ms(&self) -> f64 {
        let core = self.core.lock();
        let active = core.telemetry.active_deck.load(Ordering::Acquire) as usize;
        core.decks[active].duration_ms
    }

    pub fn active_handoff(&self) -> Option<HandoffData> {
        let core = self.core.lock();
        let telemetry = &core.telemetry;
        let phase = telemetry.phase.load(Ordering::Acquire);
        let active = telemetry.active_deck.load(Ordering::Acquire) as usize;
        let progress = telemetry.progress();
        let mixing = phase == PHASE_MIXING;
        let slot = if mixing && progress >= 0.5 {
            1 - active
        } else {
            active
        };
        let record = &core.decks[slot];
        if !record.loaded {
            return None;
        }
        let position_ms = telemetry.position_ms(slot);
        let is_playing = core.playing && phase != PHASE_ENDED && !telemetry.ended.load(Ordering::Acquire);
        Some(HandoffData {
            slot,
            source: record.source.clone(),
            position_ms,
            duration_ms: record.duration_ms,
            is_playing,
            track_id: record.track_id.clone(),
        })
    }

    pub async fn seek_active(&self, position_ms: f64) -> Result<()> {
        if !position_ms.is_finite() || position_ms < 0.0 {
            return Err(anyhow!("Seek position must be a finite non-negative number"));
        }
        let target = {
            let mut core = self.core.lock();
            let telemetry = &core.telemetry;
            // 进度条始终对应交接前的曲目，拖动时取消混音并保留该曲目。
            let dominant = telemetry.active_deck.load(Ordering::Acquire) as usize;
            if !core.decks[dominant].loaded {
                return Err(anyhow!("No Auto DJ deck is available for seeking"));
            }
            let cue = core.decks[dominant].cue;
            let source = core.decks[dominant].source.clone();
            let gain = core.decks[dominant].gain;
            let track_id = core.decks[dominant].track_id.clone();
            let other = 1 - dominant;
            core.send_command(|epoch| MixCommand::ClearAutomation { epoch }, false);
            core.telemetry.set_progress(0.0);
            let other_record = std::mem::take(&mut core.decks[other]);
            core.load_seq[other] += 1;
            if let Some(handle) = core.pending_cancels[other].take() {
                handle.cancel();
            }
            core.send_command(
                |epoch| MixCommand::Unload { epoch, slot: other },
                true,
            );
            {
                let mut monitor = core.monitor_shared.lock();
                monitor.decks[other] = DeckMonitorMeta::default();
            }
            (dominant, other, source, gain, track_id, cue, other_record)
        };
        let (dominant, _other, source, gain, track_id, cue, other_record) = target;
        stop_deck_async(other_record);
        let options = DeckLoadOptions {
            source,
            start_ms: position_ms,
            cue,
            gain,
            tempo: 1.0,
            track_id,
            activate: true,
            cover_cache_dir: None,
        };
        self.load_deck(dominant, options).await?;
        Ok(())
    }

    pub fn set_output_device_id(&self, device_id: Option<String>) {
        self.set_output_device(device_id);
    }

    pub fn dispose(&self) {
        self.stop();
        let handle = {
            let mut core = self.core.lock();
            if let Some(flag) = core.monitor_stop.take() {
                flag.store(true, Ordering::Relaxed);
            }
            core.monitor_handle.take()
        };
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }

    pub fn shutdown_on_drop(&self) {
        self.dispose();
    }
}

impl Drop for DjEngine {
    fn drop(&mut self) {
        self.shutdown_on_drop();
    }
}

impl DeckRecord {
    fn started_position_ms(&self) -> f64 {
        self.start_ms
    }
}

pub(crate) struct DeckStatusData {
    pub loaded: bool,
    pub source: Option<String>,
    pub track_id: Option<String>,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub gain: f32,
    pub tempo: f32,
}

pub(crate) struct EngineStatusData {
    pub state: String,
    pub active_deck: usize,
    pub phase: u8,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub transition_progress: f32,
    pub transition_kind: Option<String>,
    pub active_track_id: Option<String>,
    pub deck_a: DeckStatusData,
    pub deck_b: DeckStatusData,
}

pub(crate) struct HandoffData {
    pub slot: usize,
    pub source: String,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub is_playing: bool,
    pub track_id: Option<String>,
}

const _: fn() = || {
    fn assert_send<T: Send>() {}
    assert_send::<DjEngine>();
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gapless_cue_switches_publish_once_per_deck_change() {
        let (_tx, rx) = mpsc::channel();
        let telemetry = Arc::new(MixerTelemetry::new());
        let mut mixer = MixSource::new(rx, Arc::clone(&telemetry), 48_000, 2);
        let deck = || {
            let shared = Shared::new(48_000, 2);
            shared.push_output(crate::shared::AudioChunk {
                player_samples: vec![0.1; 2048],
                fft_samples: Vec::new(),
                source_sample_count: 2048,
            });
            MixerDeck {
                reader: DecoderSource::new(Arc::clone(&shared), Arc::new(FftAnalyzer::new())),
                shared,
                tempo_proc: Arc::new(Mutex::new(StretchProcessor::new(2, 48_000))),
                bass: BassSplitter::new(48_000, 2),
                gain: 1.0,
                start_ms: 0.0,
                duration_ms: 1000.0,
                cue_end_ms: None,
                source_ms: 0.0,
                tempo: 1.0,
                current_speed: 1.0,
                track_id: None,
                source: String::new(),
                finished: false,
            }
        };
        mixer.slots[0] = Some(deck());
        for incoming in [1, 0] {
            let outgoing = 1 - incoming;
            let current = mixer.slots[outgoing].as_mut().unwrap();
            current.cue_end_ms = Some(current.source_ms + 1.0);
            mixer.slots[incoming] = Some(deck());
            mixer.pending_plan = Some(PendingPlan {
                outgoing,
                incoming,
                plan: MixPlan {
                    kind: "gapless".into(),
                    duration_ms: 0.0,
                    mix_start_ms: 0.0,
                    incoming_tempo_ratio: 1.0,
                    restore_tempo_ms: 0.0,
                    bass_swap: false,
                    vocal_ducking: false,
                    fade_curve_exponent: 1.0,
                    beat_matched: false,
                },
            });
            mixer.fill_block();
            assert!(telemetry.transition_completed.swap(false, Ordering::AcqRel));
            assert_eq!(telemetry.active_deck.load(Ordering::Acquire) as usize, incoming);
            assert_eq!(telemetry.phase.load(Ordering::Acquire), PHASE_PLAYING);
            assert!(mixer.buffer.iter().all(|sample| *sample > 0.0));
            mixer.fill_block();
            assert!(!telemetry.transition_completed.load(Ordering::Acquire));
        }
    }

    #[test]
    fn mix_plan_normalization_limits_range() {
        let plan = MixPlan {
            kind: "beatmatched".to_string(),
            duration_ms: -10.0,
            mix_start_ms: f64::NAN,
            incoming_tempo_ratio: 1.5,
            restore_tempo_ms: f64::INFINITY,
            bass_swap: true,
            vocal_ducking: false,
            fade_curve_exponent: f32::NAN,
            beat_matched: true,
        }
        .normalized();
        assert_eq!(plan.duration_ms, 0.0);
        assert_eq!(plan.mix_start_ms, 0.0);
        assert_eq!(plan.incoming_tempo_ratio, 1.05);
        assert_eq!(plan.restore_tempo_ms, 0.0);
        assert_eq!(plan.fade_curve_exponent, 1.0);
    }

    #[test]
    fn engine_can_dispose_without_active_output() {
        let engine = DjEngine::new();
        engine.stop();
        engine.dispose();
        let status = engine.get_status();
        assert_eq!(status.state, "idle");
        assert_eq!(status.phase, PHASE_IDLE);
        assert!(engine.active_handoff().is_none());
    }
}
