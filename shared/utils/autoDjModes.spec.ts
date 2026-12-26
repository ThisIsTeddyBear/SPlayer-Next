import { describe, expect, it } from "vitest";
import { AUTO_DJ_MODE_LIST, AUTO_DJ_MODES, getModeProfile } from "./autoDjModes";

describe("auto DJ mode profiles", () => {
  it("defines all five modes with weights summing to one", () => {
    expect(AUTO_DJ_MODE_LIST).toEqual(["smart", "party", "chill", "energy", "discovery"]);
    for (const id of AUTO_DJ_MODE_LIST) {
      const profile = AUTO_DJ_MODES[id];
      const total =
        profile.weights.bpm +
        profile.weights.harmonic +
        profile.weights.energy +
        profile.weights.genre +
        profile.weights.preference;
      expect(total).toBeCloseTo(1, 6);
      expect(profile.minBars).toBeLessThanOrEqual(profile.preferredBars);
      expect(profile.preferredBars).toBeLessThanOrEqual(profile.maxBars);
      expect(profile.energyTargetBias).toBeGreaterThanOrEqual(-0.5);
      expect(profile.energyTargetBias).toBeLessThanOrEqual(0.5);
    }
  });

  it("exposes the documented Smart Mix weighting", () => {
    expect(getModeProfile("smart").weights).toEqual({
      bpm: 0.35,
      harmonic: 0.25,
      energy: 0.2,
      genre: 0.1,
      preference: 0.1,
    });
  });

  it("varies transition and energy behaviour by mode", () => {
    expect(getModeProfile("chill").preferredBars).toBe(16);
    expect(getModeProfile("discovery").preferredBars).toBe(4);
    expect(getModeProfile("energy").energyTargetBias).toBeGreaterThan(
      getModeProfile("chill").energyTargetBias,
    );
    expect(getModeProfile("discovery").discovery).toBe(true);
    expect(getModeProfile("party").discovery).toBe(false);
  });

  it("falls back to smart for unknown mode", () => {
    expect(getModeProfile("unknown" as never)).toBe(AUTO_DJ_MODES.smart);
  });
});
