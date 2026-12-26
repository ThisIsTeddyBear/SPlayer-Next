<script setup lang="ts">
import type { CompanionVideo, CompanionVideoContinuation } from "@shared/types/companionVideo";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { usePlaybackTime } from "@/composables/usePlaybackTime";
import { useCompanionVideo } from "@/composables/useCompanionVideo";
import { getCurrentTime } from "@/services/playback";
import type { QualityLevel } from "@/utils/quality";
import { useFavorite } from "@/composables/useFavorite";
import { useDownload, buildDownloadQualityItems } from "@/composables/useDownload";
import { usePlaylistPicker } from "@/composables/usePlaylistPicker";
import { useImmersiveMode } from "@/composables/useImmersiveMode";
import { useTimeFormat } from "@/composables/useTimeFormat";
import { useProgressLyric } from "@/composables/useProgressLyric";
import Lyrics from "@/components/player/Lyrics/index.vue";
import AMLLLyrics from "@/components/player/Lyrics/AMLLLyrics.vue";
import PlaylistPickerDialog from "@/components/modals/PlaylistPickerDialog.vue";
import AutoDjFullPlayerBanner from "./AutoDjFullPlayerBanner.vue";
import PlayerVideoStage from "./PlayerVideoStage.vue";
import PlayerVideoLyrics from "./PlayerVideoLyrics.vue";
import { useWindowControls } from "@/composables/useWindowControls";
import * as player from "@/core/player";
import { openExternal } from "@/utils/url";
import IconFavorite from "~icons/material-symbols/favorite-rounded";
import IconFavoriteOutline from "~icons/material-symbols/favorite-outline-rounded";
import IconLucideListPlus from "~icons/lucide/list-plus";
import IconLucideDownload from "~icons/lucide/download";

const status = useStatusStore();
const media = useMediaStore();
const settings = useSettingsStore();
const fav = useFavorite();
const { enqueue: enqueueDownload } = useDownload();
const { t } = useI18n();
const {
  isPlaying,
  isLoading,
  position,
  duration,
  isPlayerExpanded,
  repeatMode,
  shuffleMode,
  heartMode,
  fmMode,
  showLyric,
} = storeToRefs(status);

const { timeDisplay, toggleTimeFormat } = useTimeFormat();
const { snapToNearestLyric } = useProgressLyric();
const {
  available: videoAvailable,
  matching: videoMatching,
  video: preparedCompanionVideo,
  toggle: toggleCompanionVideo,
  resync: resyncCompanionVideo,
  rememberFraming: rememberCompanionVideoFraming,
  onError: onCompanionVideoError,
} = useCompanionVideo();

const lyricRef = ref<InstanceType<typeof Lyrics> | InstanceType<typeof AMLLLyrics>>();
const videoLyricRef = ref<InstanceType<typeof PlayerVideoLyrics>>();
const contentMounted = ref(false);
const initialLyricTimeMs = ref(0);
const visibility = useDocumentVisibility();
// 收起动画仍会显示播放器，保留离场前的视频布局直到动画结束。
const companionVideo = computed<CompanionVideo | null>((previous) => {
  if (isPlayerExpanded.value) return preparedCompanionVideo.value;
  return contentMounted.value ? (previous ?? null) : null;
});
const isVideoMode = computed(() => !!companionVideo.value);
const videoContinuations = shallowRef<CompanionVideoContinuation[]>([]);
const scrubbing = ref(false);
const keyboardControls = ref(false);
const keepVideoControlsVisible = computed(
  () => isVideoMode.value && (scrubbing.value || status.fullQueueOpen),
);

/** 加载中的歌曲使用队列当前项兜底，避免全屏播放器出现空白。 */
const displayTrack = computed(() => media.track ?? status.currentTrack);
const hasLyric = computed(() => media.parsedLyric.length > 0 || media.lyricLoading);
const hasTrack = computed(() => !!displayTrack.value);
const useAmlLyrics = computed(() => settings.lyric.engine === "amll");
const videoRanges = computed(() => {
  const total = duration.value;
  if (!companionVideo.value || total <= 0) return [];
  const matches = companionVideo.value.segments;
  return [...matches, ...videoContinuations.value].flatMap((range, index) => {
    const { audioStartMs, audioEndMs } = range;
    const start = Math.max(0, audioStartMs);
    const end = Math.min(total, audioEndMs);
    if (end <= start) return [];
    return [
      {
        style: { left: `${(start / total) * 100}%`, width: `${((end - start) / total) * 100}%` },
        estimated: index >= matches.length,
      },
    ];
  });
});

