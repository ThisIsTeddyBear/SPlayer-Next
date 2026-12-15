<script setup lang="ts">
defineOptions({ name: "StreamingSongs" });

import { useStreamingStore } from "@/stores/streaming";
import SongList from "@/components/list/SongList.vue";
import * as player from "@/core/player";

const { t } = useI18n();
const streaming = useStreamingStore();
const { songs, loading } = storeToRefs(streaming);
const searchQuery = ref("");

const handlePlayAll = (): void => {
  if (songs.value.length === 0) return;
  player.playFrom(songs.value, 0);
};
</script>

<template>
  <div class="flex flex-col h-full">
    <div class="shrink-0 px-5 py-2 flex items-center justify-between">
      <SButton
        type="primary"
        variant="secondary"
        round
        :disabled="songs.length === 0"
        @click="handlePlayAll"
      >
        <template #icon>
          <IconLucidePlay />
        </template>
        {{ t("common.playAll") }}
      </SButton>
      <SInput
        v-model="searchQuery"
        :placeholder="t('common.search')"
        clearable
        round
        class="w-40 focus-within:w-56"
        data-search-input
      >
        <template #prefix>
          <IconLucideSearch class="size-4 text-on-surface-variant/40 shrink-0" />
        </template>
      </SInput>
    </div>
    <div v-if="songs.length > 0" class="flex-1 min-h-0">
      <SongList :items="songs" :search-query="searchQuery" source="streaming" />
    </div>
    <div v-else class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideMusic class="size-12 mx-auto mb-3 opacity-30" />
        <div class="text-sm">
          {{ loading ? t("common.loading") : t("streaming.empty.noResults") }}
        </div>
      </div>
    </div>
  </div>
</template>
