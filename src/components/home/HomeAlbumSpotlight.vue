<script setup lang="ts">
import type { AlbumSummary } from "@shared/types/library";
import { toast } from "@/composables/useToast";
import * as player from "@/core/player";
import { useLibraryStore } from "@/stores/library";

const { t } = useI18n();
const library = useLibraryStore();
const visibility = useDocumentVisibility();
const active = ref(false);
const loading = ref(true);
const startingPlayback = ref(false);
const album = shallowRef<AlbumSummary>();
let selectedDay: number | undefined;

onActivated(() => {
  active.value = true;
});
onDeactivated(() => {
  active.value = false;
});

watch([active, visibility, () => library.tracks], ([isActive, state], _, onCleanup) => {
  if (!isActive || state !== "visible") return;

  let cancelled = false;
  let timer: number | undefined;
  onCleanup(() => {
    cancelled = true;
    window.clearTimeout(timer);
  });

  const refresh = async (): Promise<void> => {
    const today = new Date();
    const year = today.getFullYear();
    const month = today.getMonth();
    const date = today.getDate();
    const nextDay = new Date(year, month, date + 1);
    // 将本地日期转为日序号，避免夏令时影响轮换间隔。
    const dayIndex = Date.UTC(year, month, date) / 86_400_000;

    try {
      const albums = (await library.getAlbumList()).filter((item) => item.name.trim());
      if (cancelled) return;

      const previousName = album.value?.name;
      const current = selectedDay === dayIndex && albums.find((item) => item.name === previousName);
      if (current) {
        album.value = current;
        return;
      }

      const multiTrackAlbums = albums.filter((item) => item.trackCount > 1);
      const candidates = multiTrackAlbums.length ? multiTrackAlbums : albums;
      candidates.sort((a, b) => a.name.localeCompare(b.name));
      album.value = candidates.length ? candidates[dayIndex % candidates.length] : undefined;
      selectedDay = dayIndex;
    } catch (error) {
      if (!cancelled) console.warn("[home] album spotlight failed:", error);
    } finally {
      if (!cancelled) {
        loading.value = false;
        timer = window.setTimeout(() => void refresh(), nextDay.getTime() - Date.now());
      }
    }
  };

  void refresh();
});

const playAlbum = async (): Promise<void> => {
  if (!album.value || startingPlayback.value) return;

  const { name } = album.value;
  startingPlayback.value = true;
  try {
    const collection = await library.getAlbumCollection(name);
    if (!collection) {
      toast.warning(t("home.spotlight.playFailed"));
      return;
    }
    await player.playFrom(collection.tracks, 0, {
      provider: collection.source,
      originId: collection.id,
      originType: "album",
      originName: collection.title,
    });
  } catch (error) {
    console.warn("[home] album spotlight playback failed:", error);
    toast.error(t("home.spotlight.playFailed"));
  } finally {
    startingPlayback.value = false;
  }
};
</script>

<template>
  <section
    v-if="album || loading"
    class="album-spotlight"
    aria-labelledby="home-album-spotlight-title"
    :aria-busy="loading"
  >
    <h2 id="home-album-spotlight-title" class="mb-4 text-lg font-semibold tracking-tight">
      {{ t("home.spotlight.title") }}
    </h2>
    <div v-if="album" class="spotlight-content">
      <SImg :src="album.cover" class="aspect-square w-full rounded-lg" />
      <div class="min-w-0">
        <h3 class="line-clamp-2 text-xl leading-tight font-semibold" :title="album.name">
          {{ album.name }}
        </h3>
        <p class="mt-1 truncate text-sm text-on-surface/70" :title="album.artist">
          {{ album.artist || t("song.unknownArtist") }}
        </p>
        <p class="mt-1 text-xs text-on-surface/65">
          {{ t("home.spotlight.trackCount", { count: album.trackCount }, album.trackCount) }}
        </p>
        <SButton
          variant="secondary"
          round
          class="mt-4"
          :loading="startingPlayback"
          @click="playAlbum"
        >
          <template #icon><IconLucidePlay /></template>
          {{ t("home.spotlight.play") }}
        </SButton>
      </div>
    </div>
    <div v-else class="spotlight-content" role="status">
      <span class="sr-only">{{ t("common.loading") }}</span>
      <div class="aspect-square rounded-lg bg-on-surface/6" aria-hidden="true" />
      <div aria-hidden="true">
        <div class="h-5 w-4/5 rounded bg-on-surface/6" />
        <div class="mt-2 h-3 w-3/5 rounded bg-on-surface/6" />
        <div class="mt-4 h-8 w-24 rounded-full bg-on-surface/6" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.album-spotlight {
  display: flex;
  min-width: 0;
  flex-direction: column;
  justify-content: center;
  padding: clamp(16px, 2.4cqi, 28px);
  border: 1px solid rgb(var(--s-on-surface) / 0.08);
  border-radius: 22px;
  background: var(--home-panel, rgb(var(--s-surface-panel)));
  color: rgb(var(--s-on-surface));
}

.spotlight-content {
  display: grid;
  grid-template-columns: clamp(80px, 14cqi, 156px) minmax(0, 1fr);
  align-items: center;
  gap: clamp(12px, 2cqi, 22px);
}
</style>
