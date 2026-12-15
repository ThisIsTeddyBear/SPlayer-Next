<script setup lang="ts">
import DEFAULT_COVER from "@/assets/images/song.jpg";

const props = defineProps<{ src?: string; pending?: boolean }>();

interface Artwork {
  src: string;
  key: number;
}

const visible = shallowRef<Artwork>();
const incoming = shallowRef<Artwork>();
let nextKey = 0;
const artwork = computed(() => {
  const images: Artwork[] = [];
  if (visible.value) images.push(visible.value);
  if (incoming.value) images.push(incoming.value);
  return images;
});

watch(
  [() => props.src, () => props.pending] as const,
  ([src, pending]) => {
    if (!src || src === visible.value?.src) {
      incoming.value = undefined;
      if (!src && !pending) visible.value = undefined;
      return;
    }
    if (src !== incoming.value?.src) incoming.value = { src, key: ++nextKey };
  },
  { immediate: true },
);

const onError = (image: Artwork): void => {
  if (incoming.value !== image || props.src !== image.src) return;
  incoming.value = undefined;
  if (!props.pending) visible.value = undefined;
};

const onLoad = async (event: Event, image: Artwork): Promise<void> => {
  const element = event.currentTarget as HTMLImageElement;
  try {
    await element.decode();
  } catch {
    onError(image);
    return;
  }
  // 切歌时保留已解码的封面，只提交当前请求对应的图片。
  if (!element.isConnected || incoming.value !== image || props.src !== image.src) return;
  visible.value = image;
  incoming.value = undefined;
};
</script>

<template>
  <div class="relative overflow-hidden">
    <img
      v-if="!visible"
      :src="DEFAULT_COVER"
      class="absolute inset-0 size-full object-cover"
      alt=""
      decoding="async"
    />
    <img
      v-for="image in artwork"
      :key="image.key"
      :src="image.src"
      :class="{ invisible: image !== visible }"
      class="absolute inset-0 size-full object-cover"
      alt=""
      decoding="async"
      @load="onLoad($event, image)"
      @error="onError(image)"
    />
  </div>
</template>
