import { expect, it } from "vitest";
import type { LyricLine, LyricWord } from "../types/lyrics";
import { hasLyricWordTiming } from "./lyricSync";

const line = (words: LyricWord[]): LyricLine => ({
  startTime: 1_000,
  endTime: 3_000,
  words,
  isBG: false,
  isDuet: false,
  translatedLyric: "",
  romanLyric: "",
});

it("keeps a complete line and fragments that share its timing static", () => {
  const text = { word: "Full line", startTime: 1_000, endTime: 3_000 };
  const fragments = [
    { ...text, word: "Full " },
    { ...text, word: "line" },
  ];
  expect(hasLyricWordTiming(line([text]))).toBe(false);
  expect(hasLyricWordTiming(line(fragments))).toBe(false);
});

it("uses a sweep only for independent word or syllable timestamps", () => {
  const first = { word: "Full ", startTime: 1_000, endTime: 1_650 };
  const second = { word: "line", startTime: 1_650, endTime: 3_000 };
  expect(hasLyricWordTiming(line([first, second]))).toBe(true);
  expect(hasLyricWordTiming(line([{ ...first, synthetic: true }, second]))).toBe(false);
  expect(hasLyricWordTiming(line([first, { ...second, word: " " }]))).toBe(false);
});
