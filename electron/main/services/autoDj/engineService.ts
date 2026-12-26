import type {
  AutoDjDeckLoadPayload,
  AutoDjDisableResult,
  AutoDjEnablePayload,
  AutoDjEngineStatus,
  AutoDjEvent,
  AutoDjHandoff,
  AutoDjPrepareNextRequest,
  AutoDjPrepareNextResult,
  AutoDjTransitionRequest,
  DjDeckId,
} from "@shared/types/autoDj";
import type {
  Artist,
  LoadOptions,
  LoadResult,
  PlayerStatus,
  Track,
  TrackDetail,
} from "@shared/types/player";
import { getCoverCacheDir } from "@main/utils/config";
import { formatArtists, artistNames, parseAlbum, parseArtists } from "@main/utils/metadata";
import { fetchBytes } from "@main/utils/fetchBytes";
import { setTaskbarThumbnailCover } from "@main/services/thumbnail";
import { getMainWindow, setTaskbarProgress } from "@main/window";
import { getThumbar } from "@main/services/thumbar";
import { setTrayPlayState, setTraySongName } from "@main/services/tray";
import { sendToMain } from "@main/utils/broadcast";
import { wsBroadcast } from "@main/server/broadcast";
import { toCacheUrl } from "@main/utils/protocol";
import * as mediaService from "@main/services/media";
import { updatePowerBlocker } from "@main/utils/powerBlocker";
import { playerLog } from "@main/utils/logger";
import { getEngine, getPlayer } from "@main/services/engine";
import { store } from "@main/store";
import {
  beginPlaybackLoad,
  clearPlaybackTimeline,
  getPlaybackGeneration,
  isCurrentPlaybackLoad,
  toEnginePositionMs,
  toDisplayDurationMs,
} from "@main/services/playbackTimeline";

type AudioEngineModule = typeof import("@splayer/audio-engine");
type NativeEngine = InstanceType<AudioEngineModule["AutoDjEngine"]>;

interface DeckMeta {
  track?: Track;
  trackId?: string;
  source: string;
  durationMs: number;
  gain: number;
  tempo: number;
  detail?: TrackDetail;
}

const toTrackDetail = (
  metadata: import("@splayer/audio-engine").JsMusicMetadata,
): TrackDetail => ({
  quality: {
    sampleRate: metadata.originalSampleRate,
    channels: metadata.channels,
    bitsPerSample: metadata.bitsPerSample,
    bitRate: metadata.bitRate,
    codec: metadata.codec,
  },
  embeddedLyric: metadata.embeddedLyric,
  externalLyrics: metadata.externalLyrics.map((lyric) => ({
    format: lyric.format as TrackDetail["externalLyrics"][number]["format"],
    path: lyric.path,
  })),
});

let nativeEngine: NativeEngine | null = null;
let engineGeneration = 0;
let armed = false;
let masterVolume = 1;
let ignoreNativeEvents = false;
const deckMeta: [DeckMeta | null, DeckMeta | null] = [null, null];
let activeSlot = 0;

const fail = (error: unknown) => {
  if (error) playerLog.error("Auto DJ error:", error);
  return { success: false as const, error: error instanceof Error ? error.message : String(error) };
};

const slotOf = (deck: DjDeckId): 0 | 1 => (deck === "a" ? 0 : 1);
const deckOf = (slot: number): DjDeckId => (slot === 0 ? "a" : "b");

/** 分轨内的时间由原生引擎维护，只有解码器使用整轨偏移。 */
const cueOptions = (track?: Partial<Track> | null) => ({
  cueStartMs: track?.cueStartMs,
  cueEndMs: track?.cueEndMs,
});

const slotLoadSeq: [number, number] = [0, 0];

const bumpSlotLoad = (slot: 0 | 1): number => {
  slotLoadSeq[slot] += 1;
  return slotLoadSeq[slot];
};

const invalidateSlots = (): void => {
  bumpSlotLoad(0);
  bumpSlotLoad(1);
};

/** 取消并卸载指定 deck，同时让该 deck 先前挂起的异步加载失效 */
const clearSlot = (deck: DjDeckId): void => {
  const slot = slotOf(deck);
  bumpSlotLoad(slot);
  nativeEngine?.unloadDeck(deck);
  deckMeta[slot] = null;
};

