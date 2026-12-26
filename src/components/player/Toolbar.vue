<script setup lang="ts">
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useAutoDjStore } from "@/stores/autoDj";
import { mixNow } from "@/services/autoDj/controller";
import * as player from "@/core/player";
import IconLucideDisc3 from "~icons/lucide/disc-3";
import IconLucideSliders from "~icons/lucide/sliders-horizontal";
import IconLucideGauge from "~icons/lucide/gauge";
import IconLucideMoreVertical from "~icons/lucide/more-vertical";
import IconLucideClock from "~icons/lucide/clock";
import IconLucideRepeat2 from "~icons/lucide/repeat-2";
import IconLucideRadio from "~icons/lucide/radio";
import IconLucideAudioWaveform from "~icons/lucide/audio-waveform";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";

const props = withDefaults(
  defineProps<{
    /** 是否使用封面主题 */
    cover?: boolean;
    videoSyncAvailable?: boolean;
    videoSyncPending?: boolean;
  }>(),
  { cover: false, videoSyncAvailable: false, videoSyncPending: false },
);

const emit = defineEmits<{ resyncVideo: [] }>();

const { t } = useI18n();
const status = useStatusStore();
const settings = useSettingsStore();
const autoDj = useAutoDjStore();
const { isDesktopLyricOpen } = storeToRefs(settings);

const buttonType = computed<"default" | "cover">(() => (props.cover ? "cover" : "default"));
const mutedClass = computed(() => (props.cover ? "text-cover/50" : "text-on-surface-variant"));
const lyricButtonType = computed(() =>
  isDesktopLyricOpen.value ? (props.cover ? "cover" : "primary") : buttonType.value,
);

const volumePercent = computed(() => Math.round(status.volume * 100));

/** 静音前的音量，用于解除静音时恢复 */
const lastVolume = ref(status.volume || 0.7);

const onVolumeWheel = (e: WheelEvent): void => {
  const delta = e.deltaY < 0 ? 0.05 : -0.05;
  const next = Math.max(0, Math.min(1, status.volume + delta));
  player.setVolume(next);
};

const toggleMute = (): void => {
  if (status.volume > 0) {
    lastVolume.value = status.volume;
    player.setVolume(0);
  } else {
    player.setVolume(lastVolume.value || 0.7);
  }
};

const toggleDesktopLyric = (): void => {
  window.api.window.toggleDesktopLyric().catch(() => {});
};

const equalizerOpen = ref(false);
const speedOpen = ref(false);
const autoCloseOpen = ref(false);
const abLoopOpen = ref(false);
const fmModeOpen = ref(false);
const autoDjOpen = ref(false);

const mixing = computed(() => autoDj.phase === "mixing");
const canMix = computed(
  () =>
    autoDj.engineActive &&
    autoDj.phase === "armed" &&
    !!autoDj.upcoming?.plan &&
    status.isPlaying,
);
const mixProgress = computed(() => Math.round(autoDj.transitionProgress * 100));
const mixTitle = computed(() => {
  let title = t("autoDj.idle");
  if (mixing.value) title = `${t("autoDj.mixing")} · ${mixProgress.value}%`;
  else if (canMix.value) title = t("autoDj.mixNow");
  else if (autoDj.phase === "armed") title = t("autoDj.resumeToMix");
  else if (autoDj.phase === "preparing") title = t("autoDj.preparing");
  return autoDj.upcoming ? `${title} · ${autoDj.upcoming.track.title}` : title;
});

const moreMenuItems = computed<DropdownMenuItem[]>(() => [
  { key: "audioInfo", label: t("quality.outputInfo"), icon: IconLucideAudioWaveform },
  { key: "equalizer", label: t("equalizer.title"), icon: IconLucideSliders },
  { key: "speed", label: t("speed.title"), icon: IconLucideGauge },
  { key: "abLoop", label: t("abLoop.title"), icon: IconLucideRepeat2 },
  { key: "autoClose", label: t("autoClose.title"), icon: IconLucideClock },
  {
    key: "resyncVideo",
    label: t("player.companionVideo.resync"),
    icon: IconLucideRefreshCw,
    show: props.videoSyncAvailable,
    disabled: props.videoSyncPending,
  },
]);

const onMoreMenuSelect = (key: string): void => {
  if (key === "audioInfo") status.audioInfoOpen = true;
  else if (key === "equalizer") equalizerOpen.value = true;
  else if (key === "speed") speedOpen.value = true;
  else if (key === "abLoop") abLoopOpen.value = true;
  else if (key === "autoClose") autoCloseOpen.value = true;
  else if (key === "resyncVideo") emit("resyncVideo");
};
</script>

