import { describe, expect, it } from "vitest";
import type { BeatGrid, TrackAnalysis } from "../types/autoDj";
import { getModeProfile } from "./autoDjModes";
import {
  alignToBeat,
  alignToDownbeat,
  barDurationMs,
  computeTempoRatio,
  foldBpmToReference,
  planTransition,
  resolveTransitionBars,
  vocalActivityAt,
  vocalOverlapScore,
} from "./autoDjPlanner";

const makeGrid = (bpm: number, confidence = 0.9, firstBeatMs = 0): BeatGrid => ({
  bpm,
  beatIntervalMs: 60000 / bpm,
  firstBeatMs,
  downbeatFirstBeatMs: firstBeatMs,
  beatsPerBar: 4,
  confidence,
});

const makeAnalysis = (overrides: Partial<TrackAnalysis> = {}): TrackAnalysis => {
  const bpm = overrides.bpm ?? overrides.beatGrid?.bpm ?? 120;
  const grid = makeGrid(bpm);
  return {
    schemaVersion: 1,
    analyzerVersion: "test",
    fingerprint: "fp",
    durationMs: 180_000,
    bpm,
    bpmConfidence: 0.9,
    beatGrid: grid,
    key: null,
    keyConfidence: 0.8,
    energy: 0.6,
    loudnessLufs: -14,
    dynamicRangeDb: 6,
    structure: {
      sections: [],
      introEndMs: 12_000,
      outroStartMs: 150_000,
      confidence: 0.7,
    },
    vocal: { confidence: 0.5, segments: [] },
    analyzedAt: 0,
    ...overrides,
  };
};

describe("auto DJ timing helpers", () => {
  it("calculates bar duration and folds half/double BPM", () => {
    expect(barDurationMs(120)).toBe(2000);
    expect(barDurationMs(0)).toBe(2000);
    expect(foldBpmToReference(60, 120)).toEqual({ effectiveBpm: 120, multiplier: 2 });
    expect(foldBpmToReference(240, 120)).toEqual({ effectiveBpm: 120, multiplier: 0.5 });
    expect(computeTempoRatio(120, 124)?.ratio).toBeCloseTo(120 / 124, 5);
    expect(computeTempoRatio(120, 60)?.ratio).toBe(1);
    expect(computeTempoRatio(120, 140)).toBeNull();
  });

  it("aligns beats, downbeats and phrase boundaries", () => {
    const grid = makeGrid(120);
    expect(alignToBeat(grid, 1)).toBe(500);
    expect(alignToDownbeat(grid, 1)).toBe(2000);
    expect(alignToBeat(grid, 500)).toBe(500);
  });

  it("resolves adaptive transition bars", () => {
    const smart = getModeProfile("smart");
    const analysis = makeAnalysis();
    expect(resolveTransitionBars("auto", smart, 120, analysis, 180_000)).toBeGreaterThanOrEqual(2);
    expect(resolveTransitionBars(4, smart, 120, analysis, 180_000)).toBe(4);
    expect(resolveTransitionBars("auto", smart, 160, analysis, 180_000)).toBe(4);
    const shortAnalysis = makeAnalysis({
      structure: { sections: [], introEndMs: 0, outroStartMs: 15_000, confidence: 0.4 },
    });
    expect(resolveTransitionBars("auto", smart, 120, shortAnalysis, 20_000)).toBe(2);
    const chill = getModeProfile("chill");
    expect(resolveTransitionBars("auto", chill, 100, analysis, 180_000)).toBe(16);
  });

  it("computes vocal activity and overlap", () => {
    const analysis = makeAnalysis({
      vocal: {
        confidence: 0.5,
        segments: [{ startMs: 10_000, endMs: 20_000, activity: 0.8 }],
      },
    });
    expect(vocalActivityAt(analysis, 15_000)).toBeCloseTo(0.8);
    expect(vocalActivityAt(analysis, 5_000)).toBe(0);
    expect(vocalOverlapScore(analysis, 10_000, analysis, 10_000, 4_000)).toBeGreaterThan(0.5);
    expect(vocalOverlapScore(analysis, 0, analysis, 0, 4_000)).toBe(0);
  });
});

