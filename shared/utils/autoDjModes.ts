import type { AutoDjMode, AutoDjModeProfile } from "../types/autoDj";

/** Smart Mix 默认权重：BPM 35%、和声 25%、能量 20%、曲风 10%、偏好/多样性 10% */
const SMART_WEIGHTS = {
  bpm: 0.35,
  harmonic: 0.25,
  energy: 0.2,
  genre: 0.1,
  preference: 0.1,
};

export const AUTO_DJ_MODES: Record<AutoDjMode, AutoDjModeProfile> = {
  smart: {
    id: "smart",
    weights: SMART_WEIGHTS,
    preferredBars: 8,
    minBars: 2,
    maxBars: 16,
    energyTargetBias: 0.04,
    discovery: false,
    randomness: 0.04,
    repetitionPenalty: 0.6,
  },
  party: {
    id: "party",
    weights: { bpm: 0.36, harmonic: 0.24, energy: 0.22, genre: 0.1, preference: 0.08 },
    preferredBars: 8,
    minBars: 4,
    maxBars: 16,
    energyTargetBias: 0.18,
    discovery: false,
    randomness: 0.03,
    repetitionPenalty: 0.55,
  },
  chill: {
    id: "chill",
    weights: { bpm: 0.3, harmonic: 0.3, energy: 0.22, genre: 0.1, preference: 0.08 },
    preferredBars: 16,
    minBars: 8,
    maxBars: 16,
    energyTargetBias: -0.16,
    discovery: false,
    randomness: 0.02,
    repetitionPenalty: 0.7,
  },
  energy: {
    id: "energy",
    weights: { bpm: 0.32, harmonic: 0.2, energy: 0.3, genre: 0.08, preference: 0.1 },
    preferredBars: 8,
    minBars: 4,
    maxBars: 16,
    energyTargetBias: 0.28,
    discovery: false,
    randomness: 0.03,
    repetitionPenalty: 0.5,
  },
  discovery: {
    id: "discovery",
    weights: { bpm: 0.28, harmonic: 0.22, energy: 0.18, genre: 0.06, preference: 0.26 },
    preferredBars: 4,
    minBars: 2,
    maxBars: 8,
    energyTargetBias: 0.08,
    discovery: true,
    randomness: 0.1,
    repetitionPenalty: 0.35,
  },
};

export const getModeProfile = (mode: AutoDjMode): AutoDjModeProfile => {
  return AUTO_DJ_MODES[mode] ?? AUTO_DJ_MODES.smart;
};

/** 各模式用于创建/开始混合的稳定顺序，便于 UI 枚举 */
export const AUTO_DJ_MODE_LIST: AutoDjMode[] = [
  "smart",
  "party",
  "chill",
  "energy",
  "discovery",
];
