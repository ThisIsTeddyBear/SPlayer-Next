import { describe, expect, it } from "vitest";
import type { Track } from "@shared/types/player";
import { buildAnalysisFingerprint, hashString } from "./analysis";

const baseTrack: Track = {
  id: "local:/music/song.flac",
  source: "local",
  path: "/music/song.flac",
  title: "Song",
  artists: [{ name: "Artist" }],
  duration: 180_000,
  fileSize: 12345,
  mtime: 1000,
};

describe("auto DJ analysis fingerprint", () => {
  it("is stable for identical audio identity", () => {
    expect(buildAnalysisFingerprint(baseTrack)).toBe(
      buildAnalysisFingerprint({ ...baseTrack, title: "Renamed Song" }),
    );
    expect(buildAnalysisFingerprint(baseTrack)).toMatch(/^dj_[a-z0-9]{7}$/);
  });

  it("changes when the underlying audio changes", () => {
    const original = buildAnalysisFingerprint(baseTrack);
    expect(buildAnalysisFingerprint({ ...baseTrack, mtime: 1001 })).not.toBe(original);
    expect(buildAnalysisFingerprint({ ...baseTrack, fileSize: 999 })).not.toBe(original);
    expect(
      buildAnalysisFingerprint({ ...baseTrack, source: "streaming", serverId: "srv" }),
    ).not.toBe(original);
  });

  it("distinguishes CUE segments in the same audio file", () => {
    const cue = { ...baseTrack, cueStartMs: 0, cueEndMs: 30000 };
    expect(buildAnalysisFingerprint(cue)).not.toBe(
      buildAnalysisFingerprint({ ...cue, cueStartMs: 30000, cueEndMs: 60000 }),
    );
  });

  it("hashes strings deterministically", () => {
    expect(hashString("abc")).toBe(hashString("abc"));
    expect(hashString("abc")).not.toBe(hashString("abd"));
    expect(hashString("abc")).toHaveLength(7);
  });
});
