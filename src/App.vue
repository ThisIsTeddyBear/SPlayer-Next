<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useMediaStore } from "@/stores/media";
import { useThemeStore } from "@/stores/theme";
import { useStatusStore } from "@/stores/status";
import SongBackground from "@/components/SongBackground.vue";
import { extractColorFromUrl } from "@/utils/color";

const settings = useSettingsStore();
const media = useMediaStore();
const theme = useThemeStore();
const status = useStatusStore();

// 音频加载期间缩略图可能尚未就绪，保留色板并使上一首未完成的取色失效。
watch(
  [
    () => media.track?.cover || (media.track && status.trackLoading ? undefined : null),
    () => !!media.track,
    () => settings.player.followCoverColor,
    () => theme.songThemeEnabled,
  ] as const,
  ([cover, loaded]) => {
    theme.songLoaded = loaded;
    extractColorFromUrl(cover);
  },
  { immediate: true },
);

watchEffect(() => {
  const v = settings.appearance.fontFamily;
  const root = document.documentElement.style;
  if (v) root.setProperty("--user-font", `${v}, var(--app-font)`);
  else root.removeProperty("--user-font");
});
</script>

<template>
  <AppBackground />
  <SongBackground />
  <RouterView />
</template>
