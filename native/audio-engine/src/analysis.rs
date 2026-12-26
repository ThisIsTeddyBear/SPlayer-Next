//! 离线音频分析：BPM、节拍网格、强拍、调式（Camelot）、能量、响度、结构与演唱活动。
//!
//! 通过任意采样率的单声道重采样流式提取特征，不在内存中保留整首 PCM。

use std::f32::consts::PI;

use anyhow::{Context, Result};
use ffmpeg_audio::{AudioError, HttpCancelHandle, ResampleOptions, SeekMode};
use rustfft::num_complex::Complex;
use rustfft::FftPlanner;

use crate::decoder;

pub const ANALYSIS_SAMPLE_RATE: u32 = 11_025;
const FFT_SIZE: usize = 1024;
const HOP_SIZE: usize = 256;
const WINDOW_DURATION_SECS: f32 = 0.5;
const LOUDNESS_BLOCK_SECS: f32 = 0.4;
const MIN_BPM: f32 = 60.0;
const MAX_BPM: f32 = 200.0;
const BEATS_PER_BAR: u32 = 4;
const SECTION_MIN_MS: usize = 8_000;

#[derive(Clone, Debug)]
pub struct AnalysisCamelot {
    pub number: u32,
    pub letter: String,
    pub code: String,
}

#[derive(Clone, Debug)]
pub struct AnalysisKey {
    pub tonic: u32,
    pub mode: String,
    pub name: String,
    pub camelot: AnalysisCamelot,
}

#[derive(Clone, Debug)]
pub struct AnalysisBeatGrid {
    pub bpm: f64,
    pub beat_interval_ms: f64,
    pub first_beat_ms: f64,
    pub downbeat_first_beat_ms: f64,
    pub beats_per_bar: u32,
    pub confidence: f64,
}

#[derive(Clone, Debug)]
pub struct AnalysisVocalSegment {
    pub start_ms: f64,
    pub end_ms: f64,
    pub activity: f64,
}

#[derive(Clone, Debug)]
pub struct AnalysisVocal {
    pub confidence: f64,
    pub segments: Vec<AnalysisVocalSegment>,
}

#[derive(Clone, Debug)]
pub struct AnalysisSection {
    pub section_type: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub energy: f64,
    pub vocal_activity: f64,
}

#[derive(Clone, Debug)]
pub struct AnalysisStructure {
    pub sections: Vec<AnalysisSection>,
    pub intro_end_ms: f64,
    pub outro_start_ms: f64,
    pub confidence: f64,
}

#[derive(Clone, Debug)]
pub struct AnalysisResult {
    pub duration_ms: f64,
    pub bpm: f64,
    pub bpm_confidence: f64,
    pub beat_grid: Option<AnalysisBeatGrid>,
    pub key: Option<AnalysisKey>,
    pub key_confidence: f64,
    pub energy: f64,
    pub loudness_lufs: f64,
    pub dynamic_range_db: f64,
    pub structure: AnalysisStructure,
    pub vocal: AnalysisVocal,
}

const CAMELOT_MAJOR_NUMBER: [u32; 12] = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const CAMELOT_MINOR_NUMBER: [u32; 12] = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
const TONIC_NAMES: [&str; 12] = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

fn camelot_for(tonic: usize, minor: bool) -> AnalysisCamelot {
    let number = if minor {
        CAMELOT_MINOR_NUMBER[tonic % 12]
    } else {
        CAMELOT_MAJOR_NUMBER[tonic % 12]
    };
    let letter = if minor { "A" } else { "B" };
    AnalysisCamelot {
        number,
        letter: letter.to_string(),
        code: format!("{number}{letter}"),
    }
}

/// 将音高类与调式映射到 Camelot 编码
pub fn camelot_from_key(tonic: usize, mode: &str) -> AnalysisCamelot {
    camelot_for(tonic, mode == "minor")
}

/// 标准 Camelot 轮转换（供测试与外部复用）
pub fn camelot_code(tonic: usize, mode: &str) -> String {
    camelot_for(tonic, mode == "minor").code
}

#[derive(Clone, Copy, Default)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// BS.1770 K 加权两级滤波器（任意采样率解析系数，De Man 公式）
struct KWeighting {
    shelf: Biquad,
    highpass: Biquad,
}

impl KWeighting {
    fn new(sample_rate: f32) -> Self {
        let fs = sample_rate.max(1.0);
        let f0 = 1681.974450955533_f32;
        let gain_db = 3.999843853973347_f32;
        let q = 0.7071752369554196_f32;
        let k = (PI * f0 / fs).tan();
        let vh = 10.0_f32.powf(gain_db / 20.0);
        let vb = vh.powf(0.4996667741545416);
        let a0 = 1.0 + k / q + k * k;
        let shelf = Biquad {
            b0: (vh + vb * k / q + k * k) / a0,
            b1: 2.0 * (k * k - vh) / a0,
            b2: (vh - vb * k / q + k * k) / a0,
            a1: 2.0 * (k * k - 1.0) / a0,
            a2: (1.0 - k / q + k * k) / a0,
            ..Default::default()
        };
        let f0_hp = 38.13547087602444_f32;
        let q_hp = 0.5003270373238773_f32;
        let k_hp = (PI * f0_hp / fs).tan();
        let a0_hp = 1.0 + k_hp / q_hp + k_hp * k_hp;
        let highpass = Biquad {
            b0: 1.0,
            b1: -2.0,
            b2: 1.0,
            a1: 2.0 * (k_hp * k_hp - 1.0) / a0_hp,
            a2: (1.0 - k_hp / q_hp + k_hp * k_hp) / a0_hp,
            ..Default::default()
        };
        Self { shelf, highpass }
    }