<template>
  <div class="flex items-center gap-1">
    <!-- 在线音质 -->
    <QualityControl v-if="settings.appearance.showQualitySwitch" :cover="cover" />
    <div class="toolbar-volume flex">
      <SPopover trigger="hover" side="top" :cover="cover" content-class="px-3 pb-2 pt-3">
        <template #trigger>
          <SButton
            :type="buttonType"
            variant="ghost"
            circle
            size="large"
            :class="mutedClass"
            :aria-label="t('player.volume')"
            @click="toggleMute"
            @wheel.prevent="onVolumeWheel"
          >
            <template #icon>
              <IconLucideVolumeX v-if="volumePercent === 0" />
              <IconLucideVolume1 v-else-if="volumePercent < 50" />
              <IconLucideVolume2 v-else />
            </template>
          </SButton>
        </template>
        <div class="flex flex-col items-center w-7" @wheel.prevent="onVolumeWheel">
          <div class="h-30">
            <SSlider
              :aria-label="t('player.volume')"
              :aria-valuetext="`${volumePercent}%`"
              :model-value="status.volume"
              :min="0"
              :max="1"
              :step="0.01"
              :thumb-size="15"
              :track-height="5"
              :cover="cover"
              vertical
              @change="player.setVolume($event)"
            />
          </div>
          <span class="text-xs tabular-nums mt-2">{{ volumePercent }}%</span>
        </div>
      </SPopover>
    </div>
    <div class="flex items-center gap-1">
      <SButton
        :type="lyricButtonType"
        :variant="isDesktopLyricOpen ? 'tertiary' : 'ghost'"
        circle
        size="large"
        :class="isDesktopLyricOpen ? undefined : mutedClass"
        @click="toggleDesktopLyric"
      >
        <template #icon><IconLucideCaptions /></template>
      </SButton>
      <!-- Auto DJ -->
      <SButton
        :type="autoDjOpen ? 'primary' : buttonType"
        :variant="autoDjOpen ? 'tertiary' : 'ghost'"
        circle
        size="large"
        :class="autoDjOpen ? undefined : autoDj.enabled ? 'text-primary' : mutedClass"
        :aria-label="t('autoDj.title')"
        :title="t('autoDj.title')"
        @click="autoDjOpen = true"
      >
        <template #icon>
          <IconLucideDisc3 />
        </template>
      </SButton>
      <div v-if="autoDj.enabled" class="shrink-0" :title="mixTitle">
        <SButton
          :type="cover ? 'cover' : 'primary'"
          :variant="canMix ? 'filled' : 'secondary'"
          round
          ripple
          strong
          size="small"
          class="relative overflow-hidden w-20 tabular-nums"
          :style="mixing ? { opacity: 1 } : undefined"
          :disabled="!canMix"
          :loading="autoDj.mixPending"
          :aria-label="mixTitle"
          @click="mixNow"
        >
          <template #icon>
            <IconLucideAudioWaveform />
          </template>
          {{ mixing ? `${mixProgress}%` : t("autoDj.mixShort") }}
          <span
            v-if="mixing"
            aria-hidden="true"
            class="absolute bottom-0 left-0 h-0.75 bg-current transition-[width] duration-200 motion-reduce:transition-none"
            :style="{ width: `${mixProgress}%` }"
          />
        </SButton>
      </div>
      <!-- 私人 FM 模式调整 -->
      <SButton
        v-if="status.fmMode"
        :type="buttonType"
        :variant="fmModeOpen ? 'tertiary' : 'ghost'"
        circle
        size="large"
        :class="fmModeOpen ? undefined : mutedClass"
        :title="t('player.fm.modeTooltip')"
        @click="fmModeOpen = true"
      >
        <template #icon><IconLucideRadio /></template>
      </SButton>
      <!-- 全屏播放器内播放列表 -->
      <SButton
        v-else-if="cover"
        :type="buttonType"
        :variant="status.fullQueueOpen ? 'tertiary' : 'ghost'"
        circle
        size="large"
        :class="status.fullQueueOpen ? undefined : mutedClass"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <template #icon><IconLucideListMusic /></template>
      </SButton>
      <!-- 常规播放列表气泡 -->
      <SPopover
        v-else
        v-model:open="status.outerQueueOpen"
        trigger="click"
        side="top"
        :side-offset="12"
        content-class="!p-0 w-72 h-[min(60vh,520px)] overflow-hidden"
      >
        <template #trigger>
          <SButton
            :type="status.outerQueueOpen ? 'primary' : buttonType"
            :variant="status.outerQueueOpen ? 'tertiary' : 'ghost'"
            circle
            size="large"
            :class="status.outerQueueOpen ? undefined : mutedClass"
          >
            <template #icon><IconLucideListMusic /></template>
          </SButton>
        </template>
        <QueuePopover @close="status.outerQueueOpen = false" />
      </SPopover>
      <SDropdownMenu
        :items="moreMenuItems"
        side="top"
        align="end"
        :cover="cover"
        @select="onMoreMenuSelect"
      >
        <template #trigger>
          <SButton :type="buttonType" variant="ghost" circle size="large" :class="mutedClass">
            <template #icon><IconLucideMoreVertical /></template>
          </SButton>
        </template>
      </SDropdownMenu>
    </div>
    <EqualizerDialog v-model:open="equalizerOpen" />
    <SpeedDialog v-model:open="speedOpen" />
    <AbLoopDialog v-model:open="abLoopOpen" />
    <AutoCloseDialog v-model:open="autoCloseOpen" />
    <FmModeDialog v-model:open="fmModeOpen" />
    <AutoDjDialog v-model:open="autoDjOpen" />
  </div>
</template>
