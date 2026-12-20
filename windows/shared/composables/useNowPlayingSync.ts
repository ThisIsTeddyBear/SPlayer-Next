import type { Ref, ShallowRef } from "vue";
import type { LyricLine } from "@shared/types/lyrics";
import type { NowPlayingSnapshot } from "@shared/types/nowPlaying";
import type { Track } from "@shared/types/player";
import { clampLastLineEnd } from "@shared/utils/lyricSync";
import { joinSplitLyricGraphemes } from "@shared/utils/lyrics";

/** 同步偏差阈值 */
const SYNC_DRIFT_THRESHOLD = 300;

/** 提供给逐字高亮的非响应式当前播放时间 */
let currentNowPlayingMs = 0;

export const getNowPlayingCurrentMs = (): number => currentNowPlayingMs;

const frames = new Set<() => void>();

/**
 * 同一窗口的逐字高亮和滚动共用播放时钟，暂停时仅在内容或位置变化后重绘。
 * @param render - 按当前歌词时间更新行内样式
 */
export const useNowPlayingFrame = (render: () => void): void => {
  onMounted(() => {
    frames.add(render);
    if (!document.hidden) render();
  });
  onUpdated(() => {
    if (!document.hidden) render();
  });
  onBeforeUnmount(() => frames.delete(render));
};

export interface NowPlayingSyncOptions {
  /** 选择当前主行索引的算法 */
  pickIndex: (lyric: LyricLine[], time: number) => number;
  /** 日志 / 错误前缀 */
  logTag: string;
}

export interface NowPlayingSync {
  track: ShallowRef<Track | null>;
  lyric: ShallowRef<LyricLine[]>;
  playing: Ref<boolean>;
  primaryIndex: Ref<number>;
}

/**
 * 播放状态同步
 * 拉取 / 订阅快照、维护播放锚点、RAF 高频更新 currentMs 与 primaryIndex
 */
export const useNowPlayingSync = (options: NowPlayingSyncOptions): NowPlayingSync => {
  const { pickIndex, logTag } = options;

  const track = shallowRef<Track | null>(null);
  const lyric = shallowRef<LyricLine[]>([]);
  const playing = ref(false);
  const primaryIndex = ref(-1);

  let anchorPos = 0;
  let anchorPerf = 0;
  let anchorInitialized = false;
  let rafId: number | null = null;
  /** 当前曲目歌词偏移（ms，正值为歌词提前） */
  let lyricOffsetMs = 0;
  /** 当前播放速度倍率，插值时把墙钟时长换算到源时间 */
  let speed = 1.0;

  const resetAnchor = (positionMs: number, sendTimestamp: number): void => {
    const ipcDelay = Math.max(0, Date.now() - sendTimestamp);
    anchorPos = positionMs + (playing.value ? ipcDelay * speed : 0);
    anchorPerf = performance.now();
    // currentNowPlayingMs 始终是「叠加 offset 后的歌词时间」，与 syncOnce 保持一致
    currentNowPlayingMs = anchorPos + lyricOffsetMs;
    anchorInitialized = true;
  };

  // 倍速变化：先按旧 speed 把锚点推到当前再换挡，避免视觉跳变
  const applySpeed = (nextSpeed: number): void => {
    if (nextSpeed === speed) return;
    if (anchorInitialized && playing.value) {
      anchorPos += (performance.now() - anchorPerf) * speed;
      anchorPerf = performance.now();
    }
    speed = nextSpeed;
  };

  // 仅当与 RAF 插值的偏差超过阈值时才重置锚点，避免每次 5Hz 同步都打断动画
  const applyAnchor = (positionMs: number, sendTimestamp: number, nextSpeed: number): void => {
    applySpeed(nextSpeed);
    if (!anchorInitialized || !playing.value) {
      resetAnchor(positionMs, sendTimestamp);
      return;
    }
    const ipcDelay = Math.max(0, Date.now() - sendTimestamp);
    const candidate = positionMs + ipcDelay * speed;
    const projected = anchorPos + (performance.now() - anchorPerf) * speed;
    if (Math.abs(candidate - projected) > SYNC_DRIFT_THRESHOLD) {
      resetAnchor(positionMs, sendTimestamp);
    }
  };

  let snapshotSeq = 0;
  let positionSeq = 0;
  let offsetSeq = 0;

  const applySnapshot = (
    snap: NowPlayingSnapshot,
    positionVersion = positionSeq,
    offsetVersion = offsetSeq,
  ): void => {
    track.value = snap.track;
    const mainLines = snap.lyric
      .filter((line) => !line.isBG)
      .map((line) => {
        const words = joinSplitLyricGraphemes(line.words);
        return words === line.words ? line : { ...line, words };
      });
    lyric.value = clampLastLineEnd(mainLines, snap.track?.duration);
    if (offsetVersion === offsetSeq) lyricOffsetMs = snap.lyricOffsetMs;
    if (positionVersion === positionSeq) {
      playing.value = snap.playing;
      speed = snap.speed;
      resetAnchor(snap.position, snap.sendTimestamp);
    }
    primaryIndex.value = -1;
  };

  const syncOnce = (): void => {
    const next = playing.value ? anchorPos + (performance.now() - anchorPerf) * speed : anchorPos;
    currentNowPlayingMs = next + lyricOffsetMs;
    const idx = pickIndex(lyric.value, currentNowPlayingMs);
    if (idx !== primaryIndex.value) primaryIndex.value = idx;
    for (const render of frames) render();
  };

  const tick = (): void => {
    syncOnce();
    rafId = playing.value && lyric.value.length ? requestAnimationFrame(tick) : null;
  };

  const kickTick = (): void => {
    if (rafId !== null || document.hidden) return;
    rafId = requestAnimationFrame(tick);
  };

  const unsubscribers: Array<() => void> = [];

  const refresh = async (): Promise<void> => {
    const seq = ++snapshotSeq;
    const positionVersion = positionSeq;
    const offsetVersion = offsetSeq;
    try {
      const snap = await window.api.nowPlaying.requestSnapshot();
      if (seq !== snapshotSeq) return;
      applySnapshot(snap, positionVersion, offsetVersion);
      kickTick();
    } catch (error) {
      console.error(`[${logTag}] requestSnapshot failed`, error);
    }
  };

  const stopTick = (): void => {
    snapshotSeq++;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
  };

  const onVisibilityChange = (): void => {
    if (document.hidden) stopTick();
    else void refresh();
  };

  onMounted(() => {
    unsubscribers.push(
      window.api.nowPlaying.onLyricChange((snap) => {
        snapshotSeq++;
        applySnapshot(snap);
        kickTick();
      }),
      window.api.nowPlaying.onPositionSync((data) => {
        positionSeq++;
        if (data.seeked || playing.value !== data.playing) anchorInitialized = false;
        playing.value = data.playing;
        applyAnchor(data.position, data.sendTimestamp, data.speed);
        kickTick();
      }),
      window.api.nowPlaying.onLyricOffsetChange(({ offsetMs }) => {
        offsetSeq++;
        lyricOffsetMs = offsetMs;
        kickTick();
      }),
    );
    document.addEventListener("visibilitychange", onVisibilityChange);
    void refresh();
  });

  onBeforeUnmount(() => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    stopTick();
    for (const off of unsubscribers) off();
  });

  return { track, lyric, playing, primaryIndex };
};
