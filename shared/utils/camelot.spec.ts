import { describe, expect, it } from "vitest";
import {
  camelotCompatibility,
  camelotFromTonic,
  musicalKeyFromCamelot,
  musicalKeyFromTonic,
  normalizeTonic,
  parseCamelot,
  parseMusicalKey,
  recommendedCamelotKeys,
  wrapCamelotNumber,
} from "./camelot";

describe("camelot wheel", () => {
  it("maps all 24 keys to Camelot codes", () => {
    const expectedMajor = [
      "8B",
      "3B",
      "10B",
      "5B",
      "12B",
      "7B",
      "2B",
      "9B",
      "4B",
      "11B",
      "6B",
      "1B",
    ];
    const expectedMinor = [
      "5A",
      "12A",
      "7A",
      "2A",
      "9A",
      "4A",
      "11A",
      "6A",
      "1A",
      "8A",
      "3A",
      "10A",
    ];
    for (let tonic = 0; tonic < 12; tonic++) {
      expect(camelotFromTonic(tonic, "major").code).toBe(expectedMajor[tonic]);
      expect(camelotFromTonic(tonic, "minor").code).toBe(expectedMinor[tonic]);
    }
  });

  it("round-trips every Camelot key", () => {
    for (let number = 1; number <= 12; number++) {
      for (const letter of ["A", "B"] as const) {
        const key = { number, letter, code: `${number}${letter}` };
        const musical = musicalKeyFromCamelot(key);
        expect(musical.camelot.code).toBe(key.code);
        expect(musicalKeyFromTonic(musical.tonic, musical.mode).camelot.code).toBe(key.code);
      }
    }
  });

  it("parses common key spellings", () => {
    expect(parseMusicalKey("A minor")?.camelot.code).toBe("8A");
    expect(parseMusicalKey("Am")?.camelot.code).toBe("8A");
    expect(parseMusicalKey("C major")?.camelot.code).toBe("8B");
    expect(parseMusicalKey("F#m")?.camelot.code).toBe("11A");
    expect(parseMusicalKey("Db")?.camelot.code).toBe("3B");
    expect(parseMusicalKey("Bb minor")?.camelot.code).toBe("3A");
    expect(parseMusicalKey("8A")?.camelot.code).toBe("8A");
    expect(parseMusicalKey("12b")?.camelot.code).toBe("12B");
    expect(parseMusicalKey("")).toBeNull();
    expect(parseMusicalKey("H major")).toBeNull();
    expect(parseCamelot("0A")).toBeNull();
    expect(parseCamelot("13B")).toBeNull();
  });

  it("normalizes enharmonic tonics", () => {
    expect(normalizeTonic("C#")).toBe(1);
    expect(normalizeTonic("Db")).toBe(1);
    expect(normalizeTonic("b♭")).toBe(10);
    expect(normalizeTonic("not-a-key")).toBeNull();
  });

  it("scores harmonic compatibility with 12↔1 wraparound", () => {
    const eightA = parseCamelot("8A")!;
    expect(camelotCompatibility(eightA, parseCamelot("8A")!)).toBe(1);
    expect(camelotCompatibility(eightA, parseCamelot("7A")!)).toBeCloseTo(0.86);
    expect(camelotCompatibility(eightA, parseCamelot("9A")!)).toBeCloseTo(0.86);
    expect(camelotCompatibility(eightA, parseCamelot("8B")!)).toBeCloseTo(0.82);
    expect(camelotCompatibility(eightA, parseCamelot("7B")!)).toBeCloseTo(0.58);
    expect(camelotCompatibility(parseCamelot("12A")!, parseCamelot("1A")!)).toBeCloseTo(0.86);
    expect(camelotCompatibility(parseCamelot("1B")!, parseCamelot("12B")!)).toBeCloseTo(0.86);
    expect(wrapCamelotNumber(12, 1)).toBe(1);
    expect(wrapCamelotNumber(1, -1)).toBe(12);
  });

  it("lists preferred transitions for 8A in expected order", () => {
    const moves = recommendedCamelotKeys(parseCamelot("8A")!).map((key) => key.code);
    expect(moves.slice(0, 4)).toEqual(["8A", "7A", "9A", "8B"]);
  });
});
