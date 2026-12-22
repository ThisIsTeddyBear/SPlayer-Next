use std::fs::File;

use anyhow::Result;
use ffmpeg_audio::{AudioReader, ResampleOptions};
use rustfft::{num_complex::Complex32, FftPlanner};

const SAMPLE_RATE: usize = 4_000;
const FRAME_SIZE: usize = 256;
const HOP_SIZE: usize = 80;
const HOP_MS: u32 = (HOP_SIZE * 1_000 / SAMPLE_RATE) as u32;
const BANDS: usize = 5;
const BAND_EDGES: [usize; BANDS + 1] = [2, 5, 12, 25, 52, 125];
const BLOCK_FRAMES: usize = 100;
const SECTION_FRAMES: usize = 25;
const MAX_FRAMES: usize = 15 * 60 * SAMPLE_RATE / HOP_SIZE;
const MIN_MATCH: f32 = 0.66;
const MIN_CANDIDATE_MATCH: f32 = 0.52;
const MIN_SECTION_MATCH: f32 = 0.58;
const MIN_RECHECK_MATCH: f32 = 0.72;
const MIN_RECHECK_ANCHOR_MS: u32 = 4_000;
const MAX_RECHECK_GAP_MS: u32 = 10_000;
const MIN_PEAK_GAP: f32 = 0.035;
const SAME_PEAK_FRAMES: usize = 10;
const MAX_BLOCK_CANDIDATES: usize = 6;
const OFFSET_TOLERANCE_FRAMES: usize = 2;
const MAX_RUN_GAP_FRAMES: usize = MAX_RECHECK_GAP_MS as usize / HOP_MS as usize;

type Feature = [f32; BANDS];

pub struct Segment {
    pub audio_start_ms: u32,
    pub audio_end_ms: u32,
    pub video_start_ms: u32,
}

struct Candidate {
    audio_start: usize,
    video_start: usize,
    len: usize,
    score: f32,
    unique: bool,
}

impl Candidate {
    fn offset_change(&self, next: &Self) -> usize {
        (self.audio_start + next.video_start).abs_diff(next.audio_start + self.video_start)
    }
}

/// 按频带提取短时能量变化，减少音量差、压缩编码和混音差异对匹配的影响。
fn fingerprint(path: &str) -> Result<Vec<Feature>> {
    let mut reader = AudioReader::new(File::open(path)?)?.into_resampled(
        ResampleOptions::new()
            .sample_rate(SAMPLE_RATE as i32)
            .channels(1)
            .format::<f32>(),
    )?;
    let fft = FftPlanner::<f32>::new().plan_fft_forward(FRAME_SIZE);
    let mut scratch = vec![Complex32::default(); fft.get_inplace_scratch_len()];
    let mut spectrum = [Complex32::default(); FRAME_SIZE];
    let window: [f32; FRAME_SIZE] = std::array::from_fn(|i| {
        0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / FRAME_SIZE as f32).cos()
    });
    let mut samples = Vec::new();
    let mut features = Vec::new();
    let mut previous = None;

    while features.len() < MAX_FRAMES {
        let Some(frame) = reader.receive_frame_as::<f32>()? else {
            break;
        };
        samples.extend_from_slice(frame);
        let mut start = 0;
        while start + FRAME_SIZE <= samples.len() && features.len() < MAX_FRAMES {
            for i in 0..FRAME_SIZE {
                spectrum[i] = Complex32::new(samples[start + i] * window[i], 0.0);
            }
            fft.process_with_scratch(&mut spectrum, &mut scratch);
            let energy: Feature = std::array::from_fn(|band| {
                let power: f32 = spectrum[BAND_EDGES[band]..BAND_EDGES[band + 1]]
                    .iter()
                    .map(Complex32::norm_sqr)
                    .sum();
                power.max(1e-4).ln()
            });
            features.push(previous.map_or([0.0; BANDS], |prior: Feature| {
                std::array::from_fn(|band| (energy[band] - prior[band]).clamp(-3.0, 3.0))
            }));
            previous = Some(energy);
            start += HOP_SIZE;
        }
        drop(samples.drain(..start));
    }

    Ok(features)
}

fn section_matches(audio: &[Feature], video: &[Feature], threshold: f32) -> bool {
    let mut dot = 0.0;
    let mut audio_power = 0.0;
    let mut video_power = 0.0;
    for (&a, &b) in audio.iter().flatten().zip(video.iter().flatten()) {
        dot += a * b;
        audio_power += a * a;
        video_power += b * b;
    }
    let energy = (audio_power * video_power).sqrt();
    energy >= 0.5 && dot >= energy * threshold
}

