import { extname } from "node:path";
import { ipcMain } from "./trusted";
import { app, powerMonitor } from "electron";
import { sendToMain } from "@main/utils/broadcast";
import { readFileAutoEncoding } from "@main/utils/encoding";
import { wsBroadcast } from "@main/server/broadcast";
import { toCacheUrl } from "@main/utils/protocol";
import { toMs } from "@main/utils/time";
import * as mediaService from "@main/services/media";
import * as nowPlaying from "@main/services/nowPlaying";
import { isSeekPending, seekPlayback } from "@main/services/playerControl";
import { fetchBytes } from "@main/utils/fetchBytes";
import { getPlayer, resetPlayer, shutdownPlayer, onPlayerCreated } from "@main/services/engine";
import {
  cancelPendingReinit,
  setPauseOnDeviceSwitch,
  startDeviceMonitoring,
  stopDeviceMonitoring,
  requestReinit,
} from "@main/services/device";
import { getThumbar } from "@main/services/thumbar";
import {
  setTraySongName,
  setTrayPlayState,
  setTrayPlayMode,
  setTrayLikeState,
} from "@main/services/tray";
import { setTaskbarThumbnailCover } from "@main/services/thumbnail";
import { getMainWindow, setTaskbarProgress } from "@main/window";
import { store } from "@main/store";
import { appName, getSongCacheDir } from "@main/utils/config";
import * as songCache from "@main/services/songCache";
import { parseArtists, parseAlbum, formatArtists, artistNames } from "@main/utils/metadata";
import { playerLog } from "@main/utils/logger";
import { releasePowerBlocker, updatePowerBlocker } from "@main/utils/powerBlocker";
import { ErrorCode } from "@shared/types/errors";
import type {
  Artist,
  LoadOptions,
  RepeatMode,
  ShuffleMode,
  PlayerState,
} from "@shared/types/player";
import type { MediaEvent } from "@main/services/media";
import { JsPlayerEvent } from "@splayer/audio-engine";
import * as autoDjEngine from "@main/services/autoDj/engineService";

type AudioEngineModule = typeof import("@splayer/audio-engine");

import {
  beginPlaybackLoad,
  clearPlaybackTimeline,
  getCueRange,
  getPlaybackGeneration,
  isCurrentPlaybackLoad,
  toDisplayPositionMs,
  toDisplayDurationMs,
} from "@main/services/playbackTimeline";

const fail = (code: ErrorCode, error?: unknown) => {
  if (error) playerLog.error(`${code}:`, error);
  return { success: false as const, error: code };
};

const isNativeDeviceError = (error: unknown): boolean => String(error).includes("[Device]");
const isNativeSourceNotFoundError = (error: unknown): boolean =>
  String(error).includes("[SourceNotFound]");
const isNativeNetworkError = (error: unknown): boolean =>
  String(error).includes("[NetworkUnreachable]");

let abLoopRange: { pointA: number; pointB: number } | null = null;
let boundaryPending = false;
let cueEndedGeneration: number | null = null;
const isNativeCancelledError = (error: unknown): boolean => String(error).includes("[Cancelled]");

const classifyLoadError = (error: unknown, source: string): ErrorCode => {
  const msg = error instanceof Error ? error.message : String(error);
  if (isNativeCancelledError(error)) {
    return ErrorCode.LOAD_SUPERSEDED;
  }
  if (/exclusive playback|exclusive audio|rejected exclusive/i.test(msg)) {
    return ErrorCode.EXCLUSIVE_AUDIO_UNAVAILABLE;
  }
  if (isNativeDeviceError(error) || /output device|NoDevice|DeviceNotAvailable/i.test(msg)) {
    return ErrorCode.DEVICE_NOT_FOUND;
  }
  if (isNativeSourceNotFoundError(error)) {
    return ErrorCode.FILE_NOT_FOUND;
  }
  if (isNativeNetworkError(error) || /^https?:\/\//i.test(source)) {
    return ErrorCode.NETWORK_ERROR;
  }
  return ErrorCode.FILE_DECODE_ERROR;
};

