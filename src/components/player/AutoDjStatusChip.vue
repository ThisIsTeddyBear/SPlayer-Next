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
const progress = computed(() => Math.min(1, Math.max(0, store.transitionProgress)));
</script>

<template>
  <div
    v-if="store.enabled"
    class="hidden md:flex items-center gap-1.5 min-w-0 overflow-hidden text-[11px] leading-none select-none"
  >
    <span
      class="autodj-chip-status relative overflow-hidden flex items-center gap-1 rounded-full px-2 py-1 shrink-0 transition-colors duration-300"
      :class="
        store.phase === 'mixing' ? 'bg-primary text-on-primary' : 'bg-primary/10 text-primary'
      "
    >
      <span class="autodj-chip-eq" :class="{ 'is-active': store.phase === 'mixing' }" aria-hidden="true">
        <i v-for="bar in 3" :key="bar" :style="{ animationDelay: `${(bar - 1) * 0.12}s` }" />
      </span>
      <span class="relative z-1">{{ phaseLabel ?? t("autoDj.title") }}</span>
      <span
        v-if="store.phase === 'mixing'"
        class="autodj-chip-progress absolute left-0 right-0 bottom-0 h-0.5"
        style="background-color: color-mix(in srgb, currentColor 25%, transparent)"
        aria-hidden="true"
      >
        <span
          class="block h-full w-full bg-current origin-left transition-transform duration-150 ease-linear"
          :style="{ transform: `scaleX(${progress})` }"
        />
      </span>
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
    <Transition name="autodj-chip-next" mode="out-in">
      <span
        v-if="upcomingTitle && (store.phase === 'mixing' || store.phase === 'armed')"
        :key="upcomingTitle"
        class="truncate min-w-0 max-w-28 text-on-surface-variant"
        :title="`${t('autoDj.upcoming')}: ${upcomingTitle}`"
      >
        → {{ upcomingTitle }}
      </span>
    </Transition>
  </div>
</template>

<style scoped>
.autodj-chip-eq {
  display: inline-flex;
  align-items: flex-end;
  justify-content: center;
  gap: 1.5px;
  width: 9px;
  height: 9px;
  flex-shrink: 0;
}

.autodj-chip-eq i {
  width: 1.5px;
  height: 100%;
  border-radius: 1px;
  background: currentColor;
  opacity: 0.55;
  transform-origin: bottom;
  transform: scaleY(0.4);
}

.autodj-chip-eq.is-active i {
  opacity: 1;
  animation: autodj-chip-eq 0.85s ease-in-out infinite;
}

.autodj-chip-eq.is-active i:nth-child(2) {
  animation-duration: 0.68s;
}

.autodj-chip-eq.is-active i:nth-child(3) {
  animation-duration: 1s;
}

.autodj-chip-next-enter-active,
.autodj-chip-next-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.autodj-chip-next-enter-from {
  opacity: 0;
  transform: translateY(3px);
}

.autodj-chip-next-leave-to {
  opacity: 0;
  transform: translateY(-3px);
}

@keyframes autodj-chip-eq {
  0%,
  100% {
    transform: scaleY(0.35);
  }
  50% {
    transform: scaleY(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .autodj-chip-eq.is-active i {
    animation: none;
    transform: scaleY(0.65);
  }

  .autodj-chip-next-enter-active,
  .autodj-chip-next-leave-active {
    transition: none;
  }
}
</style>
