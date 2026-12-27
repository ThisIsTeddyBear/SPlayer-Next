import type {
  AutoDjModeProfile,
  AutoDjSettings,
  BeatGrid,
  DjDeckId,
  TrackAnalysis,
  TransitionBars,
  TransitionDurationSetting,
  TransitionKind,
  AutoDjTransitionPlan,
} from "../types/autoDj";

import { selectMixCues } from "./autoDjCues";
import { camelotCompatibility } from "./camelot";

export { alignToDownbeat, alignToPhrase, vocalActivityAt, vocalOverlapScore } from "./autoDjCues";

const VALID_BARS: TransitionBars[] = [2, 4, 8, 16];
const DEFAULT_BPM = 120;
const BEAT_CONFIDENCE_MIN = 0.35;
const MAX_TEMPO_DEVIATION = 0.05;
const TARGET_LUFS = -14;
const MIN_LIVE_BARS = 2;
const DEFAULT_RESTORE_MS = 8000;

/** 单小节时长，4/4 拍 */
export const barDurationMs = (bpm: number, beatsPerBar = 4): number => {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : DEFAULT_BPM;
  return (60000 / safeBpm) * beatsPerBar;
};

/** 拍间隔，单位毫秒 */
export const beatIntervalMs = (bpm: number): number => {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : DEFAULT_BPM;
  return 60000 / safeBpm;
};

const normalizeDuration = (ms: number | undefined): number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;

const gridUsable = (grid: BeatGrid | null | undefined, confidence: number): grid is BeatGrid =>
  !!grid &&
  Number.isFinite(grid.bpm) &&
  grid.bpm >= 30 &&
  grid.bpm <= 300 &&
  Number.isFinite(grid.beatIntervalMs) &&
  grid.beatIntervalMs > 0 &&
  grid.confidence >= BEAT_CONFIDENCE_MIN &&
  Number.isFinite(grid.firstBeatMs) &&
  confidence >= BEAT_CONFIDENCE_MIN;

/** 将半速/倍速归一化到与参考 BPM 最近的倍率 */
export const foldBpmToReference = (
  bpm: number,
  referenceBpm: number,
): { effectiveBpm: number; multiplier: 0.5 | 1 | 2 } => {
  if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(referenceBpm) || referenceBpm <= 0) {
    return { effectiveBpm: bpm, multiplier: 1 };
  }
  const candidates: Array<{ multiplier: 0.5 | 1 | 2; distance: number }> = [
    { multiplier: 0.5, distance: Math.abs(Math.log2((bpm * 0.5) / referenceBpm)) },
    { multiplier: 1, distance: Math.abs(Math.log2(bpm / referenceBpm)) },
    { multiplier: 2, distance: Math.abs(Math.log2((bpm * 2) / referenceBpm)) },
  ];
  candidates.sort((a, b) => a.distance - b.distance);
  const best = candidates[0];
  return { effectiveBpm: bpm * best.multiplier, multiplier: best.multiplier };
};

/** 计算速度适配倍率（下一首输出速度 / 原始速度），超出 ±5% 返回 null */
export const computeTempoRatio = (
  outgoingBpm: number,
  incomingBpm: number,
): { ratio: number; multiplier: 0.5 | 1 | 2 } | null => {
  if (outgoingBpm <= 0 || incomingBpm <= 0) return null;
  const folded = foldBpmToReference(incomingBpm, outgoingBpm);
  const ratio = outgoingBpm / folded.effectiveBpm;
  if (!Number.isFinite(ratio) || Math.abs(ratio - 1) > MAX_TEMPO_DEVIATION + 1e-6) {
    return null;
  }
  return { ratio, multiplier: folded.multiplier };
};

const stepBars = (bars: TransitionBars, direction: -1 | 1): TransitionBars => {
  const index = VALID_BARS.indexOf(bars);
  const next = Math.max(0, Math.min(VALID_BARS.length - 1, index + direction));
  return VALID_BARS[next];
};

const clampBarsToRange = (bars: TransitionBars, profile: AutoDjModeProfile): TransitionBars => {
  let current = bars;
  if (current > profile.maxBars) current = profile.maxBars;
  if (current < profile.minBars) current = profile.minBars;
  return current;
};

