use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;

use crate::analysis::{self, AnalysisResult};
use crate::auto_dj::{
    DeckLoadOptions, DjEngine, DjEvent, DjEventEmitter, MixPlan,
};
use crate::metadata::AudioMetadata;

use super::{IntoNapiResult, JsMusicMetadata};

#[napi(object)]
pub struct JsCamelotKey {
    pub number: u32,
    pub letter: String,
    pub code: String,
}

#[napi(object)]
pub struct JsMusicalKey {
    pub tonic: u32,
    pub mode: String,
    pub name: String,
    pub camelot: JsCamelotKey,
}

#[napi(object)]
pub struct JsBeatGrid {
    pub bpm: f64,
    pub beat_interval_ms: f64,
    pub first_beat_ms: f64,
    pub downbeat_first_beat_ms: f64,
    pub beats_per_bar: u32,
    pub confidence: f64,
}

#[napi(object)]
pub struct JsVocalSegment {
    pub start_ms: f64,
    pub end_ms: f64,
    pub activity: f64,
}

#[napi(object)]
pub struct JsVocalActivity {
    pub confidence: f64,
    pub segments: Vec<JsVocalSegment>,
}

#[napi(object)]
pub struct JsSongSection {
    pub section_type: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub energy: f64,
    pub vocal_activity: f64,
}

#[napi(object)]
pub struct JsStructureAnalysis {
    pub sections: Vec<JsSongSection>,
    pub intro_end_ms: f64,
    pub outro_start_ms: f64,
    pub confidence: f64,
}

#[napi(object)]
pub struct JsTrackAnalysis {
    pub schema_version: u32,
    pub analyzer_version: String,
    pub fingerprint: String,
    pub duration_ms: f64,
    pub bpm: f64,
    pub bpm_confidence: f64,
    pub beat_grid: Option<JsBeatGrid>,
    pub key: Option<JsMusicalKey>,
    pub key_confidence: f64,
    pub energy: f64,
    pub loudness_lufs: f64,
    pub dynamic_range_db: f64,
    pub structure: JsStructureAnalysis,
    pub vocal: JsVocalActivity,
    pub analyzed_at: f64,
}

const ANALYSIS_SCHEMA_VERSION: u32 = 1;
const ANALYZER_VERSION: &str = "splayer-dsp-1";

fn to_js_analysis(result: AnalysisResult, fingerprint: String) -> JsTrackAnalysis {
    JsTrackAnalysis {
        schema_version: ANALYSIS_SCHEMA_VERSION,
        analyzer_version: ANALYZER_VERSION.to_string(),
        fingerprint,
        duration_ms: result.duration_ms,
        bpm: result.bpm,
        bpm_confidence: result.bpm_confidence,
        beat_grid: result.beat_grid.map(|grid| JsBeatGrid {
            bpm: grid.bpm,
            beat_interval_ms: grid.beat_interval_ms,
            first_beat_ms: grid.first_beat_ms,
            downbeat_first_beat_ms: grid.downbeat_first_beat_ms,
            beats_per_bar: grid.beats_per_bar,
            confidence: grid.confidence,
        }),
        key: result.key.map(|key| JsMusicalKey {
            tonic: key.tonic,
            mode: key.mode,
            name: key.name,
            camelot: JsCamelotKey {
                number: key.camelot.number,
                letter: key.camelot.letter,
                code: key.camelot.code,
            },
        }),
        key_confidence: result.key_confidence,
        energy: result.energy,
        loudness_lufs: result.loudness_lufs,
        dynamic_range_db: result.dynamic_range_db,
        structure: JsStructureAnalysis {
            sections: result
                .structure
                .sections
                .into_iter()
                .map(|section| JsSongSection {
                    section_type: section.section_type,
                    start_ms: section.start_ms,
                    end_ms: section.end_ms,
                    energy: section.energy,
                    vocal_activity: section.vocal_activity,
                })
                .collect(),
            intro_end_ms: result.structure.intro_end_ms,
            outro_start_ms: result.structure.outro_start_ms,
            confidence: result.structure.confidence,
        },
        vocal: JsVocalActivity {
            confidence: result.vocal.confidence,
            segments: result
                .vocal
                .segments
                .into_iter()
                .map(|segment| JsVocalSegment {
                    start_ms: segment.start_ms,
                    end_ms: segment.end_ms,
                    activity: segment.activity,
                })
                .collect(),
        },
        analyzed_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as f64)
            .unwrap_or(0.0),
    }
}

