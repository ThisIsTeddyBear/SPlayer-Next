import {
  COMPANION_VIDEO_MIN_SEGMENT_MS,
  type CompanionVideoContinuation,
  type CompanionVideoSegment,
} from "../types/companionVideo";

const MAX_GAP_MS = 1_000;
const OFFSET_TOLERANCE_MS = 40;
const MAX_ANCHORED_GAP_MS = 10_000;
const MIN_ANCHORED_MATCH_MS = 3_000;
const MIN_ANCHORED_COVERAGE = 0.25;
const MAX_NEARBY_GAP_MS = 4_000;
const MIN_NEARBY_HIT_MS = 2_000;
const MAX_BRIDGE_MS = 30_000;
const MAX_EDGE_MS = 12_000;
const MAX_OFFSET_CHANGE_MS = 240;
const MIN_BRIDGE_RATE = 0.96;
const MAX_BRIDGE_RATE = 1.04;

interface MatchHit {
  segment: CompanionVideoSegment;
  longestMatchMs: number;
}

interface MatchGroup {
  segment: CompanionVideoSegment;
  hits: MatchHit[];
}

const duration = (segment: CompanionVideoSegment): number =>
  segment.audioEndMs - segment.audioStartMs;

const videoEnd = (segment: CompanionVideoSegment): number =>
  segment.videoStartMs + duration(segment);

const sameOffset = (first: CompanionVideoSegment, second: CompanionVideoSegment): boolean =>
  Math.abs(second.videoStartMs - first.videoStartMs - (second.audioStartMs - first.audioStartMs)) <=
  OFFSET_TOLERANCE_MS;

/** 短片段必须沿同一时间偏移互相印证，且不能占用另一处长匹配的画面。 */
const findSupportedHits = (
  hits: readonly MatchHit[],
  anchor: CompanionVideoSegment | undefined,
  boundary: CompanionVideoSegment | undefined,
  forward: boolean,
): MatchHit[] => {
  if (!anchor) return [];

  const supported: MatchHit[] = [];
  let previous = anchor;
  let matchedMs = 0;
  let confirmedCount = 0;
  for (const hit of hits) {
    const { segment, longestMatchMs } = hit;
    const earlier = forward ? previous : segment;
    const later = forward ? segment : previous;
    const gap = later.audioStartMs - earlier.audioEndMs;
    if (
      gap < 0 ||
      gap > MAX_ANCHORED_GAP_MS ||
      later.videoStartMs < videoEnd(earlier) ||
      !sameOffset(anchor, segment)
    ) {
      break;
    }

    if (
      boundary &&
      (forward
        ? segment.audioEndMs > boundary.audioStartMs || videoEnd(segment) > boundary.videoStartMs
        : segment.audioStartMs < boundary.audioEndMs || segment.videoStartMs < videoEnd(boundary))
    ) {
      break;
    }

    supported.push(hit);
    matchedMs += duration(segment);
    const extensionMs = forward
      ? segment.audioEndMs - anchor.audioEndMs
      : anchor.audioStartMs - segment.audioStartMs;
    const corroborated = supported.length >= 2 && matchedMs >= MIN_ANCHORED_MATCH_MS;
    const nearbyHit =
      supported.length === 1 && gap <= MAX_NEARBY_GAP_MS && longestMatchMs >= MIN_NEARBY_HIT_MS;
    if ((corroborated || nearbyHit) && matchedMs >= extensionMs * MIN_ANCHORED_COVERAGE) {
      confirmedCount = supported.length;
    }
    previous = segment;
  }

  return supported.slice(0, confirmedCount);
};

/**
 * 合并同一偏移的命中，并保留有长匹配支撑的短命中供后续推算。
 * @param matches - 按音频起点排序的原始匹配
 * @returns 合并后的可播放片段
 */