const mapNativeEvent = (raw: import("@splayer/audio-engine").JsAutoDjEvent): AutoDjEvent => {
  const activeSlotIndex = raw.activeDeck === "b" ? 1 : 0;
  if (raw.activeDeck) activeSlot = activeSlotIndex;
  return {
    type: raw.type as AutoDjEvent["type"],
    state: raw.state as AutoDjEvent["state"],
    activeDeck: raw.activeDeck as DjDeckId | undefined,
    phase: raw.phase as AutoDjEvent["phase"],
    positionMs: raw.positionMs,
    durationMs: raw.durationMs,
    progress: raw.progress,
    transitionKind: raw.transitionKind,
    trackId: raw.trackId,
    outgoingTrackId: raw.outgoingTrackId,
    incomingTrackId: raw.incomingTrackId,
  };
};

const applyDeckMedia = (meta: DeckMeta | null, playing: boolean): void => {
  const track = meta?.track;
  if (!track) return;
  const artists = track.artists ?? [];
  const artistText = formatArtists(artists);
  const header = artistText ? `${track.title} - ${artistText}` : track.title;
  const durationMs = meta.durationMs || track.duration || 0;
  const remoteCover = track.coverOriginal ?? track.cover;
  const coverUrl = remoteCover && /^https?:\/\//i.test(remoteCover) ? remoteCover : undefined;
  mediaService.setMetadata({
    title: track.title,
    artists: artistNames(artists),
    album: track.album?.name ?? "",
    coverData: undefined,
    coverUrl,
    durationMs,
  });
  mediaService.setPlayState({ status: playing ? "Playing" : "Paused" });
  getMainWindow()?.setTitle(header);
  setTraySongName(header);
  setTrayPlayState(playing ? "playing" : "paused");
  if (coverUrl) {
    const generation = getPlaybackGeneration();
    void fetchBytes(coverUrl).then((buffer) => {
      if (!buffer || !isCurrentPlaybackLoad(generation)) return;
      mediaService.setMetadata({
        title: track.title,
        artists: artistNames(artists),
        album: track.album?.name ?? "",
        coverData: buffer,
        coverUrl,
        durationMs,
      });
      setTaskbarThumbnailCover(buffer);
    });
  }
};

const broadcastStatus = (state: PlayerStatus["state"], positionMs?: number, durationMs?: number) => {
  const status = getStatusData();
  const event = {
    type: "status",
    data: {
      state,
      position: positionMs ?? status.positionMs,
      duration: durationMs ?? status.durationMs,
      volume: masterVolume,
      speed: 1,
      isFinished: false,
      bitPerfectActive: false,
    },
  };
  sendToMain("player:event", event);
  wsBroadcast(event);
};

const handleNativeEvent = (raw: import("@splayer/audio-engine").JsAutoDjEvent): void => {
  if (ignoreNativeEvents) return;
  if (raw.type === "position") {
    const position = raw.positionMs ?? 0;
    const duration = raw.durationMs ?? 0;
    if (getMainWindow()?.isVisible()) {
      sendToMain("player:event", { type: "position", data: { position, duration } });
      if (raw.phase === "mixing") {
        sendToMain("autoDj:event", { type: "position", progress: raw.progress });
      }
    }
    wsBroadcast({ type: "position", data: { position, duration } });
    mediaService.setTimeline({ currentMs: position, totalMs: duration });
    if (store.get("system.taskbarProgress") && duration > 0) {
      setTaskbarProgress(position / duration, false);
    }
    return;
  }
  const event = mapNativeEvent(raw);
  if (event.type === "stateChanged") {
    const state = (event.state ?? "paused") as PlayerStatus["state"];
    mediaService.setPlayState({ status: state === "playing" ? "Playing" : "Paused" });
    getThumbar()?.updateThumbar(state === "playing");
    setTrayPlayState(state === "playing" ? "playing" : "paused");
    updatePowerBlocker(state === "playing" || state === "loading");
    broadcastStatus(state);
    sendToMain("autoDj:event", event);
    return;
  }
  if (event.type === "transitionCompleted") {
    const slot = event.activeDeck === "b" ? 1 : 0;
    activeSlot = slot;
    const meta = deckMeta[slot];
    if (!meta || meta.trackId !== event.trackId) return;
    beginPlaybackLoad(meta.track);
    event.source = meta.source;
    event.track = meta.track;
    event.detail = meta.detail;
    deckMeta[1 - slot] = null;
    applyDeckMedia(meta, true);
  }
  if (event.type === "ended") {
    mediaService.setPlayState({ status: "Paused" });
    setTaskbarProgress(-1);
    setTrayPlayState("paused");
  }
  sendToMain("autoDj:event", event);
};

