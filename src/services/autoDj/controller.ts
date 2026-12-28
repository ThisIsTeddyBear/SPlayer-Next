import type { Track, TrackDetail } from "@shared/types/player";
import type {
  AutoDjCandidate,
  AutoDjEvent,
  AutoDjRankingContext,
  AutoDjTransitionPlan,
  AutoDjUpcomingState,
  AutoDjRankedCandidate,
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
  fetchSummariesForTracks,
  getCachedTrackAnalysis,
  getRememberedSummary,
  hashString,
  summaryFromAnalysis,
} from "./analysis";
import { clearAutoDjTransitionHistory, pushAutoDjTransitionHistory } from "./history";

const MAX_SHORTLIST_ANALYSES = 6;
const MAX_SELECTION_ATTEMPTS = 5;
const MAX_ANALYSIS_WAIT_MS = 4_000;
const MIN_ANALYSIS_WAIT_MS = 400;
const CACHED_SHORTLIST_WAIT_MS = 1_200;
const MIX_START_SAFETY_MS = 15_000;
const WARMUP_DELAY_MS = 500;
const MAX_WARMUP_ATTEMPTS = 5_000;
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
let scheduleAbort: AbortController | null = null;
let warmToken = 0;
let warmRunning = false;
let warmCursor = 0;
const warmAttempted = new Set<string>();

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

const recordSessionTrack = (track: Track): void => {
  const store = useAutoDjStore();
  if (store.session.at(-1)?.id === track.id) return;
  store.session = [...store.session.slice(-499), toRaw(track)];
};

/** 从未分析候选池中按“就近 + 全队列等距抽样”挑选短期分析名单 */
const pickAnalysisShortlist = (
  candidates: readonly AutoDjCandidate[],
  limit: number,
): AutoDjCandidate[] => {
  if (candidates.length <= limit) return [...candidates];
  const picked: AutoDjCandidate[] = [];
  const pickedIds = new Set<string>();
  const add = (candidate: AutoDjCandidate | undefined): void => {
    if (!candidate || pickedIds.has(candidate.track.id) || picked.length >= limit) return;
    pickedIds.add(candidate.track.id);
    picked.push(candidate);
  };
  const nearCount = Math.ceil(limit / 2);
  for (let i = 0; i < Math.min(nearCount, candidates.length); i++) {
    add(candidates[i]);
  }
  const strideCount = limit - picked.length;
  if (strideCount > 0) {
    for (let i = 0; i < strideCount; i++) {
      const position = Math.floor(((i + 0.5) * candidates.length) / strideCount);
      add(candidates[Math.min(position, candidates.length - 1)]);
    }
  }
  return picked;
};

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const waitForBudget = async (
  promises: Promise<unknown>[],
  budgetMs: number,
  signal: AbortSignal,
): Promise<void> => {
  if (promises.length === 0 || signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, budgetMs));
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
};

const abortActiveSchedule = (): void => {
  scheduleAbort?.abort();
  scheduleAbort = null;
};

const pickNextBackgroundTrack = (): Track | null => {
  const entries = queue.queueEntries.value;
  if (entries.length <= 1) return null;
  const status = useStatusStore();
  const currentId = status.currentTrack?.id;
  const total = entries.length;
  while (warmCursor < total) {
    const index = warmCursor++;
    const track = entries[index]?.track;
    if (!track || track.id === currentId || track.source !== "local") continue;
    if (getRememberedSummary(track)) continue;
    const fingerprint = buildAnalysisFingerprint(track);
    if (warmAttempted.has(fingerprint)) continue;
    warmAttempted.add(fingerprint);
    while (warmAttempted.size > MAX_WARMUP_ATTEMPTS) {
      const oldest = warmAttempted.values().next().value;
      if (oldest === undefined) break;
      warmAttempted.delete(oldest);
    }
    return track;
  }
  return null;
};

const stopBackgroundWarmup = (): void => {
  ++warmToken;
  warmCursor = 0;
  warmRunning = false;
};

