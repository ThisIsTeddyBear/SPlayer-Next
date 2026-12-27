/**
 *
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { app } from "electron";
import { store } from "@main/store";
import { getDownloadDir, getCoverCacheDir, getAppCacheDir } from "@main/utils/config";
import { broadcast } from "@main/utils/broadcast";
import { downloadLog } from "@main/utils/logger";
import { getEngine } from "@main/services/engine";
import { fetchBytes } from "@main/utils/fetchBytes";
import { renderDownloadPath, dedupePath, resolveExtension } from "@main/utils/filename";
import * as db from "@main/database/downloads";
import { ErrorCode } from "@shared/types/errors";
import type { JsTagWriteRequest } from "@splayer/audio-engine";
import type {
  DownloadRequest,
  DownloadResolvePayload,
  DownloadResolution,
  DownloadTask,
  EnqueueResult,
} from "@shared/types/download";

const PROGRESS_INTERVAL_MS = 250;
const REJECTED_MIME_PREFIXES = ["text/html", "application/json", "application/xml", "text/xml"];

const isRejectedMime = (mime: string | null): boolean =>
  !!mime && REJECTED_MIME_PREFIXES.some((prefix) => mime.toLowerCase().startsWith(prefix));

const looksLikeAudio = async (filePath: string): Promise<boolean> => {
  let fd: FileHandle | null = null;
  try {
    fd = await fsp.open(filePath, "r");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fd.read(buf, 0, 4, 0);
    if (bytesRead === 0) return false;
    return buf[0] !== 0x3c && buf[0] !== 0x7b && buf[0] !== 0x5b;
  } catch {
    return false;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
};

interface Pending {
  req: DownloadRequest;
  task: DownloadTask;
  controller: AbortController;
  dedupeKey: string;
  removed?: boolean;
}

const tasks = new Map<string, Pending>();
const queue: string[] = [];
let active: string | null = null;
let activeRun: Promise<void> | null = null;

interface ResolutionGate {
  resolve: (res: DownloadResolution) => void;
  reject: (err: Error) => void;
}

const resolutionGates = new Map<string, ResolutionGate>();

const tmpDir = (): string => path.join(getAppCacheDir(), "downloads-tmp");

const dedupeKeyOf = ({ track, qualityLevel }: Pick<DownloadRequest, "track" | "qualityLevel">) =>
  JSON.stringify([track.source, track.serverId, track.id, qualityLevel]);

const artistString = (req: DownloadRequest): string =>
  req.track.artists.map((artist) => artist.name).join("/");

const broadcastState = (task: DownloadTask): void => {
  if (tasks.get(task.taskId)?.removed) return;
  db.upsert(task);
  broadcast("download:state", task);
};

const moveFile = async (src: string, dest: string, overwrite: boolean): Promise<void> => {
  if (!overwrite) {
    try {
      await fsp.link(src, dest);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
      await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    }
    await fsp.unlink(src);
    return;
  }
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await fsp.copyFile(src, dest);
      await fsp.unlink(src);
    } else {
      throw err;
    }
  }
};

/**
 */
const streamToFile = async (
  body: ReadableStream<Uint8Array>,
  partPath: string,
  taskId: string,
  total: number,
  signal: AbortSignal,
): Promise<number> => {
  const reader = body.getReader();
  let received = 0;
  let lastTs = 0;
  const source = (async function* read() {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += value.length;
        const now = Date.now();
        if (now - lastTs >= PROGRESS_INTERVAL_MS) {
          lastTs = now;
          broadcast("download:progress", { taskId, received, total }, true);
        }
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  })();
  await pipeline(source, fs.createWriteStream(partPath), { signal });
  return received;
};

const applyTags = async (req: DownloadRequest, filePath: string): Promise<boolean> => {
  const { tagOptions } = req;
  const writeRequest: JsTagWriteRequest = { path: filePath };
  let hasWrite = false;
  let complete = !tagOptions.embedLyric || Boolean(req.lyricText);
  if (tagOptions.embedMeta) {
    writeRequest.title = req.track.title;
    writeRequest.artist = artistString(req);
    if (req.track.album?.name) writeRequest.album = req.track.album.name;
    hasWrite = true;
  }
  if (tagOptions.embedLyric && req.lyricText) {
    writeRequest.lyrics = req.lyricText;
    hasWrite = true;
  }
  if (tagOptions.embedCover && req.coverUrl) {
    const cover = await fetchBytes(req.coverUrl, { requireImage: true });
    if (cover) {
      writeRequest.cover = cover;
      hasWrite = true;
    } else {
      complete = false;
      downloadLog.warn(`封面下载失败，跳过封面: ${req.coverUrl}`);
    }
  }
  if (!hasWrite) return complete;
  try {
    const results = await getEngine().writeTrackTags([writeRequest], getCoverCacheDir());
    return results[0]?.success === true && complete;
  } catch (err) {
    downloadLog.warn(`写标签失败 ${filePath}:`, err);
    return false;
  }
};

