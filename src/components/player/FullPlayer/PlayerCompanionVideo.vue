<script setup lang="ts">
import type { CompanionVideo, CompanionVideoSegment } from "@shared/types/companionVideo";
import { isSeeking } from "@/core/player";
import { getCurrentTime } from "@/services/playback";
import { useStatusStore } from "@/stores/status";

const props = defineProps<{ video: CompanionVideo }>();
const emit = defineEmits<{ error: [] }>();
const status = useStatusStore();
const element = ref<HTMLVideoElement | null>(null);
const visible = ref(false);
let lastSegment: CompanionVideoSegment | undefined;
let playPending = false;

/** 以无损音轨为时钟，命中片段时只校正静音视频。 */
const syncVideo = (): void => {
  const video = element.value;
  if (!video || video.readyState === HTMLMediaElement.HAVE_NOTHING) return;

  const position = getCurrentTime();
  const segment = props.video.segments.find(
    (item) => position >= item.audioStartMs && position < item.audioEndMs,
  );
  if (!segment || status.trackLoading || status.state === "stopped") {
    visible.value = false;
    lastSegment = undefined;
    video.pause();
    return;
  }

  const target = (segment.videoStartMs + position - segment.audioStartMs) / 1000;
  if (target >= video.duration) {
    visible.value = false;
    video.pause();
    return;
  }
  if (video.seeking) {
    visible.value = false;
    return;
  }

  const drift = target - video.currentTime;
  const playing = status.isPlaying && !isSeeking();
  if (!playing) video.pause();
  if (segment !== lastSegment || Math.abs(drift) > (playing ? 0.24 : 0.045)) {
    lastSegment = segment;
    visible.value = false;
    if (Math.abs(drift) > 0.015) {
      video.currentTime = target;
      return;
    }
  }

  visible.value = video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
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

watch(() => [status.position, status.state, status.speed], syncVideo, { flush: "post" });
onBeforeUnmount(() => element.value?.pause());
</script>

<template>
  <video
    v-show="visible"
    ref="element"
    :src="video.url"
    class="absolute inset-0 size-full bg-black object-contain"
    muted
    playsinline
    preload="metadata"
    @loadedmetadata="syncVideo"
    @loadeddata="syncVideo"
    @seeked="syncVideo"
    @waiting="visible = false"
    @error="$emit('error')"
  />
</template>
