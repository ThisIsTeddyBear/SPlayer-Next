<script setup lang="ts">
import type { CompanionVideo, CompanionVideoSegment } from "@shared/types/companionVideo";
import { isSeeking } from "@/core/player";
import { getCurrentTime } from "@/services/playback";
import { useStatusStore } from "@/stores/status";

const props = defineProps<{ video: CompanionVideo }>();
const emit = defineEmits<{ error: []; sectionChange: [active: boolean] }>();
const status = useStatusStore();
const visibility = useDocumentVisibility();
const element = ref<HTMLVideoElement | null>(null);
const visible = ref(false);
let inVideoSection: boolean | undefined;
let lastSegment: CompanionVideoSegment | undefined;
let playPending = false;
let wasPlayingOnScreen = false;
let lastSeekRevision = status.seekRevision;
let holdPausedFrame = false;

/** 以无损音轨为时钟，命中片段时只校正静音视频。 */
const syncVideo = (): void => {
  const video = element.value;
  const onScreen = visibility.value === "visible";
  const seekChanged = lastSeekRevision !== status.seekRevision;
  // 暂停时保留已显示的画面，避免音频时钟在片段边界重新锚定时来回切换封面。
  if (!status.isPaused || seekChanged) {
    holdPausedFrame = false;
  } else if (wasPlayingOnScreen) {
    holdPausedFrame = visible.value;
  }
  wasPlayingOnScreen = onScreen && status.isPlaying;
  lastSeekRevision = status.seekRevision;

  if (!onScreen) {
    if (!status.isPaused || seekChanged) visible.value = false;
    video?.pause();
    return;
  }
  if (holdPausedFrame) {
    video?.pause();
    return;
  }

  const position = getCurrentTime();
  const segment =
    status.trackLoading || status.state === "stopped"
      ? undefined
      : props.video.segments.find(
          (item) => position >= item.audioStartMs && position < item.audioEndMs,
        );
  if (inVideoSection !== !!segment) {
    inVideoSection = !!segment;
    emit("sectionChange", inVideoSection);
  }
  if (!segment) {
    visible.value = false;
    lastSegment = undefined;
    video?.pause();
    return;
  }
  if (!video || video.readyState === HTMLMediaElement.HAVE_NOTHING) return;

  const target = (segment.videoStartMs + position - segment.audioStartMs) / 1000;
  if (target >= video.duration) {
    visible.value = false;
    video.pause();
    return;
  }
  const segmentChanged = segment !== lastSegment;
  if (segmentChanged) visible.value = false;

  const playing = status.isPlaying && !isSeeking();
  if (!playing) video.pause();
  if (video.seeking) return;

  const drift = target - video.currentTime;
  if (segmentChanged || Math.abs(drift) > (playing ? 0.24 : 0.045)) {
    lastSegment = segment;
    if (Math.abs(drift) > 0.015) {
      video.currentTime = target;
      return;
    }
  }

  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) visible.value = true;
  if (!playing) return;

  video.playbackRate = status.speed * (1 + Math.max(-0.08, Math.min(0.08, drift * 0.5)));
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
    visibility,
  ],
  syncVideo,
  { flush: "post", immediate: true },
);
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
    @loadedmetadata="syncVideo"
    @loadeddata="syncVideo"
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
