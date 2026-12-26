import type { Track } from "@shared/types/player";

interface AutoDjTransitionHistoryEntry {
  fromTrackId: string;
  toTrackId: string;
}

const MAX_HISTORY = 32;
const history: AutoDjTransitionHistoryEntry[] = [];

/** 记录 Auto DJ 自动混音完成后的前后曲目关系，供“上一首”回退使用 */
export const pushAutoDjTransitionHistory = (fromTrackId: string, toTrackId: string): void => {
  if (!fromTrackId || !toTrackId || fromTrackId === toTrackId) return;
  const last = history[history.length - 1];
  if (last && last.fromTrackId === fromTrackId && last.toTrackId === toTrackId) return;
  history.push({ fromTrackId, toTrackId });
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
};

/**
 * 若当前曲目来自 Auto DJ 自动切换，返回其混出曲目在队列中的索引并出栈
 * @param currentTrackId - 当前正在播放的曲目 ID
 * @param queueTracks - 当前队列
 * @returns 上一首索引；无法命中时返回 null
 */
export const takeAutoDjPreviousIndex = (
  currentTrackId: string | undefined,
  queueTracks: readonly Track[],
): number | null => {
  if (!currentTrackId) return null;
  const entry = history[history.length - 1];
  if (!entry || entry.toTrackId !== currentTrackId) return null;
  history.pop();
  const index = queueTracks.findIndex((track) => track.id === entry.fromTrackId);
  return index >= 0 ? index : null;
};

export const clearAutoDjTransitionHistory = (): void => {
  history.length = 0;
};
