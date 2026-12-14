import { describe, expect, it } from "vitest";
import {
  confirmVideoFraming,
  inspectVideoFraming,
  medianVideoEdgeColors,
  sampleVideoEdgeColors,
  type VideoLetterbox,
} from "./companionVideoFraming";

const width = 160;
const height = 108;

const frame = (color: (x: number, y: number) => number | [number, number, number]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const pixel = color(x, y);
      data.set(typeof pixel === "number" ? [pixel, pixel, pixel] : pixel, index);
      data[index + 3] = 255;
    }
  }
  return { data, width, height };
};

const samples = (frames: (VideoLetterbox | null)[], spacing = 1) =>
  frames.map((framing, index) => ({ time: index * spacing, framing }));

describe("inspectVideoFraming", () => {
  it("finds near-black bands around the picture", () => {
    const image = frame((_, y) => (y >= 14 && y < 94 ? 130 : 12));
    expect(inspectVideoFraming(image)).toEqual({ top: 14, bottom: 14 });
  });

  it("finds the picture when bright text occupies part of the lower band", () => {
    const image = frame((x, y) => {
      if (y >= 14 && y < 96 && x >= 35 && x < 125) return 90;
      if (y >= 98 && y < 105 && x >= 64 && x < 96) return 240;
      return 0;
    });
    expect(inspectVideoFraming(image)).toEqual({ top: 14, bottom: 12 });
  });

  it("finds a narrow patch of scene detail while ignoring wide centered text in the bar", () => {
    const image = frame((x, y) => {
      if (y >= 14 && y < 94 && x >= 29 && x < 51) return 90;
      if (y >= 99 && y < 105 && x >= 52 && x < 108) return 240;
      return 0;
    });
    expect(inspectVideoFraming(image)).toEqual({ top: 14, bottom: 14 });
  });

  it("distinguishes inconclusive dark transitions from full-frame shots", () => {
    expect(inspectVideoFraming(frame(() => 12))).toBeNull();
    expect(inspectVideoFraming(frame(() => 70))).toEqual({ top: 0, bottom: 0 });
    expect(inspectVideoFraming(frame((_, y) => (y < 14 ? 0 : 70)))).toBeNull();
  });
});

describe("confirmVideoFraming", () => {
  it("accepts matching frames from a later scene after an inconclusive opening", () => {
    const opening = Array<null>(12).fill(null);
    const bars = { top: 14, bottom: 14 };
    expect(confirmVideoFraming(samples(opening), 120)).toBeNull();
    expect(confirmVideoFraming(samples([...opening.slice(2), bars, bars]), 120)).toBeNull();
    const observations = samples([...opening.slice(3), bars, bars, bars]);
    expect(confirmVideoFraming(observations, 120)).toEqual(bars);
  });

  it("does not lock a brief full-frame intro before later letterboxing", () => {
    const fullFrame = { top: 0, bottom: 0 };
    const intro = Array<VideoLetterbox>(8).fill(fullFrame);
    const bars = { top: 14, bottom: 14 };
    expect(confirmVideoFraming(samples(intro, 0.65), 120)).toBeNull();
    expect(confirmVideoFraming(samples([...intro, bars, bars, bars]), 120)).toEqual(bars);
    expect(confirmVideoFraming(samples(intro, 2), 120)).toEqual(fullFrame);
  });
});

it("uses each picture edge for its glow and ignores the cropped bands", () => {
  const image = frame((x, y) => {
    if (y >= 14 && y < 45) return 50;
    if (y >= 66 && y < 96) return 150;
    if (y >= 98 && x >= 40 && x < 120) return 255;
    return 0;
  });

  expect(sampleVideoEdgeColors(image, 14 / height, 12 / height)).toEqual({
    top: { left: [32, 32, 32], center: [32, 32, 32], right: [32, 32, 32] },
    bottom: { left: [96, 96, 96], center: [96, 96, 96], right: [96, 96, 96] },
  });
});

it("keeps cyan and gold in their own regions and caps bright whites", () => {
  const image = frame((x) => {
    if (x < 53) return [0, 160, 220];
    if (x >= 107) return [240, 130, 20];
    return 255;
  });

  expect(sampleVideoEdgeColors(image, 0, 0).top).toEqual({
    left: [0, 106, 152],
    center: [152, 152, 152],
    right: [152, 76, 0],
  });
});

it("ignores an isolated flash and follows a sustained change in scene colors", () => {
  const night = sampleVideoEdgeColors(frame(() => [15, 35, 95]), 0, 0);
  const amber = sampleVideoEdgeColors(frame(() => [230, 110, 22]), 0, 0);
  const flash = sampleVideoEdgeColors(frame(() => 255), 0, 0);

  expect(medianVideoEdgeColors(night, night, flash)).toEqual(night);
  expect(medianVideoEdgeColors(night, flash, night)).toEqual(night);
  expect(medianVideoEdgeColors(night, amber, amber)).toEqual(amber);
});