/// 异步分析音源（本地文件或 HTTP 流），返回节拍、调式、能量、结构与演唱活动
#[napi]
pub async fn analyze_audio(
    source: String,
    fingerprint: String,
    cue_start_ms: Option<f64>,
    cue_end_ms: Option<f64>,
) -> Result<JsTrackAnalysis> {
    let cue = cue_start_ms.zip(cue_end_ms).filter(|(start, end)| *start >= 0.0 && end > start);
    let result = tokio::task::spawn_blocking(move || analysis::analyze_source(&source, cue))
        .await
        .map_err(|error| Error::from_reason(format!("analysis task join error: {error}")))?;
    let result = result.map_err(|error| {
        let classified = crate::error::AudioEngineError::classify(&error);
        Error::from_reason(format!("[{}] {classified}", classified.code()))
    })?;
    Ok(to_js_analysis(result, fingerprint))
}

#[napi(object)]
pub struct JsDjDeckLoadOptions {
    pub cue_start_ms: Option<f64>,
    pub cue_end_ms: Option<f64>,
    pub start_ms: Option<f64>,
    pub gain: Option<f64>,
    pub tempo: Option<f64>,
    pub track_id: Option<String>,
    pub activate: Option<bool>,
    pub cover_cache_dir: Option<String>,
}

#[napi(object)]
pub struct JsDjTransitionPlan {
    pub kind: String,
    pub outgoing_deck: String,
    pub incoming_deck: String,
    pub transition_duration_ms: f64,
    pub mix_start_ms: f64,
    pub incoming_start_ms: f64,
    pub incoming_tempo_ratio: f64,
    pub restore_tempo_ms: f64,
    pub bass_swap: bool,
    pub vocal_ducking: bool,
    pub fade_curve_exponent: f64,
    pub beat_matched: bool,
}

#[napi(object)]
pub struct JsDjDeckStatus {
    pub loaded: bool,
    pub source: Option<String>,
    pub track_id: Option<String>,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub gain: f64,
    pub tempo: f64,
}

#[napi(object)]
pub struct JsDjEngineStatus {
    pub state: String,
    pub active_deck: String,
    pub phase: String,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub transition_progress: f64,
    pub transition_kind: Option<String>,
    pub active_track_id: Option<String>,
    pub deck_a: JsDjDeckStatus,
    pub deck_b: JsDjDeckStatus,
}

#[napi(object)]
pub struct JsDjHandoff {
    pub deck: String,
    pub source: String,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub is_playing: bool,
    pub track_id: Option<String>,
}

#[napi(object)]
pub struct JsAutoDjEvent {
    #[napi(js_name = "type")]
    pub event_type: String,
    pub state: Option<String>,
    pub active_deck: Option<String>,
    pub phase: Option<String>,
    pub position_ms: Option<f64>,
    pub duration_ms: Option<f64>,
    pub progress: Option<f64>,
    pub transition_kind: Option<String>,
    pub track_id: Option<String>,
    pub outgoing_track_id: Option<String>,
    pub incoming_track_id: Option<String>,
}

fn slot_from_deck(deck: &str) -> Result<usize> {
    match deck.trim().to_ascii_lowercase().as_str() {
        "a" => Ok(0),
        "b" => Ok(1),
        other => Err(Error::from_reason(format!("Unknown deck: {other}"))),
    }
}

fn deck_from_slot(slot: usize) -> String {
    if slot == 0 {
        "a".to_string()
    } else {
        "b".to_string()
    }
}

fn phase_name(phase: u8) -> String {
    match phase {
        0 => "idle".to_string(),
        1 => "playing".to_string(),
        2 => "mixing".to_string(),
        _ => "ended".to_string(),
    }
}