/**
 * 选择自动过渡小节数：根据模式偏好、速度、歌曲结构与尾奏长度自适应
 * @param setting - auto 或用户指定小节数
 * @param profile - 模式画像
 * @param bpm - 当前曲目 BPM
 * @param current - 当前曲目分析
 * @param durationMs - 当前曲目时长
 * @param transitionLengthResolver - 外部未提供时返回默认
 */
export const resolveTransitionBars = (
  setting: TransitionDurationSetting,
  profile: AutoDjModeProfile,
  bpm: number,
  current: TrackAnalysis | null,
  durationMs: number,
): TransitionBars => {
  if (setting !== "auto") {
    const requested = setting as TransitionBars;
    if (VALID_BARS.includes(requested)) return requested;
  }
  const safeBpm = bpm > 0 ? bpm : DEFAULT_BPM;
  const barMs = barDurationMs(safeBpm);
  let bars = clampBarsToRange(profile.preferredBars, profile);
  if (safeBpm >= 150) bars = stepBars(bars, -1);
  else if (safeBpm > 0 && safeBpm <= 82) bars = stepBars(bars, 1);
  bars = clampBarsToRange(bars, profile);

  if (durationMs > 0) {
    const maxByDuration = Math.floor((durationMs * 0.4) / barMs);
    if (maxByDuration < bars) {
      const fitting = VALID_BARS.filter((candidate) => candidate <= maxByDuration);
      const minBars = Math.max(profile.minBars, MIN_LIVE_BARS) as TransitionBars;
      if (fitting.length > 0) {
        bars = fitting[fitting.length - 1];
      } else if (maxByDuration >= MIN_LIVE_BARS) {
        bars = MIN_LIVE_BARS as TransitionBars;
      } else {
        bars = minBars;
      }
    }
  }

  const outroStart = current?.structure.outroStartMs;
  if (current && typeof outroStart === "number" && Number.isFinite(outroStart) && durationMs > 0) {
    const outroMs = Math.max(0, durationMs - outroStart);
    if (outroMs > 0 && bars * barMs > outroMs * 1.5 && bars > MIN_LIVE_BARS) {
      bars = stepBars(bars, -1);
    }
    const introMs = current.structure.introEndMs;
    if (introMs > durationMs * 0.45 && bars > MIN_LIVE_BARS) {
      bars = stepBars(bars, -1);
    }
  }
  return clampBarsToRange(bars, profile);
};

/** 获取给定时间之后最近的拍点 */
export const alignToBeat = (grid: BeatGrid, targetMs: number, offsetBeats = 0): number => {
  const interval = grid.beatIntervalMs;
  if (!Number.isFinite(interval) || interval <= 0) return Math.max(0, targetMs);
  const base = grid.firstBeatMs >= 0 ? grid.firstBeatMs : 0;
  const beats = Math.ceil((targetMs - base) / interval - 1e-6) + offsetBeats;
  return Math.max(0, base + beats * interval);
};

const loudnessGain = (analysis: TrackAnalysis | null): number => {
  const lufs = analysis?.loudnessLufs;
  if (typeof lufs !== "number" || !Number.isFinite(lufs) || lufs < -70 || lufs > 0) return 1;
  const gain = Math.pow(10, (TARGET_LUFS - lufs) / 20);
  return Math.max(0.5, Math.min(1.8, gain));
};

/** 计算自适应淡入淡出曲线指数 */
const fadeExponentFor = (current: TrackAnalysis | null, next: TrackAnalysis | null): number => {
  if (!current || !next) return 1;
  const diff = current.energy - next.energy;
  if (diff > 0.18) return 1.15;
  if (diff < -0.18) return 0.88;
  return 1;
};

export interface PlanTransitionInput {
  currentAnalysis: TrackAnalysis | null;
  nextAnalysis: TrackAnalysis | null;
  currentDurationMs: number;
  nextDurationMs: number;
  currentPositionMs?: number;
  settings: Pick<AutoDjSettings, "transitionBars" | "beatMatching" | "harmonicMixing"> &
    Partial<Pick<AutoDjSettings, "trackLength">>;
  profile: AutoDjModeProfile;
  outgoingDeck: DjDeckId;
  incomingDeck: DjDeckId;
  forceKind?: TransitionKind;
}

