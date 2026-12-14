// @vitest-environment node
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { matchCompanionVideo } = vi.hoisted(() => ({ matchCompanionVideo: vi.fn() }));
const segments = [{ audioStartMs: 500, audioEndMs: 5_500, videoStartMs: 1_000 }];
let database: DatabaseSync;
let directory: string;
let databasePath: string;
let audioPath: string;
let videoPath: string;

vi.mock("./engine", () => ({ getEngine: () => ({ matchCompanionVideo }) }));
vi.mock("@main/utils/logger", () => ({ playerLog: { warn: vi.fn() } }));
vi.mock("../database/index", () => ({
  getDb: () => ({
    prepare: (sql: string) => database.prepare(sql),
    transaction: (fn: () => void) => () => {
      database.exec("BEGIN");
      try {
        fn();
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  }),
}));

beforeEach(async () => {
  vi.resetModules();
  matchCompanionVideo.mockReset().mockResolvedValue(segments);
  directory = await mkdtemp(path.join(tmpdir(), "splayer-video-sync-"));
  databasePath = path.join(directory, "library.db");
  audioPath = path.join(directory, "song.flac");
  videoPath = path.join(directory, "song.mp4");
  await Promise.all([writeFile(audioPath, "audio"), writeFile(videoPath, "video")]);
  database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE companion_video_cache (
      pair_key TEXT PRIMARY KEY,
      file_versions TEXT NOT NULL,
      algorithm_version INTEGER NOT NULL,
      segments TEXT NOT NULL,
      last_used_at INTEGER NOT NULL
    );
    CREATE TABLE companion_video_framing_cache (
      video_key TEXT PRIMARY KEY,
      file_version TEXT NOT NULL,
      algorithm_version INTEGER NOT NULL,
      framing TEXT NOT NULL,
      last_used_at INTEGER NOT NULL
    );
  `);
});

afterEach(async () => {
  database.close();
  await Promise.all([databasePath, audioPath, videoPath].map((file) => rm(file, { force: true })));
  await rmdir(directory);
});

const prepare = async (refresh = false) => {
  const { beginPlaybackLoad } = await import("./playbackTimeline");
  const { prepareCompanionVideo } = await import("./companionVideo");
  beginPlaybackLoad({ source: "local", path: audioPath });
  return prepareCompanionVideo(refresh);
};

it("reuses persisted ranges and rematches after either file changes", async () => {
  const initial = await prepare();
  expect(initial?.segments).toEqual(segments);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(1);

  database.close();
  vi.resetModules();
  database = new DatabaseSync(databasePath);
  const restored = await prepare();
  expect(restored?.segments).toEqual(segments);
  expect(restored?.url).not.toBe(initial?.url);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(1);

  await writeFile(audioPath, "replacement audio");
  expect((await prepare())?.segments).toEqual(segments);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(2);

  await writeFile(videoPath, "replacement video");
  expect((await prepare())?.segments).toEqual(segments);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(3);
});

it("retries analysis errors and remembers a completed result with no synced ranges", async () => {
  matchCompanionVideo.mockRejectedValueOnce(new Error("Decode failed"));
  matchCompanionVideo.mockResolvedValueOnce([]);

  expect(await prepare()).toBeNull();
  expect(await prepare()).toBeNull();
  expect(await prepare()).toBeNull();
  expect(matchCompanionVideo).toHaveBeenCalledTimes(2);
});

it("rematches an older timeline without discarding its saved framing", async () => {
  const initial = await prepare();
  const { cacheCompanionVideoFraming } = await import("./companionVideo");
  const framing = { top: 0.125, bottom: 0.125 };
  await cacheCompanionVideoFraming(initial?.url, framing);
  database.exec("UPDATE companion_video_cache SET algorithm_version = 2");

  const rebuilt = await prepare();
  expect(matchCompanionVideo).toHaveBeenCalledTimes(2);
  expect(rebuilt?.segments).toEqual(segments);
  expect(rebuilt?.framing).toEqual(framing);
});

it("restores confirmed framing after reopening and invalidates it only when the video changes", async () => {
  const framing = { top: 0.125, bottom: 0.125 };
  const initial = await prepare();
  const { cacheCompanionVideoFraming } = await import("./companionVideo");
  expect(initial?.framing).toBeUndefined();
  await cacheCompanionVideoFraming(initial?.url, framing);

  database.close();
  vi.resetModules();
  database = new DatabaseSync(databasePath);
  expect((await prepare())?.framing).toEqual(framing);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(1);

  await writeFile(audioPath, "replacement audio");
  expect((await prepare())?.framing).toEqual(framing);

  await writeFile(videoPath, "replacement video");
  expect((await prepare())?.framing).toBeUndefined();
});

it("clears saved full-frame decisions and ignores writes from a session opened before the clear", async () => {
  const framing = { top: 0, bottom: 0 };
  const initial = await prepare();
  const { cacheCompanionVideoFraming } = await import("./companionVideo");
  const { clearCompanionVideoCache } = await import("../database/companionVideoCache");
  await cacheCompanionVideoFraming(initial?.url, framing);
  const cached = await prepare();
  expect(cached?.framing).toEqual(framing);

  clearCompanionVideoCache();
  await cacheCompanionVideoFraming(cached?.url, framing);
  expect((await prepare())?.framing).toBeUndefined();
});

it("refreshes cached ranges and preserves them when a later refresh finds no match", async () => {
  expect((await prepare())?.segments).toEqual(segments);

  const refreshed = [{ ...segments[0]!, videoStartMs: 1_500 }];
  matchCompanionVideo.mockResolvedValueOnce(refreshed);
  expect((await prepare(true))?.segments).toEqual(refreshed);

  matchCompanionVideo.mockResolvedValueOnce([]);
  expect(await prepare(true)).toBeNull();
  expect((await prepare())?.segments).toEqual(refreshed);
  expect(matchCompanionVideo).toHaveBeenCalledTimes(3);
});
