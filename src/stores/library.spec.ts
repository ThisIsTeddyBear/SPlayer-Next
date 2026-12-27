import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { useLibraryStore } from "./library";

const storage = vi.hoisted(() => ({
  getItem: vi.fn(),
  setItem: vi.fn(),
}));
vi.mock("localforage", () => ({ default: { createInstance: () => storage } }));

const track = (id: string): Track => ({
  id,
  title: id,
  source: "local",
  path: `${id}.flac`,
  artists: [],
  duration: 1000,
});

beforeEach(() => {
  setActivePinia(createPinia());
  storage.getItem.mockResolvedValue(["old", "keep"]);
  storage.setItem.mockResolvedValue(undefined);
});

it("preserves existing favorites when liking from Home before loading the library", async () => {
  const library = useLibraryStore();
  await library.toggleLike("new");
  expect(storage.setItem).toHaveBeenCalledWith("liked-ids", ["new", "old", "keep"]);
  expect(library.isLiked("old")).toBe(true);
});

it("rolls back a failed favorite write", async () => {
  storage.setItem.mockRejectedValueOnce(new Error("disk full"));
  const library = useLibraryStore();
  await expect(library.toggleLike("old")).rejects.toThrow("disk full");
  expect(library.isLiked("old")).toBe(true);
  expect(library.likedOrderedIds).toEqual(["old", "keep"]);
});

it("keeps tracks and likes for files that could not be moved to the trash", async () => {
  const selected = [track("old"), track("keep")];
  window.api = {
    library: {
      deleteTracks: async () => ({
        success: true,
        data: { deleted: 1, failed: 1, deletedPaths: ["old.flac"] },
      }),
    },
  } as unknown as typeof window.api;
  const library = useLibraryStore();
  library.tracks = [...selected, { ...track("cue"), cueAudioPath: "old.flac" }];
  const deleted = await library.deleteTracks(["old.flac", "keep.flac"], selected);
  expect(deleted).toEqual(new Set(["old", "cue"]));
  expect(library.tracks).toEqual([track("keep")]);
  expect(library.likedOrderedIds).toEqual(["keep"]);
});

it("shares the initial read across pages and ignores a snapshot older than an edit", async () => {
  storage.getItem.mockImplementation(async (key: string) =>
    key === "tracks" ? [track("old")] : [],
  );
  let finish!: () => void;
  const getTracks = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ success: true, data: [track("old")] });
      }),
  );
  window.api = {
    library: { getTracks, getScanDirs: async () => ({ success: true, data: [] }) },
  } as unknown as typeof window.api;
  const library = useLibraryStore();
  const reads = [library.load(), library.load()];
  await vi.waitFor(() => expect(getTracks).toHaveBeenCalledOnce());
  library.applyTrackUpdates([{ ...track("old"), title: "Updated" }]);
  finish();
  await Promise.all(reads);
  expect(library.tracks[0].title).toBe("Updated");
});
