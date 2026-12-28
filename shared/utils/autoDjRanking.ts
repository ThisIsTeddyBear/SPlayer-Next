import type {
  AutoDjCandidate,
  AutoDjModeProfile,
  AutoDjRankedCandidate,
  AutoDjRankingContext,
  AutoDjScoreBreakdown,
  CamelotKey,
} from "../types/autoDj";
import { getModeProfile } from "./autoDjModes";
import { camelotCompatibility } from "./camelot";
import { foldBpmToReference } from "./autoDjPlanner";

const NEUTRAL_SCORE = 0.5;
const MAX_TEMPO_DEVIATION = 0.05;
const WEAK_TEMPO_DEVIATION = 0.12;

const GENRE_GROUPS: string[][] = [
  [
    "electronic",
    "edm",
    "dance",
    "house",
    "techno",
    "trance",
    "dubstep",
    "dnb",
    "drum and bass",
    "synthpop",
  ],
  ["rock", "metal", "punk", "grunge", "alternative", "indie rock"],
  ["pop", "kpop", "jpop", "cpop", "mandopop"],
  ["hip-hop", "hiphop", "rap", "trap", "r&b", "rnb", "soul"],
  ["jazz", "blues", "funk", "swing"],
  ["classical", "orchestral", "opera", "piano"],
  ["folk", "country", "acoustic", "singer-songwriter"],
  ["ambient", "lofi", "lo-fi", "chillout", "downtempo", "new age"],
];

const normalizeGenreList = (track: AutoDjCandidate["track"]): string[] => {
  const raw = track.genre ?? "";
  return raw
    .toLowerCase()
    .split(/[,;|/]+/)
    .map((item) => item.trim())
    .filter(Boolean);
};

const normalizeGenres = (track: AutoDjCandidate["track"]): string[] => normalizeGenreList(track);

const genreGroup = (genre: string): number => {
  for (let i = 0; i < GENRE_GROUPS.length; i++) {
    if (GENRE_GROUPS[i].some((token) => genre.includes(token) || token.includes(genre))) {
      return i;
    }
  }
  return -1;
};

const genreSimilarity = (currentGenres: string[], candidateGenres: string[]): number => {
  if (currentGenres.length === 0 || candidateGenres.length === 0) return NEUTRAL_SCORE;
  let best = 0;
  for (const current of currentGenres) {
    for (const candidate of candidateGenres) {
      if (current === candidate) {
        best = Math.max(best, 1);
        continue;
      }
      const a = genreGroup(current);
      const b = genreGroup(candidate);
      if (a >= 0 && a === b) best = Math.max(best, 0.72);
      else best = Math.max(best, 0.15);
    }
  }
  return best;
};

const artistNames = (track: AutoDjCandidate["track"]): string[] => {
  const names = (track.artists ?? [])
    .map((artist) => artist.name.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(names)];
};

const trackArtistKey = (track: AutoDjCandidate["track"]): string =>
  artistNames(track).join("\u0000");

/** 稳定哈希，用于确定性受控随机（不依赖 Math.random） */
export const deterministicHash01 = (seed: number, value: string): number => {
  let hash = 2166136261 ^ (seed | 0);
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0x5bd1e995);
  hash ^= hash >>> 15;
  return (hash >>> 0) / 4294967296;
};

const candidateBpm = (candidate: AutoDjCandidate): number => {
  const fromAnalysis = candidate.analysis?.beatGrid?.bpm ?? candidate.analysis?.bpm ?? 0;
  if (fromAnalysis > 0) return fromAnalysis;
  const fromSummary = candidate.summary?.bpm ?? 0;
  return fromSummary > 0 ? fromSummary : 0;
};

const candidateCamelot = (candidate: AutoDjCandidate): CamelotKey | null => {
  return candidate.analysis?.key?.camelot ?? candidate.summary?.camelot ?? null;
};

