import type { Track, TrackDetail } from "@shared/types/player";
import type {
  AutoDjCandidate,
  AutoDjEvent,
  AutoDjRankingContext,
  AutoDjTransitionPlan,
  AutoDjUpcomingState,
  TransitionKind,
  TrackAnalysis,
} from "@shared/types/autoDj";
import { useAutoDjStore } from "@/stores/autoDj";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import * as queue from "@/stores/queue";
import * as playback from "@/services/playback";
import * as lyricLoader from "@/services/lyric/loader";
import * as coverLoader from "@/services/coverLoader";
import { resolveTrackSource } from "@/services/audioSource";
import { useHistoryStore } from "@/stores/history";
import { getModeProfile } from "@shared/utils/autoDjModes";
import { planTransition } from "@shared/utils/autoDjPlanner";
import { rankCandidates } from "@shared/utils/autoDjRanking";
import {
  analyzeTrackForAutoDj,
  buildAnalysisFingerprint,
  clearAnalysisMemoryCache,
  getCachedTrackAnalysis,
  hashString,
} from "./analysis";
import { clearAutoDjTransitionHistory, pushAutoDjTransitionHistory } from "./history";

const MAX_RANK_CANDIDATES = 10;
const MAX_ANALYZE_CANDIDATES = 4;
const MAX_RECENT = 16;
const MAX_PLAY_COUNTS = 500;
const RESCHEDULE_DEBOUNCE_MS = 120;

const recentTrackIds: string[] = [];
const recentArtists: string[] = [];
const recentGenres: string[] = [];
const playCounts = new Map<string, number>();

let initialized = false;
let scheduleToken = 0;
let rescheduleTimer: ReturnType<typeof setTimeout> | null = null;
let stopEventSubscription: (() => void) | null = null;
let stopWatchers: (() => void)[] = [];
let endedHandling = false;
let scheduleRunning = false;
let scheduleQueued = false;

const pushBounded = (list: string[], value: string): void => {
  if (!value) return;
  const existing = list.indexOf(value);
  if (existing !== -1) list.splice(existing, 1);
  list.unshift(value);
  if (list.length > MAX_RECENT) list.length = MAX_RECENT;
};

const recordPlayed = (track: Track): void => {
  pushBounded(recentTrackIds, track.id);
  for (const artist of track.artists ?? []) pushBounded(recentArtists, artist.name.toLowerCase());
  if (track.genre) {
    for (const genre of track.genre.toLowerCase().split(/[,;|/]+/)) {
      pushBounded(recentGenres, genre.trim());
    }
  }
  const next = (playCounts.get(track.id) ?? 0) + 1;
  playCounts.delete(track.id);
  playCounts.set(track.id, next);
  while (playCounts.size > MAX_PLAY_COUNTS) {
    const oldest = playCounts.keys().next().value;
    if (!oldest) break;
    playCounts.delete(oldest);
  }
};

const collectQueueCandidates = (
  currentTrack: Track,
  currentIndex: number,
): Array<{ track: Track; queueIndex: number }> => {
  const entries = queue.queueEntries.value;
  if (entries.length <= 1) return [];
  const result: Array<{ track: Track; queueIndex: number }> = [];
  const seen = new Set<string>([currentTrack.id]);
  const total = entries.length;
  for (let offset = 1; offset < total; offset++) {
    const index = (currentIndex + offset) % total;
    const track = entries[index]?.track;
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    result.push({ track, queueIndex: index });
    if (result.length >= MAX_RANK_CANDIDATES) break;
  }
  return result;
};

const analyzeCandidate = async (
  candidate: { track: Track; queueIndex: number },
  sourceCache: Map<string, string>,
  token: number,
): Promise<AutoDjCandidate | null> => {
  if (token !== scheduleToken) return null;
  const cached = await getCachedTrackAnalysis(candidate.track);
  if (cached) {
    return { ...candidate, analysis: cached };
  }
  try {
    const resolved = await resolveTrackSource(candidate.track, {
      silent: true,
      streamingPlaySessionId: crypto.randomUUID(),
    });
    if (!resolved?.source) return { ...candidate, analysis: null };
    sourceCache.set(candidate.track.id, resolved.source);
    if (token !== scheduleToken) return null;
    const analysis = await analyzeTrackForAutoDj(candidate.track, resolved.source);
    return { ...candidate, analysis };
  } catch {
    return { ...candidate, analysis: null };
  }
};