const ensureNativeEngine = (): NativeEngine => {
  if (nativeEngine) return nativeEngine;
  const mod = getEngine();
  const engine = new mod.AutoDjEngine();
  engine.setCoverCacheDir(getCoverCacheDir());
  const outputDevice = store.get("player.outputDevice");
  if (typeof outputDevice === "string" && outputDevice) engine.setOutputDevice(outputDevice);
  engine.setMasterVolume(masterVolume);
  const generation = ++engineGeneration;
  engine.onEvent((event) => {
    if (nativeEngine && engineGeneration === generation) handleNativeEvent(event);
  });
  nativeEngine = engine;
  return engine;
};

const getStatusData = (): {
  state: PlayerStatus["state"];
  positionMs: number;
  durationMs: number;
} => {
  if (!nativeEngine) return { state: "idle", positionMs: 0, durationMs: 0 };
  const status = nativeEngine.getStatus();
  return {
    state: status.state as PlayerStatus["state"],
    positionMs: status.positionMs,
    durationMs: status.durationMs,
  };
};

const mapEngineStatus = (
  raw: import("@splayer/audio-engine").JsDjEngineStatus,
): AutoDjEngineStatus => ({
  state: raw.state as AutoDjEngineStatus["state"],
  activeDeck: raw.activeDeck as DjDeckId,
  phase: raw.phase as AutoDjEngineStatus["phase"],
  positionMs: raw.positionMs,
  durationMs: raw.durationMs,
  transitionProgress: raw.transitionProgress,
  transitionKind: raw.transitionKind,
  deckA: {
    loaded: raw.deckA.loaded,
    source: raw.deckA.source,
    trackId: raw.deckA.trackId,
    positionMs: raw.deckA.positionMs,
    durationMs: raw.deckA.durationMs,
    gain: raw.deckA.gain,
    tempo: raw.deckA.tempo,
  },
  deckB: {
    loaded: raw.deckB.loaded,
    source: raw.deckB.source,
    trackId: raw.deckB.trackId,
    positionMs: raw.deckB.positionMs,
    durationMs: raw.deckB.durationMs,
    gain: raw.deckB.gain,
    tempo: raw.deckB.tempo,
  },
  activeTrackId: raw.activeTrackId,
});

export const isArmed = (): boolean => armed;

export const setArmed = (value: boolean): void => {
  armed = value;
};

export const isEngineActive = (): boolean => nativeEngine !== null;

export const enable = async (
  payload: AutoDjEnablePayload,
): Promise<
  | { success: true; data: AutoDjEngineStatus }
  | { success: false; error: string }