/// 对偏移一致且至少一端有长匹配的间隔，在原位置复核短窗口。
fn recover_matched_sections(
    audio: &[Feature],
    video: &[Feature],
    matches: &[Segment],
) -> Vec<Segment> {
    let mut recovered = Vec::new();
    let mut covered_audio_end = 0;
    for pair in matches.windows(2) {
        let previous = &pair[0];
        let next = &pair[1];
        covered_audio_end = previous.audio_end_ms.max(covered_audio_end);
        if covered_audio_end > previous.audio_end_ms {
            continue;
        }
        let previous_length = previous.audio_end_ms - previous.audio_start_ms;
        let next_length = next.audio_end_ms - next.audio_start_ms;
        let Some(gap) = next.audio_start_ms.checked_sub(previous.audio_end_ms) else {
            continue;
        };
        let video_start_ms = previous.video_start_ms + previous_length;
        let Some(video_gap) = next.video_start_ms.checked_sub(video_start_ms) else {
            continue;
        };
        if gap > MAX_RECHECK_GAP_MS
            || video_gap.abs_diff(gap) > OFFSET_TOLERANCE_FRAMES as u32 * HOP_MS
            || previous_length.max(next_length) < MIN_RECHECK_ANCHOR_MS
        {
            continue;
        }

        let audio_start = (previous.audio_end_ms / HOP_MS) as usize;
        let video_start = (video_start_ms / HOP_MS) as usize;
        let gap_frames = (gap.min(video_gap) / HOP_MS) as usize;
        let audio_gap = &audio[audio_start..audio_start + gap_frames];
        let video_gap = &video[video_start..video_start + gap_frames];
        for (index, (audio_section, video_section)) in audio_gap
            .chunks_exact(SECTION_FRAMES)
            .zip(video_gap.chunks_exact(SECTION_FRAMES))
            .enumerate()
        {
            if section_matches(audio_section, video_section, MIN_RECHECK_MATCH) {
                let offset = (index * SECTION_FRAMES) as u32 * HOP_MS;
                let audio_start_ms = previous.audio_end_ms + offset;
                recovered.push(Segment {
                    audio_start_ms,
                    audio_end_ms: audio_start_ms + SECTION_FRAMES as u32 * HOP_MS,
                    video_start_ms: video_start_ms + offset,
                });
            }
        }
    }
    recovered
}

/// 选择双轨均向前的匹配路径，对缺乏连续证据的偏移变化加罚。
fn select_match_path(candidates: &[Candidate]) -> Vec<&Candidate> {
    let mut best = Vec::with_capacity(candidates.len());
    let mut previous = Vec::with_capacity(candidates.len());
    for (index, candidate) in candidates.iter().enumerate() {
        let mut preceding_score = 0.0;
        let mut preceding_index = None;
        for (prior_index, prior) in candidates[..index].iter().enumerate() {
            if prior.video_start + prior.len > candidate.video_start
                || prior.audio_start + prior.len > candidate.audio_start + OFFSET_TOLERANCE_FRAMES
            {
                continue;
            }
            let change = prior.offset_change(candidate);
            let penalty = if change <= OFFSET_TOLERANCE_FRAMES {
                0.0
            } else {
                0.22 + (change as f32 / 1000.0).min(0.18)
            };
            let score = best[prior_index] - penalty;
            if score > preceding_score {
                preceding_score = score;
                preceding_index = Some(prior_index);
            }
        }
        let weight = candidate.len as f32 / BLOCK_FRAMES as f32;
        best.push(preceding_score + (candidate.score - MIN_CANDIDATE_MATCH) * weight);
        previous.push(preceding_index);
    }

    let mut path = Vec::new();
    let mut current = best
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(i, _)| i);
    while let Some(index) = current {
        path.push(&candidates[index]);
        current = previous[index];
    }
    path.reverse();
    path
}

