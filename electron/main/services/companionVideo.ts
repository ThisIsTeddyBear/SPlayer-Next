import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  COMPANION_VIDEO_SCHEME,
  type CompanionVideo,
  type CompanionVideoSegment,
} from "@shared/types/companionVideo";
import { buildCompanionVideoTimeline } from "@shared/utils/companionVideoTimeline";
import {
  getCachedCompanionVideoFraming,
  getCachedCompanionVideoSegments,
  getCompanionVideoCacheGeneration,
  setCachedCompanionVideoFraming,
  setCachedCompanionVideoSegments,
} from "@main/database/companionVideoCache";
import { playerLog } from "@main/utils/logger";
import { getEngine } from "./engine";
import {
  getCompanionAudioPath,
  getPlaybackGeneration,
  isCurrentPlaybackLoad,
} from "./playbackTimeline";

interface CompanionVideoFile {
  path: string;
  contentType: string;
}

interface PreparedVideo extends CompanionVideoFile {
  generation: number;
  cacheGeneration: number;
  videoKey: string;
  videoVersion: string;
  url: string;
}

interface PendingMatch {
  generation: number;
  refresh: boolean;
  promise: Promise<CompanionVideo | null>;
}

let prepared: PreparedVideo | undefined;
let pending: PendingMatch | undefined;

/** 同时检查文件身份和修改时间，替换文件或保留 mtime 的编辑也会使缓存失效。 */
const fileVersion = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string =>
  `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

const videoTypes = {
  ".mp4": "video/mp4",
  ".mkv": "video/matroska",
  ".webm": "video/webm",
};

const findVideo = async (audioPath: string): Promise<CompanionVideoFile | undefined> => {
  if (!path.isAbsolute(audioPath)) return undefined;
  const { dir, name } = path.parse(audioPath);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const [extension, contentType] of Object.entries(videoTypes)) {
    const video = entries.find((entry) => {
      if (!entry.isFile()) return false;
      const parsed = path.parse(entry.name);
      const sameName =
        process.platform === "win32"
          ? parsed.name.toLowerCase() === name.toLowerCase()
          : parsed.name === name;
      return sameName && parsed.ext.toLowerCase() === extension;
    });
    if (video) return { path: path.join(dir, video.name), contentType };
  }
  return undefined;
};

export const hasCompanionVideo = async (): Promise<boolean> => {
  const audioPath = getCompanionAudioPath();
  const generation = getPlaybackGeneration();
  try {
    return !!audioPath && !!(await findVideo(audioPath)) && isCurrentPlaybackLoad(generation);
  } catch {
    return false;
  }
};

const matchVideo = async (
  audioPath: string,
  generation: number,
  refresh: boolean,
): Promise<CompanionVideo | null> => {
  const file = await findVideo(audioPath);
  if (!file || !isCurrentPlaybackLoad(generation)) return null;
  const { path: videoPath, contentType } = file;

  const [audioFile, videoFile] = await Promise.all([stat(audioPath), stat(videoPath)]);
  if (!audioFile.isFile() || !videoFile.isFile() || !isCurrentPlaybackLoad(generation)) return null;
  const audioVersion = fileVersion(audioFile);
  const videoVersion = fileVersion(videoFile);
  const pairKey = createHash("sha256")
    .update(JSON.stringify([path.normalize(audioPath), videoPath]))
    .digest("hex");
  const fileVersions = `${audioVersion}|${videoVersion}`;
  const cached = getCachedCompanionVideoSegments(pairKey, fileVersions);
  let segments = refresh ? undefined : cached;

  if (segments === undefined) {
    const cacheGeneration = getCompanionVideoCacheGeneration();
    const engine = getEngine();
    // 跳过原生构建的开发模式可能仍在使用旧的二进制模块。
    if (!("matchCompanionVideo" in engine) || typeof engine.matchCompanionVideo !== "function") {
      return null;
    }
    const matches: CompanionVideoSegment[] = await engine.matchCompanionVideo(audioPath, videoPath);
    segments = buildCompanionVideoTimeline(matches);
    const [currentAudio, currentVideo] = await Promise.all([stat(audioPath), stat(videoPath)]);
    if (fileVersion(currentAudio) !== audioVersion || fileVersion(currentVideo) !== videoVersion) {
      return null;
    }
    // 重新匹配没有可播放片段时保留已有结果。
    if (refresh && !segments.length && cached?.length) return null;
    setCachedCompanionVideoSegments(pairKey, fileVersions, segments, cacheGeneration);
  }

  if (!segments.length || !isCurrentPlaybackLoad(generation)) return null;
  const url = `${COMPANION_VIDEO_SCHEME}://media/${randomUUID()}`;
  const videoKey = createHash("sha256").update(path.normalize(videoPath)).digest("hex");
  const framing = getCachedCompanionVideoFraming(videoKey, videoVersion);
  prepared = {
    generation,
    cacheGeneration: getCompanionVideoCacheGeneration(),
    path: videoPath,
    contentType,
    videoKey,
    videoVersion,
    url,
  };
  return framing ? { url, segments, framing } : { url, segments };
};