const adoptTrack = (
  track: Track,
  queueIndex: number,
  source: string,
  analysis: TrackAnalysis | null,
  positionMs = 0,
  detail: TrackDetail | null = null,
): void => {
  const status = useStatusStore();
  const media = useMediaStore();
  const resolvedIndex = queue.findTrackIndex(track.id);
  const index = resolvedIndex !== -1 ? resolvedIndex : queueIndex;
  if (index >= 0) status.playIndex = index;
  media.setTrack(toRaw(track), detail ?? undefined);
  media.setPlaybackContext(queue.getQueueItem(index >= 0 ? index : status.playIndex)?.context);
  lyricLoader.beginLoad();
  void lyricLoader.loadForTrack(detail);
  void coverLoader.loadCoverForTrack(track);
  status.currentSource = source;
  status.trackLoading = false;
  const duration = track.duration || analysis?.durationMs || status.duration;
  const position = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
  status.duration = duration;
  status.position = position;
  playback.setCurrentTime(position, { force: true });
  playback.setDuration(duration);
  void useHistoryStore().record(track);
};

const performSchedule = async (): Promise<void> => {
  const store = useAutoDjStore();
  const status = useStatusStore();
  const token = ++scheduleToken;
  store.error = null;
  if (!store.enabled || !store.engineActive) {
    store.clearRuntime();
    return;
  }
  const currentTrack = status.currentTrack ?? useMediaStore().track;
  const currentSource = status.currentSource;
  if (!currentTrack || !currentSource) {
    store.clearRuntime();
    return;
  }
  if (store.phase === "mixing") return;
  void window.api.autoDj.cancelTransition();
  store.upcoming = null;
  store.phase = "preparing";
  const currentAnalysis = await analyzeTrackForAutoDj(currentTrack, currentSource);
  if (token !== scheduleToken) return;
  store.currentAnalysis = currentAnalysis;

  const candidates = collectQueueCandidates(currentTrack, status.playIndex);
  if (candidates.length === 0) {
    store.upcoming = null;
    store.phase = "idle";
    return;
  }

  const sourceCache = new Map<string, string>();
  const analyzed: AutoDjCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (token !== scheduleToken) return;
    const candidate = candidates[i];
    if (i < MAX_ANALYZE_CANDIDATES) {
      const result = await analyzeCandidate(candidate, sourceCache, token);
      if (result) analyzed.push(result);
    } else {
      const cached = await getCachedTrackAnalysis(candidate.track);
      analyzed.push({ ...candidate, analysis: cached });
    }
  }
  if (token !== scheduleToken) return;
  if (analyzed.length === 0) {
    store.upcoming = null;
    store.phase = "idle";
    return;
  }

  const seed =
    parseInt(
      hashString(
        `${currentTrack.id}\u0000${store.mode}\u0000${recentTrackIds.length}\u0000${status.playIndex}`,
      ),
      36,
    ) >>> 0;
  const context: AutoDjRankingContext = {
    currentTrack,
    currentAnalysis,
    mode: store.mode,
    harmonicMixing: store.harmonicMixing,
    beatMatching: store.beatMatching,
    recentTrackIds: [...recentTrackIds],
    recentArtists: [...recentArtists],
    recentGenres: [...recentGenres],
    seed,
    playCounts: Object.fromEntries(playCounts),
  };
  const ranked = rankCandidates(context, analyzed);
  if (ranked.length === 0) {
    store.upcoming = null;
    store.phase = "idle";
    return;
  }

  let selected: AutoDjCandidate | null = null;
  let selectedSource: string | null = null;
  for (const item of ranked.slice(0, 3)) {
    if (token !== scheduleToken) return;
    let source = sourceCache.get(item.track.id);
    if (!source) {
      try {
        const resolved = await resolveTrackSource(item.track, {
          silent: true,
          streamingPlaySessionId: crypto.randomUUID(),
        });
        source = resolved?.source;
      } catch {
        source = undefined;
      }
    }
    if (source) {
      selected = {
        track: item.track,
        queueIndex: item.queueIndex,
        analysis: item.analysis,
      };
      selectedSource = source;
      break;
    }
  }
  if (!selected || !selectedSource) {
    store.upcoming = null;
    store.phase = "idle";
    return;
  }
  const target = selected;
  const targetSource = selectedSource;

  const engineStatus = await window.api.autoDj.getStatus();
  if (token !== scheduleToken) return;
  const outgoingDeck = engineStatus.success && engineStatus.data ? engineStatus.data.activeDeck : "a";
  const profile = getModeProfile(store.mode);
  const currentDurationMs =
    status.duration || currentTrack.duration || currentAnalysis?.durationMs || 0;
  const nextDurationMs =
    target.track.duration || target.analysis?.durationMs || 0;

  const basePlan = planTransition({
    currentAnalysis,
    nextAnalysis: target.analysis,
    currentDurationMs,
    nextDurationMs,
    settings: store.settings,
    profile,
    outgoingDeck,
    incomingDeck: outgoingDeck === "a" ? "b" : "a",
  });
  const fallbackOrder: TransitionKind[] = ["beatmatched", "crossfade", "gapless"];
  const startIndex = Math.max(0, fallbackOrder.indexOf(basePlan.kind));
  const kinds: TransitionKind[] = fallbackOrder.slice(startIndex);

  store.phase = "preparing";
  for (const kind of kinds) {
    if (token !== scheduleToken) return;
    const plan: AutoDjTransitionPlan = planTransition({
      currentAnalysis,
      nextAnalysis: target.analysis,
      currentDurationMs,
      nextDurationMs,
      settings: store.settings,
      profile,
      outgoingDeck,
      incomingDeck: outgoingDeck === "a" ? "b" : "a",
      forceKind: kind,
    });
    try {
      const prepared = await window.api.autoDj.prepareNext({
        source: targetSource,
        track: toRaw(target.track),
        trackId: target.track.id,
        startMs: plan.incomingStartMs,
        gain: plan.loudnessGainIncoming,
        tempo: plan.incomingTempoRatio,
      });
      if (token !== scheduleToken) return;
      if (!prepared.success || !prepared.data) continue;
      const finalPlan: AutoDjTransitionPlan = {
        ...plan,
        outgoingDeck,
        incomingDeck: prepared.data.deck,
      };
      const scheduling = window.api.autoDj.scheduleTransition({
        ...finalPlan,
        outgoingTrackId: currentTrack.id,
        incomingTrackId: target.track.id,
      });
      const result = await scheduling;
      if (token !== scheduleToken) return;
      if (!result.success) continue;
      const upcoming: AutoDjUpcomingState = {
        track: target.track,
        queueIndex: target.queueIndex,
        analysis: target.analysis,
        plan: finalPlan,
        source: targetSource,
        detail: prepared.data.detail ?? null,
      };
      store.upcoming = upcoming;
      store.phase = "armed";
      return;
    } catch (error) {
      console.warn("[autoDj] schedule transition attempt failed", error);
    }
  }
  store.upcoming = null;
  store.phase = "idle";
};

