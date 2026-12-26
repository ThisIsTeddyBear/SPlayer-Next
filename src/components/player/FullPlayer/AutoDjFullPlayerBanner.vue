<script setup lang="ts">
import { useAutoDjStore } from "@/stores/autoDj";

const props = withDefaults(
  defineProps<{
    /** 沉浸模式下随控制栏一起隐藏 */
    hidden?: boolean;
  }>(),
  { hidden: false },
);

const store = useAutoDjStore();
const { t } = useI18n();

const visible = computed(
  () =>
    !props.hidden &&
    store.enabled &&
    (store.phase === "armed" || store.phase === "preparing" || store.phase === "mixing"),
);

const bpm = computed(() => {
  const value = store.currentAnalysis?.beatGrid?.bpm ?? store.currentAnalysis?.bpm;
  return value && Number.isFinite(value) ? Math.round(value) : null;
});

const camelot = computed(() => store.currentAnalysis?.key?.camelot.code ?? null);
const upcomingTitle = computed(() => store.upcoming?.track.title ?? null);
const progress = computed(() => Math.min(1, Math.max(0, store.transitionProgress)));

const phaseLabel = computed(() => {
  if (store.phase === "mixing") return t("autoDj.mixing");
  if (store.phase === "armed") return t("autoDj.armed");
  if (store.phase === "preparing") return t("autoDj.preparing");
  return t("autoDj.idle");
});
</script>

<template>
  <Transition name="autodj-banner">
    <div
      v-if="visible"
      class="autodj-banner pointer-events-none"
      :class="{ 'is-mixing': store.phase === 'mixing' }"
      aria-live="polite"
    >
      <span class="autodj-eq" aria-hidden="true">
        <i v-for="bar in 4" :key="bar" :style="{ animationDelay: `${(bar - 1) * 0.12}s` }" />
      </span>
      <div class="min-w-0 flex flex-col gap-1">
        <div class="flex items-center gap-2 min-w-0 text-sm font-medium leading-none">
          <span>{{ phaseLabel }}</span>
          <span v-if="bpm" class="text-xs font-normal opacity-60 tabular-nums">
            {{ bpm }} {{ t("autoDj.bpm") }}
          </span>
          <span v-if="camelot" class="text-xs font-normal opacity-60">{{ camelot }}</span>
        </div>
        <Transition name="autodj-next" mode="out-in">
          <span
            v-if="upcomingTitle && store.phase !== 'preparing'"
            :key="upcomingTitle"
            class="truncate text-xs leading-none opacity-65"
          >
            → {{ upcomingTitle }}
          </span>
        </Transition>
      </div>
      <span v-if="store.phase === 'mixing'" class="autodj-progress" aria-hidden="true">
        <span class="autodj-progress-fill" :style="{ transform: `scaleX(${progress})` }" />
      </span>
    </div>
  </Transition>
</template>

<style scoped>
.autodj-banner {
  position: absolute;
  top: 1rem;
  left: 50%;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  max-width: min(32rem, calc(100vw - 20rem));
  min-width: 0;
  padding: 0.65rem 1rem;
  border-radius: 1rem;
  color: var(--lp-color, white);
  background: color-mix(in srgb, black 28%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
  transform: translateX(-50%);
  overflow: hidden;
  transition: background-color 0.4s ease;
}

.autodj-banner.is-mixing {
  background: color-mix(in srgb, black 40%, transparent);
}

.autodj-eq {
  display: inline-flex;
  align-items: flex-end;
  justify-content: center;
  gap: 2px;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.autodj-eq i {
  width: 2px;
  height: 100%;
  border-radius: 1px;
  background: currentColor;
  opacity: 0.55;
  transform-origin: bottom;
  transform: scaleY(0.35);
}

.autodj-banner.is-mixing .autodj-eq i {
  opacity: 0.95;
  animation: autodj-eq 0.9s ease-in-out infinite;
}

.autodj-banner.is-mixing .autodj-eq i:nth-child(2) {
  animation-duration: 0.72s;
}

.autodj-banner.is-mixing .autodj-eq i:nth-child(3) {
  animation-duration: 1.05s;
}

.autodj-banner.is-mixing .autodj-eq i:nth-child(4) {
  animation-duration: 0.8s;
}

.autodj-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: color-mix(in srgb, currentColor 14%, transparent);
}

.autodj-progress-fill {
  display: block;
  width: 100%;
  height: 100%;
  background: currentColor;
  opacity: 0.85;
  transform-origin: left center;
  transition: transform 0.16s linear;
}

.autodj-banner-enter-active,
.autodj-banner-leave-active {
  transition:
    opacity 0.32s ease,
    transform 0.32s cubic-bezier(0.4, 0, 0.2, 1);
}

.autodj-banner-enter-from,
.autodj-banner-leave-to {
  opacity: 0;
  transform: translate(-50%, -8px) scale(0.96);
}

.autodj-next-enter-active,
.autodj-next-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.2s ease;
}

.autodj-next-enter-from {
  opacity: 0;
  transform: translateY(4px);
}

.autodj-next-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@keyframes autodj-eq {
  0%,
  100% {
    transform: scaleY(0.3);
  }
  50% {
    transform: scaleY(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .autodj-banner.is-mixing .autodj-eq i {
    animation: none;
    transform: scaleY(0.6);
  }

  .autodj-banner-enter-active,
  .autodj-banner-leave-active,
  .autodj-next-enter-active,
  .autodj-next-leave-active,
  .autodj-progress-fill {
    transition: none;
  }
}
</style>
