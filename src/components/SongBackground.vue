<script setup lang="ts">
import { useThemeStore } from "@/stores/theme";

const theme = useThemeStore();
const visibility = useDocumentVisibility();

const source = computed(() => (theme.songThemeActive ? theme.songArtwork?.background : undefined));
const layers = reactive<[string, string]>([source.value ?? "", ""]);
const activeLayer = ref(0);

watch(source, (background) => {
  if (!background) {
    layers[0] = "";
    layers[1] = "";
    return;
  }
  if (background === layers[activeLayer.value]) return;

  // 固定两层，快速切歌时不会叠加更多全屏图层。
  activeLayer.value = 1 - activeLayer.value;
  layers[activeLayer.value] = background;
});
</script>

<template>
  <div
    v-if="source"
    class="song-background"
    :class="{
      'is-dark': theme.isDark,
      'with-wallpaper': theme.effectiveStyle === 'image',
      'without-motion': visibility !== 'visible',
    }"
    aria-hidden="true"
  >
    <div
      v-for="(background, i) in layers"
      :key="i"
      class="artwork-layer"
      :class="{ active: i === activeLayer }"
      :style="{
        backgroundImage: background ? `var(--artwork-shade), url(${background})` : undefined,
      }"
    />
  </div>
</template>

<style scoped>
.song-background {
  --artwork-shade: linear-gradient(
    to bottom,
    rgb(246 246 246 / 0.77),
    rgb(246 246 246 / 0.84) 55%,
    rgb(246 246 246 / 0.94)
  );
  position: fixed;
  z-index: -1;
  inset: 0;
  pointer-events: none;
  background-color: rgb(var(--s-surface));
}

.song-background.is-dark {
  --artwork-shade: linear-gradient(
    to bottom,
    rgb(12 13 16 / 0.58),
    rgb(12 13 16 / 0.72) 55%,
    rgb(12 13 16 / 0.88)
  );
}

.artwork-layer {
  position: absolute;
  inset: 0;
  background-size: 100% 100%;
  opacity: 0;
  transition: opacity 360ms ease;
}

.artwork-layer.active {
  opacity: 1;
}

.with-wallpaper {
  background-color: transparent;
  opacity: 0.55;
}

.without-motion .artwork-layer {
  transition: none;
}

@media (prefers-reduced-motion: reduce) {
  .artwork-layer {
    transition: none;
  }
}
</style>