/** 在当前曲目播放期间以低优先级持续预热本地队列分析缓存 */
const ensureBackgroundWarmup = (): void => {
  const store = useAutoDjStore();
  if (warmRunning || !store.enabled || !store.engineActive) return;
  warmRunning = true;
  const token = ++warmToken;
  const status = useStatusStore();
  void (async () => {
    try {
      while (token === warmToken && store.enabled && store.engineActive) {
        if (
          !status.isPlaying ||
          status.trackLoading ||
          !status.currentSource ||
          store.phase === "mixing" ||
          store.phase === "preparing"
        ) {
          await delay(status.isPlaying ? 300 : 500);
          continue;
        }
        const track = pickNextBackgroundTrack();
        if (!track) break;
        try {
          const resolved = await resolveTrackSource(track, {
            silent: true,
            streamingPlaySessionId: crypto.randomUUID(),
          });
          if (token !== warmToken) break;
          if (resolved?.source) await analyzeTrackForAutoDj(track, resolved.source);
        } catch {
          // 单个失败曲目跳过，继续预热队列其余部分
        }
        await delay(WARMUP_DELAY_MS);
      }
    } finally {
      if (warmToken === token) warmRunning = false;
    }
  })();
};

const analyzeCandidate = async (
  candidate: AutoDjCandidate,
  sourceCache: Map<string, string>,
  token: number,
): Promise<AutoDjCandidate | null> => {
  if (token !== scheduleToken) return null;
  const cached = await getCachedTrackAnalysis(candidate.track);
  if (token !== scheduleToken) return null;
  if (cached) {
    return {
      ...candidate,
      analysis: cached,
      summary: getRememberedSummary(candidate.track) ?? candidate.summary ?? null,
    };
  }
  try {
    const resolved = await resolveTrackSource(candidate.track, {
      silent: true,
      streamingPlaySessionId: crypto.randomUUID(),
    });
    if (token !== scheduleToken) return null;
    if (!resolved?.source) {
      return {
        ...candidate,
        analysis: null,
        summary: getRememberedSummary(candidate.track) ?? null,
      };
    }
    sourceCache.set(candidate.track.id, resolved.source);
    const analysis = await analyzeTrackForAutoDj(candidate.track, resolved.source);
    if (token !== scheduleToken) return null;
    return {
      ...candidate,
      analysis,
      summary:
        getRememberedSummary(candidate.track) ??
        candidate.summary ??
        (analysis ? summaryFromAnalysis(analysis) : null),
    };
  } catch {
    return { ...candidate, analysis: null, summary: getRememberedSummary(candidate.track) ?? null };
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
  abortActiveSchedule();
  const abort = new AbortController();
  scheduleAbort = abort;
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
  recordSessionTrack(currentTrack);
  await window.api.autoDj.cancelTransition();
  try {
    await window.api.autoDj.cancelPendingAnalyses();
  } catch {
    // 主进程分析队列不可用时继续走降级路径
  }
  if (token !== scheduleToken) return;
  store.upcoming = null;
  store.phase = "preparing";
  const [currentAnalysis] = await Promise.all([
    analyzeTrackForAutoDj(currentTrack, currentSource),
    fetchSummariesForTracks(queue.queue.value),
  ]);
  if (token !== scheduleToken) return;
  store.currentAnalysis = currentAnalysis;

  const entries = queue.queueEntries.value;
  const currentIndex = status.playIndex;
  const seen = new Set<string>([currentTrack.id]);
  const cachedCandidates: AutoDjCandidate[] = [];
  const uncachedCandidates: AutoDjCandidate[] = [];
  const lockedId = store.lockedId;
  let locked: AutoDjCandidate | undefined;
  for (let offset = 1; offset < entries.length; offset++) {
    const queueIndex = (currentIndex + offset) % entries.length;
    const track = entries[queueIndex].track;
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    const summary = getRememberedSummary(track);
    const candidate = { track, queueIndex, summary, analysis: null };
    if (track.id === lockedId) locked = candidate;
    if (summary) cachedCandidates.push(candidate);
    else uncachedCandidates.push(candidate);
  }
  if (!locked) store.lockedId = "";
  const shortlist = pickAnalysisShortlist(uncachedCandidates, MAX_SHORTLIST_ANALYSES);
  if (locked && !locked.summary) {
    const index = shortlist.indexOf(locked);
    if (index >= 0) shortlist.splice(index, 1);
    shortlist.unshift(locked);
    shortlist.length = Math.min(shortlist.length, MAX_SHORTLIST_ANALYSES);
  }
  const sourceCache = new Map<string, string>();
  const shortlistResults = new Map<string, AutoDjCandidate>();
  const shortlistPromises = shortlist.map((candidate) =>
    analyzeCandidate(candidate, sourceCache, token)
      .then((result) => {
        if (result && token === scheduleToken) {
          shortlistResults.set(result.track.id, result);
        }
      })
      .catch(() => {}),
  );
  if (shortlistPromises.length > 0) {
    const durationMs = status.duration || currentTrack.duration || currentAnalysis?.durationMs || 0;
    const remainingMs =
      durationMs > 0 ? Math.max(0, durationMs - (status.position || 0)) : MAX_ANALYSIS_WAIT_MS;
    const waitBudget = Math.max(
      MIN_ANALYSIS_WAIT_MS,
      Math.min(MAX_ANALYSIS_WAIT_MS, remainingMs - MIX_START_SAFETY_MS),
    );
    const budget =
      cachedCandidates.length > 0 ? Math.min(waitBudget, CACHED_SHORTLIST_WAIT_MS) : waitBudget;
    await waitForBudget(shortlistPromises, budget, abort.signal);
  }
  if (token !== scheduleToken) return;

  const evaluated = [...cachedCandidates, ...shortlistResults.values()];
  if (locked && !locked.summary && !shortlistResults.has(lockedId)) evaluated.push(locked);
  if (evaluated.length < MAX_SELECTION_ATTEMPTS) {
    for (const candidate of uncachedCandidates) {
      if (!evaluated.some((item) => item.track.id === candidate.track.id))
        evaluated.push(candidate);
      if (evaluated.length >= MAX_SELECTION_ATTEMPTS) break;
    }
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
    energyDirection: store.energyDirection,
    harmonicMixing: store.harmonicMixing,
    beatMatching: store.beatMatching,
    recentTrackIds: [...recentTrackIds],
    recentArtists: [...recentArtists],
    recentGenres: [...recentGenres],
    seed,
    playCounts: Object.fromEntries(playCounts),
  };
  const ranked: AutoDjRankedCandidate[] = rankCandidates(context, evaluated);
  if (locked) {
    const index = ranked.findIndex((item) => item.track.id === lockedId);
    if (index > 0) ranked.unshift(...ranked.splice(index, 1));
  }
  if (ranked.length === 0) {
    store.upcoming = null;
    store.phase = "idle";
    return;
  }

  let attempts = 0;
  for (const item of ranked) {
    if (token !== scheduleToken) return;
    if (attempts >= MAX_SELECTION_ATTEMPTS) break;
    attempts++;
    let analysis: TrackAnalysis | null = item.analysis;
    if (!analysis) {
      analysis = await getCachedTrackAnalysis(item.track);
      if (token !== scheduleToken) return;
    }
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
    if (token !== scheduleToken) return;
    if (!source) continue;
    const engineStatus = await window.api.autoDj.getStatus();
    if (token !== scheduleToken) return;
    if (!engineStatus.success || !engineStatus.data) {
      store.phase = "idle";
      return;
    }
    if (engineStatus.data.phase === "mixing") return;
    const outgoingDeck = engineStatus.data.activeDeck;
    const profile = getModeProfile(store.mode);
    const currentDurationMs =
      engineStatus.data.durationMs ||
      status.duration ||
      currentTrack.duration ||
      currentAnalysis?.durationMs ||
      0;
    const summary = getRememberedSummary(item.track);
    const nextDurationMs = item.track.duration || analysis?.durationMs || summary?.durationMs || 0;

    const input = {
      currentAnalysis,
      nextAnalysis: analysis,
      currentDurationMs,
      currentPositionMs: engineStatus.data.positionMs,
      nextDurationMs,
      settings: store.settings,
      profile,
      outgoingDeck,
      incomingDeck: outgoingDeck === "a" ? "b" : "a",
    } as const;
    const basePlan = planTransition(input);
    const fallbackOrder: TransitionKind[] = ["beatmatched", "crossfade", "gapless"];
    const startIndex = Math.max(0, fallbackOrder.indexOf(basePlan.kind));
    const kinds: TransitionKind[] = fallbackOrder.slice(startIndex);

    store.phase = "preparing";
    for (const kind of kinds) {
      if (token !== scheduleToken) return;
      const plan =
        kind === basePlan.kind ? basePlan : planTransition({ ...input, forceKind: kind });
      try {
        const prepared = await window.api.autoDj.prepareNext({
          source,
          track: toRaw(item.track),
          trackId: item.track.id,
          startMs: plan.incomingStartMs,
          gain: plan.loudnessGainIncoming,
          tempo: plan.incomingTempoRatio,
        });
        if (token !== scheduleToken) return;
        if (!prepared.success || !prepared.data) break;
        const finalPlan: AutoDjTransitionPlan = {
          ...plan,
          outgoingDeck,
          incomingDeck: prepared.data.deck,
        };
        const result = await window.api.autoDj.scheduleTransition({
          ...finalPlan,
          outgoingTrackId: currentTrack.id,
          incomingTrackId: item.track.id,
        });
        if (token !== scheduleToken) return;
        if (!result.success) continue;
        const upcoming: AutoDjUpcomingState = {
          compatibility: currentAnalysis && (analysis || summary) ? item.breakdown : null,
          track: item.track,
          queueIndex: item.queueIndex,
          analysis,
          plan: finalPlan,
          source,
        };
        if (store.lockedId && store.lockedId !== item.track.id) {
          store.lockedId = "";
          store.error = "LOCKED_TRACK_UNAVAILABLE";
        }
        store.upcoming = upcoming;
        store.phase = "armed";
        return;
      } catch (error) {
        console.warn("[autoDj] schedule transition attempt failed", error);
        break;
      }
    }
  }
  store.error = "NO_PLAYABLE_CANDIDATE";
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
    } else {
      const store = useAutoDjStore();
      if (store.enabled && store.engineActive && store.phase !== "mixing") {
        ensureBackgroundWarmup();
      }
    }
  }
};

