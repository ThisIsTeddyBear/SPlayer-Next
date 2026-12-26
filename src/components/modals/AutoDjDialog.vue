<script setup lang="ts">
import type { AutoDjMode, TransitionDurationSetting } from "@shared/types/autoDj";
import { AUTO_DJ_MODE_LIST } from "@shared/utils/autoDjModes";
import { useAutoDjStore } from "@/stores/autoDj";
import { setEnabled } from "@/services/autoDj/controller";

defineProps<{ open: boolean }>();

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18n();
const store = useAutoDjStore();
const toggling = ref(false);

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

      <div
        v-if="store.enabled"
        class="flex flex-col gap-2 rounded-xl bg-on-surface/5 p-3 text-xs text-on-surface-variant"
      >
        <div class="flex items-center justify-between gap-2">
          <span>
            {{ store.currentAnalysis ? `${t("autoDj.bpm")}: ${bpm ?? "--"}` : t("autoDj.noAnalysis") }}
          </span>
          <span v-if="camelot">
            {{ t("autoDj.key") }}: {{ camelot }}
            <template v-if="musicalKey"> / {{ musicalKey }}</template>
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
          <div v-if="store.phase === 'mixing'" class="h-1 rounded-full bg-on-surface/10 overflow-hidden">
            <div
              class="h-full bg-primary transition-[width] duration-150"
              :style="{ width: `${Math.round(store.transitionProgress * 100)}%` }"
            />
          </div>
        </div>
        <div v-else-if="store.phase === 'preparing'" class="flex items-center gap-2">
          <SLoading class="text-sm" />
          {{ t("autoDj.preparing") }}
        </div>
        <div v-else class="opacity-70">{{ t("autoDj.idle") }}</div>
        <div v-if="store.error" class="text-error">
          {{ t("autoDj.error", { message: store.error }) }}
        </div>
      </div>
    </div>
  </SDialog>
</template>