/**
 */
const registerNativeEvents = (inst: InstanceType<AudioEngineModule["AudioPlayer"]>): void => {
  inst.onEvent((event: JsPlayerEvent) => {
    // Auto DJ 接管期间普通播放器只做停用/交接，避免其旧事件覆盖双 deck 状态
    if (autoDjEngine.isArmed()) return;
    switch (event.type) {
      case "stateChanged": {
        const state = (event.state ?? "idle") as PlayerState;
        updatePowerBlocker(state === "playing" || state === "loading");
        getThumbar()?.updateThumbar(state === "playing");
        setTrayPlayState(state === "playing" ? "playing" : "paused");
        if (state === "playing") {
          mediaService.setPlayState({ status: "Playing" });
        } else if (state === "paused") {
          mediaService.setPlayState({ status: "Paused" });
          if (store.get("system.taskbarProgress")) {
            const dur = toDisplayDurationMs(toMs(inst.getDuration()));
            const pos = toDisplayPositionMs(toMs(inst.getPosition()));
            if (dur > 0) setTaskbarProgress(pos / dur, true);
          }
        } else if (state === "stopped") {
          mediaService.setPlayState({ status: "Paused" });
          setTaskbarProgress(-1);
        }
        const position = toDisplayPositionMs(toMs(inst.getPosition()));
        nowPlaying.onPlayStateChange(state, position);
        const statusEvent = {
          type: "status",
          data: {
            state,
            position,
            duration: toDisplayDurationMs(toMs(inst.getDuration())),
            volume: inst.getVolume(),
            speed: inst.getSpeed(),
            isFinished: false,
            bitPerfectActive: inst.getStatus().bitPerfectActive,
          },
        };
        sendToMain("player:event", statusEvent);
        wsBroadcast(statusEvent);
        break;
      }
      case "ended": {
        sendToMain("player:event", { type: "ended" });
        wsBroadcast({ type: "ended" });
        mediaService.setPlayState({ status: "Paused" });
        setTaskbarProgress(-1);
        break;
      }
      case "sourceError": {
        sendToMain("player:event", { type: "sourceError" });
        mediaService.setPlayState({ status: "Paused" });
        setTaskbarProgress(-1);
        break;
      }
      case "position": {
        if (isSeekPending()) break;
        const posMs = toDisplayPositionMs(toMs(event.position ?? 0));
        const durMs = toDisplayDurationMs(toMs(event.duration ?? 0));
        const generation = getPlaybackGeneration();
        const playing = inst.getStatus().state === "playing";
        if (playing) {
          if (abLoopRange && posMs >= abLoopRange.pointB) {
            if (!boundaryPending) {
              boundaryPending = true;
              const targetMs = abLoopRange.pointA;
              void seekPlayback(targetMs, true)
                .catch((error) => {
                  if (!isCurrentPlaybackLoad(generation)) return;
                  abLoopRange = null;
                  playerLog.warn("AB 循环跳转失败", error);
                  sendToMain("player:event", { type: "error", error: ErrorCode.UNKNOWN });
                })
                .finally(() => {
                  if (isCurrentPlaybackLoad(generation)) boundaryPending = false;
                });
            }
            break;
          }
          if (posMs < durMs) cueEndedGeneration = null;
          if (getCueRange() && posMs >= durMs && cueEndedGeneration !== generation) {
            cueEndedGeneration = generation;
            inst.pauseImmediately();
            sendToMain("player:event", { type: "ended" });
            wsBroadcast({ type: "ended" });
            break;
          }
        }
        const positionEvent = {
          type: "position",
          data: { position: posMs, duration: durMs },
        };
        if (getMainWindow()?.isVisible()) sendToMain("player:event", positionEvent);
        wsBroadcast(positionEvent);
        mediaService.setTimeline({ currentMs: posMs, totalMs: durMs });
        nowPlaying.onPosition(posMs, playing);
        if (store.get("system.taskbarProgress") && durMs > 0) {
          setTaskbarProgress(posMs / durMs, !playing);
        }
        break;
      }
      case "fftData": {
        const fftEvent = { type: "fftData", data: event.fftData ?? { ldata: [], rdata: [] } };
        if (getMainWindow()?.isVisible()) sendToMain("player:event", fftEvent);
        wsBroadcast(fftEvent);
        break;
      }
      case "outputFailed": {
        playerLog.warn("Detected audio output stream error; starting recovery");
        requestReinit(inst);
        break;
      }
      case "outputStalled": {
        playerLog.warn("Detected stalled audio output; starting recovery");
        requestReinit(inst);
        break;
      }
    }
  });
};

