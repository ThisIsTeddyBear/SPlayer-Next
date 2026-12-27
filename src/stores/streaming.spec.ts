import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import type { StreamingLibraryUpdate, StreamingServerConfig } from "@shared/types/streaming";
import { useStreamingStore } from "./streaming";

vi.mock("@/core/player", () => ({ removeStreamingServerTracks: vi.fn() }));

const server: StreamingServerConfig = {
  id: "one",
  type: "jellyfin",
  name: "Music",
  url: "https://example.test",
  username: "listener",
  hasPassword: true,
};
const snapshot = { songs: [], albums: [], artists: [], playlists: [] };
const api = {
  onLibraryUpdated: vi.fn(),
  loadServers: vi.fn(),
  connect: vi.fn(),
  getSnapshot: vi.fn(),
  disconnect: vi.fn(),
  sync: vi.fn(),
};
let update: (data: StreamingLibraryUpdate) => Promise<void>;

beforeEach(() => {
  setActivePinia(createPinia());
  api.onLibraryUpdated.mockImplementation((callback) => {
    update = callback;
    return vi.fn();
  });
  api.loadServers.mockResolvedValue({ servers: [server], activeServerId: server.id });
  api.connect.mockResolvedValue({ ok: true, server });
  api.getSnapshot.mockResolvedValue(snapshot);
  api.sync.mockResolvedValue(true);
  window.api = { streaming: api } as unknown as typeof window.api;
});

it("shares startup and waits for the final library batch", async () => {
  const streaming = useStreamingStore();
  await Promise.all([streaming.init(), streaming.init()]);
  expect(api.onLibraryUpdated).toHaveBeenCalledOnce();
  expect(api.loadServers).toHaveBeenCalledOnce();
  await Promise.all([streaming.refreshLibrary(), streaming.refreshLibrary()]);
  expect(api.sync).toHaveBeenCalledOnce();
  expect(api.getSnapshot).toHaveBeenCalledOnce();
  await update({ serverId: server.id, syncing: true });
  expect(streaming.loading).toBe(true);
  await update({ serverId: server.id, syncing: false });
  expect(streaming.loading).toBe(false);
});

it("discards a library read that finishes after disconnecting", async () => {
  const streaming = useStreamingStore();
  await streaming.init();
  api.getSnapshot.mockResolvedValueOnce({ ...snapshot, songs: [{ id: "old" }] });
  const pending = streaming.refreshLibrary();
  streaming.disconnect();
  await pending;
  expect(api.getSnapshot).toHaveBeenCalledOnce();
  expect(api.sync).not.toHaveBeenCalled();
  expect(streaming.songs).toEqual([]);
  expect(streaming.loading).toBe(false);
});
