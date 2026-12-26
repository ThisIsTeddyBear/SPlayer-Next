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
  grid.beatIntervalMs > 0 &&
  Number.isFinite(grid.firstBeatMs) &&
  confidence >= BEAT_CONFIDENCE_MIN;

/** 读取分析中指定时间点的演唱活动强度（0..1） */
export const vocalActivityAt = (analysis: TrackAnalysis | null, ms: number): number => {
  if (!analysis) return 0;
  let best = 0;
  for (const segment of analysis.vocal.segments) {
    if (ms >= segment.startMs && ms <= segment.endMs) {
      best = Math.max(best, segment.activity);
    }
  }
  return Math.max(0, Math.min(1, best));
};

/** 计算指定窗口与另一窗口重叠的演唱强度，用于避免人声叠唱 */
export const vocalOverlapScore = (
  outgoing: TrackAnalysis | null,
  outgoingStartMs: number,
  incoming: TrackAnalysis | null,
  incomingStartMs: number,
  outputDurationMs: number,
  incomingTempoRatio = 1,
): number => {
  if (!outgoing || !incoming || outputDurationMs <= 0) return 0;
  const step = 250;
  let sum = 0;
  let count = 0;
  for (let elapsed = 0; elapsed < outputDurationMs; elapsed += step) {
    const outActivity = vocalActivityAt(outgoing, outgoingStartMs + elapsed);
    const inActivity = vocalActivityAt(incoming, incomingStartMs + elapsed * incomingTempoRatio);
    if (outActivity > 0.35 && inActivity > 0.35) {
      sum += Math.min(outActivity, inActivity);
    }
    count++;
  }
  return count > 0 ? sum / count : 0;
};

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

/** 获取给定时间之后最近的小节强拍 */
export const alignToDownbeat = (grid: BeatGrid, targetMs: number): number => {
  const interval = grid.beatIntervalMs;
  const barMs = interval * Math.max(1, grid.beatsPerBar || 4);
  if (!Number.isFinite(barMs) || barMs <= 0) return Math.max(0, targetMs);
  const base = grid.downbeatFirstBeatMs >= 0 ? grid.downbeatFirstBeatMs : grid.firstBeatMs;
  const index = Math.ceil((targetMs - base) / barMs - 1e-6);
  return Math.max(0, base + index * barMs);
};

/** 获取给定时间之后最近的乐句边界（默认 4 小节） */
export const alignToPhrase = (
  grid: BeatGrid,
  targetMs: number,
  phraseBars = 4,
): number => {
  const beatsPerBar = Math.max(1, grid.beatsPerBar || 4);
  const phraseMs = grid.beatIntervalMs * beatsPerBar * phraseBars;
  if (!Number.isFinite(phraseMs) || phraseMs <= 0) return Math.max(0, targetMs);
  const base = grid.downbeatFirstBeatMs >= 0 ? grid.downbeatFirstBeatMs : grid.firstBeatMs;
  // base 对齐到第一个强拍，乐句从第一个强拍起算
  const index = Math.ceil((targetMs - base) / phraseMs - 1e-6);
  return Math.max(0, base + index * phraseMs);
};

const selectIncomingStart = (
  grid: BeatGrid | null,
  outgoing: TrackAnalysis | null,
  incoming: TrackAnalysis | null,
  mixStartMs: number,
  fadeDurationMs: number,
  incomingDurationMs: number,
  tempoRatio: number,
  phraseBars: number,
): number => {
  if (!incomingDurationMs && !incoming) return 0;
  const duration = incomingDurationMs || incoming?.durationMs || 0;
  const maxCue = duration > 0 ? Math.min(duration * 0.35, 45000) : 30000;
  const candidates = new Set<number>();
  candidates.add(0);
  if (grid) {
    const base = grid.downbeatFirstBeatMs >= 0 ? grid.downbeatFirstBeatMs : grid.firstBeatMs;
    const stepMs = grid.beatIntervalMs * (grid.beatsPerBar || 4) * Math.max(1, phraseBars);
    if (stepMs > 0 && Number.isFinite(stepMs)) {
      for (let i = 0; i < 64; i++) {
        const cursor = base + i * stepMs;
        if (cursor > maxCue) break;
        candidates.add(Math.max(0, cursor));
      }
    }
    candidates.add(Math.max(0, grid.firstBeatMs));
    candidates.add(Math.max(0, grid.downbeatFirstBeatMs));
  } else {
    for (let ms = 0; ms <= maxCue; ms += 2000) candidates.add(ms);
  }

  let best = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  const maxPositionPenalty = Math.max(1, maxCue);
  for (const candidate of candidates) {
    if (candidate > maxCue) continue;
    const overlap = vocalOverlapScore(
      outgoing,
      mixStartMs,
      incoming,
      candidate,
      fadeDurationMs,
      tempoRatio,
    );
    const positionPenalty = (candidate / maxPositionPenalty) * 0.35;
    const vocalPenalty = overlap * 2.4;
    const score = vocalPenalty + positionPenalty;
    if (score < bestScore - 1e-9) {
      bestScore = score;
      best = candidate;
    }
  }
  return Math.max(0, best);
};