/// 利用归一化互相关保留多个候选，再沿匹配路径复核短区段。
fn match_blocks(audio: &[Feature], video: &[Feature]) -> Vec<Segment> {
    if audio.len() < BLOCK_FRAMES || video.len() < BLOCK_FRAMES {
        return Vec::new();
    }

    let fft_size = (audio.len() + BLOCK_FRAMES - 1).next_power_of_two();
    let mut planner = FftPlanner::<f32>::new();
    let forward = planner.plan_fft_forward(fft_size);
    let inverse = planner.plan_fft_inverse(fft_size);
    let mut scratch = vec![
        Complex32::default();
        forward.get_inplace_scratch_len().max(inverse.get_inplace_scratch_len())
    ];
    let audio_spectra: [Vec<Complex32>; BANDS] = std::array::from_fn(|band| {
        let mut spectrum = vec![Complex32::default(); fft_size];
        for (bin, frame) in spectrum.iter_mut().zip(audio) {
            bin.re = frame[band];
        }
        forward.process_with_scratch(&mut spectrum, &mut scratch);
        spectrum
    });

    let mut energies = Vec::with_capacity(audio.len() + 1);
    energies.push(0.0f64);
    for frame in audio {
        let energy: f64 = frame.iter().map(|value| f64::from(value * value)).sum();
        energies.push(energies[energies.len() - 1] + energy);
    }

    let mut spectrum = vec![Complex32::default(); fft_size];
    let mut correlation = vec![Complex32::default(); fft_size];
    let mut scores = vec![0.0f32; audio.len()];
    let mut candidates = Vec::new();

    for (index, block) in video.chunks(BLOCK_FRAMES).enumerate() {
        if block.len() < BLOCK_FRAMES / 2 {
            break;
        }
        let video_energy: f32 = block.iter().flatten().map(|value| value * value).sum();
        if video_energy < 2.0 {
            continue;
        }

        correlation.fill(Complex32::default());
        for (band, audio_spectrum) in audio_spectra.iter().enumerate() {
            spectrum.fill(Complex32::default());
            for (bin, frame) in spectrum.iter_mut().zip(block) {
                bin.re = frame[band];
            }
            forward.process_with_scratch(&mut spectrum, &mut scratch);
            for ((result, audio_bin), video_bin) in
                correlation.iter_mut().zip(audio_spectrum).zip(&spectrum)
            {
                *result += *audio_bin * video_bin.conj();
            }
        }
        inverse.process_with_scratch(&mut correlation, &mut scratch);

        let scores = &mut scores[..=audio.len() - block.len()];
        for (start, score) in scores.iter_mut().enumerate() {
            let audio_energy = (energies[start + block.len()] - energies[start]) as f32;
            let denominator = fft_size as f32 * (audio_energy * video_energy).sqrt();
            *score = if audio_energy < 2.0 {
                0.0
            } else {
                correlation[start].re / denominator
            };
        }

        let first = candidates.len();
        for _ in 0..MAX_BLOCK_CANDIDATES {
            let Some((start, score)) = scores
                .iter()
                .copied()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(&b.1))
            else {
                break;
            };
            if score <= MIN_CANDIDATE_MATCH {
                break;
            }
            candidates.push(Candidate {
                audio_start: start,
                video_start: index * BLOCK_FRAMES,
                len: block.len(),
                score,
                unique: false,
            });
            let left = start.saturating_sub(SAME_PEAK_FRAMES);
            let right = (start + SAME_PEAK_FRAMES + 1).min(scores.len());
            scores[left..right].fill(0.0);
        }
        let block_candidates = &mut candidates[first..];
        let second = block_candidates
            .get(1)
            .map_or(0.0, |candidate| candidate.score);
        if let Some(best) = block_candidates.first_mut() {
            best.unique = best.score >= MIN_MATCH && best.score - second >= MIN_PEAK_GAP;
        }
    }

    let path = select_match_path(&candidates);
    if !path.iter().any(|candidate| candidate.unique) {
        return Vec::new();
    }
    let mut segments: Vec<Segment> = Vec::new();
    for run in path.chunk_by(|prior, next| {
        prior.offset_change(next) <= OFFSET_TOLERANCE_FRAMES
            && next.video_start - (prior.video_start + prior.len) <= MAX_RUN_GAP_FRAMES
    }) {
        // 重复段需要多个强命中互证，弱命中只补充已有锚点的连续区段。
        if !run.iter().any(|candidate| candidate.unique)
            && run
                .iter()
                .filter(|candidate| candidate.score >= MIN_MATCH)
                .count()
                < 2
        {
            continue;
        }

        for candidate in run {
            let block = &video[candidate.video_start..candidate.video_start + candidate.len];
            for (section_index, section) in block.chunks(SECTION_FRAMES).enumerate() {
                let offset = section_index * SECTION_FRAMES;
                let audio_start = candidate.audio_start + offset;
                let audio_section = &audio[audio_start..audio_start + section.len()];
                if !section_matches(audio_section, section, MIN_SECTION_MATCH) {
                    continue;
                }

                let mut video_start_ms = (candidate.video_start + offset) as u32 * HOP_MS;
                let mut audio_start_ms = audio_start as u32 * HOP_MS;
                let audio_end_ms = audio_start_ms + section.len() as u32 * HOP_MS;
                if let Some(last) = segments.last_mut() {
                    let last_video_end_ms =
                        last.video_start_ms + last.audio_end_ms - last.audio_start_ms;
                    if video_start_ms == last_video_end_ms
                        && audio_start_ms.abs_diff(last.audio_end_ms) <= 2 * HOP_MS
                        && audio_end_ms > last.audio_end_ms
                    {
                        // 取较短的终点，避免合并后的映射越过任一轨的已匹配数据。
                        last.audio_end_ms =
                            audio_end_ms.min(last.audio_end_ms + section.len() as u32 * HOP_MS);
                        continue;
                    }
                    let trim = last
                        .audio_end_ms
                        .saturating_sub(audio_start_ms)
                        .max(last_video_end_ms.saturating_sub(video_start_ms));
                    audio_start_ms += trim;
                    video_start_ms += trim;
                }
                if audio_start_ms < audio_end_ms {
                    segments.push(Segment {
                        audio_start_ms,
                        audio_end_ms,
                        video_start_ms,
                    });
                }
            }
        }
    }

    let recovered = recover_matched_sections(audio, video, &segments);
    if !recovered.is_empty() {
        segments.extend(recovered);
        segments.sort_by_key(|segment| segment.audio_start_ms);
    }
    segments
}

