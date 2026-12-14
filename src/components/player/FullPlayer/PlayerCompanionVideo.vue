<script setup lang="ts">
import type {
  CompanionVideo,
  CompanionVideoContinuation,
  CompanionVideoSegment,
} from "@shared/types/companionVideo";
import { inferCompanionVideoContinuations } from "@shared/utils/companionVideoTimeline";
import { isSeeking } from "@/core/player";
import { getCurrentTime } from "@/services/playback";
import { useStatusStore } from "@/stores/status";

type PlaybackSegment = CompanionVideoSegment & { videoRate?: number };

const props = defineProps<{ video: CompanionVideo }>();
const emit = defineEmits<{
  error: [];
  sectionChange: [active: boolean];
  continuationsChange: [ranges: CompanionVideoContinuation[]];
}>();
const status = useStatusStore();
const visibility = useDocumentVisibility();
const element = ref<HTMLVideoElement | null>(null);
const visible = ref(false);
const videoDurationMs = ref(0);
const continuations = computed(() =>
  inferCompanionVideoContinuations(props.video.segments, status.duration, videoDurationMs.value),
);
const playbackSegments = computed<PlaybackSegment[]>(() => [
  ...props.video.segments,
  ...continuations.value,
]);
const DRIFT_DEADBAND_MS = 50;
const RESYNC_DRIFT_MS = 650;
const RESYNC_CONFIRM_MS = 550;
const RESYNC_COOLDOWN_MS = 1_800;

let inVideoSection: boolean | undefined;
let lastSegment: PlaybackSegment | undefined;
let playPending = false;
let wasPlayingOnScreen = false;
let lastSeekRevision = status.seekRevision;
let holdPausedFrame = false;
let needsAlignment = true;
let largeDriftSince: number | undefined;
let lastAlignmentAt = -Infinity;
let lastAlignmentTarget: number | undefined;

/** 以无损音轨为时钟，命中片段时只校正静音视频。 */
const syncVideo = (): void => {
  const video = element.value;
  const onScreen = visibility.value === "visible";
  const seekChanged = lastSeekRevision !== status.seekRevision;
  if (seekChanged) needsAlignment = true;
  // 暂停时保留已显示的画面，避免音频时钟在片段边界重新锚定时来回切换封面。
  if (!status.isPaused || seekChanged) {
    holdPausedFrame = false;
  } else if (wasPlayingOnScreen) {
    holdPausedFrame = visible.value;
  }
  wasPlayingOnScreen = onScreen && status.isPlaying;
  lastSeekRevision = status.seekRevision;

  if (!onScreen) {
    if (!status.isPaused || seekChanged) {
      visible.value = false;
      needsAlignment = true;
    }
    largeDriftSince = undefined;
    video?.pause();
    return;
  }
  if (holdPausedFrame) {
    largeDriftSince = undefined;
    video?.pause();
    return;
  }

  const position = getCurrentTime();
  const segment =
    status.trackLoading || status.state === "stopped"
      ? undefined
      : playbackSegments.value.find(
          (item) => position >= item.audioStartMs && position < item.audioEndMs,
        );
  if (inVideoSection !== !!segment) {
    inVideoSection = !!segment;
    emit("sectionChange", inVideoSection);
  }
  if (!segment) {
    visible.value = false;
    lastSegment = undefined;
    largeDriftSince = undefined;
    video?.pause();
    return;
  }
  if (!video || video.readyState === HTMLMediaElement.HAVE_NOTHING) return;

  const segmentRate = segment.videoRate ?? 1;
  const baseRate = status.speed * segmentRate;
  const target = segment.videoStartMs + (position - segment.audioStartMs) * segmentRate;
  if (target >= video.duration * 1000) {
    visible.value = false;
    video.pause();
    return;
  }
  if (segment !== lastSegment) {
    const previous = lastSegment;
    const continuous =
      previous &&
      previous.audioEndMs === segment.audioStartMs &&
      Math.abs(
        previous.videoStartMs +
          (previous.audioEndMs - previous.audioStartMs) * (previous.videoRate ?? 1) -
          segment.videoStartMs,
      ) < 1;
    needsAlignment ||= !continuous;
    lastSegment = segment;
    largeDriftSince = undefined;
  }

  const playing = status.isPlaying && !isSeeking();
  if (!playing) video.pause();
  if (video.seeking) return;

  const drift = target - video.currentTime * 1000;
  const now = performance.now();
  // 缓冲时不跳帧；只在偏差持续偏大且上次跳转已稳定后重新定位。
  if (
    playing &&
    video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
    Math.abs(drift) >= RESYNC_DRIFT_MS
  ) {
    largeDriftSince ??= now;
  } else {
    largeDriftSince = undefined;
  }
  const needsRecovery =
    largeDriftSince !== undefined &&
    now - largeDriftSince >= RESYNC_CONFIRM_MS &&
    now - lastAlignmentAt >= RESYNC_COOLDOWN_MS;
  const pausedTargetChanged =
    status.isPaused &&
    (lastAlignmentTarget === undefined || Math.abs(target - lastAlignmentTarget) > 45);
  if (needsAlignment || needsRecovery || pausedTargetChanged) {
    needsAlignment = false;
    lastAlignmentAt = now;
    lastAlignmentTarget = target;
    largeDriftSince = undefined;
    if (Math.abs(drift) > 35) {
      video.playbackRate = baseRate;
      video.currentTime = target / 1000;
      return;
    }
  }

  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) visible.value = true;
  if (!playing) return;

  const driftOutsideDeadband = Math.max(0, Math.abs(drift) - DRIFT_DEADBAND_MS);
  const correction = Math.sign(drift) * Math.min(10, Math.round(driftOutsideDeadband / 30));
  const rate = baseRate * (1 + correction / 100);
  if (video.playbackRate !== rate) video.playbackRate = rate;
  if (video.paused && !playPending) {
    playPending = true;
    void video
      .play()
      .catch((error) => {
        if (element.value === video && error?.name !== "AbortError") emit("error");
      })
      .finally(() => {
        playPending = false;
      });
  }
};

watch(
  [
    () => status.position,
    () => status.state,
    () => status.speed,
    () => status.trackLoading,
    () => status.seekRevision,
    playbackSegments,
    visibility,
  ],
  syncVideo,
  { flush: "post", immediate: true },
);
const onDurationChange = (): void => {
  const duration = element.value?.duration ?? 0;
  videoDurationMs.value = Number.isFinite(duration) ? Math.floor(duration * 1000) : 0;
  syncVideo();
};
watch(continuations, (ranges) => emit("continuationsChange", ranges), { immediate: true });
onBeforeUnmount(() => element.value?.pause());
</script>

<template>
  <video
    ref="element"
    :src="video.url"
    class="video-picture pointer-events-none absolute inset-0 size-full bg-black object-contain"
    :class="{ 'video-picture-visible': visible }"
    muted
    playsinline
    preload="metadata"
    @durationchange="onDurationChange"
    @loadedmetadata="onDurationChange"
    @loadeddata="syncVideo"
    @canplay="syncVideo"
    @seeked="syncVideo"
    @error="$emit('error')"
  />
</template>

<style scoped>
.video-picture {
  opacity: 0;
  transition: opacity 220ms ease-in-out;
}

.video-picture-visible {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .video-picture {
    transition: none;
  }
}
</style>
