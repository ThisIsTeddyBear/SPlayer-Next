import type { Ref } from "vue";
import {
  detectVideoLetterbox,
  sampleVideoEdgeColors,
  type VideoLetterbox,
} from "@/utils/companionVideoFraming";

const SAMPLE_WIDTH = 160;
const SAMPLE_HEIGHT = 108;
const AMBIENT_WIDTH = 32;
const AMBIENT_HEIGHT = 24;
const INITIAL_SAMPLE_INTERVAL_MS = 140;
const REVEAL_TIMEOUT_MS = 400;
const SAMPLE_INTERVAL_MS = 650;
const MAX_SAMPLES = 12;
const REQUIRED_MATCHES = 3;

/** 只在视频可见时稀疏采样，确认后固定取景，避免画面随镜头明暗跳动。 */
export const useCompanionVideoFraming = (
  element: Ref<HTMLVideoElement | null>,
  viewport: Ref<HTMLDivElement | null>,
  active: Ref<boolean>,
  playing: Ref<boolean>,
) => {
  const sourceAspect = ref(16 / 9);
  const letterbox = shallowRef<VideoLetterbox | null>(null);
  const edgeColors = shallowRef<ReturnType<typeof sampleVideoEdgeColors>>();
  const readyToReveal = ref(false);
  const { width, height } = useElementSize(viewport);
  const reducedMotion = usePreferredReducedMotion();
  const picture = computed(() => {
    const top = (letterbox.value?.top ?? 0) / SAMPLE_HEIGHT;
    const bottom = (letterbox.value?.bottom ?? 0) / SAMPLE_HEIGHT;
    const height = 1 - top - bottom;
    return { top, bottom, height, aspect: sourceAspect.value / height };
  });
  const ambientVisible = computed(
    () =>
      reducedMotion.value !== "reduce" &&
      width.value > 0 &&
      height.value - width.value / picture.value.aspect >= 4,
  );
  const sampleTimes: number[] = [];
  const candidates: VideoLetterbox[] = [];
  let context: CanvasRenderingContext2D | null | undefined;
  let framingFinished = false;
  let samplingFailed = false;

  // 给首帧留出短暂的裁边时间，画面不明确时仍按时显示。
  watch([active, playing, readyToReveal], ([onScreen, isPlaying, ready], _, onCleanup) => {
    if (!onScreen || ready) return;
    if (!isPlaying) {
      readyToReveal.value = true;
      return;
    }
    const timer = setTimeout(() => {
      readyToReveal.value = true;
    }, REVEAL_TIMEOUT_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const needsFrameSamples = (): boolean =>
    !samplingFailed && (!framingFinished || ambientVisible.value);

  const sample = (video: HTMLVideoElement, mediaTime: number): void => {
    if (
      !needsFrameSamples() ||
      video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return;
    }

    const minMediaGap = readyToReveal.value ? 0.25 : 0.1;
    const checkFraming =
      !framingFinished && !sampleTimes.some((time) => Math.abs(time - mediaTime) < minMediaGap);
    if (!checkFraming && !ambientVisible.value) return;
    const sampleWidth = framingFinished ? AMBIENT_WIDTH : SAMPLE_WIDTH;
    const sampleHeight = framingFinished ? AMBIENT_HEIGHT : SAMPLE_HEIGHT;

    if (context === undefined) {
      const canvas = document.createElement("canvas");
      // 优先让视频帧在显卡上缩小，再读取像素，避免在 CPU 上缩放整帧。
      context = canvas.getContext("2d", { willReadFrequently: false });
    }
    if (!context) {
      samplingFailed = true;
      readyToReveal.value = true;
      return;
    }
    if (context.canvas.width !== sampleWidth || context.canvas.height !== sampleHeight) {
      context.canvas.width = sampleWidth;
      context.canvas.height = sampleHeight;
    }

    try {
      context.drawImage(video, 0, 0, sampleWidth, sampleHeight);
      const frame = context.getImageData(0, 0, sampleWidth, sampleHeight);
      if (checkFraming) {
        sampleTimes.push(mediaTime);
        const candidate = detectVideoLetterbox(frame);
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
        framingFinished = letterbox.value !== null || sampleTimes.length >= MAX_SAMPLES;
        if (framingFinished) readyToReveal.value = true;
      }
      if (framingFinished && ambientVisible.value) {
        const { top, bottom } = picture.value;
        edgeColors.value = sampleVideoEdgeColors(frame, top, bottom);
      }
    } catch {
      samplingFailed = true;
      readyToReveal.value = true;
    }
    if (!needsFrameSamples()) context = undefined;
  };

  watch(
    [element, active, playing, ambientVisible],
    ([video, onScreen, isPlaying], _, onCleanup) => {
      if (!video || !onScreen || !needsFrameSamples()) return;
      if (!isPlaying) {
        const updatePausedFrame = () => sample(video, video.currentTime);
        updatePausedFrame();
        video.addEventListener("seeked", updatePausedFrame);
        onCleanup(() => video.removeEventListener("seeked", updatePausedFrame));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let frame: number | undefined;
      const scheduleSample = (): void => {
        if (needsFrameSamples()) {
          const delay = readyToReveal.value ? SAMPLE_INTERVAL_MS : INITIAL_SAMPLE_INTERVAL_MS;
          timer = setTimeout(readFrame, delay);
        }
      };
      const readFrame = (): void => {
        if (!readyToReveal.value) {
          // 首帧尚未显示时直接读取已解码的画面，不等待合成器提交。
          sample(video, video.currentTime);
          scheduleSample();
          return;
        }
        frame = video.requestVideoFrameCallback((_, { mediaTime }) => {
          sample(video, mediaTime);
          scheduleSample();
        });
      };
      readFrame();
      onCleanup(() => {
        clearTimeout(timer);
        if (frame !== undefined) video.cancelVideoFrameCallback(frame);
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
    const { top, bottom, height, aspect } = picture.value;
    return {
      "--picture-aspect": aspect,
      "--picture-height": height,
      "--picture-center": `${(0.5 + (top - bottom) / 2) * 100}%`,
      "--video-ambient-top": edgeColors.value?.top ?? "black",
      "--video-ambient-bottom": edgeColors.value?.bottom ?? "black",
    };
  });

  return { framingStyle, readyToReveal, updateSourceAspect };
};
