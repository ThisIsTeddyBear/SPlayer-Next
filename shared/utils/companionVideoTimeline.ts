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
const MIN_BRIDGE_RATE = 0.85;
const MAX_BRIDGE_RATE = 1.15;
const MAX_CUTAWAY_MS = 12_000;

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

  const anchorIndexes = groups.flatMap(({ hits, segment }, index) => {
    const matchedMs = hits.reduce((sum, { segment }) => sum + duration(segment), 0);
    const hasLongHit = hits.some(
      ({ longestMatchMs }) => longestMatchMs >= COMPANION_VIDEO_MIN_SEGMENT_MS,
    );
    const before = groups[index - 1]?.segment;
    const after = groups[index + 1]?.segment;
    const hasSupportingHits =
      matchedMs >= COMPANION_VIDEO_MIN_SEGMENT_MS &&
      hits.length >= 2 &&
      hits.some(({ longestMatchMs }) => longestMatchMs >= MIN_NEARBY_HIT_MS) &&
      (!before ||
        (before.audioEndMs <= segment.audioStartMs && videoEnd(before) <= segment.videoStartMs)) &&
      (!after ||
        (segment.audioEndMs <= after.audioStartMs && videoEnd(segment) <= after.videoStartMs));
    return hasLongHit || hasSupportingHits ? [index] : [];
  });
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

/** 优先填入两端之间的画面；不足时借用邻近镜头，最后一帧可覆盖剩余时间。 */
const fillGap = (
  ranges: CompanionVideoContinuation[],
  audioStartMs: number,
  audioEndMs: number,
  footageStart: number,
  footageEnd: number,
  videoDurationMs: number,
  alignEnd = false,
): void => {
  const gap = audioEndMs - audioStartMs;
  if (gap <= 0) return;

  let start = Math.min(footageStart, videoDurationMs);
  let end = Math.max(start, Math.min(footageEnd, videoDurationMs));
  const cutaway = Math.min(gap, MAX_CUTAWAY_MS, videoDurationMs);
  if (gap > MAX_GAP_MS && end - start < Math.min(gap * MIN_BRIDGE_RATE, cutaway)) {
    start = Math.max(0, Math.min(end - cutaway, videoDurationMs - cutaway));
    end = start + cutaway;
  }
  if (alignEnd && end - start > gap) start = end - gap;

  const available = end - start;
  const ratio = available / gap;
  const videoRate = ratio > MAX_BRIDGE_RATE ? 1 : Math.max(MIN_BRIDGE_RATE, ratio);
  const playedMs = ratio >= MIN_BRIDGE_RATE ? gap : Math.floor(available / videoRate);
  if (playedMs > 0) {
    ranges.push({
      audioStartMs,
      audioEndMs: audioStartMs + playedMs,
      videoStartMs: start,
      videoRate,
    });
  }
  if (playedMs < gap) {
    ranges.push({
      audioStartMs: audioStartMs + playedMs,
      audioEndMs,
      videoStartMs: start + playedMs * videoRate,
      videoRate: 0,
    });
  }
};

/** 保留匹配片段的原始时间，为已确认的视频补齐其余播放区间。 */
export const inferCompanionVideoContinuations = (
  matches: readonly CompanionVideoSegment[],
  audioDurationMs: number,
  videoDurationMs: number,
): CompanionVideoContinuation[] => {
  if (audioDurationMs <= 0 || videoDurationMs <= 0 || !matches.length) return [];
  const ranges: CompanionVideoContinuation[] = [];
  let previous = matches[0];
  fillGap(ranges, 0, previous.audioStartMs, 0, previous.videoStartMs, videoDurationMs, true);

  for (let index = 1; index < matches.length; index++) {
    const next = matches[index];
    if (next.audioEndMs <= previous.audioEndMs) continue;

    const audioGap = next.audioStartMs - previous.audioEndMs;
    const videoStartMs = videoEnd(previous);
    // 短间隔内优先消除指纹粒度带来的微小变速。
    if (
      audioGap > 0 &&
      audioGap <= MAX_GAP_MS &&
      sameOffset(previous, next) &&
      videoStartMs + audioGap <= videoDurationMs
    ) {
      ranges.push({
        audioStartMs: previous.audioEndMs,
        audioEndMs: next.audioStartMs,
        videoStartMs,
        videoRate: 1,
      });
    } else {
      fillGap(
        ranges,
        previous.audioEndMs,
        next.audioStartMs,
        videoStartMs,
        next.videoStartMs,
        videoDurationMs,
      );
    }
    previous = next;
  }

  fillGap(
    ranges,
    previous.audioEndMs,
    audioDurationMs,
    videoEnd(previous),
    videoDurationMs,
    videoDurationMs,
  );
  return ranges;
};
