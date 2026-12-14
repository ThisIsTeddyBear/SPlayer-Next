export interface VideoLetterbox {
  top: number;
  bottom: number;
}

type FramePixels = Pick<ImageData, "data" | "width" | "height">;

/** 检测上下近黑边框，允许行内有字幕或标识占用少量像素。 */
export const detectVideoLetterbox = ({
  data,
  width,
  height,
}: FramePixels): VideoLetterbox | null => {
  const minBar = Math.ceil(height * 0.035);
  const maxBar = Math.floor(height * 0.23);
  const xStart = Math.floor(width * 0.05);
  const xEnd = width - xStart;
  const rowContentThreshold = (xEnd - xStart) * 0.28;

  const findPictureEdge = (fromBottom: boolean): number | null => {
    let pictureRows = 0;
    for (let offset = 0; offset <= maxBar + 2; offset++) {
      const y = fromBottom ? height - 1 - offset : offset;
      let litPixels = 0;
      for (let x = xStart; x < xEnd; x++) {
        const index = (y * width + x) * 4;
        if (Math.max(data[index], data[index + 1], data[index + 2]) > 26) litPixels++;
      }
      pictureRows = litPixels >= rowContentThreshold ? pictureRows + 1 : 0;
      if (pictureRows === 3) {
        const edge = offset - 2;
        return edge >= minBar ? edge : null;
      }
    }
    return null;
  };

  const top = findPictureEdge(false);
  const bottom = findPictureEdge(true);
  // 厚度差异过大的暗区更可能是构图或转场。
  if (top === null || bottom === null || Math.abs(top - bottom) > height * 0.06) return null;
  return { top, bottom };
};

/** 取画面内侧的上下色带，降低亮度以保持字幕和控件的可读性。 */
export const sampleVideoEdgeColors = (
  { data, width, height }: FramePixels,
  topInset: number,
  bottomInset: number,
) => {
  const top = Math.ceil(topInset * height);
  const bottom = Math.floor((1 - bottomInset) * height);
  const rows = Math.max(1, Math.round((bottom - top) * 0.12));
  const margin = Math.floor(width * 0.05);
  const pixelCount = (width - margin * 2) * rows;

  const color = (start: number): string => {
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let y = start; y < start + rows; y++) {
      for (let x = margin; x < width - margin; x++) {
        const index = (y * width + x) * 4;
        red += data[index];
        green += data[index + 1];
        blue += data[index + 2];
      }
    }
    const gain = 0.28 / pixelCount;
    return `rgb(${Math.round(red * gain)} ${Math.round(green * gain)} ${Math.round(blue * gain)})`;
  };

  return { top: color(top), bottom: color(bottom - rows) };
};
