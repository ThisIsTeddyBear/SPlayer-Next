import { describe, expect, it } from "vitest";
import type { BeatGrid, TrackAnalysis } from "../types/autoDj";
import type { Track } from "../types/player";
import { getModeProfile } from "./autoDjModes";
import { camelotFromTonic } from "./camelot";
import { rankCandidates } from "./autoDjRanking";

const grid = (bpm: number): BeatGrid => ({
  bpm,
  beatIntervalMs: 60000 / bpm,
  firstBeatMs: 0,
  downbeatFirstBeatMs: 0,
  beatsPerBar: 4,
  confidence: 0.9,
});

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  source: "local",
  title: `Track ${id}`,
  artists: [{ name: `Artist ${id}` }],
  duration: 180_000,
  ...overrides,
});

const makeAnalysis = (
  bpm: number,
  overrides: Partial<TrackAnalysis> = {},
): TrackAnalysis => ({
  schemaVersion: 1,
  analyzerVersion: "test",
  fingerprint: `fp-${bpm}`,
  durationMs: 180_000,
  bpm,
  bpmConfidence: 0.9,
  beatGrid: grid(bpm),
  key: {
    tonic: 9,
    mode: "minor",
    name: "A minor",
    camelot: camelotFromTonic(9, "minor"),
  },
  keyConfidence: 0.8,
  energy: 0.6,
  loudnessLufs: -14,
  dynamicRangeDb: 6,
  structure: { sections: [], introEndMs: 8000, outroStartMs: 150_000, confidence: 0.6 },
  vocal: { confidence: 0.5, segments: [] },
  analyzedAt: 0,
  ...overrides,
});

const baseContext = () => ({
  currentTrack: makeTrack("current"),
  currentAnalysis: makeAnalysis(120),
  mode: "smart" as const,
  harmonicMixing: true,
  beatMatching: true,
  recentTrackIds: [],
  recentArtists: [],
  recentGenres: [],
  seed: 12345,
  playCounts: {},
});

