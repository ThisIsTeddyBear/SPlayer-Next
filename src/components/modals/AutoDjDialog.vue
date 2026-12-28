<script setup lang="ts">
import type { AutoDjMode, TransitionDurationSetting } from "@shared/types/autoDj";
import type { SSelectOption } from "@/components/ui/SSelect.vue";
import { AUTO_DJ_MODE_LIST } from "@shared/utils/autoDjModes";
import { useAutoDjStore } from "@/stores/autoDj";
import { queue } from "@/stores/queue";
import { useStatusStore } from "@/stores/status";
import { formatTime } from "@/utils/time";
import { lockNextTrack, mixNow, setEnabled } from "@/services/autoDj/controller";

defineProps<{ open: boolean }>();

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18n();
const store = useAutoDjStore();
const toggling = ref(false);
const status = useStatusStore();
const query = ref("");
const directions = ["auto", "rise", "fall"] as const;
const lengths = ["full", "smart", "quick"] as const;
const choices = computed(() => {
  const filter = query.value.trim().toLowerCase();
  const result: SSelectOption[] = [];
  const seen = new Set([status.currentTrack?.id]);
  for (const track of queue.value) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    const label = [track.title, ...track.artists.map((artist) => artist.name)].join(" · ");
    if (filter && !label.toLowerCase().includes(filter)) continue;
    result.push({ value: track.id, label });
    if (result.length === 50) break;
  }
  return result;
});
const locked = computed(() => store.lockedId && queue.value.find((t) => t.id === store.lockedId));
const compatibility = computed(() => {
  const scores = store.upcoming?.compatibility;
  if (!scores) return [];
  const next = store.upcoming?.analysis;
  const current = store.currentAnalysis;
  const values = [{ label: t("autoDj.energy"), score: scores.energy }];
  if (current?.bpm && next?.bpm) values.unshift({ label: t("autoDj.bpm"), score: scores.bpm });
  if (store.harmonicMixing && current?.key && next?.key) {
    values.unshift({ label: t("autoDj.key"), score: scores.harmonic });
  }
  return values;
});

const TRANSITION_OPTIONS: TransitionDurationSetting[] = ["auto", 2, 4, 8, 16];

const bpm = computed(() => {
  const value = store.currentAnalysis?.beatGrid?.bpm ?? store.currentAnalysis?.bpm;
  return value && Number.isFinite(value) ? Math.round(value) : null;
});

const camelot = computed(() => store.currentAnalysis?.key?.camelot.code ?? null);
const musicalKey = computed(() => store.currentAnalysis?.key?.name ?? null);

const transitionLabel = (value: TransitionDurationSetting): string =>
  value === "auto" ? t("autoDj.auto") : t("autoDj.bars", { n: value });

const onToggle = async (value: boolean): Promise<void> => {
  if (toggling.value) return;
  toggling.value = true;
  try {
    await setEnabled(value);
  } finally {
    toggling.value = false;
  }
};

const setMode = (mode: AutoDjMode): void => {
  store.mode = mode;
};

const setTransition = (value: TransitionDurationSetting): void => {
  store.transitionBars = value;
};
</script>