> => {
  armed = true;
  try {
    invalidateSlots();
    const enableSeq = bumpSlotLoad(0);
    const existing = getPlayer();
    try {
      existing.stop();
    } catch {}
    clearPlaybackTimeline();
    const engine = ensureNativeEngine();
    masterVolume = Math.max(0, Math.min(1, payload.volume ?? 1));
    engine.setMasterVolume(masterVolume);
    mediaService.setVolume(masterVolume);
    const slot = 0;
    const meta: DeckMeta = {
      track: payload.track,
      trackId: payload.trackId ?? payload.track?.id,
      source: payload.source,
      durationMs: payload.durationMs ?? payload.track?.duration ?? 0,
      gain: payload.gain ?? 1,
      tempo: 1,
    };
    const metadata = await engine.loadDeck("a", payload.source, {
      ...cueOptions(payload.track),
      startMs: payload.positionMs ?? 0,
      gain: meta.gain,
      tempo: 1,
      trackId: meta.trackId,
      activate: true,
      coverCacheDir: getCoverCacheDir(),
    });
    if (slotLoadSeq[0] !== enableSeq) {
      return fail("LOAD_SUPERSEDED");
    }
    deckMeta[slot] = {
      ...meta,
      durationMs: Math.round(metadata.duration * 1000) || meta.durationMs,
      detail: toTrackDetail(metadata),
    };
    deckMeta[1] = null;
    activeSlot = 0;
    beginPlaybackLoad(payload.track ?? null);
    if (payload.playing !== false) {
      await engine.play();
    } else {
      engine.pause();
    }
    applyDeckMedia(deckMeta[slot], payload.playing !== false);
    const status = mapEngineStatus(engine.getStatus());
    broadcastStatus(payload.playing !== false ? "playing" : "paused", payload.positionMs ?? 0);
    return { success: true, data: status };
  } catch (error) {
    armed = false;
    invalidateSlots();
    if (nativeEngine) {
      try {
        nativeEngine.stop();
        nativeEngine.dispose();
      } catch {}
      nativeEngine = null;
    }
    deckMeta[0] = null;
    deckMeta[1] = null;
    try {
      const player = getPlayer();
      beginPlaybackLoad(payload.track);
      await player.load(payload.source, false);
      const target = toEnginePositionMs(payload.positionMs ?? 0);
      if (target > 0) await player.seek(target / 1000);
      if (payload.playing !== false) await player.play();
    } catch (restoreError) {
      playerLog.warn("Auto DJ enable failed and normal playback restore failed:", restoreError);
    }
    return fail(error);
  }
};

export const disable = async (): Promise<
  | { success: true; data: AutoDjDisableResult }
  | { success: false; error: string }
> => {
  armed = false;
  invalidateSlots();
  if (!nativeEngine) {
    deckMeta[0] = null;
    deckMeta[1] = null;
    return { success: true, data: { handoff: null } };
  }
  const engine = nativeEngine;
  ignoreNativeEvents = true;
  try {
    let handoff: AutoDjHandoff | null = null;
    const rawHandoff = engine.getActiveHandoff();
    if (rawHandoff) {
      const meta = deckMeta[slotOf(rawHandoff.deck as DjDeckId)];
      handoff = {
        deck: rawHandoff.deck as DjDeckId,
        source: rawHandoff.source,
        positionMs: rawHandoff.positionMs,
        durationMs: rawHandoff.durationMs,
        isPlaying: rawHandoff.isPlaying,
        trackId: rawHandoff.trackId,
        track: meta?.track,
        detail: meta?.detail,
      };
    }
    engine.stop();
    engine.dispose();
    nativeEngine = null;
    deckMeta[0] = null;
    deckMeta[1] = null;
    if (handoff) {
      const metaTrack = handoff.track;
      beginPlaybackLoad(metaTrack ?? null);
      const player = getPlayer();
      const metadata = await player.load(handoff.source, false);
      const target = toEnginePositionMs(handoff.positionMs);
      if (target > 0) await player.seek(target / 1000);
      if (handoff.isPlaying) await player.play();
      if (metaTrack) {
        applyDeckMedia(
          {
            track: metaTrack,
            trackId: metaTrack.id,
            source: handoff.source,
            durationMs: toDisplayDurationMs(Math.round(metadata.duration * 1000)) || handoff.durationMs,
            gain: 1,
            tempo: 1,
            detail: handoff.detail ?? toTrackDetail(metadata),
          },
          handoff.isPlaying,
        );
      }
    }
    sendToMain("autoDj:event", {
      type: "disabled",
      track: handoff?.track,
      detail: handoff?.detail,
      source: handoff?.source,
      positionMs: handoff?.positionMs,
      activeDeck: handoff?.deck,
    } satisfies AutoDjEvent);
    return { success: true, data: { handoff } };
  } catch (error) {
    engine.stop();
    engine.dispose();
    nativeEngine = null;
    return fail(error);
  } finally {
    ignoreNativeEvents = false;
  }
};