pub fn match_video(audio_path: &str, video_path: &str) -> Result<Vec<Segment>> {
    let audio = fingerprint(audio_path)?;
    let video = fingerprint(video_path)?;
    Ok(match_blocks(&audio, &video))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_separate_video_edits_without_claiming_the_gap() {
        let mut seed = 17u32;
        let audio: Vec<Feature> = (0..800)
            .map(|_| {
                std::array::from_fn(|_| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (seed >> 24) as f32 / 128.0 - 1.0
                })
            })
            .collect();
        let mut video = audio[50..250].to_vec();
        video.extend([[0.0; BANDS]; BLOCK_FRAMES]);
        video.extend_from_slice(&audio[460..660]);

        let matches = match_blocks(&audio, &video);
        assert_eq!(matches.len(), 2);
        assert_eq!(matches[0].audio_start_ms, 1_000);
        assert_eq!(matches[0].audio_end_ms, 5_000);
        assert_eq!(matches[0].video_start_ms, 0);
        assert_eq!(matches[1].audio_start_ms, 9_200);
        assert_eq!(matches[1].audio_end_ms, 13_200);
        assert_eq!(matches[1].video_start_ms, 6_000);
    }

    #[test]
    fn uses_surrounding_blocks_to_place_a_repeated_phrase() {
        let mut seed = 17u32;
        let mut audio: Vec<Feature> = (0..800)
            .map(|_| {
                std::array::from_fn(|_| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (seed >> 24) as f32 / 128.0 - 1.0
                })
            })
            .collect();
        audio.copy_within(100..300, 500);
        let matches = match_blocks(&audio, &audio[..400]);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].audio_start_ms, 0);
        assert_eq!(matches[0].audio_end_ms, 8_000);
        assert_eq!(matches[0].video_start_ms, 0);
        assert!(match_blocks(&audio, &audio[100..300]).is_empty());
    }

    #[test]
    fn rechecks_only_waveform_supported_sections_at_a_shared_offset() {
        let audio = vec![[1.0; BANDS]; 500];
        let mut video = audio.clone();
        video[225..250].fill([-1.0; BANDS]);
        let mut anchors = [
            Segment {
                audio_start_ms: 0,
                audio_end_ms: 4_000,
                video_start_ms: 0,
            },
            Segment {
                audio_start_ms: 5_500,
                audio_end_ms: 9_500,
                video_start_ms: 5_500,
            },
        ];

        let recovered = recover_matched_sections(&audio, &video, &anchors);
        assert_eq!(recovered.len(), 2);
        assert_eq!(recovered[0].audio_start_ms, 4_000);
        assert_eq!(recovered[0].audio_end_ms, 4_500);
        assert_eq!(recovered[1].audio_start_ms, 5_000);
        assert_eq!(recovered[1].video_start_ms, 5_000);

        anchors[1].video_start_ms = 5_000;
        assert!(recover_matched_sections(&audio, &video, &anchors).is_empty());
    }
}
