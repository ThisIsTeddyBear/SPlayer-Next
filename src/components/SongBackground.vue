<script setup lang="ts">
import { argbFromHex, Hct } from "@material/material-color-utilities";
import { useThemeStore } from "@/stores/theme";
import { useStatusStore } from "@/stores/status";

const theme = useThemeStore();
const status = useStatusStore();
const visibility = useDocumentVisibility();
const reducedMotion = usePreferredReducedMotion();

const canAnimate = computed(
  () =>
    visibility.value === "visible" && !status.isPlayerExpanded && reducedMotion.value !== "reduce",
);

const backgroundColors = computed(() => {
  const palette = theme.songPalette;
  if (!theme.songThemeActive || !palette) return undefined;

  const colors = palette.colors.map((hex) => Hct.fromInt(argbFromHex(hex)));
  const primary = colors[0];
  const brightest = colors.reduce(
    (lightest, color) => (color.tone > lightest.tone ? color : lightest),
    primary,
  );
  const glow = brightest.tone >= primary.tone + 10 ? brightest : primary;
  const accent = glow === primary ? (colors[1] ?? primary) : primary;
  const isDark = theme.isDark;

  const toGradientColor = (color: Hct, tone: number, chroma: number, opacity: number) => {
    const cappedChroma = palette.accent ? Math.min(color.chroma, chroma) : 0;
    const argb = Hct.from(color.hue, cappedChroma, tone).toInt();
    return `rgb(${(argb >> 16) & 255} ${(argb >> 8) & 255} ${argb & 255} / ${opacity})`;
  };

  return {
    "--song-background-glow": toGradientColor(
      glow,
      isDark ? 39 + glow.tone * 0.16 : 80 + glow.tone * 0.13,
      36,
      isDark ? 0.64 : 0.3,
    ),
    "--song-background-accent": toGradientColor(
      accent,
      isDark ? 33 + accent.tone * 0.1 : 83 + accent.tone * 0.09,
      52,
      isDark ? 0.58 : 0.26,
    ),
    "--song-background-shadow": toGradientColor(primary, isDark ? 10 : 92, 18, isDark ? 0.6 : 0.24),
  };
});
</script>

<template>
  <div
    class="song-background"
    :class="{ 'with-wallpaper': theme.effectiveStyle === 'image', 'without-motion': !canAnimate }"
    :style="backgroundColors"
    aria-hidden="true"
  />
</template>

<style scoped>
@property --song-background-glow {
  syntax: "<color>";
  inherits: false;
  initial-value: transparent;
}

@property --song-background-accent {
  syntax: "<color>";
  inherits: false;
  initial-value: transparent;
}

@property --song-background-shadow {
  syntax: "<color>";
  inherits: false;
  initial-value: transparent;
}

.song-background {
  position: absolute;
  z-index: -1;
  inset: 0;
  pointer-events: none;
  background-image:
    radial-gradient(ellipse 59% 77% at 14% 3%, var(--song-background-glow), transparent),
    radial-gradient(ellipse 57% 70% at 90% 12%, var(--song-background-accent), transparent),
    radial-gradient(ellipse 87% 53% at 50% 102%, var(--song-background-shadow), transparent);
  background-color: var(--s-app-bg);
  /* 直接过渡当前色值，连续切歌时从屏幕上正在显示的颜色继续过渡。 */
  transition:
    --song-background-glow 700ms ease,
    --song-background-accent 700ms ease,
    --song-background-shadow 700ms ease,
    background-color 700ms ease;
}

.with-wallpaper {
  opacity: 0.55;
}

.without-motion {
  transition: none;
}
</style>
