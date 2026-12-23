import type { Ref } from "vue";
import type { CompanionVideoFraming } from "@shared/types/companionVideo";
import {
  confirmVideoFraming,
  inspectVideoFraming,
  sampleVideoEdgeColors,
  type VideoFramingSample,
} from "@/utils/companionVideoFraming";

const SAMPLE_WIDTH = 160;
const SAMPLE_HEIGHT = 108;
const CROP_EDGE_INSET = 0.5 / SAMPLE_HEIGHT;
const AMBIENT_WIDTH = 32;
const AMBIENT_HEIGHT = 24;
const AMBIENT_INTERVAL_MS = 32;
const INITIAL_SAMPLE_INTERVAL_MS = 140;
const REVEAL_TIMEOUT_MS = 400;
const SAMPLE_INTERVAL_MS = 650;
const RETRY_SAMPLE_INTERVAL_MS = 2_000;
const RECENT_FRAME_LIMIT = 12;
const DARK_EDGE = { left: "black", center: "black", right: "black" };

/** 在可见视频上跟随画面更新氛围光，稀疏检测并固定取景。 */
export const useCompanionVideoFraming = (
  element: Ref<HTMLVideoElement | null>,
  viewport: Ref<HTMLDivElement | null>,
  active: Ref<boolean>,
  playing: Ref<boolean>,
  initialFraming?: CompanionVideoFraming,
) => {
  const sourceAspect = ref(16 / 9);
  const framing = shallowRef(initialFraming);
  const edgeColors = shallowRef<ReturnType<typeof sampleVideoEdgeColors>>({
    top: DARK_EDGE,
    bottom: DARK_EDGE,
  });
  const readyToReveal = ref(initialFraming !== undefined);
  const { width, height } = useElementSize(viewport);
  const reducedMotion = usePreferredReducedMotion();
  const picture = computed(() => {
    const { top: detectedTop = 0, bottom: detectedBottom = 0 } = framing.value ?? {};
    // 采样行可能包含黑边和画面的混合像素，仅在已确认的黑边上避开半个采样行。
    const top = detectedTop > 0 ? detectedTop + CROP_EDGE_INSET : 0;
    const bottom = detectedBottom > 0 ? detectedBottom + CROP_EDGE_INSET : 0;
    const height = 1 - top - bottom;
    return { top, bottom, height, aspect: sourceAspect.value / height };
  });
  const ambientVisible = computed(
    () =>
      reducedMotion.value !== "reduce" &&
      width.value > 0 &&
      height.value - width.value / picture.value.aspect >= 4,
  );
  const recentFrames: VideoFramingSample[] = [];
  let framesChecked = 0;
  let context: CanvasRenderingContext2D | null | undefined;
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
    !samplingFailed && (!framing.value || ambientVisible.value);

  const sample = (
    video: HTMLVideoElement,
    mediaTime: number,
    detectFraming: boolean,
    updateAmbient: boolean,
  ): void => {
    if (
      !needsFrameSamples() ||
      video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return;
    }

    const minMediaGap = readyToReveal.value ? 0.25 : 0.1;
    const checkFraming =
      detectFraming &&
      !framing.value &&
      !recentFrames.some(({ time }) => Math.abs(time - mediaTime) < minMediaGap);
    if (!checkFraming && !updateAmbient) return;
    const sampleWidth = checkFraming ? SAMPLE_WIDTH : AMBIENT_WIDTH;
    const sampleHeight = checkFraming ? SAMPLE_HEIGHT : AMBIENT_HEIGHT;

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

    let frame: ImageData;
    try {
      context.drawImage(video, 0, 0, sampleWidth, sampleHeight);
      frame = context.getImageData(0, 0, sampleWidth, sampleHeight);
    } catch (error) {
      // 跳转或解码切换期间可能暂时没有可读帧，下一次采样继续尝试。
      if (error instanceof DOMException && error.name === "InvalidStateError") return;
      samplingFailed = true;
      readyToReveal.value = true;
      context = undefined;
      console.warn("[companion video] Could not sample video frames", error);
      return;
    }

    if (checkFraming) {
      if (recentFrames.length === RECENT_FRAME_LIMIT) recentFrames.shift();
      recentFrames.push({ time: mediaTime, framing: inspectVideoFraming(frame) });
      framesChecked++;
      const confirmed = confirmVideoFraming(recentFrames, video.duration);
      if (confirmed) {
        framing.value = {
          top: confirmed.top / SAMPLE_HEIGHT,
          bottom: confirmed.bottom / SAMPLE_HEIGHT,
        };
        readyToReveal.value = true;
      }
    }
    if (updateAmbient && ambientVisible.value) {
      const { top, bottom } = picture.value;
      edgeColors.value = sampleVideoEdgeColors(frame, top, bottom);
    }
    if (!needsFrameSamples()) context = undefined;
  };

  watch(
    [element, active, playing, ambientVisible],
    ([video, onScreen, isPlaying, showAmbient], _, onCleanup) => {
      if (!video || !onScreen || !needsFrameSamples()) return;
      if (!isPlaying) {
        const updatePausedFrame = () => sample(video, video.currentTime, true, showAmbient);
        updatePausedFrame();
        video.addEventListener("seeked", updatePausedFrame);
        onCleanup(() => video.removeEventListener("seeked", updatePausedFrame));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let frame: number | undefined;
      let nextFramingSampleAt = 0;
      let lastAmbientSampleAt = -Infinity;
      const scheduleSample = (): void => {
        if (!needsFrameSamples()) return;
        if (readyToReveal.value && showAmbient) {
          readFrame();
        } else {
          timer = setTimeout(readFrame, Math.max(0, nextFramingSampleAt - performance.now()));
        }
      };
      const readSample = (now: number, mediaTime: number): void => {
        const detectFraming = !framing.value && now >= nextFramingSampleAt;
        const updateAmbient = showAmbient && now - lastAmbientSampleAt >= AMBIENT_INTERVAL_MS;
        if (detectFraming || updateAmbient) {
          sample(video, mediaTime, detectFraming, updateAmbient);
          if (detectFraming) {
            const interval =
              framesChecked >= RECENT_FRAME_LIMIT ? RETRY_SAMPLE_INTERVAL_MS : SAMPLE_INTERVAL_MS;
            nextFramingSampleAt =
              now + (readyToReveal.value ? interval : INITIAL_SAMPLE_INTERVAL_MS);
          }
          if (updateAmbient) lastAmbientSampleAt = now;
        }
        scheduleSample();
      };
      const readFrame = (): void => {
        if (!readyToReveal.value) {
          // 首帧尚未显示时直接读取已解码的画面，不等待合成器提交。
          readSample(performance.now(), video.currentTime);
          return;
        }
        frame = video.requestVideoFrameCallback((now, { mediaTime }) => {
          readSample(now, mediaTime);
        });
      };
      const updateAfterSeek = () => {
        sample(video, video.currentTime, false, true);
        lastAmbientSampleAt = performance.now();
      };
      if (showAmbient) video.addEventListener("seeked", updateAfterSeek);
      readFrame();
      onCleanup(() => {
        clearTimeout(timer);
        if (frame !== undefined) video.cancelVideoFrameCallback(frame);
        if (showAmbient) video.removeEventListener("seeked", updateAfterSeek);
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
    };
  });

  return { edgeColors, framing, framingStyle, readyToReveal, updateSourceAspect };
};