<template>
  <SDialog
    :open="open"
    :title="t('autoDj.title')"
    width="460px"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex flex-col gap-5">
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col min-w-0">
          <span class="text-sm text-on-surface">{{ t("autoDj.enable") }}</span>
          <span class="text-xs text-on-surface-variant/70">{{ t("autoDj.enableTip") }}</span>
        </div>
        <SSwitch :model-value="store.enabled" :disabled="toggling" @update:model-value="onToggle" />
      </div>

      <div
        v-if="store.enabled"
        class="flex flex-col gap-2 rounded-xl bg-on-surface/5 p-3 text-xs text-on-surface-variant"
      >
        <div class="flex items-center justify-between gap-2">
          <span>
            {{
              store.currentAnalysis ? `${t("autoDj.bpm")}: ${bpm ?? "--"}` : t("autoDj.noAnalysis")
            }}
          </span>
          <span v-if="camelot">
            {{ t("autoDj.key") }}: {{ camelot }}
            <template v-if="musicalKey">/ {{ musicalKey }}</template>
          </span>
        </div>
        <div v-if="store.upcoming" class="flex flex-col gap-1">
          <div class="flex items-center justify-between gap-2">
            <span class="truncate">
              {{ store.phase === "mixing" ? t("autoDj.mixing") : t("autoDj.upcoming") }}:
              {{ store.upcoming.track.title }}
            </span>
            <span v-if="store.upcoming.plan" class="shrink-0">
              {{ t(`autoDj.transitionKind.${store.upcoming.plan.kind}`) }}
              <template v-if="store.upcoming.plan.transitionBars > 0">
                · {{ store.upcoming.plan.transitionBars }}
              </template>
            </span>
          </div>
          <div
            v-if="store.phase === 'armed' && store.upcoming.plan?.transitionDurationMs"
            class="tabular-nums"
          >
            {{
              t("autoDj.cuePreview", {
                exit: formatTime(store.upcoming.plan.mixStartMs),
                entry: formatTime(store.upcoming.plan.incomingStartMs),
              })
            }}
          </div>
          <div v-if="compatibility.length" class="flex flex-wrap gap-2 tabular-nums">
            {{ t("autoDj.compatibility") }}
            <span v-for="item in compatibility" :key="item.label">
              {{ item.label }} {{ Math.round(item.score * 100) }}%
            </span>
          </div>
          <SButton
            v-if="store.phase === 'armed'"
            size="small"
            type="primary"
            :disabled="!status.isPlaying"
            :loading="store.mixPending"
            @click="mixNow"
          >
            {{ t("autoDj.mixNow") }}
          </SButton>
          <div
            v-if="store.phase === 'mixing'"
            class="h-1 rounded-full bg-on-surface/10 overflow-hidden"
          >
            <div
              class="h-full bg-primary"
              :style="{ width: `${Math.round(store.transitionProgress * 100)}%` }"
            />
          </div>
        </div>
        <div v-else-if="store.phase === 'preparing'" class="flex items-center gap-2">
          <SLoading class="text-sm" />
          {{ t("autoDj.preparing") }}
        </div>
        <div v-else class="opacity-70">{{ t("autoDj.idle") }}</div>
        <div v-if="queue.length" class="flex items-center gap-2">
          <progress class="min-w-0 flex-1" :max="queue.length" :value="store.analyzed" />
          {{ t("autoDj.ready", { count: store.analyzed, total: queue.length }) }}
        </div>
      </div>
      <div v-if="store.error" class="text-xs text-error" role="alert">
        {{ t("autoDj.error", { message: store.error }) }}
      </div>
      <div v-if="store.enabled && queue.length > 1 && store.phase !== 'mixing'" class="grid gap-2">
        <span class="text-sm text-on-surface">{{ t("autoDj.lock") }}</span>
        <div v-if="locked" class="flex items-center justify-between gap-2">
          <span class="truncate">{{ locked.title }}</span>
          <SButton size="small" @click="lockNextTrack('')">{{ t("autoDj.unlock") }}</SButton>
        </div>
        <template v-else>
          <SInput v-model="query" clearable size="small" :placeholder="t('autoDj.search')" />
          <SSelect
            :options="choices"
            :placeholder="choices.length ? t('autoDj.choose') : t('autoDj.noResults')"
            :disabled="!choices.length"
            @update:model-value="lockNextTrack(String($event))"
          />
        </template>
      </div>

      <div class="flex flex-col gap-2.5">
        <span class="text-sm text-on-surface">{{ t("autoDj.mode") }}</span>
        <div class="grid grid-cols-2 gap-1.5">
          <SButton
            v-for="mode in AUTO_DJ_MODE_LIST"
            :key="mode"
            :type="store.mode === mode ? 'primary' : 'default'"
            :variant="store.mode === mode ? 'secondary' : 'ghost'"
            size="small"
            @click="setMode(mode)"
          >
            {{ t(`autoDj.modes.${mode}`) }}
          </SButton>
        </div>
      </div>

      <div class="flex flex-col gap-2.5">
        <span class="text-sm text-on-surface">{{ t("autoDj.trackLength") }}</span>
        <div class="grid grid-cols-3 gap-1">
          <SButton
            v-for="length in lengths"
            :key="length"
            :type="store.trackLength === length ? 'primary' : 'default'"
            :variant="store.trackLength === length ? 'secondary' : 'ghost'"
            :aria-pressed="store.trackLength === length"
            size="small"
            @click="store.trackLength = length"
          >
            {{ t(`autoDj.lengths.${length}`) }}
          </SButton>
        </div>
        <span class="text-xs text-on-surface-variant">
          {{ t(`autoDj.lengthTips.${store.trackLength}`) }}
        </span>
      </div>

      <div class="flex flex-col gap-2.5">
        <span class="text-sm text-on-surface">{{ t("autoDj.transitionBars") }}</span>
        <div class="flex flex-wrap gap-1.5">
          <SButton
            v-for="option in TRANSITION_OPTIONS"
            :key="String(option)"
            :type="store.transitionBars === option ? 'primary' : 'default'"
            :variant="store.transitionBars === option ? 'secondary' : 'ghost'"
            size="small"
            class="flex-1 min-w-12 tabular-nums"
            @click="setTransition(option)"
          >
            {{ transitionLabel(option) }}
          </SButton>
        </div>
      </div>

      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col">
          <span class="text-sm text-on-surface">{{ t("autoDj.beatMatching") }}</span>
          <span class="text-xs text-on-surface-variant/70">{{ t("autoDj.beatMatchingTip") }}</span>
        </div>
        <SSwitch v-model="store.beatMatching" />
      </div>

      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col">
          <span class="text-sm text-on-surface">{{ t("autoDj.harmonicMixing") }}</span>
          <span class="text-xs text-on-surface-variant/70">
            {{ t("autoDj.harmonicMixingTip") }}
          </span>
        </div>
        <SSwitch v-model="store.harmonicMixing" />
      </div>

      <div class="flex flex-col gap-2">
        <span class="text-sm text-on-surface">{{ t("autoDj.energyDirection") }}</span>
        <div class="grid grid-cols-3 gap-1">
          <SButton
            v-for="direction in directions"
            :key="direction"
            :type="store.energyDirection === direction ? 'primary' : 'default'"
            :variant="store.energyDirection === direction ? 'secondary' : 'ghost'"
            size="small"
            @click="store.energyDirection = direction"
          >
            {{ t(`autoDj.${direction}`) }}
          </SButton>
        </div>
      </div>

      <AutoDjSession v-if="open" />
    </div>
  </SDialog>
</template>
