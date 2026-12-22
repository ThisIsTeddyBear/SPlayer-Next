import type { CompanionVideoFraming, CompanionVideoSegment } from "@shared/types/companionVideo";
import { playerLog } from "@main/utils/logger";
import { getDb } from "./index";

/** 原生匹配或片段合并规则变更时递增。 */
const ALGORITHM_VERSION = 3;
/** 自动取景规则变更时递增，不影响波形匹配结果。 */
const FRAMING_ALGORITHM_VERSION = 1;
const MAX_CACHE_ENTRIES = 5_000;
let cacheGeneration = 0;

export const getCompanionVideoCacheGeneration = (): number => cacheGeneration;

const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isSegment = (value: unknown): value is CompanionVideoSegment => {
  if (!value || typeof value !== "object") return false;
  const { audioStartMs, audioEndMs, videoStartMs } = value as Partial<CompanionVideoSegment>;
  return (
    isTimestamp(audioStartMs) &&
    isTimestamp(audioEndMs) &&
    audioEndMs > audioStartMs &&
    isTimestamp(videoStartMs)
  );
};

/** 空数组表示已完成分析但没有可播放片段。 */
export const getCachedCompanionVideoSegments = (
  pairKey: string,
  fileVersions: string,
): CompanionVideoSegment[] | undefined => {
  try {
    const database = getDb();
    const row = database
      .prepare(
        `SELECT segments FROM companion_video_cache
         WHERE pair_key = ? AND file_versions = ? AND algorithm_version = ?`,
      )
      .get(pairKey, fileVersions, ALGORITHM_VERSION) as { segments: string } | undefined;
    if (!row) return undefined;
    const segments: unknown = JSON.parse(row.segments);
    if (!Array.isArray(segments) || !segments.every(isSegment)) return undefined;

    database
      .prepare("UPDATE companion_video_cache SET last_used_at = ? WHERE pair_key = ?")
      .run(Date.now(), pairKey);
    return segments;
  } catch (error) {
    playerLog.warn("读取视频同步缓存失败", error);
    return undefined;
  }
};

export const setCachedCompanionVideoSegments = (
  pairKey: string,
  fileVersions: string,
  segments: CompanionVideoSegment[],
  generation: number,
): void => {
  // 清空缓存期间已经开始的分析仍可供当前播放使用。
  if (generation !== cacheGeneration) return;
  try {
    const database = getDb();
    database.transaction(() => {
      database
        .prepare(
          `INSERT INTO companion_video_cache
             (pair_key, file_versions, algorithm_version, segments, last_used_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(pair_key) DO UPDATE SET
             file_versions = excluded.file_versions,
             algorithm_version = excluded.algorithm_version,
             segments = excluded.segments,
             last_used_at = excluded.last_used_at`,
        )
        .run(pairKey, fileVersions, ALGORITHM_VERSION, JSON.stringify(segments), Date.now());

      database
        .prepare(
          `DELETE FROM companion_video_cache
           WHERE rowid IN (
             SELECT rowid FROM companion_video_cache
             ORDER BY last_used_at DESC, rowid DESC LIMIT -1 OFFSET ?
           )`,
        )
        .run(MAX_CACHE_ENTRIES);
    })();
  } catch (error) {
    playerLog.warn("写入视频同步缓存失败", error);
  }
};

const isInset = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 0.23;

const isFraming = (value: unknown): value is CompanionVideoFraming => {
  if (!value || typeof value !== "object") return false;
  const { top, bottom } = value as Partial<CompanionVideoFraming>;
  return isInset(top) && isInset(bottom) && (top === 0) === (bottom === 0);
};

export const getCachedCompanionVideoFraming = (
  videoKey: string,
  fileVersion: string,
): CompanionVideoFraming | undefined => {
  try {
    const database = getDb();
    const row = database
      .prepare(
        `SELECT framing FROM companion_video_framing_cache
         WHERE video_key = ? AND file_version = ? AND algorithm_version = ?`,
      )
      .get(videoKey, fileVersion, FRAMING_ALGORITHM_VERSION) as { framing: string } | undefined;
    if (!row) return undefined;
    const framing: unknown = JSON.parse(row.framing);
    if (!isFraming(framing)) return undefined;

    database
      .prepare("UPDATE companion_video_framing_cache SET last_used_at = ? WHERE video_key = ?")
      .run(Date.now(), videoKey);
    return framing;
  } catch (error) {
    playerLog.warn("读取视频取景缓存失败", error);
    return undefined;
  }
};

export const setCachedCompanionVideoFraming = (
  videoKey: string,
  fileVersion: string,
  framing: unknown,
  generation: number,
): void => {
  if (generation !== cacheGeneration || !isFraming(framing)) return;
  const { top, bottom } = framing;
  try {
    const database = getDb();
    database.transaction(() => {
      database
        .prepare(
          `INSERT INTO companion_video_framing_cache
             (video_key, file_version, algorithm_version, framing, last_used_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(video_key) DO UPDATE SET
             file_version = excluded.file_version,
             algorithm_version = excluded.algorithm_version,
             framing = excluded.framing,
             last_used_at = excluded.last_used_at`,
        )
        .run(
          videoKey,
          fileVersion,
          FRAMING_ALGORITHM_VERSION,
          JSON.stringify({ top, bottom }),
          Date.now(),
        );

      database
        .prepare(
          `DELETE FROM companion_video_framing_cache
           WHERE rowid IN (
             SELECT rowid FROM companion_video_framing_cache
             ORDER BY last_used_at DESC, rowid DESC LIMIT -1 OFFSET ?
           )`,
        )
        .run(MAX_CACHE_ENTRIES);
    })();
  } catch (error) {
    playerLog.warn("写入视频取景缓存失败", error);
  }
};

export const clearCompanionVideoCache = (): void => {
  const database = getDb();
  database.transaction(() => {
    database.prepare("DELETE FROM companion_video_cache").run();
    database.prepare("DELETE FROM companion_video_framing_cache").run();
  })();
  ++cacheGeneration;
};
