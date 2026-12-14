<script setup lang="ts">
import type { LyricLine } from "@shared/types/lyrics";
import {
  getWordSweepProgress,
  hasLyricWordTiming,
  pickPrimaryIndex,
} from "@shared/utils/lyricSync";
import { getLineRomaji, getLineText, getWordText } from "@shared/utils/lyrics";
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
const primary = computed(() => getLineText(line.value));
const sweep = computed(
  () => !!line.value && settings.lyric.enableWordHighlight && hasLyricWordTiming(line.value),
);
const secondary = computed(() => {
  const original = primary.value.trim();
  const translation = line.value?.translatedLyric.trim();
  if (settings.lyric.showTranslation && translation && translation !== original) return translation;
  const reading = showRomanization.value ? getLineRomaji(line.value).trim() : "";
  return reading === original ? "" : reading;
});

let lyricTime = 0;
let words: NodeListOf<HTMLSpanElement> | undefined;
let progress: number[] = [];

const paintWords = (): void => {
  if (!sweep.value || !line.value || !words) return;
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
  const timeChanged = lyricTime !== ms;
  lyricTime = ms;
  const current = lines.value[pickPrimaryIndex(lines.value, ms)];
  const active = current && ms < current.endTime ? current : undefined;
  if (active !== line.value) {
    words = undefined;
    line.value = active;
  } else if (timeChanged) {
    paintWords();
  }
};

watch(
  [line, sweep],
  () => {
    words = sweep.value ? primaryRef.value?.querySelectorAll("span") : undefined;
    progress = [];
    paintWords();
  },
  { flush: "post" },
);

defineExpose({ setCurrentTime });
</script>

<template>
  <div v-if="line" class="video-caption pointer-events-none text-center">
    <p ref="primaryRef" class="caption-line" :class="{ 'caption-sweep': sweep }" dir="auto">
      <template v-if="sweep">
        <span v-for="(word, index) in line.words" :key="index">{{ getWordText(word) }}</span>
      </template>
      <template v-else>{{ primary }}</template>
    </p>
    <p v-if="secondary" class="caption-secondary" dir="auto">{{ secondary }}</p>
  </div>
</template>

<style scoped>
.video-caption {
  width: fit-content;
  max-width: min(88%, 52rem);
  color: #fff;
  font-weight: 600;
}

.caption-line {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: clamp(1rem, min(1.62vw, 3.2vh), 1.7rem);
  line-height: 1.2;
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
  margin: 0.18em 0 0;
  color: rgb(255 255 255 / 0.76);
  font-size: clamp(0.75rem, min(1vw, 2vh), 1rem);
  line-height: 1.3;
  overflow-wrap: anywhere;
  text-wrap: balance;
}
</style>