/** 精确播放时间（毫秒） */
const { start: startTick, stop: stopTick } = usePlaybackTime((currentMs) => {
  if (!status.trackLoading && !media.lyricLoading) {
    const lyricMs = currentMs + status.lyricOffsetMs;
    const seeking = player.isSeeking();
    lyricRef.value?.setCurrentTime(lyricMs, seeking);
    videoLyricRef.value?.setCurrentTime(lyricMs, seeking);
  }
});

/** 展开后 */
const onAfterEnter = () => {
  nextTick(() => {
    if (!isPlayerExpanded.value || visibility.value !== "visible") return;
    lyricRef.value?.resume();
    videoLyricRef.value?.resume();
    startTick();
  });
};

/** 在入场前挂载内容，为歌词引擎预留初始化时间。 */
const onBeforeEnter = () => {
  initialLyricTimeMs.value = getCurrentTime() + status.lyricOffsetMs;
  contentMounted.value = true;
};

/** 收起前 */
const onBeforeLeave = () => {
  lyricRef.value?.freeze();
  videoLyricRef.value?.freeze();
  stopTick();
};

/** 收起后 */
const onAfterLeave = () => {
  contentMounted.value = false;
};

watch(visibility, (state) => {
  if (state === "visible" && isPlayerExpanded.value) {
    lyricRef.value?.resume();
    videoLyricRef.value?.resume();
    startTick();
  } else {
    lyricRef.value?.freeze();
    videoLyricRef.value?.freeze();
    stopTick();
  }
});

watch(companionVideo, (video) => {
  videoContinuations.value = [];
  if (!video) initialLyricTimeMs.value = getCurrentTime() + status.lyricOffsetMs;
});

// 重新挂载时，刷新初始时间
watch(hasLyric, (value) => {
  if (value && contentMounted.value) {
    initialLyricTimeMs.value = getCurrentTime() + status.lyricOffsetMs;
  }
});

// 歌词变化时先推送精确时间
watch(
  () => media.parsedLyric,
  () => lyricRef.value?.setCurrentTime(getCurrentTime() + status.lyricOffsetMs),
);

// 切换歌词引擎时，重新计算初始并推送时间
watch(
  () => settings.lyric.engine,
  () => {
    initialLyricTimeMs.value = getCurrentTime() + status.lyricOffsetMs;
    nextTick(() => {
      lyricRef.value?.setCurrentTime(getCurrentTime() + status.lyricOffsetMs);
      if (isPlaying.value && isPlayerExpanded.value && visibility.value === "visible") {
        lyricRef.value?.resume();
      }
    });
  },
);

const fullscreenCover = computed(() => settings.player.coverLayout === "fullscreen");
const coverWidth = computed(() => `${settings.player.coverLyricRatio * 100}%`);

const coverCentered = computed(() => {
  if (fullscreenCover.value || status.fullQueueOpen) return false;
  return !showLyric.value || (settings.player.autoCenterCover && !hasLyric.value);
});

/** 处理歌词行点击；校时选择时只写入偏移而不跳转播放 */
const handleLyricSeek = async (timeMs: number): Promise<void> => {
  if (media.lyricSyncPicking) {
    const trackId = media.track?.id;
    media.lyricSyncPicking = false;
    // 歌词时间由播放时间加偏移驱动，故需以选中行时间减实际播放时间。
    if (trackId) window.api.nowPlaying.setLyricOffset(trackId, timeMs - getCurrentTime());
    return;
  }
  await player.seek(Math.max(0, timeMs - status.lyricOffsetMs), true);
};

const springConfig = computed(() => ({
  mass: settings.lyric.springMass,
  damping: settings.lyric.springDamping,
  stiffness: settings.lyric.springStiffness,
}));

