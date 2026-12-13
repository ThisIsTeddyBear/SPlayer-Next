<script setup lang="ts">
import type { LyricLine } from "@shared/types/lyrics";
import { getWordSweepProgress, pickPrimaryIndex } from "@shared/utils/lyricSync";
import { getLineRomaji, getWordText } from "@shared/utils/lyrics";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";

const media = useMediaStore();
const settings = useSettingsStore();
const line = shallowRef<LyricLine>();
const primaryRef = ref<HTMLElement>();
const lines = computed(() =>
  media.parsedLyric.filter((item) => !item.isBG && item.words.some((word) => word.word.trim())),
);
const showRomanization = computed(() =>
  settings.lyric.engine === "amll"
    ? settings.lyric.amllShowLineRomanization || settings.lyric.amllShowWordRomanization
    : settings.lyric.showRomanization,
);
const secondary = computed(() => {
  if (settings.lyric.showTranslation && line.value?.translatedLyric) {
    return line.value.translatedLyric;
  }
  if (showRomanization.value) return getLineRomaji(line.value);
  return "";
});

let lyricTime = 0;
let words: NodeListOf<HTMLSpanElement> | undefined;
let progress: number[] = [];

const paintWords = (): void => {
  if (!settings.lyric.enableWordHighlight || !line.value || !words) return;
  const current = line.value;
  for (let i = 0; i < words.length; i++) {
    const value = Math.round(
      getWordSweepProgress(current.words[i], current.startTime, lyricTime) * 100,
    );
    if (progress[i] !== value) {
      progress[i] = value;
      words[i].style.setProperty("--caption-progress", `${value}%`);
    }
  }
};

/** 只在切换句子时更新 Vue 状态，逐字进度直接绘制到当前行。 */
const setCurrentTime = (ms: number): void => {
  lyricTime = ms;
  const current = lines.value[pickPrimaryIndex(lines.value, ms)];
  const active = current && ms < current.endTime ? current : undefined;
  if (active !== line.value) {
    words = undefined;
    line.value = active;
  } else {
    paintWords();
  }
};

watch(
  [line, () => settings.lyric.enableWordHighlight],
  () => {
    words = primaryRef.value?.querySelectorAll("span");
    progress = [];
    paintWords();
  },
  { flush: "post" },
);

defineExpose({ setCurrentTime });
</script>

<template>
  <div v-if="line" class="video-caption pointer-events-none text-center">
    <p
      ref="primaryRef"
      class="caption-line"
      :class="{ 'caption-sweep': settings.lyric.enableWordHighlight }"
      dir="auto"
    >
      <span v-for="(word, index) in line.words" :key="index">{{ getWordText(word) }}</span>
    </p>
    <p v-if="secondary" class="caption-secondary" dir="auto">{{ secondary }}</p>
  </div>
</template>

<style scoped>
.video-caption {
  width: min(88%, 72rem);
  color: #fff;
  font-weight: 650;
  filter: drop-shadow(0 1px 3px rgb(0 0 0 / 0.94));
}

.caption-line {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: clamp(1rem, min(2.35vw, 4.6vh), 2.45rem);
  line-height: 1.24;
  white-space: pre-wrap;
  text-wrap: balance;
}

.caption-sweep > span {
  color: transparent;
  background: linear-gradient(
    var(--caption-direction, 90deg),
    var(--video-accent) var(--caption-progress, 0%),
    #fff var(--caption-progress, 0%)
  );
  background-clip: text;
}

.caption-line:dir(rtl) {
  --caption-direction: 270deg;
}

.caption-secondary {
  margin: 0.28em 0 0;
  color: rgb(255 255 255 / 0.8);
  font-size: clamp(0.75rem, min(1.25vw, 2.9vh), 1.25rem);
  line-height: 1.3;
  overflow-wrap: anywhere;
  text-wrap: balance;
}
</style>
