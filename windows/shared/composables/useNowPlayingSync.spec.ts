import { createApp, h } from "vue";
import { expect, it, vi } from "vitest";
import type { NowPlayingSnapshot } from "@shared/types/nowPlaying";
import { useNowPlayingSync, type NowPlayingSync } from "./useNowPlayingSync";

const snapshot = (id: string): NowPlayingSnapshot => ({
  track: { id, title: id, artists: [], duration: 60_000, source: "local" },
  position: 5000,
  playing: false,
  state: "paused",
  lyric: [],
  source: null,
  speed: 1,
  lyricOffsetMs: 0,
  sendTimestamp: Date.now(),
});

const mountWindow = () => {
  let finish!: (value: NowPlayingSnapshot) => void;
  const pending = new Promise<NowPlayingSnapshot>((resolve) => {
    finish = resolve;
  });
  const unsubscribe = vi.fn();
  let emit!: (value: NowPlayingSnapshot) => void;
  window.api = {
    nowPlaying: {
      requestSnapshot: () => pending,
      onLyricChange: (callback: typeof emit) => {
        emit = callback;
        return unsubscribe;
      },
      onPositionSync: () => unsubscribe,
      onLyricOffsetChange: () => unsubscribe,
    },
  } as unknown as typeof window.api;
  let sync!: NowPlayingSync;
  const app = createApp({
    setup() {
      sync = useNowPlayingSync({ pickIndex: () => -1, logTag: "test" });
      return () => h("div");
    },
  });
  app.mount(document.createElement("div"));
  return { app, sync, emit, finish, unsubscribe };
};

it("does not replace a live track change with a late initial snapshot", async () => {
  const { app, sync, emit, finish } = mountWindow();
  try {
    emit(snapshot("new"));
    finish(snapshot("old"));
    await Promise.resolve();
    expect(sync.track.value?.id).toBe("new");
  } finally {
    app.unmount();
  }
});

it("releases listeners even when the window closes during the initial read", async () => {
  const { app, sync, finish, unsubscribe } = mountWindow();
  app.unmount();
  finish(snapshot("late"));
  await Promise.resolve();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
  expect(sync.track.value).toBeNull();
});
