//! Auto DJ 混音 DSP：等功率交叉淡化、低切/高切交叉分频、低音交换、防削波限幅。
//!
//! 所有函数都不访问设备，可用于离线单测与实时输出回调。

use std::f32::consts::{FRAC_PI_2, PI};

/// 人声重叠时中高频衰减量（约 -2.4 dB）
const VOCAL_DUCK_DEPTH: f32 = 0.24;
/// 低音分频点
pub const BASS_CROSSOVER_HZ: f32 = 120.0;
/// 输出限幅上限
pub const OUTPUT_CEILING: f32 = 0.98;
const LIMITER_RELEASE: f32 = 0.0005;
const MIN_TEMPO_RATIO: f32 = 0.95;
const MAX_TEMPO_RATIO: f32 = 1.05;

/// 等功率交叉淡化增益，进度 0 = 完全上一首，1 = 完全下一首
pub fn equal_power_gains(progress: f32, curve_exponent: f32) -> (f32, f32) {
    let p = progress.clamp(0.0, 1.0);
    let exponent = if curve_exponent.is_finite() {
        curve_exponent.clamp(0.6, 1.6)
    } else {
        1.0
    };
    let curved = p.powf(exponent);
    let angle = curved * FRAC_PI_2;
    (angle.cos(), angle.sin())
}

/// 低音交换增益：在过渡中点附近用短等功率交叉完成低频切换
pub fn bass_swap_gains(progress: f32) -> (f32, f32) {
    let p = progress.clamp(0.0, 1.0);
    let t = ((p - 0.42) / 0.16).clamp(0.0, 1.0);
    let angle = t * FRAC_PI_2;
    (angle.cos(), angle.sin())
}

/// 双人声重叠时的中频规避衰减增益
pub fn vocal_duck_gain(progress: f32, enabled: bool) -> f32 {
    if !enabled {
        return 1.0;
    }
    let p = progress.clamp(0.0, 1.0);
    let bell = (p * PI).sin().powi(2);
    1.0 - VOCAL_DUCK_DEPTH * bell
}

/// 混音结束后的渐进恢复原速倍率
pub fn restore_speed(elapsed_ms: f64, duration_ms: f64, from: f32, to: f32) -> f32 {
    if duration_ms <= 0.0 || !duration_ms.is_finite() {
        return to;
    }
    let t = (elapsed_ms / duration_ms).clamp(0.0, 1.0) as f32;
    from + (to - from) * t
}

/// 将输入速度倍率限制在 ±5% 范围内，非有限值回退 1.0
pub fn clamp_tempo_ratio(ratio: f32) -> f32 {
    if ratio.is_finite() {
        ratio.clamp(MIN_TEMPO_RATIO, MAX_TEMPO_RATIO)
    } else {
        1.0
    }
}

#[derive(Clone, Copy, Default)]
struct BiquadState {
    z1: f32,
    z2: f32,
}

impl BiquadState {
    #[inline]
    fn process(&mut self, coeffs: &BiquadCoeffs, x: f32) -> f32 {
        let y = coeffs.b0 * x + self.z1;
        self.z1 = coeffs.b1 * x - coeffs.a1 * y + self.z2;
        self.z2 = coeffs.b2 * x - coeffs.a2 * y;
        y
    }
}

#[derive(Clone, Copy)]
struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl BiquadCoeffs {
    fn lowpass(cutoff_hz: f32, sample_rate: f32) -> Self {
        let omega = 2.0 * PI * (cutoff_hz / sample_rate.max(1.0)).clamp(0.001, 0.45);
        let cos_omega = omega.cos();
        let sin_omega = omega.sin();
        let q = std::f32::consts::FRAC_1_SQRT_2;
        let alpha = sin_omega / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_omega) * 0.5) / a0,
            b1: (1.0 - cos_omega) / a0,
            b2: ((1.0 - cos_omega) * 0.5) / a0,
            a1: (-2.0 * cos_omega) / a0,
            a2: (1.0 - alpha) / a0,
        }
    }

    fn highpass(cutoff_hz: f32, sample_rate: f32) -> Self {
        let omega = 2.0 * PI * (cutoff_hz / sample_rate.max(1.0)).clamp(0.001, 0.45);
        let cos_omega = omega.cos();
        let sin_omega = omega.sin();
        let q = std::f32::consts::FRAC_1_SQRT_2;
        let alpha = sin_omega / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_omega) * 0.5) / a0,
            b1: (-(1.0 + cos_omega)) / a0,
            b2: ((1.0 + cos_omega) * 0.5) / a0,
            a1: (-2.0 * cos_omega) / a0,
            a2: (1.0 - alpha) / a0,
        }
    }
}

/// 两级 Butterworth 级联（Linkwitz-Riley 4 阶）分频器，按声道独立保存状态
pub struct BassSplitter {
    channels: usize,
    lp_coeffs: BiquadCoeffs,
    hp_coeffs: BiquadCoeffs,
    lp_state: Vec<[BiquadState; 2]>,
    hp_state: Vec<[BiquadState; 2]>,
}