const lyricFontSize = computed(() =>
  settings.lyric.adaptiveFontSize
    ? `calc(${settings.lyric.fontSize} / 1080 * 100vh)`
    : `${settings.lyric.fontSize}px`,
);
const lyricTypography = computed(() => ({
  fontWeight: String(settings.lyric.fontWeight),
  fontFamily: settings.lyric.fontFamily || undefined,
  "--lyric-font-zh": settings.lyric.fontFamilyChinese || undefined,
  "--lyric-font-ja": settings.lyric.fontFamilyJapanese || undefined,
  "--lyric-font-ko": settings.lyric.fontFamilyKorean || undefined,
  "--lyric-font-latin": settings.lyric.fontFamilyLatin || undefined,
}));

const { immersive, onPlayerMouseEnter, onPlayerMouseLeave, onMainMove, onBarEnter, onBarLeave } =
  useImmersiveMode(contentMounted, isVideoMode, keepVideoControlsVisible);

const onPointerActivity = (): void => {
  keyboardControls.value = false;
  onMainMove();
};

useEventListener(
  "keydown",
  (event) => {
    if (!isPlayerExpanded.value || !isVideoMode.value) return;
    if (event.key === "Tab") keyboardControls.value = true;
    onMainMove();
  },
  { capture: true },
);

const { isFullscreen, toggleFullscreen } = useWindowControls();

const canDownload = computed(
  () =>
    !!displayTrack.value &&
    displayTrack.value.source !== "local" &&
    settings.system.download.enabled,
);

const downloadQualityItems = computed(() =>
  buildDownloadQualityItems(t("download.qualityDefault")),
);

const onDownloadSelect = (key: string): void => {
  if (!displayTrack.value) return;
  void enqueueDownload(displayTrack.value, key ? { quality: key as QualityLevel } : {});
};

const collapse = (): void => {
  isPlayerExpanded.value = false;
};

const onSeekDragEnd = (value: number): void => {
  scrubbing.value = false;
  player.seek(companionVideo.value ? value : snapToNearestLyric(value));
};

const {
  open: pickerOpen,
  tracks: pickerTracks,
  mode: pickerMode,
  openPicker,
} = usePlaylistPicker();

const lyricToggleDisabled = computed(
  () => !hasLyric.value || (fullscreenCover.value && !companionVideo.value),
);
const lyricToggleActive = computed(
  () => showLyric.value && !lyricToggleDisabled.value && !status.fullQueueOpen,
);

