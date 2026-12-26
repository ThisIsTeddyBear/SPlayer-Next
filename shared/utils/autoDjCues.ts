import type { AutoDjMode, BeatGrid, TrackAnalysis, TrackLengthMode } from "../types/autoDj";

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

interface CueInput {
  current: TrackAnalysis | null;
  next: TrackAnalysis | null;
  durationMs: number;
  nextDurationMs: number;
  positionMs: number;
  fadeMs: number;
  tempoRatio: number;
  trackLength: TrackLengthMode;
  mode: AutoDjMode;
  phraseBars: number;
  outGrid: BeatGrid | null;
  inGrid: BeatGrid | null;
}

const smartExitFraction: Record<AutoDjMode, number> = {
  smart: 0.6,
  party: 0.5,
  chill: 0.72,
  energy: 0.56,
  discovery: 0.48,
};

/**
 * 把段落边界吸附到最近的小节强拍，并保留相邻乐句供人声冲突时选择。
 * @param grid - 可用的节拍网格
 * @param phraseBars - 乐句长度
 * @param from - 最早可用时间
 * @param to - 最晚可用时间
 */
const cueCandidates = (grid: BeatGrid | null, phraseBars: number, from: number, to: number) => {
  const times = new Map<number, number>();
  const bar = grid ? grid.beatIntervalMs * (grid.beatsPerBar || 4) : 0;
  const add = (ms: number, bonus = 0) => {
    if (ms < from || ms > to) return;
    const time = grid ? alignToDownbeat(grid, Math.max(from, ms - bar / 2)) : ms;
    if (time < from || time > to) return;
    times.set(time, Math.max(times.get(time) ?? 0, bonus));
  };
  if (grid) {
    add(alignToDownbeat(grid, to) - bar);
    const first = alignToPhrase(grid, from, phraseBars);
    for (let i = 0; i < 32; i++) {
      const time = first + i * bar * phraseBars;
      if (time > to) break;
      add(time);
    }
  }
  return { times, add };
};

/**
 * 联合选择两台播放器的出入点，优先保留完整副歌和铺垫，避免两边主唱同时出现。
 * @param input - 播放位置、段落分析和变速后的过渡参数
 * @returns 两首歌各自时间轴上的混音位置与人声重叠程度
 */
export const selectMixCues = (input: CueInput) => {
  const {
    current,
    next,
    durationMs,
    positionMs,
    fadeMs,
    tempoRatio,
    trackLength,
    mode,
    phraseBars,
    outGrid,
    inGrid,
    nextDurationMs,
  } = input;
  const latest = Math.max(positionMs, durationMs - fadeMs);
  const earliest = Math.min(latest, positionMs + 4000);
  const sections = current && current.structure.confidence >= 0.5 ? current.structure.sections : [];
  const nextSections = next && next.structure.confidence >= 0.5 ? next.structure.sections : [];
  const quick = trackLength === "quick";
  const canCut =
    trackLength !== "full" &&
    durationMs >= 45_000 &&
    (quick || outGrid || sections.length > 0);
  const outro = current?.structure.outroStartMs ?? latest;
  let target = Math.max(outro, durationMs * 0.8);
  let radius = Math.min(16_000, durationMs * 0.1);
  if (canCut) {
    target = quick
      ? Math.min(75_000, Math.max(30_000, durationMs * 0.3))
      : durationMs * smartExitFraction[mode];
    radius = quick ? 18_000 : Math.min(45_000, durationMs * 0.2);
    // 上一首可能已从中段切入，给当前曲目留出独立播放的时间。
    target = Math.max(target, positionMs + (quick ? 16_000 : 24_000));
  }
  target = Math.min(latest, Math.max(earliest, target));
  const lower = canCut
    ? Math.max(positionMs + 8000, quick ? 24_000 : durationMs * 0.4)
    : Math.max(earliest, durationMs * 0.8);
  const from = Math.min(target, Math.max(lower, target - radius));
  const to = Math.min(latest, target + radius);
  const exits = cueCandidates(outGrid, phraseBars, from, to);
  exits.add(target);
  exits.add(to);
  for (const section of sections) {
    if (section.type === "build" || section.type === "intro") continue;
    const hook =
      section.type === "chorus" || (section.type === "instrumental" && section.energy > 0.65);
    exits.add(section.endMs, hook ? 1.2 : 0.45);
    if (section.type === "instrumental" || section.type === "breakdown") {
      exits.add(section.startMs, 0.65);
    }
  }
  for (const segment of current?.vocal.segments ?? []) {
    exits.add(segment.endMs, 0.25);
  }
  if (!exits.times.size) exits.times.set(target, 0);

  const maxCue = Math.min(nextDurationMs * 0.35, 45_000);
  const entries = cueCandidates(inGrid, phraseBars, 0, maxCue);
  entries.add(inGrid?.downbeatFirstBeatMs ?? 0);
  const incomingFade = fadeMs * tempoRatio;
  const favorHook = quick || mode === "party" || mode === "energy";
  for (const segment of next?.vocal.segments ?? []) {
    entries.add(segment.endMs);
  }
  for (const section of nextSections) {
    if (section.type === "instrumental" || section.type === "intro") {
      entries.add(section.startMs, 0.15);
    }
    // 让新歌的副歌或高能段在低音交接之后进入。
    if (section.type === "chorus" || section.energy >= 0.75) {
      entries.add(section.startMs - incomingFade, favorHook ? 0.95 : 0.3);
    }
  }
  if (!entries.times.size) entries.times.set(0, 0);

  const outgoing = Array.from(exits.times, ([ms, bonus]) => {
    const aligned = !!outGrid && Math.abs(alignToPhrase(outGrid, ms, phraseBars) - ms) < 1;
    const section = sections.find((part) => part.startMs <= ms && ms < part.endMs);
    const protectedPart = section?.type === "build" || section?.type === "chorus";
    const penalty = protectedPart && section.endMs - ms > 1500 ? 1.6 : 0;
    const vocal = Math.max(
      vocalActivityAt(current, ms + fadeMs * 0.65),
      vocalActivityAt(current, ms + 250),
    );
    const distance = Math.abs(ms - target) / radius;
    const score = distance + penalty + vocal * 0.7 - bonus - (aligned ? 0.5 : 0);
    return { ms, score, aligned };
  });
  const incoming = Array.from(entries.times, ([ms, bonus]) => {
    const vocal = Math.max(
      vocalActivityAt(next, ms + incomingFade * 0.25),
      Math.min(vocalActivityAt(next, ms - 250), vocalActivityAt(next, ms + 250)),
    );
    const score = (ms / Math.max(1, maxCue)) * 0.45 + vocal * 0.6 - bonus;
    return { ms, score };
  });
  outgoing.sort((a, b) => a.score - b.score);
  incoming.sort((a, b) => a.score - b.score);

  // 只对高分候选进行逐窗比较，限制长音轨的计算开销。
  let best = { mixStartMs: target, incomingStartMs: 0, phraseAligned: false, overlap: 0 };
  let bestScore = Infinity;
  for (const exit of outgoing.slice(0, 6)) {
    for (const entry of incoming.slice(0, 6)) {
      if (exit.score + entry.score >= bestScore) break;
      const overlap = vocalOverlapScore(current, exit.ms, next, entry.ms, fadeMs, tempoRatio);
      const score = exit.score + entry.score + overlap * 3;
      if (score < bestScore) {
        bestScore = score;
        best = {
          mixStartMs: exit.ms,
          incomingStartMs: entry.ms,
          phraseAligned: exit.aligned,
          overlap,
        };
      }
    }
  }
  return best;
};
