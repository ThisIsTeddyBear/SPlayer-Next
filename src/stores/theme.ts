import type { ThemeMode, ThemeSource, AppearanceStyle, ImageBackgroundConfig } from "@/types/theme";
import {
  generatePalette,
  generateSongPalette,
  applyThemeToDOM,
  extractColorFromImageUrl,
  DEFAULT_PRIMARY,
  SOLID_PALETTE_LIGHT,
  SOLID_PALETTE_DARK,
} from "@/utils/color";

/** 主题模式循环顺序 */
const MODE_CYCLE: ThemeMode[] = ["light", "dark", "system"];

export const useThemeStore = defineStore(
  "theme",
  () => {
    /** 主题模式 */
    const mode = ref<ThemeMode>("system");
    /** 颜色来源 */
    const source = ref<ThemeSource>("default");
    /** 自定义主色 HEX */
    const customColor = ref(DEFAULT_PRIMARY);
    /** 歌曲主题独立于用户保存的基础主题，关闭后直接恢复原设置。 */
    const songThemeEnabled = ref(true);
    const songLoaded = ref(false);
    const songPalette = shallowRef<{ accent: string | null; colors: string[] } | null>(null);
    /** 封面取色 HEX */
    const coverColor = ref<string | null>(null);
    /** 封面提取出的歌手轨道颜色 */
    const coverSingerColors = ref<string[]>([]);
    /** 外观风格 */
    const appearanceStyle = ref<AppearanceStyle>("solid");
    /** 图片背景配置 */
    const imageBackground = reactive<ImageBackgroundConfig>({
      src: "",
      blur: 0,
      dim: 0.4,
      scale: 1.2,
    });
    /** 从背景图提取的主色 */
    const imageBackgroundColor = ref<string | null>(null);

    /** 实际生效的风格 */
    const effectiveStyle = computed<AppearanceStyle>(() =>
      appearanceStyle.value === "image" && !imageBackground.src ? "solid" : appearanceStyle.value,
    );

    const songThemeInUse = computed(() => songThemeEnabled.value && songLoaded.value);
    const songThemeActive = computed(() => songThemeInUse.value && songPalette.value !== null);

    /** 系统暗色偏好 */
    const systemDark = usePreferredDark();

    /** 当前是否为暗色 */
    const isDark = computed(() => {
      if (effectiveStyle.value === "image" && !songThemeEnabled.value) return true;
      if (mode.value === "dark") return true;
      if (mode.value === "light") return false;
      return systemDark.value;
    });

    /** 当前使用的主色 HEX */
    const activeColor = computed(() => {
      if (source.value === "cover" && coverColor.value) return coverColor.value;
      if (source.value === "custom") return customColor.value;
      return DEFAULT_PRIMARY;
    });

    /** 实际生效的封面颜色 */
    const trackedColorForCover = computed(() =>
      effectiveStyle.value === "image" ? imageBackgroundColor.value : coverColor.value,
    );
    /** 实际生效的主色 HEX */
    const effectiveColor = computed(() => {
      if (source.value === "cover" && trackedColorForCover.value) return trackedColorForCover.value;
      if (source.value === "custom") return customColor.value;
      return DEFAULT_PRIMARY;
    });

    /** 应用主题到 DOM */
    const apply = (): void => {
      const useSolid =
        source.value === "solid" || (source.value === "cover" && !trackedColorForCover.value);
      const neutral = isDark.value ? SOLID_PALETTE_DARK : SOLID_PALETTE_LIGHT;
      const songAccent = songPalette.value?.accent;
      const palette = songThemeInUse.value
        ? songAccent
          ? generateSongPalette(songAccent, isDark.value)
          : neutral
        : useSolid
          ? neutral
          : generatePalette(effectiveColor.value, isDark.value);
      applyThemeToDOM(palette, coverColor.value, coverSingerColors.value, isDark.value);
      document.documentElement.dataset.appearanceStyle = effectiveStyle.value;
      document.documentElement.dataset.songTheme = songThemeActive.value ? "active" : "off";
    };

    /** 循环切换主题模式 */
    const cycleMode = (): void => {
      const idx = MODE_CYCLE.indexOf(mode.value);
      mode.value = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
    };

    /** 设置自定义主色 HEX */
    const setCustomColor = (hex: string): void => {
      customColor.value = hex;
      source.value = "custom";
    };

    /** 设置颜色来源 */
    const setSource = (newSource: ThemeSource): void => {
      source.value = newSource;
    };

    /** 重新提取背景图主色 */
    const refreshImageColor = async (src: string): Promise<void> => {
      const color = src ? await extractColorFromImageUrl(src) : null;
      if (imageBackground.src === src) imageBackgroundColor.value = color;
    };

    /** 初始化 */
    const init = (): void => {
      if (typeof customColor.value !== "string" || !customColor.value.startsWith("#")) {
        customColor.value = DEFAULT_PRIMARY;
      }
      // 启动时若已有背景图
      if (imageBackground.src) void refreshImageColor(imageBackground.src);
      apply();
      // 监听背景图变化
      watch(
        () => imageBackground.src,
        (src) => {
          void refreshImageColor(src);
        },
      );
      // 影响渲染的值变化
      watch(
        [
          isDark,
          effectiveColor,
          source,
          coverColor,
          coverSingerColors,
          effectiveStyle,
          songThemeEnabled,
          songLoaded,
          songPalette,
        ],
        () => apply(),
      );
    };

    return {
      mode,
      source,
      customColor,
      songThemeEnabled,
      songLoaded,
      songPalette,
      songThemeInUse,
      songThemeActive,
      coverColor,
      coverSingerColors,
      appearanceStyle,
      imageBackground,
      imageBackgroundColor,
      isDark,
      activeColor,
      effectiveStyle,
      cycleMode,
      setCustomColor,
      setSource,
      init,
    };
  },
  {
    persist: {
      storage: localStorage,
      pick: [
        "mode",
        "source",
        "customColor",
        "songThemeEnabled",
        "appearanceStyle",
        "imageBackground",
        "imageBackgroundColor",
      ],
    },
  },
);
