<script setup lang="ts">
import { useAutoDjStore } from "@/stores/autoDj";

const store = useAutoDjStore();
const { t } = useI18n();

const bpm = computed(() => {
  const value = store.currentAnalysis?.beatGrid?.bpm ?? store.currentAnalysis?.bpm;
  return value && Number.isFinite(value) ? Math.round(value) : null;
});

const camelot = computed(() => store.currentAnalysis?.key?.camelot.code ?? null);

const phaseLabel = computed(() => {
  if (store.phase === "mixing") return t("autoDj.mixing");
  if (store.phase === "armed") return t("autoDj.armed");
  if (store.phase === "preparing") return t("autoDj.preparing");
  if (store.phase === "error") return t("autoDj.error", { message: store.error ?? "" });
  return null;
});

const upcomingTitle = computed(() => store.upcoming?.track.title ?? null);
</script>

<template>
  <div
    v-if="store.enabled"
    class="hidden md:flex items-center gap-1.5 min-w-0 text-[11px] leading-none select-none"
  >
    <span
      class="flex items-center gap-1 rounded-full px-2 py-1 shrink-0"
      :class="
        store.phase === 'mixing'
          ? 'bg-primary text-on-primary'
          : 'bg-primary/10 text-primary'
      "
    >
      <span
        v-if="store.phase === 'mixing'"
        class="size-2 rounded-full bg-current animate-pulse"
      />
      <span v-else class="size-2 rounded-full bg-current opacity-60" />
      {{ phaseLabel ?? t("autoDj.title") }}
    </span>
    <span
      v-if="bpm"
      class="rounded-full bg-on-surface/10 px-1.5 py-1 tabular-nums text-on-surface-variant shrink-0"
    >
      {{ bpm }} {{ t("autoDj.bpm") }}
    </span>
    <span
      v-if="camelot"
      class="rounded-full bg-on-surface/10 px-1.5 py-1 tabular-nums text-on-surface-variant shrink-0"
    >
      {{ camelot }}
    </span>
    <span
      v-if="store.phase === 'mixing' && upcomingTitle"
      class="truncate max-w-36 text-on-surface-variant"
    >
      → {{ upcomingTitle }}
    </span>
    <span
      v-else-if="upcomingTitle && store.phase === 'armed'"
      class="truncate max-w-36 text-on-surface-variant"
    >
      {{ t("autoDj.upcoming") }}: {{ upcomingTitle }}
    </span>
  </div>
</template>
