export interface VideoLetterbox {
  top: number;
  bottom: number;
}

/** 检测上下近黑边框，允许行内有字幕或标识占用少量像素。 */
export const detectVideoLetterbox = ({
  data,
  width,
  height,
}: Pick<ImageData, "data" | "width" | "height">): VideoLetterbox | null => {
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