const scheduleForCurrentTrack = async (): Promise<void> => {
  if (scheduleRunning) {
    scheduleQueued = true;
    return;
  }
  scheduleRunning = true;
  try {
    await performSchedule();
  } finally {
    scheduleRunning = false;
    if (scheduleQueued) {
      scheduleQueued = false;
      scheduleDebounced();
    }
  }
};

const scheduleDebounced = (): void => {
  ++scheduleToken;
  if (rescheduleTimer) clearTimeout(rescheduleTimer);
  rescheduleTimer = setTimeout(() => {
    rescheduleTimer = null;
    const store = useAutoDjStore();
    if (!store.enabled || !store.engineActive) return;
    if (store.phase === "mixing") return;
    void scheduleForCurrentTrack();
  }, RESCHEDULE_DEBOUNCE_MS);
};

const handleEnded = async (): Promise<void> => {
  const store = useAutoDjStore();
  if (!store.enabled || endedHandling) return;
  endedHandling = true;
  try {
    store.upcoming = null;
    store.phase = "idle";
    store.transitionProgress = 0;
    const player = await import("@/core/player");
    await player.nextTrack("normal");
  } finally {
    setTimeout(() => {
      endedHandling = false;
    }, 800);
  }
};

const handleSourceError = async (): Promise<void> => {
  const store = useAutoDjStore();
  store.upcoming = null;
  store.phase = "idle";
  store.error = "SOURCE_ERROR";
  try {
    const player = await import("@/core/player");
    const status = useStatusStore();
    if (queue.queueLength.value > 1) {
      await player.nextTrack("skip");
    } else if (status.currentTrack) {
      await player.recoverFromSourceFailure();
    }
  } catch (error) {
    console.warn("[autoDj] source recovery failed", error);
  }
};

