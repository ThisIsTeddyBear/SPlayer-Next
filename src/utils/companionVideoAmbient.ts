import { medianVideoEdgeColors, type VideoEdgeColors } from "./companionVideoFraming";

const MIN_SHIFT = 24;
const MIN_BRIGHTNESS_SHIFT = 18;
const REVERSAL_WINDOW_MS = 450;
const SETTLE_TIME_MS = 620;
const MIN_OUTPUT_CHANGE = 4;

type VideoEdge = VideoEdgeColors["top"];
type Color = VideoEdge["left"];

const compareColors = (first: VideoEdgeColors, second: VideoEdgeColors) => {
  let distance = 0;
  let brightness = 0;
  let peak = 0;
  for (const edge of ["top", "bottom"] as const) {
    for (const zone of ["left", "center", "right"] as const) {
      const [r, g, b] = first[edge][zone];
      const [nextR, nextG, nextB] = second[edge][zone];
      const red = nextR - r;
      const green = nextG - g;
      const blue = nextB - b;
      const change = Math.max(Math.abs(red), Math.abs(green), Math.abs(blue));
      distance += change;
      peak = Math.max(peak, change);
      brightness += red * 0.2126 + green * 0.7152 + blue * 0.0722;
    }
  }
  return { distance: distance / 6, brightness: brightness / 6, peak };
};

const blendColors = (first: VideoEdgeColors, second: VideoEdgeColors, weight?: number) => {
  const blend = (a: Color, b: Color): Color => {
    // 白闪和黑场的色度较低，混合时保留更多原有场景色。
    const chromaDelta = Math.max(...b) - Math.min(...b) - (Math.max(...a) - Math.min(...a));
    const amount = weight ?? Math.min(0.8, Math.max(0.2, 0.5 + chromaDelta / 120));
    return [
      Math.round(a[0] + (b[0] - a[0]) * amount),
      Math.round(a[1] + (b[1] - a[1]) * amount),
      Math.round(a[2] + (b[2] - a[2]) * amount),
    ];
  };
  const edge = (a: VideoEdge, b: VideoEdge): VideoEdge => ({
    left: blend(a.left, b.left),
    center: blend(a.center, b.center),
    right: blend(a.right, b.right),
  });
  return {
    top: edge(first.top, second.top),
    bottom: edge(first.bottom, second.bottom),
  };
};

interface PaletteShift {
  from: VideoEdgeColors;
  time: number;
  distance: number;
  brightness: number;
}

interface AmbientState {
  older: VideoEdgeColors;
  recent: VideoEdgeColors;
  output: VideoEdgeColors;
  reference: VideoEdgeColors;
  sampleTime: number;
  shift?: PaletteShift;
  reversalTime: number;
  reversals: number;
  held?: VideoEdgeColors;
}

/** 连续反转时保留场景色，稳定后恢复逐帧取色。 */
export const createVideoAmbientFilter = () => {
  let state: AmbientState | undefined;

  return (colors: VideoEdgeColors, time: number, reset = false): VideoEdgeColors => {
    if (!state || reset) {
      state = {
        older: colors,
        recent: colors,
        output: colors,
        reference: colors,
        sampleTime: time,
        reversalTime: -Infinity,
        reversals: 0,
      };
      return colors;
    }
    if (time <= state.sampleTime) return state.output;
    state.sampleTime = time;

    const filtered = medianVideoEdgeColors(state.older, state.recent, colors);
    state.older = state.recent;
    state.recent = colors;
    if (time - state.reversalTime >= SETTLE_TIME_MS) {
      state.held = undefined;
      state.reversals = 0;
    }

    const { distance, brightness } = compareColors(state.reference, colors);
    if (distance >= MIN_SHIFT) {
      const previous = state.shift;
      if (previous && time - previous.time <= REVERSAL_WINDOW_MS) {
        const returnThreshold = Math.min(distance, previous.distance) / 2;
        const returnsToColor = compareColors(previous.from, colors).distance <= returnThreshold;
        const reversesBrightness =
          Math.abs(brightness) >= MIN_BRIGHTNESS_SHIFT &&
          Math.abs(previous.brightness) >= MIN_BRIGHTNESS_SHIFT &&
          brightness * previous.brightness < 0;

        if (returnsToColor || reversesBrightness) {
          state.reversalTime = time;
          state.reversals++;
          if (state.reversals >= 2) {
            const scene = blendColors(state.reference, colors);
            state.held = state.held ? blendColors(state.held, scene, 0.15) : scene;
          }
        }
      }
      state.shift = { from: state.reference, time, distance, brightness };
      state.reference = colors;
    }

    const next = state.held ?? filtered;
    if (compareColors(state.output, next).peak >= MIN_OUTPUT_CHANGE) state.output = next;
    return state.output;
  };
};
