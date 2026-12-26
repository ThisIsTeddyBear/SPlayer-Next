import type {
  AutoDjMode,
  AutoDjRuntimeState,
  AutoDjSettings,
  AutoDjUpcomingState,
  TrackAnalysis,
  TransitionDurationSetting,
} from "@shared/types/autoDj";

export const useAutoDjStore = defineStore("autoDj", () => {
  const enabled = ref(false);
  const mode = ref<AutoDjMode>("smart");
  const transitionBars = ref<TransitionDurationSetting>("auto");
  const beatMatching = ref(true);
  const harmonicMixing = ref(true);

  const engineActive = ref(false);
  const phase = ref<AutoDjRuntimeState["phase"]>("idle");
  const currentAnalysis = shallowRef<TrackAnalysis | null>(null);
  const upcoming = shallowRef<AutoDjUpcomingState | null>(null);
  const transitionProgress = ref(0);
  const error = ref<string | null>(null);

  const settings = computed<AutoDjSettings>(() => ({
    enabled: enabled.value,
    mode: mode.value,
    transitionBars: transitionBars.value,
    beatMatching: beatMatching.value,
    harmonicMixing: harmonicMixing.value,
  }));

  const clearRuntime = (): void => {
    phase.value = "idle";
    currentAnalysis.value = null;
    upcoming.value = null;
    transitionProgress.value = 0;
  };

  return {
    enabled,
    mode,
    transitionBars,
    beatMatching,
    harmonicMixing,
    engineActive,
    phase,
    currentAnalysis,
    upcoming,
    transitionProgress,
    error,
    settings,
    clearRuntime,
  };
}, {
  persist: {
    storage: localStorage,
    pick: ["enabled", "mode", "transitionBars", "beatMatching", "harmonicMixing"],
  },
});