const fallbackDisable = async (): Promise<void> => {
  const store = useAutoDjStore();
  store.error = "OUTPUT_FAILED";
  await setEnabled(false);
};

const handleAutoDjEvent = (event: AutoDjEvent): void => {
  const store = useAutoDjStore();
  switch (event.type) {
    case "stateChanged": {
      if (event.state === "playing") store.engineActive = true;
      break;
    }
    case "position": {
      if (store.phase === "mixing" && typeof event.progress === "number") {
        store.transitionProgress = event.progress;
      }
      break;
    }
    case "transitionStarted": {
      store.phase = "mixing";
      store.transitionProgress = event.progress ?? 0;
      const status = useStatusStore();
      const outgoing = status.currentTrack;
      if (outgoing) recordPlayed(outgoing);
      break;
    }
    case "transitionCompleted": {
      const status = useStatusStore();
      const upcoming = store.upcoming;
      const track = event.track ?? upcoming?.track;
      if (track) {
        const outgoing = status.currentTrack;
        if (outgoing && outgoing.id !== track.id) {
          pushAutoDjTransitionHistory(outgoing.id, track.id);
        }
        const source = upcoming?.source ?? status.currentSource ?? "";
        const analysis = upcoming?.analysis ?? null;
        const index = upcoming?.queueIndex ?? status.playIndex;
        adoptTrack(
          track,
          index,
          source,
          analysis,
          event.positionMs ?? 0,
          event.detail ?? upcoming?.detail ?? null,
        );
      }
      store.clearRuntime();
      scheduleDebounced();
      break;
    }
    case "ended": {
      void handleEnded();
      break;
    }
    case "sourceError": {
      void handleSourceError();
      break;
    }
    case "outputFailed": {
      void fallbackDisable();
      break;
    }
    case "seeked": {
      store.upcoming = null;
      store.phase = "idle";
      store.transitionProgress = 0;
      scheduleDebounced();
      break;
    }
    case "disabled": {
      const status = useStatusStore();
      const media = useMediaStore();
      store.enabled = false;
      store.engineActive = false;
      store.clearRuntime();
      clearAutoDjTransitionHistory();
      if (event.track) {
        const index = queue.findTrackIndex(event.track.id);
        if (index >= 0) status.playIndex = index;
        const detail = event.detail ?? null;
        media.setTrack(toRaw(event.track), detail ?? undefined);
        media.setPlaybackContext(queue.getQueueItem(status.playIndex)?.context);
        lyricLoader.beginLoad();
        void lyricLoader.loadForTrack(detail);
        void coverLoader.loadCoverForTrack(event.track);
        if (event.source) status.currentSource = event.source;
        if (typeof event.positionMs === "number") {
          status.position = event.positionMs;
          playback.setCurrentTime(event.positionMs, { force: true });
        }
      }
      break;
    }
  }
};

const disableRuntime = async (): Promise<void> => {
  const store = useAutoDjStore();
  const status = useStatusStore();
  const media = useMediaStore();
  const wasEngineActive = store.engineActive;
  store.enabled = false;
  store.engineActive = false;
  store.phase = "idle";
  store.upcoming = null;
  clearAutoDjTransitionHistory();
  ++scheduleToken;
  if (rescheduleTimer) {
    clearTimeout(rescheduleTimer);
    rescheduleTimer = null;
  }
  if (wasEngineActive) {
    const result = await window.api.autoDj.disable();
    if (result.success && result.data?.handoff) {
      const handoff = result.data.handoff;
      if (handoff.track) {
        const index = queue.findTrackIndex(handoff.track.id);
        if (index >= 0) status.playIndex = index;
        const detail = handoff.detail ?? null;
        media.setTrack(toRaw(handoff.track), detail ?? undefined);
        media.setPlaybackContext(queue.getQueueItem(status.playIndex)?.context);
        lyricLoader.beginLoad();
        void lyricLoader.loadForTrack(detail);
        void coverLoader.loadCoverForTrack(handoff.track);
        status.currentSource = handoff.source;
        status.position = handoff.positionMs;
        playback.setCurrentTime(handoff.positionMs, { force: true });
        if (handoff.isPlaying) {
          status.state = "playing";
          playback.setPlaying(true);
        } else {
          status.state = "paused";
          playback.setPlaying(false);
        }
      }
    }
  } else {
    await window.api.autoDj.setArmed(false);
  }
  store.clearRuntime();
};