impl BassSplitter {
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        let channels = usize::from(channels.max(1));
        let rate = sample_rate as f32;
        Self {
            channels,
            lp_coeffs: BiquadCoeffs::lowpass(BASS_CROSSOVER_HZ, rate),
            hp_coeffs: BiquadCoeffs::highpass(BASS_CROSSOVER_HZ, rate),
            lp_state: vec![[BiquadState::default(); 2]; channels],
            hp_state: vec![[BiquadState::default(); 2]; channels],
        }
    }

    pub fn reset(&mut self) {
        for channel in &mut self.lp_state {
            *channel = [BiquadState::default(); 2];
        }
        for channel in &mut self.hp_state {
            *channel = [BiquadState::default(); 2];
        }
    }

    /// 处理单帧（交错声道各一个样本），输出低频与高频分量
    pub fn process_frame(&mut self, input: &[f32], low: &mut [f32], high: &mut [f32]) {
        for channel in 0..self.channels {
            let x = input.get(channel).copied().unwrap_or(0.0);
            let mut lp = x;
            for stage in 0..2 {
                lp = self.lp_state[channel][stage].process(&self.lp_coeffs, lp);
            }
            let mut hp = x;
            for stage in 0..2 {
                hp = self.hp_state[channel][stage].process(&self.hp_coeffs, hp);
            }
            if let Some(out) = low.get_mut(channel) {
                *out = lp;
            }
            if let Some(out) = high.get_mut(channel) {
                *out = hp;
            }
        }
    }
}

/// 瞬时攻击/缓慢释放的主输出限幅器，防止叠加与 EQ 增益导致削波
pub struct MasterLimiter {
    gain: f32,
    ceiling: f32,
}

impl MasterLimiter {
    pub fn new() -> Self {
        Self {
            gain: 1.0,
            ceiling: OUTPUT_CEILING,
        }
    }

    pub fn process_frame(&mut self, frame: &mut [f32]) {
        let peak = frame
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        if !peak.is_finite() {
            frame.fill(0.0);
            self.gain = 1.0;
            return;
        }
        if peak * self.gain >= self.ceiling {
            self.gain = self.ceiling / peak;
        } else {
            self.gain += (1.0 - self.gain) * LIMITER_RELEASE;
        }
        for sample in frame.iter_mut() {
            *sample = (*sample * self.gain).clamp(-self.ceiling, self.ceiling);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::FRAC_1_SQRT_2;

    #[test]
    fn equal_power_crossfade_keeps_constant_power() {
        for step in 0..=20 {
            let progress = step as f32 / 20.0;
            let (out, incoming) = equal_power_gains(progress, 1.0);
            let power = out * out + incoming * incoming;
            assert!((power - 1.0).abs() < 1e-5, "power={power}");
        }
        assert_eq!(equal_power_gains(0.0, 1.0), (1.0, 0.0));
    }

    #[test]
    fn bass_swap_hands_over_in_the_middle() {
        let (out_start, in_start) = bass_swap_gains(0.0);
        assert!((out_start - 1.0).abs() < 1e-6);
        assert!(in_start.abs() < 1e-6);
        let (out_mid, in_mid) = bass_swap_gains(0.5);
        assert!((out_mid - FRAC_1_SQRT_2).abs() < 1e-3);
        assert!((in_mid - FRAC_1_SQRT_2).abs() < 1e-3);
        assert!((out_mid * out_mid + in_mid * in_mid - 1.0).abs() < 1e-4);
        let (out_end, in_end) = bass_swap_gains(1.0);
        assert!(out_end.abs() < 1e-5);
        assert!((in_end - 1.0).abs() < 1e-5);
    }

    #[test]
    fn exponent_curve_stays_equal_power() {
        for exponent in [0.7_f32, 1.0, 1.4] {
            for step in 0..=10 {
                let (out, incoming) = equal_power_gains(step as f32 / 10.0, exponent);
                assert!((out * out + incoming * incoming - 1.0).abs() < 1e-4);
            }
        }
    }

    #[test]
    fn limiter_never_exceeds_ceiling() {
        let mut limiter = MasterLimiter::new();
        for sample in [0.9_f32, -1.4, 3.2, 0.4, -0.7, 2.5] {
            let mut frame = [sample, -sample];
            limiter.process_frame(&mut frame);
            assert!(frame.iter().all(|value| value.abs() <= OUTPUT_CEILING + 1e-6));
        }
    }

    #[test]
    fn crossover_separates_bass_and_treble() {
        let sample_rate = 48_000;
        let run = |freq: f32| -> (f32, f32) {
            let mut splitter = BassSplitter::new(sample_rate, 2);
            let mut low = [0.0_f32; 2];
            let mut high = [0.0_f32; 2];
            let mut energy_low = 0.0_f32;
            let mut energy_high = 0.0_f32;
            for i in 0..4096 {
                let t = i as f32 / sample_rate as f32;
                let sample = (2.0 * PI * freq * t).sin() * 0.4;
                splitter.process_frame(&[sample, -sample], &mut low, &mut high);
                if i > 1024 {
                    energy_low += low[0] * low[0] + low[1] * low[1];
                    energy_high += high[0] * high[0] + high[1] * high[1];
                }
            }
            assert!((low[0] + low[1]).abs() < 1e-6);
            (energy_low, energy_high)
        };
        let (bass_low, bass_high) = run(60.0);
        assert!(bass_low > bass_high * 8.0, "bass low={bass_low} high={bass_high}");
        let (treble_low, treble_high) = run(4000.0);
        assert!(
            treble_high > treble_low * 8.0,
            "treble low={treble_low} high={treble_high}"
        );
    }

    #[test]
    fn tempo_ratio_is_clamped_to_five_percent() {
        assert_eq!(clamp_tempo_ratio(1.2), 1.05);
        assert_eq!(clamp_tempo_ratio(0.7), 0.95);
        assert_eq!(clamp_tempo_ratio(f32::NAN), 1.0);
    }

    #[test]
    fn restore_ramp_reaches_original_tempo() {
        assert!((restore_speed(0.0, 4000.0, 1.04, 1.0) - 1.04).abs() < 1e-6);
        assert!((restore_speed(2000.0, 4000.0, 1.04, 1.0) - 1.02).abs() < 1e-5);
        assert!((restore_speed(9000.0, 4000.0, 1.04, 1.0) - 1.0).abs() < 1e-6);
    }
}