const candidateEnergy = (candidate: AutoDjCandidate): number | null => {
  const energy = candidate.analysis?.energy ?? candidate.summary?.energy;
  return typeof energy === "number" && Number.isFinite(energy) ? energy : null;
};

const scoreBpm = (currentBpm: number, nextBpm: number): { score: number; reason: string } => {
  if (!(currentBpm > 0) || !(nextBpm > 0)) {
    return { score: NEUTRAL_SCORE, reason: "missing-bpm" };
  }
  const folded = foldBpmToReference(nextBpm, currentBpm);
  const distance = Math.abs(Math.log2(folded.effectiveBpm / currentBpm));
  if (distance <= MAX_TEMPO_DEVIATION) {
    const score = 1 - (distance / MAX_TEMPO_DEVIATION) * 0.25;
    return {
      score,
      reason: folded.multiplier === 1 ? "bpm-match" : `bpm-match-${folded.multiplier}x`,
    };
  }
  if (distance <= WEAK_TEMPO_DEVIATION) {
    const score =
      0.75 * (1 - (distance - MAX_TEMPO_DEVIATION) / (WEAK_TEMPO_DEVIATION - MAX_TEMPO_DEVIATION));
    return { score: Math.max(0, score), reason: "bpm-close" };
  }
  return { score: 0.05, reason: "bpm-far" };
};

const scoreHarmonic = (
  currentKey: CamelotKey | null,
  nextKey: CamelotKey | null,
  harmonicMixing: boolean,
): { score: number; reason: string } => {
  if (!harmonicMixing) return { score: NEUTRAL_SCORE, reason: "harmonic-off" };
  if (!currentKey || !nextKey) return { score: NEUTRAL_SCORE, reason: "missing-key" };
  const score = camelotCompatibility(currentKey, nextKey);
  return {
    score,
    reason: score >= 0.8 ? "harmonic-strong" : score >= 0.5 ? "harmonic-ok" : "harmonic-clash",
  };
};

const scoreEnergy = (
  currentEnergy: number | null,
  nextEnergy: number | null,
  bias: number,
): { score: number; reason: string } => {
  if (nextEnergy === null) {
    return { score: NEUTRAL_SCORE, reason: "missing-energy" };
  }
  const baseline = currentEnergy ?? 0.5;
  const target = Math.max(0, Math.min(1, baseline + bias));
  const diff = Math.abs(nextEnergy - target);
  const score = Math.max(0, 1 - diff * 1.35);
  return { score, reason: diff <= 0.12 ? "energy-target" : "energy-off" };
};

const scoreGenre = (
  current: AutoDjCandidate["track"],
  candidate: AutoDjCandidate["track"],
): { score: number; reason: string } => {
  const currentGenres = normalizeGenres(current);
  const candidateGenres = normalizeGenres(candidate);
  if (currentGenres.length === 0 || candidateGenres.length === 0) {
    return { score: NEUTRAL_SCORE, reason: "missing-genre" };
  }
  const score = genreSimilarity(currentGenres, candidateGenres);
  return {
    score,
    reason: score >= 0.9 ? "genre-same" : score >= 0.6 ? "genre-related" : "genre-different",
  };
};

