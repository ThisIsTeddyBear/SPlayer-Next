/**
 * 播放控制聚合入口
 *
 * 把"外部来源"（系统媒体、HTTP/WS 外部 API、控制类插件）发起的播放控制
 * 收敛到一处：引擎直控 + 必要时通知渲染层补记账。
 */

import { getPlayer } from "@main/services/engine";
import * as mediaService from "@main/services/media";
import * as nowPlaying from "@main/services/nowPlaying";
import { sendToMain } from "@main/utils/broadcast";
import { toMs } from "@main/utils/time";
import type { ShuffleMode, RepeatMode, Track } from "@shared/types/player";
import { cancelPendingReinit } from "@main/services/device";
import * as autoDjEngine from "@main/services/autoDj/engineService";
import {
  clearPlaybackTimeline,
  getPlaybackGeneration,
  isCurrentPlaybackLoad,
  toDisplayDurationMs,
  toDisplayPositionMs,
  toEnginePositionMs,
} from "./playbackTimeline";

let seekSequence = 0;
let activeSeek: { generation: number; operation: Promise<void> } | undefined;

export const isSeekPending = (): boolean => activeSeek?.generation === getPlaybackGeneration();

/**
 * 原生跳转期间解码器暂时被取走，同一首歌只在它归还后执行最新请求。
 * @param positionMs - 分轨内的目标位置（毫秒）
 * @param notifyRenderer - 外部控制需要单独通知主窗口
 * @returns 实际目标位置，被更新的请求取代时返回 null
 */
export const seekPlayback = async (
  positionMs: number,
  notifyRenderer: boolean,
): Promise<number | null> => {
  const generation = getPlaybackGeneration();
  const enginePosition = toEnginePositionMs(positionMs);
  const seq = ++seekSequence;
  const current = () => seq === seekSequence && isCurrentPlaybackLoad(generation);
  if (activeSeek?.generation === generation) {
    await activeSeek.operation.catch(() => {});
    if (!current()) return null;
  }
  if (autoDjEngine.isEngineActive()) {
    const operation = autoDjEngine.seekActive(positionMs).then((result) => {
      if (!result.success) throw new Error(result.error);
    });
    activeSeek = { generation, operation };
    try {
      await operation;
    } catch (error) {
      if (!current()) return null;
      throw error;
    } finally {
      if (activeSeek?.operation === operation) activeSeek = undefined;
    }
    if (!current()) return null;
    const position = positionMs;
    nowPlaying.onPosition(position, autoDjEngine.getStatusMs().state === "playing", true);
    mediaService.setTimeline({
      currentMs: position,
      totalMs: autoDjEngine.getDurationMs(),
      seeked: true,
    });
    if (notifyRenderer) sendToMain("player:event", { type: "seek", data: { position } });
    return position;
  }
  const player = getPlayer();
  const duration = toMs(player.getDuration());
  const target = duration > 0 ? Math.min(enginePosition, duration) : enginePosition;
  const operation = player.seek(target / 1000);
  activeSeek = { generation, operation };
  try {
    await operation;
  } catch (error) {
    if (!current()) return null;
    throw error;
  } finally {
    if (activeSeek?.operation === operation) activeSeek = undefined;
  }
  if (!current()) return null;
  const position = toDisplayPositionMs(target);
  nowPlaying.onPosition(position, player.getStatus().state === "playing", true);
  mediaService.setTimeline({
    currentMs: position,
    totalMs: toDisplayDurationMs(duration),
    seeked: true,
  });
  if (notifyRenderer) sendToMain("player:event", { type: "seek", data: { position } });
  return position;
};

export const playerControl = {
  play: (): void => {
    if (autoDjEngine.isEngineActive()) {
      void autoDjEngine.play();
      return;
    }
    void getPlayer()
      .play()
      .catch(() => {});
  },
  pause: (): void => {
    if (autoDjEngine.isEngineActive()) autoDjEngine.pause();
    else getPlayer().pause();
  },
  stop: (): void => {
    cancelPendingReinit();
    clearPlaybackTimeline();
    if (autoDjEngine.isArmed()) autoDjEngine.stop();
    else getPlayer().stop();
  },
  next: (): void => sendToMain("player:event", { type: "next" }),
  prev: (): void => sendToMain("player:event", { type: "prev" }),
  setShuffle: (mode: ShuffleMode): void =>
    sendToMain("player:event", { type: "setShuffle", data: { mode } }),
  setRepeat: (mode: RepeatMode): void =>
    sendToMain("player:event", { type: "setRepeat", data: { mode } }),
  playTrack: (track: Track): void =>
    sendToMain("player:event", { type: "playTrack", data: { track } }),
  addToQueue: (tracks: Track[], position: "next" | "end"): void =>
    sendToMain("player:event", { type: "addToQueue", data: { tracks, position } }),
  seek: async (positionMs: number): Promise<void> => {
    if ((await seekPlayback(positionMs, true)) === null) throw new Error("Seek superseded");
  },
  setVolume: (volume: number): void => {
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("Invalid volume");
    if (autoDjEngine.isEngineActive()) {
      autoDjEngine.setVolume(volume);
      return;
    }
    getPlayer().setVolume(volume);
  },
  /** 当前播放进度（毫秒） */
  getPosition: (): number =>
    autoDjEngine.isEngineActive()
      ? autoDjEngine.getPositionMs()
      : toDisplayPositionMs(toMs(getPlayer().getPosition())),
};
