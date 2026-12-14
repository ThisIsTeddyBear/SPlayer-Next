import { expect, it } from "vitest";
import { createVideoAmbientFilter } from "./companionVideoAmbient";
import type { VideoEdgeColors } from "./companionVideoFraming";

const palette = (color: VideoEdgeColors["top"]["left"]): VideoEdgeColors => {
  const edge = { left: color, center: color, right: color };
  return { top: edge, bottom: edge };
};

const blue = palette([16, 48, 108]);
const amber = palette([140, 82, 18]);
const flash = palette([145, 145, 145]);

it("holds a colored glow through repeated flashes with two samples per pulse", () => {
  const filter = createVideoAmbientFilter();
  filter(blue, 0);
  filter(flash, 100);
  filter(flash, 200);
  filter(blue, 300);
  filter(blue, 400);

  const held = filter(flash, 500);
  expect(held.top.center).toEqual([42, 67, 115]);
  expect(filter(flash, 600)).toBe(held);
  expect(filter(blue, 700)).toBe(held);
  expect(filter(blue, 800)).toBe(held);
  expect(filter(flash, 900)).toBe(held);
});

it("returns to a settled scene after the strobe and resets on a seek", () => {
  const filter = createVideoAmbientFilter();
  filter(blue, 0);
  filter(flash, 100);
  filter(blue, 200);
  const held = filter(flash, 300);
  expect(filter(flash, 300)).toBe(held);

  const settling = filter(amber, 400);
  expect(filter(amber, 500)).toBe(settling);
  expect(filter(amber, 1100)).toEqual(amber);
  expect(filter(blue, 200, true)).toBe(blue);
});

it("steady lighting also applies to alternating hues of similar brightness", () => {
  const magenta = palette([140, 10, 130]);
  const filter = createVideoAmbientFilter();
  filter(blue, 0);
  filter(magenta, 100);
  filter(blue, 200);

  const held = filter(magenta, 300);
  expect(held).not.toEqual(blue);
  expect(held).not.toEqual(magenta);
  expect(filter(blue, 400)).toBe(held);
  expect(filter(magenta, 500)).toBe(held);
});

it("follows a normal cut as soon as the second frame confirms it", () => {
  const filter = createVideoAmbientFilter();
  expect(filter(blue, 0)).toBe(blue);
  expect(filter(amber, 100)).toBe(blue);
  expect(filter(amber, 200)).toEqual(amber);
});