const scorePreference = (
  context: AutoDjRankingContext,
  candidate: AutoDjCandidate,
  profile: AutoDjModeProfile,
): { score: number; reason: string } => {
  const track = candidate.track;
  const reasons: string[] = [];
  let score = 0.78;
  const currentArtist = trackArtistKey(context.currentTrack);
  const candidateArtist = trackArtistKey(track);
  const recentArtists = new Set(context.recentArtists.map((name) => name.trim().toLowerCase()));
  if (candidateArtist && candidateArtist === currentArtist) {
    score *= 0.3 * (1 - profile.repetitionPenalty * 0.5);
    reasons.push("artist-repeat");
  } else if (artistNames(track).some((name) => recentArtists.has(name))) {
    score *= 0.45;
    reasons.push("artist-recent");
  }

  const recentTracks = new Set(context.recentTrackIds);
  if (recentTracks.has(track.id)) {
    score *= 0.18;
    reasons.push("track-repeat");
  }

  const albumKey = (value: AutoDjCandidate["track"]): string =>
    value.album?.id ?? value.album?.name ?? "";
  if (albumKey(track) && albumKey(track) === albumKey(context.currentTrack)) {
    score *= 0.85;
    reasons.push("album-repeat");
  }

  const playCount = context.playCounts[track.id] ?? 0;
  if (profile.discovery) {
    score += 0.22 * (1 - Math.min(1, playCount / 3));
    if (playCount === 0) reasons.push("discovery-new");
    score -= Math.min(0.3, playCount * 0.08);
  } else {
    score -= Math.min(0.12, playCount * 0.02);
  }

  if (context.recentGenres.length > 0) {
    const genres = normalizeGenres(track);
    if (genres.some((genre) => context.recentGenres.includes(genre))) {
      score -= 0.06;
    }
  }

  const jitter = (deterministicHash01(context.seed, track.id) - 0.5) * 2 * profile.randomness;
  score += jitter;
  if (Math.abs(jitter) > 0.0001) reasons.push("variety");
  return { score: Math.max(0, Math.min(1, score)), reason: reasons.join(",") || "variety-neutral" };
};

/**
 * 按当前模式权重对候选曲目排序
 * @param context - 当前曲目分析、历史记录、模式与确定性种子
 * @param candidates - 候选曲目列表
 * @returns 按分数降序排列的候选
 */
export const rankCandidates = (
  context: AutoDjRankingContext,
  candidates: readonly AutoDjCandidate[],
): AutoDjRankedCandidate[] => {
  const profile = getModeProfile(context.mode);
  const weights = profile.weights;
  const bias =
    context.energyDirection === "rise"
      ? 0.08
      : context.energyDirection === "fall"
        ? -0.08
        : profile.energyTargetBias;
  const currentBpm = context.currentAnalysis?.beatGrid?.bpm ?? context.currentAnalysis?.bpm ?? 0;
  const currentCamelot = context.currentAnalysis?.key?.camelot ?? null;
  const currentEnergy =
    typeof context.currentAnalysis?.energy === "number" &&
    Number.isFinite(context.currentAnalysis.energy)
      ? context.currentAnalysis.energy
      : null;
  const ranked: AutoDjRankedCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.track.id === context.currentTrack.id) continue;
    const bpm = scoreBpm(currentBpm, candidateBpm(candidate));
    const harmonic = scoreHarmonic(
      currentCamelot,
      candidateCamelot(candidate),
      context.harmonicMixing,
    );
    const energy = scoreEnergy(currentEnergy, candidateEnergy(candidate), bias);
    const genre = scoreGenre(context.currentTrack, candidate.track);
    const preference = scorePreference(context, candidate, profile);
    const breakdown: AutoDjScoreBreakdown = {
      bpm: bpm.score,
      harmonic: harmonic.score,
      energy: energy.score,
      genre: genre.score,
      preference: preference.score,
    };
    const weighted =
      breakdown.bpm * weights.bpm +
      breakdown.harmonic * weights.harmonic +
      breakdown.energy * weights.energy +
      breakdown.genre * weights.genre +
      breakdown.preference * weights.preference;
    const score =
      context.energyDirection && context.energyDirection !== "auto"
        ? weighted * 0.65 + energy.score * 0.35
        : weighted;
    const reasons = [
      bpm.reason,
      harmonic.reason,
      energy.reason,
      genre.reason,
      ...preference.reason.split(","),
    ].filter(Boolean);
    ranked.push({
      track: candidate.track,
      queueIndex: candidate.queueIndex,
      analysis: candidate.analysis,
      score,
      breakdown,
      reasons,
    });
  }
  ranked.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.queueIndex - b.queueIndex;
  });
  return ranked;
};
