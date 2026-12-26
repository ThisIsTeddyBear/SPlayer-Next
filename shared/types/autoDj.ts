import type { Track, TrackDetail } from "./player";

/** 分析缓存数据结构版本，结构调整时递增 */
export const AUTO_DJ_ANALYSIS_SCHEMA_VERSION = 1;

/** 原生分析算法版本，算法变更时递增 */
export const AUTO_DJ_ANALYZER_VERSION = "splayer-dsp-1";

export type CamelotLetter = "A" | "B";

export interface CamelotKey {
  number: number;
  letter: CamelotLetter;
  code: string;
}

export type MusicalMode = "major" | "minor";

export interface MusicalKey {
  /** 音高类，0 = C，11 = B */
  tonic: number;
  mode: MusicalMode;
  name: string;
  camelot: CamelotKey;
}

export interface BeatGrid {
  bpm: number;
  beatIntervalMs: number;
  /** 第一拍相对曲目起点的毫秒位置 */
  firstBeatMs: number;
  /** 第一小节强拍相对曲目起点的毫秒位置 */
  downbeatFirstBeatMs: number;
  beatsPerBar: number;
  confidence: number;
}

export interface VocalSegment {
  startMs: number;
  endMs: number;
  activity: number;
}

export interface VocalActivity {
  confidence: number;
  segments: VocalSegment[];
}

export type SongSectionType =
  | "intro"
  | "verse"
  | "prechorus"
  | "chorus"
  | "bridge"
  | "instrumental"
  | "breakdown"
  | "build"
  | "outro"
  | "unknown";

export interface SongSection {
  type: SongSectionType;
  startMs: number;
  endMs: number;
  energy: number;
  vocalActivity: number;
}

export interface StructureAnalysis {
  sections: SongSection[];
  introEndMs: number;
  outroStartMs: number;
  confidence: number;
}

export interface TrackAnalysis {
  schemaVersion: number;
  analyzerVersion: string;
  fingerprint: string;
  durationMs: number;
  bpm: number;
  bpmConfidence: number;
  beatGrid: BeatGrid | null;
  key: MusicalKey | null;
  keyConfidence: number;
  /** 0..1 */
  energy: number;
  loudnessLufs: number;
  dynamicRangeDb: number;
  structure: StructureAnalysis;
  vocal: VocalActivity;
  analyzedAt: number;
}

/** 轻量分析摘要，用于整队列候选检索与排序 */
export interface TrackAnalysisSummary {
  fingerprint: string;
  bpm: number;
  bpmConfidence: number;
  camelot: CamelotKey | null;
  energy: number;
  durationMs: number;
}

export type AutoDjMode = "smart" | "party" | "chill" | "energy" | "discovery";

export type EnergyDirection = "auto" | "rise" | "fall";

export type TrackLengthMode = "full" | "smart" | "quick";

export type TransitionBars = 2 | 4 | 8 | 16;

export type TransitionDurationSetting = "auto" | TransitionBars;

export interface AutoDjSettings {
  enabled: boolean;
  mode: AutoDjMode;
  trackLength: TrackLengthMode;
  transitionBars: TransitionDurationSetting;
  beatMatching: boolean;
  harmonicMixing: boolean;
}

export interface AutoDjScoreWeights {
  bpm: number;
  harmonic: number;
  energy: number;
  genre: number;
  preference: number;
}

export interface AutoDjModeProfile {
  id: AutoDjMode;
  weights: AutoDjScoreWeights;
  preferredBars: TransitionBars;
  minBars: TransitionBars;
  maxBars: TransitionBars;
  /** 目标能量偏移，正值推向更高能量 */
  energyTargetBias: number;
  /** 是否允许探索陌生曲目 */
  discovery: boolean;
  /** 抖动幅度，受控随机 */
  randomness: number;
  /** 对近期播放过的歌手/曲目的惩罚系数 */
  repetitionPenalty: number;
}

export type TransitionKind = "beatmatched" | "crossfade" | "gapless" | "normal";

export type DjDeckId = "a" | "b";

export interface AutoDjTransitionPlan {
  kind: TransitionKind;
  incomingDeck: DjDeckId;
  outgoingDeck: DjDeckId;
  transitionBars: number;
  transitionDurationMs: number;
  /** 当前曲目开始混出的源时间位置（毫秒） */
  mixStartMs: number;
  /** 下一首曲目切入的源时间位置（毫秒） */
  incomingStartMs: number;
  /** 下一首适配当前曲目 BPM 的速度倍率，1 表示不变速 */
  incomingTempoRatio: number;
  /** 混音结束后恢复原速的时长 */
  restoreTempoMs: number;
  beatMatched: boolean;
  phraseAligned: boolean;
  bassSwap: boolean;
  vocalDucking: boolean;
  fadeCurveExponent: number;
  loudnessGainOutgoing: number;
  loudnessGainIncoming: number;
  outgoingDurationMs: number;
  incomingDurationMs: number;
  confidence: number;
  fallbackChain: TransitionKind[];
}

export interface AutoDjTransitionRequest extends AutoDjTransitionPlan {
  outgoingTrackId: string;
  incomingTrackId: string;
}

export interface AutoDjDeckLoadPayload {
  deck: DjDeckId;
  source: string;
  track?: Track;
  trackId?: string;
  startMs?: number;
  gain?: number;
  tempo?: number;
  activate?: boolean;
}

export interface AutoDjPrepareNextRequest {
  source: string;
  track?: Track;
  trackId?: string;
  startMs: number;
  gain: number;
  tempo: number;
}

