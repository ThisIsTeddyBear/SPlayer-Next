<script setup lang="ts">
import type { Track } from "@shared/types/player";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import { useQueuePanel } from "@/composables/useQueuePanel";

const props = defineProps<{ compact?: boolean }>();
defineEmits<{ close: [] }>();

const { t } = useI18n();
const listRef = shallowRef<SVirtualListExposed | null>(null);
const {
  statusStore,
  queue,
  queueLength,
  formatArtists,
  playAt,
  removeAt,
  clearConfirmOpen,
  clearAll,
  scrollToCurrent,
} = useQueuePanel({ listRef });

const rowHeight = computed(() => (props.compact ? 56 : 72));
const listPadding = computed(() => (props.compact ? 0 : 32));
const buttonSize = computed(() => (props.compact ? 32 : 40));
</script>

<template>
  <div class="flex min-h-0 flex-col text-cover" :class="{ 'h-full': !compact }">
    <div
      class="flex shrink-0 items-start justify-between"
      :class="compact ? 'gap-2 px-2 pb-2' : 'gap-4 pb-4 pl-1 pr-20'"
    >
      <div class="flex min-w-0 flex-col" :class="compact ? '' : 'pl-2.5'">
        <h2
          class="m-0 truncate font-semibold leading-tight"
          :class="compact ? 'text-lg' : 'text-2xl'"
        >
          {{ t("playlist.title") }}
        </h2>
        <span class="text-cover/55" :class="compact ? 'mt-0.5 text-xs' : 'mt-1 text-sm'">
          {{ t("common.totalSongs", { count: queueLength }) }}
        </span>
      </div>
      <div class="flex shrink-0 items-center" :class="compact ? 'gap-1.5' : 'gap-3'">
        <SButton
          type="cover"
          variant="secondary"
          :circle="compact"
          :round="!compact"
          :size="buttonSize"
          :disabled="queueLength === 0"
          @click="scrollToCurrent"
        >
          <template #icon><IconLucideLocate /></template>
        </SButton>
        <SButton
          type="cover"
          variant="secondary"
          :circle="compact"
          :round="!compact"
          :size="buttonSize"
          :disabled="queueLength === 0"
          @click="clearConfirmOpen = true"
        >
          <template #icon><IconLucideTrash2 /></template>
        </SButton>
        <SButton
          type="cover"
          variant="secondary"
          :circle="compact"
          :round="!compact"
          :size="buttonSize"
          @click="$emit('close')"
        >
          <template #icon><IconLucideX /></template>
        </SButton>
      </div>
    </div>
    <!-- 列表 -->
    <div
      v-if="queueLength > 0"
      class="min-h-0"
      :class="compact ? 'relative' : 'flex-1'"
      :style="
        compact
          ? { height: `${queueLength * rowHeight}px` }
          : {
              maskImage:
                'linear-gradient(180deg, transparent 0px, #000 32px, #000 calc(100% - 32px), transparent 100%)',
            }
      "
    >
      <SVirtualList
        ref="listRef"
        :class="{ 'absolute inset-0': compact }"
        :items="queue"
        :item-height="rowHeight"
        :padding-top="listPadding"
        :padding-bottom="listPadding"
        item-fixed
        cover
        height="100%"
        :default-scroll-index="Math.max(0, statusStore.playIndex)"
        :get-item-key="(item: Track) => item.id"
      >
        <template #default="{ item, index }: { item: Track; index: number }">
          <div
            class="relative py-1"
            :class="compact ? '' : 'pl-1 pr-20'"
            :style="compact ? { height: `${rowHeight}px` } : undefined"
          >
            <div
              class="group relative flex cursor-pointer items-center transition-[background-color] duration-150"
              :class="[
                compact ? 'h-full gap-2.5 rounded-lg px-2' : 'h-16 gap-3 rounded-xl px-2.5',
                index === statusStore.playIndex
                  ? 'bg-cover/14 text-cover'
                  : 'hover:bg-cover/8 active:bg-cover/12',
              ]"
              @click="playAt(index)"
            >
              <!-- 当前播放：左侧 indicator -->
              <span
                v-if="index === statusStore.playIndex"
                class="absolute left-0 top-3 bottom-3 w-0.5 rounded-full bg-cover"
              />
              <SImg
                :src="item.cover"
                class="shrink-0 rounded"
                :class="compact ? 'size-9' : 'size-12'"
              />
              <div class="flex-1 min-w-0">
                <div
                  class="truncate font-medium leading-snug"
                  :class="compact ? 'text-sm' : 'text-base'"
                >
                  {{ item.title }}
                </div>
                <div
                  class="mt-0.5 truncate leading-snug"
                  :class="[
                    compact ? 'text-xs' : 'text-sm',
                    index === statusStore.playIndex ? 'text-cover/70' : 'text-cover/55',
                  ]"
                >
                  {{ formatArtists(item.artists) }}
                </div>
              </div>
              <SButton
                type="cover"
                variant="ghost"
                circle
                size="tiny"
                class="opacity-0 group-hover:opacity-100"
                @click.stop="removeAt(index)"
              >
                <template #icon><IconLucideX /></template>
              </SButton>
            </div>
          </div>
        </template>
      </SVirtualList>
    </div>
    <!-- 空 -->
    <div
      v-else
      class="flex items-center justify-center text-cover/35"
      :class="compact ? 'py-4' : 'flex-1'"
    >
      <div class="text-center">
        <IconLucideListMusic class="size-10 mx-auto mb-2 opacity-40" />
        <div class="text-sm">{{ t("playlist.empty") }}</div>
      </div>
    </div>

    <!-- 清空确认 -->
    <SDialog v-model:open="clearConfirmOpen" :title="t('playlist.clearConfirmTitle')">
      {{ t("playlist.clearConfirmContent") }}
      <template #footer="{ close }">
        <SButton variant="secondary" @click="close">
          {{ t("common.cancel") }}
        </SButton>
        <SButton type="error" variant="secondary" @click="clearAll">
          {{ t("common.confirm") }}
        </SButton>
      </template>
    </SDialog>
  </div>
</template>
