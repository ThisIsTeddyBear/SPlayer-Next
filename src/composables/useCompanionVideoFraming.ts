import type { Ref } from "vue";
import { detectVideoLetterbox, type VideoLetterbox } from "@/utils/companionVideoFraming";

const SAMPLE_WIDTH = 160;
const SAMPLE_HEIGHT = 108;
const SAMPLE_INTERVAL_MS = 650;
const MAX_SAMPLES = 12;
const REQUIRED_MATCHES = 3;

/** 只在视频可见时稀疏采样，确认后固定取景，避免画面随镜头明暗跳动。 */
export const useCompanionVideoFraming = (
  element: Ref<HTMLVideoElement | null>,
  active: Ref<boolean>,
  playing: Ref<boolean>,
) => {
  const sourceAspect = ref(16 / 9);
  const letterbox = shallowRef<VideoLetterbox | null>(null);
  const sampleTimes: number[] = [];
  const candidates: VideoLetterbox[] = [];
  let context: CanvasRenderingContext2D | null | undefined;
  let finished = false;

  const sample = (video: HTMLVideoElement, mediaTime: number): void => {
    if (
      video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      sampleTimes.some((time) => Math.abs(time - mediaTime) < 0.25)
    ) {
      return;
    }

    if (context === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = SAMPLE_WIDTH;
      canvas.height = SAMPLE_HEIGHT;
      // 优先让视频帧在显卡上缩小，再读取像素，避免在 CPU 上缩放整帧。
      context = canvas.getContext("2d", { willReadFrequently: false });
    }
    if (!context) {
      finished = true;
      return;
    }

    sampleTimes.push(mediaTime);
    try {
      context.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      const candidate = detectVideoLetterbox(
        context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT),
      );
      if (candidate) {
        candidates.push(candidate);
        const matches = candidates.filter(
          ({ top, bottom }) =>
            Math.abs(top - candidate.top) <= 2 && Math.abs(bottom - candidate.bottom) <= 2,
        );
        if (matches.length >= REQUIRED_MATCHES) {
          letterbox.value = {
            top: matches.reduce((sum, bars) => sum + bars.top, 0) / matches.length,
            bottom: matches.reduce((sum, bars) => sum + bars.bottom, 0) / matches.length,
          };
        }
      }
      finished = letterbox.value !== null || sampleTimes.length >= MAX_SAMPLES;
    } catch {
      finished = true;
    }
    if (finished) context = undefined;
  };

  watch(
    [element, active, playing],
    ([video, onScreen, isPlaying], _, onCleanup) => {
      if (!video || !onScreen || finished) return;
      if (!isPlaying) {
        sample(video, video.currentTime);
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let frame: number;
      const onFrame: VideoFrameRequestCallback = (_, { mediaTime }) => {
        sample(video, mediaTime);
        if (!finished) {
          timer = setTimeout(() => {
            frame = video.requestVideoFrameCallback(onFrame);
          }, SAMPLE_INTERVAL_MS);
        }
      };
      frame = video.requestVideoFrameCallback(onFrame);
      onCleanup(() => {
        clearTimeout(timer);
        video.cancelVideoFrameCallback(frame);
      });
    },
    { flush: "post" },
  );

  const updateSourceAspect = (): void => {
    const video = element.value;
    if (video?.videoWidth && video.videoHeight) {
      sourceAspect.value = video.videoWidth / video.videoHeight;
    }
  };

  const framingStyle = computed(() => {
    const { top = 0, bottom = 0 } = letterbox.value ?? {};
    return {
      "--source-aspect": sourceAspect.value,
      "--picture-height": 1 - (top + bottom) / SAMPLE_HEIGHT,
      "--picture-center": `${(0.5 + (top - bottom) / (2 * SAMPLE_HEIGHT)) * 100}%`,
    };
  });

  return { framingStyle, updateSourceAspect };
};
