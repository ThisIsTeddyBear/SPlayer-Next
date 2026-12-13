import type { CompanionVideo } from "@shared/types/companionVideo";
import { toast } from "@/composables/useToast";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

export const useCompanionVideo = () => {
  const { t } = useI18n();
  const media = useMediaStore();
  const status = useStatusStore();
  const visibility = useDocumentVisibility();
  const available = ref(false);
  const matching = ref(false);
  const video = shallowRef<CompanionVideo | null>(null);
  let requestId = 0;

  watch(
    [() => media.track?.id, () => status.trackLoading, () => status.isPlayerExpanded, visibility],
    async ([id, loading, expanded, state], _, onCleanup) => {
      const request = ++requestId;
      onCleanup(() => {
        ++requestId;
      });
      available.value = false;
      matching.value = false;
      video.value = null;
      if (!id || loading || !expanded || state !== "visible" || media.track?.source !== "local") {
        return;
      }
      const found = await window.api.player.hasCompanionVideo().catch(() => false);
      if (request === requestId) available.value = found;
    },
    { immediate: true },
  );

  const toggle = async (): Promise<void> => {
    if (video.value) {
      video.value = null;
      return;
    }
    if (!available.value || matching.value) return;

    const request = requestId;
    matching.value = true;
    const result = await window.api.player.prepareCompanionVideo().catch(() => null);
    if (request !== requestId) return;
    matching.value = false;
    video.value = result;
    if (!result) toast.info(t("player.companionVideo.noMatch"));
  };

  const onError = (): void => {
    if (!video.value) return;
    video.value = null;
    toast.warning(t("player.companionVideo.playFailed"));
  };

  return { available, matching, video, toggle, onError };
};
