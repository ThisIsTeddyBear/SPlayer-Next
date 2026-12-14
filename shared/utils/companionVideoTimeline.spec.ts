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

it("keeps Haaniya's short hits and bridges them at the same offset up to the cut", () => {
  const matches = [
    { audioStartMs: 43_260, audioEndMs: 87_260, videoStartMs: 34_000 },
    { audioStartMs: 95_260, audioEndMs: 96_260, videoStartMs: 86_000 },
    { audioStartMs: 96_760, audioEndMs: 99_260, videoStartMs: 87_500 },
    { audioStartMs: 103_260, audioEndMs: 105_260, videoStartMs: 94_000 },
    { audioStartMs: 110_080, audioEndMs: 161_580, videoStartMs: 96_500 },
  ];
  const timeline = buildCompanionVideoTimeline(matches);

  expect(timeline).toEqual(matches);
  expect(inferCompanionVideoContinuations(timeline, 195_952, 184_821)).toEqual([
    { audioStartMs: 87_260, audioEndMs: 95_260, videoStartMs: 78_000, videoRate: 1 },
    { audioStartMs: 96_260, audioEndMs: 96_760, videoStartMs: 87_000, videoRate: 1 },
    { audioStartMs: 99_260, audioEndMs: 103_260, videoStartMs: 90_000, videoRate: 1 },
  ]);
});

it("keeps supported hits before a long match without guessing at the intro", () => {
  const matches = [
    { audioStartMs: 11_000, audioEndMs: 12_500, videoStartMs: 13_000 },
    { audioStartMs: 14_000, audioEndMs: 16_000, videoStartMs: 16_000 },
    { audioStartMs: 20_000, audioEndMs: 26_000, videoStartMs: 22_000 },
  ];
  const timeline = buildCompanionVideoTimeline(matches);

  expect(timeline).toEqual(matches);
  expect(inferCompanionVideoContinuations(timeline, 50_000, 52_000)).toEqual([
    { audioStartMs: 12_500, audioEndMs: 14_000, videoStartMs: 14_500, videoRate: 1 },
    { audioStartMs: 16_000, audioEndMs: 20_000, videoStartMs: 18_000, videoRate: 1 },
  ]);
});

it("keeps the final Haaniya hit even when a recheck extends the preceding long match", () => {
  const matches = [
    { audioStartMs: 43_260, audioEndMs: 99_260, videoStartMs: 34_000 },
    { audioStartMs: 103_260, audioEndMs: 105_260, videoStartMs: 94_000 },
    { audioStartMs: 110_080, audioEndMs: 161_580, videoStartMs: 96_500 },
  ];

  expect(buildCompanionVideoTimeline(matches)).toEqual(matches);
});

it("keeps video on across a short gap with one fingerprint hop of timing jitter", () => {
  const matches = [
    { audioStartMs: 15_000, audioEndMs: 20_000, videoStartMs: 17_000 },
    { audioStartMs: 20_200, audioEndMs: 25_200, videoStartMs: 22_220 },
  ];

  expect(inferCompanionVideoContinuations(matches, 50_000, 52_000)).toEqual([
    { audioStartMs: 20_000, audioEndMs: 20_200, videoStartMs: 22_000, videoRate: 1 },
  ]);
});

it("counts overlapping hits only once when checking evidence for a gap", () => {
  const anchor = { audioStartMs: 0, audioEndMs: 5_000, videoStartMs: 1_000 };
  const matches = [
    anchor,
    { audioStartMs: 9_000, audioEndMs: 10_800, videoStartMs: 10_000 },
    { audioStartMs: 9_200, audioEndMs: 11_000, videoStartMs: 10_200 },
  ];

  expect(buildCompanionVideoTimeline(matches)).toEqual([anchor]);
});

it("leaves sparse hits hidden and avoids spending footage needed after a cut", () => {
  const first = { audioStartMs: 0, audioEndMs: 5_000, videoStartMs: 0 };
  const next = { audioStartMs: 15_000, audioEndMs: 20_000, videoStartMs: 11_000 };
  const sparse = [
    { audioStartMs: 14_000, audioEndMs: 15_500, videoStartMs: 14_000 },
    { audioStartMs: 25_000, audioEndMs: 26_500, videoStartMs: 25_000 },
  ];
  const overlapsCut = [
    { audioStartMs: 8_000, audioEndMs: 10_000, videoStartMs: 8_000 },
    { audioStartMs: 11_000, audioEndMs: 13_000, videoStartMs: 11_000 },
  ];

  expect(buildCompanionVideoTimeline([first, ...sparse])).toEqual([first]);
  expect(buildCompanionVideoTimeline([first, ...overlapsCut, next])).toEqual([
    first,
    overlapsCut[0],
    next,
  ]);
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