/**
 * 开关 Auto DJ：开启时把当前播放交接给原生双 deck 引擎，关闭时无缝交回普通播放器
 * @param enabled - 是否开启
 */
export const setEnabled = async (enabled: boolean): Promise<void> => {
  const store = useAutoDjStore();
  if (enabled) {
    if (store.enabled && store.engineActive) return;
  } else if (!store.enabled && !store.engineActive) {
    return;
  }
  if (!enabled) {
    if (store.enabled || store.engineActive) await disableRuntime();
    return;
  }
  const status = useStatusStore();
  const media = useMediaStore();
  store.enabled = true;
  store.error = null;
  await window.api.autoDj.setArmed(true);
  const track = media.track ?? status.currentTrack;
  const source = status.currentSource;
  if (!track || !source || status.state === "idle") {
    scheduleDebounced();
    return;
  }
  const result = await window.api.autoDj.enable({
    source,
    track: toRaw(track),
    trackId: track.id,
    positionMs: status.position,
    durationMs: status.duration || track.duration || 0,
    playing: status.isPlaying,
    volume: status.volume,
    gain: 1,
  });
  if (!result.success) {
    store.error = result.error ?? "ENABLE_FAILED";
    store.enabled = false;
    store.engineActive = false;
    await window.api.autoDj.setArmed(false);
    // 主进程在失败时尝试恢复普通播放，这里同步本地状态
    status.state = status.isPlaying ? "playing" : status.state;
    return;
  }
  store.engineActive = true;
  store.phase = "preparing";
  scheduleDebounced();
};

export const toggleAutoDj = async (): Promise<void> => {
  await setEnabled(!useAutoDjStore().enabled);
};

export const initAutoDjController = async (): Promise<void> => {
  if (initialized) return;
  initialized = true;
  const store = useAutoDjStore();
  const status = useStatusStore();
  const media = useMediaStore();
  stopEventSubscription = window.api.autoDj.onEvent(handleAutoDjEvent);

  const stopSettingsWatch = watch(
    [
      () => store.mode,
      () => store.transitionBars,
      () => store.beatMatching,
      () => store.harmonicMixing,
    ],
    () => {
      if (!store.enabled || !store.engineActive) return;
      if (store.phase === "mixing") return;
      scheduleDebounced();
    },
  );

  const stopTrackWatch = watch(
    [
      () => media.track?.id,
      () => status.currentSource,
      () => status.playIndex,
      () => queue.queueEntries.value,
    ],
    () => {
      if (!store.enabled) return;
      if (status.currentSource && status.state !== "idle" && !store.engineActive) {
        store.engineActive = true;
      }
      if (store.engineActive) scheduleDebounced();
    },
    { flush: "post" },
  );
  stopWatchers = [stopSettingsWatch, stopTrackWatch];

  if (store.enabled) {
    await window.api.autoDj.setArmed(true);
    if (status.currentTrack && status.currentSource && status.state !== "idle") {
      store.engineActive = true;
      scheduleDebounced();
    }
  }
};

export const disposeAutoDjController = (): void => {
  initialized = false;
  stopEventSubscription?.();
  stopEventSubscription = null;
  for (const stop of stopWatchers) stop();
  stopWatchers = [];
  if (rescheduleTimer) {
    clearTimeout(rescheduleTimer);
    rescheduleTimer = null;
  }
  clearAnalysisMemoryCache();
  recentTrackIds.length = 0;
  recentArtists.length = 0;
  recentGenres.length = 0;
  playCounts.clear();
  void window.api.autoDj.setArmed(false);
};

export const isAutoDjEngineActive = (): boolean => useAutoDjStore().engineActive;

export const isAutoDjToggled = (): boolean => useAutoDjStore().enabled;

export const handleAutoDjTrackEnded = (): boolean => {
  const store = useAutoDjStore();
  if (!store.enabled || !store.engineActive) return false;
  void handleEnded();
  return true;
};

export const getAutoDjFingerprint = buildAnalysisFingerprint;