export const registerPlayerIpc = (): void => {
  onPlayerCreated(registerNativeEvents);
  onPlayerCreated(startDeviceMonitoring);
  ipcMain.handle("player:load", async (_event, source: string, options: LoadOptions = {}) => {
    cancelPendingReinit();
    if (autoDjEngine.isArmed()) {
      abLoopRange = null;
      boundaryPending = false;
      cueEndedGeneration = null;
      return autoDjEngine.loadCurrentTrack(source, options);
    }
    abLoopRange = null;
    boundaryPending = false;
    cueEndedGeneration = null;
    const autoPlay = options.autoPlay ?? true;
    const authoritative = options.meta ?? null;
    const seq = beginPlaybackLoad(authoritative);
    const cueRange = getCueRange();
    const isRemote = authoritative != null && authoritative.source !== "local";
    try {
      const inst = getPlayer();
      const loadingEvent = {
        type: "status",
        data: {
          state: "loading",
          position: 0,
          duration: 0,
          volume: inst.getVolume(),
          speed: inst.getSpeed(),
          isFinished: false,
          bitPerfectActive: inst.getStatus().bitPerfectActive,
        },
      };
      sendToMain("player:event", loadingEvent);
      wsBroadcast(loadingEvent);
      const remoteCover =
        authoritative && authoritative.source !== "local"
          ? (authoritative.coverOriginal ?? authoritative.cover)
          : undefined;
      const coverFetchUrl =
        remoteCover && /^(https?|streaming-cover):\/\//i.test(remoteCover)
          ? remoteCover
          : undefined;
      const coverUrl =
        coverFetchUrl && /^https?:\/\//i.test(coverFetchUrl) ? coverFetchUrl : undefined;
      const applyDisplay = (
        title: string,
        artists: Artist[],
        album: string,
        coverData: Buffer | undefined,
        durationMs: number,
      ): void => {
        const artistText = formatArtists(artists);
        const header = artistText ? `${title} - ${artistText}` : title || appName;
        mediaService.setMetadata({
          title,
          artists: artistNames(artists),
          album,
          coverData,
          coverUrl,
          durationMs,
        });
        mediaService.setPlayState({ status: autoPlay ? "Playing" : "Paused" });
        getMainWindow()?.setTitle(header);
        setTraySongName(header);
        setTrayPlayState(autoPlay ? "playing" : "paused");
      };
      if (authoritative) {
        applyDisplay(
          authoritative.title || source.split(/[/\\]/).pop() || source,
          authoritative.artists ?? [],
          authoritative.album?.name ?? "",
          undefined,
          authoritative.duration ?? 0,
        );
      } else {
        applyDisplay(source.split(/[/\\]/).pop() || source, [], "", undefined, 0);
      }
      const meta = await inst.load(source, cueRange ? false : autoPlay);
      if (!isCurrentPlaybackLoad(seq)) return fail(ErrorCode.LOAD_SUPERSEDED);
      if (cueRange) {
        await inst.seek(cueRange.startMs / 1000);
        if (!isCurrentPlaybackLoad(seq)) return fail(ErrorCode.LOAD_SUPERSEDED);
        if (autoPlay) await inst.play();
      }
      if (!isCurrentPlaybackLoad(seq)) return fail(ErrorCode.LOAD_SUPERSEDED);
      const nativeDurationMs = toMs(meta.duration);
      const durationMs = toDisplayDurationMs(nativeDurationMs);
      const fallbackTitle = meta.title || source.split(/[/\\]/).pop() || source;
      const displayTitle = authoritative?.title ?? fallbackTitle;
      const displayArtists = authoritative
        ? (authoritative.artists ?? [])
        : parseArtists(meta.artist ?? "");
      const displayAlbum = authoritative?.album?.name ?? parseAlbum(meta.album ?? "")?.name ?? "";
      const localCover = isRemote ? null : (inst.getCoverRaw() ?? null);
      applyDisplay(displayTitle, displayArtists, displayAlbum, localCover ?? undefined, durationMs);
      if (!isRemote) setTaskbarThumbnailCover(meta.cover);
      // Last.fm
      if (coverFetchUrl) {
        void fetchBytes(coverFetchUrl).then((buf) => {
          if (!buf) return;
          if (!isCurrentPlaybackLoad(seq)) return;
          mediaService.setMetadata({
            title: displayTitle,
            artists: artistNames(displayArtists),
            album: displayAlbum,
            coverData: buf,
            coverUrl,
            durationMs,
          });
          setTaskbarThumbnailCover(buf);
        });
      }
      const quality = {
        sampleRate: meta.originalSampleRate,
        channels: meta.channels,
        bitsPerSample: meta.bitsPerSample,
        bitRate: meta.bitRate,
        codec: meta.codec,
      };
      const data = {
        detail: {
          quality,
          embeddedLyric: meta.embeddedLyric,
          externalLyrics: meta.externalLyrics,
        },
        mediaInfo: {
          title: meta.title || displayTitle,
          artists: authoritative?.artists?.length
            ? authoritative.artists
            : parseArtists(meta.artist ?? ""),
          album: authoritative?.album ?? parseAlbum(meta.album ?? ""),
          duration: durationMs,
          cover: isRemote ? undefined : toCacheUrl(meta.cover),
          quality,
        },
      };
      playerLog.debug(`Loaded successfully: ${displayTitle}`);
      return { success: true, data };
    } catch (error) {
      if (!isCurrentPlaybackLoad(seq)) return fail(ErrorCode.LOAD_SUPERSEDED);
      clearPlaybackTimeline();
      const code = classifyLoadError(error, source);
      if (code === ErrorCode.FILE_DECODE_ERROR && source.startsWith(getSongCacheDir())) {
        void songCache.invalidate(source);
      }
      return fail(code, error);
    }
  });

  ipcMain.handle("player:play", async () => {
    if (autoDjEngine.isEngineActive()) {
      return autoDjEngine.play();
    }
    try {
      await getPlayer().play();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.DEVICE_NOT_FOUND, error);
    }
  });

  ipcMain.handle("player:pause", () => {
    if (autoDjEngine.isEngineActive()) {
      return autoDjEngine.pause();
    }
    try {
      getPlayer().pause();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:stop", () => {
    try {
      abLoopRange = null;
      boundaryPending = false;
      cueEndedGeneration = null;
      cancelPendingReinit();
      clearPlaybackTimeline();
      if (autoDjEngine.isArmed()) {
        return autoDjEngine.stop();
      }
      getPlayer().stop();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:seek", async (_event, positionMs: number) => {
    if (autoDjEngine.isEngineActive()) {
      const result = await autoDjEngine.seekActive(positionMs);
      if (result.success) cueEndedGeneration = null;
      return result;
    }
    try {
      const position = await seekPlayback(positionMs, false);
      if (position === null) return fail(ErrorCode.LOAD_SUPERSEDED);
      cueEndedGeneration = null;
      return { success: true, data: { position } };
    } catch (error) {
      if (isNativeCancelledError(error)) return fail(ErrorCode.LOAD_SUPERSEDED);
      const position = toDisplayPositionMs(toMs(getPlayer().getPosition()));
      return { ...fail(ErrorCode.UNKNOWN, error), data: { position } };
    }
  });

  ipcMain.handle("player:setVolume", (_event, volume: number) => {
    if (autoDjEngine.isEngineActive()) {
      return autoDjEngine.setVolume(volume);
    }
    try {
      const actualVolume = getPlayer().setVolume(volume);
      mediaService.setVolume(actualVolume);
      return { success: true, data: actualVolume };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setAbLoop", (_event, range: { pointA: number; pointB: number } | null) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    const duration = toDisplayDurationMs(toMs(getPlayer().getDuration()));
    if (range && duration > 0 && range.pointB > duration) return fail(ErrorCode.UNKNOWN);
    abLoopRange = range;
    return { success: true };
  });

  ipcMain.handle("player:setPauseOnDeviceSwitch", (_event, enabled: boolean) => {
    setPauseOnDeviceSwitch(enabled);
    return { success: true };
  });

  ipcMain.handle("player:getVolume", () => {
    if (autoDjEngine.isEngineActive()) {
      return { success: true, data: autoDjEngine.getStatusMs().volume };
    }
    return { success: true, data: getPlayer().getVolume() };
  });

  ipcMain.handle("player:setFadeDuration", (_event, durationMs: number) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setFadeDuration(durationMs);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:getFadeDuration", () => {
    if (autoDjEngine.isEngineActive()) return { success: true, data: 0 };
    return { success: true, data: getPlayer().getFadeDuration() };
  });

  ipcMain.handle("player:getStatus", () => {
    if (autoDjEngine.isEngineActive()) {
      return { success: true, data: autoDjEngine.getStatusMs() };
    }
    const raw = getPlayer().getStatus();
    return {
      success: true,
      data: {
        state: raw.state,
        position: toDisplayPositionMs(toMs(raw.position)),
        duration: toDisplayDurationMs(toMs(raw.duration)),
        volume: raw.volume,
        speed: getPlayer().getSpeed(),
        isFinished: raw.isFinished,
        bitPerfectActive: raw.bitPerfectActive,
      },
    };
  });

  ipcMain.handle("player:getStreamInfo", () => {
    if (autoDjEngine.isEngineActive()) return { success: true, data: null };
    try {
      const inst = getPlayer();
      const info = inst.getStreamInfo();
      return {
        success: true,
        data: info
          ? {
              ...info,
              deviceName: inst.getSelectedDeviceName() ?? inst.getDefaultDeviceName() ?? "Unknown",
            }
          : null,
      };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:reinit", async () => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      await getPlayer().reinitOutput();
      return { success: true };
    } catch (error) {
      return fail(
        isNativeDeviceError(error) ? ErrorCode.DEVICE_INIT_FAILED : ErrorCode.UNKNOWN,
        error,
      );
    }
  });

  ipcMain.handle("player:setNormalizationEnabled", (_event, enabled: boolean) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setNormalizationEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setEqualizerEnabled", (_event, enabled: boolean) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setEqualizerEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setEqualizerBands", (_event, gainsDb: number[]) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setEqualizerBands(gainsDb);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setPreampGain", (_event, preampDb: number) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setPreampGain(preampDb);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setSpeed", (_event, speed: number) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setSpeed(speed);
      mediaService.setRate(speed);
      nowPlaying.onSpeedChange(speed, toDisplayPositionMs(toMs(getPlayer().getPosition())));
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setPitch", (_event, semitones: number) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setPitch(semitones);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setPitchSync", (_event, sync: boolean) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setPitchSync(sync);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setFftEnabled", (_event, enabled: boolean) => {
    if (autoDjEngine.isEngineActive()) return { success: true };
    try {
      getPlayer().setFftEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:getFftData", () => {
    if (autoDjEngine.isEngineActive()) {
      return { success: true, data: { ldata: [], rdata: [] } };
    }
    return { success: true, data: getPlayer().getFftData() };
  });

  const LYRIC_FILE_EXTS = new Set([
    ".ttml",
    ".json",
    ".lys",
    ".qrc",
    ".krc",
    ".yrc",
    ".lrc",
    ".ass",
    ".srt",
  ]);
  ipcMain.handle("player:readLyricFile", async (_event, filePath: string) => {
    try {
      const ext = extname(filePath).toLowerCase();
      if (!LYRIC_FILE_EXTS.has(ext)) {
        return fail(ErrorCode.UNKNOWN, new Error(`Unsupported lyric file type: ${ext}`));
      }
      const content = await readFileAutoEncoding(filePath);
      return { success: true, data: content };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:getCoverRaw", () => {
    if (autoDjEngine.isEngineActive()) {
      return { success: true, data: autoDjEngine.getCoverRawDataUrl() };
    }
    try {
      const inst = getPlayer();
      const raw = inst.getCoverRaw();
      if (!raw) return { success: true, data: null };
      const base64 = Buffer.from(raw).toString("base64");
      const mime = raw
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        ? "image/png"
        : "image/jpeg";
      return { success: true, data: `data:${mime};base64,${base64}` };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:getOutputDevices", () => {
    try {
      return { success: true, data: getPlayer().getOutputDevices() };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:getDefaultDeviceName", () => {
    try {
      return { success: true, data: getPlayer().getDefaultDeviceName() ?? null };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle(
    "player:setOutputDevice",
    async (_event, deviceId: string | null, pauseBeforeSwitch = false) => {
      if (autoDjEngine.isArmed()) {
        await autoDjEngine.disable();
      }
      try {
        cancelPendingReinit();
        if (pauseBeforeSwitch) getPlayer().pauseImmediately();
        await getPlayer().setOutputDevice(deviceId ?? undefined);
        return { success: true };
      } catch (error) {
        return fail(
          isNativeDeviceError(error) ? ErrorCode.DEVICE_INIT_FAILED : ErrorCode.UNKNOWN,
          error,
        );
      }
    },
  );

  ipcMain.handle("player:setExclusiveAudio", async (_event, enabled: boolean) => {
    if (autoDjEngine.isArmed()) {
      await autoDjEngine.disable();
    }
    try {
      cancelPendingReinit();
      await getPlayer().setExclusiveAudio(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.EXCLUSIVE_AUDIO_UNAVAILABLE, error);
    }
  });

  ipcMain.handle("player:getSelectedDeviceName", () => {
    try {
      return { success: true, data: getPlayer().getSelectedDeviceName() ?? null };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.on("player:syncPlayMode", (_event, repeat: RepeatMode, shuffle: ShuffleMode) => {
    setTrayPlayMode(repeat, shuffle);
  });

  ipcMain.on("player:syncLikeState", (_event, liked: boolean) => {
    setTrayLikeState(liked);
    getThumbar()?.updateLike(liked);
  });

  ipcMain.on("player:dispatch", (_event, type: string) => {
    sendToMain("player:event", { type });
  });

  mediaService.onEvent((event: MediaEvent) => {
    try {
      if (event.type === "Play" && autoDjEngine.isEngineActive()) {
        void autoDjEngine.play();
        return;
      }
      if (event.type === "Pause" && autoDjEngine.isEngineActive()) {
        autoDjEngine.pause();
        return;
      }
      if (event.type === "Stop" && autoDjEngine.isArmed()) {
        autoDjEngine.stop();
        return;
      }
      if (event.type === "Seek" && autoDjEngine.isEngineActive() && event.positionMs != null) {
        const positionMs = event.positionMs;
        void autoDjEngine.seekActive(positionMs).then((result) => {
          if (result.success) {
            cueEndedGeneration = null;
            sendToMain("player:event", {
              type: "seek",
              data: { position: positionMs },
            });
          }
        });
        return;
      }
      if (event.type === "SetVolume" && autoDjEngine.isEngineActive() && event.volume != null) {
        if (0 <= event.volume && event.volume <= 1) {
          autoDjEngine.setVolume(event.volume);
          const status = autoDjEngine.getStatusMs();
          sendToMain("player:event", { type: "status", data: status });
        }
        return;
      }
      if (event.type === "SetRate" && autoDjEngine.isEngineActive()) {
        return;
      }
      const inst = getPlayer();
      switch (event.type) {
        case "Play":
          void inst.play().catch(() => {});
          break;
        case "Pause":
          inst.pause();
          break;
        case "Stop":
          clearPlaybackTimeline();
          abLoopRange = null;
          inst.stop();
          break;
        case "Seek":
          if (event.positionMs != null) {
            void seekPlayback(event.positionMs, true)
              .then((position) => {
                if (position !== null) cueEndedGeneration = null;
              })
              .catch((error) => playerLog.warn("系统媒体跳转失败", error));
          }
          break;
        case "SetVolume":
          if (event.volume != null) {
            if (0 <= event.volume && event.volume <= 1) {
              const actualVolume = inst.setVolume(event.volume);
              mediaService.setVolume(actualVolume);
              sendToMain("player:event", {
                type: "status",
                data: {
                  state: inst.getStatus().state as PlayerState,
                  position: toDisplayPositionMs(toMs(inst.getPosition())),
                  duration: toDisplayDurationMs(toMs(inst.getDuration())),
                  volume: actualVolume,
                  speed: inst.getSpeed(),
                  isFinished: false,
                  bitPerfectActive: inst.getStatus().bitPerfectActive,
                },
              });
            } else {
              playerLog.warn(`Invalid volume value: ${event.volume}`);
            }
          }
          break;
        case "SetRate":
          if (event.rate != null) {
            if (0.5 <= event.rate && event.rate <= 2.0) {
              inst.setSpeed(event.rate);
              mediaService.setRate(event.rate);
              nowPlaying.onSpeedChange(event.rate, toDisplayPositionMs(toMs(inst.getPosition())));
              sendToMain("player:event", {
                type: "status",
                data: {
                  state: inst.getStatus().state as PlayerState,
                  position: toDisplayPositionMs(toMs(inst.getPosition())),
                  duration: toDisplayDurationMs(toMs(inst.getDuration())),
                  volume: inst.getVolume(),
                  speed: event.rate,
                  isFinished: false,
                  bitPerfectActive: inst.getStatus().bitPerfectActive,
                },
              });
            } else {
              playerLog.warn(`Invalid playback rate value: ${event.rate}`);
            }
          }
          break;
        case "NextTrack":
          sendToMain("player:event", { type: "next" });
          break;
        case "PrevTrack":
          sendToMain("player:event", { type: "prev" });
          break;
      }
    } catch {}
  });

  powerMonitor.on("suspend", () => {
    try {
      if (autoDjEngine.isEngineActive()) {
        autoDjEngine.pause();
      } else {
        getPlayer().pause();
      }
      playerLog.info("系统进入睡眠，已暂停播放");
    } catch (error) {
      playerLog.warn("睡眠时暂停播放失败:", error);
    }
  });

  const resumeHandler = async (): Promise<void> => {
    const inst = getPlayer();
    const MAX_RETRIES = 3;
    const RETRY_DELAYS = [500, 1500, 3000];
    for (let i = 0; i < MAX_RETRIES; i++) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[i]));
      try {
        await inst.reinitOutput();
        playerLog.info(`Rebuilt audio output after wake (attempt ${i + 1})`);
        return;
      } catch (error) {
        playerLog.warn(`Failed to rebuild audio output on attempt ${i + 1}:`, error);
      }
    }
    playerLog.error("All audio-output rebuild attempts failed; destroying player instance");
    resetPlayer();
    stopDeviceMonitoring();
    const stoppedEvent = {
      type: "status",
      data: {
        state: "stopped",
        position: 0,
        duration: 0,
        volume: 1,
        speed: 1,
        isFinished: false,
        bitPerfectActive: false,
      },
    };
    sendToMain("player:event", stoppedEvent);
    wsBroadcast(stoppedEvent);
  };
  powerMonitor.on("resume", resumeHandler);
  app.on("before-quit", () => {
    stopDeviceMonitoring();
    autoDjEngine.shutdownAutoDj();
    shutdownPlayer();
    releasePowerBlocker();
  });
};