const scheduleDebounced = (): void => {
  abortActiveSchedule();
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
      ++scheduleToken;
      abortActiveSchedule();
      break;
    }
    case "transitionCompleted": {
      const status = useStatusStore();
      const upcoming = store.upcoming;
      const track = event.track ?? upcoming?.track;
      if (track) {
        const outgoing = status.currentTrack;
        if (outgoing && outgoing.id !== track.id) {
          recordPlayed(outgoing);
          pushAutoDjTransitionHistory(outgoing.id, track.id);
        }
        store.lockedId = "";
        recordSessionTrack(track);
        if (queue.findTrackIndex(track.id) < 0) {
          store.clearRuntime();
          void handleEnded();
          return;
        }
        const source = event.source ?? upcoming?.source ?? status.currentSource ?? "";
        const analysis = upcoming?.analysis ?? null;
        const index = upcoming?.queueIndex ?? status.playIndex;
        adoptTrack(track, index, source, analysis, event.positionMs ?? 0, event.detail ?? null);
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
      // 本窗口主动关闭时由 IPC 返回值同步，避免重复加载封面与歌词。
      if (!store.enabled && !store.engineActive) break;
      const status = useStatusStore();
      abortActiveSchedule();
      ++scheduleToken;
      store.lockedId = "";
      store.enabled = false;
      store.engineActive = false;
      store.clearRuntime();
      clearAutoDjTransitionHistory();
      stopBackgroundWarmup();
      if (event.track && event.source) {
        if (event.track.id !== status.currentTrack?.id) {
          recordSessionTrack(event.track);
          adoptTrack(
            event.track,
            status.playIndex,
            event.source,
            null,
            event.positionMs,
            event.detail,
          );
        } else {
          status.currentSource = event.source;
          status.position = event.positionMs ?? status.position;
          playback.setCurrentTime(status.position, { force: true });
        }
      }
      break;
    }
  }
};