export const loadDeck = async (
  payload: AutoDjDeckLoadPayload,
): Promise<{ success: true } | { success: false; error: string }> => {
  try {
    const engine = ensureNativeEngine();
    const slot = slotOf(payload.deck);
    const seq = bumpSlotLoad(slot);
    const metadata = await engine.loadDeck(payload.deck, payload.source, {
      ...cueOptions(payload.track),
      startMs: payload.startMs ?? 0,
      gain: payload.gain ?? 1,
      tempo: payload.tempo ?? 1,
      trackId: payload.trackId ?? payload.track?.id,
      activate: payload.activate ?? false,
      coverCacheDir: getCoverCacheDir(),
    });
    if (slotLoadSeq[slot] !== seq) {
      return fail("LOAD_SUPERSEDED");
    }
    const durationMs = Math.round(metadata.duration * 1000) || payload.track?.duration || 0;
    deckMeta[slot] = {
      track: payload.track,
      trackId: payload.trackId ?? payload.track?.id,
      source: payload.source,
      durationMs,
      gain: payload.gain ?? 1,
      tempo: payload.tempo ?? 1,
      detail: toTrackDetail(metadata),
    };
    return { success: true };
  } catch (error) {
    return fail(error);
  }
};

export const prepareNext = async (
  payload: AutoDjPrepareNextRequest,
): Promise<
  { success: true; data: AutoDjPrepareNextResult } | { success: false; error: string }
> => {
  let nextDeck: DjDeckId | null = null;
  let nextSeq = 0;
  try {
    const engine = nativeEngine;
    if (!engine) return fail("Auto DJ engine is not active");
    const status = engine.getStatus();
    if (status.phase === "mixing") return fail("MIX_IN_PROGRESS");
    nextDeck = status.activeDeck === "a" ? "b" : "a";
    const slot = slotOf(nextDeck);
    nextSeq = bumpSlotLoad(slot);
    const metadata = await engine.loadDeck(nextDeck, payload.source, {
      ...cueOptions(payload.track),
      startMs: payload.startMs,
      gain: payload.gain,
      tempo: payload.tempo,
      trackId: payload.trackId ?? payload.track?.id,
      activate: false,
      coverCacheDir: getCoverCacheDir(),
    });
    if (slotLoadSeq[slot] !== nextSeq) {
      return fail("LOAD_SUPERSEDED");
    }
    const detail = toTrackDetail(metadata);
    deckMeta[slot] = {
      track: payload.track,
      trackId: payload.trackId ?? payload.track?.id,
      source: payload.source,
      durationMs: Math.round(metadata.duration * 1000) || payload.track?.duration || 0,
      gain: payload.gain,
      tempo: payload.tempo,
      detail,
    };
    return { success: true, data: { deck: nextDeck } };
  } catch (error) {
    if (nextDeck && nativeEngine && slotLoadSeq[slotOf(nextDeck)] === nextSeq) {
      clearSlot(nextDeck);
    }
    return fail(error);
  }
};

export const scheduleTransition = (
  plan: AutoDjTransitionRequest,
): { success: true } | { success: false; error: string } => {
  if (!nativeEngine) return fail("Auto DJ engine is not active");
  try {
    const status = nativeEngine.getStatus();
    if (
      status.phase === "mixing" ||
      status.activeDeck !== plan.outgoingDeck ||
      deckMeta[slotOf(plan.outgoingDeck)]?.trackId !== plan.outgoingTrackId ||
      deckMeta[slotOf(plan.incomingDeck)]?.trackId !== plan.incomingTrackId
    ) {
      return fail("LOAD_SUPERSEDED");
    }
    nativeEngine.scheduleTransition({
      kind: plan.kind,
      outgoingDeck: plan.outgoingDeck,
      incomingDeck: plan.incomingDeck,
      transitionDurationMs: plan.transitionDurationMs,
      mixStartMs: plan.mixStartMs,
      incomingStartMs: plan.incomingStartMs,
      incomingTempoRatio: plan.incomingTempoRatio,
      restoreTempoMs: plan.restoreTempoMs,
      bassSwap: plan.bassSwap,
      vocalDucking: plan.vocalDucking,
      fadeCurveExponent: plan.fadeCurveExponent,
      beatMatched: plan.beatMatched,
    });
    return { success: true };
  } catch (error) {
    return fail(error);
  }
};

export const cancelTransition = (): void => {
  nativeEngine?.cancelTransition();
};

export const getActiveDeck = (): DjDeckId => deckOf(activeSlot);