describe("auto DJ ranking", () => {
  it("moves the energy target relative to each current song", () => {
    const choices = [0.52, 0.68].map((energy, queueIndex) => ({
      track: makeTrack(String(energy)),
      queueIndex,
      analysis: makeAnalysis(120, { energy }),
    }));
    expect(rankCandidates({ ...baseContext(), energyDirection: "rise" }, choices)[0].queueIndex).toBe(1);
    expect(rankCandidates({ ...baseContext(), energyDirection: "fall" }, choices)[0].queueIndex).toBe(0);
  });

  it("uses the documented 35/25/20/10/10 weights for Smart Mix", () => {
    const profile = getModeProfile("smart");
    expect(profile.weights).toEqual({
      bpm: 0.35,
      harmonic: 0.25,
      energy: 0.2,
      genre: 0.1,
      preference: 0.1,
    });
    const context = baseContext();
    const candidate = makeTrack("c1", { genre: "electronic" });
    const [ranked] = rankCandidates(context, [
      { track: candidate, queueIndex: 3, analysis: makeAnalysis(120) },
    ]);
    const expected =
      ranked.breakdown.bpm * 0.35 +
      ranked.breakdown.harmonic * 0.25 +
      ranked.breakdown.energy * 0.2 +
      ranked.breakdown.genre * 0.1 +
      ranked.breakdown.preference * 0.1;
    expect(ranked.score).toBeCloseTo(expected, 10);
    expect(ranked.reasons.length).toBeGreaterThan(0);
  });

  it("handles half and double BPM candidates", () => {
    const context = baseContext();
    const ranked = rankCandidates(context, [
      { track: makeTrack("same"), queueIndex: 0, analysis: makeAnalysis(120) },
      { track: makeTrack("half"), queueIndex: 1, analysis: makeAnalysis(60) },
      { track: makeTrack("double"), queueIndex: 2, analysis: makeAnalysis(240) },
      { track: makeTrack("far"), queueIndex: 3, analysis: makeAnalysis(170) },
    ]);
    const byId = Object.fromEntries(ranked.map((item) => [item.track.id, item]));
    expect(byId.same.breakdown.bpm).toBeCloseTo(1, 5);
    expect(byId.half.breakdown.bpm).toBeCloseTo(1, 5);
    expect(byId.double.breakdown.bpm).toBeCloseTo(1, 5);
    expect(byId.far.breakdown.bpm).toBeLessThan(0.2);
    expect(byId.half.reasons).toContain("bpm-match-2x");
    expect(byId.double.reasons).toContain("bpm-match-0.5x");
  });

  it("prefers Camelot-compatible keys and honors the harmonic toggle", () => {
    const harmonicContext = baseContext();
    const camelot = (number: number, letter: "A" | "B") => ({
      tonic: 0,
      mode: letter === "B" ? ("major" as const) : ("minor" as const),
      name: "test",
      camelot: { number, letter, code: `${number}${letter}` },
    });
    const ranked = rankCandidates(harmonicContext, [
      { track: makeTrack("same"), queueIndex: 0, analysis: makeAnalysis(120) },
      {
        track: makeTrack("neighbor"),
        queueIndex: 1,
        analysis: makeAnalysis(120, { key: camelot(7, "A") }),
      },
      {
        track: makeTrack("relative"),
        queueIndex: 2,
        analysis: makeAnalysis(120, { key: camelot(8, "B") }),
      },
      {
        track: makeTrack("clash"),
        queueIndex: 3,
        analysis: makeAnalysis(120, { key: camelot(3, "A") }),
      },
    ]);
    const byId = Object.fromEntries(ranked.map((item) => [item.track.id, item]));
    expect(byId.same.breakdown.harmonic).toBe(1);
    expect(byId.neighbor.breakdown.harmonic).toBeCloseTo(0.86);
    expect(byId.relative.breakdown.harmonic).toBeCloseTo(0.82);
    expect(byId.clash.breakdown.harmonic).toBeLessThan(0.2);

    const disabled = rankCandidates(
      { ...harmonicContext, harmonicMixing: false },
      [{ track: makeTrack("same"), queueIndex: 0, analysis: makeAnalysis(120) }],
    );
    expect(disabled[0].breakdown.harmonic).toBe(0.5);
  });

  it("scores energy against the mode target", () => {
    const context = { ...baseContext(), mode: "chill" as const };
    const ranked = rankCandidates(context, [
      { track: makeTrack("match"), queueIndex: 0, analysis: makeAnalysis(120, { energy: 0.44 }) },
      { track: makeTrack("high"), queueIndex: 1, analysis: makeAnalysis(120, { energy: 0.95 }) },
    ]);
    const byId = Object.fromEntries(ranked.map((item) => [item.track.id, item]));
    expect(byId.match.breakdown.energy).toBeCloseTo(1, 5);
    expect(byId.high.breakdown.energy).toBeLessThan(byId.match.breakdown.energy);

    const energyMode = rankCandidates(
      { ...baseContext(), mode: "energy" as const },
      [{ track: makeTrack("new"), queueIndex: 0, analysis: makeAnalysis(120, { energy: 0.88 }) }],
    );
    expect(energyMode[0].breakdown.energy).toBeGreaterThan(0.8);
  });

  it("treats missing metadata as neutral instead of dropping candidates", () => {
    const ranked = rankCandidates(baseContext(), [
      { track: makeTrack("no-analysis"), queueIndex: 0, analysis: null },
      {
        track: makeTrack("no-key", { artists: [] }),
        queueIndex: 1,
        analysis: makeAnalysis(120, { key: null }),
      },
    ]);
    expect(ranked).toHaveLength(2);
    const noAnalysis = ranked.find((item) => item.track.id === "no-analysis")!;
    expect(noAnalysis.breakdown.bpm).toBe(0.5);
    expect(noAnalysis.breakdown.harmonic).toBe(0.5);
    expect(noAnalysis.breakdown.energy).toBe(0.5);
    expect(noAnalysis.breakdown.genre).toBe(0.5);
    expect(noAnalysis.reasons).toContain("missing-bpm");
    const noKey = ranked.find((item) => item.track.id === "no-key")!;
    expect(noKey.breakdown.harmonic).toBe(0.5);
  });

  it("penalizes repeated artists and tracks while keeping candidates", () => {
    const context = {
      ...baseContext(),
      currentTrack: makeTrack("current", { artists: [{ name: "Same Artist" }] }),
      recentTrackIds: ["recent"],
      recentArtists: ["same artist"],
    };
    const ranked = rankCandidates(context, [
      {
        track: makeTrack("repeat-artist", { artists: [{ name: "Same Artist" }] }),
        queueIndex: 0,
        analysis: makeAnalysis(120),
      },
      {
        track: makeTrack("fresh", { artists: [{ name: "Other Artist" }] }),
        queueIndex: 1,
        analysis: makeAnalysis(120),
      },
      { track: makeTrack("recent"), queueIndex: 2, analysis: makeAnalysis(120) },
    ]);
    const byId = Object.fromEntries(ranked.map((item) => [item.track.id, item]));
    expect(byId.fresh.breakdown.preference).toBeGreaterThan(
      byId["repeat-artist"].breakdown.preference,
    );
    expect(byId.fresh.breakdown.preference).toBeGreaterThan(byId.recent.breakdown.preference);
    expect(byId["repeat-artist"].reasons.join(",")).toContain("artist-repeat");
  });

  it("is deterministic for a seed and varies with controlled randomness", () => {
    const candidates = [
      { track: makeTrack("a"), queueIndex: 0, analysis: makeAnalysis(120) },
      { track: makeTrack("b"), queueIndex: 1, analysis: makeAnalysis(120) },
    ];
    const first = rankCandidates(baseContext(), candidates);
    const second = rankCandidates(baseContext(), candidates);
    expect(first.map((item) => item.score)).toEqual(second.map((item) => item.score));
    const differentSeeds = [1, 2, 3, 4, 5].map(
      (seed) => rankCandidates({ ...baseContext(), seed }, candidates)[0].score,
    );
    expect(new Set(differentSeeds.map((value) => value.toFixed(6))).size).toBeGreaterThan(1);
  });

  it("boosts unheard tracks in Discovery mode", () => {
    const context = {
      ...baseContext(),
      mode: "discovery" as const,
      playCounts: { familiar: 5 },
    };
    const ranked = rankCandidates(context, [
      { track: makeTrack("familiar"), queueIndex: 0, analysis: makeAnalysis(120) },
      { track: makeTrack("unheard"), queueIndex: 1, analysis: makeAnalysis(120) },
    ]);
    const byId = Object.fromEntries(ranked.map((item) => [item.track.id, item]));
    expect(byId.unheard.breakdown.preference).toBeGreaterThan(
      byId.familiar.breakdown.preference,
    );
    expect(byId.unheard.reasons).toContain("discovery-new");
  });

  it("never returns the current track", () => {
    const ranked = rankCandidates(baseContext(), [
      { track: makeTrack("current"), queueIndex: 0, analysis: makeAnalysis(120) },
      { track: makeTrack("next"), queueIndex: 1, analysis: makeAnalysis(120) },
    ]);
    expect(ranked.map((item) => item.track.id)).toEqual(["next"]);
  });

  it("can rank summary-only candidates from the full-queue index", () => {
    const context = baseContext();
    const ranked = rankCandidates(context, [
      {
        track: makeTrack("compatible"),
        queueIndex: 0,
        analysis: null,
        summary: {
          fingerprint: "fp-c",
          bpm: 120,
          bpmConfidence: 0.9,
          camelot: camelotFromTonic(9, "minor"),
          energy: 0.6,
          durationMs: 180_000,
        },
      },
      {
        track: makeTrack("incompatible"),
        queueIndex: 1,
        analysis: null,
        summary: {
          fingerprint: "fp-i",
          bpm: 173,
          bpmConfidence: 0.9,
          camelot: camelotFromTonic(2, "major"),
          energy: 0.2,
          durationMs: 180_000,
        },
      },
    ]);
    expect(ranked[0].track.id).toBe("compatible");
    expect(ranked[0].breakdown.bpm).toBeCloseTo(1, 5);
    expect(ranked[0].breakdown.harmonic).toBe(1);
    expect(ranked[0].reasons).not.toContain("missing-bpm");
  });
});