const disableRuntime = async (): Promise<void> => {
  const store = useAutoDjStore();
  const status = useStatusStore();
  store.lockedId = "";
  const wasEngineActive = store.engineActive;
  store.enabled = false;
  store.engineActive = false;
  store.phase = "idle";
  store.upcoming = null;
  clearAutoDjTransitionHistory();
  stopBackgroundWarmup();
  abortActiveSchedule();
  ++scheduleToken;
  if (rescheduleTimer) {
    clearTimeout(rescheduleTimer);
    rescheduleTimer = null;
  }
  if (wasEngineActive) {
    const result = await window.api.autoDj.disable();
    if (result.success && result.data?.handoff) {
      const handoff = result.data.handoff;
      if (handoff.track && handoff.track.id !== status.currentTrack?.id) {
        recordSessionTrack(handoff.track);
        adoptTrack(
          handoff.track,
          status.playIndex,
          handoff.source,
          null,
          handoff.positionMs,
          handoff.detail,
        );
      }
      status.currentSource = handoff.source;
      status.position = handoff.positionMs;
      status.duration = handoff.durationMs;
      status.state = handoff.isPlaying ? "playing" : "paused";
      playback.setDuration(handoff.durationMs);
      playback.setCurrentTime(handoff.positionMs, { force: true });
      playback.setPlaying(handoff.isPlaying);
    } else if (!result.success) {
      store.error = result.error ?? "DISABLE_FAILED";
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
  store.session = [];
  store.lockedId = "";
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

/**
 * 锁定队列中的下一首，空值恢复自动选择。
 * @param id - 曲目 ID
 */
export const lockNextTrack = (id: string): void => {
  const store = useAutoDjStore();
  if (!store.enabled || store.phase === "mixing") return;
  store.lockedId = id;
  store.error = null;
  if (id && store.upcoming?.track.id === id) return;
  scheduleDebounced();
};

/** 复用已预载的音轨，避免即时混音时重新请求流媒体。 */
export const mixNow = async (): Promise<void> => {
  const store = useAutoDjStore();
  const upcoming = store.upcoming;
  const plan = upcoming?.plan;
  if (
    store.mixPending ||
    !upcoming ||
    !plan ||
    store.phase !== "armed" ||
    !useStatusStore().isPlaying
  ) {
    return;
  }
  store.mixPending = true;
  try {
    const result = await window.api.autoDj.getStatus();
    if (
      store.upcoming !== upcoming ||
      store.phase !== "armed" ||
      !useStatusStore().isPlaying ||
      !result.success ||
      !result.data
    ) {
      return;
    }
    const { phase, activeTrackId, positionMs, durationMs } = result.data;
    if (phase !== "playing" || !activeTrackId) return;
    const remaining = durationMs > 0 ? Math.max(1, durationMs - positionMs) : 4000;
    const immediate: AutoDjTransitionPlan = {
      ...plan,
      kind: plan.kind === "gapless" ? "crossfade" : plan.kind,
      transitionDurationMs: Math.min(remaining, plan.transitionDurationMs || 1500),
      mixStartMs: positionMs,
      phraseAligned: false,
    };
    const scheduled = await window.api.autoDj.scheduleTransition({
      ...immediate,
      outgoingTrackId: activeTrackId,
      incomingTrackId: upcoming.track.id,
    });
    if (store.upcoming !== upcoming) return;
    if (scheduled.success) store.upcoming = { ...upcoming, plan: immediate };
    else store.error = scheduled.error ?? "MIX_FAILED";
  } catch (error) {
    if (store.upcoming === upcoming) {
      store.error = error instanceof Error ? error.message : "MIX_FAILED";
    }
  } finally {
    store.mixPending = false;
  }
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
      () => store.energyDirection,
      () => store.mode,
      () => store.trackLength,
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
    [() => media.track?.id, () => status.currentSource],
    () => {
      if (!store.enabled) return;
      if (status.currentSource && status.state !== "idle" && !store.engineActive) {
        store.engineActive = true;
      }
      if (store.engineActive) {
        // 手动切歌会中止正在进行的过渡，避免状态停留在 mixing 导致后续不再排歌
        if (store.phase === "mixing") {
          store.phase = "idle";
          store.upcoming = null;
          store.transitionProgress = 0;
        }
        scheduleDebounced();
      }
    },
    { flush: "post" },
  );
  const stopQueueWatch = watch(queue.queueEntries, () => {
    warmCursor = 0;
    if (!store.enabled || !store.engineActive || store.phase === "mixing") return;
    scheduleDebounced();
  });
  stopWatchers = [stopSettingsWatch, stopTrackWatch, stopQueueWatch];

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
  ++scheduleToken;
  scheduleQueued = false;
  stopEventSubscription?.();
  stopEventSubscription = null;
  for (const stop of stopWatchers) stop();
  stopWatchers = [];
  if (rescheduleTimer) {
    clearTimeout(rescheduleTimer);
    rescheduleTimer = null;
  }
  stopBackgroundWarmup();
  abortActiveSchedule();
  warmAttempted.clear();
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