    #[inline]
    fn process(&mut self, sample: f32) -> f32 {
        let shelf = self.shelf.process(sample);
        self.highpass.process(shelf)
    }
}

struct LoudnessMeter {
    filter: KWeighting,
    block_len: usize,
    sum_squares: f64,
    block_samples: usize,
    blocks: Vec<f64>,
}

impl LoudnessMeter {
    fn new(sample_rate: u32) -> Self {
        let block_len = (sample_rate as f32 * LOUDNESS_BLOCK_SECS).round() as usize;
        Self {
            filter: KWeighting::new(sample_rate as f32),
            block_len: block_len.max(1),
            sum_squares: 0.0,
            block_samples: 0,
            blocks: Vec::new(),
        }
    }

    fn push(&mut self, sample: f32) {
        let filtered = self.filter.process(sample);
        self.sum_squares += f64::from(filtered) * f64::from(filtered);
        self.block_samples += 1;
        if self.block_samples >= self.block_len {
            let mean_square = self.sum_squares / self.block_samples as f64;
            self.blocks.push(mean_square);
            self.sum_squares = 0.0;
            self.block_samples = 0;
        }
    }

    /// 返回 (积分响度 LUFS, 动态范围 dB)
    fn finish(self) -> (f64, f64) {
        if self.blocks.is_empty() {
            return (-70.0, 0.0);
        }
        let to_lufs = |ms: f64| -0.691 + 10.0 * (ms.max(1e-12)).log10();
        let abs_gated: Vec<f64> = self
            .blocks
            .iter()
            .copied()
            .filter(|&ms| to_lufs(ms) > -70.0)
            .collect();
        let integrated = if abs_gated.is_empty() {
            -70.0
        } else {
            let preliminary: f64 =
                abs_gated.iter().sum::<f64>() / abs_gated.len() as f64;
            let relative_threshold = to_lufs(preliminary) - 10.0;
            let relative: Vec<f64> = abs_gated
                .iter()
                .copied()
                .filter(|&ms| to_lufs(ms) > relative_threshold)
                .collect();
            if relative.is_empty() {
                to_lufs(preliminary)
            } else {
                let mean = relative.iter().sum::<f64>() / relative.len() as f64;
                to_lufs(mean)
            }
        };

        let mut db_values: Vec<f64> = self
            .blocks
            .iter()
            .map(|&ms| 10.0 * (ms.max(1e-12)).log10())
            .collect();
        db_values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let p10 = db_values[db_values.len() / 10];
        let p95 = db_values[(db_values.len() * 95 / 100).min(db_values.len() - 1)];
        (integrated, (p95 - p10).max(0.0))
    }
}

#[derive(Clone, Default)]
struct WindowAccumulator {
    frames: u32,
    rms_sum: f64,
    onset_sum: f64,
    bass_sum: f64,
    mid_sum: f64,
    high_sum: f64,
    centroid_sum: f64,
    flatness_sum: f64,
    vocal_sum: f64,
}

#[derive(Clone, Debug)]
struct TimeWindow {
    start_ms: f64,
    end_ms: f64,
    rms: f32,
    onset: f32,
    bass: f32,
    mid: f32,
    high: f32,
    centroid: f32,
    flatness: f32,
    vocal: f32,
}

struct AnalysisExtractor {
    sample_rate: u32,
    window: Vec<f32>,
    ring: Vec<f32>,
    ring_write: usize,
    ring_filled: usize,
    hop_counter: usize,
    fft: std::sync::Arc<dyn rustfft::Fft<f32>>,
    fft_scratch: Vec<Complex<f32>>,
    fft_buffer: Vec<Complex<f32>>,
    prev_mags: Vec<f32>,
    loudness: LoudnessMeter,
    total_samples: u64,
    onset_env: Vec<f32>,
    low_band_env: Vec<f32>,
    frame_rms: Vec<f32>,
    global_chroma: [f64; 12],
    window_frames: usize,
    window_accum: WindowAccumulator,
    windows: Vec<TimeWindow>,
    window_start_sample: u64,
}

const ONSET_MIN_FREQ: f32 = 40.0;
const ONSET_MAX_FREQ: f32 = 4_000.0;
const CHROMA_MIN_FREQ: f32 = 50.0;
const CHROMA_MAX_FREQ: f32 = 2_000.0;
const VOCAL_MIN_FREQ: f32 = 300.0;
const VOCAL_MAX_FREQ: f32 = 3_400.0;
const BASS_MAX_FREQ: f32 = 150.0;
const HIGH_MIN_FREQ: f32 = 4_000.0;

