import type {
  CamelotKey,
  CamelotLetter,
  TrackAnalysis,
  TrackAnalysisSummary,
} from "@shared/types/autoDj";
import {
  AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
  AUTO_DJ_ANALYZER_VERSION,
} from "@shared/types/autoDj";
import { playerLog } from "@main/utils/logger";
import { getDb } from "@main/database";

const MAX_CACHE_ENTRIES = 5_000;
const SUMMARY_QUERY_CHUNK = 400;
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

const summaryFromAnalysis = (analysis: TrackAnalysis): TrackAnalysisSummary => {
  const bpm = analysis.beatGrid?.bpm ?? analysis.bpm;
  return {
    fingerprint: analysis.fingerprint,
    bpm: Number.isFinite(bpm) ? bpm : 0,
    bpmConfidence: analysis.bpmConfidence,
    camelot: analysis.key?.camelot ?? null,
    energy: analysis.energy,
    durationMs: analysis.durationMs,
  };
};

const isValidCamelot = (number: unknown, letter: unknown): boolean =>
  isFiniteNumber(number) &&
  Number.isInteger(number) &&
  number >= 1 &&
  number <= 12 &&
  (letter === "A" || letter === "B");

const updateSummaryColumns = (fingerprint: string, analysis: TrackAnalysis): void => {
  const summary = summaryFromAnalysis(analysis);
  const camelot = summary.camelot;
  getDb()
    .prepare(
      `UPDATE auto_dj_analysis
       SET bpm = ?, bpm_confidence = ?, camelot_number = ?, camelot_letter = ?,
           energy = ?, duration_ms = ?
       WHERE fingerprint = ?`,
    )
    .run(
      summary.bpm,
      summary.bpmConfidence,
      camelot?.number ?? null,
      camelot?.letter ?? null,
      summary.energy,
      summary.durationMs,
      fingerprint,
    );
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

interface SummaryRow {
  fingerprint: string;
  bpm: number | null;
  bpm_confidence: number | null;
  camelot_number: number | null;
  camelot_letter: string | null;
  energy: number | null;
  duration_ms: number | null;
  legacy_data: string | null;
}

/**
 * 批量读取轻量分析摘要，用于整队列候选检索
 * @param fingerprints - 候选音轨指纹列表
 * @returns 以指纹为键的摘要映射
 */
export const getAnalysisSummaries = (
  fingerprints: readonly string[],
): Record<string, TrackAnalysisSummary> => {
  const result: Record<string, TrackAnalysisSummary> = {};
  const unique = [...new Set(fingerprints.filter((value) => typeof value === "string" && value))];
  if (unique.length === 0) return result;
  try {
    const database = getDb();
    for (let offset = 0; offset < unique.length; offset += SUMMARY_QUERY_CHUNK) {
      const chunk = unique.slice(offset, offset + SUMMARY_QUERY_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = database
        .prepare(
          `SELECT fingerprint, bpm, bpm_confidence, camelot_number, camelot_letter,
                  energy, duration_ms,
                  CASE WHEN bpm IS NULL THEN data ELSE NULL END AS legacy_data
           FROM auto_dj_analysis
           WHERE fingerprint IN (${placeholders})
             AND schema_version = ? AND analyzer_version = ?`,
        )
        .all(
          ...chunk,
          AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
          AUTO_DJ_ANALYZER_VERSION,
        ) as SummaryRow[];
      for (const row of rows) {
        if (
          isFiniteNumber(row.bpm) &&
          isFiniteNumber(row.bpm_confidence) &&
          isFiniteNumber(row.energy) &&
          isFiniteNumber(row.duration_ms)
        ) {
          const camelot: CamelotKey | null = isValidCamelot(
            row.camelot_number,
            row.camelot_letter,
          )
            ? {
                number: row.camelot_number as number,
                letter: row.camelot_letter as CamelotLetter,
                code: `${row.camelot_number}${row.camelot_letter}`,
              }
            : null;
          result[row.fingerprint] = {
            fingerprint: row.fingerprint,
            bpm: row.bpm,
            bpmConfidence: row.bpm_confidence,
            camelot,
            energy: row.energy,
            durationMs: row.duration_ms,
          };
          continue;
        }
        if (!row.legacy_data) continue;
        try {
          const parsed: unknown = JSON.parse(row.legacy_data);
          if (!isValidAnalysis(parsed) || parsed.fingerprint !== row.fingerprint) continue;
          updateSummaryColumns(row.fingerprint, parsed);
          result[row.fingerprint] = summaryFromAnalysis(parsed);
        } catch {
          // 损坏的旧行跳过，不影响其余候选
        }
      }
    }
  } catch (error) {
    playerLog.warn("读取 Auto DJ 分析摘要失败", error);
  }
  return result;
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
    const summary = summaryFromAnalysis(analysis);
    const camelot = summary.camelot;
    database.transaction(() => {
      database
        .prepare(
          `INSERT INTO auto_dj_analysis
             (fingerprint, schema_version, analyzer_version, track_id, data, analyzed_at,
              last_used_at, bpm, bpm_confidence, camelot_number, camelot_letter, energy, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(fingerprint) DO UPDATE SET
             schema_version = excluded.schema_version,
             analyzer_version = excluded.analyzer_version,
             track_id = excluded.track_id,
             data = excluded.data,
             analyzed_at = excluded.analyzed_at,
             last_used_at = excluded.last_used_at,
             bpm = excluded.bpm,
             bpm_confidence = excluded.bpm_confidence,
             camelot_number = excluded.camelot_number,
             camelot_letter = excluded.camelot_letter,
             energy = excluded.energy,
             duration_ms = excluded.duration_ms`,
        )
        .run(
          analysis.fingerprint,
          analysis.schemaVersion,
          analysis.analyzerVersion,
          trackId,
          JSON.stringify(analysis),
          analysis.analyzedAt,
          now,
          summary.bpm,
          summary.bpmConfidence,
          camelot?.number ?? null,
          camelot?.letter ?? null,
          summary.energy,
          summary.durationMs,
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