const writeSidecar = async (filePath: string, text: string): Promise<boolean> => {
  try {
    await fsp.writeFile(filePath, text, "utf-8");
    return true;
  } catch (err) {
    downloadLog.warn(`写歌词文件失败 ${filePath}:`, err);
    return false;
  }
};

const writeLyricFiles = async (req: DownloadRequest, audioPath: string): Promise<boolean> => {
  const base = audioPath.slice(0, audioPath.length - path.extname(audioPath).length);
  let complete = true;
  if (req.tagOptions.writeLrc) {
    complete = Boolean(req.lyricText && (await writeSidecar(`${base}.lrc`, req.lyricText)));
  }
  if (req.tagOptions.saveTtml) {
    const saved = Boolean(req.ttmlText && (await writeSidecar(`${base}.ttml`, req.ttmlText)));
    complete = complete && saved;
  }
  return complete;
};

const waitForResolution = (id: string, signal: AbortSignal): Promise<DownloadResolution> =>
  new Promise((resolve, reject) => {
    // 窗口重载可能丢失回调，不能让单个任务永久阻塞整个串行队列。
    const timer = setTimeout(() => gate.reject(new Error("resolution timed out")), 60_000);
    const onAbort = (): void => gate.reject(new Error("resolution aborted"));
    const cleanup = (): void => {
      clearTimeout(timer);
      resolutionGates.delete(id);
      signal.removeEventListener("abort", onAbort);
    };
    const gate: ResolutionGate = {
      resolve: (res) => {
        cleanup();
        resolve(res);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
    };
    resolutionGates.set(id, gate);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });

export const submitResolution = (resolutionId: string, res: DownloadResolution): void => {
  resolutionGates.get(resolutionId)?.resolve(res);
};

export const failResolution = (resolutionId: string): void => {
  resolutionGates.get(resolutionId)?.reject(new Error("resolve failed"));
};

const runTask = async (
  req: DownloadRequest,
  task: DownloadTask,
  controller: AbortController,
): Promise<void> => {
  const partPath = path.join(tmpDir(), `${req.taskId}.part`);

  try {
    if (!req.url) {
      const payload: DownloadResolvePayload = {
        resolutionId: randomUUID(),
        track: req.track,
        qualityLevel: req.qualityLevel,
        tagOptions: req.tagOptions,
        coverUrl: req.coverUrl,
        usePlaybackForDownload: req.usePlaybackForDownload,
        lyricFileFormat: req.lyricFileFormat,
      };
      const resolution = waitForResolution(payload.resolutionId, controller.signal);
      broadcast("download:resolve", payload);
      Object.assign(req, await resolution);
    }
    const audioUrl = req.url;
    if (!audioUrl) throw new Error("missing download url");

    const downloadDir = getDownloadDir();
    const { relDir, baseName } = renderDownloadPath(
      store.get("download.folderScheme"),
      store.get("download.fileTemplate"),
      {
        artist: artistString(req),
        title: req.track.title,
        album: req.track.album?.name ?? "",
      },
    );
    const targetDir = path.join(downloadDir, relDir);
    const finalNoExt = path.join(targetDir, baseName);
    const policy = store.get("download.overwritePolicy");

    await fsp.mkdir(tmpDir(), { recursive: true });
    await fsp.mkdir(targetDir, { recursive: true });

    const response = await fetch(audioUrl, { signal: controller.signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const mime = response.headers.get("content-type");
    if (isRejectedMime(mime)) {
      await response.body.cancel();
      throw new Error(`rejected mime ${mime}`);
    }
    const ext = resolveExtension(req.declaredFormat, mime, audioUrl);
    if (policy === "skip" && fs.existsSync(`${finalNoExt}${ext}`)) {
      await response.body.cancel();
      task.status = "done";
      task.filePath = `${finalNoExt}${ext}`;
      task.finishedAt = Date.now();
      broadcastState(task);
      return;
    }
    const total = Number(response.headers.get("content-length")) || req.declaredSize || 0;

    const received = await streamToFile(
      response.body as ReadableStream<Uint8Array>,
      partPath,
      req.taskId,
      total,
      controller.signal,
    );
    if (received === 0) throw new Error("empty body");
    if (!(await looksLikeAudio(partPath))) throw new Error("not audio");

    controller.signal.throwIfAborted();
    let finalPath: string;
    let written = false;
    for (;;) {
      finalPath = policy === "rename" ? dedupePath(finalNoExt, ext) : `${finalNoExt}${ext}`;
      try {
        await moveFile(partPath, finalPath, policy === "overwrite");
        written = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (policy === "rename") continue;
        if (policy !== "skip") throw error;
        await fsp.unlink(partPath);
        break;
      }
    }
    task.filePath = finalPath;
    const lyricOk = written ? await writeLyricFiles(req, finalPath) : true;
    const tagOk = written ? await applyTags(req, finalPath) : true;

    task.status = "done";
    task.received = written ? received : 0;
    task.total = written ? total || received : 0;
    task.tagWarning = !tagOk || !lyricOk;
    task.finishedAt = Date.now();
    broadcastState(task);
    downloadLog.info(`完成 ${req.track.title} → ${finalPath}`);
  } catch (err) {
    await fsp.unlink(partPath).catch(() => {});
    if (controller.signal.aborted) {
      task.status = "canceled";
    } else {
      task.status = "failed";
      task.errorCode = ErrorCode.UNKNOWN;
      downloadLog.error(`失败 ${req.track.title}:`, err);
    }
    task.finishedAt = Date.now();
    broadcastState(task);
  }
};

const pump = async (): Promise<void> => {
  if (active !== null) return;
  const taskId = queue.shift();
  if (taskId === undefined) return;
  const pending = tasks.get(taskId);
  if (!pending) return void pump();
  active = taskId;
  try {
    pending.task.status = "downloading";
    broadcastState(pending.task);
    activeRun = runTask(pending.req, pending.task, pending.controller);
    await activeRun;
  } catch (error) {
    downloadLog.error("下载任务状态更新失败", error);
  } finally {
    tasks.delete(taskId);
    active = null;
    activeRun = null;
    void pump();
  }
};

/** 仅在批量入队期间建立索引，避免每首歌都遍历全部排队和历史记录。 */
export const enqueueMany = (reqs: DownloadRequest[]): EnqueueResult[] => {
  const queued = new Set([...tasks.values()].map((pending) => pending.dedupeKey));
  const qualities = new Set<string>();
  const files = new Map<string, string[]>();
  return reqs.map((req): EnqueueResult => {
    const dedupeKey = dedupeKeyOf(req);
    if (tasks.has(req.taskId) || queued.has(dedupeKey)) return { ok: false, reason: "queued" };
    if (!qualities.has(req.qualityLevel)) {
      for (const task of db.listCompletedByQuality(req.qualityLevel)) {
        if (!task.filePath) continue;
        const key = dedupeKeyOf(task);
        const paths = files.get(key) ?? [];
        paths.push(task.filePath);
        files.set(key, paths);
      }
      qualities.add(req.qualityLevel);
    }
    if (files.get(dedupeKey)?.some((file) => fs.existsSync(file))) {
      return { ok: false, reason: "downloaded" };
    }
    const task: DownloadTask = {
      taskId: req.taskId,
      status: "queued",
      track: req.track,
      qualityLevel: req.qualityLevel,
      received: 0,
      total: req.declaredSize ?? 0,
      createdAt: Date.now(),
    };
    broadcastState(task);
    tasks.set(req.taskId, { req, task, controller: new AbortController(), dedupeKey });
    queued.add(dedupeKey);
    queue.push(req.taskId);
    void pump();
    return { ok: true };
  });
};

export const enqueue = (req: DownloadRequest): EnqueueResult => enqueueMany([req])[0];

export const cancel = (taskId: string): void => {
  const pending = tasks.get(taskId);
  if (!pending) return;
  if (active === taskId) {
    pending.controller.abort();
    return;
  }
  const idx = queue.indexOf(taskId);
  if (idx !== -1) queue.splice(idx, 1);
  tasks.delete(taskId);
  pending.task.status = "canceled";
  pending.task.finishedAt = Date.now();
  broadcastState(pending.task);
};

/**
 */
export const remove = async (taskId: string): Promise<void> => {
  const pending = tasks.get(taskId);
  if (pending) {
    pending.removed = true;
    if (active === taskId) {
      pending.controller.abort();
      await activeRun;
    } else {
      const idx = queue.indexOf(taskId);
      if (idx !== -1) queue.splice(idx, 1);
      tasks.delete(taskId);
    }
  }
  const task = pending?.task ?? db.findById(taskId);
  // 零字节完成表示跳过了已有文件。同名的独立歌词也可能来自用户。
  if (task?.filePath && task.status === "done" && task.received !== 0) {
    await fsp.unlink(task.filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  db.remove(taskId);
};

/** 清理数据前等待所有下载停止，防止迟到写入恢复已清理的记录。 */
export const cancelAll = async (): Promise<void> => {
  for (const taskId of [...tasks.keys()]) cancel(taskId);
  await activeRun;
};

export const clearFinished = (): void => db.clearFinished();

export const list = (): DownloadTask[] => db.listAll();

export const init = async (): Promise<void> => {
  db.markInterrupted();
  const dir = tmpDir();
  try {
    const entries = await fsp.readdir(dir);
    await Promise.all(entries.map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})));
  } catch {}
  app.on("before-quit", () => {
    for (const pending of tasks.values()) pending.controller.abort();
  });
};
