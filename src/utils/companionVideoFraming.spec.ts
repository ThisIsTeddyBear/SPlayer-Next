import { describe, expect, it } from "vitest";
import { detectVideoLetterbox, sampleVideoEdgeColors } from "./companionVideoFraming";

const width = 160;
const height = 108;

const frame = (brightness: (x: number, y: number) => number) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      data.fill(brightness(x, y), index, index + 3);
      data[index + 3] = 255;
    }
  }
  return { data, width, height };
};

describe("detectVideoLetterbox", () => {
  it("finds near-black bands around the picture", () => {
    const image = frame((_, y) => (y >= 14 && y < 94 ? 130 : 12));
    expect(detectVideoLetterbox(image)).toEqual({ top: 14, bottom: 14 });
  });

  it("finds the picture when bright text occupies part of the lower band", () => {
    const image = frame((x, y) => {
      if (y >= 14 && y < 96 && x >= 35 && x < 125) return 90;
      if (y >= 98 && y < 105 && x >= 64 && x < 96) return 240;
      return 0;
    });
    expect(detectVideoLetterbox(image)).toEqual({ top: 14, bottom: 12 });
  });

  it("leaves dark transitions and full-frame shots uncropped", () => {
    expect(detectVideoLetterbox(frame(() => 12))).toBeNull();
    expect(detectVideoLetterbox(frame(() => 70))).toBeNull();
    expect(detectVideoLetterbox(frame((_, y) => (y < 14 ? 0 : 70)))).toBeNull();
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
    top: "rgb(14 14 14)",
    bottom: "rgb(42 42 42)",
  });
});
