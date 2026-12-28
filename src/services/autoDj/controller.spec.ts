import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { AutoDjEvent, AutoDjTransitionRequest } from "@shared/types/autoDj";
import type { Track } from "@shared/types/player";
import { useAutoDjStore } from "@/stores/autoDj";
import { useStatusStore } from "@/stores/status";
import { buildAnalysisFingerprint, fetchSummariesForTracks } from "./analysis";
import { queueEntries } from "@/stores/queue";
import { disposeAutoDjController, initAutoDjController, lockNextTrack, mixNow } from "./controller";

vi.mock("@/services/audioSource", () => ({
  resolveTrackSource: async (track: Track) => ({ source: track.id }),
}));
vi.mock("@/services/playback", () => ({ setCurrentTime: vi.fn(), setDuration: vi.fn() }));
vi.mock("@/services/lyric/loader", () => ({ beginLoad: vi.fn(), loadForTrack: vi.fn() }));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/media", () => ({
  useMediaStore: () => ({ track: null, setTrack: vi.fn(), setPlaybackContext: vi.fn() }),
}));

const tracks: Track[] = ["a", "b", "c"].map((id) => ({
  id,
  source: "streaming",
  title: id,
  duration: 180000,
  artists: [],
}));
let emit: (event: AutoDjEvent) => void;
let failed: string;
let nativePositionMs: number;
let plans: AutoDjTransitionRequest[];

beforeEach(async () => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  plans = [];
  nativePositionMs = 30000;
  failed = "";
  queueEntries.value = tracks.map((track) => ({ track }));
  const status = useStatusStore();
  status.playIndex = 0;
  status.currentSource = "a";
  status.state = "playing";
  useAutoDjStore().enabled = true;
  const ok = async () => ({ success: true });
  window.api = {
    autoDj: {
      setArmed: ok,
      cancelTransition: ok,
      cancelPendingAnalyses: ok,
      getCachedAnalysis: ok,
      getSummaries: ok,
      analyze: ok,
      getStatus: async () => ({
        success: true,
        data: {
          activeDeck: "a",
          phase: "playing",
          activeTrackId: "a",
          positionMs: nativePositionMs,
        },
      }),
      prepareNext: async ({ trackId }: { trackId: string }) => ({
        success: trackId !== failed,
        data: { deck: "b" },
      }),
      scheduleTransition: async (plan: AutoDjTransitionRequest) => {
        plans.push(plan);
        return ok();
      },
      onEvent: (callback: typeof emit) => {
        emit = callback;
        return () => {};
      },
    },
  } as unknown as typeof window.api;
  await initAutoDjController();
});

afterEach(() => {
  disposeAutoDjController();
  vi.useRealTimers();
});

describe("Auto DJ controller", () => {
  it("mixes the locked track immediately and keeps an active fade across queue edits", async () => {
    const store = useAutoDjStore();
    lockNextTrack("c");
    await vi.advanceTimersByTimeAsync(200);
    expect(store.upcoming?.track.id).toBe("c");
    await mixNow();
    expect(plans.at(-1)?.mixStartMs).toBe(30000);
    expect(plans.at(-1)?.transitionDurationMs).toBeGreaterThan(0);
    emit({ type: "transitionStarted" });
    queueEntries.value = [tracks[0], tracks[2], tracks[1]].map((track) => ({ track }));
    await vi.advanceTimersByTimeAsync(200);
    expect(store.phase).toBe("mixing");
    expect(plans).toHaveLength(2);
    emit({ type: "transitionCompleted", track: tracks[2], positionMs: 1500 });
    expect(useStatusStore().playIndex).toBe(1);
    expect(store.lockedId).toBe("");
    expect(store.session.map((track) => track.id)).toEqual(["a", "c"]);
  });

  it("tries another track when the locked source fails to load", async () => {
    failed = "b";
    lockNextTrack("b");
    await vi.advanceTimersByTimeAsync(200);
    expect(useAutoDjStore().upcoming?.track.id).toBe("c");
    expect(plans).toHaveLength(1);
  });

  it("ignores duplicate Mix Now requests from multiple controls", async () => {
    const store = useAutoDjStore();
    lockNextTrack("c");
    await vi.advanceTimersByTimeAsync(200);
    const first = mixNow();
    expect(store.mixPending).toBe(true);
    await Promise.all([first, mixNow()]);
    expect(plans).toHaveLength(2);
    expect(store.mixPending).toBe(false);
  });

  it("keeps the displayed track and replans after a late seek", async () => {
    const store = useAutoDjStore();
    lockNextTrack("c");
    await vi.advanceTimersByTimeAsync(200);
    emit({ type: "transitionStarted", progress: 0.9 });
    emit({ type: "seeked", trackId: "a", positionMs: 5000 });
    expect(store.phase).toBe("idle");
    expect(store.transitionProgress).toBe(0);
    expect(useStatusStore().playIndex).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(store.upcoming?.track.id).toBe("c");
    expect(plans).toHaveLength(2);
  });

  it("counts duplicate entries and reuses the summary index for unchanged queues", async () => {
    const fingerprint = buildAnalysisFingerprint(tracks[0]);
    let calls = 0;
    window.api.autoDj.getSummaries = async () => {
      calls++;
      const summary = {
        fingerprint,
        bpm: 120,
        bpmConfidence: 1,
        energy: 0.5,
        durationMs: 180000,
        camelot: null,
      };
      return { success: true, data: { [fingerprint]: summary } };
    };
    const queue = [tracks[0], tracks[0], tracks[1]];
    await fetchSummariesForTracks(queue);
    await fetchSummariesForTracks(queue);
    expect(useAutoDjStore().analyzed).toBe(2);
    expect(calls).toBe(1);
    await fetchSummariesForTracks([tracks[1]]);
    expect(useAutoDjStore().analyzed).toBe(0);
  });

  it("schedules Quick Mix ahead of the native playback position without analysis", async () => {
    nativePositionMs = 120000;
    useAutoDjStore().trackLength = "quick";
    lockNextTrack("c");
    await vi.advanceTimersByTimeAsync(200);
    expect(plans[0].kind).toBe("crossfade");
    expect(plans[0].mixStartMs).toBeGreaterThan(nativePositionMs);
    expect(plans[0].mixStartMs).toBeLessThan(150000);
  });

  it("adopts a gapless handoff without a preceding mixing event", async () => {
    lockNextTrack("b");
    await vi.advanceTimersByTimeAsync(200);
    emit({ type: "transitionCompleted", track: tracks[1] });
    expect(useStatusStore().currentSource).toBe("b");
    expect(useStatusStore().playIndex).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(plans.at(-1)?.outgoingTrackId).toBe("b");
  });
});