fn metadata_to_js(meta: AudioMetadata) -> JsMusicMetadata {
    JsMusicMetadata {
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        comment: meta.comment,
        duration: meta.duration_secs,
        sample_rate: meta.sample_rate,
        channels: meta.channels as u32,
        original_sample_rate: meta.original_sample_rate,
        bits_per_sample: meta.bits_per_sample,
        bit_rate: meta.bit_rate,
        codec: meta.codec,
        embedded_lyric: meta.embedded_lyric,
        external_lyrics: meta
            .external_lyrics
            .into_iter()
            .map(|lyric| super::JsExternalLyric {
                format: lyric.format,
                path: lyric.path,
            })
            .collect(),
        cover: meta.cover,
    }
}

fn event_to_js(event: DjEvent) -> JsAutoDjEvent {
    JsAutoDjEvent {
        event_type: event.event_type,
        state: event.state,
        active_deck: event.active_deck.map(deck_from_slot),
        phase: event.phase.map(phase_name),
        position_ms: event.position_ms,
        duration_ms: event.duration_ms,
        progress: event.progress.map(f64::from),
        transition_kind: event.transition_kind,
        track_id: event.track_id,
        outgoing_track_id: event.outgoing_track_id,
        incoming_track_id: event.incoming_track_id,
    }
}

#[napi]
pub struct AutoDjEngine {
    engine: Arc<DjEngine>,
}