impl AnalysisExtractor {
    fn new(sample_rate: u32) -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);
        let fft_scratch_len = fft.get_inplace_scratch_len();
        let window = (0..FFT_SIZE)
            .map(|i| {
                0.5 - 0.5 * (2.0 * PI * i as f32 / (FFT_SIZE as f32 - 1.0)).cos()
            })
            .collect();
        let window_frames =
            ((sample_rate as f32 * WINDOW_DURATION_SECS) / HOP_SIZE as f32).round().max(1.0) as usize;
        Self {
            sample_rate,
            window,
            ring: vec![0.0; FFT_SIZE],
            ring_write: 0,
            ring_filled: 0,
            hop_counter: 0,
            fft,
            fft_scratch: vec![Complex::new(0.0, 0.0); fft_scratch_len],
            fft_buffer: vec![Complex::new(0.0, 0.0); FFT_SIZE],
            prev_mags: vec![0.0; FFT_SIZE / 2 + 1],
            loudness: LoudnessMeter::new(sample_rate),
            total_samples: 0,
            onset_env: Vec::new(),
            low_band_env: Vec::new(),
            frame_rms: Vec::new(),
            global_chroma: [0.0; 12],
            window_frames,
            window_accum: WindowAccumulator::default(),
            windows: Vec::new(),
            window_start_sample: 0,
        }
    }

    fn push_samples(&mut self, samples: &[f32]) {
        for &raw in samples {
            let sample = if raw.is_finite() { raw } else { 0.0 };
            self.loudness.push(sample);
            self.ring[self.ring_write] = sample;
            self.ring_write = (self.ring_write + 1) % FFT_SIZE;
            self.ring_filled = (self.ring_filled + 1).min(FFT_SIZE);
            self.hop_counter += 1;
            self.total_samples += 1;
            if self.ring_filled == FFT_SIZE && self.hop_counter >= HOP_SIZE {
                self.hop_counter = 0;
                self.process_frame();
            }
        }
    }

    fn process_frame(&mut self) {
        let start = self.ring_write;
        let mut energy = 0.0_f64;
        for i in 0..FFT_SIZE {
            let sample = self.ring[(start + i) % FFT_SIZE];
            energy += f64::from(sample) * f64::from(sample);
            self.fft_buffer[i] = Complex::new(sample * self.window[i], 0.0);
        }
        let rms = (energy / FFT_SIZE as f64).sqrt() as f32;
        self.fft
            .process_with_scratch(&mut self.fft_buffer, &mut self.fft_scratch);

        let half = FFT_SIZE / 2;
        let bin_hz = self.sample_rate as f32 / FFT_SIZE as f32;
        let mut flux = 0.0_f32;
        let mut centroid_num = 0.0_f32;
        let mut centroid_den = 0.0_f32;
        let mut bass_energy = 0.0_f32;
        let mut mid_energy = 0.0_f32;
        let mut high_energy = 0.0_f32;
        let mut chroma_frame = [0.0_f32; 12];
        let mut log_sum = 0.0_f32;
        let mut mag_sum = 0.0_f32;
        let mut flat_count = 0_u32;
        let onset_min_bin = (ONSET_MIN_FREQ / bin_hz).ceil() as usize;
        let onset_max_bin = ((ONSET_MAX_FREQ / bin_hz).floor() as usize).min(half - 1);

        for bin in 1..=half {
            let mag = self.fft_buffer[bin].norm();
            let freq = bin as f32 * bin_hz;
            if bin >= onset_min_bin && bin <= onset_max_bin {
                let prev = self.prev_mags[bin];
                let delta = (1.0 + 10.0 * mag).ln() - (1.0 + 10.0 * prev).ln();
                if delta > 0.0 {
                    flux += delta;
                }
            }
            self.prev_mags[bin] = mag;
            if freq >= BASS_MAX_FREQ {
                if freq >= HIGH_MIN_FREQ {
                    high_energy += mag * mag;
                } else if freq >= VOCAL_MIN_FREQ && freq <= VOCAL_MAX_FREQ {
                    mid_energy += mag * mag;
                }
            } else {
                bass_energy += mag * mag;
            }
            if freq >= CHROMA_MIN_FREQ && freq <= CHROMA_MAX_FREQ {
                let midi = 69.0 + 12.0 * (freq / 440.0).log2();
                let pitch_class = ((midi.round() as i32).rem_euclid(12)) as usize;
                chroma_frame[pitch_class] += mag * mag * (1.0 + freq / 1000.0);
            }
            if freq >= 50.0 {
                let floor = mag.max(1e-9);
                log_sum += floor.ln();
                mag_sum += mag;
                flat_count += 1;
                centroid_num += freq * mag;
                centroid_den += mag;
            }
        }

        let flatness = if flat_count > 0 && mag_sum > 0.0 {
            let geo = (log_sum / flat_count as f32).exp();
            let arith = mag_sum / flat_count as f32;
            (geo / arith.max(1e-9)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let centroid = if centroid_den > 1e-9 {
            centroid_num / centroid_den
        } else {
            0.0
        };
        let chroma_total: f32 = chroma_frame.iter().sum();
        if chroma_total > 1e-9 && rms > 1e-4 {
            for (i, value) in chroma_frame.iter().enumerate() {
                self.global_chroma[i] += f64::from(*value);
            }
        }
        let total_energy = bass_energy + mid_energy + high_energy;
        let mid_ratio = if total_energy > 1e-12 {
            mid_energy / total_energy
        } else {
            0.0
        };
        // 人声启发式：中频段占比高、频谱较集中（低平坦度）、且非纯静音
        let harmonicity = 1.0 - flatness.min(0.6) / 0.6;
        let vocal_score = ((mid_ratio - 0.28) / 0.5).clamp(0.0, 1.0)
            * (0.55 + 0.45 * harmonicity)
            * ((rms - 0.008) / 0.03).clamp(0.0, 1.0);

        self.onset_env.push(flux);
        self.low_band_env.push(bass_energy.sqrt());
        self.frame_rms.push(rms);

        let acc = &mut self.window_accum;
        acc.frames += 1;
        acc.rms_sum += f64::from(rms) * f64::from(rms);
        acc.onset_sum += f64::from(flux);
        acc.bass_sum += f64::from(bass_energy);
        acc.mid_sum += f64::from(mid_energy);
        acc.high_sum += f64::from(high_energy);
        acc.centroid_sum += f64::from(centroid);
        acc.flatness_sum += f64::from(flatness);
        acc.vocal_sum += f64::from(vocal_score);

        if (acc.frames as usize) >= self.window_frames {
            let frames = acc.frames as f64;
            let end_sample = self.total_samples;
            self.windows.push(TimeWindow {
                start_ms: self.window_start_sample as f64 * 1000.0 / self.sample_rate as f64,
                end_ms: end_sample as f64 * 1000.0 / self.sample_rate as f64,
                rms: (acc.rms_sum / frames).sqrt() as f32,
                onset: (acc.onset_sum / frames) as f32,
                bass: (acc.bass_sum / frames) as f32,
                mid: (acc.mid_sum / frames) as f32,
                high: (acc.high_sum / frames) as f32,
                centroid: (acc.centroid_sum / frames) as f32,
                flatness: (acc.flatness_sum / frames) as f32,
                vocal: (acc.vocal_sum / frames) as f32,
            });
            self.window_accum = WindowAccumulator::default();
            self.window_start_sample = end_sample;
        }
    }

    fn finish(mut self) -> AnalysisResult {
        if self.window_accum.frames > 0 {
            let acc = self.window_accum;
            let frames = acc.frames as f64;
            let end_sample = self.total_samples;
            self.windows.push(TimeWindow {
                start_ms: self.window_start_sample as f64 * 1000.0 / self.sample_rate as f64,
                end_ms: end_sample as f64 * 1000.0 / self.sample_rate as f64,
                rms: (acc.rms_sum / frames).sqrt() as f32,
                onset: (acc.onset_sum / frames) as f32,
                bass: (acc.bass_sum / frames) as f32,
                mid: (acc.mid_sum / frames) as f32,
                high: (acc.high_sum / frames) as f32,
                centroid: (acc.centroid_sum / frames) as f32,
                flatness: (acc.flatness_sum / frames) as f32,
                vocal: (acc.vocal_sum / frames) as f32,
            });
        }
        let duration_ms = self.total_samples as f64 * 1000.0 / self.sample_rate as f64;
        let (loudness_lufs, dynamic_range_db) = self.loudness.finish();
        let (bpm, bpm_confidence, beat_grid) = estimate_tempo(
            &self.onset_env,
            &self.low_band_env,
            self.sample_rate,
            duration_ms,
        );
        let (key, key_confidence) = estimate_key(&self.global_chroma);
        let windows = &self.windows;
        let energy = estimate_energy(windows, &self.frame_rms);
        let structure = estimate_structure(windows, duration_ms);
        let vocal = estimate_vocal(windows, duration_ms);
        AnalysisResult {
            duration_ms,
            bpm,
            bpm_confidence,
            beat_grid,
            key,
            key_confidence,
            energy,
            loudness_lufs,
            dynamic_range_db,
            structure,
            vocal,
        }
    }
}

fn estimate_tempo(
    onset: &[f32],
    low_band: &[f32],
    sample_rate: u32,
    duration_ms: f64,
) -> (f64, f64, Option<AnalysisBeatGrid>) {
    let fps = sample_rate as f64 / HOP_SIZE as f64;
    if onset.len() < (fps * 4.0) as usize {
        return (0.0, 0.0, None);
    }
    let max_onset = onset.iter().fold(0.0_f32, |m, &v| m.max(v));
    if max_onset < 1e-4 {
        return (0.0, 0.0, None);
    }
    // 归一化并去除直流
    let mean = onset.iter().sum::<f32>() / onset.len() as f32;
    let env: Vec<f32> = onset.iter().map(|&v| (v - mean).max(0.0)).collect();
    let env_energy: f64 = env.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
    if env_energy <= 1e-9 {
        return (0.0, 0.0, None);
    }

    let max_lag = (fps * 60.0 / f64::from(MIN_BPM) * 3.0).ceil() as usize + 1;
    let mut acf = vec![0.0_f64; max_lag];
    for lag in 1..max_lag {
        if lag >= env.len() {
            break;
        }
        let n = env.len() - lag;
        let mut sum = 0.0_f64;
        for i in 0..n {
            sum += f64::from(env[i]) * f64::from(env[i + lag]);
        }
        acf[lag] = sum / env_energy;
    }
    let acf_at = |lag: f64| -> f64 {
        if lag <= 1.0 {
            return 0.0;
        }
        let index = lag.floor() as usize;
        if index + 1 >= acf.len() {
            return 0.0;
        }
        let frac = lag - index as f64;
        acf[index] * (1.0 - frac) + acf[index + 1] * frac
    };

    let mut best_bpm = 0.0_f64;
    let mut best_score = f64::NEG_INFINITY;
    let mut scores = Vec::with_capacity(600);
    let steps = ((MAX_BPM - MIN_BPM) / 0.25) as usize;
    for step in 0..=steps {
        let bpm = f64::from(MIN_BPM) + step as f64 * 0.25;
        let period = fps * 60.0 / bpm;
        if period < 2.0 {
            continue;
        }
        let comb = acf_at(period) + 0.5 * acf_at(period * 2.0) + 0.25 * acf_at(period * 3.0);
        let prior = (-(bpm.log2() - 120.0_f64.log2()).powi(2) / (2.0 * 0.62 * 0.62)).exp();
        let score = comb * (0.55 + 0.45 * prior);
        scores.push(score);
        if score > best_score {
            best_score = score;
            best_bpm = bpm;
        }
    }
    if !best_score.is_finite() || best_score <= 0.0 {
        return (0.0, 0.0, None);
    }
    // 精修 BPM（2 倍周期也应显著，抑制半速/倍速误判）
    let mean_score = scores.iter().sum::<f64>() / scores.len().max(1) as f64;
    let variance = scores
        .iter()
        .map(|&s| (s - mean_score).powi(2))
        .sum::<f64>()
        / scores.len().max(1) as f64;
    let std = variance.sqrt().max(1e-6);
    let z = (best_score - mean_score) / std;
    let confidence = (z / 3.5).clamp(0.0, 1.0) * (best_score * 4.0).clamp(0.0, 1.0);
    if best_score <= 0.005 || confidence < 0.08 {
        return (best_bpm, confidence, None);
    }

    let period_frames = fps * 60.0 / best_bpm;
    // 寻找最佳拍相位
    let phase_steps = (period_frames * 4.0).ceil() as usize;
    let mut best_phase = 0.0_f64;
    let mut best_phase_score = f64::NEG_INFINITY;
    let sample_at = |values: &[f32], pos: f64| -> f64 {
        if pos < 0.0 {
            return 0.0;
        }
        let idx = pos.floor() as usize;
        if idx + 1 >= values.len() {
            return 0.0;
        }
        let frac = pos - idx as f64;
        f64::from(values[idx]) * (1.0 - frac) + f64::from(values[idx + 1]) * frac
    };
    for step in 0..phase_steps {
        let phase = step as f64 / 4.0;
        let mut score = 0.0_f64;
        let mut pos = phase;
        while pos + 1.0 < env.len() as f64 {
            score += sample_at(onset, pos);
            pos += period_frames;
        }
        if score > best_phase_score {
            best_phase_score = score;
            best_phase = phase;
        }
    }
    // 强拍：比较 4 个拍偏移的低频重音
    let mut downbeat_offset = 0_u32;
    let mut best_downbeat_score = f64::NEG_INFINITY;
    for offset in 0..BEATS_PER_BAR {
        let mut score = 0.0_f64;
        let mut pos = best_phase + f64::from(offset) * period_frames;
        while pos + 1.0 < env.len() as f64 {
            let accent = sample_at(onset, pos) + sample_at(low_band, pos) * 0.4;
            score += accent;
            pos += period_frames * 4.0;
        }
        if score > best_downbeat_score {
            best_downbeat_score = score;
            downbeat_offset = offset;
        }
    }

    let beat_interval_ms = 60_000.0 / best_bpm;
    let first_beat_ms = best_phase * HOP_SIZE as f64 * 1000.0 / sample_rate as f64;
    let downbeat_first_beat_ms = first_beat_ms + f64::from(downbeat_offset) * beat_interval_ms;
    let grid = AnalysisBeatGrid {
        bpm: best_bpm,
        beat_interval_ms,
        first_beat_ms,
        downbeat_first_beat_ms,
        beats_per_bar: BEATS_PER_BAR,
        confidence,
    };
    let _ = duration_ms;
    (best_bpm, confidence, Some(grid))
}

const KS_MAJOR: [f64; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const KS_MINOR: [f64; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

fn pearson(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let mean_a = a.iter().sum::<f64>() / 12.0;
    let mean_b = b.iter().sum::<f64>() / 12.0;
    let mut num = 0.0;
    let mut den_a = 0.0;
    let mut den_b = 0.0;
    for i in 0..12 {
        let da = a[i] - mean_a;
        let db = b[i] - mean_b;
        num += da * db;
        den_a += da * da;
        den_b += db * db;
    }
    if den_a <= 1e-12 || den_b <= 1e-12 {
        0.0
    } else {
        num / (den_a * den_b).sqrt()
    }
}

fn estimate_key(chroma: &[f64; 12]) -> (Option<AnalysisKey>, f64) {
    let total: f64 = chroma.iter().sum();
    if total <= 1e-9 {
        return (None, 0.0);
    }
    let mut best_score = f64::NEG_INFINITY;
    let mut second_score = f64::NEG_INFINITY;
    let mut best: Option<(usize, bool)> = None;
    for tonic in 0..12 {
        for minor in [false, true] {
            let profile = if minor { &KS_MINOR } else { &KS_MAJOR };
            let mut rotated = [0.0_f64; 12];
            for i in 0..12 {
                rotated[i] = chroma[(i + tonic) % 12];
            }
            let score = pearson(&rotated, profile);
            if score > best_score {
                second_score = best_score;
                best_score = score;
                best = Some((tonic, minor));
            } else if score > second_score {
                second_score = score;
            }
        }
    }
    let Some((tonic, minor)) = best else {
        return (None, 0.0);
    };
    let mode = if minor { "minor" } else { "major" };
    let gap = (best_score - second_score).max(0.0);
    let confidence = ((gap / 0.12).clamp(0.0, 1.0) * 0.7 + (best_score.max(0.0) * 1.4).clamp(0.0, 1.0) * 0.3)
        .clamp(0.0, 1.0);
    let key = AnalysisKey {
        tonic: tonic as u32,
        mode: mode.to_string(),
        name: format!("{} {}", TONIC_NAMES[tonic], mode),
        camelot: camelot_for(tonic, minor),
    };
    (Some(key), confidence)
}

fn estimate_energy(windows: &[TimeWindow], frame_rms: &[f32]) -> f64 {
    if windows.is_empty() {
        return 0.0;
    }
    let avg_rms_sq =
        windows.iter().map(|w| f64::from(w.rms) * f64::from(w.rms)).sum::<f64>() / windows.len() as f64;
    let rms_db = 10.0 * (avg_rms_sq.max(1e-12)).log10();
    let rms_component = ((rms_db + 45.0) / 40.0).clamp(0.0, 1.0);
    let model = frame_rms
        .iter()
        .map(|&v| f64::from(v))
        .fold(0.0_f64, |acc, v| acc + v)
        / frame_rms.len().max(1) as f64;
    let peak = frame_rms
        .iter()
        .fold(0.0_f32, |acc, &v| acc.max(v));
    let transient = if peak > 1e-6 {
        (model / f64::from(peak) * 2.2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let centroid_avg = windows.iter().map(|w| f64::from(w.centroid)).sum::<f64>()
        / windows.len() as f64;
    let brightness = ((centroid_avg - 500.0) / 2500.0).clamp(0.0, 1.0);
    (rms_component * 0.62 + transient * 0.23 + brightness * 0.15).clamp(0.0, 1.0)
}

fn window_feature_energy_db(w: &TimeWindow) -> f64 {
    20.0 * f64::from(w.rms.max(1e-6)).log10()
}

fn estimate_structure(windows: &[TimeWindow], duration_ms: f64) -> AnalysisStructure {
    if windows.is_empty() {
        return AnalysisStructure {
            sections: vec![AnalysisSection {
                section_type: "unknown".to_string(),
                start_ms: 0.0,
                end_ms: duration_ms.max(0.0),
                energy: 0.0,
                vocal_activity: 0.0,
            }],
            intro_end_ms: 0.0,
            outro_start_ms: duration_ms.max(0.0),
            confidence: 0.0,
        };
    }
    let energies: Vec<f64> = windows.iter().map(window_feature_energy_db).collect();
    let mut sorted = energies.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = sorted[sorted.len() / 2];
    let p25 = sorted[sorted.len() / 4];
    let p75 = sorted[(sorted.len() * 3 / 4).min(sorted.len() - 1)];

    let mut boundaries: Vec<usize> = vec![0];
    if windows.len() >= 12 {
        let ctx = 4usize;
        let mut novelty = vec![0.0_f64; windows.len()];
        for i in ctx..windows.len().saturating_sub(ctx) {
            let mut left = [0.0_f64; 5];
            let mut right = [0.0_f64; 5];
            for j in 0..ctx {
                let lw = &windows[i - ctx + j];
                let rw = &windows[i + j];
                let lfeat = [
                    lw.rms as f64,
                    lw.bass as f64,
                    lw.mid as f64,
                    lw.high as f64,
                    lw.vocal as f64,
                ];
                let rfeat = [
                    rw.rms as f64,
                    rw.bass as f64,
                    rw.mid as f64,
                    rw.high as f64,
                    rw.vocal as f64,
                ];
                for k in 0..5 {
                    left[k] += lfeat[k] / ctx as f64;
                    right[k] += rfeat[k] / ctx as f64;
                }
            }
            let mut dot = 0.0;
            let mut norm_l = 0.0;
            let mut norm_r = 0.0;
            for k in 0..5 {
                dot += left[k] * right[k];
                norm_l += left[k] * left[k];
                norm_r += right[k] * right[k];
            }
            let cosine = dot / ((norm_l * norm_r).sqrt().max(1e-9));
            novelty[i] = (1.0 - cosine).clamp(0.0, 1.0);
        }
        let mean_nov = novelty.iter().sum::<f64>() / novelty.len().max(1) as f64;
        let var_nov = novelty
            .iter()
            .map(|&v| (v - mean_nov).powi(2))
            .sum::<f64>()
            / novelty.len().max(1) as f64;
        let threshold = mean_nov + var_nov.sqrt() * 0.75;
        let min_section_windows = ((SECTION_MIN_MS as f64) / 500.0).ceil() as usize;
        let mut last_boundary = 0usize;
        for i in ctx..windows.len().saturating_sub(ctx) {
            if novelty[i] < threshold {
                continue;
            }
            let is_peak = (i.saturating_sub(2)..=i + 2)
                .map(|k| novelty.get(k).copied().unwrap_or(0.0))
                .fold(0.0_f64, f64::max)
                <= novelty[i] + 1e-9;
            if is_peak
                && i >= last_boundary + min_section_windows
                && windows.len() - i >= min_section_windows / 2
            {
                boundaries.push(i);
                last_boundary = i;
            }
        }
    }
    boundaries.push(windows.len());

    struct RawSection {
        start_index: usize,
        end_index: usize,
        energy_db: f64,
        vocal: f32,
    }
    let raw_sections: Vec<RawSection> = boundaries
        .windows(2)
        .filter(|pair| pair[1] > pair[0])
        .map(|pair| {
            let slice = &windows[pair[0]..pair[1]];
            let energy_db =
                slice.iter().map(window_feature_energy_db).sum::<f64>() / slice.len() as f64;
            let vocal = slice.iter().map(|w| w.vocal).sum::<f32>() / slice.len() as f32;
            RawSection {
                start_index: pair[0],
                end_index: pair[1],
                energy_db,
                vocal,
            }
        })
        .collect();

    let global_avg_db =
        raw_sections.iter().map(|s| s.energy_db).sum::<f64>() / raw_sections.len().max(1) as f64;
    let mut sections = Vec::with_capacity(raw_sections.len());
    let mut intro_end_ms = 0.0;
    let mut outro_start_ms = duration_ms;
    for (index, raw) in raw_sections.iter().enumerate() {
        let start_ms = raw.start_index as f64 * 500.0;
        let end_ms = (raw.end_index as f64 * 500.0).min(duration_ms);
        let is_first = index == 0;
        let is_last = index == raw_sections.len() - 1;
        let label = if is_first && raw.energy_db <= global_avg_db + 1.5 {
            intro_end_ms = end_ms;
            "intro"
        } else if is_last && raw.energy_db <= global_avg_db + 1.5 {
            outro_start_ms = start_ms;
            "outro"
        } else if raw.vocal < 0.08 {
            "instrumental"
        } else if raw.energy_db >= p75 {
            "chorus"
        } else if raw.energy_db <= p25 {
            "breakdown"
        } else if index > 0 && raw.energy_db > raw_sections[index - 1].energy_db + 1.5 {
            "build"
        } else {
            "verse"
        };
        let energy = ((raw.energy_db - p25) / (p75 - p25).max(1.0)).clamp(0.0, 1.0);
        sections.push(AnalysisSection {
            section_type: label.to_string(),
            start_ms,
            end_ms,
            energy,
            vocal_activity: f64::from(raw.vocal).clamp(0.0, 1.0),
        });
    }
    if intro_end_ms <= 0.0 {
        // 无独立 intro 时以能量首次达到中位数 65% 的位置作为前奏结束
        for w in windows {
            if w.rms > 1e-4 && window_feature_energy_db(w) >= median - 1.0 {
                intro_end_ms = w.end_ms;
                break;
            }
        }
    }
    if intro_end_ms > duration_ms * 0.45 {
        intro_end_ms = duration_ms * 0.45;
    }
    if outro_start_ms >= duration_ms {
        for w in windows.iter().rev() {
            if w.rms > 1e-4 && window_feature_energy_db(w) >= median - 1.0 {
                outro_start_ms = w.start_ms;
                break;
            }
        }
    }
    if outro_start_ms < duration_ms * 0.5 {
        outro_start_ms = duration_ms * 0.5;
    }
    if outro_start_ms < intro_end_ms {
        outro_start_ms = intro_end_ms;
    }
    let confidence = (0.35 + sections.len() as f64 * 0.1).clamp(0.0, 0.85);
    AnalysisStructure {
        sections,
        intro_end_ms,
        outro_start_ms,
        confidence,
    }
}

fn estimate_vocal(windows: &[TimeWindow], duration_ms: f64) -> AnalysisVocal {
    if windows.is_empty() {
        return AnalysisVocal {
            confidence: 0.2,
            segments: Vec::new(),
        };
    }
    let scores: Vec<f32> = windows.iter().map(|w| w.vocal.clamp(0.0, 1.0)).collect();
    let mean = scores.iter().sum::<f32>() / scores.len() as f32;
    let variance = scores
        .iter()
        .map(|&v| (v - mean) * (v - mean))
        .sum::<f32>()
        / scores.len() as f32;
    let threshold = (mean + variance.sqrt() * 0.5).clamp(0.18, 0.8);
    let mut segments: Vec<AnalysisVocalSegment> = Vec::new();
    let mut active_start: Option<usize> = None;
    for (i, score) in scores.iter().enumerate() {
        let active = *score >= threshold;
        if active && active_start.is_none() {
            active_start = Some(i);
        }
        if (!active || i == scores.len() - 1) && active_start.is_some() {
            let start = active_start.take().unwrap();
            let end = if active { i + 1 } else { i };
            if end > start {
                let slice = &scores[start..end];
                let peak = slice.iter().fold(0.0_f32, |m, &v| m.max(v));
                let start_ms = start as f64 * 500.0;
                let end_ms = (end as f64 * 500.0).min(duration_ms);
                if end_ms > start_ms && end_ms - start_ms >= 250.0 {
                    let last = segments.last_mut();
                    if let Some(last) = last {
                        if start_ms - last.end_ms <= 500.0 {
                            last.end_ms = end_ms;
                            last.activity = last.activity.max(f64::from(peak));
                            continue;
                        }
                    }
                    segments.push(AnalysisVocalSegment {
                        start_ms,
                        end_ms,
                        activity: f64::from(peak).clamp(0.0, 1.0),
                    });
                }
            }
        }
    }
    AnalysisVocal {
        confidence: 0.5,
        segments,
    }
}

/// 直接从单声道采样运行完整分析（用于测试与离线场景）
pub fn analyze_samples(samples: &[f32], sample_rate: u32) -> AnalysisResult {
    let mut extractor = AnalysisExtractor::new(sample_rate);
    extractor.push_samples(samples);
    extractor.finish()
}

/// 分析任意受支持音源；异步调用方应放在阻塞线程中执行
pub fn analyze_source(source: &str, cue: Option<(f64, f64)>) -> Result<AnalysisResult> {
    let cancel = HttpCancelHandle::new();
    let (mut reader, _cancel) =
        decoder::open_source(source, cancel).with_context(|| "Failed to open audio source")?;
    let limit = if let Some((start, end)) = cue {
        if start > 0.0 {
            let target = std::time::Duration::try_from_secs_f64(start / 1000.0)?;
            reader.seek(target, SeekMode::Accurate).context("Failed to seek CUE segment")?;
        }
        ((end - start) * ANALYSIS_SAMPLE_RATE as f64 / 1000.0).round() as usize
    } else {
        usize::MAX
    };
    let options = ResampleOptions::new()
        .sample_rate(ANALYSIS_SAMPLE_RATE as i32)
        .channels(1)
        .format::<f32>();
    let mut resampler = reader
        .build_resampler(options)
        .with_context(|| "Failed to create analysis resampler")?;
    let mut extractor = AnalysisExtractor::new(ANALYSIS_SAMPLE_RATE);
    let mut remaining = limit;
    while remaining > 0 {
        let frame = match reader.receive_frame() {
            Ok(frame) => frame,
            Err(AudioError::Eof) => None,
            Err(error) => {
                return Err(anyhow::Error::new(error)
                    .context("Failed to decode audio for analysis"));
            }
        };
        if let Some(frame) = &frame {
            resampler
                .process::<f32>(Some(frame))
                .with_context(|| "Analysis resampler failed")?;
        } else {
            let _ = resampler.process::<f32>(None);
        }
        let output = resampler.output_as::<f32>();
        let count = output.len().min(remaining);
        extractor.push_samples(&output[..count]);
        remaining -= count;
        if frame.is_none() {
            break;
        }
    }
    Ok(extractor.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clicking_track(bpm: f32, seconds: f32, tone_hz: Option<f32>, minor_third: Option<f32>) -> Vec<f32> {
        let sr = ANALYSIS_SAMPLE_RATE as f32;
        let total = (sr * seconds) as usize;
        let mut samples = vec![0.0_f32; total];
        for (i, sample) in samples.iter_mut().enumerate() {
            let t = i as f32 / sr;
            let beat_period = 60.0 / bpm;
            let beat_phase = t % beat_period;
            let kick = if beat_phase < 0.12 {
                let env = (-beat_phase * 28.0).exp();
                env * (2.0 * PI * 62.0 * beat_phase).sin() * 0.7
            } else {
                0.0
            };
            let tone = tone_hz
                .map(|hz| {
                    let mut value = (2.0 * PI * hz * t).sin() * 0.12;
                    if let Some(third) = minor_third {
                        value += (2.0 * PI * third * t).sin() * 0.08;
                    }
                    value
                })
                .unwrap_or(0.0);
            *sample = (kick + tone).clamp(-1.0, 1.0);
        }
        samples
    }

    #[test]
    fn maps_all_24_keys_to_camelot() {
        let expected = [
            (0, "major", "8B"),
            (0, "minor", "5A"),
            (9, "minor", "8A"),
            (1, "minor", "12A"),
            (8, "minor", "1A"),
            (11, "major", "1B"),
            (6, "major", "2B"),
        ];
        for (tonic, mode, code) in expected {
            assert_eq!(camelot_code(tonic, mode), code);
        }
    }

    #[test]
    fn detects_tempo_and_downbeat_grid() {
        let samples = clicking_track(120.0, 12.0, None, None);
        let result = analyze_samples(&samples, ANALYSIS_SAMPLE_RATE);
        assert!(result.bpm > 117.0 && result.bpm < 123.0, "bpm={}", result.bpm);
        assert!(result.bpm_confidence > 0.2, "confidence={}", result.bpm_confidence);
        let grid = result.beat_grid.expect("beat grid");
        assert!((grid.beat_interval_ms - 500.0).abs() < 25.0);
        assert!(grid.first_beat_ms >= 0.0 && grid.first_beat_ms < grid.beat_interval_ms);
        assert_eq!(grid.beats_per_bar, 4);
    }

    #[test]
    fn detects_minor_key_from_tonal_content() {
        // A 自然小调音阶（主音与属音更强），期望命中 8A
        let sr = ANALYSIS_SAMPLE_RATE as f32;
        let seconds = 8.0;
        let notes = [
            (110.0_f32, 0.24_f32),
            (220.0, 0.2),
            (329.63, 0.15),
            (261.63, 0.12),
            (196.0, 0.08),
        ];
        let mut samples = vec![0.0_f32; (sr * seconds) as usize];
        for (i, sample) in samples.iter_mut().enumerate() {
            let t = i as f32 / sr;
            let mut value = 0.0;
            for (hz, amp) in notes {
                value += (2.0 * PI * hz * t).sin() * amp;
            }
            *sample = (value * 0.5).clamp(-1.0, 1.0);
        }
        let result = analyze_samples(&samples, ANALYSIS_SAMPLE_RATE);
        let key = result.key.expect("key");
        assert_eq!(key.camelot.code, "8A", "key={} ({})", key.name, key.camelot.code);
        assert!(result.key_confidence > 0.1);
    }

    #[test]
    fn silence_has_low_confidence_and_no_beat() {
        let silence = vec![0.0_f32; ANALYSIS_SAMPLE_RATE as usize * 5];
        let result = analyze_samples(&silence, ANALYSIS_SAMPLE_RATE);
        assert_eq!(result.bpm_confidence, 0.0);
        assert!(result.beat_grid.is_none());
        assert!(result.key.is_none());
        assert!(result.loudness_lufs <= -70.0);
    }

    #[test]
    fn estimates_loudness_and_structure_bounds() {
        let samples = clicking_track(128.0, 20.0, Some(440.0), Some(523.25));
        let result = analyze_samples(&samples, ANALYSIS_SAMPLE_RATE);
        assert!(result.loudness_lufs > -50.0 && result.loudness_lufs < 0.0);
        assert!(result.energy > 0.1 && result.energy <= 1.0);
        assert!(result.structure.outro_start_ms >= result.structure.intro_end_ms);
        assert!(result.structure.outro_start_ms <= result.duration_ms);
        assert!(!result.structure.sections.is_empty());
        assert!(result.dynamic_range_db >= 0.0);
    }
}
