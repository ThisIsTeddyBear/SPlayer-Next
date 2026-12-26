import { beforeEach, describe, expect, it } from "vitest";
import type { Track } from "@shared/types/player";
import {
  clearAutoDjTransitionHistory,
  pushAutoDjTransitionHistory,
  takeAutoDjPreviousIndex,
} from "./history";

const track = (id: string): Track => ({
  id,
  source: "local",
  title: id,
  artists: [],
  duration: 180_000,
});

const queue = [track("a"), track("b"), track("c"), track("d")];

describe("auto DJ transition history", () => {
  beforeEach(() => {
    clearAutoDjTransitionHistory();
  });

  it("returns the actual outgoing track even when Auto DJ skipped queue indexes", () => {
    pushAutoDjTransitionHistory("b", "d");
    expect(takeAutoDjPreviousIndex("d", queue)).toBe(1);
    expect(takeAutoDjPreviousIndex("d", queue)).toBeNull();
  });

  it("supports stepping back through chained Auto DJ transitions", () => {
    pushAutoDjTransitionHistory("a", "c");
    pushAutoDjTransitionHistory("c", "d");
    expect(takeAutoDjPreviousIndex("d", queue)).toBe(2);
    expect(takeAutoDjPreviousIndex("c", queue)).toBe(0);
    expect(takeAutoDjPreviousIndex("a", queue)).toBeNull();
  });

  it("ignores history for unrelated tracks and missing queue entries", () => {
    pushAutoDjTransitionHistory("a", "b");
    expect(takeAutoDjPreviousIndex("d", queue)).toBeNull();
    expect(takeAutoDjPreviousIndex("b", [track("b")])).toBeNull();
  });
});
