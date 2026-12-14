import {
  COMPANION_VIDEO_MIN_SEGMENT_MS,
  type CompanionVideoContinuation,
  type CompanionVideoSegment,
} from "../types/companionVideo";

const MAX_GAP_MS = 1_000;
const OFFSET_TOLERANCE_MS = 40;
const MAX_BRIDGE_MS = 30_000;
const MAX_EDGE_MS = 12_000;
const MAX_OFFSET_CHANGE_MS = 240;
const MIN_BRIDGE_RATE = 0.96;
const MAX_BRIDGE_RATE = 1.04;

/**
 * 连接偏移一致的短间隔，只有包含足够长原始匹配的区段才会播放。
 * @param matches - 按音频起点排序的原始匹配
 * @returns 合并后的可播放片段
 */
export const buildCompanionVideoTimeline = (
  matches: readonly CompanionVideoSegment[],
): CompanionVideoSegment[] => {
  const groups: { segment: CompanionVideoSegment; hasLongMatch: boolean }[] = [];

  for (const match of matches) {
    const hasLongMatch = match.audioEndMs - match.audioStartMs >= COMPANION_VIDEO_MIN_SEGMENT_MS;
    const previous = groups.at(-1);
    if (previous) {
      const gap = match.audioStartMs - previous.segment.audioEndMs;
      const expectedVideoStart =
        previous.segment.videoStartMs + match.audioStartMs - previous.segment.audioStartMs;
      if (
        gap >= 0 &&
        gap <= MAX_GAP_MS &&
        Math.abs(match.videoStartMs - expectedVideoStart) <= OFFSET_TOLERANCE_MS
      ) {
        previous.segment.audioEndMs = match.audioEndMs;
        previous.hasLongMatch ||= hasLongMatch;
        continue;
      }
    }

    groups.push({ segment: { ...match }, hasLongMatch });
  }

  return groups.filter(({ hasLongMatch }) => hasLongMatch).map(({ segment }) => segment);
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
    const videoStartMs = previous.videoStartMs + previous.audioEndMs - previous.audioStartMs;
    const videoGap = next.videoStartMs - videoStartMs;
    const videoRate = audioGap > 0 ? videoGap / audioGap : 1;
    const bridgeIsSafe =
      audioGap >= 0 &&
      audioGap <= MAX_BRIDGE_MS &&
      videoGap >= 0 &&
      Math.abs(videoGap - audioGap) <= MAX_OFFSET_CHANGE_MS &&
      videoRate >= MIN_BRIDGE_RATE &&
      videoRate <= MAX_BRIDGE_RATE &&
      next.videoStartMs <= videoDurationMs;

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
  if (firstBridgeIsSafe && first.audioStartMs <= MAX_EDGE_MS && intro > 0) {
    ranges.unshift({
      audioStartMs: first.audioStartMs - intro,
      audioEndMs: first.audioStartMs,
      videoStartMs: first.videoStartMs - intro,
      videoRate: 1,
    });
  }
  const videoEnd = previous.videoStartMs + previous.audioEndMs - previous.audioStartMs;
  const remainingAudio = audioDurationMs - previous.audioEndMs;
  const outro = Math.min(remainingAudio, videoDurationMs - videoEnd);
  if (lastBridgeIsSafe && remainingAudio <= MAX_EDGE_MS && outro > 0) {
    ranges.push({
      audioStartMs: previous.audioEndMs,
      audioEndMs: previous.audioEndMs + outro,
      videoStartMs: videoEnd,
      videoRate: 1,
    });
  }
  return ranges;
};