export const buildCompanionVideoTimeline = (
  matches: readonly CompanionVideoSegment[],
): CompanionVideoSegment[] => {
  const groups: MatchGroup[] = [];

  for (const match of matches) {
    const previous = groups.at(-1);
    const lastHit = previous?.hits.at(-1);
    const matchMs = duration(match);
    if (
      previous &&
      lastHit &&
      match.audioStartMs - previous.segment.audioEndMs <= MAX_GAP_MS &&
      sameOffset(previous.segment, match) &&
      sameOffset(lastHit.segment, match)
    ) {
      previous.segment.audioEndMs = Math.max(previous.segment.audioEndMs, match.audioEndMs);
      if (match.audioStartMs <= lastHit.segment.audioEndMs) {
        // 重叠命中只累计一次覆盖，单次匹配的长度仍按原始证据计算。
        lastHit.segment.audioEndMs = Math.max(lastHit.segment.audioEndMs, match.audioEndMs);
        lastHit.longestMatchMs = Math.max(lastHit.longestMatchMs, matchMs);
      } else {
        previous.hits.push({ segment: { ...match }, longestMatchMs: matchMs });
      }
      continue;
    }

    groups.push({
      segment: { ...match },
      hits: [{ segment: { ...match }, longestMatchMs: matchMs }],
    });
  }

  const anchorIndexes = groups.flatMap(({ hits }, index) =>
    hits.some(({ longestMatchMs }) => longestMatchMs >= COMPANION_VIDEO_MIN_SEGMENT_MS)
      ? [index]
      : [],
  );
  if (!anchorIndexes.length) return [];

  const timeline: CompanionVideoSegment[] = [];
  let previousIndex = -1;
  for (const index of [...anchorIndexes, groups.length]) {
    const shortHits = groups.slice(previousIndex + 1, index).flatMap(({ hits }) => hits);
    const previous = groups[previousIndex]?.segment;
    const next = groups[index]?.segment;
    const supported = new Set([
      ...findSupportedHits(shortHits, previous, next, true),
      ...findSupportedHits([...shortHits].reverse(), next, previous, false),
    ]);
    const candidates = shortHits.filter((hit) => supported.has(hit));
    for (const [candidateIndex, { segment }] of candidates.entries()) {
      const before = candidates[candidateIndex - 1]?.segment;
      const after = candidates[candidateIndex + 1]?.segment;
      if (
        (before &&
          (before.audioEndMs > segment.audioStartMs || videoEnd(before) > segment.videoStartMs)) ||
        (after &&
          (segment.audioEndMs > after.audioStartMs || videoEnd(segment) > after.videoStartMs))
      ) {
        continue;
      }
      timeline.push(segment);
    }
    if (next) timeline.push(next);
    previousIndex = index;
  }

  return timeline;
};

/** 用相邻匹配推算可连续播放的间隔，保留匹配片段各自的原始时间。 */
export const inferCompanionVideoContinuations = (
  matches: readonly CompanionVideoSegment[],
  audioDurationMs: number,
  videoDurationMs: number,
): CompanionVideoContinuation[] => {
  if (audioDurationMs <= 0 || videoDurationMs <= 0 || matches.length < 2) return [];
  const ranges: CompanionVideoContinuation[] = [];
  let previous = matches[0];
  let firstBridgeIsSafe = false;
  let lastBridgeIsSafe = false;

  for (let index = 1; index < matches.length; index++) {
    const next = matches[index];
    if (next.audioEndMs <= previous.audioEndMs) continue;

    const audioGap = next.audioStartMs - previous.audioEndMs;
    const videoStartMs = videoEnd(previous);
    const videoGap = next.videoStartMs - videoStartMs;
    // 短间隔内的微小偏移是匹配粒度误差，原速播放可避免瞬间切回封面。
    const useNominalRate = audioGap <= MAX_GAP_MS && videoGap > 0 && sameOffset(previous, next);
    const videoRate = audioGap > 0 && !useNominalRate ? videoGap / audioGap : 1;
    const bridgeIsSafe =
      audioGap >= 0 &&
      audioGap <= MAX_BRIDGE_MS &&
      videoGap >= 0 &&
      Math.abs(videoGap - audioGap) <= MAX_OFFSET_CHANGE_MS &&
      videoRate >= MIN_BRIDGE_RATE &&
      videoRate <= MAX_BRIDGE_RATE &&
      next.videoStartMs <= videoDurationMs &&
      (!useNominalRate || videoStartMs + audioGap <= videoDurationMs);

    if (index === 1) firstBridgeIsSafe = bridgeIsSafe;
    lastBridgeIsSafe = bridgeIsSafe;
    if (bridgeIsSafe && audioGap > 0) {
      ranges.push({
        audioStartMs: previous.audioEndMs,
        audioEndMs: next.audioStartMs,
        videoStartMs,
        videoRate,
      });
    }
    previous = next;
  }

  const first = matches[0];
  const intro = Math.min(first.audioStartMs, first.videoStartMs);
  if (
    firstBridgeIsSafe &&
    duration(first) >= COMPANION_VIDEO_MIN_SEGMENT_MS &&
    first.audioStartMs <= MAX_EDGE_MS &&
    intro > 0
  ) {
    ranges.unshift({
      audioStartMs: first.audioStartMs - intro,
      audioEndMs: first.audioStartMs,
      videoStartMs: first.videoStartMs - intro,
      videoRate: 1,
    });
  }
  const lastVideoEnd = videoEnd(previous);
  const remainingAudio = audioDurationMs - previous.audioEndMs;
  const outro = Math.min(remainingAudio, videoDurationMs - lastVideoEnd);
  if (
    lastBridgeIsSafe &&
    duration(previous) >= COMPANION_VIDEO_MIN_SEGMENT_MS &&
    remainingAudio <= MAX_EDGE_MS &&
    outro > 0
  ) {
    ranges.push({
      audioStartMs: previous.audioEndMs,
      audioEndMs: previous.audioEndMs + outro,
      videoStartMs: lastVideoEnd,
      videoRate: 1,
    });
  }
  return ranges;
};
