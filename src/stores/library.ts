import localforage from "localforage";
import type { Track, Artist } from "@shared/types/player";
import type { AlbumSummary, ArtistSummary, ScanProgress } from "@shared/types/library";
import type { Collection } from "@/types/collection";
import type { ArtistProfile, CoverItem } from "@/types/artist";
import { buildFolderTree, countFolders } from "@/utils/folderTree";

const trackDb = localforage.createInstance({ name: "splayer", storeName: "library" });

const LIKED_IDS_KEY = "liked-ids";

export const useLibraryStore = defineStore("library", () => {
  const tracks = shallowRef<Track[]>([]);
  const scanDirs = ref<string[]>([]);
  const scanning = ref(false);
  const scanProgress = ref<ScanProgress | null>(null);
  const initialized = ref(false);
  const artistAvatars = shallowRef<Record<string, string>>({});
  const likedOrderedIds = shallowRef<string[]>([]);
  const likedIdSet = shallowRef<Set<string>>(new Set());

  // 首页和系统媒体控件都能收藏，不能等到用户打开曲库后才读取已有收藏。
  let likesReady: Promise<void> | undefined;
  const loadLikes = (): Promise<void> => {
    likesReady ??= trackDb
      .getItem<string[]>(LIKED_IDS_KEY)
      .then((ids) => {
        if (!Array.isArray(ids)) return;
        likedOrderedIds.value = ids;
        likedIdSet.value = new Set(ids);
      })
      .catch((error) => {
        likesReady = undefined;
        throw error;
      });
    return likesReady;
  };
  void loadLikes().catch(console.error);

  const isLiked = (trackId: string): boolean => likedIdSet.value.has(trackId);

  /**
   */
  const toggleLike = async (trackId: string): Promise<boolean> => {
    if (!trackId) return false;
    await loadLikes();
    const previous = likedOrderedIds.value;
    const next = new Set(likedIdSet.value);
    if (next.has(trackId)) {
      next.delete(trackId);
      likedOrderedIds.value = likedOrderedIds.value.filter((id) => id !== trackId);
    } else {
      next.add(trackId);
      likedOrderedIds.value = [trackId, ...likedOrderedIds.value];
    }
    likedIdSet.value = next;
    try {
      await trackDb.setItem(LIKED_IDS_KEY, likedOrderedIds.value);
    } catch (error) {
      if (likedIdSet.value === next) {
        likedOrderedIds.value = previous;
        likedIdSet.value = new Set(previous);
      }
      throw error;
    }
    return next.has(trackId);
  };

  const normalizeArtistName = (name: string): string => name.trim().toLowerCase();

  /**
   */
  const getArtistAvatar = (artistName: string): string | undefined => {
    const key = normalizeArtistName(artistName);
    if (!key) return;
    return artistAvatars.value[key];
  };

  /**
   */
  const setArtistAvatar = (artistName: string, avatar: string): void => {
    const key = normalizeArtistName(artistName);
    if (!key || !avatar) return;
    if (artistAvatars.value[key] === avatar) return;
    artistAvatars.value = { ...artistAvatars.value, [key]: avatar };
  };

  let unsubscribeImages: (() => void) | undefined;
  const loadArtistAvatars = async (artistNames?: readonly string[]): Promise<void> => {
    const names = [
      ...new Set(artistNames ?? tracks.value.flatMap((t) => t.artists.map((a) => a.name))),
    ].filter((name) => !getArtistAvatar(name));
    if (!names.length) return;
    unsubscribeImages ??= window.api.library.onArtistImage(({ artistName, image }) => {
      setArtistAvatar(artistName, image);
    });
    const response = await window.api.library.prefetchArtistImages(names);
    if (!response.success || !response.data) return;
    artistAvatars.value = { ...artistAvatars.value, ...response.data };
  };

  const loadArtistAvatar = async (artistName: string): Promise<string | undefined> => {
    const response = await window.api.library.prefetchArtistImages([artistName]);
    if (!response.success || !response.data) return;
    artistAvatars.value = { ...artistAvatars.value, ...response.data };
    return getArtistAvatar(artistName);
  };

  const cacheTracks = (items: Track[]): void => {
    trackDb.setItem("tracks", toRaw(items)).catch(() => {});
  };

  let tracksRevision = 0;
  const refreshTracks = async (): Promise<void> => {
    const revision = ++tracksRevision;
    const res = await window.api.library.getTracks();
    if (revision !== tracksRevision || !res.success || !res.data) return;
    tracks.value = res.data;
    cacheTracks(res.data);
    void loadArtistAvatars().catch(console.error);
  };

  let pendingLoad: Promise<void> | undefined;
  const load = (): Promise<void> => {
    if (pendingLoad) return pendingLoad;
    pendingLoad = loadLibrary().finally(() => {
      pendingLoad = undefined;
    });
    return pendingLoad;
  };

  const loadLibrary = async (): Promise<void> => {
    const revision = tracksRevision;
    const initialDirs = scanDirs.value;
    const [cached] = await Promise.all([
      trackDb.getItem<Track[]>("tracks").catch(() => null),
      loadLikes().catch(console.error),
    ]);
    if (!initialized.value && revision === tracksRevision && cached?.length) tracks.value = cached;
    const [, dirsRes] = await Promise.all([refreshTracks(), window.api.library.getScanDirs()]);
    if (scanDirs.value === initialDirs && dirsRes.success && dirsRes.data) {
      scanDirs.value = dirsRes.data;
    }
    initialized.value = true;
  };

  const startScan = async (incremental = true): Promise<void> => {
    if (scanning.value) return;
    subscribeScanProgress();
    scanning.value = true;
    scanProgress.value = { phase: "scanning", total: 0, scanned: 0 };
    try {
      const res = await window.api.library.scan(incremental);
      if (!res.success) {
        scanning.value = false;
        scanProgress.value = null;
      }
    } catch {
      scanning.value = false;
      scanProgress.value = null;
    }
  };

  const cancelScan = async (): Promise<void> => {
    await window.api.library.cancelScan();
    scanning.value = false;
    scanProgress.value = null;
  };

  const addScanDir = async (): Promise<{ success: boolean; error?: string }> => {
    const res = await window.api.library.addScanDir();
    if (res.success) {
      const newDir = res.data as string;
      scanDirs.value = [...scanDirs.value, newDir];
    }
    return res;
  };

  const removeScanDir = async (dir: string): Promise<void> => {
    const result = await window.api.library.removeScanDir(dir);
    if (!result.success) return;
    scanDirs.value = scanDirs.value.filter((d) => d !== dir);
    if (scanning.value) {
      scanning.value = false;
      scanProgress.value = null;
    }
    await refreshTracks();
  };

  let unsubscribe: (() => void) | null = null;

  const subscribeScanProgress = (): void => {
    if (unsubscribe) return;
    unsubscribe = window.api.library.onScanProgress((data) => {
      scanProgress.value = data;
      if (data.phase === "done") {
        scanning.value = false;
        void refreshTracks().catch(console.error);
      } else if (data.phase === "error") {
        scanning.value = false;
      }
    });
  };

  onScopeDispose(() => {
    unsubscribe?.();
    unsubscribeImages?.();
  });

  const deleteTracks = async (paths: string[], selected: readonly Track[]) => {
    // 主进程会在移动文件前取消扫描，不再发送完成事件。
    if (scanning.value) {
      scanning.value = false;
      scanProgress.value = null;
    }
    const res = await window.api.library.deleteTracks(paths);
    if (res.success && res.data?.deletedPaths.length) {
      ++tracksRevision;
      const pathSet = new Set(res.data.deletedPaths);
      const deletedIds = new Set(
        tracks.value
          .filter(
            (t) =>
              (t.path && pathSet.has(t.path)) || (t.cueAudioPath && pathSet.has(t.cueAudioPath)),
          )
          .map((t) => t.id),
      );
      for (const track of selected) {
        if (track.path && pathSet.has(track.path)) deletedIds.add(track.id);
      }
      const remaining = tracks.value.filter((t) => !deletedIds.has(t.id));
      tracks.value = remaining;
      if (initialized.value) cacheTracks(remaining);
      await loadLikes().catch(console.error);
      if (deletedIds.size > 0 && likedOrderedIds.value.some((id) => deletedIds.has(id))) {
        const filtered = likedOrderedIds.value.filter((id) => !deletedIds.has(id));
        likedOrderedIds.value = filtered;
        likedIdSet.value = new Set(filtered);
        void trackDb.setItem(LIKED_IDS_KEY, filtered).catch(console.error);
      }
      return deletedIds;
    }
    return new Set<string>();
  };

  /**
   */
  const applyTrackUpdates = (updates: Track[]): void => {
    if (updates.length === 0) return;
    const byId = new Map(updates.map((item) => [item.id, item]));
    if (!tracks.value.some((item) => byId.has(item.id))) return;
    ++tracksRevision;
    tracks.value = tracks.value.map((item) => byId.get(item.id) ?? item);
    cacheTracks(tracks.value);
  };

  const folderTree = computed(() => buildFolderTree(tracks.value, scanDirs.value));

  const folderCount = computed(() => countFolders(folderTree.value));

  const getAlbumList = async (): Promise<AlbumSummary[]> => {
    const res = await window.api.library.getAlbums();
    return res.success && res.data ? res.data : [];
  };

  const getArtistList = async (): Promise<ArtistSummary[]> => {
    const res = await window.api.library.getArtists();
    return res.success && res.data ? res.data : [];
  };

  const getAlbumCollection = async (albumName: string): Promise<Collection | null> => {
    const res = await window.api.library.getAlbumTracks(albumName);
    if (!res.success || !res.data?.length) return null;
    const albumTracks = res.data;
    const artistMap = new Map<string, Artist>();
    for (const t of albumTracks) {
      for (const a of t.artists) {
        const key = a.name.toLowerCase();
        if (!artistMap.has(key)) artistMap.set(key, a);
      }
    }
    return {
      id: encodeURIComponent(albumName),
      type: "album",
      source: "local",
      title: albumName,
      cover: albumTracks.find((t) => t.cover)?.cover,
      artists: [...artistMap.values()],
      tracks: albumTracks,
      trackCount: albumTracks.length,
    };
  };

  const getArtistProfile = async (artistName: string): Promise<ArtistProfile | null> => {
    const name = artistName.trim();
    if (!name) return null;
    const res = await window.api.library.getArtistTracks(name);
    if (!res.success || !res.data?.length) return null;
    const artistTracks = res.data;
    const albumMap = new Map<string, { cover?: string; count: number }>();
    for (const t of artistTracks) {
      if (!t.album?.name) continue;
      const key = t.album.name;
      const existing = albumMap.get(key);
      if (existing) {
        existing.count++;
        if (!existing.cover && t.cover) existing.cover = t.cover;
      } else {
        albumMap.set(key, { cover: t.cover, count: 1 });
      }
    }
    const albums: CoverItem[] = [...albumMap.entries()].map(([albumName, info]) => ({
      id: encodeURIComponent(albumName),
      title: albumName,
      cover: info.cover,
      trackCount: info.count,
    }));
    return {
      id: encodeURIComponent(name),
      name,
      avatar: getArtistAvatar(name),
      source: "local",
      tracks: artistTracks,
      albums,
      trackCount: artistTracks.length,
      albumCount: albums.length,
    };
  };

  return {
    tracks,
    scanDirs,
    scanning,
    scanProgress,
    initialized,
    artistAvatars,
    likedOrderedIds,
    likedIdSet,
    isLiked,
    toggleLike,
    load,
    startScan,
    cancelScan,
    addScanDir,
    removeScanDir,
    deleteTracks,
    applyTrackUpdates,
    getArtistAvatar,
    setArtistAvatar,
    loadArtistAvatars,
    loadArtistAvatar,
    getArtistList,
    getAlbumList,
    getAlbumCollection,
    getArtistProfile,
    folderTree,
    folderCount,
  };
});
