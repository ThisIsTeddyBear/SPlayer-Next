export interface VideoLetterbox {
  top: number;
  bottom: number;
}

export interface VideoFramingSample {
  time: number;
  framing: VideoLetterbox | null;
}

type FramePixels = Pick<ImageData, "data" | "width" | "height">;
type EdgeColor = [red: number, green: number, blue: number];
type VideoEdge = { left: EdgeColor; center: EdgeColor; right: EdgeColor };
export type VideoEdgeColors = { top: VideoEdge; bottom: VideoEdge };

/** 检查上下边界，证据不足时返回空值，画面延伸到边缘时返回零裁边。 */
export const inspectVideoFraming = ({
  data,
  width,
  height,
}: FramePixels): VideoLetterbox | null => {
  const minBar = Math.ceil(height * 0.035);
  const maxBar = Math.floor(height * 0.23);
  const margin = Math.floor(width * 0.05);
  const centerStart = Math.floor(width * 0.32);
  const centerEnd = width - centerStart;
  const sideThreshold = (centerStart - margin) * 2 * 0.2;
  const rowThreshold = (width - margin * 2) * 0.42;

  const findPictureEdge = (fromBottom: boolean): number | null => {
    let pictureRows = 0;
    for (let offset = 0; offset <= maxBar + 2; offset++) {
      const y = fromBottom ? height - 1 - offset : offset;
      let litPixels = 0;
      let litSides = 0;
      for (let x = margin; x < width - margin; x++) {
        const index = (y * width + x) * 4;
        if (Math.max(data[index], data[index + 1], data[index + 2]) > 26) {
          litPixels++;
          if (x < centerStart || x >= centerEnd) litSides++;
        }
      }
      // 中间的字幕和标识可能很亮，画面两侧仍能提供边界证据。
      const hasPicture = litSides >= sideThreshold || litPixels >= rowThreshold;
      pictureRows = hasPicture ? pictureRows + 1 : 0;
      if (pictureRows === 3) return offset - 2;
    }
    return null;
  };

  const top = findPictureEdge(false);
  const bottom = findPictureEdge(true);
  if (top === null || bottom === null) return null;
  if (top < minBar && bottom < minBar) return { top: 0, bottom: 0 };
  // 厚度差异过大的暗区更可能是构图或转场。
  if (top < minBar || bottom < minBar || Math.abs(top - bottom) > height * 0.06) return null;
  return { top, bottom };
};

/** 只在多个画面给出一致边界时确定取景，减少暗场误判。 */
export const confirmVideoFraming = (
  samples: readonly VideoFramingSample[],
  duration: number,
): VideoLetterbox | null => {
  const latest = samples.at(-1)?.framing;
  if (!latest) return null;
  if (latest.top === 0) {
    if (samples.some(({ framing }) => framing && framing.top > 0)) return null;
    const times = samples.filter(({ framing }) => framing?.top === 0).map(({ time }) => time);
    if (times.length < 8) return null;
    // 将全画幅片头和歌曲主体分开取样，避免过早缓存无需裁边的结论。
    const minimumSpan = Number.isFinite(duration) ? Math.min(10, duration / 3) : 10;
    return Math.max(...times) - Math.min(...times) >= minimumSpan ? latest : null;
  }

  const matches = samples
    .map(({ framing }) => framing)
    .filter(
      (frame): frame is VideoLetterbox =>
        frame !== null &&
        Math.abs(frame.top - latest.top) <= 2 &&
        Math.abs(frame.bottom - latest.bottom) <= 2,
    );
  if (matches.length < 3) return null;
  return {
    top: matches.reduce((sum, frame) => sum + frame.top, 0) / matches.length,
    bottom: matches.reduce((sum, frame) => sum + frame.bottom, 0) / matches.length,
  };
};

/** 分区采集上下边缘的颜色，保留场景色调并限制背景亮度。 */
export const sampleVideoEdgeColors = (
  { data, width, height }: FramePixels,
  topInset: number,
  bottomInset: number,
): VideoEdgeColors => {
  const top = Math.ceil(topInset * height);
  const bottom = Math.floor((1 - bottomInset) * height);
  const rows = Math.max(1, Math.round((bottom - top) * 0.16));
  const margin = Math.floor(width * 0.05);
  const leftEnd = Math.round(width / 3);
  const rightStart = width - leftEnd;

  const color = (startY: number, startX: number, endX: number): EdgeColor => {
    let red = 0;
    let green = 0;
    let blue = 0;
    let totalWeight = 0;
    for (let y = startY; y < startY + rows; y++) {
      for (let x = startX; x < endX; x++) {
        const index = (y * width + x) * 4;
        const r = data[index];
        const g = data[index + 1];
        const b = data[index + 2];
        const weight = 1 + Math.max(r, g, b) / 128;
        red += r * weight;
        green += g * weight;
        blue += b * weight;
        totalWeight += weight;
      }
    }
    const average = (red + green + blue) / (3 * totalWeight);
    const [r, g, b] = [red, green, blue].map((sum) =>
      Math.max(0, average + (sum / totalWeight - average) * 1.18),
    );
    const gain = Math.min(0.64, 152 / Math.max(1, r, g, b));
    return [Math.round(r * gain), Math.round(g * gain), Math.round(b * gain)];
  };

  const edge = (startY: number) => ({
    left: color(startY, margin, leftEnd),
    center: color(startY, leftEnd, rightStart),
    right: color(startY, rightStart, width - margin),
  });

  return { top: edge(top), bottom: edge(bottom - rows) };
};

/** 用相邻三次取样滤除短暂的亮度或色彩尖峰。 */
export const medianVideoEdgeColors = (
  older: VideoEdgeColors,
  recent: VideoEdgeColors,
  current: VideoEdgeColors,
): VideoEdgeColors => {
  const channel = (a: number, b: number, c: number): number =>
    Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
  const color = (a: EdgeColor, b: EdgeColor, c: EdgeColor): EdgeColor => [
    channel(a[0], b[0], c[0]),
    channel(a[1], b[1], c[1]),
    channel(a[2], b[2], c[2]),
  ];
  const edge = (a: VideoEdge, b: VideoEdge, c: VideoEdge): VideoEdge => ({
    left: color(a.left, b.left, c.left),
    center: color(a.center, b.center, c.center),
    right: color(a.right, b.right, c.right),
  });
  return {
    top: edge(older.top, recent.top, current.top),
    bottom: edge(older.bottom, recent.bottom, current.bottom),
  };
};