/**
 * 生成过渡计划。按 拍点匹配混音 → 均衡交叉淡化 → 无缝衔接 → 普通播放 依次降级
 * @param input - 前后曲目分析、时长与模式配置
 * @returns 可直接下发给原生混音引擎的过渡计划
 */
export const planTransition = (input: PlanTransitionInput): AutoDjTransitionPlan => {
  const {
    currentAnalysis,
    nextAnalysis,
    settings,
    profile,
    outgoingDeck,
    incomingDeck,
    forceKind,
  } = input;
  const outgoingDurationMs = normalizeDuration(
    input.currentDurationMs || currentAnalysis?.durationMs,
  );
  const incomingDurationMs = normalizeDuration(input.nextDurationMs || nextAnalysis?.durationMs);
  const fallbackChain: TransitionKind[] = ["beatmatched", "crossfade", "gapless", "normal"];

  if (forceKind === "normal") {
    return {
      kind: "normal",
      outgoingDeck,
      incomingDeck,
      transitionBars: 0,
      transitionDurationMs: 0,
      mixStartMs: outgoingDurationMs,
      incomingStartMs: 0,
      incomingTempoRatio: 1,
      restoreTempoMs: 0,
      beatMatched: false,
      phraseAligned: false,
      bassSwap: false,
      vocalDucking: false,
      fadeCurveExponent: 1,
      loudnessGainOutgoing: 1,
      loudnessGainIncoming: 1,
      outgoingDurationMs,
      incomingDurationMs,
      confidence: 0,
      fallbackChain,
    };
  }

  const trackLength = settings.trackLength ?? "full";
  const outGrid = gridUsable(currentAnalysis?.beatGrid, currentAnalysis?.bpmConfidence ?? 0)
    ? currentAnalysis.beatGrid
    : null;
  const inGrid = gridUsable(nextAnalysis?.beatGrid, nextAnalysis?.bpmConfidence ?? 0)
    ? nextAnalysis.beatGrid
    : null;
  const tempo =
    settings.beatMatching && outGrid && inGrid ? computeTempoRatio(outGrid.bpm, inGrid.bpm) : null;

  let kind: TransitionKind = "gapless";
  if (forceKind) {
    kind = forceKind;
  } else if (tempo) {
    kind = "beatmatched";
  } else if (currentAnalysis || nextAnalysis || trackLength === "quick") {
    kind = "crossfade";
  } else {
    kind = "gapless";
  }
  if (kind === "beatmatched" && !tempo) kind = "crossfade";

  const tempoRatio = kind === "beatmatched" && tempo ? tempo.ratio : 1;
  const referenceBpm = outGrid?.bpm ?? inGrid?.bpm ?? DEFAULT_BPM;

  const positionMs = normalizeDuration(input.currentPositionMs);
  const remainingMs = outgoingDurationMs - positionMs;
  if (remainingMs <= 0) kind = "gapless";
  if (kind === "gapless") {
    const mixStartMs = outgoingDurationMs > 0 ? Math.max(0, outgoingDurationMs - 120) : 0;
    return {
      kind,
      outgoingDeck,
      incomingDeck,
      transitionBars: 0,
      transitionDurationMs: 0,
      mixStartMs,
      incomingStartMs: 0,
      incomingTempoRatio: 1,
      restoreTempoMs: 0,
      beatMatched: false,
      phraseAligned: false,
      bassSwap: false,
      vocalDucking: false,
      fadeCurveExponent: 1,
      loudnessGainOutgoing: loudnessGain(currentAnalysis),
      loudnessGainIncoming: loudnessGain(nextAnalysis),
      outgoingDurationMs,
      incomingDurationMs,
      confidence: 0,
      fallbackChain,
    };
  }

  let bars = resolveTransitionBars(
    settings.transitionBars,
    profile,
    referenceBpm,
    currentAnalysis,
    outgoingDurationMs,
  );
  const barMs = barDurationMs(referenceBpm, outGrid?.beatsPerBar);
  if (settings.transitionBars === "auto") {
    const keyClash =
      settings.harmonicMixing &&
      currentAnalysis?.key &&
      nextAnalysis?.key &&
      currentAnalysis.keyConfidence >= 0.5 &&
      nextAnalysis.keyConfidence >= 0.5 &&
      camelotCompatibility(currentAnalysis.key.camelot, nextAnalysis.key.camelot) < 0.3;
    // 无法同步节拍或调性冲突时，缩短两首歌同时发声的时间。
    if (keyClash || (trackLength === "quick" && kind === "crossfade")) bars = 2;
    else if (trackLength === "quick" || (kind === "crossfade" && bars > 4)) bars = 4;
    // 短曲目和临近结尾的跳转应优先保留完整小节，避免过渡占据大半首歌。
    const available = Math.min(
      outgoingDurationMs * (trackLength === "full" || outgoingDurationMs < 45_000 ? 0.2 : 0.4),
      incomingDurationMs > 0 ? (incomingDurationMs * 0.5) / tempoRatio : Infinity,
      remainingMs,
    );
    while (bars > MIN_LIVE_BARS && bars * barMs > available) bars = stepBars(bars, -1);
  }
  let transitionDurationMs = Math.min(bars * barMs, outgoingDurationMs * 0.5, remainingMs);
  if (incomingDurationMs > 0) {
    transitionDurationMs = Math.min(transitionDurationMs, (incomingDurationMs * 0.5) / tempoRatio);
  }
  transitionDurationMs = Math.max(0, transitionDurationMs);

  const cueInput = {
    current: currentAnalysis,
    next: nextAnalysis,
    durationMs: outgoingDurationMs,
    nextDurationMs: incomingDurationMs,
    positionMs,
    tempoRatio,
    trackLength,
    mode: profile.id,
    phraseBars: trackLength === "quick" || profile.preferredBars < 8 ? 4 : 8,
    outGrid,
    inGrid,
  };
  let cues = selectMixCues({ ...cueInput, fadeMs: transitionDurationMs });
  // 自动模式下优先缩短重叠的人声段，保留用户指定的小节数。
  while (settings.transitionBars === "auto" && cues.overlap > 0.12 && bars > 2) {
    const shorterBars = stepBars(bars, -1);
    const shorterMs = shorterBars * barMs;
    if (shorterMs >= transitionDurationMs) break;
    const shorter = selectMixCues({ ...cueInput, fadeMs: shorterMs });
    if (shorter.overlap > cues.overlap + 1e-9) break;
    bars = shorterBars;
    transitionDurationMs = shorterMs;
    cues = shorter;
  }
  const { mixStartMs, incomingStartMs, phraseAligned, overlap } = cues;
  const vocalDucking = overlap > 0.12;
  const fadeCurveExponent = fadeExponentFor(currentAnalysis, nextAnalysis);
  const restoreTempoMs =
    kind === "beatmatched" && Math.abs(tempoRatio - 1) > 1e-4
      ? Math.max(2000, Math.min(DEFAULT_RESTORE_MS, transitionDurationMs))
      : 0;
  const confidenceBase = Math.min(
    1,
    ((currentAnalysis?.bpmConfidence ?? 0) + (nextAnalysis?.bpmConfidence ?? 0)) / 2,
  );
  const confidence = kind === "beatmatched" ? confidenceBase : Math.min(0.6, 0.3 + overlap * 0.2);

  return {
    kind,
    outgoingDeck,
    incomingDeck,
    transitionBars: bars,
    transitionDurationMs,
    mixStartMs,
    incomingStartMs: Math.max(0, Math.round(incomingStartMs)),
    incomingTempoRatio: tempoRatio,
    restoreTempoMs,
    beatMatched: kind === "beatmatched",
    phraseAligned,
    bassSwap: true,
    vocalDucking,
    fadeCurveExponent,
    loudnessGainOutgoing: loudnessGain(currentAnalysis),
    loudnessGainIncoming: loudnessGain(nextAnalysis),
    outgoingDurationMs,
    incomingDurationMs,
    confidence,
    fallbackChain,
  };
};
