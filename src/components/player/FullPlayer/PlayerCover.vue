<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

const props = withDefaults(
  defineProps<{ fullscreen?: boolean; animate?: boolean; loadOriginal?: boolean }>(),
  {
    fullscreen: false,
    animate: true,
    loadOriginal: true,
  },
);

const media = useMediaStore();
const status = useStatusStore();
const { isPlaying } = storeToRefs(status);

/** 加载中的歌曲使用队列当前项作为封面兜底。 */
const displayTrack = computed(() => media.track ?? status.currentTrack);

const original = ref<string>();
const readingOriginal = ref(false);

const coverSrc = computed(() => {
  const track = displayTrack.value;
  if (!props.loadOriginal) return track?.cover;
  if (track?.source === "local") return original.value || track.cover || track.coverOriginal;
  return track?.coverOriginal || track?.cover;
});

watch(
  [
    () => media.track?.id,
    () => media.track?.source,
    () => media.track?.cover,
    () => props.loadOriginal && status.isPlayerExpanded && !status.trackLoading,
  ] as const,
  async ([id, source, , canReadOriginal], _, onCleanup) => {
    original.value = undefined;
    if (!id || source !== "local" || !canReadOriginal) return;

    let cancelled = false;
    let image: HTMLImageElement | undefined;
    readingOriginal.value = true;
    onCleanup(() => {
      cancelled = true;
      readingOriginal.value = false;
      image?.removeAttribute("src");
    });
    try {
      const result = await window.api.player.getCoverRaw();
      if (cancelled || !result.success || !result.data) return;
      image = new Image();
      image.decoding = "async";
      image.src = result.data;
      await image.decode();
      if (!cancelled) original.value = result.data;
    } catch {
      // 原图不可用时继续显示缩略图。
    } finally {
      if (!cancelled) readingOriginal.value = false;
    }
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="relative"
    :class="
      fullscreen
        ? 'w-full h-full aspect-auto rounded-none bg-transparent overflow-hidden shrink-0'
        : [
            'w-full aspect-square rounded-[8px] overflow-hidden shrink-0',
            'shadow-[0_0_20px_10px_rgba(0,0,0,0.1)]',
            animate && 'transition-transform duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)]',
            animate && (isPlaying ? 'scale-100' : 'scale-90'),
          ]
    "
  >
    <PlaybackArtwork
      :src="coverSrc"
      :pending="status.trackLoading || readingOriginal"
      class="size-full"
      :class="fullscreen && 'player-cover-fullscreen'"
    />
  </div>
</template>

<style scoped>
.player-cover-fullscreen {
  mask-image: linear-gradient(
    to right,
    rgba(0, 0, 0, 1) 0%,
    rgba(0, 0, 0, 0.98) 10%,
    rgba(0, 0, 0, 0.92) 22%,
    rgba(0, 0, 0, 0.82) 32%,
    rgba(0, 0, 0, 0.68) 42%,
    rgba(0, 0, 0, 0.52) 52%,
    rgba(0, 0, 0, 0.36) 62%,
    rgba(0, 0, 0, 0.22) 72%,
    rgba(0, 0, 0, 0.1) 82%,
    rgba(0, 0, 0, 0.03) 92%,
    rgba(0, 0, 0, 0) 100%
  );
}
</style>
