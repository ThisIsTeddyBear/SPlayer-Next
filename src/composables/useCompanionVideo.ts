import {
  COMPANION_VIDEO_MIN_SEGMENT_MS,
  type CompanionVideo,
  type CompanionVideoFraming,
} from "@shared/types/companionVideo";
import { toast } from "@/composables/useToast";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

export const useCompanionVideo = () => {
  const { t } = useI18n();
  const media = useMediaStore();
  const status = useStatusStore();
  const visibility = useDocumentVisibility();
  const activeTrackId = computed(() => {
    const track = media.track;
    if (status.trackLoading || track?.source !== "local") {
      return undefined;
    }
    return track.id;
  });
  const available = ref(false);
  const matching = ref(false);
  const video = shallowRef<CompanionVideo | null>(null);
  let requestId = 0;
  let checking = false;

  watch(
    [activeTrackId, visibility, () => status.isPlayerExpanded],
    async ([id, state, expanded], previous) => {
      if (id !== previous?.[0]) {
        ++requestId;
        checking = false;
        available.value = false;
        matching.value = false;
        video.value = null;
      }
      if (!id || !expanded || state !== "visible" || checking || matching.value || video.value) {
        return;
      }

      const request = requestId;
      checking = true;
      const found = await window.api.player.hasCompanionVideo().catch(() => false);
      if (request !== requestId) return;
      checking = false;
      available.value = found;
    },
    { immediate: true },
  );

  onScopeDispose(() => {
    ++requestId;
  });

  const prepare = async (refresh: boolean): Promise<void> => {
    if (!available.value || matching.value) return;

    const request = requestId;
    matching.value = true;
    const result = await window.api.player.prepareCompanionVideo(refresh).catch(() => null);
    if (request !== requestId) return;
    matching.value = false;
    if (result) {
      video.value = { ...result };
      if (refresh) toast.success(t("player.companionVideo.resynced"));
    } else if (refresh) {
      toast.warning(t("player.companionVideo.resyncFailed"));
    } else {
      toast.info(
        t("player.companionVideo.noMatch", { seconds: COMPANION_VIDEO_MIN_SEGMENT_MS / 1000 }),
      );
    }
  };

  const toggle = async (): Promise<void> => {
    if (matching.value) return;
    if (video.value) {
      video.value = null;
      return;
    }
    await prepare(false);
  };

  const resync = (): Promise<void> => prepare(true);

  const rememberFraming = (url: string, framing: CompanionVideoFraming): void => {
    const current = video.value;
    if (!current || current.url !== url) return;
    // 供同一首歌重新展开时使用，避免重新建立视频时间轴。
    current.framing = framing;
    void window.api.player.cacheCompanionVideoFraming(url, framing).catch((error) => {
      console.warn("[companion video] Could not cache video framing", error);
    });
  };

  const onError = (): void => {
    if (!video.value) return;
    video.value = null;
    toast.warning(t("player.companionVideo.playFailed"));
  };

  return { available, matching, video, toggle, resync, rememberFraming, onError };
};