const toggleLyric = (): void => {
  if (status.fullQueueOpen) {
    status.fullQueueOpen = false;
    showLyric.value = true;
  } else {
    showLyric.value = !showLyric.value;
  }
};
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      leave-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      enter-from-class="translate-y-full"
      leave-to-class="translate-y-full"
      @after-enter="onAfterEnter"
      @before-enter="onBeforeEnter"
      @before-leave="onBeforeLeave"
      @after-leave="onAfterLeave"
    >
      <div
        v-show="isPlayerExpanded"
        :inert="!isPlayerExpanded"
        class="fixed inset-0 z-200 overflow-hidden text-cover"
        :class="[
          {
            'video-mode': isVideoMode,
            'video-idle': isVideoMode && immersive,
            'video-keyboard-controls': isVideoMode && keyboardControls,
          },
          immersive && !companionVideo ? 'cursor-none [&_*]:!cursor-none' : '',
        ]"
        style="--lp-color: rgb(var(--s-cover))"
        @mouseenter="onPlayerMouseEnter"
        @mouseleave="onPlayerMouseLeave"
        @mousemove="onPointerActivity"
        @pointerdown="onPointerActivity"
      >
        <!-- 背景 -->
        <PlayerVideoStage
          v-if="companionVideo"
          :key="companionVideo.url"
          :video="companionVideo"
          @continuations-change="videoContinuations = $event"
          @framing-detected="rememberCompanionVideoFraming"
          @error="onCompanionVideoError"
        />
        <PlayerBackground v-else />
        <!-- 全屏封面 -->
        <div v-if="!companionVideo && fullscreenCover" class="absolute inset-y-0 left-0 w-[60%]">
          <PlayerCover fullscreen />
        </div>
        <!-- 底部频谱 -->
        <BottomSpectrum
          v-if="!companionVideo && isPlayerExpanded && settings.player.enableSpectrum"
          :show="isPlaying && immersive"
        />
        <!-- 顶/底栏渐变遮罩（全屏封面模式） -->
        <div
          v-if="fullscreenCover || companionVideo"
          class="cover-mask-top absolute top-0 inset-x-0 h-20 z-5 pointer-events-none transition-opacity duration-400"
          :class="immersive ? 'opacity-0' : 'opacity-100'"
        />
        <div
          v-if="fullscreenCover && !companionVideo"
          class="cover-mask-bottom absolute bottom-0 inset-x-0 h-48 z-5 pointer-events-none transition-opacity duration-400"
          :class="immersive ? 'opacity-0' : 'opacity-100'"
        />
        <!-- 顶栏 -->
        <div
          class="player-topbar absolute top-0 inset-x-0 h-14 z-10 app-drag-region transition-opacity duration-400 flex items-center justify-between px-3"
          :class="
            immersive && !isVideoMode
              ? 'opacity-0 pointer-events-none focus-within:opacity-100 focus-within:pointer-events-auto'
              : 'opacity-100'
          "
          @mouseenter="onBarEnter"
          @mouseleave="onBarLeave"
        >
          <div class="app-no-drag flex items-center gap-2">
            <SButton
              type="cover"
              variant="ghost"
              circle
              :size="40"
              :disabled="lyricToggleDisabled"
              :class="lyricToggleActive ? 'opacity-100' : 'opacity-40'"
              @click="toggleLyric"
            >
              <template #icon><IconLucideTextQuote /></template>
            </SButton>
          </div>
          <div class="app-no-drag flex items-center gap-3">
            <SButton
              v-if="videoAvailable"
              type="cover"
              variant="ghost"
              circle
              :size="40"
              :loading="videoMatching"
              :aria-pressed="!!companionVideo"
              :title="t('player.companionVideo.toggle')"
              :aria-label="t('player.companionVideo.toggle')"
              :class="companionVideo ? 'opacity-100' : 'opacity-60'"
              @click="toggleCompanionVideo"
            >
              <template #icon><IconLucideVideo /></template>
            </SButton>
            <SButton type="cover" variant="ghost" circle :size="40" @click="toggleFullscreen">
              <template #icon>
                <IconLucideMinimize v-if="isFullscreen" />
                <IconLucideMaximize v-else />
              </template>
            </SButton>
            <WindowControls cover />
          </div>
        </div>
        <!-- Auto DJ 状态 -->
        <AutoDjFullPlayerBanner :hidden="immersive && !isVideoMode" />
        <!-- 主区域 -->
        <div class="player-main-area absolute top-14 inset-x-0 bottom-20">
          <!-- 左侧 -->
          <div
            v-if="!companionVideo && !fullscreenCover"
            class="absolute inset-y-0 left-0 flex items-center justify-center px-12 transition-transform duration-600 ease-[cubic-bezier(0.4,0,0.2,1)]"
            :style="{
              width: coverWidth,
              transform: coverCentered ? 'translateX(calc(50vw - 50%))' : undefined,
            }"
          >
            <div class="relative w-[clamp(200px,85%,50vh)] -translate-y-[11vh]">
              <PlayerCover />
              <div class="absolute top-full left-0 w-full pt-6">
                <Transition name="scale-switch" mode="out-in">
                  <PlayerData :key="displayTrack?.id" align="left" />
                </Transition>
              </div>
            </div>
          </div>
          <!-- 右侧 -->
          <div
            v-if="!companionVideo"
            class="group absolute inset-y-0 right-0 pr-20 flex flex-col transition-opacity duration-600 ease-[cubic-bezier(0.4,0,0.2,1)]"
            :class="
              coverCentered || status.fullQueueOpen
                ? 'opacity-0 pointer-events-none'
                : 'opacity-100'
            "
            :style="{ width: fullscreenCover ? '50%' : `calc(100% - ${coverWidth})` }"
          >
            <!-- 全屏封面 -->
            <div
              v-if="fullscreenCover"
              class="shrink-0 pt-2 pb-6 pl-[calc(1em-0.5rem)]"
              :style="{ fontSize: lyricFontSize }"
            >
              <PlayerData align="left" simple />
            </div>
            <!-- 歌词容器 -->
            <div
              class="lyric-area relative flex-1 min-h-0"
              :class="media.lyricSyncPicking ? 'cursor-crosshair' : ''"
              :style="{
                fontSize: lyricFontSize,
                ...lyricTypography,
                mixBlendMode: settings.lyric.lyricBlendMode,
              }"
            >
              <AMLLLyrics
                v-if="contentMounted && hasLyric && useAmlLyrics"
                ref="lyricRef"
                :lyric-lines="media.parsedLyric"
                :initial-time="initialLyricTimeMs"
                :playing="isPlaying"
                :align-position="settings.lyric.alignPosition"
                :word-fade-width="settings.lyric.wordFadeWidth"
                :hide-passed-lines="settings.lyric.hidePassedLines"
                :enable-blur="settings.lyric.enableBlur"
                :show-translation="settings.lyric.showTranslation"
                :show-line-romanization="settings.lyric.amllShowLineRomanization"
                :show-word-romanization="settings.lyric.amllShowWordRomanization"
                :sync-picking="media.lyricSyncPicking"
                @seek="handleLyricSeek"
              >
                <template #bottom>
                  <div v-if="media.lyricAuthors.length > 0" class="lyric-credit-line">
                    <span class="lyric-credit-prefix">{{ $t("player.lyricCredit") }}</span>
                    <template v-for="(author, idx) in media.lyricAuthors" :key="author">
                      <span v-if="idx > 0" class="mx-1">,</span>
                      <span
                        class="lp-content lyric-credit"
                        @click.stop="openExternal(`https://github.com/${author}`)"
                      >
                        {{ "@" + author }}
                      </span>
                    </template>
                  </div>
                </template>
              </AMLLLyrics>
              <Lyrics
                v-else-if="contentMounted && hasLyric"
                ref="lyricRef"
                :lyric-lines="media.parsedLyric"
                :initial-time="initialLyricTimeMs"
                :playing="isPlaying"
                :align-position="settings.lyric.alignPosition"
                :word-fade-width="settings.lyric.wordFadeWidth"
                :spring-config="springConfig"
                :inactive-alpha="settings.lyric.inactiveAlpha"
                :hide-passed-lines="settings.lyric.hidePassedLines"
                :enable-blur="settings.lyric.enableBlur"
                :enable-word-highlight="settings.lyric.enableWordHighlight"
                :enable-float-animation="settings.lyric.enableFloatAnimation"
                :enable-emphasize-effect="settings.lyric.enableEmphasizeEffect"
                :show-translation="settings.lyric.showTranslation"
                :show-romanization="settings.lyric.showRomanization"
                @seek="handleLyricSeek"
              >
                <template #bottom>
                  <div v-if="media.lyricAuthors.length > 0" class="lyric-credit-line">
                    <span class="lyric-credit-prefix">{{ $t("player.lyricCredit") }}</span>
                    <template v-for="(author, idx) in media.lyricAuthors" :key="author">
                      <span v-if="idx > 0" class="mx-1">,</span>
                      <span
                        class="lp-content lyric-credit"
                        @click.stop="openExternal(`https://github.com/${author}`)"
                      >
                        {{ "@" + author }}
                      </span>
                    </template>
                  </div>
                </template>
              </Lyrics>
              <div
                v-else-if="contentMounted"
                class="w-full h-full flex items-center justify-center text-cover/45"
              >
                <span>{{ $t("player.noLyrics") }}</span>
              </div>
            </div>
            <!-- 歌词侧边工具栏 -->
            <LyricActions :immersive="immersive" />
          </div>
          <!-- 播放队列 -->
          <div
            class="absolute inset-y-0 flex"
            :class="[
              companionVideo ? 'video-queue' : 'right-0 items-center py-6 pl-4',
              status.fullQueueOpen ? '' : 'pointer-events-none',
            ]"
            :style="{
              width: companionVideo
                ? undefined
                : fullscreenCover
                  ? '50%'
                  : `calc(100% - ${coverWidth})`,
            }"
          >
            <Transition
              enter-active-class="transition-opacity duration-600 ease-[cubic-bezier(0.4,0,0.2,1)]"
              enter-from-class="opacity-0"
              leave-active-class="transition-opacity duration-600 ease-[cubic-bezier(0.4,0,0.2,1)]"
              leave-to-class="opacity-0"
            >
              <div
                v-if="status.fullQueueOpen"
                class="w-full"
                :class="companionVideo ? 'video-queue-card' : 'h-full'"
              >
                <QueuePanel :compact="!!companionVideo" @close="status.fullQueueOpen = false" />
              </div>
            </Transition>
          </div>
        </div>
        <PlayerVideoLyrics
          v-if="companionVideo && showLyric && hasLyric && !status.fullQueueOpen"
          :key="settings.lyric.engine"
          ref="videoLyricRef"
          class="video-lyrics"
          :style="{ ...lyricTypography, '--video-lyric-font-size': lyricFontSize }"
          :use-amll="useAmlLyrics"
        />
        <!-- 底栏 -->
        <div
          class="absolute bottom-0 inset-x-0 h-20 z-10 flex items-center gap-4 px-4 transition-opacity duration-400"
          :class="
            isVideoMode
              ? 'video-transport'
              : immersive
                ? 'opacity-0 pointer-events-none'
                : 'opacity-100'
          "
          @mouseenter="onBarEnter"
          @mouseleave="onBarLeave"
        >
          <div class="transport-left flex-1 min-w-0 flex items-center justify-start gap-2">
            <SButton type="cover" variant="ghost" size="large" circle @click="collapse">
              <template #icon><IconLucideChevronDown /></template>
            </SButton>
            <PlayerData v-if="companionVideo" compact class="flex-1" />
            <SButton
              type="cover"
              variant="ghost"
              size="large"
              circle
              :disabled="!hasTrack"
              @click="fav.toggle(displayTrack)"
            >
              <template #icon>
                <SIconSwap :active="fav.isLiked(displayTrack)">
                  <template #on><IconFavorite /></template>
                  <template #off><IconFavoriteOutline /></template>
                </SIconSwap>
              </template>
            </SButton>
            <SButton
              v-if="displayTrack?.source === 'local' || displayTrack?.source === 'netease'"
              type="cover"
              variant="ghost"
              size="large"
              circle
              @click="displayTrack && openPicker([displayTrack])"
            >
              <template #icon><IconLucideListPlus /></template>
            </SButton>
            <SDropdownMenu
              v-if="canDownload"
              :items="downloadQualityItems"
              cover
              side="top"
              align="start"
              @select="onDownloadSelect"
            >
              <template #trigger>
                <SButton type="cover" variant="ghost" size="large" circle>
                  <template #icon><IconLucideDownload /></template>
                </SButton>
              </template>
            </SDropdownMenu>
          </div>
          <div
            class="transport-center shrink-0 flex flex-col items-center gap-1 w-[clamp(360px,35%,480px)]"
          >
            <div class="transport-playback flex items-center gap-3">
              <SButton
                type="cover"
                variant="ghost"
                circle
                @click="
                  fmMode
                    ? player.dislikeFmTrack()
                    : heartMode
                      ? player.exitHeartMode()
                      : player.toggleShuffleMode()
                "
              >
                <template #icon>
                  <IconLucideHeartOff v-if="fmMode" />
                  <IconSpHeartMode v-else-if="heartMode" />
                  <IconLucideShuffle v-else-if="shuffleMode === 'on'" />
                  <IconSpPlayOrder v-else />
                </template>
              </SButton>
              <SButton
                type="cover"
                variant="ghost"
                circle
                :disabled="!hasTrack || fmMode"
                @click="player.prevTrack()"
              >
                <template #icon><IconLucideSkipBack /></template>
              </SButton>
              <SButton
                type="cover"
                variant="secondary"
                size="large"
                circle
                :loading="isLoading"
                :disabled="!hasTrack && !isLoading"
                @click="player.togglePlay()"
              >
                <template #icon>
                  <SIconSwap :active="isPlaying">
                    <template #on><IconLucidePause /></template>
                    <template #off><IconLucidePlay /></template>
                  </SIconSwap>
                </template>
              </SButton>
              <SButton
                type="cover"
                variant="ghost"
                circle
                :disabled="!hasTrack"
                @click="player.nextTrack()"
              >
                <template #icon><IconLucideSkipForward /></template>
              </SButton>
              <SButton
                type="cover"
                variant="ghost"
                circle
                :disabled="fmMode"
                :class="fmMode ? 'opacity-40' : 'opacity-100'"
                @click="player.cycleRepeatMode()"
              >
                <template #icon>
                  <IconLucideInfinity v-if="fmMode" />
                  <IconLucideRepeat1 v-else-if="repeatMode === 'one'" />
                  <IconLucideRepeat v-else />
                </template>
              </SButton>
            </div>
            <div class="transport-seek flex items-center gap-2 w-full">
              <span
                class="text-xs text-cover/50 tabular-nums min-w-9 text-center cursor-pointer px-1.5 py-0.5 rounded-md transition-colors hover:bg-cover/10"
                @click="toggleTimeFormat"
              >
                {{ timeDisplay[0] }}
              </span>
              <SSlider
                :aria-label="t('player.seek')"
                :aria-description="companionVideo ? t('player.companionVideo.timeline') : undefined"
                :model-value="position"
                :min="0"
                :max="duration"
                :step="100"
                :always-show-thumb="!!companionVideo"
                cover
                class="flex-1"
                @drag-start="scrubbing = true"
                @drag-end="onSeekDragEnd"
                @drag-cancel="scrubbing = false"
              >
                <template v-if="videoRanges.length" #track-overlay>
                  <span
                    v-for="(range, index) in videoRanges"
                    :key="index"
                    class="video-range absolute inset-y-0 rounded-full"
                    :class="{ 'video-range-estimated': range.estimated }"
                    :style="range.style"
                  />
                </template>
              </SSlider>
              <span
                class="text-xs text-cover/50 tabular-nums min-w-9 text-center cursor-pointer px-1.5 py-0.5 rounded-md transition-colors hover:bg-cover/10"
                @click="toggleTimeFormat"
              >
                {{ timeDisplay[1] }}
              </span>
            </div>
          </div>
          <div class="transport-tools flex-1 min-w-0 flex items-center justify-end">
            <Toolbar
              cover
              :video-sync-available="videoAvailable"
              :video-sync-pending="videoMatching"
              @resync-video="resyncCompanionVideo"
            />
          </div>
        </div>
      </div>
    </Transition>
    <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
  </Teleport>