const selectMixStart = (
  durationMs: number,
  fadeDurationMs: number,
  current: TrackAnalysis | null,
  next: TrackAnalysis | null,
  grid: BeatGrid | null,
  phraseBars: number,
  incomingRatio: number,
): { mixStartMs: number; phraseAligned: boolean } => {
  const safeDuration = durationMs > 0 ? durationMs : fadeDurationMs + 1000;
  const latestStart = Math.max(0, safeDuration - fadeDurationMs);
  const outroStart = current?.structure.outroStartMs;
  const halfPoint = safeDuration * 0.5;
  let ideal = Number.isFinite(outroStart) ? Math.max(outroStart as number, halfPoint) : latestStart;
  if (safeDuration - ideal < fadeDurationMs) ideal = latestStart;
  ideal = Math.max(0, Math.min(ideal, latestStart));

  if (!grid) {
    return { mixStartMs: ideal, phraseAligned: false };
  }

  const phraseMs = grid.beatIntervalMs * (grid.beatsPerBar || 4) * Math.max(1, phraseBars);
  const candidates = new Set<number>();
  candidates.add(Math.max(0, Math.min(latestStart, ideal)));
  if (phraseMs > 0 && Number.isFinite(phraseMs)) {
    const first = Math.max(0, alignToPhrase(grid, Math.max(0, ideal - phraseMs), phraseBars));
    for (let i = 0; i < 16; i++) {
      const pos = first + i * phraseMs;
      if (pos > latestStart + grid.beatIntervalMs * 0.5) break;
      candidates.add(Math.max(0, Math.min(latestStart, pos)));
    }
  }
  if (phraseBars > 4) {
    const coarseFirst = Math.max(0, alignToPhrase(grid, Math.max(0, ideal - phraseMs * 2), phraseBars));
    for (let i = 0; i < 8; i++) {
      const pos = coarseFirst + i * phraseMs;
      if (pos > latestStart + grid.beatIntervalMs * 0.5) break;
      candidates.add(Math.max(0, Math.min(latestStart, pos)));
    }
  }
  candidates.add(Math.max(0, Math.min(latestStart, alignToDownbeat(grid, ideal))));
  candidates.add(Math.max(0, Math.min(latestStart, alignToBeat(grid, ideal))));

  let best = ideal;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestPhraseAligned = false;
  const tolerance = Math.max(phraseMs, 1);
  for (const candidate of candidates) {
    const distancePenalty = Math.abs(candidate - ideal) / tolerance;
    const overlap = vocalOverlapScore(current, candidate, next, 0, fadeDurationMs, incomingRatio);
    const phraseAligned =
      phraseMs > 0 &&
      Math.abs(((candidate - (grid.downbeatFirstBeatMs >= 0 ? grid.downbeatFirstBeatMs : 0)) % phraseMs)) <
        grid.beatIntervalMs * 0.25;
    const phraseBonus = phraseAligned ? -0.35 : 0;
    const earlyPenalty = candidate < halfPoint ? (halfPoint - candidate) / Math.max(1, safeDuration) : 0;
    const score = distancePenalty + overlap * 1.8 + phraseBonus + earlyPenalty * 2;
    if (score < bestScore - 1e-9) {
      bestScore = score;
      best = candidate;
      bestPhraseAligned = phraseAligned;
    }
  }
  return { mixStartMs: Math.max(0, Math.min(latestStart, best)), phraseAligned: bestPhraseAligned };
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
  settings: Pick<AutoDjSettings, "transitionBars" | "beatMatching" | "harmonicMixing">;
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

  const outGrid = currentAnalysis?.beatGrid ?? null;
  const inGrid = nextAnalysis?.beatGrid ?? null;
  const canBeatMatch =
    settings.beatMatching &&
    gridUsable(outGrid, currentAnalysis?.bpmConfidence ?? 0) &&
    gridUsable(inGrid, nextAnalysis?.bpmConfidence ?? 0);
  const tempo = canBeatMatch && outGrid && inGrid
    ? computeTempoRatio(outGrid.bpm, inGrid.bpm)
    : null;

  let kind: TransitionKind = "gapless";
  if (forceKind) {
    kind = forceKind;
  } else if (canBeatMatch && tempo) {
    kind = "beatmatched";
  } else if (currentAnalysis || nextAnalysis) {
    kind = "crossfade";
  } else {
    kind = "gapless";
  }
  if (kind === "beatmatched" && !tempo) kind = "crossfade";

  const useBeatGrid = kind === "beatmatched" ? outGrid : null;
  const tempoRatio = kind === "beatmatched" && tempo ? tempo.ratio : 1;
  const referenceBpm =
    outGrid?.bpm && outGrid.bpm > 0
      ? outGrid.bpm
      : nextAnalysis?.bpm && nextAnalysis.bpm > 0
        ? nextAnalysis.bpm
        : DEFAULT_BPM;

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
  const barMs = barDurationMs(referenceBpm);
  let transitionDurationMs = bars * barMs;
  if (outgoingDurationMs > 0) {
    transitionDurationMs = Math.min(transitionDurationMs, outgoingDurationMs * 0.5);
  }
  if (incomingDurationMs > 0) {
    transitionDurationMs = Math.min(transitionDurationMs, (incomingDurationMs * 0.5) / tempoRatio);
  }
  transitionDurationMs = Math.max(0, transitionDurationMs);

  const phraseBars = profile.preferredBars >= 8 ? 8 : 4;
  const { mixStartMs, phraseAligned } = useBeatGrid
    ? selectMixStart(
        outgoingDurationMs,
        transitionDurationMs,
        currentAnalysis,
        nextAnalysis,
        useBeatGrid,
        phraseBars,
        tempoRatio,
      )
    : {
        mixStartMs: Math.max(
          0,
          Math.min(
            outgoingDurationMs > 0 ? outgoingDurationMs - transitionDurationMs : 0,
            Math.max(
              outgoingDurationMs * 0.5,
              currentAnalysis?.structure.outroStartMs ?? outgoingDurationMs - transitionDurationMs,
            ),
          ),
        ),
        phraseAligned: false,
      };

  const incomingGrid = inGrid;
  const incomingStartMs = selectIncomingStart(
    incomingGrid,
    currentAnalysis,
    nextAnalysis,
    mixStartMs,
    transitionDurationMs,
    incomingDurationMs,
    tempoRatio,
    phraseBars,
  );

  let overlap = vocalOverlapScore(
    currentAnalysis,
    mixStartMs,
    nextAnalysis,
    incomingStartMs,
    transitionDurationMs,
    tempoRatio,
  );
  // 自动模式下优先缩短重叠的人声段，保留用户指定的小节数。
  if (settings.transitionBars === "auto" && overlap > 0.12) {
    while (bars > 2) {
      const shorterBars = bars === 16 ? 8 : bars === 8 ? 4 : 2;
      const shorterMs = shorterBars * barMs;
      if (shorterMs >= transitionDurationMs) break;
      const shorterOverlap = vocalOverlapScore(
        currentAnalysis,
        mixStartMs,
        nextAnalysis,
        incomingStartMs,
        shorterMs,
        tempoRatio,
      );
      if (shorterOverlap > overlap + 1e-9) break;
      bars = shorterBars;
      transitionDurationMs = shorterMs;
      overlap = shorterOverlap;
      if (overlap <= 0.12) break;
    }
  }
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
