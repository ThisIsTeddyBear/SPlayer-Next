/**
 * 播放统计采集:累计每首歌的实际收听时长,结算后写入主进程 play_history 表
 *
 * 单曲循环不切歌,由 events.ts 的 ended 分支显式调 onTrackEnded(true) 把每圈断成独立会话。
 * 墙钟用 Date.now() 差值,不依赖定时器与 position 事件,窗口隐藏时也准确。
 */

import type { Track } from "@shared/types/player";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

/** 低于此收听时长不记录 */
const MIN_RECORD_MS = 5000;

interface Session {
  track: Track;
  /** 本次播放开始 unix ms */
  startedAt: number;
  /** 已累计的收听墙钟毫秒 */
  listenedMs: number;
  /** 进入 playing 的墙钟时刻 */
  playingSince: number | null;
}

let session: Session | null = null;
let dispose: (() => void) | undefined;

/** 曲目身份标识 */
const trackKey = (track: Track): string => `${track.source}:${track.id}`;

/** 把进行中的 playing 区间结清进 listenedMs */
const settle = (): void => {
  if (!session || session.playingSince === null) return;
  session.listenedMs += Math.max(0, Date.now() - session.playingSince);
  session.playingSince = null;
};

/** 为指定曲目开新会话 */
const begin = (track: Track, playing: boolean): void => {
  const now = Date.now();
  session = { track, startedAt: now, listenedMs: 0, playingSince: playing ? now : null };
};

/** 结算当前会话并落库 */
const finalize = (): void => {
  if (!session) return;
  settle();
  const { track, startedAt, listenedMs } = session;
  session = null;
  if (listenedMs < MIN_RECORD_MS) return;
  window.api.stats.recordPlay({ track: toRaw(track), startedAt, listenedMs });
};

/**
 * 歌曲自然播完时调用
 * @param restart - 单曲循环:结算后立即为同一首开新会话,使每圈各成一行
 */
export const onTrackEnded = (restart: boolean): void => {
  finalize();
  if (!restart) return;
  const track = useMediaStore().track;
  if (track) begin(track, useStatusStore().isPlaying);
};

/** 安装播放统计累加器 */
export const installPlayStats = (): void => {
  if (dispose) return;
  const media = useMediaStore();
  const status = useStatusStore();

  // 切歌期间界面会保留上一首的播放状态，等待音源的时间不计入收听时长。
  const stopWatch = watch(
    [() => media.track, () => status.isPlaying && !status.trackLoading] as const,
    ([track, playing]) => {
      if (session && (!track || trackKey(track) !== trackKey(session.track))) finalize();
      if (!track || !playing) {
        settle();
        return;
      }
      if (!session) return begin(track, true);
      session.track = track;
      if (session.playingSince === null) session.playingSince = Date.now();
    },
    { immediate: true },
  );

  window.addEventListener("beforeunload", finalize);
  dispose = () => {
    stopWatch();
    window.removeEventListener("beforeunload", finalize);
    session = null;
    dispose = undefined;
  };
};

export const disposePlayStats = (): void => dispose?.();
