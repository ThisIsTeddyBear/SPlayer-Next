import { expect, it } from "vitest";
import {
  buildCompanionVideoTimeline,
  inferCompanionVideoContinuations,
} from "./companionVideoTimeline";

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

it("bridges a long gap and uses available intro and outro footage", () => {
  const matches = [
    { audioStartMs: 8_000, audioEndMs: 22_000, videoStartMs: 10_000 },
    { audioStartMs: 45_000, audioEndMs: 62_000, videoStartMs: 47_180 },
  ];
  const [intro, bridge, outro] = inferCompanionVideoContinuations(matches, 70_000, 72_000);
  expect(intro).toEqual({ audioStartMs: 0, audioEndMs: 8_000, videoStartMs: 2_000, videoRate: 1 });
  expect(bridge).toEqual({
    audioStartMs: 22_000,
    audioEndMs: 45_000,
    videoStartMs: 24_000,
    videoRate: 23_180 / 23_000,
  });
  expect(outro).toEqual({
    audioStartMs: 62_000,
    audioEndMs: 69_820,
    videoStartMs: 64_180,
    videoRate: 1,
  });
});

it.each([
  { audioStartMs: 33_000, audioEndMs: 44_000, videoStartMs: 17_000 },
  { audioStartMs: 17_000, audioEndMs: 28_000, videoStartMs: 17_240 },
  { audioStartMs: 43_000, audioEndMs: 54_000, videoStartMs: 43_000 },
  { audioStartMs: 33_000, audioEndMs: 44_000, videoStartMs: 6_000 },
])("leaves gaps open across edits, major stretching, or long jumps: %o", (next) => {
  const first = { audioStartMs: 4_000, audioEndMs: 12_000, videoStartMs: 4_000 };
  expect(inferCompanionVideoContinuations([first, next], 60_000, 60_000)).toEqual([]);
});

it("keeps the cover before footage exists and avoids guessing from one isolated match", () => {
  const first = { audioStartMs: 8_000, audioEndMs: 18_000, videoStartMs: 3_000 };
  const second = { audioStartMs: 22_000, audioEndMs: 32_000, videoStartMs: 17_000 };
  const ranges = inferCompanionVideoContinuations([first, second], 37_000, 27_000);
  expect(ranges).toEqual([
    { audioStartMs: 5_000, audioEndMs: 8_000, videoStartMs: 0, videoRate: 1 },
    { audioStartMs: 18_000, audioEndMs: 22_000, videoStartMs: 13_000, videoRate: 1 },
  ]);
  expect(inferCompanionVideoContinuations([first], 37_000, 27_000)).toEqual([]);
});
