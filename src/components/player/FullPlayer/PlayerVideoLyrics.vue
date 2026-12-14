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
const secondary = computed<{ text: string; language?: string } | undefined>(() => {
  const original = primary.value.trim();
  const translation = line.value?.translatedLyric.trim();
  if (settings.lyric.showTranslation && translation && translation !== original) {
    return { text: translation };
  }
  const reading = showRomanization.value ? getLineRomaji(line.value).trim() : "";
  return reading && reading !== original ? { text: reading, language: "und-Latn" } : undefined;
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
    <p
      ref="primaryRef"
      class="caption-line"
      :class="{ 'caption-sweep': sweep }"
      :lang="line.language"
      dir="auto"
    >
      <template v-if="sweep">
        <span v-for="(word, index) in line.words" :key="index">{{ getWordText(word) }}</span>
      </template>
      <template v-else>{{ primary }}</template>
    </p>
    <p v-if="secondary" class="caption-secondary" :lang="secondary.language" dir="auto">
      {{ secondary.text }}
    </p>
  </div>
</template>

<style scoped>
.video-caption {
  width: fit-content;
  max-width: min(88%, 52rem);
  color: var(--lp-color, #fff);
  text-shadow: 0 1px 2px #000, 0 2px 10px rgb(0 0 0 / 0.85);
}

.caption-line {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: clamp(0.95rem, min(1.5vw, 3vh), 1.6rem);
  line-height: 1.25;
  white-space: pre-wrap;
  text-wrap: balance;
}

.caption-sweep > span {
  display: inline-block;
  max-width: 100%;
  padding-block: 0.2em;
  margin-block: -0.2em;
  --caption-feather-end: calc(var(--caption-progress, 0%) * 1.14);
  mask-image: linear-gradient(
    var(--caption-direction, to right),
    #000 calc(var(--caption-feather-end) - 14%),
    rgb(0 0 0 / 0.65) var(--caption-feather-end)
  );
}

.caption-line:dir(rtl) {
  --caption-direction: to left;
}

.caption-secondary {
  margin: 0.18em 0 0;
  color: color-mix(in srgb, var(--lp-color, #fff) 76%, transparent);
  font-size: clamp(0.72rem, min(0.94vw, 1.9vh), 0.94rem);
  font-weight: 500;
  line-height: 1.3;
  overflow-wrap: anywhere;
  text-wrap: balance;
}

.video-caption [lang]:lang(zh) {
  font-family: var(--lyric-font-zh, inherit);
}

.video-caption [lang]:lang(ja) {
  font-family: var(--lyric-font-ja, inherit);
}

.video-caption [lang]:lang(ko) {
  font-family: var(--lyric-font-ko, inherit);
}

.video-caption [lang]:lang(und-Latn) {
  font-family: var(--lyric-font-latin, inherit);
}
</style>
