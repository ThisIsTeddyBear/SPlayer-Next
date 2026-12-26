import type { TrackAnalysis } from "@shared/types/autoDj";
import {
  AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
  AUTO_DJ_ANALYZER_VERSION,
} from "@shared/types/autoDj";
import { playerLog } from "@main/utils/logger";
import { getDb } from "@main/database";

const MAX_CACHE_ENTRIES = 5_000;
let cacheGeneration = 0;

export const getAutoDjAnalysisCacheGeneration = (): number => cacheGeneration;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isValidAnalysis = (value: unknown): value is TrackAnalysis => {
  if (!value || typeof value !== "object") return false;
  const analysis = value as Partial<TrackAnalysis>;
  if (analysis.schemaVersion !== AUTO_DJ_ANALYSIS_SCHEMA_VERSION) return false;
  if (analysis.analyzerVersion !== AUTO_DJ_ANALYZER_VERSION) return false;
  if (typeof analysis.fingerprint !== "string" || !analysis.fingerprint) return false;
  if (!isFiniteNumber(analysis.durationMs) || analysis.durationMs < 0) return false;
  if (!isFiniteNumber(analysis.bpm) || !isFiniteNumber(analysis.bpmConfidence)) return false;
  if (!isFiniteNumber(analysis.energy) || !isFiniteNumber(analysis.loudnessLufs)) return false;
  if (!isFiniteNumber(analysis.keyConfidence)) return false;
  if (!analysis.beatGrid && analysis.beatGrid !== null) return false;
  if (!analysis.key && analysis.key !== null) return false;
  if (!analysis.structure || !Array.isArray(analysis.structure.sections)) return false;
  if (!analysis.vocal || !Array.isArray(analysis.vocal.segments)) return false;
  return true;
};

/**
 * 读取版本匹配的分析缓存；过期版本或损坏数据直接丢弃
 * @param fingerprint - 音轨指纹
 * @returns 命中的分析结果
 */
export const getCachedAnalysis = (fingerprint: string): TrackAnalysis | undefined => {
  try {
    const database = getDb();
    const row = database
      .prepare(
        `SELECT data FROM auto_dj_analysis
         WHERE fingerprint = ? AND schema_version = ? AND analyzer_version = ?`,
      )
      .get(
        fingerprint,
        AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
        AUTO_DJ_ANALYZER_VERSION,
      ) as { data: string } | undefined;
    if (!row) return undefined;
    const parsed: unknown = JSON.parse(row.data);
    if (!isValidAnalysis(parsed) || parsed.fingerprint !== fingerprint) return undefined;
    database
      .prepare("UPDATE auto_dj_analysis SET last_used_at = ? WHERE fingerprint = ?")
      .run(Date.now(), fingerprint);
    return parsed;
  } catch (error) {
    playerLog.warn("读取 Auto DJ 分析缓存失败", error);
    return undefined;
  }
};

/**
 * 持久化分析结果，并按最近使用时间裁剪超量条目
 * @param analysis - 带指纹的分析结果
 * @param trackId - 音轨 ID
 * @param generation - 写入前捕获的缓存代次
 */
export const setCachedAnalysis = (
  analysis: TrackAnalysis,
  trackId: string,
  generation = cacheGeneration,
): void => {
  if (generation !== cacheGeneration || !isValidAnalysis(analysis)) return;
  try {
    const database = getDb();
    const now = Date.now();
    database.transaction(() => {
      database
        .prepare(
          `INSERT INTO auto_dj_analysis
             (fingerprint, schema_version, analyzer_version, track_id, data, analyzed_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(fingerprint) DO UPDATE SET
             schema_version = excluded.schema_version,
             analyzer_version = excluded.analyzer_version,
             track_id = excluded.track_id,
             data = excluded.data,
             analyzed_at = excluded.analyzed_at,
             last_used_at = excluded.last_used_at`,
        )
        .run(
          analysis.fingerprint,
          analysis.schemaVersion,
          analysis.analyzerVersion,
          trackId,
          JSON.stringify(analysis),
          analysis.analyzedAt,
          now,
        );
      database
        .prepare(
          `DELETE FROM auto_dj_analysis
           WHERE rowid IN (
             SELECT rowid FROM auto_dj_analysis
             ORDER BY last_used_at DESC, rowid DESC LIMIT -1 OFFSET ?
           )`,
        )
        .run(MAX_CACHE_ENTRIES);
    })();
  } catch (error) {
    playerLog.warn("写入 Auto DJ 分析缓存失败", error);
  }
};

export const clearAutoDjAnalysisCache = (): void => {
  ++cacheGeneration;
  try {
    getDb().prepare("DELETE FROM auto_dj_analysis").run();
  } catch (error) {
    playerLog.warn("清理 Auto DJ 分析缓存失败", error);
  }
};
