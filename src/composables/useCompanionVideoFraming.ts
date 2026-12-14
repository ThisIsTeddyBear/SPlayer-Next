import type { Ref } from "vue";
import type { CompanionVideoFraming } from "@shared/types/companionVideo";
import {
  confirmVideoFraming,
  inspectVideoFraming,
  sampleVideoEdgeColors,
  type VideoFramingSample,
  type VideoLetterbox,
} from "@/utils/companionVideoFraming";

const SAMPLE_WIDTH = 160;
const SAMPLE_HEIGHT = 108;
const CROP_EDGE_INSET = 0.5 / SAMPLE_HEIGHT;
const AMBIENT_WIDTH = 32;
const AMBIENT_HEIGHT = 24;
const AMBIENT_SAMPLE_INTERVAL_MS = 100;
const INITIAL_FRAMING_INTERVAL_MS = 140;
const REVEAL_TIMEOUT_MS = 400;
const FRAMING_SAMPLE_INTERVAL_MS = 650;
const FRAMING_RETRY_INTERVAL_MS = 2_000;
const RECENT_FRAME_LIMIT = 12;

interface AmbientLighting {
  colors: ReturnType<typeof sampleVideoEdgeColors>;
  transitionMs: number;
}

/** 视频可见时按不同频率检测取景和更新环境光。 */
export const useCompanionVideoFraming = (
  element: Ref<HTMLVideoElement | null>,
  viewport: Ref<HTMLDivElement | null>,
  active: Ref<boolean>,
  playing: Ref<boolean>,
  initialFraming?: CompanionVideoFraming,
) => {
  const sourceAspect = ref(16 / 9);
  const framing = shallowRef(initialFraming);
  const ambientLighting = shallowRef<AmbientLighting>();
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
  let provisionalFraming: VideoLetterbox | undefined;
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
    framingDue: boolean,
    ambientDue: boolean,
    refreshGlow: boolean,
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
      framingDue && !recentFrames.some(({ time }) => Math.abs(time - mediaTime) < minMediaGap);
    if (!checkFraming && !ambientDue) return;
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
      ambientLighting.value = undefined;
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
      ambientLighting.value = undefined;
      context = undefined;
      console.warn("[companion video] Could not sample video frames", error);
      return;
    }

    let framingChanged = false;
    if (checkFraming) {
      const observation = inspectVideoFraming(frame);
      if (observation) provisionalFraming = observation;
      if (recentFrames.length === RECENT_FRAME_LIMIT) recentFrames.shift();
      recentFrames.push({ time: mediaTime, framing: observation });
      framesChecked++;
      const confirmed = confirmVideoFraming(recentFrames, video.duration);
      if (confirmed) {
        framing.value = {
          top: confirmed.top / SAMPLE_HEIGHT,
          bottom: confirmed.bottom / SAMPLE_HEIGHT,
        };
        readyToReveal.value = true;
        framingChanged = true;
      }
    }
    if (!needsFrameSamples()) context = undefined;
    if (!ambientVisible.value || (!ambientDue && !framingChanged)) return;

    // 裁边尚未确认时，暂用最近的边界估计取色，避免从黑边取色。
    const top = framing.value ? picture.value.top : (provisionalFraming?.top ?? 0) / SAMPLE_HEIGHT;
    const bottom = framing.value
      ? picture.value.bottom
      : (provisionalFraming?.bottom ?? 0) / SAMPLE_HEIGHT;
    const colors = sampleVideoEdgeColors(frame, top, bottom);
    const previous = ambientLighting.value?.colors;
    if (refreshGlow || framingChanged || !previous) {
      ambientLighting.value = { colors, transitionMs: 0 };
      return;
    }

    let change = 0;
    for (const edge of ["top", "bottom"] as const) {
      for (const zone of ["left", "center", "right"] as const) {
        const [r, g, b] = colors[edge][zone];
        const [oldR, oldG, oldB] = previous[edge][zone];
        change = Math.max(change, Math.abs(r - oldR), Math.abs(g - oldG), Math.abs(b - oldB));
      }
    }
    if (change >= 3) ambientLighting.value = { colors, transitionMs: change >= 36 ? 80 : 160 };
  };

  watch(
    [element, active, playing, ambientVisible],
    ([video, onScreen, isPlaying], _, onCleanup) => {
      if (!video || !onScreen || !needsFrameSamples()) {
        context = undefined;
        return;
      }

      let nextFramingAt = 0;
      let nextAmbientAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let frame: number | undefined;
      const readFrame = (now: number, mediaTime: number, refreshGlow = false): void => {
        const framingDue = !framing.value && now >= nextFramingAt;
        const ambientDue = ambientVisible.value && (refreshGlow || now >= nextAmbientAt);
        sample(video, mediaTime, framingDue, ambientDue, refreshGlow);
        if (ambientDue) nextAmbientAt = now + AMBIENT_SAMPLE_INTERVAL_MS;
        if (framingDue) {
          const interval =
            framesChecked >= RECENT_FRAME_LIMIT
              ? FRAMING_RETRY_INTERVAL_MS
              : FRAMING_SAMPLE_INTERVAL_MS;
          nextFramingAt = now + (readyToReveal.value ? interval : INITIAL_FRAMING_INTERVAL_MS);
        }
      };
      const scheduleSample = (): void => {
        if (!isPlaying || !needsFrameSamples()) return;
        const nextAt = Math.min(
          framing.value ? Infinity : nextFramingAt,
          ambientVisible.value ? nextAmbientAt : Infinity,
        );
        timer = setTimeout(
          () => {
            if (!readyToReveal.value) {
              // 首帧尚未显示时直接读取已解码的画面，不等待合成器提交。
              readFrame(performance.now(), video.currentTime);
              scheduleSample();
              return;
            }
            frame = video.requestVideoFrameCallback((now, { mediaTime }) => {
              frame = undefined;
              readFrame(now, mediaTime);
              scheduleSample();
            });
          },
          Math.max(0, nextAt - performance.now()),
        );
      };

      const refreshFrame = () => readFrame(performance.now(), video.currentTime, true);
      refreshFrame();
      scheduleSample();
      video.addEventListener("loadeddata", refreshFrame);
      video.addEventListener("seeked", refreshFrame);
      onCleanup(() => {
        clearTimeout(timer);
        if (frame !== undefined) video.cancelVideoFrameCallback(frame);
        video.removeEventListener("loadeddata", refreshFrame);
        video.removeEventListener("seeked", refreshFrame);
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

  return { ambientLighting, framing, framingStyle, readyToReveal, updateSourceAspect };
};
