import type { CompanionVideoSegment } from "@shared/types/companionVideo";
import { playerLog } from "@main/utils/logger";
import { getDb } from "./index";

/** 原生匹配或片段合并规则变更时递增。 */
const ALGORITHM_VERSION = 1;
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

export const clearCompanionVideoCache = (): void => {
  getDb().prepare("DELETE FROM companion_video_cache").run();
  ++cacheGeneration;
};
