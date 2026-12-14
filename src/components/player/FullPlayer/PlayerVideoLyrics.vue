<script setup lang="ts">
import type { LyricLine } from "@shared/types/lyrics";
import { getLineRomaji, getLineText } from "@shared/utils/lyrics";
import { getCurrentTime } from "@/services/playback";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import Lyrics from "@/components/player/Lyrics/index.vue";
import AMLLLyrics from "@/components/player/Lyrics/AMLLLyrics.vue";

const props = defineProps<{ useAmll: boolean }>();

const media = useMediaStore();
const settings = useSettingsStore();
const status = useStatusStore();
const renderer = ref<InstanceType<typeof Lyrics> | InstanceType<typeof AMLLLyrics>>();
const initialTime = getCurrentTime() + status.lyricOffsetMs;

const captionLines = computed<LyricLine[]>(() => {
  const lyric = settings.lyric;
  const showRomanization = props.useAmll
    ? lyric.amllShowLineRomanization || lyric.amllShowWordRomanization
    : lyric.showRomanization;
  return media.parsedLyric.flatMap((line) => {
    const text = getLineText(line).trim();
    if (line.isBG || !text) return [];

    const translation = lyric.showTranslation ? line.translatedLyric.trim() : "";
    const translatedLyric = translation === text ? "" : translation;
    const reading = showRomanization && !translatedLyric ? getLineRomaji(line).trim() : "";
    return [
      {
        ...line,
        alignment: "center",
        translatedLyric,
        romanLyric: reading === text ? "" : reading,
      },
    ];
  });
});

const setCurrentTime = (time: number, seeking?: boolean): void => {
  renderer.value?.setCurrentTime(time, seeking);
};

const freeze = (): void => renderer.value?.freeze();
const resume = (): void => renderer.value?.resume();

defineExpose({ setCurrentTime, freeze, resume });
</script>

<template>
  <div class="video-caption pointer-events-none">
    <AMLLLyrics
      v-if="useAmll"
      ref="renderer"
      compact-caption
      :lyric-lines="captionLines"
      :initial-time="initialTime"
      :playing="status.isPlaying"
      :align-position="0.62"
      :word-fade-width="settings.lyric.wordFadeWidth"
      :hide-passed-lines="settings.lyric.hidePassedLines"
      :show-word-romanization="false"
    />
    <Lyrics
      v-else
      ref="renderer"
      class="video-caption-engine"
      :lyric-lines="captionLines"
      :initial-time="initialTime"
      :playing="status.isPlaying"
      :align-position="0.62"
      :word-fade-width="settings.lyric.wordFadeWidth"
      :inactive-alpha="settings.lyric.inactiveAlpha"
      :hide-passed-lines="settings.lyric.hidePassedLines"
      :animate-line-transitions="false"
      :enable-scroll-preroll="false"
      :enable-word-highlight="settings.lyric.enableWordHighlight"
      :enable-float-animation="settings.lyric.enableFloatAnimation"
      :enable-emphasize-effect="settings.lyric.enableEmphasizeEffect"
      :min-interlude-gap="Infinity"
    />
  </div>
</template>

<style scoped>
.video-caption {
  --lp-padding-x: 0.75rem;
  --lp-line-padding: 0;
  --lp-sub-font-size: max(0.58em, 0.72rem);
  --lp-sub-active-opacity: 0.76;
  font-size: clamp(0.95rem, min(calc(var(--video-lyric-font-size) * 0.65), 1.5vw, 3vh), 1.6rem);
  text-align: center;
  text-shadow: 0 1px 3px rgb(0 0 0 / 0.8);
}

.video-caption-engine {
  --lp-duet-indent: 0px;
  width: 100%;
  height: 100%;
}

.video-caption :deep(.lp-line:not(.active)),
.video-caption :deep(.lp-line.active ~ .lp-line.active),
.video-caption :deep(.amll-compact-group:not(.amll-compact-active)),
.video-caption :deep([data-amll-role="interlude-dot-container"]) {
  visibility: hidden;
}

.video-caption :deep(.lp-content),
.video-caption :deep(.amll-compact-line) {
  width: fit-content;
  min-width: 0;
  max-width: 100%;
  margin-inline: auto;
  padding: 0.24rem 0.72rem;
  border-radius: 9px;
  background: rgb(0 0 0 / 0.67);
  text-align: center;
  transform-origin: center;
  pointer-events: none;
}

.video-caption :deep(.amll-compact-line) {
  margin-block: 0;
}

.video-caption :deep(.lp-sub),
.video-caption :deep(.amll-compact-group),
.video-caption :deep(.amll-compact-line),
.video-caption :deep(.amll-compact-line > *) {
  transition: none;
}

.video-caption :deep(.amll-compact-group) {
  align-items: center;
  padding-block: 0;
}

.video-caption :deep(.lp-content::before) {
  display: none;
}

.video-caption :deep(.lp-line:not(.bg) .lp-content),
.video-caption :deep(.lp-main),
.video-caption :deep(.amll-compact-line *) {
  pointer-events: none;
}

@media (prefers-reduced-motion: no-preference) {
  .video-caption :deep(.lp-line.active:not(.lp-line.active ~ .lp-line.active) > .lp-content > *),
  .video-caption :deep(.amll-compact-active > .amll-compact-line > *) {
    animation: video-caption-settle 100ms cubic-bezier(0.2, 0.75, 0.25, 1);
  }
}

@keyframes video-caption-settle {
  from {
    translate: 0 4px;
  }

  to {
    translate: 0 0;
  }
}
</style>
