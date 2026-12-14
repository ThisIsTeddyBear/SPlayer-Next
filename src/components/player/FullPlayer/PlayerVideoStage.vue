<script setup lang="ts">
import type {
  CompanionVideo,
  CompanionVideoContinuation,
  CompanionVideoFraming,
} from "@shared/types/companionVideo";
import PlayerCompanionVideo from "./PlayerCompanionVideo.vue";
import PlayerCover from "./PlayerCover.vue";

defineProps<{ video: CompanionVideo }>();
defineEmits<{
  error: [];
  continuationsChange: [ranges: CompanionVideoContinuation[]];
  framingDetected: [url: string, framing: CompanionVideoFraming];
}>();

const loadOriginalCover = ref(false);

const onSectionChange = (active: boolean): void => {
  if (!active) loadOriginalCover.value = true;
};
</script>

<template>
  <div class="absolute inset-0 isolate overflow-hidden bg-[#060709]">
    <div class="video-cover-stage absolute inset-0 grid place-items-center">
      <PlayerCover
        :animate="false"
        :load-original="loadOriginalCover"
        class="video-fallback-cover"
      />
    </div>
    <PlayerCompanionVideo
      :video="video"
      @section-change="onSectionChange"
      @continuations-change="$emit('continuationsChange', $event)"
      @framing-detected="(url, framing) => $emit('framingDetected', url, framing)"
      @error="$emit('error')"
    />
  </div>
</template>

<style scoped>
.video-cover-stage {
  padding-bottom: var(--video-transport-height);
  background: radial-gradient(ellipse at 50% 44%, rgb(var(--s-cover-base) / 0.28), transparent 70%);
}

.video-fallback-cover {
  width: clamp(100px, min(58vw, 52vh, calc(100vh - var(--video-transport-height) - 130px)), 480px);
  box-shadow: 0 18px 56px rgb(0 0 0 / 0.55);
}
</style>