describe("planTransition", () => {
  it("builds a beat-matched 8-bar plan by default", () => {
    const current = makeAnalysis({ bpm: 120, beatGrid: makeGrid(120) });
    const next = makeAnalysis({ bpm: 124, beatGrid: makeGrid(124), durationMs: 200_000 });
    const plan = planTransition({
      currentAnalysis: current,
      nextAnalysis: next,
      currentDurationMs: 180_000,
      nextDurationMs: 200_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.kind).toBe("beatmatched");
    expect(plan.beatMatched).toBe(true);
    expect(plan.transitionBars).toBe(8);
    expect(plan.transitionDurationMs).toBeCloseTo(16_000, 0);
    expect(plan.incomingTempoRatio).toBeCloseTo(120 / 124, 4);
    expect(plan.restoreTempoMs).toBeGreaterThan(0);
    expect(plan.bassSwap).toBe(true);
    expect(plan.mixStartMs).toBeGreaterThan(90_000);
    expect(plan.mixStartMs + plan.transitionDurationMs).toBeLessThanOrEqual(180_000 + 1);
    expect(plan.incomingStartMs).toBeLessThanOrEqual(45_000);
  });

  it("respects manual transition bar selection", () => {
    const plan = planTransition({
      currentAnalysis: makeAnalysis(),
      nextAnalysis: makeAnalysis(),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: 4, beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("party"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.transitionBars).toBe(4);
    expect(plan.transitionDurationMs).toBeCloseTo(8_000, 0);
  });

  it("handles half/double BPM as beat-matched", () => {
    const plan = planTransition({
      currentAnalysis: makeAnalysis({ bpm: 120, beatGrid: makeGrid(120) }),
      nextAnalysis: makeAnalysis({
        bpm: 60,
        beatGrid: makeGrid(60),
        durationMs: 180_000,
      }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.kind).toBe("beatmatched");
    expect(plan.incomingTempoRatio).toBeCloseTo(1, 5);
  });

  it("falls back to crossfade when tempo gap exceeds 5% or confidence is low", () => {
    const far = planTransition({
      currentAnalysis: makeAnalysis({ bpm: 120, beatGrid: makeGrid(120) }),
      nextAnalysis: makeAnalysis({ bpm: 140, beatGrid: makeGrid(140) }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(far.kind).toBe("crossfade");
    expect(far.incomingTempoRatio).toBe(1);
    expect(far.beatMatched).toBe(false);

    const lowConfidence = planTransition({
      currentAnalysis: makeAnalysis({ bpmConfidence: 0.1 }),
      nextAnalysis: makeAnalysis({ bpmConfidence: 0.1 }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(lowConfidence.kind).toBe("crossfade");

    const beatMatchingOff = planTransition({
      currentAnalysis: makeAnalysis(),
      nextAnalysis: makeAnalysis(),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: false, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(beatMatchingOff.kind).toBe("crossfade");
  });

  it("falls back to gapless when analysis is missing", () => {
    const plan = planTransition({
      currentAnalysis: null,
      nextAnalysis: null,
      currentDurationMs: 180_000,
      nextDurationMs: 0,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.kind).toBe("gapless");
    expect(plan.transitionDurationMs).toBe(0);
    expect(plan.incomingStartMs).toBe(0);
    expect(plan.loudnessGainOutgoing).toBe(1);
  });

  it("shortens automatic fades when both vocals are sustained", () => {
    const vocal = {
      confidence: 0.8,
      segments: [{ startMs: 0, endMs: 180_000, activity: 0.95 }],
    };
    const plan = planTransition({
      currentAnalysis: makeAnalysis({ vocal }),
      nextAnalysis: makeAnalysis({ vocal }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.transitionBars).toBe(2);
    expect(plan.transitionDurationMs).toBe(4000);
    expect(plan.vocalDucking).toBe(true);
  });

  it("notices vocal overlap and applies ducking", () => {
    const vocal = {
      confidence: 0.5,
      segments: [{ startMs: 0, endMs: 200_000, activity: 0.9 }],
    };
    const plan = planTransition({
      currentAnalysis: makeAnalysis({ vocal }),
      nextAnalysis: makeAnalysis({ vocal }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: 4, beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.vocalDucking).toBe(true);
    expect(plan.transitionBars).toBe(4);
  });

  it("normalizes loudness and clamps extreme gain", () => {
    const normal = planTransition({
      currentAnalysis: makeAnalysis({ loudnessLufs: -14 }),
      nextAnalysis: makeAnalysis({ loudnessLufs: -30 }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: 4, beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(normal.loudnessGainOutgoing).toBeCloseTo(1, 5);
    expect(normal.loudnessGainIncoming).toBeCloseTo(1.8, 3);
    const quiet = planTransition({
      currentAnalysis: makeAnalysis({ loudnessLufs: -4 }),
      nextAnalysis: makeAnalysis({ loudnessLufs: -60 }),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: 4, beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(quiet.loudnessGainOutgoing).toBeGreaterThanOrEqual(0.5);
    expect(quiet.loudnessGainOutgoing).toBeLessThanOrEqual(1.8);
  });

  it("includes the full fallback chain", () => {
    const plan = planTransition({
      currentAnalysis: makeAnalysis(),
      nextAnalysis: makeAnalysis(),
      currentDurationMs: 180_000,
      nextDurationMs: 180_000,
      settings: { transitionBars: "auto", beatMatching: true, harmonicMixing: true },
      profile: getModeProfile("smart"),
      outgoingDeck: "a",
      incomingDeck: "b",
    });
    expect(plan.fallbackChain).toEqual(["beatmatched", "crossfade", "gapless", "normal"]);
  });
});
