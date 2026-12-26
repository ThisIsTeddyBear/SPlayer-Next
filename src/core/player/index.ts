import type { PlaybackContext, Track } from "@shared/types/player";
import type { TagEditRequest, TagWriteOutcome } from "@shared/types/tagEditor";
import type { PersonalFmOptions } from "@/types/netease";
import { handleEvent } from "./events";
import type { RepeatMode, ShuffleMode } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useHistoryStore } from "@/stores/history";
import { useLibraryStore } from "@/stores/library";
import * as queue from "@/stores/queue";
import * as fm from "./fm";
import * as playback from "@/services/playback";
import { takeAutoDjPreviousIndex } from "@/services/autoDj/history";
import * as lyricLoader from "@/services/lyric/loader";
import * as coverLoader from "@/services/coverLoader";
import * as abLoop from "@/services/abLoop";
import * as cacheScheduler from "@/services/cacheScheduler";
import { getDeviceVolume, setDeviceVolume } from "@/services/deviceVolume";
import { resolveTrackSource, type ResolvedTrackSource } from "@/services/audioSource";
import {
  consumePreloadedTrack,
  disposeNextTrackPreload,
  installNextTrackPreloadWatchers,
  scheduleNextTrackPreload,
} from "@/services/nextTrackPreloader";
import { disposePlayStats, installPlayStats } from "./stats";
import { useFavorite } from "@/composables/useFavorite";
import { handleError, isSkippableError } from "@/utils/errors";
import { ErrorCode } from "@shared/types/errors";
import { shouldSkipKeywordTrack } from "@/utils/preset/skipKeywords";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";

interface LoadRuntimeOptions {
  suppressErrorToast?: boolean;
  context?: PlaybackContext;
}

interface SourceRetryState {
  skipOfficialOnline: boolean;
  skippedPluginIds: Set<string>;
}

/**
 */
type LoadSourceResult =
  | { status: "loaded"; result: LoadOutcome; resolved: ResolvedTrackSource }
  | { status: "unresolved" }
  | { status: "cancelled" };

let loadToken = 0;
let trackToken = 0;
let controlToken = 0;
interface PlaybackIntent {
  playing: boolean;
}
let pendingPlayback: PlaybackIntent | undefined;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 5;
const SKIP_ON_ERROR_DELAY_MS = 1000;

type DynamicBackgroundTransitionProfile = "normal" | "skip";

const announceTrackTransition = (profile: DynamicBackgroundTransitionProfile): void => {
  window.dispatchEvent(
    new CustomEvent<DynamicBackgroundTransitionProfile>("splayer:track-transition", {
      detail: profile,
    }),
  );
};

/**
 */
