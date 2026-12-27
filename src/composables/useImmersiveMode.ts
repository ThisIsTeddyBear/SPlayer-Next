import type { Ref } from "vue";
import { useSettingsStore } from "@/stores/settings";

/** 沉浸模式闲置时间（ms） */
const IMMERSIVE_IDLE_MS = 3000;

/**
 * 全屏播放器沉浸模式
 * 闲置指定时间后自动隐藏顶栏/底栏，鼠标移动时恢复
 * @param isPlayerExpanded - 播放器是否展开
 * @param isVideoMode - 当前是否为视频布局
 * @param keepControlsVisible - 视频交互期间是否保留控件
 */
export const useImmersiveMode = (
  isPlayerExpanded: Ref<boolean>,
  isVideoMode: Ref<boolean>,
  keepControlsVisible: Ref<boolean>,
) => {
  const settings = useSettingsStore();

  const immersive = ref(false);
  const barHovered = ref(false);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const enabled = computed(
    () => isPlayerExpanded.value && (isVideoMode.value || settings.player.autoImmersive),
  );

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    immersive.value = false;
    if (!enabled.value || keepControlsVisible.value || (!isVideoMode.value && barHovered.value)) {
      return;
    }
    idleTimer = setTimeout(() => {
      immersive.value = true;
    }, IMMERSIVE_IDLE_MS);
  };

  const onPlayerMouseEnter = (): void => armIdle();

  const onPlayerMouseLeave = (): void => {
    if (!isVideoMode.value) {
      clearTimeout(idleTimer);
      if (enabled.value) immersive.value = true;
    }
  };

  const onMainMove = (): void => {
    if (isVideoMode.value || !barHovered.value) armIdle();
  };

  const onBarEnter = (): void => {
    if (isVideoMode.value) return;
    barHovered.value = true;
    armIdle();
  };

  const onBarLeave = (): void => {
    if (isVideoMode.value) return;
    barHovered.value = false;
    armIdle();
  };

  watch([enabled, isVideoMode, keepControlsVisible], ([on, video]) => {
    if (!on || !video) barHovered.value = false;
    armIdle();
  });

  onBeforeUnmount(() => clearTimeout(idleTimer));

  return {
    immersive,
    onPlayerMouseEnter,
    onPlayerMouseLeave,
    onMainMove,
    onBarEnter,
    onBarLeave,
  };
};