export const seekActive = async (
  positionMs: number,
): Promise<{ success: true; data: { position: number } } | { success: false; error: string }> => {
  if (!nativeEngine) return { success: false, error: "Auto DJ engine is not active" };
  try {
    await nativeEngine.seekActive(positionMs);
    const status = nativeEngine.getStatus();
    activeSlot = status.activeDeck === "b" ? 1 : 0;
    const meta = deckMeta[activeSlot];
    deckMeta[1 - activeSlot] = null;
    if (meta) meta.durationMs = Math.max(meta.durationMs, status.durationMs);
    sendToMain("player:event", {
      type: "position",
      data: { position: positionMs, duration: status.durationMs },
    });
    sendToMain("autoDj:event", {
      type: "seeked",
      positionMs,
      durationMs: status.durationMs,
      activeDeck: status.activeDeck as DjDeckId,
      trackId: meta?.trackId,
    } satisfies AutoDjEvent);
    return { success: true, data: { position: positionMs } };
  } catch (error) {
    return fail(error);
  }
};

export const play = async (): Promise<{ success: true } | { success: false; error: string }> => {
  if (!nativeEngine) {
    const player = getPlayer();
    try {
      await player.play();
      return { success: true };
    } catch (error) {
      return fail(error);
    }
  }
  try {
    await nativeEngine.play();
    return { success: true };
  } catch (error) {
    return fail(error);
  }
};

export const pause = (): { success: true } | { success: false; error: string } => {
  try {
    nativeEngine?.pause();
    return { success: true };
  } catch (error) {
    return fail(error);
  }
};

export const stop = (): { success: true } | { success: false; error: string } => {
  try {
    clearPlaybackTimeline();
    invalidateSlots();
    nativeEngine?.stop();
    deckMeta[0] = null;
    deckMeta[1] = null;
    sendToMain("player:event", {
      type: "status",
      data: {
        state: "stopped",
        position: 0,
        duration: 0,
        volume: masterVolume,
        speed: 1,
        isFinished: false,
        bitPerfectActive: false,
      },
    });
    return { success: true };
  } catch (error) {
    return fail(error);
  }
};

export const setVolume = (
  volume: number,
): { success: true; data: number } | { success: false; error: string } => {
  try {
    masterVolume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : masterVolume));
    nativeEngine?.setMasterVolume(masterVolume);
    mediaService.setVolume(masterVolume);
    return { success: true, data: masterVolume };
  } catch (error) {
    return fail(error);
  }
};

export const getStatus = (): PlayerStatus => {
  const data = getStatusData();
  return {
    state: data.state,
    position: data.positionMs,
    duration: data.durationMs,
    volume: masterVolume,
    speed: 1,
    isFinished: data.state === "stopped",
    bitPerfectActive: false,
  };
};

export const getPositionMs = (): number => {
  if (!nativeEngine) return 0;
  return nativeEngine.getPosition();
};

export const getPositionSec = (): number => {
  if (!nativeEngine) return 0;
  return nativeEngine.getPosition() / 1000;
};

export const getDurationMs = (): number => {
  if (!nativeEngine) return 0;
  return nativeEngine.getDuration();
};

export const getDurationSec = (): number => {
  if (!nativeEngine) return 0;
  return nativeEngine.getDuration() / 1000;
};

export const getStatusMs = (): {
  state: PlayerStatus["state"];
  position: number;
  duration: number;
  volume: number;
  speed: number;
  isFinished: boolean;
  bitPerfectActive: boolean;
} => {
  const status = getStatusData();
  return {
    state: status.state,
    position: status.positionMs,
    duration: status.durationMs,
    volume: masterVolume,
    speed: 1,
    isFinished: status.state === "stopped",
    bitPerfectActive: false,
  };
};

export const getNativeStatus = (): AutoDjEngineStatus | null => {
  if (!nativeEngine) return null;
  return mapEngineStatus(nativeEngine.getStatus());
};

/** 返回当前 Auto DJ 活跃 deck 的原始封面 data URL */
export const getCoverRawDataUrl = (): string | null => {
  try {
    const raw = nativeEngine?.getCoverRaw();
    if (!raw) return null;
    const buffer = Buffer.from(raw);
    const mime = buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      ? "image/png"
      : "image/jpeg";
    return `data:${mime};base64,${buffer.toString("base64")}`;
  } catch (error) {
    playerLog.warn("读取 Auto DJ 原始封面失败", error);
    return null;
  }
};