const skipOnFailure = async (
  myToken: number,
  getCurrentToken: () => number,
  autoPlay = true,
): Promise<void> => {
  consecutiveFailures++;
  if (
    consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
    consecutiveFailures >= queue.queueLength.value
  ) {
    const reachedMax = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    consecutiveFailures = 0;
    await stop();
    if (reachedMax) {
      handleError(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    }
    return;
  }
  setTimeout(() => {
    if (myToken === getCurrentToken()) nextTrack("skip", autoPlay);
  }, SKIP_ON_ERROR_DELAY_MS);
};

export type LoadOutcome = { ok: true; track: Track | null } | { ok: false; error?: string };

/**
 */
const resetForLoad = (duration: number): void => {
  const status = useStatusStore();
  ++seekToken;
  seekTarget = null;
  playback.setSeeking(false);
  status.trackLoading = true;
  status.currentSource = null;
  status.position = 0;
  status.duration = duration;
  playback.setCurrentTime(0, { force: true });
  playback.setDuration(duration);
  playback.setPlaying(false);
  cacheScheduler.cancel();
};

/**
 */
export const load = async (
  source: string,
  autoPlay = true,
  meta?: Track,
  options: LoadRuntimeOptions = {},
): Promise<LoadOutcome> => {
  const status = useStatusStore();
  const token = ++loadToken;
  abLoop.reset();
  seekTarget = null;
  playback.setSeeking(false);
  resetForLoad(meta?.duration ?? 0);
  const isOnline = meta?.source !== "local";
  if (isOnline) {
    void lyricLoader.loadForTrack(null);
    if (meta) void coverLoader.loadCoverForTrack(meta);
  }
  try {
    const result = await window.api.player.load(source, {
      autoPlay,
      meta: toRaw(meta),
      context: toRaw(options.context),
    });
    if (token !== loadToken) return { ok: false };
    if (result.success && result.data) {
      const { detail, mediaInfo } = result.data;
      consecutiveFailures = 0;
      const media = useMediaStore();
      media.enrichTrack(mediaInfo, detail);
      const enriched = media.track;
      if (enriched && enriched !== meta) {
        queue.updateQueueTracks([enriched]);
      }
      if (!isOnline) {
        lyricLoader.loadForTrack(detail);
        if (enriched) void coverLoader.loadCoverForTrack(enriched);
      }
      const dur = enriched?.duration ?? mediaInfo.duration;
      status.duration = dur;
      status.state = autoPlay ? "playing" : "paused";
      status.currentSource = source;
      playback.setDuration(dur);
      playback.setPlaying(autoPlay);
      return { ok: true, track: enriched };
    }
    status.state = "idle";
    lyricLoader.loadForTrack(null);
    if (result.error && !options.suppressErrorToast) handleError(result.error);
    return { ok: false, error: result.error };
  } catch (error) {
    if (token !== loadToken) return { ok: false };
    console.error("[player] load failed", error);
    status.state = "idle";
    useMediaStore().setLyric(null, null);
    if (!options.suppressErrorToast) handleError(ErrorCode.UNKNOWN);
    return { ok: false, error: ErrorCode.UNKNOWN };
  } finally {
    if (token === loadToken) status.trackLoading = false;
  }
};

const createSourceRetryState = (): SourceRetryState => ({
  skipOfficialOnline: false,
  skippedPluginIds: new Set<string>(),
});

/**
 */
const resolveTrackSourceWithRetry = (
  track: Track,
  retry: SourceRetryState,
): Promise<ResolvedTrackSource | null> =>
  resolveTrackSource(track, {
    skipOfficialOnline: retry.skipOfficialOnline,
    skipPluginIds: [...retry.skippedPluginIds],
  });

/**
 */
const markRetryableSourceFailure = (
  resolved: ResolvedTrackSource,
  retry: SourceRetryState,
): boolean => {
  if (resolved.provider === "official" && !retry.skipOfficialOnline) {
    retry.skipOfficialOnline = true;
    return true;
  }
  if (resolved.provider === "plugin" && resolved.pluginId) {
    retry.skippedPluginIds.add(resolved.pluginId);
    return true;
  }
  return false;
};

/**
 */
const loadTrackSourceWithFallback = async (
  track: Track,
  context: PlaybackContext | undefined,
  autoPlay: boolean | PlaybackIntent,
  shouldContinue: () => boolean,
  retryOnAnyFailure = false,
  initialResolved?: ResolvedTrackSource | null,
): Promise<LoadSourceResult> => {
  const retry = createSourceRetryState();
  let firstTry = initialResolved ?? null;
  while (true) {
    const usingInitial = firstTry !== null;
    const resolved = firstTry ?? (await resolveTrackSourceWithRetry(track, retry));
    firstTry = null;
    if (!shouldContinue()) return { status: "cancelled" };
    if (!resolved) return { status: "unresolved" };
    const startPlaying = typeof autoPlay === "boolean" ? autoPlay : autoPlay.playing;
    const result = await load(resolved.source, startPlaying, track, {
      suppressErrorToast: true,
      context,
    });
    if (!shouldContinue()) return { status: "cancelled" };
    if (
      usingInitial &&
      !result.ok &&
      resolved.provider !== "local" &&
      resolved.provider !== "cache"
    ) {
      continue;
    }
    const canRetry =
      !result.ok &&
      (retryOnAnyFailure || Boolean(result.error && isSkippableError(result.error))) &&
      markRetryableSourceFailure(resolved, retry);
    if (canRetry) continue;
    return { status: "loaded", result, resolved };
  }
};

/** 同一轮加载期间以最后一次播放或暂停操作为准。 */
const applyPlaybackIntent = async (intent: PlaybackIntent): Promise<void> => {
  if (intent !== pendingPlayback) return;
  pendingPlayback = undefined;
  if (intent.playing === useStatusStore().isPlaying) return;
  if (intent.playing) await play();
  else await pause();
};

const loadTrack = async (
  track: Track | null,
  context?: PlaybackContext,
  autoPlay = true,
  direction: 1 | -1 = 1,
): Promise<void> => {
  if (!track) return;
  // 跳过指定关键词歌曲
  const settings = useSettingsStore();
  if (
    settings.preset.skipKeywordsSongs &&
    shouldSkipKeywordTrack(track, settings.preset.skipTrackKeywords)
  ) {
    const status = useStatusStore();
    if (status.fmMode) {
      await stop();
      return;
    }
    const tracks = queue.queue.value;
    let candidate = -1;
    for (let step = 1; step <= tracks.length; step++) {
      const index = (status.playIndex + direction * step + tracks.length) % tracks.length;
      if (!shouldSkipKeywordTrack(tracks[index], settings.preset.skipTrackKeywords)) {
        candidate = index;
        break;
      }
    }
    if (candidate === -1) {
      await stop();
      toast.info(i18n.global.t("player.allTracksFiltered"));
      return;
    }
    status.playIndex = candidate;
    track = queue.getTrack(candidate);
    context = status.currentPlaybackContext;
    if (!track) return;
  }
  const myToken = ++trackToken;
  ++loadToken;
  const intent = { playing: autoPlay };
  pendingPlayback = intent;
  const preloaded = consumePreloadedTrack(track);
  const media = useMediaStore();
  media.setTrack(track);
  media.setPlaybackContext(context);
  lyricLoader.beginLoad();
  resetForLoad(track.duration ?? 0);
  // 本地音源立即进入原生异步切歌，省去主进程同步等待旧解码线程退出。
  if (track.source !== "local") void window.api.player.stop();
  let shouldSkip = false;
  try {
    const loaded = await loadTrackSourceWithFallback(
      track,
      context,
      intent,
      () => myToken === trackToken,
      false,
      preloaded?.source,
    );
    if (loaded.status === "cancelled") return;
    if (loaded.status === "unresolved") {
      const status = useStatusStore();
      status.currentSource = null;
      status.state = "idle";
      void window.api.player.stop();
      useMediaStore().setLyric(null, null);
      shouldSkip = true;
    } else {
      const { result, resolved } = loaded;
      if (!result.ok && result.error && isSkippableError(result.error)) {
        handleError(result.error);
        shouldSkip = true;
      } else if (result.ok) {
        await applyPlaybackIntent(intent);
        if (myToken !== trackToken) return;
        void useHistoryStore().record(track);
        if (resolved.cacheRequest) {
          cacheScheduler.schedule(track.id, resolved.cacheRequest);
        }
        scheduleNextTrackPreload();
      } else if (result.error) {
        handleError(result.error);
      }
    }
  } finally {
    if (pendingPlayback === intent) pendingPlayback = undefined;
    if (myToken === trackToken) useStatusStore().trackLoading = false;
  }
  if (shouldSkip) await skipOnFailure(myToken, () => trackToken, intent.playing);
};

/**
 */
export const reloadCurrentTrack = async (forcePlay?: boolean): Promise<boolean> => {
  const media = useMediaStore();
  const track = media.track;
  if (!track || track.source === "local") return false;
  const status = useStatusStore();
  const intent = { playing: forcePlay ?? pendingPlayback?.playing ?? status.isPlaying };
  const resumePosition = Math.round(playback.getCurrentTime());
  const myToken = ++trackToken;
  pendingPlayback = intent;
  ++loadToken;
  status.trackLoading = true;
  try {
    const loaded = await loadTrackSourceWithFallback(
      track,
      media.playbackContext,
      false,
      () => myToken === trackToken,
      true,
    );
    if (loaded.status === "cancelled") return true;
    if (loaded.status === "unresolved" || !loaded.result.ok) return false;
    if (resumePosition > 0) await seek(resumePosition);
    await applyPlaybackIntent(intent);
    if (myToken === trackToken && loaded.resolved.cacheRequest) {
      cacheScheduler.schedule(track.id, loaded.resolved.cacheRequest);
    }
    return true;
  } finally {
    if (pendingPlayback === intent) pendingPlayback = undefined;
    if (myToken === trackToken) status.trackLoading = false;
  }
};

let sourceRecoveryCount = 0;
let sourceRecoveryTrackId: string | null = null;

/**
 */
export const recoverFromSourceFailure = async (): Promise<void> => {
  const track = useMediaStore().track;
  if (!track) return;
  const wasPlaying = useStatusStore().isPlaying;
  if (track.source === "local") {
    await nextTrack("skip", wasPlaying);
    return;
  }
  if (sourceRecoveryTrackId !== track.id) {
    sourceRecoveryTrackId = track.id;
    sourceRecoveryCount = 0;
  }
  if (sourceRecoveryCount >= 1) {
    sourceRecoveryCount = 0;
    await nextTrack("skip", wasPlaying);
    return;
  }
  sourceRecoveryCount++;
  const ok = await reloadCurrentTrack();
  if (!ok) {
    sourceRecoveryCount = 0;
    await nextTrack("skip", wasPlaying);
  }
};

export const play = async (): Promise<void> => {
  const status = useStatusStore();
  const control = ++controlToken;
  if (pendingPlayback) {
    pendingPlayback.playing = true;
    return;
  }
  if ((status.state === "stopped" || status.state === "idle") && status.currentTrack) {
    const memoryPos = status.position;
    const loading = loadTrack(status.currentTrack, status.currentPlaybackContext);
    const generation = trackToken;
    await loading;
    if (
      generation === trackToken &&
      control === controlToken &&
      status.currentSource &&
      useSettingsStore().system.player.rememberLastTrack &&
      memoryPos > 0
    ) {
      await seek(memoryPos);
    }
    return;
  }
  const generation = trackToken;
  const prev = status.state;
  status.state = "playing";
  playback.setPlaying(true);
  const result = await window.api.player.play();
  if (!result.success && generation === trackToken && control === controlToken) {
    status.state = prev;
    playback.setPlaying(status.isPlaying);
    handleError(result.error ?? "UNKNOWN");
  }
};

export const togglePlay = (): void => {
  const status = useStatusStore();
  if (pendingPlayback) {
    pendingPlayback.playing = !pendingPlayback.playing;
    return;
  }
  if (status.isPlaying) {
    pause();
  } else {
    play();
  }
};

export const pause = async (): Promise<void> => {
  const status = useStatusStore();
  const control = ++controlToken;
  if (pendingPlayback) {
    pendingPlayback.playing = false;
    return;
  }
  const generation = trackToken;
  const prev = status.state;
  status.state = "paused";
  playback.setPlaying(false);
  const result = await window.api.player.pause();
  if (!result.success && generation === trackToken && control === controlToken) {
    status.state = prev;
    playback.setPlaying(status.isPlaying);
  }
};

export const stop = async (): Promise<void> => {
  const token = ++trackToken;
  pendingPlayback = undefined;
  ++loadToken;
  ++seekToken;
  seekTarget = null;
  cacheScheduler.cancel();
  const status = useStatusStore();
  status.trackLoading = false;
  const media = useMediaStore();
  if (media.lyricLoading) {
    lyricLoader.cancelLyricLoad();
    media.setLyric(null, null);
  }
  const result = await window.api.player.stop();
  if (result.success && token === trackToken) {
    status.state = "stopped";
    status.position = 0;
    status.currentSource = null;
    playback.reset();
  }
};

/**
 */
let seekTarget: number | null = null;
let seekToken = 0;

/**
 */
export const hasReachedSeekTarget = (position: number): boolean => {
  if (seekTarget === null) return true;
  if (Math.abs(position - seekTarget) < 1000) {
    seekTarget = null;
    playback.setSeeking(false);
    return true;
  }
  return false;
};

export const isSeeking = (): boolean => seekTarget !== null;

/**
 */
export const seek = async (posMs: number, resume = false): Promise<void> => {
  const status = useStatusStore();
  if (status.trackLoading) return;
  if (!Number.isFinite(posMs)) return;
  const target = Math.max(0, status.duration > 0 ? Math.min(posMs, status.duration) : posMs);
  const previous = playback.getCurrentTime();
  const token = ++seekToken;
  const trackGeneration = trackToken;
  const control = controlToken;
  playback.setSeeking(true);
  status.seekRevision++;
  status.position = target;
  playback.setCurrentTime(target, { force: true });

  seekTarget = target;

  try {
    const result = await window.api.player.seek(target);
    if (token !== seekToken || trackGeneration !== trackToken) return;
    const position = result.data?.position ?? (result.success ? target : previous);
    status.position = playback.setCurrentTime(position, { force: true });
    if (!result.success) {
      if (result.error !== ErrorCode.LOAD_SUPERSEDED) {
        handleError(result.error ?? ErrorCode.UNKNOWN);
      }
      return;
    }
  } catch (error) {
    if (token !== seekToken || trackGeneration !== trackToken) return;
    status.position = playback.setCurrentTime(previous, { force: true });
    console.error("[player] seek failed", error);
    handleError(ErrorCode.UNKNOWN);
    return;
  } finally {
    if (token === seekToken && trackGeneration === trackToken) {
      seekTarget = null;
      playback.setSeeking(false);
      useMediaStore().updateLyricIndex(status.position + status.lyricOffsetMs);
    }
  }
  if (resume && control === controlToken && !status.isPlaying) await play();
};

/**
 */
export const markSeek = (posMs: number): void => {
  const status = useStatusStore();
  if (status.trackLoading) return;
  ++seekToken;
  playback.setSeeking(false);
  status.seekRevision++;
  status.position = posMs;
  playback.setCurrentTime(posMs, { force: true });
  useMediaStore().updateLyricIndex(posMs + status.lyricOffsetMs);
  seekTarget = null;
};

/**
 * Get active audio output device ID.
 * Returns the configured output device ID if set; otherwise returns current default device ID.
 */
export const getActiveDeviceId = (): string | null => {
  const settings = useSettingsStore();
  if (settings.player.outputDevice) {
    return settings.player.outputDevice;
  }
  const defaultDevice = useStatusStore().outputDevices.find((device) => device.isDefault);
  return defaultDevice?.id ?? null;
};

/**
 * Restore saved volume for the currently active output device.
 * If per-device volume memory is enabled and a record exists, restore it; otherwise save current volume as initial record.
 */
export const applySavedVolumeForActiveDevice = async (): Promise<void> => {
  const settings = useSettingsStore();
  if (!settings.player.rememberDeviceVolume) return;
  const activeId = getActiveDeviceId();
  if (!activeId) return;

  const savedVolume = getDeviceVolume(activeId);
  const status = useStatusStore();
  if (savedVolume !== null) {
    if (Math.abs(savedVolume - status.volume) > 0.001) {
      await setVolume(savedVolume);
    }
  } else {
    setDeviceVolume(activeId, status.volume);
  }
};

/**
 * Set player volume
 * @param vol - Volume level (0.0 ~ 1.0)
 */
export const setVolume = async (vol: number): Promise<void> => {
  const result = await window.api.player.setVolume(vol);
  if (result.success) {
    const nextVol = result.data ?? vol;
    useStatusStore().volume = nextVol;
    const settings = useSettingsStore();
    if (settings.player.rememberDeviceVolume) {
      const activeId = getActiveDeviceId();
      if (activeId) setDeviceVolume(activeId, nextVol);
    }
  }
};

/**
 */
export const setSpeed = async (v: number): Promise<void> => {
  const safe = Number.isFinite(v) ? Math.max(0.5, Math.min(2.0, v)) : 1.0;
  const result = await window.api.player.setSpeed(safe);
  if (result.success) {
    useStatusStore().speed = safe;
    playback.setSpeed(safe);
  }
};

/**
 */
export const setPitch = async (n: number): Promise<void> => {
  const safe = Number.isFinite(n) ? Math.max(-12, Math.min(12, Math.round(n))) : 0;
  const result = await window.api.player.setPitch(safe);
  if (result.success) useStatusStore().pitch = safe;
};

/**
 */
export const setPitchSync = async (on: boolean): Promise<void> => {
  const result = await window.api.player.setPitchSync(on);
  if (result.success) useStatusStore().pitchSync = on;
};

export const refreshDevices = async (): Promise<void> => {
  const result = await window.api.player.getOutputDevices();
  if (result.success && result.data) useStatusStore().outputDevices = result.data;
};

/**
 */
export const switchDevice = async (deviceId: string | null): Promise<void> => {
  const settings = useSettingsStore();
  const pauseBeforeSwitch =
    settings.player.pauseOnDeviceSwitch && useStatusStore().state === "playing";
  const result = await window.api.player.setOutputDevice(deviceId, pauseBeforeSwitch);
  if (result.success) {
    settings.player.outputDevice = deviceId;
    if (settings.player.rememberDeviceVolume) {
      await applySavedVolumeForActiveDevice();
    }
  }
};

/**
 */
export const playFrom = async (
  items: readonly Track[],
  startIndex = 0,
  context?: PlaybackContext,
): Promise<void> => {
  if (items.length === 0) return;
  const status = useStatusStore();
  const media = useMediaStore();
  status.heartMode = false;
  status.fmMode = false;
  const idx = Math.max(0, Math.min(startIndex, items.length - 1));
  const isSameTrack = media.track?.id === items[idx]?.id && !!status.currentSource;
  queue.setQueue(items, context);
  status.playIndex = idx;
  if (status.shuffleMode === "on") {
    queue.shuffleQueue(status.playIndex);
    status.playIndex = 0;
  }
  if (isSameTrack) {
    media.setPlaybackContext(context);
    if (!status.isPlaying) await play();
  } else {
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
  }
};

const resumeAfterTagWrite = async (
  track: Track,
  resumeMs: number,
  intent: PlaybackIntent,
): Promise<void> => {
  if (!track.path) return;
  const myToken = ++trackToken;
  useMediaStore().setTrack(track);
  lyricLoader.beginLoad();
  const result = await load(track.path, false, track, { context: useMediaStore().playbackContext });
  if (myToken !== trackToken || !result.ok) return;
  if (resumeMs > 0) await seek(resumeMs);
  await applyPlaybackIntent(intent);
};

/**
 */
export const saveTrackTags = async (edits: TagEditRequest[]): Promise<TagWriteOutcome[] | null> => {
  if (edits.length === 0) return [];
  const media = useMediaStore();
  const status = useStatusStore();
  const current = media.track;
  const currentPath = current?.source === "local" ? current.path : undefined;
  const touchesCurrent = !!currentPath && edits.some((edit) => edit.path === currentPath);

  const resumeMs = Math.round(playback.getCurrentTime());
  const intent = { playing: pendingPlayback?.playing ?? status.isPlaying };
  let resumeTrack = touchesCurrent ? current : null;
  let generation = trackToken;
  try {
    if (touchesCurrent) {
      const stopping = stop();
      generation = trackToken;
      pendingPlayback = intent;
      await stopping;
    }
    const result = await window.api.library.writeTags(edits);
    if (!result.success || !result.data) {
      handleError(result.error ?? ErrorCode.UNKNOWN);
      return null;
    }
    const updated = result.data
      .filter((outcome) => outcome.success && outcome.track)
      .map((outcome) => outcome.track!);
    if (updated.length > 0) {
      useLibraryStore().applyTrackUpdates(updated);
      queue.updateQueueTracks(updated);
      if (resumeTrack) resumeTrack = updated.find((t) => t.path === currentPath) ?? resumeTrack;
    }
    return result.data;
  } catch (error) {
    console.error("[player] write tags failed", error);
    handleError(ErrorCode.UNKNOWN);
    return null;
  } finally {
    if (resumeTrack && generation === trackToken) {
      try {
        await resumeAfterTagWrite(resumeTrack, resumeMs, intent);
      } finally {
        if (pendingPlayback === intent) pendingPlayback = undefined;
      }
    }
  }
};

/**
 */
export const playHeartMode = async (tracks: readonly Track[]): Promise<void> => {
  if (tracks.length === 0) return;
  const status = useStatusStore();
  queue.setQueue(tracks);
  status.playIndex = 0;
  status.shuffleMode = "off";
  status.heartMode = true;
  status.fmMode = false;
  syncPlayMode();
  announceTrackTransition("skip");
  await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

export const exitHeartMode = (): void => {
  useStatusStore().heartMode = false;
};

/**
 */
export const playPersonalFm = async (options?: PersonalFmOptions): Promise<boolean> => {
  const status = useStatusStore();
  const track = await fm.start(options);
  if (!track) return false;
  status.fmMode = true;
  status.heartMode = false;
  announceTrackTransition("skip");
  await loadTrack(track);
  return true;
};

/**
 */
export const dislikeFmTrack = async (): Promise<void> => {
  if (!useStatusStore().fmMode) return;
  const playedSec = Math.max(0, Math.round(playback.getCurrentTime() / 1000));
  const next = await fm.dislikeCurrent(playedSec);
  if (next) await loadTrack(next);
};

/**
 */
export const nextTrack = async (
  transitionProfile: DynamicBackgroundTransitionProfile = "skip",
  autoPlay = true,
): Promise<void> => {
  const status = useStatusStore();
  if (status.fmMode) {
    const next = await fm.next();
    if (next) {
      announceTrackTransition(transitionProfile);
      await loadTrack(next, undefined, autoPlay);
    }
    return;
  }
  if (queue.queueLength.value === 0) return;
  if (status.playIndex >= queue.queueLength.value - 1) {
    if (status.shuffleMode === "on" && queue.queueLength.value > 1) {
      queue.shuffleQueue(status.playIndex);
      status.playIndex = 1;
    } else {
      status.playIndex = 0;
    }
  } else {
    status.playIndex++;
  }
  announceTrackTransition(transitionProfile);
  await loadTrack(status.currentTrack, status.currentPlaybackContext, autoPlay);
};

/**
 */
export const playAtIndex = async (index: number): Promise<void> => {
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  if (index === status.playIndex && useMediaStore().track?.id === status.currentTrack?.id) {
    if (!status.isPlaying || pendingPlayback) await play();
    return;
  }
  status.fmMode = false;
  status.playIndex = index;
  announceTrackTransition("skip");
  await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

export const prevTrack = async (): Promise<void> => {
  const status = useStatusStore();
  if (status.fmMode) return;
  if (queue.queueLength.value === 0) return;
  // Auto DJ 可能跨队列索引选曲，返回实际混出曲目而非简单 index - 1
  const autoDjPrevious = takeAutoDjPreviousIndex(
    status.currentTrack?.id,
    queue.queue.value,
  );
  if (autoDjPrevious !== null) {
    status.playIndex = autoDjPrevious;
    announceTrackTransition("skip");
    await loadTrack(status.currentTrack, status.currentPlaybackContext, true, -1);
    return;
  }
  status.playIndex = status.playIndex > 0 ? status.playIndex - 1 : queue.queueLength.value - 1;
  announceTrackTransition("skip");
  await loadTrack(status.currentTrack, status.currentPlaybackContext, true, -1);
};

const syncPlayMode = (): void => {
  const status = useStatusStore();
  window.api.player.syncPlayMode(status.repeatMode, status.shuffleMode);
};

/**
 */
export const setRepeatMode = (mode: RepeatMode): void => {
  const status = useStatusStore();
  if (status.repeatMode === mode) return;
  status.repeatMode = mode;
  syncPlayMode();
  toast.info(i18n.global.t(`player.repeatMode.${mode}`), { icon: false });
};

export const cycleRepeatMode = (): void => {
  const status = useStatusStore();
  const cycle: RepeatMode[] = ["list", "one"];
  const nextIndex = (cycle.indexOf(status.repeatMode) + 1) % cycle.length;
  setRepeatMode(cycle[nextIndex]);
};

export const toggleShuffleMode = (): void => {
  const status = useStatusStore();
  setShuffleMode(status.shuffleMode === "on" ? "off" : "on");
};

/**
 */
export const setShuffleMode = (mode: ShuffleMode): void => {
  const status = useStatusStore();
  if (status.heartMode) return;
  if (status.shuffleMode === mode) return;
  status.shuffleMode = mode;
  if (mode === "on") {
    queue.shuffleQueue(status.playIndex);
    status.playIndex = 0;
  } else {
    const track = status.currentTrack;
    if (track) {
      status.playIndex = queue.unshuffleQueue(track.id);
    } else {
      queue.unshuffleQueue("");
    }
  }
  syncPlayMode();
  toast.info(i18n.global.t(`player.shuffleMode.${mode}`), { icon: false });
};

/**
 */
const playAfterRemoval = async (): Promise<void> => {
  const status = useStatusStore();
  if (!queue.queueLength.value) {
    status.playIndex = -1;
    status.duration = 0;
    useMediaStore().clear();
    await stop();
    return;
  }
  if (status.playIndex >= queue.queueLength.value) status.playIndex = 0;
  const autoPlay = pendingPlayback?.playing ?? status.isPlaying;
  await loadTrack(status.currentTrack, status.currentPlaybackContext, autoPlay);
};

export const removeFromQueue = async (index: number): Promise<void> => {
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  const isCurrentPlaying = index === status.playIndex;
  queue.removeFromQueue(index);
  if (index < status.playIndex) {
    status.playIndex--;
  } else if (isCurrentPlaying) {
    await playAfterRemoval();
  }
};

/** 按原位置计算剩余索引，避免同一首歌重复入队时跳到第一次出现的位置。 */
const purgeQueue = async (matches: (track: Track) => boolean): Promise<void> => {
  const status = useStatusStore();
  const current = status.currentTrack;
  let index = status.playIndex;
  const tracks = queue.queue.value;
  for (let i = 0; i < status.playIndex && i < tracks.length; i++) {
    if (matches(tracks[i])) index--;
  }
  queue.removeMatchingTracks(matches);
  status.playIndex = index;
  if (current && matches(current)) await playAfterRemoval();
};

export const purgeDeletedTracks = async (ids: readonly string[]): Promise<void> => {
  const removed = new Set(ids);
  await purgeQueue((track) => removed.has(track.id));
};

/**
 * 移除服务器队列条目并保留当前歌曲位置。
 * @param serverId - 已删除的服务器 ID
 */
export const removeStreamingServerTracks = (serverId: string): Promise<void> =>
  purgeQueue((track) => track.source === "streaming" && track.serverId === serverId);

/**
 */
export const insertToQueue = (
  item: Track,
  afterIndex?: number,
  context?: PlaybackContext,
): number => {
  const status = useStatusStore();
  const len = queue.queue.value.length;
  const raw = afterIndex ?? status.playIndex + 1;
  const existingIdx = queue.findTrackIndex(item.id);
  if (existingIdx !== -1) {
    queue.updateQueueItem(existingIdx, item, context);
    const target = afterIndex === undefined && existingIdx <= status.playIndex ? raw - 1 : raw;
    const safeAt = Math.max(0, Math.min(target, len - 1));
    if (existingIdx === safeAt) return existingIdx;
    moveInQueue(existingIdx, safeAt);
    return safeAt;
  }
  const safeAt = Math.max(0, Math.min(raw, len));
  queue.insertToQueue(item, safeAt, context);
  if (safeAt <= status.playIndex) status.playIndex++;
  return safeAt;
};

/**
 */
export const insertManyToQueue = (
  items: readonly Track[],
  position: "next" | "end" = "next",
  context?: PlaybackContext,
): number => {
  if (items.length === 0) return 0;
  const status = useStatusStore();
  const seen = new Set(queue.queue.value.map((track) => track.id));
  const fresh: Track[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    fresh.push(item);
  }
  if (fresh.length === 0) return 0;
  const insertAt = position === "end" ? queue.queue.value.length : status.playIndex + 1;
  queue.insertManyToQueue(fresh, insertAt, context);
  return fresh.length;
};

/**
 */
export const playNow = async (item: Track, context?: PlaybackContext): Promise<void> => {
  const status = useStatusStore();
  const media = useMediaStore();
  if (media.track?.id === item.id && status.currentSource) {
    if (!status.isPlaying) play();
    return;
  }
  status.fmMode = false;
  status.playIndex = insertToQueue(item, undefined, context);
  announceTrackTransition("skip");
  await loadTrack(item, context);
};

/**
 */
export const createLocalTrack = (filePath: string): Track => {
  const fileName = filePath.split(/[/\\]/).pop() || filePath;
  const title = fileName.replace(/\.[^/.]+$/, "");
  return {
    id: `local:${filePath}`,
    title,
    artists: [],
    source: "local",
    path: filePath,
    duration: 0,
  };
};

/**
 */
export const playFile = async (filePath: string): Promise<void> => {
  const item = createLocalTrack(filePath);
  await playNow(item, {
    originId: "local-file",
    originType: "track",
    originName: "Local Files",
  });
};

/**
 */
export const playFiles = async (filePaths: string[]): Promise<void> => {
  if (filePaths.length === 0) return;
  const tracks = filePaths.map(createLocalTrack);
  await playFrom(tracks, 0, {
    originId: "local-files",
    originType: "track",
    originName: "Local Files",
  });
};

/**
 */
export const moveInQueue = (fromIndex: number, toIndex: number): void => {
  const length = queue.queueLength.value;
  if (fromIndex < 0 || fromIndex >= length || toIndex < 0 || toIndex >= length) return;
  const status = useStatusStore();
  queue.moveInQueue(fromIndex, toIndex);
  if (status.playIndex === fromIndex) {
    status.playIndex = toIndex;
  } else if (fromIndex < status.playIndex && toIndex >= status.playIndex) {
    status.playIndex--;
  } else if (fromIndex > status.playIndex && toIndex <= status.playIndex) {
    status.playIndex++;
  }
};

let unsubscribe: (() => void) | null = null;
let initialized = false;

export const initPlayer = async (): Promise<void> => {
  if (initialized) return;
  initialized = true;
  console.log("[player] init");
  const settings = useSettingsStore();
  await settings.syncSystem();
  await useStreamingStore().init();
  void usePluginsStore().load();
  if (trackToken === 0 && !queue.queueLength.value) await queue.restoreQueue();
  const status = useStatusStore();
  if ((status.repeatMode as string) === "off") status.repeatMode = "list";
  await window.api.player.setVolume(status.volume);
  syncPlayMode();
  const { fadeEnabled, fadeDuration, loudnessNormalization, equalizer } = settings.system.player;
  await window.api.player.setFadeDuration(fadeEnabled ? fadeDuration : 0);
  await window.api.player.setNormalizationEnabled(loudnessNormalization ?? false);
  if (equalizer) {
    await window.api.player.setEqualizerBands([...equalizer.bands]);
    await window.api.player.setPreampGain(equalizer.preamp);
    await window.api.player.setEqualizerEnabled(equalizer.enabled);
  }
  await refreshDevices();
  await window.api.player.setPauseOnDeviceSwitch(settings.player.pauseOnDeviceSwitch);
  if (window.api.system.platform === "win32") {
    const exclusiveResult = await window.api.player.setExclusiveAudio(
      settings.player.exclusiveAudio,
    );
    if (!exclusiveResult.success) {
      settings.player.exclusiveAudio = false;
      handleError(exclusiveResult.error ?? ErrorCode.EXCLUSIVE_AUDIO_UNAVAILABLE);
    }
  }
  if (settings.player.outputDevice) {
    const legacy = useStatusStore().outputDevices.find(
      (device) => device.name === settings.player.outputDevice,
    );
    if (legacy) settings.player.outputDevice = legacy.id;
    await window.api.player.setOutputDevice(settings.player.outputDevice);
  }
  if (settings.player.rememberDeviceVolume) {
    await applySavedVolumeForActiveDevice();
  }
  unsubscribe?.();
  const stopEvents = window.api.player.onEvent(handleEvent);
  installPlayStats();
  const media = useMediaStore();
  const fav = useFavorite();
  const stopLike = watch(
    () => fav.isLiked(media.track),
    (liked) => window.api.player.syncLikeState(liked),
    { immediate: true },
  );
  let offsetUpdated = false;
  const stopOffset = window.api.nowPlaying.onLyricOffsetChange(({ trackId, offsetMs }) => {
    if (trackId !== (media.track?.id ?? null)) return;
    offsetUpdated = true;
    status.lyricOffsetMs = offsetMs;
    media.updateLyricIndex(playback.getCurrentTime() + offsetMs);
  });
  unsubscribe = () => {
    stopEvents();
    stopLike();
    stopOffset();
  };
  try {
    const snap = await window.api.nowPlaying.requestSnapshot();
    if (!offsetUpdated && snap.track?.id === media.track?.id) {
      status.lyricOffsetMs = snap.lyricOffsetMs;
    }
  } catch (error) {
    console.error("[player] requestSnapshot failed", error);
  }
  installNextTrackPreloadWatchers();
  abLoop.installAbLoopSync();
  const { initAutoDjController } = await import("@/services/autoDj/controller");
  await initAutoDjController();
  scheduleNextTrackPreload();
};

export const restoreLastTrack = async (): Promise<void> => {
  if (trackToken !== 0) return;
  const status = useStatusStore();
  const settings = useSettingsStore();
  const media = useMediaStore();
  const lastTrack = status.currentTrack;
  if (!lastTrack) {
    status.state = "idle";
    return;
  }
  const myToken = ++trackToken;
  ++loadToken;
  const intent = { playing: settings.system.player.autoPlay };
  pendingPlayback = intent;
  status.trackLoading = true;
  const lastPosition = status.position;
  media.setTrack(lastTrack);
  media.setPlaybackContext(status.currentPlaybackContext);
  lyricLoader.beginLoad();
  try {
    const loaded = await loadTrackSourceWithFallback(
      lastTrack,
      status.currentPlaybackContext,
      false,
      () => myToken === trackToken,
    );
    if (myToken !== trackToken) return;
    if (loaded.status === "loaded" && loaded.result.ok) {
      if (settings.system.player.rememberLastTrack && lastPosition > 0) {
        await seek(lastPosition);
        if (myToken !== trackToken) return;
      }
      if (loaded.resolved.cacheRequest) {
        cacheScheduler.schedule(lastTrack.id, loaded.resolved.cacheRequest);
      }
      await applyPlaybackIntent(intent);
    } else {
      status.state = "idle";
      // 恢复失败仍保留位置，以便重试时继续播放。
      if (lastPosition > 0) {
        status.position = lastPosition;
        playback.setCurrentTime(lastPosition);
      }
    }
  } finally {
    if (pendingPlayback === intent) pendingPlayback = undefined;
    if (myToken === trackToken) status.trackLoading = false;
  }
};

export const disposePlayer = (): void => {
  initialized = false;
  disposePlayStats();
  abLoop.disposeAbLoopSync();
  disposeNextTrackPreload();
  void import("@/services/autoDj/controller").then(({ disposeAutoDjController }) =>
    disposeAutoDjController(),
  );
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
};
