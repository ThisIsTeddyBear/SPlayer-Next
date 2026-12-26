import type { SongSectionType, TrackAnalysis, TrackAnalysisSummary } from "@shared/types/autoDj";
import {
  AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
  AUTO_DJ_ANALYZER_VERSION,
} from "@shared/types/autoDj";
import type { JsTrackAnalysis } from "@splayer/audio-engine";
import { getEngine } from "@main/services/engine";
import { playerLog } from "@main/utils/logger";
import {
  clearAutoDjAnalysisCache,
  getAnalysisSummaries,
  getAutoDjAnalysisCacheGeneration,
  getCachedAnalysis,
  setCachedAnalysis,
} from "./analysisCache";

const MAX_CONCURRENT_ANALYSES = 2;
const MAX_PENDING_ANALYSES = 24;

interface AnalysisJob {
  cueStartMs?: number;
  cueEndMs?: number;
  source: string;
  fingerprint: string;
  trackId: string;
  resolve: (value: TrackAnalysis | null) => void;
}

const pendingByFingerprint = new Map<string, Promise<TrackAnalysis | null>>();
const queue: AnalysisJob[] = [];
let running = 0;

const SECTION_TYPES: SongSectionType[] = [
  "intro",
  "verse",
  "prechorus",
  "chorus",
  "bridge",
  "instrumental",
  "breakdown",
  "build",
  "outro",
  "unknown",
];

const normalizeAnalysis = (raw: JsTrackAnalysis, fingerprint: string): TrackAnalysis => ({
  schemaVersion: AUTO_DJ_ANALYSIS_SCHEMA_VERSION,
  analyzerVersion: AUTO_DJ_ANALYZER_VERSION,
  fingerprint,
  durationMs: raw.durationMs,
  bpm: raw.bpm,
  bpmConfidence: raw.bpmConfidence,
  beatGrid: raw.beatGrid
    ? {
        bpm: raw.beatGrid.bpm,
        beatIntervalMs: raw.beatGrid.beatIntervalMs,
        firstBeatMs: raw.beatGrid.firstBeatMs,
        downbeatFirstBeatMs: raw.beatGrid.downbeatFirstBeatMs,
        beatsPerBar: raw.beatGrid.beatsPerBar,
        confidence: raw.beatGrid.confidence,
      }
    : null,
  key: raw.key
    ? {
        tonic: raw.key.tonic,
        mode: raw.key.mode === "minor" ? "minor" : "major",
        name: raw.key.name,
        camelot: {
          number: raw.key.camelot.number,
          letter: raw.key.camelot.letter === "A" ? "A" : "B",
          code: raw.key.camelot.code,
        },
      }
    : null,
  keyConfidence: raw.keyConfidence,
  energy: raw.energy,
  loudnessLufs: raw.loudnessLufs,
  dynamicRangeDb: raw.dynamicRangeDb,
  structure: {
    sections: raw.structure.sections.map((section) => ({
      type: SECTION_TYPES.includes(section.sectionType as SongSectionType)
        ? (section.sectionType as SongSectionType)
        : "unknown",
      startMs: section.startMs,
      endMs: section.endMs,
      energy: section.energy,
      vocalActivity: section.vocalActivity,
    })),
    introEndMs: raw.structure.introEndMs,
    outroStartMs: raw.structure.outroStartMs,
    confidence: raw.structure.confidence,
  },
  vocal: {
    confidence: raw.vocal.confidence,
    segments: raw.vocal.segments.map((segment) => ({
      startMs: segment.startMs,
      endMs: segment.endMs,
      activity: segment.activity,
    })),
  },
  analyzedAt: raw.analyzedAt,
});

const runJob = (job: AnalysisJob): void => {
  running++;
  const generation = getAutoDjAnalysisCacheGeneration();
  let native: Promise<JsTrackAnalysis>;
  try {
    native = getEngine().analyzeAudio(
      job.source,
      job.fingerprint,
      job.cueStartMs,
      job.cueEndMs,
    );
  } catch (error) {
    playerLog.warn(`Auto DJ analysis unavailable for ${job.trackId}:`, error);
    running--;
    pendingByFingerprint.delete(job.fingerprint);
    job.resolve(null);
    drainQueue();
    return;
  }
  void native
    .then((raw) => {
      const analysis = normalizeAnalysis(raw, job.fingerprint);
      setCachedAnalysis(analysis, job.trackId, generation);
      return analysis;
    })
    .catch((error) => {
      playerLog.warn(`Auto DJ analysis failed for ${job.trackId}:`, error);
      return null;
    })
    .then((analysis) => {
      pendingByFingerprint.delete(job.fingerprint);
      job.resolve(analysis);
    })
    .finally(() => {
      running--;
      drainQueue();
    });
};

const drainQueue = (): void => {
  while (running < MAX_CONCURRENT_ANALYSES && queue.length > 0) {
    const job = queue.shift();
    if (job) runJob(job);
  }
};

/**
 * 异步分析音源并写入版本化缓存，同一指纹的并发请求会复用同一任务
 * @param source - 可直接解码的音源地址/路径
 * @param fingerprint - 音轨指纹（缓存键）
 * @param trackId - 音轨 ID
 * @param cueStartMs - 分轨起点（毫秒）
 * @param cueEndMs - 分轨终点（毫秒）
 * @returns 分析结果，失败时返回 null 由调用方降级
 */
export const analyzeForAutoDj = (
  source: string,
  fingerprint: string,
  trackId: string,
  cueStartMs?: number,
  cueEndMs?: number,
): Promise<TrackAnalysis | null> => {
  if (!source || !fingerprint) return Promise.resolve(null);
  const cached = getCachedAnalysis(fingerprint);
  if (cached) return Promise.resolve(cached);
  const existing = pendingByFingerprint.get(fingerprint);
  if (existing) return existing;
  if (queue.length >= MAX_PENDING_ANALYSES) {
    playerLog.warn("Auto DJ analysis queue is full; dropping request");
    return Promise.resolve(null);
  }
  let job!: AnalysisJob;
  const promise = new Promise<TrackAnalysis | null>((resolve) => {
    job = { source, fingerprint, trackId, cueStartMs, cueEndMs, resolve };
  });
  pendingByFingerprint.set(fingerprint, promise);
  queue.push(job);
  drainQueue();
  return promise;
};

export const getCachedAutoDjAnalysis = (fingerprint: string): TrackAnalysis | null => {
  return getCachedAnalysis(fingerprint) ?? null;
};

export const getCachedAutoDjSummaries = (
  fingerprints: readonly string[],
): Record<string, TrackAnalysisSummary> => {
  return getAnalysisSummaries(fingerprints);
};

/** 丢弃尚未开始的分析任务，避免快速切歌时旧候选占满队列 */
export const cancelPendingAutoDjAnalyses = (): void => {
  const pending = queue.splice(0, queue.length);
  for (const job of pending) {
    pendingByFingerprint.delete(job.fingerprint);
    job.resolve(null);
  }
};

export const clearAutoDjAnalysis = (): void => {
  clearAutoDjAnalysisCache();
};
