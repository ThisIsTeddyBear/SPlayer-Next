import { expect, it } from "vitest";
import { buildCompanionVideoTimeline } from "./companionVideoTimeline";

it("plays through short gaps on either side of a long match at the same offset", () => {
  const matches = [
    { audioStartMs: 0, audioEndMs: 1000, videoStartMs: 700 },
    { audioStartMs: 1800, audioEndMs: 3000, videoStartMs: 2500 },
    { audioStartMs: 4000, audioEndMs: 8000, videoStartMs: 4700 },
    { audioStartMs: 8800, audioEndMs: 9600, videoStartMs: 9540 },
  ];

  expect(buildCompanionVideoTimeline(matches)).toEqual([
    { audioStartMs: 0, audioEndMs: 9600, videoStartMs: 700 },
  ]);
  expect(matches[0].audioEndMs).toBe(1000);
});

it("keeps offset changes and longer gaps separate", () => {
  const matches = [
    { audioStartMs: 0, audioEndMs: 4000, videoStartMs: 1000 },
    { audioStartMs: 4500, audioEndMs: 9000, videoStartMs: 7500 },
    { audioStartMs: 10001, audioEndMs: 14501, videoStartMs: 13001 },
  ];

  expect(buildCompanionVideoTimeline(matches)).toEqual(matches);
});

it("leaves chains of short matches hidden without a four-second match", () => {
  const matches = [
    { audioStartMs: 0, audioEndMs: 1500, videoStartMs: 1000 },
    { audioStartMs: 2200, audioEndMs: 3600, videoStartMs: 3200 },
    { audioStartMs: 4100, audioEndMs: 6000, videoStartMs: 5100 },
  ];

  expect(buildCompanionVideoTimeline(matches)).toEqual([]);
});
