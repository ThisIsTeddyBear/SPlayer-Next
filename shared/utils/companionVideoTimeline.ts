import {
  COMPANION_VIDEO_MIN_SEGMENT_MS,
  type CompanionVideoSegment,
} from "../types/companionVideo";

const MAX_GAP_MS = 1_000;
const OFFSET_TOLERANCE_MS = 40;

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