#[napi]
impl AutoDjEngine {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            engine: Arc::new(DjEngine::new()),
        }
    }

    #[napi]
    pub fn set_cover_cache_dir(&self, dir: String) {
        self.engine.set_cover_cache_dir(dir);
    }

    #[napi]
    pub fn set_output_device(&self, device_id: Option<String>) {
        self.engine.set_output_device(device_id);
    }

    #[napi]
    pub fn set_master_volume(&self, volume: f64) -> f64 {
        self.engine.set_master_volume(volume as f32) as f64
    }

    #[napi]
    pub fn get_master_volume(&self) -> f64 {
        self.engine.master_volume() as f64
    }

    #[napi]
    pub fn get_cover_raw(&self, deck: Option<String>) -> Option<Buffer> {
        let slot = match deck {
            Some(value) => match slot_from_deck(&value) {
                Ok(slot) => Some(slot),
                Err(_) => return None,
            },
            None => None,
        };
        self.engine.cover_raw(slot).map(|data| data.into())
    }

    #[napi(ts_args_type = "callback: (event: JsAutoDjEvent) => void")]
    pub fn on_event(&self, callback: Function<JsAutoDjEvent, ()>) -> Result<()> {
        let tsfn = callback.build_threadsafe_function().build()?;
        let emitter: DjEventEmitter = Arc::new(move |event: DjEvent| {
            tsfn.call(event_to_js(event), ThreadsafeFunctionCallMode::NonBlocking);
        });
        self.engine.set_event_callback(emitter);
        Ok(())
    }

    #[napi]
    pub async fn load_deck(
        &self,
        deck: String,
        source: String,
        options: Option<JsDjDeckLoadOptions>,
    ) -> Result<JsMusicMetadata> {
        let slot = slot_from_deck(&deck)?;
        let options = options.unwrap_or(JsDjDeckLoadOptions {
            cue_start_ms: None,
            cue_end_ms: None,
            start_ms: None,
            gain: None,
            tempo: None,
            track_id: None,
            activate: None,
            cover_cache_dir: None,
        });
        let load_options = DeckLoadOptions {
            cue: options.cue_start_ms.zip(options.cue_end_ms)
                .filter(|(start, end)| *start >= 0.0 && end > start),
            source,
            start_ms: options.start_ms.unwrap_or(0.0),
            gain: options.gain.unwrap_or(1.0) as f32,
            tempo: options.tempo.unwrap_or(1.0) as f32,
            track_id: options.track_id,
            activate: options.activate.unwrap_or(false),
            cover_cache_dir: options.cover_cache_dir,
        };
        let info = self
            .engine
            .load_deck(slot, load_options)
            .await
            .into_napi()?;
        Ok(metadata_to_js(info.metadata))
    }

    #[napi]
    pub fn activate_deck(&self, deck: String) -> Result<()> {
        let slot = slot_from_deck(&deck)?;
        self.engine.activate_deck(slot).into_napi()
    }

    #[napi]
    pub fn unload_deck(&self, deck: String) {
        if let Ok(slot) = slot_from_deck(&deck) {
            self.engine.unload_deck(slot);
        }
    }

    #[napi]
    pub fn play(&self) -> Result<()> {
        self.engine.play().into_napi()
    }

    #[napi]
    pub fn pause(&self) {
        self.engine.pause();
    }

    #[napi]
    pub fn stop(&self) {
        self.engine.stop();
    }

    #[napi]
    pub fn dispose(&self) {
        self.engine.dispose();
    }

    #[napi]
    pub fn schedule_transition(&self, plan: JsDjTransitionPlan) -> Result<()> {
        let outgoing = slot_from_deck(&plan.outgoing_deck)?;
        let incoming = slot_from_deck(&plan.incoming_deck)?;
        let mix_plan = MixPlan {
            kind: plan.kind,
            duration_ms: plan.transition_duration_ms,
            mix_start_ms: plan.mix_start_ms,
            incoming_tempo_ratio: plan.incoming_tempo_ratio as f32,
            restore_tempo_ms: plan.restore_tempo_ms,
            bass_swap: plan.bass_swap,
            vocal_ducking: plan.vocal_ducking,
            fade_curve_exponent: plan.fade_curve_exponent as f32,
            beat_matched: plan.beat_matched,
        };
        self.engine
            .schedule_transition(outgoing, incoming, mix_plan)
            .into_napi()
    }

    #[napi]
    pub fn cancel_transition(&self) {
        self.engine.cancel_transition();
    }

    #[napi]
    pub fn set_deck_tempo(&self, deck: String, tempo: f64) {
        if let Ok(slot) = slot_from_deck(&deck) {
            self.engine.set_deck_tempo(slot, tempo as f32);
        }
    }

    #[napi]
    pub fn get_status(&self) -> JsDjEngineStatus {
        let status = self.engine.get_status();
        let deck_to_js = |deck: crate::auto_dj::engine::DeckStatusData| JsDjDeckStatus {
            loaded: deck.loaded,
            source: deck.source,
            track_id: deck.track_id,
            position_ms: deck.position_ms,
            duration_ms: deck.duration_ms,
            gain: f64::from(deck.gain),
            tempo: f64::from(deck.tempo),
        };
        JsDjEngineStatus {
            state: status.state,
            active_deck: deck_from_slot(status.active_deck),
            phase: phase_name(status.phase),
            position_ms: status.position_ms,
            duration_ms: status.duration_ms,
            transition_progress: f64::from(status.transition_progress),
            transition_kind: status.transition_kind,
            active_track_id: status.active_track_id,
            deck_a: deck_to_js(status.deck_a),
            deck_b: deck_to_js(status.deck_b),
        }
    }

    #[napi]
    pub fn get_position(&self) -> f64 {
        self.engine.position_ms()
    }

    #[napi]
    pub fn get_duration(&self) -> f64 {
        self.engine.duration_ms()
    }

    #[napi]
    pub fn get_active_handoff(&self) -> Option<JsDjHandoff> {
        self.engine.active_handoff().map(|handoff| JsDjHandoff {
            deck: deck_from_slot(handoff.slot),
            source: handoff.source,
            position_ms: handoff.position_ms,
            duration_ms: handoff.duration_ms,
            is_playing: handoff.is_playing,
            track_id: handoff.track_id,
        })
    }

    #[napi]
    pub async fn seek_active(&self, position_ms: f64) -> Result<()> {
        self.engine.seek_active(position_ms).await.into_napi()
    }
}

impl Drop for AutoDjEngine {
    fn drop(&mut self) {
        self.engine.stop();
    }
}