/**
 * 在 Auto DJ 激活时接管普通 player:load；把当前曲目载入活跃 deck 并返回标准 LoadResult
 * @param source - 已解析的音源
 * @param options - 原播放器加载选项
 * @returns 与普通播放器一致的加载结果
 */
export const loadCurrentTrack = async (
  source: string,
  options: LoadOptions = {},
): Promise<
  | { success: true; data: LoadResult }
  | { success: false; error: string }
> => {
  const autoPlay = options.autoPlay ?? true;
  const authoritative = options.meta ?? null;
  const seq = beginPlaybackLoad(authoritative);
  try {
    const engine = ensureNativeEngine();
    const currentStatus = nativeEngine ? engine.getStatus() : null;
    const oldDeck: DjDeckId = currentStatus?.activeDeck === "b" ? "b" : "a";
    const targetDeck: DjDeckId = oldDeck === "a" ? "b" : "a";
    const targetSlot = slotOf(targetDeck);
    engine.cancelTransition();
    clearSlot(targetDeck);
    const targetSeq = bumpSlotLoad(targetSlot);
    if (!autoPlay) engine.pause();
    const loadingEvent = {
      type: "status",
      data: {
        state: "loading",
        position: 0,
        duration: 0,
        volume: masterVolume,
        speed: 1,
        isFinished: false,
        bitPerfectActive: false,
      },
    };
    sendToMain("player:event", loadingEvent);
    wsBroadcast(loadingEvent);
    const metadata = await engine.loadDeck(targetDeck, source, {
      ...cueOptions(authoritative),
      startMs: 0,
      gain: 1,
      tempo: 1,
      trackId: authoritative?.id,
      activate: true,
      coverCacheDir: getCoverCacheDir(),
    });
    if (!isCurrentPlaybackLoad(seq) || slotLoadSeq[targetSlot] !== targetSeq) {
      return { success: false, error: "LOAD_SUPERSEDED" };
    }
    activeSlot = targetSlot;
    const durationMs = Math.round(metadata.duration * 1000);
    const detail = toTrackDetail(metadata);
    const deck: DeckMeta = {
      track: authoritative ?? undefined,
      trackId: authoritative?.id,
      source,
      durationMs,
      gain: 1,
      tempo: 1,
      detail,
    };
    deckMeta[targetSlot] = deck;
    if (autoPlay) {
      await engine.play();
    } else {
      engine.pause();
    }
    clearSlot(oldDeck);
    const displayTitle = authoritative?.title ?? metadata.title ?? source.split(/[/\\]/).pop() ?? source;
    const displayArtists: Artist[] =
      authoritative?.artists?.length
        ? authoritative.artists
        : parseArtists(metadata.artist ?? "");
    const displayAlbum = authoritative?.album?.name ?? parseAlbum(metadata.album ?? "")?.name ?? "";
    if (!authoritative) {
      deck.track = {
        id: source,
        source: "local",
        title: displayTitle,
        artists: displayArtists,
        album: parseAlbum(metadata.album ?? "") ?? undefined,
        duration: durationMs,
      };
    }
    applyDeckMedia(deck, autoPlay);
    broadcastStatus(autoPlay ? "playing" : "paused", 0, durationMs);
    const quality = detail.quality;
    const data: LoadResult = {
      detail,
      mediaInfo: {
        title: metadata.title || displayTitle,
        artists: displayArtists,
        album: authoritative?.album ?? parseAlbum(displayAlbum),
        duration: durationMs,
        cover: authoritative?.cover ?? toCacheUrl(metadata.cover),
        quality,
      },
    };
    return { success: true, data };
  } catch (error) {
    return fail(error);
  }
};

export const shutdownAutoDj = (): void => {
  invalidateSlots();
  if (nativeEngine) {
    try {
      nativeEngine.stop();
      nativeEngine.dispose();
    } catch {}
    nativeEngine = null;
  }
  deckMeta[0] = null;
  deckMeta[1] = null;
  armed = false;
  clearPlaybackTimeline();
};
