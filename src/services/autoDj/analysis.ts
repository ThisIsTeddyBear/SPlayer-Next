import type { Track } from "@shared/types/player";
import type { TrackAnalysis } from "@shared/types/autoDj";
import { AUTO_DJ_ANALYSIS_SCHEMA_VERSION } from "@shared/types/autoDj";
import { useAutoDjStore } from "@/stores/autoDj";

const MAX_MEMORY_CACHE_ENTRIES = 200;
const analysisMemoryCache = new Map<string, TrackAnalysis>();

/** 稳定 FNV-1a 哈希，用于分析缓存键 */
export const hashString = (value: string): string => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, "0");
};

/**
 * 构建与音源身份一致的指纹，不包含会过期的流地址
 * @param track - 音轨
 * @returns 分析缓存指纹
 */
export const buildAnalysisFingerprint = (track: Track): string => {
  const parts = [
    `v${AUTO_DJ_ANALYSIS_SCHEMA_VERSION}`,
    track.source,
    track.id,
    track.serverId ?? "",
    track.originalId ?? "",
    track.mediaId ?? "",
    track.path ?? "",
    track.cueAudioPath ?? "",
    track.cueStartMs ?? "",
    track.cueEndMs ?? "",
    track.fileSize ?? "",
    track.mtime ?? "",
  ];
  return `dj_${hashString(parts.join("\u0000"))}`;
};

const rememberAnalysis = (fingerprint: string, analysis: TrackAnalysis): void => {
  analysisMemoryCache.delete(fingerprint);
  analysisMemoryCache.set(fingerprint, analysis);
  while (analysisMemoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = analysisMemoryCache.keys().next().value;
    if (!oldest) break;
    analysisMemoryCache.delete(oldest);
  }
};

/**
 * 仅读取缓存（内存 + 主进程持久化），不触发解码分析
 * @param track - 音轨
 * @returns 已缓存的分析结果
 */
export const getCachedTrackAnalysis = async (track: Track): Promise<TrackAnalysis | null> => {
  const fingerprint = buildAnalysisFingerprint(track);
  const cached = analysisMemoryCache.get(fingerprint);
  if (cached) return cached;
  try {
    const result = await window.api.autoDj.getCachedAnalysis(fingerprint);
    if (!result.success || !result.data) return null;
    const analysis = { ...result.data, fingerprint };
    rememberAnalysis(fingerprint, analysis);
    return analysis;
  } catch {
    return null;
  }
};

/**
 * 查询分析结果：先命中内存缓存，再交由主进程版本化持久化缓存/原生分析
 * @param track - 音轨
 * @param source - 可解码音源
 * @returns 分析结果，失败时为 null（由调用方降级）
 */
export const analyzeTrackForAutoDj = async (
  track: Track,
  source: string,
): Promise<TrackAnalysis | null> => {
  const cached = await getCachedTrackAnalysis(track);
  if (cached) return cached;
  if (!source) return null;
  const fingerprint = buildAnalysisFingerprint(track);
  try {
    const result = await window.api.autoDj.analyze(source, fingerprint, track.id);
    if (!result.success || !result.data) return null;
    const analysis = { ...result.data, fingerprint };
    rememberAnalysis(fingerprint, analysis);
    return analysis;
  } catch (error) {
    console.warn("[autoDj] analysis failed", error);
    return null;
  }
};

export const clearAnalysisMemoryCache = (): void => {
  analysisMemoryCache.clear();
};

export const syncCurrentAnalysis = (analysis: TrackAnalysis | null): void => {
  useAutoDjStore().currentAnalysis = analysis;
};