export const prepareCompanionVideo = async (refresh = false): Promise<CompanionVideo | null> => {
  const audioPath = getCompanionAudioPath();
  const generation = getPlaybackGeneration();
  if (!audioPath) return null;

  while (pending) {
    if (pending.generation === generation && (!refresh || pending.refresh)) return pending.promise;
    await pending.promise;
    if (!isCurrentPlaybackLoad(generation)) return null;
  }

  const promise = matchVideo(audioPath, generation, refresh)
    .catch((error) => {
      playerLog.warn("Companion video matching failed", error);
      return null;
    })
    .finally(() => {
      pending = undefined;
    });
  pending = { generation, refresh, promise };
  return promise;
};

/** 只缓存当前已匹配且未被替换的视频取景。 */
export const cacheCompanionVideoFraming = async (url: unknown, framing: unknown): Promise<void> => {
  const current = prepared;
  if (!current || current.url !== url || !isCurrentPlaybackLoad(current.generation)) return;

  const info = await stat(current.path).catch(() => null);
  if (
    !info?.isFile() ||
    prepared !== current ||
    !isCurrentPlaybackLoad(current.generation) ||
    fileVersion(info) !== current.videoVersion
  ) {
    return;
  }
  setCachedCompanionVideoFraming(
    current.videoKey,
    current.videoVersion,
    framing,
    current.cacheGeneration,
  );
};

const readRange = (header: string | null, size: number): [number, number] | null => {
  if (!header) return [0, size - 1];
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? [start, end] : null;
};

/**
 * 仅为当前已匹配的视频签发范围读取能力，渲染进程不能指定本地文件路径。
 * @param request - 视频协议请求
 * @param devOrigin - 开发服务器的渲染进程来源，打包应用使用本地来源
 */
export const serveCompanionVideo = async (
  request: Request,
  devOrigin?: string,
): Promise<Response> => {
  const current = prepared;
  if (!current || current.url !== request.url || !isCurrentPlaybackLoad(current.generation)) {
    return new Response(null, { status: 404 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405 });
  }
  const origin = request.headers.get("origin");
  const localOrigin = origin === "file://" ? origin : "null";
  const rendererOrigin = devOrigin ?? localOrigin;
  if (origin !== null && origin !== rendererOrigin) {
    return new Response(null, { status: 403 });
  }

  const file = await open(current.path, "r").catch(() => null);
  if (!file) return new Response(null, { status: 404 });
  const info = await file.stat().catch(() => null);
  if (
    !info?.isFile() ||
    !info.size ||
    !isCurrentPlaybackLoad(current.generation) ||
    fileVersion(info) !== current.videoVersion
  ) {
    await file.close();
    return new Response(null, { status: 404 });
  }

  const { size } = info;
  const rangeHeader = request.headers.get("range");
  const range = readRange(rangeHeader, size);
  if (!range) {
    await file.close();
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const [start, end] = range;
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": rendererOrigin,
    "Cache-Control": "no-store",
    "Content-Length": String(end - start + 1),
    "Content-Type": current.contentType,
  });
  if (rangeHeader) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  const status = rangeHeader ? 206 : 200;
  if (request.method === "HEAD") {
    await file.close();
    return new Response(null, { status, headers });
  }

  const stream = file.createReadStream({ start, end, signal: request.signal });
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>;
  return new Response(body, { status, headers });
};