</template>

<style scoped>
.video-mode {
  --video-accent: color-mix(in srgb, rgb(var(--s-cover-singer-0, 239 239 239)) 70%, #8ac8ff);
  --video-transport-height: 78px;
  --video-caption-edge: clamp(16px, 2.8vh, 32px);
  --s-cover: 247 248 252;
}

.video-mode .player-main-area {
  bottom: var(--video-transport-height);
}

.video-queue {
  --video-queue-inset: clamp(12px, 1.5vw, 24px);
  right: var(--video-queue-inset);
  width: min(360px, calc(100% - 2 * var(--video-queue-inset)));
  align-items: flex-end;
  padding-block: 12px;
}

.video-queue-card {
  display: flex;
  flex-direction: column;
  max-height: min(100%, 30rem);
  overflow: hidden;
  padding: 12px;
  border: 1px solid rgb(255 255 255 / 0.12);
  border-radius: 12px;
  background: rgb(18 20 26 / 0.96);
  box-shadow: 0 12px 32px rgb(0 0 0 / 0.28);
}

.video-lyrics {
  position: absolute;
  z-index: 4;
  right: 0;
  bottom: calc(var(--video-transport-height) - 4px);
  left: 0;
  width: min(92%, 52rem);
  height: clamp(4.25rem, 9vh, 6rem);
  margin-inline: auto;
  transition: transform 200ms ease;
}

.video-transport {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 1px clamp(8px, 2vw, 24px);
  height: var(--video-transport-height);
  padding: 4px clamp(12px, 3vw, 48px) 8px;
  background: linear-gradient(to top, rgb(5 6 9 / 0.82), rgb(5 6 9 / 0.43) 54%, transparent);
}

.video-transport .transport-center {
  display: contents;
}

.video-transport .transport-left {
  grid-area: 1 / 1;
}

.video-transport .transport-playback {
  grid-area: 1 / 2;
}

.video-transport .transport-tools {
  grid-area: 1 / 3;
}

.video-transport .transport-seek {
  grid-area: 2 / 1 / 3 / -1;
}

.video-transport :deep(.toolbar-volume) {
  order: 1;
}

.video-range {
  background: var(--video-accent);
}

.video-range-estimated {
  background: color-mix(in srgb, var(--video-accent) 43%, #272933);
}

.video-transport :deep(.s-slider-fill) {
  background: rgb(var(--s-cover) / 0.7);
}

.video-idle :is(.player-topbar, .video-transport) {
  opacity: 0;
  pointer-events: none;
}

.video-idle .player-topbar {
  -webkit-app-region: no-drag;
}

.video-idle.video-keyboard-controls :is(.player-topbar, .video-transport):focus-within {
  opacity: 1;
  pointer-events: auto;
}

.video-idle:not(.video-keyboard-controls:has(.video-transport:focus-within)) .video-lyrics {
  transform: translateY(calc(var(--video-transport-height) - var(--video-caption-edge)));
}

.video-idle:not(.video-keyboard-controls:focus-within) {
  cursor: none;
}

@media (max-width: 760px) {
  .video-mode {
    --video-transport-height: 128px;
  }

  .video-transport {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto minmax(0, 1fr) auto;
  }

  .video-transport .transport-playback {
    grid-area: 1 / 1 / 2 / -1;
    gap: 2px;
    justify-self: center;
  }

  .video-transport .transport-left {
    grid-area: 2 / 1;
  }

  .video-transport .transport-tools {
    grid-area: 2 / 2;
  }

  .video-transport .transport-seek {
    grid-row: 3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .video-mode :is(.player-topbar, .video-transport, .video-lyrics) {
    transition: none;
  }
}

.lyric-area {
  filter: drop-shadow(0px 4px 6px rgba(0, 0, 0, 0.2));
  mask: linear-gradient(
    180deg,
    hsla(0, 0%, 100%, 0) 0,
    hsla(0, 0%, 100%, 0.6) 5%,
    #fff 10%,
    #fff 75%,
    hsla(0, 0%, 100%, 0.6) 85%,
    hsla(0, 0%, 100%, 0)
  );
}

/* 顶部/底部遮罩：多段非线性 alpha，避免暗色渐变出色阶 */
.cover-mask-top {
  background-image: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 0.5) 0%,
    rgba(0, 0, 0, 0.44) 12%,
    rgba(0, 0, 0, 0.36) 25%,
    rgba(0, 0, 0, 0.27) 40%,
    rgba(0, 0, 0, 0.18) 55%,
    rgba(0, 0, 0, 0.1) 70%,
    rgba(0, 0, 0, 0.04) 85%,
    rgba(0, 0, 0, 0) 100%
  );
}

.cover-mask-bottom {
  background-image: linear-gradient(
    to top,
    rgba(0, 0, 0, 0.5) 0%,
    rgba(0, 0, 0, 0.44) 12%,
    rgba(0, 0, 0, 0.36) 25%,
    rgba(0, 0, 0, 0.27) 40%,
    rgba(0, 0, 0, 0.18) 55%,
    rgba(0, 0, 0, 0.1) 70%,
    rgba(0, 0, 0, 0.04) 85%,
    rgba(0, 0, 0, 0) 100%
  );
}

.lyric-credit-line {
  font-size: max(0.5em, 10px);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-start;
  text-align: left;
  width: 100%;
}

.lyric-credit {
  margin-left: 0.5em;
}
</style>
