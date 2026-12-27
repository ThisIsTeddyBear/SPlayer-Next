<script setup lang="ts">
defineOptions({ name: "StreamingAlbums" });

import type { CoverItem } from "@/types/artist";
import { useStreamingStore } from "@/stores/streaming";
import { albumsToCoverItems } from "@/utils/format/coverItem";

const { t } = useI18n();
const router = useRouter();
const streaming = useStreamingStore();
const { albums, loading } = storeToRefs(streaming);

const items = computed<CoverItem[]>(() => albumsToCoverItems(albums.value));

const handleClick = (item: CoverItem): void => {
  router.push(`/collection/streaming/album/${encodeURIComponent(item.id)}`);
};
</script>

<template>
  <div class="h-full">
    <CoverList
      v-if="albums.length > 0"
      :items="items"
      :padding-x="20"
      :padding-top="8"
      :padding-bottom="20"
      @click="handleClick"
    />
    <div v-else class="h-full flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideDisc3 class="size-12 mx-auto mb-3 opacity-30" />
        <div class="text-sm">
          {{ loading ? t("common.loading") : t("streaming.empty.noResults") }}
        </div>
      </div>
    </div>
  </div>
</template>
