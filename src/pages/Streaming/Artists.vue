<script setup lang="ts">
defineOptions({ name: "StreamingArtists" });

import type { CoverItem } from "@/types/artist";
import { useStreamingStore } from "@/stores/streaming";
import { artistToCoverItem } from "@/utils/format/coverItem";

const { t } = useI18n();
const router = useRouter();
const streaming = useStreamingStore();
const { artists, loading } = storeToRefs(streaming);

const items = computed<CoverItem[]>(() =>
  artists.value.map((a) => ({
    ...artistToCoverItem(a),
    subtitle: a.albumCount ? t("common.totalAlbums", { count: a.albumCount }) : "",
  })),
);

const handleClick = (item: CoverItem): void => {
  router.push(`/artist/streaming/${encodeURIComponent(item.id)}`);
};
</script>

<template>
  <div class="h-full">
    <CoverList
      v-if="artists.length > 0"
      :items="items"
      type="artist"
      :min-size="120"
      :padding-x="20"
      :padding-top="8"
      :padding-bottom="20"
      @click="handleClick"
    />
    <div v-else class="h-full flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideUserRound class="size-12 mx-auto mb-3 opacity-30" />
        <div class="text-sm">
          {{ loading ? t("common.loading") : t("streaming.empty.noResults") }}
        </div>
      </div>
    </div>
  </div>
</template>