export interface AutoDjPrepareNextResult {
  deck: DjDeckId;
}

export type AutoDjEnginePhase = "idle" | "playing" | "mixing" | "ended";

export interface AutoDjDeckStatus {
  loaded: boolean;
  source?: string;
  trackId?: string;
  positionMs: number;
  durationMs: number;
  gain: number;
  tempo: number;
}

export interface AutoDjEngineStatus {
  state: "idle" | "playing" | "paused" | "stopped";
  activeDeck: DjDeckId;
  phase: AutoDjEnginePhase;
  positionMs: number;
  durationMs: number;
  transitionProgress: number;
  transitionKind?: string;
  deckA: AutoDjDeckStatus;
  deckB: AutoDjDeckStatus;
  activeTrackId?: string;
}

export interface AutoDjHandoff {
  deck: DjDeckId;
  source: string;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  trackId?: string;
  track?: Track;
  detail?: TrackDetail;
}

export type AutoDjEventType =
  | "stateChanged"
  | "position"
  | "transitionStarted"
  | "transitionCompleted"
  | "ended"
  | "sourceError"
  | "outputFailed"
  | "seeked"
  | "disabled";

export interface AutoDjEvent {
  type: AutoDjEventType;
  state?: "playing" | "paused" | "stopped" | "idle";
  activeDeck?: DjDeckId;
  phase?: AutoDjEnginePhase;
  positionMs?: number;
  durationMs?: number;
  progress?: number;
  transitionKind?: string;
  trackId?: string;
  outgoingTrackId?: string;
  incomingTrackId?: string;
  source?: string;
  track?: Track;
  detail?: TrackDetail;
  error?: string;
}

export interface AutoDjEnablePayload {
  source: string;
  track?: Track;
  trackId?: string;
  positionMs?: number;
  durationMs?: number;
  playing?: boolean;
  volume?: number;
  gain?: number;
}

export interface AutoDjDisableResult {
  handoff: AutoDjHandoff | null;
}

export interface AutoDjAnalyzeRequest {
  source: string;
  fingerprint: string;
}

export interface AutoDjRankingContext {
  energyDirection?: EnergyDirection;
  currentTrack: Track;
  currentAnalysis: TrackAnalysis | null;
  mode: AutoDjMode;
  harmonicMixing: boolean;
  beatMatching: boolean;
  recentTrackIds: string[];
  recentArtists: string[];
  recentGenres: string[];
  /** 确定性随机种子 */
  seed: number;
  /** 已播放次数，用于 Discovery 模式 */
  playCounts: Record<string, number>;
}

export interface AutoDjCandidate {
  track: Track;
  queueIndex: number;
  analysis: TrackAnalysis | null;
  summary?: TrackAnalysisSummary | null;
}

export interface AutoDjScoreBreakdown {
  bpm: number;
  harmonic: number;
  energy: number;
  genre: number;
  preference: number;
}

export interface AutoDjRankedCandidate {
  track: Track;
  queueIndex: number;
  analysis: TrackAnalysis | null;
  score: number;
  breakdown: AutoDjScoreBreakdown;
  reasons: string[];
}

export interface AutoDjUpcomingState {
  compatibility: Pick<AutoDjScoreBreakdown, "bpm" | "harmonic" | "energy"> | null;
  track: Track;
  queueIndex: number;
  analysis: TrackAnalysis | null;
  plan: AutoDjTransitionPlan | null;
  source: string;
}

export interface AutoDjRuntimeState {
  enabled: boolean;
  engineActive: boolean;
  phase: "idle" | "preparing" | "armed" | "mixing" | "error";
  currentAnalysis: TrackAnalysis | null;
  upcoming: AutoDjUpcomingState | null;
  transitionProgress: number;
  error: string | null;
}

export interface AutoDjApi {
  analyze: (
    source: string,
    fingerprint: string,
    trackId: string,
    cueStartMs?: number,
    cueEndMs?: number,
  ) => Promise<import("./player").IpcResponse<TrackAnalysis>>;
  getCachedAnalysis: (
    fingerprint: string,
  ) => Promise<import("./player").IpcResponse<TrackAnalysis | null>>;
  getSummaries: (
    fingerprints: string[],
  ) => Promise<import("./player").IpcResponse<Record<string, TrackAnalysisSummary>>>;
  cancelPendingAnalyses: () => Promise<import("./player").IpcResponse>;
  clearAnalysisCache: () => Promise<import("./player").IpcResponse>;
  setArmed: (armed: boolean) => Promise<import("./player").IpcResponse>;
  enable: (
    payload: AutoDjEnablePayload,
  ) => Promise<import("./player").IpcResponse<AutoDjEngineStatus>>;
  disable: () => Promise<import("./player").IpcResponse<AutoDjDisableResult>>;
  loadDeck: (payload: AutoDjDeckLoadPayload) => Promise<import("./player").IpcResponse>;
  prepareNext: (
    payload: AutoDjPrepareNextRequest,
  ) => Promise<import("./player").IpcResponse<AutoDjPrepareNextResult>>;
  scheduleTransition: (
    plan: AutoDjTransitionRequest,
  ) => Promise<import("./player").IpcResponse>;
  cancelTransition: () => Promise<import("./player").IpcResponse>;
  seekActive: (positionMs: number) => Promise<import("./player").IpcResponse>;
  getStatus: () => Promise<import("./player").IpcResponse<AutoDjEngineStatus>>;
  onEvent: (callback: (event: AutoDjEvent) => void) => () => void;
}
